import { readFileSync, readdirSync } from 'node:fs'
import {
  EventTimeoutError,
  type EventWake,
  type OperatorReads,
  PermanentStoreError,
  SAGA_PHASE_CHECKPOINT,
  type SchedulerStore,
  type SpawnOptions,
  isLiveState,
} from '@durablerun/core'
import { FakeClock, Rng, seededIdSource } from '@durablerun/harness'
import { LibsqlSchedulerStore } from '@durablerun/store-libsql'
import { openTestDb } from '@durablerun/store-libsql/testing'
import { describe, expect, it } from 'vitest'
import type { StoreFixtureFactory } from '../../conformance/src/index.js'
import { SELECTED_DIALECT_FIXTURES } from '../../conformance/test/dialect-fixtures.js'
import {
  type ChildTask,
  ReplayContext,
  type TaskContext,
  type TaskHandler,
  type WorkerOutcome,
  replayCheckpoints,
  runClaimedRun,
} from '../src/index.js'
import {
  Q,
  fakeClockOver,
  invocationOf,
  registry,
  watchedStore,
  watchingWakes,
} from './worker-harness.js'

/** One store under the SDK, on any dialect, watched for what a pass owes its wake. */
interface Fixture {
  readonly store: SchedulerStore
  readonly clock: FakeClock
  advance(ms: number): Promise<void>
  close(): Promise<void>
}

/** A dialect's fixture, with the operator's reads of the same database: what a task and its runs are. */
async function open(
  makeFixture: StoreFixtureFactory,
  seed: string,
): Promise<Fixture & { readonly reads: OperatorReads }> {
  const fixture = await makeFixture(seed)
  return {
    store: watchedStore(fixture.store),
    reads: fixture.operatorReadsOver(fixture.raw),
    ...(await fakeClockOver(fixture.admin)),
    close: () => fixture.close(),
  }
}

/** One pass of a driven task: when it ran, the wake its claim was handed, and how it ended. */
interface PassRecord {
  readonly atSeconds: number
  readonly wake: EventWake | undefined
  readonly outcome: WorkerOutcome['kind']
  /** The seconds the clock had to move before the pass ended: a pass that waits for nothing has none. */
  readonly heldSeconds: number
  /** What the task had stored under the wake's step when the pass had ended. */
  readonly wakeMemoAfter: string | undefined
}

interface Driven {
  readonly passes: PassRecord[]
  readonly state: string | undefined
  readonly result: unknown
  readonly endedAtSeconds: number
}

/**
 * Which of its two suspensions the first pass of a task takes, when it makes both: the
 * await's batch parks the run, or the sleep's suspension does. The two are separate calls of
 * the store, and which lands first is the store's to decide: a store in one process answers
 * the call that was made first, and a server answers the one whose round trip is shorter. So
 * a case holds one call until the other has been answered, and says the same on every
 * dialect.
 */
type FirstSuspension = 'the await registers first' | 'the sleep suspends first'

/** Something a case does once, at the first instant at or after `atSeconds`, while the task lives. */
interface TimedAction {
  readonly atSeconds: number
  readonly act: () => Promise<unknown>
}

interface DriveOptions {
  readonly actions?: readonly TimedAction[]
  /** Which suspension the first pass takes. Left out, its calls reach the store in the order made. */
  readonly firstSuspension?: FirstSuspension
  /** Runs inside a pass of `main`, after its activation and before its handler: where a case takes the lease away. */
  readonly duringPass?: (
    pass: number,
    run: { taskId: string; runId: string; claimToken: string },
  ) => Promise<void>
  /** The other tasks the program spawns. */
  readonly others?: Record<string, TaskHandler>
  /** How `main` is spawned: its attempts, when a case fails one. */
  readonly spawn?: SpawnOptions
  /** Every checkpoint write of a pass waits a turn of the event loop, as a store over a network does. */
  readonly overANetwork?: boolean
  /** The suspension of a pass waits this many turns of the event loop before it reaches the store. */
  readonly parkTurns?: number
  /** Turns of the event loop an event a pass emits waits before it reaches the store: on the first pass, and on each later one. */
  readonly emitTurns?: { readonly first: number; readonly later: number }
  /** Runs as a pass of `main` starts, with what answers when the store has answered every call the pass has made. */
  readonly asAPassStarts?: (settled: () => Promise<void>) => void
}

/** A promise and the function that settles it. */
function gate(): { readonly opened: Promise<void>; open(): void } {
  let open = (): void => {}
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { opened, open }
}

type AnyCall = (...args: unknown[]) => Promise<unknown>

/**
 * The store one pass of `main` runs over. Its calls reach the store one at a time, in the
 * order the pass makes them, which is what a store in one process does and a server does
 * not, and the first pass's two suspensions land in the order the case names. `idle`
 * answers when every call the pass made has been answered, the refused ones too.
 */
function storeOfAPass(
  f: Fixture,
  options: DriveOptions,
  firstPass: boolean,
  beforeTheHandler: () => Promise<void>,
): { readonly store: SchedulerStore; idle(): Promise<void>; quiet(): boolean } {
  let tail: Promise<unknown> = Promise.resolve()
  const inTurn = (call: () => Promise<unknown>): Promise<unknown> => {
    const mine = tail.then(call, call)
    tail = mine.then(
      () => {},
      () => {},
    )
    return mine
  }
  const first = firstPass ? options.firstSuspension : undefined
  const registered = gate()
  const suspended = gate()
  let hooked = false
  /** What each call waits for before its turn, and what it opens when it has been answered. */
  const around: Partial<Record<PropertyKey, (call: () => Promise<unknown>) => Promise<unknown>>> = {
    getCheckpoints: async (call) => {
      if (!hooked) {
        hooked = true
        await beforeTheHandler()
      }
      return inTurn(call)
    },
    setCheckpoint: async (call) => {
      if (options.overANetwork) await f.clock.yieldTurn()
      return inTurn(call)
    },
    emitEvent: async (call) => {
      const emits = firstPass ? options.emitTurns?.first : options.emitTurns?.later
      for (let turns = emits ?? 0; turns > 0; turns--) await f.clock.yieldTurn()
      return inTurn(call)
    },
    suspendRun: async (call) => {
      if (first === 'the await registers first') await registered.opened
      for (let turns = options.parkTurns ?? 0; turns > 0; turns--) await f.clock.yieldTurn()
      return inTurn(call).finally(suspended.open)
    },
  }
  const registers = async (call: () => Promise<unknown>) => {
    if (first === 'the sleep suspends first') await suspended.opened
    return inTurn(call).finally(registered.open)
  }
  around.awaitEvent = registers
  around.awaitTaskDone = registers
  const unanswered = new Set<Promise<unknown>>()
  const store = new Proxy(f.store, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if (typeof value !== 'function') return value
      return (...args: unknown[]) => {
        const call = () => (value as AnyCall).apply(target, args)
        const made = (around[prop] ?? inTurn)(call)
        const answered = made.then(
          () => {},
          () => {},
        )
        unanswered.add(answered)
        void answered.then(() => unanswered.delete(answered))
        return made
      }
    },
  })
  return {
    store,
    idle: async () => {
      while (unanswered.size > 0) await Promise.all(unanswered)
    },
    quiet: () => unanswered.size === 0,
  }
}

/**
 * How many seconds the clock has to move before `pass` ends. A pass that has no call of the
 * store unanswered, and does not end while the event loop turns fifty times, waits for the
 * clock and nothing else: the beat of its heartbeat. The clock then moves five seconds at a
 * time until the pass ends. A store over a network is given the time its answers take.
 */
async function secondsHeld(f: Fixture, pass: Promise<unknown>, quiet: () => boolean) {
  let ended = false
  const end = () => {
    ended = true
  }
  void pass.then(end, end)
  for (let held = 0; ; held += 5) {
    for (let quietTurns = 0; quietTurns < 50 && !ended; ) {
      await f.clock.yieldTurn()
      quietTurns = quiet() ? quietTurns + 1 : 0
    }
    if (ended) return held
    if (held >= 120) throw new Error('the pass did not end in 120 seconds of its clock')
    await f.advance(5_000)
  }
}

/**
 * Drive the task `main` to its end: claim whatever is due, run the pass, and move database
 * time ten seconds at a time while nothing is due. Only the passes of `main` are recorded.
 */
async function drive(f: Fixture, main: TaskHandler, options: DriveOptions = {}): Promise<Driven> {
  const spawned = await f.store.spawn(Q, 'main', '{}', options.spawn)
  const reg = registry({ main, ...options.others })
  const passes: PassRecord[] = []
  const actions = [...(options.actions ?? [])]
  let atSeconds = 0
  for (;;) {
    const done = await f.store.getTaskResult(Q, spawned.taskId)
    if (!isLiveState(done?.state)) {
      return {
        passes,
        state: done?.state,
        result: JSON.parse(done?.completedPayloadJson ?? 'null'),
        endedAtSeconds: atSeconds,
      }
    }
    const [run] = await f.store.claim(Q, `w${passes.length}`, { leaseSeconds: 60, limit: 1 })
    if (run !== undefined && run.taskId !== spawned.taskId) {
      await runClaimedRun({ store: f.store, clock: f.clock, registry: reg }, invocationOf(run))
      continue
    }
    if (run !== undefined) {
      const pass = passes.length
      const { store, idle, quiet } = storeOfAPass(f, options, pass === 0, async () => {
        await options.duringPass?.(pass, run)
      })
      options.asAPassStarts?.(idle)
      const running = runClaimedRun({ store, clock: f.clock, registry: reg }, invocationOf(run))
      const heldSeconds = await secondsHeld(f, running, quiet)
      const outcome = await running
      // A call the pass left in flight is refused, or lands, before the next look at the store.
      await idle()
      const wakeStep = run.wake?.step
      const stored = await f.store.getCheckpoints(Q, spawned.taskId, run.attempt)
      passes.push({
        atSeconds,
        wake: run.wake,
        outcome: outcome.kind,
        heldSeconds,
        wakeMemoAfter: stored.find((checkpoint) => checkpoint.checkpointName === wakeStep)
          ?.stateJson,
      })
      atSeconds += heldSeconds
      continue
    }
    if (atSeconds > 700) throw new Error('the task did not end in 700 seconds')
    await f.advance(10_000)
    atSeconds += 10
    await f.store.sweep(Q, 10)
    for (const action of actions.splice(0)) {
      if (atSeconds >= action.atSeconds) await action.act()
      else actions.push(action)
    }
  }
}

/** What a flow answers for its await: what it was handed, or `timeout`. */
const answered = <T>(awaited: Promise<T>): Promise<string> =>
  awaited.then(
    (handed) => `got:${typeof handed === 'string' ? handed : JSON.stringify(handed)}`,
    (error) => {
      if (!(error instanceof EventTimeoutError)) throw error
      return 'timeout'
    },
  )

/**
 * A call that is started here and awaited later. A call can reject with the signal that
 * suspends the run before the task awaits it, so its rejection is taken up at once, and the
 * task still meets it where it awaits the call.
 */
function started<T>(call: Promise<T>): Promise<T> {
  call.catch(() => {})
  return call
}

/** The passes that were handed a wake, as a case compares them. */
const wakePasses = (run: Driven) =>
  run.passes
    .filter((pass) => pass.wake !== undefined)
    .map(({ atSeconds, wake, wakeMemoAfter }) => ({ atSeconds, wake, wakeMemoAfter }))

/** Promise turns a flow takes before its next call. */
const turns = async (count: number) => {
  for (let turn = 0; turn < count; turn++) await Promise.resolve()
}

/** At 20 seconds the event `go` is sent, after what a case does first. */
const goIsSentAt20 = (f: Fixture, first?: () => void) => ({
  atSeconds: 20,
  act: () => {
    first?.()
    return f.store.emitEvent(Q, 'go', '{"sent":1}')
  },
})

const TIMED_OUT = { event: 'go', step: '$await:go', timedOut: true }
const STORED_TIMEOUT = '{"timedOut":true}'
const waits = (ctx: TaskContext) => started(answered(ctx.awaitEvent('go', { timeoutSeconds: 30 })))
const sleeps = (ctx: TaskContext) => started(ctx.sleepFor(100).then(() => 'slept'))

/**
 * The ways a task joins a sleep of 100 seconds and an await that times out at 30: which it
 * starts first, and how it awaits the two. Each answers what the await answered and then
 * `slept`. `race` says whether the first pass asks the store for both suspensions. A task
 * that awaits its await first ends its first pass there, and never asks for the sleep's.
 */
const JOININGS: Record<string, { readonly race: boolean; readonly task: TaskHandler }> = {
  'the await started first, the two joined by Promise.all': {
    race: true,
    task: (ctx) => {
      const waited = waits(ctx)
      const slept = sleeps(ctx)
      return Promise.all([waited, slept])
    },
  },
  'the sleep started first, the two joined by Promise.all': {
    race: true,
    task: (ctx) => {
      const slept = sleeps(ctx)
      const waited = waits(ctx)
      return Promise.all([waited, slept])
    },
  },
  'the await started first and awaited first': {
    race: false,
    task: async (ctx) => {
      const waited = waits(ctx)
      const slept = sleeps(ctx)
      return [await waited, await slept]
    },
  },
  'the sleep started first, the await awaited first': {
    race: false,
    task: async (ctx) => {
      const slept = sleeps(ctx)
      const waited = waits(ctx)
      return [await waited, await slept]
    },
  },
  'the await started first, the sleep awaited first': {
    race: true,
    task: async (ctx) => {
      const waited = waits(ctx)
      const slept = sleeps(ctx)
      const second = await slept
      return [await waited, second]
    },
  },
  'the sleep started first and awaited first': {
    race: true,
    task: async (ctx) => {
      const slept = sleeps(ctx)
      const waited = waits(ctx)
      const second = await slept
      return [await waited, second]
    },
  },
}
const SLEEP_FIRST_UNDER_PROMISE_ALL =
  JOININGS['the sleep started first, the two joined by Promise.all']?.task ??
  (() => {
    throw new Error('the joining is not in the table')
  })

/** When `go` is emitted, in seconds, or never. */
const EMITS: Record<string, number | undefined> = {
  'nothing emitted': undefined,
  'the event emitted at 60 seconds': 60,
  'the event emitted at 140 seconds': 140,
}

/**
 * What a task that joins the two does, by which suspension its first pass took. An await
 * that registered at the start has its deadline at 30 seconds, and answers the timeout
 * whatever is emitted after. An await that the sleep's suspension kept from registering
 * registers when the sleep is over, at 100 seconds: it is answered at once by an event that
 * was emitted before that, and times out at 130 otherwise.
 */
function expected(first: FirstSuspension, emitAtSeconds: number | undefined) {
  if (first === 'the sleep suspends first' && emitAtSeconds !== undefined && emitAtSeconds <= 100) {
    return { wakes: [], result: ['got:{"late":1}', 'slept'], endedAtSeconds: 100 }
  }
  return {
    wakes: [
      {
        atSeconds: first === 'the await registers first' ? 30 : 130,
        wake: TIMED_OUT,
        wakeMemoAfter: STORED_TIMEOUT,
      },
    ],
    result: ['timeout', 'slept'],
    endedAtSeconds: 130,
  }
}

for (const { dialect, makeFixture } of SELECTED_DIALECT_FIXTURES) {
  /**
   * A wake is handed to one pass. The store clears it when that pass suspends, and an await
   * that parks the run replaces it, so the answer the wake carries has to be stored before
   * the pass can end, whichever flow of the task ends it. A timeout is the wake that shows a
   * loss: no event row holds it, so an await that lost it registers again and waits a
   * second time.
   */
  describe(`a pass that is handed a wake stores its answer before it can end [${dialect}]`, () => {
    for (const [joining, { race, task }] of Object.entries(JOININGS)) {
      const firsts: FirstSuspension[] = race
        ? ['the await registers first', 'the sleep suspends first']
        : ['the await registers first']
      for (const first of firsts) {
        for (const [emit, emitAtSeconds] of Object.entries(EMITS)) {
          it(`an await that times out at 30 seconds and a sleep of 100, ${joining}, where ${first}, and ${emit}: the await answers at its own deadline`, async () => {
            const f = await open(makeFixture, `wake-answer ${joining} ${first} ${emit}`)
            try {
              const run = await drive(f, task, {
                ...(race ? { firstSuspension: first } : {}),
                actions:
                  emitAtSeconds === undefined
                    ? []
                    : [
                        {
                          atSeconds: emitAtSeconds,
                          act: () => f.store.emitEvent(Q, 'go', '{"late":1}'),
                        },
                      ],
              })
              const want = expected(first, emitAtSeconds)
              expect.soft(wakePasses(run), 'the passes that were handed a wake').toEqual(want.wakes)
              expect.soft(run.result, 'what the task completed with').toEqual(want.result)
              expect.soft(run.endedAtSeconds, 'when the task ended').toBe(want.endedAtSeconds)
            } finally {
              await f.close()
            }
          })
        }
      }
    }

    it('an await of a child that times out at 30 seconds beside a sleep of 100, the sleep started first, and the child ended at 60 seconds: the await answers its timeout', async () => {
      const f = await open(makeFixture, 'wake-answer child')
      let child: ChildTask | undefined
      try {
        const run = await drive(
          f,
          async (ctx) => {
            const spawned = await ctx.spawn('stuck', null)
            child = spawned
            const slept = sleeps(ctx)
            const waited = started(answered(ctx.awaitTask(spawned, { timeoutSeconds: 30 })))
            return Promise.all([waited, slept])
          },
          {
            firstSuspension: 'the await registers first',
            others: { stuck: (ctx) => ctx.sleepFor(1_000_000) },
            actions: [
              {
                atSeconds: 60,
                act: async () => f.store.cancelTask(Q, child?.taskId ?? 'no child'),
              },
            ],
          },
        )
        const step = `$await-task:${child?.taskId}`
        expect.soft(wakePasses(run), 'the passes that were handed a wake').toEqual([
          {
            atSeconds: 30,
            wake: { event: `$task-done:${child?.taskId}`, step, timedOut: true },
            wakeMemoAfter: STORED_TIMEOUT,
          },
        ])
        expect.soft(run.result, 'what the task completed with').toEqual(['timeout', 'slept'])
        expect.soft(run.endedAtSeconds, 'when the task ended').toBe(130)
      } finally {
        await f.close()
      }
    })

    it('an await that times out beside a flow that parks the run on another event: the await answers its timeout, decided when it came due', async () => {
      const f = await open(makeFixture, 'wake-answer park')
      try {
        const run = await drive(
          f,
          async (ctx) => {
            const first = (async () => {
              const other = await ctx.awaitEvent('other')
              // This await is made by the pass that is handed the timeout of `go`, and parks the run.
              return [other, await answered(ctx.awaitEvent('third', { timeoutSeconds: 200 }))]
            })()
            const second = answered(ctx.awaitEvent('go', { timeoutSeconds: 30 }))
            return Promise.all([first, second])
          },
          {
            actions: [
              { atSeconds: 10, act: () => f.store.emitEvent(Q, 'other', '"other"') },
              { atSeconds: 100, act: () => f.store.emitEvent(Q, 'go', '{"late":1}') },
            ],
          },
        )
        expect.soft(wakePasses(run), 'the passes that were handed a wake').toEqual([
          {
            atSeconds: 10,
            wake: { event: 'other', step: '$await:other', payloadJson: '"other"' },
            wakeMemoAfter: '{"payloadJson":"\\"other\\""}',
          },
          { atSeconds: 40, wake: TIMED_OUT, wakeMemoAfter: STORED_TIMEOUT },
          {
            atSeconds: 240,
            wake: { event: 'third', step: '$await:third', timedOut: true },
            wakeMemoAfter: STORED_TIMEOUT,
          },
        ])
        expect
          .soft(run.result, 'what the task completed with')
          .toEqual([['"other"', 'timeout'], 'timeout'])
      } finally {
        await f.close()
      }
    })

    it("known boundary: the first pass of an await beside a sleep, where the await registers first, answers lease-lost for the sleep's refused suspension, and the run and the task are as the await parked them", async () => {
      const f = await open(makeFixture, 'wake-answer first pass')
      try {
        const spawned = await f.store.spawn(Q, 'main', '{}')
        const [run] = await f.store.claim(Q, 'w0', { leaseSeconds: 60, limit: 1 })
        if (run === undefined) throw new Error('nothing was claimed')
        const { store, idle } = storeOfAPass(
          f,
          { firstSuspension: 'the await registers first' },
          true,
          async () => {},
        )
        const outcome = await runClaimedRun(
          { store, clock: f.clock, registry: registry({ main: SLEEP_FIRST_UNDER_PROMISE_ALL }) },
          invocationOf(run),
        )
        await idle()
        // The pass's own await parked the run, so the store refuses the sleep's suspension as
        // it refuses a lost lease, and the pass answers by that refusal. A driver reads the
        // answer as a failure of the infrastructure. Nothing durable is wrong.
        expect.soft(outcome.kind, 'what the first pass answers').toBe('lease-lost')
        const facts = await f.reads.taskFacts(Q, spawned.taskId)
        expect
          .soft(
            {
              state: facts?.task.state,
              attempts: facts?.task.attempts,
              infraRetries: facts?.task.infraRetries,
            },
            'the task after the first pass',
          )
          .toEqual({ state: 'sleeping', attempts: 0, infraRetries: 0 })
        expect
          .soft(
            facts?.runs.map((row) => ({
              attempt: row.attempt,
              state: row.state,
              leaseEndsAtMs: row.claimExpiresAtMs,
              claimGen: row.claimGen,
              activatedGen: row.activatedGen,
              relaunchCount: row.relaunchCount,
              dueInSeconds: ((row.availableAtMs ?? 0) - (facts.nowMs ?? 0)) / 1000,
              wakeEvent: row.wakeEvent,
              wakeStep: row.wakeStep,
            })),
            'the runs of the task after the first pass',
          )
          .toEqual([
            {
              attempt: 1,
              state: 'sleeping',
              leaseEndsAtMs: null,
              claimGen: 1,
              activatedGen: 1,
              relaunchCount: 0,
              dueInSeconds: 30,
              wakeEvent: 'go',
              wakeStep: '$await:go',
            },
          ])
        expect
          .soft(
            facts?.waits.map((wait) => [wait.stepName, wait.eventName, wait.status]),
            'the waits of the task after the first pass',
          )
          .toEqual([['$await:go', 'go', 'waiting']])
        expect.soft(await f.store.sweep(Q, 10), 'what a sweep takes').toEqual([])
      } finally {
        await f.close()
      }
    })

    it('a payload beside a sleep, the sleep started first: the await answers the payload, stored by the pass that was handed it', async () => {
      const f = await open(makeFixture, 'wake-answer payload')
      try {
        const run = await drive(f, SLEEP_FIRST_UNDER_PROMISE_ALL, {
          firstSuspension: 'the await registers first',
          actions: [{ atSeconds: 20, act: () => f.store.emitEvent(Q, 'go', '{"late":1}') }],
        })
        expect.soft(wakePasses(run), 'the passes that were handed a wake').toEqual([
          {
            atSeconds: 20,
            wake: { event: 'go', step: '$await:go', payloadJson: '{"late":1}' },
            wakeMemoAfter: '{"payloadJson":"{\\"late\\":1}"}',
          },
        ])
        expect.soft(run.result, 'what the task completed with').toEqual(['got:{"late":1}', 'slept'])
        expect.soft(run.endedAtSeconds, 'when the task ended').toBe(120)
      } finally {
        await f.close()
      }
    })

    /** A task with one await of `go` that times out at 30 seconds, and what its pass of that wake does first. */
    const afterTheWake = (onTheWakePass: () => unknown) => {
      let passes = 0
      return async (ctx: TaskContext) => {
        passes++
        // The second pass is the one that is handed the timeout.
        if (passes === 2) {
          const ended = await onTheWakePass()
          if (ended !== undefined) return ended
        }
        return answered(ctx.awaitEvent('go', { timeoutSeconds: 30 }))
      }
    }

    it('a pass that is handed a timeout and fails before its await: the timeout is stored, and the retry answers it', async () => {
      const f = await open(makeFixture, 'wake-answer fails')
      try {
        const run = await drive(
          f,
          afterTheWake(() => {
            throw new Error('the pass that was handed the wake fails')
          }),
          { spawn: { maxAttempts: 2, retryStrategy: { kind: 'fixed', baseSeconds: 0 } } },
        )
        expect.soft(wakePasses(run), 'the passes that were handed a wake').toEqual([
          { atSeconds: 30, wake: TIMED_OUT, wakeMemoAfter: STORED_TIMEOUT },
          { atSeconds: 30, wake: TIMED_OUT, wakeMemoAfter: STORED_TIMEOUT },
        ])
        expect
          .soft(run.passes.map((pass) => pass.outcome))
          .toEqual(['suspended', 'retry-scheduled', 'completed'])
        expect.soft(run.result, 'what the task completed with').toBe('timeout')
        expect.soft(run.endedAtSeconds, 'when the task ended').toBe(30)
      } finally {
        await f.close()
      }
    })

    it('a pass that is handed a timeout and completes without its await: the task ends, and the timeout is stored', async () => {
      const f = await open(makeFixture, 'wake-answer completes')
      try {
        const run = await drive(
          f,
          afterTheWake(() => 'done without the await'),
        )
        expect
          .soft(wakePasses(run), 'the passes that were handed a wake')
          .toEqual([{ atSeconds: 30, wake: TIMED_OUT, wakeMemoAfter: STORED_TIMEOUT }])
        expect.soft({ state: run.state, result: run.result }).toEqual({
          state: 'completed',
          result: 'done without the await',
        })
      } finally {
        await f.close()
      }
    })

    it('a pass that is handed a timeout and loses its lease before it stores anything: the next pass is handed the wake again and answers the timeout', async () => {
      const f = await open(makeFixture, 'wake-answer lease')
      try {
        const run = await drive(
          f,
          afterTheWake(() => undefined),
          {
            duringPass: async (pass, claimed) => {
              if (pass !== 1) return
              // An expired lease still writes: the sweep is what takes the run away.
              await f.store.expireLeaseNow(Q, claimed.runId, claimed.claimToken)
              await f.store.sweep(Q, 10)
            },
          },
        )
        expect.soft(wakePasses(run), 'the passes that were handed a wake').toEqual([
          { atSeconds: 30, wake: TIMED_OUT, wakeMemoAfter: undefined },
          // The run the sweep placed is claimed at the next look, ten seconds on.
          { atSeconds: 40, wake: TIMED_OUT, wakeMemoAfter: STORED_TIMEOUT },
        ])
        expect
          .soft(run.passes.map((pass) => pass.outcome))
          .toEqual(['suspended', 'lease-lost', 'completed'])
        expect.soft(run.result, 'what the task completed with').toBe('timeout')
      } finally {
        await f.close()
      }
    })

    it('a pass that is handed a timeout while its task is cancelled: the pass stores nothing and the task stays cancelled', async () => {
      const f = await open(makeFixture, 'wake-answer cancelled')
      try {
        const run = await drive(
          f,
          afterTheWake(() => undefined),
          {
            duringPass: async (pass, claimed) => {
              if (pass === 1) await f.store.cancelTask(Q, claimed.taskId)
            },
          },
        )
        expect
          .soft(wakePasses(run), 'the passes that were handed a wake')
          .toEqual([{ atSeconds: 30, wake: TIMED_OUT, wakeMemoAfter: undefined }])
        expect.soft(run.passes.map((pass) => pass.outcome)).toEqual(['suspended', 'cancelled'])
        expect.soft(run.state).toBe('cancelled')
      } finally {
        await f.close()
      }
    })
  })

  /**
   * Two flows that record under one step name. The name is numbered in the order the calls
   * arrive, so the flow whose result reaches it first takes `rec`, on every pass. The pass
   * that is handed the timeout hands it to the awaiting flow while the other flow is
   * suspending the run, and what that flow stores before the park lands is read by the pass
   * after it.
   */
  describe(`flows that share a step name, one behind a sleep and one behind an await that times out [${dialect}]`, () => {
    const awaitingFlow = async (ctx: TaskContext, turnsBeforeItsStep = 0) => {
      const waited = await answered(ctx.awaitEvent('go', { timeoutSeconds: 30 }))
      await turns(turnsBeforeItsStep)
      return [waited, await ctx.step('rec', () => 'the awaiting flow')]
    }
    const sleepingFlow = async (ctx: TaskContext, turnsBeforeItsStep = 0) => {
      await ctx.sleepFor(100)
      await turns(turnsBeforeItsStep)
      return ['slept', await ctx.step('rec', () => 'the sleeping flow')]
    }
    const ORDERS: Record<string, TaskHandler> = {
      'the awaiting flow started first': (ctx) => {
        const waited = awaitingFlow(ctx)
        const slept = sleepingFlow(ctx)
        return Promise.all([waited, slept])
      },
      'the sleeping flow started first': (ctx) => {
        const slept = sleepingFlow(ctx)
        const waited = awaitingFlow(ctx)
        return Promise.all([waited, slept])
      },
    }
    const STORES: Record<string, DriveOptions> = {
      'a store that answers at once': {},
      'a store whose checkpoint writes take a turn': { overANetwork: true },
      'a store whose suspension takes three turns': { parkTurns: 3 },
    }
    for (const [order, task] of Object.entries(ORDERS)) {
      for (const [store, options] of Object.entries(STORES)) {
        it(`${order}, on ${store}: each flow is handed the step it ran`, async () => {
          const f = await open(makeFixture, `wake-answer shared ${order} ${store}`)
          try {
            const run = await drive(f, task, {
              ...options,
              firstSuspension: 'the await registers first',
            })
            expect
              .soft(
                run.result,
                'mutation-verdict:behavior:a-sleep-takes-a-number-while-a-recorded-result-is-unhanded',
              )
              .toEqual([
                ['timeout', 'the awaiting flow'],
                ['slept', 'the sleeping flow'],
              ])
            expect.soft(run.endedAtSeconds, 'when the task ended').toBe(130)
          } finally {
            await f.close()
          }
        })
      }
    }

    /**
     * The same two flows, and then a sleep, so one more pass replays both from what they
     * stored. A step name is numbered in the order the calls arrive, so that pass must bring
     * each flow to its step in the order of the pass that stored the two results, however
     * many promise turns a flow takes between its wait and its step, and whichever
     * suspension the first pass took.
     */
    const TURNS = [0, 1, 2, 3, 6]
    const REPLAYED_ORDERS: Record<string, (awaiter: number, sleeper: number) => TaskHandler> = {
      'the awaiting flow started first': (awaiter, sleeper) => async (ctx) => {
        const waited = awaitingFlow(ctx, awaiter)
        const slept = sleepingFlow(ctx, sleeper)
        const both = await Promise.all([waited, slept])
        await ctx.sleepFor(1)
        return both
      },
      'the sleeping flow started first': (awaiter, sleeper) => async (ctx) => {
        const slept = sleepingFlow(ctx, sleeper)
        const waited = awaitingFlow(ctx, awaiter)
        const both = await Promise.all([waited, slept])
        await ctx.sleepFor(1)
        return both
      },
    }
    const REPLAYED_STORES: Record<string, DriveOptions> = {
      'a store that answers at once': {},
      'a store whose checkpoint writes take a turn': { overANetwork: true },
    }
    const FIRSTS: FirstSuspension[] = ['the await registers first', 'the sleep suspends first']
    for (const first of FIRSTS) {
      for (const [order, taskOf] of Object.entries(REPLAYED_ORDERS)) {
        for (const [store, options] of Object.entries(REPLAYED_STORES)) {
          for (const awaiter of TURNS) {
            for (const sleeper of TURNS) {
              it(`${first}, ${order}, on ${store}, the awaiting flow ${awaiter} turns and the sleeping flow ${sleeper} turns before its step, and then a sleep: the pass after the sleep hands each flow the step it ran`, async () => {
                const f = await open(
                  makeFixture,
                  `wake-answer replayed ${first} ${order} ${store} ${awaiter} ${sleeper}`,
                )
                try {
                  const run = await drive(f, taskOf(awaiter, sleeper), {
                    ...options,
                    firstSuspension: first,
                  })
                  expect
                    .soft(
                      run.result,
                      'mutation-verdict:behavior:a-pass-that-is-handed-no-wake-owes-its-first-turn-too',
                    )
                    .toEqual([
                      ['timeout', 'the awaiting flow'],
                      ['slept', 'the sleeping flow'],
                    ])
                  expect.soft(run.endedAtSeconds, 'when the task ended').toBe(140)
                } finally {
                  await f.close()
                }
              })
            }
          }
        }
      }
    }

    /**
     * What the turn does not order, pinned as the engine has it today (DESIGN.md §3.2, what
     * the order does not close). No wake is part of this program. The second sleep is made
     * alone, while the other flow is three promise turns from its step, so it parks the run
     * with no number, and that flow's step lands before the park. The pass after the sleep
     * hands the sleeping flow its sleep as soon as the call is made: it reaches the shared
     * name first, and it is handed the row the other flow stored.
     */
    it("known gap: a sleep made alone while another flow is three promise turns from a step under the same name is handed that flow's row by the pass after it", async () => {
      const f = await open(
        makeFixture,
        'wake-answer a sleep made alone beside a flow between calls',
      )
      try {
        const run = await drive(f, async (ctx) => {
          await ctx.sleepFor(100)
          const stepping = (async () => {
            await turns(3)
            return ctx.step('rec', () => 'the stepping flow')
          })()
          const sleeping = (async () => {
            await ctx.sleepFor(50)
            return ctx.step('rec', () => 'the sleeping flow')
          })()
          return Promise.all([stepping, sleeping])
        })
        expect.soft(run.state).toBe('completed')
        expect
          .soft(run.result, 'what each flow was handed: right is its own, in both places')
          .toEqual(['the stepping flow', 'the stepping flow'])
        expect.soft(run.endedAtSeconds, 'when the task ended').toBe(150)
      } finally {
        await f.close()
      }
    })
  })

  /**
   * The answer of a wake is stored with a number before the task function runs, and a result
   * the pass produces waits behind every number an earlier pass recorded. A task function
   * may make another call before it reaches the await the wake answers: a step that failed
   * on the pass before, or a step named after the attempt. Nothing else is pending beside
   * that call, so its result has nothing to be handed over after, and the pass does not
   * hold its claim for it.
   */
  describe(`a result a pass produces before it reaches the await its wake answered [${dialect}]`, () => {
    /** The passes of a run, and the seconds each held its claim for the clock. */
    const held = (run: Driven) =>
      run.passes.map(({ atSeconds, wake, outcome, heldSeconds }) => ({
        atSeconds,
        wake: wake?.step,
        outcome,
        heldSeconds,
      }))

    it('a step that failed and was caught on the first pass, made again on the pass an event wakes: the pass ends with no second of its clock and the await is handed the event', async () => {
      const f = await open(makeFixture, 'wake-answer a step that failed before the await')
      let down = true
      try {
        const run = await drive(
          f,
          async (ctx) => {
            let note = 'skipped'
            try {
              note = await ctx.step('notify', async () => {
                if (down) throw new Error('down')
                return 'sent'
              })
            } catch {
              // The note is best effort.
            }
            return [note, await ctx.awaitEvent('go')]
          },
          {
            actions: [
              goIsSentAt20(f, () => {
                down = false
              }),
            ],
          },
        )
        // The marked assertion ends the case, so that a failure under the mutation carries one message.
        expect(
          held(run),
          'mutation-verdict:behavior:a-result-made-alone-does-not-wait-for-the-answer-of-the-wake',
        ).toEqual([
          { atSeconds: 0, wake: undefined, outcome: 'suspended', heldSeconds: 0 },
          { atSeconds: 20, wake: '$await:go', outcome: 'completed', heldSeconds: 0 },
        ])
        expect.soft(run.result, 'what the task completed with').toEqual(['sent', '{"sent":1}'])
        expect.soft(run.endedAtSeconds, 'when the task ended').toBe(20)
      } finally {
        await f.close()
      }
    })

    it('a step named after the attempt, then an await that times out at 30 seconds, and one failure of the first attempt: the second attempt ends with no second of its clock and the await is handed the timeout', async () => {
      const f = await open(makeFixture, 'wake-answer a step named after the attempt')
      try {
        const run = await drive(
          f,
          async (ctx) => {
            await ctx.step(`try-${ctx.attempt}`, () => ctx.attempt)
            const waited = await answered(ctx.awaitEvent('go', { timeoutSeconds: 30 }))
            if (ctx.attempt === 1) throw new Error('once')
            return waited
          },
          { spawn: { maxAttempts: 3, retryStrategy: { kind: 'fixed', baseSeconds: 10 } } },
        )
        expect
          .soft(held(run), 'the passes, and the seconds each held its claim for the clock')
          .toEqual([
            { atSeconds: 0, wake: undefined, outcome: 'suspended', heldSeconds: 0 },
            { atSeconds: 30, wake: '$await:go', outcome: 'retry-scheduled', heldSeconds: 0 },
            { atSeconds: 40, wake: '$await:go', outcome: 'completed', heldSeconds: 0 },
          ])
        expect.soft(run.result, 'what the task completed with').toBe('timeout')
        expect.soft(run.endedAtSeconds, 'when the task ended').toBe(40)
      } finally {
        await f.close()
      }
    })

    /**
     * Why the rule asks that the call was beside no other. The noting flow's step is new on
     * the pass the event wakes. While it is being stored, the other flow starts a step that
     * fails once the store has answered the first flow, and then makes the await. A call that is pending may
     * lead to the await, so the stored result waits for it, and its marker says it came
     * after the answer: the pass after the sleep hands the two over in the same order. Given
     * up for that result, the answer's number would let the pass of the wake hand the step
     * over first, where the pass after it hands the answer over first.
     */
    it('a step stored while another flow runs a step that fails and then makes the await: the pass an event wakes and the pass after it hand the answer over first', async () => {
      const f = await open(makeFixture, 'wake-answer a step beside a call that leads to the await')
      let down = true
      const handed: string[][] = []
      let settled = async () => {}
      try {
        const run = await drive(
          f,
          async (ctx) => {
            const order: string[] = []
            handed.push(order)
            const noting = (async () => {
              try {
                await ctx.step('notify', async () => {
                  if (down) throw new Error('down')
                  return 'sent'
                })
                order.push('notify')
              } catch {
                // The note is best effort.
              }
            })()
            const awaiting = (async () => {
              await f.clock.yieldTurn()
              try {
                await ctx.step('ask', async () => {
                  // The question is open until the store has answered what the note's flow asks of it.
                  for (let round = 0; round < 3; round++) {
                    await f.clock.yieldTurn()
                    await settled()
                  }
                  await f.clock.yieldTurn()
                  throw new Error('no answer')
                })
              } catch {
                // The question is best effort too.
              }
              await ctx.awaitEvent('go')
              order.push('go')
            })()
            await Promise.all([noting, awaiting])
            await ctx.sleepFor(10)
          },
          {
            overANetwork: true,
            asAPassStarts: (idle) => {
              settled = idle
            },
            actions: [
              goIsSentAt20(f, () => {
                down = false
              }),
            ],
          },
        )
        expect
          .soft(
            handed,
            'mutation-verdict:behavior:a-result-made-beside-another-call-waits-for-the-answer-of-the-wake',
          )
          .toEqual([[], ['go', 'notify'], ['go', 'notify']])
        expect
          .soft(held(run), 'the passes, and the seconds each held its claim for the clock')
          .toEqual([
            { atSeconds: 0, wake: undefined, outcome: 'suspended', heldSeconds: 0 },
            { atSeconds: 20, wake: '$await:go', outcome: 'suspended', heldSeconds: 0 },
            { atSeconds: 30, wake: undefined, outcome: 'completed', heldSeconds: 0 },
          ])
        expect.soft(run.endedAtSeconds, 'when the task ended').toBe(30)
      } finally {
        await f.close()
      }
    })

    /**
     * A flow the context cannot see. The asking flow emits an event and then makes the await,
     * and an emit takes no number and is no call the context counts, so while the emit is
     * unanswered the pass reads as one with nothing else pending. The noting flow's step
     * failed on the first pass and is new on the pass the event wakes, and two steps beside
     * each other separate it from its own call under the name both flows use. Whatever the
     * emit takes, the pass of the wake and the pass after it hand each flow the row it stored.
     */
    for (const emits of [0, 1, 3, 6, 12, 30]) {
      for (const overANetwork of [false, true]) {
        it(`a flow that emits before its await, the emit ${emits} turns from the store${overANetwork ? ' and each checkpoint write one' : ''}, beside a flow whose step is new on the pass an event wakes: the pass after the wake's hands each flow the row it stored`, async () => {
          const f = await open(makeFixture, `wake-answer an emit ${emits} ${overANetwork}`)
          let down = true
          try {
            const run = await drive(
              f,
              async (ctx) => {
                const asking = (async () => {
                  await ctx.emitEvent('request', '{}')
                  await ctx.awaitEvent('go')
                  return ctx.step('rec', () => 'the asking flow')
                })()
                const noting = (async () => {
                  try {
                    await ctx.step('notify', () => {
                      if (down) throw new Error('down')
                    })
                  } catch {
                    return 'skipped'
                  }
                  const noted = async (name: string, turnsBefore: number) => {
                    await turns(turnsBefore)
                    return ctx.step(name, () => name)
                  }
                  await Promise.all([noted('p', 0), noted('q', 4)])
                  return ctx.step('rec', () => 'the noting flow')
                })()
                const both = await Promise.all([asking, noting])
                await ctx.sleepFor(10)
                return both
              },
              {
                overANetwork,
                emitTurns: { first: emits, later: emits },
                actions: [
                  goIsSentAt20(f, () => {
                    down = false
                  }),
                ],
              },
            )
            expect(
              run.result,
              'what each flow was handed: right is its own, in both places',
            ).toEqual(['the asking flow', 'the noting flow'])
          } finally {
            await f.close()
          }
        })
      }
    }

    /**
     * What the rule does not reach, pinned as the engine has it today (DESIGN.md §3.2, the
     * cost of the answer's number). The two steps are new on the pass the event wakes, and
     * each is stored beside the other, so neither is alone and both wait behind the answer's
     * number for a beat: half of the lease of 60 seconds. Their markers put them after the
     * answer, and the task function makes them before the await, so the pass after the sleep
     * waits a beat for them again.
     */
    it('known gap: two steps that failed on the first pass, stored beside each other on the pass an event wakes, and then the await: that pass and the pass after it each hold the claim for 30 seconds', async () => {
      const f = await open(makeFixture, 'wake-answer two steps that failed before the await')
      let down = true
      try {
        const run = await drive(
          f,
          async (ctx) => {
            const note = async (name: string, turnsBefore: number) => {
              await turns(turnsBefore)
              try {
                return await ctx.step(`notify-${name}`, async () => {
                  if (down) throw new Error('down')
                  return name
                })
              } catch {
                return 'skipped'
              }
            }
            const notes = await Promise.all([note('a', 0), note('b', 4)])
            const event = await ctx.awaitEvent('go')
            await ctx.sleepFor(10)
            return [notes, event]
          },
          {
            actions: [
              goIsSentAt20(f, () => {
                down = false
              }),
            ],
          },
        )
        expect
          .soft(held(run), 'the passes, and the seconds each held its claim for the clock')
          .toEqual([
            { atSeconds: 0, wake: undefined, outcome: 'suspended', heldSeconds: 0 },
            { atSeconds: 20, wake: '$await:go', outcome: 'suspended', heldSeconds: 30 },
            { atSeconds: 60, wake: undefined, outcome: 'completed', heldSeconds: 30 },
          ])
        expect.soft(run.result, 'what the task completed with').toEqual([['a', 'b'], '{"sent":1}'])
        expect.soft(run.endedAtSeconds, 'when the task ended').toBe(90)
      } finally {
        await f.close()
      }
    })

    /**
     * What the rule does not reach, pinned as the engine has it today (DESIGN.md §3.2, the
     * cost of the answer's number). The rule knows the answer's number on the pass that was
     * handed the wake. Here the first attempt is handed the event, sleeps, and fails after
     * the sleep, so the second attempt is handed no wake. Its step is new, the answer's
     * number is recorded ahead of it and reads as any other number of an earlier pass, and
     * the result waits behind it for a beat: half of the lease of 60 seconds.
     */
    it('known gap: a step named after the attempt, an await an event answers, a sleep, and one failure after the sleep: the second attempt is handed no wake and holds its claim for 30 seconds', async () => {
      const f = await open(makeFixture, 'wake-answer a step named after the attempt and a sleep')
      try {
        const run = await drive(
          f,
          async (ctx) => {
            await ctx.step(`try-${ctx.attempt}`, () => ctx.attempt)
            const event = await ctx.awaitEvent('go')
            await ctx.sleepFor(10)
            if (ctx.attempt === 1) throw new Error('once')
            return event
          },
          {
            spawn: { maxAttempts: 3, retryStrategy: { kind: 'fixed', baseSeconds: 10 } },
            actions: [goIsSentAt20(f)],
          },
        )
        expect
          .soft(held(run), 'the passes, and the seconds each held its claim for the clock')
          .toEqual([
            { atSeconds: 0, wake: undefined, outcome: 'suspended', heldSeconds: 0 },
            { atSeconds: 20, wake: '$await:go', outcome: 'suspended', heldSeconds: 0 },
            { atSeconds: 30, wake: undefined, outcome: 'retry-scheduled', heldSeconds: 0 },
            { atSeconds: 40, wake: undefined, outcome: 'completed', heldSeconds: 30 },
          ])
        expect.soft(run.result, 'what the task completed with').toBe('{"sent":1}')
        expect.soft(run.endedAtSeconds, 'when the task ended').toBe(70)
      } finally {
        await f.close()
      }
    })
  })
}

/** A store over libSQL with the watch on it and its breaches in hand, for the cases of the watch itself. */
async function watched(seed: string) {
  const { raw, admin } = await openTestDb()
  const { store, violations } = watchingWakes(
    new LibsqlSchedulerStore(raw, seededIdSource(new Rng(seed))),
  )
  await admin.setFakeNowEpochMs(1_000_000)
  /** Claim what is due and activate it, as a worker does before anything else. */
  const claimed = async (token: string) => {
    const [run] = await store.claim(Q, token, { leaseSeconds: 60, limit: 1 })
    if (run === undefined) throw new Error('nothing is due')
    const activated = await store.activate(Q, run.runId, run.claimToken, run.claimGen)
    if (activated === null) throw new Error('the claim was not activated')
    return activated
  }
  /**
   * A task parked on `go` with a timeout of 30 seconds that has come due, and the claim that
   * is handed the timeout.
   */
  const handedATimeout = async () => {
    await store.spawn(Q, 'job', '{}')
    const first = await claimed('w1')
    await store.getCheckpoints(Q, first.taskId, first.attempt)
    await store.awaitEvent(Q, first.taskId, first.runId, first.claimToken, '$await:go', 'go', 30)
    await admin.setFakeNowEpochMs(1_030_000)
    const run = await claimed('w2')
    expect(run.wake).toEqual(TIMED_OUT)
    return run
  }
  /** Put a checkpoint named `name` among the task's, as a row and not through the port. */
  const holds = async (run: { taskId: string; runId: string }, name: string) => {
    await raw.batch('t', [
      {
        sql: `INSERT INTO checkpoints (task_id, checkpoint_name, queue, state, owner_run_id, owner_attempt, updated_at_ms)
              VALUES (?, ?, ?, ?, ?, 1, 1000000)`,
        args: [run.taskId, name, Q, STORED_TIMEOUT, run.runId],
      },
    ])
  }
  return { raw, admin, store, violations, claimed, handedATimeout, holds }
}
type Watched = Awaited<ReturnType<typeof watched>>
type Handed = Awaited<ReturnType<Watched['handedATimeout']>>

/** Store the marker of the wake's answer and then the answer, as the SDK does. */
async function storeTheAnswer(f: Watched, run: Handed, answer = STORED_TIMEOUT): Promise<void> {
  const put = (name: string, state: string) =>
    f.store.setCheckpoint(Q, run.taskId, run.runId, run.claimToken, name, state, 60)
  await put('$order:1', '"$await:go"')
  await put('$await:go', answer)
}

const A_SLEEP = { key: '$sleep', stateJson: '{"inSeconds":100}' }

/**
 * The watch reads the rule off the port (`watchingWakes`), so each case here is a pass
 * written by hand against the store: what a worker that broke the rule would send.
 */
describe('the watch on every store a test of the SDK builds', () => {
  const ahead = (call: string) =>
    `the pass that was handed a wake for '$await:go' called ${call} before it stored the wake's answer`
  /** The calls a pass makes under its claim that are not the wake's answer, with what the watch says of each. */
  const CALLS: Record<
    string,
    { call: (f: Watched, run: Handed) => Promise<unknown>; says: string }
  > = {
    'suspends for a sleep': {
      call: (f, run) =>
        f.store.suspendRun(Q, run.runId, run.claimToken, { inSeconds: 100 }, A_SLEEP),
      says: ahead('suspendRun'),
    },
    'chains to another pass': {
      call: (f, run) => f.store.reschedule(Q, run.runId, run.claimToken, { inSeconds: 0 }),
      says: ahead('reschedule'),
    },
    completes: {
      call: (f, run) => f.store.complete(Q, run.runId, run.claimToken, '"done"'),
      says: ahead('complete'),
    },
    fails: {
      call: (f, run) => f.store.fail(Q, run.runId, run.claimToken, '{"name":"Boom"}', null),
      says: ahead('fail'),
    },
    'parks the run on another event': {
      call: (f, run) =>
        f.store.awaitEvent(Q, run.taskId, run.runId, run.claimToken, '$await:other', 'other', null),
      says: ahead('awaitEvent'),
    },
    'stores a step': {
      call: (f, run) =>
        f.store.setCheckpoint(Q, run.taskId, run.runId, run.claimToken, 'a-step', '1', 60),
      says: ahead(`setCheckpoint for 'a-step'`),
    },
  }
  for (const [what, { call, says }] of Object.entries(CALLS)) {
    it(`fails a pass that is handed a wake and ${what} before it stores the wake's answer`, async () => {
      const f = await watched(`watch ${what}`)
      try {
        const run = await f.handedATimeout()
        await f.store.getCheckpoints(Q, run.taskId, run.attempt)
        await call(f, run)
        expect(
          f.violations,
          'mutation-verdict:behavior:the-watch-fails-a-pass-that-ends-before-its-wake-is-answered',
        ).toEqual([says])
      } finally {
        f.raw.close()
      }
    })
  }

  it('passes a pass that stores the marker and the answer first, and fails one that stores another answer', async () => {
    const stores = async (seed: string, answer: string) => {
      const f = await watched(seed)
      try {
        const run = await f.handedATimeout()
        await f.store.getCheckpoints(Q, run.taskId, run.attempt)
        await storeTheAnswer(f, run, answer)
        await f.store.complete(Q, run.runId, run.claimToken, '"done"')
        return f.violations
      } finally {
        f.raw.close()
      }
    }
    expect(await stores('watch answer', STORED_TIMEOUT)).toEqual([])
    expect(
      await stores('watch another answer', '{"payloadJson":"{}"}'),
      'mutation-verdict:behavior:the-watch-fails-a-pass-that-stores-another-answer-than-its-wake',
    ).toEqual([
      `the pass that was handed a wake for '$await:go' stored {"payloadJson":"{}"} for it, and the wake carried {"timedOut":true}`,
    ])
  })

  it('fails a pass that stores the answer of its wake with no marker before it, and one that stores the marker under another number than the next', async () => {
    const stores = async (seed: string, recorded: string[], writes: [string, string][]) => {
      const f = await watched(seed)
      try {
        const run = await f.handedATimeout()
        for (const name of recorded) await f.holds(run, name)
        await f.store.getCheckpoints(Q, run.taskId, run.attempt)
        for (const [name, state] of writes) {
          await f.store.setCheckpoint(Q, run.taskId, run.runId, run.claimToken, name, state, 60)
        }
        await f.store.complete(Q, run.runId, run.claimToken, '"done"')
        return f.violations
      } finally {
        f.raw.close()
      }
    }
    const MARKER = '"$await:go"'
    const ANSWER: [string, string] = ['$await:go', STORED_TIMEOUT]
    expect
      .soft(
        await stores('watch no marker', [], [ANSWER]),
        'mutation-verdict:behavior:the-watch-fails-an-answer-of-a-wake-stored-with-no-marker',
      )
      .toEqual([
        "the pass that was handed a wake for '$await:go' stored its answer with no marker before it",
      ])
    expect
      .soft(
        await stores('watch marker 1 of 3', ['$order:2'], [['$order:1', MARKER], ANSWER]),
        'mutation-verdict:behavior:the-watch-fails-a-marker-under-another-number-than-the-next',
      )
      .toEqual([
        "the pass that was handed a wake for '$await:go' stored its marker under $order:1, and the next number is 3",
      ])
    expect
      .soft(await stores('watch marker 3 of 3', ['$order:2'], [['$order:3', MARKER], ANSWER]))
      .toEqual([])
  })

  it('passes a pass of a task that is rolling back, and a pass whose checkpoints hold the answer', async () => {
    for (const held of [SAGA_PHASE_CHECKPOINT, '$await:go']) {
      const f = await watched(`watch excused ${held}`)
      try {
        const run = await f.handedATimeout()
        await f.holds(run, held)
        await f.store.getCheckpoints(Q, run.taskId, run.attempt)
        // The store refuses this call of a task that is rolling back. The watch has judged it by then.
        await f.store
          .suspendRun(Q, run.runId, run.claimToken, { inSeconds: 100 }, A_SLEEP)
          .catch(() => {})
        expect(f.violations, held).toEqual([])
      } finally {
        f.raw.close()
      }
    }
  })

  it('fails a wait that is registered again for an answer a pass stored', async () => {
    const f = await watched('watch again')
    try {
      const run = await f.handedATimeout()
      await f.store.getCheckpoints(Q, run.taskId, run.attempt)
      await storeTheAnswer(f, run)
      await f.store.awaitEvent(Q, run.taskId, run.runId, run.claimToken, '$await:go', 'go', 30)
      expect(
        f.violations,
        'mutation-verdict:behavior:the-watch-fails-a-wait-registered-again-for-a-stored-answer',
      ).toEqual([`awaitEvent registered a wait for '$await:go', whose answer a pass had stored`])
    } finally {
      f.raw.close()
    }
  })

  // The false negative of the watch. It ties a wait to a stored answer by the step, so a
  // worker that named its awaits another way on the pass after is not seen: the answer is
  // on record, nothing reads it, and the task waits a second time.
  it('passes a pass that stores the answer when the pass after it waits again under another step, which loses the timeout all the same', async () => {
    const f = await watched('watch false negative')
    try {
      const run = await f.handedATimeout()
      await f.store.getCheckpoints(Q, run.taskId, run.attempt)
      await storeTheAnswer(f, run)
      await f.store.suspendRun(Q, run.runId, run.claimToken, { inSeconds: 100 }, A_SLEEP)
      await f.admin.setFakeNowEpochMs(1_130_000)
      const next = await f.claimed('w3')
      expect(next.wake).toBeUndefined()
      await f.store.getCheckpoints(Q, next.taskId, next.attempt)
      const again = await f.store.awaitEvent(
        Q,
        next.taskId,
        next.runId,
        next.claimToken,
        '$await:go#2',
        'go',
        30,
      )
      // The run is parked for 30 seconds more on an await that timed out 100 seconds ago.
      expect(again).toEqual({ emitted: false })
      expect(f.violations).toEqual([])
    } finally {
      f.raw.close()
    }
  })

  it('is on every store a test of the SDK builds: each is made inside watchingWakes or watchedStore', () => {
    const directory = new URL('.', import.meta.url)
    const unwatched = readdirSync(directory)
      .filter((file) => file.endsWith('.ts'))
      .flatMap((file) => {
        const source = readFileSync(new URL(file, directory), 'utf8')
        return [...source.matchAll(/(?:(\w+)\(\s*)?new \w*SchedulerStore\(/g)]
          .filter(([, wrapper]) => wrapper !== 'watchingWakes' && wrapper !== 'watchedStore')
          .map(([made]) => `${file}: ${made}`)
      })
    expect(unwatched).toEqual([])
  })
})

/**
 * The SDK's own hold on the rule: a context is made only of the checkpoints that
 * `replayCheckpoints` loaded for its run, and that function stores the wake's answer.
 */
describe('a context is made only of the checkpoints that were loaded with the answer of its wake', () => {
  /** The store of `f`, with the name of each call made through it. */
  const traced = (f: Watched) => {
    const calls: string[] = []
    const store = new Proxy(f.store, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver)
        if (typeof value !== 'function') return value
        return (...args: unknown[]) => {
          calls.push(prop === 'setCheckpoint' ? `setCheckpoint ${String(args[4])}` : String(prop))
          return (value as AnyCall).apply(target, args)
        }
      },
    })
    return { store, calls }
  }

  it('stores the answer under a number: of two flows that share a step name, one behind a sleep that started first and one behind the await, each is handed the step it ran', async () => {
    // The watch is read at the end and not while the task runs, so with no marker stored the
    // case fails on what the flows were handed.
    const w = await watched('wake-answer numbered answer')
    const f: Fixture = { store: w.store, ...(await fakeClockOver(w.admin)), close: async () => {} }
    const run = await drive(
      f,
      (ctx) => {
        const slept = (async () => {
          await ctx.sleepFor(100)
          return ['slept', await ctx.step('rec', () => 'the sleeping flow')]
        })()
        const waited = (async () => {
          const waitedFor = await answered(ctx.awaitEvent('go', { timeoutSeconds: 30 }))
          return [waitedFor, await ctx.step('rec', () => 'the awaiting flow')]
        })()
        return Promise.all([waited, slept])
      },
      { firstSuspension: 'the await registers first' },
    )
    expect(
      run.result,
      'mutation-verdict:behavior:the-answer-of-a-wake-is-stored-as-a-recorded-result',
    ).toEqual([
      ['timeout', 'the awaiting flow'],
      ['slept', 'the sleeping flow'],
    ])
    expect(w.violations).toEqual([])
  })

  it('stores the marker and then the answer before the task function runs, and stores nothing where the answer is', async () => {
    const f = await watched('context loaded')
    try {
      const run = await f.handedATimeout()
      const { store, calls } = traced(f)
      const loaded = await replayCheckpoints(store, Q, run)
      expect(
        calls,
        'mutation-verdict:behavior:the-answer-of-a-wake-is-stored-before-the-task-function-runs',
      ).toContain('setCheckpoint $await:go')
      expect(calls, 'the calls of the pass before the task function ran').toEqual([
        'getCheckpoints',
        'setCheckpoint $order:1',
        'setCheckpoint $await:go',
      ])
      expect(loaded.map((checkpoint) => [checkpoint.checkpointName, checkpoint.stateJson])).toEqual(
        [
          ['$order:1', '"$await:go"'],
          ['$await:go', STORED_TIMEOUT],
        ],
      )
      calls.length = 0
      await replayCheckpoints(store, Q, run)
      expect(
        calls,
        'mutation-verdict:behavior:a-wake-whose-answer-is-stored-is-left-alone',
      ).toEqual(['getCheckpoints'])
      expect(f.violations).toEqual([])
    } finally {
      f.raw.close()
    }
  })

  it('loads from a store that keeps the list it answers with, and from one that freezes it: the answer is stored and the list of the store is left as it was', async () => {
    for (const frozen of [false, true]) {
      const f = await watched(`context list of the store ${frozen}`)
      try {
        const run = await f.handedATimeout()
        const answers: unknown[][] = []
        const store = new Proxy(f.store, {
          get(target, prop, receiver) {
            const value = Reflect.get(target, prop, receiver)
            if (typeof value !== 'function') return value
            return async (...args: unknown[]) => {
              const answer = await (value as AnyCall).apply(target, args)
              if (prop !== 'getCheckpoints') return answer
              answers.push(answer as unknown[])
              return frozen ? Object.freeze(answer) : answer
            }
          },
        })
        const loaded = await replayCheckpoints(store, Q, run).then(
          (list) => list.map((checkpoint) => checkpoint.checkpointName),
          (error: unknown) => String(error),
        )
        // The marked assertion ends the case, so that a failure under the mutation carries one message.
        expect(
          [frozen, loaded, answers],
          'mutation-verdict:behavior:the-loader-adds-the-answer-of-a-wake-to-its-own-copy-of-the-list',
        ).toEqual([frozen, ['$order:1', '$await:go'], [[]]])
        const stored = await f.store.getCheckpoints(Q, run.taskId, run.attempt)
        expect
          .soft(stored.map((checkpoint) => checkpoint.checkpointName).sort())
          .toEqual(['$await:go', '$order:1'])
        expect.soft(f.violations).toEqual([])
      } finally {
        f.raw.close()
      }
    }
  })

  it('stores nothing for the wake of a task that is rolling back', async () => {
    const f = await watched('context rolling back')
    try {
      const run = await f.handedATimeout()
      await f.holds(run, SAGA_PHASE_CHECKPOINT)
      const { store, calls } = traced(f)
      // The store refuses a step of a task that is rolling back, as it refuses a lost lease.
      const loading = await replayCheckpoints(store, Q, run).then(
        () => 'loaded',
        (error: unknown) => String(error),
      )
      expect(
        [loading, calls],
        'mutation-verdict:behavior:a-rollback-pass-stores-nothing-for-its-wake',
      ).toEqual(['loaded', ['getCheckpoints']])
    } finally {
      f.raw.close()
    }
  })

  // The answer of a wake is stored before the task function runs, so a permanent error of the
  // store at either write is not one the task can catch: it ends the pass as an outage does.
  it('ends the pass aborted where the store answers a permanent error to the marker of the answer or to the answer: the task function does not run, and the next pass is handed the wake again', async () => {
    for (const refused of ['$order:1', '$await:go']) {
      const f = await watched(`context permanent answer ${refused}`)
      try {
        // The worker activates the claim it is given, so these claims are left as claimed.
        const due = async (token: string) =>
          (await f.store.claim(Q, token, { leaseSeconds: 60, limit: 1 }))[0]
        await f.store.spawn(Q, 'job', '{}')
        const first = await f.claimed('w1')
        await f.store.getCheckpoints(Q, first.taskId, first.attempt)
        const parked = [
          Q,
          first.taskId,
          first.runId,
          first.claimToken,
          '$await:go',
          'go',
          30,
        ] as const
        await f.store.awaitEvent(...parked)
        await f.admin.setFakeNowEpochMs(1_030_000)
        const run = await due('w2')
        if (run === undefined) throw new Error('nothing is due')
        const store = new Proxy(f.store, {
          get(target, prop, receiver) {
            const value = Reflect.get(target, prop, receiver)
            if (typeof value !== 'function') return value
            return (...args: unknown[]) =>
              prop === 'setCheckpoint' && args[4] === refused
                ? Promise.reject(new PermanentStoreError('injected permanent answer'))
                : (value as AnyCall).apply(target, args)
          },
        })
        let ran = 0
        const reg = registry({
          job: async (ctx) => {
            ran++
            // A task that catches every error of its await, as it could before the answer
            // was stored ahead of it.
            return await answered(ctx.awaitEvent('go', { timeoutSeconds: 30 }))
          },
        })
        const clock = new FakeClock()
        const outcome = await runClaimedRun({ store, clock, registry: reg }, invocationOf(run))
        expect.soft([refused, outcome.kind, ran]).toEqual([refused, 'aborted', 0])
        // The lease recovers the run, and its next claim is handed the same wake.
        await f.admin.setFakeNowEpochMs(1_091_000)
        await f.store.sweep(Q, 10)
        await f.admin.setFakeNowEpochMs(1_101_000)
        const next = await due('w3')
        if (next === undefined) throw new Error('nothing is due')
        expect.soft(next.wake).toEqual(TIMED_OUT)
        const then = await runClaimedRun(
          { store: f.store, clock, registry: reg },
          invocationOf(next),
        )
        expect.soft([then.kind, ran]).toEqual(['completed', 1])
        expect
          .soft((await f.store.getTaskResult(Q, run.taskId))?.completedPayloadJson)
          .toBe('"timeout"')
        expect.soft(f.violations).toEqual([])
      } finally {
        f.raw.close()
      }
    }
  })

  // A context made by hand has no turn bound and no beat: only the worker binds them.
  it('a context made by hand from a loaded list, with no turn bound and no beat, hands over a result made before the await and then the answer of the wake', async () => {
    const f = await watched('context by hand')
    try {
      const run = await f.handedATimeout()
      const ctx = new ReplayContext(f.store, Q, run, await replayCheckpoints(f.store, Q, run))
      expect(await ctx.step('before', () => 'made')).toBe('made')
      expect(await answered(ctx.awaitEvent('go', { timeoutSeconds: 30 }))).toBe('timeout')
      expect(f.violations).toEqual([])
    } finally {
      f.raw.close()
    }
  })

  it('refuses checkpoints that were read from the store without the loader, and ones loaded for another run', async () => {
    const f = await watched('context refused')
    try {
      const run = await f.handedATimeout()
      const read = await f.store.getCheckpoints(Q, run.taskId, run.attempt)
      const refusal = 'a pass replays from the checkpoints replayCheckpoints loaded for its run'
      expect(
        () => new ReplayContext(f.store, Q, run, read as never),
        'mutation-verdict:behavior:a-context-is-made-only-of-loaded-checkpoints',
      ).toThrow(refusal)
      const loaded = await replayCheckpoints(f.store, Q, run)
      expect(
        () => new ReplayContext(f.store, Q, { ...run }, loaded),
        'mutation-verdict:behavior:a-context-is-made-of-the-checkpoints-loaded-for-its-run',
      ).toThrow(refusal)
      expect(new ReplayContext(f.store, Q, run, loaded).taskName).toBe('job')
    } finally {
      f.raw.close()
    }
  })

  it('refuses a list that has made a context', async () => {
    const f = await watched('context made once')
    try {
      const run = await f.handedATimeout()
      const loaded = await replayCheckpoints(f.store, Q, run)
      expect(new ReplayContext(f.store, Q, run, loaded).taskName).toBe('job')
      expect(
        () => new ReplayContext(f.store, Q, run, loaded),
        'mutation-verdict:behavior:a-loaded-list-makes-one-context',
      ).toThrow('a pass replays from the checkpoints replayCheckpoints loaded for its run')
    } finally {
      f.raw.close()
    }
  })

  // What the refusal does not hold. It knows the list the loader returned for a run, and
  // nothing of what the list holds or of the store it was loaded from. Both passes here are
  // taken, and the watch fails each at the call that shows the loss.
  it('takes a list that was emptied after it was loaded, and a list loaded through another store for the same run, and the watch fails both passes', async () => {
    const emptied = await watched('context emptied list')
    try {
      const run = await emptied.handedATimeout()
      const loaded = await replayCheckpoints(emptied.store, Q, run)
      ;(loaded as unknown as unknown[]).length = 0
      const ctx = new ReplayContext(emptied.store, Q, run, loaded)
      const waited = await ctx.awaitEvent('go', { timeoutSeconds: 30 }).then(
        () => 'answered',
        (error: unknown) => String(error),
      )
      // The answer is stored, the context does not hold it, and the await waits a second time.
      expect(waited).toBe('SuspendSignal: run suspended: await-event')
      expect(emptied.violations).toEqual([
        "awaitEvent registered a wait for '$await:go', whose answer a pass had stored",
      ])
    } finally {
      emptied.raw.close()
    }
    const f = await watched('context another store')
    try {
      const run = await f.handedATimeout()
      const elsewhere = { getCheckpoints: async () => [], setCheckpoint: async () => {} }
      const loaded = await replayCheckpoints(elsewhere as never, Q, run)
      const ctx = new ReplayContext(f.store, Q, run, loaded)
      // The task is handed the timeout, and the store of the pass holds no answer.
      expect(await answered(ctx.awaitEvent('go', { timeoutSeconds: 30 }))).toBe('timeout')
      expect(await f.store.getCheckpoints(Q, run.taskId, run.attempt)).toEqual([])
      await f.store.complete(Q, run.runId, run.claimToken, '"done"')
      expect(f.violations).toEqual([
        "the pass that was handed a wake for '$await:go' called complete before it stored the wake's answer",
      ])
    } finally {
      f.raw.close()
    }
  })

  // The false negative of the structure. The loader stores the answer of the wake that the
  // run it is given carries. A worker that decoded its claim without the wake loads a list
  // the context takes, with nothing stored. The watch reads the wake off the store's own
  // answer to the activation, so it fails that pass at its next call.
  it('takes checkpoints loaded for a run that was decoded without its wake, which stores nothing, and the watch fails that pass', async () => {
    const f = await watched('context false negative')
    try {
      const { wake, ...withoutItsWake } = await f.handedATimeout()
      expect(wake).toEqual(TIMED_OUT)
      const { store, calls } = traced(f)
      const loaded = await replayCheckpoints(store, Q, withoutItsWake)
      expect(new ReplayContext(store, Q, withoutItsWake, loaded).taskName).toBe('job')
      expect(calls).toEqual(['getCheckpoints'])
      const { runId, claimToken } = withoutItsWake
      await store.suspendRun(Q, runId, claimToken, { inSeconds: 100 }, A_SLEEP)
      expect(f.violations).toEqual([
        "the pass that was handed a wake for '$await:go' called suspendRun before it stored the wake's answer",
      ])
    } finally {
      f.raw.close()
    }
  })
})

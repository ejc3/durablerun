import {
  EventTimeoutError,
  type EventWake,
  type SchedulerStore,
  type SpawnOptions,
} from '@durablerun/core'
import { withStoreOverrides } from '@durablerun/harness'
import { describe, expect, it } from 'vitest'
import {
  type ChildTask,
  type TaskContext,
  type TaskHandler,
  type WorkerOutcome,
  runClaimedRun,
} from '../src/index.js'
import { Q, fx, invocationOf, registry } from './worker-harness.js'

type Fixture = Awaited<ReturnType<typeof fx>>

/** One pass of a driven task: when it ran, the wake its claim was handed, and how it ended. */
interface PassRecord {
  readonly atSeconds: number
  readonly wake: EventWake | undefined
  readonly outcome: WorkerOutcome['kind']
  /** The step of every wait the pass asked the store to register. */
  readonly registered: readonly string[]
  /** What the task had stored under the wake's step when the pass had ended. */
  readonly wakeMemoAfter: string | undefined
}

interface Driven {
  readonly passes: PassRecord[]
  readonly state: string | undefined
  readonly result: unknown
  readonly endedAtSeconds: number
}

/** The state stored under one checkpoint name of a task. */
async function storedUnder(f: Fixture, taskId: string, name: string): Promise<string | undefined> {
  const [rows] = await f.raw.batch(
    't',
    [
      {
        sql: 'SELECT state FROM checkpoints WHERE task_id = ? AND checkpoint_name = ?',
        args: [taskId, name],
      },
    ],
    'read',
  )
  const state = rows?.rows[0]?.state
  return state === undefined ? undefined : String(state)
}

/** Something a case does once, at the first instant at or after `atSeconds`, while the task lives. */
interface TimedAction {
  readonly atSeconds: number
  readonly act: () => Promise<unknown>
}

interface DriveOptions {
  readonly actions?: readonly TimedAction[]
  /** Runs inside a pass of `main`, after its activation and before its handler: where a case takes the lease away. */
  readonly duringPass?: (pass: number, run: { runId: string; claimToken: string }) => Promise<void>
  /** The other tasks the program spawns. */
  readonly others?: Record<string, TaskHandler>
  /** How `main` is spawned: its attempts, when a case fails one. */
  readonly spawn?: SpawnOptions
  /** Every checkpoint write of a pass waits a turn of the event loop, as a store over a network does. */
  readonly overANetwork?: boolean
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
    if (done?.state !== 'pending' && done?.state !== 'running' && done?.state !== 'sleeping') {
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
      const registered: string[] = []
      let hooked = false
      const during = async (): Promise<void> => {
        if (hooked) return
        hooked = true
        await options.duringPass?.(passes.length, run)
      }
      const store = withStoreOverrides<SchedulerStore>(f.store, {
        getCheckpoints: async (...args) => {
          await during()
          return f.store.getCheckpoints(...args)
        },
        setCheckpoint: async (...args) => {
          if (options.overANetwork) await new Promise((resolve) => setImmediate(resolve))
          return f.store.setCheckpoint(...args)
        },
        awaitEvent: (...args) => {
          registered.push(args[4])
          return f.store.awaitEvent(...args)
        },
        awaitTaskDone: (...args) => {
          registered.push(args[4])
          return f.store.awaitTaskDone(...args)
        },
      })
      const outcome = await runClaimedRun(
        { store, clock: f.clock, registry: reg },
        invocationOf(run),
      )
      passes.push({
        atSeconds,
        wake: run.wake,
        outcome: outcome.kind,
        registered,
        wakeMemoAfter:
          run.wake === undefined ? undefined : await storedUnder(f, spawned.taskId, run.wake.step),
      })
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

/** The passes that were handed a wake, as a case compares them. */
const wakePasses = (run: Driven) =>
  run.passes
    .filter((pass) => pass.wake !== undefined)
    .map(({ atSeconds, wake, wakeMemoAfter }) => ({ atSeconds, wake, wakeMemoAfter }))

/**
 * A wake is handed to one pass. The store clears it when that pass suspends, and an await
 * that parks the run replaces it, so the answer the wake carries has to be stored before the
 * pass can end, whichever flow of the task ends it. A timeout is the wake that shows a loss:
 * no event row holds it, so an await that lost it registers again and waits a second time.
 */
describe('a pass that is handed a wake stores its answer before it can end', () => {
  const ORDERS = {
    'the await written first': async (ctx: TaskContext) => {
      const waited = answered(ctx.awaitEvent('go', { timeoutSeconds: 30 }))
      const slept = ctx.sleepFor(100).then(() => 'slept')
      return Promise.all([waited, slept])
    },
    'the sleep written first': async (ctx: TaskContext) => {
      const slept = ctx.sleepFor(100).then(() => 'slept')
      const waited = answered(ctx.awaitEvent('go', { timeoutSeconds: 30 }))
      return Promise.all([waited, slept])
    },
  }
  const EMITS = {
    'and nothing emitted': [],
    'and the event emitted at 60 seconds, while the run sleeps': [60],
    'and the event emitted at 140 seconds': [140],
  }
  for (const [order, task] of Object.entries(ORDERS)) {
    for (const [emit, emitAt] of Object.entries(EMITS)) {
      it(`an await that times out at 30 seconds beside a sleep of 100, ${order}, ${emit}: the await answers its timeout, decided at 30 seconds`, async () => {
        const f = await fx(`wake-answer ${order} ${emit}`)
        try {
          const run = await drive(f, task, {
            actions: emitAt.map((atSeconds) => ({
              atSeconds,
              act: () => f.store.emitEvent(Q, 'go', '{"late":1}'),
            })),
          })
          expect.soft(wakePasses(run), 'the passes that were handed a wake').toEqual([
            {
              atSeconds: 30,
              wake: { event: 'go', step: '$await:go', timedOut: true },
              wakeMemoAfter: '{"timedOut":true}',
            },
          ])
          expect.soft(run.result, 'what the task completed with').toEqual(['timeout', 'slept'])
          expect
            .soft(run.endedAtSeconds, 'when the task ended: the sleep began at 30 seconds')
            .toBe(130)
        } finally {
          f.close()
        }
      })
    }
  }

  it('an await of a child that times out at 30 seconds beside a sleep of 100, the sleep written first, and the child ended at 60 seconds: the await answers its timeout', async () => {
    const f = await fx('wake-answer child')
    let child: ChildTask | undefined
    try {
      const run = await drive(
        f,
        async (ctx) => {
          child = await ctx.spawn('stuck', null)
          const slept = ctx.sleepFor(100).then(() => 'slept')
          const waited = answered(ctx.awaitTask(child, { timeoutSeconds: 30 }))
          return Promise.all([waited, slept])
        },
        {
          others: { stuck: (ctx) => ctx.sleepFor(1_000_000) },
          actions: [
            { atSeconds: 60, act: async () => f.store.cancelTask(Q, child?.taskId ?? 'no child') },
          ],
        },
      )
      const step = `$await-task:${child?.taskId}`
      expect.soft(wakePasses(run), 'the passes that were handed a wake').toEqual([
        {
          atSeconds: 30,
          wake: { event: `$task-done:${child?.taskId}`, step, timedOut: true },
          wakeMemoAfter: '{"timedOut":true}',
        },
      ])
      expect.soft(run.result, 'what the task completed with').toEqual(['timeout', 'slept'])
      expect.soft(run.endedAtSeconds, 'when the task ended').toBe(130)
    } finally {
      f.close()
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
  const TIMED_OUT = { event: 'go', step: '$await:go', timedOut: true }

  it('a payload beside a sleep, the sleep written first: the await answers the payload, stored by the pass that was handed it', async () => {
    const f = await fx('wake-answer payload')
    try {
      const run = await drive(f, ORDERS['the sleep written first'], {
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
      f.close()
    }
  })

  it('a pass that is handed a timeout and fails before its await: the retry is handed the wake again and answers the timeout', async () => {
    const f = await fx('wake-answer fails')
    try {
      const run = await drive(
        f,
        afterTheWake(() => {
          throw new Error('the pass that was handed the wake fails')
        }),
        { spawn: { maxAttempts: 2, retryStrategy: { kind: 'fixed', baseSeconds: 0 } } },
      )
      expect.soft(wakePasses(run), 'the passes that were handed a wake').toEqual([
        { atSeconds: 30, wake: TIMED_OUT, wakeMemoAfter: '{"timedOut":true}' },
        { atSeconds: 30, wake: TIMED_OUT, wakeMemoAfter: '{"timedOut":true}' },
      ])
      expect
        .soft(run.passes.map((pass) => pass.outcome))
        .toEqual(['suspended', 'retry-scheduled', 'completed'])
      expect.soft(run.result, 'what the task completed with').toBe('timeout')
      expect.soft(run.endedAtSeconds, 'when the task ended').toBe(30)
    } finally {
      f.close()
    }
  })

  it('a pass that is handed a timeout and completes without its await: the task ends, and the timeout is stored', async () => {
    const f = await fx('wake-answer completes')
    try {
      const run = await drive(
        f,
        afterTheWake(() => 'done without the await'),
      )
      expect
        .soft(wakePasses(run), 'the passes that were handed a wake')
        .toEqual([{ atSeconds: 30, wake: TIMED_OUT, wakeMemoAfter: '{"timedOut":true}' }])
      expect.soft({ state: run.state, result: run.result }).toEqual({
        state: 'completed',
        result: 'done without the await',
      })
    } finally {
      f.close()
    }
  })

  it('a pass that is handed a timeout and loses its lease before it stores anything: the next pass is handed the wake again and answers the timeout', async () => {
    const f = await fx('wake-answer lease')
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
        { atSeconds: 40, wake: TIMED_OUT, wakeMemoAfter: '{"timedOut":true}' },
      ])
      expect
        .soft(run.passes.map((pass) => pass.outcome))
        .toEqual(['suspended', 'lease-lost', 'completed'])
      expect.soft(run.result, 'what the task completed with').toBe('timeout')
    } finally {
      f.close()
    }
  })

  it('a pass that is handed a timeout while its task is cancelled: the pass stores nothing and the task stays cancelled', async () => {
    const f = await fx('wake-answer cancelled')
    try {
      let taskId = ''
      const run = await drive(
        f,
        afterTheWake(() => undefined),
        {
          duringPass: async (pass, claimed) => {
            if (pass !== 1) return
            const [rows] = await f.raw.batch(
              't',
              [{ sql: 'SELECT task_id FROM runs WHERE run_id = ?', args: [claimed.runId] }],
              'read',
            )
            taskId = String(rows?.rows[0]?.task_id)
            await f.store.cancelTask(Q, taskId)
          },
        },
      )
      expect
        .soft(wakePasses(run), 'the passes that were handed a wake')
        .toEqual([{ atSeconds: 30, wake: TIMED_OUT, wakeMemoAfter: undefined }])
      expect.soft(run.passes.map((pass) => pass.outcome)).toEqual(['suspended', 'cancelled'])
      expect.soft(run.state).toBe('cancelled')
    } finally {
      f.close()
    }
  })

  it('an await that times out beside a flow that parks the run on another event: the await answers its timeout, decided when it came due', async () => {
    const f = await fx('wake-answer park')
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
        { atSeconds: 40, wake: TIMED_OUT, wakeMemoAfter: '{"timedOut":true}' },
        {
          atSeconds: 240,
          wake: { event: 'third', step: '$await:third', timedOut: true },
          wakeMemoAfter: '{"timedOut":true}',
        },
      ])
      expect
        .soft(run.result, 'what the task completed with')
        .toEqual([['"other"', 'timeout'], 'timeout'])
    } finally {
      f.close()
    }
  })
})

/**
 * Two flows that record under one step name. The name is numbered in the order the calls
 * arrive, so the flow whose result reaches it first takes `rec`, on every pass. The pass that
 * is handed the timeout hands it to the awaiting flow while the other flow is suspending the
 * run, and what that flow stores before the park lands is read by the pass after it.
 */
describe('flows that share a step name, one behind a sleep and one behind an await that times out', () => {
  const waits = async (ctx: TaskContext) => [
    await answered(ctx.awaitEvent('go', { timeoutSeconds: 30 })),
    await ctx.step('rec', () => 'the awaiting flow'),
  ]
  const sleeps = async (ctx: TaskContext) => {
    await ctx.sleepFor(100)
    return ['slept', await ctx.step('rec', () => 'the sleeping flow')]
  }
  const ORDERS = {
    'the awaiting flow started first': async (ctx: TaskContext) => {
      const waited = waits(ctx)
      const slept = sleeps(ctx)
      return Promise.all([waited, slept])
    },
    'the sleeping flow started first': async (ctx: TaskContext) => {
      const slept = sleeps(ctx)
      const waited = waits(ctx)
      return Promise.all([waited, slept])
    },
  }
  for (const [order, task] of Object.entries(ORDERS)) {
    for (const overANetwork of [false, true]) {
      it(`${order}, on a store that answers ${overANetwork ? 'a turn later' : 'at once'}: each flow is handed the step it ran`, async () => {
        const f = await fx(`wake-answer shared ${order} ${overANetwork}`)
        try {
          const run = await drive(f, task, { overANetwork })
          expect.soft(run.result, 'what the task completed with').toEqual([
            ['timeout', 'the awaiting flow'],
            ['slept', 'the sleeping flow'],
          ])
          expect.soft(run.endedAtSeconds, 'when the task ended').toBe(130)
        } finally {
          f.close()
        }
      })
    }
  }
})

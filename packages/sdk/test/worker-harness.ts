import {
  type EventWake,
  SAGA_PHASE_CHECKPOINT,
  type SchedulerStore,
  type StoreAdmin,
} from '@durablerun/core'
import { FakeClock, Rng, seededIdSource, withStoreOverrides } from '@durablerun/harness'
import { LibsqlSchedulerStore } from '@durablerun/store-libsql'
import { openTestDb } from '@durablerun/store-libsql/testing'
import { expect, onTestFinished } from 'vitest'
import { type TaskHandler, type TaskRegistry, runClaimedRun } from '../src/index.js'

export const Q = 'q'

/** The store calls a claim makes that neither store anything of the task nor end its pass. */
const BEFORE_AN_ANSWER: ReadonlySet<PropertyKey> = new Set([
  'claimedTaskName',
  'activate',
  'heartbeat',
  // A case's own call, with the claim's token: it takes the lease away and stores nothing.
  'expireLeaseNow',
])

/** A wake a claim was handed, until the pass has stored its answer. */
interface OwedAnswer {
  readonly taskId: string
  readonly step: string
  /** What the await's memo holds for this wake. */
  readonly memo: unknown
  /** The number the marker of the answer takes: one more than the highest the pass read. */
  next: number | undefined
  /** Whether the pass has stored the marker. */
  marked: boolean
}

/** The highest number an order marker among `names` carries, and 0 when there is none. */
function highestOrderNumber(names: Iterable<string>): number {
  let highest = 0
  for (const name of names) {
    const digits = /^\$order:([1-9][0-9]{0,14})$/.exec(name)?.[1]
    if (digits !== undefined && +digits > highest) highest = +digits
  }
  return highest
}

/** What an await memoizes for a wake: the payload, when the wake has one of its own, or that it timed out. */
function memoOf(wake: EventWake): unknown {
  return Object.hasOwn(wake, 'payloadJson')
    ? { payloadJson: (wake as { payloadJson: unknown }).payloadJson }
    : { timedOut: true }
}

/** The claim token a store call was made under, when it is one of `tokens`. */
function claimOf(
  args: readonly unknown[],
  tokens: ReadonlyMap<string, unknown>,
): string | undefined {
  for (const arg of args) {
    if (typeof arg === 'string' && tokens.has(arg)) return arg
    // A child's spawn names the parent's claim inside its options.
    const childOf = (arg as { childOf?: { claimToken?: unknown } } | null)?.childOf
    if (typeof childOf?.claimToken === 'string' && tokens.has(childOf.claimToken)) {
      return childOf.claimToken
    }
  }
  return undefined
}

/**
 * A store that holds every pass to the rule of a wake (DESIGN.md section 3.2): the answer a
 * wake carries is stored before the pass that was handed it does anything else under its
 * claim. A wake is handed to one pass, and a suspension, a completion, or an await that parks
 * the run takes it off the run, so a pass that ends first has lost it.
 *
 * It reads the rule off the port and not off the SDK. The activation's answer says which
 * wake a claim was handed. Every call that stores something of a task or ends a pass carries
 * the claim's token, because the token is the fence, so the calls that may come first are a
 * short list and a new way to end a pass is held without being named here. The checkpoints
 * the pass loads excuse it: an answer that is stored already, and a task that is rolling
 * back, which stores nothing. A wait registered again for an answer that is stored is the
 * same loss a pass later, so that is refused too.
 *
 * The answer is stored as a recorded result, so the watch asks for its order marker too: the
 * marker that names the wake's step comes before the answer, under one more than the highest
 * number among the checkpoints the pass read.
 *
 * It sees calls of the port and nothing else. A pass whose task function ran before the
 * answer was stored, and made no call under the claim in that time, passes it.
 *
 * `violations` holds one line for each breach. A fixture fails its test on any.
 */
export function watchingWakes<S extends SchedulerStore>(
  inner: S,
): { store: S; violations: string[] } {
  const violations: string[] = []
  const owed = new Map<string, OwedAnswer>()
  /** Each wake step whose answer a pass stored or found stored, by task. */
  const answered = new Set<string>()
  const answer = (taskId: string, step: string) => `${taskId} ${step}`
  const observed = <T>(result: Promise<T>, onAnswer: (value: T) => void): Promise<T> => {
    // The observer is added first, so it has run by the time the caller's own code resumes,
    // and the caller is handed the store's own promise, so no call gains a turn.
    void result.then(onAnswer, () => {})
    return result
  }
  const calls: Partial<Record<PropertyKey, (args: unknown[], call: () => unknown) => unknown>> = {
    activate: (args, call) =>
      observed(call() as ReturnType<SchedulerStore['activate']>, (run) => {
        if (run?.wake === undefined) return
        owed.set(String(args[2]), {
          taskId: run.taskId,
          step: run.wake.step,
          memo: memoOf(run.wake),
          next: undefined,
          marked: false,
        })
      }),
    getCheckpoints: (args, call) =>
      observed(call() as ReturnType<SchedulerStore['getCheckpoints']>, (checkpoints) => {
        if (owed.size === 0) return
        const names = new Set(checkpoints.map((checkpoint) => checkpoint.checkpointName))
        for (const [token, wake] of owed) {
          if (wake.taskId !== args[1]) continue
          const stored = names.has(wake.step)
          if (stored) answered.add(answer(wake.taskId, wake.step))
          if (stored || names.has(SAGA_PHASE_CHECKPOINT)) owed.delete(token)
          else wake.next = highestOrderNumber(names) + 1
        }
      }),
  }
  const store = new Proxy(inner, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if (typeof value !== 'function' || prop === 'constructor') return value
      return (...args: unknown[]) => {
        const call = () => (value as (...a: unknown[]) => unknown).apply(target, args)
        const special = calls[prop]
        if (special !== undefined) return special(args, call)
        if (prop === 'awaitEvent' || prop === 'awaitTaskDone') {
          if (answered.has(answer(String(args[1]), String(args[4])))) {
            violations.push(
              `${String(prop)} registered a wait for '${String(args[4])}', whose answer a pass had stored`,
            )
          }
        }
        const token = BEFORE_AN_ANSWER.has(prop) ? undefined : claimOf(args, owed)
        const wake = token === undefined ? undefined : owed.get(token)
        if (token === undefined || wake === undefined) return call()
        if (prop === 'setCheckpoint') {
          const [name, stateJson] = [String(args[4]), String(args[5])]
          // The marker that names the answer comes first, under the next number, and is no answer.
          if (name.startsWith('$order:') && stateJson === JSON.stringify(wake.step)) {
            if (name !== `$order:${wake.next}`) {
              violations.push(
                `the pass that was handed a wake for '${wake.step}' stored its marker under ${name}, and the next number is ${wake.next ?? 'unknown: the pass read no checkpoints'}`,
              )
            }
            return observed(call() as Promise<unknown>, () => {
              wake.marked = true
            })
          }
          if (name === wake.step) {
            if (!wake.marked) {
              violations.push(
                `the pass that was handed a wake for '${wake.step}' stored its answer with no marker before it`,
              )
            }
            return observed(call() as Promise<unknown>, () => {
              owed.delete(token)
              answered.add(answer(wake.taskId, wake.step))
              try {
                expect(JSON.parse(stateJson)).toEqual(wake.memo)
              } catch {
                violations.push(
                  `the pass that was handed a wake for '${wake.step}' stored ${stateJson} for it, and the wake carried ${JSON.stringify(wake.memo)}`,
                )
              }
            })
          }
        }
        owed.delete(token)
        violations.push(
          `the pass that was handed a wake for '${wake.step}' called ${String(prop)}${
            prop === 'setCheckpoint' ? ` for '${String(args[4])}'` : ''
          } before it stored the wake's answer`,
        )
        return call()
      }
    },
  })
  return { store, violations }
}

/**
 * The store of a fixture: watched, and its test fails when it ends with a breach on record.
 * Every store a test of the SDK builds is made here or handed to `watchingWakes`.
 */
export function watchedStore<S extends SchedulerStore>(inner: S): S {
  const { store, violations } = watchingWakes(inner)
  onTestFinished(() => {
    expect(violations, 'what a pass owed the wake it was handed').toEqual([])
  })
  return store
}

/** A fake clock and the database time of a store, which `advance` moves together. */
export async function fakeClockOver(admin: Pick<StoreAdmin, 'setFakeNowEpochMs'>) {
  const clock = new FakeClock()
  await admin.setFakeNowEpochMs(clock.now)
  const advance = async (ms: number) => {
    clock.advance(ms)
    await admin.setFakeNowEpochMs(clock.now)
    clock.fire()
  }
  return { clock, advance }
}

export async function fx(seed: string) {
  const { raw, admin } = await openTestDb()
  const ids = seededIdSource(new Rng(seed))
  const store = watchedStore(new LibsqlSchedulerStore(raw, ids))
  const { clock, advance } = await fakeClockOver(admin)
  return { raw, admin, ids, store, clock, advance, close: () => raw.close() }
}

export function registry(entries: Record<string, TaskHandler>): TaskRegistry {
  return new Map(Object.entries(entries))
}

export async function claimAndRun(
  f: Awaited<ReturnType<typeof fx>>,
  reg: TaskRegistry,
  token: string,
): Promise<ReturnType<typeof runClaimedRun>> {
  return runClaimedRun(
    { store: f.store, clock: f.clock, registry: reg },
    await claimInvocation(f, token),
  )
}

export async function claimInvocation(
  f: Awaited<ReturnType<typeof fx>>,
  token: string,
  leaseSeconds = 60,
) {
  const [run] = await f.store.claim(Q, token, { leaseSeconds, limit: 1 })
  if (!run) throw new Error('expected a claimable run')
  return invocationOf(run)
}

/** The launch a driver builds from a claimed run. */
export function invocationOf(run: { runId: string; claimToken: string; claimGen: number }) {
  return { queue: Q, runId: run.runId, claimToken: run.claimToken, claimGen: run.claimGen }
}

/**
 * One pass over a store with some members replaced, from a fresh claim of a spawned `job`.
 * Answers what the pass returned or threw, and how many times it called `fail`, which is
 * how a case tells a failure billed to the task from one that was not.
 */
export async function passOver(
  seed: string,
  overrides: Partial<SchedulerStore>,
  job: TaskHandler = async () => 'done',
) {
  const f = await fx(seed)
  try {
    let failCalls = 0
    // The count wraps a case's own `fail`, so an override of it is still counted.
    const failOf = overrides.fail ?? (() => Promise.resolve({ rollingBack: false }))
    const store = withStoreOverrides<SchedulerStore>(f.store, {
      ...overrides,
      fail: (...args) => {
        failCalls++
        return failOf(...args)
      },
    })
    await f.store.spawn(Q, 'job', '{}')
    const invocation = await claimInvocation(f, 'w1')
    const observed = await runClaimedRun(
      { store, clock: f.clock, registry: registry({ job }) },
      invocation,
    ).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    )
    return { observed, failCalls }
  } finally {
    f.close()
  }
}

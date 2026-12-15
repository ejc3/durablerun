import {
  ChildAwaitRefusedError,
  type ClaimedRun,
  type FailOutcome,
  type PurgeCursor,
  type RetentionPolicy,
  SAGA_PHASE_CHECKPOINT,
  SAGA_ROLLBACK_PREFIX,
  SAGA_STARTED_PREFIX,
  SAGA_TRIES_PREFIX,
  decodeRollbackTry,
  isRefusedWrite,
  taskDoneEventName,
} from '@durablerun/core'
import { Rng } from '@durablerun/harness'
import { engineHistoryViolations } from './engine-history.js'
import type { StoreFixture, StoreFixtureFactory } from './fixture.js'
import { snapshot } from './poison-matrix.js'
import { HELD_PLACES, OUTSIDE_THE_DOMAIN, PAST_THE_WIDTH } from './port-strings.js'
import { UNIT_TABLES, dumpDifferences, purgeOracle } from './retention-oracle.js'
import { NAMING_FAILED, SHORTEST_WINDOW_MS } from './retention-policies.js'
import {
  awaitOwned,
  awaitTaskOwned,
  checkpointOwned,
  checkpointState,
  refusalName,
  withFixture,
} from './scenario.js'

const Q = 'q'

/**
 * Per-walk success counters. The shard runner AGGREGATES these across its
 * seeds and asserts every core transition fired somewhere in the shard —
 * per-walk floors would be flaky (one unlucky seed is deterministic
 * forever), aggregate floors are statistically bulletproof and still catch
 * "this op stopped working entirely" (the class the plain progress floor
 * cannot see: complete could throw LeaseLostError on every call and a
 * spawn-only progress count would stay green).
 */
export interface FuzzStats {
  spawnsCreated: number
  claims: number
  activates: number
  completes: number
  fails: number
  reschedules: number
  checkpoints: number
  sweepTransitions: number
  cancels: number
  /** Cancels that asked the store to spare a saga (`unlessSagaBegan`) and cancelled the task. */
  sparingCancels: number
  nextWakes: number
  emits: number
  awaits: number
  childAwaits: number
  /** Awaits that recorded the outcome of a child that had ended with no completion event. */
  recordedEndings: number
  /** Registered steps that started: the start marker committed (Sagas.tla's StartStep). */
  stepsStarted: number
  /** Terminal failures that entered the rolling-back phase. */
  sagasEntered: number
  /** Rollbacks that ran and committed (RunRollback). */
  rollbacks: number
  /** Failed rollback attempts that were recorded (RollbackRetry and RollbackHalts). */
  rollbackFailures: number
  /** Tasks that ended from inside the phase by a pass's own write. */
  sagasEnded: number
  /** Results read at the end of a walk that named the rollback whose failure ended the task. */
  haltsNamed: number
  /** Names past the width or outside the durable string domain that the port refused. */
  portStringRefusals: number
  /** Units a purge took, each held to the oracle over a dump of the six protocol tables. */
  purges: number
}

/** The policy the walk purges under: every ended state named, at the shortest window core takes. */
const FUZZ_RETENTION: RetentionPolicy = NAMING_FAILED
const FUZZ_WINDOW_MS = SHORTEST_WINDOW_MS
/** The steps of a walk that purge: the top of the clock's share of the roll. */
const PURGE_FROM = 0.985

/**
 * Purge what retention lists, and hold every purge to the oracle (DESIGN.md §3.12). Each
 * candidate is judged over a dump of the six protocol tables taken before its purge: the candidates
 * list nothing the model keeps for its state, its stamp or its age, the purge answers
 * exactly when the model lets the unit go, with the rows the unit held, and every table
 * afterwards is the dump less that unit and nothing else. The candidates are walked until
 * a walk of them purges nothing, because one unit's purge can let another go, and then no
 * unit the model lets go may be left. The answer is the tasks whose units went.
 */
async function purgeByTheOracle(f: StoreFixture, nowMs: number, where: string): Promise<string[]> {
  const retention = f.retentionOver(f.raw)
  const gone: string[] = []
  // One dump is carried through the walk. Between one purge and the next nothing writes
  // but the purge itself, so the dump taken after a purge is the dump before the next.
  let dump = await snapshot(f.raw)
  for (let before = -1; before !== gone.length; ) {
    before = gone.length
    let after: PurgeCursor | null = null
    do {
      const page = await retention.purgeCandidates(Q, FUZZ_RETENTION, {
        limit: 5,
        ...(after === null ? {} : { after }),
      })
      for (const candidate of page.candidates) {
        const oracle = purgeOracle(dump, nowMs, Q, candidate, FUZZ_RETENTION)
        const notACandidate = oracle.keptBy.filter((kept) =>
          ['no-such-task', 'state', 'stamp', 'age'].includes(kept),
        )
        if (notACandidate.length > 0) {
          throw new Error(
            `${where}: the candidates list ${candidate.taskId}, which the model keeps by ${notACandidate.join(', ')}`,
          )
        }
        const answer = await retention.purgeUnit(Q, candidate, FUZZ_RETENTION)
        dump = await snapshot(f.raw)
        const differences = dumpDifferences(oracle.after, dump)
        const letGo = oracle.keptBy.length === 0
        const counted =
          answer === null || UNIT_TABLES.every((table) => answer.rows[table] === oracle.rows[table])
        if ((answer !== null) !== letGo || !counted || differences.length > 0) {
          throw new Error(
            `${where}: the purge of ${candidate.taskId} answered ${JSON.stringify(answer)}, and the model ${
              letGo
                ? `lets the unit go with ${JSON.stringify(oracle.rows)}`
                : `keeps it by ${oracle.keptBy.join(', ')}`
            }; ${differences.length} rows differ: ${differences.slice(0, 3).join('; ')}`,
          )
        }
        if (answer !== null) gone.push(candidate.taskId)
      }
      after = page.next
    } while (after !== null)
  }
  const left = dump.tasks
    .filter((task) => task.queue === Q)
    .map((task) => ({
      taskId: String(task.task_id),
      ...(task.idempotency_key === null ? {} : { idempotencyKey: String(task.idempotency_key) }),
    }))
    .filter((unit) => purgeOracle(dump, nowMs, Q, unit, FUZZ_RETENTION).keptBy.length === 0)
  if (left.length > 0) {
    throw new Error(
      `${where}: the purge left ${left.map(({ taskId }) => taskId).join(', ')}, which the model lets go`,
    )
  }
  return gone
}

/**
 * Seeded operation fuzz: a deterministic random walk over
 * the full transition surface — spawn, claim, activate, complete, fail,
 * reschedule, checkpoint, heartbeat, cancel, expireLeaseNow, sweep,
 * nextWakeAt, time advance — with the engine invariants asserted throughout
 * and fractional/invalid numeric corpora at the port boundary. Any failing
 * seed replays exactly. (Interleaving fuzz via SimWorld schedules is layered
 * on separately; this walk hammers state-machine coverage, not concurrency.)
 *
 * A walk whose caller asks also purges: a window passes, and every ended unit retention
 * lists is purged, each purge held to the model's oracle (`purgeByTheOracle`). The fuzz
 * shards ask. A caller that walks the engine for the states a walk leaves does not ask,
 * and its walk is what it was before the purge existed: the step that would purge moves
 * the clock, as it did, and takes the same one draw. A purge takes the failed and the
 * ended tasks such a caller reads, and its floors were measured with them there.
 */
export async function runFuzzScenario(
  makeFixture: StoreFixtureFactory,
  seed: number | string,
  steps: number,
  afterWalk?: (fixture: StoreFixture) => Promise<void>,
  walk: { readonly purges?: boolean } = {},
): Promise<FuzzStats> {
  return withFixture(makeFixture, `fuzz-${seed}`, async (f) => {
    const stats = await runWalk(f, seed, steps, walk.purges === true)
    await afterWalk?.(f)
    return stats
  })
}

async function runWalk(
  f: StoreFixture,
  seed: number | string,
  steps: number,
  purges: boolean,
): Promise<FuzzStats> {
  const rng = new Rng(`fuzz-${seed}`)
  let now = 1_000_000
  await f.admin.setFakeNowEpochMs(now)
  const held: ClaimedRun[] = []
  const knownTasks: string[] = []
  let claimCounter = 0
  let idemCounter = 0
  const stats: FuzzStats = {
    spawnsCreated: 0,
    claims: 0,
    activates: 0,
    completes: 0,
    fails: 0,
    reschedules: 0,
    checkpoints: 0,
    sweepTransitions: 0,
    cancels: 0,
    sparingCancels: 0,
    nextWakes: 0,
    emits: 0,
    awaits: 0,
    childAwaits: 0,
    recordedEndings: 0,
    stepsStarted: 0,
    sagasEntered: 0,
    rollbacks: 0,
    rollbackFailures: 0,
    sagasEnded: 0,
    haltsNamed: 0,
    portStringRefusals: 0,
    purges: 0,
  }
  /** What the walk knows of each task's saga: its steps in start order, and what ran. */
  const sagas = new Map<
    string,
    { started: string[]; rolledBack: Set<string>; tries: Map<string, number> }
  >()
  /** Tasks the walk saw enter the phase. One may since have ended by a cancel or a sweep. */
  const rolling = new Set<string>()
  /** The failure of the rollback that ended a task, by task: the one its result must name. */
  const haltedBy = new Map<string, string>()
  /** Tasks whose units a purge took. Every port answers of one as of a task that never existed. */
  const purged = new Set<string>()
  const sagaOf = (taskId: string) => {
    const known = sagas.get(taskId)
    if (known) return known
    const fresh = { started: [], rolledBack: new Set<string>(), tries: new Map<string, number>() }
    sagas.set(taskId, fresh)
    return fresh
  }

  const violationsNow = (): Promise<string[]> => engineHistoryViolations(f.raw)

  /** Fractional seconds are legal (rounded to ms) — exercise them freely. */
  const frac = (): number => (rng.next() < 0.3 ? 0.5005 : 0)

  /** Run a transition that may lose its lease, count it only when it held, and say whether it did. */
  const countIfHeld = async (
    stat: keyof FuzzStats,
    op: () => Promise<unknown>,
  ): Promise<boolean> => {
    try {
      await op()
      stats[stat]++
      return true
    } catch (error) {
      // Abandoned, swept, or cancelled runs legitimately refuse writes mid-walk.
      if (!isRefusedWrite(error)) throw error
      return false
    }
  }

  const SAGA_CAUSE = '{"name":"FuzzSagaCause"}'
  /**
   * One move of a rollback pass (Sagas.tla): run the rollback of the pending step that
   * started last, fail it with budget left, fail it for good, or end the task. The walk
   * keeps the order legal, because the order is the SDK's to keep and the row checker's
   * to hold. Whatever else the walk does to a pass, the store must refuse.
   */
  const passMove = async (run: ClaimedRun): Promise<void> => {
    const saga = sagaOf(run.taskId)
    const pending = saga.started.filter((step) => !saga.rolledBack.has(step))
    const step = pending[pending.length - 1]
    const release = () => {
      const at = held.indexOf(run)
      if (at !== -1) held.splice(at, 1)
    }
    const kind = rng.next()
    if (step !== undefined && kind < 0.4) {
      const ran = await countIfHeld('rollbacks', () =>
        checkpointOwned(f.store, Q, run, `${SAGA_ROLLBACK_PREFIX}${step}`, 'null', 60),
      )
      if (ran) saga.rolledBack.add(step)
      return
    }
    release()
    if (step !== undefined && kind < 0.8) {
      const tries = (saga.tries.get(step) ?? 0) + 1
      const halts = kind >= 0.7
      // Each attempt's failure is its own, so a result that names another attempt's is seen.
      const errorJson = JSON.stringify({ name: 'FuzzRollbackBoom', step, tries })
      const answered: { outcome?: FailOutcome } = {}
      const failed = await countIfHeld('rollbackFailures', async () => {
        answered.outcome = await f.store.failRollback(
          Q,
          run.runId,
          run.claimToken,
          SAGA_CAUSE,
          halts ? null : { delaySeconds: rng.int(5) + frac() },
          { stepKey: step, errorJson },
        )
      })
      if (failed) saga.tries.set(step, tries)
      // The walk knows what it asked for, and the store says what it did. A pass that does
      // not fit ends the task whatever was asked, and no delay of this walk fails to fit. So
      // an answer other than what was asked for is the store's error: a saga it ended that
      // was owed a retry, or one it kept rolling back that asked for none.
      if (failed && answered.outcome?.rollingBack !== !halts) {
        throw new Error(
          `fuzz seed ${seed}: a failed rollback that asked for ${halts ? 'no retry' : 'a retry that fits'} was answered ${JSON.stringify(answered.outcome)}`,
        )
      }
      // The store's answer says whether this failure ended the task.
      if (failed && answered.outcome?.rollingBack === false) {
        stats.sagasEnded++
        rolling.delete(run.taskId)
        haltedBy.set(run.taskId, errorJson)
      }
      return
    }
    // FinishSaga, or a pass that gives up with a rollback still owed, which the outcome says.
    const ended = await countIfHeld('fails', () =>
      f.store.fail(Q, run.runId, run.claimToken, SAGA_CAUSE, null),
    )
    if (ended) {
      stats.sagasEnded++
      rolling.delete(run.taskId)
    }
  }

  /** Up to three moves of a pass the walk holds, so one saga usually shows every kind of move. */
  const passMoves = async (run: ClaimedRun): Promise<void> => {
    for (let move = 0; move < 3 && held.includes(run) && rolling.has(run.taskId); move++) {
      await passMove(run)
    }
  }

  // The names the port must refuse come from a stream of their own, so this op's draws
  // never move another op's, and the rest of a seed's walk does not depend on it.
  const refusedNameRng = new Rng(`fuzz-width-${seed}`)
  /**
   * Pass the port a name it must refuse (DESIGN.md §3.4 rule 10), at a place drawn from
   * every place the port holds a string: a name outside the durable string domain at
   * any of them, or, at an identifier's place, a name past the width. The places and
   * the names are the identifier surface's own, generated from core's table, so a place
   * the port gains is walked without being listed here.
   *
   * The port refuses before it sends anything, so the walk goes on as if this had not
   * run, and a refused call mints no id. Any other answer fails the walk at the call.
   * It cannot be left to the invariants: a store that let a NUL by would leave a row
   * that is valid and is another name, and most places write nothing for a caller that
   * holds no claim.
   */
  const passNameThePortRefuses = async (): Promise<void> => {
    const place = refusedNameRng.pick(HELD_PLACES)
    const [what, name] = refusedNameRng.pick(
      Object.entries(
        place.rule === 'identifier' && refusedNameRng.next() < 0.5
          ? PAST_THE_WIDTH
          : OUTSIDE_THE_DOMAIN,
      ),
    )
    const answer = await refusalName(place.call(f.store, name))
    if (answer !== 'InvalidDurableStringError') {
      throw new Error(`${place.place} was passed ${what}, and the port answered: ${answer}`)
    }
    stats.portStringRefusals++
  }

  for (let step = 0; step < steps; step++) {
    if (refusedNameRng.next() < 0.1) await passNameThePortRefuses()
    const roll = rng.next()
    if (roll < 0.03) {
      // Invalid-numeric corpus: the port MUST refuse these (§3.4 rule 7) —
      // a silent acceptance is a walk failure, not a skipped op.
      const bad = rng.next()
      try {
        if (bad < 0.34) {
          await f.store.spawn(Q, 'bad', '{}', { startDelaySeconds: Number.POSITIVE_INFINITY })
        } else if (bad < 0.67) {
          await f.store.claim(Q, `w${claimCounter++}`, { leaseSeconds: Number.NaN, limit: 1 })
        } else {
          await f.store.spawn(Q, 'bad', '{}', { maxAttempts: 0 })
        }
        throw new Error(`fuzz seed ${seed} step ${step}: invalid numeric input was ACCEPTED`)
      } catch (error) {
        if (!(error instanceof RangeError)) throw error
      }
    } else if (roll >= 0.15 && roll < 0.2 && held.length > 0) {
      // Sagas, five steps in a hundred taken from the spawn's share while a run is held.
      // A held pass moves its saga on. Any other held run starts a registered step, and
      // more often than not then fails for good, which enters the phase. The walk claims
      // at once, so the pass is usually in hand, and moves it.
      const run =
        held.find((candidate) => rolling.has(candidate.taskId)) ??
        held.find((candidate) => sagaOf(candidate.taskId).started.length > 0) ??
        held[rng.int(held.length)]
      if (!run) continue
      const saga = sagaOf(run.taskId)
      if (rolling.has(run.taskId)) {
        await passMoves(run)
      } else {
        if (saga.started.length === 0 || rng.next() < 0.5) {
          const step = `s${saga.started.length + 1}`
          const started = await countIfHeld('stepsStarted', () =>
            checkpointOwned(
              f.store,
              Q,
              run,
              `${SAGA_STARTED_PREFIX}${step}`,
              String(saga.started.length + 1),
              30 + rng.int(60) + frac(),
            ),
          )
          if (started) saga.started.push(step)
        }
        if (saga.started.length > 0 && rng.next() < 0.6) {
          held.splice(held.indexOf(run), 1)
          try {
            const failed = await f.store.fail(Q, run.runId, run.claimToken, SAGA_CAUSE, null)
            stats.fails++
            if (failed.rollingBack) {
              stats.sagasEntered++
              rolling.add(run.taskId)
              const claimed = await f.store.claim(Q, `w${claimCounter++}`, {
                leaseSeconds: 60,
                limit: 3,
              })
              stats.claims += claimed.length
              for (const next of claimed) {
                const activated = await f.store.activate(
                  Q,
                  next.runId,
                  next.claimToken,
                  next.claimGen,
                )
                if (!activated) continue
                held.push(activated)
                stats.activates++
                if (activated.taskId === run.taskId) await passMoves(activated)
              }
            }
          } catch (error) {
            if (!isRefusedWrite(error)) throw error
          }
        }
      }
    } else if (roll < 0.2) {
      const opts =
        rng.next() < 0.3
          ? {
              maxAttempts: 1 + rng.int(3),
              ...(rng.next() < 0.3 ? { startDelaySeconds: frac() } : {}),
              cancellation:
                rng.next() < 0.5
                  ? { maxDelaySeconds: 30 + rng.int(120) + frac() }
                  : { maxDurationSeconds: 30 + rng.int(120) + frac() },
            }
          : {}
      const spawned = await f.store.spawn(
        Q,
        `t${step}`,
        '{}',
        rng.next() < 0.2 ? { ...opts, idempotencyKey: `k${idemCounter++ % 4}` } : opts,
      )
      knownTasks.push(spawned.taskId)
      if (spawned.created) stats.spawnsCreated++
    } else if (roll < 0.4) {
      const claimed = await f.store.claim(Q, `w${claimCounter++}`, {
        leaseSeconds: 30 + rng.int(60) + frac(),
        limit: 1 + rng.int(3),
      })
      stats.claims += claimed.length
      for (const run of claimed) {
        if (rng.next() < 0.8) {
          const activated = await f.store.activate(Q, run.runId, run.claimToken, run.claimGen)
          if (activated) {
            held.push(activated)
            stats.activates++
          }
        }
      }
    } else if (roll < 0.65 && held.length > 0) {
      const run = held.splice(rng.int(held.length), 1)[0]
      if (!run) continue
      if (rolling.has(run.taskId) && rng.next() < 0.5) {
        // A pass moves its saga on. The other half of the time the walk treats it as
        // any held run, and the store must refuse whatever would move it forward.
        held.push(run)
        await passMoves(run)
        continue
      }
      const kind = rng.next()
      if (kind < 0.35) {
        await countIfHeld('completes', () =>
          f.store.complete(Q, run.runId, run.claimToken, '{"ok":1}'),
        )
      } else if (kind < 0.55) {
        await countIfHeld('fails', () =>
          f.store.fail(Q, run.runId, run.claimToken, '{"name":"FuzzFail"}', {
            delaySeconds: rng.int(30) + frac(),
          }),
        )
      } else if (kind < 0.65) {
        await countIfHeld('fails', () =>
          f.store.fail(Q, run.runId, run.claimToken, '{"name":"FuzzFatal"}', null),
        )
      } else if (kind < 0.85) {
        await countIfHeld('reschedules', () =>
          f.store.reschedule(Q, run.runId, run.claimToken, { inSeconds: rng.int(60) + frac() }),
        )
      } else if (kind < 0.9) {
        await countIfHeld('awaits', () =>
          awaitOwned(
            f.store,
            Q,
            run,
            `w${step}`,
            `ev${rng.int(3)}`,
            rng.next() < 0.5 ? 30 + rng.int(60) : null,
          ),
        )
        // Parked or answered inline — either way this hold is finished.
      } else if (kind < 0.95) {
        await countIfHeld('checkpoints', () =>
          checkpointOwned(
            f.store,
            Q,
            run,
            `cp-${rng.int(3)}`,
            '{"v":1}',
            30 + rng.int(60) + frac(),
          ),
        )
        held.push(run) // checkpointing does not release the run
      }
      // else: abandon silently — the sweep must recover it.
    } else if (roll < 0.72) {
      stats.sweepTransitions += (await f.store.sweep(Q, 1 + rng.int(5))).length
    } else if (roll < 0.75 && held.length > 0) {
      const run = held[rng.int(held.length)]
      if (run) await f.store.heartbeat(Q, run.runId, run.claimToken, 30 + rng.int(60) + frac())
    } else if (roll < 0.78 && held.length > 0) {
      const run = held[rng.int(held.length)]
      if (run) await f.store.expireLeaseNow(Q, run.runId, run.claimToken)
    } else if (roll < 0.81 && knownTasks.length > 0) {
      const taskId = knownTasks[rng.int(knownTasks.length)]
      if (!taskId) continue
      // A cancel whose roll is 0.795 or more asks the store to spare a saga, so the walks
      // send both shapes of `cancel-task`. That is half of the cancels drawn while a run is
      // held. While none is held a roll from 0.72 to 0.78 falls through to this op as well
      // and does not spare, so one in six does. A walk may send no sparing cancel: of 60
      // walks of 100 steps on libSQL nine sent none, and 85 of the 414 cancels sent were
      // sparing. What is held is the floor over a shard, that some sparing cancel cancelled
      // a task. Which cancels spare is read from the roll that chose the op: no draw is
      // added, and every other op of a seed keeps the draws it had.
      const sparing = roll >= 0.795
      const cancelled = await f.store.cancelTask(
        Q,
        taskId,
        sparing ? { unlessSagaBegan: true } : undefined,
      )
      if (cancelled) stats.cancels++
      if (cancelled && sparing) {
        // The conjunct held, so the task's saga had not begun. A task the store cancelled
        // that holds the phase marker is a saga this cancel halted, which is the one thing
        // its caller asked it not to do. No row invariant can say so: a cancelled task
        // with a marker is what a cancel that halts leaves, and that is allowed.
        //
        // Measured on libSQL when this was written, over 620 walks of 100 steps: 427
        // sparing cancels cancelled a task, and nine more met a live task that was rolling
        // back, in nine walks, and the store left each as it was. So one walk in about
        // seventy meets the state this check is for, and no floor could hold that count in
        // a shard. With the libSQL store planted to ignore the option, four of the 125
        // walks of two shards of `verify:fuzz` failed here.
        if ((await checkpointState(f.raw, taskId, SAGA_PHASE_CHECKPOINT)) !== undefined) {
          throw new Error(
            `fuzz seed ${seed} step ${step}: a cancel that spares a saga cancelled task ${taskId}, which holds the phase marker`,
          )
        }
        stats.sparingCancels++
      }
    } else if (roll < 0.84 && held.length > 0) {
      const run = held.splice(rng.int(held.length), 1)[0]
      if (run) {
        await countIfHeld('reschedules', () =>
          f.store.reschedule(Q, run.runId, run.claimToken, {
            atEpochMs: now + rng.int(90) * 1000,
          }),
        )
      }
    } else if (roll < 0.86) {
      await f.store.emitEvent(Q, `ev${rng.int(3)}`, `{"n":${rng.int(9)}}`)
      stats.emits++
    } else if (roll < 0.88) {
      // The read path fuzzes too: nextWakeAt must always be a safe integer
      // (an Inf lease or REAL epoch surfaces HERE even before the invariant
      // sweep sees the row).
      const wake = await f.store.nextWakeAtEpochMs(Q)
      if (wake !== null && !Number.isSafeInteger(wake)) {
        throw new Error(`fuzz seed ${seed} step ${step}: nextWakeAt returned ${wake}`)
      }
      stats.nextWakes++
    } else if (roll < 0.91 && held.length > 0) {
      // Three steps in a hundred, taken from the clock's share, so that a shard of
      // twenty short walks cannot miss the op its aggregate floor requires.
      const run = held.splice(rng.int(held.length), 1)[0]
      if (!run) continue
      // A parent awaits a child: a task it spawns now, or any task the walk knows,
      // which may have ended already, may end later by any terminal batch, or may
      // be the parent itself. Every terminal batch in the walk owes it a wake.
      const kind = rng.next()
      if (kind < 0.2) {
        // The queue rule: a child in another queue MUST be refused, and the refusal
        // must leave the run held. A silent acceptance is a walk failure.
        const foreign = await f.store.spawn('other', `foreign${step}`, '{}')
        try {
          await awaitTaskOwned(f.store, Q, run, `cw${step}`, foreign.taskId, null)
          throw new Error(`fuzz seed ${seed} step ${step}: a cross-queue child await was ACCEPTED`)
        } catch (error) {
          if (!(error instanceof ChildAwaitRefusedError)) throw error
        }
        held.push(run)
      } else if (kind < 0.6) {
        // A child that ended with no completion event, as a build older than the event
        // leaves it, and that nobody awaits yet, which is the deploy rule. The await
        // records its outcome and answers as a hit, so the run stays held. A run whose
        // claim is already lost is refused, and then the event is put back: a terminal
        // task with no event is a violation at the next checkpoint.
        const ended = await f.store.spawn(Q, `ended${step}`, '{}')
        await f.store.cancelTask(Q, ended.taskId)
        const eventName = taskDoneEventName(ended.taskId)
        const [saved] = await f.raw.batch(
          'fuzz:the-completion-event',
          [
            {
              sql: 'SELECT * FROM events WHERE queue = ? AND event_name = ?',
              args: [Q, eventName],
            },
          ],
          'read',
        )
        const row = saved?.rows[0]
        if (row === undefined) {
          throw new Error(
            `fuzz seed ${seed} step ${step}: a cancelled task has no completion event`,
          )
        }
        await f.raw.batch('fuzz:an-older-build-wrote-no-event', [
          { sql: 'DELETE FROM events WHERE queue = ? AND event_name = ?', args: [Q, eventName] },
        ])
        let answer: { emitted: boolean } | undefined
        try {
          answer = await awaitTaskOwned(f.store, Q, run, `cw${step}`, ended.taskId, null)
        } catch (error) {
          if (!isRefusedWrite(error)) throw error
        }
        if (answer?.emitted === true) {
          stats.recordedEndings++
          held.push(run)
          knownTasks.push(ended.taskId)
        } else if (answer !== undefined) {
          throw new Error(
            `fuzz seed ${seed} step ${step}: an await PARKED on a child that had ended`,
          )
        } else {
          const columns = Object.keys(row)
          await f.raw.batch('fuzz:the-event-is-put-back', [
            {
              sql: `INSERT INTO events (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
              args: columns.map((column) => row[column] ?? null),
            },
          ])
        }
      } else {
        const known = knownTasks[rng.int(knownTasks.length + 1)]
        const childTaskId = known ?? (await f.store.spawn(Q, `child${step}`, '{}')).taskId
        if (known === undefined) knownTasks.push(childTaskId)
        const timeoutSeconds = rng.next() < 0.5 ? 30 + rng.int(60) : null
        const awaitChild = () =>
          awaitTaskOwned(f.store, Q, run, `cw${step}`, childTaskId, timeoutSeconds)
        if (!purged.has(childTaskId)) {
          await countIfHeld('childAwaits', awaitChild)
        } else {
          // A child whose unit a purge took. The await is refused for a task that is gone,
          // and registers nothing, so the run is held as it was. A run whose claim is lost
          // is refused for that, as any write of it is.
          try {
            await awaitChild()
            throw new Error(
              `fuzz seed ${seed} step ${step}: an await of a child whose unit was purged was ACCEPTED`,
            )
          } catch (error) {
            const gone = error instanceof ChildAwaitRefusedError && error.reason === 'no-such-task'
            if (!gone && !isRefusedWrite(error)) throw error
          }
          held.push(run)
        }
      }
    } else if (purges && roll >= PURGE_FROM) {
      // Retention, from the top of the clock's share. A window passes, with the seconds
      // the clock's own step would have drawn, so the op takes the one draw that step
      // takes. Then every unit the candidates list is purged, each beside the oracle.
      now += FUZZ_WINDOW_MS + (1 + rng.int(120)) * 1000
      await f.admin.setFakeNowEpochMs(now)
      for (const taskId of await purgeByTheOracle(f, now, `fuzz seed ${seed} step ${step}`)) {
        purged.add(taskId)
        stats.purges++
      }
    } else {
      now += (1 + rng.int(120)) * 1000
      await f.admin.setFakeNowEpochMs(now)
    }

    if (step % 10 === 9) {
      const violations = await violationsNow()
      if (violations.length > 0) {
        throw new Error(`fuzz seed ${seed} step ${step}: ${violations.join('; ')}`)
      }
    }
  }
  const violations = await violationsNow()
  if (violations.length > 0) {
    throw new Error(`fuzz seed ${seed} final: ${violations.join('; ')}`)
  }
  // TriesOnlyGrow, over every walk: the store counts a rollback's failed attempts itself,
  // so the count it stored is the number of failed attempts the walk saw it record.
  for (const [taskId, saga] of sagas) {
    // The attempt records of a purged task went with its unit.
    if (purged.has(taskId)) continue
    for (const [step, tries] of saga.tries) {
      const stored = decodeRollbackTry(
        String(await checkpointState(f.raw, taskId, `${SAGA_TRIES_PREFIX}${step}`)),
      )?.tries
      if (stored !== tries) {
        throw new Error(
          `fuzz seed ${seed} final: task ${taskId} stores ${stored} failed attempts of the rollback of ${step}, and the walk saw ${tries} recorded`,
        )
      }
    }
  }
  // FailedOutcomeHonest, for the error beside the outcome: a result names a rollback error
  // exactly when a rollback's failure ended the task, and the error is that rollback's. An
  // attempt that failed with budget left, in a saga that something else then halted, is
  // not it, and no row invariant can say so, because the error is derived when it is read.
  // Every task the walk spawned is read, so a plain task is held to naming none.
  for (const taskId of new Set(knownTasks)) {
    if (purged.has(taskId)) {
      // A unit that is gone is answered as a task that never existed.
      if ((await f.store.getTaskResult(Q, taskId)) !== null) {
        throw new Error(`fuzz seed ${seed} final: task ${taskId} was purged and still has a result`)
      }
      continue
    }
    const named = (await f.store.getTaskResult(Q, taskId))?.rollback?.errorJson
    if (named !== haltedBy.get(taskId)) {
      throw new Error(
        `fuzz seed ${seed} final: task ${taskId} names the rollback error ${named}, and the rollback that ended it failed with ${haltedBy.get(taskId)}`,
      )
    }
    if (named !== undefined) stats.haltsNamed++
  }
  // Progress floor: safety-only fuzz cannot see total loss of progress (a
  // fence regression making every transition a fenced no-op stays
  // invariant-clean). Long walks must accomplish SOMETHING; the shard runner
  // additionally asserts per-op aggregate floors across its seeds.
  const progress =
    stats.spawnsCreated +
    stats.completes +
    stats.fails +
    stats.reschedules +
    stats.sweepTransitions +
    stats.cancels +
    stats.rollbacks +
    stats.sagasEnded
  if (steps >= 50 && progress === 0) {
    throw new Error(`fuzz seed ${seed}: zero progress across ${steps} steps`)
  }
  return stats
}

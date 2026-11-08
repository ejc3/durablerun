import { spawningParent } from './child-tasks.js'
import { byCodePoints } from './operator-reads.js'
import type { Retention } from './ports.js'
import {
  PURGE_BARRIER_CONDITIONS,
  type PurgeAdmission,
  type PurgeBarrierCondition,
  type PurgeCandidate,
  type PurgeCursor,
  type PurgedUnit,
  type RetentionPolicy,
} from './types.js'
import { requirePositiveInt } from './validate.js'

/**
 * The walk of a purge over the retention port (DESIGN.md §3.12): the one way a caller goes
 * through a queue's candidates. A command, a test and a soak that each wrote the walk for
 * themselves differed in the size of a page and in when they stopped, and the pass one of
 * them showed was not the pass another ran. There is one, and it is here.
 *
 * It takes the port and calls nothing but the port's three methods, so it hands its caller
 * no way round the barrier: whether a unit goes is still decided by `purgeUnit`, inside the
 * statement that deletes. That is why core's entry exports it, where it exports no builder
 * of a purge.
 *
 * One walk is one pass from the oldest candidate. It lists the candidates a page at a time
 * and looks at each once: with `execute` it sends the unit's purge, and reads what the
 * barrier says of a unit the purge kept; without, it only reads. A pass is applied until it
 * lets nothing more go: a unit that leaves the queue can be what another unit was waiting
 * for, a parent that could run again or a run that held an outcome, so a kept unit is tried
 * again when a unit that left since could have made a condition hold that was false of it,
 * and that is repeated until a round finds no unit to try. The try reads what keeps the
 * unit afresh, so a walk that reached its end reports no reason it made untrue itself. A
 * unit leaves in three ways, and each counts: the walk took
 * it, it was gone when the walk looked (another purge took it, or the store delivered this
 * walk's purge twice), or its purge was sent and not answered. A walk without `execute`
 * deletes nothing, so it tries nothing again: it reads each unit as the database stands.
 *
 * One number bounds a walk: `limit`, the most units it takes. Nothing bounds the candidates
 * it looks at but the queue, and nothing bounds its second tries. A walk sends a listing
 * for every page of candidates. Each look sends a purge, but for a candidate the port keeps
 * before it builds a batch (a key in the spawn namespace that names no parent), and a read
 * of the barrier when the purge keeps the unit. So a queue whose kept units grow costs each
 * walk more, and second tries cost more than that: a unit kept by a held outcome or a wait
 * is looked at again after every round in which any unit left, because the read does not
 * name the run that holds the outcome. The worst case is the square of the candidates. In
 * a chain of n units, each kept by the one listed after it, every round takes one unit and
 * looks at all that are left: n(n+1)/2 purges and n(n-1)/2 reads, which is 210 and 190 for
 * 20 units, as a case counts, and 20,100 and 19,900 for 200. `examined` says how many
 * looks a walk took. A walk that its limit stopped says `more`, and the same walk run
 * again from the oldest takes what the first left.
 */

/** The most candidates one listing of the walk asks for. A page is not the limit: a walk that takes one unit still reads its candidates a hundred at a time. */
export const PURGE_WALK_PAGE = 100

/** What bounds one walk. */
export interface PurgeWalkBounds {
  /** The most units the walk takes: purges, or without `execute` lists as ones a purge would take. */
  readonly limit: number
  /** Purge. Left out or false, the walk sends only reads and deletes nothing. */
  readonly execute?: boolean
}

/** A unit the walk took: with `execute`, the rows that went with it, and without, null. */
export interface PurgeWalkTaken {
  readonly candidate: PurgeCandidate
  readonly rows: PurgedUnit['rows'] | null
}

/** A unit the barrier keeps, with what each of its conditions said at the walk's last look. */
export interface PurgeWalkKept {
  readonly candidate: PurgeCandidate
  readonly admission: PurgeAdmission
}

/** The call of the port that failed, the task it was for, and what it threw. */
export interface PurgeWalkFailure {
  readonly call: keyof Retention
  readonly taskId?: string
  readonly error: unknown
}

/** What one walk did. */
export interface PurgeWalkReport {
  /** The units taken, in the order they were taken. */
  readonly taken: readonly PurgeWalkTaken[]
  /** The units the barrier keeps, oldest first. */
  readonly kept: readonly PurgeWalkKept[]
  /** The candidates that were not there when the walk looked: another purge took them, or a purge of this walk was delivered twice. What such a unit kept is tried again, as what a taken unit kept is. */
  readonly gone: readonly PurgeCandidate[]
  /** The unit whose purge was sent and not answered. Whether it went is not known. */
  readonly outcomeNotKnown: readonly PurgeCandidate[]
  /** How many looks the walk took: first looks and second tries together. */
  readonly examined: number
  /**
   * False when the walk reached its end: every candidate was looked at, and no kept unit
   * was owed another try. True when its limit stopped it with a candidate unread or a kept
   * unit owed another try, and when a call failed: the same walk run again takes more.
   */
  readonly more: boolean
  /** The failure the walk stopped at, or null when every call was answered. */
  readonly failed: PurgeWalkFailure | null
}

/** The conditions of the barrier that the purge of another unit can make hold. */
const FREED_BY_A_PURGE: readonly PurgeBarrierCondition[] = Object.freeze([
  'noRunHoldsTheOutcome',
  'noWaitOnTheOutcome',
  'parentCannotRunAgain',
])

/** Whether every condition of the barrier held of a unit, as of a read. */
const letsGo = (admission: PurgeAdmission): boolean =>
  PURGE_BARRIER_CONDITIONS.every((condition) => admission.holds[condition])

/** A kept unit, and how many units had left the queue when the walk last looked at it. */
interface Kept extends PurgeWalkKept {
  readonly asOf: number
}

/** What one look found of a unit: the barrier keeps it, or it left the queue in one of three ways. */
type Seen =
  | { readonly as: 'kept'; readonly admission: PurgeAdmission }
  | { readonly as: 'taken'; readonly rows: PurgedUnit['rows'] | null }
  | { readonly as: 'gone' }
  | { readonly as: 'outcomeNotKnown' }

export async function purgeWalk(
  retention: Retention,
  queue: string,
  policy: RetentionPolicy,
  bounds: PurgeWalkBounds,
): Promise<PurgeWalkReport> {
  const limit = requirePositiveInt('purgeWalk limit', bounds.limit)
  const execute = bounds.execute === true
  const taken: PurgeWalkTaken[] = []
  const kept = new Map<string, Kept>()
  const gone: PurgeCandidate[] = []
  const outcomeNotKnown: PurgeCandidate[] = []
  /** Each unit that left the queue under this walk, by its task: how many had left before it. */
  const leftAt = new Map<string, number>()
  let examined = 0
  const atTheLimit = (): boolean => taken.length === limit

  /**
   * The one place a look's outcome reaches the walk's lists. A unit is kept, or it left
   * the queue: the walk took it, it was gone at the look, or its purge was sent and not
   * answered, so it may have gone. However it left, it is kept no longer and it is counted
   * among the units that left, which is all the second tries read. Without `execute` a
   * unit a purge would take is listed as taken, and nothing reads what left.
   */
  const settle = (candidate: PurgeCandidate, seen: Seen): void => {
    const { taskId } = candidate
    if (seen.as === 'kept') {
      kept.set(taskId, { candidate, admission: seen.admission, asOf: leftAt.size })
      return
    }
    kept.delete(taskId)
    leftAt.set(taskId, leftAt.size)
    if (seen.as === 'taken') taken.push({ candidate, rows: seen.rows })
    else if (seen.as === 'gone') gone.push(candidate)
    else outcomeNotKnown.push(candidate)
  }

  /** One look at a candidate: its purge, and what keeps it when the purge did not take it. */
  const look = async (candidate: PurgeCandidate): Promise<PurgeWalkFailure | null> => {
    const { taskId } = candidate
    examined += 1
    if (execute) {
      let purged: PurgedUnit | null
      try {
        purged = await retention.purgeUnit(queue, candidate, policy)
      } catch (error) {
        // The batch was sent and no answer came: it may have committed.
        settle(candidate, { as: 'outcomeNotKnown' })
        return { call: 'purgeUnit', taskId, error }
      }
      if (purged !== null) {
        settle(candidate, { as: 'taken', rows: purged.rows })
        return null
      }
    }
    let admission: PurgeAdmission | null
    try {
      admission = await retention.purgeAdmission(queue, candidate, policy)
    } catch (error) {
      // Nothing is settled: a unit under a second try stays listed as kept, as it last read.
      return { call: 'purgeAdmission', taskId, error }
    }
    if (admission === null) settle(candidate, { as: 'gone' })
    else if (!execute && letsGo(admission)) settle(candidate, { as: 'taken', rows: null })
    else settle(candidate, { as: 'kept', admission })
    return null
  }

  /**
   * Whether a unit that left since the walk's last look could have made a condition hold
   * that was false of this one. One such condition is enough, whatever else keeps the
   * unit: the try may not take it, and it reads what keeps it afresh, so a walk that
   * reached its end reports no reason it made untrue itself. What held an outcome or
   * waited on it is a run of another task, which the read does not name, so any unit that
   * left since may have been it. A parent that could run again is no longer there once the
   * task the unit's key names left.
   */
  const owedAnotherTry = ({ candidate, admission, asOf }: Kept): boolean => {
    const freeable = FREED_BY_A_PURGE.filter((condition) => !admission.holds[condition])
    if (freeable.some((condition) => condition !== 'parentCannotRunAgain')) {
      return leftAt.size > asOf
    }
    if (freeable.length === 0) return false
    const parent = spawningParent(candidate.idempotencyKey ?? null)
    if (!parent.known || parent.taskId === null) return false
    const at = leftAt.get(parent.taskId)
    return at !== undefined && at >= asOf
  }

  let failed: PurgeWalkFailure | null = null
  /** The limit stopped the first looks with a candidate unread. */
  let unread = false
  /** A kept unit is owed another try that the limit did not leave room for. */
  let owing = false
  let after: PurgeCursor | null = null

  // The first looks: every candidate, oldest first, a page at a time.
  list: for (;;) {
    let page: Awaited<ReturnType<Retention['purgeCandidates']>>
    try {
      page = await retention.purgeCandidates(queue, policy, {
        limit: PURGE_WALK_PAGE,
        ...(after === null ? {} : { after }),
      })
    } catch (error) {
      failed = { call: 'purgeCandidates', error }
      break
    }
    for (const candidate of page.candidates) {
      if (atTheLimit()) {
        unread = true
        break list
      }
      failed = await look(candidate)
      if (failed !== null) break list
    }
    if (page.next === null) break
    // The page says that a candidate follows it, so no listing is sent to learn that.
    if (atTheLimit()) {
      unread = true
      break
    }
    after = page.next
  }

  // The second tries: the kept units a unit that left since may have freed, round after
  // round, until a round finds none. A round is owed only after a unit left, and a unit
  // leaves once, so the rounds end. A try is sent only under the limit. Once the limit is
  // met, by the first looks or by a take of these rounds, the first unit owed a try makes
  // the walk say `more` and no try is sent. So a walk whose first looks the limit stopped
  // sends nothing here: it says `more` already.
  if (execute && failed === null) {
    rounds: for (;;) {
      const again = [...kept.values()].filter(owedAnotherTry)
      if (again.length === 0) break
      for (const { candidate } of again) {
        if (atTheLimit()) {
          owing = true
          break rounds
        }
        failed = await look(candidate)
        if (failed !== null) break rounds
      }
    }
  }

  return Object.freeze({
    taken: Object.freeze(taken),
    kept: Object.freeze(
      [...kept.values()]
        .sort(
          (left, right) =>
            left.candidate.endedAtMs - right.candidate.endedAtMs ||
            byCodePoints(left.candidate.taskId, right.candidate.taskId),
        )
        .map(({ candidate, admission }) => Object.freeze({ candidate, admission })),
    ),
    gone: Object.freeze(gone),
    outcomeNotKnown: Object.freeze(outcomeNotKnown),
    examined,
    more: failed !== null || unread || owing,
    failed,
  })
}

import { TASK_INTRINSICS } from './intrinsics.js'

const { WeakSet: TrustedWeakSet, WeakSetAdd: weakSetAdd, WeakSetHas: weakSetHas } = TASK_INTRINSICS

/** The statements that are the compare-and-set of a purge, by identity. */
const unitPurges = new TrustedWeakSet<object>()

/**
 * Mark a statement as the compare-and-set that purges a task's unit (DESIGN.md §3.12). A
 * batch lets a row of a task's unit be deleted only under the stamp of a statement marked
 * here. This module is not part of the package's entry, and neither is the builder of the
 * one statement it marks (`purgeUnitCas`). So nothing outside core marks a statement, and
 * a caller that holds a store's port hands the marked statement nothing of its own
 * choosing. The mark says which statement may gate a delete. What that statement requires
 * is its builder's, which takes the policy's windows from `retentionWindowsMs` alone and
 * reads the unit's parent from the unit's key itself. Two inputs are the dialect's: the
 * clock of the batch, and the proof that a stamp is stored. A caller that writes its own
 * dialect for `createRetention` chooses those. It holds a raw executor to run the batch
 * on, and is outside what the barrier holds.
 */
export function markUnitPurge<Statement extends object>(statement: Statement): Statement {
  weakSetAdd(unitPurges, statement)
  return statement
}

/** Whether `markUnitPurge` marked this statement. */
export function isUnitPurge(statement: unknown): boolean {
  return typeof statement === 'object' && statement !== null && weakSetHas(unitPurges, statement)
}

import type { PurgeCandidate, PurgeWalkReport } from '@durablerun/core'
import { describe, expect, it } from 'vitest'
import {
  type MatrixFault,
  type MatrixPurgePhase,
  matrixPurgeFindings,
  runFaultMatrixCase,
} from '../src/index.js'
import { makeLibsqlFixture } from './fixture-libsql.js'

/**
 * What the fault matrix requires of the purge walks of a cell (`matrixPurgeFindings`), held
 * over reports written by hand, and two cells of the matrix itself. The matrix once ran
 * its purge again in the process a crash had killed, where every call is rejected, and
 * said that the second purge took what the first left. So each thing the judge names is
 * shown here by a phase that has it, beside phases that have none.
 */

const unit = (taskId: string): PurgeCandidate => ({
  taskId,
  taskName: 'job',
  state: 'completed',
  endedAtMs: 1,
})
const units = (...taskIds: string[]) => taskIds.map(unit)

const walk = (over: Partial<PurgeWalkReport> = {}): PurgeWalkReport => ({
  taken: [],
  kept: [],
  gone: [],
  outcomeNotKnown: [],
  examined: 0,
  more: false,
  failed: null,
  ...over,
})
const took = (...taskIds: string[]): PurgeWalkReport =>
  walk({
    examined: taskIds.length,
    taken: units(...taskIds).map((candidate) => ({ candidate, rows: null })),
  })
const lost = new Error('lost')
/** A walk whose process is dead: its first listing is rejected. */
const dead = walk({ more: true, failed: { call: 'purgeCandidates', error: lost } })

/** A duplicate cell: one live process, a dry run and a purge of two units. */
const duplicate: MatrixPurgePhase = {
  crashed: false,
  reachedRetention: true,
  first: { dry: took('a', 'b'), purge: took('a', 'b') },
  after: null,
}
/** A crash at the purge of `b`: `a` went, `b` is in doubt, and a new process takes `b`. */
const crashAtAPurge: MatrixPurgePhase = {
  crashed: true,
  reachedRetention: true,
  first: {
    dry: took('a', 'b'),
    purge: {
      ...took('a'),
      examined: 2,
      outcomeNotKnown: units('b'),
      more: true,
      failed: { call: 'purgeUnit', taskId: 'b', error: lost },
    },
  },
  after: { left: 1, walks: { dry: took('b'), purge: took('b') }, endedAfter: 0 },
}
/** A crash before the retention phase: the first process sends nothing, and a new one takes both. */
const crashBefore: MatrixPurgePhase = {
  crashed: true,
  reachedRetention: false,
  first: { dry: dead, purge: dead },
  after: { left: 2, walks: { dry: took('a', 'b'), purge: took('a', 'b') }, endedAfter: 0 },
}
const after = (phase: MatrixPurgePhase) => {
  if (phase.after === null) throw new Error('the phase has no second process')
  return phase.after
}

const WRONG: readonly (readonly [name: string, phase: MatrixPurgePhase, ...findings: string[]])[] =
  [
    [
      'a-purge-in-doubt-that-is-not-listed',
      {
        ...crashAtAPurge,
        first: {
          ...crashAtAPurge.first,
          purge: { ...crashAtAPurge.first.purge, outcomeNotKnown: [] },
        },
      },
      'the purge that failed at purgeUnit lists [] as in doubt, and its failed call was for ["b"]',
    ],
    [
      'a-unit-listed-in-doubt-by-a-walk-that-failed-at-its-listing',
      { ...crashBefore, first: { dry: dead, purge: { ...dead, outcomeNotKnown: units('a') } } },
      'the purge that failed at purgeCandidates lists ["a"] as in doubt, and its failed call was for []',
    ],
    [
      'a-dry-run-of-a-live-process-that-read-nothing',
      { ...duplicate, first: { ...duplicate.first, dry: walk() } },
      'the dry run of a live process examined no candidate',
    ],
    [
      'a-walk-that-failed-under-a-duplicate',
      { ...duplicate, first: { ...duplicate.first, purge: dead } },
      'a walk failed under a duplicate: the dry run at null, the purge at purgeCandidates',
    ],
    [
      'a-crash-with-no-second-process',
      { ...crashBefore, after: null },
      'no new process ran the purge after a crash',
    ],
    [
      'a-second-process-that-was-not-answered',
      { ...crashBefore, after: { left: 0, walks: { dry: dead, purge: dead }, endedAfter: 0 } },
      'a walk of the new process was not answered: the dry run failed at purgeCandidates, the purge at purgeCandidates',
      // A walk that failed says more, which is the next finding's.
      'the purge of the new process settled 0 of the 0 candidates the first process left, and says more: true',
    ],
    [
      'a-second-dry-run-that-missed-a-candidate',
      {
        ...crashBefore,
        after: { ...after(crashBefore), walks: { dry: took('a'), purge: took('a', 'b') } },
      },
      'the dry run of the new process examined 1 candidates, and the first process left 2',
    ],
    [
      'a-second-purge-that-settled-too-few',
      {
        ...crashBefore,
        after: { ...after(crashBefore), walks: { dry: took('a', 'b'), purge: took('a') } },
      },
      'the purge of the new process settled 1 of the 2 candidates the first process left, and says more: false',
    ],
    [
      'a-crash-in-the-retention-phase-that-left-nothing',
      {
        ...crashAtAPurge,
        after: { left: 0, walks: { dry: walk(), purge: walk() }, endedAfter: 0 },
      },
      'a crash inside the retention phase left no candidate, so the purge run again had nothing to examine',
    ],
    [
      'an-ended-task-the-second-purge-neither-took-nor-kept',
      { ...crashBefore, after: { ...after(crashBefore), endedAfter: 1 } },
      '1 tasks in a state the policy names stand after the purge of the new process, which kept 0',
    ],
  ]

describe("what the fault matrix requires of a cell's purge walks", () => {
  it('finds nothing in a duplicate, in a crash at a purge and in a crash before the retention phase that went as they should', () => {
    expect([duplicate, crashAtAPurge, crashBefore].map(matrixPurgeFindings)).toEqual([[], [], []])
  })

  for (const [name, phase, ...findings] of WRONG) {
    it(`names ${name}`, () => {
      expect(
        matrixPurgeFindings(phase),
        'mutation-verdict:behavior:fault-matrix-purge-judge-names-what-a-phase-lacks',
      ).toEqual(findings)
    })
  }

  it('finds nothing in the cells themselves: a crash at a purge, at the listing, at the read of the barrier and late in the workload, on libSQL', async () => {
    const cells: [string, MatrixFault][] = [
      ['purge-unit', 'crash-after'],
      ['purge-candidates', 'crash-after'],
      ['purge-admission', 'crash-after'],
      // The workload's process dies with tasks ended and its clock not yet moved an hour
      // on, so the second process purges them only because it moves the clock itself.
      ['retry-task', 'crash-after'],
    ]
    const outcomes: string[] = []
    for (const [label, fault] of cells) {
      outcomes.push(
        await runFaultMatrixCase(makeLibsqlFixture, label, fault, 1).then(
          () => 'resolved',
          (error: unknown) => String(error),
        ),
      )
    }
    expect(
      outcomes,
      'mutation-verdict:behavior:fault-matrix-purge-second-process-is-a-new-one',
    ).toEqual(cells.map(() => 'resolved'))
  }, 120_000)
})

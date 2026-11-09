import {
  type ClaimedRun,
  INFRA_RETRY_CAP,
  LeaseLostError,
  MAX_COUNT,
  MAX_DURATION_MS,
  PERSISTED_INTEGER_BOUNDS,
  REASON_CANCELLED,
  REASON_INFRA_CAP,
  REASON_RELAUNCH_CAP,
  RELAUNCH_CAP,
  type SqlExecutor,
  type SqlRow,
  childSpawnKey,
  taskDoneEventName,
} from '@durablerun/core'
import { attributeExpectedFailure, requireExpectedFailure } from '@durablerun/core/testing'
import { Rng, SimWorld, seededBuggify } from '@durablerun/harness'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { engineHistoryViolations } from './engine-history.js'
import {
  type StoreFixture,
  type StoreFixtureFactory,
  executeStorageCorruption,
  interposeAfterBatch,
} from './fixture.js'
import { engineInvariantViolations } from './invariants.js'
import {
  activateClaimed,
  awaitOwned,
  checkpointOwned,
  claimActivated,
  claimOne,
  infraRetrySeed,
  readOne,
  refusalName,
  warmConnections,
  withFixture,
} from './scenario.js'
import {
  labelsThatInsertARun,
  labelsWithACarryScenario,
  witnessRunInserts,
} from './successor-carry.js'

const Q = 'q'
/** The fake clock every suite fixture starts at. */
const START_MS = 1_000_000

async function snapshot(
  f: StoreFixture,
  taskId: string,
): Promise<{ tasks: SqlRow[] | undefined; runs: SqlRow[] | undefined }> {
  const [tasks, runs] = await f.raw.batch(
    'snap',
    [
      { sql: `SELECT * FROM tasks WHERE task_id = ?`, args: [taskId] },
      { sql: `SELECT * FROM runs WHERE task_id = ? ORDER BY attempt`, args: [taskId] },
    ],
    'read',
  )
  return { tasks: tasks?.rows, runs: runs?.rows }
}

/**
 * The dialect-agnostic scheduler conformance suite. Every store dialect —
 * and eventually every language port — must pass this battery unchanged;
 * raw-SQL assertions rely only on the shared schema (DESIGN.md §3.4), which
 * is part of the contract.
 */
export function schedulerConformance(dialect: string, makeFixture: StoreFixtureFactory): void {
  describe(`scheduler conformance [${dialect}]`, () => {
    let f: StoreFixture

    beforeEach(async () => {
      f = await makeFixture('fixture')
      await f.admin.setFakeNowEpochMs(START_MS)
    })

    afterEach(async () => {
      await f.close()
    })

    /**
     * Run `body` once per seed against its own fixture, named `${prefix}${seed}` and
     * started at START_MS like the default fixture. The fixture always closes, and the rows
     * must satisfy every checker at quiescence.
     */
    async function forEachSeed(
      seeds: number,
      prefix: string,
      body: (fx: StoreFixture, seed: number) => Promise<void>,
    ): Promise<void> {
      for (let seed = 0; seed < seeds; seed++) {
        await withFixture(makeFixture, `${prefix}${seed}`, async (fx) => {
          await fx.admin.setFakeNowEpochMs(START_MS)
          await body(fx, seed)
          expect(await engineHistoryViolations(fx.raw), `seed ${seed}`).toEqual([])
        })
      }
    }

    describe('spawn', () => {
      it('creates a task with an initial pending run', async () => {
        const result = await f.store.spawn(Q, 'send-email', '{"to":"x"}')
        expect(result.created).toBe(true)
        const runs = await readOne(
          f.raw,
          `SELECT state, attempt, available_at_ms FROM runs WHERE task_id = ?`,
          [result.taskId],
        )
        expect(runs).toMatchObject({
          state: 'pending',
          attempt: 1,
          available_at_ms: START_MS,
        })
      })

      // An idempotency key that starts with `$` belongs to the engine: `ctx.spawn` keys
      // its child there. A caller that could take one would place its own task where a
      // parent will look for its child, and the parent would adopt it and its result.
      it('refuses a reserved idempotency key, and writes nothing', async () => {
        const refused = await refusalName(
          f.store.spawn(Q, 'evil', '{}', { idempotencyKey: '$spawn:some-parent:$spawn:child' }),
        )
        const count = await readOne(f.raw, `SELECT COUNT(*) AS n FROM tasks`, [])
        expect(
          { refused, tasks: Number(count?.n) },
          'mutation-verdict:behavior:spawn-refuses-reserved-idempotency-key',
        ).toEqual({ refused: 'PortRefusalError', tasks: 0 })
      })

      it('keys a child by its parent and call site, under a key only the store builds', async () => {
        const parentTask = await f.store.spawn(Q, 'parent', '{}')
        const parent = await claimActivated(f.store, Q, 'w-parent')
        const childOf = {
          parentQueue: Q,
          parentTaskId: parentTask.taskId,
          runId: parent.runId,
          claimToken: parent.claimToken,
          replayKey: '$spawn:child',
        }
        const first = await f.store.spawn(Q, 'child', '{}', { childOf })
        const replayed = await f.store.spawn(Q, 'child', '{}', { childOf })
        const sibling = await f.store.spawn(Q, 'child', '{}', {
          childOf: { ...childOf, replayKey: '$spawn:child#2' },
        })
        const stored = await readOne(f.raw, `SELECT idempotency_key FROM tasks WHERE task_id = ?`, [
          first.taskId,
        ])
        const both = await refusalName(
          f.store.spawn(Q, 'child', '{}', { childOf, idempotencyKey: 'mine' }),
        )
        expect(
          {
            replayFindsTheChild: replayed.taskId === first.taskId && !replayed.created,
            siblingIsAnotherTask: sibling.taskId !== first.taskId,
            key: stored?.idempotency_key,
            both,
          },
          'mutation-verdict:behavior:spawn-child-key-excludes-a-caller-key',
        ).toEqual({
          replayFindsTheChild: true,
          siblingIsAnotherTask: true,
          key: childSpawnKey(parentTask.taskId, '$spawn:child'),
          both: 'PortRefusalError',
        })
      })

      // ChildTasks.tla's SpawnAuthority: only a running parent spawns. The reserved key
      // keeps a caller's own key out of the engine's namespace, and `childOf` is a second
      // door into it: a caller that knows a parent's id could place a task of its choosing
      // under the key that parent will look up, and the parent would adopt it and read
      // its result. So a child is created only under its parent's live claim. A child that
      // exists is still found without one, which is what a replay asks.
      it("creates a child only under its parent's live claim, and still finds one that exists", async () => {
        const parentTask = await f.store.spawn(Q, 'parent', '{}')
        const parent = await claimActivated(f.store, Q, 'w-parent')
        const childOf = {
          parentQueue: Q,
          parentTaskId: parentTask.taskId,
          runId: parent.runId,
          claimToken: parent.claimToken,
          replayKey: '$spawn:child',
        }
        const wrongToken = { ...childOf, claimToken: 'not-the-token', replayKey: '$spawn:forged' }
        const forged = await refusalName(f.store.spawn(Q, 'evil', '{}', { childOf: wrongToken }))
        const first = await f.store.spawn(Q, 'child', '{}', { childOf })
        await f.store.expireLeaseNow(Q, parent.runId, parent.claimToken)
        await f.store.sweep(Q, 10)
        const replayed = await f.store.spawn(Q, 'child', '{}', { childOf })
        const secondSite = { ...childOf, replayKey: '$spawn:child#2' }
        const afterTheClaim = await refusalName(
          f.store.spawn(Q, 'child', '{}', { childOf: secondSite }),
        )
        const children = await readOne(
          f.raw,
          `SELECT COUNT(*) AS n FROM tasks WHERE task_name IN ('child', 'evil')`,
          [],
        )
        expect(
          {
            forged,
            replayFindsTheChild: replayed.taskId === first.taskId && !replayed.created,
            afterTheClaim,
            children: Number(children?.n),
          },
          'mutation-verdict:behavior:child-spawn-needs-the-parents-live-claim',
        ).toEqual({
          forged: 'LeaseLostError',
          replayFindsTheChild: true,
          afterTheClaim: 'LeaseLostError',
          children: 1,
        })
      })

      // A queue name is durable, and the dialects disagree on a NUL and on a lone
      // surrogate: one stores a different string and the other aborts the statement.
      it('refuses a queue that does not survive every store, and writes nothing', async () => {
        const refused = []
        for (const queue of ['q\u0000tail', 'q\ud800']) {
          refused.push(await refusalName(f.store.spawn(queue, 'job', '{}')))
        }
        const count = await readOne(f.raw, `SELECT COUNT(*) AS n FROM tasks`, [])
        expect(
          { refused, tasks: Number(count?.n) },
          'mutation-verdict:behavior:spawn-queue-is-a-durable-string',
        ).toEqual({
          refused: ['InvalidDurableStringError', 'InvalidDurableStringError'],
          tasks: 0,
        })
      })

      it('is idempotent per (queue, idempotency_key)', async () => {
        const first = await f.store.spawn(Q, 'once', '{}', { idempotencyKey: 'k1' })
        const second = await f.store.spawn(Q, 'once', '{}', { idempotencyKey: 'k1' })
        expect(second.created).toBe(false)
        expect(second.taskId).toBe(first.taskId)
        const count = await readOne(f.raw, `SELECT COUNT(*) AS n FROM tasks`, [])
        expect(Number(count?.n)).toBe(1)
      })

      it('a reused idempotency key keeps the first spawn and ignores the new params and options', async () => {
        const first = await f.store.spawn(Q, 'once', '{"v":1}', {
          idempotencyKey: 'first-wins',
          maxAttempts: 3,
        })
        const reused = await f.store.spawn(Q, 'renamed', '{"v":2}', {
          idempotencyKey: 'first-wins',
          maxAttempts: 9,
          cancellation: { maxDelaySeconds: 5 },
        })
        const task = await readOne(
          f.raw,
          `SELECT task_name, params, max_attempts, cancel_at_ms FROM tasks WHERE task_id = ?`,
          [first.taskId],
        )
        expect({
          reused,
          task: {
            taskName: task?.task_name,
            params: task?.params,
            maxAttempts: Number(task?.max_attempts),
            cancelAtMs: task?.cancel_at_ms,
          },
        }).toEqual({
          reused: { taskId: first.taskId, runId: first.runId, created: false },
          task: { taskName: 'once', params: '{"v":1}', maxAttempts: 3, cancelAtMs: null },
        })
      })

      it('a reused idempotency key returns the newest run after a retry successor', async () => {
        const first = await f.store.spawn(Q, 'job', '{}', { idempotencyKey: 'newest-run' })
        const run = await claimActivated(f.store, Q, 'w1')
        await f.store.fail(Q, run.runId, run.claimToken, '{"name":"Boom"}', { delaySeconds: 1 })
        const successor = await readOne(
          f.raw,
          `SELECT run_id FROM runs WHERE task_id = ? AND attempt = 2`,
          [first.taskId],
        )
        const reused = await f.store.spawn(Q, 'job', '{}', { idempotencyKey: 'newest-run' })
        expect(reused).toEqual({ taskId: first.taskId, runId: successor?.run_id, created: false })
      })

      it('a reused idempotency key never respawns a completed, failed, or cancelled task', async () => {
        const completed = await f.store.spawn(Q, 'job', '{}', { idempotencyKey: 'done' })
        const completedRun = await claimActivated(f.store, Q, 'w-done')
        await f.store.complete(Q, completedRun.runId, completedRun.claimToken, '{}')
        const failed = await f.store.spawn(Q, 'job', '{}', {
          idempotencyKey: 'failed',
          maxAttempts: 1,
        })
        const failedRun = await claimActivated(f.store, Q, 'w-failed')
        await f.store.fail(Q, failedRun.runId, failedRun.claimToken, '{"name":"Boom"}', null)
        const cancelled = await f.store.spawn(Q, 'job', '{}', { idempotencyKey: 'cancelled' })
        expect(await f.store.cancelTask(Q, cancelled.taskId)).toBe(true)

        const reused = await Promise.all(
          ['done', 'failed', 'cancelled'].map((idempotencyKey) =>
            f.store.spawn(Q, 'job', '{}', { idempotencyKey }),
          ),
        )
        const count = await readOne(f.raw, `SELECT COUNT(*) AS n FROM tasks`, [])
        expect({ reused, tasks: Number(count?.n) }).toEqual({
          reused: [
            { taskId: completed.taskId, runId: completed.runId, created: false },
            { taskId: failed.taskId, runId: failed.runId, created: false },
            { taskId: cancelled.taskId, runId: cancelled.runId, created: false },
          ],
          tasks: 3,
        })
      })

      it('same key on different queues creates distinct tasks', async () => {
        const a = await f.store.spawn('qa', 'x', '{}', { idempotencyKey: 'k' })
        const b = await f.store.spawn('qb', 'x', '{}', { idempotencyKey: 'k' })
        expect(a.taskId).not.toBe(b.taskId)
        expect(b.created).toBe(true)
      })

      it('rejects spawn identities that can change or alias at the storage boundary', async () => {
        const first = await f.store.spawn(Q, 'first', '{}', {
          idempotencyKey: 'same\uFFFD',
        })
        let executorCalls = 0
        const observed = f.storeOver({
          batch: (label, statements, control) => {
            executorCalls += 1
            return f.raw.batch(label, statements, control)
          },
        })
        const settle = async (operation: ReturnType<typeof f.store.spawn>) =>
          operation.then(
            (value) => ({ kind: 'resolved' as const, taskId: value.taskId }),
            () => ({ kind: 'rejected' as const }),
          )

        const changedTaskName = await settle(observed.spawn(Q, 'admin\u0000suffix', '{}'))
        const aliasedIdempotencyKey = await settle(
          observed.spawn(Q, 'second', '{}', { idempotencyKey: 'same\uD800' }),
        )
        const count = await readOne(f.raw, `SELECT COUNT(*) AS n FROM tasks`, [])

        expect({
          changedTaskName: changedTaskName.kind,
          aliasedIdempotencyKey: aliasedIdempotencyKey.kind,
          aliasMatchedFirst:
            aliasedIdempotencyKey.kind === 'resolved' &&
            aliasedIdempotencyKey.taskId === first.taskId,
          executorCalls,
          taskCount: Number(count?.n),
        }).toEqual({
          changedTaskName: 'rejected',
          aliasedIdempotencyKey: 'rejected',
          aliasMatchedFirst: false,
          executorCalls: 0,
          taskCount: 1,
        })
      })

      it('rejects non-round-tripping header keys and values before persistence', async () => {
        let executorCalls = 0
        const observed = f.storeOver({
          batch: (label, statements, control) => {
            executorCalls += 1
            return f.raw.batch(label, statements, control)
          },
        })
        const invalidHeaders = [
          { id: 'nul-key', headers: { 'bad\u0000key': 'value' } },
          { id: 'nul-value', headers: { key: 'bad\u0000value' } },
          { id: 'high-surrogate-key', headers: { 'bad\uD800key': 'value' } },
          { id: 'high-surrogate-value', headers: { key: 'bad\uD800value' } },
          { id: 'low-surrogate-key', headers: { 'bad\uDC00key': 'value' } },
          { id: 'low-surrogate-value', headers: { key: 'bad\uDC00value' } },
        ] as const

        for (const { id, headers } of invalidHeaders) {
          await expect(
            observed.spawn(Q, `invalid-headers-${id}`, '{}', { headers }),
          ).rejects.toThrow(/task headers is not a JSON value/)
        }
        expect(executorCalls).toBe(0)
        const count = await readOne(f.raw, `SELECT COUNT(*) AS n FROM tasks`, [])
        expect(Number(count?.n)).toBe(0)
      })

      it('rejects runtime header shapes outside an object of strings before persistence', async () => {
        let executorCalls = 0
        const observed = f.storeOver({
          batch: (label, statements, control) => {
            executorCalls += 1
            return f.raw.batch(label, statements, control)
          },
        })
        const invalidHeaders = [
          { id: 'null-root', headers: null },
          { id: 'array-root', headers: ['value'] },
          { id: 'string-root', headers: 'value' },
          { id: 'number-value', headers: { trace: 1 } },
          { id: 'null-value', headers: { trace: null } },
          { id: 'array-value', headers: { trace: ['value'] } },
          { id: 'object-value', headers: { trace: { nested: 'value' } } },
          { id: 'undefined-value', headers: { trace: undefined } },
        ] as const

        for (const { id, headers } of invalidHeaders) {
          await expect(
            observed.spawn(Q, `invalid-header-shape-${id}`, '{}', {
              headers: headers as unknown as Record<string, string>,
            }),
          ).rejects.toThrow(/task headers is not a JSON value/)
        }
        expect(executorCalls).toBe(0)
        const count = await readOne(f.raw, `SELECT COUNT(*) AS n FROM tasks`, [])
        expect(Number(count?.n)).toBe(0)
      })

      it('rejects retry durations above the durable bound without writing', async () => {
        await requireExpectedFailure(
          { kind: 'behavior', mutation: 'retry-spawn-normalization' },
          /exceeds the 100-year duration bound/,
          async () =>
            f.store.spawn(Q, 'oversized-retry', '{}', {
              retryStrategy: {
                kind: 'exponential',
                baseSeconds: MAX_DURATION_MS / 1000 + 1,
                factor: 2,
                maxSeconds: MAX_DURATION_MS / 1000 + 1,
              },
            }),
        )

        const count = await readOne(f.raw, `SELECT COUNT(*) AS n FROM tasks`, [])
        expect(Number(count?.n)).toBe(0)
      })

      it('rejects an explicit null retry strategy without writing', async () => {
        await requireExpectedFailure(
          { kind: 'behavior', mutation: 'retry-spawn-null' },
          /retry strategy must be an object/,
          async () =>
            f.store.spawn(Q, 'null-retry', '{}', {
              retryStrategy: null as never,
            }),
        )

        const count = await readOne(f.raw, `SELECT COUNT(*) AS n FROM tasks`, [])
        expect(Number(count?.n)).toBe(0)
      })

      it('reads cancellation once and persists the value it validated', async () => {
        let reads = 0
        const valid = { maxDelaySeconds: 30 }
        const changed = { maxDurationSeconds: -1 }
        const opts = Object.defineProperty({}, 'cancellation', {
          enumerable: true,
          get: () => {
            reads += 1
            return reads <= 4 ? valid : changed
          },
        }) as { cancellation: { maxDelaySeconds?: number; maxDurationSeconds?: number } }

        const spawned = await f.store.spawn(Q, 'changing-cancellation', '{}', opts)
        const task = await readOne(
          f.raw,
          `SELECT cancellation, cancel_at_ms FROM tasks WHERE task_id = ?`,
          [spawned.taskId],
        )

        expect(
          {
            reads,
            cancellation: task?.cancellation,
            cancelAtEpochMs: task?.cancel_at_ms,
          },
          'mutation-verdict:behavior:spawn-cancellation-single-read',
        ).toEqual({
          reads: 1,
          cancellation: JSON.stringify(valid),
          cancelAtEpochMs: 1_030_000,
        })
      })
    })

    describe('persisted retry admission', () => {
      const doors = ['candidate', 'same-token-receipt', 'activation'] as const

      for (const door of doors) {
        it(`refuses a nonnumeric exponential factor at the ${door} door without changing state`, async () => {
          const queue = `${Q}-retry-factor-${door}`
          const token = `retry-factor-${door}-token`
          const spawned = await f.store.spawn(queue, 'retry-factor', '{}', {
            retryStrategy: {
              kind: 'exponential',
              baseSeconds: 1,
              factor: 2,
              maxSeconds: 60,
            },
          })
          const [claimed] =
            door === 'candidate'
              ? []
              : await f.store.claim(queue, token, { leaseSeconds: 60, limit: 1 })
          if (door !== 'candidate' && !claimed) {
            throw new Error(`expected a claimed run for ${door}`)
          }

          await f.raw.batch('corrupt-exponential-factor', [
            {
              sql: `UPDATE tasks SET retry_strategy = ? WHERE task_id = ?`,
              args: [
                JSON.stringify({
                  kind: 'exponential',
                  baseSeconds: 1,
                  factor: 'not-a-number',
                  maxSeconds: 60,
                }),
                spawned.taskId,
              ],
            },
          ])
          const before = await snapshot(f, spawned.taskId)
          const invocation =
            door === 'candidate'
              ? f.store.claim(queue, token, { leaseSeconds: 60, limit: 1 })
              : door === 'same-token-receipt'
                ? f.store.claim(queue, claimed?.claimToken ?? '', {
                    leaseSeconds: 60,
                    limit: 1,
                  })
                : f.store.activate(
                    queue,
                    claimed?.runId ?? '',
                    claimed?.claimToken ?? '',
                    claimed?.claimGen ?? 0,
                  )
          const outcome = await invocation.then(
            (value) => ({
              kind: 'resolved' as const,
              value: Array.isArray(value)
                ? value.map((run) => run.taskId)
                : value === null
                  ? null
                  : 'activated',
            }),
            (error: unknown) => ({
              kind: 'rejected' as const,
              error: error instanceof Error ? error.name : typeof error,
            }),
          )

          expect(outcome, 'regression:retry-factor-type-before-cast').toEqual({
            kind: 'resolved',
            value: door === 'activation' ? null : [],
          })
          expect(await snapshot(f, spawned.taskId), `${door} changed durable state`).toEqual(before)
        })
      }
    })

    describe('claim', () => {
      it('leaves a candidate with a corrupt persisted retry strategy unclaimed', async () => {
        const spawned = await f.store.spawn(Q, 'corrupt-retry', '{}', {
          retryStrategy: {
            kind: 'fixed',
            baseSeconds: 1,
          },
        })
        await f.raw.batch('corrupt-retry-strategy', [
          {
            sql: `UPDATE tasks SET retry_strategy = ? WHERE task_id = ?`,
            args: [
              JSON.stringify({
                kind: 'fixed',
                baseSeconds: MAX_DURATION_MS / 1000 + 1,
              }),
              spawned.taskId,
            ],
          },
        ])
        const before = await snapshot(f, spawned.taskId)
        const observed = await f.store
          .claim(Q, 'corrupt-retry-token', { leaseSeconds: 60, limit: 1 })
          .then(
            (value) => ({ kind: 'resolved' as const, value }),
            () => ({ kind: 'rejected' as const }),
          )
        const after = await snapshot(f, spawned.taskId)

        expect(
          { observed, after },
          'mutation-verdict:behavior:claim-payload-validation-atomic',
        ).toEqual({
          observed: { kind: 'resolved', value: [] },
          after: before,
        })
      })

      it('skips a jsonb-overflowing retry before the bounded claim limit', async () => {
        const poison = await f.store.spawn(Q, 'overflowing-retry', '{}')
        const healthy = await f.store.spawn(Q, 'healthy-after-overflowing-retry', '{}')
        await f.raw.batch('overflowing-retry-strategy', [
          {
            sql: `UPDATE tasks SET retry_strategy = ? WHERE task_id = ?`,
            args: ['{"kind":"fixed","baseSeconds":1e1000000}', poison.taskId],
          },
        ])

        const claimed = await f.store.claim(Q, 'overflowing-retry-token', {
          leaseSeconds: 60,
          limit: 1,
        })
        expect(claimed.map((run) => run.taskId)).toEqual([healthy.taskId])
        const poisonRun = await readOne(f.raw, `SELECT state FROM runs WHERE task_id = ?`, [
          poison.taskId,
        ])
        expect(poisonRun?.state).toBe('pending')
      })

      it('leaves a candidate with corrupt persisted headers unclaimed', async () => {
        const spawned = await f.store.spawn(Q, 'corrupt-candidate-headers', '{}', {
          headers: { trace: 'valid' },
        })
        await f.raw.batch('corrupt-candidate-headers', [
          {
            sql: `UPDATE tasks SET headers = ? WHERE task_id = ?`,
            args: ['{"trace":1e1000000}', spawned.taskId],
          },
        ])
        const before = await snapshot(f, spawned.taskId)
        const observed = await f.store
          .claim(Q, 'corrupt-candidate-headers-token', { leaseSeconds: 60, limit: 1 })
          .then(
            (value) => ({ kind: 'resolved' as const, value }),
            () => ({ kind: 'rejected' as const }),
          )
        const after = await snapshot(f, spawned.taskId)

        expect(
          { observed, after },
          'mutation-verdict:behavior:claim-candidate-headers-admissible',
        ).toEqual({
          observed: { kind: 'resolved', value: [] },
          after: before,
        })
      })

      it('same-token receipt refuses a corrupt persisted retry strategy', async () => {
        const spawned = await f.store.spawn(Q, 'corrupt-receipt-retry', '{}', {
          retryStrategy: { kind: 'fixed', baseSeconds: 1 },
        })
        const run = await claimOne(f.store, Q, 'corrupt-receipt-retry-token')
        await f.raw.batch('corrupt-receipt-retry', [
          {
            sql: `UPDATE tasks SET retry_strategy = ? WHERE task_id = ?`,
            args: [
              JSON.stringify({
                kind: 'fixed',
                baseSeconds: MAX_DURATION_MS / 1000 + 1,
              }),
              spawned.taskId,
            ],
          },
        ])
        const before = await snapshot(f, spawned.taskId)
        const observed = await f.store
          .claim(Q, run.claimToken, { leaseSeconds: 60, limit: 1 })
          .then(
            (value) => ({ kind: 'resolved' as const, value }),
            () => ({ kind: 'rejected' as const }),
          )
        const after = await snapshot(f, spawned.taskId)

        expect(
          { observed, after },
          'mutation-verdict:behavior:claim-receipt-retry-admissible',
        ).toEqual({
          observed: { kind: 'resolved', value: [] },
          after: before,
        })
      })

      it('answers a claim under a token longer than an identifier alike on every dialect, and never as an outage', async () => {
        // 3,000 hex characters that no compression shortens. An index of the token holds
        // a bounded row on one dialect, a prefix on another and the whole value on the
        // third: with no bound on the token, PostgreSQL answered this claim as an outage
        // where the other two took the run. The token is held to an identifier's width
        // where it enters, so every dialect refuses it, and refuses it the same way.
        let x = 0x2545f491
        const token = Array.from({ length: 3000 }, () => {
          x = (Math.imul(x, 1664525) + 1013904223) >>> 0
          return (x >>> 28).toString(16)
        }).join('')
        await f.store.spawn(Q, 'long-claim-token', '{}')
        const answer = await f.store.claim(Q, token, { leaseSeconds: 60, limit: 1 }).then(
          (runs) => `took ${runs.length}`,
          (error: unknown) => (error instanceof Error ? error.name : String(error)),
        )
        expect(answer).toBe('InvalidDurableStringError')
      })

      it('same-token receipt holds the lease expiry to its range, at both ends', async () => {
        // The receipt's bounds check on the lease expiry is the one term a dialect may
        // spell differently, to keep its planner from choosing an index by it. Whatever
        // the spelling, a stored expiry outside the range is refused and both ends of the
        // range are admitted.
        const range = PERSISTED_INTEGER_BOUNDS.runs.claim_expires_at_ms
        await f.store.spawn(Q, 'receipt-expiry-range', '{}')
        const run = await claimOne(f.store, Q, 'receipt-expiry-range-token')
        const receiptAt = async (expiry: number) => {
          await f.raw.batch('set-receipt-expiry', [
            {
              sql: `UPDATE runs SET claim_expires_at_ms = ? WHERE run_id = ?`,
              args: [expiry, run.runId],
            },
          ])
          return f.store.claim(Q, run.claimToken, { leaseSeconds: 60, limit: 1 }).then(
            (runs) => runs.map((receipt) => receipt.runId),
            () => 'rejected' as const,
          )
        }
        expect(
          {
            below: await receiptAt(range.min - 1),
            lowest: await receiptAt(range.min),
            highest: await receiptAt(range.max),
            above: await receiptAt(range.max + 1),
          },
          'mutation-verdict:behavior:claim-receipt-requires-lease-expiry-range',
        ).toEqual({ below: [], lowest: [run.runId], highest: [run.runId], above: [] })
      })

      it('same-token receipt refuses corrupt persisted headers', async () => {
        const spawned = await f.store.spawn(Q, 'corrupt-receipt-headers', '{}', {
          headers: { trace: 'valid' },
        })
        const run = await claimOne(f.store, Q, 'corrupt-receipt-headers-token')
        await f.raw.batch('corrupt-receipt-headers', [
          {
            sql: `UPDATE tasks SET headers = ? WHERE task_id = ?`,
            args: ['{"trace":1e1000000}', spawned.taskId],
          },
        ])
        const before = await snapshot(f, spawned.taskId)
        const observed = await f.store
          .claim(Q, run.claimToken, { leaseSeconds: 60, limit: 1 })
          .then(
            (value) => ({ kind: 'resolved' as const, value }),
            () => ({ kind: 'rejected' as const }),
          )
        const after = await snapshot(f, spawned.taskId)

        expect(
          { observed, after },
          'mutation-verdict:behavior:claim-receipt-headers-admissible',
        ).toEqual({
          observed: { kind: 'resolved', value: [] },
          after: before,
        })
      })

      it('normalizes an admissible persisted retry strategy before exposing it', async () => {
        const spawned = await f.store.spawn(Q, 'canonical-retry', '{}', {
          retryStrategy: { kind: 'fixed', baseSeconds: 1 },
        })
        await f.raw.batch('noncanonical-retry-strategy', [
          {
            sql: `UPDATE tasks SET retry_strategy = ? WHERE task_id = ?`,
            args: [
              JSON.stringify({ kind: 'fixed', baseSeconds: 0.0004, ignored: true }),
              spawned.taskId,
            ],
          },
        ])

        const [claimed] = await f.store.claim(Q, 'canonical-retry-token', {
          leaseSeconds: 60,
          limit: 1,
        })
        expect(
          claimed?.retryStrategy,
          'mutation-verdict:behavior:retry-persisted-normalization',
        ).toEqual({ kind: 'fixed', baseSeconds: 0 })
      })

      it('claims due runs oldest-first with claim_gen 1 and full task data', async () => {
        await f.store.spawn(Q, 'a', '{"n":1}')
        await f.store.spawn(Q, 'b', '{"n":2}')
        const claimed = await f.store.claim(Q, 'tick-1', { leaseSeconds: 60, limit: 10 })
        expect(claimed).toHaveLength(2)
        for (const run of claimed) {
          expect(run.claimGen).toBe(1)
          expect(run.claimToken).toBe('tick-1')
          expect(run.maxAttempts).toBeGreaterThan(0)
        }
        expect(claimed.map((r) => r.taskName)).toEqual(['a', 'b'])
        expect(claimed[0]?.claimExpiresAtEpochMs).toBe(START_MS + 60_000)
        expect(claimed[0]?.infraRetries).toBe(0)
        expect(await f.store.claim(Q, 'tick-2', { leaseSeconds: 60, limit: 10 })).toHaveLength(0)
      })

      it('does not claim runs deferred by startDelaySeconds until engine time passes', async () => {
        await f.store.spawn(Q, 'later', '{}', { startDelaySeconds: 1000 })
        expect(await f.store.claim(Q, 't1', { leaseSeconds: 60, limit: 10 })).toHaveLength(0)
        await f.admin.setFakeNowEpochMs(2_000_001)
        expect(await f.store.claim(Q, 't1', { leaseSeconds: 60, limit: 10 })).toHaveLength(1)
      })

      it('respects the batch limit', async () => {
        for (let i = 0; i < 5; i++) await f.store.spawn(Q, `t${i}`, '{}')
        expect(await f.store.claim(Q, 't1', { leaseSeconds: 60, limit: 2 })).toHaveLength(2)
        expect(await f.store.claim(Q, 't2', { leaseSeconds: 60, limit: 10 })).toHaveLength(3)
      })

      it('applies sole-live eligibility before the claim limit', async () => {
        const corrupt = await f.store.spawn(Q, 'corrupt', '{}')
        await f.raw.batch('t', [
          {
            sql: `INSERT INTO runs
                    (run_id, queue, task_id, attempt, state, available_at_ms, created_at_ms)
                  VALUES ('corrupt-second', ?, ?, 2, 'pending', 1000000, 1000000)`,
            args: [Q, corrupt.taskId],
          },
        ])
        const corruptBefore = await snapshot(f, corrupt.taskId)

        await f.admin.setFakeNowEpochMs(1_000_001)
        const healthy = await f.store.spawn(Q, 'healthy', '{}')
        const claimed = await f.store.claim(Q, 'tick', { leaseSeconds: 60, limit: 1 })

        expect(
          claimed.map((run) => run.taskId),
          'regression:claim-eligibility-before-limit',
        ).toEqual([healthy.taskId])
        expect(await snapshot(f, corrupt.taskId)).toEqual(corruptBefore)
      })

      it('applies the activation-generation relation before the claim limit', async () => {
        const poisoned = await f.store.spawn(Q, 'activated-ahead', '{}')
        await f.raw.batch('corrupt-activation-generation', [
          {
            sql: `UPDATE runs SET activated_gen = claim_gen + 1 WHERE run_id = ?`,
            args: [poisoned.runId],
          },
        ])
        const poisonedBefore = await snapshot(f, poisoned.taskId)

        await f.admin.setFakeNowEpochMs(1_000_001)
        const healthy = await f.store.spawn(Q, 'healthy-after-activated-ahead', '{}')
        const claimed = await f.store.claim(Q, 'tick', { leaseSeconds: 60, limit: 1 })

        expect(
          claimed.map((run) => run.taskId),
          'mutation-verdict:behavior:claim-requires-activation-generation-order',
        ).toEqual([healthy.taskId])
        expect(await snapshot(f, poisoned.taskId)).toEqual(poisonedBefore)
      })

      it('does not return an activated-ahead run from a same-token claim receipt', async () => {
        const spawned = await f.store.spawn(Q, 'activated-ahead-receipt', '{}')
        expect(
          await f.store.claim(Q, 'receipt-token', { leaseSeconds: 60, limit: 1 }),
        ).toHaveLength(1)
        await f.raw.batch('corrupt-receipt-activation-generation', [
          {
            sql: `UPDATE runs SET activated_gen = claim_gen + 1 WHERE run_id = ?`,
            args: [spawned.runId],
          },
        ])
        const before = await snapshot(f, spawned.taskId)

        expect(
          await f.store.claim(Q, 'receipt-token', { leaseSeconds: 60, limit: 1 }),
          'mutation-verdict:behavior:claim-receipt-requires-activation-generation-order',
        ).toEqual([])
        expect(await snapshot(f, spawned.taskId)).toEqual(before)
      })

      it('does not return an obsolete ordinal from a same-token claim receipt', async () => {
        const spawned = await f.store.spawn(Q, 'obsolete-ordinal-receipt', '{}')
        expect(
          await f.store.claim(Q, 'receipt-token', { leaseSeconds: 60, limit: 1 }),
        ).toHaveLength(1)
        await f.raw.batch('corrupt-receipt-historical-ordinal', [
          {
            sql: `INSERT INTO runs
                    (run_id, queue, task_id, attempt, state, created_at_ms)
                  VALUES ('receipt-historical-higher', ?, ?, 3, 'failed', 999999)`,
            args: [Q, spawned.taskId],
          },
        ])
        const before = await snapshot(f, spawned.taskId)

        expect(
          await f.store.claim(Q, 'receipt-token', { leaseSeconds: 60, limit: 1 }),
          'mutation-verdict:behavior:claim-receipt-requires-highest-owned-ordinal',
        ).toEqual([])
        expect(await snapshot(f, spawned.taskId)).toEqual(before)
      })

      it('does not return an out-of-range relaunch counter from a same-token claim receipt', async () => {
        const spawned = await f.store.spawn(Q, 'relaunch-receipt', '{}')
        expect(
          await f.store.claim(Q, 'receipt-token', { leaseSeconds: 60, limit: 1 }),
        ).toHaveLength(1)
        await f.raw.batch('corrupt-receipt-relaunch-count', [
          {
            sql: `UPDATE runs SET relaunch_count = ? WHERE run_id = ?`,
            args: [RELAUNCH_CAP + 1, spawned.runId],
          },
        ])
        const before = await snapshot(f, spawned.taskId)

        expect(
          await f.store.claim(Q, 'receipt-token', { leaseSeconds: 60, limit: 1 }),
          'mutation-verdict:behavior:claim-receipt-requires-relaunch-bound',
        ).toEqual([])
        expect(await snapshot(f, spawned.taskId)).toEqual(before)
      })

      it('returns a same-token receipt at the maximum claimed generation', async () => {
        const spawned = await f.store.spawn(Q, 'max-generation-receipt', '{}')
        await f.raw.batch('seed-max-receipt-generation', [
          {
            sql: `UPDATE runs SET claim_gen = ? WHERE run_id = ?`,
            args: [MAX_COUNT - 1, spawned.runId],
          },
        ])
        const [claimed] = await f.store.claim(Q, 'receipt-token', {
          leaseSeconds: 60,
          limit: 1,
        })
        expect(
          claimed?.claimGen,
          'mutation-verdict:behavior:claim-receipt-allows-max-generation',
        ).toBe(MAX_COUNT)

        expect(
          await f.store.claim(Q, 'receipt-token', { leaseSeconds: 60, limit: 1 }),
        ).toMatchObject([{ runId: spawned.runId, claimGen: MAX_COUNT }])
      })

      for (const claimGen of [MAX_COUNT, MAX_COUNT + 1]) {
        it(`leaves a due run unchanged when claim generation ${claimGen} cannot be incremented safely`, async () => {
          const spawned = await f.store.spawn(Q, `bounded-generation-${claimGen}`, '{}')
          await f.raw.batch('corrupt-claim-generation', [
            {
              sql: `UPDATE runs SET claim_gen = ? WHERE run_id = ?`,
              args: [claimGen, spawned.runId],
            },
          ])
          const before = await snapshot(f, spawned.taskId)

          const observed = await f.store
            .claim(Q, `bounded-claim-${claimGen}`, { leaseSeconds: 60, limit: 1 })
            .then(
              (value) => ({ kind: 'resolved' as const, value }),
              (error: unknown) => ({ kind: 'rejected' as const, error }),
            )

          expect(
            await snapshot(f, spawned.taskId),
            'mutation-verdict:behavior:claim-rejects-generation-overflow-atomically',
          ).toEqual(before)
          if (observed.kind === 'resolved') expect(observed.value).toEqual([])
        })
      }
    })

    describe('activate', () => {
      it('rejects invalid claim-generation inputs before reaching the executor', async () => {
        let executorCalls = 0
        const forbiddenExecutor: SqlExecutor = {
          batch: async () => {
            executorCalls += 1
            throw new Error('invalid claim generation reached the SQL executor')
          },
        }
        const guardedStore = f.storeOver(forbiddenExecutor)
        const invalidClaimGenerations = [
          { name: 'string', value: '1' as unknown as number },
          { name: 'bigint', value: 1n as unknown as number },
          { name: 'fractional', value: 1.5 },
          { name: 'non-safe', value: Number.MAX_SAFE_INTEGER + 1 },
          { name: 'zero', value: 0 },
          { name: 'negative', value: -1 },
          { name: 'above-protocol-bound', value: MAX_COUNT + 1 },
        ]
        const observed: { name: string; rejectedBeforeSql: boolean }[] = []

        for (const { name, value } of invalidClaimGenerations) {
          const error = await guardedStore.activate(Q, 'run', 'token', value).then(
            () => null,
            (reason: unknown) => reason,
          )
          observed.push({ name, rejectedBeforeSql: error instanceof RangeError })
        }

        await f.raw.batch('invalid-activation-generation:seed', [
          {
            sql: `INSERT INTO tasks
                    (task_id, queue, task_name, params, retry_strategy, max_attempts,
                     cancellation, state, cancel_at_ms, enqueue_at_ms, created_at_ms)
                  VALUES ('invalid-activation-task', ?, 'job', '{}', '{"kind":"none"}', 3,
                    '{"maxDelaySeconds":30}', 'running', 1030000, 1000000, 1000000)`,
            args: [Q],
          },
          {
            sql: `INSERT INTO runs
                    (run_id, queue, task_id, attempt, state, claimed_by, claim_gen,
                     activated_gen, claim_expires_at_ms, lease_ms, created_at_ms)
                  VALUES ('invalid-activation-run', ?, 'invalid-activation-task', 1, 'running',
                    'invalid-activation-token', 1, 0, 1060000, 60000, 1000000)`,
            args: [Q],
          },
        ])
        const deadlineError = await f.store
          .activate(Q, 'invalid-activation-run', 'invalid-activation-token', 0)
          .then(
            () => null,
            (reason: unknown) => reason,
          )
        const deadline = await readOne(
          f.raw,
          `SELECT cancel_at_ms FROM tasks WHERE task_id = 'invalid-activation-task'`,
          [],
        )

        expect(
          {
            invalidInputs: observed,
            executorCalls,
            deadline: {
              rejectedBeforeSql: deadlineError instanceof RangeError,
              cancelAtEpochMs: deadline?.cancel_at_ms,
            },
          },
          'mutation-verdict:behavior:activate-validates-claim-generation-input',
        ).toEqual({
          invalidInputs: invalidClaimGenerations.map(({ name }) => ({
            name,
            rejectedBeforeSql: true,
          })),
          executorCalls: 0,
          deadline: {
            rejectedBeforeSql: true,
            cancelAtEpochMs: 1_030_000,
          },
        })
      })

      it('passes exactly once per claim generation and returns the worker payload', async () => {
        await f.store.spawn(Q, 'job', '{"k":1}')
        const run = await claimOne(f.store, Q, 'tick-1')
        const activated = await f.store.activate(Q, run.runId, run.claimToken, run.claimGen)
        expect(activated).not.toBeNull()
        // The worker learns its run from activation — launches carry only ids.
        expect(activated?.taskName).toBe('job')
        expect(activated?.paramsJson).toBe('{"k":1}')
        // The duplicate delivery of the SAME claim must die on the CAS.
        expect(await f.store.activate(Q, run.runId, run.claimToken, run.claimGen)).toBeNull()
      })

      it('leaves a claim unactivated when its persisted retry strategy becomes invalid', async () => {
        const spawned = await f.store.spawn(Q, 'corrupt-before-activate', '{}', {
          retryStrategy: { kind: 'fixed', baseSeconds: 1 },
        })
        const run = await claimOne(f.store, Q, 'tick-corrupt-before-activate')
        await f.raw.batch('corrupt-before-activate', [
          {
            sql: `UPDATE tasks SET retry_strategy = ? WHERE task_id = ?`,
            args: [
              JSON.stringify({
                kind: 'fixed',
                baseSeconds: MAX_DURATION_MS / 1000 + 1,
              }),
              spawned.taskId,
            ],
          },
        ])
        const before = await snapshot(f, spawned.taskId)
        const observed = await f.store.activate(Q, run.runId, run.claimToken, run.claimGen).then(
          (value) => ({ kind: 'resolved' as const, value }),
          () => ({ kind: 'rejected' as const }),
        )
        const after = await snapshot(f, spawned.taskId)

        expect(
          { observed, after },
          'mutation-verdict:behavior:activate-payload-validation-atomic',
        ).toEqual({
          observed: { kind: 'resolved', value: null },
          after: before,
        })
      })

      it('leaves a claim unactivated when its persisted headers become invalid', async () => {
        const spawned = await f.store.spawn(Q, 'corrupt-headers-before-activate', '{}', {
          headers: { trace: 'valid' },
        })
        const run = await claimOne(f.store, Q, 'tick-corrupt-headers-before-activate')
        await f.raw.batch('corrupt-headers-before-activate', [
          {
            sql: `UPDATE tasks SET headers = ? WHERE task_id = ?`,
            args: [JSON.stringify({ trace: 1 }), spawned.taskId],
          },
        ])
        const before = await snapshot(f, spawned.taskId)
        const observed = await f.store.activate(Q, run.runId, run.claimToken, run.claimGen).then(
          (value) => ({ kind: 'resolved' as const, value }),
          () => ({ kind: 'rejected' as const }),
        )
        const after = await snapshot(f, spawned.taskId)

        expect(
          { observed, after },
          'mutation-verdict:behavior:activate-headers-admissible',
        ).toEqual({
          observed: { kind: 'resolved', value: null },
          after: before,
        })
      })

      // fenceTwin('Activate') — the per-claim generation CAS refuses the
      // old claim's token and generation once a re-claim has minted a new one.
      it('rejects stale tokens and stale generations after a re-claim', async () => {
        await f.store.spawn(Q, 'job', '{}')
        const first = await claimActivated(f.store, Q, 'tick-1')

        // Emulate a sleep wake by hand: back to claimable.
        await f.raw.batch('t', [
          {
            sql: `UPDATE runs SET state = 'sleeping', claimed_by = NULL,
                  claim_expires_at_ms = NULL, available_at_ms = 1000000 WHERE run_id = ?`,
            args: [first.runId],
          },
        ])

        const second = await claimOne(f.store, Q, 'tick-2')
        expect(second.runId).toBe(first.runId)
        expect(second.claimGen).toBe(2)
        // The one-shot-latch regression: the OLD generation must fail, the
        // new one must pass — runs are re-claimed many times across a life.
        expect(await f.store.activate(Q, first.runId, first.claimToken, first.claimGen)).toBeNull()
        expect(
          await f.store.activate(Q, second.runId, second.claimToken, second.claimGen),
        ).not.toBeNull()
      })

      it('re-extends the lease at activation (late launch delivery)', async () => {
        await f.store.spawn(Q, 'job', '{}')
        const run = await claimOne(f.store, Q, 'tick-1')
        // Lease was stamped at claim: expires at START_MS + 60s.
        await f.admin.setFakeNowEpochMs(1_040_000)
        expect(await f.store.activate(Q, run.runId, run.claimToken, run.claimGen)).not.toBeNull()
        const row = await readOne(f.raw, `SELECT claim_expires_at_ms FROM runs WHERE run_id = ?`, [
          run.runId,
        ])
        expect(Number(row?.claim_expires_at_ms)).toBe(1_040_000 + 60_000)
      })

      it('stamps first_started_at_ms on the task exactly once', async () => {
        await f.store.spawn(Q, 'job', '{}')
        const run = await claimActivated(f.store, Q, 'tick-1')
        const row = await readOne(
          f.raw,
          `SELECT first_started_at_ms FROM tasks WHERE task_id = ?`,
          [run.taskId],
        )
        expect(Number(row?.first_started_at_ms)).toBe(START_MS)
      })

      it('leaves a claimed run unchanged when its stored lease is zero', async () => {
        const spawned = await f.store.spawn(Q, 'zero-lease', '{}')
        const run = await claimOne(f.store, Q, 'tick-zero-lease')
        await f.raw.batch('corrupt-zero-lease', [
          {
            sql: `UPDATE runs SET lease_ms = 0 WHERE run_id = ?`,
            args: [run.runId],
          },
        ])
        const before = await snapshot(f, spawned.taskId)

        const observed = await f.store.activate(Q, run.runId, run.claimToken, run.claimGen).then(
          (value) => ({ kind: 'resolved' as const, value }),
          (error: unknown) => ({ kind: 'rejected' as const, error }),
        )

        expect(
          await snapshot(f, spawned.taskId),
          'mutation-verdict:behavior:activate-rejects-zero-lease-atomically',
        ).toEqual(before)
        if (observed.kind === 'resolved') expect(observed.value).toBeNull()
      })

      it('does not activate a claim whose relaunch counter became invalid', async () => {
        const spawned = await f.store.spawn(Q, 'invalid-relaunch-at-activation', '{}')
        const run = await claimOne(f.store, Q, 'tick-invalid-relaunch')
        await f.raw.batch('corrupt-relaunch-before-activation', [
          {
            sql: `UPDATE runs SET relaunch_count = ? WHERE run_id = ?`,
            args: [RELAUNCH_CAP + 1, run.runId],
          },
        ])
        const before = await snapshot(f, spawned.taskId)

        expect(
          await f.store.activate(Q, run.runId, run.claimToken, run.claimGen),
          'mutation-verdict:behavior:activate-requires-relaunch-bound',
        ).toBeNull()
        expect(await snapshot(f, spawned.taskId)).toEqual(before)
      })

      it('does not activate a claim whose live run is not the next accounted ordinal', async () => {
        const spawned = await f.store.spawn(Q, 'invalid-accounting-at-activation', '{}')
        const run = await claimOne(f.store, Q, 'tick-invalid-accounting')
        await f.raw.batch('corrupt-accounting-before-activation', [
          {
            sql: `UPDATE tasks SET attempts = 1 WHERE task_id = ?`,
            args: [run.taskId],
          },
        ])
        const before = await snapshot(f, spawned.taskId)

        expect(
          await f.store.activate(Q, run.runId, run.claimToken, run.claimGen),
          'mutation-verdict:behavior:activate-requires-current-run-accounting',
        ).toBeNull()
        expect(await snapshot(f, spawned.taskId)).toEqual(before)
      })
    })

    describe('heartbeat', () => {
      it('extends a held lease and reports remaining time', async () => {
        await f.store.spawn(Q, 'job', '{}')
        const run = await claimOne(f.store, Q, 'tick-1')
        const lease = await f.store.heartbeat(Q, run.runId, run.claimToken, 120)
        expect(lease.held).toBe(true)
        expect(lease.remainingMs).toBe(120_000)
      })
    })

    describe('sweep classification', () => {
      it('reopens a lost launch without consuming an attempt', async () => {
        await f.store.spawn(Q, 'job', '{}')
        const run = await claimOne(f.store, Q, 'tick-1') // claimed, never activated
        await f.admin.setFakeNowEpochMs(1_100_000) // lease (60s) long expired
        const swept = await f.store.sweep(Q, 10)
        expect(swept).toEqual([
          { kind: 'lost-launch', runId: run.runId, taskId: run.taskId, relaunchCount: 1 },
        ])
        const row = await readOne(
          f.raw,
          `SELECT state, attempt, relaunch_count, claimed_by FROM runs WHERE run_id = ?`,
          [run.runId],
        )
        // Same row reopened: no successor, no attempt burn, backoff applied.
        // claimed_by carries the sweep's fence stamp (never the old worker's
        // token) — nothing reads claimed_by off non-running runs and the
        // next claim overwrites it.
        expect(row).toMatchObject({
          state: 'pending',
          attempt: 1,
          relaunch_count: 1,
        })
        expect(row?.claimed_by).not.toBe('tick-1')
        const task = await readOne(
          f.raw,
          `SELECT attempts, infra_retries FROM tasks WHERE task_id = ?`,
          [run.taskId],
        )
        expect(task).toMatchObject({ attempts: 0, infra_retries: 0 })
        // The stale generation is dead: re-claim gets gen 2, old gen fails.
        await f.admin.setFakeNowEpochMs(1_200_000)
        const again = await claimOne(f.store, Q, 'tick-2')
        expect(again.claimGen).toBe(2)
        expect(await f.store.activate(Q, run.runId, run.claimToken, run.claimGen)).toBeNull()
      })

      it('fails the run AND task terminally past the relaunch cap', async () => {
        await f.store.spawn(Q, 'job', '{}')
        let now = START_MS
        // Default cap is 5: burn exactly cap reopens, then the terminal one.
        for (let i = 0; i < 5; i++) {
          await claimOne(f.store, Q, `tick-${i}`)
          now += 200_000
          await f.admin.setFakeNowEpochMs(now)
          const swept = await f.store.sweep(Q, 10)
          expect(swept[0]?.kind).toBe('lost-launch')
          now += 400_000 // past the relaunch backoff
          await f.admin.setFakeNowEpochMs(now)
        }
        const last = await claimOne(f.store, Q, 'tick-final')
        await f.admin.setFakeNowEpochMs(now + 200_000)
        const swept = await f.store.sweep(Q, 10)
        expect(swept).toEqual([
          { kind: 'relaunch-cap-exhausted', runId: last.runId, taskId: last.taskId },
        ])
        const task = await readOne(f.raw, `SELECT state FROM tasks WHERE task_id = ?`, [
          last.taskId,
        ])
        expect(task?.state).toBe('failed')
      })

      it('classifies a died-mid-run as claim-timeout: successor on infra budget', async () => {
        await f.store.spawn(Q, 'job', '{}')
        const run = await claimActivated(f.store, Q, 'tick-1')
        // Park an event wake to prove successors carry it (§3.8.2).
        await f.raw.batch('t', [
          {
            sql: `UPDATE runs SET wake_event = 'e1', event_payload = '{"x":1}' WHERE run_id = ?`,
            args: [run.runId],
          },
        ])
        await f.admin.setFakeNowEpochMs(1_100_000)
        const swept = await f.store.sweep(Q, 10)
        expect(swept).toHaveLength(1)
        const outcome = swept[0]
        if (outcome?.kind !== 'claim-timeout') throw new Error(`got ${outcome?.kind}`)
        const [rows] = await f.raw.batch('t', [
          {
            sql: `SELECT run_id, state, attempt, wake_event, event_payload,
                         failure_reason FROM runs WHERE task_id = ? ORDER BY attempt`,
            args: [run.taskId],
          },
        ])
        expect(rows?.rows).toHaveLength(2)
        expect(rows?.rows[0]).toMatchObject({
          state: 'failed',
          failure_reason: '{"name":"$ClaimTimeout"}',
        })
        expect(rows?.rows[1]).toMatchObject({
          run_id: outcome.successorRunId,
          state: 'pending',
          attempt: 2,
          wake_event: 'e1',
          event_payload: '{"x":1}',
        })
        const task = await readOne(
          f.raw,
          `SELECT attempts, infra_retries FROM tasks WHERE task_id = ?`,
          [run.taskId],
        )
        // Infra accounting: the successor never touches the user budget.
        expect(task).toMatchObject({ attempts: 0, infra_retries: 1 })
        // Claiming the successor never touches attempts (user failures only).
        await f.admin.setFakeNowEpochMs(1_200_000)
        const successor = await claimOne(f.store, Q, 'tick-2')
        expect(successor.attempt).toBe(2)
        expect(successor.infraRetries).toBe(1)
        const after = await readOne(f.raw, `SELECT attempts FROM tasks WHERE task_id = ?`, [
          run.taskId,
        ])
        expect(after?.attempts).toBe(0)
      })

      it('quiesces terminal activated timeouts across normal and corrupt-relaunch discovery paths', async () => {
        async function observeTerminalTimeout(corruptRelaunch: boolean, nowEpochMs: number) {
          const label = corruptRelaunch ? 'corrupt-relaunch' : 'normal'
          const spawned = await f.store.spawn(Q, `terminal-timeout-${label}-aggregate`, '{}')
          const run = await claimOne(f.store, Q, `tick-terminal-timeout-${label}-aggregate`)
          const activated = await f.store.activate(Q, run.runId, run.claimToken, run.claimGen)
          await f.raw.batch(`terminalize-timeout-${label}-aggregate`, [
            {
              sql: `UPDATE tasks
                    SET state = 'failed', attempts = max_attempts,
                        failure_reason = '{"name":"External"}'
                    WHERE task_id = ?`,
              args: [spawned.taskId],
            },
            {
              sql: `UPDATE runs SET attempt = ? WHERE run_id = ?`,
              args: [run.maxAttempts, run.runId],
            },
          ])
          const corruptionDisposition = corruptRelaunch
            ? await executeStorageCorruption(f, {
                table: 'runs',
                runId: run.runId,
                column: 'relaunch_count',
                invalidRepresentation: 'fractional-real',
              })
            : null
          await f.admin.setFakeNowEpochMs(nowEpochMs)

          const swept =
            corruptionDisposition === 'injected'
              ? await attributeExpectedFailure(
                  { kind: 'behavior', mutation: 'terminal-timeout-decode-ignores-relaunch' },
                  (error) =>
                    error instanceof RangeError &&
                    error.message ===
                      `sweep.relaunch_count must be an exact SQL integer in [0, ${RELAUNCH_CAP}], got number (not-an-exact-integer)`,
                  () => f.store.sweep(Q, 10),
                )
              : await f.store.sweep(Q, 10)
          const [task, storedRun] = await f.raw.batch(
            `terminal-timeout-${label}-aggregate:assert`,
            [
              {
                sql: `SELECT state, attempts, max_attempts, failure_reason
                      FROM tasks WHERE task_id = ?`,
                args: [spawned.taskId],
              },
              {
                sql: `SELECT state, claimed_by, relaunch_count FROM runs WHERE run_id = ?`,
                args: [run.runId],
              },
            ],
            'read',
          )

          return {
            corruptionDisposition,
            maxAttempts: run.maxAttempts,
            observation: {
              activated: activated !== null,
              swept,
              task: task?.rows[0],
              run: storedRun?.rows[0],
            },
          }
        }

        const normal = await observeTerminalTimeout(false, 1_100_000)
        const corrupt = await observeTerminalTimeout(true, 1_200_000)

        expect(
          normal.observation,
          'mutation-verdict:behavior:sweep-quiesces-terminal-timeout-owner',
        ).toEqual({
          activated: true,
          swept: [],
          task: {
            state: 'failed',
            attempts: normal.maxAttempts,
            max_attempts: normal.maxAttempts,
            failure_reason: '{"name":"External"}',
          },
          run: { state: 'failed', claimed_by: null, relaunch_count: 0 },
        })

        if (corrupt.corruptionDisposition === 'structurally-rejected') {
          expect(corrupt.observation).toEqual({
            activated: true,
            swept: [],
            task: {
              state: 'failed',
              attempts: corrupt.maxAttempts,
              max_attempts: corrupt.maxAttempts,
              failure_reason: '{"name":"External"}',
            },
            run: { state: 'failed', claimed_by: null, relaunch_count: 0 },
          })
        } else {
          expect(corrupt.corruptionDisposition).toBe('injected')
          expect(
            corrupt.observation,
            'mutation-verdict:behavior:sweep-terminal-timeout-ignores-unrelated-relaunch-corruption',
          ).toEqual({
            activated: true,
            swept: [],
            task: {
              state: 'failed',
              attempts: corrupt.maxAttempts,
              max_attempts: corrupt.maxAttempts,
              failure_reason: '{"name":"External"}',
            },
            run: { state: 'failed', claimed_by: null, relaunch_count: 0.5 },
          })
        }
      })

      it('quiesces a relaunch-cap run under a terminal owner without reviving its task', async () => {
        const spawned = await f.store.spawn(Q, 'terminal-relaunch-cap-owner', '{}')
        const run = await claimOne(f.store, Q, 'tick-terminal-relaunch-cap-owner')
        await f.raw.batch('terminalize-relaunch-cap-owner', [
          {
            sql: `UPDATE tasks
                  SET state = 'failed', attempts = max_attempts,
                      failure_reason = '{"name":"External"}'
                  WHERE task_id = ?`,
            args: [spawned.taskId],
          },
          {
            sql: `UPDATE runs SET attempt = ?, relaunch_count = ? WHERE run_id = ?`,
            args: [run.maxAttempts, RELAUNCH_CAP, run.runId],
          },
        ])
        await f.admin.setFakeNowEpochMs(1_100_000)

        expect(
          await f.store.sweep(Q, 10),
          'mutation-verdict:behavior:sweep-quiesces-terminal-relaunch-cap-owner',
        ).toEqual([{ kind: 'relaunch-cap-exhausted', runId: run.runId, taskId: spawned.taskId }])
        const [task, runs] = await f.raw.batch(
          'terminal-relaunch-cap-owner:assert',
          [
            {
              sql: `SELECT state, attempts, max_attempts
                    FROM tasks WHERE task_id = ?`,
              args: [spawned.taskId],
            },
            {
              sql: `SELECT state, claimed_by FROM runs WHERE task_id = ?`,
              args: [spawned.taskId],
            },
          ],
          'read',
        )
        expect(task?.rows[0]).toMatchObject({
          state: 'failed',
          attempts: run.maxAttempts,
          max_attempts: run.maxAttempts,
        })
        expect(runs?.rows).toEqual([{ state: 'failed', claimed_by: null }])
      })

      it('rechecks a terminal relaunch-cap generation after the advisory scan', async () => {
        const spawned = await f.store.spawn(Q, 'terminal-relaunch-cap-generation-race', '{}')
        const run = await claimOne(f.store, Q, 'tick-terminal-relaunch-cap-generation-race')
        await f.raw.batch('terminalize-relaunch-cap-generation-race', [
          {
            sql: `UPDATE tasks
                  SET state = 'failed', attempts = max_attempts,
                      failure_reason = '{"name":"External"}'
                  WHERE task_id = ?`,
            args: [spawned.taskId],
          },
          {
            sql: `UPDATE runs SET attempt = ?, relaunch_count = ? WHERE run_id = ?`,
            args: [run.maxAttempts, RELAUNCH_CAP, run.runId],
          },
        ])
        await f.admin.setFakeNowEpochMs(1_100_000)

        let afterCorruption: unknown
        const interposed = interposeAfterBatch(f.raw, 'sweep:scan', async () => {
          await f.raw.batch('corrupt-generation-after-terminal-cap-scan', [
            {
              sql: `UPDATE runs SET activated_gen = -1 WHERE run_id = ?`,
              args: [run.runId],
            },
          ])
          afterCorruption = await snapshot(f, spawned.taskId)
        })

        const swept = await f.storeOver(interposed.executor).sweep(Q, 10)
        expect(interposed.fired()).toBe(true)
        expect(
          swept,
          'mutation-verdict:behavior:sweep-terminal-cap-rechecks-generation-lower-bound',
        ).toEqual([])
        expect(afterCorruption).toBeDefined()
        expect(await snapshot(f, spawned.taskId)).toEqual(afterCorruption)
      })

      it('derives the timeout successor attempt from the fenced run, not the advisory scan', async () => {
        const spawned = await f.store.spawn(Q, 'job', '{}')
        const run = await claimActivated(f.store, Q, 'tick-1')
        await f.admin.setFakeNowEpochMs(1_100_000)

        const staleScan: SqlExecutor = {
          batch: async (label, statements, mode) => {
            const results = await f.raw.batch(label, statements, mode)
            if (label !== 'sweep:scan') return results
            return results.map((result, index) =>
              index === 1
                ? {
                    ...result,
                    rows: result.rows.map((row) =>
                      row.run_id === run.runId ? { ...row, attempt: 0 } : row,
                    ),
                  }
                : result,
            )
          },
        }

        const observed = await f
          .storeOver(staleScan)
          .sweep(Q, 10)
          .then(
            (value) => ({ kind: 'resolved' as const, value }),
            (error: unknown) => ({ kind: 'rejected' as const, error }),
          )
        expect(observed.kind, 'regression:sweep-successor-attempt-from-fenced-row').toBe('resolved')
        if (observed.kind !== 'resolved') return
        expect(observed.value).toMatchObject([
          {
            kind: 'claim-timeout',
            runId: run.runId,
            taskId: spawned.taskId,
          },
        ])

        const [runs, task] = await f.raw.batch(
          't',
          [
            {
              sql: `SELECT run_id, attempt, state FROM runs
                    WHERE task_id = ? ORDER BY attempt, run_id`,
              args: [spawned.taskId],
            },
            {
              sql: `SELECT state, attempts, infra_retries FROM tasks WHERE task_id = ?`,
              args: [spawned.taskId],
            },
          ],
          'read',
        )
        expect(runs?.rows).toMatchObject([
          { run_id: run.runId, attempt: 1, state: 'failed' },
          { attempt: 2, state: 'pending' },
        ])
        expect(task?.rows[0]).toMatchObject({
          state: 'pending',
          attempts: 0,
          infra_retries: 1,
        })
      })

      async function sweepAfterAccountingCorruption(activated: boolean) {
        const classification = activated ? 'claim-timeout' : 'lost-launch'
        const spawned = await f.store.spawn(Q, `${classification}-cas-recheck`, '{}')
        const run = await claimOne(f.store, Q, `tick-${classification}-cas-recheck`)
        if (activated) {
          expect(await f.store.activate(Q, run.runId, run.claimToken, run.claimGen)).not.toBeNull()
        }
        await f.admin.setFakeNowEpochMs(1_100_000)

        let afterCorruption: unknown
        const interposed = interposeAfterBatch(f.raw, 'sweep:scan', async () => {
          await f.raw.batch('corrupt-accounting-after-sweep-scan', [
            {
              sql: activated
                ? `UPDATE tasks SET infra_retries = ? WHERE task_id = ?`
                : `UPDATE tasks SET attempts = 1 WHERE task_id = ?`,
              args: activated ? [INFRA_RETRY_CAP, run.taskId] : [run.taskId],
            },
          ])
          afterCorruption = await snapshot(f, spawned.taskId)
        })
        const swept = await f.storeOver(interposed.executor).sweep(Q, 1)
        return {
          swept,
          interposed: interposed.fired(),
          afterCorruption,
          after: await snapshot(f, spawned.taskId),
        }
      }

      it('rechecks lost-launch accounting after the advisory sweep scan', async () => {
        const observed = await sweepAfterAccountingCorruption(false)
        expect(
          observed.swept,
          'mutation-verdict:behavior:sweep-lost-launch-rechecks-accounting',
        ).toEqual([])
        expect(observed.interposed).toBe(true)
        expect(observed.afterCorruption).toBeDefined()
        expect(observed.after).toEqual(observed.afterCorruption)
      })

      it('rechecks claim-timeout accounting after the advisory sweep scan', async () => {
        const observed = await sweepAfterAccountingCorruption(true)
        expect(
          observed.swept,
          'mutation-verdict:behavior:sweep-claim-timeout-rechecks-accounting',
        ).toEqual([])
        expect(observed.interposed).toBe(true)
        expect(observed.afterCorruption).toBeDefined()
        expect(observed.after).toEqual(observed.afterCorruption)
      })

      it('rechecks a corrupt stored attempt after discovery without partially sweeping the expired claim', async () => {
        await f.store.spawn(Q, 'job', '{}')
        const run = await claimActivated(f.store, Q, 'tick-1')
        await f.admin.setFakeNowEpochMs(1_100_000)
        let injected = false
        let afterCorruption: unknown
        const interposed = interposeAfterBatch(f.raw, 'sweep:scan', async () => {
          const disposition = await executeStorageCorruption(f, {
            table: 'runs',
            runId: run.runId,
            column: 'attempt',
            invalidRepresentation: 'non-integer',
          })
          injected = disposition === 'injected'
          if (injected) afterCorruption = await snapshot(f, run.taskId)
        })
        const swept = await f.storeOver(interposed.executor).sweep(Q, 10)

        expect(interposed.fired()).toBe(true)
        if (!injected) return
        expect(afterCorruption).toBeDefined()
        expect(
          { swept, after: await snapshot(f, run.taskId) },
          'mutation-verdict:behavior:sweep-rejects-noninteger-attempt',
        ).toEqual({ swept: [], after: afterCorruption })
      })

      it('leaves an expired claim unchanged when its ordinal exceeds the protocol bound', async () => {
        const runOrdinalMaximum = PERSISTED_INTEGER_BOUNDS.runs.attempt.max
        const spawned = await f.store.spawn(Q, 'overflowed-run-ordinal', '{}')
        const run = await claimActivated(f.store, Q, 'tick-overflowed-run-ordinal')
        await f.raw.batch('corrupt-run-ordinal', [
          {
            sql: `UPDATE runs SET attempt = ? WHERE run_id = ?`,
            args: [runOrdinalMaximum + 1, run.runId],
          },
        ])
        await f.admin.setFakeNowEpochMs(1_100_000)
        const before = await snapshot(f, spawned.taskId)

        const observed = await f.store.sweep(Q, 10).then(
          (value) => ({ kind: 'resolved' as const, value }),
          (error: unknown) => ({ kind: 'rejected' as const, error }),
        )

        expect(
          await snapshot(f, spawned.taskId),
          'regression:sweep-rejects-attempt-overflow-atomically',
        ).toEqual(before)
        if (observed.kind === 'resolved') expect(observed.value).toEqual([])
      })

      it('accepts the maximum ordinal at the terminal infra-cap branch', async () => {
        const runOrdinalMaximum = PERSISTED_INTEGER_BOUNDS.runs.attempt.max
        const maxUserAttempts = runOrdinalMaximum - INFRA_RETRY_CAP
        await f.store.spawn(Q, 'max-run-ordinal', '{}', { maxAttempts: maxUserAttempts })
        const run = await claimActivated(f.store, Q, 'tick-max-run-ordinal')
        await f.raw.batch('seed-max-run-ordinal', [
          {
            sql: `UPDATE tasks
                  SET attempts = ?, max_attempts = ?, infra_retries = ?
                  WHERE task_id = ?`,
            args: [maxUserAttempts - 1, maxUserAttempts, INFRA_RETRY_CAP, run.taskId],
          },
          {
            sql: `UPDATE runs SET attempt = ? WHERE run_id = ?`,
            args: [runOrdinalMaximum, run.runId],
          },
        ])
        await f.admin.setFakeNowEpochMs(1_100_000)

        expect(
          await f.store.sweep(Q, 10),
          'sweep accepts the canonical run-ordinal maximum',
        ).toEqual([{ kind: 'infra-cap-exhausted', runId: run.runId, taskId: run.taskId }])
      })

      it('fails the task terminally at the infra-retry cap, no successor', async () => {
        await f.store.spawn(Q, 'job', '{}')
        const run = await claimActivated(f.store, Q, 'tick-1')
        await f.raw.batch('t', infraRetrySeed(run.taskId, run.runId, INFRA_RETRY_CAP))
        await f.admin.setFakeNowEpochMs(1_100_000)
        const swept = await f.store.sweep(Q, 10)
        expect(swept).toEqual([
          { kind: 'infra-cap-exhausted', runId: run.runId, taskId: run.taskId },
        ])
        const counted = await readOne(
          f.raw,
          `SELECT COUNT(*) AS n FROM runs WHERE task_id = ? AND state = 'pending'`,
          [run.taskId],
        )
        expect(Number(counted?.n)).toBe(0)
        const task = await readOne(f.raw, `SELECT state FROM tasks WHERE task_id = ?`, [run.taskId])
        expect(task?.state).toBe('failed')
      })

      it('a swept zombie learns lease-lost on its next heartbeat', async () => {
        await f.store.spawn(Q, 'job', '{}')
        const run = await claimActivated(f.store, Q, 'tick-1')
        await f.admin.setFakeNowEpochMs(1_100_000)
        await f.store.sweep(Q, 10)
        expect(await f.store.heartbeat(Q, run.runId, run.claimToken, 60)).toEqual({
          held: false,
          remainingMs: 0,
          reason: 'lease-lost',
        })
      })
    })

    describe('cancellation', () => {
      it('enforces max_delay: never-started tasks cancel at the deadline', async () => {
        const spawned = await f.store.spawn(Q, 'slow-start', '{}', {
          cancellation: { maxDelaySeconds: 30 },
        })
        expect(await f.store.sweep(Q, 10)).toEqual([]) // not yet due
        await f.admin.setFakeNowEpochMs(1_031_000)
        const swept = await f.store.sweep(Q, 10)
        expect(swept).toEqual([{ kind: 'cancelled', taskId: spawned.taskId, runId: spawned.runId }])
        const task = await readOne(f.raw, `SELECT state FROM tasks WHERE task_id = ?`, [
          spawned.taskId,
        ])
        expect(task?.state).toBe('cancelled')
        expect(await f.store.claim(Q, 't', { leaseSeconds: 60, limit: 10 })).toHaveLength(0)
      })

      it('enforces max_duration from first activation, even while running', async () => {
        await f.store.spawn(Q, 'runaway', '{}', {
          cancellation: { maxDurationSeconds: 100 },
        })
        const run = await claimActivated(f.store, Q, 'tick-1', 600)
        await f.admin.setFakeNowEpochMs(1_101_000) // 101s after first start
        const swept = await f.store.sweep(Q, 10)
        expect(swept.map((s) => s.kind)).toEqual(['cancelled'])
        // The cancelled worker's writes are fenced out from here on.
        expect((await f.store.heartbeat(Q, run.runId, run.claimToken, 60)).held).toBe(false)
      })

      it('refuses both suspension paths after the task cancellation deadline', async () => {
        const spawned = await f.store.spawn(Q, 'deadline', '{}', {
          cancellation: { maxDelaySeconds: 10 },
        })
        const run = await claimActivated(f.store, Q, 'w1', 600)
        await f.raw.batch('t', [
          {
            sql: `UPDATE tasks SET cancel_at_ms = ? WHERE task_id = ?`,
            args: [1_000_001, spawned.taskId],
          },
        ])
        await f.admin.setFakeNowEpochMs(1_005_000)

        await expect(
          f.store.reschedule(Q, run.runId, run.claimToken, { inSeconds: 1 }),
        ).rejects.toThrow(LeaseLostError)
        await expect(
          f.store.suspendRun(
            Q,
            run.runId,
            run.claimToken,
            { inSeconds: 1 },
            { key: '$sleep', stateJson: '{}' },
          ),
        ).rejects.toThrow(LeaseLostError)

        const after = await readOne(f.raw, `SELECT state FROM runs WHERE run_id = ?`, [run.runId])
        expect(after?.state).toBe('running')
      })

      it('cancelTask cancels explicitly regardless of deadlines', async () => {
        const spawned = await f.store.spawn(Q, 'job', '{}')
        expect(await f.store.cancelTask(Q, spawned.taskId)).toBe(true)
        expect(await f.store.cancelTask(Q, spawned.taskId)).toBe(false) // already terminal
        expect(await f.store.claim(Q, 't', { leaseSeconds: 60, limit: 10 })).toHaveLength(0)
      })
    })

    describe('rolling-deploy launch deferral', () => {
      it('a deferred launch keeps the task start deadline armed', async () => {
        const spawned = await f.store.spawn(Q, 'unregistered', '{}', {
          cancellation: { maxDelaySeconds: 30 },
        })
        const run = await claimOne(f.store, Q, 'old-build')
        await f.store.deferLaunch(Q, run.runId, run.claimToken, run.claimGen, 15)
        await f.admin.setFakeNowEpochMs(START_MS + 31_000)
        expect(await f.store.sweep(Q, 10)).toEqual([
          { kind: 'cancelled', taskId: spawned.taskId, runId: spawned.runId },
        ])
      })

      // fenceTwin('DeferLaunch') — a deferral is fenced on the claim receipt and
      // an eligible task: after an activation, under a stale generation, or past
      // a due deadline it parks nothing.
      it('a launch deferral refuses an activated claim, a stale generation, and a due deadline', async () => {
        await f.store.spawn(Q, 'activated', '{}')
        const activated = await claimActivated(f.store, Q, 'build-a')
        await expect(
          f.store.deferLaunch(Q, activated.runId, activated.claimToken, activated.claimGen, 15),
        ).rejects.toThrow(LeaseLostError)

        await f.store.spawn(Q, 'stale', '{}')
        const stale = await claimOne(f.store, Q, 'build-b')
        await expect(
          f.store.deferLaunch(Q, stale.runId, stale.claimToken, stale.claimGen + 1, 15),
        ).rejects.toThrow(LeaseLostError)

        const due = await f.store.spawn(Q, 'due', '{}', { cancellation: { maxDelaySeconds: 10 } })
        const dueRun = await claimOne(f.store, Q, 'build-c')
        await f.raw.batch('t', [
          {
            sql: `UPDATE tasks SET cancel_at_ms = ? WHERE task_id = ?`,
            args: [START_MS, due.taskId],
          },
        ])
        await expect(
          f.store.deferLaunch(Q, dueRun.runId, dueRun.claimToken, dueRun.claimGen, 15),
        ).rejects.toThrow(LeaseLostError)

        const runs = await f.raw.batch(
          'defer-launch-refusals',
          [
            {
              sql: `SELECT run_id, state, activated_gen FROM runs WHERE run_id IN (?, ?, ?) ORDER BY run_id`,
              args: [activated.runId, stale.runId, dueRun.runId],
            },
          ],
          'read',
        )
        expect(runs[0]?.rows.map((row) => row.state)).toEqual(['running', 'running', 'running'])
      })

      it('a launch deferral refuses a corrupt claim and writes nothing', async () => {
        const siblingTask = await f.store.spawn(Q, 'sibling', '{}')
        const sibling = await claimOne(f.store, Q, 'build-sibling')
        await f.raw.batch('defer-launch-second-live-run', [
          {
            sql: `INSERT INTO runs (run_id, queue, task_id, attempt, state, available_at_ms, created_at_ms)
                  VALUES ('second-live-run', ?, ?, 2, 'pending', ?, ?)`,
            args: [Q, siblingTask.taskId, START_MS, START_MS],
          },
        ])
        const driftedTask = await f.store.spawn(Q, 'drifted', '{}')
        const drifted = await claimOne(f.store, Q, 'build-drifted')
        await f.raw.batch('defer-launch-accounting-drift', [
          { sql: `UPDATE tasks SET attempts = 3 WHERE task_id = ?`, args: [driftedTask.taskId] },
        ])
        const relaunchTask = await f.store.spawn(Q, 'relaunch-out-of-range', '{}')
        const relaunch = await claimOne(f.store, Q, 'build-relaunch')
        const leaseTask = await f.store.spawn(Q, 'lease-out-of-range', '{}')
        const lease = await claimOne(f.store, Q, 'build-lease')
        const headersTask = await f.store.spawn(Q, 'headers-inadmissible', '{}')
        const headers = await claimOne(f.store, Q, 'build-headers')
        await f.raw.batch('defer-launch-counter-corruption', [
          { sql: `UPDATE runs SET relaunch_count = -1 WHERE run_id = ?`, args: [relaunch.runId] },
          { sql: `UPDATE runs SET lease_ms = 0 WHERE run_id = ?`, args: [lease.runId] },
          { sql: `UPDATE tasks SET headers = '[]' WHERE task_id = ?`, args: [headersTask.taskId] },
        ])
        const corruptTasks = [siblingTask, driftedTask, relaunchTask, leaseTask, headersTask]
        const before = []
        for (const task of corruptTasks) before.push(await snapshot(f, task.taskId))
        const refusals = []
        for (const run of [sibling, drifted, relaunch, lease, headers]) {
          refusals.push(
            await refusalName(f.store.deferLaunch(Q, run.runId, run.claimToken, run.claimGen, 15)),
          )
        }
        const after = []
        for (const task of corruptTasks) after.push(await snapshot(f, task.taskId))
        expect(
          { refusals, unchanged: after },
          'mutation-verdict:behavior:defer-launch-requires-claim-receipt-admission',
        ).toEqual({
          refusals: Array(5).fill('LeaseLostError'),
          unchanged: before,
        })
      })

      it('a deferred launch starts no duration clock', async () => {
        const spawned = await f.store.spawn(Q, 'unregistered', '{}', {
          cancellation: { maxDurationSeconds: 100 },
        })
        const deferred = await claimOne(f.store, Q, 'old-build')
        await f.store.deferLaunch(Q, deferred.runId, deferred.claimToken, deferred.claimGen, 15)
        await f.admin.setFakeNowEpochMs(START_MS + 50_000)
        await claimActivated(f.store, Q, 'new-build')
        const task = await readOne(
          f.raw,
          `SELECT first_started_at_ms, cancel_at_ms FROM tasks WHERE task_id = ?`,
          [spawned.taskId],
        )
        expect({
          firstStartedAtMs: Number(task?.first_started_at_ms),
          cancelAtMs: Number(task?.cancel_at_ms),
        }).toEqual({ firstStartedAtMs: START_MS + 50_000, cancelAtMs: START_MS + 150_000 })
      })
    })

    describe('claimedTaskName (the pre-activation name read)', () => {
      it('answers the claimed task name only for this unactivated claim', async () => {
        await f.store.spawn(Q, 'named-job', '{}')
        const run = await claimOne(f.store, Q, 'w-name')
        const read = (queue: string, token: string, generation: number) =>
          f.store.claimedTaskName(queue, run.runId, token, generation)
        const unactivated = {
          claim: await read(Q, run.claimToken, run.claimGen),
          otherQueue: await read('other-queue', run.claimToken, run.claimGen),
          otherToken: await read(Q, 'not-this-token', run.claimGen),
          otherGeneration: await read(Q, run.claimToken, run.claimGen + 1),
        }
        await f.store.activate(Q, run.runId, run.claimToken, run.claimGen)
        const activated = await read(Q, run.claimToken, run.claimGen)
        expect(
          { ...unactivated, activated },
          'mutation-verdict:behavior:claimed-task-name-requires-queue',
        ).toEqual({
          claim: 'named-job',
          otherQueue: null,
          otherToken: null,
          otherGeneration: null,
          activated: null,
        })
      })
    })

    describe('cancellation discovery', () => {
      // One run whose task was cancelled mid-pass, and one whose lease the sweep took.
      const cancelledAndSweptRuns = async (tag: string) => {
        const cancelled = await f.store.spawn(Q, `cancel-${tag}`, '{}')
        const cancelledRun = await claimActivated(f.store, Q, `w-cancel-${tag}`)
        await f.store.spawn(Q, `sweep-${tag}`, '{}')
        const sweptRun = await claimActivated(f.store, Q, `w-sweep-${tag}`)
        expect(await f.store.cancelTask(Q, cancelled.taskId)).toBe(true)
        expect(await f.store.expireLeaseNow(Q, sweptRun.runId, sweptRun.claimToken)).toBe(true)
        expect((await f.store.sweep(Q, 10)).map((outcome) => outcome.kind)).toEqual([
          'claim-timeout',
        ])
        return { cancelledRun, sweptRun }
      }

      it('a write on a run cancelled mid-pass raises RunCancelledError, while a swept lease raises LeaseLostError', async () => {
        const { cancelledRun, sweptRun } = await cancelledAndSweptRuns('write')

        const writes = (run: ClaimedRun) => [
          () => f.store.complete(Q, run.runId, run.claimToken, '{}'),
          () => f.store.fail(Q, run.runId, run.claimToken, '{"name":"Late"}', null),
          () => f.store.reschedule(Q, run.runId, run.claimToken, { inSeconds: 1 }),
          () =>
            f.store.suspendRun(
              Q,
              run.runId,
              run.claimToken,
              { inSeconds: 1 },
              { key: '$sleep', stateJson: '{}' },
            ),
          () => checkpointOwned(f.store, Q, run, 'late', '{}', 60),
          () => awaitOwned(f.store, Q, run, 'late', 'never', 30),
          () => f.store.deferLaunch(Q, run.runId, run.claimToken, run.claimGen, 15),
        ]
        const refusals = async (run: ClaimedRun) => {
          const names: string[] = []
          for (const write of writes(run)) {
            names.push(await refusalName(write()))
          }
          return names
        }
        expect({
          cancelled: await refusals(cancelledRun),
          swept: await refusals(sweptRun),
        }).toEqual({
          cancelled: Array(7).fill('RunCancelledError'),
          swept: Array(7).fill('LeaseLostError'),
        })
      })

      it('a heartbeat on a cancelled task reports the cancellation, while a swept lease reports a lost lease', async () => {
        const { cancelledRun, sweptRun } = await cancelledAndSweptRuns('beat')
        expect(
          {
            cancelled: await f.store.heartbeat(Q, cancelledRun.runId, cancelledRun.claimToken, 60),
            swept: await f.store.heartbeat(Q, sweptRun.runId, sweptRun.claimToken, 60),
          },
          'mutation-verdict:behavior:heartbeat-names-cancellation',
        ).toEqual({
          cancelled: { held: false, remainingMs: 0, reason: 'cancelled' },
          swept: { held: false, remainingMs: 0, reason: 'lease-lost' },
        })
      })
    })

    describe('retryTask (Absurd retry_task)', () => {
      // A task that failed terminally after `attempts` activated attempts, each
      // but the last retried at once.
      const failedTask = async (name: string, maxAttempts = 1, attempts = maxAttempts) => {
        const spawned = await f.store.spawn(Q, name, '{}', { maxAttempts })
        let firstRunId: string | undefined
        for (let attempt = 1; attempt <= attempts; attempt++) {
          const run = await claimActivated(f.store, Q, `w-${name}-${attempt}`)
          firstRunId ??= run.runId
          await f.store.fail(
            Q,
            run.runId,
            run.claimToken,
            '{"name":"Boom"}',
            attempt < attempts ? { delaySeconds: 0 } : null,
          )
        }
        if (firstRunId === undefined) throw new Error(`task ${spawned.taskId} was never claimed`)
        return { taskId: spawned.taskId, firstRunId }
      }
      // retryTask refuses the task and writes nothing, under the named verdict marker.
      const expectRefused = async (taskId: string, marker: string) => {
        const before = await snapshot(f, taskId)
        const refused = await f.store.retryTask(Q, taskId)
        expect({ refused, unchanged: await snapshot(f, taskId) }, marker).toEqual({
          refused: null,
          unchanged: before,
        })
      }
      // A task swept to a cap, then revived: what retryTask returned, the task's
      // counters, and the engine invariants.
      const reviveAfterCap = async (
        name: string,
        activate: boolean,
        seed: (taskId: string, runId: string) => { sql: string; args: (string | number)[] }[],
        sweepKind: string,
      ) => {
        const spawned = await f.store.spawn(Q, name, '{}')
        const run = activate
          ? await claimActivated(f.store, Q, `w-${name}`)
          : await claimOne(f.store, Q, `w-${name}`)
        await f.raw.batch(`seed-${name}`, seed(spawned.taskId, run.runId))
        await f.admin.setFakeNowEpochMs(START_MS + 200_000)
        expect((await f.store.sweep(Q, 10)).map((outcome) => outcome.kind)).toEqual([sweepKind])
        const revived = await f.store.retryTask(Q, spawned.taskId)
        const task = await readOne(
          f.raw,
          `SELECT state, attempts, infra_retries, max_attempts FROM tasks WHERE task_id = ?`,
          [spawned.taskId],
        )
        return {
          revived,
          task: {
            state: task?.state,
            attempts: Number(task?.attempts),
            infraRetries: Number(task?.infra_retries),
            maxAttempts: Number(task?.max_attempts),
          },
          violations: await engineInvariantViolations(f.raw),
        }
      }

      it('revives a task that failed on its budget with a claimable run at the next ordinal', async () => {
        const spawned = await failedTask('job')
        const revived = await f.store.retryTask(Q, spawned.taskId)
        const task = await readOne(
          f.raw,
          `SELECT state, attempts, max_attempts, failure_reason, last_attempt_run
           FROM tasks WHERE task_id = ?`,
          [spawned.taskId],
        )
        const claimed = await claimOne(f.store, Q, 'w2')
        expect({
          revived,
          task: {
            state: task?.state,
            attempts: Number(task?.attempts),
            maxAttempts: Number(task?.max_attempts),
            failureReason: task?.failure_reason,
            lastAttemptRun: task?.last_attempt_run,
          },
          claimed: { runId: claimed.runId, attempt: claimed.attempt },
          violations: await engineInvariantViolations(f.raw),
        }).toEqual({
          revived: { runId: claimed.runId, attempt: 2 },
          task: {
            state: 'pending',
            attempts: 1,
            maxAttempts: 2,
            failureReason: null,
            lastAttemptRun: claimed.runId,
          },
          claimed: { runId: claimed.runId, attempt: 2 },
          violations: [],
        })
      })

      it('charges a relaunch-capped run no counter recorded and keeps the accounting invariants', async () => {
        expect(
          await reviveAfterCap(
            'relaunch-capped',
            false,
            (_taskId, runId) => [
              {
                sql: `UPDATE runs SET relaunch_count = ? WHERE run_id = ?`,
                args: [RELAUNCH_CAP, runId],
              },
            ],
            'relaunch-cap-exhausted',
          ),
          'mutation-verdict:behavior:retry-task-charges-unaccounted-top-run',
        ).toEqual({
          revived: { runId: expect.any(String), attempt: 2 },
          task: { state: 'pending', attempts: 1, infraRetries: 0, maxAttempts: 6 },
          violations: [],
        })
      })

      it('charges net of infrastructure retries when a task failed at the infrastructure cap', async () => {
        expect(
          await reviveAfterCap(
            'infra-capped',
            true,
            (taskId, runId) => infraRetrySeed(taskId, runId, INFRA_RETRY_CAP),
            'infra-cap-exhausted',
          ),
          'mutation-verdict:behavior:retry-task-charges-net-of-infra-retries',
        ).toEqual({
          revived: { runId: expect.any(String), attempt: INFRA_RETRY_CAP + 2 },
          task: { state: 'pending', attempts: 1, infraRetries: INFRA_RETRY_CAP, maxAttempts: 6 },
          violations: [],
        })
      })

      // fenceTwin('RetryTask'): a revival is fenced on a failed task: a replay,
      // a completed task, a cancelled task, and a live task all refuse and write
      // nothing.
      it('refuses a replay, a completed, a cancelled, or a live task and writes nothing', async () => {
        const failed = await failedTask('failed')
        const completed = await f.store.spawn(Q, 'completed', '{}')
        const completedRun = await claimActivated(f.store, Q, 'w-completed')
        // The completed task's own run, not the revival run due at the same instant.
        expect(completedRun.taskId, 'the completed task finishes its own run').toBe(
          completed.taskId,
        )
        await f.store.complete(Q, completedRun.runId, completedRun.claimToken, '{}')
        // Revive only now, so the replay below meets a task holding its live revival run.
        expect(await f.store.retryTask(Q, failed.taskId)).not.toBeNull()
        expect(
          (await snapshot(f, failed.taskId)).runs?.filter((run) => run.state === 'pending'),
          'the revived task holds its live revival run',
        ).toHaveLength(1)
        const cancelled = await f.store.spawn(Q, 'cancelled', '{}')
        expect(await f.store.cancelTask(Q, cancelled.taskId)).toBe(true)
        const live = await f.store.spawn(Q, 'live', '{}')
        const tasks = [failed, completed, cancelled, live]
        const before = await Promise.all(tasks.map(({ taskId }) => snapshot(f, taskId)))
        const refusals = await Promise.all(tasks.map(({ taskId }) => f.store.retryTask(Q, taskId)))
        const after = await Promise.all(tasks.map(({ taskId }) => snapshot(f, taskId)))
        expect(
          { refusals, unchanged: after },
          'mutation-verdict:behavior:retry-task-requires-failed-task',
        ).toEqual({
          refusals: [null, null, null, null],
          unchanged: before,
        })
      })

      it('refuses a failed task whose recorded outcome is corrupt and writes nothing', async () => {
        const corrupt = await failedTask('corrupt')
        await f.raw.batch('corrupt-failed-outcome', [
          {
            sql: `UPDATE tasks SET completed_payload = '{"forged":true}' WHERE task_id = ?`,
            args: [corrupt.taskId],
          },
        ])
        await expectRefused(
          corrupt.taskId,
          'mutation-verdict:behavior:retry-task-requires-well-formed-failure',
        )
      })

      it('refuses a revival that would push its budget past the stored maximum', async () => {
        const spawned = await failedTask('at-max-budget', MAX_COUNT, 1)
        await expectRefused(
          spawned.taskId,
          'mutation-verdict:behavior:retry-task-requires-incrementable-budget',
        )
        expect(await engineInvariantViolations(f.raw)).toEqual([])
      })

      it('refuses to revive over a counter out of range or a charge past the budget', async () => {
        // Each corruption passes every other revival guard, so each names one.
        const negativeAttempts = await failedTask('negative-attempts')
        await f.raw.batch('corrupt-negative-attempts', [
          {
            sql: `UPDATE tasks SET attempts = -1, infra_retries = 2 WHERE task_id = ?`,
            args: [negativeAttempts.taskId],
          },
        ])
        const infraPastCap = await failedTask('infra-past-cap')
        await f.raw.batch(
          'corrupt-infra-past-cap',
          infraRetrySeed(infraPastCap.taskId, infraPastCap.firstRunId, INFRA_RETRY_CAP + 1),
        )
        const chargePastBudget = await failedTask('charge-past-budget')
        await f.raw.batch('corrupt-charge-past-budget', [
          {
            sql: `UPDATE runs SET attempt = 2 WHERE run_id = ?`,
            args: [chargePastBudget.firstRunId],
          },
        ])
        // A lower run at ordinal 0 is storable on every backend, out of range, and
        // below the top ordinal, so only the run-ordinal guard refuses it.
        const zeroSibling = await failedTask('zero-sibling', 2)
        await f.raw.batch('corrupt-zero-sibling', [
          { sql: `UPDATE runs SET attempt = 0 WHERE run_id = ?`, args: [zeroSibling.firstRunId] },
        ])
        const invalidSibling = await failedTask('invalid-sibling', 2)
        const disposition = await executeStorageCorruption(f, {
          table: 'runs',
          runId: invalidSibling.firstRunId,
          column: 'attempt',
          invalidRepresentation: 'fractional-real',
        })
        expect(['injected', 'structurally-rejected']).toContain(disposition)
        const inRange = 'mutation-verdict:behavior:retry-task-requires-counters-in-range'
        const corruptions = [
          { task: negativeAttempts, marker: inRange },
          { task: infraPastCap, marker: inRange },
          { task: zeroSibling, marker: inRange },
          {
            task: chargePastBudget,
            marker: 'mutation-verdict:behavior:retry-task-requires-charge-within-budget',
          },
          ...(disposition === 'injected' ? [{ task: invalidSibling, marker: inRange }] : []),
        ]
        for (const { task, marker } of corruptions) await expectRefused(task.taskId, marker)
      })

      it('refuses to revive a failed task whose stored counters disagree with its runs', async () => {
        const spawned = await failedTask('drifted-counters')
        await f.raw.batch('corrupt-failed-infra-retries', [
          { sql: `UPDATE tasks SET infra_retries = 3 WHERE task_id = ?`, args: [spawned.taskId] },
        ])
        await expectRefused(
          spawned.taskId,
          'mutation-verdict:behavior:retry-task-requires-accounting-band',
        )
      })
    })

    describe('expireLeaseNow (the advisory write)', () => {
      it('accelerates sweep pickup with a valid token', async () => {
        await f.store.spawn(Q, 'job', '{}')
        const run = await claimActivated(f.store, Q, 'tick-1', 600)
        expect(await f.store.sweep(Q, 10)).toEqual([]) // lease still healthy
        expect(await f.store.expireLeaseNow(Q, run.runId, run.claimToken)).toBe(true)
        const swept = await f.store.sweep(Q, 10)
        expect(swept.map((s) => s.kind)).toEqual(['claim-timeout'])
      })
    })

    describe('transitions: complete / fail / reschedule', () => {
      async function activatedRun(token = 'w1') {
        await f.store.spawn(Q, 'job', '{"p":1}')
        return claimActivated(f.store, Q, token)
      }

      it('complete finishes run and task and exposes the result', async () => {
        const run = await activatedRun()
        await f.store.complete(Q, run.runId, run.claimToken, '{"out":42}')
        const result = await f.store.getTaskResult(Q, run.taskId)
        expect(result).toMatchObject({ state: 'completed', completedPayloadJson: '{"out":42}' })
        expect(await engineInvariantViolations(f.raw)).toEqual([])
      })

      it('getTaskResult refuses a task row whose outcome contradicts its state', async () => {
        const completed = await activatedRun('w-result-completed')
        await f.store.complete(Q, completed.runId, completed.claimToken, '{"out":1}')
        const failed = await activatedRun('w-result-failed')
        await f.store.fail(Q, failed.runId, failed.claimToken, '{"name":"Boom"}', null)
        const cancelled = await f.store.spawn(Q, 'job', '{}')
        expect(await f.store.cancelTask(Q, cancelled.taskId)).toBe(true)
        const live = await f.store.spawn(Q, 'job', '{}')
        const liveReason = await f.store.spawn(Q, 'job', '{}')
        const shapes = [
          [
            'completed without payload',
            completed.taskId,
            'completed_payload = NULL',
            /is completed but has no completed payload/,
          ],
          [
            'failed without reason',
            failed.taskId,
            'failure_reason = NULL',
            /is failed but has no failure reason/,
          ],
          [
            'cancelled without reason',
            cancelled.taskId,
            'failure_reason = NULL',
            /is cancelled but has no failure reason/,
          ],
          [
            'live with a payload',
            live.taskId,
            `completed_payload = '{"forged":true}'`,
            /is pending but carries a completed payload/,
          ],
          [
            'live with a reason',
            liveReason.taskId,
            `failure_reason = '{"name":"Forged"}'`,
            /is pending but carries a failure reason/,
          ],
        ] as const
        await f.raw.batch(
          'corrupt-task-outcomes',
          shapes.map(([, taskId, assignment]) => ({
            sql: `UPDATE tasks SET ${assignment} WHERE task_id = ?`,
            args: [taskId],
          })),
        )
        for (const [shape, taskId, , refusal] of shapes) {
          const outcome = await f.store.getTaskResult(Q, taskId).then(
            () => 'resolved',
            (error: unknown) =>
              error instanceof RangeError && refusal.test(error.message)
                ? 'refused'
                : `threw ${String(error)}`,
          )
          expect(outcome, `${shape} must be refused`).toBe('refused')
        }
      })

      it('getTaskResult reports every outcome the engine writes', async () => {
        const relaunchCapped = await f.store.spawn(Q, 'job', '{}')
        const lostLaunch = await claimOne(f.store, Q, 'w-result-relaunch-cap')
        const infraCapped = await activatedRun('w-result-infra-cap')
        await f.raw.batch('seed-result-caps', [
          {
            sql: `UPDATE runs SET relaunch_count = ? WHERE run_id = ?`,
            args: [RELAUNCH_CAP, lostLaunch.runId],
          },
          ...infraRetrySeed(infraCapped.taskId, infraCapped.runId, INFRA_RETRY_CAP),
        ])
        await f.admin.setFakeNowEpochMs(1_100_000)
        expect((await f.store.sweep(Q, 10)).map((outcome) => outcome.kind).sort()).toEqual([
          'infra-cap-exhausted',
          'relaunch-cap-exhausted',
        ])

        const completed = await activatedRun('w-result-ok')
        await f.store.complete(Q, completed.runId, completed.claimToken, '{"out":1}')
        const exhausted = await activatedRun('w-result-exhausted')
        await f.store.fail(Q, exhausted.runId, exhausted.claimToken, '{"name":"Final"}', null)
        const retried = await activatedRun('w-result-retried')
        await f.store.fail(Q, retried.runId, retried.claimToken, '{"name":"Retry"}', {
          delaySeconds: 30,
        })
        const cancelled = await f.store.spawn(Q, 'job', '{}')
        expect(await f.store.cancelTask(Q, cancelled.taskId)).toBe(true)

        const expected = [
          [
            'completed',
            completed.taskId,
            { state: 'completed', completedPayloadJson: '{"out":1}' },
          ],
          [
            'user-exhausted',
            exhausted.taskId,
            { state: 'failed', failureReasonJson: '{"name":"Final"}' },
          ],
          ['retried live', retried.taskId, { state: 'sleeping' }],
          [
            'cancelled',
            cancelled.taskId,
            { state: 'cancelled', failureReasonJson: REASON_CANCELLED },
          ],
          [
            'relaunch-capped',
            relaunchCapped.taskId,
            { state: 'failed', failureReasonJson: REASON_RELAUNCH_CAP },
          ],
          [
            'infra-capped',
            infraCapped.taskId,
            { state: 'failed', failureReasonJson: REASON_INFRA_CAP },
          ],
        ] as const
        const reported = await attributeExpectedFailure(
          { kind: 'behavior', mutation: 'task-result-accepts-engine-outcomes' },
          /getTaskResult refused a legitimate/,
          async () => {
            const results: unknown[] = []
            for (const [shape, taskId] of expected) {
              results.push(
                await f.store.getTaskResult(Q, taskId).catch((error: unknown) => {
                  throw new Error(
                    `getTaskResult refused a legitimate ${shape} row: ${String(error)}`,
                  )
                }),
              )
            }
            return results
          },
        )
        expect(reported).toEqual(expected.map(([, , result]) => result))
        expect(await engineInvariantViolations(f.raw)).toEqual([])
      })

      // fenceTwin('CompleteRun') — the swept zombie's complete is refused
      // with a before/after snapshot proving zero state change.
      it('a zombie complete after the sweep throws LeaseLostError and changes nothing', async () => {
        const run = await activatedRun()
        await f.admin.setFakeNowEpochMs(1_100_000)
        const swept = await f.store.sweep(Q, 10)
        expect(swept[0]?.kind).toBe('claim-timeout')
        const before = await snapshot(f, run.taskId)
        await expect(f.store.complete(Q, run.runId, run.claimToken, '{}')).rejects.toThrow(
          LeaseLostError,
        )
        expect(await snapshot(f, run.taskId)).toEqual(before)
      })

      it('fail with retry inserts the successor and is the ONLY mover of attempts', async () => {
        const run = await activatedRun()
        await f.store.fail(Q, run.runId, run.claimToken, '{"name":"Boom"}', { delaySeconds: 30 })
        const [rows] = await f.raw.batch('t', [
          {
            sql: `SELECT state, attempt, available_at_ms FROM runs
                  WHERE task_id = ? ORDER BY attempt`,
            args: [run.taskId],
          },
        ])
        expect(rows?.rows[0]).toMatchObject({ state: 'failed', attempt: 1 })
        expect(rows?.rows[1]).toMatchObject({ state: 'sleeping', attempt: 2 })
        const task = await readOne(f.raw, `SELECT attempts, state FROM tasks WHERE task_id = ?`, [
          run.taskId,
        ])
        expect(task).toMatchObject({ attempts: 1, state: 'sleeping' })
        expect(await engineInvariantViolations(f.raw)).toEqual([])
      })

      // Generated from the SQL corpus: one case for each label that inserts a run, over every
      // statement of its that does (successor-carry.ts). A new batch that inserts a run
      // fails here until a scenario reaches it, and then its run must carry.
      // A label whose run insert the corpus stopped recognising would lose its case below
      // and fail nothing, so the labels the scenarios drive are held to the corpus as well.
      it('gives a generated successor-carry case to every label a scenario drives', () => {
        expect(labelsThatInsertARun(dialect).sort()).toEqual(labelsWithACarryScenario().sort())
      })

      for (const label of labelsThatInsertARun(dialect)) {
        it(`${label}: every run it inserts carries what its parent carried`, async () => {
          const report = await witnessRunInserts(f, dialect, label, START_MS)
          await attributeExpectedFailure(
            { kind: 'behavior', mutation: 'successor-carries-every-column' },
            /successor dropped an inherited column/,
            async () => {
              if (report.dropped.length > 0) {
                throw new Error(
                  `successor dropped an inherited column: ${report.dropped.join('; ')}`,
                )
              }
            },
          )
          // After the marked assertion: a run insert nothing reached leaves it nothing to judge.
          expect({ unreached: report.unreached, misplaced: report.misplaced }).toEqual({
            unreached: [],
            misplaced: [],
          })
          expect(await engineInvariantViolations(f.raw)).toEqual([])
        })
      }

      it('leaves a claimed run unchanged when infrastructure retries exceed the protocol cap', async () => {
        const run = await activatedRun('w-over-infra-cap')
        await f.raw.batch(
          'corrupt-infra-retry-cap',
          infraRetrySeed(run.taskId, run.runId, INFRA_RETRY_CAP + 1),
        )
        const before = await snapshot(f, run.taskId)

        const observed = await f.store
          .fail(Q, run.runId, run.claimToken, '{"name":"CorruptAccounting"}', {
            delaySeconds: 0,
          })
          .then(
            () => ({ kind: 'resolved' as const }),
            (error: unknown) => ({ kind: 'rejected' as const, error }),
          )

        expect(
          await snapshot(f, run.taskId),
          'regression:fail-rejects-infra-cap-overflow-atomically',
        ).toEqual(before)
        expect(observed.kind).toBe('rejected')
      })

      it('quiesces a claimed run under a terminal final-attempt owner', async () => {
        const run = await activatedRun('w-terminal-owner')
        await f.raw.batch('terminalize-fail-owner', [
          {
            sql: `UPDATE tasks
                  SET state = 'failed', attempts = max_attempts,
                      failure_reason = '{"name":"External"}'
                  WHERE task_id = ?`,
            args: [run.taskId],
          },
          {
            sql: `UPDATE runs SET attempt = ? WHERE run_id = ?`,
            args: [run.maxAttempts, run.runId],
          },
        ])

        const observed = await f.store
          .fail(Q, run.runId, run.claimToken, '{"name":"WorkerExit"}', {
            delaySeconds: 0,
          })
          .then(
            () => ({ kind: 'resolved' as const }),
            (error: unknown) => ({ kind: 'rejected' as const, error }),
          )
        expect(observed.kind, 'mutation-verdict:behavior:fail-quiesces-terminal-owner').toBe(
          'resolved',
        )

        const [task, runs] = await f.raw.batch(
          'terminal-fail-owner:assert',
          [
            {
              sql: `SELECT state, attempts, max_attempts, failure_reason
                    FROM tasks WHERE task_id = ?`,
              args: [run.taskId],
            },
            {
              sql: `SELECT state, claimed_by, failure_reason
                    FROM runs WHERE task_id = ? ORDER BY attempt`,
              args: [run.taskId],
            },
          ],
          'read',
        )
        expect(task?.rows[0]).toMatchObject({
          state: 'failed',
          attempts: run.maxAttempts,
          max_attempts: run.maxAttempts,
          failure_reason: '{"name":"External"}',
        })
        expect(runs?.rows).toEqual([
          { state: 'failed', claimed_by: null, failure_reason: '{"name":"WorkerExit"}' },
        ])
      })

      it('fail without retry is terminal and exposes the failure', async () => {
        const run = await activatedRun()
        await f.store.fail(Q, run.runId, run.claimToken, '{"name":"Fatal"}', null)
        const result = await f.store.getTaskResult(Q, run.taskId)
        expect(result).toMatchObject({ state: 'failed', failureReasonJson: '{"name":"Fatal"}' })
        expect(await engineInvariantViolations(f.raw)).toEqual([])
      })

      it('reschedule sleeps attempt-neutral, mirrors the task, and re-claims on a fresh gen', async () => {
        const run = await activatedRun()
        await f.store.reschedule(Q, run.runId, run.claimToken, { inSeconds: 50 })
        const row = await readOne(
          f.raw,
          `SELECT r.state AS run_state, r.attempt, r.available_at_ms, t.state AS task_state
                  FROM runs r JOIN tasks t ON t.task_id = r.task_id WHERE r.run_id = ?`,
          [run.runId],
        )
        expect(row).toMatchObject({
          run_state: 'sleeping',
          attempt: 1,
          available_at_ms: 1_050_000,
          task_state: 'sleeping',
        })
        await f.admin.setFakeNowEpochMs(1_051_000)
        const [again] = await f.store.claim(Q, 'w2', { leaseSeconds: 60, limit: 1 })
        expect(again?.runId).toBe(run.runId)
        expect(again?.claimGen).toBe(2)
        expect(again?.attempt).toBe(1)
        expect(await engineInvariantViolations(f.raw)).toEqual([])
      })

      it('reschedule with atEpochMs writes the user absolute verbatim (sleepUntil)', async () => {
        const run = await activatedRun()
        await f.store.reschedule(Q, run.runId, run.claimToken, { atEpochMs: 1_777_000 })
        const row = await readOne(f.raw, `SELECT available_at_ms FROM runs WHERE run_id = ?`, [
          run.runId,
        ])
        expect(Number(row?.available_at_ms)).toBe(1_777_000)
      })

      it('a chain ({inSeconds: 0}) is immediately claimable as pending', async () => {
        const run = await activatedRun()
        await f.store.reschedule(Q, run.runId, run.claimToken, { inSeconds: 0 })
        const [again] = await f.store.claim(Q, 'w2', { leaseSeconds: 60, limit: 1 })
        expect(again?.runId).toBe(run.runId)
      })

      // fenceTwin('VoluntaryChain'): the immediate chain shares the park's compare-and-set.
      // The stale-token column holds every park and terminal disposition to its claim
      // token, and it calls `reschedule` with a delay, so the chain with none is held here.
      it('an immediate chain under a stale token throws LeaseLostError', async () => {
        const run = await activatedRun()
        await expect(f.store.reschedule(Q, run.runId, 'stale', { inSeconds: 0 })).rejects.toThrow(
          LeaseLostError,
        )
      })

      // fenceTwin('FailRunWithRetry'): the terminal arm's marker is on the stale-token column,
      // which calls `fail` with no retry. This case holds both arms. `fail` has two arms
      // behind one compare-and-set on the live claim, a retry while the budget has room and
      // the task's end at the budget. A stale token is refused on both, and neither refusal
      // writes anything. The live token then takes the arm the budget names, so each run
      // was where this case says it was.
      it('a stale fail is refused with budget left and at the budget, and writes nothing', async () => {
        for (const { maxAttempts, runs, failed } of [
          { maxAttempts: 3, runs: 2, failed: false },
          { maxAttempts: 1, runs: 1, failed: true },
        ]) {
          const spawned = await f.store.spawn(Q, 'job', '{}', { maxAttempts })
          const run = await claimActivated(f.store, Q, `w-budget-${maxAttempts}`)
          expect(run.taskId).toBe(spawned.taskId)
          const before = await snapshot(f, spawned.taskId)
          await expect(
            f.store.fail(Q, run.runId, 'stale', '{"name":"Boom"}', { delaySeconds: 1 }),
          ).rejects.toThrow(LeaseLostError)
          expect(await snapshot(f, spawned.taskId), `budget ${maxAttempts}`).toEqual(before)
          await f.store.fail(Q, run.runId, run.claimToken, '{"name":"Boom"}', { delaySeconds: 1 })
          const after = await snapshot(f, spawned.taskId)
          expect(
            { runs: after.runs?.length, failed: after.tasks?.[0]?.state === 'failed' },
            `budget ${maxAttempts}`,
          ).toEqual({ runs, failed })
        }
        expect(await engineInvariantViolations(f.raw)).toEqual([])
      })

      // A run id is the caller's string, and one that spells a task state is still only an
      // id. The three writes that copy a run's state into its task find no such run here,
      // and answer as they do for any other run this queue never had.
      it('a run id that spells a task state is only an id, and a run nobody has holds no lease', async () => {
        const answers: Record<string, string> = {}
        for (const runId of ['no-such-run', 'pending', 'failed', 'completed', 'cancelled']) {
          answers[`deferLaunch ${runId}`] = await refusalName(
            f.store.deferLaunch(Q, runId, 'token', 1, 15),
          )
          answers[`reschedule ${runId}`] = await refusalName(
            f.store.reschedule(Q, runId, 'token', { inSeconds: 1 }),
          )
          answers[`suspendRun ${runId}`] = await refusalName(
            f.store.suspendRun(Q, runId, 'token', { inSeconds: 1 }, { key: 's', stateJson: '{}' }),
          )
        }
        expect(answers).toEqual(
          Object.fromEntries(Object.keys(answers).map((write) => [write, 'LeaseLostError'])),
        )
      })

      it('suspendRun rejects a non-integer stored attempt atomically', async () => {
        const run = await activatedRun()
        const disposition = await executeStorageCorruption(f, {
          table: 'runs',
          runId: run.runId,
          column: 'attempt',
          invalidRepresentation: 'non-integer',
        })
        if (disposition === 'injected') {
          const observed = await f.store
            .suspendRun(
              Q,
              run.runId,
              run.claimToken,
              { inSeconds: 1 },
              { key: 'poison-attempt', stateJson: '{}' },
            )
            .then(
              () => ({ kind: 'resolved' as const }),
              (error: unknown) => ({ kind: 'rejected' as const, error }),
            )
          expect(
            observed.kind,
            'mutation-verdict:behavior:suspend-rejects-noninteger-attempt',
          ).toBe('rejected')
          if (observed.kind === 'rejected') {
            expect(observed.error).toBeInstanceOf(LeaseLostError)
          }
        }

        const [storedRun, checkpoints] = await f.raw.batch(
          'suspend-poison-attempt:assert',
          [
            { sql: `SELECT state FROM runs WHERE run_id = ?`, args: [run.runId] },
            {
              sql: `SELECT COUNT(*) AS n FROM checkpoints
                    WHERE task_id = ? AND checkpoint_name = 'poison-attempt'`,
              args: [run.taskId],
            },
          ],
          'read',
        )
        expect(storedRun?.rows[0]?.state).toBe('running')
        expect(Number(checkpoints?.rows[0]?.n)).toBe(0)
      })
    })

    describe('checkpoints', () => {
      async function checkpointWithNewerOwner(checkpointName: string, corruptOwner: boolean) {
        await f.store.spawn(Q, `corrupt-${checkpointName}`, '{}')
        const run = await claimActivated(f.store, Q, `worker-${checkpointName}`)
        await f.raw.batch('checkpoint-corrupt-owner:seed', [
          {
            sql: `UPDATE tasks SET attempts = 1 WHERE task_id = ?`,
            args: [run.taskId],
          },
          {
            sql: `UPDATE runs SET attempt = 2 WHERE run_id = ?`,
            args: [run.runId],
          },
          {
            sql: `INSERT INTO runs
                    (run_id, queue, task_id, attempt, state, created_at_ms)
                  VALUES (?, ?, ?, 3, 'failed', 1000000)`,
            args: [`newer-owner-${checkpointName}`, Q, run.taskId],
          },
          {
            sql: `INSERT INTO checkpoints
                    (task_id, checkpoint_name, queue, state,
                     owner_run_id, owner_attempt, updated_at_ms)
                  VALUES (?, ?, ?, '{"newer":true}', ?, 3, 1000000)`,
            args: [run.taskId, checkpointName, Q, `newer-owner-${checkpointName}`],
          },
        ])
        if (corruptOwner) {
          const disposition = await executeStorageCorruption(f, {
            table: 'checkpoints',
            taskId: run.taskId,
            checkpointName,
            column: 'owner_attempt',
            invalidRepresentation: 'fractional-real',
          })
          if (disposition === 'structurally-rejected') return null
        }
        const [checkpoint] = await f.raw.batch(
          'checkpoint-corrupt-owner:before',
          [
            {
              sql: `SELECT checkpoint_name, state, owner_run_id, owner_attempt,
                           updated_at_ms
                    FROM checkpoints
                    WHERE task_id = ? AND checkpoint_name = ?`,
              args: [run.taskId, checkpointName],
            },
          ],
          'read',
        )
        return {
          run,
          before: await snapshot(f, run.taskId),
          checkpointBefore: checkpoint?.rows,
        }
      }

      type CheckpointConflictOperationId = 'checkpoint-write' | 'suspend'
      type CheckpointConflictVerdict = (action: () => Promise<unknown>) => Promise<void>
      type InvalidCheckpointConflictCase = Readonly<{
        id: string
        owner: Readonly<{
          task: 'current' | 'foreign'
          queue: string
          attempt: number
          id?: 'decoy'
        }> | null
        checkpointQueue: string
        ownerAttempt: number
        fractionalStorage?: true
        requireFailure: Readonly<Record<CheckpointConflictOperationId, CheckpointConflictVerdict>>
      }>

      const aboveCheckpointOwnerAttempt = PERSISTED_INTEGER_BOUNDS.checkpoints.owner_attempt.max + 1
      const invalidCheckpointConflictCases: readonly InvalidCheckpointConflictCase[] = [
        {
          id: 'missing-owner',
          owner: null,
          checkpointQueue: Q,
          ownerAttempt: 3,
          requireFailure: {
            'checkpoint-write': (action) =>
              requireExpectedFailure(
                {
                  kind: 'behavior',
                  mutation: 'checkpoint-write-validates-existing-lww-owner-exists',
                },
                /setCheckpoint/,
                action,
              ),
            suspend: (action) =>
              requireExpectedFailure(
                {
                  kind: 'behavior',
                  mutation: 'suspend-validates-existing-lww-owner-exists',
                },
                /suspendRun/,
                action,
              ),
          },
        },
        {
          id: 'owner-id-mismatch',
          owner: { task: 'current', queue: Q, attempt: 3, id: 'decoy' },
          checkpointQueue: Q,
          ownerAttempt: 3,
          requireFailure: {
            'checkpoint-write': (action) =>
              requireExpectedFailure(
                {
                  kind: 'behavior',
                  mutation: 'checkpoint-write-validates-existing-lww-owner-owner-id',
                },
                /setCheckpoint/,
                action,
              ),
            suspend: (action) =>
              requireExpectedFailure(
                {
                  kind: 'behavior',
                  mutation: 'suspend-validates-existing-lww-owner-owner-id',
                },
                /suspendRun/,
                action,
              ),
          },
        },
        {
          id: 'owner-task-mismatch',
          owner: { task: 'foreign', queue: Q, attempt: 3 },
          checkpointQueue: Q,
          ownerAttempt: 3,
          requireFailure: {
            'checkpoint-write': (action) =>
              requireExpectedFailure(
                {
                  kind: 'behavior',
                  mutation: 'checkpoint-write-validates-existing-lww-owner-owner-task',
                },
                /setCheckpoint/,
                action,
              ),
            suspend: (action) =>
              requireExpectedFailure(
                {
                  kind: 'behavior',
                  mutation: 'suspend-validates-existing-lww-owner-owner-task',
                },
                /suspendRun/,
                action,
              ),
          },
        },
        {
          id: 'owner-queue-mismatch',
          owner: { task: 'current', queue: 'q-owner-mismatch', attempt: 3 },
          checkpointQueue: Q,
          ownerAttempt: 3,
          requireFailure: {
            'checkpoint-write': (action) =>
              requireExpectedFailure(
                {
                  kind: 'behavior',
                  mutation: 'checkpoint-write-validates-existing-lww-owner-owner-queue',
                },
                /setCheckpoint/,
                action,
              ),
            suspend: (action) =>
              requireExpectedFailure(
                {
                  kind: 'behavior',
                  mutation: 'suspend-validates-existing-lww-owner-owner-queue',
                },
                /suspendRun/,
                action,
              ),
          },
        },
        {
          id: 'owner-attempt-mismatch',
          owner: { task: 'current', queue: Q, attempt: 3 },
          checkpointQueue: Q,
          ownerAttempt: 4,
          requireFailure: {
            'checkpoint-write': (action) =>
              requireExpectedFailure(
                {
                  kind: 'behavior',
                  mutation: 'checkpoint-write-validates-existing-lww-owner-owner-attempt',
                },
                /setCheckpoint/,
                action,
              ),
            suspend: (action) =>
              requireExpectedFailure(
                {
                  kind: 'behavior',
                  mutation: 'suspend-validates-existing-lww-owner-owner-attempt',
                },
                /suspendRun/,
                action,
              ),
          },
        },
        {
          id: 'owner-attempt-out-of-range',
          owner: {
            task: 'current',
            queue: Q,
            attempt: aboveCheckpointOwnerAttempt,
          },
          checkpointQueue: Q,
          ownerAttempt: aboveCheckpointOwnerAttempt,
          requireFailure: {
            'checkpoint-write': (action) =>
              requireExpectedFailure(
                {
                  kind: 'behavior',
                  mutation: 'checkpoint-write-validates-existing-lww-owner-owner-attempt-upper',
                },
                /setCheckpoint/,
                action,
              ),
            suspend: (action) =>
              requireExpectedFailure(
                {
                  kind: 'behavior',
                  mutation: 'suspend-validates-existing-lww-owner-owner-attempt-upper',
                },
                /suspendRun/,
                action,
              ),
          },
        },
        {
          id: 'owner-attempt-below-range',
          owner: { task: 'current', queue: Q, attempt: 0 },
          checkpointQueue: Q,
          ownerAttempt: 0,
          requireFailure: {
            'checkpoint-write': (action) =>
              requireExpectedFailure(
                {
                  kind: 'behavior',
                  mutation: 'checkpoint-write-validates-existing-lww-owner-owner-attempt-lower',
                },
                /setCheckpoint/,
                action,
              ),
            suspend: (action) =>
              requireExpectedFailure(
                {
                  kind: 'behavior',
                  mutation: 'suspend-validates-existing-lww-owner-owner-attempt-lower',
                },
                /suspendRun/,
                action,
              ),
          },
        },
        {
          id: 'owner-attempt-fractional-storage',
          owner: { task: 'current', queue: Q, attempt: 3 },
          checkpointQueue: Q,
          ownerAttempt: 3,
          fractionalStorage: true,
          requireFailure: {
            'checkpoint-write': (action) =>
              requireExpectedFailure(
                {
                  kind: 'behavior',
                  mutation: 'checkpoint-write-validates-existing-lww-owner-owner-attempt-storage',
                },
                /setCheckpoint/,
                action,
              ),
            suspend: (action) =>
              requireExpectedFailure(
                {
                  kind: 'behavior',
                  mutation: 'suspend-validates-existing-lww-owner-owner-attempt-storage',
                },
                /suspendRun/,
                action,
              ),
          },
        },
        {
          id: 'conflict-queue-mismatch',
          owner: { task: 'current', queue: 'q-conflict-mismatch', attempt: 3 },
          checkpointQueue: 'q-conflict-mismatch',
          ownerAttempt: 3,
          requireFailure: {
            'checkpoint-write': (action) =>
              requireExpectedFailure(
                {
                  kind: 'behavior',
                  mutation: 'checkpoint-write-validates-existing-lww-owner-conflict-queue',
                },
                /setCheckpoint/,
                action,
              ),
            suspend: (action) =>
              requireExpectedFailure(
                {
                  kind: 'behavior',
                  mutation: 'suspend-validates-existing-lww-owner-conflict-queue',
                },
                /suspendRun/,
                action,
              ),
          },
        },
      ]

      const checkpointConflictOperations: readonly Readonly<{
        id: CheckpointConflictOperationId
        execute: (run: ClaimedRun, checkpointName: string) => Promise<unknown>
      }>[] = [
        {
          id: 'checkpoint-write',
          execute: (run: ClaimedRun, checkpointName: string) =>
            checkpointOwned(f.store, Q, run, checkpointName, '{"incoming":true}', 90),
        },
        {
          id: 'suspend',
          execute: (run: ClaimedRun, checkpointName: string) =>
            f.store.suspendRun(
              Q,
              run.runId,
              run.claimToken,
              { inSeconds: 10 },
              { key: checkpointName, stateJson: '{"incoming":true}' },
            ),
        },
      ]

      it('roundtrips, extends the lease, and sorts by name', async () => {
        await f.store.spawn(Q, 'job', '{}')
        const run = await claimActivated(f.store, Q, 'w1')
        await f.admin.setFakeNowEpochMs(1_010_000)
        // The list is in byte order of the name on every dialect. These names separate
        // that order from a linguistic one, which puts a lowercase letter before its
        // capital and weighs `_` and `-` its own way, and they are written in neither.
        const inByteOrder = [
          'B-step',
          'Zeta',
          '_init',
          'a-step',
          'b-step',
          'step-1',
          'step_1',
          'zeta',
        ]
        for (const name of [
          'step_1',
          'b-step',
          'Zeta',
          'a-step',
          '_init',
          'zeta',
          'B-step',
          'step-1',
        ]) {
          await checkpointOwned(f.store, Q, run, name, JSON.stringify({ name }), 90)
        }
        const checkpoints = await f.store.getCheckpoints(Q, run.taskId, run.attempt)
        expect(checkpoints.map((c) => c.checkpointName)).toEqual(inByteOrder)
        expect(checkpoints.map((c) => c.stateJson)).toEqual(
          inByteOrder.map((name) => JSON.stringify({ name })),
        )
        expect(checkpoints[0]).toMatchObject({ ownerRunId: run.runId, ownerAttempt: 1 })
        const lease = await readOne(
          f.raw,
          `SELECT claim_expires_at_ms FROM runs WHERE run_id = ?`,
          [run.runId],
        )
        expect(Number(lease?.claim_expires_at_ms)).toBe(1_010_000 + 90_000)
      })

      it('an older attempt never overwrites a newer attempt (LWW tiebreak)', async () => {
        await f.store.spawn(Q, 'job', '{}')
        const run = await claimActivated(f.store, Q, 'w1')
        await checkpointOwned(f.store, Q, run, 's', '{"v":1}', 60)
        // Simulate a newer attempt having already committed this name.
        await f.raw.batch('t', [
          {
            sql: `INSERT INTO runs
                    (run_id, queue, task_id, attempt, state, created_at_ms)
                  VALUES ('newer-checkpoint-owner', ?, ?, 5, 'failed', 1000000)`,
            args: [Q, run.taskId],
          },
          {
            sql: `UPDATE checkpoints
                  SET owner_run_id = 'newer-checkpoint-owner',
                      owner_attempt = 5,
                      state = '{"v":5}'
                  WHERE task_id = ? AND checkpoint_name = 's'`,
            args: [run.taskId],
          },
        ])
        await f.admin.setFakeNowEpochMs(1_010_000)
        await checkpointOwned(f.store, Q, run, 's', '{"v":1}', 60)
        const checkpoints = await f.store.getCheckpoints(Q, run.taskId, 5)
        expect(checkpoints[0]?.stateJson).toBe('{"v":5}')
        const lease = await readOne(
          f.raw,
          `SELECT heartbeat_at_ms, claim_expires_at_ms FROM runs WHERE run_id = ?`,
          [run.runId],
        )
        expect(lease).toMatchObject({
          heartbeat_at_ms: 1_010_000,
          claim_expires_at_ms: 1_070_000,
        })
      })

      it('rejects a fractional stored owner attempt before extending the lease', async () => {
        await f.store.spawn(Q, 'fractional-checkpoint-owner', '{}')
        const run = await claimActivated(f.store, Q, 'w1')
        const disposition = await executeStorageCorruption(f, {
          table: 'runs',
          runId: run.runId,
          column: 'attempt',
          invalidRepresentation: 'fractional-real',
        })
        if (disposition === 'structurally-rejected') return
        const before = await snapshot(f, run.taskId)

        await requireExpectedFailure(
          { kind: 'behavior', mutation: 'checkpoint-write-rejects-fractional-owner-attempt' },
          /setCheckpoint/,
          () => checkpointOwned(f.store, Q, run, 'fractional-owner', '{}', 60),
        )

        expect(await snapshot(f, run.taskId)).toEqual(before)
        expect(await f.store.getCheckpoints(Q, run.taskId, run.attempt)).toEqual([])
      })

      it('rejects an out-of-range stored owner attempt before extending the lease', async () => {
        const runOrdinalMaximum = PERSISTED_INTEGER_BOUNDS.runs.attempt.max
        await f.store.spawn(Q, 'overflowed-checkpoint-owner', '{}')
        const run = await claimActivated(f.store, Q, 'w1')
        await f.raw.batch('corrupt-checkpoint-owner-bound', [
          {
            sql: `UPDATE runs SET attempt = ? WHERE run_id = ?`,
            args: [runOrdinalMaximum + 1, run.runId],
          },
        ])
        const before = await snapshot(f, run.taskId)

        await requireExpectedFailure(
          { kind: 'behavior', mutation: 'checkpoint-write-rejects-owner-attempt-overflow' },
          /setCheckpoint/,
          () => checkpointOwned(f.store, Q, run, 'overflowed-owner', '{}', 60),
        )

        expect(await snapshot(f, run.taskId)).toEqual(before)
        const checkpoints = await readOne(
          f.raw,
          `SELECT COUNT(*) AS n FROM checkpoints
                    WHERE task_id = ? AND checkpoint_name = 'overflowed-owner'`,
          [run.taskId],
        )
        expect(Number(checkpoints?.n)).toBe(0)
      })

      it('refuses a corrupt existing LWW owner before extending the lease', async () => {
        const seeded = await checkpointWithNewerOwner('corrupt-lww-set', true)
        if (!seeded) return

        await expect(
          checkpointOwned(f.store, Q, seeded.run, 'corrupt-lww-set', '{"stale":true}', 90),
        ).rejects.toThrow(/setCheckpoint/)

        expect(await snapshot(f, seeded.run.taskId)).toEqual(seeded.before)
        const [checkpoint] = await f.raw.batch(
          'checkpoint-corrupt-owner:set-assert',
          [
            {
              sql: `SELECT checkpoint_name, state, owner_run_id, owner_attempt,
                           updated_at_ms
                    FROM checkpoints
                    WHERE task_id = ? AND checkpoint_name = 'corrupt-lww-set'`,
              args: [seeded.run.taskId],
            },
          ],
          'read',
        )
        expect(checkpoint?.rows).toEqual(seeded.checkpointBefore)
      })

      it('refuses a corrupt existing LWW owner before suspending with a marker', async () => {
        const seeded = await checkpointWithNewerOwner('corrupt-lww-suspend', true)
        if (!seeded) return

        await expect(
          f.store.suspendRun(
            Q,
            seeded.run.runId,
            seeded.run.claimToken,
            { inSeconds: 10 },
            { key: 'corrupt-lww-suspend', stateJson: '{"stale":true}' },
          ),
        ).rejects.toThrow(/suspendRun/)

        expect(await snapshot(f, seeded.run.taskId)).toEqual(seeded.before)
        const [checkpoint] = await f.raw.batch(
          'checkpoint-corrupt-owner:suspend-assert',
          [
            {
              sql: `SELECT checkpoint_name, state, owner_run_id, owner_attempt,
                           updated_at_ms
                    FROM checkpoints
                    WHERE task_id = ? AND checkpoint_name = 'corrupt-lww-suspend'`,
              args: [seeded.run.taskId],
            },
          ],
          'read',
        )
        expect(checkpoint?.rows).toEqual(seeded.checkpointBefore)
      })

      for (const relation of invalidCheckpointConflictCases) {
        for (const operation of checkpointConflictOperations) {
          it(`atomically refuses ${operation.id}/${relation.id} checkpoint ownership`, async () => {
            await f.store.spawn(Q, `invalid-${relation.id}`, '{}')
            const run = await claimActivated(f.store, Q, `worker-${relation.id}`)

            const checkpointName = `invalid-${relation.id}`
            const ownerRunId = `owner-${relation.id}`
            if (relation.owner) {
              await f.raw.batch('checkpoint-invalid-owner:seed-run', [
                {
                  sql: `INSERT INTO runs
                        (run_id, queue, task_id, attempt, state, created_at_ms)
                      VALUES (?, ?, ?, ?, 'failed', 1000000)`,
                  args: [
                    relation.owner.id === 'decoy' ? `decoy-${relation.id}` : ownerRunId,
                    relation.owner.queue,
                    relation.owner.task === 'current' ? run.taskId : `foreign-task-${relation.id}`,
                    relation.owner.attempt,
                  ],
                },
              ])
            }
            await f.raw.batch('checkpoint-invalid-owner:seed-checkpoint', [
              {
                sql: `INSERT INTO checkpoints
                      (task_id, checkpoint_name, queue, state,
                       owner_run_id, owner_attempt, updated_at_ms)
                    VALUES (?, ?, ?, '{"existing":true}', ?, ?, 1000000)`,
                args: [
                  run.taskId,
                  checkpointName,
                  relation.checkpointQueue,
                  ownerRunId,
                  relation.ownerAttempt,
                ],
              },
            ])
            if (relation.fractionalStorage) {
              const runDisposition = await executeStorageCorruption(f, {
                table: 'runs',
                runId: ownerRunId,
                column: 'attempt',
                invalidRepresentation: 'fractional-real',
              })
              if (runDisposition === 'structurally-rejected') return
              const checkpointDisposition = await executeStorageCorruption(f, {
                table: 'checkpoints',
                taskId: run.taskId,
                checkpointName,
                column: 'owner_attempt',
                invalidRepresentation: 'fractional-real',
              })
              if (checkpointDisposition === 'structurally-rejected') return
            }

            const before = await snapshot(f, run.taskId)
            const readCheckpoint = async () =>
              (
                await f.raw.batch(
                  'checkpoint-invalid-owner:read',
                  [
                    {
                      sql: `SELECT checkpoint_name, queue, state, owner_run_id,
                                 owner_attempt, updated_at_ms
                          FROM checkpoints
                          WHERE task_id = ? AND checkpoint_name = ?`,
                      args: [run.taskId, checkpointName],
                    },
                  ],
                  'read',
                )
              )[0]?.rows
            const checkpointBefore = await readCheckpoint()

            await relation.requireFailure[operation.id](() =>
              operation.execute(run, checkpointName),
            )
            expect(await snapshot(f, run.taskId), `${operation.id}/${relation.id}: run`).toEqual(
              before,
            )
            expect(await readCheckpoint(), `${operation.id}/${relation.id}: checkpoint`).toEqual(
              checkpointBefore,
            )
          })
        }
      }

      it('suspends under a valid higher LWW owner without replacing its checkpoint', async () => {
        const seeded = await checkpointWithNewerOwner('valid-lww-suspend', false)
        if (!seeded) throw new Error('valid checkpoint owner was unexpectedly rejected')

        await attributeExpectedFailure(
          { kind: 'behavior', mutation: 'suspend-preserves-valid-higher-lww' },
          /suspendRun/,
          () =>
            f.store.suspendRun(
              Q,
              seeded.run.runId,
              seeded.run.claimToken,
              { inSeconds: 10 },
              { key: 'valid-lww-suspend', stateJson: '{"stale":true}' },
            ),
        )

        const [run, checkpoint] = await f.raw.batch(
          'checkpoint-valid-owner:suspend-assert',
          [
            {
              sql: `SELECT state FROM runs WHERE run_id = ?`,
              args: [seeded.run.runId],
            },
            {
              sql: `SELECT checkpoint_name, state, owner_run_id, owner_attempt, updated_at_ms
                    FROM checkpoints
                    WHERE task_id = ? AND checkpoint_name = 'valid-lww-suspend'`,
              args: [seeded.run.taskId],
            },
          ],
          'read',
        )
        expect(
          run?.rows[0]?.state,
          'mutation-verdict:behavior:suspend-preserves-valid-higher-lww',
        ).toBe('sleeping')
        expect(checkpoint?.rows).toEqual(seeded.checkpointBefore)
      })

      it('validates checkpoint visibility through the run-ordinal input domain', async () => {
        const runOrdinalMaximum = PERSISTED_INTEGER_BOUNDS.runs.attempt.max
        let executorCalls = 0
        const forbiddenExecutor: SqlExecutor = {
          batch: async () => {
            executorCalls += 1
            throw new Error('invalid run ordinal reached the SQL executor')
          },
        }
        const guardedStore = f.storeOver(forbiddenExecutor)

        const invalidAttempts = [
          { name: 'zero', value: 0 },
          { name: 'fractional', value: 1.5 },
          { name: 'above-bound', value: runOrdinalMaximum + 1 },
          { name: 'nan', value: Number.NaN },
          { name: 'infinity', value: Number.POSITIVE_INFINITY },
          { name: 'bigint', value: 1n as unknown as number },
        ]
        const observed: { name: string; rejectedBeforeSql: boolean }[] = []
        for (const { name, value } of invalidAttempts) {
          const error = await guardedStore.getCheckpoints(Q, 'missing-task', value).then(
            () => null,
            (reason: unknown) => reason,
          )
          observed.push({
            name,
            rejectedBeforeSql: error instanceof RangeError && /runs\.attempt/.test(error.message),
          })
        }

        expect(
          { invalidInputs: observed, executorCalls },
          'mutation-verdict:behavior:checkpoint-read-validates-run-attempt-input',
        ).toEqual({
          invalidInputs: invalidAttempts.map(({ name }) => ({
            name,
            rejectedBeforeSql: true,
          })),
          executorCalls: 0,
        })

        expect(await f.store.getCheckpoints(Q, 'missing-task', 1)).toEqual([])
        expect(await f.store.getCheckpoints(Q, 'missing-task', runOrdinalMaximum)).toEqual([])
      })

      it('visibility filters by owner attempt', async () => {
        await f.store.spawn(Q, 'job', '{}')
        const run = await claimActivated(f.store, Q, 'w1')
        await checkpointOwned(f.store, Q, run, 's', '{}', 60)
        await f.raw.batch('t', [
          {
            sql: `INSERT INTO runs
                    (run_id, queue, task_id, attempt, state, created_at_ms)
                  VALUES ('visible-checkpoint-owner', ?, ?, 3, 'failed', 1000000)`,
            args: [Q, run.taskId],
          },
          {
            sql: `UPDATE checkpoints
                  SET owner_run_id = 'visible-checkpoint-owner', owner_attempt = 3
                  WHERE task_id = ?`,
            args: [run.taskId],
          },
        ])
        expect(await f.store.getCheckpoints(Q, run.taskId, 2)).toEqual([])
        expect(await f.store.getCheckpoints(Q, run.taskId, 3)).toHaveLength(1)
      })

      it('does not surface a checkpoint whose owner ordinal is forged', async () => {
        await f.store.spawn(Q, 'job', '{}')
        const run = await claimActivated(f.store, Q, 'w1')
        await checkpointOwned(f.store, Q, run, 's', '{}', 60)
        await f.raw.batch('forge-checkpoint-owner-attempt', [
          {
            sql: `UPDATE checkpoints SET owner_attempt = owner_attempt + 1
                  WHERE task_id = ? AND checkpoint_name = 's'`,
            args: [run.taskId],
          },
        ])

        expect(
          await f.store.getCheckpoints(Q, run.taskId, run.attempt + 1),
          'mutation-verdict:behavior:checkpoint-read-validates-owner-attempt',
        ).toEqual([])
      })

      it('accepts the maximum legal run ordinal in checkpoint ownership', async () => {
        const runOrdinalMaximum = PERSISTED_INTEGER_BOUNDS.runs.attempt.max
        await f.store.spawn(Q, 'job', '{}')
        const run = await claimActivated(f.store, Q, 'w1')
        await checkpointOwned(f.store, Q, run, 's', '{}', 60)
        await f.raw.batch('t', [
          {
            sql: `INSERT INTO runs
                    (run_id, queue, task_id, attempt, state, created_at_ms)
                  VALUES ('max-checkpoint-owner', ?, ?, ?, 'failed', 1000000)`,
            args: [Q, run.taskId, runOrdinalMaximum],
          },
          {
            sql: `UPDATE checkpoints
                  SET owner_run_id = 'max-checkpoint-owner', owner_attempt = ?
                  WHERE task_id = ? AND checkpoint_name = 's'`,
            args: [runOrdinalMaximum, run.taskId],
          },
        ])

        expect(await f.store.getCheckpoints(Q, run.taskId, runOrdinalMaximum)).toMatchObject([
          { checkpointName: 's', ownerAttempt: runOrdinalMaximum },
        ])
      })
    })

    describe('events (the TLC-verified emit/await protocol)', () => {
      it('await-before-emit parks; the emit wakes it with the stored payload', async () => {
        await f.store.spawn(Q, 'waiter', '{}')
        const run = await claimActivated(f.store, Q, 'w1')
        const first = await awaitOwned(f.store, Q, run, 's', 'go', null)
        expect(first).toEqual({ emitted: false })
        // Parked, unclaimed, untimed: no wake source.
        expect(await f.store.claim(Q, 'w2', { leaseSeconds: 60, limit: 1 })).toHaveLength(0)
        await f.store.emitEvent(Q, 'go', '{"n":1}')
        const [woken] = await f.store.claim(Q, 'w3', { leaseSeconds: 60, limit: 1 })
        expect(woken?.runId).toBe(run.runId)
        expect(woken?.wake).toEqual({ event: 'go', step: 's', payloadJson: '{"n":1}' })
        expect(await engineInvariantViolations(f.raw)).toEqual([])
      })

      // ChildTasks.tla's UserMayForge is FALSE: a name that starts with `$` belongs to
      // the engine. A caller that could emit a task's completion event would win
      // first-write-wins ahead of the task's own terminal batch and forge its result.
      it('refuses to emit a reserved event name, and writes nothing', async () => {
        const spawned = await f.store.spawn(Q, 'child', '{}')
        const reserved = taskDoneEventName(spawned.taskId)
        const forged = await refusalName(
          f.store.emitEvent(Q, reserved, '{"state":"completed","completedPayloadJson":"1"}'),
        )
        const stored = await readOne(
          f.raw,
          `SELECT COUNT(*) AS n FROM events WHERE queue = ? AND event_name = ?`,
          [Q, reserved],
        )
        expect(
          { forged, events: Number(stored?.n) },
          'mutation-verdict:behavior:emit-event-refuses-reserved-name',
        ).toEqual({ forged: 'PortRefusalError', events: 0 })
      })

      // An event name is durable text, and the dialects disagree on a NUL and on a lone
      // surrogate: SQLite compares the text up to the NUL and stores the surrogate as
      // U+FFFD, which merges distinct names, and PostgreSQL aborts the statement. The
      // port refuses what no store can keep, as spawn refuses such a queue.
      it('refuses an event name that does not survive every store, and writes nothing', async () => {
        await f.store.spawn(Q, 'waiter', '{}')
        const run = await claimActivated(f.store, Q, 'w1')
        const refused: Record<string, string> = {}
        for (const [what, name] of [
          ['a NUL', 'go\u0000tail'],
          ['a lone surrogate', 'go\ud800'],
        ] as const) {
          refused[`emit with ${what}`] = await refusalName(f.store.emitEvent(Q, name, '{}'))
          refused[`await with ${what}`] = await refusalName(
            awaitOwned(f.store, Q, run, 's', name, null),
          )
        }
        const events = await readOne(f.raw, `SELECT COUNT(*) AS n FROM events`, [])
        const waits = await readOne(f.raw, `SELECT COUNT(*) AS n FROM waits`, [])
        expect(
          { refused, events: Number(events?.n), waits: Number(waits?.n) },
          'mutation-verdict:behavior:event-name-is-a-durable-string',
        ).toEqual({
          refused: {
            'emit with a NUL': 'InvalidDurableStringError',
            'await with a NUL': 'InvalidDurableStringError',
            'emit with a lone surrogate': 'InvalidDurableStringError',
            'await with a lone surrogate': 'InvalidDurableStringError',
          },
          events: 0,
          waits: 0,
        })
      })

      it('emit-before-await returns the payload inline with nothing suspended', async () => {
        await f.store.emitEvent(Q, 'ready', '{"x":2}')
        await f.store.spawn(Q, 'late', '{}')
        const run = await claimActivated(f.store, Q, 'w1')
        const outcome = await awaitOwned(f.store, Q, run, 's', 'ready', null)
        expect(outcome).toEqual({ emitted: true, payloadJson: '{"x":2}' })
        const row = await readOne(f.raw, `SELECT state FROM runs WHERE run_id = ?`, [run.runId])
        expect(row?.state).toBe('running') // still ours, not parked
      })

      // fenceTwin('EmitEvent') — the later emit may establish a delivery
      // fence, but the stored payload stays the first writer's.
      it('first write wins: a later emit cannot replace the payload', async () => {
        await f.store.emitEvent(Q, 'once', '{"v":"first"}')
        await f.store.emitEvent(Q, 'once', '{"v":"second"}')
        await f.store.spawn(Q, 'late', '{}')
        const run = await claimActivated(f.store, Q, 'w1')
        const outcome = await awaitOwned(f.store, Q, run, 's', 'once', null)
        expect(outcome).toEqual({ emitted: true, payloadJson: '{"v":"first"}' })
      })

      it('a timed wait that expires claims as the timeout wake and cannot be resurrected', async () => {
        await f.store.spawn(Q, 'timed', '{}')
        const run = await claimActivated(f.store, Q, 'w1')
        expect(await awaitOwned(f.store, Q, run, 's', 'never', 30)).toEqual({ emitted: false })
        await f.admin.setFakeNowEpochMs(1_031_000)
        const [woken] = await f.store.claim(Q, 'w2', { leaseSeconds: 60, limit: 1 })
        expect(woken?.wake).toEqual({ event: 'never', step: 's', timedOut: true })
        // The expired wait row is gone: a late emit wakes NOTHING.
        await f.store.emitEvent(Q, 'never', '{"late":true}')
        const counted = await readOne(
          f.raw,
          `SELECT COUNT(*) AS n FROM waits WHERE status = 'waiting'`,
          [],
        )
        expect(Number(counted?.n)).toBe(0)
        expect(await engineInvariantViolations(f.raw)).toEqual([])
      })

      // The twin of specs/Scheduler.tla's WakeConsumedByItsPass and of the channels its
      // PayloadAuthority and WakeEventAuthority name. A claim hands a worker the wake its
      // run holds. The transition that ends that worker's pass without failing consumes
      // the wake, so no later claim presents it again. A launch deferral and the reopen of
      // a lost launch end no pass, and keep it.
      describe('a wake is consumed by the transition that ends the pass it was handed to', () => {
        const PAYLOAD_WAKE = { event: 'go', step: 'step', payloadJson: '{"n":1}' }
        const WAKES = {
          'an emitted payload': PAYLOAD_WAKE,
          'a timeout': { event: 'go', step: 'step', timedOut: true },
          // The worker that was handed the payload failed, and its successor carries it.
          'a payload a successor carried': PAYLOAD_WAKE,
        } as const
        type WakeKind = keyof typeof WAKES
        const NO_WAKE = { wake_event: null, event_payload: null, wake_step: null }
        let nowMs = START_MS

        beforeEach(() => {
          nowMs = START_MS
        })

        async function advance(ms: number): Promise<void> {
          nowMs += ms
          await f.admin.setFakeNowEpochMs(nowMs)
        }

        /** A run of `queue` parked on an await and woken as `kind` says, claimed with the wake. */
        async function claimedWithWake(queue: string, kind: WakeKind): Promise<ClaimedRun> {
          await f.store.spawn(queue, 'waiter', '{}')
          const parked = await claimActivated(f.store, queue, `park-${queue}`)
          const timeout = kind === 'a timeout' ? 30 : null
          expect(await awaitOwned(f.store, queue, parked, 'step', 'go', timeout)).toEqual({
            emitted: false,
          })
          if (kind === 'a timeout') await advance(31_000)
          else await f.store.emitEvent(queue, 'go', '{"n":1}')
          const woken = await claimOne(f.store, queue, `wake-${queue}`)
          expect(woken.wake, `${queue}: the claim hands the wake`).toEqual(WAKES[kind])
          if (kind !== 'a payload a successor carried') return woken
          const failing = await activateClaimed(f.store, queue, woken)
          await f.store.fail(queue, failing.runId, failing.claimToken, '{"name":"Boom"}', {
            delaySeconds: 0,
          })
          const successor = await claimOne(f.store, queue, `carry-${queue}`)
          expect(successor.runId, `${queue}: a successor is claimed`).not.toBe(woken.runId)
          expect(successor.wake, `${queue}: the successor carries the wake`).toEqual(WAKES[kind])
          return successor
        }

        const wakeHeld = (runId: string) =>
          readOne(f.raw, `SELECT wake_event, event_payload, wake_step FROM runs WHERE run_id = ?`, [
            runId,
          ])

        /** The wake the next claim of `queue` hands its worker, once `waitMs` has passed. */
        async function nextClaimWake(queue: string, runId: string, waitMs: number) {
          await advance(waitMs)
          const next = await claimOne(f.store, queue, `next-${queue}`)
          expect(next.runId, `${queue}: the same run is claimed again`).toBe(runId)
          return next.wake ?? null
        }

        // Each suspension is the one compare-and-set `reschedule` and `suspend` share, to a
        // later instant (the model's SleepSuspend) and to now (its VoluntaryChain).
        const SUSPENSIONS: Record<
          string,
          { waitMs: number; suspend: (queue: string, run: ClaimedRun) => Promise<void> }
        > = {
          'reschedule to a later instant': {
            waitMs: 11_000,
            suspend: (queue, run) =>
              f.store.reschedule(queue, run.runId, run.claimToken, { inSeconds: 10 }),
          },
          'reschedule to now': {
            waitMs: 0,
            suspend: (queue, run) =>
              f.store.reschedule(queue, run.runId, run.claimToken, { inSeconds: 0 }),
          },
          'suspend to a later instant': {
            waitMs: 11_000,
            suspend: (queue, run) =>
              f.store.suspendRun(
                queue,
                run.runId,
                run.claimToken,
                { inSeconds: 10 },
                { key: 'slept', stateJson: '{}' },
              ),
          },
          'suspend to now': {
            waitMs: 0,
            suspend: (queue, run) =>
              f.store.suspendRun(
                queue,
                run.runId,
                run.claimToken,
                { inSeconds: 0 },
                { key: 'slept', stateJson: '{}' },
              ),
          },
        }

        it('every suspension of the worker that was handed a wake clears it, and the next claim hands none', async () => {
          const seen: Record<string, unknown> = {}
          const expected: Record<string, unknown> = {}
          let cell = 0
          for (const kind of Object.keys(WAKES) as WakeKind[]) {
            for (const [name, { waitMs, suspend }] of Object.entries(SUSPENSIONS)) {
              const queue = `${Q}-suspended-${cell++}`
              const run = await activateClaimed(f.store, queue, await claimedWithWake(queue, kind))
              await suspend(queue, run)
              const held = await wakeHeld(run.runId)
              seen[`${kind} / ${name}`] = {
                held,
                nextClaim: await nextClaimWake(queue, run.runId, waitMs),
              }
              expected[`${kind} / ${name}`] = { held: NO_WAKE, nextClaim: null }
            }
          }
          expect(seen, 'mutation-verdict:behavior:suspension-consumes-the-wake').toEqual(expected)
          expect(await engineHistoryViolations(f.raw)).toEqual([])
        })

        it('completing clears the wake the worker was handed', async () => {
          const seen: Record<string, unknown> = {}
          const expected: Record<string, unknown> = {}
          let cell = 0
          for (const kind of Object.keys(WAKES) as WakeKind[]) {
            const queue = `${Q}-completed-${cell++}`
            const run = await activateClaimed(f.store, queue, await claimedWithWake(queue, kind))
            await f.store.complete(queue, run.runId, run.claimToken, '1')
            seen[kind] = await wakeHeld(run.runId)
            expected[kind] = NO_WAKE
          }
          expect(seen, 'mutation-verdict:behavior:completion-consumes-the-wake').toEqual(expected)
          expect(await engineHistoryViolations(f.raw)).toEqual([])
        })

        it('a launch deferral ends no pass: it keeps the wake, and the next claim hands it again', async () => {
          const seen: Record<string, unknown> = {}
          const expected: Record<string, unknown> = {}
          let cell = 0
          for (const kind of Object.keys(WAKES) as WakeKind[]) {
            const queue = `${Q}-deferred-${cell++}`
            const run = await claimedWithWake(queue, kind)
            const before = await wakeHeld(run.runId)
            await f.store.deferLaunch(queue, run.runId, run.claimToken, run.claimGen, 15)
            seen[kind] = {
              kept: await wakeHeld(run.runId),
              nextClaim: await nextClaimWake(queue, run.runId, 16_000),
            }
            expected[kind] = { kept: before, nextClaim: WAKES[kind] }
            expect(before?.wake_event, `${kind}: the run held a wake to keep`).toBe('go')
          }
          expect(seen, 'mutation-verdict:behavior:launch-deferral-keeps-the-wake').toEqual(expected)
          expect(await engineHistoryViolations(f.raw)).toEqual([])
        })

        // The claim's launch never activated, so no worker was handed the wake. The sweep
        // reopens the same run (the model's SweepLostLaunch), and the reopen keeps the wake.
        it('a lost launch ends no pass: the reopen keeps the wake, and the next claim hands it again', async () => {
          const seen: Record<string, unknown> = {}
          const expected: Record<string, unknown> = {}
          let cell = 0
          for (const kind of Object.keys(WAKES) as WakeKind[]) {
            const queue = `${Q}-reopened-${cell++}`
            const run = await claimedWithWake(queue, kind)
            const before = await wakeHeld(run.runId)
            await advance(61_000) // past the claim's lease of 60 seconds
            seen[kind] = {
              swept: await f.store.sweep(queue, 10),
              kept: await wakeHeld(run.runId),
              nextClaim: await nextClaimWake(queue, run.runId, 61_000), // past any backoff
            }
            expected[kind] = {
              swept: [
                { kind: 'lost-launch', runId: run.runId, taskId: run.taskId, relaunchCount: 1 },
              ],
              kept: before,
              nextClaim: WAKES[kind],
            }
            expect(before?.wake_event, `${kind}: the run held a wake to keep`).toBe('go')
          }
          expect(seen, 'mutation-verdict:behavior:lost-launch-reopen-keeps-the-wake').toEqual(
            expected,
          )
          expect(await engineHistoryViolations(f.raw)).toEqual([])
        })
      })

      it('no resurrection: cancelling a waiting task removes its wait; emit wakes nothing', async () => {
        const spawned = await f.store.spawn(Q, 'doomed', '{}')
        const run = await claimActivated(f.store, Q, 'w1')
        await awaitOwned(f.store, Q, run, 's', 'later', null)
        expect(await f.store.cancelTask(Q, spawned.taskId)).toBe(true)
        await f.store.emitEvent(Q, 'later', '{}')
        expect(await f.store.claim(Q, 'w2', { leaseSeconds: 60, limit: 1 })).toHaveLength(0)
        const task = await readOne(f.raw, `SELECT state FROM tasks WHERE task_id = ?`, [
          spawned.taskId,
        ])
        expect(task?.state).toBe('cancelled')
        expect(await engineInvariantViolations(f.raw)).toEqual([])
      })

      it('no lost wakeup: emit racing await, every interleaving, ends delivered', async () => {
        await forEachSeed(10, 'ev-race-', async (fx, seed) => {
          await fx.store.spawn(Q, 'racer', '{}')
          const run = await claimActivated(fx.store, Q, 'w1')
          const world = new SimWorld(fx.raw, seed)
          let inline: string | null = null
          world.actor('awaiter', async (simDb) => {
            const out = await awaitOwned(fx.storeOver(simDb), Q, run, 's', 'race', null).catch(
              () => null,
            )
            if (out?.emitted) inline = out.payloadJson
          })
          world.actor('emitter', async (simDb) => {
            await fx.storeOver(simDb).emitEvent(Q, 'race', '{"r":1}')
          })
          await world.run()
          // EITHER the await saw the event inline OR the emit woke the
          // parked run — never neither (the model's no-lost-wakeup).
          if (inline === null) {
            const [woken] = await fx.store.claim(Q, 'w2', { leaseSeconds: 60, limit: 1 })
            expect(woken?.runId, `seed ${seed}`).toBe(run.runId)
            expect(woken?.wake, `seed ${seed}`).toEqual({
              event: 'race',
              step: 's',
              payloadJson: '{"r":1}',
            })
          } else {
            expect(inline, `seed ${seed}`).toBe('{"r":1}')
          }
        })
      })

      it('serializes real concurrent await and emit batches without losing a wakeup', async () => {
        const races = []
        for (let index = 0; index < 12; index++) {
          const queue = `native-event-${index}`
          const spawned = await f.store.spawn(queue, 'racer', '{}')
          const run = await claimActivated(f.store, queue, `native-event-claim-${index}`)
          if (run.taskId !== spawned.taskId) throw new Error('expected native race claim')
          races.push({ queue, run })
        }

        // Establish concurrent backend connections before the measured
        // requests. SimWorld schedules whole batches, so it cannot prove the
        // transaction prelude that serializes two real PostgreSQL clients.
        await warmConnections(f.raw, 'native-event', 12)

        const observations = await Promise.all(
          races.map(async ({ queue, run }) => {
            const [awaited] = await Promise.all([
              awaitOwned(f.store, queue, run, 'step', 'event', null),
              f.store.emitEvent(queue, 'event', '{"race":true}'),
            ])
            const stored = await readOne(
              f.raw,
              `SELECT state, event_payload
                 FROM runs WHERE run_id = ?`,
              [run.runId],
            )
            return { awaited, stored }
          }),
        )

        for (const { awaited, stored } of observations) {
          expect(
            awaited.emitted
              ? { outcome: 'inline', state: stored?.state, payload: stored?.event_payload }
              : { outcome: 'woken', state: stored?.state, payload: stored?.event_payload },
          ).toEqual(
            awaited.emitted
              ? { outcome: 'inline', state: 'running', payload: null }
              : { outcome: 'woken', state: 'pending', payload: '{"race":true}' },
          )
        }
        const waits = await readOne(f.raw, `SELECT COUNT(*) AS count FROM waits`, [])
        expect(Number(waits?.count), 'no registration is stranded').toBe(0)
        expect(f.deadlocks(), 'no batch was a deadlock victim').toBe(0)
        expect(await engineInvariantViolations(f.raw)).toEqual([])
      })

      it('timeout-vs-emit race: the wake is exactly one of payload or timeout, never both', async () => {
        await forEachSeed(10, 'ev-timeout-race-', async (fx, seed) => {
          await fx.store.spawn(Q, 'timed', '{}')
          const run = await claimActivated(fx.store, Q, 'w1')
          await awaitOwned(fx.store, Q, run, 's', 'late', 30)
          await fx.admin.setFakeNowEpochMs(1_030_000) // exactly at the deadline
          const world = new SimWorld(fx.raw, seed)
          world.actor('emitter', async (simDb) => {
            await fx.storeOver(simDb).emitEvent(Q, 'late', '{"won":"emit"}')
          })
          world.actor('claimer', async (simDb) => {
            await fx
              .storeOver(simDb)
              .claim(Q, 'w2', { leaseSeconds: 60, limit: 1 })
              .catch(() => {})
          })
          await world.run()
          // Whoever won, the run woke EXACTLY ONCE with a consistent wake:
          // payload delivery or timeout — and the wait row is settled.
          const [rows, waits] = await fx.raw.batch('t', [
            {
              sql: `SELECT wake_event, event_payload, state FROM runs WHERE run_id = ?`,
              args: [run.runId],
            },
            { sql: `SELECT COUNT(*) AS n FROM waits WHERE status = 'waiting'`, args: [] },
          ])
          expect(rows?.rows[0]?.wake_event, `seed ${seed}`).toBe('late')
          expect(Number(waits?.rows[0]?.n), `seed ${seed}: wait settled exactly once`).toBe(0)
        })
      })

      // fenceTwin('AwaitEventMiss') — the un-emitted path: a swept zombie's
      // awaitEvent registers no wait and parks nothing.
      it('a zombie awaitEvent is fence-refused (lease authority)', async () => {
        await f.store.spawn(Q, 'z', '{}')
        const run = await claimActivated(f.store, Q, 'w1')
        await f.store.expireLeaseNow(Q, run.runId, run.claimToken)
        await f.store.sweep(Q, 10) // claim-timeout successor takes over
        await expect(awaitOwned(f.store, Q, run, 's', 'e', null)).rejects.toThrow()
        expect(await engineInvariantViolations(f.raw)).toEqual([])
      })
    })

    describe('driver registry', () => {
      it('a heartbeat is visible, refreshes, and buries expired rows', async () => {
        await f.store.driverHeartbeat(Q, 'd1', 10)
        const read = async () =>
          (
            await f.raw.batch(
              't',
              [
                {
                  sql: `SELECT driver_id, expires_at_ms FROM drivers ORDER BY driver_id`,
                  args: [],
                },
              ],
              'read',
            )
          )[0]?.rows ?? []
        expect(await read()).toMatchObject([{ driver_id: 'd1', expires_at_ms: 1_010_000 }])
        // Refresh extends; a second driver appears; the expired one is
        // buried by any later beat (self-cleaning registry).
        await f.admin.setFakeNowEpochMs(1_011_000)
        await f.store.driverHeartbeat(Q, 'd2', 10)
        expect(await read()).toMatchObject([{ driver_id: 'd2' }])
      })

      it('concurrent beats from distinct drivers all land', async () => {
        // Every beat also buries expired rows. A cleanup that waits on rows other
        // drivers are writing makes concurrent beats deadlock. The driver loop swallows
        // a failed beat, so a healthy fleet of two or more would read as dead.
        const fleet = Array.from({ length: 8 }, (_, index) => `fleet-${index}`)
        for (let round = 0; round < 10; round++) {
          await Promise.all(fleet.map((driver) => f.store.driverHeartbeat(Q, driver, 10)))
        }
        const [registry] = await f.raw.batch(
          't',
          [{ sql: `SELECT COUNT(*) AS n FROM drivers`, args: [] }],
          'read',
        )
        expect(Number(registry?.rows[0]?.n)).toBe(fleet.length)
        // All eight can land while beats deadlock, because the executor runs a victim again.
        expect(f.deadlocks(), 'no beat was a deadlock victim').toBe(0)
      })
    })

    describe('nextWakeAtEpochMs', () => {
      it('is null on an empty queue and the true min across all wake sources', async () => {
        expect(await f.store.nextWakeAtEpochMs(Q)).toBeNull()
        // A pending run due at 1_500_000...
        await f.store.spawn(Q, 'a', '{}', { startDelaySeconds: 500 })
        expect(await f.store.nextWakeAtEpochMs(Q)).toBe(1_500_000)
        // ...a running lease expiring at 1_060_000 beats it...
        await f.store.spawn(Q, 'c', '{}', { cancellation: { maxDurationSeconds: 20 } })
        const run = await claimOne(f.store, Q, 'w1')
        expect(run.taskName).toBe('c')
        expect(await f.store.nextWakeAtEpochMs(Q)).toBe(1_060_000)
        // ...and activation arms c's max_duration deadline at 1_020_000,
        // which beats them all (the cancel-deadline wake source).
        await f.store.activate(Q, run.runId, run.claimToken, run.claimGen)
        expect(await f.store.nextWakeAtEpochMs(Q)).toBe(1_020_000)
        // ...and a SLEEPING run is a wake source too (codex: this leg of the
        // UNION had no test constructing it): c sleeps until 1_010_000,
        // clearing its lease/deadline sources, and the sleep wins.
        await f.store.reschedule(Q, run.runId, run.claimToken, { inSeconds: 10 })
        expect(await f.store.nextWakeAtEpochMs(Q)).toBe(1_010_000)
      })
    })

    describe('deferred coverage: races and accounting depth', () => {
      it('sweep vs live heartbeat: exactly one of them wins, never both', async () => {
        await forEachSeed(10, 'hb-race-', async (fx, seed) => {
          await fx.store.spawn(Q, 'job', '{}')
          const run = await claimActivated(fx.store, Q, 'w1')
          await fx.admin.setFakeNowEpochMs(1_060_000) // exactly at expiry
          const world = new SimWorld(fx.raw, seed)
          let held: boolean | null = null
          world.actor('worker', async (simDb) => {
            const lease = await fx.storeOver(simDb).heartbeat(Q, run.runId, run.claimToken, 60)
            held = lease.held
          })
          let swept: number | null = null
          world.actor('sweeper', async (simDb) => {
            swept = (await fx.storeOver(simDb).sweep(Q, 10)).length
          })
          await world.run()
          // XOR: a revived lease means nothing was swept; a swept run means
          // the zombie heartbeat reported lease-lost.
          expect([held, swept], `seed ${seed}`).not.toEqual([true, 1])
          expect([held, swept], `seed ${seed}`).not.toEqual([false, 0])
        })
      })

      it('a duplicated activation delivery leaves an ownerless activated run that the sweep reclaims', async () => {
        await f.store.spawn(Q, 'job', '{}')
        const run = await claimOne(f.store, Q, 'w1')
        const world = new SimWorld(f.raw, 1)
        world.injectDuplicate({ label: 'activate' })
        let outcome: unknown = 'unset'
        world.actor('worker', async (simDb) => {
          outcome = await f.storeOver(simDb).activate(Q, run.runId, run.claimToken, run.claimGen)
        })
        await world.run()
        // The retry-after-lost-response duplicate consumed the CAS: the
        // caller sees null and must exit — yet the run IS activated.
        expect(outcome).toBeNull()
        const row = await readOne(f.raw, `SELECT activated_gen FROM runs WHERE run_id = ?`, [
          run.runId,
        ])
        expect(Number(row?.activated_gen)).toBe(run.claimGen)
        // Recovery is the sweep's claim-timeout path — an infra retry, never
        // a lost-launch reopen and never a user attempt.
        await f.admin.setFakeNowEpochMs(1_100_000)
        const swept = await f.store.sweep(Q, 10)
        expect(swept[0]?.kind).toBe('claim-timeout')
        expect(await engineInvariantViolations(f.raw)).toEqual([])
      })

      it('a sweeper crashing mid-sweep leaves a resweepable, invariant-clean state', async () => {
        await forEachSeed(10, 'crash-sweep-', async (fx, seed) => {
          for (let i = 0; i < 2; i++) {
            await fx.store.spawn(Q, `job-${i}`, '{}')
          }
          const claimed = await fx.store.claim(Q, 'w1', { leaseSeconds: 60, limit: 2 })
          for (const run of claimed) {
            await fx.store.activate(Q, run.runId, run.claimToken, run.claimGen)
          }
          await fx.admin.setFakeNowEpochMs(1_100_000)
          const world = new SimWorld(fx.raw, seed, { strictSpecs: false })
          world.injectCrash({ actor: 'sweeper-a', label: 'sweep:claim-timeout', when: 'after' })
          for (const name of ['sweeper-a', 'sweeper-b']) {
            world.actor(name, async (simDb) => {
              await fx
                .storeOver(simDb)
                .sweep(Q, 10)
                .catch(() => {})
            })
          }
          await world.run()
          expect(await engineInvariantViolations(fx.raw), `seed ${seed}`).toEqual([])
          // A fresh sweep finishes whatever the crash stranded.
          await fx.store.sweep(Q, 10)
          const successors = await readOne(
            fx.raw,
            `SELECT COUNT(*) AS n FROM runs WHERE attempt = 2 AND state = 'pending'`,
            [],
          )
          expect(Number(successors?.n), `seed ${seed}`).toBe(2)
        })
      })

      it('accounting depth: two infra cycles then a user failure', async () => {
        const spawned = await f.store.spawn(Q, 'job', '{}')
        let now = START_MS
        for (let cycle = 0; cycle < 2; cycle++) {
          await claimActivated(f.store, Q, `w${cycle}`)
          now += 100_000
          await f.admin.setFakeNowEpochMs(now)
          const swept = await f.store.sweep(Q, 10)
          expect(swept[0]?.kind).toBe('claim-timeout')
          now += 10_000
          await f.admin.setFakeNowEpochMs(now)
        }
        const run = await claimActivated(f.store, Q, 'w-final')
        expect(run.attempt).toBe(3)
        expect(run.infraRetries).toBe(2)
        await f.store.fail(Q, run.runId, run.claimToken, '{"name":"Boom"}', { delaySeconds: 1 })
        const task = await readOne(
          f.raw,
          `SELECT attempts, infra_retries FROM tasks WHERE task_id = ?`,
          [spawned.taskId],
        )
        // attempts counts USER failures only; infra successors never touched it.
        expect(task).toMatchObject({ attempts: 1, infra_retries: 2 })
      })

      it('expireLeaseNow is advisory: a live heartbeat revives the lease', async () => {
        await f.store.spawn(Q, 'job', '{}')
        const run = await claimActivated(f.store, Q, 'w1', 600)
        expect(await f.store.expireLeaseNow(Q, run.runId, run.claimToken)).toBe(true)
        // The still-alive worker heartbeats before any sweep: revival is the
        // intended §3.9 semantics (the lease is the sole authority).
        expect((await f.store.heartbeat(Q, run.runId, run.claimToken, 600)).held).toBe(true)
        expect(await f.store.sweep(Q, 10)).toEqual([])
      })

      it('relaunch backoff arithmetic is pinned: 5s then 10s', async () => {
        await f.store.spawn(Q, 'job', '{}')
        await claimOne(f.store, Q, 'w1')
        await f.admin.setFakeNowEpochMs(1_100_000)
        expect((await f.store.sweep(Q, 10))[0]?.kind).toBe('lost-launch')
        const first = await readOne(f.raw, `SELECT available_at_ms FROM runs`, [])
        expect(Number(first?.available_at_ms)).toBe(1_100_000 + 5_000)
        await f.admin.setFakeNowEpochMs(1_200_000)
        await claimOne(f.store, Q, 'w2')
        await f.admin.setFakeNowEpochMs(1_300_000)
        expect((await f.store.sweep(Q, 10))[0]?.kind).toBe('lost-launch')
        const second = await readOne(f.raw, `SELECT available_at_ms FROM runs`, [])
        expect(Number(second?.available_at_ms)).toBe(1_300_000 + 10_000)
      })

      it('a stale nonzero activated_gen still classifies a lost launch correctly', async () => {
        const spawned = await f.store.spawn(Q, 'job', '{}')
        const gen1 = await claimActivated(f.store, Q, 'w1')
        await f.store.reschedule(Q, gen1.runId, gen1.claimToken, { inSeconds: 0 })
        // Second generation claimed but its launch is lost.
        const [gen2] = await f.store.claim(Q, 'w2', { leaseSeconds: 60, limit: 1 })
        expect(gen2?.claimGen).toBe(2)
        await f.admin.setFakeNowEpochMs(1_100_000)
        const swept = await f.store.sweep(Q, 10)
        // activated_gen = 1 < claim_gen = 2: a LOST LAUNCH — reopen, no
        // successor, no infra retry (an '= 0' classifier would misfire here).
        expect(swept[0]?.kind).toBe('lost-launch')
        const task = await readOne(f.raw, `SELECT infra_retries FROM tasks WHERE task_id = ?`, [
          spawned.taskId,
        ])
        expect(Number(task?.infra_retries)).toBe(0)
      })
    })

    describe('concurrent sweep exclusivity (simulated)', () => {
      // fenceTwin('SweepLostLaunch') fenceTwin('SweepClaimTimeout') — racing
      // sweepers reopen or succeed a timed-out run EXACTLY once each; the
      // loser's CAS matches zero rows on every seed.
      it('exactly one successor per timed-out run under racing sweepers, any seed', async () => {
        await forEachSeed(10, 'sweep-', async (fx, seed) => {
          // Two activated runs (→ claim-timeout) and one never-activated
          // (→ lost-launch reopen), all with expired leases.
          for (let i = 0; i < 3; i++) await fx.store.spawn(Q, `job-${i}`, '{}')
          const claimed = await fx.store.claim(Q, 'tick-0', { leaseSeconds: 60, limit: 3 })
          expect(claimed).toHaveLength(3)
          for (const run of claimed.slice(0, 2)) {
            await fx.store.activate(Q, run.runId, run.claimToken, run.claimGen)
          }
          await fx.admin.setFakeNowEpochMs(1_100_000)

          const world = new SimWorld(fx.raw, seed)
          for (const sweeper of ['sweeper-a', 'sweeper-b']) {
            world.actor(sweeper, async (simDb) => {
              await fx.storeOver(simDb).sweep(Q, 10)
            })
          }
          await world.run()

          // Invariants regardless of schedule: each activated run failed with
          // EXACTLY one successor (unique (task_id, attempt) is the backstop);
          // the never-activated run reopened exactly once (relaunch_count 1).
          const [counts] = await fx.raw.batch('t', [
            {
              sql: `SELECT t.task_id,
                           SUM(CASE WHEN r.attempt = 2 THEN 1 ELSE 0 END) AS successors,
                           MAX(r.relaunch_count) AS relaunches,
                           MAX(t.infra_retries) AS infra
                    FROM tasks t JOIN runs r ON r.task_id = t.task_id
                    GROUP BY t.task_id ORDER BY t.task_id`,
              args: [],
            },
          ])
          const rows = counts?.rows ?? []
          expect(rows, `seed ${seed}`).toHaveLength(3)
          let successorTasks = 0
          let reopenedTasks = 0
          for (const row of rows) {
            const successors = Number(row.successors)
            const relaunches = Number(row.relaunches)
            if (successors > 0) {
              successorTasks++
              expect(successors, `seed ${seed}: one successor`).toBe(1)
              expect(Number(row.infra), `seed ${seed}: one infra retry`).toBe(1)
            } else {
              reopenedTasks++
              expect(relaunches, `seed ${seed}: reopened exactly once`).toBe(1)
            }
          }
          expect(successorTasks, `seed ${seed}`).toBe(2)
          expect(reopenedTasks, `seed ${seed}`).toBe(1)
        })
      })
    })

    describe('concurrent claim exclusivity (simulated)', () => {
      it('uses the backend native concurrency primitive without overlapping receipts', async () => {
        await forEachSeed(5, 'native-claim-', async (fx, seed) => {
          for (let i = 0; i < 8; i++) await fx.store.spawn(Q, `native-job-${i}`, '{}')

          // Do not route this through SimWorld: this case exists specifically
          // to exercise the backend's real transaction and row-lock behavior.
          const receipts = await Promise.all(
            Array.from({ length: 4 }, (_, index) =>
              fx.store.claim(Q, `native-tick-${index}`, { leaseSeconds: 60, limit: 2 }),
            ),
          )
          const runIds = receipts.flatMap((receipt) => receipt.map(({ runId }) => runId))

          expect(
            receipts.every((receipt) => receipt.length <= 2),
            `seed ${seed}: claim bound`,
          ).toBe(true)
          expect(runIds, `seed ${seed}: every due run claimed`).toHaveLength(8)
          expect(new Set(runIds).size, `seed ${seed}: no overlapping receipts`).toBe(8)
        })
      })

      it('serializes concurrent same-token retries before candidate selection', async () => {
        for (let i = 0; i < 16; i++) await f.store.spawn(Q, `same-token-job-${i}`, '{}')

        // Establish the backend's concurrent connections before the measured
        // requests. Otherwise connection handshakes can accidentally
        // serialize a broken claim implementation and make the race vanish.
        await warmConnections(f.raw, 'native-same-token', 16)

        const receipts = await Promise.all(
          Array.from({ length: 16 }, () =>
            f.store.claim(Q, 'one-logical-request', { leaseSeconds: 60, limit: 1 }),
          ),
        )
        const runIds = receipts.flatMap((receipt) => receipt.map(({ runId }) => runId))
        const [durable] = await f.raw.batch(
          'native-same-token:durable',
          [
            {
              sql: `SELECT COUNT(*) AS count
                    FROM runs
                    WHERE queue = ? AND state = 'running' AND claimed_by = ?`,
              args: [Q, 'one-logical-request'],
            },
          ],
          'read',
        )

        expect(
          receipts.every((receipt) => receipt.length === 1),
          'same bounded receipt',
        ).toBe(true)
        expect(new Set(runIds).size, 'every retry returns the original selection').toBe(1)
        expect(Number(durable?.rows[0]?.count), 'one durable selection for one token').toBe(1)
        expect(f.deadlocks(), 'no claim was a deadlock victim').toBe(0)
        expect(await engineInvariantViolations(f.raw)).toEqual([])
      })

      it('never double-claims a run across concurrent ticks, any seed', async () => {
        await forEachSeed(10, '', async (fx, seed) => {
          for (let i = 0; i < 4; i++) await fx.store.spawn(Q, `job-${i}`, '{}')

          const world = new SimWorld(fx.raw, seed)
          const claimedBy = new Map<string, string[]>()
          for (const tick of ['tick-a', 'tick-b', 'tick-c']) {
            world.actor(tick, async (simDb) => {
              const actorStore = fx.storeOver(simDb)
              const claimed = await actorStore.claim(Q, tick, { leaseSeconds: 60, limit: 2 })
              claimedBy.set(
                tick,
                claimed.map((r) => r.runId),
              )
            })
          }
          await world.run()

          const all = [...claimedBy.values()].flat()
          expect(all.length, `seed ${seed}: total claims`).toBe(4)
          expect(new Set(all).size, `seed ${seed}: distinct runs`).toBe(4)
        })
      })

      it('upholds exclusivity under buggification (legal-rare paths forced)', async () => {
        await forEachSeed(10, 'buggy-', async (fx, seed) => {
          for (let i = 0; i < 4; i++) await fx.store.spawn(Q, `job-${i}`, '{}')

          const world = new SimWorld(fx.raw, seed)
          const buggify = seededBuggify(new Rng(`buggy-${seed}`), 0.3)
          const claimedBy = new Map<string, string[]>()
          for (const tick of ['tick-a', 'tick-b', 'tick-c']) {
            world.actor(tick, async (simDb) => {
              const actorStore = fx.storeOver(simDb, buggify)
              const claimed = await actorStore.claim(Q, tick, { leaseSeconds: 60, limit: 2 })
              claimedBy.set(
                tick,
                claimed.map((r) => r.runId),
              )
            })
          }
          await world.run()

          // Short claims mean coverage may be partial — the INVARIANT is
          // exclusivity: no run ever claimed by two ticks.
          const all = [...claimedBy.values()].flat()
          expect(new Set(all).size, `seed ${seed}: no double-claims`).toBe(all.length)
        })
      })
    })
  })
}

const WAKE_EVENT = 'go'
const WAKE_STEP = '$await:go'
const WAKE_NOW = 1_000_000
const WAKE_FIELDS = ['queue', 'event_name', 'status', 'step_name', 'timeout_at_ms'] as const
type WakeField = (typeof WAKE_FIELDS)[number]

interface WakeRow {
  queue: string
  event_name: string
  status: string
  step_name: string
  timeout_at_ms: number | null
}

interface WakeDeadline {
  label: string
  healthy: number | null
  corrupt: number | null
}

interface WakePark {
  state: string
  wake_event: string
  wake_step: string | null
  available_at_ms: number | null
}

interface WakeOwner {
  label: string
  state: string
  live: boolean
}

export interface WakeWitnessCase {
  label: string
  owner: WakeOwner
  park: WakePark
  rows: WakeRow[]
  preserveSplitRowEvidence?: boolean
}

const WAKE_DEADLINES: readonly WakeDeadline[] = [
  { label: 'untimed', healthy: null, corrupt: WAKE_NOW + 5_000 },
  { label: 'timed', healthy: WAKE_NOW + 30_000, corrupt: null },
]

const WAKE_OWNERS: readonly WakeOwner[] = [
  { label: 'live-owner', state: 'running', live: true },
  { label: 'terminal-owner', state: 'completed', live: false },
]

function healthyWakeRow(deadline: WakeDeadline): WakeRow {
  return {
    queue: Q,
    event_name: WAKE_EVENT,
    status: 'waiting',
    step_name: WAKE_STEP,
    timeout_at_ms: deadline.healthy,
  }
}

function corruptWakeRow(deadline: WakeDeadline, fields: readonly WakeField[]): WakeRow {
  const row = healthyWakeRow(deadline)
  const wrong: WakeRow = {
    queue: 'elsewhere',
    event_name: 'other-event',
    status: 'delivered',
    step_name: `${WAKE_STEP}#stale`,
    timeout_at_ms: deadline.corrupt,
  }
  for (const field of fields) Object.assign(row, { [field]: wrong[field] })
  return row
}

function wakeParks(deadline: WakeDeadline): Record<string, WakePark> {
  const parked = {
    wake_event: WAKE_EVENT,
    wake_step: WAKE_STEP,
    available_at_ms: deadline.healthy,
  }
  return {
    parked: { state: 'sleeping', ...parked },
    'other-event': { state: 'sleeping', ...parked, wake_event: 'other-event' },
    'legacy-null-step': { state: 'sleeping', ...parked, wake_step: null },
    timer: { state: 'sleeping', ...parked, available_at_ms: deadline.corrupt },
    running: { state: 'running', ...parked },
    pending: { state: 'pending', ...parked },
  }
}

function shouldWake(owner: WakeOwner, park: WakePark, rows: readonly WakeRow[]): boolean {
  if (!owner.live || park.state !== 'sleeping' || park.wake_event !== WAKE_EVENT) return false
  const matching = rows.filter(
    (row) =>
      row.queue === Q &&
      row.event_name === WAKE_EVENT &&
      row.status === 'waiting' &&
      row.timeout_at_ms === park.available_at_ms,
  )
  if (park.wake_step === null) return matching.length === 1
  return matching.some((row) => row.step_name === park.wake_step)
}

const WAKE_SUBSETS: WakeField[][] = Array.from({ length: 1 << WAKE_FIELDS.length }, (_, mask) =>
  WAKE_FIELDS.filter((_field, index) => mask & (1 << index)),
)

function wakeFieldName(fields: readonly WakeField[]): string {
  return fields.length === 0 ? 'healthy' : fields.join('+')
}

const WAKE_AXES = WAKE_DEADLINES.flatMap((deadline) =>
  WAKE_OWNERS.flatMap((owner) =>
    Object.entries(wakeParks(deadline)).map(([parkLabel, park]) => ({
      deadline,
      owner,
      parkLabel,
      park,
    })),
  ),
)

export const WAKE_SINGLE_CASES: readonly WakeWitnessCase[] = WAKE_AXES.flatMap(
  ({ deadline, owner, parkLabel, park }) =>
    WAKE_SUBSETS.map((fields) => ({
      label: `${deadline.label} / ${owner.label} / ${parkLabel} / ${wakeFieldName(fields)}`,
      owner,
      park,
      rows: [corruptWakeRow(deadline, fields)],
    })),
)

const WAKE_AT_STEP = WAKE_SUBSETS.filter((fields) => !fields.includes('step_name'))
// The exact step-only disagreement belongs to the dedicated historical case
// below. The general pair matrix keeps every other cross-row combination
// without duplicating that case or the legacy null-step ambiguity cases.
const WAKE_AT_OTHER = WAKE_SUBSETS.filter(
  (fields) => fields.includes('step_name') && fields.length > 1,
)

// Legacy parks have no step to correlate. Two otherwise identical matching
// registrations at different steps are therefore their own pair dimension:
// the scalar must decline to invent either step. Keeping this separate from
// WAKE_AT_OTHER keeps the legacy null-step cardinality rule explicit in the
// same correlated-witness surface.
const WAKE_LEGACY_AMBIGUITY_CASES: readonly WakeWitnessCase[] = WAKE_AXES.filter(
  ({ owner, park }) => owner.live && park.state === 'sleeping' && park.wake_step === null,
).map(({ deadline, owner, parkLabel, park }) => ({
  label: `${deadline.label} / ${owner.label} / ${parkLabel} / healthy | step_name`,
  owner,
  park,
  rows: [healthyWakeRow(deadline), corruptWakeRow(deadline, ['step_name'])],
}))

const WAKE_SPLIT_ROW_CASES: readonly WakeWitnessCase[] = WAKE_AXES.filter(
  ({ deadline, owner, parkLabel }) =>
    deadline.label === 'untimed' && owner.live && parkLabel === 'parked',
).map(({ deadline, owner, parkLabel, park }) => ({
  label: `${deadline.label} / ${owner.label} / ${parkLabel} / queue | step_name`,
  owner,
  park,
  rows: [corruptWakeRow(deadline, ['queue']), corruptWakeRow(deadline, ['step_name'])],
  preserveSplitRowEvidence: true,
}))

export const WAKE_PAIR_CASES: readonly WakeWitnessCase[] = [
  ...WAKE_AXES.flatMap(({ deadline, owner, parkLabel, park }) =>
    WAKE_AT_STEP.flatMap((left) =>
      WAKE_AT_OTHER.map((right) => ({
        label: `${deadline.label} / ${owner.label} / ${parkLabel} / ${wakeFieldName(left)} | ${wakeFieldName(right)}`,
        owner,
        park,
        rows: [corruptWakeRow(deadline, left), corruptWakeRow(deadline, right)],
      })),
    ),
  ),
  ...WAKE_SPLIT_ROW_CASES,
  ...WAKE_LEGACY_AMBIGUITY_CASES,
]

async function wakeWitnessWrote(
  fixture: StoreFixture,
  queue: string,
  owner: WakeOwner,
  park: WakePark,
  rows: readonly WakeRow[],
  preserveSplitRowEvidence = false,
): Promise<{
  wrote: boolean
  splitRowEvidence?: {
    state: unknown
    eventPayload: unknown
    priorViolationsPreserved: boolean
    firedEventViolation: boolean
  }
}> {
  const id = queue
  await fixture.raw.batch('setup', [
    {
      sql: `INSERT INTO tasks (task_id, queue, task_name, params, retry_strategy,
              max_attempts, cancellation, state, enqueue_at_ms, created_at_ms)
            VALUES (?, ?, 'job', '{}', '{"kind":"none"}', 3,
              '{"maxDurationSeconds":1}', ?, ?, ?)`,
      args: [id, queue, owner.state, WAKE_NOW, WAKE_NOW],
    },
    {
      sql: `INSERT INTO runs (run_id, queue, task_id, attempt, state, claim_gen, activated_gen,
              wake_event, wake_step, available_at_ms, created_at_ms)
            VALUES (?, ?, ?, 1, ?, 1, 1, ?, ?, ?, ?)`,
      args: [
        id,
        queue,
        id,
        park.state,
        park.wake_event,
        park.wake_step,
        park.available_at_ms,
        WAKE_NOW,
      ],
    },
    ...rows.map((row) => ({
      sql: `INSERT INTO waits (run_id, step_name, queue, task_id, event_name, status,
              timeout_at_ms, created_at_ms)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        id,
        row.step_name,
        row.queue === Q ? queue : row.queue,
        id,
        row.event_name,
        row.status,
        row.timeout_at_ms,
        WAKE_NOW,
      ],
    })),
  ])

  const snapshot = async (): Promise<string> => {
    const row = await readOne(
      fixture.raw,
      `SELECT state, available_at_ms, event_payload, wake_event, fence_stamp
         FROM runs WHERE run_id = ?`,
      [id],
    )
    if (!row) throw new Error('wake witness run vanished')
    return JSON.stringify(row)
  }

  const before = await snapshot()
  const priorViolations = preserveSplitRowEvidence
    ? await engineInvariantViolations(fixture.raw)
    : undefined
  await fixture.store.emitEvent(queue, WAKE_EVENT, '{"x":1}')
  const after = await snapshot()
  if (priorViolations === undefined) return { wrote: after !== before }

  const run = await readOne(fixture.raw, `SELECT state, event_payload FROM runs WHERE run_id = ?`, [
    id,
  ])
  const currentViolations = await engineInvariantViolations(fixture.raw)
  return {
    wrote: after !== before,
    splitRowEvidence: {
      state: run?.state,
      eventPayload: run?.event_payload,
      priorViolationsPreserved: priorViolations.every((violation) =>
        currentViolations.includes(violation),
      ),
      firedEventViolation: currentViolations.includes(
        `wait-for-fired-event: ${id}/${WAKE_STEP}#stale`,
      ),
    },
  }
}

export async function wakeWitnessDisagreements(
  makeFixture: StoreFixtureFactory,
  cases: readonly WakeWitnessCase[],
): Promise<string[]> {
  return withFixture(makeFixture, 'wake-witness', async (fixture) => {
    await fixture.admin.setFakeNowEpochMs(WAKE_NOW)
    const wrong: string[] = []
    for (const [index, testCase] of cases.entries()) {
      const observation = await wakeWitnessWrote(
        fixture,
        `${Q}-wake-${index}`,
        testCase.owner,
        testCase.park,
        testCase.rows,
        testCase.preserveSplitRowEvidence,
      )
      if (observation.wrote !== shouldWake(testCase.owner, testCase.park, testCase.rows)) {
        wrong.push(`${testCase.label}: woke=${observation.wrote}`)
      }
      if (
        testCase.preserveSplitRowEvidence &&
        (observation.splitRowEvidence?.state !== 'sleeping' ||
          observation.splitRowEvidence.eventPayload !== null ||
          !observation.splitRowEvidence.priorViolationsPreserved ||
          !observation.splitRowEvidence.firedEventViolation)
      ) {
        wrong.push(
          `${testCase.label}: split-row evidence=${JSON.stringify(observation.splitRowEvidence)}`,
        )
      }
    }
    return wrong
  })
}

export function wakeWitnessConformance(dialect: string, makeFixture: StoreFixtureFactory): void {
  describe(`wake witness conformance [${dialect}]`, () => {
    // The limit is set against the slowest CI runner observed, not a local figure. On
    // PostgreSQL this test took 37.9 to 58.8 seconds across main's ordinary CI runs and 96.9
    // on one slow runner, under the 120 seconds it had. MySQL runs in its own CI job under
    // this same limit and took 30.6 to 44.9. 300 is a bit over three times the worst case,
    // so a hung case still ends the test in five minutes. The limit stays a
    // numeric literal on purpose: given a named constant, the formatter stops hugging the
    // call and re-indents the whole body. BUILD.md's PR3.13 entry has the measurements.
    it('decides every park through one correlated wait witness', async () => {
      expect(
        {
          single: await wakeWitnessDisagreements(makeFixture, WAKE_SINGLE_CASES),
          pairs: await wakeWitnessDisagreements(makeFixture, WAKE_PAIR_CASES),
        },
        'mutation-verdict:behavior:emit-wake-one-witness',
      ).toEqual({ single: [], pairs: [] })
    }, 300_000)
  })
}

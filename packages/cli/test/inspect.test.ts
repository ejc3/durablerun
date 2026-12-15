import { createHash } from 'node:crypto'
import { DEFAULT_MAX_ATTEMPTS, type TaskFacts } from '@durablerun/core'
import { testIdSource } from '@durablerun/core/testing'
import { retention } from '@durablerun/store-libsql'
import { describe, expect, it } from 'vitest'
import { COMMANDS, usage } from '../src/commands.js'
import { factsView } from '../src/inspect.js'
import { userValue } from '../src/render.js'
import { parkedOnAnEvent } from './explain-seeds.js'
import {
  type CliDb,
  COMPLETED_KEY,
  NOW_MS,
  QUEUE,
  SENTINEL,
  claimActivated,
  openCliDb,
  recordingOpener,
  runCli,
  seedTasks,
} from './support.js'

/** An answer printed with --json. */
const parsed = (stdout: string) => JSON.parse(stdout) as Record<string, unknown>

/** Text no schema's check lets a state or a status hold. */
const ROGUE = `rogue-${SENTINEL}`

/**
 * A task's facts as the view is given them, holding the three stored texts every schema
 * checks. No row a store wrote holds another, so a case that needs one builds the facts.
 */
function factsHolding(
  stored: { task: string; run: string; wait: string },
  outcome: TaskFacts['outcome'] = { result: { state: 'pending' } },
): TaskFacts {
  return {
    nowMs: NOW_MS,
    fakeClock: true,
    task: {
      taskId: 't',
      queue: QUEUE,
      taskName: 'report',
      state: stored.task,
      attempts: 0,
      maxAttempts: DEFAULT_MAX_ATTEMPTS,
      infraRetries: 0,
      enqueueAtMs: NOW_MS,
      firstStartedAtMs: null,
      cancelAtMs: null,
      idempotencyKey: null,
      parentTaskId: null,
      sagaBegan: false,
    },
    outcome,
    runs: [
      {
        runId: 'r',
        queue: QUEUE,
        state: stored.run,
        attempt: 1,
        claimGen: 0,
        activatedGen: 0,
        relaunchCount: 0,
        claimExpiresAtMs: null,
        heartbeatAtMs: null,
        availableAtMs: NOW_MS,
        wakeEvent: null,
        wakeStep: null,
        startedAtMs: null,
        completedAtMs: null,
        failedAtMs: null,
      },
    ],
    waits: [
      {
        runId: 'r',
        stepName: 's',
        eventName: 'e',
        status: stored.wait,
        timeoutAtMs: null,
        createdAtMs: NOW_MS,
      },
    ],
    events: [],
    corrupt: [],
  }
}

/**
 * `inspect` on libSQL. cli-dialects.test.ts holds its answers equal on every selected
 * dialect, and the operator-reads conformance surface holds the facts themselves.
 */
describe('inspect on libSQL', () => {
  it('prints one snapshot of a task: its row, its outcome, its runs, its waits and the events they name', async () => {
    const db = await openCliDb('libsql', 'inspect-snapshot')
    try {
      const seeded = await seedTasks(db)
      const run = await runCli(['inspect', seeded.pending, '--queue', QUEUE, '--json'], db.env)
      expect(run.exit, run.stdout).toBe(0)
      const { dialect: _dialect, runs, ...answer } = parsed(run.stdout)
      expect(answer).toEqual({
        command: 'inspect',
        exit: 'done',
        queue: QUEUE,
        taskId: seeded.pending,
        databaseNowEpochMs: NOW_MS,
        fakeClock: true,
        task: {
          taskName: 'report',
          state: 'pending',
          attempts: 0,
          maxAttempts: DEFAULT_MAX_ATTEMPTS,
          infraRetries: 0,
          // The task was enqueued with a start an hour off.
          enqueueAtMs: NOW_MS + 3_600_000,
          firstStartedAtMs: null,
          cancelAtMs: null,
          idempotencyKey: null,
          parentTaskId: null,
          sagaBegan: false,
        },
        outcome: { state: 'pending' },
        waits: [],
        events: [],
        corrupt: [],
        notReadable: [],
      })
      expect(runs).toMatchObject([
        { state: 'pending', attempt: 1, claimGen: 0, availableAtMs: NOW_MS + 3_600_000 },
      ])
      // Human text names every field on a line of its own.
      const text = await runCli(['inspect', seeded.pending, '--queue', QUEUE], db.env)
      expect(text.exit).toBe(0)
      expect(text.stdout).toContain('  state: pending\n')
      expect(text.stdout).toContain('corrupt: (none)\n')
      expect(text.stdout).toContain('notReadable: (none)\n')
    } finally {
      await db.close()
    }
  })

  it('finds a task by its idempotency key, and prints the key as its length and sha256', async () => {
    const db = await openCliDb('libsql', 'inspect-key')
    try {
      const seeded = await seedTasks(db)
      const byId = await runCli(['inspect', seeded.completed, '--queue', QUEUE, '--json'], db.env)
      const byKey = await runCli(
        ['inspect', '--key', COMPLETED_KEY, '--queue', QUEUE, '--json'],
        db.env,
      )
      expect(byKey.exit, byKey.stdout).toBe(0)
      expect(byKey.stdout).toBe(byId.stdout)
      const task = parsed(byKey.stdout).task as Record<string, unknown>
      expect(task.idempotencyKey).toEqual({
        bytes: Buffer.byteLength(COMPLETED_KEY),
        sha256: createHash('sha256').update(COMPLETED_KEY).digest('hex'),
      })
      const revealed = await runCli(
        ['inspect', '--key', COMPLETED_KEY, '--queue', QUEUE, '--json', '--reveal'],
        db.env,
      )
      expect(
        (parsed(revealed.stdout).task as { idempotencyKey: { text?: string } }).idempotencyKey.text,
      ).toBe(COMPLETED_KEY)
    } finally {
      await db.close()
    }
  })

  it('exits 8 for a task or a key the queue does not hold, and does not print the key', async () => {
    const db = await openCliDb('libsql', 'inspect-absent')
    try {
      await seedTasks(db)
      const byId = await runCli(['inspect', 'no-such-task', '--queue', QUEUE, '--json'], db.env)
      expect({ exit: byId.exit, error: parsed(byId.stdout).error }).toEqual({
        exit: 8,
        error: { kind: 'not-found', message: `no task no-such-task in queue ${QUEUE}` },
      })
      for (const extra of [[], ['--reveal']]) {
        const byKey = await runCli(
          ['inspect', '--key', `absent-${SENTINEL}`, '--queue', QUEUE, '--json', ...extra],
          db.env,
        )
        expect({ exit: byKey.exit, printed: byKey.stdout.includes(SENTINEL) }).toEqual({
          exit: 8,
          printed: false,
        })
      }
      // An answer that read nothing prints on stderr in text, and nothing on stdout.
      const text = await runCli(['inspect', 'no-such-task', '--queue', QUEUE], db.env)
      expect({
        exit: text.exit,
        stdout: text.stdout,
        said: text.stderr.includes(`no task no-such-task in queue ${QUEUE}`),
      }).toEqual({ exit: 8, stdout: '', said: true })
      // The key finds a task of its own queue alone.
      const elsewhere = await runCli(
        ['inspect', '--key', COMPLETED_KEY, '--queue', 'another-queue', '--json'],
        db.env,
      )
      expect(elsewhere.exit).toBe(8)
    } finally {
      await db.close()
    }
  })

  it('exits 8 for a task whose unit a purge took, by its id and by its key, as for a task that never existed', async () => {
    // The test calls the store's retention port itself, a window after the seeded task
    // completed.
    const db = await openCliDb('libsql', 'inspect-purged')
    try {
      const seeded = await seedTasks(db)
      const byId = ['inspect', seeded.completed, '--queue', QUEUE, '--json']
      const byKey = ['inspect', '--key', COMPLETED_KEY, '--queue', QUEUE, '--json']
      const before = [await runCli(byId, db.env), await runCli(byKey, db.env)]
      await db.admin.setFakeNowEpochMs(NOW_MS + 3_600_000)
      const purged = await retention(db.raw, testIdSource('inspect-purged-purge')).purgeUnit(
        QUEUE,
        { taskId: seeded.completed, idempotencyKey: COMPLETED_KEY },
        { completedSeconds: 3_600, cancelledSeconds: 3_600 },
      )
      const after = [
        await runCli(byId, db.env),
        await runCli(byKey, db.env),
        await runCli(['explain', seeded.completed, '--queue', QUEUE, '--json'], db.env),
      ]
      expect({
        before: before.map(({ exit }) => exit),
        purged: purged?.rows.tasks,
        after: after.map(({ exit }) => exit),
        error: parsed(after[0]?.stdout ?? '{}').error,
        printedTheKey: after.some(({ stdout }) => stdout.includes(SENTINEL)),
      }).toEqual({
        before: [0, 0],
        purged: 1,
        after: [8, 8, 8],
        error: { kind: 'not-found', message: `no task ${seeded.completed} in queue ${QUEUE}` },
        printedTheKey: false,
      })
    } finally {
      await db.close()
    }
  })

  it('prints a corrupt row where it stands and exits 10, so a script does not read it as a clean answer', async () => {
    const db = await openCliDb('libsql', 'inspect-corrupt')
    try {
      const seeded = await seedTasks(db)
      const clean = parsed(
        (await runCli(['inspect', seeded.pending, '--queue', QUEUE, '--json'], db.env)).stdout,
      )
      // Fixture-built: a claim generation no engine path writes.
      await db.raw.batch('fixture:corrupt', [
        { sql: 'UPDATE runs SET claim_gen = -3 WHERE task_id = ?', args: [seeded.pending] },
      ])
      const run = await runCli(['inspect', seeded.pending, '--queue', QUEUE, '--json'], db.env)
      const answer = parsed(run.stdout)
      const [cleanRun] = clean.runs as Record<string, unknown>[]
      expect(
        {
          exit: run.exit,
          named: answer.exit,
          corrupt: answer.corrupt,
          notReadable: answer.notReadable,
          runs: answer.runs,
        },
        'mutation-verdict:behavior:cli-inspect-exits-10-for-a-corrupt-row',
      ).toEqual({
        exit: 10,
        named: 'unreadable',
        corrupt: [
          {
            field: 'runs.claim_gen',
            runId: cleanRun?.runId,
            reason: 'out-of-range',
            stored: 'number',
            value: '-3',
          },
        ],
        // The list the exit is read from names the same field of the same run.
        notReadable: [{ field: 'runs.claim_gen', runId: cleanRun?.runId }],
        // Every other fact prints as it did, and the corrupt one reads as null.
        runs: [{ ...cleanRun, claimGen: null }],
      })
      expect({ ...answer, exit: 'done', corrupt: [], notReadable: [], runs: clean.runs }).toEqual(
        clean,
      )
    } finally {
      await db.close()
    }
  })

  it('prints the snapshot on stdout in text as it does with --json, whatever it exits with', async () => {
    const db = await openCliDb('libsql', 'inspect-corrupt-text')
    try {
      const seeded = await seedTasks(db)
      // Fixture-built: a claim generation no engine path writes.
      await db.raw.batch('fixture:corrupt', [
        { sql: 'UPDATE runs SET claim_gen = -3 WHERE task_id = ?', args: [seeded.pending] },
      ])
      const run = await runCli(['inspect', seeded.pending, '--queue', QUEUE], db.env)
      expect(
        {
          exit: run.exit,
          stderr: run.stderr,
          theTask: run.stdout.includes('  state: pending\n'),
          theCorruptField: run.stdout.includes('runs.claim_gen'),
        },
        'mutation-verdict:behavior:cli-inspect-prints-a-snapshot-on-stdout',
      ).toEqual({ exit: 10, stderr: '', theTask: true, theCorruptField: true })
    } finally {
      await db.close()
    }
  })

  it("prints a state or a status that is not one of the engine's own as a hidden value unless --reveal", () => {
    // Every schema checks these columns, so no row a store wrote holds such a value, and the
    // view is given the facts directly.
    const rogue = ROGUE
    const facts = factsHolding(
      { task: rogue, run: rogue, wait: rogue },
      { refused: `task t has unknown state ${rogue}` },
    )
    const shown = (given: TaskFacts, reveal: boolean) => {
      const view = factsView(given, {}, reveal) as unknown as {
        task: { state: unknown }
        runs: { state: unknown }[]
        waits: { status: unknown }[]
      }
      return { task: view.task.state, run: view.runs[0]?.state, wait: view.waits[0]?.status }
    }
    const hidden = userValue(rogue, false)
    expect(
      shown(facts, false),
      'mutation-verdict:behavior:cli-inspect-hides-an-unknown-state',
    ).toEqual({ task: hidden, run: hidden, wait: hidden })
    expect(JSON.stringify(hidden)).not.toContain(SENTINEL)
    const revealed = userValue(rogue, true)
    expect(shown(facts, true)).toEqual({ task: revealed, run: revealed, wait: revealed })
    // One of the engine's own prints as it is.
    const known: TaskFacts = {
      ...facts,
      task: { ...facts.task, state: 'cancelled' },
      runs: facts.runs.map((run) => ({ ...run, state: 'sleeping' })),
      waits: facts.waits.map((wait) => ({ ...wait, status: 'delivered' })),
    }
    expect(shown(known, false)).toEqual({ task: 'cancelled', run: 'sleeping', wait: 'delivered' })
  })

  /**
   * A stored text the schema's check refuses, planted in one column of a task's rows. The
   * check is set aside for the one statement that plants it.
   */
  const plantRogue = (db: CliDb, table: 'runs' | 'waits', column: string, taskId: string) =>
    db.raw.batch('fixture:rogue', [
      { sql: 'PRAGMA ignore_check_constraints = ON', args: [] },
      { sql: `UPDATE ${table} SET ${column} = 'rogue-text' WHERE task_id = ?`, args: [taskId] },
      { sql: 'PRAGMA ignore_check_constraints = OFF', args: [] },
    ])

  /**
   * What `inspect` answers of a task before the plant and after it, and the id of the
   * task's one run, which the answer before the plant names.
   */
  async function inspectedAround(db: CliDb, taskId: string, plant: () => Promise<unknown>) {
    let runId: unknown
    const asked = async () => {
      const run = await runCli(['inspect', taskId, '--queue', QUEUE, '--json'], db.env)
      const { exit: named, outcome, corrupt, notReadable, runs } = parsed(run.stdout)
      runId ??= (runs as { runId: unknown }[])[0]?.runId
      return { exit: run.exit, named, outcome, corrupt, notReadable }
    }
    const before = await asked()
    await plant()
    return { before, after: await asked(), runId }
  }

  it("exits 10 for a run's state that is not one of the engine's own, and names the run", async () => {
    const db = await openCliDb('libsql', 'inspect-rogue-state')
    try {
      const seeded = await seedTasks(db)
      const readable = { outcome: { state: 'pending' }, corrupt: [] }
      const { before, after, runId } = await inspectedAround(db, seeded.pending, () =>
        plantRogue(db, 'runs', 'state', seeded.pending),
      )
      expect(typeof runId).toBe('string')
      expect(
        { before, after },
        'mutation-verdict:behavior:cli-inspect-exits-10-for-an-unknown-run-state',
      ).toEqual({
        before: { ...readable, exit: 0, named: 'done', notReadable: [] },
        after: {
          ...readable,
          exit: 10,
          named: 'unreadable',
          notReadable: [{ field: 'runs.state', runId }],
        },
      })
    } finally {
      await db.close()
    }
  })

  it("exits 10 for a wait's status that is not one of the engine's own, and names the wait", async () => {
    const db = await openCliDb('libsql', 'inspect-rogue-status')
    try {
      const taskId = await parkedOnAnEvent(db, null)
      const readable = { outcome: { state: 'sleeping' }, corrupt: [] }
      const { before, after, runId } = await inspectedAround(db, taskId, () =>
        plantRogue(db, 'waits', 'status', taskId),
      )
      expect(typeof runId).toBe('string')
      expect(
        { before, after },
        'mutation-verdict:behavior:cli-inspect-exits-10-for-an-unknown-wait-status',
      ).toEqual({
        before: { ...readable, exit: 0, named: 'done', notReadable: [] },
        after: {
          ...readable,
          exit: 10,
          named: 'unreadable',
          notReadable: [{ field: 'waits.status', runId, stepName: 'approve' }],
        },
      })
    } finally {
      await db.close()
    }
  })

  it('takes a task id or --key, one of them and not both, and refuses each other line before a store opens', async () => {
    expect(usage(COMMANDS.inspect)).toBe(
      'inspect (<taskId> | --key <K>) [--json] --queue <Q> [--reveal]',
    )
    // A pair that names a flag the command does not have is refused, never dropped.
    expect(() =>
      usage({ ...COMMANDS.inspect, alternative: { positional: 'taskId', flag: 'kye' } }),
    ).toThrow(/its alternative must name one of its arguments and one of its string flags/)
    const { opener, sent } = recordingOpener()
    for (const argv of [
      ['inspect', '--queue', QUEUE],
      ['inspect', 'a-task', '--key', 'a-key', '--queue', QUEUE],
      ['inspect', 'a-task', 'another-task', '--queue', QUEUE],
      ['inspect', 'a-task'],
    ]) {
      const run = await runCli([...argv, '--json'], { DURABLERUN_STORE_URL: ':memory:' }, opener)
      expect({ argv: argv.length, exit: run.exit, error: parsed(run.stdout).error }).toMatchObject({
        argv: argv.length,
        exit: 2,
        error: { kind: 'usage' },
      })
    }
    expect(sent()).toEqual([])
  })

  it("prints the parent a child's key names, and the key itself as its length and sha256", async () => {
    const db = await openCliDb('libsql', 'inspect-child')
    try {
      const parent = await db.store.spawn(QUEUE, 'parent', '{}')
      const run = await claimActivated(db, 'w-parent', parent.taskId)
      const child = await db.store.spawn(QUEUE, 'child', '{}', {
        childOf: {
          parentQueue: QUEUE,
          parentTaskId: parent.taskId,
          runId: run.runId,
          claimToken: run.claimToken,
          replayKey: 'charge-card',
        },
      })
      const answer = parsed(
        (await runCli(['inspect', child.taskId, '--queue', QUEUE, '--json'], db.env)).stdout,
      )
      expect(answer.task).toMatchObject({
        taskName: 'child',
        parentTaskId: parent.taskId,
        idempotencyKey: {
          bytes: expect.any(Number),
          sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        },
      })
      expect(JSON.stringify(answer.task)).not.toContain('charge-card')
    } finally {
      await db.close()
    }
  })
})

import {
  PermanentStoreError,
  QUEUE_TABLES,
  type SqlExecutor,
  type SqlResult,
  StoreUnavailableError,
} from '@durablerun/core'
import { testIdSource } from '@durablerun/core/testing'
import { describe, expect, it } from 'vitest'
import { COMMANDS, NOT_SENT_BY_SELFTEST } from '../src/commands.js'
import { exitCode } from '../src/exit.js'
import { type OpenedStore, type StoreOpener, openStore, storeTarget } from '../src/open-store.js'
import { userValue } from '../src/render.js'
import { SELFTEST_TASK } from '../src/selftest.js'
import {
  type CliDb,
  type JsonAnswer,
  OWN_QUEUE,
  QUEUE,
  SELECTED,
  STORE_COMMANDS,
  changedBy,
  faulting,
  onDb,
  openCliDb,
  openerWrapping,
  recordingOpener,
  rowsByQueue,
  runCli,
  seedTasks,
  writeFlags,
} from './support.js'

/**
 * Exit test line 44's `selftest`: it sends every batch a command of this CLI sends, to a
 * queue of its own, and says what each call answered. The cases hold what it sends to the
 * command table, what it leaves to the database, each refusal to having written nothing,
 * and each check of an answer to a store that answers otherwise.
 */

const line = (db: Pick<CliDb, 'target'>, queue = OWN_QUEUE): string[] => [
  'selftest',
  '--queue',
  queue,
  '--target',
  db.target,
  '--json',
]

interface Step {
  readonly call: string
  readonly labels: readonly string[]
  readonly result: string
  readonly found?: string
  readonly failedAt?: string
}

type Report = JsonAnswer & {
  readonly passed?: boolean
  readonly steps?: readonly Step[]
  readonly labels?: Readonly<Record<string, string>>
  readonly notSent?: Readonly<Record<string, string>>
}

const report = (stdout: string): Report => JSON.parse(stdout) as Report

/** Every batch label selftest declares. */
const DECLARED = COMMANDS.selftest.ports.flatMap((port) => port.labels)

/** Another queue of the same database, which holds nothing. */
const ELSEWHERE = 'a-queue-nobody-wrote-to'

/**
 * A store whose one call answers of another queue, which holds nothing, where selftest
 * asked of its own: a write lands there, and a read answers what an empty queue answers.
 * The clock is of no queue, so it answers no instant at all.
 */
const answeringOfAnotherQueue =
  (call: string): StoreOpener =>
  async (url, token, ids, options) => {
    const store = await openStore(url, token, ids, options)
    if (call === 'admin.nowEpochMs') {
      // The read is sent, as every step's call is, and what it answered is thrown away.
      const answersNoInstant = async (): Promise<number> => {
        await store.admin.nowEpochMs()
        return Number.NaN
      }
      return { ...store, admin: { ...store.admin, nowEpochMs: answersNoInstant } }
    }
    const [port, method] = call.split('.') as ['scheduler' | 'operator' | 'retention', string]
    const real = store[port] as unknown as Record<
      string,
      (queue: string, ...rest: unknown[]) => unknown
    >
    const moved = (_queue: string, ...rest: unknown[]) => real[method]?.(ELSEWHERE, ...rest)
    return { ...store, [port]: { ...real, [method]: moved } } as OpenedStore
  }

/**
 * The calls whose answer of the queue selftest wrote is the answer of an empty queue: what
 * would tell the two apart is a run a worker claimed, or a unit a window old, and selftest
 * makes neither. Of these it shows that the database takes the batch and answers nothing.
 */
const ANSWERS_AS_AN_EMPTY_QUEUE: readonly string[] = [
  'scheduler.getCheckpoints',
  'operator.eventWaiters',
  'scheduler.retryTask',
  'retention.purgeCandidates',
  'retention.purgeUnit',
]

/**
 * The two reads whose answer shows at the step of another call, because that step reads
 * the state its write left through them. Every other call shows at a step of its own.
 */
const SHOWS_AT: Readonly<Record<string, string>> = {
  'operator.taskIdByKey': 'scheduler.spawn',
  'operator.eventState': 'scheduler.emitEvent',
}

describe('what selftest sends', () => {
  it('declares every batch label a store command declares, or names it with the reason it is not sent', () => {
    const named = Object.keys(NOT_SENT_BY_SELFTEST)
    const others = STORE_COMMANDS.filter((spec) => spec.verb !== 'selftest')
    for (const spec of others) {
      for (const label of spec.ports.flatMap((port) => port.labels)) {
        expect(
          { verb: spec.verb, label, held: DECLARED.includes(label) || named.includes(label) },
          'mutation-verdict:behavior:cli-selftest-declares-or-names-every-label',
        ).toEqual({ verb: spec.verb, label, held: true })
      }
    }
    // A label is sent or it is not, and one it names as not sent is a label of another command.
    const elsewhere = others.flatMap((spec) => spec.ports.flatMap((port) => port.labels))
    for (const label of named) {
      expect({
        label,
        declared: DECLARED.includes(label),
        ofACommand: elsewhere.includes(label),
      }).toEqual({ label, declared: false, ofACommand: true })
    }
    for (const reason of Object.values(NOT_SENT_BY_SELFTEST)) expect(reason).not.toBe('')
    expect(COMMANDS.selftest.repeat).toBe('fresh-queue')
  })

  for (const dialect of SELECTED) {
    it(`[${dialect}] passes by the database's own clock: a step for every call it declares, every label ok, and the rest of the database as it was`, async () => {
      const db = await openCliDb(dialect, 'selftest-passes')
      try {
        await seedTasks(db)
        await db.admin.setFakeNowEpochMs(null)
        const before = await db.dump()
        const run = await runCli(line(db), db.env)
        expect(run.exit, run.stdout).toBe(0)
        const answer = report(run.stdout)
        expect(answer).toMatchObject({
          queue: OWN_QUEUE,
          taskName: SELFTEST_TASK,
          passed: true,
          notSent: NOT_SENT_BY_SELFTEST,
        })
        const steps = answer.steps ?? []
        expect(steps.filter((step) => step.result !== 'ok')).toEqual([])
        expect([...new Set(steps.map((step) => step.call))].sort()).toEqual(
          COMMANDS.selftest.ports.map((port) => port.call).sort(),
        )
        expect(answer.labels).toEqual(Object.fromEntries(DECLARED.map((label) => [label, 'ok'])))
        // What it leaves: two tasks, their runs and three events in its own queue, so it
        // deleted none of them, and every other row as it was. PostgreSQL holds one row more
        // there, the lock an emit takes on its event's name.
        const after = rowsByQueue(await db.dump(), OWN_QUEUE)
        expect(after.elsewhere).toEqual(rowsByQueue(before, OWN_QUEUE).elsewhere)
        const tables = after.ofTheQueue.map((row) => row.slice(0, row.indexOf(' ')))
        expect(
          tables.filter((table) => (QUEUE_TABLES as readonly string[]).includes(table)),
        ).toEqual(['events', 'events', 'events', 'runs', 'runs', 'tasks', 'tasks'])
      } finally {
        await db.close()
      }
    }, 120_000)
  }

  it('prints the same report as text, on stdout', () =>
    onDb('selftest-text', async (db) => {
      const run = await runCli(
        line(db).filter((word) => word !== '--json'),
        db.env,
      )
      expect({ exit: run.exit, stderr: run.stderr }).toEqual({ exit: 0, stderr: '' })
      expect(run.stdout).toContain('passed: true')
      for (const label of DECLARED) expect(run.stdout).toContain(`${label}: ok`)
      for (const label of Object.keys(NOT_SENT_BY_SELFTEST)) expect(run.stdout).toContain(label)
    }))
})

describe('what selftest refuses, having written nothing', () => {
  it('refuses a queue that holds a row with exit 2, prints the counts, and sends only reads', () =>
    onDb('selftest-not-empty', async (db) => {
      await seedTasks(db)
      const recording = recordingOpener()
      const { out: run, unchanged } = await changedBy(db, () =>
        runCli(['selftest', ...writeFlags(db), '--json'], db.env, recording.opener),
      )
      const answer = report(run.stdout)
      expect(
        { exit: run.exit, kind: answer.error?.kind, unchanged },
        'mutation-verdict:behavior:cli-selftest-refuses-a-queue-that-holds-rows',
      ).toEqual({ exit: exitCode('usage'), kind: 'queue-not-empty', unchanged: true })
      expect(recording.sent().map((batch) => batch.mode)).toEqual(['read', 'read'])
      expect(answer).toMatchObject({ queue: QUEUE, tables: { tasks: { count: 4 } } })
    }))

  it("refuses a database below the build's schema version with exit 5, at a version its reads accept, and changes nothing", async () => {
    const db = await openCliDb('libsql', 'selftest-older', 5)
    try {
      const { out: run, unchanged } = await changedBy(db, () => runCli(line(db), db.env))
      const answer = report(run.stdout)
      expect(
        { exit: run.exit, recorded: answer.recordedSchemaVersion, unchanged },
        'mutation-verdict:behavior:cli-selftest-refuses-a-schema-that-is-not-the-builds',
      ).toEqual({ exit: exitCode('schema'), recorded: 5, unchanged: true })
      expect(answer.error?.message).toContain('migrate the branch or the snapshot first')
    } finally {
      await db.close()
    }
  })
})

/** A store that refuses the batch it is sent at one place of the run, counted from 0, and takes every other. */
const refusingTheBatchAt =
  (place: number) =>
  (real: SqlExecutor): SqlExecutor => {
    let sent = 0
    return {
      batch: (label, statements, control) =>
        sent++ === place
          ? Promise.reject(new PermanentStoreError(`the store refuses '${label}'`))
          : real.batch(label, statements, control),
    }
  }

describe('the record of what a command sent', () => {
  it('is kept for selftest alone: every other command that opens a store asks the opener for none', async () => {
    // A line each command's parser takes, made from the command table: a word for each
    // argument and for each flag it requires. The opener notes what it is asked and opens
    // nothing, so no value of the line is read.
    const url = 'file:/a-directory-that-is-not-there/db.sqlite'
    const target = await storeTarget(url)
    const asked: Record<string, boolean> = {}
    for (const spec of STORE_COMMANDS) {
      const flags = Object.entries(spec.flags).flatMap(([name, flag]) =>
        flag.required !== true
          ? []
          : flag.type === 'boolean'
            ? [`--${name}`]
            : [`--${name}`, name === 'target' ? target : 'a-word'],
      )
      const opener: StoreOpener = async (_url, _token, _ids, options = {}) => {
        asked[spec.verb] = options.keepsWhatIsSent === true
        throw new StoreUnavailableError('nothing is opened here')
      }
      const run = await runCli(
        [spec.verb, ...spec.positionals.map(() => 'a-word'), ...flags],
        { DURABLERUN_STORE_URL: url },
        opener,
      )
      expect({ verb: spec.verb, exit: run.exit }).toEqual({
        verb: spec.verb,
        exit: exitCode('unavailable'),
      })
    }
    expect(asked, 'mutation-verdict:behavior:cli-keeps-what-is-sent-for-selftest-alone').toEqual(
      Object.fromEntries(STORE_COMMANDS.map(({ verb }) => [verb, verb === 'selftest'])),
    )
    expect(Object.keys(asked).length).toBeGreaterThan(10)
  })

  it('is what selftest reads its labels from, so an opener that keeps none fails the run at its first step, where it would pass with every label not sent', () =>
    onDb('selftest-no-record', async (db) => {
      const keepingNone: StoreOpener = (url, token, ids, options = {}) =>
        openStore(url, token, ids, { ...options, keepsWhatIsSent: false })
      const run = await runCli(line(db), db.env, keepingNone)
      const kept = await runCli(line(db, 'another-queue'), db.env)
      const answer = report(run.stdout)
      expect(
        {
          exit: run.exit,
          passed: answer.passed,
          steps: (answer.steps ?? []).map((step) => step.result).slice(0, 2),
          error: answer.error,
          // The same command with the record kept, on a queue of its own, passes.
          withTheRecord: [kept.exit, report(kept.stdout).passed],
        },
        'mutation-verdict:behavior:cli-selftest-fails-over-a-store-that-kept-no-record',
      ).toEqual({
        exit: exitCode('internal'),
        passed: false,
        steps: ['failed', 'not-run'],
        error: {
          kind: 'internal',
          message:
            'the store kept no record of the batches a step sent, so selftest cannot say what any label answered. This is a defect of the CLI',
        },
        withTheRecord: [0, true],
      })
    }))

  it('is not asked of a step that threw before it sent anything: the run ends as that error does, with the words of the error, over a store that keeps its record', () =>
    onDb('selftest-threw-before-sending', async (db) => {
      const refusing: StoreOpener = async (url, token, ids, options) => {
        const opened = await openStore(url, token, ids, options)
        const spawn = () => Promise.reject(new StoreUnavailableError('nothing was sent'))
        return { ...opened, scheduler: { ...opened.scheduler, spawn } }
      }
      const run = await runCli([...line(db), '--reveal'], db.env, refusing)
      const answer = report(run.stdout)
      expect({
        exit: run.exit,
        result: (answer.steps ?? []).find((step) => step.result !== 'ok')?.result,
        kind: answer.error?.kind,
        words: (answer.error?.message ?? run.stdout).includes('nothing was sent'),
      }).toEqual({
        exit: exitCode('unavailable'),
        result: 'failed',
        kind: 'store-unavailable',
        words: true,
      })
    }))
})

describe('what selftest says of a store that refuses one batch', () => {
  it('prints each label by what was sent, for every label it sends: the label the store refused as failed, the labels answered before it as ok, and the rest as not-run', async () => {
    // The batches of a run nothing fails, in the order they are sent.
    const order: string[] = []
    await onDb('selftest-label-order', async (db) => {
      const recording = recordingOpener()
      expect((await runCli(line(db), db.env, recording.opener)).exit).toBe(0)
      order.push(...recording.sent().map((batch) => batch.label))
    })
    const labels = [...new Set(DECLARED)]
    expect(labels.filter((label) => !order.includes(label))).toEqual([])
    // A step sends more batches than its call's, and a label is sent more than once: the
    // state a call left is read under the label of another call.
    expect(order.length).toBeGreaterThan(labels.length + 10)
    // Every batch of the run is refused in turn, a label's later sendings too, and what
    // each run printed otherwise is listed whole.
    const differed: unknown[] = []
    for (const [place, refused] of order.entries()) {
      await onDb(`selftest-refuses-${place}`, async (db) => {
        const run = await runCli(line(db), db.env, openerWrapping(refusingTheBatchAt(place)))
        const answer = report(run.stdout)
        const answered = new Set(order.slice(0, place))
        const expected = Object.fromEntries(
          labels.map((label) => [
            label,
            label === refused ? 'failed' : answered.has(label) ? 'ok' : 'not-run',
          ]),
        )
        const printed = answer.labels ?? {}
        // The step that was running names the label that failed, which need not be its own.
        const failedAt = (answer.steps ?? [])
          .filter((step) => step.result === 'failed')
          .map((step) => step.failedAt)
        const wrong = labels.filter((label) => printed[label] !== expected[label])
        if (
          wrong.length > 0 ||
          run.exit !== exitCode('permanent') ||
          failedAt.length !== 1 ||
          failedAt[0] !== refused
        ) {
          differed.push({
            place,
            refused,
            exit: run.exit,
            failedAt,
            wrong: Object.fromEntries(wrong.map((label) => [label, printed[label] ?? null])),
          })
        }
      })
    }
    expect(
      differed,
      'mutation-verdict:behavior:cli-selftest-prints-a-label-by-what-was-sent',
    ).toEqual([])
  }, 600_000)
})

/** A text no row of the engine holds, planted in an answer. */
const BOGUS = 'bogus-7f3a'

/**
 * The ways an answer is bent into one the store's decoders, or the checks of a batch's
 * shape, may refuse: every text of every row replaced, every value null, no row at all,
 * and one result too few.
 */
const BENT: Readonly<Record<string, (results: SqlResult[]) => SqlResult[]>> = {
  'every text replaced': (results) =>
    results.map((result) => ({
      ...result,
      rows: result.rows.map((row) =>
        Object.fromEntries(
          Object.entries(row).map(([column, value]) => [
            column,
            typeof value === 'string' ? BOGUS : value,
          ]),
        ),
      ),
    })),
  'every value null': (results) =>
    results.map((result) => ({
      ...result,
      rows: result.rows.map((row) =>
        Object.fromEntries(Object.keys(row).map((column) => [column, null])),
      ),
    })),
  'no row': (results) => results.map(() => ({ rows: [], rowsAffected: 0 })),
  'one result too few': (results) => results.slice(0, -1),
}

/** A store that takes every batch and bends the answer to one label. */
const answering =
  (label: string, bend: (results: SqlResult[]) => SqlResult[]) =>
  (real: SqlExecutor): SqlExecutor => ({
    batch: async (sent, statements, control) => {
      const results = await real.batch(sent, statements, control)
      return sent === label ? bend(results) : results
    },
  })

describe('what selftest says of a database whose answer cannot be read', () => {
  it('exits 11 and never 1 when the database answers a row the decoders refuse: the step is unexpected, the label is the one that was answered, and the row prints only with --reveal', () =>
    onDb('selftest-refused-row', async (db) => {
      // A task's outcome answered with a state that is not the engine's own.
      const everyTextReplaced = BENT['every text replaced']
      if (everyTextReplaced === undefined) throw new Error('no such bend')
      const opener = openerWrapping(answering('task-result', everyTextReplaced))
      const run = await runCli(line(db), db.env, opener)
      const answer = report(run.stdout)
      const at = (answer.steps ?? []).find((step) => step.result !== 'ok')
      expect(
        {
          exit: run.exit,
          result: at?.result,
          label: answer.labels?.['task-result'],
          failed: Object.values(answer.labels ?? {}).filter((result) => result === 'failed'),
          saysTheLabel: at?.found?.includes('task-result'),
          printsTheRow: `${run.stdout}${run.stderr}`.includes(BOGUS),
        },
        'mutation-verdict:behavior:cli-selftest-reads-a-refused-row-as-an-answer',
      ).toEqual({
        exit: exitCode('failed'),
        result: 'unexpected',
        label: 'unexpected',
        failed: [],
        saysTheLabel: true,
        printsTheRow: false,
      })
      // With --reveal the decoder's own words print, and they quote the row.
      const revealed = await runCli(
        [...line(db, `${OWN_QUEUE}-revealed`), '--reveal'],
        db.env,
        opener,
        testIdSource('selftest-revealed'),
      )
      expect({ exit: revealed.exit, printsTheRow: revealed.stdout.includes(BOGUS) }).toEqual({
        exit: exitCode('failed'),
        printsTheRow: true,
      })
    }))

  it("names the label of a schema version the store refuses after the batch was answered: the step failed there, the label is not ok, and the exit is the schema's", () =>
    onDb('selftest-refused-version', async (db) => {
      const everyValueNull = BENT['every value null']
      if (everyValueNull === undefined) throw new Error('no such bend')
      const run = await runCli(
        line(db),
        db.env,
        openerWrapping(answering('migrate:version', everyValueNull)),
      )
      const answer = report(run.stdout)
      const { 'migrate:version': version, ...others } = answer.labels ?? {}
      expect(
        {
          exit: run.exit,
          steps: (answer.steps ?? [])
            .filter((step) => step.result !== 'not-run')
            .map(({ call, result, failedAt }) => ({ call, result, failedAt })),
          version,
          others: [...new Set(Object.values(others))],
        },
        'mutation-verdict:behavior:cli-selftest-names-the-labels-a-step-that-failed-was-answered-under',
      ).toEqual({
        exit: exitCode('schema'),
        steps: [{ call: 'admin.schemaVersion', result: 'failed', failedAt: 'migrate:version' }],
        version: 'unexpected',
        others: ['not-run'],
      })
    }))

  it('prints a state a row stores that is not one of the engine only with --reveal, as a hidden value prints: the state of the task, of its run, and the one the guards read', async () => {
    // The stored state alone is bent, in the one result of the read that holds it.
    const stateBent =
      (index: number) =>
      (results: SqlResult[]): SqlResult[] =>
        results.map((result, at) =>
          at === index
            ? { ...result, rows: result.rows.map((row) => ({ ...row, state: BOGUS })) }
            : result,
        )
    const hidden = JSON.stringify(userValue(BOGUS, false))
    const revealed = JSON.stringify(userValue(BOGUS, true))
    for (const [label, index, call] of [
      ['task-facts', 0, 'operator.taskFacts'],
      ['task-facts', 1, 'operator.taskFacts'],
      ['task-admission', 1, 'operator.taskAdmission'],
    ] as const) {
      await onDb(`selftest-state-${label}-${index}`, async (db) => {
        const opener = openerWrapping(answering(label, stateBent(index)))
        const run = await runCli(line(db), db.env, opener)
        const at = (report(run.stdout).steps ?? []).find((step) => step.result !== 'ok')
        expect(
          {
            label,
            index,
            exit: run.exit,
            call: at?.call,
            result: at?.result,
            printsTheState: `${run.stdout}${run.stderr}`.includes(BOGUS),
            printsItHidden: at?.found?.includes(hidden),
          },
          'mutation-verdict:behavior:cli-selftest-prints-a-stored-state-as-any-command-does',
        ).toEqual({
          label,
          index,
          exit: exitCode('failed'),
          call,
          result: 'unexpected',
          printsTheState: false,
          printsItHidden: true,
        })
        const shown = await runCli(
          [...line(db, `${OWN_QUEUE}-revealed`), '--reveal'],
          db.env,
          opener,
          testIdSource('selftest-state-revealed'),
        )
        const there = (report(shown.stdout).steps ?? []).find((step) => step.result !== 'ok')
        expect({ exit: shown.exit, printsItRevealed: there?.found?.includes(revealed) }).toEqual({
          exit: exitCode('failed'),
          printsItRevealed: true,
        })
      })
    }
  })

  it('exits as a defect of the CLI for no answer of the database: every label it sends, bent four ways, ends the run as passed, as refused, or as answered otherwise', async () => {
    const labels = [...new Set(DECLARED)]
    const exits = new Map<number, number>()
    const internal: string[] = []
    const printedOk: string[] = []
    const printedTheText: string[] = []
    /** What the step said it found when the read of a task by its key was bent, by the bend. */
    const byKey: Record<string, string | undefined> = {}
    for (const label of labels) {
      for (const [how, bend] of Object.entries(BENT)) {
        await onDb(`selftest-bent-${label}-${how}`, async (db) => {
          const run = await runCli(line(db), db.env, openerWrapping(answering(label, bend)))
          exits.set(run.exit, (exits.get(run.exit) ?? 0) + 1)
          // With every text of the answer replaced by one word, that word is a text a row
          // stores: an id, a state, a name. None of it prints with no --reveal, on either
          // stream, whatever the run makes of the answer.
          if (`${run.stdout}${run.stderr}`.includes(BOGUS)) printedTheText.push(label)
          // A run that the bent answer ended never prints the bent label as ok, and what it
          // says was refused never names another label alone: a step that was answered under
          // two labels read them together.
          // A step that ends on an error with no batch failed was answered what raised it:
          // it names the labels it was answered under, and the bent one is not ok.
          const answer = report(run.stdout)
          const steps = answer.steps ?? []
          const stopped = steps.find((step) => step.result === 'failed')
          if (label === 'task-id-by-key') {
            byKey[how] = steps.find(
              (step) => step.result !== 'ok' && step.result !== 'not-run',
            )?.found
          }
          if (
            stopped !== undefined &&
            (stopped.failedAt?.split(' or ').includes(label) !== true ||
              answer.labels?.[label] !== 'unexpected')
          ) {
            printedOk.push(
              `${label}, ${how}: failed at ${stopped.failedAt}, ${answer.labels?.[label]}`,
            )
          }
          if (run.exit === exitCode('failed')) {
            const found = steps.find((step) => step.result === 'unexpected')?.found
            const namesAnother =
              found?.startsWith('the answer to ') === true &&
              !found.startsWith(`the answer to ${label} `)
            if (answer.labels?.[label] !== 'unexpected' || namesAnother) {
              printedOk.push(`${label}, ${how}: ${answer.labels?.[label]}, ${found}`)
            }
          }
          // A bent read of the schema version is a schema the build does not read, exit 5,
          // and bent counts of the queue's rows can read as a queue that holds rows, exit 2.
          if (![0, exitCode('usage'), exitCode('schema'), exitCode('failed')].includes(run.exit)) {
            internal.push(`${label}, ${how}: exit ${run.exit}`)
          }
        })
      }
    }
    expect(
      internal,
      'mutation-verdict:behavior:cli-selftest-reads-a-refused-row-as-an-answer',
    ).toEqual([])
    expect(
      printedTheText,
      'mutation-verdict:behavior:cli-selftest-prints-no-text-a-database-answered',
    ).toEqual([])
    expect(
      printedOk,
      'mutation-verdict:behavior:cli-selftest-marks-every-label-a-step-was-answered-under',
    ).toEqual([])
    // A read by key says which way it missed: it found no task, or it found another. That
    // is no stored text, and neither id prints. A row of nulls is a row, so it reads as
    // another task, and an answer one result short is refused before the step reads it.
    expect(byKey, 'mutation-verdict:behavior:cli-selftest-says-which-way-a-key-missed').toEqual({
      'every text replaced': 'the key finds another task than the one spawned under it',
      'every value null': 'the key finds another task than the one spawned under it',
      'no row': 'the key finds no task, not the task spawned under it',
      'one result too few':
        'an answer to spawn or task-id-by-key was refused as one the engine does not give (Error)',
    })
    // Most bent answers are seen: the run that passes all the same is the exception.
    expect(exits.get(exitCode('failed')) ?? 0).toBeGreaterThan(labels.length * 2)
    expect(exits.get(exitCode('internal'))).toBeUndefined()
  }, 600_000)
})

describe('what selftest says of a store that answers otherwise', () => {
  it('exits 11 at the step that checks a call when that call answers of another queue, says what it answered, and runs no step after it, for every call it checks', async () => {
    const calls = COMMANDS.selftest.ports
      .map((port) => port.call)
      .filter((call) => call !== 'admin.schemaVersion')
    expect(calls.length).toBeGreaterThan(ANSWERS_AS_AN_EMPTY_QUEUE.length + 10)
    const passedWith: string[] = []
    for (const call of calls) {
      await onDb(`selftest-otherwise-${call}`, async (db) => {
        const run = await runCli(line(db), db.env, answeringOfAnotherQueue(call))
        const answer = report(run.stdout)
        if (run.exit === 0) {
          passedWith.push(call)
          return
        }
        const steps = answer.steps ?? []
        const at = steps.findIndex((step) => step.result !== 'ok')
        expect(
          {
            call,
            at: steps[at]?.call,
            exit: run.exit,
            passed: answer.passed,
            stopped: steps[at]?.result,
            says: typeof steps[at]?.found === 'string' && steps[at]?.found !== '',
            after: [...new Set(steps.slice(at + 1).map((step) => step.result))],
            labelsOfTheStep: (steps[at]?.labels ?? []).map((label) => answer.labels?.[label]),
          },
          'mutation-verdict:behavior:cli-selftest-checks-what-each-call-answered',
        ).toEqual({
          call,
          at: SHOWS_AT[call] ?? call,
          exit: exitCode('failed'),
          passed: false,
          stopped: 'unexpected',
          says: true,
          after: at === steps.length - 1 ? [] : ['not-run'],
          labelsOfTheStep: (steps[at]?.labels ?? []).map(() => 'unexpected'),
        })
      })
    }
    expect(
      passedWith,
      'mutation-verdict:behavior:cli-selftest-checks-what-each-call-answered',
    ).toEqual(ANSWERS_AS_AN_EMPTY_QUEUE)
  }, 120_000)

  it('prints the report on stdout with the calls it reached when the store fails a call, and exits as the failure does', () =>
    onDb('selftest-failed-call', async (db) => {
      const [label] =
        COMMANDS.selftest.ports.find((port) => port.call === 'scheduler.emitEvent')?.labels ?? []
      if (label === undefined) throw new Error('selftest declares no emit')
      const run = await runCli(
        line(db),
        db.env,
        openerWrapping((real) => faulting(real, { label, occurrence: 1 }, 'crash-before')),
      )
      const answer = report(run.stdout)
      const steps = answer.steps ?? []
      const at = steps.findIndex((step) => step.call === 'scheduler.emitEvent')
      expect({
        exit: run.exit,
        passed: answer.passed,
        kind: answer.error?.kind,
        before: [...new Set(steps.slice(0, at).map((step) => step.result))],
        at: steps[at]?.result,
        after: [...new Set(steps.slice(at + 1).map((step) => step.result))],
        label: answer.labels?.[label],
      }).toEqual({
        exit: exitCode('unavailable'),
        passed: false,
        kind: 'store-unavailable',
        before: ['ok'],
        at: 'failed',
        after: ['not-run'],
        label: 'failed',
      })
      const text = await runCli(
        line(db, `${OWN_QUEUE}-text`).filter((word) => word !== '--json'),
        db.env,
        openerWrapping((real) => faulting(real, { label, occurrence: 1 }, 'crash-before')),
        // Another process, whose ids are its own.
        testIdSource('selftest-text'),
      )
      expect(text.exit).toBe(exitCode('unavailable'))
      expect(text.stdout).toContain('passed: false')
      expect(text.stdout).toContain(`${label}: failed`)
    }))
})

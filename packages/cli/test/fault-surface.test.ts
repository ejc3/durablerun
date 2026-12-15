import type { MatrixFault } from '@durablerun/conformance'
import { testIdSource } from '@durablerun/core/testing'
import { CURRENT_SCHEMA_VERSION } from '@durablerun/store-libsql'
import { describe, expect, it } from 'vitest'
import {
  CLI_FAULTS,
  COMMANDS,
  type CliFault,
  type CommandSpec,
  VERBS,
  type Verb,
  declaresLabel,
  faultExit,
} from '../src/commands.js'
import { type ExitName, exitCode } from '../src/exit.js'
import { openStore } from '../src/open-store.js'
import { asleep, chainOfAwaits, parkedOnAnEvent } from './explain-seeds.js'
import { owedToASweep } from './queue-seeds.js'
import {
  COMPLETED_KEY,
  type CliDb,
  type FaultSite,
  OWN_QUEUE,
  PURGE_WINDOWS,
  QUEUE,
  SELECTED,
  SENTINEL,
  type SeededTasks,
  type StartingSchema,
  childrenOfARunningParent,
  faulting,
  openCliDb,
  openerWrapping,
  recordingIds,
  recordingOpener,
  refusing,
  rowsByQueue,
  runCli,
  seedTasks,
  withoutMinted,
  writeFlags,
} from './support.js'

/**
 * Exit test line 34: the CLI's own generated fault surface. A fault is injected at the
 * executor, as the CLI sees it, at every batch a store command sends, one sending at a time,
 * from each starting state the command runs from: the executor rejects with
 * StoreUnavailableError before the batch is sent, rejects after the batch commits, or
 * delivers the batch twice. It is a CLI-level injection, not SimWorld's SimCrash. The
 * command table declares the exit each fault ends in, its labels must cover every batch
 * sent, and every label and faultsAt entry it declares must be sent from some starting
 * state. After each case, running the same command again reaches the state one successful
 * run leaves, and for a read prints what that run printed. A read also leaves every table as
 * it found it, and migrate leaves a recorded version between the one it started from and
 * the build's. `selftest` runs on a queue of its own, so its repeat is refused on the queue
 * the first run wrote to, changing nothing, and passes on another queue, where it leaves the
 * rows a clean run leaves its own. A drive verb mints ids, and the repeat is another process, whose ids are not
 * the first run's: the repeat's ids go on from where the first run's stopped, and the two
 * states are compared with the ids each run minted read as one placeholder. Every database
 * holds the redaction sentinel of line 33 where it holds tasks, and no run of any case
 * prints it.
 */

/** The matrix's kinds, which the CLI injects under the same names. A new kind fails to compile. */
const AS_THE_CLI_MEETS: Readonly<Record<MatrixFault, CliFault>> = {
  'crash-before': 'crash-before',
  'crash-after': 'crash-after',
  duplicate: 'duplicate',
}

type StoreVerb = Exclude<Verb, 'help' | 'tick'>

/** The commands that open a store, which are the ones a fault at the executor meets. */
const STORE_VERBS = VERBS.filter((verb): verb is StoreVerb => COMMANDS[verb].opensStore)

interface Scenario {
  /** The starting state, as the test names it. */
  readonly name: string
  readonly schema: StartingSchema
  /**
   * The dialects on which tasks are written first, through the current store. A database that
   * was never initialized holds none, and on a version 5 MySQL database the current store's
   * claim names an index version 5 lacks. The release alpha.1 wrote version 5 on libSQL alone.
   */
  readonly seeded: readonly (typeof SELECTED)[number][]
  /** One more task written after those, through the current store, whose id the line takes. */
  prepare?(db: CliDb): Promise<string>
  line(db: CliDb, seeded: SeededTasks | undefined, prepared: string | undefined): string[]
}

const ALL: readonly (typeof SELECTED)[number][] = ['libsql', 'postgres', 'mysql']

const migrateFrom = (
  name: string,
  schema: StartingSchema,
  seeded: readonly (typeof SELECTED)[number][],
): Scenario => ({
  name,
  schema,
  seeded,
  line: (db) => ['migrate', '--yes', '--target', db.target, '--json'],
})

const readAt = (line: (seeded: SeededTasks | undefined) => string[]): readonly Scenario[] => [
  { name: 'the current version', schema: 'current', seeded: ALL, line: (_db, s) => line(s) },
]

/** The flags every write to a queue takes: the queue, the store named again, and JSON. */
const named = (db: CliDb): string[] => [...writeFlags(db), '--json']

/** A drive verb's one starting state: the current version, with tasks written on every dialect. */
const writeAt = (name: string, line: (db: CliDb, seeded: SeededTasks) => string[]): Scenario => ({
  name,
  schema: 'current',
  seeded: ALL,
  line: (db, seeded) => {
    if (seeded === undefined) throw new Error('a write scenario starts from a seeded database')
    return line(db, seeded)
  },
})

/** The idempotency key the `enqueue` scenario spawns under, which holds the sentinel. */
const ENQUEUE_KEY = `enqueue-${SENTINEL}`

/** The completed task a read names. */
const completed = (seeded: SeededTasks | undefined): string => {
  if (seeded === undefined) throw new Error('a read scenario starts from a seeded database')
  return seeded.completed
}

/** Each store command's starting states and command line, keyed by the table's verbs. */
const SCENARIOS: Readonly<Record<StoreVerb, readonly Scenario[]>> = {
  doctor: readAt(() => ['doctor', '--queue', QUEUE, '--json']),
  migrate: [
    migrateFrom('a database that was never initialized', 'empty', []),
    migrateFrom('version 5, the release alpha.1', 5, ['libsql', 'postgres']),
    migrateFrom('one version below the build', CURRENT_SCHEMA_VERSION - 1, ALL),
  ],
  result: readAt((seeded) => ['result', completed(seeded), '--queue', QUEUE, '--json']),
  checkpoints: readAt((seeded) => ['checkpoints', completed(seeded), '--queue', QUEUE, '--json']),
  // By a key, `inspect` sends the read by key and then every batch a read by id sends, so
  // the one scenario meets each batch the command declares.
  inspect: [
    {
      name: 'the current version, by an idempotency key',
      schema: 'current',
      seeded: ALL,
      line: () => ['inspect', '--key', COMPLETED_KEY, '--queue', QUEUE, '--json'],
    },
  ],
  // By the key of a started run parked on a timer, `explain` sends the read by key, the
  // facts and the checkpoints. Of a parent parked on its child it reads the facts of both
  // and the waiters of the child's completion, so a fault also meets the second task's
  // reads, and between the two scenarios each batch it declares is sent.
  explain: [
    {
      name: 'the current version, by the key of a run asleep on a timer',
      schema: 'current',
      seeded: ALL,
      prepare: (db) => asleep(db, 120, { idempotencyKey: ASLEEP_KEY }),
      line: () => ['explain', '--key', ASLEEP_KEY, '--queue', QUEUE, '--json'],
    },
    {
      name: 'the current version, of a parent parked on its child',
      schema: 'current',
      seeded: ALL,
      prepare: async (db) => (await chainOfAwaits(db, 2))[0] ?? '',
      line: (_db, _seeded, parent) => ['explain', parent ?? '', '--queue', QUEUE, '--json'],
    },
  ],
  // With --older-than, `stuck` sends each batch it declares.
  stuck: readAt(() => ['stuck', '--queue', QUEUE, '--json', '--older-than', '1h']),
  stats: readAt(() => ['stats', '--queue', QUEUE, '--json']),
  sizes: readAt(() => ['sizes', '--queue', QUEUE, '--json']),
  // Under a key and with parameters that hold the sentinel of line 33.
  enqueue: [
    writeAt('the current version, under a key no task has', (db) => [
      'enqueue',
      'report',
      '--key',
      ENQUEUE_KEY,
      '--params',
      JSON.stringify({ secret: SENTINEL }),
      ...named(db),
    ]),
    // Under a key a task holds, so the command reads the task it found.
    {
      ...writeAt('the current version, under a key a task holds', (db) => [
        'enqueue',
        'report',
        '--key',
        HELD_KEY,
        ...named(db),
      ]),
      prepare: async (db) =>
        (await db.store.spawn(QUEUE, 'report', 'null', { idempotencyKey: HELD_KEY })).taskId,
    },
  ],
  // An emit sends each batch it declares: the event's state and its waiters before the
  // write, and its stored payload after. A run is parked on the event, so the write wakes it.
  emit: [
    {
      ...writeAt('the current version, of an event a run awaits', (db) => [
        'emit',
        'go-ahead',
        '--payload',
        JSON.stringify({ secret: SENTINEL }),
        '--yes',
        ...named(db),
      ]),
      prepare: (db) => parkedOnAnEvent(db, null, {}, 'go-ahead'),
    },
  ],
  cancel: [
    writeAt('the current version, of a task that is pending', (db, seeded) => [
      'cancel',
      seeded.pending,
      '--yes',
      ...named(db),
    ]),
  ],
  // A revival sends the read of what the guard says of the task, and the write. The guard
  // is read a second time when the port answers null, which a task that is live makes it do.
  retry: [
    writeAt('the current version, of a task that failed', (db, seeded) => [
      'retry',
      seeded.failed,
      '--yes',
      ...named(db),
    ]),
    writeAt('the current version, of a task that is live', (db, seeded) => [
      'retry',
      seeded.pending,
      '--yes',
      ...named(db),
    ]),
  ],
  // A sweep with one of each transition to make, so it sends each batch it declares.
  sweep: [
    {
      ...writeAt(
        'the current version, of a queue with a deadline passed, a launch lost and a lease lapsed',
        (db) => ['sweep', ...named(db)],
      ),
      prepare: async (db) => (await owedToASweep(db)).lost.taskId,
    },
  ],
  // A dry run reads what the barrier says of every candidate. With --execute the purge of
  // each is sent, and the barrier is read of the one it keeps, so between the two scenarios
  // each batch the command declares is sent, and a fault meets the read after a purge the
  // port answered kept as well as the purge itself.
  purge: [
    {
      ...writeAt('the current version, a dry run of units that are years old', (db) =>
        purgeLine(db),
      ),
      prepare: aKeptCandidate,
    },
    {
      ...writeAt(
        'the current version, with --execute, of units the barrier lets go and one it keeps',
        (db) => purgeLine(db, '--failed-after', '1h', '--execute'),
      ),
      prepare: aKeptCandidate,
    },
  ],
  // On a queue no seed writes to, beside a queue that holds the seeded tasks.
  selftest: [
    writeAt('the current version, on a queue that holds nothing', (db) => [
      'selftest',
      '--queue',
      OWN_QUEUE,
      '--target',
      db.target,
      '--json',
    ]),
  ],
}

/** The queue a repeat of `selftest` names, which the first run did not write to. */
const ANOTHER_QUEUE = `${OWN_QUEUE}-again`

/**
 * How many rows one run of `selftest` leaves its queue at least: two tasks, their runs and
 * three events. PostgreSQL holds one more, the lock an emit takes on its event's name.
 */
const SELFTEST_ROWS = 7

/**
 * The rows of one queue in a dump, with the queue's name and every id of `minted` read as
 * placeholders, so two queues written by two runs compare.
 */
function rowsOfQueue(dump: string, queue: string, minted: readonly string[]): string[] {
  return rowsByQueue(withoutMinted(dump, minted), queue).ofTheQueue.map((row) =>
    row.replaceAll(JSON.stringify(queue), '"<queue>"'),
  )
}

/** The windows every `purge` scenario names, and the flags every write takes. */
const purgeLine = (db: CliDb, ...more: string[]): string[] => [
  'purge',
  ...PURGE_WINDOWS,
  ...more,
  ...named(db),
]

/**
 * What a `purge` scenario adds to the seeded tasks: a child that completed under a parent
 * that is still running, which is a candidate the barrier keeps. The test clock is then
 * cleared, because a purge refuses under one, and every ending above is years old by the
 * database's own clock.
 */
async function aKeptCandidate(db: CliDb): Promise<string> {
  const [child] = await childrenOfARunningParent(db, 1)
  await db.admin.setFakeNowEpochMs(null)
  return String(child)
}

/** The idempotency key of the task the second `enqueue` scenario finds. */
const HELD_KEY = 'a-key-a-task-holds'

/** The idempotency key of the sleeping task the first `explain` scenario writes. */
const ASLEEP_KEY = 'asleep-under-a-key'

/** A database in a scenario's starting state, and the command line that runs against it. */
async function prepared(dialect: (typeof SELECTED)[number], verb: StoreVerb, scenario: Scenario) {
  const db = await openCliDb(dialect, `faults-${verb}`, scenario.schema)
  const seeded = scenario.seeded.includes(dialect) ? await seedTasks(db) : undefined
  return { db, line: scenario.line(db, seeded, await scenario.prepare?.(db)) }
}

/** The labels of every batch one run without a fault sends, from one starting state. */
async function cleanLabels(
  dialect: (typeof SELECTED)[number],
  verb: StoreVerb,
  scenario: Scenario,
): Promise<string[]> {
  const { db, line } = await prepared(dialect, verb, scenario)
  try {
    const recording = recordingOpener()
    const run = await runCli(line, db.env, recording.opener)
    expect(run.exit, run.stdout).toBe(0)
    return recording.sent().map((batch) => batch.label)
  } finally {
    await db.close()
  }
}

/**
 * Whether one label the table writes, `migrate:v<N>` among them, matches a label sent. The
 * table's own matcher reads a command's every label, so it is asked about a command that
 * declares this one alone.
 */
function meets(spec: CommandSpec, declared: string, label: string): boolean {
  return declaresLabel(
    { ...spec, ports: [{ call: 'admin.schemaVersion', labels: [declared] }] },
    label,
  )
}

/** Line 33's check: a run without --reveal prints the sentinel in neither stream. */
function expectNoSentinel(
  run: { readonly stdout: string; readonly stderr: string },
  where: string,
) {
  expect(`${run.stdout}${run.stderr}`.includes(SENTINEL), `${where} printed the sentinel`).toBe(
    false,
  )
}

/** Every sending of every label, in order, of one run without a fault. */
function sitesOf(labels: readonly string[]): FaultSite[] {
  const seen = new Map<string, number>()
  return labels.map((label) => {
    const occurrence = (seen.get(label) ?? 0) + 1
    seen.set(label, occurrence)
    return { label, occurrence }
  })
}

async function faultSurface(
  dialect: (typeof SELECTED)[number],
  verb: StoreVerb,
  scenario: Scenario,
  only?: { readonly fault: CliFault; readonly marker: string },
): Promise<number> {
  const spec = COMMANDS[verb]
  const clean = await prepared(dialect, verb, scenario)
  const recording = recordingOpener()
  // The ids the run without a fault mints, and below, the ids each faulted run and its
  // repeat mint. Every first run starts the same seeded source, so a fault's run mints what
  // the clean run minted up to the fault.
  const cleanIds = recordingIds(testIdSource('cli'))
  let untouched: string
  let settled: string
  let answer: string
  let from: number
  try {
    untouched = await clean.db.dump()
    from = await clean.db.admin.schemaVersion()
    const run = await runCli(clean.line, clean.db.env, recording.opener, cleanIds.ids)
    expect(run.exit, run.stdout).toBe(0)
    expectNoSentinel(run, `${dialect} ${verb} from ${scenario.name}: the clean run`)
    settled = await clean.db.dump()
    answer = run.stdout
  } finally {
    await clean.db.close()
  }
  const labels = recording.sent().map((batch) => batch.label)
  for (const label of labels) expect(declaresLabel(spec, label), `${verb} sent ${label}`).toBe(true)
  let cases = 0
  for (const [sending, site] of sitesOf(labels).entries()) {
    for (const fault of only === undefined ? CLI_FAULTS : [only.fault]) {
      const where = `${dialect} ${verb} from ${scenario.name}: ${fault} at ${site.label} #${site.occurrence}`
      const { db, line } = await prepared(dialect, verb, scenario)
      const minting = recordingIds(testIdSource('cli'))
      try {
        expect(await db.dump(), `${where}: the starting state`).toBe(untouched)
        const hit = await runCli(
          line,
          db.env,
          openerWrapping((real) => faulting(real, site, fault)),
          minting.ids,
        )
        expect({ where, exit: hit.exit }, only?.marker ?? where).toEqual({
          where,
          exit: exitCode(faultExit(spec, site.label, fault, labels.slice(0, sending))),
        })
        expectNoSentinel(hit, where)
        if (spec.repeat === 'resumes') {
          const recorded = await db.admin.schemaVersion()
          expect(
            recorded >= from && recorded <= CURRENT_SCHEMA_VERSION,
            `${where}: recorded version ${recorded}`,
          ).toBe(true)
        } else if (!spec.writes) {
          expect(await db.dump(), `${where}: a read changed a table`).toBe(untouched)
        }
        if (spec.repeat === 'fresh-queue') {
          // Once the run wrote a row, the queue is no longer its own: the same line is
          // refused and changes nothing. Before that, the same line passes.
          const left = await db.dump()
          const same = await runCli(line, db.env, openStore, minting.ids)
          expect({ where, exit: same.exit }, `${where}: the repeat on the same queue`).toEqual({
            where,
            exit: left === untouched ? 0 : exitCode('usage'),
          })
          if (left !== untouched) expect(await db.dump(), `${where}: a refusal wrote`).toBe(left)
          expectNoSentinel(same, `${where}: the repeat on the same queue`)
          const elsewhere = line.map((word) => (word === OWN_QUEUE ? ANOTHER_QUEUE : word))
          const fresh = await runCli(elsewhere, db.env, openStore, minting.ids)
          expect(fresh.exit, `${where}: the repeat on another queue`).toBe(0)
          const minted = [...cleanIds.minted, ...minting.minted]
          const cleanRows = rowsOfQueue(settled, OWN_QUEUE, minted)
          expect(cleanRows.length, `${where}: the rows a clean run leaves`).toBeGreaterThanOrEqual(
            SELFTEST_ROWS,
          )
          expect(
            rowsOfQueue(await db.dump(), ANOTHER_QUEUE, minted),
            `${where}: the rows the repeat leaves another queue`,
          ).toEqual(cleanRows)
          cases++
          continue
        }
        // The repeat is another process: its ids go on from where the first run's stopped.
        const again = await runCli(line, db.env, openStore, minting.ids)
        expect(again.exit, `${where}: the repeat`).toBe(0)
        expectNoSentinel(again, `${where}: the repeat`)
        const state = (dump: string): string =>
          withoutMinted(dump, [...cleanIds.minted, ...minting.minted])
        expect(state(await db.dump()), only?.marker ?? `${where}: the repeat's state`).toBe(
          state(settled),
        )
        if (spec.repeat === 'read') expect(again.stdout, `${where}: the repeat`).toBe(answer)
        cases++
      } finally {
        await db.close()
      }
    }
  }
  return cases
}

/**
 * The exit a store's refusal of its credential ends in at one batch. It is exit 4 wherever a
 * store that is unavailable before the batch exits 6. Where the table declares another exit
 * for that fault, the batch is a read that follows a write the store answered: the write
 * stands, so the command exits as the table says, 0, and reports the refusal as not read.
 */
function refusalExit(spec: CommandSpec, label: string, sentBefore: readonly string[]): ExitName {
  const unavailableBefore = faultExit(spec, label, 'crash-before', sentBefore)
  return unavailableBefore === 'unavailable' ? 'unauthorized' : unavailableBefore
}

/** The kind a refused credential prints under, as an error and as a read that did not happen. */
const REFUSED_KIND = 'store-access-refused'

/**
 * A refusal of the credential, injected at every batch one command sends from one starting
 * state, one sending at a time. Counts the two endings: the commands that exited 4, and
 * the reads after an answered write that exited as the table declares.
 */
async function refusalSurface(
  verb: StoreVerb,
  scenario: Scenario,
): Promise<{ refused: number; notRead: number }> {
  const spec = COMMANDS[verb]
  const labels = await cleanLabels('libsql', verb, scenario)
  const met = { refused: 0, notRead: 0 }
  for (const [sending, site] of sitesOf(labels).entries()) {
    const where = `${verb} from ${scenario.name}: a refusal at ${site.label} #${site.occurrence}`
    const { db, line } = await prepared('libsql', verb, scenario)
    try {
      const untouched = await db.dump()
      const hit = await runCli(
        line,
        db.env,
        openerWrapping((real) => refusing(real, site)),
      )
      const expected = refusalExit(spec, site.label, labels.slice(0, sending))
      const answer = JSON.parse(hit.stdout) as { error?: { kind?: string } }
      const asAnError = answer.error?.kind === REFUSED_KIND
      // The kind stands as a value somewhere in the answer of a read that did not happen.
      const named = hit.stdout.includes(JSON.stringify(REFUSED_KIND))
      expect({ where, exit: hit.exit, asAnError, named }).toEqual({
        where,
        exit: exitCode(expected),
        asAnError: expected === 'unauthorized',
        named: true,
      })
      expectNoSentinel(hit, where)
      if (!spec.writes) expect(await db.dump(), `${where}: a read changed a table`).toBe(untouched)
      met[expected === 'unauthorized' ? 'refused' : 'notRead']++
    } finally {
      await db.close()
    }
  }
  return met
}

describe('the CLI fault surface', () => {
  it('has scenarios for every store command in the table, and every matrix kind', () => {
    expect(Object.keys(SCENARIOS).sort()).toEqual([...STORE_VERBS].sort())
    for (const scenarios of Object.values(SCENARIOS)) expect(scenarios.length).toBeGreaterThan(0)
    expect(Object.values(AS_THE_CLI_MEETS).sort()).toEqual([...CLI_FAULTS].sort())
  })

  it('a read that meets an unavailable store before its batch exits 6 and changes nothing', async () => {
    const [scenario] = SCENARIOS.result
    if (scenario === undefined) throw new Error('result has no scenario')
    const cases = await faultSurface('libsql', 'result', scenario, {
      fault: 'crash-before',
      marker: 'mutation-verdict:behavior:cli-unavailable-store-exits-6',
    })
    expect(cases).toBeGreaterThan(0)
  })

  // cancel reads the task on both sides of its write under one label. The read before is a
  // read, and its failure exits 6. The read after follows a cancellation the store answered,
  // and its failure ends in exit 0 with the task cancelled.
  it('a cancel that meets an unavailable store exits 6 at the read before the cancellation, and 0 at the read after it', async () => {
    const [scenario] = SCENARIOS.cancel
    if (scenario === undefined) throw new Error('cancel has no scenario')
    const cases = await faultSurface('libsql', 'cancel', scenario, {
      fault: 'crash-before',
      marker: 'mutation-verdict:behavior:cli-cancel-read-after-the-write-fails-nothing',
    })
    expect(cases).toBeGreaterThan(0)
  })

  // Exit test line 34's red for the drive verbs. The answer to the spawn is lost after the
  // batch commits, and the command is run again by a process whose ids are its own. Under
  // the key it finds the task the first run made. Spawned under no key it would make a
  // second task, and the state after the repeat would hold two where a clean run leaves one.
  it('an enqueue whose answer was lost, run again, finds the task under its key and spawns no second one', async () => {
    const [scenario] = SCENARIOS.enqueue
    if (scenario === undefined) throw new Error('enqueue has no scenario')
    const cases = await faultSurface('libsql', 'enqueue', scenario, {
      fault: 'crash-after',
      marker: 'mutation-verdict:behavior:cli-enqueue-spawns-under-its-key',
    })
    expect(cases).toBeGreaterThan(0)
  })

  // A refusal of the credential is an answer of the store and no crash, so the table
  // declares no fault kind for it, and it is injected on libSQL alone: a command does the
  // same with the type whatever dialect raised it, and the case that runs every command
  // against a store that really refuses its credential runs on every dialect.
  describe('a refusal of the credential at every batch a store command sends', () => {
    const met = { refused: 0, notRead: 0 }
    for (const verb of STORE_VERBS) {
      it(`${verb} exits 4 at every batch, but for a read that follows a write the store answered, where it exits as the table declares and says what was not read`, async () => {
        let refused = 0
        for (const scenario of SCENARIOS[verb]) {
          const counted = await refusalSurface(verb, scenario)
          refused += counted.refused
          met.refused += counted.refused
          met.notRead += counted.notRead
        }
        expect(refused).toBeGreaterThan(0)
      }, 300_000)
    }

    it('met both endings: a command that exits 4, and a read after an answered write that does not', () => {
      expect({ refused: met.refused > 0, notRead: met.notRead > 0 }).toEqual({
        refused: true,
        notRead: true,
      })
    })
  })

  for (const dialect of SELECTED) {
    describe(`[${dialect}]`, () => {
      it('every batch label and faultsAt entry the command table declares is sent from some starting state', async () => {
        for (const verb of STORE_VERBS) {
          const spec = COMMANDS[verb]
          const sent = new Set<string>()
          // A label a run sent after another, as the pair of the two.
          const sentAfter: (readonly [string, string])[] = []
          for (const scenario of SCENARIOS[verb]) {
            const labels = await cleanLabels(dialect, verb, scenario)
            for (const [sending, label] of labels.entries()) {
              sent.add(label)
              for (const first of labels.slice(0, sending)) sentAfter.push([first, label])
            }
          }
          const declared = [
            ...spec.ports.flatMap((port) => port.labels),
            ...Object.keys(spec.faultsAt ?? {}),
          ]
          for (const label of declared) {
            expect(
              { verb, label, sent: [...sent].some((one) => meets(spec, label, one)) },
              'mutation-verdict:behavior:cli-every-declared-label-is-sent',
            ).toEqual({ verb, label, sent: true })
          }
          for (const [first, byLabel] of Object.entries(spec.faultsAfter ?? {})) {
            for (const declaredAfter of Object.keys(byLabel)) {
              const label = `${first} then ${declaredAfter}`
              const met = sentAfter.some(
                ([one, other]) => meets(spec, first, one) && meets(spec, declaredAfter, other),
              )
              expect({ verb, label, sent: met }).toEqual({ verb, label, sent: true })
            }
          }
        }
      }, 120_000)

      for (const verb of STORE_VERBS) {
        for (const scenario of SCENARIOS[verb]) {
          it(`${verb} from ${scenario.name} under every fault kind at every batch it sends`, async () => {
            const cases = await faultSurface(dialect, verb, scenario)
            expect(cases).toBeGreaterThanOrEqual(CLI_FAULTS.length)
          }, 300_000)
        }
      }
    })
  }
})

import { MAX_EPOCH_MS } from '@durablerun/core'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { testIdSource } from '@durablerun/core/testing'
import { describe, expect, it } from 'vitest'
import { COMMANDS, type Verb } from '../src/commands.js'
import { type ExitName, exitCode } from '../src/exit.js'
import type { StoreOpener } from '../src/open-store.js'
import {
  type CliDb,
  OWN_QUEUE,
  PURGE_EVERY_STATE,
  QUEUE,
  ROOT,
  type SeededTasks,
  faulting,
  onDb,
  openerWrapping,
  runCli,
  seedTasks,
  writeFlags,
} from './support.js'

/**
 * In text an answer prints on one stream. One that exits 0 prints on stdout. One that does
 * not is either the snapshot its command exists to print, which prints on stdout whatever it
 * exits with, or a refusal, which prints on stderr and leaves stdout empty. These run each
 * command that has a snapshot both ways, and the two commands whose answer for a row the
 * decoders refuse is a refusal.
 */
interface Asked {
  /** Rows no engine path writes, planted after the seed. */
  readonly planted?: (db: CliDb, seeded: SeededTasks) => Promise<unknown>
  readonly argv: (db: CliDb, seeded: SeededTasks) => string[]
  readonly opener?: StoreOpener
  readonly exit: ExitName
  /** What the answer says, on the stream it prints on. */
  readonly says: string
}

const fixture = (db: CliDb, sql: string, args: (string | number)[]) =>
  db.raw.batch('fixture:planted', [{ sql, args }])

/** A store whose batch of that label does not answer, the first time it is sent. */
const outageAt = (label: string): StoreOpener =>
  openerWrapping((real) => faulting(real, { label, occurrence: 1 }, 'crash-before'))

/** The first batch label a command declares for a call. */
function labelOf(verb: Verb, call: string): string {
  const [label] = COMMANDS[verb].ports.find((port) => port.call === call)?.labels ?? []
  if (label === undefined) throw new Error(`${verb} declares no ${call}`)
  return label
}

const aClaimGenerationOutOfBounds = (db: CliDb, seeded: SeededTasks) =>
  fixture(db, 'UPDATE runs SET claim_gen = -3 WHERE task_id = ?', [seeded.pending])

/** The clock runs, so the seed's ended tasks are older than every window. */
const aged = (db: CliDb) => db.admin.setFakeNowEpochMs(null)

const purgeLine = (db: CliDb) => ['purge', ...PURGE_EVERY_STATE, '--execute', ...writeFlags(db)]

const selftestLine = (db: CliDb) => ['selftest', '--queue', OWN_QUEUE, '--target', db.target]

/** Each command that prints a snapshot, at an exit that is not 0. */
const SNAPSHOTS: Readonly<Record<string, Asked>> = {
  inspect: {
    planted: aClaimGenerationOutOfBounds,
    argv: (_db, seeded) => ['inspect', seeded.pending, '--queue', QUEUE],
    exit: 'unreadable',
    says: 'runs.claim_gen',
  },
  explain: {
    planted: aClaimGenerationOutOfBounds,
    argv: (_db, seeded) => ['explain', seeded.pending, '--queue', QUEUE],
    exit: 'unreadable',
    says: 'cause: unreadable\n',
  },
  stuck: {
    planted: (db, seeded) =>
      fixture(db, 'UPDATE tasks SET enqueue_at_ms = -9 WHERE task_id = ?', [seeded.pending]),
    argv: () => ['stuck', '--queue', QUEUE, '--older-than', '1h'],
    exit: 'unreadable',
    says: 'tasks.enqueue_at_ms',
  },
  stats: {
    planted: (db, seeded) =>
      fixture(db, 'UPDATE runs SET available_at_ms = ? WHERE task_id = ?', [
        MAX_EPOCH_MS + 1,
        seeded.pending,
      ]),
    argv: () => ['stats', '--queue', QUEUE],
    exit: 'unreadable',
    says: 'field: runs.available_at_ms\n',
  },
  // A walk that stops at an outage and holds a unit whose answer was lost.
  purge: {
    planted: aged,
    argv: purgeLine,
    opener: openerWrapping((real) =>
      faulting(real, { label: 'purge-unit', occurrence: 1 }, 'crash-after'),
    ),
    exit: 'unavailable',
    says: 'stoppedAt:',
  },
  // A run the store fails at one call, with the calls it reached.
  selftest: {
    argv: selftestLine,
    opener: outageAt(labelOf('selftest', 'scheduler.emitEvent')),
    exit: 'unavailable',
    says: 'passed: false\n',
  },
}

/** A refusal of each of those commands. */
const REFUSALS: Readonly<Record<keyof typeof SNAPSHOTS, Asked>> = {
  inspect: {
    argv: () => ['inspect', 'no-such-task', '--queue', QUEUE],
    exit: 'not-found',
    says: `no task no-such-task in queue ${QUEUE}`,
  },
  explain: {
    argv: () => ['explain', 'no-such-task', '--queue', QUEUE],
    exit: 'not-found',
    says: `no task no-such-task in queue ${QUEUE}`,
  },
  stuck: {
    argv: () => ['stuck', '--queue', QUEUE, '--grace', 'soon'],
    exit: 'usage',
    says: 'kind: usage\n',
  },
  stats: {
    argv: () => ['stats', '--queue', QUEUE],
    opener: outageAt(labelOf('stats', 'operator.queueStatus')),
    exit: 'unavailable',
    says: 'kind: store-unavailable\n',
  },
  // The same walk stopped before it holds a unit: an outage alone.
  purge: {
    planted: aged,
    argv: purgeLine,
    opener: outageAt('purge-candidates'),
    exit: 'unavailable',
    says: 'kind: store-unavailable\n',
  },
  // A queue that holds rows, which selftest does not write to.
  selftest: {
    argv: (db) => ['selftest', ...writeFlags(db)],
    exit: 'usage',
    says: 'kind: queue-not-empty\n',
  },
}

/** The answer `result` and `checkpoints` give for a row the decoders refuse. */
const REFUSED_ROWS: Readonly<Record<string, Asked>> = {
  result: {
    // Fixture-built: a completed task with no payload, which no engine path writes.
    planted: (db, seeded) =>
      fixture(db, 'UPDATE tasks SET completed_payload = NULL WHERE task_id = ?', [
        seeded.completed,
      ]),
    argv: (_db, seeded) => ['result', seeded.completed, '--queue', QUEUE],
    exit: 'unreadable',
    says: 'state: unreadable\n',
  },
  checkpoints: {
    argv: (_db, seeded) => ['checkpoints', seeded.completed, '--queue', QUEUE],
    // The store's read leaves out a checkpoint whose owner ordinal is outside its bounds
    // before the decoders see it, so an executor hands them one.
    opener: openerWrapping((real) => ({
      batch: async (label, statements, control) => {
        const results = await real.batch(label, statements, control)
        if (label !== 'get-checkpoints') return results
        return results.map((result) => ({
          ...result,
          rows: result.rows.map((row) => ({ ...row, owner_attempt: -1 })),
        }))
      },
    })),
    exit: 'unreadable',
    says: 'checkpoints: unreadable\n',
  },
}

let dbs = 0

/** What a command printed in text, on a database of its own. */
function printed(command: string, asked: Asked) {
  dbs += 1
  return onDb(`streams-${dbs}`, async (db) => {
    const seeded = await seedTasks(db)
    await asked.planted?.(db, seeded)
    const run = await runCli(
      asked.argv(db, seeded),
      db.env,
      asked.opener,
      testIdSource(`streams-${dbs}`),
    )
    return {
      command,
      exit: run.exit,
      stdout: run.stdout.includes(asked.says) ? 'the answer' : run.stdout,
      stderr: run.stderr.includes(asked.says) ? 'the answer' : run.stderr,
    }
  })
}

/** Every row of a table as it printed, beside the same rows as they should print. */
async function eachPrinted(rows: Readonly<Record<string, Asked>>, stream: 'stdout' | 'stderr') {
  const got = []
  const want = []
  for (const [command, asked] of Object.entries(rows)) {
    got.push(await printed(command, asked))
    const other = stream === 'stdout' ? 'stderr' : 'stdout'
    want.push({ command, exit: exitCode(asked.exit), [stream]: 'the answer', [other]: '' })
  }
  return { got, want }
}

describe('the stream an answer that does not exit 0 prints on, in text, on libSQL', () => {
  it('is stdout for the snapshot of each of the six commands that print one, with nothing on stderr', async () => {
    expect(Object.keys(SNAPSHOTS)).toHaveLength(6)
    const { got, want } = await eachPrinted(SNAPSHOTS, 'stdout')
    expect(
      got,
      'mutation-verdict:behavior:cli-prints-a-snapshot-on-stdout-whatever-it-exits-with',
    ).toEqual(want)
  }, 120_000)

  it('is stderr for a refusal of each of those six commands, with nothing on stdout', async () => {
    const { got, want } = await eachPrinted(REFUSALS, 'stderr')
    expect(got, 'mutation-verdict:behavior:cli-prints-a-refusal-on-stderr').toEqual(want)
  }, 120_000)

  it('is stderr for the refusal result and checkpoints give for a row the decoders refuse, with nothing on stdout', async () => {
    const { got, want } = await eachPrinted(REFUSED_ROWS, 'stderr')
    expect(got, 'mutation-verdict:behavior:cli-prints-a-refused-row-on-stderr').toEqual(want)
  }, 120_000)

  // An answer that does not exit 0 says in its type which of the two it is. This counts the
  // places of the source that write the word, which is a count of text and not of answers:
  // a helper that takes the exit writes it once for every answer it builds.
  it('is said to be a snapshot at one place of the source for each command that prints one, and BUILD.md states how many places say each word', () => {
    const source = readFileSync(join(ROOT, 'packages/cli/src/main.ts'), 'utf8')
    const says = (word: string): number => source.split(`holds: '${word}',`).length - 1
    const counted = { snapshot: says('snapshot'), refusal: says('refusal') }
    expect(counted.snapshot).toBe(Object.keys(SNAPSHOTS).length)
    const build = readFileSync(join(ROOT, 'BUILD.md'), 'utf8').replace(/\s+/g, ' ')
    const stated =
      /writes the word at (\d+) places: (\d+) say `snapshot`[^.]*? and (\d+) say `refusal`/.exec(
        build,
      )
    expect(stated?.slice(1).map(Number)).toEqual([
      counted.snapshot + counted.refusal,
      counted.snapshot,
      counted.refusal,
    ])
  })
})

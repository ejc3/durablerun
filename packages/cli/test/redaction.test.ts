import { inspect } from 'node:util'
import {
  REASON_CANCELLED,
  REASON_CLAIM_TIMEOUT,
  REASON_INFRA_CAP,
  REASON_RELAUNCH_CAP,
} from '@durablerun/core'
import { describe, expect, it } from 'vitest'
import { COMMANDS, VERBS, type Verb } from '../src/commands.js'
import { type Io, lastCatch } from '../src/main.js'
import { readStore } from '../src/open-store.js'
import { failureReason, humanText, oneLine, resultView } from '../src/render.js'
import {
  COMPLETED_KEY,
  type CliDb,
  OWN_QUEUE,
  PURGE_EVERY_STATE,
  PURGE_WINDOWS,
  QUEUE,
  SENTINEL,
  type SeededTasks,
  capturingConsole,
  openCliDb,
  runCli,
  seedTasks,
  writeFlags,
} from './support.js'

/**
 * Exit test line 33: nothing a user wrote prints without --reveal. Each command's case runs
 * its command lines against a database whose params, headers, checkpoint state, event
 * payload, completed result, failure reason and idempotency key all hold the sentinel, in
 * human text and in --json, and reads stdout and stderr.
 */
interface SentinelCase {
  /** What the database needs besides its seeded tasks, before the lines run. */
  prepare?(db: CliDb): Promise<void>
  /** The command lines to run. */
  lines(db: CliDb, seeded: SeededTasks): string[][]
  /** Whether --reveal must print the sentinel, which shows the case reaches the values. */
  readonly shows: boolean
}

const CASES: Readonly<Record<Verb, SentinelCase>> = {
  help: { lines: () => [['help']], shows: false },
  doctor: { lines: () => [['doctor', '--queue', QUEUE]], shows: false },
  migrate: {
    lines: (db) => [
      ['migrate', '--target', db.target],
      ['migrate', '--target', db.target, '--yes'],
    ],
    shows: false,
  },
  result: {
    lines: (_db, seeded) => [
      ...Object.values(seeded).map((taskId) => ['result', taskId, '--queue', QUEUE]),
      ['result', 'no-such-task', '--queue', QUEUE],
      ['result', 'x'.repeat(256), '--queue', QUEUE],
      ['result', '--queue', QUEUE],
    ],
    shows: true,
  },
  checkpoints: {
    lines: (_db, seeded) => [
      ['checkpoints', seeded.completed, '--queue', QUEUE],
      ['checkpoints', seeded.completed, '--queue', QUEUE, '--attempt', '1'],
      ['checkpoints', seeded.completed, '--queue', QUEUE, '--attempt', '0'],
      ['checkpoints', 'no-such-task', '--queue', QUEUE],
    ],
    shows: true,
  },
  inspect: {
    lines: (_db, seeded) => [
      ...Object.values(seeded).map((taskId) => ['inspect', taskId, '--queue', QUEUE]),
      // By the key, which holds the sentinel, and by a key no task has, which holds it too.
      ['inspect', '--key', COMPLETED_KEY, '--queue', QUEUE],
      ['inspect', '--key', `no-task-has-${SENTINEL}`, '--queue', QUEUE],
      ['inspect', 'no-such-task', '--queue', QUEUE],
      // Refusals: an id and a key together, neither, and a key with no queue.
      ['inspect', seeded.completed, '--key', COMPLETED_KEY, '--queue', QUEUE],
      ['inspect', '--queue', QUEUE],
      ['inspect', '--key', COMPLETED_KEY],
    ],
    shows: true,
  },
  explain: {
    lines: (_db, seeded) => [
      // An ended task's outcome prints as `result` prints it, so these reach the sentinel.
      ...Object.values(seeded).map((taskId) => ['explain', taskId, '--queue', QUEUE]),
      ['explain', '--key', COMPLETED_KEY, '--queue', QUEUE],
      ['explain', '--key', `no-task-has-${SENTINEL}`, '--queue', QUEUE],
      ['explain', 'no-such-task', '--queue', QUEUE],
      // Refusals: an id and a key together, neither, and a key with no queue.
      ['explain', seeded.completed, '--key', COMPLETED_KEY, '--queue', QUEUE],
      ['explain', '--queue', QUEUE],
      ['explain', '--key', COMPLETED_KEY],
    ],
    shows: true,
  },
  // A read of a queue prints ids, task names, instants and counts, and no value a user wrote.
  stuck: {
    lines: () => [
      ['stuck', '--queue', QUEUE],
      ['stuck', '--queue', QUEUE, '--grace', '0s', '--limit', '5', '--fail-if-any'],
      ['stuck', '--queue', QUEUE, '--older-than', '0s'],
      ['stuck', '--queue', QUEUE, '--grace', SENTINEL],
      ['stuck', '--queue', QUEUE, '--older-than', SENTINEL],
      ['stuck', '--queue', QUEUE, '--limit', SENTINEL],
    ],
    shows: false,
  },
  stats: { lines: () => [['stats', '--queue', QUEUE]], shows: false },
  sizes: { lines: () => [['sizes', '--queue', QUEUE]], shows: false },
  // The key and the parameters are values a user wrote: each prints as its length and
  // sha256, and a refusal that would quote one does not.
  enqueue: {
    lines: (db) => {
      const key = ['--key', `enqueue-${SENTINEL}`]
      const params = ['--params', JSON.stringify({ secret: SENTINEL })]
      return [
        ['enqueue', 'report', ...key, ...params, ...writeFlags(db)],
        // The same again, which finds the task under its key.
        ['enqueue', 'report', ...key, ...params, ...writeFlags(db)],
        // A key of the engine's own namespace, which the port refuses in words that quote it.
        ['enqueue', 'report', '--key', `$${SENTINEL}`, ...writeFlags(db)],
        // Parameters that are no JSON, another store named, and no task name.
        ['enqueue', 'report', ...key, '--params', `{"not json ${SENTINEL}`, ...writeFlags(db)],
        ['enqueue', 'report', ...key, ...params, '--queue', QUEUE, '--target', 'elsewhere'],
        ['enqueue', ...key, ...params, ...writeFlags(db)],
      ]
    },
    shows: true,
  },
  // The payload a caller passes is a value a user wrote. The payload an event already
  // holds is too, and of that only a digest ever prints.
  emit: {
    lines: (db) => {
      const payload = ['--payload', JSON.stringify({ payload: SENTINEL })]
      return [
        // The seeded event, whose stored payload holds the sentinel: asked, and then sent.
        ['emit', 'page-ready', ...payload, ...writeFlags(db)],
        ['emit', 'page-ready', ...payload, '--yes', ...writeFlags(db)],
        ['emit', 'a-new-event', ...payload, ...writeFlags(db)],
        ['emit', 'a-new-event', ...payload, '--yes', ...writeFlags(db)],
        ['emit', '$reserved', ...payload, '--yes', ...writeFlags(db)],
        ['emit', 'a-new-event', '--payload', `{"not json ${SENTINEL}`, '--yes', ...writeFlags(db)],
      ]
    },
    shows: true,
  },
  // A cancellation and a revival print ids, a task name, states and counters. The failed
  // task's reason holds the sentinel, and neither prints it.
  cancel: {
    lines: (db, seeded) => [
      ['cancel', seeded.pending, ...writeFlags(db)],
      ['cancel', seeded.pending, '--yes', ...writeFlags(db)],
      ['cancel', seeded.pending, '--yes', ...writeFlags(db)],
      ['cancel', seeded.completed, '--yes', ...writeFlags(db)],
      ['cancel', 'no-such-task', '--yes', ...writeFlags(db)],
    ],
    shows: false,
  },
  retry: {
    lines: (db, seeded) => [
      ['retry', seeded.failed, ...writeFlags(db)],
      ['retry', seeded.failed, '--yes', ...writeFlags(db)],
      ['retry', seeded.failed, '--yes', ...writeFlags(db)],
      ['retry', seeded.completed, '--yes', ...writeFlags(db)],
      ['retry', 'no-such-task', '--yes', ...writeFlags(db)],
    ],
    shows: false,
  },
  sweep: {
    lines: (db) => [
      ['sweep', ...writeFlags(db)],
      ['sweep', ...writeFlags(db), '--limit', SENTINEL],
    ],
    shows: false,
  },
  // A purge prints each unit's task id and name, its state, the instant it ended, the rows
  // that went, and of the key it was spawned under only the sha256, with --reveal too. The
  // completed task's key holds the sentinel. The test clock is cleared first, because a
  // purge refuses under one, and every seeded ending is then years old.
  purge: {
    prepare: (db) => db.admin.setFakeNowEpochMs(null),
    lines: (db) => {
      const windows = PURGE_EVERY_STATE
      return [
        ['purge', ...windows, ...writeFlags(db)],
        ['purge', ...windows, '--execute', ...writeFlags(db)],
        // The same again, which finds nothing left to take.
        ['purge', ...windows, '--execute', ...writeFlags(db)],
        // Refusals: a window and a limit that cannot be read, a window left out, and --yes.
        ['purge', '--completed-after', SENTINEL, '--cancelled-after', '1h', ...writeFlags(db)],
        ['purge', ...windows, '--limit', SENTINEL, ...writeFlags(db)],
        ['purge', '--completed-after', '1h', ...writeFlags(db)],
        ['purge', ...windows, '--yes', ...writeFlags(db)],
      ]
    },
    shows: false,
  },
  // `selftest` prints its own names, counts and the engine's states. The first line runs on
  // a queue of its own, where every later run of it is refused, and the second is refused on
  // the seeded queue, whose rows hold the sentinel and of which it prints only counts.
  selftest: {
    lines: (db) => [
      ['selftest', '--queue', OWN_QUEUE, '--target', db.target],
      ['selftest', ...writeFlags(db)],
    ],
    shows: false,
  },
  // `tick` opens no store. Each line is refused before anything is sent, and no refusal
  // quotes what it was given.
  tick: {
    lines: () => [
      ['tick'],
      ['tick', '--url', `https://${SENTINEL}.example`],
      ['tick', '--url', 'https://deployment.example', '--timeout', SENTINEL],
    ],
    shows: false,
  },
}

/** Run one command's case, and fail with `marker` when the sentinel prints without --reveal. */
async function runCase(verb: Verb, marker: string): Promise<void> {
  const db = await openCliDb('libsql', `redaction-${verb}`)
  try {
    const seeded = await seedTasks(db)
    await CASES[verb].prepare?.(db)
    let shown = false
    for (const line of CASES[verb].lines(db, seeded)) {
      for (const output of [[], ['--json']]) {
        const run = await runCli([...line, ...output], db.env)
        expect(
          {
            line: [...line, ...output].join(' '),
            printed: `${run.stdout}${run.stderr}`.includes(SENTINEL),
          },
          marker,
        ).toEqual({ line: [...line, ...output].join(' '), printed: false })
        const revealed = await runCli([...line, ...output, '--reveal'], db.env)
        shown ||= `${revealed.stdout}${revealed.stderr}`.includes(SENTINEL)
      }
    }
    expect(shown, `${verb} --reveal printed the sentinel`).toBe(CASES[verb].shows)
  } finally {
    await db.close()
  }
}

/**
 * A credential planted in the store URL's password and in the token. A database credential
 * is full admin, so it prints in no stream of any command, `--reveal` included, which shows
 * values users wrote and never the store's credentials.
 */
const CREDENTIAL = 'pw-4b7e2c'

/**
 * A password's leading digits, which a reserved character after them turns into a port when
 * it cuts the authority short: `admin:60917#...@host` parses with host `admin:60917`.
 */
const DIGIT_CREDENTIAL = '60917'

/**
 * Store URLs whose password holds the credential. Each password holds a character a URL's
 * password must percent-encode, and several of the URLs do not parse at all, which is the
 * common typo an operator makes.
 */
const CREDENTIAL_URLS: readonly string[] = [
  // An @ in the password, then a reserved character: what parses as the host, or as a query
  // key a driver prints, is part of the password.
  `mysql://root:a@b?${CREDENTIAL}@db.example.io/app`,
  `postgres://admin:x@${CREDENTIAL}#y@db.example.io/app`,
  `postgres://admin:p@${CREDENTIAL}/word@db.example.io/app`,
  // A backslash ends the host of a special scheme, so the digits before it parse as the port.
  `https://tok:${DIGIT_CREDENTIAL}\\${CREDENTIAL}@db.example.io`,
  `postgres://admin:${CREDENTIAL}#x@db.example.io:5432/app`,
  `mysql://root:${CREDENTIAL}#x@db.example.io:3306/app`,
  `postgresql://admin:${CREDENTIAL}/x@db.example.io/app`,
  `postgresql://admin:${CREDENTIAL}@x@127.0.0.1:1/app`,
  `mysql://root:${CREDENTIAL}%zz@127.0.0.1:1/app`,
  `postgres://admin:${CREDENTIAL}\nx@127.0.0.1:1/app`,
  `postgres://admin:${CREDENTIAL}@[bad/app`,
  `mysql://root:${CREDENTIAL}@127.0.0.1:99999/app`,
  `libsql://tok:${CREDENTIAL}@exa mple.io`,
  `libsql://tok:${CREDENTIAL}@127.0.0.1:1`,
  `https://tok:${CREDENTIAL}@127.0.0.1:1`,
  `postgres://admin:${DIGIT_CREDENTIAL}#${CREDENTIAL}@db.example.io/app`,
  `mysql://root:${DIGIT_CREDENTIAL}/${CREDENTIAL}@db.example.io/app`,
]

/** Each command's lines against a URL that holds a credential, keyed by the table's verbs. */
const CREDENTIAL_LINES: Readonly<Record<Verb, (target: string) => string[][]>> = {
  help: () => [['help']],
  doctor: () => [['doctor', '--queue', QUEUE]],
  migrate: (target) => [
    ['migrate', '--target', target],
    ['migrate', '--target', target, '--yes'],
    ['migrate', '--target', 'elsewhere', '--yes'],
  ],
  result: () => [['result', 'a-task', '--queue', QUEUE]],
  checkpoints: () => [['checkpoints', 'a-task', '--queue', QUEUE, '--attempt', '1']],
  inspect: () => [
    ['inspect', 'a-task', '--queue', QUEUE],
    ['inspect', '--key', 'a-key', '--queue', QUEUE],
  ],
  explain: () => [
    ['explain', 'a-task', '--queue', QUEUE],
    ['explain', '--key', 'a-key', '--queue', QUEUE],
  ],
  stuck: () => [['stuck', '--queue', QUEUE, '--fail-if-any', '--older-than', '1h']],
  stats: () => [['stats', '--queue', QUEUE]],
  sizes: () => [['sizes', '--queue', QUEUE]],
  enqueue: (target) => [
    ['enqueue', 'report', '--key', 'a-key', '--queue', QUEUE, '--target', target],
    ['enqueue', 'report', '--key', 'a-key', '--queue', QUEUE, '--target', 'elsewhere'],
  ],
  emit: (target) => [
    ['emit', 'an-event', '--queue', QUEUE, '--target', target],
    ['emit', 'an-event', '--queue', QUEUE, '--target', target, '--yes'],
  ],
  cancel: (target) => [['cancel', 'a-task', '--queue', QUEUE, '--target', target, '--yes']],
  retry: (target) => [['retry', 'a-task', '--queue', QUEUE, '--target', target, '--yes']],
  sweep: (target) => [
    ['sweep', '--queue', QUEUE, '--target', target],
    ['sweep', '--queue', QUEUE, '--target', 'elsewhere'],
  ],
  purge: (target) => {
    const windows = PURGE_WINDOWS
    return [
      ['purge', ...windows, '--queue', QUEUE, '--target', target],
      ['purge', ...windows, '--queue', QUEUE, '--target', target, '--execute'],
      ['purge', ...windows, '--queue', QUEUE, '--target', 'elsewhere', '--execute'],
    ]
  },
  selftest: (target) => [
    ['selftest', '--queue', QUEUE, '--target', target],
    ['selftest', '--queue', QUEUE, '--target', 'elsewhere'],
  ],
  // `tick` reads nothing of the store URL, and names no deployment here, so it sends nothing.
  tick: () => [['tick', '--url', 'https://deployment.example']],
}

/** What --target names for a URL as its store reads it, or a stand-in for a URL that is refused. */
const targetOf = (url: string): Promise<string> =>
  readStore(url, undefined).then(
    (reading) => reading.target,
    () => 'x',
  )

describe('redaction', () => {
  it('a credential in the store URL or its token prints in no stream of any command, and every command answers with an exit code', async () => {
    expect(Object.keys(CREDENTIAL_LINES).sort()).toEqual([...VERBS].sort())
    for (const url of CREDENTIAL_URLS) {
      const target = await targetOf(url)
      for (const token of [undefined, `token-${CREDENTIAL}`]) {
        const env = { DURABLERUN_STORE_URL: url, DURABLERUN_STORE_TOKEN: token }
        for (const verb of VERBS) {
          for (const line of CREDENTIAL_LINES[verb](target)) {
            for (const extra of [[], ['--json'], ['--reveal'], ['--json', '--reveal']]) {
              const argv = [...line, ...extra]
              let printed: string
              let threw = false
              try {
                const { value: run, printed: driver } = await capturingConsole(() =>
                  runCli(argv, env),
                )
                printed = `${run.stdout}${run.stderr}${driver}`
              } catch (error) {
                // A throw from main reached the bin, and Node printed it as inspect shows it.
                threw = true
                printed = inspect(error)
              }
              expect(
                {
                  url: JSON.stringify(url).replaceAll(CREDENTIAL, '<credential>'),
                  token: token !== undefined,
                  argv: argv.join(' '),
                  printed: printed.includes(CREDENTIAL) || printed.includes(DIGIT_CREDENTIAL),
                  threw,
                },
                'mutation-verdict:behavior:cli-store-url-prints-no-credential',
              ).toEqual({
                url: JSON.stringify(url).replaceAll(CREDENTIAL, '<credential>'),
                token: token !== undefined,
                argv: argv.join(' '),
                printed: false,
                threw: false,
              })
            }
          }
        }
      }
    }
  }, 120_000)

  it('refuses a MySQL URL whose query holds a name the store does not take, with exit 2, and prints nothing of the name', async () => {
    // A password pasted after a second separator reads as the name of a query member.
    const url = `mysql://root@127.0.0.1:1/app?password=abc&${CREDENTIAL}TAIL`
    for (const extra of [[], ['--json'], ['--reveal']]) {
      const { value: run, printed: driver } = await capturingConsole(() =>
        runCli(['doctor', '--queue', QUEUE, ...extra], { DURABLERUN_STORE_URL: url }),
      )
      expect({
        extra,
        exit: run.exit,
        printed: `${run.stdout}${run.stderr}${driver}`.includes(CREDENTIAL),
      }).toEqual({ extra, exit: 2, printed: false })
    }
  })

  it('refuses a PostgreSQL URL whose query names a host or a port, with exit 2, so --target never names a host the driver does not dial', async () => {
    // The driver dials the query's host, and --target was checked against the other one.
    const url = 'postgres://decoy.example.io/app?host=127.0.0.1&port=1'
    for (const line of [
      ['migrate', '--yes', '--target', 'decoy.example.io', '--json'],
      ['enqueue', 'report', '--queue', QUEUE, '--target', 'decoy.example.io', '--json'],
      ['doctor', '--queue', QUEUE, '--json'],
    ]) {
      const run = await runCli(line, { DURABLERUN_STORE_URL: url })
      expect({ line: line.join(' '), exit: run.exit }).toEqual({ line: line.join(' '), exit: 2 })
    }
  })

  it('refuses a server URL with no // after its scheme, with exit 2', async () => {
    // With no //, a driver reads user:password@host out of what the URL's own form calls a path.
    for (const url of [
      'postgres:admin:secret%40db.example.io/app',
      'postgresql:admin:secret%40127.0.0.1:1/app',
      'mysql:root:secret%40127.0.0.1:1/app',
      'postgres:/app',
      'mysql:app',
    ]) {
      const run = await runCli(['doctor', '--queue', QUEUE, '--json'], {
        DURABLERUN_STORE_URL: url,
      })
      expect({ url, exit: run.exit }).toEqual({ url, exit: 2 })
    }
  })

  it('refuses a database name that does not percent-decode with exit 2, on PostgreSQL as on MySQL', async () => {
    for (const scheme of ['postgres', 'postgresql', 'mysql']) {
      const url = `${scheme}://u:p@127.0.0.1:1/app%ff`
      const run = await runCli(['doctor', '--queue', QUEUE, '--json'], {
        DURABLERUN_STORE_URL: url,
      })
      expect({ scheme, exit: run.exit }).toEqual({ scheme, exit: 2 })
    }
  })

  it("the bin's last catch prints an unexpected error's name and nothing of its message or fields", async () => {
    let printed = ''
    const io: Io = {
      out: (text) => {
        printed += text
      },
      err: (text) => {
        printed += text
      },
    }
    const thrown = Object.assign(new TypeError(`Invalid URL mysql://root:${CREDENTIAL}@x`), {
      input: `mysql://root:${CREDENTIAL}@x`,
    })
    const exit = await lastCatch(io, () => Promise.reject(thrown))
    expect(
      { exit, printed: printed.includes(CREDENTIAL), named: printed.includes('TypeError') },
      'mutation-verdict:behavior:cli-last-catch-prints-only-a-name',
    ).toEqual({ exit: 1, printed: false, named: true })
    printed = ''
    expect(await lastCatch(io, () => Promise.reject(`thrown ${CREDENTIAL}`))).toBe(1)
    expect(printed).not.toContain(CREDENTIAL)
    expect(await lastCatch(io, () => Promise.resolve(0))).toBe(0)
  })

  it('walks the command table: every command has a sentinel case, and none prints the sentinel without --reveal', async () => {
    expect(Object.keys(CASES).sort()).toEqual([...VERBS].sort())
    for (const verb of VERBS) await runCase(verb, 'a command printed a value a user wrote')
  }, 60_000)

  it('walks the command table: every command that opens a store takes --reveal', () => {
    // A store's own message prints only with --reveal, so a command that opens a store and
    // does not take the flag can never show why its store refused it.
    const without = VERBS.filter(
      (verb) => COMMANDS[verb].opensStore && COMMANDS[verb].flags.reveal?.type !== 'boolean',
    )
    expect(without).toEqual([])
  })

  it('result prints no value a user wrote without --reveal', async () => {
    await runCase('result', 'mutation-verdict:behavior:cli-redacts-result')
  })

  it('checkpoints prints no checkpoint state without --reveal', async () => {
    await runCase('checkpoints', 'mutation-verdict:behavior:cli-redacts-checkpoints')
  })

  it('inspect prints no value a user wrote without --reveal', async () => {
    await runCase('inspect', 'mutation-verdict:behavior:cli-inspect-redacts-the-key')
  })

  it('explain prints no value a user wrote without --reveal', async () => {
    await runCase('explain', 'mutation-verdict:behavior:cli-explain-redacts-the-outcome')
  })

  it("result prints a failure reason the task's code wrote as its length and sha256", () => {
    const view = resultView(
      { state: 'failed', failureReasonJson: JSON.stringify({ message: SENTINEL }) },
      false,
    )
    expect(
      JSON.stringify(view).includes(SENTINEL),
      'mutation-verdict:behavior:cli-redacts-failure-reasons',
    ).toBe(false)
  })

  it("result prints a failed rollback's error as its length and sha256", () => {
    const shown = (errorJson: string, reveal: boolean): string =>
      JSON.stringify(
        resultView(
          {
            state: 'failed',
            failureReasonJson: REASON_CANCELLED,
            rollback: { outcome: 'failed', errorJson },
          },
          reveal,
        ),
      )
    const error = JSON.stringify({ message: SENTINEL })
    expect(shown(error, false)).not.toContain(SENTINEL)
    expect(shown(error, true)).toContain(SENTINEL)
    // A rollback that throws an error named like an SDK halt is stored in the halt's shape,
    // so the error is redacted whole. Only the two halt names the SDK writes may print, and
    // the last name here is neither.
    for (const name of ['$SagaStateCorrupt', '$RollbackNotRegistered', `$${SENTINEL}`]) {
      const printed = shown(JSON.stringify({ name, message: SENTINEL }), false).includes(SENTINEL)
      expect({ name, printed }).toEqual({ name, printed: false })
    }
  })

  it('prints the four failure reasons the engine writes by name', async () => {
    for (const [reason, name] of [
      [REASON_CLAIM_TIMEOUT, '$ClaimTimeout'],
      [REASON_RELAUNCH_CAP, '$RelaunchCapExhausted'],
      [REASON_INFRA_CAP, '$InfraRetriesExhausted'],
      [REASON_CANCELLED, '$Cancelled'],
    ] as const) {
      expect(failureReason(reason, false)).toEqual({ engine: name })
    }
    const db = await openCliDb('libsql', 'redaction-engine')
    try {
      const seeded = await seedTasks(db)
      const run = await runCli(['result', seeded.cancelled, '--queue', QUEUE], db.env)
      expect(run.stdout).toContain('$Cancelled')
    } finally {
      await db.close()
    }
  })
})

/**
 * A value that would write lines of a text report and move the cursor, were it printed as
 * it is: a line feed before a line of its own, a carriage return, an escape sequence, a
 * line separator, a next-line control and a delete.
 */
const FORGING = 'q\nforged: line\r\u001b[2J\u2028\u0085\u007fend'

/** What in a text would end a line or move the cursor. The printer's own line feeds are taken out first. */
const BREAKS_A_LINE = /[\p{Cc}\p{Zl}\p{Zp}]/u

/**
 * Every line of a command's sentinel case, in text mode, with each argument in turn
 * replaced by the forging value: the command lines whose output a value broke a line of,
 * and how often the value printed whole as the report's `queue:` line.
 */
async function typedInto(verb: Verb) {
  const db = await openCliDb('libsql', `text-lines-${verb}`)
  const broken: string[] = []
  let runs = 0
  let asTheQueue = 0
  try {
    const seeded = await seedTasks(db)
    await CASES[verb].prepare?.(db)
    for (const line of CASES[verb].lines(db, seeded)) {
      for (let at = 1; at < line.length; at++) {
        // A word that opens with two hyphens is a flag's name, and the parser reads it.
        if (line[at]?.startsWith('--') === true) continue
        const typed = line.with(at, FORGING)
        for (const extra of [[], ['--reveal']]) {
          const run = await runCli([...typed, ...extra], db.env)
          const lines = `${run.stdout}${run.stderr}`.split('\n')
          runs += 1
          if (
            BREAKS_A_LINE.test(lines.join('')) ||
            lines.some((printed) => printed.trimStart().startsWith('forged: line'))
          ) {
            broken.push([...typed, ...extra].map((word) => JSON.stringify(word)).join(' '))
          }
          if (line[at - 1] === '--queue' && lines.includes(`queue: ${oneLine(FORGING)}`)) {
            asTheQueue += 1
          }
        }
      }
    }
  } finally {
    await db.close()
  }
  return { broken, runs, asTheQueue }
}

describe('a text report', () => {
  it('prints each control character and line separator of a name or a value as an escape, and a line break only between fields', () => {
    const text = humanText({
      queue: 'q\nfinished: true',
      'a\nkey': 1,
      listed: ['a\rb', 'c'],
      nested: { message: 'tab\there', units: [{ taskId: 'x\u2028y' }] },
      reordered: 'q\u202eeurt :dehsinif\u2066',
      hiddenTag: 'a\u{e0041}b',
      revealed: { bytes: 3, sha256: 'ab', text: 'a\u001b[2Jb' },
      hidden: { bytes: 3, sha256: 'ab' },
      plain: 'a backslash \\u000a stays as typed',
    })
    expect(text, 'mutation-verdict:behavior:cli-text-report-escapes-what-breaks-a-line').toBe(
      [
        'a\\u000akey: 1',
        'hidden: <3 bytes, sha256 ab>',
        'hiddenTag: a\\udb40\\udc41b',
        'listed: a\\u000db, c',
        'nested:',
        '  message: tab\\u0009here',
        '  units:',
        '    [0]:',
        '      taskId: x\\u2028y',
        'plain: a backslash \\u000a stays as typed',
        'queue: q\\u000afinished: true',
        'reordered: q\\u202eeurt :dehsinif\\u2066',
        'revealed: a\\u001b[2Jb',
        '',
      ].join('\n'),
    )
  })

  it('is one line of text for one field whatever an operator types: every argument of every line of the sentinel sweep, for every command, with --reveal and without', async () => {
    const reached: Record<string, unknown> = {}
    const expected: Record<string, unknown> = {}
    for (const verb of VERBS) {
      const { broken, runs, asTheQueue } = await typedInto(verb)
      reached[verb] = { broken, ran: runs > 0, printedItAsTheQueue: asTheQueue > 0 }
      expected[verb] = {
        broken: [],
        // `help` takes no argument to type into.
        ran: verb !== 'help',
        // A floor: every command that takes a queue prints it back, as one `queue:` line.
        printedItAsTheQueue: Object.hasOwn(COMMANDS[verb].flags, 'queue'),
      }
    }
    expect(reached, 'mutation-verdict:behavior:cli-text-report-is-one-line-a-field').toEqual(
      expected,
    )
  }, 120_000)

  it('prints the usage line of a command line it cannot read as a field of its own, in text and in --json', async () => {
    const text = await runCli(['purge', '--queue', 'q\nforged: line'], {})
    const json = await runCli(['purge', '--queue', 'q', '--json'], {})
    const { error } = JSON.parse(json.stdout) as { error: Record<string, string> }
    const usage = error.usage ?? 'no usage line'
    expect({
      exits: [text.exit, json.exit],
      stdout: text.stdout,
      lines: text.stderr.split('\n'),
      error,
      namesTheCommand: usage.startsWith('purge [--json] --queue <Q> --target <T> '),
    }).toEqual({
      exits: [2, 2],
      stdout: '',
      lines: [
        'command: purge',
        'error:',
        '  kind: usage',
        '  message: purge requires --target',
        `  usage: ${usage}`,
        'exit: usage',
        '',
      ],
      error: { kind: 'usage', message: 'purge requires --target', usage },
      namesTheCommand: true,
    })
  })
})

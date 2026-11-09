import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { format, inspect } from 'node:util'
import {
  type Clock,
  type IdSource,
  type Retention,
  SAGA_ROLLBACK_PREFIX,
  SAGA_STARTED_PREFIX,
  type SchedulerStore,
  type SqlExecutor,
  type SqlRow,
  type StoreAdmin,
  StoreAccessRefusedError,
  StoreUnavailableError,
} from '@durablerun/core'
import { type RecordedBatch, RecordingExecutor, testIdSource } from '@durablerun/core/testing'
import {
  CURRENT_SCHEMA_VERSION,
  LibsqlExecutor,
  LibsqlSchedulerStore,
  LibsqlStoreAdmin,
  READABLE_SCHEMA_WINDOW,
  SCHEMA_VERSION_NOTES,
  operatorReads,
  retention,
} from '@durablerun/store-libsql'
import {
  META_BOOTSTRAP_SQL,
  MIGRATIONS as MYSQL_MIGRATIONS,
  MysqlSchedulerStore,
  retention as mysqlRetention,
} from '@durablerun/store-mysql'
import { openServerAnswering } from '@durablerun/store-libsql/testing'
import { openMysqlTestDb } from '@durablerun/store-mysql/testing'
import {
  PostgresSchedulerStore,
  PostgresStoreAdmin,
  retention as postgresRetention,
} from '@durablerun/store-postgres'
import { openPostgresTestDb } from '@durablerun/store-postgres/testing'
import {
  type EnrolledDialect,
  parseDialectSelection,
} from '../../conformance/test/dialect-selection.js'
import { COMMANDS, type CliFault, type CommandSpec, VERBS } from '../src/commands.js'
import { type Io, main } from '../src/main.js'
import { type StoreOpener, keepingWhatIsSent, openStore, readStore } from '../src/open-store.js'

/** The dialects this run exercises, read from the one selection parser. */
export const SELECTED: readonly EnrolledDialect[] = parseDialectSelection(
  process.env.DURABLERUN_CONFORMANCE_DIALECTS,
)

/** The engine clock every database in these tests is set to, so its answers match. */
export const NOW_MS = 1_700_000_000_000

/** A clock whose every read fails: no command reads the clock. */
export const REFUSING_CLOCK: Clock = {
  nowEpochMs: () => {
    throw new Error('the CLI read the clock')
  },
  elapsedMs: () => {
    throw new Error('the CLI read the clock')
  },
  sleep: () => Promise.reject(new Error('the CLI slept on the clock')),
  yieldTurn: () => Promise.reject(new Error('the CLI yielded on the clock')),
}

export interface CliRun {
  readonly exit: number
  readonly stdout: string
  readonly stderr: string
}

/**
 * Run `main` with its streams captured. The ids a store mints are from a seeded source,
 * the same for every run unless the caller hands one in, and the clock refuses every read
 * unless the caller hands one in, which only `tick` needs.
 */
export async function runCli(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  opener: StoreOpener = openStore,
  ids: IdSource = testIdSource('cli'),
  clock: Clock = REFUSING_CLOCK,
): Promise<CliRun> {
  let stdout = ''
  let stderr = ''
  const io: Io = {
    out: (text) => {
      stdout += text
    },
    err: (text) => {
      stderr += text
    },
  }
  const exit = await main(argv, env, io, ids, clock, opener)
  return { exit, stdout, stderr }
}

/**
 * Run `run` with the console, the process's two streams and its warnings captured, because a
 * store's driver can print straight past the CLI's io, as mysql2 does for a query key it does
 * not know.
 */
export async function capturingConsole<T>(
  run: () => Promise<T>,
): Promise<{ value: T; printed: string }> {
  let printed = ''
  const methods = ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const
  const saved = methods.map((method) => console[method])
  const writes = [process.stdout.write, process.stderr.write] as const
  for (const method of methods) {
    console[method] = (...args: unknown[]) => {
      printed += `${format(...args)}\n`
    }
  }
  const capture = (chunk: unknown): boolean => {
    printed += String(chunk)
    return true
  }
  const warned = (warning: Error): void => {
    printed += `${inspect(warning)}\n`
  }
  process.stdout.write = capture as typeof process.stdout.write
  process.stderr.write = capture as typeof process.stderr.write
  process.on('warning', warned)
  try {
    const value = await run()
    return { value, printed }
  } finally {
    methods.forEach((method, index) => {
      console[method] = saved[index] as (typeof console)[typeof method]
    })
    process.stdout.write = writes[0]
    process.stderr.write = writes[1]
    process.off('warning', warned)
  }
}

/** A JSON answer with the fields held under `dialect` taken out. */
export function withoutDialect(stdout: string): unknown {
  const parsed = JSON.parse(stdout) as Record<string, unknown>
  const { dialect: _dialect, ...rest } = parsed
  return rest
}

/** Which state a test database starts in. */
export type StartingSchema = 'current' | 'empty' | 'newer' | number

export interface CliDb {
  readonly dialect: EnrolledDialect
  /** DURABLERUN_STORE_URL for this database. */
  readonly url: string
  /** What `--target` must name for it. */
  readonly target: string
  readonly env: Readonly<Record<string, string>>
  readonly raw: SqlExecutor
  readonly admin: StoreAdmin
  /** The current store over `raw`, with ids from the test's own source. */
  readonly store: SchedulerStore
  /** The current store over `raw` with the ids handed in, for a port call a test makes beside the CLI's. */
  storeWith(ids: IdSource): SchedulerStore
  /** The store's retention port over `raw` with the ids handed in, for a purge a test makes beside the CLI's. */
  retentionWith(ids: IdSource): Retention
  /** Every table and schema object, as one comparable text. */
  dump(): Promise<string>
  /** Record a schema version as a newer build that migrated would, after seeding. */
  recordNewer(): Promise<void>
  /**
   * The environment of a credential the store accepts, which may read this database's
   * tables and may write none, with the close that drops it, which comes before the
   * database's. Null on libSQL, whose database file takes no credential.
   */
  readonly openAsAReader: (() => Promise<ReaderCredential>) | null
  close(): Promise<void>
}

/** A credential that may only read, as the CLI is handed it. */
export interface ReaderCredential {
  readonly env: Readonly<Record<string, string>>
  close(): Promise<void>
}

/** The environment that names the store at `base` by a reader's name and password. */
function readerOf(
  base: URL,
  reader: { username: string; password: string; close(): Promise<void> },
): ReaderCredential {
  const url = new URL(base.href)
  url.username = reader.username
  url.password = reader.password
  return { env: { DURABLERUN_STORE_URL: url.href }, close: reader.close }
}

class StoppedBeforeVersion extends Error {}

/** An executor that stops a real migration before the batch of `version`. */
function stoppingBefore(real: SqlExecutor, version: number): SqlExecutor {
  return {
    batch: (label, statements, control) =>
      label === `migrate:v${version}`
        ? Promise.reject(new StoppedBeforeVersion(label))
        : real.batch(label, statements, control),
  }
}

/** Take a database to one version through its real admin, stopped before the next. */
async function migrateThrough(
  raw: SqlExecutor,
  admin: (db: SqlExecutor) => StoreAdmin,
  version: number,
) {
  if (version >= CURRENT_SCHEMA_VERSION) {
    await admin(raw).migrate()
    return
  }
  await admin(stoppingBefore(raw, version + 1))
    .migrate()
    .then(
      () => {
        throw new Error(`migrate did not reach version ${version + 1}`)
      },
      (error: unknown) => {
        if (!(error instanceof StoppedBeforeVersion)) throw error
      },
    )
}

const META_KEY: Readonly<Record<EnrolledDialect, string>> = {
  libsql: 'key',
  postgres: 'key',
  mysql: '`key`',
}

/** Record a schema version past this build's, as a newer build that migrated leaves it. */
async function recordNewer(dialect: EnrolledDialect, raw: SqlExecutor): Promise<void> {
  await raw.batch('fixture:record-newer', [
    {
      sql: `UPDATE meta SET value = ? WHERE ${META_KEY[dialect]} = 'schema_version'`,
      args: [String(CURRENT_SCHEMA_VERSION + 1)],
    },
  ])
}

export async function openCliDb(
  dialect: EnrolledDialect,
  name: string,
  schema: StartingSchema = 'current',
): Promise<CliDb> {
  const ids = testIdSource(name.replace(/[^a-zA-Z0-9_-]/g, '-'))
  if (dialect === 'libsql') {
    const dir = mkdtempSync(join(tmpdir(), 'durablerun-cli-'))
    const target = join(dir, 'db.sqlite')
    const url = `file:${target}`
    const raw = LibsqlExecutor.open(url)
    const make = (db: SqlExecutor) => new LibsqlStoreAdmin(db)
    await prepare(dialect, raw, make, schema)
    return {
      dialect,
      url,
      target,
      env: { DURABLERUN_STORE_URL: url },
      raw,
      admin: make(raw),
      store: new LibsqlSchedulerStore(raw, ids),
      storeWith: (other) => new LibsqlSchedulerStore(raw, other),
      retentionWith: (other) => retention(raw, other),
      dump: () => dumpOf(dialect, raw),
      recordNewer: () => recordNewer(dialect, raw),
      openAsAReader: null,
      close: async () => {
        raw.close()
        rmSync(dir, { recursive: true, force: true })
      },
    }
  }
  if (dialect === 'postgres') {
    const db = await openPostgresTestDb({ idNamespace: 'cli', migrate: false })
    try {
      const base = new URL(requireEnv('DURABLERUN_POSTGRES_URL'))
      base.searchParams.set('options', `-c search_path=${db.schemaName}`)
      const make = (inner: SqlExecutor) => new PostgresStoreAdmin(inner)
      await prepare(dialect, db.raw, make, schema)
      return {
        dialect,
        url: base.href,
        target: base.host,
        env: { DURABLERUN_STORE_URL: base.href },
        raw: db.raw,
        admin: db.admin,
        store: new PostgresSchedulerStore(db.raw, ids),
        storeWith: (other) => new PostgresSchedulerStore(db.raw, other),
        retentionWith: (other) => postgresRetention(db.raw, other),
        dump: async () => (await dumpOf(dialect, db.raw)).replaceAll(`${db.schemaName}.`, ''),
        recordNewer: () => recordNewer(dialect, db.raw),
        openAsAReader: async () => readerOf(base, await db.openAsAReader()),
        close: db.close,
      }
    } catch (error) {
      await db.close()
      throw error
    }
  }
  const db = await openMysqlTestDb({ idNamespace: 'cli', migrate: false })
  try {
    const base = new URL(requireEnv('DURABLERUN_MYSQL_URL'))
    base.pathname = `/${db.databaseName}`
    await prepareMysql(db.raw, db.admin, schema)
    return {
      dialect,
      url: base.href,
      target: base.host,
      env: { DURABLERUN_STORE_URL: base.href },
      raw: db.raw,
      admin: db.admin,
      store: new MysqlSchedulerStore(db.raw, ids),
      storeWith: (other) => new MysqlSchedulerStore(db.raw, other),
      retentionWith: (other) => mysqlRetention(db.raw, other),
      dump: () => dumpOf(dialect, db.raw),
      recordNewer: () => recordNewer('mysql', db.raw),
      openAsAReader: async () => readerOf(base, await db.openAsAReader()),
      close: db.close,
    }
  } catch (error) {
    await db.close()
    throw error
  }
}

/** A store that refuses the credential the CLI is handed for it. */
export interface RefusingStore {
  readonly env: Readonly<Record<string, string>>
  /** What `--target` must name for it. */
  readonly target: string
  /** The credential the store refuses, which no stream may print. */
  readonly credential: string
  close(): Promise<void>
}

/**
 * A store of a dialect, named with a credential it refuses. A server is asked for a test
 * database of its own under a password that is not the account's. libSQL has no server in a
 * test, so its real client is pointed at a loopback HTTP server that answers 401, which is
 * what a hosted libSQL server answers a token it does not accept.
 */
export async function openRefusingStore(dialect: EnrolledDialect): Promise<RefusingStore> {
  const credential = 'wrong-credential-9c1e'
  if (dialect === 'libsql') {
    const server = await openServerAnswering(401)
    return {
      env: { DURABLERUN_STORE_URL: server.url, DURABLERUN_STORE_TOKEN: credential },
      target: (await readStore(server.url, credential)).target,
      credential,
      close: server.close,
    }
  }
  const db = await openCliDb(dialect, 'refused-credential', 'empty')
  const url = new URL(db.url)
  url.password = credential
  return {
    env: { DURABLERUN_STORE_URL: url.href },
    target: db.target,
    credential,
    close: db.close,
  }
}

function requireEnv(name: string): string {
  const value = process.env[name]
  if (value === undefined || value === '') throw new Error(`these tests need ${name}`)
  return value
}

async function prepare(
  dialect: EnrolledDialect,
  raw: SqlExecutor,
  make: (db: SqlExecutor) => StoreAdmin,
  schema: StartingSchema,
): Promise<void> {
  if (schema === 'empty') return
  await migrateThrough(raw, make, typeof schema === 'number' ? schema : CURRENT_SCHEMA_VERSION)
  await make(raw).setFakeNowEpochMs(NOW_MS)
  if (schema === 'newer') await recordNewer(dialect, raw)
}

/** MySQL sends every pending version as one batch, so an earlier version is built by hand. */
async function prepareMysql(raw: SqlExecutor, admin: StoreAdmin, schema: StartingSchema) {
  if (schema === 'empty') return
  if (typeof schema === 'number' && schema < CURRENT_SCHEMA_VERSION) {
    await raw.batch('fixture:database-at-a-version', [
      { sql: META_BOOTSTRAP_SQL, args: [] },
      ...MYSQL_MIGRATIONS.filter((migration) => migration.version <= schema)
        .flatMap(({ statements }) => statements)
        .map((sql) => ({ sql, args: [] })),
      { sql: "UPDATE meta SET value = ? WHERE `key` = 'schema_version'", args: [String(schema)] },
    ])
  } else {
    await admin.migrate()
  }
  await admin.setFakeNowEpochMs(NOW_MS)
  if (schema === 'newer') await recordNewer('mysql', raw)
}

const TABLE_LIST: Readonly<Record<EnrolledDialect, string>> = {
  libsql: `SELECT name AS name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
  postgres: `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() ORDER BY table_name`,
  mysql: `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() ORDER BY table_name`,
}

/**
 * The catalog reads a dump holds besides every table's rows. On libSQL, sqlite_master holds
 * the text of every table, index and trigger. On PostgreSQL and MySQL, every column with its
 * type, nullability and default, every index, and every trigger, and on PostgreSQL every
 * constraint.
 */
const SCHEMA_OBJECTS: Readonly<Record<EnrolledDialect, readonly string[]>> = {
  libsql: [`SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name`],
  postgres: [
    `SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = current_schema() ORDER BY table_name, ordinal_position`,
    `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = current_schema() ORDER BY indexname`,
    `SELECT conrelid::regclass::text AS on_table, conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE connamespace = current_schema()::regnamespace ORDER BY conname`,
    `SELECT event_object_table, trigger_name, event_manipulation, action_timing, action_statement FROM information_schema.triggers WHERE trigger_schema = current_schema() ORDER BY trigger_name, event_manipulation`,
  ],
  mysql: [
    `SELECT table_name, column_name, column_type, is_nullable, column_default FROM information_schema.columns WHERE table_schema = DATABASE() ORDER BY table_name, ordinal_position`,
    `SELECT table_name, index_name, column_name, seq_in_index FROM information_schema.statistics WHERE table_schema = DATABASE() ORDER BY table_name, index_name, seq_in_index`,
    `SELECT event_object_table, trigger_name, event_manipulation, action_timing, action_statement FROM information_schema.triggers WHERE trigger_schema = DATABASE() ORDER BY trigger_name`,
  ],
}

function comparable(value: unknown): unknown {
  if (typeof value === 'bigint') return `${value}n`
  if (value instanceof Uint8Array) return `bytes:${Buffer.from(value).toString('hex')}`
  if (value instanceof Date) return `date:${value.toISOString()}`
  return value
}

function rowText(row: SqlRow): string {
  return JSON.stringify(
    Object.keys(row)
      .sort()
      .map((column) => [column, comparable(row[column])]),
  )
}

/** Every table's rows, sorted, and the schema's objects the catalog reads above name, as one text. */
export async function dumpOf(dialect: EnrolledDialect, raw: SqlExecutor): Promise<string> {
  const [tables, ...catalogs] = await raw.batch(
    'fixture:dump-catalog',
    [
      { sql: TABLE_LIST[dialect], args: [] },
      ...SCHEMA_OBJECTS[dialect].map((sql) => ({ sql, args: [] })),
    ],
    'read',
  )
  const names = (tables?.rows ?? []).map((row) => String(row.name))
  const results =
    names.length === 0
      ? []
      : await raw.batch(
          'fixture:dump-rows',
          names.map((table) => ({ sql: `SELECT * FROM ${table}`, args: [] })),
          'read',
        )
  const lines = catalogs.map((objects) => `objects ${JSON.stringify(objects.rows.map(rowText))}`)
  names.forEach((table, index) => {
    const rows = (results[index]?.rows ?? []).map(rowText).sort()
    lines.push(`${table} ${JSON.stringify(rows)}`)
  })
  return lines.join('\n')
}

/** An id source that keeps every id and token it hands out. */
export function recordingIds(inner: IdSource): {
  readonly ids: IdSource
  readonly minted: string[]
} {
  const minted: string[] = []
  const kept = (value: string): string => {
    minted.push(value)
    return value
  }
  return {
    ids: { uuidv7: () => kept(inner.uuidv7()), token: () => kept(inner.token()) },
    minted,
  }
}

/**
 * A dump with every id and token of `minted` read as one placeholder, and each table's
 * rows sorted again. Two runs of one write mint different ids, so their dumps are compared
 * this way: what must be equal is every row but for the ids the runs minted.
 */
export function withoutMinted(dump: string, minted: readonly string[]): string {
  // Longest first, so an id that begins another is not replaced inside it.
  const ids = [...new Set(minted)].sort((left, right) => right.length - left.length)
  const plain = (text: string): string => {
    let out = text
    for (const id of ids) out = out.replaceAll(id, '<minted>')
    return out
  }
  return dump
    .split('\n')
    .map((line) => {
      const at = line.indexOf(' ')
      const table = line.slice(0, at)
      if (table === 'objects') return line
      const rows = (JSON.parse(line.slice(at + 1)) as string[]).map(plain).sort()
      return `${table} ${JSON.stringify(rows)}`
    })
    .join('\n')
}

/**
 * A dump's rows as `<table> <row>` lines, those of one queue apart from the rest. A row is
 * of the queue its `queue` column names, and a row of a table with no such column is of
 * none.
 */
export function rowsByQueue(
  dump: string,
  queue: string,
): { readonly ofTheQueue: string[]; readonly elsewhere: string[] } {
  const ofTheQueue: string[] = []
  const elsewhere: string[] = []
  for (const line of dump.split('\n')) {
    const at = line.indexOf(' ')
    const table = line.slice(0, at)
    if (table === 'objects') continue
    for (const row of JSON.parse(line.slice(at + 1)) as string[]) {
      const columns = Object.fromEntries(JSON.parse(row) as [string, unknown][])
      ;(columns.queue === queue ? ofTheQueue : elsewhere).push(`${table} ${row}`)
    }
  }
  return { ofTheQueue, elsewhere }
}

/** A store opener that records every batch every executor it makes is sent. */
export function recordingOpener(): { opener: StoreOpener; sent(): RecordedBatch[] } {
  const recorders: RecordingExecutor[] = []
  return {
    opener: openerWrapping((real) => {
      const recorder = new RecordingExecutor(real)
      recorders.push(recorder)
      return recorder
    }),
    sent: () => recorders.flatMap((recorder) => recorder.batches),
  }
}

/** A store opener over the real one, with every executor it makes wrapped. */
export function openerWrapping(wrap: (executor: SqlExecutor) => SqlExecutor): StoreOpener {
  return (reading, ids, options = {}) => openStore(reading, ids, { ...options, wrapExecutor: wrap })
}

/**
 * A store opener over a libSQL database a test already holds, so `main` drives the state
 * another harness left there: every port is the store package's own, over that executor.
 */
export const openerOver =
  (db: { readonly raw: SqlExecutor; readonly admin: StoreAdmin }): StoreOpener =>
  async (_reading, ids: IdSource) => {
    const kept = keepingWhatIsSent(db.raw)
    return {
      scheme: 'file:',
      window: READABLE_SCHEMA_WINDOW,
      notes: SCHEMA_VERSION_NOTES,
      admin: db.admin,
      scheduler: new LibsqlSchedulerStore(kept.executor, ids),
      operator: operatorReads(kept.executor),
      retention: retention(kept.executor, ids),
      sent: kept.sent,
      close: async () => undefined,
    }
  }

/** Where a fault meets a batch: the label, and which of its sendings, counted from one. */
export interface FaultSite {
  readonly label: string
  readonly occurrence: number
}

/**
 * An executor that meets one sending of one label with a fault: it rejects with
 * StoreUnavailableError before the batch is sent, rejects after the batch commits, or
 * delivers the batch twice. A batch that fails on its own commits nothing, so after it the
 * crash rejects all the same, as a lost answer does, and a second delivery answers for both.
 */
export function faulting(real: SqlExecutor, site: FaultSite, fault: CliFault): SqlExecutor {
  let seen = 0
  return {
    batch: async (label, statements, control) => {
      if (label !== site.label || ++seen !== site.occurrence) {
        return real.batch(label, statements, control)
      }
      if (fault === 'crash-before') {
        throw new StoreUnavailableError(`fault: the store is unavailable before '${label}'`)
      }
      if (fault === 'duplicate') await real.batch(label, statements, control).catch(() => undefined)
      if (fault === 'crash-after') {
        await real.batch(label, statements, control).catch(() => undefined)
        throw new StoreUnavailableError(`fault: the answer to '${label}' was lost`)
      }
      return real.batch(label, statements, control)
    },
  }
}

/**
 * An executor that refuses one sending of one label as a store refuses a credential: the
 * batch is not sent, and the call rejects with StoreAccessRefusedError. A credential can be
 * revoked while a command runs, and a role can hold the privilege for one statement of a
 * command and lack it for the next, so a refusal can meet any batch.
 */
export function refusing(real: SqlExecutor, site: FaultSite): SqlExecutor {
  let seen = 0
  return {
    batch: (label, statements, control) =>
      label === site.label && ++seen === site.occurrence
        ? Promise.reject(new StoreAccessRefusedError(`batch(${label}) was refused access`))
        : real.batch(label, statements, control),
  }
}

/** A text planted in every value a user writes. No command may print it without --reveal. */
export const SENTINEL = 'sentinel-6d1c9e0a'

export const QUEUE = 'q'

/** A queue no seed writes to, for a command that runs on a queue of its own. */
export const OWN_QUEUE = 'own-queue'

/** The idempotency key of the completed task `seedTasks` writes, which holds the sentinel. */
export const COMPLETED_KEY = `key-${SENTINEL}`

export interface SeededTasks {
  /** Completed, with a checkpoint, params, headers and an idempotency key that hold the sentinel. */
  readonly completed: string
  /** Failed by a reason its code wrote, which holds the sentinel. */
  readonly failed: string
  /** Cancelled, so its reason is the engine's own. */
  readonly cancelled: string
  /** Pending, with a start an hour off, so it has no outcome. */
  readonly pending: string
}

/** Tasks in each outcome, written through the current store, and an event with the sentinel. */
export async function seedTasks(db: CliDb, queue = QUEUE): Promise<SeededTasks> {
  const store = db.store
  const params = JSON.stringify({ secret: SENTINEL })
  const completed = await store.spawn(queue, 'report', params, {
    idempotencyKey: COMPLETED_KEY,
    headers: { trace: SENTINEL },
  })
  const failed = await store.spawn(queue, 'report', params, { maxAttempts: 1 })
  const cancelled = await store.spawn(queue, 'report', '{}')
  const pending = await store.spawn(queue, 'report', '{}', { startDelaySeconds: 3600 })
  const claimed = await store.claim(queue, 'seed-worker', { leaseSeconds: 60, limit: 10 })
  for (const run of claimed) {
    const live = await store.activate(queue, run.runId, run.claimToken, run.claimGen)
    if (live === null) throw new Error(`seed could not activate ${run.runId}`)
    if (run.taskId === completed.taskId) {
      await store.setCheckpoint(
        queue,
        run.taskId,
        run.runId,
        run.claimToken,
        'fetch-page',
        JSON.stringify({ state: SENTINEL }),
        60,
      )
      await store.complete(queue, run.runId, run.claimToken, JSON.stringify({ result: SENTINEL }))
    } else if (run.taskId === failed.taskId) {
      await store.fail(
        queue,
        run.runId,
        run.claimToken,
        JSON.stringify({ name: 'Error', message: SENTINEL }),
        null,
      )
    }
  }
  if (!(await store.cancelTask(queue, cancelled.taskId))) throw new Error('seed could not cancel')
  await store.emitEvent(queue, 'page-ready', JSON.stringify({ payload: SENTINEL }))
  return {
    completed: completed.taskId,
    failed: failed.taskId,
    cancelled: cancelled.taskId,
    pending: pending.taskId,
  }
}

/** Claim the one run of the queue that is due, which must be the task's, and activate it. */
export async function claimActivated(
  db: CliDb,
  worker: string,
  taskId: string,
  queue = QUEUE,
  leaseSeconds = 60,
) {
  const [run] = await db.store.claim(queue, worker, { leaseSeconds, limit: 1 })
  if (run?.taskId !== taskId) throw new Error(`${worker} did not claim task ${taskId}`)
  if ((await db.store.activate(queue, run.runId, run.claimToken, run.claimGen)) === null) {
    throw new Error(`${worker} could not activate the run of task ${taskId}`)
  }
  return run
}

/**
 * A task whose saga began and that is rolling back: a registered step started, and the
 * task's failure placed a rollback pass. It answers the task and the forward run that
 * failed. Call it when the queue holds no other run that is due.
 */
export async function rollingBack(db: CliDb) {
  const { taskId, forward, fail } = await sagaStepStarted(db)
  await fail()
  return { taskId, forward }
}

/**
 * A running task whose registered saga step has started, and whose saga has not begun: its
 * one attempt has not failed yet. `fail` fails it as its worker would, which places the
 * rollback pass, so a test decides the instant the saga begins. Call it when the queue holds
 * no other run that is due.
 */
export async function sagaStepStarted(db: CliDb) {
  const task = await db.store.spawn(QUEUE, 'saga', '{}', { maxAttempts: 1 })
  const forward = await claimActivated(db, 'w-forward', task.taskId)
  await db.store.setCheckpoint(
    QUEUE,
    task.taskId,
    forward.runId,
    forward.claimToken,
    `${SAGA_STARTED_PREFIX}charge`,
    '1',
    60,
  )
  const fail = async (): Promise<void> => {
    const entered = await db.store.fail(
      QUEUE,
      forward.runId,
      forward.claimToken,
      '{"name":"E"}',
      null,
    )
    if (!entered.rollingBack) throw new Error('the failure placed no rollback pass')
  }
  return { taskId: task.taskId, forward, fail }
}

export interface SeededSagas {
  /** Failed, with a saga whose one rollback ran. */
  readonly rolledBack: string
  /** Failed, with a saga a failed rollback halted, whose error holds the sentinel. */
  readonly halted: string
}

/**
 * Two tasks whose saga began, written through the current store. Call it when the queue
 * holds no other run that is due, because each claim here must take the saga's own run.
 */
export async function seedSagas(db: CliDb): Promise<SeededSagas> {
  const store = db.store
  const cause = JSON.stringify({ name: 'Error', message: SENTINEL })
  const ended = async (name: 'rolled-back' | 'halted'): Promise<string> => {
    const task = await store.spawn(QUEUE, 'saga', '{}', { maxAttempts: 1 })
    const checkpoint = (run: { runId: string; claimToken: string }, key: string, state: string) =>
      store.setCheckpoint(QUEUE, task.taskId, run.runId, run.claimToken, key, state, 60)
    const forward = await claimActivated(db, `${name}-forward`, task.taskId)
    await checkpoint(forward, `${SAGA_STARTED_PREFIX}charge`, '1')
    await store.fail(QUEUE, forward.runId, forward.claimToken, cause, null)
    const pass = await claimActivated(db, `${name}-pass`, task.taskId)
    if (name === 'halted') {
      await store.failRollback(QUEUE, pass.runId, pass.claimToken, cause, null, {
        stepKey: 'charge',
        errorJson: cause,
      })
    } else {
      await checkpoint(pass, `${SAGA_ROLLBACK_PREFIX}charge`, 'null')
      await store.fail(QUEUE, pass.runId, pass.claimToken, cause, null)
    }
    return task.taskId
  }
  return { rolledBack: await ended('rolled-back'), halted: await ended('halted') }
}

/**
 * Fixture-built: a completed task whose payload is then set to NULL, which no engine path
 * writes and the decoders refuse. Call it when the queue holds no other run that is due.
 */
export async function seedRefused(db: CliDb): Promise<string> {
  const task = await db.store.spawn(QUEUE, 'report', '{}')
  const run = await claimActivated(db, 'refused-worker', task.taskId)
  await db.store.complete(QUEUE, run.runId, run.claimToken, '{}')
  await db.raw.batch('fixture:contradiction', [
    { sql: 'UPDATE tasks SET completed_payload = NULL WHERE task_id = ?', args: [task.taskId] },
  ])
  return task.taskId
}

/** What a test names for each argument a command takes but a task's id. */
const ARGUMENT_VALUES: Readonly<Record<string, string>> = {
  taskName: 'report',
  eventName: 'an-event',
}

/** The idempotency key a test hands a command that requires one. */
export const TABLE_KEY = 'a-key-of-the-table-walk'

/**
 * The command line a command runs with against a test database: every argument and every
 * required flag filled in, `--yes` for a command that takes it, and `--json`. A command that
 * takes an argument or a required flag this does not know fails here, so a new command gets
 * a line of its own.
 */
export function commandLine(
  spec: CommandSpec,
  db: Pick<CliDb, 'target'>,
  taskId: string,
  extra: readonly string[] = [],
): string[] {
  const line: string[] = [spec.verb]
  for (const name of spec.positionals) {
    const value = name === 'taskId' ? taskId : ARGUMENT_VALUES[name]
    if (value === undefined)
      throw new Error(`no test value for the argument ${name} of ${spec.verb}`)
    line.push(value)
  }
  for (const [name, flag] of Object.entries(spec.flags)) {
    if (flag.required !== true) continue
    if (name === 'queue') line.push('--queue', QUEUE)
    else if (name === 'target') line.push('--target', db.target)
    else if (name === 'key') line.push('--key', TABLE_KEY)
    else if (name === 'completed-after' || name === 'cancelled-after') line.push(`--${name}`, '1h')
    else throw new Error(`no test value for the flag --${name} of ${spec.verb}`)
  }
  if (Object.hasOwn(spec.flags, 'yes')) line.push('--yes')
  return [...line, '--json', ...extra]
}

/** Every command the table says opens a store. */
export const STORE_COMMANDS: readonly CommandSpec[] = VERBS.map((verb) => COMMANDS[verb]).filter(
  (spec) => spec.opensStore,
)

/** An event row whose payload is SQL NULL, which version 10 refuses to migrate over. */
export async function plantNullPayload(db: CliDb): Promise<void> {
  await db.raw.batch('fixture:null-payload', [
    {
      sql: 'INSERT INTO events (queue, event_name, payload) VALUES (?, ?, NULL)',
      args: [QUEUE, 'written-by-another-port'],
    },
  ])
}

/**
 * The command lines whose answers must match on every dialect, for one seeded database. The
 * command table says which reads there are: each read that takes no argument runs once,
 * each read that names a task runs for every seeded task and for one the queue does not
 * hold, and each that takes an idempotency key in place of the id runs by the key as well.
 * So a read joins the comparison by joining the table.
 */
export function comparedLines(
  seeded: SeededTasks & Partial<SeededSagas> & { readonly refused?: string },
): string[][] {
  const reads = STORE_COMMANDS.filter((spec) => !spec.writes)
  const lines: string[][] = reads
    .filter((spec) => spec.positionals.length === 0)
    .map(({ verb }) => [verb, '--queue', QUEUE, '--json'])
  // What a claim or a sweep would take this instant, one row to a leg.
  lines.push(['stuck', '--queue', QUEUE, '--json', '--grace', '0s', '--limit', '1'])
  // And every live task, by its age.
  lines.push(['stuck', '--queue', QUEUE, '--json', '--older-than', '0s'])
  for (const taskId of [...Object.values(seeded), 'no-such-task']) {
    for (const { verb } of reads.filter((spec) => spec.positionals.includes('taskId'))) {
      lines.push([verb, taskId, '--queue', QUEUE, '--json'])
      lines.push([verb, taskId, '--queue', QUEUE, '--json', '--reveal'])
    }
  }
  lines.push(['checkpoints', seeded.completed, '--queue', QUEUE, '--json', '--attempt', '1'])
  for (const { verb } of reads.filter((spec) => spec.alternative?.flag === 'key')) {
    lines.push([verb, '--key', COMPLETED_KEY, '--queue', QUEUE, '--json'])
    lines.push([verb, '--key', COMPLETED_KEY, '--queue', QUEUE, '--json', '--reveal'])
    lines.push([verb, '--key', 'a-key-no-task-has', '--queue', QUEUE, '--json'])
  }
  return lines
}

/** The repository's root and the CLI's bin, for a case that runs the bin as a child process. */
export const ROOT = fileURLToPath(new URL('../../..', import.meta.url))
export const BIN = join(ROOT, 'packages', 'cli', 'bin', 'durablerun.ts')

/** A JSON answer of the CLI, read loosely: a test names the fields it asks about. */
export type JsonAnswer = Readonly<Record<string, unknown>> & {
  readonly error?: { readonly kind?: string; readonly cause?: string; readonly message?: string }
}

/** One libSQL database of a test, closed whatever the body does. */
export async function onDb<T>(name: string, body: (db: CliDb) => Promise<T>): Promise<T> {
  const db = await openCliDb('libsql', name)
  try {
    return await body(db)
  } finally {
    await db.close()
  }
}

/** The flags every write to a queue takes: the queue, and the store named again. */
export const writeFlags = (db: Pick<CliDb, 'target'>): string[] => [
  '--queue',
  QUEUE,
  '--target',
  db.target,
]

/** The two windows every purge names, each at the shortest a policy takes. */
export const PURGE_WINDOWS: readonly string[] = [
  '--completed-after',
  '1h',
  '--cancelled-after',
  '1h',
]

/** The windows of a policy that names every ended state. */
export const PURGE_EVERY_STATE: readonly string[] = [...PURGE_WINDOWS, '--failed-after', '1h']

/**
 * The commands that write through a store and are no drive verb, each with the file that
 * holds its cases: `migrate` writes the schema, `purge` deletes through the retention
 * port, and `selftest` sends the calls of the others to a queue of its own. Every other
 * command that writes is a drive verb, so a new one joins the drive verbs' cases until
 * someone names it here.
 */
const WRITES_WITH_CASES_OF_THEIR_OWN: Readonly<Record<string, string>> = {
  migrate: 'migrate.test.ts',
  purge: 'purge.test.ts and purge-twin.test.ts',
  selftest: 'selftest.test.ts',
}

/** The drive verbs as the command table gives them: every command that writes but those above. */
export const driveVerbsOfTheTable = () =>
  VERBS.filter(
    (verb) =>
      COMMANDS[verb].opensStore &&
      COMMANDS[verb].writes &&
      !Object.hasOwn(WRITES_WITH_CASES_OF_THEIR_OWN, verb),
  )

/** What a run changed: its answer, and whether a dump of every table is as it was before. */
export async function changedBy<T>(db: CliDb, run: () => Promise<T>) {
  const before = await db.dump()
  const out = await run()
  return { out, unchanged: (await db.dump()) === before }
}

/**
 * Children that completed under a parent that is still running. Each is a candidate once
 * it is a window old, and the barrier keeps it: its parent's replay would spawn it again.
 */
export async function childrenOfARunningParent(db: CliDb, count: number): Promise<string[]> {
  const parent = await db.store.spawn(QUEUE, 'parent', '{}')
  const running = await claimActivated(db, 'purge-parent', parent.taskId)
  const children: string[] = []
  for (let index = 0; index < count; index++) {
    const child = await db.store.spawn(QUEUE, 'child', '{}', {
      childOf: {
        parentQueue: QUEUE,
        parentTaskId: parent.taskId,
        runId: running.runId,
        claimToken: running.claimToken,
        replayKey: `child#${index}`,
      },
    })
    const worked = await claimActivated(db, `purge-child-${index}`, child.taskId)
    await db.store.complete(QUEUE, worked.runId, worked.claimToken, '{}')
    children.push(child.taskId)
  }
  return children
}

/**
 * A child that completed under a parent of one attempt, which failed a second later. The
 * child is listed before its parent, and nothing keeps it but that parent, which can be
 * revived. It leaves the test clock a second on.
 */
export async function childOfAFailedParent(db: CliDb): Promise<{ parent: string; child: string }> {
  const parent = await db.store.spawn(QUEUE, 'parent', '{}', { maxAttempts: 1 })
  const running = await claimActivated(db, 'failing-parent', parent.taskId)
  const child = await db.store.spawn(QUEUE, 'child', '{}', {
    childOf: {
      parentQueue: QUEUE,
      parentTaskId: parent.taskId,
      runId: running.runId,
      claimToken: running.claimToken,
      replayKey: 'child#0',
    },
  })
  const worked = await claimActivated(db, 'its-child', child.taskId)
  await db.store.complete(QUEUE, worked.runId, worked.claimToken, '{}')
  await db.admin.setFakeNowEpochMs(NOW_MS + 1_000)
  await db.store.fail(QUEUE, running.runId, running.claimToken, '{"name":"E"}', null)
  return { parent: parent.taskId, child: child.taskId }
}

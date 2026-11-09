import { existsSync } from 'node:fs'
import type {
  AgedTasksOptions,
  CancelOptions,
  HeldOperatorReads,
  HeldRetention,
  IdSource,
  OperatorReads,
  PurgeCandidatesOptions,
  PurgeUnitTarget,
  Retention,
  RetentionPolicy,
  SchedulerStore,
  SpawnOptions,
  SqlExecutor,
  StoreAdmin,
  StoreUrlReading,
  StoreUrlRefusal,
  StuckRunsOptions,
} from '@durablerun/core'

/**
 * The one file of the CLI that imports a store package (biome's noRestrictedImports holds
 * every other file to that). It picks a store by the URL's scheme, imports it lazily, and
 * hands back typed ports narrowed to the calls a command may make, never an executor.
 */

/** The schema versions a store's reads accept, as the store package exports them. */
export interface SchemaWindow {
  readonly oldest: number
  readonly newest: number
}

/** The admin calls a command may make. The fake clock's setter cannot be written. */
export type CliAdmin = Pick<StoreAdmin, 'schemaVersion' | 'nowEpochMs' | 'migrate'>

/**
 * The scheduler calls a command may make: two reads, the five calls the drive verbs are,
 * and the read of a queue's next wake that `sweep` prints. A claim cannot be written, nor
 * any call a worker makes under one.
 */
export type CliScheduler = Pick<
  SchedulerStore,
  | 'getTaskResult'
  | 'getCheckpoints'
  | 'spawn'
  | 'emitEvent'
  | 'cancelTask'
  | 'retryTask'
  | 'sweep'
  | 'nextWakeAtEpochMs'
>

/** The operator reads a command may make, which is every one the port has. */
export type CliOperator = Pick<
  OperatorReads,
  | 'taskFacts'
  | 'taskIdByKey'
  | 'eventState'
  | 'stuckRuns'
  | 'agedTasks'
  | 'queueStatus'
  | 'tableRows'
  | 'eventWaiters'
  | 'eventPayload'
  | 'taskAdmission'
>

/**
 * The retention calls a command may make, which is every one the port has: the listing of
 * what a purge may take, the purge of one unit, and the read of what the barrier says of
 * one. `purge` calls them, and `selftest` sends each once.
 */
export type CliRetention = Pick<Retention, 'purgeCandidates' | 'purgeUnit' | 'purgeAdmission'>

/** What an operator should know before a migration crosses a version, as a store says it. */
export type SchemaVersionNotes = Readonly<Record<number, string>>

export interface OpenedStore {
  /** The URL scheme the store was picked by, `file:` or `:memory:` for a local libSQL file. */
  readonly scheme: string
  readonly window: SchemaWindow
  readonly notes: SchemaVersionNotes
  readonly admin: CliAdmin
  readonly scheduler: CliScheduler
  readonly operator: CliOperator
  readonly retention: CliRetention
  /**
   * The batches the ports sent so far, in order, when the command asked for the record to
   * be kept, and nothing otherwise. It is a record: it sends nothing, and it is handed out
   * as it is held, to be read and not changed.
   */
  sent(): readonly SentBatch[]
  close(): Promise<void>
}

/** One batch a command sent: its label, and whether the store answered it. */
export interface SentBatch {
  readonly label: string
  /** False for a batch the store failed, or whose answer never came. */
  readonly answered: boolean
}

/**
 * An executor that keeps the label of every batch sent through it, in the order the
 * answers came, with whether the store answered. `selftest` reads it to say which label
 * failed: a call sends more batches than the ones the command table names it for.
 */
export function keepingWhatIsSent(real: SqlExecutor): {
  readonly executor: SqlExecutor
  sent(): readonly SentBatch[]
} {
  const batches: SentBatch[] = []
  return {
    executor: {
      batch: async (label, statements, control) => {
        try {
          const answer = await real.batch(label, statements, control)
          batches.push({ label, answered: true })
          return answer
        } catch (error) {
          batches.push({ label, answered: false })
          throw error
        }
      },
    },
    sent: () => batches,
  }
}

/** What a store that keeps no record hands out: nothing, however many batches it sent. */
const NOTHING_KEPT: readonly SentBatch[] = Object.freeze([])

export interface OpenOptions {
  /**
   * Whether opening may create the database. Only a command that writes may: a read of a
   * `file:` URL that names no file is refused before a client opens, because a libSQL
   * client creates the file it is pointed at.
   */
  readonly mayCreate?: boolean
  /**
   * Whether to keep a record of every batch sent. Only the command that reads the record
   * asks for it, so a long run of any other command holds nothing for each batch.
   */
  readonly keepsWhatIsSent?: boolean
  /** For tests: wraps the executor every port sends through, to watch it or to fail it. */
  readonly wrapExecutor?: (executor: SqlExecutor) => SqlExecutor
}

/**
 * A store URL as the store package that takes it read it, once (DESIGN.md §3.11), with what
 * that store's build reads. Everything a command says of the store, and the store it opens,
 * comes from this one reading: the URL's text is read by nothing else.
 */
export interface StoreReading {
  /** The scheme the store read the URL under, in lower case with its colon. */
  readonly scheme: string
  /**
   * What a write names with `--target`: the host the driver is handed, with the port when
   * the URL writes one; or a database file's path as the URL writes it, decoded; or
   * `:memory:`. It is empty for `file:` with no path, a database no later command can open.
   */
  readonly target: string
  /** The absolute path of the database file that opening creates when none is there. */
  readonly file?: string
  readonly window: SchemaWindow
  readonly notes: SchemaVersionNotes
  /** Opens the store's client from the reading. */
  open(): StoreClient
}

export type StoreOpener = (
  reading: StoreReading,
  ids: IdSource,
  options?: OpenOptions,
) => Promise<OpenedStore>

/** A URL or a token no store takes. Nothing was opened. */
export class StoreUrlError extends Error {
  override readonly name = 'StoreUrlError'
}

/**
 * A command that may not create a database named a file that does not exist. Nothing was
 * opened or created. It carries the store's window, so migrate can say what it would apply.
 */
export class MissingDatabaseError extends Error {
  override readonly name = 'MissingDatabaseError'
  constructor(
    message: string,
    readonly window: SchemaWindow,
  ) {
    super(message)
  }
}

/** How a store makes each port over an executor. */
interface StorePorts {
  admin(db: SqlExecutor): StoreAdmin
  scheduler(db: SqlExecutor, ids: IdSource): SchedulerStore
  operator(db: SqlExecutor): HeldOperatorReads
  retention(db: SqlExecutor, ids: IdSource): HeldRetention
}

/** A store's opened client, with how that store makes each port over it. */
export interface StoreClient extends StorePorts {
  readonly executor: SqlExecutor
  close(): Promise<void>
}

/**
 * A store package's reading of the URL with that store's window, notes and ports, or the
 * package's refusal as a command words it.
 */
function storeReading<Executor extends SqlExecutor & { close(): void | Promise<void> }>(
  read: StoreUrlReading<Executor> | StoreUrlRefusal,
  window: SchemaWindow,
  notes: SchemaVersionNotes,
  ports: StorePorts,
): StoreReading {
  if ('refused' in read) {
    throw new StoreUrlError(
      `DURABLERUN_STORE_URL ${read.refused}. The URL is not printed, because it can hold a password`,
    )
  }
  return {
    scheme: read.scheme,
    target: read.target,
    ...(read.file === undefined ? {} : { file: read.file }),
    window,
    notes,
    open: () => {
      const executor = opened(() => read.open())
      return {
        ...ports,
        executor,
        close: async () => {
          await executor.close()
        },
      }
    },
  }
}

/** A store's loader: it imports the one store package the URL picks and has it read the URL. */
/**
 * A store's client, made from a reading. A client that throws as it is made, as libSQL's does
 * for a file in a directory that is not there, is answered by a sentence of the CLI's own:
 * a foreign error's message can quote what the client was handed.
 */
function opened<Executor>(open: () => Executor): Executor {
  try {
    return open()
  } catch {
    throw new StoreUrlError(
      "the store's client could not open the store DURABLERUN_STORE_URL names; for a file: URL, the directory of the file must be there. The client's message is not printed, because it can quote the URL",
    )
  }
}

type Loader = (url: string, token: string | undefined) => Promise<StoreReading>

const libsql: Loader = async (url, token) => {
  const store = await import('@durablerun/store-libsql')
  return storeReading(
    store.readStoreUrl(url, token),
    store.READABLE_SCHEMA_WINDOW,
    store.SCHEMA_VERSION_NOTES,
    {
      admin: (db) => new store.LibsqlStoreAdmin(db),
      scheduler: (db, ids) => new store.LibsqlSchedulerStore(db, ids),
      operator: store.operatorReads,
      retention: store.retention,
    },
  )
}

const postgres: Loader = async (url, token) => {
  refuseToken('PostgreSQL', token)
  const store = await import('@durablerun/store-postgres')
  return storeReading(
    store.readStoreUrl(url),
    store.READABLE_SCHEMA_WINDOW,
    store.SCHEMA_VERSION_NOTES,
    {
      admin: (db) => new store.PostgresStoreAdmin(db),
      scheduler: (db, ids) => new store.PostgresSchedulerStore(db, ids),
      operator: store.operatorReads,
      retention: store.retention,
    },
  )
}

const mysql: Loader = async (url, token) => {
  refuseToken('MySQL', token)
  const store = await import('@durablerun/store-mysql')
  return storeReading(
    store.readStoreUrl(url),
    store.READABLE_SCHEMA_WINDOW,
    store.SCHEMA_VERSION_NOTES,
    {
      admin: (db) => new store.MysqlStoreAdmin(db),
      scheduler: (db, ids) => new store.MysqlSchedulerStore(db, ids),
      operator: store.operatorReads,
      retention: store.retention,
    },
  )
}

function refuseToken(store: string, token: string | undefined): void {
  if (token !== undefined) {
    throw new StoreUrlError(
      `DURABLERUN_STORE_TOKEN is set, and a ${store} URL carries its credentials itself; only a libSQL URL takes a token`,
    )
  }
}

/**
 * The store package each URL goes to, by how the URL starts. `:memory:` is a whole URL, and
 * the rest are schemes. This picks the package to import and nothing more: the package reads
 * the URL, and may refuse one that starts as its own.
 */
const LOADERS: Readonly<Record<string, Loader>> = Object.freeze({
  ':memory:': libsql,
  'file:': libsql,
  'libsql:': libsql,
  'https:': libsql,
  'wss:': libsql,
  'postgres:': postgres,
  'postgresql:': postgres,
  'mysql:': mysql,
})

export const STORE_SCHEMES: readonly string[] = Object.freeze(Object.keys(LOADERS))

/**
 * Has the store package a URL starts as read it, once. A URL no store takes, or one its
 * store refuses, throws a StoreUrlError that quotes nothing of the URL: any part of a
 * mistyped store URL can hold a password, and a database credential is full admin.
 */
export async function readStore(url: string, token: string | undefined): Promise<StoreReading> {
  const colon = url.indexOf(':')
  const start = url === ':memory:' ? url : url.slice(0, colon + 1).toLowerCase()
  const loader = Object.hasOwn(LOADERS, start) ? LOADERS[start] : undefined
  if (loader === undefined) {
    throw new StoreUrlError(
      `DURABLERUN_STORE_URL names no store; it must start with one of ${STORE_SCHEMES.join(', ')}`,
    )
  }
  return loader(url, token)
}

/**
 * Opens the store a reading names. A command that may not create a database is refused
 * before a client opens when the reading names a file that is not there, because a libSQL
 * client creates the file it is pointed at.
 */
export const openStore: StoreOpener = async (reading, ids, options = {}) => {
  if (options.mayCreate !== true && reading.file !== undefined && !existsSync(reading.file)) {
    throw new MissingDatabaseError(
      `no database file is at ${reading.file}; migrate --yes creates and initializes one`,
      reading.window,
    )
  }
  const opened = reading.open()
  // The record is kept outside a test's wrapper, so it sees the batch as the ports did.
  const wrapped = options.wrapExecutor?.(opened.executor) ?? opened.executor
  const kept =
    options.keepsWhatIsSent === true
      ? keepingWhatIsSent(wrapped)
      : { executor: wrapped, sent: () => NOTHING_KEPT }
  const db = kept.executor
  const admin = opened.admin(db)
  const scheduler = opened.scheduler(db, ids)
  const operator = opened.operator(db)
  const retention = opened.retention(db, ids)
  return {
    scheme: reading.scheme,
    window: reading.window,
    notes: reading.notes,
    admin: Object.freeze({
      schemaVersion: () => admin.schemaVersion(),
      nowEpochMs: () => admin.nowEpochMs(),
      migrate: () => admin.migrate(),
    }),
    scheduler: Object.freeze({
      getTaskResult: (queue: string, taskId: string) => scheduler.getTaskResult(queue, taskId),
      getCheckpoints: (queue: string, taskId: string, attempt: number) =>
        scheduler.getCheckpoints(queue, taskId, attempt),
      spawn: (queue: string, taskName: string, paramsJson: string, spawnOptions?: SpawnOptions) =>
        scheduler.spawn(queue, taskName, paramsJson, spawnOptions),
      emitEvent: (queue: string, eventName: string, payloadJson: string) =>
        scheduler.emitEvent(queue, eventName, payloadJson),
      cancelTask: (queue: string, taskId: string, cancelOptions?: CancelOptions) =>
        scheduler.cancelTask(queue, taskId, cancelOptions),
      retryTask: (queue: string, taskId: string) => scheduler.retryTask(queue, taskId),
      sweep: (queue: string, limit: number) => scheduler.sweep(queue, limit),
      nextWakeAtEpochMs: (queue: string) => scheduler.nextWakeAtEpochMs(queue),
    }),
    operator: Object.freeze({
      taskFacts: (queue: string, taskId: string) => operator.taskFacts(queue, taskId),
      taskIdByKey: (queue: string, idempotencyKey: string) =>
        operator.taskIdByKey(queue, idempotencyKey),
      eventState: (queue: string, eventName: string) => operator.eventState(queue, eventName),
      stuckRuns: (queue: string, options: StuckRunsOptions) => operator.stuckRuns(queue, options),
      agedTasks: (queue: string, options: AgedTasksOptions) => operator.agedTasks(queue, options),
      queueStatus: (queue: string) => operator.queueStatus(queue),
      tableRows: (queue: string) => operator.tableRows(queue),
      eventWaiters: (queue: string, eventName: string) => operator.eventWaiters(queue, eventName),
      eventPayload: (queue: string, eventName: string) => operator.eventPayload(queue, eventName),
      taskAdmission: (queue: string, taskId: string) => operator.taskAdmission(queue, taskId),
    }),
    retention: Object.freeze({
      purgeCandidates: (queue: string, policy: RetentionPolicy, page: PurgeCandidatesOptions) =>
        retention.purgeCandidates(queue, policy, page),
      purgeUnit: (queue: string, unit: PurgeUnitTarget, policy: RetentionPolicy) =>
        retention.purgeUnit(queue, unit, policy),
      purgeAdmission: (queue: string, unit: PurgeUnitTarget, policy: RetentionPolicy) =>
        retention.purgeAdmission(queue, unit, policy),
    }),
    sent: kept.sent,
    close: () => opened.close(),
  }
}

import {
  PermanentStoreError,
  RESERVED_EVENT_PREFIX,
  SchemaMismatchError,
  SchemaNotInitializedError,
  type SqlBatchControl,
  type SqlBatchMode,
  type SqlExecutor,
  type SqlResult,
  type SqlRow,
  type SqlStatement,
  type SqlTransactionLock,
  StoreAccessRefusedError,
  StoreUnavailableError,
  type StoreUrlReading,
  type StoreUrlRefusal,
  isTreeBuiltRead,
  refuseUnknownLockKind,
  sqlBatchMode,
  sqlTransactionLock,
} from '@durablerun/core'
import {
  DatabaseError,
  type FieldDef,
  Pool,
  type PoolClient,
  type PoolConfig,
  type QueryConfig,
  type QueryResult,
} from 'pg'
import { compilePostgresPlaceholders } from './placeholders.js'
import { SCHEMA_VERSION_READ_SQL } from './schema.js'
import { postgresPoolConfig, readPostgresUrl } from './store-url.js'

const INT8_OID = 20
const BYTEA_OID = 17

/** PostgreSQL states that prove the installed relations differ from this build. */
const SCHEMA_MISMATCH_SQLSTATES = new Set([
  '3F000', // invalid_schema_name
  '42701', // duplicate_column
  '42703', // undefined_column
  '42704', // undefined_object
  '42804', // datatype_mismatch
  '42883', // undefined_function/operator for the installed column types
  '42P01', // undefined_table
  '42P07', // duplicate_table/relation
])

/**
 * The SQLSTATE class whose every code says the server refused the credential: 28, invalid
 * authorization specification. A password that is not the role's is 28P01, and a role that
 * may not log in, or that no rule of the server lets in, is 28000.
 */
const ACCESS_REFUSED_SQLSTATE_CLASS = '28'

/**
 * SQLSTATE insufficient_privilege: the role may not send this statement. PostgreSQL files it
 * in class 42 beside a syntax error, so it is read before the permanent classes. The
 * statement is fine, and a grant to the role changes the answer.
 */
const INSUFFICIENT_PRIVILEGE = '42501'

/** Whether a SQLSTATE says the server refused the credential, or what it may do. */
function isAccessRefusal(code: string): boolean {
  return code.slice(0, 2) === ACCESS_REFUSED_SQLSTATE_CLASS || code === INSUFFICIENT_PRIVILEGE
}

/**
 * SQLSTATE classes whose every code says the statement was refused for good, with these
 * values: 22 data exception, 23 integrity constraint violation, and 42 syntax error or
 * access rule violation. The same batch fails the same way on every retry. The schema
 * mismatch states above are read first, because a migration repairs those and they keep
 * their own type, and so is a missing privilege, which is in class 42 and is an access
 * refusal.
 *
 * Every other class is an outage: 08 connection exception, 40 transaction rollback (a
 * serialization failure, and a deadlock victim, which the executor runs again before it
 * reports one), 53 insufficient resources, 57 operator intervention, 58 system error, and
 * any class this list does not name.
 */
const PERMANENT_SQLSTATE_CLASSES = new Set(['22', '23', '42'])

type PoolPort = Pick<Pool, 'connect' | 'end'>

interface PreparedStatement {
  readonly sql: string
  readonly args: unknown[]
  readonly skipUnlessWrote?: number
}

class PostgresResultContractError extends TypeError {}

/**
 * Reads a PostgreSQL URL once, into what names the store and a way to open it from that
 * reading (DESIGN.md §3.11), or into a refusal that quotes nothing of the URL.
 */
export function readStoreUrl(url: string): StoreUrlReading<PgExecutor> | StoreUrlRefusal {
  const read = readPostgresUrl(url)
  if ('refused' in read) return read
  return { scheme: read.scheme, target: read.target, open: () => PgExecutor.open(read.config) }
}

/**
 * Construct a pool whose idle-client failures have an EventEmitter owner.
 * pg-pool removes the failed idle client before emitting; the listener keeps
 * that recoverable pool maintenance event from terminating the Node process.
 */
export function createOwnedPostgresPool(config: string | PoolConfig = {}): Pool {
  const pool = new Pool(postgresPoolConfig(config))
  pool.on('error', (error) => {
    void error
  })
  return pool
}

function prepareStatements(
  label: string,
  statements: readonly SqlStatement[],
): PreparedStatement[] {
  return statements.map((statement, statementIndex) => {
    for (const [argumentIndex, argument] of statement.args.entries()) {
      if (argument === undefined) {
        throw new TypeError(
          `batch(${label}) statement ${statementIndex} argument ${argumentIndex} is undefined — bind null explicitly if that is what you mean`,
        )
      }
    }

    const compiled = compilePostgresPlaceholders(statement.sql)
    if (compiled.parameterCount !== statement.args.length) {
      throw new TypeError(
        `batch(${label}) statement ${statementIndex} has ${compiled.parameterCount} placeholders but ${statement.args.length} arguments`,
      )
    }
    const gate = statement.skipUnlessWrote
    if (gate === undefined) return { sql: compiled.sql, args: [...statement.args] }
    if (!Number.isInteger(gate) || gate < 0 || gate >= statementIndex) {
      throw new TypeError(
        `batch(${label}) statement ${statementIndex} is gated by statement ${gate}, which is not an earlier statement of the batch`,
      )
    }
    return { sql: compiled.sql, args: [...statement.args], skipUnlessWrote: gate }
  })
}

function canonicalInt8(value: bigint): number | bigint {
  return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(value)
    : value
}

function normalizeInt8(value: unknown, column: string): number | bigint | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'bigint') return canonicalInt8(value)
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value
  if (typeof value === 'string' && /^-?(0|[1-9][0-9]*)$/.test(value)) {
    return canonicalInt8(BigInt(value))
  }
  throw new PostgresResultContractError(
    `PostgreSQL int8 column ${column} returned a non-integral value`,
  )
}

function normalizeBytea(value: unknown, column: string): Uint8Array | null {
  if (value === null || value === undefined) return null
  if (value instanceof Uint8Array) return new Uint8Array(value)
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0))
  throw new PostgresResultContractError(
    `PostgreSQL bytea column ${column} returned a non-binary value`,
  )
}

function normalizeValue(value: unknown, field: FieldDef): SqlRow[string] {
  if (field.dataTypeID === INT8_OID) return normalizeInt8(value, field.name)
  if (field.dataTypeID === BYTEA_OID) return normalizeBytea(value, field.name)
  if (value === undefined || value === null) return null
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'bigint' ||
    value instanceof Uint8Array
  ) {
    return value instanceof Uint8Array ? new Uint8Array(value) : value
  }
  throw new PostgresResultContractError(
    `PostgreSQL column ${field.name} returned a value outside the SqlRow contract`,
  )
}

function normalizeResult(result: QueryResult<Record<string, unknown>>): SqlResult {
  const rows = result.rows.map((row) => {
    const normalized: SqlRow = {}
    for (const field of result.fields)
      normalized[field.name] = normalizeValue(row[field.name], field)
    return normalized
  })
  return {
    rows,
    rowsAffected: result.fields.length > 0 ? rows.length : (result.rowCount ?? 0),
  }
}

/**
 * One migrator at a time, and the second one waits. This lock conflicts with itself and
 * with the row-exclusive lock a sentinel insert takes, so a second migrator stops here
 * holding nothing, and when the first has committed it loses to that sentinel. Without it
 * the second blocks on the first one's uncommitted sentinel while it holds its own
 * row-exclusive lock on meta, and a version that then locks the table deadlocks with it,
 * which PostgreSQL ends only after its deadlock timeout. A read does not conflict with this
 * lock, so it stops no statement's clock read. A version that locks meta itself, as version
 * 7 does, stops every statement from its own lock until it commits.
 *
 * It is a lock on the version table, so only a batch that runs once that table exists can
 * name it: every version's batch, and not the bootstrap. The released build sent this same
 * statement as the first of each version's batch, so a migrator of either build waits for
 * the other's.
 */
const MIGRATION_LOCK_SQL = 'LOCK TABLE meta IN SHARE ROW EXCLUSIVE MODE'

/**
 * A write whose label begins with `migrate:` is a migration write, and every one but the
 * bootstrap has to name the migration lock in its control. The label is read here only to
 * REFUSE: the lock a batch runs under is the one its control names. The lock was a
 * statement of the batch once, which no wrapper could drop. A control can be dropped, by a
 * wrapper that rebuilds it from a mode, and the batch would then run with no lock on meta,
 * where a second migrator deadlocks with a version that locks the table. The bootstrap names
 * no lock, because the lock lives on the table it creates.
 */
function refuseMigrationWriteWithoutItsLock(
  label: string,
  mode: SqlBatchMode,
  lock: SqlTransactionLock | undefined,
): void {
  const needsTheLock =
    mode === 'write' && label.startsWith('migrate:') && label !== 'migrate:bootstrap'
  if (needsTheLock && lock?.kind !== 'migration') {
    throw new TypeError(
      `batch(${label}) is a migration write that names no migration lock: pass core's MIGRATION_WRITE as its batch control`,
    )
  }
}

type LockAcquisition = (client: PoolClient) => Promise<void>

/**
 * How a lock is taken, decided before a connection is: a lock of a kind this executor does
 * not implement is refused with nothing sent. A later build of core can add a kind. Taken
 * for a kind this executor knows, the batch would run under the wrong lock, and ignored it
 * would run under none.
 */
function transactionLockAcquisition(lock: SqlTransactionLock): LockAcquisition {
  switch (lock.kind) {
    case 'event':
    case 'claim':
      return (client) => acquireTransactionLock(client, lock)
    case 'migration':
      return async (client) => {
        await client.query(MIGRATION_LOCK_SQL)
      }
    default:
      return refuseUnknownLockKind(lock)
  }
}

async function acquireTransactionLock(
  client: PoolClient,
  lock: Exclude<SqlTransactionLock, { readonly kind: 'migration' }>,
): Promise<void> {
  if (lock.kind === 'event' && !lock.eventName.startsWith(RESERVED_EVENT_PREFIX)) {
    // A caller's event takes the lock every build has taken for it: a row of
    // `event_locks`, inserted when it is missing and then locked. A process of an older
    // build keeps running after a newer one has migrated, because a store never reads
    // the schema version, so for the length of a deploy both builds emit and await the
    // same events. Two lock kinds would not exclude each other, and an emit could then
    // slip between an await's read of no event and its wait row, which strands the
    // waiter. The row can go once no build that takes it can still run (BUILD.md).
    const args = [lock.queue, lock.eventName]
    await client.query(
      `INSERT INTO event_locks (queue, event_name)
       VALUES ($1, $2)
       ON CONFLICT (queue, event_name) DO NOTHING`,
      args,
    )
    await client.query(
      `SELECT 1 FROM event_locks
       WHERE queue = $1 AND event_name = $2
       FOR UPDATE`,
      args,
    )
    return
  }
  if (lock.kind === 'event') {
    // The engine's own event, which is the completion event of a task. No build before
    // child tasks locks one, so nothing has to agree with a row, and a row would be a
    // row for every task that ever ends, awaited or not, which nothing deletes. The
    // lock is transaction-scoped and advisory. Its key is the identity of the `events`
    // table as this session resolves it, so two pools that reach the same tables
    // through different search paths still exclude each other. A hash collision can
    // only over-serialize unrelated events.
    await client.query(
      `SELECT pg_advisory_xact_lock(hashtextextended(
         jsonb_build_array(
           'durablerun:event', 'events'::regclass::oid::text, $1::text, $2::text
         )::text,
         0
       ))`,
      [lock.queue, lock.eventName],
    )
    return
  }

  // Claim tokens are fresh per tick, so a durable row sentinel would grow
  // without bound. A transaction-scoped advisory lock has exactly the needed
  // lifetime. PostgreSQL computes the key from bound coordinates plus the
  // database/schema and a fixed domain tag; a hash collision can only
  // over-serialize unrelated claims, never let equal coordinates overlap.
  await client.query(
    `SELECT pg_advisory_xact_lock(hashtextextended(
       jsonb_build_array(
         current_database(), current_schema(), 'durablerun:claim', $1::text, $2::text
       )::text,
       0
     ))`,
    [lock.queue, lock.claimToken],
  )
}

// A read batch is one REPEATABLE READ snapshot, unless it is one read the executor knows
// to be a read, which is sent alone (`sentAlone`). The canonical schema-version read is
// the other exception. PostgreSQL resolves a name against the newest catalog, and REPEATABLE READ
// takes its snapshot before the statement does that, so the read could see a concurrent
// bootstrap's meta table and not the version row committed with it. READ COMMITTED takes
// the execution snapshot after the lookup, and one statement needs no snapshot held
// across statements. Raced through real migrators: rejected in 18 of 300 rounds under
// REPEATABLE READ, and in none of 1800 under READ COMMITTED.
const BEGIN_READ = 'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY'
const BEGIN_VERSION_READ = 'BEGIN TRANSACTION ISOLATION LEVEL READ COMMITTED READ ONLY'

/**
 * One statement for the extended query protocol: parse, bind, execute and sync, sent in one
 * flush, so it costs the round trip the simple protocol costs. The server refuses text
 * that holds more than one statement there. The driver's types do not name the option.
 */
function oneStatement(
  text: string,
  values: readonly unknown[],
): QueryConfig & { readonly queryMode: 'extended' } {
  return { text, values: [...values], queryMode: 'extended' }
}

/**
 * Whether a batch is sent as its one statement alone, outside a transaction block, where
 * PostgreSQL runs it in a transaction of its own, in one round trip where a read batch's
 * transaction cost three.
 *
 * Only a read goes alone, and only one the executor KNOWS is a read: a statement core
 * compiled on its read path (`isTreeBuiltRead`), whose root is a SELECT inside a closed
 * grammar. How a statement's text begins shows nothing: a text that begins with SELECT can
 * call `nextval`, and the simple query protocol runs `SELECT 1; DELETE ...` whole. A read
 * sent as text therefore keeps the read-only transaction, where the server refuses every
 * write. The schema-version read is text, so it keeps its transaction and the READ
 * COMMITTED it needs.
 *
 * The brand says where a statement came from, and not what a store's own fragment holds:
 * core reads a fragment for clocks and comments only. A fragment that holds a second
 * statement is refused by the server, because a read sent alone goes through the extended
 * protocol (`oneStatement`), which takes one statement. A fragment that CALLS a function
 * that writes is refused by nothing once the read goes alone. No read of the stores calls
 * one.
 *
 * What the transaction gave such a read still holds: one statement reads through one
 * snapshot, its subqueries included, at any isolation level. It runs at the session's
 * default level, which belongs to whoever owns the pool.
 *
 * A write always keeps its transaction. The transaction is what rolls a write back when
 * its result is refused, which the executor learns only after the server has run the
 * statement, and a statement such as LOCK TABLE needs the block.
 */
function sentAlone(statements: readonly SqlStatement[], mode: SqlBatchMode): boolean {
  const [statement] = statements
  if (statement === undefined || statements.length !== 1) return false
  if (mode !== 'read') return false
  return isTreeBuiltRead(statement)
}

function isSchemaVersionRead(
  label: string,
  statements: readonly SqlStatement[],
  mode: SqlBatchMode,
): boolean {
  const statement = statements[0]
  return (
    label === 'migrate:version' &&
    mode === 'read' &&
    statements.length === 1 &&
    statement?.sql === SCHEMA_VERSION_READ_SQL &&
    statement.args.length === 0
  )
}

function errorDescription(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}

/** SQLSTATE deadlock_detected: this transaction was aborted so that another could proceed. */
const DEADLOCK_DETECTED = '40P01'
/** How many times a batch runs before a deadlock is reported as an outage. */
const DEADLOCK_VICTIM_ATTEMPTS = 3

/** One definition of a deadlock victim, for the count and for the decision to run it again. */
function isDeadlockVictim(error: unknown): boolean {
  return error instanceof DatabaseError && error.code === DEADLOCK_DETECTED
}

function classifyError(error: unknown, label: string, schemaVersionRead: boolean): Error {
  if (
    error instanceof PostgresResultContractError ||
    error instanceof SchemaMismatchError ||
    error instanceof SchemaNotInitializedError ||
    error instanceof StoreUnavailableError
  ) {
    return error
  }

  if (error instanceof DatabaseError) {
    if (schemaVersionRead && error.code === '42P01') {
      return new SchemaNotInitializedError('schema metadata has not been initialized', {
        cause: error,
      })
    }
    if (error.code !== undefined && SCHEMA_MISMATCH_SQLSTATES.has(error.code)) {
      return new SchemaMismatchError(
        `batch(${label}) hit a schema this build does not expect (SQLSTATE ${error.code}): ${error.message}`,
        { cause: error },
      )
    }
    if (error.code !== undefined && isAccessRefusal(error.code)) {
      return new StoreAccessRefusedError(
        `batch(${label}) was refused access (SQLSTATE ${error.code}): ${error.message}`,
        { cause: error },
      )
    }
    if (error.code !== undefined && PERMANENT_SQLSTATE_CLASSES.has(error.code.slice(0, 2))) {
      return new PermanentStoreError(
        `batch(${label}) failed permanently (SQLSTATE ${error.code}): ${error.message}`,
        { cause: error },
      )
    }
  }

  const state =
    error instanceof DatabaseError && error.code !== undefined ? ` (SQLSTATE ${error.code})` : ''
  return new StoreUnavailableError(`batch(${label}) failed${state}: ${errorDescription(error)}`, {
    cause: error,
  })
}

/**
 * SqlExecutor over node-postgres. Every batch owns one checked-out client. A batch of
 * more than one statement owns one transaction, so its statements are atomic, ordered,
 * and observe earlier statements from the same batch: a read batch in a repeatable-read,
 * read-only snapshot, a write batch at PostgreSQL's read-committed default. One read
 * that the executor knows to be a read is sent alone, because one statement reads one
 * snapshot by itself (`sentAlone`).
 */
export class PgExecutor implements SqlExecutor {
  private closePromise: Promise<void> | null = null
  private deadlockVictims = 0

  private constructor(
    private readonly pool: PoolPort,
    private readonly ownsPool: boolean,
  ) {}

  /**
   * How many times PostgreSQL has chosen a batch of this executor as a deadlock victim,
   * counting a batch that was then run again and one that was reported. Running the victim
   * again hides a lock-order inversion from every caller, so a test holds this at zero.
   * The server's own count, `pg_stat_database.deadlocks`, is shared by everything connected
   * to the database and cannot say whose transaction it was.
   */
  get deadlocks(): number {
    return this.deadlockVictims
  }

  /**
   * Opens a pool of the executor's own. A URL, given alone or as the configuration's
   * `connectionString`, is read by this package's one reader (DESIGN.md §3.11), and the
   * driver is handed what was read and never the URL.
   */
  static open(config: string | PoolConfig = {}): PgExecutor {
    return new PgExecutor(createOwnedPostgresPool(config), true)
  }

  static fromPool(pool: Pool): PgExecutor {
    return new PgExecutor(pool, false)
  }

  async batch(
    label: string,
    statements: readonly SqlStatement[],
    control: SqlBatchControl = 'write',
  ): Promise<SqlResult[]> {
    const prepared = prepareStatements(label, statements)
    const mode = sqlBatchMode(control)
    const transactionLock = sqlTransactionLock(control)
    // Both refusals come before a connection is taken, and before an empty batch is answered.
    refuseMigrationWriteWithoutItsLock(label, mode, transactionLock)
    const acquireLock =
      transactionLock === undefined ? undefined : transactionLockAcquisition(transactionLock)
    if (prepared.length === 0) return []
    const schemaVersionRead = isSchemaVersionRead(label, statements, mode)
    const alone = sentAlone(statements, mode)

    let client: PoolClient
    try {
      client = await this.pool.connect()
    } catch (error) {
      throw classifyError(error, label, false)
    }

    // pg-pool removes its idle listener while a client is checked out. Own
    // errors for exactly that interval so a backend/socket loss rejects the
    // active query instead of also becoming an unhandled process-fatal event.
    // The recorded error discards the client even if rollback happens to work.
    let clientError: Error | undefined
    const onClientError = (error: Error): void => {
      clientError ??= error
    }
    client.on('error', onClientError)

    let releaseError: Error | undefined
    try {
      for (let attempt = 1; ; attempt += 1) {
        let transactionStarted = false
        let activeStatementIndex: number | null = null
        try {
          if (!alone) {
            await client.query(
              mode !== 'read' ? 'BEGIN' : schemaVersionRead ? BEGIN_VERSION_READ : BEGIN_READ,
            )
            transactionStarted = true
          }

          if (acquireLock !== undefined) await acquireLock(client)

          const results: SqlResult[] = []
          for (const [statementIndex, statement] of prepared.entries()) {
            // Each statement is a round trip here. One whose gating statement wrote no
            // row cannot match a row (`SqlStatement.skipUnlessWrote`), so it is not sent.
            const gate = statement.skipUnlessWrote
            if (gate !== undefined && results[gate]?.rowsAffected === 0) {
              results.push({ rows: [], rowsAffected: 0 })
              continue
            }
            activeStatementIndex = statementIndex
            // A read sent alone goes through the extended protocol, which takes one
            // statement and refuses a second whatever the text holds. The simple protocol,
            // which the driver uses for a statement with no bind, runs every statement of
            // its text, and a read core built can hold a store's fragment that core reads
            // for clocks and comments only.
            const result = alone
              ? await client.query<Record<string, unknown>>(
                  oneStatement(statement.sql, statement.args),
                )
              : await client.query<Record<string, unknown>>(statement.sql, statement.args)
            activeStatementIndex = null
            results.push(normalizeResult(result))
          }
          if (transactionStarted) await client.query('COMMIT')
          transactionStarted = false
          return results
        } catch (error) {
          const failedSchemaVersionRead = schemaVersionRead && activeStatementIndex === 0
          if (transactionStarted) {
            try {
              await client.query('ROLLBACK')
            } catch (rollbackError) {
              releaseError =
                rollbackError instanceof Error
                  ? rollbackError
                  : new Error('PostgreSQL rollback failed', { cause: rollbackError })
            }
          }
          // PostgreSQL ends a deadlock by aborting one transaction. That batch committed
          // nothing, so running it again is a first delivery, and the other transaction
          // has its locks by now. Reported as an outage, a finished run would be left for
          // the sweep to charge an infrastructure retry. A read batch is run again like a
          // write: it takes no row lock, and it still takes table locks, so it loses a
          // deadlock to anything that takes stronger ones, as a schema version does. The
          // batch is run again at once, because PostgreSQL chose the victim only after
          // `deadlock_timeout`, and a store source has no timer to wait on.
          if (isDeadlockVictim(error)) this.deadlockVictims += 1
          const runAgain =
            attempt < DEADLOCK_VICTIM_ATTEMPTS &&
            releaseError === undefined &&
            clientError === undefined &&
            isDeadlockVictim(error)
          if (!runAgain) throw classifyError(error, label, failedSchemaVersionRead)
        }
      }
    } finally {
      try {
        client.release(releaseError ?? clientError)
      } finally {
        // release() synchronously restores pg-pool's idle listener first.
        client.removeListener('error', onClientError)
      }
    }
  }

  close(): Promise<void> {
    if (!this.ownsPool) return Promise.resolve()
    this.closePromise ??= this.pool.end()
    return this.closePromise
  }
}

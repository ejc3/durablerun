import { type StoreUrlRefusal, readServerUrl, statedOverUrl, takenOrThrow } from '@durablerun/core'
import type { PoolConfig } from 'pg'

/**
 * A PostgreSQL URL as this package reads it (DESIGN.md §3.11). The driver is handed `config`
 * and never the URL's text, so its own reader of connection strings is not called.
 */
export interface PostgresUrl {
  /** `postgres:` or `postgresql:`, as the URL writes it, in lower case. */
  readonly scheme: string
  /** The host the driver is handed, with the port when the URL writes one. */
  readonly target: string
  readonly config: PoolConfig
}

/**
 * What each `sslmode` hands the driver. `require` and `verify-ca` verify the server's
 * certificate chain and its name, as `verify-full` does: the driver has no mode that
 * encrypts and verifies less except `no-verify`, which says so.
 */
const SSL_MODES: ReadonlyMap<string, NonNullable<PoolConfig['ssl']>> = new Map<
  string,
  NonNullable<PoolConfig['ssl']>
>([
  ['disable', false],
  ['require', true],
  ['verify-ca', true],
  ['verify-full', true],
  ['no-verify', { rejectUnauthorized: false }],
])

/**
 * Reads `postgres://[user[:password]@]host[:port][/database][?sslmode=...&options=...]`.
 * The host is required and is always handed to the driver with a port, 5432 when the URL
 * writes none, so no environment variable and no query member can name another server:
 * the driver's `PGHOST` and `PGPORT` do not apply. A user name, a password or a database
 * the URL leaves out or leaves empty is not handed, and the driver then takes its default,
 * which its `PGUSER`, `PGPASSWORD` and `PGDATABASE` variables set. So are `sslmode` and
 * `options`: left out, the driver decides as it does for a configuration that states
 * neither, and its `PGSSLMODE` and `PGOPTIONS` variables apply.
 */
export function readPostgresUrl(url: string): PostgresUrl | StoreUrlRefusal {
  const read = readServerUrl(url, ['postgres:', 'postgresql:'], ['sslmode', 'options'])
  if ('refused' in read) return read
  const sslmode = read.members.get('sslmode')
  const ssl = sslmode === undefined ? undefined : SSL_MODES.get(sslmode)
  if (sslmode !== undefined && ssl === undefined) {
    return { refused: `must write sslmode as one of ${[...SSL_MODES.keys()].join(', ')}` }
  }
  const database = read.path.slice(1)
  const options = read.members.get('options')
  return {
    scheme: read.scheme,
    target: read.target,
    config: {
      host: read.host,
      port: read.port ?? 5432,
      ...(read.user ? { user: read.user } : {}),
      ...(read.password ? { password: read.password } : {}),
      ...(database === '' ? {} : { database }),
      ...(ssl === undefined ? {} : { ssl }),
      ...(options === undefined ? {} : { options }),
    },
  }
}

/**
 * The configuration a pool is made with, holding no URL. A URL, given alone or as the
 * configuration's `connectionString`, is read here, and what the configuration states beside
 * it stands over what the URL says, except that a stated field never erases what the URL
 * says: a field stated as `undefined` states nothing, and one stated with a falsy value does
 * not replace a value the URL wrote. A `connectionString` that is `undefined` or `null` is no
 * URL. A URL this package refuses, an empty one included, throws a TypeError that quotes
 * nothing of the URL.
 */
export function postgresPoolConfig(config: string | PoolConfig): PoolConfig {
  const given = typeof config === 'string' ? { connectionString: config } : config
  const { connectionString, ...stated } = given
  // With no URL there is nothing to read, and the configuration is handed on as it was given.
  if (connectionString == null) return given
  const read = takenOrThrow(readPostgresUrl(connectionString))
  return statedOverUrl(read.config, stated)
}

import { type StoreUrlRefusal, readServerUrl, statedOverUrl, takenOrThrow } from '@durablerun/core'
import type { PoolOptions } from 'mysql2/promise'

/**
 * A MySQL URL as this package reads it (DESIGN.md §3.11). The driver is handed `options` and
 * never the URL's text, so its own reader of a URL is not called and no query member can set
 * an option of the pool.
 */
export interface MysqlUrl {
  /** `mysql:`. */
  readonly scheme: string
  /** The host the driver is handed, with the port when the URL writes one. */
  readonly target: string
  readonly options: PoolOptions
}

/**
 * What each `ssl-mode` hands the driver, by MySQL's own names and meanings: `REQUIRED`
 * encrypts and verifies nothing, `VERIFY_CA` verifies the certificate chain, and
 * `VERIFY_IDENTITY` verifies the chain and the server's name.
 */
const SSL_MODES: ReadonlyMap<string, PoolOptions['ssl'] | undefined> = new Map<
  string,
  PoolOptions['ssl'] | undefined
>([
  ['DISABLED', undefined],
  ['REQUIRED', { rejectUnauthorized: false }],
  ['VERIFY_CA', { rejectUnauthorized: true }],
  ['VERIFY_IDENTITY', { rejectUnauthorized: true, verifyIdentity: true }],
])

/**
 * Reads `mysql://[user[:password]@]host[:port][/database][?ssl-mode=...]`. The host is
 * required and is always handed to the driver with a port, 3306 when the URL writes none.
 * With no `ssl-mode` the connection is not encrypted, which is the driver's default.
 */
export function readMysqlUrl(url: string): MysqlUrl | StoreUrlRefusal {
  const read = readServerUrl(url, ['mysql:'], ['ssl-mode'])
  if ('refused' in read) return read
  const mode = read.members.get('ssl-mode')
  if (mode !== undefined && !SSL_MODES.has(mode)) {
    return { refused: `must write ssl-mode as one of ${[...SSL_MODES.keys()].join(', ')}` }
  }
  const ssl = mode === undefined ? undefined : SSL_MODES.get(mode)
  const database = read.path.slice(1)
  return {
    scheme: read.scheme,
    target: read.target,
    options: {
      host: read.host,
      port: read.port ?? 3306,
      ...(read.user ? { user: read.user } : {}),
      ...(read.password ? { password: read.password } : {}),
      ...(database === '' ? {} : { database }),
      ...(ssl === undefined ? {} : { ssl }),
    },
  }
}

/**
 * The options a pool is made with, holding no URL. A URL, given alone or as the options'
 * `uri`, is read here, and what the options state beside it stands over what the URL says,
 * except that a stated field never erases what the URL says: a field stated as `undefined`
 * states nothing, and one stated with a falsy value does not replace a value the URL wrote.
 * A `uri` that is `undefined` or `null` is no URL. A URL this package refuses, an empty one
 * included, throws a TypeError that quotes nothing of the URL.
 */
export function mysqlPoolOptions(config: string | PoolOptions): PoolOptions {
  const given = typeof config === 'string' ? { uri: config } : config
  const { uri, ...stated } = given
  // With no URL there is nothing to read, and the options are handed on as they were given.
  if (uri == null) return given
  const read = takenOrThrow(readMysqlUrl(uri))
  return statedOverUrl(read.options, stated)
}

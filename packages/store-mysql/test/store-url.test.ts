import type { Pool, PoolOptions } from 'mysql2/promise'
import { describe, expect, it } from 'vitest'
import { MysqlExecutor, createOwnedMysqlPool, readStoreUrl } from '../src/executor.js'
import { mysqlPoolOptions, readMysqlUrl } from '../src/store-url.js'

/** The options read from `url`, or its refusal. */
function optionsOf(url: string): PoolOptions | string {
  const read = readMysqlUrl(url)
  return 'refused' in read ? read.refused : read.options
}

/** What the driver holds for every connection of a pool made from `config`. */
async function connectionConfigOf(config: string | PoolOptions): Promise<Record<string, unknown>> {
  const pool = createOwnedMysqlPool(config)
  try {
    const inner = pool as unknown as {
      readonly pool: { readonly config: { readonly connectionConfig: Record<string, unknown> } }
    }
    return { ...inner.pool.config.connectionConfig }
  } finally {
    await (pool as Pool).end()
  }
}

describe('the MySQL reading of a store URL', () => {
  it('hands the driver the host and a port always, and the rest only when the URL writes it', () => {
    expect(
      optionsOf('mysql://root:s%40cret@db.example.io:3307/app'),
      'mutation-verdict:behavior:mysql-url-hands-the-host-it-names',
    ).toEqual({
      host: 'db.example.io',
      port: 3307,
      user: 'root',
      password: 's@cret',
      database: 'app',
    })
    expect(
      optionsOf('mysql://db.example.io'),
      'mutation-verdict:behavior:mysql-url-hands-a-port-always',
    ).toEqual({ host: 'db.example.io', port: 3306 })
    expect(readStoreUrl('MYSQL://root:secret@db.example.io:3307/app')).toMatchObject({
      scheme: 'mysql:',
      target: 'db.example.io:3307',
    })
  })

  it("reads ssl-mode by MySQL's own names, and encrypts nothing when the URL leaves it out", () => {
    const tls = (mode: string) => {
      const options = optionsOf(`mysql://db.example.io/app?ssl-mode=${mode}`)
      return typeof options === 'string' ? options : (options.ssl ?? 'none')
    }
    expect(
      {
        disabled: tls('DISABLED'),
        required: tls('REQUIRED'),
        verifyCa: tls('VERIFY_CA'),
        verifyIdentity: tls('VERIFY_IDENTITY'),
      },
      'mutation-verdict:behavior:mysql-url-reads-ssl-mode',
    ).toEqual({
      disabled: 'none',
      required: { rejectUnauthorized: false },
      verifyCa: { rejectUnauthorized: true },
      verifyIdentity: { rejectUnauthorized: true, verifyIdentity: true },
    })
    expect(optionsOf('mysql://db.example.io/app')).not.toHaveProperty('ssl')
    for (const mode of ['PREFERRED', 'required', '', 'true']) {
      expect(
        { mode, refused: tls(mode) },
        'mutation-verdict:behavior:mysql-url-refuses-an-ssl-mode-not-listed',
      ).toEqual({
        mode,
        refused: 'must write ssl-mode as one of DISABLED, REQUIRED, VERIFY_CA, VERIFY_IDENTITY',
      })
    }
  })

  it('hands the driver, for each ssl-mode, the TLS setting written here beside all the URL writes', () => {
    // What the driver is handed for each mode is written here by hand, and is not read from
    // the reader's table, so a value changed there fails here. DISABLED hands no TLS setting.
    const modes: readonly (readonly [string, PoolOptions['ssl'] | undefined])[] = [
      ['DISABLED', undefined],
      ['REQUIRED', { rejectUnauthorized: false }],
      ['VERIFY_CA', { rejectUnauthorized: true }],
      ['VERIFY_IDENTITY', { rejectUnauthorized: true, verifyIdentity: true }],
    ]
    const handed = (ssl: PoolOptions['ssl'] | undefined) => ({
      host: 'db.example.io',
      port: 3307,
      user: 'root',
      password: 's@cret',
      database: 'app',
      ...(ssl === undefined ? {} : { ssl }),
    })
    // Each of the user name, the password and the database is handed when the URL writes it
    // alone, and then every mode is read beside all three.
    expect(
      optionsOf('mysql://root@db.example.io'),
      'mutation-verdict:behavior:mysql-url-hands-the-user-it-writes',
    ).toEqual({ host: 'db.example.io', port: 3306, user: 'root' })
    expect(
      optionsOf('mysql://:s%40cret@db.example.io'),
      'mutation-verdict:behavior:mysql-url-hands-the-password-it-writes',
    ).toEqual({ host: 'db.example.io', port: 3306, password: 's@cret' })
    expect(
      optionsOf('mysql://db.example.io/app'),
      'mutation-verdict:behavior:mysql-url-hands-the-database-it-writes',
    ).toEqual({ host: 'db.example.io', port: 3306, database: 'app' })
    expect(
      Object.fromEntries(
        modes.map(([mode]) => [
          mode,
          optionsOf(`mysql://root:s%40cret@db.example.io:3307/app?ssl-mode=${mode}`),
        ]),
      ),
      'mutation-verdict:behavior:mysql-url-verify-identity-checks-the-name',
    ).toStrictEqual(Object.fromEntries(modes.map(([mode, ssl]) => [mode, handed(ssl)])))
  })

  it('refuses a query member outside ssl-mode, so none sets an option of the pool', () => {
    const MEMBER = 'holds a query member this store does not take; it takes ssl-mode'
    for (const url of [
      'mysql://db.example.io/app?multipleStatements=true',
      'mysql://db.example.io/app?host=other.example.io',
      'mysql://db.example.io/app?flags=FOUND_ROWS',
      'mysql://db.example.io/app?ssl=%7B%22rejectUnauthorized%22%3Afalse%7D',
      'mysql://db.example.io/app?hunter2',
    ]) {
      expect(
        { url, refused: optionsOf(url) },
        'mutation-verdict:behavior:mysql-url-takes-one-query-member',
      ).toEqual({ url, refused: MEMBER })
      // Given alone or as the options' uri, a URL that is refused makes no pool.
      for (const config of [url, { uri: url }]) {
        let thrown: unknown
        try {
          MysqlExecutor.open(config)
        } catch (error) {
          thrown = error
        }
        expect(thrown).toBeInstanceOf(TypeError)
        expect((thrown as TypeError).message).toBe(`the store URL ${MEMBER}`)
      }
    }
  })

  it('makes a pool from what was read and never from the URL, with the options the store fixes last', async () => {
    const url = 'mysql://root:secret@db.example.io:3307/app?ssl-mode=DISABLED'
    for (const config of [url, { uri: url, connectionLimit: 1 }]) {
      const held = await connectionConfigOf(config)
      expect(held).toMatchObject({
        host: 'db.example.io',
        port: 3307,
        user: 'root',
        password: 'secret',
        database: 'app',
        multipleStatements: false,
      })
    }
    expect(
      Object.hasOwn(mysqlPoolOptions({ uri: url, connectionLimit: 1 }), 'uri'),
      'mutation-verdict:behavior:mysql-pool-is-handed-no-url',
    ).toBe(false)
    // What the options state beside the URL stands over what the URL says, and the options
    // the store fixes stand over both.
    const stated = await connectionConfigOf({
      uri: url,
      database: 'other',
      multipleStatements: true,
    })
    expect(stated).toMatchObject({ database: 'other', multipleStatements: false })
    expect(mysqlPoolOptions({ host: 'db.example.io', connectionLimit: 2 })).toEqual({
      host: 'db.example.io',
      connectionLimit: 2,
    })
  })

  it('refuses a URL with a line end, a tab or a space in it, and names no database with one after it', () => {
    const SPACE =
      'holds a space, a line end or another control character, and nothing is trimmed; a space in a value is written %20'
    for (const url of [
      'mysql://root:secret@db.example.io/app\n',
      'mysql://root:secret@db.example.io/app\t',
      'mysql://root:secret@db.example.io/app ',
      'mysql://root:secret@db.example.io:3306\n',
      'mysql://root:secret@db.example.io/app?ssl-mode=REQUIRED\n',
    ]) {
      expect({ url, refused: optionsOf(url) }).toEqual({ url, refused: SPACE })
    }
    expect(optionsOf('mysql://db.example.io/my%20app')).toEqual({
      host: 'db.example.io',
      port: 3306,
      database: 'my app',
    })
  })

  it('keeps the host and the password the URL writes when the options state them as undefined', () => {
    // A field stated as undefined states nothing, so it does not erase what the URL says.
    const uri = 'mysql://root:secret@db.example.io:3307/app?ssl-mode=VERIFY_CA'
    const stated = { uri, host: undefined, password: undefined, ssl: undefined }
    expect(mysqlPoolOptions(stated as unknown as PoolOptions)).toEqual({
      host: 'db.example.io',
      port: 3307,
      user: 'root',
      password: 'secret',
      database: 'app',
      ssl: { rejectUnauthorized: true },
    })
  })

  it('takes a field stated with a value over what the URL says, and refuses an empty uri beside fields', () => {
    const uri = 'mysql://root:secret@db.example.io:3307/app'
    expect(mysqlPoolOptions({ uri, host: 'other.example.io' })).toMatchObject({
      host: 'other.example.io',
      port: 3307,
    })
    // An empty URL is a URL that names no server: the fields beside it do not stand in for it.
    expect(() => mysqlPoolOptions({ uri: '', host: 'db.example.io' })).toThrow(
      new TypeError('the store URL must start with mysql:// and then name a host'),
    )
  })

  it('keeps the host, the port, the credentials and the TLS setting the URL writes when each is stated with a falsy value', () => {
    const uri = 'mysql://root:secret@db.example.io:3307/app?ssl-mode=VERIFY_CA'
    const read = {
      host: 'db.example.io',
      port: 3307,
      user: 'root',
      password: 'secret',
      database: 'app',
      ssl: { rejectUnauthorized: true },
    }
    expect(mysqlPoolOptions(uri)).toEqual(read)
    const stated: readonly Record<string, unknown>[] = [
      { host: '' },
      { host: null },
      { port: 0 },
      { user: '' },
      { password: '' },
      { database: '' },
      { ssl: false },
      { ssl: null },
    ]
    expect(
      stated.map((fields) => ({ fields, handed: mysqlPoolOptions({ uri, ...fields }) })),
    ).toEqual(stated.map((fields) => ({ fields, handed: read })))
  })

  it('hands on ssl stated as false beside a URL that writes no TLS mode, and a falsy value of a field no URL gives', () => {
    const bare = 'mysql://root:secret@db.example.io:3307/app'
    const stated = { uri: bare, ssl: false, connectionLimit: 0, enableKeepAlive: false }
    expect(mysqlPoolOptions(stated as unknown as PoolOptions)).toEqual({
      host: 'db.example.io',
      port: 3307,
      user: 'root',
      password: 'secret',
      database: 'app',
      ssl: false,
      connectionLimit: 0,
      enableKeepAlive: false,
    })
  })

  it('hands the driver a stated ssl object whole, with nothing of the TLS setting the URL writes', () => {
    const uri = 'mysql://root:secret@db.example.io/app?ssl-mode=VERIFY_IDENTITY'
    expect(mysqlPoolOptions(uri).ssl).toStrictEqual({
      rejectUnauthorized: true,
      verifyIdentity: true,
    })
    // A stated ssl replaces the URL's TLS setting and is not merged with it. The driver checks
    // the chain for the object below and not the server's name, though the URL asks for both.
    expect(mysqlPoolOptions({ uri, ssl: { ca: 'PEM' } }).ssl).toStrictEqual({ ca: 'PEM' })
  })

  it('takes a null uri as no URL, and refuses any other value that is not a string', () => {
    const beside = { uri: null, host: 'db.example.io' } as unknown as PoolOptions
    expect(mysqlPoolOptions(beside)).toBe(beside)
    expect(() => mysqlPoolOptions({ uri: 0 as never, host: 'db.example.io' })).toThrow(
      new TypeError('the store URL must be given as a string'),
    )
  })
})

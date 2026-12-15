import type { Pool, PoolConfig } from 'pg'
import { describe, expect, it } from 'vitest'
import { PgExecutor, readStoreUrl } from '../src/executor.js'
import { postgresPoolConfig, readPostgresUrl } from '../src/store-url.js'

/** The configuration read from `url`, or its refusal. */
function configOf(url: string): PoolConfig | string {
  const read = readPostgresUrl(url)
  return 'refused' in read ? read.refused : read.config
}

/** The options the pool of an executor was made with. */
async function poolOptionsOf(config: string | PoolConfig): Promise<Record<string, unknown>> {
  const db = PgExecutor.open(config)
  try {
    // The driver keeps the password out of the options' listed keys, so it is read by name.
    const { options } = (db as unknown as { readonly pool: Pool }).pool
    return { ...options, password: options.password }
  } finally {
    await db.close()
  }
}

describe('the PostgreSQL reading of a store URL', () => {
  it('hands the driver the host and a port always, and the rest only when the URL writes it', () => {
    expect(
      configOf('postgresql://me:s%40cret@db.example.io:5433/app'),
      'mutation-verdict:behavior:postgres-url-hands-the-host-it-names',
    ).toEqual({
      host: 'db.example.io',
      port: 5433,
      user: 'me',
      password: 's@cret',
      database: 'app',
    })
    // With no port the driver is handed 5432, so no variable of the environment names one.
    expect(
      configOf('postgres://db.example.io'),
      'mutation-verdict:behavior:postgres-url-hands-a-port-always',
    ).toEqual({ host: 'db.example.io', port: 5432 })
    expect(configOf('postgres://:@db.example.io/')).toEqual({ host: 'db.example.io', port: 5432 })
    expect(configOf('postgres://db.example.io/app?options=-c+search_path%3Dmine')).toEqual({
      host: 'db.example.io',
      port: 5432,
      database: 'app',
      options: '-c search_path=mine',
    })
  })

  it('names the scheme and the target from the same reading the driver is handed', () => {
    const read = readStoreUrl('PostgreSQL://me:secret@db.example.io:5433/app')
    expect(read).toMatchObject({ scheme: 'postgresql:', target: 'db.example.io:5433' })
    expect(read).not.toHaveProperty('file')
  })

  it('reads sslmode into the TLS setting the driver is handed, and leaves it out when the URL does', () => {
    const tls = (mode: string) => {
      const config = configOf(`postgres://db.example.io/app?sslmode=${mode}`)
      return typeof config === 'string' ? config : config.ssl
    }
    expect(
      {
        disable: tls('disable'),
        require: tls('require'),
        verifyCa: tls('verify-ca'),
        verifyFull: tls('verify-full'),
        noVerify: tls('no-verify'),
      },
      'mutation-verdict:behavior:postgres-url-reads-sslmode',
    ).toEqual({
      disable: false,
      require: true,
      verifyCa: true,
      verifyFull: true,
      noVerify: { rejectUnauthorized: false },
    })
    expect(configOf('postgres://db.example.io/app')).not.toHaveProperty('ssl')
    for (const mode of ['prefer', 'allow', 'REQUIRE', '', 'true']) {
      expect(
        { mode, refused: tls(mode) },
        'mutation-verdict:behavior:postgres-url-refuses-an-sslmode-not-listed',
      ).toEqual({
        mode,
        refused: 'must write sslmode as one of disable, require, verify-ca, verify-full, no-verify',
      })
    }
  })

  it('hands the driver, for each sslmode, the TLS setting written here beside all the URL writes', () => {
    // What the driver is handed for each mode is written here by hand, and is not read from
    // the reader's table, so a value changed there fails here.
    const modes: readonly (readonly [string, PoolConfig['ssl']])[] = [
      ['disable', false],
      ['require', true],
      ['verify-ca', true],
      ['verify-full', true],
      ['no-verify', { rejectUnauthorized: false }],
    ]
    const handed = (ssl: PoolConfig['ssl']) => ({
      host: 'db.example.io',
      port: 5433,
      user: 'me',
      password: 's@cret',
      database: 'app',
      ssl,
    })
    // Each of the user name, the password and the database is handed when the URL writes it
    // alone, and then every mode is read beside all three.
    expect(
      configOf('postgres://me@db.example.io'),
      'mutation-verdict:behavior:postgres-url-hands-the-user-it-writes',
    ).toEqual({ host: 'db.example.io', port: 5432, user: 'me' })
    expect(
      configOf('postgres://:s%40cret@db.example.io'),
      'mutation-verdict:behavior:postgres-url-hands-the-password-it-writes',
    ).toEqual({ host: 'db.example.io', port: 5432, password: 's@cret' })
    expect(
      configOf('postgres://db.example.io/app'),
      'mutation-verdict:behavior:postgres-url-hands-the-database-it-writes',
    ).toEqual({ host: 'db.example.io', port: 5432, database: 'app' })
    expect(
      Object.fromEntries(
        modes.map(([mode]) => [
          mode,
          configOf(`postgres://me:s%40cret@db.example.io:5433/app?sslmode=${mode}`),
        ]),
      ),
      'mutation-verdict:behavior:postgres-url-require-verifies-the-server',
    ).toEqual(Object.fromEntries(modes.map(([mode, ssl]) => [mode, handed(ssl)])))
  })

  it('refuses a query member outside sslmode and options, so none can name another server', () => {
    const MEMBER = 'holds a query member this store does not take; it takes sslmode, options'
    for (const url of [
      'postgres://decoy.example.io/app?host=other.example.io',
      'postgres://decoy.example.io/app?port=5999',
      'postgres://decoy.example.io/app?hostaddr=10.0.0.1',
      'postgres://decoy.example.io/app?user=other',
      'postgres://decoy.example.io/app?password=other',
      'postgres://decoy.example.io/app?sslrootcert=/etc/passwd',
      'postgres://decoy.example.io/app?application_name=x',
    ]) {
      expect(
        { url, refused: configOf(url) },
        'mutation-verdict:behavior:postgres-url-takes-two-query-members',
      ).toEqual({ url, refused: MEMBER })
    }
    // A URL with no // after its scheme, and one with no host, are not read at all.
    expect(configOf('postgres:me:secret%40db.example.io/app')).toBe(
      'must write // after its scheme and then name a host',
    )
    expect(configOf('mysql://db.example.io/app')).toBe(
      'must start with postgres:// or postgresql:// and then name a host',
    )
    expect(configOf('postgres:///app')).toContain('must name a host after its //')
  })

  it('makes a pool from what was read and never from the URL, given alone or inside a configuration', async () => {
    const url = 'postgres://me:secret@db.example.io:5433/app?sslmode=disable'
    const alone = await poolOptionsOf(url)
    expect(alone).toMatchObject({
      host: 'db.example.io',
      port: 5433,
      user: 'me',
      password: 'secret',
      database: 'app',
      ssl: false,
    })
    expect(
      Object.hasOwn(alone, 'connectionString'),
      'mutation-verdict:behavior:postgres-pool-is-handed-no-url',
    ).toBe(false)
    // What a configuration states beside the URL stands over what the URL says.
    const inside = await poolOptionsOf({ connectionString: url, database: 'other', max: 1 })
    expect(inside).toMatchObject({ host: 'db.example.io', database: 'other', max: 1 })
    expect(
      Object.hasOwn(inside, 'connectionString'),
      'mutation-verdict:behavior:postgres-pool-is-handed-no-url',
    ).toBe(false)
    // A configuration with no URL is handed as it is.
    expect(postgresPoolConfig({ host: 'db.example.io', max: 2 })).toEqual({
      host: 'db.example.io',
      max: 2,
    })
  })

  it('throws a TypeError that holds nothing of a URL it refuses', () => {
    for (const config of [
      'postgres://me:hunter2@db.example.io/app?hostess=hunter2',
      { connectionString: 'postgres://me:hunter2@db.example.io/app?hostess=hunter2' },
    ]) {
      let thrown: unknown
      try {
        PgExecutor.open(config)
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(TypeError)
      expect((thrown as TypeError).message).toBe(
        'the store URL holds a query member this store does not take; it takes sslmode, options',
      )
    }
  })

  it('refuses a URL with a line end, a tab or a space in it, and names no database with one after it', () => {
    const SPACE =
      'holds a space, a line end or another control character, and nothing is trimmed; a space in a value is written %20'
    for (const url of [
      'postgres://me:secret@db.example.io/app\n',
      'postgres://me:secret@db.example.io/app\t',
      'postgres://me:secret@db.example.io/app ',
      'postgres://me:secret@db.example.io:5432\n',
      'postgres://me:secret@db.example.io/app?sslmode=require\n',
    ]) {
      expect({ url, refused: configOf(url) }).toEqual({ url, refused: SPACE })
    }
    expect(configOf('postgres://db.example.io/my%20app')).toEqual({
      host: 'db.example.io',
      port: 5432,
      database: 'my app',
    })
  })

  // A field stated as undefined states nothing. A caller that builds its configuration from
  // values it may not hold writes one, and it must not erase what the URL says.
  const WRITTEN = 'postgres://me:secret@db.example.io:5433/app?sslmode=require'

  it('keeps the TLS setting the URL writes when the configuration states ssl as undefined', () => {
    expect(postgresPoolConfig({ connectionString: WRITTEN, ssl: undefined })).toEqual({
      host: 'db.example.io',
      port: 5433,
      user: 'me',
      password: 'secret',
      database: 'app',
      ssl: true,
    })
  })

  it('keeps the host the URL names when the configuration states host as undefined', () => {
    const config = postgresPoolConfig({
      connectionString: WRITTEN,
      host: undefined,
      password: undefined,
    })
    expect({ host: config.host, password: config.password }).toEqual({
      host: 'db.example.io',
      password: 'secret',
    })
  })

  it('takes a field stated with a value over what the URL says, and refuses an empty connectionString beside fields', () => {
    expect(
      postgresPoolConfig({
        connectionString: WRITTEN,
        host: 'other.example.io',
        ssl: { rejectUnauthorized: false },
      }),
    ).toMatchObject({ host: 'other.example.io', port: 5433, ssl: { rejectUnauthorized: false } })
    // An empty URL is a URL that names no server: the fields beside it do not stand in for it.
    expect(() => postgresPoolConfig({ connectionString: '', host: 'db.example.io' })).toThrow(
      new TypeError(
        'the store URL must start with postgres:// or postgresql:// and then name a host',
      ),
    )
  })

  it('keeps the host, the port, the credentials, the TLS setting and the options the URL writes when each is stated with a falsy value', () => {
    const url =
      'postgres://me:secret@db.example.io:5433/app?sslmode=verify-full&options=-c%20search_path%3Dapp'
    const read = {
      host: 'db.example.io',
      port: 5433,
      user: 'me',
      password: 'secret',
      database: 'app',
      ssl: true,
      options: '-c search_path=app',
    }
    expect(postgresPoolConfig(url)).toEqual(read)
    const stated: readonly Record<string, unknown>[] = [
      { host: '' },
      { host: null },
      { port: 0 },
      { user: '' },
      { password: '' },
      { database: '' },
      { ssl: false },
      { ssl: null },
      { options: '' },
    ]
    expect(
      stated.map((fields) => ({
        fields,
        handed: postgresPoolConfig({ connectionString: url, ...fields }),
      })),
    ).toEqual(stated.map((fields) => ({ fields, handed: read })))
  })

  it('hands on ssl stated as false beside a URL that writes no TLS mode, and a falsy value of a field no URL gives', () => {
    const bare = 'postgres://me:secret@db.example.io:5433/app'
    expect(
      postgresPoolConfig({ connectionString: bare, ssl: false, max: 0, keepAlive: false }),
    ).toEqual({
      host: 'db.example.io',
      port: 5433,
      user: 'me',
      password: 'secret',
      database: 'app',
      ssl: false,
      max: 0,
      keepAlive: false,
    })
  })

  it('hands the driver a stated ssl object whole, with nothing of the TLS setting the URL writes', () => {
    // A stated ssl replaces the URL's TLS setting and is not merged with it. The driver checks
    // the chain and the name for the object below, whichever sslmode the URL writes.
    for (const mode of ['no-verify', 'verify-full']) {
      const url = `postgres://me:secret@db.example.io/app?sslmode=${mode}`
      expect({
        mode,
        ssl: postgresPoolConfig({ connectionString: url, ssl: { ca: 'PEM' } }).ssl,
      }).toStrictEqual({ mode, ssl: { ca: 'PEM' } })
    }
  })

  it('hands on a configuration with no URL as it was given, and takes a null connectionString as no URL', () => {
    // The same object: a field of it that is not enumerable, as the password of a pool's own
    // options is not, reaches the driver.
    const given: PoolConfig = { host: 'db.example.io', max: 2 }
    Object.defineProperty(given, 'password', { value: 'secret', enumerable: false })
    expect(postgresPoolConfig(given)).toBe(given)
    const beside = { connectionString: null, host: 'db.example.io' } as unknown as PoolConfig
    expect(postgresPoolConfig(beside)).toBe(beside)
    // Any other value that is not a string is refused, and nothing of it is printed.
    const url = new URL('postgres://me:secret@db.example.io/app')
    expect(() => postgresPoolConfig({ connectionString: url as never })).toThrow(
      new TypeError('the store URL must be given as a string'),
    )
  })
})

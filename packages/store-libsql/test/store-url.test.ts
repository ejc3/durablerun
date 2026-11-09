import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createClient } from '@libsql/client'
import { describe, expect, it } from 'vitest'
import { LibsqlExecutor, readStoreUrl } from '../src/executor.js'
import { readLibsqlUrl } from '../src/store-url.js'

/** The reading of `url`, or its refusal's sentence. */
function readOf(url: string, token?: string) {
  const read = readLibsqlUrl(url, token)
  return 'refused' in read ? read.refused : read
}

describe('the libSQL reading of a store URL', () => {
  it('reads a file URL into one path, which names the file and is what the client is handed', () => {
    for (const [url, path] of [
      ['file:/data/app.sqlite', '/data/app.sqlite'],
      ['file:///data/app.sqlite', '/data/app.sqlite'],
      ['FILE:/data/a%20b%23c%3Fd.sqlite', '/data/a b#c?d.sqlite'],
      ['file:data/app.sqlite', 'data/app.sqlite'],
      ['file:./app.sqlite', './app.sqlite'],
      // A file's path may hold a space as it is written: the rule for a server's URL is not its.
      ['file:/data/my app.sqlite', '/data/my app.sqlite'],
    ] as const) {
      const file = resolve(path)
      expect(
        { url, read: readOf(url) },
        'mutation-verdict:behavior:libsql-file-url-hands-the-path-it-names',
      ).toEqual({
        url,
        read: { scheme: 'file:', target: path, file, url: pathToFileURL(file).href },
      })
    }
    // file: with no path is the database SQLite keeps private to one connection: no file.
    expect(readOf('file:')).toEqual({ scheme: 'file:', target: '', url: 'file:' })
  })

  it('refuses a file URL the client would read another way', () => {
    // Each row is one refusal: the mutation of the reader its URLs fail under, the sentence,
    // and the URLs.
    const cases: readonly (readonly [marker: string, says: string, urls: readonly string[]])[] = [
      // The client opens no file under a host, and under localhost it opens the path after it.
      [
        'mutation-verdict:behavior:libsql-file-url-refuses-a-host',
        'names a host before the path of its file',
        ['file://data/db.sqlite', 'file://localhost/data/db.sqlite'],
      ],
      [
        'mutation-verdict:behavior:libsql-file-url-refuses-a-query',
        'takes no query when it names a file',
        ['file:/data/db.sqlite?mode=ro', 'file:/data/db.sqlite?cache=shared'],
      ],
      [
        'mutation-verdict:behavior:libsql-file-url-refuses-a-fragment',
        'must hold no #',
        ['file:/data/db.sqlite#x', 'file:/data/db.sqlite?mode=ro#x'],
      ],
      [
        'mutation-verdict:behavior:libsql-file-url-refuses-a-bad-escape',
        'does not percent-decode',
        ['file:/data/%zz.sqlite'],
      ],
      // The client reads :memory: anywhere in a path as a database in memory.
      [
        'mutation-verdict:behavior:libsql-file-url-refuses-memory-in-a-path',
        'holds :memory: inside',
        ['file:/data/:memory:', 'file:x:memory:y'],
      ],
      [
        'mutation-verdict:behavior:libsql-memory-url-takes-cache-only',
        'takes one query member',
        ['file::memory:?mode=ro', 'file::memory:?cache=other'],
      ],
    ]
    for (const [marker, says, urls] of cases) {
      for (const url of urls) {
        const read = readOf(url)
        expect({ url, says: typeof read === 'string' && read.includes(says) }, marker).toEqual({
          url,
          says: true,
        })
      }
    }
  })

  it('reads a database in memory by its three spellings, with no file', () => {
    expect(readOf(':memory:')).toEqual({ scheme: ':memory:', target: ':memory:', url: ':memory:' })
    expect(readOf('file::memory:')).toEqual({
      scheme: 'file:',
      target: ':memory:',
      url: 'file::memory:',
    })
    expect(readOf('file::memory:?cache=shared')).toEqual({
      scheme: 'file:',
      target: ':memory:',
      url: 'file::memory:?cache=shared',
    })
  })

  it("hands the client a server's URL with no token in it, and the token as a value beside it", () => {
    expect(
      readOf('libsql://db.example.io/path?authToken=tok-en%2B1'),
      'mutation-verdict:behavior:libsql-server-url-holds-no-token',
    ).toEqual({
      scheme: 'libsql:',
      target: 'db.example.io',
      url: 'libsql://db.example.io/path',
      authToken: 'tok-en+1',
    })
    expect(readOf('HTTPS://db.example.io:8443', 'beside')).toEqual({
      scheme: 'https:',
      target: 'db.example.io:8443',
      url: 'https://db.example.io:8443',
      authToken: 'beside',
    })
    expect(readOf('libsql://localhost:8080?tls=0')).toEqual({
      scheme: 'libsql:',
      target: 'localhost:8080',
      url: 'libsql://localhost:8080?tls=0',
    })
    expect(readOf('libsql://db.example.io?tls=1')).toMatchObject({ url: 'libsql://db.example.io' })
    for (const scheme of ['http', 'wss', 'ws']) {
      expect(readOf(`${scheme}://db.example.io`)).toMatchObject({ scheme: `${scheme}:` })
    }
    // An empty token beside the URL is no token.
    expect(readOf('libsql://db.example.io', '')).not.toHaveProperty('authToken')
  })

  it("refuses a server's URL that holds what a libSQL server does not take", () => {
    // Each row is one refusal: the mutation of the reader its URLs fail under, the sentence,
    // and the URLs.
    const cases: readonly (readonly [marker: string, says: string, urls: readonly string[]])[] = [
      [
        'mutation-verdict:behavior:libsql-server-url-refuses-a-password',
        'holds a user name or a password',
        [
          'libsql://me:hunter2@db.example.io',
          'libsql://hunter2@db.example.io',
          'libsql://@db.example.io',
        ],
      ],
      [
        'mutation-verdict:behavior:libsql-server-url-reads-tls',
        'may write the query member tls as 0 or 1, and only on a libsql: URL',
        ['https://db.example.io?tls=0', 'libsql://db.example.io:8080?tls=2'],
      ],
      [
        'mutation-verdict:behavior:libsql-server-url-needs-a-port-without-tls',
        'must write a port when its query turns TLS off',
        ['libsql://db.example.io?tls=0'],
      ],
      [
        'mutation-verdict:behavior:libsql-server-url-takes-two-query-members',
        'holds a query member this store does not take; it takes tls, authToken',
        ['libsql://db.example.io?hunter2=1', 'libsql://db.example.io?authtoken=x'],
      ],
      [
        'mutation-verdict:behavior:libsql-url-refuses-another-scheme',
        'must be :memory:',
        ['postgres://db.example.io/app', ''],
      ],
    ]
    for (const [marker, says, urls] of cases) {
      for (const url of urls) {
        const read = readOf(url)
        expect({ url, says: typeof read === 'string' && read.includes(says) }, marker).toEqual({
          url,
          says: true,
        })
      }
    }
    // A server's URL with a line end or a space in it is refused by the reader every store
    // shares, before anything else is read.
    for (const url of ['libsql://db.example.io\n', 'https://db.example.io/a b']) {
      expect(readOf(url)).toContain('holds a space, a line end or another control character')
    }
    // A server's URL with no // after its scheme is refused by the reader every store shares.
    // It is told its // is missing, and is not offered the schemes of other servers.
    expect(readOf('libsql:db.example.io')).toBe(
      'must write // after its scheme and then name a host',
    )
    // A token in the query and one beside the URL: two answers to one question.
    expect(
      readOf('libsql://db.example.io?authToken=one', 'two'),
      'mutation-verdict:behavior:libsql-url-takes-a-token-once',
    ).toBe('holds a token in its query, and a token is given beside it; give the token once')
  })

  it('opens the file its reading names, and throws a TypeError that holds nothing of a URL it refuses', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'durablerun-store-url-'))
    try {
      const read = readStoreUrl(`file:${dir}/a%20b.sqlite`)
      if ('refused' in read) throw new Error(read.refused)
      expect(read).toMatchObject({
        scheme: 'file:',
        target: `${dir}/a b.sqlite`,
        file: `${dir}/a b.sqlite`,
      })
      // Reading opens nothing: the file is made by the open.
      expect(readdirSync(dir)).toEqual([])
      const db = read.open()
      try {
        await db.batch('setup', [{ sql: 'CREATE TABLE t (x)', args: [] }])
      } finally {
        await db.close()
      }
      expect(readdirSync(dir).filter((name) => name.endsWith('.sqlite'))).toEqual(['a b.sqlite'])
      let thrown: unknown
      try {
        LibsqlExecutor.open(`file://hunter2/${dir}/db.sqlite`)
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(TypeError)
      expect((thrown as TypeError).message).toBe(
        'the store URL names a host before the path of its file, and a file: URL takes none; an absolute path is written file:/path or file:///path',
      )
      expect(readdirSync(dir).filter((name) => name.endsWith('.sqlite'))).toEqual(['a b.sqlite'])
      // The constructor is handed a client its caller made and the URL it was made with. A
      // file-backed one fixes its file from that URL, so a URL the reader refuses is refused
      // there too, and is not taken as an executor with no file, which never reconnects.
      const client = createClient({ url: ':memory:' })
      try {
        const refusedUrl = `file://localhost${dir}/db.sqlite`
        expect(() => new LibsqlExecutor(client, true, refusedUrl)).toThrow(
          new TypeError(
            'the store URL names a host before the path of its file, and a file: URL takes none; an absolute path is written file:/path or file:///path',
          ),
        )
        // An executor that is not file-backed fixes no file, and reads no URL for one.
        expect(() => new LibsqlExecutor(client, false, refusedUrl)).not.toThrow()
      } finally {
        client.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

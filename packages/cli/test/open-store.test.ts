import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { testIdSource } from '@durablerun/core/testing'
import { LibsqlExecutor, LibsqlStoreAdmin } from '@durablerun/store-libsql'
import { describe, expect, it } from 'vitest'
import { STORE_SCHEMES, StoreUrlError, openStore, readStore } from '../src/open-store.js'
import { runCli } from './support.js'

/** A database initialized through the store itself, at a URL the libSQL client decodes. */
async function initialized(url: string): Promise<void> {
  const db = LibsqlExecutor.open(url)
  try {
    await new LibsqlStoreAdmin(db).migrate()
  } finally {
    db.close()
  }
}

/** The database files in a directory, without SQLite's journal files. */
function databaseFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.sqlite'))
    .sort()
}

/** What readStore answers for `url`: a StoreUrlError's message, or 'accepted'. */
function refusalOf(url: string): Promise<string> {
  return readStore(url, undefined).then(
    () => 'accepted',
    (error: unknown) => (error instanceof StoreUrlError ? error.message : String(error)),
  )
}

/** The target a write names for `url`. */
const targetOf = async (url: string): Promise<string> => (await readStore(url, undefined)).target

describe('the store opener', () => {
  it('keeps a record of the batches it sends only when it is asked to, and hands out the record it holds', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'durablerun-cli-opener-record-'))
    try {
      const url = `file:${join(dir, 'db.sqlite')}`
      const reading = await readStore(url, undefined)
      const keeping = await openStore(reading, testIdSource('o'), {
        mayCreate: true,
        keepsWhatIsSent: true,
      })
      try {
        await keeping.admin.schemaVersion().catch(() => undefined)
        const record = keeping.sent()
        expect(
          record.length,
          'mutation-verdict:behavior:cli-opener-keeps-a-record-only-when-asked',
        ).toBeGreaterThan(0)
        // The label of each batch and whether it was answered, and nothing a command holds.
        expect(record.map((batch) => Object.keys(batch).sort())).toEqual(
          record.map(() => ['answered', 'label']),
        )
        // The record is handed out as it is held: no copy for each call, and a later batch
        // is in what an earlier call handed out.
        await keeping.admin.schemaVersion().catch(() => undefined)
        expect(keeping.sent()).toBe(record)
        expect(record.length).toBeGreaterThan(1)
      } finally {
        await keeping.close()
      }
      // Asked for no record, or told nothing, the store holds nothing for a batch.
      for (const options of [{}, { keepsWhatIsSent: false }]) {
        const store = await openStore(reading, testIdSource('o'), options)
        try {
          await store.admin.schemaVersion()
          await store.admin.schemaVersion()
          expect(
            store.sent(),
            'mutation-verdict:behavior:cli-opener-keeps-a-record-only-when-asked',
          ).toEqual([])
          expect(Object.isFrozen(store.sent())).toBe(true)
        } finally {
          await store.close()
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('returns ports narrowed to the calls a command may make, and no executor', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'durablerun-cli-opener-'))
    try {
      const store = await openStore(
        await readStore(`file:${join(dir, 'db.sqlite')}`, undefined),
        testIdSource('o'),
        { mayCreate: true },
      )
      try {
        expect(Object.keys(store).sort()).toEqual([
          'admin',
          'close',
          'notes',
          'operator',
          'retention',
          'scheduler',
          'scheme',
          'sent',
          'window',
        ])
        // A store that was not asked to keep a record of what it sends keeps none.
        await store.admin.schemaVersion().catch(() => undefined)
        expect(store.sent()).toEqual([])
        expect(Object.isFrozen(store.sent())).toBe(true)
        expect(Object.keys(store.admin).sort()).toEqual(['migrate', 'nowEpochMs', 'schemaVersion'])
        // Two reads, the five calls the drive verbs are, and the read of the next wake.
        expect(Object.keys(store.scheduler).sort()).toEqual([
          'cancelTask',
          'emitEvent',
          'getCheckpoints',
          'getTaskResult',
          'nextWakeAtEpochMs',
          'retryTask',
          'spawn',
          'sweep',
        ])
        expect(Object.keys(store.operator).sort()).toEqual([
          'agedTasks',
          'eventPayload',
          'eventState',
          'eventWaiters',
          'queueStatus',
          'stuckRuns',
          'tableRows',
          'taskAdmission',
          'taskFacts',
          'taskIdByKey',
        ])
        // The retention port whole: the listing, the purge of one unit, and the read of the barrier.
        expect(Object.keys(store.retention).sort()).toEqual([
          'purgeAdmission',
          'purgeCandidates',
          'purgeUnit',
        ])
        // @ts-expect-error a worker's write under a claim cannot be made through the CLI's scheduler
        expect(store.scheduler.complete).toBeUndefined()
        // @ts-expect-error the fake clock's setter cannot be written through the CLI's admin
        expect(store.admin.setFakeNowEpochMs).toBeUndefined()
        // @ts-expect-error a claim cannot be written through the CLI's scheduler
        expect(store.scheduler.claim).toBeUndefined()
        expect(store.window).toEqual({ oldest: 5, newest: expect.any(Number) })
      } finally {
        await store.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('picks a store by scheme and names what --target must equal', async () => {
    expect(STORE_SCHEMES).toEqual([
      ':memory:',
      'file:',
      'libsql:',
      'https:',
      'wss:',
      'postgres:',
      'postgresql:',
      'mysql:',
    ])
    expect(await targetOf('file:/var/data/db.sqlite')).toBe('/var/data/db.sqlite')
    expect(await targetOf('file:///var/data/db.sqlite')).toBe('/var/data/db.sqlite')
    expect(await targetOf('file:local.db')).toBe('local.db')
    expect(await targetOf(':memory:')).toBe(':memory:')
    expect(await targetOf('libsql://db-name.example.io')).toBe('db-name.example.io')
    expect(await targetOf('postgresql://user:secret@db.example.io:5433/app')).toBe(
      'db.example.io:5433',
    )
    expect(await targetOf('mysql://root:secret@127.0.0.1:3306/app')).toBe('127.0.0.1:3306')
    expect(await targetOf('file:/var/data/a%20b.sqlite')).toBe('/var/data/a b.sqlite')
    // A database in memory names no file, however it is written, so a read is not refused
    // for a file that is not there.
    for (const url of [':memory:', 'file::memory:', 'file::memory:?cache=shared']) {
      const { target, file } = await readStore(url, undefined)
      expect({ url, target, file }).toEqual({ url, target: ':memory:', file: undefined })
    }
    for (const [url, says] of [
      ['sqlite:data/x.db', 'names no store; it must start with one of'],
      ['/var/data/db.sqlite', 'names no store; it must start with one of'],
      ['file:/var/data/a%zz.sqlite', 'holds a path that does not percent-decode'],
      ['file:/var/data/db.sqlite?mode=rw', 'takes no query when it names a file'],
      // A host before the path names a file the client would not open: the client drops it.
      ['file://data/db.sqlite', 'names a host before the path of its file'],
      ['file://localhost/var/data/db.sqlite', 'names a host before the path of its file'],
      ['file:/var/data/:memory:', 'holds :memory: inside a longer path'],
    ] as const) {
      const refusal = await refusalOf(url)
      expect({ url, says: refusal.includes(says) }).toEqual({ url, says: true })
    }
  })

  it('offers, in every refusal it prints, only schemes it opens', async () => {
    // What follows each scheme: forms a store's reader refuses, each by another sentence.
    const FORMS = [
      '',
      'db.example.io',
      '/db.example.io',
      '//',
      '//db.example.io:port/app',
      '//db.example.io/app?zz=1',
      '//db.example.io/app#frag',
      '//db.example.io/a%zz',
      '//db.example.io/app?tls=2',
      '//db.example.io/app\n',
      '//u:pw@db.example.io/app?sslmode=prefer&ssl-mode=required',
    ]
    const SCHEME = /(?<![A-Za-z0-9+.-])([A-Za-z][A-Za-z0-9+.-]*:)\/\//g
    const urls = [
      ...STORE_SCHEMES.flatMap((scheme) => FORMS.map((form) => `${scheme}${form}`)),
      // A scheme a store package reads and the CLI does not open, and one nothing reads.
      'http://db.example.io:8080',
      'ws://db.example.io',
      'other://db.example.io',
    ]
    const refusedUnder = new Set<string>()
    for (const url of urls) {
      const refusal = await refusalOf(url)
      if (refusal === 'accepted') continue
      refusedUnder.add(STORE_SCHEMES.find((scheme) => url.startsWith(scheme)) ?? 'none')
      const offered = [...refusal.matchAll(SCHEME)].map((match) => match[1])
      expect({
        url,
        outside: offered.filter((scheme) => !STORE_SCHEMES.includes(scheme ?? '')),
      }).toEqual({
        url,
        outside: [],
      })
    }
    // Every scheme had a URL refused, so no scheme's refusals went unread.
    expect([...refusedUnder].sort()).toEqual([...STORE_SCHEMES, 'none'].sort())
  })

  it("reads a file: URL's path as the libSQL client decodes it, for the read guard and for --target", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'durablerun-cli-file-url-'))
    try {
      await initialized(`file:${join(dir, 'a%20b.sqlite')}`)
      await initialized(`file:${join(dir, 'a%3Fb.sqlite')}`)
      await initialized(`file:${join(dir, 'a%23b.sqlite')}`)
      expect(databaseFiles(dir)).toEqual(['a b.sqlite', 'a#b.sqlite', 'a?b.sqlite'])
      const doctor = async (url: string) =>
        (await runCli(['doctor', '--queue', 'q', '--json'], { DURABLERUN_STORE_URL: url })).exit
      expect({
        space: await doctor(`file:${join(dir, 'a%20b.sqlite')}`),
        question: await doctor(`file:${join(dir, 'a%3Fb.sqlite')}`),
        hash: await doctor(`file:${join(dir, 'a%23b.sqlite')}`),
      }).toEqual({ space: 0, question: 0, hash: 0 })
      // An unencoded # starts a fragment and an unencoded ? a query, and a file: URL takes
      // neither, so each is refused.
      expect(await doctor(`file:${join(dir, 'a')}#b.sqlite`)).toBe(2)
      expect(await doctor(`file:${join(dir, 'a b.sqlite')}?mode=rw`)).toBe(2)
      // A client that throws as it is made, here for a directory that is not there, is
      // answered with exit 2 and a sentence of the CLI's own.
      const nowhere = await runCli(
        ['migrate', '--yes', '--target', join(dir, 'not-there', 'db.sqlite'), '--json'],
        { DURABLERUN_STORE_URL: `file:${join(dir, 'not-there', 'db.sqlite')}` },
      )
      expect(
        { exit: nowhere.exit, error: JSON.parse(nowhere.stdout).error.kind },
        'mutation-verdict:behavior:cli-refuses-a-url-its-store-client-refuses',
      ).toEqual({ exit: 2, error: 'usage' })
      expect(nowhere.stdout).not.toContain('not-there')

      // Only a file whose name holds the text %41 is there, so the database the client
      // would open, aA.sqlite, is missing, and a read refuses it without creating it.
      writeFileSync(join(dir, 'a%41.sqlite'), '')
      const encoded = await runCli(['doctor', '--queue', 'q', '--json'], {
        DURABLERUN_STORE_URL: `file:${join(dir, 'a%41.sqlite')}`,
      })
      expect({ exit: encoded.exit, files: databaseFiles(dir) }).toEqual({
        exit: 5,
        files: ['a b.sqlite', 'a#b.sqlite', 'a%41.sqlite', 'a?b.sqlite'],
      })

      // --target names the path the client opens, decoded.
      const created = await runCli(
        ['migrate', '--yes', '--target', join(dir, 'new db.sqlite'), '--json'],
        { DURABLERUN_STORE_URL: `file:${join(dir, 'new%20db.sqlite')}` },
      )
      expect(created.exit, created.stdout).toBe(0)
      expect(databaseFiles(dir)).toEqual([
        'a b.sqlite',
        'a#b.sqlite',
        'a%41.sqlite',
        'a?b.sqlite',
        'new db.sqlite',
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses an @ outside the user name and password, saying to write it %40, and takes one inside them', async () => {
    // The last @ before the first / ? or # ends the user name and password, so an @ before
    // it is one of theirs, and the host after it is the URL's.
    expect(await targetOf('postgres://me@corp.io:secret@db.example.io/app')).toBe('db.example.io')
    expect(await targetOf('mysql://root:p@ss@127.0.0.1:3306/app')).toBe('127.0.0.1:3306')
    expect(await targetOf('postgres://db.example.io/a%40b')).toBe('db.example.io')
    for (const url of [
      'postgres://admin:x@secret#y@db.example.io/app',
      'mysql://root:a@b?secret@db.example.io/app',
      'postgres://admin:p@secret/word@db.example.io/app',
      'postgres://db.example.io/app?options=a@secret',
      'https://db.example.io/path@secret',
    ]) {
      const refusal = await refusalOf(url)
      expect({
        url,
        says: refusal.includes(
          'an @ outside its user name and password, and an @ there must be written %40',
        ),
        quotes: refusal.includes('secret'),
      }).toEqual({ url, says: true, quotes: false })
    }
  })

  it('refuses a token beside a URL that carries its own credentials, and reads nothing', async () => {
    for (const url of ['postgresql://user@127.0.0.1:1/app', 'mysql://root@127.0.0.1:1/app']) {
      await expect(readStore(url, 'a-token')).rejects.toBeInstanceOf(StoreUrlError)
    }
  })
})

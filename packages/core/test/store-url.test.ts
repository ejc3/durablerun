import { describe, expect, it } from 'vitest'
import { readServerUrl } from '../src/store-url.js'

const read = (url: string, members: readonly string[] = ['mode', 'options']) =>
  readServerUrl(url, ['db:', 'dbs:'], members)

/** The refusal of `url`, or 'taken' when it is read. */
function refusal(url: string, members?: readonly string[]): string {
  const answer = read(url, members)
  return 'refused' in answer ? answer.refused : 'taken'
}

describe('the one reader of a server URL', () => {
  it('reads every part once, decoded, and the target as the URL writes the host', () => {
    expect(
      read('DBS://me%40corp:p%2Fw%3A%23@db.example.io:5433/a%20b?mode=x%26y&options=-c+k%3Dv'),
    ).toEqual({
      scheme: 'dbs:',
      user: 'me@corp',
      password: 'p/w:#',
      host: 'db.example.io',
      port: 5433,
      target: 'db.example.io:5433',
      path: '/a b',
      members: new Map([
        ['mode', 'x&y'],
        ['options', '-c k=v'],
      ]),
    })
    // No port, no path and no query are each left out, and nothing stands in for them.
    expect(read('db://db.example.io')).toEqual({
      scheme: 'db:',
      host: 'db.example.io',
      target: 'db.example.io',
      path: '',
      members: new Map(),
    })
    // An IPv6 address is dialed without its brackets and named with them.
    expect(read('db://[::1]:5433/app')).toMatchObject({ host: '::1', target: '[::1]:5433' })
    // A user name with no colon has no password, and an empty one after a colon is empty.
    expect(read('db://me@h/app')).toMatchObject({ user: 'me' })
    expect(read('db://me@h/app')).not.toHaveProperty('password')
    expect(read('db://me:@h/app')).toMatchObject({ user: 'me', password: '' })
  })

  it('ends the user name and password at the last @ before the first / ? or #, and divides them at the first colon', () => {
    expect(
      read('db://me@corp.io:p@ss:word@db.example.io/app'),
      'mutation-verdict:behavior:store-url-last-at-ends-the-credentials',
    ).toMatchObject({ user: 'me@corp.io', password: 'p@ss:word', host: 'db.example.io' })
    // A backslash ends nothing. Before the last @ it is one of the user name's characters,
    // and the host is what follows that @, here and in what a driver is handed.
    expect(read('db://db.example.io\\@other.example.io/app')).toMatchObject({
      user: 'db.example.io\\',
      host: 'other.example.io',
      target: 'other.example.io',
    })
  })

  it('refuses a URL it does not read, by a sentence that holds nothing of the URL', () => {
    const START = 'must start with db:// or dbs:// and then name a host'
    const AT = 'has an @ outside its user name and password'
    const DECODE = 'does not percent-decode'
    const HOST = 'must name a host after its //'
    const PORT = 'must write its port as a number from 1 to 65535'
    const MEMBER = 'holds a query member this store does not take; it takes mode, options'
    const cases: readonly (readonly [url: string, says: string, marker: string])[] = [
      // A scheme that is not listed, and a listed one with no // after it.
      ['other://db.example.io/app', START, 'store-url-refuses-a-scheme-not-listed'],
      ['db:me:pw%40db.example.io/app', START, 'store-url-refuses-a-scheme-not-listed'],
      ['db:/db.example.io/app', START, 'store-url-refuses-a-scheme-not-listed'],
      ['db.example.io/app', START, 'store-url-refuses-a-scheme-not-listed'],
      // An unencoded / ? or # in a password ends the host early, and the @ lands after it.
      ['db://me:p/w@db.example.io/app', AT, 'store-url-refuses-an-at-after-the-host'],
      ['db://me:p?w@db.example.io/app', AT, 'store-url-refuses-an-at-after-the-host'],
      ['db://me:p#w@db.example.io/app', AT, 'store-url-refuses-an-at-after-the-host'],
      ['db://db.example.io/app?mode=a@b', AT, 'store-url-refuses-an-at-after-the-host'],
      ['db://db.example.io/app#frag', 'must hold no #', 'store-url-refuses-a-fragment'],
      ['db://db.example.io/app?mode=x#', 'must hold no #', 'store-url-refuses-a-fragment'],
      // Each decoded part is checked: the user name, the password, the path, a query name and
      // a query value.
      [
        'db://m%zz:pw@db.example.io/app',
        DECODE,
        'store-url-refuses-a-user-name-that-does-not-decode',
      ],
      [
        'db://me:p%zz@db.example.io/app',
        DECODE,
        'store-url-refuses-a-password-that-does-not-decode',
      ],
      ['db://db.example.io/a%zz', DECODE, 'store-url-refuses-a-path-that-does-not-decode'],
      ['db://db.example.io/app?mode=%zz', DECODE, 'store-url-refuses-a-query-that-does-not-decode'],
      ['db://db.example.io/app?m%zz=x', DECODE, 'store-url-refuses-a-query-that-does-not-decode'],
      // The host is written with its own letters, and nothing in it is decoded.
      ['db:///app', HOST, 'store-url-refuses-a-host-outside-its-letters'],
      ['db://me:pw@/app', HOST, 'store-url-refuses-a-host-outside-its-letters'],
      [
        'db://me:pw@db.example.io\\evil.example.io/app',
        HOST,
        'store-url-refuses-a-host-outside-its-letters',
      ],
      ['db://db%2Eexample.io/app', HOST, 'store-url-refuses-a-host-outside-its-letters'],
      ['db://db example.io/app', HOST, 'store-url-refuses-a-host-outside-its-letters'],
      ['db://[::1/app', HOST, 'store-url-refuses-a-host-outside-its-letters'],
      ['db://db.example.io:/app', PORT, 'store-url-refuses-a-port-that-is-no-port'],
      ['db://db.example.io:0/app', PORT, 'store-url-refuses-a-port-that-is-no-port'],
      ['db://db.example.io:65536/app', PORT, 'store-url-refuses-a-port-that-is-no-port'],
      ['db://db.example.io:54a3/app', PORT, 'store-url-refuses-a-port-that-is-no-port'],
      ['db://db.example.io:5433:5434/app', PORT, 'store-url-refuses-a-port-that-is-no-port'],
      [
        'db://db.example.io/app?host=evil.example.io',
        MEMBER,
        'store-url-refuses-a-member-not-listed',
      ],
      ['db://db.example.io/app?Mode=x', MEMBER, 'store-url-refuses-a-member-not-listed'],
      [
        'db://db.example.io/app?mode=x&mode=y',
        'names a query member twice',
        'store-url-refuses-a-member-twice',
      ],
    ]
    for (const [url, says, marker] of cases) {
      const refused = refusal(url)
      expect({ url, says: refused.includes(says) }, `mutation-verdict:behavior:${marker}`).toEqual({
        url,
        says: true,
      })
    }
    // A store that takes no member says so, and names none.
    expect(refusal('db://db.example.io/app?mode=x', [])).toBe('must hold no query')
    expect(refusal('db://db.example.io/app?', [])).toBe('taken')
  })

  it('answers a refusal that is one of its own sentences, whatever the URL holds', () => {
    // The same refusal for two URLs that share no value: no part of either is in it.
    const pairs: readonly (readonly [string, string])[] = [
      [
        'other://alpha:bravo@charlie/delta?echo=foxtrot',
        'weird://golf:hotel@india/juliet?kilo=lima',
      ],
      ['db://alpha:br/avo@charlie/delta', 'db://golf:ho?tel@india/juliet'],
      ['db://alpha:bravo@charlie/delta#echo', 'db://golf:hotel@india/juliet#kilo'],
      ['db://al%zzpha:bravo@charlie/delta', 'db://golf:hotel@india/jul%zziet'],
      ['db://alpha:bravo@char lie/delta', 'db://golf:hotel@in\\dia/juliet'],
      ['db://alpha:bravo@charlie:echo/delta', 'db://golf:hotel@india:99999/juliet'],
      ['db://alpha:bravo@charlie/delta?echo=foxtrot', 'db://golf:hotel@india/juliet?kilo=lima'],
      ['db://charlie/delta?mode=a&mode=b', 'db://india/juliet?options=c&options=d'],
    ]
    for (const [one, other] of pairs) {
      const refused = refusal(one)
      expect(refused).not.toBe('taken')
      expect({ one, other, same: refusal(other) === refused }).toEqual({ one, other, same: true })
    }
  })
})

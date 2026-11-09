import { describe, expect, it } from 'vitest'
import { readServerUrl, statedOverUrl } from '../src/store-url.js'

const read = (url: string) => readServerUrl(url, ['db:', 'dbs:'], ['mode', 'options'])

/** The refusal of `url`, or 'taken' when it is read. */
function refusal(url: string): string {
  const answer = read(url)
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

  it('names the port in the target as the number a driver is handed, whatever zeros the URL writes before it', () => {
    const MARK = 'mutation-verdict:behavior:store-url-names-the-port-read'
    expect(read('db://db.example.io:0443/app'), MARK).toMatchObject({
      port: 443,
      target: 'db.example.io:443',
    })
    expect(read('db://[::1]:05433/app'), MARK).toMatchObject({
      port: 5433,
      target: '[::1]:5433',
    })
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
    const SLASHES = 'must write // after its scheme and then name a host'
    const AT = 'has an @ outside its user name and password'
    const DECODE = 'does not percent-decode'
    const HOST = 'must name a host after its //'
    const PORT = 'must write its port as a number from 1 to 65535'
    const MEMBER = 'holds a query member this store does not take; it takes mode, options'
    // Each row is one refusal: the mutation of the reader its URLs fail under, the sentence,
    // and the URLs, in the order the reader checks.
    const cases: readonly (readonly [marker: string, says: string, urls: readonly string[]])[] = [
      [
        'mutation-verdict:behavior:store-url-refuses-a-scheme-not-listed',
        START,
        ['other://db.example.io/app', 'db.example.io/app'],
      ],
      [
        'mutation-verdict:behavior:store-url-needs-its-slashes',
        SLASHES,
        ['db:me:pw%40db.example.io/app', 'db:/db.example.io/app', 'DBS:db.example.io', 'db:'],
      ],
      // An unencoded / ? or # in a password ends the host early, and the @ lands after it.
      [
        'mutation-verdict:behavior:store-url-refuses-an-at-after-the-host',
        AT,
        [
          'db://me:p/w@db.example.io/app',
          'db://me:p?w@db.example.io/app',
          'db://me:p#w@db.example.io/app',
          'db://db.example.io/app?mode=a@b',
        ],
      ],
      [
        'mutation-verdict:behavior:store-url-refuses-a-fragment',
        'must hold no #',
        ['db://db.example.io/app#frag', 'db://db.example.io/app?mode=x#'],
      ],
      // Each decoded part is checked: the user name, the password, the path, a query value and
      // a query name.
      [
        'mutation-verdict:behavior:store-url-refuses-a-user-name-that-does-not-decode',
        DECODE,
        ['db://m%zz:pw@db.example.io/app'],
      ],
      [
        'mutation-verdict:behavior:store-url-refuses-a-password-that-does-not-decode',
        DECODE,
        ['db://me:p%zz@db.example.io/app'],
      ],
      [
        'mutation-verdict:behavior:store-url-refuses-a-path-that-does-not-decode',
        DECODE,
        ['db://db.example.io/a%zz'],
      ],
      [
        'mutation-verdict:behavior:store-url-refuses-a-query-that-does-not-decode',
        DECODE,
        ['db://db.example.io/app?mode=%zz', 'db://db.example.io/app?m%zz=x'],
      ],
      // The host is written with its own letters, and nothing in it is decoded.
      [
        'mutation-verdict:behavior:store-url-refuses-a-host-outside-its-letters',
        HOST,
        [
          'db:///app',
          'db://me:pw@/app',
          'db://me:pw@db.example.io\\evil.example.io/app',
          'db://db%2Eexample.io/app',
          'db://[::1/app',
        ],
      ],
      [
        'mutation-verdict:behavior:store-url-refuses-a-port-that-is-no-port',
        PORT,
        [
          'db://db.example.io:/app',
          'db://db.example.io:0/app',
          'db://db.example.io:65536/app',
          'db://db.example.io:54a3/app',
          'db://db.example.io:5433:5434/app',
        ],
      ],
      [
        'mutation-verdict:behavior:store-url-refuses-a-member-not-listed',
        MEMBER,
        ['db://db.example.io/app?host=evil.example.io', 'db://db.example.io/app?Mode=x'],
      ],
      [
        'mutation-verdict:behavior:store-url-refuses-a-member-twice',
        'names a query member twice',
        ['db://db.example.io/app?mode=x&mode=y'],
      ],
    ]
    for (const [marker, says, urls] of cases) {
      for (const url of urls) {
        expect({ url, says: refusal(url).includes(says) }, marker).toEqual({ url, says: true })
      }
    }
    // A query with no member in it is no query.
    expect(refusal('db://db.example.io/app?')).toBe('taken')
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
      ['db://alpha:bravo@char!lie/delta', 'db://golf:hotel@in\\dia/juliet'],
      ['db://alpha:bravo@charlie/del ta', 'db://golf:hotel@india/juliet\n'],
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

  it('refuses a URL that holds a space or a control character anywhere, and reads a percent-encoded space as one', () => {
    const SPACE = 'holds a space, a line end or another control character, and nothing is trimmed'
    for (const url of [
      // After the path, where a line read from a file ends: the database would be named with it.
      'db://db.example.io/app\n',
      'db://db.example.io/app\r\n',
      'db://db.example.io/app\t',
      'db://db.example.io/app ',
      // Everywhere else, including where another refusal would have answered.
      ' db://db.example.io/app',
      'db://db.example.io:5432\n',
      'db://db example.io/app',
      'db://me:p w@db.example.io/app',
      'db://db.example.io/a b',
      'db://db.example.io/app?mode=x\n',
      'db://db.example.io/app?mode=x y',
      'db://db.example.io/app\u0000',
      'db://db.example.io/app\u007f',
      'other://db.example.io/app\n',
    ]) {
      expect(
        { url, says: refusal(url).includes(SPACE) },
        'mutation-verdict:behavior:store-url-refuses-a-space-or-a-control-character',
      ).toEqual({ url, says: true })
    }
    // A space that is percent-encoded, or a + in the query, is a space of the value it is in.
    expect(read('db://me:p%20w@db.example.io/a%20b?mode=x+y&options=-c%20k')).toMatchObject({
      password: 'p w',
      path: '/a b',
      members: new Map([
        ['mode', 'x y'],
        ['options', '-c k'],
      ]),
    })
  })

  it('refuses each character from U+0000 to U+0020, and U+007F, in every part of a URL, and no other space or line end', () => {
    const SPACE = 'holds a space, a line end or another control character, and nothing is trimmed'
    // The space is the last character of the range, and U+007F stands apart from it.
    const named = [...Array.from({ length: 0x21 }, (_, code) => code), 0x7f]
    for (const code of named) {
      const c = String.fromCharCode(code)
      for (const url of [
        `${c}db://db.example.io/app`,
        `db://m${c}e:pw@db.example.io/app`,
        `db://me:p${c}w@db.example.io/app`,
        `db://db.exa${c}mple.io/app`,
        `db://db.example.io:54${c}32/app`,
        `db://db.example.io/a${c}pp`,
        `db://db.example.io/app?mode=x${c}y`,
        `db://db.example.io/app${c}`,
      ]) {
        expect(
          { code, url, says: refusal(url).includes(SPACE) },
          code === 0x7f
            ? 'mutation-verdict:behavior:store-url-refuses-u007f'
            : 'mutation-verdict:behavior:store-url-refuses-the-space-with-the-control-characters',
        ).toEqual({ code, url, says: true })
      }
    }
    // No other character is refused by the rule: another Unicode space or line end, written
    // as it is or percent-encoded, is a character of the value it is in.
    expect(
      read('db://m\u00a0e:p\u2028w@db.example.io/a\u0085b?mode=x\u2029y\ufeff&options=%0A%7F'),
    ).toMatchObject({
      user: 'm\u00a0e',
      password: 'p\u2028w',
      path: '/a\u0085b',
      members: new Map([
        ['mode', 'x\u2029y\ufeff'],
        ['options', '\n\u007f'],
      ]),
    })
  })

  it('refuses a value that is not a string, and prints nothing of it', () => {
    for (const value of [
      undefined,
      null,
      0,
      ['db://db.example.io/app'],
      new URL('db://db.example.io/app'),
    ]) {
      expect(readServerUrl(value as never, ['db:'], [])).toEqual({
        refused: 'must be given as a string',
      })
    }
  })
})

describe('the fields a configuration states beside a URL', () => {
  const read = { host: 'db.example.io', port: 5433, tls: true as boolean, user: 'me' }

  it('lays a field stated with a value over what the URL says, and adds one the URL does not write', () => {
    expect(
      statedOverUrl<Record<string, unknown>>(read, { host: 'other.example.io', max: 2 }),
      'mutation-verdict:behavior:store-url-stated-fields-stand-over-the-reading',
    ).toEqual({
      host: 'other.example.io',
      port: 5433,
      tls: true,
      user: 'me',
      max: 2,
    })
    // A value that is false, zero or empty does not replace one the URL wrote.
    expect(statedOverUrl(read, { tls: false, port: 0, user: '' })).toEqual(read)
    expect(statedOverUrl(read, {})).toEqual(read)
  })

  it('takes a field stated as undefined as not stated, so it erases nothing the URL says', () => {
    // `max` is a field the URL does not write. Stated as undefined it is not handed on as a
    // key, because a store that spreads what it is handed over a default would lose the default.
    expect(
      statedOverUrl<Record<string, unknown>>(read, {
        host: undefined,
        tls: undefined,
        port: 5999,
        max: undefined,
      }),
      'mutation-verdict:behavior:store-url-a-field-stated-as-undefined-states-nothing',
    ).toStrictEqual({
      host: 'db.example.io',
      port: 5999,
      tls: true,
      user: 'me',
    })
  })

  it('keeps what the URL says when a field it holds is stated with a falsy value', () => {
    // An empty string, null, zero, false and NaN say nothing of a field the URL wrote. Laid over
    // the reading, each would send the driver to its own default for that field.
    const stated: readonly Record<string, unknown>[] = [
      { host: '' },
      { host: null },
      { port: 0 },
      { port: Number.NaN },
      { user: '' },
      { tls: false },
      { tls: null },
      { host: '', port: 0, tls: false, user: '' },
    ]
    expect(
      stated.map((fields) => ({
        fields,
        handed: statedOverUrl<Record<string, unknown>>(read, fields),
      })),
      'mutation-verdict:behavior:store-url-a-falsy-stated-field-keeps-what-the-url-says',
    ).toEqual(stated.map((fields) => ({ fields, handed: read })))
  })

  it('hands on a falsy value of a field the URL does not write, and a truthy value over the URL', () => {
    // Where the reading holds nothing for a field, the caller's statement is all there is.
    expect(
      statedOverUrl<Record<string, unknown>>(read, {
        max: 0,
        keepAlive: false,
        label: '',
        schema: null,
      }),
      'mutation-verdict:behavior:store-url-a-falsy-stated-field-the-url-lacks-is-handed-on',
    ).toEqual({ ...read, max: 0, keepAlive: false, label: '', schema: null })
    // A URL that writes no TLS mode: tls stated as false reaches the driver.
    const bare = { host: 'db.example.io', port: 5433 }
    expect(statedOverUrl<Record<string, unknown>>(bare, { tls: false })).toEqual({
      ...bare,
      tls: false,
    })
    expect(statedOverUrl(read, { host: 'other.example.io', port: 6000 })).toEqual({
      ...read,
      host: 'other.example.io',
      port: 6000,
    })
  })
})

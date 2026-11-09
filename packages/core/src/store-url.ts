/**
 * The one reading of a store URL (DESIGN.md §3.11). A store package reads the URL it is given
 * once, here and in its own reader, into the values its driver is handed. No driver is handed
 * the URL's text, so nothing reads the URL a second time and no two readers can disagree about
 * which host it names.
 */

/**
 * A store URL that is refused. `refused` ends a sentence that starts with what the caller
 * calls the URL. It quotes nothing of the URL, no member's name and no value, because any part
 * of a mistyped URL can hold a password.
 */
export interface StoreUrlRefusal {
  readonly refused: string
}

/** What a store package's reader answers for a URL it takes. */
export interface StoreUrlReading<Executor> {
  /** The scheme the URL was read under, in lower case with its colon. `:memory:` is its own. */
  readonly scheme: string
  /**
   * What names the store to an operator: the host the driver is handed, with the port when
   * the URL writes one, or the path of a database file, or `:memory:`.
   */
  readonly target: string
  /**
   * The absolute path of the database file that opening creates when none is there. Only a
   * URL that names a file has one.
   */
  readonly file?: string
  /** Opens the store from this reading. The URL's text is not read again. */
  open(): Executor
}

/** A server's URL as read: every value decoded, and the query held to the members named. */
export interface ServerUrl {
  /** In lower case, with its colon. */
  readonly scheme: string
  /** Undefined when the URL has no user name and password part. */
  readonly user?: string
  /** Undefined when the URL writes no colon after the user name. */
  readonly password?: string
  /** The host a driver dials: an IPv6 address is without its brackets. */
  readonly host: string
  readonly port?: number
  /**
   * The host as the URL writes it, with the port when the URL writes one. The port is the
   * number read, so zeros before it are gone, and the target names the port a driver dials.
   */
  readonly target: string
  /** The path, decoded, with its leading slash, or empty when the URL has none. */
  readonly path: string
  /** The query's members by name, decoded. Every name is one the caller listed. */
  readonly members: ReadonlyMap<string, string>
}

const SHAPE = /^([A-Za-z][A-Za-z0-9+.-]*:)\/\/([^/?#]*)([^?#]*)(?:\?([^#]*))?(#.*)?$/s
const HOST = /^(?:\[([0-9A-Fa-f:.]+)\]|([A-Za-z0-9._-]+))(?::(.*))?$/s
const PORT = /^[0-9]{1,5}$/

const DOES_NOT_DECODE =
  'holds a user name, a password, a path or a query that does not percent-decode; a % that is not part of an escape is written %25'

const HOLDS_A_SPACE =
  'holds a space, a line end or another control character, and nothing is trimmed; a space in a value is written %20'

/** True when `text` holds a space or a control character: U+0000 to U+0020, or U+007F. */
function holdsASpace(text: string): boolean {
  for (let at = 0; at < text.length; at += 1) {
    const code = text.charCodeAt(at)
    if (code <= 0x20 || code === 0x7f) return true
  }
  return false
}

function decoded(text: string): string | undefined {
  try {
    return decodeURIComponent(text)
  } catch {
    return undefined
  }
}

/**
 * Reads `scheme://[user[:password]@]host[:port][/path][?name=value&...]`.
 *
 * A URL that holds a space or a control character anywhere is refused before anything else,
 * and nothing is trimmed: a line end after the path would otherwise be part of the name the
 * path gives. A space that is percent-encoded is a space of the value it is in.
 *
 * The part between the `//` and the first `/`, `?` or `#` names the server. Its last `@` ends
 * the user name and the password, which the first colon before that divides. An `@` after
 * that part is refused: an unencoded `/`, `?` or `#` in a password ends the part early, and
 * then what reads as the host is a piece of the password. A `#` anywhere else is refused too.
 * The host is written with letters, digits, dots, hyphens and underscores, or as an IPv6
 * address in brackets, and nothing in it is decoded. The user name, the password, the path
 * and the query are percent-decoded, and a `+` in the query is a space. A query member must be
 * one of `members` and may appear once.
 */
export function readServerUrl(
  url: string,
  schemes: readonly string[],
  members: readonly string[],
): ServerUrl | StoreUrlRefusal {
  // A caller without types can hand any value. One that is not a string is refused before
  // anything reads it as text.
  if (typeof url !== 'string') return { refused: 'must be given as a string' }
  if (holdsASpace(url)) return { refused: HOLDS_A_SPACE }
  const shape = SHAPE.exec(url)
  const scheme = shape?.[1]?.toLowerCase()
  if (shape === null || scheme === undefined || !schemes.includes(scheme)) {
    // A URL under one of the schemes lacks only its //, and is told so. The schemes are listed
    // only for a URL under none of them, which a caller that picked this reader by the URL's
    // scheme never sends: such a caller's own list of schemes is the only one it prints.
    const start = url.toLowerCase()
    return {
      refused: schemes.some((each) => start.startsWith(each))
        ? 'must write // after its scheme and then name a host'
        : `must start with ${schemes.map((each) => `${each}//`).join(' or ')} and then name a host`,
    }
  }
  const [, , authority = '', rawPath = '', rawQuery = '', fragment] = shape
  if (`${rawPath}${rawQuery}${fragment ?? ''}`.includes('@')) {
    return {
      refused:
        'has an @ outside its user name and password, and an @ there must be written %40. An unencoded # / or ? in a password ends the host early; percent-encode every # / ? @ % and space in a password',
    }
  }
  if (fragment !== undefined) {
    return { refused: 'must hold no #; a # in a password or a name is written %23' }
  }
  const at = authority.lastIndexOf('@')
  const credentials = at < 0 ? undefined : authority.slice(0, at)
  const colon = credentials?.indexOf(':') ?? -1
  const user =
    credentials === undefined
      ? undefined
      : decoded(colon < 0 ? credentials : credentials.slice(0, colon))
  const password =
    credentials === undefined || colon < 0 ? undefined : decoded(credentials.slice(colon + 1))
  const path = decoded(rawPath)
  if (
    path === undefined ||
    (credentials !== undefined && user === undefined) ||
    (colon >= 0 && password === undefined)
  ) {
    return { refused: DOES_NOT_DECODE }
  }
  const named = HOST.exec(authority.slice(at + 1))
  const host = named?.[1] ?? named?.[2]
  if (named === null || host === undefined) {
    return {
      refused:
        'must name a host after its //, with letters, digits, dots and hyphens, or as an IPv6 address in brackets',
    }
  }
  const writtenPort = named[3]
  const port = writtenPort === undefined ? undefined : Number(writtenPort)
  if (
    writtenPort !== undefined &&
    (!PORT.test(writtenPort) || port === undefined || port < 1 || port > 65535)
  ) {
    return { refused: 'must write its port as a number from 1 to 65535' }
  }
  const taken = new Map<string, string>()
  for (const pair of rawQuery.split('&')) {
    if (pair === '') continue
    const equals = pair.indexOf('=')
    const name = decoded((equals < 0 ? pair : pair.slice(0, equals)).replaceAll('+', ' '))
    const value = decoded((equals < 0 ? '' : pair.slice(equals + 1)).replaceAll('+', ' '))
    if (name === undefined || value === undefined) return { refused: DOES_NOT_DECODE }
    if (!members.includes(name)) {
      return {
        refused: `holds a query member this store does not take; it takes ${members.join(', ')}`,
      }
    }
    if (taken.has(name)) return { refused: 'names a query member twice' }
    taken.set(name, value)
  }
  return {
    scheme,
    ...(user === undefined ? {} : { user }),
    ...(password === undefined ? {} : { password }),
    host,
    ...(port === undefined ? {} : { port }),
    target: `${named[1] === undefined ? host : `[${host}]`}${port === undefined ? '' : `:${port}`}`,
    path,
    members: taken,
  }
}

/**
 * The reading of a URL a store's reader takes. For a URL it refuses, this throws the TypeError
 * every store package throws: the refusal's fixed sentence after "the store URL", which quotes
 * nothing of the URL.
 */
export function takenOrThrow<Read extends object>(read: Read | StoreUrlRefusal): Read {
  if ('refused' in read) throw new TypeError(`the store URL ${read.refused}`)
  return read
}

/**
 * What a driver is handed when a configuration states fields beside a URL: what was read from
 * the URL, with the fields the configuration states laid over it. A stated field never erases
 * what the URL says. A field stated as `undefined` states nothing. A field stated with a falsy
 * value (an empty string, `null`, zero, `false`, NaN) does not replace a value the reading
 * holds: laid over it, the driver would take its own default or its environment's for a host
 * or a TLS setting the URL wrote. Where the reading holds nothing for the field, a falsy value
 * is all there is, and it is handed on as stated. A truthy value stands over the reading.
 * The stated fields are the configuration's own enumerable ones: an inherited field, or one
 * that is not enumerable, states nothing.
 */
export function statedOverUrl<Config extends object>(
  read: Config,
  stated: { readonly [Field in keyof Config]?: Config[Field] | undefined },
): Config {
  const states = Object.entries(stated).filter(
    ([field, value]) => value !== undefined && (Boolean(value) || !Object.hasOwn(read, field)),
  )
  return { ...read, ...(Object.fromEntries(states) as Partial<Config>) }
}

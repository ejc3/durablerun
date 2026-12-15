import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { type StoreUrlRefusal, readServerUrl } from '@durablerun/core'

/**
 * A libSQL URL as this package reads it (DESIGN.md §3.11). The client is handed `url`, which
 * is built from the reading, and never the text that was read.
 */
export interface LibsqlUrl {
  /** `:memory:`, `file:`, or a server's scheme, in lower case with its colon. */
  readonly scheme: string
  /** The file's path as the URL writes it, decoded; or `:memory:`; or a server's host. */
  readonly target: string
  /** The absolute path of the database file. Only a URL that names a file has one. */
  readonly file?: string
  /** What the client is handed. It holds no token. */
  readonly url: string
  /** The token the client is handed: the one in the URL's query, or the one given beside the URL. */
  readonly authToken?: string
}

const FILE = /^file:(?:\/\/([^/?#]*))?([^?#]*)(?:\?([^#]*))?(#.*)?$/is
const SERVER_SCHEMES = ['libsql:', 'https:', 'http:', 'wss:', 'ws:']
const CACHE = /^cache=(?:shared|private)$/

function readFileUrl(parts: RegExpExecArray): LibsqlUrl | StoreUrlRefusal {
  const [host = '', rawPath = '', query, fragment] = parts.slice(1)
  if (fragment !== undefined) {
    return { refused: 'must hold no #; a # in a file name is written %23' }
  }
  if (host !== '') {
    return {
      refused:
        'names a host before the path of its file, and a file: URL takes none; an absolute path is written file:/path or file:///path',
    }
  }
  let path: string
  try {
    path = decodeURIComponent(rawPath)
  } catch {
    return {
      refused: 'holds a path that does not percent-decode; a % in a file name is written %25',
    }
  }
  if (path === ':memory:') {
    if (query !== undefined && query !== '' && !CACHE.test(query)) {
      return {
        refused:
          'takes one query member when it names a database in memory, cache, written cache=shared or cache=private',
      }
    }
    return {
      scheme: 'file:',
      target: ':memory:',
      url: `file::memory:${query === undefined || query === '' ? '' : `?${query}`}`,
    }
  }
  if (path.includes(':memory:')) {
    return {
      refused:
        'holds :memory: inside a longer path; a database in memory is written :memory: or file::memory:',
    }
  }
  if (query !== undefined && query !== '') {
    return { refused: 'takes no query when it names a file; a ? in a file name is written %3F' }
  }
  // An empty path is the database SQLite keeps private to one connection: no file, no name.
  if (path === '') return { scheme: 'file:', target: '', url: 'file:' }
  const file = resolve(path)
  return { scheme: 'file:', target: path, file, url: pathToFileURL(file).href }
}

function readLibsqlServerUrl(url: string): LibsqlUrl | StoreUrlRefusal {
  const read = readServerUrl(url, SERVER_SCHEMES, ['tls', 'authToken'])
  if ('refused' in read) return read
  if (read.user !== undefined) {
    return {
      refused:
        'holds a user name or a password, and a libSQL server takes neither; it takes a token',
    }
  }
  const tls = read.members.get('tls')
  if (tls !== undefined && (read.scheme !== 'libsql:' || (tls !== '0' && tls !== '1'))) {
    return { refused: 'may write the query member tls as 0 or 1, and only on a libsql: URL' }
  }
  if (tls === '0' && read.port === undefined) {
    return { refused: 'must write a port when its query turns TLS off' }
  }
  const authToken = read.members.get('authToken')
  const path = read.path.split('/').map(encodeURIComponent).join('/')
  return {
    scheme: read.scheme,
    target: read.target,
    url: `${read.scheme}//${read.target}${path}${tls === '0' ? '?tls=0' : ''}`,
    ...(authToken === undefined ? {} : { authToken }),
  }
}

/**
 * Reads a libSQL URL once. It is `:memory:`; or `file:` and a path, with no host and no
 * query, where `file::memory:` is a database in memory and may carry `cache`, and `file:`
 * with no path is the database SQLite keeps private to one connection; or a server's URL
 * under `libsql:`, `https:`, `http:`, `wss:` or `ws:`, with a host, a port and a path, no
 * user name and no password, and the query members `tls` (on `libsql:` only) and
 * `authToken`. A token is given in the query or beside the URL, and not in both.
 */
export function readLibsqlUrl(url: string, authToken?: string): LibsqlUrl | StoreUrlRefusal {
  const read = readWithoutToken(url)
  if ('refused' in read || authToken === undefined || authToken === '') return read
  if (read.authToken !== undefined) {
    return {
      refused: 'holds a token in its query, and a token is given beside it; give the token once',
    }
  }
  return { ...read, authToken }
}

function readWithoutToken(url: string): LibsqlUrl | StoreUrlRefusal {
  if (url === ':memory:') return { scheme: ':memory:', target: ':memory:', url }
  const file = FILE.exec(url)
  if (file !== null) return readFileUrl(file)
  if (!SERVER_SCHEMES.some((scheme) => url.toLowerCase().startsWith(scheme))) {
    return {
      refused:
        'must be :memory:, or start with file: and name a path, or start with libsql://, https://, http://, wss:// or ws:// and name a host',
    }
  }
  return readLibsqlServerUrl(url)
}

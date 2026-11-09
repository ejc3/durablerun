import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { type AddressInfo, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { inspect } from 'node:util'
import { describe, expect, it } from 'vitest'
import { exitCode } from '../src/exit.js'
import { DIAL_LINE, type Dial, guardDials } from './dial-guard.js'
import { BIN, QUEUE, ROOT, capturingConsole, runCli } from './support.js'

/**
 * One reading of a store URL (DESIGN.md §3.11), held from outside the reading. A marked secret
 * is written into every position a store URL has, on every scheme the CLI opens, and a read
 * and two writes run against a port where nothing listens. This file reads no URL itself: it
 * learns what `--target` names from what a command prints, and what the driver was handed
 * from the connections the driver asks for. It holds that a URL is taken or refused as the
 * rule says, that no run of the secret's characters prints in any stream, and that every
 * connection goes to the host and the port `--target` names: the port the URL writes, and
 * the store's own when it writes none, whatever the environment of the command names.
 */

/** The secret, in letters no command prints four in a row, and in digits a port could hold. */
const SECRET = 'ZqXjKvQz'
const DIGITS = '90817'
/** The length of a run: this many of a secret's characters in a row is the secret printed. */
const RUN = 4
/**
 * A loopback port where nothing listens: one the system gave a listener that has closed. No
 * low port is named here, because a host may listen on any of them and fetch refuses to dial
 * some. A port that holds a run of the digit secret is asked for again.
 */
async function closedPort(): Promise<number> {
  for (;;) {
    const server = createServer()
    await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening))
    const { port } = server.address() as AddressInfo
    await new Promise((closed) => server.close(closed))
    if (!holdsSecret(String(port))) return port
  }
}

const EXIT_USAGE = exitCode('usage')
const EXIT_SCHEMA = exitCode('schema')
const EXIT_UNAVAILABLE = exitCode('unavailable')

function holdsSecret(text: string): boolean {
  const lower = text.toLowerCase()
  for (const secret of [SECRET.toLowerCase(), DIGITS]) {
    for (let at = 0; at + RUN <= secret.length; at++) {
      if (lower.includes(secret.slice(at, at + RUN))) return true
    }
  }
  return false
}

/**
 * What was printed, in lower case, without the target and without its host. Both may print:
 * the target is what an operator types, and a host's letters name one host in either case.
 */
function withoutTarget(printed: string, target: string | undefined): string {
  const lower = printed.toLowerCase()
  if (target === undefined || target === '') return lower
  const named = target.toLowerCase()
  // The host is the target without the port it ends in. A target that writes no port is all host.
  const host = named.replace(PORT_AT_THE_END, '')
  const without = lower.replaceAll(named, '')
  return host === '' ? without : without.replaceAll(host, '')
}

/** The port a target ends in, when the URL wrote one. */
const PORT_AT_THE_END = /:\d+$/

/**
 * A dial written the way a target is written: the host, in brackets when it is an IPv6
 * address, then the port. Every comparison of a dial with a target goes through here.
 */
function dialAsTarget(dial: Dial): string {
  return `${dial.host.includes(':') ? `[${dial.host}]` : dial.host}:${dial.port}`
}

/** A target with its port written: the store's own port when the URL wrote none. */
function withItsPort(target: string, defaultPort: number | undefined): string {
  return PORT_AT_THE_END.test(target) ? target : `${target}:${defaultPort}`
}

type Answer = 'taken' | 'refused'

interface SweepCase {
  /** The position of the URL the secret is in. */
  readonly position: string
  readonly url: string
  /** DURABLERUN_STORE_TOKEN, when the case sets it. */
  readonly token?: string
  /** What the rule says of the URL. */
  readonly expect: Answer
  /** The port the store is dialed at when the URL writes none. */
  readonly defaultPort?: number
  /** Variables the command's environment holds beside the store's. Only a child process takes them. */
  readonly env?: Readonly<Record<string, string>>
}

/** What one command line did. */
interface Seen {
  readonly exit: number | 'threw' | 'hung'
  readonly stdout: string
  /** Everything printed: the command's two streams, and whatever a driver printed past them. */
  readonly printed: string
  readonly dials: readonly Dial[]
}

type Runner = (testCase: SweepCase, argv: readonly string[]) => Promise<Seen>

/** How long one command line may take. Past it the command is counted as hung. */
const LIMIT_MS = 15_000

/** `main` in this process, with every stream captured and every dial seen. */
const inProcess: Runner = async ({ url, token }, argv) => {
  const dials: Dial[] = []
  let unguard = guardDials((dial) => dials.push(dial))
  let limit: NodeJS.Timeout | undefined
  try {
    const { value, printed } = await capturingConsole(() =>
      Promise.race([
        runCli(argv, { DURABLERUN_STORE_URL: url, DURABLERUN_STORE_TOKEN: token }),
        new Promise<'hung'>((hung) => {
          limit = setTimeout(() => hung('hung'), LIMIT_MS)
        }),
      ]),
    )
    if (value === 'hung') {
      // The command is still running, so its dials stay guarded for as long as this file runs.
      unguard = () => {}
      return { exit: 'hung', stdout: '', printed, dials }
    }
    return {
      exit: value.exit,
      stdout: value.stdout,
      printed: `${value.stdout}${value.stderr}${printed}`,
      dials,
    }
  } catch (error) {
    // A throw from main reaches the bin, and Node prints it as inspect shows it.
    return { exit: 'threw', stdout: '', printed: inspect(error), dials }
  } finally {
    clearTimeout(limit)
    unguard()
  }
}

const GUARD = pathToFileURL(join(ROOT, 'packages', 'cli', 'test', 'dial-guard.ts')).href

/**
 * The bin as a child process, with the dial guard loaded before it. The child is waited for
 * and never blocked on, so this file's worker answers its runner while a child runs.
 */
const asChild: Runner = ({ url, token, env }, argv) =>
  new Promise((ran) => {
    execFile(
      process.execPath,
      ['--import', 'tsx', '--import', GUARD, BIN, ...argv],
      {
        cwd: ROOT,
        env: {
          ...env,
          PATH: process.env.PATH ?? '',
          DURABLERUN_STORE_URL: url,
          ...(token === undefined ? {} : { DURABLERUN_STORE_TOKEN: token }),
          DURABLERUN_TEST_DIAL_GUARD: 'stderr',
        },
        encoding: 'utf8',
        timeout: LIMIT_MS,
      },
      (error, stdout, stderr) => {
        const lines = stderr.split('\n')
        // A child that was stopped at the limit, or never started, has no exit status.
        const status = error === null ? 0 : error.code
        ran({
          exit: typeof status === 'number' ? status : 'hung',
          stdout,
          printed: `${stdout}${lines.filter((line) => !line.startsWith(DIAL_LINE)).join('\n')}`,
          dials: lines
            .filter((line) => line.startsWith(DIAL_LINE))
            .map((line) => JSON.parse(line.slice(DIAL_LINE.length)) as Dial),
        })
      },
    )
  })

/** A write whose --target names no store: it prints the target of a URL that is taken. */
const PROBE = ['migrate', '--yes', '--target', 'sweep-elsewhere', '--json']
const READ = ['doctor', '--queue', QUEUE, '--reveal']
const writesTo = (target: string): string[][] => [
  ['migrate', '--yes', '--target', target, '--json'],
  ['enqueue', 'report', '--key', 'a-key', '--queue', QUEUE, '--target', target, '--reveal'],
]

const MISMATCH =
  /^--target must name the store DURABLERUN_STORE_URL opens, (.*); nothing was changed$/s

/** What the probe says of the URL: refused, or taken with the target it names. */
function probed(seen: Seen): { answer: Answer; target?: string } | undefined {
  if (seen.exit !== EXIT_USAGE) return undefined
  let error: { kind?: unknown; message?: unknown } | undefined
  try {
    error = (JSON.parse(seen.stdout) as { error?: { kind?: unknown; message?: unknown } }).error
  } catch {
    return undefined
  }
  if (error?.kind === 'usage') return { answer: 'refused' }
  if (error?.kind !== 'target-mismatch' || typeof error.message !== 'string') return undefined
  const target = MISMATCH.exec(error.message)?.[1]
  return target === undefined ? undefined : { answer: 'taken', target }
}

/** The probe and its answer, with the first of a case's problems when the answer is not the rule's. */
async function probe(testCase: SweepCase, run: Runner, problems: string[]) {
  const seen = await run(testCase, PROBE)
  const told = probed(seen)
  if (told?.answer !== testCase.expect) {
    problems.push(
      `is ${told?.answer ?? `answered with exit ${seen.exit}`} where the rule says ${testCase.expect}`,
    )
  }
  return { seen, answer: told?.answer, target: told?.target }
}

/** What every command line of every case holds: nothing thrown, and no run of the secret. */
function printedProblems(
  argv: readonly string[],
  seen: Seen,
  target: string | undefined,
): string[] {
  const line = argv.join(' ')
  const problems: string[] = []
  if (seen.exit === 'threw') problems.push(`${line} threw`)
  if (seen.exit === 'hung') problems.push(`${line} did not answer in ${LIMIT_MS / 1000} seconds`)
  if (holdsSecret(withoutTarget(seen.printed, target))) {
    problems.push(`${line} printed a run of the secret`)
  }
  return problems
}

const named = (dials: readonly Dial[]): string => dials.map(dialAsTarget).join(', ')

/** The probe's answer for one case on a server's URL, and the case's problems: none when the rule holds. */
async function serverProblems(
  testCase: SweepCase,
  run: Runner,
): Promise<{ answer: Answer | undefined; problems: string[] }> {
  const problems: string[] = []
  const { seen: probeSeen, answer, target } = await probe(testCase, run, problems)
  const runs: [readonly string[], Seen][] = [[PROBE, probeSeen]]
  for (const argv of [READ, ...writesTo(target ?? 'sweep-elsewhere')]) {
    runs.push([argv, await run(testCase, argv)])
  }
  for (const [argv, seen] of runs) {
    const line = argv.join(' ')
    problems.push(...printedProblems(argv, seen, target))
    if (target === undefined) {
      if (seen.exit !== EXIT_USAGE) problems.push(`${line} exits ${seen.exit} for a refused URL`)
      if (seen.dials.length > 0) {
        problems.push(`${line} dialed ${named(seen.dials)} for a refused URL`)
      }
      continue
    }
    const dialed = withItsPort(target, testCase.defaultPort).toLowerCase()
    const strays = seen.dials.filter((dial) => dialAsTarget(dial).toLowerCase() !== dialed)
    if (strays.length > 0) {
      problems.push(`${line} dialed ${named(strays)} where --target names ${dialed}`)
    }
    if (argv === PROBE) {
      if (seen.dials.length > 0) problems.push(`${line} dialed before --target was checked`)
      continue
    }
    if (seen.exit !== EXIT_UNAVAILABLE) problems.push(`${line} exits ${seen.exit}`)
    if (seen.dials.length === 0) problems.push(`${line} dialed nothing`)
  }
  return { answer, problems }
}

interface ServerDialect {
  /** The schemes the CLI opens this store by. */
  readonly schemes: readonly string[]
  /** Whether a URL of this store takes a user name and a password. */
  readonly credentials: boolean
  /** The query members whose value the store takes whatever it is. */
  readonly free: readonly string[]
  /** The query members whose value is one of a list. */
  readonly listed: readonly Listed[]
  /** Whether the store takes DURABLERUN_STORE_TOKEN. */
  readonly token: boolean
  /** The port the store is dialed at when the URL writes none. */
  readonly defaultPort: number
}

/**
 * A query member whose value is one of a list. The values are written here by hand and are
 * not read from the store, so a value a store stops taking, or starts taking, breaks a case.
 */
interface Listed {
  readonly name: string
  /** Every value of the list. */
  readonly values: readonly string[]
  /** A value outside the list that some driver takes. */
  readonly outside: string
  /** The schemes the member is taken on, when it is not taken on every scheme of the store. */
  readonly on?: readonly string[]
}

const POSTGRESQL: ServerDialect = {
  schemes: ['postgres:', 'postgresql:'],
  credentials: true,
  free: ['options'],
  listed: [
    {
      name: 'sslmode',
      values: ['disable', 'require', 'verify-ca', 'verify-full', 'no-verify'],
      outside: 'prefer',
    },
  ],
  token: false,
  defaultPort: 5432,
}
const MYSQL: ServerDialect = {
  schemes: ['mysql:'],
  credentials: true,
  free: [],
  listed: [
    {
      name: 'ssl-mode',
      values: ['DISABLED', 'REQUIRED', 'VERIFY_CA', 'VERIFY_IDENTITY'],
      outside: 'required',
    },
  ],
  token: false,
  defaultPort: 3306,
}
const LIBSQL: ServerDialect = {
  schemes: ['libsql:', 'https:', 'wss:'],
  credentials: false,
  free: ['authToken'],
  listed: [{ name: 'tls', values: ['0', '1'], outside: '2', on: ['libsql:'] }],
  token: true,
  defaultPort: 443,
}
const SERVERS: readonly ServerDialect[] = [POSTGRESQL, MYSQL, LIBSQL]

/** Query members some driver reads out of a URL. A store takes only the ones its row lists. */
const DRIVER_MEMBERS = [
  'host',
  'port',
  'user',
  'password',
  'database',
  'ssl',
  'sslcert',
  'socketPath',
  'multipleStatements',
  'options',
  'sslmode',
  'ssl-mode',
  'authToken',
  'tls',
]

/** What may cut a password in two: each character a URL reserves or a URL parser ends a part at. */
const CUTS = [
  '#',
  '/',
  '?',
  '%',
  '%zz',
  '@',
  ':',
  '\\',
  '[',
  ']',
  ' ',
  '&',
  '=',
  '+',
  ';',
  ',',
  '\n',
  '\t',
  '%40',
  '%2F',
]
/**
 * The cuts that make a refused password: one that ends the host before the @, one that does
 * not percent-decode, and a space, a line end or a tab, which no server's URL may hold.
 */
const REFUSED_CUTS: ReadonlySet<string> = new Set(['#', '/', '?', '%', '%zz', ' ', '\n', '\t'])
/** What a URL copied from a file or a terminal may end in. Nothing is trimmed, so each is refused. */
const SPACES = [' ', '\t', '\n', '\r\n']

/** Every case of one scheme of a server's store: the secret once in each position. */
function serverCases(dialect: ServerDialect, scheme: string, port: number): SweepCase[] {
  const nowhere = `127.0.0.1:${port}`
  const credentials = dialect.credentials ? 'u:pw@' : ''
  const withCredentials: Answer = dialect.credentials ? 'taken' : 'refused'
  const base = `${scheme}//${credentials}${nowhere}`
  const cases: SweepCase[] = []
  const add = (position: string, url: string, expect: Answer, token?: string): void => {
    cases.push({
      position,
      url,
      expect,
      defaultPort: dialect.defaultPort,
      ...(token === undefined ? {} : { token }),
    })
  }
  add('the whole URL', SECRET, 'refused')
  add('the scheme', `${SECRET}://${credentials}${nowhere}/app`, 'refused')
  add('before the scheme', `${SECRET} ${base}/app`, 'refused')
  add('after a space before the scheme', ` ${scheme}//u:${SECRET}@${nowhere}/app`, 'refused')
  for (const form of [
    `${scheme}u:${SECRET}@${nowhere}/app`,
    `${scheme}${SECRET}`,
    `${scheme}/u:${SECRET}@${nowhere}/app`,
    `${scheme}\\\\u:${SECRET}@${nowhere}/app`,
    `${scheme}/\\u:${SECRET}@${nowhere}/app`,
    `${scheme}///${SECRET}`,
  ]) {
    add('a form with no //', form, 'refused')
  }
  add('the user name', `${scheme}//${SECRET}:pw@${nowhere}/app`, withCredentials)
  add('the user name', `${scheme}//${SECRET}@${nowhere}/app`, withCredentials)
  add('the password', `${scheme}//u:${SECRET}@${nowhere}/app`, withCredentials)
  add('the password', `${scheme.toUpperCase()}//u:${SECRET}@${nowhere}/app`, withCredentials)
  for (const cut of CUTS) {
    const expect = REFUSED_CUTS.has(cut) ? 'refused' : withCredentials
    const position = `a password cut by ${JSON.stringify(cut)}`
    add(position, `${scheme}//u:${DIGITS}${cut}${SECRET}@${nowhere}/app`, expect)
    add(position, `${scheme}//u:${SECRET}${cut}${DIGITS}@${nowhere}/app`, expect)
  }
  add('the host', `${scheme}//${credentials}${SECRET}:${port}/app`, 'taken')
  if (dialect.credentials) add('the host', `${scheme}//${SECRET}:${port}/app`, 'taken')
  add('the host', `${scheme}//${credentials}127.0.0.1\\${SECRET}:${port}/app`, 'refused')
  // With no port written the store is dialed at its own port. The host is made up, and the
  // dial guard refuses a host that is not this machine before its name is looked up, so
  // these cases dial nothing real and send a credential nowhere.
  add('the host, with no port written', `${scheme}//${credentials}${SECRET}/app`, 'taken')
  add('the host, with no port and no path written', `${scheme}//${credentials}${SECRET}`, 'taken')
  // An IPv6 address is written in brackets in a URL and in a target, and dialed without them.
  // This one is the machine's own, where nothing listens on the port.
  add('the path, on an IPv6 host', `${scheme}//${credentials}[::1]:${port}/${SECRET}`, 'taken')
  add(
    'the path, on an IPv6 host with no brackets',
    `${scheme}//${credentials}::1:${port}/${SECRET}`,
    'refused',
  )
  add('the password before a host that is none', `${scheme}//u:${SECRET}@[bad/app`, 'refused')
  // A port with a zero before it is the same port, and --target names it as the driver dials it.
  add(
    'a port written with a zero before it',
    `${scheme}//${credentials}${SECRET}:0443/app`,
    'taken',
  )
  add('the port', `${scheme}//${credentials}127.0.0.1:${SECRET}/app`, 'refused')
  add('the port', `${scheme}//${credentials}127.0.0.1:1${SECRET}/app`, 'refused')
  add('the port', `${scheme}//${credentials}127.0.0.1:${DIGITS}${SECRET}/app`, 'refused')
  add('the path', `${base}/${SECRET}`, 'taken')
  add('the path', `${base}/app%zz${SECRET}`, 'refused')
  for (const space of SPACES) {
    const after = `followed by ${JSON.stringify(space)}`
    add(`the path, ${after}`, `${base}/${SECRET}${space}`, 'refused')
    add(
      `the host, with a port ${after}`,
      `${scheme}//${credentials}${SECRET}:${port}${space}`,
      'refused',
    )
    add(
      `the host, with a port ${after} and a path`,
      `${scheme}//${credentials}${SECRET}:${port}${space}/app`,
      'refused',
    )
  }
  add('a query name', `${base}/app?${SECRET}=1`, 'refused')
  add('a query name', `${base}/app?${SECRET}`, 'refused')
  for (const { name, values, outside, on } of dialect.listed) {
    const [value = ''] = values
    const listedHere: Answer = on === undefined || on.includes(scheme) ? 'taken' : 'refused'
    for (const each of values) {
      add(
        `the path, with ${name} written as ${each}`,
        `${base}/${SECRET}?${name}=${each}`,
        listedHere,
      )
    }
    add(
      `the path, with ${name} written as ${outside}, which is outside its list`,
      `${base}/${SECRET}?${name}=${outside}`,
      'refused',
    )
    add('a query name', `${base}/app?${name}=${value}&${SECRET}=1`, 'refused')
    add(`the value of ${name}`, `${base}/app?${name}=${SECRET}`, 'refused')
    add(`${name} written twice`, `${base}/app?${name}=${value}&${name}=${SECRET}`, 'refused')
    add('the fragment', `${base}/app?${name}=${value}#${SECRET}`, 'refused')
  }
  for (const name of dialect.free) {
    add(`the value of ${name}`, `${base}/app?${name}=${SECRET}`, 'taken')
    add(`${name} written twice`, `${base}/app?${name}=a&${name}=${SECRET}`, 'refused')
  }
  const taken = new Set([...dialect.free, ...dialect.listed.map(({ name }) => name)])
  for (const name of DRIVER_MEMBERS.filter((member) => !taken.has(member))) {
    add(
      `the value of ${name}, which this store does not take`,
      `${base}/app?${name}=${SECRET}`,
      'refused',
    )
  }
  add('the fragment', `${base}/app#${SECRET}`, 'refused')
  if (dialect.token) {
    add('the token', `${base}/app`, 'taken', SECRET)
    add('the token, given twice', `${base}/app?authToken=${SECRET}`, 'refused', SECRET)
  } else {
    add('the token', `${base}/app`, 'refused', SECRET)
  }
  return cases
}

/** One line for each case that broke the rule, and how many URLs a command answered each way. */
interface Swept {
  readonly broken: readonly string[]
  readonly taken: number
  readonly refused: number
}

async function sweep(cases: readonly SweepCase[], run: Runner): Promise<Swept> {
  const broken: string[] = []
  let taken = 0
  let refused = 0
  for (const testCase of cases) {
    const { answer, problems } = await serverProblems(testCase, run)
    if (answer === 'taken') taken++
    if (answer === 'refused') refused++
    if (problems.length > 0) {
      broken.push(`${testCase.position}: ${JSON.stringify(testCase.url)}: ${problems.join('; ')}`)
    }
  }
  return { broken, taken, refused }
}

/** Sweeps one store's schemes in process. `marker` names the mutation a broken case answers. */
async function sweepsClean(dialect: ServerDialect, marker: string): Promise<void> {
  const port = await closedPort()
  const cases = dialect.schemes.flatMap((scheme) => serverCases(dialect, scheme, port))
  const swept = await sweep(cases, inProcess)
  expect(swept.broken, marker).toEqual([])
  // The sweep did something: on each scheme a command took some URLs and refused others.
  expect(swept.taken).toBeGreaterThanOrEqual(8 * dialect.schemes.length)
  expect(swept.refused).toBeGreaterThanOrEqual(50 * dialect.schemes.length)
}

describe('the sweep of a secret through every position of a store URL', () => {
  // One case for each store, each with a title of its own, so a failure names its store.
  it('PostgreSQL: a secret in any position prints in no stream, and every connection goes to the host --target names', async () => {
    await sweepsClean(POSTGRESQL, 'mutation-verdict:behavior:cli-url-sweep-postgresql')
  }, 240_000)

  it('MySQL: a secret in any position prints in no stream, and every connection goes to the host --target names', async () => {
    await sweepsClean(MYSQL, 'mutation-verdict:behavior:cli-url-sweep-mysql')
  }, 240_000)

  it('libSQL: a secret in any position prints in no stream, and every connection goes to the host --target names', async () => {
    await sweepsClean(LIBSQL, 'mutation-verdict:behavior:cli-url-sweep-libsql')
  }, 240_000)

  it('a libSQL file: a secret outside the path is refused, and a write creates the file --target names and no other', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'durablerun-url-sweep-'))
    const at = (name: string): string => `file:${dir}/${name}`
    const cases: readonly SweepCase[] = [
      { position: 'the host', url: `file://${SECRET}/db.sqlite`, expect: 'refused' },
      { position: 'the host', url: `file://${SECRET}${dir}/db.sqlite`, expect: 'refused' },
      { position: 'a query name', url: `${at('db.sqlite')}?${SECRET}=1`, expect: 'refused' },
      { position: 'a query value', url: `${at('db.sqlite')}?mode=${SECRET}`, expect: 'refused' },
      { position: 'a query value', url: `${at('db.sqlite')}?cache=${SECRET}`, expect: 'refused' },
      { position: 'the fragment', url: `${at('db.sqlite')}#${SECRET}`, expect: 'refused' },
      { position: 'the path', url: at(`a%zz${SECRET}`), expect: 'refused' },
      { position: 'the path', url: at(`:memory:${SECRET}`), expect: 'refused' },
      { position: 'a query value', url: `file::memory:?cache=${SECRET}`, expect: 'refused' },
      { position: 'a query name', url: `file::memory:?${SECRET}=1`, expect: 'refused' },
      { position: 'the fragment', url: `file::memory:#${SECRET}`, expect: 'refused' },
      { position: 'after :memory:', url: `:memory:${SECRET}`, expect: 'refused' },
      { position: 'after :memory:', url: `:memory:?${SECRET}`, expect: 'refused' },
      { position: 'the path', url: at(`${SECRET}.db`), expect: 'taken' },
      { position: 'the path', url: `FILE://${dir}/${SECRET}-2.db`, expect: 'taken' },
      { position: 'the path', url: at(`${SECRET}%203.db`), expect: 'taken' },
    ]
    const broken: string[] = []
    const created: string[] = []
    try {
      for (const testCase of cases) {
        const problems: string[] = []
        const { seen: probeSeen, target } = await probe(testCase, inProcess, problems)
        const read = await inProcess(testCase, READ)
        const afterRead = readdirSync(dir).filter((name) => !created.includes(name))
        if (afterRead.length > 0) problems.push('a read created a file')
        const [migrate = PROBE] = writesTo(target ?? 'sweep-elsewhere')
        const write = await inProcess(testCase, migrate)
        const runs: [readonly string[], Seen][] = [
          [PROBE, probeSeen],
          [READ, read],
          [migrate, write],
        ]
        for (const [argv, seen] of runs) {
          problems.push(...printedProblems(argv, seen, target))
          if (seen.dials.length > 0) problems.push(`${argv.join(' ')} dialed ${named(seen.dials)}`)
        }
        const made = readdirSync(dir).filter((name) => !created.includes(name))
        created.push(...made)
        if (target === undefined) {
          if (read.exit !== EXIT_USAGE || write.exit !== EXIT_USAGE) {
            problems.push(`exits ${read.exit} and ${write.exit} for a refused URL`)
          }
          if (made.length > 0) problems.push('a refused URL created a file')
        } else {
          if (read.exit !== EXIT_SCHEMA) problems.push(`the read exits ${read.exit}`)
          if (write.exit !== 0) problems.push(`the write exits ${write.exit}`)
          // The file the client made is the one --target names, and it made no other.
          if (!existsSync(target)) problems.push('the write made no file where --target names')
          const strays = made.filter((name) => !join(dir, name).startsWith(target))
          if (strays.length > 0) problems.push('the write made a file --target does not name')
        }
        if (problems.length > 0) {
          broken.push(
            `${testCase.position}: ${JSON.stringify(testCase.url)}: ${problems.join('; ')}`,
          )
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
    expect(broken, 'mutation-verdict:behavior:cli-url-sweep-libsql-file').toEqual([])
    expect(created.length).toBeGreaterThanOrEqual(3)
  }, 120_000)

  it('the bin as a child process holds the same, on a sample of each store', async () => {
    const SAMPLED: ReadonlySet<string> = new Set([
      'the password',
      'the host',
      'a query name',
      'a form with no //',
    ])
    const port = await closedPort()
    const sample = SERVERS.flatMap((dialect) => {
      const cases = serverCases(dialect, dialect.schemes[0] ?? '', port)
      return [...SAMPLED].flatMap((position) => {
        const first = cases.find((testCase) => testCase.position === position)
        return first === undefined ? [] : [first]
      })
    })
    expect(sample).toHaveLength(SERVERS.length * SAMPLED.size)
    const swept = await sweep(sample, asChild)
    expect(swept.broken).toEqual([])
    expect(swept.taken).toBeGreaterThanOrEqual(4)
    expect(swept.refused).toBeGreaterThanOrEqual(6)
  }, 300_000)

  it('PostgreSQL: with no port in the URL the bin dials the host the URL names at 5432, whatever host and port its environment names', async () => {
    // The driver takes a host and a port from PGHOST and PGPORT when its configuration
    // leaves them out. The reading hands it both always, so neither variable applies to a
    // store opened by URL. The host is made up, and the dial guard refuses it before its
    // name is looked up, so the case dials nothing real and sends the password nowhere.
    const underEnvironment: SweepCase = {
      position: 'the host, with no port written, where the environment names another host and port',
      url: `postgres://u:pw@${SECRET}/app`,
      expect: 'taken',
      defaultPort: POSTGRESQL.defaultPort,
      env: { PGHOST: 'sweep-other.example', PGPORT: '6432' },
    }
    const swept = await sweep([underEnvironment], asChild)
    expect(
      swept.broken,
      'mutation-verdict:behavior:postgres-url-defaults-its-port-whatever-the-environment',
    ).toEqual([])
    expect(swept.taken).toBe(1)
  }, 120_000)
})

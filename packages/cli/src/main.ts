import {
  type CancelOptions,
  type Clock,
  type IdSource,
  MAX_RUN_ORDINAL,
  OPERATOR_LIST_CAP,
  type SpawnResult,
  type StoreFailureKind,
  type TableRows,
  type TaskFacts,
  isLiveState,
  isPortRefusal,
  isTerminalState,
  purgeWalk,
  storeFailureKind,
} from '@durablerun/core'
import {
  COMMANDS,
  type CommandSpec,
  type Invocation,
  NOT_SENT_BY_SELFTEST,
  type STORE_EXITS,
  STUCK_DEFAULT_LIMIT,
  SWEEP_DEFAULT_LIMIT,
  TICK_DEFAULT_TIMEOUT_SECONDS,
  TICK_MAX_TIMEOUT_SECONDS,
  UsageError,
  VERBS,
  type Verb,
  durationSeconds,
  parseInvocation,
  tickTimeoutSeconds,
  usage,
  wholeNumber,
} from './commands.js'
import {
  isReservedEventName,
  jsonArgument,
  liveRunOf,
  refusesAnArgumentThatPrints,
  retryForecast,
  retryRefusal,
  rollbackFacts,
  runsInAnotherQueue,
} from './drive.js'
import { EXITS, type ExitName, exitCode } from './exit.js'
import {
  CHILD_HOPS,
  DUE_GRACE_MS,
  type Diagnosis,
  type Evidence,
  type TaskOnTheWay,
  admissionOf,
  answerView,
  diagnose,
  endsByAClock,
  readUnreadableRow,
  ringClosedBy,
} from './explain.js'
import {
  BODY_MAX_BYTES,
  deploymentOrigin,
  isRoutesOwn500,
  postTick,
  routerErrorCode,
  saysTryLater,
  tickRequest,
} from './http.js'
import { corruptView, factsView, stateView, whatIsNotReadable } from './inspect.js'
import {
  type CliRetention,
  MissingDatabaseError,
  type OpenedStore,
  type SchemaWindow,
  type StoreOpener,
  type StoreReading,
  StoreUrlError,
  openStore,
  readStore,
} from './open-store.js'
import { keptView, limitOf, policyOf, policyView, unitView } from './purge.js'
import { agedLiveView, rowsListed, sizesView, statsView, stuckView } from './queue.js'
import { canonicalJson, checkpointView, humanText, resultView } from './render.js'
import { userValue } from './render.js'
import {
  SELFTEST_TASK,
  type SelftestStep,
  type StepReport,
  labelResults,
  selftestPort,
  selftestSteps,
} from './selftest.js'

/** Where the CLI writes. The bin hands it the process's streams, and a test its own. */
export interface Io {
  out(text: string): void
  err(text: string): void
}

/**
 * What the bin prints for an error nothing answered, and the exit it ends in. A foreign
 * error's message and fields can quote the store URL, its password included, so only the
 * error's name prints, beside a fixed sentence.
 */
export function reportCrash(io: Io, error: unknown): number {
  const name = error instanceof Error ? error.name : typeof error
  const shown = /^[A-Za-z_$][\w$]{0,63}$/.test(name) ? name : 'error'
  io.err(
    `durablerun: an unexpected ${shown} ended the command. Its message is not printed, because it can quote the store URL and its password. This is a defect of the CLI.\n`,
  )
  return exitCode('internal')
}

/** The bin's last catch: the exit of `body`, or of the error it threw, as reportCrash prints it. */
export async function lastCatch(io: Io, body: () => Promise<number>): Promise<number> {
  try {
    return await body()
  } catch (error) {
    return reportCrash(io, error)
  }
}

interface Printed {
  readonly view: Record<string, unknown>
  /** Human lines that replace the generic rendering of the view. */
  readonly text?: readonly string[]
}

/** An answer that exits `done`. It prints on stdout. */
interface Done extends Printed {
  readonly exit: 'done'
}

/** An exit that is not `done`. */
type NotDoneExit = Exclude<ExitName, 'done'>

/**
 * An answer that does not exit `done` says which of two things it is, and cannot be built
 * without saying. A snapshot is the view its command exists to print. It prints on stdout
 * whatever the command exits with, so the exit code alone tells a script how it ended. A
 * refusal prints on stderr, one that names a fact about the store among them: the recorded
 * schema version of a database outside the window, or the versions `migrate` would apply.
 * A command whose exit is computed says `snapshot` for every exit it has, `done` among
 * them, and `emit` reads the word only where the exit is not `done`.
 */
interface NotDone extends Printed {
  readonly exit: NotDoneExit
  readonly holds: 'snapshot' | 'refusal'
}

type Answer = Done | NotDone

interface Context {
  readonly invocation: Invocation
  readonly store: OpenedStore
  readonly reveal: boolean
  /** Writes one line to stderr now, ahead of the answer. */
  readonly note: (line: string) => void
  /** What `--target` names for the store that was opened. */
  readonly target: string
  /** The origin of the hosted deployment DURABLERUN_BASE_URL names, when it names one a token may be sent to. */
  readonly deployment: string | undefined
  /** The ids the store was handed, for a command that names something of its own. */
  readonly ids: IdSource
}

type Handler = (context: Context) => Promise<Answer>

/**
 * The CLI, with everything it touches handed in: the arguments, the environment it reads
 * DURABLERUN_STORE_URL and DURABLERUN_STORE_TOKEN from, and for `tick` DURABLERUN_BASE_URL
 * and DURABLERUN_TICK_TOKEN, the streams it writes, the ids a store takes, and the clock,
 * which `tick` alone uses, to end its wait for an answer. It answers with the exit code.
 */
export async function main(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  io: Io,
  ids: IdSource,
  clock: Clock,
  opener: StoreOpener = openStore,
): Promise<number> {
  let invocation: Invocation
  try {
    invocation = parseInvocation(argv)
  } catch (error) {
    if (!(error instanceof UsageError)) throw error
    const verb = argv[0]
    const { message, usage } = error
    return emit(io, argv.includes('--json'), verb ?? null, undefined, {
      exit: 'usage',
      holds: 'refusal',
      view: { error: { kind: 'usage', message, ...(usage === undefined ? {} : { usage }) } },
    })
  }
  const { spec } = invocation
  const json = invocation.booleans.json === true
  if (spec.verb === 'help') return emit(io, json, spec.verb, undefined, help(json))
  // `tick` opens no store: it reads nothing of DURABLERUN_STORE_URL, and sends nothing there.
  if (spec.verb === 'tick') {
    return emit(io, json, spec.verb, undefined, await tick(invocation, env, clock))
  }
  const usageAnswer = (kind: string, message: string): number =>
    emit(io, json, spec.verb, undefined, {
      exit: 'usage',
      holds: 'refusal',
      view: { error: { kind, message } },
    })
  const url = env.DURABLERUN_STORE_URL
  if (url === undefined || url === '') {
    return usageAnswer('usage', 'set DURABLERUN_STORE_URL to the store to open')
  }
  const token = env.DURABLERUN_STORE_TOKEN === '' ? undefined : env.DURABLERUN_STORE_TOKEN
  // The URL is read once, here, by the store package it names. The target a write must name
  // and the store that is opened both come from this reading.
  let reading: StoreReading
  try {
    reading = await readStore(url, token)
  } catch (error) {
    if (error instanceof StoreUrlError) return usageAnswer('usage', error.message)
    throw error
  }
  const { target } = reading
  if (spec.writes && target === '') {
    return usageAnswer(
      'target-mismatch',
      'DURABLERUN_STORE_URL names no host or file, so --target cannot name the store it opens; nothing was changed',
    )
  }
  if (spec.writes && invocation.strings.target !== target) {
    return usageAnswer(
      'target-mismatch',
      `--target must name the store DURABLERUN_STORE_URL opens, ${target}; nothing was changed`,
    )
  }
  const reveal = invocation.booleans.reveal === true
  let store: OpenedStore
  try {
    // Only `migrate` creates a database. A drive verb that named a file that is not there
    // would otherwise leave an empty database behind its refusal.
    store = await opener(reading, ids, {
      mayCreate: spec.verb === 'migrate' && invocation.booleans.yes === true,
      // `selftest` alone reads the record of what was sent, so it alone has one kept.
      keepsWhatIsSent: spec.verb === 'selftest',
    })
  } catch (error) {
    if (error instanceof StoreUrlError) return usageAnswer('usage', error.message)
    // migrate without --yes, of a file that is not there yet: every version is planned, and
    // nothing was opened or created.
    if (error instanceof MissingDatabaseError && spec.verb === 'migrate') {
      return emit(io, json, spec.verb, undefined, confirmationRequired(0, pending(0, error.window)))
    }
    return emit(io, json, spec.verb, undefined, failure(error, reveal))
  }
  let answer: Answer
  try {
    const note = (line: string): void => io.err(`${line}\n`)
    const deployment = deploymentOrigin(env.DURABLERUN_BASE_URL)
    answer = await HANDLERS[spec.verb]({
      invocation,
      store,
      reveal,
      note,
      target,
      deployment,
      ids,
    })
  } catch (error) {
    answer = failure(error, reveal)
  } finally {
    await store.close().catch(() => undefined)
  }
  return emit(io, json, spec.verb, store, answer)
}

function emit(
  io: Io,
  json: boolean,
  verb: string | null,
  store: OpenedStore | undefined,
  answer: Answer,
): number {
  const document: Record<string, unknown> = { command: verb, exit: answer.exit, ...answer.view }
  if (store !== undefined) {
    document.dialect = { scheme: store.scheme, schemaWindow: store.window }
  }
  // One rule picks the stream in text, for an answer's own lines as for its rendered view.
  const print = answer.exit === 'done' || answer.holds === 'snapshot' ? io.out : io.err
  if (json) io.out(canonicalJson(document))
  else print(answer.text === undefined ? humanText(document) : `${answer.text.join('\n')}\n`)
  return exitCode(answer.exit)
}

/**
 * What the CLI prints and exits with for each kind of store failure, keyed by core's one
 * definition of the kinds, so a kind added there fails the typecheck here until it has an
 * answer. `kind` is what the answer's error names, and `exit` the exit code's name, which
 * is one every command that opens a store declares.
 * `notReadAfterAWrite` says what a read that follows an answered write does with the
 * failure: the write stands, so an outage, a refused credential and a permanent answer are
 * each reported as a read that did not happen, under `kind`, and a schema error is thrown.
 */
export const STORE_FAILURE_ANSWERS = {
  unavailable: { kind: 'store-unavailable', exit: 'unavailable', notReadAfterAWrite: true },
  'access-refused': {
    kind: 'store-access-refused',
    exit: 'unauthorized',
    notReadAfterAWrite: true,
  },
  permanent: { kind: 'permanent-store-error', exit: 'permanent', notReadAfterAWrite: true },
  'schema-mismatch': { kind: 'schema', exit: 'schema', notReadAfterAWrite: false },
  'schema-not-initialized': { kind: 'schema', exit: 'schema', notReadAfterAWrite: false },
} as const satisfies Record<
  StoreFailureKind,
  {
    readonly kind: string
    readonly exit: (typeof STORE_EXITS)[number]
    readonly notReadAfterAWrite: boolean
  }
>

/** The kinds a store failure prints under when a read that follows an answered write meets it. */
type StoreFailureNotRead = Extract<
  (typeof STORE_FAILURE_ANSWERS)[StoreFailureKind],
  { readonly notReadAfterAWrite: true }
>['kind']

/**
 * What a failure the handler did not answer itself exits with. A store's own message can
 * quote a stored value, so it prints only with `--reveal`, and so does the message of an
 * error the CLI does not expect. A port's refusal names only what the caller passed.
 */
function failure(error: unknown, reveal: boolean): NotDone {
  const hidden = (kind: string, exit: NotDoneExit): NotDone => ({
    exit,
    holds: 'refusal',
    view: {
      error:
        reveal && error instanceof Error
          ? { kind, name: error.name, message: error.message }
          : { kind, name: error instanceof Error ? error.name : typeof error },
    },
  })
  const storeFailure = storeFailureKind(error)
  if (storeFailure !== undefined) {
    const { kind, exit } = STORE_FAILURE_ANSWERS[storeFailure]
    return hidden(kind, exit)
  }
  if (isPortRefusal(error)) {
    return {
      exit: 'refused',
      holds: 'refusal',
      view: { error: { kind: 'refused', message: error.message } },
    }
  }
  if (error instanceof MissingDatabaseError) {
    return {
      exit: 'schema',
      holds: 'refusal',
      view: { error: { kind: 'not-initialized', message: error.message } },
    }
  }
  return hidden('internal', 'internal')
}

function help(json: boolean): Answer {
  if (json) {
    return {
      exit: 'done',
      view: {
        commands: VERBS.map((verb) => {
          const { verb: name, ...entry }: CommandSpec = COMMANDS[verb]
          return { name, usage: usage(COMMANDS[verb]), ...entry }
        }),
        exits: EXITS,
        environment: {
          DURABLERUN_STORE_URL: 'the store every command but help and tick opens',
          DURABLERUN_STORE_TOKEN: "a libSQL server's token, when its URL needs one",
          DURABLERUN_BASE_URL:
            'the hosted deployment tick --url names: tick sends its token to that origin alone',
          DURABLERUN_TICK_TOKEN: "the bearer token that deployment's tick route takes",
        },
      },
    }
  }
  return {
    exit: 'done',
    view: {},
    text: [
      'usage: pnpm cli <command> ...',
      '',
      ...VERBS.map((verb) => `  ${usage(COMMANDS[verb])}\n      ${COMMANDS[verb].summary}`),
      '',
      'The store is DURABLERUN_STORE_URL, with DURABLERUN_STORE_TOKEN for a libSQL server.',
      'tick opens no store: it posts to the origin of DURABLERUN_BASE_URL, with DURABLERUN_TICK_TOKEN.',
      'A write names its store again with --target, and emit, cancel and retry change nothing without --yes.',
      'purge deletes nothing without --execute.',
      'selftest spawns two tasks and emits one event in a queue of its own, which must hold nothing.',
      'Values users wrote print as their length and sha256 unless --reveal.',
      '',
      'exit codes:',
      ...EXITS.map((exit) => `  ${exit.code} ${exit.name}: ${exit.meaning}`),
    ],
  }
}

/** Why a database's recorded schema version is one the store's reads do not accept, or null. */
function windowProblem(version: number, window: SchemaWindow): string | null {
  if (version === 0) return 'the database is not initialized; migrate initializes it'
  if (version > window.newest) {
    return `the schema is recorded at version ${version}, and this build reads versions ${window.oldest} to ${window.newest}: a newer build migrated this database, so use that build or a later one`
  }
  if (version < window.oldest) {
    return `the schema is recorded at version ${version}, and this build reads versions ${window.oldest} to ${window.newest}: migrate it first`
  }
  return null
}

/** The recorded schema version when the store's reads accept it, or the answer that refuses. */
async function readableVersion(store: OpenedStore): Promise<number | Answer> {
  const version = await store.admin.schemaVersion()
  const problem = windowProblem(version, store.window)
  if (problem === null) return version
  return {
    exit: 'schema',
    holds: 'refusal',
    view: { recordedSchemaVersion: version, error: { kind: 'schema', message: problem } },
  }
}

const doctor: Handler = async ({ invocation, store }) => {
  const queue = invocation.strings.queue
  const version = await readableVersion(store)
  if (typeof version !== 'number') return { ...version, view: { queue, ...version.view } }
  return {
    exit: 'done',
    view: {
      queue,
      buildSchemaVersion: store.window.newest,
      recordedSchemaVersion: version,
      databaseNowEpochMs: await store.admin.nowEpochMs(),
    },
  }
}

/** The versions this build has after `from`, in order. */
function pending(from: number, window: SchemaWindow): number[] {
  const plan: number[] = []
  for (let version = from + 1; version <= window.newest; version++) plan.push(version)
  return plan
}

/** The versions of `plan` a database recorded at version `to` holds. */
function appliedBy(plan: readonly number[], to: number): number[] {
  return plan.filter((version) => version <= to)
}

/** migrate's answer without --yes: the versions it would apply, and nothing changed. */
function confirmationRequired(from: number, plan: readonly number[]): Answer {
  return {
    exit: 'usage',
    holds: 'refusal',
    view: {
      from,
      wouldApply: plan,
      error: {
        kind: 'confirmation-required',
        message: `migrate would apply versions ${plan.join(', ')}; run it again with --yes. Nothing was changed`,
      },
    },
  }
}

const migrate: Handler = async ({ invocation, store, reveal, note }) => {
  const from = await store.admin.schemaVersion()
  if (from > store.window.newest) {
    const problem = windowProblem(from, store.window)
    return {
      exit: 'schema',
      holds: 'refusal',
      view: { recordedSchemaVersion: from, error: { kind: 'schema', message: problem } },
    }
  }
  const plan = pending(from, store.window)
  if (plan.length === 0) {
    return {
      exit: 'done',
      view: { from, to: from, applied: [] },
      text: [`the schema is at version ${from}, the newest this build has; nothing to apply`],
    }
  }
  // A database that was never initialized holds no rows for a version to hold up.
  for (const version of from === 0 ? [] : plan) {
    const warning = store.notes[version]
    if (warning !== undefined) note(`warning: ${warning}`)
  }
  if (invocation.booleans.yes !== true) return confirmationRequired(from, plan)
  try {
    await store.admin.migrate()
  } catch (error) {
    // A migration that fails partway on a store that writes one version at a time leaves the
    // versions before it applied, and says which, with the version now recorded.
    const failed = failure(error, reveal)
    const to = await store.admin.schemaVersion().catch(() => null)
    const applied = to === null ? null : appliedBy(plan, to)
    return { ...failed, view: { from, to, applied, ...failed.view } }
  }
  const to = await store.admin.schemaVersion()
  const applied = appliedBy(plan, to)
  return {
    exit: 'done',
    view: { from, to, applied },
    text: applied.map((version) => `applied version ${version}`),
  }
}

/** The refusal of a flag's value, which the parser took as text. Nothing was read. */
const flagRefused = (message: string): Answer => ({
  exit: 'usage',
  holds: 'refusal',
  view: { error: { kind: 'usage', message } },
})

const result: Handler = async (context) => {
  const found = await readTask(context)
  if ('exit' in found) return found
  const { queue, taskId } = found
  if ('unreadable' in found) {
    return unreadable({ queue, taskId, state: 'unreadable' }, found.unreadable, context.reveal)
  }
  return { exit: 'done', view: { queue, taskId, ...resultView(found.result, context.reveal) } }
}

const checkpoints: Handler = async (context) => {
  const { invocation, store, reveal } = context
  const shown = invocation.strings.attempt
  const asked = shown === undefined ? undefined : wholeNumber(shown, MAX_RUN_ORDINAL)
  if (asked === null) {
    return flagRefused(`--attempt takes a whole number from 1 to ${MAX_RUN_ORDINAL}`)
  }
  const found = await readTask(context)
  if ('exit' in found) return found
  const { queue, taskId } = found
  const attempt = asked ?? MAX_RUN_ORDINAL
  const view = { queue, taskId, attempt: asked ?? null }
  const rows = await decoded(() => store.scheduler.getCheckpoints(queue, taskId, attempt))
  if ('refused' in rows) {
    return unreadable({ ...view, checkpoints: 'unreadable' }, rows.refused, reveal)
  }
  return {
    exit: 'done',
    view: { ...view, checkpoints: rows.value.map((row) => checkpointView(row, reveal)) },
  }
}

/**
 * A stored row the store's decoders refused, which exits `unreadable`. Its reason names what
 * was refused and can quote a value the row holds, so it prints only with --reveal.
 */
function unreadable(view: Record<string, unknown>, reason: string, reveal: boolean): Answer {
  return { exit: 'unreadable', holds: 'refusal', view: reveal ? { ...view, reason } : view }
}

/**
 * A stored row the store's own decoders refused. They refuse with RangeError, and a port's
 * refusal of what the caller passed is a RangeError too, so that is told apart first.
 */
function isUnreadableRow(error: unknown): error is RangeError {
  return error instanceof RangeError && !isPortRefusal(error)
}

/**
 * What a read through the store's decoders answered, or the words they refused a stored row
 * with. Every other error is thrown.
 */
async function decoded<T>(
  read: () => Promise<T>,
): Promise<{ readonly value: T } | { readonly refused: string }> {
  try {
    return { value: await read() }
  } catch (error) {
    if (!isUnreadableRow(error)) throw error
    return { refused: error.message }
  }
}

/**
 * A read that follows a write the store has answered: what it read, or why it read nothing.
 * The write stands whatever the read meets. So an outage, a refused credential, a permanent
 * error of the store, a row the decoders refuse and a row that is gone are each an answer
 * here, and none of the five fails the command: its caller is told what the write did, and
 * that the read did not happen. Nothing of the error is kept, because a store's message can
 * quote a stored value. Every other error is thrown, and it fails the command after the
 * write with the exit a failure of its kind has anywhere: `schema` for a schema the command
 * does not read, and `internal` for an error no rule names. That answer does not say what
 * the write did. The same command run again finds the write made.
 */
async function readBack<T>(
  read: () => Promise<T | null>,
): Promise<
  { readonly value: T } | { readonly notRead: 'not-found' | StoreFailureNotRead | 'unreadable' }
> {
  try {
    const value = await read()
    return value === null ? { notRead: 'not-found' } : { value }
  } catch (error) {
    const storeFailure = storeFailureKind(error)
    if (storeFailure !== undefined) {
      const answer = STORE_FAILURE_ANSWERS[storeFailure]
      if (answer.notReadAfterAWrite) return { notRead: answer.kind }
    }
    if (isUnreadableRow(error)) return { notRead: 'unreadable' }
    throw error
  }
}

type TaskResult = NonNullable<Awaited<ReturnType<OpenedStore['scheduler']['getTaskResult']>>>
type ReadTask = { readonly queue: string; readonly taskId: string } & (
  | { readonly result: TaskResult }
  | { readonly unreadable: string }
)

/**
 * The task a command names, read after the schema window is checked, through the store's
 * own decoders. A task that does not exist, or a schema outside the window, answers with the
 * exit that says so, and a row the decoders refuse is shown as unreadable.
 */
async function readTask({ invocation, store }: Context): Promise<ReadTask | Answer> {
  const queue = invocation.strings.queue ?? ''
  const taskId = invocation.args.taskId ?? ''
  const version = await readableVersion(store)
  if (typeof version !== 'number') return { ...version, view: { queue, taskId, ...version.view } }
  const found = await decoded(() => store.scheduler.getTaskResult(queue, taskId))
  if ('refused' in found) return { queue, taskId, unreadable: found.refused }
  return found.value === null ? noSuchTask(queue, taskId) : { queue, taskId, result: found.value }
}

/** The answer for a task the queue does not hold. `message` quotes no value a user wrote. */
function notFound(view: Record<string, unknown>, message: string): Answer {
  return {
    exit: 'not-found',
    holds: 'refusal',
    view: { ...view, error: { kind: 'not-found', message } },
  }
}

/** The answer for a task id the queue holds no task under. A task id prints. */
function noSuchTask(queue: string, taskId: string): Answer {
  return notFound({ queue, taskId }, `no task ${taskId} in queue ${queue}`)
}

/**
 * The same answer from `retry`, which names a task that failed: a failed task that is not
 * there may have been purged, and the answer says so. No row says which, because a purge
 * leaves nothing of a unit behind.
 */
function noTaskToRevive(queue: string, taskId: string): Answer {
  return notFound(
    { queue, taskId },
    `no task ${taskId} in queue ${queue}: it was never there, or it ended and a purge retained it out`,
  )
}

/** The task a command names, and whether it was named by the key it was spawned under. */
interface NamedTask {
  readonly queue: string
  readonly taskId: string
  readonly byKey: boolean
}

/**
 * The answer for a named task that the read of it does not find. A command that takes a
 * key reads twice, the task's id by its key and then the task. A task its key found and
 * the next read does not is gone as of that read, and the answer says so, with the id the
 * key found. Why it is gone no read says: the engine deletes a task only by a purge, so it
 * may have been retained out, and a database edited or restored between the two reads
 * shows the same. The answer claims no more than `retry`'s does of a task that is not
 * there. A key that names no task is answered by the first read and never reaches this.
 * A task named by its id that is not there is answered as it always was: no read says
 * whether it ever existed.
 */
function taskNotThere({ queue, taskId, byKey }: NamedTask): Answer {
  if (byKey) {
    return notFound(
      { queue, taskId },
      `the idempotency key named task ${taskId} in queue ${queue}, and the task is gone as of the next read: it may have been retained out`,
    )
  }
  return noSuchTask(queue, taskId)
}

/**
 * The task a command names by its id or by the idempotency key it was spawned under, read
 * after the schema window is checked, or the answer that refuses.
 */
async function namedTask({ invocation, store }: Context): Promise<NamedTask | Answer> {
  const queue = invocation.strings.queue ?? ''
  const key = invocation.strings.key
  const version = await readableVersion(store)
  if (typeof version !== 'number') return { ...version, view: { queue, ...version.view } }
  const taskId =
    key === undefined
      ? (invocation.args.taskId ?? '')
      : await store.operator.taskIdByKey(queue, key)
  if (taskId === null) {
    // The key is a value a user wrote, so the answer does not quote it.
    return notFound({ queue }, `no task in queue ${queue} was spawned under that idempotency key`)
  }
  return { queue, taskId, byKey: key !== undefined }
}

/**
 * One snapshot of a task, named by its id or by the idempotency key it was spawned under.
 * The facts print whole whatever they hold, on stdout. A row the decoders refuse, an
 * integer outside its bounds, or a state or status that is not the engine's own is printed
 * where it stands and the command exits `unreadable`, so a script does not read a corrupt
 * row as a clean answer. `notReadable` names each such thing by its field and the ids of
 * its row, as `explain` does, and the exit is read from that list.
 */
const inspect: Handler = async (context) => {
  const named = await namedTask(context)
  if ('exit' in named) return named
  const { queue, taskId } = named
  const { store, reveal } = context
  const facts = await store.operator.taskFacts(queue, taskId)
  if (facts === null) return taskNotThere(named)
  // The outcome is rendered as `result` renders it, a refused row included.
  const outcome =
    'result' in facts.outcome
      ? resultView(facts.outcome.result, reveal)
      : unreadable({ state: 'unreadable' }, facts.outcome.refused, reveal).view
  const notReadable = whatIsNotReadable(facts)
  return {
    exit: notReadable.length === 0 ? 'done' : 'unreadable',
    holds: 'snapshot',
    view: { queue, taskId, ...factsView(facts, outcome, reveal), notReadable },
  }
}

/** How many checkpoints a task has committed, or that a row of them is one the decoders refuse. */
async function checkpointCount(
  store: Pick<OpenedStore, 'scheduler'>,
  queue: string,
  taskId: string,
): Promise<number | 'unreadable'> {
  const rows = await decoded(() => store.scheduler.getCheckpoints(queue, taskId, MAX_RUN_ORDINAL))
  return 'refused' in rows ? 'unreadable' : rows.value.length
}

/**
 * One task's facts and what `diagnose` says of them, or null for a task the queue does not
 * hold. `diagnose` names the evidence a cause turns on, and it is read here and handed
 * back: the task's checkpoints, the waits on the event it awaits, or the child the task
 * awaits, which is diagnosed the same way. A child that is already on the way, the task itself among them, closes a ring and is
 * not read again, and the evidence says whether a clock of any task of the ring ends its
 * wait. A task that is CHILD_HOPS awaits from the one named has its own child
 * left unread, so a chain of awaits costs a bounded number of reads. When a deadline, a wake
 * or the end of a lease passes between the read of the facts and the read of the guards,
 * the facts are read again, once, and the answer is of them.
 */
export async function explained(
  store: Pick<OpenedStore, 'operator' | 'scheduler'>,
  queue: string,
  taskId: string,
  onTheWay: readonly TaskOnTheWay[] = [],
  factsReadAgain = false,
): Promise<{ readonly facts: TaskFacts; readonly diagnosis: Diagnosis } | null> {
  const facts = await store.operator.taskFacts(queue, taskId)
  if (facts === null) return null
  const hop = onTheWay.length
  const path = [...onTheWay, { taskId, endsByAClock: endsByAClock(facts) }]
  let evidence: Evidence = {}
  for (;;) {
    const asked = diagnose(facts, evidence)
    if (!('needs' in asked)) return { facts, diagnosis: asked }
    if (asked.needs in evidence) throw new Error(`diagnose asked for ${asked.needs} twice`)
    const ring = asked.needs === 'child' ? ringClosedBy(path, asked.taskId) : null
    if (asked.needs === 'checkpoints') {
      evidence = { ...evidence, checkpoints: await checkpointCount(store, queue, taskId) }
    } else if (asked.needs === 'waiters') {
      const waiters = await store.operator.eventWaiters(queue, asked.eventName)
      evidence = { ...evidence, waiters }
    } else if (asked.needs === 'admission') {
      const read = await store.operator.taskAdmission(queue, taskId)
      const admission = admissionOf(facts, read)
      // No row moved, and the facts are of an instant before the one that passed. Read
      // again, they answer for themselves. A second instant that passes is taken as a row
      // that moved, so the command reads a task's facts at most twice for this.
      if (admission === 'clock-passed' && !factsReadAgain) {
        return explained(store, queue, taskId, onTheWay, true)
      }
      evidence = { ...evidence, admission: admission === 'clock-passed' ? 'moved' : admission }
    } else if (ring !== null) {
      evidence = { ...evidence, child: ring }
    } else if (hop === CHILD_HOPS) {
      evidence = { ...evidence, child: 'not-followed' }
    } else {
      const child = await explained(store, queue, asked.taskId, path)
      evidence = { ...evidence, child: child?.diagnosis ?? 'absent' }
    }
  }
}

/**
 * Why a task is where it is: one cause from the closed table, a verdict, and the facts
 * behind it, on stdout whatever the command exits with. A task that is not there has no
 * such answer, and prints on stderr in text. A verdict is not an exit code. The
 * command exits `done` for every task it could read, and `unreadable` when a row it read,
 * the task's or that of a child it followed, is one `inspect` exits `unreadable` for, when
 * a wait of another task on the awaited event is not readable, or when the decoders refuse
 * a checkpoint row it asked for.
 */
const explain: Handler = async (context) => {
  const named = await namedTask(context)
  if ('exit' in named) return named
  const { queue, taskId } = named
  const found = await explained(context.store, queue, taskId)
  if (found === null) return taskNotThere(named)
  const { facts, diagnosis } = found
  return {
    exit: readUnreadableRow(diagnosis) ? 'unreadable' : 'done',
    holds: 'snapshot',
    view: {
      queue,
      ...answerView(diagnosis, { queue, target: context.target, url: context.deployment }),
      databaseNowEpochMs: facts.nowMs,
      fakeClock: facts.fakeClock,
      // An ended task's outcome, rendered as `result` renders it.
      ...(isTerminalState(facts.task.state) && 'result' in facts.outcome
        ? { outcome: resultView(facts.outcome.result, context.reveal) }
        : {}),
    },
  }
}

/**
 * The queue a command names, once the schema window admits the database, or the answer that
 * refuses. A drive verb is held to the same window as a read: on a database at each version
 * of it, the verb leaves what its port call leaves there, which a test holds.
 */
async function readableQueue({ invocation, store }: Context): Promise<string | Answer> {
  const queue = invocation.strings.queue ?? ''
  const version = await readableVersion(store)
  return typeof version === 'number' ? queue : { ...version, view: { queue, ...version.view } }
}

const durationRefused = (flag: string): Answer =>
  flagRefused(
    `--${flag} takes a whole number and a unit, s, m, h or d, as in 90s or 2m, of at most 100 years`,
  )

/**
 * What a move of the driver is owed to in one queue, and has been for at least the grace,
 * on stdout whatever the command exits with. With `--older-than` it also lists the live
 * tasks enqueued at least that long ago, which is an age and no lateness. Listing a row is
 * not a failure: the command exits `done` unless it was asked to fail on one, and then a
 * row of any list it printed counts. It exits `unreadable` when a row it read holds an
 * instant that is not readable, which it lists all the same, and that exit comes before
 * `found`, so a script never takes a report with a corrupt row for a count.
 */
const stuck: Handler = async (context) => {
  const { strings, booleans } = context.invocation
  const graceSeconds =
    strings.grace === undefined ? DUE_GRACE_MS / 1000 : durationSeconds(strings.grace)
  if (graceSeconds === null) return durationRefused('grace')
  const asked = strings['older-than']
  const olderThanSeconds = asked === undefined ? undefined : durationSeconds(asked)
  if (olderThanSeconds === null) return durationRefused('older-than')
  const limit =
    strings.limit === undefined
      ? STUCK_DEFAULT_LIMIT
      : wholeNumber(strings.limit, OPERATOR_LIST_CAP)
  if (limit === null) {
    return flagRefused(`--limit takes a whole number from 1 to ${OPERATOR_LIST_CAP}`)
  }
  const queue = await readableQueue(context)
  if (typeof queue !== 'string') return queue
  const { operator } = context.store
  const owed = await operator.stuckRuns(queue, { graceSeconds, limit })
  const aged =
    olderThanSeconds === undefined
      ? undefined
      : await operator.agedTasks(queue, { olderThanSeconds, limit })
  const listed = rowsListed(owed) + (aged?.tasks.rows.length ?? 0)
  const notReadable = owed.corrupt.length + (aged?.corrupt.length ?? 0)
  const found = booleans['fail-if-any'] === true && listed > 0
  return {
    exit: notReadable > 0 ? 'unreadable' : found ? 'found' : 'done',
    holds: 'snapshot',
    view: {
      queue,
      graceSeconds,
      limit,
      listed,
      ...stuckView(owed),
      ...(aged === undefined || olderThanSeconds === undefined
        ? {}
        : { agedLive: agedLiveView(aged, olderThanSeconds) }),
    },
  }
}

/**
 * A queue's gauges and a lag, a headroom, an instant and an age at its head, on stdout
 * whatever the command exits with. It exits `unreadable` when a row it counted holds an instant that is not readable.
 */
const stats: Handler = async (context) => {
  const queue = await readableQueue(context)
  if (typeof queue !== 'string') return queue
  const status = await context.store.operator.queueStatus(queue)
  return {
    exit: status.corrupt.length > 0 ? 'unreadable' : 'done',
    holds: 'snapshot',
    view: { queue, ...statsView(status) },
  }
}

/** How many rows of each table a queue holds. */
const sizes: Handler = async (context) => {
  const queue = await readableQueue(context)
  if (typeof queue !== 'string') return queue
  return {
    exit: 'done',
    view: { queue, ...sizesView(await context.store.operator.tableRows(queue)) },
  }
}

/** The refusal of a write that was not confirmed: what it would do, and that nothing was changed. */
const notConfirmed = (view: Record<string, unknown>, message: string): Answer => ({
  exit: 'usage',
  holds: 'refusal',
  view: { ...view, error: { kind: 'confirmation-required', message } },
})

/**
 * Spawn a task under an idempotency key. It is the store's `spawn` and nothing else. The
 * key is required, so the command run again after a lost answer finds the task the first
 * run made and makes no second one, and says so with `created: false`. The task it found
 * is then read for the name it is stored under, which prints beside whether it is the name
 * this call passed. Its stored parameters are not compared, and the answer says so: no
 * read selects a task's parameters. The spawn has answered by then, so that read goes
 * through `readBack`. When the store is unavailable, refuses its credential or answers a
 * permanent error, the row is one a read refuses, or the task is gone, the answer is still
 * `created: false` with the task's id: `taskNameMatches` is `null`, which says neither a
 * match nor a mismatch, and `storedTaskNotRead` says why. Any other error of that read
 * fails the command, as `readBack` says.
 */
const enqueue: Handler = async (context) => {
  const { invocation, store, reveal } = context
  const params = jsonArgument(invocation.strings.params)
  if ('refused' in params) return flagRefused(`--params ${params.refused}`)
  const taskName = invocation.args.taskName ?? ''
  if (taskName === '') {
    return flagRefused(
      'enqueue takes a task name that is not empty: no handler is registered under an empty name',
    )
  }
  const queue = await readableQueue(context)
  if (typeof queue !== 'string') return queue
  const key = invocation.strings.key ?? ''
  const named = {
    queue,
    taskName,
    idempotencyKey: userValue(key, reveal),
    params: userValue(params.json, reveal),
  }
  let found: SpawnResult
  try {
    const spawned = await store.scheduler.spawn(queue, taskName, params.json, {
      idempotencyKey: key,
    })
    found = spawned
  } catch (error) {
    // A port's refusal names what the caller passed. The words print when the refusal is of
    // the queue or the task name, whose names print everywhere. Any other refusal may quote
    // the key, so its words print only with --reveal.
    if (!isPortRefusal(error) || reveal || refusesAnArgumentThatPrints(queue, taskName)) {
      throw error
    }
    return {
      exit: 'refused',
      holds: 'refusal',
      view: {
        ...named,
        error: {
          kind: 'refused',
          name: error.name,
          message:
            'the store refused the call, and its words may quote the idempotency key: run it again with --reveal to print them. Nothing was changed',
        },
      },
    }
  }
  const view = { ...named, taskId: found.taskId, runId: found.runId, created: found.created }
  if (found.created) return { exit: 'done', view }
  // The key found a task another call made, under the name and the parameters that call
  // passed. The name and the parameters above are this call's.
  const stored = await readBack(() => store.operator.taskFacts(queue, found.taskId))
  if ('notRead' in stored) {
    return {
      exit: 'done',
      view: {
        ...view,
        storedTaskName: null,
        taskNameMatches: null,
        storedTaskNotRead: stored.notRead,
        storedParams: 'not-compared',
      },
    }
  }
  const storedTaskName = stored.value.task.taskName
  return {
    exit: 'done',
    view: {
      ...view,
      storedTaskName,
      taskNameMatches: storedTaskName === taskName,
      storedParams: 'not-compared',
    },
  }
}

/**
 * Emit an event. It is the store's `emitEvent` and nothing else: the first emit's payload
 * stands, and a later one changes no payload. The answer says which this call was, from the
 * event's state read before the write and its stored payload read after: `created`, or
 * `already-emitted` with the digest of the payload the event holds. That payload's text is
 * never printed, `--reveal` or not.
 */
const emitEvent: Handler = async (context) => {
  const { invocation, store, reveal } = context
  const eventName = invocation.args.eventName ?? ''
  const payload = jsonArgument(invocation.strings.payload)
  if ('refused' in payload) return flagRefused(`--payload ${payload.refused}`)
  if (isReservedEventName(eventName)) {
    return {
      exit: 'refused',
      holds: 'refusal',
      view: {
        event: eventName,
        error: {
          kind: 'reserved-name',
          message: `the event name ${eventName} is reserved: names that start with $ belong to the engine. Nothing was sent`,
        },
      },
    }
  }
  const queue = await readableQueue(context)
  if (typeof queue !== 'string') return queue
  const before = await store.operator.eventState(queue, eventName)
  const waiting = await store.operator.eventWaiters(queue, eventName)
  const named = {
    queue,
    event: eventName,
    payload: userValue(payload.json, reveal),
    // The waits registered on the event as of the read before the write: what a first emit wakes.
    waitersBefore: waiting.waiters.rows.length,
    moreWaiters: waiting.waiters.atLeast,
  }
  if (invocation.booleans.yes !== true) {
    return notConfirmed(
      { ...named, exists: before.exists, emittedAtMs: before.emittedAtMs },
      before.exists
        ? `the event ${eventName} exists as of this read, and its first emit's payload stands: emit would change no payload. Run it again with --yes to be told that payload's digest. Nothing was changed`
        : `emit would create the event ${eventName} and wake the waits registered on it, ${named.waitersBefore} as of this read; run it again with --yes. Nothing was changed`,
    )
  }
  const sent = await decoded(() => store.scheduler.emitEvent(queue, eventName, payload.json))
  if ('refused' in sent) {
    return unreadable({ ...named, storedPayload: 'unreadable' }, sent.refused, reveal)
  }
  const stored = await store.operator.eventPayload(queue, eventName)
  if (!stored.exists) throw new Error('the event an emit answered for is not there')
  if (stored.payloadJson === null) {
    return unreadable(
      { ...named, storedPayload: 'unreadable' },
      `the stored payload is ${stored.stored}, not text`,
      reveal,
    )
  }
  const payloadMatches = stored.payloadJson === payload.json
  return {
    exit: 'done',
    view: {
      ...named,
      // The event was not there before the write and holds what this call sent: this call,
      // or one that sent the same payload a moment before it, made it.
      outcome: !before.exists && payloadMatches ? 'created' : 'already-emitted',
      storedPayload: userValue(stored.payloadJson, false),
      payloadMatches,
    },
  }
}

/**
 * Cancel a task. It is the store's `cancelTask` and nothing else. With --yes the port is
 * always called: no read stops the call. Without --halt-rollback the call asks the store
 * to spare a saga (`unlessSagaBegan`), so whether the task is rolling back is decided by
 * the statement that cancels it, and a saga that begins beside this command is not halted.
 * Cancelling a task whose saga began halts the rollback where it stands (DESIGN.md
 * section 3.10), which is why that takes the flag. When the port answers false it wrote
 * nothing, and why is read from the task as it stands after: gone, cancelled already,
 * ended another way, rolling back with no --halt-rollback, live with a run in another
 * queue, or live with nothing in its rows that refuses it. The read before the call is for what a run without --yes says it would do, and
 * for `stateBefore`. The task is read again after the call, whatever the port answered.
 * Beside the outcome `cancelled`, `sagaBegan` is of that later read, so it is true of the
 * task this call cancelled: `sagaBegan: true` there means the cancellation halted a
 * rollback where it stood. A saga that began between the first read and the call shows
 * there, where the first read would have said no saga began. When the port answered true,
 * that read follows a write the store answered, so it goes through `readBack`: a task that
 * cannot be read then, for one of the five reasons `readBack` answers, is still answered
 * `cancelled` with exit 0, with `sagaBegan: null` and why it was not read in `taskNotRead`.
 * Any other error of that read fails the command, as `readBack` says. A rollback the call
 * halted is not live at the read after it, so beside `cancelled` the `rollback` facts are
 * those of the read before the call, and they print when that read found the task rolling
 * back. When the port answered false nothing was written, and a failure of the read that
 * would say why exits as any read's does.
 */
const cancel: Handler = async (context) => {
  const { invocation, store, reveal } = context
  const taskId = invocation.args.taskId ?? ''
  const queue = await readableQueue(context)
  if (typeof queue !== 'string') return { ...queue, view: { taskId, ...queue.view } }
  const before = await store.operator.taskFacts(queue, taskId)
  const haltRollback = invocation.booleans['halt-rollback'] === true
  const rollingBack = (facts: TaskFacts): boolean =>
    isLiveState(facts.task.state) && facts.task.sagaBegan
  /** The task as one read found it, with the rollback facts when it is rolling back. */
  const namedAt = (facts: TaskFacts | null) => ({
    queue,
    taskId,
    taskName: before?.task.taskName ?? facts?.task.taskName ?? null,
    stateBefore: before === null ? null : stateView(before.task.state, reveal),
    ...(facts === null
      ? {}
      : {
          sagaBegan: facts.task.sagaBegan,
          ...(rollingBack(facts) ? { rollback: rollbackFacts(facts, reveal) } : {}),
        }),
  })
  const halting =
    'its saga began, and cancelling it halts the rollback where it stands: a step not yet rolled back stays as it is'
  if (invocation.booleans.yes !== true) {
    if (before === null) return noSuchTask(queue, taskId)
    return notConfirmed(
      namedAt(before),
      !isLiveState(before.task.state)
        ? `task ${taskId} is not live as of this read, so cancel would change nothing. Nothing was changed`
        : rollingBack(before)
          ? `cancel would cancel task ${taskId} and its live run. As of this read ${halting}. Run it again with --yes and --halt-rollback. Nothing was changed`
          : `cancel would cancel task ${taskId} and its live run; run it again with --yes. Nothing was changed`,
    )
  }
  const asked: CancelOptions = haltRollback ? {} : { unlessSagaBegan: true }
  const cancelled = await store.scheduler.cancelTask(queue, taskId, asked)
  if (cancelled) {
    const after = await readBack(() => store.operator.taskFacts(queue, taskId))
    const read =
      'value' in after
        ? namedAt(after.value)
        : { ...namedAt(null), sagaBegan: null, taskNotRead: after.notRead }
    // The task is cancelled at the read after, so a rollback this call halted is of the
    // read before.
    const halted =
      before !== null && rollingBack(before) ? { rollback: rollbackFacts(before, reveal) } : {}
    return { exit: 'done', view: { ...read, ...halted, outcome: 'cancelled' } }
  }
  const after = await store.operator.taskFacts(queue, taskId)
  if (after === null) return noSuchTask(queue, taskId)
  const named = namedAt(after)
  const state = after.task.state
  if (state === 'cancelled') {
    return { exit: 'done', view: { ...named, outcome: 'already-cancelled', state } }
  }
  if (!haltRollback && rollingBack(after)) {
    return notConfirmed(
      { ...named, state: stateView(state, reveal) },
      `task ${taskId} is rolling back as of this read: ${halting}. The store was asked to spare a saga, and it cancelled nothing. Run it again with --halt-rollback to cancel it all the same. Nothing was changed`,
    )
  }
  const elsewhere = runsInAnotherQueue(queue, after)
  const [cause, why] = isTerminalState(state)
    ? ['already-terminal', `the task is ${state}, and a task that has ended is not cancelled`]
    : elsewhere.length > 0
      ? [
          'run-in-another-queue',
          'the task is live, and a run that names it is in another queue, which no engine path writes',
        ]
      : ['not-cancelled', 'the task is live, and nothing its rows show refuses it: run it again']
  return {
    exit: 'refused',
    holds: 'refusal',
    view: {
      ...named,
      state: stateView(state, reveal),
      ...(elsewhere.length > 0 ? { runsInAnotherQueue: elsewhere } : {}),
      error: {
        kind: 'refused',
        cause,
        message: `cancel of task ${taskId} was refused. As of this read: ${why}. Nothing was changed`,
      },
    },
  }
}

/**
 * Revive a failed task. It is the store's `retryTask` and nothing else. The one read the
 * command makes is of the retry guard's own conjuncts (`taskAdmission`), before the call
 * and after it. With --yes the port is always called: no read stops the call. When the
 * port answers null it wrote nothing, and why is read from the conjuncts as the task
 * stands after. A task that is live at that read is reported with its live run, and the
 * command exits `done`. It says `revived` when the task was failed before the call: the
 * revival is then this call's, delivered twice, or another caller's. It says
 * `already-live` when the task was live before the call, which is a repeat that finds its
 * revival made, or a task that never failed. The read cannot tell those two apart, and
 * neither is revived. Without --yes nothing is called, and the command says what --yes
 * would do, from the read before the call and by the reading it makes of a refusal
 * (`retryForecast`): revive the task, report its live run, or be refused, with the cause.
 */
const retry: Handler = async (context) => {
  const { invocation, store, reveal } = context
  const taskId = invocation.args.taskId ?? ''
  const queue = await readableQueue(context)
  if (typeof queue !== 'string') return { ...queue, view: { taskId, ...queue.view } }
  const before = await store.operator.taskAdmission(queue, taskId)
  const wasFailed = before?.state === 'failed'
  const named = {
    queue,
    taskId,
    stateBefore: before === null ? null : stateView(before.state, reveal),
  }
  if (invocation.booleans.yes !== true) {
    if (before === null) return noTaskToRevive(queue, taskId)
    const forecast = retryForecast(taskId, before)
    return notConfirmed({ ...named, ...forecast.view }, forecast.message)
  }
  const revived = await store.scheduler.retryTask(queue, taskId)
  if (revived !== null) {
    return {
      exit: 'done',
      view: { ...named, outcome: 'revived', runId: revived.runId, attempt: revived.attempt },
    }
  }
  const admission = await store.operator.taskAdmission(queue, taskId)
  if (admission === null) return noTaskToRevive(queue, taskId)
  const liveRun = liveRunOf(admission)
  if (liveRun !== undefined) {
    return {
      exit: 'done',
      view: {
        ...named,
        outcome: wasFailed ? 'revived' : 'already-live',
        state: admission.state,
        runId: liveRun.runId,
      },
    }
  }
  const refusal = retryRefusal(taskId, admission)
  return {
    exit: 'refused',
    holds: 'refusal',
    view: {
      ...named,
      state: stateView(admission.state, reveal),
      causes: refusal.causes,
      conjunctsNotHeld: refusal.conjunctsNotHeld,
      conjunctsNotAsked: refusal.conjunctsNotAsked,
      corrupt: admission.corrupt.map(corruptView),
      error: { kind: 'refused', cause: refusal.cause, message: refusal.message },
    },
  }
}

/**
 * One sweep of a queue, and then the queue's next wake. It is the store's `sweep` and
 * nothing else: it cancels the tasks past their deadline and takes back the runs whose
 * lease lapsed, as a tick's first step does, up to the limit, and claims nothing.
 */
const sweep: Handler = async (context) => {
  const shown = context.invocation.strings.limit
  const most = shown === undefined ? SWEEP_DEFAULT_LIMIT : wholeNumber(shown, OPERATOR_LIST_CAP)
  if (most === null) {
    return flagRefused(`--limit takes a whole number from 1 to ${OPERATOR_LIST_CAP}`)
  }
  const queue = await readableQueue(context)
  if (typeof queue !== 'string') return queue
  const { scheduler } = context.store
  const swept = await scheduler.sweep(queue, most)
  return {
    exit: 'done',
    view: {
      queue,
      limit: most,
      swept: swept.length,
      // The sweep made as many transitions as its limit, so it may have left more: run it
      // again. False says only that it made fewer. The port answers the transitions this
      // call won, and a row another sweeper took from under it is not among them, so what
      // is still owed is what `stuck` lists.
      atLimit: swept.length >= most,
      // Each transition is a kind and the ids it names. None is a value a user wrote.
      transitions: swept,
      nextWakeAtEpochMs: await scheduler.nextWakeAtEpochMs(queue),
    },
  }
}

/**
 * The batch a call of the retention port sends, by which a failure names the call it
 * stopped at. The command table declares each call the verb makes with its label, and this
 * reads that one declaration. A call the table does not declare has no second name here:
 * it is a defect of the table, and the command ends as one.
 */
const purgeLabel = (call: keyof CliRetention): string => {
  const label = COMMANDS.purge.ports.find((port) => port.call === `retention.${call}`)?.labels[0]
  if (label === undefined) throw new Error(`the command table declares no batch of ${call}`)
  return label
}

/**
 * The refusal of a command that reads only the build's own schema version, or null at that
 * version. `needs` says why an older version the reads accept is not enough, after the
 * version recorded.
 */
async function notAtTheBuildsVersion(
  store: OpenedStore,
  named: Record<string, unknown>,
  needs: (build: number) => string,
): Promise<Answer | null> {
  const recorded = await store.admin.schemaVersion()
  if (recorded !== store.window.newest) {
    const message =
      windowProblem(recorded, store.window) ??
      `the schema is recorded at version ${recorded}, and ${needs(store.window.newest)}`
    return {
      exit: 'schema',
      holds: 'refusal',
      view: { ...named, recordedSchemaVersion: recorded, error: { kind: 'schema', message } },
    }
  }
  return null
}

/**
 * Purge the units of a queue's ended tasks that are older than the windows named. It
 * deletes through the store's retention port and nothing else: it runs core's one walk over
 * that port (`purgeWalk`), which lists the candidates by `purgeCandidates` and asks each
 * unit's purge of `purgeUnit`, whose compare-and-set holds the whole barrier at the instant of
 * deletion. The command builds no statement of its own.
 *
 * Without `--execute` it is a dry run that sends only reads: each candidate is listed with
 * what the barrier says of it as of that read (`purgeAdmission`), and nothing is deleted.
 * With it, each candidate's purge is asked of the port, which keeps one kind before it
 * builds a batch. A unit the port answers kept is not a failure:
 * what keeps it is then read, and it is listed as kept, or as gone when no task is there at
 * that read, which is a unit another purge took or this call delivered twice.
 *
 * One run is one pass from the oldest candidate. A pass takes what it frees: a unit kept
 * only by a unit the same run then purges, or lists as gone, is tried again and goes in
 * that run, and a unit something else keeps as well is read again, so a run that reached
 * its end prints no reason it made untrue. `--limit` is the
 * most units a run takes, and its one bound: nothing bounds the candidates it examines but
 * the queue, nor its second tries, whose worst case is the square of the candidates, and
 * `examined` prints how many looks it took. `finished` says every call was
 * answered. `more` is false only when the run reached its end: every candidate was
 * examined and no kept unit was owed another try. When the limit stopped it short, the
 * same command line run again takes what it left.
 *
 * It refuses, before any candidate is read, a schema version that is not the build's, whose
 * indexes the purge's statements read, and a database whose test clock is set, because a
 * unit's age is read against database time. When the store fails partway, the units the
 * run had reached are printed all the same, on stdout, and the exit is the failure's: the
 * answers already given stand, and running the command again purges what is left. A unit
 * whose purge was sent and not answered is printed whole under `outcomeNotKnown`: it may
 * have gone. A failure that leaves no unit in any list prints as any failure does.
 */
const purge: Handler = async (context) => {
  const { invocation, store, reveal } = context
  const { strings, booleans } = invocation
  const asked = policyOf(strings)
  if ('refused' in asked) return flagRefused(asked.refused)
  const { policy } = asked
  const bound = limitOf(strings.limit)
  if ('refused' in bound) return flagRefused(bound.refused)
  const { limit } = bound
  const queue = strings.queue ?? ''
  const execute = booleans.execute === true
  const named = { queue, execute, policy: policyView(policy), limit }
  const refused = await notAtTheBuildsVersion(
    store,
    named,
    (build) =>
      `a purge needs version ${build}, the build's, whose indexes its statements read: migrate it first`,
  )
  if (refused !== null) return refused
  const status = await store.operator.queueStatus(queue)
  if (status.fakeClock) {
    return {
      exit: 'usage',
      holds: 'refusal',
      view: {
        ...named,
        error: {
          kind: 'fake-clock',
          message:
            "the database's test clock is set, and a purge reads every unit's age against database time: nothing is purged under a test clock. Nothing was changed",
        },
      },
    }
  }
  const walked = await purgeWalk(store.retention, queue, policy, { limit, execute })
  const report = {
    ...named,
    examined: walked.examined,
    [execute ? 'purged' : 'wouldPurge']: walked.taken.map(({ candidate, rows }) =>
      rows === null ? unitView(candidate) : { ...unitView(candidate), rows },
    ),
    kept: walked.kept.map(({ candidate, admission }) => keptView(candidate, admission)),
    gone: walked.gone.map(unitView),
    outcomeNotKnown: walked.outcomeNotKnown.map(unitView),
    more: walked.more,
  }
  const { failed } = walked
  if (failed !== null) {
    const answer = failure(failed.error, reveal)
    // A report that holds no unit says nothing a failure does not: it prints as one.
    const holdsAUnit =
      walked.taken.length +
        walked.kept.length +
        walked.gone.length +
        walked.outcomeNotKnown.length >
      0
    if (!holdsAUnit) return answer
    return {
      exit: answer.exit,
      holds: 'snapshot',
      view: {
        ...report,
        finished: false,
        stoppedAt: {
          call: purgeLabel(failed.call),
          ...(failed.taskId === undefined ? {} : { taskId: failed.taskId }),
        },
        ...answer.view,
      },
    }
  }
  return {
    exit: 'done',
    view: {
      ...report,
      finished: true,
      ...(execute
        ? {}
        : {
            dryRun:
              'nothing was deleted. Each verdict is as of this read: a purge reads every condition again, inside the statement that deletes, and takes with a unit the units that only it kept',
          }),
    },
  }
}

/**
 * Send the batches the commands send, to a queue of its own, and say what each call
 * answered. It is for a branch or a snapshot of a database, before a migration of the
 * database itself or a first purge. The calls and what the engine answers to each are in
 * `selftest.ts`. The report lists each call with the batch labels the command table
 * declares for it, each label with its result, and the labels it does not send with
 * the reason.
 *
 * It refuses, having written nothing, a schema version that is not the build's, as `purge`
 * does, and a queue that holds any row: its checks count the queue's rows, so the queue is
 * its own. It reads the queue's rows first for that, and a task another caller enqueues
 * after that read shows as a count that is not the expected one.
 *
 * It stops at the first call that fails or answers otherwise. The report prints on stdout
 * all the same, with the calls it reached. A call the store failed exits as the failure
 * does, and a call that answered otherwise exits `failed`. Running it again on the same
 * queue is refused once a task was written: the next run takes another queue.
 */
/**
 * How a selftest ends over a store that kept no record of the batches a step sent. The
 * bin's opener keeps one for selftest, so this is reached only by an opener that does not.
 */
const NO_RECORD_OF_WHAT_WAS_SENT: Answer = {
  exit: 'internal',
  holds: 'refusal',
  view: {
    error: {
      kind: 'internal',
      message:
        'the store kept no record of the batches a step sent, so selftest cannot say what any label answered. This is a defect of the CLI',
    },
  },
}

const selftest: Handler = async ({ invocation, store, reveal, ids }) => {
  const queue = invocation.strings.queue ?? ''
  const reports: StepReport[] = []
  /**
   * What ended the run, once something did: the failure of a call the store failed, or the
   * labels of the call that answered otherwise than the engine does.
   */
  const ended: { stopped: Answer | null; answeredOtherwise: readonly string[] | null } = {
    stopped: null,
    answeredOtherwise: null,
  }
  /** Run one step, unless an earlier one ended the run, and add its line to the report. */
  const run = async ({ port, sends, run: check }: SelftestStep): Promise<void> => {
    const named = { call: port.call, labels: port.labels, sends }
    if (ended.stopped !== null || ended.answeredOtherwise !== null) {
      reports.push({ ...named, result: 'not-run' })
      return
    }
    const sentBefore = store.sent().length
    /**
     * The labels this step was answered under. A step reads its answers together, its
     * call's and those of the reads that check it, so when one is off it is one of these,
     * and the step cannot say which.
     */
    const answeredUnder = (): readonly string[] => [
      ...new Set(
        store
          .sent()
          .slice(sentBefore)
          .filter((batch) => batch.answered)
          .map((batch) => batch.label),
      ),
    ]
    let outcome: { readonly found: string | null } | { readonly error: unknown }
    try {
      outcome = { found: await check() }
    } catch (error) {
      outcome = { error }
    }
    // A floor: every step that answers sent at least the batch of its own call. One that
    // answered and left nothing in the record ran over a store that keeps none, and a report
    // read from an empty record says every label was not sent and passes. That is a defect of
    // the opener, and the run ends as one. A step that threw may have sent nothing, and ends
    // as its error does.
    if ('found' in outcome && store.sent().length === sentBefore) {
      ended.stopped = NO_RECORD_OF_WHAT_WAS_SENT
      reports.push({ ...named, result: 'failed' })
      return
    }
    if ('found' in outcome) {
      const { found } = outcome
      if (found === null) reports.push({ ...named, result: 'ok' })
      else {
        ended.answeredOtherwise = [...port.labels, ...answeredUnder()]
        reports.push({ ...named, result: 'unexpected', found })
      }
    } else {
      const { error } = outcome
      const failed = failure(error, reveal)
      // The last batch this step sent, which need not be its own call's.
      const last = store.sent().slice(sentBefore).at(-1)
      if (failed.exit === 'internal' && last?.answered === true) {
        // An error the CLI has no name for, thrown once the store answered a batch of
        // this step, is the answer being refused: by a decoder, for a row that is not the
        // engine's, or by a check of the answer's shape. That is a database that answered
        // otherwise, and not a defect of the CLI. The error's words can quote the row, so
        // they print only with --reveal.
        const labels = answeredUnder()
        ended.answeredOtherwise = [...port.labels, ...labels]
        const name = error instanceof Error ? error.name : typeof error
        const words = reveal && error instanceof Error ? `: ${error.message}` : ''
        const which =
          labels.length === 1 ? `the answer to ${labels[0]}` : `an answer to ${labels.join(' or ')}`
        reports.push({
          ...named,
          result: 'unexpected',
          found: `${which} was refused as one the engine does not give (${name})${words}`,
        })
        return
      }
      ended.stopped = failed
      // The batch the store failed is where the step failed. With none failed, the error
      // has a name of its own and was raised from an answer the store gave, such as a
      // schema version it does not read: the labels the step was answered under are then
      // not ok, and they are what the step names.
      const failedBatch = last?.answered === false ? last.label : null
      const answered = failedBatch === null ? answeredUnder() : []
      if (answered.length > 0) ended.answeredOtherwise = answered
      const failedAt = failedBatch ?? (answered.length > 0 ? answered.join(' or ') : null)
      reports.push({ ...named, result: 'failed', ...(failedAt === null ? {} : { failedAt }) })
    }
  }
  // The two reads the refusals rest on are calls the table declares too, so each has its
  // line, and a store that fails one is reported as one that fails any other call is.
  const read: { refused?: Answer | null; rows?: TableRows } = {}
  await run({
    port: selftestPort('admin.schemaVersion'),
    sends: 'a read of the recorded schema version',
    run: async () => {
      read.refused = await notAtTheBuildsVersion(
        store,
        { queue },
        (build) =>
          `selftest sends the batches of version ${build}, the build's: migrate the branch or the snapshot first`,
      )
      return null
    },
  })
  const { refused } = read
  if (refused !== null && refused !== undefined) return refused
  await run({
    port: selftestPort('operator.tableRows'),
    sends: "a count of the queue's rows, which must be none",
    run: async () => {
      read.rows = await store.operator.tableRows(queue)
      return null
    },
  })
  const { rows } = read
  const holdsARow = rows !== undefined && Object.values(rows.tables).some(({ count }) => count > 0)
  if (holdsARow) {
    return {
      exit: 'usage',
      holds: 'refusal',
      view: {
        queue,
        ...sizesView(rows),
        error: {
          kind: 'queue-not-empty',
          message: `the queue ${queue} holds rows, and selftest runs on a queue of its own that holds none: its checks count the queue's rows. Name another queue. Nothing was changed`,
        },
      },
    }
  }
  const runId = ids.uuidv7()
  for (const step of selftestSteps(store, { queue, runId, reveal })) await run(step)
  const { stopped, answeredOtherwise } = ended
  const unexpected = answeredOtherwise !== null
  const passed = stopped === null && !unexpected
  return {
    exit: stopped !== null ? stopped.exit : unexpected ? 'failed' : 'done',
    holds: 'snapshot',
    view: {
      queue,
      runId,
      taskName: SELFTEST_TASK,
      passed,
      steps: reports,
      labels: labelResults(store.sent(), answeredOtherwise ?? []),
      notSent: NOT_SENT_BY_SELFTEST,
      ...(stopped === null ? {} : stopped.view),
      leaves:
        'two cancelled tasks and the event it emitted, when every call was reached. A purge takes the tasks once they are a window old, and no purge takes an event a caller emitted. A run that stopped earlier leaves the tasks it had spawned pending, and cancel ends each',
    },
  }
}

/**
 * One bounded pass of a hosted deployment: a POST to its tick route, and the route's
 * answer. It opens no store. Nothing is sent unless `--url` names the origin of
 * DURABLERUN_BASE_URL, and the token goes in the Authorization header to that origin
 * alone. An answer that does not come within the timeout exits `unavailable`: the pass may
 * still have run, and a tick is safe to send again. An answer that says the deployment
 * cannot now exits `unavailable` too. An answer the command takes for no outage exits
 * `permanent`: a hosted route's own 500, a status no tick route gives, and a 200 it cannot
 * read as a tick's.
 */
async function tick(
  invocation: Invocation,
  env: Readonly<Record<string, string | undefined>>,
  clock: Clock,
): Promise<Answer> {
  const shown = invocation.strings.timeout
  const seconds = shown === undefined ? TICK_DEFAULT_TIMEOUT_SECONDS : tickTimeoutSeconds(shown)
  if (seconds === null) {
    return flagRefused(
      `--timeout takes a whole number above zero and a unit, s, m, h or d, as in 90s or 2m, of at most ${TICK_MAX_TIMEOUT_SECONDS}s, the longest wait a timer holds: 24d is within it and 25d is not`,
    )
  }
  const request = tickRequest({
    url: invocation.strings.url ?? '',
    baseUrl: env.DURABLERUN_BASE_URL,
    token: env.DURABLERUN_TICK_TOKEN,
  })
  if ('refused' in request) {
    return {
      exit: 'usage',
      holds: 'refusal',
      view: { error: { kind: request.kind, message: request.refused } },
    }
  }
  const sentTo = { url: request.endpoint, timeoutSeconds: seconds }
  const outcome = await postTick(request, seconds * 1000, clock)
  if (outcome.kind === 'timed-out' || outcome.kind === 'unreachable') {
    return {
      exit: 'unavailable',
      holds: 'refusal',
      view: {
        ...sentTo,
        error: {
          kind: outcome.kind,
          message:
            outcome.kind === 'timed-out'
              ? `the deployment did not answer within ${seconds} seconds. The pass may still have run, and a tick is safe to send again`
              : 'the deployment could not be reached, or the connection broke before it answered',
        },
      },
    }
  }
  const { status } = outcome
  // A body longer than is read is no body. Only a 200 is told from another by it.
  const body = outcome.kind === 'answered' ? outcome.body : undefined
  if (status === 200 && body !== undefined)
    return { exit: 'done', view: { ...sentTo, status, tick: body } }
  const code = routerErrorCode(body)
  const refused = (exit: NotDoneExit, kind: string, message: string): Answer => ({
    exit,
    holds: 'refusal',
    view: { ...sentTo, status, ...(code === undefined ? {} : { code }), error: { kind, message } },
  })
  if (status === 401 || status === 403) {
    return refused(
      'unauthorized',
      'unauthorized',
      `the deployment refused the token tick sent, with HTTP ${status}`,
    )
  }
  if (saysTryLater(status, code)) {
    return refused(
      'unavailable',
      'deployment-unavailable',
      status === 503
        ? 'the deployment answered HTTP 503: its store or its authorization is unavailable'
        : `the deployment answered HTTP ${status}, which says it cannot now. A tick is safe to send again`,
    )
  }
  if (isRoutesOwn500(status, code)) {
    return refused(
      'permanent',
      'deployment-error',
      `the deployment answered HTTP 500 with the code ${code}, which is a hosted route's own answer: the route failed in a way it does not class as an outage, for which it answers 503. Its own log says what failed`,
    )
  }
  if (status === 200 && outcome.kind === 'answer-too-large') {
    return refused(
      'permanent',
      'answer-too-large',
      `the deployment answered HTTP 200 with a body longer than ${BODY_MAX_BYTES} bytes, and no more of it was read. If it is a tick route, the pass ran: stats and stuck say what the queue holds now`,
    )
  }
  return refused(
    'permanent',
    'unexpected-answer',
    status === 200
      ? 'the deployment answered HTTP 200 with a body that is no JSON object, so it is not a tick route'
      : `the deployment answered HTTP ${status}, which a tick route does not answer a tick with`,
  )
}

const HANDLERS: Readonly<Record<Exclude<Verb, 'help' | 'tick'>, Handler>> = Object.freeze({
  doctor,
  migrate,
  result,
  checkpoints,
  inspect,
  explain,
  stuck,
  stats,
  sizes,
  enqueue,
  emit: emitEvent,
  cancel,
  retry,
  sweep,
  purge,
  selftest,
})

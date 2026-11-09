import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { digestKey, digestPeriod } from '../../../apps/dogfood/src/week-receipt.js'
import { parseInvocation } from '../src/commands.js'
import { readStore } from '../src/open-store.js'
import { ROOT } from './support.js'

/**
 * The workflow of the maintainer's week (BUILD.md exit test line 44 and receipt M1) holds a
 * database credential, writes each hour and deletes each day. These cases read the workflow
 * file: its one job is off until one repository variable is set, the job runs the CLI of
 * the one commit another variable pins, it requires the
 * pinned database before any step holds the credential, and its two command steps, run here
 * against a stand-in for `pnpm` under the shell GitHub runs a step with, send the commands
 * as the verbs take them, each one that writes naming the pinned database as its target,
 * each report to a file and nothing of a report to the log.
 */

interface Step {
  readonly name?: string
  readonly uses?: string
  readonly run?: string
  readonly shell?: string
  readonly if?: string
  readonly env?: Readonly<Record<string, string>>
  readonly with?: Readonly<Record<string, unknown>>
  readonly 'continue-on-error'?: unknown
}

interface Job {
  readonly if?: string
  readonly env?: Readonly<Record<string, string>>
  readonly permissions?: unknown
  readonly steps: readonly Step[]
}

const workflow = parse(
  readFileSync(join(ROOT, '.github', 'workflows', 'operable-week.yml'), 'utf8'),
) as {
  readonly on: {
    readonly schedule: readonly { readonly cron: string }[]
    readonly workflow_dispatch: {
      readonly inputs: { readonly operation: { readonly options: readonly string[] } }
    }
  }
  readonly permissions: unknown
  readonly env?: unknown
  readonly defaults?: { readonly run?: { readonly shell?: string } }
  readonly jobs: Readonly<Record<string, Job>>
}

const jobs = Object.entries(workflow.jobs)
const [job] = Object.values(workflow.jobs)
if (job === undefined) throw new Error('the workflow has no job')

const GATE = "vars.DURABLERUN_WEEK_ENABLED == 'true'"
const CHECKOUT = 'Check out the pinned commit of this public repository without a token'
const GUARD = 'Require the pinned dedicated database'
const ENQUEUE = 'Enqueue the digest of this hour under its key'
const DAILY = 'Sample the queue, then purge until nothing more stands'

/** Whether a step, or a job's own environment, is handed a secret. */
const holdsASecret = (value: unknown): boolean => /\bsecrets\b/.test(JSON.stringify(value ?? {}))

const stepNamed = (name: string): Step => {
  const step = job.steps.find((one) => one.name === name)
  if (step === undefined) throw new Error(`the job has no step named ${name}`)
  return step
}

/**
 * A stand-in for `pnpm` on the PATH of a step: it records its arguments, prints a report
 * for the command, and exits as the test says. Its `purge` says more remain for the first
 * STUB_MORE runs.
 */
const STUB = `#!/usr/bin/env node
const fs = require('node:fs')
const argv = process.argv.slice(2)
const log = process.env.STUB_LOG
const sent = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\\n').filter(Boolean) : []
fs.appendFileSync(log, JSON.stringify(argv) + '\\n')
const verb = argv[2]
const purges = sent.filter((line) => JSON.parse(line)[2] === 'purge').length
const report = JSON.stringify({ command: verb, more: verb === 'purge' && purges < Number(process.env.STUB_MORE ?? 0), secret: 'a-report-line' })
process.stdout.write((verb === process.env.STUB_NOT_JSON ? 'a-report-line that is not JSON' : report) + '\\n')
process.stderr.write('a-line-on-stderr\\n')
process.exit(verb === process.env.STUB_FAIL ? 6 : 0)
`

interface ScriptRun {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
}

interface StepRun extends ScriptRun {
  /** The command lines the step sent, each as the arguments after \`pnpm --silent cli\`. */
  readonly sent: string[][]
  /** The files the step left, by name. */
  readonly files: Record<string, string>
}

/**
 * How GitHub runs a step of a workflow whose default shell is `bash`: the step's script is
 * a file, run with no profile, and it stops at the first command that fails, a failed part
 * of a pipeline included. A case run under a plain `bash -c` would pass a script that this
 * shell stops.
 */
const SHELL = ['--noprofile', '--norc', '-eo', 'pipefail']

function runScript(
  script: string | undefined,
  options: { cwd: string; env: Readonly<Record<string, string>> },
): ScriptRun {
  const file = join(mkdtempSync(join(tmpdir(), 'durablerun-operable-week-step-')), 'step.sh')
  try {
    writeFileSync(file, script ?? '')
    const run = spawnSync('bash', [...SHELL, file], { ...options, encoding: 'utf8' })
    return { status: run.status, stdout: run.stdout, stderr: run.stderr }
  } finally {
    rmSync(join(file, '..'), { recursive: true, force: true })
  }
}

/**
 * Run a step's script as GitHub does, in a directory of its own, with a stand-in for one
 * command first on the PATH: the run, every argument list the stand-in was sent, and the
 * files the script left.
 */
function runWithStandIn(
  step: Step,
  command: string,
  standIn: string,
  env: Readonly<Record<string, string>>,
): { run: ScriptRun; sent: string[][]; files: Record<string, string> } {
  const dir = mkdtempSync(join(tmpdir(), 'durablerun-operable-week-'))
  try {
    const bin = join(dir, 'bin')
    const work = join(dir, 'work')
    spawnSync('mkdir', ['-p', bin, work])
    writeFileSync(join(bin, command), standIn)
    chmodSync(join(bin, command), 0o755)
    const log = join(dir, 'sent.log')
    writeFileSync(log, '')
    const run = runScript(step.run, {
      cwd: work,
      env: { PATH: `${bin}:${process.env.PATH ?? ''}`, STUB_LOG: log, ...env },
    })
    return {
      run,
      sent: readFileSync(log, 'utf8')
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as string[]),
      files: Object.fromEntries(
        readdirSync(work).map((name) => [name, readFileSync(join(work, name), 'utf8')]),
      ),
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Run a step's script with the stand-in for `pnpm`, which every step calls as the CLI. */
function runStep(step: Step, env: Readonly<Record<string, string>>): StepRun {
  const { run, sent, files } = runWithStandIn(step, 'pnpm', STUB, env)
  for (const argv of sent) expect(argv.slice(0, 2)).toEqual(['--silent', 'cli'])
  return { ...run, sent: sent.map((argv) => argv.slice(2)), files }
}

/**
 * A stand-in for `git` on the PATH of the checkout step: it records its arguments, and
 * answers `rev-parse HEAD` with the commit the test says was checked out.
 */
const GIT_STUB = `#!/usr/bin/env node
const fs = require('node:fs')
const argv = process.argv.slice(2)
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify(argv) + '\\n')
if (argv[0] === 'rev-parse') process.stdout.write(process.env.STUB_HEAD + '\\n')
`

/** Run the checkout step's script with the stand-in for `git`: its exit, and what it sent `git`. */
function runCheckout(
  step: Step,
  env: Readonly<Record<string, string>>,
): { status: number | null; git: string[][] } {
  const { run, sent } = runWithStandIn(step, 'git', GIT_STUB, env)
  return { status: run.status, git: sent }
}

/**
 * What the real `git` is run under in the case that runs it: no configuration of the
 * machine or of a user, and an author the case names.
 */
const GIT_ALONE = {
  PATH: process.env.PATH ?? '',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'example-name',
  GIT_AUTHOR_EMAIL: 'example-name@example.invalid',
  GIT_COMMITTER_NAME: 'example-name',
  GIT_COMMITTER_EMAIL: 'example-name@example.invalid',
}

/** Run the real `git` in a directory: what it printed, and a throw when it failed. */
function git(cwd: string, ...argv: string[]): string {
  const run = spawnSync('git', argv, { cwd, env: GIT_ALONE, encoding: 'utf8' })
  if (run.status !== 0) throw new Error(`git ${argv.join(' ')} failed: ${run.stderr}`)
  return run.stdout.trim()
}

/** A full commit id: 40 lowercase hexadecimal digits. */
const PINNED_COMMIT = '0123456789abcdef0123456789abcdef01234567'

/** The pinned URL of the cases, which carries a path and a query. */
const PINNED_URL = 'libsql://week-database.example/path?tls=1'

/** What the workflow hands its command steps. */
const STEP_ENV = {
  DURABLERUN_STORE_URL: PINNED_URL,
  DURABLERUN_STORE_TOKEN: 'a-token',
  DURABLERUN_WEEK_EXPECTED_STORE_URL: PINNED_URL,
  DURABLERUN_WEEK_PURGE_RUNS: '50',
  DURABLERUN_WEEK_QUEUE: 'digest',
  DURABLERUN_WEEK_REPOSITORY: 'example-owner/example-repository',
  DURABLERUN_WEEK_REF: 'main',
  DURABLERUN_WEEK_COMPLETED_AFTER: '7d',
  DURABLERUN_WEEK_CANCELLED_AFTER: '14d',
}

describe('the workflow of the operable week', () => {
  it('is off until its repository variable is set: its one job runs only under it, for a schedule and for a run by hand', () => {
    expect(Object.keys(workflow.on).sort()).toEqual(['schedule', 'workflow_dispatch'])
    // One job, whose whole condition is the variable: nothing beside it lets the job run.
    expect(
      jobs.map(([name, one]) => ({ name, condition: one.if })),
      'mutation-verdict:behavior:operable-week-workflow-is-off-until-enabled',
    ).toEqual([{ name: 'week', condition: GATE }])
    // Each schedule and each operation of a run by hand starts one of the two command
    // steps, and no step that sends a command runs without one.
    const commands = job.steps.filter((step) => step.run?.includes('pnpm --silent cli ') === true)
    expect(commands.map((step) => step.name)).toEqual([ENQUEUE, DAILY])
    const [hourly, daily] = workflow.on.schedule.map((entry) => entry.cron)
    expect(workflow.on.schedule.length).toBe(2)
    expect(workflow.on.workflow_dispatch.inputs.operation.options).toEqual(['enqueue', 'daily'])
    expect(commands.map((step) => step.if)).toEqual([
      `github.event.schedule == '${hourly}' || inputs.operation == 'enqueue'`,
      `github.event.schedule == '${daily}' || inputs.operation == 'daily'`,
    ])
    // The workflow's token can do nothing, and the job asks for no more.
    expect(workflow.permissions).toEqual({})
    expect(job.permissions).toBeUndefined()
  })

  it('runs the CLI of the commit a repository variable pins and of no other, and an unset or short value stops the job before any step that opens the store', () => {
    // The checkout is the job's first step, so no step runs a command of another commit
    // before it, and it runs whichever operation follows.
    const step = stepNamed(CHECKOUT)
    expect({ first: job.steps[0]?.name, when: step.if }).toEqual({
      first: CHECKOUT,
      when: undefined,
    })
    // It is handed the repository's name and the variable, and nothing that names the commit
    // of the run: for a schedule that is the newest commit of the default branch.
    expect(
      step.env,
      'mutation-verdict:behavior:operable-week-workflow-runs-the-pinned-commit',
    ).toEqual({
      DURABLERUN_SOURCE_REPOSITORY: '${{ github.repository }}',
      DURABLERUN_WEEK_COMMIT: '${{ vars.DURABLERUN_WEEK_COMMIT }}',
    })
    // No other part of the workflow names a commit, a ref or a checkout. These are every
    // value of the run the workflow reads, and none is the run's commit or its ref. The host
    // name in the repository's URL follows a slash and is none of them. No step uses an
    // action that checks out, and no other step's script runs git.
    const whole = JSON.stringify(workflow)
    expect([...new Set(whole.match(/(?<![\w/.])github\.[a-z_.]+/g))].sort()).toEqual([
      'github.event.schedule',
      'github.repository',
      'github.run_attempt',
      'github.run_id',
    ])
    expect(job.steps.map((one) => one.uses).filter((uses) => uses !== undefined)).toEqual([
      'pnpm/action-setup@v4',
      'actions/setup-node@v4',
      'actions/upload-artifact@v4',
    ])
    expect(job.steps.filter((one) => /\bgit\b/.test(one.run ?? '')).map((one) => one.name)).toEqual(
      [CHECKOUT],
    )
    const repository = 'example-owner/example-repository'
    const checkout = (commit: string | undefined, head = commit) =>
      runCheckout(step, {
        DURABLERUN_SOURCE_REPOSITORY: repository,
        ...(commit === undefined ? {} : { DURABLERUN_WEEK_COMMIT: commit }),
        STUB_HEAD: head ?? '',
      })
    // A full id is fetched alone, by its id, and checked out, and the commit that was checked
    // out is read back. Then main is fetched whole, the commit is asked for in its history,
    // and the names the commit tracks are read. The case below runs those under a real git.
    expect(checkout(PINNED_COMMIT)).toEqual({
      status: 0,
      git: [
        ['init', '.'],
        ['remote', 'add', 'origin', `https://github.com/${repository}.git`],
        ['fetch', '--no-tags', '--depth=1', 'origin', PINNED_COMMIT],
        ['checkout', '--detach', 'FETCH_HEAD'],
        ['rev-parse', 'HEAD'],
        ['fetch', '--no-tags', 'origin', '+refs/heads/main:refs/remotes/origin/main'],
        ['merge-base', '--is-ancestor', PINNED_COMMIT, 'origin/main'],
        ['ls-files', 'week-*'],
      ],
    })
    // A checkout that left another commit fails the step.
    expect(
      checkout(PINNED_COMMIT, PINNED_COMMIT.replace('0', 'f')).status,
      'mutation-verdict:behavior:operable-week-workflow-reads-back-the-commit-it-checked-out',
    ).toBe(1)
    // A value that is no full id stops the step before git is run at all: unset, empty, a
    // short id, an id one digit short and one digit long, upper case, a branch, a tag, and a
    // full id beside another word.
    const refused = {
      unset: undefined,
      empty: '',
      short: PINNED_COMMIT.slice(0, 7),
      oneShort: PINNED_COMMIT.slice(0, 39),
      oneLong: `${PINNED_COMMIT}0`,
      upperCase: PINNED_COMMIT.toUpperCase(),
      branch: 'main',
      tag: 'v0.1.0-alpha.1',
      twoWords: `${PINNED_COMMIT} main`,
      twoLines: `${PINNED_COMMIT}\nmain`,
    }
    expect(
      Object.fromEntries(
        Object.entries(refused).map(([name, commit]) => [name, checkout(commit, PINNED_COMMIT)]),
      ),
      'mutation-verdict:behavior:operable-week-workflow-requires-a-full-commit-id',
    ).toEqual(
      Object.fromEntries(Object.keys(refused).map((name) => [name, { status: 1, git: [] }])),
    )
    // The step comes before the first step that holds the credential, and no step carries on
    // after a failure, so a refused value stops the job before any command opens the store.
    expect(job.steps.findIndex(holdsASecret)).toBeGreaterThan(0)
    expect(job.steps.filter((one) => one['continue-on-error'] !== undefined)).toEqual([])
  }, 120_000)

  it('holds the pinned commit to the history of main, under a real git and a repository on this disk: a commit main holds is checked out, a commit of a branch that was never merged stops the step though the fetch by its id hands it over, and so does a commit that tracks a file the job would keep as a report', () => {
    const step = stepNamed(CHECKOUT)
    const dir = mkdtempSync(join(tmpdir(), 'durablerun-operable-week-origin-'))
    try {
      const repository = 'example-owner/example-repository'
      const origin = join(dir, `${repository}.git`)
      mkdirSync(origin, { recursive: true })
      git(origin, 'init', '--quiet', '--initial-branch=main', '.')
      // GitHub hands over, by its id, any commit of the repository and of its forks. This
      // setting makes the repository of the case do the same.
      git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true')
      const commit = (message: string): string => {
        git(origin, 'commit', '--quiet', '--allow-empty', '-m', message)
        return git(origin, 'rev-parse', 'HEAD')
      }
      const first = commit('the first commit of main')
      git(origin, 'checkout', '--quiet', '-b', 'never-merged')
      const neverMerged = commit('a commit main never took')
      git(origin, 'checkout', '--quiet', 'main')
      const second = commit('the second commit of main')
      writeFileSync(join(origin, 'week-notes.json'), '{}\n')
      git(origin, 'add', 'week-notes.json')
      const tracksAReportName = commit(
        'the newest commit of main, which tracks a file named week-*',
      )
      // The step's script names the repository by its URL at GitHub. Git is told to read
      // that URL as the directory of the case, so the script runs as it stands and reaches
      // no network.
      const checkout = (pinned: string) => {
        const work = mkdtempSync(join(dir, 'work-'))
        const run = runScript(step.run, {
          cwd: work,
          env: {
            ...GIT_ALONE,
            GIT_CONFIG_COUNT: '1',
            GIT_CONFIG_KEY_0: `url.file://${dir}/.insteadOf`,
            GIT_CONFIG_VALUE_0: 'https://github.com/',
            DURABLERUN_SOURCE_REPOSITORY: repository,
            DURABLERUN_WEEK_COMMIT: pinned,
          },
        })
        return {
          status: run.status,
          // Every commit of the case reaches the checkout, so a refusal below is the
          // step's own check and no failure of the fetch.
          checkedOut: git(work, 'rev-parse', 'HEAD') === pinned,
          refusal: run.stderr.split('\n').filter((line) => /^The (pinned )?commit /.test(line)),
        }
      }
      // A commit main holds is taken, the newest but one and the first alike.
      const taken = { status: 0, checkedOut: true, refusal: [] }
      expect(
        { second: checkout(second), first: checkout(first) },
        'mutation-verdict:behavior:operable-week-workflow-fetches-the-whole-of-main',
      ).toEqual({
        second: taken,
        first: taken,
      })
      expect(
        checkout(neverMerged),
        'mutation-verdict:behavior:operable-week-workflow-holds-the-pinned-commit-to-main',
      ).toEqual({
        status: 1,
        checkedOut: true,
        refusal: [
          'The pinned commit is not on main: set DURABLERUN_WEEK_COMMIT to a commit main holds.',
        ],
      })
      // The newest commit of main is refused for the file alone, so main's newest commit
      // passed the check before it.
      expect(
        checkout(tracksAReportName),
        'mutation-verdict:behavior:operable-week-workflow-refuses-a-commit-that-tracks-a-report-name',
      ).toEqual({
        status: 1,
        checkedOut: true,
        refusal: [
          'The pinned commit tracks a file named week-*, which the job would keep as a report.',
        ],
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 120_000)

  it('requires the pinned database before any step holds the credential, and no action and no job environment holds it', () => {
    expect(holdsASecret(workflow.env)).toBe(false)
    expect(holdsASecret(job.env)).toBe(false)
    // The pinned URL is a variable, which every step may read: the guard compares the secret
    // with it, and each command names its target from it.
    expect(job.env?.DURABLERUN_WEEK_EXPECTED_STORE_URL).toBe(
      '${{ vars.DURABLERUN_WEEK_STORE_URL }}',
    )
    const guard = job.steps.findIndex((step) => step.name === GUARD)
    expect({
      guard: guard >= 0,
      firstWithTheCredential: job.steps.findIndex(holdsASecret),
    }).toEqual({ guard: true, firstWithTheCredential: guard })
    for (const step of job.steps.filter((one) => one.uses !== undefined)) {
      expect(holdsASecret(step)).toBe(false)
    }
    const step = stepNamed(GUARD)
    // The guard runs whichever command step follows it, and a guard that fails stops the
    // job: no step of the job carries on after a failure.
    expect(step.if).toBeUndefined()
    expect(
      job.steps.filter((one) => one['continue-on-error'] !== undefined).map((one) => one.name),
      'mutation-verdict:behavior:operable-week-workflow-requires-the-pinned-database',
    ).toEqual([])
    expect(step.env).toEqual({
      DURABLERUN_STORE_URL: '${{ secrets.DURABLERUN_WEEK_STORE_URL }}',
      DURABLERUN_STORE_TOKEN: '${{ secrets.DURABLERUN_WEEK_STORE_TOKEN }}',
    })
    const gate = (env: Record<string, string>): number | null =>
      runScript(step.run, {
        cwd: tmpdir(),
        env: { PATH: process.env.PATH ?? '', ...env },
      }).status
    const url = 'libsql://week-database.example'
    const held = { DURABLERUN_STORE_URL: url, DURABLERUN_STORE_TOKEN: 'a-token' }
    expect(
      {
        exact: gate({ ...held, DURABLERUN_WEEK_EXPECTED_STORE_URL: url }),
        another: gate({
          ...held,
          DURABLERUN_WEEK_EXPECTED_STORE_URL: 'libsql://another-database.example',
        }),
        noPin: gate(held),
        noUrl: gate({ DURABLERUN_STORE_TOKEN: 'a-token', DURABLERUN_WEEK_EXPECTED_STORE_URL: url }),
        noToken: gate({ DURABLERUN_STORE_URL: url, DURABLERUN_WEEK_EXPECTED_STORE_URL: url }),
        notRemote: gate({
          DURABLERUN_STORE_URL: 'file:local.db',
          DURABLERUN_STORE_TOKEN: 'a-token',
          DURABLERUN_WEEK_EXPECTED_STORE_URL: 'file:local.db',
        }),
      },
      'mutation-verdict:behavior:operable-week-workflow-requires-the-pinned-database',
    ).toEqual({ exact: 0, another: 1, noPin: 1, noUrl: 1, noToken: 1, notRemote: 1 })
  }, 60_000)

  it('enqueues the digest of the hour under its key, as the verb takes it, with its report in a file', async () => {
    const before = digestKey(digestPeriod(Date.now()))
    const run = runStep(stepNamed(ENQUEUE), STEP_ENV)
    const after = digestKey(digestPeriod(Date.now()))
    expect({ status: run.status, log: run.stdout, stderr: run.stderr }).toEqual({
      status: 0,
      log: 'enqueue exited 0\n',
      stderr: '',
    })
    expect(run.sent.length).toBe(1)
    const invocation = parseInvocation(run.sent[0] ?? [])
    expect(
      {
        verb: invocation.spec.verb,
        taskName: invocation.args.taskName,
        key: [before, after].includes(invocation.strings.key ?? ''),
        params: JSON.parse(invocation.strings.params ?? 'null'),
        queue: invocation.strings.queue,
        target: invocation.strings.target,
        json: invocation.booleans.json,
        reveal: invocation.booleans.reveal,
      },
      'mutation-verdict:behavior:operable-week-workflow-enqueues-under-the-periods-key',
    ).toEqual({
      verb: 'enqueue',
      taskName: 'periodic-digest',
      key: true,
      params: { repository: 'example-owner/example-repository', ref: 'main' },
      queue: 'digest',
      // What the CLI itself names as the target of the pinned URL: its host.
      target: (await readStore(PINNED_URL, undefined)).target,
      json: true,
      reveal: false,
    })
    // The report and what the command wrote on stderr are files, and neither is in the log.
    const names = Object.keys(run.files).sort()
    expect(names.length).toBe(2)
    expect(
      names.every((name) => /^week-enqueue-\d{4}-\d{2}-\d{2}T\d{2}\.(json|err)$/.test(name)),
    ).toBe(true)
    expect(Object.values(run.files).join('')).toContain('a-report-line')
    // A failed command fails the step with the command's exit.
    const failed = runStep(stepNamed(ENQUEUE), { ...STEP_ENV, STUB_FAIL: 'enqueue' })
    expect({ status: failed.status, log: failed.stdout }).toEqual({
      status: 6,
      log: 'enqueue exited 6\n',
    })
  }, 60_000)

  it('samples the queue and then purges with --execute until the verb says no more remain, as the verbs take them', async () => {
    const step = stepNamed(DAILY)
    const run = runStep(step, { ...STEP_ENV, STUB_MORE: '2' })
    const sent = run.sent.map((argv) => parseInvocation(argv))
    // The verb said more remain twice, so the same command ran three times.
    expect(
      sent.map((invocation) => invocation.spec.verb),
      'mutation-verdict:behavior:operable-week-workflow-purges-until-no-more-remain',
    ).toEqual(['stats', 'sizes', 'purge', 'purge', 'purge'])
    expect({ status: run.status, log: run.stdout, stderr: run.stderr }).toEqual({
      status: 0,
      log: 'stats exited 0\nsizes exited 0\npurge run 1 exited 0\npurge run 2 exited 0\npurge run 3 exited 0\n',
      stderr: '',
    })
    for (const invocation of sent) {
      expect({ queue: invocation.strings.queue, json: invocation.booleans.json }).toEqual({
        queue: 'digest',
        json: true,
      })
      expect(invocation.booleans.reveal).toBe(false)
    }
    for (const purge of sent.slice(2)) {
      expect({ strings: purge.strings, execute: purge.booleans.execute }).toEqual({
        strings: {
          queue: 'digest',
          target: (await readStore(PINNED_URL, undefined)).target,
          'completed-after': '7d',
          'cancelled-after': '14d',
        },
        execute: true,
      })
    }
    expect(Object.keys(run.files).length).toBe(10)
    expect(
      Object.keys(run.files)
        .filter((name) => name.endsWith('.json'))
        .map((name) => name.replace(/^week-\d{4}-\d{2}-\d{2}T\d{4}-/, ''))
        .sort(),
    ).toEqual(['purge-1.json', 'purge-2.json', 'purge-3.json', 'sizes.json', 'stats.json'])

    // A purge the store fails stops the job with the purge's exit, after that one run.
    const failed = runStep(step, { ...STEP_ENV, STUB_MORE: '2', STUB_FAIL: 'purge' })
    expect({
      status: failed.status,
      verbs: failed.sent.map((argv) => argv[0]),
    }).toEqual({ status: 6, verbs: ['stats', 'sizes', 'purge'] })
    // A sample that fails stops it before any purge.
    const noSample = runStep(step, { ...STEP_ENV, STUB_FAIL: 'sizes' })
    expect({
      status: noSample.status,
      verbs: noSample.sent.map((argv) => argv[0]),
    }).toEqual({ status: 6, verbs: ['stats', 'sizes'] })
    // With a window not set, nothing is sent.
    const { DURABLERUN_WEEK_CANCELLED_AFTER: _unset, ...noWindow } = STEP_ENV
    const refused = runStep(step, noWindow)
    expect({ status: refused.status, sent: refused.sent }).toEqual({ status: 1, sent: [] })
    // A purge whose report cannot be read stops the job after that run, and nothing of what
    // it printed goes to the log.
    const unread = runStep(step, { ...STEP_ENV, STUB_MORE: '2', STUB_NOT_JSON: 'purge' })
    expect(
      {
        status: unread.status,
        verbs: unread.sent.map((argv) => argv[0]),
        log: unread.stdout,
        stderr: unread.stderr,
      },
      'mutation-verdict:behavior:operable-week-workflow-stops-at-a-report-it-cannot-read',
    ).toEqual({
      status: 1,
      verbs: ['stats', 'sizes', 'purge'],
      log: 'stats exited 0\nsizes exited 0\npurge run 1 exited 0\n',
      stderr: 'purge run 1 printed no report that can be read\n',
    })
    expect(Object.values(unread.files).join('')).toContain('a-report-line that is not JSON')
    // A purge that never says no more remain ends at the job's cap of runs, and fails the
    // job. The cap is fifty, and the case runs the step under a cap of three.
    expect(job.env?.DURABLERUN_WEEK_PURGE_RUNS).toBe('50')
    const endless = runStep(step, {
      ...STEP_ENV,
      DURABLERUN_WEEK_PURGE_RUNS: '3',
      STUB_MORE: '1000',
    })
    expect({
      status: endless.status,
      purges: endless.sent.filter((argv) => argv[0] === 'purge').length,
    }).toEqual({ status: 1, purges: 3 })
  }, 300_000)

  it('names the pinned database as the target of every command that writes, whatever the credential opens, and no target for a read, which takes none', async () => {
    // The credential of another database, as if the step that requires the pinned one had
    // been taken out.
    const elsewhere = { ...STEP_ENV, DURABLERUN_STORE_URL: 'libsql://another-database.example' }
    const sent = [ENQUEUE, DAILY]
      .flatMap((name) => runStep(stepNamed(name), elsewhere).sent)
      .map((argv) => parseInvocation(argv))
    const pinned = (await readStore(PINNED_URL, undefined)).target
    expect(
      sent.map(({ spec, strings }) => ({
        verb: spec.verb,
        writes: spec.writes,
        target: strings.target,
      })),
      'mutation-verdict:behavior:operable-week-workflow-names-the-pinned-target',
    ).toEqual([
      { verb: 'enqueue', writes: true, target: pinned },
      // The samples are reads. The CLI gives a read no flag to name its store again, so
      // only the step that requires the pinned database holds them to it.
      { verb: 'stats', writes: false, target: undefined },
      { verb: 'sizes', writes: false, target: undefined },
      { verb: 'purge', writes: true, target: pinned },
    ])
    // Those are every command the workflow sends: no step's script names another verb.
    const verbs = job.steps.flatMap((step) =>
      [...(step.run ?? '').matchAll(/pnpm --silent cli (\S+)/g)].map((match) => match[1]),
    )
    expect(verbs).toEqual(['enqueue', 'stats', 'sizes', 'purge'])
  }, 120_000)

  it('runs every step under the shell the cases run it under, which stops at the first command that fails', () => {
    // The workflow names bash as the shell of every step, and no step names another. GitHub
    // then runs a step as `bash --noprofile --norc -eo pipefail <the script>`.
    expect(workflow.defaults?.run?.shell).toBe('bash')
    expect(job.steps.filter((step) => step.shell !== undefined)).toEqual([])
    expect(SHELL).toEqual(['--noprofile', '--norc', '-eo', 'pipefail'])
    const options = { cwd: tmpdir(), env: { PATH: process.env.PATH ?? '' } }
    expect(
      [
        runScript('false\necho reached', options),
        runScript('false | true\necho reached', options),
        runScript('value="$(false)"\necho reached', options),
        runScript('true\necho reached', options),
      ].map(({ status, stdout }) => ({ status, stdout })),
    ).toEqual([
      { status: 1, stdout: '' },
      { status: 1, stdout: '' },
      { status: 1, stdout: '' },
      { status: 0, stdout: 'reached\n' },
    ])
  }, 60_000)

  it("keeps the report files as the job's artifact, whatever the job does", () => {
    const last = job.steps.at(-1)
    expect({ uses: last?.uses, when: last?.if, path: last?.with?.path }).toEqual({
      uses: 'actions/upload-artifact@v4',
      when: 'always()',
      path: 'week-*',
    })
  })
})

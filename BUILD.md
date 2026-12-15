# Build plan: phases → PR stack of tractable diffs

<!-- mutation-suite-transport-contract:start -->
This top-of-file block is the sole normative suite transport contract:
`parse_report` and `run_suite` raise `SuiteInfrastructureError`; only a
structurally valid `SuiteResult` reaches verdict classification.
<!-- mutation-suite-transport-contract:end -->

## Completed milestone — remote dogfood plus PostgreSQL portability

The product milestone passed. The remote-Turso ref-journal completed **15 of
15** 12-hour cycles over **7d 7h 27m**, retaining one checkpoint per cycle with
zero attempts, infrastructure retries, or relaunches. Hourly ticks launched those
cycles when they became due. Its deliberate
driver-before-activation and worker-after-checkpoint probes recovered with the
expected counters, and idle periods consumed no resident worker. PostgreSQL 17
also passes the identical six-surface conformance suite, including native
claim concurrency and the emit/await event race; that work merged in PR #16.

Repository health is a separate verdict. The seven nightlies from September
1–7 failed before TLC because the upstream `v1.8.0` prerelease artifact changed
under its pinned checksum. `pnpm verify` and all 32 fuzz shards stayed green:
this was verification infrastructure failure, not a protocol counterexample.
The closeout vendors and verifies the exact known-green checker so an upstream
asset replacement cannot silently turn the proof gate off again; see
`postmortems/nightly-2026-09-07-mutable-tla-artifact.md`.
Repository health returned fully green in [recovery run
34138471466](https://github.com/ejc3/durablerun/actions/runs/34138471466):
`pnpm verify`, all 32 deep-fuzz shards, and all six isolated full-volume TLA
targets passed. Later closeout commits only correct the redistribution and
milestone records and do not change the checker, scripts, model, or configs
validated by that run.

## Current milestone — the live week: the deployed alpha, operated for seven days

The operable alpha, the milestone below, built an operator's commands and held
them to a week inside a harness. This milestone is that week on the deployed
alpha. It is receipt M1, which the milestone below kept outside its exit test
and which is the last line of this one. For at least 168 hours the hosted
example runs `periodic-digest` once an hour on the release alpha.1, over the
deployed database after the CLI migrated it. A purge each day keeps the queue's
row counts at or below the bound. An operator who holds the CLI and the store
URL finds, names and clears one cause that a second person sealed. `pnpm
week-receipt` accepts the receipt of the week, and the receipt is committed.

**Status: CURRENT (named 2026-11-08, at main `e313586`).** On that day the
maintainer delegated what the close of the operable alpha left open, with the
word to do the right thing: the naming of this milestone, the decisions the
milestone below still held, a read of the last folds that no review had
followed, and the difference between `specs/Scheduler.tla` and the code. The
Decisions paragraph below records what was decided under that delegation, and
the maintainer may reverse any of it. Line 45 is met. Line 46 is not met. Line
47 is not met and has not started: it waits on what the Held paragraph below
names.

**Exit test:**

45. PR5.6: a store that refuses a credential says so. Before PR5.6, on every
    dialect, a rejected password or token reached a caller as a
    StoreUnavailableError and the CLI exited 6. DESIGN.md's table called exit 6
    safe to repeat, with retries capped because a wrong store credential exited
    6 too, so a caller that followed the table repeated a command that failed
    the same way until its cap. A statement the credential may not send was a
    PermanentStoreError on PostgreSQL and MySQL, exit 7, and an outage on
    libSQL. The week's workflow
    runs unattended and its token can expire. After PR5.6 both refusals reach
    a caller as one error type of core, which is neither an outage nor a
    permanent answer to a statement, on the three dialects. An executor decides
    it from a value the driver's error carries, a SQLSTATE, an error number or
    on libSQL the HTTP status of the server's answer, and never from message
    text. Core holds one definition of the kinds of failure an executor raises.
    The SDK's control of a pass, the hosted handler and the CLI each switch on
    it, so a kind with no arm fails typecheck. A worker pass spends none of a
    task's attempts on the new kind, and the hosted handler answers it 503, as
    it answers an outage. Every command of the CLI that opens a store exits 4
    for it, but for a read that follows an answered write: the command table
    declares 0 there, and the command reports the refusal as not read, as it
    reports an outage. The week receipt's checker reads every kind of store
    failure the CLI prints for a purge, and a case over core's definition holds
    that, where the checker held two kinds written by hand before. DESIGN.md's
    table, its paragraph on exit 6, its paragraph on the week receipt and the
    README's section on operating a deployment say all of it, with what is not
    typed: a `ws:` or `wss:` URL, whose driver carries the status only in a
    message, and the answer of a hosted server to a write under a token that
    may only read, which is not known. A hosted libSQL server, measured on
    2026-11-08, answers 401 to a token whose signature it does not accept and
    to no token, and 400 to a token that is no token at all, which stays an
    outage. The cases: one conformance case opens the store with a refused
    credential on each dialect, through a member of the fixture, and sees the
    type. On PostgreSQL and MySQL that member is a wrong password, and a
    second case there uses a role that may connect and may not write. On
    libSQL, where a file takes no credential, the member is the driver against
    a loopback server that answers 401 and 403. A case of the SDK hands a pass
    the type and sees no attempt spent. A generated case over every command
    that opens a store sees exit 4. Red: before PR5.6 the cases of a wrong
    password saw an outage and exit 6, and the cases of a role that may not
    write saw a permanent answer and exit 7. This is met. The type is
    `StoreAccessRefusedError` in packages/core/src/errors.ts, where
    `STORE_FAILURE_TYPES` and `storeFailureKind` are the one definition of the
    kinds. In packages/conformance/src/executor-errors.ts, "types a credential
    the store refuses apart from an outage and from a permanent answer, for a
    read, for a write and for a call of the port" runs on the three dialects,
    and "types a write under a credential that may only read as an access
    refusal, answers its read, and changes nothing" runs on PostgreSQL and
    MySQL. In packages/sdk/test/run-worker.test.ts, "a pass that meets a refusal
    of the store's credential spends none of the task's attempts: its row holds
    no attempt and no failure, and its run is the one that was claimed" is the
    SDK's case. In packages/cli/test/fault-surface.test.ts, "<verb> exits 4 at
    every batch, but for a read that follows a write the store answered, where
    it exits as the table declares and says what was not read" is generated once
    for each command that opens a store, and "met both endings: a command that
    exits 4, and a read after an answered write that does not" fails unless both
    were seen. In packages/cli/test/cli-dialects.test.ts, "every store command
    exits 4 for a store that refuses its credential, with the kind
    store-access-refused in text and with --json, and prints the credential in
    no stream" runs on each dialect. In packages/driver/test/hosted.test.ts,
    "answers every kind of store failure core names: 503 for an outage and for a
    refused credential, 500 for the rest" holds the handler. In
    packages/cli/test/week-receipt-documents.test.ts, "reads what the CLI prints
    when a purge meets each kind of store failure: a run that took nothing for
    an outage, a refused credential and a permanent answer, and no run for a
    schema error" walks core's definition. The cases of a wrong password were
    committed failing first and were seen failing by name on the three dialects:
    an outage, and exit 6. The cases of a role that may not write were seen
    failing by name on PostgreSQL and MySQL over the sources main held: a
    permanent answer, and exit 7.
46. PR5.9: a timeout handed to a pass is not lost. PR5.7's read of the code
    against the model found the defect on 2026-11-08. A pass that is handed a
    timeout wake can end before the await's answer is saved in two ways: by
    another flow's sleep, whose suspension clears the wake, or by another
    flow's await that parks the run on another event, which puts its own wake
    in the place of the timeout. On main, a task that joins `ctx.sleepFor(100)`
    and `ctx.awaitEvent('go', { timeoutSeconds: 30 })` under one `Promise.all`,
    the sleep first, and whose first pass registers the await, has the await
    answered by an event emitted 110 seconds after it timed out, and with no
    such event it times out at 160 seconds. The same two calls with the sleep
    started first and awaited first lose the timeout too. With the await first
    it times out at 30. Which suspension the first pass takes is a race between
    two calls of the store, so the case fixes it, and a pass whose first
    suspension is the sleep registers the await only at the next pass and loses
    nothing. After PR5.9 the answer a wake carries is durable before the pass
    that was handed it suspends, completes, fails or parks, and an await that
    was registered answers its timeout at its deadline whatever another flow of
    its pass does. One pass stores nothing for its wake: a pass of a task that
    is rolling back, because the store refuses its steps, and its runs carry
    the wake on. The rule is checked in two places: a watch on every store a
    test of the SDK builds, which fails a pass that is handed a wake at the
    first other call it makes under its claim before the answer is stored, and
    the loader's list, the one thing a context is made of. The SDK's generated
    surface makes this shape of task under that watch.
    Red: the case of the two orders with the first pass fixed, seen failing on
    main. This is met. `packages/sdk/test/wake-answer.test.ts` holds it, and
    runs on each selected dialect. The case `an await that times out at 30
    seconds and a sleep of 100, <joining>, where <first>, and <emit>: the await
    answers at its own deadline` joins the two calls six ways, fixes the first
    pass both ways wherever the joining leaves the race, and emits nothing, an
    event at 60 seconds, or an event at 140. On main's SDK the cases of `the
    sleep started first, the two joined by Promise.all` and of `the sleep
    started first and awaited first`, where the await registers first, fail by
    name with each emit, on libSQL, PostgreSQL and MySQL. The one place is the
    loader `replayCheckpoints`, which stores the answer before the task
    function runs: the case `stores the marker and then the answer before the
    task function runs, and stores nothing where the answer is` holds it, and
    `ReplayContext` refuses a list that is not the one the loader returned for
    its run, or that has made a context already. It checks the list object and
    the run object and nothing else: a list emptied after it was loaded, and a
    list loaded through another store for the same run, are both taken, and
    `wake-answer.test.ts` runs both. The
    generated surface, `replay-equivalence.test.ts`, draws a sleep and an await
    that times out, started together in both orders under each of three
    joinings, and beside a flow that parks the run. The rule is held on every
    store a test of the SDK builds, which is wider than the generated surface:
    `watchingWakes` fails a pass that is handed a wake and makes any other
    call under its claim before the answer is stored (`fails a pass that is
    handed a wake and suspends for a sleep before it stores the wake's
    answer`), and one case reads the test files to see that each store is
    watched. Its false negative is written and run: `passes a pass that stores
    the answer when the pass after it waits again under another step, which
    loses the timeout all the same`. The park on another event has its own
    case, `an await that times out beside a flow that parks the run on another
    event: the await answers its timeout, decided when it came due`, and the
    case `stores nothing for the wake of a task that is rolling back` holds the
    one pass that stores nothing.
47. The week. Receipt M1 of the milestone below holds every step, and these
    things are settled for it. The daily purge runs under `--completed-after 1d
    --cancelled-after 1d` with no failed window, so the week keeps every failed
    task and the receipt's dry run lists them. The two windows are repository
    variables, and the checker reads the completed window only to size its
    bound, so it accepts a week purged under other windows. A daily purge that
    reached the store prints the windows it ran under, and PR5.8 adds a case
    that reads them from the committed receipt: `completedSeconds` 86400,
    `cancelledSeconds` 86400 and `failedSeconds` null in every such report. A
    purge the store failed before any unit prints no window, and the dry run
    after the end sample has its failed window of an hour, so the case leaves
    both out. The receipt is committed under `receipts/`. The same case runs
    line 44's checker on it, in CI from then on, and the pull request's
    description holds what the checker printed. No document of the receipt
    names the database it was taken from, since a report prints the scheme of
    the store URL alone, and the receipt's `attestation` holds who attests and
    the instant of the seal. That the week ran on the deployed alpha is the
    maintainer's word in the pull request that adds the receipt. Before PR5.6
    the week's workflow ran the CLI of main's newest commit, so a change to a
    member of a report, merged while the week ran, would have refused the days
    before it. PR5.6 gave the workflow a repository variable that pins the
    commit it runs, and the selftest before the week, the lookups and the dry
    run after it are printed by that commit too, so main may change while the
    week runs. The workflow is turned off at the end sample, before the
    lookups are taken, because a purge after that sample deletes units whose
    lookups the receipt needs, and PR5.6 put that step in the README's
    section on a week. Red: the doctored receipts of line 44, each refused for
    its own cause, and in PR5.8 the case of the windows, seen failing on a
    copy of the receipt whose purge ran under another window.

**Outside the exit test:** two pull requests that the week does not need and
does not wait for. AGENTS.md sends work with no milestone evidence to the
options backlog. Both are here because of the delegation, and neither is on
the path to line 47. PR5.5b answers the reads of last folds. By their own
postmortems each of the twelve pull requests of the milestone below merged
with a last fold that no review followed. The delegation named the last
three, PR5.2d, PR5.4 and PR5.5. One review read each of them on 2026-11-08 and
found 40 things, two of them MEDIUM, both in PR5.2d's fold, so the folds of
the eight before them that changed code or a model are read the same way.
PR5.0's fold is not read: it changed only the record of a plan, which the
pull requests that built each line rewrote. PR5.5b fixes what the reads
find, adds the postmortem that records every read, and corrects the entries
below and the postmortems that still say nobody read those folds. Until it
merges they still say so. PR5.7 is an option of
the backlog below whose trigger, the maintainer's word, came. It brings
`specs/Scheduler.tla` to what the code does to a run's wake fields when the
run suspends, chains or completes. Its read of the code is what found the
defect of line 46.

**Decisions (2026-11-08, under the delegation; the maintainer may reverse
each):**

- Direct-store access is accepted for the alpha, as built. A database
  credential is full admin, so the CLI redacts by default, requires `--target`
  on every write that opens a store and loads no `.env`. Hosted operator routes
  with a credential of their own stay a non-goal, with the trigger the
  milestone below gives them.
- A store's refusal of a credential is typed apart from an outage. Line 45 is
  that decision, built.
- The week's retention: completed and cancelled tasks are purged a day after
  they end, and failed tasks are kept. The producer's redelivery horizon is the
  hour of its period, since the workflow enqueues only the key of the current
  hour, and a day is longer. The 3,600 second floor and the checkpoint cap of
  200,000 stand as built.
- The week's queue is driven by a second deployment of the example, with
  `DURABLERUN_QUEUE` set to `digest`. The deployed alpha's own deployment and
  its queue stay as they are. The milestone below left open whether to move
  the alpha's queue instead.
- The week's workflow runs the CLI of a commit that a repository variable
  pins, so main may change while the week runs, and the workflow is turned off
  at the end sample. Line 47 says why, and PR5.6 builds the pin.
- The decisions the plan made, which the Held paragraph of the milestone below
  lists as ones the maintainer may reverse, stand as built, and `purge` takes
  `--execute` as its one confirmation.
- The words of exit test lines 34, 37, 38, 42 and 43, which PR5.5 corrected to
  what was built, stand.
- The next alpha release comes after the week, as the milestone that follows
  this one. The week measures the release alpha.1 on a database the CLI
  migrated, and a release cut during it would put a second change beside that
  one.
- The week receipt's checker stays in apps/dogfood/src. Its option names the
  next pull request that changes it as the trigger of a move, and PR5.6 adds
  one kind of store failure to it and does not move it. The move waits on the
  maintainer's request.

**Held for the maintainer:** what only the maintainer has. A credential of the
deployed database, and a branch or a snapshot of that database for the
`selftest`: as the alpha is deployed, its host does not give the store URL or
the token back, so both come from the maintainer's own login to the database's
provider. The second deployment's place: a project on the host, of the plan
the example's README asks for, under the maintainer's account, with the five
runtime variables that README lists. The word to make each change to what is
running: the migration of the deployed database, the second deployment, and
the settings the first comment of .github/workflows/operable-week.yml lists,
two secrets and five variables today, which turn on the week's hourly write
and daily delete and two of which are line 47's windows. No command of this
milestone that changes the deployed database, its host or the repository's
settings runs before that word. A second person for the sealed injection, who
may be the maintainer when an agent is the operator. And a calendar week.

**Order:** PR5.9 comes first, because it closes a hole that loses a timeout,
and AGENTS.md ranks such a hole before everything else. PR5.6 is next: it is
line 45, and the week waits for it, because it carries the pinned commit and
the exit a refused token gives the week's workflow. PR5.7 follows PR5.9,
since the model's note says what the fix makes true, and PR5.5b merges when
its reads are answered. One pull request is in flight at a time. The week
starts when PR5.6 has merged and the maintainer has given the credential and
the word, and PR5.8 adds its receipt at least 168 hours later.

**Deferred, after the week:** A pass whose own await parked the run answers
`lease-lost` when a later suspension of the same pass is refused, and a driver
reads that as an infrastructure failure. The run and the task are right. Named
change: PR5.9b, after the week: such a pass answers `suspended`. PR5.9b also
takes the shapes that PR5.9 pins as known gaps in `wake-answer.test.ts`, and
closes each or records why it stays. They are of two kinds. The first hands two
flows that share a step name each other's rows: a sleep made alone while
another flow is between calls, and an `emitEvent` in a flow, whose store call
takes longer on one pass than on the next. The property PR5.9b restores is that
every call of the context that waits for the store has a place in the recorded
order. That changes what is stored, so it is modeled first. The second kind
waits and loses nothing: a new call made ahead of an await whose answer a pass
stored holds the claim for one beat of the heartbeat, half of the lease, on the
pass of the wake and on a later pass that makes such a call.

**Non-goals:** the next alpha release, which follows this milestone; a week on
PostgreSQL or MySQL, since the deployed alpha is on libSQL; a second queue
beside `digest`; and what the non-goals of the milestone below name, each with
the trigger given there, but for the live week itself, which this milestone
takes up. The second deployment is the one redeploy those non-goals allow,
the example app's task registration. Whether the week's workflow is turned on
again after the receipt is decided when the receipt is in.

## Completed milestone — an operable alpha: run it, inspect it, drive it, keep it small

From one terminal command, `pnpm cli <verb>`, an operator or an agent that holds
a store URL works a deployment over libSQL, PostgreSQL or MySQL. It inspects a
task by its id or its idempotency key and gets one cause from a closed table,
finds what the engine should already have advanced without being handed a task
id, reads queue depth, head-of-queue lag, lease expiries and a queue's row
counts, drives the store ports that exist today (`enqueue` with an idempotency
key, `emit`, `cancel`, `retry`, `sweep`, and one bounded `tick` of a hosted
deployment), and purges whole terminal task units older than a window the
operator names. The same commands print the same JSON over the three stores,
apart from the fields held under `dialect`, read commands send only read batches
and never migrate, and user-authored values print only with `--reveal`. The
deployed alpha keeps running alpha.1: no exit test line needs a package release,
packages/cli stays private, and a harness runs alpha.1's release assets on
databases the CLI migrated. DESIGN.md section 3.11 (the operator surface) and
section 3.12 (retention) hold the design, written by the PRs named below;
this section is the plan.

**Status: COMPLETE (named 2026-09-24 by the maintainer, at main `f25d9f7`;
complete 2026-11-08).** PR5.4 merged as PR #124, the last pull request that
owns a line of the exit test, and main at `e9af748`, its merge commit, meets
every line below, 32 to 44. Each line says that it is met and names the pull request that
owns it: lines 32, 33 and 34 PR5.3a (PR #112), line 35 PR5.3b1 (PR #114), line
36 PR5.3b2 (PR #115), line 37 PR5.3c (PR #117), lines 38 and 39 PR5.3d (PR
#119), line 40 PR5.2a (PR #113), line 41 PR5.2c1 (PR #116), line 42 PR5.2c2 (PR
#120), line 43 PR5.2d (PR #121) and line 44 PR5.4 (PR #124). Each PR marked its
own lines met, with the evidence in its own diff. Twelve pull requests make the
milestone: those ten, PR5.0 (PR #111), which wrote this record, and PR5.5, the
docs pull request that records the lines as met. Nine of them merged from
2026-09-24 to 2026-10-06. The work was paused from 2026-10-06 to 2026-11-07,
PR5.2d merged on 2026-11-07, and PR5.4 on 2026-11-08. Each of the twelve has
the postmortem of its reviews under `postmortems/`. PR5.5 had two reviews,
the second of its first fold alone. They found 18 things, none HIGH and two
MEDIUM, and `postmortems/pr5.5-milestone-close-review.md` holds them. No
review read its last fold before it merged: it was tested again. One read
followed on 2026-11-08 and found 16 things, and PR5.5b answers them. PR5.5
also added
to CI's MySQL job the five test files that run once for each selected
dialect and that the job did not run: four of the CLI, `drive-twin.test.ts`,
`drill.test.ts`, `purge-twin.test.ts` and `selftest.test.ts`, and
`retention-soak-turns.test.ts` of the conformance package. Lines 38, 39, 43
and 44 cite the four, lines 38 and 39 for each dialect, and DESIGN.md section
3.12 says the fifth holds on every selected dialect. CI's verify job ran them
on libSQL and PostgreSQL, and no job ran them on MySQL, where they passed on
2026-11-08 before the change. The job's list is written by hand, so a case of
`enrollment.test.ts` now finds the test files that take the selection of
dialects, by what each imports or reads of the selection's variable, and
requires the job that runs the script to be handed each. It finds no file
that reaches the selection only through a helper of another file, which the
options below record. No
milestone was current when this one completed. The live week, the milestone
above, was named on 2026-11-08. The maintainer's live week on the
deployed alpha is receipt M1, outside the numbered lines of this milestone and
line 47 of the one above. It is NOT MET, as its
paragraph below says, and M1 is recorded met only when its receipt exists and
line 44's checker accepts it.

**Exit test:**

32. PR5.3a (its cases stay current in every later PR that adds a verb): one
    tool, with no SQL in it, reads a store across that store's schema window.
    `doctor`, `result` and `checkpoints` run through `main(argv, env, io, ids,
    clock)` with a seeded IdSource on libSQL, PostgreSQL and MySQL, and print
    identical JSON apart from the fields under `dialect` (scheme and schema
    window), which the comparison names. One child-process run of
    `bin/durablerun.ts` per dialect asserts the exit codes of DESIGN.md's table.
    Each store package exports its readable window beside
    `CURRENT_SCHEMA_VERSION` and `MIGRATIONS`, and the CLI holds no dialect
    branch. On a libSQL database migrated only through the first five entries of
    `MIGRATIONS`, each read verb answers with the JSON it gives at the current
    version, apart from the schema version `doctor` reports as recorded. On a
    database recorded above the build's version, every verb that opens a store
    exits 5 and a dump of every table is identical before and after. A spy on
    the executor sees only read-mode batches from a read verb. Only
    `open-store.ts` under packages/cli/src imports a store package, held by
    biome's `noRestrictedImports` with an override for that file (control: a
    planted import elsewhere fails `pnpm lint`), and the opener returns typed
    ports, never an executor. `migrate` without `--yes` changes nothing, and
    with it prints each version applied. The alpha.1 release assets, installed
    into a temporary consumer the way package-smoke installs the current
    tarballs and checked against the sha256 values in
    scripts/published-surface-v0.1.0-alpha.1.json, run a spawn, claim, complete,
    emit and await cycle through alpha.1's LibsqlSchedulerStore on a libSQL file
    that `pnpm cli migrate --yes --target <its path>` took to each version from
    5 to the build's, and `result` reads what alpha.1 wrote exactly as alpha.1's
    own getTaskResult does. Red: a planted migration that adds a NOT NULL column
    with no default fails the alpha.1 cycle by name. This is met.
    `packages/cli/test/cli-dialects.test.ts`, on each dialect: "every read
    prints the JSON libSQL prints, apart from the fields under dialect", through `main` with a seeded IdSource; "a read command sends only
    read batches, each with a label the command table declares"; "every store
    command exits 5 on a database a newer build migrated, and changes no table";
    "migrate without --yes changes nothing, and with --yes prints each version
    applied"; and "bin/durablerun.ts exits with the code the exit table names
    for each outcome". `schema-window.test.ts` holds the first five versions in
    "a read of a database migrated through the first five versions answers as it
    does at the current version". `import-boundary.test.ts` holds the one
    importer in "a store package imported by any other file of packages/cli/src
    fails the lint", the planted control, and "no file of packages/cli/src or
    bin but open-store.ts names a module inside a store package", and
    `open-store.test.ts` holds the ports in "returns ports narrowed to the calls
    a command may make, and no executor"; only the opener reads a URL's scheme.
    `scripts/alpha1-compat.sh`, which `verify:packages` runs and CI's verify job
    requires (DURABLERUN_ALPHA1_REQUIRED=1), runs the cycle at every version
    from 5 to 12: `migrate --yes` reaches the build's version through the bin,
    and leaves each version below it when its store fails at the next version's
    batch. Its planted control takes the form version 10 gives NOT NULL on
    libSQL, a trigger that refuses the write, because SQLite refuses to add a
    NOT NULL column with no default, and it must fail at alpha.1's spawn naming
    `tasks.planted`. PR5.3b2's `explain` is in each of those cases but the alpha.1
    cycle: its answers are among the lines compared on every dialect and at
    version 5, it is one of the store commands held to read batches and to exit 5
    outside the window, and the bin runs it. PR5.3c's `stuck`, `stats` and `sizes` are in
    each of those cases but the alpha.1 cycle too. Their answers are among the lines
    compared on every dialect, in the case now named for every read, and among the lines
    compared at version 5, where the index of version 11 does not exist. Each is one of the
    store commands held to read batches and to exit 5 outside the window. The bin runs each,
    and runs `stuck --fail-if-any` to exit 9. On each dialect "stuck, stats and sizes print
    the JSON libSQL prints, and exit as it exits, for a queue with a move owed in every leg"
    compares them on a queue with a row to list in every leg. PR5.3d's five drive verbs
    are among the store commands held to exit 5 on a database a newer build migrated, and
    the bin runs each: `enqueue`, `emit` without `--yes` (exit 2) and with it, `cancel`,
    `retry` of a failed task and of a completed one (exit 3), `sweep`, and a `sweep` whose
    `--target` is not its store (exit 2). `tick` opens no store, so its child-process case
    is in `tick.test.ts`: "bin/durablerun.ts runs a tick of the deployment and exits 0 with
    its body, and exits 4 for a token the deployment refuses".
33. PR5.3a (extended by every later PR that adds a command): nothing
    user-authored and no store credential prints without `--reveal`. A sentinel
    planted in a task's params and headers, a checkpoint's state, an event
    payload, a completed result, a user-authored failure reason, a failed
    rollback's error (one named like an SDK halt among them), an idempotency
    key, a password and a token in the store URL, and the token in
    DURABLERUN_STORE_TOKEN appears in no stdout or stderr of any command, in
    human text or `--json`, and a key prints as its length and sha256. The same
    check holds for every fault case of line 34, every refusal, a URL that does
    not parse, a store client that refuses the URL, and an error that reaches
    the bin's last catch. The four failure reasons the engine writes
    (`$ClaimTimeout`, `$RelaunchCapExhausted`, `$InfraRetriesExhausted`,
    `$Cancelled`) print by name when the stored reason equals core's constant
    byte for byte. A failed rollback's error is redacted whole, since a rollback
    that throws an error named like an SDK halt is stored in the same shape as
    the halt, and its name prints only when it equals `$SagaStateCorrupt` or
    `$RollbackNotRegistered`, the two halt names the SDK writes. Task ids, task
    names, event names and checkpoint names print, and so do the step keys a
    checkpoint name holds. A test walks the command table and fails for any
    command that has no sentinel case. Red: removing redaction from one renderer
    fails that command's case by name. This is met.
    `packages/cli/test/redaction.test.ts` plants the sentinel in a task's params
    and headers, a checkpoint's state, an event payload, a completed result, a
    failure reason the task's code wrote and an idempotency key, and "walks the
    command table: every command has a sentinel case, and none prints the
    sentinel without --reveal", in human text and in `--json`, with the refusals
    `result` and `checkpoints` give among its lines. No verb of PR5.3a prints an
    event payload or a key. PR5.3b1's `inspect` prints an idempotency key, as
    its length and sha256, and "inspect prints no value a user wrote without
    --reveal" holds it with the key among its command lines, a key no task has
    and a refused line that carries one included. PR5.3b2's `explain` prints an ended task's outcome as `result`
    prints it, and "explain prints no value a user wrote without --reveal" holds
    it over the same kinds of command line. PR5.3c's `stuck`, `stats` and `sizes` print ids,
    task names, states, instants and counts, and no value a user wrote. Each has its
    sentinel case in the walk of the command table, with the refusals of a grace, an age and
    a limit that hold the sentinel among `stuck`'s lines, and each has its line in the
    credential sweep. PR5.3d's drive verbs print the key, the parameters and the payload
    their caller passed as a length and a sha256. Each has its sentinel case in the walk of
    the command table and its line in the credential sweep, `tick` among them, and "never
    prints the text of the payload an event holds, --reveal or not, and prints the caller's
    own only with --reveal" holds the payload an event already stores, which `emit` hashes
    and never prints. "sends its token in the Authorization header of one POST to the tick
    route, and nowhere else, and prints it in no stream" holds the tick token. Redaction removed from the result renderer fails
    "result prints no value a user wrote without --reveal". "result prints a
    failed rollback's error as its length and sha256" redacts errors named
    `$SagaStateCorrupt`, `$RollbackNotRegistered` and a name that is neither,
    and the CLI prints no name for any of them. "a credential in the store URL
    or its token prints in no stream of any command, and every command answers
    with an exit code" plants a password in the store URL, among URLs that do
    not parse and URLs a store client refuses, and a token in
    DURABLERUN_STORE_TOKEN, and reads the console and both process streams; "the
    bin prints no credential in any stream, --reveal included, for any URL of
    the credential sweep" runs the bin, and "the bin's last catch prints an
    unexpected error's name and nothing of its message or fields" holds the last
    catch. `fault-surface.test.ts` holds every fault case of line 34 to the
    sentinel, and "prints the four failure reasons the engine writes by name"
    holds the engine's four reasons.
34. PR5.3a (extended by every later PR that adds a command): the CLI has its own
    generated fault surface, as AGENTS.md requires of every new layer. From the
    command table, each command's port calls are enumerated with their batch
    labels, and each call runs on the three dialects under three faults injected
    at the executor, as the CLI sees it: crash-before (the executor rejects with
    StoreUnavailableError before the batch is sent), crash-after (it rejects
    after the batch commits) and duplicate (it delivers the batch twice and
    resolves with the second delivery's result, as SimWorld does). The command
    table declares exit 6 for the first two and the exit of a clean run for
    duplicate, except crash-after at `migrate:bootstrap` and at each
    `migrate:v<N>`, which it declares 0 by label because core's migrate reads
    the version again, and both crashes at the read `enqueue` makes of the task
    its key found, which it declares 0 by label because that read follows a
    spawn the store has answered, and each case exits as the table declares. It is a
    CLI-level injection, not SimWorld's SimCrash. A duplicated `retry` sees null
    from its second delivery, so `retry` tells its own revival from a refusal by
    a read before the write. Exit 6 (store unavailable) means the outcome is
    unknown, since the write may have committed. After each case, for every verb
    but `selftest`, running the same command again reaches the state one
    successful run leaves, compared as a dump of every table, and prints the
    state it finds as of that read: a repeated `cancel` reports the task
    cancelled, and a repeated `retry` reports the pending run it finds. This is
    why exit 6 is declared safe to repeat for every verb but `selftest`, and it
    holds because `enqueue` requires `--key`. `selftest` refuses a queue that
    already holds tasks, so its repeat class is a fresh run on a fresh queue,
    judged by that run's own output and not by the dump. Red in PR5.3a: a read
    verb that maps a StoreUnavailableError to exit 0 fails its crash-before
    case. Red in PR5.3d: making `--key` optional fails the enqueue crash-after
    case by name, with two tasks in the dump. This is met.
    `packages/cli/test/fault-surface.test.ts` runs every store command of PR5.3a
    from each starting state it runs from (`migrate` from a database that was
    never initialized, from version 5 and from one version below the build's,
    and each read from the current version) under the three faults at every
    batch it sends, on each dialect, in "<verb> from <state> under every fault
    kind at every batch it sends": each case exits as the table declares, prints
    no sentinel of line 33, and running the command again exits 0 and leaves a
    dump of every table equal to the one a clean run leaves, and a repeated read
    prints what the clean run printed. "every batch label and faultsAt entry the
    command table declares is sent from some starting state" fails a declared
    label or per-label exit that no run sends, and the red, a read that maps
    StoreUnavailableError to exit 0, fails "a read that meets an unavailable
    store before its batch exits 6 and changes nothing". PR5.3d adds
    `enqueue`, `emit`, `cancel`, `retry` and `sweep` and holds what the line says of them,
    and its red is the registered mutation `cli-enqueue-spawns-under-its-key`, which spawns
    under no key and fails "an enqueue whose answer was lost, run again, finds the task
    under its key and spawns no second one". PR5.4 adds `selftest` and holds what the
    line says of that command: after each fault the same line is refused on the queue
    it wrote to, with exit 2 and not exit 6, and changes nothing, and on another queue
    it passes and leaves the rows a run without a fault leaves. PR5.3b1 adds `inspect` to the same surface, from
    the current version by an idempotency key, which sends the read by key and
    then every batch a read by a task id sends, so each batch it declares
    (`task-id-by-key`, `task-facts` and `fake-clock`) meets every fault. PR5.3b2
    adds `explain` from two starting states: by the key of a run asleep on a
    timer, which sends `task-id-by-key`, `task-facts`, `fake-clock` and
    `get-checkpoints`, and of a parent parked on its child, where a fault also
    meets the child's reads. PR5.3c adds `event-waiters` to what `explain`
    declares, which the second of those states sends. It adds `stuck` with
    `--older-than`, which sends each batch it declares (`stuck-runs`,
    `aged-tasks` and `fake-clock`), `stats` (`queue-status` and `fake-clock`)
    and `sizes` (`table-rows`), each from the current version and each after
    the read of the schema version that every read sends. PR5.3d adds the five drive
    verbs, each from the current version over seeded tasks: `enqueue` under a key no task
    has and under a key a task holds, which makes it read the task it found, `emit` of an
    event a run awaits, `cancel` of a pending task, `retry` of a failed
    task and of a live one, which makes it read the guard again, and `sweep` of a queue with a
    deadline passed, a launch lost and a lease lapsed. A drive verb mints ids and its
    repeat is another process, so the repeat's ids go on from where the first run's stopped
    and the two states are compared with the ids each run minted read as one placeholder.
    `tick` opens no store and meets no executor, so it is not in this surface:
    `tick.test.ts` holds what it exits with for a deployment that is gone, silent,
    unavailable or no tick route.
35. PR5.3b1: `OperatorReads.taskFacts`, `taskIdByKey` and `eventState` are one
    core implementation over `SqlExecutor` and the store's tree dialect, reached
    through a factory each store exports. They return identical canonical output
    on libSQL, PostgreSQL and MySQL for every seeded state, through a new
    `operator-reads` surface enrolled beside the twelve behind the one
    enrollment door. taskFacts decodes the outcome with `decodeTaskResult` and
    `decodeRollbackOutcome`, the two decoders getTaskResult already calls, and
    for every seeded outcome, a saga's rollback and a row the decoder refuses
    among them, `inspect`'s outcome equals `result`'s. For each persisted
    integer a read consumes, a value outside `PERSISTED_INTEGER_BOUNDS`
    (fractional, negative, past `MAX_EPOCH_MS`) appears in the answer's
    `corrupt` list: it is never skipped and never throws. `taskIdByKey` recovers
    a task from its idempotency key. `parseChildSpawnKey`, beside
    `childSpawnKey` in core, returns the parent id and the replay key a child's
    reserved key was built from, and a generated round-trip case covers parent
    ids and replay keys that hold the delimiter. The parent condition of
    specs/Retention.tla and DESIGN.md section 3.12 (B5) relies on that parse.
    Every count and instant is a JavaScript number on all three dialects, and no
    list order depends on a text collation. Red: a count returned as a string
    fails that dialect by name, and deleting one field's guard fails that
    field's corrupt case. This is met.
    `packages/conformance/src/operator-reads.ts` is the `operator-reads`
    surface, and `enrollment.test.ts` holds it as the thirteenth behind the one
    door. On each dialect, "answers every seeded state with one canonical
    answer, the same on every dialect" compares eighteen states, a saga whose
    rollback ran, a saga a failed rollback halted and a fixture-built row the
    decoders refuse among them, with an expected answer written out from what
    the scenario did. Each of those cases also holds every count and instant to
    a JavaScript number, the read to one snapshot batch and the test clock's
    batch in read mode with no row changed, and the outcome to the one
    `getTaskResult` answers. "<field> outside its bounds is listed as corrupt,
    read as null, and changes nothing else" is generated from core's bounds for
    each of the nineteen persisted integers the reads consume, with a value
    below the bounds, a negative one, one past them, a fraction and text, and
    the eight integers of those tables the reads do not select get a case that
    nothing changes. "<field> holding NULL is a value, or is listed as corrupt
    where no engine path writes one" is generated for the same nineteen
    integers: the column's schema decides whether a NULL is stored at all, and
    the surface names for itself the one column whose rows never hold one,
    apart from core's own definition. "finds a task by
    its idempotency key, in its own queue alone, and a child by the key the
    engine built" holds `taskIdByKey`, "says whether an event exists and when
    it was emitted, a completion event included, and nothing of its payload"
    holds `eventState`, with an instant that is out of bounds or NULL listed as
    corrupt, and "orders waits and events by code point, which no collation of
    the database decides" holds the order under names that a linguistic
    collation and a comparison of UTF-16 code units each sort otherwise.
    `packages/cli/test/cli-dialects.test.ts` holds, on each dialect, "inspect
    prints the outcome result prints for every seeded outcome, a saga's
    rollback and a row the decoders refuse among them", and
    `packages/cli/test/inspect.test.ts` holds the read by key, the exit for a
    corrupt row, its snapshot on stdout in text whatever it exits with, a
    stored state that is not the engine's own printed hidden, and the usage.
    The two reds are registered mutations of core's
    one implementation: `operator-reads-answer-numbers`, which answers a count
    as a string, fails every seeded state of the dialect it runs on, under that
    dialect's name, and each of the nineteen `operator-reads-guard-<table>-
    <column>` mutations, which delete one field's guard, fails that field's
    corrupt case.
    `packages/core/test/child-tasks.test.ts` holds the parse under "a child's
    spawn key, read back": "answers the parent and the call site of every key
    the builder writes, whatever delimiters they hold" builds 121 keys from
    eleven parts that hold the delimiter, a digit that reads as a length, the
    reserved prefix and a character outside the basic plane, reads each back,
    and requires that no two pairs spell one key, and "answers null for a key
    the builder could not have written" refuses fifteen. The parse keeps an
    answer only when `childSpawnKey` writes the key back from it, and the
    registered mutation `child-spawn-key-reads-back`, which ends the parent id
    at the first delimiter, fails the first of those cases.
36. PR5.3b2: `explain` names the seeded cause. Seeds are built by driving the
    real engine under fake time wherever an engine path reaches the state, and
    the states no engine path reaches (unreadable, unexplained, and the corrupt
    forms) are built with raw fixture SQL, each named fixture-built. There is
    one seed for every cause in DESIGN.md's cause table: completed; failed with
    attempts exhausted; failed with attempts left and no retry asked for; failed
    by an engine reason; cancelled; pending and delayed; pending, due and
    unclaimed; asleep in the backoff of a retry; never-started in the current
    form (claimed, then deferred through `deferLaunch` before activation, by a
    real worker with no handler for the name); never-started in the alpha.1 form
    (activated, then rescheduled 15 to 24 seconds on by alpha.1's worker), built
    here by those two port calls, which the current store still has, and checked
    on real alpha.1 rows by line 44; woken and unclaimed; running under a live
    lease; running past the hung-run bound; lease lapsed and unswept; sleeping
    on a timer; sleeping past its wake; awaiting a timed event; awaiting an
    untimed event; awaiting a child, followed to the child's own cause to depth
    8; cancellation deadline passed; unreadable; unexplained; and four corrupt
    forms, a wait that outlives its event, a terminal task with a live run, a
    live task without exactly one live run, and a task and a run whose states
    differ. PR5.3d adds three, each fixture-built, for a move the engine does not take: a
    deadline no sweep cancels, a lapsed lease no sweep reclaims, and a due run no claim
    admits. `explain --json` returns the seeded cause and verdict for each.
    Never-started and an untimed await get the verdict `waiting`, never `stuck`,
    and `stuck` means that a move the driver owes is late, or that no move can
    come, as for a ring of awaits that no clock ends: a run under a live lease
    is `ok` however long it has run. Six healthy controls never come
    back `stuck`: a start delay, a sleep, a timed await inside its timeout, a
    live lease, an untimed await, and a task enqueued ahead of the build that
    registers it. The default verdict is `unexplained`, never healthy, and every
    task that a walk of the engine leaves gets a verdict that is neither
    `unexplained` nor `inconsistent`. For each waiting seed that has a clock
    transition, moving fake now to `nextTransitionAtMs` lets the engine progress
    the run, and one millisecond earlier does not. Suggestions are generated
    from the command table and parse, never contain `--yes`, and never name
    `emit` or `cancel`: for an untimed await, `explain` prints as facts the event
    name and the step. It lists no waiting tasks: the list needs a read no port
    has, and line 37 adds the read and the field. PR5.3d added `sweep` and `tick`
    to the command table, and the five causes that name them now print a suggestion filled
    only from what `explain` was given, or say what it had no value for. Red: deleting any arm of
    `diagnose` fails the case seeded for it by name, a `diagnose` that answers
    `stuck` for every live state fails the six controls, and a suggestion that
    contains `--yes` fails. This is met.
    `packages/cli/test/explain-seeds.ts` holds the twenty-nine seeds, twenty
    built through the store's ports alone and nine fixture-built, and
    `packages/cli/test/cli-dialects.test.ts` runs each on every dialect, in
    `--json` and in text, as "<cause>: <seed>" under "explain names the seeded
    cause". The never-started seed runs the SDK's `runClaimedRun` with an empty
    registry. `packages/cli/test/explain-walk.test.ts` holds the walk: "names a
    cause for every task a walk leaves, and none is unexplained or inconsistent"
    runs the conformance package's fuzz walk on libSQL over 24 fixed seeds of
    100 steps, diagnoses every task each walk leaves, and requires at least 14
    distinct causes, the backoff among them. `packages/cli/test/explain.test.ts`
    holds the rest on libSQL: "has one seed for every cause of the table, and a
    seed no engine path reaches says it is fixture-built"; "DESIGN.md's cause
    table is the one in the code, with its three constants", which also holds
    the order the causes are asked in; "the six healthy controls never come back
    stuck", with the untimed await and the task ahead of its build still
    `waiting` a year on, and the live lease read again past the hung-run bound;
    "a move the driver owes is waiting until it is DUE_GRACE_MS late, and stuck
    one millisecond later", over the five causes of that rule; "a run claimed
    once is hung one millisecond past HUNG_RUN_MS, and a run claimed again never
    is"; "a healthy first pass past the hung-run bound is not stuck, and no
    cancel is suggested for it"; "names a run asleep until its retry delay or
    its rollback delay has run, and reads a parent through to such a child"; "at
    nextTransitionAtMs the engine moves the task, and one millisecond earlier it
    does not", over the six waiting seeds a claim takes and three tasks whose
    cancellation deadline comes first, which the sweep cancels; "names the
    cancellation deadline as the next instant when it comes before the wake, and
    prints it among the facts"; "follows an await of a child one hop at a time
    to depth 8, and reports the deepest cause", over a chain of ten tasks and a
    chain of nine; "reads a ring of awaits once: a task that waits on itself,
    and two that wait on each other"; "a ring of awaits that no clock ends is
    stuck, and one that a timeout or a deadline ends is waiting"; "a parent
    parked on a child that is past the hung-run bound is waiting, as it was
    before the bound"; "says of a due run that carries the wake fields of an
    await whether its event exists"; "every suggestion emitted parses, holds no
    --yes and never names emit"; "builds a next command the parser of the CLI
    reads, for a queue whose name begins with a dash"; "withholds a next command
    it cannot fill, and says what it has no value for"; "says what each cause that
    names a drive verb suggests, filled only from what explain was given"; and "prints its answer on
    stdout whatever it exits with, and exits 10 for a row inspect exits 10 for".
    Under `diagnose`, "answers unexplained for facts no arm takes, and never a
    healthy verdict" hands it ten shapes of rows that disagree, and "says of a
    row that is not readable which row it is and which field, and quotes no
    stored value" holds what `unreadable` names. The reds are registered
    mutations: each of the twenty-eight `cli-explain-arm-<cause>` mutations
    deletes one arm and fails the case seeded for that cause,
    `cli-explain-answers-unexplained-by-default` fails the unexplained seed,
    `cli-explain-answers-stuck-for-no-healthy-state` fails the six controls, and
    `cli-explain-suggests-no-yes` fails the suggestion case.
37. PR5.3c: the finder agrees with the engine, and the gauges equal an
    independent count. On seeded queues with grace 0, the runs `stuck` lists as
    due-unclaimed are exactly the runs a `claim` takes when its limit is at
    least their number, and the lease-lapsed and cancel-overdue runs are exactly
    what a following `sweep` reclaims or cancels. `stuck --older-than` lists
    exactly the live tasks whose enqueue instant is that old, oldest first.
    PR5.3c also adds the read line 36 left out: `OperatorReads` lists the tasks
    waiting on an event, as one core implementation reached through the store
    factories, and for an await `explain` prints that list as a new field, where
    PR5.3b2 prints the event and the step and lists no task. On a seed with three tasks parked on one
    event, `explain` of any of them names all three, on the three dialects. A
    task looping through launch deferral appears there in both the current and
    the alpha.1 form, and its seed shows that under the default grace, at any
    instant between ticks of the seed's cadence, it appears in no clock leg.
    `stats` gauges and `sizes --queue` equal counts computed in TypeScript from
    the full-table dump the invariant snapshot binds, on the three dialects.
    Every gauge is capped at 1,000 and reports `atLeast`, and `stats` prints
    `quiet`, never `ok`, when every gauge is zero. Each new leg is registered in one of the
    plan test's two tables of due ranges, `DRIVEN_BY_A_DUE_RANGE` for a range that
    drives another step and `A_DUE_RANGE_ALONE` for one that drives none, with
    `boundedBy: 'LIMIT'`,
    passes the libSQL plan reader, and states its growth-oracle verdict: it
    grows with the backlog by design and is bounded by its LIMIT. `sizes` is the
    named exception, a count over one queue, registered as a text statement if
    the tree grammar refuses it. Line 32's alpha.1 harness runs at schema
    version 11. Red: `<` for `<=` in the comparison a leg's instant is held to
    fails the claim-and-sweep differential by name, at a lease that expires that
    millisecond, a dropped LIMIT fails the `DRIVEN_BY_A_DUE_RANGE` check, and a
    waiters read that answers only the task asked about fails the three-waiter
    seed by name. This is met.
    `packages/conformance/src/operator-queue-reads.ts` holds the reads of a queue
    in the `operator-reads` surface, on each dialect. "agrees with the engine,
    and with a count of the dump, on every state a walk of the engine leaves"
    runs twelve fuzz walks of 100 steps and reads each at five instants. At each,
    with no grace, a claim with room for every run takes exactly the runs the two
    claim legs list, and the sweep that follows cancels and reclaims exactly what
    the other two list. A run in both of those legs is held to being taken by an
    arm. Every row the dump shows a move is owed to, a due run, a lapsed lease or
    a passed deadline, is in the leg the engine takes or in the leg it does not,
    once, and what the legs of the second kind list is where it was once the
    claim and the sweep have run, unless the sweep cancelled its task. The
    gauges and the row counts equal counts made in TypeScript from the
    dump of every table that `snapshot` reads, the earliest counted instant
    equals the store's own next wake, and the list of the oldest live tasks
    equals a list made from the same dump, for every live task and for those 45
    seconds old. Floors fail walks that reach too little: 60 due runs, 8 sleeping
    runs past their wake, 70 lost launches, 10 claim timeouts, 3 cancellations, 1
    run in both legs, 180 live tasks that old and 10 younger. The walks leave no
    row that the engine refuses, measured, so the three legs of such rows have no
    floor, and seeded cases build them. "lists a due run that no claim admits, and
    neither a claim nor a sweep takes it unless its task is past its deadline"
    builds three such runs, two by fixture and one by a deadline. "lists a lapsed
    lease that no sweep reclaims and a passed deadline that no sweep cancels, and
    the sweep takes neither" builds by fixture one such lease and three such
    deadlines, of a pending, a running and a sleeping task, so that a store that
    reads one window of deadlines to a live state has a refused task in each.
    "does not list a run no claim admits that is younger than its window, and
    lists it once the runs ahead of it are taken" holds what a window does not
    see. "lists a move from
    the instant it comes due, as the engine takes it, and not a millisecond
    before" holds four moves of a seeded queue at the millisecond each comes due
    and one millisecond before, and a run due the instant it is spawned. "lists
    what a claim and a sweep would take from a seeded queue, under each grace and
    limit, with one canonical answer", "counts a seeded queue's gauges and rows,
    and lists an event's waiters, with one canonical answer" and "lists the live
    tasks of a queue enqueued at least so long ago, oldest first, each with its
    age, and no task that ended" hold answers written out from what the scenario
    did, the same on every dialect. "counts a row whose instant is outside its
    bounds, lists it as corrupt, and agrees with the engine about the rest" holds
    the corrupt rows, and "stops a leg at its limit and a gauge at its cap,
    beside a thousand and one due runs" and "lists the first thousand of an
    event's waiters in the order it prints, beside a thousand and two waits,
    fixture-built" hold the caps.
    `packages/core/test/operator-reads.test.ts` holds how core decodes a leg, a
    gauge, a count and a list. `packages/cli/test/queue-verbs.test.ts` holds the
    three commands on libSQL, in text and in `--json`: "lists a row in each leg
    once its move has been owed for the grace, and exits 0 for it"; "exits 9 with
    --fail-if-any when a row is listed and 0 when none is, with the report on
    stdout either way"; "lists a due run that no claim admits, names it as one,
    and exits 9 for it with --fail-if-any", and the same for "a run under a lapsed
    lease that no sweep reclaims" and for "a task past its cancellation deadline
    that no sweep cancels"; "says more than it lists for one run a claim takes
    beside thirty it refuses, and that more may lie past its window" and "leaves
    nothing unexamined for a backlog too young for the grace", which hold what a
    leg found through a window says beside its rows; "lists no healthy run: one
    under a live lease past the
    hung-run bound, and one parked on an event nobody emits", which their age
    then finds; "exits 10 for a report that names a corrupt row, before it exits
    9, and still prints the report on stdout"; "refuses a grace or a limit it
    cannot read with exit 2, and sends nothing"; "a task looping through launch
    deferral, in the current worker's form and in alpha.1's, is in no leg under
    the default grace at any instant between ticks, and its age finds it", at
    eight instants between each of four ticks, where a grace of zero shows the
    task at the last three of those instants and not at the first; "lists the live tasks enqueued at least that long
    ago, oldest first, each with its age, beside the legs"; "reports a live task
    enqueued past its bound only when its leg reads it, so the exit depends on
    the limit"; "prints quiet, never
    ok, when every gauge is zero, and active when one is not"; "exits 10 for a
    counted row whose instant is not readable, and prints its report on stdout";
    and "prints the count of one queue's rows of each table, and of no other
    queue's". `packages/cli/test/cli-dialects.test.ts` holds, on each dialect,
    the comparison with libSQL named under line 32 and "explain of any of three
    tasks parked on one event names all three, and no task parked on another".
    The libSQL plan test names the engine's four legs of `stuck-runs` in
    `DRIVEN_BY_A_DUE_RANGE`, and its four windows, the four legs of `queue-status` that read runs and
    deadlines, its three legs of live tasks and the three of `aged-tasks` in
    `A_DUE_RANGE_ALONE`, each
    with the LIMIT its text holds, and it excuses the five walks of `table-rows` by name.
    That LIMIT bounds what a window reads. It bounds what an engine's leg reads only
    beside rows the engine takes: the leg reads every row the engine refuses until it has
    the limit and one row to answer.
    `packages/store-postgres/test/query-plans.test.ts` pins the index each
    statement reaches its rows through, and
    `packages/store-mysql/test/query-plans.test.ts` holds the rows each batch
    walked beside a history and beside a backlog. `scripts/alpha1-compat.sh` runs
    alpha.1's cycle at each version from 5 to the build's. The three reds are registered
    mutations. `operator-finder-lists-a-move-at-the-instant-it-comes-due` writes
    `<` for `<=` in the one comparison core holds a leg's instant to, and fails
    "lists a move from the instant it comes due, as the engine takes it, and not
    a millisecond before a lease expires", where the finder must list the run the
    sweep then takes. `plan-a-driving-due-range-is-bounded-as-its-entry-says`
    drops the LIMIT from the runs a predicate admits, and fails the plan test's
    check of `DRIVEN_BY_A_DUE_RANGE`, as
    `plan-a-due-range-alone-is-bounded-as-its-entry-says` does for the read of
    live tasks and `A_DUE_RANGE_ALONE`.
    `cli-explain-lists-every-waiter-of-the-event` lists only the task asked
    about, and fails the three-waiter seed.
38. PR5.3d: drive verbs are the ports and nothing else. After each of `enqueue`,
    `emit`, `cancel`, `retry` and `sweep`, a dump of every table equals the dump
    the same port call leaves on a twin database with the same seeded IdSource,
    through `main()` on all three dialects, and line 32's child-process runs
    cover the bin. `emit`, `cancel` and `retry` without `--yes` change nothing,
    exit 2 with `confirmation-required`, and print what they would do, unless
    the command refuses for another cause first, as a `cancel` or a `retry` of
    a task the read does not find (exit 8) and an `emit` of a reserved name
    (exit 3) do (control: with `--yes` the dump changes). Every write that opens a store and has no
    `--target` equal to the opened URL's host (or its path for `file:`) exits 2
    and changes nothing (dump control); `tick` opens no store, and its origin
    check below is its target check. Nothing falls back to TURSO_* or
    DURABLERUN_QUEUE, and `enqueue` without `--key` exits 2. `cancel` on a task
    whose saga began refuses without `--halt-rollback` and prints the rollback
    facts taskFacts carries, because cancelling a rolling-back task halts the
    saga (DESIGN.md section 3.10). Every refusal names its cause from a read of
    the post-state. `retry`'s naming read is built from the retry guard's own
    conjuncts, one boolean per conjunct, and the test enumerates the conjuncts
    and plants each cause they give, by engine drive where one reaches it and by
    raw fixture SQL otherwise, so a conjunct with no cause fails by name. The
    causes are the nine the comment on `retryTask` in packages/core/src/ports.ts
    lists, and a saga that began, which the guard also refuses (DESIGN.md
    section 3.10) and the comment does not list; PR5.3d corrects that comment. A
    `cancelTask` false separates an absent task from an already-terminal one by
    state, and an `emit` of a `$` name answers `reserved-name`. The exit-code
    table in DESIGN.md equals the one in the code (a test parses both). On the
    v5-only fixture, each drive verb either passes the twin-dump comparison or
    exits 5 naming both versions, and the list of verbs allowed at v5 is data
    the test enumerates. `tick --url` against a loopback hosted router returns
    the router's tick body, sends the token only in the Authorization header,
    only to the origin of DURABLERUN_BASE_URL and only over https (loopback
    excepted), and exits 4 on a wrong token. A mismatched `--url` sends nothing:
    a loopback listener records no connection. Red: removing the naming read
    fails the retry cases by name, a write without `--yes` fails the dump
    control, and dropping the target check fails its case. This is met.
    `packages/cli/test/drive-twin.test.ts` holds the twins. "every drive verb leaves the
    dump its port call leaves on a twin, at the build's schema version" runs on each
    dialect: each verb's steps run in order against one pair of databases built by the same
    calls with the same seeded ids, and after each step the two dumps are equal and the
    command's answer is the port's. "leaves the dump its port call leaves on a twin the
    same walk built, after every command" does the same on libSQL over ten walks of 100
    steps, with floors under the 241 commands it ran (9 revivals, 60 cancellations, one saga
    spared, 12 transitions swept, 10 spawns and 22 emits). The version gate is data: "every drive verb
    leaves the dump its port call leaves on a twin, at every version from 5 to the build's"
    runs each verb's twin at each version of the libSQL window. Every verb passes at every
    version, so all five are allowed from version 5, and the list of the verbs is the list
    of the write commands of the command table. "a drive verb exits 5 on a database below
    the window of its store's reads, names both versions, and changes nothing" holds the
    refusal on each dialect: version 4 on libSQL, and one below the build's on PostgreSQL
    and MySQL, whose windows are the build's version alone. `drive-verbs.test.ts` holds the
    rest on libSQL: the `--target` control and the `--yes` control, each with a dump of
    every table, no fallback to TURSO_* or DURABLERUN_QUEUE, `--key` required,
    `--halt-rollback` with the rollback facts, `reserved-name`, an absent task apart from
    one that ended, and the retry causes, in "plants a state for every conjunct of the
    retry guard, and between them every cause the CLI names" and one case for each of the
    thirteen conjuncts, which plant the conformance package's own states.
    `tick.test.ts` runs `tick --url` against the driver package's hosted router behind a
    listener on the loopback address, at a port the operating system picks, and
    `exit-table.test.ts` holds the exit table. The reds are registered mutations:
    `cli-retry-names-the-conjunct-that-refuses` drops the naming read and fails the retry
    cases, `cli-emit-changes-nothing-without-yes`, `cli-cancel-changes-nothing-without-yes`
    and `cli-retry-changes-nothing-without-yes` fail the dump control, and
    `cli-a-drive-verb-names-its-store` fails the target case. The fold of the review moved
    the `--halt-rollback` refusal into the store's own statement: without the flag `cancel`
    passes `unlessSagaBegan` to `cancelTask`, and "leaves a task uncancelled when its saga
    begins between the read and the write, and prints the rollback facts" holds a saga that
    begins after the command's read. The twin of `cancel` runs both shapes of the call, and
    each step of each twin also holds that the command sent a batch of its port call.
39. PR5.3d: the operator drill. A script holding only `runCli(argv, env)`, a
    store URL and a loopback hosted-router URL finds each planted cause without
    being handed a task id, and `explain` names the cause the builder wrote down
    before the CLI ran. For verdict `stuck`, the script appends `--yes` itself
    to the suggested command where the command table requires it, runs it, and
    the run moves to a terminal or healthy verdict. The stuck causes planted are
    lease lapsed and cancellation overdue (cleared by `sweep`), and due but
    unclaimed (cleared by `tick --url` against the router). Two causes are found
    without an id and named `waiting`: never-started, built by a real worker
    that lacks the handler, and an await on an untimed event nobody emits. For
    those two, the script acts as the human, runs `cancel --yes`, and each run
    ends cancelled. No healthy control comes back `stuck`. Red: dropping the
    aged-live leg makes the never-started and awaiting cases fail by name (not
    found), and a suggestion the command table cannot parse fails. This is met.
    `packages/cli/test/drill.test.ts` runs the drill on each dialect, in "finds each
    planted cause without a task id, clears what is stuck by the command explain suggests,
    and cancels what waits on nothing". The script holds a function that runs one command
    line, and the store's URL. It learns which commands take `--yes` from `help --json`. It
    asks `stuck --older-than 2m`, asks `explain` about each
    task listed, runs what `explain` suggests for a verdict of `stuck`, and cancels the two
    that wait on nothing. One `sweep` clears the lapsed lease and the overdue cancellation,
    one `tick --url` against the router completes the due run, and the two cancels end the
    never-started run, which the SDK's worker parked for want of a handler, and the untimed
    await, which the router's own worker parked. Two healthy controls are found by their
    age and stay as they are, and two more are in no list. A row no claim admits,
    fixture-built, is planted beside them: `explain` names it `due-run-no-claim-admits`
    and suggests `inspect`, and after the sweep and the tick `stuck` lists it still. "finds
    neither the run that never started nor the untimed await without the leg of aged live
    tasks" is the control. The reds are registered mutations:
    `cli-drill-finds-each-planted-cause-without-an-id` takes the leg of aged live tasks out
    of `stuck` and fails the case with both named not found,
    `cli-drill-runs-each-suggestion-as-it-is-printed` prints a suggestion the table cannot
    parse, and `cli-drill-clears-what-is-stuck` suggests a sweep for a due run.
40. PR5.2a (spec first, no SQL): specs/Retention.tla passes TLC on each config:
    a spawning parent in the child's queue, one in another queue, a task with no
    parent, and a liveness config under weak fairness. It holds WholeUnit,
    PurgeOnlyDeadAndOld, ReplayableParentKeepsChild, NoStrandedWaiter,
    CarrierKeepsEvent, RevivalSeesWholeUnit and AwaitOnPurgedIsRefused, and the
    liveness property AgedUnblockedIsPurged. Every guard mutant in
    specs/Retention.mutants.json is refuted by a named invariant. Each probe
    config shows its named violation, including one that lifts the
    third-party-handle assumption to show that the loud refusal is reachable,
    and one for a task ended by a build before child tasks, which has no
    completion event. The model's actions are ledgered in the no-batch form
    (`Purge -- the purge batch lands in PR5.2c2`), because the spec ledger
    refuses a quoted label that no store sends. PR5.2c2 turns them into
    mappings, as it since has, and each invariant names its executable twin. Red: deleting a
    conjunct of Purge's guard that states one of B1 to B5 while TLC stays green
    fails the mutant check, and each of those conjuncts has a mutant. The one
    other conjunct, `~purging`, is the whole-unit probe's own switch: it is
    false in every pass configuration, it states no part of the barrier, and no
    mutant names it. This
    is met. The maintainer approved the two contract changes of DESIGN.md
    section 3.12 on 2026-10-03, which that pull request waited for. `pnpm verify:tla` finds no error on four
    configurations: the parent in the child's queue, in another queue, no parent
    (which also lets an older build end the child under a wait and lifts the
    third party's window), and a policy that purges failed tasks.
    `scripts/tla.sh` holds every configuration of a model to one set of checked
    properties, so all four run `SpecFair` with `AgedUnblockedIsPurged` and no
    configuration runs liveness alone. Each of the 18 mutants in
    specs/Retention.mutants.json fails the property it names. They delete B1's
    policy and age halves, B3, B4 and B5 from `PurgeChild`'s guard and B1's two
    halves from `PurgeHolder`'s, and change what the batch deletes and what an
    await registers. The 14 probe configurations find their witnesses,
    `RetentionProbeLateHandle` and `RetentionProbeLegacyNoEvent` among them. The
    ledger listed `PurgeChild` and `PurgeHolder` as `-- the purge batch lands in
    PR5.2c2` until that pull request mapped them onto `purge-unit`, and section
    3.12's table names each property's executable twin. No
    property holds two parts of B5, the block of a parent that is rolling back
    or failed with a saga and the admission of a completed or cancelled parent,
    so no mutant names them: the model's header and section 3.12 say why, and
    line 42's grid holds them.
41. PR5.2c1: before any delete path exists, the stamp and the checkers are
    proved. For each label in `TERMINAL_BATCH_LABELS` (`complete`, `fail`,
    `fail-rollback`, `cancel-task`, `sweep:cancel`, `sweep:lost-launch` and
    `sweep:claim-timeout`), with the cases generated from that list so that a
    terminal label added later is covered, a batch that ends the task sets
    `tasks.fence_at_ms` to the ending instant, and no label's cell from a
    terminal pre-state moves it, apart from `retry-task`, which revives a failed
    task and restarts its age. `engineHistoryViolations` gains three conditions:
    every task row has a run, the half of specs/Retention.tla's `WholeUnit` that
    DESIGN.md section 3.12 says has no executable twin today; a live or
    revivable task's `$spawn` memo names an existing task; and a wait on a
    completion event has its task or its event. Each condition has a
    raw-fixture-SQL red, and every existing surface stays violation-free. Red: a
    terminal path that leaves `fence_at_ms` NULL fails its case by name. If such
    a path exists today, its fix lands in this PR as its own red-then-green
    pair. This is met. The stamp cases and the cells passed on their first run
    on the three dialects, so no terminal path they run left the stamp NULL or
    wrong, and the engine is unchanged. `packages/conformance/src/retention.ts`
    is the `retention` surface, the fourteenth behind the one enrollment door,
    which line 42 extends. A label is not a path, so the stamp cases are
    generated from the shapes `corpus/labels.json` declares for the labels of
    `TERMINAL_BATCH_LABELS`, nine shapes when this line was met and ten since PR5.3d gave
    `cancel-task` a second, and "ends a task through every
    shape a terminal label compiles to" fails by name when a shape has no case.
    On each dialect, "<label>/<shape>, <path>: the batch stamps the task it ends
    with the ending instant" ran eleven paths when this line was met, and runs thirteen
    since PR5.3d: a completion; a failure no retry
    follows, outside the rolling-back phase and inside it; a failure whose retry
    the attempt cap refuses; a failed rollback no retry follows, and one whose
    retry cannot be placed; a cancellation of a task no worker has claimed and
    of one a worker is running; a cancellation asked to spare a saga, of a task no
    worker has claimed and of one whose registered step started and whose saga has
    not begun; and the three sweeps. The task is made ready at
    one instant and ended at least 2.5 seconds later. The batch sent must be of
    the shape, the ended row must name the statement the path names, and the
    row's stamp and the completion event's instant must both read the ending
    instant. What the inventory does not hold is in the entry of this pull
    request under Phase 5. "<label> leaves the stamp of a <state> task where its
    ending put it" is generated for each of the 21 write labels and the three
    terminal states, 63 cells a dialect, and the cell of `retry-task` over a
    failed task expects the stamp at the instant of the revival. Each cell holds
    that the label's batch was sent once the task had ended: by the call that
    names the ended task, and for the three sweep labels, which name no task, by
    a sweep of its queue, whose batch holds nothing of the ended task. Three
    more cells replay a parent's spawn of a child that has ended.
    `packages/conformance/src/retention-rows.ts` holds the three conditions as
    `retentionViolations`, the fourth checker `engineHistoryViolations` runs:
    `task-without-a-run`, `spawn-memo-without-its-task` and
    `completion-wait-without-its-task-or-event`. "names a task row whose runs
    are gone", "names the spawn memo of a live task whose child is gone" and
    "names a wait on the completion event of a task that is gone with its event"
    write those rows with raw fixture SQL on each dialect. Each failed by name
    on libSQL, PostgreSQL and MySQL before its condition existed, answering an
    empty list where its one finding was expected.
    `packages/conformance/test/retention-rows.test.ts` holds the edges of each
    condition, `packages/sdk/test/child-tasks.test.ts` holds that the memo and
    the wait the SDK writes are the ones the checker reads, and
    `packages/conformance/test/retention-reds.test.ts` runs each stamp case and
    each cell over a store that does what the case forbids. The red: with core's
    generated update writing NULL for the instant, all eleven stamp cases failed
    by name, seven of them reading a NULL ending stamp, and with the
    `task-terminal` statement alone writing NULL, the two cases that end a task
    through it failed and the other nine passed. The registered mutations
    `terminal-batch-stamps-the-ending-instant` and
    `the-task-terminal-statement-stamps-the-ending-instant` hold those two
    plants to the case of `fail` with a retry at the attempt cap. A statement
    that writes a task row and leaves the instant out is refused when its batch
    is built. Twelve more registered mutations hold a shape with no stamp case,
    the helper's fourth checker, and the three conditions with their edges.
42. PR5.2c2: purge removes exactly what the model allows, whole units only, on
    the three dialects. The barrier grid crosses terminal state (completed,
    failed with a saga, failed without, cancelled) with spawning-parent state
    (none, absent, live, rolling back, completed, cancelled, failed, failed with
    a saga), parent queue (the child's or another), holder (a run of another
    unit, in any state, that holds the child's outcome payload, which blocks; a
    run of another unit that names the completion event with no payload, which
    must not block; a wait naming the event; none) and age (window minus 1 ms,
    0, plus 1 ms): 768 cells at a small unit. Unit size (the checkpoint cap
    minus one, at the cap, and past it) is crossed only with one barrier-clear
    cell per terminal state, 12 more cells, so 780 cells a dialect. In every
    cell, what purge removes equals a TypeScript oracle written from the model
    over a table dump, never over a live task, and after each purge
    `engineHistoryViolations` is empty. A consequence oracle then drives the
    parent forward through the store ports: repeating its spawn key returns the
    same task id with `created: false`, its await of the child is never refused,
    and a woken parent's payload survives. Fuzz walks with a `purge` op under
    fake time hold the same checks. Crash-before, crash-after and duplicate at
    the purge label leave a whole unit or none. A contest of four purgers beside
    a claimer, a sweeper and a spawner reusing purged keys shows `deadlocks() ==
    0` on PostgreSQL and MySQL, whole units after every round
    (run-owner-missing, checkpoint-owner-run-missing, wait-run-missing,
    task-without-a-run, and every completion event names an existing task), and
    no spawn throwing the
    error for a lost task insert. No purge statement uses SKIP LOCKED. The
    native purge-versus-await race runs in the shared `retention` surface on
    every dialect. Core refuses a window under 3,600 seconds. Each barrier
    conjunct, the window comparison, the unit's statement order, the event lock,
    and SKIP LOCKED added to one purge delete has a registered mutation killed
    by its own case, and the unfiltered mutation audit is clean. Line 32's
    alpha.1 harness runs at schema version 12. Red: deleting the parent conjunct
    fails its grid cell and the consequence oracle by name, deleting the carry
    conjunct fails the wake-payload-mismatch invariant, and adding SKIP LOCKED
    to a purge delete fails the contest by name, because the statement grammar
    refuses the batch when it is built. This is met. `purgeConformance`
    (`conformance/src/retention-purge.ts`) runs in the shared `retention`
    surface on the three dialects. `the barrier grid` holds the 780 cells, of
    which the oracle lets 136 units go: each purge is compared with
    `purgeOracle` over a dump of the six protocol tables, and each of them is
    compared with the oracle's afterwards. `what a kept unit's parent and holder find` is the
    consequence oracle, `a purge beside an await of the same child` is the
    race, 12 at once, and `the purge beside the rest of the engine` is the
    contest, 8 rounds, with `deadlocks() == 0`. The cases of `a unit that is
    gone`, `what keeps a unit that no engine path leaves`, `what the retention
    port refuses` and `a spawn under a key whose task a purge takes` hold the
    rest. `purge-unit` is enrolled in the fault matrix, the poison matrix and
    the stale-token column, and every walk of the fuzz shards purges under fake
    time with every purge held to the oracle. Seen failing by name on libSQL: with the parent
    conjunct deleted, 16 blocks of the grid and the 4 consequence cases of a
    parent; with the carry conjunct deleted, 16 blocks of the grid and the case
    of the woken run, whose history then holds `wake-payload-mismatch`. On
    PostgreSQL, with SKIP LOCKED added to the key selection of a generated
    delete, the contest and the case of `a unit that is gone` fail by name with
    the grammar's refusal. The checkpoint cap is 200,000, measured, and the
    alpha.1 harness runs at versions 5 to 12. DESIGN.md section 3.12 holds the
    port, the batch, the cap's measurement and each property's twin.
43. PR5.2d: table size stays bounded over a simulated week, and can fail. A
    `retention-soak` surface runs on the three dialects through the one
    enrollment door. It takes 168 hourly arrivals of a seeded mix: plain tasks
    of the shape of one period of a recurring workflow; a parent with an awaited
    child that completes; a parent that fails after its child's completion woke
    it, which blocks the child's unit by parent and by carry until the parent's
    own 48-hour window; a parent that sleeps past its child's window, which
    blocks by parent; a failed task later retried; and a cancelled task. A purge
    pass runs every simulated hour under windows of 12 hours completed, 12
    cancelled and 48 failed, with fake now moved to `nextWakeAtEpochMs`. A
    control run of the same seed with retention off gives exact rows per unit.
    At each day boundary after hour 48, every counted table (tasks, runs,
    checkpoints, waits, and events named `$task-done:`, read through the read
    `sizes --queue` prints) is at most the bound built from the control's rows
    for the units the model still holds, plus one pass of lag. The bound must be
    no empty claim, or the line fails as vacuous: at the end of day 7 the
    control exceeds the bound by at least three times, and exceeds what the
    purged week holds by at least three times, in each of the four tables an
    ended unit holds rows in, which are tasks, runs, checkpoints and completion
    events. Waits are not among them. Every batch that ends a run, or parks one
    otherwise than on an await, deletes that run's waits, so an ended unit holds
    none, the control's waits
    do not grow with the week, and no purge of a correct store takes one. For
    waits the surface holds what is true and can fail: every wait read belongs
    to a live run, and no purged unit held one. Outcomes sampled before each
    purge equal the control's, each pass's purged set equals the oracle's set,
    applied until it lets nothing more go, and `engineHistoryViolations` is
    empty each simulated day. Floors, measured and recorded in the PR: purged
    rows above zero for each of those four tables; blocked-by-parent,
    blocked-by-carry and blocked-by-age each above zero, reached by the cells
    named above; and all 168 arrivals at the terminal state their seed assigns,
    at the instant it assigns, by the database clock. The `purge` verb is a dry
    run unless `--execute`, refuses under an active fake clock, refuses windows
    under 3,600 seconds, and for each unit removed prints the task id, name,
    state, terminal instant, the idempotency key's sha256, and rows per table,
    waits included. After a purge, `retry` of a purged failed task answers
    `not-found` and says the task may have been retained out. Red: a purge that
    deletes nothing fails the bound and the vacuity check, one that drops the
    age conjunct fails set equality, and a driver stopped for a simulated day
    fails the completion floor. This is met. `retentionSoakConformance`
    (`conformance/src/retention-soak.ts`) runs as the `retention-soak` surface
    on the three dialects, eleven cases under `the simulated week`, with the
    same numbers on each: the seed draws 23, 23, 33, 29, 26 and 34 arrivals of
    the six kinds, which make 253 tasks; 131 passes purge 253 units, and after
    the last window the queue holds nothing; the purges take 253 task rows, 279
    runs, 447 checkpoints, 253 completion events and no wait; 62 units are kept
    by their parent, 29 of them by their parent alone and 33 by a held outcome
    as well, and all 253 by their age; at the end of day 7 the purged week holds
    43 tasks, 44 runs, 74 checkpoints and 39 completion events, which is the
    bound, where the control holds 253, 278, 443 and 249, so both ratios are
    5.8, 6.3, 5.9 and 6.3; 5,790 sampled outcomes equal the control's; and a
    unit of the first kind holds one task, one run, two checkpoints, no wait and
    one completion event, the rows per unit line 44 uses. Both weeks together
    took 19 seconds on libSQL, 35 on PostgreSQL and 21 on MySQL, in one run of
    its final form on a loaded machine, under a limit of 600, as the comment
    at `SOAK_TIMEOUT_MS` states. Seen failing by name on libSQL, each as a
    case of `each hold of the simulated week can fail`
    (`conformance/test/retention-soak-reds.test.ts`): a purge that deletes
    nothing is over the bound in every table at every day boundary and fails
    the vacuity check by its second ratio, a policy that lets nothing go fails
    the vacuity check alone, a purge that reads a shorter age takes units the
    model keeps, a driver stopped from hour 96 to hour 120 leaves 40 of the 253
    tasks ending otherwise than assigned, and a store that leaves a wait behind
    at an ending is named. With the age conjunct dropped in core, six of the
    eleven cases fail, the case of the passes among them, and that mutation and
    two that delete nothing are registered against three of the cases. The verb
    is held by `cli/test/purge.test.ts` and `cli/test/purge-twin.test.ts`:
    DESIGN.md section 3.11 says what each holds.
44. PR5.4: the recurring workflow, alpha.1 in the loop, and the receipt checker.
    A `periodic-digest` task registered in examples/vercel-turso/src/tasks.ts
    runs one task per period under the idempotency key `digest-<period>`, makes
    one external read (a GitHub ref, through an injected observer) and one
    durable sleep, ends inside its period, and emits no caller event. Through
    the example's own tests under fake time, 48 periods produce 48 completed
    tasks, a failed period does not touch the next, and re-enqueuing a period
    returns the same task. `pnpm verify:packages` passes, so the example
    compiles against the packed tarballs. The example's migrate and receipt
    scripts call `migrate()` only when `schemaVersion()` is below 5. At 5 they
    print that the schema is ready, as they did before, and above 5 that the
    durablerun CLI manages the schema, which is tested against line 32's fixture
    at the build's version. The week runs on alpha.1:
    in line 32's alpha.1 consumer, `periodic-digest` and the example's awaiting
    task run on the alpha.1 SDK over a libSQL file the CLI migrated to version
    12, while the current CLI enqueues periods, sweeps, runs `stuck` and
    `explain` on planted causes (an unregistered name, deferred by alpha.1's
    reschedule path, and an await nobody emits), and the run purges. alpha.1
    completes the tasks the CLI spawned, `explain` names each planted cause on
    rows alpha.1 wrote, and the purged set is non-empty, holds at least one unit
    of each terminal state alpha.1 reached, and equals line 42's oracle. alpha.1
    runs under a fake clock set further in the past than the purge windows,
    which alpha.1 honours because its clock reads the same `fake_now_ms` meta
    row. The run then clears the clock and purges with the `purge` verb and
    `--execute` under windows of at least 3,600 seconds, so the verb and its
    report run on rows alpha.1 wrote. `pnpm cli selftest` sends every batch
    label the command table declares but the four the table names with a
    reason, which an executor spy compares against the table, including a
    `purgeUnit` of its own young unit that the barrier refuses, and it refuses
    a queue that already holds a row. The receipt
    checker in apps/dogfood/src/receipt.ts accepts one well-formed week receipt
    and refuses each of these by name: 6 days between first and last snapshot; a
    missing daily snapshot; a `sizes` count one row over the bound; fewer than
    160 of 168 periods found; a sealed hash that does not match the sha256 of
    the injected task id, cause and nonce; an operator explanation that names a
    different cause than the seal; a week with no `purge --execute` per day; and
    a receipt with no selftest record. The bound for each counted table is the
    start sample's count, plus (the completed window in hours plus 25) times the
    rows per digest unit that line 43's soak measured for this task's shape,
    plus the rows of the failed units, which a policy with no failed window
    keeps: a dry-run purge lists a failed unit only under a failed window, so
    the receipt's dry run names one, and it writes nothing. A unit that was
    tried again holds a run for each attempt, which the soak's shape does not
    count, so the bound of runs also allows the runs a purge report or a lookup
    shows a unit held beyond its first. A period
    counts as found from the union of the per-day `purge --execute` reports,
    which carry each removed unit's key sha256, and live `taskIdByKey` lookups,
    which are `inspect --key` reports,
    and a fixture that drops one day's purge report fails the period count. Red:
    each doctored fixture exits non-zero and the well-formed one exits zero.
    This is met.
    `periodic-digest` is examples/vercel-turso/src/periodic-digest.ts, with its
    one read in src/github-ref.ts, which asks GitHub for the commit's SHA alone
    through the one request function both of the example's GitHub readers use
    (src/github-request.ts). Its parameters name a repository and a ref,
    so an enqueue passes them with `--params`. The example's own tests hold the
    line under fake time, and `pnpm verify:packages` runs them over the build's
    packed tarballs: "48 periods are 48 completed
    tasks, each with one read and one sleep, ended inside its period", "a
    failed period does not touch the next", "enqueuing a period again returns
    the same task" and "the registry holds the digest under its name".
    src/schema.ts holds the example's one call of `migrate()`, behind the
    recorded version, and test/schema.node-test.ts holds it in four cases, of
    which "no script or source file of the example calls migrate() but the one
    that prepares the schema" reads the files. The week on alpha.1 is
    packages/cli/test/alpha1-week.ts, which scripts/alpha1-compat.sh runs
    inside `pnpm verify:packages`. It first runs the example's migrate script
    as a process on a new file, twice, where the second run says the schema is
    ready again and changes nothing, and on the same file once the CLI migrated
    it, beside alpha.1's own `migrate()`, which refuses that file. Then alpha.1's
    store and SDK run the example's `periodic-digest` and `wait-for-ready` for
    168 hourly periods, and it throws naming what differed, or prints one
    sentence of what it showed: the CLI's sweeps made one lost-launch, one
    claim-timeout and one cancellation, `explain` named
    `never-started-alpha1-form` and `awaiting-an-untimed-event` on rows alpha.1
    wrote, `purge` refused under the test clock, and after the clock was
    cleared seven purge commands took 125 units, 119 completed, 3 cancelled and
    3 failed, each command held to line 42's oracle over a dump before it and
    after it. `selftest` then passes there on a queue of its own.
    `selftest` is packages/cli/src/selftest.ts. In
    packages/cli/test/selftest.test.ts, "declares every batch label a store
    command declares, or names it with the reason it is not sent" walks the
    command table, "refuses a queue that holds a row with exit 2, prints the
    counts, and sends only reads" and "refuses a database below the build's
    schema version with exit 5, at a version its reads accept, and changes
    nothing" hold its refusals, and "exits 11 at the step that checks a call
    when that call answers of another queue, says what it answered, and runs
    no step after it, for every call it checks" bends each call in turn. The
    spy is line 34's: the fault surface records every batch `selftest` sends
    and requires each to be one the table declares, and each declared label to
    be sent. The checker is apps/dogfood/src/week-receipt.ts, which receipt.ts
    exports and `pnpm week-receipt` runs. Its cases are in
    packages/cli/test/week-receipt.test.ts, where the mutation audit reads
    them: "accepts the well-formed receipt", one case for each of the nine
    doctored receipts, which are the line's eight and one for a failed window
    longer than the shortest the verb takes, named "refuses <what is wrong>,
    for that cause and no other", and "exits 0 for the well-formed receipt and 1 for each doctored
    one, naming its cause", which is the line's red. Each doctored receipt is
    the well-formed one with one thing broken by one function. "refuses the
    receipt with any member it reads taken away, or of another type" records
    every member the checker reads of the well-formed receipt and breaks each
    in turn. "the week receipt reads what the CLI prints" in
    packages/cli/test/week-receipt-documents.test.ts hands the checker's
    readers what the commands print. The workflow is
    .github/workflows/operable-week.yml, off until a repository variable is
    set, and packages/cli/test/operable-week-workflow.test.ts reads the file
    and runs its steps against a stand-in for the CLI, under the shell GitHub
    runs a step with, which stops at the first command that fails.

**Receipt M1 (the maintainer's, outside this exit test, and line 47 of the
milestone above):** a week of at least 168
hours on the deployed alpha. Before the week, a branch or snapshot of the
production database is migrated with `pnpm cli migrate --target <branch-host>
--yes`, `pnpm cli selftest --queue <a queue of its own> --target <branch-host>
--json` passes on it, and its output goes in the receipt. An external cron runs
`pnpm cli enqueue periodic-digest --key digest-<period> --params <the
repository and the ref, as JSON> --queue digest --target <host>` hourly, on a
queue of its own that the redeployed host drives, where the period is the hour
in UTC, and `pnpm cli purge --queue digest --target <host> --completed-after
<window> --cancelled-after <window> --execute` runs at least daily with the
windows of the maintainer's policy, again until its report says no more remain.
`pnpm cli stats --queue digest --json` and `pnpm cli sizes --queue digest
--json` are recorded at the start, once a day and at the end, each at or below
line 44's bound. .github/workflows/operable-week.yml is that cron, the daily
samples and the daily purge, and it is off until the maintainer sets its
variable. A second person injects one cause (an unregistered task name, or an
await nobody emits) into the week's queue before the start sample, so the start
sample counts its rows. That person waits until the deployment has taken the
task, because right after the enqueue `explain` names `pending-due-unclaimed`
for either kind, and once the deployed alpha has taken it an unregistered name
is `never-started-alpha1-form` and an await nobody emits is
`awaiting-an-untimed-event`, which is what the operator will be shown. Then the
person publishes the sha256 of its task id, the cause as `explain` names it and
a nonce, each followed by a line feed. A hash made over an earlier cause
refuses the week's receipt, as `explanation-differs-from-the-seal`, and it
cannot be made again once the start sample is taken. The maintainer attests when the hash
was published, since the checker can prove only the hash. The operator, holding
the CLI and the store URL, finds the cause with `pnpm cli stuck --queue digest
--older-than <age>`, names it with `explain`, and clears it, adding `--yes`
themselves. At the end the receipt gains a dry run of `purge` with
`--failed-after 1h`, the shortest window the verb takes, so that it lists every
failed unit the week kept, and an `inspect --key` report for each period no
purge report names. `pnpm week-receipt <receipt.json>`, line 44's checker, accepts
the receipt. The README's section "Operating a deployment" holds the steps.
NOT MET on 2026-11-08, the day the milestone completed: no week receipt exists.
It waited then on the maintainer's supplies, a calendar week among them, and
on the decisions held for the maintainer below. The Decisions and Held
paragraphs of the milestone above say what was decided on 2026-11-08 and what
is still held.

**Order:** PR5.0, this record, and then PR5.3a come first, and together they
give a read-only tool for the deployed alpha and the harness that says whether
alpha.1 runs on a database the CLI migrated. Then PR5.3b1 (after PR5.3a),
PR5.3b2 (after PR5.3b1), PR5.3c (after PR5.3b1; it takes schema version 11), and
PR5.3d (after PR5.3b2 and PR5.3c). PR5.2a is spec first: specs/Retention.tla
under TLC and DESIGN.md section 3.12, with no TypeScript and no SQL. It depends
only on this record and holds no implementation, so it merges on the
maintainer's approval of its two contract changes (2026-10-03), ahead of PR5.3b1
to PR5.3d, and no second implementation PR is in flight. Then PR5.2c1 (after PR5.2a),
PR5.2c2 (after PR5.2c1 and PR5.3c; schema version 12 is its first commit, and it
is the one PR that can delete a task), PR5.2d (after PR5.2c2 and PR5.3d),
PR5.4 (after PR5.2d), and PR5.5, the docs PR that closes the milestone (after
PR5.4). Nothing can delete a task before PR5.2c2, and no operator can call
such a delete before PR5.2d. DESIGN.md section 3.11 is written by PR5.3a and extended by each
PR that adds a command, and section 3.12 is written by PR5.2a and completed by
PR5.2c2. The maintainer approved the two contract changes of DESIGN.md section 3.12 on
2026-10-03 and PR5.2a has merged, so they hold neither PR5.2a nor PR5.2c2. The maintainer
approved PR5.2c2's `fence_at_ms` plan-reader gate change and its released-surface change
to `FENCE_RELATIONS` on 2026-10-06, so no decision holds PR5.2c2. The
maintainer approved PR5.3c's `enqueue_at_ms` plan-reader gate change on
2026-10-04, with its metric definitions and the seven legs of `stuck`, so no
decision holds PR5.3c. A refusal
is met by a docs pull request that first rewrites the lines it touches. If a
contract change is refused, that pull request rewrites lines 40, 42, 43 and 44
so that purge keeps every unit whose idempotency key may be presented again (the
first change refused) or whose handle may still be awaited (the second).

**Non-goals:** the maintainer's live week, which is receipt M1 above; sharding
and fan-out (PR5.1), dedicated placement (Phase 6) and the WDK wrapper (Phase
7); new hosted routes, hosted cancel, retry, explain or stats, an operator
credential, and new members of the hosted authorization vocabulary, each a
released-surface change, a release and a redeploy (trigger: the maintainer wants
operators who hold no database credential); `enqueue`, `emit` and `result` over
HTTP, since every verb but `tick` runs over a direct store URL and refuses
`--url` (trigger: an operator who holds only the app URL and API token needs to
drive the deployment); an audit trail of who cancelled, retried or emitted,
which the engine does not record; retention of caller events, which would
re-open first-write-wins for names an operator emits, and removal of
PostgreSQL's `event_locks`, which needs a stated oldest supported build, so the
week's workflow emits no caller event; trimming a live task's checkpoints,
continue-as-new, and any schedule or cron primitive, so the recurring workflow
is one task per period; a recurring workflow built as a chain of `ctx.spawn`
children, which alpha.1 does not have (trigger: the maintainer wants the engine,
not a cron, to be the scheduler); a task-name check in `enqueue` (trigger: a
mistyped enqueue reaches a production queue); a `claimed_at_ms` column,
percentiles, histograms, durable per-queue counters, a metrics sink and an OTel
emitter (trigger: an operator who needs a histogram); a `wake` verb that makes a
sleeping run due early, which no port can do (trigger: a stuck class that only
such a write clears); a `tick` over a direct store, which exits 2 and names
`sweep`; publishing the CLI, store-postgres or store-mysql, cutting alpha.2, and
any redeploy beyond the example app's one task registration; queue discovery, a
stored per-queue retention policy, a web UI, a TUI, `--watch` and `--wait`;
bytes on disk, since the bound is rows; purging anything but whole terminal
units, so a row with a NULL `fence_at_ms` is kept and no listing names it, and
a unit past the checkpoint cap is kept and reported; the usage-API quota
alerting, the BLOCKED runbook and the
fleet migration sweep, which need accounts and stay under the PR5.2 entry; and
assurance machinery the lines above do not need (a fuzz-walk equality for
`stats`, a fuzz-walk check of `nextTransitionAtMs`, an SDK replay differential
for purge, a generated classifier grid, and rewriting apps/dogfood `status` onto
the new reads), with the trigger for each a wrong gauge, a wrong instant, or a
purge mutant that survives the existing checks.

**Options backlog:** not planned. Every non-goal above is in one of four
places. The maintainer's live week is receipt M1, with its own paragraph. Some
have a plan entry and stay there: sharding and fan-out (PR5.1), dedicated
placement (Phase 6), the WDK wrapper (Phase 7), and the quota alerting, the
BLOCKED runbook and the fleet migration sweep (the PR5.2 entry). Seven carry
their trigger in the paragraph above: the hosted operator routes with their
credential, `enqueue`, `emit` and `result` over HTTP, a recurring workflow
built as a chain of children, the task-name check, the `claimed_at_ms` column
with the percentiles, histograms, counters, sink and emitter, the `wake` verb,
and the assurance machinery. Of the five pieces of that machinery one was
built after all: exit test line 37 holds the gauges of `stats` to a count of
the dump on every state its fuzz walks leave. The other four are not built.
The rest are the options below, each with the event that brings it back. The
last six options are not non-goals: a move PR5.4 did not make, a check
that PR5.5's read of DESIGN.md sections 3.11 and 3.12 found narrower than the
sentences it stands behind, the words of two refusals that PR5.5 left as
they are, a case PR5.5 added that reads less than the property it holds, a
unit the purge keeps for a run that nothing reads, and a
difference between a model and the code that PR5.5 found and did not change.

- An audit trail of who cancelled, retried or emitted. The engine records no
  author of a write. Trigger: a cancel, a retry or an emit on a deployed queue
  that the maintainer has to attribute and cannot.
- Retention of caller events. A purge takes the completion event of the unit
  it takes and no event a caller emitted. An event's name answers every later
  emit with its first payload, so a name that a purge removed would take a
  second payload, and first-write-wins would hold only inside a window.
  Trigger: a queue whose `sizes` report counts more events at each sample
  while `purge` reports that no more remain.
- Removal of PostgreSQL's `event_locks`. The PR3.3 entry holds it: the row
  lock of a caller's event can be dropped once no build that takes it can
  still run. Trigger: the maintainer states an oldest supported build.
- Trimming a live task's checkpoints, and continue-as-new. Only the purge of
  a task's unit deletes its checkpoints. Trigger: a live task that holds more
  checkpoints than the 200,000 one purge may delete, or a task whose replay is
  measured to be slow by the number of its checkpoints.
- A schedule or cron primitive. The recurring workflow is one task per period,
  which an external cron enqueues. Trigger: the one the paragraph above gives
  the chain of children, that the maintainer wants the engine and not a cron
  to be the scheduler, or a week that finds fewer than 160 periods because the
  cron skipped them, which the PR5.4 entry names.
- A `tick` over a direct store. `tick` runs one pass of a hosted deployment,
  and over a store `sweep` takes back what a sweep takes and no command
  claims. Trigger: a deployment found with due runs and no tick route that its
  operator can reach.
- Publishing the CLI, store-postgres or store-mysql, cutting alpha.2, and a
  redeploy beyond the example app's one task registration. A release is the
  maintainer's. Trigger: the maintainer decides to cut one, or line 32's
  harness fails at a schema version, after which retention on the deployed
  database needs an alpha.2 release, as the paragraph below says. The
  milestone above orders the next alpha release after its week.
- Queue discovery. A command that reads or writes a queue takes its name from
  `--queue`. Trigger: the first operator who holds a store URL and cannot name
  the queue a task is in.
- A stored retention policy for each queue. `purge` takes its windows from the
  command line, with no default. Trigger: a `purge --execute` of a deployed
  queue under windows other than the maintainer's policy.
- A web UI, a TUI, `--watch` and `--wait`. Trigger: a request from the
  maintainer, or the first script that runs a read command in a loop until a
  state appears.
- Bytes on disk. The bound of line 44 counts rows. Trigger: a deployed
  database whose size, as its host reports it, grows over a week in which
  every `sizes` sample is at or below the bound.
- Purging anything but whole terminal units. A task whose `fence_at_ms` is
  NULL is in no listing, and a unit past the checkpoint cap is listed as kept,
  `oversized`. Trigger: the first `oversized` unit in a purge report of a
  deployed queue, or a queue whose `sizes` stay above the bound after `purge`
  reports that no more remain.
- Moving the week receipt's checker from apps/dogfood/src to packages/cli/src,
  beside its cases. PR5.4 did not move it: exit test line 44 names
  apps/dogfood/src/receipt.ts as the checker's home, so the move rewords the
  exit test, which is the maintainer's to decide. Trigger: a request from the
  maintainer, or the next pull request that changes the checker. PR5.6 is that
  pull request, by one kind of store failure, and the Decisions paragraph of
  the milestone above declines the move for it.
- Markers for the counts that DESIGN.md sections 3.11 and 3.12 state. The
  design-counts test holds twelve counts to the code, and neither section
  states one of the twelve, so no marker was missing. The sections state other
  counts that the code pins, with no marker: the nine conditions of the
  barrier, the ten methods of the operator's reads and the thirteen conjuncts
  of the retry guard among them. Each needs an entry in the test's table, and
  the test reads no number word past twelve. PR5.5's read found two unmarked
  counts stale and corrected them: the modules of retention, three where the
  code has four, and the instants `stats` prints, three where it prints one.
  Neither has an exported value a marker could be held to: the four modules
  are four imports of a case in core, and the gauges and the instant are
  members of a type. Trigger: the next unmarked count of those sections found
  stale.
- The words of two refusals. `enqueue` refuses an empty task name and says no
  handler is registered under an empty name. The SDK takes any name in a
  registry, and what refuses an empty name is the hosted enqueue route.
  `stuck` and `purge` refuse a duration they cannot read and say it takes a
  whole number and a unit of at most 100 years. They refuse a number of ten
  digits too, which that sentence allows: `1000000000s` is under 32 years.
  DESIGN.md section 3.11 says both as the code has them, and a message is
  code, which PR5.5 does not change. Trigger: the next change to the messages
  of those commands.
- Holding the MySQL job's list to the files a job runs. The case PR5.5 added
  to `enrollment.test.ts` read the import statements of each test file with a
  regular expression, and the list in `dialect-conformance.sh`. PR5.5b reads
  each file's syntax tree instead (`per-dialect-files.ts`): a named import, a
  namespace import whose member is read, a dynamic import, and a read of the
  selection's variable with a dot, a bracket or a destructuring, and no
  comment or string. It reads from the workflow which jobs run the script, and
  a file is run when each of those jobs is handed it. Cases hold each shape
  of the reader, and a registered mutation holds each condition of the case.
  The property is which test files run their cases for a dialect, and which
  of them a job runs. What is still not held: a file that reaches the
  selection only through a helper of another file, as a function of a shared
  module that reads the selection for it, a file that reads the selection as
  a member of a module it holds from an awaited `import()`, which was run and
  passes the case, and a job that is handed a path and runs none of its
  tests. Trigger: a test file that runs once for each dialect
  found outside the MySQL job while the case passes.
- A unit the purge keeps for a run that nothing reads. The purge keeps a
  child's unit while a run holds the child's outcome in its wake columns (B3
  of `specs/Retention.tla`, the condition `noRunHoldsTheOutcome`, which
  `purge` reports as `outcome-held`). A run that has ended holds them for as
  long as its own unit stays. So a task that awaited another task's child,
  was woken with the child's outcome and then failed keeps the child's unit
  for ever under the default policy, which keeps failed tasks, and no replay
  reads the child through that run. The read of PR5.2a's last fold found it
  on 2026-11-08, and PR5.5b changed nothing for it. Letting such a unit go is
  a change to the purge's barrier: the model first, where TLC holds the other
  eight properties with B3 deleted and `CarrierKeepsEvent` unchecked, then
  the row checker's rule that a payload on a run has its event
  (`payload/event-missing`). Trigger: a `purge` on a deployed queue that
  keeps units as `outcome-held` whose holders have all ended.
- `specs/Scheduler.tla` and what a sleep's suspension leaves on a run. Done
  by PR5.7 of the milestone above, on the maintainer's word of 2026-11-08.
  The model's `SleepSuspend`, `VoluntaryChain` and `CompleteRun` left
  `wakeEvent` and `runPayload` unchanged, and its comments said the
  implementation clears neither. The code clears them: `reschedule` and
  `suspend` share one statement (`packages/core/src/statements/suspend.ts`)
  that sets the wake columns to NULL, and `complete` sets them to NULL too.
  The three actions of the model clear them now, and its property
  `WakeConsumedByItsPass` holds that they do. The regression case this entry
  named, "a consumed event wake is cleared by reschedule", ran on libSQL
  alone. It is retired: the cases under "a wake is consumed by the transition
  that ends the pass it was handed to" in the conformance suite hold the same
  on every dialect.

**Held for the maintainer:** each of these is a supply or a decision that only
the maintainer has, and no PR of this milestone made it. Supply: a Turso
database URL and token for the deployed alpha and a branch or snapshot of it for
the selftest (ideally a read-only token too, which the repository cannot show
Turso mints), the Vercel project and its CRON_SECRET with the example app
redeployed once with `periodic-digest` registered and run with
`DURABLERUN_QUEUE` set to `digest`, since a host drives only the one queue that
variable names (so the build runs as a second deployment, unless the maintainer
moves the alpha's own queue), the repository variable and secrets for the week's
workflow, which the first comment of .github/workflows/operable-week.yml lists
and which turn on an hourly write and a daily delete against the database the
maintainer pins, a second person for the sealed injection, and a calendar week. The
migration of the deployed database: the CLI migrates it with the alpha.1 host
left running, only after line 32's harness is green at the build's version,
after a snapshot or branch which the CLI migrated and on which `pnpm cli
selftest` then passed, in a quiet window
with the finding query from the version 10 comment in
packages/store-libsql/src/schema.ts run first (crossing version 10 held the
libSQL writer 14.9 seconds on a cold 4.5 GB file, and under half a second with
no call failing when that query ran first under no write lock), with a dry-run
`purge` read before the first `purge --execute`, and never followed by the
example's own migrate or receipt script from an alpha.1 checkout, whose
`migrate()` takes a database at versions 0 to 4 up to 5 and refuses one recorded
above 5; if the harness fails at some version, the deployed database stays at 5
and retention there needs an alpha.2 release. Retention numbers: the completed and
cancelled windows, whether failed tasks are ever
purged (the plan keeps them, so a failed parent keeps its children), the
producer's redelivery horizon, the 3,600 second floor and the checkpoint
unit cap, which PR5.2c2 measured and set at 200,000 where the plan proposed
5,000. No longer held: the maintainer approved on 2026-10-03 the two contract
changes PR5.2a writes into DESIGN.md section 3.12, that an idempotency key
dedupes for the window of its task's terminal state and that a child handle is
valid until its unit is purged, after which an await is refused loudly. And on
2026-10-04 the maintainer approved the three things PR5.3c waited on, each as
built: the `gate-changes:` entry that adds `enqueue_at_ms` to the libSQL plan
reader's due columns, the metric definitions, that claim latency is
`claimLagMs`, the wait of the head of the queue, and a task's start latency,
with no `claimed_at_ms` column, no histogram and no rate, and `stuck` listing
seven legs where the plan had four. `sizes` is a statement tree, so the entry it
would have needed as a text statement was never written. And on
2026-10-06 the maintainer approved three more things, each as made. In PR5.3d
`cancelTask` gained an optional third argument, `CancelOptions`, on core's
`SchedulerStore` and on `LibsqlSchedulerStore`, the two declarations of it that
the release alpha.1 published. It is recorded under `changed` in
scripts/published-surface-v0.1.0-alpha.1.json with its reason. A caller that
passes two arguments is unchanged, and a store outside this repository that
ignores the third cancels a saga its caller asked it to spare. In PR5.2c2
`FENCE_RELATIONS` in @durablerun/core gained the relations from tasks to
checkpoints and to events, which the generated deletes of a purge follow. It is
recorded under `changed` in the same file with its reason, beside
`FencedBatch`, whose generated statements take no set for a target that
carries no provenance. A consumer that names one of the five older relations is
unchanged. And the `gate-changes:` entry that adds `fence_at_ms` to the libSQL
plan reader's due columns in PR5.2c2. That is the last decision this record
holds. When the milestone completed, on 2026-11-08, the supplies, the migration
of the deployed database and the retention numbers above were still the
maintainer's, and so were naming the next milestone, cutting a release, and
whether the week receipt's checker moves beside its cases, which the options
backlog above records. The decisions that follow were still held then. The
Decisions paragraph of the milestone above records how each was decided on
2026-11-08, with the retention numbers, the name of the next milestone, the
place of a release and the place of the checker. Whether
direct-store access is acceptable: a database credential is full admin and
bypasses the host's authorization, so the CLI redacts by default, requires
`--target` on every write that opens a store and loads no `.env`, and the
alternative, hosted operator routes with their own credential, is a non-goal
here. Whether to type a store authentication or authorization failure apart from
an outage: then a rejected password or token reached the caller as a
StoreUnavailableError, so under the plan it exited 6, which the table calls safe
to repeat, and a forbidden write reached the caller as a PermanentStoreError on
PostgreSQL and MySQL (SQLSTATE class 42) and, by the libSQL executor's map, as a
StoreUnavailableError on libSQL, while the table reserved exit 4 for
unauthenticated or forbidden. PR5.6 of the milestone above typed both as one
error type of core, and a command that opens a store exits 4 for it. Decisions
the plan made that the maintainer may
reverse: `purge` is a dry run unless `--execute`, with required windows and no
defaults; `enqueue` requires `--key`; every write that opens a store requires
`--target`, and `--queue` comes from argv only, with no TURSO_* or
DURABLERUN_QUEUE fallback; suggestions never carry `--yes`, and `explain` never
suggests `emit`; never-started tasks and untimed awaits are `waiting`, not
`stuck`; `cancel` on a saga needs `--halt-rollback`; idempotency keys,
user-authored failure text and every failed rollback's error, an SDK halt's
included, are redacted like other user values, while task ids, task names, event
names, checkpoint names and the step keys they hold print; each new port is one
core implementation reached through store factories; `sizes` counts one queue;
only `tick` uses HTTP; the week's workflow is one task per period produced by an
external cron; a failed parent keeps its children in this first release; and
there is no operator audit trail.

## Completed milestone — the follow-ups the reviews of the 2026-09-16 milestone deferred

**Status: COMPLETE (named 2026-09-19, complete 2026-09-24).** PR3.4e merged as
PR #94, the last product pull request of the milestone, and main at
`278c0f0` meets every exit test below, lines 1 to 31. No milestone was current
when it completed, and the maintainer named the next one, above, on 2026-09-24.
The maintainer asked for every
tractable follow-up that the reviews of the milestone named on 2026-09-16
deferred or recorded as an option. Tractable means the repository and a
development machine are enough: no account, secret, or decision that only the
maintainer has. Each item lands as its own PR, and one PR merges at a time.
AGENTS.md asks for one implementation PR in flight. The maintainer asked for the
whole list at once, so follow-ups that do not depend on each other are built
ahead of their turn, and each rebases onto the ones that merged before it. Three
orders are fixed: PR4.4e merges after PR4.4a, PR4.4d merges before PR4.4b so
that `migrate()` is rewritten once against hoisted pieces, and PR4.4b merges
after PR3.3b because both change `SqlBatchControl`. PR4.4a and PR4.4c both
change the two server executors, so the second of them to merge rebases onto
the first. The list below is the first ten. A follow-up planned later adds its
exit test here, as the next numbered line, in the PR that builds it. Each PR
also takes its own bullets out from under the merged entry that holds them, and
a last docs PR gives a live owner to every open bullet that is left. Line 18
waited for the maintainer's choice on how to close the same-name swap of
concurrent flows: PR #75 landed the harness and its pins, review rejected the
refusal of a repeated step name it had built, and PR3.4e (line 31) closed the
swap by recorded order. The maintainer approved on 2026-09-21 the five changes
of the milestone that a caller of a published package can see (PR3.3d's
`PortRefusalError`, PR3.4c's `failRollback` signature, the 255 code point cap on
a claim token, PR2.5a's 500 for a permanent store error, and PR3.3c's 400 for
a task id with a NUL in it), and each is recorded in its entry. Dependabot
alerts were enabled on 2026-09-23, and the Dependabot page then listed five
open medium alerts in the test toolchain and a `nanoid` high alert that GitHub
had dismissed automatically without a fix. PR #93 (vitest 4.1.11) cleared the
five and moved `nanoid` from 3.3.16 to 3.3.19. New alerts are read from the
repository's Dependabot page.

**Exit test:**

1. PR4.5b: the SDK's replay-equivalence harness draws, for every keyed call it
   generates, a name at its room, one under, and one past, with each room
   computed from core's constants. One registered mutation that removes the
   SDK's hold on a derived key names the harness as the test that catches it,
   so the audit keeps checking that the harness can fail. The invariant
   library holds every identifier column of a snapshot to the width of a
   durable identifier: it reports the over-width rows `legacy-rows.test.ts`
   plants and nothing else there, and a walk fails when a store entry's width
   check is removed. This is met. PR4.5b's axis takes every room from
   `packages/sdk/test/name-rooms.ts`, and
   `sdk-repeated-name-key-held-with-its-counter` is registered to the harness,
   where only the `step used twice` member catches it. The invariant library's
   `identifier/over-width` condition reads every column of
   `IDENTIFIER_COLUMNS`, `legacy-rows.test.ts` expects exactly the rows it
   plants, and a pinned case of eight fuzz walks owns
   `libsql-emitted-name-held-at-the-entry`, which removes one store entry's
   width check.
2. PR4.4a: on MySQL and PostgreSQL a batch of one statement that carries no
   lock is sent alone, in one round trip, when the executor can show that what
   the transaction gave still holds. Any other batch keeps its transaction, and
   the server still refuses a write sent as a read. The counts are pinned
   against a real server on both dialects. The claim's
   `FORCE INDEX (runs_poll)` legs have a plan test, with rows in the table,
   that fails when the hint is removed from a leg. This is met. In both
   server executors PR4.4a sends alone a read that core's read path built,
   and MySQL's schema-version read, which are the statements it knows to be
   reads. Every write, and every other read sent as text, keeps its
   transaction.
   `round-trips.test.ts` in each store pins the counts against a server, and
   server cases on each dialect hold the refusal and a single write's
   rollback. The plan case over a small backlog in
   `store-mysql/test/query-plans.test.ts` fails with the hint removed, which
   a registered mutation keeps checking.
3. PR3.3b: the lines that take the event lock leave the dialect stores. Core
   takes it, refuses a batch that adds a completion event without it where that
   batch is built, and decides once whether a batch that ends no task needs it.
   A tree rule refuses a statement that writes a terminal `tasks.state` unless
   its batch carries the completion event's follow-on, and the rule reads a
   declared node or field, not a fragment's text. `awaitTaskDone`'s engine
   logic, the same 43 lines in each store today, and the `taskDoneState`
   decoder exist once, in core. This is met. PR3.3b names the lock in the four
   core statements that insert into `events` or `waits`, a batch holds the
   lock of a statement it admits and refuses such an insert whose definition
   names no lock or another event's, and the completion event's statement is
   where it is decided that a batch which ends no task holds the lock too. The
   terminal-state rule reads value nodes (`taskStateValue`) and refuses a
   fragment in a task's state, `awaitTaskDone`, its decoder, and `endingTask`
   are core's, and what holds all of it is the conformance suite on three
   dialects, the PostgreSQL case for each batch label, 32 registered
   mutations, and an accepted exhibit of each mechanism's false negative.
4. PR4.4c: a conformance surface generated from the store's two ports runs
   every call concurrently with itself on libSQL, PostgreSQL, and MySQL, the
   admin's `migrate()` included, and it fails when the fix for the transition
   PR4.3's review found is reverted. Pairs of different calls stay with the
   fuzz, the fault matrix, and the lock-order test. PR #50's transition was two
   cold-start migrators, and the committed eight-migrator case passed five runs
   of five with that defect in place, so the PR records how often the surface
   sees it. Each server executor counts the deadlock victims it retries, and
   the count is held at zero in that surface and in the real-concurrency cases
   on PostgreSQL and on MySQL, apart from the one MySQL contest exit test 8
   names. The fuzz runs on libSQL with one caller, so a hold there could not
   fail and is not claimed. The surface costs seconds a dialect, measured, and
   the `verify` job's limit still meets the three-times rule of the PR3.13
   entry. This is met. PR4.4c added the `self-concurrency` surface, 37 contests
   generated from `SchedulerStore` and `StoreAdmin` and green on all three
   dialects, which was red in 10 runs of 10 on MySQL with the heartbeat's fix
   reverted and saw PR #50's defect in none of 800 rounds with that fix
   reverted. Each server executor's count is held at zero in the surface, in
   four real-concurrency cases whose callers overlap on open connections, and
   in the lock-order test. The surface costs 1.8 s on libSQL, 6.6 s on
   PostgreSQL and 6.0 s on MySQL, and three times a recorded 1,767 s plus a
   projected 21 s is 5,364 of `verify`'s 5,400 seconds.
5. PR4.4b: a migration write carries the migration lock in `SqlBatchControl` as
   a lock coordinate, and the MySQL executor refuses a migration write that
   comes without it, so a new `migrate:` label cannot run DDL unlocked the way
   the label match allows today. A test on MySQL builds a version that was half
   applied, some of its statements run and its version row absent, runs
   `migrate()` again, and holds the schema and the version: no test has that
   case. On MySQL `migrate()` crosses everything that is pending, the five
   empty versions among it, with one version read and one locked batch after
   the bootstrap, where today each version costs a read and the lock, and the
   counts are pinned. It is everything pending, and not the empty versions
   alone, because those are 2, 3, 4, 5 and 7, split by version 6, so nothing
   short of one batch crosses them together. This is met. The lock is the
   third kind of `SqlTransactionLock`, `migration`, and core exports the one
   control that carries it, `MIGRATION_WRITE`. The MySQL executor takes the
   lock its control names, under the name the released build takes, and what
   is left of its label match can only refuse: a `migrate:` write whose
   control names no migration lock is refused with nothing sent, red first.
   Both server executors refuse a lock kind they do not implement, red first,
   where each took every kind that is not an event lock for a claim lock.
   PostgreSQL's version batch names the lock in its control, where its admin
   sent the lock as a statement, and the server is sent the same protocol
   messages as before, byte for byte: 132 of them at seven versions, and 157
   at nine. The PostgreSQL executor refuses a migration write that names no
   lock too, its bootstrap excepted, and MySQL's refuses a `migrate:` batch
   sent as a read, each red first, after the review showed the first was
   weaker than the statement it replaced and the second was a hole in the
   refusal. The half applied case passed when it was written, so it was a
   missing test and not a bug. It cuts the batch the real admin plans at every
   statement, from every version a database can be at, 143 cuts at nine
   versions and 58 at seven, by destroying the session that sent them, and it
   fails once an index is created in a form that is not safe to repeat. A
   fresh MySQL database costs three version reads and two locked batches
   whatever the number of versions, where at nine versions it cost eleven and
   ten, and a current one a single read, where it cost eleven. The cost was
   measured over 100 fresh databases a build, interleaved, twice at seven
   versions and twice at nine: 32.7 ms became 30.2 and 33.1 became 31.4 at
   seven, 45.2 became 44.2 and 45.9 became 43.8 at nine, and PostgreSQL, which
   did not change, moved by less than half a millisecond in all four runs. The
   registry gained thirteen mutations.
6. PR4.4d: the four kinds of third copy the PR4.3 review named each exist once:
   the test id source, the admin's version read and versioned write, the
   fixture's corruption-table switch, and the stores' dialect-free
   declarations. The PR lists the declarations it moved. This is met. The test
   id source is `testIdSource` in `@durablerun/core/testing`, which
   store-libsql's released testing entry re-exports. The version read, the
   versioned write and the check at the end of `migrate()` are
   `readSchemaVersion`, `applyVersionedWrite` and `requireCurrentSchemaVersion`
   in core's `schema-version.ts`, and libSQL, which wrote the versioned write
   inline, calls it too. The switch is `corruptionTarget` in the conformance
   package's `fixture.ts`. Eleven declarations of `store.ts` moved into core
   under their own names. No statement changed: the SQL corpus is main's on
   all three dialects, and each store's harvested text labels still equal
   `scripts/text-statements.json`.
7. PR3.14b: the statements of `claim` that read the running runs of the claim's
   queue are measured on libSQL beside 100, 1,000, 10,000, and 40,000 running
   runs of that queue. There are four of them, and not the three this line first
   counted: the held guard of the compare-and-set, the task follow-on, which
   reads them twice, the delete of timed-out waits, and the receipt read, which
   ranges over every unexpired lease through `runs_lease` and not over
   `runs_poll`. Either they are keyed, and the three `claim` entries of
   `EXCUSED_SOURCE_WALKS` in `store-libsql/test/query-plans.test.ts` are
   deleted, or the table is recorded with the reason a key is not worth its cost
   to every write. This is met. They are keyed. PostgreSQL read the same backlog
   in three of the four statements, and in the fourth once `waits` holds rows,
   MySQL in two, the held guard and the receipt read, and an idle tick paid as a
   claiming one did on all three. Schema version 9 is the index `runs_held`, a
   queue's running runs by their claim token, the two follow-ons name the token
   beside the stamp, and libSQL's receipt read keeps its bounds check off the
   lease index. One claim beside 10,000 running runs went from a mean of 22.1 ms
   to 4.6 on libSQL and from 12.7 to 7.3 on PostgreSQL. On MySQL it went from a
   median of 33 ms, whose means ran from 34 to 61 under the server's default
   buffer pool, to a mean of 4.0. No other write was measurably slower. `claim`
   holds its token to an identifier's width, because PostgreSQL's index row is
   bounded. The table of excuses is deleted, a pin on each dialect holds all
   four statements, and the entry under PR3.14b has the measured table and what
   a realistic ceiling of running runs is.
8. PR4.4e: on MySQL a keyed write takes its key on a table of any size. Inside
   a claim's own batch on a four-row `runs` table the update holds a record
   lock on the rows it claims and on no other row, and the concurrent-claim
   contest of PR4.4c's surface meets no deadlock victim. That surface found the
   defect: at five rows or fewer the claim's update scans `runs` and locks
   every row, so concurrent claimers deadlock.
   This is met. PR4.4e's MySQL compiler reads a keyed write's keys first and
   its table second, a claim over four rows locks the run it takes and no
   other, and the surface's claim contest meets no victim beside an empty
   `waits` or beside parked waiters, with the MySQL excusal deleted. The plan
   cases of `store-mysql` hold the locks and the walks from inside the batch,
   and the surface holds the victims.
9. PR3.4b: `rollback_error` names a rollback only when that rollback's failure
   ended the task, so it names none when a cancellation or a cap follows a
   failed attempt that had budget left, held by a case on three dialects that
   was committed failing. Saga reads on libSQL and MySQL are ranges the
   checkpoint key serves, and their plan pins refuse the walk. PostgreSQL
   keeps the walk, which is keyed by task, because a range over a name was not
   sound under a linguistic collation. From schema version 7 on it is, and
   reading it as a range there is an option not built. The hosted inspect
   route shows the
   rollback outcome. This is met. PR3.4b reads the attempt record that the
   task's last run wrote: a `sagas` case committed failing holds it on three
   dialects, and the fuzz walk holds it over every task it spawns. What an
   operator loses is the last failed attempt's error in the result of a saga
   that something else halted. It stays readable through `getCheckpoints`, in
   the `$rollback-tries:<step>` record. The plan pins of `store-libsql` and
   `store-mysql` refuse the walk. The one in `store-postgres` accepts the
   task-keyed walk, and refuses a checkpoint name ordered or compared by
   order, in an index condition or in a saga statement's text, where it reads
   spellings and lists the ones it misses. A hosted router case holds the
   inspect route.
10. PR3.10a: the attestation refuses a postmortem that the pull request adds
    when a commit it cites as a red or a green does not resolve, is not an
    ancestor of the head, is the same commit as its pair, or, for a red, is
    not an ancestor of its green. A postmortem that cites the copy of a commit
    from before a rebase is refused. This is met. PR3.10a made
    `scripts/review-attest.sh` read the commits an added postmortem cites, in
    `--check-postmortem` and in the whole attestation. A postmortem of
    several findings cites several reds and greens and does not say which
    green answers which red, so the script holds the reading it can: a commit
    is refused when it comes first under both labels or under neither, and a
    red is refused
    when no cited fix descends from it. The commits under the red and fix
    labels are also held to the pull request's own range, from the base it
    was cut from to its head, so a red and a green left in place from the
    postmortem that a new one was copied from are refused. 55 cases in
    `scripts/lint-selftest.py` hold each refusal over a git history with a
    real rebase in it, the copy a rebase leaves behind and the copied pair
    among them; the postmortems that PR #55 to PR #60 added pass it. It also
    built the opt-in
    proof that a red fails: `--prove-reds` runs the probe a red test names, at
    the red commit, where it must fail by name, and at the head, where it
    must pass.
11. PR2.4a: the chaos process test,
    `packages/driver/test/chaos-process.test.ts`, picks no port. A host that
    binds starts on port 0 and reports the port it bound in its ready message,
    and a driver host given no wake port binds nothing, so no first bind can
    meet a port that a child stranded by a failed run, or a second run on the
    same machine, already holds. A replacement worker is the one host started on
    a port by number: it takes over the port the killed worker reported. This is
    met. A case in that file, committed failing, starts both hosts on port 0 and
    reaches each on the port it reported.
12. `scripts/spec-ledger.py` reads the ledger blocks of ChildTasks.tla and
    Sagas.tla, the side models that `scripts/tla.sh` enrols. A label in either
    block that no store sends, an action that is not in the module's
    next-state relation, an action of that relation the block leaves out, and
    a class that disagrees with Scheduler.tla's ledger each fail
    `pnpm lint:ledger`. Nothing in a block goes unread: `Next` is read to the
    end of its definition, and a line that is not an entry may hold no arrow
    and no class. The main ledger is held one way too: an action it names is
    a disjunct of Scheduler's `Next`, or the action a side block maps from the
    same label. This is met. Twenty-seven cases in
    `scripts/lint-selftest.py`, each committed failing, hold the refusals. Writing
    the two blocks for the reader showed what had gone stale unread:
    ChildTasks.tla's mapped `AwaitMaterialize` from `await-event` where the
    stores send `record-task-done`, left out `fail-rollback` and five of the
    model's fourteen actions, and gave `claim` a class the main ledger does
    not, and Sagas.tla's left out `Complete`. The main ledger had mapped `fail`
    and `fail-rollback` to `FailRun`, which no module defines, with one marker
    standing for the two actions behind it. Both lines now name
    `FailRunWithRetry` and `FailRunTerminal`, and a case refuses a stale `fail`
    on each.
13. PR4.6: `getCheckpoints` returns a caller's names in byte order on every
    dialect. CI's PostgreSQL service is created with a linguistic collation, so
    the suite sees what a managed server may show. The order case writes names
    that separate the orders and was committed failing on PostgreSQL alone.
    Version 7 of the PostgreSQL schema declares every text column
    `COLLATE "C"`, and a test that reads the catalog fails for a text column or
    an index key that does not, and for a version that rewrites a table.
    This is met. The case was seen red by name against a server created with
    ICU's `en-US` and green against the same image without it, the PostgreSQL
    conformance leg passes against both servers, and three registered mutations,
    one that drops a column from the version, one that makes it rewrite a table
    and one that declares another collation on an index key, are each caught by
    that test.
14. PR3.1c: unfencing the claim token of any one write label that takes one
    fails a case of the stale-token column by name, on three dialects. This is
    met. The column enrolls the thirteen calls that present a claim, read from
    what the poison matrix's `invoke` passes, and it is green on libSQL,
    PostgreSQL and MySQL. Fifteen registered mutations each remove the token
    comparison from a statement one call sends: one for each of the thirteen
    calls, and one more for each server store's own `expire-lease-now` text.
    Each is caught by that call's case on its dialect. With `fail-rollback`'s
    comparison removed, which left the whole libSQL conformance file green
    before, that file's one red is
    `fail-rollback refuses a caller that does not hold the claim`, and the
    same case is red on PostgreSQL and on MySQL. `expire-lease-now` is each
    store's own text, and with the comparison removed from one store's text
    that dialect's case is red.
15. PR2.5b: a launch the resident driver stopped waiting for is aborted through
    the Launcher port and reconciles exactly as a timed-out launch does, held by
    a case in which the worker receives the launch, the driver aborts, and the
    run completes once. The detached launch and wake requests end at a deadline,
    both local servers set header and request limits, and the worker server's
    `close()` lets a launch on the wire finish, within a bound, before it
    force-closes what is left. This is met. Eight cases were committed failing,
    seven of them in `packages/driver/test/http-lifecycle.test.ts` against real
    local servers on ports the OS picks, with the driver or the worker on a
    hand-cranked clock, and one in `loop.test.ts`. A request rejected with a
    body was expected to leave its kept-alive connection unusable and does not,
    because the platform discards what is left of such a body, so two cases pin
    that and no code changed.
16. PR3.5d: a released name whose declaration changed fails the package check
    unless the snapshot lists the change with a reason. This is met.
    `scripts/package-surface.mjs` compares the printed declarations of every
    name v0.1.0-alpha.1 exported with the packed ones. With their entries
    taken out of a copy of the snapshot, the two historical breaks are refused
    by name: `TaskResult` without `completedPayloadJson`, the case PR3.5a's
    postmortem wrote down, and `FencedBatch` without its text methods and with
    a required `tree`. Main's check exits 0 on both.
17. PR3.3d: the five smaller items of the child-task review. The run-to-task
    memo forgets a run once its terminal batch has ended it, and DESIGN.md says
    what a stale entry could and could not do. An `EventName` carries the task
    of a completion event and the form a message shows a person, so nothing
    parses or formats the reserved name by hand. A port's refusal of what its
    caller passed has one typed class, and the hosted route maps the family to
    its answer once, with a test for each kind of refusal. One helper runs
    every violation checker, and every generated surface and seeded race
    whose rows only the engine wrote calls it, the fault matrix included,
    which is shown by a cell that a bent guard fails. The test
    helpers that are copies inside the files those four items touch exist
    once. This is met. PR3.3d added `RunTaskMemo.forget`, which each store
    calls when its own `complete`, `fail`, or `failRollback` has won, and a
    case on three dialects, committed failing, in which a repeated terminal
    write reads the run's task again. `EventName` carries `taskId` and
    `display`, and the wait registration reads the awaited child from the
    name, so the stores pass no child id beside it. `PortRefusalError`
    extends `RangeError`, `isPortRefusal` names the family with
    `InvalidDurableStringError` and `ChildAwaitRefusedError`, and
    `hosted.test.ts` holds the one mapping for each class and holds any other
    error at 500. `engineHistoryViolations` runs the three checkers at every
    surface that spread them by hand. A fault matrix cell over a store that
    records every completion event under another task's name, committed
    failing, is now rejected, and the matrix with every checker is green on
    three dialects. Of the copies, the SDK tests' `expectCleanRows` exists
    once, and the label recorders exist once (PR3.3e).
18. PR3.4d: the SDK's replay-equivalence harness draws durable calls started
    together and a step named after the attempt, in its plain and its saga
    generator, with each shape in a program of its own that runs at every fault
    point, and it runs concurrent flows with an outage at every store call and
    states what the engine ends with at each one, so that a known limitation
    that is closed or made worse fails a test. This is met. Nine programs are
    pinned, each by a test that fails on any other ending: three flows that the
    engine refuses as if a call were nested in a step, two flows that share a
    task name and are handed each other's child, and four flows that share a
    step name, over two spawned children, over two emitted events, with each
    flow catching what its step throws, and gathered with `allSettled`. The
    two programs of a shared step name were committed failing by name against
    a refusal, and the pins fail by name when the refusal is put back, which
    was run. The SDK is unchanged from main. PR3.4e (line 31) then closed the
    swaps these pins recorded, and the pins now expect each flow's own answers.
19. PR3.9g: a fragment or a store statement that calls PostgreSQL's `age` is
    refused, by the tree rule and by `clock-lint`, which read one list of clock
    spellings, and `clock-lint` refuses to run on a list it cannot read in
    full. A batch of reads refuses a state or status column compared with a
    bound value, from either side of the test and wherever the value stands
    below its operand. The registry self-test fails when one spelling of a list
    written on one line has no mutation of its own. This is met. A verdict case
    and two bad inputs of the lint self-test were committed failing for `age`,
    and a third bad input for an arm that interpolates what the lint cannot
    read. Seven verdict cases were committed failing for the read rule: a
    one-state list, a list of plain values, a list with one bound member, a
    bound value in parentheses, one case with a cast, a call, a CASE and a
    fragment, a bound value on the left of the test, and a subquery that
    selects a bound value. An eighth case was committed failing for a refusal
    that spoke of a subtraction to a follow-on that had spelled no clock. Nine
    registered mutations are each caught by one case: one for `age`, seven for
    the read rule, and one for that sentence. `clock-lint` holds no list of its
    own, and its self-test refuses a tree with no list. Removing the mutation
    of any one clock keyword, date function, counting operator or deadline test
    from a copy of the registry gives one problem that names it, and five cases
    in the registry self-test hold that.
20. PR3.4c: `failRollback` takes the step, and the store names the rollback's
    attempt record and counts the attempt, one past the last one it can read,
    so a caller of the port chooses neither the name nor the count. The store
    refuses a child spawn inside the rolling-back phase. Each freeze line of
    the SDK has a case that fails when the line is deleted, and the pass's
    budget guard has a case, over a task that has infrastructure retries,
    that fails when the guard ignores them.
    This is met. Two saga cases were committed failing on libSQL, PostgreSQL
    and MySQL: every store recorded the seventh attempt it was handed and
    then the first again, and created a child for a rollback pass. The port
    now takes the step, core builds the record for every dialect, and the
    stores read the last record under the read label `rollback-tries`, so
    the SQL check of a caller's name went with the name. The child's insert
    carries the phase as a required bind, and a plan pin on each dialect
    holds the phase test to a seek of the checkpoints key. With the freeze
    line of `ctx.spawn` deleted the SDK case fails by name, and under a guard
    that ignores infrastructure retries the new budget case fails by name
    while the two older ones pass. Eleven registered mutations hold the new
    lines, and the one that mutated the SQL name check is retired.
21. PR3.2c: removing a counter guard from the claim receipt's admission, from
    the revival, or from the failure batch fails a targeted cell of the poison
    matrix by name, the matrix reaches the rollback pass, and every statement
    of the SQL corpus that inserts a run is held to the carry by a generated
    case, on three dialects. This is met. Five target profiles seed the
    poisoned task where its label acts on a target with nothing corrupt: a
    claim no activation has reached, for `activate` and for `defer-launch`, a
    task that failed for good, for `retry-task`, and an activated claim whose
    task has a registered step started, for `fail`, or stands in the
    rolling-back phase, for `fail-rollback`. The 48 new target cells each fail
    under one of eleven guards removed by hand, 44 under their own name and the
    four over `attempts/at-max-with-live-run` under the name of the aggregate
    that runs them, where the whole matrix stayed green with the receipt's
    relaunch bound, the revival's bound on infrastructure retries, or the
    failure batch's guard on the highest owned ordinal removed. The control of
    `fail` on a started step leaves the rollback pass as the task's second run
    beside the phase marker. Five registered mutations, one for each profile,
    are each caught by a generated cell of that profile. Six generated cases
    hold the ten run inserts of the corpus, and a successor that drops the
    parked wake step and a revival that carries nothing each fail one by name.
22. PR3.3c: every string a caller passes the store port is checked in one
    place, before any statement is sent. An identifier is inside the durable
    string domain and within the width, a claim token is held as an identifier
    is, a task name is inside the domain, a payload that is passed is a string
    whose content is its serializer's, one check of every string place refuses
    a value that is not a string, one left out among them, and a value that is
    not an object is refused where an options object belongs.
    Core names every
    string once in a table whose type is computed from the port's, so a method
    the port gains, a string argument a method gains, and a string inside an
    options object each stop the build, and every store extends one class whose
    constructor puts the one check in front of every entry. The identifier
    surface generates every place a string enters the port from that table and
    asks each held place, on every dialect, for names that are not only ASCII,
    and the fuzz walk draws its places and names from the same source. This is
    met. One shared case was committed failing on libSQL, PostgreSQL and MySQL,
    where 49 of the 56 places an identifier entered sent their statements for a
    name with a NUL or a lone surrogate. All 25 per-entry checks are gone from
    each of the three stores. Nineteen type controls each fail to compile for
    the reason written beside it. Twenty-two registered mutations are each caught
    by one case by name: eight that named deleted or renamed lines and moved,
    main's mutation of the claim token's width among them, and fourteen that are
    new, which bend the check, the table, one for each kind of string, a queue, a
    step key, an event name and a claim token, the rule of a claim token, the four
    things the one review found at the mechanism, and three more at the same
    mechanism: an accessor whose descriptor inherits from `Object.prototype`, a
    table frozen only at its outer object, and an options value that is not an
    object. The mutation of a string left out holds a payload that is not a string
    as well, because one check of a string place refuses both.
    Two of the table's four survived their first probes, because a place renamed
    to a payload name its method already had folded into that place and the
    surface did not see it, and the fix was committed after them. The one review
    found that a method patched onto a store class after a store exists was not
    reached, that a class field could replace the check, and that a string the
    port requires was not refused when it was left out. Each was committed
    failing before its fix, the last as a case that asks every place left out. One hosted answer moved: the inspect route
    answers 400 where it answered 404 for a task id with a NUL in it.
23. PR3.14c: a check generated from the corpus plans every statement of every
    label the libSQL store ships, and fails on a statement in which a step that
    runs once for each row of another is not keyed, or runs once for each row of
    a step that is neither keyed nor a due range, but for the statements it
    names. This is met. `store-libsql`'s plan test sends every batch the store
    builds from one history of real operations, the generated corpus and the
    list of text statements hold that history to every statement, and the loop
    nests of each plan are judged. One registered mutation, a read that joins
    its task by the queue alone, fails it and passes every older pin of the
    file.
24. PR2.5a: a broken constraint of each kind the `tasks` table declares, sent
    through a store's executor, is typed
    `PermanentStoreError` on libSQL, PostgreSQL and MySQL, a batch on a closed
    executor is typed `StoreUnavailableError`, and two batches that lock the
    same rows in opposite orders are both answered, by one shared conformance
    surface with no dialect fork.
    A worker pass ends on the new type exactly as on an outage, and a hosted
    route answers it 500. This is met. The primary key case of
    `packages/conformance/src/executor-errors.ts` was committed failing on all
    three dialects, beside two worker pass cases in
    `packages/sdk/test/run-worker.test.ts`, and the CHECK case was committed
    failing on MySQL. Every member of every executor's map is held by a
    registered mutation against the executor's own case, and the
    self-concurrency surface books a permanent store error with the outages, so
    a port call that breaks a constraint fails its contest.

25. PR3.1d: an event's payload is never SQL NULL by the schema. One case of
    the shared schema and admin surface writes SQL NULL over a stored event's
    payload past the port, through the fixture's raw executor, and the schema
    of libSQL, PostgreSQL and MySQL each refuses it, with no dialect fork in
    the case. A database where an event already holds NULL fails `migrate()`
    by the dialect's own refusal, stays at version 9 and keeps the row as it
    was, on each dialect through the real executor. The invariant library
    reports an event row that holds NULL.
    This is met. The shared case was committed failing on all three dialects,
    each of which stored the NULL. Schema version 10 declares the column NOT
    NULL on PostgreSQL, declares it on MySQL through a form the catalog guards,
    which is the repeatable column change PR4.3's open item (4) asked for, and
    holds it on libSQL with two triggers, because SQLite cannot add NOT NULL to
    a column that exists and the rebuild that would declare it was measured and
    refused. The poison matrix's witnesses of a stored NULL
    go through the fixture's storage-corruption door, where every dialect now
    refuses them, by an UPDATE and by an INSERT. Six registered mutations hold
    the servers' lines and the invariant library's two conditions, and libSQL's
    frozen statements are held by its cases and by their hash. The entry under
    PR3.1d has the measurements on a million events under the older build's
    traffic.

26. PR3.14d: a statement the libSQL store ships, of any kind, in which a step
    walks a table fails the generated plan check by the statement's name and the
    table's, whether the walk stands alone, drives another step or is driven,
    and so does an UPDATE or a DELETE whose own select has no step over the
    table it writes or reaches it by a due range, and the two pins over writes
    are deleted because the check refuses the walks they refused. Every write
    they refused that passes now is named in DESIGN.md and run: a write by
    another entity's key, which is accepted, and four false negatives. This is
    met. The reader refuses a walk where it stands, no table is excused, and no
    shipped statement is refused. Its red was one test that failed by name on
    five statements of one step each, a read and the SELECT of an INSERT among
    them, which passed every plan test before. With each pin's defect put back
    the generated check names the statement and the table. The two lines over a
    write had a red of their own, one test that failed by name on a DELETE with
    no WHERE and on an UPDATE by a due range. Two registered mutations, a read
    and the SELECT of an INSERT that each find a run by a comparison no index
    serves, fail it by name, and before the clause every test of the plan file
    that reads a plan passed with either in place.

27. PR3.15: on a libSQL database FILE, after a write batch fails with
    SQLITE_BUSY at the busy timeout beside a connection that holds the write
    lock, the same executor answers the next read while the lock is still held,
    the next write once it is free, and a read that was made in the same tick
    and was waiting behind the failed write, and a new connection it opens
    reaches only the file it opened. On all three dialects an executor answers a
    read and a write after twelve write batches in a row failed inside, and a
    read while a lock is held and a write once it is free after a write batch
    gave up waiting for that lock. This is met. Three cases of
    `packages/store-libsql/test/failed-batch-recovery.test.ts` were committed
    failing by name with `cannot commit transaction - SQL statements in
    progress`, and four of `reconnect-file-identity.test.ts` were committed
    failing by name when a reconnect landed on another database, on real files
    through the executor as production opens it. Both shared cases are in
    `packages/conformance/src/executor-errors.ts`: the lock-wait case fails by
    name on libSQL against the base executor and passes on the two servers
    there, and the other fails by name against an executor that fails the call
    after a failed batch.

28. PR3.3e: a test helper that records the batch labels an executor was sent
    exists once, `RecordingExecutor` in `@durablerun/core/testing`, and the
    child-task surface, the poison matrix, and the two libSQL tests that had a
    copy each import it. This is met. Behaviour is unchanged: with the memo's
    remember at activate deleted, `run-task-read.test.ts` fails by name; with
    the forget after a won terminal write deleted, `refusal-read.test.ts` and
    the child-task case "forgets the task of a run once its terminal batch has
    ended the run" fail by name; with the poison subclass's state note removed,
    the poison matrix fails on libSQL. No statement or corpus file moved.
29. PR3.10b: a count DESIGN.md states for a pinned property equals the
    constant, table or list the code pins for it. A number that differs, a
    marker that names no pinned count, and a pinned count whose marker is gone
    each fail `packages/conformance/test/design-counts.test.ts` by the count's
    name. This is met. The test was committed failing by name on the
    self-concurrency contests, `DESIGN.md says 37, the code pins 38`, a real
    stale count, and one edit of DESIGN.md per kind of count fails it by name:
    a length (116 conditions to 117), a constant (255 to 256), a product
    (3,087 to 3,088), a word (eight counters to nine), and a deleted marker.
30. PR3.14e: the libSQL plan reader is held to a measurement that reads no plan
    text. `store-libsql`'s `plan-reader-surface.test.ts` runs every one of the
    129 statements the store ships, in the database its own batch found,
    beside a backlog of four copies of every row and beside one of sixteen, and
    it fails by name when a statement that did more work beside the larger
    backlog is passed by the reader, unless a due range drives it. It does the
    same for each statement without one index it uses (eight databases), for
    each write without its WHERE (79 measured), and for every spelling of a
    statement that means what it means, which the reader must judge as it judges
    the statement. This is met. Four reader bugs written by hand each fail it by
    name and were restored: the reader's line that a write has a step over its
    table, deleted (a write without its WHERE passes), the schema of a written table
    unread, a conflict clause unread, and `claimed_by` left off the list of
    entity columns (the claim's statements refused though they did no more work).
31. PR3.4e: two flows that each await something and then call a step or spawn a
    child under one name are never handed each other's result, at any store call
    an outage of the store can take. This is met. The four
    programs of a shared step name and the two of a shared task name that
    PR3.4d pinned as swapped now expect each flow's own answers, and were
    committed failing against main's SDK by name, with six more written out
    and twelve generated. Over 24 programs, both kinds of fault, and a store that
    answers at once and one that answers a turn later (48 cases), main's SDK
    completes 97 of 1,654 runs with two flows' values swapped and refuses 263
    of them as nested, and this branch completes all 2,160 with each flow's own
    answers. 29 registered mutations each remove one line of the order results
    reach the task in, and each is caught by one case.

**Held for the maintainer:** each of these needs a decision, an account or an
administrator's right that only the maintainer has, and this plan schedules
none of them. Whether the SDK admits the concurrency of sibling flows, which
would end the refusal of a flow whose step body waits on a timer or that starts
flows of its own, and would reverse DESIGN.md section 3.10, is an option with
its trigger under PR3.4d. PR3.15 decided the shape of
its fix without the maintainer: after a failed batch a libSQL file executor
asks its connection with an empty read transaction, reconnects only a
connection that refuses, and runs a file's batches one at a time, and the two
other shapes, a probe of the write lock while a lock outage lasts and the
executor framing a file's transaction itself, are recorded as options with
their triggers (the PR3.15 entry). Two design questions are recorded as the
maintainer's, each an option with its trigger: a way for a batch of reads to
say it needs a current answer (under PR3.4), and what ends a run whose store
call fails permanently (under PR2.5a). The client library's open
issue upstream, tursodatabase/libsql-client-ts#352, has our comment, posted on
2026-09-21. A fix is proposed upstream and not yet released: our pull request
libsql-js#237 was closed in favour of #238, which the library's maintainer
wrote on top of our commit and which resets the statement after `run()`
succeeds or fails. Once a libsql release carries it and the client takes that
release, the canary case fails and names what to delete (the PR3.15 entry names
the bug and the deletion). A stated oldest
supported build, which dropping the row lock of a caller's event waits for, is
under PR3.3 and in the non-goals below. One base class for the whole refusal
family is under PR3.3d. The PlanetScale smoke job is in the non-goals below and
in the PR4.3 entry. The five cleanups of the published API that the
simplification sweep turned down, the unimplemented `WakeSignals` port among
them, are the bullets marked Rejected under PR3.5 that would change a published
export. Review configuration owned outside the repository is PR0.2. Cutting the next
release, alpha.2 or later, is the maintainer's. The two releases so far were
immutable GitHub pre-releases with four package tarballs, a clean external
install, and a live Vercel and Turso receipt in `receipts/` (the latest is
`hosted-alpha-v0.1.0-alpha.1.json`). alpha.1 also had a full mutation audit;
alpha.0 is the disclosed exception, published without the full pre-release
sweep (PRA.1 and PRH.2). Twenty-two released
declarations have changed since alpha.1, and
`scripts/published-surface-v0.1.0-alpha.1.json` lists each in its `changed`
table, so those two files are the inputs, and the live receipt needs the
maintainer's Vercel and Turso accounts. A drive of
the real flow on a preview deployment is what the standing verification
discipline at the end of this plan asks of every phase.

**Non-goals:** the PlanetScale smoke job, which needs an account and a secret;
dropping the row lock of a caller's event, which needs a stated oldest build;
work this plan records as an option that is not scheduled or not planned, or as
rejected, which are the maintainer's choices; an option whose stated trigger has
not fired, active-wait identity (PR3.8) among them; the condition-mutation
ratchet's generated mutations (PR3.10); operations and sharding (Phase 5);
dedicated placement (Phase 6); and the cloudification PRs.

## Completed milestone — cancellation discovery, child tasks, sagas, SQL trees, and MySQL

**Status: COMPLETE (named 2026-09-16, complete 2026-09-19).** PR3.9f part 2
merged as PR #59, and `ci` passed on the merge commit `5b203f4` in
[run 35441588376](https://github.com/ejc3/durablerun/actions/runs/35441588376).
Main meets every exit test below. The maintainer named six items, in
this order: PR3.11, the mutation-runner fixes, PR3.9, PR3.3, PR3.4, and PR4.3.
PR3.9 ends with PR3.9f, which the review of PR3.9e part 3c added: exit test 3
needs it, so it is the last part of PR3.9 and not a seventh item.
The plan was one implementation PR in flight at a time, with PR3.9 ahead of the
new batches and PR4.3 last. It did not go that way. PR4.3 merged as PR #51 on
2026-09-18, ahead of child tasks (PR #49) and sagas (PR #56), so each of those
PRs ported its own surface to MySQL. Several PRs were open at once, and they
merged one at a time.

**Exit test:**

1. A heartbeat on a cancelled task reports the cancellation, and a handler
   that makes a context call after that beat ends with a cancelled outcome.
   Conformance cases on libSQL and PostgreSQL and an SDK case show it and were
   committed red first. PR3.11's two generated surfaces also land: a launch
   payload case crossing older and newer driver and worker builds, and a
   driver clock-shape surface. This is met. PR #32 made a refused heartbeat
   name the cancellation, with the conformance case on libSQL and PostgreSQL
   and the SDK case. PR #35 generated the launch payload case and the driver
   loop's clock-shape surface, and PR #36 added the store answer case and a
   due-wake axis.
2. A mutation audit whose worker baseline goes red names the failing test in
   the coordinator's failure message, and an aborted audit's teardown either
   reaps every worker group or reports a measured reason it cannot.
   This is met. PR #33 made a red worker baseline name its failing tests in
   the coordinator's failure message, and gave killed verifier groups time to
   empty, so an aborted audit's teardown reaps them or reports why it cannot,
   and PR #31 drains a process group before calling a descendant live.
3. Every store batch that can be a tree is built as a tree and checked as a
   tree, per PR3.9, and the scanners of `FencedBatch`'s deleted text path are
   gone. The eight statements that cannot be trees are named in one checked
   list, `scripts/text-statements.json`, each with its reason.
   `expire-lease-now` may change one column of a run, which the poison matrix
   holds it to (`leaseOnlyShortened`), and a compare-and-set must also write
   the run's provenance. `driver-heartbeat` writes `drivers`, which carries no
   provenance, and each dialect writes it its own way. The admin's statements
   are DDL, which no statement tree holds, and reads and writes of `meta`. A
   conformance test fails when a store sends SQL text under a label that is
   not on the list, and when a listed statement is no longer sent.
   `fragment-lint` and `clock-lint` stay, and read every store source file
   whole, because two kinds of text reach no tree rule: the listed
   statements, and a comparison hand-written inside a fragment. This is met.
   PR3.9e part 3b deleted `FencedBatch`'s text path and its scanners, part 3c
   asked the two lints' rules of the tree, PR3.9f part 1 built a store's reads
   as trees, and part 2 built `heartbeat` as trees on every dialect and added
   the list and its test, which passes on libSQL, PostgreSQL and MySQL.
4. A task can spawn a child from a step and await the child's completion as an
   event, and awaiting a child in another queue is refused. It is
   modeled in TLA before its SQL exists, and conformance on every dialect pins
   it. This is met. PR #42 modeled it in `specs/ChildTasks.tla` before its SQL
   existed, and PR #49 built it, with the child-task conformance surface on
   libSQL, PostgreSQL, and MySQL.
5. A step can declare a rollback that the engine runs in reverse step-start
   order on terminal failure, per DESIGN.md §3.10, with the PR3.4 conformance
   cases on every dialect. It is modeled in TLA before its SQL exists. This is
   met. PR #47 modeled it in `specs/Sagas.tla` before its SQL existed, and
   PR #56 built it, with the saga conformance surface on all three dialects.
6. `store-mysql` passes the identical conformance suite against MySQL 8 in CI.
   This is met. PR #51 added `store-mysql`, and the `conformance-mysql` job
   runs the identical suite against MySQL 8.4 as a required check.

**Non-goals:** active-wait identity (PR3.8), the condition-mutation ratchet
(PR3.10), operations and sharding (Phase 5), dedicated placement (Phase 6), and
the cloudification PRs.

**Options backlog:** not planned. The maintainer chose the third option of
PR3.9f part 2, keeping the two lints, so the first two below were not built.

- A write primitive that stamps nothing, with a grammar wide enough for
  `expire-lease-now`, `driver-heartbeat` and the admin's writes, so that those
  statements could be trees.
- Fragments that carry the module they came from, so that a tree could refuse
  a deadline comparison hand-written outside `fragments.ts`.
- A saga rollback pass that stores a rebuilt error and rethrows it. It would
  help only a `catch` that tests an error's name or code: an `instanceof`
  catch would still fail, and it costs a new reserved checkpoint on three
  dialects. The limit is stated in DESIGN.md §3.10 and the halt names both
  steps. Revisit it only if observed use shows name-based catches.

## Completed milestone — lifecycle correctness and the simplification sweep

**Status: COMPLETE, with exit test 2 qualified; pause after green merge
(2026-09-15).** The stack merged green into `main` in order: PR3.5a, PR3.5b, and
PR3.5c as PRs #25 to #27, then PR3.2a as PR #28 and PR3.2b as PR #29. `ci`
passed on each merge commit, ending with
[run 35006099023](https://github.com/ejc3/durablerun/actions/runs/35006099023)
on the merged head `55412c3`. Every scheduled dogfood run on that head passed,
from [run 35009666322](https://github.com/ejc3/durablerun/actions/runs/35009666322)
through [run 35049435712](https://github.com/ejc3/durablerun/actions/runs/35049435712).

**Exit test:**

1. A task with a start deadline (`maxDelaySeconds`) that a worker build
   without its registration defers is cancelled by the sweep once the deadline
   passes, and a `maxDurationSeconds` clock starts when a registered handler
   first runs, not at a deferral. Conformance cases on libSQL and PostgreSQL
   show both and were committed red before the fix; TLC produces a
   counterexample against the unfixed model first.
2. A worker whose task was cancelled mid-pass receives a distinct cancelled
   outcome (the store raises `RunCancelledError`), while a swept lease still
   surfaces as a lost lease.
3. `specs/Scheduler.tla` carries the suspension paths' task-eligibility guard,
   TLC passes the CI and full scopes, and a probe witnesses a refused
   suspension.
4. A failed task can be retried in place through `retryTask`, following
   Absurd's `retry_task`. It is modeled in TLA before its SQL exists, and
   DESIGN.md states its exception to the terminal-inertness rule.
5. Idempotency-key reuse follows Absurd's `spawn_task` behavior and is pinned
   by conformance cases.
6. A flood of `/wake` requests ticks the driver at most once per floor
   interval.
7. Every finding in SIMPLIFY-BACKLOG.md is landed or rejected with a written
   reason under PR3.5, and the file is deleted.

**Closeout:** exit tests 1, 3, 5, and 6 landed in
[PR #28](https://github.com/ejc3/durablerun/pull/28), exit test 4 in
[PR #29](https://github.com/ejc3/durablerun/pull/29), and exit test 7 across
PRs #25 to #27, where PR3.5c deleted SIMPLIFY-BACKLOG.md. Exit test 2 landed for
refused writes in PR #28: a worker whose write is refused on a cancelled run
raises `RunCancelledError` and ends with a cancelled outcome. A heartbeat on a
cancelled task then still reported only a lost lease, so a handler that made a
context call after that beat ended as lease-lost. PR3.11a closed that path.

**Non-goals:** exposing `/wake` beyond loopback or authenticating it, a hosted
cancel route, stopping a handler mid-step when its task is cancelled (discovery
stays at the next engine call, DESIGN.md §3.2), child tasks (PR3.3), sagas
(PR3.4), active-wait identity (PR3.8), the PR3.9/PR3.10 assurance expansions,
and new dialects.

## Completed milestone — a useful hosted PR-check watcher

**Status: COMPLETE (2026-09-09).** The clean external
Vercel/Turso app watched PR #24's exact head while its selected `tla` check was
pending, checkpointed the observation, and survived a deliberately killed
invocation. The deployed host persisted `ready` after two observations in
102,421 ms, with zero manual ticks, exactly one infrastructure retry, zero user
failures, and user attempt one. The original checkpoint was unchanged. The
[redacted receipt](receipts/hosted-pr-watcher-2026-09-09.json) binds the exact
input, source, deployment, four unchanged alpha.1 packages, and recovery result.
This proves selected-check completion and unattended recovery, not mergeability
or which recovery provider delivered a particular wake.

**Exit test:** from a clean external install, watch an exact real GitHub PR
head while selected checks are pending, checkpoint that observation, interrupt
the invocation, and let the deployed host recover and persist an inspectable
ready/failed result without manual ticks. Retain the exact input, deployment,
checkpoint/recovery counters, terminal observation, and package provenance.
The result describes selected checks at an observed commit, not mergeability.
No multi-day soak is required.

**Closeout:** the bounded read-only observer, durable polling task, generated
interruption/replay and fail-closed selection tests, clean external deployment,
and live receipt merged green in [PR #24](https://github.com/ejc3/durablerun/pull/24).

**Non-goals:** automatic merges, notifications, a UI, branch-protection policy
discovery, private-repository credential provisioning, new engine protocols or
SQL, MySQL, sharding, sagas, and new global assurance machinery. Existing auth
and wake-provider ports remain unchanged. Polling is bounded and configurable;
the receipt measures recovery, not a provider latency SLA.

Deferred provider-fixture residual: the adapter matrices do not exhaust
repository-ID widths or every HTTP-status/body combination; expand them for an
observed consumer failure, not as a new global assurance project.

## Completed milestone — unattended hosted workflow

**Status: COMPLETE (2026-09-08).** Both hosted sleep
workflows completed on attempt one without manual ticks: normal resume took
576 ms after due time; the deliberately dropped enqueue hint recovered through
cron and resumed 620 ms after due time, completing within 51,946 ms of enqueue.
The [redacted alpha.1 receipt](receipts/hosted-alpha-v0.1.0-alpha.1.json) binds
the immutable package hashes, corrected example, deployment, and both outcomes.
Its [complete sanitized provider trace](receipts/hosted-alpha-v0.1.0-alpha.1-provider-requests.ndjson)
proves private queue delivery for both resumes, with no public tick during
either sleep-to-completion interval. The next consumer milestone is above;
this completed host is not being reopened.

**Exit test:** deploy the one-queue Vercel/Turso example, enqueue a short sleep,
observe its durable suspension, then observe completion no more than 60 seconds
after it becomes due, with no manual tick calls. Repeat after deliberately
omitting the initial enqueue hint: the independent recovery cron must start the
workflow and its scheduled wake must finish it. Retain both measured receipts.
The latency threshold is acceptance evidence, not an unconditional provider SLA.

**Live delivery ownership:**

- **PRH.3 unattended hosted progress — DONE:** [PR #22](https://github.com/ejc3/durablerun/pull/22)
  merged the pluggable wake scheduler, Vercel Queues adapter, and independent
  minutely recovery cron. Public authorization remains host-owned and queue
  callbacks provider-private. The subsequent provider build exposed an
  overlapping function selector, recorded in
  [the function-selection postmortem](postmortems/hosted-2026-09-08-function-selection.md).
  Deploy the [corrected example at `289cd7c`](https://github.com/ejc3/durablerun/tree/289cd7cc7bf5607652b20531c46507c7c4a2e19b/examples/vercel-turso):
  the immutable alpha.1 tag retains the old example configuration, while its
  four package assets are unchanged. The corrected production deployment and
  both unattended receipts passed.
- **PRA.1 release audit closure — DONE:** [#18](https://github.com/ejc3/durablerun/issues/18)
  preserves exact mutation ownership and complete collateral diagnostics.
  The [full audit in #17](https://github.com/ejc3/durablerun/issues/17#issuecomment-5587332479)
  passed all 423 entries (409 exact-only, 14 with collateral, zero blocking)
  on clean `e8a6bb4`, whose tree equals merged `a9527cf`. The disposable
  PostgreSQL fixture was stopped with durability settings on; both issues are
  closed. No source-identical full audit was repeated for release packaging.

**Non-goals:** new SQL transitions, persistent alarm ownership/deduplication,
detached workers, a resident driver, another cloud account, a UI, multiple queues,
MySQL, sagas, sharding, and the PR3.9/PR3.10 assurance expansions. They remain
options until observed use requires them.

## Completed milestone — hosted alpha

**Status: COMPLETE (2026-09-07).** The foundation merged in
[PR #20](https://github.com/ejc3/durablerun/pull/20) at
[`a7b3078`](https://github.com/ejc3/durablerun/commit/a7b307844d80b092de5a8c2b11b5b32d2f2cacbc).
The immutable
[`v0.1.0-alpha.0`](https://github.com/ejc3/durablerun/releases/tag/v0.1.0-alpha.0)
release passed a clean external install and the live Vercel/Turso exit test.
The [redacted hosted-alpha receipt](receipts/hosted-alpha-v0.1.0-alpha.0.json)
retains the source commit, package hashes, deployment, and outcome evidence.

`v0.1.0-alpha.0` was published without the full pre-release mutation sweep.
The closeout in
[PR #21](https://github.com/ejc3/durablerun/pull/21) records the explicit alpha
exception, not a retroactively completed audit. The follow-up audit in
[#17](https://github.com/ejc3/durablerun/issues/17) and classifier repair in
[#18](https://github.com/ejc3/durablerun/issues/18) were completed before the
alpha.1 closeout above; the historical alpha.0 exception remains disclosed.

The default product thesis remains a Turso-first TypeScript durable-workflow
engine. The historical phase inventory below is an options map, not permission
to run several tracks at once.

**Exit test:** from a clean external application, a developer installs
`@durablerun/core`, `@durablerun/sdk`, `@durablerun/driver`, and
`@durablerun/store-libsql`, deploys one Vercel application backed by Turso, and
runs a one-queue workflow through trigger, suspend, resume, and inspection.
One bounded tick executes inline, a lost launch is recovered, and every public
mutation or inspection is denied unless a host-supplied authorization plugin
allows its operation. The complete path is reproducible from checked-in
instructions and a hosted receipt, not workspace links or maintainer state.

**Critical path:**

1. Make the four packages consumable from a clean app: built artifacts,
   exports, dependency metadata, and an install smoke test.
2. Add one small, fail-closed authorization port at the HTTP boundary. A host
   may plug in its own scheme; the framework supplies request facts and asks
   for an allow/deny decision for `task.enqueue`, `event.emit`, `tick.run`, and
   `task.inspect` before parsing or performing work.
3. Ship the minimum Vercel route adapter and example for one Turso database,
   one queue, and an inline bounded tick. Reuse the scheduler and SDK rather
   than adding a parallel hosted engine.
4. Retain one hosted end-to-end receipt proving trigger → suspend → resume →
   inspect and the existing lost-launch recovery path, then stop.

**Live delivery ownership:**

- **PRH.1 hosted-alpha foundation — DONE (GitHub PR #20, merge `a7b3078`):**
  shipped the four consumable packages, fail-closed authorization plugin
  boundary, exact four-route Vercel adapter, and Turso example.
- **PRH.2 immutable release, deployment, and receipt — DONE (2026-09-07):**
  bound `v0.1.0-alpha.0` and its four package assets to the PRH.1 merge,
  passed a clean external install, typecheck, and all five example tests,
  migrated the dedicated Turso database, and deployed the Vercel example.
  The [hosted receipt](receipts/hosted-alpha-v0.1.0-alpha.0.json) proves all four
  unauthenticated operations were denied, event suspension and completion,
  and exactly one lost-launch reopen with the user attempt still one.

**Non-goals:** QStash or another alarm service, detached HTTP workers, a
resident driver, MySQL, child workflows, sagas, sharding, dedicated placement,
EndingFeed, the WDK wrapper, a hosted UI, and the PR3.9/PR3.10 assurance
expansions. These remain options until hosted-alpha use supplies a concrete
reason to pull one forward.

Companion to DESIGN.md (the spec). Rules for every PR: lands green (lint,
format, unit + conformance) before the next branches off it; adds the
conformance cases for what it builds; updates DESIGN.md in the same diff if
behavior diverges; target ≤ ~800 diff lines including tests. Stack coherence
per the global workflow rules: each PR branches from the previous PR's branch.

Workspace shape (pnpm):

```
packages/
  core/          engine types, port interfaces, retry math — zero I/O deps
  conformance/   the dialect-agnostic suite; takes a SchedulerStore factory
  store-libsql/  SQLite dialect via libsql (file:/:memory: now; Turso Cloud
                 URLs are the same dialect — cloud wiring lands in Phase C)
  store-postgres/ Absurd-SQL transliteration    (Phase 4)
  store-mysql/   token-claim dialect            (Phase 4)
  driver/        tick() + resident loop (+ serverless handlers in Phase C)
  sdk/           ctx API (step / sleepFor / awaitEvent / spawn)
apps/
  web/           (Phase C) Vercel app: /api/tasks|events|tick|worker|inspect
```

**LOCAL-FIRST IMPLEMENTATION (decided 2026-07-18):** engine work remains
reproducible on this machine — SQLite via `file:`/`:memory:` libsql,
PostgreSQL 17 in a local container, and driver/workers as local Node processes.
The hosted-alpha milestone admits exactly one Vercel + Turso vertical slice;
fleet infrastructure, external alarms, and a hosted UI remain later options.
`pnpm verify` is the local CI gate.

## Phase 0 — rails (local)

- **PR0.1 scaffold**: `git init`; pnpm workspace + TS strict (`.js` specifiers,
  ts-api lessons); lint/format; `pnpm verify` gate; repo CLAUDE.md (commands +
  invariants pointer). *Gate: verify green on empty suite.*
- **PR0.2 externally owned review configuration** — NOT STARTED. CodeRabbit
  and Greptile both select review configuration from the pull request's source
  branch, so no file in this repository can stop that same branch from
  weakening its review rules. Move the required rules into an organization-
  or service-managed policy that a pull request cannot edit, then make that
  policy a required check. Until an administrator does that, both hosted
  reviews are advisory and source-branch-owned; `base-gate` independently
  grades code but does not change their configuration provenance.

## Phase 1 — scheduler plane on SQLite (inline placement)

Primitives-first rule for this whole phase: the engine is built on exactly
three controllable primitives — `SqlExecutor` (`batch(label, stmts) → rows`,
the ONLY I/O), `IdSource` (all ids/tokens injected), and DB-side time with the
`fake_now` override. Actors (tick, worker) may only `await` port calls, so the
harness owns every suspension point. Correctness falls out of controlling
these three things; nothing else in the system does I/O, time, or randomness.

- **PR1.1 core types + ports + primitives**: SchedulerStore/Launcher/
  WakeSignals interfaces; `SqlExecutor` + `IdSource`; Task/Run/Lease types;
  retry-policy math (pure, unit-tested); error taxonomy (Suspend,
  LeaseLost≙AB002, RunSuperseded≙AB001). No I/O.
- **PR1.2 schema + store skeleton**: DDL (tasks/runs/checkpoints/events/waits +
  shard-meta with fake_now + schema_version); idempotent migration runner
  (memoized batch DDL); store-libsql over `SqlExecutor` (`file:`/`:memory:`).
  Turso Cloud specifics (remote URLs, auth, readiness gate) → Phase C.
- **PR1.3 simulation harness v1 (before the claim machinery, deliberately)**:
  seeded deterministic scheduler serializing actor port-calls; crash injection
  before/after any labeled batch; batch duplication (at-least-once channels);
  fake-now time control; failure replay by seed. Jepsen-style checkers over
  the store: no double-execution, no lost run, monotonic fences.
- **PR1.4 spawn / claim / activate / heartbeat**: the fenced claim batch with
  `claim_gen`, per-claim activation CAS, heartbeat CAS — each landing with its
  scripted sims + fuzz coverage. Conformance: idempotent spawn; N concurrent
  ticks never double-claim; duplicate delivery dies on the CAS; zombie
  heartbeat returns lease-lost.
- **PR1.5 sweep + cancellation**: activation-state classification — lost-launch
  reopen (relaunch counter, backoff, terminal cap) vs `$ClaimTimeout` successor
  (`infra_retries`, carried fields); cancellation policies. Sims: no attempt
  burn on lost launch; crash-mid-sweep idempotent; cap → terminal failure.
- **PR1.6 transitions + checkpoints**: complete/fail/reschedule as post-state
  fenced batches (§3.4 rule 1); retry-run insert; checkpoint upsert with lease
  fence; nextWakeAt. (Repeat counters — `name`, `name#2` — are SDK-side
  naming, deliberately deferred to PR2.3: the store stores whatever
  checkpoint name the SDK derives.) Sims: zombie
  complete is a no-op; chaining is attempt-neutral. Nightly seeded-fuzz run
  wired into `pnpm verify:fuzz`. Two FDB adoptions land here: a determinism
  lint (Date.now/Math.random/timers banned in core/driver/sdk — discipline
  becomes structure) and buggify flags (sim-only spurious lease-lost, short
  claims, failed heartbeats — engine code must survive its own error paths).

## Phase 2 — drive (both modes) → first dogfood

- **PR2.1 tick()**: pure composition over the ports (cancel→sweep→claim→launch→
  next-wake, K/K_s bounds, successor-tick rule). Unit-tested against fakes.
- **PR2.2 resident driver**: loop + adaptive sleep-until-next-wake + `/wake` +
  graceful shutdown (asyncio-style lifecycle discipline, TS edition);
  single-shard registry heartbeat row. Runs locally against `turso dev`.
  Carried a deliberate deferral from the PR2.1 review, and built it: a launch
  watchdog. A hanging launcher call stalled its tick then, and the timeout
  seam (an injected clock, since engine code bans ambient timers) belongs to
  the loop, not to tick(). By default the loop races every launch against its
  clock and hands a timeout to the reconciler as a failed launch
  (`withLaunchTimeout` in `packages/driver/src/loop.ts`), held by the case `a
  hanging launcher is abandoned by the watchdog and the run recovers` in
  `packages/driver/test/loop.test.ts`. The loop's option
  `launchTimeoutSeconds: null` turns the watchdog off for a launcher that runs
  the worker inline.
- **PR2.3 worker runtime + Launcher**: local worker HTTP server (activate →
  preload → execute → transition → unconditional ping), HMAC fire-and-forget
  launcher over localhost, SDK core (`ctx.step`, `sleepFor/Until`). Local e2e:
  enqueue → done; kill-worker chaos → sweep recovers. Carried one deferral
  from the loop review, and built it: the `/wake` HTTP endpoint (producers
  could not reach the in-process wake() then). The driver's HTTP face serves
  `POST /wake` (`packages/driver/src/http.ts`), and a case of
  `packages/driver/test/http-lifecycle.test.ts` posts to it on a real local
  server. The other one it carried, an abort signal through the Launcher
  port, is PR2.5b.
- **PR2.4 local chaos e2e**: multi-driver + multi-worker processes against one
  SQLite file; scripted kill/drop/duplicate scenarios from the sim harness run
  against real processes. The transport-lifecycle deferrals it carried from
  the residual review (the worker's shutdown order, deadlines on the detached
  launch and wake requests, header and request timeouts, body draining) are
  PR2.5b. The last one it carried from that review, splitting permanent SQL
  errors from transient unavailability in the executor's error typing, is
  PR2.5a. Includes the systematic fault MATRIX from the
  PR2.1 lesson: every batch label x every legal fault (crash, duplicate),
  with per-operation bounds asserted — curated fault lists missed the
  duplicated-claim bound violation for four review cycles. *Phase gate: a dogfood job (e.g. a local repo-backup
  task) running continuously on the engine.*
- **PR2.4a the chaos process test picks no port**: DONE. PR2.4's test of real
  processes, `packages/driver/test/chaos-process.test.ts`, picked its ports by
  arithmetic on the process id. Two runs on one machine whose ids agreed modulo
  1,000 asked for the same ports, and the later run failed with `host exited
  early: 1`, which reads like the engine bug the test exists to catch. Each host
  bin now reports the port it bound in its one ready message, and the test reads
  it. Of the ten hosts the file starts, five bind on port 0, four drivers are
  given no wake port and bind nothing, and one replacement worker takes over, by
  number, the port the OS gave the worker it replaces, because the driver was
  told that URL. The start helpers take a started worker and refuse a bare
  number. The test determinism review rule flags any port number fixed before
  the bind and passes port 0.
- **PR2.5a executors type a permanent SQL error apart from an outage**: DONE.
  A constraint violation, a value out of range and a syntax error read as
  `StoreUnavailableError` on every dialect, which every consumer retries, so a
  deterministic failure inside an activated run was retried until its
  infrastructure budget was gone. Core has a new type, `PermanentStoreError`, a
  sibling of `StoreUnavailableError` as `SchemaMismatchError` is, and each
  executor types it from the driver's error code and never from message text
  (DESIGN.md §3.2): libSQL from the primary SQLite result code, PostgreSQL and
  MySQL from SQLSTATE classes 22, 23 and 42. MySQL keeps two lists of numbers
  beside the classes: 1203, 1226 and 1461 are read before the class and stay
  outages, because they are limits that a retry cures and MySQL files them
  under class 42, and 1265, 1364, 1366 and 3819 are typed permanent though
  MySQL files them outside the three classes.
  A code the map does not know stays an outage, a deadlock victim keeps its
  retry, and on libSQL a syntax error stays an outage, because SQLite files it
  under its generic code. One shared conformance surface, `executor-errors`,
  holds the kinds on three dialects. Its constraint case was committed failing
  on libSQL, PostgreSQL and MySQL, beside two worker pass cases. The surface
  first broke one kind of constraint, a primary key. The simplify pass asked
  why the shared surface held one kind where the schemas declare four, and the
  CHECK case then failed on MySQL alone, which answers a broken CHECK
  constraint with error 3819 under HY000: committed failing, then typed by
  number. Each executor's own cases run on a fake driver, or on a table of the
  author's own, so they could not show it. The pull request's one review then
  found the same gap three more times
  (`postmortems/pr2.5a-permanent-store-errors-review.md`):
  the three limits under class 42, which this entry's rule
  by class had turned from outages into permanent errors, a NOT NULL column
  left out (1364), and text that is no number (1265). Each was committed
  failing and then fixed, and the class was closed at its source: one
  real-server case reads the server's own list of error numbers and holds both
  of the executor's lists to it (DESIGN.md §3.4). Run over the executor as it
  was before the fold, it fails naming all five numbers.
  What consumers do was decided before any code. A worker pass treats the new
  type exactly as an outage, through an internal control kind of its own,
  because naming an error more precisely must not change who pays for it, and
  the published `WorkerOutcome` did not change. The one visible change is the
  hosted answer: 500, where the same failure answered 503. No log line was
  added, because no log seam exists. The self-concurrency surface books the new
  type with the outages, so a port call that breaks a constraint still fails
  its contest, and the SDK's replay equivalence harness fails every store call
  it samples, the odd calls from the third and the last call, once with an
  outage and once with a permanent store error, under a floor that fails unless
  every store method the sweeps failed met both kinds. The harness first drew
  the kind by the call's number, which landed the permanent kind on two store
  methods of twelve while this entry said every call: the review measured it,
  and the floor was committed failing before the draw changed. Twenty-three
  mutations hold the new conditions: one for the rule of each map, one for each
  member of a map and of MySQL's two lists, one for the rule that reads a limit
  before its class, two owned by the case that reads the server's list, and
  one each for the worker pass and the contest's booking. The registry holds
  1069.
  - Option for the worker pass, not built, with its trigger: a run whose store
    call fails permanently ends at once, as neither the task's failure nor an
    exhausted infrastructure budget. It needs a terminal reason of its own and
    a transition that writes it, so it is a spec change first
    (`specs/Scheduler.tla`, beside FailRunTerminal), and it holds a design
    question for the maintainer: the write that ends the run goes to the store
    that has just refused a write. Whoever builds it keeps the admin's
    convergence out of it: racing migrators meet a constraint violation by
    design, the loser's sentinel (DESIGN.md §3.4), and `migrate()` has no run to
    end. Its spec also says what a run does with a unique violation that came
    from an id collision, which a retry with a new id cures, where no retry
    cures any other permanent answer. Trigger: the first permanent code met on
    an activated run in dogfood or CI, or the first `$InfraRetriesExhausted`
    whose cause was one.
  - Option for the libSQL executor, not built, with its trigger: type a syntax
    error permanent on libSQL too. `SQLITE_ERROR` is SQLite's generic code, and
    it also names a transaction state error that a new connection cures, so the
    code alone cannot say which, and the executor reads no message text.
    Trigger: the driver reports a code, or a field, that tells the two apart.
  - Option for the fault matrix, not built, with its trigger: fail a cell when
    a port call rejects with a type the cell did not inject. The matrix's
    driver actor wraps every port call in a bare catch, so that a crash it
    injected reads as a process that died, and a green matrix therefore says
    nothing about a port call that met a permanent store error, or any other
    rejection nobody expected. It was so before this entry. Here the question
    was answered another way, by counting every `PermanentStoreError` the
    conformance directory constructs on three dialects, by batch label: no
    scheduler port batch met one under legal use. Trigger: a port call is found
    to reject with an unexpected type inside a cell the matrix passed.
  - Option for the self-concurrency surface, not built, with its trigger: book
    as a refusal only what the contract names as one, and fail a contest on
    everything else. Its booking lists what is NOT a refusal, an outage and now
    a permanent store error, so any other type that fails the same way in both
    orders of a contest still passes, a `SchemaMismatchError` among them. It
    was so before this entry, and turning the list around needs every contest's
    legal refusals enumerated first, the admin's and the spawn's among them.
    Trigger: a contest is found to pass with an error in both orders.
  - Option for the executors, not built, with its trigger: widen the maps.
    `SQLITE_TOOBIG` and `SQLITE_RANGE` on libSQL, and SQLSTATE classes 21 and
    54 on the two servers, stay outages, because no case here could produce one
    through a port. On MySQL the case that reads the server's list names every
    number it leaves an outage though its name says a refused value, and why.
    A name can miss one: 1153 (`ER_NET_PACKET_TOO_LARGE`, 08S01) stays an
    outage though the same statement is refused every time, which is main's
    behaviour and the safe side. Trigger: one of them is met in a run.
- **PR2.5b the HTTP transport's lifecycle, and an abort signal through the Launcher port**: DONE.
  `Launcher.launch` takes an optional second argument whose one field is an
  abort signal. The resident driver's launch deadline hands every call a signal
  and fires it once the failed launch is decided, and the HTTP launcher ends its
  request with it. A worker that accepts a connection and never answers now
  holds the driver's connection until the deadline, where it held it for
  fetch's own five minutes. An aborted launch is reconciled exactly as a call
  that never settles, and nothing a launcher answers after the abort is read: a
  case compares task rows, run rows and loop counters, under one seed, between
  a launcher that never hears the abort and one that lets go and then claims
  the launch was taken. The worker's wake ping carries a deadline of five
  seconds on the injected clock. The worker server's `close()` stops accepting,
  lets a request that is on the wire finish with an answer that ends its
  connection, waits at most five seconds on the injected clock, force-closes
  the rest, and then waits for the passes in flight. Before, it destroyed every
  connection at once, so a launch on the wire was never answered, or ran with
  its ack dropped. The wake server's `close()` ends every connection at once.
  Before, a client that connected and sent nothing held it open for as long as
  it liked. Both servers give a connection ten seconds for its headers and
  thirty for its whole request. A request rejected with a body was expected to
  leave its kept-alive connection unusable, and does not: the platform discards
  what is left of the body once the response has finished, on every route
  tried, so two cases pin that and no code changed. Thirteen mutations hold the
  new lines, and the registry goes from 939 to 952.
  - Option, not scheduled: end the connections that never sent a byte when the
    worker server's `close()` begins. Today such a connection holds `close()`
    for its whole bound of five seconds, measured in the review at 5.0 s for a
    silent raw client, where the old `close()` took no time, and at 3.9 s for
    the connection that fetch's pool opens after an aborted launch. Trigger: a
    host that calls `close()` where those seconds matter, such as a deploy that
    waits for it. The red is ready-made: a raw client connects and sends
    nothing, and `close()` has to resolve with the clock where it was.
  - Option, not scheduled: a standing control for the two cases that pin the
    platform's discard of an unread request body. Today the control is a run by
    hand: with the discard switched off both cases fail, and with their first
    bodies of 1,000 and 5 bytes both passed. A case would switch the discard
    off and expect the pins' scenario to wedge. Trigger: a change to either
    pin, or a new major version of the runtime.
  - PR2.5b's one review found no HIGH, no MEDIUM, three LOW and two notes,
    recorded in `postmortems/pr2.5b-transport-lifecycle-review.md`. Four are
    counted there: a sentence of DESIGN.md that was narrower than the code, two
    pins that could not fail for the reason they name, a wrapper that dropped an
    argument of the port, and a comment that blamed the client for every stall.

## Phase 3 — full Absurd semantics

- **PR3.1 events** (SPEC-FIRST: implements the TLC-verified EmitEvent /
  AwaitEventRegister / TimeoutWake actions from the extended Scheduler.tla —
  the spec lands before this PR opens): emit/await (inline durable-at-emit
  batches), timeout branch, wait rows. Conformance: emit-before-await,
  await-before-emit, timeout-vs-emit race, one-shot first-write-wins, plus
  executable twins of the spec's no-lost-wakeup and no-resurrection
  invariants. The review round found five bugs (see
  postmortems/pr11-events-review.md); it carried three deferrals from that
  round. The stale-fence fault column in the generated fault matrix is
  built, narrowed to a stale-token column, as PR3.1c below. Two stay here:
  a fence-surface lint
  (every caller-supplied identity parameter appears in every write fence
  of its batch or carries an explicit waiver), and structural
  wake-consumption binding (a wake bound to its awaiting step instead of
  consumed by a flag — DONE: the wake_step column, codex final review).
  The lint is an option, not built. PR3.1c's column holds the claim token and
  the generation for the calls that take them, and nothing holds a caller's
  other identities as a class. Trigger: a write label found whose fence leaves
  out an identity its caller supplied.
  A second review round against the final head found six more bugs (see
  postmortems/pr11-codex-final-review.md), leaving two deferrals of its own.
  One is DONE as PR3.1d below: a schema guarantee that an event payload is
  never SQL NULL. The other is built too:
  canonicalize-and-classify a handler result at the source so a
  non-serializable result is a permanent user failure, not a silent completion
  with NULL. The worker serializes a handler's result
  inside its user-failure classifier (`serializeTaskValue`, called in
  `packages/sdk/src/run-worker.ts`), and a value with no JSON form is a
  `FatalTaskError`, which fails the task for good. The case `owns task
  serialization and permanent-failure boundaries in one aggregate` in
  `packages/sdk/test/run-worker.test.ts` holds it for a function, a symbol, a
  bigint and a cyclic object: one execution and one attempt of five.
  Attestation-artifact freshness is DONE: the Codex log and
  multi-lens journal each carry one exact review-head binding checked against
  the PR head before the status can post.
- **PR3.1c stale-token column**: DONE. Narrowed from the stale-fence fault
  column that PR3.1's entry carried from PR #11's review. Shown needed on
  2026-09-19: with `fail-rollback`'s claim token unfenced the libSQL
  conformance file stayed green, 3,342 of 3,342, while a stale token ended a
  saga, and `complete`'s token was held by one hand-written line. The column
  (`conformance/src/stale-token-column.ts`, DESIGN.md §3.4) generates one case
  for each call that presents a claim, read from what the poison matrix's
  `invoke` passes: thirteen calls, the twelve token-taking write labels and
  the spawn of a child, which `invoke` did not make until this PR. A case
  calls under the claim's token one character short, one character long, and
  under another live claim's token, requires the lost-lease answer and
  unchanged rows, and then requires the same call under the claim itself to
  win. Activate and defer-launch are also held to the claim's generation, from
  both sides. With the same bend in place the whole libSQL conformance file
  has one red of 3,395, `fail-rollback refuses a caller that does not hold the
  claim`. The claim-timeout sweep's generation comparison, which nothing
  pinned and the assessment read as redundant, is pinned and not deleted:
  DESIGN.md already says every lease sweep acts on the claim its scan read,
  the lost-launch write reports a scanned count that only the generation ties
  to the row, and the claim-timeout batch once trusted a scanned attempt. Two
  cases hold both lease sweeps to it, from the claim before and from a claim
  not yet made. Twenty mutations, the first to name core's claimed-run,
  claim-receipt, lease, suspend, complete, fail, checkpoint and sweep
  statements, are each owned by a case of the column: 972. The hand-written
  stale-token lines for heartbeat, set-checkpoint, reschedule with a delay,
  suspend, complete, fail and expireLeaseNow are gone, and the immediate chain
  keeps its own case. The column adds about 0.5 s to libSQL's conformance,
  about 1.4 s to PostgreSQL's and about 1.3 s to MySQL's.
  - An option, not built: seed the lost-launch sweep at the relaunch cap too.
    The column's lost-launch case reaches the reopen statement, so the cap's
    statement can lose its generation comparison alone with every case green,
    which was written and run. The cap's write takes what it needs from the
    stored row and reports no scanned value, so nothing durable rests on it
    today. Trigger: the cap's write comes to report a scanned value, or
    something durable comes to rest on its generation comparison.
  - An option, not built: a second argument form of `fail` in the column, the
    one that asks for a retry. The column calls `fail` and `failRollback` with
    none, and the scheduler suite's case of a stale `fail` with budget left
    holds the retry form by hand. It would move the pinned thirteen calls to
    fourteen and add a mutation. Trigger: a change to the retry arm of `fail`,
    or to that hand-written case.
  - PR3.1c's one review found no HIGH, one MEDIUM and five LOW, recorded in
    `postmortems/pr3.1c-stale-token-column-review.md`. Five are counted there:
    three holds of the column that could not fail, and two sentences that said
    more than was held. All six are folded. The fold's own unfiltered audit
    caught one defect that a fix had introduced, before anything was pushed.
- **PR3.1d an event's payload is never SQL NULL, by the schema**: DONE. The
  deferral PR3.1's entry carried from `postmortems/pr11-codex-final-review.md`.
  An await that timed out answers with no payload and an emitted event answers
  with its payload, so an event row that held SQL NULL would read as a
  timeout, and only the port, a TypeScript type and the two reads of an event
  stood in the way. Schema version 10 makes the state unwritable on all three
  dialects (DESIGN.md §3.4 rule 12).
  - Red first: one case of the shared schema and admin surface writes SQL NULL
    over a stored event's payload through the fixture's raw executor, by a new
    kind at the fixture's storage-corruption door, and requires the schema to
    refuse it. It failed on libSQL, PostgreSQL and MySQL, each of which stored
    the NULL.
  - PostgreSQL declares the column NOT NULL with one `ALTER TABLE`. MySQL
    declares it through a form the catalog guards, which closes PR4.3's open
    item (4): it does nothing once `information_schema` calls the column NOT
    NULL, so a rerun after a crash or a replay from a stale plan leaves a later
    declaration alone, a column the catalog does not hold fails loudly, and the
    runner's generated crash cuts took the version in with no edit. It asks
    for the change in place and with no lock, so its own text refuses a NULL in
    a session with no strict `sql_mode`, where the bare change stored an empty
    string. libSQL cannot declare it, because SQLite cannot
    add NOT NULL to a column that exists. The rebuild that would declare it was
    measured and refused: on a million events of 1 KB it took 48 and 56 s,
    doubled a 4.5 GB file, and a fifth to a third of the calls of a worker of
    the older build failed, few of them by waiting out its busy timeout and most
    by the defect that PR3.15 names. Two triggers hold the payload there, and
    the version's third statement makes the update trigger check the rows
    already there.
  - Measured on a million events under the traffic of a build whose last
    version is 9 (DESIGN.md has the traffic and every run): PostgreSQL 85 to
    129 ms with 64 B payloads and 390 ms with 1 KB, MySQL 1.1 s and 2.5 to 2.6
    s, libSQL 90 and 430 ms with nothing else running. No call of the older
    build failed on any dialect. Those are warm figures. On a libSQL file that
    is not in the page cache the version's check is a scan under the writer
    lock: on a cold 4.5 GB file `migrate()` took 14.9 s and 24 of another
    connection's calls failed, at most three of them by waiting out its busy
    timeout and the rest by PR3.15's defect. The finding query run first, under
    no write lock, took it to 0.3 to 0.4 s with no call failing, and DESIGN.md's
    operator note says to run it. Each server's statement queues behind an older
    transaction that holds `events`, and MySQL's rebuilds the whole table in
    place, holding the named migration lock throughout.
  - A row that already holds NULL is a foreign writer's or tampering. On each
    dialect a case through the real executor holds that `migrate()` fails by
    the dialect's own refusal, leaves version 9 and leaves the row as it was.
    The bare MySQL change refuses only under a strict `sql_mode`: without one
    it succeeds and stores an empty string where the NULL was. The version's
    text therefore asks for the change in place and with no lock, which MySQL
    refuses outside a strict mode with error 1846, and a case sends the
    version's own statements over such a session and requires that refusal.
  - The statement builder's table declarations say NOT NULL, so assigning a
    value that may be NULL to the payload is a type error in every statement
    the stores build. The shared comparison of those declarations with each
    catalog gained one rule for every dialect: NOT NULL in the catalog, or a
    raw write of NULL seen refused through the storage-corruption door, by
    both kinds of write that can store one, an UPDATE and an INSERT.
  - The invariant library reports an event row that holds NULL, so every sim,
    scenario and fuzz walk checks it. Its witness and the older witness of a
    run whose stored event holds NULL go through the same door, and every
    dialect refuses them. Its positive control is a libSQL case that drops a
    trigger as tampering would.
  - Six registered mutations: the column change on each server, MySQL's guarded
    form, its clause, and the invariant library's two conditions on a stored
    NULL.
    libSQL's three statements have none, by the registry's own rule: its
    self-test refuses a live mutation of libSQL's migration file, which a hash
    freezes. Three entries were written first, each caught by a filtered run,
    which is the evidence that libSQL's two cases can fail, and the self-test
    then refused them. No engine statement changed, so no corpus file moved,
    and nothing here is a new protocol, so no TLA model changed.
  - Options, not built. (1) libSQL's catalog could declare the column through a
    table rebuild for databases small enough. Trigger: a reader that needs the
    rule from a catalog read of libSQL. (2) The port's own refusals of a stored
    NULL (the emit gate and the two reads' type checks) are now behind the
    schema on every dialect. They stay: libSQL's also refuses a payload that is
    not text, a build can meet a database below version 10, and removing them
    would move the corpus on three dialects. Trigger: a stated oldest schema
    version. (3) The poison matrix runs a witness that every dialect's schema
    refuses once for each of its 21 write labels, and each run opens a fixture,
    sees the write refused and closes. One cell for such a witness would do,
    for these two and for the numeric witnesses PostgreSQL and MySQL refuse.
    It changes the matrix's machinery and its pinned counts. Trigger: the
    matrix's share of a conformance leg's time becoming a finding. (4) A read
    that the runner sends outside the write transaction before a version whose
    check scans a table, so that libSQL's scan under the writer lock always
    finds its pages warm, where today DESIGN.md's operator note asks for it by
    hand. It changes the runner's shape on three dialects. Trigger: a
    deployment whose `events` table does not fit the page cache. (5)
    PostgreSQL's three-transaction form: `ADD CONSTRAINT ... CHECK (payload IS
    NOT NULL) NOT VALID`, `VALIDATE CONSTRAINT`, `SET NOT NULL`, and a drop of
    the constraint. Measured in review on a million rows of 1 KB (1.2 GB): 0.3
    ms, 263 ms under SHARE UPDATE EXCLUSIVE, which blocks neither reads nor
    writes, 0.3 ms and 0.6 ms, against the shipped form's 176 ms scan under
    ACCESS EXCLUSIVE. A lock is held to its transaction's end, so it costs
    three versions under the present runner, and it does not remove the queue
    behind an older transaction. Trigger: a deployment where the scan under
    ACCESS EXCLUSIVE is measured to matter.
- **PR3.15 a libSQL write that fails busy fails the calls that follow it on
  its connection**: DONE. Older than any version here, met twice on
  2026-09-20 while PR3.1d was measured and reviewed. What it was, from the
  client library's own source and three one-file reproductions (DESIGN.md §3.2
  has the argument line by line): when a write batch on a file database fails
  with SQLITE_BUSY, once the executor's five second busy timeout runs out, the
  batch's own `BEGIN IMMEDIATE` is left in progress on its connection. SQLite
  leaves a statement whose step failed busy unfinished, so that it can be
  stepped again. The native binding (`libsql` 0.5.29) resets a statement only
  before it runs it again, and the client (`@libsql/client` 0.15.15) prepares a
  new statement for every call, so only the garbage collector ever finishes
  it. Until then SQLite refuses every COMMIT on that connection with
  `SQLITE_BUSY: cannot commit transaction - SQL statements in progress`. Two
  things the first reports had not isolated: a WRITE that follows, sent after
  the lock is free, fails the same way, and a third executor on the same file
  is not affected. A reviewer of another pull request measured the same
  pattern independently, in a process of its own, and the first success came
  72 ms after the lock's release. By that pattern most of the calls that
  failed beside PR3.1d's cold scan were this defect and not the busy timeout.
  - Red first, on a real file with the executor as production opens it and a
    second connection holding the write lock. The next read while the lock is
    held, the next write once it is free, and a read made in the same tick and
    queued behind the failed write each failed by name with that message, and a
    read on a third executor passed as the control. A case lowers the five
    second wait on its own connection with a PRAGMA sent through the batch
    port, which no store statement does, so its wait is 10 ms. Run once at
    the full five seconds, the first case failed the same way after 5.0 s.
  - The fix is in the libSQL executor alone. A failed batch of a database file
    marks its connection suspect. The next batch first asks the connection the
    question a COMMIT is asked, an empty read transaction sent as SQL text,
    keeps a connection that answers, and replaces one that refuses by closing
    the client and reconnecting it, with the two PRAGMAs applied again. A
    recovery that fails is an outage once and is owed by the next call. A file's
    batches run one at a time, so a batch that was waiting behind a failed one
    runs after the mark and not before it. A new connection must reach the file
    the executor fixed when it was made: `open()` resolves a relative path and,
    right after its client opens the file, fixes the path the client reopens,
    the file that path names with symbolic links resolved, and that file's
    device and inode; a client handed to the constructor is fixed at
    construction from the URL it was made with, and without that URL is never
    reconnected; an empty path and a `file::memory:` path are treated as
    `:memory:` is. The path the client will reopen is checked before a
    reconnect, and SQLite's name for the new connection's file and the path
    after it, so a file that is gone or was replaced, or a path that now leads
    elsewhere, is refused and never switched to. After a refused reconnect the
    executor keeps the connection it had, and once its failed statement is
    collected that connection serves the file it opened again, as the base does.
    A client its owner closed is not reopened, a batch's arguments are copied at
    the call, a `FILE:` scheme is a file, an in-memory database keeps its one
    connection, a closed executor stays closed, and a hosted client is
    untouched. Twenty cases on a real file hold the recovery, one holds an
    in-memory database through a failed batch, eight hold a reconnect to the
    file the executor fixed, two hold the databases it never reconnects, an
    empty path and a `file::memory:` path, and two unit cases hold the
    comparator of two files and the file fixed at open. Each guard of the
    executor, removed by hand alone, fails the cases named here: the question,
    the mark of a failure and the file fixed at open fail the cases of the next
    read and the next write among many; the question that answers broken fails
    the connection kept after a broken constraint; the queue fails the queued
    read and the queue of five; the closed check after the question fails the
    close during the question; the PRAGMAs marked only after they run fail the
    PRAGMAs applied again; the mark cleared after a recovery fails the question
    asked once; an owner's close fails the two owner's-close cases, and the mark
    cleared after a reconnect that threw fails the one after a reconnect that
    threw; the executor's own client and the PRAGMAs owed by a new connection
    fail the recovery that can fail; the check at the path before a reconnect
    fails the removed file, the relative handed client and the symlink; the
    check after the reconnect, its mark and its close fail the new connection
    that opened another file; the handed client's URL fails the handed cases;
    the relative path resolved fails the change of directory; the empty path,
    the `file::memory:` path, the percent decoding and the case of the scheme
    each fail their own case; the comparator's four comparisons and the file
    fixed despite a change during the open fail the two unit cases; and the
    arguments copied at the call fail their case, and the bytes copied at the
    call their two, a Uint8Array's and a Buffer's. Removing the close before a
    reconnect ends the test process, as the next bullet says.
  - A second defect of the binding was met on the way. It is avoided and not
    fixed: reading the transaction state of a closed connection ends the process
    with a panic, and the client reads it whenever a batch fails after a
    `reconnect()` that could not open the database. The executor closes the
    client before it reconnects, so a client whose new connection did not open
    is closed itself and refuses every call before anything reaches the binding.
    Upstream knows it: `@libsql/client` 0.18.0's own source comments that
    reading `inTransaction` on a closed database aborts the process, and by
    reading the binding's main branch answers false there.
  - The class. The layer that should have caught this is a check with real
    drivers that a failed batch leaves its executor able to serve the next one,
    and the fault matrix cannot be that layer, because it injects faults above
    the driver. Two shared conformance cases, the same on all three dialects,
    now hold it. One fails twelve write batches in a row INSIDE, on a broken
    constraint, which halts its statement and so cannot fail for this defect.
    The other makes a write batch give up waiting for a lock another connection
    holds on the task's row, which can, and against the base executor it fails
    by name on libSQL and passes on the two servers. Each fixture offers it a
    surface: an executor a second connection can reach, a database file of its
    own on libSQL, a hold on the row's write lock, and the dialect's statements
    that shorten the wait.
  - Three registered mutations, three more than main's 1091 and 1094 in all,
    show that the fix can fail, each caught by name by its own case: a question
    that always answers that the connection is whole fails the case of the next
    write, a file executor whose batches overlap fails the case of the read
    queued behind the failed write, and a reconnect that does not check the file
    at the path fails the case of a removed file, which the reconnect then
    creates again. Each was run by hand alone before it was registered, and each
    is a program tsc accepts.
  - Before the shared case held it, the two servers' lock-wait form was provoked
    by hand on servers of our own: PostgreSQL's `lock_timeout` (55P03) and
    MySQL's `innodb_lock_wait_timeout` (1205) refused a write inside a batch
    twelve times in a row, more than either pool holds connections, and each
    executor then answered a read while the lock was held and a write once it
    was free, with every failed batch's first write undone.
  - What a replaced connection costs is measured and stated in DESIGN.md §3.2
    with its conditions: about a quarter of a millisecond, paid only after a
    failure that really broke the connection, and two descriptors and about 0.2
    MB until a collection and then a turn of the event loop release them, a peak
    of 255 descriptors across 20,000 failures in a row when the event loop
    turns. Until it is collected an abandoned connection is still a connection
    to the file and keeps its shared lock (libsql-js#228), and the descriptor on
    the database file stays open while any connection in the process holds the
    file.
  - WHEN TO DELETE THE WORKAROUND. The canary case of
    `packages/store-libsql/test/failed-batch-recovery.test.ts` sends the defect
    to the RAW client and requires that it is still there. It fails, with a
    message that says so, when a release of the library finishes a statement
    whose step failed busy. Upstream: tursodatabase/libsql-client-ts#352, which
    points at tursodatabase/libsql-js#228, and carries our comment (posted
    2026-09-21). The fix is proposed and not yet released: our libsql-js#237
    was closed in favour of #238, which the library's maintainer built on our
    commit, and which resets the statement after `run()` succeeds or fails.
    Delete then, from the executor, the
    question, the close and the reconnect, the recorded file and its two checks,
    and the canary with them, and the queue unless something else has come to
    rely on it, with the registered mutations of the question and of the check
    at the path, and the queue's registered mutation if the queue goes. Delete
    with them the cases that test the replacement itself: "gets a new connection
    with the five second wait and write-ahead logging on it", "abandons a
    connection that holds no write lock", "is followed by a recovery that can
    fail too", "is not reconnected when it is closed while its question after a
    failed batch runs", "asks its connection once after a failed batch",
    "honours an owner closing its client after a reconnect that threw", and the
    reconnect cases of `reconnect-file-identity.test.ts`. Keep the cases of
    which URLs name a file, the empty path, `file::memory:` and the upper-case
    `FILE:` scheme, and the other cases, which must stay green without them.
  - An option, not built: the rest of the shared conformance suite on a libSQL
    database FILE. It would not have caught this defect by itself: a broken
    constraint halts its statement on a file as in memory, and what breaks a
    connection is a lock wait, which the lock-wait case provokes on a file of
    its own. Trigger: a second defect found on libSQL that only a file database
    shows.
  - An option, not built: a lock probe. While a lock outage lasts, a write
    first takes and gives back the write lock with SQL text sent through
    `executeMultiple`, which finalizes its statements even when it fails, so a
    refusal there leaves nothing in progress and replaces nothing. Measured in
    a loop that never yields to the event loop, 3,000 busy failures in a row
    held 7 descriptors where the shipped shape held 6,003. Its two costs fall
    on the write path during a real outage: one more lock take for every write
    attempt, and a worst case of twice the busy timeout in one wait that blocks
    the process. Production cannot reach the storm it bounds, as DESIGN.md
    says. Trigger: a deployment observed to accumulate descriptors during a
    lock outage.
  - An option, not built, and the root-level alternative the probe rests on: for
    a file database the executor frames the transaction itself. The client's
    `executeMultiple` rolls back any transaction still open when it returns, so
    it cannot send the `BEGIN` on its own: the working form drives the native
    binding's `Database` directly, below the client, with `BEGIN IMMEDIATE` and
    `COMMIT` through its `exec` and the batch's statements one by one in
    between, under the one-at-a-time queue, so that `BEGIN` never runs as a
    prepared statement and nothing is ever left in progress. It would delete the
    question, the reconnect and the canary's reason to exist, at the price of a
    second write path beside the hosted one. Trigger: upstream still unfixed
    when the trigger above is observed, or the recovery found to misbehave in
    use.
- **PR3.3e the label recorders exist once**: DONE. The test executor that
  records the batch labels it is sent had four copies: `recordingLabels` in the
  child-task surface, `RecordingExecutor` in the poison matrix and in the
  libSQL refusal-read test, and `LabelRecorder` in the libSQL run-task-read
  test. One `RecordingExecutor` is exported from `@durablerun/core/testing`,
  where a fourth dialect's tests inherit it. It records each batch's label,
  statement text, and mode before the batch runs, so a batch that fails is
  recorded too. The poison matrix keeps a subclass that also notes whether each
  write batch changed durable state. The helper is in core's testing entry
  point and not in the conformance package because a store's own tests import
  core and do not depend on the conformance package. The entry point is
  released, and a new export of a released entry point is an addition that
  needs no `changed` entry. `storeOverRecorder` in the identifier surface is
  not a copy: it never calls the real executor, so that a refusal shows as no
  batch reached. No statement, corpus file, or assertion changed.
  PR5.4 added a second recorder of labels, and it is not a test helper: the
  CLI's opener keeps, for `selftest` alone, each batch's label and whether the
  store answered it, and `selftest` prints its labels from that. It is in a
  command's own path, and `RecordingExecutor` is under core's testing entry,
  which no command imports. Making the two one moves a name into core's
  released entry, which was not a change for the last fold of PR5.4. Trigger: a
  third recorder of labels, or a first change to what either of the two records.
- **PR3.6 write provenance** — DONE. Every table a compare-and-set targets
  carries `fence_stamp`/`fence_at_ms` (migration v4, DESIGN.md §3.4 rule 8),
  stamps are per STATEMENT, and all thirteen store operations go through
  FencedBatch; the batch-lint debt set is empty and deleted. Seven review
  passes found forty-four defects — see postmortems/pr3.6-fence-provenance.md,
  whose detection ledger records that our own machinery found seven of them,
  three of those in round 6.
  Its residual is NOT recorded here: every item is owned by a named PR below
  (PR3.7, PR3.2, PR4.1). A deferral parked under a DONE heading is a silent
  drop, because DONE is the section a reader skips.

- **PR3.7 close the provenance residual** — DONE. It began after the final
  PR3.6 residual review recorded 0 of 51 defects found by our machinery; the
  preceding provenance round had recorded 7 of 44 (16%).
  PR3.7 closes at 10 of 51 findings self-caught (20%) and 41 review-caught
  (80%); the full mutation audit contributed the final six self-catches.
  Landed: the typed target expression (the primitive generates each
  overwriting follow-on's row selection from the fence whenever its source is
  a table this batch stamped, and `narrow` can only shrink it; `wake-runs` is
  the sole structural exception described below); the data-level provenance
  audit as two invariants
  (`one-batch-two-instants`, `provenance-pair-broken`) which hold for any write
  path, including ones that never touch the primitive; the per-statement
  clock-jitter executor, which compares complete traces and protocol tables in
  its enumerated retry, event, suspend, and cancellation scenarios, including
  an invariant-clean later-clock retry mutation; and a
  canonical monotone source for routine test IDs and provenance tokens. The
  invariant found two fixtures whose reused seeds survived at different
  instants, but it is not an issuance-uniqueness assertion: same-instant reuse,
  zero-row borrowing of old evidence, and reuse after overwrite require the
  source-level mechanism.
  The residuals and the machinery required to close them landed here:
  - **Many-row bounds and typed key pairing are one structural property.**
    `FencedBatch.derived()` now accepts one of five frozen contract relations,
    not independently spellable table and key halves; construction proves the
    named fence stamped that relation's source table, and `seal()` accepts only
    an exact self-table/self-key relation. `rows: 'source-keys'` then means the
    distinct target keys are generated as a subset of the stamped source keys.
    It is not a post-commit count alarm: several physical waits may legitimately
    share one run key, and an alarm after commit cannot prevent amplification.
    Self-source updates use a non-mergeable `DISTINCT` derived table so the
    shared generated shape is legal on MySQL too. Generated UPDATE assignment
    left-hand sides also come from a closed per-table contract: callers supply
    scalar right-hand sides only and cannot name provenance columns through
    duplicate/quoted assignments or mutate public primary identity such as
    `runs.run_id`.
  - **Attributable mutation catches.** The first closeout's 37 live mutations
    each carry an exact behavioral or construction verdict: test file, full
    test name, and marker.
    The marker must be the structured failure diagnostic's first line: bare,
    `Error: <marker>`, exact `AssertionError: <marker>`, or
    `AssertionError: <marker>: …`; an arbitrary substring in rendered source
    context is not evidence.
    Structured valid Vitest output makes a green survivor, bind/compile error,
    different failing assertion, suite error, or process/report disagreement a
    wrong-path result rather than credit.
    The sole normative suite-transport classification is the top-of-file
    contract; this item records attribution behavior without redefining it.
    The verifier runs its classifier, source-owner, and generated-construction
    surfaces across every live mutation. Every TypeScript replacement is
    materialized and parsed before enrollment. Every mutant routed to Vitest
    also passes an incremental compiler value-binding comparison against its
    original source, so a newly unbound runtime identifier is rejected before
    checkpoint or worker creation; only project-typechecked construction
    mutants retain their compiler invocation as the semantic authority.
    Type-only aliases are not runtime values, while class heritage and
    shorthand expressions remain runtime references. Same-file direct
    behavioral markers are bound to their enclosing static Vitest full title,
    while genuinely dynamic titles require an explicit mutation-specific
    reason. Four canonical
    live-enrollment faults attack question-delta, generated-syntax,
    runtime-binding, and static-title coverage. The parallel coordinator and
    routing surfaces exercise their declared injected faults. Exact fixture
    counts live in the canonical self-test output rather than a second
    hand-maintained BUILD inventory.
    The parallel coordinator has its own generated injected faults for shard
    coverage, exact head, exact result inventory, process/report agreement,
    protective memory and CPU ceilings, missing/malformed/signaled transport,
    and cleanup ownership. Full audits use deterministic shards in detached
    exact-head worktrees, build worker-local frozen pnpm link farms, require an
    all-green baseline barrier, and reconcile structured results in registry
    order. One outer `scripts/confine.sh` scope contains the coordinator and
    every raw worker suite; the coordinator proves the live cgroup preserves
    25% of host memory and the host CPU reserve, while per-worker Vitest
    concurrency divides that aggregate CPU budget. The source checkout never
    contains a mutant.
    Session evidence uses one `TERMINAL_PROCESS_STATES` definition and one
    `process_is_gone` decision for the initial observation, failure rechecks
    after owner, argv, and cwd phases, and the final identity observation. A
    generated phase matrix covers Linux `Z`, `X`, and `x` transitions so an
    exiting process cannot become a false live-process refusal merely because
    it releases `/proc` data between reads.
    The nightly's execution proof pairs source and observation: the registry
    replaces the real `"${command[@]}"` dispatch with `:`, while the focused
    verdict runs the shipped real-mode loop with `PATH` set to a temporary
    directory containing a probe `env`. For shard 0, that child emits one
    tagged stdout record for each of the four batch indices derived from the
    canonical plan.
    The first full clean-tree audit ran all 34 mutations: 28 were attributable
    and six were `wrong-path`. Those six exposed two construction failures
    mislabeled as behavior, a split plan verdict plus a mutation with semantic
    collateral, a nondiscriminating wake-event fixture, and Vitest dropping
    custom messages on unexpected resolve/reject. Exact-call construction
    wrappers, one marked plan vector with a behavior-preserving mutation, a
    split A/B wake witness, and explicit require/attribute failure helpers made
    that audit, including the exact inline-ending identity and typed
    schema-absence and version-row mutations, **37 of 37 attributable**. The
    registry later expanded to 50. Its closing audit found one new
    postcondition test outside the original helper's package still entrusted
    an inverse promise marker to Vitest. One `@durablerun/core/testing`
    definition now owns success-to-error, expected-error-to-success, and
    expected-error-to-replacement-error verdicts. Callers pass a structured
    kind/name descriptor; the helper alone constructs the canonical marker and
    rejects decorated names. One TypeScript-compiler `Program`/`TypeChecker`
    pass rejects every custom-message argument on direct Vitest
    `expect(...).rejects`/`.resolves` chains, owns parenthesized,
    optional-call, generic, and relational syntax, and counts a helper
    descriptor only when its bare callee resolves to the exact unaliased
    canonical testing import; shadowed and same-spelled local helpers own
    nothing. A mutation-specific helper descriptor owns that mutation's exact
    canonical marker, and generated cases carry literal executable helper
    closures rather than detached marker inventories or reconstructed mutation
    names. Construction markers are owned by compiler-recognized
    `@ts-expect-error` directives: exactly one exact marker must occur on
    exactly one directive, on the line whose unused directive produces TS2578.
    Direct runtime markers remain exact string literals. The shared lightweight
    lexer remains only on source-harvest surfaces; it preserves the postfix
    state of TypeScript non-null assertions so following division cannot hide
    executable batch calls as regex contents. Removing the mutation runner's
    repository-local Python parser/import makes its bytecode self-dirty path
    unrepresentable; the executable fixture still rejects any analyzer import
    artifact.
  - **A generated corrupt-pre-state ("poison") fault surface.** The 17
    classified write labels cross 54 atomic witnesses covering all 57
    invariant condition IDs: 918 generated cells, plus two inventory cases.
    Every injectable witness invokes its label; a strict dialect may instead
    return `structurally-rejected`, the stronger proof that the forbidden
    pre-state is unwritable. Each invoked cell freezes structured tuple keys
    for a protected before-population across all six protocol/bookkeeping
    tables and permits insertions only through explicit full ownership tuples.
    Progress requires both a semantic healthy win and a durable six-table
    snapshot delta attributable to each store call; CTE DML counts because it
    changes state, while a SELECT returning rows and a no-op DML statement
    cannot impersonate progress. One closed snapshot descriptor owns each
    table's name, stable ordering, and required identity/ownership columns;
    snapshot construction rejects a row missing any authority column instead
    of admitting an `undefined` key into the oracle. The multiple-live-run
    claim witness is due
    when invoked, so the exact candidate-CAS mutation proves the corrupt
    subject reaches claim; a second exact mutation attacks the same-token
    receipt after a sibling is injected. A post-claim/pre-activate regression
    injects that sibling after a legitimate claim, and a third exact mutation
    proves activation refuses it.
    All three doors compose the canonical `soleLiveRun` fragment and refuse
    every task with multiple live runs. Claim's one `candidateEligibility`
    composition combines live-task, sole-live-run, and wait-unambiguity guards
    inside both pending and sleeping ordered legs before their limits, so a
    corrupt earlier row cannot spend the claim budget and starve healthy work.
    Shared conformance pins the bounded-progress behavior; libSQL query-plan
    coverage records the shipped CAS and pins both index-backed legs and their
    sibling probes. The task-book projection uses a singleton aggregate so a
    guard regression has one portable outcome rather than SQLite silently
    choosing a row that PostgreSQL/MySQL reject.
    Sixteen adversarial oracle meta-tests maintain exact result vectors,
    authority, progress, canonical number/bigint equality, structured finding
    identity, and numeric worsening—including deadline deltas and
    provenance-instant spans. Emit's atomic firing exception is one condition
    ID on the exact structured poisoned-run component, never a display-name
    waiver. The surface found three store bugs
    before review: both suspension APIs left an obsolete event registration
    behind when replacing it with a timer, and cancellation trusted the
    denormalized `waits.task_id` instead of deleting through the runs its own
    CAS had cancelled. The fixes share one suspension cleanup chokepoint and
    make cancelled run IDs the authority.
  - **Portable, atomic invariant evidence.** The invariant library has one
    typed inventory of semantic conditions, 109 at this PR's closeout, evaluates
    explicit dialect-neutral table projections in TypeScript, and rejects a
    short, long, or malformed executor result vector instead of treating a
    missing table as empty. Row and finding identity are structured tuples,
    never delimiter-joined display strings. Exact integers returned as safe
    numbers or bigint compare canonically; strings remain storage corruption,
    including provenance instants and all eight durable counter columns.
    Counter decoding is total: corrupt storage emits its typed finding and
    dependent arithmetic is skipped rather than aborting the invariant pass.
    A shared statement-name grammar and fence-stamp parser are used by both the
    builder and persisted-stamp evaluators. A fixture prepares dialect-specific
    invalid-storage SQL, but the shared runner owns its nonempty execution and
    may credit `structurally-rejected` only after the raw executor raises a
    narrowly classified native error. A fixture cannot opt out by returning a
    disposition. All dialects therefore run the identical witness inventory
    without encoding SQLite's dynamic typing.
  - **Persisted temporal-domain containment.** One frozen core inventory now
    owns all 23 temporal fields across the six scheduler/bookkeeping tables,
    including field identity, epoch-versus-duration kind, exact bounds, and
    migrated nullability. Public condition/witness IDs are derived from the
    nominal `table.column` bounds identity rather than being a second
    independently swappable label. The inventory generates 46 storage/bound
    conditions, the portable snapshot columns, and 69 storage/lower/upper
    poison witnesses.
    At this PR's closeout the matrix was 109 conditions, 139 witnesses, and
    2,363 ambient cells. The central schema/admin conformance surface discovers every native
    integer column and compares the exact field/64-bit-width/nullability vector
    to the union of all eight counter plus 23 temporal descriptors—31 durable
    integer fields, without a naming proxy. LibSQL supplies real
    `PRAGMA table_info` statements while the shared runner owns their execution
    and comparison. Invariant result assembly keys each projection by its
    declared table rather than rebinding the six result slots through another
    positional table list.
    Fourteen derived-deadline sites prove exact headroom before addition, while
    fixed-field fragments reject corrupt persisted instants before ordered
    limits, at post-scan CASes, in all four next-wake sources, and before direct
    comparison or propagation. The shared addition helper renders each delta
    once so anonymous placeholders cannot be duplicated. Terminal-arm controls
    keep quiescing paths legal at the epoch ceiling. Stored JSON
    max-duration uses the same rounded-millisecond semantics as the port;
    `setFakeNowEpochMs` now validates the administrative clock before SQL; and
    an unrepresentable driver expiry leaves both the heartbeat and its cleanup
    unchanged. Cleanup also refuses invalid stored last-beat/expiry inputs
    rather than comparing or deleting them. The first full 23-field generated
    poison run found the invalid-expiry cleanup defect before review; the
    direct case pins the self-catch without replacing its generated detector.
    The timestamp suite is a
    first-class central conformance surface, not a nested call another backend
    can omit. Sixty-four attributable temporal/admin/enrollment mutations
    brought the registry to 191. The final attribution closeout inventories
    207 live mutations; the dispatch mutation has its own exact targeted
    verdict, while the complete final branch-head evidence remains below.
  - **Schema and inline-ending boundaries fail closed.** A stored
    `schema_version` is a canonical nonnegative base-10 safe integer (`0`
    exactly, otherwise no leading zero), and migration success requires it to
    equal the binary's current version exactly; malformed, negative, unsafe,
    and future versions are mismatches. Only the dialect executor can emit
    `SchemaNotInitializedError`, for the canonical singleton version read and
    the native missing-`meta` error; admin catches that type rather than
    rendered text, so neither a stored value nor an unrelated executor failure
    can impersonate a fresh database. Once metadata exists, its read must return
    exactly one result containing exactly one version row; zero, missing, or
    duplicated results are schema mismatches, never version zero. Inline
    `Ending` values have the exact
    launch identity `(runId, claimToken)` at the type boundary, and
    reconciliation makes no write for a different run, a stale token, or
    hostile tokenless input.
    Tokenless EndingFeed reconciliation remains deferred to PR6.4 because its
    heartbeat-cutoff check and expiry need one new atomic, spec-first store
    operation.
  - **Retry and task-throwable boundaries are total.** Retry policies now cross
    one parser at spawn, durable decode, and both public math entry points. The
    parser snapshots hostile fields once, returns frozen millisecond-canonical
    data with a nominal type, and makes zero-delay exponential math total even
    after exponent overflow. The worker snapshots every JavaScript throwable
    into owned canonical failure JSON without invoking object getters or
    coercion. Runtime suspension, lease-loss, and store-outage authority is
    invocation-local: public constructors and forged prototypes carry no
    authority, context calls enroll trusted controls before they cross task
    code, and the worker retains the paired classifier. Module-time captured
    WeakMap and `Symbol.hasInstance` intrinsics prevent task initialization
    from replacing the authority machinery. The core classifier and SDK
    runtime corpus each have per-condition exact mutations; together with the
    retry surface they bring the live registry from 207 to 269. The targeted
    audit caught one wrong-path hostile-classifier verdict rather than
    crediting it; the canonical expected-failure helper now owns that marker.
    Source-side generation of those condition mutations remains PR3.10's
    responsibility.
  - **Task-realm durable boundaries use captured operations and owned data.**
    Retry math, task-value encoding, user input classification, replay maps,
    worker abort/finalization, event-wake discrimination, native-Map registry
    authority, and the production clock resolve their safety-critical
    JavaScript operations when the runtime modules load. Task values are first
    copied into an owned, closed JSON model; composite built-ins whose behavior
    dispatches through mutable peers (`RegExp.test`, `Promise.race`) are replaced
    by leaf-operation helpers. Authentic Map entries, not subclass overrides,
    grant handler authority; non-Map structural resolvers remain explicitly
    trusted host code. Sixty exact mutations raised the registry from 269 to
    329.

    Task option properties are also effects at this boundary: `awaitEvent`
    snapshots `timeoutSeconds` once, validates that lexical value, and persists
    the same value. Suspension wake unions use captured own-property decisions
    independently at the task-control snapshot, `reschedule`, and `suspendRun`;
    an inherited `inSeconds` can never convert an absolute wake. Each store
    consumer feeds one `prepareWake` snapshot to its SQL expression, arguments,
    and headroom guard. Relative and absolute wakes are bind-data modes of one
    `CASE`-based SQL text, statement inventory, and bind arity for each of the
    `reschedule` and `suspend` labels; neither input representation selects a
    second compiled topology. Handler/serialization and completion are sibling
    lexical phases, so an ordinary completion rejection propagates and cannot
    enter user-failure accounting.

    The unresolved-thread closeout then completed the already-counted collision
    and bind-arity findings. Three collision paths have independent exact
    owners. Source question-token reconciliation is only a cheap construction
    alarm—its equal-count cancellation case is explicit—while a private
    `FencedBatch` compiler-error brand makes both bind-validation exits
    ineligible for all three expected-failure helpers. Those ten additions
    bring the live registry to **339**. The final boundary review added exact
    completion-origin, timeout single-read, three wake-discriminant, and
    private-brand-read owners. Those six independently attributable additions
    bring the current live registry from 339 to **345**. A canonical live
    question-delta injected fault also completes the already-counted bind-arity
    source alarm; it adds no mutation and does not change that total.
    The first complete 345-entry run then rejected three real kills as
    wrong-path: a nested-symbol guard had two collateral generic tests, an
    exact no-detail Vitest assertion diagnostic was outside the classifier,
    and the context lease-loss marker sat after an earlier decisive assertion.
    One combined nested-symbol owner, exact first-line diagnostic recognition,
    and first-observable SDK ownership make all three targeted reruns exact;
    the completed immutable 345-entry cycle is a historical checkpoint.

    The durable-boundary ownership tranche then moved the registry from 345 to
    369 at `2619b64`, queue-scoped the remaining spawn-receipt collision at
    370, rehomed two driver-cleanup attacks away from frozen migration history
    without changing the count, and added sixteen current-source owners while
    removing the dead `trustedMax` entry. The then-current total was **385**. Spawn
    now uses the captured core codec for owned retry, cancellation, and header
    values; claim uses the captured parser for admitted retry and headers. The
    split `durableTaskRetryAdmissible` and `durableTaskHeadersAdmissible`
    predicates gate the current candidate, same-token receipt, and activation
    doors. Exact declarations are also enrolled for each true-valued generated
    relation policy and `expireLeaseNow`'s future-integer-expiry and task/run
    queue ownership conditions; frozen migration DDL is not a live mutation
    target.

    At `80cafa2`, the bounded focused ledger passed **80/80 assertions** and the
    confined full verify passed **81 files / 3,583 tests**, all eleven lints,
    format-check, and typecheck. The mutation self-test enrolled all 385 entries
    with the inventories above. No targeted audit of the new entries or full
    385-entry audit was claimed at that checkpoint; current-head fuzz, TLC, and
    final-head review also remained final-merge gates.

    The subsequent exact-attribution marathon grew the registry from **385 to
    419**. Its first residual audit exposed eleven rows collapsing to eight
    site-and-cause findings: one survivor, stale static owner titles, generated
    TypeScript syntax failures, and collateral mutation dispatch. Consolidated
    red `0a24790` raises title and syntax ownership into the build and isolates
    the remaining selected/control observations; green `98c3dee` closes those
    eight causes without changing cardinality. The complete 419-row checkpoint
    at `98c3dee` then reported **417 exact catches and two wrong-path rows**, with
    no survivor or stale row: both driver-cleanup bound mutants referenced an
    unimported `MAX_EPOCH_MS` and failed before their declared owners. Red
    `be917fa` makes syntactically valid unbound runtime names fail the generated
    preflight; green `fafcd13` resolves value bindings before audit setup and
    derives both cleanup bounds from
    `PERSISTED_INTEGER_BOUNDS.drivers`. Mandatory follow-up review then found
    three binding-policy/classification false negatives and an ordering-proof
    gap. Red `e21ffdb` exposes the executable misses; green `fc9171d` makes
    `typecheck_project` the sole routing authority, rejects erased type-only
    aliases, retains runtime class heritage, and proves rejection precedes
    checkpoint/worktree creation. The exact focused rerun is 2/2. The closing
    simplify pass then added two exact poison-settlement mutations, bringing the
    registry at that checkpoint to **421**. The clean `a00fc27` checkpoint had
    already
    caught all 419 then-declared entries; those two additions supersede that
    historical receipt. The first 421-entry run at `5cf87d5` then refused two
    pre-existing relative-only timestamp mutants as wrong-path because the new
    shape control also failed. Green `1d005de` rewrites their relative `CASE`
    arm without changing the compiled wake signature, and both focused audits
    are exact. The subsequent [clean release-head full audit](https://github.com/ejc3/durablerun/issues/17#issuecomment-5587332479)
    caught all 423 entries: 409 exact-only and 14 with retained collateral
    failures, with zero blocking results.

    This is not a same-process JavaScript sandbox. Application handlers share
    the worker realm and are trusted not to mutate unrelated host/driver
    infrastructure or terminate the process; the captured tables own only the
    named durable boundaries. Deployments that execute untrusted application
    code need process or realm isolation as a separate host boundary rather
    than another list of captured methods.

  Pre-temporal closeout evidence: the clean-tree mutation audit was **37/37
  attributable**; classifier maintenance covered 17 cases and seven injected
  faults; the poison oracle carried 16 meta-tests; the focused
  review-regression run passed 56 tests; and `pnpm verify` passed 67 files /
  1,503 tests.
  Final merge evidence is attached to PR #12 and is accepted only when
  `pnpm verify`, the confined fuzz and TLC legs, and the complete mutation
  registry all pass on one clean committed head. Earlier exact totals in this
  section are historical checkpoints, not substitutes for that final cycle.

  The sole structural exception is **emitEvent's `wake-runs`**, the one
  follow-on that cannot be generated, because it selects from `waits` — rows an
  earlier await registered, which the batch never stamped — and uses the event
  fence only as a gate. It keeps the hand-written WHERE and the text checks that
  guard it, documented in place. Closing it needs a second escape shape, not
  more scanning. It is now the ONLY such statement: the cleanup that used to
  select waits by event name is generated from the runs the emit woke. What
  guards it meanwhile is a generated surface
  (`wake-witness-surface.test.ts`) comparing the engine against a row-at-a-time
  statement of what a legitimate registration is, across every corruption of a
  wait row in ones and pairs, both timeout arms, both task-liveness arms, and
  every shape of park — 6,912 cases.
  The residual is recorded as the trigger-based PR3.8 option below.

- **PR3.8 active-wait identity** (TRIGGERED OPTION; SPEC-FIRST IF ACTIVATED).
  The 2026-08-29 reachability audit found no valid public-API sequence that can
  create the stale, exactly matching wait row this change would reject:
  registration and parking are atomic, and timeout, suspension, cancellation,
  and terminal transitions reap their waits. The known counterexamples require
  direct SQL/corruption, a partial restore, or a mixed-version writer. Events
  remain public, and the generated wake-witness surface remains their defense.
  Activate this work only when the product supports an in-place v5 upgrade or
  mixed-version writers, accepts external writers or partial restores, or gains
  a public-API counterexample. Until then this plan does not schedule it.

  Everything above makes a wait row hard to misuse; none of it lets one PROVE
  it is current. Emit infers that
  from five fields agreeing — run, queue, event, step, deadline — which is
  inference, and three rounds of review each found a row that satisfied
  whatever subset existed at the time. The structural answer, proposed by codex
  in round 6: an immutable `wait_id` per registration plus `runs.active_wait_id`,
  written by `awaitEvent`, cleared by emit, by timeout, by cancellation and by
  every terminal transition, and deliberately NOT restored by a preserve-
  deferral — so emit requires `waits.wait_id = runs.active_wait_id` and a stale
  row cannot enlist anyone regardless of what its other columns say. The wake
  predicate then collapses to an identity comparison plus liveness, and
  `wake-runs` can finally be generated like every other follow-on.
  Not done in PR3.6 on purpose, and the reasons are the ones this plan exists
  to record: it is a migration plus a new field in six transitions; it is a
  protocol change, so the spec-first rule says it is modelled in TLA and
  TLC-verified before its SQL is written; and it would otherwise land unreviewed
  at the end of a branch that has already produced repeated fix-induced defects.
  Until it lands, the generated wake surface is what holds the line, and its
  limit is written down: it can only find a wrong DECISION about rows it
  constructs, never a wrong payload, and never a row shape nobody thought of.

- **PR3.9 compile the SQL instead of scanning it** (every part is delivered,
  PR3.9a to PR3.9g, and the options below are what the entry still holds).
  Thirteen operations across two dialects, plus about 170 registered mutations
  whose finds quote store SQL, did not fit one reviewable PR. It was planned as
  five PRs and landed as seven lettered parts, some of them in halves or parts.
  Since PR3.9e part 3b a batch holds tree statements only, and `FencedBatch`
  has no text path. PR3.9e part 3c made a batch read each statement's tree
  once, asked the two text lints' rules of the tree, and enrolled the corpus
  from a descriptor. PR3.9f built a store's reads and `heartbeat` as trees, and
  PR3.9g closed three residuals of the tree rules, so nothing of the plan
  remains.
  - PR3.9a: the tree layer in core. Engine tokens are value nodes carrying
    sentinel objects, and `FencedBatch` checks a tree statement by node identity
    and position inside a closed statement grammar. Statements are defined once
    in core for every dialect with `defineStatement`, and a store supplies only
    its compiler, which keeps the executor's `?` binds, and its SQL fragments. A
    generated corpus starts, a conformance case checks the builder's column
    descriptor against every dialect's catalog, and `complete`'s compare-and-set
    moves to a tree.
  - PR3.9b: claim, activation, and `deferLaunch`, with the one admission
    fragment below. A dialect's predicates reach a shared statement as SQL
    fragments with their binds, which core turns into nodes. The claim's
    candidate subquery stays store-owned, because the dialects select
    candidates differently. A fragment's role is declared where it is placed
    and checked against its position in the tree.
  - PR3.9c: suspend, reschedule, await-event, and emit-event. The statement
    grammar gains INSERT and ON CONFLICT for compare-and-sets, with an insert
    stamp rule and a conflict rule that keeps a preserved instant. Suspend and
    reschedule share one statement and one set of park assignments with the
    launch deferral. Wake arithmetic, the event timeout, and their headroom
    guards stay store-owned fragments, as the lease deadline did in PR3.9b.
    The stores' text copy of the parked claim columns and the wake guard's AND
    form are deleted. Its review round is
    `postmortems/pr3.9c-insert-rules-review.md`.
  - PR3.9d, in two halves. The first moves the compare-and-sets of fail,
    retry-task, set-checkpoint, and the cancel transition that cancel-task and
    the deadline sweep share. `failure_reason` joins `STORE_TABLE_COLUMNS`,
    and the outcome lint allows core's `statements/` directory and
    `store-tables.ts` to name the outcome columns. The failed state and the
    well-formed failure that retry-task requires stay store text, because
    registered mutations own them. The second half moves spawn and the two
    lease sweeps, lost-launch and claim-timeout. The grammar's conflict entry
    gains a partial-index predicate for spawn's idempotency target. The swept
    claim's identity becomes nodes, shared by the three sweep statements. The
    identity check spawn requires, the generation order, the owner checks, and
    the deadlines with their guards stay store fragments, because registered
    mutations own that text. `sweep-rejects-noninteger-attempt` no longer adds
    a cast to the SET list, which is nodes in core, and still bypasses all
    three attempt proofs. After this half every compare-and-set is a tree, and
    what remains text is follow-ons, derived statements, tails, and reads. The first half's
    review round is `postmortems/pr3.9d-first-half-review.md`. The second half's is
    `postmortems/pr3.9d-second-half-review.md`.
  - PR3.9e, in five parts. Part 1: the generated follow-ons, `derived()` and
    `seal()`, build trees from the relation contract and take the tree path.
    The stores change in one place, activation's first-start value, which
    reads its own column and so is built from nodes. A fragment may carry a
    fence token as a node. The grammar gains DISTINCT, and gating reads
    through one derived table and never through an aggregate with no GROUP BY.
    Part 2, done: the hand-written follow-ons and tails are trees, so no
    `FencedBatch` statement in a store is text. A follow-on may be an
    INSERT … SELECT, gated through its SELECT, stamped, and taking its instant
    from the fenced row. A subquery gate counts only when it is tied to the
    outer row. `openTailTree` takes an open read with its reason. Every run
    insert is built from one record, both checkpoint placements write through
    one statement, the emit's wake reads the recorded event through nodes, and
    both reads of a claimed run select one list. `checkpoints` joins
    `STORE_TABLE_COLUMNS`. Spawn's receipt became one read of `tasks` with an
    OR predicate, because the grammar has no UNION. Part 2's review
    round is `postmortems/pr3.9e-part2-review.md`. Part 1's review round,
    `postmortems/pr3.9e-part1-review.md`, is the third running whose findings
    trace to one cause: the corpus proves statements, and nothing compares
    what the tree rules refuse with what the text rules refused.
    Part 3a, done: the tree rules have registered mutations, two hundred and
    fourteen of them, in their own PR before the text path is deleted. Each
    removes one condition in `fenced-batch.ts` or in `sql-tree.ts`, and each is
    caught by one test, in `fenced-batch-tree-verdicts.test.ts` for the rules a
    batch applies and in `sql-tree-verdicts.test.ts` for the rules that read a
    tree or a fragment's text. They cover stamping and which token a
    provenance value is, the gate and where a fence may stand, a subquery that
    returns a row whatever it matched, the tie of a subquery gate to the fenced
    source, the follow-on insert, the inserting compare-and-set, counting
    assignments, the clock, the open tail, the statement grammar and the shape
    of an INSERT, the text of a fragment, where a fragment stands, the binds
    of a statement, and the batch's own naming and lock rules. A spelling list
    is a rule for each entry, so every clock function, clock keyword, and
    counting operator has its own mutation. The registry gained 214 entries
    and no entry of main changed. The first eighty went to review, and the
    review's line map of every find showed whole ranges no mutation touched:
    `postmortems/pr3.9e-part3a-review.md`. Giving each clock spelling its own
    mutation showed clocks the rule accepted, so the grammar now lists the
    functions a statement may call, which makes a clock called as a node
    unwritable whatever it is named, and the scan of fragment text names a
    date function with no argument and the literal `'now'`. That scan stays a
    spelling list. PR3.9g put PostgreSQL's `age` on it, and gave the list one
    definition that `scripts/clock-lint.py` reads. A clock spelled under a
    name nobody has listed still passes both scans: a list is a list.
    What has no mutation is derived, not listed here. The registry self-test,
    `pnpm lint:mutation-verdicts`, reads every condition-bearing line of
    `sql-tree.ts` and of the tree path in `fenced-batch.ts`, and fails when a
    line holds more conditions than registered mutations touch it, unless
    `TREE_CONDITIONS_WITHOUT_A_MUTATION` in `scripts/mutation-probe.py` lists
    the line with what a run showed: deleting it fails ordinary tests, or no
    shape can tell it from the code. Since PR3.9g a line of a spelling list
    that holds two or more spellings is held by entry and not by that count:
    each spelling needs a mutation whose replacement drops it and no other.
    Part 3b deleted one entry by name,
    `compiled.readsClock`. The comparison that stood beside it,
    `compiled.sql.includes(this.now)`, refuses every shape `readsClock` refused,
    because the clock token compiles to the batch clock's text, and also that
    text written into a fragment. `tree-clock-text-in-followon` holds the
    comparison with both shapes.
    Part 3b, done: `FencedBatch` has no text path. `cas`, `casMany`,
    `followOn`, `tail`, `openTail`, and `fenceSetAt` are deleted with the text
    compiler and every scanner that read a statement's text. The text path's
    copy of the string-literal and parenthesis scanner went with them, so the
    tree module's is the only one, and `derived()` reads a set value's
    literals through it. The `tree` option is required, so a batch built
    without the dialect that compiles its trees fails typecheck. It stays an
    option because it is the dialect's compiler and not a flag. The alpha
    release exported `FENCE_SET`, `FENCE_COLS`, `FENCE_VALS`, and `fenceSetAt`,
    so the published-surface check now takes a withdrawal with a reason, and
    refuses one of a name that is still exported.
    Fourteen registered mutations are retired, each with a successor. Twelve
    owned text that is gone: `followon-provenance-check`,
    `positive-fence-required`, `positive-fence-is-not`, `top-level-or-reach`,
    `clock-ban-in-followon`, `clock-ban-raw-dialect-in-followon`,
    `raw-fence-token-check`, `event-upsert-requires-preserved-instant`, and the
    four `testing-helper-bind-*` entries that mutated the text compiler's bind
    count and undefined-argument errors. Their successors are the tree
    mutations part 3a registered for the same conditions.
    `tree-needs-a-dialect` is retired because the question it removed is gone,
    and its successor is the type. `tree-clock-ban-token-in-followon` is
    retired because, with `readsClock` deleted, it removed the same condition
    as `tree-clock-text-in-followon`, whose test now holds both shapes. The
    tests that began from a text statement build trees. The twenty-seven that
    only exercised the text scanners are deleted, and the PR accounts for each
    by name. The failure successors' deadline is built from nodes in the
    shared statement, and a follow-on insert's SELECT list holds no fragment,
    as the option below records. The registry holds 665 mutations. Its review
    round is `postmortems/pr3.9e-part3b-review.md`.
  - PR3.9e part 3c, DONE. A batch reads a statement's object graph once for
    all of its checks (`packages/core/src/tree-walk.ts`). A statement is held
    to one definition of eligibility, which is `fragment-lint`'s rules asked of
    the tree, where a condition built from nodes is visible: a list that IN or
    NOT IN compares with a state column is one of the defined sets, read from
    nodes or from a fragment's text with its binds, and the only tests of
    `cancel_at_ms` a statement may build from nodes are IS NULL and IS NOT
    NULL. The state-list half is a check of spellings, and its verdict tests
    run the spellings it does not read. `clock-lint`'s rule already had its
    tree-level form: the grammar lists no clock function and a fragment's text
    is read for a clock spelling. The corpus is enrolled from
    `corpus/labels.json`, from what a `FencedBatch` compiled, and from every
    `FencedBatch` a store's sources construct. The base gate's bridge is one
    table of pinned file pairs and one live registry arm. Completion's task
    mirror is a tree statement in core and `tasks.completed_payload` is in the
    column table. The registry holds 770 mutations. The two text lints are NOT
    deleted, and the entry below that owned that says why. Its review round is
    `postmortems/pr3.9e-part3c-review.md`.
  - PR3.9f part 1, delivered: a store's reads are trees. The eight reads
    (`claimed-task-name`, `refusal-state`, `run-task`, `task-done-state`,
    `sweep:scan`, `get-checkpoints`, `task-result`, `next-wake`) are shared
    statements in `packages/core/src/statements/reads.ts`, sent as batches of
    reads through `FencedBatch.readTree`, which refuses a second read of the
    clock that gives no reason. Of the four additions this entry once listed,
    the reads needed one in the grammar: UNION ALL, for a batch of reads
    alone. LIMIT with a bind was already listed, and MySQL's index hint stays
    inside a store fragment, as the claim's does, so the grammar lists no
    hint. MySQL builds its own `next-wake` statement. The corpus gained nine
    statements on each dialect and no enrolled statement changed. The read
    labels left `batch-lint`'s tables, and the stores no longer export
    `NEXT_WAKE_SQL` and the two sweep scans: the query-plan suites record the
    statements a real operation sends. Its one review round is
    `postmortems/pr3.9f-part1-review.md`. It found that every read was built,
    checked and compiled again on each call, about 120 microseconds for
    `next-wake` where its text had cost 1, on every driver tick. A store now
    prepares each read once (`prepareRead`, `readPrepared`) and a call costs 2
    to 4 microseconds. It also found two reads binding a state their text had
    written inline: they write it inline again (`literalValue`), and a batch of
    reads refuses a state or status column compared with a bound value. Two
    shapes still passed that rule. PR3.9g closed one, a list under IN that
    holds a bound value, and with it every other place a bound value can stand
    in a test built from nodes, on either side of it. The other still passes: a
    comparison written whole inside a store fragment, which a tree carries as
    text. Only the option "Fragments that carry the module they came from", in
    the options backlog of the milestone that ended on 2026-09-19, would let a
    tree read it, and that option is not planned. Two shapes built from nodes
    pass as well, and DESIGN.md names them: a simple CASE on the state with a
    bound WHEN, and a subquery that selects the state compared with a bound
    value. One narrow re-review of that fold found that the fix
    had taken each bind's type from the first call a prepared read saw,
    unchecked, in a record every store shares: a malformed first call was
    sent as it was, and every later call of that read was refused. A prepared
    read now declares its bind types and every call is checked against them.
    The registry holds 861 mutations.
  - PR3.9f part 2, delivered. The maintainer chose to keep the two lints.
    `heartbeat` is a fenced batch of two trees on every dialect (`heartbeatCas`
    and `heartbeatRemainingRead` in `packages/core/src/statements/lease.ts`),
    the shape MySQL already sent: the compare-and-set extends the lease and
    stamps the run, and a gated read subtracts the two instants it stored. On
    PostgreSQL a held heartbeat is one more round trip, four queries where it
    was three, and one id is drawn for the stamp on libSQL and PostgreSQL. A
    refused beat is unchanged, and `round-trips.test.ts` pins both counts.
    What a store still sends as text is one list,
    `scripts/text-statements.json`, with the reason each statement cannot be a
    tree. `batch-lint` classifies a store's raw batches from it, and
    `packages/conformance/test/text-statements.test.ts` holds each store to
    the list in both directions, from its source and from what it sends on a
    real backend. The two lints read every store file whole, as they did. The
    pull request first narrowed them to a tree-building file's raw batch
    calls, and its one review showed what that lost: text written in a
    constant and sent by a raw batch, and a deadline comparison typed into a
    fragment, which no tree rule reads. The narrowing was removed, and the
    lints' self-test now plants such text in every real store source file, because
    the narrowing had passed every small fixture. The round is
    `postmortems/pr3.9f-part2-review.md`. The tree's clock spellings
    also list `fake_now_ms`, so a fragment that reads the fake clock's row is
    refused where the statement is built as well as by the lint. The registry
    holds 873 mutations. The two options that were not built are in the
    options backlog of the milestone that ended on 2026-09-19.
  - PR3.9g, delivered: three residuals of the tree rules. The clock spellings
    list PostgreSQL's `age`, which measures from the current date when it is
    given one argument. Every call is refused, the form with two arguments too,
    which reads no clock: no store statement calls `age`, telling one argument
    from two would mean reading SQL, and a refusal that found a clock spelled
    says that a span between two stored instants is a subtraction. A follow-on
    refused for holding the batch clock's token spelled nothing and is told
    nothing of it. The spellings have one definition, `CLOCK_FUNCTIONS` and
    `CLOCK_SPELLING` in `packages/core/src/sql-tree.ts`.
    `scripts/clock-lint.py` kept a second list by hand. It now reads that one
    from the tree it audits, leaves out the one arm a store's admin statements
    would trip, and refuses to run on a tree whose list it cannot read in full,
    an arm that interpolates anything but the list of functions included.
    Before the change the pattern read from the tree's list was compared with
    the hand-kept one and was the same string. The lint is exactly as strong as
    the tree's list, which its self-test keeps as a case: a tree whose list
    lacks `sysdate` accepts `SYSDATE()`. A batch of reads also refuses a state
    or status column compared with a bound value from either side of the test,
    wherever the value stands below its operand: in a list under IN or NOT IN,
    in parentheses, under a cast, a call, a CASE or a value fragment that
    carries a bind, or among the selections of a subquery. All of those passed
    the rule that read only a bare bound value on the right. One predicate
    walks an operand as `namesColumn` walks the other. A subquery is its own
    statement, so a bind in its WHERE is not read. A list of inline literals is
    admitted, because that is the form a partial index matches. What the rule
    refuses beyond its property, and what still passes it, is in DESIGN.md. No
    statement a store sends changed: the generated corpus is the same on three
    dialects. The registry self-test holds each spelling of a one-line list to
    a mutation of its own. Counting the mutations on the line would not: eight
    clock keywords stand on a line that nine mutations touch, the eight and the
    one that blanks the arm, so one keyword could lose its mutation with the
    count met. No mutation was added for it, because every such spelling
    already had one. Its kept false negative is a spelling written inside a
    character class, which reads as one entry. This pull request registers nine
    mutations: one for `age`, one for the sentence about a subtraction, and
    seven for the read rule, where each operand of the predicate, both readings
    of a subquery and the second side of the test are each dropped by one. The
    first side of the test has none of its own: without it seven cases fail.
    Two of main's entries are aimed at lines that were rewritten, each mutant
    the one it was. Its one review round is `postmortems/pr3.9g-review.md`:
    five findings, none in what a store sends. One mechanism was measured and
    not built. The coverage check counts a mutation for every line its find
    spans, and the property is the lines it changes: one find of this pull
    request ran onto a line it left unchanged and met that line's count.
    Counting by change is an option, not scheduled, because it is not
    contained: read by import, six lines of main's `sql-tree.ts` pass by span
    and would be short by change, each needing a mutation or a measured reason.
    They are the test of `operatorName(node.operator) === 'in'`, `if
    (BinaryOperationNode.is(conjunct)) {`, `} else if
    (UnaryOperationNode.is(inner)) {`, `const defined = STATE_SETS.some(`, `if
    (!BinaryOperationNode.is(node)) return null`, and the closing
    `].join('|'),` of the clock spellings. The registry holds 1007 mutations:
    main's 998 and the 9 this pull request adds.
  - Delivered in PR3.9e part 3c, with the rebuild left as an option: the
    checks read a statement's object graph once. A profile of a store call put
    about two fifths of its time in reading node fields generically, once for
    every check. One walk now records each node's children and where its
    subtree ends, and every later pass reads those lists. Measured on libSQL's
    compiler with a stub executor, the lower minimum of two alternating rounds,
    before and after in microseconds for each call, on a loaded machine under
    the confinement limits, so the ratio is the result and the absolute
    numbers are not comparable with the figures below: reschedule 354 to 304,
    suspend 560 to 488, await-event 814 to 695, emit-event 908 to 727, set-checkpoint
    274 to 226, cancel 307 to 257, complete 319 to 239, and a retrying fail 848 to 699.
    The after figures include the new eligibility rule. What remains is that a
    tree statement is still rebuilt and re-checked on every call, and the
    grammar check's own work for each node: an option, not scheduled, until a
    measurement on a real deployment shows store CPU matters beside a round
    trip. The record this entry replaced: a tree statement is rebuilt and
    re-checked on every
    call, and the checks walk the tree once each. PR3.9c's review measured the
    four moved methods on libSQL with a stub executor: reschedule 78.5 µs to
    about 167 µs, suspend 121 µs to about 201 µs, await-event 141 µs to about
    270 µs, and emit-event 276 µs to about 334 µs. A local `file:` round trip
    is about 100 µs and a remote one is milliseconds. PR3.9d's review measured
    about 68 to 153 µs more store CPU for each set-checkpoint and 68 to 136 µs
    for each cancel, by the same cause. Collect node kinds, raw nodes, and
    function nodes in one pass, and measure before and after the same way.
  - Delivered in PR3.9e part 3c by the one walk above: a generated follow-on
    cost about 159 µs to
    build, check, and compile, where the text generator cost about 44 µs,
    measured on libSQL's compiler with a stub executor. Building the tree is
    about 28 µs and compiling it about 19 µs, so most of the rest is the tree
    checks, which walk the tree once each. A batch holds up to five generated
    statements. The one-pass item above owned this.
  - Delivered in PR3.9e part 3c by the one walk above: a hand-written
    follow-on cost more as a tree by
    the same cause. The revival's run insert takes about 247 µs to build, check,
    and compile where its text took about 59 µs, and the `revived` tail about
    32 µs where its text took about 1 µs, measured on libSQL's compiler with a
    stub executor, beside a batch that costs about 66 µs with its
    compare-and-set alone. The one-pass item above owned this too.
  - Resolved by PR4.3: the shared await-event, emit-event, and
    checkpoint-write statements are built with the builder's conflict clause
    and `IS DISTINCT FROM`, and MySQL 8 has neither spelling. `store-mysql`'s
    compiler spells the same trees as `ON DUPLICATE KEY UPDATE` and `<=>`, and
    the conformance suite proves the behaviour against a real server. What
    this entry expected, measured on MySQL 8.4: assignments do run left to
    right, so a column the condition reads is assigned last, and the same
    holds for a plain `UPDATE`, which this entry had not foreseen. A SELECT
    with a WHERE and no FROM parses, so `FROM DUAL` is not needed. The clause
    does fire on any unique key. Three of the four upserted tables have none
    besides the conflict target, and `tasks` has its primary key, which
    spawn's identity guard already refuses before the insert. The checkpoint
    tiebreak rides in each assignment as `IF(condition, value, column)`, with
    the incoming row named `excluded` through a derived table, and the
    checkpoint conformance cases pass.
  - Delivered in PR3.9e part 3c as far as a tree reaches, and settled by
    PR3.9f part 2 for the rest. The rules have their tree-level form:
    `eligibilityDefinitionProblem` holds a list compared with a state column
    to the defined sets and allows only IS NULL tests of `cancel_at_ms` built
    from nodes, and the clock rule was already asked of the tree. The two
    lints are not deleted, because
    their subjects are not gone: a store still sends
    `expire-lease-now`, `driver-heartbeat` and its admin's statements as text
    that no tree holds, and a raw clock call or a second eligibility
    comparison written there is visible to those scans alone. When part 3c
    merged, `heartbeat` on libSQL and PostgreSQL was such text too, and this
    bullet foresaw that PR3.9f would build all of that text as trees and then
    delete the lints. PR3.9f part 2 did otherwise. It built `heartbeat` as
    trees on every dialect, the maintainer chose to keep the two lints, and the
    eight statements that stay text are one checked list,
    `scripts/text-statements.json`, which
    `packages/conformance/test/text-statements.test.ts` holds every store to.
    The record this entry replaced:
    `fragment-lint` and `clock-lint` scan store SQL text, and
    a condition built from nodes in `packages/core/src/statements/` is outside
    what a text lint can see. PR #41's review asked for the wider scope. Run
    with core's statements in scope: a second definition of the live states
    built from nodes passes `fragment-lint`, and the same list as SQL text in
    that file is refused. So the wider scope would check nothing. The rules
    that still matter, one definition of the live states among them, get a
    tree-level form, and then the two text lints are deleted.
  - Delivered in PR3.9e part 3c: the corpus is enrolled from
    `packages/conformance/corpus/labels.json`, the label and variant
    descriptor this entry requires below, and from what ran. Core answers
    whether a `FencedBatch` compiled a statement, by identity, so the recorder
    sees every tree-built batch whatever its label, and one the descriptor does
    not name fails. That sees only what the scenario drives, and MySQL's
    `heartbeat` was a fenced batch it never drove, so a test also reads every
    `FencedBatch` a store's sources construct and holds each store's labels to
    the labels the descriptor enrols for its dialect. The enrolment's refusals
    are tested as failing controls.
  - Delivered in PR3.9e part 3c: none of the base hashes the base gate's
    bridges were pinned to named a file main still had, so the five checker
    bridges and the seventeen registry arms are deleted. A checker bridge is
    now a row in one table of pinned file pairs, a path with the base file's
    hash and the head file's hash, and the registry step keeps the one live arm
    and the helpers that arm calls. A helper that re-aims or retires a base
    entry comes back, from the file's history, with the arm that needs it. The
    table has no live row: the last one a pull request needed carried the batch
    lint that child tasks changed, which main has. So the step runs the table's
    three answers as controls on every pull request.
  - Option, not scheduled, from
    `postmortems/pr3.9a-statement-trees-review.md`: PR3.9e part 2 made the
    gating rule check that a gated subquery is tied to the outer row, which
    refuses that postmortem's exhibit. Its review then tied the gate to the
    fenced source itself: one source, no join, and a plain column of it as the
    IN key. What the rules still do not check is recorded beside run exhibits
    in `fenced-batch-tree.test.ts`. A tie on a column that is not a key passes,
    because the emit's wake is tied by queue on purpose, and the rows are then
    bounded by store text. A follow-on insert may read a value from a joined
    row that only store text ties to the fenced one. Both have one cause: a
    store fragment is opaque to the tree. Closing them means building those
    predicates from nodes, which the registered mutations that own their text
    do not allow today. The third residual of that round, an aggregate spelled
    inside a value fragment, is closed. Part 2's review built a reader of a
    value fragment's text for a call and took it back, because two registered
    mutations wrote SQLite's scalar `MIN(<deadline>, <cap>)` into the
    successor's deadline, and the reader refused the mutant before its own
    verdict could catch it. PR3.9e part 3b built that deadline from nodes in
    the shared statement, re-aimed those two mutations there, where they cap
    it with a CASE, and then refused every fragment in a follow-on insert's
    SELECT list, because a reader of text passed a schema-qualified call.
  - Delivered in PR3.9e part 3c: completion's task mirror is
    `completeTaskMirror`, one tree statement in core, and
    `tasks.completed_payload` is in `STORE_TABLE_COLUMNS`. `checkpoints.status`
    stays out: every checkpoint write leaves it to its default.
  - Option, not scheduled: load compiled statements from the generated corpus at
    run time, so Kysely becomes a build-time dependency. Importing Kysely
    unbundled measured about 65 ms per cold start, beside about 72 ms for
    `@libsql/client`, and about 9 ms once bundled. Every engine process loads a
    store, so moving the tree code to a core subpath would not avoid the import.
  Every recurring defect in this engine's history is the same shape: a checker
  that matches one way of WRITING a condition and misses an equivalent one.
  `NOT EXISTS (` was recognised and `NOT (EXISTS (` was not; `x = x + 1` was and
  `x = 1 + x` was not; `UNIXEPOCH()` was and `now()` was not; and finding 39 was
  a string-concatenation precedence bug inside the generator built to end the
  class. Text is the wrong representation to be checking, and no amount of
  better regexes fixes that.
  The alternative is to BUILD the SQL as a tree and check the tree. Kysely
  (0.29) is the closest thing TypeScript has to jOOQ for this purpose: an
  immutable `OperationNode` AST, `.compile()` to `{sql, parameters}` without any
  connection, and dialect compilers for exactly our three targets. Used as a
  COMPILER ONLY -- never as a client -- FencedBatch keeps its batch semantics
  and swaps string templates for composed nodes.
  The PR must prove in checked-in tests that the three checks rewritten against
  the node tree decide all six shapes correctly, including the two spellings
  that beat the regexes and the OR bug that shipped this week. Those tests must
  also pin two failure modes before implementation:
  - The first version of the AST check was WRONG in the same way the regex was:
    it asked whether a conjunct CONTAINED a fence rather than whether it WAS
    one, and passed the OR case exactly like its predecessor. An AST does not
    make the question easy, it makes the question ANSWERABLE -- position is
    expressible in a tree and is not expressible in a substring match.
  - Raw SQL fragments reintroduce untyped text, and we need several
    for `IS` null-safe comparisons and partial-index upserts. But "is there a
    raw fragment in a boolean position" is itself a structural question, so the
    escape hatch stays countable instead of invisible.
  Against the standing rule that the contract must not live only in TypeScript
  types: this makes it MORE language-neutral, not less. `.compile()` yields the
  exact per-dialect SQL, so the contract artifact becomes a generated corpus of
  every labelled statement in every dialect, derived rather than hand-kept.
  That corpus must enumerate every declared legal branch of each label and
  reject two compiled signatures—ordered statement SQL plus bind arity—for one
  undeclared label variant. The current libSQL regression covers only relative
  and absolute wakes for `reschedule` and `suspend`; it cannot enroll a future
  input branch, label, statement, or dialect. PR3.9 must generate that enrollment
  from the same language-neutral label/variant descriptor and either give a
  genuinely different transition its own label or declare its branch topology
  explicitly, so a hand-maintained example is never the completeness claim.
  Its own PR: it rewrites the SQL of thirteen operations, and the provenance
  branches have repeatedly produced fix-induced defects.
  - Delivered in PR3.9b, from `postmortems/pr3.2a-lifecycle-review.md`: one
    admission fragment for the claim receipt, used by both activation and
    `deferLaunch`, so a guard added to one reaches the other. Six registered
    mutations that owned find texts inside activation's SQL now own the
    fragment's.

- **PR3.10 condition-mutation ratchet**. PR3.7's condition inventory
  IDs, makes every currently declared boolean/null/type arm witnessable; it
  does not prove the declaration itself complete. The closeout already removes
  the assertion-side proxy for checkpoint conflicts: all nine relations crossed
  with two operations carry literal executable helper closures, and a
  compiler-resolved mutation-specific helper descriptor must own its exact
  marker. PR3.10 owns the remaining source-side property: generate one red
  mutation per claimed semantic branch and enum literal across every condition ID, and
  require each mutation to resolve to that condition's attributable verdict. A
  condition ID, detached marker inventory, or one mutation per mechanism is
  still a proxy. The subsequent durable-boundary ownership tranche raised the
  live registry to **419** and declared exact owners for the then-enumerated
  classifier, codec, replay, worker, clock, collision,
  compiler-bind, completion-origin, task-option, wake-discriminant, payload,
  relation-policy, advisory-expiry, generated-syntax, static-title, and
  intrinsic-dispatch arms. Two closing settlement owners brought that registry
  to **421**; PostgreSQL JSON-input validity is the 422nd owner and the nested
  retry-factor cast guard is the current 423rd. A final-head 423/423 exact
  audit is required to prove those current declarations; even that receipt
  cannot prove that a future semantic arm is enrolled. PR3.10 must derive both
  the cases and their mutation/verdict ownership from the same layer descriptor.
  The final attribution closeout showed that prose-only evidence still permits
  repair findings to be bundled into a green commit, so this entry also asked
  the gate to verify that each postmortem's cited red and green hashes are
  distinct, ordered commits and that the red commit leaves the named probe
  failing. PR3.10a built both, the first as far as roles can be read from
  prose: a commit under both labels is refused when it comes first after both
  or after neither, and is otherwise what the label it comes first after
  says. What stays open here: the required attestation
  runs no probe and a red test may name none, so a red commit that holds its
  own fix is seen only by an attester who asks for `--prove-reds`.
  - Deferred from `postmortems/pr3.3b-hoists-review.md`: a poison case for the
    batch that records an unrecorded ending (`record-task-done`), over rows
    where a run's claim outlives its task or names a task of another queue, so
    that a dialect's `liveTask` and `taskOwnsRun` facts are held by something.
    On consistent rows the batch's own claim predicate implies both, so no
    conformance case tells a wrong fact from a right one, and only the libSQL
    store's child-await error test holds the stored payload's type.
  - Deferred from PR3.10a: `--check-postmortem` checks a postmortem's tables
    and the commits it cites, and the whole attestation also checks its
    sections, its placeholder lines and its unfilled markers, inline. One
    function for both entry points would make the offline answer the
    attestation's. It tightens the offline mode and rebuilds two older
    fixtures, so PR3.10a did not take it.
  - Deferred from PR3.10a: two known ways a commit cited as a red test skips
    the order check, both from reading roles out of prose. The word before the
    buggy commit, today "against", reaches the next id in its clause however
    many words stand between, so in "against the reviewed head and commit
    `U`" the commit U gets no role. A bound on the distance was tried and
    withdrawn: over the 55 postmortems that merges added, the word reaches an
    id 45 times with up to four words between ("against its buggy PR
    parent"), and the example has five. And the role an in-line label gives
    lasts to the end of its bullet, so "commit R1 (fix: F1), commit R2 (fix:
    F2)" reads R2 as a fix. Both commits are still held to the branch, and a
    label before every pair is read rightly today.
  - An option, not built: a declared Evidence format in place of reading
    prose. A label line would list only its own commits, and what a red test
    ran against, or what a fix turns green, would go on a line of its own, so
    that no role is read out of a sentence. It would close both ways above
    and the honest phrasings that are still refused. Trigger: a third class
    of misread.
  - Built as PR3.10b below: a test that holds the counts DESIGN.md states for
    a property the code pins. What stays open is a count outside DESIGN.md, in
    BUILD.md or in a pull request's body. Trigger: a review finds a count of
    BUILD.md that a constant the code pins contradicts.

- **PR3.10a the attestation reads the commits a postmortem cites**: DONE. A
  postmortem cites its red tests and its fixes by commit id, and an id does
  not survive a rebase. `postmortems/pr3.3-child-tasks-spec-review.md` merged
  citing eleven commits that were never on its branch, each with a twin there
  under the same subject, and nothing read them. `scripts/review-attest.sh`,
  in `--check-postmortem <path> [<head> [<base>]]` and in the whole
  attestation, now
  refuses an ADDED postmortem when a backticked commit id anywhere in it names
  a commit the head does not descend from, reports every such id in one run,
  and names the twin to cite when the branch holds exactly one commit with the
  same subject and the same patch. An id that names no commit of the
  repository is left alone outside the labels, because a digest is written
  the same way, and is printed as not judged, because the copy of a commit
  from before a rebase reads the same in a clone that never held it. A commit
  that is rightly elsewhere is written without backticks. Under the labels of
  the template's two evidence lines that carry a `<hash>` slot an id must
  also resolve, be the pull request's own and not a commit its base already
  holds, not come first under both labels or under neither, and, if a red
  test, have some
  cited fix that descends from it. The range is there because the usual way
  to write a postmortem is to copy the last one, whose red and fix are real,
  distinct, ordered ancestors of the head. "Its fix" is any fix cited,
  because a postmortem of several findings cites several of each, a fix line
  also names the commit a defect came in with, and a later round's red
  follows the first round's fixes. A label is the first word of one of those
  two lines, whole or cut short to three letters or more, which the script
  reads from the template and never spells: at the start of a bullet, or
  inside one at the start of a clause, before a colon or straight before an
  id. A hyphen or a digit after the word makes it part of a longer word, so
  the template's own heading "Fix-induced defects" is no fixes line, and
  straight before an id the word is a label only with the template's capital,
  so the verb in "commit F fixes R" is none.
  An id takes the role of the nearest label before it, so a red test and
  its fix may share a line, as `postmortems/pr3.2a-lifecycle-review.md`
  writes four of its five rounds, and a line may name a commit of the other
  kind: a commit under both labels counts where it comes first after its
  label. First after both it is refused, because a red test and its fix are
  two commits, and first after neither, as in the second pair of a line that
  names two, because nothing says which it is: a label before every pair
  reads every pair.
  An id that follows the word before the template's `<buggy commit>`
  slot, today "against", in the same clause, is the code a red ran against
  and is neither, which matters because a fix is often the code a later red
  ran against. Replayed at their own heads and bases, the postmortems added
  by PR #55, #56, #57, #59 and #60 pass, PR #58 added none, and PR #63's
  passes with no red, because its round had none: a red line may cite no
  commit, the line that sums up then reads 0 red and says that no order was
  checked, and a fixes line always cites one. Of all 55 that merges added, 32
  pass and 23 are refused with 65 lines: 36 name a label the document does
  not have (21 documents, which predate the template's labels), 17 are one
  document that calls its fixes green, 11 are the stale ids, and one names,
  on its red line and in backticks, the commit of main it was rebased onto.
  Postmortems already on main are not judged again.
  `--prove-reds` is the other half and is opt-in, because it needs the
  attester's toolchain and servers. A red test names a probe on its line, a
  test file and then a test name, and the script runs it in a scratch
  worktree with its own offline install: at the red commit a test must fail
  by name, and at the head the same probe must pass, or the failure was never
  the defect's. The probe is named and not derived: choosing the test files a
  red commit changed refused a real red, whose case lives in a generated
  surface under `src/` that an unchanged test file runs. A scratch copy that
  borrows another tree's `node_modules` directories runs that tree's workspace
  packages (measured: 4 of the 10 tests of a real red pass falsely), so every
  dependency link is held to the copy before anything runs. Every copy
  installs offline from the store of the checkout the script runs from, as
  the mutation probe's worktrees do, because pnpm picks a store by mount point
  and the one it picks for a copy elsewhere may hold nothing. A probe's name
  is matched as it is written, because vitest reads `-t` as a regular
  expression and a conformance title holds `[libsql]`. Measured on
  libSQL, PostgreSQL and MySQL with the reds of two merged rounds given
  probes: the nine-finding postmortem of PR #60, three reds, 31 seconds, and
  the fourteen-finding one of PR #56, three reds, 42 seconds, at 4 to 8
  seconds a red and the rest at the head. A run that proves no red exits 1,
  and a red that names no probe is counted on the line that sums up. A commit
  that was dropped from the reds for coming first under the fixes label has
  the probe it named run all the same, because a commit that holds its own
  fix is cited just so, and its probe passes where it is cited. A probe
  that still runs after ten minutes is stopped
  (`REVIEW_ATTEST_PROBE_SECONDS` raises the limit), one that is killed is
  reported as killed, which a machine out of memory does too, and the probe
  stays in the foreground so that an interrupt reaches it. A run removes the
  scratch copies it made and prunes nothing, because other worktrees of the
  repository may be away for the moment, and a copy the repository has
  already forgotten does not fail a run that was satisfied.
  `lint-selftest.py` holds 55 cases over a git history that git builds with a
  real rebase in it, through both entry points, and each of 53 deletions of a
  condition of the new code fails a named case.

- **PR3.10b DESIGN.md's counts are held to the code**: DONE. A count in prose
  is true when it is written and goes stale when a later change moves the
  code, and it had recurred in nearly every review of the follow-ups
  milestone. A count DESIGN.md states for a property the code pins now has a
  marker straight after the number, such as
  `116<!-- count: engine-invariant-conditions -->`, and
  `packages/conformance/test/design-counts.test.ts` compares it with the value
  the code exports: the condition, write label, witness and cell counts of the
  poison matrix, the eight counter fields and 23 temporal fields, the 82
  string places of the port, the contests of the self-concurrency surface, and
  the identifier width with the units and bytes it implies. It fails by the
  count's name when a number differs, when a marker names no pinned count, and
  when a pinned count has no marker left. Its first run found one stale count:
  DESIGN.md said 37 contests, and a contest added on 2026-09-19 made it 38.
  The sentence beside it, the split of the contests by how many batches a
  copy sends on libSQL, is corrected to 25 of 38 after a measurement of the
  added contest's claim: one batch. That split and its neighbours (the 10 and
  the three) are prose the test does not hold, only the total is. Four keys are
  arithmetic over their factors (the cells, the durable integers, and the
  units and bytes of the identifier width), so they hold the prose to the
  arithmetic and not to one exported number. Nothing lower was replaced, because no
  earlier check compared a count with its constant. A count that no constant
  pins stays unmarked: measurements (1,776 MySQL error numbers at one server
  version), counts of another project's tables, the case counts of the
  verifier's own self-tests, and `82 shipped writes` in a tried experiment,
  which no test asserts. A new count that a constant pins takes a marker and
  an entry in the test's table.

- **PR3.11 lifecycle residual**: DONE. PR3.2's rounds left three items that no
  other entry owned.
  - PR3.11a (PR #32) made a refused heartbeat name the cancellation, so a
    cancelled handler ends as cancelled at its next context call.
  - PR3.11b (PR #35) generated the launch payload case and the driver loop
    clock-shape surface, which found a wake's floor wait stretched by a clock step
    and malformed launch identity acknowledged. The loop measures its waits with
    `Clock.elapsedMs`, and `launchIdentity` validates a launch's identity once.
  - PR3.11c (PR #36) generated the store answer case, which found handlers running
    on activation answers missing or malforming required fields. The worker
    checks the answer with `claimedRunAnswerProblem` before any user code runs,
    ends the pass as `incompatible-store` naming the field, and the run recovers
    through the sweep for a compatible build. It also added a due-wake axis to the
    clock-shape surface.

- **PR3.2 lifecycle polish**: DONE. Merged green as two stacked PRs. PR3.2a
  (PR #28) parks a claim that a build without the task's handler cannot run
  before activating it, raises `RunCancelledError` from a refused write on a
  cancelled run, models the suspension paths' eligibility guard, pins
  idempotency-key reuse to Absurd's `spawn_task`, and floors `/wake` at one look
  per interval. PR3.2b (PR #29) adds `retryTask`, following Absurd's
  `retry_task`. Their review rounds are `postmortems/pr3.2a-lifecycle-review.md`
  and `postmortems/pr3.2b-retry-task-review.md`.
  Its residual is NOT recorded here: each item sits under the named PR that will
  do it, with its source postmortem.

- **PR3.2c poison target profiles and a generated successor-carry case**: DONE.
  It builds four bullets that merged entries carried, two under PR3.10 from
  `postmortems/pr3.2a-lifecycle-review.md` and
  `postmortems/pr3.2b-retry-task-review.md`, one under PR3.4, and one under
  PR3.9, and takes them out from under those entries. The profiles went into
  the targeted cells and not the ambient ones, on a measurement: with the
  poisoned run seeded as a claim no activation had reached, all 292 ambient
  `activate` and `defer-launch` cells passed, and stayed green with the
  receipt's relaunch bound, its sole-live-run guard, or its accounting guard
  removed. An ambient cell requires no refusal, so it holds a guard only where
  the unguarded write leaves something its oracle objects to, and for the
  receipt's admission it left nothing. A targeted cell requires the poison's
  rows unchanged. The arms that name their target, `activate`, `defer-launch`,
  `retry-task`, `fail` and `fail-rollback`, are a second kind beside `claim`
  and the lease sweeps, which scan: the call on the poison must be refused and
  the healthy trigger wins a call of its own. Each profile has a control, the
  same call with nothing corrupt, which must act on the poison and whose effect
  is pinned, so that a refusal is the corruption's and not the profile's
  (DESIGN.md, the poison matrix). The inventory went from 50 target cases and
  26 declared unreachable targets to 98 and 83, with two new reasons: a receipt
  names the generation it holds and the port refuses one outside the bounds,
  and a failed task has no live run for a relation of one to hold of. A failed
  task's top run is already charged, so its profile isolates a boundary by the
  revival's own relation, and two boundaries that no live arm can isolate, the
  budget's lower bound and a run ordinal's, are isolated there by companions of
  their own. With the receipt's relaunch bound removed the whole libSQL matrix
  stayed green at the base, 3,082 of 3,082, and six cells fail now, among them
  `activate-unactivated contains counter-bound/run-relaunch-count`. With the
  revival's bound on infrastructure retries removed it stayed green and two
  cells fail now. With the failure batch's guard on the highest owned ordinal
  removed it stayed green and two fail now, and with its accounting guard
  removed six ambient cells already failed, by the findings the failure left
  behind, and twelve targeted cells fail as well, ten of them on boundaries no
  cell held. The control of `fail` on a started step is how the matrix reaches
  the rollback pass. The pass's own integer guard, that the budget its batch
  writes fits, stays with the two saga cases that hold it on valid, extreme
  states, because no single corrupt pre-state reaches it: the failure's
  compare-and-set in front of it vouches for the run's ordinal, the task's
  three counters and the relation between them. Five mutations, one for each
  profile, are each owned by a generated cell of that profile: 1027, which is
  the 1022 this work was merged onto and these five. The successor-carry case
  is generated from the SQL corpus (`conformance/src/successor-carry.ts`,
  DESIGN.md §3.8): each of the ten statements that insert a run, across six
  labels, must be made to insert one by some scenario, through an executor that
  records which corpus statement inserted which run, and the run is judged as
  its batch left it. A label with a run insert and no scenario fails, and so
  does an insert no scenario reaches, and so does a label a scenario drives to
  which the corpus gives no run insert. The enumeration is the corpus's, which
  the corpus test holds to what the stores compile, so these cases are closed
  only together with it. The hand-written case is deleted, the mutation it
  owned is owned by the generated case of `fail`, and the rollback passes of
  `fail`, `fail-rollback` and both sweep cap arms are reached for the first
  time. The new cells and controls cost 0.7 s of test time on libSQL, 4.3 s on
  PostgreSQL and 2.7 s on MySQL, and the generated carry cases 0.3, 0.7 and 0.6
  s, on a shared machine at a load average of 17 to 70. Against that, the
  matrix's own total moved by less than its noise: over five interleaved rounds
  the base took 45.6 to 47.3 s on libSQL, 231.9 to 255.2 s on PostgreSQL and
  161.8 to 187.4 s on MySQL. `verify` runs the libSQL and PostgreSQL legs, so
  it gains about 6 s here and about twice that on CI's slowest runner, under a
  limit that holds the three-times rule until its slowest run reaches 2,400
  seconds.
  - An option, not built: targeted witnesses for the claim receipt's guards
    that are not counters, the sole live run, the stored retry strategy and
    headers, and the lease. No targeted witness of that kind exists on any arm,
    and hand-written cases with registered mutations hold each of those guards
    today. Its trigger is one of those mutations surviving, or a review that
    finds one of those guards unheld.
  - An option, not built: the ambient `fail` cells over a task with a started
    step, with insert authority for the pass. A probe placed a pass on the
    poisoned task in 101 of 146 such cells, and the ambient oracle objected
    only that it grants no such authority. It would hold the pass's live-task
    conditions and nothing else, for about eleven seconds on PostgreSQL. Its
    trigger is a defect in where a pass is placed over a corrupt pre-state.
  - An option, not built: a retrying form of `fail-rollback` in the matrix's
    `invoke`, which would reach the pass that follows a failed rollback from
    the matrix itself. The generated successor-carry case reaches that pass
    today. Trigger: the generated successor-carry case stops reaching that
    pass.
  - An option, not built: seed the ambient cells of the labels that `activate`,
    `deferLaunch` and `retryTask` send over the state in which the label acts.
    On this head the call changes the poison's rows in none of those 438 cells,
    so they hold only that a refused call leaves nothing behind. Seeded over a
    claim no activation had reached, the call acted in 168 of the 292 cells of
    the first two and every one stayed green, so the change would make those
    cells audit a write and would hold no guard. Its trigger is a write outside
    authority, or a finding laundered, by one of those three labels that no
    cell saw.
  - An option, not built: a control for the four profiles of the arms that
    scan. A cell of theirs shows the one call acting on the healthy trigger,
    and not on the profile. Run with nothing corrupt in the review, each of the
    four is acted on, so no cell is vacuous today. Its trigger is a change to
    one of those four seeds, or to the eligibility a scan applies.
  - An option, not built: controls over companions. Sixteen of the 48 new cells
    move their profile's seed by companions, and a control runs the seed alone.
    For fourteen the companions make sense only beside the corrupt value, so no
    control can exist, and they are held by failing when their guard is
    removed. For the other two, the lower bounds of the revival's budget and of
    a run's ordinal, the companions are a valid failed task on their own, and a
    control over them could show the revival acting. Its trigger is a change to
    either of those two companions, or to the revival's charge relation.
  - An option, not built: an enumeration of the refusals of the check that a
    targeted case was seeded as its profile says, held against the oracle meta
    tests. Seven meta tests now require that check's sentences, and nothing
    lists the sentences, so a refusal added with no meta test would pass every
    gate. A registered mutation for each refusal would keep the present tests
    honest and would not see a new one. Its trigger is the next refusal added
    to `declaredTargetErrors`.
  - PR3.2c's one review found no HIGH, one MEDIUM and four LOW, recorded in
    `postmortems/pr3.2c-poison-profiles-review.md`. Four are counted there: a
    sentence in the spec that was false as a universal, three refusals of the
    matrix's seed check that no test held, and two claims about the new test
    machinery that said more than is true. All four are folded, and so are a
    loose registry comment and three missing gate lines, which are not counted.

- **PR3.3 child tasks + SDK completion**: spawn-from-step, completion-event
  await, cross-queue refusal; `/api/runs/:id` result route. Spec first:
  `specs/ChildTasks.tla` models the completion event and lands before its SQL,
  for an await whose event and wait row live in one queue. TLC checks it with
  the await allowed and with it refused, and ten probes each exhibit one
  violation or one reachable behaviour. Thirty mutants, each one guard of
  the model bent or deleted, must each violate the property its entry names
  (`specs/ChildTasks.mutants.json`, run by `scripts/tla.sh`), because a probe
  shows that an invariant can fail and cannot show that a guard is held. The
  implementation then maps every terminal batch onto the model's ChildTerminal, takes the dialect's event
  lock in each of them, reserves the `$task-done:` name at the store's
  `emitEvent` port, and adds `ctx.spawn` and an internal child await to the
  SDK. Nothing read the model's ledger block then, because
  `scripts/spec-ledger.py` read Scheduler.tla only. So the implementation adds
  one conformance case per terminal batch, six of them, generated from the
  batch labels: the batch writes the completion event and wakes a registered
  waiter, on both dialects. The script reads the block now, its labels and its
  actions and no guard, so those cases still hold the guards.
  Event cleanup, when it is built, must not remove a completion event whose
  task can still be awaited. The spec's review round is
  `postmortems/pr3.3-child-tasks-spec-review.md`.
  The maintainer settled the queue rule on 2026-09-17, after the spec's
  review showed that Absurd's same-queue refusal leaves no await that works
  here: a same-queue await is allowed, and an await across queues is refused
  until a delivery protocol for it is modeled, because events are keyed by
  queue.
  The implementation is built on that model. Every terminal batch writes the
  completion event and wakes its waiters as follow-ons of the statement that
  ended the task, and takes the event lock on PostgreSQL. The `emitEvent` and
  `awaitEvent` ports refuse a reserved name, `awaitTaskDone` is the child
  await, and the SDK adds `ctx.spawn` and `ctx.awaitTask`. The conformance
  surface `child-tasks` holds the model's actions and guards on both dialects,
  the operation fuzz and the SDK's replay-equivalence harness generate child
  awaits, and `childTaskViolations` checks every history only the engine wrote.
  Two reads were added and are recorded in DESIGN.md §3.2: `task-done-state`
  says why a child await neither registered nor hit, and `run-task` names the
  task of a run that another store activated. The review round is
  `postmortems/pr3.3-child-tasks-impl-review.md`. It changed the model first:
  a child that a build older than this protocol ended has no completion event,
  and the await records its outcome (`AwaitMaterialize`), under the deploy rule
  the model states as an assumption. The maintainer decided four things as
  built: the store remembers a run's task and the task id does not pass through
  the port, `ctx.spawn` is its own memoized step, `ctx.awaitTask` resolves for a
  failed or cancelled child, and `TerminalImpliesDone` is held by
  `childTaskViolations` and not the invariant library. Not built here, each
  with its reason:
  - The `/api/runs/:id` route, because `/api/inspect` already answers with a
    task's result, and a route by run id is left to the PR that needs it.
    Trigger: the first caller that holds a run id and no task id.
  - A repair for the one case the deploy rule covers: an older build that ends
    a child while a parent is parked on it strands the parent until its timeout
    or its cancellation deadline. An await that records the outcome wakes
    nobody, so a second parent's await does not free the first. A sweep that records the event of a terminal
    task that has a registered waiter would close it. It is deferred because it
    is a protocol step, so it is modeled first. Trigger: a deployment that
    cannot hold the deploy rule ChildTasks.tla assumes, or a parent seen
    stranded by an older build's ending.
  - Detection of an await cycle, which the model leaves to the cancellation
    deadline. Trigger: an await cycle seen in use.
  - Event cleanup, which does not exist yet. It must not remove a completion
    event whose task can still be awaited. PR5.2, retention, owns it, and its
    entry carries this constraint.
  - The completed payload of an awaited child is stored five times: in the task
    row, in the run's result, inside the completion event, in each waiter's
    `event_payload`, and in the parent's checkpoint memo, where it is escaped
    twice. A pointer to the task row cannot replace the event's copy, because a
    revival overwrites that row. It waits until result sizes are observed.
  - A task ending on PostgreSQL is 8 round trips where main's was 5. The three
    more are the completion event, the wake, and the lock. Folding statements
    needs a grammar the tree path does not have. Trigger: a measurement on a
    real deployment shows the round trips of a task's ending matter.
  - DONE in PR3.3c: every string a store port takes is checked in one place,
    core's table of the port's strings and the class every store extends.
  - The row lock of a caller's event can be dropped once no build that takes it
    can still run. That needs a stated oldest build, which nothing records today.
    Stating an oldest supported build is the maintainer's.
  - DONE in PR4.4c: the deadlock count is held at zero across the concurrency
    cases, so that a new lock-order inversion fails a test and is not hidden by
    the victim's retry. Each executor counts the victims it meets and a fixture
    reads the count, because the database's counter is shared by parallel test
    workers. The PR4.4 entry says where it is held. The fuzz is not claimed:
    its walk is one caller on libSQL, so a hold there could not fail.
  - Promoted to PR3.14 below: the generated follow-ons that select their source
    by key correlated it to `tasks` on the queue, and on libSQL their plan was
    a scan of `tasks`.
- **PR3.3b the hoists of the child-task review**: the second review of PR3.3
  named three hoists, and this builds them on three stores. A statement that
  records an event or registers a wait names that event's lock where core
  defines it, and a batch holds the lock of a statement it admits. The
  eighteen lines that took the lock left the two server stores, and an INSERT
  into `events` or `waits` whose definition names no lock, or another event's,
  is refused when the batch is built. Whether a batch that ends no task needs
  the lock is decided once, where the completion event names it: it does,
  because a lock is taken before the transaction's first statement. The state
  a statement gives a task is typed: a named state is a value node
  (`taskStateValue`), the copy of a run's state is a subquery built from nodes
  (`stampedRunState`), and a fragment in a task's state is refused. On that, a
  batch that writes a terminal `tasks.state` and records no completion event
  under that statement's stamp is refused when it runs. The rule reads what
  the column can receive, a CASE's results and what a subquery selects, and
  never a condition or a filter: the copy's filter binds a caller's run id,
  and while the rule read every node below the value a run id of `failed` had
  `deferLaunch`, `reschedule` and `suspendRun` refused with a plain error where
  a run nobody has is answered with `LeaseLostError`. The review found that
  (`postmortems/pr3.3b-hoists-review.md`). Five registered
  mutants each deleted one terminal path's completion event, which that rule
  now refuses before the conformance case they are held by can see it, so
  each records another task's event instead, which the rule does not read.
  The child await's
  rounds, its refusal, its decoder, its two reads, and the batch that records
  an unrecorded ending are core's (`awaitTaskDone`, `endingTask`), and a
  dialect supplies facts. On the prevention ladder the first is rung 1 for a
  store and rung 2 for a new statement, the second is rung 2, and the third is
  rung 1. Each has its false negative written and run as an accepted exhibit
  in core's tests: a lock that names the event in another queue, a task state
  copied from a run the batch ended, and a dialect fact that is wrong. The
  PostgreSQL and MySQL lock cases hold the first and `childTaskViolations`
  the second. Nothing new holds the third: on consistent rows the recording
  batch's own claim predicate implies `liveTask` and `taskOwnsRun`, against
  corrupt rows nothing at that site holds them, and the stored payload's type
  is held by the libSQL store's child-await error test alone. Main had the
  same gap with the facts inline in each store, and the poison case that
  would close it is recorded under PR3.10. The SQL
  corpus moved in one way: on each dialect 30 of 298 values differ, each only
  in how a task's state is spelled. The SQL a store sends did not change
  otherwise, and the released types did: `FencedBatch.lockEvent` is gone,
  `DefinedStatement` gains a required `eventLock`, `DerivedSet` takes no text
  for a task's state, and a libSQL batch whose statements name two events now
  throws where it was sent. The published-surface check compared exported
  names, and no name left, so it saw none of that until PR3.5d, whose check
  compares declarations and lists each of these changes. A build-time refusal
  also got narrower: a declared event lock had to be followed at once by a
  compare-and-set, and an event lock that arrives with its statement is held to
  nothing of the kind, which DESIGN.md §3.4 rule 2 now says.
- **PR3.3d the child-task review's smaller list**: five small items from the
  second review of PR3.3, on three stores. The run-to-task memo forgets a run
  once the store's own `complete`, `fail`, or `failRollback` has ended it. A
  stale entry could change no answer. It could only take the room of a run
  still at work, whose terminal write then paid the `run-task` read, and a
  repeated terminal write through the same store now reads the task again
  before its refusal. An `EventName` carries the task of a completion event
  and the form a message shows a person, so the wait registration reads the
  awaited child from the name, and no store passes the child's id beside it
  or formats the reserved name. A port's refusal of a reserved event name, a
  reserved idempotency key, or a key together with `childOf` is a
  `PortRefusalError`, which extends `RangeError`. `isPortRefusal` names the
  family with `InvalidDurableStringError` and `ChildAwaitRefusedError`, and
  the hosted route maps it to 400 once and has no reserved-key rule of its
  own. `error.name` changed at those sites, and nothing else a caller sees
  did. One helper, `engineHistoryViolations`, runs the invariant library, the
  child-task checker, and the saga checker, and every surface that spread
  them by hand calls it. The fault matrix gained the child-task checker that
  way and found no violation on any dialect. It excuses one task, the child
  its workload ends through a simulated older build that writes no completion
  event (ChildTasks.tla's LegacyTerminal), until an await of that child has
  answered, and two cases hold the excusal to that task. Of the test helpers
  that are copies, the SDK tests' `expectCleanRows` exists once. The review of
  this pull request then changed four things. The matrix excuses that child
  only while its row is cancelled, because a crash can stop the older build's
  cancel and the child is then an ordinary task. Three more sites call the
  helper, the saga surface's race case, the suite's seeded races, and the
  identifier surface, and a case lists the files that may call the invariant
  library directly with the reason of each. The name of a completion event is
  a type, `TaskDoneEventName`, which the recording statement takes. Five
  registered mutations hold the five guards this entry added. Not built
  here, each with its reason:
  - A number or a retry strategy that a port refuses stays a bare
    `RangeError`. It is not a member of the refusal family, so the hosted
    mapping leaves it at 500, and it can take the class when a caller's value
    of one reaches a route. A saga step name was never such a refusal: its
    width check, `requireSagaStepFits`, throws `InvalidDurableStringError`,
    which is in the family, and PR3.3c's one check holds the step that
    `failRollback` takes as an identifier.
  - One base class for the whole family. `InvalidDurableStringError` was
    released as a `TypeError`, so moving it under another parent changes the
    published surface, which is the maintainer's choice.
  - The matrix's judge tells the older build's ending from the state of the
    row. A cancel of that same child by the current build that lost its
    completion event would be excused too. No batch of the workload does
    that, and closing it needs the rows to say which build ended a task,
    which they do not. Trigger: a batch of the workload that cancels that
    child under the current build.
  - Nothing holds a pull request's body to the tree. An option: the
    attestation refuses a body whose stated registry count or arm key is not
    the head's. Trigger: a merged body found stating a count or an arm key
    that was not its head's.
  - A file that is listed as calling the invariant library directly can gain
    a seeded race that calls it alone, and the list does not see it. The
    suite's scenario cases are the listed sites of that kind today. Trigger: a
    pull request that adds a seeded race to a listed file, seen in its diff.
- **PR3.3c one check of every string the port takes**: DONE. Measured at the
  port on all three dialects, a name outside the durable string domain was kept
  by no store as it was passed. Every driver replaces a lone surrogate with
  U+FFFD, so two checkpoint names that differ only in one were one row, and a
  run claimed under one token was held under another that differs only in one.
  Where libSQL stores a name it ends the name at a NUL, and where it reads with
  one it matches nothing. MySQL stores a NUL whole, and PostgreSQL refuses it,
  which its executor reported as an outage that a driver retries for ever. 49
  of the 56 places an identifier entered the port met no check of the domain,
  and a claim token met none of any kind. A direct caller of the port reaches
  this, and a queue or a driver id from configuration. Task code does not,
  because `UserName.parse` already refuses such a name for every name the SDK
  takes, before any store call.
  Core names every string once (`PORT_STRING_RULES`, `PORT_STRINGS`), in a
  table whose type is computed from the port's. One check is built from it, and
  every store extends `HeldPort`, whose constructor puts that check in front of
  every entry, so the 25 per-entry checks are gone from each store and a fourth
  dialect inherits the check by extending the same class. The conformance
  fixture types its store as one that does. The identifier surface generates
  all 82 places from the table and asks each held place for names that are not
  only ASCII, and the fuzz walk draws from the same source. The driver loop
  asks the port's check of its queue and its id when it is constructed. The
  same check refuses a string the port requires when it is left out, a payload
  that is not a string, and a value that is not an object where an options
  object belongs: left to the entries, a payload of null was reported as an
  outage and a number was stored, and a spawn whose options were a number went
  on as if empty options had been passed. The accessor that holds the check is
  built from a descriptor that inherits nothing, and the table is frozen
  throughout. One
  hosted answer moved: the inspect route answers 400 where it answered 404 for
  a task id with a NUL in it. Open, each with its reason:
  - Any name fits any string position of the table, so a place written as a
    payload compiles. The surface writes down every place that is not an
    identifier and how many places there are, so that edit is visible. It is
    not a proof, and two names of one rule that change places move neither.
  - An entry called from a store class's prototype is reached with nothing in
    front of it. Two libSQL cases do that on purpose. A test that lists every
    such call in the repository would keep it to them, and is not built. A
    patch of the prototype is reached through the check. Trigger: a pull
    request that adds a call of an entry from a store class's prototype, seen
    in its diff.
  - An option, not built: the wrapper hands the entry a copy of each options
    object it read. Today the check reads a member once and the entry reads it
    again, so an object whose getter answers a clean string and then another
    hands the entry what was never checked. A caller that can pass such an
    object already holds the store. Its trigger is a store handed to code its
    owner does not trust.
  - An option, not built: a surface generated from the port's type and not from
    the table of strings, which gives every argument of every method each kind
    of value its type forbids and holds the answer to a refusal of the family
    before anything is sent. The table is of strings, so an argument that
    carries none is outside it: `claim` with null for its options is a
    TypeError from inside the entry. Most such arguments are numbers and
    durations with checks and refusal types of their own, so it is its own
    change. Its trigger is the first report of a wrong-kind argument that reads
    as a bug in the engine.
  - An option, not built: deleting the refusal inside core's reader of a
    failed rollback's argument. It is dead behind the one check for every call
    through a store: a caller of the older shape is refused first, as a step
    that was left out. It stays because the reader turns an unknown value into
    two strings and the refusal is how it narrows them, because its message
    names the whole shape for a caller that reaches an entry from the
    prototype, and because core exports the reader. Its mutation answers to
    core's own case of the reader, which calls it directly. Its trigger is the
    reader losing its last direct caller.
  - An option, not built: the hosted router holds its configured queue only to
    non-empty, so a deployment configured with a queue the port refuses
    answers every request 400, as it did for a queue past the width before
    this. Its trigger is a hosted deployment whose queue comes from outside
    its own configuration.
  - `requireSagaStepFits` is still called by the two entries that carry a
    checkpoint name, `suspendRun` and `setCheckpoint`. It is a rule about a
    derived name. A third entry, `failRollback`, carried one until PR3.4c,
    which merged first, made it take the step. Trigger: a pull request that
    adds a store entry that takes a checkpoint name, seen in its diff.
- **PR3.4 saga / step rollbacks**: PR #47 modeled it and PR #56 built it,
  and its residual is listed below, per DESIGN §3.10 (Cloudflare's shipped
  June-2026 API shape): `ctx.step(name, fn, { rollback, rollbackConfig })`,
  engine-triggered on terminal failure only, reverse step-START order,
  rollback handlers as ordinary durable steps (`rollback:<step>#<count>`)
  with their own retry budgets, halt-on-rollback-failure, no distinct
  terminal state (rollback outcome is a separate result field). Conformance:
  crash mid-rollback resumes; reverse order exactly once each; caught errors
  never trigger rollback; `output === undefined` for started-not-persisted
  steps; rollback-failure halts the chain and surfaces in the result.
  The spec came first: `specs/Sagas.tla` modeled the rolling-back phase and
  landed before its SQL. TLC checked it under the recommended answers to three questions
  DESIGN.md §3.10 leaves to the maintainer and under each alternative, and the
  configurations explore different graphs. Its probes each fail, and its
  mutants are each caught by the property the entry names. A mutant bends
  a guard. Behaviour that is removed is a probe's to catch, as the
  forward-phase revival is. `scripts/tla.sh` serves each side model that has a
  mutant list beside it, and fails when a module or a cfg beside the specs
  belongs to nothing it runs. WakeDelivery.tla is older and runs from its own
  line. The implementation writes the start marker before a registered
  step's body, enters the phase in the same batch as the terminal decision in
  `fail` and in both sweep caps, admits rollback passes past the user attempt
  budget, and changed `retry-task`'s admission, because reviving a task whose
  saga ran was unsound. `scripts/spec-ledger.py` read Scheduler.tla only then,
  so nothing checked this model's ledger block, and the implementation gave
  every guard an executable twin on every dialect. The script reads the block
  now, its labels and its actions and no guard. Beyond the conformance
  cases above those are: the start marker commits before the body runs; the
  decision and the phase marker are one batch in `fail` and in both sweep
  caps; no forward step starts or commits in the phase; `retry-task` refuses a
  task whose saga began; a cancellation mid-rollback records `failed` exactly
  when a step is left uncompensated; the infrastructure-cap rule; and a failed
  rollback attempt is counted, which the model cannot see because an uncounted
  attempt is a stuttering step. The review round is
  `postmortems/pr3.4-sagas-spec-review.md`.
  The implementation is built on that model, under the maintainer's three
  answers: a cancellation in the phase halts the saga, `retry-task` refuses a
  task whose saga began, and an infrastructure cap rolls back. A saga's state
  is checkpoints under reserved names, so there is no migration. One batch
  label is new, `fail-rollback`, with its own port method, and DESIGN.md
  §3.10 maps each action of the model to its batch. Exit test item 5 of the
  milestone named on 2026-09-16 is held
  on libSQL and PostgreSQL by the `sagas` conformance surface, 18 cases on
  each dialect, and by the SDK's saga suite, 14 cases on each dialect, which
  runs through a PostgreSQL twin of the SDK's test harness. Each owed twin,
  and the case that holds it:
  - The start marker commits before the body runs: the SDK case `commits the
    start marker before the body runs`, which reads the checkpoints from
    inside the body.
  - The decision and the phase marker are one batch in `fail` and in both
    sweep caps: `enters the phase in the batch that decides the failure, and
    ends nothing`, `a sweep cap enters the phase when a rollback is owed, and
    ends the saga inside it`, and the fault matrix's `saga-cap-edges` starting
    state, which seeds a task at each of the three caps and lets the armed
    fault land on each crossing.
  - No forward step starts or commits in the phase: `freezes the forward
    phase, and admits a rollback only inside it`, which also refuses a
    completion, a suspension, and a wait. The row checker `sagaViolations`
    runs behind every saga case, every fault matrix cell, and every fuzz walk,
    and each of its eight conditions has a hand-written saga it must name.
  - `retry-task` refuses a task whose saga began: `ends failed with the
    deciding failure and a complete outcome once every rollback ran`.
  - A cancellation mid-rollback records `failed` exactly when a step is left
    uncompensated: `a cancellation in the phase halts the saga, and the
    outcome says what was left`, and the SDK's cancellation case.
  - The infrastructure-cap rule: the sweep cap case, and `a parent awaiting a
    rolling-back child sees nothing until the saga ends, then one outcome`,
    which runs over every terminal label from a record keyed by the label
    type.
  - A failed rollback attempt is counted: `counts a failed rollback attempt,
    retries it past the budget, and halts when told to`, `refuses a failed
    rollback of a task that is not rolling back, and writes nothing`, and the
    SDK's counting case.
  - Crash mid-rollback resumes, reverse order exactly once each, caught errors
    never trigger rollback, `output === undefined` for a step that started and
    never persisted, and a rollback failure halts and surfaces: the SDK's saga
    suite on both dialects, and the replay-equivalence harness, which
    generates saga programs and faults each at every sampled store call across
    the forward phase and the rollback passes.
  - Rolling deploys: `leaves a failure an older build decided alone, and rolls
    back once a newer one decides`, `caps a failure in the phase that carries
    no attempt record, which halts the saga`, `revives a failed task whose
    saga never began, as before`, and the SDK case for a step that committed
    before it registered a rollback.
  The mutation registry gains 61 mutations, one condition each, 45 with the
  implementation, 13 with the review fold below, one with the MySQL port, and
  two with the re-review's fold, and moves from 770 to 831. Writing one for
  each condition showed three guards that
  nothing could kill, because the compare-and-set their statement is fenced
  on already holds them, and they were removed. Measured on one machine: on
  PostgreSQL every failure sends nine queries where it sent eight, because
  the rollback pass is gated on the failure alone, and a completion and a
  checkpoint send what they did. A test pins the count for each batch a saga
  touches. Query plan pins hold that every saga read reaches the checkpoints
  by primary key with the task bound. The fault matrix gained a fifth
  starting state and a six-call saga block that every cell runs. That costs
  time. In three paired runs on one shared machine, taken before the review
  fold with this branch and the child-task branch it was then built on
  interleaved, the four PostgreSQL tests the base also has took 38 to 49
  seconds on the base, median 45.5, and 47 to 55 on this branch, median 52.0.
  The new starting state took 51 to 61. The limit was 120 seconds then. Single
  runs on that machine spread wider than the difference between the two, so
  only the paired runs compare them.
  CI's runners are slower than that machine, and differ from one another by
  more. Across the three `verify` runs on this entry's branch, the four older
  PostgreSQL tests took 58 to 62 seconds, 71 to 77, and 106 to 116, and the new
  starting state took 69, 84, and more than 120. The first and the last of
  those three runs were of one tree. Main's own four took 48 to 74 seconds
  across main's last four runs. The last run timed out on the new starting
  state with the other 8,011 of 8,012 tests passing, so the first CI run on
  this entry's final head failed on a margin and on no assertion. The rule for
  a per-test limit is stated once, in the PR3.13 entry. On the slowest CI
  runner observed the saga block, which runs 10 to 15 percent above the
  other four, needs about 130 seconds. The limit is now 300, a bit over twice
  that, so a cell that hangs still ends its test in five minutes, and the
  test's cells, seeds, and assertions are unchanged. `verify` and `base-gate`
  were the CI jobs with no `timeout-minutes` of their own, and the PR3.13
  entry records the limits they were then given.
  One outside review of the implementation found twelve defects, two of them
  HIGH, and none was found by this entry's own machinery. A task spawned with
  the largest budget never rolled back, because the pass's guard read the
  budget its batch replaces. Two registered steps under `Promise.all` shared a
  start index and rolled back in forward order. The fold fixes those and five
  MEDIUM findings, each under a red test seen failing on both dialects: an
  emit left out of the freeze, a rollback budget the retry decision refuses,
  `ctx.attempt` reading the pass's ordinal, and reserved checkpoint names
  admitted through a plain checkpoint write. Auditing that last fix found the
  same defect at two more batches, a suspension's marker and a failed
  rollback's record, which are closed too. One MEDIUM finding cannot be
  closed: a handler whose `catch` lets only its own error class through loses
  its compensation, because only a step's body can make an instance of that
  class and the body does not run again. DESIGN.md states the rule for
  handlers, and the halt says where the replay stopped. The saga phase is now
  a bind no statement can leave out. One narrow re-review of that fold and of
  the MySQL port then found one MEDIUM and three LOW. The MEDIUM is the
  reserved-name defect again, at a pair of batch and name the fold's audit
  had not crossed: a suspension admitted `$rollback:<step>` as its marker
  before the phase, on all three stores, which leaves a started step
  uncompensated. The suspension now applies the predicate a checkpoint write
  applies, and one table-driven case in the `sagas` surface crosses every
  batch that takes a caller's checkpoint name with every reserved name in
  both phases, on every dialect. The MySQL store compared a name with a
  reserved literal in the connection's collation, which folds case and pads
  spaces, and now compares byte for byte. The halt names where the replay
  stopped whether or not the step there registered a rollback. The review
  round is `postmortems/pr3.4-sagas-review.md`.
  Open or recorded here, since this entry merged as PR #56:
  - The store counts a rollback's failed attempts since PR3.4c, and it does
    not know a rollback's budget: it is told whether another pass follows,
    so the one cap it holds itself is the run ordinal's bound on a pass.
    Rollback budgets are the SDK's to keep.
  - A saga with nothing to roll back records nothing, where the model calls
    it complete at entry.
  - The MySQL store runs sagas, ported on this entry by the store's author.
    The port is the PostgreSQL store's change applied to it: all 325 lines
    added to that store verbatim, and 64 of the 67 lines of saga fragments.
    The three that differ are one name built with `CONCAT`, because `||` is OR
    under that store's `sql_mode`. MySQL alone bounds a registered step's key,
    at 239 characters, because a checkpoint name is indexed there, and a
    boundary test holds it (DESIGN.md §3.4). The identical suite passes on
    MySQL 8.4 with no shared change, the `sagas` surface, the saga block of
    the fault matrix, the poison matrix's `fail-rollback` label, and the
    corpus's `fail-rollback` variants included: all 3,338 conformance tests
    named for the dialect, with the store's own tests beside them, none failed
    or skipped. A task spawned with a budget of 1,000,000 attempts rolls back
    there as any other does.
  - The replay-equivalence harness generated sequential programs only. It had
    no concurrent durable calls and no step named after the attempt, which is
    where two of the review's findings were. The third was an emit, and both
    generators emit on main. PR3.4d below built the other two.
  - An option, not built: executable-twin markers for the side models.
    `scripts/spec-ledger.py` demands a `fenceTwin('Action')` marker, on a test
    that shows a refusal, for every action a `[cas-fenced]` line of the main
    ledger names. It reads the ledger blocks of ChildTasks.tla and Sagas.tla
    too, and it could demand `fenceTwin('Sagas.UserTerminal')` of them the
    same way, the module in the name so that two models may share an action
    name. It was weighed when the script began to read the blocks. The
    registry already takes the SQL of both models apart one condition at a
    time, each mutation naming the case that must fail, which a comment token
    does not do. And an action can refuse nothing that a stale or repeated
    caller could try, as a cancellation does under the rule the maintainer
    chose, so its marker would need a wider meaning or a new case on three
    dialects. Trigger: a guard of a side model is found with no case and no
    registered mutation behind it.
  - Options for the ledger script, not built, each with its trigger:
    - Hold the main ledger to Scheduler's `Next` the other way. `Next` has 24
      disjuncts and the main ledger names 19 of them. It names neither sweep
      cap arm, `SweepRelaunchExhausted` and `SweepInfraExhausted`, which both
      side blocks map from the caps of `sweep:lost-launch` and
      `sweep:claim-timeout`, and `Drop`, `WorkerCrash`, and `TimeAdvance`
      would need exclusion lines. Trigger: an action joins Scheduler's `Next`
      with no ledger line, or a defect is found at a sweep cap that a twin
      asked of the main ledger would have met.
    - Hold the main block to the rule that every quoted token is a label. It
      quotes `duplicate` once and `running` three times, so four comment
      lines would be reworded. Trigger: a label deleted from the stores is
      found still quoted in the main ledger.
    - A side block does not notice a label line that is removed while another
      line still maps the action: without its `fail-rollback` line the block
      of ChildTasks.tla still passes. Nothing knows which labels ought to map
      to an action. For `ChildTerminal` the list exists, as
      `TERMINAL_BATCH_LABELS`. Trigger: a label that ends a task is added to
      the stores and the block is found without it.
    - The script passes over a module that no mutant list enrols. The
      structure check of `scripts/tla.sh` refuses such a module, inside the
      required `tla` check. Trigger: that check is moved, narrowed, or made
      to depend on the scope.
  - A parent that awaits a child does not see the child's rollback outcome.
    PR3.4b put the outcome on the hosted inspect route and left this half
    open, because the obstacle is the writer and not the wire: a terminal
    batch binds its completion payload before it runs, and the outcome is a
    fact only that batch's SQL knows. DESIGN.md §3.10 has the whole reason,
    and what would lift it, which is the saga predicates as tree nodes.
    Trigger: a parent that must branch on its child's rollback outcome.
  - Option, not a deferral of this entry: a way for the port to ask an
    executor for a current read. The store counts a rollback's failed attempts
    from a record it reads before its batch (PR3.4c), and a worker replays
    from its memo read, `get-checkpoints`. Both are batches of reads, which
    the executor contract lets a replica serve, and both need every record
    that has committed: over a replica that lags, the count is written one
    short, and a replay does not see a checkpoint that has committed.
    `SqlBatchMode` has `read` and `write` and nothing between them. No
    executor in the repository sends a batch of reads anywhere but its one
    target, so nothing is exposed today. It is the maintainer's design
    question. Trigger: the first executor that serves a batch of reads from
    a replica.
  - Option, not a deferral of this entry: the phase as a required member of
    the claim guards. Every statement that presents a worker's claim goes
    through `whereClaimedRun` or `AwaitingClaim`, and a child spawn was the one
    such statement whose phase nobody had decided (PR3.4c). With `phase` a
    required member of both, no claim-fenced statement compiles until it says
    what the phase asks of it. It re-keys the SQL corpus, the finds of the
    registered mutations on those statements, and the base gate's arm.
    Trigger: a statement that presents a claim is added, or one is found with
    no decision about the phase.
  - Option, not a deferral of this entry: a fuzz stat and a floor for the reach
    of the count check. Every walk holds the stored count of a rollback's
    failed attempts to what it saw recorded (PR3.4c), and nothing says that a
    walk ever saw a second attempt of one step, so the check could pass over
    walks that never reach one. At the gate's size 29 of the 32 shards reach
    it and three do not, so a floor for each shard would fail as the halt
    count's first floor did, and it needs a measured threshold of its own.
    Trigger: the walk's saga operations change, or the check is found green
    over a run in which no walk recorded a second attempt.
  - Option, not a deferral of this entry: a composed model of sagas with child
    tasks. Sagas.tla has no spawn and ChildTasks.tla has no phase, so the
    store's refusal of a child spawn inside the phase (PR3.4c) is held by a
    conformance case and argued in DESIGN.md §3.10: a stronger guard on
    `SpawnChild` keeps every safety property, and no liveness property needs
    a spawn inside the phase, because a pass in the phase cannot await.
    Trigger: the first invariant that needs both a phase and a child.
  - Option, not a deferral of this entry: on PostgreSQL a saga's start markers
    and attempt records are found by a test of each name among the task's own
    checkpoints, because a range of names was not sound under the database's
    collation when they were built (DESIGN.md §3.4). Two partial indexes would
    make each read one seek: `checkpoints (task_id, checkpoint_name) WHERE
    substr(checkpoint_name, 1, 9) = '$started:'`, and the same for
    `$rollback-tries:`. Each predicate is the text the fragments already
    spell, so no statement changes and the planner proves it. Measured on
    PostgreSQL 17 beside 10,000 checkpoints of the task, without the indexes
    and then with them, three interleaved processes a side: the result of a
    rolled back saga 6.2 ms and 0.76 ms, of a halted saga 4.5 ms and 0.77 ms,
    and the rollback-owed predicate of a plain task's failure 4.2 ms and
    0.50 ms. Beside 10 checkpoints nothing moves. It costs a schema version on
    every dialect, an empty one on libSQL and MySQL. The trigger is a real
    task with thousands of checkpoints, or result reads showing up in a
    profile. The other way out is the column's collation: `checkpoint_name`
    is declared to compare by byte on PostgreSQL from schema version 7 on, so
    the range is sound there, PostgreSQL can read it as the other two stores
    do, and the PostgreSQL pin's text check, which reads spellings, is deleted
    with the walk it guards.
  - Option, not a deferral of this entry: hold a stored value to JSON on the
    way in, at the port entries that take one: `fail` for a failure reason,
    `failRollback` for the error in its attempt record, and `complete` for a
    result. The port takes any text today, and the SDK is the only caller that
    always hands it JSON. The hosted inspect route answers such a value as
    its text since PR3.4b, where it answered 500, so nothing is lost today.
    Refusing the text at the entry would make the state unwritable. It also
    changes what `fail` accepts from a caller that is not the SDK, so it is a
    change of the port's contract and a PR of its own. The trigger is a reader
    of these values outside the SDK besides the inspect route, which would
    have to repeat the route's care, or such text seen in a real store. The
    SDK reads bare what it wrote: its rollback pass parses the saga's cause
    before it calls a rollback, so a cause that another caller stored as text
    that is not JSON fails that parse on every attempt.
  - Option, not a deferral of this entry: measure the shard runner's common
    floors. They switch on at twenty walks of 50 steps, a size that was chosen
    and never measured. Measured on libSQL with a correct store, for PR3.4b's
    halt count: of 300 shards of that size, six older stats each stayed at
    zero in about 2 to 6 percent (`rollbacks`, `rollbackFailures`,
    `checkpoints`, `childAwaits`, `awaits` and `recordedEndings`, 5 to 18
    shards each over three measurements), and `sagasEnded` in under 1 percent.
    At the sizes the configured runs use, 62 walks of 100 steps and up, none
    did. So no configured run fails a correct store today, and a run sized
    near the threshold would, in up to one shard of five. The trigger is any
    new fuzz size between the threshold and the size `verify:fuzz` runs, or a
    common floor that fails on a run whose store is right. The fix is a
    measured size for each rare stat, which `RARE_STAT_FLOOR_STEPS` in the
    shard runner already holds for the halt count.

- **PR3.4b saga reads and results**: DONE. Three findings of the saga review
  that PR3.4 recorded and did not fix (`postmortems/pr3.4-sagas-review.md`,
  findings 10 to 12). Its own review round is
  `postmortems/pr3.4b-saga-reads-review.md`.
  - The rollback error named the wrong rollback. It was the latest attempt
    record of any step not rolled back, so a rollback that failed with budget
    left was read as the halt when a cancellation or a capped failure ended
    the task afterwards. An attempt record is written only by the batch that
    fails its run, and a failure with budget left places a pass, which becomes
    the task's last run. The read now names the record the task's last run
    wrote, on all three stores. A case in the `sagas` surface builds both
    histories, and it failed on three dialects before the change. The fuzz
    walk now reads the result of every task it spawned at its end, and
    requires a rollback error exactly when a rollback's failure ended the
    task, and that rollback's: the class ran green under the fuzz before,
    because no row invariant can see a value that is derived when it is read.
    The read takes one record under a limit of one and no order, which rests
    on a run writing one attempt record at most, and the saga row checker now
    holds that over every history the suite builds. What an operator loses is
    the last failed attempt's error in the result of a saga that something
    else halted. It stays readable through `getCheckpoints`, in the
    `$rollback-tries:<step>` record. The walk counts the results that named a
    halt, and the shard runner holds that count above zero only from 20,000
    walked steps in a shard. A halt is one pass move in ten. Measured with a
    correct store, a shard of twenty walks of 50 steps names none two times in
    five, and a shard of the size `verify:fuzz` runs names none about once in
    nine hundred, which the common floor would have turned into a false
    failure in one run of thirty. The nightly plan test holds every nightly
    batch at or above that size, because nothing else ties the two. The walk
    also refuses a failed rollback's answer other than what it asked for, so
    a store that ends a saga it was asked to retry fails the walk.
  - A saga's start markers and attempt records were found by a test of each
    name, which the checkpoints key cannot serve, so the failure of any task
    and every read of a result walked all the checkpoints the task has. libSQL
    and MySQL now read the names under a prefix as a range of the key, from
    the prefix to the first name past it, which core derives once
    (`firstNamePast`). MySQL keeps its byte comparison: a column compares in
    its own collation, which is binary, so the literals are plain, and a
    binary cast was measured to stop the key from serving the range.
    PostgreSQL keeps the test of each name. When this was built a name there
    ordered under the database's collation and the range was not sound.
    DESIGN.md §3.4 records the measured miss, which neither the local server
    nor CI's could show then, because both sorted by byte. Only CI's server
    has changed since: it is created with ICU's `en-US` (PR4.6), and the local
    one still sorts by byte. Schema version 7
    (PR4.6) has since declared the column to compare by byte, so the range is
    sound there too, and the option under PR3.4 above is the one record of
    reading it that way. On PostgreSQL the
    attempt record is read only for a failed task whose saga began, which
    spares every other result read the walk. libSQL and MySQL read a range of
    the key and carry no such guard, because there it would change no result
    of a history the store can reach and spare no walk, and nothing could hold
    it. On rows no history builds the three differ, and DESIGN.md §3.10 says
    how. The plan pins hold each
    dialect to what it does. libSQL's refuses the walk it used to accept and
    lets nothing sort. MySQL's counts the rows walked beside 2,000 checkpoints
    of the task, which was 2,030 for a plain task's failure. PostgreSQL's
    accepts a walk keyed by the task, refuses a checkpoint name ordered or
    compared by order, in an index condition or in a saga statement's text,
    and requires that no attempt record is read when no saga began or a
    cancellation ended it. Its text check reads spellings: its table of
    controls holds the ones it refuses, the legal ones it passes, and the ones
    it misses, which are a name ordered behind a parenthesis, a row
    comparison, a comparison behind a COLLATE or a cast, and MIN or MAX.
    Medians in ms beside the task's own checkpoints,
    main and then this change, from one harness run in a worktree of each,
    five processes a side, interleaved, 200 timed reads in each:

    | Read, and the task's checkpoints | libSQL | PostgreSQL | MySQL |
    |---|---|---|---|
    | result of a plain task, 10 | 0.130, 0.118 | 0.819, 0.703 | 0.360, 0.341 |
    | result of a plain task, 1,000 | 0.198, 0.111 | 0.962, 0.702 | 0.733, 0.311 |
    | result of a plain task, 10,000 | 0.880, 0.108 | 2.692, 0.833 | 3.886, 0.290 |
    | result of a rolled back saga, 10,000 | 1.551, 0.112 | 5.736, 5.133 | 9.681, 0.303 |
    | result of a halted saga, 10,000 | 0.987, 0.115 | 4.199, 3.654 | 12.558, 0.298 |
    | rollback owed, plain task, 10,000 | 0.753, 0.060 | 3.750, 3.607 | 1.998, 0.257 |
    | rollback owed, rolled back saga, 10,000 | 0.756, 0.060 | 3.720, 3.691 | 6.265, 0.263 |

    Beside 10 checkpoints every read is the same on both sides. "Rollback
    owed" is the predicate a failure evaluates, read alone. On PostgreSQL what
    moved is the plain task's result, by the guard. The walk stays, and the
    option under PR3.4 above says what would remove it.
  - The rollback outcome reached `getTaskResult` only. The hosted inspect
    route now shows it: `rollback.outcome`, and `rollback.error` when a
    rollback's failure ended the task. A stored value that is not JSON, which
    the store's port accepts from a caller that is not the SDK, is answered as
    its text under a key of its own, where the route answered 500: for a
    rollback's error on this entry's first version, and on main for a failure
    reason and a result. A value that parses and cannot be serialized, as JSON
    nested deeper than the serializer can walk, is answered the same way, with
    every stored value of the answer as its text. A stored `1e999` parses and
    is answered as `null`, which is left as it is. The parent's view stays
    open under PR3.4 above, with the reason.
  - Eight mutations hold the new lines and checks, and the registry holds 939.
    The base gate's one live arm was this entry's when it merged, keyed on
    main's registry, and it exempted five verdict markers the base predated.

- **PR3.4c the saga port takes the step, and the phase's last two doors**:
  DONE. Four bullets that the saga review left open under PR3.4
  (`postmortems/pr3.4-sagas-review.md`). Its own review round is
  `postmortems/pr3.4c-saga-port-and-freezes-review.md`: three findings, one
  at a bound no legal history reaches and two in sentences of DESIGN.md.
  - `failRollback` took a rollback's attempt record from its caller, name and
    count, and the store checked only the name. A saga case that hands the
    first failed attempt over as the seventh and the second as the first was
    committed failing on three dialects: every store recorded 7 and then 1.
    The port now takes the step and the failure of this attempt. Core builds
    the record once for every dialect, its name and its state one attempt
    past the last one stored, and each store reads the last record first,
    under the read label `rollback-tries`. No record, or one that cannot be
    read, counts as none, as it does for the SDK. The read is sound because
    only `fail-rollback` writes an attempt record, it wins only under its
    caller's live claim, and a live task has one live run. DESIGN.md §3.10
    states that invariant with the test that holds each leg. One leg had no
    case for this label, and a new one hands `fail-rollback` a token the
    claim never had and the same call replayed, and sees each refused with
    the count as it was. The SQL check of a caller's name, its fragment on
    three stores, its case, its mutation, and the `fail-rollback` column of
    the reserved-names table went with the caller's name. An argument of the
    older shape is refused at the entry by an error that says what the port
    takes. Every fuzz walk now holds the count it finds stored to the failed
    attempts it saw recorded. At the fuzz gate's own size, 2,000 seeds of
    walks of 100 steps, a store that stores every attempt as the first
    fails 29 of the 32 shards, and every failure printed is that check's.
    One shard alone did not reach a second failed attempt of one step, so
    the check leans on the whole gate.
  - A published port signature changed in one step. Two builds against one
    database need no staging, because the record keeps its name, its format
    and its bytes, and a case plants a record as an older build wrote it and
    sees the count go on from it. One process that mixes package versions is
    no supported install: the type checker refuses both pairings, released
    packages pin core exactly, and the SDK tells a store's lost lease by
    instance. DESIGN.md §3.10 says what such a process does in each
    direction, and marks what was measured and what was read.
  - PostgreSQL sends ten queries for a failed rollback where it sent nine.
    The tenth is the read of the last attempt record, a batch of one read,
    and the round trip pin says so.
  - The store refuses a child spawn inside the phase, on three stores, by a
    case that was committed failing on three dialects. The refusal is the
    statement's guard: core's spawn statement takes the phase as a required
    bind beside the parent's live claim, as the four other frozen statements
    do, so a store does not compile until it says what the phase asks. The
    tree rules hold no saga rule, and an entry check would cost a read on
    every child spawn and be atomic with nothing. Neither model changes, and
    the option above says what would call for a composed one. A plan pin on
    each dialect holds the phase test to a seek of the checkpoints key, and
    on MySQL the batch walked 5 rows beside 2,000 checkpoints of the parent.
    Seeing each pin fail found one that could not: the libSQL pin told a
    task update that follows a pass by the budget column's name alone, which
    a spawn's insert also names, and its two uses now share one definition.
  - Every freeze line of the SDK has a case. One SDK case reaches a step,
    both sleeps, both awaits and a child spawn for the first time on a
    rollback pass, and each must throw the phase signal and write nothing.
    With the line of `ctx.spawn` deleted it fails by name on libSQL and
    PostgreSQL, where every SDK test passed before. Four registered
    mutations delete one line each.
  - The pass's budget guard is held at the bound over tasks that have an
    infrastructure retry: one user attempt below the bound, which rolls
    back, and at it, which cannot. Under a guard that reads the run's own
    ordinal the new case fails by name and the two older ones pass.
  - The SDK still counts its attempts, and only to decide whether a rollback's
    budget admits another pass, so the mutation of that count no longer shows
    in the stored record. It is aimed at the case where a rollback spends its
    budget, whose rollback now succeeds on a fourth attempt that a budget of
    two never reaches. The case it left holds the store's count through the
    SDK, by a second mutation of that count.
  - The count stops at the largest safe integer. One past it is no count the
    decoder reads, so the record would read as none and the attempt after it
    would be stored as the first. Only a record an older build's store wrote
    can sit at that bound, and the SDK did the same arithmetic before core
    owned the count. It is never refused there: a failed rollback that could
    not record its failure would fail again for ever. A core case was
    committed failing, and one registered mutation removes the bound. A
    conformance case holds every store to the bound on three dialects, from a
    record written there with raw SQL, because the scenarios are what a port
    in another language proves itself against. DESIGN.md §3.10 also says what
    a direct caller of the port gets over a record the store cannot read, and
    names a fourth leg of the read's soundness, that the read is current, with
    what holds it today. An option under PR3.4 records the design question
    that leaves.
  - The registry gains eleven mutations and retires one. The base gate's arm
    retires that entry of the base registry and exempts seven markers.
- **PR3.4d the replay-equivalence harness draws concurrent durable calls and a
  step named after the attempt**: DONE. It owns the two open halves of the
  harness bullet under PR3.4: durable calls started together, and a step named
  after the attempt, in the plain and the saga generator, each shape in a
  program of its own that runs at every fault point. DESIGN.md section 3.2
  says what the harness holds a group to. The pull request changes tests and
  documents only, and the SDK is main's.
  - **What the wider grammar found.** The engine refuses a durable call made
    while a step RUNS and raises nothing while a step REPLAYS from its memo, so a
    group that one pass refuses is admitted by a pass that replays its first
    step. The first version of this entry closed that with a guard held while a
    replayed step settles. Its review showed that the guard also refuses an
    ordinary fan-out written as concurrent flows on every replay, where it
    completes on main, and the guard was withdrawn. The harness also found a
    silent wrong result that no version of this pull request closes: two flows
    that each await something and then call a step under one name are numbered
    in the order their calls arrive (`record`, then `record#2`), and a replay
    can reach the two calls in the other order, so each flow is handed the
    other's value. On main an outage at 3 of 30 store calls does that for two
    flows over two spawned children, and at 2 of 11 for two flows over two
    emitted events.
  - **A refusal of the shared step name, built and REJECTED.** The SDK counted
    the durable calls that were pending, kept a settled call counted for one
    turn of the microtask queue, and refused the second use of a step name that
    a call was made under while another was pending. The two swap programs were
    refused at every store call, and the review found two reasons not to land
    it, both reproduced. It refuses ordinary programs that complete today: a
    poll loop of one step name beside an `awaitEvent` or an `awaitTask`, a
    heartbeat loop beside an `awaitEvent` with a timeout, a step named twice
    after a sleep started before the first, a step beside a sleep followed by
    the same name, and a saga step named twice with a sleep started before the
    first. And a refusal is an ordinary thrown error, so flows that catch it
    with `try` or gather with `Promise.allSettled` complete with the values
    swapped or rejected where main completes with them. Two narrower rules were
    measured over the same programs and rejected: counting only calls made in
    an earlier turn of the microtask queue completes both swap programs at the
    last store call, and refusing a repeated name only when the call itself is
    beside another fails a poll loop at 6 of 8 store calls and completes it at
    2. A swap is the same sequence of durable calls as an ordinary program, and
    only the identity of the flow a call belongs to tells them apart. The
    maintainer decided on 2026-09-23 that nothing that completes today may
    start failing, so the swap was left as a pinned limitation, until PR3.4e
    closed it by recorded order (below).
  - **Pinned, not closed.** (PR3.4e closed (iii) and (iv), and (ii) for flows whose steps take no time.) Each is a program the harness runs with an outage at
    every store call and a test that says exactly what the engine does, so a
    limitation closed by accident or made worse fails the test. (i) A group that
    starts a step ahead of another durable call is refused, except that an
    outage on the failing pass's own `fail` call lets the next pass replay the
    step and admit the group, so the task completes; the three plain programs and
    the saga program of this kind are each pinned at that call, with both kinds
    of store fault. (ii) A sibling flow is refused as if its call were nested in
    a step, because one flag cannot tell the two apart: a fan-out of two flows
    over two spawned children fails for good at 3 of 30 store calls, two flows
    over two emitted events fail on the run with no fault and complete at 5 of
    11 store calls, and two flows that each wait on a timer and then run a step
    whose body takes time fail at 4 of 5 and complete at one. (iii) The shared
    step name, over children and over events, and the same events program with
    each flow catching what its step throws and with the flows gathered by
    `allSettled`: the whole table of endings by store call is pinned. (iv) A
    task name that concurrent flows share is not refused either: two flows that
    each await something and then spawn under one task name are handed each
    other's child at 2 of 14 store calls (over two emitted events) and 3 of 28
    (over two spawned children).
  - Discharged by PR3.4e, and restated: the option to give the SDK the identity of a
    flow (`AsyncLocalStorage`, or a `ctx.flow` scope in the published surface) was
    what the shared step name and task name swaps needed, and PR3.4e closes them
    without it, by recording the order results reach the task in. What is left of
    the option is the sibling-flow refusal (gap (ii)): a step whose body waits on
    a timer, and a flow that starts flows of its own, each a program of
    `FLOW_PROGRAMS`. Trigger: a reported refusal of an ordinary program of flows
    whose step bodies take time or that nest, or a decision that the SDK admits
    sibling flows.
  - An option, not scheduled: close gap (i) with a guard held while a replayed
    step settles. It refuses an ordinary fan-out written as flows on every
    replay, so it waits for the option above. Trigger: the same decision.
  - Decided by PR3.4e: a handler that swallows every rejection, with an empty
    `catch` or with `Promise.allSettled`, could observe an injected store outage
    and complete with it in its result. An outage, a lost lease or a
    cancelled run that a store call of the pass throws into the task function
    now ends the pass, and the pass does not complete a task that caught it, so
    the run is retried. A permanent answer of the store is left as it was: a
    retry repeats it, so it reaches the task, which completes with what it made
    of it, as on main. Not covered either is an error that did not come from a
    store call of the pass: a lease that the heartbeat found ended, raised at
    the top of a durable operation, which the run's fences already refuse at
    `complete`.
  - Both generators draw a step named after `ctx.attempt`. The plain one also
    draws a first attempt that fails, so that such a step runs under two names.
    The saga one draws a rollback that fails once, so that a second rollback
    pass follows the first. That rollback asks the store whether it has failed
    before, so a pass that an outage repeats does what the pass it repeats did.
    Two registered mutations bring back defects the PR3.4 review found where
    the old grammar could not look: a second registered step that starts while
    the first writes its start marker, and a rollback pass that keeps its own
    ordinal.
  - Not built: `emitEvent` as a member of a group, because it takes no key and
    the order rule says nothing of it, and a group of three or more calls.
  - Every shape heads a short program of its own, and the file's self-tests
    fail when a generator stops drawing a shape, when a generated method does
    not say whether a group holds it, and when a shape is in no program the
    file runs.
  - The registry gains two mutations, the two above, so it holds 1096 where main
    holds 1094. The base gate's arm is keyed on main's registry and exempts
    their two verdict markers, which the base predates.
- **PR3.4e ordered replay: two flows that share a step or task name are not handed each other's result**: DONE. PR3.4d found the swap, built a refusal for it, had the refusal rejected, and pinned the swap. This entry closes it in the SDK. Nothing in the store, its port or its schema changes, no released declaration changes, and a task that makes one call at a time stores what it stored.
  - **What it does.** A call that was pending beside another call in a pass stores a marker `$order:<n>` before its result, and a replay hands recorded results to the task in number order, with a turn of the event loop after each one. DESIGN.md section 3.2 ("The order results reach the task in") states the mechanism, the write order, the wait that cannot end, the fence after an infrastructure error, the compatibility rule and the cost. The sibling-flow refusal of PR3.4d's gap (ii) also stops for flows whose steps take no time, because results now reach the task a turn apart. Two kinds of program of flows are still refused by a sibling's call and are pinned in `FLOW_PROGRAMS`: a step whose body waits on a timer, and a flow that starts flows of its own (refused at 1 of 22 store calls in the program the review found).
  - **Measured before and after.** On main's SDK, 24 programs of flows (twelve written out, twelve generated), each on a store that answers at once and on one that answers a turn later, ran an outage at every store call, 48 cases in all: 97 of 1,654 runs completed with two flows' values swapped, 263 were refused as nested, and 32 ended another way. On this branch every one of 2,160 runs completes with each flow's own answers, none is swapped or refused. (The program of a flow inside a flow is not among the 24: it is a witness of the gap, in `FLOW_PROGRAMS`.) The tests were committed failing by name against main's SDK: 44 of the 113 tests of `replay-equivalence.test.ts` and `ordered-replay.test.ts` fail, and the 69 that pass include the two that say a task with no markers replays as it did and a task that makes one call at a time stores none. The review's fold was committed failing too, on the head of the first round: 5 of 124 tests fail, three replays that skip recorded calls and end after 3, 5 and 7 beats where one is the bound, a held rollback replay that yields to the event loop 101 times in 100 turns, and a flow that starts after another flow's first call failed, which ended with two flows' children swapped.
  - **Alternatives.** A refusal was built in PR3.4d and rejected: it refuses ordinary programs and a `try` defeats it. The identity of a flow by `AsyncLocalStorage` cannot work, measured: two flows started by one `Promise.all(map(async ...))` inside one `run` read one store, and the SDK imports nothing from Node. Keying a step by a hash of its arguments has nothing to hash, since a step receives none. Keying by the caller's stack cannot tell two flows that run one function apart. Recording the position of every call, and not only of calls that overlapped, was rejected: it writes a marker for every call of every task, and a step named after `ctx.attempt` beside another call is recorded waiting for a call the next attempt never makes. Recording the order inside each result's own row (an envelope) was rejected: an older build would return the envelope as the value, so a deploy would have to be staged, and every reader of a checkpoint's state would change.
  - **Is it a protocol area (AGENTS.md, spec first)?** No. It writes no batch and no statement: the markers are ordinary lease-fenced checkpoints, and the property is one task function's replay against the rows it left. Its cross-pass reasoning is the write order (marker first, or after the result and before the hand-over), and the replay-equivalence harness states that property executably at every store call, with two kinds of fault, which is how the harness found the two windows that the design closes (a flow that goes on after another flow's write failed, and a call joined while it stores). A model would restate the same induction. A `specs/OrderedReplay.tla` is an option if the maintainer wants one.
  - **What changed for a task in use.** (i) The swap is closed for flows over a step name and a task name. (ii) An outage of the store, a lost lease or a cancelled run that a store call throws into the task function ends the pass: the pass stores nothing more, and a task that caught the error and returned is not completed, so the run is retried on its next pass, on the last call of a run as on the first. A permanent answer of the store does not end the pass, because a retry repeats it and an aborted pass spends no attempt: it reaches the task as it did on main. That answers the open question below for any error that a store call raises. (iii) A replay that waits for a call the task never makes, a task function that differs between passes, is released by the heartbeat within one beat, in the order it had before markers: at most 30 seconds at a lease of 60, whatever the number of calls skipped, and not failed. Main finishes such a replay at once, so this is a delay that main does not have, and the bound is a lease's half, not zero.
  - **Compatibility, run, on the folded head.** A two-flow program ran pass 1 in one build with an outage at each of 18 store calls (none, and 1 to 17), and the other build finished the task. New pass 1, main's SDK finishing: 16 of 18 completed with each flow's value, and 2 failed with the older build's own refusal, `called inside a step`. Main's SDK pass 1, this branch finishing: 17 of 18 completed, and 1 failed with the same refusal. No task completed with a swapped value in either direction, and the older build alone fails 1 of 17 the same way.
  - **Cost.** A call that overlapped another stores one more checkpoint. Two awaits started together store four rows where they stored two. The 33 tests that main's tree and this one share (the generated and the saga programs) took 44 to 50 seconds of wall time on main's SDK and 46 to 48 on this branch over three interleaved rounds, with user CPU of 77 to 81 seconds against 80 to 83, on a host under load. The 42 new cases add about 3,700 runs to the file.
  - **Registered mutations.** 29 mutations each remove one line of the order, and 29 cases fail by name. The registry holds 1125 where main holds 1096, and the base gate's arm is keyed on main's digest and exempts the 29 markers. Four of main's mutations name lines that this change touches, and the lines were kept as they were.
  - **Not built.** A flow that waits on a timer inside a step is still refused (DESIGN.md names the gap). Two flows that each wait on a timer before calling under one name are numbered by the timers in a replay as in a first pass. A `specs/OrderedReplay.tla`.
- **PR3.12 concurrent PostgreSQL migrators**: DONE. A concurrent cold-start
  migrator could be rejected as facing a malformed database. `lets concurrent
  cold-start migrators converge on the current schema` failed PR #40's
  `verify` twice on PostgreSQL, with two of eight migrators rejected, and
  passed on a rerun. The cause: the executor read the schema version under
  REPEATABLE READ, which takes its snapshot before the statement resolves the
  name, and PostgreSQL resolves a name against the newest catalog. A version
  read racing a concurrent bootstrap's commit was answered with the `meta`
  table and no `schema_version` row, which the admin calls a schema mismatch.
  The server raises no error for that read, so PostgreSQL's log for a failed
  run showed only the designed losers: `pg_type_typname_nsp_index` on `CREATE
  TABLE IF NOT EXISTS meta`, then `meta_pkey` on each `applied:vN` sentinel,
  each raised at the instant a winner committed. `applyVersionedWrite`
  forgives those once the recorded version has reached the write's version,
  and they are expected after a concurrent cold start. Raced through the real
  migrator, 2 of 300 rounds rejected a migrator in the test's exact shape, and
  18 and 22 of 300 with ten jittered migrators, every time with `got 1 results
  and 0 rows`, the reason that test has reported since PR #40. The executor
  now reads the version under READ COMMITTED, where the snapshot follows the
  name lookup, and none of 3000 rounds rejected one. DESIGN.md states the
  property for each dialect. `postgres-bootstrap-window.test.ts` orders the
  race inside one statement on the server, under each isolation level: the
  statement names a second table first, and a concurrent transaction holds
  that table locked until it has bootstrapped and committed. The executor's
  canonical read names one table and cannot be held that way, so the
  executor's unit test and its registered mutation hold the isolation level,
  and the eight-migrator case still meets the race in under one run in a
  hundred. A first fix, a confirming second read in both admins, treated the
  symptom and was replaced in review. The same review found that the libSQL
  admin ran its bootstrap bare, against DESIGN.md, so a bootstrap that lost to
  a concurrent winner rejected the loser. It is forgiven now once the metadata
  exists. The round is `postmortems/pr3.12-migrator-race-review.md`.
- **PR3.13 `verify` fails with every test passing**: three times on 2026-09-17
  the `verify` job exited 1 after every test had passed, on vitest's unhandled
  error `[vitest-worker]: Timeout calling "onTaskUpdate"`. Measured: a worker
  whose event loop does not turn for 60 seconds produces exactly that error.
  The libSQL client runs every statement as a blocking native call, and vitest
  does not reach the timers phase between tests that never yield. The deadline
  was already known here: `nightly.yml` splits the fuzz into batches to stay
  under it. The conformance file was the case nobody had batched, and its
  worker went 48.9 seconds without turning on a devserver. `makeLibsqlFixture`
  now awaits one zero-delay timer. Every test of the generated conformance
  suite and every fuzz walk builds its fixture there, and
  `fixture-libsql-yields.test.ts` holds that line for every build, without
  measuring a duration. It is a timer on purpose. Run in a worker thread, a
  blocking stretch that resumes from a timer callback has a waiting reply
  handled before a deadline armed during it, and one that resumes from
  `setImmediate` meets the deadline first. How that maps onto vitest's own
  calls is inferred, not run. With it the conformance file's longest stretch
  is 15.7 seconds, and a nightly-sized fuzz batch, which was one stretch of
  43.6 seconds, has none of two seconds or more. Estimated, not measured: no
  stall was timed on a CI runner. Vitest timed the libSQL wake-witness test at
  16.2 to 22.3 seconds in five CI logs against 17.1 on the devserver, which
  puts the old stretch between 46 and 64 seconds there, across the limit,
  though the run with the slowest timing passed. The root `vitest.config.ts`
  sets `testTimeout` and `hookTimeout` to 15 seconds and is type-checked
  through `tsconfig.vitest.json`, because vitest loads a misspelled key in
  silence, and `root-vitest-config.test.ts` reads the limit back. Open: (1)
  One loop that never yields is still one stretch. The wake-witness test runs
  two loops, one for each generated case list and each on its own fixture. The
  test takes 16 to 22 seconds on CI, and its longer loop was one stretch of
  15.1 seconds here. If it grows, build a fixture for each chunk of cases, or
  split the test, which needs its registered mutations re-aimed by name.
  Measured again on 2026-09-18, after child tasks and sagas landed: the libSQL
  test took 10.4 to 21.3 seconds across seven CI runs, so it has not grown and
  nothing changes. (2) Closed. `verify:fuzz:deep` set no `FUZZ_BATCHES`, so
  each shard file was one test of 3,125 walks. One batch of 782 walks took 286
  seconds on the development host, 0.37 seconds a walk where the review's
  verifier had measured 0.266, so a shard needs about 1,140 seconds, and run as
  the script stood the shard timed out at its 600 second budget. The obvious
  repair hid a second defect: the shard runner read an unset `FUZZ_BATCH_INDEX`
  as batch 0, so a run given `FUZZ_BATCHES` alone walked one batch of its seeds
  and reported a green shard. A process given a batch count and no index now
  runs every batch, each as its own test with its own budget, and the hosted
  nightly, which names its batch, is unchanged. The first tests of that change
  called its pure helper only, so the line that reads the index could go back
  to its old form with every test and every registered mutation green. A case
  now runs one real shard file in a child process with a batch count of 2 and
  no index and requires both batches, and a registered mutation holds that
  line. An empty index, which `Number` reads as 0, is refused as an empty count
  already was. The script sets `FUZZ_BATCHES=8`: one shard file ran as eight
  tests of 390 or 391 walks that took 140 to 144 seconds each and 1,136 seconds
  in all, and `nightly-fuzz-plan.test.ts` holds that the eight batches of every
  shard cover the 100,000 seeds exactly once. It still runs in no gate.
  (3) Not explained: three of PR
  #42's last four runs hit the error and none of eleven other runs did, on a
  branch whose one executed change finishes in the first ten seconds. (4)
  Eighteen files under test directories open a libSQL database through
  `openTestDb` and not through the fixture factory, four of them in the
  conformance package, and get no yield. They are small today. The yield
  cannot move into `openTestDb`, which lives in `packages/store-libsql/src`,
  where the determinism lint bans timers. Trigger: one of them grows into a
  stretch the fixture's yield would have split, or the error returns on a file
  that opens its database that way. The review rounds are
  `postmortems/verify-event-loop-yield-review.md` and
  `postmortems/verify-fixture-yield-review.md`.
  Time limits, measured on 2026-09-18 from seven CI `verify` logs, four of main
  and three of the PR3.4 branch, one of them on a runner about 1.6 times slower
  than main's slowest, and from fourteen `conformance-mysql` logs, because
  MySQL's tests run in that job under the same limits. A per-test limit is set
  against the slowest CI runner observed, not against a local figure, and a
  test whose worst case passes half its limit gets a new one. Only two kinds of
  test ever ran longer than 45 seconds in either job. The five PostgreSQL
  fault-matrix ownership tests took 106 to 120 seconds on the slow runner and
  their MySQL counterparts at most 59.2, and PR3.4 moved their limit from 120
  to 300. The PostgreSQL wake-witness conformance test took 37.9 to 58.8
  seconds on main's runs and 96.9 on the slow runner under a limit of 120,
  which is now 300, and the MySQL one took 30.6 to 44.9. It stays a numeric
  literal in the call, because the formatter re-indents a test body whose limit
  is a named constant, and registered mutations find their text in test bodies.
  Every other explicit limit of 60 seconds or more in the conformance package
  is far from its worst case and is unchanged: the fuzz regression walk 0.7
  seconds of 120, the losing sweeper regression 6.6 of 60, the two PostgreSQL
  lock-order tests 2.0 and 1.6 of 60, and the four PostgreSQL terminal-lock
  tests 5.2 of 120, 0.7 of 60, 0.7 of 60, and 1.4 of 120. `verify` and
  `base-gate` were the two CI jobs with no `timeout-minutes`, so a hung run
  could hold a runner for the six hour default. Over the last twelve pull
  request runs `verify` took 1,096 to 1,767 seconds and `base-gate` 187 to 316,
  and their limits are now 90 and 20 minutes, each at least three times its
  slowest run, the margin the per-test limits have.
  PR4.6 raised three limits by that rule. Three times a recorded 1,767 s plus
  PR4.4c's projected 21 s is 5,364 of the 5,400 seconds that 90 minutes hold.
  PR4.6 adds about 17 ms to each fresh PostgreSQL fixture of a run, 3,342 of
  them when it was measured: about a minute there and about two on CI's
  slowest runner, which takes three times the slowest run to about 5,720
  seconds. `verify`'s
  limit is now 120 minutes, which holds the rule until its slowest run reaches
  2,400 seconds. `mutations` had a limit of 60 minutes and no arithmetic on
  record: over its last 38 successful runs it took 988 to 1,754 seconds, so
  three times its slowest is 5,262 seconds where the limit held 3,600, and its
  limit is 120 minutes as well. `conformance-mysql` took 356 to 630 seconds
  over the same runs, three times which is 1,890 seconds where 30 minutes hold
  1,800, and PR4.6's empty version adds about 4 ms to each of its fixtures. Its
  limit is 45 minutes. `base-gate` at 342 seconds and `tla` at 463 hold the
  rule under their limits of 20 and 30 minutes. A limit is not latency: no job
  runs longer for it, and a job that hangs holds its runner longer before it
  is stopped.

- **PR3.14 keyed generated follow-ons**: on libSQL, eleven shipped writes
  scanned the table they wrote: the task update of claim, activate,
  defer-launch, reschedule, suspend, await-event, complete, fail, and both
  sweeps, and the runs update of cancel-task. A generated follow-on over a
  queue-scoped relation may bind its queue, as the wake's task follow-on
  already did, and fourteen call sites in each store gave it none, so the
  source was correlated to the written table on the queue, and SQLite cannot
  drive a write from a correlated subquery. Each call site now binds the queue
  its method was given. The fence reaches the same rows through the same
  stamp, no tree rule changed, no registered mutation's find text moved, and
  the three corpus files are regenerated. Two follow-ons that are handed the
  key of the one row they write also name it on the written side, the
  cancellation's task and the await's run, because beside a bound queue and a
  state SQLite prefers the (queue, state) index to the key. One `complete` on
  libSQL, median of 7, beside tasks of its own queue:

  | Tasks | Correlated | Queue bound |
  |---|---|---|
  | 2,000 | 5.4 ms | 5.0 ms |
  | 10,000 | 8.9 ms | 4.1 ms |
  | 40,000 | 21.7 ms | 3.7 ms |
  | 100,000 | 43.4 ms | 3.6 ms |

  The child-task work measured the correlated form on main at 2, 5, 20, and
  61 ms. PostgreSQL was keyed and is keyed: all 16 task updates plan with an
  `Index Cond` on `tasks_pkey`, and a plan test in `store-postgres` holds that
  for the shipped statements. MySQL was keyed too, measured with rows in the
  table: beside 4,000 tasks claim walked 54 rows, activate 14, and complete
  27 with the queue unbound, and a plan test now holds those three batches.
  The PostgreSQL fault matrix took 212 s before and 209 s after, which is
  flat. `store-libsql`'s plan pins recover every UPDATE and DELETE of thirteen
  labels from the real operations and refuse a scan of the written table.
  This PR merges after PR3.4 and PR3.9e part 3c. Both regenerate the corpus
  and touch these call sites, so the rebase regenerates the corpus and binds
  the queue in part 3c's `completeTaskMirror` too.
  - Promoted to PR3.14b below: the statements of `claim` that read the running
    runs of their queue. This bullet counted three, all through `runs_poll`.
    There are four, the receipt read ranges over `runs_lease`, and PostgreSQL
    and MySQL read the same backlog.
- **PR3.14b the claim's reads of the running runs of its queue**: DONE. Four
  statements of `claim` read every running run of the claim's queue, and an idle
  tick paid as a claiming one did. It was measured before anything was designed,
  on a file database for libSQL and on servers of the measurement's own for
  PostgreSQL 17 and MySQL 8.4, analyzed after the load: one claim of limit 1
  that takes one due run, and one that finds nothing due, the median of 7 after
  a warm pass, beside N running runs of the queue that other tokens hold, each
  cloned with its own task, token and stamp from one run the real operations
  claimed and activated. Milliseconds, a claim that takes a run and then an idle
  claim:

  | Running runs | libSQL | PostgreSQL | MySQL, default 128 MB pool | MySQL, 2 GB pool |
  |---|---|---|---|---|
  | 8 | 5.7, 5.3 | 8.3, 6.1 | 5.2, 4.7 | |
  | 100 | 5.2, 4.7 | 7.5, 5.9 | 5.0, 4.0 | |
  | 1,000 | 6.5, 5.3 | 8.1, 6.2 | 5.2, 4.6 | |
  | 10,000 | 21.7, 15.2 | 12.0, 8.1 | 33.4, 32.5 | 40.3, 37.2 |
  | 40,000 | 80.2, 49.8 | 28.3, 16.8 | 638.3, 635.2 | 138.1, 134.7 |
  | 100,000 | 200.2, 124.1 | 69.5, 30.9 | 1,631.9, 1,625.9 | 404.0, 374.2 |

  `activate`, the keyed control, stayed at 2.5 to 3.0 ms on libSQL, 4.6 to 5.6
  on PostgreSQL and 2.5 to 4.0 on MySQL at every size, and PostgreSQL beside
  200,000 completed runs as well read the same, 17.6 ms at 10,000 and 72.3 at
  100,000. libSQL's plans are the same at 8 and at 100,000 running runs, and
  were read under the binds a real claim sent, because SQLite plans from bound
  values. The held guard of the compare-and-set walks `runs_poll` by queue and
  state, and is not evaluated when no run is due. The task follow-on walks it
  twice when a run was taken, for its keys and for the instant it copies. The
  delete of timed-out waits walks it once. The receipt read does not: it ranges
  over `runs_lease`, every unexpired lease of the queue, and filters on the
  token. Each statement alone at 100,000 took 38.0, 77.0, 36.8 and 40.0 ms. So
  there are four statements and five reads, where the option under PR3.14
  counted three statements. On PostgreSQL the held guard, the follow-on twice,
  and the receipt read each discarded every running run, 12.1, 35.2 and 13.8 ms
  at 100,000. Its delete is driven from `waits` while that table is empty and
  from the running runs once it holds rows, so beside 100,000 parked waits a
  claim took 8.2 and 8.9 ms in two rounds against 7.6 and 8.2 beside none, about
  8 percent more in each round and inside the noise between rounds, and the
  delete became a fifth read of the same backlog. On MySQL the follow-on and the
  delete have found their runs by the statement stamp since version 8, 9 and 3
  rows walked, and the held guard and the receipt read each walked every running
  run, N + 12 and N + 13 rows, idle ticks included. Its cliff between 10,000 and
  40,000 is the server's default buffer pool.

  What a realistic ceiling is, as arithmetic over measured unit costs and not a
  loaded system. A running run is a worker pass in flight: it holds a lease and
  heartbeats at half of it, and sleeping and awaiting tasks are not running.
  Each costs the scheduler a claim, an activate, an ending write and a heartbeat
  every half lease, and libSQL has one writer. With a flat claim of 5.5 ms, an
  activate of 2.8, an ending write of 3.6 and a heartbeat taken as 2.8, which
  was not measured, a 60 second lease fills that writer at about 3,400 running
  runs of one-minute tasks and 8,800 of ten-minute tasks. With the walk those
  are about 2,700 and 7,300, where a claim cost 10 to 19 ms and the walk was a
  fifth of all writer time, and with a five-minute lease and ten-minute tasks
  the walk halved what was reachable, about 12,700 against 26,000. So the
  ceiling is a few thousand running runs on libSQL with 10,000 as the top, and
  10,000 or more on the servers. At 1,000 the walk cost about 1 ms on libSQL and
  nothing measurable on the servers. At 10,000 it cost 16 ms of the one writer
  on every claim and 10 on every idle tick, and MySQL's default pool put a cliff
  just above that, inside a write transaction. That is not small. Recording the
  table and no more would have needed a stated ceiling of about 1,000 running
  runs that nothing enforces, and the key is cheap, so the statements are keyed.

  Schema version 9 is an index and nothing else, `runs_held`: `(queue,
  claimed_by)` over the running rows on libSQL and PostgreSQL, and `(queue,
  claimed_by(255), state)` on MySQL. The held guard and the receipt read already
  named the queue, the state and the token. The two follow-ons now name the
  token beside the stamp, which narrows nothing and is there for the planner,
  and libSQL's receipt read writes its bounds check on the lease expiry with a
  unary plus, because SQLite otherwise keeps that read on `runs_lease`.
  DESIGN.md §3.2 has the reasons and the check behind each, in its item on a
  claim's reads of `runs`. An index on the stamp, which MySQL has since version
  8, was considered and not built: it keys the follow-ons only, which is three
  of libSQL's five reads and neither of MySQL's two, every stamped write of a
  run writes it, and on PostgreSQL it ends heap-only updates for them. A new
  column that only claim writes was not built because `claimed_by` already is
  one.

  Main against the change, interleaved in three rounds with a fresh database
  each, the mean of 300 calls on libSQL, 200 on PostgreSQL and 100 on MySQL. A
  claim that takes a run and then an idle claim, in ms:

  | | 1,000 before | 1,000 after | 10,000 before | 10,000 after |
  |---|---|---|---|---|
  | libSQL | 6.34, 4.95 | 4.67, 3.92 | 22.06, 14.68 | 4.60, 3.85 |
  | PostgreSQL | 7.91, 6.48 | 7.25, 6.10 | 12.67, 8.66 | 7.27, 6.18 |
  | MySQL | 6.56, 5.56 | 4.20, 3.26 | 33, 32 (medians) | 4.03, 3.17 |

  At 100,000 a claim costs 5.0 ms on libSQL and 7.2 to 7.7 on PostgreSQL, and at
  40,000 it costs 4.1 to 4.5 on MySQL, where it walks 12, 7 to 9, 3 and 3 rows
  in its four statements at every size. What the index costs the other writes,
  mean ms before and after at 10,000 running runs: activate 2.54 and 2.19,
  heartbeat 1.10 and 1.00, complete 3.52 and 3.41, reschedule 1.72 and 1.61 on
  libSQL; 4.61 and 4.62, 1.32 and 1.37, 5.06 and 5.34, 2.51 and 2.58 on
  PostgreSQL; 2.94 and 2.32, 0.83 and 0.77, 3.81 and 3.62, 1.98 and 1.88 on
  MySQL. The same call moves 5 to 7 percent from round to round, and the index's
  cost is inside that. One PostgreSQL round at 10,000 is left out of its mean,
  because every call of it was 1.7 times slower, activate included.

  The three `claim` entries of `EXCUSED_SOURCE_WALKS` are deleted with the
  table, and that pin excuses nothing. A second libSQL pin allows a claim to
  reach `runs` by a key or by the due range of its candidate legs and by nothing
  else, in all four statements. PostgreSQL's pin counts the rows every scan of
  `runs` reads beside 300 running runs, and MySQL's counts the rows each
  statement walks beside 400, with a run due and with none. Four mutations are
  registered: the token term on libSQL and on PostgreSQL, libSQL's unary plus,
  and the receipt's bounds check, which a new conformance case holds at both
  ends of its range on every dialect. A fifth holds the claim token to an
  identifier's width at `claim`. The review of this change found that
  PostgreSQL's index of the token cannot hold a row past about 2,700 bytes, so a
  claim under 3,000 characters that do not compress answered as an outage there
  and took its run on the other two, where before the index every dialect took
  it. `claim` held its token with the check it already made for its queue
  (PR3.3c's one check now holds a token at every entry that takes one),
  one shared conformance case shows all three dialects refusing such a token
  alike, the identifier surface sends an identifier past the width in the
  token's place too, and a `store-postgres` test holds the one edge that leaves:
  a database an older build left with a run still running under such a token
  fails version 9 whole, stays at version 8, and takes the version once that run
  has ended and no transaction that was open at that moment still holds a
  snapshot in that database or a transaction id of its own anywhere on the
  server, because PostgreSQL's index build also indexes a dead row version that
  an open snapshot can still see, and the building session's own snapshot
  reaches back to the server's oldest running transaction id. The test runs in a
  database of its own and holds both halves: refused while a snapshot it opens
  is open, and built, asked once, after the server's oldest running transaction
  id has passed the moment the run ended. Its first two forms each passed alone
  and failed beside other tests' transactions, which is how the gate found both
  halves of that sentence. PostgreSQL's pin parks one wait, because with `waits`
  empty the delete never reaches `runs`, and with the token term removed from
  the delete alone the pin fails by that statement's name. The registry holds
  1033.
  - Limit, measured: PostgreSQL matches the partial index to the bound state of
    the held guard and of the receipt read only when it plans with the values,
    as it does for the unnamed statements the executor sends. With the server
    set to `plan_cache_mode = force_generic_plan` those two statements fall back
    to the plan they had, and a claim beside 100,000 running runs costs 32.6 ms
    against 7.4, where it cost 64. The pin plans with real binds and cannot see
    it.
  - At this PR's merge of main, which holds the plan check (PR3.14c), its rule
    read a seek of `runs_held (queue=? AND claimed_by=?)` as a walk. Over this
    PR's statements it still faulted seven nests, in the claim's task follow-on,
    its delete and its receipt read, and its two excuses for the first two no
    longer matched, because their pattern named the old walk. So its names did
    not simply come out. Its reader's list of columns that name one entity
    gained `claimed_by`, because one token holds at most one claim's limit of
    runs, with the reason in DESIGN.md. Then its two excuses and its name for
    the receipt read among the due ranges came out, and its plan test passes
    with nothing of the claim excused. With `claimed_by` taken out of that list
    again the test fails on those seven nests, which was tried. Its option of a
    clause that refuses a lone walk in any statement had this merge as its
    trigger.
  - Option, not built, with its trigger: `taken`, the declaration of the runs a
    claim took, is a byte-identical copy in the three stores, and no mutation
    holds MySQL's copy, because the term changes no plan there. Hoisting it
    beside core's claim statement was declined here: the third copies across the
    stores have an owner, it is a store text fragment, and a hoist re-aims the
    two store-anchored mutations this PR registers. Trigger: the next change to
    `taken`.
  - Option, not built, with its trigger: a check that reads each dialect's
    catalog for every indexed text column and requires each to be declared with
    the bound on what enters it. The identifier surface holds what its table
    names, and nothing ties a column that gains an index to that table, which is
    how `runs_held` indexed a claim token that no entry held to a width: on
    PostgreSQL a btree row may not pass about 2,700 bytes, and a claim under a
    longer token answered as an outage until `claim` held its token. The same
    shape is open for any text column no entry bounds, a task name for one: with
    an index on it, a spawn under 3,000 characters that do not compress fails on
    PostgreSQL with SQLSTATE 54000 and the identifier surface passes. Every
    indexed text column a caller feeds today is an identifier held to the width.
    Trigger: the next index over a text column.
  - Option, not built, with its trigger: renaming the plan check's test `reads
    no table once for each row of a backlog, but for the claim it names`. The
    exception it names is empty since this PR, so the title is loose and not
    false. A registered verdict names that title, so the rename re-aims a base
    registry entry and needs a helper in the base gate's bridge step. Trigger:
    the next pull request that re-aims that entry for another reason.
  - Option, not built, with its trigger: `store-postgres`'s saga plan test
    judges plans over tiny tables that have no statistics, so a database-wide
    ANALYZE from any other session can flip them. Alone it passed 4 times of 4,
    and beside a database-wide ANALYZE issued ten times a second from another
    session it failed 3 times of 6. This PR's pin analyzes only the two tables
    it loads, in its own schema. Trigger: the first time that test flakes, or
    the next test that analyzes a whole database.
- **PR3.14c the plan check generated from the corpus**: `query-plans.test.ts`
  pinned the statements someone chose, and its block over writes planned the
  UPDATE and DELETE of fourteen labels listed by hand, so a read, or the SELECT
  of an INSERT, was planned only where someone chose it, as three reads were,
  and a new label's writes only if someone listed it. One scripted history of
  real operations now sends every batch the libSQL store builds, in every
  variant, recorded once for the file. Every statement of
  `conformance/corpus/libsql.json` must be one that history sent, by its exact
  text, and every label of `scripts/text-statements.json` is sent or named with
  why it is not the store's. The block over writes takes its statements from the
  same history, so its hand list is gone and it plans the writes of every label.
  Each statement is planned under the binds it was sent with, as the tree
  `EXPLAIN QUERY PLAN` returns, and every send of it is held to plan alike. A
  reader beside the test judges the loop nests of each plan: a step that runs
  once for each row of another must be keyed, and every step it runs once for
  each row of must be keyed or a due range. DESIGN.md §3.2 has the reading, the
  two declared lists of column names, why a due range may drive, what the rule
  cannot see, each as a statement that was run, and what it refuses though it is
  sound. A step is judged by its constraints whatever it is named, a read of a
  subquery's rows as a read of a table is, and a plan line the reader cannot
  read or place is a fault. Two statements of `claim` broke the rule, the task
  update and the delete of expired waits, and were excused by name, for that
  walk alone, until PR3.14b keyed them. Nothing is excused now. A plan prints a
  range the same way whichever way it points and never prints a LIMIT, so every
  statement in which a due range drives another step is named with the lines
  that drive and with what bounds them, a LIMIT its text holds or a recorded
  open question. Four were: the claim's candidate legs, the two sweep scans, and
  the claim's read of the runs it took, whose range was every lease of its queue
  that had not expired, under no LIMIT. That read had no pin, and it showed that
  plan only under its real binds, because SQLite plans from bound values. Three
  are named now. All four statements of `claim` were PR3.14b's, and it has keyed
  them. The reader read its seek of `runs_held` by the claim token as a walk and
  still faulted seven nests, so the reader's list of columns that name one
  entity gained `claimed_by`, because one token holds at most one claim's limit
  of runs. Then the claim's two excuses and its name in the list of due ranges
  came out. As measured before PR3.14b: one claim of one run on libSQL, median
  of 7, on a file database, beside running runs of its queue that another worker
  holds, then each of its statements alone in a transaction that is rolled back,
  with `activate` as the keyed control:

  | Running runs | Claim | Runs update | Task update | Waits delete | Read | `activate` |
  |---|---|---|---|---|---|---|
  | 8 | 7.3 ms | 2.1 ms | 0.2 ms | 0.1 ms | 0.8 ms | 4.9 ms |
  | 10,008 | 25.5 ms | 5.8 ms | 4.2 ms | 3.8 ms | 4.6 ms | 5.9 ms |
  | 100,008 | 206.9 ms | 38.2 ms | 41.0 ms | 39.1 ms | 40.9 ms | 4.6 ms |

  One registered mutation owns the red: the sweep's read of expired leases,
  joined to its task by the queue alone, scans `tasks` once for each lease it
  reads. It fails the nest check by name and passes every older pin of the file,
  the pin of that same read among them.
  - Promoted to PR3.14d below: a clause that refuses a walk in any statement,
    alone or not, which replaces the two pins over writes.
  - Option, not a deferral of this PR: the same generated check on PostgreSQL
    and MySQL, whose plan tests hold chosen statements. Each needs its own
    reading of its own plan format, and MySQL's test already measures rows
    walked from inside the batch, which a plan cannot give. Its trigger is a
    statement found to walk on a server that those chosen pins do not hold.
  - Option, not a deferral of this PR: one history for the corpus generator and
    this check. `sql-corpus.test.ts` scripts the same operations to record the
    corpus, in another package, so a new label or variant is scripted twice, and
    each test fails until it is. One history over the store's two ports, in a
    testing entry both packages can import, would serve both, and a server's
    generated check too. Its trigger is that check being built for a server, or
    the second variant that has to be scripted in both.
  - Built as PR3.14e, in its entry below: a generated surface for the plan
    reader. It measures instead of enumerating plan lines: a statement is run
    beside a backlog, and the reader is held to whether the work grew. Its
    trigger had been met by five findings of PR3.14d's first review and five of
    its second.
  - Recorded, and not planned: a statement inside a trigger is never planned.
    libSQL has three triggers. The DELETE inside the driver heartbeat's scans
    `drivers`, a table of one row for each live driver, and the two that hold
    an event's payload from schema version 10 on read no table.
- **PR3.14d the plan check refuses a walk in any statement**: the nest rule
  judges a step against the steps that drive it and the steps it drives, so a
  step that walks a table alone was no fault. A read, or the SELECT of an
  INSERT, that walked `runs` by queue and state passed every plan test, and in
  an UPDATE or a DELETE only two pins over writes refused it. The reader now
  refuses a walk where it stands, in every statement the libSQL store ships, of
  every kind, whether or not anything drives it or it drives anything, and the
  failure names the statement and the table. DESIGN.md §3.2 has what a walk is
  in the plan's words, why no table is excused and no list of tables is kept,
  what reads no table, and how the table is named. `meta` is read by its key in
  27 of the 129 shipped statements, so `key` joined the reader's columns that
  name one entity. With it taken out again the generated check fails on exactly
  those 27 statements and on no other table, which was tried. No shipped
  statement was refused when the clause first ran over the base, and every
  statement reads as it did. The red came first, as one test that failed by
  name: five statements of one step each, a read under a generated alias, the
  SELECT of an INSERT, an UPDATE, a DELETE and a read under a bare alias, each
  read as no fault through the helper the generated check reads every shipped
  statement through. The two pins over writes are deleted, with the list of
  keys they kept for three tables. What each was written against is caught by
  the clause by name, which was run with both still in place. With the wake's
  task update correlated to its source on the queue the first pin failed, and
  the generated check named `[complete#5] SCAN tasks :: is a walk of tasks`.
  With the wake's sources found by queue and state the second pin failed, and
  the generated check named `[complete#7] SEARCH f USING INDEX runs_poll
  (queue=? AND state=?) :: is a walk of runs`. No registered mutation named
  either pin. The pins also refused writes that are no walk. Two such writes are
  held now by two lines the reader gained over a write, as properties of the
  plan and with no list: an UPDATE or a DELETE whose own select has no step over
  the table it writes, which is how a DELETE with no WHERE plans, and a due
  range over that table among the steps of its own select, because a write
  carries no LIMIT. Their red was one test that failed by name on both. The
  reader refuses a statement whose first word does not say its kind and a write
  whose table it cannot name, so the two lines cannot hold nothing: with its
  pattern bent so that it reads no write, the generated check names every one of
  the 82 shipped writes, which was tried. A write hidden behind a comment read
  as no fault until then, and its red came first. An UPDATE's conflict clause
  and a table's schema are read, and their red came first too. Each of the four
  conditions of the two lines has a case that fails by name with the condition
  deleted alone, which was tried. What else the pins refused passes now, and
  each is run: a write by another entity's key, which is accepted because it is
  bounded by that entity's rows as a keyed read is, and four false negatives, a
  write that tests an entity column for NULL and three writes whose FROM item
  shares the written table's name or alias. DESIGN.md lists what else the clause
  cannot see, each run: a due range that stands alone is named by nothing but
  among the steps of a write's own select, a test for NULL prints as an equality
  and reads as keyed, a table aliased to the name of a body of its own select is
  never judged, a table aliased to what a plan prints for the rows of a VALUES
  reads as those rows, a statement sent with binds the history never sends is
  not planned under them, the check plans on a database with no statistics, and
  the DELETE inside the driver heartbeat's trigger, which the reader refuses
  when it is planned by hand from the trigger's own text, is never planned. The
  clause also refuses sound shapes: the drivers of one queue found by the queue
  alone and a MIN over an index prefix, because a plan carries no row counts,
  and a statement whose first word is none of the kinds the reader knows, as a
  comment, a VALUES and a PRAGMA are, and a WITH whose text holds the word
  update or delete, because the reader cannot tell what it writes. A case holds
  `key` to `meta` alone, by reading every table's columns and `meta`'s primary
  key from the migrated schema.
  Two registered mutations own the clause, one in a read and one in the SELECT
  of an INSERT, the lease-fenced checkpoint write. Each finds its run by a
  comparison no index serves and returns what it returned. Before the clause,
  every test of the plan file that reads a plan passed with either in place, and
  the one failure was the inventory's tie to the corpus, which fails for any
  change to a shipped statement's text and reads no plan. With the clause each
  fails the generated check by name. Six labels send the checkpoint write, and
  bent under all six it also fails the older pin over the batches a saga
  touches, under three of them, so the mutation bends the lease-fenced write
  alone, which that pin plans and does not judge: it exempts the write's label.
  - Option, not a deferral of this PR: name every due range, the one that stands
    alone too. The list of names holds a due range only where it drives another
    step, so one that stands alone under no LIMIT, or that points away from what
    is due, is no fault, unless it is among the steps of a write's own select
    over the table the write writes, where the reader refuses it. The reader
    would report every due range, and the list would name the next-wake read's
    four legs, each bounded by its MIN, beside the three statements it names
    now. No check reports its trigger, which is a person's finding: a shipped
    statement found, by a review or by a measurement, to range over what is due
    under no bound.
  - Option, not a deferral of this PR: the suite timeout child that
    `lint-selftest.py` runs can fail because the machine is slow, in two ways,
    and this pull request changes neither. The self-test holds it to a 1.5 s
    completion watchdog, which times the machine as well as the child. In forty
    runs alone, two sets of twenty over the two modes the self-test runs it in,
    its production mode took 1.06 to 1.21 s on this machine, the base and this
    branch alike, at load averages near 23 and near 37, and one run in another
    session took 1.619 s at a load near 20. About a quarter of a second of it is
    CPU time, and the rest is time it spends waiting, so if only its CPU time
    doubled it would take about 1.35 s. In this branch's gate list it tripped,
    at a load average of 36 to 47 while three other gate runs shared the
    machine, and the self-test passed when it was run again alone. The child
    can also fail on its
    verifiers' 0.1 s deadline: the SIGTERM sent at that deadline can land before
    the descendant's first act, which is to ignore SIGTERM, and so before it
    writes the process id record the child checks. CI's verify job runs it on
    every pull request. Its trigger is the watchdog seen tripping on CI, and
    then the margin is measured on CI's runners before the watchdog moves.
  - Option, not a deferral of this PR: read the kind of a statement and the
    table a write writes from its EXPLAIN bytecode, where they are the program's
    own, and not from the statement's first words. Every sound write the two
    lines over a write refused with wrong words came from reading the text, as
    did the write a comment hid from them: a conflict clause, a schema, a
    comment and a WITH. Its trigger is the next write the text misreads.
  - Option, not a deferral of this PR: before a check is deleted for one that
    replaces it, run the deleted check's own code and its replacement over the
    same statements, and list every statement the old refused and the new
    passes. The two pins over writes were deleted on an argument from what they
    were written against, and the writes they refused that pass now were found
    by the reviews, which ran the pins' own code by hand. Its trigger is the
    next check deleted for a replacement.
- **PR3.14e the plan reader against a measured backlog**: `readNests` in
  `plan-nests.ts` judges the text of `EXPLAIN QUERY PLAN`, and every finding
  against it in PR3.14c and PR3.14d was a plan shape or a statement spelling it
  read wrongly, found by a reviewer and by no test. `plan-oracle.ts` asks the
  database instead. A backlog is every row of every table copied again with
  fresh identifying columns and every other column kept, so a statement that
  finds rows by anything but an identity finds each copy. A statement is run in
  a rolled-back transaction beside four copies and beside sixteen, after the
  statements of its batch that ran before it, and it did more work if its
  virtual machine steps (`sqlite_stmt`) or the rows it wrote grew: rows for a
  write, because a DELETE with no WHERE takes SQLite's truncate path and is one
  step whatever the table holds. `plan-history.ts` holds the scripted history
  `query-plans.test.ts` used to hold, and takes a hook that is called before
  each batch, which the surface uses to snapshot the database the batch found.
  `plan-reader-surface.test.ts` holds four properties over the 129 statements
  the store ships and three variations of each: the statement in a database
  without one of the eight indexes it may use, which reshapes plans into scans;
  each of the 82 writes without its WHERE, of which 79 run (three break a
  constraint of their table and are skipped by that reason alone); and each
  statement in the spellings a write can take. No statement the measurement saw
  grow is passed unless a due range drives it, and a due range is what the
  reader already reports and `query-plans.test.ts` names line for line. Over the
  shipped database the reader refuses exactly the statements that grew, in both
  directions, and only the sweep's scan grew there, apart from the driver
  heartbeat, whose trigger's walk of `drivers` grows and no plan of the insert
  shows, which the test holds apart in every variation. Every table a snapshot
  holds no row of is given one, so no probe runs beside an empty table. Every
  spelling is judged as its
  statement is: a schema, a quoted schema, a conflict clause, the table's name
  quoted or bare, and blank space first. A comment first is refused whatever the
  statement, because the reader tells a kind by the first word, and the surface
  holds that a comment never turns a refusal into a pass. Floors: every kind of
  statement has a variation that grew and one that did not, the measurement is
  shown to tell a scan of `runs` from a keyed read and to see a DELETE with no
  WHERE, and every kind of plan line the reader tells apart is reached but three
  (an INTERSECT or EXCEPT, a MATERIALIZE body, a seek through an automatic
  index), which are named. Measured here: 1,236 variation runs (129 shipped, 1,028
  without an index, 79 without a WHERE), 56 of the runs without an index grew and
  all 79 without a WHERE did, and the file takes about 15 s. The surface also holds
  that the backlog's identifying columns contain every entity column of the
  reader but `key`, that a shipped write has no bind after its WHERE clause and
  no `?` in a literal, that exactly three writes skip for a constraint, and that
  a comment-first spelling is refused for hiding the first word. Two older tests are deleted because the surface fails by name
  under the same bugs: that a comment hides a write's kind, and that a write is
  read whatever its conflict clause or schema, both run under a bent reader and
  under the surface. The rest of `query-plans.test.ts` stays. Its cases over
  the plan-line kinds no plan here holds, its wording of a fault and of a table's
  name, and its false negatives (each a statement the reader is known to pass)
  are not something a measurement of shipped statements can replace.
  - Recorded, and not planned: the measurement is blind where a statement never
    reaches its probe in the database it ran in. Of the 26 variations the reader
    refuses that did not grow, each was run in the state its batch found, and a
    scan inside a probe that ran for no row costs nothing. That direction is not
    held, and only the shipped database is held both ways.
  - Recorded, and not measured: the reader counts an equality on `claimed_by` as
    one claim's rows because one token holds at most one claim's limit of runs,
    and the backlog makes `claimed_by` fresh on every copy. Both sides assume the
    rule, and no measurement checks it, so the surface cannot see a claim that
    holds more runs than its limit. The two lists are held to each other. Its
    trigger is a claim that can hold more than its limit.
  - Recorded, and not detected: `plan-nests.ts` reads a leg of a multi-index OR
    against its drivers and an automatic index as a walk, and each is held by a
    hand case in `query-plans.test.ts` that no shipped plan reaches. The surface
    cannot fail for either, which is the false negative of its own reach.
  - Option, not a deferral of this PR: a synthetic surface for the three plan-line
    kinds no shipped statement produces, each as the driver and the driven step.
    Its trigger is a shipped statement or a variation that reaches one, which
    the test's list of unreached kinds fails on, or the next finding against the
    reader in one of them.
- **PR3.5 simplification sweep**: DONE. The findings recorded in
  SIMPLIFY-BACKLOG.md were re-audited against `main` at `06bba58`. Every finding
  landed or was rejected with a reason below, and PR3.5c deleted that file. It
  landed as three stacked PRs, #25 to #27:
  - **PR3.5a:** core, driver, and SDK shapes, plus stale spec and script
    comments, and this milestone record.
  - **PR3.5b:** the successor's parent-taken columns defined once in core, a
    single cancellation-deadline bind, the spawn winner's redundant tiebreak
    removed, `mapLimit` and `clampLimit` hoisted into core, and one core decoder,
    `decodeTaskResult`, that refuses a task row whose outcome contradicts its
    state. Both stores and the dogfood status command decode through it,
    `scripts/outcome-lint.py` refuses a second decoder, and an engine invariant
    checks every snapshot against it.
  - **PR3.5c:** the conformance and fuzz helpers. One scenario module holds a
    single-row read that runs in read mode, a fixture opener that always closes
    its fixture and keeps the scenario's failure when closing also fails, and
    claim, claim-and-activate, and owner-bound transition helpers that take the
    store and queue they act on. The suite and the fuzz walk use them, seeded
    worlds start inside one helper, single-run tests use the default fixture, the
    fuzz walk counts lease-holding transitions through one helper, and
    SIMPLIFY-BACKLOG.md is deleted.
  - Rejected: deleting the `WakeSignals` port. It has no implementation, but it
    is exported from the published `@durablerun/core` barrel, so deleting it
    breaks consumers that import the type. Removing a published export belongs
    in a deliberate API change, not a behavior-preserving sweep.
  - Rejected: unifying core `WakeSignals` with the driver's `WakeRequest` and
    `WakeScheduler`. All three are published exports, so unifying them changes
    published interfaces, which belongs in a deliberate API change.
  - Rejected: a `TaskResult` discriminated union. Every consumer that reads
    `completedPayloadJson` without narrowing on state stops compiling, including
    the published example, so the stores refuse impossible rows instead.
  - Rejected: wrappers for the owner `EXISTS` guard and the terminal-or-sole-live
    guard. Their predicates already have single definitions in `fragments.ts`,
    enforced by the fragment lint; the SQL around them differs at every site, and a
    wrapper would move 24 mutation-registered guard texts behind interpolation.
  - Rejected: a stamped-fence helper. Each site is already one `b.fence(...)`
    expression, so a helper would rename it without removing a second copy.
  - Rejected: hoisting the persisted-row decoders into core. They are identical in
    both stores, but `persistedRowInteger` owns a type-level mutant bound to the
    libSQL typecheck project; moving it needs a typecheck project the mutation
    registry does not have, a registry-wide change that requires the full audit.
  - Rejected: naming `sweepClaimTimeout`'s live-owner and terminal-owner split the
    way `sweepLostLaunch` does. Its live arm also carries the infra-retry headroom
    condition, so the named fragments would need a parameter for it, and four
    registered guard mutations match the split's current text.
  - Rejected: a core record of the runs columns a successor sets for itself. Its
    only consumer would be one conformance case, so DESIGN.md §3.8 states the list
    and that case classifies every runs column.
  - Rejected: reading the refusal case's rows concurrently. Sequential reads keep
    the first refusal message deterministic.
  - Rejected: requiring each poison-matrix case to fire exactly the conditions it
    covers. Measured on this branch, 13 cases also fire closely related
    conditions, such as a counter bound beside a negative generation, so the
    check needs a reclassification of the poison inventory, which is not a store
    simplification. The two cases that fired an outcome condition now carry a
    consistent outcome instead.
  - Rejected: removing `retryDelaySeconds`. It is a working function in the
    published `@durablerun/core` barrel, so deleting it breaks consumers
    rather than simplifying the engine.
  - Rejected: removing the single-valued `waits.status` and
    `checkpoints.status` columns. It needs a schema migration, and the poison
    matrix writes `delivered` wait rows that the status filters must keep
    excluding, so it is not a behavior-preserving simplification.
  - Rejected: opening the host binaries' database through `openTestDb`. They
    are real processes and must not inherit test-helper defaults.
  - Rejected: opening `replay-equivalence.test.ts`'s database through
    `openTestDb`. Its own `try`/`finally` closes the database even when
    migration throws.
  - Rejected: moving the time-boundary suite's claim and activation helpers, and
    the make-then-close fixture sites in the time-boundary, schema-admin, poison
    matrix, fault matrix, and store conformance suites, onto the scenario module.
    The schema-admin, fault matrix, and store conformance sites close their
    fixture in `finally`, so there the change would alter only which error a
    double failure reports. The time-boundary `fixtureAt` sets the fake clock
    before its caller's `try`, so a failing clock write leaks that fixture, and
    the poison matrix closes a prepared fixture in `catch` and hands it to
    callers that close it in `finally`, a shape `withFixture` does not fit. 59
    registered mutations own verdict markers in `time-boundaries.ts` alone, and
    every one would join this PR's mutation closure.
  - Rejected: passing a claimed run to the port's `awaitEvent` and
    `setCheckpoint` in place of three identifiers. That changes published port
    signatures, which belongs in a deliberate API change, and the owner-bound
    helpers already remove the repeated arguments from the tests.
- **PR3.5d the published-surface check reads declarations**: DONE. PR3.5a's
  check, `scripts/package-surface.mjs`, compared the names each published entry
  point exports with the v0.1.0-alpha.1 release, and its postmortem recorded
  what that misses: with `completedPayloadJson` deleted from `TaskResult` the
  check exited 0. PR3.9e part 3b then made that kind of break for real.
  `FencedBatch` lost the methods `cas`, `casMany`, `followOn`, `tail`, and
  `openTail`, its constructor requires `tree`, and the check saw the four
  withdrawn names and nothing else. The snapshot now holds every released
  name's declarations as the compiler API prints them from the release
  tarballs, whose sha256 it records: the lines of the name's own declarations
  without their comments, then those of every name they reach inside the packed
  packages that the release did not export, because a consumer's compiler reads
  through such a name. A class's private members are left out, and one line
  says that the class has some. A private constructor stays, because it says
  that a consumer cannot construct the class. A value that is exported as a
  type only says so in one line: a consumer's compiler is asked, through a
  module for each entry point that exists only in the check and uses every
  exported name as a value. A whole module exported as a namespace has no shape
  and is refused by name. The check does not judge whether a difference breaks
  a consumer. Any difference in a released name's lines is refused unless the
  snapshot's `changed` table lists the name. An entry has a `reason` and a
  `declarationSha256`, the sha256 of the declaration as it is now. The check
  requires that the reason is not blank, that the name was released, is not
  also withdrawn, and differs from the release, and that the recorded sha256 is
  the packed declaration's, so a second change to a listed name is refused
  until its entry is edited. What the reason says is a convention that review
  holds: why the declaration changed, with the pull request, and what a
  consumer does about it. A refusal names the snapshot file and where in it the
  entry goes. Twenty-two released names differ on main, each traced to the pull
  request that changed it, and the table lists them.
  `--write <release> <tarball-dir> <snapshot>` writes the snapshot of the next
  release, laid out by the repository's formatter from whatever directory the
  command is given in. Over a snapshot of the same release it keeps both tables
  and refuses a tarball whose sha256 differs, a tarball the snapshot does not
  record, and a directory that lacks a recorded one. `--packed` prints the
  packed shapes as the check reads them. `package-smoke.sh` holds twenty-one
  controls. Fifteen are of the check. Six are of `--write`: its five refusals,
  and a snapshot written from the packed tarballs by a command given in another
  directory, which must be the formatter's layout and must pass the check with
  nothing withdrawn and nothing changed. A control that needs an entry that
  holds builds it, and the eight that borrow `Checkpoint`, `UserName` or
  `systemClock` start from a copy of the snapshot in which those names are
  declared as they are packed now. So the controls pass on the empty tables of
  a new release, and after a real, listed change to a name they borrow. Each of
  the check's twelve refusals and of the five of `--write`, the line that marks
  a value exported as a type only, and the formatter's directory was deleted in
  a copy of the script, and the control that owns it went red. Two controls are
  the historical false negative from both sides: a copy of the packed packages
  in which `Checkpoint` lost a member, and a snapshot in which that member was
  declared another way. What the check does not see: a declaration that refers
  to a dependency's type changes with the dependency, whose declarations are
  not packed; a private member's name, which a consumer's subclass can collide
  with; and a `declare global` block added to an entry point, which belongs to
  no exported name. Two things are refused until they are listed although a
  consumer sees no difference, because the comparison is of printed lines: a
  rewrite that means the same, an interface turned into an equal type alias for
  one, and a withdrawn name that another released name still reaches, whose
  declaration then joins that name's shape.
  - An option, not built: show what changed since an entry was written. For a
    name that is already listed, the refusal prints the whole difference
    against the release, 70 lines for `FencedBatch` today, so an author who
    changes it again cannot see the new part. An entry that also recorded the
    listed lines would let the refusal print the difference against them.
    Trigger: a second change to a listed name whose author or reviewer has to
    work out by hand what the new part is.

## Phase 4 — dialect matrix

- **PR4.1 suite extraction hardening**: conformance runs from a store factory
  matrix; purge accidental turso-isms.
  From PR3.6, because each is only decidable with a second dialect in hand:
  - **Postgres double-claim**: `casMany` guarantees a win rule, not a
    concurrency semantics; store-pg needs `FOR UPDATE SKIP LOCKED` and a
    conformance scenario before it is DONE.
  - **Closed lock preludes**: a batch passes only a lock's typed coordinates
    to the executor before the fenced SQL, from `lockClaim` or from the event a
    statement names as its lock where core defines it (`FencedBatch.lockEvent`
    until PR3.3b). A prelude accepts no SQL and contributes no result slot, so
    the new dialect can acquire its transaction lock without opening an
    unfenced-write escape.
  - **MySQL cannot derive the winner from row counts alone** — no targeted
    `ON CONFLICT`; the `SqlResult` normalization contract must state
    matched-not-changed semantics.
  From PR3.7:
  - **Migration-version conformance**: the sixth indivisible `schema-admin`
    surface lifts PR3.7's libSQL schema gate into the shared admin contract.
    Every dialect must accept only the canonical
    nonnegative safe base-10 representation, require exact equality with the
    binary's current version, and classify an actually absent metadata table
    at the dialect boundary without allowing stored error-like text or an
    unrelated read failure to impersonate a fresh database.
  - **Temporal schema enrollment for each new dialect**: the 23-field temporal
    contract, conditions, snapshots, and corruption witnesses are
    dialect-neutral. The shared schema/admin runner now checks the combined
    31-field durable integer inventory; each fixture supplies only its native
    catalog projection (`PRAGMA table_info` for libSQL). No dialect may declare
    itself conformant without exact 64-bit numeric encoding and nullability.

- **PR4.2 store-postgres**: native executor/schema, `SKIP LOCKED` claim, closed
  event and same-token claim lock preludes, and the identical six-surface
  conformance suite against PostgreSQL 17. Upstream Absurd oracle parity
  remains deferred, and no milestone of this plan schedules it.
- **PR4.3 store-mysql**: `packages/store-mysql` passes the identical
  six-surface conformance suite against MySQL 8.4, in its own CI job,
  `conformance-mysql`, beside `verify`. READ COMMITTED, BIGINT epoch-ms, one
  transaction for each transition. Every shared statement tree and every
  labeled batch runs from the same tree: the portability survey found no
  statement that needed a change to a tree or to the checker. What MySQL makes
  a store do is in DESIGN.md §3.4, each item measured on a real server. Three
  changes reached the shared conformance package, none of them to a scenario:
  the two raw writes to the version table became the fixture's, because `key`
  is a reserved word MySQL must quote and MySQL cannot make a TEXT column a
  primary key; the corpus test matches either identifier quote; and
  `DURABLERUN_CONFORMANCE_DIALECTS` narrows a run to the servers it has,
  failing on an unknown or empty list, which
  `packages/conformance/bin/dialect-conformance.sh` checks again from the
  reporter's record. Open: (1) Closed by PR4.5. MySQL bounded an indexed
  identifier at 255 characters and the other dialects did not, so the same long
  queue or event name was accepted there and refused here. The width is now a
  rule of core that every dialect holds. (2) The stored-JSON guards cannot refuse a repeated
  key on MySQL. The guard and the decoder read the same member, so nothing is
  decoded that was not checked. (3) A claim leg can lock up to the limit in
  runs the merged order leaves out, which other claimers skip until that claim
  commits. (4) Closed by PR3.1d for a column that changes. Version 1 holds the
  whole schema because MySQL DDL cannot roll back. Version 6, the `runs_woken`
  index that child tasks read through, is the first statement after version 1:
  it is chosen from the catalog and prepared, which is safe to repeat. Version
  10 is the first that alters a table, and makes a column NOT NULL through the
  same form, guarded by what the catalog says of the column. A column that is
  ADDED still has no form here, because no version adds one. (5) The optional
  PlanetScale smoke job is not built. (6) Child tasks and sagas are both
  ported, each in the
  entry that brought it, PR3.3 and PR3.4: the MySQL leg of the identical suite
  runs their surfaces and the fault and poison matrix cells of their labels,
  and nothing is owed.
  The review
  of this PR found eleven defects, eight of them in behaviour and one of them
  introduced by a fix, recorded in
  `postmortems/pr4.3-store-mysql-review.md`. Since it, an identifier past 255
  characters is refused before any statement is sent, whatever the excess is,
  because MySQL cuts trailing spaces past the width where it refuses any other
  excess. PR4.5 moved that refusal into core.
  - **Discharged from PR3.12:** MySQL commits each DDL statement on its own,
    so a `meta` table without its version row would be an ordinary state
    during every cold start, and isolation alone cannot hide it. The adapter
    removes the state: the bootstrap is one `CREATE TABLE … AS SELECT`
    statement, and the version read begins under READ COMMITTED, because MySQL
    refuses to read a table defined after a consistent snapshot. Measured over
    250 cold starts with six racing readers: two statements gave 765 rowless
    reads, the snapshot gave 1500 refusals, and one statement under READ
    COMMITTED gave neither. At volume: eight concurrent cold-start migrators
    converged in 3200 of 3200 runs, and the eight-migrator and lost-bootstrap
    schema/admin cases both passed in 120 repeated runs.
- **PR4.4 store-mysql follow-ups**: what the PR4.3 review found that the
  milestone of 2026-09-16 did not need, none of it a correctness hole then. The
  follow-ups milestone builds them.
  - Done in PR4.4b: the migration lock was chosen by the batch label
    (`migrate:bootstrap` or `migrate:vN`), spelled in the executor, the admin,
    and `batch-lint.py`, where the event and claim locks travel in
    `SqlBatchControl` so a wrapper cannot drop them. It travels there now, as
    the lock kind `migration`, on all three dialects, and PostgreSQL's
    coordinate replaced the `LOCK TABLE meta` statement of PR4.6 with the same
    statement in the same place. The case no test had, a version that was half
    applied and rerun through `migrate()`, is generated from the migration list
    for MySQL, and libSQL and PostgreSQL each show that a failed version leaves
    nothing behind. MySQL's `migrate()` sends everything pending as one batch.
    DESIGN.md section 3.4 rule 9 and the MySQL notes hold the rules, and exit
    test 5 above the evidence. `batch-lint.py` never checked the lock: what
    named it there was the reason text of two declared exceptions. MySQL's
    names the control now, and PostgreSQL's says what libSQL's says, because
    the lock left that statement list.
    - Option, not a deferral of this PR: the MySQL executor knows a migration
      write by its label's prefix, a match that can only refuse. It could
      recognise the statements that commit by themselves, whatever the label,
      and refuse one that runs under no migration lock. That needs a reader of
      MySQL statement text, which is a proxy of its own: a prepared DDL
      statement's text is held in a session variable, where no reader of the
      batch sees it. It would also close the path the label cannot see: DDL
      under a label that does not start with `migrate:`, in either mode. The
      trigger is the first statement that
      commits by itself sent under a label that does not start with `migrate:`.
    - Option, not a deferral of this PR: libSQL's and PostgreSQL's
      `fencedBatch` are the same function now that PostgreSQL's lock left its
      statement list: the sentinel, the version's statements, and the guarded
      advance. One definition in core would hoist two copies. The trigger is
      the next change to either.
    - Option, not a deferral of this PR: a stale MySQL plan replays every
      version that was pending when it read the version, so DESIGN.md forbids
      a version that undoes or reshapes what an earlier version's repeatable
      statement would put back. A guard statement for each version that has
      statements, matched only at the version before it, with the version's
      statements gated on it, would make a stale batch send nothing and lift
      the rule. It changes what the runner sends. The trigger is the first
      version that needs to undo or reshape what an earlier one creates.
    - Option, not a deferral of this PR: every MySQL batch is labelled with
      the last version, and an executor's error carries only the label, so a
      failure in version 1 reads as the last version's batch. Saying which
      version's statement failed needs the executor to report a statement's
      index, which changes every batch's messages, or the batch to carry more
      than it does. The trigger is the first failed migration an operator has
      to read.
    - Option, not a deferral of this PR: the rule that an executor refuses a
      lock kind it does not implement is held by two unit cases and by no
      conformance case, so a port in another language can pass the suite
      without it. libSQL ignores every lock by design, so a shared case needs
      the fixture contract to say whether a dialect implements locks.
      The trigger is a fourth dialect, or a port in another language that
      proves itself against the scenarios.
    - Option, not a deferral of this PR: `versionBatch(migration)` keeps the
      text the batch lint names, so a list is called `migration`. The base
      gate runs the base's copy of the lint, so an honest rename cannot land
      in one pull request. It can in two: first a lint that accepts both
      texts, then the rename. The trigger is the next change to that call.
    - Option, not a deferral of this PR: PostgreSQL's bootstrap names no
      migration lock, because that lock lives on the table the bootstrap
      creates. A lock that lives elsewhere, an advisory lock, would change what
      excludes what, which is spec-first work. The trigger is a bootstrap race
      that does not converge.
  - Done in PR4.4a: one read that the executor knows to be a read is sent
    alone, under the session's autocommit, where a read batch cost four round
    trips. The executor knows because core brands what its read path
    compiles, which refuses a root that is not a SELECT, and MySQL's canonical
    schema-version read is matched by its whole text. A read sent as text
    keeps the read-only transaction, and every write keeps its transaction,
    because what a transaction gives a write, its rollback when MySQL cut a
    value to fit or when its result is refused, cannot be shown from the
    statement. DESIGN.md's MySQL notes say how each part was checked.
    PostgreSQL has the same rule, where the schema-version read is text and so
    keeps its transaction. `round-trips.test.ts` in each store pins the counts
    against a server. Measured on loopback against main, medians of
    interleaved rounds on one shared machine, in microseconds a call:

    | Call | MySQL, main | MySQL | PostgreSQL, main | PostgreSQL |
    |---|---|---|---|---|
    | next-wake | 345 | 156 | 1252 | 1139 |
    | task result | 301 | 119 | 695 | 521 |
    | heartbeat, refused | 755 | 523 | 1113 | 981 |
    | heartbeat, held | 530 | 547 | 1056 | 1118 |
    | one idle driver tick | 4218 | 4235 | 9181 | 8890 |

    The last two rows did not move. A held heartbeat is two statements. A
    claim with nothing to claim is most of an idle tick, 3.3 ms of MySQL's
    4.7 ms and 6.8 ms of PostgreSQL's 11 ms in a second run of the same kind,
    and the next-wake read's saving is lost in what the rounds spread. Thirteen
    mutations hold the rule's conditions, the one statement a read sent alone
    may hold, the place where MySQL decides, the session's autocommit, core's
    brand, and the plan tests below, and the mutant of MySQL's schema-version
    read is re-aimed at the rule. The rule first decided from a statement's
    text and binds. The review of this PR reproduced, against main, a write
    that MySQL cut at a trailing tab and committed before it was refused, and
    a DELETE sent behind a SELECT that ran as a read on PostgreSQL. A second
    review, of the fold, ran a read that core built whose fragment held a
    DELETE, which PostgreSQL ran once the read went alone as plain text, and
    found that the MySQL executor decided whether a batch goes alone after its
    wait for a connection. The postmortem of those reviews records all four.
    - Option, not a deferral of this PR: the sweep's discovery scan is a read
      batch of two statements, five round trips on MySQL and four on
      PostgreSQL. As two batches of one statement it would be two. Nothing a
      sweep does needs the two reads to share a snapshot, because every
      transition it then makes checks its own row again, but it changes a
      batch's shape on all three stores. Trigger: a measurement on a real
      deployment shows a sweep's round trips matter.
    - Option, not a deferral of this PR: the read brand shows where a statement
      came from, and not what a store's own fragment holds. Core reads a
      fragment for clocks and comments only. The review of the fold ran a
      branded read whose fragment held a second statement, a DELETE. Sent
      alone on PostgreSQL as plain text it ran, where the same text sent as a
      read was refused, and MySQL refused both. A read sent alone now goes
      through PostgreSQL's extended protocol, which takes one statement, so
      both servers refuse it. What remains is a fragment that CALLS a function
      that writes: run on a server, a read whose fragment called `nextval` was
      sent alone and advanced the sequence, where the same text sent as a read
      was refused. No read of the stores calls a function that writes. The
      trigger is the first store read that calls a function outside core's
      grammar list. A rule in core's fragment parser that refuses a semicolon
      outside a literal would refuse the second statement at build time on
      every dialect. It is recorded and not built: it is a new condition of a
      tree rule, with its mutation and a bridge line, and both servers already
      refuse the statement. A MySQL pool handed to `fromPool` with multiple
      statements switched on is outside what was checked.
    - Option, not a deferral of this PR: a shared conformance case that a write
      sent as a read is refused on every dialect. Server cases hold it on MySQL
      and on PostgreSQL, where the exit test asks for it. Trigger: a fourth
      dialect, or a port in another language that proves itself against the
      scenarios.
    - Option, not a deferral of this PR: the PostgreSQL executor could check a
      pool's default isolation level once for each client. DESIGN.md states
      what a read sent alone asks of it, and nothing refuses a pool set to
      SERIALIZABLE. Trigger: a deployment whose pool is set that way.
  - Done in PR4.4b (pull request #83, exit test 5 above): `migrate()` read the
    version before each of the five empty versions (2, 3, 4, 5 and 7) and took
    the lock for each. One read and one locked batch would do, which mattered
    most to the conformance suite, which migrates a database for every case.
    On MySQL it now crosses everything pending with one version read and one
    locked batch, and the counts are pinned.
  - Done in PR4.4a: the claim's candidate legs have a measured plan test in
    `store-mysql/test/query-plans.test.ts`, with rows in the table. Beside 800
    due runs, and as many that are not due or belong to another queue, the
    statement that owns the legs walked 56 rows and held 8 record locks on
    `runs`. With a leg that has no LIMIT of its own it walked 3,246 rows and
    held 1,602 locks, and a registered mutation makes the case refuse that.
    The index hint changed neither number there, under stale statistics or
    analyzed ones, so a second case holds the hint where it does: over forty
    due runs that are the whole table, once the server has counted them, a
    leg with no hint is a table scan and a sort that locked all forty runs
    for a claim of two. It held 40 record locks and walked 166 rows, against
    4 and 49 as shipped, and a second registered mutation makes that case
    refuse it. With no hint the scan was the plan from twelve due runs to
    eighty at a limit of one or two, and not at eight, under stale
    statistics, or where half the table belonged to another queue. Two
    things measured on the way belong elsewhere. Under statistics InnoDB had
    not yet recalculated, as after a bulk load, the claim's task update and
    its receipt read walked every run in the table, 3,213 and 1,606 rows
    beside 2,000 runs, and 11 and 8 once the tables were analyzed, which
    bears on the option under PR3.14. And as shipped the claim's update scans
    `runs` and locks every row of it when the limit is a large part of the
    table: with a limit of one at five rows and fewer, and with a limit of
    half the table at 20, 120, and 400 rows, where a quarter of the table
    was still read by key. The plan tests say so and do not pin it.
  - PR4.4d, DONE. The third copies this bullet deferred from PR4.3 each exist
    once, where a fourth dialect inherits them. The test id source is in core's
    testing entry. The admin's version read, its versioned write and
    `migrate()`'s closing check are in core's `schema-version.ts`: the read
    takes the dialect's own labeled batch as a closure, so the label and the
    SQL text stay in each `admin.ts`, where the label harvest and each
    dialect's executor read them. libSQL wrote the versioned write inline, as
    the shared function at a minimum of 0 and of N, and now calls it. The
    fixtures' corruption-table switch is `corruptionTarget` in the conformance
    package. Eleven declarations of `store.ts` that held no SQL text and
    imported nothing of their dialect are in core under the same names, each
    beside a neighbour that was already on core's main entry point. What is
    SQL text stays in the dialect even where three stores spell it alike:
    each bootstrap, MySQL's one-statement bootstrap and named lock,
    PostgreSQL's table lock, each version's batch, every fragment, and every
    member of the three store classes. `migrate()` keeps its control flow for
    PR4.4b. Sixteen registered mutations follow their lines, carried by the
    base gate's arm, and the pull request registers none.
  - An option, not built: a check that a re-aim cannot widen a mutant or make
    two entries one. PR4.4d's hoist put four entries of three files on one
    shared line. Two became one mutant and one grew wider, and only the review
    saw it, because a replacement's text says nothing of its reach on a line
    with more callers. The check is differential: apply the base's entry at
    the base and the re-aimed entry at the head, run both against one recorded
    set of scenarios, and require the same scenarios to break, and different
    ones for entries that share a find. Its trigger is the next hoist that
    moves registered lines of several files onto one line.
  - PR4.4c, DONE. The generated surface, `self-concurrency`, in the shared
    suite on all three dialects, races every call of the store's two ports
    against copies of itself. PR #50 and PR4.3 had each found a transition no
    concurrent case reached, and each added a case for that one transition.
    The contests come from two tables typed by `SchedulerStore` and
    `StoreAdmin`, `migrate()` included, so a port method without an entry, or
    with an entry that holds no state, does not compile: 37 contests. Each
    arranges a state in which its call is legal, runs four copies one at a
    time and then four at once, from the same state on two fixtures of one
    seed with a connection opened for each copy before the race, and holds
    that the race answered what this build's own serial order answered, wrote
    the rows it wrote, violated no invariant, and met no outage. That serial
    order is the only oracle, so an answer that is wrong in both orders
    passes. A contest in which no copy answers anything and nothing the store
    holds changes fails, and that floor reads the six tables, the schema
    version and the engine's clock, because nine calls answer nothing. A claim
    may come back short of what is due, so the claimers' contest holds that no
    run is claimed twice and that one more claimer can take what the others
    did not, and not how the runs were split. The property held is each call
    beside ITSELF. Pairs of different calls, which is what both PostgreSQL
    lock-order inversions were, stay with `postgres-lock-order.test.ts`, the
    fuzz and the fault matrix. On libSQL two calls interleave only between
    batches: in 24 of the 37 contests every copy sends one batch, so no race
    is possible there and those can fail only on an invariant, an outage or
    the idle floor, in 10 the only second batch is a loser's read of why it
    was refused, and in three a writer sends several (`sweep`, `awaitTaskDone`
    of a child that has not ended, `migrate`). Test time on a shared machine,
    three runs each: 1.8 s on libSQL, 6.6 s on PostgreSQL, 6.0 s on MySQL,
    about half of it the two fixtures each contest migrates. At a load average
    of 45 to 58, four runs each: 1.8, 8.5 and 7.1 s, the same before and after
    the review's fold, in pairs run one after the other. CI's `verify` took
    1,482 s and `conformance-mysql` 619 s on this work's first head, with the
    surface in both. For the PR3.13 entry's rule on `verify`'s 90 minute limit
    the figure is a recorded 1,767 s plus a projected 21 s, twice the larger
    local figure of the libSQL and PostgreSQL legs: three times 1,788 s is
    5,364 s of 5,400. `conformance-mysql`'s limit is 30 minutes. Reading the
    five results after a race at once was measured and
    not taken: 6.8 to 7.2 s on PostgreSQL against 6.6, and no change on MySQL.
    It fails when PR4.3's heartbeat fix is reverted: with the scanning
    `DELETE` back, "driverHeartbeat of distinct drivers of one queue" was red
    in 10 runs of 10 on MySQL, with 3 to 6 victims a run and an outage
    surfaced in 6 of the 10. It does not reach PR #50's defect, and the rate
    is recorded and not promised: with the PostgreSQL version read back under
    REPEATABLE READ the migrate contest passed 300 rounds of 300 at four
    migrators and 200 of 200 at eight, with MySQL's version read under a
    consistent snapshot it passed 150 of 150, and with libSQL's bootstrap
    forgiveness reverted 150 of 150, where one connection runs the migrators
    one after another. The fix's own commit measured 18 rejections in 300
    rounds through real migrators, and its postmortem records that the
    eight-migrator case passed five runs of five with the bug in place.
    Ordering that race takes a lock held inside one server, which
    `postgres-bootstrap-window.test.ts` does for PostgreSQL and a shared
    surface cannot.
  - PR4.4c, DONE, with the surface. Each executor that runs a deadlock victim
    again counts the victims it meets, a fixture reads the count, and it is
    held at zero where a hold can fail, on PostgreSQL and on MySQL alike apart
    from the one MySQL contest below: the surface, four cases of the shared
    suite whose callers overlap on open connections (an await beside its
    emit, the beats of distinct drivers, one claim token sent sixteen times,
    a child's await beside every terminal batch), and the PostgreSQL
    lock-order test, which had read the database's own counter, shared by
    every test worker. It is not held where it could not fail: the seeded
    scenarios run through the simulator one batch at a time, the native claim
    case and the eight-migrator case open their connections inside their race,
    and the fuzz walk is one caller on libSQL. Measured first: no fixture of
    the whole conformance suite met a victim on either server, in one run of
    4311 fixtures on each, and none did in 20 runs of six real-concurrency
    cases on each. Two mutations hold the two counts, and three
    older ones were re-aimed at the one function that now says what a victim
    is: 875.
  - PR4.4c's one review found no HIGH, no MEDIUM and twelve LOW, recorded in
    `postmortems/pr4.4c-self-concurrency-review.md`. Ten are counted there.
    Nine were holds of the new surface that could not fail, or sentences that
    said more than was held or measured, and one was a MySQL deadlock victim
    the executor's count missed when its rollback failed. All ten are folded.
    The surface's own find, the claim deadlock below, is the one defect of the
    round's eleven that this project's machinery found.
  - An option, not built: hold each contest's winners against the contract.
    The surface's one oracle is this build's own serial order, so an answer
    that is wrong in both orders passes. The red is ready: with libSQL's
    `cancelTask` made to answer true every time, "cancelTask of a task with a
    running run" stays green, where the contract has one true and three false.
    It would give each of the 37 entries an expectation written by hand, which
    the scheduler suite's own cases hold today one call at a time. Trigger: a
    defect found whose answer is wrong in both orders.
  - Done in PR4.4e, found by PR4.4c's surface before any review, and then found
    to be two defects: concurrent claims deadlocked on MySQL. First, while
    `runs` held five rows or fewer, or the limit was half the table, the
    claim's `UPDATE runs ... WHERE run_id IN (candidates)` was planned as a
    scan of `runs` and held an X record lock on every row: 2, 4 and 20 rows
    over two rows, over four, and over twenty at a limit of ten. A claimer
    already holds the run its locking leg chose, so two claimers waited on each
    other. Second, and with no small table involved, a `DELETE` reads its
    subquery's table with shared locks under READ COMMITTED, where a
    single-table `UPDATE` reads it with none. The claim's delete of expired
    waits finds the runs it took by queue, state and stamp, and once `waits`
    held a few dozen rows the server read those runs first, through
    `runs_poll`, whose range covers every other claimer's uncommitted run.
    PR4.4c's contest ran beside an empty `waits`, where the second defect was
    hidden. Measured with four claimers at limit 1 over 20 contests, main's
    statements against this PR's: beside an empty `waits`, victims in 19
    contests and 55 in all against none; with 40 runs due beside 1,000 waits,
    victims in all 20 and 86 in all with a failed claim in 5, against none;
    beside 50 waiters parked through the port, victims in all 20 against none.
    A failed claim is a claimer that lost all three of its attempts. Draining a
    four-row queue with a token for every call, main's claimers made no
    progress: a median of 3 of 4 due runs were claimed when a 60 s deadline
    passed, beside about 31,660 empty claims a round, where this PR claims the
    four in 27 ms. At 100, 1,000 and 10,000 rows the two are level: 438 to 461
    claims a second against 441 to 460, 439 against 441, and 427 against 436.
    The MySQL compiler now writes every write keyed by a subquery one way: the
    key source in a query block of its own, named and kept whole, a
    `JOIN_PREFIX` hint that reads the keys first and the written table second,
    and the written table through the index of its key. A keyed `DELETE` reads
    its keys through `runs_stamp`, the index of a run's statement stamp that
    schema version 8 adds on MySQL, and the compiler refuses a keyed delete
    whose keys are anything but a generated selection of one plain table fenced
    on its stamp. libSQL and PostgreSQL hold an empty version 8. A fresh
    database's `migrate()` takes 0.1 ms longer on libSQL, about 1 ms on
    PostgreSQL and about 6 ms on MySQL, at the median of 80 fresh databases a
    tree on main's build and on this one. `SKIP LOCKED`
    in the key source held the same contests at zero and was not taken: InnoDB
    skips by index record, and a transaction skipped a row it had stamped
    itself when another held that row's entry in the index the keys were read
    through. DESIGN.md has the rule, that false negative, the width of the
    index's prefix, and what version 8 does to a live database: on a million
    runs under traffic from the older build, reads and event batches included,
    the index built in 2.3 s and 2.8 s and no call failed. The surface's MySQL
    excusal is deleted in all three parts, and the claim by distinct claimers
    runs a second time beside 50 parked waiters, which costs 0.7 s on libSQL,
    1.6 s on PostgreSQL and 1.1 s on MySQL. The first build of this PR had four
    defects of its own, each found by a measurement before anything was pushed.
    The delete made to read its keys first through `runs_poll` moved the
    deadlock to the delete, 104 victims against main's 55. A 64-character
    prefix did not hold a conformance fixture's token, and the older native
    claim case failed 5 times of 5. With the written table read after every
    table an emit walked the live tasks of its queue, and took 66 ms beside
    200,000 runs against 21. With the keys merely ahead of the written table a
    completion walked 1,204 rows under statistics the server had not
    recalculated. The class survey had checked only how a keyed write reaches
    the table it writes, so plan cases now count the rows every statement of a
    batch walks, from inside the batch. The review's fold added three things. A
    database that has not reached version 8 answers a keyed delete with MySQL
    error 1176, and the executor now answers that as a schema mismatch and not
    as an outage, so DESIGN.md says to migrate first. A delete keyed by the
    table it writes is refused where it is built, because it was sent as text
    the server refuses. The schema file defines the two index names the
    compiler forces, so a rename moves a frozen schema hash. Twenty-six
    mutations hold the rule.
    For PR3.14b: with every fenced read of `runs` forced through `runs_stamp` a
    claim was 7 percent faster beside 2,000 running runs on MySQL, 3.31 ms
    against 3.57, so the walk it removes is small at that size; libSQL's three
    `claim` entries of `EXCUSED_SOURCE_WALKS` are the acceptance there; and an
    indexed `fence_stamp` on PostgreSQL would end heap-only updates for every
    stamped write, so it needs a measurement before anyone adds it. One probe
    of different calls, and of one call on different targets, over tables of
    two or three rows met no victim on either server, in 13 pairs of 10 rounds
    each.
  - Option for the MySQL compiler, not built, with its trigger: read a keyed
    delete's keys through an index of the stamp on a table other than `runs`,
    or from a derived table. Core's generator can build a delete over a self
    relation, or one keyed from `tasks`, `waits` or `events`, and the MySQL
    compiler alone refuses both, because its rule takes one plain table that
    declares an index of its stamp. Trigger: the first statement of either
    shape, which fails when its batch is built in `conformance-mysql`.
  - The option this entry recorded for the MySQL executor is built, as PR2.5a:
    the server's permanent answers are typed by SQLSTATE class in place of
    error numbers kept by hand, and error 1064, a statement the server will
    never accept, is no longer answered as an outage. A value too long for its
    column and the schema mismatch numbers keep their branches by number,
    because each has a type of its own.
  - Option for the conformance surface, not built, with its trigger: run every
    labeled batch against a database stopped at each earlier schema version and
    expect a typed mismatch or success, never an outage. MySQL's version 8 is
    the first version a newer build's statements require, and it has a server
    case of its own. Trigger: the next schema version that a statement
    requires.

- **PR4.5 one identifier width in core**: DONE. The maintainer decided the open
  item of PR4.3: the engine behaves identically on every dialect, so the 255
  character width that only MySQL enforced is a rule of core (DESIGN.md §3.4
  rule 10). `IDENTIFIER_CHARACTERS` and `requireIdentifiersFit` live in core,
  counted in Unicode code points. Every entry of all three stores calls it
  first, the stored child key is held inside `spawnIdempotencyKey`, an awaited
  child id through `EventName.awaitedTaskDone`, and a saga step key, where the
  step starts, through core's `requireSagaStepFits`. The MySQL store's own
  `requireIndexable`, `requireSagaStepFits`, and width constant are deleted,
  and its schema imports the width. The executor's refusal of error 1406 and
  of a cut write stays, because it guards the column. The SDK holds each key
  it builds (`name#<count>`, `$await:`, `$await-task:`, `$spawn:`, and a
  registered step's saga key) where it builds it and after the memo lookup, so
  a key past its room fails the task for good before the body runs, and a key
  that is already stored still replays. A driver holds its queue and its id
  when it is constructed. The MySQL-only unit test became the shared
  `identifier-bound` conformance surface, which libSQL and PostgreSQL failed
  before the fix. Rows written before the rule are left alone, and what that
  means, including what still breaks, is in rule 10.
  - The review found one root with three faces, recorded in
    `postmortems/pr4.5-identifier-width-review.md`. The first version held the
    width in the SDK's name parser, which runs ahead of the memo lookup, so a
    task in flight under a stored longer name failed for good. It left the
    SDK's derived keys to the store's refusal, which the SDK retries, so a
    step body could run on every attempt. And the store held every saga name
    to the step key, so a saga in flight under a longer key could not record
    that its rollback ran and lost its cause. One narrow re-review of the fold
    found a ninth defect, which the fold had made: a step that had started and
    never persisted was excused the width along with a memo, so under a longer
    stored key its body ran again on every remaining attempt.
  - The conformance fixture for MySQL hashed the seed into its id namespace and
    the other two spelled it out in hexadecimal. The hashing cannot go. Measured:
    spelled out, 12 of the 50 poison target cases mint ids of 258 to 276
    characters and 19 leave no room for a completion event name, while the
    longest fault matrix id is 201. Those ids are minted inside the store for a
    successor run and stored, and no case passes one back: across the 50 cases
    on libSQL the rule refused nothing, and the longest string through the port
    was 12 characters. A poison case also throws unless its label crossed the
    executor and changed durable state, so a refusal at the entry could not pass
    for containment. The three fixtures now share one namespace
    (`fixture-id-namespace.ts`): spelled out when the ids leave 64 characters of
    room in the width, hashed when they would not, so no fixture mints an id the
    contract says cannot exist.

- **PR4.5b the identifier width's two checks**: DONE. PR4.5 parked two checks
  of rule 10 (DESIGN.md §3.4), and this builds both.
  - The replay-equivalence harness has a name-length axis. Every generated
    call that passes a name runs with a name one character under its room, at
    its room, and one past it: a step, a step used twice, a step that
    registers a rollback, `awaitEvent`, `emitEvent`, `spawn`, and `awaitTask`.
    `packages/sdk/test/name-rooms.ts` states the longest durable name the
    engine builds from each name, and a room is what that leaves of
    `IDENTIFIER_CHARACTERS`, so no room is typed as a number. The axis is a
    record typed by the generated methods, so a new one does not compile
    without its members. The table case of `identifier-width.test.ts` typed
    the same rooms by hand. That case now takes every length from that one
    table and states the numbers DESIGN.md gives once, in one expectation. The
    file's other cases keep the lengths they had. Under and at its room a program
    ends as its reference run did at every sampled fault point, and the run
    left a name of the length the member claims. Past it, on every schedule,
    the task fails for good with a `FatalTaskError` that names what the task
    passed, no body at or after the refused call runs, the task is charged one
    attempt, and once the refused call starts the SDK makes no store call but
    the one that records the failure. A child's task name is the documented
    exception: the store builds the child key and refuses it, so that member
    expects the one `spawn` call first. An awaited child's id is the engine's,
    so that member pads the first id minted inside the child's spawn and
    checks the stored id's length.
  - The axis can fail, and the audit keeps checking that it can. Each
    mutation runs only its registered test, and the four mutations of the
    SDK's hold are registered to `identifier-width.test.ts`, which runs its 16
    cases in 2.2 s on libSQL and PostgreSQL where the harness file takes
    13.9 s on libSQL alone. They stay there. One new mutation,
    `sdk-repeated-name-key-held-with-its-counter`, names the harness: the SDK
    holds the name a task passed and not the key it derives, so `name#2`
    passes the width, and only the `step used twice` member sees it. By hand,
    every member goes red by name under a registered mutant: `step`,
    `step used twice`, `step that registers a rollback`, `awaitEvent`, and
    `awaitTask` under `sdk-durable-key-held-before-the-body-runs`, `emitEvent`
    under `sdk-emitted-event-name-held`, and `spawn` under core's
    `stored-child-key-held-to-the-width`. The axis stays green under
    `sdk-key-already-stored-is-not-held` and
    `sdk-started-key-held-to-the-width`, which need a name an older build
    stored, and no generated program has one.
  - Measured over five interleaved rounds against main on one machine, the
    SDK suite goes from 12.4 s to 16.4 s at the median and from 167 tests to
    174, all of it in the harness file, 10.3 s to 13.9 s. The suite runs
    inside CI's verify job.
  - The invariant library has the condition `identifier/over-width`. One
    inventory, `IDENTIFIER_COLUMNS`, names the 22 columns of the six table
    snapshots that hold a durable identifier and selects them into the
    snapshot, and the condition reads each with core's `fitsCharacters`. It is
    rule 10's executable twin on libSQL and PostgreSQL, whose columns do not
    bound a name, and every sim, scenario, and fuzz walk runs it. It reads
    snapshots in tests. It is not an admin check of a production database. It
    is enrolled as the library demands: 115 pinned conditions, one poison
    witness through a new storage corruption variant, injected on libSQL and
    PostgreSQL and structurally rejected by MySQL's column with error 1406, 146
    witnesses and 3,066 cells, one checker case that plants a name at the
    width and one past it in every column, a second that holds every VARCHAR
    column of MySQL's schema, by name and width, to the inventory or to a short
    named list of bounded columns that are not identifiers, with a reader that
    refuses a migration statement it cannot read, and three mutations.
    `legacy-rows.test.ts` expects exactly the violations for the rows it
    plants.
  - No walk could trip the condition, so the operation fuzz gained one op.
    With the libSQL store's `emitEvent` hold removed, a run of 608 seeds by 100
    steps passed whole. The op passes the port a name one character past the
    width about one step in ten, from a random stream of its own, and leaves
    an accepted name for the condition to report. With the op, the same
    removal fails all 32 shard files and the pinned regression seeds, 37 walks
    naming the condition on `events.event_name`, and removing core's stored
    child key hold fails all 32 shard files, 71 walks naming it on
    `tasks.idempotency_key`. Over 60 seeds by 100 steps every counter of every
    walk equals main's. The audit keeps checking this too: a pinned case of
    eight such walks owns `libsql-emitted-name-held-at-the-entry`, which
    removes that one store entry's hold. The case sits in the checker test,
    because the audit leaves the fuzz files out of a mutation's run.
  - A limit of the mutation audit, met here. Its test command excludes
    `packages/conformance/test/fuzz-*` and the driver's process chaos test, so
    a verdict in one of those files never runs and its mutation can never be
    caught. The registry's self-test now refuses such a verdict where it is
    declared, with three cases and an injected fault of its own. No verdict
    sits in one: 0 of 880.
  - The review of PR #65 found no bug in shipped code, and six places where a
    check or a sentence this work added said more than it held. They are
    recorded in `postmortems/pr4.5b-width-checks-review.md`. The worst was
    reproduced: the inventory pin's reader skipped a migration statement in
    the schema's repeat-safe shape, so a column added that way would have been
    missing from the inventory with every test green. It was committed as a
    failing case and then fixed.
  - The mutation registry gains five mutations: 875 to 880 on main as it stood
    when this merged after PR4.4c.
  - An option, not built: an admin command that lists rows whose names pass
    the width, a stranded queue above all. No database anyone has observed
    holds one. Trigger: a database observed to hold one. The harness's other
    stated gaps stay where the sagas entry lists them.
  - An option, not built: hold the inventory to MySQL's catalog, which states
    each column's width, in the `conformance-mysql` job. The fixtures' catalog
    statements return a type without a width, so it means a change to three
    store packages' test exports and to the fixture contract. The pin reads
    the migrations' text, which sees a VARCHAR column in any statement and not
    a column bounded by another type. Trigger: an identifier column bounded by
    a type other than VARCHAR.
  - DONE in PR3.3c: the fuzz op draws its places and its names from the places
    the identifier surface generates from core's table. The hand-written
    `ENTRIES` table is gone, and the names are not only ASCII.
  - An option, not built: a poison witness for each of the 22 identifier
    columns. One column has one. Trigger: a column added to
    `IDENTIFIER_COLUMNS`.
  - An option, not built: read PostgreSQL's `event_locks`, which holds
    identifiers outside the six snapshot tables. Each of its rows has a sibling
    row in `events` or `waits` that the condition reads. Trigger: a row of
    `event_locks` found with no sibling in `events` or `waits`.

- **PR4.6 PostgreSQL compares and orders names by bytes**: DONE. `getCheckpoints`
  returned a caller's names in byte order on libSQL, on MySQL, and on a
  PostgreSQL whose C library sorts by bytes, in glibc's order on an
  `en_US.UTF-8` PostgreSQL, and in a third order under ICU. The identical suite
  could not see it. CI's PostgreSQL image sorts by bytes whatever locale its
  database names, and the one order case wrote `a-step` and `b-step`, which
  every collation orders alike. Measured before anything changed: against
  glibc's `en_US.UTF-8`, against ICU's `en-US` on the Debian image, and against
  ICU's `en-US` on the image CI uses, the PostgreSQL store's suite, the corpus
  case, and the PostgreSQL conformance leg passed with the counts of the
  byte-ordered control, 42, 7, and 3,395 tests.
  The rule is DESIGN.md §3.4 rule 11: a name compares and orders by its bytes
  on every dialect, as it already did on libSQL, which compares bytes, and on
  MySQL, whose schema declares a binary collation on every string column.
  CI's three PostgreSQL service blocks and the README's command create the
  database with ICU's `en-US`. The order case writes eight names that separate
  the orders and was committed failing on PostgreSQL alone: red by name against
  the ICU server, and green against the same image without the arguments, on
  libSQL, and on MySQL. Version 7 of the PostgreSQL schema declares
  `COLLATE "C"` on all 48 text columns of its eight tables, and libSQL and MySQL
  take an empty version 7 so the numbering stays aligned.
  `store-postgres/test/text-collation.test.ts` reads the catalog: no text
  column and no index key keeps its database's collation, and no version
  rewrites a table. Three registered mutations hold it: one drops a column
  from the version, one makes it rewrite a table, and one declares another
  collation on an index key. A case in the same file holds CI's server to the
  collation provider the workflows declare. No statement changed, so the
  corpus is main's.
  What it costs, measured on one machine. With a million rows in each of
  `tasks`, `runs` and `checkpoints` and the data directory in memory, version 7
  commits in 3.2 seconds with nothing else running: no table is rewritten and
  all fifteen indexes are rebuilt. The `CHECK` constraint on `state` costs a
  scan and little else, 1,449 ms against 1,390 ms for the same table without
  it. The version's first statement takes every table's lock before any index
  is built, and that was measured as well, with `meta` first and write batches
  only. Under four workers of an older build (one run in each sixteen used
  eight) it committed in 16 of 16 runs at a million rows a table and in 6 of
  6 at four million, and the same version without that statement committed in
  15 of 16 and in 0 of 6, because the migration was then the deadlock victim
  after it had built indexes. Those runs sent no read batch and no event
  batch, so they could not show what a read that loses a deadlock costs.
  On a fresh database the version and the runner's lock, one statement in each
  of the seven versions, cost PostgreSQL 17 ms together where
  opening and migrating a fixture took 27, about a minute over the 3,342
  fixtures of the PostgreSQL conformance leg, and costs MySQL one more version
  read and one more locked batch, 4 ms where it took 39. That cost is PR4.4b's
  to remove: its exit test counts MySQL's five empty versions, and this is the
  fifth. libSQL showed no difference. PR4.4b has since removed MySQL's cost:
  it crosses everything pending with one read and one locked batch. Creating CI's database with ICU
  cost the conformance leg nothing one run could show, 471 seconds against
  465. With version 7 the leg took 554 and 556 seconds in one run and 609 and
  612 in another, on a byte-ordered and an ICU server each time and under more
  load than the runs before, so the fixture figure is the comparison to trust.
  Version 7 is the first version to lock `meta`, and as first built two racing
  migrators deadlocked there: the second blocked on the first one's uncommitted
  sentinel while it held its own lock on `meta`, and PostgreSQL took its one
  second timeout to abort one of them. With warmed migrators racing on a fresh
  schema for 100 rounds, the server counted 61 deadlocks with four migrators
  and 121 with eight, and 46 and 33 rounds took over a second. Every version's
  batch now takes `meta`'s lock in SHARE ROW EXCLUSIVE mode ahead of its
  sentinel, so a second migrator waits holding nothing. The same probe then
  counts no deadlock, a round takes 40 ms with four migrators and 47 with
  eight, where main's six versions take 23, and none took over 77 ms. A case
  that replays each version's batch on two connections holds it: the second
  migrator must wait for `meta`'s lock while it holds no lock on a relation of
  the schema, which fails at every version without the lock, and a registered
  mutation removes the lock.
  A read batch can lose a deadlock to the version's table locks, and the
  executor reported it where it ran a write again. It now runs a read again
  too, three attempts in all, held without a race by
  `store-postgres/test/deadlocked-read.test.ts` and by a registered mutation.
  That reaches builds from this one on: workers of an older build still report
  a read of theirs that loses to version 7. The version's lock list is in the
  order the engine's own statements take their locks, `event_locks` first and
  `meta` last, so a statement that arrives while the version waits holds
  nothing while it waits, held by
  `store-postgres/test/version-lock-order.test.ts` and a registered mutation.
  The order was measured on an empty schema under write batches, read batches
  and event batches from four workers and two drivers of the older build, 80
  migrations an order: `meta` first committed 69 of 80 with 568 deadlocks and
  13 errors at callers, `meta` last with the tables as declared 80 of 80 with
  339 and 65, and the engine's order 80 of 80 with 126 and 51, every one of
  the 51 a driver's sweep scan, whose statement names `tasks` first. The
  orders ran one after another under a rising load (64, 114 and 142), over
  about 38,100, 29,000 and 32,000 calls, so for each thousand calls the
  deadlocks are 14.9, 11.7 and 3.9: the engine's order's gain stands, and of
  `meta` last's gain the commits and the median stand and most of the deadlock
  count does not. Errors at callers of the older build rose from 13 to 51,
  which is still the right trade: a sweep scan that loses costs a driver one
  tick, where 2 of the 13 and 18 of the 65 were a worker's checkpoint read,
  which costs a run its lease, and version 7's own rollout runs under the
  older build. At scale
  with that mix and order the version committed in 12 of 12 runs at a million
  rows a table (3.9 to 6.4 seconds) and in 6 of 6 at four million (14.1 to
  16.3), on its first attempt in each of the 12 runs whose attempts could be
  counted (every third run went through the executor, which does not show
  them), and callers saw 4 errors in the 18 runs, each a sweep scan. Under
  this build's traffic it committed in 6 of 6 at a million rows and no caller
  saw an error. A batch that loses three deadlocks
  in a row is still reported: the driver counts an outage, and the run waits
  out its lease. The version itself lost all three in 1 of 160 migrations in
  this order, which leaves version 6 and can be run again.
  The registry moves from 925 to 931. The per-fixture cost
  is also why this PR raises the limits of three CI jobs, by the rule and with
  the arithmetic in the PR3.13 entry. An
  operator's own view, materialized view, trigger with a column list or a
  `WHEN` clause, row security policy or generated column over a store table
  stops the version: PostgreSQL refuses to change the type of a column such an
  object reads, `migrate()` fails and leaves version 6, and it commits once
  the object is dropped. A build older than the schema now hears from
  `migrate()`, on every dialect, that a newer build migrated the database and
  that it should run that build, where it was told to repair the database by
  hand.
  - The task result's tie between two attempt records of one attempt is broken
    by the bytes of the checkpoint name from version 7 on, like every other
    order. No way to reach such a tie was found: the batch that fails a
    rollback writes one record and ends its run.
  - An option, not built: hold the order of a version's lock list among the
    store tables. `store-postgres/test/version-lock-order.test.ts` holds that
    `meta` comes last, for two arrivals, a sweep and a spawn, and a list that
    ends in `meta` and crosses a worker's read passes it: the order among the
    store tables was chosen by measurement. Two cases would hold it. One is
    that case over every call of the store's two ports, generated as the
    self-concurrency surface's contests are. The other blocks a worker read's
    second table and sees the read hold its first, for each read that names
    two store tables. Their trigger is the next version that locks more than
    one store table: version 7's text is frozen once it is on main.
  - An option, not built: run a deadlocked read batch again on MySQL. Its
    executor runs only a write batch again, which is safe today: a consistent
    read takes no InnoDB lock, and MySQL commits each DDL statement on its own,
    so no MySQL version holds a lock on one table while it waits for another.
    Its trigger is a MySQL version that takes locks on more than one table at
    once, and `store-postgres/test/deadlocked-read.test.ts` is the shape to
    port.
  - Done in PR4.4d: one definition of the refusal for a schema newer than the
    build, and of the older refusal beside it. The three stores built both
    messages, byte for byte alike. They are `requireCurrentSchemaVersion` in
    core's `schema-version.ts`, which each `migrate()` calls last. libSQL's
    `migration-postcondition-old-version` mutation followed its line there,
    with the re-aim in the base gate's bridge that this bullet foresaw.
  - An option, not built: a short `lock_timeout` on the version's lock
    statement, with reruns. The version then gives up its place in every lock
    queue when it cannot have the locks at once, where today store traffic
    queues behind it for as long as an older transaction stays open, all of it
    at most (the statement takes its tables one at a time, so what queues
    meanwhile is whatever touches a table it has already taken), and it tries
    again. Its trigger is a deployment that must migrate under sustained
    traffic, or beside transactions that stay open for long. Version 10 is the
    first MySQL version that takes a table's metadata lock, and reads queue
    behind it too, so the same option exists there as a short
    `lock_wait_timeout` for the migrating session, which is a year by default.
  - An option, not built: PostgreSQL's saga reads as ranges of the checkpoints
    key. Those reads walk a task's checkpoints because a range over a name was
    not sound under a linguistic collation. From version 7 on the range is
    sound on PostgreSQL too, so what this waited for is on main. Its one record
    is the option under PR3.4 on PostgreSQL's saga reads, which names this way
    out beside two partial indexes, and the trigger is that option's.
  - An option, not built: a test that fails when the server under test sorts
    by bytes. After version 7 nothing fails if CI's service loses its ICU
    arguments, and the suite then no longer sees a statement that orders by
    the database's collation without going through a column. It waits for the
    local default server to be linguistic too, because until then the
    PostgreSQL leg must pass on both kinds of server.
  - An option, not built: a check of the database's encoding. Byte order is
    code point order for UTF-8 text, which is the encoding of every server
    this was run against, and nothing reads `server_encoding`. Trigger: a
    server met whose encoding is not UTF-8.

## Phase 5 — operations + sharding

- **PR5.1 registry + fan-out**: status semantics (active/draining/paused),
  routing with versioned cache, multi-shard tick fan-out, driver adoption caps.
- **PR5.2 retention + metrics**: cleanup policies + event-GC barrier; metrics
  (queue depth, claim latency, lease expiries); usage-API quota alerting +
  BLOCKED runbook; fleet migration sweep. The operable alpha milestone above
  built the retention and the metrics, in pull requests that have each merged:
  retention as PR5.2a (specs/Retention.tla
  and DESIGN.md section 3.12), PR5.2c1 (the terminal stamp and three history
  conditions), PR5.2c2 (schema version 12 and the purge port) and PR5.2d (the
  `purge` verb and the simulated-week soak), exit test lines 40 to 43, and the
  metrics as `stats` and `sizes` in PR5.3c, line 37. The quota alerting, the
  BLOCKED runbook and the fleet migration sweep need accounts, are not in that
  milestone, and stay here. From PR3.3: event cleanup must not remove a
  completion event whose task can still be awaited. The milestone makes one
  relaxation of it: a child handle is valid until its unit is purged, after
  which an await is refused loudly and registers no wait. PR5.2a writes it into
  DESIGN.md section 3.12, and the maintainer approved it on 2026-10-03.
- **PR5.2a retention spec**: DONE (#113). `specs/Retention.tla` models the purge of
  whole terminal task units ahead of any SQL (DESIGN.md §3.12): one child, its
  spawning parent in the child's queue, in another queue, or absent, and a third
  party holding the child's handle, beside every engine action the purge can
  race. TLC checks nine properties under weak fairness on four configurations,
  18 mutants are each caught by the property they name, and fourteen probes
  find their witnesses, all in `pnpm verify:tla`. The model was PR5.2c2's
  precondition: its ledger block listed `PurgeChild` and `PurgeHolder` as having
  no batch, and PR5.2c2's purge batch turned that line into a mapping. The two
  contract changes of §3.12, an idempotency key that dedupes for its task's
  window and a child handle valid until its unit is purged, were approved by
  the maintainer on 2026-10-03. The design recorded an alternative for the parent
  condition, a `tasks.parent_task_id` column written at spawn, to be taken if
  TLC refuted the argument that the reserved key names the parent. TLC found no
  counterexample against the barrier as designed, which shows that B5 suffices
  given a correct parent id: the model reads the parent's state directly, so it
  cannot tell a parsed key from a column. So the key is parsed and no column is
  added, and the parse rests on a generated round-trip case over keys that hold
  the delimiter, which exit test line 35 gives PR5.3b1, beside the core function
  that parses the key. One run of the model with the parent condition admitting
  a parent that is rolling back or failed with a saga also stayed green, because
  neither reads its child again. The first release keeps the stricter rule.
  - Option, not built, with its trigger: keep a unit whose spawning parent the
    purge cannot find, instead of reading that parent as absent. B5 assumes one
    database holds every task, which is true while `ctx.spawn` writes to the
    store its parent runs on. Trigger: tasks sharded across databases, or a
    spawn that can write to another store.
  - Option, not built, with its trigger: check `specs/Retention.tla`'s copy of
    the engine's actions against `ChildTasks.tla` and `Sagas.tla`, or share
    them, so that the copy cannot drift from the models it mirrors. Trigger: a
    change to either model's await or wake.
  - Option, not built, with its trigger: purge together a set of terminal units
    whose runs hold each other's outcomes and that nothing else keeps. B3 keeps
    each unit of such a cycle forever, and a cycle needs a `retryTask` revival
    (DESIGN.md §3.12). Trigger: a unit kept past its window by a run that holds
    its outcome, where that run's own unit is kept the same way by a run of the
    first.
- **PR5.3 inspection**: inspect CLI over any store (local habitat-equivalent).
  The operable alpha milestone above built it as packages/cli, in pull requests
  that have each merged: PR5.3a (the tool,
  its schema window, `result` and `checkpoints`, and the alpha.1 harness),
  PR5.3b1 (`inspect` over new operator reads), PR5.3b2 (`explain`), PR5.3c
  (`stuck`, `stats`, `sizes` and schema version 11) and PR5.3d (the drive verbs
  and the operator drill), exit test lines 32 to 39. PR5.2d added `purge` to it,
  and PR5.4 added `selftest`.
- **PR5.3a operator CLI, read-only**: DONE (#112). Exit test lines 32, 33 and 34 of the
  operable alpha milestone, which PR5.0 records. `packages/cli` is private with no `bin`
  field, run as `pnpm cli <verb>` with no `.env` file loaded, and DESIGN.md section 3.11
  holds its command table, transport, safety defaults, redaction rule and exit codes. Its
  commands are `help`, `doctor`, `migrate`, `result` and `checkpoints`, over ports that
  exist today; no batch, statement or schema version is added. Each store package exports
  `READABLE_SCHEMA_WINDOW` beside `CURRENT_SCHEMA_VERSION` (versions 5 to 10 for libSQL, and
  10 alone for PostgreSQL and MySQL) and `SCHEMA_VERSION_NOTES`, what migrate prints before
  a version, and store-libsql exports `fileUrlPath`, the path its client opens for a `file:`
  URL; all three are additions to store-libsql's released surface. The
  alpha.1 harness, run by `verify:packages`, found the release alpha.1 running its cycle on
  libSQL databases the CLI left at every version from 5 to 10, which settles the design's
  open question of whether alpha.1 runs past version 5 at all. The registry holds 1149
  mutations where main holds 1125, twenty-four of them the CLI's guards, and the base
  gate's arm is keyed on main's digest and exempts their nineteen markers.
  - Option for the credential sweep, not built, with its trigger: look for part of a
    password. The sweep looks for the whole planted password and its leading digits, so a
    message that prints a slice of one passes it: a slice planted in the `--target` mismatch
    message printed there and the sweep passed. Trigger: a message found printing part of a
    store credential, or a new message built from a URL's user name, password or query.
  - Option for the redaction tests, not built, with its trigger: open a database whose URL
    holds a credential. Every URL of the tests that holds a credential fails to open, and no
    database that opens has one in its URL, so a print of the store URL on a path that runs
    only after a store opens passes every case. Trigger: a command that prints anything
    taken from the store URL after the store opens, or a test server that takes a password.
  - Option for the authority refusal, with its trigger, taken by PR5.5c: model each store
    client's own URL parser. The refusal modelled the WHATWG parser, and no driver reads a
    URL by that parser alone: PostgreSQL's takes a host and a port from the query, MySQL's
    a socket path, and libSQL's client reads the authority with an expression of its own.
    Trigger: a store whose client parses a URL by another rule, or a driver release
    that changes its parser. The first was met when this was written. PR5.5c deleted the
    refusal: each store package reads its URL once and hands its driver the reading.
  - Option for the import boundary, not built, with its trigger: resolve a computed
    specifier. The resolver reads the specifiers TypeScript's scanner finds, so an
    `import(name)` whose `name` is a variable yields none, and biome's rule does not see it
    either. Trigger: a computed dynamic import in packages/cli.
- **PR5.3b1 operator reads and inspect**: DONE (#114). Exit test line 35 of the operable
  alpha milestone. Core gains `OperatorReads` (`taskFacts`, `taskIdByKey`, `eventState`), a
  read port apart from `SchedulerStore`, with one implementation (`createOperatorReads`)
  over shared statement trees, and each store package exports a factory,
  `operatorReads(executor)`. Core also gains `parseChildSpawnKey`, which reads back the
  parent and the call site a child's key was built from, as line 35 asks and as the
  parent condition of section 3.12 relies on. All are additions to the released surface of
  core and of store-libsql, and no released declaration changes. The conformance door gains a
  thirteenth surface, `operator-reads`. The CLI gains `inspect (<taskId> | --key
  <idempotencyKey>) --queue Q`, and DESIGN.md section 3.11 holds the port, the `corrupt`
  decision, and the ruling that `eventState` answers whether an event exists and when it
  was emitted and nothing of its payload. No schema version and no write batch is added.
  Four batch labels are new, all reads: `task-facts`, `task-id-by-key` and `event-state`
  are statement trees, and `fake-clock` is text. The registry holds 1187 mutations where
  main holds 1149: one for each of the nineteen persisted integers the reads consume, one
  each for database time, an event that exists with no instant, the numbers, the order of
  runs, of waits, of events and of the corrupt list, the comparison by code point, the check
  of a read's strings and a child's key read back, eight for `inspect` (the redaction of a
  key, the exit for a corrupt row, the snapshot on stdout, a stored state or status that is
  not the engine's own printed hidden in each of the three places one prints, and exit 10
  for such a state of a run or status of a wait), and one for the invariant library's
  refusal of an event with no instant. The base gate's arm is keyed on main's digest and
  exempts their thirty-six markers, and one pinned pair installs this tree's
  `scripts/text-statements.json` over main's.
  - Where the build differs from the plan, and why. (1) A store opens and runs each batch
    of the reads, and core holds the one implementation over what the store hands it, where
    the plan said one implementation over an executor: the label ledger, the batch lint,
    the corpus's source case and the fault matrix read batch labels from a store's
    sources, as they do for a child await. (2) Whether the test clock is set is a text
    statement in a batch of its own, `fake-clock`, where the plan put it in the snapshot: a
    statement tree that names the test clock's row is refused as a second clock. It is
    listed in `scripts/text-statements.json` with that reason. (3) `task-facts` selects the
    outcome's columns and the rollback's attempt record, because the two decoders read
    them, where the plan said it selects no payload and no checkpoint state. It selects no
    params, headers, event payload, run result or other checkpoint state, and a case
    watches the rows the executor returns to hold that. (4) `inspect` exits 10 when the
    outcome is unreadable or a consumed integer is corrupt, with every fact printed, so
    that a script does not read a corrupt row as a clean answer. The plan named no exit
    for it. (5) The reads use a store's saga fragments and none of its eligibility
    fragments, which the plan listed: they report rows and decide nothing about what the
    engine may do next, which `explain` says from the facts. (6) No statement of this pull
    request orders its rows, and core orders every list by Unicode code point, which is the order of UTF-8
    bytes, because a text column sorts by the database's collation.
  - The one review of this pull request found eleven things, two of them defects it
    demonstrated, and `postmortems/pr5.3b1-operator-reads-review.md` holds the round. Fixed
    here: an `inspect` that exits 10 prints its snapshot on stdout in text mode as it did
    with `--json`, an event that exists with no instant is listed as corrupt, a stored state
    or status that is not the engine's own prints hidden, every list is ordered by code
    point where it was ordered by UTF-16 code units, the top view of `inspect` is held to
    the type of the facts, and one function decodes an event's instant. What was not built
    is recorded in the options below, each with its trigger.
  - A narrow re-review of that fold found eight more things, and the same postmortem holds
    both rounds. Fixed here: a run's state or a wait's status that is not the engine's own
    makes `inspect` exit 10, the stream rule is stated as the code holds it, with text mode
    cases for two refusals that name a fact about the store, the invariant library refuses
    an event with no instant as the reads do, and the generated NULL case takes only a
    schema's refusal of a NULL for one. Four of the six that count were made by the first
    fold: three statements that said more than the code does, and a case that could not
    fail.
  - Measured while pinning the plans, and left as it is: on PostgreSQL, schema version 7
    changes the collation of `meta`'s key, which rebuilds that index over rows the
    migrations updated in place, and the server does not use an index built that way while
    a transaction older than the build is open. Until those transactions end, a read of
    `meta`, the batch clock's among them, scans its handful of rows. The plan pin of the
    operator's reads leaves `meta` out for that reason: on a database a test migrated a
    moment ago, beside other tests, it planned one way in one run and the other way in the
    next, which the first full run of the suite showed and a held transaction reproduces.
  - Option for the fuzz walk, not built, with its trigger: ask `taskFacts` of every task at
    quiescence, and require an empty `corrupt` list and the outcome `getTaskResult` gives.
    The surface asks it of eighteen seeded states. Trigger: a state the engine reaches that
    `taskFacts` answers with a corrupt entry or a refused outcome.
  - Option for the outcome, not built, with its trigger: one core function for the two
    decoder calls, used by `getTaskResult` in the three stores and by `taskFacts`. Today
    four call sites hold the same three lines, and the surface holds `taskFacts` equal to
    `getTaskResult` for every seeded outcome. Trigger: a third decoder, or a change to how
    the two results are combined.
  - Option for the saga's rows, not built, with its trigger: plant a corrupt value in a
    row of `checkpoints`. The reads select no integer of that table and reach it only
    through a store's saga fragments, which `task-result` already sends. Trigger: an
    operator read that selects a checkpoint's own columns.
  - Option for the test clock's flag, not built, with its trigger: select the flag in
    `task-facts` beside database time, through a second token of the dialect's clock. That
    removes the `fake-clock` batch and its entry in `scripts/text-statements.json`, and
    makes the flag part of the snapshot, where today it is read straight after it. Trigger:
    PR5.3c, whose `stats` reads the flag in its one read batch by design, and `taskFacts`
    follows it then. PR5.3c did not build it, and its entry says why and names the trigger
    now.
  - The option for `inspect --key`, settled by PR5.2d and withdrawn: find the task by its
    key and read its facts in one batch. Its trigger fired, because the `purge` verb can
    run beside an `inspect --key`. What was built instead is what the two reads say. When
    a key found a task and the next read finds none, `inspect --key` and `explain --key`
    exit 8 and say that the key named the task and that the task is gone as of the next
    read and may have been retained out. A CLI case purges the task between the two reads
    and holds that answer for both commands, and holds that a key that names no task is
    answered as before. The one batch was not built: it would add three statement shapes
    to `task-facts` on three dialects to hold a property no line of an exit test asks
    for, `explain --key` would read twice whatever was built, and what an operator needs
    from the race is to be told which of two things happened. Nothing of it is kept as an
    option.
  - Option for the event's instant, not built, with its trigger: a schema version that sets
    `events.emitted_at_ms` NOT NULL on the three dialects, as version 10 did for `payload`.
    `PERSISTED_TEMPORAL_FIELDS` and `STORE_TABLE_COLUMNS` record the column as nullable
    because its schema is, and core names the one exception beside them,
    `PERSISTED_INTEGER_NEVER_NULL`, which the operator's reads and the invariant library
    both read. `PERSISTED_TEMPORAL_FIELDS` is a released declaration, so its entry does not
    change before the schema does, and a reader that asked the table alone would still take
    the NULL for a value. Trigger: the next schema version that alters `events`.
  - Option for the three store files of the reads, not built, with its trigger: one check
    that holds them equal, or one file. They are the same apart from the class name, shaped
    as a class so that the batch checkers, which read text, see each label inside a
    member. PR5.3c adds to what is written three times: the `owed`, `overdue` and
    `counted` wiring of those files, and in each store's `store.ts` the fragments
    `dueRuns`, `claimOwed`, `LEASES_LAPSED`, `DEADLINES_PASSED` and `countedRuns` with the
    constants made from them. PR5.3d adds, in each store's `store.ts`, the record of the
    retry guard's conjuncts and what it is built from: `RETRY_ADMITS`, `topOrdinal`,
    `noLiveRunOf` and `RETRY_CHARGED`, with their comment. The text is the same in the three, but for
    `DEADLINES_PASSED`, which is one fragment on libSQL and PostgreSQL and one to a live
    state on MySQL. The registered mutations of those fragments aim at the libSQL copy only,
    so a change to PostgreSQL's or MySQL's copy is held by the conformance cases on that
    dialect and by no mutation. Trigger: a fourth file of this shape, batch checkers that
    read trees, or the next change to one of those fragments.
  - The stream an answer prints on is part of the answer's type, built in PR5.5b. An
    answer that does not exit 0 cannot be built without saying whether it is the snapshot
    its command exists to print or a refusal: the type requires the word, and the
    typecheck refuses an answer that leaves it out. The mark a handler set by hand on a
    snapshot is gone, and with it the rule that an answer with no mark is a refusal.
    `src/main.ts` writes the word at 29 places: 6 say `snapshot`, one for each command
    that prints one (`inspect`, `explain`, `stuck`, `stats`, `purge` and `selftest`), and
    23 say `refusal`. A case of the CLI counts them in the source and holds these three
    numbers. Text mode cases in one file hold each of the six snapshots on stdout at an
    exit that is not 0, a refusal of each of the six commands on stderr, and the refusal
    `result` and `checkpoints` give for a row the decoders refuse on stderr. The lines an
    answer brings of its own print by the same rule as its rendered view. No answer that
    does not exit 0 brings lines of its own today, so no case reaches that. The type does
    not know which word is true: a refusal that says `snapshot` passes the typecheck, and
    only a case that reads its stream fails it. This entry gave the type as an option
    that was not built and said `inspect`'s snapshot was the only one. The read of this
    pull request's last fold on 2026-11-08 found six commands with one, so the option's
    trigger was met.
  - Option for the events of a snapshot, not built, with its trigger: key the events a
    task's runs and waits name by queue and name, and name the queue in a corrupt entry of
    an event. Today they are keyed by name alone, which is exact while a task's runs and
    waits are in the task's own queue: a run takes its queue from its task or from the run
    it succeeds, a wait registers only under a claimed run of its own queue, and no
    statement changes either. Trigger: the first command that follows an await into
    another queue.
  - Option for the statuses of a wait, not built, with its trigger: one list that the three
    schemas' checks and the CLI's view are held to. Today each schema writes the two
    statuses in its check, and the CLI keeps a fourth copy to tell a status of the engine's
    own. Trigger: a schema version that adds a wait status.
- **PR5.3b2 explain**: DONE (#115). Exit test line 36 of the operable alpha milestone. The
  CLI gains `explain (<taskId> | --key <idempotencyKey>) --queue Q` over a pure `diagnose`
  in `packages/cli/src/explain.ts`, and DESIGN.md section 3.11 holds its cause table, the
  verdict rule and its named bounds. No statement, no batch and no schema version is added,
  and core and the stores are unchanged. `packages/cli` gains the SDK as a development
  dependency, for the seed that runs a real worker with no handler, and the conformance
  package's fuzz runner gains an optional function it calls with the walk's fixture when
  the walk ends, for the case that diagnoses what a walk leaves. The registry holds 1245
  mutations where main holds 1187: one for each of the twenty-five arms of `diagnose`, and
  thirty-three for its default verdict, its two bounds at their edges, the hung-run bound's limit
  to a run claimed once and its verdict and verb, the instant a waiting run next moves at
  and the deadline that can come before it, the depth an await of a child is followed to,
  what a parent takes from a child that is running, a ring of awaits and what ends one,
  whether the event of a carried wake exists, what a suggestion may carry, how it is spelled and when it is
  withheld, the exit and the stream of a row that is not readable and what names it, the
  redaction of an ended task's outcome, the rows it reads no healthy cause from, and the
  walk. The base gate's arm is keyed on main's digest and exempts their fifty-one
  markers. It re-aims three entries of main's registry, the three that hold `inspect`'s
  exit for a row that is not readable, whose lines now read, or are in, the one function
  that lists what is not readable. The pinned file pair of the pull request
  before, which is dead now that it is the base, is removed.
  - Where the build differs from the plan, and why. (1) The tasks waiting on an event: no
    read lists them and this pull request adds no SQL, so `explain` prints the event and the
    step and lists no task. Line 37 gives PR5.3c the read and the field. (2) A cause that
    names `sweep` or `tick` prints no suggestion until PR5.3d adds the verb to the command
    table. The suggestion is keyed by cause and built from the command table, and a case
    lists the five causes that wait for a verb. A command that requires something `explain`
    has no value for, as `--target` is for a command that writes, is withheld with the
    reason, and what those causes then print is PR5.3d's to say. (3) A task's facts cannot
    tell the alpha.1 never-started form from a sleep: both leave a started run parked on a
    timer. A sleep parks with its checkpoint and alpha.1's deferral commits none, in alpha.1
    as now, so for that one shape of run `explain` reads the task's checkpoints through
    `getCheckpoints`, a port call that existed. The plan had `explain` read `taskFacts`
    alone. (4) That seed is built by the two port calls alpha.1's worker makes, `activate`
    and `reschedule`, which the current store still has, where the plan built it with raw
    SQL. (5) The cause table holds seven causes line 36 did not list, and line 36 now lists
    them: a failure with attempts left and no retry asked for, a run asleep in the backoff
    of a retry or of a delayed rollback pass, a run past the hung-run bound, and four forms
    of rows that disagree. (6) The plan named a hung-run constant and no rule for it. The
    cause it gives keeps the verdict `ok` and suggests `inspect`: nothing is owed to a run
    under a live lease. `stuck` means that a move the driver owes is late, or that no
    move can come, as for a ring of awaits that no timeout and no cancellation deadline
    ends. The bound is held only to a run claimed once, because no fact says when a later pass of a
    run began. (7) A cause whose move is the driver's is `waiting` inside a grace of 120
    seconds and `stuck` after it, where the plan named those causes with no rule for a run
    that came due a moment ago. (8) A never-started cause stays `waiting` however long ago
    its timer ran out, which is the plan's decision that it is never `stuck`, kept where
    the driver is late as well. (9) `nextTransitionAtMs` is the earliest instant a clock
    moves the task, so a cancellation deadline that comes before the run's wake is the
    instant, and the sweep is what moves the task there.
  - The one review of this pull request found twelve things, one of them HIGH, and
    `postmortems/pr5.3b2-explain-review.md` holds the round. Ten count. Fixed here: a run
    asleep in the backoff of a retry or of a delayed rollback pass has a cause, a run past
    the hung-run bound is `ok` and is never told to cancel, `nextTransitionAtMs` takes a
    cancellation deadline that comes first, a suggestion's flag and its value are one
    argument, a suggestion that cannot be filled is withheld with its reason, `unreadable`
    names the row and the field, and `waitingTasks` is gone. Built for the class: a case
    that diagnoses every task a fuzz walk of the engine leaves, which found on its first
    run that a ring of awaits read as `unexplained` too. What was not built is in the
    options below, each with its trigger.
  - A narrow re-review of that fold found nine more things, one of them MEDIUM, and the
    same postmortem holds both rounds. Six count, and five of the six were made by the
    fold. Fixed here: a parent waits for any child that is `ok` and has not ended, where a
    child past the hung-run bound left its parent `unexplained`; a ring of awaits that no
    timeout and no cancellation deadline ends is `stuck`; `woken-unclaimed` says what its
    rows hold and whether the event exists; one function says what is not readable, for
    `inspect`'s exit and `explain`'s cause alike; and three statements say what the code
    does. Nobody had read this fold when it merged: each fix was checked by running what it
    changes. One read followed it on 2026-11-08. It found nine things, one of them MEDIUM, and
    PR5.5b answers them.
  - Measured while building, and left as they are. The store's port lets `reschedule`,
    `suspendRun` and `awaitEvent` park a claim that was never activated, which no worker of
    this repository does. `explain` reads such a run with no wait as `never-started`, and
    one with a wait as `unexplained`. The store's read of checkpoints leaves out a row
    whose owner ordinal is outside its bounds, so a sleeper whose every checkpoint row is
    corrupt that way reads as `never-started-alpha1-form`, and a case pins it. The store
    lets a run await any task of its queue, its own among them, so the fuzz walk leaves
    tasks that wait on themselves: `explain` reads such a ring once, and answers `waiting`
    when a timeout or a cancellation deadline of some task of the ring ends it and `stuck`
    when none does.
  - Option for the checkpoint count, not built, with its trigger: a read that counts a
    task's checkpoints, corrupt rows included, in place of `getCheckpoints`, which returns
    every checkpoint's state to be counted and leaves out a row it cannot order. Trigger:
    PR5.3c, which adds reads to `OperatorReads`, or a task whose `explain` is slow because
    it holds thousands of checkpoints. PR5.3c added reads and did not build this one, and
    its entry says why and names the trigger now.
  - Option for the hung-run bound, not built, with its trigger: an instant for the start of
    each claim, so a later pass of a run has a start. A `claimed_at_ms` column is a
    non-goal of this milestone. Trigger: an operator who has to find a hung pass of a run
    that slept before it.
  - Option for the two bounds, not built, with its trigger: flags that set the grace and
    the hung-run bound for one invocation. Trigger: a deployment whose driver ticks less
    often than once in two minutes, or whose first passes are meant to run longer than an
    hour.
  - Option for a parent and its child, not built, with its trigger: read both in one
    snapshot. `explain` reads them in two, so a child that ends between the two reads
    leaves a parent that was just woken printing `unexplained`, until it is asked again.
    Trigger: the first report of that answer for a healthy parent, or a read that takes a
    task and the task it awaits in one batch.
  - Option for one instant along a chain of awaits, not built, with its trigger: name the
    earliest instant at which a clock moves any task of a followed chain.
    `nextTransitionAtMs` is the explained task's own, from its run and its cancellation
    deadline, and a child's instants print under `awaits`. Trigger: the first operator who
    needs one instant for a chain.
  - Option for the fuzz surface, not built, with its trigger: add `suspendRun`,
    `deferLaunch` and `retryTask` to the calls the fuzz walk makes, so the walk case
    reaches a sleep with its checkpoint, a deferred launch and a revived task. The seeds
    hold those states today and the walk does not. Trigger: a state `explain` has no
    cause for that only one of those three calls writes, or the next pull request that
    changes the fuzz walk.
  - Option for the walk, not built, with its trigger: run it on PostgreSQL and MySQL as
    well. `diagnose` reads facts that the operator-reads surface already holds equal on the
    three dialects, so the walk runs where the walk is cheapest. Trigger: a state `explain`
    names differently on two dialects.
- **PR5.3c stuck, stats, sizes and schema version 11**: DONE (#117). Exit test line 37 of
  the operable alpha milestone. `OperatorReads` gains five reads of one queue, each one
  core implementation reached through the store factories: `stuckRuns`, `agedTasks`,
  `queueStatus`, `tableRows`
  and `eventWaiters`, in the batches `stuck-runs`, `aged-tasks`, `queue-status`,
  `table-rows` and `event-waiters`, all read-only. The CLI gains `stuck`, `stats` and
  `sizes`, and `explain` lists the waiters of an await. Schema version 11 is the index
  `tasks_live`. No statement of this pull request writes, no engine statement changes its
  SQL, which the corpus holds, and no released declaration changes. DESIGN.md section 3.11
  holds each read, each gauge's definition and what a gauge is not, the exits, the index
  with its measured write cost, and the three decisions the maintainer approved. The
  registry holds 1344 mutations where main held 1259: thirty-three for how core decodes a
  leg, a gauge, a count and a list, twenty-six for what a dialect decides, held on libSQL
  against the engine and against a dump, twenty for the three commands and the waiters
  `explain` lists, and six for what bounds a due range in the libSQL plan test. The base
  gate's arm is keyed on main's digest and exempts their seventy-six markers. It re-aims one
  entry of main's registry, whose lines moved out of the libSQL store's `claim` into
  `claimEligibility`.
  - What the maintainer approved, on 2026-10-04, each as built. (1) The libSQL plan reader
    counts a range on `enqueue_at_ms` as a due range, which six statements need. Three
    commits hold what needs it: the read of the oldest live tasks with `stuck
    --older-than`, the gauge of live tasks and the age of the oldest, then the reader's
    change with its plan tables, then the PostgreSQL and MySQL plan cases. (2) The metric
    definitions: claim latency is `claimLagMs` and a task's start latency, with no
    `claimed_at_ms` column, no histogram and no rate. (3) `stuck` lists seven legs where
    the plan had four: three of them list the rows a move is owed to that the engine does
    not take.
  - Where the build differs from the plan, and why. (1) The index's predicate has a second
    term on libSQL and PostgreSQL, `AND enqueue_at_ms IS NOT NULL`. With the planned
    predicate libSQL planned 25 statements of 14 batches through the index, the claim's
    among them, and each read every live task of a state. The term leaves no task out and
    keeps the engine's statements off the index, and a PostgreSQL case holds the same there.
    (2) What a read must write to use the partial index differs by database, and was
    measured: SQLite 3.45 needs both terms as the index writes them, and PostgreSQL 17
    needs a comparison of the instant. So each store's leg of live tasks is its own text.
    (3) `stuck` is its clock legs in one batch and the oldest live tasks in a batch of
    their own, `aged-tasks`, where the plan had the oldest live tasks as a fifth leg of
    the one batch. They are read only when asked for, and they are the part that needs
    the plan reader's change. (4) The grace
    and the age are applied once, in core, to rows each leg read oldest first and one row
    past its limit. So the first red is `<` in that one comparison, where the plan named it
    on `claim_expires_at_ms` in one leg. Each leg's SQL keeps the engine's own predicate at
    the engine's own clock. (5) The claim legs hold what a claim requires of a run and its
    task, with the claim's due predicate, and do not go through the claim's candidate
    subquery, which holds the claim's limit and, on PostgreSQL and MySQL, locks rows. (6)
    `sizes` counts five tables
    and not `drivers`: a statement tree names the tables core lists, and a driver's row is
    a heartbeat. The grammar took the count over a LIMITed derived table on the three
    dialects, so it is a tree and no text statement. (7) The plan test's table
    `DRIVEN_BY_A_DUE_RANGE` holds only a due range that drives another step. The gauges
    and the oldest live tasks read a due range that drives nothing, so the plan reader
    reports every due range now and a second table, `A_DUE_RANGE_ALONE`, names each
    statement that reads one alone, `next-wake` among them, which main passed unnamed. That
    is a second change to the plan test, and it does two things. It names what main
    passed unnamed. And it widens what the growth oracle excuses: on main a statement
    that grew and that the reader passed was excused only by a due range that drives
    another step, and here it is excused as well by lone due ranges that
    `A_DUE_RANGE_ALONE` names for that statement, line for line, with their bound in the
    text that was read. With main's rule put back by hand, five shipped statements fail
    the oracle in the measured surface: the gauge's legs of pending and of sleeping runs,
    its legs of pending and of sleeping live tasks, and the leg of pending tasks of the
    oldest live tasks, which are the ones whose rows the surface's backlog holds. Each of
    the ten statements of the gauges and of the oldest live tasks grows by design up to
    its LIMIT. As this pull request was
    first pushed the oracle excused any statement whose plan read a due range at all,
    which was wider than that and was declared nowhere, and this entry called the change
    a tightening. Its one review found both, and the fold narrowed the excuse to what
    this paragraph says. Every variation of the measured surface passes with it, so
    nothing wider remains. The five statements of
    `table-rows` are excused by name, each for its walk. (8) A run under a lapsed lease
    whose task is also past its deadline is in two legs. On PostgreSQL and MySQL the
    sweep's reclaim can land before its cancellation, so the differential holds such a run
    to being taken by an arm. (9) DESIGN.md records version 11's write cost in section
    3.11, beside the reads that use the index, and not beside version 9. No store exports
    a note for the version.
  - The options whose trigger was this pull request. The read of the tasks waiting on an
    event, with the field `explain` prints: built. The test clock's flag inside the
    snapshot batch: not built, and its trigger did not fire as it was written. The trigger
    was that `stats` would read the flag in its one batch. It does not: `queueStatus`,
    `stuckRuns` and `agedTasks` read it straight after their snapshot, through the
    `fake-clock` batch `taskFacts` uses, because a statement tree still may not name the
    test clock's row. Trigger now: a tree that may read that row, or an operator misled by
    a flag set between the two reads. The read that counts a task's checkpoints: its
    trigger fired, because this pull request adds reads to `OperatorReads`, and it is not
    built. A count that includes a row the decoders refuse changes what `explain` exits
    with for a task whose checkpoint is not readable, which PR5.3b2 merged with its case,
    and that is a change to review on its own. Trigger now: the next pull request that
    changes `explain`, or a task whose `explain` is slow because it holds thousands of
    checkpoints.
  - Option for the differential, not built, with its trigger: hold a run in both legs of
    the sweep to the arm that takes it on each dialect. The walks hold such a run to being
    taken by an arm, and the seeded answers hold what each leg lists. Trigger: a finder
    defect that only a run in both legs shows.
  - Option for the claim beside a due backlog, not built, with its trigger: find why, on
    PostgreSQL, one claim beside 20,000 due pending runs that share one instant took about
    770 ms. It was seen with the new index dropped, while the first measurement of version
    11 was set up, and it was not investigated here. The measurement that is recorded uses
    a backlog that is not due. Trigger: a queue that holds thousands of runs due at one
    instant.
  - The one review, and its fold. One review of the head 267779c found no HIGH, one
    MEDIUM and seven LOW, and six of the eight count. `postmortems/pr5.3c-stuck-stats-review.md`
    is its postmortem. The fold lists every row a move is owed to that the engine does not
    take (finding 1, and the same gap in the sweep's two legs, which the postmortem's own
    audit found), keeps the list of an event's waiters in the order its statement reads
    (finding 3), gives the gauge of live tasks a statement that selects only its id and
    its instant (finding 4), narrows what the growth oracle excuses and corrects the word
    above (finding 6), and makes three statements say what the code does (findings 2, 7
    and 8). Finding 5 is the option for the three store files, which PR5.3b1's entry holds
    and now names this pull request's part of.
  - Where the fold differs from the plan, and why. `stuck` has seven legs where the plan
    had four. The plan's rule was that a leg holds what the engine's next claim or sweep
    would take. A row a move is owed to that the engine refuses was then in no leg at any
    grace, while `stats` counted it and `explain` called its task stuck, so `stuck
    --fail-if-any` exited 0 for a row no tick will ever move. Three legs list such rows:
    `dueNotAdmitted`, `lapsedNotReclaimed` and `deadlineNotCancelled`. They hold no
    predicate of refusal. Each store hands core the rows a move is owed to by their
    instant alone, the batch reads a window of the oldest of each beside the engine's own
    leg, and core lists a row of the window that the engine's leg does not hold. The fold
    first built the leg of due runs from the claim's requirement negated, which read every
    due run a claim admits and cost the due backlog, and exit test line 37 was given a
    sentence for that. The windows replaced it and the sentence is taken back. A window
    is bounded by its LIMIT: on libSQL the window of pending runs took 0.2 ms beside
    2,000 due runs and beside 20,000, where the negated read had taken 13 ms and 114 ms.
    An engine's leg is bounded by its LIMIT beside rows the engine takes, and reads every
    row the engine refuses until it has the limit and one row to answer, behind what it
    answers as well as ahead of it, as the claim's own candidate read does. Beside 20,000 due runs that a claim refuses and one it admits,
    the engine's leg of pending runs took 49 ms where the window took 0.2 ms. DESIGN.md
    section 3.11 gives the four measurements.
  - What a window does not see. A window is the limit and two rows deep. A row the
    engine refuses is not settled while as many rows as the limit and two stand ahead of
    it in its order, or as many rows the engine takes as the limit and one: 22 and 21
    under the default limit of 20. The leg's `unexamined` is true when such a row could
    be listed under the grace asked for, so a backlog too young for the grace leaves
    nothing unexamined. Such a row is never taken, so it reaches the front as the rows
    ahead of it are taken. A conformance case holds both halves under a limit of two.
    For these three legs `atLeast` says what the window showed, and `unexamined` is what
    says more may exist past it.
  - The re-review of the fold, and the last fold. A narrow re-review of the fold alone,
    at bd28312, found no HIGH, no MEDIUM and nine LOW, every one of them made by the
    fold. Six of the nine count, 12 in all, and the same postmortem holds the round. The
    last fold holds `unexamined` to the grace (R2), examines every row a window read and
    says what `atLeast` means for a leg found through a window (R1), corrects the
    sentence that said every read of the batch is bounded by its LIMIT (R6), runs
    `explain` in the case DESIGN.md says holds its answer for a lapsed lease no sweep
    reclaims (R7), seeds a refused deadline in every live state with a hold that fails
    when a window of deadlines is left out (R8), and corrects the doc of `UnadmittedRun`
    (R9). It wires each leg through one descriptor that holds the id column, the id and
    the decoder together (R5), and the option for the three store files names the
    `overdue` wiring and `DEADLINES_PASSED` (R4). No review read the last fold before it
    merged: each change was checked by running it. One read followed on 2026-11-08 and
    found 15 things, three of them already corrected on main, and PR5.5b answers them.
  - Option for the legs of what the engine does not take, not built, with its trigger
    (R3): one statement to a leg, a derived table of the oldest rows by the instant alone
    under a LIMIT, with the engine's predicate selected beside each row as a value. Every
    row of the window would be settled by the engine's own predicate at one clock. Today
    refusal is inferred from two reads, each under a LIMIT: the inference rests on the
    order of the reads and on the rule that a refused row sorts before the last row the
    engine's leg answered, and it leaves rows of the window unsettled. Trigger: the first
    wrong answer the inference gives, or a statement tree that can select the engine's
    predicate as a value.
  - Option for `explain`, built by PR5.3d, whose drive verbs were its trigger: a cause
    of its own for a due run that no claim admits, and one each for a lapsed lease no sweep
    reclaims and a deadline no sweep cancels. The entry of PR5.3d says how.
  - Option for a live task whose enqueue instant is not readable, not built, with its
    trigger: a bounded read of such tasks beside the legs of `aged-tasks` and of the
    gauge of live tasks. A leg reads in the order of the stored instant, so a task
    enqueued past its bound is the last of its state, and a limit or the gauge's cap can
    stop the leg before it: it is then neither listed nor named, and what `stuck
    --older-than` exits with depends on `--limit`. DESIGN.md says so and a CLI case holds
    the three exits. The read would name such a task whatever the limit. It was not
    closed in the fold: on libSQL the index of live tasks is read by a range of the
    instant, and a value that is no integer needs a second shape of statement, which is
    more than the hour the option was given. Trigger: the first report of a corrupt
    instant hidden behind a limit, or the purge pull request.
- **PR5.3d the drive verbs and the operator drill**: DONE (#119). Exit test lines 38 and 39 of
  the operable alpha milestone, with lines 32 to 34 extended. The CLI gains `enqueue`,
  `emit`, `cancel`, `retry` and `sweep`, each one call of the store's port, and `tick
  --url`, one bounded pass of a hosted deployment over HTTP. `OperatorReads` gains
  `eventPayload` and `taskAdmission`, in the batches `event-payload` and `task-admission`,
  both read-only. `explain` gains three causes and fills the commands it suggests. No
  schema version is added. Two declarations the release alpha.1 published change, by one
  optional argument: `cancelTask` of core's `SchedulerStore` and of `LibsqlSchedulerStore`
  takes `CancelOptions`, which the fold of the review added and the published-surface file
  records with its reason. The maintainer confirmed that change on 2026-10-06. One engine statement
  changes its text and nothing else: each store's retry guard is now built by core from a
  record of the guard's conjuncts, so the corpus of `retry-task` differs by the one
  separator between two conjuncts. DESIGN.md section 3.11 holds each verb, the write
  window, `--yes`, `--target`, `--halt-rollback`, the retry causes, `tick` and the exit
  table. The registry holds 1412 mutations where main held 1344: thirty-two for what the
  five verbs require, send and answer, twelve for `tick`, three for the drill, seven for
  `explain`, four for how core decodes the two reads, eight for what the reads answer on
  libSQL against the engine, one for the store's cancel that spares a saga, and one for
  the port's check of that cancel's options. The base
  gate's arm is keyed on main's digest and exempts their sixty-one markers. It re-aims nine entries of main's registry, whose lines moved
  out of the libSQL store's `retryTask` into the record of the guard's conjuncts.
  - Where the build differs from the plan, and why. (1) The version gate has no list of
    its own. Every verb's twin passes at every version of the libSQL window, from 5 to the build's, so
    all five are allowed there and no verb needs a refusal: the window a read is held to
    is the gate, and a verb outside it exits 5 naming both versions. PostgreSQL and MySQL
    read their own version alone. A field in the command table that no verb would set was
    not kept. (2) `retry`'s naming read is not built beside the guard. The guard and the
    read are built from one record of thirteen conjuncts, which each store names once, so
    a conjunct the guard gains is read and must be given a cause. Thirteen conjuncts give
    the nine causes the comment on `retryTask` listed and a saga that began, less a task
    that is not there, which has no conjunct: nine causes and a tenth. (3) A later `emit`
    is still a write. It changes no payload, and wakes nothing in any state an engine path
    leaves, and the engine stamps the
    event's row, so the answer says `already-emitted` and the twin holds the stamp.
    (4) `explain` asks the engine's predicates before it calls the driver late, in a
    second snapshot, and reads a row that moved between the two as it stood. When an
    instant the predicates depend on passed between the two, it reads the facts again. (5) The
    never-started run of the drill is parked 130 seconds before the script runs, to wake
    15 to 24 seconds later, as a live driver would leave it. Its wake is then past by less
    than the grace of 120 seconds, so no owed move lists it and only its age finds it. A run parked longer ago than the grace is in the leg of runs past their
    wake as well. (6) A swept lease is not due at once: the engine holds the run for the
    backoff after a lease that ran out, so the drill writes down `pending-delayed`, a
    `waiting` verdict, for it. (7) `tick`'s child-process case is in `tick.test.ts` and waits for the child
    without blocking, because the listener it calls is in the test's own process.
    (8) `retry` of a task that is live at the read after a null answer exits 0, as
    `revived` when the task was failed before the write and as `already-live` when it was
    not. (9) `enqueue` prints a port's refusal only when it is of the queue or of the task name,
    and hides any other unless `--reveal` is given, because it may quote the key.
  - What each suggestion `explain` withheld now prints. `cancellation-deadline-passed` and
    `lease-lapsed-unswept`, once `stuck`, print `sweep --queue=<queue> --target=<target>`,
    where the target is the one of the store `explain` opened. `woken-unclaimed`,
    `pending-due-unclaimed` and `sleeping-past-its-wake` print `tick --url=<origin>`, the
    origin of `DURABLERUN_BASE_URL`, and with no deployment named they print `explain knows
    no value for --url of tick`. No suggestion carries `--yes`, and none names `emit`,
    `cancel` or `retry`.
  - Options settled. The option for `explain` that PR5.3c recorded is built: a due run no
    claim admits is `due-run-no-claim-admits`, a lapsed lease the sweep's scan does not
    answer is `lapsed-lease-no-sweep-reclaims`, and a deadline it does not answer is
    `deadline-no-sweep-cancels`. Each is `inconsistent` and suggests `inspect`, and the
    drill plants one and shows that a sweep and a tick leave it. The option for the legs of
    what the engine does not take has a trigger this pull request meets: `taskAdmission`
    selects the engine's predicate as a value, one flag to a predicate. The legs are not
    rebuilt here. This pull request changes no statement of `stuck-runs`, and the rebuild
    replaces three reads whose plans PR5.3c pinned, which is a pull request of its own.
    Trigger now: the first wrong answer the inference gives, or the next pull request that
    changes `stuck-runs`.
  - The fold of the one review (`postmortems/pr5.3d-drive-verbs-review.md`). It found 20
    things, none HIGH, two MEDIUM and 18 LOW, and 18 count. `cancel` decided its
    `--halt-rollback` refusal from a read made before the write. The store decides it now:
    `cancelTask` takes `CancelOptions`, and with `unlessSagaBegan` the cancel
    compare-and-set carries the saga conjunct on three stores, under the label
    `cancel-task`, whose second variant the corpus holds. With `--yes` the command always
    calls the port, and names a saga the store spared from the read after. The read of the
    retry guard asks a conjunct that computes only where its counters are in range, on
    three stores, with the least and the greatest 64-bit value of four counters planted on
    each. `tick` refuses a wait a timer cannot hold, reads its answer under a cap of 4 MiB
    as it arrives, and exits 6 for an answer that says try later. `explain` reads the facts
    again when an instant passes between its two reads, from the database time
    `taskAdmission` now answers. `enqueue` says what a repeat found, refuses a number a
    double cannot hold and an empty task name, and prints a refusal's words only when it
    is of the queue or of the task name. The drill learns `--yes` from `help --json`.
    One thing differs from what the review asked. It listed the router's own 500 among
    the answers of `tick` that should exit 6. Section 3.5 of DESIGN.md defines a hosted
    route's 500 with the code `internal_error` as its answer to a failure no retry cures,
    so that answer stays at exit 7 and every other 5xx exits 6. The libSQL plan reader's
    measured surface counts one more write without its WHERE, 80, for the new variant.
  - Option for a stored integer past what a JavaScript number holds, on libSQL, not built,
    with its trigger: the libSQL client refuses to hand such an integer over, so a read
    that selects one fails as a store outage. `inspect`, `explain` and the read `cancel`
    makes then exit 6, where PostgreSQL and MySQL list the value as corrupt and exit 10.
    No engine path writes such a value, main behaves the same, and the read of the retry
    guard selects no such column. The read would ask the client for integers in a form
    that holds them and let core's decoder refuse the value. Trigger: the first report of
    exit 6 from a database that answers, or the next change to how the libSQL executor
    reads integers.
  - Option for a number a double cannot hold in a hosted route's JSON, not built, with its
    trigger: `enqueue` and `emit` of the CLI refuse a document that holds a number which is
    not finite once it is read, reads as zero and is not zero as written, or is two to the
    53rd or more and would be stored in other digits, in any spelling. The hosted routes parse
    and write a document with the same two functions and refuse neither, so a task
    enqueued over HTTP with `1e400` in its parameters holds `null` there. The check would
    move into the function that parses a task's JSON, for every caller. Trigger: the first
    report of a value a hosted enqueue rewrote, or the next change to that function.
  - The fold of the narrow re-review of that fold (the same postmortem). It found no HIGH,
    no MEDIUM and 11 LOW, and nine count, 27 in all. Seven of the nine were made by the
    fold above. The options of `cancelTask` are held at the port's one check to an object
    whose `unlessSagaBegan` is a boolean, on three stores, so the option no longer fails
    open for `1` or `'true'`. `enqueue` and `emit` refuse a number by its value, in any
    spelling, and a number that reads as zero and is not. `tick` exits 7 for a 500 that
    carries a hosted route's error body, whatever its code, which withdraws the difference
    recorded above: `authorization_invalid` is permanent as `internal_error` is, and the
    refusal no longer says that a repeat does not cure it. `enqueue` answers a repeat when
    the task its key found cannot be read back, and the command table declares a fault at
    that read as `done`. `cancel` prints `sagaBegan` from a read after its call. `retry`
    without `--yes` says what `--yes` would do, by the reading it makes of a refusal.
    DESIGN.md section 3.10 says what makes the sparing cancel safe on each dialect, and a
    race case holds the outcome on three: with the completion-event lock left out of the
    cancel by hand it fails on PostgreSQL and passes on MySQL, and the section says both.
    The fuzz walks now send a cancel that spares a saga, about one cancel in five, with a
    check after each one the store answered true and a floor over a shard that one
    cancelled a task. The
    registry holds six more mutations.
  - Option for the retry guard's computing conjuncts, not built, with its trigger: a
    conjunct that computes with counters repeats its range conjuncts inside its own CASE,
    in the guard (`retryAdmission`) and in the read (`askedFlagOf`), though each range
    conjunct is a conjunct of the guard already, and the wrapper that asks one is written
    twice, once as text and once as a tree. It gives no wrong answer, on a statement that
    reads one task. One place would name what a computing conjunct is asked under and
    build both. Trigger: a measured cost on a hot path, or the next change to the retry
    guard.
  - Option for the race case's wait, not built, with its trigger: on PostgreSQL and MySQL
    the fixtures give a batch 750 ms of real time to reach the held row or the lock in
    front of it, because a server does not say which sessions of a shared database have
    blocked. A host slow enough to miss that would run the cancel first, and the case
    would fail for no fault of the code. The fixture would ask the server instead, by the
    locks waited for on its own tables. Trigger: the first failure of the case that a
    second run does not repeat.
  - Option for the walk's sparing cancel, not built, with its trigger: a walk's sparing
    cancel meets a live task that is rolling back in about one walk of seventy, so no
    floor holds that a shard meets the state its check is for. The walk would aim some of
    its sparing cancels at a task it saw begin its saga. Trigger: the next change to the
    saga conjunct of the cancel, or to the statement that carries it.
- **PR5.2c1 the terminal stamp and the retention row checks**: DONE (#116). Exit test line
  41 of the operable alpha milestone. No statement, no batch and no schema version is added,
  no released declaration changes, and core, the stores, the SDK and the CLI are unchanged
  outside one SDK test. The conformance package gains the `retention` surface, the
  fourteenth behind the one door, and `retentionViolations`, the fourth checker
  `engineHistoryViolations` runs. No terminal path the stamp cases run left
  `tasks.fence_at_ms` NULL or wrong, and no existing surface tripped a new condition. The
  registry holds 1259 mutations where main held 1245: two for the stamp a terminal batch
  writes, one for a batch shape with no stamp case, one for the helper's fourth checker, and
  ten for the three conditions and their edges. The base gate's arm was keyed on main's
  digest and exempted their nine markers. It re-aimed no entry of main's registry.
  - Where the build differs from the plan, and why. (1) The stamp cases, the cells and the
    three fixture cases are a surface of their own, `retention`, where the plan put them
    beside the lists they are generated from. Line 42 already names the shared `retention`
    surface, so the cases the purge will add to have one home. The cell's observer is in the
    poison matrix's file, beside the seeds and the invocations it reuses. (2) The second condition
    also names a spawn memo that holds no child handle, for a task that can still run its
    code. No replay can read such a memo as a child, so it names no existing task. (3)
    "Revivable" is read as the model reads it: a failed task whose saga never began. A task
    that is rolling back is live, and is held. (4) A wait has its task only when the task is
    in the wait's own queue, and its event likewise, because a completion event lives in its
    task's queue. (5) The findings of each condition are ordered by code unit, so the
    checker's answer does not depend on the order a database returns rows in. (6) The two
    tasks a cell is about are ended by the engine and not written by hand: the seeded task
    through `complete`, `fail` or `cancelTask`, and a second task through `cancelTask`,
    whose completion event is then deleted so that `record-task-done` has an outcome to
    record. The stamp the cell holds still on each of those two is one a terminal batch
    wrote. The base population's other ended rows are written by hand with no stamp, and
    the cell holds that they still carry none. (7) The stamp cases are generated from the
    shapes the SQL corpus declares for the terminal batch labels, where line 41 says from
    the labels. A label is not a path: `fail` and `fail-rollback` each compile to two
    shapes, and in `fail` a different statement ends the task in each. Core marks each statement that
    can end a task, and does not export the mark, so the list of statements is not read
    here. What the inventory holds is that every shape `corpus/labels.json` declares for a
    terminal label has a stamp case, that the case's batch is of that shape, and that the
    ended row names the statement the case names: `task`, `task-terminal`, `task-fail` or
    `cancel`. It does not hold a second statement in one shape that could end a task, and
    it holds a second path through one statement only where one is listed, as the
    rolling-back phase and a running task's cancellation are.
  - Seen failing. Before the checker existed the three fixture cases failed by name on each
    dialect. With `fence_at_ms: null` planted in core's generated update, all eleven stamp
    cases failed by their own assertion. Seven read a NULL ending stamp: the four of `fail`
    and `fail-rollback` that follow no retry or are refused one, the failed rollback whose
    retry cannot be placed, and the two sweep caps. The other four still read the ending
    instant: `complete`'s case failed on the stamp its task carried before the ending, and
    the three cancellation cases on a run row whose provenance pair the plant broke. The
    bent-store cases are what hold the ending stamp for those four. With the same plant on
    the `task-terminal` statement alone, the case of `fail` with a retry at the attempt cap
    and the case of the claim that timed out at the infrastructure cap failed, and the other
    nine passed. With the shape `fail/retrying` given no case, the inventory case failed by
    name. With the instant left out of the generated update, every stamp case written at
    the time failed by name as well. With it left out of `complete`'s task mirror, or of
    the cancel compare-and-set, core's build rules refused the batch, and the stamp cases
    written at the time that send it failed by name with the rule's message. The cells have no plant in the engine: every cell is run over a
    bent store instead, which moves the ended task's stamp after the label's batch, or sends
    nothing for the ended task, or clears the stamp of the task whose outcome
    `record-task-done` records, or moves the stamp of a child a replayed spawn found.
  - The one review of this pull request found no product defect and ten things about tests,
    tooling and wording, one of them MEDIUM, and `postmortems/pr5.2c1-fence-stamp-review.md`
    holds the round. Six count. Fixed here: the stamp cases, which ran one path for each
    label, are generated from the shapes the corpus declares, with an inventory case and
    four more paths; the `record-task-done` cells record the outcome of a task the engine
    ended; a cell swallows only the two refusals of a claim that is gone and holds that the
    label's batch was sent once the task had ended, which for a sweep is a sweep of its
    queue and names nothing of the task; the call shape "of a child" runs over an ended
    child; the
    sentence about the NULL plant says what each case read; and the comments of
    specs/Retention.tla name the twins as built. Built though they count 0: one builder each
    for a hand-written task row and run row, and the label type used where it was spelled
    out. What was not built is in the options below, each with its trigger. No review
    read the fold before it merged, which changes no product code: each change was checked
    by running it and by a planted defect. One read followed on 2026-11-08 and found 14
    things, none in engine code, and PR5.5b answers them.
  - Option for the helper's first case, not built, with its trigger: rename "names a defect
    of each of its three checkers", which the helper outgrew when it gained a fourth. A
    registered verdict names its case by title, and the base gate grades this pull request
    with main's registry, whose arm may add or re-aim entries and never change a verdict.
    The case's comment says which three it means. Trigger: the next pull request that edits
    `engine-history.test.ts`, whose base registry is this one.
  - Option for the spawn memo, not built, with its trigger: one definition in core of the
    name a spawn memo is stored under and of the child handle it holds, read by the SDK and
    by the checker. Today the SDK spells the prefix `$spawn:` where it builds the key, and
    reads a handle as an object whose `taskId` and `queue` are strings, and the checker
    spells each a second time. If the SDK changed either, the checker would read no memo and
    pass every history. One SDK case ties the two today, a parent parked on the one child it
    spawned, whose rows are then deleted: it fails if the prefix or the handle's two members
    change. It does not hold a memo stored under a counter, as a second spawn of one task
    name is, nor a member added to the handle that a replay would come to need. Trigger: a
    second reader of a spawn memo outside the SDK, or a change to what `ctx.spawn` memoizes.
  - Option for the stamp cases, not built, with its trigger: read the statements that can
    end a task from core, and carry the mark in the corpus. Core computes it for every
    statement of a batch (`writesTerminalTaskState`) and keeps it private. Exported as the
    mark of a tree-built statement is, and recorded beside each statement of
    `corpus/<dialect>.json`, it would let the surface ask a case of every such statement and
    not only of every shape. It changes core and the corpus's format. PR5.2c2 added a
    batch to core and to the corpus and did not build it: no statement of `purge-unit`
    ends a task, so the surface gained no statement to ask a case of. Trigger: a batch
    shape that holds two statements that can end a task. No check observes that shape
    arriving, and two rules of core stand in its way today. `run` refuses a statement that
    ends a task unless a follow-on of its batch records the completion event under that
    statement's stamp, and `addTaskDone` names that follow-on `event`, so a second one in
    a batch is refused as a duplicate statement name. A batch with two such statements
    therefore takes a change of `addTaskDone` first, and that change is where this is
    built.
  - The option for the cells, built by PR5.2c2, whose barrier grid builds a saga-failed
    task: a fourth pre-state, a task that failed with a saga, which `retry-task` refuses.
    Every write label is held over it, and the cells of `retry-task` hold a completed, a
    cancelled and a saga-failed task still and a failed one revived.
  - Option for the helper's reads, not built, with its trigger: one read for the four
    checkers. Today each checker reads its own rows, so a call of `engineHistoryViolations`
    sends five read batches where it sent four, and the retention checker's five statements
    read tables the others already read. One snapshot handed to four pure functions would
    send fewer batches than before this pull request. It rewrites the saga checker, which
    nine entries of main's registry name, so the base gate's arm would have to re-aim them.
    Trigger: a fifth checker, or an ownership test of the fault matrix that nears its 300
    second limit.
- **PR5.2c2 schema version 12 and the retention purge port**: DONE (#120). Exit test line 42 of
  the operable alpha milestone, and the first code that deletes a task. Schema
  version 12 adds the indexes retention reads through, on the three dialects. Core gains
  the `Retention` port, `purgeCandidates` and `purgeUnit`, with its one implementation and
  the purge's statements as trees, in the batches `purge-candidates` and `purge-unit`, and
  each store package exports a factory for it. Nothing an operator runs calls the port: no
  CLI verb, no hosted route and no driver call is added, and only a test purges until
  PR5.2d's `purge` verb. A statement tree that deletes from `tasks`, `runs`, `checkpoints`
  or `events` is refused unless the compare-and-set of a purge gates it. `FENCE_RELATIONS`,
  a released declaration, gains the two relations the purge's deletes follow, recorded
  under `changed`, and the libSQL plan reader counts a range over `fence_at_ms` as a due
  range. `specs/Retention.tla` changes only in its comments: its ledger maps `purge-unit`
  onto `PurgeChild` and `PurgeHolder`, and no action and no guard changed. Every store's
  spawn sends its batch once more when its insert lost and no task explains it, through
  one function of core, which landed as a failing case and then the fix. DESIGN.md section 3.12 holds the port, the
  batch, the cap with its measurement, MySQL's lock order and each property's twin. The
  registry holds 1448 mutations where main held 1412: eight for the rule that only a purge
  deletes, one for the row check of a completion event whose task is gone, nine caught by
  a block of the barrier grid, nine by a case of a condition no engine path reaches, three
  by core's cases of the batch, one for the spawn that sends once more, two for
  MySQL's index rules, and three for the port: what core's entry exports of retention, one
  reading of an argument's member, and the limit of a listing. The base gate's arm is keyed on main's digest, exempts their
  thirty-four markers, lists the four condition lines of the tree rule, and re-aims one
  entry of main's registry, whose line moved when the MySQL compiler's table of stamp
  indexes gained `tasks`.
  - What the maintainer approved, on 2026-10-06, each as built: the two relations
    `FENCE_RELATIONS` gained, with the `changed` entry of the published-surface file, and
    the `gate-changes:` entry that adds `fence_at_ms` to the libSQL plan reader's due
    columns. Each is a commit of its own.
  - Where the build differs from the plan, and why. (1) The red for SKIP LOCKED is a
    refusal when the batch is built. The statement grammar refuses every select modifier
    but DISTINCT, so no purge statement that holds SKIP LOCKED can be sent, and the contest
    fails by name with that refusal and not with a part unit. Line 42 says so now. (2)
    `purgeCandidates` pages by a cursor, its last task's ending instant and id. Without
    one, a page of units the barrier keeps would hide every unit behind it. (3) `purgeUnit`
    takes the unit's idempotency key from its caller, and the compare-and-set holds the
    row to that key, because B5's parent is parsed from the key before the batch is built.
    (4) The batch is eight statements. The unit's runs are stamped by an update before
    its waits are deleted, because a wait is reached through the run it names and a
    generated delete follows a stamp. (5) On MySQL the compare-and-set reaches a task that
    has a key through the key's unique index, so that it locks the key's entry and then
    the row, as a spawn does. The contest found it: 40 deadlock victims in 20 rounds
    before, and none in three runs of 20 rounds after. (6) On MySQL the last delete, of
    the task row, is a delete of one row by its primary key and its stamp, which the
    compiler admits for `tasks` alone. (7) The checkpoint cap is 200,000, measured, where
    the plan proposed 5,000. (8) The oracle reads a dump of the six protocol tables and
    each of them is compared afterwards, and two cases that stay in the suite show the grid failing for a
    purge whose delete lost its key and for one whose delete lost its stamp. (9) Once the
    batch has committed, core checks that each delete removed what the unit held when the
    compare-and-set read it, and throws otherwise. (10) `retentionViolations` gained no
    fourth condition for a completion event whose task is gone: the child-task row checks
    already name it, `completion-event-without-task`, and the surface gains a case and a
    mutation for it. (11) The saga row checker copied a task's list of checkpoints once
    for each row, which took 194 seconds over a unit at the cap. It gathers them in place
    now, and answers as it did. (12) PostgreSQL's plan pin is taken beside a history of
    2,000 units, because over empty tables the planner prices every path at nothing.
  - Seen failing, each by name. On libSQL, with the parent conjunct deleted, 16 blocks of
    the grid and the 4 consequence cases of a parent failed, and with the carry conjunct
    deleted, 16 blocks of the grid and the case of the woken run, by
    `wake-payload-mismatch`. On PostgreSQL, with SKIP LOCKED added to a generated delete's
    key selection, the contest and the case of `a unit that is gone` failed with the
    grammar's refusal. On each dialect the two cases of the spawn that sends once more
    failed before the fix. The two cases of a delete that lost its key and one that lost
    its stamp fail the grid for as long as the suite runs them. The first unfiltered
    reading of the new mutations found two caught on the wrong path, each fixed before
    this entry was written: the rule's last condition was aimed at the stamp of another
    statement, and a bent purge now reports what it threw, so that the case of a run in
    another queue fails under its own marker.
  - Found by the branch's own checks after the port was built, each fixed in a commit of
    its own. (1) The purge had been added to the fuzz walk for every caller. Three surfaces
    walk the engine for the states a walk leaves, with floors measured before the purge
    existed, and a purge takes the failed and the ended tasks they read: the case of the
    operator's admission read failed its floor of revivals on the three dialects, 4 where
    main reaches 8. The walk now purges only for a caller that asks, which the fuzz shards
    do, and every other caller's walk is what it was, draw for draw. (2) The spawn's second
    send minted ids of its own, so a minted id that something else already held was cured
    in silence where the spawn had always been refused, and two regression cases of main
    failed. The second send takes the ids of the first. (3) A read of the branch for what
    could be simpler found four gaps in its tests: the contest judged a row whose task is
    gone against the wrong reading, a MySQL case asserted what is always true, the corpus
    held one of the two shapes MySQL writes a purge in, and the port's refusal of a bad
    cursor had no case.
  - The one review of this pull request found no reachable way for the port to lose,
    duplicate or misattribute durable state, and four things, all LOW, and
    `postmortems/pr5.2c2-purge-port-review.md` holds the round. Three count. Fixed here,
    the two product ones red first: core's entry exported the builders of a purge, which
    took the barrier's inputs from their caller, and exports the factory of the port alone
    now, with the parent read from the key by the builder and the windows a type one
    function makes; the port read a member of an object argument a second time after its
    check, and takes one reading of every argument now; and the limit of a listing, with
    the refusal of options that are no object, had no case and has one, with a registered
    mutation. The fourth, a second count of a unit's checkpoints, counts 0 and is the
    option below. No review read the fold before it merged: each change was checked by
    running it, and each new case was seen failing, by its red commit or under its
    registered mutation. One read followed on 2026-11-08 and found 10 things, and PR5.5b
    answers them.
  - Option for the unit's read, not built, with its trigger: count a unit's checkpoints
    once. A purge counts them in the compare-and-set's cap check, where the count stops
    one row past the cap, and again, unbounded, in the read of the unit the deletes are
    held to. At 200,000 checkpoints on libSQL the two counts took 20.4 to 21.2 ms and
    16.0 to 16.8 ms of a 285.8 ms purge. The cap was measured with both counts in place,
    so its number stands. Trigger: a measured writer hold near the cap that matters to a
    deployment, or the next change to the unit's read or to the cap.
  - Option for the scheduler port, not built, with its trigger: one reading of each object
    argument, as the retention port takes. The scheduler port's check of strings reads a
    member of an options object, and a store's method reads it again: a member that
    answers its second reader another value is bound unchecked. The SDK hands the port
    values it has already read once, so no task's code reaches the second reading through
    it. Trigger: the next change to a port method that binds a member of an object
    argument.
  - Option for PostgreSQL's `tasks_terminal`, not built, with its trigger: `task_id` as a
    fourth column, which hands the candidates out in the order they are read in and
    removes the incremental sort of one instant's tasks (DESIGN.md §3.12). It changes
    schema version 12 on PostgreSQL and its measured costs. Trigger: a queue in which more
    tasks end at one instant than a page of candidates should read, as a sweep whose limit
    is raised past a few thousand would leave.
  - The options whose trigger was this pull request. Built: the saga-failed pre-state of
    the cells (the entry of PR5.2c1). Not built, each with what is left of its trigger
    where it stands: `inspect --key` in one batch (the entry of PR5.3b1), whose trigger
    moves to PR5.2d, and the mark of a statement that ends a task carried in the corpus
    (the entry of PR5.2c1), because the new batch ends no task. The remedy for a cycle of
    runs that hold each other's outcomes (the entry of PR5.2a) stays an option: its
    trigger is a unit seen kept that way, and no purge has run over a live history.
- **PR5.2d the purge verb and the simulated week**: DONE (#121). Exit test line 43 of the
  operable alpha milestone, and the first command by which an operator deletes a task
  and the rows of its unit. `pnpm cli purge` deletes through the retention port's calls and
  nothing else: a dry run unless
  `--execute`, with two required windows and no default, the store named again with
  `--target`, and refusals of a schema version that is not the build's and of a database
  whose test clock is set. The `retention-soak` surface runs a simulated week of 168 hourly
  arrivals under an hourly purge, beside the same week with none, on the three dialects.
  DESIGN.md sections 3.11 and 3.12 hold both, with what each test holds.
  - The retention port gained a third method, `purgeAdmission`, for the reasons a dry run
    gives: what each of the barrier's nine conditions says of one unit, in the read batch
    `purge-admission`. The read is built from the functions the compare-and-set is built
    from, and on every dialect the barrier grid holds it in each of its 780 cells against
    the oracle's own reading of each condition.
  - What the branch's own checks found, each before any reader of the branch did.
    The first run of the new read was refused by the statement grammar: a read may not
    compare a state with a bound value, and two conditions of the barrier bound the live
    states. Both now write those states into the statement's text, in the compare-and-set
    as in the read, so the SQL of `purge-unit` changed, its corpus entries were
    regenerated, PostgreSQL reaches the same rows through the same indexes with fewer
    binds, and the three registered mutations that quote those lines were re-aimed. The
    registry's self-test then refused the verb as it was first written, for two entries of
    main's: the handler repeated a line of `stuck` that a registered mutation finds by its
    text, and the change to what `retry` says of a task that is not there moved the lines
    another finds. A purge's limit is now read beside its windows, and that second
    mutation is re-aimed. The first whole mutation audit of the branch then caught 1466 of
    1468 mutations by their own verdicts, and two of the branch's new mutants failed on
    another path: one did not build, and one also stopped the count a purge holds its
    limit by. Both are rewritten, and each was seen failing by its own marker. Last, a
    measurement that issue 105 asked for found that a week on libSQL gives the event
    loop no turn, a pending timer firing once in 8 to 13 seconds. The week now asks its
    fixture for a turn at each simulated day, through a member of the fixture contract,
    `turn`, which every fixture implements, and a case that was seen failing first holds
    it.
  - Corrections of the plan, each as built. Line 43 asked for purged rows above zero in
    every counted table, and for the control to exceed the bound three times in each. Every
    batch that ends a run, or parks one otherwise than on an await, deletes that run's
    waits, so an ended unit holds none
    and the control's waits do not grow with the week: the floor and the vacuity check
    range over tasks, runs, checkpoints and completion events, and for waits the week
    holds that none outlives its run. The vacuity check is two ratios, the control over the
    bound and the control over what the purged week holds, because a bound built from the
    model does not move when the purge deletes nothing. `purge` takes no `--yes`:
    `--execute` is its one confirmation, and the receipt paragraph writes the command so.
    Line 44's bound named the failed units a dry-run purge reports kept, and a dry run
    lists a failed unit only under a failed window, so that clause is reworded. The option
    for `inspect --key` in one batch is settled where it stands, in the entry of PR5.3b1.
  - The walk of a purge is one function of core, `purgeWalk`, which the verb, the
    simulated week and the fault matrix run. It had been written four
    times, each with a page and a stopping rule of its own, and the pass the week showed
    was not the pass the verb ran: the verb kept the child of a failed parent that it
    purged later in the same run, and ended finished with nothing more to do. One walk is
    one pass, which takes what it frees. DESIGN.md sections 3.11 and 3.12 state its one
    bound, what a run costs, and what `finished` and `more` mean.
  - Option for a bound on the candidates one run examines, with a place to resume from,
    not built, with its trigger. One run walks every candidate from the oldest, and a
    candidate the barrier keeps costs a purge batch and a read on every run for as long as
    it is kept. Trigger: a queue on which `purge` reports more kept units than purged ones
    on two runs in a row, or a run an operator reports as slow for that reason. The bound
    and the cursor were built in this pull request, as a cap of 1,000 candidates a run
    with `purge --after <cursor>`, and taken out again, because both went wrong in ways
    the next builder must close. A resumed run must return to the kept units a later take
    freed: the one built here did no second tries once its bound stopped it, so a chain of
    resumed runs ended finished, with no more to do, and a unit standing that the barrier
    would let go. And a fixed command line must not starve behind kept units: the one
    built here examined the same thousand kept units on every run from the oldest and
    exited 0 having purged nothing, where the walk without a bound goes past them. What
    stands in its place: a page is no longer the limit, so the run that sent 32 listings
    to purge one unit behind 30 kept ones sends one, and DESIGN.md section 3.11 states
    what a run costs, which nothing bounds but the queue.
  - What holds the verb's purge is the model. The verb's test ran the walk on a second
    database and compared the two, which compared the walk with the walk once the verb ran
    it too. It now applies the oracle of line 42 to a dump taken before each command: the
    oracle must let go each unit the command printed, with its rows, and leave the dump
    taken after, and a run that says no more remain may leave no unit the model lets go.
    The fault matrix arms a fault at the listing or at a purge in the walk that purges,
    and holds what the report says of the unit in doubt. It also ran that walk again, in
    the actor the crash had killed, whose every later call the simulation rejects: on
    libSQL all 660 second purges failed at their first listing having examined nothing,
    so no cell ran a purge after a faulted purge. PR5.5b runs the second purge in a new
    actor and holds what it examines.
  - Option for a second try of only the units a take could have freed by a held outcome,
    not built, with its trigger. A unit kept by a held outcome or a wait is tried
    again after any unit left at all, because the walk does not know whose outcome a run
    holds. Measured over a port held in memory: 600 units whose outcome a standing run holds
    and one free unit behind them cost one walk 7 listings, 1,201 purges and 1,200 reads of
    the barrier, where 601 and 600 are needed. The worst case is the square of the
    candidates: a chain of 200 units, each kept by the one listed after it, cost one walk
    20,100 purges and 19,900 reads (PR5.5b measured it, and DESIGN.md section 3.11 states
    it). It sends more batches and takes nothing wrong.
    Trigger: a run an operator reports as slow on a queue of units kept by a held outcome.
  - Text output that no value can forge a line of was an option here, with its trigger.
    PR5.5b built it. In text mode a string printed as it is, so a line break in a value
    an operator typed wrote lines of the report: `sizes --queue` with a queue name of
    three lines printed `finished: true` and `more: false` as lines of their own, and
    `inspect` of a task id with a line break printed its second line as a field, on
    stderr. `--json` was not affected. The cursor of `purge --after` was a third such
    value, and went with the flag. `purge --queue` was a fourth, which this pull request
    added with the verb and which stayed: this entry did not name it. Escaping in the one
    text printer was not a few lines, because the message of a usage error carried a line
    break by design and printed through it. The trigger was a text report that a program
    reads, or a value that reaches a report from anyone but the operator who typed the
    command line.
  - The case of a week's turns runs a control week of its own on each dialect, because a
    control is shared within one test file and the case is in a file of its own, where it
    runs on every selected dialect. Its one test took 8.3 seconds on libSQL, 14.6 on
    PostgreSQL and 8.5 on MySQL. Sharing the control needs state across test files or a
    libSQL special case in the shared suite, so the time is recorded and the control is
    not shared.
  - What else the verb and the parser now do: a unit whose purge was sent and not answered
    is printed whole under `outcomeNotKnown`; a failure that leaves no unit in any list
    prints as any failure does; a flag given twice is refused by the parser, for every command;
    the list of the barrier's conditions is frozen; and `inspect --key` and `explain
    --key` say that a task the key found may have been retained out, and no more.
  - The rewordings of exit test line 43, each with its reason. (1) Waits are out of the
    floor of purged rows and of the vacuity check: every batch that ends a run, or parks
    one otherwise than on an await, deletes that run's waits, so an ended unit holds none
    and no purge of a correct store
    takes one. This was confirmed on 2026-10-06, while the work was under way. (2) The
    vacuity check is two ratios: a bound built from the model does not move when the purge
    deletes nothing, so the control over the bound cannot fail then, and the control over
    what the purged week holds does. This was confirmed the same day. (3) "The units the
    policy still holds" became "the units the model still holds": the bound must count the
    units the barrier keeps, a child under a parent that can run again and a unit whose
    outcome a run holds, and a policy alone does not say which those are. The model, the
    oracle of line 42, does. (4) "Applied until it lets nothing more go" was added to the
    set equality of a pass: the purge of a parent lets its child go, so one application of
    the oracle is not what a pass takes. That is true of the verb as well as of the week,
    because both run core's one walk.
  - Option for a read of the test clock's flag alone, not built, with its trigger: `purge`
    reads `queueStatus` for one fact, whether the test clock is set, and that read counts a
    queue's runs and tasks up to its caps. Trigger: a second command that needs the flag
    and nothing else of the queue, or a `purge` whose time is measured to be that read's.
  - The registry holds 1482 mutations where main held 1448: three caught by cases of the
    simulated week, one by the case of the barrier read, fifteen by cases of the verb, one
    by the case of a read by key whose task is gone between its two reads, and fourteen
    for the one walk and what came with it. Of those fourteen, six are caught by core's
    cases of the walk over a port held in memory, two by cases of the verb, one by the
    case that holds the verb to the model, and one each by the case of a flag given twice,
    of the frozen lists, of a control that holds nothing, of what a dry run lists, and of
    a week's turns of the event loop. Seven of the verb's fifteen were aimed again when
    the walk moved into core: three find lines of core's walk, three of the command's
    handler, and one of the command's reading of its windows.
  - The one review found seventeen things, four of them MEDIUM, and a narrow re-review of
    its fold found thirteen more, two of them MEDIUM and every one made by the fold.
    `postmortems/pr5.2d-purge-verb-review.md` holds both rounds, and 21 count. No review
    read the second fold, which is the last, before it merged: it was tested again. One
    read followed on 2026-11-08 and found 14 things, two of them MEDIUM, and PR5.5b
    answers them.
- **PR5.4 the recurring workflow, alpha.1 in the loop, and the receipt checker**: DONE (#124).
  Exit test line 44 of the operable alpha milestone, which says what was built and which
  cases hold it. `periodic-digest` joins the hosted example, a week of it runs on the
  release alpha.1 inside the compatibility harness with the current CLI as its operator,
  `pnpm cli selftest` sends the commands' batches to a queue of its own, the week receipt
  has a checker, and the workflow of the maintainer's week lands off. DESIGN.md section
  3.11 holds `selftest` and the receipt, and the README's section "Operating a
  deployment" holds the order of an operator's steps and the sealed injection. Receipt M1
  stays NOT MET: it is the maintainer's week.
  - What PR5.2d handed it is built. The week's count of periods reads a unit that a purge
    printed under `outcomeNotKnown`, by the sha256 of its key, as it reads a unit a purge
    printed as purged, and "counts a period whose purge was sent and not answered: a lost
    answer loses no period" holds it.
  - What the week on alpha.1 found, which the plan did not have. The harness holds every
    digest unit a purge printed to the rows the receipt's bound allows a unit. A completed
    digest held two runs: a sweep had taken its first back from a worker that died. A
    failed one held five. The soak's shape, which the bound was built from, has one run.
    So the bound of runs allows, beside a unit's one run, every run a purge report or a
    lookup shows a unit held beyond its first. A unit whose purge was not answered prints
    no rows, so it is allowed the five attempts of the default retry policy. Every other
    table keeps the bound line 44 wrote. alpha.1 and the build agreed on every row.
  - Corrections of the plan, each with its reason. (1) `periodic-digest` requires its
    parameters, the repository and the ref, so receipt M1's enqueue and the workflow pass
    `--params`. A digest that guessed a repository would read the wrong one for a week.
    (2) `selftest` declares every batch label of the command table but four, and the table
    names the four with the reason. Two are a migration's, sent only below the build's
    version. Two are a sweep's, sent for a run a worker claimed, and the ports the CLI
    opens hold no claim. Line 44 said every label. (3) `selftest` takes only the build's
    schema version, as `purge` does, because the batches it sends are that version's. So
    the order is: migrate the branch, then run the self-test on it. (4) Its refusal of a
    queue that holds a row sends two reads, the recorded version and the queue's row
    counts, and exits 2 with `queue-not-empty`. The plan said nothing is sent, and a
    command cannot know a queue holds rows without a read. It is not exit 6, so line 34's
    claim that exit 6 is safe to repeat stands. (5) A call that answers otherwise than the
    engine does exits 11, `failed`, a new exit code: no older code means that a database
    took a batch and answered it wrong. (6) Five of its calls answer of its queue what
    they answer of an empty one, because what would tell the two apart is a claimed run or
    a unit a window old. A case names the five, and for every other call but the read of
    the schema version it requires the run to fail when that call is routed to another
    queue, or, for the clock, answers no instant. (7) `purge` is no longer the
    one command that calls the retention port: `selftest` sends each of its calls once,
    and deletes nothing. (8) The seal is the sha256 of the task id, the cause as `explain`
    names it and the nonce, each followed by a line feed. The second person injects,
    waits until the deployment has taken the task, and publishes before the start
    sample, so the start sample counts the injected task's rows as they stand once
    taken. The receipt carries the instant the
    maintainer attests the hash was published, and the checker refuses one after the
    start sample. (9) The checker refuses five things line 44 did not list: a sample taken
    under a test clock, a receipt of a kind it does not know, a member that is missing or
    of the wrong type, a failed-window dry run that is not whole, and one whose failed
    window is longer than the shortest the verb takes, 3,600 seconds, because a dry run
    under a longer window lists too few failed units and the bound drops their rows. It
    reads the failure of a purge the store failed before any unit, by an outage or a
    permanent error of its own, as a run that took nothing and did not finish, so a day's
    reports go into the receipt as they were printed. A refusal of the command is no run:
    a day that holds one is malformed, and one refused because the test clock was set
    refuses the week as `test-clock-set`. (10) The checker's
    cases are in packages/cli/test and not in apps/dogfood/test, because the mutation
    audit reads test files under packages/ only, and they hand the checker documents the
    CLI prints. (11) The example's own tests run over the build's packed tarballs in
    `pnpm verify:packages`, as they did before. What runs on alpha.1 is the week.
  - What `selftest` leaves in its queue: two cancelled tasks, each with its run and the
    event the engine writes as a task ends, and the one event it emitted, seven rows. On
    PostgreSQL the row that locks the emitted event's name stays too. A purge takes the
    tasks once they are a window old, and no purge takes the emitted event. It is for a
    branch or a snapshot.
  - Options not built, each with its trigger. A `selftest` that claims a run, so that it
    sends the two labels of a sweep it does not send: the CLI's ports gain a claim, or a
    database is found to take every batch `selftest` sends and refuse one of those two. A
    command that assembles a week receipt from the workflow's artifacts: the maintainer's
    first week. The workflow enqueues the hour it runs in, so a schedule that runs late by
    a whole hour skips a period, and the floor of 160 of 168 absorbs it: a week that
    finds fewer than 160 periods for that reason alone. The daily sample has no such
    floor: a daily run that starts more than an hour late, or is dropped, leaves two
    samples more than 25 hours apart, and the checker refuses the week as
    `missing-daily-snapshot` unless the maintainer starts the operation `daily` by hand
    in time, which the README says how to do. An alarm for a daily run that has not
    started is not built: a week refused for that cause. A bound of runs for each
    sample: the runs a unit held beyond its first are summed over the whole week and
    allowed at every sample, and each unit whose purge went unanswered adds four, so one
    purge that lost its answers loosens the bound of runs of every day, the earlier
    ones included. A purge report prints each unit's `endedAtMs` and each sample has
    its instant, so a bound of each sample can be built. Its trigger: a receipt
    accepted on a week whose purge lost an answer, or a first request for a bound of
    each sample. A mutation audit that reads test
    files under apps/: a second app whose cases need it. Decoders that mark their own
    refusals: `selftest` reports an error it has no name for, thrown after a batch of
    the step answered, as the database answering otherwise (exit 11), and that rule
    reads when the error was thrown and not who raised it, so a defect of the CLI at
    that point exits 11 too, with the error's class under `found`. A decoder that marks
    the errors it raises would tell a refused answer from a defect of the program. Its
    trigger: a first exit 11 that is traced to the CLI and not to the database.
  - The week adds 16 seconds to the compatibility harness: on one loaded host the harness
    took 22 seconds at the base and 32 at the head. Under heavier load the same run took
    60 seconds, the week 37 of them. CI's verify job has a 120 minute limit.
  - The fold of the one review (`postmortems/pr5.4-week-receipt-review.md`). It found 14
    things, none HIGH, four MEDIUM and ten LOW, and all count. The bound allows the injected
    task the rows it comes to hold after the start sample, which the
    week on alpha.1 measures for both kinds through the operator's cancel. `selftest` reads
    each label it prints from a record of the batches sent, which the opener keeps, and the
    step that was running names the label that failed. An answer it cannot read exits 11 and
    not 1, and the labels of the step's call and every label the step was answered under
    print `unexpected`. The checker reads the failure of a purge that reached no unit as a
    run that took nothing, and refuses a failed window over the shortest by a name of its
    own, its thirteenth cause, with a ninth doctored receipt. The example refuses a ref that
    holds a dot segment, sends the requests of both of its GitHub readers through one
    function, reads the SHA alone, and says the schema is ready at the release's own version.
    The cases of the week's workflow run under the job's shell, its daily step stops by
    itself at a report it cannot read, and its header says which commands name a target. The
    README's steps of the sealed injection say when to seal and how to clear. One thing
    differs from what the review asked: `stats` and `sizes` gained no `--target`, because a
    read takes none, so the three sentences that said otherwise were corrected. A bound of
    runs for each sample is recorded among the options and is not built.
  - The second round, on that fold alone. It found nine things, all LOW and all made by
    the fold, and all count, so the two rounds hold 23. Five are fixed. The reader of a
    purge that reached no unit took any failure of the command, and it takes only a
    store's own failure now, with a purge refused under a test clock refusing the week for
    the clock. The allowance of the injected task held a wait the README's steps put
    before the start sample, and it is one event now, measured from the moment alpha.1
    has taken the task. A step of `selftest` that ended on a named error after its batch
    answered printed that batch's label `ok`, and it prints it `unexpected` and names it
    now. The opener kept the record of batches for every command, and keeps it for
    `selftest` alone now. The case of the README's causes read to the end of the file,
    and reads the sealed injection's own section now. Two are recorded and not built:
    decoders that mark their own refusals, among the options above, and one recorder of
    labels for the CLI and the tests, under PR3.3e. Two change nothing: three fixes of
    the fold that had a plant and no red commit, as the fold was told it may, and a
    step's line that prints its own call's labels beside the label that failed. No review
    read that last fold before it merged: it was tested again. One read followed on
    2026-11-08 and found 10 things, and PR5.5b answers them.
  - One more finding, after both rounds, from a read of DESIGN.md against the code: the
    24th. `selftest` printed a text a database answered under `found` with no `--reveal`:
    a state as an operator's read answers it, which is the text the row stores, and an id
    as a spawn, a read by key or a listing answered it. A state it prints now goes through
    the function every command prints a stored state with, an id is compared and what
    prints is whether it is the expected one, and the generated case of bent answers
    requires that the word that replaced every text is nowhere in the output.
  - The registry holds 1528 mutations where main held 1482: seventeen caught by cases
    of `selftest` and of the opener, twenty-two by cases of the week receipt's checker,
    and seven by cases of the week's workflow.

- **PR5.5b the reads of last folds**: DONE. Outside the exit test of the live week
  milestone. Each of the twelve pull requests of the operable alpha merged with a last fold
  that no review followed. One review read each of those folds on 2026-11-08, all but
  PR5.0's, which changed only the record of a plan. This pull request answers ten of the
  eleven reads, and another pull request answers the read of PR5.3a's fold. The ten found
  124 things, none HIGH and 15 MEDIUM. This pull request fixes or corrects 96 of them,
  lists 17 that it does not change, counts 9 that need no change and names 2 that other
  pull requests own. `postmortems/pr5.5b-last-fold-reads.md` has a section a read and a row
  a finding. The entries below and the ten postmortems that said nobody read those folds
  now say that one read followed.
  - Eight fixes have a red commit before them. A first `purge --execute` left behind a
    child whose parent it had listed as gone, and the walk now counts a unit as having
    left however it left. The retention port refused an object, where it reads a number or
    a string, with an error of no kind it names. `explain` called a task stuck that its own
    timeout moves. `enqueue` and `emit` stored a large number with a fraction as another
    number. `cancel` exited as a failure after the store had cancelled the task. A cancel
    whose switch to spare a saga was misspelt halted the rollback. `retry` told a completed
    task it holds a row that no engine path writes. The eighth is the fault matrix, below.
  - The fault matrix ran a purge again after a crash in 660 cells. The actor the crash
    had killed sent that second purge, the simulation rejects every later call of a
    crashed actor, and each of the 660 failed at its first listing having examined
    nothing. A new actor sends it now, as an operator's second command is a new process.
    All 660 are answered: 404 examine at least one candidate and purge 2,272 units between
    them, and 256 find nothing left to examine. The cell's judge requires both.
  - An answer of the CLI that does not exit done says in its type whether it is a snapshot
    or a refusal, and the mark a handler set by hand is gone. One function writes every
    line of a text report. A window's statement of `stuck` reads one row past the window.
    Two clauses of the retention model that no property holds have an executable twin each
    outside the model.
  - The registry holds 1678 mutations where main held 1604: 74 registered on the guards
    this pull request adds or found unheld, and 26 aimed again.
  - Two comments of `specs/Scheduler.tla` described the purge as not built. They say what
    it does now.
- **PR5.5c one reading of a store URL**: Outside the exit test of the live week
  milestone. A review read the last fold of the read-only CLI's pull request after that
  pull request had merged, and reported thirteen findings on main. This pull request
  answers them by one rule: a store URL is read once, in its store package, and the driver
  is handed that reading and never the URL's text a second time.
  - Core gains `readServerUrl`, the one reader of a server URL. It reads the scheme, the
    user name, the password, the host, the port, the path and the query members once. It
    takes only the schemes and the query members its caller lists, and it refuses any
    other URL by a sentence that holds nothing of the URL. The target it names is the
    host as the URL writes it and the port as the number read.
  - Each store package gains `readStoreUrl` over a reader of its own. PostgreSQL takes
    the members `sslmode` and `options`, MySQL takes `ssl-mode`, and a libSQL server takes
    `tls` and `authToken` and no user name or password. A libSQL file URL names no host
    and holds no query, but for `cache` on a database in memory. The PostgreSQL and MySQL
    drivers are handed an object of the parts read. The libSQL client takes only a URL,
    so it is handed one rebuilt from the reading, and it reads that one itself.
  - The CLI holds no model of a URL parser. Its own reading of a store URL's scheme and
    target, its table of the schemes a parser treats specially and its authority refusal
    are deleted. `--target` is checked against the target of the reading the store
    connects with, and a URL its store refuses exits 2 with the store's sentence.
  - `migrate` takes `--reveal`, and a case walks the command table so that every command
    that opens a store takes it. MySQL's note on version 10 says that its statement
    waits, with no bound, behind every open transaction on `events`.
  - A generated sweep writes a marked secret into every position of a store URL, on every
    scheme the CLI opens, and runs a read and two writes against a port where nothing
    listens. It requires that the URL is taken or refused as the rule says, that no run
    of the secret's characters prints in any stream, and that every connection goes to
    the host `--target` names.
  - The registry holds 1738 mutations where main held 1678: sixty-six registered on the
    readers and the sweep, and six of the CLI's own reading retired with the code they
    mutated.
  - Option for the libSQL client's second reading, not built, with its trigger: a
    committed case that draws URLs and compares what the client dials with the reading.
    A run of 300,000 drawn URLs outside the repository found none that differ. Trigger: a
    release of the libSQL client that this repository takes, or a libSQL URL found read
    two ways.
  - Option for the sweep's member names, not built, with its trigger: read the names
    from each driver's own list of options. The sweep writes the names this repository
    lists, so a name a driver gains is not swept. Trigger: a driver release that this
    repository takes, or a member a store reads and the sweep does not write.
  - Option for the refusals' advice, not built, with its trigger: a case that follows
    what each refusal says to do and requires that the result is taken. Trigger: a
    refusal found whose advice is itself refused.
  - Option for the catches that read `--reveal`, not built, with its trigger: one case
    for each catch, the first for the catch around a step of `selftest`. That catch can
    drop `--reveal` with every test of the CLI passing. Trigger: a change to that catch,
    or a command that gains a catch of its own.
  - Option, not built: a route for a private CA and for the driver members the closed
    sets refuse (PostgreSQL and MySQL), after the week. When it is built it decides
    whether a TLS setting stated in both places is refused, as a token stated in both
    places is.
  - Option for the list of what changes for a caller, not built, with its trigger: a run
    of the sweep's URLs at the merge base and at the head that prints every URL one takes
    and the other refuses, and every URL they dial differently. The list in a pull
    request is written by hand. Trigger: a change to a member set or to a refusal of a
    reader.
- **PR5.6 a store's refusal of a credential, typed**: DONE. Exit test line 45 of the live
  week milestone, which says what was built and which cases hold it. Core gains
  `StoreAccessRefusedError` for a store that refuses the credential it was given or what
  that credential may do, and one definition of the kinds of failure an executor raises,
  `STORE_FAILURE_TYPES` with `storeFailureKind`. The three executors decide the type from a
  value the driver's error carries, a worker pass treats it as an outage, the hosted handler
  answers it 503, the CLI exits 4 for it with the kind `store-access-refused`, and the week
  receipt's checker reads the kind. It also gives the week's workflow a repository variable,
  `DURABLERUN_WEEK_COMMIT`, that pins the commit it runs, and puts in the README that the
  workflow is turned off at the end sample. DESIGN.md sections 3.2, 3.4, 3.5 and 3.11 change
  with it: the kinds and their codes, the conformance surface, the hosted answer, and the
  exit table with its paragraph on exit 6 and its paragraph on the week receipt.
  - The codes. PostgreSQL: SQLSTATE class 28 and 42501. MySQL: 23 error numbers, and a case
    on a real server reads the server's own list of error names and requires each name that
    says an account was refused to be in the set or to have a stated reason not to be.
    libSQL: the HTTP status 401 or 403, read from the number the client keeps on its error.
    A code an executor does not know keeps the type it had. Each code was dropped in turn,
    and a case failed by name for each.
  - The consumers. The SDK's control of a pass, the hosted handler, the CLI and the
    conformance contest's booking of a failed call each hold a record keyed by core's kinds,
    so a kind with no entry fails typecheck. Who pays does not change: the SDK gives the
    type the control of an outage, so the pass ends as it ends on an outage and spends no
    attempt.
  - What changes for a caller. A wrong password or token exits 4 where it exited 6. A
    statement the credential may not send exits 4 where it exited 7 on PostgreSQL and MySQL
    and 6 on libSQL. The hosted handler answers that statement 503 where it answered 500 on
    PostgreSQL and MySQL, so `tick` exits 6 for such a deployment where it exited 7. `tick`
    keeps its own exit 4 for the tick token.
  - The one exception to exit 4. A read that follows a write the store answered exits as the
    command table declares, 0, and the command reports the refusal as not read, as it
    reports an outage.
  - What is not typed. A `ws:` or `wss:` URL, whose client carries the status only in a
    message. A libSQL server's 400, which a server answers for any request it cannot read. A
    hosted libSQL server's answer to a write under a token that may only read, which is not
    known. A case holds each of the first two an outage. On PostgreSQL, a login the client
    declines to send and a role with no USAGE on the store's schema, which the server
    answers with no access code. Cases on a real server hold what each is answered today,
    and PR5.6b below is the change that types them.
  - The week's workflow fetches the one commit `DURABLERUN_WEEK_COMMIT` names by its full
    id, checks it out and reads the id back, and a value that is not a full id stops the job
    before any step that opens the store. It then fetches main and stops when the commit is
    not in main's history, or tracks a file named `week-*`. Its steps stay main's. The
    README's section on a week says which commit prints the documents of a week, that the
    workflow is turned off at the end sample, and what a purge that exits 4 means.
  - The week receipt's checker gained the one kind and did not move. One case hands it the
    document the CLI prints for a purge under every kind of core's definition.
  - The registry holds 1584 mutations where main held 1528: 56 new and seven aimed again at
    the lines that replaced theirs. Of the new ones, 23 are the MySQL numbers, two are the
    list those numbers are held to from both sides, three are the libSQL statuses and their
    order before any reading of text, ten are the answer the libSQL executor keeps a
    refused status under, two are the PostgreSQL codes, two are core's definition, five are
    the consumers, two are the SDK's ends of a pass, one is the checker's kind, and six are
    the workflow's pin. The registry's own copy of the MySQL numbers is held to the
    executor's list by the registry's self-test.
  - The fold of the first review (`postmortems/pr5.6-store-credential-error-review.md`). It
    found nine things, none HIGH, three MEDIUM and six LOW, and all count. A libSQL 401 or
    403 under a JSON body with a `message` member is an access refusal, through a `fetch` of
    the executor's. The two PostgreSQL refusals above are the same on main and are held by
    cases, and DESIGN.md says which codes are typed. The workflow holds the pinned commit to
    main's history. The server fixtures drop every reader at their close. DESIGN.md names
    the MySQL login refusals outside the list, and the README says which refused tokens
    were measured.
  - The fold of the second review, which read the fix for the libSQL finding and nothing
    else. It found nine more things, none HIGH, one MEDIUM and eight LOW, and all count,
    which makes 18 for the pull request. The executor's `fetch` had rewritten every 401 and
    403, read its body and copied its reason phrase. So an odd reason phrase or a body cut
    short was an outage, a body that never ends was no answer, and a page of 300 kB was the
    error's message. The `fetch` now rewrites one answer, a 401 or a 403 whose content type
    is exactly `application/json`, hands it on with the body unread under
    `application/octet-stream`, and hands every other answer on as it came. The message of
    such a refusal is the status line and no longer the server's `message` text. The
    executor takes the runtime's `fetch` once, when its module loads. One case compares a
    client the executor opens with a client made without the `fetch` over 294 generated
    answers.
- **PR5.6b the PostgreSQL refusals with no access code**: TODO. Deferred from PR5.6, and
  outside the exit test of the live week milestone. PostgreSQL refusals that carry no access
  SQLSTATE: a login the client declines to send (no password against a SCRAM server) and a
  role with no USAGE on a schema on its search path. Both are answered as before this
  change. Named change: PR5.6b, after the week. PR5.6 holds what each is answered today by
  cases on a real server, and DESIGN.md section 3.2 says what the answers are.
- **PR5.7 the model's wake fields**: DONE. Outside the exit test of the live week
  milestone. `specs/Scheduler.tla` said a suspension, a chain and a completion leave a
  run's wake fields as they were, and the stores clear them. The model now says what the
  stores write at every transition that touches a wake. No store SQL and no engine
  TypeScript changed.
  - The model. `SleepSuspend`, `VoluntaryChain` and `CompleteRun` clear the wake through
    one definition, `ConsumeWake`. `WakeConsumedByItsPass` holds that a run whose worker
    was handed a wake holds none after the transition that ends that pass without
    failing it. `PayloadAuthority` gains the clearing as a fourth channel.
    `WakeEventAuthority` holds that a run's wake event changes in three ways only: a new
    await, a successor's row coming into use, and the clearing. The header note says
    which transitions clear a wake, which keep it and which carry it, and what that puts
    on the SDK.
  - The scope. A run parks on an event and later sleeps only with two hops, and no
    configuration had two, which is why TLC passed the old model.
    `specs/SchedulerWake.cfg` checks safety at two hops, and five vacuity probes witness
    a woken run that sleeps, chains, completes, has its launch put off, and is reopened
    after a lost launch. `scripts/tla.sh` lists the small configurations of the
    scheduler model once, the ci scope and the full scope both run that list, and the
    structure check refuses a `Scheduler*.cfg` that no scope runs. Three cases of
    `tla-artifact.test.ts` hold each scope that reaches a wake to the four properties of
    a wake, to the constant that reaches it, and to probes that run at the scope's own
    constants. A fourth holds the ci scope, each small configuration and one liveness
    group to those four properties, from one list.
  - The executable twin. Four conformance cases, on every dialect, read what the next
    claim hands after each transition: the four suspensions, a completion, a launch that
    is put off, and the reopen of a lost launch. The last two run with a wake a timeout
    left, which no payload property of the model reaches. The registry gains four
    mutations, one for each case. Two libSQL-only regression cases that the new cases
    cover on every dialect are retired.
  - What the read of the code found outside the model. The SDK could lose a timeout that
    a wake carried: a pass that was handed the timeout and suspended before saving it
    left nothing for the next pass to read. No code changed here. PR5.9 fixed it, under
    exit test line 46.
  - The folds of two reviews (`postmortems/pr5.7-model-wake-fields-review.md`). The
    first found 12 things, none a product defect: three MEDIUM and nine LOW, about what
    the new scope and its probes held, a transition with no case, and sentences. The
    second read the fold and found 12 more, all LOW: the fold's new property was held in
    two of the five configurations that list it, and the rest are sentences, a name and
    three limits of the checks. All 24 count.
  - Option, not built, with its trigger: a mutant list for `Scheduler.tla`, as the side
    models have. The mutants of this pull request were run by hand, and nothing re-runs
    them. Trigger: the next property added to the scheduler model.
  - Option, not built, with its trigger: a small configuration with both an
    infrastructure retry and a hop. A claim-timeout successor that carries no wake
    passes the four configurations of the ci scope, and only
    `specs/SchedulerLiveness2.cfg`, which the full scope runs, refuses it. On the code
    side the generated successor-carry cases hold that carry on every dialect. Trigger:
    a change to `SweepClaimTimeout` or to what a successor copies.
  - Option, not built, with its trigger: a case for the wake a second reopen keeps. A
    reopen that keeps the wake the first time and clears it from the second on passes
    all 3979 conformance cases on libSQL, and the one case it fails elsewhere reads the
    text of a statement. Trigger: a change to the reopen statement.
  - Option, not built, with its trigger: holding the full scope's launches and its heap
    shares. A full scope that launches four of the five liveness groups, and a share of
    the heap that is wrong at every budget but the one the case uses, both pass
    `tla-artifact.test.ts`. So does a single target, which is what a nightly job runs,
    made to run another group's file. Trigger: the next change to how `scripts/tla.sh`
    splits its memory or launches its groups.
  - Option, not built, with its trigger: a configuration with a second event. The
    `AwaitMiss` arm of `WakeEventAuthority` has no mutant that it alone catches: with
    one event an await that parks under another event than the wake it held is
    unreachable, and `WaitIntegrity` refuses the await mutants first. Trigger: a change
    to what an await writes over a wake its pass still holds.
  - Option, not built, with its trigger: reading every `PROPERTY` block of a
    configuration in `tla-artifact.test.ts`. It reads the first block, up to the first
    comment or keyword line, so a property listed under a second block reads as not
    listed. That refuses a correct file and passes no wrong one. Trigger: a
    configuration with a second block, or with a comment inside one.
  - Option, not built, with its trigger: comparing the specification a probe runs with
    its scope's. `specs/ProbeNoWokenRunIsReopened.cfg` runs `Spec` where
    `specs/SchedulerCI.cfg` runs `SpecFair`, and the test compares their constants
    only. Fairness does not change what is reachable, so the probe is sound today.
    Trigger: a change that makes the two specifications differ in `Init` or `Next`.
- **PR5.9 a timeout handed to a pass is not lost**: DONE. Exit test line 46 of the live week
  milestone, which names the cases. The SDK loads a pass's checkpoints in one place,
  `replayCheckpoints`, and that place stores the answer of the wake the claim carried, under the
  next order number, before the task function runs. `ReplayContext` takes only a list that place
  returned for its run, and takes it once. A sleep that starts while a recorded result is still
  unhanded takes an order number. Every pass owes one turn of the event loop before the first
  numbered result it hands over, so two flows that share a step name are handed the same rows by
  the pass of a wake and by the pass after it. No batch's SQL and no model changed. DESIGN.md
  section 3.2 says the rule.
  - What a first pass answers was measured and is not changed here. A pass whose await parked
    the run and whose sleep's suspension is then refused answers `lease-lost`. The inline driver
    reports it `crashed`, and the dogfood runtime counts a failure of the infrastructure. The
    run's durable state is right: nothing is swept, relaunched or billed. The case `known
    boundary: the first pass of an await beside a sleep, where the await registers first,
    answers lease-lost for the sleep's refused suspension, and the run and the task are as the
    await parked them` pins it, and the live week's deferred paragraph names PR5.9b. Two awaits
    joined the same way answer `suspended`.
  - A new call made ahead of the await its wake answers holds the claim for one beat of the
    heartbeat, half of the lease, where main did not wait: on the pass of the wake, and on a
    later pass that makes such a call. Four cases titled `known gap` in `wake-answer.test.ts`
    pin the shapes. A rule that spared a call made beside no other was built and withdrawn: a
    flow that waits for an `emitEvent` is no call the context counts, and where that flow leads
    to the await the rule handed two flows that share a step name each other's rows.
  - Two shapes that main has too hand two flows that share a step name each other's rows: a
    sleep made alone while another flow is between calls, and an `emitEvent` whose store call
    takes longer on one pass than on the next. Both are pinned as known gaps there, and the live
    week's deferred paragraph gives them and the wait to PR5.9b.
  - A permanent answer of the store to the loader's two writes ends the pass `aborted` before
    the task function runs. On main the await made that write, and a task that caught the
    await's error went on. One case pins the new answer.
  - The watch is on every store a test of the SDK builds. A direct call of the worker in a test
    is held by it, because the watch reads the port and not the worker. It requires the order
    marker, under the next number, before the answer.
  - The registry holds 1600 mutations where main held 1584: fifteen caught by cases of
    `wake-answer.test.ts` and one by the generated surface. Four mutations are aimed again at
    lines this pull request changed.
- **PR5.8 the week's receipt**: TODO. Exit test line 47 of the live week milestone. It adds
  the receipt of the maintainer's week under `receipts/`, with a case that runs the checker
  on it and reads the windows of its daily purges, and records receipt M1 met.

## Phase C — cloudification (first cloud touch; any time after Phase 2)

- **PRC.1 Turso Cloud store wiring**: remote `libsql://` URLs + auth in
  store-libsql; the remote-claw readiness gate; env scheme (marketplace
  per-db creds vs fleet `TURSO_API_TOKEN`/`TURSO_GROUP_AUTH_TOKEN`).
  - **Triggered residual — full hosted dialect enrollment:** PR #15 proves the
    selected claim path against the deployed Turso parser, not every labeled
    batch. Enroll the identical conformance fixture against an isolated hosted
    database when PRC.1 supplies safe ephemeral database lifecycle and
    credential handling; do not turn the current production dogfood database
    into a destructive all-operation test fixture.
- **PRC.2 Vercel app + serverless tick**: `apps/web` routes (`/api/tick` GET
  cron + POST ping/QStash with auth, `/api/worker` HMAC, tasks/events/inspect);
  QStash alarms with (shard,t) dedup; `vercel.json` cron; preview-deploy e2e
  re-running the Phase 2 chaos scripts.
- **PRC.3 probes + prod dogfood**: empirical probes (Free-plan archival,
  Platform-API rate limits); a production dogfood job.

## Phase 6 — dedicated placement (build only when dogfood demands it)

- **PR6.1** RunStateStore port + inline impl refactor (zero behavior change).
- **PR6.2** per-run DB store: fence meta row, warm pool protocol, janitor.
- **PR6.3** delivered-wait materialization, successor pointer carry, PITR
  restore tooling.
- **PR6.4** EndingFeed port + reconcile consumers (SPEC-FIRST). Token-bearing
  signals preserve the exact `(runId, claimToken)` identity and stale or
  mismatched signals stutter. A tokenless signal is ignored until this PR
  models and adds one atomic scheduler-store operation that reads the current
  claim, proves no heartbeat landed after the feed's cutoff, and expires that
  same claim without a read/write race; a separate read followed by
  `expireLeaseNow` is not sufficient.

## Phase 7 (optional) — WDK spec-v5 World wrapper.

- **PR1.7 TLA+ spec of the scheduler protocol** (`specs/Scheduler.tla`): model
  runs as state machines (state, claim_gen, activated_gen, lease deadline,
  attempt/infra counters) with actions Spawn, Claim, DeliverLaunch (an
  at-least-once channel that can duplicate and drop), Activate, Heartbeat,
  Complete, FailWithRetry, SleepSuspend, VoluntaryChain, SweepLostLaunch,
  SweepClaimTimeout, WorkerCrash, TimeAdvance. TLC-checked invariants: no two
  activations of the same (run, gen); terminal states never regress;
  `max_attempts` consumed only by user-code failures; every claim eventually
  resolves (leases can't wedge) under weak fairness. The proof stack: TLA+
  proves the DESIGN.md protocol; the sim harness proves the implementation
  refines it (labeled batch ≙ TLA action); conformance pins the SQL to the
  atomic-action assumption. Model checking runs in `pnpm verify:tla` when a
  TLC toolchain is present.

## Standing verification discipline

Every phase ends with driving the real flow on a preview deployment (not just
green units): enqueue → suspend → kill something → recover → done. The
conformance suite only ever grows; a finding fixed = a test added.

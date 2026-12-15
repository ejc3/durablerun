# Durable Workflows on Turso with Serverless Tick-Driven Execution

Design document, researched and written 2026-07-18. All version numbers, limits, and
prices are as verified on that date; primary sources are cited inline.

## 0. Goal

Run durable workflows — with the semantics of Absurd, Armin Ronacher's
Postgres-backed durable-execution engine (§1.2): tasks, checkpointed steps,
sleeps, events, retries — with:

- **Storage on a pluggable SQL backend** — Turso/libSQL first, MySQL and Postgres
  behind the same interface.
- **Workers on a serverless platform whose primitive is "launch this function now"**
  (Lambda-shaped), optionally "launch it at time T". Workers are heavyweight and
  numerous — they must be launched on demand, run one unit of work, and exit.
  True scale-to-zero for all worker compute when there is no work.
- **N lightweight, stateless drivers ("ticks")** that decide when to launch
  workers. Something has to own the clock; the drivers are allowed to be
  long-lived precisely because they are tiny (a poll loop over two indexed
  queries), while everything heavyweight scales to zero.
- Deployable to Vercel today; portable to any launch-primitive platform later.

The reference architecture is Cloudflare Workflows: every workflow instance is a
SQLite-backed Durable Object whose alarm is "set with the timestamp of the next
expected state transition" — hibernate at zero cost, wake exactly when needed. We
rebuild that shape from commodity parts: Turso holds the state, driver ticks are
the "alarm handler", and a one-shot scheduler primitive (QStash — Upstash's
service that HTTP-POSTs your endpoint at a chosen time — Vercel Queues delayed
messages, or a platform timer) replaces the proprietary alarm infrastructure
where no resident driver runs.

## 1. What the research established (read this before arguing with the design)

### 1.1 The Vercel Workflow SDK ("WDK") and its Worlds

- The DevKit was renamed **Workflow SDK**; docs at workflow-sdk.dev (useworkflow.dev
  307-redirects). npm `workflow` latest is **4.6.0**; the 5.x betas (5.0.0-beta.35)
  restructure the World contract and **hard-reject** any World that does not declare
  `specVersion: 5` (check introduced in 5.0.0-beta.27, PR #2659).
- A **World** = `Queue + Storage + Streamer` (`@workflow/world`). Execution is always
  "a queue message causes an HTTP POST to the app's own
  `/.well-known/workflow/v1/{flow,step}` routes"; the workflow function replays from
  an append-only event log and returns `{ timeoutSeconds }` when suspended (sleep),
  which the Queue turns into a delayed re-delivery.
- **On Vercel (managed path)**: zero-config. The Vercel World uses Vercel Queues
  (`queue/v2beta` triggers — handlers are air-gapped, only the queue can invoke
  them), managed encrypted persistence, and delayed messages for sleep (23h max per
  hop, chained). **No ticks anywhere — the queue push IS the invocation.** Crash
  recovery = at-least-once redelivery, 48 deliveries max. GA since 2026-04-16;
  priced per workflow event ($0.02/1K) + data written/retained.
- **Every DB-backed World is a resident poller.** world-postgres embeds
  graphile-worker (500ms poll + LISTEN/NOTIFY) inside the app process, started by
  `world.start()` from `instrumentation.ts`; docs and maintainer say flatly it
  "does not work on serverless environments".
- **The community Turso World exists**: `@workflow-worlds/turso` 0.2.2
  (mizzle-dev/workflow-worlds, listed in Vercel's worlds-manifest.json). Storage is
  a clean event-sourced schema on libSQL (8 tables, Drizzle migrations, CBOR
  payloads). But its queue is a 100ms `setTimeout` poller that claims one message
  per tick and POSTs it to the app — "without start(), messages are stored but not
  processed". It is pinned to the **spec-2 era**: works on `workflow@4.2.0–4.6.0`
  (tolerant negotiation), **broken on every 5.x beta**, and the upstream repo has
  been quiet since 2026-06 with the v5 port explicitly identified as a significant
  unstarted migration.
- The one **serverless-native community World** is `@fantasticfour/world-upstash`:
  no `start()`, no poller — `queue()` publishes to QStash, QStash POSTs to the app,
  sleep is re-published with `delay`, retries budgeted to 47 to match the runtime's
  48-delivery expectation, signatures verified in `createQueueHandler`. This is the
  proven template for "push queue instead of poller".
- Endpoint security: only the Vercel World air-gaps the workflow routes. For any
  self-hosted World the `/.well-known/workflow/v1/*` routes are ordinary public
  routes that **appear to have no built-in authentication** (inferred, not
  corpus-verified: the follow-up commissioned on exactly this returned no data;
  the local/postgres worlds POST plain `x-vqs-*` headers over loopback, and
  world-upstash adds its own QStash signature verification — evidence auth is
  the world's job). Assume hostile regardless: any world we ship verifies a
  signature/secret in `createQueueHandler`.

### 1.2 Absurd (the engine we are porting)

Repo `earendil-works/absurd` (Armin Ronacher / mitsuhiko; Apache-2.0; announced
2025-11-03; 5-month production retrospective 2026-04-04 — "the design held up").
The entire engine is one ~3,083-line `sql/absurd.sql` of plpgsql; SDKs (TS/Python/Go)
are thin clients calling ~15 stored functions.

Per-queue tables: `t_<q>` tasks, `r_<q>` runs, `c_<q>` checkpoints, `e_<q>` events,
`w_<q>` wait registrations. The load-bearing ideas, all of which we keep:

- **Everything future is a run row.** Retries, sleeps, event timeouts, deferred
  tasks — all are runs with `state IN ('pending','sleeping')` and an `available_at`
  timestamp. One poll index `(state, available_at)` drives everything.
- **Claim = lease.** `claim_task(queue, worker_id, timeout, qty)` claims due runs
  (`FOR UPDATE SKIP LOCKED` in Postgres) and sets `claimed_by` +
  `claim_expires_at`. Checkpoint writes and heartbeats extend the lease.
- **The next claimer is the reaper.** The same `claim_task` call first sweeps
  expired leases (fails those runs with `$ClaimTimeout`, which schedules a retry
  run) and enforces cancellation policies. No separate reaper process. Docs warn:
  "brief overlapping execution is possible — design your steps to tolerate it."
- **Checkpoints, not deterministic replay.** `ctx.step(name, fn)` memoizes results
  in `c_<q>` keyed `(task_id, checkpoint_name)` with an automatic repeat counter
  (`iteration`, `iteration#2`, …) so agent-style unbounded loops work. Retries are
  task-level; code outside steps re-runs. ~2k LOC of SDK vs Temporal's ~170k.
- **Sleep** = persist wake time as a checkpoint, then `schedule_run(run,wake_at)`
  (state='sleeping', available_at=wake_at) and throw an internal SuspendTask. Wake
  is purely "a poller notices available_at <= now".
- **Events** are first-write-wins facts in a queue-global namespace: their key,
  stored payload, and `emitted_at` never change. Delivery provenance may be
  re-stamped by a fresh invocation, but always at that immutable emitted
  instant; exact replay can therefore never move one seed to a second instant.
  `emit_event` flips all sleeping waiters to pending and writes each waiter's
  checkpoint atomically; `await_event` checkpoints-or-registers-a-wait.
- **Retry math is data**: `retry_strategy` jsonb (fixed/exponential/none, base,
  factor, cap), computed at fail time; a new run row (attempt+1) is inserted with
  `available_at = now + delay`. One total constructor validates spawned,
  decoded, and directly calculated strategies, canonicalizes every duration to
  milliseconds, and returns exact frozen nominal data bounded to 100 years.
  Only an omitted spawn policy selects the default; explicit `null` is invalid.
  Zero-base exponential retries stay zero even after exponentiation would
  overflow; every other overflow clamps to the validated cap before the failure
  transition is attempted.
- Absurd uses **no** LISTEN/NOTIFY, no triggers, no advisory locks — strictly
  pull-based. This is why it ports. The main Postgres-isms (the corpus lists 15
  categories): plpgsql itself, SKIP LOCKED + FOR SHARE/KEY SHARE row locks,
  jsonb, data-modifying CTEs, dynamic per-queue DDL (`EXECUTE format()`),
  conditional upserts (`ON CONFLICT … DO UPDATE … WHERE`), `'infinity'`
  timestamps, the `absurd.fake_now` session-GUC time override, custom SQLSTATEs
  (AB001/AB002), partitioning, and UUIDv7 helpers — each has a §3.4 mapping.
- Stock deployment is a long-lived worker polling every 250ms — the part we replace.

### 1.3 SQLite/Turso port surface (verified against real implementations)

- **The claim pattern without SKIP LOCKED** — used by goqite, litequeue, and River's
  experimental SQLite driver — is a single atomic statement:
  `UPDATE ... SET state='running', ... WHERE id IN (SELECT id ... WHERE due ORDER BY
  ... LIMIT n) RETURNING *`. SQLite's single-writer serialization makes it
  race-free; there is never a concurrent writer to skip. libSQL supports RETURNING.
- **Turso Cloud transport rules**: interactive transactions lock the whole DB for
  writes and are killed after a **5-second window**; idle connections close at 10s.
  `client.batch(stmts, 'write')` IS atomic (implicit BEGIN IMMEDIATE). Therefore
  every engine transition must be a **single statement or one atomic batch** —
  which conveniently forces the plpgsql→client rewrite into the correct shape.
- **Turso has no DB cold start** on the AWS diskless platform ("a database is a
  file, not a process"; idle DB = files in object storage, costs storage only).
  First query after long idle pays lazy S3 segment fetch — expect tens of ms,
  unpublished. Caveat: Free-plan docs still mention 10-day archival requiring
  explicit unarchive (likely stale Fly-era text; avoid by paying $4.99/mo or verify
  empirically).
- **Commit latency ceilings by plan** (documented): Free ≤100ms, Developer ≤50ms,
  Scaler ≤25ms, Pro ≤10ms added per commit (S3-Express-backed WAL; batched).
  Single-writer + ceiling ⇒ order 10–100 claims/sec/DB worst case.
- **The binding constraint is monthly rows-written quotas**, not latency: Free 10M,
  Developer 25M (+$1/M), Scaler 100M. A naive 1s-interval tick doing one 1-row
  UPDATE is ~2.6M rows-written/month — 26% of the Free quota for one idle queue.
  Rows *read* are a different story: 500M/mo included, $1/billion after.
  Conclusion: **an idle tick must be read-only; writes only when work exists.
  Read-polling is cheap; write-polling is not.**
- **Turso cannot launch compute on write.** `/beta/listen` (SSE change stream) is
  not available on AWS Free/Developer/Scaler, is at-most-once with no
  cursor/replay (in-memory broadcast, drops on lag), payload is only per-table op
  counts, and it needs a resident SSE consumer. The new engine's `turso_cdc` table
  (stable v0.5.0) is poll-only and not in GA Cloud. Triggers can't call HTTP.
  **Ping-on-enqueue + swept outbox is the only reliable enqueue-time launch path**
  — which Turso's own blog also recommends.
- **DB-per-tenant sharding is idiomatic and free**: unlimited DBs on paid plans,
  created via Platform API in ~100ms. Each DB is an independent single-writer
  domain — the scale-out mechanism for queue throughput.
- New-engine MVCC (`BEGIN CONCURRENT`) exists as a tech preview and next-gen cloud
  is in private beta (2026-04); design for graceful upgrade but do not depend on it.

### 1.4 MySQL as the second backend

- MySQL 8.0.1+ has `FOR UPDATE SKIP LOCKED` (blessed for queue tables by the
  manual) but **no RETURNING**. Claim shapes: (a) 2-statement transaction
  (SELECT...SKIP LOCKED then UPDATE), or (b) **transactionless token claim** —
  `UPDATE jobs SET claimed_by=:me, ... WHERE due ORDER BY ... LIMIT n` then
  `SELECT ... WHERE claimed_by=:me` — autocommit-friendly, ideal over HTTP drivers.
- Use **READ COMMITTED** on queue tables (default REPEATABLE READ takes gap locks
  on scanned ranges → deadlocks on hot queues).
- PlanetScale-style serverless MySQL: 20s transaction cap, concurrent-transaction
  pool ceiling → prefer the token claim.
- No partial indexes (use composite `(state, priority, available_at)` or a separate
  ready-rows table à la Solid Queue); temporal fields use exact BIGINT epoch-ms,
  matching the shared integer contract; upsert is `ON DUPLICATE KEY UPDATE` (no
  conflict target) vs `ON CONFLICT` elsewhere.
- MySQL also cannot wake external compute (no NOTIFY, triggers are SQL-only, EVENT
  scheduler runs SQL only) — **the driver/tick architecture is required for every
  backend, so it is the portable core of the design, not a Turso workaround.**

### 1.5 How production systems solve scale-to-zero wake-up

| System | Who decides to run code | Timer primitive | Idle cost |
|---|---|---|---|
| Vercel Workflows | Vercel Queues pushes → function invoked | delayed message ≤23h, chained | zero |
| Inngest | central engine POSTs each step to app endpoint | queue item vested in future | zero (for user) |
| Cloudflare Workflows | Durable Object alarm wakes the engine object | `setAlarm(next transition)`, ms-precise, ≤1min worst case, at-least-once | zero |
| Trigger.dev | central engine + CRIU checkpoint/restore of containers | DB waitpoints + engine timers | zero (for user) |
| QStash (as a part) | QStash POSTs to your URL at T | `Upstash-Not-Before` (1s granularity, up to 1yr) | $1/100K messages |
| Absurd stock | resident worker polls 250ms | `available_at` row scan | one process, always |

The convergent pattern (and ours): **(1) ping-on-enqueue** for new work,
**(2) a one-shot "launch at T" alarm re-armed to the next known transition** for
timers/leases, **(3) a slow recurring cron sweep as the safety net** for lost
pings, dead alarms, and non-cooperating writers. All three launch the same
idempotent dispatcher; claims are atomic so duplicate launches are benign no-ops.

## 2. Decision

Two deliverables, in this order:

**Deliverable A — deploy the WDK's managed path to Vercel now (baseline).
Superseded, never built.** The hosted alpha of durablerun itself (the immutable
`v0.1.0-alpha.0` and `v0.1.0-alpha.1` releases, with the Vercel and Turso
example) is what shipped, and no code in the repository uses `workflow@4.6.0`.
The plan as first written: a small
Next.js app using `workflow@4.6.0` `"use workflow"` / `"use step"` deployed to
Vercel with the zero-config Vercel World. This gives immediate durable workflows in
production, the observability dashboard, and a behavioral reference. Turso can be
the *application* data store. Do **not** attempt `@workflow-worlds/turso` on Vercel
(resident poller; unsupported there) and do not use `workflow@beta` 5.x with it
(hard spec rejection).

**Deliverable B — "durablerun": port Absurd's engine to a pluggable-SQL,
serverless-driven engine.** This is the real project. Keep Absurd's data model and
semantics nearly verbatim (they are proven and deliberately minimal); move the
plpgsql into a TypeScript core issuing per-dialect atomic SQL; replace the resident
worker poll loop with the driver/tick architecture below. Optionally (Phase 7) wrap
it as a spec-v5 WDK World so `"use workflow"` apps can run on it.

## 3. Architecture (Deliverable B)

```
                                   ┌────────────────────────────────────────┐
   producers (app code, API)       │            Turso (per shard)           │
   ────────────────────────────    │  tasks / runs / checkpoints / events   │
   spawn(task) ──INSERT──────────▶ │  waits            (Absurd schema, SQL) │
        │                          └────────────▲────────────┬──────────────┘
        │ ping (fire-and-forget                 │            │ claim batch:
        │  HTTP, after commit)                  │            │ single UPDATE…RETURNING
        ▼                                       │            ▼
   ┌──────────────┐   launch N workers   ┌─────────────────────────┐
   │ DRIVER /tick │ ───────────────────▶ │  WORKER (one run each)  │
   │  stateless,  │   (fire-and-forget   │  ctx.step → checkpoint  │
   │  <1s, idem-  │    HTTP / platform   │  heartbeat → extend     │
   │  potent)     │    "launch thing")   │  lease; sleep → suspend │
   └──▲───▲───▲───┘                      └───────────┬─────────────┘
      │   │   │                                      │ done/suspended:
      │   │   └── re-arm: one-shot alarm at          │ ALWAYS ping driver
      │   │       min(next available_at,             │ (every suspension
      │   │       next claim_expires_at)             ▼  creates future work)
      │   │       (QStash Not-Before / VQ delayed msg / platform timer)
      │   └────── cron sweep (1/min Pro) — best-effort safety net
      └────────── pings from producers, workers, event emitters
```

### 3.1 The driver ("tick")

`tick()` is the unit of driving: small, stateless, idempotent, sub-second. Any
number of drivers may run concurrently — the claim statement is the mutual
exclusion. There are **two drive modes over the same `tick()` code**, chosen per
deployment:

- **Resident driver (preferred)** — a tiny long-lived process:
  `while (true) { tick(); await sleep(adaptive) }`. Poll interval ~100–500ms when
  recently busy, backing off toward a few seconds when idle. This is affordable
  because an idle tick is *reads only* — `min(available_at)` over an indexed empty
  set scans ~0 rows; on Turso, rows read are effectively free (500M/mo included on
  Free, $1/billion after) while rows written stay proportional to actual work, not
  to time. A 250ms idle poll costs ~2% of the Free read quota and zero writes.
  Run 1 driver for simplicity, N identical ones (with poll jitter) for HA and
  claim throughput; no leader election — the DB arbitrates. The driver is the one
  component that does not scale to zero, and it is the cheapest thing in the
  system: single-digit MB of memory, near-zero CPU, no state beyond its loop.
  It cannot run on Vercel (no resident processes) — host it on a container
  platform, a VM, or the target "launch this thing" platform itself as a pinned
  service.
- **Serverless tick (fallback / Vercel-only deployments)** — no resident process
  at all: the same `tick()` runs per-invocation, fired by ping-on-enqueue +
  one-shot alarms re-armed to the next transition + a cron sweep (the rest of
  this section). Higher wake-path complexity, same engine code. Also the backstop
  if resident drivers are down: a 1/min cron tick makes driver outages degrade to
  added latency instead of stalls.

Either way, every trigger — poll timer, ping, alarm, cron — means the same thing:
*"there may be runnable work; look."*

The current remote-Turso dogfood uses a bounded validation host, not a third
production drive mode: one scheduled process owns one launch slot, runs one
claimed worker synchronously until that worker completes or durably suspends,
then exits under a workflow-level deadline. The schedule supplies later ticks,
so no process remains resident while the task sleeps. This is a deliberately
thin outcome probe; general serverless ticks still use asynchronous launches
and the ping/alarm machinery above. Before any remote command can migrate or
query state, the workflow requires its secret database URL to equal an
independently configured repository-variable pin for the dedicated dogfood
database. A missing or mismatched pin fails the job without opening the
database. Its normal receipt gate requires the
durable task type, repository, ref, cycle count, and interval to match the
configured workload intent exactly, and the durable interval span itself to
cover at least seven days. An idempotently reused wrong-target, short, or
long-cadence task therefore fails both start and receipt validation instead of
qualifying under new process configuration. The task handler, status reader,
and receipt verifier share one parser for that durable workload shape. A live
receipt uses database time and rolls a two-hour freshness deadline from task
creation or the latest contiguous checkpoint; exceeding the next durable
interval plus that grace fails the scheduled run, so zero or stalled progress
cannot remain green for seven days. A deliberate-death probe derives
an isolated queue from its fresh idempotency key; its probe identity remains
set while the one-shot injection hook is cleared, so start, injection,
recovery, and verification all select that queue. Its one-slot tick therefore
cannot inject the fault into older due journal work instead of the task whose
recovery receipt will be verified. After advisory lease reconciliation, this
bounded host fails the scheduled invocation when its inline slot observes a
task failure, a store outage, lease loss, an unknown task type, or a failed
launcher. Quiescent suspension and a stale duplicate delivery remain
successful outcomes.

Resident-driver launch watchdog: with an ASYNC (fire-and-forget) launcher,
the loop abandons a launch call that has not acked within a deadline
(default 10s) and treats it as a failed launch — the run recovers through
the normal lost-launch path, so a hung transport costs one timeout, never a
stalled driver. With a bounded-slot SYNC launcher (§3.9 — the call runs the
worker inline and legitimately lasts as long as the run) the watchdog must
be DISABLED; the slot bound, not a timeout, is the backpressure.
When the deadline passes, and once the failed launch is decided, the loop also
fires the abort signal it handed the call (§3.9 port 2), so the transport can
let go of what the call holds.

```
tick():
  0. cancel: enforce cancellation policies (max_delay / max_duration):
     advisory SELECT of violating tasks, then one fenced batch per task
  1. sweep expired leases (bounded: K_s per tick): advisory SELECT of runs
     with claim_expires_at <= now (reads only), then PER RUN one atomic
     batch. Two cases, told apart by activation state (§3.2):
       lost launch (activated_gen < claim_gen): the worker never started —
         re-open the SAME run for claiming: no new row, no attempt consumed,
         relaunch_count+1 with backoff on available_at; past its cap the run
         AND its task fail terminally — a broken launcher must surface as
         failed tasks, never spawn successors through itself (TLA-pinned).
         Reopening leaves claim_gen untouched: stale in-flight launches die
         on the state guard now and the gen guard after the next claim.
       died mid-run (activated): $ClaimTimeout — insert the successor run
         (fresh UUIDv7, infra_retries+1 — NOT max_attempts — available_at
         computed in SQL, carrying forward SUCCESSOR_CARRIED_RUN_COLUMNS:
         the run-DB pointer, wake_event, event_payload, and wake_step), fail
         the old run, update the task.
     Batch fencing (§3.4 rule 1): the FIRST statement is the guarded CAS
     transition; later statements key on the post-transition state plus the
     batch's own stamp — never on the pre-condition the CAS just consumed.
  2. claim: ONE fenced batch with two distinct identities. The caller's
     per-tick claim_token is the durable lease and retry receipt; the batch
     also mints a fresh per-invocation provenance seed:
     UPDATE runs SET state='running', claimed_by=:token,
       claim_gen = claim_gen + 1, claim_expires_at=…
       WHERE run_id IN (SELECT … due, ORDER BY available_at LIMIT K)
       RETURNING run_id, task_id, attempt, claim_gen;
     mutating follow-ons (task updates and expired-wait deletes) key on the
     claim CAS's statement stamp and post-state. The task-data receipt read
     alone keys on claimed_by = :token so a same-token retry can return the
     prior invocation's selection.
  3. launch: fire-and-forget one worker invocation per claimed run, payload
     {runId, attempt, claim_token, claim_gen} (HMAC-signed). The worker acks
     immediately and executes inside its OWN invocation — the tick never
     waits on run duration and returns in <1s. (Sync launchers — §3.9 — are
     for bounded-slot hosts only, including the one-slot dogfood host; general
     serverless ticks always launch asynchronously.)
  4. next-wake: t = min( available_at over pending/sleeping,
                         claim_expires_at over running,
                         cancellation deadlines )
     resident mode: sleep until min(t, poll ceiling) — the loop IS the alarm
     serverless mode: arm a one-shot alarm at t (QStash Not-Before / Vercel
     Queues delayed message ≤7d). If deduplication is used, it may match only
     alarms that have NOT yet fired; the hosted example does not deduplicate.
     A sooner wake is never dropped for an outstanding later one, and a
     duplicate alarm is an idempotent no-op tick.
     If sweep or claim backlog remains (> K_s / > K), fire an immediate
     successor tick — the tick chain is the drain loop; cron resurrects a
     dead chain.
  5. return counts (for observability)
```

Notes:
- **The fencing rule is the master rule.** A libSQL `batch()` is atomic but
  *unconditional* — every statement executes even when an earlier guard matched
  zero rows, and there is no early return. Therefore every dependent statement in
  every engine batch re-embeds its full fencing predicate (§3.4). Sweeping dead
  leases, enforcing cancellation, and claiming due runs in one tick is Absurd's
  `claim_task` contract, ported — but split into read-then-fenced-batches because
  each expired run gets its own atomic transition. The scan is advisory: successor
  ordinals and task-terminal collision checks derive from the failed row carrying
  this batch's fence, never from values returned by the earlier read.
- Timer latency: resident mode sleeps until `min(next transition, poll ceiling)`,
  so wakes are as precise as the loop (ms). Serverless mode's re-arm makes it ≈
  alarm precision (seconds via QStash, ms via DO alarms on Cloudflare) instead of
  cron granularity. The cron sweep (once per minute on Vercel Pro; slower is fine)
  bounds the worst case — a lost ping, a dropped alarm, a dead driver, rows
  INSERTed by writers that don't ping — but note it is **best-effort recurring,
  not at-least-once**: Vercel never retries a failed or missed cron invocation,
  so budget a few cron periods of worst-case latency, not one. (QStash is the leg
  with real at-least-once semantics: retries + DLQ.)
- Duplicate/concurrent ticks: harmless. A fresh per-tick claim token owns the
  durable lease and retry receipt, while a fresh FencedBatch seed fences each
  invocation's mutations; duplicate re-arms remain safe; sweep batches
  re-check their fences per statement. Herds are bounded by the K/K_s batch
  caps plus poll jitter — deliberately NOT by a tick-singleton lease, which
  would break the invariant that every trigger causes a look.
- With zero work: a resident driver's idle tick is two indexed reads returning
  nothing (~0 rows scanned) and zero writes; in serverless mode no pings arrive,
  no alarm is armed, and the cron tick exits the same way. Either way the idle
  cost is a rounding error on Turso's read quota and no worker compute exists.

### 3.2 The worker function

One invocation executes one claimed run to its next suspension point:

- **Activation CAS first — and the latch is per-claim, not per-run.** The same
  launch can be delivered twice (at-least-once channel), and the same run row
  is legitimately re-claimed many times (every sleep wake, every lost-launch
  relaunch, every chain hop), so a one-shot flag can never work. Each claim
  increments the run row's `claim_gen` (§3.1 step 2) and the launch payload
  carries it. The payload's identity is `LAUNCH_IDENTITY_FIELDS`: the queue, run id,
  and claim token as non-empty strings and the claim generation as a positive
  integer. A worker refuses a launch whose identity is missing or malformed, and
  ignores every other field, so drivers and workers of different versions still
  interoperate. The worker first reads the claimed task's name for this unactivated
  claim (`claimedTaskName`); a build with no handler for that name defers the
  claim before this CAS (`deferLaunch`, fenced on the same claim receipt with
  `activated_gen < :claim_gen`), so an undispatchable launch never latches the
  first start, which would disarm the start deadline and start the duration
  clock for a task no handler ran. Otherwise activation is
  `UPDATE runs SET activated_gen = :claim_gen, claim_expires_at = <re-extended>
  WHERE run_id=:r AND claimed_by=:token AND claim_gen=:claim_gen AND
  activated_gen < :claim_gen AND <soleLiveRun(runs)>`. The final fragment
  refuses activation if another live run now belongs to the task, including
  corruption introduced after claim. Zero rows = a duplicate delivery already
  activated this claim, the claim was superseded, the lease was swept, or the
  task no longer has one live run: exit immediately. Activation re-extends the
  lease, so a launch that sat in the channel for most of the lease doesn't
  start life nearly expired; and
  `activated_gen < claim_gen` at sweep time is exactly what identifies a lost
  launch (§3.1 step 1).
- **An activation answer this worker cannot read is refused before user code
  runs.** A store built from another commit may answer without a field the worker
  reads, or with a malformed one. `decodeClaimedRunAnswer` decodes every read field
  with the stores' own bounds and their `attempt > infra_retries` relation, and the
  worker runs on the decoded run. Otherwise the pass ends as `incompatible-store`
  naming the first such field, writing nothing. Activation has already latched the first start,
  so the lease expires, the sweep charges an infrastructure retry, and a compatible
  worker completes the successor; a mismatch that persists ends at the
  infrastructure cap.
- Loads visible checkpoints (`c_` rows for the task, committed, owner attempt ≤
  current) into memory — Absurd's TaskContext preload, one SELECT.
  `getCheckpoints` returns them in byte order of the checkpoint name, on every
  dialect: `B-step`, then `_init`, then `a-step`. A name compares as the bytes
  of its UTF-8 text, which is code point order, and never under the collation
  a database was created with. The SDK reads the list into a map and depends
  on no order. The order is still the port's contract, because a worker in
  another language reads the same list.
- **The answer a wake carries is stored before the task function runs.** A
  claim that an emitted event or the timeout of an await made due hands its
  pass a wake (§3.3), and that pass is the only one that is handed it: the
  transition that ends the pass takes the wake off the run (`suspendRun`,
  `reschedule`, `complete`), and an await that parks the run puts its own in
  its place. A task of several flows can end a pass by any of them. An answer
  that is stored only when the await that registered the wait is called, and
  its write lands, can therefore be lost: a sleep started beside the await
  suspends the run first, or another flow's await parks it. A payload survives
  that, because the await registers again and reads the event's row. A timeout
  does not, because no row holds it: the await waited a second time, and it
  answered an event that was emitted after it had timed out. Measured before
  the rule, on a task that joins `ctx.sleepFor(100)` and
  `ctx.awaitEvent('go', { timeoutSeconds: 30 })` under one `Promise.all`, the
  sleep started first, and whose first pass registered the await: the await
  was answered by an event emitted at 140 seconds, and with no event it timed
  out at 160 seconds and not at 30. The same two calls with the sleep awaited
  first lost the timeout too. With the await started first it timed out at 30.

  Which suspension that first pass takes is a race between two calls of the
  store, and it is no part of the loss. The pass sends both, and the store
  takes one. A store in the worker's process answers the await's batch first,
  which parks the run, and refuses the sleep's `suspendRun`. A store that is a
  round trip away can take the sleep's first. A first pass that the sleep
  suspends never registered the await. The await registers when the sleep is
  over, at 100 seconds, and times out at 130 with no wake lost: that is the
  rule of two suspensions started together (below), where the first ends the
  pass and the other counts from the pass that reaches it.

  A first pass whose own await parked the run answers `lease-lost` today. The
  store refuses the sleep's suspension as it refuses a lost lease, and the
  worker answers by the refusal. The run and the task are right after it: the
  run sleeps on the await with its wait registered, no attempt and no
  infrastructure retry is counted, and nothing is swept or launched again. Two
  things read the answer. The inline launcher reports that the pass ended
  `crashed`, and the dogfood runtime counts it as a failure of the
  infrastructure. So the answer is a wrong label on a pass, with no durable
  state wrong. `wake-answer.test.ts` pins it as a known boundary, and BUILD.md
  names the change after which such a pass answers `suspended` (PR5.9b).

  The rule: the answer a wake carries is durable before the pass that was
  handed it can suspend, complete, fail or park. The worker meets it in one
  place and not beside each ending. It loads a pass's checkpoints through
  `replayCheckpoints`, which stores the answer of a wake the claim carried: an
  order marker `$order:<n>` with the next number, and then the await's memo
  under the wake's step, each a lease-fenced checkpoint write. The task
  function runs after both, so no way a pass ends comes first, and a way added
  later is covered without being named. The context reads no wake. The await
  finds its memo, as a replay does, and is handed it in its turn, on this pass
  and on every later one: after every result recorded before it, and ahead of
  what the pass produces once the task function has made the await. What the
  pass produces before the task function reaches the await is taken further
  down. Every pass owes one turn of the event loop
  before the first numbered result it hands over, whether or not it was handed
  a wake, for two reasons. The first is the pass of the wake. The await that
  owns the answer used to store it first, so the flows beside it had a store
  call's time before its flow went on, and a step one of them was running had
  ended. Without the turn, after an outage, the awaiting flow's next call can
  land while that step's body still runs, and the task fails on the refusal of
  a call made inside a step (the known gap below). The second is the pass
  after it. The pass of the wake stores what follows the answer in the order
  the flows reach their next calls behind that turn. A later pass that handed
  the same number over with no turn first let the awaiting flow reach its next
  call two promise turns after its await, ahead of a flow that needed more, and
  two flows that share a step name were each handed the other's row. So a
  number is handed over under one rule on every pass: behind a turn of the
  event loop, by which every call that follows a result with no number by
  promise turns alone has been made. The replay-equivalence harness holds the
  turn with an outage at every store call of two such flows, and
  `wake-answer.test.ts` holds it with one more pass after the wake's, over
  either first suspension, either start order, and each flow 0 to 6 promise
  turns from its step. The memo
  sits under the step of the await that registered the wait, which no other
  await has, so one await never answers
  with another's wake. Two passes store nothing. One is a pass whose
  checkpoints already hold the step: a run that follows a failed one is handed
  the same wake again (§3.4, the event-wake disposition). The other is a pass
  of a task that is rolling back, whose forward phase is frozen (§3.10), and
  whose runs carry the wake on. The store refuses a step of such a task as it
  refuses a lost lease, so a rollback pass that tried to store the answer
  would end there. A write that is refused or that fails ends the
  pass as any store call of the pass does, before the task function runs, and
  the run still carries the wake for the pass after it. The cost is one more
  checkpoint for each wake, the marker, also in a task that makes one call at
  a time. It is a second call of the store before the task function runs,
  because the port stores one checkpoint a call, and one more row that every
  later pass of the task reads. Every wake pays it, because
  whether the await will be beside another call is not known before
  the task function runs, and a memo with no marker would be handed over as
  soon as its call is made, ahead of results that a pass which ended early had
  already handed to other flows. A task function may make another call before
  it reaches the await the wake answers: a step that failed on the pass before
  and is made again, or a step named after the attempt. A result the pass
  produces waits behind every recorded number, and the answer's number is one
  of them, which no call has asked for until the task function makes the await.
  So a pass that makes a new call ahead of that await holds its claim until one
  beat of the heartbeat, half of the lease, gives the number up. It does so on
  the pass that is handed the wake, also in a task that makes one call at a
  time, and on a later pass that is handed none, such as a later attempt. Two
  or more such calls made beside each other are recorded after the answer, so
  every later pass that makes them before the await waits a beat again. Before
  the answer had a number none of these waited. Nothing is lost, repeated or
  handed to another flow by the wait, and `wake-answer.test.ts` pins each shape
  as a known gap. The engine does not give the number up sooner, because it
  cannot see that no flow is on its way to the await. A flow is visible to it
  only inside a call that takes a number. One that waits for an `emitEvent` or
  for a timer of its own is not, and a pass that handed a new result over ahead
  of the answer while such a flow was about to make the await would have one
  order where the pass after it has the other. A task function that no longer makes
  the await a wake answers has a recorded number nobody asks for, and a pass
  waits one beat for it before it hands over a recorded result with a higher
  number (below).

  The SDK holds its own worker to the one place. A `ReplayContext` is made
  only of a `ReplayCheckpoints` list. Only `replayCheckpoints` makes one, for
  the run it loaded it for, and the constructor throws a `TypeError` for a
  list that was read any other way, loaded for another run, or used for a
  context already. What the constructor checks is narrow: the list object is
  the one the loader returned for that run object, once. It does not read what
  the list holds, and it does not know the store or the queue the list was
  loaded from. So the SDK's worker, which loads and builds in one place,
  cannot replay from checkpoints that were read without the answer of its
  wake, and other code that builds a context by hand is held less. Three
  false negatives of that structure are written and run in
  `wake-answer.test.ts`. A worker that decoded its claim without the wake:
  the loader stores nothing for it, and the context takes the list. A list
  that was emptied after it was loaded: the context takes it, and its await
  registers a second wait for an answer that is stored. A list loaded through
  another store for the same run object: the context takes it, and its task
  is handed an answer the store of the pass does not hold. The watch below
  fails each of the three passes.

  What holds it. `wake-answer.test.ts` joins the sleep and the await six ways:
  either call started first, and the two joined by `Promise.all`, awaited in
  the order started, or awaited last first. Where the first pass asks the
  store for both suspensions the case fixes which one lands, by holding one
  call until the other has been answered, so it says the same on every
  dialect, and it runs on each selected dialect. Each joining runs with no
  event, with one emitted while the run sleeps and with one emitted after.
  Where the await registered first it must answer its timeout at 30 seconds,
  stored by the pass that was handed it. Where the sleep suspended first it
  must time out at 130, or be answered at 100 by an event emitted before
  that. The file also runs an await of a child beside the sleep, an await
  beside a flow that parks the run on another event, and flows that share a
  step name behind the sleep and behind the await. It runs what does not lose
  a wake, and says so: a payload, a pass that fails, a pass that completes
  without its await, a pass that loses its lease, and a pass whose task is
  cancelled. Every store a test of the SDK builds is watched (`watchingWakes`,
  in `worker-harness.ts`, and one case reads the test files to hold that):
  from the activation's answer the watch knows the wake a claim was handed,
  and it fails the test when that claim makes any other call that carries its
  token before the wake's answer is stored, or stores another answer, or when
  a wait is registered again for an answer that is stored. It fails the test
  too when the answer is stored with no order marker before it that names the
  wake's step, or when that marker is stored under another number than one
  more than the highest among the checkpoints the pass read. Every call that
  stores something of a task or ends a pass carries the claim's token, so the
  watch names the few calls that may come first and no ending. The
  replay-equivalence harness draws a sleep and an await that times out
  started together, in both orders and under each of the three joinings, and
  an await that times out beside a flow that parks the run, which it did not
  draw before: its timed-out awaits were made one call after another, and no
  group or flow held one. It does not draw an await of a child that times out
  beside a sleep, which the written case holds. The watch has two false
  negatives. One is a pass that stores the answer and a later pass that waits
  again under another step, which the watch cannot tie to the first:
  `wake-answer.test.ts` writes that pass and shows the watch pass it. The
  other is a pass whose task function runs before the answer is stored and
  makes no call under the claim in that time. The watch reads the calls of the
  port and nothing else, so it cannot tell that the task function ran. The
  case that reads the list of calls of one pass holds that: the marker and the
  answer are stored before the task function runs.
- Runs the registered task handler with `ctx`: `step(name, fn)` (memoize→execute→
  `set_checkpoint` upsert which also extends the lease), `sleepFor/sleepUntil`
  (throw Suspend CARRYING the sleep marker; the runtime lands marker + park in
  ONE fenced batch — `suspendRun` — because a marker whose park failed would
  read as "the wake already happened" to the next attempt), `awaitEvent`
  (checkpoint-or-register-wait, throw Suspend), `emitEvent`, and `spawn` and
  `awaitTask` (child tasks, below). A task name given to `spawn` follows the
  rules of a step name, because it becomes part of a replay key.
  User-supplied names — step names AND event names, on `awaitEvent` and
  `emitEvent` alike — may not contain `#` (reserved for the SDK's repeat
  counters — `poll`, `poll#2` — which are user-visible in the checkpoints
  table) or start with `$` (reserved for engine markers); both are refused
  as permanent failures. So are invalid numeric knobs (`sleepFor`,
  `sleepUntil`, `awaitEvent` timeouts): deterministic bad inputs must never
  loop through lease recovery. Task option properties are read once before
  validation: `awaitEvent.timeoutSeconds` is snapshotted into one lexical, and
  that exact validated value is the one persisted by the atomic store call.
  Structurally, every user input crosses the
  context through ONE classified boundary (core's `UserName.parse` /
  `userDurationToMs` / `userEpochMs`, which throw `FatalTaskError`
  directly); durable replay keys are only constructible from validated
  names, so a future context method cannot re-open the class. Every durable
  task value—step result, final result, and parsed event payload—crosses the
  same `serializeTaskValue` boundary. It returns the canonical JSON wire form;
  top-level `undefined` pins to `null` on every pass, while functions, symbols,
  bigint, cycles, and hostile serialization hooks are permanent
  `FatalTaskError`s. Scheduler task names and idempotency keys cross the one
  check of the port's strings, with every other string a store's entry takes
  (§3.4 rule 10): actual NUL and lone UTF-16 surrogates are rejected before IDs
  are minted or executor I/O can change or alias their identity. Scheduler
  headers, which dialect SQL later parses as an
  object before issuing worker authority, must enter as a plain object whose
  own enumerable string-keyed values are strings. Their keys and values also
  have a narrower portable string domain: actual NUL and lone UTF-16 surrogates
  are rejected before SQL. Runtime type escapes fail permanently before
  executor I/O, so a successful spawn cannot create a task the claim predicate
  refuses.
  Opaque result, checkpoint, parameter, and event JSON
  retains ordinary JSON string semantics. Scheduler payloads obey the same source rule: spawn routes
  normalized retry, an own-data-property cancellation snapshot, and headers
  through the module-captured task-value and header serializers; claim decodes
  admitted retry and headers through the matching captured parser. The canonical wire value,
  not a second ambient JSON path, is the durable representation. At the
  user-handler catch boundary, only controls minted
  by that invocation's private runtime authority can suspend or abort; a public
  `SuspendSignal`, `LeaseLostError`, or `StoreUnavailableError` constructed by
  task code is an ordinary task failure. `FatalTaskError` is the intentionally
  public policy signal that skips retries. Every other thrown value becomes one
  owned canonical failure snapshot; error-like diagnostics come only from
  guarded data-string descriptors, and uninspectable objects use one fixed JSON
  spelling without invoking getters or coercion.
  The operations that implement these durable boundaries are captured when the
  core and SDK modules load: retry arithmetic and field reads, owned JSON graph
  construction, name classification, replay maps, abort accessors, promise
  adoption, registry lookup, and the production clock do not re-resolve their
  public global or prototype properties after task code runs. Authentic Map
  entries are handler authority even for Map subclasses; overridable `get`
  methods may neither revoke a stored entry nor grant a missing one. A non-Map
  structural registry remains trusted host resolver code and owns its own
  dependencies.

  This captured-operation contract is not a JavaScript sandbox. Handlers share
  the worker process and are trusted with host-realm integrity: they must not
  mutate unrelated platform/driver machinery or terminate the process.
  Executing untrusted application code requires a separate process or realm;
  enumerating more captured methods cannot provide that isolation. Hostile
  values, getters, proxies, serialization hooks, and public control
  construction at the named boundaries remain fully in contract.
  Error taxonomy on a pass: infrastructure failures from the caught checkpoint
  read and defer, complete, park, or fail transitions are classified at the
  immediate catch; context store failures are enrolled before they cross the
  handler boundary. Once the heartbeat pump starts, one outer cleanup scope
  covers checkpoint loading, context construction, handler execution, and
  finalization; every exit stops and joins the pump. The join is bounded, and
  its losing deadline is cancelled so a completed short-lived host retains no
  idle timer. Retry accounting uses the
  worker-owned lexical attempt snapshot taken before task code and never
  rereads the public context after the handler. Handler execution plus result
  serialization and the completion write are lexically separate phases. Only
  the former can enter user-failure accounting: an ordinary completion
  rejection propagates and never calls `fail`, while an authenticated
  completion-store control maps to its infrastructure outcome. Activation
  errors still propagate to the worker caller, while an advisory heartbeat
  error only ends that upkeep loop. A
  classified infrastructure failure aborts the pass with NO ADDITIONAL
  transition — a lost response may already have committed — so recovery is the
  lease story and the user's retry budget is never touched; only errors from
  user code spend user attempts.
- **What a store executor throws, and what a pass does with it.** An executor
  types a driver's failure from its error CODE, into one of five kinds, and
  from its message text in one case: libSQL tells the two schema errors by the
  client's message. MySQL types one error apart from the five, 1406, a string
  longer than its column, as an invalid durable string. `SchemaNotInitializedError` and
  `SchemaMismatchError` say the database is not the one this build expects, and
  a migration repairs them. `PermanentStoreError` says the store answered and no
  retry changes the answer: the statement broke a constraint, carried a value
  its column cannot hold, or is one the server will never accept.
  `StoreAccessRefusedError` says the store refused the credential it was given,
  or refused what that credential may do: a password or a token it does not
  accept, an account that is locked or may not connect, a statement the account
  has no privilege for. It is neither of the two types beside it. The store is
  up, so waiting cures nothing, and the statement is one the store takes under
  another credential, so it is not refused for good: another credential, or a
  grant to this one, changes the answer. Everything
  else is `StoreUnavailableError`, an outage that waiting can cure, and a code
  the map does not know stays an outage, which is what every code was before
  the map. A deadlock victim is none of the five: the two server executors run
  it again, and a victim they report after three tries is an outage. Core holds
  the five kinds in one table, `STORE_FAILURE_TYPES`, and `storeFailureKind`
  names the kind of an error. Every consumer that answers a store's failure, the
  worker's control, the hosted handler, the CLI and the self-concurrency
  surface, holds a record keyed by the kind, so a sixth kind fails the
  typecheck of each until it says what it does with it. The maps:
  libSQL reads the primary SQLite result code, and `SQLITE_CONSTRAINT`, with
  every extended code, and `SQLITE_MISMATCH` are permanent. PostgreSQL reads the
  SQLSTATE class after its schema mismatch states, and classes 22 (data
  exception), 23 (integrity constraint violation) and 42 (syntax error or
  access rule violation) are permanent. MySQL reads the same three classes from
  the SQLSTATE the server sends beside its error number, after the numbers that
  have a type of their own. A class does not say everything on MySQL, in both
  directions, so two lists of numbers are kept beside the classes. Read BEFORE
  the class, and outages: 1203, 1226 and 1461, a limit on the server's or an
  account's connections and on prepared statements, which MySQL files under
  class 42 beside a syntax error, and which another session's release lifts,
  so a retry cures them and a hosted route answers them 503. Typed permanent
  though MySQL files them OUTSIDE the three classes: 1366, a value of the wrong
  type for its column, 3819, a broken CHECK constraint, and 1364, a row that
  leaves out a column with no default, all under its general state HY000
  beside a lock wait timeout, and 1265 as an error, text that is not a number
  for a numeric column, under 01000, the state of a warning. For that last one
  the three dialects give three answers: libSQL stores the text, PostgreSQL
  refuses it with 22P02, which its class makes permanent, and MySQL refuses it
  with 1265, which only its number makes permanent. So it is held by each
  server's own case and by no shared one. The two lists are held to the
  server's own list of error numbers (§3.4). The access refusals are read
  before the permanent answers on every dialect. PostgreSQL: SQLSTATE class 28,
  invalid authorization specification, which is a password that is not the
  role's (28P01) and a role that may not log in (28000), and 42501,
  insufficient privilege, which PostgreSQL files in class 42 beside a syntax
  error. Those are all that is typed on PostgreSQL: a refusal is typed when
  the server answers it with class 28 or with 42501. Two refusals are answered
  with neither, and each keeps the type it had before the access type existed.
  The first is a login the client declines to send. A URL with no password,
  against a server that asks for one, gets no answer of the server about the
  login: the driver ends the login itself, with a plain error that has no
  code, as "Connection terminated unexpectedly" is. A type is read from a
  value and never from message text, and the driver gives no value that
  separates the two, so it is an outage. The second is a role that may log in
  and has no USAGE on the store's schema. PostgreSQL skips a schema of the
  search path that the role may not use, so a statement that names no schema
  finds no table, and the server answers 42P01, undefined table, and not
  42501. The version read is then typed `SchemaNotInitializedError` and any
  other read `SchemaMismatchError`. So the version read does not stop a
  migrate under such a role: it reads a database that was never initialized,
  and the migrate sends its first write. Where the search path names no
  schema the role may create in, the server refuses that write with 3F000,
  the migrate ends in `SchemaMismatchError`, and nothing is written. Where it
  also names a schema the role may create in, the migrate builds the tables a
  second time there and answers, and the store's own schema stays as it was.
  Cases on a real server hold each of these answers as a recorded boundary
  (§3.4), and typing them is a later change that BUILD.md names. MySQL: 23
  numbers whose names say the account was refused, kept by
  number because MySQL files them under three states: 28000 for a refused
  login (1045, a wrong password or an account that does not exist), 42000 for
  a missing privilege (1142 on a table, 1044 on a database, 1227 for a
  statement), and HY000 for an account that is locked (3118), blocked, or past
  its password (1820, 1862). That list is held to the server's own list too
  (§3.4). Four refusals of a MySQL login are left out of it and stay an
  outage, because a new credential cures none of them: 3159 says the server
  takes only an encrypted connection, 1251 and 1524 say the client and the
  server share no way to log in, and an error the driver raises itself when
  it cannot load the plugin an account asks for has no number. 3530 is left
  out too: it answers `SET ROLE`, which the store never sends. libSQL: its
  client reports every HTTP answer that is no success
  under one code, `SERVER_ERROR`, and keeps the status as a number on the
  error's cause. 401 and 403 are an access refusal, read from that number and
  never from the message. The client reads the body of such an answer under
  three content types, each compared as a whole string. Under exactly
  `application/json` it parses the body, and a body with a `message` member,
  or one it cannot parse, becomes an error with no status. A gateway in front
  of a server answers a token it refuses in that shape. Under `text/plain`,
  and where no content type is given, it reads the body as text, quotes the
  text in its message and keeps the status. Under every other content type it
  drops the body unread and keeps the status. So a client the executor opens
  sends its requests through a `fetch` of the executor's, which rewrites one
  answer: a 401 or a 403 whose content type is exactly `application/json`. It
  hands that answer on with the same status and the stream of the body unread,
  under `application/octet-stream`, a content type whose body the client
  drops. Every other answer it hands on as it came. The status is still read
  in one place, on the error's cause. The message of a rewritten answer is the
  client's `Server returned HTTP status` with the status. It no longer holds
  the text of the server's `message` member, which the client showed before
  on an error of the wrong type. The `fetch` reads no body and copies no
  reason phrase. It awaits the runtime's `fetch` and builds one answer from a
  status it has checked, one fixed header and the stream, so it fails only
  where the runtime's `fetch` fails. It takes that `fetch` once, when the
  executor's module loads, as the client's library takes its own, so a
  process that replaces the global one later sends its libSQL requests as it
  did. A refused answer under `application/json`
  whose body is cut short or never ends is an access refusal too, where the
  client by itself gives an outage or waits. A case that compares a client the
  executor opened with a client that has no `fetch` of the executor's holds
  the `fetch` to that one answer (§3.4). The client's library can also
  ask a server which protocol versions it speaks through the same `fetch`, and
  it takes an answer that is no success to mean "not this version". The client
  at the version this repository pins opens HTTP at one fixed version and
  sends no such request, measured against a loopback server. A refused status
  handed on with its status is still no success to a later client that does.
  A client made elsewhere and handed to the executor sends with the `fetch`
  its maker gave it. A hosted libSQL server, measured on 2026-11-08,
  answers 401 to a token whose signature it does not accept and to no token at
  all, and 400 to a token that is no token at all, a plain word. Three answers
  of libSQL keep the type they had, an outage. A 400: beside the measured
  answer to a plain word, a server answers it for any request it cannot read,
  so the status does not say that a credential was refused. A WebSocket upgrade the server refused, which
  a `ws:` or `wss:` URL meets: the client reports it under another code,
  `HRANA_WEBSOCKET_ERROR`, whatever the status, and carries the status only
  inside its message, which the executor does not read. And a write sent under
  a token that may only read: what a hosted server answers it is NOT KNOWN
  here, because no test can reach one, so nothing is mapped for it and it
  keeps whatever type its code has today, an outage unless the client names a
  SQLite constraint code. A database file has no credential. One difference
  between dialects is deliberate: a syntax error is
  permanent on the two servers, which give it a code of its own, and an outage
  on libSQL, because SQLite files it under its generic code `SQLITE_ERROR`
  together with a transaction state error that a new connection cures, and
  mapping by code cannot tell the two apart. A shared conformance surface holds
  the kinds a consumer can meet on every dialect (§3.4).

  A worker pass treats a permanent store error, and a store's refusal of its
  credential, EXACTLY as it treats an outage,
  at its own store calls and at a context store call alike: the pass ends
  `aborted`, nothing more is written, the task's attempts are untouched, and
  the lease recovers the run, on the infrastructure budget if the run had been
  activated. The reason is that naming an error more precisely must not change
  who pays for it. Before the types existed these failures were outages and were
  paid from the infrastructure budget. A statement the credential may not send
  was a permanent store error on PostgreSQL and MySQL and an outage on libSQL.
  A pass whose task let the error through ended `aborted` for either, and it
  ends `aborted` under the new type. The type changes one thing, on the two
  servers, to what libSQL did: an access refusal ends the pass for every flow
  of the task, as an outage does, where a permanent answer reaches the task
  (see "After an infrastructure error" below). So a task that catches the
  refusal of such a statement and returns was completed on the two servers,
  and is not completed now: its pass ends `aborted` and the run is retried.
  Thrown into task code as an ordinary
  error, the same failure would be recorded through `fail` as the task's own
  and paid from the attempts the caller asked for. `SchemaMismatchError` at a
  context store call IS billed that way in this build, and is left alone here.
  So a deterministic failure inside an activated run is still retried until the
  infrastructure budget is gone, and its task still ends
  `$InfraRetriesExhausted`: the type makes the cause nameable at every catch,
  and no transition exists yet that ends a run for it. Ending such a run at
  once, under a terminal reason of its own, needs a new reason and a new
  transition, which is a spec change first (BUILD.md, PR2.5a). The driver loop,
  the tick, the launch reconciler, the inline launcher and the HTTP worker
  treat every throw alike, and none of them changed. The SDK's replay
  equivalence harness holds "exactly as an outage" at every store call it
  SAMPLES, which is the odd calls of a program from the third and its last
  call, and not every call: each sampled call is failed once with an outage,
  once with a permanent store error and once with a refusal of the credential,
  each run is held to the kind it asked for,
  and the file's last case is a floor that fails unless every store method the
  sweeps failed at all met all three kinds. All twelve do.
- **A failed batch is reported once, and its executor serves the next call.**
  Whatever a batch failed on, the executor answers the batches after it as if
  the failed one had never been sent. The failure is one error, to the one
  caller whose batch it was. No other batch fails because of it, a batch that
  was already waiting behind it included, and nothing the failed batch began
  stays open on a connection that a later batch uses. The rule binds every
  executor of the port, a third party's and a port in another language included,
  and it covers the driver beneath the executor: what a driver leaves behind on
  a connection after a failure is the executor's to clear. The two server
  executors meet it by how they run a batch, as one transaction on a pooled
  connection that is rolled back and given back to the pool when it fails, and
  discarded instead when the rollback fails or the connection itself was lost.
  Provoked once on servers of our own, a write that the server's lock wait limit
  refused inside a batch, PostgreSQL's `lock_timeout` (55P03) and MySQL's
  `innodb_lock_wait_timeout` (1205), twelve times in a row, left each executor
  answering a read while the lock was still held and a write once it was free,
  with every failed batch's first write undone. Two shared conformance cases
  hold all three dialects to it with a real driver (§3.4), because a fault
  injected above the driver, which is all the fault matrix can inject, cannot
  see what a driver leaves behind: one fails write batches inside, on a broken
  constraint, and one makes a write batch give up waiting for a lock another
  connection holds, the failure that breaks a libSQL connection.

  libSQL's local client does not meet it on a database FILE, and the executor
  makes up the difference. What is left behind is the failed batch's own `BEGIN
  IMMEDIATE`. When another connection holds the write lock past the busy
  timeout, SQLite fails that statement with `SQLITE_BUSY` and, so that a caller
  may step it again, does not end it: the statement stays in progress, counted
  as a writing statement, until it is reset or finalized. SQLite refuses every
  `COMMIT` on a connection while a writing statement is in progress, with
  `SQLITE_BUSY: cannot commit transaction - SQL statements in progress`. The
  client library (`@libsql/client` 0.15, its local sqlite3 client) prepares a
  new statement for every call and runs it once. Its native binding (`libsql`
  0.5) resets a statement only before it runs it AGAIN, never after a step that
  failed, and offers JavaScript neither a reset nor a finalize. So nothing
  finishes the failed statement but the garbage collector, which finalizes it
  after a collection AND a turn of the event loop. Until then every batch on
  that connection fails at its `COMMIT`: a read, which takes no write lock, and
  a write sent after the lock is free alike. A second executor on the same file
  is not affected. Measured by a reviewer of another pull request, in a process
  of its own beside a lock held for about eight seconds: the first write waited
  5,007 ms and failed locked, the second got the lock at the release and failed
  at its `COMMIT`, calls that began after the lock was free failed in 0 to 5 ms,
  writes among them, and the first success began 72 ms after the release. One
  outage was reported as several. The defect is the library's and is open
  upstream (tursodatabase/libsql-client-ts#352, which points at
  tursodatabase/libsql-js#228). It is still there in `@libsql/client` 0.18.0,
  measured by a reviewer, whose local connections are a pool that `reconnect()`
  reopens, so what follows about closing a client before reconnecting it is
  about 0.15, the version this repository pins.

  The executor therefore ASKS before it trusts. Every failed batch of a database
  file marks its connection suspect, and the next batch first puts the question
  a `COMMIT` is asked: an empty read transaction commits only when no writing
  statement is in progress and the connection is outside a transaction, the two
  states that fail the batches after a failed one. It is sent as SQL text, which
  the binding prepares, steps and finalizes inside one call, and the client
  rolls back the empty transaction when its `COMMIT` is refused, so the question
  leaves nothing behind whatever the answer. It costs a median of about 3
  microseconds on a whole connection. A connection that answers is kept, which
  is every failure that left nothing in progress, a broken constraint for one. A
  connection that refuses is replaced: the executor closes the client and
  reconnects it, and the two PRAGMAs a file needs are applied to the new one
  before the batch runs. The rule is "ask, then replace what is broken", and not
  "replace after any failure", because a replaced connection is not closed at
  once, as the measurements below say. The lock wait is the path production
  meets, and the question does not name it. One other path is known. SQLite ends
  an `EXPLAIN` listing with `SQLITE_DONE` and does not halt its statement, so an
  `EXPLAIN` of a writing statement stays counted as writing and fails its own
  batch's `COMMIT` and every later one on its connection, measured on an
  in-memory client with no lock anywhere. On a file the question covers it. An
  in-memory database is never given a new connection, and no statement a store
  sends is an `EXPLAIN`, so there it is a hazard only for a test that sends one
  inside a batch, and the plan tests send a write's `EXPLAIN` through the raw
  client, outside any batch. The question cannot see a READING statement left in
  progress, because a reading statement does not stop a `COMMIT`: an `EXPLAIN`
  of a read inside a batch leaves one, and its connection is kept. Measured,
  only the first read on that connection after another connection's write sees
  the new row: later reads are stale, rows 1 and 2 where another connection had
  made them 1, 2 and 3, and the executor's next write on that connection fails
  with SQLITE_BUSY_SNAPSHOT, as an outage. That is the recovery's one known
  false negative. It predates the recovery, and no statement a store sends is an
  `EXPLAIN`.

  A recovery can fail too, because opening a connection and applying its
  PRAGMAs are calls on a file that another connection may hold or that may be
  gone. That failure is an outage, reported once, to the caller whose batch was
  next, and the debt stands: the connection stays suspect, so the call after it
  tries again before its batch. One state needs care of its own. The client's
  `reconnect()` closes the old connection and then opens the new one, so an open
  that failed would leave the client holding the connection it closed, and the
  binding ends the whole PROCESS, with a panic that no `catch` sees, when the
  transaction state of a closed connection is read, which the client's batch
  does whenever it fails. So the executor closes the client before it
  reconnects: a client whose open failed is then closed itself, and it refuses
  every call, the question included, before anything reaches the binding.

  A new connection must reach the database the executor had, because the
  client's `reconnect()` opens a path. The executor fixes its database file when
  it is made. `open()` resolves a relative path against the directory the
  process is in, so a later change of directory does not move it, and right
  after its client opens the file it records the path the client stores and
  reopens, the file that path names with every symbolic link resolved, and that
  file's device and inode, from the path just before the open and just after, so
  a path that named another file in between leaves it no file it can be sure of.
  A client handed to the constructor is fixed the same way, at construction,
  from the URL it was created with, the constructor's optional third argument,
  and a file-backed executor made without that URL never reconnects. A URL the
  one reading refuses (§3.11) is refused by the constructor too, with the
  `TypeError` the opener throws, and fixes no file silently. The scheme
  is read case-insensitively, as the client reads it, and an empty path, which
  SQLite makes a private database of its one connection, and a `file::memory:`
  path are treated as `:memory:` is: never reconnected. Before a reconnect the
  path the client will reopen must still name the fixed file, so a file that was
  removed or replaced, and a path that now leads elsewhere, through a re-pointed
  directory symlink or a relative path after a change of directory, are refused
  before anything is opened, because the client offers no way to open without
  creating a file. After the reconnect SQLite must name the fixed file and the
  path must still name it, or the new connection is closed before it serves a
  batch. Either refusal is an outage that the next call retries, never a switch
  to another database. Two windows are left. A file put at the path between the
  client's open and the stat that follows it inside `open()` is taken for the
  executor's own when the path named nothing before the open, which is when the
  client created the file. Between the check before a reconnect and the reopen,
  the path can come to name another file, or none, in which case the client
  creates an empty one; the check after the reopen then refuses that connection,
  so this window ends in a refusal, and at worst an empty file, never in a
  switch, and only a file swapped away and back between the two checks could
  pass both. After a refused reconnect the executor keeps the connection it had:
  while its failed statement is in progress every call is an outage, and once
  the garbage collector finalizes that statement the connection serves the file
  it opened again, as the base does, whether that file is still at its path or
  was unlinked.

  A database file's batches run ONE AT A TIME, each after the one before it has
  been answered and has marked its connection if it failed. The local client
  runs a batch without yielding, so two batches never overlapped, and the queue
  takes no concurrency away. It adds a few promise hops to each batch.
  Interleaved on a file with main's executor, a read batch's median was 47 to 48
  microseconds against 49 on main and a write batch's 420 to 424 against 417 to
  425, while a write's 95th percentile was 620 to 634 against 595 to 598 in both
  runs, which may be those hops or the load of a shared machine: the measurement
  cannot tell them apart. A batch's statements are copied when `batch()` is
  called, each argument array and each byte array argument with them, so what a
  caller changes after the call, while the batch waits for its turn, changes
  nothing that is sent. Every other argument is a string, a number, a bigint or
  null. When a caller resumes does change. Each batch settles in its turn, so a
  caller that closes the executor after its own batch closes it before a batch
  sent in the same tick has run, and that batch is refused, where before the
  queue both committed. Without it, a batch that was already waiting when
  another failed ran on the broken connection BEFORE the failed call's own error
  handling had run, and the outage was reported twice again. Two store calls
  made in one tick is an ordinary shape, a task that starts two steps together.
  A hosted client keeps its concurrent requests, and an in-memory database is
  not queued. Three things a queue can do wrong are each held or ruled out. No
  batch can wait for itself: the only code that runs inside a turn is the
  executor's own send, which calls nothing of the port, and the store, the admin
  and core's fenced batch all await `batch` from outside a turn. A rejected
  batch neither stops the batches behind it nor leaves a rejection unhandled,
  which a case holds with five batches sent in one tick, two of which fail.
  `close()` with batches queued answers each of them with the client's own
  refusal and hangs none, and a closed executor stays closed: it keeps a flag of
  its own and is never reconnected, because `reconnect()` reopens a closed
  client and the recovery closes the client itself before it reconnects. A
  client handed to the constructor that its owner closed is not reopened either:
  the executor tells its own close before a reconnect from the owner's, and
  checks both after the question. After a reconnect that threw, a handed
  client's owner's close can no longer be told from the recovery's, so that
  client is taken for closed by its owner and never reopened, while an executor
  that made its own client, in `open()`, tries again.

  An in-memory database lives in its one connection, so it is never replaced,
  and a case holds that it keeps its rows through a failed batch. It cannot
  meet the lock wait, because no second connection exists to hold its lock. A
  hosted client opens one stream for each batch and closes it whether the
  batch succeeded or not, so nothing of a failed batch outlives it on the
  client, and the executor does nothing there. That is read from the client's
  source and not run: nobody here can run a hosted server.

  What a replaced connection costs. Closing the client, reconnecting it, its two
  PRAGMAs and the first batch on the new connection take a median 0.23 ms,
  against 0.03 ms for a batch on a kept connection, measured on a file with a
  schema of the store's size, and they are paid only after a failure that really
  broke the connection. The abandoned connection holds no write lock and no read
  snapshot: a case has another executor write and a `wal_checkpoint(TRUNCATE)`
  complete unblocked while it is still open. Until it is collected it is still a
  connection to the file, and libsql-js#228 reports what that keeps: its shared
  lock on the file, so that the file cannot leave write-ahead logging mode while
  it lasts. It holds two descriptors and about 0.2 MB, because the binding keeps
  a connection open until every statement prepared on it has been collected. The
  descriptor on the database file can outlive even that: SQLite keeps it open
  while another connection of the process holds the file, because closing it
  would release the process's POSIX locks on the file, and later opens reuse it.
  A reviewer counted 31 such descriptors after 30 replacements. What releases it
  is a collection and then a turn of the event loop, both. A collection with no
  turn after it released nothing in the reproduction, and turns with no
  collection release nothing: after each storm with turns below, a second of
  idle turns released none of the 201 to 244 descriptors left. The storms ran in
  a process that does nothing else, in plain JavaScript on Node 22, with a lock
  held throughout, the busy timeout lowered to 1 ms, and every failed write
  followed by a read that must be answered. With one turn of the event loop
  after every failure, 3,000 and 20,000 failures in a row peaked at 251 to 255
  descriptors on the database, 279 to 283 in the process, which began with 33: a
  sawtooth between about 135 and 255, with 115 to 123 MB resident. A process
  limited to 1,024 descriptors has about 740 to spare at that peak. Every write
  failed locked, no read failed, and nothing else happened. With NO turn of the
  event loop between failures nothing is released: 3,000 failures left 6,003
  descriptors and 625 MB, and a second of idle turns afterwards released about
  half of them, whose collection had run and whose finalizers were waiting for
  that turn. Production does not get there. A failure that breaks the connection
  is a lock wait, which blocks its process for the whole busy timeout, five
  seconds that production cannot shorten, so 2,000 of them are 2.8 hours in a
  process that serves no timer and no socket. A call on the local client is no
  turn of its own, because the native call returns before its promise settles,
  so what matters is that every path that calls the store again after an outage
  waits on a timer first. The resident loop parks on the clock after a failed
  tick, and yields a turn after at most 32 passes that did not sleep. One tick
  fails at most a few calls for each run it claimed, which its claim limit
  bounds. The heartbeat pump sleeps half a lease before every beat and stops at
  its first failure. A worker pass ends at a store outage, and a later tick
  launches it again. The rollback loop returns at an outage. A hosted route
  makes one attempt for each request, which arrives over a socket. A failure
  that leaves nothing in progress replaces nothing, so a storm of permanent
  errors holds the descriptors it began with, 4 of 4 across 3,000 failures, turn
  or no turn.

  The workaround is meant to be deleted. A canary case runs the defect against
  the RAW client, and on the day the library finishes a statement whose step
  failed it fails with a message that says what to delete (BUILD.md, PR3.15).
- Heartbeats via the scheduler-plane `heartbeat` CAS. Under `inline` placement
  this rides along with checkpoint writes (same DB); under `dedicated` placement
  it is a separate call on its own cadence — extend when remaining lease < ~50%,
  throttled, so shard-DB write rate stays transitions + throttled heartbeats.
  The cadence is derived from the exact lease milliseconds, including legal
  subsecond leases; no one-second floor may outlive the lease it protects. A
  refused `heartbeat` names why, like a refused write: `cancelled` when the
  task's cancellation ended the run (the AB001 equivalent), and `lease-lost`
  otherwise (AB002). Either one stops the handler at its next context call.
- On completion/failure: `complete_run` / `fail_run` — the leading CAS checks
  `claimed_by=:token AND state='running'`, so a zombie whose lease was swept
  cannot win; every mutating follow-on keys on that CAS's per-invocation
  statement stamp and post-state. Retry *policy* lives client-side (same jsonb
  strategy) but all absolute timestamps are computed in SQL
  (`unixepoch('subsec')` arithmetic) with clients passing only relative
  durations — instance clock skew must never move engine time (Absurd's
  `current_time()` discipline, ported; a nullable fake-now in the shard-meta
  row recreates its test affordance).
- **After every suspension or terminal transition that leaves future work —
  sleep, await-with-timeout, retry scheduled, voluntary exit — the worker
  unconditionally pings the driver** (or arms an alarm for its wake time). Not
  just "if backlog remains": a 10s `sleepFor` creates a wake the currently-armed
  alarm knows nothing about, and without the ping it would wait for cron.
- Function-timeout safety: before `maxDuration` (800s Pro; 300s default) the
  worker checkpoints and exits via **voluntary, attempt-neutral chaining**:
  `schedule_run(run, now)` (same run, same attempt — Absurd's own suspend shape)
  + ping; the next tick relaunches and the checkpoint cache resumes it. Lease
  expiry is NOT the sanctioned continuation path — it routes through the sweep
  and costs an infra retry plus latency. Runaway chains (the risk AWS documents
  for recursive Lambda patterns) are bounded by the task's
  `cancellation.max_duration` wall-clock policy, with the lease as the
  concurrency guard.
- The worker server and the resident driver's `/wake` server bind to 127.0.0.1
  only. Neither installs a server `error` handler after bind, so a server error
  is an uncaught event that ends the host process. Every pass it was running
  recovers through the lease, like any other worker death. Their limits, their
  shutdown order, and the deadline of the ping are in §3.9 (the local HTTP
  transport's lifecycle).
- Rolling deploys, ported from Absurd: a worker whose build has no handler for
  the claimed task name **defers** the claim before activation (`deferLaunch`,
  15s + jitter, nothing consumed; the activation bullet above says how the name
  is read). The launch still carries only ids, so older drivers keep working and
  no payload can name a task the claim does not hold. Deploy workers before enabling producers, and old runs survive
  new code. In-flight runs resuming under changed code rely on checkpoint
  stability: step names/order must stay compatible, or the task name is
  versioned (`report@v2`) so old runs finish on old handlers.
- Durable calls started together, which a task writes as `Promise.all`. Every
  keyed call (a step, a sleep, an await, a spawn) takes its key when the call is
  MADE, in the order the task writes the calls and before anything is awaited.
  A group therefore replays by position, whatever order the store answers its
  calls in. What the engine promises of a group is what it promises of any
  program: the same result, the same failure, and the same checkpoints on every
  schedule. The order the calls are answered in, how often a step's body ran,
  and the order the rows were written are no part of that.
  - A durable call made while a step is pending is refused, and the refusal
    fails the task for good: a `FatalTaskError` that names the call. A step is
    pending while its body runs and while a registered step writes its start
    marker. `emitEvent` takes no key and may be called inside a step, so it is
    never refused this way.
  - Every other group is admitted, and replays the same on every schedule: two
    awaits of one event, two spawns, two awaits of children, two sleeps, and a
    sleep or an await with a step started AFTER it. What follows a group is
    ordered as the next point says, with two exceptions that it names: a sleep
    made while another flow is between calls, and an `emitEvent` in a flow that
    shares a step or task name with another.
  - **The order results reach the task in.** Two calls that are pending together
    can be answered in either order, and the order decides which call the task
    makes next. A step name is numbered in the order its calls arrive (`record`,
    then `record#2`), and so is a task name (`$spawn:child`, then
    `$spawn:child#2`), so two flows that each await something and then call
    under one name are handed a checkpoint by the order their awaits were
    answered in. A first pass answers them in the order they settle. A replay
    used to answer each memoized await as soon as its call was made, which is
    the order the calls are made in, and when the two orders differed each flow
    was handed the other's checkpoint and the task completed with two values
    swapped. A task name shared by flows was numbered the same way, and each
    flow was handed the other's child. The engine now records the order, and a
    replay follows it.
    - **What is recorded.** A call whose life overlapped another call's in one
      pass, from the moment it is made to the moment its result reaches the
      task, gets a number: the marker `$order:<n>`, a checkpoint whose state is
      the key of the result it names. Numbers are taken in the order results
      become ready, and results reach the task in number order. A call that was
      alone stores nothing, so a task that makes one call at a time stores no
      marker and makes the store calls it made, with one exception: the answer
      of a wake is stored with a marker before the task function runs (above),
      whether or not its await turns out to be alone.
    - **The write order.** A marker is stored before the result it names. A
      marker whose result never landed names nothing, is ignored, and its number
      is not used again. A call that began alone and was joined while its result
      was being stored gets its marker after the result and before the result
      reaches the task. So a result that reached the task and needed a marker
      had its marker stored before it reached the task, and a pass that dies
      anywhere in between leaves a result that no flow was handed.
    - **The replay.** A result with a number waits until every lower recorded
      number has reached the task. A result the pass produces takes the next
      number and waits behind every recorded one, which puts new work after what
      the first pass had answered. After a result that was recorded, the next
      waits for a turn of the event loop (the clock's `yieldTurn`), so that what
      the task does with a result, up to its next durable call, finishes before
      the next result arrives, as it did in a first pass when a store call
      separated them. The first number of a pass waits for a turn too, on every
      pass. A memo with no number is handed over as soon as its call is made, so
      the first turn of a pass holds those memos and the chains behind them,
      whatever their length, and each later turn holds one numbered result. A
      pass that handed its first number over in its first turn ordered the chain
      behind it against the others by their length, where the pass that stored
      what came next had a store call or the answer of a wake before that
      number: a sleep beside an await that timed out, then a step under one
      name in each flow, was replayed with the two rows swapped by the pass
      after the wake's. A sleep made beside another call has its number stored
      ahead of the park. So has a sleep made while a result that an earlier
      pass recorded has yet to reach the task, whether or not that result's
      call has been made: the flow that is handed it goes on while the pass
      suspends, and what it stores before the park lands is read by the next
      pass after the sleep. Without the number, a flow that slept first, beside
      a flow whose await had timed out, was handed the step row that flow had
      stored under a name they share.
    - **A wait that cannot end.** A result waits only for calls that the first
      pass made and answered earlier, and a task function that is a function of
      its parameters, its attempt and its results makes them again in that
      order, so the wait ends. One number is recorded with no call answered
      under it, the answer of a wake (above), and the end of this point takes
      it. A task function that is not, such as one that
      names a step after `ctx.attempt` or after the clock beside another call, or
      one that runs fewer flows on a later attempt, can be recorded waiting for a
      call that it never makes. Whether a call will be made is not something the
      SDK can see: a flow that waits on a timer of its own, outside the SDK, has
      no pending call and may still make it. So the release is a fact of the
      heartbeat and not of the event loop. The pass's heartbeat beats at half the
      lease, and a beat that finds a call waiting, and no result handed over
      since the turn that followed the last recorded result ended, gives up on
      every number of an earlier pass that nobody has asked for, the first at
      once and each next as it comes to the head. By the end of that turn every
      call the result led to has been made, so a call that still waits is behind
      a number nobody has asked for. The beat used to judge from where the wait
      began, and a replay that skipped a flow between two waited a second beat
      when the later of the two was started first, because a result handed over
      after that wait began read as a sign of life. A beat that itself saw a
      result handed over since the beat before is not stuck either.
      The number of the answer of a wake is given up the same way and no
      sooner. It is recorded before any call has asked for it, so a program that
      is a function of its parameters, its attempt and its results waits for a
      beat too when it makes a new call ahead of that await. The rule of the
      wake's answer (above) says which passes wait.
      Giving up hands nothing over, so it is no sign of life, and the bound
      is one beat whatever the number of calls skipped: at most 30 seconds at a
      lease of 60. That pass goes on in the order its calls arrive, which is the
      order it had before markers. A wait that a beat cuts while a flow is still
      on a timer of its own is the price: that flow's calls are numbered in call
      order, as they were before markers. A pass whose lease has ended, or whose
      heartbeat has stopped, lets every waiting call go at once. A rollback pass
      waits until no result of its replay is held before it decides which
      rollbacks are owed, because the replay ends at the first call that has no
      memo, and a flow that was held for its turn registers its rollback after
      that. It waits on a release, and does not poll the event loop.
    - **After an infrastructure error.** A store call that fails with an outage
      of the store, a refusal of the store's credential, a lost lease or a
      cancelled run is thrown into the task
      function. A flow of the task that has yet to make a call is beside nothing
      when the error lands, and what it stores afterwards would be read by a
      replay with no marker to order it against what the failed call stored. So
      the pass stores nothing after the first such error, it lets every waiting
      call go, and it does not complete a task that caught the error and
      returned: a handler that swallows every rejection, with an empty `catch` or
      `Promise.allSettled`, ends its pass as aborted and the run is retried,
      where it used to complete with the error in its result. This holds for an
      error from any store call of the pass, on the last call of a run as on the
      first. The pass is ended only for what a retry can change, and a retry
      under a credential the store accepts changes a refusal of the
      credential. A permanent
      answer of the store repeats on every retry and an aborted pass spends no
      attempt, so it is not an error of this kind: it reaches the task and is
      handled as it was before markers, and a task that catches it completes with
      what it made of it. The answer of a wake is the exception. The loader
      stores its marker and then the answer before the task function runs, so a
      permanent answer of the store to either of those two writes reaches no
      code of the task. The pass ends `aborted` as it does for an outage, the
      run keeps its wake, and every later pass meets the same answer, until the
      infrastructure retries are spent and the task ends
      `$InfraRetriesExhausted`. Before the loader stored the answer, the await
      made that write, and a task that caught the error completed with what it
      made of it. An error raised at the top of a durable operation for a lease
      that the heartbeat found ended is not a store call's, and that run is
      refused at `complete` by its fences.
    - **Compatibility.** The markers are ordinary checkpoints under names no
      task name can take, and the store, its port and its schema do not change.
      A build without markers ignores them, replays in the order its calls
      arrive, and stores its results with no marker, so a task written by this
      build runs on the older one as it ran before markers, and a task in flight
      from the older build has no markers and replays as it did. A result with
      no marker reaches the task as soon as its call is made. A fleet that is
      part older and part newer gives a task the order it had before for as long
      as an older worker touches it, and no task fails for that, so no stage of
      a deploy is needed.
    - **Cost.** A call that overlapped another stores one more checkpoint,
      before its result: two awaits started together store two markers, and a
      flow that makes three calls beside another stores three. A wake stores
      one, whatever its await is beside.
    - **What it does not close.** The order fixes which result reaches the task
      first. It does not fix the order of two calls that a timer or other I/O of
      the task's own decides: two flows that each wait on a timer before calling
      under one name are numbered by the timers, in a replay as in a first pass,
      and a step body that takes time in a first pass and none in a replay can
      make the two orders differ. Nor does it order a sleep that is made alone
      against a flow that has yet to make its next call. A sleep takes a number
      when another call is pending or a recorded result has yet to reach the
      task. A flow that is a few promise turns from its next step is neither, so
      the sleep parks the run with no number, and the flow's step can land
      before the park does. The pass after the sleep hands the sleeping flow its
      sleep as soon as the call is made, that flow reaches a step name the two
      share first, and it is handed the row the other flow stored. Nor does it
      order what follows an `emitEvent`. An emit stores no memo and takes no
      number, so the flow behind it goes on when the store has answered, on
      every pass. An emit that takes longer on one pass than on the next can
      move that flow across a recorded result of another flow, and where the
      two share a step name each is handed the row the other stored. No wake is
      part of either, and `wake-answer.test.ts` pins what the engine does today.
      The refusal of a call made while a step's body runs is a separate gap,
      below.
  - Two sleeps started together run one after the other. `sleepFor(5)` beside
    `sleepFor(7)` sleeps 5 seconds and then 7, not 7. A sleep suspends the whole
    run, the first suspension ends the pass, and the second sleep's seconds
    count from the pass that reaches it. A task that wants the longer of two
    waits sleeps once, for the longer. A sleep beside an await is the same:
    `sleepFor(100)` joined with an await that times out at 30 ends, with no
    event, at 130 seconds, whichever of the two suspended the first pass
    (`wake-answer.test.ts` holds both).
  - The members of a group must not depend on one another. A task that awaits,
    in a group, the event the same group emits can park before its emit lands,
    and then nothing wakes it.
  - **Known gap: the refusal is made by the pass that runs a step, and a pass
    that replays the step raises nothing.** A group that starts a step ahead of
    another durable call is refused on the pass that ran the step, and fails
    the task for good. If the outage or crash takes the failing pass's own
    `fail` call, after the step's checkpoint landed, the next pass replays the
    step from its memo and admits the later call, so the task completes, and a
    saga starts the later step and rolls it back. The same program ends two
    ways depending on which store call an outage took. The engine does not
    close this. A guard held while a replayed step settles closes it and
    refuses, on every replay, an ordinary fan-out written as concurrent flows,
    which is a worse change: it fails such a task for good the first time it
    replays, and a task in flight of that shape fails at its next replay.
  - **Known gap: one flag cannot tell a call nested in a step from a call that
    a sibling flow makes while the step runs.** A flow is an async function of
    the task's own that awaits and then makes a call. Two flows started
    together, each awaiting something and then calling a step under a name of
    its own, are an ordinary program with no call inside a step, and a call that
    lands while the other flow's step body runs is refused as nested. Results
    reach the task a turn of the event loop apart, so the flows of the harness's
    programs over emitted events, over spawned children, and over a step whose
    body takes no time are not refused, at any store call. A flow whose step
    body waits on a timer is: two flows that each wait on a timer of their own
    and then run a step whose body takes time are refused at 4 of 5 store calls
    an outage can take and complete at the other one. So is a flow that starts
    flows of its own: two flows inside one outer flow, beside a third, that each
    await an event and then record a step under one name, are refused at 1 of the
    22 store calls an outage can take and complete at the other 21. Telling the two apart needs
    the call's async context, which an SDK with no import from the runtime does
    not have, and admitting the calls of sibling flows reverses the refusal above.
    It is an option in BUILD.md (PR3.4d), with its trigger.
  - A call made later than the step's own synchronous run, after the task
    awaited something that is not durable and while the step is still pending,
    races the step's body on the pass that runs it. No guard makes that the same
    on two passes, and the engine does not try.
  - What holds this. The SDK's replay-equivalence harness
    (`packages/sdk/test/replay-equivalence.test.ts`) draws these groups in both
    of its generators, beside the programs of one call after another that it
    drew before, and runs every program with an outage injected at each sampled
    store call. It observes a group by position, as `Promise.all` answers it,
    and never in the order the calls were answered in. A program with an
    admitted group is held to the whole comparison every program is held to:
    the same ending, result, failure, checkpoint table and task counts as the
    run with no fault, and for a saga the same rollback order and the same
    output handed to each rollback. A program with a refused group is held, at
    every fault point but the known gap's, to the same failure, to the refused
    call having run no body and left no row, to the saga's row checkers, and to
    a checkpoint table equal to the reference's but for the first step's own
    rows, each of which is either missing or exactly what the program says it
    holds. That trusts neither run for those rows. Its false negative is a row
    of the first step that is wrongly MISSING from a run where it should have
    landed, which nothing sees. That is tolerable here: the task has failed for
    good, and the only later reader of those rows is the rollback, which is held
    to being run when and only when the start marker landed and to being handed
    the output when and only when the result landed. When that member was rolled
    back its place in the order is asserted too: it started last of all, so it
    is rolled back first. At the known gap's call the test pins what the engine
    does: the group is admitted and the task completes, or the saga's later
    member starts.
    The gap of concurrent flows that is left, a sibling's call that lands
    inside a step, is a witness rather than a comparison: `FLOW_PROGRAMS` has
    two programs of it, and says how many store calls the run with no fault makes, how
    it ends, and the store calls at which an outage ends it the other way, and
    the test runs an outage at every store call and fails on any other ending,
    so a gap that is closed by accident, or that gets worse, fails until it is
    changed on purpose. The order results reach the task in is held by programs
    of concurrent flows, each run with an outage at every store call, on a store
    that answers at once and on one that answers a turn later. A permanent
    answer is not injected into them: it is held by `permanent-answer.test.ts`,
    three programs that catch one at every store call, whose table is the same
    on a build without the order. `ORDERED_FLOW_PROGRAMS` has 14, written out with their
    answers: flows over a shared step name, over a shared task name (each flow
    awaits the child it spawned, so a flow handed another's child says so),
    flows that catch what their step throws, flows gathered with
    `Promise.allSettled`, flows whose own work between a result and the next
    call takes a different number of promise turns, and a flow that sleeps
    beside a flow whose await times out, each then recording under one step
    name, in both orders. `drawSharedNameFlows` draws
    twelve more, over emitted and external events, sleeps, and a first attempt
    that fails after the flows. Each flow carries values of its own, so a run
    that hands a flow another flow's result fails, and every run must complete
    with the answers. `delivery-order.test.ts` holds the queue, and
    `ordered-replay.test.ts` the markers, the fence, the give-up and the rollback
    pass, each with a case that fails when its line is removed. One case reverses the order two spawns are answered in and shows
    each child still under the key of its own call, and shows that the
    comparison fails when the children are swapped. Each shape heads a short
    program of its own, so every shape runs at every fault point whatever the
    random programs draw. The file's self-tests fail when a generator stops
    drawing a shape, when a shape is taken out of its table (one self-test names
    every shape), when a generated method does not say whether a group holds it,
    when a shape is in no program the file runs, and when a kind of call is made
    only inside a group. Two registered mutations keep the audit checking that
    these programs can fail: one lowers the guard while a registered step writes
    its start marker, and one lets a rollback pass keep its own ordinal. Twenty-nine
    more each remove one line of the order results reach the task in, and the case
    that names it fails.
- Child tasks: `ctx.spawn` a child, then await it *as an event*. The spawn is
  its own memoized step, so like every durable operation it is not called
  inside a `ctx.step` body. The await suspends like any other wait and holds no
  worker slot.
  `specs/ChildTasks.tla` models the completion event ahead of its
  implementation, for an await whose event and wait row live in ONE queue, and
  TLC checks it:
  - The child's FIRST terminal transition writes the completion event
    `$task-done:<taskId>` as a follow-on of the same fenced batch, and the same
    batch wakes a registered waiter. Every terminal batch does this: complete,
    terminal failure, both cancellations, and both sweep caps. With the emit as
    a second step, a crash between the two leaves a registered waiter asleep
    forever, which the model's liveness probe exhibits.
  - Every terminal batch takes the dialect's event lock, as `emit-event` and
    `await-event` do (§3.4 rule 2). The model's actions are atomic and
    mutually exclusive, and on PostgreSQL only the lock makes them so: without
    it a parent reads no event, the child inserts the event and sees no wait
    row, and the parent then sleeps forever. SQLite's single writer hides the
    race. No store takes the lock. The completion event's statement names it
    where core defines it, and a batch holds the lock of a statement it admits,
    so a batch that adds the completion event holds its lock on every dialect,
    and a store has no line to leave out (§3.4 rule 2). Each terminal batch is
    still held by a PostgreSQL case that keeps the await's transaction open
    across the whole terminal batch, with a trigger that sleeps after the wait
    row is inserted: a locked batch waits and wakes the parent, and an unlocked
    one loses the wakeup every time. The await that records an outcome writes
    the event too, so it takes the same lock, and a case of the same kind holds
    it: two such awaits of one child, the first held open after its insert.
    Without the lock the second inserts the same row, the table's key refuses
    it, and the await is reported as an outage. The emit has a case of the same
    kind, and the await's lock is the other side of every one of them, so each
    batch that holds the lock has a case that cannot miss, and a mutation that
    stops the batch of that one label from holding it. A race of twelve real
    concurrent awaits against every terminal batch also runs on both dialects.
    It is a smoke and not the proof: with the lock dropped it caught one site
    of five.
  - A batch that can end a task holds the lock whether or not it ends one: a
    `fail` that schedules a retry, a lost-launch sweep that reopens, and a
    sweep that places a successor all hold it and record nothing. That is
    decided once, where the completion event's statement names its lock. A
    lock is taken before the transaction's first statement, on MySQL before
    the transaction, and only the compare-and-set inside it knows whether the
    task ends. Taking the lock after that statement won would wait on a lock
    while holding row locks, which is the order every executor rules out
    (event first, then rows). The price is one round trip on a dialect that
    pays one for each statement.
  - The PostgreSQL event lock has two forms, chosen by who owns the name. A
    caller's event takes the row of `event_locks` that every build has taken:
    inserted when it is missing, then locked. A process of an older build keeps
    running after a newer build has migrated, because a store never reads the
    schema version, so for the length of a deploy both builds emit and await the
    same events, and two lock kinds would not exclude each other. A PostgreSQL
    case runs one side as the older build, holds the await open, and sees the
    waiter woken in both directions. A task's completion event takes
    `pg_advisory_xact_lock` on a key hashed from the tag `durablerun:event`, the
    identity of the `events` table as the session resolves it, the queue, and
    the event name. No build before child tasks locks a completion event, so
    nothing has to agree with a row, and a row would be left for every task that
    ever ends, awaited or not. Keyed on the table and not on `current_schema()`,
    two pools that reach the same tables through different search paths still
    exclude each other. A hash collision can only serialize two unrelated
    events. The row lock can go once no build that takes it can still run, which
    BUILD.md records.
  - The MySQL event lock has one form. Every event lock there is a session
    named lock, taken before the transaction and released after it, and its
    name is `SHA2(JSON_ARRAY(DATABASE(), 'durablerun:event', queue, event
    name), 256)`. A completion event's lock is that same derivation over the
    name `$task-done:<taskId>`, so the await of a child, the batch that records
    an unrecorded ending, and all five terminal sites take one lock, and it
    is held across the completion event as it is across a caller's. It cannot
    collide with a caller's event. `emitEvent` and `awaitEvent` refuse a name
    that starts with `$`, so no caller's name equals a completion event's. The
    queue and the name are separate members of the array and never joined
    text, and the database is a member too, so two different events share a
    lock only if SHA-256 collides, which would serialize them and nothing
    else. The rolling-deploy concern does not apply to MySQL, because no MySQL
    build older than child tasks exists, so no process can be taking another
    lock for the same event. A case against a MySQL server holds the lock of one
    task's completion event and sees that task's terminal batch finish after
    the lock is released, and another task's before.
  - The event is first-write-wins like every event (§3.8.3), so it means "the
    first outcome this task reached", never "the task is terminal now".
    `retryTask` can take a failed task back to live, and a revived child that
    ends again does not rewrite the event. A parent that awaited before or
    after the revival sees the same outcome, which keeps its replay
    deterministic. The await can therefore disagree with the task's current
    result: after a failed child is revived and completes, the await still
    returns the failure while `getTaskResult` reports the completion.
  - A task can be terminal with no completion event: a build older than this
    protocol ended it, during a rolling deploy or before the protocol existed.
    No terminal batch will fire for it again, so an await that registered a
    wait would sleep forever. The await never registers on an ended child. It
    records the missing event itself (the model's `AwaitMaterialize`): it reads
    the child's row, and a batch of its own, `record-task-done`, inserts the event from
    that outcome, fenced on the row still carrying the stamp that was read, on
    no event existing, and on the awaiting run's live claim, under the event
    lock, and answers as a hit. "First outcome" for such a task means the first
    outcome RECORDED: the task row's terminal outcome at that moment is the
    best fact left, and it is the recorded first outcome from then on, through
    any later revival. A child revived between the read and the batch is live
    again, so nothing is recorded and the next round registers.
  - One case stays open, and it is an assumption the model states and cannot
    enforce: an older build that ends a child WHILE a parent is parked on it
    writes no event and wakes nobody, and no await is left to record it. The
    deploy rule covers it: every worker and driver runs this build before any
    task awaits a child. The model's probe `LegacyEndStrandsWaiter` lifts the
    rule and shows the waiter stranded. A timed await or a cancellation
    deadline bounds it, as it bounds an await cycle.
  - The completion event outlives every await of it. Event cleanup must not
    remove one while its task can still be awaited, or a late await would
    register a wait that nothing will ever wake. Retention (§3.12) relaxes
    this, which the maintainer approved on 2026-10-03: a purge takes a
    completion event only with its task's whole unit, and an await after
    that is refused and registers nothing.
  - A timed await that comes due consumes its wait row and returns no
    outcome, and a later emit finds no row to wake.
  - The name is reserved. Every event statement and the event lock take an
    `EventName`, which only core mints, in two ways: `EventName.fromPort`
    refuses a name that starts with `$` with `PortRefusalError`, which is a
    `RangeError`, and `EventName.taskDone` is the completion
    event of a task. A name no store can keep, one with a NUL or a lone
    surrogate, never reaches `fromPort`: the one check of the port's strings
    refuses it with `InvalidDurableStringError` before a store's entry runs
    (§3.4 rule 10), and a store's entry is the only caller of `fromPort`. An
    `EventName` carries that task (`taskId`, null for a
    caller's event) and the form a message shows a person (`display`): a
    caller's event by its name, and a completion event as `task <id>`, because
    the reserved name never reaches task code and the error of an await does.
    The wait registration reads the awaited child from the name it is given,
    so no caller passes a child's id beside its event, and no store formats
    the reserved name for a person or reads a task out of it. One store
    still tests the reserved prefix: the PostgreSQL executor, to choose the
    lock of a completion event. So the `emitEvent`
    and `awaitEvent` ports cannot forget the refusal, and they write or
    register nothing for a reserved name. The hosted emit route and the SDK
    already refused one through `UserName.parse`. Any other caller of the emit
    port could have won first-write-wins and forged a child's result, and any
    caller of the await port could have skipped the queue rule below. The child
    await is therefore its own port method, `awaitTaskDone(queue, taskId,
    runId, claimToken, stepName, childTaskId, timeoutSeconds)`.
  - A child's idempotency key is reserved the same way. `ctx.spawn` keys its
    child by the parent task and the call site, and the spawn receipt adopts
    whatever task holds a key, so a caller who could take that key would hand
    a parent a task of its own choosing, and its result. The spawn port refuses
    a caller's `idempotencyKey` that starts with `$`, the hosted enqueue route
    answers 400 for one, and the key is not a string the SDK passes:
    `SpawnOptions.childOf` names the parent's live claim and the call site, and
    the store builds the key in core (`childSpawnKey`), with the parent id's
    length first, so that no two pairs spell one key. `childOf` and
    `idempotencyKey` together are refused. A child is created only under its
    parent's live claim (ChildTasks.tla's `SpawnAuthority`): the insert presents
    the claim a child await presents, and a child spawn that created nothing and
    found nothing answers with the run's own refusal. A child that exists is
    found without a claim, which is what a replay asks. Refusing a caller's `$`
    key is a breaking change to the enqueue contract. A caller that used such
    keys gets `PortRefusalError`, which is a `RangeError`, at the port and 400
    at the hosted route, and has to
    rename them. Rows already stored under such a key stay as they are.
  - A port's refusal of what its caller passed has a type a host maps once.
    `PortRefusalError` extends `RangeError`, and core throws it where it threw
    a bare `RangeError` for a caller's name, key, or options: an event name
    that is reserved (`refuseReservedEventName`, behind `emitEvent` and
    `awaitEvent`; one that is not a string is refused before it, by the one
    check of the port's strings, with `InvalidDurableStringError`, which is
    of the same family, §3.4 rule 10), a reserved idempotency key
    (`refuseReservedIdempotencyKey`, behind `spawn`), and `idempotencyKey`
    together with `childOf` (`spawnIdempotencyKey`). `instanceof RangeError`
    still holds for them. `error.name` reads `PortRefusalError` where it read
    `RangeError`, which a caller that compares names will see, and so does
    the recorded failure of a task whose own code calls a port and lets the
    refusal escape. The SDK's own calls are not such a path: it makes a
    refused spawn or await a `FatalTaskError`, as before. `isPortRefusal` is
    the one definition of the family: that class, `InvalidDurableStringError`,
    which stays a `TypeError` because it was released as one, and
    `ChildAwaitRefusedError`. The hosted route answers 400 `invalid_request`
    for the family in one place and has no rule of its own for a reserved
    key: the enqueue route sends the key to the port. An answer carries a
    fixed code and never an error's name or message, so no answer changed. A
    number, a retry strategy, or a saga step name that a port refuses is
    still a bare `RangeError`. It is not a member of the family, so the
    mapping leaves it at 500. What the mapping answers is the family, and
    not what a route can raise today: no hosted route can raise
    `ChildAwaitRefusedError`, and it is answered 400 all the same, so a route
    that gains an await needs no rule of its own.
  - The payload is the child's first outcome, in the shape `getTaskResult`
    answers with: the terminal state, and the completed payload or the failure
    reason (`encodeTaskOutcome`, `decodeTaskOutcome`). The terminal batch binds
    it as a value, so no dialect builds JSON in SQL. The insert selects from
    the task row the batch made terminal, under the stamp of the statement
    that ended it, so a batch that ended nothing writes no event, and a `fail`
    that scheduled a retry writes none. It carries no conflict clause, which a
    follow-on insert may not have. An event that exists is left alone by a
    `NOT EXISTS` guard, which the event lock makes safe. Every store adds the
    insert and the wake through one core function (`addTaskDone`). A batch is
    held to it when it is built. The state a statement gives a task is nodes
    and never text: a state's name is a value node (`taskStateValue`), which
    the statement's text is compiled from, and the copy of a run's state is a
    subquery built from nodes (`stampedRunState`). A fragment anywhere in that
    value is refused, whatever it holds, because text can spell a state in
    more ways than a reader of text closes, and a generated UPDATE's type takes
    no text there. A statement that writes `tasks` and gives `state` a value
    that names a terminal state where the column can receive it owes the
    completion event, recorded under that statement's own stamp: a
    `FencedBatch` that holds such a statement and no follow-on that inserts a
    completion event gated by its stamp is refused when it runs, before
    anything is sent, on every dialect. So a terminal path that forgets the
    event, or names another statement as the one that ended the task, does not
    run. Nothing is checked after the batch. A terminal write's answer is its
    batch's answer, and a read after the commit could only change that answer
    for a transition that has happened. The rule reads what the column can
    receive and nothing else: the value itself, each result of a CASE and never
    a condition, and what a subquery selects, from a table or from another
    subquery, and never what it filters, joins on, groups or orders by. A
    filter chooses a row and a condition chooses an arm. A run id is a caller's
    string and may spell a state, and `deferLaunch`, `reschedule` and
    `suspendRun` bind it in the filter of the copy, so a run nobody has is
    answered with `LeaseLostError` whatever its id spells. Anything else below
    the value is read whole, as an operand of what the column receives. Of a
    derived or joined table it reads every column, whichever one the outer
    query takes, so there it refuses more than it must. The
    rule reads declared nodes, so four things are beyond it: a batch that
    names the wrong task, a value that produces a terminal state and names
    none, which is the copy of a stored state, even one whose own filter lets
    a terminal run through alone, a state the database assembles from
    pieces that name none, and the state of an INSERT ... SELECT that names it
    in a table its own SELECT reads from or joins, because for an INSERT the
    rule reads the selection at the state's position and not that SELECT's
    sources. Every shipped copy reads a run the batch left live, no shipped
    statement assembles a state, and spawn names `pending` itself. An insert
    that writes nothing passes every row-count audit, so what holds those is
    `childTaskViolations`, which runs after every case of the surface, over
    every terminal label, in the fuzz, and in the SDK harness.
  - A terminal batch names the task, and `complete` and `fail` are handed only
    the run. The store that activated a run remembers its task, so the
    worker's own terminal write pays no read. Any other caller pays one read of
    the run's task (`run-task`) before the batch. A run's task never changes
    and run ids are never reused, so neither the read nor the memory can be
    stale. The store forgets a run once its own `complete`, `fail`, or
    `failRollback` has ended it, so it holds the runs it activated and has
    not ended, a suspended run among them until its next activation tells the
    store again. The entry of an ended run can change no answer: it names the
    right task for as long as it stays, and a run remembered under another
    queue still loses the batch's compare-and-set. What it can do is take
    room. The memo holds 1,024 runs and the oldest leaves first, so a store
    that kept ended runs lost a run still at work after 1,024 newer
    activations, and that run's terminal write then paid the read. A
    caller sees the forgetting only when it repeats a terminal write through
    the same store: the repeat reads the run's task again before it is
    refused. Passing the task id through the port would remove the read, and
    would change the rule that a launch carries only the run and its token. The
    maintainer chose the memory.
  - A child is awaited only within its parent's queue. Events are keyed by
    queue and are shard-local (§3.7), so a same-queue child is the only one
    whose terminal batch can wake its parent: a child in another queue writes
    its event under that queue, where the parent's wait row is not. Awaiting a
    child in another queue is refused, as a permanent error that registers
    nothing, until a delivery protocol across queues exists and is modeled.
    The rule is decided inside the await batch: its compare-and-set registers
    a wait only while a task with that id is live in the parent's queue, read
    under the event lock, so the common await is one batch and no read. An
    await that neither registered nor hit reads the child once
    (`task-done-state`) to say why. A child in another queue, and a task that
    does not exist (the model's `AwaitUnknown`), throw
    `ChildAwaitRefusedError`, classified in core. A child that ended with
    nothing recorded is recorded, as above. A live child means the awaiting
    run's own claim is gone. A child in the parent's queue is never refused.
    The await's rounds, the classification of a refusal, its read and the read
    of a run's task before a terminal batch (`run-task`), and the batch that
    records an unrecorded ending are core's (`awaitTaskDone` and `endingTask`,
    beside `addTaskDone`), so every dialect runs one protocol and none writes
    it again. A dialect supplies facts. It opens and runs each of the three
    batches, so that every batch label stays a literal in a store and every
    batch reaches the executor from a store, which is where the label ledger,
    the batch lint, and the fault matrix read them. It supplies its
    `await-event` batch, how it says why a fence refused a write, and three
    fragments. Core cannot read what a fragment means, and what holds each
    fact differs. On consistent rows the recording batch's own claim predicate
    implies `liveTask` and `taskOwnsRun`, so no conformance case tells a wrong
    one from a right one, and against rows that are not consistent nothing at
    that site holds them, as nothing did while each store held them inline. A
    poison case for the recording batch is open work (BUILD.md, PR3.10). The
    stored payload's type is held by the libSQL store's child-await error test
    alone.
    This departs from Absurd, which refuses the same-queue await because its
    await polls and holds a worker slot, so a parent and its child can
    deadlock a small pool. Ours suspends and holds nothing. The model isolates
    the rule as one constant and checks the protocol with the await allowed
    and with it refused.
  - Not modeled, and bounded elsewhere: an await cycle, where a parent awaits
    a child that awaits the parent, waits forever in any queue. Nothing
    detects it, and only a cancellation deadline bounds it, as it bounds any
    untimed await. A task that awaits itself is the shortest such cycle.
  - The SDK surface is `ctx.spawn(taskName, params, opts?)` and
    `ctx.awaitTask(child, opts?)`. A spawn is memoized like a step, and it
    carries the idempotency key `$spawn:<length of the parent task id>:<parent
    task id>:<replay key>`, so a
    pass that died after the spawn committed and before its checkpoint did
    finds the same child on the next pass, and so does a zombie. `awaitTask`
    resolves to the child's first outcome and does not throw for a failed or
    cancelled child, so the parent decides what a failure means. A timeout
    throws `TaskTimeoutError`, which is an `EventTimeoutError` that names the
    task awaited and never the engine's event, and an error the store raises
    from a child await names the task the same way. A refused await, and a spawn the
    store refuses as invalid input, are permanent failures (`FatalTaskError`),
    because neither changes on a retry: that covers `RangeError`, and
    `InvalidDurableStringError` for a queue no store can keep. A child's recorded
    outcome that cannot be read, which the store and the decoder refuse with
    `RangeError`, is permanent the same way. A child defaults
    to its parent's queue. A queue the task names is the first queue name task
    code chooses, so the spawn port holds it to the durable string domain, where
    the dialects otherwise disagree on a NUL and on a lone surrogate, and the SDK
    makes that refusal permanent.
  - The model's actions and guards have executable twins in the conformance
    surface `child-tasks`, which every dialect runs: one case over every
    terminal batch, generated from the batch labels, plus the hit, the retry
    that writes no event, the first outcome after a revival, the await port's
    refusal of the reserved name, both directions of the queue rule, the
    unknown task, the unrecorded ending and its fences, a child revived before
    the read that says why, a committed answer when a later read fails, the
    checker seen reporting a missing event,
    the timeout, the cancelled parent, and every simulated interleaving of the
    await with the child's ending. The emit port's refusal of the reserved name,
    the reserved idempotency key, the durable queue, the durable event name, and
    the child spawn's claim are cases of the
    scheduler suite, which needs nothing but those ports. Rows that
    only the engine wrote are also held to `childTaskViolations`: a terminal
    task has its completion event, and a completion event names a task of its
    queue and decodes. It runs in the operation fuzz, which awaits children
    and requires a cross-queue await to be refused, and in the SDK's
    replay-equivalence harness, which generates `spawn` and `awaitTask`, counts
    tasks so that a second child fails the comparison, says which child each
    spawn's key holds, and faults every program
    through its last measured store call. It is
    not part of the invariant library, because that library also judges states
    the poison matrix writes by hand, where no batch could have written the
    event.
- Three executor and batch rules came with child tasks, because every task
  ending now carries a completion event and its wake:
  - A gated statement names its gate. A tree statement that must be gated
    tells the executor which earlier statement of its batch gates it
    (`SqlStatement.skipUnlessWrote`), read from the tied gate the gating rule
    requires. Seeds are unique to an invocation, so when that statement wrote
    no row, nothing carries its stamp and the gated statement cannot match. The
    PostgreSQL and MySQL executors pay a round trip for each statement, so they
    do not send such a statement and answer with no rows. MySQL counts rows
    changed where the port means rows matched, so its executor reads the gate
    from the normalized count: a gate that matched a row and changed nothing
    still sends its gated statement, which a case against a MySQL server holds
    beside the skip. The libSQL executor sends a
    batch whole and ignores the field. On a first delivery the two leave the
    same state. On an exact replay the gate writes nothing, and the skip leaves
    alone what the first delivery committed. A compare-and-set and an open tail
    carry no gate. Neither does a tail that answers with a row whatever it
    matched, such as one that counts: skipped, it would answer with no row on
    one dialect and with 0 on the other. Measured as client queries on
    PostgreSQL: a task ending is 8 round trips (5 before child tasks, 12
    without this rule), and an emit with nobody waiting is 7 (10 before).
  - A generated follow-on over a queue-scoped relation may bind its queue. The
    source rows and the written rows then each compare their queue with that
    bind, and the source is not correlated to the target. Every call site over
    a queue-scoped relation binds it. Left correlated, the source is a
    correlated subquery, and SQLite cannot drive a write from one: it scans the
    written table and probes the source once for each row, so claim, activate,
    and complete each read every task in the database, in any queue. One
    `complete` on libSQL beside 100,000 tasks of its queue took 43.4 ms
    correlated and 3.6 ms bound. PostgreSQL and MySQL join from the source
    either way and were keyed before: PostgreSQL plans all 16 task updates with
    an `Index Cond` on `tasks_pkey`, which a plan test in `store-postgres` holds
    for the shipped statements, and MySQL walked 54, 14, and 27 rows for
    claim, activate, and complete beside 4,000 tasks. A follow-on that is handed
    the key of the one row it writes also names that key on the written side, as
    the cancellation's runs follow-on names its task and the await's park names
    its run. The source already selects that row, so the predicate narrows
    nothing and the fence reaches the same rows through the same stamp. It is
    there for the planner: beside a bound queue and a state, SQLite prefers the
    (queue, state) index to the key and walks the queue. `store-libsql`'s
    generated plan check recovers every statement of every label from the real
    operations and refuses, in any of them, a step that walks a table, so a
    follow-on that scans the table it writes, or that is pinned by a queue and a
    state and nothing more, fails by name. It holds an UPDATE or a DELETE to two
    lines more: among the steps of its own select its plan must have a step over
    the table it writes, and that step may not be a due range, because a write
    carries no LIMIT. It does not hold a write to one spelling of its key: a
    write that reaches its table by another entity's key is bounded by that
    entity's rows, and passes. The item on the plan check below has the rule,
    what it cannot see, and the two pins over writes it replaced, with every
    write they refused that passes now. It excuses nothing: the claim's three
    statements, which the pin of a queue and a state excused by name until
    schema version 9, reach what their token holds through `runs_held`, as the
    item on a claim's reads of `runs` below says.
    `store-mysql`'s plan test measures claim,
    activate, and complete beside 2,000 tasks from inside each batch. The
    wake's task
    follow-on selects its source by queue and state, so correlated it ran once
    for every task row: one `complete` on libSQL cost 1,063 ms at 2,000 pending
    runs in its queue. The three follow-ons after the wake also name what the
    wake set on exactly the rows it woke, `wake_event` and `state = 'pending'`,
    and the partial index `runs_woken` holds only runs that were woken and not
    yet claimed. By queue and state alone the only index is `runs_poll`, and
    every task ending walked every pending run of its queue: 215 ms beside
    100,000 pending runs, against 0.1 to 0.2 ms for each follow-on through the
    index. `query-plans.test.ts` pins both sides of the plan, for `complete`, a
    terminal `fail`, and `cancel-task`. The index is migration 6 and creates
    nothing else. A process of an older build runs against it unchanged. An
    older build that starts afterwards fails in `migrate()` with
    `SchemaMismatchError`, as it does after every migration. PostgreSQL builds
    the index under a lock that blocks writes to `runs` while it builds. MySQL
    has no partial index, so its `runs_woken` is `(queue, wake_event, state)`:
    the state is the last column, and the lookup is one seek to the pending
    runs of one event, whatever else the queue holds and however many runs that
    event woke before. Measured on MySQL 8.4 with the session's handler
    counters read inside the batch: a child's terminal batch beside 800
    pending runs walked 35 rows through the index and 3,243 without it, and
    `store-mysql`'s plan tests hold the first. MySQL also has no `CREATE INDEX
    IF NOT EXISTS`, and its DDL commits on its own, so version 6 chooses its
    statement from the catalog and prepares it, which is safe to repeat after a
    migrator that died between the index and the version.
  - A claim's reads of `runs`. A claim reads `runs` for what ONE token holds.
    Its held guard asks whether the token holds a run already, its two
    follow-ons find the runs the batch just took, and its receipt read returns
    them. By queue and state alone the only index is `runs_poll`, so each of
    those read every running run of the queue, on every tick, the idle ones
    included. Beside 100,000 running runs one claim took 200 ms on libSQL
    against 6 ms beside eight, and 64 ms on PostgreSQL against 7. On MySQL it
    took 33 ms beside 10,000 and 638 ms beside 40,000 under the server's default
    buffer pool, against 4. Schema version 9 is the index `runs_held`, a queue's
    running runs by their token: `(queue, claimed_by)` over the rows whose state
    is running on libSQL and PostgreSQL, and `(queue, claimed_by(255), state)`
    on MySQL, which has no partial index and keeps the token in a LONGTEXT. A
    claim token is held to an identifier's width where it enters, at `claim`
    (§3.4 rule 10), because the index must hold it on every dialect and
    PostgreSQL's btree row may not pass about 2,700 bytes. With no bound, a
    claim under 3,000 characters that do not compress answered as an outage on
    PostgreSQL (SQLSTATE 54000) and took its run on the other two, where before
    the index every dialect took it. 255<!-- count: identifier-characters --> characters are at most 1,020<!-- count: identifier-utf8-bytes --> bytes, so
    the row fits, and MySQL's prefix of 255<!-- count: identifier-characters --> holds the whole token. The engine's
    own tokens are 32 characters. With the index one claim costs 4 to 8 ms on
    every dialect at every size measured, up to 100,000 running runs on libSQL
    and PostgreSQL and 40,000 on MySQL, and no other write was measurably
    slower: on libSQL and PostgreSQL an entry enters the index at claim and
    leaves it when the run leaves `running`, and those transitions already move
    the row in `runs_poll` and `runs_lease`. On MySQL, which has no partial
    index, every run is in the index from its spawn, under no token until it is
    claimed. The review of this change measured spawn there beside 10,000
    running runs, in three interleaved rounds of 300 calls: 2.48, 2.43 and 2.34
    ms before the index and 2.19, 2.20 and 2.30 with it. On PostgreSQL an update
    that is not heap-only writes every index that holds the row, so heartbeat
    and activate write this one too, as they already wrote `runs_lease`. It is
    an index and nothing else: a build that predates it runs against the schema
    unchanged, and a newer build's statements are valid without it. On
    PostgreSQL the build blocks writes to `runs` while it reads the whole table,
    history included, as version 6's does: the review measured 40 ms over
    500,001 ended runs. An operator cannot build it ahead of the migration
    there: with `runs_held` built by hand, `migrate()` fails with
    `SchemaMismatchError` (SQLSTATE 42P07) and the version stays at 8, as it
    does for version 6's index. And a database that an older build left with a
    run still running under a token too long for the index cannot take version 9
    yet: the version fails whole, with SQLSTATE 54000, the database stays at
    version 8, and the same `migrate()` succeeds once that run has ended, or the
    sweep has taken its lease, and no transaction that was open at that moment
    still holds a snapshot in that database or a transaction id of its own
    anywhere on the server. That last part is PostgreSQL's. An index build also
    indexes a row version that is dead but that an open snapshot can still see,
    it judges the index's predicate on that version, and the building session's
    own snapshot reaches back to the oldest transaction id still running on the
    server, in any database. Measured with one transaction held open on purpose:
    a write transaction in another database refused the version, and a read-only
    snapshot in another database did not. A test in `store-postgres` holds both
    halves in a database of its own: the version is refused while a snapshot the
    test opens there is open, and it builds, asked once, after the server's
    oldest running transaction id has passed one taken when the run ended, which
    the test waits for. Three things make the index reachable, and a check holds
    each one.
    First, the two follow-ons name the claim token beside the stamp. The stamp
    is the fence. The token is for the planner and narrows nothing, for one
    reason: a run carries this batch's claim stamp only when this batch's
    compare-and-set wrote it, that one statement (core's `claimCas`) writes the
    token in the same update, and under a token that already holds a run it
    takes nothing. No other statement writes that stamp. If the compare-and-set
    ever wrote the stamp without the token, the receipt read would find nothing,
    and the conformance case `claims due runs oldest-first with claim_gen 1 and
    full task data` fails, as it did when that was tried. Removing the term
    changes no answer, so no behavioural case can hold it, and plan pins do.
    libSQL's allows a claim to reach `runs` by a key or by the due range of its
    candidate legs and by nothing else, in all four statements, planned under
    the binds a real claim sent. PostgreSQL's counts the rows every scan of
    `runs` reads beside 300 running runs that other workers hold, because with
    the term gone the planner can still name `runs_held` and read every running
    run through it. A registered mutation on each weakens the term to a
    tautology that keeps its bind. On MySQL the index of the statement stamp
    already keyed both follow-ons, so the term changes no plan there and a
    mutant without it survives by construction. It is kept so that the three
    stores' text stays alike. MySQL's pin counts the rows each statement walks
    beside 400 running runs, with a run due and with none, and holds the index
    through the held guard and the receipt read.
    Second, libSQL writes the receipt's bounds check on the lease expiry with a
    unary plus (`storedIntegerWithinOffIndex`). With no statistics SQLite rates
    a two-sided range above two equalities, so with the index in place it still
    reached the receipt's rows through `runs_lease`, a range over every
    unexpired lease of the queue: 40 ms at 100,000 running runs. A unary plus
    keeps a term out of index selection. It also takes the column's affinity out
    of the comparison, which changes nothing here. The other two operands are
    the fragment's own integer literals, which have no affinity for the column's
    to convert, and the fragment's first conjunct has already required the
    stored value to be an integer, so an integer is compared with integers under
    either spelling and any other storage class is refused before the comparison
    counts. The conformance case `same-token receipt holds the lease expiry to
    its range, at both ends` holds that truth value on every dialect: a stored
    expiry one below and one above the range is refused, and both ends are
    admitted. One registered mutation drops the plus, and the libSQL pin catches
    it. Another drops the check, and that case catches it.
    Third, the held guard and the receipt read compare the state with a BOUND
    value, inside the claim's write batch, and a partial index is matched to a
    bound state only by a planner that has the value. SQLite plans a statement
    again once a bound value decides a partial index. The PostgreSQL executor
    sends every statement unnamed with its values, and PostgreSQL plans such a
    statement with them. The limit is measured: with the server set to
    `plan_cache_mode = force_generic_plan`, the held guard and the receipt read
    fall back to the plan they had before the index, the follow-ons keep the
    index because their state is a literal, and one claim beside 100,000 running
    runs costs 32.6 ms against 7.4, where it cost 64 before the index. That is
    slower and never wrong. An executor that prepared named statements would
    meet the same limit once PostgreSQL chose a generic plan. The PostgreSQL pin
    plans with real binds, so it cannot see this. It is the pin's first false
    negative. The state could be written as a literal in those two statements,
    and PostgreSQL would then match the index under a generic plan too. It was
    not, because that moves the statements of three dialects for a plan no
    shipped executor produces, and the limit is measured and stated here. The
    pin's second false negative is statistics. Its fixture analyzes the two
    tables it loads, and its plans depend on that: with that line removed the
    pin fails on all four statements, and beside 10,000 running runs that were
    never analyzed the receipt read still ranged over `runs_lease` while the
    other reads used `runs_held`. On a database with no statistics at all, as
    after a bulk load, PostgreSQL reads the backlog as it did before the index.
    That is slower, never wrong, and it lasts until autovacuum analyzes the
    table. The pin's fixture also parks one wait, because beside an empty
    `waits` PostgreSQL may drive the delete of timed-out waits from `waits`, and
    its scans of `runs` then never run. A scan that never ran is not counted as
    judged, and the pin fails a statement none of whose scans of `runs` ran, so
    a statement cannot pass by having read nothing.
  - The plan of every statement libSQL ships. The pins above hold statements
    someone chose, and the two over writes plan no read and no SELECT of an
    INSERT. `store-libsql`'s plan test also sends every batch the store builds,
    from one scripted history of real operations, and the two checked
    inventories hold it to "every": each statement of
    `conformance/corpus/libsql.json`, in every variant, must be one the history
    sent, by its exact text, and each label of `scripts/text-statements.json` is
    sent or named with why it is not the store's. A statement is planned under
    the binds it was sent with, because SQLite plans from bound values: one
    statement the history sends plans through a partial index that it cannot use
    while `state = 'running'` is unknown. The history sends most statements many
    times. Each is kept with the binds of one send, and the test plans every
    send and holds that all sends of one text plan alike, so that one stands for
    all. The plan is read as the tree `EXPLAIN QUERY PLAN` returns. Under one
    select the SCAN and SEARCH lines are nested loops, outermost first. A step
    runs once for each row of the loops listed before it, of the loops listed
    before a CORRELATED subquery it sits under, and of the loops of an
    uncorrelated LIST subquery of its select, because an IN seeks once for each
    row of its list, which is the shape of every generated follow-on. An
    uncorrelated SCALAR subquery starts a nest of its own, and a MULTI-INDEX OR
    is one loop, as wide as its widest leg. The step that reads a CO-ROUTINE or
    MATERIALIZE body is as bounded as the loops that made its rows, and it is
    judged against what drives it as a read of a table is. A body is known by
    its name to the select that holds its line and to no other, so a table
    elsewhere in the plan that carries the same name is judged as the table it
    is. A plan carries no row counts, so a step's bound is what its constrained
    columns mean, whatever table or alias it names, from two declared lists of
    column names and no list of index spellings. A step is keyed when it has an
    equality on a column that names one entity (`task_id`, `run_id`,
    `event_name`, `wake_event`, `idempotency_key`, `driver_id`, `claimed_by`,
    `key`). `claimed_by` is a claim token, which names one claim: one token
    holds at most one claim's limit of runs, because `claim` takes nothing under
    a token that already holds a run, so a seek of `runs_held` by it is as
    bounded as the claim was. `key` is the primary key of `meta`, whose rows are
    the clock and the schema's versions. It is a due range when it has a range
    on a column an index hands work out in the order of (`available_at_ms`,
    `claim_expires_at_ms`, `cancel_at_ms`, `enqueue_at_ms`, which an
    operator's read of a queue's oldest live tasks reads in order and no
    statement of the engine ranges over: the maintainer approved that fourth
    column on 2026-10-04, section 3.11; and `fence_at_ms`, which retention's
    read of a queue's ended tasks reads in order and no statement of the engine
    ranges over: the maintainer approved that fifth column on 2026-10-06,
    section 3.12). It is a walk otherwise: a SCAN of a
    table, with an index or without one, a SEARCH through an automatic index,
    and a SEARCH whose constraint list holds neither. The rows of a VALUES are
    no table's, and a SCAN of them is no walk. The rule is three lines. Over
    every step of every statement that reads a table: a walk is refused where it
    stands, in a statement of any kind, whether or not anything drives it or it
    drives anything, and the failure names the statement and the table. A walk
    that stands alone joins no nest, and it costs what its table holds all the
    same. Over every nest of every statement: a step that runs once for each row
    of another must be keyed, and every step it runs once for each row of must
    be keyed or a due range. An UPDATE or a DELETE is held to two lines more,
    over the table it writes, which the statement's first words name, after an
    UPDATE's conflict clause and under a schema's name or not. Its plan must
    have a step over that table among the steps of its own select, an OR's legs
    among them: a DELETE with no WHERE takes SQLite's truncate path and plans as
    no rows at all, so no line above has a step to judge. And that step may not
    be a due range, because a write carries no LIMIT, so a range over what is
    due takes all of it at once. A due range in a subquery of the write is not a
    step of its own select, and this line does not hold it. Both lines go by the
    statement's kind, because an INSERT of one row of values also plans as no
    rows. The statement's first word says its kind, and the reader refuses what
    it cannot tell: a statement whose first word is none of select, insert,
    replace, update, delete and with, as the first word of a comment, a VALUES
    and a PRAGMA is none of them, a statement that begins with WITH and holds
    the word update or delete anywhere in its text, and an UPDATE or a DELETE
    whose table it cannot name. So the two lines cannot hold nothing: with the
    reader's pattern bent so that it reads no write, the generated check fails
    and names every one of the 82 shipped writes, which was tried.
    No table is excused from the first line, so the
    reader keeps no list of tables: every table of the schema is held, and
    `meta` with them, which a statement reads for the clock, by its key.
    A step that reads no table is not a walk of one: `json_each` reads a value
    of the row that drives it, and a step that reads the rows of a body is as
    bounded as the steps that made them, each of which is judged where it
    stands. A plan names a step by the alias its statement gave the table, so
    the failure takes the table's name from the statement's own text, what a
    FROM, a JOIN, an UPDATE or the comma of a join calls by the step's name,
    under a schema's name or not. That name is a best effort, read with no
    scope: an alias inside a subquery that is another table's own name words
    that table's step with the subquery's table. It words the failure and
    decides nothing, so a wrong name passes no walk.
    A due range may drive because the literal sentence, that no step
    reads a table once for each row of another, would refuse the claim's two
    candidate legs and both sweep scans, which read `tasks` by key once for each
    due run, under a LIMIT, by design. A plan line the reader cannot read is a
    fault, so a plan it does not understand is not a plan it has passed. So is a
    line that stands under no line of the plan, a line under a sort, and a body
    or an index leg with no step under it, whose rows nothing that was read
    bounds. A statement may be excused by name, for the one fault it names, so
    any other fault in it still fails, and none is excused today. Until schema
    version 9 two statements of `claim` broke the rule, the task update and the
    delete of expired waits, whose IN list walked the running runs of the queue,
    and they were excused here and by the pin of a queue and a state, one of two
    pins over writes that stood beside this check. They reach those runs by the
    claim token now, as the item on a
    claim's reads of `runs` above says. Those two pins planned every UPDATE and
    DELETE a store ships: the step over the written table had to be a seek by a
    key from a list kept beside them, and no step could be pinned by a queue and
    a state and nothing more. The first line of the rule refuses both walks in
    every statement, so the pins are deleted. The pins also refused writes that
    are no walk, because the first held the step over the written table to a key
    from its list and the second held any step pinned by a queue and a state.
    Two such writes are the two lines over a write above, held now as properties
    of the plan and with no list: a DELETE with no WHERE, and a write that
    reaches its table by a due range among the steps of its own select. A write
    that reaches its table by another entity's key is accepted, and passes: as
    `delete from waits where queue = ? and event_name = ?` and `delete from
    checkpoints where task_id = ?` do, it is bounded by that entity's rows, the
    waiters of one event or the checkpoints of one task, as a keyed read is, and
    what that leaves unseen is the first item of the list below. The first pin
    refused it because it held each table to a list of its own keys,
    `checkpoints` had none, and that list was a second representation of the
    statements it held. Four more writes the pins refused pass now, and none is
    accepted: each is a false negative of the list below, run beside its read. A
    write that tests an entity column for NULL reads as keyed, and three writes
    whose FROM item shares the written table's name or alias are never judged,
    one of them a walk by a queue and a state that the second pin refused.
    A plan prints a range the same way whichever way it points, and it
    never prints a LIMIT, so the test also names every statement in which a due
    range drives another step, with the lines that drive and with what bounds
    them: the statement's own LIMIT, which its text must then hold, or where the
    open question is recorded. A range that drives in a statement nobody named
    fails, and so does another driving line in a statement that is named, and so
    does a name that nothing needs. Three are named: the claim's candidate legs
    and the two sweep scans. The claim's read of the runs it took was the fourth
    until schema version 9, a range over every lease of its queue that had not
    expired. Beside 100,000 running runs of its queue each of the claim's four
    statements then took about 40 ms on libSQL, against 0.1 to 2 ms beside 8,
    while a keyed `activate` stayed near 5 ms. What the rule cannot see is
    below, each written as a statement and run against a real plan, where it
    passes with its defect present:
    - Both steps are keyed, and one entity's rows are many. `update runs set
      claim_gen = (select count(*) from checkpoints c where c.task_id =
      runs.task_id) where task_id = ?` reads every checkpoint of a task once for
      each run of the task.
    - A due range under no LIMIT. `select r.run_id, t.task_name from runs r join
      tasks t on t.task_id = r.task_id where r.queue = ? and r.state = 'pending'
      and r.available_at_ms <= ?` reads `tasks` once for every due run of the
      queue, and its plan is the plan of a claim's candidate leg.
    - A due range that stands alone, which drives nothing and which nothing
      drives. `select run_id from runs where queue = ? and state = 'pending' and
      available_at_ms > ?` reads every run that is NOT due, and under no LIMIT a
      range that points the right way reads everything due at once. It is
      one step and a due range, so it is no walk. The reader reports every due
      range, and the test holds each shipped statement that reads one alone to a
      second list of names, with what bounds it: its own LIMIT, or that the
      range is read for its first row by a minimum. A statement nobody ships is
      held by neither list. Among the steps of an UPDATE's or a
      DELETE's own select, over the table it writes, such a range is refused,
      and anywhere else it passes: `update runs set attempt = (select count(*)
      from runs where queue = ? and state = 'running' and claim_expires_at_ms <
      ?) where run_id = ?` counts every expired lease of its queue in its SET,
      and `insert into events (queue, event_name, payload, emitted_at_ms) select
      queue, run_id, null, 0 from runs where queue = ? and state = 'running' and
      claim_expires_at_ms < ?` copies them. Until this rule had its first line,
      a walk that stood alone passed the same way, in a read and in the SELECT
      of an INSERT.
    - A statement inside a trigger is never planned. The driver's heartbeat
      inserts into a view, and its plan is `SCAN CONSTANT ROW`. The `DELETE FROM
      drivers WHERE expires_at_ms < ...` inside the view's trigger, taken from
      the trigger's own text and planned by hand, is `SCAN drivers`, a walk the
      first line refuses, of a table of one row for each live driver.
    - A range that points away from what is due prints as one that points at it.
      `select r.run_id, t.task_name from runs r join tasks t on t.task_id =
      r.task_id where r.queue = ? and r.state = 'running' and
      r.claim_expires_at_ms > ?` reads every lease that has NOT expired, and its
      plan is the plan of the sweep's read of the leases that have. The claim's
      read of the runs it took was that statement in what shipped until schema
      version 9, and only under its real binds: with the state unknown SQLite
      walked the queue by state, which the rule refuses.
    - A statement sent with binds the history never sends. `select run_id from
      runs where queue = ? and state = ? and claim_expires_at_ms > ?` is a due
      range when it is sent with `running` and walks the queue by state when it
      is sent with `pending`, because SQLite plans from bound values. Every send
      of the history is planned, and a send the history never makes is not.
    - A database with statistics. A statement is planned on a fresh database,
      which has no `sqlite_stat1`. `select run_id from runs where task_id = ?
      and queue = ?` is keyed there, and on the same schema it walks its queue
      through `runs_poll (queue=?)` once two rows of `sqlite_stat1` rate
      `runs_task_attempt` as matching every run and `runs_poll` as selective.
    - A test for NULL prints as an equality. `select run_id from runs where
      queue = ? and state = 'running' and claimed_by is null` plans as a seek of
      `runs_held (queue=? AND claimed_by=?)` and reads as keyed, and it reads
      every running run of its queue that no claim holds. The partial indexes
      on `wake_event` and `idempotency_key` leave NULL out, so the same test of
      either cannot print that way. In a write it reads as keyed too: `update
      runs set state = 'failed' where queue = ? and state = 'running' and
      claimed_by is null` fails every such run.
    - A table aliased to the name of a body of the same select. `with d as
      materialized (select task_id from runs where run_id = ?) select 1 from d,
      tasks as d` scans `tasks`, the plan names that step `d`, and the reader
      reads it as a read of the body's rows, so it is never judged. Under any
      other alias it is refused twice. In a write, a FROM item that shares the
      written table's name or alias makes the step over the table read as that
      item's rows, and that step also stands as the step over the table, so
      neither line over a write judges it: `update tasks as d set max_attempts =
      7 from (values (1)) as d` writes every task, `update runs set state =
      'failed' from (select task_id from tasks where task_id = ? limit 1) as
      runs` scans `runs`, and in `update tasks set state = 'failed' from (select
      task_id from runs where run_id = ? limit 1) as d, runs as d where
      tasks.task_id = ? and d.queue = ? and d.state = ?` the step `SEARCH d
      USING COVERING INDEX runs_poll (queue=? AND state=?)` is never judged.
      Under other names each is refused twice.
    - A table aliased to what a plan prints for the rows of a VALUES. `delete
      from waits as "2 CONSTANT ROWS" where status = ?` plans as `SCAN 2
      CONSTANT ROWS`, which reads as rows that read no table and, in a write,
      stands as the step over the table the write writes, so the scan of `waits`
      is never judged. A read under that alias passes the same way. It is
      contrived.
    The list of names is what holds the second and the fifth, and nothing holds
    the rest. That a LIMIT
    stands in the statement's text is checked. That it bounds the range that
    drives is a person's reading, which no plan can check, and another nest
    under a driving line of the same text is not seen. One false positive is by
    construction: a plan does not show which filter runs before a nested step,
    so a walk that filters to a few rows before it probes is refused like one
    that probes for every row, which was the claim's case until it reached its
    runs by the claim token. Beyond it the reader refuses sound statements of
    six kinds, which is strictness, stated: a walk that reads few rows, because
    a plan carries no row counts, as the drivers of one queue found by the queue
    alone are a handful and a MIN over an index prefix is one row; an IN list
    that filters and does
    not seek, because a plan does not say which a list does; a materialized body
    read under an alias, because the step names the alias and not the body;
    `json_each` as a driver, because nothing bounds its rows; a due range
    under a keyed driver, because a step that runs once for each row of another
    must be keyed; and a statement whose first word is none of the kinds the
    reader knows, as a comment, a VALUES and a PRAGMA are, and a WITH whose text
    holds the word update or delete anywhere, as a WITH SELECT of that word and
    a WITH INSERT with an upsert do, because the reader cannot tell what it
    writes. The same
    generated check is not built for
    PostgreSQL or
    MySQL, whose plan tests hold chosen statements, and BUILD.md records that as
    an option under PR3.14c.
  - The plan reader against a measured backlog. The reader above judges plan
    text, and its findings were shapes and spellings it read wrongly, so
    `plan-reader-surface.test.ts` holds it to a measurement that reads no plan
    text. A backlog is every row of every table copied again with fresh
    identifying columns and every other column kept, so a statement that finds
    rows by anything but an identity finds each copy and one that finds them by
    an identity does not. Each statement runs in a rolled-back transaction, in
    the database as its own batch found it, beside four copies and beside
    sixteen, and it did more work if its virtual machine steps grew, or for a
    write the rows it wrote, because a DELETE with no WHERE is one step
    whatever the table holds. The surface is the statements the store ships
    and three variations of each: the database without one index it may use,
    each write without its WHERE, and each statement in the spellings a write
    can take. Four properties hold. A statement that grew is not passed unless it reads a
    due range, which the reader reports. In the shipped database the
    reader refuses exactly the statements that grew and none other. A spelling
    is judged as the statement is, and a comment first is refused and never
    turns a refusal into a pass. And the surface reaches every kind of plan line
    the reader tells apart but an INTERSECT or EXCEPT, a MATERIALIZE body and a
    seek through an automatic index, which the test names, so a kind that
    starts to be reached shows itself. What it does not hold: a refusal of a
    statement that did no more work in a variation, because a probe a statement
    never reaches in the state it ran in costs nothing, so a reader that
    refuses too much is caught only in the shipped database. The measurement
    shares one fact with the reader, which columns name one entity, declared
    once in each, and shares no reading of a plan. The two lists are held to each
    other. `claimed_by` is on both because one claim token holds at most its
    limit of runs, and the backlog gives every copy a token of its own, so a
    seek by a token can never grow in it: that rule is assumed by both sides and
    not measured. A leg of a multi-index OR read against its drivers and an
    automatic index read as a walk are held by hand cases, because no shipped
    plan has either. The driver heartbeat's trigger walks `drivers`, which the
    measurement sees and no plan of the insert shows.
  - PostgreSQL lock order. Every worker write, every sweep, and the wake lock a
    run's row and then its task's. A cancellation updates the task first, which
    deadlocked against a child ending that woke the cancelled parent, and
    against any worker write that ends nothing. The PostgreSQL cancel
    compare-and-set now locks the task's runs inside the statement that updates
    the task, through a predicate that is always true and reads the task's live
    runs (`runsLockedBeforeTask`). And a write batch PostgreSQL aborts as a
    deadlock victim (SQLSTATE 40P01) committed nothing, so the executor runs it
    again at once, up to three times in all,
    before it reports an outage: reported at once, a finished run was left for
    the sweep to charge an infrastructure retry. MySQL has no twin of the
    predicate: InnoDB locks a row before it evaluates the predicates on it, so
    a predicate cannot order anything. Its executor runs a write batch again
    when InnoDB rolls it back as a deadlock victim (error 1213), up to three
    times in all and under the named lock it already holds, and a read batch
    never.
  - The executors' deadlock count. A victim that is run again is invisible to
    its caller and to every test of that caller, so a wrong lock order can
    pass. Each of the two executors counts the victims it meets, the ones it
    runs again and the ones it reports, and one function in each says what a
    victim is, for the count and for the decision to run the batch again. A
    conformance fixture reads the count (`deadlocks()`). The server's own
    count cannot serve: `pg_stat_database.deadlocks` and InnoDB's counter are
    shared by every test worker connected to the server. libSQL has one writer
    at a time and never picks a victim, so its fixture answers zero. The suite
    holds the count at zero where a hold can fail, which is where real callers
    overlap on connections that are already open: the self-concurrency surface
    (§3.4), four cases of the shared suite (an await beside its emit, the beats
    of distinct drivers, one claim token sent sixteen times, and a child's
    await beside every terminal batch), and the PostgreSQL lock-order test. It
    is held on PostgreSQL and on MySQL alike, because both executors run a
    victim again. It is not held where it could not fail. The seeded scenarios
    run through the simulator, one batch at a time. The native claim case and
    the eight-migrator case open their connections inside their race, and on
    MySQL every migration write takes one named lock. The fuzz walk is one
    caller on libSQL. Measured before any hold: no fixture of the whole
    conformance suite met a victim on PostgreSQL or on MySQL, in one run of
    4311 fixtures on each, and none did in 20 runs of six real-concurrency
    cases on each. No contest is excused on any dialect. The claim by distinct
    claimers runs twice, beside an empty `waits` and beside 50 waiters parked
    through the port, because MySQL plans the claim's delete of expired waits by
    what `waits` holds (§3.4, MySQL).
- Cancellation discovery: a refused worker write names why (the refused-write
  contract, §3.4), and a `RunCancelledError` ends the pass with a `cancelled`
  outcome, consuming nothing. A refused heartbeat names the cancellation the
  same way. The pump beats every half lease, and once a beat is refused the
  handler's next context call throws, even a replayed step that writes nothing:
  `RunCancelledError` when the beat reported the cancellation, `LeaseLostError`
  otherwise. So a cancelled handler ends as cancelled whether its next engine
  call is a context call after that beat, or a complete or fail that is
  refused. A suspension refused because
  the task's cancellation deadline is due, before the sweep has cancelled the
  task, raises `LeaseLostError`, because the run is not cancelled yet.

Sizing: claim batch K per tick and per-worker concurrency are tunables; Vercel
Fluid compute multiplexes concurrent invocations in one instance and bills Active
CPU only while running, so I/O-bound workers are cheap. Nothing idles: a worker
either progresses a run or exits.

### 3.3 Enqueue and event paths (the "when to launch" contract)

Every code path that makes work runnable **commits first, then pings**:

- `spawn(task)` → INSERT (idempotency_key upsert) → `waitUntil(ping)`.
- `emitEvent(name, payload)` → one atomic scheduler-plane batch: first-write-wins
  payload and emitted instant; a fresh invocation may establish a new delivery
  fence at that original instant, while exact replay preserves it. Sleeping
  waiters flip to pending/`available_at=emitted_at`. Under `inline` placement
  the waiters' checkpoints are written in the same batch (Absurd verbatim —
  durable-at-emit); under `dedicated` placement the payload is parked on the
  run row and wait rows flip to `delivered` for materialize-on-resume (§3.8.3)
  → ping. The parked run carries `wake_step` — the replay key of the await that
  registered the wait — alongside `wake_event`/`event_payload`, so a delivered
  wake binds to the exact await that requested it. The SDK stores a carried
  wake's answer under `wake_step` (unique per await), never by the event name
  (shared across a task's awaits of the same event), so one await can never
  answer with another's wake, and it stores it before the task function runs
  (§3.2). `wake_step` travels with the wake through every transition:
  `complete`, `reschedule` and `suspendRun` consume the three columns as a
  unit, `deferLaunch` and the sweep's reopen of a lost launch preserve them,
  and a failure, claim-timeout or revival successor carries them forward (the
  event-wake disposition of §3.4).
- Hook/webhook arrivals (HTTP routes) → same.
- Worker suspending or finishing with any future work created (its own sleep, a
  scheduled retry, remaining backlog) → ping, unconditionally (§3.2).

A ping is a fire-and-forget POST — to the resident driver's `/wake` endpoint
(which cuts its current sleep short, at most once per wake floor: a wake sooner
than `wakeFloorMs` after the last tick started waits out the rest of that
interval, so a flood of pings looks once; the floor defaults to the busy
ceiling). That wait never exceeds the floor and never passes the look the
interrupted park planned, so coalescing delays neither a due wake nor the
registry beat. The floor, the planned look, and the registry beat cadence are
measured in elapsed time (`Clock.elapsedMs`), so a host clock step cannot stretch
any of them. In serverless mode
the ping goes to `/api/tick` instead.
Its loss is tolerable because the poll ceiling / cron sweep exists; with a
resident driver at a sub-second poll ceiling, pings are optional entirely. Writers
outside our code (arbitrary clients inserting rows directly into Turso) are
covered by the poll/sweep alone — by design, since Turso offers no reliable
on-write notification (§1.3).

### 3.4 The backend abstraction (SQLite/Turso, MySQL, Postgres)

The core engine is dialect-independent TypeScript emitting per-dialect SQL through
a small interface — the shape River uses (per-dialect SQL files, logic client-side):

The normative interface surface is §3.9's five ports (SchedulerStore, Launcher,
EndingFeed, RunStateStore, WakeSignals) — this section defines the SQL contract
rules and the dialect mapping every SchedulerStore/RunStateStore implementation
must obey. (An earlier draft carried a second interface listing here; it drifted
and is deliberately deleted — one normative surface.)

Contract rules every dialect must obey (these came out of adversarial review and
are load-bearing):

1. **Fenced batches, keyed on the post-state.** Batches are atomic but
   unconditional (no control flow, no early return) — and statements see the
   effects of earlier statements in the same batch, so a later statement must
   NOT re-check the pre-condition the first statement just consumed. The
   pattern: the FIRST statement is the guarded CAS transition
   (`… WHERE run_id=:r AND state='running' AND claimed_by=:token`), and every
   later mutation keys on the post-transition state plus the winning
   statement's per-invocation provenance stamp
   (`… WHERE run_id=:r AND state='failed' AND fence_stamp=:seed:cas`). A
   stale actor's whole batch then matches zero rows on statement one and zero
   rows on every follow-on. Where a partial effect would still be corrupt, add
   an abort-sentinel statement that deliberately errors (CHECK violation) when
   the guard fails, rolling the batch back.
   Successor replay identity is the immutable triple `(run_id, task_id,
   attempt)`. An existing row may suppress a successor insert or its terminal
   alternative only when all three fields equal the intended successor;
   collision with the parent, a historical attempt of the same task, or a
   foreign task must abort the whole transition. The schema's unique
   `(task_id, attempt)` key makes two attempts of one task unable to claim the
   same ordinal.
   Run ownership is total: every run names an existing task in the same queue.
   Spawn therefore admits its task insert only when no pre-existing run already
   names the newly minted task id. Losing that ownership guard aborts with no
   task or run written; it may never create a task after an orphan run and then
   report a different, never-inserted run as the receipt. Its receipt has two
   closed queue-scoped legs: the task-id leg may return only the inserted task,
   and otherwise the idempotency leg may return only the same-queue winner. A
   foreign task-id collision with no same-queue winner is an unexplained loss
   and aborts rather than becoming a receipt.
   **Statements as trees.** A batch statement may be a Kysely operation tree.
   Core defines such a statement once for every dialect with `defineStatement`,
   which refuses an undefined bind, and a store supplies only its compiler and
   the SQL fragments it owns. Kysely compiles and never connects. The stamp,
   the clock, and a fence are value nodes holding engine sentinel objects, so
   `FencedBatch` decides by node identity and position inside a closed
   statement grammar: a node kind or clause the grammar does not list is
   refused, which excludes common table expressions, RETURNING,
   `UPDATE … FROM`, writes below the root, and schema-qualified tables. It
   lists one set operation, UNION ALL, and only for a batch of reads. It
   lists the functions a statement may call as well, `coalesce` and the
   aggregates `avg`, `count`, `max`, `min`, and `sum`, so a call of anything
   else is refused by name. The
   grammar binds what is built from nodes. A store fragment is opaque text,
   reviewed through the generated corpus.
   - A follow-on or tail needs a top-level WHERE conjunct that is itself
     `fence_stamp = <fence>`, or that requires a row from a subquery gated the
     same way, and the fence must stamp the table whose `fence_stamp` it is
     compared with. A subquery whose only source is one derived table is gated
     by whatever gates that table, because it reads a subset of its rows. A
     join or a second source gates nothing. A row required from a subquery, or
     read through a derived table, proves that SELECT's WHERE only if the
     SELECT can return no row. An ungrouped aggregate returns one row whether
     or not the fence matched, the builder spells an aggregate more than one
     way, and a fragment hides one. So such a SELECT gates only when it is
     grouped, or when it has no HAVING and every selection is built from nodes
     with no function and no fragment. The rule is not asked of a statement's
     own root: a tail may count the rows its own WHERE gates, and a losing
     batch then counts none.
     A gated subquery counts only when it reads one source, with no join, and
     is tied through that source to the row of the query that requires it: IN
     with a column on its left and one plain column of the source selected,
     directly or through one derived table that selects such a column, or
     EXISTS with a top-level equality between a column of the source and a
     column of an outer source. A bound value or an expression in the IN
     list, a second FROM source, and a join are each refused, because the key
     or the match would then be the caller's or another table's and not the
     fenced row's. A subquery that is gated and not tied proves only that the
     batch won, and is refused with its own message. The tie is on any column
     and need not be a key, because an event wakes every run in its queue
     through such a tie. So a tie on a column that is not a key still passes,
     and what then bounds the rows is the rest of the WHERE, which may be store
     text. `fenced-batch-tree.test.ts` runs that exhibit beside its control.
   - The generated follow-ons, `derived()` and `seal()`, are trees built from
     the closed relation contract, so they take every rule above like any tree
     statement. Their selections are correlated by construction: the written
     key is IN the fenced source's paired key, with queue equality where the
     relation is queue-scoped, so a generated follow-on cannot write a row the
     fenced rows do not own. The caller's `where`, `narrow`, and text values
     enter as fragments, and arguments need their text: `whereArgs` with no
     `where`, `narrowArgs` with no `narrow`, and empty text for either are
     refused, so a computed correlation that comes out empty fails and never
     widens the write to every row under the fence. A value that reads the
     column it is assigned to must be built from nodes, because the counting
     rule cannot read a fragment. In a fragment it refuses any mention of that
     column that is unqualified or qualified by the table being written,
     whatever wraps it, and arithmetic on that column under any other
     qualifier, such as `x = t.x + 1`. A copy of
     another row's column stays allowed. A fragment may hold a fence token,
     which becomes a fence node: it is bound and must name a fence of the
     batch, and it gates nothing. Nothing may be left over beside a token. The
     stamp never rides in a fragment. A hand-written follow-on is a tree too,
     and the tie rule above is what holds its subquery gate to the rows it
     writes.
   - An update of a provenance-carrying table assigns the stamp and the
     instant once each, and a compare-and-set takes its instant from the clock
     token. The rule reads the table the tree writes, not a declaration.
   - A compare-and-set may be an INSERT, with or without ON CONFLICT. A tail
     may not. A follow-on may be an INSERT … SELECT, under the rule in the next
     item. A compare-and-set's insert into a provenance-carrying table
     supplies `fence_stamp` as the stamp and `fence_at_ms` as the clock token,
     once each, read by column position from its VALUES row or its SELECT
     list. An upsert's conflict arm must leave the row carrying this
     statement's stamp, or a later statement could fence on a stamp the batch
     never wrote there. For a table whose first instant is a preserved fact,
     today `events.emitted_at_ms`, the arm assigns the stamp and copies that
     column into `fence_at_ms`. For any other table it assigns the stamp and
     the clock token. DO NOTHING is allowed, because it writes no row and the
     compare-and-set then loses. A fact with a preserved first instant also
     takes that instant from the clock token when it is inserted, and its
     conflict arm assigns the two provenance columns and nothing else, so a
     re-emit cannot overwrite the instant or the payload beside it. The
     grammar fixes an insert's shape, because these checks read by position:
     exactly one row of values, or a SELECT with one plain selection for each
     column and no star. A conflict clause names its columns, or it would
     swallow a violation of any unique index. An INSERT … SELECT with a
     conflict clause has a WHERE, which SQLite needs to parse it. The
     await-event registration and the event emit are such statements, shared
     by every dialect. The emit compares stamps with IS DISTINCT FROM, which
     SQLite and PostgreSQL both take, and a dialect passes what it requires of
     an existing event. A shared statement is a tree, and each dialect's
     compiler spells it, so a dialect without those spellings compiles the same
     conflict clause and comparison into its own. A core test shows the
     spelling for MySQL, and `store-mysql` proves the behaviour against a real
     server through the conformance suite. The registration builds the claim it depends on from
     nodes: this run, this queue and task, this claim token, still running. A
     store passes only its join of the run to its task and what it requires of
     the task.
   - A follow-on that inserts selects what it inserts, because only a SELECT
     can be gated, so a row of VALUES is refused. Its gate is a top-level fence
     equality of that SELECT, or a tied subquery. Into a provenance-carrying
     table it supplies `fence_stamp` as the stamp, and `fence_at_ms` as a
     reference to the `fence_at_ms` of a source whose `fence_stamp` a top-level
     conjunct compares with a fence, both read by column position. The clock, a
     bind, another column, and the instant of a joined row the fence does not
     gate are all refused, and so is an unqualified instant among two sources.
     A preserved first instant, today `events.emitted_at_ms`, is held the same
     way: a compare-and-set takes it from the clock token, and a follow-on,
     which reads no clock, takes it from the fenced row's `fence_at_ms` and
     from nothing else, so it cannot be bound or left to a default.
     It carries no conflict clause there, so a collision with a foreign row
     fails loudly. Its SELECT reads the fenced row alone: one FROM item, the
     source whose `fence_stamp` it compares, with any join explicit and
     carrying its ON. A second FROM item would insert a row for every row of
     it, and a FROM item that is not the fenced source would do the same with
     the fenced row merely joined. The `'one'` row bound does not protect
     against this. A bound is audited after the batch returns, so it turns a
     wrong write into a thrown error, and on PostgreSQL the rows have
     committed by then. It is a detector of a broken statement and never the
     thing that keeps a statement narrow. Its SELECT list holds no aggregate and no function call, and
     the SELECT has no HAVING, because each can return a row the fence did not
     match. That is asked of the statement's own SELECT and does not lean on
     what the gating rule decides about aggregates. A SQL fragment in that
     list is refused whatever it holds, because text can spell a call in more
     ways than a reader of text closes: a reader of names before a parenthesis
     passed the schema-qualified `pg_catalog.max(...)`. A value that needs a
     function is computed by the caller and bound. No shipped follow-on insert
     passes a value fragment: the failure
     successors' deadline, the failed run's instant plus a delay the store
     binds, is built from nodes in the shared statement. A value taken from a
     joined row that only store text ties to the fenced one is still outside
     what the rule can read, and that exhibit runs in
     `fenced-batch-tree.test.ts`. A table without provenance
     columns, today `checkpoints`, takes the gate and may carry a conflict arm,
     which the counting rule reads like a SET list. In that arm `excluded` is
     the incoming row and never the row being written, so arithmetic on
     `excluded.column` counts nothing twice and is allowed, in nodes and in a
     fragment, while the written row's own column stays refused.
   - Every insert of a run is built from one record, `insertedRun`: spawn's
     first run, the claim-timeout and user-retry successors, and a revival. The
     new run takes its queue, its task, and both its instants from the fenced
     row, and its carried columns from `SUCCESSOR_CARRIED_RUN_COLUMNS`. The two
     successor deadlines and the successor ownership guard stay store text,
     because registered mutations own them. The retry state is decided from
     the delay before the statement is built, pending with no delay and
     sleeping otherwise, and bound as a value, so the statement holds no cast
     and no dialect's spelling of one. Both checkpoint placements
     write through one statement, `checkpointWrite`, whose last-writer-wins arm
     is nodes, so the inline write and the suspension marker cannot drift.
   - Suspend and reschedule are one shared statement and differ only in the
     admission fragment each store passes. Every compare-and-set that parks a
     claimed run, the launch deferral included, takes its assignments from one
     core helper, so the state, the wake instant, the cleared claim, and the
     stamp cannot drift between them. The await-event registration parks its
     run through a generated follow-on. It takes the cleared claim columns from
     the same list, held to it by a type.
   - A failing run, the cancel transition that `cancel-task` and the deadline
     sweep share, a task's revival, and a checkpoint's lease extension are
     shared statements too. Core holds what they assign and the identity they
     act on: the claimed run, or the task in its queue and, for a
     cancellation, in a live state. A store passes what it requires of the
     owning task or of the task's runs and counters, the retry deadline's
     headroom guard when a retry follows, the due deadline when the sweep
     cancels, the charge a revival records, and the lease deadline with its
     guard. The failed state and the well-formed failure a revival requires
     are part of the store's predicate, because registered mutations own that
     text.
   - Spawn's task insert and the lease sweeps' compare-and-sets are shared
     statements too. The insert is an INSERT … SELECT whose columns and values
     come from one record. Its conflict clause names the idempotency columns
     and narrows them with the partial index's predicate, built from nodes, so
     a taken key loses there. The grammar admits that index predicate on a
     named conflict target and no other kind of target. A taken task id loses
     through the store's identity predicate. The enqueue and cancellation
     deadlines and their guards are the store's. Every lease sweep acts on the
     claim its scan read: this run, this queue, still running, under that
     generation, as nodes. The lost-launch sweep's reopen raises the relaunch
     count in nodes, which a compare-and-set may do because its guard consumes
     the state it matched, and its cap fails a run at the relaunch cap. The
     claim-timeout sweep's fail is its own statement and not a variant of
     `fail`, because no worker presents a token and it keeps the expired
     deadline on the failed run. A store passes the generation order with the
     expired claim, what it requires of the owner, and the relaunch backoff
     with its guard, where PostgreSQL says LEAST.
     The generation is what makes anything else the scan read safe to act on.
     The claim-timeout write takes everything it needs from the stored row
     (still running, activated at its own generation, lease expired, owner
     admissible), so without the comparison it admits only a sweep the stored
     row justifies, and before the column no test failed when it was removed.
     The lost-launch write reports the relaunch count its scan read, which
     only the generation ties to the row, and the claim-timeout batch once
     took its successor's attempt from the scan. Both keep the comparison,
     and the stale-token column holds both to it: a sweep whose scan read
     another generation acts on nothing.
   - The emit's wake is a shared UPDATE, `wakeRunsUpdate`. It reads the event
     the batch recorded through one node-built subquery in four places: the
     gate, the wake instant, the stored payload, and the provenance instant.
     The gate is nodes because a fence token in a fragment gates nothing, and
     it is tied to each run by its queue. The waiter subquery stays store text
     and uncorrelated, so the waits index drives the statement, and the match
     on the parked event, the wait witness, and the live-task probe stay store
     text beside it.
   - Every tail and open tail is a shared SELECT. `tailTree` takes a gated
     read. `openTailTree` takes a read of rows the batch did not write, keeps
     the declared reason `openTail` requires, and skips the gate and nothing
     else: a fence it does compare must still be on the table that fence's
     compare-and-set stamps, as for a gated tail. Both reads of a claimed run select one list,
     `CLAIMED_RUN_SELECTION`, whose names every store's decoder reads. The
     claim receipt's identity is nodes and its admission is one store fragment.
     Spawn's receipt is one read of `tasks` whose store predicate joins its two
     disjoint legs with OR, ordered by a CASE on the task id, because the
     grammar of a transition has no UNION. How a dialect names a stored
     payload's type is a store fragment.
   - A store's reads outside a transition are batches of reads. `readTree`
     takes a shared SELECT into a batch that holds nothing else: it has no
     compare-and-set, stamps nothing, and runs in read mode whatever its
     caller asks. A batch holds reads or a transition and never both, because
     a read beside a write must be a tail that a fence gates. Every other tree
     rule still reads a read, and its reads of the clock are under the clock
     rule below. A store sends each read through `readPrepared`: the read is
     built, checked and compiled once for a dialect and a clock, from stand-in
     values, and every call after that sends the same SQL with its own values
     in a statement object of its own. A prepared read declares each bind's
     type, and every call's values are held to that declaration before the
     read is prepared or sent, the first call included: what a read compiled
     to is kept for the whole process and for every store in it, so no
     caller's values may decide it. A statement whose shape depends on a value
     it is sent, or that holds its own stamp, is refused when it is first
     prepared. What depends on the
     batch is asked on every call: that it holds reads alone, and the clock
     rule. `next-wake` and the sweep's two scans run on every driver tick, so
     a read costs a few microseconds to send, as its text did. The read labels
     left `scripts/batch-lint.py`'s tables, which describe only the batches
     still sent as text. Every batch of reads shares one seed, `READS_SEED`: it
     writes no stamp, and drawing an id would shift the ids a seeded test
     predicts. The grammar lists UNION ALL for a batch of reads alone, and
     `next-wake` uses it to keep each wake source on its own index. A condition
     on a state or a stored instant stays a store fragment, so a partial index
     still sees the literal it was declared with. A state a shared read
     compares from nodes is written inline (`literalValue`), and a batch of
     reads refuses a state or status column compared with a bound value, whose
     placeholder no partial index can match. The test is read from both sides:
     the column is found wherever it stands below one operand, and the bound
     value wherever it stands below the other, alone, in parentheses, in a list
     under IN or NOT IN, where the builder binds every plain value, or under a
     cast, a call, a CASE or a value fragment that carries a bind. A subquery
     is its own statement, so a bind in its WHERE is not read. What it selects
     is the value compared, so its selections are read. A list of inline
     literals is admitted, because that is the form a partial index matches.
     The rule reads names and shapes, so it refuses more than its property and
     less. More: a test that names a state column only inside a CASE or a call
     whose value is no state, beside arithmetic on a bound value, is refused
     with a message about an index the test never concerned, and so is an empty
     list. No shipped read has either shape. Less: a simple CASE on the state
     with a bound WHEN, a subquery that selects the state compared with a bound
     value, and a comparison written whole inside a store fragment, which a
     tree carries as text, all pass. MySQL builds its own `next-wake`,
     because it does not answer MIN from an index: each leg is a store fragment
     holding a scalar subquery and its index hint, so the grammar lists no
     hint, as for the claim. The libSQL and MySQL query-plan suites pin these
     reads by recording the statements a real sweep and a real `next-wake`
     send. PostgreSQL's plan suite pins none of them. An executor answers a
     batch with one result for each statement it was sent, and `run` refuses
     any other count for a batch of reads as for a transition, so a read that
     got no answer throws and is never taken for no row. A result of a batch
     of reads that holds no list of rows is refused for the same reason.
   - One rule says who may hold the clock token. In a transition, only a
     compare-and-set may. In a batch of reads any read may, and because two
     statements of one batch see different clocks on a real backend, a second
     read of the clock owes `readTree` or `readPrepared` a reason why a
     disagreement between the two is harmless. No other read may give one,
     because a reason would outlive the read it excused, and a read is counted
     only after every other rule has admitted it. The sweep's two discovery
     reads give the one reason in use, `SWEEP_SCAN_DRIFT`: every item they find
     is checked again under its own fence. A clock called as a
     function node is outside the grammar whatever it is named, because the
     grammar lists the functions a statement may call and lists no clock. Raw
     fragment text is the one thing a tree cannot read, so it is scanned for
     the batch clock's text and for a list of clock spellings, which include
     a date function called with no argument, SQLite's spelling of the
     current time, the literal `'now'`, whatever function takes it, and
     PostgreSQL's `age`, which measures from the current date when it is
     given one argument and is refused whatever it is given. The list has one
     definition, `CLOCK_FUNCTIONS` and `CLOCK_SPELLING` in
     `packages/core/src/sql-tree.ts`, where a registered mutation deletes each
     entry. Six function names are the exception: the keyword arm refuses their
     call as well, so deleting one changes nothing, and the registry lists them
     with that reason. `scripts/clock-lint.py` keeps no list: it reads that one
     from the tree it audits, applies it to store sources, and refuses to run
     on a tree whose list it cannot read in full. An arm that interpolates
     anything but the list of functions is such a list: left in, it would match
     nothing, and every spelling it holds would pass. One arm is the tree's
     alone,
     `fake_now_ms`, the column a store's clock reads under test, which a
     fragment could read with no clock call at all. A store's admin
     statements write that row by name, so the lint refuses a read of it with
     a pattern of its own. The scan is a spelling proxy, confined to raw
     text, and a spelling nobody has listed passes both.
   - A statement holds no second definition of eligibility.
     `eligibilityDefinitionProblem` asks the rules `scripts/fragment-lint.py`
     applies to store SQL text of the tree, where a condition built from nodes
     is as visible as one written as text. A list that IN or NOT IN compares
     with a `state` column is one of the defined sets: the live, the queued,
     or the terminal states. It is read from nodes, or from a fragment's text
     with the binds the list takes, and the column is found bare or quoted in
     text, and through arithmetic, a call, or a cast in nodes. A list compared
     with a column of any other name is never read, and the refusal never
     quotes a value. The rule keys on the column's name, so it does read a list
     compared with `checkpoints.state`, which holds caller JSON. A JSON string
     carries its own quotes and cannot equal a state's name, so such a list
     names no state and is not judged. This half is a check of spellings. It does not read a set
     spelled as alternatives joined by OR, a chain of `<>`, CASE arms, the
     complement of a defined set, an array, or a join to a list of values, and
     the verdict tests run each of those as an exhibit that passes. The
     deadline half is a closed list: the only tests of `cancel_at_ms` a
     statement may build from nodes are IS NULL and IS NOT NULL. Any other
     operator is refused with the column on either side, through arithmetic, a
     call, or a cast, and a subquery is judged as its own statement. Each
     dialect compares the deadline in its own `cancelDue` and `cancelNotDue`
     fragments, which carry the bounds a stored deadline must be within, so a
     comparison written in a fragment's text is not read.
   - A follow-on may not assign a column a value that combines that column
     with an arithmetic or concatenation operator, or that hides it in a raw
     fragment. The rule reads an UPDATE's SET list and an INSERT's conflict arm.
   - A dialect's predicates stay store-owned SQL text and reach a shared
     statement as data: a fragment's text plus its binds. Core turns each `?`
     into a value node and each clock token into the clock node, so a
     fragment's placeholders equal its bound arguments by construction and the
     clock rules see a fragment's clock token. The batch still checks the
     compiled counts, because an operator or identifier built from nodes can
     add a `?`. A fragment may not hold a stamp or a fence, which the rules
     need as nodes. Its text is split without reading SQL beyond plain
     single-quoted literals, so a comment, a dollar-quoted or prefixed string,
     and a bind or clock token inside a literal are refused. The claim's
     candidate subquery is such a fragment, because libSQL bounds each state's
     leg before merging them and PostgreSQL locks candidates with SKIP LOCKED.
   - A fragment's role is declared where it is placed: a predicate that decides
     rows, the subquery a row must be IN, or a value. `FencedBatch` reads each
     raw node's position from the tree and refuses one that is not where it was
     declared, that stands in two places, or that `rawSql` did not mint, the
     builder's own ORDER BY direction aside. A predicate is a boolean of a
     WHERE, HAVING, ON, or CASE condition at any depth, and a subquery is the
     operand of IN, NOT IN, or EXISTS. A statement must place every fragment it
     takes. A predicate or value compiles
     inside parentheses, so an OR inside it cannot void the conjuncts around
     it, and a subquery must be one parenthesized group of its own.
   - Arithmetic on database time stays a store fragment beside the headroom
     guard that protects it, such as a lease deadline and its `leaseFits`. The
     guard and the write it guards are then read together, a dialect keeps its
     own casts, and the mutations that cap the sum or weaken the guard own both
     as SQL text. Core does not fix such a sum as nodes.
   - Activation and the launch deferral act on a claim receipt. Both apply one
     core helper: the receipt's identity, the generation latch, and the store's
     admission fragment, so a guard added for one reaches the other. The
     admission fragment is composed per dialect, and the corpus holds the
     dialects' copies to the same shape.
   - A tree statement compiles once, when it is added, so what was checked is
     what runs.

   `packages/conformance/corpus` records every statement a tree-built label
   compiles to, per dialect, and a conformance case compares the builder's
   column descriptor with every dialect's catalog. `FencedBatch` has no text
   path: every statement it holds is a tree, its constructor's type requires
   the dialect that compiles one, and the scanners that read a
   statement's text are deleted. A batch reads a statement's object graph
   once for all of its checks. `scripts/fragment-lint.py` and
   `scripts/clock-lint.py` still read every store source file whole, because
   two kinds of text reach no tree rule. One is the statements no tree holds:
   `expire-lease-now`, `driver-heartbeat`, and the admin's statements. That
   text is one list, `scripts/text-statements.json`, with the reason each
   statement cannot be a tree. `scripts/batch-lint.py` classifies a store's
   raw batches from it, and `packages/conformance/test/text-statements.test.ts`
   fails when a store's source, or a store on a real backend, sends SQL text
   under a label that is not on the list, and when a listed statement is no
   longer sent. The other is a comparison hand-written inside a fragment. A
   tree carries a fragment as text, and `eligibilityDefinitionProblem` does
   not read a comparison written there, so `fragment-lint` is what refuses a
   cancellation deadline compared outside `fragments.ts`. The lints read a
   file and not a call, so text that a raw batch sends is read wherever in
   the file it is written. A store's reads are batches of reads built as
   trees. `heartbeat` is a fenced batch of two trees on every dialect, the
   shape MySQL needs because it has no RETURNING: the compare-and-set extends
   the lease and stamps the run, and a gated read subtracts the two instants
   it stored, so the remainder reads no clock. The three that remain are
   writes that stamp nothing, which `FencedBatch` does not have:
   `expire-lease-now` may change one column of a run and no provenance, and
   `drivers` and `meta` carry none. The lints' rules have a tree-level form
   for everything a tree holds, and the two scans stay for that text.
2. **`awaitEvent`/`emitEvent` must be atomic AND mutually exclusive.** The
   read-branch-write shape across client round trips loses the wakeup if emit
   interleaves (emit flips waiters exactly once). Realization is per dialect:
   on SQLite/Turso, ONE batch with the branch folded into WHERE guards
   (sentinel insert; register wait `… WHERE (SELECT payload FROM events WHERE
   name=:e) IS NULL`; sleep the run under the same guard; checkpoint `… WHERE
   payload IS NOT NULL`; final SELECT tells the SDK which branch won) — the
   single writer serializes it. On Postgres/MySQL a batch is NOT serialized
   against emit, so the batch carries a lock coordinate and the executor takes
   it first: a row lock inside the transaction on PostgreSQL, and a session
   named lock around the transaction on MySQL.
   No store declares the lock. A statement that records an event or registers
   a wait names the event it is serialized on where core defines it
   (`defineStatement`'s third argument), and a `FencedBatch` holds the lock of
   a statement from the moment it admits it: `emit-event`'s and `await-event`'s
   compare-and-sets, the compare-and-set that records an unrecorded ending, and
   a terminal batch's completion event, which is a follow-on and brings the
   lock all the same, because the executor takes a batch's lock before its
   first statement wherever the statement stands. A batch holds one lock, and a
   second statement may name it again. A claim lock is declared before a
   batch's first statement, and that statement must be the compare-and-set the
   lock protects. An event lock arrives with the statement that names it, so
   nothing holds an event-locked batch to open with a compare-and-set, as the
   declared event lock did. Every shipped one opens with one, and the executor
   takes the lock before the first statement whatever it is, so a read that
   stood first would run under the lock. An INSERT into `events` or `waits`
   whose definition names no lock, or names another event than the row's
   `event_name`, is refused when the batch is built, on every dialect, libSQL
   included. The batch carries only that closed lock coordinate, and never
   caller SQL, to the dialect executor, which acquires it before the first
   fenced CAS and holds it through commit or rollback. The
   executor binds both coordinate values as data, returns no result slot for
   the prelude, and matching event coordinates are mutually exclusive. A
   dialect may realize the coordinate with a durable sentinel row, as
   PostgreSQL does, or with a named lock the session takes before the
   transaction starts and releases after it ends, as MySQL does. MySQL's named lock
   waits at most 30 seconds, for the event, claim, and migration locks alike. A
   batch that cannot take its lock in that time has written nothing and fails
   with `StoreUnavailableError`, which a caller retries like any outage.
   PostgreSQL's row lock has no bound of the store's own. A lock has a kind:
   an event, a claim, or the migration lock, which has no coordinates of its
   own because there is one for each database (rule 9). An executor REFUSES a
   lock of a kind it does not implement, before it sends anything. It never
   ignores one and never takes it for a kind it knows: a batch that asked for
   a lock and ran without it has reopened the race that lock closes, and an
   executor that tells one kind from all the rest takes a kind of a later
   build for one it knows. The rule binds every executor of the port, a third
   party's and a port in another language included. libSQL's executor implements every kind, a
   kind of a later build included, by taking nothing: a lock here asks only
   that two write batches be kept apart, and its one writer already does. Any
   further
   row locks retain the documented order: event first, then run (FOR
   SHARE/FOR UPDATE). The timeout branch is part of the contract: a wait with
   a timeout sets `available_at = timeout_at`; a claim returning `wake_event` with NULL
   payload is the TimeoutError path, and that claim batch deletes the wait row
   so a later emit cannot resurrect a timed-out wait. The SDK snapshots and
   validates the optional timeout once before this atomic call; the store never
   receives a second read from user-owned option state. That run-level NULL is
   protocol branch state, not an event fact: an emitted `events.payload` must be
   stored as TEXT. A SQL NULL or other non-TEXT event payload is corruption and
   fails closed; it may never be decoded as the legitimate timeout sentinel.
   From schema version 10 no dialect's schema stores that NULL at all (rule
   12).
   A timer suspension replaces an event registration: `reschedule` and
   `suspendRun` delete every wait belonging to the run their suspension CAS
   stamped, in the same batch. Cancellation likewise deletes waits through
   the `run_id`s of the runs its follow-on actually cancelled, never through
   the denormalized `waits.task_id`; a corrupt mirror cannot redirect
   ownership.
   **A wake needs ONE wait row that justifies it, and the cleanup follows the
   wake.** Emit selects waiters from `waits`, a table its batch never wrote,
   so it is the one place the fence cannot decide which rows may be written
   and a hand-written predicate does. Two obligations follow. First, a run
   wakes only if a SINGLE row says all of: it belongs to this run, in this
   queue, for this event, still waiting, at the run's `wake_step` (or the run
   has none — parks predating the column match any step), with
   `timeout_at_ms` equal to the run's `available_at_ms`. Where an index-driver
   subquery is split out for the query plan, every condition on it must also
   appear on the witness, or the two are answered by different rows and the
   pair accepts what neither row would. Second, the cleanup deletes the
   registrations of the runs the emit WOKE, never every registration naming
   the event: those two sets are kept equal by nothing, and no later emit is
   guaranteed to repair a registration whose evidence was deleted. A
   registration the emit declines therefore survives, where
   `wait-for-fired-event` names it as the lost wakeup it is.
   Before claim or emit consumes a pre-`wake_step` registration whose run
   still has `wake_step = NULL`, it copies the exact `step_name` from that same
   full witness into the run. The decoder never infers a step from the event
   name: one task may await the same event at several replay keys.
3. **Engine time is database time.** All absolute timestamps are computed in SQL
   (`unixepoch('subsec')` / `NOW(6)` / `statement_timestamp()`); clients pass only
   relative durations. User-supplied absolutes (`sleepUntil`) are the only
   exception. A wake union selects `{inSeconds}` versus `{atEpochMs}` only with
   a captured own-property check, once per consumer; inherited `inSeconds`
   never converts an absolute wake to a relative one. Each store suspension
   consumer prepares one wake snapshot that supplies its SQL expression,
   arguments, and epoch-headroom guard. Relative and absolute wakes are two
   representations of the same `reschedule` or `suspend` transition, not two
   label variants: within a dialect they use one ordered statement inventory,
   SQL text, and bind arity, with only bind values selecting the mode. More
   generally, a declared batch-label variant has one compiled signature;
   genuinely different transition branches must be named or declared as
   separate variants rather than hidden in representation-dependent SQL.
   **The clock expression must be at least statement-stable**: every occurrence
   within one statement — including inside a scalar subquery — must yield the
   same value. Measured: SQLite `unixepoch('subsec')` is (4000/4000 identical);
   MySQL `NOW(6)` is (it is the statement's start time), and so is
   `UTC_TIMESTAMP(6)`, which `store-mysql` uses because it does not depend on the
   session time zone (measured identical on both sides of a `SLEEP` inside one
   statement), and `SYSDATE()` is NOT;
   Postgres `statement_timestamp()` and `now()` are, and `clock_timestamp()` is
   NOT — it re-reads the wall clock per call, so a single statement using it
   twice can write two different instants. An earlier draft of this rule named
   `clock_timestamp()`, which would have made rule 8 unsatisfiable on Postgres.
   Stability does NOT extend across statements: the same expression in two
   statements of one batch differs about 2% of the time on local SQLite (94 of
   4000 measured) and far more over a network, which is what rule 8 exists for.
   Database ownership of the clock does not exempt it from the numeric
   contract. Every engine instant is an exact native integer in
   `[0, MAX_EPOCH_MS]`, and every persisted relative duration is an exact
   native integer in its field's duration domain. Before writing `now + delta`,
   the authoritative statement proves both the instant and every delta valid
   and proves `now <= MAX_EPOCH_MS - sum(delta)`. This applies to all fourteen
   derived-deadline sites: spawn delay and cancellation, claim and activation
   leases, activation max-duration, heartbeat, both sweep successors, driver
   heartbeat, both suspension APIs, user retry, checkpoint extension, and
   event timeout. A terminal arm that derives no successor remains legal at
   the ceiling; an irrelevant future deadline may not prevent quiescence.
   Persisted timestamp consumers enforce the same exact field contract at the
   door that consumes it: before an ordered `LIMIT`, again at a winning CAS
   after an advisory scan, and before copying or comparing it into another
   durable value. A negative or over-ceiling deadline therefore cannot starve
   healthy work, become due through comparison, or be laundered by a write.
   Driver heartbeat is one atomic, one-statement transition for this purpose:
   its upsert and expired-row cleanup derive from the same statement-stable
   instant. If its derived expiry is unrepresentable, neither the heartbeat row
   nor its cleanup may change. Cleanup also validates the stored last-beat and
   expiry fields of both its source heartbeat and each deletion candidate;
   corrupt observability rows are refused, not compared into authority or
   deleted. `expireLeaseNow` likewise consumes only a native integer expiry
   that is within range and strictly after the statement's instant; an invalid,
   fractional, or already-expired value may not be rewritten into validity.
4. **Claim is a fenced batch, not a lone statement.** It has two identities:
   `claimed_by = :claim_token` is the durable lease and idempotent receipt,
   while the FencedBatch invocation seed gives the claim CAS its fresh
   per-statement provenance stamp. Mutating follow-ons update tasks and delete
   expired waits strictly through the claim CAS stamp, never through the
   durable token or a re-computed candidate set. The final receipt read uses
   `claimed_by = :claim_token` as its durable identity rather than the CAS
   stamp: a same-token retry claims nothing new and returns the original
   selection (guarded by "no running rows already carry this token"), so a
   lost response cannot multiply the claim bound.
   Multi-writer dialects serialize `(queue, claim_token)` before candidate
   selection with `FencedBatch.lockClaim({ queue, claimToken })`. `SKIP LOCKED`
   candidate rows are not that serialization: simultaneous retries can lock
   disjoint candidates before either token becomes visible, multiplying one
   logical receipt. The closed claim coordinate is acquired before the claim
   CAS and held through its receipt read. PostgreSQL realizes that lock as the
   transaction-scoped expression
   `pg_advisory_xact_lock(hashtextextended(jsonb_build_array(current_database(), current_schema(), 'durablerun:claim', $1::text, $2::text)::text, 0))`:
   the database, schema, fixed domain tag, queue, and token determine one
   server-computed key; collisions only over-serialize. The executor binds the
   coordinates, discards the prelude's void result, and runs the claim SQL on
   that same client and transaction, so commit, rollback, or disconnect
   releases the lock without durable sentinel garbage.
   The candidate set also excludes tasks whose cancellation deadline is
   already due — a sweep budget too small to cancel everything this pass must
   not leak due-to-cancel tasks into launches. All claim eligibility—live task,
   sole live run, and unambiguous carried wait—must be applied inside BOTH the
   pending and sleeping ordered candidate legs before each `LIMIT`. A late
   outer join or filter is not equivalent: an earlier corrupt row can consume
   the bounded budget before being refused and permanently starve later
   healthy work. Durable worker payload admission is field-specific and shared:
   `durableTaskRetryAdmissible` and `durableTaskHeadersAdmissible` both gate
   each ordered candidate leg before its `LIMIT`, the same-token receipt before
   it returns durable authority, and the activation CAS before it latches the
   generation. Only after those store doors win may the captured parser decode
   retry and headers; a stamped tail is not a substitute for gating the CAS.
   Those durable guards are corruption backstops, not an alternate ingress
   contract: successful spawn already admits the same object-of-strings header
   domain before SQL.
   Every newly claimed or
   receipt-returned run must also be the task's sole live run: the canonical
   `soleLiveRun(run)` eligibility fragment gates both the candidate CAS and the
   final `picked` receipt tail. It rejects every run with another live sibling,
   so a corrupt multiple-live-run task is refused rather than double-launched,
   including when corruption appears between a successful claim and its
   same-token retry. The activation CAS is the third door and composes the same
   fragment: a live sibling appearing after claim but before activation
   invalidates the issued launch. The task-book follow-on derives
   `last_attempt_run` with the shared portable singleton aggregate
   grouped on `f.task_id`, which its predicate equality-fixes to the task; even
   if the sole-live guard regresses, every dialect observes the same
   non-singleton outcome rather than choosing an arbitrary scalar row. The
   shared builder pairs every aggregate `HAVING` with that fixed-key `GROUP BY`,
   and every current claim singleton projection uses it: remote Turso rejects
   ungrouped aggregate `HAVING` even though local libSQL accepts it.
5. **Checkpoint writes are lease-fenced in both placements.** Inline: the upsert
   joins the run-row guard (`claimed_by=:token AND state='running'`) — same DB,
   free. Dedicated: `heartbeat` CAS on the scheduler first (zero rows = lease
   lost = abort, the AB002 equivalent), then the token-fenced run-DB write
   (§3.8). Attempt/owner guards remain as tiebreakers, never as the fence.
   The fence binds the FULL argument surface — run id, task id, queue, AND
   token; a mismatched task id is a fence loss, never a write. LWW semantics:
   `ON CONFLICT DO UPDATE … WHERE excluded.owner_attempt >= owner_attempt` —
   a lower-attempt writer under a still-valid lease is silently dropped (its
   lease still extends); replay determinism, not error, is the goal.
   Any CAS whose follow-ons copy or derive an owner/ordinal from the stored
   run attempt first requires that attempt to have the dialect's native integer
   representation. A corrupt value refuses the whole suspend or sweep batch;
   it may not park without its checkpoint or be coerced into a successor.
6. **Terminal tasks are inert (TerminalStability, executable form).** No
   transition may mutate a terminal task's state, and none may create or
   revive a live run under a terminal task — even from externally corrupted
   state, transitions must not AMPLIFY divergence. Concretely: every
   task-mutating statement carries a `state IN ('pending','running','sleeping')`
   guard; run-REVIVING CASes (reschedule's suspend, the sweep's lost-launch
   reopen, heartbeat's extension, checkpoint's lease extension, successor
   inserts) additionally require the owning task live; run-TERMINALIZING
   CASes (complete/fail/sweep failure) stay valid under a terminal task —
   they only quiesce. When the owner task is still live, `complete`, `fail`, and
   the sweep relaunch-cap arm may terminalize it only if the winning run is its
   sole live run. An already-terminal owner may still let a matching live run
   quiesce, because that cannot amplify task state. A refused suspension
   surfaces as AB002.

   **One exception: `retryTask` revives a failed task in place** (Absurd's
   `retry_task`, TLA action `RetryTask`). It is an operator action on a task
   whose state is `failed`, and nothing else may leave a terminal state. It
   inserts a new pending run due now, with the next ordinal after every run the
   task has, and returns the task to `pending`. A task that failed at the
   infrastructure-retry or relaunch cap has a top run no counter recorded, so
   the revival charges that run as a user attempt, keeping attempts plus
   infrastructure retries equal to the top ordinal (TLA `AccountingBand`).
   That charge never exceeds the budget (TLA `FailedChargeWithinBudget`), so
   the budget grows by one, which for a task that failed on its budget is
   Absurd's default of budget plus one. The revival run carries the top run's
   parked wake like every successor. The revival clears the task's failure
   reason. Every failed run stays failed, and infrastructure retries, the
   first-start latch, and the cancellation deadline are untouched, so a revived
   task past its duration limit is cancelled by the next sweep. A completed or
   cancelled task is never revived, and neither is a failed task whose outcome
   or counters are corrupt: a missing reason, a completed payload, a counter or
   run ordinal that is not an exact integer in range, a budget that cannot take
   one more, or a charge outside the accounting band or past the budget.
7. **Client numbers are validated at the port; SQL never multiplies them.**
   Every relative duration crosses the boundary through `durationToMs`
   (finite, ≥ 0, rounded to integer milliseconds, ≤ 100 years; leases and
   extensions require ≥ 1ms), absolute instants through `requireEpochMs`
   (safe integer, ≤ year 9999), counts through `requirePositiveInt` — all
   throwing RangeError BEFORE any SQL executes. Rationale: drivers bind JS
   numbers as REAL and INTEGER columns are affinity, not enforcement — an
   unchecked Infinity is an unexpirable lease, an unsafe integer poisons
   later reads with a driver RangeError, and a fractional product silently
   breaks the integer epoch-ms contract. Durations stored in JSON
   (`cancellation.maxDurationSeconds`) are validated at spawn and revalidated
   when consumed from durable JSON. Their SQL conversion implements the same
   rounded-millisecond result as `durationToMs`; a seconds value slightly above
   the nominal seconds quotient is legal when rounding still yields exactly
   `MAX_DURATION_MS`, while a value whose rounded result exceeds the ceiling is
   refused. The administrative `fake_now` seam is a port too:
   `setFakeNowEpochMs` crosses `requireEpochMs` before any metadata write.
   Integer values are canonicalized at the dialect boundary before shared
   decoding. PostgreSQL `int8` values inside JavaScript's safe-integer range
   become numbers, preserving the ordinary protocol representation shared
   with libSQL; exact values outside that range remain bigint so corruption
   and bound checks retain full evidence. A decimal string or lossy Number
   conversion never crosses the integer port. The dialect-neutral
   `decodeBoundedInteger` boundary then enforces each field's semantic bounds
   before the value becomes engine state. Run
   ordinals have the distinct exact ceiling
   `MAX_RUN_ORDINAL = MAX_COUNT + INFRA_RETRY_CAP`, because they count both
   user attempts and infrastructure successors; all other durable counts use
   `MAX_COUNT`.
8. **Write provenance is a column, never a borrowed one.** Every table a CAS
   targets — `tasks`, `runs`, `waits`, `events` (the contract list, `core`'s
   `FENCED_TABLES`) — carries `fence_stamp TEXT` and `fence_at_ms INTEGER`.
   A batch mints one seed; each stamp-writing statement writes
   `<seed>:<statement name>`, together with the ONE instant that statement
   read, into `fence_at_ms`. Every later statement in the batch filters on
   that stamp and derives every instant it needs from `fence_at_ms`. Rule 1
   says a follow-on keys on the post-transition state *plus the batch's own
   stamp*; this rule says where the stamp LIVES, and it exists because the
   answer used to be "some column that already meant something else" —
   `runs.claimed_by` (the worker's lease) and `tasks.failure_reason` (a
   user-visible string). A borrowed column can be written by something other
   than this batch, so a follow-on keyed on it fires for a stale or
   duplicated caller; that is not a coding mistake to be avoided but the
   direct consequence of having nowhere correct to write.
   Three consequences are contract, not implementation detail:
   *(a)* the stamp names a STATEMENT, not just a batch. One stamp per batch
   aliases across its statements, and a follow-on asking "does the row at
   this id carry my batch's stamp" can then be answered by a *different* row
   the same batch stamped — which is how a failing run whose successor id
   collided with its own impersonated that successor. Statement names obey
   the one contract grammar `[a-zA-Z0-9_-]+`; the builder and the persisted
   provenance evaluator import that same definition, so an invalid suffix
   cannot be accepted by one representation and emitted by the other.
   *(b)* a follow-on may not read the clock at all. It has `fence_at_ms`, so
   the class of bug where two statements of one batch disagree about "now"
   has no remaining legal instance to hide in.
   *(c)* every generated UPDATE follow-on writes its own stamp and copies the
   instant from its earlier fenced source. When later statements use an
   intermediate statement stamp as an execution capability, the batch
   consumes it after the final dependent by re-stamping those source rows at
   the same source instant. A delayed exact replay then cannot borrow work
   that the first execution left behind. A first-write-wins fact may acquire
   a fresh invocation's stamp, but its `fence_at_ms` stays the immutable
   instant at which the fact first became true. The exception is enumerated
   in the dialect-neutral contract, not supplied as SQL by a caller: the only
   preserved fact instant is `(events, emitted_at_ms)`. An events upsert
   conflict arm re-stamps `fence_stamp` while copying
   `events.emitted_at_ms`; `$NOW$` and every other column are illegal there.
   Adding another exception requires extending that enumeration and its
   rejection tests. Its ordinary assignments are generated from a closed
   per-table list of left-hand sides; callers provide scalar right-hand sides
   only. Provenance columns and public primary identity are absent, so quoted
   identifiers, duplicate assignments, and `runs.run_id` cannot compete with
   the primitive's writes.
   *(d)* generated follow-ons traverse one of the contract's closed logical-key
   relations: `runs.task_id → tasks.task_id`, `runs.run_id → waits.run_id`,
   `tasks.task_id → runs.task_id`, `waits.run_id → runs.run_id`, or the exact
   self relation `runs.run_id → runs.run_id`. Callers name the relation; they
   cannot spell either key independently. Queue policy is part of each closed
   entry: runs→tasks, tasks→runs, and waits→runs require queue equality;
   authoritative runs→waits cleanup deliberately ignores the wait's corrupt
   denormalized queue; and the exact runs→runs self relation needs no additional
   queue comparison. Construction also requires the
   named fence to have stamped the relation's source table, and sealing
   requires both source table and logical key to be identical. A
   `rows: 'source-keys'` follow-on is therefore bounded structurally: its
   distinct target keys are a subset of the stamped source keys, while several
   physical target rows may share one key. This is a construction property,
   not a count query checked after commit. Self-source reads are wrapped in a
   non-mergeable `DISTINCT` derived table so the identical generated shape is
   legal for MySQL updates as well as SQLite and Postgres. Raw
   `{ many: reason }` remains only for emit's `wake-runs` pending the active
   wait identity in PR3.8.
   The columns are nullable, unindexed, and never a lookup key — a stamp is
   only ever a filter, and every fenced statement is anchored by a primary key
   or an existing index. Rows written before the provenance migration read
   NULL, and NULL never equals a stamp, so no fence can match one.
9. **A schema version is an exact fact, not a coercible hint.** The stored
   `schema_version` wire form is a canonical nonnegative base-10 safe integer:
   `0` is the only zero form and no positive value has a leading zero.
   Migration reports success only when the recorded version equals the
   binary's current version exactly; malformed, negative, unsafe, and future
   versions fail closed. Only an actual absent metadata table means a fresh
   database at version zero. The dialect adapter alone classifies the canonical
   singleton version read's native missing-metadata error as
   `SchemaNotInitializedError`; admin catches that type, never rendered text.
   Validation of a returned row happens outside the read-error catch, so stored
   text—even text identical to a missing-table diagnostic—or an unrelated
   executor failure cannot enter the fresh-database path. Once metadata exists,
   the version read returns exactly one result containing exactly one row;
   zero, missing, or duplicated result/row shapes are schema mismatches, never
   version zero. `migrate()` performs that typed read before issuing any
   bootstrap DDL; only its explicit absent-metadata result authorizes
   `CREATE meta` and the version-zero insert. `CREATE IF NOT EXISTS` is not
   evidence of freshness and may not relabel an existing empty metadata table.
   A version read never reports a concurrent bootstrap's metadata table
   without its version row, and each dialect's adapter owns the means.
   PostgreSQL resolves a name against the newest catalog, so a read under a
   REPEATABLE READ snapshot, which is taken first, can see the table and not
   the row. Its adapter reads the version under READ COMMITTED, where the
   snapshot follows the name lookup, and so has the property. SQLite commits
   schema and rows under one snapshot and has it. MySQL commits each DDL
   statement on its own and does not have it from isolation alone: a bootstrap
   written as a CREATE and then an INSERT leaves the table committed and its row
   not yet. Its adapter therefore writes the bootstrap as one statement, `CREATE
   TABLE … AS SELECT`, which commits the table and its version row together and
   inserts nothing over a table that is there, and reads the version under READ
   COMMITTED, because a consistent snapshot is older than its statement and MySQL
   refuses to read a table defined after the snapshot. Measured over 250 cold
   starts with six racing readers: two statements gave 765 rowless reads and the
   snapshot gave 1500 refusals, and one statement under READ COMMITTED gave
   neither.
   Concurrent cold-start migrators converge: after an error from bootstrap or
   a versioned migration batch, the loser re-reads the authoritative version
   and treats the write as complete only when metadata now exists at or beyond
   that batch's target. An absent or behind version rethrows the original
   failure; `IF NOT EXISTS` alone is never the concurrency mechanism.
   MySQL sends every pending version as one batch (the MySQL notes below), so
   its batch is forgiven when the version has moved past the one the batch was
   planned from, and what is still pending is then planned again: a migrator of
   the released build goes one version at a time and can be part of the way
   through. A failure that moved nothing is rethrown.
   On PostgreSQL a version's batch first takes a lock on `meta` that a second
   migrator waits on, so the loser's error is the sentinel's unique violation
   and never a deadlock (rule 11). The loser of the BOOTSTRAP meets the same
   SQLSTATE, 23505, on another key: the catalog's own index
   `pg_type_typname_nsp_index`, because two sessions created `meta` together. It
   is the same class and is absorbed the same way.
   The loser's error is a constraint violation, so its executor types it
   `PermanentStoreError` (§3.2), and this is the one place where a legal use of
   a port meets one. Convergence does not change, because the admin reads the
   authoritative version and never the error's type. What a caller can see is
   the other half: a `migrate()` that really failed on a constraint code, with
   the version still absent or behind, now rejects as permanent where it
   rejected as an outage. That is right, because the batch fails the same way
   on every retry, and nothing in the repository branches on it. Outside the
   stores and core, the only source files that name a store error type are the
   SDK's `task-control.ts` and the driver's `hosted.ts`, and neither calls
   `migrate()`. Its callers, the two host programs, the dogfood runtime and the
   example's scripts, await it and read no error type.
   A migration write names the migration lock in its batch control, as the
   lock kind `migration`, and core exports the one control that carries it
   (`MIGRATION_WRITE`). The lock travels there, where a wrapper that forwards
   the control cannot drop it, and no executor chooses it from a batch's label.
   Every version's batch carries it, on every dialect. The bootstrap carries it
   wherever the dialect's lock does not live in the version table: MySQL's is a
   name, which can be taken before that table exists, and libSQL's is its one
   writer. PostgreSQL's migration lock is a lock on `meta`, the table its
   bootstrap creates, so that bootstrap names no lock, and racing bootstraps
   converge as above. For that lock MySQL's executor takes the session named
   lock `durablerun:migrate` of the database, PostgreSQL's sends `LOCK TABLE
   meta IN SHARE ROW EXCLUSIVE MODE` after `BEGIN` and ahead of the sentinel,
   and libSQL's takes nothing. Both are what the released build takes, because
   a deploy runs that build beside the next one and both migrate: a MySQL case
   takes the lock with the released build's statement, spelled in the test, and
   requires `migrate()` to wait for that name with nothing written, and a
   fresh `migrate()` and a second one send PostgreSQL the protocol messages the
   released build sends, byte for byte. That was recorded at seven versions,
   132 messages, and again at nine, 157.
   Both server executors know a migration write by its label's prefix,
   `migrate:`, and that match can only REFUSE: a write under such a label whose
   control names no migration lock is refused before a connection is taken.
   PostgreSQL's executor holds that rule with one named exception, its
   bootstrap, for the reason above. It needs the refusal because a control can
   be dropped, by a wrapper that rebuilds it from a mode, where the statement
   the lock used to be could not. MySQL's executor also refuses a `migrate:`
   batch sent as a read, unless it is the canonical version read, which is
   known by its whole text: a read-only transaction refuses DML and does not
   refuse DDL, whose own commit ends that transaction first. MySQL
   commits each DDL statement on its own, so a migration write that ran beside
   another migrator could not be undone, and a lock chosen from a list of
   labels leaves a `migrate:` label the list does not know to run unlocked. The
   lock a batch runs under is always the one its control names.
   On libSQL and PostgreSQL a version is one transaction, and a version that
   failed leaves nothing behind. Each store holds that at every version, with
   a statement that fails only after every statement of the version has run.
   MySQL has no such transaction and holds the other half: every statement is
   safe to repeat, at every place a migrator can die (the MySQL notes below).
   Malformed dialect-returned values are described only by non-coercive storage
   kind; diagnostics may not invoke serialization or user hooks and change the
   permanent `SchemaMismatchError` classification.
10. **A durable identifier holds 255<!-- count: identifier-characters --> characters, on every dialect.** The
   identifiers are a queue, a task id, a run id, a driver id, an idempotency
   key, an event name, a step name, a checkpoint name, and a claim token. A
   character is a
   Unicode code point, which is how MySQL counts a `VARCHAR`. It is not a
   UTF-16 unit and not a byte: 255<!-- count: identifier-characters --> characters outside the basic plane are 510<!-- count: identifier-utf16-units -->
   units and 1020<!-- count: identifier-utf8-bytes --> bytes, and they fit. The width is MySQL's, which cannot index
   unbounded text and indexes nothing wider. The engine behaves identically on
   every dialect, so the narrowest dialect sets the width for all of them, and
   core holds it once (`IDENTIFIER_CHARACTERS`, `requireIdentifiersFit`). Every
   entry of the port holds every identifier it is passed to the width first,
   before any statement is sent, and refuses a longer one with
   `InvalidDurableStringError`, whatever the excess is, trailing spaces
   included. A driver holds its queue and its id the same way when it is
   constructed, because a refused tick reads as an outage and a refused
   registry beat is swallowed. A claim token is held to the width as an
   identifier is, at every entry that takes one: `runs_held` indexes it (§3.2),
   and on one dialect an index row has a size limit, so a claim under a token of
   a few thousand characters failed on that dialect alone. `claim` refuses one past the width,
   so no row holds one, and a longer token at another entry could match nothing.
   Refusing it there changes nothing that is stored, and it does change what such
   a call is answered: `heartbeat` answered a lost lease, `activate` and
   `claimedTaskName` answered null, `expireLeaseNow` answered false and `claim`
   answered no rows, and each now answers the refusal. A worker handed such a
   token rejects where it answered superseded, measured at both commits. The HTTP
   worker has acknowledged the launch by then, with 202 before and after, and
   drops the rejected pass as it drops any pass that crashed. No claim the engine
   makes carries such a token: its own tokens are 32 characters. A task name and
   a payload are not identifiers:
   nothing indexes them, and the port does not bound their length. A child's
   task name is still bounded through `ctx.spawn`, which
   stores the spawn under a key built from the name (below).

   **Every string a caller passes the port is checked in one place, before any statement
   is sent.** The rule, in words a port in any language implements:
   - An identifier that enters the port is inside the durable string domain and within
     the width. The domain is the strings every store keeps exactly as they were passed:
     no NUL, and no UTF-16 surrogate that is not half of a pair.
   - A claim token is held as an identifier is, to the domain and the width.
   - The one other durable string, a task name, is inside the domain. Nothing indexes
     it, so its length is not bounded.
   - A payload is JSON text. One that is passed is a string, and what is in the string is
     its serializer's: this check leaves that alone. A value that is not a string where a
     payload belongs, null and a number too, is refused as one is where an identifier
     belongs, and a payload that is left out is refused as any string the port requires
     is. Left to the entries, null was reported as an outage by two of them and as a
     RangeError by a third, and a number was stored.
   - A spawn's headers are a map of strings. The whole map is its serializer's, the
     strings in it too, and this check leaves it alone.
   - A string place holds a string, whatever its rule, and that is asked first. A value
     that is not a string where the port takes one, null and a number among them, is
     refused with the refusal of a string outside the domain, and the refusal says that it
     must be a string. Null is not a way to leave a string out.
   - A string the port's type lets a caller leave out is not a refusal: an optional
     argument, or an optional member of an options object, which today are a spawn's
     options, its idempotency key, its parent and its headers. Every other string the port
     requires, and one that is left out is refused by that same first question, a payload
     too: a value that is not there is not a string, and whether a string is there is the
     port's shape and not the payload's domain. The refusal says that it was left out. An
     options object the port requires that is left out has every string in it left out.
     Left to the entries, a string that was left out became a TypeError from a bind, or,
     for a child spawn's replay key, a stored key that ends in the word undefined.
   - An options object that is passed is an object. Null, an array and every other value
     are refused at every place the table names one: a spawn's options and the parent
     inside them, a suspension's checkpoint, and a failed rollback. Read as an object such
     a value has no member, so a spawn went on as if empty options had been passed, and
     null was a TypeError from inside the entry.
   - An options object of switches holds booleans. The options of `cancelTask` are the
     one such object: they are left out, or they are an object whose `unlessSagaBegan` is
     a boolean or left out. A store asks whether a switch is `true`, so `1` or `'true'`
     there would read as the switch left off, and the cancel would halt a rollback its
     caller asked it to spare (§3.10). The table of strings names no string in these
     options, so core holds them in a table of their own, whose type names every member
     of `CancelOptions`: an option that type gains stops the build until it is held.
     A member that table does not name is refused, because a switch that is misspelt
     would read as the switch left off in the same way. The check reads each switch once
     and hands the store's entry the switches it read, in an object of its own, so an
     accessor cannot answer the check one value and the entry another. This holds for
     these switches only: a string inside any other options object is read by the check
     and again by the entry.
   - The refusal is `InvalidDurableStringError`. It names what the caller passed, it
     happens before an id is minted or anything is sent, and it is a rejected promise and
     never a throw.

   Outside the domain no dialect keeps a name, and they do not agree on what they do with
   one. Measured at the port: a lone surrogate is replaced with U+FFFD by every driver,
   so two checkpoint names that differ only in one are one row, and a run claimed under
   one token is held under another that differs only in one. Where libSQL stores a name
   it ends the name at a NUL, and where it reads with one it matches nothing. MySQL
   stores a NUL whole. PostgreSQL refuses it, and its executor reports that as an outage.
   A direct caller of the port reaches this, and so does a queue or a driver id from
   configuration. Task code does not: `UserName.parse` refuses such a name for every
   name the SDK takes, before any store call, as a permanent failure of the task.

   The rule is data. Core names every string once (`PORT_STRING_RULES`: each name a
   caller knows a string by, and whether it is an identifier, a durable string, a
   payload or a map of strings) and says where each enters (`PORT_STRINGS`: every method,
   argument by argument). The table's type is computed from the port's, so a method the
   port gains, a string argument a method gains, and a string inside an options object
   each stop the build until the table names them. One check is built from the table
   (`requirePortStrings`), and every store extends `HeldPort`, whose constructor puts
   that check in front of every method the table names, as an accessor that cannot be
   defined again: a class field that would replace an entry, an assignment and a
   redefinition each throw, and a proxy over a store may still answer a method with its
   own function. The accessor's descriptor is built on an object with no prototype, and
   the table is frozen throughout, its inner arrays and its marks too: a store constructed
   while a library has assigned `configurable` on `Object.prototype` holds the same
   accessor, and no code in the process can write null over a name in the table. The
   check looks the entry up when it is called, so a method patched
   onto a store class after a store exists, as a test double is, is reached with the
   check in front of it. A dialect's entry holds nothing
   and is reached only through the check. A fourth dialect inherits it by extending the
   same class, and the conformance fixture types its store as one that does, so a class
   that implements the port on its own does not reach the suite. The released port type
   carries no brand: a wrapper or a test double of a store needs nothing.

   The executable twin is the identifier surface, which every dialect runs. It generates
   every place a string enters the port from the same table, 82<!-- count: port-string-places --> of them, and asks each
   held place for a NUL, each kind of lone surrogate, an emoji cut in half, a pair the
   wrong way round, a number and null, each identifier's place for three names past the
   width, and each payload's place for null and a number, over an executor that only
   records that it was reached. It asks every place, and every options object, left out
   as well. The fuzz walk draws its places and its names from the same source.

   What the mechanism does not see, stated so that nobody takes it for more:
   - Any name of a string fits any string position. `claim`'s queue written as a payload
     compiles, and the refusal cases, which draw their places from the table, then ask
     there only that it is a string. (The name of a map of strings does not fit: nothing
     holds a map, and that stops the build.) So the surface also writes down every place
     that is NOT an identifier, ten of
     them, and how many places there are of each kind, and a place named a payload in
     core's table fails that list by its name. It is a second, visible edit, and not a
     proof. Two names of one rule that change places, a run id and a claim token, move
     neither the list nor the counts: only the name inside the refusal is wrong.
   - An entry called from the class's prototype is reached with nothing in front of it.
     Two libSQL cases do that on purpose, to reach a prepared read's own refusal of a
     malformed bind. A patch of the prototype is another thing: it is reached through the
     check, whenever it was made, and one dogfood case injects an outage that way.
   - The check reads a member of an options object once and the entry reads it again, so
     an object whose getter answers a clean string and then another hands the entry what
     was never checked. A caller that can hand a store such an object holds the store, and
     can reach the prototype route as well.
   - The table's type demands a name for a plain string, a branded string and a template
     literal string. It does not for an optional method of the port, for an argument typed
     `unknown`, or for a rest parameter of strings. The port has none of the three.

   **One hosted answer follows from it.** The inspect route answers 400 `invalid_request`
   for a task id with a NUL in it, through the same refusal line a task id past the width
   takes. It answered 404, always: with a real task present, its id followed by a NUL and
   more text matched nothing.

   **A rolling deploy.** Nothing is migrated. A row written before this rule keeps the
   name a driver gave it: U+FFFD is inside the domain, and a name libSQL ended at a NUL
   is the shorter name. Only a direct caller of the port could have written one, because
   the SDK refused such a name already. A run that a direct caller claimed under a token
   past the width keeps its row: its holder's next write is refused, its lease runs out, and
   the sweep hands the run to a claim under another token, which is how the engine recovers
   any run whose holder went away. A caller that passes one now is refused where it
   was stored under another name, or reported as an outage. A caller whose own claim
   tokens are wider than 255<!-- count: identifier-characters --> characters is refused at every claim from now on.

   The width also holds the names the engine derives from an identifier, which
   are longer than it. Each is refused at the call that passes the identifier,
   and the refusal names what the caller passed and never the derived name.
   - An awaited child task id holds 244 characters at the port, because its
     completion event name, `$task-done:` and the id, must fit.
   - A child spawn's replay key is held as the child key that is stored:
     `$spawn:`, the length of the parent task id, the id, the replay key, and
     two colons. Under a 36-character parent id that leaves 208 characters.
     The parent's task id is held through that key, and the parent's queue and
     run id are held on their own.
   - A registered saga step's key holds 239 characters (§3.10). A step's
     checkpoints are named by a prefix and its key, and the longest prefix is
     `$rollback-tries:`, 16 characters. The key is held where the step starts:
     a start marker, `$started:` and the key, is refused past 239 at the
     entries that carry a checkpoint name. `$started:` is the shortest of the
     saga names, so a key held only to the width there, 240 to 246 characters,
     would start, and the batch that fails its rollback could never store the
     attempt record. A step's other saga names are held to the plain width,
     like any checkpoint name. A step that started under this rule has room
     for them, and one that started before it must still be able to record
     that its rollback ran (below).

   The SDK stores a task's names under keys of its own, and holds each key
   where it builds it, to the same constant. A repeated step name is
   `name#<count>`, an await is `$await:` and the event name, a child await is
   `$await-task:` and the child's id, a spawn is `$spawn:` and the child's task
   name, and a step that registers a rollback has the 239 of its saga key. So
   through the SDK an awaited event name holds 248 characters. An awaited
   child id holds 243, one fewer than at the port, because the SDK's prefix is
   one longer. A child task name holds 201 on the first spawn from a call site
   under a 36-character parent id, which is what the stored child key leaves
   its replay key. An emitted event name has no key and is held as it is. A
   key past its room fails the task for good, with a `FatalTaskError` that
   names what the task passed, before the step's body runs and before any
   store call, and it is never retried. A child task name is the one
   exception to where and how. The SDK holds only its own key, `$spawn:` and
   the name, and the longer child key is built and held by the store. So a
   name past its 201 is refused by `spawn`, in a message that names
   `childOf.replayKey`, and `ctx.spawn` turns that refusal into the same
   permanent failure on the first pass. The store's own refusal would be
   retried: the SDK reads it as an ordinary failure, so every earlier side
   effect would run again on each attempt until the budget was gone.

   The rule is held on the way in, and nothing rewrites a row. A row written
   before the rule can hold a longer name only on libSQL or PostgreSQL, since
   MySQL never could. What is already stored still works where the engine
   hands it back, and is refused where a caller must pass it in again.
   - A key that is already stored as a memo replays, because nothing is
     written under it again. The SDK looks the memo up before it holds a key,
     so a task in flight under a longer step name finishes. A read returns a
     longer checkpoint name, and the port's `complete` still ends the task.
   - A step that started and never persisted is stored too, as its start
     marker, but its body runs again and its result must then be written under
     the same key. It is excused the 239 of a saga key, which its stored
     marker already passed, so under a stored key of 240 to 255 characters it
     runs again and completes. It is still held to the width: under a longer
     key the task fails for good before the body runs again, because the
     write that would follow can never succeed. The pass that follows still
     runs the rollback the first body is owed, once, and cannot record it.
   - A saga in flight under a step key of 240 to 245 characters still rolls
     back, records that each rollback ran, and ends with the failure that
     began it. It cannot record a rollback that fails, because the attempt
     record, `$rollback-tries:` and the key, is past the width: such a saga
     ends failed in one pass, with a failed rollback outcome and the store's
     refusal in place of its cause. Under a key of 246 even a rollback that
     succeeds cannot be recorded, because `$rollback:` and the key are 256
     characters: the rollback runs once, its record is refused, and the saga
     ends the same way.
   - An await parked under a key past the width, which takes an event name
     past 248, cannot record its wake, so its task fails for good when it
     wakes.
   - A longer idempotency key is no longer deduplicated, a longer checkpoint
     name cannot be written again, and a wait on a longer event name can no
     longer be woken by an emit.
   - A task in a longer queue is out of the port's reach, because claim,
     sweep, read, and cancel all refuse its queue, until its rows are renamed
     in SQL. The invariant library reports each such row, and any other stored
     name past the width, as `identifier-over-width`. That is a check of the
     table snapshots that tests, sims, and fuzz walks read. It is not an admin
     check: nothing reads the length of a name in a production database, and
     no command lists such rows.

   This is what holds it. The `identifier-bound` conformance surface runs on
   every dialect: a table typed by the port, so a method without an entry does
   not compile, with a call for each place an identifier enters each method,
   refused before anything is sent; the code point count; each derived name at
   its last fitting length and one past it; and the longest names that fit,
   stored and read back exactly as they were passed.
   `packages/sdk/test/identifier-width.test.ts` runs on libSQL and PostgreSQL:
   each SDK key one past its room fails its task on the first pass, and the
   task and the saga in flight finish. Two cases in `legacy-rows.test.ts` hold
   the readable row and the unreachable queue at the port, and the violations
   the invariant library reports for exactly those rows. The
   replay-equivalence harness runs every generated call that passes a name
   with a name one character under its room, at its room, and one past it,
   each room computed from the width and what the engine adds to the name:
   under and at its room a program replays like any other, and past it the
   task fails for good before the body runs, and the SDK then makes no store
   call but the one that records the failure. That harness and the table case
   of `identifier-width.test.ts` take every length from one table of what the
   engine adds to a name, `packages/sdk/test/name-rooms.ts`. The invariant
   library's `identifier/over-width` condition is this rule's executable twin
   on libSQL and PostgreSQL, whose columns do not bound a name. It reads every
   identifier column of the six table snapshots, counted with core's function.
   Its inventory of columns is described with the invariant library, below.
   The operation fuzz passes the port names one character past the width,
   drawn from a random stream of its own so that no other op's draws move, and
   leaves an accepted one for the condition to report at the walk's next
   check. It is the one op that builds a name that long, so it is what lets
   the condition fail in a walk. Two registered mutations keep the audit checking
   that these two generated surfaces can fail: one of the SDK's hold names the
   harness as the test that catches it, and one of a store entry's hold names
   a pinned case of eight such walks.

11. **A name compares and orders by its bytes, on every dialect.** Every string
   the engine stores is compared byte for byte and ordered by the bytes of its
   UTF-8 text, which is code point order. SQLite compares text that way unless
   a column says otherwise, and none does. The MySQL schema declares
   `utf8mb4_0900_bin` on every string column. A PostgreSQL text column that
   declares nothing takes the collation of its database, which its operator or
   its host chose, so every text column of the PostgreSQL schema declares
   `COLLATE "C"` (version 7). No statement carries a `COLLATE` clause: the
   schema owns the collation, so a statement core builds once means the same
   thing on every dialect.

   Equality was never at risk. PostgreSQL allows only a deterministic
   collation as a database's default, so two different strings were never
   equal under it, and a key or a unique index held the same rows under any
   collation. Order was.
   Three things take their order from a name or an id.
   - The list `getCheckpoints` returns (§3.2), which a caller sees. Under ICU's
     `en-US` it came back `_init`, `a-step`, `b-step`, `B-step`, where every
     other dialect returns `B-step`, `_init`, `a-step`, `b-step`, and glibc's
     `en_US.UTF-8` gave a third order.
   - The attempt record a task result names (§3.10), which breaks a tie
     between two records of one attempt by the checkpoint name. It is now
     broken by bytes like the rest.
   - The ties `claim` and the sweep's scans break by a run id or a task id.
     The ids the engine mints are UUIDs of one shape, and every collation
     orders those as their bytes do (measured on each server: 200,000 of them,
     and no position differs), so this order did not differ for an id the
     engine mints.

   A range over a name, from a prefix up to the first name past it, is sound
   only where names order by their bytes. Under ICU the range from `$started:`
   to `$started;` is empty, because `;` sorts before `:`, and under glibc's
   `en_US.UTF-8` it holds the bare prefix and no name under it. From version 7
   on it is sound on PostgreSQL as well.

   Three things hold the rule. The conformance case for the checkpoint list
   writes names that separate the orders, and it failed on a PostgreSQL with a
   linguistic collation, and only there, before version 7. CI's PostgreSQL
   service is created with ICU's `en-US`, because the image's own C library
   sorts by bytes whatever locale the database names, which hid this. The
   workflows say so in `DURABLERUN_POSTGRES_LOCALE_PROVIDER`, and a case holds
   the server to it, so a service that ignored the arguments cannot run the
   order case green where it cannot fail.
   `store-postgres/test/text-collation.test.ts` reads the catalog and fails
   for a text column or an index key whose collation is not `C`, so a column
   that a later version adds cannot miss the declaration.

   What an operator sees on PostgreSQL. Changing a text column's collation
   changes no stored byte, so no table is rewritten, which matters because a
   read batch's older snapshot sees a rewritten table as empty (the same test
   holds that no version rewrites a table). PostgreSQL does rebuild every
   index that holds a changed column, which is all fifteen, and revalidates
   the `CHECK` constraints on the changed columns, which costs a scan and
   little else. Measured for `state` on a million rows of `runs`: 1,449 ms
   with its constraint against 1,390 ms without.

   `migrate()` runs the version as one transaction, and its first statement
   takes an ACCESS EXCLUSIVE lock on all eight tables. Three things follow.
   The version waits for every transaction that was open when it started and
   had touched a store table, for as long as that transaction stays open.
   Store traffic queues behind the version meanwhile, and until it commits:
   all of it at most. `LOCK TABLE` takes the tables of its list one at a time,
   so while the version still waits for one of them, what queues is every
   statement that touches a table the list has already taken.
   And the version can lose a deadlock to a statement that was in flight: the
   executor runs it again, and after three losses `migrate()` fails with
   SQLSTATE 40P01, leaves version 6, and can simply be run again.
   Measured on PostgreSQL 17 with the data directory in memory and a million
   rows in each of `tasks`, `runs` and `checkpoints` (870 MB of tables and
   320 MB of indexes): 3.2 seconds with nothing else running, of which `runs`
   took 2.0, `tasks` 0.7 and `checkpoints` 0.4. A disk will be slower.

   That first statement takes the tables in the order the engine's own
   statements do: `event_locks` first, because a batch that locks an event
   takes it before anything else, then `events`, `waits`, `checkpoints`, `runs`
   and `tasks`, because a worker's reads name `checkpoints` before `runs` and
   `runs` before `tasks`, then `drivers`, and `meta` last, because every
   statement that reads the clock takes its own table and then `meta`. A
   statement that arrives while the version waits then waits holding nothing,
   and a waiter that holds nothing cannot deadlock.
   `store-postgres/test/version-lock-order.test.ts` holds that without a race,
   for every version whose first statement takes table locks. No one order
   fits every statement. The sweep's scan and the task result read name
   `tasks` first, and a write batch of several statements can hold a table the
   list has passed, so those can still lose a deadlock to the version, or make
   it lose one.

   A batch that loses a deadlock committed nothing, so the executor runs it
   again, a read batch like a write batch, three attempts in all
   (`store-postgres/test/deadlocked-read.test.ts` holds the read without a
   race). That is true of builds from this change on. A build from before it
   runs a write again and reports a read, so while version 7 migrates under
   workers of such a build, a read of theirs that loses is an error at its
   caller. A batch that loses three times in a row is reported by every
   build: the driver counts an outage, and a run whose worker saw the error
   waits out its lease.

   Measured under live traffic. The traffic was four workers and two drivers,
   each on connections of its own. A worker spawns a task, claims a run,
   activates it, reads its checkpoints and waits for an event: a run's first
   pass parks it and emits the event, which wakes it, and its second pass
   writes a checkpoint and completes. A driver sweeps, reads the next wake and
   reads a parked run's checkpoints, every 50 ms. So the mix holds write
   batches, read batches and event batches.
   With that traffic sent by a build whose last version is 6, the version
   committed in 12 of 12 runs at a million rows a table (3.9 to 6.4 seconds)
   and in 6 of 6 at four million (14.1 to 16.3 seconds), and every call waited
   for as long as it ran. Two runs in three sent the version over a plain
   connection that counts attempts, and each of those 12 took one. Every third
   run went through the store's executor, which does not show its attempts.
   Callers saw 4 errors
   in those 18 runs, each a driver's sweep scan that lost a deadlock. With the
   same traffic sent by this build the version committed in 6 of 6 at a
   million rows (3.6 to 6.7 seconds, once on its second attempt), and no
   caller saw an error.

   The order was chosen by measurement: an empty schema, that traffic from the
   older build, 80 migrations an order, and each order on a server of its own.
   With `meta` first the version committed in 69 of 80 and lost all three
   attempts in 11, a median migration took 3.0 seconds, the server counted 568
   deadlocks, and callers saw 13 errors, 11 sweep scans and 2 checkpoint reads.
   With `meta` last and the other tables as the schema declares them: 80 of
   80, 1.0 seconds, 339 deadlocks and 65 errors, 42 next-wake reads, 18
   checkpoint reads and 5 `await-event` writes that lost three times. In the
   order above: 80 of 80, 1.0 seconds, 126 deadlocks and 51 errors, every one a
   driver's sweep scan. Under this build's traffic in the order above: 79 of
   80, 141 deadlocks, and 1 error at a caller, a `complete` that lost three
   times.

   Two things qualify those rows. The three orders ran one after another and
   not interleaved, under a load that rose (64, 114 and 142 when each began),
   and the traffic each met differed: about 38,100 calls under `meta` first,
   29,000 under `meta` last and 32,000 in the order above. For each thousand
   calls the server counted 14.9, 11.7 and 3.9 deadlocks. So the gain of the
   order above stands. Of `meta` last's gain over `meta` first, the commits and
   the median stand, and most of the deadlock count does not.
   And errors at callers of the older build rose, from 13 to 51. That is still
   the right trade. All 51 are a driver's sweep scan, which costs a driver one
   tick, where 2 of the 13 and 18 of `meta` last's 65 were a worker's
   checkpoint read, which costs a run its lease. Under `meta` first the version
   itself failed 11 times in 80. And version 7's own rollout runs under the
   older build, whose reads are not run again, so which reads can lose is what
   the order decides.

   Why the locks come first was measured before the order was, with `meta`
   first and write batches only, under four workers of an older build (one run
   in each sixteen used eight). The version committed in 16 of 16 runs at a
   million rows a table and in 6 of 6 at four million. Without that statement
   the version took each table's lock only after it had rebuilt the tables
   before it. A worker's transaction that held a later table while it waited
   for an earlier one then deadlocked with a migration that had indexes built,
   and once a table's rebuild outlasted PostgreSQL's one second deadlock
   timeout the migration was the transaction aborted. At a million rows, where
   a table rebuilds in about that second, that version still committed in 15
   of 16 runs. At four million it failed in 6 of 6, each time after the
   executor's three attempts, and left the schema at version 6.

   Migrators that race on one database converge as they did (rule 9), and the
   second one waits. Every version's batch names the migration lock, and the
   executor begins its transaction with `LOCK TABLE meta IN SHARE ROW EXCLUSIVE
   MODE`, ahead of its sentinel row. That lock conflicts
   with itself and with the lock a sentinel insert takes, so a second migrator
   stops there holding nothing, and when the first has committed it loses to
   the committed sentinel and finds the version written. A read does not
   conflict with it, so it stops no statement's clock read, and the sentinel
   still comes before every statement of the version. Version 7's own lock on
   `meta` does stop them, until it commits. Version 7 is why the lock is
   there: it is the first version to take a table lock on `meta`. With the
   sentinel written first, a second migrator blocks on that uncommitted row
   while it holds its own row-exclusive lock on `meta`, the first then waits
   for that lock, and PostgreSQL takes its one second deadlock timeout to
   abort one of them, which the executor runs again where nobody sees it.

   Measured with warmed migrators racing on a fresh schema, 100 rounds, by the
   server's own deadlock counter in a database nothing else used. Without the
   lock: 61 deadlocks with four migrators and 121 with eight, and 46 and 33
   rounds over a second. With it: none with either, a median round of 40 ms
   with four and 47 with eight, and no round over 77 ms. Main, whose last
   version is 6, takes 23 ms. `store-postgres/test/racing-migrators.test.ts`
   holds it without a race, and is the rolling deploy case: one migrator is the
   released build's, sent by hand with the lock as the first statement of its
   batch, and the other is this build's batch and control, as the real admin
   builds them, through the real executor. It runs in both orders, and the
   second starts once the first has written its sentinel.
   The first must commit. The second must wait for that lock while
   it holds no lock on a relation of the schema, end in a unique violation, and
   find the version written. Without the lock it fails at every version.

   An operator's own object over one of these tables can stop the version.
   PostgreSQL refuses to change the type of a column that a view, a
   materialized view, a trigger with a column list or a `WHEN` clause, a row
   security policy or a generated column reads, so `migrate()` fails with
   `StoreUnavailableError` (SQLSTATE 0A000), the transaction rolls back, and
   the schema stays at version 6. The message names the kind of object, and
   the object's own name is in the error's `cause.detail`. Drop the object,
   migrate, and create it again. Measured for each of the five: the version
   failed that way, and committed once the object was dropped. A foreign key
   from an operator's table, an operator's index on a store column and
   extended statistics did not stop it.

   A process of an older build runs against the new schema unchanged, because
   its statements are the same statements, and a newer build on a database
   still at version 6 behaves as every build did before it. That is true of
   version 7, which changes no statement the engine sends, of version 9,
   whose index serves statements that are valid without it, of version 11,
   whose index only an operator's read uses (section 3.11), and of version 12
   on libSQL and PostgreSQL, whose two indexes only retention's statements
   read (section 3.12). It is not true of
   MySQL's version 8: a newer build's keyed deletes name the index that
   version adds, so there the database is migrated first, as the note on
   version 8 among the MySQL notes says. MySQL's version 12 is like it for a
   purge alone: the keyed deletes of a purge name `tasks_stamp`, which that
   version adds, so a database is migrated to it before any build purges on
   it, and every other statement runs without it. An older build
   that starts afterwards fails in `migrate()` with `SchemaMismatchError`, as
   it does after every migration. From this change on, on every dialect, that
   message says a newer build migrated the database, that nothing needs
   repair, and to run that build or a later one. A build from before it says
   the database must be repaired by hand, which is wrong here: run the newer
   build. libSQL and MySQL take an empty version 7,
   which keeps the numbering of the dialects aligned. On a fresh database
   version 7's nine statements and the runner's lock, one statement in each of
   the seven versions, cost PostgreSQL 17 ms where opening and migrating a
   test fixture took 27, and the empty version costs MySQL one more version
   read and one more locked batch, 4 ms where it took 39 (medians of 75
   fixtures or more on each side, interleaved, on one machine).

12. **An event's payload is never SQL NULL, and every dialect's schema holds
   it.** An await that timed out answers with no payload and an emitted event
   answers with its payload, so an event row that held SQL NULL would read as
   a timeout. The port refuses to write one, both reads of an event fail closed
   on one, and the invariant library reports one. Those are this
   implementation's. From schema version 10 the schema refuses the write
   itself, for every writer there is, a port in another language included. One
   case of the shared schema and admin surface sends both kinds of write that
   can store one, an UPDATE of a stored event and an INSERT of a fresh one,
   past the port through the fixture's raw executor, and requires each
   dialect's own schema to refuse both and the stored payload to stand. A
   declared NOT NULL refuses every write form by construction, and a schema
   that holds the column with a trigger for each kind of write holds it only
   if no form gets past, so one refused write is not credited. No engine
   statement changed, so the SQL corpus did not move.

   PostgreSQL declares it: `ALTER TABLE events ALTER COLUMN payload SET NOT
   NULL`. The statement takes an ACCESS EXCLUSIVE lock on `events` as its first
   act, reads every row once, and rewrites nothing, so a read batch's older
   snapshot sees the table as it was. It is one statement on one table, which
   is rule 11's "locks first" in its smallest form: beside the runner's lock on
   `meta` the version never asks for a second store table, and a statement that
   holds `events` needs only a read of `meta`, which that lock does not block,
   so no cycle can close. Its first statement is not a `LOCK TABLE`, so
   `version-lock-order.test.ts` does not enroll it, and should not: that test's
   arrivals, a sweep and a spawn, do not touch `events`. The test enrolls a
   version by the spelling of its first statement, which is right for this
   version and would miss a later one that takes two tables by `ALTER`.
   Measured on a million events, data directory in memory, under four workers
   and two readers of a build whose last version is 9, each worker spawning,
   claiming, activating, awaiting an event, emitting it, claiming again and
   completing: 85, 90 and 129 ms with 64 B payloads (a 303 MB table) and 387 and
   391 ms with 1 KB (1.4 GB), against 87 ms with nothing else running. The
   longest call that overlapped the statement waited as long as it ran, no call
   failed, and the server counted no deadlock. A disk will be slower.
   That wait holds only when no older transaction holds `events`. The
   statement queues behind every transaction that has touched the table and
   stays open, and everything that touches `events` queues behind the
   statement. Measured in review behind a foreign transaction that had read
   `events` and stayed open for 6 s: the statement waited 5.3 s, and an INSERT
   that arrived behind it 4.3 s. Rule 11 weighs the same queue for version 7,
   and nothing bounds the wait: the short lock timeout BUILD.md records as an
   option would.

   MySQL declares it through a form that the catalog guards, the first version
   there that alters a table: the `ALTER TABLE … MODIFY … NOT NULL` is skipped
   only when `information_schema` calls the column NOT NULL, and is otherwise
   prepared and run, as an index is, so a column the catalog does not hold
   fails loudly. `MODIFY` restates the whole column, and a migrator
   that planned from a stale read replays every version that was pending when
   it read, so the bare statement replayed after a later version would put
   this declaration back over whatever that version made of the column. The
   guarded form acts on the one fact it is about, and a server case holds
   that: it leaves a later declaration alone and acts again only on a column
   made nullable. A rerun after a crash is the same replay, and the runner's
   generated crash cuts take the version in by themselves. InnoDB makes the
   change in place while other sessions read and write. Measured on a million
   events under the same traffic, with the server's default 128 MB buffer
   pool, for the statement as it ships: 1.05, 1.09 and 1.10 s with 64 B
   payloads (340 MB), against 1.18 s with nothing else running, and 2.50 and
   2.58 s with 1 KB (2 GB). Between 660 and 1,740 calls overlapped it, the
   longest took 17 and 114 ms, none failed, and a metadata lock was pending in
   at most 3 of 59 samples taken 40 ms apart.
   In place does not mean that nothing is rewritten: InnoDB rebuilds the whole
   table, where PostgreSQL's statement rewrites nothing. In review the table's
   id and its tablespace changed across the version in four runs of four. So the
   change costs by the byte, as libSQL's refused rebuild does, and needs free
   disk of about the table's size. While it rebuilds, InnoDB keeps other
   sessions' changes in an online log, 128 MB by default
   (`innodb_online_alter_log_max_size`), and past that limit the change fails
   with error 1799 and leaves the column nullable and the version at 9.
   Reproduced in review with this text and with the bare change alike: at the
   log's 64 KB minimum, and at the default under a synthetic flood of 1 KB
   inserts from several sessions. The traffic of the older build came nowhere
   near the limit.
   This is the first MySQL version that takes a table's metadata lock, so the
   queue PostgreSQL's paragraph describes exists here too, and reads join it.
   Measured in review behind an older transaction that had read `events`: a
   plain SELECT that arrived behind the pending change waited 2.9 s and an
   INSERT 4.2 s, and the server's `lock_wait_timeout` is a year by default.
   The named migration lock is held through the rebuild, and a migrator that
   cannot take it gives up after the executor's 30 seconds. Measured twice with
   that wait lowered to one second in a scratch copy, two migrators racing on a
   million events of 1 KB: the second gave up after 1.0 s with a store error
   that says it could not take the migration lock, the first finished its 2.5 to
   2.6 s rebuild, and a process that started afterwards migrated in 3 ms. So in
   a rolling deploy over a table whose rebuild outlasts 30 seconds, a process
   that starts more than those 30 seconds before the rebuild ends fails in
   `migrate()`, and starts cleanly once the first migrator is done. One that
   starts later waits for the lock and migrates. The index builds of versions 6,
   8 and 9 already had this shape.
   The statement asks for the change in place and with no lock
   (`ALGORITHM=INPLACE, LOCK=NONE`), and that clause carries the refusal of a
   NULL. Without it MySQL refuses the change over a row that holds NULL only
   under a strict `sql_mode`: outside one the bare change succeeds, stores an
   empty string where the NULL was and raises warning 1265, and a waiter would
   then read a delivered event whose payload is not JSON. The executor sets a
   strict mode on every connection it takes, but that is session state kept in
   another file, and a port in another language replays the version's text and
   not that setup. With the clause the text refuses by itself. Under a strict
   mode nothing changes: error 1138 over a row that holds NULL, success without
   one, through PREPARE as before. In a session with no strict mode the
   statement is refused with error 1846 whatever the rows hold, because MySQL
   cannot convert a NULL in place, and the row and the column stay as they
   were. The server can also no longer fall back in silence to a copying change
   that blocks writes. `store-mysql/test/migration.test.ts` holds both
   sessions: `migrate()` through the executor is refused with 1138, and the
   version's own statements over a session with no strict mode are refused with
   1846.

   libSQL cannot declare it. SQLite cannot add NOT NULL to a column that
   exists, and the rebuild that would declare it (a new table, a copy of every
   row, a drop and a rename in the version's one transaction) costs by the
   byte: measured on a million events on a disk, beside one worker of the older
   build on a connection of its own, 1.3 to 1.4 s with 64 B payloads, and 48
   and 56 s with 1 KB, where a row past about 1 KB spills to an overflow page
   and costs 4.7 KB. That rebuild doubled a 4.5 GB file, wrote 4.5 GB of
   write-ahead log, and a fifth to a third of the worker's calls failed. Few of
   them waited out the executor's five second busy timeout: the worker is one
   loop, and the 216 writes that failed in the first run do not fit inside its
   48.5 s at five seconds each. Measured in review beside a held lock, with the
   worker in a process of its own: the first write waited out the five seconds
   and failed with `database is locked`, the next got the lock when it was
   released and failed at its commit with `cannot commit transaction - SQL
   statements in progress`, and calls that began after the lock was free kept
   failing with that message within milliseconds, writes among them, until the
   first success 72 ms after the release. That defect is older than this version
   and PR3.15 fixed it (BUILD.md). A reader on a connection of its own was not
   measured. So version 10 is two triggers, `BEFORE INSERT` and `BEFORE UPDATE
   OF payload`, each `WHEN NEW.payload IS NULL` raising ABORT with SQLite's own
   words for a NOT NULL failure, and then `UPDATE events SET payload = payload
   WHERE payload IS NULL`, which is the constraint checking its own past: it
   touches only rows that hold NULL, and the update trigger installed two
   statements before it refuses each one. Measured on the same million events
   through the real `migrate()`: 90 ms with 64 B payloads and 428 ms with 1 KB
   with nothing else running, and 86 to 98 ms and 301 to 725 ms beside that
   worker, the 725 under a load average of 70. The worker's longest call that
   overlapped the version waited as long as it ran, and none of its calls
   failed. It is a scan and not a rewrite: its plan is one scan of `events`, the
   write-ahead log grew by 12 KB, which is the two triggers and the version's
   rows in `meta`, and the file did not grow.
   Those are warm figures: the table had just been written, so it was in the
   page cache. Rows of `events` are written once and rarely read again, so a
   real table is mostly cold, and the check is a full scan inside the version's
   write transaction, which holds SQLite's one writer lock for as long as the
   scan reads from disk. Measured on the same million events of 1 KB, a 4.47 GB
   file dropped from the page cache before each run with `posix_fadvise` and
   read back with `fincore` as 0 MB cached right before the timed call, under a
   load average of 20 to 22. The control is one run: `migrate()` took 14.9 s,
   and of the worker's calls that overlapped it 8 of 9 emits, 8 of 8 spawns and
   8 of 8 clock reads failed. At most three of those 24 can have waited out the
   five second busy timeout inside 14.9 s, and the rest are the defect above.
   The first review's own cold run took 12.2 s, and 3 of 685 writes failed. This
   is the failure the rebuild was refused for, far milder here, transient and
   loud, and it has a remedy that takes no write lock: run the finding query
   below first. It reads the same pages. Measured twice on the same cold file,
   the query took 14.8 s both times while 983 and 976 rounds of the worker's
   three calls ran beside it, the longest took 5 ms and none failed. `migrate()`
   then took 442 and 277 ms, the one emit that overlapped it waited 534 and 333
   ms, and no call failed. The scan reads the table's tree and not the overflow
   pages that hold most of a 1 KB payload, so it left 1.06 GB of the file
   cached.
   Nothing here was measured against a hosted libSQL server: not the code a
   trigger's refusal carries over the remote protocol, and not the scan under
   a hosted server's statement limits.
   A store case tries every form SQLite has for writing a column, eleven of
   them, the conflict clauses and both arms of an upsert among them, and each
   is refused with SQLITE_CONSTRAINT_TRIGGER, where a declared NOT NULL skips
   the two `OR IGNORE` forms in silence. What the triggers do not give: the
   catalog still calls the column nullable, so on this dialect nothing can hold
   the rule by a catalog read, which is why the shared case is behavioural, and
   a refusal carries the trigger's constraint code and not a declared NOT
   NULL's. The triggers read no table, so there is no statement inside them for
   a plan check to miss. What they cost a write: nothing that could
   be measured. 4,000 fresh emits a round through the real store, 8 rounds an
   arm, interleaved, in memory so that no commit hides it, took 1.73 to 1.91 ms
   an emit without them and 1.74 to 1.86 ms with them, medians 1.79 and 1.79.
   On a disk an emit takes 2.7 ms and rounds differ by more than a millisecond
   either way.

   A row that already holds NULL is a foreign writer's or tampering, because
   the port cannot write one. On every dialect it makes version 10 fail by that
   dialect's own refusal (SQLITE_CONSTRAINT_TRIGGER, SQLSTATE 23502, MySQL
   error 1138), which is the cause of the `PermanentStoreError` that `migrate()`
   rejects with: the store answered, and no retry changes the answer until the
   row is repaired. It leaves version 9, the column as it was and the row as it
   was. One case a dialect holds that through the real executor, and asserts
   the type. The rows are found with
   `SELECT queue, event_name FROM events WHERE payload IS NULL`. Give each the
   payload it should have held, or delete it, and migrate again. On libSQL run
   that query before every migration to version 10, whether or not a row is
   expected: it warms the pages the version's check reads, under no write lock
   (above). On MySQL, error 1846 from version 10 is not such a row. It has two
   causes, and its message tells them apart: a session with no strict
   `sql_mode`, which no session of the executor is (`cannot silently convert
   NULL values`), and a FULLTEXT index on `events`, which this schema does not
   ship and under which the bare change completed by a copy (`InnoDB presently
   supports one FULLTEXT index creation at a time`). Both leave the column and
   the rows as they were.

   A process of an older build runs against version 10 unchanged, because no
   statement of the engine writes that NULL, and a newer build on a database
   still at version 9 behaves as every build did before it. An older build that
   starts afterwards fails in `migrate()` with `SchemaMismatchError`, as after
   every migration.

**Refused-write contract (AB001 and AB002):** a refused worker write
(`complete`, `fail`, `reschedule`, `suspendRun`, `setCheckpoint`, `awaitEvent`,
`awaitTaskDone`, `deferLaunch`) reads its run's state only after the refusal
(`refusal-state`), so a write that wins pays for no refusal read. The one read a
winning `complete` or `fail` can pay is its run's task (`run-task`, §3.2), and
only in a store that did not activate the run. A store forgets a run it has
ended, so a repeat of that write reads the task again before its refusal. It
throws `RunCancelledError` (AB001)
when the task's cancellation ended the run and `LeaseLostError` (AB002)
otherwise, including when that read fails. `heartbeat` reports `held: false`
with `reason: 'cancelled'` or `reason: 'lease-lost'`, from the same read. A worker retrying `complete` after a lost
response treats `LeaseLostError` as possible-prior-success: verify via
`getTaskResult` and exit (verify-then-exit), never re-execute.

**Task-result contract:** `getTaskResult` reports only outcomes the engine
recorded. A completed task carries its payload, a failed or cancelled task
carries its reason, and no other state carries either. A row that contradicts
this, names an unknown state, or lacks an outcome column is refused with
`RangeError`, never returned. Outside the stores, every production reader of a
task outcome selects `TASK_RESULT_COLUMNS` and decodes the row through core's
`decodeTaskResult`, so a second read path cannot report a row the store refuses.
`scripts/outcome-lint.py` refuses any other spelling of those columns in a
production TypeScript source, with one exception: core's shared statements and
their column descriptor may name one as an object key, the column a statement
assigns or the descriptor lists. A property read, a selected column, and SQL
text are refused there too. The conformance harness reads raw task state as
its oracle, and the engine invariants report each rule a task row breaks as its
own condition.

**Event-wake disposition:** a wake (`wake_event`, `event_payload` and
`wake_step`) is CONSUMED by the transition that ends, without failing, the
pass that was handed it: `complete`, and `reschedule` and `suspendRun`, which
share one compare-and-set. A suspension ends a pass and keeps the attempt.
It is CARRIED to a failure successor (`fail` with a retry, the sweep's
claim-timeout, §3.8.2) and to a revival (`retryTask`), because the pass that
was handed it failed. That pass stored the wake's answer before its task
function ran (§3.2), unless it ended before the store took it. A pass that is
handed the wake again stores nothing where the answer is stored. It is PRESERVED where no pass ended: by the
rolling-deploy deferral (`deferLaunch`, §3.2: a worker that cannot dispatch
the task consumes nothing) and by the sweep's reopen of a lost launch (no
worker started).
The claim after a consuming transition hands its worker no wake. The store
clears the columns whether or not the worker recorded the wake's answer, and
it cannot tell whether the pass did, so the worker owes it that: the answer is
a checkpoint before the task function runs (§3.2), and every transition that
consumes the wake comes after. `specs/Scheduler.tla` states the disposition as four
action properties: `WakeConsumedByItsPass` for the consumed arm,
`SuccessorCarriesWake` for the carried arm, and for the preserved arm
`PayloadAuthority` (the payload) and `WakeEventAuthority` (the event, which
is all a timeout's wake has). The conformance cases under "a wake is consumed
by the transition that ends the pass it was handed to" hold the consumed and
the preserved arms on every dialect.

**Structural enforcement (the mechanisms behind the rules).** The contract
rules above started as review checklist items; each now has a mechanism
that makes its bug class unwritable or machine-caught, so compliance does
not depend on careful reading:

- *Eligibility fragments* (`store-*/src/fragments.ts`): what "live",
  "cancellation due", "sole live run", and "eligible to proceed" mean is
  spelled once per dialect; every door composes the fragments, and a lint in
  the verify gate fails any store source containing an eligibility comparison
  or raw state list elsewhere. A door cannot carry a stale copy of a predicate
  it cannot spell. Claim has one `candidateEligibility` composition—live task,
  sole live run, and unambiguous wait—inserted into both state legs before
  their per-leg limits. Shared conformance pins bounded progress; the libSQL
  query-plan suite records the shipped CAS rather than a hand-written stand-in
  and pins its indexed scans and sibling probes.
- *Opaque launch outcomes* (`core/launch.ts`): a launcher's report has no
  readable fields; the only affordance is `LaunchOutcome.reconcile`, which
  owns parsing, exact `(runId, claimToken)` identity checking, and the single
  advisory-expiry door. A mismatched or tokenless ending makes no write.
  Authentication is a module-private WeakMap, not `instanceof`, an instance
  field, or a TypeScript-private class property. Construction snapshots each
  untrusted ending field exactly once inside a non-throwing guard, validates
  the complete payload, and copies it; forged prototypes, throwing/changing
  getters, and malformed payloads become `launch-failed`. Trusting a report's
  content is a compile error, not a review catch.
- *The generated fault matrix* (`conformance/src/fault-matrix.ts`): every
  batch label, harvested from source by the same script that checks the
  spec ledger, is classified write/read/exempt — a new label fails the
  build until classified, and classification enrolls it against
  crash-before, crash-after, and duplicated-request faults automatically,
  with invariants, the claim QUANTITY bound, and a post-fault progress
  probe asserted. Cap-edge seeds use a non-first claim generation, and when
  the trace shows their transition reached the database the matrix requires
  the exact task/run post-state — observing a label without crossing its
  seeded edge is not coverage. Fault coverage is enumerated, never curated.
  Dialects enter through the central fixture registry and one
  `storeConformance` umbrella, which always enrolls scheduler, fault, poison,
  timestamp-boundary, generated wake-witness, and schema/admin behavior; a
  backend cannot select only the cheaper sub-suites. The schema/admin surface
  starts from both current and genuinely uninitialized fixtures, injects the
  dialect's real admin over hostile result/error executors, and executes the
  dialect's catalog statements through the fixture's real raw executor.
- *The self-concurrency surface* (`conformance/src/self-concurrency.ts`): every
  call of the store's two ports raced against copies of itself, on every
  dialect. A call that is safe alone can be unsafe beside itself under a
  server's locking. Two such defects were found by hand, a migrator that read a
  concurrent bootstrap half done and driver heartbeats that deadlocked on each
  other's rows, and each got a case for its one transition, so the class stayed
  open. The contests are generated from two tables typed by `SchedulerStore`
  and `StoreAdmin`, `migrate()` included, so a port method without an entry,
  or with an entry that holds no state, does not compile. An entry arranges a
  state in which its call is legal. The contest runs four copies one at a time
  and then four at once, from the same state on two fixtures of one seed, with
  a connection opened for each copy before the race, because a handshake inside
  it puts the copies one after another. It holds that the race answered what
  this build's own serial order answered, left the rows it left, violated no
  invariant, met no outage, and met no deadlock victim (§3.2, the executors'
  deadlock count). That serial order is the only oracle. The contract is not
  consulted, so an answer that is wrong in both orders passes: a review made
  libSQL's `cancelTask` answer true every time, and its contest stayed green.
  The scheduler suite's own cases hold the answers. Ids and tokens drawn during
  the contest are set aside, because which copy wins is not decided. That also
  sets aside a link between two rows the contest itself wrote, which the
  invariant checkers hold, because they read the rows as they are. A contest in
  which no copy answers anything and nothing the store holds changes fails.
  That floor reads the six tables, the schema version and the engine's clock,
  because nine calls of the ports answer nothing when they succeed. A claim may
  come back short of what is due, so the claimers' contest holds that no run is
  claimed twice and that one more claimer can take what the others did not, and
  not how the runs were split. With the heartbeat's fix reverted the surface
  fails 10 runs of 10 on MySQL. It does not reach the migrator's race: with
  that fix reverted
  it passed 300 rounds at four migrators and 200 at eight on PostgreSQL, and
  150 each on MySQL and libSQL with their own fixes reverted. Ordering that
  race takes a lock held inside one server, which
  `postgres-bootstrap-window.test.ts` does for PostgreSQL and a shared surface
  cannot. A race cannot own a mutation's verdict, so the surface owns none.
  The property held is each call beside ITSELF. The wider one, that a call is
  safe beside its neighbours, is not held here. Both lock-order inversions
  found on PostgreSQL were pairs of different calls, a cancel beside a child's
  `complete` and a cancel beside a worker write that ends nothing, and
  `postgres-lock-order.test.ts` holds those two by holding the window open
  inside the server, under a registered mutation. Other pairs of different
  calls stay with the fuzz and the fault matrix. On libSQL two calls interleave
  only between batches, because one connection runs a batch to its end.
  Measured there: in 25 of the 38<!-- count: self-concurrency-contests --> contests every copy sends one batch, so both
  orders send the same batches in the same order, and on libSQL those contests
  can fail only on an invariant, an outage or the idle floor, and never on a
  race. In 10 the only second batch is a loser's read of why it was refused.
  In three a writer sends several batches, and a race can change the outcome:
  `sweep`, `awaitTaskDone` of a child that has not ended, and `migrate`. The
  surface costs 1.8 s of test time on libSQL, 6.6 s on PostgreSQL and 6.0 s on
  MySQL on a shared machine, and 1.8, 8.5 and 7.1 s at a load average of 45 to
  58, about half of it the two fixtures each contest migrates. CI's `verify`
  job, which runs the libSQL and PostgreSQL legs, took 1,482 s on this work's
  first head, with the surface in it. Against the rule for that job's 90 minute
  limit the figure is a recorded 1,767 s, the slowest run the PR3.13 entry
  records, plus a projected 21 s, which is twice the larger local figure: three
  times 1,788 s is 5,364 s of the limit's 5,400.
- *The invariant condition inventory and poison matrix*
  (`conformance/src/invariants.ts`, `poison-matrix.ts`): invariant evidence is
  one dialect-neutral read batch whose result cardinality is exact and every
  slot/column is validated; a missing or malformed result is an error, never
  an empty table. The poison snapshot's one closed descriptor owns all six
  protocol/bookkeeping table names, their stable order, and every required
  identity/ownership column. A row missing an authority column is rejected
  before keys are constructed. Dialect adapters expose exact integers as
  safe numbers or bigint, which the evaluator compares canonically without a
  lossy Number conversion. For invalid native representations, the fixture
  prepares a nonempty dialect statement and a narrow native-error classifier;
  the shared runner alone executes the attempt through the raw executor. A
  permissive store must verify the injection, while a strict schema receives
  `structurally-rejected` credit only after an observed attempted write raises
  the classified error. A fixture cannot return evidence by assertion.
  TypeScript evaluates
  one of 116<!-- count: engine-invariant-conditions --> typed condition IDs for every semantic arm. The eight<!-- count: durable-counter-fields --> durable
  counters and 23<!-- count: temporal-fields --> temporal fields are decoded totally through core's
  bounded decoder: a non-integer storage representation and an exact-but-
  out-of-range value emit distinct typed findings and suppress dependent
  arithmetic instead of aborting the invariant pass. Run→task existence and
  queue ownership are checked explicitly. One frozen temporal inventory covers
  all 23<!-- count: temporal-fields --> `_ms` fields across tasks, runs, checkpoints, events, waits, and
  drivers, derives the public condition/witness identity from the nominal
  `table.column` bounds identity, records each field's epoch/duration kind and
  exact nullability, and
  generates both temporal conditions, the six-table snapshot projection, and
  three witnesses per field: invalid storage, one below the lower bound, and
  one above the upper bound. The shared schema/admin surface discovers every
  native integer column across those tables and compares the exact
  field/64-bit-width/nullability vector to the union of eight<!-- count: durable-counter-fields --> counter
  descriptors and 23<!-- count: temporal-fields --> temporal descriptors: all 31<!-- count: durable-integers --> durable integers are
  enrolled without relying on a name suffix. Catalog SQL remains
  dialect-owned—libSQL projects real `PRAGMA table_info` rows—but the shared
  runner executes, validates, and compares the evidence.
  Snapshot results are assembled by each projection's declared table key,
  never by a second hard-coded positional table list. One identifier inventory,
  `IDENTIFIER_COLUMNS`, names every column of those tables that holds a durable
  identifier (§3.4 rule 10): it selects them into the snapshot, the `identifier/over-width`
  condition reads each, one checker case plants a name past the width in
  every one, and a test holds every VARCHAR column of MySQL's schema, by name
  and width, to that inventory or to a short named list of bounded columns
  that are not identifiers. The test's reader refuses a migration statement
  that types a VARCHAR column it did not read.
  Generated just-over-bound witnesses, along with the ownership witnesses,
  keep the poison matrix complete. The poison surface crosses the 22<!-- count: poison-write-labels --> classified
  write labels with 147<!-- count: poison-witnesses --> corrupt-state witnesses covering that exact
  condition inventory: 3,234<!-- count: poison-cells --> generated cells,
  plus two inventory cases. Every injectable witness invokes its label; a
  strict dialect may instead produce an observed `structurally-rejected`
  attempt before invocation, the stronger result that the forbidden pre-state
  is unwritable. Each invoked
  cell freezes structured tuple keys for a protected pre-operation population
  across every protocol/bookkeeping table, permits new rows only through
  explicit complete ownership tuples, and rejects writes outside before-state
  authority, new violations, live-run amplification, and worsening hidden
  behind the same condition and structured subject. Severity is exact numeric evidence,
  including absolute wait-deadline divergence and the span of instants under
  one provenance seed.
  A label proves progress only when a semantically healthy transition wins
  and its individual store call produces a durable delta in the exact
  six-table snapshot. State change, not SQL spelling or returned row count, is
  the property: dialect DML beginning with a CTE counts, while SELECT rows and
  no-op DML do not. The `cardinality/two-live-runs` claim witness is already
  due, and exact behavioral mutations remove the sole-live guard from the
  candidate CAS and receipt tail, so that generated cell cannot be satisfied
  solely by an unrelated healthy delta or a stale same-token receipt. A
  separate post-claim/pre-activate regression and exact mutation attack the
  activation door; the generated `activate × two-pending-runs` cell alone
  cannot prove that temporal placement because its target is not claimed.
  Emit's one atomic exception is keyed to condition
  `wait/fired-event` and the exact structured poisoned-run component; display
  names cannot widen it. Counting names, delimiter-joining keys or findings,
  observing that a label was called, or deriving authority from the
  after-state are prohibited proxies. Sixteen adversarial oracle meta-tests
  attack these distinctions.
  An ambient cell does not require a refusal, so it holds a guard only where
  the unguarded write leaves something its oracle objects to. With the failure
  batch's accounting guard removed, five ambient cells of `fail` and
  `fail-rollback` fail, by the findings the failure leaves behind. For the
  claim receipt's admission the unguarded write left nothing. Measured: with
  the poisoned run seeded as a claim no activation had reached, all 292 ambient
  `activate` and `defer-launch` cells passed, and stayed green with the claim
  receipt's relaunch bound, its sole-live-run guard, or its accounting guard
  removed. A targeted cell holds a guard whatever the write leaves behind,
  because its oracle requires the poison's rows unchanged and the poison not
  returned. A targeted cell seeds the poisoned task in a lifecycle profile and
  crosses it with every counter boundary and relational target that the arm's
  classification calls targetable. There are two kinds of arm. An arm that
  scans for its target, `claim` and the two lease sweeps, makes one call, in
  which the poison sorts first and the healthy trigger must win. An arm that
  names its target, `activate`, `defer-launch`, `retry-task`, `fail` and
  `fail-rollback`, makes two: the call on the poison must be refused, and the
  healthy trigger wins a call of its own. Its profile is the state in which its
  label acts on a target with nothing corrupt, so that the corruption, and not
  the label's state condition, is what refuses: a claim under a live lease that
  no activation has reached, a task that failed for good with budget left, an
  activated claim whose task has a registered step started, and the same claim
  inside the rolling-back phase. A control for each such profile makes the same
  call with nothing corrupt, requires it to act, and pins where it leaves the
  task. That is what makes a targeted refusal the corruption's and not the
  profile's. The control runs the profile's own seed. Sixteen of the 48 new
  cells move that seed by companions, and for fourteen of them the companions
  make sense only beside the corrupt value, so no control can show the call
  acting there. Those cells are held by failing when their guard is removed,
  which one of them shows under a registered mutation and the others showed
  under guards removed by hand. The control of `fail` on a started step is how
  the matrix reaches the rollback pass. The pass's own integer guard, that the
  budget its batch writes fits, is reached by no corrupt pre-state, because the
  failure's compare-and-set vouches for the run's ordinal, the task's counters
  and their relation first, so the two saga cases that hold it on valid,
  extreme states keep it. 98 target cases and 83 declared unreachable targets
  are pinned, each unreachable one with its reason. One registered mutation for
  each profile of an arm that names its target removes a guard its cells reach,
  and one generated cell of the profile owns it. The profiles reach counters
  and the relations between them. The claim receipt's guards that are not
  counters, the sole live run, the stored retry strategy and headers, and the
  lease, have no targeted witness on any arm (BUILD.md, PR3.2c).
- *The stale-token column* (`conformance/src/stale-token-column.ts`): a worker
  write is fenced on the claim its caller presents (rules 4 and 5), and each
  compare-and-set composes that comparison by its own choice. The rules that
  read a batch read the fences between its statements, not which binds a
  statement compares, so a statement that leaves the token out passes them.
  Stale-caller tests were written by hand, one operation at a time, and
  `failRollback` had none: with its token comparison removed a stale caller
  ended a saga while the whole libSQL conformance file stayed green. The
  column generates the cases. It calls the poison matrix's `invoke` for every
  write label, over every shape of target `invoke` tells apart, on a store
  that records the call, and it enrolls a call exactly when the call carries
  the target's claim token or generation. A new label that presents a claim
  gets its case unlisted, and a label that presents none cannot be listed.
  Thirteen calls are enrolled. Activate and defer-launch present the token
  and the generation of a claim receipt. Heartbeat, reschedule, suspend,
  await-event, record-task-done, complete, fail, fail-rollback,
  expire-lease-now, set-checkpoint, and the spawn of a child present the
  token. `claim` presents a token of its own making and no claim it must
  hold, so it is outside. A case seeds the call's healthy target from the
  poison matrix's own seeds, makes the call as callers that do not hold the
  claim, and requires the port's lost-lease answer and six unchanged tables.
  The answer is `LeaseLostError`, or, where the method answers in band,
  `null` from `activate`, `false` from `expireLeaseNow`, and a lease reported
  lost from `heartbeat`. Then the same call under the claim itself must win.
  That is what makes a refusal the lease's: with `fail-rollback` seeded
  outside the rolling-back phase, the refusal and the unchanged rows held with
  the token unfenced, and the case failed only at the holder's call. The
  stale callers are chosen against what a statement can spell. The statement
  grammar is closed over node kinds and lists one function, `coalesce`, so a
  comparison that folds the token's case or reads part of it through a
  function cannot be written: a call of `lower` is refused when the batch is
  built. The grammar holds no list of operators, so an ordering comparison
  and a pattern match can both be written. An ordering comparison admits
  every value on one side of the claim's: with `<=` in place of `=` in the
  shared claim predicate, a column that presented two arbitrary tokens stayed
  green. So the token is presented with its last character dropped and with
  one added. A pattern match reads the caller's token as a pattern: with
  `like` in place of `=` the batch builds, and a column with no pattern
  among its callers stayed green, 17 of 17, on all three dialects. So the
  token is also presented as `%`, which matches every token, with its last
  character as `_`, and in upper case, which SQLite's `like` folds. A
  registered mutation makes that edit, and the `complete` case owns it.
  Beside these stands the token of another live claim in the queue, which a
  comparison that asks whether any run holds the token would admit. A
  receipt's generation is presented from the claim before and from a claim
  not yet made. The lease sweeps present no token and act on the claim their
  scan read (the shared statements, above). Their two cases seed a run at its
  second claim and run the sweep over a scan that reports the claim before,
  which is what a real stale scan reads, because the run was claimed again
  after it, and then over a scan that reports a claim not yet made. Each
  must sweep nothing and move no row, and then the honest sweep must act.
  With `>=` in place of `=` in the sweeps' shared predicate, which admits
  exactly the real case, a column that presented only the later scan stayed
  green. A typed record asks every `sweep:` label whether its scan hands it
  a generation, and each case checks that answer against the scan the store
  sends. Twenty registered mutations hold the column to this. Fifteen remove
  the token comparison from a statement a call sends, one for each call and
  one more for each server store's own `expire-lease-now` text. Two remove a
  receipt's generation, two remove a sweep's scanned generation, and one
  weakens the shared claim predicate to a pattern match. Each is owned by
  the case of its call, and the enrollment case holds the marker tables
  to the derived column, so a call that joins the column fails there until
  its mutation is registered. What the column cannot see, written and run. It
  sees the calls `invoke` makes. The spawn of a child was the one token-taking
  call `invoke` did not make: with the parent's token comparison removed from
  the spawn statement alone, the column without that call passed 16 of 16
  while a hand-written case failed. `invoke` now makes that call, and an
  inventory of target shapes, whose type asks every optional field of a target
  for its shape, shows the column a new optional field. That is all the
  inventory sees. The column finds a claim by the probes it places in a
  target's `token` and `claimGen`, so a claim that reaches a call through a
  branch on a required field's value, or through another field of the
  target, arrives unseen, and so does a token-taking argument that `invoke`
  never passes. It makes
  each call once, with one set of arguments, from one seed: the immediate
  chain, a `reschedule` with no delay, shares the park's statement and keeps
  its hand-written case, and so does a `fail` that asks for a retry. It
  samples the callers and does not prove equality: with the token compared
  against a list that holds it and one token the column does not present,
  every case passes. The lost-launch case reaches the sweep's reopen and not
  its cap, so the cap's statement alone can lose its generation comparison
  with every case green. The column costs about 0.5 s of test time on libSQL,
  about 1.4 s on PostgreSQL and about 1.3 s on MySQL, on a shared machine.
- *The executor error surface* (`conformance/src/executor-errors.ts`): what an
  executor throws, by kind, through each fixture's real executor, with
  statements all three dialects read alike (§3.2). One refused write for each
  kind of constraint the `tasks` table declares on every dialect, a primary
  key, the unique index of an idempotency key, a NOT NULL column and the CHECK
  on a task's state, is a `PermanentStoreError` and writes nothing. NOT NULL is
  broken both ways, by a NULL that is written and by a column that is left
  out. The kinds are generated from one table, because a dialect can file one
  kind, or one way of breaking it, apart from the rest: MySQL answers a broken
  CHECK constraint and a column left out under its general state, and an
  executor case on a fake driver is fed only the codes its author listed. On
  MySQL that gap is closed at its source: one real-server case reads the
  server's own list, `performance_schema.events_errors_summary_global_by_error`,
  which names each of the 1,776 numbers a client can be sent with its
  SQLSTATE, and asks the executor's classifier about every number whose name
  says one of three things, 138 and 49 of them at MySQL 8.4.11 for the first
  two. A number whose
  name says a limit must not be typed permanent, whatever class it is filed
  under, and whether the class or the list kept by hand types it, unless a
  table says why no retry lifts it. Outside classes 22, 23 and 42, a number
  whose name says a constraint, a default, a truncation or a bad value must be
  typed permanent, or match exactly one written reason. A reason that explains
  nothing fails it too, and so does a server version that adds such a number.
  The third rule: a number whose name says the account was refused, by one of
  the words DENIED, NOT_PRIVILEGED, PRIVILEGE, NEED_SUPER, NO_PERMISSION,
  ACCOUNT_HAS_BEEN_LOCKED and MUST_CHANGE_PASSWORD, 32 numbers on the server it
  was written against, must be typed `StoreAccessRefusedError`, or match exactly
  one written reason, and no number outside that selection may be typed so.
  The 23 it types are written out in the case, so a number dropped from the
  executor's list fails it by that number, and nine are left with a reason: a
  KILL of another account's thread, three refusals of a GRANT for what the
  GRANT names, and five of a replication channel's own account. Its limit is
  the same as the other two rules': a refusal of the account whose name uses
  none of those words passes unseen. One such was left on purpose: 1129, a host
  blocked after too many connection errors, is a limit that the server's
  administrator lifts, and it stays an outage.
  Where a reason rests on what the store's schema lacks, a view, an
  auto-increment or a temporal column, a functional index or a stored program,
  the same file reads that from a migrated database. A reason about which
  statements the store sends is held by nothing. Its limits are what a name
  can say: a number whose name does not say what it means, and a name the two
  patterns do not match, as 1040, the server's limit on connections, pass it
  unseen. PostgreSQL has no such catalog, so its map is held by its SQLSTATE
  classes alone, which the standard defines. A batch sent after the executor
  closed is a `StoreUnavailableError`.
  One case holds a store's refusal of a credential to
  `StoreAccessRefusedError` on each dialect, with the batch's label in the
  message and the driver's error as the cause, for a read, for a write and for
  a call of the port, and holds that the tables keep what they held. Every
  fixture offers the surface for it: the dialect's real executor, opened once
  for each way the fixture can have its store refuse a credential. A server
  opens the fixture's own database under a password that is not the account's.
  A libSQL fixture is a database file, which takes no credential, and no libSQL
  server runs in a test, so it points the real client at a loopback HTTP server
  that it starts and stops, once for 401 and once for 403. A second case holds
  a credential the store accepts, which may read and may not write: the role
  is answered its read and refused its write, through the executor and through
  `spawn`. It needs a role, so it runs on PostgreSQL and MySQL, whose fixtures
  make a role of their own, and checks nothing on libSQL, because a file has no
  role. Each store's own file pins the codes. On a real PostgreSQL and MySQL
  server: a wrong password, a role that may not log in and a locked account,
  and the role that may only read, refused with 42501 on PostgreSQL and 1142
  on MySQL. PostgreSQL's file also holds three answers as recorded boundaries
  and not as promises (§3.2): a URL with no password is an outage whose cause
  is a plain error with no code. A role with no USAGE on the schema is
  answered 42P01, typed a database never initialized on the version read and
  a schema mismatch on another read, and refused with 42501 only where the
  statement names the schema. And a migrate under that role is refused its
  first write with 3F000, or, where its search path also names a schema it
  may create in, builds the tables a second time there. A change that types
  one of them changes its case. Each server fixture drops, at its close,
  every role or account it made, and a case holds that for a reader its case
  never closed. For libSQL, what the real client throws for each status a loopback
  server answers: 401 and 403 are the access refusal, 400, 404, 429, 500 and
  503 an outage, a refused WebSocket upgrade an outage, and a 401 is the
  access refusal whatever text the server sends beside it (§3.2). One more
  case sends a 401 and a 403 under a table of bodies and content types, one
  for every way the client reads an answer that is no success: no body, plain
  text, a page, and JSON with an `error` member, with a `message` member, with
  the wording of a missing version table or of a schema fault or the code of a
  broken constraint as its message, null, cut short, and empty. Each is the
  access refusal with its status, for the version read and for another read.
  More cases hold what the executor's `fetch` leaves alone. A statement
  error a server answers with status 200 in the wording of a missing version
  table is still a database that was never initialized. An answer of any
  other status reaches the client as it came, so the client still reads the
  code a server sends in a JSON body. The `fetch`, called by itself, hands a
  401 and a 403 under `application/json` on with the status and the bytes of
  the body under `application/octet-stream`, hands one under another content
  type on as it came, and neither throws nor waits when the body is cut short
  or never ends. Against a server that writes raw bytes, a 401 is the access
  refusal whatever reason phrase comes with the status, a control character
  and a byte past ASCII among them, and when its body is cut short. A 403
  whose body never ends is the access refusal without a wait. And a 403 sent
  with 300 kB, as a page or as JSON, has a message under 1,000 characters.
  A request still goes out through the `fetch` the runtime had when the
  module loaded, after a process has put another in the global's place.
  One case holds the class of these, and it is the mechanism that holds the
  `fetch` to the one answer it is for. It generates answers: every status of
  the cases above with every entry of the table of bodies, and with each
  transport shape (four reason phrases, a body cut short, a body that never
  ends) under every content type of the table. For each it compares a client
  the executor opened with a client that has no `fetch` of the executor's.
  The two must give the same type, status and message, except for a 401 and
  a 403 under exactly `application/json`, which must be the access refusal
  with the status. That exception is one condition written once in the case,
  and the case asserts how many answers it compared and how many it excepted,
  so a generator that draws nothing fails. When the client is upgraded, the
  case over the table of bodies fails if the new client loses the status
  under another content type the table draws, and this case fails if a change
  made to the `fetch` for it reaches an answer outside the one condition.
  What neither sees is a shape no generator draws: a `fetch` that read the
  body under `text/xml` alone would pass both.
  One case holds that a failed batch is reported once and its executor serves
  the next call (§3.2). Twelve write batches in a row fail INSIDE, the first
  statement a write and the second a broken primary key, which is more than
  either server pool holds connections, so an executor that lost a connection
  to every failed batch would stop answering there. Then a read finds nothing
  written and a write is answered, on the same executor. On libSQL the
  fixture's database is in memory and a broken constraint halts its statement,
  so there the case passes with the executor's recovery or without it: the
  lock wait, the path that breaks a connection, is held by the libSQL store's
  own cases on a file (§3.2). Run by hand against
  an executor that fails the call after a failed batch, the case fails by
  name, and so do the five constraint cases, whose read of what was written is
  such a call: they held a read behind a failed batch of one statement, and
  nothing held a write, a failure inside a longer batch, or a pool.
  A second case holds the same after the failure that breaks a libSQL
  connection: a write batch gives up waiting for a lock another connection holds
  on the task's row, and then a read while the lock is still held and a write
  once it is free are answered on the same executor. The fixture offers a
  surface for it: an executor a second connection can reach, which on libSQL is
  a database FILE of its own, because an in-memory database has no second
  connection, a hold on the row's write lock from a connection of its own, and
  the dialect's statements that shorten the executor's wait, libSQL's busy
  timeout, sent before the batch because libSQL waits for its lock at the
  batch's BEGIN, and PostgreSQL's `SET LOCAL lock_timeout` and MySQL's `SET
  SESSION innodb_lock_wait_timeout`, sent inside it. Run against the base
  executor with its files copied in, the case fails by name on libSQL and passes
  on the two servers. On a server it holds one row lock of its own fixture for
  about 0.1 s on PostgreSQL and 1 s on MySQL, under a lock limit scoped to the
  batch's transaction or to the fixture's session.
  Two write batches that update the same two rows in opposite orders, started
  together on connections that are already open, are both answered with each
  update applied once: PostgreSQL and MySQL make one of them a deadlock victim
  and run it again, and libSQL runs one after the other. The case does not
  require that a deadlock happened, because libSQL cannot have one and a server
  need not. Measured over five fresh fixtures on each dialect, PostgreSQL ran a
  victim again in four, MySQL in five, and libSQL in none, and the case takes
  about a second on PostgreSQL, which waits its `deadlock_timeout` before it
  looks for a deadlock. A syntax error is not in the surface,
  because libSQL types it differently by design. The self-concurrency surface
  books a permanent store error with the outages, so a port call that breaks a
  constraint fails its contest in either order, as it did while that error was
  typed an outage.
- *Timestamp-domain construction and consumption* (`core/src/validate.ts`,
  `store-*/src/fragments.ts`, and the mandatory timestamp conformance surface):
  the 23<!-- count: temporal-fields -->-field inventory above is the sole persisted temporal representation.
  Fixed-field fragments own due/not-due comparisons, and one
  `epochAdditionFits` constructor owns derived-epoch headroom. Each delta
  expression appears exactly once in the generated predicate, so an anonymous
  SQL placeholder consumes one argument rather than being duplicated by a
  textual helper. The conformance registry enrolls the timestamp surface as a
  peer of scheduler, fault, poison, and wake-witness coverage; nesting it
  inside another suite is not enrollment. Fourteen exact-ceiling/overflow
  pairs, bounded-discovery and post-scan interpositions, all four next-wake
  sources, direct copy/compare consumers, fake-clock inputs, terminal-arm
  controls, rounded-duration parity, and driver-cleanup atomicity pin the
  contract independently of the global invariant.
- *The operator-reads surface* (`conformance/src/operator-reads.ts`, and
  `operator-queue-reads.ts` for the reads of a queue): the operator's reads (§3.11) on each
  dialect. Core holds their one implementation, so the surface holds what a
  dialect can still get wrong: the rows its statements answer with, the kind of value its
  driver hands back for a count or an instant, and what its schema lets a column hold.
  Every seeded state is built by driving the engine under the test clock, and its expected
  answer is written out from what the scenario did, with no value read back from the
  database. The same expected answer is compared on every dialect, so the dialects agree
  with each other because each agrees with it. One state no engine path reaches, a
  completed row with no payload, is built with fixture SQL and named so. Each case also
  holds that every count and instant is a JavaScript number, that the read sent one
  snapshot batch and the test clock's batch in read mode and changed no row, and that the
  outcome is the one `getTaskResult` answers with, a refusal included. The corrupt cases are
  generated from core's bounds: for every persisted integer of the four tables the reads
  select from, a value below its bounds, a negative one and one past them is planted, then
  a fraction and text through the storage-corruption door, which a strict column refuses.
  A field the reads consume must be listed as corrupt and read as null with nothing else
  changed, a field they do not consume must change nothing, and a field the surface names
  as neither fails its inventory. One registered mutation deletes each field's guard, and
  that field's case owns it. A second generated case for each of those integers sets its
  column to NULL: the column's schema decides whether the value is stored at all, and the
  surface names for itself the one column whose rows never hold one, where the read must
  list it, so the case does not ask core's reader what to expect. Other
  cases hold the read by key, an event's state with an instant that is out of bounds or
  NULL, the order of waits and events by code point under names that a linguistic collation
  and a comparison of UTF-16 code units each order otherwise,
  that no params, headers, event payload, run result or checkpoint state is selected, and
  the refusal of every string place before anything is sent. It reads what the seeds reach:
  a corrupt value in a row of `checkpoints` reaches the facts only through a store's saga
  fragments, and no case plants one.
- *The retention surface* (`conformance/src/retention.ts`): what the purge of §3.12 will
  rely on, held on each dialect before any store can delete. The stamp cases are generated
  from the shapes the SQL corpus declares for the terminal batch labels.
  `corpus/labels.json` gives each label the distinct statement lists it compiles to, and the
  corpus test holds that file to what every store compiles. A label is not a path: `fail`
  ends a task through one statement when no retry is asked, and through another when a retry
  is asked and the budget refuses it, and each is a shape of its own. For each shape the
  surface lists the ways a task is ended through it. They are written by hand, because
  reaching a batch takes a scenario, and a case fails by name when a shape the corpus
  declares has none: no entry, or an entry that lists no path, which the type of the list
  refuses as well. In each stamp case a task is made ready at one instant and ended at a
  later one. The batch sent must be the shape the case is listed under: its statements are
  compared, text for text and bind count for bind count, with the variant the dialect's
  committed corpus holds under that name. The ended row
  must name the statement the case names as the one that wrote it, `tasks.fence_at_ms` must
  read the ending instant, and so must the instant of the completion event, and the rows
  must pass `engineHistoryViolations`. This does not hold everything: core marks each
  statement that can end a task and does not export the mark, so a shape that held two such
  statements would pass with one of them never run, and a second path through one statement
  is held only where it is listed. For each write label and each terminal state, with the
  cells generated from `MATRIX_WRITE_LABELS` and `TERMINAL_STATES`, the engine ends the
  poison matrix's seeded task, and a second task whose completion event is then deleted, as
  a build older than the event leaves one. The clock moves on five seconds, and the label is
  invoked on the seeded task and then on a healthy trigger, whose `record-task-done` call
  records the second task's outcome, and the cell reads that the outcome stands recorded
  after that call and after no other label's. The label's batch must cross the executor on
  the first call, and that call may be refused only with one of the store's two
  refusals of a claim that is gone. A label that names a task is called there with the
  ended task's coordinates. A sweep names no task: its first call sweeps the queue the
  ended task stands in, and its batch names the cell's trigger and nothing of the ended
  task. The label's batch must change durable state in one of
  the two calls, the call on the healthy trigger must not throw, and every task that had
  ended must read the state and the stamp it read before. The one exception is a failed task
  that `retry-task` revives, whose stamp must read the instant of the revival. The call
  shape "of a child" runs over an ended task too: a parent's replayed spawn finds a child
  that has ended by its reserved key, and must answer with that child, create nothing, and
  leave the child's stamp where its ending put it. Three more cases write by hand the rows a
  wrong purge would leave, with nothing else wrong: a task row with no run, the spawn memo
  of a live task whose child is gone, and a wait on the completion event of a task that is
  gone with its event. `engineHistoryViolations` must answer each with its one finding. A
  case nobody has seen fail holds nothing, so `conformance/test/retention-reds.test.ts` runs
  every stamp case and every cell on libSQL over a store bent to do what the case forbids.
  With core's generated update writing NULL for the instant, all eleven stamp cases fail by
  their own assertion, and seven of them read a NULL ending stamp. The other four still read
  the ending instant, because `complete`'s task mirror and the cancel compare-and-set take
  the instant another way: `complete`'s case fails on the stamp its task carried before the
  ending, and the three cancellation cases on a run row whose provenance pair the plant
  broke. For those four the bent-store cases are what hold the ending stamp. Two registered
  mutations own the plant, one over every generated update and one over the `task-terminal`
  statement alone, and the case of `fail` with a retry asked at the attempt cap owns both. A
  statement that writes a task row and leaves the instant out is refused earlier, when its
  batch is built (§3.4 rule 8).
- *The counts of this document* (`conformance/test/design-counts.test.ts`): a
  count stated here for a property the code pins carries a marker straight
  after the number, an HTML comment that names the property, and the test
  compares the number, written in digits or as a word, with the value the code
  exports: the poison matrix's conditions, write labels, witnesses and cells,
  the durable counter and temporal fields, the port's string places, the
  self-concurrency contests, and the identifier width with the UTF-16 units and
  UTF-8 bytes it allows. A number that differs, a marker that names no pinned
  count, and a pinned count that has no marker left each fail it by name. It
  holds a count only where a marker stands, so a new count of a pinned
  property takes a marker and an entry in the test's table, and a count that
  no constant pins, such as a measurement, stays unmarked.
- *Attributable mutation verdicts* (`scripts/mutation-probe.py`): every
  mutation names the exact behavioral or construction assertion that must
  kill it — test file, full test name, and marker in its failure. Compilation
  or bind failure, a different assertion, any suite-level error, malformed or
  internally contradictory structured output, process/report disagreement,
  or any other wrong path receives no credit. A marker matches only the
  structured failure diagnostic's first line: bare, `Error: <marker>`, exact
  `AssertionError: <marker>`, or `AssertionError: <marker>: …`; its appearance
  later in rendered assertion source is not evidence. One mutation condition
  has one decisive assertion owner: broader controls may remain in the test,
  and that owner must emit exactly one attributable failure message. Other
  failed tests may accompany it only in a coherent, clean-baseline-backed
  result with complete diagnostics: this is `caught-with-collateral`, counted
  separately from exact-only `caught`. Missing/wrong owners, suite errors,
  missing collateral messages, and ambiguous owner messages remain blocking.
  The verifier runs only the registered tests of the mutations it checks, so
  collateral counts failures among those tests. A mutation runs only its own
  test, so collateral is rare, and whole-suite collateral is no longer measured.
  A registered test that did not pass or fail in the report is a suite error,
  never a survivor.
  Both
  `FencedBatch` compiler bind exits use one
  module-captured `TypeError` factory and private brand. The three canonical
  promise helpers propagate that brand before consulting a caller matcher, so
  an argument-count or explicit-undefined failure cannot be laundered into an
  exact semantic marker. An exact mutation deletes the private-brand read
  itself, independently of both branded producers. Raw question-token
  reconciliation is only a cheap source alarm; an executed equal-count
  cancellation case defines its limit. A canonical-CLI injected fault withholds
  all question-delta reasons in one live-inventory traversal and requires an
  aggregate refusal; it proves enrollment is not a removable second call, not
  each declaration independently.
  The verify gate runs 24 classifier cases, nineteen promise-message source
  cases, ten canonical helper-descriptor cases, two helper-binding cases,
  three helper-marker cases, sixteen direct-marker cases, three title-owner
  cases, six verdict-inventory cases, seven question-delta cases, eleven
  mutant-syntax cases, and four live-enrollment attacks across every live
  mutation. A separate generated coordinator surface injects 40 faults
  covering shard omission and overlap, wrong heads, missing/duplicate/extra
  results, process/report disagreement, and non-owned cleanup targets, plus
  unconfined execution, an unowned worker,
  a skipped baseline barrier, an external workspace link, malformed identity
  types, an interruptible cleanup, an orphaned descendant, oversized finite
  memory and CPU ceilings, missing/malformed/signaled suite transport, and false
  infrastructure-success classifications. An additional 18-fault routing
  surface exercises the exact Vitest/typecheck baseline order, fail-fast
  behavior, mutation dispatch, and registry-digest authority. Session-state
  evidence classifies
  Linux `Z`, `X`, and `x` through one `TERMINAL_PROCESS_STATES` definition and
  one `process_is_gone` decision for the initial observation, failure rechecks
  after owner, argv, and cwd phases, and the final-identity observation; a
  generated phase matrix attacks each transition.
  The parser requires all nine
  aggregate counters to be nonnegative integers and internally consistent
  within their reporter domains. Test counters match test rows; each file
  status matches its own assertion/message rows; suite counters are not
  equated with file counts because the reporter does not expose that topology.
  Every status is type-checked before classification. A full audit binds itself
  to one clean committed head, assigns every selected registry entry exactly
  once in deterministic order, and runs each shard in a detached worktree at
  that exact head. Every worktree gets an isolated frozen pnpm link farm whose
  workspace packages resolve inside that worktree; sharing the source
  checkout's `node_modules` could silently test unmutated code. All worker
  baselines must pass before any mutation begins. The aggregate rejects a
  wrong head or registry, missing/duplicate/extra/malformed result, incomplete
  worker, or process/report disagreement. A missing, malformed, or signaled
  Vitest report is transport failure and cannot become a domain verdict. The
  coordinator and all raw Vitest children share one `scripts/confine.sh`
  scope, with Vitest workers divided across shards; the live scope must cap
  memory at no more than 75% of host memory, disable swap, and preserve the
  host CPU reserve. Per-suite scopes are prohibited because their independent
  memory ceilings would multiply. The source checkout is never mutated, and
  cleanup may remove only manifest-owned worktrees. The first full clean-tree
  audit classified 28 of 34 mutations as attributable and six as wrong-path;
  after exact-call
  construction wrappers, a single marked plan vector with a
  behavior-preserving mutation, a discriminating A/B wake witness, and
  explicit require/attribute failure helpers, that round's final audit
  classified all **37 of 37 as attributable**. The registry later grew to 50;
  its closing audit caught a promise verdict added outside the helper's
  original package that still relied on Vitest's lossy custom message. The
  promise helpers now have one package-neutral definition under
  `@durablerun/core/testing`, their success, expected-error, replacement-error,
  and unrelated-error arms have direct tests, and callers provide a structured
  kind/name descriptor from which only the helper can construct a canonical,
  undecorated marker. One TypeScript-compiler AST pass makes the verify gate
  refuse every custom-message argument on a direct Vitest
  `expect(...).rejects` or `.resolves` chain; compiler syntax owns nested
  parentheses, optional generics, relational expressions, methods, and
  constructors, while exact string-literal and helper-descriptor inventories
  exclude comments and decorated names. The separate lightweight source lexer
  preserves prefix/postfix state for TypeScript's non-null assertion so a
  following division slash cannot hide executable batch calls as regex
  contents. Verdict altitude follows the
  earliest load-bearing boundary, not the downstream scenario story; a
  construction wrapper encloses the exact call and exact error. Behavioral
  mutations preserve unrelated semantics, every multi-part verdict has one
  marked vector, and inverse promise outcomes use the shared helpers to emit
  the marker directly rather than relying on framework custom-message
  propagation. The mutation runner no longer imports its former
  repository-local Python parser; the executable lint self-test rejects any
  analyzer import artifact before a clean-tree audit can begin.
- *Duplicate-delivery in the model*: the spec models a retried request per
  labeled action, and the ledger tags each label's duplicate semantics
  ([cas-fenced] / [receipt] / [read] / [setup]), machine-checked — so a
  transition whose replay is NOT a no-op is a TLC counterexample at design
  time, not a production incident.


Dialect implementations:

| Concern | Turso/libSQL | MySQL 8 | Postgres |
|---|---|---|---|
| claim core stmt | `UPDATE…WHERE id IN (SELECT…LIMIT k) RETURNING run_id,…` (single-writer = no skip needed), inside the fenced claim batch (rule 4) | READ COMMITTED; the shared claim `UPDATE`, its candidates a derived table of one `FOR UPDATE SKIP LOCKED` leg per state; no RETURNING, so the receipt is the batch's own read by token | `FOR UPDATE SKIP LOCKED` CTE only (Absurd's SQL — the bare `UPDATE…WHERE id IN (subselect)` shape double-claims under concurrent EvalPlanQual re-checks) |
| atomicity | `batch(…, 'write')`; **never** interactive tx (5s cap) | a transaction at READ COMMITTED for every write batch, and for every read batch but one: a single read the executor knows to be a read is sent alone under autocommit (the 20s PlanetScale cap is ample for a claim of a few statements) | the same split: a transaction for every batch but a single read the executor knows to be a read |
| timestamps | INTEGER epoch-ms | BIGINT epoch-ms | BIGINT epoch-ms |
| hot index | partial index OK | composite `(state, available_at)` only | partial index |
| upsert | `ON CONFLICT` | `ON DUPLICATE KEY UPDATE` (any unique key!) | `ON CONFLICT` |
| names | TEXT is BINARY: a name compares and orders by its bytes | `utf8mb4_0900_bin`: a name compares and orders by its code points, which is the order of its bytes | TEXT declared `COLLATE "C"` from schema version 7 on: a name compares and orders by its bytes, where before it ordered under the database's collation |
| ids | UUIDv7 client-generated (time-ordered; Absurd orders by run_id) | same | same |
| scale-out | DB-per-tenant/queue via Platform API (free, ~100ms create + ~2.5s data-plane readiness gate — see §5) | vitess sharding | partitioning (Absurd has it) |

**A name's equality is portable, and from schema version 7 on so is its
order.** A durable name, which is a checkpoint name, an id or a queue, is
equal on all three dialects exactly when its bytes are: libSQL's TEXT is
BINARY, MySQL's indexed strings are `utf8mb4_0900_bin`, and a PostgreSQL
database's collation is deterministic, under which equal strings are the same
bytes. Order differed. libSQL and MySQL order a name by its bytes. Before
version 7, PostgreSQL compared and ordered it under the database's collation,
which the engine does not choose, so a range over a name, or an ORDER BY on
one, did not mean there what it means on the other two. Measured on PostgreSQL
17: under `COLLATE "und-x-icu"` neither `$started:` nor `$started:a` lies in
the range from `$started:` up to `$started;`, because that collation sorts `;`
before `:` and the range is empty, and under `COLLATE "C"` both do. A server
whose C library sorts by bytes whatever the locale is named, as the musl build
of the local server does, cannot show the difference, and CI's server is
created with ICU's `en-US` so that it can. From version 7 on every text column
of the PostgreSQL schema is declared `COLLATE "C"` (rule 11), and a range over
a name is sound there too. A saga's reads find the names under a prefix as a
range of the key on libSQL and MySQL, and still by a test of each name on
PostgreSQL, where reading them as a range is an option that BUILD.md records
and that is not built (§3.10).

**What MySQL 8 makes a store do (measured against 8.4 by `store-mysql`).** Every
shared statement tree and every labeled batch runs on MySQL from the same tree.
None needed a change to a tree or to the checker. Each difference below is
realized in the store's compiler, executor, fragments, or schema:

- **A single-table `UPDATE` assigns left to right**, and a later assignment
  reads an earlier one's new value, where the standard and the other two
  dialects read the row as it was. `SET n = n + 1, due = f(n)` computes `due`
  from the new `n`. The compiler orders a SET list so every assignment that
  reads a column comes before the one that writes it, and refuses a cycle. The
  upsert arm has the same rule, and there the conflict condition rides in each
  assignment as `IF(condition, value, column)`.
- **A subquery may not read the table its statement writes** (error 1093)
  unless the read goes through a derived table. The compiler wraps a self-read
  built from nodes, and the fragments put theirs in a derived table that
  carries the correlation, so MySQL materializes one task's runs and not the
  table. `LIMIT` directly inside `IN` is refused too (error 1235), and the same
  derived table answers it.
- **A locking read locks what it scans, before any sort or `LIMIT`.** With both
  claimable states in one leg and the task joined, a claim of two locked all
  forty due runs and a concurrent claim found none. With no locking read at
  all, the second claim waits for the first's row locks, re-checks only the id
  list, and overwrites the first claim. Each state is therefore its own
  index-ordered `FOR UPDATE SKIP LOCKED` leg, which locked exactly the runs it
  returned. Each leg names its index, because the plan the server picks for
  itself moves with its statistics: over forty due runs that are the whole of
  a freshly counted table, a leg with no hint is a table scan and a sort,
  which locked all forty for a claim of two. `query-plans.test.ts` holds the
  limit and the hint, each with a registered mutation.
- **Rows written.** MySQL reports rows changed, where the port means rows
  matched, and counts an upsert that updated as two. The executor runs without
  `CLIENT_FOUND_ROWS`, so an upsert whose conflict arm changes nothing reports
  zero, and normalizes the rest from the server's own `Rows matched:` and
  `Duplicates:` lines. A single-row upsert that updated carries no such line
  and reports two, which the executor counts once. A `DELETE` carries no such
  line either, so that rule reads the statement and applies to an `INSERT`
  alone. The flag is part of the handshake and mysql2 turns it on by default,
  so a pool the application owns is refused unless it connects without it.
  The session settings are sent once for each physical connection. The store's
  own pool therefore never resets a connection on release, and a pool the
  application owns is refused if it does, because a reset clears the settings
  and every later write would run at REPEATABLE READ with no strict mode. For
  the same reason, a pool handed to `fromPool` must not have its session state
  changed by anything else that uses it: the store does not send the settings
  again.
- **One read that the executor knows to be a read is sent alone.** A
  transaction around one statement cost a read batch three more round trips,
  because two statements begin it. The session has autocommit on, which the
  store sets with its other session settings, so the server commits a
  statement sent alone by itself. Seven of the store's eight tree-built read
  batches hold one statement, the next-wake read of every driver tick and the
  read that tells a refused worker write why among them. What the transaction
  gave such a read still holds, each part checked against a server:
  - *The executor knows, and does not guess.* Core brands what `readTree` and
    `readPrepared` compile (`isTreeBuiltRead`). Both refuse a root that is not
    a SELECT, inside a grammar whose functions are a closed list, so through
    nodes such a statement writes nothing. The executor asks that of the
    statement it receives, and of nothing else, apart from the canonical
    schema-version read, which it matches by its whole text. How a statement's
    text begins shows nothing, because a text that begins with SELECT can call
    what writes. A read sent as text therefore keeps the read-only
    transaction, so the server still refuses a write sent as a read, which a
    server test holds.
  - *What the brand does not say.* It says where a statement came from, and
    not what a store's own fragment holds, because core reads a fragment for
    clocks and comments only. A fragment can hold a second statement. MySQL
    takes one statement in a text unless a connection asked for more, and a
    pool the store opens never does. A pool handed to `fromPool` that does is
    outside what was checked. A fragment can also call a function that
    writes, and once the read goes alone nothing refuses that. No read of the
    stores calls one, and BUILD.md records the option.
  - *The snapshot.* Under READ COMMITTED one statement reads through one view,
    its subqueries included: a statement that counts a table, sleeps, and
    counts it again answered with one count while another session committed a
    row during the sleep, where two statements of one READ COMMITTED
    transaction answered with two counts. A read batch of more than one
    statement keeps its consistent snapshot.
  - *The schema-version read* needs READ COMMITTED with no snapshot taken
    ahead of it (rule 9). One statement sent alone under the session's READ
    COMMITTED is exactly that, so the executor has no transaction of its own
    for it, and the migrator races of the shared suite hold it as before.
  - *The session settings* are sent once for each physical connection and
    never reset, as above. Autocommit is one of them, and a unit case holds
    it: with autocommit off, a read sent alone would open a transaction that
    stays open on the pooled connection it returns.

  **A write always keeps its transaction.** The transaction is what rolls a
  write back when MySQL cut a value to fit, or when the executor refuses its
  result, and the executor learns of either only after the server has run the
  statement. Nothing about a statement's text or binds shows that neither
  will happen: MySQL cuts a trailing tab or line break with a note as it cuts
  a space, in a bind sent as bytes or a literal in the text as in a bound
  string. On a server, a single write of a key of 255 characters and a tab is
  refused with nothing written. The only single writes the store sends are
  `expire-lease-now` and the two test clock writes.

  Counted where the executor sends them, and pinned against a server by
  `round-trips.test.ts`: the next-wake read, the task result, and the
  schema-version read each went from four queries to one, and a refused
  heartbeat from seven to four, because its second batch is the prepared read
  of why it was refused. `expire-lease-now` stays at three. Measured on
  loopback against main, medians of interleaved rounds on one shared machine:
  next-wake went from 345 to 156 microseconds a call, the task result from
  301 to 119, and a refused heartbeat from 755 to 523. A held heartbeat, which
  is two statements, did not move. Neither did one idle driver tick, 4218
  microseconds against 4235 in the same run. A claim with nothing to claim is
  most of a tick, 3.3 of 4.7 milliseconds in a second run of the same kind,
  and the next-wake read's saving is a twentieth of it.
- **A write with no index to find its rows locks every row it scans**, under
  READ COMMITTED too, and waits on rows other transactions hold. The driver
  registry's cleanup was such a `DELETE`: 171 of 200 concurrent beats
  deadlocked, each waiting on the row another had just upserted. It now finds
  expired rows with a `FOR UPDATE SKIP LOCKED` read in a derived table kept
  materialized, and deletes them by primary key with the expired rows first in
  the join. It waits on nothing, and measured 0 deadlocks of 200. The same
  read under `IN (...)` let the `DELETE` scan, and 22 of 200 still deadlocked.
- **A write keyed by a subquery reads its keys first and its table second.**
  Left to itself the server reads the written table first when that table is
  tiny or the limit is a large part of it, and the statement then holds an X
  record lock on every row it read. The claim's `UPDATE runs ... WHERE run_id
  IN (candidates)` locked 2, 4 and 20 rows of a table of two, of four, and of
  twenty at a limit of ten. A claimer already holds the run its locking leg
  chose, so two claimers each waited for the other's row and InnoDB rolled one
  back. Beside a claim held open, a second claimer waited for `runs.PRIMARY`
  and took none of three due runs. With four claimers at limit 1 over four due
  runs, 19 contests of 20 met victims, 55 in all, and none gave every claimer
  its run. The self-concurrency surface found it. The MySQL compiler now writes
  every `UPDATE` or `DELETE` whose WHERE requires `key IN (subquery)` one way.
  The key source, a generated selection and a store's fragment alike, goes in a
  query block of the compiler's own, `SELECT /*+ QB_NAME(keys) NO_MERGE(k) */ *
  FROM (source) AS k`. One optimizer hint, `JOIN_PREFIX(k@keys, target)`, opens
  the join order with the keys and then the written table, and `FORCE INDEX`
  reaches that table through the index of its key, which the compiler looks up
  by table and column and refuses to guess. The claim now locks 1, 1 and 10
  rows, and the second claimer takes its run in about 20 ms and waits for
  nothing. Two looser orders were measured and lost, which is why the rule says
  second and not merely after. A statement's other subqueries, such as whether
  a run's task is live, are turned into joins by the server, and they ask about
  the written row. With the written table after every table (`JOIN_SUFFIX`) the
  emit's update of `runs` reached `tasks` with no run in hand and walked the
  live tasks of its queue, 2,009 rows beside 2,000. Inside a mix of claims,
  events and reads that statement then took 50 ms beside 200,000 runs against
  3, and its emit 66 ms against 21. With the keys merely ahead of the written
  table (`JOIN_ORDER`) the server still read `tasks` first under statistics it
  had not recalculated, and a completion's wake walked 1,204 rows beside 2,000
  tasks. As built the emit's update walks 9 rows and the completion's 1, and an
  emit in that mix takes 21 ms. The hint is a comment. The compiler writes it
  around a fragment and no fragment may carry one, because core refuses a
  comment in a fragment. `query-plans.test.ts` holds each of these from inside
  the batch: the locks a claim holds, how every keyed write of a small database
  reaches its table, the rows each statement of an emit and of a completion
  walks, and what a second claimer waits for. PostgreSQL plans the same claim
  over four rows as a hash semi join of a sequential scan of `runs` with the
  candidates, whose rows come from a locking index scan of `runs_poll`. It is
  unaffected, because it locks a row only when it updates it or selects it `FOR
  UPDATE`. libSQL runs one writer at a time.
- **A `DELETE` reads its subquery's table with shared locks, so a keyed delete
  reads its keys through the index of their stamp.** Under READ COMMITTED
  InnoDB reads another table without locks for a single-table `UPDATE` and for
  `INSERT ... SELECT`, and with shared locks for a `DELETE`. Every generated
  delete finds the runs its batch stamped by queue, state and stamp, and the
  server plans that read by what `waits` holds. Beside an empty `waits` it read
  `waits` first and never touched `runs`. From a few dozen waits it read the
  runs first, through `runs_poll`, whose range covers every running run of the
  queue, and each of those is another claimer's row until that claimer commits.
  So the delete waited, and two claimers deadlocked. This needs no small table,
  and main had it. With the first defect fixed and the delete as it was, four
  claimers met no victim in 20 contests beside 0, 1 and 10 waits, 76 victims
  beside 100 with a claim that failed in 3 contests of 20, and 94 beside 1,000
  with a failed claim in 9. A failed claim is a claimer that lost all three of
  its attempts. The surface's contest ran beside an empty `waits`, where this
  was hidden. It now runs a second time beside 50 waiters parked through the
  port, where the older statements met a victim in 20 contests of 20, and no
  contest is excused on any dialect. Version 8 gives `runs` an index of its
  statement stamp on MySQL, `runs_stamp`, and the compiler reads a keyed
  delete's keys through it. Every stamping write changes the stamp, so a
  stamped run's entry in that index is its own transaction's, and a search of
  the index for one batch's stamp touches no other entry. It waits for nothing.
  The read is forced, because the server left alone picks the index of the
  keys by its estimates. With the index there and the hint removed it read the
  keys through `runs_poll` in three idle arrangements, 4 runs due beside no
  waits, 4 beside 50 parked waiters and 40 beside 200, and yet every plan case
  and both claim contests passed, the contests 5 times of 5, because under
  contention its estimates tip to the stamp's index. So no behavioural case
  fails without the hint. The compiler's text cases are its only holders, and
  it stays because it closes the window between planning and reading.
  By itself the compiler refuses a keyed `DELETE` whose keys are not a
  selection, or come from a table read under no alias, a derived table, more
  than one table, a join, or the table the delete writes, or whose fence is not
  an equality on the `fence_stamp` of the table the keys come from, or whose
  table declares no index of its stamp. Keys from the written table are refused
  because MySQL reads that table through a derived table, which takes no index
  hint: such a delete was sent, and the server answered with error 1064. A
  delete that no subquery keys, or that is keyed in a way the compiler does not
  read, by `EXISTS` for one, is refused too, so the rule reaches every delete a
  tree sends. Each condition has a case and a registered mutation. The rule
  does not read the rest of the key selection. Compiled by the dialect alone, a
  second `UNION ALL` arm, `FOR SHARE SKIP LOCKED` and a second selected column
  all pass it, and core refuses each of them ahead of the compiler: as a set
  operation, as an end modifier, and as a gate not tied to the rows written.
  One shape passes both and is sent, a subquery nested inside the key
  selection. The stamp's index is forced on the keys' table only, and the
  nested table is read as the server plans it, under the shared locks a
  `DELETE` takes. No statement has that shape today. That the stamp
  compared is the batch's own is not the compiler's to know, because it reads
  one statement. Keys fenced on another batch's stamp compile, and core's
  gating rule refuses the batch that holds them, which a case shows both ways.
  `SKIP LOCKED` in the key source held the same contests at zero and was not
  taken, because InnoDB skips by index record and not by row. One transaction
  stamped a run by its primary key. Another locked that run's
  `runs_task_attempt` entry and blocked on the row. The first transaction's
  delete, reading its keys through that index with `FOR SHARE SKIP LOCKED`,
  deleted 0 of 1 waits: it skipped a row it had stamped itself, and reported
  nothing. With no `SKIP LOCKED` it deleted 1 of 1 and the other transaction
  was the deadlock victim. Through the stamp's index it deleted 1 of 1 and
  nothing waited, also when the other transaction locked through the stamp's
  index itself. The stamp is a LONGTEXT, so the index is a prefix, and a search
  touches every entry that shares the prefix. The prefix is 768 characters, all
  an InnoDB index holds, because it has to hold what tells two calls' stamps
  apart. A stamp opens with its call's token. Production's token is 32
  characters, and a test's id source draws longer ones that differ at their
  end: at 64 characters the four claimers of one conformance fixture shared
  every entry and deadlocked on each other's rows, and the older native claim
  case failed 5 times of 5. An entry is as long as its stamp, so the width
  costs a short stamp nothing, and a server case reads the width from the
  server and holds the production token inside it. Measured on MySQL 8.4 with
  four claimers at limit 1 over 20 contests, main's statements against these:
  beside an empty `waits`, victims in 19 contests and 55 in all against none,
  and beside 1,000 waits with 40 runs due, victims in all 20 and 86 in all with
  a failed claim in 5, against none. Beside 10,000 runs in memory the index
  cost a claim and a heartbeat nothing that could be measured, 3.39 ms against
  3.57 and 0.61 ms against 0.62 at the median of 300 calls each, and it held
  0.43 MB for the 10,000 runs. libSQL and PostgreSQL hold an empty version 8,
  so the three dialects keep one numbering. Neither has the defect. On
  PostgreSQL an indexed `fence_stamp` would end heap-only updates for every
  stamped write, so it needs a measurement before anyone adds it. A fresh
  database pays for version 8 once: at the median of 80 fresh databases a
  tree, `migrate()` took 3.1 ms against 3.0 on libSQL, 46.0 against 44.7 on
  PostgreSQL, where the empty version is one more batch under the runner's
  lock, and 35.6 against 29.5 on MySQL, where it builds the index.
- **Version 8 on a live MySQL database.** Migrate first: version 8 is the first
  MySQL version a newer build's statements require. Every keyed delete names
  `runs_stamp`, so a database that has not reached version 8 answers each
  batch that holds one, a claim among them, with error 1176, the key does not
  exist. The executor answers that as `SchemaMismatchError` and not as an
  outage, because no retry repairs it, and a server case holds the answer. The
  two host programs call `migrate()` when they start. An embedder that
  migrates as a separate deploy step runs that step to its end before the
  first process of the newer build takes traffic. Processes of the older build
  keep running against version 8 meanwhile, as measured below. The version is
  one `CREATE INDEX`, in the form
  that is safe to repeat, under the named lock every MySQL migration takes, so
  racing migrators run one after another and the second finds the index there.
  InnoDB builds it online and holds an exclusive metadata lock on `runs` only
  to start and to finish. It takes no other lock, so there is no lock order to
  get wrong. Measured twice on a million runs, with workers of the older build
  running claims, activations, heartbeats, completions, spawns, awaits, emits
  and three kinds of read throughout: the build took 2.3 s and 2.8 s, no call
  of any kind failed, no read lost a deadlock, and the slowest read during a
  build took 17 ms, as before it. A metadata lock was pending in 2 of 101
  samples taken 40 ms apart. So the executor's rule that only a write batch is
  run again stands for this version. A process of the older build keeps running
  against version 8 unchanged: it does not read through the index, and its
  writes maintain it. One that starts afterwards fails in `migrate()` with
  `SchemaMismatchError`, as after every migration, and its store still reads
  and writes. In that mix the older build's executor counted 119 and 131
  deadlock victims in about half a minute, and the newer build's counted none.
- **A keyed delete's keys are one plain table that declares an index of its
  stamp, which today is `runs` or `tasks`.** That is a limit of this dialect on a shared
  primitive, and core does not know it. Core's generator can build two deletes
  that the MySQL compiler refuses and the other two dialects accept: one over
  a self relation, whose keys core reads through a derived table, and one
  whose keys come from `waits` or `events`, which declare no index of
  their stamp. Nothing sends either. Schema version 12 gave `tasks` its index,
  `tasks_stamp`, for the deletes of a purge (section 3.12). The first statement that does fails when
  its batch is built in the MySQL conformance leg, so it cannot ship silently.
  BUILD.md records the option and its trigger.
- **The keyed write rule assumes the server's default `optimizer_switch`.** The
  keys block is a semijoin's. In a session with `semijoin=off` the server
  builds none, raises warning 3128, an unresolved name for the `JOIN_PREFIX`
  hint, and plans the claim's update as a scan of the written table. Nothing
  reads that warning at run time, and the executor does not pin the switch.
  Main's statement scans the written table in the same session too, so the
  rule is no worse there than what it replaced.
- **`MIN()` is not answered from an index once another predicate stands beside
  it.** The next-wake read walked 1207 rows of a 1200-row queue. Each wake
  source is now the first row in index order of one state, with the index
  named, and walks fewer than 20. The store has its own measured plan tests,
  `query-plans.test.ts`, which read the session's handler counters around the
  exact production SQL.
- **No RETURNING.** That is why `heartbeat` is a fenced batch of two tree
  statements, on every dialect: the extension stamps the run, and the
  remainder is read under that stamp from the two instants the extension
  stored, so it reads no clock. The statements are core's, shared by all
  three stores.
- **DDL commits on its own**, so a migration batch is not atomic and a
  sentinel row cannot roll one back. The bootstrap is one statement, so the
  version table never exists without its row (rule 9). Every migration
  statement is safe to repeat: an index and a column that becomes NOT NULL
  have no `IF` form, so each goes through a form the catalog guards (rule 12
  has the column's). So a migrator that died halfway leaves work a
  rerun finishes, and migrators take turns under one named lock, which every
  migration write names in its control (rule 9). A batch is the unit of
  nothing here, so `migrate()` reads the version once and sends every pending
  version as ONE batch under one hold of the lock. A fresh database costs three
  version reads and two locked batches whatever the number of versions, and a
  current one a single read, where one batch for each version costs a read and
  the lock for every version: at nine versions, eleven reads and ten locked
  batches for a fresh database, and eleven reads for a current one. Five of
  those versions are empty, and version 6 splits them, so nothing short of one
  batch crosses them together. The cost was measured over 100 fresh databases
  a build, interleaved, twice at seven versions and twice at nine. At seven,
  32.7 ms became 30.2, and 33.1 became 31.4. At nine, 45.2 became 44.2, and
  45.9 became 43.8. PostgreSQL, which did not change, moved by less than half
  a millisecond in all four runs. So the saving is one to two milliseconds,
  and the counts are the firmer fact. The read comes before the lock, so a
  batch can be planned from a
  version that has since moved: it repeats statements that change nothing, and
  its advances match no row. That sets a rule for whoever writes a MySQL
  version. A stale plan replays EVERY version that was pending when it read
  the version, where a batch for each version replayed only the one in flight,
  and a build older than the schema can hold such a plan. So no version may
  undo or reshape what an earlier version's repeatable statement would put
  back: a version that drops an index an earlier version creates if missing
  would see an older build's stale batch put the index back, under a recorded
  version that says it is gone. No version does that today. After a failure
  that is forgiven the version is read twice in a row, once to forgive and
  once to plan, which costs a round trip on a path that already failed. What a
  migrator that died leaves follows from what commits. An advance is ordinary DML inside the batch's transaction. The
  first statement that commits by itself commits what is pending and ends that
  transaction, so an advance sent before it is lost with the session unless
  that statement was reached, and an advance sent after it commits at once.
  The guarded index form commits only when it really creates its index: over
  an index that is there it runs a statement that does nothing and commits
  nothing, so in a batch that recovers from an earlier crash an advance can
  stay pending past it. That leaves a state the cuts already make from a first
  crash, which is what the test's rule covers: every plan it cuts starts from
  a database where what the plan creates is not there yet.
  `store-mysql/test/migration.test.ts` cuts the batch the real admin plans at
  every statement, from every version a database can be at, 143 cuts at nine
  versions and 58 at seven, by destroying the session that sent them. It holds the version the
  server left to that rule, and the next `migrate()` to the schema of a clean
  migration. Two more cases stop this build's migrator between its read and
  its batch, while another migrator of this build finishes, and while one of
  the released build stands between two of its versions, in either order. A
  rowless version table is a foreign database on the first read, as on every
  dialect.
- **The schema.** An indexed string is `VARCHAR(255)` under
  `utf8mb4_0900_bin`, which is case, accent, and trailing-space exact. MySQL
  cannot index unbounded text, and that is where the width of a durable
  identifier comes from (rule 10). Core holds the width for every dialect, and
  this store imports it for its columns and keeps no check of its own. What
  stays here guards the column and not the contract: MySQL refuses most excess
  with error 1406, which the executor reports as an invalid durable string and
  not as an outage, and it cuts excess that is only trailing spaces with note
  1265 in every `sql_mode`, where the cut value is a different identifier. The
  executor refuses any write that raised that note, and its transaction rolls
  back.
  Payloads, the claim token, and the statement stamp are `LONGTEXT`. There is
  no partial index: a unique index already holds NULL keys apart, and the hot
  indexes lead with the state after the queue, `tasks_cancel` included, because
  a failed task keeps its deadline and would otherwise be walked by every sweep. `key` is a reserved word, so every statement
  over the version table quotes it.
- **A BIGINT column rounds a fraction** where PostgreSQL refuses it, in strict
  mode too. The column still cannot hold one, and the conformance fixture shows
  that by writing a fraction to the real column and reading it back.
- **JSON.** MySQL keeps the last of two members with one key, as `JSON.parse`
  does, and cannot ask whether a key occurred twice. The stored-JSON guards
  therefore read the member the decoder reads, and do not refuse a repeated
  key as the other dialects do. `JSON_VALID` is tested before any JSON function,
  because those raise on text it answers false for.
- **`||` is OR** under the store's fixed `sql_mode`, so a string is built with
  `CONCAT`. One saga fragment builds a name, a rollback's from its step's, and
  it is the only line of the saga protocol this store spells differently: the
  325 lines sagas added to the PostgreSQL store are in this one verbatim, and
  so are 64 of the 67 lines of saga fragments. That one operator is why the
  saga fragments stay in the stores and are not hoisted into core.

**PostgreSQL sends one read alone too, when the executor knows it for a
read**, outside a transaction block, where the server runs it in a
transaction of its own: one query where `BEGIN`, the statement, and `COMMIT`
were three. The same parts, in the same order:

- *The executor knows, and does not guess.* It asks `isTreeBuiltRead` of the
  statement it receives, as MySQL's does. A text that begins with SELECT can
  call `nextval`, and the simple query protocol runs `SELECT 1; DELETE ...`
  whole, so a read sent as text keeps the read-only transaction. A server
  test holds that a DELETE, a SELECT that names INTO, and a DELETE sent behind
  a SELECT are each refused with nothing changed.
- *One statement, whatever the text holds.* The brand says nothing of a
  store's own fragment, and the simple query protocol, which the driver
  chooses for a statement with no bind, runs every statement of its text. The
  review of this rule ran a branded read whose fragment held a DELETE: sent
  alone it ran, where the same text sent as a read was refused. A read sent
  alone therefore goes through the extended protocol, which takes one
  statement and refuses a second, and a server test holds that the DELETE is
  refused and the row kept. It is parse, bind, execute and sync in one flush.
  Over loopback a statement with no bind cost 61 microseconds that way against
  57, and the driver already chose that protocol for every statement with a
  bind, which every read of the stores has, so no pinned count and no timing
  moved. What nothing refuses is a fragment that calls a function that writes.
- *The snapshot.* One statement reads through one snapshot, its subqueries
  included, at any isolation level, measured the way MySQL's was. Sent alone
  it runs at the session's default level, which belongs to whoever owns the
  pool, where the transaction asked for REPEATABLE READ by name. Under READ
  COMMITTED the server takes the snapshot after the statement has resolved
  its names and waited for its locks, where REPEATABLE READ took it before
  them, which `postgres-bootstrap-window.test.ts` shows on a server. It is
  one snapshot either way. Under a pool whose default is SERIALIZABLE the
  read runs at that level, and a serialization failure there is reported as
  an outage and not run again, so the owner of a pool leaves its default at
  READ COMMITTED or REPEATABLE READ.
- *The schema-version read* is text, so it keeps its transaction, and with it
  the READ COMMITTED that rule 9 needs.

**A write always keeps its transaction**, as on MySQL. The transaction is what
rolls a write back when the executor refuses its result, which it learns only
after the server has run the statement: on a server, a single UPDATE whose
RETURNING the executor refuses leaves the row as it was. A statement such as
LOCK TABLE needs the block as well.

Counted the same way, and pinned by the store's `round-trips.test.ts`: the
next-wake read and the task result each went from three queries to one, and a
refused heartbeat from six to four. `expire-lease-now` stays at three, and a
held heartbeat at four, because it is two statements. Measured against main as
MySQL was: the task result went from 695 to 521 microseconds a call, a refused
heartbeat from 1113 to 981, and next-wake from 1252 to 1139, where the
statement itself is most of the call. A held heartbeat and an idle driver tick
did not move.

Schema: Absurd's five tables essentially verbatim (`tasks`, `runs`, `checkpoints`,
`events`, `waits`), plus an observability-only `drivers` registry table, minus per-queue dynamic DDL (use a `queue` column + the hot
index instead; per-queue table-sets were a Postgres-partitioning affordance),
minus `'infinity'` timestamps (use NULL/sentinel max), JSON as TEXT for the lowest
common denominator.

State placement is two-plane (§3.8): the shard DB is the *scheduler plane* and
owns everything the engine queries **across** runs (tasks, runs/leases, waits,
events); a run's *progress* — checkpoints, run event log, streams — can live in
its own per-run SQLite (Cloudflare's Engine-DO shape) or inline in the shard DB,
per task type. Anything large (artifacts, transcripts, stream archives) goes to
object storage by reference regardless of placement. Conformance: one shared test suite (Absurd semantics: claim,
lease expiry, checkpoint replay, repeat counters, sleep, events first-write-wins,
event timeouts, cancellation, idempotent spawn — plus the review-derived
adversarial cases: duplicate launch delivery vs the activation CAS, zombie
complete after lease sweep, awaitEvent/emitEvent interleaving) run against all
dialects — SQLite in-memory/file in CI, Turso and MySQL as integration targets.

### 3.5 Vercel deployment shape (initial target)

- **App**: a Web `Request` adapter (Next.js App Router initially), Fluid compute
  on. The hosted-alpha surface is exactly `POST /api/tasks`, `POST /api/events`,
  `GET|POST /api/tick`, and `GET /api/inspect?taskId=...`; recognized paths with
  other methods return 405 and unknown paths return 404 without authorization or
  store work. Enqueue accepts `{taskName, params?, idempotencyKey?}` and returns
  the spawn receipt (201 when created, 200 on an idempotent replay); task names
  and idempotency keys outside the portable durable-string domain return 400
  before store I/O. Emit accepts
  `{eventName, payload?}`. Inspection returns the state plus the canonically
  decoded result/failure when present, and for a task whose saga began, how it
  ended: `rollback.outcome`, with `rollback.error` decoded the same way when a
  rollback's failure ended the task (§3.10). The SDK stores JSON, and the
  store's port takes any text, so a stored value that is not JSON is answered
  as its text under a key of its own, `resultText`, `failureText` or
  `rollback.errorText`, in place of the decoded key. A value can also parse
  and still not serialize, as JSON nested deeper than the serializer can walk,
  and the answer is then sent with every stored value in it as its text. The
  route returns a stored text whole and sets no bound of its own on its size.
  An older client that reads a decoded key finds it absent for such a value,
  where it found a 500, and a client tells such a value from no value by its
  text key. No value of a task that ended ever changes, so a route that threw
  on one would answer 500 for that task for good. Every response is stable
  JSON with
  `Cache-Control: no-store`. The checked-in external example fixes its Vercel
  install command to npm so the enclosing repository's pnpm workspace cannot
  suppress its release-asset dependencies.
- **Hosted answers to a store failure**: a route answers a store outage,
  `StoreUnavailableError`, with 503 `service_unavailable`, because a retry can
  cure it. It answers the store's refusal of the deployment's credential,
  `StoreAccessRefusedError` (§3.2), with 503 too. A wrong credential answered
  503 while it was typed an outage, and the answer is kept: the caller's
  request is not at fault, and the deployment's owner repairs the credential
  with no change to the request, after which the same request is taken. A
  statement the credential may not send answered 500 on PostgreSQL and MySQL
  before the type, and a 403 of a libSQL server answered 503. All three
  answer 503 now. The answer does not say that a credential was refused, so a
  caller cannot tell it from an outage. The CLI's `tick` reads the route's
  answer, so it exits 6 for this 503, where it exited 7 for the 500 a refused
  statement answered on PostgreSQL and MySQL. An operator learns the cause
  from a command that opens the store, which exits 4 (§3.11). It answers a
  permanent store error, `PermanentStoreError` (§3.2), with 500
  `internal_error`, as it answers `SchemaMismatchError`: a 503 would invite a
  producer to retry a request the store refuses the same way every
  time. It is never a 400, which is for what the caller sent, and a permanent
  store error is the store's answer. A limit on connections or on prepared
  statements is an outage and answers 503, though MySQL files it under a
  permanent class (§3.2), because there the retry works. Before the executors
  typed the error, these failures answered 503. No durable state depends on the
  status, and an at-least-once tick host retries any answer that is not a
  success. Neither answer carries the error's message.
- **Driver hosting**: the hosted alpha is fully serverless. Each accepted
  mutation gives the host a best-effort opportunity to run the same bounded
  inline tick, and an independent cron recovers a lost hint. Vercel itself
  cannot host the resident driver; a separately hosted resident driver,
  `/api/worker`, and detached HTTP workers are future placement options and are
  not part of the exact four-route alpha surface above.
- **Hosted authorization port**: task enqueue, event emit, tick, and inspection
  routes own the closed operations `task.enqueue`, `event.emit`, `tick.run`, and
  `task.inspect`. Before parsing or doing work, the router reads its body once,
  enforces a 64 KiB byte ceiling, and gives one required host-supplied function
  the request method, URL, a detached native `Headers` clone, and that exact
  decoded body text. The same text is parsed after authorization; the port never
  exposes a Node `IncomingMessage` or a consumable body stream. An explicit allow
  proceeds; unauthenticated/forbidden denials become 401/403,
  plugin failures become 503, and malformed decisions or unmapped operations
  become 500. All are fail-closed: there is no allow default. The driver supplies
  only a fixed-digest timing-safe Bearer adapter. JWT, platform signatures,
  multiple-scheme composition, per-operation policy, and worker launch signing
  remain ordinary host/transport code rather than policy baked into this port.
  A trusted host adapter may call the router's non-HTTP `runTick()` directly.
  The checked-in two-token example refuses construction when its API and cron
  credentials are equal, preserving the documented operation split.
  The checked-in hosted receipt accepts only an HTTPS base URL and validates
  it before constructing any request carrying either Bearer credential.
  After a successful enqueue or emit, an optional best-effort work-available hook
  can hand that promise to host lifecycle machinery such as `waitUntil`; hook
  throws/rejections never alter the already-durable mutation response, and cron
  remains the recovery path for a lost hint.
  These routes execute registered code and remain admin surfaces (lesson from
  §1.1: self-hosted worlds get no auth for free).
- **Hosted wake scheduling port**: optional `scheduleWake` receives one immutable
  `{queue, kind: 'immediate'}` hint when a completed tick reports backlog, or
  `{queue, kind: 'scheduled', atEpochMs}` from the database-computed next wake
  otherwise. An idle queue emits no hint. This is the same path for public
  authorized ticks and host-trusted `runTick()`. A scheduling failure propagates
  to the trusted caller (so queue delivery can retry) and returns a sanitized
  HTTP 503; it does not undo work already committed by the tick. Enqueue/emit
  acceleration retains its existing best-effort semantics. The host owns the
  initial kick, process lifetime, and independent recurring recovery trigger.
  Requests add deliveries; a delayed old request must never cancel a newer,
  earlier one. Do not deduplicate a fresh request against an already-fired
  message. Duplicate/reordered ticks remain safe through database fencing.
  `specs/WakeDelivery.tla` models this delivery/recovery layer separately from
  scheduler ownership. Its eventual-progress proof assumes fair time, delivery,
  and recurring recovery; it does not claim a wall-clock latency guarantee.
- **Cron sweep**: the unattended example invokes `/api/tick` every minute on
  the existing Vercel Pro project. The first alpha used a once-daily Hobby
  configuration; a Hobby host must keep that coarser fallback. Vercel cron
  issues **GET**, so `/api/tick` accepts GET (cron, `CRON_SECRET`) and POST
  (host-authenticated pings) alike. Cron is best-effort, never retried, and may
  double-fire; a missed invocation can exceed one period. The unattended
  receipt measures normal scheduled completion within 60 seconds of becoming
  due and repeats with its initial enqueue hint omitted, without issuing ticks.
- **Alarm adapter**: the example uses Vercel Queues `queue/v2beta`, with a
  provider-private callback that invokes trusted `runTick()`, not a fifth public
  route. It converts database due times to nonnegative whole-second delays,
  caps each delay at 23 hours with 24-hour message retention, and lets subsequent
  ticks rearm long sleeps. Messages contain only the queue hint, never execution
  authority. Receiver failure retries after five seconds with a 30-second
  visibility timeout; acknowledged callbacks may still duplicate.
  There is no resident timer, persistent alarm owner, or queue-wide replacement.
  Provider identity stays in the example; another host may supply any
  `WakeScheduler` with the same contract, independently of its auth plugin.
  The provider promises at-least-once delivery, not a 60-second SLA; see the
  [SDK](https://vercel.com/docs/queues/sdk) and
  [delivery/security contract](https://vercel.com/docs/queues/concepts).
- **Turso wiring** (per `~/remote-claw`, battle-tested): marketplace per-db creds
  (`TURSO_DATABASE_URL`/`TURSO_AUTH_TOKEN`) for the single-DB start; the fleet
  model (`TURSO_API_TOKEN`/`TURSO_ORG`/`TURSO_GROUP` + **`TURSO_GROUP_AUTH_TOKEN`**
  — deliberately not the integration-owned name) when sharding per-tenant.
  Idempotent DDL via `client.batch(DDL,'write')` memoized per client; the
  create→serve 404 race needs the `SELECT 1` readiness probe with backoff
  (~2.2–2.5s typical) before first use.
- **Observability**: scheduler tables are directly queryable; under `dedicated`
  placement the inspector follows the run row's run-DB pointer to join
  checkpoint/step history, so "why is run X stuck" is answerable across both
  planes from one `/api/inspect` (habitat-style read-only views later; WDK
  dashboards would apply to Deliverable A only, which was not built). Payloads note: params, checkpoints,
  and event payloads are stored plaintext in these DBs — treat them as
  secret-bearing, encrypt sensitive fields app-side if needed, and retention
  (`cleanup`) covers scheduler rows and run DBs alike.

#### Hosted consumer: PR-check watcher

The external example registers `watch-pr-checks`, a read-only GitHub consumer
over the unchanged SDK. Its input pins `repository` (`owner/name`), a positive
`pullNumber`, a full 40-hex `headSha`, and a nonempty `checks` list. A check-run
selector is `{kind: 'check-run', name, appId}`; a commit-status selector is
`{kind: 'status', name}` (case-insensitive context, with no publisher-identity
claim). Duplicate selectors are rejected. The host may supply a read-only
`GITHUB_TOKEN`; credentials never enter task parameters or checkpoints.

Each poll checkpoints one GitHub observation through `ctx.step('github-checks')`.
Pending observations suspend through `ctx.sleepFor`, so no worker stays alive
between polls. Replaying an interrupted invocation reuses committed observations.
`maxPolls` defaults to 10 and accepts 1–30; `intervalSeconds` defaults to 60 and
accepts 60–3600. These are poll/sleep bounds, not a wall-clock completion SLA.
Consecutive retryable observer errors back off exponentially up to an hour,
honoring a bounded server retry delay; a server delay beyond an hour ends this
watch as unavailable instead of retrying too early.
GitHub 403 responses without rate-limit headers are ambiguous: secondary rate
limits use that form too. They retain the `github-http-403` reason and retry
within the same budget without parsing error messages. Consequently a genuine
permission-related GitHub 403 also uses that budget before returning unavailable;
401/404 remain non-retryable. This does not change hosted endpoint authorization.

Both check runs and commit statuses use the exact SHA. The observer exhausts
pagination (100 rows/page, at most five pages per endpoint) and re-reads the PR
after the checks. A changed head terminates `superseded`; a closed PR terminates
`closed`. Every selected check must be present and successful for `ready`:
check runs match exact name and app ID, using GitHub's `filter=latest` with no
completed-only filter; statuses use the newest entry for their context.
Missing or ambiguous check runs remain pending. Completed non-success
conclusions (including neutral/skipped) and failure/error statuses produce
`failed`. An incomplete page sequence, unknown response shape/state, transport
failure, or HTTP error is an observer error, never evidence that CI passed or
failed. Exhausted polling produces `timed-out`, or `unavailable` if the final
observation could not be obtained.

The terminal task result retains the pinned input identity, poll count, latest
timestamped observation, verdict, and user attempt. A `failed` verdict is a
successfully completed watch whose selected CI failed, distinct from task
execution failure. `ready` means only that these selected checks were observed
successful for this SHA. It does not assert branch protection, all checks,
absence of a requested rerun, review approval, or mergeability. GitHub reads
are not an atomic snapshot; a later push/rerun may invalidate an observation.
The consumer never merges, emits notifications, or mutates GitHub.

### 3.6 Portability to a bare "launch this thing" platform

(E.g. an fcvm-based one — fcvm being our Firecracker-microVM launch platform; the
section applies to any system exposing a bare `launch(fn, payload)` primitive.)

The design intentionally reduces platform requirements to three verbs:

1. `launch(fn, payload)` — start a worker/driver now (HTTP POST suffices).
2. `launchAt(t, fn, payload)` — one-shot scheduled launch. If absent, emulate with
   (3) + coarser latency, or run one tiny alarm service (or a Cloudflare DO alarm
   as rented precision).
3. `cron(expr, fn)` — the sweep. Any external cron works.

Everything else is SQL against Turso. With a resident driver, only verb (1) is
strictly required — the driver owns the clock, and (2)/(3) exist as backstops or
for fully-serverless drive. Drivers and workers are stateless by construction, so
"N lightweight stateless drivers" is just running more of them — concurrency is
arbitrated in the database by the claim statement, exactly like N Absurd workers
against one Postgres, except our drivers dispatch heavyweight workers instead of
executing tasks themselves.

### 3.7 Sharding model (multi-DB)

Sharding is the scale-out answer to Turso's single-writer domain (§1.3), so the
drive model must be shard-aware from day one even if v1 runs one shard. (Shards
here are the *scheduler plane*; run-state placement layers on top — §3.8. A hot
queue can additionally split into hash-slices, each slice its own shard, since a
claim only ever needs its own slice — subject to the event-locality and
fairness constraints in §3.8's scalability paragraph.)

- **Registry**: a control-plane table (in a dedicated `engine-meta` DB, or any
  durable store) mapping `shard_id → {db name, tenant/queue set, status,
  version}`. `status` has semantics: `active` | `draining` (finish in-flight,
  claim nothing new) | `paused` (ticks skip entirely) — every tick reads its
  shard's status first, which is also the pause/quiesce mechanism for
  maintenance. DBs are named deterministically (`wf-<scope>-<shard>` per the
  remote-claw convention) and created idempotently via the Platform API with
  the readiness gate (§3.5). Registry writes are control-plane-privileged
  (drivers and operators only — tenant code never touches it); routing caches
  invalidate by TTL + the bumped `version`.
- **Drive**: assignment is leased **per driver, not per shard** — each resident
  driver maintains one heartbeat row carrying its assigned shard set (jittered
  expiry; on a driver death, survivors adopt at most M orphaned shards per
  tick — §3.8). One driver comfortably polls many shards since idle polls are
  read-only. In serverless mode the cron tick reads the registry and fans out
  one sub-tick per active shard (`waitUntil`-parallel), and alarm/ping dedup
  keys are `shard:t` — idle cost scales with active shards, not total shards.
- **Routing**: `spawn`/`emitEvent` resolve shard by tenant/queue through the
  registry (cached; events are shard-local — cross-shard signaling goes through
  `spawn` on the target shard).

### 3.8 Two-plane state: sharded scheduler plane, per-run SQLite data plane

The Cloudflare shape (§1.5, one SQLite per Engine DO) maps onto Turso as a
two-plane design. The rule for what goes where: **anything the engine queries
across runs is scheduler-plane; anything a run does between transitions is
data-plane.**

**Scheduler plane** — the shard DB (§3.7), holding small rows only: `tasks`,
`runs` (state, `available_at`, `claimed_by`, `claim_expires_at`, attempt,
`event_payload`, run-DB pointer), `waits`, `events`. All §3.1/§3.2 semantics —
fenced claims, leases, activation CAS, sweeps, `nextWakeAt` — live here
unchanged. This is the analogue of Cloudflare's alarm/routing substrate: it
answers "who may execute" and "who wakes when" with one indexed query.

**Data plane** — the run's progress: checkpoints, run event log, stream chunks.
Placement is pluggable per task type behind a `RunStateStore` interface:

- `inline` (default): tables in the shard DB — right for high-volume short
  tasks, where per-run DB lifecycle would dominate the work itself.
- `dedicated`: one SQLite DB per run (Turso Cloud DB, or a local file on an
  fcvm-style host) — right for long-lived runs, agents, and fat histories.
  This is the Engine-DO shape — but single-writer-per-run-DB must be
  **enforced, not assumed**: each run DB carries a claim-fence meta row; at
  activation (right after the scheduler CAS) the worker CASes
  `{claim_token, fence_key}` into it, and every subsequent run-DB write batch
  re-embeds `WHERE meta.claim_token = :mine`. The fence key is the pair
  `(attempt, claim_gen)` — `claim_gen` increments on every claim of a run row
  (§3.1 step 2) and successor runs carry a higher `attempt` (or, for
  lost-launch reopens, a higher `claim_gen` on the same row), so the pair is
  monotonic across a task's whole history; the CAS guard is `new > stored`
  lexicographically. The new holder's takeover thereby fences a partitioned
  zombie out of the data plane, shrinking the zombie window back to Absurd's
  documented brief overlap. Attempt/owner guards alone are insufficient here
  because chaining is attempt-neutral — a same-attempt straggler could
  otherwise clobber its successor. Checkpoint writes in dedicated mode are
  therefore: `heartbeat` CAS on the scheduler (zero rows = lease lost =
  abort), then the fenced run-DB write. One asymmetry to name: remote-Turso
  run DBs share the platform's durability; a **local-file** run DB (fcvm-style
  worker with embedded replica) only counts as "committed" for §3.8.2's
  ordering once its sync-back to Turso is acknowledged — the scheduler
  transition waits for the flush.

Why `dedicated` is worth having: (a) **the shared write bottleneck moves to
where it's harmless** — the shard DB scales with *transitions/sec*, not
*steps/sec*, since checkpoint traffic spreads across run DBs; (b) retention is
`DELETE DATABASE` instead of five-table row GC; (c) the run's entire state is
one portable SQLite file — on the target platform it can travel with the worker
(embedded replica: local reads/writes, background sync to Turso for durability),
a data-shaped equivalent of Trigger.dev's CRIU container checkpoints; (d) it is
Turso's own database-per-agent pattern, which the next-gen cloud (unlimited DBs
via REST) is explicitly built for.

Costs and the consistency discipline (there are **no cross-DB transactions**):

1. **Authority split.** The scheduler row is authoritative for *execution
   rights* (claim/lease/activation); the run DB is authoritative for
   *progress* (checkpoints, wake times as data). The scheduler shard is
   **primary state, not a rebuildable cache**: tasks (params, retry policy,
   idempotency keys, results) and events exist nowhere else, and inline-mode
   runs have no other home — so shards get durability treatment (Turso
   PITR/backups). Only leases, schedules, and waits are re-derivable by replay
   from run-DB checkpoints. Restore runbook: after restoring a shard to T₁,
   mark every non-terminal run's lease expired and let sweeps reconcile
   against run DBs; runs that completed after T₁ re-run (safe under activation
   fencing + checkpoint replay) — an accepted anomaly window, minimized by
   frequent PITR points.
2. **Write ordering.** Progress commits to the run DB first, then the scheduler
   transition (sleep/complete/fail). A crash between the two leaves the
   scheduler stale-but-safe: the lease expires, the sweep re-claims, and the
   next worker reads the run DB's checkpoints (including persisted wake times)
   and re-issues the scheduler transition idempotently. Accounting is decided
   by activation state, needing no other evidence: lost launches
   (`activated_gen < claim_gen`) reopen the same run — no attempt, no new row,
   their own capped relaunch counter; activated-but-dead runs cost an
   `infra_retries` increment (own generous cap), never `max_attempts` — which
   counts only user-code failures. Successor runs carry forward core's
   `SUCCESSOR_CARRIED_RUN_COLUMNS` (the run-DB pointer, `wake_event`,
   `event_payload`, and `wake_step`) on **every** path that creates one (the
   sweep, the worker-side fail-with-retry, a saga's rollback pass, and
   `retryTask`'s revival from the task's top run). Every other runs column a
   successor sets for itself: its identity and attempt, its state and
   availability, `created_at_ms` at the parent's failure instant (a revival's
   own instant), fresh claim, lease, heartbeat, and relaunch fields, no
   outcome, and its own fence stamp. The successor-carry cases
   (`conformance/src/successor-carry.ts`) are generated from the SQL corpus:
   every statement of the corpus that inserts a run is a case nobody lists.
   Some scenario must make that very statement insert a run, and the run is
   judged as its batch left it: it carries what the run before it held, or, as
   a task's first run, nothing; every column of it is carried or its own; and
   it is created at the instant of the row its batch stamped. A batch that
   inserts a run and that no scenario reaches fails, and so does a label a
   scenario drives to which the corpus gives no run insert, so a new path
   cannot carry nothing unnoticed, as a revival once did. The enumeration is
   the corpus's: the corpus test holds the corpus to what the stores compile,
   and only together with it are these cases closed.
3. **Events never fan out into other runs' DBs.** `emitEvent` is scheduler-plane
   only: first-write-wins event row + flip waiting runs to pending with the
   payload parked on the run row (`event_payload`, as in Absurd's `r_` table).
   The woken worker materializes its own checkpoint into its own run DB on
   resume. Delivery is therefore durable-at-materialization, not
   durable-at-emit as in Absurd — so the undelivered window is first-class:
   the flip marks the wait row `delivered` instead of deleting it; the resuming
   worker deletes it in the same act as materializing (run DB first, then the
   fenced wait-delete — a crash between re-materializes idempotently); the
   sweep copies `wake_event`/`event_payload` onto retry runs; and event cleanup
   never GCs an event row with outstanding `delivered` waits. Ordering per
   branch: on the already-emitted branch the payload checkpoint goes to the
   run DB first, then the fenced scheduler ack; on the not-yet-emitted branch
   there is nothing to checkpoint — the scheduler wait batch is the only
   write, and materialization happens on resume. A crash between re-runs
   `awaitEvent` idempotently. Two SDK invariants, explicit: waits are strictly
   serial (one outstanding `awaitEvent` per run — combinators over events are
   unsupported, enforced by the suspend-on-await SDK shape), and events are
   **one-shot** — repeated deliveries embed an occurrence id in the name
   (Absurd's own documented pattern, `shipment.packed:${orderId}`); iterable
   hooks are explicitly out of scope for v1.
4. **Spawn latency & pool protocol.** Run-DB creation (~100ms + the ~2.5s
   readiness race) comes off the hot path via a warm pool of pre-created DBs,
   with crash-safe assignment: (1) pool-claim CAS stamped with a spawn token;
   (2) write the claim/manifest row *into* the pooled run DB; (3) pool-entry
   CAS `assigned → committed` (fenced by the spawn token — failing here means
   the janitor condemned the entry: abort and retry with a fresh DB); (4)
   scheduler task INSERT. Janitor rule: only entries still `assigned` past TTL
   are condemned and destroyed — never returned to the pool (DB creation is
   cheap, double-assignment is not); `committed` entries past a much longer
   TTL with no scheduler row are also destroyed, and as a belt-and-braces
   fence the worker's first activation cross-checks the run-DB manifest's
   task/spawn-token against its launch payload, failing closed on mismatch. Stated honestly: dedicated placement needs
   a paid plan (Free caps 100 DBs org-wide); Platform-API create/delete rate
   limits are unpublished (empirical probe in Phase 5); and when the pool is
   empty, spawn degrades to `inline` placement rather than blocking on DB
   creation.

**Scalability — two independent axes, stated honestly.** The goal is not "no
central point" (impossible: two workers must agree on who executes a run, so
*some* serialization per run is irreducible) but "no *global* central point" —
and on that axis everything fans out. **Axis 1, throughput:** transitions/sec
per shard is bounded by the commit ceiling (§1.3) and scales ~linearly with
shard count — shards per tenant/queue, or per hash-slice of a hot queue, with
two stated costs: slicing weakens queue-wide oldest-first fairness to
per-slice ordering, and sliced queues **forgo emit/await events entirely**
(events are queue-global by contract; an "event-home slice" would reintroduce
the exact cross-DB lost-wakeup race rule 2 forbids, so it is not an option).
**Axis 2, volume:** Turso meters rows-written **per organization, not per
DB** — sharding multiplies throughput but not the write budget. On paid plans
volume is a linear cost (overage ≈ $0.75–1 per million rows, i.e. a few
dollars per million task lifecycles); on Free it is a hard fleet-wide stop
(`BLOCKED` — in which state ticks fail closed and everything stalls until the
quota resets, so usage-API alerting is part of the ops surface, §6 Phase 5).
One honest caveat on the transitions-not-steps claim: throttled heartbeats
are a *time-proportional* scheduler write (∝ concurrent leased runs ÷
cadence) — negligible for short tasks, but a real metered term for many
concurrent long-running runs. Drivers scale as N stateless loops leased **per driver, not per
shard** — one heartbeat row per driver carrying its assigned shard set keeps
the registry genuinely read-mostly — with jittered lease expiries and an
adoption cap (at most M orphaned shards claimed per tick) so a dead driver's
portfolio drains over a few ticks instead of stampeding; orphans degrade to
cron-sweep latency until adopted. The registry (tenant/queue → shard) stays
cacheable and itself shardable. This is Cloudflare's scaling story without
the branding — per-object serialization over a sharded substrate, no global
queue — plus a metered bill Cloudflare hides.

### 3.9 The pluggable ports and the advisory-signal rule

The system decomposes into five ports. One invariant makes the decomposition
safe: **the scheduler lease is the only source of truth for execution rights;
every other signal is advisory** — it may be lost (lease timer recovers),
duplicated (fences no-op), late, or wrong under split-brain (fences reject
stale tokens) — and advisory signals get exactly one write:
`expireLeaseNow(queue, runId, claimToken)`, i.e. they may only *accelerate* what
the lease timer would do anyway, never directly complete or fail a run. It
returns true only when that exact queue/run/token still names a running lease,
the stored expiry is a native integer strictly in the future, and a task with
the same id and queue owns the run; the write then shortens the lease to the
database instant. Every mismatch, invalid expiry, or already-expired lease
stutters.

1. **SchedulerStore** (dialect port: Postgres | MySQL | SQLite/Turso) —
   scheduling only, every method one fenced idempotent tx/statement, DB-side
   time: `spawn`, `claim(claimToken,k,lease)` (increments `claim_gen`),
   `activate` (per-claim generation CAS, §3.2; re-extends the lease),
   `heartbeat` (returns lease state so zombies learn they're dead),
   `reschedule`, `complete`, `fail` (retry policy in core, applied fenced),
   `sweep` (expired leases + cancellation, classified by activation state),
   `expireLeaseNow(queue, runId, claimToken)`, `emitEvent`/`registerWait`
   (worker-initiated registration is claim-fenced like every worker write),
   `awaitTaskDone` (the same registration for a child's completion event, §3.2),
   `nextWakeAt`, and `driverHeartbeat` — an observability-only upsert of the
   driver's liveness row (`drivers` table: queue+driver id, last beat, expiry at
   twice the beat cadence; each beat also deletes expired rows so the registry
   is self-cleaning). Nothing in the protocol reads it; a failed beat costs
   nothing but visibility.
2. **Launcher** (execution transport, agnostic on "how"):
   `launch({runId, attempt, claimToken, claimGen, shard, deadlineHint}) →`
   `accepted` (fire-and-forget ack — may still be lost) |
   `ended({runId, claimToken, kind})` (sync HTTP: outcome observed inline — a
   reliable Ending carrying the exact launch identity; reconcile makes no
   write unless both fields match the invocation; legal only for drivers
   holding bounded launch slots, including the one-slot dogfood host — general
   serverless ticks always fire-and-forget, §3.1 step 3) |
   `launch-failed` (transport-level rejection → fenced immediate relaunch —
   still counted by the relaunch counter, since "never ran" is the launcher's
   claim, not a guarantee).
   `launch` takes an optional second argument, `{ signal }`. The signal fires
   once the caller has stopped waiting for the call, which for the resident
   driver is when its launch deadline passes (§3.1). For the outcome an abort
   means nothing: the caller has already reconciled the launch as
   `launch-failed`, exactly as it does for a call that never settles, and it
   reads nothing the launcher answers afterwards. A launcher may use the signal
   to let go of what the call holds, and may ignore it: a launcher that declares
   the invocation alone still satisfies the port, and a caller may pass no
   options. A launcher never reads the signal as evidence that the run did not
   start, and never as a reason to stop a worker. The worker may hold the
   launch, and the lease stays the only recovery. What can start a second body
   of a run is the timeout, not the abort, and it could before the signal
   existed. The failed launch expires the lease of a run whose body may still
   be executing. A heartbeat that comes first revives that lease. Otherwise the
   next sweep fails the run with `$ClaimTimeout`, and a successor run executes
   the body again. That is harmless because the successor runs under a claim
   token of its own, so the first body's late completion carries a stale token
   and writes nothing. Existing cases hold the pieces: `sync ended:crashed
   AFTER activation accelerates a $ClaimTimeout successor` in
   `packages/driver/test/tick.test.ts`, and in the shared conformance suite
   `rejects stale tokens and stale generations after a re-claim`, `a stale
   token writes nothing and throws LeaseLostError`, and `expireLeaseNow is
   advisory: a live heartbeat revives the lease`. No case drives the whole path
   through the HTTP transport. A driver of a SYNC launcher runs without the
   launch deadline, so its calls are never aborted.
3. **EndingFeed** (runner-termination log; honest contract: at-most-once,
   duplicated, delayed, split-brain-capable): events
   `{queue, runId, claimToken?, endedAtEpochMs, kind:
   completed|failed|crashed|timeout|unknown}`. A token-bearing consumer calls
   `expireLeaseNow` only for that exact `(queue, runId, claimToken)`; a
   mismatched signal stutters. Tokenless signals make no write until PR6.4 adds
   the spec-first atomic heartbeat-cutoff operation: it must read the run's
   current token, prove no heartbeat landed after the ending's cutoff, and
   expire that same claim in one store action. A separate read followed by
   `expireLeaseNow` races a new claim or heartbeat and is forbidden. Feed loss
   therefore costs only acceleration, never correctness.
4. **RunStateStore** (data plane, §3.8): `load`, attempt-guarded
   `saveCheckpoint`, streams; placements inline | per-run DB | local file+sync.
5. **WakeSignals** (optional accelerators): `ping(shard)`, `alarmAt(shard,t)`,
   external cron.

Failure taxonomy → port mapping: lost fire-and-forget launch = claimed but
never activated → sweep sees `activated_gen < claim_gen` at lease expiry → relaunch
without burning an attempt (this is why activation is separate from claim).
Sync launch = a Launcher whose exact-identity EndingFeed is inline and reliable
— identical reconcile path, better p50. Catastrophic ending =
`expireLeaseNow` → reclaim now instead of at lease expiry. Split-brain "death"
of a live zombie = the same
brief-overlap window lease expiry already tolerates; the zombie's scheduler
writes die on the stale token, its checkpoints on attempt guards, and its next
`heartbeat` tells it to exit. Feed totally lost = reclaim latency degrades to
the lease timeout; correctness unchanged.

**The local HTTP transport's lifecycle.** The driver package's HTTP `Launcher`
and its two loopback servers (the worker's `/launch`, the resident driver's
`/wake`) hold no connection for longer than somebody waits for it:

- The launch request carries the caller's signal, so it ends when the driver's
  launch deadline passes. A worker that accepts the connection and never
  answers holds the driver's connection until then and no longer. The
  connection pool under `fetch` may open one idle connection to the same
  address once an aborted one is gone, and closes it on its own keep-alive
  timer.
- The ping a worker sends after a pass is never awaited, so it carries a
  deadline of its own: five seconds on the injected clock, after which the
  request is aborted. A ping that is answered leaves no timer behind.
- Both servers give a connection ten seconds to deliver its headers and thirty
  for its whole request, where the platform's defaults are sixty seconds and
  five minutes. The platform checks its connections every thirty seconds, so a
  stalled one ends within its limit plus that. The limits bound this process's
  own stalls as well as a client's: a request that arrived whole is answered
  408 when the event loop stalls past the limit between accepting the
  connection and first reading it, where the platform's sixty seconds tolerated
  a longer stall. With these numbers that takes a stall of more than ten
  seconds that begins right after an accept. The cost is one failed launch,
  which the lease recovers.
- A request that is answered before its body is read, or whose body nobody
  reads, leaves its kept-alive connection usable, because the platform discards
  what is left of a request body once its response has finished. The transport
  adds nothing to that, and a case on each server holds it on every route that
  answers early. A launch body past the 64 KiB cap is the exception: it is
  answered 413 and its connection is torn down, because its client may still be
  sending.
- The worker server's `close()` stops accepting, which ends the idle kept-alive
  connections, and then waits for every connection that is still open. One that
  holds a request is read, answered and run, and once `close()` has begun every
  answer carries `connection: close`, so a connection ends after its answer is
  written and is never kept alive for a request the server will not take. An
  ack is therefore never dropped by the shutdown: a dropped ack is a failed
  launch counted against a run that ran. One that never sent a byte is waited
  for as well, because the platform counts a connection as active until it has
  been answered once, and it holds `close()` for the whole bound. The
  connection that the pool under `fetch` opens after an aborted launch is one
  of these for about four seconds. Measured in review: a silent client held
  `close()` for 5.0 s, where the old `close()` took no time, and the pool's
  connection held it for 3.9 s when `close()` came 100 ms after the abort. The
  wait is bounded by five seconds on the injected clock, because a closed
  server no longer enforces the limits above. What is left is then
  force-closed, and `close()` resolves once the passes in flight have finished.
- The wake server's `close()` ends every connection at once. Nothing there is
  worth a wait: a wake reaches the loop before its answer is written, and the
  answer tells the pinger nothing. Left alone, a client that connected and sent
  nothing, or that held a request half sent, would hold `close()` open for as
  long as it liked.

Any combination of implementations across the five ports is correct, because
the only load-bearing component is the lease in port 1 — that is the
pluggability guarantee.

### 3.10 Sagas: per-step rollbacks (modeled on Cloudflare's June-2026 API)

Compensation is declared per step, co-located with the forward action —
`ctx.step(name, fn, { rollback, rollbackConfig })` — and engine-triggered,
never user-triggered (no Temporal-style explicit `compensate()` call):

- **Trigger**: rollback runs only when the task's terminal failure is decided:
  its retries are exhausted, it threw FatalTaskError, or a sweep failed it at
  an infrastructure cap (decided below). An error the user code catches and
  survives never triggers rollback, and neither does a cancellation.
- **Eligibility & order**: every started-or-completed step that registered a
  rollback is eligible (the handler receives `{ output, error, ctx }` with
  `output === undefined` when the forward step never persisted — handlers
  guard on it); handlers run in **reverse step-start order**.
- **Mechanics on this engine**: a saga's durable state is checkpoints under
  reserved names (core `sagas.ts`). A user step name cannot begin with `$`, so
  no step can take one. There is no schema change and no migration.
  - `$started:<step>` is a step's START marker, and its state is the step's
    ordering index. `<step>` is the step's storage key, which already carries
    `#<count>` for a repeated name.
  - `$rolling-back` is the phase marker. Its state is the failure that decided
    the task's end, which every rollback handler is handed as `error`. The
    task result reports the reason of the write that ends the task. The SDK
    passes the marker's failure when it finishes or halts a saga. A sweep cap
    or a cancellation that ends the task inside the phase records its own
    reason, and the store keeps whatever reason a caller of the port passes.
  - `$rollback:<step>` says the rollback of that step ran. It is the
    `rollback:<step>#<count>` step above, under the reserved prefix.
  - `$rollback-tries:<step>` holds a rollback's failed attempts,
    `{ tries, errorJson }`. The store names it and counts it: a failed rollback
    hands over the step and the failure of this attempt, and the store writes
    one attempt past the last one it can read. The paragraph on the store's
    count, below, has the two edges of that.

  On terminal failure the run enters the rolling-back phase; the task function
  re-runs, memoized steps skip and re-register their closures, and the SDK
  executes handlers as durable steps with their own `rollbackConfig` retry
  budgets on the normal claim/lease machinery. Crash mid-rollback resumes
  exactly where it died. This is strictly simpler than Cloudflare's
  replay-plus-RPC-stub reconstruction because re-execution is already our
  model.
- **Failure semantics** (matching Cloudflare exactly): a rollback step that
  exhausts its retries or throws FatalTaskError marks the rollback outcome
  `failed` and halts the remaining handlers; the task still terminates in
  `failed` either way. There is **no distinct "compensated" terminal state**.
  The rollback outcome `{ outcome: 'complete' | 'failed', errorJson }` is a
  separate field on the task result. Rollback handlers must be idempotent
  and use distinct idempotency keys (`<id>:rollback-<step>`).
- **Modeled first**: `specs/Sagas.tla` models the rolling-back phase ahead of
  its SQL, and TLC checks it. The model settles these points, and the
  implementation maps its batches onto the model's actions:
  - A step that registers a rollback writes a START marker, carrying its
    ordering index, BEFORE its body runs. A step commits only after its body
    returns, so without the marker a step that started and never persisted
    leaves nothing for a rollback to find. The index is first-write-wins: the
    SDK writes it only when the step has none, only the lease holder writes
    checkpoints, and the next index is one past the highest handed out. So a
    step retried by a later attempt keeps its place, and no two started steps
    share one. Steps do not start concurrently on the pass that runs them: a durable call made while a
    registered step is still writing its start marker is refused as a nested
    call, exactly as one made while a step's body runs, so two registered
    steps under `Promise.all` fail the task as two unregistered ones do. The
    pass that runs the first step refuses the group; a pass that replays the
    step from its memo raises nothing, so an outage on the failing pass's own
    `fail` call lets the next pass admit it and start both (section 3.2, "Durable
    calls started together", which names the gap). The
    model keys the index by saga generation because a fresh
    revival would forget it. Under the decision below no revival follows a
    saga, so a task has one generation and the key is not needed.
  - The terminal decision and the phase marker are ONE batch, whoever decides:
    the worker's `fail`, or a sweep. As two steps, a crash between them leaves
    a failed task that no worker will run again, and its rollbacks never
    happen.
  - Once the phase is entered no forward step starts or commits, and the task
    cannot complete. The next rollback is a function of durable state alone,
    the pending step that started last, so a pass that resumes after a crash
    derives the same sequence.
  - Rollback passes run after the task's user attempt budget is spent, so the
    phase admits runs past it. Each rollback's spent attempts are durable with
    the rollback, and they are never given back.
  - A rollback that fails for good ends the task in the batch that records
    its last failed attempt. A rollback is recorded as done only when its
    compensation happened. An infrastructure cap that ends a task inside the
    phase ends the saga there, and the outcome is `failed` exactly when a step
    that started is left uncompensated.
  - A cancellation in the forward phase triggers no rollback: only a terminal
    failure does.
  - A rollback pass replays the task function as the failed run did, and the
    replay hands memoized results to the task in the order the first pass
    recorded them (section 3.2, "The order results reach the task in"), so two
    flows that share a step name re-register each rollback with its own output.
    The replay ends at the first call that has no memo, and a flow that it holds
    for its turn registers its rollbacks after that, so the pass waits until no
    result of its replay is held before it decides which rollbacks are owed.
- **The batches**, each mapped onto one action of the model. Nothing here is a
  new kind of statement: a rollback pass is the failed run's successor, and
  every saga checkpoint is an ordinary fenced checkpoint write.

  | Model action | Batch | What it does |
  | --- | --- | --- |
  | StartStep | `set-checkpoint` of `$started:<step>` | One SQL shape for every checkpoint. The phase predicate is one expression over the name. |
  | UserTerminal | `fail` with no retry, or with a retry the budget refuses | Places the rollback pass, writes the phase marker, and the task follows the pass. The terminal arm yields to the pass by id, so nothing ends. |
  | InfraCap | the cap arm of `sweep:lost-launch`, and `sweep:claim-timeout` at the infrastructure cap | The same three statements. The sweep reports `rollback-started`. Inside the phase each ends the task as it always did. |
  | RunRollback | `set-checkpoint` of `$rollback:<step>` | Admitted only inside the phase, and through no other batch: a suspension's marker is held to the same predicate over the name, and a suspension runs only before the phase. Any other checkpoint is admitted only before it. |
  | RollbackRetry, RollbackHalts | `fail-rollback` | Its own port method, `failRollback`, and its own label. The port takes the step and the failure of this attempt. The store first reads the rollback's last attempt record, under the read label `rollback-tries`, and the batch writes the record one attempt on, under the name the store builds from the step, behind the failure. With a retry a pass follows, past the user budget. With none the task ends. Refused outside the phase. |
  | FinishSaga | `fail` with no retry, inside the phase | Ends the task with the reason the caller passes, which the SDK makes the failure that began the saga. |
  | Cancel | `cancel-task`, `sweep:cancel` | Unchanged. A caller of `cancelTask` may ask that a saga be spared, which is Cancel under "refused": the compare-and-set then also requires that the task holds no phase marker. |
  | Revive | `retry-task` | Refuses a task whose saga began. |

  A failed rollback is a separate port method, not an option of `fail`, so that
  nothing which forwards `fail` can drop the attempt record, and because a
  batch label is one SQL shape: labels are the addresses the fault matrix and
  the poison matrix enroll by. `fail-rollback` is a terminal label, so the
  child-task cases, the PostgreSQL terminal lock case, both matrices, and the
  saga endings case each reach it from the list of terminal labels.
- **The forward phase is frozen by the store.** Inside the phase it refuses a
  forward checkpoint, a completion, a suspension, which commits a marker, a
  wait registration, which would park the pass on an event that may never
  come, and a child spawn. A child is forward progress, as a step is: it
  would run work the saga is about to compensate, and the checkpoint that
  records it for its parent is refused already, so no later pass could find
  it. The child's insert carries the phase as a required bind beside the
  parent's live claim, as the checkpoint write, the suspension, the failure
  and the wait registration carry theirs. Those four may answer that the
  phase asks nothing of them, and a child spawn may not: its bind is a
  predicate and never open. So the test is atomic with the insert, and a
  store does not compile until it has said what the phase asks of a child
  spawn. A child the forward phase spawned is still found by a
  replay in either phase, because finding one creates nothing. Neither model
  holds this guard, and neither has to. `SpawnChild` of ChildTasks.tla asks
  only for a running parent, so a store that refuses more runs a subset of
  that model's behaviours and keeps every safety property of it. No liveness
  property needs a spawn inside the phase, because a pass in the phase cannot
  await, so it could never read a child's outcome. The `spawn` label maps to
  the model as it did.
  Two names are the engine's alone in either phase: the phase marker,
  which only the batch that decides a failure writes, and a rollback's attempt
  record, which only the batch that fails a pass writes. A lease holder's
  plain checkpoint write is refused both, and so is the marker a suspension
  commits for its caller. A rollback's name is admitted through a plain
  checkpoint write inside the phase and through nothing else: a suspension,
  which runs only before the phase, refuses it, because a rollback recorded
  that early leaves its step owed nothing when the failure is decided. A
  failed rollback commits no name of its caller's: its port takes the step,
  and the store builds the attempt record's name, so no other name can reach
  that batch. A plain checkpoint write and a suspension are the two batches
  that take a caller's checkpoint name, and one conformance case holds the
  whole table: each of the two against every reserved name, in both phases,
  refused or admitted only in its phase.
  A reserved name is matched byte for byte on every dialect, so a
  name in another case, or padded with a space, is a plain name everywhere.
  The MySQL store casts the reserved literal to binary to get that, because a
  bind compared with a literal there takes the connection's collation, which
  folds case and pads spaces. So no caller of the port, a worker in another
  language included, can forge a saga, replace its cause, or spend or
  miscount a rollback's budget. `reschedule` and `defer-launch` stay open, because a build without
  the task's handler must still be able to defer a launch. The SDK never asks:
  the first durable call with no memo ends a pass's replay. An emit is the one
  durable call with no memo at all, and the store cannot freeze it, because an
  emit belongs to no run. The SDK freezes it: a rollback pass's replay emits
  nothing and goes on, so the steps after it still register their rollbacks.
  An emit the forward pass did reach is first-write-wins, so skipping it
  changes nothing. A rollback handler is a step of its own and may emit.
- **The completion event** is a task's first terminal outcome, so the batch
  that enters the phase writes none, and each batch that can end a task writes
  exactly one when it ends a task that is rolling back. A parent awaiting a
  rolling-back child sees nothing until the saga ends. One conformance case
  runs over every terminal label, and its list of endings is a record keyed by
  the label type, so a new terminal label does not compile until it says how
  it ends a saga.
- **Budget accounting.** A rollback pass is one ordinal past the spent user
  budget. The batch that places it sets the task's `max_attempts` to the
  pass's own user ordinal, derived from the failed run as `attempts` is, so
  every existing accounting invariant holds as it stands. The consequence is
  visible: `attempts` counts rollback passes. A task that failed on its first
  attempt and rolled back in one pass reads two attempts. An infrastructure
  retry of a pass spends none of it. A rollback pass replays as the run that
  failed: `ctx.attempt` reads that run's attempt on every pass, however many
  passes the rollbacks take, because a pass that replayed as a later attempt
  would find no memo for a step named after the attempt. The replay-equivalence
  harness draws such steps in its sagas, with a rollback that fails once so
  that a second pass follows the first. A handler that names
  steps after the attempt still cannot register the steps of its earlier
  attempts, which no replay reaches. The saga compensates what it can in
  order and then halts, naming the step it could not reach.
- **The rollback outcome is derived, and stored nowhere.** When a task result
  is read, the outcome is `failed` exactly when a step that started has no
  `$rollback:` checkpoint, and `complete` otherwise, for an ended task whose
  saga began. `errorJson` is the failure of the rollback that ended the task:
  the attempt record the task's last run wrote. An attempt record is written
  only by the batch that fails its run, and a failure with budget left places
  a pass, which becomes the task's last run. So an attempt that ended nothing
  is never named, and a saga that a cancellation or a cap halts after such an
  attempt names no rollback error. What an operator loses is that attempt's
  error in the task's result. It is still in the `$rollback-tries:<step>`
  record, which `getCheckpoints` reads. The outcome cannot disagree with the
  checkpoints, and no checkpoint of an ended task changes.
- **Who sees the rollback outcome.** `getTaskResult` reads it, and the hosted
  inspect route shows it beside the state. A parent that awaits the child does
  not see it, and the completion event is why. The wire is not the obstacle. A
  build that predates the field reads the payload's state and the two fields
  it knows, and ignores any other, so an added field would ride through a
  rolling deploy, and a core test holds that. The writer is the obstacle. A
  terminal batch binds a payload that was built before the batch ran, and the
  rollback outcome is a fact only that batch's SQL knows: whether the saga
  began, and whether a rollback is still owed, are read from the checkpoints
  inside the batch, in a cancellation and a sweep as much as in a failure.
  Choosing among bound payloads in SQL would need the saga predicates in the
  select list of the event's follow-on insert, which the statement tree
  refuses as raw fragments, or a second representation of those predicates as
  tree nodes. Until the predicates are nodes, the outcome is read from the
  child's task result, and the parent's view stays open in BUILD.md.
- **A saga with nothing to roll back skips the phase.** The task fails as it
  did before sagas, and its result carries no rollback field. The model calls
  that saga complete at entry and allows the skip. The engine records nothing
  for it, which is the one place it says less than the model.
- **The SDK.** A registered step writes its start marker and then runs. A pass
  replays the task function so every memoized step registers its closure with
  what it returned, and a step that started and never persisted registers with
  no output. However the replay ends, its ending means nothing: the failure is
  decided. One limit follows from replaying to register. A step that started
  and never persisted throws the engine's phase signal on a rollback pass,
  where its body threw its own error before: the body does not run again, and
  its error was never stored. A handler that caught that error and went on to
  start further registered steps must catch the signal too. If its `catch`
  lets through only its own error class, the replay ends there, the later
  steps register no rollback, and the saga halts as failed with nothing
  compensated, because no earlier step is compensated ahead of one that cannot
  be. The halt names both steps, whether or not the step that ended the
  replay registered a rollback. Storing the error would not close this: an
  error rebuilt from storage is no instance of the handler's class either.
  Then each rollback owed runs as a step of its own, the step that
  started last first. A failed rollback is counted with the failure and
  retried under its own budget, three attempts and the task's retry strategy
  unless `rollbackConfig` says otherwise. Four things halt a saga for good: a
  FatalTaskError, a spent budget, a saga checkpoint that cannot be read, and a
  step owed a rollback that the replay did not register, ahead of which no
  earlier step is compensated. Options that cannot be kept fail the task for
  good before the body runs and burn no retry. The worker reports
  `rolling-back`, `rolled-back`, or `rollback-failed`.
- **Rolling deploys.**
  - A worker of an older build that claims a rollback pass replays the task
    function as a forward pass. The store refuses what it tries to commit, so
    the lease story recovers the run, and the infrastructure cap bounds it and
    ends the saga where it stands. The body of the first step it has no memo
    for does run once more before its checkpoint is refused, as a step's body
    may on any retry. A failure it reports with a retry is capped like any
    other, which halts the saga.
  - A terminal failure decided by a build that predates sagas has no saga arm.
    The task ends, nothing rolls back, and the result carries no rollback
    field. The rollback stays owed: if the task is revived and a build that
    knows sagas decides its next terminal failure, the phase is entered.
  - A step that committed before its code registered a rollback has no start
    marker, so no saga knows it started, and it is not rolled back.
  - A task that failed before this build has no saga checkpoints, and nothing
    about it changes.
  - `failRollback` took the attempt record from its caller before it took the
    step. Two builds against one database need no staging. The record keeps
    its name, its format, and its bytes, because both builds write core's one
    encoding. A worker of an older build counts one past the record it read
    and its store writes what it is handed, and a newer store counts one past
    the same record, so passes handled by either build in any order leave
    the same rows. A conformance case plants a record as an older build
    wrote it and sees the count go on from it, and holds the stored text byte
    for byte. The store's count holds only for a pass that a newer build
    handles, as any guard added to a batch does.
  - One process that mixes package versions, an older SDK handed a newer
    store or the reverse, is no supported install, and this change does not
    make it one. Measured: the type checker refuses both pairings. Read, not
    run: released packages pin core exactly, so such a process runs two
    copies of core, and the SDK recognises a store's lost lease by instance,
    so every lost lease there is already booked as a user failure. Measured,
    for a caller that ignores the types: a caller of the newer shape against
    the older store is refused by the statement builder before anything is
    sent, on all three dialects, and a caller of the older shape against the
    newer store is refused on all three before anything is read or sent. The
    port's one check (§3.4 rule 10) answers it first, as it answers any
    string the port requires that was left out: `InvalidDurableStringError`,
    which is a TypeError by its class and inside the port's refusal family,
    saying that `rollback.stepKey` was left out. The entry's own reader
    refuses the same shapes with a TypeError that says what the port takes,
    for a caller that reaches the entry with no check in front of it.
    Measured with the older SDK over a store that refused with the reader's
    TypeError: the worker books the refusal as a user failure, and the `fail`
    that follows inside the phase halts the saga. Read, and not run again:
    the worker sorts a store call's rejection into infrastructure or not, by
    its origin, and neither refusal is infrastructure, so the booking does
    not depend on which of the two answered. The task ends `failed` with the
    refusal as its reason, the rollback outcome is `failed`, no attempt
    record is written, and the rollback's own budget is not honoured.
    Nothing foreign is written, and a rollback that succeeds is untouched,
    because its write is a plain checkpoint.
- **What it costs.** On PostgreSQL every failure sends one more query than
  before, nine where it sent eight, because the rollback pass is gated on the
  failure alone and so is sent, matching nothing when no rollback is owed.
  A completion and a checkpoint send what they did, eight and four. A failed
  rollback sends ten, one more than a failure: the store first reads the
  rollback's last attempt record, a batch of one read. The store
  decides whether a rollback is owed from its own rows. A caller's hint that
  none is would be a second account of those rows, which a worker of an older
  build could not give. A test pins the count for each batch a saga touches.
  A child spawn tests its parent's phase by one seek of the checkpoints key,
  the task and the marker's name, and a plan pin on each dialect holds that
  on the statement the store sends.
  A saga read reaches its checkpoints by their key, the task and the name. One
  name is one row of it. The names under a prefix, which are the start markers
  and the attempt records, are one range of it on libSQL and MySQL, where a
  name compares by its bytes, so the failure of a task and a read of its
  result cost the same whatever the task has checkpointed. On PostgreSQL a
  name ordered under the database's collation when these reads were built,
  and that range was not sound (§3.4), so there the names are tested one by
  one among the task's own checkpoints: a walk keyed by the task, which grows
  with what the task has checkpointed. From schema version 7 on the range is
  sound there too (§3.4), and the reads still walk: BUILD.md records reading
  them as ranges as an option under PR3.4. There the attempt record is read
  only for a failed task whose
  saga began, which spares every other result read that walk, and the plan pin
  holds the guard. libSQL and MySQL carry no such guard: their read is one
  seek into a range of the key, empty for a task with no attempt record, so a
  guard would change no result of a history the store can reach and spare no
  walk, and nothing could hold it. On rows no history builds the three
  differ. A task row set to `cancelled` by hand under a running pass, whose
  rollback then fails for good, names that rollback's error on libSQL and
  MySQL and none on PostgreSQL. The engine's invariants name those rows while
  the pass runs, as a terminal task with a live run, and nothing names them
  after it.
  A plan pin on each dialect holds what that dialect does, over the statements
  the real operations send.
- **The store counts a rollback's failed attempts.** `failRollback` takes the
  step and the failure of this attempt, and core builds the attempt record
  for every dialect in one place: its name, `$rollback-tries:` and the step,
  and its state, one attempt past the last one stored. No record, or one that
  cannot be read, counts as none, which is what the SDK counts when it halts
  a saga on such a record and its halt is written over it. The count stops at
  the largest safe integer: one past it is no count the decoder reads, so a
  record that held it would read as none, and the attempt after it would be
  stored as the first. Only a record an older build's store wrote can sit at
  that bound. The failure is recorded all the same, never refused, and a
  count at the bound still says the budget is spent. So a caller of the
  port chooses neither the name nor the count. Over a record the store can
  read, the count goes up by one or stays at the bound, and a spent attempt
  is never given back, which is the model's TriesOnlyGrow. Over a record the
  store cannot read, the count starts again at one. Through the SDK that
  happens only beside a halt, which ends the task. A direct caller of the
  port that asks for another pass over such a record gets every spent attempt
  back, as it could at any time before the store counted, when the count was
  the caller's to choose. The last record is read before the batch, under the
  read label `rollback-tries`, and the count cannot go stale between that
  read and a batch that wins. That rests on one invariant with four legs. A
  test holds each of the first three, and the fourth is a premise about
  executors that no test holds. Only
  `fail-rollback` writes an attempt record: the reserved-names table refuses
  that name at the two batches that take a caller's checkpoint name, in both
  phases. It wins only under its caller's live claim: the generated
  stale-token column holds that for every write label that takes a claim
  token, `fail-rollback` among them, and a saga case hands `fail-rollback` a
  token the claim never had, and the same call replayed after it won, and
  sees each refused with the count left as it was. A live task has one live
  run: the engine's invariants hold that over conformance cases, simulations
  and every fuzz walk. The read is current: it sees every attempt record that has
  committed. It is a batch of reads, outside the write's transaction, and
  the executor contract lets a replica serve a batch of reads. An executor
  that took that at its word could count from a replica that lags, and the
  store would write N where N + 1 is due. What holds this today is that no
  executor in the repository sends a batch of reads anywhere but the one
  target it was opened on, and every fixture's target is a primary. No
  fixture has a replica, so no test can show it. The exposure is older than
  this read: a worker's memo read, `get-checkpoints`, is a batch of reads
  too, and the SDK counted from it before the store counted. The port has no
  way to ask for a current read, and BUILD.md records that as an option under
  PR3.4. So between the read and a batch that wins no other batch
  can have written the record, and a copy or a replay of the same call has
  read a count that may be stale and loses the compare-and-set. A future
  label that wrote an attempt record outside the claim of the task's one live
  run would break this: the read could then go stale, and that label would
  have to take the count inside its own batch. Every fuzz walk also holds the
  count it finds stored to the failed attempts it saw recorded. What stays
  the SDK's to keep is the budget: the store is told whether another pass
  follows and does not know a rollback's `maxAttempts`, so the one cap it
  holds itself is the run ordinal's bound on a pass.
- **Decided by the maintainer.** The model isolates three questions, each as
  one constant, and is checked under both answers. These are the answers the
  implementation is built under:
  - Cancelling a task that is rolling back HALTS the saga. The remaining
    rollbacks never run, and the outcome is `failed` exactly when a step that
    started is left uncompensated. A cancellation that lands after the last
    rollback records `complete`. This is what cancellation does to any live
    task. A caller that must not halt a saga asks for that: `cancelTask` takes
    `unlessSagaBegan`, and the store's cancel compare-and-set then carries one
    more conjunct, that the task holds no phase marker. The conjunct is in
    the statement that cancels, so no read of the caller's decides anything.
    A saga that begins beside the call is not halted by it: the call answers
    false and writes nothing. One statement is not what makes that so, and
    what does differs by dialect. On libSQL a write batch runs whole under
    the database's one writer, so the cancel runs before the failure that
    begins the saga or after it, and after it the conjunct reads the marker.
    On PostgreSQL the two batches are two transactions, and a subquery reads
    the snapshot its statement began with. A cancel that began while the
    failure was still open would wait at the task's row, wake after the
    marker was committed, and not see it. What closes that is the lock: the
    cancel and every batch that can end a task, which are the batches that
    can begin its saga, take the task's completion-event lock before their
    first statement (§3.2, rule 2 of §3.4). So the cancel's statement does
    not begin until the failure has committed, and it reads the marker. On
    MySQL the cancel takes the same lock in the same order. A conformance
    case holds the outcome on three dialects: the failure that begins the
    saga is held open at the task's row, the sparing cancel is issued beside
    it, the cancel answers false, and the rollback pass stands and runs.
    With the lock left out of `cancel-task` by hand, that case fails on
    PostgreSQL: the cancel answers true, and the task and its rollback pass
    are cancelled. With the same plant on MySQL the case still passes, so it
    does not show the lock to be what holds the outcome there. The fuzz
    walks also send the sparing cancel, and a walk fails if one that the
    store answered true left a task that holds the marker. Half of the
    cancels a walk draws while it holds a run are sparing, and one in six of
    those it draws while it holds none, and a walk need not send one: of 60
    walks of 100 steps on libSQL nine sent none, and 39 of the 178 cancels
    that cancelled a task were sparing. What is held is a floor over a
    shard of walks, that at least one sparing cancel cancelled a task. The
    sparing cancel is
    the model's Cancel under `CancelMidRollback = "refused"`, which
    `SagasCancelRefused.cfg` checks. The label is `cancel-task` still, and
    the corpus holds the conjunct as the label's second variant. Left out,
    the option changes nothing. The operator CLI's `cancel` passes it unless
    it is run with `--halt-rollback` (section 3.11).
  - `retry-task` REFUSES a task whose saga began. Reviving it without
    forgetting its rolled-back steps is unsound under any rule: the forward
    replay would skip memoized steps whose effects were compensated.
  - A task the sweeps fail at an infrastructure cap ROLLS BACK like any other
    terminal failure.

### 3.11 The operator CLI

`packages/cli` is the operator's tool: one command, `pnpm cli <verb>`, which runs
`node --import tsx packages/cli/bin/durablerun.ts` and loads no `.env` file. The package
is private at version 0.0.0 with no `bin` field, so nothing here is published and
`scripts/package-smoke.sh` skips it. `main(argv, env, io, ids, clock)` in `src/main.ts` is
the whole CLI with everything it touches handed in, and the bin hands it the process's
arguments, environment and streams. `tick` waits for its answer on the clock it is handed,
and no other command reads the clock: engine time is database time.

**The command table.** `src/commands.ts` holds one entry for each command: its arguments
and flags, whether it opens a store and whether it writes, what running it again does
after its answer was lost (`read` prints the state it finds as of that read, `resumes`
carries on from where the first run stopped, `settles` reaches the state one successful
run leaves and prints what it finds there, and `fresh-queue` is refused on the queue it
wrote to and runs on another), each port call it makes with every batch
label that call can send, the exit codes it gives, and the exit a fault at each of its
batches ends in. Parsing, usage, `help --json`, and the CLI's fault surface all read that
table. A command may name one argument that a flag stands in for, and it then takes one of
the two and never both: `inspect` and `explain` each take a task id or `--key`. The commands are
`help`, `doctor`, `migrate`, `result`, `checkpoints`, `inspect`, `explain`, `stuck`, `stats`,
`sizes`, `enqueue`, `emit`, `cancel`, `retry`, `sweep`, `purge`, `selftest` and `tick`.

**Transport.** Every command but `help` and `tick` opens a store directly, from
`DURABLERUN_STORE_URL`, with `DURABLERUN_STORE_TOKEN` for a libSQL server that needs
one. There is no fallback to any other variable. `src/open-store.ts` picks the store by
the URL's scheme: `file:`, `:memory:`, `libsql:`, `https:` and `wss:` open libSQL,
`postgres:` and `postgresql:` PostgreSQL, and `mysql:` MySQL. It is the one file of the
CLI that imports a store package. biome's `noRestrictedImports` holds that with an
override for that file, and because the rule matches a specifier's spelling, a test also
resolves every import of `src` and `bin` as the compiler does, relative paths and
`typeof import(...)` included, and fails on one that lands in a store package. The
opener returns ports narrowed to the calls a command may make, never an executor: the
fake clock's setter and `claim` cannot be written, nor any call a worker makes under a claim. A database credential is full admin:
it bypasses section 3.5's hosted authorization port, which decides only the hosted
routes' four operations, and the rows it reaches hold params, checkpoints and event
payloads in plaintext (section 3.5, observability). So the CLI's own messages never
quote the token or the password of the store URL. Of the URL the CLI prints what
`--target` names, the host or the file path, and the scheme, under `dialect` in every
`--json` answer of a command that opened a store and in every text answer but the lines
`migrate --yes` prints for the versions it applies. A store's own error message prints
only with `--reveal`, and a driver's message can then name the user and the database of
the URL: PostgreSQL answers `password authentication failed for user` with the user and
`database ... does not exist` with the database, and MySQL answers `Access denied for
user` with the user and `Unknown database` with the database. The bin's last catch prints
only the name of an error nothing answered,
beside a fixed sentence, and exits 1, because a foreign error's message and fields can
quote the URL it was given.

**One reading of a store URL.** A store URL is read once. Each store package exports
`readStoreUrl`, which answers a reading (core's `StoreUrlReading`): the scheme, the
target that names the store to an operator, the file a `file:` URL names, and an `open`
that makes the store's executor from the values that were read. No driver is handed the
URL's text. So nothing reads the URL a second time, and the host `--target` is checked
against is the host the driver dials. The CLI holds no model of any URL parser: it takes
the letters before the first colon, picks the store package by them, and has that
package read the URL. An executor's own `open` reads a URL the same way, given alone or
as a configuration's `connectionString` (PostgreSQL) or `uri` (MySQL), and what the
configuration states beside the URL stands over what the URL says, under one rule: a
stated field never erases what the URL says. A field stated as `undefined` states
nothing, and a field stated with a falsy value (an empty string, `null`, zero, `false`,
NaN) does not replace a value the reading holds. A falsy value for a field the reading
does not hold passes through as stated, because there the caller's statement is all
there is: `ssl: false` beside a URL that writes no TLS mode reaches the driver, and so
does a pool size of zero. A truthy stated value stands over the reading. So a statement
that says nothing never leaves the driver to take a host, a credential or a TLS setting
from its own defaults, which for PostgreSQL's driver are what its `PG*` variables set.
One helper in core, `statedOverUrl`, lays the stated fields over the reading for both
stores.
The stated fields are the configuration's own enumerable ones.
An empty `connectionString` or `uri` is a URL that names no server and is refused,
whatever fields stand beside it. A `connectionString` or `uri` that is `undefined` or
`null` is no URL, and the configuration is handed to the driver as it was given. Any
other value that is not a string is refused.

A server's URL is `scheme://[user[:password]@]host[:port][/path][?member=value&...]`,
and core's `readServerUrl` reads it for every dialect. The part between the `//` and the
first `/`, `?` or `#` names the server, and its last `@` ends the user name and the
password, which the first colon divides. The host is written with letters, digits, dots,
hyphens and underscores, or as an IPv6 address in brackets, and nothing in it is
decoded. The port is a number from 1 to 65535. The target is the host as the URL writes
it, and the port as the number read when the URL writes one: `db.example.io:0443` is
named `db.example.io:443`, the port a driver dials. The user name, the password, the path
and the query are percent-decoded, and a `+` in the query is a space. The
members a URL's query may carry are a closed set per dialect, and each may appear once:

- PostgreSQL, under `postgres:` and `postgresql:`, takes `sslmode` and `options`.
  `sslmode` is one of `disable`, `require`, `verify-ca`, `verify-full` and `no-verify`.
  `disable` connects without TLS. `require`, `verify-ca` and `verify-full` connect with
  TLS and verify the certificate's chain and its name, which is what the driver does for
  all three. `no-verify` connects with TLS and verifies nothing. A URL with no `sslmode`
  leaves the choice to the driver, which uses no TLS unless its own `PGSSLMODE` variable
  says otherwise. `options` holds the server options the driver sends as the connection
  starts, such as a search path. The driver is always handed the host and a port, 5432
  when the URL writes none. So the driver's `PGHOST` and `PGPORT` variables do not apply
  to a store opened by URL: the host that is dialed is the URL's, at the port the URL
  writes or at 5432, and a deployment that reaches its server on another port, as through
  a pooler, writes that port in the URL. The driver is handed a user name, a password, a
  database name, a TLS setting and server options only when the URL writes one, and for
  one the URL leaves out the driver's own variable still applies: `PGUSER`, `PGPASSWORD`,
  `PGDATABASE`, `PGSSLMODE` and `PGOPTIONS`. With no user name from either, the driver
  takes the operating system's user, and with no database name it takes the user name.
  A value of `sslmode` is matched as it is written here, in lower case, and `prefer` is
  not one of them. No member names a CA file: `sslrootcert` is refused, and so are
  `channel_binding`, `ssl`, `application_name`, `connect_timeout` and `uselibpqcompat`,
  and so is a URL whose host is the directory of a socket.
- MySQL, under `mysql:`, takes `ssl-mode`, one of `DISABLED`, `REQUIRED`, `VERIFY_CA`
  and `VERIFY_IDENTITY`, MySQL's own names in upper case. `DISABLED`, and a URL with no
  `ssl-mode`, connect without TLS. `REQUIRED` connects with TLS and verifies nothing.
  `VERIFY_CA` verifies the certificate's chain, and `VERIFY_IDENTITY` its name as well.
  The driver is always handed the host and a port, 3306 when the URL writes none, and it
  reads no setting of a connection from the environment. No
  member of the query sets an option of the pool, so none turns on what the store sets
  off, such as more than one statement in a query. A value of `ssl-mode` is matched in
  upper case only. No member names a CA file or a TLS profile: `ssl` is refused, as an
  object and as a profile's name, and so are `charset`, `connectTimeout` and `timezone`.
- A libSQL server, under `libsql:`, `https:`, `http:`, `wss:` and `ws:`, takes `tls` and
  `authToken`. `tls` is `0` or `1`, on a `libsql:` URL only, and `0` needs a port.
  `authToken` is the server's token: the client is handed it as a value, and the URL the
  client is handed holds no token. A token is given in the query or beside the URL, as
  `DURABLERUN_STORE_TOKEN` is, and not in both. The URL takes no user name and no
  password. The CLI opens `libsql:`, `https:` and `wss:`.
- A libSQL file is `file:` and a path, with no host before the path, no query and no
  fragment. `:memory:`, and `file::memory:` with or without the one member `cache`
  (`shared` or `private`), name a database held in memory.

A URL that is anything else is refused before anything opens, by a sentence that quotes
nothing of the URL, no member's name and no value, because any part of a mistyped URL
can hold a password: the CLI exits 2, and an executor's `open` throws a `TypeError`.
That covers a scheme no store takes, a server's URL with no `//` after its scheme or no
host, a host written with other characters, a port that is not a number from 1 to
65535, a part that does not percent-decode, a member outside the dialect's set or
written twice, and a fragment. An `@` after the part that names the server is refused
too, in a query as well. An unencoded `#`, `/` or `?` in a password ends that part
early, and then what reads as the host is a piece of the password, which a name lookup
would send. So an `@` outside the user name and password is written `%40`.

No member of any dialect's set names a CA file, and none hands the driver a field
outside its set. A program that calls a store package states `ssl`, or any other field
of the driver, beside the URL in the configuration it hands the executor's `open`, where
it stands over the reading. A stated `ssl` replaces the URL's TLS setting whole and is
not merged with it. For MySQL, an `ssl` object checks the certificate's chain unless it
writes `rejectUnauthorized: false`, and checks the server's name only when the object
itself writes `verifyIdentity: true`, whatever `ssl-mode` the URL writes. For PostgreSQL,
an `ssl` object checks the chain and the name unless it writes
`rejectUnauthorized: false`. The CLI opens a store from its URL alone and has no such
route. So the CLI cannot open, with certificate checks on, a server whose certificate
is signed by a private CA.

A server's URL that holds a character from U+0000 to U+0020, or U+007F, is refused. That
is a space, a tab, a line end or any other control character, wherever it is, and it is
refused before anything else is read. Nothing is trimmed. A URL read from a file often
ends with a line end, and a line end after the path would otherwise be part of the
database's name. No other character is refused by this rule. Other Unicode spaces and
line ends (U+0085, U+00A0, U+2028, U+2029, U+FEFF) are characters of the value they are
in, a user name, a password, a path or a query, and so is a percent-encoded character, a
percent-encoded space included. A `file:` URL is not a server's URL, and its path may
hold a space as it is written.

**Safety defaults.** Each store package exports `READABLE_SCHEMA_WINDOW`, the schema
versions its reads accept: 5 to the current version for libSQL, because the release
alpha.1 migrated its databases to version 5 and no later version adds a column a read
selects, and the current version alone for PostgreSQL and MySQL, which were never
released. Every read checks the recorded version against that window before anything
else, and exits 5 for a database that is not initialized, older than the window, or
recorded past the build's newest version, which a newer build migrated. A read never
migrates, sends only read batches, and refuses a `file:` URL that names no file before a
client opens, because a libSQL client creates the file it is pointed at. Opening a
libSQL file sets it to write-ahead logging, as the store and the release alpha.1 already
do on every connection, so a read of a file in rollback-journal mode leaves it in WAL
mode, and no row changes. The file a `file:` URL names comes from the one reading: the
path is percent-decoded and made absolute, the CLI checks that path, and the client is
handed a URL built from that same path, so the file the CLI checks is the file the
client opens. A path that holds `:memory:` inside a longer one, which the client reads
as a database in memory, is refused. `migrate` is the only command that changes the schema. It must name its store
again with `--target`, the target of the URL's one reading (the host with its port, or
the decoded path of a `file:` URL as the URL writes it), and a mismatch exits 2 before
anything is opened, as does a
write to a URL whose reading has no target, which `--target` cannot name: `file:` with
no path, the database SQLite keeps private to one connection. A store client that
throws as it is made, as libSQL's does for a file in a directory that is not there, is
answered with exit 2 too, without the client's message, which can quote what it was
handed. Without `--yes`, when a version is left to apply, it prints the
versions it would apply and exits 2 with `confirmation-required`, and for a `file:` URL that names no file yet it plans
every version and opens nothing. Before each version it would apply, it prints the note
the store package exports for that version in `SCHEMA_VERSION_NOTES`, so what a version
costs on each dialect is said by that dialect's package and the CLI holds none of it;
every store has one for version 10 today, and a database that was never initialized,
which holds no rows, gets none. With `--yes` it prints each version applied, and when it
fails partway, the versions it applied and the version now recorded. It takes `--reveal`
as every other command that opens a store does: a migration the store refuses prints the
store's own message only with it. `--queue` and
`--target` are read from the arguments only.

**The operator's reads.** `inspect (<taskId> | --key <idempotencyKey>) --queue Q` reads
through `OperatorReads` (core's `ports.ts`), a read port apart from `SchedulerStore`: no
engine actor calls it, and nothing in it writes. It has ten methods. Five read one task or
one name.

- `taskFacts(queue, taskId)` answers one snapshot of a task, or null when the queue holds no
  such task: database time, and whether the test clock is set; the task's row (name, state,
  attempts, the attempt budget, infrastructure retries, the enqueue and first-start
  instants, the cancellation deadline, the idempotency key, the parent a child's key names,
  and whether a saga began); its outcome; every run (state, ordinal, claim and activation
  generations, relaunch count, lease expiry, last heartbeat, when it is available, the event
  and the step it is parked on or was woken by, and when it started and ended); every wait a
  run registered; and for each event a run or a wait names, whether it exists and when it
  was emitted.
- `taskIdByKey(queue, key)` answers the task spawned under an idempotency key, or null. A
  child's key, which the engine built, finds its child.
- `eventState(queue, name)` answers whether an event exists and when it was emitted, a
  completion event included, and nothing derived from its payload. `emit` reads it before
  its write.
- `eventPayload(queue, name)` answers one event's stored payload, as the text its first
  emit stored, byte for byte. It is read for the payload's digest and for whether it is
  the payload the call sent: `emit` hashes it, compares it, and never prints it. A stored value that is not text is not answered as a payload, and
  the answer names its kind by the dialect's own name for the type of what is stored.
- `taskAdmission(queue, taskId)` answers what the engine's own guards say of one task as of
  the read: each conjunct of the retry guard, as true, false or not asked, whether the
  sweep's scan of due cancellations takes the task, and for each run whether a claim takes it and whether the
  sweep's scan of expired claims does, each beside the state and the instants it was read
  with, and database time as the last statement of its batch read it, so that no flag
  saw a later clock than the answer is dated by. `retry` reads it to name a
  refusal, and `explain` reads it to tell a move the driver
  is late for from a move the engine does not take.

Five read one queue: `stuckRuns`, `agedTasks`, `queueStatus`, `tableRows` and
`eventWaiters`. What each answers is said below, with the command that prints it.

`taskAdmission` selects the engine's predicates and holds no copy of a store's. The one
conjunct core writes itself, that the task is failed, is in core's guard and in core's
read. Each store names
the conjuncts of its retry guard once, as a record keyed by core's list `RETRY_CONJUNCTS`.
Core builds the guard of `retryTask` from that record (`retryAdmission`), and it builds the
flags of the read from the same record, one `CASE WHEN <conjunct> THEN 1 ELSE 0 END` for
each. So a conjunct the guard gains is a key the record must hold, the read selects it, and
the CLI must give it a cause, or the build stops. The flags of a run are the fragments the
claim and the sweep hold their own rows to, which are the ones `stuckRuns` lists by. A flag
is 0 when its predicate is false or NULL, because a guard takes NULL for a refusal too.

Two conjuncts of the retry guard subtract counters: the charge is the top ordinal less the
infrastructure retries, compared with the attempts and with the budget. Each is asked only
where the conjuncts that hold those counters to their range are true. Core names them once
(`RETRY_CONJUNCT_COMPUTES_WITH`): the guard holds such a conjunct inside a CASE on those
ranges, because a CASE computes a result only where its condition holds and AND does not
promise that, and the read answers `not-asked` where a range is false. On a row whose
counter is at the edge of what its column stores, the subtraction overflows the column's
type. PostgreSQL and MySQL answer that with an error and SQLite with a value that is no
integer, so asked of every row the guard could fail where it refuses, and the read would
fail where it exists to name the counter. For the same reason the read selects no counter
and no run's ordinal: it answers for a row whose counter no JavaScript number holds, which
the libSQL driver refuses to hand over. Eight states hold this on each dialect, the
attempts, the infrastructure retries, the budget and a run's ordinal, each at the least and
the greatest 64-bit integer.

A
conformance case plants a state for every conjunct and requires the read to name it and the
revival to be refused. Another holds the read to the guard, to a claim and to a sweep on
every state a walk of the engine leaves, with a floor under how many of each it reaches.
The read is one batch, `task-admission`, of four statements, the last of which reads
database time, and `event-payload` is one statement.

Core holds the one implementation (`createOperatorReads`). Its statements are shared trees
(`statements/operator.ts`) over each store's own fragments, and each store package exports
a factory, `operatorReads(executor)`, that hands core that store's batches. A store opens
each batch and runs it, as it does for a child await, so every batch label is a literal in
a store's source, which is where the label ledger, the batch lint and the fault matrix read
labels. No released class changes. `HeldPort` and `PORT_STRINGS` say what a store's entries
take and stay as they were, and the read port's strings are held from a second table,
`OPERATOR_READ_STRINGS`, whose type is computed from the port. Core puts its check in front
of every method in one loop, so a method cannot leave it out. What it returns is the only
value of the type `HeldOperatorReads`. A store's factory hands that type out, and the
conformance fixture and the CLI's opener take nothing less, so an object that implements
the port on its own is not accepted in its place. A reserved key and a reserved
event name are held to the same domain and width and are not refused: a read of the engine's
own key or event changes nothing.

`task-facts` is one batch of three reads, the task, its runs and its waits, and every
executor runs a batch of reads as one read-only snapshot. Whether the test clock is set is a
batch of its own, `fake-clock`, sent after the snapshot and only for a task that exists. A
statement tree holds the clock only as its token and is refused when it names the test
clock's row, so that one read is the store's own text. It is reported because a database
whose test clock was left set never sees a run come due. `inspect --key` reads twice:
`task-id-by-key` finds the task, and `task-facts` then reads it. A task that is gone between
the two answers exit 8 for a key that found it a moment before. Only the retention purge
of section 3.12 deletes a task, which `purge --execute` runs, so an `inspect --key` beside
a purge can find a task by its key and then find it gone. It then exits 8 and says that the
key named the task, by its id, and that the task is gone as of the next read and may have
been retained out. It says no more than the reads know: a database edited or restored
between them shows the same, and `retry` claims as little of a task that is not there.
`explain --key` reads the same way and answers the same. A key that names no task is
answered by the first read, and a task named by its id that is not there is answered as one
that is not there: no read says whether it ever was. The two reads stay two. One batch
would add three statement shapes to `task-facts` on every dialect, and what an operator
needs from the race is to be told which of two things happened, which the two reads say.

The events of a snapshot are those of the task's own queue, and the reads name an event by
its name alone. A run takes its queue from its task's row or from the run it succeeds, a
wait registers only under a claimed run of its own queue whose task is in that queue, and
no statement changes either queue, so no engine path gives a task a run or a wait in
another queue. The invariant library flags such a row. Read from a database where one was
planted, an event that two queues hold under one name is answered from the first row that
names it.

The facts hold no params, headers, event payload, run result or checkpoint state. The
outcome is the one exception, and it is the one `result` prints: `task-facts` selects the
columns `decodeTaskResult` reads and the two values `decodeRollbackOutcome` reads, as
`task-result` does, and decodes them with those two decoders, which are the ones
`getTaskResult` calls. There is no second decoder, so `inspect` and `result` cannot
disagree about an outcome. A row the decoders refuse does not fail the read. What they
refused it with becomes the outcome, and `inspect` prints `unreadable` there as `result`
does. Only a refusal by those two decoders is treated so, and every other error is thrown,
because core refuses some of a caller's own mistakes with a `RangeError` too.

Every persisted integer the reads consume is held to the bounds core gives its field
(`PERSISTED_INTEGER_BOUNDS`). A value outside them, or one that is no exact integer, is read
as null and listed in the answer's `corrupt` list with its field, the row that holds it,
why it was refused, and the value itself when it is a number. It is never skipped and never
thrown, with one exception, said under `stuck` below: a row that a window of `stuck-runs`
does not settle is not listed, and nothing of it is listed as corrupt. `next-wake` does the opposite with an instant outside its bounds and leaves it out,
because a driver must not arm a timer on it. An inspect tool that hides a corrupt row
defeats its purpose, so it reports the row. `inspect` prints every fact it read, on stdout,
and exits 10 when the outcome is unreadable, when the list is not empty, or when a run's
state or a wait's status is not one of the engine's own, so a script does not take a
corrupt row for a clean answer. It says which: `notReadable` in its answer names each of
those things by its field and the ids of its row, and is empty when the command exits 0.
A rogue state or status is in no other list, so without this one an exit of 10 could come
with `corrupt` empty and nothing to say which row it was.

A stored NULL is a value where the column's schema stores one, as the lease expiry of a run
that holds no lease is. The operator's reads take a column's schema from
`STORE_TABLE_COLUMNS`, the columns a conformance case holds equal to every dialect's
catalog. One column is an exception, and core names it once, as
`PERSISTED_INTEGER_NEVER_NULL`: `events.emitted_at_ms` may hold NULL by its schema, and each
of the three statements that insert an event sets it, from the batch's clock or from the
fence instant of the task the batch ended, and no statement updates it. So an event that
exists with no instant is a row no engine path writes. Two readers ask whether a stored NULL
is a value of a field, and both read that one name, so they agree about such a row. The
operator's reads list it as corrupt, with the kind of its stored value given as `null`. The
invariant library, which conformance cases, simulations and every fuzz walk run over the
rows, flags it under the storage condition of that field. Core's table of temporal fields,
`PERSISTED_TEMPORAL_FIELDS`, still records the column as nullable: it records the schema,
and its entries are a released declaration. A schema version that made the column NOT NULL
would change the table and remove the exception. A database time that is NULL is listed as
corrupt too.

Every count and instant is a JavaScript number on every dialect, whichever form the driver
returned it in. Every list has one order on every dialect: runs by their ordinal and then by
run id, waits by run id and then by step, events by name, and the corrupt list by field and
then by row, each string compared by Unicode code point in core. That is the order of the
strings' UTF-8 bytes, so an implementation whose strings are UTF-8 gets it from a plain
comparison. The order of UTF-16 code units differs from it for a character past the basic
plane against one from U+E000 to U+FFFF. No statement of `task-facts` orders its rows, because a text column
sorts by the database's collation, which differs between the dialects and between two
servers of one dialect.

**Why a task is where it is.** `explain (<taskId> | --key <idempotencyKey>) --queue Q` reads
the facts `inspect` reads and hands them to `diagnose` (`src/explain.ts`), which answers one
cause from a closed table, a verdict, the facts behind the cause, and, for a `waiting`
verdict, `nextTransitionAtMs`. `diagnose` is pure: it reads no clock and no store, and
database time is one of the facts. What the facts of one task do not hold it asks for by
name, and `explain` reads that and asks again. It asks for four things: how many checkpoints
the task has committed, for a started run parked on a timer and no event, which
`getCheckpoints` answers, the diagnosis of the child, for a run parked on a child's
completion, the waits on the event an await names, which `eventWaiters` answers, and what
the engine's guards say of the task, for a task past an instant the driver owes it a move
at, which `taskAdmission` answers. So `explain` sends the batches `inspect` sends,
`get-checkpoints` for that one shape of run, `event-waiters` for a run parked on an await,
and `task-admission` for a task a move is owed to.

A verdict says whether a move is owed to the task, never whether the task did well. A task
that failed for good is `ok`: nothing will move it and nothing should.

- `ok`: the task has ended, or its run is claimed under a lease that has not expired,
  however long it has run.
- `waiting`: the next move is a clock's, an event's, a child's or a later build's, or it is
  the driver's and is not late yet.
- `stuck`: a move the driver owes is late, or no move can come, as for a ring of awaits
  that no timeout and no cancellation deadline ends. Neither is a healthy task. No cause
  has `stuck` as a verdict of its own: the type of the table refuses one, so a task is
  `stuck` only by the `late` rule below, or by the `child` rule, for a ring it closes or
  for a child it waits for that is `stuck`, and by the `child` rule only when no clock of
  its own ends its wait.
- `inconsistent`: a row is not readable, or the rows disagree in a way no engine path writes.
- `unexplained`: no cause of the table takes the facts. It is the answer when every arm
  declines, so a state nobody listed is never read as a healthy one.

No verdict and no cause says a run can be claimed. Three causes say the opposite, that the
engine does not take a move it is owed, and they say it from the engine's own predicates
and not from the facts: a claim's admission reads what the facts do not hold, the stored
retry strategy and headers among it. A verdict is the CLI's reading
for an operator. The engine reads none of it, and the lease stays the only truth about who
may run a task (section 3.9).

Each cause has one rule for its verdict, the table's second column. It is a verdict of its
own, or `late`, or `child`. A `late` cause is `waiting` until the instant it names is more
than the grace in the past, and `stuck` from the next millisecond on: the grace is
`DUE_GRACE_MS`, 120 seconds, two periods of the once-a-minute cron tick that backs a
serverless deployment (section 3.1). A `child` cause takes the verdict of the cause its
awaited child was followed to. The third column is the verb of the command that looks closer
or clears the cause, and `none` where there is none. The table in `src/explain.ts` is this
one, and a test parses both and requires them equal.

| Cause | Verdict | Next | Meaning |
| --- | --- | --- | --- |
| unreadable | inconsistent | inspect | a stored row the decoders refuse, a stored integer outside its bounds, or a stored state or wait status that is not the engine's own |
| terminal-task-with-a-live-run | inconsistent | inspect | the task has ended and one of its runs is still live, which no engine path writes |
| completed | ok | result | the task completed |
| cancelled | ok | result | the task was cancelled |
| failed-by-an-engine-reason | ok | result | the engine failed the task, for the reason named |
| failed-attempts-exhausted | ok | result | the task's code failed and no attempt of its budget is left |
| failed-with-no-retry | ok | result | the task's code failed and its worker asked for no retry, with attempts left |
| live-task-without-one-live-run | inconsistent | inspect | the task is live and does not have exactly one live run |
| task-and-run-states-differ | inconsistent | inspect | the task's state is not its live run's state |
| deadline-no-sweep-cancels | inconsistent | inspect | the task's cancellation deadline passed, and the sweep's scan does not answer the task, so no sweep cancels it |
| cancellation-deadline-passed | late | sweep | the task's cancellation deadline passed, and no sweep has cancelled it |
| lapsed-lease-no-sweep-reclaims | inconsistent | inspect | the run's lease expired, and the sweep's scan does not answer the run, so no sweep takes it back |
| lease-lapsed-unswept | late | sweep | the run's lease expired, and no sweep has taken the run back |
| running-past-the-hung-bound | ok | inspect | the run was claimed once and has run under a live lease for longer than the hung-run bound |
| running-under-a-live-lease | ok | none | the run is claimed under a lease that has not expired |
| pending-delayed | waiting | none | the run is pending and not due yet: a start delay holds it, or the backoff after a lost launch or after a lease that ran out |
| due-run-no-claim-admits | inconsistent | inspect | the run is due, and no claim admits it: it or its task holds a row a claim cannot run safely, so no tick takes it |
| woken-unclaimed | late | tick | the run is due and carries the wake fields of an await of the event named, and no claim has taken it |
| pending-due-unclaimed | late | tick | the run is due, and no claim has taken it |
| backing-off | waiting | none | the run follows a failed run and sleeps until its retry delay or its rollback delay has run |
| never-started | waiting | none | the run was claimed and parked again before any worker started it, which a worker does for a task name it has no handler for |
| wait-outlives-its-event | inconsistent | inspect | the run waits on an event that exists, which no engine path writes |
| never-started-alpha1-form | waiting | none | the run was started and parked on a timer with no checkpoint committed, which the release alpha.1 does for a task name it has no handler for |
| sleeping-past-its-wake | late | tick | the run's timer, its backoff or its await's timeout has passed, and no claim has taken it |
| awaiting-a-child | child | inspect | the run waits for the child task named to end |
| awaiting-a-timed-event | waiting | none | the run waits on the event named, until its timeout |
| awaiting-an-untimed-event | waiting | none | the run waits on the event named, with no timeout |
| sleeping-on-a-timer | waiting | none | the run sleeps until its timer |
| unexplained | unexplained | inspect | no cause of this table takes the facts |

The causes are asked in the table's order, and the first whose condition holds is the
answer. So a live task whose one live run agrees with it and whose cancellation deadline has
passed is named by that deadline whatever the run is doing, because the sweep cancels the
task next (section 3.1, step 0).

`nextTransitionAtMs` is the earliest instant from which a clock of the task's own lets the
engine move a `waiting` task: the instant its run comes due or its await times out, or the task's
cancellation deadline when that is ahead and comes first, at which the sweep cancels the
task. An await with no timeout whose task has a deadline names the deadline. For a run that
is already due the instant is at or before database time. That is so for a `late` cause
inside the grace, which names the instant the cause turns on, and for a never-started run
whose timer has passed. It is null when the task has no clock of its own, and for every
verdict but `waiting`. For an await of a child the instant is the parent's own, its await's
timeout or its deadline. The child's instants print under `awaits`, and the child's ending
is what wakes the parent, so a clock that moves the child can move the parent before the
instant the parent prints, or when it prints none. The cancellation deadline of a task that has not ended prints among the facts of
every cause, as `cancelAtMs`.

When a worker fails a run with attempts left and a delay, as every retry under the default
strategy does, the store inserts the next run asleep until the delay has run, and it does
the same for the rollback pass that follows a failed rollback with a delay (section 3.10).
That run is the only sleeping run no claim has ever taken: every other sleeper was parked
by the worker that held it. It is `backing-off`, `waiting`, with the end of the delay as its
next instant. Once the delay has run it is a due run like any other sleeper,
`sleeping-past-its-wake`.

`woken-unclaimed` is a due run that carries the wake fields of an await, the event and the
step. An emit that woke the run leaves them. So does an await that timed out, when the run
that follows it, a retry or a revival, carries them on, and then nobody emitted the event.
The facts say whether the event exists now, under `eventExists`. That is a fact of the event
and not of the wake: an event emitted after the await timed out reads the same as one whose
emit woke the run, and the facts hold no instant of the wake to set beside the event's.

Two causes name a task no deployed build runs. The current worker reads the claimed task's
name before it starts the run, and parks a run it has no handler for with `deferLaunch`
(section 3.2), which leaves the run asleep on a timer with its claim generation ahead of its
activation generation and no wait registered. That is `never-started`. No other call of a
worker in this repository leaves a run so: the worker activates a run before it runs a line
of the task, and the sweep reopens a lost launch as pending. The store's port does not
refuse `reschedule` or `suspendRun` from a claim that was never activated, so a caller of
the port that is not that worker can write the same row, and `explain` reads it the same
way. The release alpha.1 starts the run first and then parks it with `reschedule`, 15 to 24
seconds on, so its rows are those of a sleep but for one thing: a sleep parks with its
checkpoint in one transition (`suspendRun`), in alpha.1 as now, and the deferral commits
none. A started run parked on a timer and no event whose task has no checkpoint is
`never-started-alpha1-form`. One whose task has a checkpoint is `sleeping-on-a-timer`, or
`sleeping-past-its-wake` once the timer has passed. A task that committed a checkpoint and
is then deferred by an alpha.1 build reads as a sleeper, and its timer says when it is next
due either way. Both never-started causes and an await with no timeout are `waiting`
however long they have stood. The first is the rolling-deploy deferral doing what it is
for, and the name may be a typo or its build not deployed. The second is how an approval
looks. One known limit: the store's read of checkpoints leaves out a row whose owner ordinal
is outside its bounds, so a sleeping task whose every checkpoint row is corrupt that way
reads as a task with none, and `explain` names it `never-started-alpha1-form`. A case pins
that, and a read that lists such a row closes it.

A worker whose handler hangs keeps its lease alive, so the lease never lapses and the sweep
never takes the run. `running-past-the-hung-bound` names a run whose first pass has run
under a live lease for more than `HUNG_RUN_MS`, 60 minutes. Its verdict is `ok`, because
nothing is owed to a run under a live lease, and its next command is `inspect`. The cause
says the pass is long. Whether to cancel a run that may be healthy is the operator's call,
as whether to emit an event is, and `explain` suggests neither. The bound is held to the
first pass only: a run claimed once began its pass when it started, and no fact says when a
later pass of a run began, so a run that slept and was claimed again is
`running-under-a-live-lease` however long it runs. The bound is the CLI's, and the task's
own bound, its cancellation deadline, prints beside it.

An await of a child is followed. `diagnose` names the child a run is parked on, from the
event `$task-done:<id>`, `explain` reads that task's facts and diagnoses it the same way,
and so on for `CHILD_HOPS`, 8 awaits, from the task it was asked about. The answer nests
each diagnosis under `awaits` and, when a child was followed, names the last under
`deepest`. The next command is the one for that last task. A task 8 awaits away has its own
child left unread, so a chain of awaits reads the facts of at most nine tasks, each a second
time only when an instant passes between its two reads (below), and at most nine events'
waiters. A task takes the
verdict of what it waits for: `waiting`, `inconsistent` and `unexplained` pass up
as they are, and a child that is `ok` and has not ended makes its parent `waiting`: that is
a child whose run is claimed under a live lease, however long it has run.
`stuck` passes up to a task that has no clock of its own. A task whose await has a timeout,
or that has a cancellation deadline ahead, is `waiting` for a child that is `stuck`, by the
`late` rule or as a ring, and that instant is its next transition: a claim or the sweep
moves the task then, whatever holds its child. `deepest` still names the child as `stuck`,
and the next command is still the child's.
The store lets a run await any task of its queue, so a task can wait on itself, and tasks
can wait on each other in a ring. A child that is already on the way is not read a second
time. The task that waits on it is `waiting` when some task of the ring has a timeout on
its await or a cancellation deadline, either of which ends the ring, and `stuck` when none
has, because no move can come to such a ring. Its facts say which under `ringEndedBy`, and
the next command for a ring that is `stuck` is `inspect`. Three cases are `unexplained`: a
child the queue
does not hold, a child that was not followed, and a child that is `ok` and has ended. The batch that
ends a task wakes every run parked on it (section 3.2), and `explain` reads a parent and
its child in two snapshots. So a run still parked on an ended child was read a moment
before the child ended, and asking again answers it, or it waits on a task that a build
older than child tasks ended with no completion event. An await under a timeout that has
passed is `sleeping-past-its-wake`, and its child is not followed.

For an await, the facts name the run, the event and the step, and they list every wait
still waiting on that event under `waiters`: the task, the run and the step of each, and
when its wait times out. The task asked about is one of them. `eventWaiters(queue,
eventName)` answers the list: the first 1,000 waits in the order of run and then step, and
`moreWaiters` says when the event holds more. That is the order of the key of `waits`, the
order the statement reads them in, and the order they print in. Core does not sort them
again, so the cap cuts where the list does and no wait it leaves out comes before one it
lists. An await of a child lists the waits on the
child's completion the same way. A list that held only the task `explain` was asked about
would say that one task waits when many may, so a seed of three tasks parked on one event
requires `explain` of any of them to name all three, on every dialect, and no task parked on
another event. The list is read after the task's facts, in a batch of its own,
`event-waiters`. So a task that an emit woke between the two reads is not in the list its
own answer prints, and asking again answers it. A wait of the list whose timeout is outside
its bounds makes the answer `unreadable`, with exit 10, and names that wait, as a row of the
task's own does.

The next command is built from the command table: the verb the cause names, each of that
command's arguments, and each flag it requires. It is filled only from what `explain` was
given: the queue, the id of the task the command is for, the target of the store `explain`
opened, which is what `--target` must name for a write to that store, and the origin of
`DURABLERUN_BASE_URL` when the environment names a deployment a token may be sent to. A
required flag and its value are one argument, `--queue=<value>`, so a queue whose name
begins with a dash is still read as the flag's value. It prints as arguments (`next.argv`)
and as one line to paste (`next.command`). No flag a command does not require is ever
added, so no suggestion carries `--yes`, and no cause names `emit`, `cancel` or `retry`:
for an await with no timeout `explain` prints the event's name as a fact, and whether to
emit it, and whether to cancel a run that may be healthy, is the operator's call. A
task whose own verdict is `waiting` is suggested no command. The command is the last
task's, so an answer that is `waiting` prints one when the last task it followed is not
`waiting`, as a child past the hung-run bound is not.

The two causes a sweep clears, `cancellation-deadline-passed` and `lease-lapsed-unswept`,
print `sweep --queue=<queue> --target=<target>` once they are `stuck`. The three a claim
clears, `woken-unclaimed`, `pending-due-unclaimed` and `sleeping-past-its-wake`, print
`tick --url=<origin>`. Neither names a task: a sweep and a tick take what the queue owes,
oldest first. When a command requires an argument or a flag that `explain` has no value
for, it builds no command, prints `next` as null, and says what it had no value for under
`nextWithheld`. With no `DURABLERUN_BASE_URL`, or with one a token is never sent to, the
three causes a claim clears print `explain knows no value for --url of tick`, and the two a
sweep clears still print their sweep. The diagnosis prints either way. The three causes for
a move the engine does not take suggest `inspect`: a sweep or a tick changes nothing for
such a row. A test runs the drill of an operator with no task id against a hosted router on
the loopback address, and each suggestion it is printed runs as it is printed.

`explain` exits 0 for every task it could read, whatever the verdict: a verdict is not an
exit code. It exits 10 when a row it read is one `inspect` exits 10 for, the task's or that
of a child it followed, when a wait of another task on the event it awaits is not readable,
or when the decoders refuse a checkpoint row it asked for. It exits
8 when the queue does not hold the task it was asked about, or no task was spawned under
the key. A diagnosis is the report the command exists to print, so it prints on stdout
when the command exits 10 as when it exits 0. A task that is not there prints on stderr
in text.

**What the driver owes a queue.** `stuck --queue Q [--grace D] [--limit N] [--older-than D]
[--fail-if-any]` lists the runs and tasks of one queue that a move of the driver is owed to,
and has been for at least the grace. `stuck` the command and `stuck` the verdict are two
things. The verdict is `explain`'s reading of one task. The command lists rows of a queue in
seven legs. A row of four of them is a row the engine's next claim or sweep would take, and
a row of the other three is a row a move is owed to that the engine will not take. How the
two relate is said below.

`stuckRuns(queue, { graceSeconds, limit })` answers seven legs, each oldest first.

- `dueUnclaimed`: the pending runs a claim would take.
- `sleepingPastWake`: the sleeping runs a claim would take, whose timer, backoff or await's
  timeout has passed.
- `dueNotAdmitted`: the pending and the sleeping runs that are due and that no claim
  admits, each with its state. No claim takes such a run, however long it has been due.
- `leaseLapsed`: the running runs whose lease has expired, which the sweep takes back. Each
  says whether a worker started it under its newest claim, as `activated`: the sweep fails a
  run that was started, and reopens a launch that was lost.
- `lapsedNotReclaimed`: the running runs whose lease has expired and that the sweep's scan
  does not answer, so no sweep takes them back.
- `cancelOverdue`: the live tasks past their cancellation deadline, which the sweep cancels,
  each with its newest live run.
- `deadlineNotCancelled`: the live tasks past their cancellation deadline that the sweep's
  scan does not answer, so no sweep cancels them.

A leg means what the engine means, because it holds the engine's own predicate. Each store
hands core what its `claim` requires of a run and its task before it takes the run
(`claimEligibility`, which the store's `claim` is built from) with the claim's due
predicate, and the fragments its sweep's scan is built from. Core's statements for the two
sweep legs are built on the same two bases as the sweep's own two reads. So a run that is
due and that a claim would refuse, as one whose task is past its deadline is, is in neither
claim leg however long it has been due. The legs do not go through the claim's candidate
subquery, which holds the claim's limit and, on PostgreSQL and MySQL, locks rows: they read
the rows it reads without it.

Such a run is in `dueNotAdmitted`, and the sweep has two legs of the same kind. A leg of
what the engine does not take holds no predicate of refusal. It is found by reading the same
rows twice. Each store hands core the rows a move is owed to by their instant alone: the
due runs of a state, the running runs whose lease has expired, and the live tasks past
their cancellation deadline, with nothing of what a claim or the sweep requires. The batch
reads a window of the oldest of each, the limit and two rows more, and one row past the
window, from the row's own table with nothing joined, and after it the engine's own leg,
the limit and one row more. Core
lists a row of the window that the engine's leg does not hold, in two cases: the leg is not
full, so it holds every row the engine takes, or the row sorts before the leg's last row,
so the engine's statement would have answered it ahead of that one had it admitted it. So a
row a move is owed to that the window settles is in the leg the engine takes or in the leg
it does not, and in one only.

The run of a task past its cancellation deadline is in `dueNotAdmitted`, and the sweep
cancels that task. A claim also refuses a run or a task that holds a row it cannot run
safely, such as a stored retry strategy that is not JSON. The sweep's scan refuses a run
whose stored generations or counts it cannot act on, and a task that does not own every run
of its id. No engine path writes any of those. No move of the engine comes to such a row:
the claim or the sweep passes it over at every tick, and it stays in its leg for as long as
the row stays as it is. A row of these three legs is read from its own table, so a run
prints there with its task's id and no task name, and a run whose task is not in its queue
is listed like any other.

What a window does not see, the leg says. The window is the limit and two rows deep. A row
past it is not settled, and neither is a row of it that sorts after the last row of a full
leg of the engine's. So a row the engine refuses is not settled while as many rows as the
limit and two stand ahead of it in its order, or as many rows the engine takes as the limit
and one. The leg's `unexamined` is true when such a row could be one the leg lists under
the grace it was asked with: a row of the window that was not settled and is old enough for
the grace, or the one row read past the window, when it is old enough, since no row past
it is older. A window that holds every row there is has no row past it: exactly as many
rows as the limit and two, every one settled, leave nothing unexamined, and a core case
and a CLI case hold that. A backlog too young for the grace leaves nothing unexamined. Twenty-two
healthy runs due for one second print `unexamined` false under the default grace, and a CLI
case holds that. A row the engine refuses is never taken, so it moves to the front of its
order as the rows ahead of it are taken, and the window reaches it then. A conformance case
holds both halves: under a limit of two, a run no claim admits that stands behind three
runs a claim takes is not listed and `unexamined` is true, and once a claim has taken the
three the same read lists it.

`atLeast` says less for these three legs than for the other four. The window is all such a
leg reads. True says the window showed more rows the engine does not take than the leg
lists. False says only that the window showed no more. How many lie past the window the leg
cannot know, and `unexamined` is what says more may exist. One run a claim takes beside
thirty it refuses, an hour on and with no grace, prints the limit of twenty rows with
`atLeast` true and `unexamined` true, and a CLI case holds that.

One batch, `stuck-runs`, holds the windows, then the engine's four legs, then a read of
the clock, in one read-only snapshot. The windows are four statements on libSQL and
PostgreSQL: of pending runs, of sleeping runs, of lapsed leases and of passed deadlines. On
MySQL they are six, because its index of deadlines leads with the state, so its window of
deadlines is one statement to a live state. The windows are read first. Each statement
holds its instant to the clock as it reads it, so a row a window read as owed is still owed
when the engine's leg is read after it, and a row the leg does not hold was not left out
for its time. Each read compares with the clock in SQL, as the engine's statement does. The
report is dated by the batch's last statement, so no leg saw a later clock than the one its
rows are dated against. Whether the test clock is set follows in `fake-clock`, as it does
for `taskFacts`.

A window is bounded by its LIMIT. It reads the oldest rows of one range of an index and
stops, whatever the engine would make of them. An engine's leg is bounded by its LIMIT
beside rows the engine takes. Beside rows the engine refuses it is not: it reads every
refused row until it has the limit and one row to answer, those behind what it answers as
well as those ahead of it, as the claim's own candidate read does, so beside such rows it
costs what a claim costs there. Measured on libSQL: beside 2,001 due pending runs that a claim
admits and beside 20,001, the window of pending runs took 0.29 ms and 0.23 ms and the
engine's leg of pending runs 0.89 ms and 0.92 ms. Beside 2,000 due pending runs that a
claim refuses and one it admits, the window took 0.21 ms and the engine's leg 4.83 ms, and
beside 20,000 it refuses and one it admits, 0.19 ms and 49.07 ms. The libSQL plan test
names the four windows as due ranges that stand alone, each bounded by its LIMIT.

The grace is applied in core, once, to every leg: a row is listed when the instant its move
came due is at or before database time less the grace. With a grace of zero four legs are
what a claim and a sweep at that instant take, and the other three are what their windows
found that neither takes. A row is listed from the millisecond its
grace has run. `explain` calls the same move `stuck` one millisecond later, because its rule
is a move more than the grace in the past: at exactly the grace the command lists the row
and the verdict is still `waiting`. A leg of what the engine takes is read one row past its
limit, so its `atLeast` says exactly whether more rows are owed than the leg lists. The
limit is from 1 to 1,000 (`OPERATOR_LIST_CAP`). Rows of one instant are listed in the order
of their ids.

A run under a lapsed lease whose task is also past its deadline is in two legs,
`leaseLapsed` and `cancelOverdue`. The sweep finds it twice, and sends a batch for each
finding, side by side, the cancellations first. Over a libSQL file, which runs one batch at
a time, the cancellation took such a run in every walk of the conformance cases. On
PostgreSQL and MySQL either the cancellation or the reclaim lands first. The row is owed a
sweep either way. A due run whose task is past its deadline is listed twice as well: the
run in `dueNotAdmitted`, and its task in `cancelOverdue` with its newest live run.

Every integer a leg selects is decoded under the bounds core gives its field, and one that
fails is listed in `corrupt` with the run or the task that holds it, unless its row is one
a window did not settle, which the leg does not list. A row whose instant is the integer
that fails is listed whatever the grace, because nothing says it is inside the grace. Through a store an instant
outside its bounds does not reach a leg: each leg's predicate holds its instant to its
bounds as the engine's does, so the engine takes no such row and the legs list none. The
gauges below count it. A claim refuses the run of a task whose cancellation deadline is
outside its bounds, so that run, when it is due, is in `dueNotAdmitted`. The leg does not
select the deadline, and `stats` is what names it.

`agedTasks(queue, { olderThanSeconds, limit })` lists the live tasks of a queue that were
enqueued at least so long ago, oldest first, each with its age. An age is not a defect:
nothing says how long a task's work may take. The list holds what no leg above can, because
no move is owed to any of them: a run under a lease its worker keeps alive, a run parked on
an event nobody emits, and a task that a worker with no handler for it parks again on every
tick (section 3.2). Under a tick once a minute, each
tick's claim takes that task's run and the worker parks it 15 to 24 seconds on, so it is due
and unclaimed for part of every minute, and never for as long as the default grace. A seed holds that in both forms, the current worker's `deferLaunch` and
the release alpha.1's start and `reschedule`: at eight instants between each of four ticks
no leg lists the task under the default grace, a grace of zero shows it at the last three
of those instants and not at the first, and its age finds it. One batch, `aged-tasks`, reads the live tasks of each live
state through the index of live tasks (schema version 11, below), in the order they were
enqueued and one row past the limit, and then the clock. Core merges the legs and applies
the age with the comparison it applies a grace with.

A task whose enqueue instant is outside its bounds is reported when its leg reads it, and
only then. It is named in `corrupt`, and it is listed whatever age was asked, with no age,
after every task whose age is readable. A leg reads its state's tasks in the order of the
stored instant and stops one row past the limit, so such a task is read where its stored
value sorts: first when the value is below its bounds, and last, after every other live
task of its state, when it is above them. A limit that stops the leg before that row leaves
the task out of the list and out of `corrupt`, so for such a row what `stuck --older-than`
exits with can depend on `--limit`. With three pending tasks and one of them enqueued past
the bound, a limit of one exits 0, a limit of two exits 10 and names the task without
listing it, and a limit of five exits 10 and lists it. The gauge of live tasks reads the
same order up to its cap, so beyond 1,001 live tasks of a state `stats` does not name such
a task either. BUILD.md records the option of a bounded read of the rows whose instant is
not readable.

`stuck` prints `stuckRuns`, and with `--older-than` it prints `agedTasks` under `agedLive`,
read after the legs in a snapshot of its own, with the database time it was read at. The
default grace is `DUE_GRACE_MS`, the grace `explain` uses, and the default limit is 20 rows
to a list. A duration is a whole number of at most nine digits and a unit, `s`, `m`, `h`
or `d`, of at most 100 years. A grace, an age or a limit the command cannot read exits 2 before anything is sent.

Listing a row is the command doing what it says, so it exits 0. With `--fail-if-any` it
exits 9 when any row is listed: a row of any of the seven legs, and with `--older-than` a
row of `agedLive` as well. A healthy run under a live lease is in no leg however long it has
run, so it does not make `--fail-if-any` exit 9 unless the operator asked for live tasks by
their age. The command exits 10 when its report names a row that is not readable, in the
legs or in `agedLive`, and that comes before 9, so a script never takes a report with a
corrupt row for a count. The report prints on stdout whatever the exit. `listed` is the
number of rows over every list. A run in two legs counts in both, and a due run with its
task past its deadline counts once for the run and once for the task.

**How `stuck`, `stats` and `explain` relate.** The three read the same rows and ask
different things of them. `stats` counts: `pendingRunsDue` and `sleepingRunsDue` are the
runs of each state whose instant is at or before database time, with nothing of a claim's
admission, and `claimLagMs` is how long the oldest of them has been due. `stuck` lists:
with a grace of zero, the runs those two gauges count are the runs of `dueUnclaimed`,
`sleepingPastWake` and `dueNotAdmitted`, each in one leg, as far as the limit and the
window reach. The conformance
cases hold both to one dump of the tables: the gauges equal a count of it, and every run
the dump shows as due is in one of the three legs under its own state. So when `claimLagMs`
is more than a grace, `stuck` under that grace lists a row, and `--fail-if-any` exits 9 or
10. `explain` reads one task. Three of its causes name a run that is due:
`pending-due-unclaimed`, `woken-unclaimed` and `sleeping-past-its-wake`. Their verdict is
`stuck` once the run is more than `DUE_GRACE_MS` late, and under the default grace `stuck`
the command then holds that run in one of its three legs of due runs: it lists the run, or
a leg says with `atLeast` or `unexamined` that more runs are due than it settled. A task past its cancellation
deadline is named for the deadline before any of the three, and a row that is not readable
is named as that. `explain` asks the engine's own predicate about a run that is due
(`taskAdmission`). A run no claim admits is `due-run-no-claim-admits`, with the verdict
`inconsistent` and `inspect` as its next command, and `stuck` lists it in `dueNotAdmitted`.
A run a claim takes is, in rows an engine path writes, one of the three late causes, or
one of the two never-started causes, which stay `waiting`, and `stuck` lists it in a leg of
due runs. So the two commands agree about which of the two such a run is. The same holds of a lapsed
lease the sweep's scan does not answer (`lapsed-lease-no-sweep-reclaims`) and of a deadline
it does not answer (`deadline-no-sweep-cancels`). `explain` reads the facts and the
predicates in two snapshots. When the row moved between them, so that a state, a claim
generation or an instant the flags were read beside is not the one the facts hold, the
predicates decide nothing, the cause below answers for the row as it stood, and asking again
answers it. The predicates read the clock as well as the row, each at the instant of its
own statement, so `taskAdmission` answers database time as its last statement read it.
When a deadline, a wake or the end of a lease lies after
the facts' database time and at or before the predicates', it passed between the two reads
and no row moved: the facts hold it as ahead and the predicates as behind. `explain` then
reads the facts again, once, and answers from them. So a deadline that passes while the
command runs is named as a deadline that passed, and not as a row the engine does not take.

The legs of the sweep relate to the gauges the same way. The running runs
`runningRunsLapsed` counts are the rows of `leaseLapsed` and `lapsedNotReclaimed`, and the
live tasks `tasksPastTheirDeadline` counts are the rows of `cancelOverdue` and
`deadlineNotCancelled`, as far as the limit and the window reach. A CLI case holds one such
row end to end. A started run whose `activated_gen` was set past its `claim_gen`, an hour
after it was claimed under a lease of a minute: the sweep takes nothing, `stats` counts one lapsed lease, `explain`
answers `lapsed-lease-no-sweep-reclaims` and `inconsistent`, and `stuck --grace 0s --fail-if-any` lists the
run in `lapsedNotReclaimed` and exits 9.

**A queue's gauges.** `stats --queue Q` prints `queueStatus(queue)`: nine gauges, a lag,
a headroom, an instant and an age. A gauge is a count of rows that stops at 1,000 (`OPERATOR_GAUGE_CAP`),
with `atLeast` true when the queue holds more.

- `pendingRuns`: pending runs that hold an available instant, which every pending run the
  engine writes does. `pendingRunsDue`: those whose available instant is at or before
  database time.
- `sleepingRuns`: sleeping runs that hold a wake instant, which is a timer, a backoff or
  the timeout of an await. A run parked on an await with no timeout holds none, and is in
  no gauge of runs. `sleepingRunsDue`: those whose wake instant is at or before database
  time.
- `runningRuns`: running runs that hold a lease expiry, which every running run the engine
  writes does. `runningRunsLapsed`: those whose lease expiry is at or before database time.
- `tasksWithADeadline`: live tasks that have a cancellation deadline.
  `tasksPastTheirDeadline`: those whose deadline is at or before database time.
- `liveTasks`: every task that is pending, running or sleeping.
- `claimLagMs`: database time less the earliest instant of a pending or a sleeping run that
  has come due, or null when none has. It is how long the head of the queue has waited for
  a claim.
- `leaseHeadroomMs`: the earliest lease expiry of a running run less database time, or null
  when no run is running. It is negative once a lease has lapsed.
- `nextWakeAtMs`: the earliest instant any counted run or deadline holds, past or to come,
  or null when none holds one. Where every stored instant is within its bounds it is the
  instant the store's own read of the queue's next wake answers, which the conformance
  cases hold at every reading.
- `oldestLiveTaskAgeMs`: database time less the instant the oldest live task was enqueued,
  or null when the queue holds no live task.

One batch, `queue-status`, reads each gauge's rows in the order of their instant, through
the index that holds them in that order, up to one row past the cap, and core counts them.
No SQL aggregate is read: a count over a backlog costs the backlog, and a LIMIT costs the
cap. The batch is three legs of runs, the legs of deadlines, the clock, and the legs of
live tasks, one to a live state. The deadlines are one leg on libSQL and PostgreSQL and one
to a live state on MySQL, whose index of deadlines leads with the state.

What a gauge is not:

- It is not what a claim would take. A gauge counts rows by their state and their instant
  and applies nothing of a claim's or a sweep's admission. A pending run that is due and
  whose task is past its deadline is in `pendingRunsDue`, and no claim takes it. `stuck`
  lists what the engine would take, and lists that run apart, in `dueNotAdmitted`.
- It is not a rate. Nothing here says how many runs were claimed or ended in a minute. A
  rate is two readings and the reader's own clock.
- It is not a histogram. `claimLagMs` is the wait of the head of the queue, and says
  nothing of how the waits behind it are spread.
- It is not exact past its cap, and says so with `atLeast`.
- It is not a verdict. `stats` prints `summary: quiet` when every gauge is zero and
  `summary: active` otherwise, and never `ok`: a queue whose driver has stopped with nothing
  enqueued counts the same as a healthy idle one.

A row whose instant is outside its bounds is counted in the gauge of its state, in neither
gauge of an instant, and listed in `corrupt`. `stats` then exits 10, and prints its report
on stdout all the same.

**A queue's row counts.** `sizes --queue Q` prints `tableRows(queue)`: how many rows of the
queue each of five tables holds, `runs`, `tasks`, `waits`, `events` and `checkpoints`, each
count stopped at 1,000,000 (`OPERATOR_TABLE_ROWS_CAP`) with `atLeast`. One batch,
`table-rows`, holds one statement to a table: a count over a derived table that selects the
queue's rows under a LIMIT of one row past the cap. The closed statement grammar takes that
shape, and the three dialects answer it with an integer, so it is a statement tree and no
registered text statement. It is the one read here that costs what it counts. On libSQL the
plan test excuses its five statements by name, each for its walk of the table it counts. On
PostgreSQL a count goes through an index of every row that leads with the queue where the
table has one, and scans `tasks` and `checkpoints`, which have none. On MySQL a case holds
that the batch walks the rows it counts. It runs on request only: no engine
actor sends it, and no other command but `selftest`, which counts the rows of its own
queue. `drivers` is not counted. Core's table of the columns a
statement tree may name holds those five tables, and a driver's row is a heartbeat, which
does not grow with a queue's work.

**Schema version 11.** The index `tasks_live` on `tasks (queue, state, enqueue_at_ms)` is
what hands `aged-tasks` and the gauge of live tasks their rows oldest first. On libSQL and
PostgreSQL it is partial: `WHERE state IN ('pending','running','sleeping') AND enqueue_at_ms
IS NOT NULL`. On MySQL, which has no partial index, it is whole. A task enters it when it is
spawned, moves in it when its state changes, and on libSQL and PostgreSQL leaves it when the
task ends.

The second term of the predicate leaves no task out, because every task has an enqueue
instant. It is there to keep the engine's statements off the index. Without it, libSQL
planned 25 statements of 14 batches through `tasks_live` by queue and state, the claim's
among them, and PostgreSQL planned the same kinds of statement through it once sequential
scans were disabled. Each then read every live task of a state where it had read one task
by its key. Both databases use a partial index only for a statement that holds the index's
predicate, and no statement the engine sends holds it: the one that tests and compares the
enqueue instant, the insert of a spawned task's first run, reaches its task by its id and
names no state. What a
read must write to use the index differs, and was measured. On SQLite 3.45, which this
store runs on, a read must write both terms as the index writes them, and a comparison of
the instant is not taken for the second. On PostgreSQL 17 a comparison of the instant is
what implies the second term, and a test for NULL alone is not, because the server drops a
test for NULL of a column that cannot hold one before it looks at the index. So each
store's leg is its own text.

What the index costs the writes that move a task in it was measured through each store's
own port, beside 20,000 live tasks that were not due. Each call spawned one task, claimed
it, started it and completed it, in eight rounds of 300 calls, four with the index dropped
and four with it, interleaved. The medians, in milliseconds, without the index and with it:

- libSQL: spawn 1.94 and 2.00, claim 4.69 and 4.84, a task's ending 3.40 and 3.48. The
  index was built over the 20,000 tasks in 41 ms.
- PostgreSQL: spawn 2.57 and 2.47, claim 7.67 and 7.79, a task's ending 5.17 and 5.20. The
  build took 17 ms.
- MySQL: spawn 1.59 and 1.58, claim 4.57 and 4.57, a task's ending 3.67 and 3.58. The
  build took 94 ms.

The numbers are from a loaded shared machine, with a load average of 27 to 54 while they
were taken. On every dialect the difference is inside the spread between rounds of one
kind. On PostgreSQL the build takes a lock that blocks writes to `tasks` while it reads the
whole table, as the builds of versions 6 and 9 do to `runs`. The stores export no note for the
version in `SCHEMA_VERSION_NOTES`.

It is an index and nothing else. A build that predates it runs against the schema
unchanged. A read command never migrates, so version 11 arrives only through `migrate
--yes`, and on a libSQL database still at version 5 the reads of a queue answer as they do
at the current version, with no index to read through: a case holds the answers there, and
not their cost.

**Three decisions, which the maintainer approved on 2026-10-04.** Each is approved as
built. The first two are built as planned, and the third the plan did not have.

1. **The libSQL plan reader counts a range on `enqueue_at_ms` as a due range** (section
   3.2). Before, a range was a due range only on the three instants the engine hands work
   out by, and the reader refused each of the six statements that read live tasks in the
   order they were enqueued as a walk of `tasks`. What the gate protects still holds by its
   two mechanisms: the plan test names each of the six, with the LIMIT that bounds it, and
   the growth oracle still measures every shipped statement beside a backlog. `agedTasks`,
   `stuck --older-than`, the gauge of live tasks and the age of the oldest need the change.
   Without it the launch-deferral loop, a hung handler and an await nobody emits are found
   by a task id alone.
2. **The metric definitions.** Claim latency is two numbers: `claimLagMs`, which is the wait
   of the head of the queue, and a task's start latency, its first start less its enqueue
   instant, both of which `inspect` prints of one task. There is no `claimed_at_ms` column, which
   would be a write on the claim and a schema version, no histogram, and no rate.
3. **`stuck` lists seven legs where the plan had four.** The plan's rule was that a leg
   holds what the engine's next claim or sweep takes, which left a row a move is owed to
   that the engine refuses in no leg. Three legs list such rows, `dueNotAdmitted`,
   `lapsedNotReclaimed` and `deadlineNotCancelled`, each found through a bounded window and
   each counted by `--fail-if-any`, as this section says above.

**The drive verbs.** `enqueue`, `emit`, `cancel`, `retry` and `sweep` each make one call of
the store's port, and that call is the whole write. The command reads before it and after
it to say what happened. With its confirmation, arguments the command takes, and a schema
version inside the window of its store's reads, a verb always makes its call, and nothing it reads of a task, a run or
an event decides whether a row changes: the port's own guard does. What `cancel` must not
do to a saga, it asks of that guard (below). A test holds this on every dialect. The
command runs through `main` against one database, and the port call it is runs against a
twin: a second database built by the same calls with the same seeded ids. Both are handed
an id source of one seed, and after each step a dump of every table of the one equals the
dump of the other, and the command's answer is the port's. Each step also holds that the
command sent a batch of its port call, a step the port refuses included, so a refusal
decided from a read fails there. The dumps and the answers are held equal in the same way
on libSQL over the states a walk of the engine leaves, after every command, with a floor
under how many of each outcome the walks reach.

- `enqueue <taskName> --key K [--params JSON] --queue Q --target T` is `spawn` under the
  idempotency key. `--key` is required, so the command run again after a lost answer finds
  the task the first run made and prints `created: false`. It then reads the task it found
  and prints the name that task is stored under (`storedTaskName`) and whether it is the
  name this call passed (`taskNameMatches`). The name and the parameters beside them are
  this call's. The stored parameters are not compared, and the answer says so
  (`storedParams: not-compared`), because no read of the CLI selects a task's parameters.
  The spawn has answered before that read, so five failures of the read fail nothing. When
  the task cannot be read back for one of the five, the command still exits 0 with
  `created: false` and the task's id. `taskNameMatches` is then `null`, which says neither
  a match nor a mismatch, and `storedTaskNotRead` says which of the five:
  `store-unavailable`, `store-access-refused`, `permanent-store-error`, `unreadable` for a
  row a read refuses, or `not-found` for a task that is gone. Any other error of that read
  fails the command after the spawn, with the exit a failure of its kind has anywhere: 5
  for a schema the command does not read, and 1 for an error no rule names. That answer
  does not say what the spawn did, and the same command run again finds the task. The
  command table declares the outage: a fault at that read ends in exit 0, and the fault
  surface holds that on every dialect.
  An empty task name is a usage error: the hosted enqueue route refuses one. The parameters
  are one JSON value, parsed and written again by the two functions the hosted routes hand
  a store its JSON through, so a task enqueued here holds the bytes it holds when it is
  enqueued over HTTP, and `null` when none is given. A document that would not be stored as
  it was written is refused as a usage error that says which: a number that is not finite
  once it is read, as `1e400` is, a number that is not zero as it is written and reads as
  zero, as `1e-400` is, or a number of two to the 53rd or more that its stored text does
  not denote, as `12345678901234567890` is, which would be stored as `12345678901234567000`.
  The refusal is over the number's value and not its spelling. From two to the 53rd on
  every double is an integer, and the stored text is the shortest that reads back as the
  double. So the number as written, its digits times a power of ten, is compared with the
  number that text denotes, with a fraction or with none and whatever the sign of the
  exponent. `9007199254740993.0`, `9007199254740992.5` and `12345678901234567890.5` are
  refused. `9007199254740992.0`, `1e22`, `1e23`, which is stored as `1e+23`, and
  `1.7976931348623157e+308` are taken. Below two to the 53rd a fraction is read as the
  double nearest it. So what is stored, and what the printed digest is of, is what the
  caller passed, in canonical form: the same values, with a fraction below two to the 53rd
  read as the double nearest it. `emit --payload` is read the same way. A refusal of the port prints its words
  when it is of the queue or of the task name, the two strings the port checks before the
  parameters and the key, which core's own check of each decides. Any other refusal may quote the key, so its
  words print only with `--reveal`. The words are never searched for the key.
- `emit <eventName> [--payload JSON] --yes --queue Q --target T` is `emitEvent`. The first
  emit's payload stands. A later emit changes no payload, and wakes nothing in any state an
  engine path leaves, and the engine stamps the event's row with the batch that last wrote it. The answer says which this call
  was, `created` or `already-emitted`, from the event's state read before the write and its
  stored payload read after (`eventPayload`). It prints the stored payload's byte length
  and sha256 beside those of the payload it sent, and whether the two match. The stored
  payload's text is never printed, `--reveal` or not, because another caller may have
  written it. A name that starts with `$` is the engine's: it exits 3 with `reserved-name`,
  and no batch is sent.
- `cancel <taskId> --yes [--halt-rollback] --queue Q --target T` is `cancelTask`. With
  `--yes` the port is always called: no read stops the call. Cancelling a task that is
  rolling back halts its saga where it stands, and a step not yet rolled back stays as it
  is (section 3.10), so that takes `--halt-rollback`. Without the flag the command passes
  `unlessSagaBegan`, and the store cancels only a task whose saga has not begun, in the
  statement that cancels. A saga that begins beside the command is therefore not halted,
  whatever the command read before. The task is read before the call for its name and
  `stateBefore`, and again after the call, whatever the port answered. Beside the outcome
  `cancelled`, `sagaBegan` is of the read after, so it is true of the task the call
  cancelled: `sagaBegan: true` there means the cancellation halted a rollback where it
  stood, and `result` then says whether a step was left uncompensated. With
  `--halt-rollback`, a saga that began between the first read and the call shows there.
  A rollback the call halted is not live at the read after it, so `rollback` beside
  `cancelled` holds the facts of the read before the call: the attempts, the budget and
  every run. It is printed when that first read found the task rolling back. A saga that
  began between the first read and the call prints `sagaBegan: true` and no `rollback`.
  When the port answered true the cancellation stands, so five failures of the read after
  it fail nothing. When the task cannot be read back then for one of the five, the command
  still exits 0 with the outcome `cancelled`, `sagaBegan` is `null`, and `taskNotRead` says
  which of the five: `store-unavailable`, `store-access-refused`, `permanent-store-error`,
  `unreadable` for a row a read refuses, or `not-found` for a task that is gone. The
  `rollback` of a halted
  rollback is printed then as well. Any other error of that read fails the command after
  the cancellation, with the exit a failure of its kind has anywhere (5 for a schema the
  command does not read, 1 for an error no rule names) and with no outcome. The same
  command run again answers `already-cancelled`. The command table declares the outage: a
  fault at the read that follows the cancellation ends in exit 0, a fault at the read
  before it exits as any read's does, and
  the fault surface holds both on every dialect. When the port answers false it wrote
  nothing, and a failure of the read after it exits as any read's does. The task as it
  stands after says why the port answered false: gone (exit 8), cancelled already (exit 0, `already-cancelled`), rolling
  back with no `--halt-rollback` (exit 2, `confirmation-required`, with the rollback facts
  `taskFacts` carries: the attempts, the budget and every run), ended another way (exit 3,
  `already-terminal`), live with a run in another queue, which no engine path writes
  (exit 3, `run-in-another-queue`), or live with nothing in its rows that refuses it,
  because it changed between the call and the read (exit 3, `not-cancelled`). Without
  `--yes` the command changes nothing, and says from the one read what it would do and
  which flags it would take, or exits 8 when that read finds no task.
- `retry <taskId> --yes --queue Q --target T` is `retryTask`. The one read it makes is
  `taskAdmission`, before the call and after it. When the port answers null it wrote
  nothing, and the read after names why from the guard's own conjuncts. A task that is live
  at that read, with a live run, exits 0 and prints that run. Its outcome is `revived` when
  the task was failed before the call, which is this call delivered twice or another
  caller's revival. It is `already-live` when the task was live before the call: a repeat
  that finds its revival made, or a task that never failed. The read cannot tell those two
  apart, and neither is revived. Without `--yes` nothing is called, and the command says
  what `--yes` would do, from the read before the call and by the reading it makes of a
  refusal: `wouldBe` is `revived`, `already-live` with the live run, or `refused` with the
  cause, the causes and the conjuncts a refusal prints. So a failed task whose saga began
  is told `saga-began` before it is confirmed, and not that it would be revived.
- `sweep --queue Q --target T [--limit N]` is `sweep`, and then a read of the queue's next
  wake. It cancels the tasks past their deadline and takes back the runs whose lease
  lapsed, as a tick's first step does, up to the limit (20 by default, at most 1,000), and
  it claims nothing. `atLimit` says the sweep made as many transitions as its limit, and so
  may have left more. When it is false the sweep made fewer, and that does not say nothing
  is owed: the port answers the transitions this call won, and a row another sweeper took
  from under it is not among them. `stuck` lists what is still owed.

`emit`, `cancel` and `retry` change nothing without `--yes`. They exit 2 with
`confirmation-required` and print what they would do, from the read before the write,
unless the command refuses for another cause first: a `cancel` or a `retry` of a task that
read does not find exits 8, and an `emit` of a reserved name exits 3.
`enqueue` and `sweep` take no `--yes`: an enqueue under a key and a sweep are what a
deployment does unasked, and each is safe to send again. Every one of the five names its
store again with `--target`, as `migrate` does, and a mismatch exits 2 before anything
opens. Nothing falls back to another variable: the store is `DURABLERUN_STORE_URL` and the
queue is `--queue`, and `TURSO_*` and `DURABLERUN_QUEUE` are not read. A drive verb never
creates a database. Only `migrate --yes` may, so a verb pointed at a `file:` URL that names
no file exits 5 and leaves no file.

A refusal names its cause from a read made after the port answered, and says so with the
words `As of this read`: the port's answer is one bit, and the row can move between that
answer and the read. A revival the guard refuses is named by the conjuncts that are false.
Thirteen conjuncts give nine causes, and a task that is not there is the tenth.

| Cause | Conjuncts of the guard | Meaning |
| --- | --- | --- |
| not-failed | failed | the task is not failed, and only a failed task is revived |
| run-in-another-queue | ownsEveryRun | one of the runs that name the task is in another queue |
| no-failure-reason | hasAFailureReason | the failed task holds no failure reason |
| completed-payload | hasNoCompletedPayload | the failed task holds a completed payload |
| no-run | hasARun | the task has no run of its own |
| live-run | hasNoLiveRun | the task has a live run |
| counter-out-of-range | attemptsInRange, infraRetriesInRange, everyRunOrdinalInRange, budgetTakesOneMore | a counter of the task or the ordinal of a run is outside its range, or the budget cannot take one more attempt |
| out-of-accounting | chargeIsTheAttemptsOrOneMore, chargeWithinBudget | the attempts and the infrastructure retries do not account for the top run, or the charge is past the budget |
| saga-began | sagaNotBegun | the task's saga began, and a task whose steps were rolled back is not revived (section 3.10) |

The answer prints every conjunct that is false under `conjunctsNotHeld` and every cause
they give, and it names the first, in the guard's order, as the cause. Two conjuncts speak
of a failed task, `hasAFailureReason` and `hasNoCompletedPayload`, and each gives its cause
only to a task that is failed. A completed task holds a payload and no failure reason, as
it should: both are false of it and print under `conjunctsNotHeld`, and its one cause is
`not-failed`, with that one sentence. A conjunct that was
not asked, because a counter it computes with is out of range, prints under
`conjunctsNotAsked` and gives no cause: the counter's own conjunct is the false one. The CLI's map from a
conjunct to its cause is keyed by core's list of the conjuncts, so a conjunct the guard
gains stops the build until it has a cause. When every conjunct holds at the read, the task
changed between the call and the read, and the answer says that and names no cause. A test
enumerates the conjuncts and plants a state for each, by the engine where an engine path
reaches it and by fixture SQL where none does, and requires the command to name it.

**A flag given twice.** Every command refuses a command line that names a flag twice, with
exit 2 and the flag's name, before anything opens: with two values, with one value twice,
joined to its value by an equals sign, and in both spellings at once, and a boolean flag the
same. The parser would otherwise keep the last value, so a purge whose completed window was
named as a hundred years and then as an hour would purge under the hour, and a command line
that contradicts itself is not one anybody meant. `test/flag-twice.test.ts` generates the
cases from the command table, for every flag of every command.

**The purge verb.** `purge --queue Q --target T --completed-after D --cancelled-after D
[--failed-after D] [--limit N] [--execute]` is the one command by which an
operator deletes a task and the rows of its unit. It calls the retention port (section 3.12), as `selftest`
alone does beside it, which sends each of the port's calls once to a queue of its own and
deletes nothing. `purge` deletes through that port's calls and nothing else: it runs core's one walk over the port
(`purgeWalk`, section 3.12), which the simulated week and the tests run too.
`purgeCandidates` lists the ended tasks that are a window old, `purgeUnit` deletes one unit
in one batch whose compare-and-set holds the whole barrier at the instant of deletion, and
`purgeAdmission` reads what the barrier says of one unit. The command builds no statement of
its own, and core's entry exports no builder of a purge for it to import.

A window is a duration as `stuck` takes one. `--completed-after` and `--cancelled-after` are
required and have no default: a command line that leaves one out exits 2 and says there is
none. Without `--failed-after`, failed tasks are kept, because `retry` can revive one. A
window under 3,600 seconds exits 2 before anything is sent. The floor is core's
(`MIN_RETENTION_SECONDS`), and the port refuses a shorter window as well.

Without `--execute` the command is a dry run. It sends only read batches and deletes
nothing. It lists each candidate under `wouldPurge`, or under `kept` with what the barrier
says of it, or under `gone` when the task is no longer there, and says that each verdict is
as of this read: a purge reads every condition again, inside the statement that deletes. A
purge can take more than a dry run lists, because it takes with a unit the units that only
it kept, and a dry run reads each unit as the database stands. `--execute` is the verb's one
confirmation, and `purge` takes no `--yes`. The dry run is the default, `--execute` is the
word that turns it into a purge, and a `--yes` beside it would be a second spelling of one
meaning. A `--yes` is refused as any flag the command does not take.

With `--execute` the command sends one `purge-unit` batch for each candidate it reaches,
until its limit of units went. One kind of candidate gets no batch: a task whose key is in
the engine's spawn namespace and names no parent that can be read, which the port keeps
before it builds one (section 3.12). For each unit that went it prints the task's id and name, the
state it ended in, the instant it ended, the sha256 of the idempotency key it was spawned
under, or null, and the rows that went from each of `tasks`, `runs`, `checkpoints`, `waits`
and `events`. The key prints as its digest and never as itself, with `--reveal` or without:
a report of what was deleted is kept, a purged task's key is free to be used again, and the
digest is what finds a unit in a report by its key. A unit of a task the engine ended holds
no wait (section 3.12), so `waits` prints 0, and a case holds that it prints the count for a
unit that does hold one.

A unit the port answers kept is not an error. The command then reads what the barrier says
of it and lists it under `kept`, with `reasons` and `conditionsNotHeld`, as of that read.
Core names the nine conditions of the barrier once (`PURGE_BARRIER_CONDITIONS`), and the
CLI's map from a condition to its reason is keyed by that list, so a condition the barrier
gains stops the build until it has a reason.

| Reason | Condition of the barrier | Meaning |
| --- | --- | --- |
| not-ended-a-window-ago | endedAWindowAgo | the task is not in a state the policy names, ended at least that state's window ago |
| unstamped | stampInRange | the instant the task ended is not a stored instant in range |
| live-run | noLiveRun | a run of the task is live, though the task has ended |
| outcome-held | noRunHoldsTheOutcome | a run of another task holds the task's outcome |
| awaited | noWaitOnTheOutcome | a wait names the task's completion event |
| parent-can-run-again | parentCannotRunAgain | the task that spawned it is live or failed, or its key names no parent that can be read |
| key-changed | spawnedUnderThisKey | the task is not spawned under the key it was listed under |
| run-in-another-queue | ownsEveryRun | a run of the task is in another queue |
| oversized | withinTheCheckpointCap | the unit holds more checkpoints than one batch may delete |

When every condition holds at that read, the unit changed between the purge and the read,
and the one reason is `none-as-of-this-read`. When no task is there at that read, the unit
is listed under `gone` and not under `kept`: another purge took it, or the store delivered
this command's batch twice. A test plants a unit for every condition, by the engine where an
engine path reaches it and by fixture SQL where none does, and requires a dry run and a
purge each to name it.

A listing names only what a purge could take by its state and its age: an ended task in a
state the policy names, with a stored stamp in range, at least that state's window old. So
no dry run shows a failed task under a policy with no failed window, a task younger than
its window, or a task whose stamp is NULL, which a build older than the stamp leaves. The
command lists none of these as kept, because no read of the port lists them at all. An
operator finds such a task by `inspect`, which prints its state and, for a run that
completed or failed, when it did.
The two reasons `not-ended-a-window-ago` and `unstamped` are therefore reached only when a
row moves between the listing and the read of the barrier, which the test plants.

One run is one pass from the oldest candidate, and `--limit` is its one bound. A pass takes
what it frees: a unit kept only by a unit the same run then purges, as a child is by a
failed parent that is listed after it, is tried again and goes in that run. A unit the run
lists as `gone` frees what it kept in the same way, and so does a unit under
`outcomeNotKnown`, which may have gone: the run stops at that unit, says `more`, and the
same command line run again tries what it kept. `--limit` is the
most units one run purges, or lists as ones it would purge, 100 by default and at most
1,000. Nothing bounds the candidates a run examines but the queue, and nothing bounds its
second tries. One run sends a listing for every 100 candidates (`PURGE_WALK_PAGE`). Each
look at a candidate sends a purge, but for the kind named above, and a read of the barrier
when the purge keeps the unit. So a queue whose kept units grow costs each run
more: under a policy with no `--failed-after`, the children of failed parents are candidates
for as long as they stand, and every run purges at and reads each of them again. The answer
prints, as `examined`, how many looks the run took, a second try counted with a
first look, so that cost is in every report. With 30 kept children in front of two tasks, a
run at a limit of 1 sends one listing, 31 purges and 30 reads, and at a limit of 100 one
listing, 32 purges and 30 reads, which a case counts. Second tries cost more than that, and
their worst case is the square of the candidates. A unit kept by a held outcome or a wait
is looked at again after every round in which any unit left, because the read of the
barrier does not name the run that holds the outcome. In a chain of n units, each kept by
the one listed after it, every round takes one unit and looks at all that are left: n(n+1)/2
purges and n(n-1)/2 reads. A case counts 210 and 190 for 20 units, and the same shape
measured over a port held in memory took 5,050 and 4,950 for 100 units and 20,100 and
19,900 for 200. A bound on what a run examines, with a
place to resume from, was built and taken out again, and BUILD.md records it as an option
with what building it taught.

`finished` says that every call the run made was answered. `more` is false only when the run
reached its end: every candidate was examined, and no kept unit was owed another try. It is
true when the limit stopped the run with a candidate unread or with a kept unit owed another
try, and when it stopped at a failure. The same command line run again, from the oldest,
then takes what the first left. A kept unit is looked at again when a unit that left could
have made any one of its false conditions hold, whatever else keeps it, and the look reads
its reasons afresh: a run that reached its end prints no reason it made untrue itself. A
run its limit stopped prints each kept unit as of its last look, and says `more`. So when a
run ends with `finished: true` and `more: false`,
the same command line run again at once, on a database nothing else changed, purges nothing
and lists the same units as kept for the same reasons. And a command line repeated until it
says `more: false` leaves no unit the barrier would let go. Cases hold that for a child, the
failed parent that kept it and two tasks behind them at a limit of 1, for 150 children listed
before the parent that holds their outcome, past the limit, and over the states ten walks of
the engine leave (below).

Besides a command line it cannot read, the command refuses three things before it reads a
candidate. A `--target` that does not name the store exits 2 before anything opens, as for
every write. A database whose recorded schema version is not the build's exits 5 and names
both versions, at the older versions libSQL's reads accept as well: the statements of a
purge read the indexes version 12 adds. And a database whose test clock is set exits 2 with
`fake-clock`, for a dry run too, because a unit's age is read against database time. The
command learns that from `queueStatus`, the read that reports the flag for a queue. Each
refusal leaves a dump of every table as it was and sends no purge batch, and each is held
beside the same command line with the cause taken away, which changes the database. A
`file:` URL that names no file exits 5 and creates none.

An answered write is not reported as a failure. When the store fails partway through a
purge, the command prints the units it had reached, on stdout, with `finished: false` and,
under `stoppedAt`, the call it was in and the task that call was for. It exits as the
failure does, 6 for an outage and 4 for a refused credential.
A unit whose purge was sent and not answered is printed whole
under `outcomeNotKnown`, with its task's id and name, its state, the instant it ended and
the sha256 of its key: its batch may have committed. An operator does nothing with it but
run the command again. The repeat lists the unit again if it stands, and does not if it
went, and a report that joins units by the digest of their keys reads the unit from this
list when no later run names it. A failure that leaves no unit in any list has no report to
print, and prints as any failure does: on stderr in text, and with `--json` as the failure
alone.

`test/purge-twin.test.ts` holds that the command deletes through the port and nothing else, and it holds
that against the model of the barrier and not against the walk, which the command runs. The
command runs through `main` against a database, and a dump of the six protocol tables is
taken before each command and after it. The oracle of the retention surface (section 3.12), which states
each condition a second time, from the model, is applied to the first dump in the order the
command printed its units: it must let each go, with the rows the command printed for it,
and what it leaves must be the second dump. No command may take more than its limit. When a
run says no more remain, no unit may stand that the model lets go, and every unit it printed
as kept must be one the model keeps as the database stands. After such a run, and after a
dry run, each unit printed as kept must be printed with exactly the conditions the model
finds false of it, and the reason each names. The model reads the six protocol tables, so
on every dialect a dump of every table and of the schema's objects is taken beside them,
and whatever of it is not a row of those six must be as it was: a command that wrote a row
of `meta` or made an index beside its purge fails there. A dry run is held to the port
itself: the test lists every candidate from the port and reads what the barrier says of
each, and the command lists as ones a purge would take exactly the units every condition
holds of, and as kept exactly the others. That holds on every dialect over seeded tasks, two
sagas, a child the barrier keeps and a child only its failed parent keeps, through a dry
run, a purge under a limit, a purge that keeps failed tasks, a purge of the rest and a purge
with nothing left, which purges nothing and keeps the same unit for the same reason as the
run before it. The holds of a run's end are read only of a run that says no more remain, so
the case names the three commands that say it and fails when another list does. It holds on
libSQL over the states ten walks of the engine leave, each with units the barrier keeps
written into it, because no walk of those seeds leaves one: a child of a live parent, a
second such child with a run in another queue, which is kept for two reasons, and a child
listed before its failed parent, which a purge that names failed tasks frees. There the
same command line, three units at a time, is repeated until it says no more remain, first
keeping failed tasks and then naming every state, and is then run once more: 78 commands
purged 122 units, 39 completed, 32 failed and 51 cancelled, with 42 checkpoints, and printed
160 units as kept, 60 of them for two reasons, with 8 second tries, in 20 chains of 48 runs,
under floors below those counts. Each of the 20
repeats purges nothing and keeps the same units for the same reasons, and a repeat that
keeps no unit fails the test, because it compares nothing. What the walk does with the
port's answers is held in core, over a port held in memory (section 3.12).

**The self-test.** `selftest --queue Q --target T` sends the batches the commands send, to
a queue of its own, and says what each call answered. It is for a branch or a snapshot of a
database, before the database itself is migrated or purged for the first time: a database
that refuses a batch, or answers one otherwise than the engine does, is found there and not
during an incident. It spawns two tasks and emits one event and deletes nothing. It spawns
a task under a key and spawns it again, which must find the first. It spawns a second task
whose cancellation deadline passes as it is spawned, and reads that task by its key. It
reads the first task's snapshot, its outcome, its checkpoints and what the guards say of
it, then what the driver owes the queue, the queue's live tasks by age, its gauges and its next wake. It sweeps,
which must cancel the second task and leave the first. It reads an event of its own, the
waits on it, emits it and reads the payload back. It asks for a revival of the first task,
which the guard must refuse, cancels that task, lists what a purge may take, which must be
nothing, sends the purge of the task it cancelled a moment ago, which the barrier must
refuse, reads what the barrier says, which must be that the age alone does not hold, and
counts the queue's rows. `src/selftest.ts` holds the steps, each with the call of the
command table it is for.

Every check reads the state a call left where that and the call's own answer can differ, so
a store that delivers a batch twice still passes. Five calls answer of this queue what they
answer of an empty one, because what would tell the two apart is a run a worker claimed or a
unit a window old, and `selftest` makes neither: the read of checkpoints, the read of an
event's waits, the revival, the listing of what a purge may take and the purge. Of those it
shows that the database takes the batch and answers nothing, and no more. A test routes
each call that names a queue in turn to another queue, has the clock answer no instant, and
requires the run to fail for every one of them but those five, by name. It leaves out the
read of the schema version.

It declares every batch label the other commands declare but four, and the command table
names those four with the reason (`NOT_SENT_BY_SELFTEST`): `migrate:bootstrap` and
`migrate:v<N>`, which a migration sends only to a database below the build's version, and
`sweep:lost-launch` and `sweep:claim-timeout`, which a sweep sends for a run a worker
claimed. No command can claim a run: the ports the CLI opens hold no claim. A test walks
the table and fails when a command declares a label that `selftest` neither declares nor
names, so a command that joins the table with a new batch joins `selftest` too. The report
prints each step with its call, its labels and its result, each label with its result,
and the labels not sent with their reasons.

It refuses, having written nothing, a database that is not at the build's schema version
(exit 5), because the batches it sends are that version's, and a queue that holds any row
(exit 2, `queue-not-empty`, with the counts), because its last check counts the queue's
rows. It is not refused under a test clock. The queue is its own while it runs too: a
worker that claims one of its tasks between two calls, or a task another caller enqueues
there, shows as an answer that is not the expected one. It stops at the first call the
store fails, or that answers otherwise. The report prints on stdout whatever the exit, with
the calls it reached and `not-run` for the rest. The two reads the refusals rest on are
calls of the report too, so a store that fails one of them prints the report as well. Under
`labels`, each label's result is read from the batches that were sent and not from the step
that was running, because a step sends more batches than its own call's: it reads the state
the call left. The opener keeps that record of the batches it sent only for `selftest`,
the one command that reads it: every other command's opener keeps none, so a long purge or
sweep holds nothing for each batch, and a case walks the command table and requires that.
The record has a floor. Every step sends at least the batch of its own call, so a step that
ran and left nothing in the record ran over a store that keeps none, and a report read from
an empty record would say every label was not sent and pass. Such a run ends at that step,
which is its first, with exit 1, as a defect of the CLI: the bin's opener keeps the record,
so only an opener that does not reaches it, and a case hands `selftest` one.
A label whose batch the store failed prints `failed`, a label the store
answered prints `ok`, and a label that was not sent prints `not-run`. The step that was
running names the label that failed under `failedAt`. A case refuses every batch of a run
in turn, a label's later sendings too, and requires exactly that. A step can also end on an
error with a name of its own when no batch failed: the store answered, and the answer
raised the error, as a schema version the store refuses does after the batch that read it
answered. Then the labels the step was answered under are not `ok`: they print `unexpected`
and the step names them under `failedAt`, and the exit stays the error's. A call the store failed exits as the failure does, and a
call that answered otherwise exits 11, with what it answered under `found`: a count, a
flag, names of the purge barrier's conditions, or a state as every command prints a stored
one, the engine's own as it is and any other hidden unless revealed. An id is compared
and not printed: what prints is whether it is the expected one. Of a read of a task by its
key, what prints is which way it missed: the key finds no task, or it finds another task
than the one spawned under it. Which of the two it was is no stored text, and neither id
prints. The generated case of bent answers requires both sentences, of the bend that
answers no row and of the one that replaces every text.

An answer the store cannot read is an answer that is not the engine's, so it exits 11 too
and never 1, which is a defect of the CLI. Every error the CLI has no name for was asked
whether an answer of the database can raise it inside a step, and each of these can: a
`RangeError` that is no refusal of a port, which is a decoder refusing a stored row, such
as a state that is not the engine's own; a `TypeError` that is no refusal of a port, which
is a read that found no row or no column it needs, or a driver's result of another shape
than its contract; a plain `Error` of a batch that answered another number of results than
it sent statements; and any error of the step's own check reading such an answer. So an
error of that kind thrown after the store answered a batch of the step is reported as an
answer of that step: the step prints `unexpected`, and `found` names the error's class and
the labels the step was answered under. A step reads its answers together, its call's and
those of the reads that check it, so when one is off it cannot say which: the labels of
its call and every label it was answered under print `unexpected`, for an answer it could
not read and for one it read and found wrong alike. A label prints `ok` only when every
step that was answered under it ended well, or ended at a later batch that the store
failed. The generated case requires, of every run a
bent answer ended, that the bent label does not print `ok`. The error's words can quote the row, so
they print only with `--reveal`. An error thrown before the store answered any batch of
the step is no answer, and stays exit 1. The rule reads when the error was thrown and not
who raised it, so a defect of the CLI that throws one of these after a batch answered
exits 11 too. That is accepted for two reasons: an answer of the database can raise each
of these errors, so exit 1 would call a database's answer a defect of the CLI, and the
report prints the error's class under `found`, which is where a reader starts either way.
Decoders that mark their own refusals would tell the two apart, and BUILD.md records that
as an option with its trigger. An executor names every error of its driver as an
outage, a refusal of its credential, a permanent error, a schema error or, on MySQL for a
string longer than its column, a refusal of a port, so a driver's error is never among these. A
case bends the answer to every label four ways (every text replaced, every value null, no
row, one result too few) and requires that no run exits 1. What it leaves is two
cancelled tasks and the event it emitted, and on PostgreSQL the row that locks that event's
name. A purge takes the tasks once they are a window old, and no purge takes an event a
caller emitted. A run that stopped earlier leaves the tasks it had spawned pending, which
no worker runs, because no handler is registered under their name: `stuck --older-than`
lists them and `cancel` ends each. So a run after a lost answer names another queue: on the
queue it wrote to it is refused. The fault surface holds that at every batch it sends: the
same line is refused there and changes nothing once a row was written, and on another
queue it passes and leaves the rows a run without a fault leaves.

**The week receipt.** A week of the recurring workflow on a deployment is shown by one
JSON document, the week receipt, and `apps/dogfood/src/week-receipt.ts` checks it. `pnpm
week-receipt <receipt.json>` exits 0 when the checker accepts the receipt, 1 when
it refuses it, with each refusal on a line, and 2 when no one file is named or the file is
not JSON. The receipt holds documents this CLI printed with `--json`, as they were
printed, and the checker reads a few members of each:

- `kind`, which is `week`, and `queue`, the week's queue. Every document but the
  self-test's must be of that queue, but for the failure of a purge that reached no unit,
  which prints no queue.
- `selftest`: the report of a `selftest` that passed, on a branch or a snapshot.
- `start` and `end`: a `stats` report, read for the database's instant and for whether a
  test clock is set, and a `sizes` report, read for each table's count.
- `days`: for each day a `stats` report, a `sizes` report, and under `purges` that day's
  `purge --execute` reports, read for their policy, for `finished` and `more`, and for
  each unit's state, the sha256 of its key, and the runs that went with it. A day holds
  every run's report as printed. A purge the store failed before it reached a unit, by
  an outage, a refusal of its credential or a permanent error of its own, prints its
  failure and none of those members, and it is read as a run that took nothing and did
  not finish, so it is no
  purge of its day and a later run that finished is. A refusal of the command is no run
  of a purge, and a day that holds one is malformed: the schema's version, a usage error,
  a port's refusal, and an internal error too. One refusal is read: a purge refused
  because the database's test clock was set, which prints its failure beside its policy,
  shows that the clock was set during the week, and the week is refused for that.
- `failedDryRun`: a dry run of `purge` with `--failed-after 1h` that finished and says no
  more remain, read for its failed window and for the failed units it lists.
- `lookups`: `inspect --key` reports, each read for the sha256 of the key and for how
  many runs the task holds.
- `seal`, `injection`, `explanation` and `attestation`: the hash a second person
  published, the task id, cause and nonce that person revealed, the operator's `explain`
  report, and the instant the maintainer attests the hash was published.

A period is one hour, named as `date -u +%Y-%m-%dT%H` prints it, and its task is enqueued
under the key `digest-<period>`. The week's periods are the 168 hours from the hour of
the start sample. A period is found when the sha256 of its key is in a `purge --execute`
report, under `purged` or under `outcomeNotKnown`, or in a lookup. A unit whose purge was
sent and not answered may have gone, and no later report lists a unit that went, so it
counts.

The bound of a table is the start sample's count, plus a digest unit's rows for each hour
of the completed window and 25 more, plus a digest unit's rows for each failed unit the
dry run lists. A daily purge leaves standing the units of its window and of the day and
the hour until the next, and a purge with no failed window keeps every failed unit. A dry
run lists a failed unit once it is a failed window old, so a dry run under a long window
lists too few and the bound drops their rows. The dry run is therefore taken under the
shortest window the verb takes, an hour, and the checker refuses a longer one by name. A
digest unit's rows are its task, one run, the checkpoint of its read and of its sleep, and
its completion event, which is what the simulated week of section 3.12 measures, and a
case holds the two equal. A unit that was tried again holds a run for each attempt, and so
does one a sweep took back from a worker that died. The week on the release alpha.1 holds
every digest unit its purges print to the bound's rows, and it has a completed unit with
two runs and failed ones with five. So the bound of runs also allows every run the
receipt shows a unit held beyond its first: the rows a purge report prints of a unit it
purged, and the runs a lookup lists. A unit named by both counts once. A unit whose purge
was not answered prints no rows, and it is allowed the five attempts of the default retry
policy. The start sample counts whatever the queue held then. The steps of the sealed
injection have the deployment take the injected task before that sample, because the cause
that is sealed is the one the task holds once taken, and the hash is published before the
sample. So the start sample counts the task with its run, and with its wait when it
awaits an event, which the deployment parks as it takes the task. What the steps add
after the start sample is the operator's `cancel`, which writes the event of the task's
ending and removes the wait. So the bound allows the injected task one event more, and no
wait. That is measured: the week on the release alpha.1 injects a task of a name no
handler is registered for and a task that awaits an event nobody emits, requires
`explain` to name each one's sealed cause once alpha.1 has taken it, reads each one's rows
then and at the end of every period until the operator has cancelled it, and holds the
allowance equal to the most either gained of each table. A task cleared another
way is not measured and not allowed for: an awaiting task whose event the operator emits
completes with a checkpoint, where one that is cancelled holds none.

The checker reads every member once, into the fields above, and then judges only what it
read. It refuses a receipt for each thing that is wrong with it:

| Cause | Refused when |
| --- | --- |
| unknown-kind | the receipt is no object, or its `kind` is not `week` |
| malformed | a member the checker reads is missing or of the wrong type, a document is of another command or another queue, or the failed-window dry run is not whole |
| test-clock-set | a sample was taken under a test clock, whose instant is no instant, or a purge of a day or the failed-window dry run was refused because the test clock was set |
| span-under-seven-days | the end sample is less than 168 hours after the start sample |
| missing-daily-snapshot | a sample is more than 25 hours after the one before it, or not after it |
| sizes-over-bound | a table's count at any sample is over its bound, or is a count the command capped |
| periods-missing | fewer than 160 of the 168 periods are found |
| seal-mismatch | the published hash is not the sha256 of the task id, the cause and the nonce, each followed by a line feed |
| seal-published-after-the-start | the instant attested for the hash is after the start sample |
| explanation-differs-from-the-seal | the `explain` report is of another task than the sealed one, or names another cause |
| day-without-purge | a day holds no `purge --execute` report that finished |
| no-selftest-record | the receipt holds no report of a `selftest` that passed |
| failed-window-too-long | the dry run's failed window is longer than 3,600 seconds, the shortest the verb takes |

It fails closed. A case records every member the checker reads of a well-formed receipt
and requires a refusal with each one taken away, and with each one of another type. The
well-formed receipt of the cases is made by code from a model of a week, and each
doctored receipt is that one with one thing broken by one function, refused for its own
cause and no other. A second file of cases runs the commands against a database and hands
the checker's readers what they printed, so a member a command renames is one the checker
no longer reads.

The checker can prove only what the documents say. That the hash was published before the
operator started is the maintainer's attestation. The steps of the sealed injection are in
the README's section "Operating a deployment". `.github/workflows/operable-week.yml`
makes the hourly enqueue, the daily samples and the daily purge of such a week. Its one
job runs only while a repository variable is set, it requires the secret store URL to
equal the URL another variable pins before any command runs, and it writes each report to
a file of the run's artifact and none to the log. It runs the CLI of one commit, which a
third variable names by its full id. GitHub reads the workflow file from the default
branch, so the steps are main's, and the job fetches and checks out the pinned commit and
no other, so the CLI is that commit's and a pull request merged during the week changes no
member of a report. A value that is not 40 lowercase hexadecimal digits stops the job
before any command opens the store, and so does a checkout that leaves another commit.
The pinned commit must be one main holds. GitHub hands over a commit of a branch that
was never merged, and of a fork, by its id as well, so the job fetches the whole history
of main after the checkout and stops when the commit is not in it. It stops too when the
commit tracks a file named `week-*`, because the job keeps every file of that name as a
report. The enqueue and the purge, which write,
name their `--target` from the pinned URL, so the CLI refuses a credential of another
database for them too. The samples, `stats` and `sizes`, are reads, which take no
`--target`, so that check alone holds them to the pinned database. Cases read the file and run its steps
against a stand-in for the CLI, under the shell GitHub runs a step with, which stops at
the first command that fails: the checkout fetches the pinned commit alone and refuses a
value that is no full id, and one case runs the checkout under a real git against a
repository it builds on disk, where a commit main holds is taken and a commit of a
branch main never took is refused, the enqueue is under the hour's key, the purge runs again
until the verb says no more remain, and a purge whose report cannot be read stops the job
with nothing of the report in the log.

**The schema window for a write.** A drive verb is held to the window a read is held to. It
exits 5 outside it and prints the recorded version and the versions the build reads. On
libSQL that window starts at version 5, and a verb may write there because its twin passes
there: the test runs every verb's twin at each version from 5 to the build's. The verbs it
runs are the drive verbs of the command table, which is every command that writes but
`migrate`, `purge` and `selftest`, so a verb that joins the table joins the test, and one
whose twin fails at a version fails by name. `purge` and `selftest` are held more narrowly:
each refuses every version but the build's (above). Versions 6 to 12 add indexes, empty versions and triggers, and no
statement a drive verb sends names a column or an index a later version adds. PostgreSQL and
MySQL read their own version alone, so a drive verb exits 5 on an older database of either.
No command has a second path for an older schema.

**One pass of a deployment.** `tick --url U [--timeout D]` opens no store. It sends one POST
to the tick route of a hosted deployment (section 3.5) and prints the route's answer under
`tick`, whole: what the pass swept, claimed and launched, the worker's outcome, the next
wake and whether a backlog is left. The token is `DURABLERUN_TICK_TOKEN`, sent as a bearer
in the Authorization header and nowhere else. `--url` is to `tick` what `--target` is to a
write, the deployment named again. Nothing is sent unless its origin is the origin of
`DURABLERUN_BASE_URL`, and a mismatch exits 2 with `origin-mismatch` before any connection
is made. Both must be https, or http to a loopback address (`localhost`, `127.0.0.1` or
`[::1]`), with no user name and no password, and a token that holds a character a header
cannot carry is refused, so neither URL as given nor the token is ever printed. The request
goes to `/api/tick` of that origin whatever path either URL holds. A redirect is answered
as the status it is and never followed, so the token goes to no second origin. The wait
ends through the injected clock after `--timeout`, 60 seconds by default. The longest wait
is 2,147,483 seconds, which is what a timer holds: the runtime fires a longer timer at
once, so a longer wait is refused before anything is sent (`24d` is taken and `25d` is
not). The answer's body is read as it arrives, and at most 4 MiB of it. A tick's body lists
every transition its sweep made, about 600 bytes each at the widest ids, so that holds a
pass that swept several thousand rows. Reading stops at the first byte past it, so a long
answer is never held whole. The command exits 4 when the deployment refuses the token (401
or 403). It exits 6 when the deployment could not be reached, did not answer in time, or
answered that it cannot now: 408, 425, 429 and any 5xx, a gateway's 502 or 504 among them,
because a tick is safe to send again. One 5xx is not an outage: a 500 that carries a
hosted route's error body, `{ "error": "<code>" }`, with one of the two codes a route
gives a 500. A route answers 503
for what it knows a retry cures, so its own 500 is a failure it does not class as an
outage: `internal_error` for every error it cannot name, a schema it does not read and a
permanent store error among them, and `authorization_invalid` for an authorization answer
it cannot use (section 3.5). The code promises no more than that. The command exits 7 as
`deployment-error` and prints the code. The CLI does not load the driver, so it holds the
two codes in a list of its own, and a case of `tick` asks the driver's router for each. A
500 with any other code, or with no such body, is not known to be the route's: a platform
or a gateway answered, and it exits 6. A code that a later build of the route gives a 500
therefore exits 6 until the CLI's list names it. A deployment whose store refuses its
credential answers 503 (section 3.5), so `tick` exits 6 for it and not 4: the route's
answer does not say what refused, and exit 4 of `tick` is for the tick token alone.
It exits 7 as well for any other status, for a 200 whose
body is not one JSON object (`unexpected-answer`), and for a 200 whose body is past the cap
(`answer-too-large`): no tick route is known to have answered, and if one did the pass ran.
An answer that does not come in time leaves the outcome unknown: the pass may have run, and
a tick is safe to send again.

**Redaction.** A value a user wrote prints as its byte length and sha256, and its text
prints only with `--reveal`: params, a checkpoint's state, an event payload, a
completed result, a failure reason the task's code wrote, a failed rollback's error, and
an idempotency key. No command reads a task's headers. The four failure reasons the engine writes print by name
(`$ClaimTimeout`, `$RelaunchCapExhausted`, `$InfraRetriesExhausted`, `$Cancelled`). Task
ids, task names, event names, checkpoint names and queue names print. A store's own
error message prints only with `--reveal`, because a driver can quote a stored value in
it, and so does what refused a stored row the store's decoders cannot read, which
`result` and `checkpoints` answer with exit 10; a port's refusal names only what the
caller passed, and prints. `inspect` prints the idempotency key a task was spawned under as
its length and sha256, and a child's key, which the engine built from its parent's id and a
step key, the same way beside the parent it names. When no task was spawned under the key
`inspect` was given, its answer does not quote the key. A task's state, a run's state and a
wait's status print when they are one of the engine's own. Any other text there is a stored
value nothing vouches for, which every schema's check refuses, and it prints as its length
and sha256 unless revealed, as the reason a decoder refused that row with does. `explain`
prints an ended task's outcome as `result` prints it, redacted the same way. Nothing else
in its answer is a value a user wrote: it holds ids, task names, event names, step keys,
states and reason names of the engine's own, counts, instants and flags. Its cause for a
row that is not readable prints one list, `notReadable`: an outcome the decoders refuse,
each corrupt integer by its field and the ids of its row, and the task and each run or wait
whose state or status is not the engine's own by the same. It quotes no stored value. One
function builds that list from a task's own facts, and those facts are readable when it is
empty, so `inspect` exits 10 exactly when `explain` would name something of the task's own
rows. `inspect` prints the same list under the same name. `explain` answers `unreadable`
for two things `inspect` does not read: a wait of
another task on the event the task awaits whose timeout is outside its bounds, named in
the same list, and a checkpoint row the decoders refuse, which prints as `checkpoints:
unreadable` and no list. `stuck`, `stats` and `sizes` print
ids, task names, states of the engine's own, instants and counts, and no value a user
wrote. A drive verb prints the idempotency key, the parameters and the payload its caller
passed as their length and sha256, and their text with `--reveal`. A port's refusal of an
`enqueue` prints only with `--reveal`, unless it is of the queue or of the task name, because
any other may quote the key. The payload an event already
holds prints as its length and sha256 and never as text. `tick` prints neither URL as it
was given and never the token. `purge` prints a unit's task id, its task name, its state,
the instant it ended and the rows that went, and of the idempotency key the task was
spawned under only the sha256, with `--reveal` or without. `selftest` prints the names and
the id it made, counts, flags, the names of the purge barrier's conditions, a state as every
command prints a stored one, and the counts of a queue it refuses. With `--reveal` it prints
the words of an error too, which can quote a stored row.

**Output.** Human text by default, one `name: value` line for each field. With `--json`
one JSON document on stdout, with every object's keys in code point order (each key is an
ASCII name, so a plain sort gives it), which is the same on every dialect apart from the
object under `dialect`: the URL scheme and the store's schema window.

In human text no value writes a line of the report. One function writes every line
(`humanText`), and what a line holds of a name or a value goes through one escape there
(`oneLine`): each control character, each format character, and each line or paragraph
separator prints as `\u` and four hex digits, once for each UTF-16 unit it takes. A format
character prints as nothing and can show the text around it in another order, so a queue name
that holds a bidi override cannot read as another field. That holds whoever typed or stored the value: a queue name, a task
id, a refusal that quotes its argument, a text printed with `--reveal`. So a queue named
with a line feed and `finished: true` after it prints as one `queue:` line, and the only
line breaks in the text are the ones between fields. A backslash prints as itself, so an
escape and the same six characters typed read alike in text, and `--json` is the form that
tells them apart. No message carries a line break of its own: the usage line of a command
line the parser refuses is a field beside the message, `error.usage`, in text and in
`--json`. A case types a value of that kind into every argument of every line of the
redaction sweep, for every command, and requires one line a field and the queue printed
back whole by every command that takes one.

In human text one rule decides the stream, for the lines an answer brings of its own as
for its rendered view. An answer prints on stdout when the command exits
0. An answer that does not exit 0 is one of two things, and says which: the snapshot the
command exists to print, or a refusal. The CLI's type for an answer has no form that
leaves the word out, so the typecheck refuses a handler that builds one without it. A
snapshot also prints on
stdout, whatever the command exits with, so the exit code alone tells a script how it ended.
The snapshot of `inspect`, the answer of `explain` and the reports of `stuck` and `stats`
are snapshots. Each prints there when it exits 10, and the report of `stuck` when it exits
9. The report of a `purge` that its store failed partway through is one too: the units
that went print there, and the exit is the failure's. So is the report of `selftest`, which
prints there with the calls it reached when it exits 11 or as a failure does. Every other answer that does not exit
0 is a refusal and prints on stderr. The type does not know which word is true, so cases
that run each of those six commands in text hold its snapshot to stdout and a refusal of
it to stderr. That holds when the refusal names a fact about the
store. On a database recorded at a schema version outside the window, every read exits 5 and
prints the recorded version on stderr. `migrate` without `--yes`, when a version is left
to apply, exits 2 and prints the version it starts from and the versions it would apply on stderr, and a `migrate` that fails
partway prints the versions it applied there. A usage error, a refused call, a store that is
unavailable, a task that is not there, and the answer of `result` or `checkpoints` for a row
the decoders refuse print there too. A refusal of `stuck`, as of a grace it cannot read,
prints there like any other. So does every refusal of a drive verb and of `tick`: a write
that was not confirmed, a revival the guard refused, with its cause, and a token the
deployment refused.

**Exit codes.** A command declares which of these it gives, and `src/exit.ts` holds the
same table, which a test holds equal to this one.

| Code | Name | Meaning |
| --- | --- | --- |
| 0 | done | the command did what it says |
| 1 | internal | an error the CLI does not expect, a defect; its message prints only with --reveal, and never from the bin's last catch |
| 2 | usage | usage, confirmation-required, target-mismatch, origin-mismatch, fake-clock or queue-not-empty; nothing was changed, and no request went to a deployment |
| 3 | refused | the engine refused the call, and says why |
| 4 | unauthorized | the store refused the credential it was given, or what that credential may do, or the deployment tick called refused the token it was sent; a repeat fails the same way until the credential changes |
| 5 | schema | the database's schema version is outside the store's readable window, the database is not initialized, or purge or selftest was asked of a database that is not at the build's version |
| 6 | unavailable | the store is unavailable, or the deployment tick called could not be reached, did not answer in time, or answered that it cannot now (408, 425, 429, or a 5xx that is not a 500 of a hosted route itself); safe to repeat, with retries capped, because a repeat is not sure to succeed |
| 7 | permanent | the store answered with a permanent error, or the deployment answered tick with what the command takes for no outage: a status no tick route gives, a 500 of a hosted route itself, or a 200 that is no JSON object or is too long to read |
| 8 | not-found | no such task in the queue |
| 9 | found | stuck --fail-if-any listed at least one row |
| 10 | unreadable | a stored row the store's decoders refuse, a stored integer outside its bounds, or a stored state or wait status that is not the engine's own; what refused a row prints only with --reveal, because it can quote the row |
| 11 | failed | selftest made a call whose answer is not the one the engine gives; its report names the call |

Exit 6 is safe to repeat for every command. For a read that holds because a read changes
nothing. For `migrate` it holds because each version's write is fenced by the version before
it, and after a failed version write the admin reads the version again and carries on when
the write landed, so a lost answer to a version write the store committed ends in 0 and a
rerun resumes from the version reached. For a drive verb it holds because running the
command again reaches the state one successful run leaves and prints the state it finds as
of that read: `enqueue` finds its task under the key, a repeated `emit` is told the event
exists, a repeated `cancel` reports the task cancelled, a repeated `retry` reports the live
run it finds, and a sweep takes what is still owed. For `purge` it holds because a unit goes
whole in one batch or not at all, so a repeat purges what is left. For `selftest` the
repeat names another queue: every row it writes is in the queue it was given, so a run that
stopped partway changes nothing a run on another queue reads. For `tick` it holds
because a tick is one bounded pass, and a second does what the next cron tick would. Safe to
repeat is not sure to succeed, so a caller caps its retries of exit 6.

Exit 4 says a credential was refused, and a repeat fails the same way until the credential
changes. Every command that opens a store gives it when the store refuses the credential
it was given, or what that credential may do (`StoreAccessRefusedError`, section 3.2),
under the kind `store-access-refused`. `tick` gives it for a token its deployment refuses,
under the kind `unauthorized`. The store's own message prints only with `--reveal`, as for
every failure of a store. On PostgreSQL the refusals are those the server answers with
SQLSTATE class 28 or with 42501: a wrong password, a role that may not log in, and a
statement the role has no privilege for. On MySQL they are the 23 numbers of section 3.2,
among them a wrong password, a locked account and a statement the account has no privilege
for. On libSQL the refusal is a token the server answers 401 or 403.

Two refusals of PostgreSQL do not exit 4, because the server answers neither with those
codes (section 3.2). A store URL with no password, against a server that asks for one,
exits 6: the driver declines to log in, and its error carries no code. The driver's
message, which says the client password must be a string, prints with `--reveal`. A role
with no USAGE on the store's schema exits 5, under the kind `schema`: the server answers
its statements 42P01, undefined table. The version read does not stop a `migrate` under
such a role, since it reads a database that was never initialized. Section 3.2 says what
the migrate does next. Both fail the same way on every repeat, until the URL or the grant
changes.

A refused libSQL token exits 4 over a `libsql:` or `https:` URL and exits 6 over a `ws:` or
`wss:` URL. The client sends the first two over HTTP and keeps the status of the answer as
a number, which the executor reads. Over a WebSocket the client reports a refused upgrade
under one code whatever the status, with the status only inside its message, and an
executor decides from a code and never from message text. One more refusal exits 6 on
every libSQL URL: a token that is not a token at all, a plain word, is answered 400, which
a server answers for any request it cannot read, so the status does not say a credential
was refused. Both fail again on every repeat, which is why the retries of exit 6 stay
capped. What a hosted libSQL server answers a write sent under a token that may only read
is not known, so that refusal exits as whatever its code is typed today.

A refused credential is an answer the store gave before it ran a statement, so it leaves
no statement half done. `migrate` reads the version again after a refused write, as after
any failed one, prints the versions it applied and the version now recorded, and exits 4.
A read that follows a write the
store answered does not fail its command: the write stands, and the answer says the read
did not happen, with `store-access-refused` under `storedTaskNotRead` of `enqueue` or
`taskNotRead` of `cancel`. A purge that a
refusal stops partway prints the units it reached, as for an outage, and exits 4, and
`selftest` stops at the step that met it and exits 4. The week's workflow
(`.github/workflows/operable-week.yml`) ends its job at the first command that does not
exit 0, so a job whose credential is refused fails and does not run its purge again, and
the week receipt's checker reads a purge that a refusal stopped before any unit as a run
that took nothing, as it reads one an outage stopped.

The CLI's fault surface (`packages/cli/test/fault-surface.test.ts`) injects at the
executor, as the CLI sees it: crash-before (the executor rejects with
StoreUnavailableError before the batch is sent), crash-after (it rejects after the batch
commits) and duplicate (it delivers the batch twice). It is a CLI-level injection, not
SimWorld's SimCrash. A refusal of a credential is an answer of the store and no crash, so
the command table declares no fault kind for it. Two generated cases hold it over every
store command. One runs each command against a store that refuses its credential, on each
dialect, and holds exit 4. The other injects the refusal on libSQL at every batch each
command sends, one sending at a time, from the same starting states: the command exits 4,
but at a read that follows a write the store answered, where the table declares exit 0 for
an outage, it exits 0 and says the read did not happen.
It meets every batch every store command sends, one sending at a
time, on each dialect, from each starting state the command runs from: `migrate` from a
database that was never initialized, from version 5 and from one version below the
build's, and each read from the current version. `inspect` runs by an idempotency key,
which sends the read by key and then every batch a read by a task id sends. `explain` runs
by the key of a run asleep on a timer, which reads the checkpoints, and of a parent parked
on its child, which reads the waiters of the child's completion and where a fault meets the
reads of both tasks, so between them each batch it declares is sent. `stuck` runs with
`--older-than`, which sends each batch it declares, and `stats` and `sizes` send theirs. Each
drive verb runs from the current version, over seeded tasks: `enqueue` under a key no task
has and under a key a task holds, which makes it read the task it found, `emit` of an event
a run awaits, `cancel` of a pending task, `retry` of a failed task
and of a live one, which makes it read the guard again, and `sweep` of a queue with a deadline
passed, a launch lost and a lease lapsed. `purge` runs as a dry run and with `--execute`,
over units that are years old by the database's own clock and one the barrier keeps, so a
fault meets the listing, the purge of a unit, and the read of the barrier that follows a
purge the port answered kept. `selftest` runs on a queue no seed writes to, beside a queue
that holds the seeded tasks. A drive verb mints ids, and its repeat is another
process, so the repeat's ids go on from where the first run's stopped and the two states
are compared with the ids each run minted read as one placeholder. The command
table declares exit 6 for
the first two and the exit of a clean run for duplicate, except at the batches whose lost
answer `migrate` recovers, where it declares 0 for crash-after by label:
`migrate:bootstrap` and each version's write, because the admin reads the version again.
It also declares 0 for both crashes at the read `enqueue` makes of the task its key found
(`task-facts` and `fake-clock`), because that read follows a spawn the store has answered.
Every batch label and every per-label exit the table declares must be sent from some
starting state, so a label that is stale or never met fails. After each case, running the
same command again reaches the state one successful run leaves, and a read prints what
that run printed. For `selftest` the repeat is as its paragraph above says: refused on the
same queue once a row was written, and passing on another. A read also leaves every table as it found it, and `migrate` leaves a
recorded version between the one it started from and the build's; across several
versions that can be neither the state it started from nor the one it would finish at.

### 3.12 Retention: the purge of terminal task units

Tasks, runs, checkpoints, and events grow without bound unless a purge deletes
them: no other statement of a store deletes one. This section is the protocol
that bounds them by deleting whole terminal task units. `specs/Retention.tla`
models it, TLC checks it, and the model was written and checked before the SQL.
Each store sends the purge as one fenced batch, `purge-unit`, which the model's
ledger maps onto its two purge actions, `PurgeChild` and `PurgeHolder`. The
purge is reached through a port of its own, `Retention`. No engine actor calls
it, and no hosted route and no driver reaches it. Its callers outside the
tests are the CLI's `purge` verb (section 3.11), which an operator runs, and
its `selftest`, which sends each of the port's calls once to a queue of its own
and deletes nothing. The
maintainer approved the two contract changes this section states below on
2026-10-03.

- **The unit.** One terminal task and what only it owns: its task row, its
  runs, its checkpoints, the waits naming its runs, and its completion event
  `$task-done:<taskId>`. A unit is deleted whole in one fenced batch, never in
  parts. A half-deleted failed task would let `retryTask` revive it with no
  memos, and every step would then run again with no error. The model's
  `RetentionProbeChunkedPurge` deletes the task row in a second batch and shows
  exactly that revival. No engine path leaves a wait on a run that has ended:
  every batch that ends a run, or parks one otherwise than on an await,
  deletes that run's waits, and the
  invariant library flags one that is left (`wait/dead-run`). So the unit of a
  task the engine ended holds no wait, and the purge's delete of a unit's waits
  is a defence over rows no engine path writes. The simulated week holds that
  no purged unit held one (below), and a case of the CLI holds that the count
  prints for a unit that does.
- **Scope and policy.** Only completed, failed, and cancelled tasks are purged,
  and only as whole units. A live task is never touched. The policy is a value
  per invocation, `RetentionPolicy { completedSeconds, cancelledSeconds,
  failedSeconds? }`, each an integer of at least 3,600 checked in core. A
  state the policy does not name is kept forever. There is no default policy
  and none is stored in the database. Failed tasks are kept unless the policy
  names them, because `retryTask` can revive them.
- **Age.** A unit's age is read from `tasks.fence_at_ms`, the stamp its
  terminal batch writes from the ending run's instant, compared in SQL against
  database now minus the window, so a client passes only a duration (§3.4 rule
  3). A NULL stamp is never selected. Every batch that ends a task writes the
  stamp, and once a task has ended only `retry-task` moves it, when it revives
  a failed task, so the revived task's age starts again. On each dialect the
  retention surface (`conformance/src/retention.ts`) holds the first for each
  path it lists through every shape a terminal batch compiles to, and the
  second for every write label. The stamp is the
  last write of the task row, not only of its ending: the stamp of a task that
  has slept for days is days old. So the age alone never selects a task, and
  the barrier reads the state beside it (`RetentionProbeLiveTask`).
- **The barrier.** A unit is purged only when all five conditions hold, read
  inside the purge batch's compare-and-set, at the instant of deletion. A list
  of candidates read earlier is only a list of candidates.
  - B1. The task is in a state the policy names, its stamp is an in-range
    integer, and the stamp is at least the window old.
  - B2. No run of the task is live. Tasks mirror their runs, so B1 implies this,
    and it is a defence.
  - B3. No run of another unit in the child's queue, in any state, holds the
    child's outcome: a `wake_event` equal to the completion event's name with a
    non-null `event_payload`. A woken run keeps both columns until `complete`,
    `suspend` or `reschedule` clears them, or a later await parks the run on
    another event, and a failed or cancelled run never clears them.
    A run that names the event with no payload does not block. A parked run
    holds `wake_event` with no payload, and keeps it when the claim of its
    timed await that came due consumes the wait and when its task is cancelled
    while it is parked. No reader needs the child through such a run: the
    claim reads a wake with no payload as a timeout, and a retry or a revival
    carries the wake to the successor run, whose replay of the await answers
    timed out from it without reading the child. A live parked run is held by
    B4 through its wait row instead. A run of the unit itself never blocks it,
    because the batch deletes that run with the unit. B3 is the delete-time
    form of the invariant library's `payload/event-missing` condition, which
    flags a run whose `event_payload` is not null and whose event is missing,
    so the library checks B3 after every purge. The model holds it with
    `CarrierKeepsEvent`.
  - B4. No wait row names the completion event. A wait on an ended task exists
    only when an older build ended it under the wait, which the deploy rule of
    §3.2 forbids. The condition keeps the task that a revival would need to
    wake that waiter, and the model holds it with the deploy rule lifted.
  - B5. The spawning parent, whose id one core function parses from the
    child's reserved key (the inverse of `childSpawnKey`), is absent,
    completed, or cancelled. It is looked up by `task_id` alone and never only
    in the child's queue: `ctx.spawn` takes a queue option, the key does not
    encode the parent's queue, and a live parent in another queue whose child
    was purged would find its replay key free and spawn a second child with no
    error (`RetentionProbeParentInAnotherQueue`, `RetentionProbeSecondChild`).
    A key that starts with `$spawn:` and does not parse keeps its unit. A
    failed parent keeps its children until it is purged itself, whether or not
    its failure began a saga, and so does a parent that is rolling back. Only a
    parent `retryTask` can revive strictly needs the rule: a parent rolling back
    never reads its child again, and `retryTask` refuses a task whose saga
    began. The first release keeps the simpler rule, which stays right if a
    saga ever becomes revivable. No property of the model holds B5's block of
    a parent that is rolling back or failed with a saga, nor its admission of a
    completed or cancelled parent: a model run that admits a rolling-back and a
    saga-failed parent stays green on every configuration,
    and a rule that waited for a completed or cancelled parent's own purge
    would only delay the child's under any policy the type can express. The
    barrier grid's completed, cancelled, saga-failed, and rolling-back parent
    cells hold those parts (BUILD.md exit test line 42). The lookup
    assumes that one database holds every task, so a parent it cannot find by
    `task_id` reads as absent. That holds while `ctx.spawn` writes to the store
    the parent runs on. Once tasks are sharded across databases (§3.7), a spawn
    routed to another shard would leave a live parent that reads as absent, and
    B5 must then keep a unit whose parent it cannot find.
- **The batch.** `purge-unit` is one fenced batch of eight statements. Its
  compare-and-set, `purge`, stamps the task row when the whole barrier holds. A
  read, `unit`, then counts the rows the unit holds in each table. The
  statements after it are keyed on that stamp: a delete of the checkpoints
  (`tasks-to-checkpoints`), an update that stamps the unit's runs, a delete of
  the waits that follows the runs' stamp (`runs-to-waits`), a delete of the runs
  (`tasks-to-runs`), a delete of the completion event (`tasks-to-events`), and
  the delete of the task row. The batch is atomic, so no reader sees it half
  done, and the order follows the delete key paths: a wait is reached through
  the run it names and a generated delete follows a stamp, so the runs are
  stamped first, then their waits go, then the runs; the checkpoints and the
  completion event are keyed by the task's id, through the two relations
  `FENCE_RELATIONS` gained for them; and every delete but the waits', which
  follows the runs' stamp, is keyed on the task row's stamp, so the row goes
  last. B3
  reads the runs of a queue by `wake_event` in any state. MySQL's `runs_woken
  (queue, wake_event, state)` covers every state, but libSQL's and PostgreSQL's
  `runs_woken` is partial to pending runs, so schema version 12 adds
  `runs_wake_holders`, an index of the runs that hold a payload, on those two
  (below), without which the plan check refuses the read. The batch takes the
  completion event's lock through its lock coordinate,
  as a terminal batch does, which makes it atomic and mutually exclusive with
  every await, emit, and terminal batch of that event. It deletes the unit's
  completion event and never a caller's event, and PostgreSQL's `event_locks` is
  untouched because a completion event leaves no row there. A task ended by a
  build older than child tasks has no completion event, and that delete matches
  nothing (`RetentionProbeLegacyNoEvent`). No purge statement uses SKIP LOCKED:
  InnoDB's SKIP LOCKED has skipped a row the batch had stamped itself. The
  statement grammar refuses the modifier when a batch is built, so no purge
  statement that holds it can be sent. Once the batch has committed, core
  compares what each delete removed with the count the `unit` read took, and
  throws when one differs: the batch cannot be undone by then, and a purge that
  deleted anything but the unit it read must not be taken for a purge. A
  generated delete binds its queue on the side of the stamped task alone. A run
  of the unit that stood in another queue would therefore go with the unit, and
  the count would differ. The compare-and-set keeps such a unit before that, and
  the count is the second detector.
  The `record-task-done` batch stays fenced on the stamp of the row it read, or
  a purge between its read and its write would leave a completion event with no
  task (`RetentionProbeUnfencedMaterialize`).
- **Only a purge deletes.** A statement tree that deletes from `tasks`, `runs`,
  `checkpoints` or `events` is refused when its batch is built, unless the stamp
  that gates it is the compare-and-set of a purge. So no other batch can delete
  a row of a unit, today or after a later change. A generated delete may bind a
  queue only under that same stamp, and every other generated delete that binds
  one is refused as before. The rule says which statement may gate a delete.
  What that statement requires is its builder's, so the builder is not handed
  out. Of retention, core's entry exports the factory of the port
  (`createRetention`), the dialect it is made from (`RetentionDialect`), the
  type it hands out (`HeldRetention`), and the walk over that port with the
  size of its page: what a store's factory and a caller of
  the port need. The statements of a purge, the function that adds them to a
  batch, the maker of a policy's windows and the mark stay inside core, because
  they take the barrier's inputs, and whoever can hand them inputs has no
  barrier in front of them. Inside core two of those inputs are nobody's to
  choose either. The builder of the compare-and-set reads the unit's parent
  from the unit's key itself, and builds nothing for a key in the engine's
  namespace that names no parent. A policy's windows are a nominal type that
  `retentionWindowsMs` alone makes, after it has held each window to the floor,
  so a window under the floor takes a cast to write. The stamp proof is the
  dialect's fragment, and the clock the windows are measured from is the clock
  of the batch the dialect opens. A store's own port is therefore the one way
  in for a caller that holds a port. A caller that writes a dialect of its own
  and hands it to `createRetention` chooses both, and deletes a task whose
  window has not passed. That caller holds a raw executor to run its batch on,
  and deletes any row with a statement of its own, so it is outside what the
  barrier holds. A case in core holds that, of everything retention's
  four modules export, the entry exports the factory, the walk and the size of
  the walk's page, and nothing else, a function or an object under another
  name included. A case on libSQL
  holds the state that showed the gap: a child that completed a moment ago
  under a parent that is still running, which nothing the entry exports can
  delete.
- **The port.** `Retention` has three methods and is apart from `SchedulerStore`.
  Core holds the one implementation (`createRetention`), and each store package
  exports a factory that reaches it with that store's batches and fragments.
  `purgeCandidates(queue, policy, { limit, after? })` reads one page of the
  ended tasks of a queue that are at least their state's window old, oldest
  first, in the read batch `purge-candidates`: one leg to an ended state through
  `tasks_terminal`, each under a LIMIT, of at most 1,000 candidates a page. The
  leg of a state the policy keeps is sent with a limit of no rows. The page
  carries `next`, a cursor of its last task's ending instant and id, so a
  caller that walks the pages gets past a page of units the barrier keeps. A
  candidate decides nothing. `purgeUnit(queue, { taskId, idempotencyKey? },
  policy)` sends the batch for one unit. It answers the task's id with the rows
  that went from each table, or null, having written nothing, when the barrier
  keeps the unit. The caller passes the key the task was spawned under, which a
  candidate carries, and the compare-and-set holds the row to it: the builder of
  the compare-and-set parses B5's parent from that key, so a key that is not
  the row's would name another parent, and the unit is kept.
  `purgeAdmission(queue, { taskId, idempotencyKey? }, policy)` reads what the
  barrier says of one unit, in the read batch `purge-admission`: each condition
  of the compare-and-set as a flag of its own, or null when no task of that id
  is in the queue. It writes nothing and decides nothing, and a purge reads every
  condition again at the instant of deletion. The read holds no copy of the
  barrier. Core names the nine conditions once (`PURGE_BARRIER_CONDITIONS`), the
  record of the functions that build them is keyed by that list, the
  compare-and-set joins those functions and the read selects each as a `CASE`
  flag, so a condition the barrier gains is a flag the read selects. A read may
  not compare a state with a bound value (section 3.4), so the two conditions
  that name the live states write them into the statement's text, in both
  statements. A key in the engine's namespace that names no parent answers that
  its parent may run again, as `purgeUnit` keeps such a unit before it builds a
  batch. On every dialect the barrier grid holds the read: in each of its 780
  cells, and in each case of a state no engine path leaves, what the read says
  of every condition is what the oracle says of it, and the oracle states each
  condition a second time, from the model. The port takes one
  reading of every argument before anything else. An object is read member by
  member, each of its own members once, into a frozen copy, and an object a
  member holds is read the same way. The reading stops there, two objects
  deep, which is as deep as the port's arguments go: the options and the
  cursor they hold. What a member of the second object holds is passed on as
  it is, and so is an array at any depth. The port reads no member that deep
  and no member of an array, so the check of strings and the method both read
  the copy, and what the check read is what a batch binds, for the unit, the
  cursor, the options and the policy, and for a member any of them gains. A
  method that came to read a third object or an array would read the caller's
  own, and the depth is kept by hand.
  A member an argument only inherits is not read, and is as one left out. Every
  method then checks its strings as every store method does, and that check
  refuses the options of a listing that were left out by the refusal it gives
  options that are no object. Each refusal is
  thrown before anything is sent, and is one of three kinds. A string no store
  keeps, and a unit, a cursor or the options of a listing that must be an
  object and is not, the options left out included, is an
  `InvalidDurableStringError`. A policy that is no object, or whose
  window is under 3,600 seconds, is no whole number, or is missing, and a
  cursor whose instant is no epoch-ms in range, is a `PortRefusalError`. A
  limit that is no whole number from 1 to 1,000 is a `RangeError`, as it is for
  an operator's read. The kind is the member's, whatever stands in the member's
  place. An object where a window, an instant or the limit is read is refused
  by that member's kind, and the refusal names it as an object and converts it
  to no text: a conversion runs the caller's code, and it throws for an object
  that has no way to a primitive value, as the copy of an object member is.
- **The walk.** `purgeWalk(retention, queue, policy, { limit, execute? })` is
  the one way a caller goes through a queue's candidates, in core beside the
  port. The verb, the simulated week and the fault matrix run it, where each had
  written the walk for itself with a page and a stopping rule of its own. The
  verb's test had a fourth, and now holds the verb to the model (section 3.11).
  Core's entry exports it, where it exports no builder of a purge,
  because it takes the port and calls nothing but the port's three methods: a
  caller it is handed to has no way round the barrier. One walk is one pass from
  the oldest candidate. It lists the candidates `PURGE_WALK_PAGE` (100) to a
  page and looks at each once: with `execute` it sends the unit's purge and
  reads what the barrier says of a unit the purge kept, and without it only
  reads. A pass is applied until it lets nothing more go. A kept unit is tried
  again when a unit that left the queue since could be what kept it. A unit
  leaves in three ways, and one place in the walk counts all three: the walk
  took it, it was gone when the walk looked, or its purge was sent and not
  answered. One condition that is false of the kept unit must be one a purge
  can make hold, which B3, B4 and B5 are, whatever else keeps the unit: the try
  reads what keeps it afresh, so a walk that reached its end reports no reason
  it made untrue itself. Where its parent is the one such condition, the task
  its key names must be one that left, and where a held outcome or a wait is,
  any unit that left will do, because the read does not name whose run holds
  it. That is repeated until a round finds none, and a round is owed only after
  a unit left, so the rounds end. Their worst case is the square of the
  candidates, as section 3.11 states with its measurements. A walk without
  `execute` deletes nothing and tries nothing again. One number bounds a walk: `limit`, the most units it
  takes. Nothing bounds the candidates it looks at but the queue, and `examined`
  says how many looks it took. `more` is false only when the walk reached its
  end: every candidate was looked at, and no kept unit was owed another try. A
  walk that its limit stopped says `more`, and the same walk run again takes
  what it left. A call of the port that fails ends the walk, which throws
  nothing: it answers what it had reached, the call that failed, and under
  `outcomeNotKnown` the unit whose purge was sent and not answered. A unit under
  a second try stays listed as kept, as it last read, when the read of the
  barrier in that try is lost. `core/test/retention-walk.test.ts` holds each of
  these over a port held in memory. The fault matrix runs the walk as a dry run
  and then as a purge, and arms each fault in the walk it is about: at the read
  of the barrier in the dry run, and at the listing or at a purge in the walk
  that purges, so a cell whose fault is at the listing runs no dry run first. A
  cell fails when a purge that was sent and not answered does not name its unit
  under `outcomeNotKnown`, when a walk that failed at another call names one,
  when a dry run of a live process examines no candidate, and when the walk
  throws. A crash is the death of the workload's process, and the simulation
  rejects every later call of a crashed actor, so after a crash a new actor runs
  both walks again, as an operator's second command is a new process. The cell
  fails unless both are answered, the dry run examines every candidate the
  first process left, the purge settles each of them and leaves no task in a
  state the policy names that it did not report as kept, and a crash inside the
  retention phase left a candidate to examine.
  `conformance/test/fault-matrix-purge-findings.test.ts` holds each thing the
  cell's judge names, over reports written by hand, and BUILD.md's PR5.5b entry
  has what the second purges examined when the crashed actor sent them, which
  was nothing, and what they examine now.
- **The cap.** A unit with more than `MAX_PURGE_UNIT_CHECKPOINTS` checkpoints,
  200,000, is kept: a purge deletes a unit whole in one batch, and a batch holds
  the database's writer for as long as it runs. The cap is the largest unit
  libSQL was measured to purge without holding its writer past one second.
  Beside 200,000 checkpoints of a task that is kept, five units of each size
  were purged through the port. The median, with the lowest and the highest, in
  milliseconds: 20,000 checkpoints 28.2 (21.8 to 35.9); 50,000, 78.6 (65.3 to
  95.8); 100,000, 134.2 (133.1 to 148.4); 200,000, 268.5 (263.0 to 283.6);
  400,000, 636.2 (531.8 to 1,016.3); 800,000, 1,174.9 (1,051.0 to 1,626.3). The
  numbers are from a loaded shared machine, with a load average of 52 to 66
  while they were taken. On every dialect the grid's size cells purge a unit one
  under the cap and one at it, and keep one past it.
- **MySQL's lock order.** On MySQL the purge's compare-and-set reaches a task
  that has an idempotency key through the unique index of that key, and not
  through the primary key its WHERE also names. A spawn under a key that exists
  locks the key's entry in that index and then the row. A purge that found its
  task by the primary key locked the row first, and its last statement, which
  deletes the row, then asked for the key's entry. A spawn that reused the key
  of a unit being purged held the one and waited for the other, and the server
  rolled one of them back: 40 deadlock victims in 20 rounds of the contest.
  Read through the key's index, the purge takes the two in the order the spawn
  does, and three runs of 20 rounds counted no victim. The last statement is a
  delete of one row by its primary key and its stamp, which the MySQL compiler
  admits for `tasks` alone: every other delete of the batch has found its rows
  through that row, so no table is left to key it from.
- **After a purge,** `getTaskResult` and `retryTask` answer as for a task that
  never existed, an await of the task is refused with
  `ChildAwaitRefusedError('no-such-task')`, and a spawn under the unit's key
  creates a fresh task. The case `a unit that is gone` holds each on every
  dialect. The CLI's `inspect`, by id and by key, and its `explain` exit 8 for
  the task, as for one that never existed, which a CLI case holds on libSQL. Its
  `retry` exits 8 as well, and says the task was never there or was retained
  out. No row says which, because a purge leaves nothing of a unit behind.
- **What keeps a unit forever,** by design: a failed spawning parent the policy
  keeps; a run that failed or was cancelled while holding the child's outcome,
  while the run's own unit is kept, because its task is in a state the policy
  keeps or for another reason in this list; and a wait that an older build left
  stranded. The model's liveness property, `AgedUnblockedIsPurged`, says the
  barrier keeps a unit forever for no other reason the model can express.
  Outside the model, four more things keep a unit: a NULL stamp, which is never
  selected; a key that starts with `$spawn:` and does not parse; a unit with
  more checkpoints than `MAX_PURGE_UNIT_CHECKPOINTS`;
  and a cycle of runs that hold each other's outcomes, which keeps every unit
  in it even under a policy that names every state. Such a cycle needs a
  `retryTask` revival. A run holds the outcome of a task that ended while the
  run's own task was live, so without a revival each task in a cycle ended
  after the task whose outcome it holds, which no cycle allows. With one it is
  reachable: B parks on A, A fails and wakes B with
  its outcome, `retryTask` revives A, A parks on B, B is cancelled before its
  claim, which wakes A with B's outcome, and A is cancelled before its claim.
  Each cancelled run then holds the other task's outcome. BUILD.md records the
  remedy as an option with its trigger. Three more conditions of the
  compare-and-set keep a unit in a state no engine path leaves, and are
  defences: a stamp that is no integer in range, a run of the unit that is live
  though its task has ended, and a run of the unit that stands in another queue.
  The cases of `what keeps a unit that no engine path leaves` hold each on rows
  written by hand.

**The bound, and the simulated week.** Retention bounds the rows a queue holds
by the rows of the units the policy still keeps. `conformance/src/retention-soak.ts`
holds that on every dialect, and is the executable twin of the model's
`AgedUnblockedIsPurged`. It runs a week of 168 hourly arrivals through the store's own
ports under fake time, with a purge pass every simulated hour under windows of 12 hours
for a completed and a cancelled task and 48 for a failed one, and it runs the same week a
second time with no purge, the control. The arrivals are a seeded mix of six kinds: a task
of the shape of one period of a recurring workflow, a parent with an awaited child, a
parent that fails in the pass its child's completion woke, whose child a failed parent and
a held outcome both keep, a parent that sleeps past its child's window, whose child a live
parent keeps, a failed task an operator revives, and a task an operator cancels. They make
253 tasks.

- Each pass takes exactly the units the model lets go, and leaves every table as the
  model leaves it. The model's answer for a pass is the oracle applied until it lets
  nothing more go, because the purge of a parent lets its child go. The week's pass is
  core's walk, which is the pass an operator's `purge` runs, so the one pass of lag the
  bound allows is a pass of the command.
- At each day boundary after hour 48, every counted table (`tasks`, `runs`,
  `checkpoints`, `waits` and `events`, read as `sizes` reads them) holds at most the
  control's rows of the units the model still held after the pass an hour before: one pass
  of lag. At the end of day 7 the purged week holds 43 tasks, 44 runs, 74 checkpoints and
  39 completion events, which is the bound exactly, where the control holds 253, 278, 443
  and 249.
- The bound is no empty claim. At the end of day 7 the control holds at least three times
  the bound, and at least three times what the purged week holds, in each of the four
  tables an ended unit holds rows in. The first ratio fails when the policy lets nothing
  go, and the second when the purge deletes nothing. Both are 5.8 for tasks, 6.3 for runs,
  5.9 for checkpoints and 6.3 for completion events. A ratio is asked only of a control
  above zero: a table the control holds no rows of fails the check by name.
- Waits are counted and held to the bound, and they do not grow with the week in either
  run, because the engine deletes a run's waits when the run ends. So for waits the week
  holds what is true of them: every wait read belongs to a live run, a parent parked on
  its child, and no purged unit held one.
- The outcomes sampled before each pass are the control's, the history checkers find
  nothing on any simulated day in either run, all 168 arrivals end in the state and at the
  instant their seed assigns, and once the longest window has passed the queue holds
  nothing.
- The purges take 253 task rows, 279 runs, 447 checkpoints and 253 completion events. The
  passes keep 62 units by their parent, 29 of them by their parent alone and 33 by a held
  outcome as well, and every unit by its age before its window ends.
- A unit of the first kind holds one task, one run, two checkpoints, no wait and one
  completion event, which is what BUILD.md's exit test line 44 builds its bound from.

Every number is the same on the three dialects, because the week runs under fake time and
names its tasks by the hour they arrived in. The pass, the bound, the vacuity check, the
endings and the waits are each shown failing, on libSQL, over a
week that does what the hold forbids (`conformance/test/retention-soak-reds.test.ts`): a
purge that deletes nothing, a policy that lets nothing go, a purge that reads a shorter
age than the policy names, a driver stopped for a simulated day, and a store that leaves a
wait behind when it ends a run. The week under a policy that lets nothing go keeps no unit
by its parent and none by a held outcome, so it is the control of those two counts as well.
Three holds have no failing week in that file: the sampled outcomes, the queue that ends
empty, and the rows of a digest unit.

A week runs inside one fixture, and on libSQL none of its batches lets the event loop turn:
measured, a pending timer fired once in a week that ran for 8 to 13 seconds. A test worker
whose loop does not turn for a minute fails its run with every test passing. So the week
asks its fixture for a turn at each simulated day. The member of the fixture contract it
asks through, `turn`, is one every fixture implements, as a turn of the event loop from a
zero-delay timer, so the shared suite calls nothing a dialect may leave out. A case on every
selected dialect holds that a timer armed to fire again and again fires at least nine
times in the week, as many times as the days the passes run for. It can fail on libSQL alone: a batch of PostgreSQL
or MySQL crosses a socket, so the loop turns at every one of them, with the fixture's turn
or without it.

The bound is over the units the policy lets go. It excludes what no purge takes: a live
task, whatever its age; a caller's event, which no purge deletes; a failed task under a
policy that names no failed window, which is kept for ever; and the children of a failed
parent, which are kept until the parent's own unit goes, and so for ever under such a
policy. A queue whose tasks fail and are never revived grows by those units under the
default of keeping failed tasks, and `--failed-after` is what bounds it.

**Schema version 12.** Two of retention's reads had no index to go by, and on MySQL its
deletes had none to find their keys by. The version adds indexes and nothing else.

- `tasks_terminal` on `tasks (queue, state, fence_at_ms)` hands the read of what a purge may
  take one state's ended tasks, oldest first. On libSQL and PostgreSQL it is partial: `WHERE
  state IN ('completed','failed','cancelled') AND fence_at_ms IS NOT NULL`. A task enters it
  when it ends and leaves it when it is revived or purged, so no write of a live task
  touches it. On MySQL, which has no partial index, it holds every task, and a task moves
  in it at every write of its row, because every such write stamps the row. The read orders
  its rows by the stamp and then by the task's id, so that a page ends at a place the next
  can start after. libSQL's index of a table that has no rowid and InnoDB's secondary index
  both end in the primary key, and hand the rows out in that order. PostgreSQL's index ends
  at the stamp, so PostgreSQL sorts each group of tasks that ended at one instant, an
  incremental sort that stops at the LIMIT: a page reads its limit and the rest of one
  instant's tasks. A batch ends one task, and a sweep at most its limit of them, so such a
  group is small. The PostgreSQL plan test refuses a sort of every ended task of a state,
  which no LIMIT would bound. BUILD.md records the fourth column as an option with its
  trigger.
- `runs_wake_holders` on `runs (queue, wake_event)`, on libSQL and PostgreSQL, is partial to
  the runs that hold an event's payload: `WHERE wake_event IS NOT NULL AND event_payload IS
  NOT NULL`. That is the set B3 asks about. A run enters the index when an event wakes it
  with a payload and leaves it when its worker completes it or suspends it again. A run
  that parks on an event holds no payload and never enters it. The second term also does
  what the second term of `tasks_live` does: no statement the engine sends tests a run's
  payload for NULL, so none is planned through this index, and the lookup of the runs an
  event just woke stays on `runs_woken`. MySQL's `runs_woken (queue, wake_event, state)`
  already holds every state, so MySQL adds nothing for B3.
- `tasks_stamp` on `tasks (fence_stamp)`, on MySQL alone, is for `tasks` what version 8's
  `runs_stamp` is for `runs`: a keyed delete finds its keys by their stamp, and a purge's
  deletes take their keys from the task row the purge stamped. A database is migrated to
  this version before any build purges on it, because those deletes name the index.

With the version applied, each store's own plan tests pass unchanged, so no statement the
engine sends is planned through a new index.

What the indexes cost was measured as version 11's cost was, through each store's own port,
beside 20,000 ended tasks, in eight rounds of 300 calls, four with the version's indexes
dropped and four with them, interleaved. Each call spawned a task, claimed it, started it
and completed it. On libSQL and PostgreSQL it then parked a second run on an event, emitted
the event, and claimed and completed the woken run, which is what moves a run into
`runs_wake_holders` and out of it. For each kind of call, the lowest and the highest of the
four rounds' medians, in milliseconds, without the indexes and with them:

- libSQL: spawn 1.83 to 1.99 and 1.81 to 2.02, claim 4.37 to 4.59 and 4.41 to 4.59, a task's ending
  3.09 to 3.34 and 3.15 to 3.34, an emit that wakes a run 2.67 to 2.90 and 2.69 to 2.87, the woken run's
  ending 3.09 to 3.36 and 3.18 to 3.37. `tasks_terminal` was built over the 20,000 ended tasks
  in 18 to 20 ms, and `runs_wake_holders`, which held no run, in 2 ms.
- PostgreSQL: spawn 2.40 to 3.05 and 2.39 to 3.13, claim 7.03 to 7.52 and 7.23 to 7.51, a task's ending
  4.72 to 5.27 and 4.91 to 5.18, an emit that wakes a run 4.53 to 4.99 and 4.60 to 5.32, the woken run's
  ending 4.91 to 5.24 and 4.90 to 5.11. The builds took 11 ms and 4 ms.
- MySQL: spawn 1.54 to 1.87 and 1.56 to 1.77, claim 4.23 to 4.72 and 4.20 to 4.59, a task's ending
  3.33 to 4.24 and 3.40 to 3.90. `tasks_terminal` was built in 35 to 43 ms and `tasks_stamp` in
  25 to 27 ms.

The numbers are from a loaded shared machine, with a load average of 35 to 41 while they
were taken. For every kind of call on every dialect the two ranges overlap, so the
difference is inside the spread between rounds of one kind.

On PostgreSQL the version builds an index on each of two tables, so its first statement
takes the locks of both builds, `LOCK TABLE runs, tasks IN SHARE MODE`, as section 3.4
requires of a version that works on more than one table. The locks block writes to both
tables, and no read, until both indexes are built.
`store-postgres/test/version-lock-order.test.ts` holds that a write that arrives while the
version waits for an older transaction waits holding no table, and that a read returns
meanwhile. The stores export no note for the version in `SCHEMA_VERSION_NOTES`.

A build that predates the version runs against the schema unchanged, and the release
alpha.1 runs its cycle on a libSQL database the CLI migrated to it
(`scripts/alpha1-compat.sh`).

**A released declaration and a gate that changed, each approved by the
maintainer on 2026-10-06.** Two things outside retention's own files changed
for it. `FENCE_RELATIONS`, which the release
alpha.1 published, gained `tasks-to-checkpoints` and `tasks-to-events`, the
relations the generated deletes of a purge follow. The change is recorded under
`changed` in `scripts/published-surface-v0.1.0-alpha.1.json`, beside
`FencedBatch`, whose generated statements take no set for a target that carries
no provenance. A consumer that names one of the five older relations is
unchanged. And the libSQL plan reader counts a range over `fence_at_ms` as a
due range (section 3.2). The three legs of `purge-candidates` need it: each
ranges over `tasks_terminal` under a LIMIT, and before, the reader refused each
as a walk of `tasks`. What the gate protects still holds: the plan test names
each of the three legs with the LIMIT that bounds it, as it names every
statement that holds a due range, and the plan tests of PostgreSQL and MySQL
pin the statements of `purge-unit` beside a history of ended units.

**Two contract changes, which the maintainer approved on 2026-10-03.** Both
follow from bounding rows by deleting task rows.

1. **An idempotency key dedupes for the window of its task's terminal state.**
   A purged task frees its key, and a producer that redelivers the key after
   that gets a fresh task (`RetentionProbeRedeliveredKey`). Within the window
   the key still dedupes, because no unit is purged before its window ends
   (`PurgeOnlyDeadAndOld`). The completed and cancelled windows must therefore
   exceed the producer's redelivery horizon. A spawn that reuses a key while
   its unit is being purged creates a fresh task and does not throw. Before
   anything deleted a task row, every store's spawn threw when its insert lost
   and its read of the key then found no task (`the task insert lost but no
   existing task explains it`), and no store could reach that throw. A purge
   makes it reachable: the insert loses to the task that holds the key, and the
   purge takes that task before the spawn reads it. So when the insert loses
   and no task explains it, the store sends the spawn's batch once more,
   because the key is then free. A second loss that no task explains is real,
   and is thrown. The second send takes the task id and the run id the first
   minted, which its lost insert left unused. So a loss that is no purge's
   doing, a minted id that something else already holds, loses again and is
   refused, as it was before anything deleted a task. One function of core
   sends both, for every store. The cases of `a spawn under a key whose task a purge takes`
   hold both on every dialect, and the contest spawns under the keys of units
   being purged with no spawn throwing.
2. **A child handle is valid until its unit is purged, and an await after that
   fails loudly.** The spawning parent's handle stays valid for as long as the
   parent can run, by B5. A handle given to any other task cannot be found
   from rows, so its lifetime is the window, and the window bounds every await
   of it, a replay's included. An await after the purge is refused with
   `ChildAwaitRefusedError('no-such-task')` and registers no wait
   (`AwaitOnPurgedIsRefused`, and `RetentionProbeLateHandle` shows the refusal
   is reachable). This relaxes §3.2's rule that event cleanup must not remove
   a completion event while its task can still be awaited. The reason for that
   rule still holds: no await registers a wait that nothing will ever wake,
   because an await of a purged task is refused rather than registered.

**The model.** `specs/Retention.tla` holds one child, its spawning parent (in
the child's queue, in another queue, or absent, one per configuration), and a
third party that holds the child's handle, beside the engine actions the purge
can race: spawn and its replay, every terminal batch with its completion event
and wake, the three awaits, the woken claim and the timed wait, sagas,
`retryTask`, an older build's ending, and database time. TLC checks these
properties under weak fairness on every configuration. Each names its
executable twin: the ones the invariant library and the child-task row checks
have, the three conditions of
`retentionViolations`, which `engineHistoryViolations` runs behind every
surface that judges a history, the cases of the purge in the `retention`
surface (`conformance/src/retention-purge.ts`, and `conformance/src/retention.ts`
for the case of a child and its parent), which the table names by their
titles, and the simulated week (`conformance/src/retention-soak.ts`).

| Property | What it says | Executable twin |
|---|---|---|
| `WholeUnit` | a unit is whole or gone | for rows that outlive their task: `run-owner-missing`, `checkpoint-owner-run-missing`, `wait-run-missing`, and `completion-event-without-task`, each read after every round of the contest `the purge beside the rest of the engine`, beside its own list of rows whose task is gone; for a task row with no run: `task-without-a-run` |
| `PurgeOnlyDeadAndOld` | only a task in a policy state, a window old, is purged | the state and age legs of `the barrier grid`, at the window and one millisecond either side of it |
| `ReplayableParentKeepsChild` | a parent that can still run finds its child | `spawn-memo-without-its-task`: a live task, or a failed one whose saga never began, holds no spawn memo whose child is gone; and the cases of `what a kept unit's parent and holder find` |
| `NoStrandedWaiter` | a wait on a completion event has its task | `completion-wait-without-its-task-or-event`: a wait on a completion event has that task in its queue, or the event |
| `CarrierKeepsEvent` | a run that carries an outcome has its event | `payload/event-missing` |
| `RevivalSeesWholeUnit` | `retryTask` revives only a whole unit | the crash and duplicate cells of `purge-unit` in the fault matrix, and the case `takes a child and its parent, each whole, and the same purge sent again takes nothing` |
| `AwaitOnPurgedIsRefused` | an await of a purged task is refused | the race `a purge beside an await of the same child`, and the case `a unit that is gone` |
| `AgedUnblockedIsPurged` | only what keeps a unit forever by design keeps it | the simulated week: the case `once the longest window has passed, the queue holds nothing`, with the floors of what the passes kept and took |
| `TypeOK` | the variables keep their types | none needed |

`WholeUnit` has two halves. The invariant library and the child-task row checks
hold one: no run, checkpoint, wait, or completion event outlives its task. `retentionViolations`
(`conformance/src/retention-rows.ts`) holds the other, that every task row has
a run. The library flags a task with no run only while the task is live, and
its accounting conditions skip a task with no run, so without this condition a
purge that deleted a unit's runs, checkpoints, and event and kept its task row
would pass every row check. The checker is not part of the invariant library,
because that library also judges rows the poison matrix writes by hand, and
the matrix seeds a completed task with no run.

The checker's other two conditions read the rows as a replay and a waiter
would. A parent's child is read from the stored spawn memo, a checkpoint whose
name starts with `$spawn:` and whose state is the child handle `ctx.spawn`
returned, and never from a child's key. A memo of such a parent that holds no
child handle is named too, because no replay can read it as a child. The
parents held are the ones that can still run their code: a live task, one that
is rolling back included, and a failed task whose saga never began, which
`retryTask` revives. The children of a completed or cancelled parent are not
held, as B5 does not hold them. The children of a parent that failed with a
saga are not held either: B5 keeps them, and the model's property, which this
condition is the twin of, does not. A wait is held to its own queue, because a
completion event lives in its task's queue, so only a task or an event of the
wait's queue can wake it. Every surface that judges a history passes all three
conditions, the ones that purge among them. Each is seen failing on rows
written by hand, on every dialect.

Each mutant in `specs/Retention.mutants.json` deletes or bends one guard of the
barrier, the batch or the await of a purged child and is caught by the property it names, and each probe
lifts one condition or one assumption and finds its witness. The model does not
cover several parents or a chain of ancestors (each unit names only its own
parent, so a chain of failed ancestors is purged top-down one link at a time),
caller events, sizes, or lock order, which the concurrency contest owns.

## 4. What "ticks" mean here — direct answers to the original questions

- **How do ticks drive workflows?** A tick is one pass of the driver: sweep
  expired leases → claim due runs → launch workers → compute the next wake → done.
  In resident mode the driver loops `tick(); sleep(min(next transition, poll
  ceiling))` — the loop is the alarm, like Absurd's 250ms worker poll but
  dispatch-only. In serverless mode the same `tick()` runs per invocation, fired
  by pings/alarms/cron — Cloudflare's alarm-shape (DO alarm set to the next state
  transition) rebuilt from commodity schedulers over Turso. Vercel's managed
  World is the degenerate case: no ticks, the queue push is the invocation.
- **How do workers get kicked off when needed?** The driver launches exactly as
  many workers as it claimed runs — fire-and-forget "launch this thing" calls.
  What wakes the driver: its own poll timer (resident), ping-on-enqueue (ms
  latency), one-shot alarm at the next known `available_at`/lease expiry, or the
  cron sweep (best-effort recurring backstop). Workers never poll and never
  idle.
- **How do we avoid idle CPU/memory?** All heavyweight compute is launch-on-demand
  and exits at suspension points; long tasks chain invocations via checkpoints +
  leases. The only resident thing (optional, by choice) is the driver — a few MB
  doing two indexed reads per poll, launching nothing when there's nothing due.
  Sleeping workflows are rows, not processes (Turso idle DBs are files in object
  storage).
- **Scale-to-zero with pending timers?** The driver sleeps until the next
  transition (resident) or the alarm re-arm carries the wake (serverless); the
  cron sweep recovers progress even if both die. Timer precision = poll/alarm
  precision in the normal case, degrading to a few best-effort cron periods only
  when a ping *and* its alarm are both lost.

## 5. Risks and mitigations

| Risk | Mitigation |
|---|---|
| Turso rows-written quota burn / exhaustion | idle ticks are read-only (reads are ~free); writes only on actual transitions + throttled heartbeats; batch claims; usage-API alerting with documented `BLOCKED` degraded mode (ticks fail closed, recover on quota reset); Developer plan headroom is 25M writes/mo |
| Turso single-writer throughput (~10–100 claims/s/DB) | claim batches (K per statement); shard DB-per-tenant/queue via Platform API; MVCC engine later |
| Free-plan 10-day archival ambiguity | use Developer plan ($4.99) or empirical probe; unarchive API exists |
| Duplicate execution (duplicate launch delivery; lease expiry with live worker) | per-claim activation CAS on `(claimed_by, claim_gen, activated_gen < claim_gen)` kills duplicate deliveries; Absurd's contract covers lease-overlap (steps tolerate brief overlap); run-DB writes token-fenced (§3.8); completes/fails fenced by claim token |
| Crash-looping launches (never activated — e.g. bad HMAC config) | sweep classifies by activation state: capped relaunch counter with backoff → terminal failure, so misconfig surfaces as failed runs, not infinite launch spend |
| Lost ping AND lost alarm | cron sweep recovers it — best-effort (Vercel never retries a missed cron), so worst case is a few cron periods, and QStash's retries+DLQ make the alarm leg the reliable one |
| Thundering herd on big backlog | K/K_s-bounded claims and sweeps; successor-tick chain drains K per hop instead of launching thousands at once; poll jitter across drivers |
| 5s interactive-tx limit bites a future multi-statement need | rule: every engine transition is one statement or one `batch()`; enforced in the §3.4 contract rules + conformance tests |
| Vercel cron best-effort/duplicate | idempotent tick; overlap-safe claims; QStash alarms as the primary wake, cron as backup |
| MySQL claim differences (no RETURNING, gap locks) | token-claim dialect + READ COMMITTED; conformance suite runs identically |
| Cross-plane staleness (run DB committed, scheduler transition lost) | §3.8 discipline: progress-first ordering; lease expiry + run-DB read reconciles idempotently with infra-retry accounting (no attempt burn); scheduler shards are primary state under PITR/backup; conformance covers kill-between-planes and zombie-fence cases |
| Run-DB creation on the spawn hot path (~100ms + ~2.5s readiness race) | warm pool with crash-safe claim protocol (§3.8.4); degrade to `inline` when pool empty; paid plan required for dedicated; Platform-API rate limits unpublished → Phase 5 probe |
| WDK ecosystem drift (if Phase 7 wrapper) | target `@workflow/world@5.0.0-beta.27+` (the release that introduced the strict `specVersion` gate) with `specVersion` declared; the 4.x-pinned community Turso world shows the cost of not doing this |

## 6. Phased plan (stack of PRs)

- **Phase 0 — scaffold + baseline deploy (Deliverable A).** Repo, `workflow@4.6.0`
  demo workflow on managed Vercel World, Turso provisioned (marketplace creds),
  CI. Proves the deploy pipeline and gives the reference behavior. The repo,
  Turso and CI were built; the demo workflow on the managed World was not, and
  the hosted alpha took its place (Deliverable A above).
- **Phase 1 — scheduler plane on Turso (inline placement).** Schema +
  idempotent migrations with a `schema_version`; the `SchedulerStore` port,
  Turso dialect: spawn / claim (with `claim_gen`) / activate / heartbeat /
  reschedule / complete / fail / sweep-with-activation-classification /
  expireLeaseNow / nextWakeAt; retry policy in core, timestamps in SQL.
  Conformance suite v1 (claim, lease expiry, lost-launch reopen,
  checkpoint replay, chaining) on `file:` SQLite + Turso integration
  (readiness gate, remote-claw patterns).
- **Phase 2 — drive, both modes.** The shared `tick()`; the **resident driver
  first** (loop + adaptive sleep, `/wake` endpoint, per-driver registry
  heartbeat) since it is the preferred mode; then the serverless tick
  (`/api/tick` GET+POST, ping-on-enqueue, QStash alarms with per-(shard,t)
  dedup, Vercel cron sweep); the fire-and-forget HTTP `Launcher` with HMAC;
  fail-closed authorization through the hosted plugin port (transport HMAC
  remains separate). Chaos
  tests: kill-worker → sweep recovers; drop-launch → relaunch without attempt
  burn; duplicate delivery → activation CAS.
- **Phase 3 — full Absurd semantics.** Events (emit/await, first-write-wins,
  timeout branch), cancellation policies, idempotent spawn, child tasks
  (completion-event await + cross-queue refusal), step repeat counters,
  defer-unknown-task deploy rule; Absurd's docs-level API (`ctx.step`,
  `sleepFor`, `awaitEvent`, `spawn`) as the TS SDK.
- **Phase 4 — dialects + conformance matrix.** MySQL 8 in a CI container
  (token-claim dialect, READ COMMITTED, concurrent-claim/gap-lock cases;
  optional PlanetScale smoke job for the 20s-cap/HTTP-driver constraints) AND
  Postgres (Absurd's own SQL — the cheapest dialect, closing the promise §0
  makes); conformance suite runs ×3 including the adversarial cases (zombie
  fencing, kill-between-planes, awaitEvent/emitEvent interleavings).
- **Phase 5 — operations + sharding.** Shard registry with status semantics
  (active/draining/paused) + per-driver shard assignment + cron fan-out tick
  (§3.7); shard create/route APIs; cleanup/retention (Absurd queue policies,
  event-GC barrier); metrics + usage-API quota alerting with the `BLOCKED`
  degraded-mode runbook; fleet migration sweep (`schema_version`-gated);
  empirical probes promised above (Free-plan archival, Platform-API rate
  limits); CLI-first inspection (UI deferred).
- **Phase 6 — two-plane data plane (`dedicated` placement).** `RunStateStore`
  port with per-run DBs: warm pool + crash-safe assignment protocol, run-DB
  claim-fence meta row, delivered-wait materialization, successor-carried
  run-DB pointers, PITR restore runbook; `EndingFeed` port with the
  reconcile rule. Until this phase, `dedicated` placement and §3.8's protocol
  details are **specified-but-deferred** — v1 ships inline-only.
- **Phase 7 (optional) — WDK World wrapper.** Expose the engine as a spec-v5
  World (`Queue` = ping/alarm push via our driver, `Storage` = event-log mapping,
  `Streamer` = chunk table + polling reads) so `"use workflow"` apps run on it —
  the serverless Turso World that doesn't exist today (§1.1).

## 7. Key sources

- Absurd: github.com/earendil-works/absurd (sql/absurd.sql); lucumr.pocoo.org
  2025-11-03 announcement + 2026-04-04 production retrospective.
- Workflow SDK: workflow-sdk.dev docs; github.com/vercel/workflow (packages/world
  interfaces, world-vercel/world-postgres/world-local sources, worlds-manifest.json,
  PR #2659 spec gate, issue #689 "postgres world isn't meant to work on vercel").
- Community worlds: github.com/mizzle-dev/workflow-worlds (@workflow-worlds/turso
  0.2.2); vinnymac/worlds (@fantasticfour/world-upstash — the push-queue template).
- Vercel: vercel.com/docs/workflows, /docs/queues (delayed messages, `queue/v2beta`
  beta), /docs/cron-jobs (per-minute Pro, best-effort), Fluid/Active-CPU pricing.
- Turso: docs.turso.tech (5s interactive tx, batch atomicity, durability/commit
  ceilings, /beta/listen contract + availability, usage quotas, platform API);
  turso.tech blog (AWS diskless, outbox+cron pattern, new-engine CDC/MVCC).
- SQLite queue prior art: riverqueue riversqlite driver, goqite, litequeue,
  Solid Queue; DBOS system tables + SQLite system-DB support; Cloudflare Workflows
  architecture (SQLite DO per instance + alarms).
- MySQL: dev.mysql.com refman (SKIP LOCKED, isolation, fractional seconds, upsert);
  Solid Queue / Laravel claim implementations; PlanetScale limits.
- Local: ~/remote-claw (Turso fleet credential scheme, 404-readiness gate,
  idempotent DDL, cron+CRON_SECRET patterns); ~/ts-api (single-DB Turso wiring).

----------------------------- MODULE Probes -----------------------------
\* Vacuity probes: each PROBE invariant is EXPECTED TO FAIL -- its
\* counterexample is a witness trace proving the modeled feature is
\* reachable (not vacuously verified).  Run one at a time.
EXTENDS Scheduler

\* Witness: an emitted payload delivered to an activated worker.
ProbeNoDelivery ==
  \A r \in RunIds :
    ~(runState[r] = "running" /\ activatedGen[r] = claimGen[r]
      /\ runPayload[r] # NoPayload)

\* A wake as a timeout leaves it: wake_event set, payload NULL.
TimeoutWakeOn(r) == wakeEvent[r] # NoEvent /\ runPayload[r] = NoPayload
\* Witness: a timeout wake on a claimed run.
ProbeNoTimeoutWake ==
  \A r \in RunIds :
    ~(runState[r] = "running" /\ TimeoutWakeOn(r) /\ waitEv[r] = NoEvent)

\* Witness: a cancellation that killed a RUNNING run (direct
\* running -> cancelled) while its worker context is still alive (zombie).
ProbeNoCancelledZombie ==
  \A c \in contexts : runState[c.run] # "cancelled"

\* Witness: an untimed (Inf) wait registered.
ProbeNoForeverWait ==
  \A r \in RunIds : waitAt[r] # Inf

\* Witness: a max_duration deadline armed by first activation.
ProbeNoDurDeadline ==
  \A t \in Tasks : ~(firstStarted[t] # Inf /\ cancelAt[t] # Inf)
\* Witness: a launch deferral that parks a task with an armed start deadline
\* and leaves the start unlatched.
ProbeNoDeferredStartDeadline ==
  \A t \in Tasks :
    ~(lastAction = "Defer" /\ policy[t] = "delay" /\ cancelAt[t] # Inf
      /\ firstStarted[t] = Inf)
\* Witness: a live worker whose task's cancellation deadline is due, so every
\* suspension it attempts is refused.
ProbeNoRefusedSuspension ==
  \A c \in contexts : ~(Fenced(c) /\ ~EligibleTask(runTask[c.run]))
\* Witness: a failed task revived by retryTask whose revival run completed.
ProbeNoRetriedTask ==
  \A t \in Tasks : ~(retries[t] > 0 /\ taskState[t] = "completed")
\* Witnesses, one for each transition that consumes a wake: a worker whose run
\* holds a wake ends its pass by a sleep, by a chain, and by completing.  Each
\* is an action property, because the step leaves no wake to see afterwards.
\* Without them WakeConsumedByItsPass could hold with nothing to consume.
WokenRunEndsItsPassBy(action) ==
  lastAction' = action /\ wakeEvent[lastCtx'.run] # NoEvent
ProbeNoWokenRunSleeps == [][~WokenRunEndsItsPassBy("Sleep")]_vars
ProbeNoWokenRunChains == [][~WokenRunEndsItsPassBy("Chain")]_vars
ProbeNoWokenRunCompletes == [][~WokenRunEndsItsPassBy("Complete")]_vars
\* Witnesses, one for each transition that keeps the wake of a live run: a
\* launch deferral and a lost-launch reopen of a run that holds a wake with
\* no payload, as a timeout leaves it.  Each is a state invariant, because
\* the wake is still there after the step.  Without them WakeEventAuthority
\* could hold with no such wake to keep.
ProbeNoWokenRunIsDeferred ==
  ~(lastAction = "Defer" /\ TimeoutWakeOn(lastCtx.run))
ProbeNoWokenRunIsReopened ==
  ~(lastAction = "SweepLostLaunch"
    /\ \E r \in RunIds :
         runState[r] = "pending" /\ relaunchCount[r] > 0 /\ TimeoutWakeOn(r))
=========================================================================

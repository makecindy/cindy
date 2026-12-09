# Executor lifecycle invariants

## Background commands

In `apps/desktop/src/main/maker-host/background-commands.ts`:

- Disposed commands leave the active/status inventory, but remain governed in the same ownership inventory while the managed process is alive. Existing per-command governance continues bounded termination retries even if the service reference has been reset. No second disposal inventory is required.
- The current Windows background-command adapter has no retained Job scope. Root exit retires PID-based governance, not proof of descendant release; do not retry tree termination using an exited root PID. A bounded termination attempt is observed separately before persisting the real exit report.
- The synchronous receipt describes the observed child result, not confirmation of process-tree termination.
- Only a durable handoff (a persisted report flag or transfer to a queued row) suppresses the later physical-exit report.

The background command integration tests wait for the descendant's readiness marker before exercising Windows tree termination.

## Scheduler shutdown and resident executors

- `scheduler-host/index.ts`: abort scheduler runs before terminating their children, so shutdown is not reported as a script failure.
- `resident-supervisor.ts`: preserve the executor generation and PID until release is confirmed. An unconfirmed stop raises `RESIDENT_STOP_UNCONFIRMED` and can be retried while the owning supervisor is alive. The release wait covers the supervisor's lease transition, not just process exit.
- Persist the lease in `schedules.resident_lease`, not a separate table. Takeover compares the complete previous lease; updates compare the generation and patch JSON atomically. Schedule configuration writes must preserve the lease. Deletion requires release even when there is no local executor instance.
- The lease records the local machine and system boot identity before spawning, using the existing schema-migration boot probe. A different verified boot of the same local machine establishes release even when the prior host died before recording a PID. Takeover still compares the complete stored lease. Missing or invalid evidence does not authorize recovery; a cloned or shared database is outside this local-machine proof.
- Heartbeat timestamps, errors and busy/ready event transitions are in-memory status, not durable release evidence. The lease no longer writes these repeated observations. Restart history remains durable.
- A historical lease without confirmed release blocks automatic takeover. An orphan sweep cannot establish release merely from a missing root PID or a successful termination request. Same-boot automatic recovery remains an open cross-platform requirement: Windows Job containment must expose reliable historical release evidence, and POSIX process groups alone cannot establish complete descendant release.
- `apps/host/src/agent/scheduler.ts`: a failed stop retains the old supervisor; retry its shutdown before reuse.
- `apps/host/src/main.ts`: confirm resident stop before releasing the owner database and lease.
- `packages/maker-scheduler/src/engine/scheduler.ts`: keep the pre-run hook registration until the hook itself settles, even if its caller aborts the wait. The resident release timeout must account for pending start, graceful exit and kill confirmation.

The resident ownership transition fixture in `apps/host/scripts/scheduler-runtime.e2e.mjs` injects only the stop-confirmation failure; the child and lease remain real.

### Resident admission

Desktop and Host configure `SchedulerOptions.residentDeliveryOwner` as `runner`. Scheduler still warms and releases residents; delivery enters the existing guarded fire path, executes the pre-run hook, and only then asks the supervisor to ensure a ready executor. Other scheduler runners retain scheduler-owned delivery by default.

The supervisor checks generation admission once, before taking over a lease. Warmup, cold delivery, automatic and explicit restart, and Host profile resume all use that entry point. The check uses the captured owner, local teammate ownership, primary-computer selection, and script target eligibility. Existing per-event fire checks and notification semantics remain independent of generation admission. No successful admission is cached across generations.

Admission denial preserves the skipped or deferred result for delivery and does not take over a lease. A restart following a real failure retains its existing backoff and restart history while admission remains denied; repeated denial does not spend additional failure budget or extend the failure history. A denied circuit recovery waits for the next cooldown without another circuit-open notification.

### Platform release evidence

The normal stop and crash recovery paths need the same ownership invariant: a generation can be replaced only after its managed execution scope is empty. Process identity, root exit, termination requests and pipe closure are not interchangeable with scope release. This is a process-lifecycle guarantee, not a guarantee about persistent files or external side effects.

- Windows: the existing Job Object atomically contains the new process and has kill-on-close enabled. Its live handle provides an active-process count; `release()` checks that count before closing it. A historical Job name is not a durable release receipt: closing the last handle can remove the name before the associated processes have finished terminating. A retained independent handle would also defeat kill-on-close on host failure. Reliable same-boot recovery therefore needs an independent lifetime owner or another durable kernel-backed proof, neither of which is provided by the current addon. Do not introduce a second resident supervisor or infer release from `OpenJobObjectW` failure.
- Linux: cgroup v2 is a candidate containment scope. The `populated` state of its hierarchy can establish emptiness when scope identity, initial assignment and absence of future admission are established. A systemd user scope may provide management without a new Cindy daemon, but delegation, manager availability and scope removal semantics must be verified. A failed lookup is not release evidence.
- macOS: POSIX process groups support best-effort cleanup, not immutable descendant containment. launchd job management does not by itself supply an equivalent proof. Keep same-boot recovery unconfirmed without a stronger mechanism; retain existing system-reboot recovery.

Avoid adding periodic historical PID scans or persistent heartbeats as substitutes for release evidence. Platform enhancements should produce release facts at the process ownership boundary, using the existing lease CAS for takeover.

## Host IPC compatibility

In `packages/maker-shared/src/hostIpcRegistry.ts`, `lifecycle` and `residentConfig` are append-only schedule fields optional on both sides. The base schema preserves the existing handshake for clients that do not send or interpret them.

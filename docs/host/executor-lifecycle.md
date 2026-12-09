# Executor lifecycle invariants

## Background commands

In `apps/desktop/src/main/maker-host/background-commands.ts`:

- Disposed commands leave the running/status inventory. Unconfirmed terminations remain in `disposalRetries` so a subsequent disposal can retry them. An unsuccessful hard-cap termination attempt remains governed and may be retried.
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

## Host IPC compatibility

In `packages/maker-shared/src/hostIpcRegistry.ts`, `lifecycle` and `residentConfig` are append-only schedule fields optional on both sides. The base schema preserves the existing handshake for clients that do not send or interpret them.

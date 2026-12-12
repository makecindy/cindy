# Executor lifecycle invariants

## Scope and necessity

Evaluate PR1 against the user-visible needs that main cannot already satisfy. Existing native agent background work, one-shot automation, task-bound scheduled turns and the input queue are independent evidence that an additional universal executor is not a product requirement by itself. For a workload already covered by main, the minimum additional execution code is zero. Requiring a continuously live script is a separate requirement from requesting a nonblocking result; the former must not be inferred from the latter.

Measure reduction against the merge-base diff, separating production/configuration, tests, generated files and documentation. The `98e0f1ecef3` diff contained 15,182 insertions and 655 deletions across 116 files, including 997 new lines in `background-commands.ts` and 2,098 across the resident runner, supervisor, process, lease and state-store modules. The current design is not evidence of a minimal implementation. First establish which requirements are already covered by main, which are truly new and which can be dropped by an explicit product decision. Do not measure success by moving lines between modules or removing required tests. A claim of orders-of-magnitude reduction requires comparable behavior and evidence, not merely fewer new files.

The original `resident-automation-engine` proposal motivates residency with monitoring, listening and keeping state. These are workload categories, not evidence that every instance needs a live process. Main at `d213e493440` already has interval, PR and webhook triggers, `silentWhenIdle`, script execution and cancellation. The existing PR follow-up demonstrates that conditional checks can run without a continuously live worker. Each workload needs to establish whether it actually requires retained in-memory state or a live connection rather than periodic or event-triggered work. That distinction is a scope decision, not a new executor requirement.

No product requirement has been established for a generic framework that replaces native agent background tasks. Likewise, the new state-file API, resident-specific protocol and supervision machinery cannot be justified solely by nonblocking command results. Keep these proposals separate in the requirements audit. Authorization, account and target isolation, cancellation, output trust boundaries and truthful resource-release reporting are required for any retained execution path. A scope reduction may eliminate a whole feature only when its observable requirements are otherwise met or the product explicitly drops them; it cannot merely discard those safety constraints.

## Background commands

In `apps/desktop/src/main/maker-host/background-commands.ts`:

- Disposed commands leave the active/status inventory, but remain governed in the same ownership inventory until the managed scope is empty. Retired services remain tracked across account and runtime resets; existing per-command governance continues bounded termination retries with unconfirmed-release diagnostics. Normal shutdown waits within a bounded drain budget for both retired and current services.
- Windows background commands reuse the native Job Object with kill-on-close and inherited log handles. Root exit alone does not release ownership: the live Job must report zero active processes and release successfully. POSIX commands check process-group emptiness immediately on root exit and continue checking while descendants remain.
- Execution result and scope release are separate facts. At timeout, output cap, abnormal root exit or host termination, allow a bounded termination-confirmation window. If release is not confirmed, produce a single terminal receipt with any observed exit code or signal, otherwise an unknown exit result, and explicit unconfirmed release. Continue governing the scope and retaining its slot; later physical exit must not generate a second receipt.
- The synchronous receipt includes the run ID, log path and observed result, including failure and unconfirmed release. For a late result, atomically replace the existing ownership receipt with its terminal report before handing it to the task queue. Keep the receipt until durable handoff; a host interruption report already durably handed off also suppresses subsequent terminal delivery.
- On a same-owner runtime reset, reconcile fresh ownership receipts again while their prior owner is still updating them. A terminal receipt cannot be skipped forever merely because the first recheck found an active writer. Delivery stays within the captured account.

The background command integration tests wait for the descendant's readiness marker before exercising Windows tree termination.

Background commands are scoped to the host lifetime and must not be resumed after a host failure. Product scope permits residual resource cleanup on the next startup after an unexpected crash rather than requiring synchronous cleanup at the instant of failure. This does not guarantee that the user restarts the application promptly, or at all. Keep normal shutdown release verification independent of restart reconciliation. Windows Job kill-on-close terminates the contained processes when the host crashes; the restarted host cannot infer historical scope emptiness from a missing handle. Restart reconciliation therefore durably reports interrupted runs with unconfirmed release, rather than claiming complete cleanup. A report, stale heartbeat or missing root PID is not proof of cleanup. This concession does not change resident-script recovery requirements.

## Foreground commands

The host-owned remote shell foreground call uses the common process observation signal. Timeout or cancellation bounds the wait for process completion; root exit bounds the wait for output closure. Return the observed exit or signal when available and explicitly report an unknown result otherwise. This does not replace native agent-owned shell execution or its tool-result protocol.

## Scheduler shutdown and resident executors

- `scheduler-host/index.ts`: abort scheduler runs before terminating their children, so shutdown is not reported as a script failure.
- `resident-supervisor.ts`: reject event and readiness waiters on observed terminal exit after bounded output drain, independently of release confirmation. Reject new deliveries to that generation, continue bounded termination retries, and preserve the executor generation and PID until release is confirmed. An unconfirmed stop raises `RESIDENT_STOP_UNCONFIRMED` and can be retried while the owning supervisor is alive. The release wait covers the supervisor's lease transition, not just process exit.
- Persist the lease in `schedules.resident_lease`, not a separate table. Takeover compares the complete previous lease; updates compare the generation and patch JSON atomically. Schedule configuration writes must preserve the lease. Deletion requires release even when there is no local executor instance.
- The lease records the local machine and system boot identity before spawning, using the existing schema-migration boot probe. A different verified boot of the same local machine establishes release even when the prior host died before recording a PID. Takeover still compares the complete stored lease. Missing or invalid evidence does not authorize recovery; a cloned or shared database is outside this local-machine proof.
- Heartbeat timestamps, errors and busy/ready event transitions are in-memory status, not durable release evidence. The lease no longer writes these repeated observations. Restart history remains durable.
- A historical lease without confirmed release blocks automatic takeover. An orphan sweep cannot establish release merely from a missing root PID or a successful termination request. Same-boot automatic recovery remains an open cross-platform requirement: Windows Job containment must expose reliable historical release evidence, and POSIX process groups alone cannot establish complete descendant release. The Windows owner's JSON receipt is not trusted for takeover: a contained same-account process can read the lease and forge it. If the host or owner crashes, the lease remains blocked during the same boot even if a receipt exists; a verified subsequent reboot of the same machine can establish release. Enabling same-boot recovery requires a proof that the contained process cannot forge, including when the owner itself crashes.
- For a legacy lease without a boot identity, the first takeover attempt records the current verified machine and boot using a comparison against the entire original lease. That attempt remains blocked. A later verified boot of the same machine allows recovery. The supervisor never sends a termination signal based on a historical PID or start time.
- The native launcher checks the deadline after authorization, before it releases the suspended Windows process or executes the POSIX command. Deadline changes, pause and deletion wait for the supervisor to confirm an in-flight stop.
- Desktop accepts a resident message by writing a claimed inbox entry in the same SQL statement that checks the ready generation, active schedule, deadline and target session clear boundary. Once accepted, that entry survives generation replacement. Startup replays unfinished entries and the queue snapshot settles the matching receipt. Clearing the target session invalidates undelivered entries.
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

The current POSIX normal-stop implementation confirms process-group disappearance, not complete descendant containment. This is a weaker guarantee than the Windows Job release check. It must not be used as historical release evidence.

An existing independent lifetime owner is only a candidate if it is already running, has the same user ownership boundary and can survive the scheduler host's failure. Holding a Job handle passively changes kill-on-close semantics; the owner must be responsible for termination and confirmation. If both owners fail before release is recorded, the historical lease must remain unconfirmed. Neither service status nor a missing scope name provides a release receipt.

Avoid adding periodic historical PID scans or persistent heartbeats as substitutes for release evidence. Platform enhancements should produce release facts at the process ownership boundary, using the existing lease CAS for takeover.

### Reusing script automation

The existing script automation is language-neutral. `script-runner.ts` launches a configured command and manages the `cindy-script/1` protocol; `python-client` is a client library for that protocol, not the process owner. Its resident event loop handles cooperative script shutdown, but cannot establish that arbitrary descendants have exited after a host failure.

Reuse the automation runtime's language-neutral lifecycle contract for background commands and resident scripts. Do not require a Python interpreter or an extra Python wrapper for arbitrary background commands. Command approval, raw log capture and durable delivery to the originating session remain distinct from scheduled script RPC and run history. Python scripts that already implement the automation protocol can keep using the existing client without another wrapper.

A common implementation language does not make kernel containment or historical release evidence portable. Keep platform-specific evidence below the shared lifecycle contract rather than duplicating business logic or treating cooperative protocol completion as resource release.

### Immediate one-shot automation versus background commands

`Scheduler.runNow` already supports immediate execution of a stored automation. It loads a schedule, establishes a run record and returns its run ID after the runner settles. `ScriptScheduleRunner` expects JSONL on stdout and a successful `complete` frame. A protocol-compatible script can already use this path. An arbitrary command that emits ordinary stdout does not meet that contract.

The proposed background command contract from PR #7846 differs: it accepts a command and shell selection, logs ordinary stdout/stderr to a file, returns a completed result within the short start grace or a running receipt, and delivers the later result to the originating session. Preserve the required behavior, not that PR's implementation. Prefer infrastructure already on main over new branch-specific infrastructure. The scheduler run result alone is not a durable session-delivery receipt. Task-level script capability grants also do not replace command approval.

When evaluating reuse, treat these differences as acceptance requirements, not reasons to maintain duplicate lifecycle machinery. Compare the original command receipt, raw output, exit status, authorization, account isolation, run history and late delivery against the existing behavior. Do not create a second scheduler, add recurring automation records for one-shot commands, or treat a wrapper's completion as proof of complete process release. Reusing the existing automation runner is a candidate, not an implemented or verified equivalent.

The existing PR follow-up is a reference for nonblocking task delivery, not a second example of `ScriptScheduleRunner`. Its automation uses a pre-run check and a bound agent task; `git-context/prFollowWatch.ts` observes PR changes, and the existing scheduler and task queue manage dispatch. `runner.ts` includes pre-run output as untrusted data in the scheduled turn; the scheduler queue is wired in `index.desktop.ts`. The original run may continue while the follow-up is waiting. PR follow-up can also have a dedicated target task, so delivery to the original task is not universal. Reuse assessment must preserve these distinctions, including original command results versus a precheck that decides whether an agent turn is needed.

Main already provides `schedulerQueueBridge.ts` and `agent-input-coordinator.ts`; the proposed background command service calls the same `enqueueSchedulerPrompt` through `mcp-providers.ts` that scheduled tasks use. Queue restoration, archived/deleted target rejection, pause, duplicate detection and acceptance tracking belong to that shared queue, not to a new command-specific queue. This is already shared delivery, not shared execution. Its acceptance and retry contracts must remain intact. A retained background command report first checks delivery receipts, then restores an archived target through the existing task-restore contract before enqueueing; a deleted target is settled without dispatch.

Main also provides agent-native background task observation via `packages/maker-core/src/session.ts`. Claude uses its SDK-owned background tasks and wake continuation tracking, while Pi's `listBackgroundTasks()` lists subagents, not generic shell jobs. The existing Desktop work indicator consumes native task status. A common status interface alone does not establish common execution, and native task lifetimes must not be assumed to survive session shutdown. Preserve the native engine behavior while evaluating the required shell result and authorization semantics; do not add another runner simply to reproduce native features.

### Resource acceptance

Measure the same workload before and after the ownership change, with identical platform, Node/Electron version and schedule counts. Record idle and active host memory, CPU time, handle count (or file descriptors), process count, stop latency, database writes and WAL growth. Include natural completion, normal stop, host failure and repeated execution; check that completed generations retain no live handles or timers. Report external observer overhead separately. Native smoke tests establish behavior on test processes; their absolute process memory and elapsed time do not establish product overhead or cross-host recovery.

The acceptance target is no new always-running process, no historical PID polling and no persistent heartbeat writes. A resource budget cannot substitute for a verified release fact.

## Host IPC compatibility

In `packages/maker-shared/src/hostIpcRegistry.ts`, `lifecycle` and `residentConfig` are append-only schedule fields optional on both sides. The base schema preserves the existing handshake for clients that do not send or interpret them.

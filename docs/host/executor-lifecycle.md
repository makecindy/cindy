# Managed terminal jobs

Local tasks discover `terminal_start` through the `terminal` category of `cindy_helper.list_tools`. For a non-interactive job, call `cindy_helper.call_tool` with `name: "terminal_start"` and `args: { mode: "job", program: { command, args }, timeoutMs? }`. The command receives an argument vector. To run shell syntax, select a shell explicitly as the program. Omitting `mode` preserves interactive PTY behavior.

`HostTerminalService` owns admission, working directory resolution, task isolation, listing, reading, stopping and forgetting. Each task can read only its own jobs. `terminal_read` uses a byte cursor for job logs. Interactive input and resizing apply only to PTYs. A job continues to occupy its slot after root exit until the native scope is released.

## Delivery

The host waits up to three seconds for a terminal result. This budget is independent of the execution deadline. A synchronous decision assigns the result to the current tool call or to the task queue. A completed call includes the exit status and log tail, including on failure. A pending call returns a running job ID and defers delivery. The caller can finish its turn without polling.

While a task is busy, the desktop retains each completed job's result outside the conversation queue. Once the task can accept input, it sends one summary for the outstanding results in that task. Each job keeps its own delivery ID across batching and recovery. The summary includes exit and release status. Use `terminal_read` for output. After restart, a recovered summary points to the log file.

A `terminal_read` response includes the delivery ID when the root process has exited, the read reaches the current end of the log and the cursor needs no reset. Persisting this tool result in the originating task removes that job from the pending summary. Partial reads, cursor resets and reads of a running process leave the notification pending. If every result has been acknowledged, the task stays idle.

The stable delivery ID is `bgcmd:<runId>`. The desktop retains the terminal receipt until the tool result is persisted for that task or the task queue confirms durable acceptance. Cancellation before acknowledgement returns responsibility to the queue. On startup the host checks persisted tool results and input delivery receipts before replay. These records establish delivery to Cindy. They cannot establish whether a model consumed a response before a crash.

## Process ownership

`apps/desktop/src/main/maker-host/background-commands.ts` implements the execution backend.

- Disposed commands leave the active/status inventory, but remain governed in the same ownership inventory until the managed scope is empty. Retired services remain tracked across account and runtime resets; existing per-command governance continues bounded termination retries with unconfirmed-release diagnostics. Normal shutdown waits within a bounded drain budget for both retired and current services.
- Windows background commands reuse the native Job Object with kill-on-close and inherited log handles. Root exit alone does not release ownership: the live Job must report zero active processes and release successfully. POSIX commands check process-group emptiness immediately on root exit and continue checking while descendants remain.
- Root exit determines the command result. Report the code or signal once, even if descendants are still running. A zero exit code does not attest to artifacts produced by descendants. A termination request with no observed exit still produces a bounded, explicit unknown result.
- Capture the log tail independently for the receipt. Inherited file handles have no observable pipe EOF. A tail is a snapshot while the managed scope may still write, even if the launcher emitted `close`. Only label a readable, uncapped log final after confirming release. Report capped or unreadable logs explicitly.
- Keep the original deadline, output cap, shutdown handling and concurrency slot until scope release. A successful root exit alone does not request termination. Later cleanup updates the live inventory and diagnostics without rewriting a delivered result or waking the task again.
- Atomically replace the ownership receipt with the observed terminal report before delivery. A host interruption report already durably handed off suppresses subsequent terminal delivery.
- On a same-owner runtime reset, reconcile fresh ownership receipts again while their prior owner is still updating them. A terminal receipt cannot be skipped forever merely because the first recheck found an active writer. Delivery stays within the captured account.

The background command integration tests wait for the descendant's readiness marker before exercising Windows tree termination.

Background commands are scoped to the host lifetime and must not be resumed after a host failure. Product scope permits residual resource cleanup on the next startup after an unexpected crash rather than requiring synchronous cleanup at the instant of failure. This does not guarantee that the user restarts the application promptly, or at all. Keep normal shutdown release verification independent of restart reconciliation. Windows Job kill-on-close terminates the contained processes when the host crashes; the restarted host cannot infer historical scope emptiness from a missing handle. Restart reconciliation therefore durably reports interrupted runs with unconfirmed release, rather than claiming complete cleanup. A report, stale heartbeat or missing root PID is not proof of cleanup. This concession does not change resident-script recovery requirements.

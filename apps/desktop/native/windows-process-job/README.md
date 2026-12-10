# Windows process job

Native Node-API contract (Windows only):

```ts
interface JobOptions {
  application: string; // absolute executable path (including cmd.exe for shell mode)
  commandLine: string; // complete Windows command line, including argv[0]; caller handles quoting/shell
  cwd?: string;
  env?: string[]; // complete environment as NAME=value entries, omitted = inherit
  stdinPath?: string; // existing input file or connected named pipe; omitted = NUL
  stdoutPath?: string; // existing writable file or named pipe; omitted = NUL
  stderrPath?: string; // existing writable file or named pipe; omitted = NUL
  stdinFd?: number; // existing host Node fd, mutually exclusive with stdinPath
  stdoutFd?: number; // existing host Node fd, mutually exclusive with stdoutPath
  stderrFd?: number; // existing host Node fd, mutually exclusive with stderrPath
}
class ProcessJob {
  constructor(options: JobOptions); // synchronous; throws on failure, never runs unassigned code
  readonly pid: number;
  exitCode(): number | null; // root only, unsigned Windows exit code
  activeProcesses(): number; // entire job, independent of root exit
  terminate(exitCode: number): void; // entire job, including after root exits
  release(): boolean; // closes handles only after activeProcesses() == 0; false otherwise
}
```

Keep a strong reference to the object until `release()` succeeds. GC or process exit closes the private kill-on-close job handle. Poll asynchronously in JS; methods do not wait for process exit. Root signaling and Job accounting can become visible in either order. Read `exitCode()` before releasing if the root exit code is needed. No PID-based cleanup. Explicitly terminate and poll if cancelling. After release, process queries throw.

Creation uses `PROC_THREAD_ATTRIBUTE_JOB_LIST` (Windows 10+) with an unnamed Job and `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`. If the OS cannot assign the Job atomically, creation fails without a fallback.

The adapter owns stdio paths. Pre-create/truncate output files before construction; native opens them without truncation. Named pipes require a listening server before construction; use unique pipe names for each stream and connect as the client opens them (do not await a connection before calling the constructor). Use files for output capture where streaming is unnecessary. File/pipe ownership and deletion remain with the adapter. Native inherits only the three explicit stream handles, not the parent's general handle table. For shell commands the adapter must supply the actual shell executable and its full command line; no implicit shell lookup or quoting occurs.

For already-open files, pass the host Node fd instead of a path. Native duplicates the descriptor's OS handle through the host's libuv, so the caller can close its fd as soon as construction returns. Passing one fd for both output streams preserves their shared file offset. Native does not reopen the file or rely on its path identity.

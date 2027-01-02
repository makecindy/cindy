import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

const DEFAULT_ACQUIRE_TIMEOUT_MS = 5_000;
const HELPER_START_TIMEOUT_MS = 15_000;
const HELPER_PROBE_TIMEOUT_MS = 15_000;
const HELPER_EXIT_TIMEOUT_MS = 2_000;
const MAX_HELPER_OUTPUT_BYTES = 16 * 1024;

const WINDOWS_PACKAGED_INSTANCE_BARRIER_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::Out.WriteLine('{"status":"started"}')
[Console]::Out.Flush()

$mutex = [System.Threading.Mutex]::new($false, $env:CINDY_SINGLETON_MUTEX_NAME)
$acquired = $false
try {
  try {
    $acquired = $mutex.WaitOne([int]$env:CINDY_SINGLETON_WAIT_MS)
  } catch [System.Threading.AbandonedMutexException] {
    $acquired = $true
  }
  if (-not $acquired) {
    [Console]::Out.WriteLine('{"status":"busy"}')
    [Console]::Out.Flush()
    exit 2
  }

  [Console]::Out.WriteLine('{"status":"locked"}')
  [Console]::Out.Flush()
  # Define the two existing user32 calls without launching the C# compiler or
  # generating temporary assemblies. All preparation and probing stay under
  # the startup mutex; failures still reject adoption and release it in finally.
  $assembly = [AppDomain]::CurrentDomain.DefineDynamicAssembly(
    [System.Reflection.AssemblyName]::new('CindyProcessSingletonProbe'),
    [System.Reflection.Emit.AssemblyBuilderAccess]::Run
  )
  $module = $assembly.DefineDynamicModule('CindyProcessSingletonProbe')
  $probe = $module.DefineType('CindyProcessSingletonProbe', 'Public, Abstract, Sealed')
  $methods = @(
    @{ Name = 'FindWindowEx'; EntryPoint = 'FindWindowExW'; Result = [IntPtr];
       Parameters = [Type[]]@([IntPtr], [IntPtr], [string], [string]) },
    @{ Name = 'GetWindowThreadProcessId'; EntryPoint = 'GetWindowThreadProcessId'; Result = [uint32];
       Parameters = [Type[]]@([IntPtr], [uint32].MakeByRefType()) }
  )
  foreach ($definition in $methods) {
    $method = $probe.DefinePInvokeMethod(
      $definition.Name,
      'user32.dll',
      $definition.EntryPoint,
      [System.Reflection.MethodAttributes]'Public, Static, PinvokeImpl',
      [System.Reflection.CallingConventions]::Standard,
      $definition.Result,
      $definition.Parameters,
      [System.Runtime.InteropServices.CallingConvention]::Winapi,
      [System.Runtime.InteropServices.CharSet]::Unicode
    )
    $method.SetImplementationFlags([System.Reflection.MethodImplAttributes]::PreserveSig)
    if ($definition.Name -eq 'GetWindowThreadProcessId') {
      [void]$method.DefineParameter(2, [System.Reflection.ParameterAttributes]::Out, 'processId')
    }
  }
  $nativeProbe = $probe.CreateType()

  $messageOnlyWindow = [IntPtr]::new(-3)
  $window = $nativeProbe::FindWindowEx(
    $messageOnlyWindow,
    [IntPtr]::Zero,
    $env:CINDY_SINGLETON_WINDOW_CLASS,
    $env:CINDY_SINGLETON_WINDOW_TITLE
  )
  if ($window -ne [IntPtr]::Zero) {
    [uint32]$ownerPid = 0
    [void]$nativeProbe::GetWindowThreadProcessId($window, [ref]$ownerPid)
    if ($ownerPid -ne [uint32]$env:CINDY_SINGLETON_SELF_PID) {
      # Only a UInt32 varies in this fixed response. Avoid initializing the
      # general JSON serializer while holding the mutex and probe deadline.
      [Console]::Out.WriteLine(
        '{"status":"occupied","pid":' + $ownerPid.ToString([Globalization.CultureInfo]::InvariantCulture) + '}'
      )
      [Console]::Out.Flush()
      if ($env:CINDY_SINGLETON_VERIFY_OWNER -eq '1') {
        # Keep the startup mutex through identity verification and the caller's lease.
        [void][Console]::In.ReadLine()
        exit 0
      }
      exit 3
    }
  }

  [Console]::Out.WriteLine('{"status":"acquired"}')
  [Console]::Out.Flush()
  [void][Console]::In.ReadLine()
} finally {
  if ($acquired) {
    try { [void]$mutex.ReleaseMutex() } catch {}
  }
  $mutex.Dispose()
}
`;

type BarrierStatus =
  | { status: 'started' }
  | { status: 'locked' }
  | { status: 'acquired' }
  | { status: 'busy' }
  | { status: 'occupied'; pid: number };

function processSingletonNames(programName: string): {
  mutexName: string;
  windowClass: string;
} {
  return {
    mutexName: `Local\\${programName}ProcessSingletonStartup`,
    windowClass: 'Chrome_MessageWindow',
  };
}

export interface WindowsPackagedInstanceBarrierLease {
  isHeld(): boolean;
  release(): Promise<void>;
}

function powershellPath(): string {
  return `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
}

class HelperStartTimeout extends Error {}

function waitForBarrierStatus(
  child: ChildProcessWithoutNullStreams,
  timeoutMs: number,
  startLimitMs: number,
): Promise<{ line: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout.off('data', onStdout);
      child.stderr.off('data', onStderr);
      child.off('error', onError);
      child.off('exit', onExit);
      settle();
    };
    const armTimeout = (durationMs: number, stage: string, Timeout: new (message: string) => Error = Error): void => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        finish(() =>
          reject(new Timeout(`timed out ${stage} Windows packaged-instance barrier`)),
        );
        child.kill();
      }, durationMs);
    };
    const onStdout = (chunk: Buffer | string): void => {
      stdout += chunk.toString();
      if (stdout.length > MAX_HELPER_OUTPUT_BYTES) {
        finish(() =>
          reject(new Error('Windows packaged-instance barrier emitted too much output')),
        );
        child.kill();
        return;
      }
      let newline = stdout.indexOf('\n');
      while (newline >= 0) {
        const line = stdout.slice(0, newline).trim();
        stdout = stdout.slice(newline + 1);
        let status: BarrierStatus;
        try {
          status = parseBarrierStatus(line);
        } catch (error) {
          finish(() => reject(error));
          child.kill();
          return;
        }
        if (status.status === 'started') {
          armTimeout(timeoutMs + 1_000, 'waiting for');
        } else if (status.status === 'locked') {
          armTimeout(HELPER_PROBE_TIMEOUT_MS, 'probing');
        } else {
          finish(() => resolve({ line, stderr }));
          return;
        }
        newline = stdout.indexOf('\n');
      }
    };
    const onStderr = (chunk: Buffer | string): void => {
      if (stderr.length < MAX_HELPER_OUTPUT_BYTES) stderr += chunk.toString();
    };
    const onError = (error: Error): void => finish(() => reject(error));
    const onExit = (code: number | null): void =>
      finish(() =>
        reject(
          new Error(
            `Windows packaged-instance barrier exited before readiness (code=${String(code)})${
              stderr.trim() ? `: ${stderr.trim()}` : ''
            }`,
          ),
        ),
      );

    child.stdout.on('data', onStdout);
    child.stderr.on('data', onStderr);
    child.once('error', onError);
    child.once('exit', onExit);
    armTimeout(startLimitMs, 'starting', HelperStartTimeout);
  });
}

function parseBarrierStatus(line: string): BarrierStatus {
  const value = JSON.parse(line) as Partial<BarrierStatus>;
  if (
    value.status === 'started' ||
    value.status === 'locked' ||
    value.status === 'acquired' ||
    value.status === 'busy'
  ) {
    return { status: value.status };
  }
  if (
    value.status === 'occupied' &&
    typeof value.pid === 'number' &&
    Number.isInteger(value.pid) &&
    value.pid > 0
  ) {
    return { status: 'occupied', pid: value.pid };
  }
  throw new Error('Windows packaged-instance barrier returned an invalid status');
}

function waitForExit(
  child: ChildProcessWithoutNullStreams,
  timeoutMs = HELPER_EXIT_TIMEOUT_MS,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(terminateTimer);
      clearTimeout(forceFinishTimer);
      child.off('exit', finish);
      resolve();
    };
    let forceFinishTimer: ReturnType<typeof setTimeout> | undefined;
    const terminateTimer = setTimeout(() => {
      child.kill();
      forceFinishTimer = setTimeout(() => {
        child.kill();
        finish();
      }, timeoutMs);
    }, timeoutMs);
    child.once('exit', finish);
  });
}

function closeBarrierStdin(child: ChildProcessWithoutNullStreams, payload?: string): void {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  if (child.stdin.destroyed || child.stdin.writableEnded) {
    child.kill();
    return;
  }
  try {
    if (payload === undefined) {
      child.stdin.end();
    } else {
      child.stdin.end(payload);
    }
  } catch {
    child.kill();
  }
}

interface BarrierOptions {
  userDataDir: string;
  programName: string;
  selfPid?: number;
  timeoutMs?: number;
  startBy?: number;
  verifyClientOwner?: (pid: number) => Promise<boolean>;
}

export async function acquireWindowsPackagedInstanceBarrier(options: BarrierOptions): Promise<WindowsPackagedInstanceBarrierLease> {
  try {
    return await acquireWithin(options, HELPER_START_TIMEOUT_MS);
  } catch (error) {
    const left = Math.min(2 * HELPER_START_TIMEOUT_MS, (options.startBy ?? Infinity) - performance.now());
    if (!(error instanceof HelperStartTimeout) || left <= HELPER_START_TIMEOUT_MS) throw error;
    return acquireWithin(options, left);
  }
}

async function acquireWithin(options: BarrierOptions, startLimitMs: number): Promise<WindowsPackagedInstanceBarrierLease> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_ACQUIRE_TIMEOUT_MS;
  const singletonNames = processSingletonNames(options.programName);
  const child = spawn(
    powershellPath(),
    ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PACKAGED_INSTANCE_BARRIER_SCRIPT],
    {
      env: {
        ...process.env,
        CINDY_SINGLETON_MUTEX_NAME: singletonNames.mutexName,
        CINDY_SINGLETON_WINDOW_CLASS: singletonNames.windowClass,
        CINDY_SINGLETON_WINDOW_TITLE: options.userDataDir,
        CINDY_SINGLETON_SELF_PID: String(options.selfPid ?? process.pid),
        CINDY_SINGLETON_VERIFY_OWNER: options.verifyClientOwner ? '1' : '0',
        CINDY_SINGLETON_WAIT_MS: String(timeoutMs),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  child.stdin.on('error', () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
    }
  });
  let status: BarrierStatus;
  try {
    const { line } = await waitForBarrierStatus(child, timeoutMs, startLimitMs);
    status = parseBarrierStatus(line);
    if (status.status === 'occupied') {
      if (!await options.verifyClientOwner?.(status.pid)) {
        throw new Error(
          `local profile database adoption deferred: legacy packaged instance ${status.pid} is using shared userData`,
        );
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error('Windows packaged-instance barrier lost while verifying the client');
      }
    }
  } catch (error) {
    closeBarrierStdin(child);
    await waitForExit(child);
    throw error;
  }
  if (status.status !== 'acquired' && status.status !== 'occupied') {
    await waitForExit(child);
    throw new Error('local profile database adoption deferred: packaged startup barrier is busy');
  }

  let held = child.exitCode === null && child.signalCode === null;
  let released = false;
  child.once('exit', () => {
    held = false;
  });
  return {
    isHeld: () => held,
    release: async () => {
      if (released) return;
      released = true;
      held = false;
      closeBarrierStdin(child, '\n');
      await waitForExit(child);
    },
  };
}

export const __testing = {
  WINDOWS_PACKAGED_INSTANCE_BARRIER_SCRIPT,
  parseBarrierStatus,
  processSingletonNames,
  waitForExit,
};

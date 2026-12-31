import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { createWindowsDriveRootLister } from '../../fsBrowse/windowsDrives.js';
import {
  createWin32NativeProbe,
  decodeWin32LogicalDriveMask,
  describeSafeWin32Error,
  extractUnicodeStringFromBuffer,
  FILETIME_TO_DOTNET_TICKS_OFFSET,
  fileTimeToDotNetTicks,
  fileTimeToUnixMs,
  formatWin32ProcessTableForAgentScan,
  getWin32StructLayouts,
  listWin32LogicalDriveRoots,
  listWin32LoopbackTcpListenerPidsNative,
  listWin32ProcessesNative,
  normalizeWin32ExecutablePath,
  parseWin32Tcp4LoopbackListenerPids,
  parseWin32Tcp6LoopbackListenerPids,
  PROCESS_BASIC_INFORMATION,
  PROCESS_QUERY_LIMITED_INFORMATION,
  PROCESS_TERMINATE,
  readUtf16ZeroTerminated,
  readWin32ProcessCreationTimeMsNative,
  readWin32ProcessIdentityNative,
  readWin32ProcessLaunchInfoNative,
  redactDiagnosticPaths,
  SYNCHRONIZE,
  terminateWin32PinnedProcessTreeNative,
} from '../win32NativeProbe.js';

describe('win32NativeProbe pure helpers', () => {
  it('decodes logical drive bitmasks in A-Z order', () => {
    expect(decodeWin32LogicalDriveMask(0)).toEqual([]);
    expect(decodeWin32LogicalDriveMask((1 << 2) | (1 << 3) | (1 << 25))).toEqual([
      'C:\\',
      'D:\\',
      'Z:\\',
    ]);
  });

  it('converts Win32 FILETIME to .NET ticks and rejects non-positive timestamps', () => {
    expect(fileTimeToDotNetTicks(0n)).toBeNull();
    expect(fileTimeToDotNetTicks(-1n)).toBeNull();
    expect(fileTimeToDotNetTicks(123n)).toBe((FILETIME_TO_DOTNET_TICKS_OFFSET + 123n).toString());
    expect(fileTimeToUnixMs(0n)).toBeNull();
    expect(fileTimeToUnixMs(116_444_736_000_000_000n)).toBeNull();
    expect(fileTimeToUnixMs(116_444_736_001_234_567n)).toBe(123);
  });

  it('parses IPv4 and IPv6 loopback/wildcard TCP listener tables and rejects truncated buffers', () => {
    const encodeNetPort = (p: number) => ((p & 0xff) << 8) | ((p >> 8) & 0xff);
    const tcp4 = Buffer.alloc(4 + 4 * 24);
    tcp4.writeUInt32LE(4, 0);
    const writeRow4 = (
      idx: number,
      state: number,
      ip: [number, number, number, number],
      port: number,
      pid: number,
    ) => {
      const off = 4 + idx * 24;
      tcp4.writeUInt32LE(state, off);
      tcp4[off + 4] = ip[0];
      tcp4[off + 5] = ip[1];
      tcp4[off + 6] = ip[2];
      tcp4[off + 7] = ip[3];
      tcp4.writeUInt32LE(encodeNetPort(port), off + 8);
      tcp4.writeUInt32LE(pid, off + 20);
    };
    writeRow4(0, 2, [127, 0, 0, 1], 18800, 4231);
    writeRow4(1, 2, [0, 0, 0, 0], 18800, 4232);
    writeRow4(2, 2, [192, 168, 1, 5], 18800, 9999);
    writeRow4(3, 5, [127, 0, 0, 1], 18800, 8888);

    expect(parseWin32Tcp4LoopbackListenerPids(tcp4, 18800)).toEqual([4231, 4232]);
    expect(parseWin32Tcp4LoopbackListenerPids(tcp4.subarray(0, 20), 18800)).toBeNull();

    const tcp6 = Buffer.alloc(4 + 3 * 56);
    tcp6.writeUInt32LE(3, 0);
    const writeRow6 = (
      idx: number,
      state: number,
      bytes: number[],
      port: number,
      pid: number,
    ) => {
      const off = 4 + idx * 56;
      Buffer.from(bytes).copy(tcp6, off);
      tcp6.writeUInt32LE(encodeNetPort(port), off + 20);
      tcp6.writeUInt32LE(state, off + 48);
      tcp6.writeUInt32LE(pid, off + 52);
    };
    writeRow6(0, 2, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1], 18800, 5001);
    writeRow6(1, 2, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 18800, 5002);
    writeRow6(2, 2, [0xfe, 0x80, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1], 18800, 7777);

    expect(parseWin32Tcp6LoopbackListenerPids(tcp6, 18800)).toEqual([5001, 5002]);
    expect(parseWin32Tcp6LoopbackListenerPids(tcp6.subarray(0, 30), 18800)).toBeNull();
  });

  it('reads NUL-terminated UTF-16LE strings bounded by maxBytes', () => {
    const buf = Buffer.alloc(32);
    buf.write('node.exe\0ignored', 4, 'utf16le');
    expect(readUtf16ZeroTerminated(buf, 4, 24)).toBe('node.exe');
    expect(readUtf16ZeroTerminated(buf, 4, 8)).toBe('node');
  });

  it('extracts UNICODE_STRING payload with both inline and pointer-offset layouts', () => {
    const layout = getWin32StructLayouts(8).unicodeString;
    const text = 'C:\\Program Files\\nodejs\\node.exe --version';
    const textBytes = Buffer.from(text, 'utf16le');
    const buf = Buffer.alloc(layout.size + 16 + textBytes.length + 2);
    const baseAddr = 0x1000_0000n;
    const strOffset = layout.size + 16;
    buf.writeUInt16LE(textBytes.length, layout.lengthOffset);
    buf.writeUInt16LE(textBytes.length + 2, layout.maximumLengthOffset);
    buf.writeBigUInt64LE(baseAddr + BigInt(strOffset), layout.bufferPointerOffset);
    textBytes.copy(buf, strOffset);

    expect(extractUnicodeStringFromBuffer(buf, 8, baseAddr)).toBe(text);
  });

  it('formats process rows for agent-scan and strips line breaks', () => {
    const formatted = formatWin32ProcessTableForAgentScan([
      {
        pid: 100,
        ppid: 1,
        executableName: 'node.exe',
        executablePath: 'C:\\node.exe',
        commandLine: 'node.exe --flag\r\nnext',
        creationTimeTicks: '639000000000000000',
        workingSetBytes: 4096,
        cpuTime100ns: 500,
      },
      {
        pid: 200,
        ppid: 100,
        executableName: 'worker.exe',
        executablePath: null,
        commandLine: null,
        creationTimeTicks: null,
        workingSetBytes: 0,
        cpuTime100ns: null,
      },
    ]);

    expect(formatted).toBe(
      '100|1|4096|500|639000000000000000|C:\\node.exe|node.exe --flag  next\n200|100|0||||worker.exe',
    );
  });

  it('returns null gracefully on non-win32 platforms or when koffi load throws', () => {
    const nonWin = createWin32NativeProbe({ platform: 'linux' });
    expect(nonWin.listLogicalDriveRoots()).toBeNull();
    expect(nonWin.listProcesses()).toBeNull();

    const brokenKoffi = createWin32NativeProbe({
      platform: 'win32',
      loadKoffi: () => {
        throw new Error('koffi unavailable');
      },
    });
    expect(brokenKoffi.listLogicalDriveRoots()).toBeNull();
    expect(brokenKoffi.listProcesses()).toBeNull();
    expect(brokenKoffi.readProcessIdentity(1234)).toEqual({ status: 'fallback' });
    expect(nonWin.readProcessIdentity(1234)).toEqual({ status: 'fallback' });
    expect(nonWin.readProcessIdentity(0)).toEqual({ status: 'missing' });
    expect(nonWin.readProcessIdentity(-5)).toEqual({ status: 'missing' });
  });

  it('reads single-PID Win32 process identity natively and distinguishes missing from ok', () => {
    let lastError = 0;
    let exited = false;
    const creationTicks = 123_456n;
    const imagePath = 'C:\\Program Files\\nodejs\\node.exe';
    const commandLine = '"C:\\Program Files\\nodejs\\node.exe" script.js';
    const probe = createWin32NativeProbe({
      platform: 'win32',
      loadKoffi: () => ({
        sizeof: () => 8,
        load: (lib) => ({
          func: (sig) => {
            if (sig.includes('SetLastError')) return (code) => { lastError = Number(code); return 0; };
            if (sig.includes('GetLastError')) return () => lastError;
            if (sig.includes('OpenProcess')) return (_access, _inherit, pid) => {
              if (pid === 9999) { lastError = 87; return 0n; }
              return 42n;
            };
            if (sig.includes('GetProcessTimes')) return (_h, creation, exit) => {
              (creation as Buffer).writeBigUInt64LE(creationTicks, 0);
              (exit as Buffer).writeBigUInt64LE(exited ? 1n : 0xdeadbeefn, 0);
              return 1;
            };
            if (sig.includes('WaitForSingleObject')) return () => (exited ? 0 : 258);
            if (sig.includes('QueryFullProcessImageNameW')) return (_h, _flags, buf, sizeBuf) => {
              (buf as Buffer).write(imagePath, 0, 'utf16le');
              (sizeBuf as Buffer).writeUInt32LE(imagePath.length, 0);
              return 1;
            };
            if (lib === 'ntdll.dll') return (_h, _cls, buf) => {
              const layout = getWin32StructLayouts(8).unicodeString;
              const bytes = Buffer.from(commandLine, 'utf16le');
              (buf as Buffer).writeUInt16LE(bytes.length, layout.lengthOffset);
              (buf as Buffer).writeUInt16LE(bytes.length + 2, layout.maximumLengthOffset);
              (buf as Buffer).writeBigUInt64LE(0n, layout.bufferPointerOffset);
              bytes.copy(buf as Buffer, layout.size);
              return 0;
            };
            return () => 1;
          },
        }),
      }),
    });

    expect(probe.readProcessIdentity(9999)).toEqual({ status: 'missing' });
    expect(probe.readProcessIdentity(4321)).toEqual({
      status: 'ok',
      creationTimeTicks: (FILETIME_TO_DOTNET_TICKS_OFFSET + creationTicks).toString(),
      executablePath: imagePath,
      commandLine,
    });
    exited = true;
    expect(probe.readProcessIdentity(4321)).toEqual({ status: 'missing' });
  });

  it('normalizes Win32 extended-length and UNC executable paths consistently', () => {
    expect(normalizeWin32ExecutablePath('\\\\?\\C:\\Tools\\..\\Bin\\Node.EXE')).toBe(
      'c:\\bin\\node.exe',
    );
    expect(normalizeWin32ExecutablePath('\\\\?\\UNC\\Server\\Share\\Node.EXE')).toBe(
      '\\\\server\\share\\node.exe',
    );
  });
});

describe('win32NativeProbe terminatePinnedProcessTree', () => {
  beforeAll(() => {
    vi.stubGlobal('process', Object.create(process, { pid: { value: 99_999 } }));
    return () => vi.unstubAllGlobals();
  });

  interface FakeProc {
    pid: number;
    ppid: number;
    kernelPpid?: number;
    creationTicks: bigint;
    exited?: boolean;
    rawExitTime?: bigint;
    executablePath?: string;
    commandLine?: string;
    openError?: number;
    queryOnlyOpenError?: number;
    basicInfoStatus?: number;
    failGetProcessTimes?: boolean;
    terminateError?: number;
    waitAfterTerminate?: number;
  }

  function hashCommand(commandLine: string): string {
    return createHash('sha256').update(commandLine).digest('hex');
  }

  function createPinnedTerminationHarness(options: {
    snapshots: FakeProc[][];
    procs: Map<number, FakeProc>;
    failSnapshot?: boolean;
    failSnapshotOnPass?: number;
    failProcess32NextOnPass?: number;
    failProcess32NextError?: number;
    disableNtQuery?: boolean;
    disableTerminateProcess?: boolean;
    disableWaitForSingleObject?: boolean;
    onSnapshot?: () => void;
    closeHandleFailureOnCall?: number;
    closeHandleError?: number;
    closeHandleThrowOnCall?: number;
    closeHandleThrow?: Error;
    log?: { warn: ReturnType<typeof vi.fn> };
  }) {
    let lastError = 0;
    let snapshotIndex = 0;
    let activeSnapshotPass = -1;
    let cursor = -1;
    let currentRows: FakeProc[] = [];
    let nextHandle = 100n;
    let closeCalls = 0;
    const openedHandles = new Map<bigint, { pid: number; access: number }>();
    const openHandles = new Set<bigint>();
    const terminatedPids: number[] = [];
    const waitTimeouts: number[] = [];
    const layout = getWin32StructLayouts(8);
    const log = options.log ?? { warn: vi.fn() };

    const writeEntry = (buf: Buffer, proc: FakeProc): void => {
      buf.fill(0, 4);
      buf.writeUInt32LE(proc.pid, layout.processEntry32W.pidOffset);
      buf.writeUInt32LE(proc.ppid, layout.processEntry32W.ppidOffset);
      buf.write('node.exe\0', layout.processEntry32W.exeFileOffset, 'utf16le');
    };

    const probe = createWin32NativeProbe({
      platform: 'win32',
      log,
      loadKoffi: () => ({
        sizeof: () => 8,
        load: (lib) => ({
          func: (sig) => {
            if (lib === 'ntdll.dll') {
              if (options.disableNtQuery) throw new Error('ntdll unavailable');
              return (handle, infoClass, buf) => {
                const entry = openedHandles.get(BigInt(handle as number | bigint));
                const proc = entry ? options.procs.get(entry.pid) : undefined;
                if (!proc) return -1073741823;
                if (Number(infoClass) === PROCESS_BASIC_INFORMATION) {
                  if (proc.basicInfoStatus !== undefined) return proc.basicInfoStatus;
                  const out = buf as Buffer;
                  out.fill(0);
                  out.writeBigUInt64LE(BigInt(proc.pid), layout.processBasicInformation.uniqueProcessIdOffset);
                  out.writeBigUInt64LE(
                    BigInt(proc.kernelPpid ?? proc.ppid),
                    layout.processBasicInformation.inheritedFromUniqueProcessIdOffset,
                  );
                  return 0;
                }
                if (!proc.commandLine) return -1073741823;
                const bytes = Buffer.from(proc.commandLine, 'utf16le');
                const out = buf as Buffer;
                out.writeUInt16LE(bytes.length, layout.unicodeString.lengthOffset);
                out.writeUInt16LE(bytes.length + 2, layout.unicodeString.maximumLengthOffset);
                out.writeBigUInt64LE(0n, layout.unicodeString.bufferPointerOffset);
                bytes.copy(out, layout.unicodeString.size);
                return 0;
              };
            }
            if (sig.includes('SetLastError')) {
              return (code) => {
                lastError = Number(code);
                return 0;
              };
            }
            if (sig.includes('GetLastError')) return () => lastError;
            if (sig.includes('OpenProcess')) {
              return (access, _inherit, pid) => {
                const proc = options.procs.get(Number(pid));
                if (!proc) {
                  lastError = 87;
                  return 0n;
                }
                const wantsTerminate = (Number(access) & PROCESS_TERMINATE) !== 0;
                const err = wantsTerminate ? proc.openError : proc.queryOnlyOpenError;
                if (err) {
                  lastError = err;
                  return 0n;
                }
                const handle = nextHandle++;
                openedHandles.set(handle, { pid: proc.pid, access: Number(access) });
                openHandles.add(handle);
                return handle;
              };
            }
            if (sig.includes('GetProcessTimes')) {
              return (handle, creation, exit) => {
                const entry = openedHandles.get(BigInt(handle as number | bigint));
                const proc = entry ? options.procs.get(entry.pid) : undefined;
                if (!proc || proc.failGetProcessTimes) return 0;
                (creation as Buffer).writeBigUInt64LE(proc.creationTicks, 0);
                (exit as Buffer).writeBigUInt64LE(
                  proc.rawExitTime ?? (proc.exited ? 999n : 0n),
                  0,
                );
                return 1;
              };
            }
            if (sig.includes('QueryFullProcessImageNameW')) {
              return (handle, _flags, buf, sizeBuf) => {
                const entry = openedHandles.get(BigInt(handle as number | bigint));
                const proc = entry ? options.procs.get(entry.pid) : undefined;
                if (!proc?.executablePath) return 0;
                (buf as Buffer).write(proc.executablePath, 0, 'utf16le');
                (sizeBuf as Buffer).writeUInt32LE(proc.executablePath.length, 0);
                return 1;
              };
            }
            if (sig.includes('CreateToolhelp32Snapshot')) {
              return () => {
                options.onSnapshot?.();
                const currentPass = snapshotIndex;
                snapshotIndex += 1;
                activeSnapshotPass = currentPass;
                if (options.failSnapshot || options.failSnapshotOnPass === currentPass) return -1n;
                currentRows =
                  options.snapshots[Math.min(currentPass, options.snapshots.length - 1)] ?? [];
                cursor = -1;
                const snap = nextHandle++;
                openHandles.add(snap);
                return snap;
              };
            }
            if (sig.includes('Process32FirstW')) {
              return (_snap, buf) => {
                if (currentRows.length === 0) {
                  lastError = 18;
                  return 0;
                }
                cursor = 0;
                writeEntry(buf as Buffer, currentRows[0]!);
                return 1;
              };
            }
            if (sig.includes('Process32NextW')) {
              return (_snap, buf) => {
                cursor += 1;
                if (
                  options.failProcess32NextOnPass === activeSnapshotPass &&
                  cursor >= 1
                ) {
                  lastError = options.failProcess32NextError ?? 5;
                  return 0;
                }
                if (cursor >= currentRows.length) {
                  lastError = 18;
                  return 0;
                }
                writeEntry(buf as Buffer, currentRows[cursor]!);
                return 1;
              };
            }
            if (sig.includes('TerminateProcess')) {
              if (options.disableTerminateProcess) {
                throw new Error('TerminateProcess symbol missing');
              }
              return (handle) => {
                const entry = openedHandles.get(BigInt(handle as number | bigint));
                const proc = entry ? options.procs.get(entry.pid) : undefined;
                if (!proc) {
                  lastError = 6;
                  return 0;
                }
                if (proc.terminateError) {
                  lastError = proc.terminateError;
                  return 0;
                }
                terminatedPids.push(proc.pid);
                proc.exited = proc.waitAfterTerminate === undefined || proc.waitAfterTerminate === 0;
                return 1;
              };
            }
            if (sig.includes('WaitForSingleObject')) {
              if (options.disableWaitForSingleObject) {
                throw new Error('WaitForSingleObject symbol missing');
              }
              return (handle, timeoutMs) => {
                waitTimeouts.push(Number(timeoutMs));
                const entry = openedHandles.get(BigInt(handle as number | bigint));
                const proc = entry ? options.procs.get(entry.pid) : undefined;
                if (!proc) return 0xffffffff;
                if (Number(timeoutMs) > 0 && proc.waitAfterTerminate !== undefined) {
                  return proc.waitAfterTerminate;
                }
                return proc.exited ? 0 : 258;
              };
            }
            if (sig.includes('CloseHandle')) {
              return (handle) => {
                closeCalls += 1;
                openHandles.delete(BigInt(handle as number | bigint));
                if (options.closeHandleThrowOnCall === closeCalls) {
                  throw options.closeHandleThrow ?? new Error('close exploded');
                }
                if (options.closeHandleFailureOnCall === closeCalls) {
                  lastError = options.closeHandleError ?? 6;
                  return 0;
                }
                return 1;
              };
            }
            return () => 1;
          },
        }),
      }),
    });

    return { probe, terminatedPids, waitTimeouts, openHandles, openedHandles, log };
  }

  it('verifies pinned identity, kills genuine multi-pass descendants, skips older PID-reused orphans, and closes all handles', () => {
    const exe = 'C:\\Program Files\\nodejs\\node.exe';
    const cmd = '"C:\\Program Files\\nodejs\\node.exe" worker.js';
    const root: FakeProc = { pid: 500, ppid: 10, creationTicks: 2000n, executablePath: exe, commandLine: cmd };
    const child: FakeProc = { pid: 501, ppid: 500, creationTicks: 2000n };
    const grandchild: FakeProc = { pid: 502, ppid: 501, creationTicks: 2050n };
    const reusedOrphan: FakeProc = { pid: 503, ppid: 500, creationTicks: 1500n };
    const lateSpawn: FakeProc = { pid: 504, ppid: 501, creationTicks: 2090n };
    const procs = new Map<number, FakeProc>([
      [500, root],
      [501, child],
      [502, grandchild],
      [503, reusedOrphan],
      [504, lateSpawn],
    ]);
    const harness = createPinnedTerminationHarness({
      procs,
      snapshots: [
        [root, child, grandchild, reusedOrphan],
        [root, child, grandchild, reusedOrphan, lateSpawn],
        [root, child, grandchild, reusedOrphan, lateSpawn],
      ],
    });

    const result = harness.probe.terminatePinnedProcessTree(500, {
      start: (FILETIME_TO_DOTNET_TICKS_OFFSET + 2000n).toString(),
      executable: '\\\\?\\c:\\program files\\nodejs\\NODE.EXE',
      commandHash: hashCommand(cmd),
    });

    expect(result).toEqual({ status: 'terminated' });
    expect(harness.terminatedPids).toEqual([500, 502, 501, 504]);
    expect(harness.terminatedPids).not.toContain(503);
    expect(harness.openHandles.size).toBe(0);
    const rootOpen = [...harness.openedHandles.values()].find((item) => item.pid === 500);
    expect(rootOpen?.access).toBe(
      PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE,
    );
  });

  it('returns identity-mismatch without calling TerminateProcess when start, executable, or commandHash differs', () => {
    const exe = 'C:\\Tools\\node.exe';
    const cmd = '"C:\\Tools\\node.exe" app.js';
    const baseIdentity = {
      start: (FILETIME_TO_DOTNET_TICKS_OFFSET + 3000n).toString(),
      executable: exe,
      commandHash: hashCommand(cmd),
    };
    const variants = [
      { ...baseIdentity, start: (FILETIME_TO_DOTNET_TICKS_OFFSET + 2999n).toString() },
      { ...baseIdentity, executable: 'C:\\Tools\\other.exe' },
      { ...baseIdentity, commandHash: '0'.repeat(64) },
    ];
    for (const expected of variants) {
      const proc: FakeProc = { pid: 600, ppid: 1, creationTicks: 3000n, executablePath: exe, commandLine: cmd };
      const harness = createPinnedTerminationHarness({
        procs: new Map([[600, proc]]),
        snapshots: [[proc]],
      });
      expect(harness.probe.terminatePinnedProcessTree(600, expected)).toEqual({
        status: 'identity-mismatch',
      });
      expect(harness.terminatedPids).toEqual([]);
      expect(harness.openHandles.size).toBe(0);
    }
  });

  it('distinguishes not-found, timeout, already-exiting, access-denied, and fallback cleanly', () => {
    const exe = 'C:\\Tools\\node.exe';
    const cmd = '"C:\\Tools\\node.exe" app.js';
    const expected = {
      start: (FILETIME_TO_DOTNET_TICKS_OFFSET + 4000n).toString(),
      executable: exe,
      commandHash: hashCommand(cmd),
    };

    const missing = createPinnedTerminationHarness({ procs: new Map(), snapshots: [[]] });
    expect(missing.probe.terminatePinnedProcessTree(700, expected)).toEqual({ status: 'not-found' });

    const alreadyDead: FakeProc = {
      pid: 701,
      ppid: 1,
      creationTicks: 4000n,
      exited: true,
      executablePath: exe,
      commandLine: cmd,
    };
    const deadHarness = createPinnedTerminationHarness({
      procs: new Map([[701, alreadyDead]]),
      snapshots: [[alreadyDead]],
    });
    expect(deadHarness.probe.terminatePinnedProcessTree(701, expected)).toEqual({
      status: 'not-found',
    });
    expect(deadHarness.terminatedPids).toEqual([]);
    expect(deadHarness.openHandles.size).toBe(0);

    const slowExit: FakeProc = {
      pid: 702,
      ppid: 1,
      creationTicks: 4000n,
      executablePath: exe,
      commandLine: cmd,
      waitAfterTerminate: 258,
    };
    const timeoutHarness = createPinnedTerminationHarness({
      procs: new Map([[702, slowExit]]),
      snapshots: [[slowExit]],
    });
    expect(timeoutHarness.probe.terminatePinnedProcessTree(702, expected, { exitWaitMs: 50 })).toEqual({
      status: 'timeout',
      reason: 'wait-for-exit-timeout-50ms',
    });
    expect(timeoutHarness.openHandles.size).toBe(0);

    const exitingRace: FakeProc = {
      pid: 703,
      ppid: 1,
      creationTicks: 4000n,
      executablePath: exe,
      commandLine: cmd,
      terminateError: 5,
      waitAfterTerminate: 0,
    };
    const exitingChild: FakeProc = { pid: 704, ppid: 703, creationTicks: 4010n };
    const raceHarness = createPinnedTerminationHarness({
      procs: new Map([
        [703, exitingRace],
        [704, exitingChild],
      ]),
      snapshots: [[exitingRace, exitingChild]],
    });
    expect(raceHarness.probe.terminatePinnedProcessTree(703, expected)).toEqual({
      status: 'terminated',
    });
    expect(raceHarness.terminatedPids).toEqual([704]);
    expect(raceHarness.openHandles.size).toBe(0);

    const deniedTerminate: FakeProc = {
      pid: 705,
      ppid: 1,
      creationTicks: 4000n,
      executablePath: exe,
      commandLine: cmd,
      terminateError: 5,
      waitAfterTerminate: 258,
    };
    const deniedChild: FakeProc = { pid: 706, ppid: 705, creationTicks: 4010n };
    const deniedTermHarness = createPinnedTerminationHarness({
      procs: new Map([
        [705, deniedTerminate],
        [706, deniedChild],
      ]),
      snapshots: [[deniedTerminate, deniedChild]],
    });
    expect(deniedTermHarness.probe.terminatePinnedProcessTree(705, expected)).toEqual({
      status: 'failed',
      reason: 'terminate-process-failed-5',
    });
    expect(deniedTermHarness.terminatedPids).toEqual([]);
    expect(deniedTermHarness.openHandles.size).toBe(0);

    const deniedDifferentPid: FakeProc = {
      pid: 707,
      ppid: 1,
      creationTicks: 9999n,
      executablePath: 'C:\\Windows\\System32\\svchost.exe',
      commandLine: 'svchost.exe',
      openError: 5,
    };
    const accessMismatchHarness = createPinnedTerminationHarness({
      procs: new Map([[707, deniedDifferentPid]]),
      snapshots: [[]],
    });
    expect(accessMismatchHarness.probe.terminatePinnedProcessTree(707, expected)).toEqual({
      status: 'identity-mismatch',
    });
    expect(accessMismatchHarness.openHandles.size).toBe(0);

    const deniedBoth: FakeProc = {
      pid: 708,
      ppid: 1,
      creationTicks: 4000n,
      executablePath: exe,
      commandLine: cmd,
      openError: 5,
      queryOnlyOpenError: 5,
    };
    const accessFallbackHarness = createPinnedTerminationHarness({
      procs: new Map([[708, deniedBoth]]),
      snapshots: [[]],
    });
    expect(accessFallbackHarness.probe.terminatePinnedProcessTree(708, expected)).toEqual({
      status: 'fallback',
      reason: 'open-process-access-denied',
    });

    const snapFailProc: FakeProc = {
      pid: 709,
      ppid: 1,
      creationTicks: 4000n,
      executablePath: exe,
      commandLine: cmd,
    };
    const snapFailHarness = createPinnedTerminationHarness({
      procs: new Map([[709, snapFailProc]]),
      snapshots: [[snapFailProc]],
      failSnapshot: true,
    });
    expect(snapFailHarness.probe.terminatePinnedProcessTree(709, expected)).toEqual({
      status: 'fallback',
      reason: 'toolhelp-snapshot-failed',
    });
    expect(snapFailHarness.terminatedPids).toEqual([]);
    expect(snapFailHarness.openHandles.size).toBe(0);

    const noNtdllHarness = createPinnedTerminationHarness({
      procs: new Map([[709, snapFailProc]]),
      snapshots: [[snapFailProc]],
      disableNtQuery: true,
    });
    expect(noNtdllHarness.probe.terminatePinnedProcessTree(709, expected)).toEqual({
      status: 'fallback',
      reason: 'native-win32-binding-unavailable: NtQueryInformationProcess(ntdll unavailable)',
    });

    const noTerminateHarness = createPinnedTerminationHarness({
      procs: new Map([[709, snapFailProc]]),
      snapshots: [[snapFailProc]],
      disableTerminateProcess: true,
      disableWaitForSingleObject: true,
    });
    expect(noTerminateHarness.probe.terminatePinnedProcessTree(709, expected)).toEqual({
      status: 'fallback',
      reason:
        'native-win32-binding-unavailable: TerminateProcess(TerminateProcess symbol missing); WaitForSingleObject(WaitForSingleObject symbol missing)',
    });

    const koffiLoadFailProbe = createWin32NativeProbe({
      platform: 'win32',
      loadKoffi: () => {
        throw new Error('koffi init failed', { cause: new Error('missing dll') });
      },
    });
    expect(koffiLoadFailProbe.terminatePinnedProcessTree(709, expected)).toEqual({
      status: 'fallback',
      reason: expect.stringContaining('native-win32-load-failed:'),
    });
    const loadFailRes = koffiLoadFailProbe.terminatePinnedProcessTree(709, expected);
    expect(loadFailRes.status === 'fallback' && loadFailRes.reason).toContain('missing dll');

    expect(
      missing.probe.terminatePinnedProcessTree(0, expected),
    ).toEqual({ status: 'failed', reason: 'invalid-process-identity' });
    expect(
      missing.probe.terminatePinnedProcessTree(700, { ...expected, commandHash: 'not-hex' }),
    ).toEqual({ status: 'failed', reason: 'invalid-process-identity' });
  });

  it('rejects a replacement process reusing a snapshotted descendant PID with newer creation time and different parent', () => {
    const exe = 'C:\\Tools\\node.exe';
    const cmd = '"C:\\Tools\\node.exe" worker.js';
    const root: FakeProc = { pid: 800, ppid: 1, creationTicks: 5000n, executablePath: exe, commandLine: cmd };
    const replacedChild: FakeProc = {
      pid: 801,
      ppid: 800,
      kernelPpid: 9999,
      creationTicks: 5500n,
    };
    const harness = createPinnedTerminationHarness({
      procs: new Map([
        [800, root],
        [801, replacedChild],
      ]),
      snapshots: [[root, replacedChild]],
    });

    const result = harness.probe.terminatePinnedProcessTree(800, {
      start: (FILETIME_TO_DOTNET_TICKS_OFFSET + 5000n).toString(),
      executable: exe,
      commandHash: hashCommand(cmd),
    });

    expect(result).toEqual({ status: 'terminated' });
    expect(harness.terminatedPids).toEqual([800]);
    expect(harness.terminatedPids).not.toContain(801);
    expect(harness.openHandles.size).toBe(0);
  });

  it('grants the full exit wait budget to confirmations after slow termination and sweeps', () => {
    const exe = 'C:\\Tools\\node.exe';
    const cmd = '"C:\\Tools\\node.exe" app.js';
    const expected = {
      start: (FILETIME_TO_DOTNET_TICKS_OFFSET + 9000n).toString(),
      executable: exe,
      commandHash: hashCommand(cmd),
    };
    const root: FakeProc = { pid: 900, ppid: 1, creationTicks: 9000n, executablePath: exe, commandLine: cmd };
    const child: FakeProc = { pid: 901, ppid: 900, creationTicks: 9010n };
    let fakeNow = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
    try {
      const harness = createPinnedTerminationHarness({
        procs: new Map([
          [900, root],
          [901, child],
        ]),
        snapshots: [[root, child]],
        onSnapshot: () => {
          fakeNow += 5_000;
        },
      });
      const result = harness.probe.terminatePinnedProcessTree(900, expected, { exitWaitMs: 100 });
      expect(result).toEqual({ status: 'terminated' });
      expect(harness.waitTimeouts.filter((ms) => ms > 0)).toEqual([100, 100]);
      expect(harness.openHandles.size).toBe(0);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('re-evaluates rejected PIDs in later sweeps so a reused PID that becomes a real descendant is terminated', () => {
    const exe = 'C:\\Tools\\node.exe';
    const cmd = '"C:\\Tools\\node.exe" app.js';
    const expected = {
      start: (FILETIME_TO_DOTNET_TICKS_OFFSET + 9000n).toString(),
      executable: exe,
      commandHash: hashCommand(cmd),
    };
    const root: FakeProc = { pid: 960, ppid: 1, creationTicks: 9000n, executablePath: exe, commandLine: cmd };
    const child: FakeProc = { pid: 961, ppid: 960, creationTicks: 9010n };
    const reused: FakeProc = { pid: 962, ppid: 960, creationTicks: 100n };
    let snapshotCalls = 0;
    const harness = createPinnedTerminationHarness({
      procs: new Map([
        [960, root],
        [961, child],
        [962, reused],
      ]),
      snapshots: [[root, child, reused]],
      onSnapshot: () => {
        snapshotCalls += 1;
        if (snapshotCalls === 2) reused.creationTicks = 9020n;
      },
    });
    expect(harness.probe.terminatePinnedProcessTree(960, expected)).toEqual({ status: 'terminated' });
    expect(harness.terminatedPids).toContain(962);
    expect(harness.openHandles.size).toBe(0);
  });

  it('ignores undefined nonzero lpExitTime when WaitForSingleObject reports WAIT_TIMEOUT for live root and descendant', () => {
    const exe = 'C:\\Tools\\node.exe';
    const cmd = '"C:\\Tools\\node.exe" worker.js';
    const root: FakeProc = {
      pid: 810,
      ppid: 1,
      creationTicks: 6000n,
      rawExitTime: 0xdeadbeefn,
      executablePath: exe,
      commandLine: cmd,
    };
    const child: FakeProc = {
      pid: 811,
      ppid: 810,
      creationTicks: 6010n,
      rawExitTime: 0xcafebaben,
    };
    const harness = createPinnedTerminationHarness({
      procs: new Map([
        [810, root],
        [811, child],
      ]),
      snapshots: [[root, child]],
    });

    const result = harness.probe.terminatePinnedProcessTree(810, {
      start: (FILETIME_TO_DOTNET_TICKS_OFFSET + 6000n).toString(),
      executable: exe,
      commandHash: hashCommand(cmd),
    });

    expect(result).toEqual({ status: 'terminated' });
    expect(harness.terminatedPids).toEqual([810, 811]);
    expect(harness.openHandles.size).toBe(0);
  });

  it('propagates non-benign descendant open, terminate, wait-timeout, and follow-up sweep failures instead of reporting terminated', () => {
    const exe = 'C:\\Tools\\node.exe';
    const cmd = '"C:\\Tools\\node.exe" worker.js';
    const expected = {
      start: (FILETIME_TO_DOTNET_TICKS_OFFSET + 7000n).toString(),
      executable: exe,
      commandHash: hashCommand(cmd),
    };

    const root1: FakeProc = { pid: 820, ppid: 1, creationTicks: 7000n, executablePath: exe, commandLine: cmd };
    const deniedChild: FakeProc = {
      pid: 821,
      ppid: 820,
      creationTicks: 7010n,
      openError: 5,
      queryOnlyOpenError: 5,
    };
    const pass1Denied = createPinnedTerminationHarness({
      procs: new Map([
        [820, root1],
        [821, deniedChild],
      ]),
      snapshots: [[root1, deniedChild]],
    });
    expect(pass1Denied.probe.terminatePinnedProcessTree(820, expected)).toEqual({
      status: 'fallback',
      reason: 'descendant-open-failed-821-5',
    });
    expect(pass1Denied.terminatedPids).toEqual([]);
    expect(pass1Denied.openHandles.size).toBe(0);

    const root2: FakeProc = { pid: 830, ppid: 1, creationTicks: 7000n, executablePath: exe, commandLine: cmd };
    const hungChild: FakeProc = {
      pid: 831,
      ppid: 830,
      creationTicks: 7010n,
      waitAfterTerminate: 258,
    };
    const childTimeout = createPinnedTerminationHarness({
      procs: new Map([
        [830, root2],
        [831, hungChild],
      ]),
      snapshots: [[root2, hungChild]],
    });
    expect(childTimeout.probe.terminatePinnedProcessTree(830, expected, { exitWaitMs: 50 })).toEqual({
      status: 'timeout',
      reason: 'descendant-wait-for-exit-timeout-831',
    });
    expect(childTimeout.openHandles.size).toBe(0);

    const root3: FakeProc = { pid: 840, ppid: 1, creationTicks: 7000n, executablePath: exe, commandLine: cmd };
    const unkillableChild: FakeProc = {
      pid: 841,
      ppid: 840,
      creationTicks: 7010n,
      terminateError: 5,
      waitAfterTerminate: 258,
    };
    const childTermFail = createPinnedTerminationHarness({
      procs: new Map([
        [840, root3],
        [841, unkillableChild],
      ]),
      snapshots: [[root3, unkillableChild]],
    });
    expect(childTermFail.probe.terminatePinnedProcessTree(840, expected, { exitWaitMs: 50 })).toEqual({
      status: 'failed',
      reason: 'descendant-terminate-failed-841-5',
    });
    expect(childTermFail.openHandles.size).toBe(0);

    const root4: FakeProc = { pid: 850, ppid: 1, creationTicks: 7000n, executablePath: exe, commandLine: cmd };
    const sweepSnapFail = createPinnedTerminationHarness({
      procs: new Map([[850, root4]]),
      snapshots: [[root4]],
      failSnapshotOnPass: 1,
    });
    expect(sweepSnapFail.probe.terminatePinnedProcessTree(850, expected)).toEqual({
      status: 'failed',
      reason: 'descendant-sweep-snapshot-failed',
    });
    expect(sweepSnapFail.openHandles.size).toBe(0);
  });

  it('rejects partial Process32NextW enumeration errors and vanished intermediate children with surviving grandchildren', () => {
    const exe = 'C:\\Tools\\node.exe';
    const cmd = '"C:\\Tools\\node.exe" worker.js';
    const expected = {
      start: (FILETIME_TO_DOTNET_TICKS_OFFSET + 8000n).toString(),
      executable: exe,
      commandHash: hashCommand(cmd),
    };

    const rootPass1: FakeProc = { pid: 860, ppid: 1, creationTicks: 8000n, executablePath: exe, commandLine: cmd };
    const childPass1: FakeProc = { pid: 861, ppid: 860, creationTicks: 8010n };
    const pass1EnumFail = createPinnedTerminationHarness({
      procs: new Map([
        [860, rootPass1],
        [861, childPass1],
      ]),
      snapshots: [[rootPass1, childPass1]],
      failProcess32NextOnPass: 0,
      failProcess32NextError: 5,
    });
    expect(pass1EnumFail.probe.terminatePinnedProcessTree(860, expected)).toEqual({
      status: 'fallback',
      reason: 'toolhelp-snapshot-failed',
    });
    expect(pass1EnumFail.terminatedPids).toEqual([]);
    expect(pass1EnumFail.openHandles.size).toBe(0);

    const rootPass2: FakeProc = { pid: 862, ppid: 1, creationTicks: 8000n, executablePath: exe, commandLine: cmd };
    const childPass2: FakeProc = { pid: 863, ppid: 862, creationTicks: 8010n };
    const pass2EnumFail = createPinnedTerminationHarness({
      procs: new Map([
        [862, rootPass2],
        [863, childPass2],
      ]),
      snapshots: [[rootPass2], [rootPass2, childPass2]],
      failProcess32NextOnPass: 1,
      failProcess32NextError: 5,
    });
    expect(pass2EnumFail.probe.terminatePinnedProcessTree(862, expected)).toEqual({
      status: 'failed',
      reason: 'descendant-sweep-snapshot-failed',
    });
    expect(pass2EnumFail.openHandles.size).toBe(0);

    const rootMid: FakeProc = { pid: 864, ppid: 1, creationTicks: 8000n, executablePath: exe, commandLine: cmd };
    const vanishedMidSnapshot: FakeProc = { pid: 865, ppid: 864, creationTicks: 8010n };
    const survivingGrand: FakeProc = { pid: 866, ppid: 865, creationTicks: 8020n };
    const vanishedMidPass1 = createPinnedTerminationHarness({
      procs: new Map([
        [864, rootMid],
        [866, survivingGrand],
      ]),
      snapshots: [[rootMid, vanishedMidSnapshot, survivingGrand]],
    });
    expect(vanishedMidPass1.probe.terminatePinnedProcessTree(864, expected)).toEqual({
      status: 'fallback',
      reason: 'descendant-intermediate-missing-865',
    });
    expect(vanishedMidPass1.terminatedPids).toEqual([]);
    expect(vanishedMidPass1.openHandles.size).toBe(0);

    const rootMidPass2: FakeProc = { pid: 867, ppid: 1, creationTicks: 8000n, executablePath: exe, commandLine: cmd };
    const vanishedMidPass2Snap: FakeProc = { pid: 868, ppid: 867, creationTicks: 8010n };
    const survivingGrandPass2: FakeProc = { pid: 869, ppid: 868, creationTicks: 8020n };
    const vanishedMidPass2 = createPinnedTerminationHarness({
      procs: new Map([
        [867, rootMidPass2],
        [869, survivingGrandPass2],
      ]),
      snapshots: [[rootMidPass2], [rootMidPass2, vanishedMidPass2Snap, survivingGrandPass2]],
    });
    expect(vanishedMidPass2.probe.terminatePinnedProcessTree(867, expected)).toEqual({
      status: 'failed',
      reason: 'descendant-intermediate-missing-868',
    });
    expect(vanishedMidPass2.openHandles.size).toBe(0);

    const rootReplacedMid: FakeProc = { pid: 880, ppid: 1, creationTicks: 8000n, executablePath: exe, commandLine: cmd };
    const replacedMid: FakeProc = { pid: 881, ppid: 880, kernelPpid: 9999, creationTicks: 8015n };
    const grandUnderReplaced: FakeProc = { pid: 882, ppid: 881, creationTicks: 8020n };
    const replacedMidHarness = createPinnedTerminationHarness({
      procs: new Map([
        [880, rootReplacedMid],
        [881, replacedMid],
        [882, grandUnderReplaced],
      ]),
      snapshots: [[rootReplacedMid, replacedMid, grandUnderReplaced]],
    });
    expect(replacedMidHarness.probe.terminatePinnedProcessTree(880, expected)).toEqual({
      status: 'fallback',
      reason: 'descendant-intermediate-replaced-881',
    });
    expect(replacedMidHarness.terminatedPids).toEqual([]);
    expect(replacedMidHarness.openHandles.size).toBe(0);

    const rootExitedBasicFail: FakeProc = { pid: 883, ppid: 1, creationTicks: 8000n, executablePath: exe, commandLine: cmd };
    const exitedBasicFailMid: FakeProc = {
      pid: 884,
      ppid: 883,
      creationTicks: 8010n,
      exited: true,
      basicInfoStatus: -1073741823,
    };
    const grandUnderBasicFail: FakeProc = { pid: 885, ppid: 884, creationTicks: 8020n };
    const exitedBasicFailHarness = createPinnedTerminationHarness({
      procs: new Map([
        [883, rootExitedBasicFail],
        [884, exitedBasicFailMid],
        [885, grandUnderBasicFail],
      ]),
      snapshots: [[rootExitedBasicFail, exitedBasicFailMid, grandUnderBasicFail]],
    });
    expect(exitedBasicFailHarness.probe.terminatePinnedProcessTree(883, expected)).toEqual({
      status: 'fallback',
      reason: 'descendant-intermediate-missing-884',
    });
    expect(exitedBasicFailHarness.terminatedPids).toEqual([]);
    expect(exitedBasicFailHarness.openHandles.size).toBe(0);

    const rootExitedTimesFail: FakeProc = { pid: 886, ppid: 1, creationTicks: 8000n, executablePath: exe, commandLine: cmd };
    const exitedTimesFailMid: FakeProc = {
      pid: 887,
      ppid: 886,
      creationTicks: 8010n,
      exited: true,
      failGetProcessTimes: true,
    };
    const grandUnderTimesFail: FakeProc = { pid: 888, ppid: 887, creationTicks: 8020n };
    const exitedTimesFailHarness = createPinnedTerminationHarness({
      procs: new Map([
        [886, rootExitedTimesFail],
        [887, exitedTimesFailMid],
        [888, grandUnderTimesFail],
      ]),
      snapshots: [[rootExitedTimesFail, exitedTimesFailMid, grandUnderTimesFail]],
    });
    expect(exitedTimesFailHarness.probe.terminatePinnedProcessTree(886, expected)).toEqual({
      status: 'fallback',
      reason: 'descendant-intermediate-missing-887',
    });
    expect(exitedTimesFailHarness.terminatedPids).toEqual([]);
    expect(exitedTimesFailHarness.openHandles.size).toBe(0);
  });

  it('redacts Windows, UNC, and POSIX user paths in native load diagnostics while preserving module, symbol, code, and safe cause', () => {
    const exe = 'C:\\Tools\\node.exe';
    const cmd = '"C:\\Tools\\node.exe" worker.js';
    const expected = {
      start: (FILETIME_TO_DOTNET_TICKS_OFFSET + 9000n).toString(),
      executable: exe,
      commandHash: hashCommand(cmd),
    };
    const cause = Object.assign(
      new Error(
        "The specified module could not be found.\n\\\\?\\C:\\Users\\O'Brien (Corp)\\AppData\\Local\\Cindy\\node_modules\\koffi\\koffi.node",
      ),
      { code: 'ERR_DLOPEN_FAILED' },
    );
    const loadErr = Object.assign(
      new Error(
        [
          "Cannot find module 'koffi'",
          'Require stack:',
          "- C:\\Users\\O'Brien\\AppData\\Local\\Programs\\Cindy\\resources\\app.asar\\win32NativeProbe.js",
          '- C:\\Program Files (x86)\\Cindy\\index.js',
        ].join('\n'),
        { cause },
      ),
      { code: 'MODULE_NOT_FOUND' },
    );

    const probe = createWin32NativeProbe({
      platform: 'win32',
      loadKoffi: () => {
        throw loadErr;
      },
    });
    const res = probe.terminatePinnedProcessTree(890, expected);
    expect(res.status).toBe('fallback');
    if (res.status !== 'fallback') return;
    expect(res.reason).toContain("Cannot find module 'koffi'");
    expect(res.reason).toContain('MODULE_NOT_FOUND');
    expect(res.reason).toContain('ERR_DLOPEN_FAILED');
    expect(res.reason).toContain('...\\win32NativeProbe.js');
    expect(res.reason).toContain('...\\index.js');
    expect(res.reason).toContain('...\\koffi.node');
    expect(res.reason).not.toContain('Brien');
    expect(res.reason).not.toContain('Corp');
    expect(res.reason).not.toContain('AppData');
    expect(res.reason).not.toContain('Program Files');
    expect(res.reason).not.toContain('C:\\Users');

    for (const raw of [
      'C:\\Users\\Alice Smith',
      "C:\\Users\\O'Brien (Corp)",
      'C:\\Users\\Alice (CORP)',
      '\\\\fileserver\\Team Share',
      'Command failed: C:\\Users\\Alice Smith',
      "Command failed: C:\\Users\\O'Brien (Corp)",
      'Cannot access \\\\fileserver\\Team Share',
    ]) {
      const redacted = redactDiagnosticPaths(raw);
      expect(redacted).toContain('<redacted-path>');
      expect(redacted).not.toContain('Alice');
      expect(redacted).not.toContain('Smith');
      expect(redacted).not.toContain('Brien');
      expect(redacted).not.toContain('Corp');
      expect(redacted).not.toContain('CORP');
      expect(redacted).not.toContain('fileserver');
      expect(redacted).not.toContain('Team');
      expect(redacted).not.toContain('Share');
      expect(redactDiagnosticPaths(redacted)).toBe(redacted);
    }

    expect(
      redactDiagnosticPaths(
        "dlopen(/Users/O'Brien (Corp)/Library/Application Support/Cindy/koffi.node, 0x0001)",
      ),
    ).toBe('dlopen(<redacted-path>');
    expect(
      redactDiagnosticPaths(
        "Cannot load \\\\fileserver\\Team Share\\O'Brien (Corp)\\koffi.node",
      ),
    ).toBe('Cannot load ...\\koffi.node');
    expect(
      redactDiagnosticPaths("Cannot open 'C:\\Users\\O'Brien (Corp)'"),
    ).toBe("Cannot open '<redacted-path>'");
    expect(
      describeSafeWin32Error(
        Object.assign(new Error("Cannot access C:\\Users\\O'Brien (CORP)"), { code: 'EACCES' }),
      ),
    ).toBe('Cannot access <redacted-path> (EACCES)');

    expect(describeSafeWin32Error(new Error('TerminateProcess symbol missing'))).toBe(
      'TerminateProcess symbol missing',
    );
  });

  it('continues closing remaining handles and logs a single warning when CloseHandle fails or throws', () => {
    const exe = 'C:\\Tools\\node.exe';
    const cmd = '"C:\\Tools\\node.exe" worker.js';
    const expected = {
      start: (FILETIME_TO_DOTNET_TICKS_OFFSET + 9000n).toString(),
      executable: exe,
      commandHash: hashCommand(cmd),
    };

    const root1: FakeProc = { pid: 870, ppid: 1, creationTicks: 9000n, executablePath: exe, commandLine: cmd };
    const child1: FakeProc = { pid: 871, ppid: 870, creationTicks: 9010n };
    const closeFailHarness = createPinnedTerminationHarness({
      procs: new Map([
        [870, root1],
        [871, child1],
      ]),
      snapshots: [[root1, child1]],
      closeHandleFailureOnCall: 1,
      closeHandleError: 6,
    });
    expect(closeFailHarness.probe.terminatePinnedProcessTree(870, expected)).toEqual({
      status: 'terminated',
    });
    expect(closeFailHarness.openHandles.size).toBe(0);
    expect(closeFailHarness.log.warn).toHaveBeenCalledTimes(1);
    expect(closeFailHarness.log.warn).toHaveBeenCalledWith('win32 handle cleanup failed', {
      operation: 'terminatePinnedProcessTree',
      pid: 870,
      failedCount: 1,
      firstFailure: 'close-handle-failed-6',
    });

    const root2: FakeProc = { pid: 872, ppid: 1, creationTicks: 9000n, executablePath: exe, commandLine: cmd };
    const child2: FakeProc = { pid: 873, ppid: 872, creationTicks: 9010n };
    const closeThrowHarness = createPinnedTerminationHarness({
      procs: new Map([
        [872, root2],
        [873, child2],
      ]),
      snapshots: [[root2, child2]],
      closeHandleThrowOnCall: 1,
      closeHandleThrow: new Error('close ffi error', { cause: new Error('invalid handle') }),
    });
    expect(closeThrowHarness.probe.terminatePinnedProcessTree(872, expected)).toEqual({
      status: 'terminated',
    });
    expect(closeThrowHarness.openHandles.size).toBe(0);
    expect(closeThrowHarness.log.warn).toHaveBeenCalledTimes(1);
    expect(closeThrowHarness.log.warn).toHaveBeenCalledWith(
      'win32 handle cleanup failed',
      expect.objectContaining({
        operation: 'terminatePinnedProcessTree',
        pid: 872,
        failedCount: 1,
        firstFailure: expect.stringContaining('invalid handle'),
      }),
    );
  });
});

describe('createWindowsDriveRootLister native-first behavior', () => {
  it('uses native logical drives without spawning PowerShell when available', async () => {
    const run = vi.fn();
    const listDrives = createWindowsDriveRootLister({
      listNativeDrives: () => ['C:\\', 'D:\\'],
      run,
    });

    await expect(listDrives()).resolves.toEqual(['C:\\', 'D:\\']);
    expect(run).not.toHaveBeenCalled();
  });

  it('falls back to PowerShell when native drive listing returns null or throws', async () => {
    const run = vi.fn(async () => ({ stdout: 'C:\\\r\nE:\\\r\n', stderr: '' }));
    const listFromNull = createWindowsDriveRootLister({
      listNativeDrives: () => null,
      run,
    });
    await expect(listFromNull()).resolves.toEqual(['C:\\', 'E:\\']);
    expect(run).toHaveBeenCalledTimes(1);

    const listFromThrow = createWindowsDriveRootLister({
      listNativeDrives: () => {
        throw new Error('boom');
      },
      run,
    });
    await expect(listFromThrow()).resolves.toEqual(['C:\\', 'E:\\']);
    expect(run).toHaveBeenCalledTimes(2);
  });
});

describe.runIf(process.platform === 'win32')('win32NativeProbe live Windows verification', () => {
  it('enumerates logical drives and current Node process via native koffi Win32 APIs', () => {
    const drives = listWin32LogicalDriveRoots();
    expect(drives).not.toBeNull();
    expect(drives!.length).toBeGreaterThan(0);

    const rows = listWin32ProcessesNative({
      includeMemory: true,
      includeCommandLine: true,
      includeExecutablePath: true,
    });
    expect(rows).not.toBeNull();
    const self = rows!.find((row) => row.pid === process.pid);
    expect(self).toBeDefined();
    expect(self!.ppid).toBe(process.ppid);
    expect(self!.executableName.toLowerCase()).toContain('node');
    expect(self!.executablePath).toBeTruthy();
    expect(self!.commandLine).toBeTruthy();
    expect(self!.creationTimeTicks).toMatch(/^\d+$/);
    expect(self!.workingSetBytes).toBeGreaterThan(0);
    expect(self!.cpuTime100ns).not.toBeNull();

    const identity = readWin32ProcessIdentityNative(process.pid);
    expect(identity.status).toBe('ok');
    if (identity.status === 'ok') {
      expect(identity.creationTimeTicks).toBe(self!.creationTimeTicks);
      expect(identity.executablePath.toLowerCase()).toContain('node');
      expect(identity.commandLine.length).toBeGreaterThan(0);
    }
  });

  it('verifies and terminates a live child and grandchild process tree natively without PowerShell', async () => {
    const child = spawn(
      process.execPath,
      [
        '-e',
        [
          "const { spawn } = require('node:child_process');",
          "const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore' });",
          "process.stdout.write(String(grand.pid) + '\\n');",
          'setInterval(() => {}, 60000);',
        ].join(' '),
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const childExited = once(child, 'exit');
    let grandPid = 0;
    try {
      const [chunk] = await once(child.stdout, 'data');
      grandPid = Number.parseInt(String(chunk).trim(), 10);
      expect(grandPid).toBeGreaterThan(0);
      const pid = child.pid!;
      const probed = readWin32ProcessIdentityNative(pid);
      expect(probed.status).toBe('ok');
      if (probed.status !== 'ok') return;
      const expected = {
        start: probed.creationTimeTicks,
        executable: probed.executablePath,
        commandHash: createHash('sha256').update(probed.commandLine).digest('hex'),
      };

      expect(
        terminateWin32PinnedProcessTreeNative(pid, {
          ...expected,
          start: (BigInt(expected.start) - 1n).toString(),
        }),
      ).toEqual({ status: 'identity-mismatch' });
      expect(
        terminateWin32PinnedProcessTreeNative(pid, {
          ...expected,
          commandHash: '0'.repeat(64),
        }),
      ).toEqual({ status: 'identity-mismatch' });
      expect(child.exitCode).toBeNull();

      expect(
        terminateWin32PinnedProcessTreeNative(pid, {
          ...expected,
          executable: expected.executable.toUpperCase(),
        }),
      ).toEqual({ status: 'terminated' });
      await childExited;
      expect(readWin32ProcessIdentityNative(grandPid).status).not.toBe('ok');
    } finally {
      if (grandPid > 0) {
        try {
          process.kill(grandPid, 'SIGKILL');
        } catch {
        }
      }
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
      if (child.pid) await childExited;
      child.stdout.destroy();
    }
  });

  it('reads process launch info, creation time, and TCP loopback listeners via synthetic Win32 bindings', () => {
    let lastError = 0;
    let exited = false;
    let tcp4Calls = 0;
    const creationFileTime = 116_444_736_000_000_000n + 1_765_000_000_000n * 10_000n;
    const imagePath = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
    const commandLine = `"${imagePath}" --remote-debugging-port=18800 --user-data-dir=C:\\Data`;
    const encodeNetPort = (p: number) => ((p & 0xff) << 8) | ((p >> 8) & 0xff);

    const probe = createWin32NativeProbe({
      platform: 'win32',
      loadKoffi: () => ({
        sizeof: () => 8,
        load: (lib) => ({
          func: (sig) => {
            if (sig.includes('SetLastError')) return (code) => { lastError = Number(code); return 0; };
            if (sig.includes('GetLastError')) return () => lastError;
            if (sig.includes('OpenProcess')) return (_access, _inherit, pid) => {
              if (pid === 9999) { lastError = 87; return 0n; }
              if (pid === 8888) { lastError = 5; return 0n; }
              return 42n;
            };
            if (sig.includes('GetProcessTimes')) return (_h, creation) => {
              (creation as Buffer).writeBigUInt64LE(creationFileTime, 0);
              return 1;
            };
            if (sig.includes('WaitForSingleObject')) return () => (exited ? 0 : 258);
            if (sig.includes('ProcessIdToSessionId')) return (pid, out) => {
              (out as Buffer).writeUInt32LE(pid === process.pid ? 1 : 1, 0);
              return 1;
            };
            if (sig.includes('QueryFullProcessImageNameW')) return (_h, _flags, buf, sizeBuf) => {
              (buf as Buffer).write(imagePath, 0, 'utf16le');
              (sizeBuf as Buffer).writeUInt32LE(imagePath.length, 0);
              return 1;
            };
            if (lib === 'ntdll.dll') return (_h, _cls, buf) => {
              const layout = getWin32StructLayouts(8).unicodeString;
              const bytes = Buffer.from(commandLine, 'utf16le');
              (buf as Buffer).writeUInt16LE(bytes.length, layout.lengthOffset);
              (buf as Buffer).writeUInt16LE(bytes.length + 2, layout.maximumLengthOffset);
              (buf as Buffer).writeBigUInt64LE(0n, layout.bufferPointerOffset);
              bytes.copy(buf as Buffer, layout.size);
              return 0;
            };
            if (lib === 'iphlpapi.dll') return (buf, sizeBuf, _order, af) => {
              if (af === 2) {
                tcp4Calls += 1;
                if (tcp4Calls === 1) {
                  (sizeBuf as Buffer).writeUInt32LE((buf as Buffer).length + 128, 0);
                  return 122;
                }
                const b = buf as Buffer;
                b.writeUInt32LE(1, 0);
                b.writeUInt32LE(2, 4);
                b[8] = 127; b[9] = 0; b[10] = 0; b[11] = 1;
                b.writeUInt32LE(encodeNetPort(18800), 12);
                b.writeUInt32LE(4231, 24);
                return 0;
              }
              return 50;
            };
            return () => 1;
          },
        }),
      }),
    });

    expect(probe.listLoopbackTcpListenerPids(18800)).toEqual([4231]);
    expect(tcp4Calls).toBe(2);
    expect(probe.readProcessLaunchInfo(9999)).toEqual({ status: 'missing' });
    expect(probe.readProcessLaunchInfo(8888)).toEqual({ status: 'fallback' });
    expect(probe.readProcessLaunchInfo(4231)).toEqual({
      status: 'ok',
      createdAtMs: 1_765_000_000_000,
      executablePath: imagePath,
      commandLine,
      sessionId: 1,
      currentSessionId: 1,
    });
    expect(probe.readProcessCreationTimeMs(4231)).toEqual({
      status: 'ok',
      createdAtMs: 1_765_000_000_000,
    });
    exited = true;
    expect(probe.readProcessLaunchInfo(4231)).toEqual({ status: 'missing' });
    expect(probe.readProcessCreationTimeMs(4231)).toEqual({ status: 'missing' });
  });

  it.runIf(process.platform === 'win32')(
    'verifies native loopback TCP listener and launch info probes live on Windows',
    async () => {
      const server4 = createServer();
      const server6 = createServer();
      try {
        server4.listen(0, '127.0.0.1');
        await once(server4, 'listening');
        const port4 = (server4.address() as AddressInfo).port;
        expect(listWin32LoopbackTcpListenerPidsNative(port4)).toEqual([process.pid]);

        server6.listen(0, '::1');
        await once(server6, 'listening');
        const port6 = (server6.address() as AddressInfo).port;
        expect(listWin32LoopbackTcpListenerPidsNative(port6)).toEqual([process.pid]);

        const info = readWin32ProcessLaunchInfoNative(process.pid);
        expect(info.status).toBe('ok');
        if (info.status === 'ok') {
          expect(info.sessionId).toBe(info.currentSessionId);
          expect(info.createdAtMs).toBeGreaterThan(0);
          expect(info.executablePath.toLowerCase()).toContain('node');
        }
        const created = readWin32ProcessCreationTimeMsNative(process.pid);
        expect(created).toEqual(
          info.status === 'ok' ? { status: 'ok', createdAtMs: info.createdAtMs } : expect.anything(),
        );
      } finally {
        await Promise.all([
          new Promise<void>((resolve) => server4.close(() => resolve())),
          new Promise<void>((resolve) => server6.close(() => resolve())),
        ]);
      }
    },
  );
});

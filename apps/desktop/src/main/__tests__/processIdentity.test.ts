import { afterEach, describe, expect, it, vi } from 'vitest';

const execFileMock = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', () => ({
  execFile: execFileMock,
}));

import {
  createWindowsNativeProcessIdentityProbe,
  readProcessIdentities,
  readProcessStartTimes,
  setWindowsNativeProcessIdentityProbeForTest,
  type ProcessIdentityKoffiBinding,
} from '../processIdentity.js';

const originalPlatform = process.platform;
const WINDOWS_EPOCH_OFFSET_100NS = 116_444_736_000_000_000n;

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true,
  });
}

function createFakeBinding(options: {
  processes: Record<
    number,
    | { startedAtMs: number; imagePath: string; retryBufferOnce?: boolean }
    | { openError: number }
    | { timesError?: number; imageError?: number; startedAtMs?: number; imagePath?: string }
  >;
}): { binding: ProcessIdentityKoffiBinding; closedHandles: Array<number | bigint> } {
  const closedHandles: Array<number | bigint> = [];
  const handleMap = new Map<number, number>();
  let nextHandle = 500;
  let lastError = 0;
  const retriedPids = new Set<number>();

  const funcs: Record<string, (...args: unknown[]) => number | bigint> = {
    'intptr_t OpenProcess(uint32_t, int, uint32_t)': (_access, _inherit, pid) => {
      const entry = options.processes[Number(pid)];
      if (!entry) {
        lastError = 87;
        return 0;
      }
      if ('openError' in entry) {
        lastError = entry.openError;
        return 0;
      }
      const handle = nextHandle++;
      handleMap.set(handle, Number(pid));
      return handle;
    },
    'int GetProcessTimes(intptr_t, void *, void *, void *, void *)': (handle, creationBuf) => {
      const pid = handleMap.get(Number(handle));
      const entry = pid === undefined ? undefined : options.processes[pid];
      if (!entry || 'openError' in entry) {
        lastError = 6;
        return 0;
      }
      if ('timesError' in entry && entry.timesError) {
        lastError = entry.timesError;
        return 0;
      }
      const startedAtMs = entry.startedAtMs ?? 0;
      const ticks = BigInt(startedAtMs) * 10_000n + WINDOWS_EPOCH_OFFSET_100NS;
      (creationBuf as Buffer).writeBigUInt64LE(ticks, 0);
      return 1;
    },
    'int QueryFullProcessImageNameW(intptr_t, uint32_t, void *, void *)': (
      handle,
      _flags,
      buf,
      lenBuf,
    ) => {
      const pid = handleMap.get(Number(handle));
      const entry = pid === undefined ? undefined : options.processes[pid];
      if (!entry || 'openError' in entry) {
        lastError = 6;
        return 0;
      }
      if ('imageError' in entry && entry.imageError) {
        lastError = entry.imageError;
        return 0;
      }
      const imagePath = entry.imagePath ?? '';
      if ('retryBufferOnce' in entry && entry.retryBufferOnce && pid !== undefined && !retriedPids.has(pid)) {
        retriedPids.add(pid);
        lastError = 122;
        return 0;
      }
      const cap = (lenBuf as Buffer).readUInt32LE(0);
      if (imagePath.length >= cap) {
        lastError = 122;
        return 0;
      }
      (buf as Buffer).write(imagePath, 0, 'utf16le');
      (lenBuf as Buffer).writeUInt32LE(imagePath.length, 0);
      return 1;
    },
    'uint32_t GetLastError()': () => lastError,
    'int CloseHandle(intptr_t)': (handle) => {
      closedHandles.push(handle as number | bigint);
      return 1;
    },
  };

  const lib = {
    func: (sig: string) => {
      const fn = funcs[sig];
      if (!fn) throw new Error(`Unexpected Win32 signature: ${sig}`);
      return fn;
    },
  };

  return {
    binding: { load: () => lib },
    closedHandles,
  };
}

describe('processIdentity native Windows probe and fallback', () => {
  afterEach(() => {
    setPlatform(originalPlatform);
    setWindowsNativeProcessIdentityProbeForTest(undefined);
    execFileMock.mockReset();
  });

  it('reads creation times and executable paths natively with buffer resize and handle cleanup', () => {
    const startedAtMs = Date.parse('2026-12-12T01:30:00.125Z');
    const fake = createFakeBinding({
      processes: {
        101: {
          startedAtMs,
          imagePath: 'C:\\Program Files\\Cindy\\Cindy.exe',
          retryBufferOnce: true,
        },
        102: { openError: 87 },
        103: { openError: 5 },
        104: { startedAtMs, imageError: 5 },
      },
    });
    const probe = createWindowsNativeProcessIdentityProbe(fake.binding);

    const identities = probe.readIdentities([101, 102, 103, 104]);
    expect(identities.identities.get(101)).toEqual({
      startedAtMs,
      command: 'C:\\Program Files\\Cindy\\Cindy.exe',
    });
    expect(identities.identities.has(102)).toBe(false);
    expect(identities.fallbackPids).toEqual([103, 104]);
    expect(fake.closedHandles).toEqual([500, 501]);

    const startTimes = probe.readStartTimes([101, 102, 103]);
    expect(startTimes.startTimes.get(101)).toBe(startedAtMs);
    expect(startTimes.startTimes.has(102)).toBe(false);
    expect(startTimes.fallbackPids).toEqual([103]);
  });

  it('resolves readProcessIdentities and readProcessStartTimes natively without spawning powershell', async () => {
    setPlatform('win32');
    const startedAtMs = Date.parse('2026-12-12T02:00:00.500Z');
    const fake = createFakeBinding({
      processes: {
        201: { startedAtMs, imagePath: 'C:\\tools\\node.exe' },
        202: { openError: 87 },
      },
    });
    setWindowsNativeProcessIdentityProbeForTest(createWindowsNativeProcessIdentityProbe(fake.binding));

    const identities = await readProcessIdentities([201, 201, 202, 0, -5, 1.5]);
    expect(identities.get(201)).toEqual({ startedAtMs, command: 'C:\\tools\\node.exe' });
    expect(identities.size).toBe(1);

    const times = await readProcessStartTimes([201, 202], { timeoutMs: 1_500 });
    expect(times.get(201)).toBe(startedAtMs);
    expect(times.size).toBe(1);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it('falls back to powershell only for access-denied PIDs and merges with native results', async () => {
    setPlatform('win32');
    const t1 = Date.parse('2026-12-12T02:00:00.000Z');
    const t2 = Date.parse('2026-12-12T02:05:00.000Z');
    const fake = createFakeBinding({
      processes: {
        301: { startedAtMs: t1, imagePath: 'C:\\app\\cindy.exe' },
        302: { openError: 5 },
      },
    });
    setWindowsNativeProcessIdentityProbeForTest(createWindowsNativeProcessIdentityProbe(fake.binding));
    execFileMock.mockImplementation((_file: string, args: string[], _opts: unknown, cb: Function) => {
      const cmd = args.at(-1) ?? '';
      if (cmd.includes('Get-Process')) {
        cb(null, JSON.stringify({ pid: 302, startedAt: new Date(t2).toISOString(), command: 'elevated.exe' }));
      } else {
        cb(null, JSON.stringify([{ pid: 302, startedAt: new Date(t2).toISOString() }]));
      }
    });

    const identities = await readProcessIdentities([301, 302]);
    expect(identities.get(301)).toEqual({ startedAtMs: t1, command: 'C:\\app\\cindy.exe' });
    expect(identities.get(302)).toEqual({ startedAtMs: t2, command: 'elevated.exe' });
    expect(execFileMock).toHaveBeenCalledTimes(1);
    expect((execFileMock.mock.calls[0]?.[1] as string[]).at(-1)).toContain('$ids = @(302)');

    const times = await readProcessStartTimes([301, 302], { timeoutMs: 2_000 });
    expect(times.get(301)).toBe(t1);
    expect(times.get(302)).toBe(t2);
    expect(execFileMock).toHaveBeenCalledTimes(2);
    expect((execFileMock.mock.calls[1]?.[1] as string[]).at(-1)).toContain('ProcessId=302');
  });

  it('falls back cleanly to powershell when native probe is unavailable', async () => {
    setPlatform('win32');
    setWindowsNativeProcessIdentityProbeForTest(null);
    const t1 = Date.parse('2026-12-12T03:00:00.000Z');
    execFileMock.mockImplementation((_file: string, _args: string[], _opts: unknown, cb: Function) => {
      cb(null, JSON.stringify({ pid: 401, startedAt: new Date(t1).toISOString(), command: 'C:\\app\\cindy.exe' }));
    });

    const identities = await readProcessIdentities([401]);
    expect(identities.get(401)).toEqual({ startedAtMs: t1, command: 'C:\\app\\cindy.exe' });
    expect(execFileMock).toHaveBeenCalledTimes(1);
  });

  if (originalPlatform === 'win32') {
    it('probes current process identity and start time via real koffi without spawning powershell', async () => {
      setWindowsNativeProcessIdentityProbeForTest(undefined);
      execFileMock.mockImplementation(() => {
        throw new Error('powershell fallback must not run for current process');
      });

      const identities = await readProcessIdentities([process.pid]);
      const self = identities.get(process.pid);
      expect(self).toBeDefined();
      expect(self?.startedAtMs).toBeGreaterThan(0);
      expect(self?.command.toLowerCase()).toBe(process.execPath.toLowerCase());

      const startTimes = await readProcessStartTimes([process.pid], { timeoutMs: 1_500 });
      expect(startTimes.get(process.pid)).toBe(self?.startedAtMs);
      expect(execFileMock).not.toHaveBeenCalled();
    });
  }
});

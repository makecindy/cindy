import fs, { mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  userData: '',
  version: '',
  fatal: null as null | ((reason: string) => void),
  handlers: new Map<string, (event: object, value?: unknown) => Promise<unknown>>(),
  send: vi.fn(),
  claimAll: vi.fn(),
  releaseClaimed: vi.fn(),
  resolveClaimed: vi.fn(),
  clearAll: vi.fn(),
  nullRead: false,
  settingsReads: 0,
  gateReads: [] as number[],
}));

vi.mock('electron', () => ({
  app: { getPath: () => mocks.userData, getVersion: () => mocks.version, getLocale: () => 'en' },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: {
    handle: (channel: string, fn: (event: object, value?: unknown) => Promise<unknown>) =>
      mocks.handlers.set(channel, fn),
  },
  net: { isOnline: () => true },
}));
vi.mock('../../utils/readBoundedFile.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/readBoundedFile.js')>();
  return {
    ...actual,
    readBoundedFileNoFollowSync: (...args: Parameters<typeof actual.readBoundedFileNoFollowSync>) => {
      if (String(args[0]).endsWith('log-upload-settings.json')) mocks.settingsReads += 1;
      if (!mocks.nullRead) return actual.readBoundedFileNoFollowSync(...args);
      mocks.nullRead = false;
      return null;
    },
  };
});
vi.mock('../../authManager', () => ({ getAuthState: () => ({}), getDeviceId: () => 'device' }));
vi.mock('../consentGate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../consentGate')>();
  return {
    ...actual,
    evaluateGate: (...args: Parameters<typeof actual.evaluateGate>) => {
      const before = mocks.settingsReads;
      const verdict = actual.evaluateGate(...args);
      if (args[1] !== 'manual') mocks.gateReads.push(mocks.settingsReads - before);
      return verdict;
    },
  };
});
vi.mock('../../analytics-settings-store', () => ({
  isAnalyticsConsentRecordReadable: () => true,
  readAnalyticsConsentFromDisk: async () => true,
  readAnalyticsSettings: () => ({ privacyConsentAccepted: true }),
  refreshAnalyticsSettingsFromDisk: () => {},
}));
vi.mock('../../lifecycle', () => ({
  isFatalShutdownReason: vi.fn(),
  onFatalShutdown: (fn: (reason: string) => void) => {
    mocks.fatal = fn;
  },
  onQuit: vi.fn(),
}));
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
  getLogDir: () => 'mock-logs',
}));
vi.mock('../../startup-diagnostics', () => ({ getPreviousRunReports: () => [] }));
vi.mock('../../maker-host/outbound-fetch.desktop', () => ({ outboundFetch: vi.fn() }));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: () => {} }));
vi.mock('../../appSessionState', () => ({ activeOwnerScopeKey: vi.fn() }));
vi.mock('../../performance-trace/upload', () => ({ submitPerformanceReport: vi.fn() }));
vi.mock('../collectRuntime', () => ({
  collectLogsFromDisk: async () => ({
    records: [{ ts: '2026-12-01T12:00:00.000Z', level: 'INFO', src: 'main', scope: 'lifecycle', msg: 'sample' }],
    coveredAnchors: [],
    stats: {},
  }),
}));
vi.mock('../logSink', () => ({ sendLogs: mocks.send }));
vi.mock('../logUploadTarget', () => ({ resolveLogUploadTarget: () => ({}) }));
vi.mock('../pendingMarkers', () => ({
  PendingMarkerStore: class {
    write() {
      return { token: 'token' };
    }
    claimAll = mocks.claimAll;
    releaseClaimed = mocks.releaseClaimed;
    resolveClaimed = mocks.resolveClaimed;
    clearAll = mocks.clearAll;
    countPending() {
      return 0;
    }
  },
}));

import { initLogUploadService, scheduleStartupBackfill } from '../index';
import {
  __testing as storeTesting,
  getLogUploadSettingsStore,
  isCrashAutoUploadEnabled,
  readCrashAutoUploadDisplayState,
  setCrashAutoUploadEnabled,
} from '../logUploadSettingsStore';
import { resetThrottleForTests } from '../uploadRunner';

const OFF = JSON.stringify({ crashAutoUploadEnabled: false });
const ON = JSON.stringify({ crashAutoUploadEnabled: true });
const file = () => join(mocks.userData, 'log-upload-settings.json');

async function fatalCrash(): Promise<boolean> {
  const before = mocks.send.mock.calls.length;
  resetThrottleForTests();
  mocks.fatal!('test');
  await vi.advanceTimersByTimeAsync(10);
  return mocks.send.mock.calls.length > before;
}

async function startupBackfill(): Promise<boolean> {
  const before = mocks.send.mock.calls.length;
  resetThrottleForTests();
  scheduleStartupBackfill();
  await vi.advanceTimersByTimeAsync(60_000);
  return mocks.send.mock.calls.length > before;
}

type Fs = 'statSync' | 'lstatSync' | 'openSync' | 'readFileSync' | 'readSync';

function failSettingsIo(names: Fs[], options: { at?: number; times?: number; before?: () => void } = {}) {
  const { at = 1, times = 1 } = options;
  let seen = 0;
  let fd: number | undefined;
  const realOpen = fs.openSync;
  for (const name of new Set<Fs>([...names, 'openSync'])) {
    const real = fs[name] as (...args: unknown[]) => unknown;
    vi.spyOn(fs, name).mockImplementation(((target: unknown, ...rest: unknown[]) => {
      const ours = name === 'readSync' ? target === fd : target === file();
      if (ours && names.includes(name)) {
        seen += 1;
        if (seen >= at && seen < at + times) {
          options.before?.();
          throw Object.assign(new Error('EMFILE'), { code: 'EMFILE' });
        }
      }
      const result = real(target, ...rest);
      if (ours && real === realOpen) fd = result as number;
      return result;
    }) as never);
  }
}

beforeAll(initLogUploadService);
beforeEach(() => {
  vi.useFakeTimers();
  mocks.userData = mkdtempSync(join(tmpdir(), 'log-upload-read-failure-'));
  mocks.version = '0.2.0-beta.1';
  mocks.nullRead = false;
  storeTesting.resetProbe();
  getLogUploadSettingsStore().invalidateIfChanged();
  for (const mock of [mocks.send, mocks.releaseClaimed, mocks.resolveClaimed, mocks.clearAll, mocks.claimAll]) {
    mock.mockReset();
  }
  mocks.send.mockResolvedValue({ ok: true, records: 1, batches: 1 });
  mocks.claimAll.mockReturnValue([{ marker: { crashAtMs: 1, kind: 'crash', token: 'token' } }]);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  rmSync(mocks.userData, { recursive: true, force: true });
});

const unreadableRecords: [string, () => void][] = [
  ['corrupt content', () => writeFileSync(file(), '{corrupt')],
  ['an oversized file', () => writeFileSync(file(), JSON.stringify({ pad: 'x'.repeat(70_000) }))],
  ['a directory', () => fs.mkdirSync(file())],
];
if (process.platform !== 'win32') {
  unreadableRecords.push([
    'a symbolic link',
    () => {
      writeFileSync(`${file()}.target`, ON);
      symlinkSync(`${file()}.target`, file());
    },
  ]);
}

describe.each([
  ['fatal shutdown', fatalCrash, [1, 2]],
  ['startup backfill', startupBackfill, [1]],
] as const)('crash auto-upload through %s when the settings file cannot be read', (_name, crash, gateReads) => {
  it.each([
    ['the first store read', ['readFileSync'], false],
    ['a stat and the read after it with a warm cache', ['statSync', 'readFileSync'], true],
  ] as const)('never uploads an opted-out user when %s fails', async (_case, names, warm) => {
    writeFileSync(file(), OFF);
    if (warm) getLogUploadSettingsStore().read();
    failSettingsIo([...names], { times: names.length });

    expect([await crash(), await crash()]).toEqual([false, false]);
  });

  it.each([1, 2, 3, 4, 5, 6])('never uploads an opted-out user when settings access %i fails once', async (at) => {
    writeFileSync(file(), OFF);
    failSettingsIo(['statSync', 'lstatSync', 'openSync', 'readFileSync'], { at });

    expect([await crash(), await crash()]).toEqual([false, false]);
  });

  it.each([...gateReads])('keeps pending markers when gate read %i fails, then uploads once readable', async (at) => {
    writeFileSync(file(), ON);
    failSettingsIo(['openSync'], { at });

    const first = await crash();

    expect(first).toBe(false);
    expect(mocks.clearAll).not.toHaveBeenCalled();
    expect(mocks.resolveClaimed).not.toHaveBeenCalled();
    expect(await crash()).toBe(true);
  });

  it('never uploads an opted-out user while the file stays unreadable', async () => {
    writeFileSync(file(), OFF);
    failSettingsIo(['openSync', 'readFileSync'], { times: Infinity });

    expect([await crash(), await crash()]).toEqual([false, false]);
    expect(mocks.clearAll).not.toHaveBeenCalled();
  });

  it('keeps an opt-out after a readable run, a read failure and recovery', async () => {
    writeFileSync(file(), OFF);
    expect(await crash()).toBe(false);
    failSettingsIo(['openSync', 'readFileSync'], { times: 2 });

    expect([await crash(), await crash(), await crash()]).toEqual([false, false, false]);
  });

  it('follows the channel default when there is no settings file', async () => {
    expect(await crash()).toBe(true);
    mocks.version = '0.2.0';
    expect(await crash()).toBe(false);
  });

  it('follows the channel default when a read fails for a settings file that never existed', async () => {
    failSettingsIo(['lstatSync'], { times: 1 });

    await crash();

    expect(await crash()).toBe(true);
  });

  it('follows the channel default for a record that only has unknown keys', async () => {
    writeFileSync(file(), JSON.stringify({ futureKey: 1 }));

    expect(await crash()).toBe(true);
  });

  it.each(['openSync', 'readSync'] as const)(
    'stays blocked when the record disappears while %s fails',
    async (name) => {
      writeFileSync(file(), OFF);
      failSettingsIo([name], { before: () => unlinkSync(file()) });

      expect([await crash(), await crash()]).toEqual([false, false]);
    },
  );

  it('stays blocked when the record disappears during a read that returns nothing', async () => {
    writeFileSync(file(), OFF);
    mocks.nullRead = true;
    const lstat = fs.lstatSync;
    let calls = 0;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((target: unknown, options?: unknown) => {
      if (target === file() && ++calls === 2) unlinkSync(file());
      return (lstat as (...args: unknown[]) => unknown)(target, options);
    }) as never);

    expect([await crash(), await crash()]).toEqual([false, false]);
  });

  it('stays blocked when a record that was read, then failed, is removed', async () => {
    writeFileSync(file(), ON);
    expect(await crash()).toBe(true);
    failSettingsIo(['openSync']);
    expect(await crash()).toBe(false);
    unlinkSync(file());

    expect(await crash()).toBe(false);
  });

  it('stays blocked when a known record disappears as its existence check fails', async () => {
    writeFileSync(file(), ON);
    expect(await crash()).toBe(true);
    failSettingsIo(['lstatSync'], { before: () => unlinkSync(file()) });

    expect([await crash(), await crash()]).toEqual([false, false]);
  });

  it('recovers a record that turned corrupt after a readable run once it is repaired', async () => {
    writeFileSync(file(), ON);
    expect(await crash()).toBe(true);
    writeFileSync(file(), '{corrupt');
    expect(await crash()).toBe(false);
    writeFileSync(file(), ON);

    expect(await crash()).toBe(true);
  });

  it('stays blocked when a record that turned corrupt after a readable run is removed', async () => {
    writeFileSync(file(), ON);
    expect(await crash()).toBe(true);
    writeFileSync(file(), '{corrupt');
    expect(await crash()).toBe(false);
    unlinkSync(file());

    expect(await crash()).toBe(false);
  });

  it('stays blocked when a record created later fails to read and is removed', async () => {
    mocks.version = '0.2.0';
    expect(await crash()).toBe(false);
    mocks.version = '0.2.0-beta.1';
    writeFileSync(file(), ON);
    failSettingsIo(['openSync']);
    expect(await crash()).toBe(false);
    unlinkSync(file());

    expect(await crash()).toBe(false);
  });

  it('recovers a valid record after an unreadable result without an error code', async () => {
    writeFileSync(file(), ON);
    mocks.nullRead = true;

    expect([await crash(), await crash()]).toEqual([false, true]);
  });

  it.each(unreadableRecords)('stays blocked until restart after first seeing %s', async (_kind, create) => {
    create();
    expect(await crash()).toBe(false);
    rmSync(file(), { recursive: true, force: true });
    expect(await crash()).toBe(false);
    writeFileSync(file(), ON);
    expect(await crash()).toBe(false);
    storeTesting.resetProbe();
    expect(await crash()).toBe(true);
  });
});

describe('recovering from an unreadable record', () => {
  const set = (enabled: boolean) => mocks.handlers.get('log-upload:set-crash-auto')!({}, enabled);
  const reset = () => mocks.handlers.get('log-upload:reset-crash-auto')!({});

  it('unblocks after the settings page writes', async () => {
    writeFileSync(file(), '{corrupt');
    expect(await fatalCrash()).toBe(false);

    await set(true);

    expect(await fatalCrash()).toBe(true);
  });

  it.each([
    ['settings page reset', reset],
    ['shared store reset', async () => getLogUploadSettingsStore().reset()],
  ])('follows the channel default again after an explicit %s', async (_name, clear) => {
    writeFileSync(file(), OFF);
    failSettingsIo(['openSync']);
    expect(await fatalCrash()).toBe(false);

    await clear();

    expect(await fatalCrash()).toBe(true);
  });

  it('unblocks after a write through the shared store', async () => {
    writeFileSync(file(), '{corrupt');
    expect(await fatalCrash()).toBe(false);

    await getLogUploadSettingsStore().writePatchAtomic({ crashAutoUploadEnabled: true });

    expect(await fatalCrash()).toBe(true);
  });

  it('stays blocked when the write fails', async () => {
    writeFileSync(file(), '{corrupt');
    expect(await fatalCrash()).toBe(false);
    vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw Object.assign(new Error('EIO'), { code: 'EIO' });
    });

    await expect(set(true)).rejects.toThrow('[INTERNAL]');
    vi.restoreAllMocks();
    writeFileSync(file(), ON);

    expect(await fatalCrash()).toBe(false);
  });

  it('shows the switch as off while unreadable instead of claiming a choice', () => {
    writeFileSync(file(), ON);
    failSettingsIo(['openSync'], { times: Infinity });

    expect(readCrashAutoUploadDisplayState({ enabled: true, source: 'beta' })).toEqual({ enabled: false, customized: false });
    expect(() => isCrashAutoUploadEnabled({ enabled: true, source: 'beta' })).toThrow('unreadable');
    expect(() => isCrashAutoUploadEnabled()).toThrow('unreadable');
  });
});

describe('settings record reads and write failures', () => {
  const set = (enabled: boolean) => mocks.handlers.get('log-upload:set-crash-auto')!({}, enabled);
  const reset = () => mocks.handlers.get('log-upload:reset-crash-auto')!({});
  const reads = (run: () => void): number => {
    const before = mocks.settingsReads;
    run();
    return mocks.settingsReads - before;
  };

  it('reads the record once for each gate evaluation', async () => {
    writeFileSync(file(), ON);
    mocks.gateReads.length = 0;

    expect(await fatalCrash()).toBe(true);

    expect(mocks.gateReads).toEqual([1, 1]);
  });

  it('reads the record once for the settings page display', async () => {
    writeFileSync(file(), ON);
    isCrashAutoUploadEnabled();
    const get = mocks.handlers.get('log-upload:settings-get')!;
    const before = mocks.settingsReads;

    await get({});

    expect(mocks.settingsReads - before).toBe(1);
  });

  it('does not probe again before a write when the record was already seen', () => {
    writeFileSync(file(), ON);
    isCrashAutoUploadEnabled();

    expect(reads(() => void setCrashAutoUploadEnabled(false))).toBe(0);
    expect(isCrashAutoUploadEnabled()).toBe(false);
  });

  it('reports the stored choice and the channel default in one display state', () => {
    expect(readCrashAutoUploadDisplayState({ enabled: true, source: 'beta' })).toEqual({ enabled: true, customized: false });
    writeFileSync(file(), OFF);
    expect(readCrashAutoUploadDisplayState({ enabled: true, source: 'beta' })).toEqual({ enabled: false, customized: true });
  });

  it.each([
    ['turning the switch on', () => set(true)],
    ['turning the switch off', () => set(false)],
    ['settings page reset', () => reset()],
  ])('stays blocked when %s fails on a just-corrupted record that is then removed', async (_name, write) => {
    writeFileSync(file(), OFF);
    expect(await fatalCrash()).toBe(false);
    writeFileSync(file(), '{corrupt');
    for (const name of ['renameSync', 'unlinkSync'] as const) {
      vi.spyOn(fs, name).mockImplementation(() => {
        throw Object.assign(new Error('EIO'), { code: 'EIO' });
      });
    }

    await expect(write()).rejects.toThrow('[INTERNAL]');
    vi.restoreAllMocks();
    unlinkSync(file());

    expect(await fatalCrash()).toBe(false);
    expect(mocks.clearAll).not.toHaveBeenCalled();
  });

  it('keeps the newest stored choice when a write fails after the record was replaced', async () => {
    writeFileSync(file(), ON);
    expect(await fatalCrash()).toBe(true);
    writeFileSync(file(), OFF);
    vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw Object.assign(new Error('EIO'), { code: 'EIO' });
    });

    await expect(set(true)).rejects.toThrow('[INTERNAL]');
    vi.restoreAllMocks();

    expect(await fatalCrash()).toBe(false);
  });
});

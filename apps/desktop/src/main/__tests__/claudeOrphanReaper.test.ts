import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

const logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
};

type ExecFileSyncMock = ReturnType<typeof vi.fn>;
type SpawnSyncMock = ReturnType<typeof vi.fn>;

const originalPlatform = process.platform;
const CINDY_STARTED = '639000000100000000';
const BEFORE_CINDY = '639000000000000000';
const AFTER_CINDY = '639000000200000000';
const MANAGED_CLAUDE = 'C:\\Users\\me\\AppData\\Roaming\\CindyGlobal\\claude-code\\claude.exe';
const USER_CLAUDE = 'C:\\Users\\me\\.local\\bin\\claude.exe';

const COMMAND_HASH = 'c'.repeat(64);
const WINDOWS_TIMES = `${AFTER_CINDY}|${CINDY_STARTED}|${AFTER_CINDY}|${MANAGED_CLAUDE}|${COMMAND_HASH}`;
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const pinnedKill = vi.fn((_pid: number, _identity: { start: string }) => ({ status: 'terminated' }));

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true,
  });
}

function restorePlatform(): void {
  Object.defineProperty(process, 'platform', {
    value: originalPlatform,
    configurable: true,
  });
}

async function importReaper(options: {
  platform: NodeJS.Platform;
  execFile?: ReturnType<typeof vi.fn>;
  execFileSync?: ExecFileSyncMock;
  spawnSync?: SpawnSyncMock;
  nativeScanner?:
    | (() => Array<{ pid: number; ppid: number; cmdLine: string; commandHash?: string; executablePath?: string; creationTimeTicks?: string | null }> | null)
    | 'default';
  nativePinnedKill?: (pid: number, identity: { start: string; executable: string; commandHash: string }) => unknown;
  currentProcessTicks?: string | null;
}) {
  vi.resetModules();
  pinnedKill.mockClear();
  setPlatform(options.platform);
  vi.doMock('../logger', () => ({
    createLogger: () => logger,
  }));
  vi.doMock('node:child_process', () => ({
    execFile: options.execFile ?? vi.fn(),
    execFileSync: options.execFileSync ?? vi.fn(),
    spawnSync: options.spawnSync ?? vi.fn(),
  }));
  vi.doMock('../utils/win32NativeProbe.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../utils/win32NativeProbe.js')>();
    return {
      ...actual,
      readWin32ProcessIdentityNative: () =>
        options.currentProcessTicks
          ? {
              status: 'ok',
              creationTimeTicks: options.currentProcessTicks,
              executablePath: 'Cindy.exe',
              commandLine: 'Cindy.exe',
            }
          : { status: 'fallback' },
      terminateWin32PinnedProcessTreeNative: options.nativePinnedKill ?? pinnedKill,
    };
  });
  const mod = await import('../claude-orphan-reaper');
  if (options.nativeScanner === 'default') {
    mod.setWindowsNativeClaudeScannerForTest(null);
  } else {
    mod.setWindowsNativeClaudeScannerForTest(options.nativeScanner ?? (() => null));
  }
  return mod;
}

describe('reapClaudeOrphansSync', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('../logger');
    vi.doUnmock('node:child_process');
    vi.doUnmock('../utils/win32NativeProbe.js');
    restorePlatform();
    logger.debug.mockReset();
    logger.info.mockReset();
    logger.warn.mockReset();
  });

  it('kills current main-process children and historical same-region orphans', async () => {
    const selfChildPid = 111;
    const historicalPid = 222;
    const livePeerPid = 333;
    const externalPid = 444;
    const execFileSync = vi.fn(() => {
      return [
        `${selfChildPid}|${process.pid}|${WINDOWS_TIMES}|C:\\tools\\claude.exe`,
        `${historicalPid}|99999|${WINDOWS_TIMES}|C:\\Users\\me\\AppData\\Roaming\\CindyGlobal\\claude-code\\claude.exe`,
        `${livePeerPid}|88888|${WINDOWS_TIMES}|C:\\Users\\me\\AppData\\Roaming\\CindyGlobal\\claude-code\\claude.exe`,
        `${externalPid}|77777|${WINDOWS_TIMES}|C:\\Users\\me\\.local\\bin\\claude.exe`,
      ].join('\n');
    });
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
      if (pid === 99999 || pid === 77777) {
        const err = new Error('missing') as NodeJS.ErrnoException;
        err.code = 'ESRCH';
        throw err;
      }
      return true;
    }) as typeof process.kill);
    const { reapClaudeOrphansSync } = await importReaper({ platform: 'win32', execFileSync });

    const result = reapClaudeOrphansSync();

    expect(result.scannedTotal).toBe(4);
    expect(result.killedSelfSpawned).toBe(1);
    expect(result.killedHistoricalOrphans).toBe(1);
    expect(killSpy).toHaveBeenCalledWith(99999, 0);
    expect(killSpy).toHaveBeenCalledWith(88888, 0);
    expect(pinnedKill.mock.calls.map(([pid]) => pid)).toEqual([selfChildPid, historicalPid]);
    expect(execFileSync).toHaveBeenCalledOnce();
  });

  it('kills historical orphans launched from a registered custom managed engine root', async () => {
    const historicalPid = 222;
    const engine = 'D:\\Cindy Engines\\claude-code\\2.1.219\\claude.exe';
    const execFileSync = vi.fn(() =>
      [historicalPid, 99999, AFTER_CINDY, CINDY_STARTED, AFTER_CINDY, engine, COMMAND_HASH, `${engine} --setting-sources user`].join('|'),
    );
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
      if (pid === 99999) {
        const err = new Error('missing') as NodeJS.ErrnoException;
        err.code = 'ESRCH';
        throw err;
      }
      return true;
    }) as typeof process.kill);
    const { registerClaudeEngineRootMarkers, reapClaudeOrphansSync } = await importReaper({ platform: 'win32', execFileSync });
    registerClaudeEngineRootMarkers('D:\\Cindy Engines');

    const result = reapClaudeOrphansSync();

    expect(result.killedHistoricalOrphans).toBe(1);
    expect(killSpy).toHaveBeenCalledWith(99999, 0);
    expect(pinnedKill).toHaveBeenCalledExactlyOnceWith(historicalPid, {
      start: AFTER_CINDY, executable: engine, commandHash: COMMAND_HASH,
    });
  });

  it('treats PPID <= 4 as dead and PPID === process.pid as alive without probing', async () => {
    const systemOrphanPid = 555;
    const selfChildPid = 666;
    const execFileSync = vi.fn(() => {
      return [
        `${systemOrphanPid}|4|${WINDOWS_TIMES}|C:\\Users\\me\\AppData\\Roaming\\CindyGlobal\\claude-code\\claude.exe`,
        `${selfChildPid}|${process.pid}|${WINDOWS_TIMES}|C:\\Users\\me\\AppData\\Roaming\\CindyGlobal\\claude-code\\claude.exe`,
      ].join('\n');
    });
    const killSpy = vi.spyOn(process, 'kill').mockImplementation((() => true) as typeof process.kill);
    const { reapClaudeOrphansSync } = await importReaper({ platform: 'win32', execFileSync });

    const result = reapClaudeOrphansSync();

    expect(result.killedHistoricalOrphans).toBe(1);
    expect(result.killedSelfSpawned).toBe(1);
    expect(killSpy).not.toHaveBeenCalled();
  });

  it('matches all current Global Claude binary path marker shapes', async () => {
    const pids = [701, 702, 703];
    const execFileSync = vi.fn(() => {
      return [
        `${pids[0]}|4|${WINDOWS_TIMES}|C:\\Users\\me\\AppData\\Roaming\\CindyGlobal\\claude-code\\claude.exe`,
        `${pids[1]}|4|${WINDOWS_TIMES}|C:/Users/me/AppData/Roaming/CindyGlobal/claude-code/claude.exe`,
        `${pids[2]}|4|${WINDOWS_TIMES}|/Users/me/Library/Application Support/CindyGlobal/claude-code/claude`,
      ].join('\n');
    });
    const { reapClaudeOrphansSync } = await importReaper({ platform: 'win32', execFileSync });

    const result = reapClaudeOrphansSync();

    expect(result.killedHistoricalOrphans).toBe(3);
    expect(pinnedKill.mock.calls.map(([pid]) => pid)).toEqual(pids);
  });

  it('does not claim historical CN xdt-maker processes from a Global build', async () => {
    const cnHistoricalPid = 704;
    const execFileSync = vi.fn(() => {
      return `${cnHistoricalPid}|4|${WINDOWS_TIMES}|C:\\Users\\me\\AppData\\Roaming\\xdt-maker\\claude-code\\claude.exe`;
    });
    const { reapClaudeOrphansSync } = await importReaper({ platform: 'win32', execFileSync });

    const result = reapClaudeOrphansSync();

    expect(result.killedHistoricalOrphans).toBe(0);
    expect(pinnedKill).not.toHaveBeenCalled();
  });

  it('does not throw when scanning fails', async () => {
    const execFileSync = vi.fn(() => {
      throw new Error('scan failed');
    });
    const { reapClaudeOrphansSync } = await importReaper({ platform: 'win32', execFileSync });

    expect(() => reapClaudeOrphansSync()).not.toThrow();
    expect(reapClaudeOrphansSync().scannedTotal).toBe(0);
    expect(logger.debug).toHaveBeenCalled();
  });

  it('does not throw when killing fails', async () => {
    const execFileSync = vi.fn(() => [process.pid + 10, process.pid, WINDOWS_TIMES, MANAGED_CLAUDE].join('|'));
    const { reapClaudeOrphansSync } = await importReaper({
      platform: 'win32', execFileSync, nativePinnedKill: () => ({ status: 'failed', reason: 'already gone' }),
    });

    let result: ReturnType<typeof reapClaudeOrphansSync> | undefined;
    expect(() => { result = reapClaudeOrphansSync(); }).not.toThrow();
    expect(result?.killedSelfSpawned).toBe(0);
    expect(logger.warn).toHaveBeenCalled();
  });

  it('buildClaudePathMarkers 为每个 userData 目录名(含历史值)生成三种路径形态', async () => {
    const { buildClaudePathMarkers } = await importReaper({ platform: 'win32' });
    const markers = buildClaudePathMarkers(['Cindy', 'xdt-maker']);
    expect(markers).toEqual([
      'appdata\\roaming\\cindy\\claude-code\\',
      'appdata/roaming/cindy/claude-code/',
      '/library/application support/cindy/claude-code/',
      'appdata\\roaming\\xdt-maker\\claude-code\\',
      'appdata/roaming/xdt-maker/claude-code/',
      '/library/application support/xdt-maker/claude-code/',
    ]);
  });

  it('pipes Get-CimInstance into ForEach-Object in the Windows scan script', async () => {
    const execFileSync = vi.fn((_file: string, _args?: string[], _opts?: unknown) => '');
    const { reapClaudeOrphansSync } = await importReaper({ platform: 'win32', execFileSync });

    reapClaudeOrphansSync();

    const psCall = execFileSync.mock.calls.find(([file]) => file === 'powershell.exe');
    expect(psCall).toBeDefined();
    const script = (psCall![1] as string[])[3];
    expect(script).toMatch(/\|\s*ForEach-Object/);
    expect(psCall![2]).toEqual(expect.objectContaining({ timeout: 5000 }));
  });

  it('warns when scan output is non-empty but unparseable (format drift self-check)', async () => {
    const execFileSync = vi.fn(() => {
      return [
        'ProcessId Name       HandleCount',
        '--------- ----       -----------',
        '47140     claude.exe 1219',
      ].join('\n');
    });
    const { reapClaudeOrphansSync } = await importReaper({ platform: 'win32', execFileSync });

    const result = reapClaudeOrphansSync();

    expect(result.scannedTotal).toBe(0);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('unparseable'),
      expect.objectContaining({ lineCount: 3 }),
    );
  });

  it('does not warn when scan output is genuinely empty', async () => {
    const execFileSync = vi.fn(() => '');
    const { reapClaudeOrphansSync } = await importReaper({ platform: 'win32', execFileSync });

    expect(reapClaudeOrphansSync().scannedTotal).toBe(0);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('reaps dev-checkout orphans launched from apps/claude-code-bin', async () => {
    const devOrphanPid = process.pid + 10;
    const worktreeOrphanPid = process.pid + 11;
    const liveDevPeerPid = process.pid + 12;
    const execFileSync = vi.fn(() => {
      return [
        `${devOrphanPid}|99999|${WINDOWS_TIMES}|E:\\AIWork\\Lizi\\apps\\claude-code-bin\\win32-x64\\claude.exe --output-format stream-json`,
        `${worktreeOrphanPid}|99999|${WINDOWS_TIMES}|E:/AIWork/Lizi/.xdt-worktrees/foo/apps/claude-code-bin/win32-x64/claude.exe`,
        `${liveDevPeerPid}|88888|${WINDOWS_TIMES}|E:\\Other\\Lizi\\apps\\claude-code-bin\\win32-x64\\claude.exe`,
      ].join('\n');
    });
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
      if (pid === 99999) {
        const err = new Error('missing') as NodeJS.ErrnoException;
        err.code = 'ESRCH';
        throw err;
      }
      return true;
    }) as typeof process.kill);
    const { reapClaudeOrphansSync } = await importReaper({ platform: 'win32', execFileSync });

    const result = reapClaudeOrphansSync();

    expect(result.killedHistoricalOrphans).toBe(2);
    expect(killSpy).toHaveBeenCalledWith(88888, 0);
    expect(pinnedKill.mock.calls.map(([pid]) => pid)).toEqual([devOrphanPid, worktreeOrphanPid]);
  });

  it('matches Windows path markers case-insensitively', async () => {
    const lowercasePid = 801;
    const execFileSync = vi.fn(() => {
      return `${lowercasePid}|4|${WINDOWS_TIMES}|C:\\users\\me\\appdata\\roaming\\cindyglobal\\claude-code\\claude.exe`;
    });
    const { reapClaudeOrphansSync } = await importReaper({ platform: 'win32', execFileSync });

    const result = reapClaudeOrphansSync();
    expect(result.killedHistoricalOrphans).toBe(1);
  });

  it('scans POSIX, walks the in-memory ppid map, and skips external claude installs', async () => {
    const claudePid = process.pid + 20;
    const childPid = process.pid + 21;
    const grandchildPid = process.pid + 22;
    const externalClaudePid = process.pid + 30;
    const spawnSync = vi.fn((file: string, _args: readonly string[] = []) => {
      void _args;
      if (file === 'ps') {
        return {
          status: 0,
          stdout: [
            `${claudePid} ${process.pid} /Users/me/Library/Application Support/xdt-maker/claude-code/claude`,
            `${childPid} ${claudePid} /bin/sh -c lark-mcp`,
            `${grandchildPid} ${childPid} node lark-mcp`,
            `${externalClaudePid} 1 /usr/local/bin/claude --help`,
          ].join('\n') + '\n',
        };
      }
      return { status: 0, stdout: '' };
    });
    const { reapClaudeOrphansSync } = await importReaper({ platform: 'darwin', spawnSync });

    const result = reapClaudeOrphansSync();

    expect(result.killedSelfSpawned).toBe(1);
    expect(result.killedHistoricalOrphans).toBe(0);
    expect(spawnSync).toHaveBeenCalledWith(
      'ps',
      ['-A', '-o', 'pid=,ppid=,command='],
      expect.objectContaining({ encoding: 'utf8' }),
    );
    expect(spawnSync).toHaveBeenCalledWith(
      'kill',
      ['-9', String(claudePid), String(childPid), String(grandchildPid)],
      expect.objectContaining({ timeout: 1000 }),
    );
    const killCalls = spawnSync.mock.calls.filter(([file]) => file === 'kill');
    for (const [, args] of killCalls) {
      expect(args).not.toContain(String(externalClaudePid));
    }
    expect(spawnSync).not.toHaveBeenCalledWith('pgrep', expect.anything(), expect.anything());
  });
});

describe('Windows parent PID reuse', () => {
  const targetPid = 4_200_001;
  const deadParentPid = 4_200_099;

  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('../logger');
    vi.doUnmock('node:child_process');
    vi.doUnmock('../utils/win32NativeProbe.js');
    restorePlatform();
  });

  async function reapFakeProcess(options: {
    source: 'native' | 'powershell';
    phase: 'startup' | 'quit';
    ppid: number;
    cmdLine: string;
    created: string | null;
    cindyStarted: string | null;
    exactStart?: string | null;
    image?: string;
  }): Promise<number[]> {
    const killed: number[] = [];
    const executable = options.image ?? (options.cmdLine.startsWith(USER_CLAUDE) ? USER_CLAUDE : MANAGED_CLAUDE);
    const exactStart = options.exactStart === undefined ? options.created : options.exactStart;
    const commands: string[] = [];
    const run = (file: string): string => {
      commands.push(file);
      return [targetPid, options.ppid, options.created, options.cindyStarted, exactStart, executable, sha256(options.cmdLine), options.cmdLine].join('|');
    };
    vi.spyOn(process, 'kill').mockImplementation(((pid: number, signal?: string | number) => {
      if (signal !== 0) throw new Error('Real process signalling is forbidden in this test');
      if (pid !== deadParentPid) return true;
      throw Object.assign(new Error('missing'), { code: 'ESRCH' });
    }) as typeof process.kill);
    const reaper = await importReaper({
      platform: 'win32',
      execFile: vi.fn((file: string, _args: readonly string[], _opts: unknown, cb: Function) =>
        cb(null, run(file)),
      ),
      execFileSync: vi.fn(run),
      currentProcessTicks: options.source === 'native' ? options.cindyStarted : CINDY_STARTED,
      nativePinnedKill: (pid, identity) => {
        if (identity.start !== exactStart || identity.executable !== executable) return { status: 'identity-mismatch' };
        killed.push(pid);
        return { status: 'terminated' };
      },
      nativeScanner: () =>
        options.source === 'native'
          ? [
              {
                pid: targetPid,
                ppid: options.ppid,
                cmdLine: options.cmdLine,
                commandHash: sha256(options.cmdLine),
                creationTimeTicks: options.created,
                executablePath: executable,
              },
            ]
          : null,
    });
    const result =
      options.phase === 'startup'
        ? await reaper.reapHistoricalClaudeOrphans()
        : reaper.reapClaudeOrphansSync();
    expect(result.scannedTotal).toBe(1);
    expect(commands).toEqual(options.source === 'native' ? [] : ['powershell.exe']);
    expect(result.killedSelfSpawned + result.killedHistoricalOrphans).toBe(killed.length);
    return killed;
  }

  describe.each(['native', 'powershell'] as const)('%s scan', (source) => {
    it.each([
      ['created after Cindy', AFTER_CINDY, CINDY_STARTED, true],
      ['created at the same tick as Cindy', CINDY_STARTED, CINDY_STARTED, false],
      ['created before Cindy', BEFORE_CINDY, CINDY_STARTED, false],
      ['with fewer digits but an earlier time', '99', '100', false],
      ['without a readable creation time', null, CINDY_STARTED, false],
      ['with a malformed creation time', 'unknown', CINDY_STARTED, false],
      ['when the Cindy creation time is unreadable', AFTER_CINDY, null, false],
      ['when the Cindy creation time is malformed', AFTER_CINDY, 'unknown', false],
    ])('on quit handles a child %s', async (_label, created, cindyStarted, reaped) => {
      const killed = await reapFakeProcess({
        source,
        phase: 'quit',
        ppid: process.pid,
        cmdLine: USER_CLAUDE,
        created,
        cindyStarted,
      });
      expect(killed).toEqual(reaped ? [targetPid] : []);
    });

    it.each(['startup', 'quit'] as const)(
      'on %s requires a dead parent, a managed path and a readable creation time',
      async (phase) => {
        const orphan = {
          source,
          phase,
          ppid: deadParentPid,
          cmdLine: MANAGED_CLAUDE,
          created: BEFORE_CINDY,
          cindyStarted: CINDY_STARTED,
        };
        expect(await reapFakeProcess(orphan)).toEqual([targetPid]);
        expect(await reapFakeProcess({ ...orphan, cmdLine: USER_CLAUDE + ' --file ' + MANAGED_CLAUDE })).toEqual([targetPid]);
        expect(await reapFakeProcess({ ...orphan, image: '' })).toEqual([]);
        expect(await reapFakeProcess({ ...orphan, image: 'C:\\tools\\other.exe' })).toEqual([]);
        expect(await reapFakeProcess({ ...orphan, created: null })).toEqual([]);
        expect(await reapFakeProcess({ ...orphan, cmdLine: USER_CLAUDE })).toEqual([]);
        expect(await reapFakeProcess({ ...orphan, ppid: 4_200_098 })).toEqual([]);
        expect(await reapFakeProcess({ ...orphan, ppid: process.pid })).toEqual([]);
      },
    );
  });

  it('keeps a PowerShell child with no Cindy time even when the native Cindy time is available', async () => {
    expect(await reapFakeProcess({
      source: 'powershell', phase: 'quit', ppid: process.pid, cmdLine: USER_CLAUDE,
      created: AFTER_CINDY, cindyStarted: null,
    })).toEqual([]);
  });

  it('requires a precise PowerShell start matching the scanned microsecond before pinning', async () => {
    const child = {
      source: 'powershell', phase: 'quit', ppid: process.pid, cmdLine: USER_CLAUDE,
      created: AFTER_CINDY, cindyStarted: CINDY_STARTED,
    } as const;
    expect(await reapFakeProcess({ ...child, exactStart: '639000000200000007' })).toEqual([targetPid]);
    expect(await reapFakeProcess({ ...child, exactStart: '639000000200000010' })).toEqual([]);
    expect(await reapFakeProcess({ ...child, exactStart: null })).toEqual([]);
    expect(await reapFakeProcess({ ...child, cindyStarted: AFTER_CINDY, exactStart: '639000000200000007' })).toEqual([]);
  });

  it.each(['startup', 'quit'] as const)('on %s rechecks the exact scanned identity before touching the tree', async phase => {
    for (const source of ['native', 'powershell'] as const) {
      const start = '639000000200000007';
      const replacement = '639000000200000008';
      const terminate = vi.fn();
      const pin = vi.fn((pid: number, identity: { start: string }) => {
        if (identity.start !== replacement) return { status: 'identity-mismatch' };
        terminate(pid);
        terminate(pid + 1);
        return { status: 'terminated' };
      });
      const ppid = phase === 'quit' ? process.pid : 4;
      const row = [targetPid, ppid, AFTER_CINDY, CINDY_STARTED, start, MANAGED_CLAUDE, sha256(MANAGED_CLAUDE), MANAGED_CLAUDE].join('|');
      const execFileSync = vi.fn(() => row);
      const execFile = vi.fn((_file: string, _args: string[], _opts: unknown, cb: Function) => cb(null, row));
      const reaper = await importReaper({
        platform: 'win32', execFile, execFileSync, currentProcessTicks: CINDY_STARTED, nativePinnedKill: pin,
        nativeScanner: () => source === 'native' ? [{
          pid: targetPid, ppid, creationTimeTicks: start, cmdLine: MANAGED_CLAUDE, executablePath: MANAGED_CLAUDE,
          commandHash: sha256(MANAGED_CLAUDE),
        }] : null,
      });
      const result = phase === 'quit' ? reaper.reapClaudeOrphansSync() : await reaper.reapHistoricalClaudeOrphans();
      expect(pin).toHaveBeenCalledExactlyOnceWith(targetPid, {
        start, executable: MANAGED_CLAUDE, commandHash: createHash('sha256').update(MANAGED_CLAUDE).digest('hex'),
      });
      expect(terminate).not.toHaveBeenCalled();
      expect(execFile.mock.calls.length + execFileSync.mock.calls.length).toBe(source === 'native' ? 0 : 1);
      expect(result).toMatchObject({ killedSelfSpawned: 0, killedHistoricalOrphans: 0 });
    }
  });

  it('takes the command digest from the PowerShell record, not from the flattened command line', async () => {
    const raw = `"${MANAGED_CLAUDE}" --prompt "first\nsecond"`;
    const record = [101, 4, AFTER_CINDY, CINDY_STARTED, AFTER_CINDY, MANAGED_CLAUDE, sha256(raw), raw.replace('\n', ' ')];
    const { reapClaudeOrphansSync } = await importReaper({ platform: 'win32', execFileSync: vi.fn(() => record.join('|')) });

    reapClaudeOrphansSync();

    expect(pinnedKill).toHaveBeenCalledExactlyOnceWith(101, {
      start: AFTER_CINDY, executable: MANAGED_CLAUDE, commandHash: sha256(raw),
    });
  });

  it('leaves a process alone when its command line could not be read', async () => {
    const record = [101, 4, AFTER_CINDY, CINDY_STARTED, AFTER_CINDY, MANAGED_CLAUDE, '', MANAGED_CLAUDE];
    const { reapClaudeOrphansSync } = await importReaper({ platform: 'win32', execFileSync: vi.fn(() => record.join('|')) });

    expect(reapClaudeOrphansSync()).toMatchObject({ scannedTotal: 1, killedHistoricalOrphans: 0 });
    expect(pinnedKill).not.toHaveBeenCalled();
  });

  it('emits PowerShell records as UTF-8 and digests the command line before flattening it', async () => {
    const { buildWindowsClaudeScanScript } = await import('../claudeOrphanReaperCore');
    const script = buildWindowsClaudeScanScript(1);

    expect(script.startsWith('[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)\n')).toBe(true);
    expect(script).toContain('$sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($raw))');
    expect(script.indexOf('ComputeHash')).toBeLessThan(script.indexOf('-replace'));
  });

  it('asks PowerShell for creation times of claude.exe and the current process only', async () => {
    const execFileSync = vi.fn((_file: string, _args: readonly string[]) => '');
    const { reapClaudeOrphansSync } = await importReaper({ platform: 'win32', execFileSync });

    reapClaudeOrphansSync();

    const script = execFileSync.mock.calls[0]![1][3]!;
    expect(script.match(/-Filter "[^"]+"/g)).toEqual([
      `-Filter "ProcessId=${process.pid}"`,
      '-Filter "Name=\'claude.exe\'"',
    ]);
    expect(script).toContain('CreationDate.ToUniversalTime().Ticks');
    expect(script).toContain('StartTime.ToUniversalTime().Ticks');
  });
});

describe('reapHistoricalClaudeOrphans', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('../logger');
    vi.doUnmock('node:child_process');
    restorePlatform();
  });

  it.each([
    [
      'win32',
      (pid: number, ppid: number, bin: string) => `${pid}|${ppid}|${WINDOWS_TIMES}|${bin}`,
      'C:\\src\\cindy\\apps\\claude-code-bin\\win32-x64\\claude.exe',
      null,
    ],
    [
      'darwin',
      (pid: number, ppid: number, bin: string) => `${pid} ${ppid} ${bin}`,
      '/src/cindy/apps/claude-code-bin/darwin-arm64/claude',
      (pid: number) => ['kill', ['-9', String(pid)]],
    ],
  ] as const)(
    'on %s scans without blocking and spares current-process children',
    async (platform, row, bin, killCall) => {
      const liveChildPid = process.pid + 40;
      const orphanPid = process.pid + 41;
      const execFile = vi.fn(
        (file: string, _args: readonly string[], _opts: unknown, cb: Function) => {
          const scan = file === 'powershell.exe' || file === 'ps';
          cb(
            null,
            scan ? [row(liveChildPid, process.pid, bin), row(orphanPid, 99999, bin)].join('\n') : '',
          );
        },
      );
      const execFileSync = vi.fn();
      const spawnSync = vi.fn();
      vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
        if (pid !== 99999) return true;
        throw Object.assign(new Error('missing'), { code: 'ESRCH' });
      }) as typeof process.kill);
      const { reapHistoricalClaudeOrphans } = await importReaper({
        platform,
        execFile,
        execFileSync,
        spawnSync,
      });

      const result = await reapHistoricalClaudeOrphans();

      expect(result).toMatchObject({ scannedTotal: 2, killedSelfSpawned: 0, killedHistoricalOrphans: 1 });
      if (killCall) {
        const [file, args] = killCall(orphanPid);
        expect(execFile.mock.calls.filter(([f]) => f === file).map(([, a]) => a)).toEqual([args]);
      } else {
        expect(pinnedKill.mock.calls.map(([pid]) => pid)).toEqual([orphanPid]);
        expect(execFile).toHaveBeenCalledOnce();
      }
      expect(execFileSync).not.toHaveBeenCalled();
      expect(spawnSync).not.toHaveBeenCalled();
    },
  );
});

describe('Windows native koffi scanner', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('../logger');
    vi.doUnmock('node:child_process');
    vi.doUnmock('../utils/win32NativeProbe.js');
    restorePlatform();
    logger.debug.mockReset();
    logger.info.mockReset();
    logger.warn.mockReset();
  });

  function writeProcessEntry(
    buffer: Buffer,
    pointerSize: 4 | 8,
    proc: { pid: number; ppid: number; exe: string },
  ): void {
    const pidOffset = 8;
    const ppidOffset = pointerSize === 4 ? 24 : 32;
    const exeOffset = pointerSize === 4 ? 36 : 44;
    buffer.fill(0, 4);
    buffer.writeUInt32LE(proc.pid, pidOffset);
    buffer.writeUInt32LE(proc.ppid, ppidOffset);
    buffer.write(`${proc.exe}\0`, exeOffset, 'utf16le');
  }

  function createFakeKoffiBinding(options: {
    pointerSize?: 4 | 8;
    snapshotHandle?: number | bigint;
    firstError?: number;
    entries?: Array<{ pid: number; ppid: number; exe: string; actualParent?: number; cmdLine?: string; imagePath?: string; fileTime?: bigint }>;
    forceBufferGrowthOnce?: boolean;
    failNtQuery?: boolean;
    failImageBufferOnce?: boolean;
  }) {
    const pointerSize = options.pointerSize ?? 8;
    const entries = options.entries ?? [];
    const closedHandles: Array<number | bigint> = [];
    const bufferAddresses = new WeakMap<Buffer, bigint>();
    let nextAddress = 0x1000_0000n;
    let cursor = -1;
    let lastError = 0;
    let grewCmdOnce = false;
    let grewImgOnce = false;
    const handleToEntry = new Map<number, (typeof entries)[number]>();
    let nextHandle = 100;

    const getAddr = (value: unknown): bigint => {
      const buf = value as Buffer;
      let addr = bufferAddresses.get(buf);
      if (addr === undefined) {
        addr = nextAddress;
        nextAddress += 0x100_0000n;
        bufferAddresses.set(buf, addr);
      }
      return addr;
    };

    const funcs: Record<string, (...args: unknown[]) => number | bigint> = {
      'intptr_t CreateToolhelp32Snapshot(uint32_t, uint32_t)': () => options.snapshotHandle ?? 42,
      'int Process32FirstW(intptr_t, void *)': (_snap, buf) => {
        if (entries.length === 0) {
          lastError = options.firstError ?? 18;
          return 0;
        }
        cursor = 0;
        writeProcessEntry(buf as Buffer, pointerSize, entries[0]!);
        return 1;
      },
      'int Process32NextW(intptr_t, void *)': (_snap, buf) => {
        cursor += 1;
        if (cursor >= entries.length) return 0;
        writeProcessEntry(buf as Buffer, pointerSize, entries[cursor]!);
        return 1;
      },
      'intptr_t OpenProcess(uint32_t, int, uint32_t)': (_access, _inherit, pid) => {
        const entry = entries.find((item) => item.pid === pid);
        if (!entry) return 0;
        const handle = nextHandle++;
        handleToEntry.set(handle, entry);
        return handle;
      },
      'int GetProcessTimes(intptr_t, void *, void *, void *, void *)': (handle, created) => {
        const fileTime = handleToEntry.get(Number(handle))?.fileTime;
        if (fileTime === undefined) return 0;
        (created as Buffer).writeBigUInt64LE(fileTime, 0);
        return 1;
      },
      'int32_t NtQueryInformationProcess(intptr_t, uint32_t, void *, uint32_t, void *)': (
        handle,
        _infoClass,
        buf,
        bufLen,
        retLen,
      ) => {
        if (options.failNtQuery) return -1073741790;
        const entry = handleToEntry.get(Number(handle));
        if (_infoClass === 0 && entry) {
          (buf as Buffer).writeUInt32LE(entry.pid, pointerSize * 4);
          (buf as Buffer).writeUInt32LE(entry.actualParent ?? entry.ppid, pointerSize * 5);
          return 0;
        }
        if (!entry?.cmdLine) return -1073741823;
        const textBuf = Buffer.from(entry.cmdLine, 'utf16le');
        const headerSize = pointerSize === 4 ? 8 : 16;
        const needed = headerSize + textBuf.length + 2;
        if (options.forceBufferGrowthOnce && !grewCmdOnce) {
          grewCmdOnce = true;
          (retLen as Buffer).writeUInt32LE(Math.max(needed, Number(bufLen) + 64), 0);
          return -1073741820;
        }
        if (Number(bufLen) < needed) {
          (retLen as Buffer).writeUInt32LE(needed, 0);
          return -1073741820;
        }
        const out = buf as Buffer;
        out.writeUInt16LE(textBuf.length, 0);
        out.writeUInt16LE(textBuf.length + 2, 2);
        const baseAddr = getAddr(out);
        if (pointerSize === 4) {
          out.writeUInt32LE(Number(baseAddr) + headerSize, 4);
        } else {
          out.writeBigUInt64LE(baseAddr + BigInt(headerSize), 8);
        }
        textBuf.copy(out, headerSize);
        return 0;
      },
      'int QueryFullProcessImageNameW(intptr_t, uint32_t, void *, void *)': (
        handle,
        _flags,
        buf,
        lenBuf,
      ) => {
        const entry = handleToEntry.get(Number(handle));
        if (!entry?.imagePath) {
          lastError = 5;
          return 0;
        }
        if (options.failImageBufferOnce && !grewImgOnce) {
          grewImgOnce = true;
          lastError = 122;
          return 0;
        }
        const cap = (lenBuf as Buffer).readUInt32LE(0);
        if (entry.imagePath.length >= cap) {
          lastError = 122;
          return 0;
        }
        (buf as Buffer).write(entry.imagePath, 0, 'utf16le');
        (lenBuf as Buffer).writeUInt32LE(entry.imagePath.length, 0);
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
      binding: {
        load: () => lib,
        sizeof: () => pointerSize,
        address: getAddr,
      },
      closedHandles,
    };
  }

  it('filters claude.exe case-insensitively, decodes command lines with resize, and closes handles', async () => {
    const { createWindowsNativeClaudeScanner } = await importReaper({ platform: 'win32' });
    const fake = createFakeKoffiBinding({
      entries: [
        { pid: 10, ppid: 4, exe: 'node.exe', cmdLine: 'node.exe server.js' },
        {
          pid: 101,
          ppid: 4,
          exe: 'Claude.EXE',
          imagePath: MANAGED_CLAUDE,
          cmdLine: '"C:\\Users\\me\\AppData\\Roaming\\CindyGlobal\\claude-code\\claude.exe"\r\n--flag',
          fileTime: 134_088_768_200_000_000n,
        },
      ],
      forceBufferGrowthOnce: true,
    });

    const rows = createWindowsNativeClaudeScanner(fake.binding)();

    expect(rows).toEqual([
      {
        pid: 101,
        ppid: 4,
        cmdLine: '"C:\\Users\\me\\AppData\\Roaming\\CindyGlobal\\claude-code\\claude.exe"  --flag',
        commandHash: sha256('"C:\\Users\\me\\AppData\\Roaming\\CindyGlobal\\claude-code\\claude.exe"\r\n--flag'),
        creationTimeTicks: AFTER_CINDY,
        executablePath: MANAGED_CLAUDE,
      },
    ]);
    expect(fake.closedHandles).toEqual([100, 42]);
  });

  it.each([
    ['line breaks', `"${MANAGED_CLAUDE}" --prompt "first\r\nsecond\nthird"`],
    ['surrounding spaces', `"${MANAGED_CLAUDE}" --flag   `],
    ['non-ASCII text', `"${MANAGED_CLAUDE}" --prompt "中文提示" `],
  ])('pins the command line as the system returns it, with %s', async (_label, raw) => {
    const { createWindowsNativeClaudeScanner } = await importReaper({ platform: 'win32' });
    const { windowsClaudeIdentity } = await import('../claudeOrphanReaperCore');
    const fake = createFakeKoffiBinding({ entries: [{
      pid: 101, ppid: 4, exe: 'claude.exe', imagePath: MANAGED_CLAUDE, cmdLine: raw,
      fileTime: 134_088_768_200_000_000n,
    }] });

    const [row] = createWindowsNativeClaudeScanner(fake.binding)()!;

    expect(row!.cmdLine).not.toMatch(/[\r\n]/);
    expect(windowsClaudeIdentity(row!)?.commandHash).toBe(sha256(raw));
  });

  it('falls back to QueryFullProcessImageNameW with buffer growth when NtQueryInformationProcess fails', async () => {
    const { createWindowsNativeClaudeScanner } = await importReaper({ platform: 'win32' });
    const fake = createFakeKoffiBinding({
      pointerSize: 4,
      entries: [
        {
          pid: 202,
          ppid: 4,
          exe: 'claude.exe',
          imagePath: 'C:\\Users\\me\\AppData\\Roaming\\CindyGlobal\\claude-code\\claude.exe',
        },
      ],
      failNtQuery: true,
      failImageBufferOnce: true,
    });

    const rows = createWindowsNativeClaudeScanner(fake.binding)();

    expect(rows).toEqual([
      {
        pid: 202,
        ppid: 4,
        cmdLine: 'C:\\Users\\me\\AppData\\Roaming\\CindyGlobal\\claude-code\\claude.exe',
        creationTimeTicks: null,
        executablePath: MANAGED_CLAUDE,
      },
    ]);
    expect(fake.closedHandles).toEqual([100, 42]);
  });

  it('discards a snapshot parent that disagrees with the opened process', async () => {
    const { createWindowsNativeClaudeScanner } = await importReaper({ platform: 'win32' });
    const fake = createFakeKoffiBinding({ entries: [{
      pid: 101, ppid: process.pid, actualParent: 999, exe: 'claude.exe', imagePath: MANAGED_CLAUDE,
      cmdLine: MANAGED_CLAUDE, fileTime: 134_088_768_200_000_000n,
    }] });
    expect(createWindowsNativeClaudeScanner(fake.binding)()?.[0]?.creationTimeTicks).toBeNull();
    expect(fake.closedHandles).toEqual([100, 42]);
  });

  it('handles snapshot failure and ERROR_NO_MORE_FILES cleanly', async () => {
    const { createWindowsNativeClaudeScanner } = await importReaper({ platform: 'win32' });
    const badSnap = createFakeKoffiBinding({ snapshotHandle: -1 });
    expect(createWindowsNativeClaudeScanner(badSnap.binding)()).toBeNull();
    expect(badSnap.closedHandles).toEqual([]);

    const emptySnap = createFakeKoffiBinding({ entries: [], firstError: 18 });
    expect(createWindowsNativeClaudeScanner(emptySnap.binding)()).toEqual([]);
    expect(emptySnap.closedHandles).toEqual([42]);

    const failedFirst = createFakeKoffiBinding({ entries: [], firstError: 5 });
    expect(createWindowsNativeClaudeScanner(failedFirst.binding)()).toBeNull();
    expect(failedFirst.closedHandles).toEqual([42]);
  });

  it('reaps synchronously and asynchronously via native scanner without spawning powershell.exe', async () => {
    const selfChildPid = 9101;
    const orphanPid = 9102;
    const execFileSync = vi.fn(() => '');
    const execFile = vi.fn((_f: string, _a: readonly string[], _o: unknown, cb: Function) => cb(null, ''));
    vi.spyOn(process, 'kill').mockImplementation(((pid: number) => {
      if (pid === 99999) throw Object.assign(new Error('missing'), { code: 'ESRCH' });
      return true;
    }) as typeof process.kill);

    const { reapClaudeOrphansSync, reapHistoricalClaudeOrphans } = await importReaper({
      platform: 'win32',
      execFile,
      execFileSync,
      currentProcessTicks: CINDY_STARTED,
      nativeScanner: () => [
        {
          pid: selfChildPid,
          ppid: process.pid,
          cmdLine: 'C:\\tools\\claude.exe',
          commandHash: COMMAND_HASH,
          creationTimeTicks: AFTER_CINDY,
          executablePath: MANAGED_CLAUDE,
        },
        {
          pid: orphanPid,
          ppid: 99999,
          cmdLine: MANAGED_CLAUDE,
          commandHash: COMMAND_HASH,
          creationTimeTicks: AFTER_CINDY,
          executablePath: MANAGED_CLAUDE,
        },
      ],
    });

    const syncResult = reapClaudeOrphansSync();
    expect(syncResult).toMatchObject({
      scannedTotal: 2,
      killedSelfSpawned: 1,
      killedHistoricalOrphans: 1,
    });
    expect(execFileSync).not.toHaveBeenCalledWith('powershell.exe', expect.anything(), expect.anything());
    expect(pinnedKill.mock.calls.map(([pid]) => pid)).toEqual([selfChildPid, orphanPid]);

    const asyncResult = await reapHistoricalClaudeOrphans();
    expect(asyncResult).toMatchObject({
      scannedTotal: 2,
      killedSelfSpawned: 0,
      killedHistoricalOrphans: 1,
    });
    expect(execFile).not.toHaveBeenCalledWith(
      'powershell.exe',
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });

  it('falls back to powershell.exe if native scanner throws', async () => {
    const orphanPid = process.pid + 10;
    const execFileSync = vi.fn(() => {
      return `${orphanPid}|4|${WINDOWS_TIMES}|C:\\Users\\me\\AppData\\Roaming\\CindyGlobal\\claude-code\\claude.exe`;
    });
    const { reapClaudeOrphansSync } = await importReaper({
      platform: 'win32',
      execFileSync,
      nativeScanner: () => {
        throw new Error('koffi unavailable');
      },
    });

    const result = reapClaudeOrphansSync();
    expect(result.killedHistoricalOrphans).toBe(1);
    expect(execFileSync).toHaveBeenCalledWith('powershell.exe', expect.anything(), expect.anything());
  });

  if (originalPlatform === 'win32') {
    it('scans real Windows processes with bundled koffi without invoking powershell.exe', async () => {
      const execFileSync = vi.fn(() => {
        throw new Error('powershell fallback must not run when koffi is available');
      });
      const { reapClaudeOrphansSync } = await importReaper({
        platform: 'win32',
        execFileSync,
        nativeScanner: 'default',
      });

      const result = reapClaudeOrphansSync();
      expect(result.scannedTotal).toBeGreaterThanOrEqual(0);
      expect(result.durationMs).toBeLessThan(1000);
      expect(execFileSync).not.toHaveBeenCalledWith('powershell.exe', expect.anything(), expect.anything());
    });
  }
});

describe('killPinnedWindowsProcessTree', () => {
  const validIdentity = {
    start: '639000000000000000',
    executable: 'C:\\Program Files\\nodejs\\node.exe',
    commandHash: 'a'.repeat(64),
  };

  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('../logger');
    vi.doUnmock('node:child_process');
    vi.doUnmock('../utils/win32NativeProbe.js');
    restorePlatform();
    logger.debug.mockReset();
    logger.info.mockReset();
    logger.warn.mockReset();
  });

  it('uses native pinned termination without invoking PowerShell for definitive outcomes', async () => {
    const mod = await import('../claude-orphan-reaper');
    const execPowerShell = vi.fn();

    expect(
      mod.killPinnedWindowsProcessTree(4321, validIdentity, {
        nativeKill: () => ({ status: 'terminated' }),
        execPowerShell: execPowerShell as never,
      }),
    ).toEqual({ status: 'terminated', via: 'native' });

    expect(
      mod.killPinnedWindowsProcessTree(4321, validIdentity, {
        nativeKill: () => ({ status: 'identity-mismatch' }),
        execPowerShell: execPowerShell as never,
      }),
    ).toEqual({ status: 'identity-mismatch', via: 'native' });

    expect(
      mod.killPinnedWindowsProcessTree(4321, validIdentity, {
        nativeKill: () => ({ status: 'not-found' }),
        execPowerShell: execPowerShell as never,
      }),
    ).toEqual({ status: 'not-found', via: 'native' });

    expect(
      mod.killPinnedWindowsProcessTree(4321, validIdentity, {
        nativeKill: () => ({ status: 'timeout', reason: 'wait-for-exit-timeout-1000ms' }),
        execPowerShell: execPowerShell as never,
      }),
    ).toEqual({ status: 'timeout', via: 'native', reason: 'wait-for-exit-timeout-1000ms' });

    expect(
      mod.killPinnedWindowsProcessTree(4321, validIdentity, {
        nativeKill: () => ({ status: 'failed', reason: 'terminate-process-failed-5' }),
        execPowerShell: execPowerShell as never,
      }),
    ).toEqual({ status: 'failed', via: 'native', reason: 'terminate-process-failed-5' });

    expect(execPowerShell).not.toHaveBeenCalled();
  });

  it('falls back to PowerShell only on native fallback or throw and separates timeout from identity mismatch', async () => {
    const mod = await import('../claude-orphan-reaper');

    const okExec = vi.fn(() => Buffer.alloc(0));
    expect(
      mod.killPinnedWindowsProcessTree(4321, validIdentity, {
        nativeKill: () => ({ status: 'fallback', reason: 'open-process-access-denied' }),
        execPowerShell: okExec as never,
      }),
    ).toEqual({ status: 'terminated', via: 'powershell' });
    expect(okExec).toHaveBeenCalledTimes(1);

    const timeoutExec = vi.fn(() => {
      throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT', killed: true, status: null });
    });
    const timeoutResult = mod.killPinnedWindowsProcessTree(4321, validIdentity, {
      nativeKill: () => {
        throw new Error('koffi crash');
      },
      execPowerShell: timeoutExec as never,
    });
    expect(timeoutResult.status).toBe('timeout');
    expect(timeoutResult.via).toBe('powershell');

    const taskkillTimeoutExec = vi.fn(() => {
      throw Object.assign(new Error('exit 44'), { status: mod.WINDOWS_PINNED_KILL_TIMEOUT_EXIT_CODE });
    });
    expect(
      mod.killPinnedWindowsProcessTree(4321, validIdentity, {
        nativeKill: () => ({ status: 'fallback', reason: 'native-win32-unavailable' }),
        execPowerShell: taskkillTimeoutExec as never,
      }),
    ).toEqual({ status: 'timeout', via: 'powershell', reason: 'taskkill-wait-timeout' });

    const mismatchExec = vi.fn(() => {
      throw Object.assign(new Error('exit 42'), {
        status: mod.WINDOWS_PINNED_KILL_IDENTITY_MISMATCH_EXIT_CODE,
      });
    });
    expect(
      mod.killPinnedWindowsProcessTree(4321, validIdentity, {
        nativeKill: () => ({ status: 'fallback', reason: 'native-win32-unavailable' }),
        execPowerShell: mismatchExec as never,
      }),
    ).toEqual({ status: 'identity-mismatch', via: 'powershell' });

    const missingExec = vi.fn(() => {
      throw Object.assign(new Error('exit 43'), {
        status: mod.WINDOWS_PINNED_KILL_NOT_FOUND_EXIT_CODE,
      });
    });
    expect(
      mod.killPinnedWindowsProcessTree(4321, validIdentity, {
        nativeKill: () => ({ status: 'fallback', reason: 'native-win32-unavailable' }),
        execPowerShell: missingExec as never,
      }),
    ).toEqual({ status: 'not-found', via: 'powershell' });

    const failedExec = vi.fn(() => {
      throw Object.assign(new Error('exit 45'), {
        status: mod.WINDOWS_PINNED_KILL_FAILED_EXIT_CODE,
      });
    });
    const failedResult = mod.killPinnedWindowsProcessTree(4321, validIdentity, {
      nativeKill: () => ({ status: 'fallback', reason: 'native-win32-unavailable' }),
      execPowerShell: failedExec as never,
    });
    expect(failedResult.status).toBe('failed');
    expect(failedResult.via).toBe('powershell');
  });

  it('rejects malformed PID or identity without invoking native or PowerShell', async () => {
    const mod = await import('../claude-orphan-reaper');
    const nativeKill = vi.fn();
    const execPowerShell = vi.fn();

    expect(
      mod.killPinnedWindowsProcessTree(0, validIdentity, {
        nativeKill: nativeKill as never,
        execPowerShell: execPowerShell as never,
      }),
    ).toEqual({ status: 'failed', via: 'native', reason: 'invalid-process-identity' });

    expect(
      mod.killPinnedWindowsProcessTree(4321, { ...validIdentity, start: 'not-ticks' }, {
        nativeKill: nativeKill as never,
        execPowerShell: execPowerShell as never,
      }),
    ).toEqual({ status: 'failed', via: 'native', reason: 'invalid-process-identity' });

    expect(nativeKill).not.toHaveBeenCalled();
    expect(execPowerShell).not.toHaveBeenCalled();
  });

  it('killProcessTree logs warn on native fallback degradation and timeout, but stays quiet on native identity mismatch', async () => {
    const execFileSync = vi
      .fn()
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT', killed: true, status: null });
      })
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('mismatch'), { status: 42 });
      });
    const nativePinnedKill = vi
      .fn()
      .mockReturnValueOnce({ status: 'identity-mismatch' })
      .mockReturnValueOnce({ status: 'fallback', reason: 'open-process-access-denied' })
      .mockReturnValueOnce({ status: 'fallback', reason: 'open-process-access-denied' });
    const { killProcessTree } = await importReaper({
      platform: 'win32',
      execFileSync,
      nativePinnedKill,
    });

    expect(killProcessTree(4321, new Map(), validIdentity)).toBe(false);
    expect(logger.warn).not.toHaveBeenCalled();

    expect(killProcessTree(4321, new Map(), validIdentity)).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(
      'native pinned windows kill unavailable; falling back to powershell',
      expect.objectContaining({ pid: 4321, reason: 'open-process-access-denied' }),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      'pinned windows process tree termination failed',
      expect.objectContaining({ pid: 4321, status: 'timeout', via: 'powershell' }),
    );

    logger.warn.mockClear();
    expect(killProcessTree(4321, new Map(), validIdentity)).toBe(false);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      'native pinned windows kill unavailable; falling back to powershell',
      expect.objectContaining({ pid: 4321, reason: 'open-process-access-denied' }),
    );
  });

  it('redacts Windows user paths before logging fallback warnings or returning PowerShell error reasons', async () => {
    const execFileSync = vi.fn(() => {
      throw Object.assign(
        new Error("Command failed: C:\\Users\\O'Brien (Corp)\\AppData\\Local\\Cindy\\powershell.exe"),
        { code: 'ENOENT' },
      );
    });
    const nativePinnedKill = vi
      .fn()
      .mockImplementationOnce(() => {
        throw Object.assign(
          new Error(
            [
              "Cannot find module 'koffi'",
              'Require stack:',
              "- C:\\Users\\O'Brien\\AppData\\Local\\Cindy\\win32NativeProbe.js",
              "- \\\\fileserver\\Team Share\\O'Brien (Corp)\\koffi.node",
            ].join('\n'),
          ),
          { code: 'MODULE_NOT_FOUND' },
        );
      })
      .mockReturnValueOnce({
        status: 'fallback',
        reason: "load failed at C:\\Users\\Alice Smith <- C:\\Users\\O'Brien (Corp) <- \\\\fileserver\\Team Share",
      });
    const { killPinnedWindowsProcessTree } = await importReaper({
      platform: 'win32',
      execFileSync,
      nativePinnedKill,
    });

    const result = killPinnedWindowsProcessTree(4321, validIdentity);
    expect(result.status).toBe('failed');
    if (result.status !== 'failed') return;
    expect(result.reason).toContain('...\\powershell.exe');
    expect(result.reason).toContain('ENOENT');
    expect(result.reason).not.toContain('Brien');
    expect(result.reason).not.toContain('Corp');
    expect(result.reason).not.toContain('AppData');

    expect(logger.warn).toHaveBeenCalledWith(
      'native pinned windows kill unavailable; falling back to powershell',
      expect.objectContaining({
        pid: 4321,
        reason: expect.stringContaining('...\\win32NativeProbe.js'),
      }),
    );
    const loggedReason = String((logger.warn.mock.calls[0]?.[1] as { reason?: string })?.reason ?? '');
    expect(loggedReason).toContain('MODULE_NOT_FOUND');
    expect(loggedReason).toContain('...\\koffi.node');
    expect(loggedReason).not.toContain('Brien');
    expect(loggedReason).not.toContain('Corp');
    expect(loggedReason).not.toContain('AppData');
    expect(loggedReason).not.toContain('fileserver');
    expect(loggedReason).not.toContain('Team Share');

    logger.warn.mockClear();
    killPinnedWindowsProcessTree(4321, validIdentity);
    const secondLoggedReason = String((logger.warn.mock.calls[0]?.[1] as { reason?: string })?.reason ?? '');
    expect(secondLoggedReason).toBe(
      'load failed at <redacted-path> <- <redacted-path> <- <redacted-path>',
    );
  });

  it('killPinnedWindowsProcessTreeAsync maps async execFile numeric exit codes to structured outcomes', async () => {
    const cases = [
      [42, { status: 'identity-mismatch', via: 'powershell' }],
      [43, { status: 'not-found', via: 'powershell' }],
      [44, { status: 'timeout', via: 'powershell', reason: 'taskkill-wait-timeout' }],
    ] as const;
    for (const [exitCode, expected] of cases) {
      const execFile = vi.fn((...args: unknown[]) => {
        const callback = args[3] as (error: unknown) => void;
        callback(
          Object.assign(new Error(`Command failed: exit ${exitCode}`), {
            code: exitCode,
            killed: false,
            signal: null,
          }),
        );
      });
      const { killPinnedWindowsProcessTreeAsync } = await importReaper({
        platform: 'win32',
        execFile,
        nativePinnedKill: () => ({ status: 'fallback', reason: 'open-process-access-denied' }),
      });

      await expect(killPinnedWindowsProcessTreeAsync(4321, validIdentity)).resolves.toEqual(expected);
      expect(execFile).toHaveBeenCalledTimes(1);
    }
  });
});

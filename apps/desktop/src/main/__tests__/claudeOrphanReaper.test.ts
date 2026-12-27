import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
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
  nativeScanner?: (() => Array<{ pid: number; ppid: number; cmdLine: string }> | null) | 'default';
  nativePinnedKill?: (pid: number) => unknown;
}) {
  vi.resetModules();
  setPlatform(options.platform);
  vi.doMock('../logger', () => ({
    createLogger: () => logger,
  }));
  vi.doMock('node:child_process', () => ({
    execFile: options.execFile ?? vi.fn(),
    execFileSync: options.execFileSync ?? vi.fn(),
    spawnSync: options.spawnSync ?? vi.fn(),
  }));
  if (options.nativePinnedKill) {
    const nativePinnedKill = options.nativePinnedKill;
    vi.doMock('../utils/win32NativeProbe.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../utils/win32NativeProbe.js')>();
      return {
        ...actual,
        terminateWin32PinnedProcessTreeNative: nativePinnedKill,
      };
    });
  } else {
    vi.doUnmock('../utils/win32NativeProbe.js');
  }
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

  it('退出时按登记身份清理改名的 Claude，身份不匹配时不回退到按 PID 清理', async () => {
    const kill = vi.fn((pid: number) => ({ status: pid === 501 ? 'terminated' : 'identity-mismatch' }));
    const execFileSync = vi.fn();
    const { reapClaudeOrphansSync } = await importReaper({
      platform: 'win32', nativePinnedKill: kill, execFileSync,
      nativeScanner: () => [{ pid: 502, ppid: process.pid, cmdLine: 'claude.exe' }],
    });
    const probe = await import('../utils/win32NativeProbe.js');
    vi.spyOn(probe, 'readWin32ProcessIdentityNative').mockReturnValue({
      status: 'ok', creationTimeTicks: '123', executablePath: 'D:\\Tools\\claude-local.exe',
      commandLine: 'claude-local.exe --print',
    });
    vi.spyOn(await import('../userDataPath.js'), 'userDataPath').mockImplementation(() => {
      throw Object.assign(new Error('private'), { code: 'EACCES' });
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { registerAgentProcess } = await import('../process-monitor/codex-process-registry.js');
    registerAgentProcess(501, 'claude', 'task-host');
    registerAgentProcess(502, 'claude', 'task-host');
    registerAgentProcess(503, 'claude', 'task-host')();
    registerAgentProcess(504, 'codex', 'task-host');
    expect(reapClaudeOrphansSync()).toMatchObject({ scannedTotal: 2, killedSelfSpawned: 1 });
    expect(kill).toHaveBeenCalledTimes(2);
    expect(kill).toHaveBeenCalledWith(501, expect.objectContaining({ start: '123' }));
    expect(execFileSync).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([['Claude ownership failed', { operation: 'register', reason: 'EACCES' }]]);
  });

  it.each(['fallback', 'failed', 'timeout'])('原生清理返回 %s 时仅对身份仍匹配的直接子进程使用 taskkill', async status => {
    const execFileSync = vi.fn((file: string) => {
      if (file !== 'taskkill') throw Object.assign(new Error(), { code: 'EPERM' });
    });
    const { reapClaudeOrphansSync } = await importReaper({
      platform: 'win32', execFileSync,
      nativePinnedKill: () => ({ status, reason: 'descendant-open-failed' }),
      nativeScanner: () => [501, 502].map(pid => ({ pid, ppid: process.pid, cmdLine: 'claude.exe' })),
    });
    const probe = await import('../utils/win32NativeProbe.js');
    let reused = false;
    vi.spyOn(probe, 'readWin32ProcessIdentityNative').mockImplementation(pid => ({
      status: 'ok' as const, creationTimeTicks: reused && pid === 502 ? '456' : '123',
      executablePath: 'D:\\Tools\\claude.exe', commandLine: 'claude.exe --print',
    }));
    vi.spyOn(await import('../userDataPath.js'), 'userDataPath').mockImplementation(() => {
      throw Object.assign(new Error(), { code: 'EACCES' });
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { registerAgentProcess } = await import('../process-monitor/codex-process-registry.js');
    registerAgentProcess(501, 'claude', 'task-host');
    registerAgentProcess(502, 'claude', 'task-host');
    reused = true;
    expect(reapClaudeOrphansSync()).toMatchObject({ scannedTotal: 2, killedSelfSpawned: 1 });
    expect(execFileSync).toHaveBeenCalledTimes(1);
    expect(execFileSync).toHaveBeenCalledWith(
      'taskkill', ['/T', '/F', '/PID', '501'], expect.objectContaining({ timeout: 1000 }),
    );
  });

  it.each(['identity-mismatch', 'fallback'])('原生清理返回 %s 时保留扫描到的 claude.exe 直接子进程清理', async status => {
    const execFileSync = vi.fn();
    const { reapClaudeOrphansSync } = await importReaper({
      platform: 'win32', execFileSync,
      nativePinnedKill: () => ({ status }),
      nativeScanner: () => [501, 502, 503, 504].map(pid => ({ pid, ppid: process.pid, cmdLine: 'claude.exe' })),
    });
    const probe = await import('../utils/win32NativeProbe.js');
    const identity = {
      status: 'ok' as const, creationTimeTicks: '123', executablePath: 'D:\\Tools\\claude.exe',
      commandLine: 'claude.exe --print',
    };
    const read = vi.spyOn(probe, 'readWin32ProcessIdentityNative').mockReturnValue(identity);
    vi.spyOn(await import('../userDataPath.js'), 'userDataPath').mockImplementation(() => {
      throw Object.assign(new Error(), { code: 'EACCES' });
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { registerAgentProcess } = await import('../process-monitor/codex-process-registry.js');
    for (const pid of [501, 502, 503, 504]) registerAgentProcess(pid, 'claude', 'task-host');
    read.mockImplementation(pid => {
      if (pid === 504) return { status: 'missing' };
      if (pid === 501 && status === 'fallback') return { status: 'fallback' };
      return {
        ...identity, executablePath: identity.executablePath + '.old.123',
        creationTimeTicks: pid === 502 ? '456' : identity.creationTimeTicks,
        commandLine: pid === 503 ? 'other' : identity.commandLine,
      };
    });
    expect(reapClaudeOrphansSync()).toMatchObject({ scannedTotal: 4, killedSelfSpawned: 1 });
    expect(execFileSync).toHaveBeenCalledTimes(1);
    expect(execFileSync).toHaveBeenCalledWith(
      'taskkill', ['/T', '/F', '/PID', '501'], expect.objectContaining({ timeout: 1000 }),
    );
  });

  it.each([
    ['failed', 'fallback', true],
    ['timeout', 'fallback', true],
    ['fallback', 'throw', true],
    ['failed', 'throw', true],
    ['timeout', 'throw', true],
    ['identity-mismatch', 'fallback', false],
    ['identity-mismatch', 'throw', false],
  ] as const)(
    '原生清理返回 %s 且身份重读为 %s 时按是否排除身份不匹配决定 taskkill',
    async (status, readMode, shouldKill) => {
      const execFileSync = vi.fn();
      const { reapClaudeOrphansSync } = await importReaper({
        platform: 'win32', execFileSync,
        nativePinnedKill: () => (
          status === 'identity-mismatch'
            ? { status }
            : { status, reason: 'descendant-open-failed' }
        ),
        nativeScanner: () => [501, 502].map(pid => ({ pid, ppid: process.pid, cmdLine: 'claude.exe' })),
      });
      const probe = await import('../utils/win32NativeProbe.js');
      const read = vi.spyOn(probe, 'readWin32ProcessIdentityNative').mockImplementation(pid => ({
        status: 'ok' as const,
        creationTimeTicks: '123',
        executablePath: pid === 502 ? 'D:\\Tools\\claude-local.exe' : 'D:\\Tools\\claude.exe',
        commandLine: 'claude.exe --print',
      }));
      vi.spyOn(await import('../userDataPath.js'), 'userDataPath').mockImplementation(() => {
        throw Object.assign(new Error(), { code: 'EACCES' });
      });
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { registerAgentProcess } = await import('../process-monitor/codex-process-registry.js');
      registerAgentProcess(501, 'claude', 'task-host');
      registerAgentProcess(502, 'claude', 'task-host');
      read.mockImplementation(() => {
        if (readMode === 'throw') throw new Error('probe unavailable');
        return { status: 'fallback' };
      });
      expect(reapClaudeOrphansSync()).toMatchObject({
        scannedTotal: 2,
        killedSelfSpawned: shouldKill ? 1 : 0,
      });
      if (shouldKill) {
        expect(execFileSync).toHaveBeenCalledTimes(1);
        expect(execFileSync).toHaveBeenCalledWith(
          'taskkill', ['/T', '/F', '/PID', '501'], expect.objectContaining({ timeout: 1000 }),
        );
      } else {
        expect(execFileSync).not.toHaveBeenCalled();
      }
      if (readMode === 'throw') {
        expect(logger.debug).toHaveBeenCalledWith(
          'failed to verify registered child',
          expect.objectContaining({ pid: 501, error: expect.stringContaining('probe unavailable') }),
        );
      }
    },
  );

  it('按错误码节流并隐藏未知的扫描错误', async () => {
    await importReaper({ platform: 'win32' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let code = 'ENOSPC';
    vi.spyOn(await import('../userDataPath.js'), 'userDataPath').mockImplementation(() => {
      throw Object.assign(new Error('private'), { code });
    });
    const { historicalClaudeProcesses } = await import('../process-monitor/windows-claude-ownership.js');
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
    historicalClaudeProcesses();
    historicalClaudeProcesses();
    code = 'private';
    historicalClaudeProcesses();
    now.mockReturnValue(61000);
    historicalClaudeProcesses();
    expect(warn.mock.calls).toEqual(['ENOSPC', 'UNKNOWN', 'UNKNOWN'].map(reason =>
      ['Claude ownership failed', { operation: 'scan', reason }]));
  });

  it('kills current main-process children and historical same-region orphans', async () => {
    const selfChildPid = 111;
    const historicalPid = 222;
    const livePeerPid = 333;
    const externalPid = 444;
    const execFileSync = vi.fn((file: string) => {
      if (file === 'taskkill') return '';
      return [
        `${selfChildPid}|${process.pid}|C:\\tools\\claude.exe`,
        `${historicalPid}|99999|C:\\Users\\me\\AppData\\Roaming\\CindyGlobal\\claude-code\\claude.exe`,
        `${livePeerPid}|88888|C:\\Users\\me\\AppData\\Roaming\\CindyGlobal\\claude-code\\claude.exe`,
        `${externalPid}|77777|C:\\Users\\me\\.local\\bin\\claude.exe`,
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
    expect(execFileSync).toHaveBeenCalledWith(
      'taskkill',
      ['/T', '/F', '/PID', String(selfChildPid)],
      expect.objectContaining({ stdio: 'ignore' }),
    );
    expect(execFileSync).toHaveBeenCalledWith(
      'taskkill',
      ['/T', '/F', '/PID', String(historicalPid)],
      expect.objectContaining({ stdio: 'ignore' }),
    );
    expect(execFileSync).not.toHaveBeenCalledWith(
      'taskkill',
      ['/T', '/F', '/PID', String(livePeerPid)],
      expect.anything(),
    );
    expect(execFileSync).not.toHaveBeenCalledWith(
      'taskkill',
      ['/T', '/F', '/PID', String(externalPid)],
      expect.anything(),
    );
  });

  it('kills historical orphans launched from a registered custom managed engine root', async () => {
    const historicalPid = 222;
    const execFileSync = vi.fn((file: string) => {
      if (file === 'taskkill') return '';
      return `${historicalPid}|99999|D:\\Cindy Engines\\claude-code\\2.1.219\\claude.exe --setting-sources user`;
    });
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
    expect(execFileSync).toHaveBeenCalledWith(
      'taskkill',
      ['/T', '/F', '/PID', String(historicalPid)],
      expect.objectContaining({ stdio: 'ignore' }),
    );
  });

  it('treats PPID <= 4 as dead and PPID === process.pid as alive without probing', async () => {
    const systemOrphanPid = 555;
    const selfChildPid = 666;
    const execFileSync = vi.fn((file: string) => {
      if (file === 'taskkill') return '';
      return [
        `${systemOrphanPid}|4|C:\\Users\\me\\AppData\\Roaming\\CindyGlobal\\claude-code\\claude.exe`,
        `${selfChildPid}|${process.pid}|C:\\Users\\me\\AppData\\Roaming\\CindyGlobal\\claude-code\\claude.exe`,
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
    const execFileSync = vi.fn((file: string) => {
      if (file === 'taskkill') return '';
      return [
        `${pids[0]}|4|C:\\Users\\me\\AppData\\Roaming\\CindyGlobal\\claude-code\\claude.exe`,
        `${pids[1]}|4|C:/Users/me/AppData/Roaming/CindyGlobal/claude-code/claude.exe`,
        `${pids[2]}|4|/Users/me/Library/Application Support/CindyGlobal/claude-code/claude`,
      ].join('\n');
    });
    const { reapClaudeOrphansSync } = await importReaper({ platform: 'win32', execFileSync });

    const result = reapClaudeOrphansSync();

    expect(result.killedHistoricalOrphans).toBe(3);
    for (const pid of pids) {
      expect(execFileSync).toHaveBeenCalledWith(
        'taskkill',
        ['/T', '/F', '/PID', String(pid)],
        expect.objectContaining({ stdio: 'ignore' }),
      );
    }
  });

  it('does not claim historical CN xdt-maker processes from a Global build', async () => {
    const cnHistoricalPid = 704;
    const execFileSync = vi.fn((file: string) => {
      if (file === 'taskkill') return '';
      return `${cnHistoricalPid}|4|C:\\Users\\me\\AppData\\Roaming\\xdt-maker\\claude-code\\claude.exe`;
    });
    const { reapClaudeOrphansSync } = await importReaper({ platform: 'win32', execFileSync });

    const result = reapClaudeOrphansSync();

    expect(result.killedHistoricalOrphans).toBe(0);
    expect(execFileSync).not.toHaveBeenCalledWith(
      'taskkill',
      expect.anything(),
      expect.anything(),
    );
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
    const execFileSync = vi.fn((file: string) => {
      if (file === 'taskkill') throw new Error('already gone');
      return `${process.pid + 10}|${process.pid}|C:\\tools\\claude.exe`;
    });
    const { reapClaudeOrphansSync } = await importReaper({ platform: 'win32', execFileSync });

    let result: ReturnType<typeof reapClaudeOrphansSync> | undefined;
    expect(() => { result = reapClaudeOrphansSync(); }).not.toThrow();
    expect(result?.killedSelfSpawned).toBe(0);
    expect(logger.debug).toHaveBeenCalled();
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
    const execFileSync = vi.fn((file: string) => {
      if (file === 'taskkill') return '';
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
    const execFileSync = vi.fn((file: string) => {
      if (file === 'taskkill') return '';
      return [
        `${devOrphanPid}|99999|E:\\AIWork\\Lizi\\apps\\claude-code-bin\\win32-x64\\claude.exe --output-format stream-json`,
        `${worktreeOrphanPid}|99999|E:/AIWork/Lizi/.xdt-worktrees/foo/apps/claude-code-bin/win32-x64/claude.exe`,
        `${liveDevPeerPid}|88888|E:\\Other\\Lizi\\apps\\claude-code-bin\\win32-x64\\claude.exe`,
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
    expect(execFileSync).not.toHaveBeenCalledWith(
      'taskkill',
      ['/T', '/F', '/PID', String(liveDevPeerPid)],
      expect.anything(),
    );
  });

  it('matches Windows path markers case-insensitively', async () => {
    const lowercasePid = 801;
    const execFileSync = vi.fn((file: string) => {
      if (file === 'taskkill') return '';
      return `${lowercasePid}|4|C:\\users\\me\\appdata\\roaming\\cindyglobal\\claude-code\\claude.exe`;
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

describe('reapHistoricalClaudeOrphans', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.doUnmock('../logger');
    vi.doUnmock('node:child_process');
    restorePlatform();
  });

  it('重启只清理身份仍匹配的本机 Claude，保留独立进程和复用的 PID', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'claude-reap-'));
    const kill = vi.fn(() => ({ status: 'terminated' }));
    const cmdLine = 'D:\\Tools\\claude.exe --print';
    const owner = process.pid;
    const pidDescriptor = Object.getOwnPropertyDescriptor(process, 'pid')!;
    try {
      const { reapHistoricalClaudeOrphans } = await importReaper({
        platform: 'win32', nativePinnedKill: kill,
        nativeScanner: () => [501, 502, 503, 504].map(pid => ({ pid, ppid: owner, cmdLine })),
      });
      const probe = await import('../utils/win32NativeProbe.js');
      const read = vi.spyOn(probe, 'readWin32ProcessIdentityNative');
      const identity = {
        status: 'ok' as const, creationTimeTicks: '123', executablePath: 'D:\\Tools\\claude.exe',
        commandLine: cmdLine,
      };
      read.mockReturnValue(identity);
      vi.spyOn(await import('../userDataPath.js'), 'userDataPath').mockImplementation(name => path.join(dir, name));
      const { registerAgentProcess } = await import('../process-monitor/codex-process-registry.js');
      registerAgentProcess(501, 'claude', 'task-host');
      registerAgentProcess(502, 'claude', 'task-host');
      registerAgentProcess(504, 'claude', 'task-host')();
      read.mockImplementation(pid => pid === 502 ? { ...identity, creationTimeTicks: '456' } : identity);
      Object.defineProperty(process, 'pid', { value: owner + 10000 });
      vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }); });
      expect((await reapHistoricalClaudeOrphans()).killedHistoricalOrphans).toBe(1);
      expect(kill).toHaveBeenCalledTimes(1);
      expect(kill).toHaveBeenCalledWith(501, expect.objectContaining({ start: '123' }));
    } finally {
      Object.defineProperty(process, 'pid', pidDescriptor);
      vi.doUnmock('../utils/win32NativeProbe.js');
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    [
      'win32',
      (pid: number, ppid: number, bin: string) => `${pid}|${ppid}|${bin}`,
      'C:\\src\\cindy\\apps\\claude-code-bin\\win32-x64\\claude.exe',
      (pid: number) => ['taskkill', ['/T', '/F', '/PID', String(pid)]],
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
      const [file, args] = killCall(orphanPid);
      expect(execFile.mock.calls.filter(([f]) => f === file).map(([, a]) => a)).toEqual([args]);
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
    entries?: Array<{ pid: number; ppid: number; exe: string; cmdLine?: string; imagePath?: string }>;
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
      'int32_t NtQueryInformationProcess(intptr_t, uint32_t, void *, uint32_t, void *)': (
        handle,
        _infoClass,
        buf,
        bufLen,
        retLen,
      ) => {
        if (options.failNtQuery) return -1073741790;
        const entry = handleToEntry.get(Number(handle));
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
          cmdLine: '"C:\\Users\\me\\AppData\\Roaming\\CindyGlobal\\claude-code\\claude.exe"\r\n--flag',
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
      },
    ]);
    expect(fake.closedHandles).toEqual([100, 42]);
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
      },
    ]);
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
      nativeScanner: () => [
        { pid: selfChildPid, ppid: process.pid, cmdLine: 'C:\\tools\\claude.exe' },
        {
          pid: orphanPid,
          ppid: 99999,
          cmdLine: 'C:\\Users\\me\\AppData\\Roaming\\CindyGlobal\\claude-code\\claude.exe',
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
    expect(execFileSync).toHaveBeenCalledWith(
      'taskkill',
      ['/T', '/F', '/PID', String(selfChildPid)],
      expect.anything(),
    );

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
    const execFileSync = vi.fn((file: string) => {
      if (file === 'taskkill') return '';
      return `${orphanPid}|4|C:\\Users\\me\\AppData\\Roaming\\CindyGlobal\\claude-code\\claude.exe`;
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

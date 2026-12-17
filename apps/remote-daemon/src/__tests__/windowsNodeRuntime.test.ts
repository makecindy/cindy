import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWindowsDiagnosticLog } from '../platform/windowsDiagnostics.js';
import { superviseDaemon } from '../service/supervisor.js';
import {
  classifyWindowsRuntimeSyncError,
  prepareWindowsNodeRuntime,
  syncWindowsDaemonSupervisor,
  WINDOWS_DAEMON_NODE,
} from '../service/windowsNodeRuntime.js';
import { computeDirectorySha256, VersionedDaemonStore } from '../upgrade/versionedStore.js';

let root: string;
let store: VersionedDaemonStore;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-node-runtime-'));
  store = new VersionedDaemonStore(path.join(root, 'service'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

async function activate(version: string, nodeBytes: string | null, daemonSource = `export const v = ${JSON.stringify(version)};\n`) {
  const sourceDir = path.join(root, version);
  await fs.mkdir(path.join(sourceDir, 'native'), { recursive: true });
  await fs.writeFile(path.join(sourceDir, 'daemon.mjs'), daemonSource);
  if (nodeBytes !== null) {
    await fs.writeFile(path.join(sourceDir, 'native', 'node.exe'), nodeBytes);
  }
  const expectedSha256 = await computeDirectorySha256(sourceDir);
  const runningVersion = await store.readActiveVersion() ?? '0.0.0';
  await store.stageVersion({ version, sourceDir, runningVersion, expectedSha256 });
  const { activeDir } = await store.activateStagedVersion(runningVersion);
  const entry = path.join(activeDir, 'daemon.mjs');
  return {
    entry,
    activeDir,
    expectedSha256,
    install: () => prepareWindowsNodeRuntime(store, version),
    syncSupervisor: () => syncWindowsDaemonSupervisor(store, version, entry),
  };
}

describe('Windows managed Node executable', () => {
  it.each(['root', 'parent'])('accepts a linked %s directory', async (kind) => {
    const parent = path.join(root, 'physical');
    store = new VersionedDaemonStore(path.join(parent, 'service'));
    await activate('1', 'new');
    const alias = path.join(root, 'alias');
    const link = process.platform === 'win32' ? 'junction' : 'dir';
    await fs.symlink(kind === 'root' ? store.paths.root : parent, alias, link);
    const aliased = new VersionedDaemonStore(kind === 'root' ? alias : path.join(alias, 'service'));
    const runtime = await prepareWindowsNodeRuntime(aliased, '1');
    expect(runtime).not.toBeNull();
    expect(await fs.realpath(runtime!)).toBe(path.join(await fs.realpath(store.paths.stateDir), WINDOWS_DAEMON_NODE));
    expect(await fs.readFile(runtime!, 'utf8')).toBe('new');
  });

  it('rejects a redirected version directory without writing the fixed executable', async () => {
    const release = await activate('1', 'new');
    const other = path.join(root, 'redirected');
    await fs.rename(release.activeDir, other);
    await fs.symlink(other, release.activeDir, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(release.install()).rejects.toThrow('REMOTE_DAEMON_NODE_PATH_INVALID');
    await expect(fs.stat(path.join(store.paths.stateDir, WINDOWS_DAEMON_NODE))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps one image path across same-size updates and rollback without changing either release', async () => {
    const first = await activate('0.1.189', '189');
    const runtime = await first.install();
    expect(runtime).toBe(path.join(store.paths.stateDir, WINDOWS_DAEMON_NODE));
    expect(await fs.readFile(runtime!, 'utf8')).toBe('189');
    await store.commitRunningVersion('0.1.189');
    const second = await activate('0.1.190', '190');
    expect(await second.install()).toBe(runtime);
    expect(await fs.readFile(runtime!, 'utf8')).toBe('190');
    await expect(first.install()).rejects.toThrow('REMOTE_DAEMON_NODE_STALE_VERSION');
    expect(await fs.readFile(runtime!, 'utf8')).toBe('190');
    await store.evaluateStartupRollback({ maxAttempts: 0 });
    expect(await first.install()).toBe(runtime);
    expect(await fs.readFile(runtime!, 'utf8')).toBe('189');
    for (const release of [first, second]) {
      expect(await computeDirectorySha256(release.activeDir)).toBe(release.expectedSha256);
    }
  });

  it('reuses identical bytes on restart and repairs an altered or truncated copy', async () => {
    const release = await activate('1', 'new');
    const runtime = await release.install();
    const copy = vi.spyOn(fs, 'copyFile');
    expect(await release.install()).toBe(runtime);
    expect(copy).not.toHaveBeenCalled();
    for (const invalid of ['old', '']) {
      await fs.writeFile(runtime!, invalid);
      expect(await release.install()).toBe(runtime);
      expect(await fs.readFile(runtime!, 'utf8')).toBe('new');
    }
    expect(copy).toHaveBeenCalledTimes(2);
  });

  it('returns null when packaged node is absent and rejects an empty packaged node', async () => {
    const release = await activate('1', 'packaged');
    const runtime = await release.install();
    const source = path.join(release.activeDir, 'native', 'node.exe');
    await fs.truncate(source);
    await expect(release.install()).rejects.toThrow('REMOTE_DAEMON_NODE_FILE_INVALID');
    await fs.unlink(source);
    expect(await release.install()).toBeNull();
    expect(await fs.readFile(runtime!, 'utf8')).toBe('packaged');
  });

  it('refuses a redirected state directory and hard-linked runtime without touching the other target', async () => {
    const release = await activate('1', 'new');
    const other = path.join(root, 'other');
    await fs.mkdir(other);
    const target = path.join(other, WINDOWS_DAEMON_NODE);
    await fs.writeFile(target, 'keep');
    await fs.link(target, path.join(store.paths.stateDir, WINDOWS_DAEMON_NODE));
    await expect(release.install()).rejects.toThrow('REMOTE_DAEMON_NODE_FILE_INVALID');
    await fs.rename(store.paths.stateDir, path.join(root, 'original'));
    await fs.symlink(other, store.paths.stateDir, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(release.install()).rejects.toThrow('REMOTE_DAEMON_NODE_PATH_INVALID');
    expect(await fs.readFile(target, 'utf8')).toBe('keep');
  });

  it('never falls back if atomic replacement fails', async () => {
    const release = await activate('1', 'new');
    const runtime = path.join(store.paths.stateDir, WINDOWS_DAEMON_NODE);
    await fs.writeFile(runtime, 'old');
    const before = await fs.readdir(store.paths.stateDir);
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(Object.assign(new Error('read only'), { code: 'EROFS' }));
    await expect(release.install()).rejects.toMatchObject({ code: 'EROFS' });
    expect(await fs.readFile(runtime, 'utf8')).toBe('old');
    expect(await fs.readdir(store.paths.stateDir)).toEqual(before);
  });

  it('retries a sharing violation without unlinking the running binary', async () => {
    const release = await activate('1', 'new');
    const runtime = path.join(store.paths.stateDir, WINDOWS_DAEMON_NODE);
    await fs.writeFile(runtime, 'old');
    const rename = vi.spyOn(fs, 'rename').mockImplementationOnce(async () => {
      expect(await fs.readFile(runtime, 'utf8')).toBe('old');
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    });
    expect(await release.install()).toBe(runtime);
    expect(rename).toHaveBeenCalledTimes(2);
    expect(await fs.readFile(runtime, 'utf8')).toBe('new');
  });

  it('discards a corrupted copy and keeps the existing runtime untouched', async () => {
    const release = await activate('1', 'new');
    const runtime = path.join(store.paths.stateDir, WINDOWS_DAEMON_NODE);
    await fs.writeFile(runtime, 'old');
    const before = await fs.readdir(store.paths.stateDir);
    vi.spyOn(fs, 'copyFile').mockImplementationOnce(async (_, file) => {
      await fs.writeFile(file, 'bad');
    });
    await expect(release.install()).rejects.toThrow('REMOTE_DAEMON_NODE_DIGEST_MISMATCH');
    expect(await fs.readFile(runtime, 'utf8')).toBe('old');
    expect(await fs.readdir(store.paths.stateDir)).toEqual(before);
  });

  it('does not publish a temporary copy after the active version has changed', async () => {
    const release = await activate('1', 'new');
    const before = await fs.readdir(store.paths.stateDir);
    vi.spyOn(store, 'readActiveVersion').mockResolvedValueOnce('1').mockResolvedValue('2');
    await expect(release.install()).rejects.toThrow('REMOTE_DAEMON_NODE_STALE_VERSION');
    expect(await fs.readdir(store.paths.stateDir)).toEqual(before);
  });
});

describe('Windows managed supervisor sync', () => {
  it('updates an outdated supervisor script from the active release and skips identical bytes', async () => {
    await fs.mkdir(store.paths.stateDir, { recursive: true });
    await fs.writeFile(store.paths.supervisorFile, '// legacy 0.1.184\n');
    const release = await activate('0.1.191', null, 'export const v = "0.1.191";\n');
    const copy = vi.spyOn(fs, 'copyFile');
    expect(await release.syncSupervisor()).toBe(store.paths.supervisorFile);
    expect(await fs.readFile(store.paths.supervisorFile, 'utf8')).toBe('export const v = "0.1.191";\n');
    expect(copy).toHaveBeenCalledTimes(1);
    expect(await release.syncSupervisor()).toBe(store.paths.supervisorFile);
    expect(copy).toHaveBeenCalledTimes(1);
  });

  it('rejects mismatched entry, stale version, hard-linked supervisor, and redirected state', async () => {
    const first = await activate('0.1.190', null, 'export const v = "0.1.190";\n');
    await store.commitRunningVersion('0.1.190');
    const second = await activate('0.1.191', null, 'export const v = "0.1.191";\n');
    await expect(syncWindowsDaemonSupervisor(store, '0.1.191', path.join(root, 'daemon.mjs')))
      .rejects.toThrow('REMOTE_DAEMON_SUPERVISOR_PATH_INVALID');
    await expect(first.syncSupervisor()).rejects.toThrow('REMOTE_DAEMON_SUPERVISOR_STALE_VERSION');
    const other = path.join(root, 'other');
    await fs.mkdir(other);
    const target = path.join(other, 'supervisor.mjs');
    await fs.writeFile(target, 'keep');
    await fs.link(target, store.paths.supervisorFile);
    await expect(second.syncSupervisor()).rejects.toThrow('REMOTE_DAEMON_SUPERVISOR_FILE_INVALID');
    await fs.rename(store.paths.stateDir, path.join(root, 'original'));
    await fs.symlink(other, store.paths.stateDir, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(second.syncSupervisor()).rejects.toThrow('REMOTE_DAEMON_SUPERVISOR_PATH_INVALID');
    expect(await fs.readFile(target, 'utf8')).toBe('keep');
  });

  it('persists bounded allowlisted diagnostics on supervisor sync failure without leaking raw errors', async () => {
    const release = await activate('0.1.191', null, 'export const v = "0.1.191";\n');
    const logFile = path.join(store.paths.logsDir, 'supervisor-sync.log');
    const report = createWindowsDiagnosticLog(store.paths.logsDir, 'supervisorSync');

    expect(await syncWindowsDaemonSupervisor(store, '0.1.191', release.entry, { onFailure: report }))
      .toBe(store.paths.supervisorFile);
    await expect(fs.stat(logFile)).rejects.toMatchObject({ code: 'ENOENT' });

    await expect(syncWindowsDaemonSupervisor(store, '0.1.191', path.join(root, 'secret-entry.mjs'), {
      onFailure: report,
    })).rejects.toThrow('REMOTE_DAEMON_SUPERVISOR_PATH_INVALID');

    await fs.writeFile(store.paths.supervisorFile, 'old');
    vi.spyOn(fs, 'copyFile').mockImplementationOnce(async (_, file) => {
      await fs.writeFile(file, 'corrupted');
    });
    await expect(syncWindowsDaemonSupervisor(store, '0.1.191', release.entry, { onFailure: report }))
      .rejects.toThrow('REMOTE_DAEMON_SUPERVISOR_DIGEST_MISMATCH');

    vi.spyOn(fs, 'rename').mockRejectedValue(
      Object.assign(new Error('EPERM: operation not permitted C:\\Users\\secret\\supervisor.mjs'), { code: 'EPERM' }),
    );
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const failure = syncWindowsDaemonSupervisor(store, '0.1.191', release.entry, { onFailure: report })
        .catch((error) => error);
      await vi.runAllTimersAsync();
      expect(await failure).toMatchObject({ code: 'EPERM' });
    } finally {
      vi.useRealTimers();
    }

    await vi.waitFor(async () => {
      const content = await fs.readFile(logFile, 'utf8');
      expect(content).not.toContain('secret');
      expect(content.trim().split('\n')).toEqual([
        '{"level":"warn","operation":"supervisorSync","stage":"validate","code":"PATH_INVALID"}',
        '{"level":"warn","operation":"supervisorSync","stage":"copy","code":"DIGEST_MISMATCH"}',
        '{"level":"warn","operation":"supervisorSync","stage":"replace","code":"PERMISSION_DENIED"}',
      ]);
    });

    expect(classifyWindowsRuntimeSyncError(Object.assign(new Error('busy'), { code: 'EBUSY' }))).toBe('BUSY');
    expect(classifyWindowsRuntimeSyncError(Object.assign(new Error('missing'), { code: 'ENOENT' }))).toBe('NOT_FOUND');
    expect(classifyWindowsRuntimeSyncError(new Error('unexpected'))).toBe('IO_ERROR');
  });

  it('flushes bounded allowlisted diagnostics on node runtime failure before rejecting', async () => {
    const release = await activate('0.1.191', 'new');
    const logFile = path.join(store.paths.logsDir, 'node-runtime.log');
    const report = createWindowsDiagnosticLog(store.paths.logsDir, 'nodeRuntime');

    expect(await prepareWindowsNodeRuntime(store, '0.1.191', { onFailure: report }))
      .toBe(path.join(store.paths.stateDir, WINDOWS_DAEMON_NODE));
    await expect(fs.stat(logFile)).rejects.toMatchObject({ code: 'ENOENT' });

    await fs.writeFile(path.join(store.paths.stateDir, WINDOWS_DAEMON_NODE), 'old');
    vi.spyOn(fs, 'copyFile').mockImplementationOnce(async (_, file) => {
      await fs.writeFile(file, 'corrupted');
    });
    await expect(prepareWindowsNodeRuntime(store, '0.1.191', { onFailure: report }))
      .rejects.toThrow('REMOTE_DAEMON_NODE_DIGEST_MISMATCH');

    vi.spyOn(fs, 'rename').mockRejectedValue(
      Object.assign(new Error('EBUSY: C:\\Users\\secret\\daemon-node.exe'), { code: 'EBUSY' }),
    );
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const failure = prepareWindowsNodeRuntime(store, '0.1.191', { onFailure: report })
        .catch((error) => error);
      await vi.runAllTimersAsync();
      expect(await failure).toMatchObject({ code: 'EBUSY' });
    } finally {
      vi.useRealTimers();
    }

    const content = await fs.readFile(logFile, 'utf8');
    expect(content).not.toContain('secret');
    expect(content.trim().split('\n')).toEqual([
      '{"level":"warn","operation":"nodeRuntime","stage":"copy","code":"DIGEST_MISMATCH"}',
      '{"level":"warn","operation":"nodeRuntime","stage":"replace","code":"BUSY"}',
    ]);
    expect(release.expectedSha256).toBe(await computeDirectorySha256(release.activeDir));
  });

  it.runIf(process.platform === 'win32')('rolls back and persists controlled diagnostics when a newly activated Windows release has an invalid node binary', async () => {
    const marker = path.join(root, 'ran.txt');
    const goodScript = `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, process.execPath);\n`;
    await activate('0.1.190', null, goodScript);
    await store.commitRunningVersion('0.1.190');
    await activate('0.1.191', '', 'process.exit(1);\n');
    const code = await superviseDaemon({ rootDir: store.paths.root, synthetic: true });
    expect(code).toBe(0);
    expect(await store.readActiveVersion()).toBe('0.1.190');
    expect(await fs.readFile(marker, 'utf8')).toBe(process.execPath);
    const logContent = await fs.readFile(path.join(store.paths.logsDir, 'node-runtime.log'), 'utf8');
    expect(logContent.trim().split('\n')).toEqual([
      '{"level":"warn","operation":"nodeRuntime","stage":"validate","code":"FILE_INVALID"}',
      '{"level":"warn","operation":"nodeRuntime","stage":"validate","code":"FILE_INVALID"}',
    ]);
  });
});

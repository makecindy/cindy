import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prepareWindowsMediaRuntime } from '../service/windowsMediaRuntime.js';
import { computeDirectorySha256, VersionedDaemonStore } from '../upgrade/versionedStore.js';

const name = 'cindy-remote-media.exe';
let root: string;
let store: VersionedDaemonStore;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-media-runtime-'));
  store = new VersionedDaemonStore(path.join(root, 'service'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

async function activate(version: string, bytes: string) {
  const sourceDir = path.join(root, version);
  await fs.mkdir(path.join(sourceDir, 'native'), { recursive: true });
  await fs.writeFile(path.join(sourceDir, 'daemon.mjs'), version);
  await fs.writeFile(path.join(sourceDir, 'native', name), bytes);
  const expectedSha256 = await computeDirectorySha256(sourceDir);
  const runningVersion = await store.readActiveVersion() ?? '0.0.0';
  await store.stageVersion({ version, sourceDir, runningVersion, expectedSha256 });
  const { activeDir } = await store.activateStagedVersion(runningVersion);
  const entry = path.join(activeDir, 'daemon.mjs');
  return {
    entry, activeDir, expectedSha256,
    install: () => prepareWindowsMediaRuntime(store, version, entry),
  };
}

describe('Windows managed media executable', () => {
  it.each(['root', 'parent'])('accepts the Node-resolved entry with a linked %s', async (kind) => {
    const parent = path.join(root, 'physical');
    store = new VersionedDaemonStore(path.join(parent, 'service'));
    const release = await activate('1', 'new');
    const entry = await fs.realpath(release.entry);
    const alias = path.join(root, 'alias');
    const link = process.platform === 'win32' ? 'junction' : 'dir';
    await fs.symlink(kind === 'root' ? store.paths.root : parent, alias, link);
    const aliased = new VersionedDaemonStore(kind === 'root' ? alias : path.join(alias, 'service'));
    const configured = path.join(aliased.paths.versionsDir, '1', 'daemon.mjs');
    expect(configured).not.toBe(entry);
    for (const candidate of [entry, configured]) {
      const runtime = await prepareWindowsMediaRuntime(aliased, '1', candidate);
      expect(await fs.realpath(runtime)).toBe(path.join(await fs.realpath(store.paths.stateDir), name));
      expect(await fs.readFile(runtime, 'utf8')).toBe('new');
    }
  });

  it('rejects a redirected version even when its entry exists and is resolved by Node', async () => {
    const release = await activate('1', 'new');
    const other = path.join(root, 'redirected');
    await fs.rename(release.activeDir, other);
    await fs.symlink(other, release.activeDir, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(prepareWindowsMediaRuntime(store, '1', await fs.realpath(release.entry)))
      .rejects.toThrow('REMOTE_DAEMON_MEDIA_PATH_INVALID');
    await expect(release.install()).rejects.toThrow('REMOTE_DAEMON_MEDIA_PATH_INVALID');
    await expect(fs.stat(path.join(store.paths.stateDir, name))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps one image path across same-size updates and rollback without changing either release', async () => {
    const first = await activate('0.1.189', '189');
    const runtime = await first.install();
    expect(runtime).toBe(path.join(store.paths.stateDir, name));
    expect(await fs.readFile(runtime, 'utf8')).toBe('189');
    await store.commitRunningVersion('0.1.189');
    const second = await activate('0.1.190', '190');
    expect(await second.install()).toBe(runtime);
    expect(await fs.readFile(runtime, 'utf8')).toBe('190');
    await expect(first.install()).rejects.toThrow('REMOTE_DAEMON_MEDIA_STALE_VERSION');
    expect(await fs.readFile(runtime, 'utf8')).toBe('190');
    await store.evaluateStartupRollback({ maxAttempts: 0 });
    expect(await first.install()).toBe(runtime);
    expect(await fs.readFile(runtime, 'utf8')).toBe('189');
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
      await fs.writeFile(runtime, invalid);
      expect(await release.install()).toBe(runtime);
      expect(await fs.readFile(runtime, 'utf8')).toBe('new');
    }
    expect(copy).toHaveBeenCalledTimes(2);
  });

  it('rejects a mismatched entry and missing or empty packaged media even with a cached image', async () => {
    const release = await activate('1', 'packaged');
    const runtime = await release.install();
    await expect(prepareWindowsMediaRuntime(store, '1', path.join(root, 'daemon.mjs')))
      .rejects.toThrow('REMOTE_DAEMON_MEDIA_PATH_INVALID');
    const source = path.join(release.activeDir, 'native', name);
    await fs.truncate(source);
    await expect(release.install()).rejects.toThrow('REMOTE_DAEMON_MEDIA_FILE_INVALID');
    await fs.unlink(source);
    await expect(release.install()).rejects.toThrow('NATIVE_MEDIA_BINARY_MISSING');
    expect(await fs.readFile(runtime, 'utf8')).toBe('packaged');
  });

  it('allows synthetic checks without media and does not select a cached image', async () => {
    const release = await activate('1', 'real');
    const runtime = await release.install();
    await fs.unlink(path.join(release.activeDir, 'native', name));
    expect(await prepareWindowsMediaRuntime(store, '1', release.entry, { synthetic: true })).toBe('');
    expect(await fs.readFile(runtime, 'utf8')).toBe('real');
    await expect(release.install()).rejects.toThrow('NATIVE_MEDIA_BINARY_MISSING');
  });

  it('refuses a redirected state directory and hard-linked runtime without touching the other target', async () => {
    const release = await activate('1', 'new');
    const other = path.join(root, 'other');
    await fs.mkdir(other);
    const target = path.join(other, name);
    await fs.writeFile(target, 'keep');
    await fs.link(target, path.join(store.paths.stateDir, name));
    await expect(release.install()).rejects.toThrow('REMOTE_DAEMON_MEDIA_FILE_INVALID');
    await fs.rename(store.paths.stateDir, path.join(root, 'original'));
    await fs.symlink(other, store.paths.stateDir, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(release.install()).rejects.toThrow('REMOTE_DAEMON_MEDIA_PATH_INVALID');
    expect(await fs.readFile(target, 'utf8')).toBe('keep');
  });

  it('never starts a stale or versioned fallback if atomic replacement fails', async () => {
    const release = await activate('1', 'new');
    const runtime = path.join(store.paths.stateDir, name);
    await fs.writeFile(runtime, 'old');
    const before = await fs.readdir(store.paths.stateDir);
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(Object.assign(new Error('read only'), { code: 'EROFS' }));
    await expect(release.install()).rejects.toMatchObject({ code: 'EROFS' });
    expect(await fs.readFile(runtime, 'utf8')).toBe('old');
    expect(await fs.readdir(store.paths.stateDir)).toEqual(before);
  });

  it('retries a sharing violation without unlinking the running binary', async () => {
    const release = await activate('1', 'new');
    const runtime = path.join(store.paths.stateDir, name);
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
    const runtime = path.join(store.paths.stateDir, name);
    await fs.writeFile(runtime, 'old');
    const before = await fs.readdir(store.paths.stateDir);
    vi.spyOn(fs, 'copyFile').mockImplementationOnce(async (_, file) => {
      await fs.writeFile(file, 'bad');
    });
    await expect(release.install()).rejects.toThrow('REMOTE_DAEMON_MEDIA_DIGEST_MISMATCH');
    expect(await fs.readFile(runtime, 'utf8')).toBe('old');
    expect(await fs.readdir(store.paths.stateDir)).toEqual(before);
  });

  it('does not publish a temporary copy after the active version has changed', async () => {
    const release = await activate('1', 'new');
    const before = await fs.readdir(store.paths.stateDir);
    vi.spyOn(store, 'readActiveVersion').mockResolvedValueOnce('1').mockResolvedValue('2');
    await expect(release.install()).rejects.toThrow('REMOTE_DAEMON_MEDIA_STALE_VERSION');
    expect(await fs.readdir(store.paths.stateDir)).toEqual(before);
  });
});

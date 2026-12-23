import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { gitExecMock } = vi.hoisted(() => ({
  gitExecMock: vi.fn(),
}));

vi.mock('../gitExec', () => ({
  gitExec: (...args: unknown[]) => gitExecMock(...args),
}));

import {
  buildMultiboxGitEnv,
  buildMultiboxRemoveArgs,
  buildMultiboxUiArgs,
  invalidateMultiboxProbeCache,
  normalizeMultiboxWarnings,
  openMultiboxUi,
  parseMultiboxAddResult,
  parseMultiboxConfig,
  parseMultiboxProgressLine,
  parseMultiboxVersionOutput,
  probeMultiboxVersion,
  setMultiboxProbeCacheEnabledForTests,
  shouldUseMultibox,
} from '../multibox';

describe('multibox config parsing & zero-regression routing', () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-multibox-test-'));
    gitExecMock.mockReset();
    gitExecMock.mockResolvedValue({ stdout: 'git-multibox 0.1.14\n', stderr: '' });
    setMultiboxProbeCacheEnabledForTests(null);
  });

  afterEach(async () => {
    setMultiboxProbeCacheEnabledForTests(null);
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('parseMultiboxConfig parses enabled, explicit sections, comments, and disabled engines', () => {
    expect(parseMultiboxConfig('# local\nenabled = true\n')).toEqual({
      enabled: true,
      hasExplicitConfig: false,
      disabledEngines: new Set(),
    });

    expect(parseMultiboxConfig('enabled = false # turn off\n[carry]\ninclude = ["foo/#bar"]\n')).toEqual({
      enabled: false,
      hasExplicitConfig: true,
      disabledEngines: new Set(),
    });

    const parsed = parseMultiboxConfig(`
      enabled = true
      [engines]
      unity = false
      cargo = true
      typescript = false
    `);
    expect(parsed.enabled).toBe(true);
    expect(parsed.hasExplicitConfig).toBe(true);
    expect(parsed.disabledEngines.has('unity')).toBe(true);
    expect(parsed.disabledEngines.has('cargo')).toBe(false);
    expect(parsed.disabledEngines.has('typescript')).toBe(true);
  });

  it('returns false without spawning git when .multibox.toml is missing or enabled = false', async () => {
    expect(await shouldUseMultibox(tmpRoot)).toBe(false);
    expect(gitExecMock).not.toHaveBeenCalled();

    await fs.mkdir(path.join(tmpRoot, 'Client', 'ProjectSettings'), { recursive: true });
    await fs.writeFile(path.join(tmpRoot, 'Client', 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 2022.3.1f1\n');
    await fs.mkdir(path.join(tmpRoot, 'Client', 'Library'), { recursive: true });
    await fs.writeFile(path.join(tmpRoot, '.multibox.toml'), 'enabled = false\n[carry]\ninclude = ["a/"]\n');

    expect(await shouldUseMultibox(tmpRoot)).toBe(false);
    expect(gitExecMock).not.toHaveBeenCalled();
  });

  it('skips small zero-cache repos that only have bare enabled = true (zero negative optimization)', async () => {
    await fs.writeFile(
      path.join(tmpRoot, '.multibox.toml'),
      '# local private config\nenabled = true\n',
    );
    await fs.writeFile(path.join(tmpRoot, 'package.json'), '{"name":"small-app"}\n');

    expect(await shouldUseMultibox(tmpRoot, { purpose: 'create' })).toBe(false);
    expect(gitExecMock).not.toHaveBeenCalled();
  });

  it('enables Multibox for bare enabled = true when a Unity cache exists at root or depth-1 subdir', async () => {
    await fs.writeFile(path.join(tmpRoot, '.multibox.toml'), 'enabled = true\n');
    await fs.mkdir(path.join(tmpRoot, 'Client', 'ProjectSettings'), { recursive: true });
    await fs.writeFile(
      path.join(tmpRoot, 'Client', 'ProjectSettings', 'ProjectVersion.txt'),
      'm_EditorVersion: 6000.0.1f1\n',
    );
    expect(await shouldUseMultibox(tmpRoot)).toBe(false);
    expect(gitExecMock).not.toHaveBeenCalled();

    await fs.mkdir(path.join(tmpRoot, 'Client', 'Library'), { recursive: true });
    expect(await shouldUseMultibox(tmpRoot)).toBe(true);
    expect(gitExecMock).toHaveBeenCalledTimes(1);
  });

  it('enables Multibox for bare enabled = true when a Cargo target cache exists', async () => {
    await fs.writeFile(path.join(tmpRoot, '.multibox.toml'), 'enabled = true\n');
    await fs.writeFile(path.join(tmpRoot, 'Cargo.toml'), '[package]\nname = "demo"\n');
    await fs.mkdir(path.join(tmpRoot, 'target'), { recursive: true });
    expect(await shouldUseMultibox(tmpRoot)).toBe(false);

    await fs.writeFile(path.join(tmpRoot, 'target', 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55\n');
    expect(await shouldUseMultibox(tmpRoot)).toBe(true);
  });

  it('enables Multibox for bare enabled = true when TypeScript .tsbuildinfo exists', async () => {
    await fs.writeFile(path.join(tmpRoot, '.multibox.toml'), 'enabled = true\n');
    await fs.writeFile(path.join(tmpRoot, 'tsconfig.json'), '{}\n');
    expect(await shouldUseMultibox(tmpRoot)).toBe(false);

    await fs.writeFile(path.join(tmpRoot, 'tsconfig.tsbuildinfo'), '{}\n');
    expect(await shouldUseMultibox(tmpRoot)).toBe(true);
  });

  it('enables Multibox for bare enabled = true when .worktreeinclude has non-comment entries', async () => {
    await fs.writeFile(path.join(tmpRoot, '.multibox.toml'), 'enabled = true\n');
    await fs.writeFile(path.join(tmpRoot, '.worktreeinclude'), '# only a comment\n\n');
    expect(await shouldUseMultibox(tmpRoot)).toBe(false);

    await fs.writeFile(path.join(tmpRoot, '.worktreeinclude'), '# carry deps\nnode_modules/\n');
    expect(await shouldUseMultibox(tmpRoot)).toBe(true);
  });

  it('enables Multibox for bare enabled = true when .git/index is >= 10 MiB', async () => {
    await fs.writeFile(path.join(tmpRoot, '.multibox.toml'), 'enabled = true\n');
    await fs.mkdir(path.join(tmpRoot, '.git'), { recursive: true });
    const indexPath = path.join(tmpRoot, '.git', 'index');
    await fs.writeFile(indexPath, Buffer.alloc(1024));
    expect(await shouldUseMultibox(tmpRoot)).toBe(false);

    const handle = await fs.open(indexPath, 'w');
    await handle.truncate(10 * 1024 * 1024);
    await handle.close();
    expect(await shouldUseMultibox(tmpRoot)).toBe(true);
  });

  it('always honors explicit sections like [carry] even on empty fixtures', async () => {
    await fs.writeFile(path.join(tmpRoot, '.multibox.toml'), '[carry]\n');
    expect(await shouldUseMultibox(tmpRoot)).toBe(true);
    expect(gitExecMock).toHaveBeenCalledTimes(1);
  });

  it('caches git multibox --version probes and refreshes after invalidation', async () => {
    setMultiboxProbeCacheEnabledForTests(true);
    const first = await probeMultiboxVersion(tmpRoot);
    const second = await probeMultiboxVersion(tmpRoot);
    expect(first).toEqual({ available: true, version: '0.1.14' });
    expect(second).toEqual({ available: true, version: '0.1.14' });
    expect(gitExecMock).toHaveBeenCalledTimes(1);

    invalidateMultiboxProbeCache();
    gitExecMock.mockResolvedValueOnce({ stdout: 'git-multibox 0.2.0\n', stderr: '' });
    const third = await probeMultiboxVersion(tmpRoot);
    expect(third).toEqual({ available: true, version: '0.2.0' });
    expect(gitExecMock).toHaveBeenCalledTimes(2);
  });

  it('parses version output, progress lines, and JSON add summary', () => {
    expect(parseMultiboxVersionOutput('git-multibox 0.1.13\n')).toBe('0.1.13');
    expect(parseMultiboxVersionOutput('git-multibox 0.2.0-rc.1')).toBe('0.2.0-rc.1');

    expect(parseMultiboxProgressLine('multibox: cloning 1097082 files ...')).toEqual({
      phase: 'cloning',
      filesTotal: 1097082,
    });
    expect(
      parseMultiboxProgressLine('multibox: 35.6%  390744/1097082 files  29.7/95.9 GiB  51s'),
    ).toEqual({
      phase: 'cloning',
      percent: 36,
      filesDone: 390744,
      filesTotal: 1097082,
      bytesText: '29.7/95.9 GiB',
    });
    expect(parseMultiboxProgressLine('multibox: scanning files (5s)')).toEqual({
      phase: 'cloning',
    });
    expect(parseMultiboxProgressLine('multibox: checking out ...')).toEqual({
      phase: 'checkout',
    });
    expect(parseMultiboxProgressLine('multibox: running post-checkout hook (5s)')).toEqual({
      phase: 'checkout',
    });
    expect(parseMultiboxProgressLine('multibox: refreshing index (15s)')).toEqual({
      phase: 'refreshing',
    });
    expect(parseMultiboxProgressLine('multibox: checking untracked files (10s)')).toEqual({
      phase: 'refreshing',
    });
    expect(parseMultiboxProgressLine('multibox: warning: cache stale')).toBeNull();
    expect(parseMultiboxProgressLine('unrelated git output')).toBeNull();

    const parsed = parseMultiboxAddResult(
      'some preface\n{"method":"reflink","filesystem":"APFS","seconds":12.3,"tracked":{"files":100},"cached":{"files":50},"environment":{"UNITY_PROJECT_PATH":"/wt/Client","EMPTY":""},"warnings":["cache stale"]}\n',
    );
    expect(parsed).toEqual({
      method: 'reflink',
      filesystem: 'APFS',
      seconds: 12.3,
      trackedFiles: 100,
      cachedFiles: 50,
      environment: { UNITY_PROJECT_PATH: '/wt/Client' },
      warnings: ['cache stale'],
    });
    expect(parseMultiboxAddResult('not json')).toBeNull();
  });

  it('builds GIT_CONFIG env that disables core.fsmonitor without clobbering existing entries', () => {
    expect(buildMultiboxGitEnv({})).toEqual({
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.fsmonitor',
      GIT_CONFIG_VALUE_0: 'false',
    });
    expect(
      buildMultiboxGitEnv({
        GIT_CONFIG_COUNT: '2',
        GIT_CONFIG_KEY_0: 'http.sslVerify',
        GIT_CONFIG_VALUE_0: 'true',
      }),
    ).toEqual({
      GIT_CONFIG_COUNT: '3',
      GIT_CONFIG_KEY_2: 'core.fsmonitor',
      GIT_CONFIG_VALUE_2: 'false',
    });
    expect(buildMultiboxGitEnv({ GIT_CONFIG_COUNT: 'invalid' })).toEqual({
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.fsmonitor',
      GIT_CONFIG_VALUE_0: 'false',
    });
  });

  it('builds multibox remove args without --wait by default so background throttled purge applies', () => {
    expect(buildMultiboxRemoveArgs('/repo/.cindy-worktrees/a')).toEqual([
      '-c', 'core.longpaths=true', 'multibox', 'remove', '/repo/.cindy-worktrees/a',
    ]);
    expect(buildMultiboxRemoveArgs('/repo/.cindy-worktrees/a', { force: true })).toEqual([
      '-c', 'core.longpaths=true', 'multibox', 'remove', '-f', '/repo/.cindy-worktrees/a',
    ]);
    expect(buildMultiboxRemoveArgs('/repo/.cindy-worktrees/a', { force: true, wait: true })).toEqual([
      '-c', 'core.longpaths=true', 'multibox', 'remove', '--wait', '-f', '/repo/.cindy-worktrees/a',
    ]);
  });

  it('normalizes, deduplicates, and bounds multibox warnings', () => {
    expect(normalizeMultiboxWarnings(['', '   ', 42])).toBeUndefined();
    const longMsg = 'x'.repeat(600);
    const normalized = normalizeMultiboxWarnings([
      '  Unity Client/Library/ left behind  ',
      'Unity Client/Library/ left behind',
      longMsg,
      ...Array.from({ length: 12 }, (_, i) => `warn-${i}`),
    ]);
    expect(normalized).toHaveLength(10);
    expect(normalized?.[0]).toBe('Unity Client/Library/ left behind');
    expect(normalized?.[1]?.length).toBe(500);
    expect(normalized?.[1]?.endsWith('…')).toBe(true);
  });

  it('openMultiboxUi validates repo, spawns git multibox ui hidden on Windows, and classifies errors', async () => {
    expect(await openMultiboxUi('relative/path')).toEqual({ ok: false, reason: 'invalid-repo' });

    const resolvedRoot = await fs.realpath(tmpRoot);
    gitExecMock.mockRejectedValueOnce(new Error('not a git repository'));
    expect(await openMultiboxUi(tmpRoot)).toEqual({ ok: false, reason: 'invalid-repo' });

    gitExecMock.mockResolvedValue({ stdout: `${resolvedRoot}\n`, stderr: '' });
    const spawnCalls: Array<{ command: string; args: readonly string[]; windowsHide: boolean }> = [];
    const makeSpawn = (exitCode: number, stderrText = '') =>
      vi.fn((command: string, args: readonly string[], options: { windowsHide: boolean }) => {
        spawnCalls.push({ command, args, windowsHide: options.windowsHide });
        const emitter = new EventEmitter();
        const stderrEmitter = Object.assign(new EventEmitter(), { destroy: vi.fn() });
        const proc = {
          stderr: stderrEmitter,
          once: emitter.once.bind(emitter),
          unref: vi.fn(),
        };
        queueMicrotask(() => {
          if (stderrText) stderrEmitter.emit('data', Buffer.from(stderrText, 'utf8'));
          emitter.emit('exit', exitCode, null);
        });
        return proc;
      });

    const okResult = await openMultiboxUi(tmpRoot, { spawnProcess: makeSpawn(0) });
    expect(okResult).toEqual({ ok: true });
    expect(spawnCalls[0]).toEqual({
      command: 'git',
      args: buildMultiboxUiArgs(resolvedRoot),
      windowsHide: true,
    });

    const missingUiResult = await openMultiboxUi(tmpRoot, {
      spawnProcess: makeSpawn(1, 'multibox: multibox-ui binary not found'),
    });
    expect(missingUiResult).toEqual({ ok: false, reason: 'missing-ui' });

    const unavailableResult = await openMultiboxUi(tmpRoot, {
      spawnProcess: makeSpawn(1, "git: 'multibox' is not a git command"),
    });
    expect(unavailableResult).toEqual({ ok: false, reason: 'unavailable' });
  });
});

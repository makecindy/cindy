import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { MarketSourceManager, marketCloneSlug } from '../sources/index';
import type { GitExecutor } from '../sources/git';
import { isCachePathLeased, releaseCachePath, retainCachePath } from '../sources/cacheLease';
import { MarketSourceStore } from '../sources/store';
import { createMarketSourceIdOf } from '../sources/sourceId';
import { marketSourceKey, pluginMarketFetchAddress } from '../../../shared/pluginMarket';

const logged = vi.hoisted(() => [] as unknown[]);
vi.mock('../../logger.js', () => ({
  createLogger: () => {
    const record = (...args: unknown[]) => { logged.push(args); };
    return { trace: record, debug: record, info: record, warn: record, error: record, fatal: record };
  },
}));

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function waitFor(predicate: () => boolean, attempts = 100): Promise<void> {
  for (let i = 0; i < attempts; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-market-manager-'));
  roots.push(root);
  return root;
}

function writeMarketplace(dir: string, name: string, plugins: Array<{ rel: string; id: string }>) {
  for (const plugin of plugins) {
    const pluginDir = path.join(dir, ...plugin.rel.split('/'));
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, 'ghost.json'),
      JSON.stringify({ schemaVersion: 2, id: plugin.id, name: `Plugin ${plugin.id}`, version: '1.0.0', entry: 'main.js', slots: ['notify'] }),
    );
    fs.writeFileSync(path.join(pluginDir, 'main.js'), '// entry');
  }
  const manifestDir = path.join(dir, '.agents', 'plugins');
  fs.mkdirSync(manifestDir, { recursive: true });
  fs.writeFileSync(
    path.join(manifestDir, 'marketplace.json'),
    JSON.stringify({
      name,
      plugins: plugins.map((plugin) => ({ name: plugin.id, source: plugin.rel })),
    }),
  );
}

function makeManager(root: string, gitExecutor?: GitExecutor) {
  return new MarketSourceManager({
    store: new MarketSourceStore(path.join(root, 'sources.v1.json')),
    cloneRoot: path.join(root, 'sources'),
    homeDir: root,
    ...(gitExecutor ? { gitExecutor } : {}),
  });
}

function fakeGit(marketName: string, plugins: Array<{ rel: string; id: string }>) {
  const calls: string[][] = [];
  const executor: GitExecutor = async (args) => {
    calls.push([...args]);
    if (args[0] === '--version') return { stdout: 'git version 2.43.0\n', stderr: '' };
    if (args[0] === 'clone') {
      const dest = String(args[args.length - 1]);
      writeMarketplace(dest, marketName, plugins);
      return { stdout: '', stderr: '' };
    }
    if (args[0] === 'rev-parse') return { stdout: 'abc123\n', stderr: '' };
    return { stdout: '', stderr: '' };
  };
  return { executor, calls };
}

describe('MarketSourceManager local sources', () => {
  it('adds a local marketplace and lists it with the plugin count', async () => {
    const root = makeRoot();
    const market = path.join(root, 'my-market');
    writeMarketplace(market, 'local-lib', [{ rel: 'plugins/a', id: 'alpha' }]);
    const manager = makeManager(root);

    const added = await manager.addSource({ source: market });
    expect(added).toMatchObject({
      name: 'local-lib',
      pluginCount: 1,
      skippedCount: 0,
      unreadableCount: 0,
      status: 'ok',
    });
    expect(added.source).toEqual({ type: 'local', path: market });

    const list = await manager.listSources();
    expect(list).toHaveLength(1);
    expect(list[0]?.name).toBe('local-lib');
  });

  it('reports skipped entries separately from an empty marketplace', async () => {
    const root = makeRoot();
    const market = path.join(root, 'my-market');
    writeMarketplace(market, 'local-lib', [{ rel: 'plugins/a', id: 'alpha' }]);
    const manifestPath = path.join(market, '.agents', 'plugins', 'marketplace.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      plugins: Array<{ name: string; source: string }>;
    };
    manifest.plugins.push({ name: 'missing', source: 'plugins/missing' });
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));

    const summary = await makeManager(root).addSource({ source: market });
    expect(summary).toMatchObject({
      pluginCount: 1,
      skippedCount: 1,
      unreadableCount: 0,
      status: 'ok',
    });
  });

  it('surfaces the submodule-shaped empty market (entries declared, dirs empty) in add and refresh summaries', async () => {
    const root = makeRoot();
    const market = path.join(root, 'my-market');
    writeMarketplace(market, 'local-lib', [{ rel: 'plugins/a', id: 'alpha' }]);
    fs.rmSync(path.join(market, 'plugins', 'a', 'ghost.json'));
    fs.rmSync(path.join(market, 'plugins', 'a', 'main.js'));
    const manager = makeManager(root);

    const added = await manager.addSource({ source: market });
    expect(added).toMatchObject({
      name: 'local-lib',
      pluginCount: 0,
      skippedCount: 1,
      unreadableCount: 0,
      status: 'ok',
      errorCode: null,
    });

    const refreshed = await manager.refreshSource('local-lib');
    expect(refreshed).toMatchObject({ pluginCount: 0, skippedCount: 1, unreadableCount: 0 });
  });

  it('rejects a local source that is not a directory', async () => {
    const manager = makeManager(makeRoot());
    await expect(
      manager.addSource({ source: path.join(makeRoot(), 'missing') }),
    ).rejects.toMatchObject({ code: 'MARKET_SOURCE_INVALID' });
  });

  it('rejects duplicate sources and duplicate marketplace names', async () => {
    const root = makeRoot();
    const market = path.join(root, 'my-market');
    writeMarketplace(market, 'local-lib', []);
    const manager = makeManager(root);

    await manager.addSource({ source: market });
    await expect(manager.addSource({ source: market })).rejects.toMatchObject({
      code: 'ALREADY_EXISTS',
    });

    const other = path.join(root, 'other-market');
    writeMarketplace(other, 'local-lib', []);
    await expect(manager.addSource({ source: other })).rejects.toMatchObject({
      code: 'ALREADY_EXISTS',
    });
  });

  it('removes sources and keeps local directories untouched', async () => {
    const root = makeRoot();
    const market = path.join(root, 'my-market');
    writeMarketplace(market, 'local-lib', []);
    const manager = makeManager(root);

    await manager.addSource({ source: market });
    await expect(manager.removeSource('local-lib')).resolves.toEqual({ ok: true });
    expect(await manager.listSources()).toEqual([]);
    expect(fs.existsSync(path.join(market, '.agents', 'plugins', 'marketplace.json'))).toBe(true);
    await expect(manager.removeSource('local-lib')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('marks sources with vanished roots as errors in the list view', async () => {
    const root = makeRoot();
    const market = path.join(root, 'my-market');
    writeMarketplace(market, 'local-lib', [{ rel: 'p', id: 'alpha' }]);
    const manager = makeManager(root);
    await manager.addSource({ source: market });

    fs.rmSync(market, { recursive: true, force: true });
    const list = await manager.listSources();
    expect(list[0]?.status).toBe('error');
    expect(list[0]?.errorCode).toBe('MARKET_SOURCE_INVALID');
    expect(list[0]?.skippedCount).toBe(0);
    expect(list[0]?.unreadableCount).toBe(0);
  });

  it('refreshes local sources by rescanning the manifest', async () => {
    const root = makeRoot();
    const market = path.join(root, 'my-market');
    writeMarketplace(market, 'local-lib', []);
    const manager = makeManager(root);
    await manager.addSource({ source: market });

    writeMarketplace(market, 'local-lib', [{ rel: 'p', id: 'alpha' }]);
    const refreshed = await manager.refreshSource('local-lib');
    expect(refreshed.pluginCount).toBe(1);
    expect(refreshed.lastSyncedAt).not.toBeNull();
  });
});

describe('MarketSourceManager git sources', () => {
  it('clones into the derived cache directory on add', async () => {
    const root = makeRoot();
    const { executor } = fakeGit('hub', [{ rel: 'plugins/a', id: 'alpha' }]);
    const manager = makeManager(root, executor);

    const added = await manager.addSource({ source: 'openai/plugins' });
    expect(added).toMatchObject({ name: 'hub', pluginCount: 1, lastRevision: 'abc123' });

    const slot = path.join(
      root,
      'sources',
      marketCloneSlug('hub', {
        type: 'git',
        url: 'https://github.com/openai/plugins.git',
        sparsePaths: [],
      }),
    );
    const pointer = fs.readFileSync(path.join(slot, 'current'), 'utf8').trim();
    expect(fs.existsSync(path.join(slot, 'versions', pointer, '.agents', 'plugins', 'marketplace.json'))).toBe(true);
    expect(
      fs.readdirSync(path.join(root, 'sources')).filter((name) => name.startsWith('.incoming')),
    ).toEqual([]);
  });

  it('blocks git sources when git is unavailable', async () => {
    const root = makeRoot();
    const executor: GitExecutor = async () => {
      throw new Error('spawn git ENOENT');
    };
    const manager = makeManager(root, executor);
    await expect(manager.addSource({ source: 'openai/plugins' })).rejects.toMatchObject({
      code: 'MARKET_GIT_UNAVAILABLE',
    });
    expect(await manager.listSources()).toEqual([]);
  });

  it('rolls back the clone when the marketplace name conflicts', async () => {
    const root = makeRoot();
    const local = path.join(root, 'local-market');
    writeMarketplace(local, 'hub', []);
    const { executor } = fakeGit('hub', []);
    const manager = makeManager(root, executor);

    await manager.addSource({ source: local });
    await expect(manager.addSource({ source: 'openai/plugins' })).rejects.toMatchObject({
      code: 'ALREADY_EXISTS',
    });
    expect(fs.readdirSync(path.join(root, 'sources'))).toEqual([]);
  });

  it('removes the clone cache when the source is removed', async () => {
    const root = makeRoot();
    const { executor } = fakeGit('hub', []);
    const manager = makeManager(root, executor);
    await manager.addSource({ source: 'openai/plugins' });

    const cloneDir = path.join(
      root,
      'sources',
      marketCloneSlug('hub', {
        type: 'git',
        url: 'https://github.com/openai/plugins.git',
        sparsePaths: [],
      }),
    );
    expect(fs.existsSync(cloneDir)).toBe(true);
    await manager.removeSource('hub');
    expect(fs.existsSync(cloneDir)).toBe(false);
  });

  it('re-clones in a separate directory no longer than the failed fast-forward checkout', async () => {
    const root = makeRoot();
    let fastForwardDir = '';
    const cloneDirs: string[] = [];
    const executor: GitExecutor = async (args, options) => {
      if (args[0] === '--version') return { stdout: 'git version 2.43.0\n', stderr: '' };
      if (args[0] === 'clone') {
        const dir = String(args[args.length - 1]);
        cloneDirs.push(dir);
        writeMarketplace(dir, 'hub', [{ rel: 'p', id: 'alpha' }]);
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'pull' || args[0] === 'fetch') {
        fastForwardDir = String(options.cwd);
        throw Object.assign(new Error('rejected'), { stderr: 'non-fast-forward' });
      }
      if (args[0] === 'rev-parse') return { stdout: 'def456\n', stderr: '' };
      return { stdout: '', stderr: '' };
    };
    const manager = makeManager(root, executor);
    await manager.addSource({ source: 'openai/plugins' });

    const refreshed = await manager.refreshSource('hub');
    expect(cloneDirs).toHaveLength(2);
    const retryDir = cloneDirs[1]!;
    expect(path.dirname(retryDir)).toBe(path.dirname(fastForwardDir));
    expect(retryDir).not.toBe(fastForwardDir);
    expect(retryDir.length).toBeLessThanOrEqual(fastForwardDir.length);
    expect(isCachePathLeased(retryDir)).toBe(false);
    expect(fs.readdirSync(path.dirname(retryDir))).toEqual([]);
    expect(refreshed.lastRevision).toBe('def456');
    expect(refreshed.pluginCount).toBe(1);
  });

  it('keeps the previous cache when the fast-forwarded marketplace content is invalid', async () => {
    const root = makeRoot();
    const executor: GitExecutor = async (args, opts) => {
      if (args[0] === '--version') return { stdout: 'git version 2.43.0\n', stderr: '' };
      if (args[0] === 'clone') {
        writeMarketplace(String(args[args.length - 1]), 'hub', [{ rel: 'p', id: 'alpha' }]);
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'pull') {
        const cwd = String(opts?.cwd ?? '');
        fs.rmSync(`${cwd}/.agents/plugins/marketplace.json`, { force: true });
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'rev-parse') return { stdout: 'def456\n', stderr: '' };
      return { stdout: '', stderr: '' };
    };
    const manager = makeManager(root, executor);
    await manager.addSource({ source: 'openai/plugins' });

    await expect(manager.refreshSource('hub')).rejects.toMatchObject({
      code: 'MARKET_MANIFEST_MISSING',
    });
    const listed = await manager.listSources();
    expect(listed[0]?.pluginCount).toBe(1);
    expect(listed[0]?.status).toBe('ok');
  });

  it('keeps the previous cache when the re-cloned marketplace is invalid', async () => {
    const root = makeRoot();
    let failFetch = false;
    const executor: GitExecutor = async (args) => {
      if (args[0] === '--version') return { stdout: 'git version 2.43.0\n', stderr: '' };
      if (args[0] === 'clone') {
        const dest = String(args[args.length - 1]);
        if (failFetch) {
          fs.mkdirSync(dest, { recursive: true });
        } else {
          writeMarketplace(dest, 'hub', [{ rel: 'p', id: 'alpha' }]);
        }
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'pull' || args[0] === 'fetch') {
        if (failFetch) throw Object.assign(new Error('rejected'), { stderr: 'non-fast-forward' });
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'rev-parse') return { stdout: 'def456\n', stderr: '' };
      return { stdout: '', stderr: '' };
    };
    const manager = makeManager(root, executor);
    await manager.addSource({ source: 'openai/plugins' });

    failFetch = true;
    await expect(manager.refreshSource('hub')).rejects.toMatchObject({
      code: 'MARKET_MANIFEST_MISSING',
    });
    const listed = await manager.listSources();
    expect(listed[0]?.pluginCount).toBe(1);
  });

  it('migrates a legacy single-dir cache into the versioned layout on read', async () => {
    const root = makeRoot();
    const slug = marketCloneSlug('hub', {
      type: 'git',
      url: 'https://github.com/openai/plugins.git',
      sparsePaths: [],
    });
    const slot = path.join(root, 'sources', slug);
    writeMarketplace(slot, 'hub', [{ rel: 'p', id: 'alpha' }]);
    const store = new MarketSourceStore(path.join(root, 'sources.v1.json'));
    store.add({
      name: 'hub',
      addedAt: '2026-07-30T00:00:00.000Z',
      lastSyncedAt: '2026-07-30T01:00:00.000Z',
      lastRevision: 'abc123',
      source: { type: 'git', url: 'https://github.com/openai/plugins.git', sparsePaths: [] },
    });
    const manager = new MarketSourceManager({
      store,
      cloneRoot: path.join(root, 'sources'),
      homeDir: root,
    });

    const listed = await manager.listSources();
    expect(listed[0]?.status).toBe('ok');
    expect(listed[0]?.pluginCount).toBe(1);
    const pointer = fs.readFileSync(path.join(slot, 'current'), 'utf8').trim();
    expect(fs.existsSync(path.join(slot, 'versions', pointer, '.agents', 'plugins', 'marketplace.json'))).toBe(true);
  });

  it('keeps serving the current version while a refresh validates a new one', async () => {
    const root = makeRoot();
    let failFetch = false;
    const executor: GitExecutor = async (args) => {
      if (args[0] === '--version') return { stdout: 'git version 2.43.0\n', stderr: '' };
      if (args[0] === 'clone') {
        writeMarketplace(String(args[args.length - 1]), 'hub', [{ rel: 'p', id: 'alpha' }]);
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'pull' || args[0] === 'fetch') {
        if (failFetch) throw Object.assign(new Error('rejected'), { stderr: 'non-fast-forward' });
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'rev-parse') return { stdout: 'def456\n', stderr: '' };
      return { stdout: '', stderr: '' };
    };
    const manager = makeManager(root, executor);
    await manager.addSource({ source: 'openai/plugins' });

    const slot = path.join(
      root,
      'sources',
      marketCloneSlug('hub', {
        type: 'git',
        url: 'https://github.com/openai/plugins.git',
        sparsePaths: [],
      }),
    );
    const before = fs.readFileSync(path.join(slot, 'current'), 'utf8').trim();

    failFetch = true;
    const refreshed = await manager.refreshSource('hub');
    expect(refreshed.pluginCount).toBe(1);
    const after = fs.readFileSync(path.join(slot, 'current'), 'utf8').trim();
    expect(after).not.toBe(before);
    expect(fs.existsSync(path.join(slot, 'versions', before))).toBe(false);
    expect(fs.existsSync(path.join(slot, 'versions', after, '.agents', 'plugins', 'marketplace.json'))).toBe(true);
  });

  it('prunes stale versions after the pointer switches, keeping only current', async () => {
    const root = makeRoot();
    let failFetch = false;
    const executor: GitExecutor = async (args) => {
      if (args[0] === '--version') return { stdout: 'git version 2.43.0\n', stderr: '' };
      if (args[0] === 'clone') {
        writeMarketplace(String(args[args.length - 1]), 'hub', [{ rel: 'p', id: 'alpha' }]);
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'pull' || args[0] === 'fetch') {
        if (failFetch) throw Object.assign(new Error('rejected'), { stderr: 'non-fast-forward' });
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'rev-parse') return { stdout: 'def456\n', stderr: '' };
      return { stdout: '', stderr: '' };
    };
    const manager = makeManager(root, executor);
    await manager.addSource({ source: 'openai/plugins' });

    const slot = path.join(
      root,
      'sources',
      marketCloneSlug('hub', {
        type: 'git',
        url: 'https://github.com/openai/plugins.git',
        sparsePaths: [],
      }),
    );
    const before = fs.readFileSync(path.join(slot, 'current'), 'utf8').trim();

    failFetch = true;
    await manager.refreshSource('hub');
    const second = fs.readFileSync(path.join(slot, 'current'), 'utf8').trim();
    expect(second).not.toBe(before);
    await manager.refreshSource('hub');
    const third = fs.readFileSync(path.join(slot, 'current'), 'utf8').trim();
    expect(fs.existsSync(path.join(slot, 'versions', before))).toBe(false);
    expect(fs.existsSync(path.join(slot, 'versions', third, '.agents', 'plugins', 'marketplace.json'))).toBe(true);
  });

  it('keeps a version alive while a reader holds it, then prunes it on release', async () => {
    const root = makeRoot();
    let failFetch = false;
    const executor: GitExecutor = async (args) => {
      if (args[0] === '--version') return { stdout: 'git version 2.43.0\n', stderr: '' };
      if (args[0] === 'clone') {
        writeMarketplace(String(args[args.length - 1]), 'hub', [{ rel: 'p', id: 'alpha' }]);
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'pull' || args[0] === 'fetch') {
        if (failFetch) throw Object.assign(new Error('rejected'), { stderr: 'non-fast-forward' });
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'rev-parse') return { stdout: 'def456\n', stderr: '' };
      return { stdout: '', stderr: '' };
    };
    const manager = makeManager(root, executor);
    await manager.addSource({ source: 'openai/plugins' });

    const slot = path.join(
      root,
      'sources',
      marketCloneSlug('hub', {
        type: 'git',
        url: 'https://github.com/openai/plugins.git',
        sparsePaths: [],
      }),
    );
    const held = fs.readFileSync(path.join(slot, 'current'), 'utf8').trim();
    const heldDir = path.join(slot, 'versions', held);

    const refresher = makeManager(root, executor);
    failFetch = true;
    await manager.withDiscoveredSource('hub', async (discovered) => {
      expect(discovered.result.ok).toBe(true);
      const pluginDir = discovered.result.ok
        ? discovered.result.marketplace.plugins[0]!.dir
        : '';
      expect(pluginDir.startsWith(await fs.promises.realpath(heldDir))).toBe(true);

      await refresher.refreshSource('hub');
      const switched = fs.readFileSync(path.join(slot, 'current'), 'utf8').trim();
      expect(switched).not.toBe(held);
      expect(fs.existsSync(heldDir)).toBe(true);
      expect(fs.readFileSync(path.join(pluginDir, 'main.js'), 'utf8')).toContain('entry');
    });

    await waitFor(() => !fs.existsSync(heldDir));
    expect(fs.existsSync(heldDir)).toBe(false);
  });

  it('keeps the activated version when persisting sync metadata fails', async () => {
    const root = makeRoot();
    const { executor } = fakeGit('hub', [{ rel: 'p', id: 'alpha' }]);
    const store = new MarketSourceStore(path.join(root, 'sources.v1.json'));
    const manager = new MarketSourceManager({
      store,
      cloneRoot: path.join(root, 'sources'),
      homeDir: root,
      gitExecutor: executor,
    });
    await manager.addSource({ source: 'openai/plugins' });

    const slot = path.join(
      root,
      'sources',
      marketCloneSlug('hub', {
        type: 'git',
        url: 'https://github.com/openai/plugins.git',
        sparsePaths: [],
      }),
    );
    store.update = () => {
      throw new Error('disk full');
    };
    await expect(manager.refreshSource('hub')).rejects.toThrow('disk full');

    const current = fs.readFileSync(path.join(slot, 'current'), 'utf8').trim();
    expect(
      fs.existsSync(path.join(slot, 'versions', current, '.agents', 'plugins', 'marketplace.json')),
    ).toBe(true);
    const discovered = await manager.discoverSource('hub');
    expect(discovered.result.ok).toBe(true);
  });

  it('defers removeSource cleanup while a reader still holds a cached version', async () => {
    const root = makeRoot();
    const { executor } = fakeGit('hub', [{ rel: 'p', id: 'alpha' }]);
    const manager = makeManager(root, executor);
    await manager.addSource({ source: 'openai/plugins' });

    const slot = path.join(
      root,
      'sources',
      marketCloneSlug('hub', {
        type: 'git',
        url: 'https://github.com/openai/plugins.git',
        sparsePaths: [],
      }),
    );

    const remover = makeManager(root, executor);
    await manager.withDiscoveredSource('hub', async (discovered) => {
      expect(discovered.result.ok).toBe(true);
      const pluginDir = discovered.result.ok
        ? discovered.result.marketplace.plugins[0]!.dir
        : '';

      await remover.removeSource('hub');
      expect(remover.getConfig('hub')).toBeNull();
      expect(fs.readFileSync(path.join(pluginDir, 'main.js'), 'utf8')).toContain('entry');
    });

    await waitFor(() => !fs.existsSync(slot));
    expect(fs.existsSync(slot)).toBe(false);
  });

  it('keeps a re-added source when a deferred slot removal finally runs', async () => {
    const root = makeRoot();
    const { executor } = fakeGit('hub', [{ rel: 'p', id: 'alpha' }]);
    const store = new MarketSourceStore(path.join(root, 'sources.v1.json'));
    const deps = {
      store,
      cloneRoot: path.join(root, 'sources'),
      homeDir: root,
      gitExecutor: executor,
    };
    const manager = new MarketSourceManager(deps);
    await manager.addSource({ source: 'openai/plugins' });
    const config = manager.getConfig('hub')!;

    const slot = path.join(
      root,
      'sources',
      marketCloneSlug('hub', {
        type: 'git',
        url: 'https://github.com/openai/plugins.git',
        sparsePaths: [],
      }),
    );

    const remover = new MarketSourceManager(deps);
    await manager.withDiscoveredSource('hub', async () => {
      await remover.removeSource('hub');
      store.add(config);
    });

    await new Promise((resolve) => setTimeout(resolve, 30));
    const current = fs.readFileSync(path.join(slot, 'current'), 'utf8').trim();
    expect(
      fs.existsSync(path.join(slot, 'versions', current, '.agents', 'plugins', 'marketplace.json')),
    ).toBe(true);
    const rediscovered = await remover.discoverSource('hub');
    expect(rediscovered.result.ok).toBe(true);
  });

  it('survives a queued slot removal that unblocks while the slot is being reused', async () => {
    const root = makeRoot();
    const { executor } = fakeGit('hub', [{ rel: 'p', id: 'alpha' }]);
    const store = new MarketSourceStore(path.join(root, 'sources.v1.json'));
    const deps = {
      store,
      cloneRoot: path.join(root, 'sources'),
      homeDir: root,
      gitExecutor: executor,
    };
    const manager = new MarketSourceManager(deps);
    await manager.addSource({ source: 'openai/plugins' });

    const slot = path.join(
      root,
      'sources',
      marketCloneSlug('hub', {
        type: 'git',
        url: 'https://github.com/openai/plugins.git',
        sparsePaths: [],
      }),
    );
    const held = fs.readFileSync(path.join(slot, 'current'), 'utf8').trim();
    const heldDir = path.join(slot, 'versions', held);

    retainCachePath(heldDir);
    await new MarketSourceManager(deps).removeSource('hub');

    const realRename = fs.promises.rename;
    const renameSpy = vi
      .spyOn(fs.promises, 'rename')
      .mockImplementation(async (from, to) => {
        if (String(to).includes(`${path.sep}versions${path.sep}`)) {
          releaseCachePath(heldDir);
          await new Promise((resolve) => setTimeout(resolve, 40));
        }
        return realRename(from as never, to as never);
      });
    try {
      await new MarketSourceManager(deps).addSource({ source: 'openai/plugins' });
    } finally {
      renameSpy.mockRestore();
    }

    await new Promise((resolve) => setTimeout(resolve, 60));
    const current = fs.readFileSync(path.join(slot, 'current'), 'utf8').trim();
    expect(
      fs.existsSync(path.join(slot, 'versions', current, '.agents', 'plugins', 'marketplace.json')),
    ).toBe(true);
  });

  it('does not run a deferred deletion against a version referenced only by current.bak', async () => {
    const root = makeRoot();
    let failFetch = false;
    const executor: GitExecutor = async (args) => {
      if (args[0] === '--version') return { stdout: 'git version 2.43.0\n', stderr: '' };
      if (args[0] === 'clone') {
        writeMarketplace(String(args[args.length - 1]), 'hub', [{ rel: 'p', id: 'alpha' }]);
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'pull' || args[0] === 'fetch') {
        if (failFetch) throw Object.assign(new Error('rejected'), { stderr: 'non-fast-forward' });
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'rev-parse') return { stdout: 'def456\n', stderr: '' };
      return { stdout: '', stderr: '' };
    };
    const manager = makeManager(root, executor);
    await manager.addSource({ source: 'openai/plugins' });

    const slot = path.join(
      root,
      'sources',
      marketCloneSlug('hub', {
        type: 'git',
        url: 'https://github.com/openai/plugins.git',
        sparsePaths: [],
      }),
    );
    const v1 = fs.readFileSync(path.join(slot, 'current'), 'utf8').trim();
    const v1Dir = path.join(slot, 'versions', v1);

    retainCachePath(v1Dir);
    failFetch = true;
    await manager.refreshSource('hub');

    fs.writeFileSync(path.join(slot, 'current.bak'), v1);
    fs.rmSync(path.join(slot, 'current'));

    releaseCachePath(v1Dir);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(fs.existsSync(path.join(v1Dir, '.agents', 'plugins', 'marketplace.json'))).toBe(true);
  });

  it('resolves the current version from current.bak when the pointer is missing', async () => {
    const root = makeRoot();
    const { executor } = fakeGit('hub', [{ rel: 'p', id: 'alpha' }]);
    const manager = makeManager(root, executor);
    await manager.addSource({ source: 'openai/plugins' });

    const slot = path.join(
      root,
      'sources',
      marketCloneSlug('hub', {
        type: 'git',
        url: 'https://github.com/openai/plugins.git',
        sparsePaths: [],
      }),
    );
    fs.renameSync(path.join(slot, 'current'), path.join(slot, 'current.bak'));

    const discovered = await manager.discoverSource('hub');
    expect(discovered.result.ok).toBe(true);
    expect(fs.existsSync(path.join(slot, 'current'))).toBe(true);
  });

  it('prunes dead incoming staging directories left by a killed refresh', async () => {
    const root = makeRoot();
    const { executor } = fakeGit('hub', [{ rel: 'p', id: 'alpha' }]);
    const manager = makeManager(root, executor);
    await manager.addSource({ source: 'openai/plugins' });

    const slot = path.join(
      root,
      'sources',
      marketCloneSlug('hub', {
        type: 'git',
        url: 'https://github.com/openai/plugins.git',
        sparsePaths: [],
      }),
    );
    const dead = path.join(slot, 'incoming', 'dead-uuid');
    fs.mkdirSync(dead, { recursive: true });
    fs.writeFileSync(path.join(dead, 'partial'), 'x');

    await manager.refreshSource('hub');
    await waitFor(() => !fs.existsSync(dead));
    expect(fs.existsSync(dead)).toBe(false);
  });

  it('does not let concurrent refreshes prune each other staging directories', async () => {
    const root = makeRoot();
    let gateClone: (() => void) | null = null;
    let holdNextClone = false;
    let stagingMarker = '';
    const executor: GitExecutor = async (args) => {
      if (args[0] === '--version') return { stdout: 'git version 2.43.0\n', stderr: '' };
      if (args[0] === 'clone') {
        const dest = String(args[args.length - 1]);
        if (holdNextClone) {
          holdNextClone = false;
          fs.mkdirSync(dest, { recursive: true });
          stagingMarker = path.join(dest, 'partial-clone.txt');
          fs.writeFileSync(stagingMarker, 'in-flight');
          await new Promise<void>((resolve) => {
            gateClone = resolve;
          });
        }
        writeMarketplace(dest, 'hub', [{ rel: 'p', id: 'alpha' }]);
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'pull' || args[0] === 'fetch') {
        throw Object.assign(new Error('rejected'), { stderr: 'non-fast-forward' });
      }
      if (args[0] === 'rev-parse') return { stdout: 'def456\n', stderr: '' };
      return { stdout: '', stderr: '' };
    };
    const manager = makeManager(root, executor);
    await manager.addSource({ source: 'openai/plugins' });

    holdNextClone = true;
    const slowRefresh = manager.refreshSource('hub');
    await waitFor(() => gateClone !== null);
    await makeManager(root, executor).refreshSource('hub');
    expect(fs.existsSync(stagingMarker)).toBe(true);

    gateClone!();
    const summary = await slowRefresh;
    expect(summary.pluginCount).toBe(1);
    expect(summary.status).toBe('ok');
  });
});

describe('MarketSourceManager source identity', () => {
  function identityManager(root: string, gitExecutor?: GitExecutor) {
    return new MarketSourceManager({
      store: new MarketSourceStore(path.join(root, 'sources.v1.json')),
      cloneRoot: path.join(root, 'sources'),
      homeDir: root,
      sourceIdOf: createMarketSourceIdOf(path.join(root, 'plugin-market', 'source-id')),
      ...(gitExecutor ? { gitExecutor } : {}),
    });
  }

  function rewritingGit(
    resolve: (cwd?: string, calls?: string[][]) => string | null,
    upstream: () => string = () => 'abc123',
    configNames: (cwd?: string) => string | null = () => '',
  ) {
    const calls: string[][] = [];
    const executor: GitExecutor = async (args, options) => {
      calls.push([...args]);
      if (args[0] === '--version') return { stdout: 'git version 2.43.0\n', stderr: '' };
      if (args[0] === 'clone') {
        const dest = String(args[args.length - 1]);
        writeMarketplace(dest, 'hub', [{ rel: 'p', id: 'alpha' }]);
        fs.mkdirSync(path.join(dest, '.git'), { recursive: true });
        return { stdout: '', stderr: '' };
      }
      if (args[0] === 'ls-remote') {
        const url = resolve(options.cwd, calls);
        if (url === null) throw new Error('fatal: could not read https://ghp_SECRET@github.com/acme/plugins.git');
        return { stdout: `${url}\n`, stderr: '' };
      }
      if (args[0] === 'rev-parse') {
        return { stdout: `${String(args[args.length - 1]).startsWith('@{u}') ? upstream() : 'abc123'}\n`, stderr: '' };
      }
      if (args[0] === 'config' && args.includes('--list')) {
        const names = configNames(options.cwd);
        if (names === null) throw new Error('fatal: bad config line 1');
        return { stdout: names, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };
    return { executor, calls, clones: () => calls.filter((call) => call[0] === 'clone').length };
  }
  const SOURCE_ID = /^[A-Za-z0-9_-]{22}$/;
  async function preparedSourceIdOf(keyDir: string) {
    const sourceIdOf = createMarketSourceIdOf(keyDir);
    await sourceIdOf.prepare?.();
    return sourceIdOf;
  }

  it('gives two local folders different source ids and keeps them stable', async () => {
    const root = makeRoot();
    writeMarketplace(path.join(root, 'a'), 'lib-a', [{ rel: 'p', id: 'alpha' }]);
    writeMarketplace(path.join(root, 'b'), 'lib-b', [{ rel: 'p', id: 'alpha' }]);
    const manager = identityManager(root);
    await manager.addSource({ source: path.join(root, 'a') });
    await manager.addSource({ source: path.join(root, 'b') });
    const a = (await manager.discoverSource('lib-a')).sourceIdentity;
    const b = (await manager.discoverSource('lib-b')).sourceIdentity;
    expect(a).toEqual({ kind: 'local', sourceId: expect.stringMatching(SOURCE_ID) });
    expect(b?.sourceId).not.toBe(a?.sourceId);
    expect(JSON.stringify([a, b])).not.toContain(root);
    expect((await identityManager(root).discoverSource('lib-a')).sourceIdentity).toEqual(a);
  });

  it('gives two ports of one host different source ids', async () => {
    const root = makeRoot();
    const sourceIdOf = await preparedSourceIdOf(path.join(root, 'source-id'));
    const sourceKey = marketSourceKey({ type: 'git', url: 'https://git.example.test/acme/plugins.git', sparsePaths: [] });
    const at = (port: number) => sourceIdOf({ kind: 'git', sourceKey,
      address: pluginMarketFetchAddress(`https://git.example.test:${port}/acme/plugins.git`)! });
    expect(at(8443)).toMatch(SOURCE_ID);
    expect(at(8443)).not.toBe(at(9443));
  });

  it('gives the same relative scp path under two SSH users different source ids', async () => {
    const root = makeRoot();
    const sourceIdOf = await preparedSourceIdOf(path.join(root, 'source-id'));
    const sourceKey = marketSourceKey({ type: 'git', url: 'https://origin.example.test/acme/plugins.git', sparsePaths: [] });
    const as = (url: string) => sourceIdOf({ kind: 'git', sourceKey, address: pluginMarketFetchAddress(url)! });
    expect(as('alice@git.example.test:plugins.git')).toMatch(SOURCE_ID);
    expect(as('alice@git.example.test:plugins.git')).not.toBe(as('bob@git.example.test:plugins.git'));
    expect(as('ssh://alice@git.example.test/srv/plugins.git')).not.toBe(as('ssh://bob@git.example.test/srv/plugins.git'));
    expect(as('https://ghp_ONE@git.example.test/acme/plugins.git')).toBe(as('https://ghp_TWO@git.example.test/acme/plugins.git'));
    expect(as('git@Mirror:acme/plugins.git')).not.toBe(as('git@mirror:acme/plugins.git'));
    expect(as('ssh://git@Mirror/acme/plugins.git')).not.toBe(as('ssh://git@mirror/acme/plugins.git'));
  });

  it('keeps an SSH login user out of the fetch record and the identity', async () => {
    const root = makeRoot();
    const manager = identityManager(root, rewritingGit(() => 'alice@git.example.test:acme/plugins.git').executor);
    await manager.addSource({ source: 'https://origin.example.test/acme/plugins.git' });
    const { sourceIdentity } = await manager.discoverSource('hub');
    expect(sourceIdentity).toMatchObject({ kind: 'git', repository: 'git.example.test/acme/plugins' });
    const records = fs.readdirSync(path.join(root, 'sources'), { recursive: true })
      .map(String).filter((file) => file.endsWith('cindy-fetch-identity.json'))
      .map((file) => fs.readFileSync(path.join(root, 'sources', file), 'utf8'));
    expect(records).toHaveLength(1);
    expect(`${JSON.stringify(sourceIdentity)}${records.join('')}`).not.toContain('alice');
  });

  it('keeps the key on this computer and publishes a new generation only when missing or damaged', async () => {
    const root = makeRoot();
    const keyDir = path.join(root, 'plugin-market', 'source-id');
    const key = marketSourceKey({ type: 'local', path: path.join(root, 'a') });
    expect(createMarketSourceIdOf(keyDir)({ kind: 'local', sourceKey: key })).toBeNull();
    expect(fs.existsSync(keyDir)).toBe(false);
    const firstOf = await preparedSourceIdOf(keyDir);
    const first = firstOf({ kind: 'local', sourceKey: key });
    expect(firstOf.keyId()).toMatch(/^[A-Za-z0-9_-]{12}$/);
    if (process.platform !== 'win32') expect(fs.statSync(path.join(keyDir, 'v1', 'key')).mode & 0o777).toBe(0o600);
    fs.rmSync(path.join(keyDir, 'v1', 'key'));
    const secondOf = await preparedSourceIdOf(keyDir);
    const second = secondOf({ kind: 'local', sourceKey: key });
    expect(second).toMatch(SOURCE_ID);
    expect(second).not.toBe(first);
    expect(secondOf.keyId()).not.toBe(firstOf.keyId());
    fs.writeFileSync(path.join(keyDir, 'v2', 'key'), 'damaged');
    const third = (await preparedSourceIdOf(keyDir))({ kind: 'local', sourceKey: key });
    expect(third).toMatch(SOURCE_ID);
    expect(third).not.toBe(second);
    expect((await preparedSourceIdOf(keyDir))({ kind: 'local', sourceKey: key })).toBe(third);
    expect(fs.readdirSync(keyDir).sort()).toEqual(['v1', 'v2', 'v3']);
    const lockedDir = path.join(root, 'locked', 'source-id');
    fs.mkdirSync(path.dirname(lockedDir), { recursive: true });
    fs.writeFileSync(lockedDir, 'not a directory');
    expect((await preparedSourceIdOf(lockedDir))({ kind: 'local', sourceKey: key })).toBeNull();
    expect(fs.readFileSync(lockedDir, 'utf8')).toBe('not a directory');
  });

  it.each([
    ['missing', () => undefined],
    ['damaged', (keyDir: string) => {
      fs.mkdirSync(path.join(keyDir, 'v1'), { recursive: true });
      fs.writeFileSync(path.join(keyDir, 'v1', 'key'), 'damaged');
    }],
  ])('publishes one key when two operations find it %s at the same time', async (_label, setup) => {
    const root = makeRoot();
    const keyDir = path.join(root, 'plugin-market', 'source-id');
    setup(keyDir);
    const realWriteFile = fs.promises.writeFile.bind(fs.promises);
    const realRename = fs.promises.rename.bind(fs.promises);
    let releaseFirstRename!: () => void;
    const firstRename = new Promise<void>((resolve) => { releaseFirstRename = resolve; });
    let releaseSecondWrite!: () => void;
    const secondWrite = new Promise<void>((resolve) => { releaseSecondWrite = resolve; });
    let writes = 0;
    let renames = 0;
    const writeSpy = vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (...args: Parameters<typeof fs.promises.writeFile>) => {
      writes += 1;
      if (writes === 2) {
        releaseFirstRename();
        await secondWrite;
      }
      return realWriteFile(...args);
    });
    const renameSpy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (...args: Parameters<typeof fs.promises.rename>) => {
      renames += 1;
      if (renames === 1) await firstRename;
      return realRename(...args);
    });
    try {
      const a = createMarketSourceIdOf(keyDir);
      const b = createMarketSourceIdOf(keyDir);
      const preparing = [a.prepare!(), b.prepare!()];
      await Promise.race(preparing);
      releaseSecondWrite();
      await Promise.all(preparing);
      const later = await preparedSourceIdOf(keyDir);
      const sourceKey = marketSourceKey({ type: 'local', path: path.join(root, 'market') });
      expect(a.keyId()).toMatch(/^[A-Za-z0-9_-]{12}$/);
      expect(b.keyId()).toBe(a.keyId());
      expect(later.keyId()).toBe(a.keyId());
      expect(b({ kind: 'local', sourceKey })).toBe(a({ kind: 'local', sourceKey }));
      expect(writes).toBe(2);
    } finally {
      writeSpy.mockRestore();
      renameSpy.mockRestore();
    }
  });

  it('treats a fetch record made with an earlier key as unverifiable until the next refresh', async () => {
    const root = makeRoot();
    const git = rewritingGit(() => 'https://github.com/acme/plugins.git');
    await identityManager(root, git.executor).addSource({ source: 'acme/plugins' });
    const before = (await identityManager(root, git.executor).discoverSource('hub')).sourceIdentity;
    expect(before).toMatchObject({ kind: 'git', repository: 'github.com/acme/plugins' });
    fs.writeFileSync(path.join(root, 'plugin-market', 'source-id', 'v1', 'key'), 'damaged');
    const manager = identityManager(root, git.executor);
    expect((await manager.discoverSource('hub')).sourceIdentity).toBeNull();
    await manager.refreshSource('hub');
    const after = (await identityManager(root, git.executor).discoverSource('hub')).sourceIdentity;
    expect(after).toMatchObject({ kind: 'git', repository: 'github.com/acme/plugins' });
    expect(after?.sourceId).not.toBe(before?.sourceId);
  });

  it('binds the source id to the actual fetch address: a rewrite to another repository changes it', async () => {
    const root = makeRoot();
    let target = 'https://mirror-a.example.test/tenant/plugins.git';
    const git = rewritingGit(() => target);
    const manager = identityManager(root, git.executor);
    await manager.addSource({ source: 'https://origin.example.test/acme/plugins.git' });
    const a = await manager.discoverSource('hub');
    expect(a.sourceIdentity).toEqual({ kind: 'git', repository: 'mirror-a.example.test/tenant/plugins', sourceId: expect.stringMatching(SOURCE_ID) });
    target = 'https://mirror-b.example.test/tenant/plugins.git';
    await manager.refreshSource('hub');
    const b = await manager.discoverSource('hub');
    expect(b.sourceIdentity).toMatchObject({ repository: 'mirror-b.example.test/tenant/plugins' });
    expect(b.sourceId).not.toBe(a.sourceId);
    expect(git.clones()).toBe(2);
  });

  it('keeps the source id when only the credentials injected by a rewrite change', async () => {
    const root = makeRoot();
    let token = 'ghp_SECRET_ONE';
    const git = rewritingGit(() => `https://${token}@github.com/acme/plugins.git`);
    const manager = identityManager(root, git.executor);
    await manager.addSource({ source: 'acme/plugins' });
    const first = await manager.discoverSource('hub');
    token = 'ghp_SECRET_TWO';
    await manager.refreshSource('hub');
    const second = await manager.discoverSource('hub');
    expect(second.sourceIdentity).toEqual(first.sourceIdentity);
    expect(first.sourceIdentity).toMatchObject({ kind: 'git', repository: 'github.com/acme/plugins' });
    const records = fs.readdirSync(path.join(root, 'sources'), { recursive: true })
      .map(String).filter((file) => file.endsWith('cindy-fetch-identity.json'))
      .map((file) => fs.readFileSync(path.join(root, 'sources', file), 'utf8'));
    expect(records.length).toBeGreaterThan(0);
    expect(`${JSON.stringify([first, second])}${records.join('')}`).not.toMatch(/SECRET|ghp_/);
  });

  it('collects the fetch address in the repository git fetches in, not only the global context', async () => {
    const root = makeRoot();
    const git = rewritingGit((cwd) => cwd ? 'https://mirror.example.test/tenant/plugins.git' : 'https://origin.example.test/acme/plugins.git');
    const manager = identityManager(root, git.executor);
    await manager.addSource({ source: 'https://origin.example.test/acme/plugins.git' });
    expect((await manager.discoverSource('hub')).sourceIdentity).toBeNull();
    expect(git.calls.some((call) => call[0] === 'ls-remote')).toBe(true);
  });

  it('collects the address while the clone is still on its initial branch, not only after detaching', async () => {
    const root = makeRoot();
    const git = rewritingGit((cwd, calls) => cwd && !calls?.some((call) => call[0] === 'checkout' && call.includes('--detach'))
      ? 'https://mirror.example.test/tenant/plugins.git'
      : 'https://origin.example.test/acme/plugins.git');
    const manager = identityManager(root, git.executor);
    await manager.addSource({ source: 'https://origin.example.test/acme/plugins.git', ref: 'v1.0.0' });
    expect((await manager.discoverSource('hub')).sourceIdentity).toBeNull();
  });

  it('does not verify a clone when a branch-conditional include could have applied mid-clone', async () => {
    const onbranch = 'user.name\nincludeif.onbranch:main.path\n';
    for (const [label, names, verified] of [
      ['rule only in the new repository', (cwd?: string) => (cwd ? onbranch : 'user.name\n'), false],
      ['rule in the global context', () => onbranch, false],
      ['config unreadable', () => null, false],
      ['only an unrelated includeIf', () => 'includeif.gitdir:~/work/.path\n', true],
    ] as const) {
      const root = makeRoot();
      const git = rewritingGit(() => 'https://origin.example.test/acme/plugins.git', undefined, names);
      const manager = identityManager(root, git.executor);
      await manager.addSource({ source: 'https://origin.example.test/acme/plugins.git' });
      const { sourceIdentity } = await manager.discoverSource('hub');
      expect(sourceIdentity === null, label).toBe(!verified);
    }
  });

  it.each([
    ['a trailing space', 'ssh://git@git.example.test/acme/plugins.git '],
    ['a trailing carriage return', 'ssh://git@git.example.test/acme/plugins.git\r'],
  ])('does not verify an address that git reports with %s', async (_label, reported) => {
    const root = makeRoot();
    const git = rewritingGit(() => reported);
    const manager = identityManager(root, git.executor);
    await manager.addSource({ source: 'https://origin.example.test/acme/plugins.git' });
    expect((await manager.discoverSource('hub')).sourceIdentity).toBeNull();
  });

  it('leaves the identity unverified when the fetch address changes around the clone', async () => {
    const root = makeRoot();
    let calls = 0;
    const git = rewritingGit(() =>
      (calls += 1) === 1 ? 'https://github.com/acme/plugins.git' : 'https://mirror.example.test/tenant/plugins.git');
    const flipping = identityManager(root, git.executor);
    await flipping.addSource({ source: 'acme/plugins' });
    expect((await flipping.discoverSource('hub')).sourceIdentity).toBeNull();
  });

  it('never records a fast-forward whose HEAD is not the fetched target', async () => {
    const root = makeRoot();
    let upstreamAt = 'abc123';
    const git = rewritingGit(() => 'https://github.com/acme/plugins.git', () => upstreamAt);
    const manager = identityManager(root, git.executor);
    await manager.addSource({ source: 'acme/plugins' });
    expect(git.clones()).toBe(1);
    upstreamAt = 'ancestor';
    await expect(manager.refreshSource('hub')).resolves.toMatchObject({ status: 'ok' });
    expect(git.clones()).toBe(2);
  });

  it('never lets a refreshed version inherit the previous fetch record', async () => {
    const root = makeRoot();
    let resolved: string | null = 'https://github.com/acme/plugins.git';
    const manager = identityManager(root, rewritingGit(() => resolved).executor);
    await manager.addSource({ source: 'acme/plugins' });
    expect((await manager.discoverSource('hub')).sourceIdentity).toMatchObject({ repository: 'github.com/acme/plugins' });
    resolved = null;
    await manager.refreshSource('hub');
    expect((await manager.discoverSource('hub')).sourceIdentity).toBeNull();
    resolved = 'https://mirror.example.test/tenant/plugins.git';
    await manager.refreshSource('hub');
    expect((await manager.discoverSource('hub')).sourceIdentity).toMatchObject({ repository: 'mirror.example.test/tenant/plugins' });
  });

  it('keeps a failed address resolution, which may echo an injected token, out of the logs', async () => {
    const root = makeRoot();
    logged.splice(0);
    const manager = identityManager(root, rewritingGit(() => null).executor);
    await manager.addSource({ source: 'acme/plugins' });
    await manager.refreshSource('hub');
    expect((await manager.discoverSource('hub')).sourceIdentity).toBeNull();
    expect(JSON.stringify(logged)).not.toMatch(/SECRET|ghp_/);
  });
});

describe('Windows refresh failure diagnostics', () => {
  const originalPlatform = process.platform;
  const url = 'https://git.example.test/acme/private-plugins.git';
  const source = { source: url, ref: 'secret-branch' };

  function simulateWindows(gitDirectory?: string) {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    vi.stubEnv('PATH', gitDirectory ?? '');
    vi.spyOn(os, 'homedir').mockReturnValue(path.join(path.parse(os.tmpdir()).root, 'cindy-unrelated-home'));
  }

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function failingGit(fail: (args: readonly string[], cwd?: string) => void) {
    const state = { failing: false, calls: [] as string[][] };
    const executor: GitExecutor = async (args, options) => {
      state.calls.push([...args]);
      if (state.failing) fail(args, options.cwd);
      if (args[0] === '--version') return { stdout: 'git version 2.53.0.windows.1\n', stderr: '' };
      if (args[0] === 'clone') writeMarketplace(String(args.at(-1)), 'hub', [{ rel: 'p', id: 'alpha' }]);
      return { stdout: args[0] === 'rev-parse' ? 'abc123\n' : '', stderr: '' };
    };
    return { executor, state };
  }

  function refreshLog(): Record<string, unknown> {
    const records = logged.filter((entry) => String((entry as unknown[])[0]).startsWith('marketplace refresh'));
    expect(records).toHaveLength(1);
    return (records[0] as unknown[])[1] as Record<string, unknown>;
  }

  const gitError = (fields: Record<string, unknown>) =>
    Object.assign(new Error(`Command failed: git clone ${url}`), {
      stderr: `fatal: '$GIT_DIR' too big for https://alice:ghp_SECRET@git.example.test/`, ...fields,
    });

  it('records the failed clone before cleanup without private values', async () => {
    const root = makeRoot();
    const programFiles = path.join(root, 'Program Files');
    const gitDirectory = path.join(programFiles, 'Git', 'cmd');
    fs.mkdirSync(gitDirectory, { recursive: true });
    fs.writeFileSync(path.join(gitDirectory, 'git.exe'), '');
    let target = '';
    const { executor, state } = failingGit((args) => {
      if (args[0] === 'fetch') throw gitError({ code: 1 });
      if (args[0] !== 'clone') return;
      target = String(args.at(-1));
      fs.mkdirSync(path.join(target, '.git'), { recursive: true });
      throw gitError({ code: 128, killed: false, signal: null });
    });
    const manager = makeManager(root, executor);
    await manager.addSource({ ...source, sparsePaths: ['secret-folder'] });
    logged.splice(0);
    state.failing = true;
    simulateWindows(gitDirectory);
    vi.stubEnv('ProgramFiles', programFiles);

    await expect(manager.refreshSource('hub')).rejects.toMatchObject({ code: 'MARKET_CLONE_FAILED' });

    expect(refreshLog()).toEqual({
      fallbackReason: 'update-checkout:MARKET_CLONE_FAILED',
      code: 'MARKET_CLONE_FAILED',
      gitVersion: '2.53.0.windows.1',
      gitLocation: 'program-files',
      gitPathBytes: Buffer.byteLength(path.join(gitDirectory, 'git.exe')),
      gitDirSet: null,
      gitDirBytes: null,
      gitArgs: 'clone --filter=blob:none --no-checkout <redacted:2>',
      outcome: 'exit',
      exitCode: 128,
      signal: null,
      errorCode: null,
      cwdKind: 'process',
      cwdBytes: Buffer.byteLength(process.cwd()),
      targetBytes: Buffer.byteLength(target),
      targetState: 'present',
      targetGitDirBytes: Buffer.byteLength(path.join(target, '.git')),
      targetGitDirState: 'present',
    });
    expect(JSON.stringify(logged)).not.toMatch(/SECRET|alice|secret-|example\.test|private-plugins|too big/);
    expect(JSON.stringify(logged)).not.toContain(JSON.stringify(root).slice(1, -1));
    expect(fs.existsSync(target)).toBe(false);
    expect((await manager.listSources())[0]).toMatchObject({ status: 'ok', pluginCount: 1 });
  });

  it.each([
    ['exit', { code: 3221225786, killed: false, signal: null }, { exitCode: 3221225786, signal: null, errorCode: null }],
    ['signal', { code: null, killed: false, signal: 'SIGKILL' }, { exitCode: null, signal: 'SIGKILL', errorCode: null }],
    ['timeout', { code: null, killed: true, signal: 'SIGTERM' }, { exitCode: null, signal: 'SIGTERM', errorCode: null }],
    ['git-not-found', { code: 'ENOENT' }, { exitCode: null, signal: null, errorCode: 'ENOENT' }],
    ['error', { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }, { exitCode: null, signal: null, errorCode: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }],
  ])('distinguishes a clone that ended with %s', async (outcome, fields, expected) => {
    const root = makeRoot();
    const { executor, state } = failingGit((args) => {
      if (args[0] === 'fetch' || args[0] === 'clone') throw gitError(fields);
    });
    const manager = makeManager(root, executor);
    await manager.addSource(source);
    logged.splice(0);
    state.failing = true;
    simulateWindows();

    await expect(manager.refreshSource('hub')).rejects.toMatchObject({ code: 'MARKET_CLONE_FAILED' });
    expect(refreshLog()).toMatchObject({
      outcome, ...expected, gitLocation: 'not-found', gitPathBytes: null,
      targetState: 'missing', targetGitDirState: 'missing',
    });
  });

  it.each([
    ['missing Git', gitError({ code: 'ENOENT' }), { outcome: 'git-not-found', errorCode: 'ENOENT' }],
    ['a version check timeout', gitError({ code: null, killed: true, signal: 'SIGTERM' }), { outcome: 'timeout', signal: 'SIGTERM' }],
  ])('records %s when the refresh stops before cloning', async (_label, error, expected) => {
    const root = makeRoot();
    const { executor, state } = failingGit(() => { throw error; });
    const manager = makeManager(root, executor);
    await manager.addSource(source);
    logged.splice(0);
    state.failing = true;
    simulateWindows();

    await expect(manager.refreshSource('hub')).rejects.toMatchObject({ code: 'MARKET_GIT_UNAVAILABLE' });
    expect(refreshLog()).toMatchObject({
      code: 'MARKET_GIT_UNAVAILABLE', gitVersion: null, gitLocation: 'not-found', gitArgs: '--version', ...expected,
    });
  });

  it('names the later command that failed and the directory it ran in', async () => {
    const root = makeRoot();
    let cwd = '';
    const { executor, state } = failingGit((args, dir) => {
      if (args[0] === 'fetch') throw gitError({ code: 1 });
      if (args[0] !== 'checkout') return;
      cwd = String(dir);
      throw gitError({ code: 1 });
    });
    const manager = makeManager(root, executor);
    await manager.addSource(source);
    logged.splice(0);
    state.failing = true;
    simulateWindows();

    await expect(manager.refreshSource('hub')).rejects.toMatchObject({ code: 'MARKET_CLONE_FAILED' });
    expect(refreshLog()).toMatchObject({
      gitArgs: 'checkout --detach <redacted:1>', exitCode: 1, cwdKind: 'staging',
      cwdBytes: Buffer.byteLength(cwd), targetBytes: Buffer.byteLength(cwd),
      targetState: 'present', targetGitDirState: 'missing',
    });
  });

  it('does not blame a missing Git when moving the finished clone fails', async () => {
    const root = makeRoot();
    const { executor, state } = failingGit((args) => {
      if (args[0] === 'fetch') throw gitError({ code: 1 });
      if (args[0] !== 'clone') return;
      vi.spyOn(fs.promises, 'rename').mockRejectedValue(Object.assign(new Error('gone'), { code: 'ENOENT' }));
    });
    const manager = makeManager(root, executor);
    await manager.addSource(source);
    logged.splice(0);
    state.failing = true;
    simulateWindows();

    await expect(manager.refreshSource('hub')).rejects.toMatchObject({ code: 'MARKET_CLONE_FAILED' });
    expect(refreshLog()).toMatchObject({
      gitArgs: null, outcome: 'error', errorCode: 'ENOENT', exitCode: null, cwdKind: null, cwdBytes: null, targetState: 'present',
    });
  });

  it('keeps the original error, cleanup and cached version when diagnostics cannot be read', async () => {
    const root = makeRoot();
    let target = '';
    const { executor, state } = failingGit((args) => {
      if (args[0] === 'fetch') throw gitError({ code: 1 });
      if (args[0] !== 'clone') return;
      target = String(args.at(-1));
      fs.mkdirSync(target, { recursive: true });
      vi.spyOn(process, 'cwd').mockImplementation(() => { throw new Error('cwd is gone'); });
      vi.spyOn(fs.promises, 'lstat').mockRejectedValue(Object.assign(new Error('denied'), { code: 'EACCES' }));
      vi.spyOn(fs.promises, 'stat').mockRejectedValue(Object.assign(new Error('denied'), { code: 'EACCES' }));
      throw gitError({ code: 128, stderr: 'Authentication failed' });
    });
    const manager = makeManager(root, executor);
    await manager.addSource(source);
    logged.splice(0);
    state.failing = true;
    simulateWindows(path.join(root, 'git'));

    await expect(manager.refreshSource('hub')).rejects.toMatchObject({ code: 'MARKET_CLONE_AUTH_FAILED' });
    expect(refreshLog()).toMatchObject({
      exitCode: 128, cwdBytes: null, targetState: 'unknown', targetGitDirState: 'unknown', gitLocation: 'unknown',
    });
    vi.restoreAllMocks();
    expect(fs.existsSync(target)).toBe(false);
    expect((await manager.listSources())[0]).toMatchObject({ status: 'ok', pluginCount: 1 });
  });

  it('adds no Git command or log on a successful refresh', async () => {
    const root = makeRoot();
    const { executor, state } = failingGit(() => undefined);
    const manager = makeManager(root, executor);
    await manager.addSource(source);
    logged.splice(0);
    state.calls.splice(0);
    simulateWindows();

    await manager.refreshSource('hub');
    expect(state.calls.map((args) => args[0])).toEqual(
      ['--version', 'ls-remote', 'fetch', 'reset', 'rev-parse', 'rev-parse', 'ls-remote'],
    );
    expect(logged).toEqual([]);
  });
});

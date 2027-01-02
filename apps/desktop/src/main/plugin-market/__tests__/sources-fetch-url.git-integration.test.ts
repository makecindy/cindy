import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { marketSourceKey, pluginMarketFetchAddress, pluginMarketRepositoryFromUrl, type MarketSource } from '../../../shared/pluginMarket';
import { MarketSourceManager, marketCloneSlug } from '../sources/index';
import { cloneMarketplace, hasBranchConditionalConfig, resolveFetchUrl, type GitExecutor } from '../sources/git';
import { MarketSourceStore } from '../sources/store';

const warnings = vi.hoisted(() => [] as unknown[][]);
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ info: () => undefined, warn: (...args: unknown[]) => { warnings.push(args); }, error: () => undefined }),
}));

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function isolatedGit(config: string | ((root: string) => string)): {
  executor: GitExecutor; root: string; setConfig: (text: string) => void; env: NodeJS.ProcessEnv;
} {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-fetch-url-'))).split(path.sep).join('/');
  roots.push(root);
  const globalConfig = path.join(root, 'gitconfig');
  const setConfig = (text: string) => fs.writeFileSync(globalConfig, `[init]\n\tdefaultBranch = main\n${text}`);
  setConfig(typeof config === 'string' ? config : config(root));
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: root,
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.test',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.test',
    LC_ALL: 'C',
  };
  const executor: GitExecutor = (args, options) =>
    new Promise((resolve, reject) => {
      execFile('git', ['-c', 'core.longpaths=true', ...args], { cwd: options.cwd ?? root, timeout: options.timeoutMs, env }, (error, stdout, stderr) => {
        if (error) reject(Object.assign(error, { stderr }));
        else resolve({ stdout, stderr });
      });
    });
  return { executor, root, setConfig, env };
}

describe('resolveFetchUrl with real git', () => {
  it('follows an insteadOf rewrite to another repository', async () => {
    const { executor, root } = isolatedGit(
      '[url "https://mirror.example.test/tenant/"]\n\tinsteadOf = https://origin.example.test/acme/\n',
    );
    const resolved = await resolveFetchUrl('https://origin.example.test/acme/plugins.git', executor);
    expect(pluginMarketRepositoryFromUrl(resolved)).toBe('mirror.example.test/tenant/plugins');
    const repo = path.join(root, 'repo');
    await executor(['init', '-q', repo], { timeoutMs: 10_000 });
    await executor(['remote', 'add', 'origin', 'https://origin.example.test/acme/plugins.git'], { cwd: repo, timeoutMs: 10_000 });
    expect(pluginMarketRepositoryFromUrl(await resolveFetchUrl('origin', executor, repo))).toBe('mirror.example.test/tenant/plugins');
  });

  it('keeps a token injected by an insteadOf rewrite out of the repository identity', async () => {
    const { executor } = isolatedGit('[url "https://ghp_SECRET@github.com/"]\n\tinsteadOf = https://github.com/\n');
    const resolved = await resolveFetchUrl('https://github.com/acme/plugins.git', executor);
    expect(resolved).toContain('ghp_SECRET');
    expect(pluginMarketRepositoryFromUrl(resolved)).toBe('github.com/acme/plugins');
  });
});

describe('fetch address whitelist against git URL parsing', () => {
  function gitHost(env: NodeJS.ProcessEnv, cwd: string, url: string): Promise<string | null> {
    return new Promise((resolve) => {
      const child = execFile('git', ['-c', 'credential.helper=!f() { cat >&2; }; f', 'credential', 'fill'],
        { cwd, env, timeout: 10_000 }, (_error, _stdout, stderr) => resolve(/^host=(.*)$/m.exec(String(stderr))?.[1] ?? null));
      child.stdin?.end(`url=${url}\n\n`);
    });
  }
  it('accepts only addresses whose host and port match what git parses', async () => {
    const { env, root } = isolatedGit('');
    const accepted = [
      'https://git.example.test/acme/plugins.git',
      'https://ghp_ONE@git.example.test/acme/plugins.git',
      'https://git.example.test:8443/acme/plugins.git',
      'HTTPS://Git.Example.TEST/acme/plugins.git',
      'http://git.example.test/acme/plugins/',
    ];
    const ambiguous = [
      'https://git.example.test?@evil.example/acme/plugins.git',
      'https://git.example.test#@evil.example/acme/plugins.git',
      'https://git.example.test/@evil.example/acme/plugins.git',
    ];
    for (const url of accepted) {
      const address = pluginMarketFetchAddress(url);
      expect(address, url).not.toBeNull();
      const parsed = await gitHost(env, root, url);
      expect(parsed?.toLowerCase(), url).toBe(address!.port ? `${address!.host}:${address!.port}` : address!.host);
    }
    for (const url of ambiguous) {
      expect(await gitHost(env, root, url), url).toBe('git.example.test');
      expect(pluginMarketFetchAddress(url), url).toBeNull();
      expect(pluginMarketRepositoryFromUrl(url), url).toBeNull();
    }
  });
});

describe('fetch address context and refresh target with real git', () => {
  it('sees an includeIf rewrite only inside the cache repository, so a global resolution alone is not enough', async () => {
    const { executor, root } = isolatedGit((dir) => {
      fs.writeFileSync(path.join(dir, 'inner.gitconfig'),
        '[url "https://mirror.example.test/tenant/"]\n\tinsteadOf = https://origin.example.test/acme/\n');
      return `[includeIf "gitdir:**/sources/"]\n\tpath = "${dir}/inner.gitconfig"\n`;
    });
    const repo = path.join(root, 'sources', 'repo');
    fs.mkdirSync(repo, { recursive: true });
    await executor(['init', '-q', repo], { timeoutMs: 10_000 });
    await executor(['remote', 'add', 'origin', 'https://origin.example.test/acme/plugins.git'], { cwd: repo, timeoutMs: 10_000 });
    const outside = await resolveFetchUrl('https://origin.example.test/acme/plugins.git', executor);
    const inside = await resolveFetchUrl('origin', executor, repo);
    expect(pluginMarketRepositoryFromUrl(outside)).toBe('origin.example.test/acme/plugins');
    expect(pluginMarketRepositoryFromUrl(inside)).toBe('mirror.example.test/tenant/plugins');
  });

  it('sees an onbranch rewrite only while on that branch, so the address must be sampled before detaching', async () => {
    const { executor, root } = isolatedGit((dir) => {
      fs.writeFileSync(path.join(dir, 'inner.gitconfig'),
        '[url "https://mirror.example.test/tenant/"]\n\tinsteadOf = https://origin.example.test/acme/\n');
      return `[includeIf "onbranch:main"]\n\tpath = "${dir}/inner.gitconfig"\n`;
    });
    const repo = path.join(root, 'repo');
    const git = (args: string[]) => executor(args, { cwd: repo, timeoutMs: 10_000 });
    await executor(['init', '-q', repo], { timeoutMs: 10_000 });
    await git(['remote', 'add', 'origin', 'https://origin.example.test/acme/plugins.git']);
    await git(['commit', '-q', '--allow-empty', '-m', 'first']);
    expect(pluginMarketRepositoryFromUrl(await resolveFetchUrl('origin', executor, repo))).toBe('mirror.example.test/tenant/plugins');
    await git(['checkout', '-q', '--detach']);
    expect(pluginMarketRepositoryFromUrl(await resolveFetchUrl('origin', executor, repo))).toBe('origin.example.test/acme/plugins');
  });

  it('cannot see an onbranch rewrite that applied only mid-clone, but detects that such a rule exists', async () => {
    const { executor, root, setConfig } = isolatedGit('');
    const git = (args: string[], cwd?: string) => executor(args, { ...(cwd ? { cwd } : {}), timeoutMs: 30_000 });
    for (const name of ['a', 'b']) {
      const work = path.join(root, `work-${name}`);
      await git(['init', '-q', '-b', 'master', work]);
      fs.writeFileSync(path.join(work, 'marker'), name);
      await git(['add', '-A'], work);
      await git(['commit', '-q', '-m', name], work);
      await git(['clone', '-q', '--bare', work, path.join(root, `${name}.git`)]);
    }
    const configured = pathToFileURL(path.join(root, 'a.git')).href;
    fs.writeFileSync(path.join(root, 'inner.gitconfig'),
      `[url "${pathToFileURL(path.join(root, 'b.git')).href}"]\n\tinsteadOf = ${configured}\n`);
    setConfig(`[includeIf "onbranch:main"]\n\tpath = "${root}/inner.gitconfig"\n`);

    const samples = [await resolveFetchUrl(configured, executor)];
    const dest = path.join(root, 'sources', 'clone');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    await cloneMarketplace({ url: configured, sparsePaths: [] }, dest, executor, async (repoDir) => {
      samples.push(await resolveFetchUrl('origin', executor, repoDir));
    });
    samples.push(await resolveFetchUrl(configured, executor));
    expect(new Set(samples)).toEqual(new Set([configured]));
    expect(['a', 'b']).toContain(fs.readFileSync(path.join(dest, 'marker'), 'utf8'));
    expect(await hasBranchConditionalConfig(executor)).toBe(true);
    expect(await hasBranchConditionalConfig(executor, dest)).toBe(true);
    setConfig('');
    expect(await hasBranchConditionalConfig(executor)).toBe(false);
  });

  it('clones afresh under a long cache path when the rewritten repository is behind the cached commit', async () => {
    const { executor, root, setConfig, env } = isolatedGit('');
    env.GIT_ALLOW_PROTOCOL = 'file';
    const name = 'windows-market-cache';
    const git = (args: string[], cwd?: string) => executor(args, { ...(cwd ? { cwd } : {}), timeoutMs: 30_000 });
    const work = path.join(root, 'work');
    await git(['init', '-q', work]);
    fs.mkdirSync(path.join(work, 'p'), { recursive: true });
    fs.writeFileSync(path.join(work, 'p', 'ghost.json'), JSON.stringify({ schemaVersion: 2, id: 'alpha', name: 'Alpha', version: '1.0.0', entry: 'main.js', slots: ['notify'] }));
    fs.writeFileSync(path.join(work, 'p', 'main.js'), '// entry');
    fs.mkdirSync(path.join(work, '.agents', 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(work, '.agents', 'plugins', 'marketplace.json'), JSON.stringify({ name, plugins: [{ name: 'alpha', source: 'p' }] }));
    await git(['add', '-A'], work);
    await git(['commit', '-q', '-m', 'first'], work);
    const first = (await git(['rev-parse', 'HEAD'], work)).stdout.trim();
    fs.writeFileSync(path.join(work, 'README.md'), 'second');
    await git(['add', '-A'], work);
    await git(['commit', '-q', '-m', 'second'], work);
    await git(['clone', '-q', '--bare', work, path.join(root, 'a.git')]);
    await git(['clone', '-q', '--bare', work, path.join(root, 'b.git')]);
    await git(['update-ref', 'refs/heads/main', first], path.join(root, 'b.git'));

    const configured = 'https://origin.example.test/acme/plugins.git';
    const source: MarketSource = { type: 'git', url: configured, sparsePaths: [] };
    const slug = marketCloneSlug(name, source);
    const baseCloneRoot = path.join(root, 'sources');
    const legacyClonePath = path.join(baseCloneRoot, slug, 'incoming', `${'x'.repeat(24)}.staging-${'x'.repeat(36)}`);
    const padding = 218 - legacyClonePath.length;
    const cloneRoot = process.platform === 'win32' && padding > 1
      ? path.join(baseCloneRoot, 'x'.repeat(padding - 1))
      : baseCloneRoot;
    const rewriteTo = (bare: string) => setConfig(`[url "${pathToFileURL(path.join(root, bare)).href}"]\n\tinsteadOf = ${configured}\n`);
    rewriteTo('a.git');
    const store = new MarketSourceStore(path.join(root, 'sources.v1.json'));
    const manager = new MarketSourceManager({ store, cloneRoot, homeDir: root, gitExecutor: executor });
    await manager.addSource({ source: configured });
    const slot = path.join(cloneRoot, slug);
    const currentHead = async () => {
      const version = fs.readFileSync(path.join(slot, 'current'), 'utf8').trim();
      return (await git(['rev-parse', 'HEAD'], path.join(slot, 'versions', version))).stdout.trim();
    };
    expect(await currentHead()).not.toBe(first);

    rewriteTo('b.git');
    await manager.refreshSource(name);
    expect(await currentHead()).toBe(first);
    expect(store.get(name)?.lastRevision).toBe(first);
    expect(fs.readdirSync(path.join(slot, 'incoming'))).toEqual([]);
    expect(marketSourceKey(store.get(name)!.source)).toContain(configured);
  });
});

describe('refresh diagnostics with real git', () => {
  const platform = process.platform;
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    vi.unstubAllEnvs();
  });

  it('records the real exit code, version and inherited GIT_DIR of a failed clone', async () => {
    const { executor, root, env } = isolatedGit('');
    const missing = pathToFileURL(path.join(root, 'missing-repository.git')).href;
    const store = new MarketSourceStore(path.join(root, 'sources.v1.json'));
    store.add({
      name: 'diag-hub', addedAt: '2026-01-01T00:00:00.000Z', lastSyncedAt: null, lastRevision: null,
      source: { type: 'git', url: missing, sparsePaths: [] },
    });
    const version = (await executor(['--version'], { timeoutMs: 10_000 })).stdout;
    const inherited = path.join(root, 'inherited-git-dir');
    vi.stubEnv('GIT_CONFIG_GLOBAL', env.GIT_CONFIG_GLOBAL);
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('GIT_DIR', inherited);
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    warnings.splice(0);

    const manager = new MarketSourceManager({ store, cloneRoot: path.join(root, 'sources'), homeDir: root });
    await expect(manager.refreshSource('diag-hub')).rejects.toMatchObject({ code: expect.stringMatching(/^MARKET_CLONE_/) });

    expect(warnings).toHaveLength(1);
    const fields = warnings[0]![1] as Record<string, unknown>;
    expect(fields).toMatchObject({
      fallbackReason: 'no-current-version', gitArgs: 'clone <redacted:2>', outcome: 'exit', exitCode: 128,
      gitDirSet: true, gitDirBytes: Buffer.byteLength(inherited), targetState: 'missing', targetGitDirState: 'missing',
    });
    expect(version).toContain(`git version ${String(fields.gitVersion)}`);
    expect(JSON.stringify(warnings)).not.toContain('missing-repository');
    expect(JSON.stringify(warnings)).not.toContain(root);
  });
});

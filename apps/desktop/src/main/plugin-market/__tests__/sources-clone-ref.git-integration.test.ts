import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { cloneMarketplace, MarketGitError, type GitExecutor } from '../sources/git';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function createIsolatedGit(): { root: string; executor: GitExecutor } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-market-ref-')));
  roots.push(root);
  const globalConfig = path.join(root, 'gitconfig');
  fs.writeFileSync(globalConfig, '[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n');
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '',
    HOME: root,
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.test',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.test',
    LC_ALL: 'C',
  };
  const executor: GitExecutor = (args, options) =>
    new Promise((resolve, reject) => {
      execFile(
        'git',
        ['-c', 'core.longpaths=true', ...args],
        { cwd: options.cwd ?? root, timeout: options.timeoutMs, env },
        (error, stdout, stderr) => {
          if (error) reject(Object.assign(error, { stderr }));
          else resolve({ stdout, stderr });
        },
      );
    });
  return { root, executor };
}

async function createUpstreamBareRepo(root: string, executor: GitExecutor) {
  const work = path.join(root, 'upstream-work');
  const bare = path.join(root, 'upstream.git');
  const git = (args: string[], cwd?: string) =>
    executor(args, { ...(cwd ? { cwd } : {}), timeoutMs: 30_000 });

  await git(['init', '-q', '-b', 'main', work]);
  fs.mkdirSync(path.join(work, 'plugins', 'a'), { recursive: true });
  fs.writeFileSync(path.join(work, 'plugins', 'a', 'marker.txt'), 'main-v1\n');
  await git(['add', '-A'], work);
  await git(['commit', '-q', '--no-gpg-sign', '-m', 'main commit'], work);
  const mainOid = (await git(['rev-parse', 'HEAD'], work)).stdout.trim();

  await git(['checkout', '-q', '-b', 'dev'], work);
  fs.writeFileSync(path.join(work, 'plugins', 'a', 'marker.txt'), 'dev-content\n');
  await git(['add', '-A'], work);
  await git(['commit', '-q', '--no-gpg-sign', '-m', 'dev commit'], work);
  const devOid = (await git(['rev-parse', 'HEAD'], work)).stdout.trim();

  await git(['checkout', '-q', '-b', 'release/v2', 'main'], work);
  fs.writeFileSync(path.join(work, 'plugins', 'a', 'marker.txt'), 'release-branch\n');
  await git(['add', '-A'], work);
  await git(['commit', '-q', '--no-gpg-sign', '-m', 'release branch commit'], work);
  const releaseOid = (await git(['rev-parse', 'HEAD'], work)).stdout.trim();

  await git(['checkout', '-q', '-b', 'v2', 'main'], work);
  fs.writeFileSync(path.join(work, 'plugins', 'a', 'marker.txt'), 'branch-named-v2\n');
  await git(['add', '-A'], work);
  await git(['commit', '-q', '--no-gpg-sign', '-m', 'branch v2'], work);

  await git(['checkout', '-q', 'main'], work);
  fs.writeFileSync(path.join(work, 'plugins', 'a', 'marker.txt'), 'tag-v2-content\n');
  await git(['add', '-A'], work);
  await git(['commit', '-q', '--no-gpg-sign', '-m', 'tag v2 commit'], work);
  const tagV2Oid = (await git(['rev-parse', 'HEAD'], work)).stdout.trim();
  await git(['tag', '-a', 'v2', '-m', 'release v2'], work);
  await git(['reset', '-q', '--hard', mainOid], work);

  await git(['clone', '-q', '--bare', work, bare]);
  return {
    url: pathToFileURL(bare).href,
    mainOid,
    devOid,
    releaseOid,
    tagV2Oid,
  };
}

describe('cloneMarketplace remote ref checkout (git integration)', () => {
  it.each([
    { label: 'plain clone', sparsePaths: [] as string[] },
    { label: 'sparse clone', sparsePaths: ['plugins/a'] },
  ])('checks out non-default branch short names, tags, SHAs, and origin-prefixed refs in $label', async ({ sparsePaths }) => {
    const { root, executor } = createIsolatedGit();
    const upstream = await createUpstreamBareRepo(root, executor);

    const cases = [
      { name: 'short-dev', ref: 'dev', oid: upstream.devOid, marker: 'dev-content\n' },
      { name: 'nested-branch', ref: 'release/v2', oid: upstream.releaseOid, marker: 'release-branch\n' },
      { name: 'tag-priority', ref: 'v2', oid: upstream.tagV2Oid, marker: 'tag-v2-content\n' },
      { name: 'default-main', ref: 'main', oid: upstream.mainOid, marker: 'main-v1\n' },
      { name: 'commit-sha', ref: upstream.devOid, oid: upstream.devOid, marker: 'dev-content\n' },
      { name: 'origin-prefixed', ref: 'origin/dev', oid: upstream.devOid, marker: 'dev-content\n' },
      { name: 'default-omitted', ref: undefined, oid: upstream.mainOid, marker: 'main-v1\n' },
    ];

    for (const item of cases) {
      const dest = path.join(root, 'clones', item.name);
      const rev = await cloneMarketplace(
        { url: upstream.url, ...(item.ref ? { ref: item.ref } : {}), sparsePaths },
        dest,
        executor,
      );
      expect(rev, item.name).toBe(item.oid);
      expect(fs.readFileSync(path.join(dest, 'plugins', 'a', 'marker.txt'), 'utf8'), item.name).toBe(
        item.marker,
      );
    }

    const missingDest = path.join(root, 'clones', 'missing-ref');
    await expect(
      cloneMarketplace(
        { url: upstream.url, ref: 'does-not-exist', sparsePaths },
        missingDest,
        executor,
      ),
    ).rejects.toBeInstanceOf(MarketGitError);
    expect(fs.existsSync(missingDest)).toBe(false);
    expect(
      fs.readdirSync(path.dirname(missingDest)).filter((entry) => entry.includes('staging')),
    ).toEqual([]);
  });
});

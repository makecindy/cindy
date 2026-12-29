import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

import { resolvePreferredSourceRef } from '../freshBase';

let root = '';
let remoteDir = '';
let repoDir = '';
let peerDir = '';
let mappedDir = '';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

async function commit(cwd: string, file: string, message: string): Promise<string> {
  await fs.writeFile(path.join(cwd, file), `${message}\n`);
  git(cwd, 'add', file);
  git(cwd, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
}

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-preferred-src-'));
  remoteDir = path.join(root, 'remote.git');
  repoDir = path.join(root, 'repo');
  peerDir = path.join(root, 'peer');
  await fs.writeFile(path.join(root, 'gitconfig'), '[user]\n\tname = Cindy Test\n\temail = test@example.invalid\n');
  vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(root, 'gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');

  git(root, 'init', '-q', '--bare', '-b', 'main', remoteDir);
  git(root, 'clone', '-q', remoteDir, repoDir);
  await commit(repoDir, 'a.txt', 'init');
  git(repoDir, 'push', '-q', 'origin', 'main');
  git(repoDir, 'switch', '-q', '-c', 'team/feature');
  await commit(repoDir, 'b.txt', 'feature base');
  git(repoDir, 'push', '-q', '-u', 'origin', 'team/feature');
  git(repoDir, 'branch', 'release', 'main');
  git(repoDir, 'push', '-q', 'origin', 'release');
  git(repoDir, 'switch', '-q', 'main');
  git(root, 'clone', '-q', remoteDir, peerDir);
  mappedDir = path.join(root, 'mapped');
  git(root, 'clone', '-q', remoteDir, mappedDir);
  git(mappedDir, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/cache/*');
  git(mappedDir, 'fetch', '-q', 'origin');
  git(mappedDir, 'switch', '-q', '-c', 'release', 'origin/cache/release');
  git(mappedDir, 'config', 'branch.release.remote', 'origin');
  git(mappedDir, 'config', 'branch.release.merge', 'refs/heads/release');
});

afterAll(async () => {
  vi.unstubAllEnvs();
  if (root) await fs.rm(root, { recursive: true, force: true });
});

describe('resolvePreferredSourceRef against real git', () => {
  it('custom fetch refspec mapping → fetches the upstream branch into its mapped tracking ref', async () => {
    git(peerDir, 'fetch', '-q', 'origin');
    git(peerDir, 'switch', '-q', '-c', 'release', 'origin/release');
    const newest = await commit(peerDir, 'mapped.txt', 'mapped progress');
    git(peerDir, 'push', '-q', 'origin', 'release');

    expect(await resolvePreferredSourceRef(mappedDir, 'release'))
      .toEqual({ sourceBranch: 'refs/remotes/origin/cache/release', fetched: true });
    expect(git(mappedDir, 'rev-parse', 'refs/remotes/origin/cache/release')).toBe(newest);
  });

  it('local preference behind its remote → fetches and bases on the newest remote commit', async () => {
    git(peerDir, 'switch', '-q', 'team/feature');
    const newest = await commit(peerDir, 'c.txt', 'peer progress');
    git(peerDir, 'push', '-q', 'origin', 'team/feature');

    const res = await resolvePreferredSourceRef(repoDir, 'team/feature');
    expect(res).toEqual({ sourceBranch: 'refs/remotes/origin/team/feature', fetched: true });
    expect(git(repoDir, 'rev-parse', 'refs/remotes/origin/team/feature')).toBe(newest);
    expect(git(repoDir, 'rev-parse', 'refs/heads/team/feature')).not.toBe(newest);
  });

  it('origin/<branch> preference resolves to the same fresh remote ref', async () => {
    expect(await resolvePreferredSourceRef(repoDir, 'origin/team/feature'))
      .toEqual({ sourceBranch: 'refs/remotes/origin/team/feature', fetched: true });
  });

  it('local preference with unpushed commits on top of the remote → keeps the local branch', async () => {
    git(repoDir, 'switch', '-q', 'team/feature');
    git(repoDir, 'merge', '-q', '--ff-only', 'refs/remotes/origin/team/feature');
    await commit(repoDir, 'd.txt', 'local only');
    git(repoDir, 'switch', '-q', 'main');

    expect(await resolvePreferredSourceRef(repoDir, 'team/feature')).toMatchObject({
      sourceBranch: 'team/feature',
      fetched: true,
      reason: 'local-ahead-of-remote',
      staleBase: {
        code: 'local-ahead',
        legacyReason: 'local-ahead-of-remote',
        remote: 'origin',
        remoteBranch: 'team/feature',
      },
    });
  });

  it('remote unreachable → falls back to the local copy and reports it was not refreshed', async () => {
    git(repoDir, 'remote', 'set-url', 'origin', path.join(root, 'missing.git'));
    try {
      expect(await resolvePreferredSourceRef(repoDir, 'team/feature')).toMatchObject({
        sourceBranch: 'team/feature',
        fetched: false,
        reason: 'fetch-failed',
        staleBase: {
          legacyReason: 'fetch-failed',
          remote: 'origin',
          remoteBranch: 'team/feature',
        },
      });
    } finally {
      git(repoDir, 'remote', 'set-url', 'origin', remoteDir);
    }
  });

  it('branch deleted on the remote → local branch kept and flagged; remote form falls back', async () => {
    git(peerDir, 'push', '-q', 'origin', '--delete', 'team/feature');
    expect(await resolvePreferredSourceRef(repoDir, 'team/feature')).toMatchObject({
      sourceBranch: 'team/feature',
      fetched: false,
      reason: 'not-on-remote',
      staleBase: {
        code: 'not-on-remote',
        legacyReason: 'not-on-remote',
        remote: 'origin',
        remoteBranch: 'team/feature',
      },
    });
    expect(await resolvePreferredSourceRef(repoDir, 'origin/team/feature')).toBeNull();
  });

  it('branch gone locally and on the remote → null so the default branch is used', async () => {
    git(repoDir, 'branch', '-q', '-D', 'team/feature');
    expect(await resolvePreferredSourceRef(repoDir, 'team/feature')).toBeNull();
  });
});

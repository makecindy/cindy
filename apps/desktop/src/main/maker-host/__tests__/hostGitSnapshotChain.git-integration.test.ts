import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

const CHAIN_TIMEOUT_MS = 60_000;

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, {
  cwd,
  encoding: 'utf8',
  env: { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' },
}).trim();

describe('a savepoint chain the desktop started, continued by the Host', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'host-snapshot-chain-')));
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it('keeps one ref, in order, and one owner attempt journal', async () => {
    const profile = path.join(root, 'profile');
    const repo = path.join(root, 'repo');
    fs.mkdirSync(profile);
    fs.mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
    git(repo, 'add', 'a.txt');
    git(repo, 'commit', '-q', '-m', 'init');

    const hostAuth = '../../../../../host/src/agent/claude-auth.mjs';
    const hostSnapshot = '../../../../../host/src/agent/git-snapshot.ts';
    const { configureHostOwner } = (await import(/* @vite-ignore */ hostAuth)) as {
      configureHostOwner(options: { userDataDir: string; ownerId: string }): void;
    };
    const { createHostGitSnapshot } = (await import(/* @vite-ignore */ hostSnapshot)) as {
      createHostGitSnapshot(maker: unknown, deps: unknown): {
        onTurnStart(id: string): Promise<void>;
        onTurnEnd(id: string): Promise<void>;
      };
    };
    configureHostOwner({ userDataDir: profile, ownerId: 'chain-owner' });
    const { createGitSnapshotCoordinator } = await import('../git-snapshot-host.js');
    const { listShadowSavepoints } = await import('../../git-snapshot/gitSnapshotService.js');
    const { ownerScopedUserDataPath } = await import('../../appSessionState.js');

    const meta = { workDir: repo, agentKind: 'claude-code' };
    const desktop = createGitSnapshotCoordinator(
      { getSessionMeta: async () => meta } as never,
      { getLatestUserMessage: async () => ({ clientId: 'u-desktop' }) },
    );
    await desktop.onTurnStart('task-chain');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n');
    await desktop.onTurnEnd('task-chain');

    const host = createHostGitSnapshot({ getSessionMeta: async () => meta },
      { getLatestUserMessage: async () => ({ clientId: 'u-host' }) });
    await host.onTurnStart('task-chain');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'three\n');
    await host.onTurnEnd('task-chain');

    expect(git(repo, 'for-each-ref', '--format=%(refname)', 'refs/cindy/savepoints/')).toBe('refs/cindy/savepoints/task-chain');
    const { entries } = await listShadowSavepoints(repo, 'task-chain');
    expect(entries.map((entry) => [entry.anchor, entry.label])).toEqual([
      ['u-host', '改动 a.txt'],
      ['u-host', '本轮开始时的工作区基线'],
      ['u-desktop', '改动 a.txt'],
      ['u-desktop', '本轮开始时的工作区基线'],
    ]);
    expect(entries[0]!.baselineCommit).toBe(entries[1]!.commit);

    const attemptsRoot = path.join(ownerScopedUserDataPath(), 'git-snapshot-attempts');
    const dirs = fs.readdirSync(attemptsRoot);
    expect(dirs).toHaveLength(1);
    const anchors = fs.readdirSync(path.join(attemptsRoot, dirs[0]!))
      .map((file) => JSON.parse(fs.readFileSync(path.join(attemptsRoot, dirs[0]!, file), 'utf8')).anchor)
      .sort();
    expect(anchors).toEqual(['u-desktop', 'u-host']);
  }, CHAIN_TIMEOUT_MS);
});

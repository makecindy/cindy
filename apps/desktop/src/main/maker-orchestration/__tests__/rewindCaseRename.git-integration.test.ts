import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const dbState = vi.hoisted(() => ({
  selectQueue: [] as unknown[][],
  txCalls: [] as Array<{ name: string; args: unknown }>,
}));

vi.mock('../../localDb/client/current', () => {
  const makeChain = (rows: unknown[]) => {
    const chain: Record<string, unknown> = {};
    for (const key of ['from', 'where', 'orderBy', 'limit', 'leftJoin', 'groupBy']) {
      chain[key] = () => chain;
    }
    chain.then = (resolve: (value: unknown) => unknown, reject: (err: unknown) => unknown) =>
      Promise.resolve(rows).then(resolve, reject);
    return chain;
  };
  const fakeClient = {
    drizzle: {
      select: vi.fn(() => makeChain(dbState.selectQueue.shift() ?? [])),
    },
    tx: vi.fn((name: string, args: unknown) => {
      dbState.txCalls.push({ name, args });
      return Promise.resolve(['client-1']);
    }),
    queryOne: vi.fn(async () => ({ cleared_at: null as number | null, created_at: null as number | null })),
  };
  return {
    getDbClient: () => fakeClient,
    tryGetDbClient: () => fakeClient,
  };
});

vi.mock('../../device-link/broadcast-tap', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../device-link/broadcast-tap')>()),
  captureDataOwnerBroadcastScope: () => ({}),
  isDataOwnerBroadcastScopeCurrent: () => true,
  tapWindowBroadcast: vi.fn(),
  setBroadcastTapListener: vi.fn(),
}));
vi.mock('../../remote-agent/controller/nativeHistoryBackup', () => ({
  scheduleNativeHistoryBackupCleanup: vi.fn(),
}));
vi.mock('../../maker-host/claude-background-command-work-sync', () => ({
  syncBackgroundCommandWork: vi.fn(),
}));
vi.mock('../../git-context/prRefsStore', () => ({
  recomputePrRefsForSession: vi.fn(async () => undefined),
}));
vi.mock('../../subscription-accounts/store', () => ({
  readBoundClaudeConfigDir: vi.fn(() => undefined),
}));
vi.mock('../claudeTranscriptAnchors', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../claudeTranscriptAnchors')>()),
  loadClaudeTranscriptAnchorIndex: vi.fn(async () => null),
}));

import { createShadowSavepoint } from '../../git-snapshot/gitSnapshotService';
import { gitExec } from '../../worktree/gitExec';
import { createRewindOrchestration } from '../rewind';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  dbState.selectQueue.length = 0;
  dbState.txCalls.length = 0;
});

const sessionId = 'session-1';
const anchor = 'client-1';

async function git(cwd: string, ...args: string[]) {
  return gitExec(args, cwd);
}

async function exists(file: string) {
  return stat(file).then(() => true, () => false);
}

async function showFile(workDir: string, commit: string, file: string): Promise<string | null> {
  try {
    return (await git(workDir, 'show', `${commit}:${file}`)).stdout;
  } catch {
    return null;
  }
}

async function workdirEntries(workDir: string) {
  return (await readdir(workDir)).filter((name) => name !== '.git').sort();
}

async function setupRepo(files: Record<string, string>) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cindy-rewind-case-')));
  roots.push(root);
  const workDir = path.join(root, 'work');
  await mkdir(workDir, { recursive: true });
  await git(workDir, 'init');
  await git(workDir, 'config', 'user.name', 'Fixture');
  await git(workDir, 'config', 'user.email', 'test@example.org');
  await git(workDir, 'config', 'commit.gpgsign', 'false');
  await git(workDir, 'config', 'core.autocrlf', 'false');
  for (const [name, value] of Object.entries(files)) {
    const abs = path.join(workDir, name);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, value);
  }
  await git(workDir, 'add', '-A');
  await git(workDir, 'commit', '-m', 'base');
  return { root, workDir };
}

async function startTurn(workDir: string) {
  return createShadowSavepoint(workDir, {
    sessionId,
    label: 'turn-start',
    meta: { kind: 'turn-start', anchor },
  });
}

async function finishTurn(
  workDir: string,
  baselineCommit: string,
  baselineSkipped: Awaited<ReturnType<typeof startTurn>>['skippedFingerprints'],
) {
  return createShadowSavepoint(workDir, {
    sessionId,
    label: 'after-edit',
    meta: { kind: 'after-edit', anchor, baselineCommit },
    skipIfTreeEquals: baselineCommit,
    recordUnchanged: true,
    baselineSkippedFingerprints: baselineSkipped,
  });
}

const targetRow = {
  rowid: 10,
  id: 'msg-id',
  clientId: anchor,
  role: 'user',
  content: '"hello"',
  agentMeta: null,
  createdAt: 12,
};

function queuePreviewQueries() {
  dbState.selectQueue.push([targetRow], [], [targetRow]);
}

function queueCommitQueries() {
  dbState.selectQueue.push(
    [targetRow],
    [],
    [targetRow],
    [{ clearedAt: null }],
    [],
    [],
    [{
      id: sessionId,
      title: 'demo',
      workingDir: '/work',
      model: 'gpt-5',
      effort: 'high',
      permissionMode: 'ask',
      status: 'active',
      sdkSessionId: 'codex-thread-old',
      totalTokenUsage: 100,
      totalCostUsd: 0.5,
      contextTokens: 200,
      contextWindow: 200000,
      fastMode: false,
      clearedAt: null,
      pinnedAt: null,
      userSendAt: 1000,
      agentKind: 'codex',
      parentSessionId: null,
      forkedAtMessageId: null,
      createdAt: 1000,
      updatedAt: 2000,
    }],
  );
}

function makePorts(workDir: string, failConversation = false) {
  const session = {
    agentKind: 'codex',
    sdkSessionId: 'codex-thread-old',
    workDir,
    remoteHostId: null,
    isTurnRunning: () => false,
    previewRewindFiles: vi.fn(),
    commitRewindFiles: vi.fn(async () => {
      if (failConversation) throw new Error('conversation rewind failed (simulated)');
      return { sdkSessionId: 'codex-thread-new' };
    }),
  };
  const ports = {
    getMaker: () => ({
      getSession: () => session,
      getSessionMeta: async () => ({
        sdkSessionId: 'codex-thread-old',
        agentDeviceId: null,
        remoteHostId: null,
      }),
      closeSession: async () => undefined,
    }),
    resolveHandoffWindow: vi.fn(async () => 200000),
    setLastAssistantTranscriptUuid: vi.fn(),
  };
  return { ports: ports as never };
}

describe('rewind after a case-only file rename', () => {
  it('restores foo.md and removes Foo.md when an untracked file was renamed only by case', async () => {
    const { workDir } = await setupRepo({ 'base.txt': 'base\n' });
    await writeFile(path.join(workDir, 'foo.md'), 'untracked hello\n');
    const baseline = await startTurn(workDir);
    await rename(path.join(workDir, 'foo.md'), path.join(workDir, 'Foo.md'));
    const after = await finishTurn(workDir, baseline.commit!, baseline.skippedFingerprints);
    expect(after.commit).toBeTruthy();
    expect(await workdirEntries(workDir)).toEqual(['Foo.md', 'base.txt']);
    expect(await showFile(workDir, baseline.commit!, 'foo.md')).toBe('untracked hello\n');
    expect(await showFile(workDir, after.commit!, 'Foo.md')).toBe('untracked hello\n');

    const { ports } = makePorts(workDir);
    const rewind = createRewindOrchestration(ports);
    queuePreviewQueries();
    const preview = await rewind.previewRewindAtMessage(sessionId, anchor);
    expect(preview.canRewind).toBe(true);

    queueCommitQueries();
    await expect(rewind.commitRewindAtMessage(sessionId, anchor)).resolves.toMatchObject({ id: sessionId });

    expect(await workdirEntries(workDir)).toEqual(['base.txt', 'foo.md']);
    expect(await readFile(path.join(workDir, 'foo.md'), 'utf8')).toBe('untracked hello\n');
    expect(await showFile(workDir, after.commit!, 'Foo.md')).toBe('untracked hello\n');
  }, 60_000);

  it('keeps the renamed file recoverable when conversation rollback fails after restoring files', async () => {
    const { workDir } = await setupRepo({ 'base.txt': 'base\n' });
    await writeFile(path.join(workDir, 'foo.md'), 'untracked hello\n');
    const baseline = await startTurn(workDir);
    await rename(path.join(workDir, 'foo.md'), path.join(workDir, 'Foo.md'));
    const after = await finishTurn(workDir, baseline.commit!, baseline.skippedFingerprints);
    expect(after.commit).toBeTruthy();

    const { ports } = makePorts(workDir, true);
    const rewind = createRewindOrchestration(ports);
    queuePreviewQueries();
    expect((await rewind.previewRewindAtMessage(sessionId, anchor)).canRewind).toBe(true);

    queueCommitQueries();
    await expect(rewind.commitRewindAtMessage(sessionId, anchor)).rejects.toThrow('conversation rewind failed (simulated)');

    expect(await workdirEntries(workDir)).toEqual(['Foo.md', 'base.txt']);
    expect(await readFile(path.join(workDir, 'Foo.md'), 'utf8')).toBe('untracked hello\n');
    expect(await showFile(workDir, after.commit!, 'Foo.md')).toBe('untracked hello\n');
  }, 60_000);

  it('restores a parent directory whose name changed only by case', async () => {
    const { workDir } = await setupRepo({ 'base.txt': 'base\n' });
    await mkdir(path.join(workDir, 'notes'), { recursive: true });
    await writeFile(path.join(workDir, 'notes', 'item.md'), 'nested\n');
    const baseline = await startTurn(workDir);
    await rename(path.join(workDir, 'notes'), path.join(workDir, 'Notes'));
    const after = await finishTurn(workDir, baseline.commit!, baseline.skippedFingerprints);
    expect(after.commit).toBeTruthy();
    expect(await workdirEntries(workDir)).toEqual(['Notes', 'base.txt']);

    const { ports } = makePorts(workDir);
    const rewind = createRewindOrchestration(ports);
    queuePreviewQueries();
    expect((await rewind.previewRewindAtMessage(sessionId, anchor)).canRewind).toBe(true);

    queueCommitQueries();
    await expect(rewind.commitRewindAtMessage(sessionId, anchor)).resolves.toMatchObject({ id: sessionId });

    expect(await workdirEntries(workDir)).toEqual(['base.txt', 'notes']);
    expect(await readFile(path.join(workDir, 'notes', 'item.md'), 'utf8')).toBe('nested\n');
  }, 60_000);

  it('restores the original file when the renamed file changed case again after the turn', async () => {
    const { workDir } = await setupRepo({ 'base.txt': 'base\n' });
    await writeFile(path.join(workDir, 'foo.md'), 'untracked hello\n');
    const baseline = await startTurn(workDir);
    await rename(path.join(workDir, 'foo.md'), path.join(workDir, 'Foo.md'));
    await finishTurn(workDir, baseline.commit!, baseline.skippedFingerprints);
    await rename(path.join(workDir, 'Foo.md'), path.join(workDir, 'FOO.md'));

    const { ports } = makePorts(workDir);
    const rewind = createRewindOrchestration(ports);
    queueCommitQueries();
    await expect(rewind.commitRewindAtMessage(sessionId, anchor)).resolves.toMatchObject({ id: sessionId });

    expect(await readFile(path.join(workDir, 'foo.md'), 'utf8')).toBe('untracked hello\n');
  }, 60_000);

  it('reverts edits and removes new files when the directory case on disk differs from the index', async () => {
    const { workDir } = await setupRepo({ 'Src/a.ts': 'one\ntwo\n' });
    await rename(path.join(workDir, 'Src'), path.join(workDir, 'src'));
    await writeFile(path.join(workDir, 'src', 'note.md'), 'note\n');
    const baseline = await startTurn(workDir);
    await writeFile(path.join(workDir, 'src', 'a.ts'), 'one\nTWO\n');
    await writeFile(path.join(workDir, 'src', 'new.ts'), 'new\n');
    await rename(path.join(workDir, 'src', 'note.md'), path.join(workDir, 'src', 'Note.md'));
    await finishTurn(workDir, baseline.commit!, baseline.skippedFingerprints);

    const { ports } = makePorts(workDir);
    const rewind = createRewindOrchestration(ports);
    queuePreviewQueries();
    const preview = await rewind.previewRewindAtMessage(sessionId, anchor);
    expect(preview.filesChanged?.map((file) => file.toLowerCase())).toEqual(
      expect.arrayContaining(['src/a.ts', 'src/new.ts']),
    );

    queueCommitQueries();
    await expect(rewind.commitRewindAtMessage(sessionId, anchor)).resolves.toMatchObject({ id: sessionId });

    expect((await readdir(path.join(workDir, 'src'))).sort()).toEqual(['a.ts', 'note.md']);
    expect(await readFile(path.join(workDir, 'src', 'a.ts'), 'utf8')).toBe('one\ntwo\n');
    expect(await readFile(path.join(workDir, 'src', 'note.md'), 'utf8')).toBe('note\n');
  }, 60_000);

  it('keeps both files when the filesystem distinguishes case', async (ctx) => {
    const { workDir } = await setupRepo({ 'base.txt': 'base\n' });
    const probe = path.join(workDir, 'probe-case');
    await writeFile(probe, 'probe');
    const caseSensitive = !(await exists(path.join(workDir, 'PROBE-CASE')));
    await rm(probe);
    if (!caseSensitive) {
      ctx.skip();
      return;
    }

    await writeFile(path.join(workDir, 'foo.md'), 'lower\n');
    await writeFile(path.join(workDir, 'Foo.md'), 'upper\n');
    const baseline = await startTurn(workDir);
    await writeFile(path.join(workDir, 'foo.md'), 'lower edited\n');
    const after = await finishTurn(workDir, baseline.commit!, baseline.skippedFingerprints);
    expect(after.commit).toBeTruthy();

    const { ports } = makePorts(workDir);
    const rewind = createRewindOrchestration(ports);
    queuePreviewQueries();
    expect((await rewind.previewRewindAtMessage(sessionId, anchor)).canRewind).toBe(true);

    queueCommitQueries();
    await expect(rewind.commitRewindAtMessage(sessionId, anchor)).resolves.toMatchObject({ id: sessionId });

    expect(await workdirEntries(workDir)).toEqual(['Foo.md', 'base.txt', 'foo.md']);
    expect(await readFile(path.join(workDir, 'foo.md'), 'utf8')).toBe('lower\n');
    expect(await readFile(path.join(workDir, 'Foo.md'), 'utf8')).toBe('upper\n');
  }, 60_000);

  it('handles paths through a directory junction or symlink without treating them as missing', async () => {
    const { root, workDir } = await setupRepo({ 'base.txt': 'base\n', 'keep.md': 'base keep\n' });
    const alias = path.join(root, 'alias');
    await symlink(workDir, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const baseline = await startTurn(alias);
    await writeFile(path.join(alias, 'keep.md'), 'edited keep\n');
    await writeFile(path.join(alias, 'created.md'), 'created\n');
    const after = await finishTurn(alias, baseline.commit!, baseline.skippedFingerprints);
    expect(after.commit).toBeTruthy();

    const { ports } = makePorts(alias);
    const rewind = createRewindOrchestration(ports);
    queuePreviewQueries();
    expect((await rewind.previewRewindAtMessage(sessionId, anchor)).canRewind).toBe(true);

    queueCommitQueries();
    await expect(rewind.commitRewindAtMessage(sessionId, anchor)).resolves.toMatchObject({ id: sessionId });

    expect(await workdirEntries(workDir)).toEqual(['base.txt', 'keep.md']);
    expect(await readFile(path.join(workDir, 'keep.md'), 'utf8')).toBe('base keep\n');
  }, 60_000);
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';
import { enqueueGitRepoWrite } from '../git-snapshot/gitRepoWriteQueue';
vi.mock('electron', () => ({ app: { getPath: () => path.resolve('snapshot-profile') } }));
import { configureUserDataDir } from '../userDataPath';
configureUserDataDir(path.resolve('snapshot-profile'));

import { createGitSnapshotCoordinator as createHost, type GitSnapshotCoordinatorHostDeps } from '../maker-host/git-snapshot-host';
const journal = vi.hoisted(() => ({ generation: 1, record: vi.fn(async (_sessionId: string, anchor?: string) => ({ id: 'attempt-1', anchor })) }));
vi.mock('../git-snapshot/snapshotAttemptStore', () => ({ SnapshotAttemptStore: class { record = journal.record; } }));
vi.mock('../appSessionState', async (importOriginal) => ({
  ...await importOriginal<typeof import('../appSessionState')>(),
  getActiveAppSession: () => ({ dataOwnerId: 'owner-1', generation: journal.generation }),
  ownerScopedUserDataPath: () => '/test-owner',
}));

function createGitSnapshotCoordinator(maker: Parameters<typeof createHost>[0], deps: GitSnapshotCoordinatorHostDeps = {}) {
  return createHost(maker, { getLatestUserMessage: async () => null, ...deps });
}
import type {
  CreateShadowSavepointInput,
  ShadowSavepointResult,
} from '../git-snapshot/gitSnapshotService';

const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
beforeEach(() => { journal.record.mockClear(); journal.generation = 1; });
afterEach(() => { vi.useRealTimers(); });

function makeMaker(
  overrides: Partial<{
    getSessionMeta: ReturnType<typeof vi.fn>;
  }> = {},
) {
  return {
    getSessionMeta: vi.fn().mockResolvedValue({
      id: 's1',
      agentKind: 'codex',
      workDir: '/workspace/project',
      title: 'T',
      model: 'gpt-5.4',
      createdAt: 1,
      updatedAt: 1,
    }),
    ...overrides,
  };
}

describe('createGitSnapshotCoordinator', () => {
  it('does not record or authorize a send after the owner changes during anchor lookup', async () => {
    let entered!: () => void;
    const lookupStarted = new Promise<void>((resolve) => { entered = resolve; });
    let finish!: (value: null) => void;
    const lookup = new Promise<null>((resolve) => { finish = resolve; });
    const coordinator = createGitSnapshotCoordinator(makeMaker(), {
      getLatestUserMessage: () => { entered(); return lookup; },
    });
    const starting = coordinator.onTurnStart('s1');
    await lookupStarted;
    journal.generation += 1;
    finish(null);
    await expect(starting).rejects.toThrow('owner changed');
    expect(journal.record).not.toHaveBeenCalled();
  });
  it('refuses dispatch when durable intent storage fails before any Git lookup', async () => {
    journal.record.mockRejectedValueOnce(new Error('ENOSPC'));
    const maker = makeMaker();
    const createShadowSavepoint = vi.fn();
    const coordinator = createGitSnapshotCoordinator(maker, { createShadowSavepoint });
    await expect(coordinator.onTurnStart('s1')).rejects.toThrow('ENOSPC');
    expect(maker.getSessionMeta).not.toHaveBeenCalled();
    expect(createShadowSavepoint).not.toHaveBeenCalled();
  });
  it.each(['source', 'worktrees/run', 'merge-worktrees/12345678-1234-1234-1234-123456789abc'])(
    'never creates hidden commits in Cindy Make %s',
    async (directory) => {
      const maker = makeMaker({
        getSessionMeta: vi.fn().mockResolvedValue({
          agentKind: 'codex',
          workDir: path.resolve('snapshot-profile/cindy-make', directory),
        }),
      });
      const createShadowSavepoint = vi.fn();
      const initializeProjectGit = vi.fn();
      const coordinator = createGitSnapshotCoordinator(maker, {
        readAutoSnapshotEnabled: () => true,
        createShadowSavepoint,
        initializeProjectGit,
        logger,
      });
      await coordinator.onTurnStart('make');
      await coordinator.onTurnEnd('make');
      expect(createShadowSavepoint).not.toHaveBeenCalled();
      expect(initializeProjectGit).not.toHaveBeenCalled();
    },
  );
  it('creates a local after-edit savepoint with anchor and deterministic single-file label', async () => {
    const maker = makeMaker();
    const getLatestUserMessage = vi.fn().mockResolvedValue({
      clientId: 'msg-1',
    });
    const labels: string[] = [];
    const createShadowSavepoint = vi
      .fn()
      .mockImplementation(
        async (
          _repo: string,
          input: CreateShadowSavepointInput,
        ): Promise<ShadowSavepointResult> => {
          if (typeof input.label === 'function') {
            labels.push(await input.label({ diffStat: ' src/a.ts | 1 +', diffText: '+x' }));
          }
          return {
            commit: 'hash123',
            tree: 'tree123',
            includedFiles: [],
            skippedFiles: [],
            skippedFingerprints: [],
          };
        },
      );
    const coordinator = createGitSnapshotCoordinator(maker, {
      readAutoSnapshotEnabled: () => true,
      detectRepoRoot: vi.fn().mockResolvedValue('/workspace/project'),
      getLatestUserMessage,
      createShadowSavepoint,
      logger,
    });

    await coordinator.onTurnStart('s1');
    await coordinator.onTurnEnd('s1');

    expect(createShadowSavepoint).toHaveBeenCalledTimes(2);
    const [repoRoot, input] = createShadowSavepoint.mock.calls[1] as [
      string,
      CreateShadowSavepointInput,
    ];
    expect(repoRoot).toBe('/workspace/project');
    expect(input.sessionId).toBe('s1');
    expect(input.meta).toMatchObject({
      kind: 'after-edit',
      anchor: 'msg-1',
      baselineCommit: 'hash123',
      attemptId: 'attempt-1',
    });
    expect(input.skipIfTreeEquals).toBe('hash123');
    expect(labels).toEqual(['改动 a.ts']);
    expect(getLatestUserMessage).toHaveBeenCalledOnce();
  });

  it('skips remote sessions before repo detection', async () => {
    const maker = makeMaker({
      getSessionMeta: vi.fn().mockResolvedValue({
        agentKind: 'codex',
        workDir: '/remote/repo',
        remoteHostId: 'host-1',
      }),
    });
    const detectRepoRoot = vi.fn().mockResolvedValue('/remote/repo');
    const createShadowSavepoint = vi.fn();

    await createGitSnapshotCoordinator(maker, {
      readAutoSnapshotEnabled: () => true,
      detectRepoRoot,
      createShadowSavepoint,
      logger,
    }).onTurnEnd('s1');

    expect(detectRepoRoot).not.toHaveBeenCalled();
    expect(createShadowSavepoint).not.toHaveBeenCalled();
  });

  it('skips sessions without a working directory', async () => {
    const maker = makeMaker({
      getSessionMeta: vi.fn().mockResolvedValue({ agentKind: 'claude-code', workDir: '' }),
    });
    const detectRepoRoot = vi.fn().mockResolvedValue('/repo');
    const createShadowSavepoint = vi.fn();

    await createGitSnapshotCoordinator(maker, {
      readAutoSnapshotEnabled: () => true,
      detectRepoRoot,
      createShadowSavepoint,
      logger,
    }).onTurnEnd('s1');

    expect(detectRepoRoot).not.toHaveBeenCalled();
    expect(createShadowSavepoint).not.toHaveBeenCalled();
  });

  it('passes the turn-start Git safety decision into project bootstrap', async () => {
    let enabled = true;
    const maker = makeMaker();
    const initializeProjectGit = vi.fn().mockResolvedValue({ repoRoot: '/workspace/project' });
    const createShadowSavepoint = vi.fn().mockResolvedValue({
      commit: 'hash-t1',
      tree: 'tree-t1',
      includedFiles: [],
      skippedFiles: [],
      skippedFingerprints: [],
    } satisfies ShadowSavepointResult);
    const coordinator = createGitSnapshotCoordinator(maker, {
      readAutoSnapshotEnabled: vi.fn(() => enabled),
      readAutoInitProjectGit: () => true,
      detectRepoRoot: vi.fn().mockResolvedValue(null),
      initializeProjectGit,
      createShadowSavepoint,
      logger,
    });

    await coordinator.onTurnStart('s1');
    enabled = false;
    await coordinator.onTurnEnd('s1');

    expect(initializeProjectGit).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({
        workingDir: '/workspace/project',
        remoteHostId: undefined,
      }),
      { autoSnapshotEnabled: true, autoInitProjectGit: true },
    );
    expect(createShadowSavepoint).toHaveBeenCalledWith(
      '/workspace/project',
      expect.objectContaining({
        sessionId: 's1',
        meta: expect.objectContaining({ kind: 'turn-start' }),
      }),
    );
  });

  it('uses a deterministic after-edit label without calling maker.oneShot or holding the repo write lock for AI', async () => {
    vi.useFakeTimers();
    const oneShot = vi.fn((_agent: string, _prompt: string, opts?: { signal?: AbortSignal; timeoutMs?: number }) =>
      new Promise<string>((_resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('oneShot timed out')), opts?.timeoutMs ?? 1_000);
        opts?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(opts.signal?.reason ?? new Error('aborted'));
        }, { once: true });
      }),
    );
    const maker = { ...makeMaker(), oneShot };
    const getLatestUserMessage = vi.fn().mockResolvedValue({
      clientId: 'msg-1',
    });
    const labels: string[] = [];
    const afterEditEntered = Promise.withResolvers<void>();
    const releaseAfterEdit = Promise.withResolvers<void>();
    let nextWrite: Promise<void> | undefined;
    let nextWriteRan = false;
    const createShadowSavepoint = vi
      .fn()
      .mockImplementation(
        async (
          repo: string,
          input: CreateShadowSavepointInput,
        ): Promise<ShadowSavepointResult> => {
          if (typeof input.label === 'function') {
            nextWrite = enqueueGitRepoWrite(repo, async () => {
              nextWriteRan = true;
            });
            afterEditEntered.resolve();
            await releaseAfterEdit.promise;
            const rawLabel = input.label({
              diffStat: ' src/login.ts | 12 ++++++++\n src/api.ts | 3 +-\n 2 files changed',
              diffText: '+export function validate() {}',
            });
            labels.push(await rawLabel);
          }
          return {
            commit: 'hash123',
            tree: 'tree123',
            includedFiles: [],
            skippedFiles: [],
            skippedFingerprints: [],
          };
        },
      );
    const coordinator = createGitSnapshotCoordinator(maker, {
      readAutoSnapshotEnabled: () => true,
      detectRepoRoot: vi.fn().mockResolvedValue('/workspace/project'),
      getLatestUserMessage,
      createShadowSavepoint,
      logger,
    });

    await coordinator.onTurnStart('s1');
    let endSettled = false;
    const turnEnd = coordinator.onTurnEnd('s1').then(() => {
      endSettled = true;
    });
    try {
      await afterEditEntered.promise;
      await vi.advanceTimersByTimeAsync(0);
      expect(nextWrite).toBeDefined();
      expect(nextWriteRan).toBe(false);

      releaseAfterEdit.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(oneShot).not.toHaveBeenCalled();
      expect(endSettled).toBe(true);
      expect(nextWriteRan).toBe(true);
      expect(labels).toEqual(['改动 2 个文件: login.ts, api.ts']);
      expect(createShadowSavepoint).toHaveBeenCalledTimes(2);
      const [repoRoot, input] = createShadowSavepoint.mock.calls[1] as [
        string,
        CreateShadowSavepointInput,
      ];
      expect(repoRoot).toBe('/workspace/project');
      expect(input.sessionId).toBe('s1');
      expect(input.meta).toMatchObject({
        kind: 'after-edit',
        anchor: 'msg-1',
        baselineCommit: 'hash123',
        attemptId: 'attempt-1',
      });
      expect(input.skipIfTreeEquals).toBe('hash123');
      expect(getLatestUserMessage).toHaveBeenCalledOnce();
    } finally {
      releaseAfterEdit.resolve();
      if (!endSettled || !nextWriteRan) {
        await vi.advanceTimersByTimeAsync(1_000);
      }
      await Promise.allSettled([turnEnd, ...(nextWrite ? [nextWrite] : [])]);
    }
  });

  it('defaults to disabled until a host setting enables it', async () => {
    const maker = makeMaker();
    const createShadowSavepoint = vi.fn();

    await createGitSnapshotCoordinator(maker, {
      readAutoSnapshotEnabled: () => false,
      createShadowSavepoint,
      logger,
    }).onTurnEnd('s1');

    expect(maker.getSessionMeta).not.toHaveBeenCalled();
    expect(createShadowSavepoint).not.toHaveBeenCalled();
  });

  it('uses caller-provided anchor without querying getLatestUserMessage', async () => {
    const maker = makeMaker();
    const getLatestUserMessage = vi.fn().mockResolvedValue({ clientId: 'from-db' });
    const createShadowSavepoint = vi.fn().mockResolvedValue({
      commit: 'hash123',
      tree: 'tree123',
      includedFiles: [],
      skippedFiles: [],
      skippedFingerprints: [],
    });
    const coordinator = createGitSnapshotCoordinator(maker, {
      readAutoSnapshotEnabled: () => true,
      detectRepoRoot: vi.fn().mockResolvedValue('/workspace/project'),
      getLatestUserMessage,
      createShadowSavepoint,
      logger,
    });

    await coordinator.onTurnStart('s1', undefined, { anchor: 'from-caller' });
    expect(getLatestUserMessage).not.toHaveBeenCalled();
    expect(journal.record).toHaveBeenCalledWith('s1', 'from-caller', expect.any(Function));
    const [, input] = createShadowSavepoint.mock.calls[0] as [string, CreateShadowSavepointInput];
    expect(input.meta).toMatchObject({ kind: 'turn-start', anchor: 'from-caller', attemptId: 'attempt-1' });
  });

  it('skips durable intent and DB lookup for live remote or Cindy Make sessions', async () => {
    const getLatestUserMessage = vi.fn().mockResolvedValue({ clientId: 'from-db' });
    const remoteMaker = {
      ...makeMaker(),
      getSession: vi.fn(() => ({ workDir: '/remote/repo', remoteHostId: 'host-1' })),
    };
    const remoteCoordinator = createGitSnapshotCoordinator(remoteMaker, {
      readAutoSnapshotEnabled: () => true,
      getLatestUserMessage,
      logger,
    });
    await remoteCoordinator.onTurnStart('remote-1');
    expect(getLatestUserMessage).not.toHaveBeenCalled();
    expect(journal.record).not.toHaveBeenCalled();

    const makeSessionMaker = {
      ...makeMaker(),
      getSession: vi.fn(() => ({
        workDir: path.resolve('snapshot-profile/cindy-make/source'),
        remoteHostId: null,
      })),
    };
    const makeCoordinator = createGitSnapshotCoordinator(makeSessionMaker, {
      readAutoSnapshotEnabled: () => true,
      getLatestUserMessage,
      logger,
    });
    await makeCoordinator.onTurnStart('make-1');
    expect(getLatestUserMessage).not.toHaveBeenCalled();
    expect(journal.record).not.toHaveBeenCalled();
  });
});

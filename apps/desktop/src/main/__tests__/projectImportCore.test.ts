import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  parseProjectImportJobs,
  PROJECT_IMPORT_GIT_MISSING_DETAIL,
  type ProjectCloneProgress,
  type ProjectImportJob,
} from '@cindy/maker-shared/project-alias-sync';
import { GitRunError } from '../git-review/gitRunner';
import { reserveNewProject } from '../projectCreation';
import {
  abortAllProjectImports,
  cancelProjectImport,
  captureAuthorizedImportDirectories,
  dismissProjectImport,
  hasActiveProjectImports,
  listProjectImports,
  resetProjectImportsForTests,
  startAsyncProjectImport,
  subscribeProjectImportRegistered,
  subscribeProjectImportsChanged,
  verifyProjectImportRetryAuthorization,
} from '../projectImportCore';

let currentOwner = { dataOwnerId: 'owner-1', ownerGeneration: 1 };
let boundaryPending = false;

vi.mock('../appSessionState.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../appSessionState.js')>();
  return {
    ...actual,
    getActiveDataOwnerPushStamp: () => currentOwner,
    isAppSessionBoundaryPending: () => boundaryPending,
  };
});

vi.mock('../dialogue-workspace-settings.js', () => ({
  dialogueWorkspaceRoots: () => [],
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('projectImportCore', () => {
  let root: string;

  beforeEach(async () => {
    currentOwner = { dataOwnerId: 'owner-1', ownerGeneration: 1 };
    boundaryPending = false;
    resetProjectImportsForTests();
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cindy-import-core-')));
  });

  afterEach(async () => {
    await abortAllProjectImports();
    resetProjectImportsForTests();
    await rm(root, { recursive: true, force: true });
  });

  it('starts asynchronously, streams progress, finalizes on completion, and emits registered event', async () => {
    const reserved = await reserveNewProject(
      { name: 'Cindy', repositoryUrl: 'https://github.com/makecindy/cindy' },
      () => {},
      { root: async () => root, git: vi.fn() as never, github: async () => '/tools/gh' },
    );
    const gate = deferred<{ stdout: string; stderr: string; exitCode: number }>();
    let emitProgress: ((progress: ProjectCloneProgress) => void) | undefined;
    const git = vi.fn(async (_args: readonly string[], options?: { onCloneProgress?: (progress: ProjectCloneProgress) => void }) => {
      emitProgress = options?.onCloneProgress;
      return gate.promise;
    });

    const snapshots: Array<readonly ProjectImportJob[]> = [];
    const registered: string[] = [];
    const offChanged = subscribeProjectImportsChanged((event) => snapshots.push(event.jobs));
    const offRegistered = subscribeProjectImportRegistered((event) => registered.push(event.createdProjectKey));

    try {
      const finalize = vi.fn(async () => ({ createdProjectKey: `local:${reserved.directory}` }));
      const started = startAsyncProjectImport({
        owner: currentOwner,
        reserved,
        name: 'Cindy',
        shallow: true,
        assertBackgroundCurrent: () => {},
        finalize,
        deps: { git: git as never },
      });

      expect(started.status).toBe('cloning');
      expect(started.shallow).toBe(true);
      expect(listProjectImports()).toHaveLength(1);

      await vi.waitFor(() => expect(emitProgress).toBeTypeOf('function'));
      emitProgress!({ phase: 'receiving', percent: 40, done: 40, total: 100, bytesText: '10.00 MiB', rateText: '2.00 MiB/s' });
      expect(listProjectImports()[0]?.progress).toMatchObject({ phase: 'receiving', percent: 40 });

      gate.resolve({ stdout: '', stderr: '', exitCode: 0 });
      await vi.waitFor(() => expect(registered).toEqual([`local:${reserved.directory}`]));
      expect(finalize).toHaveBeenCalledTimes(1);
      expect(snapshots.at(-1)?.[0]).toMatchObject({ id: started.id, status: 'completed' });
    } finally {
      offChanged();
      offRegistered();
    }
  });

  it.each([
    { gitMissing: true, reason: 'git_missing' },
    { gitMissing: false, reason: 'unknown' },
  ] as const)('publishes a compatible failure snapshot for $reason', async ({ gitMissing, reason }) => {
    const reserved = await reserveNewProject(
      { name: 'Demo', repositoryUrl: 'https://git.example.invalid/demo' },
      () => {},
      { root: async () => root, git: vi.fn() as never, github: async () => '/tools/gh' },
    );
    const changed = deferred<readonly ProjectImportJob[]>();
    const unsubscribe = subscribeProjectImportsChanged(({ jobs }) => {
      if (jobs[0]?.status === 'failed') changed.resolve(jobs);
    });
    const finalize = vi.fn();
    try {
      const job = startAsyncProjectImport({
        owner: currentOwner, reserved, name: 'Demo', assertBackgroundCurrent: () => {},
        finalize,
        deps: { git: vi.fn().mockRejectedValue(new GitRunError({
          args: ['clone'], exitCode: 1, stdout: '', stderr: PROJECT_IMPORT_GIT_MISSING_DETAIL, gitMissing,
        })) },
      });
      const pushed = await changed.promise;
      expect(pushed[0]).toMatchObject({ id: job.id, status: 'failed', errorCode: 'unknown' });
      expect(pushed[0]?.errorDetail === PROJECT_IMPORT_GIT_MISSING_DETAIL).toBe(gitMissing);
      expect(listProjectImports()).toEqual(pushed);
      expect(parseProjectImportJobs(pushed)[0]).toMatchObject({ id: job.id, errorCode: reason });
      expect(finalize).not.toHaveBeenCalled();
      expect(await readdir(root)).toEqual([]);
    } finally {
      unsubscribe();
    }
  });

  it('aborts git, removes owned directory, and clears job when cancelled', async () => {
    const reserved = await reserveNewProject(
      { name: 'CancelMe', repositoryUrl: 'https://github.com/org/cancel-me' },
      () => {},
      { root: async () => root, git: vi.fn() as never, github: async () => '/tools/gh' },
    );
    const git = vi.fn(async (args: readonly string[], options?: { signal?: AbortSignal }) => {
      await writeFile(path.join(reserved.directory, 'partial.pack'), 'data');
      return new Promise<never>((_resolve, reject) => {
        const abort = () =>
          reject(new GitRunError({ args, aborted: true, exitCode: null, stdout: '', stderr: '' }));
        if (options?.signal?.aborted) {
          abort();
          return;
        }
        options?.signal?.addEventListener('abort', abort, { once: true });
      });
    });

    const started = startAsyncProjectImport({
      owner: currentOwner,
      reserved,
      name: 'CancelMe',
      assertBackgroundCurrent: () => {},
      finalize: async () => ({}),
      deps: { git: git as never },
    });

    await vi.waitFor(() => expect(git).toHaveBeenCalledTimes(1));
    expect(cancelProjectImport({ importId: started.id, ...currentOwner })).toEqual({ ok: true });
    await vi.waitFor(() => expect(listProjectImports()).toEqual([]));
    expect(await readdir(root)).toEqual([]);
  });

  it('records classified failure, cleans partial files, supports dismiss and retry replacement', async () => {
    const reserved = await reserveNewProject(
      { name: 'FailRepo', repositoryUrl: 'https://github.com/org/fail' },
      () => {},
      { root: async () => root, git: vi.fn() as never, github: async () => '/tools/gh' },
    );
    const gitFail = vi.fn(async (args: readonly string[]) => {
      await writeFile(path.join(reserved.directory, 'partial'), 'data');
      throw new GitRunError({
        args,
        exitCode: 128,
        stdout: '',
        stderr: 'fatal: Authentication failed for https://github.com/org/fail.git',
      });
    });

    const failedJob = startAsyncProjectImport({
      owner: currentOwner,
      reserved,
      name: 'FailRepo',
      assertBackgroundCurrent: () => {},
      finalize: async () => ({}),
      deps: { git: gitFail as never },
    });

    await vi.waitFor(() => expect(listProjectImports()[0]?.status).toBe('failed'));
    expect(listProjectImports()[0]?.errorCode).toBe('auth_failed');
    expect(await readdir(root)).toEqual([]);

    const retryReserved = await reserveNewProject(
      { name: 'FailRepo', repositoryUrl: 'https://github.com/org/fail' },
      () => {},
      { root: async () => root, git: vi.fn() as never, github: async () => '/tools/gh' },
    );
    const gate = deferred<{ stdout: string; stderr: string; exitCode: number }>();
    const retried = startAsyncProjectImport({
      owner: currentOwner,
      reserved: retryReserved,
      name: 'FailRepo',
      replaceImportId: failedJob.id,
      assertBackgroundCurrent: () => {},
      finalize: async () => ({ createdProjectKey: `local:${retryReserved.directory}` }),
      deps: { git: vi.fn(() => gate.promise) as never },
    });

    expect(listProjectImports().map((j) => j.id)).toEqual([retried.id]);
    gate.reject(new GitRunError({ args: ['clone'], timeoutMs: 300_000, cloneStalled: true, exitCode: null, stdout: '', stderr: '' }));
    await vi.waitFor(() => expect(listProjectImports()[0]?.status).toBe('failed'));
    expect(listProjectImports()[0]?.errorCode).toBe('stalled_timeout');

    expect(dismissProjectImport({ importId: retried.id, ...currentOwner })).toEqual({ ok: true });
    expect(listProjectImports()).toEqual([]);
  });

  it('aborts all active clones and cleans up on shutdown', async () => {
    const reserved = await reserveNewProject(
      { name: 'QuitCleanup', repositoryUrl: 'https://github.com/org/quit' },
      () => {},
      { root: async () => root, git: vi.fn() as never, github: async () => '/tools/gh' },
    );
    const git = vi.fn(async (args: readonly string[], options?: { signal?: AbortSignal }) => {
      await mkdir(path.join(reserved.directory, '.git'), { recursive: true });
      return new Promise<never>((_resolve, reject) => {
        const abort = () =>
          reject(new GitRunError({ args, aborted: true, exitCode: null, stdout: '', stderr: '' }));
        if (options?.signal?.aborted) {
          abort();
          return;
        }
        options?.signal?.addEventListener('abort', abort, { once: true });
      });
    });

    startAsyncProjectImport({
      owner: currentOwner,
      reserved,
      name: 'QuitCleanup',
      assertBackgroundCurrent: () => {},
      finalize: async () => ({}),
      deps: { git: git as never },
    });
    await vi.waitFor(() => expect(git).toHaveBeenCalledTimes(1));

    await abortAllProjectImports();
    expect(listProjectImports()).toEqual([]);
    expect(await readdir(root)).toEqual([]);
  });

  it('enforces the concurrent import cap per owner', async () => {
    const gates: Array<ReturnType<typeof deferred<{ stdout: string; stderr: string; exitCode: number }>>> = [];
    for (let i = 0; i < 5; i += 1) {
      const reserved = await reserveNewProject(
        { name: `Repo${i}`, repositoryUrl: `https://github.com/org/repo-${i}` },
        () => {},
        { root: async () => root, git: vi.fn() as never, github: async () => '/tools/gh' },
      );
      const gate = deferred<{ stdout: string; stderr: string; exitCode: number }>();
      gates.push(gate);
      startAsyncProjectImport({
        owner: currentOwner,
        reserved,
        name: `Repo${i}`,
        assertBackgroundCurrent: () => {},
        finalize: async () => ({}),
        deps: {
          git: vi.fn((args: readonly string[], options?: { signal?: AbortSignal }) => new Promise((res, rej) => {
            options?.signal?.addEventListener('abort', () => rej(new GitRunError({ args, aborted: true, exitCode: null, stdout: '', stderr: '' })));
            void gate.promise.then(res, rej);
          })) as never,
        },
      });
    }
    const sixth = await reserveNewProject(
      { name: 'Repo6', repositoryUrl: 'https://github.com/org/repo-6' },
      () => {},
      { root: async () => root, git: vi.fn() as never, github: async () => '/tools/gh' },
    );
    expect(() =>
      startAsyncProjectImport({
        owner: currentOwner,
        reserved: sixth,
        name: 'Repo6',
        assertBackgroundCurrent: () => {},
        finalize: async () => ({}),
      }),
    ).toThrow(/Too many repository imports/);
    await sixth.cleanup();
  });

  it('tracks active imports via hasActiveProjectImports until cleanup settles', async () => {
    expect(hasActiveProjectImports()).toBe(false);
    const reserved = await reserveNewProject(
      { name: 'ActiveTrack', repositoryUrl: 'https://github.com/org/active' },
      () => {},
      { root: async () => root, git: vi.fn() as never, github: async () => '/tools/gh' },
    );
    const git = vi.fn(async (args: readonly string[], options?: { signal?: AbortSignal }) => {
      await writeFile(path.join(reserved.directory, 'partial.tmp'), 'data');
      return new Promise<never>((_resolve, reject) => {
        const onAbort = () =>
          reject(new GitRunError({ args, aborted: true, exitCode: null, stdout: '', stderr: '' }));
        if (options?.signal?.aborted) {
          onAbort();
          return;
        }
        options?.signal?.addEventListener('abort', onAbort, { once: true });
      });
    });

    startAsyncProjectImport({
      owner: currentOwner,
      reserved,
      name: 'ActiveTrack',
      assertBackgroundCurrent: () => {},
      finalize: async () => ({}),
      deps: { git: git as never },
    });

    expect(hasActiveProjectImports()).toBe(true);
    await vi.waitFor(() => expect(git).toHaveBeenCalledTimes(1));

    await abortAllProjectImports();
    expect(hasActiveProjectImports()).toBe(false);
    expect(await readdir(root)).toEqual([]);
  });

  it('reauthorizes unchanged explicit directories on retry and blocks tampering or double-retry', async () => {
    const chosen = path.join(root, 'chosen');
    const extra = path.join(root, 'extra');
    const foreign = path.join(root, 'foreign');
    await mkdir(chosen);
    await mkdir(extra);
    await mkdir(foreign);

    const reserved = await reserveNewProject(
      { directory: chosen, repositoryUrl: 'https://github.com/org/retry-auth' },
      () => {},
      { root: async () => root, git: vi.fn() as never, github: async () => '/tools/gh' },
    );
    const authorizedDirectories = await captureAuthorizedImportDirectories([
      { path: chosen, access: 'write' },
      { path: extra, access: 'read' },
    ]);

    const failedJob = startAsyncProjectImport({
      owner: currentOwner,
      reserved,
      name: 'RetryAuth',
      explicitDirectory: chosen,
      directories: [{ path: extra, access: 'read' }],
      authorizedDirectories,
      assertBackgroundCurrent: () => {},
      finalize: async () => ({}),
      deps: {
        git: vi.fn(async (args: readonly string[]) => {
          throw new GitRunError({
            args,
            exitCode: 128,
            stdout: '',
            stderr: 'fatal: unable to access',
          });
        }) as never,
      },
    });
    await vi.waitFor(() => expect(listProjectImports()[0]?.status).toBe('failed'));
    expect(await readdir(chosen)).toEqual([]);

    expect(
      await verifyProjectImportRetryAuthorization({
        importId: failedJob.id,
        owner: currentOwner,
        repositoryUrl: 'https://github.com/org/retry-auth.git',
        requested: [
          { path: chosen, access: 'write' },
          { path: extra, access: 'read' },
        ],
        projectPaths: [chosen, extra],
      }),
    ).toBe(true);

    expect(
      await verifyProjectImportRetryAuthorization({
        importId: failedJob.id,
        owner: currentOwner,
        repositoryUrl: 'https://github.com/org/other.git',
        requested: [{ path: chosen, access: 'write' }],
        projectPaths: [chosen],
      }),
    ).toBe(false);
    expect(
      await verifyProjectImportRetryAuthorization({
        importId: failedJob.id,
        owner: currentOwner,
        repositoryUrl: 'https://github.com/org/retry-auth.git',
        requested: [
          { path: chosen, access: 'write' },
          { path: foreign, access: 'read' },
        ],
        projectPaths: [chosen, foreign],
      }),
    ).toBe(false);
    expect(
      await verifyProjectImportRetryAuthorization({
        importId: failedJob.id,
        owner: currentOwner,
        repositoryUrl: 'https://github.com/org/retry-auth.git',
        requested: [
          { path: chosen, access: 'write' },
          { path: extra, access: 'write' },
        ],
        projectPaths: [chosen, extra],
      }),
    ).toBe(false);

    await rm(extra, { recursive: true, force: true });
    await expect(
      verifyProjectImportRetryAuthorization({
        importId: failedJob.id,
        owner: currentOwner,
        repositoryUrl: 'https://github.com/org/retry-auth.git',
        requested: [
          { path: chosen, access: 'write' },
          { path: extra, access: 'read' },
        ],
        projectPaths: [chosen, extra],
      }),
    ).rejects.toThrow(/WRITABLE_DIRECTORY_UNAVAILABLE/);
    await mkdir(extra);
    await expect(
      verifyProjectImportRetryAuthorization({
        importId: failedJob.id,
        owner: currentOwner,
        repositoryUrl: 'https://github.com/org/retry-auth.git',
        requested: [
          { path: chosen, access: 'write' },
          { path: extra, access: 'read' },
        ],
        projectPaths: [chosen, extra],
      }),
    ).rejects.toThrow(/WRITABLE_DIRECTORY_TARGET_CHANGED/);

    const retryReserved1 = await reserveNewProject(
      { directory: chosen, repositoryUrl: 'https://github.com/org/retry-auth' },
      () => {},
      { root: async () => root, git: vi.fn() as never, github: async () => '/tools/gh' },
    );
    const gate = deferred<{ stdout: string; stderr: string; exitCode: number }>();
    startAsyncProjectImport({
      owner: currentOwner,
      reserved: retryReserved1,
      name: 'RetryAuth',
      explicitDirectory: chosen,
      authorizedDirectories,
      replaceImportId: failedJob.id,
      requireReplaceFailed: true,
      assertBackgroundCurrent: () => {},
      finalize: async () => ({}),
      deps: {
        git: vi.fn((args: readonly string[], options?: { signal?: AbortSignal }) => new Promise((res, rej) => {
          options?.signal?.addEventListener('abort', () => rej(new GitRunError({ args, aborted: true, exitCode: null, stdout: '', stderr: '' })));
          void gate.promise.then(res, rej);
        })) as never,
      },
    });
    const retryReserved2 = await reserveNewProject(
      { name: 'Second', repositoryUrl: 'https://github.com/org/retry-auth' },
      () => {},
      { root: async () => root, git: vi.fn() as never, github: async () => '/tools/gh' },
    );
    expect(() =>
      startAsyncProjectImport({
        owner: currentOwner,
        reserved: retryReserved2,
        name: 'RetryAuth',
        replaceImportId: failedJob.id,
        requireReplaceFailed: true,
        assertBackgroundCurrent: () => {},
        finalize: async () => ({}),
      }),
    ).toThrow(/WRITABLE_DIRECTORY_AUTHORIZATION_REQUIRED/);
    await retryReserved2.cleanup();
  });

  it('rejects cancellation once git finishes and finalization begins', async () => {
    const reserved = await reserveNewProject(
      { name: 'Finalizing', repositoryUrl: 'https://github.com/org/finalizing' },
      () => {},
      { root: async () => root, git: vi.fn() as never, github: async () => '/tools/gh' },
    );
    const finalizeEntered = deferred<void>();
    const finalizeGate = deferred<{ createdProjectKey?: string }>();
    const registered: string[] = [];
    const offRegistered = subscribeProjectImportRegistered((event) =>
      registered.push(event.createdProjectKey),
    );
    try {
      const started = startAsyncProjectImport({
        owner: currentOwner,
        reserved,
        name: 'Finalizing',
        assertBackgroundCurrent: () => {},
        finalize: async () => {
          finalizeEntered.resolve();
          return finalizeGate.promise;
        },
        deps: {
          git: vi.fn(async () => ({ stdout: '', stderr: '', exitCode: 0 })) as never,
        },
      });

      await finalizeEntered.promise;
      expect(hasActiveProjectImports()).toBe(true);
      expect(cancelProjectImport({ importId: started.id, ...currentOwner })).toEqual({ ok: false });
      expect(listProjectImports()[0]?.status).toBe('cloning');

      finalizeGate.resolve({ createdProjectKey: `local:${reserved.directory}` });
      await vi.waitFor(() => expect(registered).toEqual([`local:${reserved.directory}`]));
      expect(listProjectImports()[0]?.status).toBe('completed');
      expect(hasActiveProjectImports()).toBe(false);
    } finally {
      offRegistered();
    }
  });

  it('preserves the cloned directory and completes if finalization fails after committing registration', async () => {
    const reserved = await reserveNewProject(
      { name: 'Committed', repositoryUrl: 'https://github.com/org/committed' },
      () => {},
      { root: async () => root, git: vi.fn() as never, github: async () => '/tools/gh' },
    );
    const registered: string[] = [];
    const offRegistered = subscribeProjectImportRegistered((event) =>
      registered.push(event.createdProjectKey),
    );
    try {
      const started = startAsyncProjectImport({
        owner: currentOwner,
        reserved,
        name: 'Committed',
        assertBackgroundCurrent: () => {},
        finalize: async (callbacks) => {
          callbacks?.onCommitted?.(`local:${reserved.directory}`);
          throw new Error('post-commit snapshot failed');
        },
        deps: {
          git: vi.fn(async () => {
            await writeFile(path.join(reserved.directory, 'README.md'), 'cloned');
            return { stdout: '', stderr: '', exitCode: 0 };
          }) as never,
        },
      });

      await vi.waitFor(() => expect(hasActiveProjectImports()).toBe(false));
      expect(listProjectImports()).toMatchObject([
        { id: started.id, status: 'completed', createdProjectKey: `local:${reserved.directory}` },
      ]);
      expect(registered).toEqual([`local:${reserved.directory}`]);
      expect(await readdir(reserved.directory)).toEqual(['README.md']);
    } finally {
      offRegistered();
    }
  });

  it('preserves the cloned directory and suppresses broadcasts when the account switches after commit', async () => {
    const reserved = await reserveNewProject(
      { name: 'OwnerSwitch', repositoryUrl: 'https://github.com/org/owner-switch' },
      () => {},
      { root: async () => root, git: vi.fn() as never, github: async () => '/tools/gh' },
    );
    const registered: string[] = [];
    const changedOwners: Array<string | null> = [];
    const offRegistered = subscribeProjectImportRegistered((event) =>
      registered.push(event.createdProjectKey),
    );
    const offChanged = subscribeProjectImportsChanged((event) =>
      changedOwners.push(event.ownerStamp.dataOwnerId),
    );
    try {
      startAsyncProjectImport({
        owner: currentOwner,
        reserved,
        name: 'OwnerSwitch',
        assertBackgroundCurrent: () => {},
        finalize: async (callbacks) => {
          callbacks?.onCommitted?.(`local:${reserved.directory}`);
          currentOwner = { dataOwnerId: 'owner-2', ownerGeneration: 2 };
          throw new Error('PRECONDITION_FAILED: Project account changed');
        },
        deps: {
          git: vi.fn(async () => {
            await writeFile(path.join(reserved.directory, 'README.md'), 'cloned');
            return { stdout: '', stderr: '', exitCode: 0 };
          }) as never,
        },
      });

      await vi.waitFor(() => expect(hasActiveProjectImports()).toBe(false));
      expect(listProjectImports()).toEqual([]);
      expect(registered).toEqual([]);
      expect(changedOwners).toEqual(['owner-1']);
      expect(await readdir(reserved.directory)).toEqual(['README.md']);
    } finally {
      offChanged();
      offRegistered();
    }
  });

  it('cleans up the cloned directory when finalization throws before committing registration', async () => {
    const reserved = await reserveNewProject(
      { name: 'PreCommitFail', repositoryUrl: 'https://github.com/org/pre-commit-fail' },
      () => {},
      { root: async () => root, git: vi.fn() as never, github: async () => '/tools/gh' },
    );
    startAsyncProjectImport({
      owner: currentOwner,
      reserved,
      name: 'PreCommitFail',
      assertBackgroundCurrent: () => {},
      finalize: async () => {
        throw new Error('Could not register project directory');
      },
      deps: {
        git: vi.fn(async () => {
          await writeFile(path.join(reserved.directory, 'README.md'), 'cloned');
          return { stdout: '', stderr: '', exitCode: 0 };
        }) as never,
      },
    });

    await vi.waitFor(() => expect(listProjectImports()[0]?.status).toBe('failed'));
    expect(await readdir(root)).toEqual([]);
  });

  it('preserves the cloned directory but marks failed when rollback fails after registration', async () => {
    const reserved = await reserveNewProject(
      { name: 'PreserveOnRollbackFail', repositoryUrl: 'https://github.com/org/preserve-on-rollback' },
      () => {},
      { root: async () => root, git: vi.fn() as never, github: async () => '/tools/gh' },
    );
    const registered: string[] = [];
    const offRegistered = subscribeProjectImportRegistered((event) =>
      registered.push(event.createdProjectKey),
    );
    try {
      startAsyncProjectImport({
        owner: currentOwner,
        reserved,
        name: 'PreserveOnRollbackFail',
        assertBackgroundCurrent: () => {},
        finalize: async (callbacks) => {
          callbacks?.onPreserveDirectory?.();
          throw new Error('visibility restore failed');
        },
        deps: {
          git: vi.fn(async () => {
            await writeFile(path.join(reserved.directory, 'README.md'), 'cloned');
            return { stdout: '', stderr: '', exitCode: 0 };
          }) as never,
        },
      });

      await vi.waitFor(() => expect(listProjectImports()[0]?.status).toBe('failed'));
      expect(registered).toEqual([]);
      expect(await readdir(reserved.directory)).toEqual(['README.md']);
    } finally {
      offRegistered();
    }
  });
});

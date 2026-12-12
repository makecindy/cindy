import os from 'node:os';
import path from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const gitExecMock = vi.hoisted(() => vi.fn());

vi.mock('../worktree/gitExec', () => {
  class GitExecError extends Error {
    stderr = '';
    stdout = '';
    exitCode: number | null = null;
    cause: unknown;
    constructor(_input: unknown) {
      super('mock git exec error');
    }
  }
  return {
    GitExecError,
    gitExec: (...args: unknown[]) => gitExecMock(...args),
  };
});

import { GitExecError } from '../worktree/gitExec';
import { buildSnapshotFilePlan } from '../git-snapshot/snapshotFileFilter';
import {
  createShadowSavepoint,
  listUnprotectedPaths,
  SnapshotBlockedByGitStateError,
} from '../git-snapshot/gitSnapshotService';

const REPO = path.join(os.tmpdir(), 'snapshot-overflow-nonexistent-repo');

function installOverflowGitExec(): void {
  gitExecMock.mockImplementation(async (args: readonly string[]) => {
    if (args.includes('status')) {
      const err = new GitExecError({ args: [...args], exitCode: null, stderr: '', stdout: '' });
      err.message = 'spawn maxBuffer length exceeded';
      throw err;
    }
    if (args.includes('config') && args.includes('--list')) {
      return { stdout: '', stderr: '' };
    }
    if (args.includes('--git-path')) {
      return { stdout: 'no-such-marker\n', stderr: '' };
    }
    throw new Error(`unexpected git call: ${args.join(' ')}`);
  });
}

beforeEach(() => {
  gitExecMock.mockReset();
  installOverflowGitExec();
});

describe('git status overflow fails closed for shadow consumers', () => {
  it('buildSnapshotFilePlan marks the plan as statusTruncated with empty views', async () => {
    const plan = await buildSnapshotFilePlan(REPO);

    expect(plan.statusTruncated).toBe(true);
    expect(plan.includedFiles).toEqual([]);
    expect(plan.skippedFiles).toEqual([]);
  });

  it('listUnprotectedPaths returns null instead of pretending paths are protected', async () => {
    await expect(listUnprotectedPaths(REPO, ['src/a.ts'])).resolves.toBeNull();
  });

  it('createShadowSavepoint refuses to record a baseline on an unknown dirty view', async () => {
    await expect(
      createShadowSavepoint(REPO, {
        sessionId: 's1',
        label: 'baseline',
        meta: { kind: 'turn-start' },
      }),
    ).rejects.toMatchObject({
      name: 'SnapshotBlockedByGitStateError',
      state: { reason: 'status-overflow' },
    });
    expect(SnapshotBlockedByGitStateError).toBeDefined();
  });
});

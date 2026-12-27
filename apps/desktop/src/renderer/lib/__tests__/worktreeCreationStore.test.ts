import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

import * as worktreeCreationStoreModule from '../worktreeCreationStore';
import { formatWorktreeCreationProgress, worktreeCreationStore } from '../worktreeCreationStore';

afterEach(() => {
  setDataOwnerGeneration(null);
  worktreeCreationStore.reset();
});

describe('worktreeCreationStore host provisioning sync', () => {
  it('releases a first-input handoff on account change without clearing a newer handoff', () => {
    setDataOwnerGeneration('first-owner');
    const releaseOld = worktreeCreationStore.holdFirstInputHandoff('task');

    setDataOwnerGeneration('next-owner');
    expect(worktreeCreationStore.get('task')).toBeUndefined();

    const releaseNew = worktreeCreationStore.holdFirstInputHandoff('task');
    releaseOld();
    expect(worktreeCreationStore.get('task')).toEqual({ status: 'handing-off-first-input' });
    releaseNew();
    expect(worktreeCreationStore.get('task')).toBeUndefined();
  });
  it('syncs provisioning and failed snapshots while preserving renderer-owned draft entries', () => {
    const listener = vi.fn();
    const unsub = worktreeCreationStore.subscribe(listener);
    try {
      worktreeCreationStore.set('draft-1', {
        status: 'creating',
        name: 'local-draft',
        startedAt: 1000,
      });

      worktreeCreationStore.syncHostProvisioning('task-1', {
        sessionId: 'task-1',
        status: 'provisioning',
        stage: 'queued',
        startedAt: 2000,
        name: 'calm-oak',
      });
      expect(worktreeCreationStore.get('task-1')).toEqual({
        status: 'creating',
        name: 'calm-oak',
        startedAt: 2000,
        stage: 'queued',
        hostManaged: true,
      });

      worktreeCreationStore.syncHostProvisioning('draft-1', null);
      expect(worktreeCreationStore.get('draft-1')).toMatchObject({
        status: 'creating',
        name: 'local-draft',
      });

      worktreeCreationStore.syncHostProvisioning('task-1', {
        sessionId: 'task-1',
        status: 'failed',
        startedAt: 2000,
        name: 'calm-oak',
        error: 'App restarted during worktree creation',
        interruptedOnRestart: true,
      });
      expect(worktreeCreationStore.get('task-1')).toEqual({
        status: 'failed',
        name: 'calm-oak',
        error: 'App restarted during worktree creation',
        canRetry: true,
        interruptedOnRestart: true,
      });

      worktreeCreationStore.replaceHostProvisioningList([
        {
          sessionId: 'task-2',
          status: 'provisioning',
          stage: 'creating',
          startedAt: 4000,
        },
      ]);
      expect(worktreeCreationStore.get('task-1')).toBeUndefined();
      expect(worktreeCreationStore.get('task-2')).toEqual({
        status: 'creating',
        name: '',
        startedAt: 4000,
        stage: 'creating',
        hostManaged: true,
      });
      expect(worktreeCreationStore.get('draft-1')).toMatchObject({
        status: 'creating',
        name: 'local-draft',
      });

      worktreeCreationStore.syncHostProvisioning('task-2', null);
      expect(worktreeCreationStore.get('task-2')).toBeUndefined();
      expect(listener).toHaveBeenCalled();
    } finally {
      unsub();
    }
  });

  it('updates live progress on creating entries and formats structured phases through i18n', () => {
    worktreeCreationStore.set('local-1', {
      status: 'creating',
      name: 'cindy/demo',
      startedAt: 1000,
    });
    worktreeCreationStore.updateProgress('local-1', {
      phase: 'cloning',
      filesTotal: 50000,
    });
    expect(worktreeCreationStore.get('local-1')).toEqual({
      status: 'creating',
      name: 'cindy/demo',
      startedAt: 1000,
      progress: { phase: 'cloning', filesTotal: 50000 },
    });

    worktreeCreationStore.updateProgress('missing', { phase: 'checkout' });
    expect(worktreeCreationStore.get('missing')).toBeUndefined();

    const t = ((key: string, opts?: Record<string, unknown>) =>
      opts?.count !== undefined ? `${key}:${opts.count}` : key) as unknown as Parameters<
      typeof formatWorktreeCreationProgress
    >[1];
    expect(formatWorktreeCreationProgress({ phase: 'cloning', filesTotal: 50000 }, t)).toBe(
      'newChat.worktreeCreatingOverlay.progressCloningFiles:50000',
    );
    expect(
      formatWorktreeCreationProgress(
        { phase: 'cloning', percent: 42, filesDone: 4200, filesTotal: 10000, bytesText: '12.3/30.0 GiB' },
        t,
      ),
    ).toBe('42% · 12.3/30.0 GiB');
    expect(formatWorktreeCreationProgress({ phase: 'checkout' }, t)).toBe(
      'newChat.worktreeCreatingOverlay.progressCheckout',
    );
    expect(formatWorktreeCreationProgress({ phase: 'refreshing' }, t)).toBe(
      'newChat.worktreeCreatingOverlay.progressRefreshingIndex',
    );
  });
});

type ActionApply = (
  sessionId: string,
  result: import('../../../shared/worktreeProvisioning').WorktreeProvisioningActionResult | undefined,
) => void;

const applyWorktreeProvisioningActionResult = (
  worktreeCreationStoreModule as typeof worktreeCreationStoreModule & {
    applyWorktreeProvisioningActionResult?: ActionApply;
  }
).applyWorktreeProvisioningActionResult;

describe('worktree provisioning action results', () => {
  it('clears failed preparation state and applies provisioning snapshots from action results', () => {
    expect(applyWorktreeProvisioningActionResult).toBeTypeOf('function');
    worktreeCreationStore.syncHostProvisioning('task-1', {
      sessionId: 'task-1',
      status: 'failed',
      startedAt: 2000,
      name: 'calm-oak',
      error: 'worktree creation failed',
      interruptedOnRestart: true,
    });
    expect(worktreeCreationStore.get('task-1')).toMatchObject({
      status: 'failed',
      canRetry: true,
    });

    applyWorktreeProvisioningActionResult?.('task-1', { ok: true });
    expect(worktreeCreationStore.get('task-1')).toBeUndefined();

    worktreeCreationStore.syncHostProvisioning('task-1', {
      sessionId: 'task-1',
      status: 'failed',
      startedAt: 2000,
      name: 'calm-oak',
      error: 'worktree creation failed',
    });
    applyWorktreeProvisioningActionResult?.('task-1', {
      ok: true,
      snapshot: {
        sessionId: 'task-1',
        status: 'provisioning',
        stage: 'creating',
        startedAt: 3000,
        name: 'calm-oak',
      },
    });
    expect(worktreeCreationStore.get('task-1')).toEqual({
      status: 'creating',
      name: 'calm-oak',
      startedAt: 3000,
      stage: 'creating',
      hostManaged: true,
    });
  });

  it('keeps failed preparation state when an action returns an error or no snapshot', () => {
    worktreeCreationStore.syncHostProvisioning('task-2', {
      sessionId: 'task-2',
      status: 'failed',
      startedAt: 2000,
      name: 'calm-oak',
      error: 'worktree creation failed',
    });
    const failed = worktreeCreationStore.get('task-2');

    applyWorktreeProvisioningActionResult?.('task-2', {
      ok: false,
      errorCode: 'PRECONDITION_FAILED',
      message: 'state changed',
    });
    expect(worktreeCreationStore.get('task-2')).toBe(failed);
  });

  it('applies provisioning action results from the failed worktree controls', () => {
    const source = readFileSync(
      resolve(__dirname, '../../features/cc-agent/CCAgentSessionView.tsx'),
      'utf8',
    );
    const dismissAt = source.indexOf('worktreeDismissProvisioning?.');
    const retryAt = source.indexOf('worktreeRetryProvisioning?.');
    expect(dismissAt).toBeGreaterThan(-1);
    expect(retryAt).toBeGreaterThan(-1);
    expect(source.slice(dismissAt, dismissAt + 320)).toContain(
      'applyWorktreeProvisioningActionResult(',
    );
    expect(source.slice(retryAt, retryAt + 320)).toContain(
      'applyWorktreeProvisioningActionResult(',
    );
  });
});

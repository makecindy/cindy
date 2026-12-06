import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  prependCreated: vi.fn(),
  removeLocal: vi.fn(),
  purgeSession: vi.fn(),
  preview: vi.fn(),
  previewCleared: vi.fn(),
  discard: vi.fn(async (): Promise<{ discarded: boolean; remaining?: boolean }> => ({ discarded: true })),
  commit: vi.fn(async () => ({ committed: true })),
}));

vi.mock('@/lib/sessionService', () => ({ create: mocks.create }));
vi.mock('@/lib/sessionsStore', () => ({
  sessionsStore: { prependCreated: mocks.prependCreated, removeLocal: mocks.removeLocal },
}));
vi.mock('@/lib/makerChatStore', () => ({ makerChatStore: { purgeSession: mocks.purgeSession } }));
vi.mock('@/lib/sessionsBus', () => ({
  emitAutoTitlePreview: mocks.preview,
  emitAutoTitlePreviewCleared: mocks.previewCleared,
}));

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { Session } from '@/lib/ccAgent.types';
import { groupSessions } from '../lib/projectGrouping';
import { getProvisionalDraftProjectTaskId } from '../lib/provisionalDraftTaskId';

import {
  canOpenProvisionalDraftTask,
  composerDocPlainText,
  detachMismatchedProvisionalDraftForSend,
  discardProvisionalDraftTask,
  ensureProvisionalDraftTask,
  prepareProvisionalDraftForSend,
  previewProvisionalDraftTitle,
  ProvisionalDraftTaskBusyError,
  provisionalDraftTaskId,
  provisionalDraftTaskIdForCurrentOwner,
  resetProvisionalDraftTaskForTest,
  subscribeProvisionalDraftTask,
  takeProvisionalDraftTask,
  type ProvisionalDraftCreateArgs,
} from '../provisionalDraftTask';

const args = (patch: Partial<ProvisionalDraftCreateArgs> = {}): ProvisionalDraftCreateArgs => ({
  id: 'draft-1',
  agentKind: 'cc',
  model: 'model-a',
  effort: 'high',
  permissionMode: 'auto',
  fastMode: false,
  planModeEnabled: false,
  workingDir: '/repo',
  workspaceKind: 'project',
  extraDirs: [],
  writableDirs: [],
  providerId: null,
  ...patch,
});

describe('provisional draft task', () => {
  beforeEach(() => {
    resetProvisionalDraftTaskForTest();
    vi.clearAllMocks();
    mocks.create.mockImplementation(async (body: { id: string }) => ({ id: body.id, workingDir: '/repo' }));
    (globalThis as { window?: unknown }).window = {
      electronAPI: {
        maker: {
          discardProvisionalSession: mocks.discard,
          commitProvisionalSession: mocks.commit,
        },
      },
    };
  });
  afterEach(() => {
    delete (globalThis as { window?: unknown }).window;
  });

  it('opens one unsent task while typing and reuses it for the same settings', async () => {
    await ensureProvisionalDraftTask(args());
    await ensureProvisionalDraftTask(args());
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({ id: 'draft-1', provisional: true }));
    expect(mocks.prependCreated).toHaveBeenCalledTimes(1);
    expect(provisionalDraftTaskId()).toBe('draft-1');
  });

  it('reopens under the same id when a setting of the task changes', async () => {
    await ensureProvisionalDraftTask(args());
    await ensureProvisionalDraftTask(args({ model: 'model-b' }));
    expect(mocks.discard).toHaveBeenCalledWith('draft-1');
    expect(mocks.removeLocal).toHaveBeenCalledWith('draft-1');
    expect(mocks.create).toHaveBeenCalledTimes(2);
    expect(mocks.create.mock.calls[1]?.[0]).toMatchObject({ id: 'draft-1', model: 'model-b' });
  });

  it('deletes the task when the input is cleared', async () => {
    await ensureProvisionalDraftTask(args());
    previewProvisionalDraftTitle('Fix the login bug');
    await discardProvisionalDraftTask();
    expect(mocks.discard).toHaveBeenCalledWith('draft-1');
    expect(mocks.previewCleared).toHaveBeenCalledWith('draft-1');
    expect(provisionalDraftTaskId()).toBeNull();
  });

  it('hands the task to the send when the settings still match', async () => {
    await ensureProvisionalDraftTask(args());
    const taken = await takeProvisionalDraftTask(args());
    expect(taken?.id).toBe('draft-1');
    expect(mocks.commit).toHaveBeenCalledWith('draft-1');
    expect(mocks.discard).not.toHaveBeenCalled();
    expect(provisionalDraftTaskId()).toBeNull();
  });

  // Unit regression for the 2026-10-23 sidebar jump: the old tests only checked
  // the final handoff, not grouping during commit or when draft identity clears.
  it('keeps the task in its project throughout the asynchronous send handoff', async () => {
    const row = await ensureProvisionalDraftTask(args()) as Session;
    const placements: string[][] = [];
    const observe = () => placements.push(groupSessions([row], {
      provisionalDraftTaskId: getProvisionalDraftProjectTaskId(),
    }).unclassified.map((s) => s.id));
    mocks.commit.mockImplementationOnce(async () => {
      observe();
      await Promise.resolve();
      observe();
      return { committed: true };
    });
    const unsubscribe = subscribeProvisionalDraftTask(observe);
    try {
      await takeProvisionalDraftTask(args());
      observe();
      expect(placements.length).toBeGreaterThan(0);
      expect(placements.every((ids) => ids.length === 0)).toBe(true);
      // Even a late pre-send snapshot stays in the project; navigation must
      // already treat the id as an ordinary task rather than redirect to /new.
      expect(provisionalDraftTaskId()).toBeNull();
      expect(groupSessions([{ ...row, userSendAt: null }], {
        provisionalDraftTaskId: getProvisionalDraftProjectTaskId(),
      }).projects[0]?.sessions[0]?.id).toBe('draft-1');
      await ensureProvisionalDraftTask(args({ id: 'draft-2' }));
      expect(getProvisionalDraftProjectTaskId()).toBe('draft-2');
      await discardProvisionalDraftTask();
      expect(getProvisionalDraftProjectTaskId()).toBeNull();
    } finally {
      unsubscribe();
    }
  });

  // Empty checks wait in the existing serial queue; resumed input must win
  // even if the timeout fired before an in-flight create finished (unit).
  it('rechecks an empty cleanup when its queued operation actually runs', async () => {
    const opening = ensureProvisionalDraftTask(args());
    let empty = true;
    const discarding = discardProvisionalDraftTask(() => empty);
    empty = false;
    await opening;
    await discarding;
    expect(provisionalDraftTaskId()).toBe('draft-1');
    expect(mocks.discard).not.toHaveBeenCalled();
  });

  it('deletes it first when the send uses different settings, so the normal create can reuse the id', async () => {
    await ensureProvisionalDraftTask(args());
    await expect(takeProvisionalDraftTask(args({ effort: 'low' }))).resolves.toBeNull();
    expect(mocks.discard).toHaveBeenCalledWith('draft-1');
    expect(mocks.commit).not.toHaveBeenCalled();
  });

  it('runs operations in order, so a send never races a half-open task', async () => {
    let release: () => void = () => {};
    mocks.create.mockImplementationOnce(
      (body: { id: string }) =>
        new Promise((resolve) => {
          release = () => resolve({ id: body.id, workingDir: '/repo' });
        }),
    );
    const opening = ensureProvisionalDraftTask(args());
    const taking = takeProvisionalDraftTask(args());
    await vi.waitFor(() => expect(mocks.create).toHaveBeenCalled());
    expect(mocks.commit).not.toHaveBeenCalled();
    release();
    await opening;
    await expect(taking).resolves.toMatchObject({ id: 'draft-1' });
    expect(mocks.commit).toHaveBeenCalledWith('draft-1');
  });

  it('keeps tracking the task when it could not be deleted, instead of reopening the same id', async () => {
    await ensureProvisionalDraftTask(args());
    mocks.discard
      .mockResolvedValueOnce({ discarded: false, remaining: true } as never)
      .mockResolvedValueOnce({ discarded: false, remaining: true } as never);
    await discardProvisionalDraftTask();
    expect(provisionalDraftTaskId()).toBe('draft-1');
    expect(mocks.removeLocal).not.toHaveBeenCalled();
    // A settings change cannot reopen over the still-existing row; the next attempt retries the delete.
    await expect(ensureProvisionalDraftTask(args({ model: 'model-b' }))).resolves.toBeNull();
    expect(mocks.create).toHaveBeenCalledTimes(1);
    await ensureProvisionalDraftTask(args({ model: 'model-b' }));
    expect(mocks.create).toHaveBeenCalledTimes(2);
  });

  it('refuses a send that would recreate the same id while the old unsent task still exists', async () => {
    await ensureProvisionalDraftTask(args());
    mocks.discard.mockResolvedValueOnce({ discarded: false, remaining: true } as never);
    await expect(takeProvisionalDraftTask(args({ effort: 'low' }))).rejects.toBeInstanceOf(
      ProvisionalDraftTaskBusyError,
    );
    expect(provisionalDraftTaskId()).toBe('draft-1');
  });

  // Unit regression: when send settings diverge from an open provisional task whose
  // discard is blocked behind an in-flight prewarm lock, minting a fresh id and
  // retiring the old task in the background must let takeProvisionalDraftTask return
  // immediately instead of blocking navigation/create.
  it('mints a fresh session id and retires a mismatched provisional task without blocking send', async () => {
    await ensureProvisionalDraftTask(args());
    let releaseDiscard!: (value: { discarded: boolean }) => void;
    mocks.discard.mockImplementationOnce(
      () => new Promise((resolve) => { releaseDiscard = resolve; }),
    );
    const sendArgs = args({ model: 'model-b' });
    const freshId = detachMismatchedProvisionalDraftForSend(sendArgs, () => 'fresh-2');
    expect(freshId).toBe('fresh-2');
    // New draft tabs must not attach to the retiring provisional id.
    expect(provisionalDraftTaskIdForCurrentOwner()).toBeNull();

    // takeProvisionalDraftTask for the fresh id resolves immediately while discard is still pending.
    await expect(takeProvisionalDraftTask({ ...sendArgs, id: freshId })).resolves.toBeNull();
    expect(mocks.discard).toHaveBeenCalledExactlyOnceWith('draft-1');

    releaseDiscard({ discarded: true });
    await vi.waitFor(() => expect(mocks.removeLocal).toHaveBeenCalledWith('draft-1'));
    expect(provisionalDraftTaskId()).toBeNull();
  });

  it('keeps the original id when writableDirs bind picker grants to the draft id', async () => {
    await ensureProvisionalDraftTask(args());
    const kept = detachMismatchedProvisionalDraftForSend(
      args({ model: 'model-b', writableDirs: ['/out'] }),
      () => 'fresh-2',
    );
    expect(kept).toBe('draft-1');
    expect(mocks.discard).not.toHaveBeenCalled();
  });

  // Unit regression: when optimistic navigation claims a matching provisional task
  // before commit finishes, provisionalDraftTaskId() must clear synchronously (so
  // SessionView does not redirect back to /new and empty-draft cleanup does not
  // delete the task on unmount) while retaining sidebar project placement.
  it('claims a matching provisional task synchronously without losing project placement or re-exposing draft id', async () => {
    let releaseCreate!: () => void;
    mocks.create.mockImplementationOnce(
      (body: { id: string }) =>
        new Promise((resolve) => {
          releaseCreate = () => resolve({ id: body.id, workingDir: '/repo' });
        }),
    );
    const opening = ensureProvisionalDraftTask(args());
    const preparedId = prepareProvisionalDraftForSend(args(), () => 'fresh-2');
    expect(preparedId).toBe('draft-1');
    expect(provisionalDraftTaskId()).toBeNull();
    // Even when the in-flight create resolves and calls notify(), the claimed task
    // stays hidden from provisionalDraftTaskId() and keeps its project placement.
    await vi.waitFor(() => expect(mocks.create).toHaveBeenCalled());
    releaseCreate();
    await opening;
    expect(provisionalDraftTaskId()).toBeNull();
    expect(provisionalDraftTaskIdForCurrentOwner()).toBeNull();
    expect(getProvisionalDraftProjectTaskId()).toBe('draft-1');

    const taken = await takeProvisionalDraftTask(args());
    expect(taken?.id).toBe('draft-1');
    expect(mocks.commit).toHaveBeenCalledWith('draft-1');
  });

  // Unit regression: retiring an in-flight ensureProvisionalDraftTask mid-create must
  // discard immediately without flashing in sidebar, never trap failed discards as an
  // unreachable ghost, protect claimed tasks from stray discard/title-clear, and let
  // worktree sends (disallowReuse) mint a fresh id without touching claimedId.
  it('discards an in-flight mismatched create without sidebar flash and recovers cleanly on failed discard', async () => {
    let releaseCreate!: () => void;
    mocks.create.mockImplementationOnce(
      (body: { id: string }) =>
        new Promise((resolve) => {
          releaseCreate = () => resolve({ id: body.id, workingDir: '/repo' });
        }),
    );
    const opening = ensureProvisionalDraftTask(args({ model: 'model-a' }));
    await vi.waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1));

    const freshId = prepareProvisionalDraftForSend(args({ model: 'model-b' }), () => 'fresh-2');
    expect(freshId).toBe('fresh-2');

    releaseCreate();
    await opening;
    await vi.waitFor(() => expect(mocks.discard).toHaveBeenCalledWith('draft-1'));
    expect(mocks.prependCreated).not.toHaveBeenCalled();
    expect(provisionalDraftTaskId()).toBeNull();
    expect(provisionalDraftTaskIdForCurrentOwner()).toBeNull();

    // If discarding a retired task fails (remaining: true), it must remain recoverable
    // by the next draft page rather than becoming an unreachable ghost.
    await ensureProvisionalDraftTask(args({ id: 'draft-2', model: 'model-a' }));
    mocks.discard.mockResolvedValueOnce({ discarded: false, remaining: true });
    expect(prepareProvisionalDraftForSend(args({ id: 'draft-2', model: 'model-b' }), () => 'fresh-3')).toBe('fresh-3');
    await vi.waitFor(() => expect(mocks.discard).toHaveBeenCalledWith('draft-2'));
    await Promise.resolve();
    expect(provisionalDraftTaskIdForCurrentOwner()).toBe('draft-2');
  });

  it('protects claimed provisional tasks from stray discards and never claims when disallowReuse is set', async () => {
    await ensureProvisionalDraftTask(args());
    // Worktree send (disallowReuse: true) must retire the non-worktree task and mint a fresh id
    // without claiming the old id.
    const worktreeId = prepareProvisionalDraftForSend(args(), () => 'wt-2', { disallowReuse: true });
    expect(worktreeId).toBe('wt-2');
    await vi.waitFor(() => expect(mocks.discard).toHaveBeenCalledWith('draft-1'));

    // Claimed task resists stray discard & title clear, and cleans up claimedId if pending create fails.
    await ensureProvisionalDraftTask(args({ id: 'draft-3' }));
    previewProvisionalDraftTitle('draft title');
    mocks.previewCleared.mockClear();
    expect(prepareProvisionalDraftForSend(args({ id: 'draft-3' }), () => 'fresh-4')).toBe('draft-3');
    await discardProvisionalDraftTask();
    previewProvisionalDraftTitle(null);
    expect(mocks.discard).not.toHaveBeenCalledWith('draft-3');
    expect(mocks.previewCleared).not.toHaveBeenCalled();
    const taken = await takeProvisionalDraftTask(args({ id: 'draft-3' }));
    expect(taken?.id).toBe('draft-3');

    // Failed pending create that was claimed must release project placement on takeProvisionalDraftTask.
    let rejectCreate!: (err: Error) => void;
    let createEnteredResolve!: () => void;
    const createEntered = new Promise<void>((resolve) => { createEnteredResolve = resolve; });
    mocks.create.mockImplementationOnce(
      () => new Promise((_resolve, reject) => {
        rejectCreate = reject;
        createEnteredResolve();
      }),
    );
    const failedOpen = ensureProvisionalDraftTask(args({ id: 'draft-4' }));
    expect(prepareProvisionalDraftForSend(args({ id: 'draft-4' }), () => 'fresh-5')).toBe('draft-4');
    expect(getProvisionalDraftProjectTaskId()).toBe('draft-4');
    await createEntered;
    rejectCreate(new Error('create failed'));
    await failedOpen;
    await expect(takeProvisionalDraftTask(args({ id: 'draft-4' }))).resolves.toBeNull();
    expect(getProvisionalDraftProjectTaskId()).toBeNull();
  });

  it('fails the send instead of handing over a task whose account changed while committing', async () => {
    setDataOwnerGeneration('account-a', 1);
    await ensureProvisionalDraftTask(args());
    mocks.commit.mockImplementationOnce(async () => {
      setDataOwnerGeneration('account-b', 2);
      return { committed: false };
    });
    await expect(takeProvisionalDraftTask(args())).rejects.toBeInstanceOf(ProvisionalDraftTaskBusyError);
    setDataOwnerGeneration(null, 0);
  });

  it('never hands another account\'s unsent task to a send after an account switch', async () => {
    setDataOwnerGeneration('account-a', 1);
    await ensureProvisionalDraftTask(args());
    setDataOwnerGeneration('account-b', 2);
    // A new-task page opened in the new account mints its own id instead of reusing this one.
    expect(provisionalDraftTaskIdForCurrentOwner()).toBeNull();
    await expect(takeProvisionalDraftTask(args())).resolves.toBeNull();
    expect(mocks.commit).not.toHaveBeenCalled();
    // Not deleted from the new account's database either.
    expect(mocks.discard).not.toHaveBeenCalled();
    expect(provisionalDraftTaskId()).toBeNull();
    setDataOwnerGeneration(null, 0);
  });

  it('does not open tasks for drafts that run elsewhere or need writable folders', () => {
    expect(canOpenProvisionalDraftTask(args())).toBe(true);
    expect(canOpenProvisionalDraftTask(args({ workspaceKind: 'dialogue', workingDir: undefined }))).toBe(true);
    expect(canOpenProvisionalDraftTask(args({ remoteHostId: 'ssh-1' }))).toBe(false);
    expect(canOpenProvisionalDraftTask(args({ agentDeviceId: 'other' }))).toBe(false);
    expect(canOpenProvisionalDraftTask(args({ writableDirs: ['/out'] }))).toBe(false);
    expect(canOpenProvisionalDraftTask(args({ workingDir: undefined }))).toBe(false);
  });

  it('reads the composer text for the title preview', () => {
    expect(
      composerDocPlainText({
        type: 'doc',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: 'Fix ' }, { type: 'text', text: 'login' }] },
          { type: 'paragraph', content: [{ type: 'text', text: 'today' }] },
        ],
      }),
    ).toBe('Fix login\ntoday');
    expect(composerDocPlainText(null)).toBe('');
  });
});

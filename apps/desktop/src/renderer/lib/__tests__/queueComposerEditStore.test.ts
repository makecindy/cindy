// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  getDraft,
  plainTextToTiptapDoc,
  saveDraft,
  setComposerDraftOwner,
} from '@/lib/composerDraftStore';
import type { AttachedFile } from '@/lib/fileTypes';
import {
  queueComposerEditDraftKey,
  type QueueComposerEditState,
} from '@/lib/queueComposerEdit';
import {
  beginQueueComposerEditSession,
  completeQueueComposerEditSession,
  discardQueueComposerEditSession,
  getQueueComposerEdit,
  isQueueComposerEditSaving,
  reconcileQueueComposerEditWithProjection,
  setQueueComposerEditSaving,
  subscribeQueueComposerEdit,
} from '@/lib/queueComposerEditStore';

const cleanupCachedImages = vi.fn(async () => undefined);
const cleanupStagedChatAttachments = vi.fn(async () => undefined);

function makeFile(overrides: Partial<AttachedFile> & { id: string }): AttachedFile {
  return {
    name: `${overrides.id}.png`,
    path: `/tmp/${overrides.id}.bin`,
    ext: '.png',
    size: 100,
    category: 'image',
    mimeType: 'image/png',
    url: `xdt-image://session/${overrides.id}.png`,
    ...overrides,
  };
}

function makeEdit(sessionId: string, clientId: string, originalAttachmentIds: string[] = []): QueueComposerEditState {
  return {
    sessionId,
    clientId,
    draftKey: queueComposerEditDraftKey(sessionId, clientId),
    originalAttachmentIds,
  };
}

beforeEach(() => {
  cleanupCachedImages.mockClear();
  cleanupStagedChatAttachments.mockClear();
  vi.stubGlobal('electronAPI', {
    cleanupCachedImages,
    cleanupStagedChatAttachments,
  });
  setDataOwnerGeneration('owner-a', 1);
  setComposerDraftOwner('owner-a');
});

afterEach(() => {
  window.dispatchEvent(new Event('pagehide'));
  setDataOwnerGeneration(null, 0);
  setComposerDraftOwner(null);
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe('queueComposerEditStore', () => {
  it('isolates paused edits across sessions and releases locks at most once', () => {
    const editA = makeEdit('sess-a', 'q-a', ['orig-a']);
    const editB = makeEdit('sess-b', 'q-b');
    const acquireA = vi.fn();
    const releaseA = vi.fn();
    const acquireB = vi.fn();
    const releaseB = vi.fn();
    const listenerA = vi.fn();
    const listenerB = vi.fn();

    const offA = subscribeQueueComposerEdit('sess-a', listenerA);
    const offB = subscribeQueueComposerEdit('sess-b', listenerB);

    expect(beginQueueComposerEditSession(editA, acquireA, releaseA)).toBe(true);
    expect(beginQueueComposerEditSession(editB, acquireB, releaseB)).toBe(true);
    expect(acquireA).toHaveBeenCalledTimes(1);
    expect(acquireB).toHaveBeenCalledTimes(1);
    expect(getQueueComposerEdit('sess-a')).toEqual(editA);
    expect(getQueueComposerEdit('sess-b')).toEqual(editB);

    completeQueueComposerEditSession(editA);
    completeQueueComposerEditSession(editA);
    expect(releaseA).toHaveBeenCalledTimes(1);
    expect(getQueueComposerEdit('sess-a')).toBeNull();
    expect(getQueueComposerEdit('sess-b')).toEqual(editB);
    expect(releaseB).not.toHaveBeenCalled();

    discardQueueComposerEditSession('sess-b');
    expect(releaseB).toHaveBeenCalledTimes(1);
    expect(getQueueComposerEdit('sess-b')).toBeNull();

    offA();
    offB();
  });

  it('protects an in-flight save from cancel and projection reconciliation until saving completes', () => {
    const edit = makeEdit('sess-save', 'q-1', ['orig']);
    const release = vi.fn();
    const orig = makeFile({ id: 'orig', cacheUrlShared: true, stagedPathShared: true });
    const added = makeFile({ id: 'added' });
    saveDraft(edit.draftKey, {
      text: plainTextToTiptapDoc('updated'),
      attachments: [orig, added],
    });
    beginQueueComposerEditSession(edit, vi.fn(), release);

    expect(setQueueComposerEditSaving(edit, true)).toBe(true);
    expect(isQueueComposerEditSaving(edit)).toBe(true);
    expect(discardQueueComposerEditSession('sess-save', { expectedEdit: edit })).toBe(false);
    reconcileQueueComposerEditWithProjection('sess-save', [], []);
    expect(getQueueComposerEdit('sess-save')).toEqual(edit);
    expect(release).not.toHaveBeenCalled();

    expect(setQueueComposerEditSaving(edit, false)).toBe(true);
    reconcileQueueComposerEditWithProjection('sess-save', [], ['q-1']);
    expect(getQueueComposerEdit('sess-save')).toBeNull();
    expect(release).toHaveBeenCalledTimes(1);
    expect(getDraft(edit.draftKey)).toBeUndefined();
    expect(cleanupCachedImages).toHaveBeenCalledWith([added.url]);
    expect(cleanupStagedChatAttachments).toHaveBeenCalledWith([added.path]);
  });

  it('clears paused edits and cleans up added attachments on data owner change without leaking to the next owner', () => {
    const edit = makeEdit('sess-owner', 'q-owner', ['orig']);
    const release = vi.fn();
    const added = makeFile({ id: 'added-owner' });
    saveDraft(edit.draftKey, {
      text: plainTextToTiptapDoc('draft'),
      attachments: [makeFile({ id: 'orig' }), added],
    });
    beginQueueComposerEditSession(edit, vi.fn(), release);

    setDataOwnerGeneration('owner-b', 2);
    setComposerDraftOwner('owner-b');

    expect(getQueueComposerEdit('sess-owner')).toBeNull();
    expect(release).not.toHaveBeenCalled();
    expect(cleanupCachedImages).toHaveBeenCalledWith([added.url]);
    expect(cleanupStagedChatAttachments).toHaveBeenCalledWith([added.path]);
  });

  it('releases all held edit locks and cleans up added files on pagehide', () => {
    const edit = makeEdit('sess-unload', 'q-unload', ['orig']);
    const release = vi.fn();
    const added = makeFile({ id: 'added-unload' });
    saveDraft(edit.draftKey, {
      text: plainTextToTiptapDoc('draft'),
      attachments: [makeFile({ id: 'orig' }), added],
    });
    beginQueueComposerEditSession(edit, vi.fn(), release);

    window.dispatchEvent(new Event('pagehide'));

    expect(getQueueComposerEdit('sess-unload')).toBeNull();
    expect(release).toHaveBeenCalledTimes(1);
    expect(getDraft(edit.draftKey)).toBeUndefined();
    expect(cleanupCachedImages).toHaveBeenCalledWith([added.url]);
    expect(cleanupStagedChatAttachments).toHaveBeenCalledWith([added.path]);
  });

  it('preserves paused edit ownership across a rolled-back null owner transition and cleans up once a new owner commits', () => {
    const edit = makeEdit('sess-rollback', 'q-rollback', ['orig']);
    const release = vi.fn();
    const listener = vi.fn();
    const added = makeFile({ id: 'added-rollback' });
    saveDraft(edit.draftKey, {
      text: plainTextToTiptapDoc('keep me'),
      attachments: [makeFile({ id: 'orig' }), added],
    });
    const off = subscribeQueueComposerEdit('sess-rollback', listener);
    beginQueueComposerEditSession(edit, vi.fn(), release);

    setDataOwnerGeneration(null, 2);
    expect(getQueueComposerEdit('sess-rollback')).toBeNull();
    expect(release).not.toHaveBeenCalled();
    expect(cleanupCachedImages).not.toHaveBeenCalled();
    expect(cleanupStagedChatAttachments).not.toHaveBeenCalled();

    setDataOwnerGeneration('owner-a', 1);
    expect(getQueueComposerEdit('sess-rollback')).toEqual(edit);
    expect(getDraft(edit.draftKey)?.attachments.map((file) => file.id)).toEqual(['orig', 'added-rollback']);

    setDataOwnerGeneration(null, 3);
    setDataOwnerGeneration('owner-b', 4);
    expect(getQueueComposerEdit('sess-rollback')).toBeNull();
    expect(release).not.toHaveBeenCalled();
    expect(cleanupCachedImages).toHaveBeenCalledWith([added.url]);
    expect(cleanupStagedChatAttachments).toHaveBeenCalledWith([added.path]);
    off();
  });

  it('preserves added staged and cached files on pagehide while an edit save is in flight', () => {
    const edit = makeEdit('sess-saving-unload', 'q-saving', ['orig']);
    const release = vi.fn();
    const added = makeFile({ id: 'added-saving' });
    saveDraft(edit.draftKey, {
      text: plainTextToTiptapDoc('saving edit'),
      attachments: [makeFile({ id: 'orig' }), added],
    });
    beginQueueComposerEditSession(edit, vi.fn(), release);
    expect(setQueueComposerEditSaving(edit, true)).toBe(true);

    window.dispatchEvent(new Event('pagehide'));

    expect(getQueueComposerEdit('sess-saving-unload')).toBeNull();
    expect(release).toHaveBeenCalledTimes(1);
    expect(getDraft(edit.draftKey)).toBeUndefined();
    expect(cleanupCachedImages).not.toHaveBeenCalled();
    expect(cleanupStagedChatAttachments).not.toHaveBeenCalled();
  });

  it('applies save failure and save completion settled during a rolled-back null owner transition', () => {
    const failedEdit = makeEdit('sess-parked-fail', 'q-fail');
    const failedRelease = vi.fn();
    beginQueueComposerEditSession(failedEdit, vi.fn(), failedRelease);
    expect(setQueueComposerEditSaving(failedEdit, true)).toBe(true);

    setDataOwnerGeneration(null, 2);
    expect(setQueueComposerEditSaving(failedEdit, false)).toBe(true);

    setDataOwnerGeneration('owner-a', 1);
    expect(getQueueComposerEdit('sess-parked-fail')).toEqual(failedEdit);
    expect(isQueueComposerEditSaving(failedEdit)).toBe(false);
    expect(discardQueueComposerEditSession('sess-parked-fail', { expectedEdit: failedEdit })).toBe(true);
    expect(failedRelease).toHaveBeenCalledTimes(1);

    const completedEdit = makeEdit('sess-parked-complete', 'q-complete');
    const completedRelease = vi.fn();
    beginQueueComposerEditSession(completedEdit, vi.fn(), completedRelease);
    expect(setQueueComposerEditSaving(completedEdit, true)).toBe(true);

    setDataOwnerGeneration(null, 3);
    completeQueueComposerEditSession(completedEdit);
    setQueueComposerEditSaving(completedEdit, false);
    expect(completedRelease).not.toHaveBeenCalled();

    setDataOwnerGeneration('owner-a', 1);
    expect(getQueueComposerEdit('sess-parked-complete')).toBeNull();
    expect(completedRelease).toHaveBeenCalledTimes(1);

    const committedOwnerEdit = makeEdit('sess-parked-new-owner', 'q-new-owner');
    const committedRelease = vi.fn();
    beginQueueComposerEditSession(committedOwnerEdit, vi.fn(), committedRelease);
    expect(setQueueComposerEditSaving(committedOwnerEdit, true)).toBe(true);

    setDataOwnerGeneration(null, 4);
    completeQueueComposerEditSession(committedOwnerEdit);
    setDataOwnerGeneration('owner-b', 5);
    expect(getQueueComposerEdit('sess-parked-new-owner')).toBeNull();
    expect(committedRelease).not.toHaveBeenCalled();
  });

  it('preserves added staged and cached files when force-discarding an edit whose save is in flight', () => {
    const edit = makeEdit('sess-purge-saving', 'q-purge-saving', ['orig']);
    const release = vi.fn();
    const added = makeFile({ id: 'added-purge-saving' });
    saveDraft(edit.draftKey, {
      text: plainTextToTiptapDoc('saving while archived'),
      attachments: [makeFile({ id: 'orig' }), added],
    });
    beginQueueComposerEditSession(edit, vi.fn(), release);
    expect(setQueueComposerEditSaving(edit, true)).toBe(true);

    expect(
      discardQueueComposerEditSession('sess-purge-saving', {
        ignoreSaving: true,
        releaseLock: true,
      }),
    ).toBe(true);

    expect(getQueueComposerEdit('sess-purge-saving')).toBeNull();
    expect(release).toHaveBeenCalledTimes(1);
    expect(getDraft(edit.draftKey)).toBeUndefined();
    expect(cleanupCachedImages).not.toHaveBeenCalled();
    expect(cleanupStagedChatAttachments).not.toHaveBeenCalled();
  });

  it('retires parked edit locks and pending releases on pagehide during a temporary null owner boundary', () => {
    const parkedEdit = makeEdit('sess-parked-unload', 'q-parked-unload', ['orig']);
    const parkedRelease = vi.fn();
    const parkedAdded = makeFile({ id: 'added-parked-unload' });
    saveDraft(parkedEdit.draftKey, {
      text: plainTextToTiptapDoc('parked draft'),
      attachments: [makeFile({ id: 'orig' }), parkedAdded],
    });
    beginQueueComposerEditSession(parkedEdit, vi.fn(), parkedRelease);

    const parkedSavingEdit = makeEdit('sess-parked-saving-unload', 'q-parked-saving', ['orig']);
    const parkedSavingRelease = vi.fn();
    const parkedSavingAdded = makeFile({ id: 'added-parked-saving' });
    saveDraft(parkedSavingEdit.draftKey, {
      text: plainTextToTiptapDoc('parked saving'),
      attachments: [makeFile({ id: 'orig' }), parkedSavingAdded],
    });
    beginQueueComposerEditSession(parkedSavingEdit, vi.fn(), parkedSavingRelease);
    expect(setQueueComposerEditSaving(parkedSavingEdit, true)).toBe(true);

    const settledEdit = makeEdit('sess-parked-settled-unload', 'q-parked-settled');
    const settledRelease = vi.fn();
    beginQueueComposerEditSession(settledEdit, vi.fn(), settledRelease);
    expect(setQueueComposerEditSaving(settledEdit, true)).toBe(true);

    setDataOwnerGeneration(null, 2);
    completeQueueComposerEditSession(settledEdit);
    expect(parkedRelease).not.toHaveBeenCalled();
    expect(parkedSavingRelease).not.toHaveBeenCalled();
    expect(settledRelease).not.toHaveBeenCalled();

    window.dispatchEvent(new Event('pagehide'));

    expect(parkedRelease).toHaveBeenCalledTimes(1);
    expect(parkedSavingRelease).toHaveBeenCalledTimes(1);
    expect(settledRelease).toHaveBeenCalledTimes(1);
    expect(getDraft(parkedEdit.draftKey)).toBeUndefined();
    expect(getDraft(parkedSavingEdit.draftKey)).toBeUndefined();
    expect(cleanupCachedImages).toHaveBeenCalledWith([parkedAdded.url]);
    expect(cleanupStagedChatAttachments).toHaveBeenCalledWith([parkedAdded.path]);
    expect(cleanupCachedImages).not.toHaveBeenCalledWith(expect.arrayContaining([parkedSavingAdded.url]));
    expect(cleanupStagedChatAttachments).not.toHaveBeenCalledWith(expect.arrayContaining([parkedSavingAdded.path]));
  });
});

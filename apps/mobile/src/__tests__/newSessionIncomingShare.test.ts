import { expect, it, vi } from 'vitest';
import {
  appendNewSessionSharedText,
  isNewSessionIncomingSharePending,
  isNewSessionIncomingShareReady,
  openNewSessionPluginPalette,
  patchNewSessionDraft,
} from '@/session/newSessionForm';
import { clearNewSessionAttachmentsForDeviceChange } from '@/session/newSessionAttachmentCleanup';
import { newSessionAttachment, newSessionDraft } from './fixtures/newSession';
import type { NewSessionDraft } from '@/session/newSession';
import type { RemoteSerializedAttachment } from '@/session/types';

const discard = vi.hoisted(() => vi.fn());
vi.mock('@/session/mobileAttachmentUpload', () => ({ discardMobileUploadedAttachment: discard }));

it.each([['', false], ['new-host', false], ['old-host', true]] as const)(
  'preserves initial shares with previous host %s (discard=%s)', (previousDeviceId, shouldDiscard) => {
    discard.mockClear();
    const shared = newSessionAttachment({ id: 'shared-attachment' });
    let attachments: RemoteSerializedAttachment[] = [shared];
    const pending = new Set(['pending-share']);
    const retained = new Set([shared.id]);
    const annotations = new Set([shared.id]);
    clearNewSessionAttachmentsForDeviceChange({
      previousDeviceId, nextDeviceId: 'new-host', attachments,
      getToken: async () => 'token', discardAllPendingUploads: () => pending.clear(),
      releaseUploadedSources: ids => ids.forEach(id => retained.delete(id)),
      setAttachments: next => { attachments = next; }, setMediaAssetAttachments: () => {},
      setAttachmentPreviews: () => {}, forgetAllAnnotations: () => annotations.clear(),
      setAttachmentError: () => {},
    });
    expect(discard).toHaveBeenCalledTimes(shouldDiscard ? 1 : 0);
    expect(attachments).toEqual(shouldDiscard ? [] : [shared]);
    expect([...pending]).toEqual(shouldDiscard ? [] : ['pending-share']);
    expect([...retained]).toEqual(shouldDiscard ? [] : [shared.id]);
    expect([...annotations]).toEqual(shouldDiscard ? [] : [shared.id]);
  },
);

it('keeps shared text when opening plugins without typing first', () => {
  let draft = newSessionDraft({ firstMessage: 'Existing instruction' });
  const firstMessageRef = { current: draft.firstMessage };
  const editRecoveredDraft = vi.fn();
  const target = {
    firstMessageRef, creatingRef: { current: false }, editRecoveredDraft,
    voiceDictionaryLearningTrackerRef: { current: null },
    setDraft: (update: NewSessionDraft | ((current: NewSessionDraft) => NewSessionDraft)) => {
      draft = typeof update === 'function' ? update(draft) : update;
    },
  };
  appendNewSessionSharedText(target, 'Shared webpage instruction');
  const selection = { current: { start: 0, end: 0 } };
  openNewSessionPluginPalette({
    firstMessageRef, patchDraft: patch => patchNewSessionDraft(target, patch),
    firstMessageSelectionRef: selection, setFirstMessageSelection: () => {}, focusComposer: () => {},
  });
  expect(draft.firstMessage).toContain('Existing instruction\n\nShared webpage instruction');
  expect(firstMessageRef.current).toBe(draft.firstMessage);
  expect(selection.current).toEqual({ start: draft.firstMessage.length, end: draft.firstMessage.length });
  expect(editRecoveredDraft).toHaveBeenCalledWith({ firstMessage: draft.firstMessage });
});

it('syncs shared text through the draft persistence callback when appending changes text', () => {
  let draft = newSessionDraft({ firstMessage: 'Old draft' });
  const firstMessageRef = { current: draft.firstMessage };
  const syncFirstMessage = vi.fn();
  const target = {
    firstMessageRef,
    creatingRef: { current: false },
    editRecoveredDraft: vi.fn(),
    voiceDictionaryLearningTrackerRef: { current: null },
    syncFirstMessage,
    setDraft: (update: NewSessionDraft | ((current: NewSessionDraft) => NewSessionDraft)) => {
      draft = typeof update === 'function' ? update(draft) : update;
    },
  };

  appendNewSessionSharedText(target, '');
  expect(syncFirstMessage).not.toHaveBeenCalled();

  appendNewSessionSharedText(target, 'https://example.com');
  expect(draft.firstMessage).toBe('Old draft\n\nhttps://example.com');
  expect(syncFirstMessage).toHaveBeenCalledExactlyOnceWith('Old draft\n\nhttps://example.com');
});

it('gates new-session incoming share readiness on target device switch and draft hydration', () => {
  expect(isNewSessionIncomingShareReady({
    focused: false,
    preferencesLoaded: true,
    creating: false,
    selectedDeviceId: 'computer-a',
    targetDeviceId: 'computer-b',
    deviceSettled: true,
    draftSyncPaused: false,
    draftHydrated: true,
  })).toBe(false);

  expect(isNewSessionIncomingShareReady({
    focused: true,
    preferencesLoaded: true,
    creating: false,
    selectedDeviceId: '',
    targetDeviceId: 'computer-b',
    deviceSettled: false,
    draftSyncPaused: false,
    draftHydrated: false,
  })).toBe(true);

  expect(isNewSessionIncomingShareReady({
    focused: true,
    preferencesLoaded: true,
    creating: false,
    selectedDeviceId: 'computer-b',
    targetDeviceId: 'computer-b',
    deviceSettled: true,
    draftSyncPaused: false,
    draftHydrated: false,
  })).toBe(false);

  expect(isNewSessionIncomingShareReady({
    focused: true,
    preferencesLoaded: true,
    creating: false,
    selectedDeviceId: 'computer-b',
    targetDeviceId: 'computer-b',
    deviceSettled: true,
    draftSyncPaused: false,
    draftHydrated: true,
  })).toBe(true);

  expect(isNewSessionIncomingShareReady({
    focused: true,
    preferencesLoaded: true,
    creating: false,
    selectedDeviceId: 'computer-b',
    targetDeviceId: 'computer-b',
    deviceSettled: true,
    draftSyncPaused: true,
    draftHydrated: false,
  })).toBe(true);

  expect(isNewSessionIncomingShareReady({
    focused: true,
    preferencesLoaded: true,
    creating: false,
    selectedDeviceId: 'computer-a',
    targetDeviceId: null,
    deviceSettled: false,
    draftSyncPaused: false,
    draftHydrated: true,
  })).toBe(false);
});

it('marks incoming share pending until consumed or rejected for that batch instance', () => {
  const firstBatch = { id: 'share-1' };
  const secondBatch = { id: 'share-1' };
  expect(isNewSessionIncomingSharePending({ batch: null })).toBe(false);
  expect(isNewSessionIncomingSharePending({ batch: firstBatch })).toBe(true);
  expect(isNewSessionIncomingSharePending({ batch: firstBatch, rejectedBatch: firstBatch })).toBe(false);
  expect(isNewSessionIncomingSharePending({ batch: secondBatch, rejectedBatch: firstBatch })).toBe(true);
});

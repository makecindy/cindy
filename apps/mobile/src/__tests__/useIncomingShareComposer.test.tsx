// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { Alert } from 'react-native';
import { useIncomingShareComposer } from '@/session/useIncomingShareComposer';
import {
  __resetIncomingShareForTest,
  currentIncomingShareBatch,
  discardIncomingShareBatch,
  receiveIncomingShare,
  retargetIncomingShareDestination,
  stageIncomingShareBatch,
  selectIncomingShareDestination,
  incomingShareBatchId,
  incomingShareDestination,
} from '@/session/incomingShare';
import { setMobileAuthOwner, __testing as ownerTesting } from '@/auth/authOwnerGeneration';
import {
  loadSendOriginalImagesPreference,
  resetSendOriginalImagesPreferenceForTests,
} from '@/session/originalImagePreference';
import type { ResolvedSharePayload } from 'expo-sharing';
const h = vi.hoisted(() => ({
  focused: true,
  auth: { isAuthenticated: true, user: { id: 'a' }, getAccessToken: async () => 'token' },
  asyncStorageGetItem: vi.fn<() => Promise<string | null>>(async () => null),
}));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: () => h.asyncStorageGetItem(),
    setItem: vi.fn(async () => undefined),
  },
}));
vi.mock('expo-router', () => ({ useIsFocused: () => h.focused }));
vi.mock('react-native', () => ({ Alert: { alert: vi.fn() } }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => h.auth }));
vi.mock('react-i18next', async importOriginal => ({ ...await importOriginal<typeof import('react-i18next')>(), useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/session/pastedImageAttachment', () => ({ resolvePastedImageAsset: vi.fn() }));
vi.mock('expo-file-system/legacy', () => ({ deleteAsync: vi.fn() }));
let root: Root;
const appendText = vi.fn(), enqueueUploads = vi.fn(), onError = vi.fn();
const link: ResolvedSharePayload = { value: 'https://example.com', shareType: 'url', contentUri: 'https://example.com', contentType: 'website', contentMimeType: 'text/uri-list', originalName: 'example.com', contentSize: null };
const file: ResolvedSharePayload = { value: 'file:///share/report.pdf', shareType: 'file', contentUri: 'file:///share/report.pdf', contentType: 'file', contentMimeType: 'application/pdf', originalName: 'report.pdf', contentSize: 20 };
function Composer({ destination = 'chosen', ready = true, count = 0, attachmentsSupported, deviceSelection, canonicalRedirect }: {
  destination?: string | readonly string[]; ready?: boolean; count?: number; attachmentsSupported?: boolean;
  deviceSelection?: Parameters<typeof useIncomingShareComposer>[0]['deviceSelection'];
  canonicalRedirect?: { current: string | null };
}) {
  useIncomingShareComposer({ destination, ready, attachmentsSupported, deviceSelection, canonicalRedirect, attachmentCount: count, appendText, enqueueUploads, onError, getPendingUploadCount: () => 0 });
  return null;
}
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  ownerTesting.reset(); setMobileAuthOwner('a'); __resetIncomingShareForTest();
  resetSendOriginalImagesPreferenceForTests();
  h.asyncStorageGetItem.mockReset().mockResolvedValue(null);
  await loadSendOriginalImagesPreference();
  h.focused = true; vi.clearAllMocks(); root = createRoot(document.createElement('div'));
});
afterEach(() => { act(() => root.unmount()); __resetIncomingShareForTest(); });
function share(ack = vi.fn()) {
  const batch = stageIncomingShareBatch([link, file], ack)!;
  selectIncomingShareDestination(batch.id, 'chosen');
  return ack;
}
it('waits for the chosen focused composer to hydrate, then appends text and uploads once', () => {
  const ack = share();
  act(() => root.render(<Composer destination="other" />));
  act(() => root.render(<Composer ready={false} />));
  expect(ack).not.toHaveBeenCalled();
  act(() => root.render(<Composer />));
  expect(appendText).toHaveBeenCalledExactlyOnceWith(link.value);
  expect(enqueueUploads).toHaveBeenCalledWith([expect.objectContaining({ name: 'report.pdf', uri: file.value, incomingShareOrder: { batchId: expect.any(String), index: 0 }, cleanupLocalUris: expect.any(Function) })], expect.anything());
  act(() => root.render(<Composer />));
  expect(ack).toHaveBeenCalledOnce();
});
it('switches the reused new-task composer before consuming an explicitly targeted share', () => {
  const acknowledge = vi.fn();
  const batch = stageIncomingShareBatch([link, file], acknowledge)!;
  const destinationDevice = { deviceId: 'computer-b', name: 'Computer B' };
  selectIncomingShareDestination(batch.id, 'new', destinationDevice);
  const selectDevice = vi.fn();
  act(() => root.render(<Composer destination="new" ready={false} deviceSelection={{ selectedId: 'computer-a', select: selectDevice }} />));
  expect(selectDevice).not.toHaveBeenCalled();

  act(() => root.render(<Composer destination="new" deviceSelection={{ selectedId: 'computer-a', select: selectDevice }} />));
  expect(selectDevice).toHaveBeenCalledExactlyOnceWith(destinationDevice);
  expect(acknowledge).not.toHaveBeenCalled();
  expect(appendText).not.toHaveBeenCalled();
  expect(enqueueUploads).not.toHaveBeenCalled();

  act(() => root.render(<Composer destination="new" deviceSelection={{ selectedId: 'computer-b', select: selectDevice }} />));
  expect(selectDevice).toHaveBeenCalledOnce();
  expect(acknowledge).toHaveBeenCalledOnce();
  expect(appendText).toHaveBeenCalledExactlyOnceWith(link.value);
  expect(enqueueUploads).toHaveBeenCalledOnce();
});

it('keeps every file pending when the destination tray is full', () => {
  const ack = share();
  act(() => root.render(<Composer count={20} />));
  expect(ack).not.toHaveBeenCalled(); expect(appendText).not.toHaveBeenCalled();
  expect(onError).toHaveBeenCalledWith('composer.upload.maxAttachments');
  act(() => root.render(<Composer count={19} />));
  expect(ack).toHaveBeenCalledOnce(); expect(enqueueUploads).toHaveBeenCalledOnce();
});
it('retries a transient acknowledgement failure once automatically before reporting an error', () => {
  const ack = share(vi.fn().mockImplementationOnce(() => { throw new Error('EWOULDBLOCK'); }));
  act(() => root.render(<Composer />));
  expect(ack).toHaveBeenCalledTimes(2);
  expect(appendText).toHaveBeenCalledExactlyOnceWith(link.value);
  expect(onError).toHaveBeenCalledWith(null);
});
it('offers an explicit discard action after repeated receive failure', () => {
  const ack = vi.fn()
    .mockImplementationOnce(() => { throw new Error('disk'); })
    .mockImplementationOnce(() => { throw new Error('disk'); });
  const discardNative = vi.fn();
  const batch = stageIncomingShareBatch([link, file], ack, undefined, discardNative)!;
  selectIncomingShareDestination(batch.id, 'chosen');
  act(() => root.render(<Composer />));
  expect(appendText).not.toHaveBeenCalled();
  expect(onError).toHaveBeenCalledWith('composer.upload.shareReceiveFailed');
  const alertCall = vi.mocked(Alert.alert).mock.calls[0];
  expect(alertCall?.[0]).toBe('composer.upload.shareReceiveFailed');
  const retry = alertCall?.[2]?.[0]?.onPress;
  act(() => retry?.());
  expect(currentIncomingShareBatch()?.id).toBe(batch.id);
  const discardAction = alertCall?.[2]?.[1]?.onPress;
  expect(discardAction).toBeTypeOf('function');
  act(() => discardAction?.());
  expect(currentIncomingShareBatch()).toBeNull();
  expect(onError).toHaveBeenLastCalledWith(null);
  expect(discardNative).toHaveBeenCalledOnce();
  expect(ack).toHaveBeenCalledTimes(2);
});
it.each([
  [new Error('INCOMING_SHARE_BUSY'), 'composer.upload.shareReceiveBusy'],
  [new Error('INCOMING_SHARE_DATA_LOST'), 'composer.upload.shareReceiveDataLost'],
  [new Error('INCOMING_SHARE_SYSTEM_CANCELLED'), 'composer.upload.shareReceiveSystemCancelled'],
  [Object.assign(new Error('raw native text'), { code: 'EWOULDBLOCK' }), 'composer.upload.shareReceiveBusy'],
])('reports the identifiable receive failure reason separately and keeps discard working', (failure, expectedKey) => {
  const ack = vi.fn()
    .mockImplementationOnce(() => { throw failure; })
    .mockImplementationOnce(() => { throw failure; });
  const discardNative = vi.fn();
  const batch = stageIncomingShareBatch([link, file], ack, undefined, discardNative)!;
  selectIncomingShareDestination(batch.id, 'chosen');
  act(() => root.render(<Composer />));
  expect(appendText).not.toHaveBeenCalled();
  expect(onError).toHaveBeenCalledWith(expectedKey);
  const alertCall = vi.mocked(Alert.alert).mock.calls[0];
  expect(alertCall?.[0]).toBe(expectedKey);
  expect(alertCall?.[2]).toMatchObject([{ style: 'cancel' }, { style: 'destructive' }]);
  act(() => alertCall?.[2]?.[1]?.onPress?.());
  expect(currentIncomingShareBatch()).toBeNull();
  expect(onError).toHaveBeenLastCalledWith(null);
  expect(discardNative).toHaveBeenCalledOnce();
});
it('never hands a previous account share to the current composer', () => {
  share(); setMobileAuthOwner('b');
  act(() => root.render(<Composer />));
  expect(appendText).not.toHaveBeenCalled(); expect(enqueueUploads).not.toHaveBeenCalled();
});
it('receives a native text-only share as text instead of a fictitious file', () => {
  const ack = vi.fn();
  receiveIncomingShare({ getSharedPayloads: () => [{ shareType: 'text', value: 'A passage' }], clearSharedPayloads: ack });
  const expected: ResolvedSharePayload = { value: 'A passage', shareType: 'text', contentUri: null, contentType: 'text', contentMimeType: null, originalName: 'A passage', contentSize: null };
  expect(selectIncomingShareDestination(incomingShareBatchId([expected]), 'chosen')).toBe(true);
  act(() => root.render(<Composer />));
  expect(appendText).toHaveBeenCalledExactlyOnceWith('A passage');
  expect(enqueueUploads).not.toHaveBeenCalled(); expect(ack).toHaveBeenCalledOnce();
});

it('cancels an unclaimed share so sharing the same text again can open a fresh chooser', () => {
  const ack = vi.fn();
  stageIncomingShareBatch([link, file], ack);
  expect(discardIncomingShareBatch(incomingShareBatchId([link, file]))).toBe(true);
  act(() => root.render(<Composer />));
  expect(ack).toHaveBeenCalledOnce(); expect(appendText).not.toHaveBeenCalled();
  let nextAck!: ReturnType<typeof share>;
  act(() => { nextAck = share(); });
  act(() => root.render(<Composer />));
  expect(nextAck).toHaveBeenCalledOnce(); expect(appendText).toHaveBeenCalledOnce();
});

it('retains a companion share across a keyed remount until the replacement task is ready', () => {
  const resource = { collectionId: 'companions', kind: 'bot', id: 'alice' };
  const oldResourceDestination = incomingShareDestination('host', 'old-task', resource);
  const newResourceDestination = incomingShareDestination('host', 'new-task', resource);
  const previousRedirect = { current: null as string | null };
  const batch = stageIncomingShareBatch([link, file], vi.fn())!;
  selectIncomingShareDestination(batch.id, oldResourceDestination);
  act(() => root.render(<Composer key="old-task" destination={oldResourceDestination} ready={false} canonicalRedirect={previousRedirect} />));
  previousRedirect.current = newResourceDestination;
  act(() => root.render(<Composer key="new-task" destination={newResourceDestination} ready={false} />));
  expect(batch.acknowledge).not.toHaveBeenCalled();
  expect(appendText).not.toHaveBeenCalled();
  act(() => root.render(<Composer key="new-task" destination={newResourceDestination} />));
  expect(batch.acknowledge).toHaveBeenCalledOnce();
  expect(appendText).toHaveBeenCalledExactlyOnceWith(link.value);
  expect(enqueueUploads).toHaveBeenCalledOnce();
});

it.each([null, 'different-resource'])('still abandons an unclaimed share when the redirect is %s', (redirect) => {
  const destination = incomingShareDestination('host', 'old-task', { collectionId: 'teammates', kind: 'bot', id: 'alice' });
  const batch = stageIncomingShareBatch([link, file], vi.fn())!;
  selectIncomingShareDestination(batch.id, destination);
  act(() => root.render(<Composer destination={destination} ready={false} canonicalRedirect={{ current: redirect }} />));
  act(() => root.render(null));
  expect(currentIncomingShareBatch()).toBeNull();
  expect(batch.acknowledge).toHaveBeenCalledOnce();
  expect(enqueueUploads).not.toHaveBeenCalled();
});

it('does not let an unfocused matching composer abandon a share for the destination', () => {
  const destination = incomingShareDestination('host', 'main', { collectionId: 'teammates', kind: 'bot', id: 'alice' });
  const batch = stageIncomingShareBatch([link, file], vi.fn())!;
  selectIncomingShareDestination(batch.id, destination);
  h.focused = false;
  act(() => root.render(<Composer key="background" destination={destination} />));
  act(() => root.render(null));
  expect(batch.acknowledge).not.toHaveBeenCalled();
  h.focused = true;
  act(() => root.render(<Composer key="target" destination={destination} />));
  expect(appendText).toHaveBeenCalledExactlyOnceWith(link.value);
  expect(enqueueUploads).toHaveBeenCalledOnce();
});

it('also accepts a task-row selection when the mounted route retains companion identity', () => {
  const ack = share();
  act(() => root.render(<Composer destination={['chosen', 'resource-alias']} />));
  expect(ack).toHaveBeenCalledOnce();
  expect(appendText).toHaveBeenCalledOnce();
});

it('consumes a batch assigned to this destination even when an earlier batch is stuck on another target', () => {
  const stuckAck = vi.fn();
  const stuck = stageIncomingShareBatch([link], stuckAck, 'stuck-other')!;
  selectIncomingShareDestination(stuck.id, 'other-task');
  const freshAck = vi.fn();
  const fresh = stageIncomingShareBatch([file], freshAck, 'fresh-chosen')!;
  selectIncomingShareDestination(fresh.id, 'chosen');
  act(() => root.render(<Composer destination={['chosen', 'alias']} />));
  expect(freshAck).toHaveBeenCalledOnce();
  expect(stuckAck).not.toHaveBeenCalled();
  expect(enqueueUploads).toHaveBeenCalledOnce();
});

it('does not re-run the intake effect when re-rendered with an equivalent fresh destination array', () => {
  share();
  act(() => root.render(<Composer destination={['chosen', 'alias']} count={20} />));
  expect(onError).toHaveBeenCalledTimes(1);
  act(() => root.render(<Composer destination={['chosen', 'alias']} count={20} />));
  expect(onError).toHaveBeenCalledTimes(1);
});

it('retains file batches when a target composer does not support attachments, while still delivering text-only shares', () => {
  const fileAck = share();
  act(() => root.render(<Composer destination="chosen" attachmentsSupported={false} />));
  expect(fileAck).not.toHaveBeenCalled();
  expect(enqueueUploads).not.toHaveBeenCalled();
  expect(onError).toHaveBeenCalledWith('composer.upload.noFileRead');

  __resetIncomingShareForTest();
  vi.clearAllMocks();
  const textAck = vi.fn();
  const textBatch = stageIncomingShareBatch([link], textAck, 'text-only')!;
  selectIncomingShareDestination(textBatch.id, 'chosen');
  act(() => root.render(<Composer destination="chosen" attachmentsSupported={false} />));
  expect(textAck).toHaveBeenCalledOnce();
  expect(appendText).toHaveBeenCalledExactlyOnceWith(link.value);
});

it('keeps the native share recoverable when clearing fails and the composer becomes unready', async () => {
  const raw = [{ shareType: 'url' as const, value: link.value }];
  let slot = raw;
  let locked = true;
  const native = {
    getSharedPayloads: () => slot,
    clearSharedPayloads: () => {
      if (locked) throw new Error('EWOULDBLOCK');
      slot = [];
    },
    clearSharedPayloadsAsync: async () => { await Promise.resolve(); slot = []; },
  };
  receiveIncomingShare(native);
  selectIncomingShareDestination(currentIncomingShareBatch()!.id, 'task-a');
  act(() => root.render(<Composer destination="task-a" />));
  act(() => root.render(<Composer destination="task-a" ready={false} />));
  await act(async () => { await Promise.resolve(); });
  expect(appendText).not.toHaveBeenCalled();

  act(() => {
    __resetIncomingShareForTest();
    receiveIncomingShare(native);
  });
  expect(currentIncomingShareBatch()?.payloads[0]?.value).toBe(link.value);
  locked = false;
  act(() => selectIncomingShareDestination(currentIncomingShareBatch()!.id, 'task-a'));
  act(() => root.render(<Composer destination="task-a" />));
  expect(appendText).toHaveBeenCalledExactlyOnceWith(link.value);
  expect(slot).toEqual([]);
});

it('retains the same pending destination when another route alias is added or removed', () => {
  const ack = share();
  act(() => root.render(<Composer ready={false} />));
  act(() => root.render(<Composer destination={['chosen', 'alias']} ready={false} />));
  act(() => root.render(<Composer ready={false} />));
  expect(ack).not.toHaveBeenCalled();
  act(() => root.render(<Composer />));
  expect(ack).toHaveBeenCalledOnce();
  expect(enqueueUploads).toHaveBeenCalledOnce();
});

it('abandons an unclaimed share when switching tasks in place or unmounting', () => {
  const discardSecond = vi.fn();
  const second = stageIncomingShareBatch([link], vi.fn(() => { throw new Error('EWOULDBLOCK'); }), 'locked-switch', {
    discard: discardSecond, hasNativeId: true,
  })!;
  selectIncomingShareDestination(second.id, 'task-a');
  act(() => root.render(<Composer destination="task-a" />));
  act(() => root.render(<Composer destination="task-b" />));
  expect(discardSecond).toHaveBeenCalledOnce();
  expect(appendText).not.toHaveBeenCalled();

  const discardThird = vi.fn();
  act(() => {
    const third = stageIncomingShareBatch([link], vi.fn(), 'unmount-abandon', { discard: discardThird, hasNativeId: true })!;
    selectIncomingShareDestination(third.id, 'task-c');
  });
  act(() => root.render(<Composer destination="task-c" ready={false} />));
  act(() => root.unmount());
  expect(discardThird).toHaveBeenCalledOnce();
  root = createRoot(document.createElement('div'));
});

it('waits for original-image preference hydration before consuming a cold-start image share', async () => {
  resetSendOriginalImagesPreferenceForTests();
  let resolvePref!: (value: string | null) => void;
  h.asyncStorageGetItem.mockReturnValueOnce(new Promise((resolve) => { resolvePref = resolve; }));
  const photo: ResolvedSharePayload = {
    value: 'file:///share/shot.png',
    shareType: 'image',
    contentUri: 'file:///share/shot.png',
    contentType: 'image',
    contentMimeType: 'image/png',
    originalName: 'shot.png',
    contentSize: 2_000_000,
  };
  const ack = vi.fn();
  const batch = stageIncomingShareBatch([photo], ack, 'cold-image')!;
  selectIncomingShareDestination(batch.id, 'chosen');

  act(() => root.render(<Composer />));
  expect(ack).not.toHaveBeenCalled();
  expect(enqueueUploads).not.toHaveBeenCalled();

  await act(async () => {
    resolvePref('1');
    await Promise.resolve();
  });
  expect(ack).toHaveBeenCalledOnce();
  expect(enqueueUploads).toHaveBeenCalledWith(
    [expect.objectContaining({ name: 'shot.png', skipPreprocess: true })],
    expect.anything(),
  );
});

it('still consumes an image share with default compression when original-image storage read fails', async () => {
  resetSendOriginalImagesPreferenceForTests();
  let rejectPref!: (err: Error) => void;
  h.asyncStorageGetItem.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectPref = reject; }));
  const photo: ResolvedSharePayload = {
    value: 'file:///share/shot.png',
    shareType: 'image',
    contentUri: 'file:///share/shot.png',
    contentType: 'image',
    contentMimeType: 'image/png',
    originalName: 'shot.png',
    contentSize: 2_000_000,
  };
  const ack = vi.fn();
  const batch = stageIncomingShareBatch([photo], ack, 'cold-image-err')!;
  selectIncomingShareDestination(batch.id, 'chosen');

  act(() => root.render(<Composer />));
  expect(ack).not.toHaveBeenCalled();

  await act(async () => {
    rejectPref(new Error('storage offline'));
    await Promise.resolve();
  });
  expect(ack).toHaveBeenCalledOnce();
  expect(enqueueUploads).toHaveBeenCalledWith(
    [expect.not.objectContaining({ skipPreprocess: true })],
    expect.anything(),
  );
});

it('preserves a pending share retargeted to a migrated companion home across keyed remount', () => {
  const resource = { collectionId: 'teammates', kind: 'bot', id: 'alice' };
  const oldDest = incomingShareDestination('old-mac', 'old-main', resource);
  const newDest = incomingShareDestination('new-mini', 'new-main', resource);
  const ack = vi.fn();
  const batch = stageIncomingShareBatch([link, file], ack, 'retargeted-home')!;
  selectIncomingShareDestination(batch.id, oldDest);
  act(() => root.render(<Composer key="old-mac:old-main" destination={oldDest} ready={false} />));
  act(() => {
    expect(retargetIncomingShareDestination([oldDest], newDest)).toBe(true);
    root.render(<Composer key="new-mini:new-main" destination={newDest} ready={false} />);
  });
  expect(ack).not.toHaveBeenCalled();
  expect(currentIncomingShareBatch()?.destination).toBe(newDest);
  act(() => root.render(<Composer key="new-mini:new-main" destination={newDest} />));
  expect(ack).toHaveBeenCalledOnce();
  expect(appendText).toHaveBeenCalledExactlyOnceWith(link.value);
  expect(enqueueUploads).toHaveBeenCalledOnce();
});

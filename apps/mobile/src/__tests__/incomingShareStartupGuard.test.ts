import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __testing as authOwnerTesting,
  getMobileAuthOwner,
  invalidateMobileAuthOwnerForSwitch,
  setMobileAuthOwner,
} from '@/auth/authOwnerGeneration';
import {
  __resetIncomingShareForTest,
  currentIncomingShareBatch,
  receiveIncomingShare,
  watchIncomingShareAccount,
} from '@/session/incomingShare';

const native = vi.hoisted(() => ({
  readSnapshot: vi.fn<() => string | null>(),
  clearSnapshot: vi.fn<(expected: string) => boolean>(),
  clearSnapshotAsync: vi.fn<(expected: string) => Promise<boolean>>(),
  discardSnapshot: vi.fn<(expected: string) => boolean>(),
  completeDiscardSnapshotAsync: vi.fn<(expected: string) => Promise<boolean>>(),
  rejectUnreadableSnapshot: vi.fn<() => void>(),
  cancelPendingImports: vi.fn<() => void>(),
}));
const deletedUris = vi.hoisted(() => [] as string[]);

vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: (name: string) => (name === 'CindyIncomingShare' ? native : null),
}));
vi.mock('expo-file-system/legacy', () => ({
  deleteAsync: async (uri: string) => { deletedUris.push(uri); },
}));

import { createIncomingShareStartupAccountGuard } from '@/session/incomingShareStartupGuard';

describe('incomingShareStartupGuard', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    deletedUris.length = 0;
    authOwnerTesting.reset();
    __resetIncomingShareForTest();
    native.readSnapshot.mockReturnValue(null);
    native.discardSnapshot.mockReturnValue(true);
    native.clearSnapshot.mockReturnValue(true);
  });

  afterEach(() => {
    __resetIncomingShareForTest();
    authOwnerTesting.reset();
  });

  it('cancels pending imports and discards snapshot when cached startup session is terminated before bridge mount', async () => {
    const fileDir = 'file:///group/cindy-share-11111111-2222-3333-4444-555555555555';
    const fileUri = `${fileDir}/secret.pdf`;
    const snapshot = JSON.stringify({
      version: 1,
      id: 'startup-share',
      createdAt: Date.now(),
      payloads: [{ type: 'file', value: fileUri, mimeType: 'application/pdf' }],
    });
    const order: string[] = [];
    native.cancelPendingImports.mockImplementation(() => { order.push('cancel'); });
    native.readSnapshot.mockImplementation(() => {
      order.push('read');
      return snapshot;
    });
    native.discardSnapshot.mockImplementation(() => {
      order.push('discard');
      return true;
    });

    const stop = createIncomingShareStartupAccountGuard();
    try {
      setMobileAuthOwner('account-a', 'cn');
      expect(native.cancelPendingImports).not.toHaveBeenCalled();
      expect(native.discardSnapshot).not.toHaveBeenCalled();

      setMobileAuthOwner(null);
      expect(order).toEqual(['cancel', 'read', 'discard']);
      expect(native.discardSnapshot).toHaveBeenCalledExactlyOnceWith(snapshot);
      await vi.waitFor(() => expect(deletedUris).toEqual([fileDir]));
    } finally {
      stop();
    }
  });

  it('preserves genuinely anonymous cold-start first login without cancelling imports', () => {
    const stop = createIncomingShareStartupAccountGuard();
    try {
      invalidateMobileAuthOwnerForSwitch();
      setMobileAuthOwner('account-a', 'cn');
      expect(native.cancelPendingImports).not.toHaveBeenCalled();
      expect(native.readSnapshot).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it('preserves JS rejection across bridge mount when startup readSnapshot fails without native rejectUnreadableSnapshot', async () => {
    const savedReject = native.rejectUnreadableSnapshot;
    (native as { rejectUnreadableSnapshot?: () => void }).rejectUnreadableSnapshot = undefined;
    native.readSnapshot.mockImplementation(() => { throw new Error('EWOULDBLOCK'); });
    const fileDir = 'file:///group/cindy-share-22222222-2222-3333-4444-555555555555';
    const fileUri = `${fileDir}/old-account.pdf`;
    let slotPayloads = [{ value: fileUri, shareType: 'file' as const, mimeType: 'application/pdf' }];
    const clearSharedPayloads = vi.fn(() => { slotPayloads = []; });

    const stop = createIncomingShareStartupAccountGuard();
    try {
      setMobileAuthOwner('account-a', 'cn');
      setMobileAuthOwner(null);
      expect(native.cancelPendingImports).toHaveBeenCalledOnce();

      invalidateMobileAuthOwnerForSwitch();
      setMobileAuthOwner('account-b', 'cn');
      receiveIncomingShare({
        getSharedPayloads: () => slotPayloads,
        getSharedPayloadId: () => 'old-account-share',
        clearSharedPayloads,
      });
      expect(currentIncomingShareBatch()).toBeNull();
      expect(clearSharedPayloads).toHaveBeenCalledOnce();
      expect(slotPayloads).toEqual([]);
      await vi.waitFor(() => expect(deletedUris).toEqual([fileDir]));
    } finally {
      stop();
      native.rejectUnreadableSnapshot = savedReject;
    }
  });

  it('preserves JS rejection when legacy clearSnapshot fails and deletes files after async retry succeeds', async () => {
    const savedDiscard = native.discardSnapshot;
    (native as { discardSnapshot?: (expected: string) => boolean }).discardSnapshot = undefined;
    const fileDir = 'file:///group/cindy-share-33333333-2222-3333-4444-555555555555';
    const fileUri = `${fileDir}/legacy.pdf`;
    const snapshot = JSON.stringify([{ type: 'file', value: fileUri, mimeType: 'application/pdf' }]);
    native.readSnapshot.mockReturnValue(snapshot);
    native.clearSnapshot.mockImplementation(() => { throw new Error('EWOULDBLOCK'); });
    let resolveAsyncClear!: (cleared: boolean) => void;
    native.clearSnapshotAsync.mockImplementation(() => new Promise<boolean>((resolve) => { resolveAsyncClear = resolve; }));

    const stop = createIncomingShareStartupAccountGuard();
    try {
      setMobileAuthOwner('account-a', 'cn');
      setMobileAuthOwner(null);

      let slotPayloads = [{ value: fileUri, shareType: 'file' as const, mimeType: 'application/pdf' }];
      const failingBridgeClear = vi.fn(() => { throw new Error('still locked'); });
      invalidateMobileAuthOwnerForSwitch();
      setMobileAuthOwner('account-b', 'cn');
      receiveIncomingShare({
        getSharedPayloads: () => slotPayloads,
        clearSharedPayloads: failingBridgeClear,
      });
      expect(currentIncomingShareBatch()).toBeNull();
      expect(failingBridgeClear).toHaveBeenCalledOnce();

      resolveAsyncClear(true);
      await vi.waitFor(() => expect(deletedUris).toEqual([fileDir]));

      slotPayloads = [{ value: 'file:///group/cindy-share-44444444-2222-3333-4444-555555555555/new.pdf', shareType: 'file' as const, mimeType: 'application/pdf' }];
      receiveIncomingShare({
        getSharedPayloads: () => slotPayloads,
        clearSharedPayloads: vi.fn(),
      });
      expect(currentIncomingShareBatch()?.payloads[0]?.value).toContain('new.pdf');
    } finally {
      stop();
      native.discardSnapshot = savedDiscard;
    }
  });

  it('deletes copied files when completeDiscardSnapshotAsync clears a lock-contended startup snapshot', async () => {
    const fileDir = 'file:///group/cindy-share-55555555-2222-3333-4444-555555555555';
    const fileUri = `${fileDir}/contended.pdf`;
    const snapshot = JSON.stringify({
      version: 1,
      id: 'contended-share',
      createdAt: Date.now(),
      payloads: [{ type: 'file', value: fileUri, mimeType: 'application/pdf' }],
    });
    native.readSnapshot.mockReturnValue(snapshot);
    native.discardSnapshot.mockImplementation(() => { throw new Error('EWOULDBLOCK'); });
    native.completeDiscardSnapshotAsync.mockResolvedValue(true);

    const stop = createIncomingShareStartupAccountGuard();
    try {
      setMobileAuthOwner('account-a', 'cn');
      setMobileAuthOwner(null);
      await vi.waitFor(() => expect(deletedUris).toEqual([fileDir]));
    } finally {
      stop();
    }
  });

  it('does not replay account cancellation when bridge finishes mounting after startup guard already handled logout and subsequent login', () => {
    const stopGuard = createIncomingShareStartupAccountGuard();
    setMobileAuthOwner('account-a', 'cn');
    const capturedBeforeAsyncImport = getMobileAuthOwner();

    setMobileAuthOwner(null);
    expect(native.cancelPendingImports).toHaveBeenCalledTimes(1);

    invalidateMobileAuthOwnerForSwitch();
    setMobileAuthOwner('account-b', 'cn');
    expect(native.cancelPendingImports).toHaveBeenCalledTimes(1);

    const bridgeCancel = vi.fn();
    const bridgeClear = vi.fn();
    const stopBridge = watchIncomingShareAccount({
      cancelPendingSharedPayloads: bridgeCancel,
      getSharedPayloads: () => [],
      clearSharedPayloads: bridgeClear,
    }, capturedBeforeAsyncImport);
    try {
      expect(bridgeCancel).not.toHaveBeenCalled();
      expect(bridgeClear).not.toHaveBeenCalled();

      setMobileAuthOwner('account-c', 'cn');
      expect(bridgeCancel).toHaveBeenCalledTimes(1);
      expect(bridgeClear).toHaveBeenCalledTimes(1);
      expect(native.cancelPendingImports).toHaveBeenCalledTimes(1);
    } finally {
      stopBridge();
      stopGuard();
    }
  });

  it('fences legacy startup snapshot with a missing file using unfiltered payloads on older builds', () => {
    const savedDiscard = native.discardSnapshot;
    (native as { discardSnapshot?: (expected: string) => boolean }).discardSnapshot = undefined;
    const missingUri = 'file:///group/cindy-share-66666666-2222-3333-4444-555555555555/missing.pdf';
    const rawSnapshot = JSON.stringify([
      { type: 'text', value: 'account-a secret note' },
      { type: 'file', value: missingUri, mimeType: 'application/pdf' },
    ]);
    native.readSnapshot.mockReturnValue(rawSnapshot);
    native.clearSnapshot.mockImplementation(() => { throw new Error('EWOULDBLOCK'); });

    const stop = createIncomingShareStartupAccountGuard();
    try {
      setMobileAuthOwner('account-a', 'cn');
      setMobileAuthOwner(null);

      invalidateMobileAuthOwnerForSwitch();
      setMobileAuthOwner('account-b', 'cn');
      const filteredPayloads = [{ value: 'account-a secret note', shareType: 'text' as const }];
      const unfilteredPayloads = [
        { value: 'account-a secret note', shareType: 'text' as const },
        { value: missingUri, shareType: 'file' as const, mimeType: 'application/pdf' },
      ];
      const clearSharedPayloads = vi.fn();
      receiveIncomingShare({
        getSharedPayloads: () => filteredPayloads,
        getUnfilteredLegacyPayloads: () => unfilteredPayloads,
        clearSharedPayloads,
      });
      expect(currentIncomingShareBatch()).toBeNull();
      expect(clearSharedPayloads).toHaveBeenCalledExactlyOnceWith(filteredPayloads);
    } finally {
      stop();
      native.discardSnapshot = savedDiscard;
    }
  });

  it('degrades gracefully when older native build lacks cancelPendingImports', () => {
    const saved = native.cancelPendingImports;
    (native as { cancelPendingImports?: () => void }).cancelPendingImports = undefined;
    const stop = createIncomingShareStartupAccountGuard();
    try {
      setMobileAuthOwner('account-a', 'cn');
      expect(() => setMobileAuthOwner(null)).not.toThrow();
      expect(native.readSnapshot).toHaveBeenCalledOnce();
    } finally {
      stop();
      native.cancelPendingImports = saved;
    }
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import type { Session } from '@/lib/ccAgent.types';

const h = vi.hoisted(() => ({
  patchMeta: vi.fn(),
  getStickySessionDeviceId: vi.fn(),
  ownerGeneration: 1,
}));

vi.mock('@/lib/sessionService', () => ({
  patchMeta: h.patchMeta,
}));

vi.mock('@/features/device-link/stickySessionOrigin', () => ({
  getStickySessionDeviceId: h.getStickySessionDeviceId,
}));

vi.mock('@/contexts/dataOwnerGeneration', () => ({
  getDataOwnerGeneration: () => ({ dataOwnerId: 'owner-1', generation: h.ownerGeneration }),
  isDataOwnerGenerationCurrent: (captured: { dataOwnerId: string; generation: number }) =>
    captured.dataOwnerId === 'owner-1' && captured.generation === h.ownerGeneration,
}));

import { toggleSessionPin } from '../toggleSessionPin';

const pinAt = '2026-12-08T08:00:00.000Z';
const pinParams = {
  sessionId: 'raced',
  deviceLinkDeviceId: 'win-host',
  currentlyPinned: false,
  oldPinnedAt: null,
  oldSummary: null,
  onError: vi.fn(),
};

describe('toggleSessionPin', () => {
  beforeEach(() => {
    h.patchMeta.mockReset();
    vi.spyOn(remoteProjectsStore, 'pinSessionOrigin');
    vi.spyOn(remoteProjectsStore, 'applyPatch');
    h.getStickySessionDeviceId.mockReset();
    h.ownerGeneration = 1;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    remoteProjectsStore.__resetPinnedOriginsForTest();
  });

  it('reconciles remoteProjectsStore from the patchMeta result even when the remote skips broadcast', async () => {
    h.patchMeta.mockResolvedValueOnce({
      id: 'remote-1',
      status: 'archived',
      pinnedAt: null,
      summary: null,
    });
    const patchLocal = vi.fn();
    const onError = vi.fn();

    const ok = await toggleSessionPin({
      sessionId: 'remote-1',
      currentlyPinned: true,
      oldPinnedAt: '2026-12-08T09:42:18.799Z',
      oldSummary: 'Pinned card',
      deviceLinkDeviceId: 'win-host',
      patchLocal,
      onError,
    });

    expect(ok).toBe(true);
    expect(remoteProjectsStore.pinSessionOrigin).toHaveBeenCalledWith('win-host', 'remote-1');
    expect(h.patchMeta).toHaveBeenCalledWith('remote-1', { pinnedAt: null });
    expect(remoteProjectsStore.applyPatch).toHaveBeenCalledWith('win-host', 'remote-1', {
      pinnedAt: null,
      summary: null,
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it('adopts the authoritative remote pinnedAt timestamp when pinning via sticky origin', async () => {
    h.getStickySessionDeviceId.mockReturnValue('win-host');
    h.patchMeta.mockResolvedValueOnce({
      id: 'remote-2',
      pinnedAt: '2026-12-08T08:00:00.000Z',
      summary: 'Existing summary',
    });
    const onPinStarted = vi.fn();
    const onError = vi.fn();

    const ok = await toggleSessionPin({
      sessionId: 'remote-2',
      currentlyPinned: false,
      oldPinnedAt: null,
      oldSummary: null,
      onPinStarted,
      onError,
    });

    expect(ok).toBe(true);
    expect(onPinStarted).toHaveBeenCalledOnce();
    expect(remoteProjectsStore.applyPatch).toHaveBeenCalledWith('win-host', 'remote-2', {
      pinnedAt: '2026-12-08T08:00:00.000Z',
      summary: 'Existing summary',
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it('drops remote store reconciliation if data owner changed while patchMeta was in flight', async () => {
    h.patchMeta.mockImplementationOnce(async () => {
      h.ownerGeneration = 2;
      return { id: 'remote-3', pinnedAt: null, summary: null };
    });

    const ok = await toggleSessionPin({
      sessionId: 'remote-3',
      currentlyPinned: true,
      oldPinnedAt: '2026-12-08T09:42:18.799Z',
      oldSummary: 'Card',
      deviceLinkDeviceId: 'win-host',
      onError: vi.fn(),
    });

    expect(ok).toBe(true);
    expect(remoteProjectsStore.applyPatch).not.toHaveBeenCalled();
  });

  it.each<Partial<Session>>([
    { status: 'archived' },
    { status: 'deleted' },
    { pinnedAt: null },
    { summary: 'New summary' },
  ])('does not publish an old receipt after a newer pin-related patch (%o)', async patch => {
    const receipt = Promise.withResolvers<Partial<Session>>();
    h.patchMeta.mockReturnValueOnce(receipt.promise);
    const pending = toggleSessionPin(pinParams);
    remoteProjectsStore.applyPatch('win-host', 'raced', patch);
    receipt.resolve({ pinnedAt: pinAt, summary: 'Old summary' });

    expect(await pending).toBe(true);
    expect(remoteProjectsStore.applyPatch).toHaveBeenCalledExactlyOnceWith('win-host', 'raced', patch);
  });

  it('does not roll back optimistic pin state after a newer archive', async () => {
    const receipt = Promise.withResolvers<Partial<Session>>();
    const patchLocal = vi.fn();
    h.patchMeta.mockReturnValueOnce(receipt.promise);
    const pending = toggleSessionPin({ ...pinParams, patchLocal });
    remoteProjectsStore.applyPatch('win-host', 'raced', { status: 'archived' });
    receipt.reject(new Error('connection closed'));

    expect(await pending).toBe(false);
    expect(patchLocal).toHaveBeenCalledOnce();
  });

  it('allows the newer operation to reconcile when the older receipt arrives first', async () => {
    const older = Promise.withResolvers<Partial<Session>>();
    const newer = Promise.withResolvers<Partial<Session>>();
    h.patchMeta.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    const first = toggleSessionPin(pinParams);
    const second = toggleSessionPin({ ...pinParams, currentlyPinned: true });
    older.resolve({ pinnedAt: pinAt, summary: 'Old summary' });
    expect(await first).toBe(true);
    expect(remoteProjectsStore.applyPatch).not.toHaveBeenCalled();
    newer.resolve({ pinnedAt: null, summary: null });

    expect(await second).toBe(true);
    expect(remoteProjectsStore.applyPatch).toHaveBeenCalledExactlyOnceWith('win-host', 'raced', {
      pinnedAt: null, summary: null,
    });
  });

  it('still reconciles after unrelated updates and patches for other devices or sessions', async () => {
    const receipt = Promise.withResolvers<Partial<Session>>();
    h.patchMeta.mockReturnValueOnce(receipt.promise);
    const pending = toggleSessionPin(pinParams);
    remoteProjectsStore.applyPatch('win-host', 'raced', { title: 'Renamed' });
    remoteProjectsStore.applyPatch('other-host', 'raced', { pinnedAt: null });
    remoteProjectsStore.applyPatch('win-host', 'other', { status: 'archived' });
    receipt.resolve({ pinnedAt: pinAt, summary: 'Confirmed summary' });

    expect(await pending).toBe(true);
    expect(remoteProjectsStore.applyPatch).toHaveBeenLastCalledWith('win-host', 'raced', {
      pinnedAt: pinAt, summary: 'Confirmed summary',
    });
  });

  it('rolls back local optimistic state and leaves remote store untouched on error', async () => {
    const boom = new Error('network failed');
    h.patchMeta.mockRejectedValueOnce(boom);
    const patchLocal = vi.fn();
    const onError = vi.fn();

    const ok = await toggleSessionPin({
      sessionId: 'local-1',
      currentlyPinned: true,
      oldPinnedAt: '2026-12-08T09:42:18.799Z',
      oldSummary: 'Local card',
      patchLocal,
      onError,
    });

    expect(ok).toBe(false);
    expect(onError).toHaveBeenCalledWith(boom);
    expect(patchLocal).toHaveBeenNthCalledWith(1, 'local-1', { pinnedAt: null, summary: null });
    expect(patchLocal).toHaveBeenNthCalledWith(2, 'local-1', {
      pinnedAt: '2026-12-08T09:42:18.799Z',
      summary: 'Local card',
    });
    expect(remoteProjectsStore.applyPatch).not.toHaveBeenCalled();
  });
});

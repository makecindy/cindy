import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  patchMeta: vi.fn(),
  pinSessionOrigin: vi.fn(),
  applyPatch: vi.fn(),
  getStickySessionDeviceId: vi.fn(),
  ownerGeneration: 1,
}));

vi.mock('@/lib/sessionService', () => ({
  patchMeta: h.patchMeta,
}));

vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  remoteProjectsStore: {
    pinSessionOrigin: h.pinSessionOrigin,
    applyPatch: h.applyPatch,
  },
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

describe('toggleSessionPin', () => {
  beforeEach(() => {
    h.patchMeta.mockReset();
    h.pinSessionOrigin.mockReset();
    h.applyPatch.mockReset();
    h.getStickySessionDeviceId.mockReset();
    h.ownerGeneration = 1;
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
    expect(h.pinSessionOrigin).toHaveBeenCalledWith('win-host', 'remote-1');
    expect(h.patchMeta).toHaveBeenCalledWith('remote-1', { pinnedAt: null });
    expect(h.applyPatch).toHaveBeenCalledWith('win-host', 'remote-1', {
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
    expect(h.applyPatch).toHaveBeenCalledWith('win-host', 'remote-2', {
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
    expect(h.applyPatch).not.toHaveBeenCalled();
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
    expect(h.applyPatch).not.toHaveBeenCalled();
  });
});

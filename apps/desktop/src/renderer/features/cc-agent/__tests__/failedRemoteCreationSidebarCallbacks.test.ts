import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { __resetStickySessionOriginForTest } from '@/features/device-link/stickySessionOrigin';
import { loadSidebarCallback } from './loadSidebarCallback';

const deviceId = 'fixture-device';
const preview = {
  id: 'failed-preview',
  title: 'Unsent',
  status: 'active',
  deviceLinkDeviceId: deviceId,
} as Session;

beforeEach(() => {
  remoteProjectsStore.clear();
  remoteProjectsStore.setDeviceSessions(deviceId, 'Fixture', []);
  remoteProjectsStore.setCreationPreview({
    row: preview,
    message: { clientId: 'first-message' } as never,
  });
});

afterEach(() => {
  remoteProjectsStore.clear();
  remoteProjectsStore.__resetPinnedOriginsForTest();
  __resetStickySessionOriginForTest();
});

it('rejects sidebar rename, pin, and archive writes for an unlanded creation preview', async () => {
  const toast = { warning: vi.fn(), error: vi.fn() };
  const bindings = {
    toast,
    t: (key: string) => key,
    sessionsByIdRef: { current: new Map([[preview.id, preview]]) },
    patchLocal: vi.fn(),
  };
  const rename = loadSidebarCallback('handleRename', bindings);
  const pin = loadSidebarCallback('handleTogglePin', bindings);
  const action = loadSidebarCallback('handleActionClick', bindings);
  expect(await rename(preview.id, 'Renamed')).toBe(false);
  expect(await pin(preview.id, false)).toBe(false);
  for (const kind of ['archive', 'archive-now', 'unarchive', 'complete'] as const) {
    await action(preview.id, kind, undefined, preview);
  }
  expect(toast.warning).toHaveBeenCalledTimes(6);
  expect(bindings.patchLocal).not.toHaveBeenCalled();
});

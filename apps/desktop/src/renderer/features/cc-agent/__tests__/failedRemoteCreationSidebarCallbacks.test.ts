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

it.each(['connected', 'disconnected'] as const)('blocks bulk archive before queueing or writing for an unlanded creation preview (%s)', async (connectionStatus) => {
  const toast = { warning: vi.fn(), error: vi.fn() };
  const runBulkSessionArchive = vi.fn(async () => {});
  const archive = loadSidebarCallback('handleBulkArchiveClick', {
    selectedSessions: [{ ...preview, deviceLinkConnectionStatus: connectionStatus }],
    handleBulkArchive: runBulkSessionArchive,
    toast,
    t: (key: string) => key,
  });
  await archive();
  expect(runBulkSessionArchive).not.toHaveBeenCalled();
  expect(toast.warning).toHaveBeenCalledWith('ccAgent.remoteSession.actionsUnavailable');
});

it('runs bulk archive for a real remote session selection', async () => {
  const toast = { warning: vi.fn(), error: vi.fn() };
  const runBulkSessionArchive = vi.fn(async () => {});
  const archive = loadSidebarCallback('handleBulkArchiveClick', {
    selectedSessions: [{ ...preview, id: 'real-remote' }],
    handleBulkArchive: runBulkSessionArchive,
    toast,
    t: (key: string) => key,
  });
  await archive();
  expect(runBulkSessionArchive).toHaveBeenCalledTimes(1);
  expect(toast.warning).not.toHaveBeenCalled();
});

it('blocks middle-click new window for an unlanded creation preview', async () => {
  const toast = { warning: vi.fn(), error: vi.fn() };
  const openTargetInNewWindow = vi.fn();
  const open = loadSidebarCallback('openSessionInNewWindowFromSidebar', {
    isRemoteSessionWriteBlocked: () => false,
    openTargetInNewWindow,
    toast,
    t: (key: string) => key,
  });
  open(preview.id, preview);
  expect(openTargetInNewWindow).not.toHaveBeenCalled();
  expect(toast.warning).toHaveBeenCalledWith('ccAgent.remoteSession.actionsUnavailable');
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

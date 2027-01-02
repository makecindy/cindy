// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FolderPickerOption } from '@/components/new-chat/FolderPickerPopover';
import { useDraftProjectDisplayName } from '../useProjectPickerOptions';

const service = vi.hoisted(() => ({
  rows: [] as Array<{ projectKey: string; alias: string; updatedAt: string }>,
  list: vi.fn(),
}));
vi.mock('@/hooks/useRecentWorkdirs', () => ({ useRecentWorkdirs: () => ({ entries: [] }) }));
vi.mock('@/lib/projectAliasService', () => ({
  listProjectAliases: service.list,
  setProjectAlias: async () => null,
  onProjectAliasesChanged: () => () => {},
}));

const row = (projectKey: string, alias: string) => ({ projectKey, alias, updatedAt: '2026-01-01T00:00:00.000Z' });
const LOCAL: FolderPickerOption[] = [{ path: '/work/app', name: 'Local alias' }];

beforeEach(() => {
  service.rows = [
    row('local:/work/app', 'Local alias'),
    row('remote:host%20a:/work/app', 'Alpha alias'),
    row('remote:host-b:/work/app', 'Beta alias'),
  ];
  service.list.mockReset().mockImplementation(async () => service.rows);
  (window as unknown as { electronAPI: unknown }).electronAPI = { platform: 'darwin' };
});
afterEach(cleanup);

async function render(
  cwd: string | null,
  options: FolderPickerOption[],
  deviceId: string | null,
  hostId: string | null,
) {
  const view = renderHook(() => useDraftProjectDisplayName(cwd, options, deviceId, hostId));
  await act(async () => {});
  return view;
}

describe('useDraftProjectDisplayName', () => {
  it.each([
    ['host a', 'Alpha alias'],
    ['host-b', 'Beta alias'],
  ])('uses the alias of SSH host %s for a path that also exists locally', async (hostId, expected) => {
    const view = await render('/work/app', LOCAL, null, hostId);
    await waitFor(() => expect(view.result.current).toBe(expected));
  });

  it('falls back to the folder name when the SSH project has no alias', async () => {
    const view = await render('/work/app', LOCAL, null, 'host-c');
    await waitFor(() => expect(view.result.current).toBe('app'));
  });

  it('falls back to the folder name while aliases are unavailable', async () => {
    service.list.mockImplementation(async () => []);
    const view = await render('/work/app', LOCAL, null, 'host a');
    expect(view.result.current).toBe('app');
  });

  it('keeps local, device and empty selections unchanged', async () => {
    expect((await render('/work/app', LOCAL, null, null)).result.current).toBe('Local alias');
    const device = [{ path: '/work/app', name: 'Device name', remoteDevice: { deviceId: 'dev-a', deviceName: 'A' } }];
    expect((await render('/work/app', device, 'dev-a', null)).result.current).toBe('Device name');
    expect((await render(null, LOCAL, null, 'host a')).result.current).toBeNull();
  });
});

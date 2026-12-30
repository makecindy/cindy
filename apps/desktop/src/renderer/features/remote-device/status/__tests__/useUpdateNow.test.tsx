// @vitest-environment jsdom

import { act, render, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const stubs = vi.hoisted(() => ({
  confirm: vi.fn<(options: ConfirmOptions, signal?: AbortSignal) => Promise<boolean>>(),
  invoke: vi.fn(),
  readPeer: vi.fn(),
  readCloud: vi.fn(),
  toast: { error: vi.fn(), info: vi.fn() },
}));

vi.mock('react-i18next', () => {
  const t = (key: string, values?: Record<string, unknown>) =>
    values ? `${key}(${Object.values(values).join(',')})` : key;
  return { useTranslation: () => ({ t }) };
});
vi.mock('@/lib/toast', () => ({ toast: stubs.toast }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: stubs.confirm }) }));
vi.mock('@/features/remote-connection-v2/peerAppUpdate', async (original) => ({
  ...(await original<typeof import('@/features/remote-connection-v2/peerAppUpdate')>()),
  probePeerUpdate: stubs.readPeer,
}));
vi.mock('@/features/remote-connection-v2/updateAll/cloudHostUpdates', async (original) => ({
  ...(await original<typeof import('@/features/remote-connection-v2/updateAll/cloudHostUpdates')>()),
  readCloudHostUpdate: stubs.readCloud,
}));

import type { ConfirmOptions } from '@/components/ui/confirm-dialog-provider';
import type { PeerUpdateEntry } from '@/features/remote-connection-v2/peerAppUpdate';
import type { UpdateAll } from '@/features/remote-connection-v2/updateAll/useUpdateAll';
import { statusDevice } from './statusFixtures';
import { useUpdateNow } from '../useUpdateNow';

const FAILED = 'settings.remoteControl.v2.peerUpdate.toast.failed(Mac mini)';
const mini = statusDevice({ id: 'mini', actionName: 'Mac mini' });
const peer = { id: 'mini', from: '0.1.186', to: '0.1.193' };
const TASKS = 'settings.devices.updateDialog.activityTasksOnly(3)';
const RECENT = 'statusDevices.update.confirm.recent';
const available = {
  kind: 'available', currentVersion: peer.from, targetVersion: peer.to, busy: true, ready: true, activeTaskCount: 3,
} satisfies PeerUpdateEntry;
const machineStatus = {
  capturedAt: '2026-12-25T08:00:00Z', cpu: { logicalCores: 8 }, memory: { totalBytes: 16 * 1024 ** 3 },
};
const update = {
  plan: { self: { tasks: 0, hasBackgroundWork: false } }, updateNow: vi.fn(), retry: vi.fn(), installSelf: vi.fn(),
} as unknown as UpdateAll;

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

describe('updating one computer now', () => {
  it('warns about both running tasks and recent local use', async () => {
    stubs.readPeer.mockResolvedValue({ ...available, idleBlockedBy: 'tasks' });
    stubs.invoke.mockResolvedValue({ ...machineStatus, idleSeconds: 24 });
    vi.stubGlobal('electronAPI', { deviceLink: { invoke: stubs.invoke } });
    stubs.confirm.mockResolvedValue(false);

    const { result } = renderHook(() => useUpdateNow(update));
    await act(async () => result.current.ask(mini, peer));

    expect(stubs.confirm).toHaveBeenCalledTimes(1);
    const { container } = render(stubs.confirm.mock.calls[0]?.[0].content);
    expect([...container.querySelectorAll('p')].map((line) => line.textContent)).toEqual([TASKS, RECENT]);
    expect(update.updateNow).not.toHaveBeenCalled();
  });

  it.each([
    ['a computer', stubs.readPeer, peer],
    ['a cloud computer', stubs.readCloud, { ...peer, cloudId: 'cloud-1' }],
  ])('says so when checking %s breaks off, and can be asked again', async (_name, read, target) => {
    read.mockRejectedValue(new Error('broken off'));
    const { result } = renderHook(() => useUpdateNow(update));
    await act(async () => result.current.ask(mini, target));
    expect(stubs.toast.error.mock.calls).toEqual([[FAILED]]);
    expect(result.current.askingIds.size).toBe(0);
    await act(async () => result.current.ask(mini, target));
    expect(read).toHaveBeenCalledTimes(2);
    expect(update.updateNow).not.toHaveBeenCalled();
  });

  it('stays silent when the dialog was closed before the check broke off', async () => {
    const check = Promise.withResolvers<never>();
    stubs.readPeer.mockReturnValue(check.promise);
    const { result, unmount } = renderHook(() => useUpdateNow(update));
    act(() => result.current.ask(mini, peer));
    expect([...result.current.askingIds]).toEqual(['mini']);
    unmount();
    await act(async () => check.reject(new Error('broken off')));
    expect(stubs.toast.error).not.toHaveBeenCalled();
  });
});

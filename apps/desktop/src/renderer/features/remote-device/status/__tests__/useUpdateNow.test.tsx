// @vitest-environment jsdom

import { act, render, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
const UNKNOWN = 'statusDevices.update.confirm.unknown';
const available = {
  kind: 'available', currentVersion: peer.from, targetVersion: peer.to, busy: true, ready: true, activeTaskCount: 3,
} satisfies PeerUpdateEntry;
const machineStatus = {
  capturedAt: '2026-12-25T08:00:00Z', cpu: { logicalCores: 8 }, memory: { totalBytes: 16 * 1024 ** 3 },
};
const update = {
  plan: { self: { tasks: 0, hasBackgroundWork: false } }, updateNow: vi.fn(), retry: vi.fn(), installSelf: vi.fn(),
} as unknown as UpdateAll;

function confirmationLines() {
  expect(stubs.confirm).toHaveBeenCalledTimes(1);
  const { container } = render(stubs.confirm.mock.calls[0]?.[0].content);
  return [...container.querySelectorAll('p')].map((line) => line.textContent);
}

beforeEach(() => {
  vi.stubGlobal('electronAPI', { deviceLink: { invoke: stubs.invoke } });
  stubs.confirm.mockResolvedValue(false);
});

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

describe('updating one computer now', () => {
  it('warns about both running tasks and recent local use', async () => {
    stubs.readPeer.mockResolvedValue({ ...available, idleBlockedBy: 'tasks' });
    stubs.invoke.mockResolvedValue({ ...machineStatus, idleSeconds: 24 });

    const { result } = renderHook(() => useUpdateNow(update));
    await act(async () => result.current.ask(mini, peer));

    expect(confirmationLines()).toEqual([TASKS, RECENT]);
    expect(stubs.invoke.mock.calls).toEqual([['mini', 'maker:machine:status', [], { background: true }]]);
    expect(update.updateNow).not.toHaveBeenCalled();
  });

  it.each([
    ['idle', 600, [TASKS]],
    ['unknown', null, [TASKS, UNKNOWN]],
    ['unreachable', new Error('unreachable'), [TASKS, UNKNOWN]],
  ])('keeps the task warning when local use is %s', async (_name, idleSeconds, lines) => {
    stubs.readPeer.mockResolvedValue({ ...available, idleBlockedBy: 'tasks' });
    if (idleSeconds instanceof Error) stubs.invoke.mockRejectedValue(idleSeconds);
    else stubs.invoke.mockResolvedValue({ ...machineStatus, idleSeconds });

    const { result } = renderHook(() => useUpdateNow(update));
    await act(async () => result.current.ask(mini, peer));

    expect(confirmationLines()).toEqual(lines);
    expect(stubs.invoke).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['my viewer', { ...mini, viewerOpen: true }, 'statusDevices.update.confirm.you'],
    ['a named viewer', {
      ...mini, sessions: [{ peerId: 'tablet', name: 'Tablet', controlling: true, mine: false, endable: false }],
    }, 'statusDevices.update.confirm.peer(Tablet)'],
  ])('uses %s without a second read', async (_name, device, sessionLine) => {
    stubs.readPeer.mockResolvedValue({ ...available, idleBlockedBy: 'tasks' });

    const { result } = renderHook(() => useUpdateNow(update));
    await act(async () => result.current.ask(device, peer));

    expect(confirmationLines()).toEqual([sessionLine, TASKS]);
    expect(stubs.invoke).not.toHaveBeenCalled();
  });

  it('still reads local use for an older peer reply', async () => {
    stubs.readPeer.mockResolvedValue(available);
    stubs.invoke.mockResolvedValue({ ...machineStatus, idleSeconds: 24 });

    const { result } = renderHook(() => useUpdateNow(update));
    await act(async () => result.current.ask(mini, peer));

    expect(confirmationLines()).toEqual([TASKS, RECENT]);
    expect(stubs.invoke).toHaveBeenCalledTimes(1);
  });

  it('drops a late local-use reply after closing and asking about another device', async () => {
    const idle = Promise.withResolvers<{ idleSeconds: number }>();
    stubs.readPeer.mockResolvedValueOnce({ ...available, idleBlockedBy: 'tasks' });
    stubs.invoke.mockReturnValueOnce(idle.promise);
    const first = renderHook(() => useUpdateNow(update));
    await act(async () => first.result.current.ask(mini, peer));
    expect(stubs.invoke).toHaveBeenCalledTimes(1);
    expect(stubs.confirm).not.toHaveBeenCalled();
    first.unmount();

    const other = statusDevice({ id: 'studio', actionName: 'Mac Studio' });
    const otherTarget = { ...peer, id: other.id, to: '0.1.194' };
    stubs.readPeer.mockResolvedValueOnce({ ...available, targetVersion: otherTarget.to, idleBlockedBy: 'person' });
    stubs.confirm.mockResolvedValue(true);
    const second = renderHook(() => useUpdateNow(update));
    await act(async () => second.result.current.ask(other, otherTarget));
    await act(async () => idle.resolve({ ...machineStatus, idleSeconds: 24 }));

    expect(stubs.confirm).toHaveBeenCalledTimes(1);
    expect(stubs.confirm.mock.calls[0]?.[0].title).toBe('statusDevices.update.confirm.title(Mac Studio,0.1.194)');
    expect(vi.mocked(update.updateNow).mock.calls).toEqual([[otherTarget, { force: false }]]);
    expect(stubs.toast.error).not.toHaveBeenCalled();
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

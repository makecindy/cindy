import { beforeEach, describe, expect, it, vi } from 'vitest';
import { REMOTE_INVOKE_ALLOWLIST } from '@cindy/device-link';
import { WORKTREE_PROVISIONING_CHANNELS } from '../../../shared/worktreeProvisioning';

const mocks = vi.hoisted(() => ({
  service: null as Record<string, ReturnType<typeof vi.fn>> | null,
  remote: false,
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => Promise<unknown>>(),
}));
const trusted = { sender: { id: 1 } };
vi.mock('electron', () => ({ ipcMain: {}, shell: {} }));
vi.mock('../WorktreeManagerPorts.desktop', () => ({}));
vi.mock('../WorktreeManager', () => ({}));
vi.mock('../../maker-ipc/register.js', () => ({ getHandoffProvisioningService: () => mocks.service }));
vi.mock('../../device-link/invoke-context', () => ({
  getDeviceLinkInvokeContext: () => null, isDeviceLinkInvoke: () => mocks.remote,
}));
vi.mock('../../security/trustedAppRenderer', () => ({
  assertTrustedAppRendererEvent: (event: unknown) => {
    if (event !== trusted) throw new Error('untrusted window');
  },
}));

import { registerWorktreeIpc } from '../index';

const failure = { sessionId: 'task', baseRepo: '/repo', sourceBranch: 'main', error: 'disk full' };
const actions = [
  { channel: WORKTREE_PROVISIONING_CHANNELS.RECORD_FAILURE, method: 'recordFailure', args: failure },
  { channel: WORKTREE_PROVISIONING_CHANNELS.DISMISS, method: 'dismissFailure', args: 'task' },
];

beforeEach(() => {
  mocks.remote = false;
  mocks.service = {
    recordFailure: vi.fn(async () => ({ ok: true })), dismissFailure: vi.fn(async () => ({ ok: true })),
  };
  mocks.handlers.clear();
  registerWorktreeIpc({
    handle: (channel: string, handler: never) => { mocks.handlers.set(channel, handler); },
    removeHandler: () => {},
  } as unknown as Electron.IpcMain);
});

describe.each(actions)('$channel', ({ channel, method, args }) => {
  it('runs once for a window of this app', async () => {
    await expect(mocks.handlers.get(channel)!(trusted, args)).resolves.toEqual({ ok: true });
    expect(mocks.service![method]).toHaveBeenCalledOnce();
    expect(mocks.service![method]!.mock.calls[0]![0]).toEqual(args);
  });

  it('refuses other devices, guests and windows that are not part of this app', async () => {
    expect(REMOTE_INVOKE_ALLOWLIST.has(channel)).toBe(false);
    await expect(mocks.handlers.get(channel)!({ sender: { id: 2 } }, args)).rejects.toThrow('untrusted window');
    mocks.remote = true;
    await expect(mocks.handlers.get(channel)!(trusted, args)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(mocks.service![method]).not.toHaveBeenCalled();
  });

  it('rejects malformed input before reaching the task', async () => {
    for (const bad of [undefined, null, '', {}, { ...failure, sessionId: '' }]) {
      await expect(mocks.handlers.get(channel)!(trusted, bad)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    }
    expect(mocks.service![method]).not.toHaveBeenCalled();
  });
});

import { beforeEach, expect, it, vi } from 'vitest';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { createDeviceUnresponsiveError } from '@/device-link/unresponsiveDevicesStore';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import {
  captureHostGroupReadScope, clearPendingHostGroupRead, getPendingHostGroupReadDevices,
  queuePendingHostGroupRead, replayPendingHostGroupReads, resetPendingHostGroupReadsForTests,
} from '@/session/pendingHostGroupReads';

const host = { deviceId: 'mac', deviceName: 'Mac' };
type ReadInvoke = Parameters<typeof replayPendingHostGroupReads>[1];
const invoke = vi.fn(async <T,>(_device: string, _channel: string, _args?: unknown[], options?: { preSend?: () => void }): Promise<T> => {
  options?.preSend?.();
  return { effects: [] } as T;
});
const queue = (sequence: number, groupId = 'g1', deviceId = 'mac') => queuePendingHostGroupRead(
  captureHostGroupReadScope(deviceId), { ...host, deviceId }, groupId, 'zh-CN', { kind: 'receipt', messageId: `m${sequence}`, sequence },
);
const openLink = vi.fn(async (_deviceId: string): Promise<void> => undefined);
const replay = (current = () => true) => replayPendingHostGroupReads('mac', invoke as ReadInvoke, current, openLink);

beforeEach(() => {
  resetPendingHostGroupReadsForTests(); revokedDevicesStore.clearAll(); setMobileAuthOwner('owner');
  invoke.mockClear();
  openLink.mockReset().mockResolvedValue(undefined);
  invoke.mockImplementation(async (_device, _channel, _args, options) => {
    options?.preSend?.(); return { effects: [] } as never;
  });
});

it('merges the highest receipt and only recovers its own device', async () => {
  queue(3); queue(1); queue(2); queue(4, 'g1', 'other');
  await replay();
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke.mock.calls[0]![2]![0]).toMatchObject({ input: { messageId: 'm3' } });
  expect(getPendingHostGroupReadDevices()).toEqual(['other']);
});

it('merges local timestamps and does not let an older acknowledgement consume a newer read', async () => {
  const scope = captureHostGroupReadScope('mac');
  for (const at of [10, 20, 15]) queuePendingHostGroupRead(scope, host, 'g1', 'zh-CN', { kind: 'local', at });
  clearPendingHostGroupRead('mac', 'g1', { kind: 'local', at: 10 });
  await replay();
  expect(invoke.mock.calls[0]![2]![0]).toMatchObject({ input: { at: 20 } });
  expect(getPendingHostGroupReadDevices()).toEqual([]);
});

it.each(['NOT_FOUND', 'PERMISSION_DENIED', 'INVALID_PARAMS'])('drops permanent replay errors: %s', async code => {
  queue(1);
  invoke.mockRejectedValueOnce(new Error(`[${code}] refused`));
  await replay(); await replay();
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(getPendingHostGroupReadDevices()).toEqual([]);
});

it.each(['NOT_CONNECTED', 'SERVICE_ERROR', 'HOST_NOT_READY'])('retains a transient replay failure for the next recovery: %s', async code => {
  queue(1);
  invoke.mockRejectedValueOnce(new Error(`[${code}] unavailable`));
  await replay();
  expect(getPendingHostGroupReadDevices()).toEqual(['mac']);
  await replay();
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(getPendingHostGroupReadDevices()).toEqual([]);
});

it('clears old account receipts while the group is unmounted and rejects late enqueue', async () => {
  const scope = captureHostGroupReadScope('mac');
  queue(1); setMobileAuthOwner('next');
  queuePendingHostGroupRead(scope, host, 'g1', 'zh-CN', { kind: 'local', at: 20 });
  await replay();
  expect(invoke).not.toHaveBeenCalled();
  expect(getPendingHostGroupReadDevices()).toEqual([]);
});

it('does not revive receipts or late failures after device revocation and regrant', async () => {
  const scope = captureHostGroupReadScope('mac');
  queue(1); revokedDevicesStore.markRevoked('mac'); revokedDevicesStore.clearRevoked('mac');
  queuePendingHostGroupRead(scope, host, 'g1', 'zh-CN', { kind: 'receipt', messageId: 'late', sequence: 2 });
  await replay();
  expect(invoke).not.toHaveBeenCalled();
  queue(3); await replay();
  expect(invoke.mock.calls[0]![2]![0]).toMatchObject({ input: { messageId: 'm3' } });
});

it('coalesces duplicate recovery and keeps a newer receipt when the old reply arrives', async () => {
  let finish!: (value: never) => void;
  invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  queue(1);
  const old = replay();
  await replay();
  expect(invoke).toHaveBeenCalledTimes(1);
  queue(2);
  finish({ effects: [] } as never); await old;
  await replay();
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(invoke.mock.calls[1]![2]![0]).toMatchObject({ input: { messageId: 'm2' } });
});

it('rejects an old generation at preSend and lets a reconnect recover without waiting for it', async () => {
  let live = true;
  let finish!: () => void;
  invoke.mockImplementationOnce(async (_device, _channel, _args, options) => {
    await new Promise<void>(resolve => { finish = resolve; });
    options?.preSend?.(); return { effects: [] } as never;
  });
  queue(1);
  const old = replay(() => live);
  await Promise.resolve();
  live = false;
  await replay();
  finish(); await old;
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(getPendingHostGroupReadDevices()).toEqual([]);
});

it('bounds the queue at 128 groups and clears an explicitly removed group', async () => {
  for (let index = 0; index < 129; index++) queue(index, `g${index}`);
  clearPendingHostGroupRead('mac', 'g1');
  await replay();
  expect(invoke).toHaveBeenCalledTimes(127);
  expect(invoke.mock.calls.map(call => (call[2]![0] as { resourceRef: { id: string } }).resourceRef.id)).not.toContain('g0');
});

it.each(['owner', 'revocation', 'generation'])('does not send after %s changes during the link handshake', async boundary => {
  let finish!: () => void;
  let live = true;
  openLink.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  queue(1);
  const pending = replay(() => live);
  expect(openLink).toHaveBeenCalledWith('mac');
  expect(invoke).not.toHaveBeenCalled();
  if (boundary === 'owner') setMobileAuthOwner('next');
  else if (boundary === 'revocation') {
    revokedDevicesStore.markRevoked('mac');
    revokedDevicesStore.clearRevoked('mac');
  } else live = false;
  finish(); await pending;
  expect(invoke).not.toHaveBeenCalled();
  if (boundary === 'generation') {
    expect(getPendingHostGroupReadDevices()).toEqual(['mac']);
    await replay();
    expect(invoke).toHaveBeenCalledTimes(1);
  } else expect(getPendingHostGroupReadDevices()).toEqual([]);
});

it('retains the read after a transient handshake failure and sends it on the next recovery', async () => {
  queue(1);
  openLink.mockRejectedValueOnce(new Error('[NOT_CONNECTED] handshake failed'));
  await replay();
  expect(invoke).not.toHaveBeenCalled();
  expect(getPendingHostGroupReadDevices()).toEqual(['mac']);
  await replay();
  expect(openLink).toHaveBeenCalledTimes(2);
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(getPendingHostGroupReadDevices()).toEqual([]);
});

it('keeps a replay blocked by an unresponsive device but drops it on revocation', async () => {
  queue(1);
  invoke.mockRejectedValueOnce(createDeviceUnresponsiveError('mac'));
  await replay();
  await replay();
  expect(invoke).toHaveBeenCalledTimes(2);
  expect(getPendingHostGroupReadDevices()).toEqual([]);
  queue(3);
  openLink.mockRejectedValueOnce(createDeviceUnresponsiveError('mac'));
  await replay();
  expect(getPendingHostGroupReadDevices()).toEqual(['mac']);
  revokedDevicesStore.markRevoked('mac');
  revokedDevicesStore.clearRevoked('mac');
  await replay();
  expect(invoke).toHaveBeenCalledTimes(2);
});

import type { IpcMainInvokeEvent } from 'electron';
import { expect, it, vi } from 'vitest';
import { createIpcError } from '../../../shared/ipc-errors.js';
import { createLocalModeRequest, type LocalSource } from '../m8LocalModeRequest.js';

const event = {} as IpcMainInvokeEvent;
const local = {
  mode: 'local', owner: 'local-v1', dataOwnerId: 'local-v1', ownerGeneration: 12,
  isAuthenticated: false, authenticated: false, user: null, canEnterApp: true,
};

function fixture() {
  const abort = new AbortController();
  const source = { mode: 'signed-out', ownerGeneration: 11, dataOwnerId: null } satisfies LocalSource;
  const document = { id: 'window', signal: abort.signal, assertCurrent() { abort.signal.throwIfAborted(); } };
  const receipt = { instance: 'host', document: 'ticket', state: local };
  const request = vi.fn(async (_route: string, _body?: unknown, _signal?: AbortSignal): Promise<unknown> => receipt);
  const client = { request, instanceId: 'host' };
  const ticket = { instance: 'host', document: 'window', id: 'ticket', assertCommitted: vi.fn(async () => {}) };
  const authorize = vi.fn(async () => ticket);
  const invoke = createLocalModeRequest({
    client, current: () => source, authorize,
    captureTrustedDocument(input) {
      if (input !== event) throw createIpcError('PERMISSION_DENIED', 'Untrusted sender');
      return document;
    },
  });
  return { source, document, authorize, ticket, client, request, abort, receipt, invoke };
}

it('uses only the trusted window ticket on the instance-bound native POST', async () => {
  const f = fixture();
  await expect(f.invoke({} as IpcMainInvokeEvent, 'enter-local')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  expect(f.authorize).not.toHaveBeenCalled();
  await expect(f.invoke(event, 'enter-local')).resolves.toEqual(local);
  expect(f.authorize).toHaveBeenCalledWith(f.document, 'host', 'enter-local', f.source);
  expect(f.request).toHaveBeenCalledExactlyOnceWith('/api/auth/enter-local', { document: 'ticket' }, f.abort.signal);
});

it.each(['document', 'source', 'instance', 'ticket'])('refuses %s changes before dispatch', async fault => {
  const f = fixture();
  const pending = f.invoke(event, 'enter-local');
  if (fault === 'document') f.abort.abort();
  if (fault === 'source') f.source.ownerGeneration++;
  if (fault === 'instance') f.client.instanceId = 'new';
  if (fault === 'ticket') f.ticket.document = 'other';
  await expect(pending).rejects.toThrow();
  expect(f.request).not.toHaveBeenCalled();
});

it.each([
  { instance: 'other' }, { document: 'other' },
  ...[{ mode: 'cloud' }, { owner: 'other' }, { dataOwnerId: null }, { ownerGeneration: 11 },
    { ownerGeneration: 13 }, { isAuthenticated: true }, { hostUnavailable: {} }].map(delta => ({ state: { ...local, ...delta } })),
])('rejects mismatched receipts without replay %j', async delta => {
  const f = fixture();
  f.request.mockResolvedValueOnce({ ...f.receipt, ...delta });
  await expect(f.invoke(event, 'enter-local')).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(f.request).toHaveBeenCalledTimes(1);
});

it('never treats an unsupported route as a lost receipt', async () => {
  const f = fixture();
  f.request.mockRejectedValueOnce(createIpcError('UNSUPPORTED_CAPABILITY', 'Unavailable'));
  await expect(f.invoke(event, 'enter-local')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  expect(f.request).toHaveBeenCalledTimes(1);
});

it.each(['uncommitted', 'stale', 'navigation', 'replaced', 'successor', 'success'])('checks state and original commit after loss: %s', async fault => {
  const f = fixture();
  f.request.mockRejectedValueOnce(new TypeError('disconnected')).mockResolvedValueOnce(
    fault === 'stale' ? { ...local, ownerGeneration: 14 } : local);
  f.ticket.assertCommitted.mockImplementationOnce(async () => {
    if (fault === 'uncommitted') throw Error('another request');
    if (fault === 'navigation') f.abort.abort();
    if (fault === 'successor') f.source.ownerGeneration += 2;
    if (fault === 'replaced') f.client.instanceId = 'another';
  });
  const pending = f.invoke(event, 'enter-local');
  if (fault === 'success') await expect(pending).resolves.toEqual(local);
  else await expect(pending).rejects.toThrow();
  expect(f.request.mock.calls.map(call => call[0])).toEqual(['/api/auth/enter-local', '/api/auth/state']);
});

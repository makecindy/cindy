import { beforeEach, afterEach, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({
  on: new Map<string, Function>(),
  handle: new Map<string, Function>(),
  owner: 'a',
  trusted: true,
  remote: true,
}));
vi.mock('electron', () => ({
  ipcMain: {
    on: (key: string, fn: Function) => h.on.set(key, fn),
    handle: (key: string, fn: Function) => h.handle.set(key, fn),
  },
}));
vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: () => {
    if (!h.trusted) throw new Error('untrusted');
  },
  guardTrustedAppRendererIpcOnEvent: () => h.trusted,
}));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => h.owner,
  getActiveDataOwnerPushStamp: () => ({ dataOwnerId: h.owner, ownerGeneration: 1 }),
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../device-link/invoke-context.js', () => ({ isDeviceLinkInvoke: () => h.remote }));
import { applyHostModelFavorite, readHostModelPreferences, registerModelFavoritesSync } from '../modelFavoritesSync';
import { MODEL_FAVORITES_APPLY, MODEL_FAVORITES_GET } from '@cindy/device-link';
import {
  FAVORITE_HOST_READY,
  FAVORITE_HOST_REPLY,
  FAVORITE_HOST_CHANGED,
} from '../../../shared/modelFavoritesSync';
const item = { uid: 'fav-1', providerId: 'account', modelId: 'model', agent: 'codex' };
let host: any, broadcast: ReturnType<typeof vi.fn>;
beforeEach(() => {
  h.on.clear();
  h.handle.clear();
  h.owner = 'a';
  h.trusted = true;
  h.remote = true;
  vi.useFakeTimers();
  broadcast = vi.fn();
  registerModelFavoritesSync(broadcast);
  host = { id: 1, once: vi.fn(), isDestroyed: () => false, send: vi.fn() };
  h.on.get(FAVORITE_HOST_READY)!({ sender: host });
});
afterEach(() => vi.useRealTimers());
it('waits for the selected host persistence acknowledgement, ignoring another renderer', async () => {
  const result = h.handle.get(MODEL_FAVORITES_APPLY)!({}, { kind: 'add', item });
  const request = host.send.mock.calls[0][1];
  let done = false;
  void result.then(() => {
    done = true;
  });
  h.on.get(FAVORITE_HOST_REPLY)!(
    { sender: { id: 2 } },
    { requestId: request.requestId, items: [item] },
  );
  await Promise.resolve();
  expect(done).toBe(false);
  h.on.get(FAVORITE_HOST_REPLY)!({ sender: host }, { requestId: request.requestId, items: [item] });
  expect(await result).toEqual([item]);
});
it('rejects late acknowledgements across owner changes', async () => {
  const result = h.handle.get(MODEL_FAVORITES_GET)!({});
  const rejected = expect(result).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  h.owner = 'b';
  h.on.get(FAVORITE_HOST_REPLY)!(
    { sender: host },
    { requestId: host.send.mock.calls[0][1].requestId, items: [item] },
  );
  await rejected;
});
it('times out without replaying a mutation', async () => {
  const result = h.handle.get(MODEL_FAVORITES_APPLY)!({}, { kind: 'add', item });
  const rejected = expect(result).rejects.toMatchObject({ code: 'DEVICE_LINK_TIMEOUT' });
  await vi.advanceTimersByTimeAsync(8000);
  await rejected;
  expect(host.send).toHaveBeenCalledTimes(1);
});
it('rejects untrusted local invocations and drops untrusted ipcMain.on events without throwing', async () => {
  h.remote = false;
  h.trusted = false;
  expect(() => h.handle.get(MODEL_FAVORITES_GET)!({})).toThrow('untrusted');
  // 回归：单向 ipcMain.on 收到非可信或销毁期事件时不得抛 uncaughtException，且不产生副作用。
  const untrustedHost = { id: 99, once: vi.fn(), isDestroyed: () => false, send: vi.fn() };
  expect(() => h.on.get(FAVORITE_HOST_READY)!({ sender: untrustedHost })).not.toThrow();
  expect(untrustedHost.once).not.toHaveBeenCalled();
  expect(() =>
    h.on.get(FAVORITE_HOST_CHANGED)!(
      { sender: untrustedHost },
      { dataOwnerId: 'a', ownerGeneration: 1 },
    ),
  ).not.toThrow();
  expect(broadcast).not.toHaveBeenCalled();
  // 未受信任的 reply 不得 settle 在途请求，且不抛错
  h.trusted = true;
  h.remote = true;
  const pendingRead = h.handle.get(MODEL_FAVORITES_GET)!({});
  const reqId = host.send.mock.calls[0][1].requestId;
  let settled = false;
  void pendingRead.then(() => { settled = true; });
  h.trusted = false;
  expect(() =>
    h.on.get(FAVORITE_HOST_REPLY)!({ sender: host }, { requestId: reqId, items: [item] }),
  ).not.toThrow();
  await Promise.resolve();
  expect(settled).toBe(false);
  h.trusted = true;
  h.on.get(FAVORITE_HOST_REPLY)!({ sender: host }, { requestId: reqId, items: [item] });
  expect(await pendingRead).toEqual([item]);
  h.on.get(FAVORITE_HOST_CHANGED)!({ sender: host }, { dataOwnerId: 'b', ownerGeneration: 1 });
  expect(broadcast).not.toHaveBeenCalled();
});
it('codes invalid input and missing hosts without dispatching mutations', async () => {
  await expect(h.handle.get(MODEL_FAVORITES_APPLY)!({}, { kind: 'invalid' }))
    .rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  expect(host.send).not.toHaveBeenCalled();
  host.isDestroyed = () => true;
  await expect(h.handle.get(MODEL_FAVORITES_GET)!({}))
    .rejects.toMatchObject({ code: 'DEVICE_LINK_UNAVAILABLE' });
});
it.each([true, false])('codes host rejection or malformed reply (rejected=%s)', async failed => {
  const result = h.handle.get(MODEL_FAVORITES_GET)!({});
  const checked = expect(result).rejects.toMatchObject({ code: failed ? 'PRECONDITION_FAILED' : 'INTERNAL' });
  h.on.get(FAVORITE_HOST_REPLY)!({ sender: host }, {
    requestId: host.send.mock.calls[0][1].requestId, failed, items: 'invalid',
  });
  await checked;
});

// Plugin /model-preferences (agent.modelPreferences) reuses this bridge instead of a second store:
// reads ask the same host for recents too, mutations wait for its persisted reply, device-link GET
// never asks for recents, and a malformed recents reply is not delivered.
it('serves main-side plugin reads with recents and mutations through the same host', async () => {
  const recent = { providerId: 'account', modelId: 'model', agent: 'codex', effort: 'high' };
  const read = readHostModelPreferences();
  const readRequest = host.send.mock.calls[0][1];
  expect(readRequest).toMatchObject({ recents: true });
  expect(readRequest.mutation).toBeUndefined();
  h.on.get(FAVORITE_HOST_REPLY)!({ sender: host }, { requestId: readRequest.requestId, items: [item], recents: [recent] });
  expect(await read).toEqual({ favorites: [item], recents: [recent] });

  const apply = applyHostModelFavorite({ kind: 'remove', expected: item as never });
  const applyRequest = host.send.mock.calls[1][1];
  expect(applyRequest).toMatchObject({ mutation: { kind: 'remove', expected: item } });
  expect(applyRequest.recents).toBeUndefined();
  h.on.get(FAVORITE_HOST_REPLY)!({ sender: host }, { requestId: applyRequest.requestId, items: [] });
  expect(await apply).toEqual([]);

  void h.handle.get(MODEL_FAVORITES_GET)!({});
  expect(host.send.mock.calls[2][1].recents).toBeUndefined();

  const malformed = readHostModelPreferences();
  const checked = expect(malformed).rejects.toMatchObject({ code: 'INTERNAL' });
  h.on.get(FAVORITE_HOST_REPLY)!({ sender: host }, {
    requestId: host.send.mock.calls[3][1].requestId, items: [item], recents: [{ ...recent, agent: 'other' }],
  });
  await checked;
});

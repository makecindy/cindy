import { beforeEach, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ tx: vi.fn(), send: vi.fn(), tap: vi.fn(), session: vi.fn() }));
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [{ webContents: { send: h.send } }] },
}));
vi.mock('../../../logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
vi.mock('../../client/current', () => ({ getDbClient: () => ({ tx: h.tx }) }));
vi.mock('../../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: vi.fn(),
  isTrustedAppRendererWindow: () => true,
}));
vi.mock('../../../device-link/broadcast-tap.js', () => ({
  tapWindowBroadcast: h.tap,
  captureDataOwnerBroadcastScope: () => ({ ownerStamp: 'owner' }),
  isDataOwnerBroadcastScopeCurrent: () => true,
}));
vi.mock('../sessions', () => ({ broadcastSessionPatched: h.session }));
import { executeTaskTags } from '../taskTags';
beforeEach(() => vi.clearAllMocks());
// Unit: the trusted service sends its tool scope to the transaction and emits
// the same owner-scoped patches. An unbound plugin write used to have UI scope.
it.each([
  ['attach', undefined],
  ['detach', {}],
] as const)(
  'broadcasts the revised catalog after %s in the supplied scope',
  async (action, toolCaller) => {
    const tags = [{ id: 'tag', name: 'Tag', color: 'red', revision: 2, favoriteOrder: null }];
    h.tx.mockResolvedValue({
      tags,
      sessions: [{ sessionId: 'task', tags: action === 'attach' ? tags : [] }],
    });
    const request = { action, sessionIds: ['task'], tagIds: ['tag'] };
    await executeTaskTags(request, toolCaller);
    expect(h.tx).toHaveBeenCalledWith('taskTags.execute', expect.objectContaining({ ...request, toolCaller }));
    expect(h.tap).toHaveBeenCalledWith('local-db:task-tags:changed', { tags }, 'owner');
    expect(h.send).toHaveBeenCalledWith('local-db:task-tags:changed', { tags }, 'owner');
    expect(h.session).toHaveBeenCalledWith(
      'task',
      { tags: action === 'attach' ? tags : [] },
      { ownerStamp: 'owner' },
    );
  },
);

// Unit: the shared service must forward the captured plugin guard to the
// transaction. A revoked label write must fail without sending any patches.
it('does not broadcast changes when the transaction rejects a revoked plugin', async () => {
  const revoked = new Error('Plugin disabled');
  h.tx.mockImplementationOnce(async (_name, _args, _transferList, preSend?: () => void) => {
    preSend?.();
    return { tags: [], sessions: [] };
  });
  await expect(executeTaskTags({ action: 'create', name: 'Queued', color: 'red' }, {}, () => {
    throw revoked;
  })).rejects.toBe(revoked);
  expect(h.tap).not.toHaveBeenCalled();
  expect(h.send).not.toHaveBeenCalled();
});

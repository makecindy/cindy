import { expect, it, vi } from 'vitest';
import { createCompanionPayloadPluginHandler } from '../../maker-ipc/runtimePluginTaskBindings.js';

const h = vi.hoisted(() => ({ generation: 1, set: vi.fn(), db: { userId: 'A', client: { drizzle: {
  select() { return this; }, from() { return this; }, where() { return this; }, limit: async () => [{ id: 'bot' }],
} } } }));
vi.mock('../../localDb/client/current', () => ({ getCurrentDbClientSnapshot: () => h.db }));
vi.mock('../../ownerContext', () => ({ configureOwnerContext() {}, activeDataOwnerId: () => 'A', isOwnerBoundaryPending: () => false, ownerGeneration: () => h.generation }));
vi.mock('../../maker-host/runtime-plugin-settings', () => ({
  readCompanionPayloadGrants: () => ({ plugin: 'approved' }), setCompanionPayloadPlugin: h.set,
}));

it('rechecks caller, installation and account generation at the queued companion write', async () => {
  for (const change of ['caller', 'target', 'generation', 'valid']) {
    let target = 'first', trusted = true, writes = 0;
    const handler = createCompanionPayloadPluginHandler({
      assertCaller() { if (!trusted) throw Error('stale caller'); },
      captureDataOwnerBroadcastScope: () => 'owner', isDataOwnerBroadcastScopeCurrent: () => true,
      capturePluginTarget: () => target, resolveGhostControlPointPlugin: () => 'plugin',
    });
    h.set.mockImplementationOnce(async (_bot, _id, _enabled, check, scope) => {
      expect(scope).toBe('delegations');
      await Promise.resolve();
      if (change === 'generation') h.generation++;
      if (change === 'caller') trusted = false;
      if (change === 'target') target = 'second';
      check();
      writes++;
    });
    const result = handler('caller', 'bot', 'plugin', true, 'delegations');
    if (change === 'valid') await expect(result).resolves.toEqual(['plugin']);
    else await expect(result).rejects.toThrow();
    expect(writes).toBe(change === 'valid' ? 1 : 0);
  }
});

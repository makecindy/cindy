import { expect, it } from 'vitest';
import { findHostIpcEntry, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy } from '../host-ipc-proxy';

const legacy = findHostIpcEntry('maker:subscription-accounts')!;
const current = findHostIpcEntry('maker:subscription-accounts:v2')!;
const pool = { providerId: 'anthropic', configured: true, strategy: 'order', accounts: [] };

async function withHost(entries: (typeof legacy)[], run: (invoke: (request: unknown) => Promise<unknown>, calls: string[]) => Promise<void>) {
  const owner = { dataOwnerId: 'owner', ownerGeneration: 1, canEnterApp: true };
  const calls: string[] = [];
  const proxy = createHostIpcProxy({
    baseUrl: 'http://127.0.0.1', token: 'fixture', instanceId: 'host', readOwner: () => owner, applyAuthState() {},
    fetch: async (url) => {
      const path = new URL(String(url)).pathname;
      if (path === '/control/ipc-manifest') return Response.json({ protocol: 1, instanceId: 'host',
        entries: entries.map(entry => ({ channel: entry.channel, fingerprint: hostIpcFingerprint(entry) })) });
      const channel = decodeURIComponent(path.slice('/api/ipc/'.length));
      calls.push(channel);
      return Response.json({ ok: true, result: channel === current.channel ? { ...pool, accountReserve: true } : pool });
    },
  });
  await run(request => proxy.invoke(legacy, [request]), calls);
}

it('uses the interface that carries the account reserve when the Host has it', async () => {
  await withHost([legacy, current], async (invoke, calls) => {
    await expect(invoke({ action: 'read', providerId: 'anthropic' })).resolves.toMatchObject({ accountReserve: true });
    await invoke({ action: 'configure', providerId: 'anthropic', accountId: 'default', reservePercent: 20 });
    expect(calls).toEqual([current.channel, current.channel]);
  });
});

it('keeps reading accounts from an older Host and refuses reserve changes it cannot store', async () => {
  await withHost([legacy], async (invoke, calls) => {
    await expect(invoke({ action: 'read', providerId: 'anthropic' })).resolves.toEqual(pool);
    for (const request of [
      { action: 'configure', providerId: 'anthropic', accountId: 'default', reservePercent: 20 },
      { action: 'configure', providerId: 'anthropic', accountId: 'default', reserveUntilReset: true },
      { action: 'use-reserve', taskId: 'task-1' },
    ]) await expect(invoke(request)).rejects.toThrow();
    expect(calls).toEqual([legacy.channel]);
  });
});

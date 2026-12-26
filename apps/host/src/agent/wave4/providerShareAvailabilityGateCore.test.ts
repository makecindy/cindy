import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProviderShareOwned } from '@cindy/device-link';
import {
  createProviderShareAvailabilityGate,
  type ProviderShareAvailabilityEvidence,
  type ProviderShareRouteSource,
} from './providerShareAvailabilityGateCore.js';
import { createProviderShareAvailabilitySync } from './providerShareAvailabilitySyncCore.js';

const SELF = 'device-self';

function share(shareId: string): ProviderShareOwned {
  return {
    shareId, providerId: 'group-1', providerLabel: 'Group', hostDeviceId: SELF, createdAt: '2026-12-01T00:00:00.000Z',
    members: [{ memberId: 'm1', joinedAt: '2026-12-02T00:00:00.000Z', status: 'active' }] as ProviderShareOwned['members'],
    requests: [],
  };
}

async function published(evidence: ProviderShareAvailabilityEvidence, shares = [share('s1'), share('s2')]) {
  const calls: string[] = [];
  const timers = { setInterval: () => 1, clearInterval: () => undefined, setTimeout: () => 1, clearTimeout: () => undefined };
  const sync = createProviderShareAvailabilitySync({
    shares: () => shares, deviceId: () => SELF, agentNet: createProviderShareAvailabilityGate(evidence),
    publish: async rows => { calls.push(rows.map(row => row.shareId).join(',')); },
    usage: { flush: async () => { calls.push('flush'); }, import: async id => { calls.push(`import:${id}`); } },
    resetPublishBackoff: () => undefined, resetUsageBackoff: () => undefined, warn: () => undefined, timers,
  });
  sync.start();
  sync.queue({ publish: true, usage: true });
  await sync.idle();
  sync.stop();
  return { calls, unsupported: [...sync.unsupported()].sort() };
}

const legacyRoutes = { allowsLegacy: () => true, route: () => null };
const all = (value: ProviderShareRouteSource) => () => value;

test('without the list source and executor proof (G1) nothing is published and every share is unsupported', async () => {
  for (const evidence of [
    {},
    { routes: () => legacyRoutes },
    { routes: () => legacyRoutes, listSource: all('legacy') },
    { routes: () => legacyRoutes, executorProof: all('legacy') },
    { listSource: all('legacy'), executorProof: all('legacy') },
    { routes: () => null, listSource: all('legacy'), executorProof: all('legacy') },
  ] as ProviderShareAvailabilityEvidence[]) {
    const result = await published(evidence);
    assert.deepEqual(result.calls, [], JSON.stringify(Object.keys(evidence)));
    assert.deepEqual(result.unsupported, ['s1', 's2'], JSON.stringify(Object.keys(evidence)));
  }
});

test('a share is published only when the route store, the owner list and the executor proof all say legacy', async () => {
  const sources = (list: Record<string, ProviderShareRouteSource>, proof: Record<string, ProviderShareRouteSource>, routed: string[] = []) => ({
    routes: () => ({ allowsLegacy: () => true, route: (id: string) => routed.includes(id) ? { id } : null }),
    listSource: (id: string) => list[id] ?? 'unknown',
    executorProof: (id: string) => proof[id] ?? 'unknown',
  });
  assert.deepEqual(await published(sources({ s1: 'legacy', s2: 'legacy' }, { s1: 'legacy', s2: 'legacy' })),
    { calls: ['s1,s2', 'flush', 'import:s1', 'import:s2'], unsupported: [] });
  assert.deepEqual(await published(sources({ s1: 'legacy', s2: 'agent-net' }, { s1: 'legacy', s2: 'legacy' })),
    { calls: ['s1', 'flush', 'import:s1'], unsupported: ['s2'] });
  assert.deepEqual(await published(sources({ s1: 'legacy', s2: 'legacy' }, { s1: 'unknown', s2: 'legacy' })),
    { calls: ['s2', 'flush', 'import:s2'], unsupported: ['s1'] });
  assert.deepEqual(await published(sources({ s1: 'legacy', s2: 'legacy' }, { s1: 'legacy', s2: 'legacy' }, ['s2'])),
    { calls: ['s1', 'flush', 'import:s1'], unsupported: ['s2'] });
});

test('a failing evidence port counts as Agent-Net, never as legacy', async () => {
  const boom = () => { throw new Error('unreadable'); };
  const cases: ProviderShareAvailabilityEvidence[] = [
    { routes: boom, listSource: all('legacy'), executorProof: all('legacy') },
    { routes: () => ({ allowsLegacy: boom, route: () => null }), listSource: all('legacy'), executorProof: all('legacy') },
    { routes: () => ({ allowsLegacy: () => true, route: boom }), listSource: all('legacy'), executorProof: all('legacy') },
    { routes: () => legacyRoutes, listSource: boom, executorProof: all('legacy') },
    { routes: () => legacyRoutes, listSource: all('legacy'), executorProof: boom },
  ];
  for (const evidence of cases) {
    const result = await published(evidence);
    assert.deepEqual(result.calls.filter(call => !call.startsWith('flush')), [], JSON.stringify(Object.keys(evidence)));
    assert.deepEqual(result.unsupported, ['s1', 's2']);
  }
  const gate = createProviderShareAvailabilityGate({ routes: () => legacyRoutes, listSource: all('legacy') });
  assert.equal(gate.blocked('s1'), 'proof');
  assert.equal(gate.complete(), false);
  assert.equal(createProviderShareAvailabilityGate({ routes: () => legacyRoutes, executorProof: all('legacy') }).blocked('s1'), 'list');
  assert.equal(createProviderShareAvailabilityGate({}).blocked('s1'), 'route');
});

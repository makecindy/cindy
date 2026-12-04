import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createLocalProductProvider,
  localCandidatePreflight,
  localProductSteps,
  assertLocalCandidatePage,
  localWorkloadFailure,
} from './engine-workload-local.mjs';

// Real loopback HTTP and production adapter callbacks, explicitly fake preload catalog.
// This is not a packaged candidate/client acceptance result.
function catalogFixture() {
  const providers = [],
    configs = [];
  let deletes = 0,
    generation = 7,
    authenticated = false;
  const api = {
    authInitialize: async () => ({
      isAuthenticated: authenticated,
      canEnterApp: true,
      mode: 'local',
      dataOwnerId: 'local-v1',
      ownerGeneration: generation,
    }),
    maker: {
      listProviders: async () => ({
        providers,
        dataOwnerId: 'local-v1',
        ownerGeneration: generation,
      }),
      createCustomProvider: async (config) => {
        configs.push(config);
        const rt = config.runtimes.pi;
        providers.push({
          id: config.id,
          name: config.name,
          connected: true,
          routing: { pi: { upstream: rt.baseUrl, authStrategy: config.auth.method } },
          models: { pi: rt.models },
        });
        return { ok: true };
      },
      deleteCustomProvider: async (id) => {
        deletes++;
        providers.splice(
          providers.findIndex((p) => p.id === id),
          1,
        );
        return { ok: true };
      },
    },
  };
  return {
    page: { evaluate: (fn, arg) => fn(arg) },
    api,
    providers,
    configs,
    get deletes() {
      return deletes;
    },
    changeOwner: () => generation++,
    authenticate: () => (authenticated = true),
  };
}
const request = async (route) => {
  const r = await fetch(route.upstream + '/chat/completions', {
    method: 'POST',
    body: JSON.stringify({ model: route.model, messages: [], tools: [] }),
    signal: AbortSignal.timeout(3000),
  });
  return { status: r.status, text: await r.text() };
};

test('explicit local candidate matrix never substitutes engine route mode or profile', () => {
  const make = (variant = { engine: 'pi', route: 'direct', mode: 'ordinary' }) => ({
    window: { variant },
    journey: { id: 'engine-project' },
    config: {
      adapter: 'candidate',
      clientProfile: 'anonymous',
      parameters: { concurrency: 1 },
      dataset: { engine: { providerBoundary: 'synthetic-loopback' } },
    },
  });
  assert.equal(localCandidatePreflight(make()), null);
  for (const [key, value] of [
    ['engine', 'codex'],
    ['route', 'proxy'],
    ['mode', 'buddy'],
    ['mode', 'worker'],
  ]) {
    const w = make();
    w.window.variant[key] = value;
    assert.match(localCandidatePreflight(w), /supports pi\/direct\/ordinary/);
  }
  const account = make();
  account.config.clientProfile = 'account';
  assert.match(localCandidatePreflight(account), /anonymous/);
  const fault = make();
  fault.journey.id = 'fault-recovery';
  fault.config.parameters.concurrency = 2;
  assert.match(localCandidatePreflight(fault), /journeyParameters/);
  fault.config.parameters.concurrency = 1;
  assert.equal(localCandidatePreflight(fault), null);
});

test('concrete owner route performs HTTP fault/restore/success with stable owner and idempotent cleanup', async () => {
  const old = globalThis.window,
    f = catalogFixture();
  globalThis.window = { electronAPI: f.api };
  let owner;
  try {
    await assertLocalCandidatePage(f.page);
    owner = await createLocalProductProvider({ page: f.page, ownerId: 'owner-a', runId: 'run-a' });
    assert.equal(f.configs[0].auth.method, 'none');
    assert.match(owner.route.upstream, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    owner.begin({ actions: [] }, { id: 'fault', fault: { kind: 'http-error', status: 429 } });
    assert.equal((await request(owner.route)).status, 429);
    const restored = await owner.restore();
    assert.equal(restored.confirmed, true);
    owner.begin({ actions: [] }, { id: 'recovered' });
    assert.match((await request(owner.route)).text, /Synthetic project result/);
    const receipts = owner.drain();
    assert.ok(receipts.some((r) => r.boundary === 'fault-applied' && r.operationId === 'fault'));
    assert.ok(
      receipts.some(
        (r) => r.boundary === 'stream-window' && r.operationId === 'recovered' && r.completed,
      ),
    );
    assert.ok(
      receipts.every((r) => r.ownerId === 'owner-a' && r.clockDomain === owner.clockDomain),
    );
    assert.equal(owner.drain().length, 0);
    const a = owner.close(),
      b = owner.close();
    assert.equal(a, b);
    assert.equal((await a).confirmed, true);
    assert.equal(f.deletes, 1);
    assert.equal(f.providers.length, 0);
  } finally {
    await owner?.close();
    globalThis.window = old;
  }
});

test('owner generation change refuses provider deletion and closes the local socket', async () => {
  const old = globalThis.window,
    f = catalogFixture();
  globalThis.window = { electronAPI: f.api };
  let owner;
  try {
    owner = await createLocalProductProvider({
      page: f.page,
      ownerId: 'owner-conflict',
      runId: 'r',
    });
    f.changeOwner();
    await assert.rejects(owner.close(), /owner changed/);
    assert.equal(f.deletes, 0);
    await assert.rejects(request(owner.route));
    f.authenticate();
    await assert.rejects(assertLocalCandidatePage(f.page), /actual anonymous/);
  } finally {
    await owner?.close().catch(() => {});
    globalThis.window = old;
  }
});

test('two owned providers preserve concurrent request ownership and restore hanging requests', async () => {
  const old = globalThis.window,
    f = catalogFixture();
  globalThis.window = { electronAPI: f.api };
  let a, b;
  try {
    a = await createLocalProductProvider({ page: f.page, ownerId: 'pool-a', runId: 'r' });
    b = await createLocalProductProvider({ page: f.page, ownerId: 'pool-b', runId: 'r' });
    assert.notEqual(a.route.providerId, b.route.providerId);
    a.begin({ actions: [] }, { id: 'hang-a', fault: { kind: 'hang' } });
    b.begin({ actions: [] }, { id: 'success-b' });
    const hanging = request(a.route).catch((e) => e);
    const until = Date.now() + 2000;
    while (!a.hasFault()) {
      assert.ok(Date.now() < until);
      await delay(5);
    }
    assert.equal((await request(b.route)).status, 200);
    assert.equal((await a.restore()).pendingRequests, 0);
    assert.ok((await hanging) instanceof Error);
    assert.ok(a.drain().every((r) => r.ownerId === 'pool-a'));
    assert.ok(b.drain().every((r) => r.ownerId === 'pool-b'));
  } finally {
    await Promise.allSettled([a?.close(), b?.close()]);
    globalThis.window = old;
  }
});

test('fault itinerary retains four real project steps and bounded recovery pairs', () => {
  const project = {
    steps: ['project-read', 'project-search', 'project-edit', 'structured-output'].map((kind) => ({
      kind,
      actions: [],
    })),
  };
  const steps = localProductSteps(project, 4, true);
  assert.equal(steps.length, 16);
  assert.deepEqual(
    steps.slice(0, 4).map((s) => s.kind),
    project.steps.map((s) => s.kind),
  );
  for (const i of [4, 6, 8, 10, 12, 14]) assert.equal(steps[i + 1].kind, 'recovery-success');
  assert.equal(steps.filter((s) => s.cancelAfterFault).length, 1);
});

test('fixed overlap failure is classified without copying arbitrary error metadata',()=>{
 const receipt=localWorkloadFailure(Object.assign(Error('No observed streaming overlap with product UI interaction'),{phase:'secret',roundIndex:999999,credentials:'secret'}),'concurrent-driver');
 assert.equal(receipt.reason,'concurrent-interaction-unproven');assert.equal(receipt.phase,undefined);assert.equal(receipt.roundIndex,undefined);assert(!JSON.stringify(receipt).includes('secret'));
});

test('real local owner must agree across auth and provider snapshots; failure retains safe cleanup stage', async () => {
  const old = globalThis.window,
    f = catalogFixture();
  globalThis.window = { electronAPI: f.api };
  const auth = f.api.authInitialize;
  try {
    for (const override of [
      { dataOwnerId: null },
      { ownerGeneration: 8 },
      { mode: 'cloud' },
      { isAuthenticated: true },
    ]) {
      f.api.authInitialize = async () => ({ ...(await auth()), ...override });
      await assert.rejects(
        createLocalProductProvider({ page: f.page, ownerId: 'rejected-owner', runId: 'r' }),
        (error) => {
          const receipt = localWorkloadFailure(error);
          assert.equal(receipt.stage, 'provider-acquire');
          assert.equal(receipt.reason, 'owner-scope-mismatch');
          assert.deepEqual(receipt.providerCleanup, {
            confirmed: true,
            serverClosed: true,
            routeAcquired: false,
            ownerId: 'rejected-owner',
            runId: 'r',
          });
          assert.equal(receipt.rawTextRetained, false);
          return true;
        },
      );
      assert.equal(f.configs.length, 0);
    }
    const unsafe = Object.assign(new Error('private secret credential'), {
      localFailure: { secret: 'private' },
    });
    assert.equal(localWorkloadFailure(unsafe).reason, 'unclassified');
    assert.doesNotMatch(JSON.stringify(localWorkloadFailure(unsafe)), /private|credential|secret/);
  } finally {
    globalThis.window = old;
  }
});

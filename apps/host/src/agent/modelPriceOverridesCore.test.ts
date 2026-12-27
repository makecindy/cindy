import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { GhostModelPricesSnapshot } from '@cindy/plugin-protocol';
import {
  activeOwnerScopeKey, beginAppSessionBoundary, commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending,
} from '../../../desktop/src/main/appSessionState.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { wireProfileModels } from '../assembly/wiring/profile-models.js';
import { createHostConfirmations } from '../host-confirmations.js';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostToolService } from './host-tools.js';

const model = 'fixture-priced-model';
const provider = 'fixture-connection';

async function fixture(t: TestContext) {
  const profileDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'host-price-overrides-'));
  const confirmations = createHostConfirmations({ current: () => true });
  const services: ReturnType<typeof createHostToolService>[] = [];
  t.after(async () => {
    for (const service of services) service.close();
    confirmations.close();
    commitVolatileAppSession('signed-out', null, true);
    await rm(profileDir, { recursive: true, force: true });
  });
  return {
    async save(ownerId: string, values: Record<string, unknown>) {
      const root = ownerScopedPath(profileDir, ownerId);
      await mkdir(root, { recursive: true });
      const target = { providerId: provider, agent: 'codex', modelId: model };
      await writeFile(path.join(root, 'model-price-overrides.json'), JSON.stringify({ version: 1, entries: {
        [JSON.stringify([provider, 'codex', model])]: { ...target, values, baseReference: null, updatedAt: '2026-12-26T00:00:00.000Z' },
      } }));
    },
    open(ownerId: string, groups = ['usage']) {
      configureHostOwner({ userDataDir: profileDir, ownerId });
      const scope = activeOwnerScopeKey();
      const ghost = { enabled: true, dir: '/fixture/prices', approval: { state: 'approved', revision: 'r1' },
        manifest: { schemaVersion: 3, id: 'prices', name: 'Prices', version: '1.0.0', kind: 'chip', entry: 'main.js',
          agent: { hostTools: groups } } } as unknown as InstalledGhost;
      const service = createHostToolService({
        readProviderAccountUsage: async () => ({ status: 'unavailable', accounts: [] }),
        profileDir, ownerId, current: () => activeOwnerScopeKey() === scope && !isAppSessionBoundaryPending(),
        owner: getActiveDataOwnerPushStamp, getGhost: () => ghost, getSession: () => undefined, confirmations, t: key => key,
      });
      services.push(service);
      return {
        close: service.close,
        async quote() {
          const result = await service.request('prices', { type: 'host-tool-request', server: 'model-prices', tool: 'quote',
            args: { models: [model] } }, () => true);
          return JSON.parse((result.content[0] as { text: string }).text) as GhostModelPricesSnapshot & { errorCode?: string };
        },
      };
    },
  };
}

const prices = (snapshot: GhostModelPricesSnapshot) => snapshot.quotes[0].quotes.map(quote =>
  [quote.providerId, quote.source, quote.inputPerMtok, quote.outputPerMtok]);

test('saved prices reach only plugins allowed to read usage', async t => {
  const f = await fixture(t);
  await f.save('first', { currency: 'USD', inputPerMtok: 3, outputPerMtok: 9 });
  const denied = await f.open('first', ['terminal']).quote();
  assert.equal(denied.ok, true, JSON.stringify(denied));
  assert.deepEqual(prices(denied), []);
  assert.equal(denied.capabilities, undefined);

  const allowed = f.open('first');
  const quoted = await allowed.quote();
  assert.deepEqual(prices(quoted), [[provider, 'user-override', 3, 9]]);
  assert.deepEqual(quoted.capabilities, { userOverrides: true });
  await f.save('first', { currency: 'USD', inputPerMtok: 41, outputPerMtok: 90 });
  assert.deepEqual(prices(await allowed.quote()), [[provider, 'user-override', 41, 90]]);
});

test('a retired account generation reads neither its own nor the next account prices', async t => {
  const f = await fixture(t);
  await f.save('first', { currency: 'USD', inputPerMtok: 3, outputPerMtok: 9 });
  await f.save('second', { currency: 'USD', inputPerMtok: 70, outputPerMtok: 80 });
  const first = f.open('first');
  assert.deepEqual(prices(await first.quote()), [[provider, 'user-override', 3, 9]]);

  const release = beginAppSessionBoundary();
  try { assert.equal((await first.quote()).errorCode, 'PERMISSION_DENIED'); } finally { release(); }
  const second = f.open('second');
  assert.equal((await first.quote()).errorCode, 'PERMISSION_DENIED');
  assert.deepEqual(prices(await second.quote()), [[provider, 'user-override', 70, 80]]);

  const returned = f.open('first');
  assert.equal((await first.quote()).errorCode, 'PERMISSION_DENIED');
  assert.equal((await second.quote()).errorCode, 'PERMISSION_DENIED');
  assert.deepEqual(prices(await returned.quote()), [[provider, 'user-override', 3, 9]]);
  returned.close();
  assert.equal((await returned.quote()).errorCode, 'PERMISSION_DENIED');
});

test('a partial price is completed from the connection shown in model settings', async t => {
  const f = await fixture(t);
  await f.save('first', { currency: 'USD', inputPerMtok: 3 });
  const state: { agentGraph: unknown } = { agentGraph: null };
  wireProfileModels({ hostAuxiliaryModels: { ipc: {} }, get agentGraph() { return state.agentGraph; } } as never);
  t.after(() => { state.agentGraph = null; });
  const tools = f.open('first');
  assert.deepEqual(prices(await tools.quote()), []);
  state.agentGraph = { modelContext: { getSelectableCatalog: () => ({ providers: [{
    id: provider, source: 'user', auth: { method: 'api-key' }, models: { codex: [{ id: model, cost: { input: 1, output: 5 } }] },
  }] }) } };
  assert.deepEqual(prices(await tools.quote()), [[provider, 'user-override', 3, 5]]);
});

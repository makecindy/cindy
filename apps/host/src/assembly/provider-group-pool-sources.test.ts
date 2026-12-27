import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { beginAppSessionBoundary, commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.ts';
import { writeSubscriptionAccountCooling } from '../../../desktop/src/main/provider-group/coolingStore.ts';
import { poolParityUsage } from '../../../desktop/src/main/subscription-accounts/__tests__/poolSchedulingParity.ts';
import { apiKeyMemberForConnection, saveApiKeyPoolMembers } from '../../../desktop/src/main/subscription-accounts/apiKeyMembers.ts';
import { defaultPool, updatePool, writeAccountBindings } from '../../../desktop/src/main/subscription-accounts/store.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { DEFAULT_SUBSCRIPTION_ACCOUNT } from '../../../desktop/src/shared/subscriptionAccounts.ts';
import { resolveHostRegion } from '../profile-path.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { hostProviderGroupPoolSources } from './provider-group-pool-sources.ts';

async function fixture(t: TestContext) {
  const cleanup = lifoCleanup(t);
  const tmp = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pg-pool-sources-')));
  cleanup.after(() => fs.promises.rm(tmp, { recursive: true, force: true }));
  const profile = path.join(tmp, 'CindyHost', resolveHostRegion());
  fs.mkdirSync(profile, { recursive: true });
  configureAppDataDir(tmp);
  configureHostOwner({ userDataDir: profile, ownerId: `owner-${randomUUID()}` });
  cleanup.after(() => commitVolatileAppSession('signed-out', null, true));
  const ids = [`cindy-0123456789ab-${randomUUID()}`, `cindy-0123456789ab-${randomUUID()}`];
  await updatePool('openai', () => ({ ...defaultPool(), strategy: 'order',
    accounts: ids.map(id => ({ ...DEFAULT_SUBSCRIPTION_ACCOUNT, id })) }));
  return ids;
}

test('the Host assembly reads the saved pool, placement, persisted and in-memory cooling and the session owner through the real stores', async t => {
  const ids = await fixture(t);
  const signedOut = new Set<string>([ids[1]!]);
  let reads = 0;
  let dryRuns = 0;
  const summary = { version: 1 as const, accounts: 1, running: 0, totalRunning: 0, full: false, urgency: null, fiveHourTight: false, headroom: null };
  const sources = hostProviderGroupPoolSources({
    facts: async (provider, accountId) => ++reads && signedOut.has(accountId) ? { authenticated: false }
      : { authenticated: true, accountKey: accountId, usage: poolParityUsage(provider, { id: accountId }, Date.now()), models: ['gpt-6'] },
    legacyCanRun: () => true,
    held: () => false,
    holdGeneration: () => 0,
    allocator: () => ({ readSubscriptionPoolScheduling: async () => { dryRuns++; return summary; } }),
    memoryCooling: (_provider, accountId) => accountId === ids[0] ? { 'model:model-b': Date.now() + 60_000 } : undefined,
  });
  assert.equal(await sources.readSubscriptionPoolModelAvailability('openai', 'gpt-6'), true);
  assert.equal(await sources.readSubscriptionPoolModelAvailability('openai', 'model-b'), false);
  assert.equal(await sources.readSubscriptionPoolModelAvailability('anthropic', 'claude-sonnet-5'), null);
  assert.deepEqual(await sources.readSubscriptionPoolScheduling('openai', 'gpt-6'), summary);
  await writeSubscriptionAccountCooling({ openai: { [ids[0]!]: { '': Date.now() + 60_000 } } });
  assert.equal(await sources.readSubscriptionPoolModelAvailability('openai', 'gpt-6'), false);
  const release = beginAppSessionBoundary();
  assert.equal(await sources.readSubscriptionPoolModelAvailability('openai', 'gpt-6'), null);
  assert.equal(await sources.readSubscriptionPoolScheduling('openai', 'gpt-6'), null);
  release();
  commitVolatileAppSession('signed-out', null, true);
  const before = reads;
  const dryRunsBefore = dryRuns;
  assert.equal(await sources.readSubscriptionPoolModelAvailability('openai', 'gpt-6'), null);
  assert.equal(await sources.readSubscriptionPoolScheduling('openai', 'gpt-6'), null);
  assert.equal(reads, before);
  assert.equal(dryRuns, dryRunsBefore);
});

test('the Host assembly reads the bound reserve through the real binding store, the API-key members and the session owner', async t => {
  const ids = await fixture(t);
  const used = new Map<string, number>([[ids[0]!, 95], [ids[1]!, 10]]);
  let reads = 0;
  const hold = { held: false, generation: 0 };
  const sources = hostProviderGroupPoolSources({
    facts: async (provider, accountId) => {
      reads++;
      return { authenticated: true, accountKey: accountId, models: ['gpt-6'],
        usage: poolParityUsage(provider, { id: accountId, usedPercent: used.get(accountId) }, Date.now()) };
    },
    legacyCanRun: () => true,
    held: () => hold.held,
    holdGeneration: () => hold.generation,
  });
  const noop = () => {};
  await writeAccountBindings(['task:t1'], 'openai', ids[0]!, undefined, noop);
  await writeAccountBindings(['native:sdk-1'], 'openai', ids[1]!, undefined, noop);
  assert.equal(await sources.readBoundSubscriptionBelowReserve('openai', 't1', 'gpt-6', 10), true);
  assert.equal(await sources.readBoundSubscriptionBelowReserve('openai', 't1', 'chatgpt/gpt-6', 4), false);
  assert.equal(await sources.readBoundSubscriptionBelowReserve('openai', 'other', 'gpt-6', 10, 'sdk-1'), false);
  assert.equal(await sources.readBoundSubscriptionBelowReserve('openai', 'other', 'gpt-6', 10), undefined);
  assert.equal(await sources.readBoundSubscriptionBelowReserve('anthropic', 't1', 'claude-sonnet-5', 10), undefined);
  await saveApiKeyPoolMembers('openai', [{ connectionId: 'openai-key-fixture' }], noop);
  const key = apiKeyMemberForConnection('openai-key-fixture')!;
  await writeAccountBindings(['task:keyed'], 'openai', key.id, undefined, noop);
  const before = reads;
  assert.equal(await sources.readBoundSubscriptionBelowReserve('openai', 'keyed', 'gpt-6', 10), false);
  assert.equal(await sources.readBoundSubscriptionBelowReserve('openai-key-fixture', 't1', 'gpt-6', 10), false);
  assert.equal(reads, before);
  hold.held = true;
  assert.equal(await sources.readBoundSubscriptionBelowReserve('openai', 't1', 'gpt-6', 10), undefined);
  hold.held = false;
  const release = beginAppSessionBoundary();
  assert.equal(await sources.readBoundSubscriptionBelowReserve('openai', 't1', 'gpt-6', 10), undefined);
  release();
  assert.equal(await sources.readBoundSubscriptionBelowReserve('openai', 't1', 'gpt-6', 10), true);
  commitVolatileAppSession('signed-out', null, true);
  const afterSignOut = reads;
  assert.equal(await sources.readBoundSubscriptionBelowReserve('openai', 't1', 'gpt-6', 10), undefined);
  assert.equal(reads, afterSignOut);
});

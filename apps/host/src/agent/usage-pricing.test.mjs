import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createProviderCatalog } from './providers.mjs';
import { createHostUsagePricing } from './usage-pricing.ts';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostModelAccess } from './model-access.ts';
import { setCurrentDbClient, clearCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { resolveOwnerScopedSecretStorageKey } from '../../../desktop/src/main/secrets/providerSecretOwnerKey.ts';
import { providerSecretStorageKey } from '../../../desktop/src/shared/providerSecrets.ts';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.ts';

const profileWrites = new Map();
for (const name of ['mkdir', 'writeFile', 'rename', 'readFile', 'rm', 'lstat', 'stat']) {
  const original = fs.promises[name];
  fs.promises[name] = function (target, ...rest) {
    const result = original.call(this, target, ...rest);
    const file = String(target);
    for (const [root, pending] of profileWrites) {
      if (file.startsWith(root)) {
        pending.add(result);
        result.then(() => pending.delete(result), () => pending.delete(result));
      }
    }
    return result;
  };
}

async function settleProfile(root) {
  const pending = profileWrites.get(root);
  while (pending?.size) {
    await Promise.allSettled([...pending]);
    await new Promise(resolve => setImmediate(resolve));
  }
}

const PRICED = [{ id: 'claude-sonnet-4', currency: 'USD', inputCostPerToken: 0.000003, outputCostPerToken: 0.000015 }];

function setup(t, ownerId) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-pricing-'));
  profileWrites.set(profile, new Set());
  configureHostOwner({ userDataDir: profile, ownerId });
  const client = {};
  setCurrentDbClient(client, ownerId);
  const keyFile = path.join(profile, 'safe-storage', `${resolveOwnerScopedSecretStorageKey(providerSecretStorageKey('xd'))}.enc`);
  fs.mkdirSync(path.dirname(keyFile), { recursive: true });
  fs.writeFileSync(keyFile, 'encrypted-key-a');
  t.after(async () => {
    await settleProfile(profile);
    profileWrites.delete(profile);
    clearCurrentDbClient(client);
    fs.rmSync(profile, { recursive: true, force: true });
  });
  const pricing = () => createHostUsagePricing({
    profileDir: profile,
    modelAccessApiBaseUrl: () => 'https://model-access.example.test',
    onLedgerCurrencyChanged: () => {},
  });
  const rounds = [];
  const fed = [];
  let generation = 1;
  const catalog = (usagePricing, isProfileHeld) => createProviderCatalog({
    readProviders: async () => [],
    applyModels: () => {},
    readModels: () => [],
    fetchModels: async () => { const next = rounds.shift(); if (next instanceof Error) throw next; return next; },
    readOwner: () => ({ dataOwnerId: ownerId, generation, pending: false }),
    applyPricedModels: (models, owner) => { fed.push(models.length); usagePricing.replaceGatewayModelPricing(models, owner); },
    trackModelsSync: sync => usagePricing.trackGatewayModelPricingSync(sync),
    isProfileHeld,
  });
  const list = (listProviders, force = false) =>
    listProviders({ gateway: { endpoint: 'https://gateway.example.test', credential: 'key-a' }, ownerId, force });
  return { profile, keyFile, pricing, catalog, rounds, fed, list, cacheFile: path.join(profile, 'cache', 'model-pricing.json'),
    settle: () => settleProfile(profile),
    nextGeneration: () => { generation += 1; } };
}

test('a successful /models round feeds the Host prices; reads between rounds and a failed round keep them', async t => {
  const env = setup(t, 'pricing-owner-rounds');
  const usagePricing = env.pricing();
  const listProviders = env.catalog(usagePricing);
  env.rounds.push(PRICED);
  await env.list(listProviders);
  const first = await usagePricing.getGatewayModelPricing();
  assert.equal(first?.xd?.['claude-sonnet-4']?.inputPerMtok, 3);
  assert.equal(first?.xd?.['claude-sonnet-4']?.currency, 'USD');
  await env.settle();
  assert.ok(fs.existsSync(env.cacheFile), 'the price snapshot reaches the profile');
  const written = fs.readFileSync(env.cacheFile, 'utf8');
  const writtenAt = fs.statSync(env.cacheFile).mtimeMs;

  await env.list(listProviders);
  env.rounds.push(new Error('model access unavailable'));
  const failed = await env.list(listProviders, true);
  assert.equal(failed.error, 'Model access could not be refreshed. Try again.');
  assert.deepEqual(env.fed, [1], 'only the successful round feeds the prices');
  assert.deepEqual(await usagePricing.getGatewayModelPricing(), first);
  assert.equal(fs.readFileSync(env.cacheFile, 'utf8'), written);
  assert.equal(fs.statSync(env.cacheFile).mtimeMs, writtenAt);
});

test('a model response that arrives during a desktop hold leaves the pricing files unchanged', async t => {
  const env = setup(t, 'pricing-owner-held');
  const usagePricing = env.pricing();
  let held = false;
  const listProviders = env.catalog(usagePricing, () => held);
  const readFiles = () => [env.cacheFile, path.join(env.profile, 'cache', 'ledger-currency.json')]
    .map(file => fs.readFileSync(file));
  env.rounds.push(PRICED);
  await env.list(listProviders);
  await env.settle();
  const before = readFiles();

  let reply;
  env.rounds.push(new Promise(resolve => { reply = resolve; }));
  const refreshing = env.list(listProviders, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(env.rounds.length, 0, 'the refresh has started');
  held = true;
  reply([{ ...PRICED[0], currency: 'CNY', inputCostPerToken: 0.000009 }]);
  await refreshing;
  await env.settle();
  assert.deepEqual(env.fed, [1], 'the round never reaches the pricing writer');
  assert.deepEqual(readFiles(), before);

  held = false;
  env.rounds.push([{ ...PRICED[0], inputCostPerToken: 0.000006 }]);
  await env.list(listProviders);
  assert.deepEqual(env.fed, [1, 1], 'the next ordinary read refreshes');
  assert.equal((await usagePricing.getGatewayModelPricing())?.xd?.['claude-sonnet-4']?.inputPerMtok, 6);
});

test('a memory-only boundary reset clears the prices without rewriting the snapshot', async t => {
  const env = setup(t, 'pricing-owner-memory-reset');
  const usagePricing = env.pricing();
  env.rounds.push(PRICED);
  await env.list(env.catalog(usagePricing));
  await env.settle();
  assert.ok((await usagePricing.getGatewayModelPricing())?.xd, 'the account starts with its prices');
  const written = fs.readFileSync(env.cacheFile, 'utf8');

  usagePricing.replaceGatewayModelPricing([], 'pricing-owner-memory-reset', { persist: false });
  assert.deepEqual(await usagePricing.getGatewayModelPricing(), {}, 'the previous prices no longer answer');
  await env.settle();
  assert.equal(fs.readFileSync(env.cacheFile, 'utf8'), written, 'the profile snapshot is untouched');
});

test('a fresh Host process restores the price snapshot from its profile before any round', async t => {
  const env = setup(t, 'pricing-owner-restart');
  const before = env.pricing();
  env.rounds.push(PRICED);
  await env.list(env.catalog(before));
  const expected = await before.getGatewayModelPricing();
  await env.settle();
  assert.ok(fs.existsSync(env.cacheFile), 'the price snapshot reaches the profile');

  const after = env.pricing();
  await after.prewarmModelPricing();
  assert.deepEqual(await after.getGatewayModelPricing(), expected);
  assert.equal(await after.getGatewayAccountCurrency('pricing-owner-restart'), 'USD');
});

test('an account boundary clears the prices, and a replaced key file retires the cached snapshot', async t => {
  const env = setup(t, 'pricing-owner-boundary');
  const usagePricing = env.pricing();
  const listProviders = env.catalog(usagePricing);
  env.rounds.push(PRICED);
  await env.list(listProviders);
  assert.ok((await usagePricing.getGatewayModelPricing())?.xd);

  await env.settle();
  assert.ok(fs.existsSync(env.cacheFile), 'the price snapshot reaches the profile');
  fs.rmSync(env.keyFile);
  fs.writeFileSync(env.keyFile, 'encrypted-key-b, rotated');
  assert.equal(await env.pricing().getGatewayModelPricing(), null);

  env.nextGeneration();
  env.rounds.push(new Error('the new account has not loaded yet'));
  await env.list(listProviders);
  assert.deepEqual(env.fed, [1, 0], 'the boundary feeds an empty list');
  assert.deepEqual(await usagePricing.getGatewayModelPricing(), {});
});

for (const state of ['failed', 'disabled']) {
  test(`credentials ${state}: the last prices stop answering, and come back with the /models round after ok`, async t => {
    const env = setup(t, `pricing-owner-${state}`);
    const usagePricing = env.pricing();
    const listProviders = env.catalog(usagePricing);
    const endpoint = 'https://gateway.example.test';
    let key = 'fixture-key-a';
    let writable = true;
    let respond = () => ({ endpoint, apiKey: key });
    const access = createHostModelAccess({ ownerId: `pricing-owner-${state}`, region: 'global',
      readKey: () => key, writeKey: value => { if (!writable) return false; key = value; return true; },
      request: async () => respond(),
      publish: status => listProviders.noteCredentialStatus(status),
      onKeyChanged: () => {}, isProfileHeld: () => false, profileHoldGeneration: () => 0,
    });
    t.after(() => access.close());
    assert.equal((await access.start()).state, 'ok');
    env.rounds.push(PRICED);
    await env.list(listProviders);
    const priced = await usagePricing.getGatewayModelPricing();
    assert.equal(priced?.xd?.['claude-sonnet-4']?.inputPerMtok, 3);

    if (state === 'failed') {
      writable = false;
      respond = () => ({ endpoint, apiKey: 'fixture-key-b' });
    } else {
      respond = () => { throw Object.assign(new Error('model access disabled'), { code: 'MODEL_ACCESS_DISABLED', statusCode: 503 }); };
    }
    assert.equal((await access.sync.retry()).state, state);
    assert.deepEqual(await usagePricing.getGatewayModelPricing(), {}, 'the failed account\'s prices are gone');
    env.rounds.push(PRICED);
    await env.list(listProviders, true);
    assert.equal(env.rounds.length, 1, 'no /models round while the credentials are held');
    assert.deepEqual(await usagePricing.getGatewayModelPricing(), {});

    writable = true;
    respond = () => ({ endpoint, apiKey: key });
    assert.equal((await access.sync.retry()).state, 'ok');
    assert.deepEqual(await usagePricing.getGatewayModelPricing(), {}, 'ok alone restores no price');
    await env.list(listProviders);
    assert.equal(env.rounds.length, 0, 'the read after ok ran a /models round');
    assert.deepEqual(await usagePricing.getGatewayModelPricing(), priced);
  });
}

function logOut() {
  clearCurrentDbClient();
  commitVolatileAppSession('signed-out', null, true);
}
function logIn(env, ownerId) {
  configureHostOwner({ userDataDir: env.profile, ownerId });
  env.client = {};
  setCurrentDbClient(env.client, ownerId);
}
async function pricedThenLoggedOut(t, ownerId) {
  const env = setup(t, ownerId);
  const usagePricing = env.pricing();
  env.rounds.push(PRICED);
  await env.list(env.catalog(usagePricing));
  const priced = await usagePricing.getGatewayModelPricing();
  assert.equal(priced?.xd?.['claude-sonnet-4']?.inputPerMtok, 3);
  await env.settle();
  logOut();
  t.after(() => clearCurrentDbClient());
  return { env, usagePricing, priced };
}

test('after a logout the Host answers no price, not the last account\'s', async t => {
  const { usagePricing } = await pricedThenLoggedOut(t, 'pricing-owner-logout');
  assert.equal(await usagePricing.getGatewayModelPricing(), null);
});

test('the same account signing in again gets its prices back at once (its key file unchanged)', async t => {
  const { env, usagePricing, priced } = await pricedThenLoggedOut(t, 'pricing-owner-relogin');
  logIn(env, 'pricing-owner-relogin');
  assert.deepEqual(await usagePricing.getGatewayModelPricing(), priced, 'from memory');
  assert.deepEqual(await env.pricing().getGatewayModelPricing(), priced, 'and from the snapshot, which the logout left as it was');
});

test('another account signing in after a logout cannot read the previous account\'s prices', async t => {
  const { env, usagePricing } = await pricedThenLoggedOut(t, 'pricing-owner-before-switch');
  logIn(env, 'pricing-owner-after-switch');
  assert.equal(await usagePricing.getGatewayModelPricing(), null, 'from memory');
  assert.equal(await env.pricing().getGatewayModelPricing(), null, 'or from the snapshot');
});

test('notifies Host reference pricing listeners when the active ledger currency changes', async t => {
  const env = setup(t, 'pricing-owner-currency-change');
  let currencyChanges = 0;
  const usagePricing = createHostUsagePricing({
    profileDir: env.profile,
    modelAccessApiBaseUrl: () => 'https://model-access.example.test',
    onLedgerCurrencyChanged: () => { currencyChanges += 1; },
  });
  const listProviders = env.catalog(usagePricing);
  env.rounds.push(PRICED);
  await env.list(listProviders);
  assert.equal(currencyChanges, 0);

  env.rounds.push([{ id: 'claude-sonnet-4', currency: 'CNY', inputCostPerToken: 0.00002, outputCostPerToken: 0.0001 }]);
  await env.list(listProviders, true);
  assert.equal(currencyChanges, 1);

  env.rounds.push([{ id: 'claude-sonnet-4', currency: 'CNY', inputCostPerToken: 0.00002, outputCostPerToken: 0.0001 }]);
  await env.list(listProviders, true);
  assert.equal(currencyChanges, 1);
});

test('drain finishes in-flight pricing and currency writes and blocks further writes until reopened', async t => {
  const env = setup(t, 'pricing-owner-shutdown-drain');
  const usagePricing = env.pricing();
  const currencyFile = path.join(env.profile, 'cache', 'ledger-currency.json');

  const originalWriteFile = fs.promises.writeFile;
  let releaseFirstWrite;
  let firstWriteStarted;
  const firstWriteEntered = new Promise(resolve => { firstWriteStarted = resolve; });
  let blockedFirst = false;
  fs.promises.writeFile = async function (target, ...rest) {
    if (!blockedFirst && String(target) === env.cacheFile) {
      blockedFirst = true;
      firstWriteStarted();
      await new Promise(resolve => { releaseFirstWrite = resolve; });
    }
    return originalWriteFile.call(this, target, ...rest);
  };
  t.after(() => { fs.promises.writeFile = originalWriteFile; });

  usagePricing.replaceGatewayModelPricing(PRICED, 'pricing-owner-shutdown-drain');
  await firstWriteEntered;

  let drained = false;
  const draining = usagePricing.drain().then(() => { drained = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drained, false, 'drain waits for the in-flight pricing write to finish');

  releaseFirstWrite();
  await draining;
  assert.equal(drained, true);
  assert.ok(fs.existsSync(env.cacheFile), 'the in-flight pricing write completed before drain resolved');
  assert.ok(fs.existsSync(currencyFile), 'the in-flight currency write completed before drain resolved');

  const pricingSnapshot = fs.readFileSync(env.cacheFile, 'utf8');
  const currencySnapshot = fs.readFileSync(currencyFile, 'utf8');

  usagePricing.replaceGatewayModelPricing(
    [{ id: 'claude-sonnet-4', currency: 'CNY', inputCostPerToken: 0.00002, outputCostPerToken: 0.0001 }],
    'pricing-owner-shutdown-drain',
  );
  await usagePricing.prewarmModelPricing();
  await env.settle();
  assert.equal(fs.readFileSync(env.cacheFile, 'utf8'), pricingSnapshot);
  assert.equal(fs.readFileSync(currencyFile, 'utf8'), currencySnapshot);
});

test('drain persists an accepted currency write that is still reading the previous file', async t => {
  const env = setup(t, 'pricing-owner-drain-read');
  const currencyFile = path.join(env.profile, 'cache', 'ledger-currency.json');
  fs.mkdirSync(path.dirname(currencyFile), { recursive: true });
  fs.writeFileSync(currencyFile, JSON.stringify({ version: 1, entries: { 'pricing-owner-other': 'CNY' } }));
  const usagePricing = env.pricing();

  const originalReadFile = fs.promises.readFile;
  let releaseRead;
  let readStarted;
  const readEntered = new Promise(resolve => { readStarted = resolve; });
  t.mock.method(fs.promises, 'readFile', async function (target, ...rest) {
    if (!releaseRead && String(target) === currencyFile) {
      const released = new Promise(resolve => { releaseRead = resolve; });
      readStarted();
      await released;
    }
    return originalReadFile.call(this, target, ...rest);
  });

  usagePricing.replaceGatewayModelPricing(PRICED, 'pricing-owner-drain-read');
  await readEntered;
  const draining = usagePricing.drain();
  usagePricing.replaceGatewayModelPricing(
    [{ ...PRICED[0], currency: 'CNY' }],
    'pricing-owner-drain-read',
  );
  releaseRead();
  await draining;

  const persisted = fs.readFileSync(currencyFile, 'utf8');
  assert.deepEqual(JSON.parse(persisted).entries, {
    'pricing-owner-other': 'CNY',
    'pricing-owner-drain-read': 'USD',
  });
  await env.settle();
  assert.equal(fs.readFileSync(currencyFile, 'utf8'), persisted);
});

test('drain persists the latest accepted prices queued behind an in-flight write', async t => {
  const env = setup(t, 'pricing-owner-drain-queue');
  const usagePricing = env.pricing();

  const originalWriteFile = fs.promises.writeFile;
  let releaseWrite;
  let writeStarted;
  const writeEntered = new Promise(resolve => { writeStarted = resolve; });
  t.mock.method(fs.promises, 'writeFile', async function (target, ...rest) {
    if (!releaseWrite && String(target) === env.cacheFile) {
      const released = new Promise(resolve => { releaseWrite = resolve; });
      writeStarted();
      await released;
    }
    return originalWriteFile.call(this, target, ...rest);
  });
  const priced = inputCostPerToken => [{ ...PRICED[0], inputCostPerToken }];
  const persistedInput = () =>
    JSON.parse(fs.readFileSync(env.cacheFile, 'utf8')).pricing.xd['claude-sonnet-4'].inputPerMtok;

  usagePricing.replaceGatewayModelPricing(priced(0.000003), 'pricing-owner-drain-queue');
  await writeEntered;
  usagePricing.replaceGatewayModelPricing(priced(0.000004), 'pricing-owner-drain-queue');
  const draining = usagePricing.drain();
  usagePricing.replaceGatewayModelPricing(priced(0.000005), 'pricing-owner-drain-queue');
  releaseWrite();
  await draining;

  assert.equal(persistedInput(), 4);
  await env.settle();
  assert.equal(persistedInput(), 4);
});

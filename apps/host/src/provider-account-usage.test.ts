import './boot-settings.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { configureUserDataDir } from '../../desktop/src/main/userDataPath.js';
import { commitVolatileAppSession } from '../../desktop/src/main/appSessionState.js';
import { flushMainLogSync, getCurrentMainLogPath, initLogger } from '../../desktop/src/main/logger.js';
import { createIpcError } from '../../desktop/src/shared/ipc-errors.js';
import { subscriptionPoolQuotaIpcBindings } from './ipc-bindings/subscription-pool-quota.js';
import { readHostProviderAccountUsage } from './provider-account-usage.js';

test('Host quota fallbacks report only controlled diagnostics and suppress repeated failures', async t => {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-diagnostics-'));
  process.once('exit', () => fs.rmSync(logDir, { recursive: true, force: true }));
  configureUserDataDir(logDir);
  initLogger({ logDir, isPackaged: true, level: 'warn' });
  commitVolatileAppSession('cloud', 'quota-fixture', true);
  t.after(() => commitVolatileAppSession('signed-out', null, true));
  const list = async () => { throw Object.assign(new Error('private-fixture-detail'), { code: 'private-fixture-code' }); };
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await readHostProviderAccountUsage(list, null, assert.fail, 'private-fixture-provider');
    assert.deepEqual(result.accounts, []);
  }
  const timeout = async () => { throw Object.assign(new Error('private-fixture-timeout'), { code: 'ETIMEDOUT' }); };
  await readHostProviderAccountUsage(timeout, null, assert.fail, 'private-fixture-provider');
  const denied = createIpcError('PERMISSION_DENIED', 'private-fixture-denied');
  let failure: unknown = Object.assign(new TypeError('private-fixture-detail'), { code: 'private-fixture-code' });
  const bindings = subscriptionPoolQuotaIpcBindings({ subscriptionPoolQuota: {
    isOwnerBoundaryPending: () => false, isOwnerCurrent: () => true, readUsage: async () => null,
    readProviderAccountUsage: async () => { throw failure; },
  } });
  const read = async () => bindings['maker:provider-account-usage']([{ providerId: 'private-fixture-provider' }], {
    caller: 'local', owner: { dataOwnerId: 'quota-fixture', ownerGeneration: 1 }, signal: new AbortController().signal,
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(read, { code: 'SUBSCRIPTION_ACCOUNT_FAILED', message: '[SUBSCRIPTION_ACCOUNT_FAILED] Could not read subscription accounts' });
  }
  failure = denied;
  await assert.rejects(read, error => error === denied);
  flushMainLogSync({ enterSyncMode: true });
  const lines = fs.readFileSync(getCurrentMainLogPath(), 'utf8').split('\n').filter(line => line.includes('quota collection failed'));
  assert.equal(lines.length, 3);
  assert.match(lines[0], /providers.*COLLECTION_FAILED/);
  assert.match(lines[1], /providers.*ETIMEDOUT/);
  assert.match(lines[2], /binding.*TYPE_ERROR/);
  assert.doesNotMatch(lines.join('\n'), /private-fixture/);
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { flushMainLogSync, getCurrentMainLogPath, initLogger } from '../../../desktop/src/main/logger.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createCredentialStore } from '../credentials/store.mjs';
import { createHostPluginSecrets } from './secrets.js';

test('plugin credential logs name an unavailable encryption service without connection ids or paths', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-plugin-secret-logs-'));
  const ownerId = 'fixture-owner';
  const connectionId = '7b9e4f10-3c62-4d8a-a5f7-1e0d9c8b7a65';
  const token = 'token-sensitive-value';
  const previousLevel = process.env.LOG_LEVEL;
  delete process.env.LOG_LEVEL;
  const openLog = t.mock.method(fs, 'createWriteStream');
  initLogger({ logDir: path.join(root, 'logs'), isPackaged: true, level: 'warn', version: 'plugin-secret-logs-fixture' });
  if (previousLevel !== undefined) process.env.LOG_LEVEL = previousLevel;
  const logStreams = openLog.mock.calls.map((call) => call.result as fs.WriteStream);
  openLog.mock.restore();
  flushMainLogSync({ enterSyncMode: true });
  configureHostOwner({ userDataDir: root, ownerId });
  t.after(async () => {
    configureHostOwner({ userDataDir: root, ownerId: null });
    await Promise.all(logStreams.map((stream) => new Promise<void>((resolve) => {
      if (stream.closed) resolve();
      else stream.once('close', () => resolve()).end();
    })));
  });
  process.once('exit', () => {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== 'EBUSY' && code !== 'EPERM') throw error;
    }
  });
  const credentials = await createCredentialStore({
    userDataDir: root, platform: 'win32', electronBinary: 'test-electron',
    run: () => ({ status: 1, stdout: '' }),
  } as Parameters<typeof createCredentialStore>[0]);
  const secret = createHostPluginSecrets(root, ownerId, credentials);

  assert.equal(logStreams.length, 2);
  assert.equal(secret.storeGhostSecret('demo', `gitlab-token-${connectionId}`, token), false);

  const [, logged] = fs.readFileSync(getCurrentMainLogPath(), 'utf8').split('store ghost secret failed');
  assert.ok(logged);
  for (const expected of ["'demo'", "'gitlab-token'", "'write'", "'CREDENTIAL_STORE_UNAVAILABLE'"]) assert.ok(logged.includes(expected), expected);
  for (const sensitive of [connectionId, token, root]) assert.equal(logged.includes(sensitive), false);
});

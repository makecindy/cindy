import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createOwnerScopedImSecretStore } from '../../../../desktop/src/main/im/ownerScopedSecretStore.js';
import { createPreparedLinuxCredentialStore } from '../../credentials/store.mjs';
import { readRegionalIMessageConfig } from '../im-teammate-sources.js';

test('regional live separates absent, unreadable and invalid iMessage configuration without repairing it', async t => {
  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'regional-live-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const disk = await createPreparedLinuxCredentialStore({ userDataDir: root, keyPromise: Promise.resolve(randomBytes(16)) });
  let readable = true;
  const store = createOwnerScopedImSecretStore({
    userDataDir: () => root, ownerStorageKey: () => 'original', readOnlyRecovery: true,
    isAvailable: () => readable, encrypt: value => disk.encrypt(value), decrypt: value => disk.decrypt(value),
  });
  const key = 'bluebubbles-config';
  const read = () => readRegionalIMessageConfig(store.secrets, key);
  assert.throws(read, /BLUEBUBBLES_CONFIG_MISSING/);
  assert.throws(() => readRegionalIMessageConfig({}, key), /BLUEBUBBLES_SECRET_UNAVAILABLE/);
  assert.ok(store.secrets.write(key, 'invalid'));
  const before = store.revision(key);
  assert.throws(read, /BLUEBUBBLES_INVALID_CONFIG/);
  readable = false;
  assert.throws(read, /BLUEBUBBLES_SECRET_UNAVAILABLE/);
  assert.equal(store.revision(key), before);
});

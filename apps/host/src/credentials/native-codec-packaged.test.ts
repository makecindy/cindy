import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('a Host that ships inside the Mac app points to Cindy instead of starting a missing helper', async t => {
  Object.assign(globalThis, { __CINDY_HOST_RELEASE__: { platform: process.platform, arch: process.arch,
    modules: process.versions.modules, region: 'global', version: '1.2.3' } });
  const { createCredentialStore } = await import('./store.mjs');
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-embedded-host-'));
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));
  const session = path.join(userDataDir, 'safe-storage', 'session.enc');
  fs.mkdirSync(path.dirname(session));
  fs.writeFileSync(session, 'sealed sign-in');
  const run = t.mock.fn();
  const options = { userDataDir, platform: 'darwin', electronBinary: '/fixture/electron', run };
  await assert.rejects(createCredentialStore(options), error => {
    assert.match((error as Error).message, /Open Cindy/);
    return (error as NodeJS.ErrnoException).code === 'CREDENTIAL_STORE_UNAVAILABLE';
  });
  assert.equal(run.mock.callCount(), 0);
  assert.equal(fs.readFileSync(session, 'utf8'), 'sealed sign-in');
});

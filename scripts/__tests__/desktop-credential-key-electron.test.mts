import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const localRequire = createRequire(import.meta.url);
const requested = process.env.CINDY_REAL_KEYCHAIN_CHECK === '1';
const disposableMac = process.platform === 'darwin' && process.env.GITHUB_ACTIONS === 'true'
  && process.env.RUNNER_ENVIRONMENT === 'github-hosted';

const probe = `
const fs = require('node:fs');
const { app, safeStorage } = require('electron');
const input = JSON.parse(process.env.CINDY_KEYCHAIN_PROBE);
require(input.tsx);
const { desktopCredentialKey } = require(input.credentialKey);
app.setPath('userData', input.userData);
if (app.dock) app.dock.hide();
const checks = [];
let created = 0;
async function run() {
  const credential = desktopCredentialKey(app.getName(), async () => {
    created += 1;
    await app.whenReady();
    safeStorage.isEncryptionAvailable();
  });
  const note = check => { checks.push(check); };
  const first = await credential.readOrCreate(note);
  const again = credential.read(note);
  const sealed = safeStorage.encryptString(input.text).toString('base64');
  const { decryptOsCryptBytes, MAC_OS_CRYPT_PREFIX } = await import(input.osCrypt);
  const open = key => decryptOsCryptBytes(sealed, key, MAC_OS_CRYPT_PREFIX).toString('utf8');
  return { appName: app.getName(), created, checks, opened: [open(first), open(again)] };
}
run().then(result => ({ result }), error => ({ error: String(error && error.stack || error), created, checks })).then(outcome => {
  fs.writeFileSync(input.receipt, JSON.stringify(outcome));
  app.exit(outcome.error ? 1 : 0);
});
`;

test('真实 Electron 加密的内容，能用桌面从钥匙串读出的密钥解开', {
  skip: requested ? false : 'only runs on a disposable GitHub-hosted Mac',
}, (t) => {
  assert.ok(disposableMac, 'refusing to touch a keychain outside a disposable GitHub-hosted Mac');
  const electron = localRequire('electron') as unknown as string;
  assert.ok(fs.existsSync(electron), 'the Electron binary must be installed');

  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-credential-key-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const appName = `Cindy Check ${randomUUID().slice(0, 8)}`;
  const text = `stand-in sign-in ${randomUUID()}`;
  const receipt = path.join(root, 'receipt.json');
  const appDir = path.join(root, 'app');
  fs.mkdirSync(appDir);
  fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({ name: 'cindy-credential-key-check', productName: appName, version: '1.0.0', main: 'main.cjs' }));
  fs.writeFileSync(path.join(appDir, 'main.cjs'), probe);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CINDY_KEYCHAIN_PROBE: JSON.stringify({
      tsx: localRequire.resolve('tsx/cjs'),
      credentialKey: path.join(repoRoot, 'apps/desktop/src/main/desktopCredentialKey.ts'),
      osCrypt: pathToFileURL(path.join(repoRoot, 'apps/host/src/credentials/oscrypt.mjs')).href,
      userData: path.join(root, 'user-data'),
      receipt, text,
    }),
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const run = spawnSync(electron, [appDir], { env, encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL' });
  assert.ok(fs.existsSync(receipt), `Electron left no result (status ${run.status}, signal ${run.signal}): ${run.stderr}`);
  assert.deepEqual(JSON.parse(fs.readFileSync(receipt, 'utf8')), {
    result: { appName, created: 1, checks: [], opened: [text, text] },
  });
  assert.equal(run.status, 0, run.stderr);
});

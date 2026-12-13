import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AdmissionError, isHostProfileAdopted } from '@cindy/maker-core/handover-gate';
import { authenticateCutoverClient, attachAdoptedDesktop, authenticatedClientSingleton } from '../../../desktop/src/main/host-cutover-launch.js';
import { listenForCutoverClient } from './production-cutover.js';

test('only the current Host holding this physical profile authorizes the separate client singleton', async t => {
  const profile = realpathSync(mkdtempSync(join(tmpdir(), 'cutover-client-')));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const token = randomUUID();
  const tokenFile = join(profile, 'host-api-token');
  writeFileSync(tokenFile, token, { mode: 0o600 });
  const endpoint = { instanceId: randomUUID(), baseUrl: 'http://127.0.0.1:1234', pid: process.pid };
  let held = true;
  let barrierHeld = true;
  let released = 0;
  const close = await listenForCutoverClient({
    profile, assertCurrent() { assert.ok(held); }, release() { held = false; },
  }, endpoint, token, async directory => {
    assert.equal(directory, profile);
    return { assertCurrent() { assert.ok(barrierHeld); }, async release() { released++; } };
  });
  try {
    writeFileSync(join(profile, 'host-endpoint.json'), JSON.stringify(endpoint));
    const env: NodeJS.ProcessEnv = {};
    await attachAdoptedDesktop(profile, env);
    assert.equal(authenticatedClientSingleton(profile, env), join(profile, 'host-client-singleton'));
    assert.equal(env.CINDY_HOST_INSTANCE, endpoint.instanceId);
    assert.equal(env.CINDY_HOST_API, endpoint.baseUrl);
    assert.throws(() => authenticatedClientSingleton(tmpdir(), env));
    assert.throws(() => authenticatedClientSingleton(profile, {}));
    await assert.rejects(authenticateCutoverClient(profile, { ...endpoint, pid: endpoint.pid + 1 }));
    writeFileSync(tokenFile, randomUUID());
    await assert.rejects(authenticateCutoverClient(profile, endpoint));
    writeFileSync(tokenFile, token);
    barrierHeld = false;
    await assert.rejects(authenticateCutoverClient(profile, endpoint));
    barrierHeld = true;
    held = false;
    await assert.rejects(authenticateCutoverClient(profile, endpoint));
  } finally { close(); }
  assert.equal(released, 1);
  await assert.rejects(authenticateCutoverClient(profile, endpoint));
});

test('vanished post-handshake profile and unreadable directory raise AdmissionError', async t => {
  const profile = realpathSync(mkdtempSync(join(tmpdir(), 'cutover-vanish-')));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const token = randomUUID();
  writeFileSync(join(profile, 'host-api-token'), token, { mode: 0o600 });
  const endpoint = { instanceId: randomUUID(), baseUrl: 'http://127.0.0.1:1234', pid: process.pid };
  const close = await listenForCutoverClient({
    profile, assertCurrent() {}, release() {},
  }, endpoint, token, async () => ({ assertCurrent() {}, async release() {} }));
  const env: NodeJS.ProcessEnv = {};
  try {
    writeFileSync(join(profile, 'host-endpoint.json'), JSON.stringify(endpoint));
    await attachAdoptedDesktop(profile, env);
  } finally { close(); }
  rmSync(profile, { recursive: true, force: true });
  assert.throws(
    () => authenticatedClientSingleton(profile, env),
    (error: unknown) => error instanceof AdmissionError && error.code === 'HANDOVER_UNVERIFIED',
  );
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const locked = realpathSync(mkdtempSync(join(tmpdir(), 'cutover-eacces-')));
    t.after(() => {
      try { chmodSync(locked, 0o700); } catch {}
      rmSync(locked, { recursive: true, force: true });
    });
    chmodSync(locked, 0o000);
    assert.equal(isHostProfileAdopted(locked), true);
    await assert.rejects(
      attachAdoptedDesktop(locked, {}),
      (error: unknown) => error instanceof AdmissionError && error.code === 'HANDOVER_UNVERIFIED',
    );
  }
});

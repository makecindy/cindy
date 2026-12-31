import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { controlRequest, requestHostStop } from '../control.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { awaitCondition, dedicatedHostProfile, launchUnsupervisedRealHost, prepareLocalProfileSession, waitForRuntimeState } from '../test-support/workspace-maintenance-real-host-fixture.js';

const observed = ['provider-group-real-host', 'provider-share-switched-on'].map(name => fileURLToPath(new URL(`../test-support/${name}-loader.ts`, import.meta.url)));

test('the real Host closes the provider group while the account is still signed in, then exits cleanly', { timeout: 240_000 }, async context => {
  const t = lifoCleanup(context);
  const root = realpathSync.native(await mkdtemp(path.join(os.tmpdir(), 'cindy-group-shutdown-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const profile = dedicatedHostProfile(root, 'app-data');
  await mkdir(profile, { recursive: true, mode: 0o700 });
  await prepareLocalProfileSession(profile);
  const file = path.join(root, 'steps.jsonl');
  const steps = () => existsSync(file) ? readFileSync(file, 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line) as { step: string; mode: string }) : [];
  const windowSpki = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const host = await launchUnsupervisedRealHost({ t, profileDir: profile, windowSpki, preload: observed, env: { CINDY_TEST_GROUP_STEPS: file } });
  await waitForRuntimeState(profile, host.endpoint.instanceId, ['ready'], 150_000);
  const state = await controlRequest(profile, host.endpoint, '/api/auth/state', {}) as { mode: string };
  assert.equal(state.mode, 'local', host.getLogs());

  host.child.send({ type: 'cindy-test-group-ready' });
  assert.ok(await awaitCondition(() => steps().length > 0), host.getLogs());
  await requestHostStop(profile);
  const [code, signal] = await host.exited;
  context.diagnostic(host.getLogs().slice(-1500));
  assert.deepEqual([code, signal], [0, null], host.getLogs());
  assert.deepEqual(steps(), [
    { step: 'group ready', mode: 'local' },
    { step: 'group retired', mode: 'local' },
    { step: 'group closed', mode: 'local' },
  ]);
});

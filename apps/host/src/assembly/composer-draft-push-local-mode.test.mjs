import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { COMPOSER_DRAFT_CHANGED_CHANNEL } from '@cindy/device-link';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { LOCAL_PROFILE_DATA_OWNER_ID } from '../../../desktop/src/main/profile/profileRegistryModel.ts';
import { controlRequest, readHostProcessStatus } from '../control.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import {
  connectRealHostClient,
  dedicatedHostProfile,
  launchUnsupervisedRealHost,
  prepareLocalProfileSession,
} from '../test-support/workspace-maintenance-real-host-fixture.ts';

const mutate = 'maker:composer-draft:mutate';
const draftPush = event => event.type === 'plugin_push' && event.channel === COMPOSER_DRAFT_CHANGED_CHANNEL;

async function until(read, label, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let value = null;
    try { value = await read(); } catch { value = null; }
    if (value) return value;
    if (Date.now() > deadline) assert.fail(`Timed out waiting for ${label}`);
    // real-wait: poll the real Host child process state until it reports ready.
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

async function openWindow(baseUrl, token, instanceId, owner) {
  const events = [];
  const ready = Promise.withResolvers();
  const firstDraft = Promise.withResolvers();
  const stream = startHostEventStream({
    open: (query, signal) => fetch(baseUrl + '/events' + query, {
      headers: {
        authorization: 'Bearer ' + token,
        'x-cindy-host-instance': instanceId,
        'x-cindy-model-connection': randomUUID(),
        'x-cindy-host-owner': owner.dataOwnerId,
        'x-cindy-host-owner-generation': String(owner.ownerGeneration),
      },
      signal,
    }),
    onError: ready.reject,
    onEvent(event) {
      events.push(event);
      if (draftPush(event)) firstDraft.resolve();
    },
    onState(state) {
      if (state.status === 'connected') ready.resolve();
    },
  });
  await ready.promise;
  return { stream, events, firstDraft: firstDraft.promise };
}

test('the real local-mode Host entry pushes a draft edit to every open window', { timeout: 240_000 }, async t => {
  t = lifoCleanup(t);
  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'cindy-local-draft-push-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const profile = dedicatedHostProfile(root, 'app-data');
  await mkdir(profile, { recursive: true, mode: 0o700 });
  await prepareLocalProfileSession(profile);

  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const host = await launchUnsupervisedRealHost({ t, profileDir: profile, windowSpki: spki });
  await until(async () => {
    const current = await readHostProcessStatus(profile);
    return current.running === true && current.runtime?.state === 'ready' ? current : null;
  }, 'the local Host runtime', 150_000);
  const state = await controlRequest(profile, host.endpoint, '/api/auth/state', {});
  assert.equal(state.mode, 'local', host.getLogs());
  assert.equal(state.dataOwnerId, LOCAL_PROFILE_DATA_OWNER_ID, host.getLogs());
  const owner = { dataOwnerId: state.dataOwnerId, ownerGeneration: state.ownerGeneration };
  const token = (await readFile(path.join(profile, 'host-api-token'), 'utf8')).trim();

  const window = await connectRealHostClient({
    t,
    profileDir: profile,
    baseUrl: host.endpoint.baseUrl,
    instanceId: host.endpoint.instanceId,
    privateKey,
    owner,
    pickDialog: async () => ({ canceled: true, filePaths: [] }),
  });
  const observers = await Promise.all([0, 1].map(() =>
    openWindow(host.endpoint.baseUrl, token, host.endpoint.instanceId, owner)));
  t.after(() => { for (const observer of observers) observer.stream.stop(); });

  const reply = await window.invoke(mutate, [
    { op: 'setText', sessionKey: 'test-session', text: 'typed in window A', baseRevision: 0, updatedAt: Date.now() },
  ]);
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.equal(reply.body.result?.applied, true);
  await Promise.race([
    Promise.all(observers.map(observer => observer.firstDraft)),
    // real-wait: bound the wait for the real Host child to deliver the draft push event.
    new Promise((_, reject) => setTimeout(() => reject(new Error('Draft push did not arrive: ' + host.getLogs())), 10_000)),
  ]);
  for (const observer of observers) {
    const delivered = observer.events.filter(draftPush);
    assert.equal(delivered.length, 1);
    assert.deepEqual(delivered[0].ownerStamp, owner);
    assert.equal(delivered[0].payload.op, 'setText');
    assert.equal(delivered[0].payload.sessionKey, 'test-session');
    assert.equal(delivered[0].payload.draft.text, 'typed in window A');
  }
});

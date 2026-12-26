import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { HOST_IPC_ENTRIES, findHostIpcEntry, hostIpcFingerprint, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { makerModelSettingsIpcBindings } from '../ipc-bindings/maker-model-settings.js';
import { createHostServer } from '../server.mjs';
import { createHostService } from '../service.mjs';
import { createInputQueue } from './input-queue.mjs';
import { createHostWriteAdmission, runHostRequest } from './profile-hold.js';
import { bindHostProfileServices } from './profile-services.js';

const CHANNEL = 'maker:provider:remote-access:set';
const HELD = 'desktop owns the profile';
const interrupted = { code: 'PRECONDITION_FAILED', reason: 'HOST_REQUEST_INTERRUPTED' };

function profile(t: TestContext) {
  const queue = createInputQueue({ getMaker: () => null, hub: { publish() {} } });
  t.after(() => queue.dispose());
  return {
    queue,
    ...createHostWriteAdmission(queue.profileHoldReason, () => false),
    hold: () => queue.holdForDesktop(HELD),
    async cycle() {
      queue.holdForDesktop(HELD);
      assert.equal(await queue.releaseDesktopHold(), true);
      assert.equal(queue.profileHoldReason(), null);
    },
  };
}

function signIn(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-profile-hold-'));
  configureUserDataDir(dir);
  commitVolatileAppSession('cloud', 'owner-1', true);
  t.after(() => {
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function pause() {
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  return { entered: entered.promise, resume: () => resume.resolve(), async wait() { entered.resolve(); await resume.promise; } };
}

test('a request that waited across a whole hold cannot write, while a new request can', async t => {
  const p = profile(t), gate = pause();
  const old = runHostRequest(async () => {
    p.assertWritable();
    await gate.wait();
    assert.partialDeepStrictEqual(p.reason(), interrupted);
    p.assertWritable();
  });
  const refused = assert.rejects(old, interrupted);
  await gate.entered;
  await p.cycle();
  await runHostRequest(() => p.assertWritable());
  p.assertWritable();
  gate.resume();
  await refused;
});

test('an active hold keeps its own refusal, and a request that starts during it can write after release', async t => {
  const p = profile(t), before = pause(), during = pause();
  const old = runHostRequest(async () => { await before.wait(); return p.reason(); });
  await before.entered;
  p.hold();
  before.resume();
  assert.equal(await old, HELD);
  const late = runHostRequest(async () => { await during.wait(); p.assertWritable(); });
  await during.entered;
  await p.cycle();
  during.resume();
  await late;
});

test('a nested entry keeps the outer request, and work left running after the reply is no longer that request', async t => {
  const p = profile(t), nested = pause(), background = pause();
  let left: Promise<void> | undefined;
  const old = runHostRequest(async () => {
    left = (async () => { await background.wait(); p.assertWritable(); await runHostRequest(() => p.assertWritable()); })();
    await nested.wait();
    await runHostRequest(() => p.assertWritable());
  });
  const refused = assert.rejects(old, interrupted);
  await nested.entered;
  await p.cycle();
  nested.resume();
  await refused;
  background.resume();
  await left;
});

test('a window setting that waited for the provider list across a hold leaves the newer choice alone', async t => {
  signIn(t);
  const owner = getActiveDataOwnerPushStamp();
  const p = profile(t), gate = pause(), saved: boolean[] = [];
  let wait: () => Promise<void> = gate.wait;
  const all = makerModelSettingsIpcBindings({
    assertWritable: p.assertWritable,
    listProviderViews: async () => { await wait(); return [{ id: 'provider-a' }]; },
    setRemoteProviderInvocationEnabled: async (_id: string, enabled: boolean) => { saved.push(enabled); },
    broadcastProviderChanged() {},
  } as unknown as Parameters<typeof makerModelSettingsIpcBindings>[0]);
  const server = createHostServer({ token: 'token', instanceId: 'host-a', probe: () => ({}), isOwnerReady: () => true,
    ipcRoute: createHostIpcRoute({ instanceId: 'host-a', readOwnerStamp: () => owner, assertWritable: p.assertWritable, log() {},
      unsupported: HOST_IPC_ENTRIES.map(entry => entry.channel).filter(channel => channel !== CHANNEL),
      bindings: { [CHANNEL]: all[CHANNEL] } }) });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const set = async (enabled: boolean) => {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${hostIpcPath(CHANNEL)}`, {
      method: 'POST',
      headers: { authorization: 'Bearer token', 'content-type': 'application/json', 'x-cindy-host-instance': 'host-a',
        'x-cindy-ipc-contract': hostIpcFingerprint(findHostIpcEntry(CHANNEL)!) },
      body: JSON.stringify({ args: [{ providerId: 'provider-a', enabled }], owner }),
    });
    return { status: response.status, body: await response.json() as { ok: boolean; error?: { code: string } } };
  };
  const old = set(true);
  assert.equal(await Promise.race([gate.entered, old]), undefined);
  await p.cycle();
  wait = async () => {};
  assert.equal((await set(false)).status, 200);
  gate.resume();
  const refused = await old;
  assert.deepEqual([refused.status, refused.body.error?.code], [409, 'PRECONDITION_FAILED']);
  assert.deepEqual(saved, [false]);
});

test('an HTTP service write that waited across a hold is refused', async t => {
  const p = profile(t), gate = pause(), saved: string[] = [];
  const service = createHostService({
    profileHold: p.reason,
    input: { stop: async (id: string) => {
      if (id === 'old') await gate.wait();
      p.assertWritable();
      saved.push(id);
    } },
  });
  const old = assert.rejects(service('/api/input/stop', { sessionId: 'old' }), interrupted);
  await gate.entered;
  await p.cycle();
  gate.resume();
  await old;
  assert.equal((await service('/api/input/stop', { sessionId: 'new' })).status, 200);
  assert.deepEqual(saved, ['new']);
});

test('memory and project saves that waited across a hold are refused', async t => {
  const userDataDir = signIn(t), p = profile(t), gate = pause();
  const services = bindHostProfileServices({ profileHoldReason: p.queue.profileHoldReason, profileHoldGeneration: p.queue.profileHoldGeneration });
  const { manager } = services.memory({ userDataDir, ownerId: 'owner-1' } as Parameters<typeof services.memory>[0]);
  const project = services.project({ platform: () => null, changed: () => assert.fail('an old project save went through') });
  const root = path.join(userDataDir, 'project');
  fs.mkdirSync(root);
  const old = runHostRequest(async () => {
    await gate.wait();
    await assert.rejects(manager.getStore('scope'), interrupted);
    await assert.rejects(project({ path: root, displayName: 'waited' }), interrupted);
  });
  await gate.entered;
  await p.cycle();
  gate.resume();
  await old;
});

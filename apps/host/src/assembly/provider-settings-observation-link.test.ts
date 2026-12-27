import '../boot-settings.ts';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getEventListeners } from 'node:events';
import test, { type TestContext } from 'node:test';

import { CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2 } from '@cindy/device-link';
import { DeviceLinkRevocationError, shareHostRevocationTarget } from '@cindy/maker-shared/device-link-revocation';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { createAvailabilityPolicy } from '../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.js';
import { DEVICE_LINK_SETTINGS_FILE } from '../../../desktop/src/main/device-link/newProfileDefaults.js';
import { createDesktopDeviceLinkSettingsStore, getRemoteControlAccountForSession, observeDesktopControlSettings } from '../../../desktop/src/main/device-link/settings-store.js';
import {
  deviceLinkSettingsObservation, openSettingsObservation, type DesktopControlCommits,
} from '../../../desktop/src/main/device-link/settingsObservationClientCore.js';
import { createHostDocumentRegistry } from '../ipc/document-lifetime.js';
import { owner } from '../test-support/provider-group-fixture.js';
import { SHARE_CATALOG, shareDirectoryFixture, until } from '../test-support/share-directory-fixture.js';
import { createHostSettingsObservation } from './settings-observation.js';

const HOST = 'host-instance';
const ARGS = [{ capabilities: [CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2] }];
const ok = { ok: true, result: SHARE_CATALOG };
const guard = { signal: new AbortController().signal, assertCurrent() {} };
const target = shareHostRevocationTarget({ shareId: 'a', hostDeviceId: 'desk' });
const unknown = { state: 'unknown', target, reason: 'evidence-unavailable' };

function documentId() {
  const time = Date.now().toString(16).padStart(12, '0');
  const random = randomUUID();
  return `${time.slice(0, 8)}-${time.slice(8)}-7${random.slice(15, 18)}-${random.slice(19, 23)}-${random.slice(24)}`;
}

async function observedLink(t: TestContext) {
  let host: ReturnType<typeof createHostSettingsObservation> | undefined;
  let attached: ReturnType<NonNullable<typeof host>['attach']> | undefined;
  let attaches = 0;
  let readHold = () => 0;
  const state = { held: false };
  const f = await shareDirectoryFixture(t, 'desktop', [['a', 'desk']], {
    desktopSettings(store, closeEpochs, profile) {
      attaches++;
      host = createHostSettingsObservation({ instanceId: HOST, profileDir: profile, holdGeneration: () => readHold(), held: () => state.held });
      attached = host.attach(store, closeEpochs);
      return attached;
    },
  });
  readHold = f.holdGeneration;
  f.list.reply({ rows: [{ shareId: 'a' }] });
  f.received.guest.start();
  await until(() => f.received.guest.state() === 'confirmed');
  const desk = createDesktopDeviceLinkSettingsStore({
    getUserDataDir: () => f.profile, ...createAvailabilityPolicy(async () => {}), preserveUnreadable: false,
  });
  const source = observeDesktopControlSettings(desk, f.profile);
  t.after(source.dispose);
  const subscriptions = { live: 0 };
  const commits: DesktopControlCommits = {
    latest: source.latest,
    attest: source.attest,
    subscribe(listener) {
      let opening = true, refused = false;
      const off = source.subscribe(commit => {
        if (opening && commit === null) refused = true;
        listener(commit);
      });
      opening = false;
      if (refused) return off;
      subscriptions.live++;
      let done = false;
      return () => {
        if (!done) subscriptions.live--;
        done = true;
        off();
      };
    },
  };
  const registry = createHostDocumentRegistry();
  function openWindow(connectionGeneration = 1, windowRole: 'main' | 'secondary' = 'main') {
    const stamp = getActiveDataOwnerPushStamp();
    const stream = new AbortController(), window = new AbortController();
    let binding: { windowRole: 'main' | 'secondary'; connectionGeneration: number } | undefined = { windowRole, connectionGeneration };
    const scope = {
      instance: HOST, owner: stamp, document: documentId(),
      stream: {
        id: randomUUID(), signal: stream.signal, windowSignal: window.signal,
        takeWindowBinding() {
          const taken = binding;
          binding = undefined;
          return taken;
        },
      },
    };
    const ticket = registry.control(scope, 'open', Date.now(), undefined, undefined);
    assert.equal(typeof ticket, 'string');
    const ownerIsCurrent = () => {
      const now = getActiveDataOwnerPushStamp();
      return now.dataOwnerId === stamp.dataOwnerId && now.ownerGeneration === stamp.ownerGeneration;
    };
    let sent = 0;
    function send(args: readonly unknown[]) {
      sent++;
      const ctx: HostIpcHandlerContext = {
        caller: 'local', nativeHostInstance: HOST, callerDocument: scope.document, owner: stamp, signal: new AbortController().signal,
        assertCallerAuthorized() { if (!ownerIsCurrent()) throw new Error('[PERMISSION_DENIED] Window owner changed'); },
      };
      registry.bind(ctx, scope, ticket, ownerIsCurrent, false, [...args]);
      return host!.binding(args, ctx);
    }
    const proxy = {
      supports: async () => true,
      async invoke(entry: unknown, args: readonly unknown[], document: { id: string }) {
        assert.equal(entry, deviceLinkSettingsObservation);
        assert.equal(document.id, scope.document);
        return send(args);
      },
    } as unknown as Parameters<typeof openSettingsObservation>[0];
    return {
      id: scope.document, signal: window.signal, sent: () => sent,
      raw: async (message: unknown) => send([message]),
      observe: () => openSettingsObservation(proxy, commits, { id: scope.document, signal: window.signal }, () => window.signal.throwIfAborted()),
      close() {
        window.abort();
        stream.abort();
      },
    };
  }
  const reader = f.link.settingsRevocation!;
  return {
    ...f, desk, source, subscriptions, state, openWindow, reader,
    attaches: () => attaches, attached: () => attached!, host: () => host!,
    read: () => f.directory.readCatalog('a', ARGS, guard),
    async readOk() {
      const before = f.writes.length;
      assert.deepEqual(await f.directory.readCatalog('a', ARGS, guard), ok);
      assert.deepEqual(f.writes.slice(before), []);
    },
    captured() {
      const capture = reader.capture(target);
      assert.equal(capture.state, 'current');
      return capture;
    },
  };
}

test('the link built from the real observation factory refuses without an attested publication and reads only under it', { timeout: 20_000 }, async t => {
  const f = await observedLink(t);
  if (!f.trusted) return;
  assert.equal(f.attaches(), 1);
  assert.equal(f.reader.capture, f.attached().settings.capture);
  assert.equal(f.reader.assertCurrent, f.attached().settings.assertCurrent);
  assert.throws(() => f.host().attach(f.attached().store), /already attached/);
  assert.deepEqual(f.reader.capture(target), unknown);
  await assert.rejects(f.read(), DeviceLinkRevocationError);
  const win = f.openWindow();
  assert.deepEqual(await win.raw({ operation: 'open', observer: 'synthetic-observer', seq: 0 }), { epoch: f.host().observation.current()!.epoch, seq: 0 });
  assert.deepEqual(f.reader.capture(target), unknown);
  await assert.rejects(f.read(), DeviceLinkRevocationError);
  const epoch = f.host().observation.current()!.epoch;
  await assert.rejects(win.raw({ operation: 'attest', epoch, observer: 'synthetic-observer', seq: 0, version: 'forged', digest: '0'.repeat(64), counts: {} }),
    /PRECONDITION_FAILED/);
  assert.equal(f.host().observation.current(), undefined);
  assert.deepEqual(f.reader.capture(target), unknown);
  await f.drain();
  assert.deepEqual([f.invoked, f.relay.frames('link-open')], [[], 0]);

  const observation = await win.observe();
  assert.equal(f.subscriptions.live, 1);
  const first = f.captured();
  await f.readOk();
  await f.desk.setDeviceControlEnabled('unrelated-device', false);
  await observation.settled();
  f.reader.assertCurrent(first);
  await f.readOk();
  await f.desk.setDeviceControlEnabled('share:a', false);
  await observation.settled();
  assert.throws(() => f.reader.assertCurrent(first), DeviceLinkRevocationError);
  assert.equal(f.reader.capture(target).state, 'closed');
  await assert.rejects(f.read(), DeviceLinkRevocationError);
  await f.drain();
  assert.deepEqual(f.invoked, ['a@desk maker:provider:list', 'a@desk maker:provider:list']);
});

for (const change of ['window closed', 'secondary window', 'reopened observation', 'hold generation', 'held', 'account switch'] as const) {
  test('an approval under the real observation is not reused after ' + change, { timeout: 20_000 }, async t => {
    const f = await observedLink(t);
    if (!f.trusted) return;
    const win = f.openWindow();
    const observation = await win.observe();
    const before = f.captured();
    await f.readOk();
    if (change === 'window closed') win.close();
    if (change === 'secondary window') {
      const secondary = f.openWindow(1, 'secondary');
      await assert.rejects(secondary.observe(), /PERMISSION_DENIED/);
      f.reader.assertCurrent(before);
      return;
    }
    if (change === 'reopened observation') {
      await observation.close();
      assert.equal(f.subscriptions.live, 0);
    }
    if (change === 'hold generation') f.holdChanged();
    if (change === 'held') f.state.held = true;
    if (change === 'account switch') {
      commitVolatileAppSession('cloud', 'synthetic-other-owner', true);
      commitVolatileAppSession('cloud', owner, true);
    }
    assert.throws(() => f.reader.assertCurrent(before), DeviceLinkRevocationError);
    assert.notEqual(f.reader.capture(target).state, 'current');
    await assert.rejects(f.read(), change === 'account switch' ? /REMOTE_AGENT_SHARE_UNAVAILABLE/ : DeviceLinkRevocationError);
    if (change === 'held') await assert.rejects(win.observe(), /PRECONDITION_FAILED/);
    f.state.held = false;
    if (change === 'account switch') {
      await assert.rejects(f.openWindow().observe(), /PRECONDITION_FAILED/);
      assert.equal(f.subscriptions.live, 0);
      assert.throws(() => f.reader.assertCurrent(before), DeviceLinkRevocationError);
      return;
    }
    if (change !== 'reopened observation' && change !== 'window closed') await observation.close();
    const next = change === 'window closed' ? f.openWindow(2) : win;
    const renewed = await next.observe();
    const after = f.captured();
    assert.notEqual(after.state === 'current' && after.stamp, before.state === 'current' && before.stamp);
    assert.throws(() => f.reader.assertCurrent(before), DeviceLinkRevocationError);
    f.reader.assertCurrent(after);
    await f.readOk();
    await renewed.close();
    assert.equal(f.subscriptions.live, 0);
  });
}

test('a late message from a closed or superseded document cannot revive or reuse the old approval', { timeout: 20_000 }, async t => {
  const f = await observedLink(t);
  if (!f.trusted) return;
  const old = f.openWindow();
  const first = await old.observe();
  const before = f.captured();
  const oldEpoch = first.epoch;
  const current = f.openWindow(2);
  const second = await current.observe();
  assert.notEqual(second.epoch, oldEpoch);
  assert.throws(() => f.reader.assertCurrent(before), DeviceLinkRevocationError);
  const after = f.captured();
  const latest = f.source.latest()!;
  old.close();
  await assert.rejects(old.raw({ operation: 'commit', epoch: oldEpoch, observer: latest.observer, seq: latest.seq + 1, version: latest.version || 'v', counts: {} }),
    /PERMISSION_DENIED/);
  f.reader.assertCurrent(after);
  const live = f.openWindow(3);
  await assert.rejects(live.raw({ operation: 'commit', epoch: oldEpoch, observer: latest.observer, seq: latest.seq + 1, version: latest.version || 'v', counts: {} }),
    /PRECONDITION_FAILED/);
  assert.throws(() => f.reader.assertCurrent(after), DeviceLinkRevocationError);
  assert.throws(() => f.reader.assertCurrent(before), DeviceLinkRevocationError);
  assert.deepEqual(f.reader.capture(target), unknown);
  await assert.rejects(f.read(), DeviceLinkRevocationError);
  await f.desk.setDeviceControlEnabled('unrelated-device', false);
  await assert.rejects(second.settled(), /PRECONDITION_FAILED/);
  await first.close();
  await second.close();
  assert.equal(f.subscriptions.live, 0);
});

test('closing the observation and the link leaves no Desktop subscription or document listener behind', { timeout: 20_000 }, async t => {
  const f = await observedLink(t);
  if (!f.trusted) return;
  const win = f.openWindow();
  const idle = getEventListeners(win.signal, 'abort').length;
  const observation = await win.observe();
  assert.equal(getEventListeners(win.signal, 'abort').length, idle + 1);
  const sent = win.sent();
  await observation.close();
  assert.equal(win.sent(), sent + 1);
  assert.equal(f.subscriptions.live, 0);
  assert.equal(getEventListeners(win.signal, 'abort').length, idle);
  assert.equal(f.host().observation.current(), undefined);
  assert.deepEqual(f.reader.capture(target), unknown);
  await f.desk.setDeviceControlEnabled('unrelated-device', false);
  assert.equal(win.sent(), sent + 1);
  const reopened = await win.observe();
  f.captured();
  await f.link.stop();
  const stopped = f.host().observation.current();
  await reopened.close();
  assert.equal(f.subscriptions.live, 0);
  assert.equal(getEventListeners(win.signal, 'abort').length, idle);
  assert.equal(f.host().observation.current(), undefined);
  assert.ok(stopped, 'the observation outlives link.stop() until its Desktop document closes it');
});

test('inspectByVersion does not reuse another account remoteControlEnabled for the same file version', () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'host-obs-account-'));
  try {
    const hash = (id: string) => createHash('sha256').update(id).digest('hex').slice(0, 24);
    fs.writeFileSync(path.join(profile, DEVICE_LINK_SETTINGS_FILE), JSON.stringify({
      remoteControlEnabled: true,
      remoteControlAccounts: { legacyDefault: true, active: hash('owner-b'), choices: { [hash('owner-a')]: false } },
    }));
    const store = createDesktopDeviceLinkSettingsStore({
      getUserDataDir: () => profile,
      getRemoteControlAccount: getRemoteControlAccountForSession,
      ...createAvailabilityPolicy(async () => {}),
      preserveUnreadable: true,
    });
    const host = createHostSettingsObservation({ instanceId: HOST, profileDir: profile, holdGeneration: () => 0, held: () => false });
    const attached = host.attach(store);
    commitVolatileAppSession('cloud', 'owner-b', true);
    const forB = attached.store.inspectDeviceLinkSettings();
    assert.equal(forB.status, 'ready');
    assert.equal(forB.value.remoteControlEnabled, true);
    commitVolatileAppSession('cloud', 'owner-a', true);
    const forA = attached.store.inspectDeviceLinkSettings();
    assert.equal(forA.status, 'ready');
    assert.equal(forA.value.remoteControlEnabled, false);
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

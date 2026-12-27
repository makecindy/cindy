import '../boot-settings.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2 } from '@cindy/device-link';
import { DeviceLinkRevocationError, shareHostRevocationTarget, type DeviceLinkRevocationCapture } from '@cindy/maker-shared/device-link-revocation';
import { DEVICE_LINK_SETTINGS_OBSERVATION_CHANNEL, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { beginAppSessionBoundary, commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { createAvailabilityPolicy } from '../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.js';
import { controlFileVersion } from '../../../desktop/src/main/device-link/controlCommitCore.js';
import { DEVICE_LINK_SETTINGS_FILE } from '../../../desktop/src/main/device-link/newProfileDefaults.js';
import { createDesktopDeviceLinkSettingsStore, observeDesktopControlSettings } from '../../../desktop/src/main/device-link/settings-store.js';
import { deviceLinkSettingsObservation, openSettingsObservation } from '../../../desktop/src/main/device-link/settingsObservationClientCore.js';
import { createDesktopSettingsObservationSource } from '../../../desktop/src/main/device-link/settingsObservationSourceCore.js';
import type { createHostDeviceLink } from '../device-link.js';
import { createEventHub } from '../events.mjs';
import { createHostDocumentRegistry } from '../ipc/document-lifetime.js';
import { owner } from '../test-support/provider-group-fixture.js';
import { SHARE_CATALOG, shareDirectoryFixture, until } from '../test-support/share-directory-fixture.js';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.js';
import { deviceLinkSettingsObservationFamily } from './device-link-settings-observation.js';
import { settingsObservationRuntimeFor } from './device-link-settings-observation-runtime.js';
import { createHostProviderShareBoundary, type HostShareBoundaryLink } from './provider-share-boundary.js';
import { createHostShareLifecycle } from './provider-share-lifecycle.js';
import {
  createHostSettingsObservationLinksFor, wireDeviceLinkSettingsObservation, type DeviceLinkSettingsObservationServices,
} from './wiring/device-link-settings-observation.js';

type HostLink = ReturnType<typeof createHostDeviceLink>;
type LinkCreate = (hook: Partial<Pick<Parameters<typeof createHostDeviceLink>[0], 'settingsAuthority' | 'desktopSettings'>>) => HostLink;

const HOST = 'host-instance';
const ARGS = [{ capabilities: [CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2] }];
const ok = { ok: true, result: SHARE_CATALOG };
const guard = { signal: new AbortController().signal, assertCurrent() {} };
const target = shareHostRevocationTarget({ shareId: 'a', hostDeviceId: 'desk' });
const unknown = { state: 'unknown', target, reason: 'evidence-unavailable' };
const unavailable = { state: 'unknown', target, reason: 'settings-unavailable' };

function documentId() {
  const time = Date.now().toString(16).padStart(12, '0');
  const random = randomUUID();
  return `${time.slice(0, 8)}-${time.slice(8)}-7${random.slice(15, 18)}-${random.slice(19, 23)}-${random.slice(24)}`;
}

async function linked(t: TestContext, options: { enabled?: boolean; authority?: 'desktop' | 'host'; runtime?: boolean; clientMode?: boolean; instance?: string } = {}) {
  const enabled = options.enabled ?? true, instance = options.instance ?? HOST;
  const holds = new Set<() => void>();
  const state = {
    held: false, failNext: false, hooks: 0, starts: 0, probe: undefined as (() => Promise<unknown>) | undefined, probes: [] as Promise<unknown>[],
    during: undefined as ((create: LinkCreate) => void) | undefined,
  };
  let readHold = () => 0;
  let links: ReturnType<typeof createHostSettingsObservationLinksFor<HostLink>> | undefined;
  let services: Parameters<typeof createHostSettingsObservationLinksFor>[0] | undefined;
  let runtime: ReturnType<typeof settingsObservationRuntimeFor> | undefined;
  const f = await shareDirectoryFixture(t, options.authority ?? 'host', [['a', 'desk']], {
    start(create, profile) {
      services ??= {
        profileDir: profile,
        inputQueue: { profileHoldGeneration: () => readHold(), isHeldForDesktop: () => state.held },
        profileHolds: {
          subscribe(listener: () => void) {
            holds.add(listener);
            return () => { holds.delete(listener); };
          },
        },
      } as unknown as Parameters<typeof createHostSettingsObservationLinksFor>[0];
      if (options.runtime) runtime = settingsObservationRuntimeFor(services, instance);
      links ??= runtime?.links ?? createHostSettingsObservationLinksFor<HostLink>(services, { instanceId: instance, enabled });
      return (runtime?.start ?? links.start)(hook => {
        state.starts++;
        const link = create('desktopSettings' in hook ? {
          ...hook,
          desktopSettings(...args) {
            state.hooks++;
            return hook.desktopSettings(...args);
          },
        } : hook);
        const during = state.during;
        state.during = undefined;
        during?.(create);
        if (state.probe) {
          const probe = state.probe();
          probe.catch(() => {});
          state.probes.push(probe);
        }
        if (state.failNext) {
          state.failNext = false;
          void link.stop();
          throw new Error('synthetic Device Link start failure');
        }
        return link;
      });
    },
  });
  t.after(() => links?.dispose());
  readHold = f.holdGeneration;
  f.list.reply({ rows: [{ shareId: 'a' }] });
  f.received.guest.start();
  await until(() => f.received.guest.state() === 'confirmed');
  const desk = createDesktopDeviceLinkSettingsStore({
    getUserDataDir: () => f.profile, ...createAvailabilityPolicy(async () => {}), preserveUnreadable: false,
  });
  const desktopProfile = { value: f.profile as string | null };
  const subscriptions = { live: 0, observed: 0 };
  const source = createDesktopSettingsObservationSource({
    enabled: options.clientMode ?? true,
    profile: () => desktopProfile.value,
    observe(profile) {
      subscriptions.observed++;
      const inner = observeDesktopControlSettings(desk, profile);
      return {
        latest: inner.latest, attest: inner.attest, dispose: inner.dispose,
        subscribe(listener) {
          let opening = true, refused = false;
          const off = inner.subscribe(commit => {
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
    },
  });
  t.after(source.dispose);
  const registry = createHostDocumentRegistry();
  const family = deviceLinkSettingsObservationFamily.bind(testAssemblyContext(wireDeviceLinkSettingsObservation(options.runtime ? services! as DeviceLinkSettingsObservationServices : {
    get settingsObservationLinks() { return links; },
  })));
  const route = () => (links?.enabled ? family : links?.bindings as Record<string, typeof family[typeof DEVICE_LINK_SETTINGS_OBSERVATION_CHANNEL]> | undefined)?.[DEVICE_LINK_SETTINGS_OBSERVATION_CHANNEL];
  function openWindow(connectionGeneration = 1, options: { role?: 'main' | 'secondary'; instance?: string; reply?(message: { operation?: string }, reply: unknown): unknown } = {}) {
    const stamp = getActiveDataOwnerPushStamp();
    const stream = new AbortController(), window = new AbortController();
    let dropped = false;
    let binding: { windowRole: 'main' | 'secondary'; connectionGeneration: number } | undefined = { windowRole: options.role ?? 'main', connectionGeneration };
    const scope = {
      instance: options.instance ?? instance, owner: stamp, document: documentId(),
      stream: {
        id: randomUUID(), signal: stream.signal, windowSignal: window.signal, isTransportDisconnectOnly: () => dropped,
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
    function send(args: readonly unknown[]) {
      const ctx: HostIpcHandlerContext = {
        caller: 'local', nativeHostInstance: instance, callerDocument: scope.document, owner: stamp, signal: new AbortController().signal,
        assertCallerAuthorized() { if (!ownerIsCurrent()) throw new Error('[PERMISSION_DENIED] Window owner changed'); },
      };
      registry.bind(ctx, scope, ticket, ownerIsCurrent, false, [...args]);
      const handler = route();
      if (!handler) throw new Error('[NOT_FOUND] Desktop settings observation is not routed');
      return handler(args, ctx);
    }
    const proxy = {
      supports: async () => true,
      async invoke(entry: unknown, args: readonly unknown[], document: { id: string }) {
        assert.equal(entry, deviceLinkSettingsObservation);
        assert.equal(document.id, scope.document);
        const reply = await send(args);
        return options.reply ? options.reply(args[0] as { operation?: string }, reply) : reply;
      },
    } as unknown as Parameters<typeof openSettingsObservation>[0];
    return {
      raw: async (message: unknown) => send([message]),
      observe() {
        const commits = source.commits();
        if (!commits) throw new Error('[PRECONDITION_FAILED] Desktop source unavailable');
        return openSettingsObservation(proxy, commits, { id: scope.document, signal: window.signal }, () => window.signal.throwIfAborted());
      },
      close() {
        window.abort();
        stream.abort();
      },
      drop() {
        dropped = true;
        stream.abort();
        window.abort();
      },
      revoke() {
        stream.abort();
        window.abort();
      },
    };
  }
  const reader = () => f.current()!.settingsRevocation!;
  return {
    ...f, desk, state, subscriptions, desktopProfile, source, openWindow, reader, links: () => links!, runtime: () => runtime!, services: () => services!,
    async stopLink() {
      const link = f.current();
      links!.stop(link);
      await f.stopLink(link);
    },
    holdBoundary() { for (const listener of [...holds]) listener(); },
    read: () => f.directory.readCatalog('a', ARGS, guard),
    async readOk() {
      const before = f.writes.length;
      assert.deepEqual(await f.directory.readCatalog('a', ARGS, guard), ok);
      assert.deepEqual(f.writes.slice(before), []);
    },
    captured(link: HostLink = f.current()!) {
      const capture = link.settingsRevocation!.capture(target);
      assert.equal(capture.state, 'current');
      return capture;
    },
    refused(capture: DeviceLinkRevocationCapture, link: HostLink = f.current()!) {
      assert.throws(() => link.settingsRevocation!.assertCurrent(capture), DeviceLinkRevocationError);
    },
  };
}

for (const authority of ['host', 'desktop'] as const) {
  test('the default ' + authority + ' path stays unchanged: nothing is created, routed or attached unless explicitly enabled', { timeout: 20_000 }, async t => {
    const f = await linked(t, { enabled: false, authority });
    assert.equal(f.state.hooks, 0);
    assert.equal(f.links().enabled, false);
    assert.deepEqual(f.links().bindings, {});
    assert.equal(f.links().current(), undefined);
    assert.equal(f.current(), f.link);
    if (authority === 'host') assert.equal(f.link.settingsRevocation, null);
    else if (f.trusted) {
      assert.equal(f.reader().capture(target).state, 'current');
      f.evidence.format = undefined;
      assert.deepEqual(f.reader().capture(target), unknown);
    } else assert.deepEqual(f.reader().capture(target), unavailable);
    await assert.rejects(f.openWindow().raw({ operation: 'open', observer: 'synthetic-observer', seq: 0 }), /NOT_FOUND/);
    await f.stopLink();
    assert.equal(f.links().current(), undefined);
  });
}

test('each link start builds and attaches its own observation exactly once and the route serves only the current link', { timeout: 30_000 }, async t => {
  const f = await linked(t);
  if (!f.trusted) return;
  const first = f.current()!;
  assert.equal(f.state.hooks, 1);
  assert.equal(f.links().current(), first);
  assert.equal(first.settingsRevocation, null);
  await assert.rejects(f.read(), DeviceLinkRevocationError);
  const win = f.openWindow();
  const observation = await win.observe();
  const before = f.captured();
  await f.readOk();
  assert.equal(f.subscriptions.live, 1);

  await f.stopLink();
  assert.equal(f.links().current(), undefined);
  f.refused(before, first);
  assert.deepEqual(first.settingsRevocation!.capture(target), unknown);
  await assert.rejects(win.raw({ operation: 'open', observer: 'synthetic-observer', seq: 0 }), /PRECONDITION_FAILED/);
  await f.desk.setDeviceControlEnabled('unrelated-device', false);
  await assert.rejects(observation.settled(), /PRECONDITION_FAILED/);
  assert.equal(f.subscriptions.live, 0);

  const second = await f.relink();
  assert.notEqual(second, first);
  assert.equal(f.state.hooks, 2);
  assert.equal(f.links().current(), second);
  assert.notEqual(second.settingsRevocation, first.settingsRevocation);
  assert.deepEqual(second.settingsRevocation!.capture(target), unknown);
  assert.throws(() => second.settingsRevocation!.assertCurrent(before), DeviceLinkRevocationError);
  await assert.rejects(f.read(), DeviceLinkRevocationError);
  const renewed = await win.observe();
  assert.notEqual(renewed.epoch, observation.epoch);
  const after = f.captured(second);
  assert.notEqual(after.state === 'current' && after.stamp, before.state === 'current' && before.stamp);
  f.refused(before, second);
  assert.deepEqual(first.settingsRevocation!.capture(target), unknown);
  await f.readOk();
  await renewed.close();
  assert.equal(f.subscriptions.live, 0);
  assert.equal(f.subscriptions.observed, 1);
});

test('a late stop, close or receipt from the previous link cannot harm the approval of the next link', { timeout: 30_000 }, async t => {
  const f = await linked(t);
  if (!f.trusted) return;
  const first = f.current()!;
  const win = f.openWindow();
  const old = await win.observe();
  const oldLatest = f.source.commits()!.latest()!;
  const before = f.captured();
  await f.stopLink();
  const second = await f.relink();
  const current = f.openWindow(2);
  const renewed = await current.observe();
  const after = f.captured(second);
  await f.readOk();

  f.links().stop(first);
  await first.stop();
  second.settingsRevocation!.assertCurrent(after);
  assert.deepEqual(await win.raw({ operation: 'close', epoch: old.epoch }), { epoch: old.epoch, closed: true });
  second.settingsRevocation!.assertCurrent(after);
  await assert.rejects(current.raw({ operation: 'commit', epoch: old.epoch, observer: oldLatest.observer, seq: oldLatest.seq + 1,
    version: oldLatest.version || 'v', counts: {} }), /PRECONDITION_FAILED/);
  second.settingsRevocation!.assertCurrent(after);
  await f.desk.setDeviceControlEnabled('unrelated-device', false);
  await assert.rejects(old.settled(), /PRECONDITION_FAILED/);
  await renewed.settled();
  second.settingsRevocation!.assertCurrent(after);
  f.refused(before, second);
  await f.readOk();

  await f.desk.setDeviceControlEnabled('share:a', false);
  await renewed.settled();
  f.refused(after, second);
  assert.equal(second.settingsRevocation!.capture(target).state, 'closed');
  await assert.rejects(f.read(), DeviceLinkRevocationError);
  await renewed.close();
  assert.equal(f.subscriptions.live, 0);
});

test('a window reconnect replaces the approval on the same link and never revives the replaced one', { timeout: 30_000 }, async t => {
  const f = await linked(t);
  if (!f.trusted) return;
  const link = f.current()!;
  const first = f.openWindow(1);
  const firstObservation = await first.observe();
  const before = f.captured();
  const reconnected = f.openWindow(2);
  const second = await reconnected.observe();
  assert.notEqual(second.epoch, firstObservation.epoch);
  f.refused(before);
  const after = f.captured();
  await f.readOk();
  first.close();
  await assert.rejects(first.raw({ operation: 'close', epoch: second.epoch }), /PERMISSION_DENIED/);
  link.settingsRevocation!.assertCurrent(after);
  await firstObservation.close();
  link.settingsRevocation!.assertCurrent(after);
  assert.equal(f.links().current(), link);
  await second.close();
  assert.equal(f.subscriptions.live, 0);
});

test('a failed link start retires its observation and leaves the route closed until a later start succeeds', { timeout: 30_000 }, async t => {
  const f = await linked(t);
  if (!f.trusted) return;
  const win = f.openWindow();
  const observation = await win.observe();
  const before = f.captured();
  await f.stopLink();
  f.state.failNext = true;
  f.state.probe = () => win.raw({ operation: 'open', observer: 'synthetic-observer', seq: 0 });
  const failure = await f.relink().then(() => assert.fail('the start should fail'), (error: Error & { link?: HostLink }) => error);
  assert.match(failure.message, /synthetic Device Link start failure/);
  assert.ok(failure.link);
  assert.equal(f.state.hooks, 2);
  assert.equal(f.links().current(), undefined);
  assert.deepEqual(failure.link.settingsRevocation!.capture(target), unknown);
  await assert.rejects(win.raw({ operation: 'open', observer: 'synthetic-observer', seq: 0 }), /PRECONDITION_FAILED/);
  await f.desk.setDeviceControlEnabled('unrelated-device', false);
  await assert.rejects(observation.settled(), /PRECONDITION_FAILED/);

  const next = await f.relink();
  assert.equal(f.state.hooks, 3);
  f.state.probe = undefined;
  assert.equal(f.state.probes.length, 2);
  for (const probe of f.state.probes) await assert.rejects(probe, /PRECONDITION_FAILED/);
  assert.equal(f.links().current(), next);
  const renewed = await win.observe();
  const after = f.captured(next);
  f.refused(before, next);
  await f.readOk();
  assert.deepEqual(failure.link.settingsRevocation!.capture(target), unknown);
  await renewed.close();
});

for (const change of ['profile hold', 'session boundary', 'account switch'] as const) {
  test('a ' + change + ' retires the current observation at once and only a new approval reads again', { timeout: 30_000 }, async t => {
    const f = await linked(t);
    if (!f.trusted) return;
    const link = f.current()!;
    const win = f.openWindow();
    const observation = await win.observe();
    const before = f.captured();
    await f.readOk();
    if (change === 'profile hold') f.holdBoundary();
    if (change === 'session boundary') beginAppSessionBoundary()();
    if (change === 'account switch') {
      commitVolatileAppSession('cloud', 'synthetic-other-owner', true);
      commitVolatileAppSession('cloud', owner, true);
    }
    const capture = link.settingsRevocation!.capture(target);
    assert.equal(capture.state, 'unknown');
    if (change !== 'account switch') assert.deepEqual(capture, unknown);
    f.refused(before);
    await assert.rejects(f.read(), change === 'account switch' ? /REMOTE_AGENT_SHARE_UNAVAILABLE/ : DeviceLinkRevocationError);
    await f.desk.setDeviceControlEnabled('unrelated-device', false);
    await assert.rejects(observation.settled(), change === 'account switch' ? /PERMISSION_DENIED|PRECONDITION_FAILED/ : /PRECONDITION_FAILED/);
    assert.equal(f.links().current(), link);
    if (change === 'account switch') {
      await assert.rejects(win.observe(), /PERMISSION_DENIED|PRECONDITION_FAILED/);
      assert.equal(f.subscriptions.live, 0);
      return;
    }
    const renewed = await win.observe();
    assert.equal(f.subscriptions.observed, change === 'session boundary' ? 2 : 1);
    const after = f.captured();
    f.refused(before);
    link.settingsRevocation!.assertCurrent(after);
    await f.readOk();
    await renewed.close();
    assert.equal(f.subscriptions.live, 0);
  });
}

test('the Desktop source is created on demand, reused per profile and released on profile change or when disabled', { timeout: 20_000 }, async t => {
  const f = await linked(t);
  if (!f.trusted) return;
  const commits = f.source.commits();
  assert.ok(commits);
  assert.equal(f.source.commits(), commits);
  assert.equal(f.subscriptions.observed, 1);
  f.desktopProfile.value = null;
  assert.equal(f.source.commits(), null);
  f.desktopProfile.value = f.profile;
  const again = f.source.commits();
  assert.ok(again);
  assert.notEqual(again, commits);
  assert.equal(f.subscriptions.observed, 2);
  const off = createDesktopSettingsObservationSource({ profile: () => f.profile, observe: () => assert.fail('disabled source must not observe') });
  assert.equal(off.commits(), null);
  const observation = await f.openWindow().observe();
  f.captured();
  await observation.close();
});

async function remoteControl(f: Awaited<ReturnType<typeof linked>>, link: HostLink) {
  const before = f.desk.readDeviceLinkSettings().remoteControlEnabled;
  await assert.rejects(link.setEnabled(!before));
  assert.equal(f.desk.readDeviceLinkSettings().remoteControlEnabled, before);
}

async function hostWrites(f: Awaited<ReturnType<typeof linked>>, link: HostLink) {
  const enabled = f.desk.readDeviceLinkSettings().remoteControlEnabled;
  await link.setEnabled(enabled);
  assert.equal(f.desk.readDeviceLinkSettings().remoteControlEnabled, enabled);
}

test('once enabled, Host writes as before until an observation is confirmed, an abnormal stop stays fenced and a start after disposal is refused', { timeout: 30_000 }, async t => {
  const f = await linked(t);
  const first = f.current()!;
  await hostWrites(f, first);
  const win = f.openWindow();
  await f.stopLink();
  const restarted = await f.relink();
  assert.equal(f.links().current(), restarted);
  assert.equal(f.state.starts, 2);
  await hostWrites(f, restarted);
  if (f.trusted) {
    const observation = await win.observe();
    assert.equal(f.links().ownership?.state(), 'desktop');
    await remoteControl(f, restarted);
    await f.stopLink();
    await f.desk.setDeviceControlEnabled('unrelated-device', false);
    await assert.rejects(observation.settled(), /PRECONDITION_FAILED/);
  } else await f.stopLink();
  assert.equal(f.links().ownership?.state(), f.trusted ? 'fenced' : 'host');
  f.links().dispose();
  f.links().dispose();
  await assert.rejects(f.relink(), /PRECONDITION_FAILED/);
  assert.equal(f.state.starts, 2);
  assert.equal(f.state.hooks, 2);
  assert.equal(f.links().current(), undefined);
  f.links().stop(restarted);
  f.links().stop(first);
  f.links().retire();
  await remoteControl(f, restarted);
  await remoteControl(f, first);
  await assert.rejects(win.raw({ operation: 'open', observer: 'synthetic-observer', seq: 0 }), /PRECONDITION_FAILED/);
});

test('a synchronous dispose during start leaves the new link fail-closed, untracked and refuses every later start', { timeout: 30_000 }, async t => {
  const f = await linked(t);
  const win = f.openWindow();
  await f.stopLink();
  f.state.during = () => f.links().dispose();
  const orphan = await f.relink();
  assert.equal(f.state.hooks, 2);
  assert.equal(f.links().current(), undefined);
  assert.equal(orphan.settingsRevocation, null);
  await hostWrites(f, orphan);
  await assert.rejects(win.raw({ operation: 'open', observer: 'synthetic-observer', seq: 0, pid: process.pid }), /PRECONDITION_FAILED/);
  await assert.rejects(f.relink(), /PRECONDITION_FAILED/);
  assert.equal(f.state.starts, 2);
  f.links().stop(orphan);
  await hostWrites(f, orphan);
  assert.equal(f.links().ownership?.state(), 'host');
});

test('a synchronous new start during start keeps the inner link current and a late stop of the outer link cannot retire it', { timeout: 30_000 }, async t => {
  const f = await linked(t);
  if (!f.trusted) return;
  const first = f.current()!;
  const win = f.openWindow();
  const old = await win.observe();
  const before = f.captured();
  await f.stopLink();
  let inner: HostLink | undefined;
  f.state.during = create => { inner = f.links().start(hook => create(hook)); };
  const outer = await f.relink();
  assert.ok(inner);
  assert.notEqual(outer, inner);
  assert.equal(f.links().current(), inner);
  assert.deepEqual(outer.settingsRevocation!.capture(target), unknown);
  await remoteControl(f, outer);
  await assert.rejects(win.raw({ operation: 'commit', epoch: old.epoch, observer: 'synthetic-observer', seq: 1, version: 'v', counts: {} }),
    /PRECONDITION_FAILED/);
  const renewed = await f.openWindow(2).observe();
  const after = f.captured(inner);
  f.links().stop(outer);
  f.links().stop(first);
  await outer.stop();
  assert.equal(f.links().current(), inner);
  inner.settingsRevocation!.assertCurrent(after);
  assert.throws(() => inner!.settingsRevocation!.assertCurrent(before), DeviceLinkRevocationError);
  assert.deepEqual(outer.settingsRevocation!.capture(target), unknown);
  await remoteControl(f, inner);
  await renewed.close();
  f.links().stop(inner);
  assert.equal(f.links().current(), undefined);
  await inner.stop();
});

test('a retirement while the link is starting keeps the link tracked but unapproved until a fresh window approval', { timeout: 30_000 }, async t => {
  const f = await linked(t);
  if (!f.trusted) return;
  const win = f.openWindow();
  const old = await win.observe();
  const before = f.captured();
  await f.stopLink();
  f.state.during = () => { f.holdBoundary(); f.links().retire(); };
  const link = await f.relink();
  assert.equal(f.links().current(), link);
  assert.deepEqual(link.settingsRevocation!.capture(target), unknown);
  assert.throws(() => link.settingsRevocation!.assertCurrent(before), DeviceLinkRevocationError);
  await remoteControl(f, link);
  await assert.rejects(win.raw({ operation: 'commit', epoch: old.epoch, observer: 'synthetic-observer', seq: 1, version: 'v', counts: {} }),
    /PRECONDITION_FAILED/);
  const renewed = await f.openWindow(2).observe();
  assert.notEqual(renewed.epoch, old.epoch);
  const after = f.captured(link);
  f.refused(before, link);
  link.settingsRevocation!.assertCurrent(after);
  await remoteControl(f, link);
  await renewed.close();
});

function settingsFile(f: Awaited<ReturnType<typeof linked>>) {
  return readFileSync(path.join(f.profile, DEVICE_LINK_SETTINGS_FILE), 'utf8');
}

test('Host writes racing an observation finish or abort before Desktop owns settings and none lands until a normal close hands back the latest file', { timeout: 30_000 }, async t => {
  const f = await linked(t);
  if (!f.trusted) return;
  const link = f.current()!;
  const enabled = f.desk.readDeviceLinkSettings().remoteControlEnabled;
  const racing = Promise.allSettled([link.setEnabled(enabled), link.setEnabled(enabled), link.setEnabled(enabled)]);
  const observation = await f.openWindow().observe();
  for (const result of await racing) if (result.status === 'rejected') assert.match(String(result.reason), /PRECONDITION_FAILED/);
  assert.equal(f.links().ownership?.state(), 'desktop');
  const frozen = settingsFile(f);
  const late = await Promise.allSettled([link.setEnabled(enabled), link.setEnabled(!enabled), link.revoke('synthetic-controller')]);
  for (const result of late) assert.equal(result.status, 'rejected');
  assert.equal(settingsFile(f), frozen);

  await f.desk.setDeviceControlEnabled('desktop-written', false);
  await observation.settled();
  f.captured();
  await observation.close();
  assert.equal(f.links().ownership?.state(), 'host');
  assert.equal(link.sshDeviceControlDisabled('desktop-written'), true);
  await hostWrites(f, link);
  assert.ok(f.desk.readDeviceLinkSettings().disabledControlDeviceIds.includes('desktop-written'));
  assert.equal(link.settingsRevocation, null);
  await assert.rejects(f.read(), DeviceLinkRevocationError);
});

for (const brk of ['transport drop', 'Host stream revoke', 'link stop'] as const) {
  test('after a ' + brk + ' Host stays refused while Desktop keeps writing until a new observation hands settings back normally', { timeout: 30_000 }, async t => {
    const f = await linked(t);
    if (!f.trusted) return;
    const win = f.openWindow();
    const observation = await win.observe();
    if (brk === 'transport drop') win.drop();
    else if (brk === 'Host stream revoke') win.revoke();
    else await f.stopLink();
    assert.equal(f.links().ownership?.state(), 'fenced');
    const link = brk === 'link stop' ? await f.relink() : f.current()!;
    await f.desk.setDeviceControlEnabled('desktop-after-break', false);
    const frozen = settingsFile(f);
    await remoteControl(f, link);
    await assert.rejects(link.revoke('synthetic-controller'), /PRECONDITION_FAILED/);
    assert.equal(settingsFile(f), frozen);
    assert.equal(f.links().ownership?.state(), 'fenced');
    await assert.rejects(observation.settled(), /PRECONDITION_FAILED|Abort/);

    const renewed = await f.openWindow(2).observe();
    assert.equal(f.links().ownership?.state(), 'desktop');
    await f.desk.setDeviceControlEnabled('desktop-while-renewed', false);
    await renewed.settled();
    await renewed.close();
    assert.equal(f.links().ownership?.state(), 'host');
    assert.equal(link.sshDeviceControlDisabled('desktop-while-renewed'), true);
    await hostWrites(f, link);
    const disabled = f.desk.readDeviceLinkSettings().disabledControlDeviceIds;
    assert.ok(disabled.includes('desktop-after-break') && disabled.includes('desktop-while-renewed'));
  });
}

test('closing the original window normally hands settings back at once', { timeout: 30_000 }, async t => {
  const f = await linked(t);
  if (!f.trusted) return;
  const win = f.openWindow();
  const observation = await win.observe();
  assert.equal(f.links().ownership?.state(), 'desktop');
  win.close();
  assert.equal(f.links().ownership?.state(), 'host');
  await assert.rejects(observation.settled(), /PRECONDITION_FAILED|Abort/);
  await hostWrites(f, f.current()!);
});

test('the production assembly opens the observation in client mode, retires it when the link stops and refuses outside client mode', { timeout: 30_000 }, async t => {
  const f = await linked(t, { runtime: true });
  if (!f.trusted) return;
  assert.equal(f.links().enabled, true);
  const link = f.current()!;
  assert.equal(f.links().current(), link);
  assert.equal(link.settingsRevocation, null);
  await hostWrites(f, link);
  const win = f.openWindow();
  const observation = await win.observe();
  assert.equal(f.links().ownership?.state(), 'desktop');
  f.captured();
  await f.readOk();
  f.runtime().retire();
  assert.equal(f.links().current(), undefined);
  assert.equal(f.links().ownership?.state(), 'fenced');
  await f.desk.setDeviceControlEnabled('unrelated-device', false);
  await assert.rejects(observation.settled(), /PRECONDITION_FAILED/);
  await assert.rejects(win.raw({ operation: 'open', observer: 'synthetic-observer', seq: 0, pid: process.pid }), /PRECONDITION_FAILED/);
  await remoteControl(f, link);
});

test('outside client mode the Desktop never opens an observation and the Host route stays PRECONDITION_FAILED', { timeout: 30_000 }, async t => {
  const f = await linked(t, { runtime: true, clientMode: false });
  const link = f.current()!;
  assert.equal(f.source.commits(), null);
  await assert.rejects(async () => f.openWindow().observe(), /PRECONDITION_FAILED/);
  assert.equal(f.links().ownership?.state(), 'host');
  assert.equal(link.settingsRevocation, null);
  await hostWrites(f, link);
  const bare = wireDeviceLinkSettingsObservation({});
  assert.throws(() => bare.deviceLinkSettingsObservation([{ operation: 'open', observer: 'o', seq: 0, pid: process.pid }], {} as HostIpcHandlerContext),
    /PRECONDITION_FAILED/);
});

test('a Desktop error stop closes without handing settings back, so Host stays refused and cannot overwrite a revocation', { timeout: 30_000 }, async t => {
  const f = await linked(t);
  if (!f.trusted) return;
  const link = f.current()!;
  let broken = false;
  const win = f.openWindow(1, { reply: (message, reply) => broken && message.operation === 'commit' ? { ...(reply as object), seq: -1 } : reply });
  const observation = await win.observe();
  assert.equal(f.links().ownership?.state(), 'desktop');
  broken = true;
  await f.desk.setDeviceControlEnabled('share:a', false);
  await assert.rejects(observation.settled(), /PRECONDITION_FAILED/);
  assert.equal(f.links().ownership?.state(), 'fenced');
  const frozen = settingsFile(f);
  await remoteControl(f, link);
  await assert.rejects(link.revoke('synthetic-controller'), /PRECONDITION_FAILED/);
  assert.equal(settingsFile(f), frozen);
  assert.ok(f.desk.readDeviceLinkSettings().disabledControlDeviceIds.includes('share:a'));

  const renewed = await f.openWindow(2).observe();
  assert.equal(f.links().ownership?.state(), 'desktop');
  const stale = f.openWindow(3);
  assert.deepEqual(await stale.raw({ operation: 'close', epoch: renewed.epoch, handback: true }), { epoch: renewed.epoch, closed: true });
  assert.equal(f.links().ownership?.state(), 'desktop');
  await renewed.close();
  assert.equal(f.links().ownership?.state(), 'host');
  await hostWrites(f, link);
  assert.ok(f.desk.readDeviceLinkSettings().disabledControlDeviceIds.includes('share:a'));
  assert.equal(link.settingsRevocation, null);
});

function versionOf(f: Awaited<ReturnType<typeof linked>>) {
  return controlFileVersion(path.join(f.profile, DEVICE_LINK_SETTINGS_FILE));
}

test('Desktop settings changes reach subscribers across links: a window by itself, an approval and every interruption as possibly missed, each commit by version', { timeout: 30_000 }, async t => {
  const f = await linked(t, { runtime: true, instance: randomUUID() });
  if (!f.trusted) return;
  const seen: Array<string | undefined> = [];
  const take = () => seen.splice(0);
  const off = f.runtime().onDesktopSettingsCommitted(version => { seen.push(version); });
  const offFailing = f.links().onDesktopSettingsCommitted(() => { throw new Error('synthetic subscriber failure'); });
  assert.deepEqual(take(), []);
  f.openWindow(1, { role: 'secondary' });
  f.openWindow(1, { instance: 'another-host' });
  assert.deepEqual(take(), []);
  const win = f.openWindow();
  assert.deepEqual(take(), [undefined]);
  const observation = await win.observe();
  assert.deepEqual(take(), [undefined]);
  await f.desk.writeDeviceLinkSetting('agentNetOnlyEncrypted', true);
  await observation.settled();
  assert.deepEqual(take(), [versionOf(f)]);
  await f.desk.setDeviceControlEnabled('unrelated-device', false);
  await observation.settled();
  assert.deepEqual(take(), [versionOf(f)]);
  win.drop();
  assert.deepEqual(take(), [undefined]);

  const again = f.openWindow(2);
  assert.deepEqual(take(), [undefined]);
  const renewed = await again.observe();
  assert.deepEqual(take(), [undefined]);
  f.holdBoundary();
  assert.deepEqual(take(), [undefined]);
  await assert.rejects((async () => {
    await f.desk.setDeviceControlEnabled('unrelated-device', true);
    await renewed.settled();
  })(), /PRECONDITION_FAILED/);
  assert.deepEqual(take(), []);

  await f.stopLink();
  await f.relink();
  take();
  const next = await f.openWindow(3).observe();
  assert.deepEqual(take(), [undefined, undefined]);
  await f.desk.setDeviceControlEnabled('unrelated-device', false);
  await next.settled();
  assert.deepEqual(take(), [versionOf(f)]);
  await f.stopLink();
  assert.deepEqual(take(), [undefined]);
  await f.relink();
  const last = await f.openWindow(4).observe();
  assert.deepEqual(take(), [undefined, undefined]);

  off();
  offFailing();
  await f.desk.setDeviceControlEnabled('unrelated-device', true);
  await last.settled();
  f.openWindow(5);
  assert.deepEqual(take(), []);
  const late = f.links().onDesktopSettingsCommitted(version => { seen.push(version); });
  assert.deepEqual(take(), [undefined]);
  late();
  f.links().onDesktopSettingsCommitted(version => { seen.push(version); });
  take();
  let disposing = 0;
  f.links().onDesktopSettingsCommitted(() => {
    if (disposing++ === 0) f.links().dispose();
  });
  assert.deepEqual(take(), [undefined]);
  assert.equal(disposing, 2);
  f.openWindow(6);
  await f.desk.setDeviceControlEnabled('unrelated-device', false);
  assert.deepEqual([take(), disposing], [[], 2]);
  assert.throws(() => f.links().onDesktopSettingsCommitted(() => {}), /PRECONDITION_FAILED/);
});

test('a real link and the real Desktop observation feed the share boundary: missed or confirmed encryption round trips end the earlier generation, unrelated writes do not', { timeout: 60_000 }, async t => {
  const f = await linked(t, { runtime: true, instance: randomUUID() });
  if (!f.trusted) return;
  t.mock.method(hostOutbound, 'outboundFetch', async (_url: string, _request: RequestInit, dispatch?: () => void) => {
    dispatch?.();
    return Response.json({ shares: [] });
  });
  const link: HostShareBoundaryLink = f.current()!;
  let ports = 0;
  const counted = (off: () => unknown) => {
    ports++;
    return () => { ports--; off(); };
  };
  const watched: HostShareBoundaryLink = {
    relay: link.relay,
    settings: { ...link.settings, onDeviceLinkSettingChanged: listener => counted(link.settings.onDeviceLinkSettingChanged(listener)) },
  };
  const supply = createHostProviderShareBoundary({
    services: {
      profileDir: f.profile, account: { authenticated: true, realm: 'global' }, currentDeviceId: 'this-mac', eventHub: createEventHub(),
      profileHolds: f.services().profileHolds, profileWritableListeners: new Set(),
      inputQueue: { isHeldForDesktop: () => f.state.held, profileHoldGeneration: f.holdGeneration },
    },
    deviceLink: () => watched,
    onDeviceLinkReplaced: () => () => {},
    onDesktopSettingsCommitted: listener => counted(f.runtime().onDesktopSettingsCommitted(listener)),
  });
  t.after(() => supply.close());
  const lifecycle = createHostShareLifecycle({
    ...supply.lifecycle, userDataDir: f.profile, onMembershipChange: () => () => {},
    effects: {
      activeControllers: () => [], async forgetDirect() { return false; }, async abortControllers() {}, async purgeControllers() {},
      async pruneReshares() {}, async reconcileLinked() {}, async withWriter(work) { await work(() => {}); },
    },
    lists: {
      ...supply.lifecycle.lists,
      serverApi: createHostServerApi({ token: () => 'synthetic-boundary-token', refresh: async () => false, invalidate: async () => {}, locale: () => 'en' }),
    },
    owned: { ...supply.lifecycle.owned, remoteControlEnabled: () => true, providerRemote: () => true },
    directory: { revocation: () => null, read: async () => { throw new Error('Unexpected directory read'); } },
  });
  t.after(() => lifecycle.stop());
  await lifecycle.start();
  let announced = 0;
  supply.lifecycle.onBoundary(() => { announced++; });
  const generation = async () => {
    await lifecycle.refresh();
    const live = lifecycle.live();
    assert.ok(live);
    assert.equal(live.current(), true);
    announced = 0;
    return live;
  };
  const roundTrip = async () => {
    await f.desk.writeDeviceLinkSetting('agentNetOnlyEncrypted', true);
    await f.desk.writeDeviceLinkSetting('agentNetOnlyEncrypted', false);
  };

  let earlier = await generation();
  await roundTrip();
  await hostWrites(f, f.current()!);
  assert.ok(announced > 0, 'the round trip before any window connected was announced');
  assert.equal(earlier.current(), false);

  earlier = await generation();
  const win = f.openWindow();
  assert.deepEqual([announced, earlier.current()], [0, true]);
  await roundTrip();
  await hostWrites(f, f.current()!);
  assert.ok(announced > 0, 'the round trip hidden behind a Host write was announced');
  assert.equal(earlier.current(), false);

  earlier = await generation();
  const observation = await win.observe();
  await f.desk.setDeviceControlEnabled('unrelated-device', false);
  await observation.settled();
  assert.deepEqual([announced, earlier.current()], [0, true]);
  await roundTrip();
  await observation.settled();
  assert.ok(announced > 0, 'the confirmed round trip was announced');
  assert.equal(earlier.current(), false);

  earlier = await generation();
  win.drop();
  assert.deepEqual([announced, earlier.current()], [0, true]);
  await roundTrip();
  assert.equal(announced, 0);
  f.openWindow(2);
  assert.ok(announced > 0, 'the round trip during the interruption was announced when the window came back');
  assert.equal(earlier.current(), false);

  earlier = await generation();
  assert.equal(ports, 2);
  supply.close();
  assert.equal(ports, 0);
  assert.equal(earlier.current(), false);
  announced = 0;
  await roundTrip();
  f.openWindow(3);
  assert.equal(announced, 0);
});

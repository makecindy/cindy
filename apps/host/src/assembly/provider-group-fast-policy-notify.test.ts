import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import type { ProviderView } from '@cindy/model-providers';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { setActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { providerFastPolicy } from '../../../desktop/src/main/maker-host/provider-fast-policy-store.js';
import { createSubscriptionFastPolicies } from '../../../desktop/src/main/maker-host/subscriptionFastPolicyCore.js';
import { createSubscriptionFastRequestPolicy } from '../../../desktop/src/main/maker-host/subscriptionFastRequestCore.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import {
  createProviderGroupHostInputs,
  type ProviderGroupOwnerInputs,
} from '../agent/wave4/providerGroup/hostInputsCore.js';
import type { FastPolicyNotifyContext } from '../agent/wave4/providerGroup/fastPolicyNotifyCore.js';
import { createProviderShareOwnerLocal } from '../agent/wave4/providerShareOwnerLocalCore.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostGroupStorage } from './provider-group-storage.js';
import { createHostProviderShareOwnerLocal } from './provider-share-owner-local.js';
import {
  createHostProviderGroupFastPolicyNotify,
  type HostProviderGroupFastPolicyGroupOwner,
} from './provider-group-fast-policy-notify.js';

const OPENAI = {
  id: 'openai',
  name: 'ChatGPT',
  source: 'builtin',
  auth: { method: 'oauth' },
  subscriptionPool: 'openai',
  connected: true,
  agents: ['codex'],
  models: {
    codex: [
      {
        id: 'gpt-5',
        name: 'GPT-5',
        contextWindow: 200_000,
        supportsFastMode: true,
        supportsUltrafastMode: true,
        efforts: [],
        defaultEffort: null,
      },
    ],
  },
  routing: { codex: {} },
} as unknown as ProviderView;

const API_KEY = {
  id: 'custom-key',
  name: 'Custom Key',
  source: 'user',
  auth: { method: 'apiKey' },
  connected: true,
  agents: ['codex'],
  models: { codex: [{ id: 'gpt-5', name: 'GPT-5', contextWindow: 100_000, efforts: [], defaultEffort: null }] },
  routing: { codex: {} },
} as unknown as ProviderView;

function createJointFixture(t: TestContext, options?: {
  ownerId?: string;
  withM4?: boolean;
  useUnmodifiedOwnerLocal?: boolean;
  wrapStoreSpy?: boolean;
}) {
  const cleanup = lifoCleanup(t);
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'host-m4-fast-policy-'));
  cleanup.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  configureAppDataDir(dir);
  const initialOwner = options?.ownerId ?? 'owner-a';
  configureHostOwner({ userDataDir: dir, ownerId: initialOwner, mode: 'cloud' });
  cleanup.after(() => configureHostOwner({ userDataDir: dir, ownerId: null }));
  setActiveCatalog({ providers: [OPENAI, API_KEY] } as never);

  const writerPolicy = {
    check() {
      if (state.held || state.boundaryPending) {
        throw Object.assign(new Error('Profile is held'), { code: 'PRECONDITION_FAILED' });
      }
    },
    withAvailabilityPolicyMutation: <T>(_providerId: string | undefined, work: () => Promise<T>) => work(),
  };
  const storage = createHostGroupStorage(() => writerPolicy);
  const state = {
    held: false,
    holdGeneration: 1,
    boundaryPending: false,
    groupLive: true,
    notifyCalls: 0,
    storeWrites: 0,
    sharePushes: [] as string[],
    notifyErrors: [] as Array<{ error: unknown; context: FastPolicyNotifyContext }>,
    afterStoreSet: null as (() => Promise<void> | void) | null,
    beforeNotifyGroup: null as (() => Promise<void> | void) | null,
  };

  function openGroupOwner(ownerId: string) {
    const fastPolicies = createSubscriptionFastPolicies({
      readProviderGroup: storage.groups.readProviderGroup,
      readProviderGroupBinding: storage.bindings.readProviderGroupBinding,
    });
    const requestPolicy = createSubscriptionFastRequestPolicy({
      createSubscriptionFastPolicy: fastPolicies.createSubscriptionFastPolicy,
    });
    let live = true;
    const inputs = createProviderGroupHostInputs({
      owner: () => ({
        usage: null,
        providerConfig: null,
        codexRuntime: {
          fastPolicies: {
            async notifySubscriptionFastPolicyChanged() {
              state.notifyCalls++;
              if (state.beforeNotifyGroup) await state.beforeNotifyGroup();
              await fastPolicies.notifySubscriptionFastPolicyChanged();
            },
          },
        },
        confirmations: null,
        agentGraph: null,
      }),
      runtime: {
        listLocalProviders: async () => [OPENAI, API_KEY],
        pluginGroups: null,
        localDeviceName: () => 'host-local',
        localAppVersion: () => '1.0.0',
        deviceLinkEndpoint: () => 'https://example.invalid',
        readSubscriptionPoolUsage: async () => undefined,
      },
      readProviderGroupBinding: storage.bindings.readProviderGroupBinding,
      readSessionRow: async () => null,
      readPoolView: () => ({ accounts: [], defaultAccountId: null }) as never,
      readLocalLoadRoutes: async () => [],
      eligibility: {
        isPaused: () => false,
        readSession: async () => null,
        isShared: () => false,
        goal: () => null,
        companionShadow: () => null,
        readCompanion: async () => null,
        ownsCompanionInput: () => false,
        ownsScheduledQuotaInput: () => false,
      },
      ownerKey: activeOwnerScopeKey,
      currentDeviceId: () => 'self-device',
      credentials: () => null,
      isQueuedTurnRunning: () => false,
      captureBroadcastScope: () => () => true,
      publish: () => undefined,
      tapBroadcast: () => undefined,
    });
    const opened: ProviderGroupOwnerInputs = inputs.open({
      live: () => live && state.groupLive,
      stamp: { dataOwnerId: ownerId, ownerGeneration: 1 },
      link: null,
    });
    return {
      ownerId,
      fastPolicies,
      requestPolicy,
      inputs: opened,
      retire() { live = false; },
    };
  }

  let currentGroup = openGroupOwner(initialOwner);
  let activeGroupHandle: HostProviderGroupFastPolicyGroupOwner | null = currentGroup.inputs;

  const store = options?.wrapStoreSpy
    ? {
        allows: (providerId: string) => providerFastPolicy.allows(providerId),
        async set(providerId: string, allowed: boolean, assertCurrent: () => void) {
          await providerFastPolicy.set(providerId, allowed, assertCurrent);
          state.storeWrites++;
          if (state.afterStoreSet) await state.afterStoreSet();
        },
      }
    : undefined;

  const notifier = createHostProviderGroupFastPolicyNotify({
    ...(store ? { store } : {}),
    isBoundaryPending: () => state.boundaryPending,
    isProfileHeld: () => state.held,
    holdGeneration: () => state.holdGeneration,
    groupOwner: () => activeGroupHandle,
    afterShareChanged(providerId, assertScope) {
      assertScope();
      state.sharePushes.push(`owned:${providerId}`, `provider:${providerId}`, `catalog:${providerId}`);
    },
    onNotifyError(error, context) {
      state.notifyErrors.push({ error, context });
    },
  });
  cleanup.after(() => notifier.close());

  const captureOwner = () => {
    const owner = activeOwnerScopeKey();
    const holdGen = state.holdGeneration;
    return () => {
      if (activeOwnerScopeKey() !== owner || state.held || state.holdGeneration !== holdGen || state.boundaryPending) {
        throw Object.assign(new Error('Provider share scope changed'), { code: 'PRECONDITION_FAILED' });
      }
    };
  };
  const assertCurrent = () => {
    if (state.held || state.boundaryPending) {
      throw Object.assign(new Error('Profile is held'), { code: 'PRECONDITION_FAILED' });
    }
  };

  const ownerLocal = options?.withM4 === false
    ? createHostProviderShareOwnerLocal({
        listProviders: async () => [OPENAI, API_KEY],
        async fastPolicyChanged(providerId, assertScope) {
          assertScope();
          state.sharePushes.push(`owned:${providerId}`, `provider:${providerId}`, `catalog:${providerId}`);
        },
        captureOwner,
        assertCurrent,
      })
    : options?.useUnmodifiedOwnerLocal
      ? createHostProviderShareOwnerLocal({
          listProviders: async () => [OPENAI, API_KEY],
          fastPolicyChanged: notifier.notifyAfterCommittedWrite,
          captureOwner,
          assertCurrent,
        })
      : createProviderShareOwnerLocal({
          listProviders: async () => [OPENAI, API_KEY],
          fastPolicy: notifier.fastPolicy,
          fastPolicyChanged: notifier.fastPolicyChanged,
          captureOwner,
          assertCurrent,
        });

  const registration = { documentId: 'doc-1', clientId: 'client-1', ownerKey: activeOwnerScopeKey() } as never;
  const scope = { assertCurrent, registration } as never;

  async function runShareAction(raw: Record<string, unknown>, commitCheck: () => void = assertCurrent) {
    const port = ownerLocal(registration, String(raw.action));
    assert.ok(port, `missing port for ${String(raw.action)}`);
    const prepared = await port.prepare(raw, scope);
    if ('result' in prepared) return prepared.result;
    return prepared.commit(commitCheck);
  }

  return {
    dir,
    cleanup,
    storage,
    state,
    notifier,
    get group() { return currentGroup; },
    setGroupHandle(next: HostProviderGroupFastPolicyGroupOwner | null) { activeGroupHandle = next; },
    switchOwner(nextOwnerId: string) {
      currentGroup.retire();
      configureHostOwner({ userDataDir: dir, ownerId: nextOwnerId, mode: 'cloud' });
      currentGroup = openGroupOwner(nextOwnerId);
      activeGroupHandle = currentGroup.inputs;
      return currentGroup;
    },
    rotateGroupOwner() {
      currentGroup.retire();
      currentGroup = openGroupOwner(currentGroup.ownerId);
      activeGroupHandle = currentGroup.inputs;
      return currentGroup;
    },
    setHeld(next: boolean) {
      state.held = next;
      if (next) state.holdGeneration++;
    },
    setFastPolicy: (providerId: string, allowFast: boolean, check?: () => void) =>
      runShareAction({ action: 'set-fast-policy', providerId, allowFast }, check),
    getFastPolicy: (providerId: string) =>
      runShareAction({ action: 'get-fast-policy', providerId }),
    policyFilePath: () => ownerScopedUserDataPath('provider-fast-policy.json'),
  };
}

test('M4 fast policy notifier stays dormant: only the dormant session hooks import it and cutover channels stay unregistered', () => {
  const hostSrc = path.join(import.meta.dirname, '..');
  const importers = fs.readdirSync(hostSrc, { recursive: true }).map(String)
    .filter(file => /\.(m?[jt]s)$/.test(file) && !/\.test\.m?[jt]s$/.test(file) && !file.startsWith('test-support'))
    .filter(file => {
      const normalized = path.normalize(file);
      if (normalized === path.join('agent', 'wave4', 'providerGroup', 'fastPolicyNotifyCore.ts')) return false;
      if (normalized === path.join('assembly', 'provider-group-fast-policy-notify.ts')) return false;
      const text = fs.readFileSync(path.join(hostSrc, file), 'utf8');
      return /fastPolicyNotifyCore|createFastPolicyChangeNotifier|provider-group-fast-policy-notify|createHostProviderGroupFastPolicyNotify/.test(text);
    });
  assert.deepEqual(importers, [path.join('assembly', 'provider-share-session-hooks.ts')]);
  assert.equal(HOST_IPC_ENTRIES.some(entry => entry.channel === 'provider-group:command'), false);
  assert.equal(HOST_IPC_ENTRIES.some(entry => entry.channel === 'provider-share:command'), false);
  assert.throws(
    () => createHostProviderGroupFastPolicyNotify({ isProfileHeld: () => false, holdGeneration: () => 1 }),
    { code: 'INVALID_PARAMS' },
  );
});

test('reproduces stale group view without M4, then refreshes once per real change through the unique store with M4', async t => {
  const red = createJointFixture(t, { ownerId: 'owner-red-inline', withM4: false });
  await red.storage.groups.writeProviderGroup('openai', {
    strategy: 'expiring',
    autoSwitch: true,
    allowFast: true,
    members: [{ key: 'local', kind: 'local', agentDeviceId: null, providerId: 'openai', limit: 4, weight: 1, paused: false }],
  });
  await red.storage.bindings.writeProviderGroupBinding('s-red', { providerId: 'openai', memberKey: 'local', groupDeviceId: null });
  const redPolicy = red.group.fastPolicies.createSubscriptionFastPolicy('s-red', () => 'openai');
  let redRefreshes = 0;
  red.cleanup.after(redPolicy.subscribe(async () => { redRefreshes++; }));
  assert.equal(redPolicy.isAllowed(), true);
  assert.deepEqual(await red.setFastPolicy('openai', false), { supported: true, allowFast: false });
  assert.equal(providerFastPolicy.allows('openai'), false);
  assert.equal(redRefreshes, 0, 'baseline without M4 leaves group subscriber unrefreshed');

  const f = createJointFixture(t, { ownerId: 'owner-green', withM4: true });
  await f.storage.groups.writeProviderGroup('openai', {
    strategy: 'expiring',
    autoSwitch: true,
    allowFast: true,
    members: [{ key: 'local', kind: 'local', agentDeviceId: null, providerId: 'openai', limit: 4, weight: 1, paused: false }],
  });
  await f.storage.bindings.writeProviderGroupBinding('s-green', { providerId: 'openai', memberKey: 'local', groupDeviceId: null });

  const sessionPolicy = f.group.fastPolicies.createSubscriptionFastPolicy('s-green', () => 'openai');
  const seenStates: boolean[] = [];
  f.cleanup.after(sessionPolicy.subscribe(async () => { seenStates.push(sessionPolicy.isAllowed()); }));

  assert.equal(sessionPolicy.isAllowed(), true);
  assert.equal(f.group.requestPolicy.subscriptionRequestAllowsFast('s-green', 'openai'), true);
  assert.deepEqual(f.group.fastPolicies.projectSubscriptionFastPolicy(OPENAI).subscriptionFastPolicy, {
    allowFast: true,
    groupAllowsFast: true,
  });

  assert.deepEqual(await f.setFastPolicy('openai', true), { supported: true, allowFast: true });
  assert.equal(f.state.notifyCalls, 0);
  assert.deepEqual(seenStates, []);
  assert.deepEqual(f.state.sharePushes, []);

  assert.deepEqual(await f.setFastPolicy('openai', false), { supported: true, allowFast: false });
  assert.equal(f.state.notifyCalls, 1);
  assert.deepEqual(seenStates, [false]);
  assert.equal(f.state.sharePushes.length, 3);
  assert.equal(sessionPolicy.isAllowed(), false);
  assert.equal(sessionPolicy.isRequestAllowed?.(), false);
  assert.equal(f.group.requestPolicy.subscriptionRequestAllowsFast('s-green', 'openai'), false);
  const projectedOff = f.group.fastPolicies.projectSubscriptionFastPolicy(OPENAI);
  assert.deepEqual(projectedOff.subscriptionFastPolicy, { allowFast: false, groupAllowsFast: true });
  assert.equal(projectedOff.models.codex?.[0]?.supportsFastMode, false);
  assert.equal(projectedOff.models.codex?.[0]?.supportsUltrafastMode, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.policyFilePath(), 'utf8')), { providers: { openai: false } });
  assert.deepEqual(await f.getFastPolicy('openai'), { supported: true, allowFast: false });
  assert.equal(f.state.notifyCalls, 1);

  assert.deepEqual(await f.setFastPolicy('openai', false), { supported: true, allowFast: false });
  assert.equal(f.state.notifyCalls, 1);
  assert.deepEqual(seenStates, [false]);
  assert.equal(f.state.sharePushes.length, 3);

  assert.deepEqual(await f.setFastPolicy('openai', true), { supported: true, allowFast: true });
  assert.equal(f.state.notifyCalls, 2);
  assert.deepEqual(seenStates, [false, true]);
  assert.equal(sessionPolicy.isAllowed(), true);
  assert.equal(f.group.requestPolicy.subscriptionRequestAllowsFast('s-green', 'openai'), true);
  const projectedOn = f.group.fastPolicies.projectSubscriptionFastPolicy(OPENAI);
  assert.deepEqual(projectedOn.subscriptionFastPolicy, { allowFast: true, groupAllowsFast: true });
  assert.equal(projectedOn.models.codex?.[0]?.supportsFastMode, true);
});

test('refused writes and corrupt policy storage never notify or overwrite disk', async t => {
  const f = createJointFixture(t, { ownerId: 'owner-refuse', withM4: true });
  await assert.rejects(f.setFastPolicy('custom-key', false), { code: 'INVALID_PARAMS' });
  await assert.rejects(f.setFastPolicy('acp-plugin:demo:engine', false), { code: 'INVALID_PARAMS' });
  assert.equal(f.state.notifyCalls, 0);

  const file = f.policyFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{corrupt json', 'utf8');
  await assert.rejects(f.setFastPolicy('openai', false), /unreadable|could not be read/);
  await assert.rejects(f.setFastPolicy('openai', true), /unreadable|could not be read/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{corrupt json');
  assert.equal(f.state.notifyCalls, 0);
  assert.equal(providerFastPolicy.allows('openai'), false);
});

test('hold, hold generation bump, owner switch and group owner rotation never pollute the current view', async t => {
  const f = createJointFixture(t, { ownerId: 'owner-1', withM4: true, wrapStoreSpy: true });
  const policy1 = f.group.fastPolicies.createSubscriptionFastPolicy('s1', () => 'openai');
  let refreshes1 = 0;
  f.cleanup.after(policy1.subscribe(async () => { refreshes1++; }));

  f.setHeld(true);
  await assert.rejects(f.setFastPolicy('openai', false), { code: 'PRECONDITION_FAILED' });
  assert.equal(f.state.storeWrites, 0);
  assert.equal(f.state.notifyCalls, 0);
  assert.equal(refreshes1, 0);
  assert.equal(policy1.isAllowed(), true);
  f.setHeld(false);

  let owner2Refreshes = 0;
  let policy2!: ReturnType<typeof f.group.fastPolicies.createSubscriptionFastPolicy>;
  f.state.afterStoreSet = () => {
    const next = f.switchOwner('owner-2');
    policy2 = next.fastPolicies.createSubscriptionFastPolicy('s2', () => 'openai');
    f.cleanup.after(policy2.subscribe(async () => { owner2Refreshes++; }));
  };
  await assert.rejects(f.setFastPolicy('openai', false), { code: 'PRECONDITION_FAILED' });
  f.state.afterStoreSet = null;
  assert.equal(f.state.notifyCalls, 0);
  assert.equal(owner2Refreshes, 0);
  assert.equal(policy2.isAllowed(), true);
  assert.equal(providerFastPolicy.allows('openai'), true);

  const scope = () => undefined;
  await f.notifier.fastPolicy.save('openai', false, scope);
  f.setHeld(true);
  f.setHeld(false);
  await f.notifier.fastPolicyChanged('openai', scope);
  assert.equal(f.state.notifyCalls, 0);
  assert.equal(owner2Refreshes, 0);

  const scope2 = () => undefined;
  await f.notifier.fastPolicy.save('openai', true, scope2);
  f.rotateGroupOwner();
  await f.notifier.fastPolicyChanged('openai', scope2);
  assert.equal(f.state.notifyCalls, 0);

  f.setHeld(true);
  const file = f.policyFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ providers: { openai: false } }), 'utf8');
  const bumped = new Date(Date.now() + 2_000);
  fs.utimesSync(file, bumped, bumped);
  f.setHeld(false);
  const policyAfterHold = f.group.fastPolicies.createSubscriptionFastPolicy('s-after-hold', () => 'openai');
  const afterHoldSeen: boolean[] = [];
  f.cleanup.after(policyAfterHold.subscribe(async () => { afterHoldSeen.push(policyAfterHold.isAllowed()); }));
  assert.equal(policyAfterHold.isAllowed(), false);
  assert.deepEqual(await f.setFastPolicy('openai', false), { supported: true, allowFast: false });
  assert.equal(f.state.notifyCalls, 0);
  assert.deepEqual(afterHoldSeen, []);
  assert.deepEqual(await f.setFastPolicy('openai', true), { supported: true, allowFast: true });
  assert.equal(f.state.notifyCalls, 1);
  assert.deepEqual(afterHoldSeen, [true]);

  f.setGroupHandle(null);
  assert.deepEqual(await f.setFastPolicy('openai', false), { supported: true, allowFast: false });
  assert.equal(f.state.notifyCalls, 1);
  assert.equal(f.state.notifyErrors.length, 0);
  assert.equal(providerFastPolicy.allows('openai'), false);
});

test('notification failure and retired group owner never reject a committed write or replay it', async t => {
  const f = createJointFixture(t, { ownerId: 'owner-fail', withM4: true, wrapStoreSpy: true });
  const failingPolicy = f.group.fastPolicies.createSubscriptionFastPolicy('s-fail', () => 'openai');
  const siblingPolicy = f.group.fastPolicies.createSubscriptionFastPolicy('s-ok', () => 'openai');
  let siblingRefreshes = 0;
  f.cleanup.after(failingPolicy.subscribe(async () => { throw new Error('native session busy'); }));
  f.cleanup.after(siblingPolicy.subscribe(async () => { siblingRefreshes++; }));

  const result = await f.setFastPolicy('openai', false);
  assert.deepEqual(result, { supported: true, allowFast: false });
  assert.equal(f.state.storeWrites, 1);
  assert.equal(f.state.notifyCalls, 1);
  assert.equal(siblingRefreshes, 1);
  assert.equal(f.state.notifyErrors.length, 1);
  assert.match(String(f.state.notifyErrors[0]!.error), /native session busy/);
  assert.equal(failingPolicy.isAllowed(), false);
  assert.equal(siblingPolicy.isAllowed(), false);

  f.group.retire();
  const result2 = await f.setFastPolicy('openai', true);
  assert.deepEqual(result2, { supported: true, allowFast: true });
  assert.equal(f.state.storeWrites, 2);
  assert.equal(f.state.notifyCalls, 1, 'retired hostInputsCore refuses before touching codexRuntime.fastPolicies');
  assert.equal(f.state.notifyErrors.length, 2);
  assert.match(String(f.state.notifyErrors[1]!.error), /Provider group owner retired/);
  assert.equal(providerFastPolicy.allows('openai'), true);
});

test('drop-in notifyAfterCommittedWrite works with unmodified createHostProviderShareOwnerLocal', async t => {
  const f = createJointFixture(t, { ownerId: 'owner-dropin', withM4: true, useUnmodifiedOwnerLocal: true });
  const policy = f.group.fastPolicies.createSubscriptionFastPolicy('s-dropin', () => 'openai');
  const seen: boolean[] = [];
  f.cleanup.after(policy.subscribe(async () => { seen.push(policy.isAllowed()); }));

  assert.equal(f.notifier.observe('openai'), true);
  assert.deepEqual(await f.setFastPolicy('openai', true), { supported: true, allowFast: true });
  assert.equal(f.state.notifyCalls, 0);
  assert.deepEqual(seen, []);

  assert.deepEqual(await f.setFastPolicy('openai', false), { supported: true, allowFast: false });
  assert.equal(f.state.notifyCalls, 1);
  assert.deepEqual(seen, [false]);

  assert.deepEqual(await f.setFastPolicy('openai', false), { supported: true, allowFast: false });
  assert.equal(f.state.notifyCalls, 1);
  assert.deepEqual(seen, [false]);

  assert.deepEqual(await f.setFastPolicy('openai', true), { supported: true, allowFast: true });
  assert.equal(f.state.notifyCalls, 2);
  assert.deepEqual(seen, [false, true]);
});

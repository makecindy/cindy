import assert from 'node:assert/strict';
import test from 'node:test';

import { DeviceLinkError, type InvokeResultPayload } from '@cindy/device-link';
import type { Schedule, ScriptCapability } from '@cindy/maker-scheduler';
import { SchedulerScriptCapabilityBroker } from '../../../desktop/src/main/scheduler-host/script-capability-broker.js';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { PROVIDER_ACCOUNT_USAGE_CHANNEL, SUBSCRIPTION_ACCOUNTS_CHANNEL } from '../../../desktop/src/shared/subscriptionAccounts.js';
import { createHostScriptSubscriptionUsage, type HostScriptUsageLink } from './hostScriptSubscriptionUsageCore.ts';

const SCHEDULE = { id: 'schedule-1', name: 'usage digest', workingDir: '' } as Schedule;
const SENSITIVE = ['person@example.invalid', '/Users/someone/.claude', 'fp-0123456789abcdef', 'sk-live-secret'];

function account(overrides: Record<string, unknown> = {}) {
  return {
    providerId: 'anthropic', provider: 'anthropic', accountId: 'default', status: 'connected',
    plan: { type: null, tier: null, email: SENSITIVE[0] },
    windows: [{ id: 'five_hour', usedPercent: 40, windowMinutes: 300, resetsAt: 1_900_000_000, updatedAt: 1_800_000_000, token: SENSITIVE[3] }],
    updatedAt: 1_800_000_000, usageStatus: 'stale',
    email: SENSITIVE[0], configDir: SENSITIVE[1], identityFingerprint: SENSITIVE[2], credential: SENSITIVE[3],
    ...overrides,
  };
}

const PROJECTED = {
  providerId: 'anthropic', provider: 'anthropic', accountId: 'default', status: 'connected', plan: { type: null, tier: null },
  windows: [{ id: 'five_hour', usedPercent: 40, windowMinutes: 300, resetsAt: 1_900_000_000, updatedAt: 1_800_000_000 }],
  updatedAt: 1_800_000_000, usageStatus: 'stale',
};

function fixture() {
  const state = {
    owner: 'signed-in:owner-1:1' as string | null, boundary: false, held: false, hold: 1, access: 1, connection: 1,
    refuse: false, reply: { ok: true, result: { accounts: [account()] } } as InvokeResultPayload,
    throws: undefined as unknown, local: [account()] as unknown[],
    beforeSend: undefined as (() => void) | undefined, afterOpen: undefined as (() => void) | undefined,
    afterSend: undefined as (() => void) | undefined,
  };
  const log: string[] = [];
  const sent: Array<{ peer: string; channel: string; args: unknown[]; noResultCache?: boolean }> = [];
  const link: HostScriptUsageLink = {
    captureRemoteAgentAccess(peer, readOnly) {
      log.push(`capture:${peer}:${readOnly === true}`);
      if (state.refuse) throw createIpcError('PERMISSION_DENIED', 'Execution computer authorization changed or is unavailable');
      const access = state.access, connection = state.connection;
      const check = () => {
        if (state.access !== access) throw createIpcError('PERMISSION_DENIED', 'Execution computer authorization changed or is unavailable');
      };
      return Object.assign(check, {
        assertDeliveryCurrent() {
          check();
          if (state.connection !== connection) throw createIpcError('PERMISSION_DENIED', 'Execution computer delivery is no longer authorized');
        },
      });
    },
    async invokeRemoteAgent(peer, channel, args, options) {
      state.beforeSend?.();
      options?.beforeDispatch?.();
      state.afterOpen?.();
      options?.beforeDispatch?.();
      sent.push({ peer, channel, args, noResultCache: options?.noResultCache });
      state.afterSend?.();
      if (state.throws) throw state.throws;
      return state.reply;
    },
  };
  let currentLink: HostScriptUsageLink | null = link;
  const usage = createHostScriptSubscriptionUsage({
    ownerKey: () => state.owner,
    boundaryPending: () => state.boundary,
    held: () => state.held,
    holdGeneration: () => state.hold,
    selfDeviceId: () => 'host-self',
    async readLocal(providerId) {
      log.push(`local:${providerId ?? '*'}`);
      state.afterSend?.();
      return { scope: 'local', accounts: state.local };
    },
    link: () => currentLink,
  });
  const broker = new SchedulerScriptCapabilityBroker({}, {
    findTrustedXdGhostForScript: () => null, findTrustedPublicFeishuGhostForScript: () => null,
    isScriptGhostAccountConnected: () => false, getGhostCardService: () => null as never, getGhostPipeDispatcher: () => null as never,
    tryGetOrcaCollabService: () => null, getSessionRowSnapshotStrict: (() => null) as never,
    restoreArchivedSessionForSend: async () => {}, subscriptionUsage: usage,
  });
  const call = (method: string, params: Record<string, unknown> = {}, granted: ScriptCapability[] = ['usage.read']) =>
    broker.call({ method, params }, new Set(granted), { schedule: SCHEDULE, runId: 'run-1' });
  return { state, log, sent, call, link, usage, replaceLink: (next: HostScriptUsageLink | null) => { currentLink = next; } };
}

function code(expected: string) {
  return (error: { code?: string }) => error.code === expected;
}

test('host.capabilities reports only the subscription usage read as available on the Host', async () => {
  const f = fixture();
  const catalog = await f.call('host.capabilities', {}, ['usage.read', 'settings.read', 'sessions.dispatch']) as {
    methods: Array<{ method: string; available: boolean }>;
  };
  const available = Object.fromEntries(catalog.methods
    .filter(entry => /^(usage|settings|sessions)\./.test(entry.method)).map(entry => [entry.method, entry.available]));
  assert.equal(available['usage.get_subscription_usage'], true);
  assert.equal(available['usage.get_provider_usage_history'], false);
  assert.equal(available['usage.get_provider_group'], false);
  assert.equal(available['settings.list_provider_share_members'], false);
  assert.equal(available['settings.get_provider_share_model_access'], false);
  const ungranted = await f.call('host.capabilities', {}, []) as { methods: Array<{ method: string; available: boolean }> };
  assert.equal(ungranted.methods.find(entry => entry.method === 'usage.get_subscription_usage')?.available, false);
  assert.deepEqual(f.log, []);
});

test('without usage.read the read is denied, and the other usage and settings reads stop before any request', async () => {
  const f = fixture();
  await assert.rejects(f.call('usage.get_subscription_usage', {}, ['github.read']), code('CAPABILITY_DENIED'));
  for (const device of [undefined, 'desk-2']) {
    const params = { providerId: 'anthropic', ...(device ? { device } : {}) };
    await assert.rejects(f.call('usage.get_provider_usage_history', params), code('UNSUPPORTED_CAPABILITY'));
    await assert.rejects(f.call('usage.get_provider_group', params), code('UNSUPPORTED_CAPABILITY'));
    await assert.rejects(f.call('settings.list_provider_share_members', device ? { device } : {}, ['settings.read']), code('UNSUPPORTED_CAPABILITY'));
    await assert.rejects(f.call('settings.get_provider_share_model_access',
      { providerId: 'anthropic', memberId: 'member', ...(device ? { device } : {}) }, ['settings.read']), code('UNSUPPORTED_CAPABILITY'));
  }
  assert.deepEqual(f.log, []);
  assert.deepEqual(f.sent, []);
});

test('a local read returns only the whitelisted projection of the stored snapshot', async () => {
  const f = fixture();
  const result = await f.call('usage.get_subscription_usage', { providerId: 'anthropic' });
  assert.deepEqual(result, { scope: 'local', accounts: [PROJECTED] });
  for (const value of SENSITIVE) assert.ok(!JSON.stringify(result).includes(value), value);
  assert.deepEqual(await f.call('usage.get_subscription_usage', { device: 'host-self' }), { scope: 'local', accounts: [PROJECTED] });
  assert.deepEqual(f.log, ['local:anthropic', 'local:*']);
  assert.deepEqual(f.sent, []);
});

test('an account switch, boundary or hold during a local read refuses the result', async () => {
  for (const change of [
    (s: ReturnType<typeof fixture>['state']) => { s.owner = 'signed-in:owner-2:1'; },
    (s: ReturnType<typeof fixture>['state']) => { s.boundary = true; },
    (s: ReturnType<typeof fixture>['state']) => { s.held = true; },
    (s: ReturnType<typeof fixture>['state']) => { s.hold += 1; },
  ]) {
    const f = fixture();
    f.state.afterSend = () => change(f.state);
    await assert.rejects(f.call('usage.get_subscription_usage'), code('SUBSCRIPTION_USAGE_UNAVAILABLE'));
  }
  const held = fixture();
  held.state.held = true;
  await assert.rejects(held.call('usage.get_subscription_usage'), code('PRECONDITION_FAILED'));
  assert.deepEqual(held.log, []);
});

test('a remote read goes to the same-account computer over the subscription channel and is reprojected', async () => {
  const f = fixture();
  const result = await f.call('usage.get_subscription_usage', { providerId: 'anthropic', device: 'desk-2' });
  assert.deepEqual(result, { scope: 'remote', device: 'desk-2', accounts: [PROJECTED] });
  for (const value of SENSITIVE) assert.ok(!JSON.stringify(result).includes(value), value);
  assert.deepEqual(f.sent, [{ peer: 'desk-2', channel: SUBSCRIPTION_ACCOUNTS_CHANNEL,
    args: [{ action: 'usage', providerId: 'anthropic' }], noResultCache: true }]);
  assert.deepEqual(f.log, ['capture:desk-2:true', 'capture:desk-2:true', 'capture:desk-2:true']);
});

test('the Host script subscription port rejects the provider account channel before dispatch', async () => {
  const f = fixture();
  assert.ok(f.usage.remoteUsage);
  await assert.rejects(f.usage.remoteUsage('desk-2', PROVIDER_ACCOUNT_USAGE_CHANNEL, {}, f.usage.captureScope()), code('CHANNEL_NOT_ALLOWED'));
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.log, []);
});

test('offline, older and unauthorized computers map to the public remote errors', async () => {
  const offline = fixture();
  offline.state.throws = new DeviceLinkError('DEVICE_OFFLINE', 'offline');
  await assert.rejects(offline.call('usage.get_subscription_usage', { device: 'desk-2' }), code('REMOTE_DEVICE_OFFLINE'));
  const older = fixture();
  older.state.reply = { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'unknown channel' } };
  await assert.rejects(older.call('usage.get_subscription_usage', { device: 'desk-2' }), code('REMOTE_UNSUPPORTED'));
  const refused = fixture();
  refused.state.refuse = true;
  await assert.rejects(refused.call('usage.get_subscription_usage', { device: 'shared-peer' }), code('REMOTE_DISABLED'));
  assert.deepEqual(refused.sent, []);
  const unlinked = fixture();
  unlinked.replaceLink(null);
  await assert.rejects(unlinked.call('usage.get_subscription_usage', { device: 'desk-2' }), code('REMOTE_UNAVAILABLE'));
});

test('an account switch, hold or revoked access before dispatch stops the remote request', async () => {
  for (const change of [
    (s: ReturnType<typeof fixture>['state']) => { s.owner = 'signed-in:owner-2:1'; },
    (s: ReturnType<typeof fixture>['state']) => { s.held = true; },
    (s: ReturnType<typeof fixture>['state']) => { s.access += 1; },
  ]) {
    const f = fixture();
    f.state.afterOpen = () => change(f.state);
    await assert.rejects(f.call('usage.get_subscription_usage', { device: 'desk-2' }));
    assert.deepEqual(f.sent, []);
  }
});

test('a reply that arrives after the connection, authorization, account or link changed is not delivered', async () => {
  for (const change of [
    (f: ReturnType<typeof fixture>) => { f.state.connection += 1; },
    (f: ReturnType<typeof fixture>) => { f.state.access += 1; },
    (f: ReturnType<typeof fixture>) => { f.state.owner = 'signed-in:owner-2:1'; },
    (f: ReturnType<typeof fixture>) => { f.replaceLink(null); },
    (f: ReturnType<typeof fixture>) => { f.replaceLink({ ...f.link }); },
  ]) {
    const f = fixture();
    f.state.afterSend = () => change(f);
    await assert.rejects(f.call('usage.get_subscription_usage', { device: 'desk-2' }), (error: { code?: string }) =>
      error.code === 'REMOTE_DISABLED' || error.code === 'SUBSCRIPTION_USAGE_UNAVAILABLE');
    assert.equal(f.sent.length, 1);
  }
});

test('a remote reply with an unexpected account shape is a failed read, not a partial pass-through', async () => {
  for (const accounts of [undefined, 'nope', [account({ provider: 'other' })], [account({ windows: [{ usedPercent: 1 }] })], [{ email: SENSITIVE[0] }]]) {
    const f = fixture();
    f.state.reply = { ok: true, result: { accounts } };
    await assert.rejects(f.call('usage.get_subscription_usage', { device: 'desk-2' }), code('SUBSCRIPTION_USAGE_UNAVAILABLE'));
  }
  const local = fixture();
  local.state.local = [{ email: SENSITIVE[0] }];
  await assert.rejects(local.call('usage.get_subscription_usage'), code('SUBSCRIPTION_USAGE_UNAVAILABLE'));
});

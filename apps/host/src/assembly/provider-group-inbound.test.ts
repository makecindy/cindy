import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { PROVIDER_GROUP_REMOTE_CHANNEL } from '@cindy/device-link';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import type { ProviderGroupConfig } from '../../../desktop/src/shared/providerGroup.js';
import type { ProviderGroupInboundLink } from '../agent/wave4/providerGroup/inboundCore.js';
import { PROVIDER_GROUP_COMMAND_IPC } from '../ipc-bindings/provider-group.js';
import {
  createHostProviderGroupInbound, createProviderGroupInboundManagement, HOST_PROVIDER_GROUP_INBOUND_NOTES,
  type HostProviderGroupInboundDeps,
} from './provider-group-inbound.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const hostSrc = path.resolve(here, '..');
const LOCAL = { key: 'local', kind: 'local' as const, agentDeviceId: null, providerId: 'anthropic', limit: 4, weight: 1, paused: false };
const GROUP: ProviderGroupConfig = { strategy: 'expiring', autoSwitch: true, members: [LOCAL] };
const LINK = (assertCurrent = () => {}): ProviderGroupInboundLink => ({
  controller: 'peer-1', owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 }, signal: new AbortController().signal,
  assertCurrent, assertBeforeCommit: assertCurrent,
});

function reads(calls: string[]) {
  return {
    router: { view: async (providerId: string) => { calls.push('view:' + providerId); return { providerId, config: GROUP, members: [] }; } },
    directory: { listCandidates: async () => { calls.push('candidates'); return []; } },
    readGroup: (id: string) => id === 'anthropic' ? GROUP : null,
    listGroups: () => ({ anthropic: GROUP }),
    listLocalAccounts: async () => [],
    localDeviceId: () => 'self-1',
    ownerKey: () => 'key-a',
    fastPolicyPending: () => false,
    sessionGroup: async () => ({}) as never,
    rebalanceSuggestion: async () => null as never,
    accountResult: (async () => ({})) as never,
  } as unknown as Parameters<typeof createProviderGroupInboundManagement>[0]['reads'];
}

test('management reads run through the shared executor and every write hook refuses', async () => {
  const calls: string[] = [];
  const writes = { captureLinked: () => { throw new Error('no write expected'); } };
  const management = createProviderGroupInboundManagement({ writes, reads: reads(calls) });
  const view = await management.read(LINK(), { action: 'get', providerId: 'anthropic' }) as { providerId: string };
  assert.equal(view.providerId, 'anthropic');
  assert.deepEqual(calls, ['view:anthropic']);
  await management.read(LINK(), { action: 'candidates', providerId: 'anthropic' });
  assert.deepEqual(calls, ['view:anthropic', 'candidates']);
  const gone = LINK(() => { throw new Error('peer left'); });
  await assert.rejects(management.read(gone, { action: 'get', providerId: 'anthropic' }), /peer left/);
});

test('management writes hand the verified link to the single writer and nothing else', async () => {
  const seen: unknown[] = [];
  const writes = {
    captureLinked: (link: unknown) => { seen.push(link); return async (command: unknown) => ({ providerId: 'anthropic', config: null, members: [], command }); },
  };
  const management = createProviderGroupInboundManagement({ writes: writes as never, reads: reads([]) });
  const link = LINK();
  const command = { action: 'delete-if-current', providerId: 'anthropic', expectedConfig: GROUP } as const;
  const out = await management.write(link, command) as { command: unknown };
  assert.deepEqual(seen, [link]);
  assert.deepEqual(out.command, command);
});

test('the wired inbound serves a linked read and refuses a local-looking caller', async () => {
  const calls: string[] = [];
  const deps = {
    lifetime: new AbortController().signal, localDeviceId: () => 'self-1', sameAccount: () => true, captureController: () => () => true,
    readOwner: () => ({ dataOwnerId: 'owner-a', ownerGeneration: 1 }), ownerKey: () => 'key-a', isBoundaryPending: () => false,
    isProfileHeld: () => false, holdGeneration: () => 0, assertWritable() {}, isRemoteAllowed: () => true,
    readGroup: () => GROUP, readLocalReservePercent: () => 0, scope: () => null, now: () => 1, acceptReportedUsage: async () => true, sessionGroup: async () => ({}) as never,
    writes: { captureLinked: () => async () => ({}) }, accounts: { executeLinked: async () => ({ ok: true }) }, reads: reads(calls),
  } as unknown as HostProviderGroupInboundDeps;
  const inbound = createHostProviderGroupInbound(deps);
  const ctx = { controllerDeviceId: 'peer-1', channel: PROVIDER_GROUP_REMOTE_CHANNEL };
  const reply = await runDeviceLinkInvokeContext(ctx, () => inbound.handler.handle('peer-1', { action: 'manage-group', command: { action: 'get', providerId: 'anthropic' } })) as { result: { config: ProviderGroupConfig } };
  assert.equal(reply.result.config.members[0].key, 'local');
  await assert.rejects(inbound.handler.handle('peer-1', { action: 'manage-group', command: { action: 'get', providerId: 'anthropic' } }), { code: 'PERMISSION_DENIED' });
  await inbound.close();
});

test('the fast policy ports become the pick binder unless one is given directly', async () => {
  const log: string[] = [];
  const base = {
    lifetime: new AbortController().signal, localDeviceId: () => 'self-1', sameAccount: () => true, captureController: () => () => true,
    readOwner: () => ({ dataOwnerId: 'owner-a', ownerGeneration: 1 }), ownerKey: () => 'key-a', isBoundaryPending: () => false,
    isProfileHeld: () => false, holdGeneration: () => 0, assertWritable() {}, isRemoteAllowed: () => true, readGroup: () => GROUP,
    readLocalReservePercent: () => 0,
    scope: () => ({
      router: { async pick() { return { kind: 'member', member: LOCAL, label: 'This' }; } }, externalLoad: { recordPick() {} }, isCurrent: () => true,
    }), now: () => 1, acceptReportedUsage: async () => true, sessionGroup: async () => ({}) as never,
    writes: { captureLinked: () => async () => ({}) }, accounts: { executeLinked: async () => ({ ok: true }) }, reads: reads([]),
  };
  const pick = { action: 'pick', providerId: 'anthropic', agentKind: 'claude-code', model: 'm', sessionId: 's1', exclude: [] };
  const ctx = { controllerDeviceId: 'peer-1', channel: PROVIDER_GROUP_REMOTE_CHANNEL };
  const send = (deps: object) => runDeviceLinkInvokeContext(ctx, () => createHostProviderGroupInbound(deps as never).handler.handle('peer-1', pick));
  await assert.rejects(send(base), { code: 'UNSUPPORTED_CAPABILITY' });
  const fastPolicy = {
    eligible: () => true, readGroup: () => GROUP, selfDeviceId: () => 'self-1',
    store: { prepare: async () => ({ revision: 1, allowFast: true }), receive: async () => { log.push('receive'); return { revision: 1, allowFast: true }; }, acknowledge: async () => {} },
    send: async () => true, peerCachesPolicy: async () => false, notify: async () => { log.push('notify'); },
  };
  assert.equal(((await send({ ...base, fastPolicy })) as { kind: string }).kind, 'member');
  assert.deepEqual(log, ['receive', 'notify']);
  const direct = await send({ ...base, fastPolicy, bindFastPolicy: async () => { log.push('direct'); } }) as { kind: string };
  assert.equal(direct.kind, 'member');
  assert.deepEqual(log, ['receive', 'notify', 'direct']);
});

test('only the dormant remote assembly loads it, no handler registration here, nativeOnly untouched', () => {
  const sources: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name !== 'node_modules') walk(full); }
      else if (/\.(ts|mjs)$/.test(entry.name) && !/\.test\./.test(entry.name)) sources.push(full);
    }
  };
  walk(hostSrc);
  const loaders = sources.filter(file => /provider-group-inbound\.js|providerGroup\/inboundCore\.js/.test(fs.readFileSync(file, 'utf8'))
    && !/provider-group-inbound\.ts$|inboundCore\.ts$/.test(file));
  assert.deepEqual(loaders.map(file => path.relative(hostSrc, file)), [path.join('assembly', 'provider-group-remote.ts')]);
  for (const file of ['assembly/provider-group-inbound.ts', 'agent/wave4/providerGroup/inboundCore.ts']) {
    const text = fs.readFileSync(path.join(hostSrc, file), 'utf8');
    assert.doesNotMatch(text, /setProviderGroupRemoteHandler\(|HOST_IPC_ENTRIES|nativeOnly\s*:\s*(true|false)/, file);
  }
  assert.deepEqual(PROVIDER_GROUP_COMMAND_IPC.audience, ['local']);
  assert.equal((PROVIDER_GROUP_COMMAND_IPC as { nativeOnly?: boolean }).nativeOnly, undefined);
  assert.ok(HOST_PROVIDER_GROUP_INBOUND_NOTES.nativeOnly.includes('nativeOnly'));
});

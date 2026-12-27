import assert from 'node:assert/strict';
import test from 'node:test';
import type { RemoteAgentFastPolicy } from '@cindy/device-link';
import type { ProviderGroupConfig } from '../../../../../desktop/src/shared/providerGroup.js';
import type { ProviderGroupInboundLink } from './inboundCore.js';
import { createProviderGroupInboundFastPolicy, type ProviderGroupInboundFastPolicyPorts } from './inboundFastPolicyCore.js';

const LOCAL = { key: 'local', kind: 'local' as const, agentDeviceId: null, providerId: 'anthropic', limit: 4, weight: 1, paused: false };
const GROUP: ProviderGroupConfig = { strategy: 'expiring', autoSwitch: true, members: [LOCAL] };

function fixture(options: { eligible?: boolean; allowFast?: boolean } = {}) {
  const log: string[] = [];
  const state = { current: true, writable: true, prepareError: null as Error | null, sendResult: true as boolean | Error, cached: false, self: 'self-1' as string | null, onPrepare: undefined as (() => void) | undefined };
  const link: ProviderGroupInboundLink = {
    controller: 'peer-1', owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 }, signal: new AbortController().signal,
    assertCurrent() { if (!state.current) throw new Error('not current'); },
    assertBeforeCommit() { this.assertCurrent(); if (!state.writable) throw new Error('not writable'); },
  };
  const ports: ProviderGroupInboundFastPolicyPorts = {
    eligible: () => options.eligible ?? true,
    readGroup: () => options.allowFast === false ? { ...GROUP, allowFast: false } : GROUP,
    selfDeviceId: () => state.self,
    store: {
      async prepare(group, allowFast, devices) {
        log.push(`prepare:${group}:${allowFast}:${devices.join(',')}`);
        state.onPrepare?.();
        if (state.prepareError) throw state.prepareError;
        return { revision: 7, allowFast };
      },
      async receive(origin, command: RemoteAgentFastPolicy, self, _assert, task, delegated, local) {
        log.push(`receive:${origin}:${command.binding?.sessionId}:${command.binding?.controllerDeviceId ?? ''}:${self}:${task ?? ''}:${delegated}:${local}`);
        return { revision: command.revision, allowFast: command.allowFast };
      },
      async acknowledge(group, device, revision) { log.push(`ack:${group}:${device}:${revision}`); },
    },
    async send(device, command, _assert, background) {
      log.push(`send:${device}:${command.revision}:${background}`);
      if (state.sendResult instanceof Error) throw state.sendResult;
      return state.sendResult;
    },
    async peerCachesPolicy(device) { log.push(`caps:${device}`); return state.cached; },
    async notify() { log.push('notify'); },
  };
  return { fast: createProviderGroupInboundFastPolicy(ports), link, state, log };
}
const input = { group: 'anthropic', sessionId: 's1', controllerDeviceId: 'peer-1' };

test('a local member binds the session on this computer and tells the policy listeners once', async () => {
  const f = fixture();
  await f.fast.bind({ ...input, deviceId: null }, f.link);
  assert.deepEqual(f.log, ['prepare:anthropic:true:', 'receive:self-1:s1:peer-1:self-1::false:true', 'notify']);
});

test('another computer gets the policy, then acknowledges it only when it applied it', async () => {
  const f = fixture();
  await f.fast.bind({ ...input, deviceId: 'mini' }, f.link);
  assert.deepEqual(f.log, ['prepare:anthropic:true:mini', 'send:mini:7:true', 'ack:anthropic:mini:7']);
  const quiet = fixture();
  quiet.state.sendResult = false;
  await quiet.fast.bind({ ...input, deviceId: 'mini' }, quiet.link);
  assert.deepEqual(quiet.log, ['prepare:anthropic:true:mini', 'send:mini:7:true']);
});

test('a failed push is tolerated only when the group allows Fast', async () => {
  const lenient = fixture();
  lenient.state.sendResult = new Error('offline');
  await lenient.fast.bind({ ...input, deviceId: 'mini' }, lenient.link);
  assert.deepEqual(lenient.log, ['prepare:anthropic:true:mini', 'send:mini:7:true']);
  const strict = fixture({ allowFast: false });
  strict.state.sendResult = new Error('offline');
  await assert.rejects(strict.fast.bind({ ...input, deviceId: 'mini' }, strict.link), /offline/);
});

test('a peer that caches the policy itself needs no push when the store cannot prepare', async () => {
  const f = fixture();
  f.state.prepareError = new Error('store busy'); f.state.cached = true;
  await f.fast.bind({ ...input, deviceId: 'mini' }, f.link);
  assert.deepEqual(f.log, ['prepare:anthropic:true:mini', 'caps:mini']);
  const hard = fixture();
  hard.state.prepareError = new Error('store busy');
  await assert.rejects(hard.fast.bind({ ...input, deviceId: 'mini' }, hard.link), /store busy/);
  await assert.rejects(hard.fast.bind({ ...input, deviceId: null }, hard.link), /store busy/);
});

test('groups without Fast support are left alone and need no write authority', async () => {
  const f = fixture({ eligible: false });
  f.state.writable = false;
  await f.fast.bind({ ...input, deviceId: 'mini' }, f.link);
  assert.deepEqual(f.log, []);
});

test('lost authority stops the binding before any write and between steps', async () => {
  const hold = fixture(); hold.state.writable = false;
  await assert.rejects(hold.fast.bind({ ...input, deviceId: 'mini' }, hold.link), /not writable/);
  assert.deepEqual(hold.log, []);
  const left = fixture(); left.state.current = false;
  await assert.rejects(left.fast.bind({ ...input, deviceId: null }, left.link), /not current/);
  assert.deepEqual(left.log, []);
  const mid = fixture();
  mid.state.onPrepare = () => { mid.state.writable = false; };
  await assert.rejects(mid.fast.bind({ ...input, deviceId: 'mini' }, mid.link), /not writable/);
  assert.deepEqual(mid.log, ['prepare:anthropic:true:mini']);
  const noSelf = fixture(); noSelf.state.self = null;
  await assert.rejects(noSelf.fast.bind({ ...input, deviceId: null }, noSelf.link), /Computer identity is not ready/);
  assert.deepEqual(noSelf.log, ['prepare:anthropic:true:']);
});

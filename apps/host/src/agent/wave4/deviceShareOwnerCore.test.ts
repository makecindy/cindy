import { afterEach, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DeviceSharePolicy } from '../../../../desktop/src/shared/deviceShare.js';
import { createDeviceShareOwner } from './deviceShareOwnerCore.js';

const service = { kind: 'shared-task', hostDeviceId: 'device', networkId: 'network', rootPublicKey: 'key', server: 'https://relay.test' };
const remembered: unknown[] = [];
let reply: unknown;
let calls = 0;
const ports = {
  createHostAgentNetShareRoutes: () => ({
    request: async () => { calls++; if (reply instanceof Error) throw reply; return reply; },
    remember: (row: unknown) => { remembered.push(row); return row; },
    linkFor: () => 'invitation-link', route: () => ({ ...service, resourceId: 'share' }),
  }),
  captureSharedTaskNetwork: (_ports: unknown, _id: string, check: () => void) => ({
    check, prefetch: async () => ({ service: () => service, member: () => ({}), realm: 'global' }),
  }),
  readHostDeviceName: () => 'Build',
  normalizeDeviceSharePolicy: async (value: unknown) => value,
} as unknown as Parameters<typeof createDeviceShareOwner>[5];

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

it('checks active membership before signing and revokes locally when the relay is unavailable', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'device-share-owner-'));
  folders.push(folder);
  const member = { certificate: { networkId: 'network', subject: 'owner' }, identity: { deviceId: 'device' }, rootPublicKey: 'key' };
  const settings = { remoteControlEnabled: true, agentNetEnabled: true, remoteControlRevocationVersion: 1 };
  const readSettings = () => settings;
  let loaded = true;
  const node = { currentMember: () => loaded ? member as never : null, scopedPeerTarget: () => null,
    prepareTransportStatement: async () => { loaded = true; } };
  const owner = createDeviceShareOwner(folder, node, () => {}, readSettings, undefined, ports);
  const direct = { deviceId: () => 'device', credentials: () => ({}),
    network: { selection: () => ({ service, realm: 'global', subject: 'owner' }) } };
  const manage = (value: unknown) => owner.manage(value, direct as never, 'owner', () => {}, () => {});
  const policy: DeviceSharePolicy = { directories: [folder], worktree: 'optional', maxPermissionMode: 'ask' };
  const base = { shareId: 'share', hostDeviceId: 'device', deviceName: 'Build' };
  const scope = { memberId: 'member', memberVersion: 1, guestSubject: 'guest' };
  const grant = { kind: 'device-share', networkId: 'network', hostDeviceId: 'device', resourceId: 'share', scope };
  await assert.rejects(manage({ op: 'join', invitation: 'url' }));
  assert.equal(calls, 0);
  reply = { ...base, invitation: 'a'.repeat(43), expiresAt: Date.now() + 60000 };
  assert.deepEqual(await manage({ op: 'create', policy }), { invitation: 'invitation-link' });
  assert.deepEqual(remembered[0], { ...service, kind: 'device-share', resourceId: 'share' });
  reply = { shares: [{ ...base, ...scope }] };
  assert.deepEqual(await owner.authorize(grant as never), true);
  assert.deepEqual(await owner.authorize({ ...grant, scope: { ...scope, memberVersion: 2 } } as never), false);
  owner.close();
  const recovery = { direct: direct as never, owner: 'owner', assertOwner: () => {} };
  const restarted = createDeviceShareOwner(folder, node,
    () => {}, readSettings, () => recovery, ports);
  assert.deepEqual(await restarted.authorize(grant as never), true);
  assert.deepEqual(restarted.host().policy('share'), policy);
  const previousAuthorization = restarted.authorize(grant as never);
  restarted.close();
  assert.equal(await restarted.authorize(grant as never), true);
  assert.equal(await previousAuthorization, false);
  const beforeRevocation = restarted.authorize(grant as never);
  restarted.host().update('share', null);
  assert.equal(await beforeRevocation, false);
  restarted.host().update('share', policy);
  restarted.close();
  const other = createDeviceShareOwner(folder, node,
    () => {}, readSettings, () => ({ ...recovery, owner: 'other' }), ports);
  assert.deepEqual(await other.authorize(grant as never), false);
  settings.remoteControlEnabled = false;
  settings.remoteControlRevocationVersion++;
  assert.equal(await owner.authorize(grant as never), false);
  await assert.rejects(manage({ op: 'create', policy }));
  await assert.rejects(manage({ op: 'update', shareId: 'share', policy }));
  loaded = false;
  const disabled = await manage({ op: 'list' });
  assert.equal(loaded, true);
  assert.equal(disabled.owned?.[0].shareId, 'share');
  assert.deepEqual(disabled.owned?.[0].policy, policy);
  reply = new Error('offline');
  await assert.rejects(manage({ op: 'revoke', shareId: 'share' }), /offline/);
  reply = { shares: [{ ...base, ...scope }] };
  const pending = await manage({ op: 'list' });
  assert.equal(pending.owned?.[0].shareId, 'share');
  assert.equal(pending.owned?.[0].policy, undefined);
  settings.remoteControlEnabled = true;
  assert.deepEqual(await owner.authorize(grant as never), false);
  assert.deepEqual(await restarted.authorize(grant as never), false);
  settings.remoteControlEnabled = false;
  reply = { removed: false };
  await assert.rejects(manage({ op: 'revoke', shareId: 'share' }), /DEVICE_SHARE_REVOKE_FAILED/);
  reply = { removed: true };
  assert.deepEqual(await manage({ op: 'revoke', shareId: 'share' }), { ok: true });
  owner.close();
});

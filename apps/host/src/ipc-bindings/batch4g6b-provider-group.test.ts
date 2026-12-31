import '../boot-settings.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { HOST_IPC_ENTRIES, findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { KEY_MEMBER, MINI, MINI_KEY, LOCAL, providerGroupFixture as fixture } from '../test-support/provider-group-fixture.ts';
import { PROVIDER_GROUP_COMMAND_CHANNEL, PROVIDER_GROUP_COMMAND_IPC, PROVIDER_GROUP_HOST_READ_ACTIONS } from './provider-group.ts';

test('provider-group:command 的读写由生产 Host 一起承接，只有命名的装配能接到分组', () => {
  assert.equal(findHostIpcEntry(PROVIDER_GROUP_COMMAND_CHANNEL), PROVIDER_GROUP_COMMAND_IPC);
  assert.equal(HOST_IPC_ENTRIES.filter(entry => entry.channel === PROVIDER_GROUP_COMMAND_CHANNEL).length, 1);
  const { audience, nativeOnly, documentScope, access } = PROVIDER_GROUP_COMMAND_IPC;
  assert.deepEqual({ audience, nativeOnly, documentScope, access }, { audience: ['local'], nativeOnly: true, documentScope: 'connection', access: 'write' });
  const hostSrc = path.join(import.meta.dirname, '..');
  const production = fs.readdirSync(hostSrc, { recursive: true }).map(String)
    .filter(file => /\.(m?[jt]s)$/.test(file) && !/\.test\.m?[jt]s$/.test(file) && !file.startsWith('test-support')
      && file !== path.join('ipc-bindings', 'provider-group.ts') && file !== path.join('agent', 'provider-group-runtime.ts')
      && file !== path.join('agent', 'provider-share-received.ts') && file !== path.join('assembly', 'provider-group-command.ts')
      && file !== path.join('assembly', 'provider-group-wiring.ts') && file !== path.join('agent', 'wave4', 'providerGroup', 'hostRuntimeCore.ts')
      && file !== path.join('agent', 'wave4', 'providerGroup', 'hostInputsCore.ts')
      && file !== path.join('agent', 'provider-share-owned.ts') && file !== path.join('assembly', 'provider-share-snapshot.ts')
      && file !== path.join('assembly', 'provider-share-guest-local.ts') && file !== path.join('assembly', 'provider-share-guest-cross-region.ts')
      && file !== path.join('agent', 'wave4', 'providerShareAccessCore.ts')
      && file !== path.join('assembly', 'provider-share-command.ts') && file !== path.join('assembly', 'provider-group-share-read.ts')
      && file !== path.join('assembly', 'provider-group', 'provider-group-host.ts') && file !== path.join('assembly', 'provider-group-owner.ts'));
  const guestCatalog = path.join('agent', 'wave4', 'providerGuestCatalog.ts');
  const liveAssembly = path.join('assembly', 'provider-share-guest-cross-region-live.ts');
  const jointAssembly = path.join('assembly', 'provider-share-guest-joint.ts');
  const shareSources = path.join('assembly', 'provider-share-host-sources.ts');
  const sessionPieces = ['provider-share-session-hooks.ts', 'provider-share-local-domain.ts'].map(file => path.join('assembly', file));
  const shareEntry = path.join('assembly', 'provider-share-entry.ts');
  const readSource = (file: string) => {
    const source = fs.readFileSync(path.join(hostSrc, file), 'utf8');
    if (file === shareEntry) {
      return source.replace("import { createProviderGuestCatalog, type ProviderGuestCatalogSources } from '../agent/wave4/providerGuestCatalog.js';", '')
        .replace('const openGuest = () => createProviderGuestCatalog({', '');
    }
    return sessionPieces.includes(file) ? source.replace("import type { createHostProviderShareGuestCrossRegionLive } from './provider-share-guest-cross-region-live.js';", '')
      .replace('ReturnType<typeof createHostProviderShareGuestCrossRegionLive>', '') : source;
  };
  const groupWiring = /provider-group(-runtime)?\.[jt]s['"]|providerGroupReadBindings|PROVIDER_GROUP_COMMAND_IPC|createHostProviderGroupRuntime|createHostReceivedShareAuthority|provider-share-(?:snapshot|owned)\.[jt]s['"]|createHostShareSnapshot|createHostOwnedShareSnapshot/;
  const guestWiring = /(?:provider-share-received|providerGuestCatalog)\.[jt]s['"]|createHostProviderShareGuest|createProviderGuestCatalog/;
  const users = production.filter(file => {
    const source = readSource(file);
    if (file === path.join('assembly', 'provider-share-lifecycle.ts')) {
      return groupWiring.test(source.replaceAll('createHostShareSnapshot', '').replace('provider-share-snapshot.js', '')) || guestWiring.test(source);
    }
    if ([liveAssembly, jointAssembly, shareSources].includes(file)) {
      return groupWiring.test(source) || guestWiring.test(source.replaceAll('createHostProviderShareGuestCrossRegion', ''));
    }
    return groupWiring.test(source) || (file !== guestCatalog && guestWiring.test(source));
  });
  assert.deepEqual(users.sort(), [path.join('assembly', 'domains', 'index.ts'), path.join('assembly', 'domains', 'provider-group.ts'), path.join('assembly', 'provider-group.ts'), path.join('assembly', 'provider-share-cutover-execution.ts'), path.join('assembly', 'wiring', 'index.ts'), path.join('assembly', 'wiring', 'provider-group.ts')], '分组只由通道装配接入；已发分享快照只有分享切换装配可以引用，仅来宾目录内部可引用轮询器');
  const jointCore = path.join('agent', 'wave4', 'providerShareGuestJointCore.ts');
  const liveImporters = fs.readdirSync(hostSrc, { recursive: true }).map(String)
    .filter(file => /\.(m?[jt]s)$/.test(file) && !/\.test\.m?[jt]s$/.test(file) && !file.startsWith('test-support') && file !== liveAssembly && file !== jointAssembly && file !== jointCore)
    .filter(file => /provider-share-guest-cross-region-live|createHostProviderShareGuestCrossRegionLive|provider-share-guest-joint|providerShareGuestJointCore|createHostShareGuestJoint/.test(readSource(file)));
  const entryImporters = fs.readdirSync(hostSrc, { recursive: true }).map(String)
    .filter(file => /\.(m?[jt]s)$/.test(file) && !/\.test\.m?[jt]s$/.test(file) && !file.startsWith('test-support') && file !== shareEntry)
    .filter(file => /provider-share-entry|createHostProviderShareEntry|attachProviderShareEntry|wireProviderShare\b/.test(fs.readFileSync(path.join(hostSrc, file), 'utf8')));
  assert.deepEqual(entryImporters.sort(), ['provider-share-activation.ts', 'provider-share-cutover-production.ts', 'provider-share-cutover.ts', path.join('wiring', 'index.ts'), path.join('wiring', 'provider-share.ts')].map(file => path.join('assembly', file)),
    '分享入口只能被统一启动入口、分享切换装配和 Host 接线引用');
  assert.deepEqual(liveImporters, [shareSources], '跨区来宾长连与整链休眠装配在切换包前只能被同样休眠的分享来源引用');
  const dormantOwner = new Set([
    path.join('agent', 'wave4', 'providerGroup', 'executionGateCore.ts'),
    path.join('assembly', 'provider-group-account-ports.ts'),
    path.join('assembly', 'provider-group-execution.ts'),
    path.join('assembly', 'provider-group-owner.ts'),
    path.join('assembly', 'provider-group-session-switch.ts'),
    path.join('assembly', 'provider-group', 'owner-lifecycle.ts'),
    path.join('assembly', 'provider-group', 'provider-group-host.ts'),
    path.join('assembly', 'provider-group', 'provider-group.ts'),
  ]);
  const ownerImporters = fs.readdirSync(hostSrc, { recursive: true }).map(String)
    .filter(file => /\.(m?[jt]s)$/.test(file) && !/\.test\.m?[jt]s$/.test(file) && !file.startsWith('test-support') && !dormantOwner.has(file))
    .filter(file => /(provider-group-owner|provider-group-execution|provider-group-account-facts|provider-group-account-ports|provider-group-session-switch|provider-group-host|provider-group\/provider-group|owner-lifecycle|executionGateCore)(\.[jt]s)?['"]|wireHostProviderGroupOwner|createHostProviderGroupAccountPorts|createHostProviderGroupStore|createHostProviderGroupExecution|createHostProviderGroupHost|wireProviderGroup\b|registerHostProviderGroupOwner|registerHostOwnerLifecycle|retireHostOwners|closeHostOwners/.test(fs.readFileSync(path.join(hostSrc, file), 'utf8')));
  assert.deepEqual(ownerImporters.sort(), [path.join('assembly', 'provider-group', 'provider-group-cutover.ts'), path.join('assembly', 'wiring', 'index.ts'), path.join('assembly', 'wiring', 'provider-group.ts')], '分组属主与执行装配只能由分组切换装配引用，通道入口只经接线汇总');
  const cutoverImporters = fs.readdirSync(hostSrc, { recursive: true }).map(String)
    .filter(file => /\.(m?[jt]s)$/.test(file) && !/\.test\.m?[jt]s$/.test(file) && !file.startsWith('test-support'))
    .filter(file => /provider-group-cutover\.[jt]s['"]/.test(fs.readFileSync(path.join(hostSrc, file), 'utf8')));
  assert.deepEqual(cutoverImporters, ['main.ts'], '分组切换装配只由 main.ts 建一次');
});

test('every Host read action answers during a profile hold and writes nothing', async t => {
  const f = await fixture(t);
  const before = f.snapshot();
  assert.deepEqual(Object.keys(await f.command({ action: 'list' }) as object).sort(), ['anthropic', 'work-key']);
  assert.deepEqual(await f.command({ action: 'session-group', sessionId: 's-local' }), { groupDeviceId: null, providerId: 'anthropic' });
  assert.deepEqual(await f.command({ action: 'session-group', sessionId: 's-remote' }), { groupDeviceId: 'desk', providerId: 'openai' });
  assert.deepEqual(await f.command({ action: 'session-group', sessionId: 's-account' }), { groupDeviceId: null, providerId: 'work-key' });
  for (const sessionId of ['s-moved', 's-review', 's-unbound']) {
    assert.equal(await f.command({ action: 'session-group', sessionId }), null, sessionId);
  }
  assert.equal(await f.command({ action: 'rebalance-suggestion', sessionId: 's-local' }), null);
  const accounts = await f.command({ action: 'account-list', providerId: 'work-key' }) as { id: string; included: boolean }[];
  assert.deepEqual(accounts.map(({ id, included }) => [id, included]), [['work-key', true], ['lab-key', true]]);
  const detail = await f.command({ action: 'account-detail', providerId: 'lab-key' }) as { group?: { providerId: string } };
  assert.equal(detail.group?.providerId, 'work-key');
  assert.ok(f.statuses.length === 10 && f.statuses.every(status => status === 200), String(f.statuses));
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.snapshot(), before);
  assert.equal(before.apiKeyMembers, null);
});

test('a corrupt group or binding file reads as nothing and stays on disk', async t => {
  const f = await fixture(t);
  f.desktopReplace(f.files.groups, '{ not json');
  f.desktopReplace(f.files.bindings, '[]');
  f.desktopReplace(f.files.remoteBindings, '{ not json');
  const before = f.snapshot();
  assert.deepEqual(await f.command({ action: 'list' }), {});
  for (const sessionId of ['s-local', 's-remote']) {
    assert.equal(await f.command({ action: 'session-group', sessionId }), null, sessionId);
  }
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.snapshot(), before);
});

test('a warmed remote binding file replaced by a temporarily unreadable copy stays on disk and reads back', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.command({ action: 'session-group', sessionId: 's-remote' }), { groupDeviceId: 'desk', providerId: 'openai' });
  const file = f.files.remoteBindings;
  const json = fs.readFileSync(file, 'utf8');
  f.desktopReplace(file, json);
  const originalRead = fs.readFileSync;
  const read = t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
    if (args[0] === file) throw Object.assign(new Error('fixture read denied'), { code: 'EACCES' });
    return originalRead(...args);
  });
  try {
    assert.equal(await f.command({ action: 'session-group', sessionId: 's-remote' }), null);
    assert.equal(fs.existsSync(file), true);
  } finally {
    read.mock.restore();
  }
  const stat = fs.statSync(file);
  fs.utimesSync(file, stat.atime, new Date(stat.mtimeMs + 2000));
  assert.equal(fs.readFileSync(file, 'utf8'), json);
  assert.deepEqual(await f.command({ action: 'session-group', sessionId: 's-remote' }), { groupDeviceId: 'desk', providerId: 'openai' });
  assert.deepEqual(f.writes, []);
});

test('groups migrated to the account pool read like on the desktop, before and after the migration', async t => {
  const f = await fixture(t);
  f.desktopReplace(f.files.groups, { groups: {
    anthropic: { members: [LOCAL, MINI], localAccountIds: ['lab-key'] },
    'work-key': { members: [KEY_MEMBER], localAccountIds: ['lab-key'] },
  } });
  const before = await f.command({ action: 'list' }) as Record<string, { localAccountIds?: string[] }>;
  assert.deepEqual(Object.keys(before).sort(), ['anthropic', 'work-key']);
  assert.deepEqual(before.anthropic.localAccountIds, ['lab-key']);
  assert.deepEqual(before['work-key'].localAccountIds, ['lab-key']);
  f.desktopReplace(f.files.apiKeyMembers, { members: {}, order: {}, migrated: ['anthropic', 'work-key'] });
  const after = await f.command({ action: 'list' }) as Record<string, { localAccountIds?: string[]; members: { key: string }[] }>;
  assert.deepEqual(Object.keys(after), ['anthropic']);
  assert.equal('localAccountIds' in after.anthropic, false);
  assert.equal('localAccountSettings' in after.anthropic, false);
  assert.deepEqual(after.anthropic.members.map(member => member.key), ['local', MINI_KEY]);
  assert.deepEqual(f.writes, []);
});

test('the next read sees group and binding files the desktop replaced atomically', async t => {
  const f = await fixture(t);
  assert.deepEqual(Object.keys(await f.command({ action: 'list' }) as object).sort(), ['anthropic', 'work-key']);
  assert.deepEqual(await f.command({ action: 'session-group', sessionId: 's-remote' }), { groupDeviceId: 'desk', providerId: 'openai' });
  assert.deepEqual(await f.command({ action: 'session-group', sessionId: 's-local' }), { groupDeviceId: null, providerId: 'anthropic' });
  const remote = fs.statSync(f.files.remoteBindings);
  f.desktopReplace(f.files.remoteBindings, fs.readFileSync(f.files.remoteBindings, 'utf8').replace('"desk"', '"dusk"'));
  fs.utimesSync(f.files.remoteBindings, remote.atime, remote.mtime);
  f.desktopReplace(f.files.groups, { groups: { anthropic: { members: [MINI] } } });
  f.desktopReplace(f.files.bindings, { sessions: {} });
  assert.deepEqual(Object.keys(await f.command({ action: 'list' }) as object), ['anthropic']);
  assert.deepEqual(await f.command({ action: 'session-group', sessionId: 's-remote' }), { groupDeviceId: 'dusk', providerId: 'openai' });
  assert.equal(await f.command({ action: 'session-group', sessionId: 's-local' }), null);
  assert.deepEqual(f.writes, []);
});

test('write and unknown actions are refused: by the hold first, then as unsupported, never written', async t => {
  const f = await fixture(t);
  const before = f.snapshot();
  const refused = [
    { action: 'put', providerId: 'anthropic', config: { members: [LOCAL] } },
    { action: 'delete', providerId: 'anthropic' },
    { action: 'rebalance-decision', sessionId: 's-local', memberKey: MINI_KEY, remember: false },
    { action: 'rebalance-preference', sessionId: 's-local', enabled: false },
    { action: 'account-merge', providerId: 'work-key', targetProviderId: 'lab-key' },
    { action: 'frobnicate', providerId: 'anthropic' },
    { action: 'LIST' },
  ];
  assert.deepEqual([...PROVIDER_GROUP_HOST_READ_ACTIONS].sort(), PROVIDER_GROUP_COMMAND_IPC.readActions!.slice().sort());
  for (const command of refused) {
    await assert.rejects(f.command(command), { code: 'PRECONDITION_FAILED', message: '[PRECONDITION_FAILED] Fixture profile is held' }, command.action);
  }
  assert.deepEqual(f.statuses, refused.map(() => 409));
  assert.deepEqual(f.invokes, [], 'a refused action never reaches another computer');
  f.release();
  for (const command of refused) {
    await assert.rejects(f.command(command), { code: 'UNSUPPORTED_CAPABILITY' }, command.action);
  }
  assert.equal(f.listProviderViews.mock.callCount(), 0);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.snapshot(), before);
});

test('get, candidates and remote-view are reads: answered during a hold, nothing written', async t => {
  const f = await fixture(t);
  for (const action of ['get', 'candidates', 'remote-view']) assert.ok(PROVIDER_GROUP_COMMAND_IPC.readActions!.includes(action), action);
  f.hold();
  const before = f.snapshot();
  const view = await f.command({ action: 'get', providerId: 'anthropic' }) as { members: { key: string; state: string }[] };
  assert.deepEqual(view.members.map(({ key, state }) => [key, state]), [['local', 'available'], [MINI_KEY, 'available']]);
  await assert.rejects(f.command({ action: 'candidates', providerId: 'anthropic' }), { code: 'UNSUPPORTED_CAPABILITY' });
  f.peers.set('desk', (channel: string, args: unknown[]) => channel === 'provider-group:remote' && (args[0] as { action?: string }).action === 'view'
    ? { ok: true, result: { providerId: 'openai', config: null, members: [] } } : { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'no' } });
  assert.deepEqual(await f.command({ action: 'remote-view', deviceId: 'desk', providerId: 'openai' }), { providerId: 'openai', config: null, members: [] });
  assert.deepEqual(f.statuses, [200, 501, 200]);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.snapshot(), before);
});

test('the read-only Host keeps ordinary and plugin group configuration without enabling plugin group mutations', async t => {
  const f = await fixture(t);
  const providerId = 'acp-plugin:example:engine';
  f.desktopReplace(f.files.groups, { groups: { anthropic: { members: [LOCAL, MINI] },
    [providerId]: { members: [{ kind: 'local' }] } } });
  const before = f.snapshot();
  assert.deepEqual(await f.command({ action: 'list' }), {
    anthropic: { strategy: 'expiring', autoSwitch: true, members: [LOCAL, MINI] },
    [providerId]: { strategy: 'expiring', autoSwitch: true, members: [
      { kind: 'local', key: 'local', providerId, agentDeviceId: null, limit: 4, weight: 1, paused: false },
    ] },
  });
  await assert.rejects(f.command({ action: 'candidates', providerId }), { code: 'UNSUPPORTED_CAPABILITY' });
  f.release();
  await assert.rejects(f.command({ action: 'save', providerId, config: { members: [{ kind: 'local' }] } }), { code: 'UNSUPPORTED_CAPABILITY' });
  assert.deepEqual(f.snapshot(), before);
  assert.deepEqual(f.writes, []);
});

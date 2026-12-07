/*
 * 测试价值
 * - 生产入口：窗口 IPC 代理 → 回环 Host 路由 → provider-group:command 只读绑定 → 与 main.ts 同样装配的
 *   组设置与任务绑定文件、真实的任务库。
 * - 依据／缺口：4G-6b 让 Host 只读回答组列表、任务归组、账号目录与账号详情。桌面在资料移交期间仍是唯一
 *   写入方，Host 读路径不能顺带修复、迁移或删除任何文件，也不能缓存住桌面刚替换过的文件。
 * - 最小失败输入：资料暂停期间的读动作；坏掉的绑定文件；另一个进程原子替换(rename 换 inode)后的
 *   组文件与远端绑定文件；未登记的动作名。
 * - tier：进程内集成，临时资料目录与真实 SQLite，只走回环，不读凭证、不启动 Electron。
 */
import '../boot-settings.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { ProviderView } from '@cindy/model-providers';
import { HOST_IPC_ENTRIES, findHostIpcEntry, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import {
  activeOwnerScopeKey, commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { createProviderGroupStore } from '../../../desktop/src/main/provider-group/storeCore.ts';
import { createProviderGroupBindings } from '../../../desktop/src/main/provider-group/bindings.ts';
import { readProviderGroupSessionRow } from '../../../desktop/src/main/provider-group/sessionGroupCore.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { holdError } from '../agent/profile-hold.ts';
import { createEventHub } from '../events.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createWebAuth } from '../web-auth.mjs';
import {
  PROVIDER_GROUP_COMMAND_CHANNEL, PROVIDER_GROUP_COMMAND_IPC, PROVIDER_GROUP_HOST_READ_ACTIONS, providerGroupReadBindings,
} from './provider-group.ts';

const owner = 'synthetic-provider-group-owner';
const self = 'this-mac';
const MINI_KEY = 'device:mini:anthropic-1a2b3c4d';
const LOCAL = { key: 'local', kind: 'local', agentDeviceId: null, providerId: 'anthropic', limit: 4, weight: 1, paused: false };
const MINI = { ...LOCAL, key: MINI_KEY, kind: 'device', agentDeviceId: 'mini', providerId: 'anthropic-1a2b3c4d' };
const KEY_MEMBER = { ...LOCAL, providerId: 'work-key' };
const model = { id: 'gpt-4.1-mini', name: 'mini', contextWindow: 100_000, efforts: [], defaultEffort: null };
const apiKey = (id: string) => ({ id, name: id, source: 'user', auth: { method: 'apiKey' }, agents: ['codex'], connected: true,
  models: { codex: [model] }, routing: { codex: {
    upstream: 'https://api.openai.com/v1', authStrategy: 'api-key-header', wireProtocol: 'openai-responses',
  } } }) as unknown as ProviderView;

/** 组文件与绑定文件的身份：设备、inode、修改时间、大小与内容。 */
function identity(file: string) {
  if (!fs.existsSync(file)) return null;
  const stat = fs.statSync(file, { bigint: true });
  return [stat.dev, stat.ino, stat.mtimeNs, stat.size].map(String).join(':')
    + ':' + createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** 另一个进程(桌面)写文件的方式：同目录临时文件再 rename，换 inode。 */
function replaceAtomically(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.desktop-tmp';
  fs.writeFileSync(tmp, typeof value === 'string' ? value : JSON.stringify(value));
  fs.renameSync(tmp, file);
}

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-provider-group-read-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  const workDir = path.join(root, 'work');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  configureHostOwner({ userDataDir: profile, ownerId: owner });
  configureUserDataDir(profile);
  configureAppDataDir(path.join(root, 'app-data'));
  commitVolatileAppSession('cloud', owner, true);
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const opened = await openOwnerDatabase({
    userDataDir: profile, ownerId: owner, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
  });
  const database = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => { opened.db.close(); } });
  setCurrentDbClient(database, owner);
  t.after(async () => {
    commitVolatileAppSession('signed-out', null, true);
    clearCurrentDbClient();
    await database.dispose();
    configureHostOwner({ userDataDir: profile, ownerId: null });
  });
  const seed = (id: string, row: Partial<typeof sessions.$inferInsert>) =>
    database.drizzle.insert(sessions).values({
      id, title: id, workingDir: workDir, agentKind: 'cc', model: 'claude-fable-5-2', status: 'active',
      createdAt: 1000, updatedAt: 1000, ...row,
    });
  await seed('s-local', { providerId: 'anthropic' });
  await seed('s-moved', { providerId: 'anthropic-1a2b3c4d', agentDeviceId: 'mini' });
  await seed('s-remote', { providerId: 'openai' });
  await seed('s-review', { providerId: 'anthropic', source: 'review' });
  await seed('s-account', { providerId: 'lab-key' });

  const files = {
    groups: ownerScopedUserDataPath('provider-group-prefs.json'),
    bindings: ownerScopedUserDataPath('provider-group-bindings.json'),
    remoteBindings: ownerScopedUserDataPath('provider-group-remote-bindings.json'),
    released: ownerScopedUserDataPath('provider-group-released.json'),
    apiKeyMembers: ownerScopedUserDataPath('subscription-api-key-members.json'),
  };
  replaceAtomically(files.groups, { groups: {
    anthropic: { members: [LOCAL, MINI] },
    'work-key': { members: [KEY_MEMBER], localAccountIds: ['lab-key'] },
  } });
  replaceAtomically(files.bindings, { sessions: {
    's-local': { providerId: 'anthropic', memberKey: 'local', at: 1 },
    's-moved': { providerId: 'anthropic', memberKey: 'local', at: 1 },
    's-review': { providerId: 'anthropic', memberKey: 'local', at: 1 },
    's-account': { providerId: 'work-key', memberKey: 'local:lab-key', at: 1 },
  } });
  replaceAtomically(files.remoteBindings, { sessions: {
    's-remote': { providerId: 'openai', memberKey: `device:${self}:openai`, groupDeviceId: 'desk', at: 1 },
  } });

  // main.ts 的同一套组设置与绑定读取；变更端口在 Host 上不可用。
  const groups = createProviderGroupStore({
    withAvailabilityPolicyMutation: async () => { throw new Error('[UNSUPPORTED_CAPABILITY] Host cannot change provider groups'); },
  });
  const bindings = createProviderGroupBindings(groups);
  const writes: string[] = [];
  let desktopWriting = false;
  for (const [name, store] of [['groups', groups], ['bindings', bindings]] as const) {
    for (const [key, fn] of Object.entries(store)) {
      if (typeof fn !== 'function' || /^(read|list|is)/.test(key)) continue;
      t.mock.method(store, key as never, (() => { writes.push(`${name}.${key}`); throw new Error('write port called'); }) as never);
    }
  }
  for (const method of ['writeFileSync', 'renameSync', 'unlinkSync', 'rmSync', 'mkdirSync', 'appendFileSync', 'copyFileSync'] as const) {
    const original = fs[method] as (...args: unknown[]) => unknown;
    t.mock.method(fs, method, ((...args: unknown[]) => {
      if (!desktopWriting && String(args[0]).startsWith(profile) && !/\.(db|sqlite)(-wal|-shm|-journal)?$/.test(String(args[0]))) {
        writes.push(`fs.${method} ${path.relative(profile, String(args[0]))}`);
      }
      return original.apply(fs, args);
    }) as never);
  }
  const views = [apiKey('work-key'), apiKey('lab-key')];
  const listProviderViews = t.mock.fn(async () => views);

  let held = true;
  const route = createHostIpcRoute({
    instanceId: 'provider-group-fixture', entries: [PROVIDER_GROUP_COMMAND_IPC],
    bindings: providerGroupReadBindings({
      groups,
      readProviderGroupBinding: bindings.readProviderGroupBinding,
      readSessionRow: id => readProviderGroupSessionRow(database.drizzle, id),
      listProviderViews,
      localDeviceId: () => self,
      ownerKey: activeOwnerScopeKey,
    }),
    assertWritable: () => { if (held) throw holdError('Fixture profile is held'); },
    readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: isAppSessionBoundaryPending,
  });
  const token = 'synthetic-loopback-token';
  const auth = () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true });
  const server = createHostServer({
    token, instanceId: 'provider-group-fixture', isOwnerReady: () => true, probe: () => ({}),
    ipcRoute: route, webAuth: createWebAuth(), events: createEventHub(), getAuthState: auth,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const statuses: number[] = [];
  let windowOwner = auth();
  const proxy = createHostIpcProxy({
    baseUrl, instanceId: 'provider-group-fixture', token,
    readOwner: () => windowOwner, applyAuthState: state => { windowOwner = state as ReturnType<typeof auth>; },
    fetch: async (url, init) => {
      const response = await fetch(url, init);
      if (url === baseUrl + hostIpcPath(PROVIDER_GROUP_COMMAND_CHANNEL)) statuses.push(response.status);
      return response;
    },
  });
  const snapshot = () => Object.fromEntries(Object.entries(files).map(([name, file]) => [name, identity(file)]));
  return {
    files, writes, statuses, snapshot, listProviderViews,
    /** 桌面进程的写入：不算 Host 的写。 */
    desktopReplace(file: string, value: unknown) {
      desktopWriting = true;
      try { replaceAtomically(file, value); } finally { desktopWriting = false; }
    },
    command: (command: Record<string, unknown>) => proxy.invoke(PROVIDER_GROUP_COMMAND_IPC, [command]),
    release: () => { held = false; },
  };
}

test('provider-group:command stays out of the production Host registry: 读写须在同一个切换包里一起切换（6d 之后）', () => {
  // Host 只读绑定先落地、只在测试里装配；6c 的组写入同样如此。窗口的读写在 6d 之后的切换包里一起切到 Host。
  assert.equal(findHostIpcEntry(PROVIDER_GROUP_COMMAND_CHANNEL), undefined);
  assert.equal(HOST_IPC_ENTRIES.some(entry => entry.channel === PROVIDER_GROUP_COMMAND_CHANNEL), false);
  const hostSrc = path.join(import.meta.dirname, '..');
  const production = fs.readdirSync(hostSrc, { recursive: true }).map(String)
    .filter(file => /\.(m?[jt]s)$/.test(file) && !/\.test\.m?[jt]s$/.test(file) && !file.startsWith('test-support')
      && file !== path.join('ipc-bindings', 'provider-group.ts'));
  const users = production.filter(file => /provider-group\.(js|ts)['"]|providerGroupReadBindings|PROVIDER_GROUP_COMMAND_IPC/
    .test(fs.readFileSync(path.join(hostSrc, file), 'utf8')));
  assert.deepEqual(users, [], 'a production Host module wires the read-only provider-group binding before the switch package');
});

test('every Host read action answers during a profile hold and writes nothing', async t => {
  const f = await fixture(t);
  const before = f.snapshot();
  assert.deepEqual(Object.keys(await f.command({ action: 'list' }) as object).sort(), ['anthropic', 'work-key']);
  assert.deepEqual(await f.command({ action: 'session-group', sessionId: 's-local' }), { groupDeviceId: null, providerId: 'anthropic' });
  assert.deepEqual(await f.command({ action: 'session-group', sessionId: 's-remote' }), { groupDeviceId: 'desk', providerId: 'openai' });
  // 组里的本机其他账号按账号键比对。
  assert.deepEqual(await f.command({ action: 'session-group', sessionId: 's-account' }), { groupDeviceId: null, providerId: 'work-key' });
  // 绑定对不上任务记录里的实际位置(用户手动挪走)、审查任务、没有绑定的任务都不归组。
  for (const sessionId of ['s-moved', 's-review', 's-unbound']) {
    assert.equal(await f.command({ action: 'session-group', sessionId }), null, sessionId);
  }
  assert.equal(await f.command({ action: 'rebalance-suggestion', sessionId: 's-local' }), null);
  const accounts = await f.command({ action: 'account-list', providerId: 'work-key' }) as { id: string; included: boolean }[];
  assert.deepEqual(accounts.map(({ id, included }) => [id, included]), [['work-key', true], ['lab-key', true]]);
  // 旧版账号组：桌面读详情时会顺带迁移；Host 不迁移，按现有记录作答。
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

// 4G-6b r2 P1：已读过的远端绑定被换成内容相同、暂时读不了的新文件时，Host 按「无」回答、
// 不删不改，权限恢复后读回原绑定。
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

// 4G-6b r2 P2：与桌面 store.ts 同一个可见组投影。迁入账号池前照常显示本机账号组；迁入后只有本机成员的组
// 不再显示，带别的电脑成员的组只去掉本机账号。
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
  // 同样长度、同一修改时间刻度内的替换也要看见：只有 inode 变了。
  const remote = fs.statSync(f.files.remoteBindings);
  f.desktopReplace(f.files.remoteBindings, fs.readFileSync(f.files.remoteBindings, 'utf8').replace('"desk"', '"dusk"'));
  fs.utimesSync(f.files.remoteBindings, remote.atime, remote.mtime);
  f.desktopReplace(f.files.groups, { groups: { anthropic: { members: [MINI] } } });
  f.desktopReplace(f.files.bindings, { sessions: {} });
  // 先读列表：任务归组的读取也会核对组文件，放在后面就看不出列表自己有没有核对。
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
    { action: 'get', providerId: 'anthropic' },
    { action: 'candidates', providerId: 'anthropic' },
    { action: 'remote-view', deviceId: 'desk', providerId: 'openai' },
    { action: 'account-merge', providerId: 'work-key', targetProviderId: 'lab-key' },
    { action: 'frobnicate', providerId: 'anthropic' },
    { action: 'LIST' },
  ];
  assert.deepEqual([...PROVIDER_GROUP_HOST_READ_ACTIONS].sort(), PROVIDER_GROUP_COMMAND_IPC.readActions!.slice().sort());
  for (const command of refused) {
    await assert.rejects(f.command(command), { code: 'PRECONDITION_FAILED', message: '[PRECONDITION_FAILED] Fixture profile is held' }, command.action);
  }
  assert.deepEqual(f.statuses, refused.map(() => 409));
  f.release();
  for (const command of refused) {
    await assert.rejects(f.command(command), { code: 'UNSUPPORTED_CAPABILITY' }, command.action);
  }
  assert.equal(f.listProviderViews.mock.callCount(), 0);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.snapshot(), before);
});

// get、candidates、remote-view 在 6d 才有 Host 实现：此前按写处理(不列入 readActions)，资料暂停期间被拒、零写。
// 6d 接上时把这三条改成正向用例。
for (const command of [
  { action: 'get', providerId: 'anthropic' },
  { action: 'candidates', providerId: 'anthropic' },
  { action: 'remote-view', deviceId: 'desk', providerId: 'openai' },
]) {
  test(`${command.action} is refused during a hold and writes nothing until 6d answers it on the Host`, async t => {
    const f = await fixture(t);
    assert.equal(PROVIDER_GROUP_COMMAND_IPC.readActions!.includes(command.action), false);
    const before = f.snapshot();
    await assert.rejects(f.command(command), { code: 'PRECONDITION_FAILED', message: '[PRECONDITION_FAILED] Fixture profile is held' });
    assert.deepEqual(f.statuses, [409]);
    f.release();
    await assert.rejects(f.command(command), { code: 'UNSUPPORTED_CAPABILITY' });
    assert.equal(f.listProviderViews.mock.callCount(), 0);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.snapshot(), before);
  });
}

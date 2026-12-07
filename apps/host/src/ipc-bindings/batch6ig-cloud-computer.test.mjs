/*
 * 测试价值
 * - 生产链路：Desktop IPC proxy → 回环 Host HTTP → 云电脑绑定 → Host API client →
 *   回环 Model Access。嵌入端共用的请求核心作同形对照。
 * - 依据与缺口：委托登录的 Desktop 没有本地 bearer，旧路径四条请求均返回 401。
 *   既有客户端单测没有经过 Host 鉴权，也没有覆盖派发前的 hold 与账号边界。
 * - 最小失败输入：仅 Host 持有令牌，或在出站解析与派发之间触发 hold / 切号；
 *   上游 401 或断开 POST 应答。Host 更新（2026-12-07）：读状态 403/404 视为不支持，
 *   请求更新与其他写入一样受 hold、409 与回执丢失约束。
 * - tier：进程内联调，临时 profile、回环 HTTP，无真实服务、Electron 或凭据。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { HOST_IPC_FAMILIES, findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { cloudComputerEntry } from '@cindy/maker-shared/device-list';
import {
  commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending,
} from '../../../desktop/src/main/appSessionState.ts';
import { createCloudComputerApi } from '../../../desktop/src/main/device-link/cloudComputerApi.ts';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { initLogger } from '../../../desktop/src/main/logger.ts';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { createInputQueue } from '../agent/input-queue.mjs';
import { holdError } from '../agent/profile-hold.ts';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostOutbound } from '../outbound.mjs';
import { createHostServerApi } from '../server-api.ts';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { cloudComputerIpcBindings } from './cloud-computer.ts';

const COMPUTER_ID = '11111111-2222-4333-8444-555555555555';
const OPERATION_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const EXPIRES_AT = '2026-12-02T03:00:00.000Z';
const PREFIX = '/api/model-access/personal/cloud-computer';
const POWER = { computerId: COMPUTER_ID, action: 'reboot', operationId: OPERATION_ID, revision: 7 };
const HOST_UPDATE_URL = PREFIX + '/computers/' + COMPUTER_ID + '/host-update';
const HOST_UPDATE = { computerId: COMPUTER_ID, operationId: OPERATION_ID, force: true };
const HOST_UPDATE_STATUS = {
  available: false, reason: null, latest: { version: '0.1.160' },
  operation: { id: OPERATION_ID, status: 'running', fromVersion: '0.1.146', toVersion: '0.1.160',
    message: null, requestedAt: '2026-12-07T01:00:00.000Z', finishedAt: null },
};
const HOST_UPDATE_UNSUPPORTED = { supported: false, available: false, reason: null, latest: null, operation: null };
const ENTRY = {
  enabled: true, membershipId: 'member-a', organizationId: 'org-a',
  url: 'https://console.example.invalid/console/orgs/org-a/personal/cloud',
  canAdd: true, computer: { status: 'linked', internal: 'upstream-only' }, internal: 'upstream-only',
};
const MACHINE = {
  id: 'request-a', computerId: COMPUTER_ID, deviceId: 'fixture-device', name: 'Fixture',
  runtime: 'host', region: 'test', timeZone: 'UTC',
  location: { id: 'test', name: 'Test', nameZh: '测试', country: 'Test', area: 'Test', timeZone: 'UTC' },
  specs: { cpu: 4, ramGb: 8, diskGb: 80, transferGb: 2000, publicIpv4: true, publicIpv6: false,
    bandwidthMbps: 20, billingPolicy: 'monthly-prepaid', runningHourlyUsd: 2, stoppedHourlyUsd: 1 },
  monthlyPrice: 99, priceCurrency: 'CNY', provisionalPrice: true,
  createdAt: '2026-12-01T03:00:00.000Z', status: 'linked',
  power: { state: 'running', revision: 7, failed: false, companyFunded: false },
  billing: { autoRenew: true, ceiling: 99, revision: 1, termEnd: null,
    renewalPrice: null, lastStatus: null, lastCompanyPaid: false },
  reinstallActions: ['reinstall'], reconnect: { expiresAt: null },
};

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return 'http://127.0.0.1:' + server.address().port;
}

function fingerprint(root) {
  return fs.readdirSync(root, { recursive: true }).map(String).sort().map(relative => {
    const file = path.join(root, relative);
    return [relative, fs.statSync(file).isDirectory() ? null
      : createHash('sha256').update(fs.readFileSync(file)).digest('hex')];
  });
}

test('cloud computers use the Host bearer and keep each action within the current owner and hold', { timeout: 20_000 }, async context => {
  const t = lifoCleanup(context);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-cloud-computer-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  fs.mkdirSync(profile);
  fs.writeFileSync(path.join(profile, 'fixture'), 'original');
  configureUserDataDir(profile);
  configureAppDataDir(path.join(root, 'app-data'));
  initLogger({ logDir: path.join(root, 'logs'), level: 'debug', isPackaged: true, version: '6ig-fixture' });
  commitVolatileAppSession('cloud', 'owner-a');

  let token = 'synthetic-host-bearer';
  let status = 200;
  let upstreamError = 'UNAUTHORIZED';
  let dropReply = false;
  let beforeReply;
  const calls = [];
  const upstream = http.createServer(async (request, reply) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString();
    calls.push({ method: request.method, url: request.url, auth: request.headers.authorization,
      body: raw ? JSON.parse(raw) : undefined });
    await beforeReply?.();
    if (dropReply) return reply.destroy();
    const denied = request.headers.authorization !== 'Bearer synthetic-host-bearer';
    const payload = {
      [PREFIX + '/entry']: ENTRY,
      [PREFIX + '/requests']: {
        machines: [MACHINE, { ...MACHINE, id: 'deleted-machine', status: 'deleted' }],
        maxComputers: 2, deliveryMode: 'fixture',
      },
      [PREFIX + '/computers/' + COMPUTER_ID + '/power']: { id: OPERATION_ID, status: 'accepted' },
      [PREFIX + '/computers/' + COMPUTER_ID + '/reconnect']: { reconnect: { expiresAt: EXPIRES_AT } },
      [HOST_UPDATE_URL]: request.method === 'POST' ? { id: OPERATION_ID, status: 'queued' } : HOST_UPDATE_STATUS,
    }[request.url];
    reply.writeHead(denied ? 401 : payload ? status : 404, { 'content-type': 'application/json' });
    reply.end(JSON.stringify(status === 200 && !denied && payload ? payload : {
      error: { code: upstreamError, message: 'untrusted diagnostic' },
    }));
  });
  const baseUrl = await listen(t, upstream);
  let configuredEndpoint = baseUrl;
  let renewals = 0;
  let invalidations = 0;
  const request = createHostServerApi({
    token: () => token, locale: () => 'zh-CN',
    refresh: async () => { renewals++; return true; },
    invalidate: async () => { invalidations++; },
  });
  const queue = createInputQueue({});
  const assertWritable = () => {
    const held = queue.profileHoldReason();
    if (held) throw holdError(held);
  };
  const routeLogs = [];
  const bindings = cloudComputerIpcBindings({ cloudComputer: {
    request, baseUrl: () => configuredEndpoint, token: () => token, assertWritable,
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    profileHoldGeneration: queue.profileHoldGeneration,
  } });
  const ipcRoute = createHostIpcRoute({
    entries: HOST_IPC_FAMILIES['cloud-computer'], bindings, instanceId: '6ig-host',
    readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable,
    isOwnerBoundaryPending: isAppSessionBoundaryPending, log: event => routeLogs.push(event),
  });
  const localToken = 'synthetic-local-api-token';
  const hostUrl = await listen(t, createHostServer({
    token: localToken, instanceId: '6ig-host', probe: () => ({}), isOwnerReady: () => true,
    ipcRoute, getAuthState: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
  }));
  let ownerView = { ...getActiveDataOwnerPushStamp(), canEnterApp: true };
  const proxy = createHostIpcProxy({
    token: localToken, instanceId: '6ig-host', baseUrl: hostUrl,
    readOwner: () => ownerView, applyAuthState: value => { ownerView = value; },
  });
  const invoke = (action, ...args) => proxy.invoke(findHostIpcEntry('device-link:cloud-computer-' + action), args);
  const snapshot = fingerprint(profile);

  // This is the original delegated-Desktop condition: neither its token nor the
  // separate local-IPC token can authorize a Model Access request.
  assert.equal((await fetch(baseUrl + PREFIX + '/requests')).status, 401);
  assert.equal(calls.pop().auth, undefined);
  const embedded = createCloudComputerApi(request, () => baseUrl);
  const entry = await invoke('entry');
  const oldEntry = await embedded.entry();
  assert.equal(entry.computer.internal, undefined);
  assert.equal(entry.internal, undefined);
  assert.deepEqual(cloudComputerEntry(entry, 'member-a', 'org-a'), cloudComputerEntry(oldEntry, 'member-a', 'org-a'));
  assert.equal(cloudComputerEntry(entry, 'member-a', 'org-a').action, 'manageCloud');
  const list = { supported: true, machines: [MACHINE], maxComputers: 2, deliveryMode: 'fixture' };
  assert.deepEqual(await invoke('list'), list);
  assert.deepEqual(await embedded.list(), list);
  assert.deepEqual(await invoke('power', POWER), { id: OPERATION_ID, status: 'accepted' });
  assert.deepEqual(await invoke('reconnect', { computerId: COMPUTER_ID }), { expiresAt: EXPIRES_AT });
  assert.deepEqual(calls.slice(-2), [
    { method: 'POST', url: PREFIX + '/computers/' + COMPUTER_ID + '/power', auth: 'Bearer synthetic-host-bearer',
      body: { action: 'reboot', operationId: OPERATION_ID, revision: 7 } },
    { method: 'POST', url: PREFIX + '/computers/' + COMPUTER_ID + '/reconnect', auth: 'Bearer synthetic-host-bearer', body: {} },
  ]);
  assert.deepEqual(await invoke('host-update-status', { computerId: COMPUTER_ID }),
    { supported: true, ...HOST_UPDATE_STATUS });
  assert.deepEqual(await invoke('host-update', HOST_UPDATE), { id: OPERATION_ID, status: 'queued' });
  assert.deepEqual(calls.at(-1), { method: 'POST', url: HOST_UPDATE_URL, auth: 'Bearer synthetic-host-bearer',
    body: { operationId: OPERATION_ID, force: true } });
  assert.ok(calls.every(call => call.auth === 'Bearer synthetic-host-bearer'));

  const reauth = { code: 'ACCOUNT_REAUTH_REQUIRED' };
  const beforeInvalid = calls.length;
  await assert.rejects(invoke('power', { ...POWER, revision: -1 }), { code: 'INVALID_PARAMS' });
  await assert.rejects(invoke('reconnect', { computerId: 'not-a-uuid' }), { code: 'INVALID_PARAMS' });
  await assert.rejects(invoke('host-update', { ...HOST_UPDATE, operationId: 'op-1' }), { code: 'INVALID_PARAMS' });
  token = null;
  await assert.rejects(invoke('list'), reauth);
  token = 'synthetic-host-bearer';
  configuredEndpoint = undefined;
  await assert.rejects(invoke('entry'), { code: 'UNSUPPORTED_CAPABILITY' });
  assert.equal(calls.length, beforeInvalid);
  configuredEndpoint = baseUrl;

  status = 403;
  assert.deepEqual(await invoke('list'), { supported: false, machines: [], maxComputers: 0 });
  await assert.rejects(invoke('power', POWER), { code: 'PERMISSION_DENIED' });
  assert.deepEqual(await invoke('host-update-status', { computerId: COMPUTER_ID }), HOST_UPDATE_UNSUPPORTED);
  await assert.rejects(invoke('host-update', HOST_UPDATE), { code: 'PERMISSION_DENIED' });
  // An older server has no host-update route.
  status = 404;
  assert.deepEqual(await invoke('host-update-status', { computerId: COMPUTER_ID }), HOST_UPDATE_UNSUPPORTED);
  status = 409;
  await assert.rejects(invoke('power', POWER), { code: 'CLOUD_COMPUTER_STATE_CHANGED' });
  await assert.rejects(invoke('host-update', HOST_UPDATE), { code: 'CLOUD_COMPUTER_STATE_CHANGED' });
  await assert.rejects(invoke('reconnect', { computerId: COMPUTER_ID }), { code: 'CLOUD_COMPUTER_STATE_CHANGED' });
  status = 401;
  const beforeRejectedWrites = calls.length;
  await assert.rejects(invoke('power', POWER), reauth);
  await assert.rejects(invoke('reconnect', { computerId: COMPUTER_ID }), reauth);
  assert.equal(calls.length - beforeRejectedWrites, 2);
  status = 200;
  dropReply = true;
  const beforeLostReceipt = calls.length;
  await assert.rejects(invoke('reconnect', { computerId: COMPUTER_ID }), { code: 'RESULT_UNKNOWN' });
  await assert.rejects(invoke('host-update', HOST_UPDATE), { code: 'RESULT_UNKNOWN' });
  assert.equal(calls.length - beforeLostReceipt, 2);
  dropReply = false;

  // Pause only the outbound dispatch port. The real network adapter still
  // resolves its dispatcher and invokes the real final admission.
  const outboundFetch = hostOutbound.outboundFetch;
  let beforeDispatch;
  const mock = context.mock.method(hostOutbound, 'outboundFetch', async (url, options, admit) => {
    await beforeDispatch?.();
    return outboundFetch(url, options, admit);
  });
  const beforeHold = calls.length;
  beforeDispatch = () => queue.holdForDesktop('fixture hold');
  await assert.rejects(invoke('power', POWER), { code: 'PRECONDITION_FAILED' });
  beforeDispatch = undefined;
  await assert.rejects(invoke('reconnect', { computerId: COMPUTER_ID }), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(invoke('host-update', HOST_UPDATE), { code: 'PRECONDITION_FAILED' });
  assert.equal(calls.length, beforeHold);
  assert.deepEqual(await invoke('list'), list);
  status = 401;
  upstreamError = 'ACCOUNT_UNAVAILABLE';
  await assert.rejects(invoke('entry'), reauth);
  assert.equal(renewals, 0);
  assert.equal(invalidations, 0);
  status = 200;

  // A response already sent by the upstream must not cross the owner boundary.
  beforeReply = () => commitVolatileAppSession('cloud', 'owner-b');
  await assert.rejects(invoke('list'), { code: 'OWNER_CHANGED' });
  beforeReply = undefined;
  ownerView = { ...getActiveDataOwnerPushStamp(), canEnterApp: true };
  const beforeSwitch = calls.length;
  beforeDispatch = () => commitVolatileAppSession('cloud', 'owner-c');
  await assert.rejects(invoke('entry'), { code: 'OWNER_CHANGED' });
  assert.equal(calls.length, beforeSwitch);
  mock.mock.restore();
  commitVolatileAppSession('signed-out');
  ownerView = { ...getActiveDataOwnerPushStamp(), canEnterApp: false };
  await assert.rejects(invoke('entry'), reauth);
  assert.equal(calls.length, beforeSwitch);
  assert.equal(routeLogs.filter(event => event.outcome === 'owner_scope_changed').length, 2);
  assert.ok(!routeLogs.some(event => event.outcome === 'result_mismatch'));
  assert.deepEqual(fingerprint(profile), snapshot);
});

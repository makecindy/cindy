/*
 * 测试价值
 * - 生产入口：Desktop proxy → 真实 HTTP → Host 通用 route → 生产绑定（provider-catalog）。
 * - 依据／缺口：4G-3 首次把 provider presets 与本机 CLI 扫描移到 Host。既有 route 测试只验证表结构，
 *   没有覆盖 hold 下读取、扫描失败降级、读中切号和非法参数。
 * - 最小失败输入：扫描抛错、扫描中切 owner、presets 带多余参数、过期 ctx 直连绑定。
 * - 首轮复审补充（review-r1）：用生产扫描器 scanHostLocalCli 走同一 HTTP 入口。hold 中绑定只剩
 *   native-provider-auth.json.bak 时扫描只在内存里读，不改名恢复、不建 mutation-lock.db；
 *   sharedWithCindy 与桌面同一判据（localCliCredentialShare）：别的 owner 的绑定、已断开的标记、
 *   inode 不同但留着旧共享标记、CODEX_HOME 指向另一目录，四种情况都是 false。
 * - 第二轮复审补充（review-r2）：Codex 失效标记在扫描里只看是否存在（一次 lstat），不解析、不修复。
 *   hold 中损坏的标记逐字留在原处；带摘要的普通标记不再让扫描打开 auth.json（读取计数为 0）；
 *   持久断开后就地刷新 CLI 登录，仍显示未沿用。
 * - tier：进程内联调；隔离 HOME 与临时 profile，单 loopback HTTP listener，无 Electron、不读真实 CLI。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { HOST_IPC_FAMILIES, checkHostIpcValue, findHostIpcEntry, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import type { Catalog, ProviderPreset } from '@cindy/model-providers';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { holdError } from '../agent/profile-hold.ts';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { initLogger } from '../../../desktop/src/main/logger.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.ts';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import type { LocalCliDetection } from '../../../desktop/src/shared/localCliDetect.ts';
import { providerCatalogIpcBindings } from './provider-catalog.ts';
import { hostCindyCodexHome, scanHostLocalCli } from '../agent/local-cli-scan.ts';
import { HOST_TEST_SYSTEM_CODEX_AUTH_ENV } from '../agent/codex-system-login.ts';
import { CODEX_USER_DISCONNECT_REASON, writeInvalidatedSystemCodexAuthMarker } from '../../../desktop/src/main/maker-host/codex-auth-invalidation.ts';
import { publishClaudeCliLoginStatus, resetClaudeCliLoginStatusForTest } from '../../../desktop/src/main/maker-host/claude-native-cli-status.ts';

const INSTANCE = 'batch4g3-fixture';
const TOKEN = 'batch4g3-loopback-token';
const ENTRIES = HOST_IPC_FAMILIES['provider-catalog'];
const PRESETS: ProviderPreset[] = [{ id: 'lmstudio', name: 'LM Studio', runtimes: {} }];
const REGISTRY: Catalog['modelRegistry'] = { schemaVersion: 1, updatedAt: '2026-01-01', models: [] };
const DETECTIONS: LocalCliDetection[] = [{ cli: 'codex-cli', providerId: 'openai', installed: true, loggedIn: true, sharedWithCindy: false }];

type Ingress = { dataOwnerId: string | null; ownerGeneration: number };
type Reply = { status: number; body: unknown };
type RouteEvent = { outcome?: string };

async function listen(t: TestContext, server: Server) {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function fixture(context: TestContext, {
  scanLocalCli = async (): Promise<LocalCliDetection[]> => DETECTIONS,
  getPendingClaudeStartupProbe = (): Promise<void> | undefined => undefined,
}: { scanLocalCli?: () => Promise<LocalCliDetection[]>; getPendingClaudeStartupProbe?: () => Promise<void> | undefined } = {}) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-4g3-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  fs.mkdirSync(profile, { recursive: true });
  initLogger({ logDir: path.join(root, 'logs'), level: 'debug', isPackaged: true, version: 'batch4g3-fixture' });
  configureUserDataDir(profile);
  const setOwner = (ownerId: string | null) => configureHostOwner({ userDataDir: profile, ownerId });
  setOwner('owner-a');
  t.after(() => setOwner(null));

  let held = false;
  const isOwnerCurrent = (ingress: Ingress) => {
    const now = getActiveDataOwnerPushStamp();
    return now.dataOwnerId === ingress.dataOwnerId && now.ownerGeneration === ingress.ownerGeneration;
  };
  const bindings = providerCatalogIpcBindings({
    providerCatalog: {
      listPresets: () => PRESETS,
      getModelRegistry: () => REGISTRY,
      scanLocalCli,
      getPendingClaudeStartupProbe: () => held ? undefined : getPendingClaudeStartupProbe(),
      isOwnerCurrent,
      isOwnerBoundaryPending: () => false,
    },
  });
  const events: RouteEvent[] = [];
  const route = createHostIpcRoute({
    instanceId: INSTANCE,
    readOwnerStamp: getActiveDataOwnerPushStamp,
    assertWritable: () => { if (held) throw holdError('desktop-handover'); },
    bindings,
    entries: ENTRIES,
    log: (event: RouteEvent) => events.push(event),
  });
  const getAuthState = () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true });
  const server = createHostServer({
    token: TOKEN, instanceId: INSTANCE,
    probe: () => ({ runtime: { state: 'ready' } }),
    isOwnerReady: () => true,
    ipcRoute: route,
    getAuthState,
  });
  const baseUrl = await listen(t, server);
  const replies: Reply[] = [];
  const proxy = createHostIpcProxy({
    baseUrl, token: TOKEN, instanceId: INSTANCE,
    readOwner: getAuthState,
    applyAuthState() {},
    async fetch(input: string | URL | Request, options?: RequestInit) {
      const response = await fetch(input, options);
      if (String(input).startsWith(baseUrl + '/api/ipc/')) {
        replies.push({ status: response.status, body: await response.clone().json() });
      }
      return response;
    },
  });
  return {
    profile, setOwner, replies, events, bindings,
    hold: (value: boolean) => { held = value; },
    invoke: (channel: string, args: unknown[] = []) => proxy.invoke(findHostIpcEntry(channel)!, args),
    assertNoMismatch: () => assert.deepEqual(events.filter(event => event.outcome === 'result_mismatch'), []),
  };
}

test('provider presets and model registry are served from the Host catalog', { timeout: 10000 }, async t => {
  const h = await fixture(t);
  assert.deepEqual(await h.invoke('maker:provider:presets'), { presets: PRESETS, modelRegistry: REGISTRY });
  await assert.rejects(h.invoke('maker:provider:presets', ['extra']), { code: 'INVALID_PARAMS' });
  h.assertNoMismatch();
});

test('the catalog contract requires presets but allows the catalog registry to be absent', () => {
  const { result } = findHostIpcEntry('maker:provider:presets')!;
  assert.equal(checkHostIpcValue(result, { presets: PRESETS }), null);
  assert.match(checkHostIpcValue(result, { modelRegistry: REGISTRY }) ?? '', /presets must be an array/);
});

test('the route records a result mismatch if a CLI detection loses a required field', { timeout: 10000 }, async t => {
  const incomplete = { cli: 'codex-cli', providerId: 'openai', installed: true, loggedIn: true };
  const h = await fixture(t, { scanLocalCli: async () => [incomplete as LocalCliDetection] });
  await h.invoke('maker:provider:local-cli-scan');
  assert.ok(h.events.some(event => event.outcome === 'result_mismatch'));
});

test('local CLI scan returns detections and stays readable during a hold', { timeout: 10000 }, async t => {
  const h = await fixture(t);
  assert.deepEqual(await h.invoke('maker:provider:local-cli-scan'), { detections: DETECTIONS });
  h.hold(true);
  assert.deepEqual(await h.invoke('maker:provider:local-cli-scan'), { detections: DETECTIONS });
  h.assertNoMismatch();
});

test('a failing CLI probe degrades to an empty list instead of an IPC error', { timeout: 10000 }, async t => {
  const h = await fixture(t, { scanLocalCli: async () => { throw new Error('probe failed with /Users/someone/.codex'); } });
  assert.deepEqual(await h.invoke('maker:provider:local-cli-scan'), { detections: [] });
  h.assertNoMismatch();
});

test('an owner switch during the scan returns owner_scope_changed without detections', { timeout: 15000 }, async t => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const h = await fixture(t, {
    scanLocalCli: async () => { started.resolve(); await release.promise; return DETECTIONS; },
  });
  const pending = h.invoke('maker:provider:local-cli-scan');
  await started.promise;
  h.setOwner('owner-b');
  release.resolve();
  await assert.rejects(pending, { code: 'OWNER_CHANGED' });
  assert.deepEqual(h.replies.at(-1), {
    status: 409,
    body: { ok: false, error: { code: 'owner_scope_changed', message: 'Active account changed' } },
  });
  h.assertNoMismatch();
});

test('a stale binding context is refused before any catalog read', { timeout: 10000 }, async t => {
  const h = await fixture(t);
  const ctx = { caller: 'local', owner: { ...getActiveDataOwnerPushStamp() }, signal: new AbortController().signal } as unknown as HostIpcHandlerContext;
  h.setOwner('owner-b');
  assert.throws(() => h.bindings['maker:provider:presets']([], ctx), { code: 'OWNER_CHANGED' });
  await assert.rejects(h.bindings['maker:provider:local-cli-scan']([], ctx) as Promise<unknown>, { code: 'OWNER_CHANGED' });
  h.assertNoMismatch();
});

/**
 * The production Host scanner behind the route. Cindy's codex-home lives in the profile; the CLI
 * home the scan reports is set through CODEX_HOME to a temporary directory, so nothing under the
 * real (or the isolated) home is touched. `link` makes Cindy's auth.json the CLI's own file, as
 * reconcile does when both sides hold the same account.
 */
async function realScan(t: TestContext, getPendingClaudeStartupProbe?: () => Promise<void> | undefined) {
  let profile = '';
  const h = await fixture(t, { scanLocalCli: () => scanHostLocalCli(hostCindyCodexHome(profile)), getPendingClaudeStartupProbe });
  profile = h.profile;
  const binding = path.join(profile, 'native-provider-auth.json');
  const cindyHome = hostCindyCodexHome(profile);
  fs.mkdirSync(cindyHome);
  const cliHome = path.join(profile, 'cli-codex');
  const otherCliHome = path.join(profile, 'other-codex');
  fs.mkdirSync(cliHome);
  fs.mkdirSync(otherCliHome);
  const cliAuth = path.join(cliHome, 'auth.json');
  const localAuth = path.join(cindyHome, 'auth.json');
  fs.writeFileSync(cliAuth, 'synthetic-cli-login');
  fs.writeFileSync(path.join(otherCliHome, 'auth.json'), 'synthetic-other-login');
  const env = { CODEX_HOME: process.env.CODEX_HOME, [HOST_TEST_SYSTEM_CODEX_AUTH_ENV]: process.env[HOST_TEST_SYSTEM_CODEX_AUTH_ENV] };
  t.after(() => {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    resetClaudeCliLoginStatusForTest();
  });
  process.env.CODEX_HOME = cliHome;
  // What the Host reconciles with in a source run: the same CLI login, by its default path.
  process.env[HOST_TEST_SYSTEM_CODEX_AUTH_ENV] = cliAuth;
  const link = (target: string) => { fs.rmSync(localAuth, { force: true }); fs.linkSync(target, localAuth); };
  link(cliAuth);
  const bind = (value: unknown) => fs.writeFileSync(binding, JSON.stringify(value));
  const scan = async () => {
    const { detections } = await h.invoke('maker:provider:local-cli-scan') as { detections: LocalCliDetection[] };
    assert.ok(!JSON.stringify(detections).includes('synthetic'), 'no credential content in the reply');
    return Object.fromEntries(detections.map(row => [row.cli, row])) as Record<string, LocalCliDetection>;
  };
  return { h, profile, binding, cindyHome, cliHome, otherCliHome, cliAuth, localAuth, link, bind, scan };
}

test('a cold scan reuses the in-flight Claude startup probe unless the profile is held', { timeout: 10000 }, async t => {
  const readStarted = Promise.withResolvers<void>();
  const probe = Promise.withResolvers<void>();
  t.after(() => probe.resolve());
  const f = await realScan(t, () => {
    readStarted.resolve();
    return probe.promise;
  });
  resetClaudeCliLoginStatusForTest();
  f.bind({ anthropic: 'owner-a' });

  f.h.hold(true);
  assert.equal((await f.scan())['claude-cli'].loggedIn, false);
  f.h.hold(false);

  const scan = f.scan();
  await readStarted.promise;
  publishClaudeCliLoginStatus({ loggedIn: true });
  probe.resolve();
  assert.equal((await scan)['claude-cli'].loggedIn, true);
  f.h.assertNoMismatch();
});

test('a local CLI scan during a hold reads a binding left only as a backup without restoring it', { timeout: 10000 }, async t => {
  const f = await realScan(t);
  // Claude Code reports a login, so its binding is read as well.
  publishClaudeCliLoginStatus({ loggedIn: true });
  f.bind({ openai: 'owner-a', anthropic: 'owner-a' });
  fs.renameSync(f.binding, `${f.binding}.bak`);
  const before = fs.readdirSync(f.profile).sort();
  const backup = fs.readFileSync(`${f.binding}.bak`, 'utf8');

  f.h.hold(true);
  const rows = await f.scan();
  assert.equal(rows['codex-cli'].sharedWithCindy, true, 'the backup is read in memory');
  assert.equal(rows['claude-cli'].loggedIn, true, 'the Claude binding is read from the backup too');
  assert.equal(rows['claude-cli'].sharedWithCindy, true);
  assert.deepEqual(fs.readdirSync(f.profile).sort(), before, 'no restore, no lock database');
  assert.equal(fs.existsSync(f.binding), false);
  assert.equal(fs.readFileSync(`${f.binding}.bak`, 'utf8'), backup);
  f.h.assertNoMismatch();
});

test('sharedWithCindy follows the desktop judgment and is false whenever Cindy is not using the CLI login', { timeout: 15000 }, async t => {
  const f = await realScan(t);
  const codex = async () => (await f.scan())['codex-cli'];

  f.bind({ openai: 'owner-a' });
  assert.deepEqual(await codex(), { cli: 'codex-cli', providerId: 'openai', installed: true, loggedIn: true, sharedWithCindy: true },
    'baseline: bound to this owner and the same file as the CLI login');

  f.bind({ openai: 'owner-b' });
  assert.equal((await codex()).sharedWithCindy, false, 'another owner\'s binding');

  f.bind({ openai: 'owner-a' });
  assert.ok(writeInvalidatedSystemCodexAuthMarker(f.cindyHome, f.cliAuth, CODEX_USER_DISCONNECT_REASON, f.localAuth));
  assert.equal((await codex()).sharedWithCindy, false, 'the user disconnected Codex in Cindy');
  fs.rmSync(path.join(f.cindyHome, 'auth-invalidated-system.json'));
  assert.equal((await codex()).sharedWithCindy, true);

  // Cindy's copy was replaced by its own file; the old shared flag is no proof any more.
  f.bind({ openai: 'owner-a', sharedSystemCredential: { openai: 'owner-a' } });
  fs.rmSync(f.localAuth);
  fs.writeFileSync(f.localAuth, 'synthetic-isolated-login');
  assert.equal((await codex()).sharedWithCindy, false, 'a different file with a stale shared flag');

  // The scan reports the CLI under CODEX_HOME; Cindy shares the default login, not that one.
  f.link(f.cliAuth);
  f.h.hold(true);
  process.env.CODEX_HOME = f.otherCliHome;
  assert.equal((await codex()).sharedWithCindy, false, 'CODEX_HOME points to another CLI login');
  f.link(path.join(f.otherCliHome, 'auth.json'));
  assert.equal((await codex()).sharedWithCindy, true, 'judged against the CLI home that was scanned');
  f.h.assertNoMismatch();
});

/**
 * Counts every way a module can open a file for its bytes, for the listed paths only. The scan
 * may stat credential files; reading them is the defect this guards against.
 */
function countContentReads(t: TestContext, files: string[]) {
  const watched = new Set(files.map(file => path.resolve(file)));
  const hits: string[] = [];
  const hit = (target: unknown) => {
    if (typeof target === 'string' || target instanceof URL || Buffer.isBuffer(target)) {
      const resolved = path.resolve(target instanceof URL ? target.pathname : String(target));
      if (watched.has(resolved)) hits.push(resolved);
    }
  };
  const patch = (owner: object, name: string) => {
    const target = owner as Record<string, (...args: unknown[]) => unknown>;
    const original = target[name];
    target[name] = function patched(this: unknown, file: unknown, ...rest: unknown[]) { hit(file); return original.call(this, file, ...rest); };
    t.after(() => { target[name] = original; });
  };
  for (const name of ['readFileSync', 'openSync', 'readFile', 'open', 'createReadStream']) patch(fs, name);
  for (const name of ['readFile', 'open']) patch(fs.promises, name);
  return hits;
}

test('a scan during a hold leaves a corrupt Codex marker in place and reports the login as not shared', { timeout: 10000 }, async t => {
  const f = await realScan(t);
  f.bind({ openai: 'owner-a' });
  const marker = path.join(f.cindyHome, 'auth-invalidated-system.json');
  fs.writeFileSync(marker, '{"reason":"user_disconn');
  const snapshot = () => Object.fromEntries(fs.readdirSync(f.cindyHome).sort()
    .map(name => [name, fs.readFileSync(path.join(f.cindyHome, name), 'utf8')]));
  const before = snapshot();

  f.h.hold(true);
  const row = (await f.scan())['codex-cli'];
  assert.deepEqual(snapshot(), before, 'the marker is neither deleted, renamed nor rewritten');
  assert.equal(row.sharedWithCindy, false, 'an unreadable marker cannot prove Cindy uses the CLI login');
  f.h.assertNoMismatch();
});

test('the scan never opens a credential file for its contents, even with a digest marker', { timeout: 10000 }, async t => {
  const f = await realScan(t);
  f.bind({ openai: 'owner-a' });
  const markerFile = path.join(f.cindyHome, 'auth-invalidated-system.json');
  // An ordinary invalidation marker with digests, written by the production writer.
  assert.ok(writeInvalidatedSystemCodexAuthMarker(f.cindyHome, f.cliAuth, 'refresh_token_reused', f.localAuth));
  assert.ok(JSON.parse(fs.readFileSync(markerFile, 'utf8')).sha256, 'the fixture marker carries a digest');
  const reads = countContentReads(t, [f.cliAuth, f.localAuth, path.join(f.otherCliHome, 'auth.json')]);

  f.h.hold(true);
  const row = (await f.scan())['codex-cli'];
  assert.deepEqual(reads, [], 'no credential file is opened for its contents');
  assert.equal(row.sharedWithCindy, false, 'an invalidated login is not shown as in use');
  f.h.assertNoMismatch();
});

test('a durable Codex disconnect still reads as not shared after the CLI login is refreshed in place', { timeout: 10000 }, async t => {
  const f = await realScan(t);
  const codex = async () => (await f.scan())['codex-cli'];
  // The user disconnected; the binding and the old link are still there (disconnect not finished).
  f.bind({ openai: 'owner-a' });
  assert.ok(writeInvalidatedSystemCodexAuthMarker(f.cindyHome, f.cliAuth, CODEX_USER_DISCONNECT_REASON, f.localAuth));
  assert.equal((await codex()).sharedWithCindy, false);

  fs.writeFileSync(f.cliAuth, 'synthetic-cli-login-refreshed');
  assert.equal(fs.statSync(f.cliAuth, { bigint: true }).ino, fs.statSync(f.localAuth, { bigint: true }).ino, 'still the same file');
  assert.equal((await codex()).sharedWithCindy, false, 'a refreshed CLI login does not undo the disconnect');
  f.h.assertNoMismatch();
});

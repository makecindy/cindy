/*
 * 测试价值
 * - 生产入口：Desktop proxy → 真实 HTTP → Host 通用 route → 生产绑定（agent-binaries）。
 * - 依据／缺口：4G-5b 首次把 Pi 内核管理注册到本地通用路由。既有 route 测试只验证表结构，
 *   没有覆盖 hold 下安装、安装途中换 hold／换 owner、读中切号、非法槽位与 manager 未就绪。
 * - 最小失败输入：hold 期间 install、install 中途起 hold、跨过整轮 hold 后发布、install 途中换
 *   owner、非法 check/版本、manager 未就绪。
 * - 首轮复审补充（review-r1）：用真实 Host manager、下载器、归档解包、文件锁和合成 zip，
 *   观察生产选择器 findPreferredLocalBinary：下载时进入 hold／跨整轮 hold／切号，任何时刻都
 *   选不到新版本，正式目录与 selected.json 都不出现，随后手动重试成功；窗口放弃等待（连接关闭）
 *   后 Host 不再发布；hold 中读 state 只读 selected.json.bak，不改名；安装的等待预算覆盖 Host 预算。
 * - 第二轮复审补充（review-r2）：被拒的安装在正式目录里 rename 次数为 0，rename 返回瞬间也枚举不到
 *   带 .verified 的目录（先改名再撤回的顺序会被看见）。selected.json 已写入后回包丢失，窗口得到
 *   RESULT_UNKNOWN 而非确定失败；重连后 state 的 selectedVersion 报 Host 的持久选择，旧内核仍在
 *   运行时 currentVersion 如实报旧版本。
 * - 第三轮复审补充（review-r3）：原生 Pi 在所选目录里就地升级到 1.2.4，保存的选择仍记 1.2.1，上游为
 *   1.2.3。state 另报 nextVersion（所选可执行文件自报的版本），上游“更新”到更低版本在下载前被拒
 *   （not-newer，下载 0 次、选择与目录不变）；恢复官方版仍是显式降级入口。选择读不出、所选目录不可用、
 *   没有选择三种 state 可区分，旧内核仍在运行时也如实报 selection-invalid。
 * - 第四轮复审补充（review-r4）：一次安装里同一路径只探测一次版本：第一次读到 1.2.4、之后的探测都
 *   失败时仍以 1.2.4 拒绝（not-newer，下载 0 次）；探测本身失败时上游更新按 version-unknown 在查询
 *   与下载前拒绝，恢复官方版不受影响。一次 state 读取只读一次选择，读到一半选择变得不可读也不会报出
 *   缺 selectedVersion 的半截状态。
 * - fix-r4b：探测期间进入 hold 或调用被中止、且探测失败时，回 hold 的拒绝或中止本身，不回
 *   version-unknown；查上游 0 次、下载 0 次。
 * - tier：进程内联调；隔离 HOME 与临时 profile，单 loopback HTTP listener，无 Electron。
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { HOST_IPC_FAMILIES, findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { holdError } from '../agent/profile-hold.ts';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.ts';
import { initLogger } from '../../../desktop/src/main/logger.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.ts';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { agentBinariesIpcBindings } from './agent-binaries.ts';
import { hostOutbound } from '../outbound.mjs';
import { createHostPiKernelManager } from '../agent/pi-kernel.ts';
import { findPreferredLocalBinary } from '../../../desktop/src/main/agent-binaries/local-version-selection.ts';
import { PI_SELECTION_VERIFIED_MARKER } from '../../../desktop/src/main/agent-binaries/pi-kernel-selection.ts';
import type { PiKernelState } from '../../../desktop/src/shared/piKernel.js';

const JSZip = createRequire(new URL('../../../desktop/package.json', import.meta.url))('jszip');

const INSTANCE = 'batch4g5b-fixture';
const TOKEN = 'batch4g5b-loopback-token';
const ENTRIES = HOST_IPC_FAMILIES['maker-agent-binaries'];
const EXECUTABLE = process.platform === 'win32' ? 'pi.exe' : 'pi';
const piState = (version = '1.2.3'): PiKernelState => ({
  currentVersion: version, restartRequired: false, operation: null,
  official: { release: null, checkedAt: null, error: false },
  upstream: { release: null, checkedAt: null, error: false },
});

async function listen(t: TestContext, server: ReturnType<typeof createHostServer>) {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function fixture(t: TestContext, { manager }: { manager?: unknown } = {}) {
  t = lifoCleanup(t);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-4g5b-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  fs.mkdirSync(profile, { recursive: true });
  initLogger({ logDir: path.join(root, 'logs'), level: 'debug', isPackaged: true, version: 'batch4g5b-fixture' });
  configureUserDataDir(profile);
  const setOwner = (ownerId: string | null) => configureHostOwner({ userDataDir: profile, ownerId });
  setOwner('owner-a');
  t.after(() => setOwner(null));

  let held = false;
  let holdGeneration = 0;
  const isOwnerCurrent = (ingress: { dataOwnerId: string | null; ownerGeneration: number }) => {
    const now = getActiveDataOwnerPushStamp();
    return now.dataOwnerId === ingress.dataOwnerId && now.ownerGeneration === ingress.ownerGeneration;
  };
  const deps = {
    agentBinaries: {
      piKernel: () => manager ?? null,
      isOwnerCurrent,
      isOwnerBoundaryPending: () => false,
      assertWritable: () => { if (held) throw holdError('desktop-handover'); },
      profileHoldGeneration: () => holdGeneration,
    },
  };
  const bindings = agentBinariesIpcBindings(deps as never);
  const events: Array<{ outcome?: string }> = [];
  const route = createHostIpcRoute({
    instanceId: INSTANCE,
    readOwnerStamp: getActiveDataOwnerPushStamp,
    assertWritable: () => { if (held) throw holdError('desktop-handover'); },
    bindings,
    entries: ENTRIES,
    log: event => events.push(event),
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
  const replies: Array<{ status: number; body: any }> = [];
  const proxy = createHostIpcProxy({
    baseUrl, token: TOKEN, instanceId: INSTANCE,
    readOwner: getAuthState,
    applyAuthState() {},
    async fetch(input, options) {
      const response = await fetch(input, options);
      if (String(input).startsWith(baseUrl + '/api/ipc/')) {
        replies.push({ status: response.status, body: await response.clone().json() });
      }
      return response;
    },
  });
  return {
    setOwner, replies, events, bindings, baseUrl,
    /** Drops every open HTTP connection, as a lost loopback link would; the Host keeps running. */
    dropConnections: () => server.closeAllConnections(),
    hold: (value: boolean) => {
      if (value && !held) holdGeneration += 1;
      held = value;
    },
    holdGeneration: () => holdGeneration,
    invoke: (channel: string, args: unknown[] = []): Promise<any> => proxy.invoke(findHostIpcEntry(channel)!, args),
    assertNoMismatch: () => assert.deepEqual(events.filter(event => event.outcome === 'result_mismatch'), []),
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
type RealInstall = Awaited<ReturnType<typeof realInstall>>;

function fakeManager() {
  const calls: { state: number; check: number; install: unknown[]; published: number } = { state: 0, check: 0, install: [], published: 0 };
  const state = piState();
  return {
    calls,
    state: async () => { calls.state += 1; return state; },
    check: async () => { calls.check += 1; return { ...state, upstream: { ...state.upstream, checkedAt: 123 } }; },
    install: async (input: { version: string }, beforePublish?: () => void) => {
      calls.install.push(input);
      beforePublish?.();
      calls.published += 1;
      return input.version;
    },
  };
}

test('Pi kernel state reads through state or check and rejects bad inputs', { timeout: 10000 }, async t => {
  const manager = fakeManager();
  const h = await fixture(t, { manager });
  assert.deepEqual(await h.invoke('maker:agent:pi-kernel-state'), piState());
  assert.equal(manager.calls.state, 1);
  assert.deepEqual(await h.invoke('maker:agent:pi-kernel-state', [true]), { ...piState(), upstream: { ...piState().upstream, checkedAt: 123 } });
  assert.equal(manager.calls.check, 1);
  await assert.rejects(h.invoke('maker:agent:pi-kernel-state', ['yes']), { code: 'INVALID_PARAMS' });
  h.hold(true);
  assert.deepEqual(await h.invoke('maker:agent:pi-kernel-state'), piState());
  h.assertNoMismatch();
});

test('Pi kernel state refuses while no manager is ready', { timeout: 10000 }, async t => {
  const h = await fixture(t, { manager: null });
  await assert.rejects(h.invoke('maker:agent:pi-kernel-state'), { code: 'PRECONDITION_FAILED' });
  h.assertNoMismatch();
});

test('Pi kernel route detects missing fields and unexpected paths in results', { timeout: 10000 }, async t => {
  const { restartRequired, ...partial } = piState();
  let state: unknown = partial;
  const h = await fixture(t, { manager: { ...fakeManager(), state: async () => state } });
  await h.invoke('maker:agent:pi-kernel-state');
  state = { ...partial, restartRequired, binaryPath: '/fixture/pi' };
  await assert.rejects(h.invoke('maker:agent:pi-kernel-install', [{ source: 'official', version: '1.2.3' }]), { code: 'RESULT_UNKNOWN' });
  assert.deepEqual(h.events.map(event => event.outcome), ['result_mismatch', 'result_mismatch']);
});

test('Pi kernel install validates the target and never starts during a hold', { timeout: 10000 }, async t => {
  const manager = fakeManager();
  const h = await fixture(t, { manager });

  await assert.rejects(h.invoke('maker:agent:pi-kernel-install', [{ source: 'official', version: '1.2' }]), { code: 'INVALID_PARAMS' });
  await assert.rejects(h.invoke('maker:agent:pi-kernel-install', [{ source: 'mirror', version: '1.2.3' }]), { code: 'INVALID_PARAMS' });
  await assert.rejects(h.invoke('maker:agent:pi-kernel-install', [{ source: 'official', version: '1.2.3', extra: true }]), { code: 'INVALID_PARAMS' });
  assert.equal(manager.calls.install.length, 0);

  h.hold(true);
  await assert.rejects(h.invoke('maker:agent:pi-kernel-install', [{ source: 'official', version: '1.2.3' }]), { code: 'PRECONDITION_FAILED' });
  assert.equal(manager.calls.install.length, 0, 'a hold must not start an install');
  h.hold(false);

  assert.deepEqual(await h.invoke('maker:agent:pi-kernel-install', [{ source: 'official', version: '1.2.3' }]),
    piState());
  assert.equal(manager.calls.published, 1);
  h.assertNoMismatch();
});

test('Pi kernel install refuses to publish when a hold starts during the download', { timeout: 15000 }, async t => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const calls: unknown[] = [];
  let published = 0;
  const manager = {
    state: async () => piState(),
    check: async () => piState(),
    install: async (input: { version: string }, beforePublish?: () => void) => {
      calls.push(input);
      started.resolve();
      await release.promise;
      beforePublish?.();
      published += 1;
      return input.version;
    },
  };
  const h = await fixture(t, { manager });

  const pending = h.invoke('maker:agent:pi-kernel-install', [{ source: 'upstream', version: '2.0.0' }]);
  await started.promise;
  h.hold(true);
  release.resolve();
  await assert.rejects(pending, { code: 'PRECONDITION_FAILED', message: /desktop-handover$/ });
  assert.equal(published, 0, 'the publish must be refused under the hold');
  assert.deepEqual(h.replies.at(-1)!.body.error.code, 'PRECONDITION_FAILED');
  h.assertNoMismatch();
});

test('Pi kernel install refuses a publish that waited out a whole hold cycle', { timeout: 15000 }, async t => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let published = 0;
  const manager = {
    state: async () => piState(),
    check: async () => piState(),
    install: async (input: { version: string }, beforePublish?: () => void) => {
      started.resolve();
      await release.promise;
      beforePublish?.();
      published += 1;
      return input.version;
    },
  };
  const h = await fixture(t, { manager });

  const pending = h.invoke('maker:agent:pi-kernel-install', [{ source: 'official', version: '1.2.3' }]);
  await started.promise;
  h.hold(true);
  h.hold(false);
  assert.ok(h.holdGeneration() > 0);
  release.resolve();
  await assert.rejects(pending, { code: 'PRECONDITION_FAILED' });
  assert.equal(published, 0, 'a write that crossed a hold cycle must not publish');
  h.assertNoMismatch();
});

test('Pi kernel install drops a mid-install owner switch with owner_scope_changed', { timeout: 15000 }, async t => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const calls: unknown[] = [];
  let published = 0;
  const manager = {
    state: async () => piState(),
    check: async () => piState(),
    install: async (input: { version: string }, beforePublish?: () => void) => {
      calls.push(input);
      started.resolve();
      await release.promise;
      beforePublish?.();
      published += 1;
      return input.version;
    },
  };
  const h = await fixture(t, { manager });

  const pending = h.invoke('maker:agent:pi-kernel-install', [{ source: 'upstream', version: '2.0.0' }]);
  await started.promise;
  h.setOwner('owner-b');
  release.resolve();
  await assert.rejects(pending, { code: 'OWNER_CHANGED' });
  assert.equal(published, 0, 'the old account never publishes');
  assert.deepEqual(h.replies.at(-1), {
    status: 409,
    body: { ok: false, error: { code: 'owner_scope_changed', message: 'Active account changed' } },
  });
  assert.deepEqual(calls, [{ source: 'upstream', version: '2.0.0' }]);
  h.assertNoMismatch();
});

test('an owner switch after the publish guard still refuses the delivered state', { timeout: 10000 }, async t => {
  let h: Awaited<ReturnType<typeof fixture>>;
  const manager = {
    state: async () => piState(),
    check: async () => piState(),
    install: async (input: { version: string }, beforePublish?: () => void) => {
      beforePublish?.();
      h.setOwner('owner-b');
      return input.version;
    },
  };
  h = await fixture(t, { manager });
  const ctx = { caller: 'local' as const, owner: { ...getActiveDataOwnerPushStamp() }, signal: new AbortController().signal };
  await assert.rejects(
    h.bindings['maker:agent:pi-kernel-install']([{ source: 'official', version: '1.2.3' }], ctx) as Promise<unknown>,
    { code: 'OWNER_CHANGED' },
  );
  h.assertNoMismatch();
});

test('a stale binding context is refused before any manager call', { timeout: 10000 }, async t => {
  const manager = fakeManager();
  const h = await fixture(t, { manager });
  const ctx = { caller: 'local' as const, owner: { ...getActiveDataOwnerPushStamp() }, signal: new AbortController().signal };
  h.setOwner('owner-b');
  assert.throws(() => h.bindings['maker:agent:pi-kernel-state']([], ctx), { code: 'OWNER_CHANGED' });
  await assert.rejects(h.bindings['maker:agent:pi-kernel-install']([{ source: 'official', version: '1.2.3' }], ctx) as Promise<unknown>, { code: 'OWNER_CHANGED' });
  assert.equal(manager.calls.state, 0);
  assert.equal(manager.calls.install.length, 0);
  h.assertNoMismatch();
});

/**
 * The production Host manager over a synthetic zip: real download (its fetch answered
 * in-process), archive extraction, install lock, staging and publish. The version probe reads
 * the file, so nothing is executed.
 */
async function realInstall(t: TestContext, { fetchHook = async () => {}, probeHook = async () => {}, current, writeSelection, platform }: {
  fetchHook?: () => Promise<void>;
  probeHook?: (binary: string, signal?: AbortSignal) => Promise<void>;
  current?: () => string | undefined;
  writeSelection?: (file: string, data: string) => void;
  platform?: NodeJS.Platform;
} = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-4g5b-pi-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const zip = new JSZip();
  zip.file(`pi/${EXECUTABLE}`, '1.2.3');
  const bytes = await zip.generateAsync({ type: 'nodebuffer' });
  const probe = async (binary: string, signal?: AbortSignal) => { await probeHook(binary, signal); return fs.promises.readFile(binary, 'utf8'); };
  let requests = 0;
  let lookups = 0;
  t.mock.method(hostOutbound, 'outboundFetch', async () => { requests += 1; await fetchHook(); return new Response(bytes); });
  const manager = createHostPiKernelManager(base, {
    probe,
    current, writeSelection, platform,
    lookup: async () => (lookups += 1, { version: '1.2.3', url: 'https://127.0.0.1/pi.zip', format: 'zip', executable: EXECUTABLE,
      sha256: createHash('sha256').update(bytes).digest('hex') }),
  });
  const root = path.join(base, 'pi');
  const h = await fixture(t, { manager });
  // What a starting runtime would pick without a selection (harness-binary.ts).
  const selectable = async () => (await findPreferredLocalBinary(() => root, EXECUTABLE, undefined, probe))?.version ?? null;
  const versionDirs = () => (fs.existsSync(root) ? fs.readdirSync(root) : []).filter(name => /^\d+\.\d+\.\d+-/.test(name));
  const staging = () => fs.readdirSync(base).filter(name => name.startsWith('.pi-update-'));
  return {
    h, manager, root, base, probe, selectable, versionDirs, staging,
    requests: () => requests,
    lookups: () => lookups,
    install: () => h.invoke('maker:agent:pi-kernel-install', [{ source: 'upstream', version: '1.2.3' }]),
  };
}

/**
 * Watch every publish rename into the install root, and what a scan of the root would find the
 * moment the rename returns (directories carrying `.verified`). A refused install must not rename
 * at all: another process can enumerate the root between a rename and its undo.
 */
function watchPublish(t: TestContext, f: RealInstall) {
  const rename = fs.renameSync;
  const seen: { renames: number; visible: number[] } = { renames: 0, visible: [] };
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike, ...rest: []) => {
    const result = rename.call(fs, from, to, ...rest);
    if (path.dirname(path.resolve(String(to))) === f.root && /^\d+\.\d+\.\d+-/.test(path.basename(String(to)))) {
      seen.renames += 1;
      seen.visible.push(f.versionDirs().filter(name => fs.existsSync(path.join(f.root, name, '.verified'))).length);
    }
    return result;
  });
  return seen;
}

/** Watch the staged marker before the selection can name its directory. */
function watchMarker(t: TestContext, f: RealInstall) {
  const write = fs.promises.writeFile.bind(fs.promises);
  const seen: Array<string | null> = [];
  t.mock.method(fs.promises, 'writeFile', async (file: Parameters<typeof write>[0], ...rest: [Parameters<typeof write>[1], Parameters<typeof write>[2]?]) => {
    await write(file, ...rest);
    if (path.basename(String(file)) === PI_SELECTION_VERIFIED_MARKER) seen.push(await f.selectable());
  });
  return seen;
}

for (const [boundary, move, code] of <Array<[string, (h: Fixture) => void, string]>>[
  ['a hold starts', h => h.hold(true), 'PRECONDITION_FAILED'],
  ['a whole hold cycle turns over', h => { h.hold(true); h.hold(false); }, 'PRECONDITION_FAILED'],
  ['the owner switches', h => h.setOwner('owner-b'), 'OWNER_CHANGED'],
]) {
  test(`a real Pi install never becomes selectable when ${boundary} during the download, and a retry succeeds`, { timeout: 20000 }, async t => {
    let moved = false;
    let h: Fixture;
    const f = await realInstall(t, { fetchHook: async () => { if (!moved) { moved = true; move(h); } } });
    h = f.h;
    const marker = watchMarker(t, f);
    const published = watchPublish(t, f);

    await assert.rejects(f.install(), { code });
    assert.deepEqual(published, { renames: 0, visible: [] }, 'a refused install never renames into the install root');
    assert.deepEqual(marker, [null], 'when the marker was written nothing was selectable');
    assert.equal(await f.selectable(), null, 'no selectable version after the refusal');
    assert.deepEqual(f.versionDirs(), [], 'nothing was published into the install root');
    assert.equal(fs.existsSync(path.join(f.root, 'selected.json')), false);
    assert.deepEqual(f.staging(), [], 'the staged release was removed');

    h.hold(false);
    if (boundary === 'the owner switches') h.setOwner('owner-a');
    const state = await f.install();
    assert.equal(state.currentVersion, '1.2.3', 'the user can retry right away');
    assert.equal(await f.selectable(), '1.2.3');
    assert.equal(f.versionDirs().length, 1);
    assert.deepEqual(f.staging(), []);
    assert.deepEqual(published, { renames: 1, visible: [0] }, 'the retry renames once and does not expose the scan marker before selection');
  });
}

test('a real Pi install the window stopped waiting for is not published afterwards', { timeout: 20000 }, async t => {
  let first = true;
  const probing = Promise.withResolvers<void>();
  // The download and unpack finish; the version probe (the last step before the publish)
  // waits until the Host has seen the window's connection close, then reports success as if
  // it had finished in that very moment.
  const f = await realInstall(t, { probeHook: async (_binary: string, signal?: AbortSignal) => {
    if (!first) return;
    first = false;
    probing.resolve();
    if (!signal!.aborted) await new Promise(resolve => signal!.addEventListener('abort', resolve, { once: true }));
  } });
  const marker = watchMarker(t, f);
  const published = watchPublish(t, f);
  const settled: Array<Promise<string>> = [];
  const install = f.manager.install.bind(f.manager);
  t.mock.method(f.manager, 'install', (...args: Parameters<typeof install>) => {
    const running = install(...args);
    settled.push(running.then(() => 'published', () => 'abandoned'));
    return running;
  });
  const entry = findHostIpcEntry('maker:agent:pi-kernel-install');
  const proxy = createHostIpcProxy({
    baseUrl: f.h.baseUrl, token: TOKEN, instanceId: INSTANCE,
    readOwner: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
    applyAuthState() {},
    // The window's 300 ms patience still decides when it gives up. The connection it closes is
    // held open until the install waits in its version probe (an explicit latch, not a timing
    // guess), so under load the Host still sees the close at that step.
    async fetch(input, options) {
      const latched = new AbortController();
      options?.signal?.addEventListener('abort', () => {
        void probing.promise.then(() => latched.abort(options.signal!.reason));
      }, { once: true });
      return fetch(input, { ...options, signal: latched.signal });
    },
  });
  // Same contract; only the window's own patience is short (the timeout is not part of it).
  // The request was sent, so the window cannot tell a failure from a late success.
  await assert.rejects(proxy.invoke({ ...entry!, timeoutMs: 300 }, [{ source: 'upstream', version: '1.2.3' }]),
    { code: 'RESULT_UNKNOWN' });
  assert.equal(settled.length, 1);
  assert.equal(await settled[0], 'abandoned', 'the Host stopped the install the window gave up on');
  assert.equal((await f.manager.state()).operation, null, 'the abandoned install has ended');
  assert.deepEqual(marker, [null]);
  assert.deepEqual(published, { renames: 0, visible: [] });
  assert.equal(await f.selectable(), null, 'the Host did not install behind the window\'s failure');
  assert.equal(fs.existsSync(path.join(f.root, 'selected.json')), false);
  assert.deepEqual(f.versionDirs(), []);
  assert.deepEqual(f.staging(), []);

  assert.equal((await f.install()).currentVersion, '1.2.3', 'a retry installs normally');
});

for (const running of [false, true]) {
  test(`an install whose reply is lost after the selection is saved reads as unknown, and the Host's selection settles it${running ? ' while an older kernel keeps running' : ''}`, { timeout: 20000 }, async t => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-4g5b-running-')));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const old = path.join(base, 'pi-1.1.0');
    fs.writeFileSync(old, '1.1.0');
    let f: RealInstall;
    let dropped = false;
    // The install has published and saved its selection; the reply is being prepared (the state
    // read probes the version) when the loopback link drops. The Host keeps running.
    f = await realInstall(t, {
      current: running ? () => old : undefined,
      probeHook: async () => {
        if (dropped || !fs.existsSync(path.join(f.root, 'selected.json'))) return;
        dropped = true;
        f.h.dropConnections();
      },
    });
    const { h } = f;

    await assert.rejects(f.install(), { code: 'RESULT_UNKNOWN' }, 'a reply lost after sending is not a failure');
    assert.ok(dropped, 'the link dropped after the selection was saved');
    const state = await h.invoke('maker:agent:pi-kernel-state');
    assert.equal(state.selectedVersion, '1.2.3', 'the Host reports its saved selection');
    assert.equal(state.currentVersion, running ? '1.1.0' : '1.2.3', 'and the version that is actually running');
    assert.equal(state.restartRequired, true);
    assert.equal(f.versionDirs().length, 1);
    assert.equal(f.requests(), 1, 'nothing was replayed');
    h.assertNoMismatch();
  });
}

/** A managed selection of `recorded` whose executable now reports `runs` (a native in-place update). */
function selectInPlace(f: RealInstall, recorded: string, runs: string, { verified = true }: { verified?: boolean } = {}) {
  const selection = { schema: 1, source: 'upstream', version: recorded, directory: `${recorded}-${randomUUID()}` };
  const directory = path.join(f.root, selection.directory);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, EXECUTABLE), runs, { mode: 0o755 });
  if (verified) fs.writeFileSync(path.join(directory, '.verified'), '');
  fs.writeFileSync(path.join(f.root, 'selected.json'), JSON.stringify(selection));
}

test('a Host state read that overlaps a completed install reports the newly saved version', { timeout: 10000 }, async t => {
  const probing = Promise.withResolvers<void>();
  const finishProbe = Promise.withResolvers<void>();
  const downloading = Promise.withResolvers<void>();
  const finishDownload = Promise.withResolvers<void>();
  const f = await realInstall(t, {
    fetchHook: async () => { downloading.resolve(); await finishDownload.promise; },
    probeHook: async binary => {
      if (!path.basename(path.dirname(binary)).startsWith('1.2.1-')) return;
      probing.resolve();
      await finishProbe.promise;
    },
  });
  selectInPlace(f, '1.2.1', '1.2.1');
  const installation = f.h.invoke('maker:agent:pi-kernel-install', [{ source: 'official', version: '1.2.3' }]);
  await downloading.promise;
  const read = f.h.invoke('maker:agent:pi-kernel-state');
  try {
    await probing.promise;
    finishDownload.resolve();
    await installation;
  } finally {
    finishDownload.resolve();
    finishProbe.resolve();
  }
  const state = await read;
  assert.equal(state.operation, null);
  assert.equal(state.selectedVersion, '1.2.3');
  assert.equal(state.nextVersion, '1.2.3');
  assert.equal(state.restartRequired, true);
  f.h.assertNoMismatch();
});

test('a published Pi kernel stays successful when temporary files cannot be discarded', { timeout: 10000 }, async t => {
  const f = await realInstall(t);
  const rm = fs.promises.rm.bind(fs.promises);
  let discardAttempts = 0;
  t.mock.method(fs.promises, 'rm', async (file: fs.PathLike, options?: fs.RmOptions) => {
    if (path.dirname(String(file)) === f.base && path.basename(String(file)).startsWith('.pi-update-')) {
      discardAttempts += 1;
      throw Object.assign(new Error('staging files busy'), { code: 'EBUSY' });
    }
    await rm(file, options);
  });
  const state = await f.install();
  assert.equal(discardAttempts, 1);
  assert.equal(state.selectedVersion, '1.2.3');
  assert.equal(state.restartRequired, true);
  assert.equal(state.operation, null);
  f.h.assertNoMismatch();
});

test('a failed Pi selection never exposes the new install even when Windows prevents cleanup', { timeout: 10000 }, async t => {
  const failure = new Error('selection write failed');
  const f = await realInstall(t, { platform: 'win32', writeSelection: () => { throw failure; } });
  const rm = fs.promises.rm.bind(fs.promises);
  const published = watchPublish(t, f);
  let scannedDuringRollback = false;
  t.mock.method(fs.promises, 'rm', async (file: fs.PathLike, options?: fs.RmOptions) => {
    if (path.dirname(String(file)) === f.root) {
      assert.equal(await f.selectable(), null, 'a startup scan during rollback cannot select the release');
      scannedDuringRollback = true;
      throw Object.assign(new Error('directory busy'), { code: 'EBUSY' });
    }
    await rm(file, options);
  });
  await assert.rejects(f.manager.install({ source: 'official', version: '1.2.3' }), error => error === failure);
  assert.equal(scannedDuringRollback, true);
  assert.deepEqual(published, { renames: 1, visible: [0] });
  assert.equal(await f.manager.selectedBinary(), null);
  assert.equal(await f.selectable(), null);
  assert.equal(f.versionDirs().length, 1, 'the fault leaves a directory that the selector ignores');
  assert.deepEqual(f.staging(), []);
});

test('a saved Pi selection stays usable when the scan marker cannot be finalized', { timeout: 10000 }, async t => {
  const f = await realInstall(t);
  const rename = fs.renameSync.bind(fs);
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (path.basename(String(from)) === PI_SELECTION_VERIFIED_MARKER) throw Object.assign(new Error('marker busy'), { code: 'EBUSY' });
    rename(from, to);
  });
  const state = await f.install();
  assert.equal(state.selectedVersion, '1.2.3');
  assert.equal(state.nextVersion, '1.2.3');
  assert.equal(await f.probe((await f.manager.selectedBinary())!), '1.2.3');
  assert.equal(await f.selectable(), null, 'the saved selection rather than the fallback scan is authoritative');
  f.h.assertNoMismatch();
});

for (const running of [false, true]) {
  test(`after a native in-place update, an upstream update to an older version is refused before any download${running ? ' while an older kernel keeps running' : ''}`, { timeout: 20000 }, async t => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-4g5b-native-')));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const old = path.join(base, 'pi-1.1.0');
    fs.writeFileSync(old, '1.1.0');
    const f = await realInstall(t, { current: running ? () => old : undefined });
    selectInPlace(f, '1.2.1', '1.2.4');
    const view = (state: any) => ({ current: state.currentVersion, selected: state.selectedVersion, next: state.nextVersion, error: state.error });

    const before = await f.h.invoke('maker:agent:pi-kernel-state', [true]);
    assert.equal(before.upstream.release.version, '1.2.3');
    assert.deepEqual(view(before), { current: running ? '1.1.0' : '1.2.4', selected: '1.2.1', next: '1.2.4', error: undefined },
      'the state reports what the next start runs next to the saved selection');
    const selection = fs.readFileSync(path.join(f.root, 'selected.json'), 'utf8');
    const directories = f.versionDirs();
    const published = watchPublish(t, f);

    // The request the earlier window sent for this state.
    await assert.rejects(f.install(), (error: any) => error.code === 'PRECONDITION_FAILED' && /not-newer/.test(error.message));
    assert.equal(f.requests(), 0, 'nothing was downloaded');
    assert.deepEqual(published, { renames: 0, visible: [] });
    assert.equal(fs.readFileSync(path.join(f.root, 'selected.json'), 'utf8'), selection, 'the selection is unchanged');
    assert.deepEqual(f.versionDirs(), directories);
    assert.deepEqual(view(await f.h.invoke('maker:agent:pi-kernel-state')), view(before), 'the next start still runs 1.2.4');

    // Restoring the official release stays the explicit way to a lower version.
    const restored = await f.h.invoke('maker:agent:pi-kernel-install', [{ source: 'official', version: '1.2.3' }]);
    assert.deepEqual({ selected: restored.selectedVersion, next: restored.nextVersion }, { selected: '1.2.3', next: '1.2.3' });
    assert.equal(f.requests(), 1);
    f.h.assertNoMismatch();
  });

  test(`the state tells an unreadable selection, an unusable selected directory and no selection apart${running ? ' while an older kernel keeps running' : ''}`, { timeout: 20000 }, async t => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-4g5b-shapes-')));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const old = path.join(base, 'pi-1.1.0');
    fs.writeFileSync(old, '1.1.0');
    const f = await realInstall(t, { current: running ? () => old : undefined });
    const current = running ? '1.1.0' : null;
    const read = async () => {
      const state = await f.h.invoke('maker:agent:pi-kernel-state');
      return { current: state.currentVersion, selected: state.selectedVersion, next: state.nextVersion, error: state.error };
    };
    const reset = () => { fs.rmSync(f.root, { recursive: true, force: true }); fs.mkdirSync(f.root, { recursive: true }); };

    reset();
    assert.deepEqual(await read(), { current, selected: undefined, next: undefined, error: undefined }, 'nothing selected');

    reset();
    fs.writeFileSync(path.join(f.root, 'selected.json'), '{"schema":1,');
    assert.deepEqual(await read(), { current, selected: undefined, next: undefined, error: 'selection-invalid' },
      'the selection cannot be read: no selected version, but not "nothing selected" either');

    reset();
    selectInPlace(f, '1.2.3', '1.2.3', { verified: false });
    assert.deepEqual(await read(), { current, selected: '1.2.3', next: undefined, error: 'selection-invalid' },
      'the selection names a directory that cannot run');
    f.h.assertNoMismatch();
  });
}

for (const running of [false, true]) {
  test(`an upstream update judges the version the install probed once, and is refused when it cannot be read${running ? ' while an older kernel keeps running' : ''}`, { timeout: 20000 }, async t => {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-4g5b-probe-')));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const old = path.join(base, 'pi-1.1.0');
    fs.writeFileSync(old, '1.1.0');
    // Armed for one install: how many probes may answer before every later one fails (exit 12, no output).
    let answers = Infinity;
    let probes = 0;
    const f = await realInstall(t, {
      current: running ? () => old : undefined,
      probeHook: async () => { probes += 1; if (probes > answers) throw new Error('exit 12'); },
    });
    selectInPlace(f, '1.2.1', '1.2.4');
    await f.h.invoke('maker:agent:pi-kernel-state', [true]);
    const selection = fs.readFileSync(path.join(f.root, 'selected.json'), 'utf8');
    const directories = f.versionDirs();
    const published = watchPublish(t, f);
    const unchanged = (label: string) => {
      assert.equal(f.requests(), 0, `${label}: nothing was downloaded`);
      assert.deepEqual(published, { renames: 0, visible: [] }, label);
      assert.equal(fs.readFileSync(path.join(f.root, 'selected.json'), 'utf8'), selection, `${label}: the selection is unchanged`);
      assert.deepEqual(f.versionDirs(), directories, label);
    };

    // The reviewer's timing: the first probe reads 1.2.4, a second one would fail.
    probes = 0; answers = 1;
    await assert.rejects(f.install(), (error: any) => error.code === 'PRECONDITION_FAILED' && /not-newer/.test(error.message));
    assert.equal(probes, 1, 'the install probed the selected executable once and kept that answer');
    unchanged('second probe fails');

    // The version cannot be read at all: the update is refused before the release lookup.
    probes = 0; answers = 0;
    await assert.rejects(f.install(), (error: any) => error.code === 'PRECONDITION_FAILED' && /version-unknown/.test(error.message));
    unchanged('every probe fails');

    // Restoring the official release is not an update and stays available.
    answers = Infinity;
    const restored = await f.h.invoke('maker:agent:pi-kernel-install', [{ source: 'official', version: '1.2.3' }]);
    assert.equal(restored.selectedVersion, '1.2.3');
    assert.equal(f.requests(), 1);
    f.h.assertNoMismatch();
  });
}

// An account switch is answered OWNER_CHANGED by the route itself whatever the handler throws; a
// hold is not, so the hold is the case the manager's own check decides.
test('an update whose version probe fails after a hold starts answers with the hold refusal, not version-unknown', { timeout: 20000 }, async t => {
  let armed = false;
  const f = await realInstall(t, { probeHook: async () => {
    if (!armed) return;
    armed = false;
    f.h.hold(true);
    throw new Error('probe interrupted');
  } });
  selectInPlace(f, '1.2.1', '1.2.1');
  armed = true;
  await assert.rejects(f.install(), (error: any) => error.code === 'PRECONDITION_FAILED' && !/version-unknown/.test(error.message)
    && /desktop|handover|hold/i.test(error.message));
  assert.equal(armed, false, 'the probe ran and failed');
  assert.equal(f.lookups(), 0, 'no release lookup');
  assert.equal(f.requests(), 0, 'nothing was downloaded');
});

test('an update aborted while its version probe runs ends with the abort, not version-unknown', { timeout: 20000 }, async t => {
  const controller = new AbortController();
  const f = await realInstall(t, { probeHook: async () => { controller.abort(); throw new Error('probe killed'); } });
  selectInPlace(f, '1.2.1', '1.2.1');
  await assert.rejects(f.manager.install({ source: 'upstream', version: '1.2.3' }, () => {}, { signal: controller.signal }),
    (error: any) => error.name === 'AbortError' && error.reason === undefined);
  assert.equal(f.lookups(), 0, 'no release lookup');
  assert.equal(f.requests(), 0, 'nothing was downloaded');
});

test('one state read reads the selection once, so it never reports half of a selection that turned unreadable', { timeout: 20000 }, async t => {
  let corruptOnProbe = false;
  const f = await realInstall(t, { probeHook: async () => {
    // The selection turns unreadable while the read waits for the version probe.
    if (corruptOnProbe) { corruptOnProbe = false; fs.writeFileSync(path.join(f.root, 'selected.json'), '{"schema":1,'); }
  } });
  selectInPlace(f, '1.2.3', '1.2.3');
  corruptOnProbe = true;
  const state = await f.h.invoke('maker:agent:pi-kernel-state');
  assert.equal(corruptOnProbe, false, 'the selection turned unreadable during the read');
  assert.deepEqual({ selected: state.selectedVersion, next: state.nextVersion, error: state.error },
    { selected: '1.2.3', next: '1.2.3', error: undefined }, 'the read reports the selection it resolved');
  const later = await f.h.invoke('maker:agent:pi-kernel-state');
  assert.deepEqual({ selected: later.selectedVersion, next: later.nextVersion, error: later.error },
    { selected: undefined, next: undefined, error: 'selection-invalid' }, 'the next read reports it unreadable');
  f.h.assertNoMismatch();
});

test('the window waits for the whole Host install budget before giving up', () => {
  const entry = findHostIpcEntry('maker:agent:pi-kernel-install')!;
  // 180 s for lookup, download, verify and publish, then a version probe bounded at 5 s.
  assert.ok(entry.timeoutMs! >= 185_000, `timeout ${entry.timeoutMs} must cover the Host budget`);
  assert.ok(entry.timeoutMs! < 300_000, 'and stay under the transport limit');
});

test('Pi kernel state during a hold reads a selection left only as a backup without renaming it', { timeout: 20000 }, async t => {
  const f = await realInstall(t);
  assert.equal((await f.install()).currentVersion, '1.2.3');
  const selected = path.join(f.root, 'selected.json');
  fs.renameSync(selected, `${selected}.bak`);
  const before = fs.readFileSync(`${selected}.bak`, 'utf8');

  f.h.hold(true);
  const state = await f.h.invoke('maker:agent:pi-kernel-state');
  assert.equal(state.currentVersion, '1.2.3', 'the backup is read in memory');
  assert.equal(state.error, undefined);
  assert.equal(fs.existsSync(selected), false, 'a read during a hold does not restore the main file');
  assert.equal(fs.readFileSync(`${selected}.bak`, 'utf8'), before, 'the backup is untouched');
  f.h.hold(false);
  f.h.assertNoMismatch();
});

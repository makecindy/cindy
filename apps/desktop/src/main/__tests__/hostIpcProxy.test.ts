/*
 * 测试价值
 * - 生产入口与可观察结果：createHostIpcProxy().invoke 与 registerHostIpcProxies 注册的 IPC 处理函数；
 *   界面收到的结果或 `[CODE] message` 错误，以及代理实际向 Host 发了哪些请求、发了几次。
 * - Bug／规则依据：docs/host/headless-runtime-plan.md 第 1a 批代理设计——未协商的通道一律 UNSUPPORTED、
 *   账号变化不重试且只刷新一次、断线后合并重连、只读条目满足三条才重试一次、超时中止、
 *   发送方校验先于转发；协商失败不缓存（只缓存明确答复）；启动器钉住 instance 时不换绑（窗口其余部分
 *   仍对着原 instance）；Host 正在停止按断线处理。
 * - 现有覆盖缺口：新模块；hostDelegation.test.ts 只覆盖逐条手写的专用路由。
 * - 最小失败输入：旧 Host（无清单）、指纹不符、owner_scope_changed、host_instance_changed 后换账号、
 *   Host 不回包、外部页面发起调用、清单超时一次、钉住时 Host 换了实例、503 host_stopping。
 * - 文档边界：迟于导航开始的第一次 IPC 不能跨主文档提交复用授权。
 * - 并存方案 A：启动被拒的 409 带原因码时改抛带标记的 PRECONDITION_FAILED（旧 Host 不变），见文件末尾。
 * - tier：unit（进程内假 Host 的 fetch，无网络）。
 */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ fromWebContents: vi.fn() }));
vi.mock('electron', () => ({ BrowserWindow: { fromWebContents: mocks.fromWebContents } }));

import {
  HOST_IPC_CALLER_DOCUMENT_HEADER, HOST_IPC_ENTRIES, HOST_IPC_MANIFEST_TIMEOUT_MS, findHostIpcEntry, hostIpcFingerprint, type HostIpcEntry,
} from '@cindy/maker-shared/host-ipc-registry';

import { createHostIpcProxy, registerHostIpcProxies, type HostIpcOwnerView } from '../host-ipc-proxy';
import { mapIpcErrorToI18nKey } from '../../shared/ipcError';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer';
import { markAppContentWindow } from '../windowFocusClassifier';

const ENTRY = findHostIpcEntry('maker:side-chat:list:v1')!;
const FINGERPRINT = hostIpcFingerprint(ENTRY);
type Reply = { status: number; body: unknown };
type Call = { headers: Record<string, string>; body: { args: unknown[]; owner: unknown }; signal: AbortSignal };

/** In-process Host: answers the four paths the proxy uses and records every call. */
function fakeHost(preconditionMessage?: () => string) {
  const host = {
    instanceId: 'host-a',
    ready: true,
    route: true,
    offered: new Map([[ENTRY.channel, FINGERPRINT]]),
    auth: { dataOwnerId: 'owner-1', ownerGeneration: 1, canEnterApp: true } as HostIpcOwnerView,
    replies: [] as Array<(call: Call) => Reply | Promise<Reply>>,
    /** One-shot manifest behaviour; `undefined` answers normally. */
    manifestOnce: [] as Array<(signal: AbortSignal) => Reply | Promise<Reply>>,
    /** One-shot `/api/auth/state` behaviour; `undefined` answers normally. */
    authOnce: [] as Array<() => Reply | Promise<Reply>>,
    counts: { attachment: 0, manifest: 0, auth: 0 },
    ipc: [] as Call[],
  };
  const fetch = vi.fn(async (url: string, init: { headers: Record<string, string>; body: string; signal: AbortSignal }) => {
    const path = new URL(url).pathname;
    const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    if (path === '/control/attachment') {
      host.counts.attachment++;
      return reply(200, { protocol: 1, instanceId: host.instanceId, ready: host.ready });
    }
    if (path === '/control/ipc-manifest') {
      host.counts.manifest++;
      const once = host.manifestOnce.shift();
      if (once) { const answer = await once(init.signal); return reply(answer.status, answer.body); }
      if (!host.route) return reply(404, { error: 'not_found' });
      if (init.headers['x-cindy-host-instance'] !== host.instanceId) return reply(409, { error: 'host_instance_changed' });
      return reply(200, { protocol: 1, instanceId: host.instanceId,
        entries: [...host.offered].map(([channel, fingerprint]) => ({ channel, fingerprint })) });
    }
    if (path === '/api/auth/state') {
      host.counts.auth++;
      const once = host.authOnce.shift();
      if (once) { const answer = await once(); return reply(answer.status, answer.body); }
      return reply(200, host.auth);
    }
    const call = { headers: init.headers, body: JSON.parse(init.body), signal: init.signal };
    host.ipc.push(call);
    const next = host.replies.shift();
    const answer = next ? await next(call) : { status: 200, body: { ok: true, result: [{ id: 'child' }] } };
    return reply(answer.status, answer.body);
  });
  let view: HostIpcOwnerView = { ...host.auth };
  const applied: unknown[] = [];
  const logs: string[] = [];
  const proxy = (pinned: string | null = 'host-a') => createHostIpcProxy({
    baseUrl: 'http://127.0.0.1:1', token: 'tok', instanceId: pinned ?? undefined, fetch: fetch as unknown as typeof globalThis.fetch,
    readOwner: () => view,
    preconditionMessage,
    applyAuthState: (state) => { applied.push(state); view = state as HostIpcOwnerView; },
    log: (message) => { logs.push(message); },
  });
  return { host, fetch, proxy, applied, logs };
}

const rejection = (code: string): Reply => ({ status: 409, body: { ok: false, error: { code, message: code } } });

describe('host IPC proxy', () => {
  it('forwards with the instance, contract and owner stamp, and restores typed Host errors', async () => {
    const { host, proxy } = fakeHost();
    const unpinned = proxy(null);
    await expect(unpinned.invoke(ENTRY, ['parent'])).resolves.toEqual([{ id: 'child' }]);
    // Without a launcher pin the instance is learned before anything is forwarded.
    expect(host.counts.attachment).toBe(1);
    expect(host.ipc[0]!.headers).toMatchObject({ authorization: 'Bearer tok', 'x-cindy-host-instance': 'host-a',
      'x-cindy-ipc-contract': FINGERPRINT });
    expect(host.ipc[0]!.body).toEqual({ args: ['parent'], owner: { dataOwnerId: 'owner-1', ownerGeneration: 1 } });

    // Trailing `undefined` arguments are trimmed before JSON serialization so optional trailing
    // positional params do not arrive on the Host as JSON `null`.
    await expect(unpinned.invoke(ENTRY, ['parent', undefined, undefined])).resolves.toEqual([{ id: 'child' }]);
    expect(host.ipc[1]!.body).toEqual({ args: ['parent'], owner: { dataOwnerId: 'owner-1', ownerGeneration: 1 } });

    host.replies.push(() => ({ status: 404, body: { ok: false, error: { code: 'NOT_FOUND', message: 'Source task is unavailable' } } }));
    await expect(unpinned.invoke(ENTRY, ['parent'])).rejects.toMatchObject({
      code: 'NOT_FOUND', message: '[NOT_FOUND] Source task is unavailable' });
    expect(host.counts.manifest).toBe(1);
  });

  it.each([
    ['an older Host without the route', (h: ReturnType<typeof fakeHost>['host']) => { h.route = false; }],
    ['a Host that does not offer the channel', (h: ReturnType<typeof fakeHost>['host']) => { h.offered.clear(); }],
    ['a Host with another contract', (h: ReturnType<typeof fakeHost>['host']) => { h.offered.set(ENTRY.channel, 'other'); }],
  ])('answers UNSUPPORTED_CAPABILITY for %s without calling the channel', async (_label, setup) => {
    const { host, proxy } = fakeHost();
    setup(host);
    const client = proxy();
    await expect(client.invoke(ENTRY, ['parent'])).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(client.invoke(ENTRY, ['parent'])).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(host.ipc).toHaveLength(0);
    // Negotiated once per instance; a reconnect renegotiates.
    expect(host.counts.manifest).toBe(1);
    client.invalidate();
    await expect(client.invoke(ENTRY, ['parent'])).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(host.counts.manifest).toBe(2);
  });

  it('stops forwarding a channel the Host reports as a contract mismatch', async () => {
    const { host, proxy } = fakeHost();
    const client = proxy();
    host.replies.push(() => rejection('contract_mismatch'));
    await expect(client.invoke(ENTRY, ['parent'])).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(client.invoke(ENTRY, ['parent'])).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(host.ipc).toHaveLength(1);
  });

  it('an account change fails each call without retry and refreshes the auth state once for all of them', async () => {
    const { host, proxy, applied } = fakeHost();
    const client = proxy();
    host.auth = { dataOwnerId: 'owner-2', ownerGeneration: 2, canEnterApp: true };
    host.replies.push(...Array.from({ length: 3 }, () => () => rejection('owner_scope_changed')));
    const results = await Promise.allSettled([1, 2, 3].map(() => client.invoke(ENTRY, ['parent'])));
    expect(results.map((r) => r.status === 'rejected' && (r.reason as { code?: string }).code))
      .toEqual(['OWNER_CHANGED', 'OWNER_CHANGED', 'OWNER_CHANGED']);
    await vi.waitFor(() => expect(applied).toHaveLength(1));
    expect(host.counts.auth).toBe(1);
    expect(host.ipc).toHaveLength(3);
    // The next call carries the account the windows now show.
    await client.invoke(ENTRY, ['parent']);
    expect(host.ipc[3]!.body.owner).toEqual({ dataOwnerId: 'owner-2', ownerGeneration: 2 });
  });

  type Host = ReturnType<typeof fakeHost>['host'];
  it.each<[string, 'pinned' | 'unpinned', 'instance' | 'connection', (h: Host) => void, string | null, number]>([
    // [scenario, launcher pin, first failure, Host state after it, expected error (null = success), forwarded calls]
    // Only an unpinned proxy follows a replaced Host.
    ['same account on a new instance', 'unpinned', 'instance', (h) => { h.instanceId = 'host-b'; h.auth = { ...h.auth, ownerGeneration: 7 }; }, null, 2],
    ['a Host that is not ready', 'unpinned', 'instance', (h) => { h.instanceId = 'host-b'; h.ready = false; }, 'CONNECTION_FAILED', 1],
    ['another account', 'unpinned', 'instance', (h) => { h.instanceId = 'host-b'; h.auth = { ...h.auth, dataOwnerId: 'owner-2' }; }, 'OWNER_CHANGED', 1],
    ['a contract that is gone', 'unpinned', 'instance', (h) => { h.instanceId = 'host-b'; h.offered.clear(); }, 'UNSUPPORTED_CAPABILITY', 1],
    // Pinned: a replaced Host is a lost connection, even for the same account.
    ['same account on a new instance while pinned', 'pinned', 'instance', (h) => { h.instanceId = 'host-b'; }, 'CONNECTION_FAILED', 1],
    // Same process: generations are comparable, so a newer one is an account boundary.
    ['the same instance with a newer generation', 'pinned', 'connection', (h) => { h.auth = { ...h.auth, ownerGeneration: 2 }; }, 'OWNER_CHANGED', 1],
    ['the same instance after a dropped connection', 'pinned', 'connection', () => undefined, null, 2],
  ])('after a lost Host, retries a read once only for %s', async (_label, pin, failure, change, expected, forwarded) => {
    const { host, proxy } = fakeHost();
    const client = proxy(pin === 'pinned' ? 'host-a' : null);
    host.replies.push(() => {
      change(host);
      if (failure === 'connection') throw new TypeError('fetch failed');
      return { status: 409, body: { error: 'host_instance_changed' } };
    });
    const outcome = client.invoke(ENTRY, ['parent']);
    if (expected) await expect(outcome).rejects.toMatchObject({ code: expected });
    else await expect(outcome).resolves.toEqual([{ id: 'child' }]);
    expect(host.ipc).toHaveLength(forwarded);
  });

  it('a pinned proxy never moves to a replaced Host instance', async () => {
    const { host, proxy, logs } = fakeHost();
    const client = proxy('host-a');
    host.instanceId = 'host-b';
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(client.invoke(ENTRY, ['parent'])).rejects.toMatchObject({ code: 'CONNECTION_FAILED' });
    }
    // Negotiation is refused for host-a and the attachment's host-b is not adopted.
    expect(host.counts.attachment).toBe(2);
    expect(host.ipc).toHaveLength(0);
    expect(logs.filter((line) => line.includes('pinned instance'))).toHaveLength(2);
    // The window's other channels recover once the pinned instance answers again.
    host.instanceId = 'host-a';
    await expect(client.invoke(ENTRY, ['parent'])).resolves.toEqual([{ id: 'child' }]);
    expect(host.ipc.every((call) => call.headers['x-cindy-host-instance'] === 'host-a')).toBe(true);
  });

  it('does not keep a failed negotiation: a timeout fails one call and the next call negotiates again', async () => {
    vi.useFakeTimers();
    try {
      const { host, proxy } = fakeHost();
      const client = proxy();
      host.manifestOnce.push((signal) => new Promise<Reply>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      }));
      const first = expect(client.invoke(ENTRY, ['parent'])).rejects.toMatchObject({ code: 'CONNECTION_TIMEOUT' });
      await vi.advanceTimersByTimeAsync(HOST_IPC_MANIFEST_TIMEOUT_MS);
      await first;
      expect(host.ipc).toHaveLength(0);
      // Host answers again; no invalidate() (the event stream never dropped).
      await expect(client.invoke(ENTRY, ['parent'])).resolves.toEqual([{ id: 'child' }]);
      expect(host.counts.manifest).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each<[string, Reply | 'drop', string | null]>([
    // [manifest answer, expected error for this call (null = re-attached and retried)]
    ['a dropped connection', 'drop', null],
    ['a stopping Host', { status: 503, body: { error: 'host_stopping' } }, null],
    ['an unexpected status', { status: 500, body: { error: 'internal' } }, 'CONNECTION_FAILED'],
    ['a malformed manifest', { status: 200, body: { protocol: 1, instanceId: 'host-a' } }, 'CONNECTION_FAILED'],
  ])('a negotiation that fails with %s is not cached', async (_label, answer, expected) => {
    const { host, proxy } = fakeHost();
    const client = proxy();
    host.manifestOnce.push(() => {
      if (answer === 'drop') throw new TypeError('fetch failed');
      return answer;
    });
    const outcome = client.invoke(ENTRY, ['parent']);
    if (expected) await expect(outcome).rejects.toMatchObject({ code: expected });
    else await expect(outcome).resolves.toEqual([{ id: 'child' }]);
    await expect(client.invoke(ENTRY, ['parent'])).resolves.toEqual([{ id: 'child' }]);
    // Failed once, asked again on the next attempt; then kept.
    expect(host.counts.manifest).toBe(2);
    // Only a lost connection re-attaches (pinned: same instance, so the read is retried).
    expect(host.counts.attachment).toBe(expected ? 0 : 1);
  });

  it('a Host that stops during a call is a lost connection, not an internal error', async () => {
    const { host, proxy } = fakeHost();
    const client = proxy();
    host.replies.push(() => { host.ready = false; return { status: 503, body: { error: 'host_stopping' } }; });
    await expect(client.invoke(ENTRY, ['parent'])).rejects.toMatchObject({ code: 'CONNECTION_FAILED' });
    expect(host.counts.attachment).toBe(1);
  });

  it('shares one re-attachment and one negotiation among concurrent calls, and retries after a lost connection', async () => {
    const { host, fetch, proxy } = fakeHost();
    // Unpinned: the proxy may follow the replaced Host.
    const client = proxy(null);
    await client.invoke(ENTRY, ['parent']);
    expect(host.counts).toEqual({ attachment: 1, manifest: 1, auth: 0 });
    host.replies.push(...Array.from({ length: 3 }, () => () => {
      host.instanceId = 'host-b';
      return { status: 409, body: { error: 'host_instance_changed' } };
    }));
    await expect(Promise.all([1, 2, 3].map(() => client.invoke(ENTRY, ['parent'])))).resolves.toHaveLength(3);
    expect(host.counts).toEqual({ attachment: 2, manifest: 2, auth: 1 });
    expect(host.ipc).toHaveLength(7);

    // A dropped connection (fetch throws) re-attaches to the same instance and retries once.
    fetch.mockImplementationOnce(async () => { throw new TypeError('fetch failed'); });
    await expect(client.invoke(ENTRY, ['parent'])).resolves.toEqual([{ id: 'child' }]);
    expect(host.counts.attachment).toBe(3);
  });

  it('aborts a call after the entry timeout (embedded IPC has none)', async () => {
    const { host, proxy } = fakeHost();
    let signal: AbortSignal | undefined;
    host.replies.push((call) => new Promise<Reply>((_resolve, reject) => {
      signal = call.signal;
      call.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }));
    const quick: HostIpcEntry = { ...ENTRY, timeoutMs: 20 };
    await expect(proxy().invoke(quick, ['parent'])).rejects.toMatchObject({ code: 'CONNECTION_TIMEOUT' });
    expect(signal?.aborted).toBe(true);
    expect(host.ipc).toHaveLength(1);
  });
});

describe('client-mode registration', () => {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const ipcMain = {
    removeHandler: (channel: string) => handlers.delete(channel),
    handle: (channel: string, listener: (event: never, ...args: unknown[]) => unknown) => { handlers.set(channel, listener as never); },
  };
  function event(kind: 'trusted' | 'external' | 'child') {
    const frame = { url: kind === 'external' ? 'https://untrusted.example/' : 'http://localhost:5173/', parent: null };
    const win = { isDestroyed: () => false };
    markAppContentWindow(win as never);
    mocks.fromWebContents.mockReturnValue(win);
    return { sender: Object.assign(new EventEmitter(), { mainFrame: frame }), senderFrame: kind === 'child' ? { ...frame, parent: frame } : frame };
  }
  beforeEach(() => {
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://localhost:5173/');
    vi.stubGlobal('MAIN_WINDOW_VITE_NAME', 'main_window');
    handlers.clear();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('admits the sender with the embedded check before any Host request', async () => {
    const { host, proxy } = fakeHost();
    expect(registerHostIpcProxies({ ipcMain, proxy: proxy(), admit: { 'trusted-app-renderer': assertTrustedAppRendererEvent } }))
      .toEqual(HOST_IPC_ENTRIES.map((entry) => entry.channel));
    const handler = handlers.get(ENTRY.channel)!;
    for (const kind of ['external', 'child'] as const) {
      await expect(Promise.resolve().then(() => handler(event(kind), 'parent'))).rejects.toThrow('[PERMISSION_DENIED]');
    }
    expect(host.ipc).toHaveLength(0);
    await expect(handler(event('trusted'), 'parent')).resolves.toEqual([{ id: 'child' }]);
    expect(host.ipc[0]!.body.args).toEqual(['parent']);
  });

  it('isolates window documents and aborts their requests on navigation or destruction', async () => {
    const { host, proxy } = fakeHost();
    registerHostIpcProxies({ ipcMain, proxy: proxy(), admit: { 'trusted-app-renderer': assertTrustedAppRendererEvent } });
    const handler = handlers.get(ENTRY.channel)!;
    const windowA = event('trusted');
    const windowB = event('trusted');
    const document = (call: Call) => call.headers[HOST_IPC_CALLER_DOCUMENT_HEADER];
    await handler(windowB, 'parent');
    for (const lifecycle of ['navigation', 'destroyed']) {
      let started!: (call: Call) => void;
      const entered = new Promise<Call>(resolve => { started = resolve; });
      host.replies.push(call => new Promise((_resolve, reject) => {
        call.signal.addEventListener('abort', () => reject(call.signal.reason), { once: true });
        started(call);
      }));
      const pending = handler(windowA, 'parent');
      const rejected = expect(pending).rejects.toMatchObject({ code: 'CONNECTION_CANCELLED' });
      const call = await entered;
      expect(document(call)).toMatch(/^[0-9a-f-]{36}$/);
      expect(document(call)).not.toBe(document(host.ipc[0]!));
      windowA.sender.emit('did-start-navigation', {}, '#same', true, true);
      windowA.sender.emit('did-start-navigation', {}, '/child', false, false);
      expect(call.signal.aborted).toBe(false);
      if (lifecycle === 'navigation') windowA.sender.emit('did-start-navigation', {}, '/next', false, true);
      else windowA.sender.emit('destroyed');
      expect(call.signal.aborted).toBe(true);
      await rejected;
      if (lifecycle === 'navigation') {
        await expect(handler(windowA, 'parent')).rejects.toMatchObject({ code: 'CONNECTION_CANCELLED' });
        windowA.sender.emit('did-navigate');
        await handler(windowA, 'parent');
        expect(document(host.ipc.at(-1)!)).not.toBe(document(call));
      }
    }
    await handler(windowB, 'parent');
    expect(document(host.ipc.at(-1)!)).toBe(document(host.ipc[0]!));
  });

  it.each([true, false])('isolates a first invocation during navigation (tracked early: %s)', async early => {
    const { host, proxy } = fakeHost();
    const window = event('trusted');
    const oldDocumentIds = new Set<string>();
    registerHostIpcProxies({ ipcMain, proxy: proxy(), admit: { 'trusted-app-renderer': assertTrustedAppRendererEvent },
      trackWebContents: track => { if (early) track(window.sender as never); } });
    const handler = handlers.get(ENTRY.channel)!;
    window.sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    if (early) {
      await expect(handler(window, 'parent')).rejects.toMatchObject({ code: 'CONNECTION_CANCELLED' });
      expect(host.ipc).toHaveLength(0);
      window.sender.emit('did-navigate');
      await expect(handler(window, 'parent')).resolves.toEqual([{ id: 'child' }]);
      return;
    }
    // Startup attached after navigation began. The commit itself must revoke this in-flight call.
    const entered = Promise.withResolvers<Call>();
    const resume = Promise.withResolvers<void>();
    host.replies.push(async call => {
      oldDocumentIds.add(call.headers[HOST_IPC_CALLER_DOCUMENT_HEADER]!);
      entered.resolve(call);
      await resume.promise;
      return { status: 200, body: { ok: true, result: [{ id: 'old' }] } };
    });
    const pending = Promise.resolve(handler(window, 'parent')).catch(error => error);
    const oldCall = await entered.promise;
    window.sender.emit('did-navigate');
    resume.resolve();
    expect(oldCall.signal.aborted).toBe(true);
    expect(await pending).toMatchObject({ code: 'CONNECTION_CANCELLED' });
    host.replies.push(call => oldDocumentIds.has(call.headers[HOST_IPC_CALLER_DOCUMENT_HEADER]!)
      ? { status: 200, body: { ok: true, result: [{ id: 'old grant' }] } }
      : rejection('PERMISSION_DENIED'));
    await expect(handler(window, 'parent')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });

  it('refuses to register an entry whose sender check is not provided', () => {
    const { proxy } = fakeHost();
    expect(() => registerHostIpcProxies({ ipcMain, proxy: proxy(), admit: {} as never })).toThrow(/No sender admission/);
    expect(handlers.size).toBe(0);
  });
});

// 并存方案 A（审核方 2026-11-17 定）：Host 因单独运行的桌面版占用数据而启动被拒时，409 带原因码和一句话；
// 代理只在看到这个原因码时改抛带标记的 PRECONDITION_FAILED，旧 Host（只有 error）照旧是笼统的那句。
describe('host IPC proxy · a Host refused because a desktop app uses its data', () => {
  it('turns the reason into a marked refusal, and leaves an older Host bare', async () => {
    const { host, proxy } = fakeHost();
    const client = proxy();
    host.replies.push(() => ({ status: 409, body: { error: 'owner_runtime_unavailable', reason: 'HOST_PROFILE_IN_USE_BY_DESKTOP',
      message: 'Quit that app, then restart the Host.' } }));
    const refused = await client.invoke(ENTRY, ['parent']).catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: 'PRECONDITION_FAILED',
      message: '[PRECONDITION_FAILED] HOST_PROFILE_IN_USE_BY_DESKTOP_AT_START: Quit that app, then restart the Host.' });
    expect(mapIpcErrorToI18nKey(refused)).toBe('logic.errors.hostProfileInUseByDesktopAtStart');

    for (const body of [{ error: 'owner_runtime_unavailable' }, { error: 'owner_runtime_unavailable', reason: 'SOMETHING_ELSE', message: 'x' }]) {
      host.replies.push(() => ({ status: 409, body }));
      const bare = await client.invoke(ENTRY, ['parent']).catch((error: unknown) => error);
      expect(bare).toMatchObject({ code: 'PRECONDITION_FAILED', message: '[PRECONDITION_FAILED] The Host account is not ready' });
      expect(mapIpcErrorToI18nKey(bare)).toBe('ipcError.PRECONDITION_FAILED');
    }
  });

  it('keeps the running refusal typed, and it maps to its own key', async () => {
    const { host, proxy } = fakeHost();
    host.replies.push(() => ({ status: 409, body: { ok: false, error: { code: 'PRECONDITION_FAILED',
      message: 'HOST_PROFILE_IN_USE_BY_DESKTOP: In use by the desktop app.' } } }));
    const refused = await proxy().invoke(ENTRY, ['parent']).catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(mapIpcErrorToI18nKey(refused)).toBe('logic.errors.hostProfileInUseByDesktopRetry');
  });
});

it('old window projects an optional release reason onto the generic precondition', async () => {
  for (const reason of [undefined, 'HOST_PROFILE_RELEASE_FAILED', 'FUTURE_REASON']) {
    const { host, proxy } = fakeHost();
    host.replies.push(() => ({ status: 409, body: { ok: false, error: { code: 'PRECONDITION_FAILED',
      message: reason === 'HOST_PROFILE_RELEASE_FAILED' ? '/private/fixture.db' : '当前状态下无法执行此操作，请稍后重试。', reason } } }));
    const refused = await proxy().invoke(ENTRY, ['parent']).catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: 'PRECONDITION_FAILED' });
    if (!(refused instanceof Error)) throw new Error('Host invocation must reject with an Error');
    expect(refused.message).not.toContain('/private/');
    expect(refused).not.toHaveProperty('reason');
    expect(mapIpcErrorToI18nKey(new Error(refused.message))).toBe('ipcError.PRECONDITION_FAILED');
  }
});

describe('host IPC proxy · write entries never replay', () => {
  const WRITE_ENTRY: HostIpcEntry = {
    channel: 'test:setting:write:v1',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string', nonBlank: true }],
    result: { type: 'void' },
  };
  const WRITE_FP = hostIpcFingerprint(WRITE_ENTRY);

  it.each<[string, 'pinned' | 'unpinned', 'connection' | 'instance' | 'stopping']>([
    ['dropped connection (pinned)', 'pinned', 'connection'],
    ['dropped connection (unpinned)', 'unpinned', 'connection'],
    ['host_instance_changed (pinned)', 'pinned', 'instance'],
    ['host_instance_changed (unpinned)', 'unpinned', 'instance'],
    ['host_stopping (unpinned)', 'unpinned', 'stopping'],
  ])('never retries a write on %s', async (_label, pin, failure) => {
    const { host, proxy } = fakeHost();
    host.offered.set(WRITE_ENTRY.channel, WRITE_FP);
    const client = proxy(pin === 'pinned' ? 'host-a' : null);
    host.replies.push(() => {
      if (failure === 'connection') throw new TypeError('fetch failed');
      if (failure === 'instance') { host.instanceId = 'host-b'; return { status: 409, body: { error: 'host_instance_changed' } }; }
      return { status: 503, body: { error: 'host_stopping' } };
    });
    await expect(client.invoke(WRITE_ENTRY, ['value'])).rejects.toMatchObject({ code: 'CONNECTION_FAILED' });
    expect(host.ipc).toHaveLength(1);
    // An unpinned proxy clears its stale instance on failure so a subsequent explicit caller retry succeeds.
    if (pin === 'unpinned' && failure === 'instance') {
      host.replies.push(() => ({ status: 200, body: { ok: true } }));
      await expect(client.invoke(WRITE_ENTRY, ['retry-after-restart'])).resolves.toBeUndefined();
      expect(host.ipc).toHaveLength(2);
      expect(host.ipc[1]!.headers['x-cindy-host-instance']).toBe('host-b');
    }
  });

  it('refreshes auth once and does not retry a write on owner_scope_changed', async () => {
    const { host, proxy, applied } = fakeHost();
    host.offered.set(WRITE_ENTRY.channel, WRITE_FP);
    const client = proxy();
    host.auth = { dataOwnerId: 'owner-2', ownerGeneration: 2, canEnterApp: true };
    host.replies.push(() => ({ status: 409, body: { ok: false, error: { code: 'owner_scope_changed', message: 'Active account changed' } } }));
    await expect(client.invoke(WRITE_ENTRY, ['value'])).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
    await vi.waitFor(() => expect(applied).toHaveLength(1));
    expect(host.ipc).toHaveLength(1);
  });

  it('refreshes auth once and drops a read answer on owner_scope_changed', async () => {
    const { host, proxy, applied } = fakeHost();
    const client = proxy();
    host.replies.push(() => ({ status: 409, body: { ok: false, error: { code: 'owner_scope_changed', message: 'Active account changed' } } }));
    await expect(client.invoke(ENTRY, ['parent'])).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
    await vi.waitFor(() => expect(applied).toHaveLength(1));
    expect(host.ipc).toHaveLength(1);
  });

  it('does not let a concurrent write failure mask a same-Host ownerGeneration bump during read reattach', async () => {
    const { host, proxy } = fakeHost();
    host.offered.set(WRITE_ENTRY.channel, WRITE_FP);
    const client = proxy(null);
    await expect(client.invoke(ENTRY, ['warm'])).resolves.toEqual([{ id: 'child' }]);

    // Same Host instance, bumped ownerGeneration.
    host.auth = { dataOwnerId: 'owner-1', ownerGeneration: 2, canEnterApp: true };
    let releaseAuth!: () => void;
    let authStarted!: () => void;
    const authStartedP = new Promise<void>((resolve) => { authStarted = resolve; });
    const authGate = new Promise<void>((resolve) => { releaseAuth = resolve; });
    host.authOnce.push(async () => {
      authStarted();
      await authGate;
      return { status: 200, body: host.auth };
    });

    let failWrite!: () => void;
    const writeGate = new Promise<void>((resolve) => { failWrite = resolve; });
    host.replies.push(
      () => ({ status: 503, body: { error: 'host_stopping' } }),
      async () => {
        await writeGate;
        return { status: 503, body: { error: 'host_stopping' } };
      },
    );

    const readP = client.invoke(ENTRY, ['read']);
    const writeP = client.invoke(WRITE_ENTRY, ['write']);

    // Wait until read has entered reattach() -> refreshOwner('host-a'), then fail the write
    // so it clears cached instanceId/manifest for 'host-a' before read finishes reattaching.
    await authStartedP;
    failWrite();
    await expect(writeP).rejects.toMatchObject({ code: 'CONNECTION_FAILED' });

    releaseAuth();
    // Same instance 'host-a' + bumped ownerGeneration must reject as OWNER_CHANGED (never replay).
    await expect(readP).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
    expect(host.ipc).toHaveLength(3);
  });

  it('does not let a stale write failure clobber a newer Host instance already attached by a concurrent read', async () => {
    const { host, proxy } = fakeHost();
    host.offered.set(WRITE_ENTRY.channel, WRITE_FP);
    const client = proxy(null);
    await expect(client.invoke(ENTRY, ['warm'])).resolves.toEqual([{ id: 'child' }]);

    let failStaleWrite!: () => void;
    const staleWriteGate = new Promise<void>((resolve) => { failStaleWrite = resolve; });
    host.replies.push(
      async () => {
        await staleWriteGate;
        return { status: 409, body: { error: 'host_instance_changed' } };
      },
      () => {
        host.instanceId = 'host-b';
        return { status: 409, body: { error: 'host_instance_changed' } };
      },
      () => ({ status: 200, body: { ok: true, result: [{ id: 'on-b' }] } }),
      () => ({ status: 200, body: { ok: true, result: [{ id: 'still-on-b' }] } }),
    );

    const writeP = client.invoke(WRITE_ENTRY, ['stale-on-a']);
    const readP = client.invoke(ENTRY, ['moves-to-b']);

    // Read fails on host-a, reattaches to host-b, negotiates manifest for host-b, and succeeds.
    await expect(readP).resolves.toEqual([{ id: 'on-b' }]);
    const attachmentsAfterMove = host.counts.attachment;
    const manifestsAfterMove = host.counts.manifest;

    // Stale write from host-a now finishes with host_instance_changed; it must NOT clear host-b's state.
    failStaleWrite();
    await expect(writeP).rejects.toMatchObject({ code: 'CONNECTION_FAILED' });

    await expect(client.invoke(ENTRY, ['after-stale-write'])).resolves.toEqual([{ id: 'still-on-b' }]);
    expect(host.counts.attachment).toBe(attachmentsAfterMove);
    expect(host.counts.manifest).toBe(manifestsAfterMove);
    expect(host.ipc.at(-1)!.headers['x-cindy-host-instance']).toBe('host-b');
  });
});

// The desktop proxy uses the application's selected locale even when Host and OS differ.
it('formats a structured release refusal using the supplied application language', async () => {
  const { host, proxy } = fakeHost(() => 'App locale precondition');
  host.replies.push(() => ({ status: 409, body: { ok: false, error: {
    code: 'PRECONDITION_FAILED', reason: 'HOST_PROFILE_RELEASE_FAILED', message: '/private/example',
  } } }));
  await expect(proxy().invoke(ENTRY, ['parent'])).rejects.toThrow('[PRECONDITION_FAILED] App locale precondition');
});

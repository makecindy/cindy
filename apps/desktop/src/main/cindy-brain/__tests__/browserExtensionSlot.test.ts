/**
 * browserExtensionSlot.test — 浏览器扩展槽(browserExtension)的假 deps 单测。
 *
 * 测试价值
 * - 生产入口与可观察结果:GhostBrowserExtensionSlot.reconcile / handleRequest / getPageControl;
 *   桥接按插件启停、native host 注册、策略持久化与恢复、转交事件投递与离线回退。
 * - 规则依据:docs/dev-rules/plugin-security-and-authoring.md(能力声明即授权边界;
 *   停用/卸载即休眠)与 2026-10-27 桥接迁入宿主的决定(翻译等转交必须到达插件)。
 * - 现有覆盖缺口:新槽。
 * - 最小失败输入:未声明能力的插件发请求;策略文件存在但桥接未恢复;逻辑页离线且拉起失败。
 * - tier:unit(假桥接、临时目录);Windows 单文件 2.14 秒、用例执行 1.20 秒(2026-10-30)。
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type {
  BrowserExtensionBridgeOptions,
  BrowserExtensionRelayNotice,
} from '../../browser-extension/bridge';
import { defaultBrowserExtensionPolicy } from '../../browser-extension/policy';
import type { InstalledGhost } from '../../../shared/ghost';
import { GhostBrowserExtensionSlot, type BrowserExtensionSlotDeps } from '../browserExtensionSlot';

const CHROME_ID = 'a'.repeat(32);

function extGhost(
  options: {
    id?: string;
    enabled?: boolean;
    declare?: boolean;
    pageControl?: boolean;
    nativeHost?: boolean;
    version?: string;
  } = {},
): InstalledGhost {
  const id = options.id ?? 'my-browser';
  return {
    manifest: {
      schemaVersion: 3,
      id,
      name: 'Ext Ghost',
      version: options.version ?? '1.0.0',
      entry: 'main.js',
      node: { entry: 'node/worker.cjs' },
      ...(options.declare !== false
        ? {
            browserExtension: {
              protocol: 'cindy-browser-extension/3',
              extensionIds: [CHROME_ID],
              ...(options.nativeHost !== false
                ? { nativeHost: { name: 'com.makecindy.browser', binary: 'native-host/bin' } }
                : {}),
              ...(options.pageControl !== false ? { pageControl: true as const } : {}),
            },
          }
        : {}),
    },
    dir: `/fake/${id}`,
    instanceKey: `_root__${id}`,
    enabled: options.enabled ?? true,
    approval: { state: 'approved', revision: 1 },
  } as unknown as InstalledGhost;
}

class FakeBridge {
  started = false;
  closed = false;
  listeningPort = 0;
  policy = defaultBrowserExtensionPolicy();
  calls: Array<[string, unknown[]]> = [];
  constructor(readonly options: BrowserExtensionBridgeOptions) {}
  async start() {
    this.started = true;
    this.listeningPort = 18810;
  }
  pauseForUpdate() {
    return { settled: Promise.resolve(), release: () => undefined };
  }
  async close() {
    this.closed = true;
  }
  async status() {
    return {
      ok: true as const,
      version: '0',
      protocol: 3,
      port: this.listeningPort,
      extension_connected: true,
      extension_ids: [CHROME_ID],
      policy: this.policy,
      pending: 0,
      clients: [],
    };
  }
  connectedClients() {
    return [];
  }
  async act(action: unknown, payload: unknown, ...rest: unknown[]) {
    this.calls.push(['act', [action, payload, ...rest]]);
    return { ok: true, text: 'hello' };
  }
  setPolicy() {
    this.calls.push(['setPolicy', []]);
    return { ok: true as const, policy: this.policy };
  }
  setTrustedClients(clients: unknown) {
    this.calls.push(['setTrustedClients', [clients]]);
    return { ok: true as const };
  }
  relayActive(id: string) {
    this.calls.push(['relayActive', [id]]);
    return { ok: true as const, active: true };
  }
  relayProgress(id: string, progress: unknown) {
    this.calls.push(['relayProgress', [id, progress]]);
    return { ok: true as const };
  }
  relayResult(id: string, result: unknown) {
    this.calls.push(['relayResult', [id, result]]);
    return { ok: true as const };
  }
  emitRelay(notice: BrowserExtensionRelayNotice) {
    this.options.onRelay?.(notice);
  }
}

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function makeSlot(
  overrides: Partial<BrowserExtensionSlotDeps> = {},
  ghosts: InstalledGhost[] = [extGhost()],
) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-browser-extension-slot-'));
  dirs.push(dir);
  const bridges: FakeBridge[] = [];
  const natives: Array<{
    token: string;
    install: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
    status: () => 'ready';
  }> = [];
  const sent: Array<[string, unknown]> = [];
  const deps: BrowserExtensionSlotDeps = {
    assertAdmission: () => undefined,
    getGhost: (id) => ghosts.find((g) => g.instanceKey === id || g.manifest.id === id) ?? null,
    sendToGhost: vi.fn((ghostId, payload) => {
      sent.push([ghostId, payload]);
      return true;
    }),
    policyDir: () => dir,
    isVerifiedOfficial: () => true,
    ownerScopeKey: () => 'owner-a',
    createBridge: (options) => {
      const bridge = new FakeBridge(options);
      bridges.push(bridge);
      return bridge as unknown as ReturnType<NonNullable<BrowserExtensionSlotDeps['createBridge']>>;
    },
    createNativeBinding: () => {
      const native = {
        token: 'f'.repeat(64),
        install: vi.fn(async () => ({ ok: true as const })),
        close: vi.fn(async () => undefined),
        status: () => 'ready' as const,
      };
      natives.push(native);
      return native;
    },
    ...overrides,
  };
  const slot = new GhostBrowserExtensionSlot(deps);
  // 桥接就绪链里有真实文件读取(恢复策略),给几个事件循环周期让它落定。
  const settle = () => new Promise((r) => setTimeout(r, 25));
  return { slot, deps, bridges, natives, sent, dir, ghosts, settle };
}

describe('browserExtensionSlot · 桥接随花名册启停', () => {
  it('已启用且声明能力的插件各开一份桥接并注册 native host;停用即关;换版即重建', async () => {
    const ghosts = [
      extGhost(),
      extGhost({ id: 'plain', declare: false }),
      extGhost({ id: 'off', enabled: false }),
    ];
    const { slot, bridges, natives } = await makeSlot({}, ghosts);
    slot.reconcile(ghosts);
    expect(await slot.handleRequest('_root__my-browser', { kind: 'status' })).toMatchObject({ ok: true });
    expect(bridges).toHaveLength(1);
    expect(bridges[0].options).toMatchObject({
      ghostId: 'my-browser',
      installedVersion: '1.0.0',
      extensionIds: [CHROME_ID],
      nativeToken: 'f'.repeat(64),
    });
    expect(bridges[0].started).toBe(true);
    expect(natives[0].install).toHaveBeenCalledWith(18810, [CHROME_ID]);
    expect(slot.getPageControl()).toMatchObject({
      ghostId: 'my-browser',
      instanceId: '_root__my-browser',
      pluginName: 'Ext Ghost',
    });
    // 幂等:同一份花名册不重建。
    slot.reconcile(ghosts);
    expect(bridges).toHaveLength(1);
    // 换版:关旧开新。
    ghosts[0] = extGhost({ version: '1.1.0' });
    slot.reconcile(ghosts);
    expect(await slot.handleRequest('_root__my-browser', { kind: 'status' })).toMatchObject({ ok: true });
    expect(bridges[0].closed).toBe(true);
    expect(natives[0].close).toHaveBeenCalledOnce();
    expect(bridges).toHaveLength(2);
    expect(bridges[1].options.installedVersion).toBe('1.1.0');
    // 停用:关掉,不再提供页面控制。
    ghosts[0] = extGhost({ version: '1.1.0', enabled: false });
    slot.reconcile(ghosts);
    await vi.waitFor(() => expect(natives[1].close).toHaveBeenCalledOnce());
    expect(bridges[1].closed).toBe(true);
    expect(slot.getPageControl()).toBeNull();
  });

  // Review 2026-10-29 (re-review): on an update the old bridge's stop and the new one's start ran
  // concurrently, so the old binding saw no live connection and withdrew the new registration.
  it('换版时新桥接等旧桥接与 native 注册关完后才安装', async () => {
    const order: string[] = [];
    const { slot, natives } = await makeSlot();
    const wrapNative = (n: (typeof natives)[number], i: number) => {
      n.install.mockImplementation(async () => {
        order.push(`install${i}`);
        return { ok: true as const };
      });
      n.close.mockImplementation(async () => {
        await new Promise((r) => setTimeout(r, 30));
        order.push(`close${i}`);
      });
    };
    slot.reconcile([extGhost()]);
    await vi.waitFor(() => expect(natives[0]).toBeDefined());
    wrapNative(natives[0], 0);
    await vi
      .waitFor(() => expect(order).toContain('install0'), { timeout: 2000 })
      .catch(() => undefined);
    order.length = 0;
    slot.reconcile([extGhost({ version: '1.1.0' })]);
    await vi.waitFor(() => expect(natives[1]).toBeDefined());
    wrapNative(natives[1], 1);
    await vi.waitFor(() => expect(order).toContain('install1'));
    expect(order.indexOf('close0')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('close0')).toBeLessThan(order.indexOf('install1'));
  });

  // Native hosts require the declared Node capability, not an official plugin identity.
  it('声明 node 的普通插件也可安装自己的 native host', async () => {
    const ghosts = [extGhost({ id: 'impostor' })];
    const { slot, bridges, natives } = await makeSlot({}, ghosts);
    slot.reconcile(ghosts);
    // PR #11114 Linux CI: restoring pairings from disk can outlast a fixed 25 ms wait.
    // The public status request awaits startup, including native host registration.
    expect(await slot.handleRequest('_root__impostor', { kind: 'status' })).toMatchObject({ ok: true });
    expect(bridges).toHaveLength(1);
    expect(bridges[0].started).toBe(true);
    expect(bridges[0].options.nativeToken).toBe('f'.repeat(64));
    expect(natives).toHaveLength(1);
    expect(natives[0].install).toHaveBeenCalledExactlyOnceWith(18810, [CHROME_ID]);
  });

  it('没有 pageControl 的声明只做通道,不成为 Browser Use 执行端', async () => {
    const ghosts = [extGhost({ pageControl: false, nativeHost: false })];
    const { slot, bridges, natives, settle } = await makeSlot({}, ghosts);
    slot.reconcile(ghosts);
    await settle();
    expect(bridges).toHaveLength(1);
    expect(bridges[0].options.nativeToken).toBeUndefined();
    expect(natives).toHaveLength(0);
    expect(slot.getPageControl()).toBeNull();
  });

  // The shared provider seam accepts any approved pageControl implementation.
  it('普通插件声明 pageControl 后可成为「我的浏览器」', async () => {
    const ghosts = [extGhost({ id: 'other-browser', nativeHost: false })];
    const { slot, bridges, settle } = await makeSlot({}, ghosts);
    slot.reconcile(ghosts);
    await settle();
    expect(bridges).toHaveLength(1);
    expect(slot.getPageControl()?.ghostId).toBe('other-browser');
  });
});

// Regression 2026-11-07: receipt commits before market provenance. The transient source
// must not overwrite pairings; completion must restore the selected provider (unit).
describe('browserExtensionSlot · 更新来源收敛', () => {
  it('preserves pairings across unavailable provenance and restores control on completion', async () => {
    const ghosts = [extGhost({ nativeHost: false })];
    ghosts[0].publishingSource = { kind: 'public-market', pluginId: 'market-browser' };
    const h = await makeSlot({}, ghosts);
    h.slot.reconcile(ghosts);
    await h.settle();
    await h.slot.activate('_root__my-browser');
    const clients = [{ id: 'paired-browser', origin: 'chrome-extension://' + CHROME_ID, extensionId: CHROME_ID, publicKey: 'saved-key' }];
    await h.slot.handleRequest('_root__my-browser', { kind: 'setTrustedClients', clients });
    const cache = path.join(h.dir, '_root__my-browser.json');
    const before = await fs.readFile(cache, 'utf8');
    const complete = await h.slot.prepareUpdate('_root__my-browser');
    ghosts[0] = { ...ghosts[0], manifest: { ...ghosts[0].manifest, version: '2.0.0' },
      publishingSource: { kind: 'unavailable' } };
    h.slot.reconcile(ghosts);
    await h.settle();
    expect(h.bridges).toHaveLength(1);
    expect(h.slot.getPageControlUnavailableReason()).toBe('plugin-updating');
    expect(h.slot.getPageControl()).toBeNull();
    expect(await h.slot.activate('_root__my-browser')).toBe(false);
    expect(await fs.readFile(cache, 'utf8')).toBe(before);
    ghosts[0] = { ...ghosts[0], publishingSource: { kind: 'public-market', pluginId: 'market-browser' } };
    complete();
    h.slot.reconcile(ghosts);
    // PR #10357 Windows CI: restoring the saved pairings can outlast a 25 ms sleep.
    // The public status request waits for startup, including the real cache read.
    expect(await h.slot.handleRequest('_root__my-browser', { kind: 'status' })).toMatchObject({ ok: true });
    expect(h.slot.getPageControl()?.instanceId).toBe('_root__my-browser');
    expect(h.bridges.at(-1)?.calls).toContainEqual(['setTrustedClients', [clients]]);
    await h.slot.dispose();
  });

  it('keeps the legacy official control end paused during its update instead of falling back to another plugin', async () => {
    const ghosts = [extGhost({ nativeHost: false }), extGhost({ id: 'other-browser', nativeHost: false })];
    const h = await makeSlot({}, ghosts);
    h.slot.reconcile(ghosts);
    await h.settle();
    expect(h.slot.getPageControl()?.ghostId).toBe('my-browser');
    const complete = await h.slot.prepareUpdate('_root__my-browser');
    expect(h.slot.getPageControl()).toBeNull();
    complete();
    h.slot.reconcile(ghosts);
    await h.settle();
    expect(h.slot.getPageControl()?.ghostId).toBe('my-browser');
    await h.slot.dispose();
  });

  it('does not reuse control or pairings when only the source changes', async () => {
    const ghosts = [extGhost({ nativeHost: false })];
    ghosts[0].publishingSource = { kind: 'public-market', pluginId: 'market-browser' };
    const h = await makeSlot({}, ghosts);
    h.slot.reconcile(ghosts);
    await h.settle();
    await h.slot.activate('_root__my-browser');
    ghosts[0] = { ...ghosts[0], publishingSource: { kind: 'local', source: 'manual' } };
    h.slot.reconcile(ghosts);
    await h.settle();
    expect(h.slot.getPageControl()).toBeNull();
    expect(h.bridges[0].closed).toBe(true);
    expect(await h.slot.activate('_root__my-browser')).toBe(true);
    expect(h.slot.getPageControl()?.instanceId).toBe('_root__my-browser');
    await h.slot.dispose();
  });
});

describe('browserExtensionSlot · 管子上行', () => {
  it('selects a page-control instance explicitly without borrowing another instance pairing', async () => {
    const ghosts = [extGhost({ id: 'first', nativeHost: false }), extGhost({ id: 'second', nativeHost: false })];
    const h = await makeSlot({}, ghosts);
    h.slot.reconcile(ghosts);
    await h.settle();
    expect(h.slot.getPageControl()).toBeNull();
    expect(await h.slot.activate('_root__second')).toBe(true);
    expect(h.slot.getPageControl()?.instanceId).toBe('_root__second');
    ghosts[1].enabled = false;
    h.slot.reconcile(ghosts);
    expect(h.slot.getPageControl()).toBeNull();
  });
  it('未声明能力 / 未启用的插件一律 PERMISSION_DENIED;桥接未就绪 HOST_NOT_READY', async () => {
    const ghosts = [
      extGhost(),
      extGhost({ id: 'plain', declare: false }),
      extGhost({ id: 'off', enabled: false }),
    ];
    const { slot } = await makeSlot({}, ghosts);
    expect(await slot.handleRequest('_root__plain', { kind: 'status' })).toMatchObject({
      ok: false,
      errorCode: 'PERMISSION_DENIED',
    });
    expect(await slot.handleRequest('_root__off', { kind: 'status' })).toMatchObject({
      ok: false,
      errorCode: 'PERMISSION_DENIED',
    });
    expect(await slot.handleRequest('_root__my-browser', { kind: 'status' })).toMatchObject({
      ok: false,
      errorCode: 'HOST_NOT_READY',
    });
  });

  it('status / act / setTrustedClients / relay* 原样转给桥接;旧插件的 setPolicy 应答不落盘;配对重启后恢复', async () => {
    const { slot, bridges, dir, ghosts, settle } = await makeSlot();
    slot.reconcile(ghosts);
    await settle();
    const id = '_root__my-browser';
    expect(await slot.handleRequest(id, 'nope')).toMatchObject({
      ok: false,
      errorCode: 'INVALID_REQUEST',
    });
    expect(await slot.handleRequest(id, { kind: 'status' })).toMatchObject({
      ok: true,
      port: 18810,
      host: true,
      nativeBinding: 'ready',
    });
    expect(
      await slot.handleRequest(id, {
        kind: 'act',
        action: 'text',
        payload: { url: 'https://example.test' },
      }),
    ).toMatchObject({ ok: true, text: 'hello' });
    expect(bridges[0].calls.at(-1)).toEqual(['act', ['text', { url: 'https://example.test' }]]);
    // Site lists were removed (2026-10-30): a plugin that still pushes one gets an acknowledgement.
    const policy = {
      read: { block: ['blocked.test'] },
      interact: { allow: ['example.test'], block: [] },
    };
    expect(await slot.handleRequest(id, { kind: 'setPolicy', policy })).toMatchObject({
      ok: true,
      policy: { read: { block: [] } },
    });
    expect(await slot.handleRequest(id, { kind: 'setTrustedClients', clients: [] })).toEqual({
      ok: true,
    });
    expect(
      JSON.parse(await fs.readFile(path.join(dir, encodeURIComponent(id) + '.json'), 'utf8')),
    ).toEqual({ version: 1, source: '[null,null]', trustedClients: [] });
    expect(await slot.handleRequest(id, { kind: 'relayActive', id: 'r1' })).toEqual({
      ok: true,
      active: true,
    });
    expect(
      await slot.handleRequest(id, {
        kind: 'relayProgress',
        id: 'r1',
        progress: { stage: 'model' },
      }),
    ).toEqual({ ok: true });
    expect(
      await slot.handleRequest(id, { kind: 'relayResult', id: 'r1', result: { ok: true } }),
    ).toEqual({ ok: true });
    expect(await slot.handleRequest(id, { kind: 'relayResult' })).toMatchObject({
      ok: false,
      errorCode: 'INVALID_REQUEST',
    });
    expect(await slot.handleRequest(id, { kind: 'mystery' })).toMatchObject({
      ok: false,
      errorCode: 'INVALID_REQUEST',
    });
    // 重启(新槽、同目录):先恢复配对再 start,不再向插件索要;旧版本存下的名单被忽略。
    await fs.writeFile(
      path.join(dir, encodeURIComponent(id) + '.json'),
      JSON.stringify({ version: 1, policy, trustedClients: [] }),
    );
    const again = await makeSlot({ policyDir: () => dir });
    again.slot.reconcile(again.ghosts);
    await vi.waitFor(() => expect(again.bridges[0]?.started).toBe(true));
    expect(again.bridges[0].calls).toEqual([['setTrustedClients', [[]]]]);
    expect(
      again.sent.some(
        ([, payload]) => (payload as { name?: string }).name === 'browser-extension-policy-request',
      ),
    ).toBe(false);
  });

  // Regression 2026-11-16: EPERM during initial registration left Chrome disconnected until
  // the user refreshed plugin settings. Existing tests only exercise status-triggered recovery.
  // Unit: reconcile + failed native install, then time alone must restore registration;
  // revocation before the retry must leave the registration untouched.
  // Standalone file: 2.40 s on macOS (2026-11-16).
  it.each(['recover', 'disable', 'owner-change', 'update', 'dispose'] as const)(
    'failed native registration recovers without opening settings: %s', async scenario => {
      let owner = 'owner-a';
      let state: 'ready' | 'unavailable' = 'unavailable';
      const install = vi.fn(async () => {
        if (install.mock.calls.length > 1) state = 'ready';
        return state === 'ready' ? { ok: true as const } : {
          ok: false as const, error: 'NATIVE_BINDING_UNAVAILABLE' as const, reason: 'EPERM',
        };
      });
      const { slot, ghosts } = await makeSlot({
        ownerScopeKey: () => owner,
        createNativeBinding: () => ({
          token: 'f'.repeat(64), install, close: vi.fn(async () => undefined), status: () => state,
        }),
      });
      vi.useFakeTimers();
      try {
        slot.reconcile(ghosts);
        await vi.waitFor(() => expect(install).toHaveBeenCalledOnce());
        if (scenario === 'disable') slot.reconcile([]);
        if (scenario === 'owner-change') owner = 'owner-b';
        if (scenario === 'update') await slot.prepareUpdate('_root__my-browser');
        if (scenario === 'dispose') await slot.dispose();
        await vi.advanceTimersByTimeAsync(30_000);
        expect(install).toHaveBeenCalledTimes(scenario === 'recover' ? 2 : 1);
        if (scenario === 'recover') {
          expect(state).toBe('ready');
          await vi.advanceTimersByTimeAsync(120_000);
          expect(install).toHaveBeenCalledTimes(2);
        }
      } finally {
        await slot.dispose();
        vi.useRealTimers();
      }
    },
  );

  it('automatic native retries survive repeated failures and share in-flight work with status', async () => {
    let state: 'ready' | 'unavailable' = 'unavailable';
    let finish = () => undefined as void;
    const install = vi.fn(async () => {
      if (install.mock.calls.length >= 3) {
        await new Promise<void>(resolve => { finish = resolve; });
        state = 'ready';
        return { ok: true as const };
      }
      return { ok: false as const, error: 'NATIVE_BINDING_UNAVAILABLE' as const, reason: 'EPERM' };
    });
    const { slot, ghosts } = await makeSlot({
      createNativeBinding: () => ({
        token: 'f'.repeat(64), install, close: vi.fn(async () => undefined), status: () => state,
      }),
    });
    vi.useFakeTimers();
    try {
      slot.reconcile(ghosts);
      await vi.waitFor(() => expect(install).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(60_000);
      expect(install).toHaveBeenCalledTimes(3);
      const status = slot.handleRequest('_root__my-browser', { kind: 'status' });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(install).toHaveBeenCalledTimes(3);
      finish();
      expect(await status).toMatchObject({ ok: true, nativeBinding: 'ready' });
    } finally {
      finish();
      await slot.dispose();
      vi.useRealTimers();
    }
  });

  // Regression 2026-11-17: fixed retries waste writes for permanent failures; status polling
  // must not bypass backoff. Unit entry: reconcile/handleRequest/activate, injected native install.
  it.each([
    { reason: 'NATIVE_HOST_IN_USE', recovery: 'activation' },
    { reason: 'NATIVE_PATH_UNSAFE', recovery: 're-enable' },
    { reason: 'NATIVE_BINARY_MISSING', recovery: 'update' },
  ])(
    'stops automatic/status retries for $reason and resumes on $recovery', async ({ reason, recovery }) => {
      let state: 'ready' | 'unavailable' = 'unavailable';
      const install = vi.fn(async () => state === 'ready' ? { ok: true as const } : {
        ok: false as const, error: 'NATIVE_BINDING_UNAVAILABLE' as const, reason,
      });
      const { slot, ghosts } = await makeSlot({ createNativeBinding: () => ({
        token: 'f'.repeat(64), install, close: vi.fn(async () => undefined), status: () => state,
      }) });
      vi.useFakeTimers();
      try {
        slot.reconcile(ghosts);
        await vi.waitFor(() => expect(install).toHaveBeenCalledOnce());
        await vi.advanceTimersByTimeAsync(3_600_000);
        // #12633: plugins need the registration failure code to explain a blocked connection.
        expect(await slot.handleRequest('_root__my-browser', { kind: 'status' }))
          .toMatchObject({ ok: true, nativeBinding: 'unavailable', nativeBindingReason: reason });
        expect(install).toHaveBeenCalledOnce();
        state = 'ready';
        if (recovery === 'activation') {
          expect(await slot.activate('_root__my-browser')).toBe(true);
        } else {
          if (recovery === 're-enable') slot.reconcile([]);
          else ghosts[0] = extGhost({ version: '2.0.0' });
          slot.reconcile(ghosts);
          await vi.waitFor(() => expect(install).toHaveBeenCalledTimes(2));
        }
        const restored = await slot.handleRequest('_root__my-browser', { kind: 'status' });
        expect(restored).toMatchObject({ ok: true, nativeBinding: 'ready' });
        expect(restored).not.toHaveProperty('nativeBindingReason');
        expect(install).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(600_000);
        expect(install).toHaveBeenCalledTimes(2);
      } finally { await slot.dispose(); vi.useRealTimers(); }
    },
  );

  // PR #10929: retry results could stop recovery while logs still showed only the initial error.
  // Unit: reconcile + automatic retries + activate expose current failure reasons via the logger.
  // Existing backoff tests cover scheduling, not diagnostic changes or duplicate log suppression.
  it('logs changed native failure reasons and logs the same reason again after recovery', async () => {
    let reason: string | undefined = 'EPERM';
    const log = { info: vi.fn(), warn: vi.fn() };
    const install = vi.fn(async () => reason ? {
      ok: false as const, error: 'NATIVE_BINDING_UNAVAILABLE' as const, reason,
    } : { ok: true as const });
    const { slot, ghosts } = await makeSlot({ log, createNativeBinding: () => ({
      token: 'f'.repeat(64), install, close: vi.fn(async () => undefined),
      status: () => reason ? 'unavailable' : 'ready',
    }) });
    vi.useFakeTimers();
    try {
      slot.reconcile(ghosts);
      await vi.waitFor(() => expect(log.warn).toHaveBeenCalledOnce());
      await vi.advanceTimersToNextTimerAsync();
      expect(install).toHaveBeenCalledTimes(2);
      expect(log.warn).toHaveBeenCalledOnce();
      reason = 'EBUSY';
      await vi.advanceTimersToNextTimerAsync();
      expect(log.warn).toHaveBeenLastCalledWith('browser extension native binding unavailable', {
        instanceId: '_root__my-browser', reason: 'EBUSY', retryBlocked: false,
      });
      reason = 'NATIVE_BINARY_MISSING';
      await vi.advanceTimersToNextTimerAsync();
      expect(log.warn).toHaveBeenLastCalledWith('browser extension native binding unavailable', {
        instanceId: '_root__my-browser', reason, retryBlocked: true,
      });
      await vi.advanceTimersByTimeAsync(600_000);
      expect(install).toHaveBeenCalledTimes(4);
      expect(log.warn).toHaveBeenCalledTimes(3);
      reason = undefined;
      expect(await slot.activate('_root__my-browser')).toBe(true);
      reason = 'NATIVE_BINARY_MISSING';
      expect(await slot.activate('_root__my-browser')).toBe(false);
      expect(log.warn).toHaveBeenCalledTimes(4);
      expect(log.warn).toHaveBeenLastCalledWith('browser extension native binding unavailable', {
        instanceId: '_root__my-browser', reason, retryBlocked: true,
      });
    } finally { await slot.dispose(); vi.useRealTimers(); }
  });

  it('backs off transient failures up to five minutes without status polling accelerating them', async () => {
    const attempts: number[] = [];
    const install = vi.fn(async () => {
      attempts.push(Date.now());
      return { ok: false as const, error: 'NATIVE_BINDING_UNAVAILABLE' as const, reason: 'EPERM' };
    });
    const { slot, ghosts } = await makeSlot({ createNativeBinding: () => ({
      token: 'f'.repeat(64), install, close: vi.fn(async () => undefined), status: () => 'unavailable',
    }) });
    vi.useFakeTimers();
    try {
      slot.reconcile(ghosts);
      await vi.waitFor(() => expect(install).toHaveBeenCalledOnce());
      for (const delay of [5_000, 15_000, 30_000, 60_000, 120_000, 300_000, 300_000]) {
        const count = install.mock.calls.length;
        await slot.handleRequest('_root__my-browser', { kind: 'status' });
        expect(install).toHaveBeenCalledTimes(count);
        await vi.advanceTimersToNextTimerAsync();
        expect(install).toHaveBeenCalledTimes(count + 1);
        expect(attempts[count] - attempts[count - 1]).toBe(delay);
      }
    } finally { await slot.dispose(); vi.useRealTimers(); }
  });

  it('status 请求遵守注册退避,成功后不再安装', async () => {
    let now = 1_000_000;
    let installs = 0;
    let state: 'ready' | 'unavailable' = 'unavailable';
    const { slot, bridges, ghosts } = await makeSlot({
      now: () => now,
      createNativeBinding: () => ({
        token: 'f'.repeat(64),
        install: vi.fn(async () => {
          installs++;
          if (installs >= 2) state = 'ready';
          return state === 'ready'
            ? { ok: true as const }
            : { ok: false as const, error: 'NATIVE_BINDING_UNAVAILABLE' as const, reason: 'EBUSY' };
        }),
        close: vi.fn(async () => undefined),
        status: () => state,
      }),
    });
    slot.reconcile(ghosts);
    // CI run 41580150352: policy I/O can outlast settle's 25 ms on Windows.
    // Wait for the initial installation before testing status-driven retries.
    await vi.waitFor(() => expect(installs).toBe(1));
    // A manually paired bridge remains usable while optional native registration is unavailable.
    expect(slot.getPageControl()).toMatchObject({ bridge: bridges[0], instanceId: '_root__my-browser' });
    expect(await slot.handleRequest('_root__my-browser', { kind: 'status' }))
      .toMatchObject({ ok: true, nativeBinding: 'unavailable', nativeBindingReason: 'EBUSY' });
    expect(installs).toBe(1);
    now += 5_000;
    await slot.handleRequest('_root__my-browser', { kind: 'status' });
    expect(installs).toBe(2);
    expect(bridges).toHaveLength(1);
    await slot.handleRequest('_root__my-browser', { kind: 'status' });
    expect(installs).toBe(2);
  });

  // Review 2026-10-30 (Codex P1): stopping waits for a native install retry, so it cannot write after the close.
  it('原生安装重试进行中停用插件时,等重试结束后才撤销注册', async () => {
    const order: string[] = [];
    let now = 1_000_000;
    let finishRetry: () => void = () => undefined;
    let installs = 0;
    const { slot, ghosts } = await makeSlot({
      now: () => now,
      createNativeBinding: () => ({
        token: 'f'.repeat(64),
        install: vi.fn(async () => {
          installs++;
          if (installs === 1)
            return {
              ok: false as const,
              error: 'NATIVE_BINDING_UNAVAILABLE' as const,
              reason: 'EBUSY',
            };
          await new Promise<void>((resolve) => (finishRetry = resolve));
          order.push('install-done');
          return { ok: true as const };
        }),
        close: vi.fn(async () => {
          order.push('close');
        }),
        status: () => 'unavailable' as const,
      }),
    });
    slot.reconcile(ghosts);
    // CI run 46753252784: policy I/O or the first install can outlast settle's 25 ms.
    // Status waits for startup and nativeInstallFinished to establish the retry deadline.
    expect(await slot.handleRequest('_root__my-browser', { kind: 'status' }))
      .toMatchObject({ ok: true, nativeBinding: 'unavailable', nativeBindingReason: 'EBUSY' });
    expect(installs).toBe(1);
    now += 5_000;
    const pending = slot.handleRequest('_root__my-browser', { kind: 'status' });
    await vi.waitFor(() => expect(installs).toBe(2));
    slot.reconcile([]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(order).toEqual([]);
    finishRetry();
    await pending.catch(() => undefined);
    await vi.waitFor(() => expect(order).toEqual(['install-done', 'close']));
  });

  // Review 2026-10-30 (Codex P1): a request that waited for startup must not act after the plugin went away.
  it('等待启动期间插件被停用时,旧请求不再执行', async () => {
    let finishStart: () => void = () => undefined;
    const { slot, bridges, settle, ghosts } = await makeSlot();
    slot.reconcile(ghosts);
    await vi.waitFor(() => expect(bridges).toHaveLength(1));
    bridges[0].start = () => new Promise<void>((resolve) => (finishStart = resolve));
    await settle();
    const pending = slot.handleRequest('_root__my-browser', {
      kind: 'setTrustedClients',
      clients: [],
    });
    slot.reconcile([]);
    finishStart();
    expect(await pending).toMatchObject({ ok: false, errorCode: 'HOST_NOT_READY' });
    expect(bridges[0].calls.some(([name]) => name === 'setTrustedClients')).toBe(false);
  });

  // Review 2026-10-30 (Codex P2): a failed startup is rebuilt by the next request instead of staying failed.
  it('启动失败后下一次请求重建整套启动流程', async () => {
    const { slot, bridges, natives, settle, ghosts } = await makeSlot();
    slot.reconcile(ghosts);
    await vi.waitFor(() => expect(bridges).toHaveLength(1));
    // The first start fails (for example every compatible port is busy).
    bridges[0].start = async () => {
      throw new Error('ports busy');
    };
    await settle();
    expect(await slot.handleRequest('_root__my-browser', { kind: 'status' })).toMatchObject({
      ok: false,
      errorCode: 'HOST_NOT_READY',
    });
    // The request rebuilt the whole sequence: a new bridge started and the native binding was installed.
    await vi.waitFor(() => expect(bridges.at(-1)?.started).toBe(true));
    expect(bridges.length).toBeGreaterThan(1);
    expect(natives.length).toBeGreaterThan(0);
    expect(await slot.handleRequest('_root__my-browser', { kind: 'status' })).toMatchObject({
      ok: true,
    });
  });

  // Review 2026-10-30 (Codex P1): a package that only claims the official id cannot pair browsers.
  it('任何批准实例都能保存自己的配对', async () => {
    const clients = [
      {
        id: 'c1',
        origin: 'chrome-extension://' + CHROME_ID,
        extensionId: CHROME_ID,
        publicKey: 'k',
      },
    ];
    const { slot, bridges, settle, ghosts } = await makeSlot({ isVerifiedOfficial: () => false });
    slot.reconcile(ghosts);
    await settle();
    expect(
      await slot.handleRequest('_root__my-browser', { kind: 'setTrustedClients', clients }),
    ).toMatchObject({
      ok: true,
    });
    expect(bridges[0].calls.some(([name]) => name === 'setTrustedClients')).toBe(true);
    // Another plugin id is not an official claimant: its pairings work as before.
    const other = [extGhost({ id: 'other-browser', nativeHost: false })];
    const b = await makeSlot({ isVerifiedOfficial: () => false }, other);
    b.slot.reconcile(other);
    await b.settle();
    expect(
      await b.slot.handleRequest('_root__other-browser', {
        kind: 'setTrustedClients',
        clients: [],
      }),
    ).toEqual({ ok: true });
  });

  // Review 2026-10-30 (Codex P1): raw DevTools commands from a plugin that is not the verified official one.
  it('没有 node 的沙箱插件不能经管子发原始 DevTools 命令', async () => {
    const payload = {
      kind: 'act',
      action: 'cdp',
      payload: {
        url: 'https://example.test',
        tabId: 1,
        op: 'command',
        method: 'DOM.setFileInputFiles',
        params: { files: ['/etc/hosts'] },
      },
    };
    const other = [extGhost({ id: 'other-browser', nativeHost: false })];
    delete other[0].manifest.node;
    const a = await makeSlot({}, other);
    a.slot.reconcile(other);
    await a.settle();
    expect(await a.slot.handleRequest('_root__other-browser', payload)).toMatchObject({
      ok: false,
      errorCode: 'INVALID_REQUEST',
    });
    expect(a.bridges[0].calls.some(([name]) => name === 'act')).toBe(false);
    const official = await makeSlot();
    official.slot.reconcile(official.ghosts);
    await official.settle();
    await official.slot.handleRequest('_root__my-browser', payload);
    expect(official.bridges[0].calls.some(([name]) => name === 'act')).toBe(true);
  });

  // Review 2026-10-30 (Codex P1): a plugin cannot name host paths for Chrome to open.
  it('插件管子不能按路径上传', async () => {
    const { slot, bridges, settle, ghosts } = await makeSlot();
    slot.reconcile(ghosts);
    await settle();
    const refused = await slot.handleRequest('_root__my-browser', {
      kind: 'act',
      action: 'upload',
      payload: { url: 'https://example.test', tabId: 1, selector: 'input', paths: ['/etc/hosts'] },
    });
    expect(refused).toMatchObject({ ok: false, errorCode: 'INVALID_REQUEST' });
    expect(bridges[0].calls.some(([name]) => name === 'act')).toBe(false);
  });

  // Review 2026-10-30 (Codex P1): a manifest that merely claims the official id must not get the native
  // host, My browser or saved pairings.
  it('普通插件可提供浏览器能力，但不继承其它来源的配对', async () => {
    const clients = [
      {
        id: 'c1',
        origin: 'chrome-extension://' + CHROME_ID,
        extensionId: CHROME_ID,
        publicKey: 'k',
      },
    ];
    const { slot, bridges, natives, dir } = await makeSlot({ isVerifiedOfficial: () => false });
    await fs.writeFile(
      path.join(dir, encodeURIComponent('_root__my-browser') + '.json'),
      JSON.stringify({ version: 1, source: 'different-package-source', trustedClients: clients }),
    );
    slot.reconcile([extGhost()]);
    await vi.waitFor(() => expect(bridges[0]?.started).toBe(true));
    expect(natives).toHaveLength(1);
    expect(slot.getPageControl()?.instanceId).toBe('_root__my-browser');
    expect(bridges[0].calls.some(([name]) => name === 'setTrustedClients')).toBe(false);
  });

  // A pairing cache written before sources were recorded is stamped when first read.
  // Windows CI #41050204850: polling the destination races the background rename
  // (and may hold the file open during replacement). Wait for the real rename,
  // then verify both provenance and retained clients without another write request.
  it('没有来源记录的旧配对缓存读到后立即补上来源', async () => {
    const clients = [
      {
        id: 'c1',
        origin: 'chrome-extension://' + CHROME_ID,
        extensionId: CHROME_ID,
        publicKey: 'k',
      },
    ];
    const { slot, bridges, dir } = await makeSlot();
    const file = path.join(dir, encodeURIComponent('_root__my-browser') + '.json');
    await fs.writeFile(file, JSON.stringify({ version: 1, trustedClients: clients }));
    const originalRename = fs.rename.bind(fs);
    let complete!: () => void;
    let fail!: (error: unknown) => void;
    const persisted = new Promise<void>((resolve, reject) => {
      complete = resolve;
      fail = reject;
    });
    const rename = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      try {
        await originalRename(from, to);
        if (to === file) complete();
      } catch (error) {
        if (to === file) fail(error);
        throw error;
      }
    });
    try {
      slot.reconcile([extGhost()]);
      await persisted;
      await vi.waitFor(() => expect(bridges[0]?.started).toBe(true));
      expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({
        version: 1,
        source: '[null,null]',
        trustedClients: clients,
      });
    } finally {
      await slot.dispose();
      rename.mockRestore();
    }
  });

  // Review 2026-10-29 (Codex P1): a package from another source reused the old package's pairings.
  it('换成其它来源的包时不沿用旧配对', async () => {
    const { slot, bridges, sent, dir } = await makeSlot();
    const clients = [
      {
        id: 'c1',
        origin: 'chrome-extension://' + CHROME_ID,
        extensionId: CHROME_ID,
        publicKey: 'k',
      },
    ];
    await fs.writeFile(
      path.join(dir, encodeURIComponent('_root__my-browser') + '.json'),
      JSON.stringify({
        version: 1,
        source: JSON.stringify([{ kind: 'local', source: 'manual' }, null]),
        trustedClients: clients,
      }),
    );
    slot.reconcile([extGhost()]);
    await vi.waitFor(() => expect(bridges[0]?.started).toBe(true));
    expect(bridges[0].calls.some(([name]) => name === 'setTrustedClients')).toBe(false);
    expect(sent).toContainEqual([
      '_root__my-browser',
      { type: 'event', name: 'browser-extension-policy-request' },
    ]);
  });

  // Review 2026-10-29 (Codex P2): disabling the plugin while its bridge was still starting left queued
  // jobs deliverable until startup finished.
  it('启动未完成就停用时立即关闭桥接', async () => {
    let finishStart: () => void = () => undefined;
    const { slot, bridges } = await makeSlot();
    const ghost = extGhost();
    slot.reconcile([ghost]);
    await vi.waitFor(() => expect(bridges).toHaveLength(1));
    bridges[0].start = () => new Promise<void>((resolve) => (finishStart = resolve));
    // The slot awaits the cached read before start; give it time to reach the held start.
    await new Promise((r) => setTimeout(r, 25));
    const stopping = slot.reconcile([]);
    expect(bridges[0].closed).toBe(true);
    finishStart();
    await stopping;
  });

  it('没有配对缓存时向插件索要一次;配对单独落盘', async () => {
    const { slot, bridges, sent, dir } = await makeSlot();
    slot.reconcile([extGhost()]);
    await vi.waitFor(() => expect(bridges[0]?.started).toBe(true));
    expect(sent).toContainEqual([
      '_root__my-browser',
      { type: 'event', name: 'browser-extension-policy-request' },
    ]);
    const clients = [
      {
        id: 'c1',
        origin: 'chrome-extension://' + CHROME_ID,
        extensionId: CHROME_ID,
        publicKey: 'k',
      },
    ];
    expect(
      await slot.handleRequest('_root__my-browser', { kind: 'setTrustedClients', clients }),
    ).toEqual({ ok: true });
    expect(
      JSON.parse(
        await fs.readFile(
          path.join(dir, encodeURIComponent('_root__my-browser') + '.json'),
          'utf8',
        ),
      ),
    ).toEqual({ version: 1, source: '[null,null]', trustedClients: clients });
  });
});

describe('browserExtensionSlot · 转交扩展请求', () => {
  it('在线直接投递;离线先拉起再投递;仍失败则回 PLUGIN_UNAVAILABLE 给扩展', async () => {
    let online = true;
    const wake = vi.fn(async () => {
      online = true;
      return true;
    });
    const { slot, bridges, sent, ghosts, settle, deps } = await makeSlot({
      sendToGhost: vi.fn((ghostId, payload) => {
        if (!online) return false;
        sent.push([ghostId, payload]);
        return true;
      }),
      wake,
    });
    const relays = () =>
      sent.filter(
        ([, payload]) => (payload as { name?: string }).name === 'browser-extension-relay',
      );
    slot.reconcile(ghosts);
    await settle();
    const notice = {
      id: 'req-1',
      clientId: 'client-1',
      request: { op: 'translate', source: { url: '', title: '' }, text: 'hi' },
    };
    bridges[0].emitRelay(notice);
    await settle();
    expect(relays()).toHaveLength(1);
    expect(relays()[0][0]).toBe('_root__my-browser');
    expect(relays()[0][1]).toMatchObject({
      type: 'event',
      name: 'browser-extension-relay',
      id: 'req-1',
      clientId: 'client-1',
      request: notice.request,
    });
    online = false;
    bridges[0].emitRelay({ ...notice, id: 'req-2' });
    await settle();
    expect(wake).toHaveBeenCalledOnce();
    expect(relays()).toHaveLength(2);
    online = false;
    wake.mockResolvedValueOnce(false);
    bridges[0].emitRelay({ ...notice, id: 'req-3' });
    await settle();
    expect(relays()).toHaveLength(2);
    expect(bridges[0].calls.at(-1)).toEqual([
      'relayResult',
      ['req-3', { ok: false, error: 'PLUGIN_UNAVAILABLE' }],
    ]);
    expect(deps.sendToGhost).toHaveBeenCalled();
  });
});

// Host delivery is asynchronous. An old owner or uncertain transport result must
// not turn the shared slot's offline wake into a duplicate/cross-account request.
describe('browserExtensionSlot · asynchronous host delivery', () => {
  it('waits for a known offline result before waking and delivering once', async () => {
    let answer!: (online: boolean) => void;
    const wake = vi.fn(async () => true);
    let calls = 0;
    const sendToGhost = vi.fn(async (_id: string, payload: unknown) => {
      if ((payload as { name: string }).name !== 'browser-extension-relay') return true;
      if (++calls === 1) return new Promise<boolean>(resolve => { answer = resolve; });
      return true;
    });
    const { slot, ghosts, bridges } = await makeSlot({ sendToGhost, wake });
    try {
      slot.reconcile(ghosts);
      await slot.handleRequest('_root__my-browser', { kind: 'status' });
      bridges[0].emitRelay({ id: 'async-1', clientId: 'browser', request: {} } as BrowserExtensionRelayNotice);
      expect(wake).not.toHaveBeenCalled();
      answer(false);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(wake).toHaveBeenCalledTimes(1);
      expect(calls).toBe(2);
      expect(bridges[0].calls.filter(([name]) => name === 'relayResult')).toEqual([]);
    } finally { await slot.dispose(); }
  });

  it('does not wake or replay a delivery after its owner changes', async () => {
    let owner = 'owner-a';
    let answer!: (online: boolean) => void;
    const wake = vi.fn(async () => true);
    const sendToGhost = vi.fn(async (_id: string, payload: unknown) =>
      (payload as { name: string }).name === 'browser-extension-relay'
        ? new Promise<boolean>(resolve => { answer = resolve; }) : true);
    const { slot, ghosts, bridges } = await makeSlot({ ownerScopeKey: () => owner, sendToGhost, wake });
    try {
      slot.reconcile(ghosts);
      await slot.handleRequest('_root__my-browser', { kind: 'status' });
      bridges[0].emitRelay({ id: 'old-owner', clientId: 'browser', request: {} } as BrowserExtensionRelayNotice);
      owner = 'owner-b';
      answer(false);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(wake).not.toHaveBeenCalled();
      expect(bridges[0].calls).toContainEqual(['relayResult', ['old-owner', { ok: false, error: 'BRIDGE_STOPPED' }]]);
    } finally { await slot.dispose(); }
  });

  it('keeps a failed wake unavailable and logged without a second delivery', async () => {
    const warn = vi.fn();
    const wake = vi.fn(async () => { throw Error('wake failed'); });
    const sendToGhost = vi.fn(async (_id, payload) => (payload as { name: string }).name !== 'browser-extension-relay');
    const { slot, ghosts, bridges } = await makeSlot({ wake, sendToGhost, log: { info: vi.fn(), warn } });
    try {
      slot.reconcile(ghosts);
      await slot.handleRequest('_root__my-browser', { kind: 'status' });
      bridges[0].emitRelay({ id: 'wake-failed', clientId: 'browser', request: {} } as BrowserExtensionRelayNotice);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(wake).toHaveBeenCalledTimes(1);
      expect(sendToGhost.mock.calls.filter(([, p]) => (p as { name: string }).name === 'browser-extension-relay')).toHaveLength(1);
      expect(warn).toHaveBeenCalledWith('browser extension relay wake failed', expect.objectContaining({ error: 'wake failed' }));
      expect(bridges[0].calls).toContainEqual(['relayResult', ['wake-failed', { ok: false, error: 'PLUGIN_UNAVAILABLE' }]]);
    } finally { await slot.dispose(); }
  });

  it.each([1, 2])('reports uncertain delivery on send %s without replaying a possible side effect', async failAt => {
    const wake = vi.fn(async () => true);
    let sends = 0;
    const { slot, ghosts, bridges } = await makeSlot({ wake, sendToGhost: async (_id, payload) => {
      if ((payload as { name: string }).name === 'browser-extension-relay') {
        if (++sends === failAt) throw new Error('transport closed after send');
        return false;
      }
      return true;
    } });
    try {
      slot.reconcile(ghosts);
      await slot.handleRequest('_root__my-browser', { kind: 'status' });
      bridges[0].emitRelay({ id: 'uncertain', clientId: 'browser', request: {} } as BrowserExtensionRelayNotice);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(wake).toHaveBeenCalledTimes(failAt - 1);
      expect(sends).toBe(failAt);
      expect(bridges[0].calls).toContainEqual(['relayResult', ['uncertain', { ok: false, error: 'PLUGIN_DELIVERY_UNKNOWN' }]]);
    } finally { await slot.dispose(); }
  });
});

// Regression: reconcile removes the entry before its asynchronous transport
// close completes. Host shutdown must still drain that retired entry.
it('dispose waits for a transport already being retired by reconcile', async () => {
  const f = await makeSlot();
  f.slot.reconcile(f.ghosts);
  await f.slot.handleRequest('_root__my-browser', { type: 'browser-extension-request', action: 'status' });
  let release!: () => void;
  const closed = new Promise<void>(resolve => { release = resolve; });
  f.bridges[0].close = async () => { await closed; f.bridges[0].closed = true; };
  f.slot.reconcile([]);
  let disposed = false;
  const disposing = f.slot.dispose().then(() => { disposed = true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(disposed).toBe(false);
  release();
  await disposing;
  expect(f.bridges[0].closed).toBe(true);
  expect(f.natives[0].close).toHaveBeenCalledOnce();
});

// Production entry: GhostBrowserExtensionSlot.reconcile + handleRequest(kind:'act').
// Protects open-task-v1 wiring: slot forwards host onOpenTask to bridges and never forwards
// plugin-supplied taskId through the untrusted plugin pipe. Unit tier.
it('forwards onOpenTask to created bridges and keeps plugin act requests free of taskId', async () => {
  const onOpenTask = vi.fn(async () => true);
  const f = await makeSlot({ onOpenTask });
  try {
    f.slot.reconcile(f.ghosts);
    await f.slot.handleRequest('_root__my-browser', {
      kind: 'act',
      action: 'text',
      payload: { url: 'https://example.test/p' },
      taskId: 'forged-task',
    });
    expect(await f.bridges[0].options.onOpenTask?.('real-task')).toBe(true);
    expect(onOpenTask).toHaveBeenCalledWith('real-task');
    expect(f.bridges[0].calls.find(([name]) => name === 'act')).toEqual([
      'act',
      ['text', { url: 'https://example.test/p' }],
    ]);
  } finally {
    await f.slot.dispose();
  }
});

// Regression (#2): activate 跨越 entry.ready / nativeRetry 之后才真正安装与写
// .page-control.json。准入（owner/hold/取消）在每一步之前复核；拒绝时只清理
// 本次自己的临时文件，不留下注册或页面控制选择。
describe('browserExtensionSlot · 准入复核', () => {
  it('准入撤销后既不注册 native，也不写页面控制选择', async () => {
    let refuse = false;
    let refuseInsideInstall = false;
    const install = vi.fn(async () => {
      if (refuseInsideInstall)
        return { ok: false as const, error: 'NATIVE_BINDING_UNAVAILABLE' as const, reason: 'ADMISSION_REFUSED' };
      return { ok: true as const };
    });
    const { slot, dir, settle } = await makeSlot({
      assertAdmission: () => { if (refuse) throw new Error('profile held'); },
      createNativeBinding: () => ({
        token: 'f'.repeat(64),
        install,
        close: vi.fn(async () => undefined),
        status: () => 'ready' as const,
      }),
    });
    const ghosts = [extGhost()];
    slot.reconcile(ghosts);
    await settle();
    expect(install).toHaveBeenCalledTimes(1);
    const pageControl = path.join(dir, '.page-control.json');

    refuse = true;
    expect(await slot.activate('_root__my-browser')).toBe(false);
    expect(install).toHaveBeenCalledTimes(1);
    expect(await fs.stat(pageControl).catch(() => null)).toBeNull();

    // The refusal lands after activate's own pre-check, inside the real install.
    refuse = false;
    refuseInsideInstall = true;
    expect(await slot.activate('_root__my-browser')).toBe(false);
    expect(install).toHaveBeenCalledTimes(2);
    expect(await fs.stat(pageControl).catch(() => null)).toBeNull();

    refuseInsideInstall = false;
    const remove = fs.rm;
    const cleanup = vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
      await remove(file, options);
      if (String(file).startsWith(pageControl + '.')) refuse = true;
    });
    try {
      expect(await slot.activate('_root__my-browser')).toBe(true);
    } finally {
      cleanup.mockRestore();
      await slot.dispose();
    }
    expect(JSON.parse(await fs.readFile(pageControl, 'utf8'))).toMatchObject({
      instanceId: '_root__my-browser',
    });
  });

  it.each(['blocked', 'ready'] as const)('临时拒绝后按退避重试，不自动接管（初始 %s）', async initial => {
    let now = 1_000_000;
    let held = false;
    const installs: Array<{ takeover: boolean; at: number }> = [];
    const { slot, ghosts } = await makeSlot({
      now: () => now,
      assertAdmission: () => { if (held) throw new Error('profile held'); },
      createNativeBinding: ({ admit }) => ({
        token: 'f'.repeat(64),
        async install(_port, _ids, request) {
          installs.push({ takeover: request?.takeover === true, at: now });
          if (request?.takeover) {
            held = true;
            try { admit?.(); } catch {
              return { ok: false as const, error: 'NATIVE_BINDING_UNAVAILABLE' as const, reason: 'ADMISSION_REFUSED' };
            }
          }
          return initial === 'blocked' && now < 1_030_000
            ? { ok: false as const, error: 'NATIVE_BINDING_UNAVAILABLE' as const, reason: 'NATIVE_HOST_IN_USE' }
            : { ok: true as const };
        },
        close: vi.fn(async () => undefined),
        status: () => initial === 'ready' ? 'ready' : 'unavailable',
      }),
    });
    slot.reconcile(ghosts);
    try {
      expect(await slot.activate('_root__my-browser')).toBe(false);
      expect(held).toBe(true);
      held = false;
      now += 29_999;
      await slot.handleRequest('_root__my-browser', { kind: 'status' });
      expect(installs).toEqual([{ takeover: false, at: 1_000_000 }, { takeover: true, at: 1_000_000 }]);
      now++;
      await slot.handleRequest('_root__my-browser', { kind: 'status' });
      expect(installs).toHaveLength(3);
      expect(installs[2]).toEqual({ takeover: false, at: 1_030_000 });
    } finally {
      await slot.dispose();
    }
  });
});

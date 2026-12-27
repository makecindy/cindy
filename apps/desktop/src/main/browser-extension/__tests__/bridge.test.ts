import crypto, { webcrypto } from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { BrowserExtensionBridge, type BrowserExtensionRelayNotice, type BrowserLaunchHint } from '../bridge';
import { createBrowserRuntime } from '../../mcp-integrations/browser.js';
import * as browserLaunch from '../../mcp-integrations/browser-backend/open-extension-store.js';
import { createBrowserBackendSettingsStore } from '../../browser-backend-settings-store.js';
import { createUserRecipeLoader } from '../../browser-recipes/loader.js';
import { createUserRecipeWriter } from '../../browser-recipes/writer.js';
import {
  checkBrowserExtensionTarget,
  normalizeBrowserExtensionHost,
  redactBrowserUrl,
  validateBrowserExtensionJob,
} from '../policy';

const EXT_ID = 'a'.repeat(32);
const STORE_ID = 'b'.repeat(32);
const WIRE = '0.4.13';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function manualJobDeadlines() {
  const live = new Set<() => void>();
  return {
    schedule: (expire: () => void) => {
      live.add(expire);
      return () => void live.delete(expire);
    },
    pending: () => live.size,
    expireAll: () => {
      for (const expire of [...live]) expire();
    },
  };
}

const bridges: BrowserExtensionBridge[] = [];
afterEach(async () => {
  await Promise.all(bridges.splice(0).map((b) => b.close()));
  vi.useRealTimers();
});

async function credential() {
  const pair = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
    'sign',
    'verify',
  ]);
  const jwk = await webcrypto.subtle.exportKey('jwk', pair.publicKey);
  const publicJwk = { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, ext: false };
  const publicKey = Buffer.from(JSON.stringify(publicJwk)).toString('base64url');
  const sign = async (challenge: string) =>
    Buffer.from(
      await webcrypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        pair.privateKey,
        new TextEncoder().encode(challenge),
      ),
    ).toString('base64url');
  return { publicKey, publicJwk, sign };
}

interface ClientOptions {
  identity?: { id: string; key: Awaited<ReturnType<typeof credential>> };
  browser?: 'chrome' | 'edge' | 'safari';
  extensionId?: string;
  origin?: string;
  paired?: boolean;
  native?: boolean;
}

async function fixture(
  options: ConstructorParameters<typeof BrowserExtensionBridge>[0] extends infer O
    ? Partial<O>
    : never = {},
) {
  const relays: BrowserExtensionRelayNotice[] = [];
  const nativeToken = 'd'.repeat(64);
  const bridge = new BrowserExtensionBridge({
    ghostId: 'my-browser',
    installedVersion: '0.5.0',
    extensionIds: [EXT_ID, STORE_ID],
    nativeToken,
    ports: [0],
    pollTimeout: 20,
    connectWait: 0,
    jobTimeout: 200,
    onRelay: (n) => relays.push(n),
    ...options,
  });
  bridges.push(bridge);
  const status = await bridge.status();
  if (!status.ok) throw new Error('bridge did not start');
  const url = 'http://127.0.0.1:' + status.port;
  const pinned: Array<{ id: string; origin: string; extensionId: string; publicKey: string }> = [];
  async function client(opts: ClientOptions = {}) {
    const browser = opts.browser ?? 'chrome';
    const extensionId = opts.extensionId ?? EXT_ID;
    const origin = opts.origin ?? 'chrome-extension://' + extensionId;
    const id = opts.identity?.id ?? crypto.randomUUID();
    const key = opts.identity?.key ?? await credential();
    let session: string | undefined;
    const headers = (extra: Record<string, string> = {}) => ({
      'X-My-Browser-Extension': extensionId,
      'X-My-Browser-Origin': origin,
      'X-My-Browser-Client': id,
      'X-My-Browser-Version': WIRE,
      'X-My-Browser-Family': browser,
      'X-My-Browser-Key': key.publicKey,
      ...(session ? { 'X-My-Browser-Session': session } : {}),
      ...extra,
    });
    const request = async (route: string, body?: unknown, extra: Record<string, string> = {}) => {
      const r = await fetch(url + route, {
        method: body === undefined ? 'GET' : 'POST',
        headers: headers(extra),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return { status: r.status, ...(await r.json()) } as { status: number; [key: string]: any };
    };
    const record = { id, origin, extensionId, publicKey: JSON.stringify(key.publicJwk) };
    const pair = async () => {
      pinned.push(record);
      bridge.setTrustedClients([...pinned]);
    };
    if (opts.paired) await pair();
    const health = async () => {
      let r = await request('/health');
      if (r.challenge)
        r = await request('/health', undefined, {
          'X-My-Browser-Proof': await key.sign(r.challenge),
        });
      if (opts.native !== false && r.native_binding_required) {
        await fetch(url + '/native/bind', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + nativeToken },
          body: JSON.stringify({ clientId: id, origin, publicKey: key.publicKey }),
        });
        r = await request('/health');
        if (r.challenge)
          r = await request('/health', undefined, {
            'X-My-Browser-Proof': await key.sign(r.challenge),
          });
      }
      session = r.session;
      return r;
    };
    const signed = async (route: string, body?: unknown, extra: Record<string, string> = {}) => {
      const challenge = await request('/learning/challenge');
      const method = body === undefined ? 'GET' : 'POST';
      const serialized = body === undefined ? '' : JSON.stringify(body);
      const digest = Buffer.from(
        await webcrypto.subtle.digest('SHA-256', new TextEncoder().encode(serialized)),
      ).toString('base64url');
      const proof = await key.sign(
        challenge.challenge + '\\n' + method + '\\n' + route + '\\n' + digest,
      );
      return request(route, body, {
        ...extra,
        'X-My-Browser-Learning-Challenge': challenge.challenge,
        'X-My-Browser-Proof': proof,
      });
    };
    const useSession = (value: string | undefined) => {
      session = value;
    };
    return { id, origin, extensionId, request, health, pair, signed, useSession, key };
  }
  async function ready() {
    const c = await client({ paired: true });
    await c.health();
    await c.request('/poll');
    return c;
  }
  return { bridge, url, client, ready, relays, nativeToken };
}

it('cold starts the authenticated Edge installation through the user-browser runtime with Firefox as default', async () => {
  const changed = vi.fn<(hint: BrowserLaunchHint | null) => void>();
  const paired = await fixture({ onLaunchHintChanged: changed });
  const edge = await paired.client({ browser: 'edge' });
  await edge.health();
  const saved = changed.mock.lastCall?.[0];
  expect(saved?.browser).toBe('edge');
  await paired.bridge.close();
  const cold = await fixture();
  cold.bridge.restoreLaunchHint(saved);
  const reconnect = await cold.client({ browser: 'edge', identity: edge });
  const launch = vi.fn(async (file: string) => {
    expect(path.basename(file)).toBe('msedge.exe');
    await reconnect.health();
  });
  const listProcesses = vi.fn<NonNullable<browserLaunch.OpenExtensionStoreDeps['listProcesses']>>(async () => []);
  const createLauncher = browserLaunch.createUserBrowserLauncher;
  const launcher = vi.spyOn(browserLaunch, 'createUserBrowserLauncher').mockImplementation(bridge =>
    createLauncher(bridge, {
      platform: 'win32', env: { PROGRAMFILES: 'C:/PF' }, run: () => 'ProgId REG_SZ FirefoxURL',
      exists: file => /[\\/](chrome|msedge)\.exe$/.test(file),
    }, { listProcesses, launch }));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-edge-launch-'));
  try {
    const settings = createBrowserBackendSettingsStore(() => dir);
    await settings.writeBrowserBackendKind('user-browser');
    const loader = createUserRecipeLoader(() => dir);
    const runtime = createBrowserRuntime({
      tempDir: () => dir, deviceName: () => 'Test Mac', settings, secretIo: { readStrict: () => null, write: () => true },
      recipes: { ...loader, ...createUserRecipeWriter({ userRecipesDir: loader.userRecipesDir, openPath: vi.fn() }) },
      createEmbeddedBackend: () => { throw new Error('unexpected embedded backend'); },
    });
    runtime.setUserBrowserPageControlProvider(() => ({
      bridge: cold.bridge, ghostId: 'my-browser', instanceId: 'my-browser', pluginName: 'Cindy Chrome',
    }));
    const browser = runtime.getBrowserMcpDeps().getRuntime();
    expect(await browser.call({ action: 'status' })).toMatchObject({ data: { ready: false } });
    expect(launcher).not.toHaveBeenCalled();
    expect(await browser.call({ action: 'start' })).toMatchObject({ ok: true, data: { ready: true } });
    expect(launch).toHaveBeenCalledTimes(1);
    expect(listProcesses.mock.calls.length).toBeGreaterThan(0);
    for (const [inspected] of listProcesses.mock.calls) {
      expect(inspected).toMatchObject({ kind: 'edge', executablePath: launch.mock.calls[0][0] });
    }
    await runtime.disposeBrowserRuntime();
  } finally {
    launcher.mockRestore();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

it('uses a paired browser family only after a verified connection and while its pairing is valid', async () => {
  const f = await fixture({ nativeToken: undefined });
  const edge = await f.client({ browser: 'edge', native: false });
  await edge.health();
  expect(f.bridge.preferredLaunchBrowser()).toBeUndefined();
  await edge.pair();
  expect(f.bridge.preferredLaunchBrowser()).toBeUndefined();
  await edge.health();
  expect(f.bridge.preferredLaunchBrowser()).toBe('edge');
  f.bridge.setTrustedClients([]);
  expect(f.bridge.preferredLaunchBrowser()).toBeUndefined();
});

it('a browser health update explicitly opts in and a later legacy connection clears the flag', async () => {
  const { bridge, client } = await fixture();
  const c = await client({ paired: true });
  await c.health();
  expect(bridge.connectedClients()[0].pageChangeWait).toBeUndefined();
  await c.request('/health', undefined, {'X-My-Browser-Change-Wait':'1'});
  expect(bridge.connectedClients()[0].pageChangeWait).toBe(true);
  await c.request('/health');
  expect(bridge.connectedClients()[0].pageChangeWait).toBeUndefined();
});

it('retains connection history and logs expiry/reconnection without credentials', async () => {
  let now = Date.now();
  const log = { info: vi.fn(), warn: vi.fn() };
  const f = await fixture({ now: () => now, log });
  const c = await f.client({ paired: true });
  await c.health();
  expect(await f.bridge.status()).toMatchObject({ extension_connected: true, hadConnectedClient: true });
  now += 36000;
  expect(await f.bridge.status()).toMatchObject({ extension_connected: false, clients: [], hadConnectedClient: true });
  const expired = log.info.mock.calls.filter(([message, meta]) => message === 'browser extension connection changed' && meta?.state === 'heartbeat-expired');
  expect(expired).toHaveLength(1);
  expect(expired[0][1]).toMatchObject({ lastSeenAgeMs: 36000, previous: 'connected' });
  await f.bridge.status();
  expect(log.info.mock.calls.filter(([, meta]) => meta?.state === 'heartbeat-expired')).toHaveLength(1);
  await c.health();
  expect(await f.bridge.status()).toMatchObject({ extension_connected: true });
  expect(log.info.mock.calls.at(-1)?.[1]).toMatchObject({ state: 'connected' });
  expect(JSON.stringify(log.info.mock.calls)).not.toContain(c.key.publicKey);
});

describe('policy · 地址校验与 URL 脱敏', () => {
  it('validates the pieces of a large upload before they are queued', () => {
    const base = { url: 'https://example.test', tabId: 1, selector: 'input' };
    for (const payload of [
      { op: 'begin', transfer: 't', chunkFiles: [{ name: 'a.bin', mimeType: '' }] },
      { op: 'chunk', transfer: 't', file: 0, data: 'AAAA' },
      { op: 'finish', transfer: 't' },
      { op: 'abort', transfer: 't' },
    ]) expect(() => validateBrowserExtensionJob('upload', { ...base, ...payload })).not.toThrow();
    for (const [payload, message] of [
      [{ op: 'nope', transfer: 't' }, /op must be/],
      [{ op: 'finish' }, /transfer/],
      [{ op: 'begin', transfer: 't', chunkFiles: [] }, /1–20/],
      [{ op: 'chunk', transfer: 't', file: 20, data: 'AAAA' }, /file index/],
      [{ op: 'chunk', transfer: 't', file: 0, data: 'A'.repeat(6_000_001) }, /4 MB/],
    ] as const) expect(() => validateBrowserExtensionJob('upload', { ...base, ...payload })).toThrow(message);
  });

  it('任何网页地址都放行(含本机与私网);带凭证地址与非网页协议拒绝;主机名规范化', () => {
    for (const url of ['https://example.test', 'http://127.0.0.2', 'http://[::1]', 'http://10.2.3.4', 'http://jira'])
      for (const action of ['text', 'click'])
        expect(checkBrowserExtensionTarget(action, url).ok, `${action} ${url}`).toBe(true);
    for (const url of ['file:///etc/passwd', 'https://a:b@example.test', 'chrome://settings'])
      expect(checkBrowserExtensionTarget('text', url).ok, url).toBe(false);
    expect(checkBrowserExtensionTarget('nope', 'https://example.test')).toMatchObject({ error: 'INVALID_ACTION' });
    expect(normalizeBrowserExtensionHost(' WWW.Example.test ')).toBe('www.example.test');
    for (const bad of ['https://example.test', 'example.test/path', 'example.test:443', '*'])
      expect(() => normalizeBrowserExtensionHost(bad)).toThrow();
    expect(() =>
      validateBrowserExtensionJob('cdp', { url: 'https://example.test', tabId: 1, op: 'command', method: 'Storage.getCookies' }),
    ).not.toThrow();
  });

  it('提取任意属性名;载荷校验保留空文本与空选项', () => {
    for (const attr of ['href', 'role', 'data-csrf-token', 'value', 'xlink:href']) {
      expect(() =>
        validateBrowserExtensionJob('extract', {
          url: 'https://example.test',
          fields: { value: { selector: 'p', attr } },
        }),
      ).not.toThrow();
    }
    for (const attr of ['', 'a b', '1x', '<x>']) {
      expect(() =>
        validateBrowserExtensionJob('extract', {
          url: 'https://example.test',
          fields: { value: { selector: 'p', attr } },
        }),
      ).toThrow();
    }
    expect(() =>
      validateBrowserExtensionJob('type', {
        url: 'https://example.test',
        selector: 'input',
        text: '',
      }),
    ).not.toThrow();
    expect(() =>
      validateBrowserExtensionJob('select', {
        url: 'https://example.test',
        selector: 'select',
        values: [],
      }),
    ).not.toThrow();
    expect(() =>
      validateBrowserExtensionJob('extract', { url: 'https://example.test', fields: {} }),
    ).toThrow();
  });

  it('URL 脱敏抹掉 OAuth code、重置令牌、fragment 令牌与 Basic Auth,保留普通深路径', () => {
    const code = '11111111-1111-4111-8111-111111111111';
    const token = '33333333-3333-4333-8333-333333333333';
    expect(redactBrowserUrl(`https://example.test/callback?q=cats&code=${code}`)).not.toContain(
      code,
    );
    expect(redactBrowserUrl(`https://example.test/callback?q=cats&code=${code}`)).toMatch(/q=cats/);
    expect(
      redactBrowserUrl(`https://example.test/#access_token=${token}&token_type=bearer`),
    ).not.toContain(token);
    expect(
      redactBrowserUrl(
        `https://example.test/reset/${encodeURIComponent(encodeURIComponent(code))}`,
      ),
    ).not.toContain(code);
    expect(redactBrowserUrl(`https://${code}:${token}@example.test/private`)).toBe(
      'https://example.test/private',
    );
    expect(
      redactBrowserUrl(`https://example.test/cb?next=${encodeURIComponent('/reset/' + code)}`),
    ).not.toContain(code);
    expect(redactBrowserUrl('https://example.test/commit/' + 'a'.repeat(40))).toBe(
      'https://example.test/commit/' + 'a'.repeat(40),
    );
    expect(redactBrowserUrl('https://example.test/cb?page=2&sort=name')).toBe(
      'https://example.test/cb?page=2&sort=name',
    );
    expect(redactBrowserUrl('https://example.test/#/home')).toBe('https://example.test/#/home');
    expect(redactBrowserUrl('not a url')).toBe('not a url');
  });
});

describe('bridge · 连接与身份', () => {
  it('冷启动并发 status 只开一个监听;未连接时动作快速失败', async () => {
    const { bridge } = await fixture();
    const statuses = await Promise.all(Array.from({ length: 8 }, () => bridge.status()));
    expect(new Set(statuses.map((s) => (s.ok ? s.port : -1))).size).toBe(1);
    expect(statuses[0]).toMatchObject({ ok: true, extension_connected: false });
    const result = await bridge.act('text', { url: 'https://example.test' });
    expect(result).toMatchObject({ error: 'EXTENSION_DISCONNECTED', execution: 'not_executed' });
  });

  it('关闭后的桥接不会被 status/act 重新拉起', async () => {
    const { bridge } = await fixture();
    await bridge.close();
    expect(await bridge.status()).toMatchObject({ ok: false, error: 'BRIDGE_STOPPED' });
    expect(await bridge.act('text', { url: 'https://example.test' })).toMatchObject({
      ok: false,
      error: 'BRIDGE_STOPPED',
      execution: 'not_executed',
    });
    expect(bridge.listeningPort).toBe(0);
  });

  it('回环 HTTP 拒绝网页、预检、改绑 Host、旧会话与任意端点', async () => {
    const { url, ready } = await fixture();
    const c = await ready();
    expect((await fetch(url + '/health')).status).toBe(403);
    expect((await c.request('/health', undefined, { Origin: 'https://example.test' })).status).toBe(
      403,
    );
    const rebound = await new Promise<number>((resolve) => {
      const req = http.get(
        url + '/health',
        { headers: { Host: 'example.test', 'X-My-Browser-Extension': EXT_ID } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', () => resolve(0));
    });
    expect(rebound).toBe(403);
    expect(
      (
        await fetch(url + '/health', {
          method: 'OPTIONS',
          headers: { 'X-My-Browser-Extension': EXT_ID },
        })
      ).status,
    ).toBe(403);
    expect((await c.request('/poll', undefined, { 'X-My-Browser-Session': 'old' })).status).toBe(
      409,
    );
    expect((await c.request('/act', { action: 'click' })).status).toBe(404);
  });

  it('插件推送的配对只接受清单里钉死的扩展 id', async () => {
    const { bridge } = await fixture();
    bridge.setTrustedClients([
      { id: 'c1', origin: 'chrome-extension://' + EXT_ID, extensionId: EXT_ID, publicKey: 'k' },
      { id: 'c2', origin: 'chrome-extension://' + 'z'.repeat(32), extensionId: 'z'.repeat(32), publicKey: 'k' },
    ]);
    const status = await bridge.status();
    expect(status.extension_ids).toEqual([EXT_ID, STORE_ID]);
    expect((bridge as unknown as { pins: Array<{ extensionId: string }> }).pins.map((p) => p.extensionId)).toEqual([EXT_ID]);
  });

  it('keeps a paired client unavailable while its challenge is pending', async () => {
    const { bridge, client } = await fixture();
    const browser = await client({ paired: true });
    await browser.request('/health');
    expect(await bridge.status()).toMatchObject({ clients: [{ authenticationPending: true, connected: false, trusted: false }] });
    expect(bridge.connectedClients()).toHaveLength(0);
    await browser.health();
    expect(bridge.connectedClients()).toMatchObject([{ authenticationPending: false, connected: true }]);
  });

  it('allows a short automatic native bind before reporting that pairing is needed', async () => {
    let now = Date.now();
    const { bridge, client } = await fixture({ now: () => now });
    const browser = await client({ native: false });
    await browser.request('/health');
    expect(await bridge.status()).toMatchObject({ clients: [{ authenticationPending: true, trusted: false }] });
    await browser.health();
    expect(await bridge.status()).toMatchObject({ clients: [{ authenticationPending: true, connected: false }] });
    now += 1_500;
    expect(await bridge.status()).toMatchObject({ clients: [{ authenticationPending: true, connected: false }] });
    now += 3_500;
    expect(await bridge.status()).toMatchObject({ clients: [{ authenticationPending: false, trusted: false }] });
  });

  it('keeps official and paired extensions authenticationPending during the initial keyless /health probe', async () => {
    let now = Date.now();
    const { bridge, url, client } = await fixture({ now: () => now });
    const official = await client();
    const keylessHeaders = (c: { id: string; extensionId: string; origin: string }) => ({
      'X-My-Browser-Extension': c.extensionId,
      'X-My-Browser-Origin': c.origin,
      'X-My-Browser-Client': c.id,
      'X-My-Browser-Version': WIRE,
      'X-My-Browser-Family': 'chrome',
    });

    const probe = await fetch(url + '/health', { headers: keylessHeaders(official) });
    expect(probe.status).toBe(200);
    expect(await bridge.status()).toMatchObject({
      clients: [{ id: official.id, authenticationPending: true, connected: false, trusted: false }],
    });
    await official.health();
    expect(bridge.connectedClients()).toMatchObject([{ id: official.id, authenticationPending: false, connected: true }]);

    const paired = await client({ paired: true });
    await fetch(url + '/health', { headers: keylessHeaders(paired) });
    expect(await bridge.status()).toMatchObject({
      clients: expect.arrayContaining([
        expect.objectContaining({ id: paired.id, authenticationPending: true, connected: false, trusted: false }),
      ]),
    });

    const stalled = await client({ native: false });
    await fetch(url + '/health', { headers: keylessHeaders(stalled) });
    expect(await bridge.status()).toMatchObject({
      clients: expect.arrayContaining([
        expect.objectContaining({ id: stalled.id, authenticationPending: true, trusted: false }),
      ]),
    });
    now += 5_000;
    expect(await bridge.status()).toMatchObject({
      clients: expect.arrayContaining([
        expect.objectContaining({ id: stalled.id, authenticationPending: false, trusted: false }),
      ]),
    });

    const unapprovedId = 'z'.repeat(32);
    const unapproved = await client({
      extensionId: unapprovedId,
      origin: 'chrome-extension://' + unapprovedId,
      native: false,
    });
    await fetch(url + '/health', { headers: keylessHeaders(unapproved) });
    expect(await bridge.status()).toMatchObject({
      clients: expect.arrayContaining([
        expect.objectContaining({ id: unapproved.id, authenticationPending: false, trusted: false }),
      ]),
    });

    const noNative = await fixture({ nativeToken: undefined });
    const officialNoNative = await noNative.client({ native: false });
    await fetch(noNative.url + '/health', { headers: keylessHeaders(officialNoNative) });
    expect(await noNative.bridge.status()).toMatchObject({
      clients: [{ id: officialNoNative.id, authenticationPending: false, trusted: false }],
    });

    const pairedNoNative = await noNative.client({ paired: true, native: false });
    await fetch(noNative.url + '/health', { headers: keylessHeaders(pairedNoNative) });
    expect(await noNative.bridge.status()).toMatchObject({
      clients: expect.arrayContaining([
        expect.objectContaining({ id: pairedNoNative.id, authenticationPending: true, connected: false, trusted: false }),
      ]),
    });
  });

  it('allows native rebinding when a connected browser changes keys within its heartbeat window', async () => {
    let now = Date.now();
    const { bridge, client } = await fixture({ now: () => now });
    const browser = await client();
    await browser.health();
    now += 2_000;
    const rotated = await client({ identity: { id: browser.id, key: await credential() } });
    await rotated.request('/health');
    expect(await bridge.status()).toMatchObject({ clients: [{ authenticationPending: true, connected: false }] });
    await rotated.health();
    expect(bridge.connectedClients()).toMatchObject([{ authenticationPending: false, connected: true }]);
  });

  it('allows native rebinding when a previously connected browser wakes after expiry', async () => {
    let now = Date.now();
    const { bridge, client } = await fixture({ now: () => now });
    const browser = await client();
    await browser.health();
    now += 181_000;
    await browser.request('/health');
    expect(await bridge.status()).toMatchObject({ clients: [{ authenticationPending: true, connected: false }] });
    await browser.health();
    expect(bridge.connectedClients()).toMatchObject([{ authenticationPending: false, connected: true }]);
  });

  it('官方扩展经 native 绑定后无需手工配对即可认证;伪造调用方不能自称官方', async () => {
    const { bridge, client } = await fixture();
    for (const extensionId of [EXT_ID, STORE_ID]) {
      const browser = await client({ extensionId });
      const unsigned = await browser.request('/health');
      expect(unsigned.session).toBeUndefined();
      const status = await bridge.status();
      expect(status.ok && status.clients.find((c) => c.id === browser.id)?.identitySupported).toBe(
        true,
      );
      expect((await browser.request('/poll')).status).toBe(409);
      const first = await browser.health();
      expect(first.pairing_required).toBe(false);
      expect(first.session).toBeTruthy();
      expect(first.plugin).toBe('my-browser');
      expect(first.installedVersion).toBe('0.5.0');
      expect((await browser.request('/learning/challenge')).status).toBe(200);
      bridge.setTrustedClients([]);
      expect((await browser.request('/poll')).status).toBe(200);
      expect((await browser.health()).session).toBe(first.session);
    }
    const forged = await client({ native: false });
    const health = await forged.health();
    expect(health.session).toBeUndefined();
    expect(health.native_binding_required).toBe(true);
    expect((await forged.request('/poll')).status).toBe(409);
    expect((await forged.request('/native/bind', { clientId: forged.id })).status).toBe(403);
    const status = await bridge.status();
    expect(status.ok && status.extension_connected).toBe(true);
    expect(bridge.connectedClients().some((c) => c.id === forged.id)).toBe(false);
  });

  it('未知 Chromium 扩展身份不会被静默信任;Safari 身份需经显式配对', async () => {
    const { bridge, client } = await fixture();
    const unknown = await client({ browser: 'edge', extensionId: 'z'.repeat(32) });
    expect((await unknown.health()).pairing_required).toBe(true);
    const status = await bridge.status();
    expect(status.ok && status.clients[0].identitySupported).toBe(false);
    const safari = await client({
      browser: 'safari',
      extensionId: 'com.example.browser.Extension',
      origin: 'safari-web-extension://' + crypto.randomUUID(),
    });
    expect((await safari.health()).pairing_required).toBe(true);
    await safari.pair();
    const r = await safari.health();
    expect(r.pairing_required).toBe(false);
    expect(r.session).toBeTruthy();
    bridge.setTrustedClients([]);
    expect((await safari.request('/poll')).status).toBe(409);
  });

  it('Chrome 与 Edge 作业绑定到各自连接;多连接且未指定 browser 时绝不猜', async () => {
    const { bridge, client } = await fixture();
    const chrome = await client();
    const edge = await client({ browser: 'edge', extensionId: STORE_ID });
    await chrome.health();
    await edge.health();
    expect(await bridge.act('text', { url: 'https://example.test' })).toMatchObject({
      error: 'BROWSER_REQUIRED',
    });
    const done = bridge.act('text', { url: 'https://example.test', browser: edge.id });
    expect((await chrome.request('/poll')).job).toBeNull();
    const { job } = await edge.request('/poll');
    expect(job).toBeTruthy();
    expect((await chrome.request('/ack', { id: job.id })).status).toBe(409);
    expect((await edge.request('/ack', { id: job.id })).ok).toBe(true);
    expect(
      (await chrome.request('/result', { id: job.id, result: { ok: true, text: 'wrong' } })).status,
    ).toBe(409);
    await edge.request('/result', {
      id: job.id,
      result: { ok: true, url: 'https://example.test', text: 'correct' },
    });
    const r = await done;
    expect(r).toMatchObject({ text: 'correct', browser: edge.id, untrusted_content: true });
    expect((r.timing as { totalMs: number }).totalMs).toBeGreaterThanOrEqual(0);
  });
});

describe('bridge · 作业生命周期', () => {
  it('drains an accepted action before update without replaying or accepting another click', async () => {
    const { bridge, ready } = await fixture();
    const c = await ready();
    const pending = bridge.act('click', { url: 'https://example.test', selector: 'button' });
    const update = bridge.pauseForUpdate();
    let settled = false;
    void update.settled.then(() => { settled = true; });
    expect(await bridge.act('click', { url: 'https://example.test', selector: 'button' }))
      .toMatchObject({ ok: false, execution: 'not_executed', error: 'BRIDGE_UPDATING' });
    const { job } = await c.request('/poll');
    expect(settled).toBe(false);
    await c.request('/ack', { id: job.id });
    await c.request('/result', { id: job.id, result: { ok: true, execution: 'executed' } });
    expect(await pending).toMatchObject({ ok: true, execution: 'executed' });
    await update.settled;
    expect((await c.request('/poll')).job).toBeNull();
    update.release();
    const next = bridge.act('text', { url: 'https://example.test' });
    const delivered = (await c.request('/poll')).job;
    await c.request('/ack', { id: delivered.id });
    await c.request('/result', { id: delivered.id, result: { ok: true, text: 'resumed' } });
    expect(await next).toMatchObject({ ok: true, text: 'resumed' });
  });

  it('poll/ack/result 真实往返;重复 ack 被拒', async () => {
    const { bridge, ready } = await fixture();
    const c = await ready();
    const promise = bridge.act('text', { url: 'https://example.test' });
    await sleep(5);
    const { job } = await c.request('/poll');
    expect(job.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(job.action).toBe('text');
    expect((await c.request('/ack', { id: job.id })).ok).toBe(true);
    expect((await c.request('/ack', { id: job.id })).status).toBe(409);
    await c.request('/result', {
      id: job.id,
      result: { ok: true, url: 'https://example.test', text: 'Hello' },
    });
    expect((await promise).text).toBe('Hello');
    const status = await bridge.status();
    expect(status.ok && status.pending).toBe(0);
  });

  it('浏览器重启(启动 id 变化)时结束它排队中的作业,不投递到新会话', async () => {
    const { bridge, ready } = await fixture();
    const c = await ready();
    await c.request('/health', undefined, { 'X-My-Browser-Boot': '11111111-1111-1111-1111-111111111111' });
    const pending = bridge.act('text', { url: 'https://example.test' });
    await sleep(5);
    await c.request('/health', undefined, { 'X-My-Browser-Boot': '22222222-2222-2222-2222-222222222222' });
    expect(await pending).toMatchObject({ ok: false, error: 'BROWSER_RESTARTED', execution: 'not_executed' });
    expect((await c.request('/poll')).job ?? null).toBeNull();
  });

  it('已确认的交互超时记为 unknown 且绝不重投;未确认的过期作业不能再执行', async () => {
    const deadlines = manualJobDeadlines();
    const { bridge, ready } = await fixture({ scheduleJobDeadline: deadlines.schedule });
    const c = await ready();
    const resultPromise = bridge.act('click', { url: 'https://example.test', selector: 'button' });
    await vi.waitFor(() => expect(deadlines.pending()).toBe(1));
    const { job } = await c.request('/poll');
    await c.request('/ack', { id: job.id });
    deadlines.expireAll();
    expect((await resultPromise).execution).toBe('unknown');
    expect((await c.request('/poll')).job).toBeNull();
    expect((await c.request('/result', { id: job.id, result: { ok: true } })).status).toBe(409);
    const queued = bridge.act('text', { url: 'https://example.test' });
    await vi.waitFor(() => expect(deadlines.pending()).toBe(1));
    deadlines.expireAll();
    expect((await queued).execution).toBe('not_executed');
    const promise = bridge.act('text', { url: 'https://example.test' });
    await vi.waitFor(() => expect(deadlines.pending()).toBe(1));
    const delivered = (await c.request('/poll')).job;
    deadlines.expireAll();
    expect((await promise).execution).toBe('not_executed');
    expect((await c.request('/ack', { id: delivered.id })).status).toBe(409);
  });

  it('无人领取的排队作业由默认定时器到期,记为 not_executed', async () => {
    const { bridge, ready } = await fixture({ jobTimeout: 30 });
    await ready();
    const result = await bridge.act('text', { url: 'https://example.test' });
    expect(result).toMatchObject({ ok: false, error: 'BROWSER_TIMEOUT', execution: 'not_executed' });
  });

  it('旧插件推送的站点名单不再生效;标签页地址原样返回', async () => {
    const { bridge, ready } = await fixture();
    const c = await ready();
    expect(
      bridge.setPolicy({ read: { block: ['example.test'] }, interact: { allow: [], block: [] } }),
    ).toMatchObject({ ok: true, policy: { read: { block: [] }, interact: { allow: ['*'] } } });
    const p = bridge.act('tabs', {});
    await sleep(5);
    const { job } = await c.request('/poll');
    expect((await c.request('/ack', { id: job.id })).policy).toMatchObject({ read: { block: [] } });
    await c.request('/result', {
      id: job.id,
      result: {
        tabs: [
          { id: 1, url: 'https://example.test?code=11111111-1111-4111-8111-111111111111', title: 'mail' },
          { id: 2, url: 'chrome://settings', title: 'settings' },
        ],
      },
    });
    const tabs = (await p).tabs as Array<Record<string, unknown>>;
    expect(tabs[0].title).toBe('mail');
    expect(tabs[0].url).toContain('11111111');
    expect(tabs[1]).toEqual({ id: 2, redacted: true });
    const clicked = bridge.act('click', { url: 'https://example.test', selector: 'button' });
    await sleep(5);
    const delivered = (await c.request('/poll')).job;
    expect((await c.request('/ack', { id: delivered.id })).ok).toBe(true);
    expect((await c.request('/authorize', { id: delivered.id, url: 'https://example.test' })).ok).toBe(true);
    await c.request('/result', { id: delivered.id, result: { ok: true, execution: 'executed' } });
    expect((await clicked).ok).toBe(true);
  });

  it('侧边栏的模型名单、收藏修改与所选模型原样转交给插件', async () => {
    const { ready, relays } = await fixture();
    const c = await ready();
    const route = { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.5', effort: 'high', fastMode: true };
    const chat = { op: 'conversation', scenario: 'webpage-chat', instruction: 'q', text: 'page', source: { url: 'https://example.test/' }, route };
    const favorite = { op: 'model-favorite', mutation: { kind: 'add', item: { providerId: 'openai', modelId: 'gpt-5.5', agent: 'codex', effort: 'none', extra: 1 } } };
    for (const request of [{ op: 'models' }, favorite, chat])
      expect((await c.signed('/learning/start', { id: crypto.randomUUID(), request })).ok).toBe(true);
    expect(relays.map((r) => r.request.op)).toEqual(['models', 'model-favorite', 'conversation']);
    expect(relays[1].request.mutation).toEqual({ kind: 'add', item: { providerId: 'openai', modelId: 'gpt-5.5', agent: 'codex', effort: 'none' } });
    expect(relays[2].request.route).toEqual(route);
    for (const request of [{ ...chat, route: { ...route, agentDeviceId: 'other' } }, { op: 'translate', text: 'x', route }])
      expect((await c.signed('/learning/start', { id: crypto.randomUUID(), request })).status).toBe(400);
  });

  it('插件返回的转交结果过大时改为结构化失败', async () => {
    const { bridge, ready } = await fixture();
    const c = await ready();
    const job = { id: crypto.randomUUID(), request: { op: 'translate', text: 'hello', source: { url: 'https://example.test/' } } };
    expect((await c.signed('/learning/start', job)).ok).toBe(true);
    expect(bridge.relayResult(job.id, { ok: true, translations: ['x'.repeat(9_000_000)] })).toEqual({ ok: true });
    const answer = await c.signed('/learning/result', { id: job.id });
    expect(answer.done).toBe(true);
    expect(answer.result).toMatchObject({ ok: false, error: 'RESULT_TOO_LARGE' });
  });

  it('cdp 事件列表保留元组形状并按数量封顶', async () => {
    const { bridge, ready } = await fixture();
    const c = await ready();
    const pending = bridge.act('cdp', { url: 'https://example.test', tabId: 1, op: 'events' });
    await sleep(5);
    const { job } = await c.request('/poll');
    await c.request('/ack', { id: job.id });
    await c.request('/result', {
      id: job.id,
      result: { ok: true, events: Array.from({ length: 5200 }, (_, i) => ['Network.responseReceived', { requestId: String(i) }]) },
    });
    const result = await pending;
    const events = result.events as Array<unknown>;
    expect(events).toHaveLength(5000);
    expect(Array.isArray(events[0])).toBe(true);
    expect((events[0] as [string, unknown])[0]).toBe('Network.responseReceived');
    expect(result.truncated).toBe(true);
  });

  it('requests / links / text 等读取结果也有数量与大小上限', async () => {
    const { bridge, ready } = await fixture({ jobTimeout: 20000 });
    const c = await ready();
    const pending = bridge.act('requests', { url: 'https://example.test', tabId: 1 });
    await sleep(5);
    const { job } = await c.request('/poll');
    await c.request('/ack', { id: job.id });
    await c.request('/result', {
      id: job.id,
      result: {
        ok: true,
        requests: Array.from({ length: 1500 }, (_, i) => ({ url: 'https://example.test/' + i, note: 'n'.repeat(20000) })),
        text: 't'.repeat(900_000),
      },
    });
    const result = await pending;
    const requests = result.requests as Array<{ url: string; note: string }>;
    expect(requests).toHaveLength(1000);
    expect(requests[0].note.length).toBe(8192);
    expect((result.text as string).length).toBe(400_000);
    expect(result.truncated).toBe(true);
  });

  it('提取结果按最终预算截断,链接要么完整要么省略;__proto__ 字段按自有属性保留', async () => {
    const { bridge, ready } = await fixture({ jobTimeout: 3000 });
    const c = await ready();
    const url = 'https://example.test/?q=' + 'x'.repeat(280);
    const record = Object.fromEntries(Array.from({ length: 30 }, (_, i) => ['field' + i, url]));
    expect(url.length * 30).toBeGreaterThan(6000);
    const promise = bridge.act('extract', {
      url: 'https://example.test',
      fields: { link: 'a' },
      multiple: true,
    });
    await sleep(5);
    const { job } = await c.request('/poll');
    await c.request('/ack', { id: job.id });
    await c.request('/result', {
      id: job.id,
      result: {
        ok: true,
        url: 'https://example.test',
        truncated: false,
        records: [record, record],
        count: 2,
      },
    });
    const result = await promise;
    const values = (result.records as Array<Record<string, string | null>>).flatMap((row) =>
      Object.values(row),
    );
    expect(values.reduce((n, v) => n + (v?.length || 0), 0)).toBeLessThanOrEqual(6000);
    expect(result.truncated).toBe(true);
    expect(values.every((v) => v === null || v === url)).toBe(true);
    const single = bridge.act('extract', {
      url: 'https://example.test',
      fields: { text: 'p' },
      maxChars: 256,
    });
    await sleep(5);
    const next = (await c.request('/poll')).job;
    await c.request('/ack', { id: next.id });
    await c.request('/result', {
      id: next.id,
      result: {
        ok: true,
        record: JSON.parse('{"__proto__":"kept","text":"' + 't'.repeat(300) + '","missing":null}'),
      },
    });
    const bounded = await single;
    const row = bounded.record as Record<string, unknown>;
    expect(Object.hasOwn(row, '__proto__')).toBe(true);
    expect((row as { text: string }).text.length).toBe(252);
    expect(bounded.truncated).toBe(true);
  });
});

describe('bridge · 转交请求(翻译/字幕)', () => {
  it('转交请求必须由配对密钥签名;去重、进度投影、取消与策略撤销都按合同', async () => {
    const { bridge, ready, relays } = await fixture();
    const c = await ready();
    const job = {
      id: crypto.randomUUID(),
      request: { op: 'translate', text: 'hello', view: 'tab:12', source: { url: 'https://example.test/' } },
    };
    expect(
      (await c.request('/learning/start', job, { Origin: 'https://example.test' })).status,
    ).toBe(403);
    expect((await c.request('/learning/start', job)).status).toBe(403);
    expect((await c.signed('/learning/start', job)).ok).toBe(true);
    await c.signed('/learning/start', job);
    expect(relays).toHaveLength(1);
    expect(relays[0]).toMatchObject({
      id: job.id,
      clientId: c.id,
      request: { op: 'translate', text: 'hello', view: 'tab:12' },
    });
    const challenge = await c.request('/learning/challenge');
    const body = { id: crypto.randomUUID(), request: { op: 'config' } };
    const digest = Buffer.from(
      await webcrypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(body))),
    ).toString('base64url');
    const proof = await c.key.sign(challenge.challenge + '\\nPOST\\n/learning/start\\n' + digest);
    expect(
      (
        await c.request(
          '/learning/start',
          { ...body, request: { op: 'config', text: 'tampered' } },
          { 'X-My-Browser-Learning-Challenge': challenge.challenge, 'X-My-Browser-Proof': proof },
        )
      ).status,
    ).toBe(403);
    expect(bridge.relayActive(job.id).active).toBe(true);
    bridge.relayProgress(job.id, { stage: 'model', attempt: 2, prompt: 'must not escape' });
    const progress = (await c.signed('/learning/result', { id: job.id })).progress;
    expect(progress).toMatchObject({ stage: 'model', attempt: 2 });
    expect(progress.prompt).toBeUndefined();
    bridge.relayProgress(job.id, { stage: 'untrusted arbitrary text' });
    expect((await c.signed('/learning/result', { id: job.id })).progress.stage).toBe('model');
    bridge.relayProgress(job.id, { stage: 'generating', text: '部分回答' });
    expect((await c.signed('/learning/result', { id: job.id })).progress).toMatchObject({ stage: 'generating', text: '部分回答' });
    for (const progress of [{ stage: 'validating', text: 'x'.repeat(32_769) }, { stage: 'not-a-stage', text: 'leak' }]) {
      bridge.relayProgress(job.id, progress);
      const { stage, text } = (await c.signed('/learning/result', { id: job.id })).progress;
      expect([stage, text]).toEqual(['validating', undefined]);
    }
    expect(bridge.relayResult(job.id, { ok: true, translations: ['你好'] })).toEqual({ ok: true });
    expect(await c.signed('/learning/result', { id: job.id })).toMatchObject({
      done: true,
      result: { translations: ['你好'] },
    });
    const config = { id: crypto.randomUUID(), request: { op: 'config' } };
    await c.signed('/learning/start', config);
    await c.signed('/learning/cancel', { id: config.id });
    expect(bridge.relayResult(config.id, { ok: true }).ok).toBe(false);
    expect(
      (await c.signed('/learning/start', { id: 'bad', request: { op: 'config' } })).status,
    ).toBe(400);
    expect(
      (await c.signed('/learning/start', { id: crypto.randomUUID(), request: { op: 'nope' } }))
        .status,
    ).toBe(400);
  });
});

describe('WebSocket keepalive and instant job wakeup', () => {
  function openWs(url: string, headers: Record<string, string>) {
    return new Promise<{ ws?: WebSocket; rejectedStatus?: number }>((resolve, reject) => {
      const ws = new WebSocket(url, { headers });
      let settled = false;
      ws.once('open', () => {
        if (settled) return;
        settled = true;
        resolve({ ws });
      });
      ws.once('unexpected-response', (_req, res) => {
        if (settled) return;
        settled = true;
        res.resume();
        resolve({ rejectedStatus: res.statusCode });
      });
      ws.once('error', (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      });
    });
  }

  function nextWsMessage(ws: WebSocket) {
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const cleanup = () => {
        ws.off('message', onMessage);
        ws.off('close', onClose);
        ws.off('error', onError);
      };
      const onMessage = (raw: Buffer) => {
        cleanup();
        try {
          resolve(JSON.parse(raw.toString('utf8')) as Record<string, unknown>);
        } catch (error) {
          reject(error);
        }
      };
      const onClose = (code: number) => {
        cleanup();
        reject(new Error(`WS_CLOSED:${code}`));
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      ws.once('message', onMessage);
      ws.once('close', onClose);
      ws.once('error', onError);
    });
  }

  it('rejects non-extension origins, missing tickets, bad tickets and ticket replay', async () => {
    const f = await fixture({ wsPingIntervalMs: 0 });
    const c = await f.client({ paired: true });
    const health = await c.health();
    expect(health.capabilities).toContain('ws-v1');
    const wsUrl = f.url.replace(/^http:/, 'ws:') + '/ws';

    expect((await openWs(wsUrl, { Origin: c.origin })).rejectedStatus).toBe(403);
    const issued = await c.request('/ws/ticket', {});
    expect(issued.status).toBe(200);
    expect(typeof issued.ticket).toBe('string');
    expect((await openWs(wsUrl, { Origin: 'https://evil.test' })).rejectedStatus).toBe(403);
    expect((await openWs(f.url.replace(/^http:/, 'ws:') + '/other', { Origin: c.origin })).rejectedStatus).toBe(403);

    const badConn = await openWs(wsUrl, { Origin: c.origin });
    expect(badConn.ws).toBeDefined();
    const badClosed = new Promise<number>((r) => badConn.ws!.once('close', (code) => r(code)));
    badConn.ws!.send(JSON.stringify({ type: 'auth', clientId: c.id, session: health.session, ticket: 'wrong' }));
    expect(await badClosed).toBe(4403);

    const goodConn = await openWs(wsUrl, { Origin: c.origin });
    expect(goodConn.ws).toBeDefined();
    const authOk = nextWsMessage(goodConn.ws!);
    goodConn.ws!.send(JSON.stringify({ type: 'auth', clientId: c.id, session: health.session, ticket: issued.ticket }));
    expect(await authOk).toEqual({ type: 'auth_ok' });

    expect((await openWs(wsUrl, { Origin: c.origin })).rejectedStatus).toBe(403);
    goodConn.ws!.close();
  });

  it('keeps client alive via host-driven ping/pong, pushes job_available immediately, and detects sudden disconnect', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let now = Date.now();
    const f = await fixture({
      now: () => now,
      pollTimeout: 5000,
    });
    const c = await f.client({ paired: true });
    const health = await c.health();
    const { ticket } = await c.request('/ws/ticket', {});
    const wsUrl = f.url.replace(/^http:/, 'ws:') + '/ws';
    const { ws } = await openWs(wsUrl, { Origin: c.origin });
    expect(ws).toBeDefined();

    const authOk = nextWsMessage(ws!);
    ws!.send(JSON.stringify({ type: 'auth', clientId: c.id, session: health.session, ticket }));
    expect(await authOk).toEqual({ type: 'auth_ok' });

    const idlePollStart = Date.now();
    expect(await c.request('/poll?nowait=1')).toMatchObject({ status: 200, job: null });
    expect(Date.now() - idlePollStart).toBeLessThan(1000);

    for (let step = 0; step < 2; step++) {
      now += 15_000;
      const nextPing = nextWsMessage(ws!);
      vi.advanceTimersByTime(15_000);
      const ping = await nextPing;
      expect(ping.type).toBe('ping');
      ws!.send(JSON.stringify({ type: 'pong', ts: ping.ts }));
      now += 20_000;
      await vi.waitFor(async () => {
        expect(await f.bridge.status()).toMatchObject({ extension_connected: true });
      });
    }

    const wakePromise = new Promise<Record<string, unknown>>((resolve) => {
      const onMsg = (raw: Buffer) => {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (msg.type === 'ping') {
          ws!.send(JSON.stringify({ type: 'pong', ts: msg.ts }));
          return;
        }
        if (msg.type === 'job_available') {
          ws!.off('message', onMsg);
          resolve(msg);
        }
      };
      ws!.on('message', onMsg);
    });
    const pendingAct = f.bridge.act('tabs', { browser: c.id });
    expect(await wakePromise).toEqual({ type: 'job_available' });
    const polled = await c.request('/poll?nowait=1');
    expect(polled.job?.action).toBe('tabs');
    expect(await c.request('/poll?nowait=1')).toMatchObject({ status: 200, job: null });
    expect((await c.request('/ack', { id: polled.job.id })).ok).toBe(true);
    expect((await c.request('/result', { id: polled.job.id, result: { ok: true, tabs: [] } })).ok).toBe(true);
    expect(await pendingAct).toMatchObject({ ok: true, tabs: [] });

    ws!.terminate();
    await vi.waitFor(async () => {
      expect(await f.bridge.status()).toMatchObject({ extension_connected: false, clients: [] });
    });
  });

  it.each(['pong timeout', 'pairing revoked'] as const)('closes the socket after %s', async (reason) => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let now = Date.now();
    const f = await fixture({ now: () => now });
    const c = await f.client({ paired: true, native: false });
    const health = await c.health();
    const { ticket } = await c.request('/ws/ticket', {});
    const { ws } = await openWs(f.url.replace(/^http:/, 'ws:') + '/ws', { Origin: c.origin });
    const authOk = nextWsMessage(ws!);
    ws!.send(JSON.stringify({ type: 'auth', clientId: c.id, session: health.session, ticket }));
    expect(await authOk).toEqual({ type: 'auth_ok' });
    const closed = new Promise<number>((resolve) => ws!.once('close', resolve));
    if (reason === 'pong timeout') {
      now += 35_001;
      vi.advanceTimersByTime(15_000);
    } else {
      f.bridge.setTrustedClients([]);
    }
    expect(await closed).toBe(reason === 'pong timeout' ? 1006 : 4403);
    expect(await f.bridge.status()).toMatchObject({ extension_connected: false });
  });

  it('does not break an in-flight job /result when the WS drops mid-operation', async () => {
    const f = await fixture({ wsPingIntervalMs: 0 });
    const c = await f.client({ paired: true });
    const health = await c.health();
    const { ticket } = await c.request('/ws/ticket', {});
    const { ws } = await openWs(f.url.replace(/^http:/, 'ws:') + '/ws', { Origin: c.origin });
    const authOk = nextWsMessage(ws!);
    ws!.send(JSON.stringify({ type: 'auth', clientId: c.id, session: health.session, ticket }));
    expect(await authOk).toEqual({ type: 'auth_ok' });

    const pendingAct = f.bridge.act('tabs', { browser: c.id });
    const polled = await c.request('/poll?nowait=1');
    expect((await c.request('/ack', { id: polled.job.id })).ok).toBe(true);
    const closed = new Promise<void>((r) => ws!.once('close', () => r()));
    ws!.terminate();
    await closed;
    expect((await c.request('/result', { id: polled.job.id, result: { ok: true, tabs: [] } })).status).toBe(200);
    expect(await pendingAct).toMatchObject({ ok: true, tabs: [] });
  });

  it('delivers taskId on the job envelope and scopes POST /open-task to that browser client', async () => {
    let now = Date.now();
    let windowAvailable = true;
    const opened: string[] = [];
    const f = await fixture({
      now: () => now,
      onOpenTask: (taskId) => {
        if (!windowAvailable) return false;
        opened.push(taskId);
        return true;
      },
    });
    const c1 = await f.client({ paired: true });
    const c2 = await f.client({ paired: true });
    const health = await c1.health();
    await c2.health();
    expect(health.capabilities).toContain('open-task-v1');

    expect(await c1.request('/open-task', { taskId: 'never-sent' })).toMatchObject({
      status: 403,
      ok: false,
      error: 'FORBIDDEN',
    });
    expect(await c1.request('/open-task', { taskId: 'bad\nid' })).toMatchObject({
      status: 400,
      ok: false,
      error: 'INVALID_TASK',
    });

    const pendingAct = f.bridge.act('open', { url: 'https://example.test/page', browser: c1.id }, { taskId: 'session-42' });
    const polled = await c1.request('/poll?nowait=1');
    expect(polled.job).toMatchObject({
      action: 'open',
      taskId: 'session-42',
    });
    expect('taskId' in polled.job.payload).toBe(false);
    expect((await c1.request('/ack', { id: polled.job.id })).ok).toBe(true);
    expect((await c1.request('/result', { id: polled.job.id, result: { ok: true, tabId: 9, url: 'https://example.test/page' } })).ok).toBe(true);
    expect(await pendingAct).toMatchObject({ ok: true, tabId: 9 });

    expect(await c1.request('/open-task', { taskId: 'session-42' })).toMatchObject({ status: 200, ok: true });
    expect(opened).toEqual(['session-42']);
    expect(await c2.request('/open-task', { taskId: 'session-42' })).toMatchObject({
      status: 403,
      ok: false,
      error: 'FORBIDDEN',
    });

    windowAvailable = false;
    expect(await c1.request('/open-task', { taskId: 'session-42' })).toMatchObject({
      status: 503,
      ok: false,
      error: 'WINDOW_UNAVAILABLE',
    });
    windowAvailable = true;

    const expiresAt = now + 10 * 60_000;
    while (now < expiresAt - 1) {
      now = Math.min(now + 120_000, expiresAt - 1);
      expect((await c1.health()).session).toBe(health.session);
    }
    expect(await c1.request('/open-task', { taskId: 'session-42' })).toMatchObject({ status: 200, ok: true });
    now = expiresAt;
    expect(await c1.request('/open-task', { taskId: 'session-42' })).toMatchObject({
      status: 403,
      ok: false,
      error: 'FORBIDDEN',
    });
  });

  it('omits open-task-v1 and returns 501 UNSUPPORTED when onOpenTask is not wired (Node Host)', async () => {
    const f = await fixture();
    const c = await f.client({ paired: true });
    const health = await c.health();
    expect(health.capabilities).not.toContain('open-task-v1');
    expect(await c.request('/open-task', { taskId: 'session-1' })).toMatchObject({
      status: 501,
      ok: false,
      error: 'UNSUPPORTED',
    });
  });

  it('revokes open-task authorization on browser restart (boot change) and does not authorize via unmark', async () => {
    const opened: string[] = [];
    const f = await fixture({
      onOpenTask: (taskId) => {
        opened.push(taskId);
        return true;
      },
    });
    const c = await f.client({ paired: true });
    const bootA = crypto.randomUUID();
    const bootB = crypto.randomUUID();
    await c.health();
    await c.request('/health', undefined, { 'X-My-Browser-Boot': bootA });

    const pendingUnmark = f.bridge.act('unmark', { browser: c.id, tabId: 5 }, { taskId: 'unmark-only' });
    const polledUnmark = await c.request('/poll?nowait=1');
    expect(polledUnmark.job).toMatchObject({ action: 'unmark', taskId: 'unmark-only' });
    await c.request('/ack', { id: polledUnmark.job.id });
    await c.request('/result', { id: polledUnmark.job.id, result: { ok: true, tabId: 5 } });
    await pendingUnmark;
    expect(await c.request('/open-task', { taskId: 'unmark-only' })).toMatchObject({
      status: 403,
      error: 'FORBIDDEN',
    });

    const pendingOpen = f.bridge.act('open', { url: 'https://example.test/a', browser: c.id }, { taskId: 'session-boot' });
    const polledOpen = await c.request('/poll?nowait=1');
    await c.request('/ack', { id: polledOpen.job.id });
    await c.request('/result', { id: polledOpen.job.id, result: { ok: true, tabId: 5, url: 'https://example.test/a' } });
    await pendingOpen;
    expect(await c.request('/open-task', { taskId: 'session-boot' })).toMatchObject({ status: 200, ok: true });
    await c.request('/health', undefined, { 'X-My-Browser-Boot': bootB });
    expect(await c.request('/open-task', { taskId: 'session-boot' })).toMatchObject({
      status: 403,
      error: 'FORBIDDEN',
    });
    expect(opened).toEqual(['session-boot']);
  });
});

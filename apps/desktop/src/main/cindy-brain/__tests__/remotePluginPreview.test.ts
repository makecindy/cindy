import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, request, Server } from 'node:http';
import type { InstalledGhost } from '../../../shared/ghost.js';
import { createPluginLogicalIdentity, pluginStoragePart } from '../../../shared/pluginIdentity.js';
import { MobilePluginPreview, readMobilePreview } from '../mobilePreview.js';
import {
  closeRemotePluginPreview,
  closeRemotePluginPreviews,
  openRemotePluginPreview,
  parseRemotePluginPreviewTarget,
  REMOTE_PLUGIN_PREVIEW_CSP,
  type RemotePluginPreviewDeps,
} from '../remotePluginPreview';

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn }) }));

const REMOTE = 'http://127.0.0.1:4310';
const target = {
  deviceId: 'a'.repeat(64),
  pluginId: 'taptap-play',
  pageId: 'page-1',
  intentId: 'intent-1',
  url: `${REMOTE}/_mv/wall.html?ui=en`,
};

type Call = { actionId: string; input: Record<string, unknown> };

function makeDeps(files: Record<string, { mime: string; body: string | Buffer; status?: number }>, overrides: Partial<RemotePluginPreviewDeps> = {}) {
  const calls: Call[] = [];
  let owner: string | null = 'owner-1';
  const deps: RemotePluginPreviewDeps = {
    owner: () => owner,
    assertTarget: () => undefined,
    expiredPage: () => ({ title: 'Expired', body: 'Click again' }),
    wait: async () => undefined,
    invoke: vi.fn(async (_device: string, _channel: string, args: unknown[]) => {
      const call = args[0] as Call;
      calls.push({ actionId: call.actionId, input: call.input });
      if (call.actionId !== 'preview:fetch') return { ok: true as const, result: { effects: [] } };
      const file = files[String(call.input.url)];
      if (!file) return { ok: false as const, error: { code: 'IPC_ERROR', message: '[NOT_FOUND] Plugin page is no longer available' } };
      const bytes = typeof file.body === 'string' ? Buffer.from(file.body) : file.body;
      const offset = Number(call.input.offset);
      const end = Math.min(offset + 4, bytes.length);
      return {
        ok: true as const,
        result: {
          effects: [],
          result: {
            mime: file.mime,
            status: file.status ?? 200,
            revision: 'rev-1',
            base64: bytes.subarray(offset, end).toString('base64'),
            ...(end < bytes.length ? { nextOffset: end } : {}),
          },
        },
      };
    }),
    ...overrides,
  };
  return { deps, calls, setOwner: (value: string | null) => { owner = value; } };
}

function get(url: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string; bytes: Buffer }>((resolve, reject) => {
    const req = request(url, { headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const bytes = Buffer.concat(chunks);
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: bytes.toString('utf8'), bytes });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

async function openWithCookie(deps: RemotePluginPreviewDeps, previewTarget = target) {
  const { url } = await openRemotePluginPreview(deps, previewTarget);
  const first = await get(url);
  const cookie = String((first.headers['set-cookie'] as string[])[0]).split(';')[0];
  return { url, origin: new URL(url).origin, first, cookie };
}

afterEach(async () => {
  await closeRemotePluginPreviews();
  warn.mockClear();
});

describe('remote plugin preview relay', () => {
  it('serves a same-origin host redirect at its final path, so relative assets resolve there', async () => {
    const host = createServer((req, res) => {
      if (req.url === '/game') return res.writeHead(302, { Location: '/game/?lang=zh#stage' }).end();
      if (req.url === '/game/?lang=zh') return res.writeHead(200, { 'Content-Type': 'text/html' })
        .end('<script src="app.js"></script>');
      if (req.url === '/game/app.js') return res.writeHead(200, { 'Content-Type': 'text/javascript' })
        .end('document.title = "Game";');
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => host.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(host.address() as { port: number }).port}/game`;
    const preview = new MobilePluginPreview(url, readMobilePreview);
    const ghost = { manifest: { preview: { hosts: ['127.0.0.1'] } } } as InstalledGhost;
    const { deps } = makeDeps({}, {
      invoke: async (_device, _channel, [raw]) => {
        const call = raw as Call;
        const result = call.actionId === 'preview:fetch' ? await preview.fetch(ghost, call.input, () => {}) : undefined;
        return { ok: true, result: { result } };
      },
    });
    try {
      const { origin, first, cookie } = await openWithCookie(deps, { ...target, url });
      const redirect = await get(String(first.headers.location), { cookie });
      expect(redirect.status).toBe(302);
      expect(redirect.headers.location).toBe(`${origin}/game/?lang=zh#stage`);
      const entry = await get(String(redirect.headers.location), { cookie });
      expect(entry.body).toContain('<script src="app.js">');
      const asset = await get(new URL('app.js', String(redirect.headers.location)).href, { cookie });
      expect(asset.status).toBe(200);
      expect(asset.body).toBe('document.title = "Game";');
    } finally {
      host.closeAllConnections();
      await new Promise<void>((resolve) => host.close(() => resolve()));
    }
  });

  it('accepts HTTP and HTTPS loopback preview targets with valid ids', () => {
    expect(parseRemotePluginPreviewTarget(target).url).toBe(target.url);
    for (const url of ['https://127.0.0.1:4310/', 'https://localhost.:4310/', 'https://[::1]:4310/'])
      expect(parseRemotePluginPreviewTarget({ ...target, url }).url).toBe(url);
    for (const url of ['https://example.com/', 'http://example.com/', 'http://user:pw@127.0.0.1/', 'file:///etc/passwd'])
      expect(() => parseRemotePluginPreviewTarget({ ...target, url })).toThrow('INVALID_PREVIEW_TARGET');
    expect(() => parseRemotePluginPreviewTarget({ ...target, pageId: 'bad id' })).toThrow('INVALID_PREVIEW_TARGET');
    const pluginId = pluginStoragePart(createPluginLogicalIdentity('a'.repeat(128), 'taptap-play'));
    expect(parseRemotePluginPreviewTarget({ ...target, pluginId }).pluginId).toBe(pluginId);
    expect(() => parseRemotePluginPreviewTarget({ ...target, pluginId: 'bad id' })).toThrow('INVALID_PREVIEW_TARGET');
  });

  it.each([['http', '80'], ['https', '443']])('rewrites only the complete %s preview authority', async (scheme, port) => {
    const remote = `${scheme}://localhost`;
    const links = [
      `${remote}:${port}/app.js`,
      `${remote}/app.js`,
    ];
    const relativeLinks = [`//localhost:${port}/app.js`, '//localhost/app.js'];
    const otherOrigins = [
      `${remote}:8080/app.js`,
      `${remote}.example.test/app.js`,
      `${scheme === 'https' ? 'http' : 'https'}://localhost/app.js`,
      '//localhost:8080/app.js',
      'https://example.test/path//localhost/app.js',
    ];
    const url = `${remote}/game`;
    const { deps } = makeDeps({
      [url]: { mime: 'application/json', body: JSON.stringify([...links, ...relativeLinks, ...otherOrigins]) },
    });
    const { origin, cookie } = await openWithCookie(deps, { ...target, url });
    expect(JSON.parse((await get(`${origin}/game`, { cookie })).body)).toEqual([
      ...[...links, ...relativeLinks].map(() => `${origin}/app.js`), ...otherOrigins,
    ]);
  });

  it('closes and acknowledges only the relay matching the canceled entry URL', async () => {
    const { deps, calls } = makeDeps({});
    const first = await openWithCookie(deps);
    const second = await openWithCookie(deps, { ...target, pageId: 'page-2', intentId: 'intent-2' });
    await closeRemotePluginPreview(first.url);
    await closeRemotePluginPreview(first.url);
    await expect(get(first.url)).rejects.toThrow();
    expect((await get(second.url)).status).toBe(302);
    expect(calls.filter((call) => call.actionId === 'intent:ack').map((call) => call.input.intentId)).toEqual(['intent-1']);
  });

  it('redirects to the entry, then serves chunked resources through preview:fetch with the local origin', async () => {
    const { deps, calls } = makeDeps({
      [`${REMOTE}/_mv/wall.html?ui=en`]: { mime: 'text/html', body: `<p>游戏预览</p><iframe src="${REMOTE}/_m/index.html"></iframe><script src="//127.0.0.1:4310/_m/app.js"></script>` },
      [`${REMOTE}/_m/app.js`]: { mime: 'text/javascript', body: 'console.log(1)' },
    });
    const { origin, first, cookie } = await openWithCookie(deps);
    expect(first.status).toBe(302);
    expect(first.headers.location).toBe(`${origin}/_mv/wall.html?ui=en`);
    const entry = await get(`${origin}/_mv/wall.html?ui=en`, { cookie, 'sec-fetch-dest': 'document' });
    expect(entry.status).toBe(200);
    expect(entry.body).toBe(`<p>游戏预览</p><iframe src="${origin}/_m/index.html"></iframe><script src="${origin}/_m/app.js"></script>`);
    expect(entry.headers['content-type']).toBe('text/html;charset=utf-8');
    expect(entry.headers['content-security-policy']).toBe(REMOTE_PLUGIN_PREVIEW_CSP);
    expect(REMOTE_PLUGIN_PREVIEW_CSP).toContain("connect-src 'self'");
    expect(REMOTE_PLUGIN_PREVIEW_CSP).toContain("frame-src 'self'");
    expect(REMOTE_PLUGIN_PREVIEW_CSP).toMatch(/script-src [^;]*'wasm-unsafe-eval'/);
    expect(REMOTE_PLUGIN_PREVIEW_CSP).not.toContain("'unsafe-eval'");
    const script = await get(`${origin}/_m/app.js`, { cookie });
    expect(script.body).toBe('console.log(1)');
    const fetches = calls.filter((call) => call.actionId === 'preview:fetch' && call.input.url === `${REMOTE}/_m/app.js`);
    expect(fetches.map((call) => call.input.offset)).toEqual([0, 4, 8, 12]);
    expect(fetches.slice(1).every((call) => call.input.revision === 'rev-1')).toBe(true);
    expect(fetches.every((call) => call.input.pageId === 'page-1' && call.input.intentId === 'intent-1')).toBe(true);
  });

  it('leaves bytes and content type intact when text cannot be decoded as UTF-8', async () => {
    const body = Buffer.from([0x63, 0x61, 0x66, 0xe9]);
    const { deps } = makeDeps({ [target.url]: { mime: 'text/html', body } });
    const { origin, cookie } = await openWithCookie(deps);
    const entry = await get(`${origin}/_mv/wall.html?ui=en`, { cookie, 'sec-fetch-dest': 'document' });
    expect(entry.headers['content-type']).toBe('text/html');
    expect(entry.bytes).toEqual(body);
  });

  it('keeps a hash route in browser navigation and fetches the entry by path and query', async () => {
    const { deps, calls } = makeDeps({
      [target.url]: { mime: 'text/html', body: 'play' },
    });
    const { url } = await openRemotePluginPreview(deps, { ...target, url: target.url + '#/game' });
    const first = await get(url);
    const cookie = String((first.headers['set-cookie'] as string[])[0]).split(';')[0];
    const location = new URL(String(first.headers.location));
    expect(location.origin).toBe(new URL(url).origin);
    expect(location.hash).toBe('#/game');
    expect((await get(location.href, { cookie, 'sec-fetch-dest': 'document' })).body).toBe('play');
    expect(calls.filter(({ actionId }) => actionId === 'preview:fetch').map(({ input }) => input.url)).toEqual([target.url]);
  });

  it('refuses requests without the preview cookie or from another site', async () => {
    const { deps } = makeDeps({ [`${REMOTE}/_m/a.js`]: { mime: 'text/javascript', body: '1' } });
    const { origin, cookie } = await openWithCookie(deps);
    expect((await get(`${origin}/_m/a.js`)).status).toBe(403);
    expect((await get(`${origin}/_m/a.js`, { cookie, 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await get(`${origin}/_m/a.js`, { cookie, origin: 'http://evil.test' })).status).toBe(403);
  });

  it('shows the expired page when the remote plugin page is gone', async () => {
    const { deps } = makeDeps({});
    const { origin, cookie } = await openWithCookie(deps);
    const page = await get(`${origin}/_mv/wall.html?ui=en`, { cookie, 'sec-fetch-dest': 'document' });
    expect(page.status).toBe(410);
    expect(page.body).toContain('Expired');
    expect(page.body).toContain('Click again');
    expect((await get(`${origin}/_m/x.png`, { cookie, 'sec-fetch-dest': 'image' })).body).toBe('');
  });

  it('relays one resource past the former file limit', async () => {
    const bytes = new Uint8Array(9 * 1024 * 1024).fill(7);
    const preview = new MobilePluginPreview(target.url, async () => ({ status: 200, mime: 'model/gltf-binary', bytes }));
    const ghost = { manifest: { preview: { hosts: ['127.0.0.1'] } } } as InstalledGhost;
    const { deps } = makeDeps({}, {
      invoke: async (_device, _channel, [raw]) => {
        const call = raw as Call;
        const result = call.actionId === 'preview:fetch' ? await preview.fetch(ghost, call.input, () => {}) : undefined;
        return { ok: true, result: { result } };
      },
    });
    const { origin, cookie } = await openWithCookie(deps);
    const model = await get(`${origin}/_m/scene.glb`, { cookie });
    expect(model.status).toBe(200);
    expect(model.bytes.equals(bytes)).toBe(true);
  });

  it('retries transient remote failures', async () => {
    let failures = 2;
    const base = makeDeps({ [`${REMOTE}/_m/a.js`]: { mime: 'text/javascript', body: 'ok' } });
    const invoke = base.deps.invoke;
    base.deps.invoke = vi.fn(async (...args: Parameters<RemotePluginPreviewDeps['invoke']>) => {
      if ((args[2][0] as Call).actionId === 'preview:fetch' && failures-- > 0)
        return { ok: false as const, error: { code: 'IPC_ERROR', message: '[INTERNAL] remote resource provider failed' } };
      return invoke(...args);
    });
    const { origin, cookie } = await openWithCookie(base.deps);
    const script = await get(`${origin}/_m/a.js`, { cookie });
    expect(script.status).toBe(200);
    expect(script.body).toBe('ok');
  });

  it('records controlled diagnostics once per read failure without exposing response data', async () => {
    const { deps } = makeDeps({}, {
      invoke: vi.fn()
        .mockResolvedValueOnce({ ok: true, result: { result: { mime: 'private-preview-data' } } })
        .mockResolvedValueOnce({ ok: true, result: { result: { mime: 'private-preview-data' } } })
        .mockRejectedValueOnce(new Error('private-preview-data')),
    });
    const { origin, cookie } = await openWithCookie(deps);
    for (let i = 0; i < 3; i++) {
      const reply = await get(`${origin}/_m/a.js`, { cookie });
      expect(reply.status).toBe(502);
      expect(reply.body).toBe('');
    }
    expect(warn.mock.calls).toEqual([
      ['resource read failed', { stage: 'preview:fetch', code: 'INVALID_PREVIEW_RESPONSE' }],
      ['resource read failed', { stage: 'preview:fetch', code: 'PREVIEW_FAILED' }],
    ]);
  });

  it('acknowledges the previous intent when the same interaction opens a new preview', async () => {
    const { deps, calls } = makeDeps({});
    const first = await openRemotePluginPreview(deps, target);
    await openRemotePluginPreview(deps, { ...target, intentId: 'intent-2' });
    expect(calls).toContainEqual({ actionId: 'intent:ack', input: { pageId: 'page-1', intentId: 'intent-1' } });
    await expect(get(first.url)).rejects.toThrow();
  });

  it('keeps both previews when the same plugin opens them from different interactions', async () => {
    const { deps, calls } = makeDeps({});
    const first = await openRemotePluginPreview(deps, target);
    const second = await openRemotePluginPreview(deps, { ...target, pageId: 'page-2', intentId: 'intent-2' });
    expect((await get(first.url)).status).toBe(302);
    expect((await get(second.url)).status).toBe(302);
    expect(calls.filter(({ actionId }) => actionId === 'intent:ack')).toEqual([]);
  });

  it('keeps one service when multiple opens replace a preview and releases every intent', async () => {
    const { deps, calls } = makeDeps({});
    const first = await openRemotePluginPreview(deps, target);
    const [middle, last] = await Promise.all([
      openRemotePluginPreview(deps, { ...target, intentId: 'intent-2' }),
      openRemotePluginPreview(deps, { ...target, intentId: 'intent-3' }),
    ]);
    await expect(get(first.url)).rejects.toThrow();
    await expect(get(middle.url)).rejects.toThrow();
    expect((await get(last.url)).status).toBe(302);
    await closeRemotePluginPreviews();
    await expect(get(last.url)).rejects.toThrow();
    expect(calls.filter(({ actionId }) => actionId === 'intent:ack').map(({ input }) => input.intentId))
      .toEqual(['intent-1', 'intent-2', 'intent-3']);
  });

  it('keeps the global service limit when different plugins open together', async () => {
    const { deps } = makeDeps({});
    const [oldest, ...active] = await Promise.all(Array.from({ length: 5 }, (_, index) =>
      openRemotePluginPreview(deps, { ...target, pluginId: `plugin-${index}` })));
    await expect(get(oldest.url)).rejects.toThrow();
    await expect(Promise.all(active.map(async ({ url }) => (await get(url)).status))).resolves.toEqual([302, 302, 302, 302]);
  });

  it('logs a throttled, controlled diagnostic if the local listener fails to start', async () => {
    const listen = vi.spyOn(Server.prototype, 'listen');
    function rejectListen(this: Server) {
      queueMicrotask(() => this.emit('error', new Error('private-preview-data')));
      return this;
    }
    listen.mockImplementationOnce(rejectListen).mockImplementationOnce(rejectListen);
    try {
      const { deps } = makeDeps({});
      await expect(openRemotePluginPreview(deps, target)).rejects.toThrow('PREVIEW_LISTEN_FAILED');
      await expect(openRemotePluginPreview(deps, target)).rejects.toThrow('PREVIEW_LISTEN_FAILED');
      expect(warn.mock.calls).toEqual([['preview open failed', { stage: 'listen', code: 'PREVIEW_LISTEN_FAILED' }]]);
      const { url } = await openRemotePluginPreview(deps, target);
      expect((await get(url)).status).toBe(302);
    } finally {
      listen.mockRestore();
    }
  });

  it('stops serving after the signed-in account changes', async () => {
    const { deps, setOwner } = makeDeps({ [`${REMOTE}/_m/a.js`]: { mime: 'text/javascript', body: '1' } });
    const { origin, cookie } = await openWithCookie(deps);
    setOwner('owner-2');
    expect((await get(`${origin}/_m/a.js`, { cookie })).status).toBe(410);
  });
});

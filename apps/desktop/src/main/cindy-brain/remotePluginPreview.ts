import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { MIMEType } from 'node:util';
import {
  PLUGIN_COLLECTION,
  PLUGIN_PAGE_PRIMITIVE,
  REMOTE_RESOURCE_INVOKE_CHANNEL,
  REMOTE_RESOURCE_PROTOCOL_VERSION,
  type PluginPageFetchResult,
} from '@cindy/device-link';
import {
  classifyRemotePluginPreviewUrl,
  type RemotePluginPreviewTarget,
} from '../../shared/remotePluginPreview.js';
import { createLogger } from '../logger.js';
import { isGhostInstanceId } from '../../shared/pluginIdentity.js';

const log = createLogger('remote-plugin-preview');

export const REMOTE_PLUGIN_PREVIEW_CSP = [
  "default-src 'none'",
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "font-src 'self' data:",
  "style-src 'self' 'unsafe-inline' data:",
  "script-src 'self' 'unsafe-inline' blob:",
  "worker-src 'self' blob:",
  "connect-src 'self' data: blob:",
  "frame-src 'self'",
  "child-src 'self'",
  "form-action 'none'",
  "base-uri 'self'",
  "object-src 'none'",
  "webrtc 'block'",
].join('; ');

const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_RESOURCE_BYTES = 8 * 1024 * 1024;
const MAX_CONCURRENT_READS = 3;
const IDLE_CLOSE_MS = 30 * 60 * 1000;
const MAX_LIFETIME_MS = 2 * 60 * 60 * 1000;
const MAX_PREVIEWS = 4;
const BUSY_RETRIES = 4;
const OPEN_FAILURE_LOG_INTERVAL_MS = 60_000;
const TEXT_MIME = /^(text\/|application\/(javascript|json|xml|xhtml\+xml)|image\/svg\+xml)/i;

type InvokeResult = { ok: true; result: unknown } | { ok: false; error?: { code: string; message?: string } };

export interface RemotePluginPreviewDeps {
  owner(): string | null;
  assertTarget(deviceId: string): void;
  invoke(deviceId: string, channel: string, args: unknown[]): Promise<InvokeResult>;
  expiredPage(): { title: string; body: string };
  now?(): number;
  wait?(ms: number): Promise<void>;
}

const previews = new Map<string, { url: string; close: () => Promise<void> }>();
let previewLifecycleTail = Promise.resolve();
const openFailureStages = new Map([
  ['INVALID_PREVIEW_TARGET', 'validate'],
  ['PREVIEW_UNAVAILABLE', 'authorize'],
  ['PREVIEW_CLOSED', 'authorize'],
  ['PREVIEW_LISTEN_FAILED', 'listen'],
]);
const lastOpenFailure = new Map<string, number>();

function runPreviewLifecycle<T>(work: () => Promise<T>): Promise<T> {
  const result = previewLifecycleTail.then(work);
  previewLifecycleTail = result.then(() => undefined, () => undefined);
  return result;
}

function logOpenFailure(error: unknown): void {
  const message = error instanceof Error ? error.message : '';
  const stage = openFailureStages.get(message);
  const code = stage ? message : 'PREVIEW_OPEN_FAILED';
  const now = Date.now();
  if (now - (lastOpenFailure.get(code) ?? -Infinity) < OPEN_FAILURE_LOG_INTERVAL_MS) return;
  lastOpenFailure.set(code, now);
  log.warn('preview open failed', { stage: stage ?? 'open', code });
}

export function parseRemotePluginPreviewTarget(raw: unknown): RemotePluginPreviewTarget {
  const value = raw as Partial<RemotePluginPreviewTarget> | null;
  if (
    !value ||
    typeof value !== 'object' ||
    ![value.deviceId, value.pageId, value.intentId].every((id) => typeof id === 'string' && ID_RE.test(id)) ||
    !isGhostInstanceId(value.pluginId) ||
    classifyRemotePluginPreviewUrl(value.url) !== 'loopback'
  )
    throw new Error('INVALID_PREVIEW_TARGET');
  return {
    deviceId: value.deviceId!,
    pluginId: value.pluginId!,
    pageId: value.pageId!,
    intentId: value.intentId!,
    url: new URL(value.url!).href,
  };
}

function pluginInvoke(deps: RemotePluginPreviewDeps, target: RemotePluginPreviewTarget, actionId: string, input: Record<string, unknown>) {
  return deps.invoke(target.deviceId, REMOTE_RESOURCE_INVOKE_CHANNEL, [{
    client: { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: [PLUGIN_PAGE_PRIMITIVE] },
    collectionId: PLUGIN_COLLECTION,
    resourceRef: { collectionId: PLUGIN_COLLECTION, kind: 'plugin', id: target.pluginId },
    actionId,
    input: { pageId: target.pageId, intentId: target.intentId, ...input },
  }]);
}

function parseFetchResult(raw: unknown): PluginPageFetchResult {
  const value = raw as PluginPageFetchResult | null;
  if (
    !value ||
    typeof value.base64 !== 'string' ||
    typeof value.mime !== 'string' ||
    value.mime.length > 128 ||
    /[\r\n]/.test(value.mime) ||
    !Number.isInteger(value.status) ||
    value.status < 200 ||
    value.status > 599 ||
    typeof value.revision !== 'string' ||
    (value.nextOffset !== undefined && !Number.isSafeInteger(value.nextOffset))
  )
    throw new Error('INVALID_PREVIEW_RESPONSE');
  return value;
}

export async function readRemotePluginPreviewResource(
  deps: RemotePluginPreviewDeps,
  target: RemotePluginPreviewTarget,
  url: string,
  assertCurrent: () => void,
): Promise<{ status: number; mime: string; bytes: Buffer; redirectPath?: string }> {
  const wait = deps.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const parts: Buffer[] = [];
  let offset = 0;
  let size = 0;
  let revision: string | undefined;
  let mime = '';
  let status = 200;
  for (let busy = 0; ;) {
    assertCurrent();
    const reply = await pluginInvoke(deps, target, 'preview:fetch', { url, offset, ...(revision ? { revision } : {}) });
    assertCurrent();
    if (!reply.ok) {
      const code = reply.error?.code === 'IPC_ERROR'
        ? /^\[([A-Z_]+)\]/.exec(reply.error.message ?? '')?.[1]
        : reply.error?.code;
      if (code === 'INTERNAL' && busy < BUSY_RETRIES) {
        busy++;
        await wait(150 * busy);
        continue;
      }
      throw new Error(code === 'NOT_FOUND' || code === 'PRECONDITION_FAILED' ? 'PREVIEW_UNAVAILABLE' : 'PREVIEW_FAILED');
    }
    const chunk = parseFetchResult((reply.result as { result?: unknown } | undefined)?.result);
    if (offset === 0 && chunk.redirectedUrl !== undefined) {
      const source = new URL(url);
      const destination = typeof chunk.redirectedUrl === 'string' && chunk.redirectedUrl.length <= 4096
        ? URL.parse(chunk.redirectedUrl)
        : null;
      if (!destination || destination.origin !== source.origin || destination.username || destination.password)
        throw new Error('INVALID_PREVIEW_RESPONSE');
      if (destination.pathname !== source.pathname || destination.search !== source.search) {
        return { status: 302, mime: '', bytes: Buffer.alloc(0), redirectPath: destination.href.slice(destination.origin.length) };
      }
    }
    if (revision && chunk.revision !== revision) throw new Error('PREVIEW_CHANGED');
    revision = chunk.revision;
    mime = chunk.mime;
    status = chunk.status;
    const bytes = Buffer.from(chunk.base64, 'base64');
    size += bytes.length;
    if (size > MAX_RESOURCE_BYTES) throw new Error('PREVIEW_TOO_LARGE');
    parts.push(bytes);
    if (chunk.nextOffset === undefined) break;
    if (!bytes.length || chunk.nextOffset !== offset + bytes.length) throw new Error('INVALID_PREVIEW_RESPONSE');
    offset = chunk.nextOffset;
  }
  return { status, mime, bytes: Buffer.concat(parts) };
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function expiredHtml(page: { title: string; body: string }): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>${escapeHtml(page.title)}</title><style>
    body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;font-size:14px;line-height:1.5;color:CanvasText;background:Canvas}
    main{max-width:320px;padding:24px;text-align:center}
    h1{font-size:15px;font-weight:600;margin:0 0 6px}
    p{margin:0;opacity:.68}
  </style></head><body><main><h1>${escapeHtml(page.title)}</h1><p>${escapeHtml(page.body)}</p></main></body></html>`;
}

function createLimiter(limit: number) {
  let active = 0;
  const queue: Array<() => void> = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (active >= limit) await new Promise<void>((resolve) => queue.push(resolve));
    active++;
    try {
      return await work();
    } finally {
      active--;
      queue.shift()?.();
    }
  };
}

export async function openRemotePluginPreview(
  deps: RemotePluginPreviewDeps,
  raw: unknown,
): Promise<{ ok: true; url: string }> {
  try {
    const target = parseRemotePluginPreviewTarget(raw);
    const owner = deps.owner();
    if (!owner) throw new Error('PREVIEW_UNAVAILABLE');
    return await runPreviewLifecycle(() => startRemotePluginPreview(deps, target, owner));
  } catch (error) {
    logOpenFailure(error);
    throw error;
  }
}

async function startRemotePluginPreview(
  deps: RemotePluginPreviewDeps,
  target: RemotePluginPreviewTarget,
  owner: string,
): Promise<{ ok: true; url: string }> {
  const assertOwnerAndTarget = () => {
    if (deps.owner() !== owner) throw new Error('PREVIEW_CLOSED');
    deps.assertTarget(target.deviceId);
  };
  assertOwnerAndTarget();
  const key = JSON.stringify([target.deviceId, target.pluginId, target.pageId]);
  await previews.get(key)?.close();
  while (previews.size >= MAX_PREVIEWS) await previews.values().next().value?.close();
  assertOwnerAndTarget();
  const now = deps.now ?? Date.now;
  const remote = new URL(target.url);
  const escapedHost = remote.hostname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const remoteAuthority = new RegExp(
    '(?<![\\w.+:/-])(?:[a-z][a-z0-9+.-]*:)?//' + escapedHost + '(?::[0-9]+)?(?=$|[/?#\\s"\'<>\\x60)])', 'gi',
  );
  const token = randomBytes(24).toString('hex');
  const cookieName = `cindy_plugin_preview_${token.slice(0, 16)}`;
  const limit = createLimiter(MAX_CONCURRENT_READS);
  const reportedReadFailures = new Set<string>();
  const openedAt = now();
  let lastUsed = openedAt;
  let closed = false;
  let origin = '';
  let sweep: ReturnType<typeof setInterval> | undefined;
  let closing: Promise<void> | undefined;
  const current = () => !closed && deps.owner() === owner && now() - openedAt < MAX_LIFETIME_MS;
  const assertCurrent = () => {
    if (!current()) throw new Error('PREVIEW_CLOSED');
    deps.assertTarget(target.deviceId);
  };
  const close = () => closing ??= closePreview();
  const closePreview = async (acknowledge = true) => {
    closed = true;
    clearInterval(sweep);
    if (server.listening) {
      const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await stopped;
    }
    if (previews.get(key)?.close === close) previews.delete(key);
    if (acknowledge && deps.owner() === owner)
      void pluginInvoke(deps, target, 'intent:ack', {}).catch(() => undefined);
  };
  const server = createServer((req, res) => {
    res.setHeader('Content-Security-Policy', REMOTE_PLUGIN_PREVIEW_CSP);
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), display-capture=()');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const deny = (status: number) => {
      res.writeHead(status);
      res.end();
    };
    const navigation = ['document', 'iframe', 'frame'].includes(String(req.headers['sec-fetch-dest'] ?? ''));
    const expired = () => {
      if (!navigation) return deny(410);
      res.writeHead(410, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(req.method === 'HEAD' ? undefined : expiredHtml(deps.expiredPage()));
    };
    if (req.headers.host !== origin.slice('http://'.length)) return deny(403);
    if (req.method !== 'GET' && req.method !== 'HEAD') return deny(405);
    if (
      (req.headers.origin && req.headers.origin !== origin) ||
      (req.headers['sec-fetch-site'] && !['none', 'same-origin'].includes(String(req.headers['sec-fetch-site'])))
    )
      return deny(403);
    let url: URL;
    try {
      url = new URL(req.url ?? '/', origin);
    } catch {
      return deny(400);
    }
    if (url.pathname === `/${token}/`) {
      if (!current()) return expired();
      res.setHeader('Set-Cookie', `${cookieName}=1; HttpOnly; SameSite=Strict; Path=/`);
      res.writeHead(302, { Location: origin + remote.pathname + remote.search + remote.hash });
      res.end();
      return;
    }
    if (!(req.headers.cookie ?? '').split(';').some((c) => c.trim() === `${cookieName}=1`)) return deny(403);
    if (req.headers.referer) {
      try {
        if (new URL(req.headers.referer).origin !== origin) return deny(403);
      } catch {
        return deny(403);
      }
    }
    if (!current()) return expired();
    lastUsed = now();
    const source = remote.origin + url.pathname + url.search;
    void limit(() => readRemotePluginPreviewResource(deps, target, source, assertCurrent))
      .then(({ status, mime, bytes, redirectPath }) => {
        if (res.destroyed) return;
        if (redirectPath) {
          res.writeHead(status, { Location: origin + redirectPath });
          res.end();
          return;
        }
        let body = bytes;
        let contentType = mime || 'application/octet-stream';
        if (TEXT_MIME.test(mime)) {
          try {
            const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
            const decodedType = new MIMEType(mime);
            decodedType.params.set('charset', 'utf-8');
            const rewritten = text.replace(remoteAuthority, (authority) =>
              URL.parse(authority, remote)?.origin === remote.origin ? origin : authority);
            body = Buffer.from(rewritten, 'utf8');
            contentType = decodedType.toString();
          } catch {
          }
        }
        res.writeHead(status, { 'Content-Type': contentType, 'Content-Length': body.length });
        res.end(req.method === 'HEAD' ? undefined : body);
      })
      .catch((error: unknown) => {
        if (res.destroyed) return;
        const message = error instanceof Error ? error.message : '';
        if (message === 'PREVIEW_TOO_LARGE') return deny(413);
        if (!current() || message === 'PREVIEW_UNAVAILABLE' || message === 'PREVIEW_CLOSED') return expired();
        const code = message === 'INVALID_PREVIEW_RESPONSE' || message === 'PREVIEW_CHANGED' ? message : 'PREVIEW_FAILED';
        if (!reportedReadFailures.has(code)) {
          reportedReadFailures.add(code);
          log.warn('resource read failed', { stage: 'preview:fetch', code });
        }
        deny(502);
      });
  });
  let listening = false;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    listening = true;
    server.unref();
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    assertCurrent();
    const url = `${origin}/${token}/`;
    previews.set(key, { url, close });
    sweep = setInterval(() => {
      if (!current() || now() - lastUsed > IDLE_CLOSE_MS) void close();
    }, 60_000);
    sweep.unref?.();
    return { ok: true, url };
  } catch (error) {
    await closePreview(false);
    throw listening ? error : new Error('PREVIEW_LISTEN_FAILED');
  }
}

export function closeRemotePluginPreview(url: string): Promise<void> {
  return runPreviewLifecycle(async () => {
    const preview = [...previews.values()].find((entry) => entry.url === url);
    await preview?.close();
  });
}

export function closeRemotePluginPreviews(): Promise<void> {
  return runPreviewLifecycle(async () => {
    await Promise.allSettled([...previews.values()].map((preview) => preview.close()));
  });
}

import { confirmsMcpAppViewGone, isMcpAppOpenRejectedBeforeAllocation, McpAppWindowLimitError } from '@cindy/maker-shared/mcp-app-controller';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { isSharedTaskPeer } from '@cindy/device-link';
import { MCP_APP_FILE_BLOCK_BYTES, MCP_APP_FILE_MAX_BYTES, MCP_APP_VIEW_PACKAGE_MAX_BYTES, mcpAppFileMimeType, mcpAppFileUrlPrefix, rewriteMcpAppFileUrls } from '@cindy/maker-shared/mcp-apps';
import { MCP_APP_CINDY_LINKS, McpAppSdkCache } from '../../shared/mcpApps.js';
import type { McpAppDocument, McpAppSandboxView } from '../../shared/mcpApps.js';
import { isMcpAppLinkAuthorizationCurrent } from '../../shared/mcpApps.js';
import { MCP_APPS_MAX_BYTES, MCP_APPS_MAX_REMOTE_BYTES, safeAppLink } from './protocol.js';
import { mcpAppOperationSchema } from './operations.js';
import { assertMcpAppCarrierLive, assertMcpAppDocumentCaller, mountRemoteAppDocument, unmountRemoteAppDocument, type McpAppDisplayOptions } from './sandboxProtocol.js';
import type { openMcpAppCindyLink, parseMcpAppCindyLink } from './cindyLinks.js';
import { RemoteViewPackageCache } from './remoteViewPackage.js';
import { assetPrefix, createPageAssets } from './pluginAssets.js';
import { isMcpAppHostBusy } from './ipcFailure.js';

const id = z.string().min(1).max(256);
const fileBlockSchema = z.object({
  offset: z.number().int().nonnegative(),
  size: z.number().int().nonnegative().max(MCP_APP_FILE_MAX_BYTES),
  mimeType: z.string().max(128),
  data: z.string().max(Math.ceil(MCP_APP_FILE_BLOCK_BYTES / 3) * 4),
});
const assetSchema = z.object({ data: z.string() });
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const createDocumentSchema = (host: boolean) => z.object({
  sdkRef: z.string().regex(/^[a-f0-9]{64}$/).optional().catch('invalid'),
  htmlRef: z.string().regex(/^[a-f0-9]{64}$/).optional().catch('invalid'),
  sdk: z.object({
    source: z.string().max(MCP_APPS_MAX_BYTES),
    addons: z.object({
      'cindy/view-state': z.object({
        source: z.string().max(16 * 1024), reactSource: z.string().max(16 * 1024),
      }).optional(),
      ...(host ? {
        'cindy/composer-attachment': z.object({ source: z.string().min(1).max(16 * 1024) }).optional().catch(undefined),
      } : {}),
    }).optional().catch(undefined),
  }).optional().catch(undefined),
  viewId: id, html: z.string(), csp: z.string(), prefersBorder: z.boolean(),
  viewPackage: z.object({ format: z.literal('tar+gzip'), ticket: id, entry: id,
    size: z.number().int().min(1).max(MCP_APP_VIEW_PACKAGE_MAX_BYTES), sha256: digest, installSha256: digest }).strict().optional(),
  readyWhen: z.literal('document-load').optional().catch(undefined),
  files: z.literal(1).optional().catch(undefined),
  assetEntry: z.string().startsWith(assetPrefix).max(1024).optional(),
  policy: z.object({
    connectDomains: z.array(z.string()).optional(), resourceDomains: z.array(z.string()).optional(),
    frameDomains: z.array(z.string()).optional(), baseUriDomains: z.array(z.string()).optional(),
  }).optional(),
});
interface RemoteInvokeOptions {
  noResultCache?: boolean;
  requestTimeoutMs?: number;
  cancelBeforeWrite?: AbortSignal;
  queuedAt?: number;
}
interface RemoteViewDeps {
  host?: true;
  released?(owner: object, caller: string, peer: string | undefined, window?: 'mounted' | 'pending'): void;
  owner(): object | null | undefined;
  closeEpoch(deviceId: string): number;
  invoke(deviceId: string, sessionId: string | null, input: Record<string, unknown>, preSend: () => void, options?: RemoteInvokeOptions, caller?: string): Promise<unknown>;
  viewPackages?: {
    prepare(deviceId: string, preSend: () => void): Promise<boolean>;
    readable(deviceId: string): boolean;
    onClose(deviceId: string, listener: () => void): () => void;
  };
  openLink(url: string): Promise<void>;
  cindyLinks?: { parse: typeof parseMcpAppCindyLink; open: typeof openMcpAppCindyLink };
}
interface Opening {
  owner: object; caller: string; deviceId: string; sessionId: string | null; openId?: string;
  remoteOpenId: string; cancelled: boolean; closeEpoch: number;
  packageAbort: AbortController;
}
interface RemoteView extends Opening {
  localId: string; remoteId: string; links: Map<string, string>; linkEpoch: number; closing?: Promise<void>;
  stopPackageWatch?: () => void;
  files?: true;
  sending?: Promise<unknown>;
}

const hostDocumentSchema = createDocumentSchema(true);
const remoteDocumentSchema = createDocumentSchema(false);

export class RemoteMcpAppViews {
  private readonly sdkCache = new McpAppSdkCache(text => createHash('sha256').update(text).digest('hex'));
  private readonly packageCache = new RemoteViewPackageCache();
  private readonly opening = new Set<Opening>();
  private readonly views = new Map<string, RemoteView>();
  constructor(private readonly deps: RemoteViewDeps) {}

  private get maxBytes(): number {
    return this.deps.host ? 4 * MCP_APPS_MAX_BYTES : MCP_APPS_MAX_REMOTE_BYTES;
  }

  private assertLink(entry: Opening): void {
    if (this.deps.closeEpoch(entry.deviceId) !== entry.closeEpoch) throw new Error('MCP_APP_LINK_CLOSED');
  }

  private async call(entry: Opening, input: Record<string, unknown>, assertCurrent = () => {}, options?: RemoteInvokeOptions): Promise<unknown> {
    const preSend = () => {
      if (this.deps.owner() !== entry.owner) throw new Error('MCP_APP_OWNER_CHANGED');
      this.assertLink(entry);
      assertCurrent();
    };
    preSend();
    const from = this.deps.host ? [entry.caller] as const : [] as const;
    if (input.op === 'open' || input.op === 'open-session' || input.op === 'poll' || input.op === 'file-read')
      return this.deps.invoke(entry.deviceId, entry.sessionId, input, preSend, { noResultCache: true }, ...from);
    return this.deps.invoke(entry.deviceId, entry.sessionId, input, preSend, options, ...from);
  }
  localId(caller: string, remoteId: unknown): string | undefined {
    return [...this.views.values()].find(view => view.caller === caller && view.remoteId === remoteId && !view.closing)?.localId;
  }
  private assertView(view: RemoteView): void {
    this.assertLink(view);
    if (this.views.get(view.localId) !== view || this.deps.owner() !== view.owner)
      throw new Error('MCP_APP_VIEW_UNAVAILABLE');
    assertMcpAppDocumentCaller(view.localId, view.caller);
  }
  private async forward(view: RemoteView, input: Record<string, unknown>, assertDisplayCurrent?: () => void, options?: RemoteInvokeOptions): Promise<unknown> {
    this.assertView(view);
    try { return await this.call(view, { ...input, viewId: view.remoteId }, () => {
      this.assertView(view);
      assertDisplayCurrent?.();
    }, options); }
    catch (error) {
      if (view.stopPackageWatch && /\b(?:ACCESS_REVOKED|PERMISSION_DENIED|MCP_PLUGIN_UNAVAILABLE|MCP_APP_(?:VIEW_UNAVAILABLE|SERVER_CHANGED|CARD_UNAVAILABLE|DOCUMENT_CHANGED))\b/.test(String(error)) &&
          this.views.get(view.localId) === view) unmountRemoteAppDocument(view.localId, view.caller);
      throw error;
    }
  }
  private deliver(view: RemoteView, input: Record<string, unknown>, assertDisplayCurrent: () => void): Promise<unknown> {
    const queuedAt = Date.now();
    const { linkEpoch } = view;
    const send = () => this.forward(view, input, () => {
      assertDisplayCurrent();
      if (view.linkEpoch !== linkEpoch) throw new Error('MCP_APP_DOCUMENT_CHANGED');
    }, { queuedAt });
    const sent = view.sending ? view.sending.then(send, send) : send();
    view.sending = sent;
    return sent.catch(error => {
      if (view.linkEpoch !== linkEpoch) return {};
      if (!isMcpAppHostBusy(error)) throw error;
      const { id, method } = input.message as { id?: unknown; method?: unknown };
      return id === undefined || method === undefined ? {}
        : { reply: { jsonrpc: '2.0', id, error: { code: -32000, message: 'MCP_APP_HOST_BUSY' } } };
    });
  }
  private async poll(view: RemoteView, input: Record<string, unknown>, assertDisplayCurrent?: () => void): Promise<unknown> {
    let failedAt: number | undefined;
    let delay = 500;
    while (true) {
      try { return await this.forward(view, input, assertDisplayCurrent); }
      catch (error) {
        this.assertView(view);
        failedAt ??= Date.now();
        if (view.closing || /MCP_APP_|MCP_PLUGIN_UNAVAILABLE|CHANNEL_NOT_ALLOWED|NOT_FOUND|ACCESS_REVOKED|PERMISSION_DENIED/.test(String(error)) ||
            Date.now() - failedAt >= 30_000) throw error;
        await new Promise((resolve) => setTimeout(resolve, delay));
        delay = Math.min(5_000, delay * 2);
      }
    }
  }

  async control(caller: string, deviceId: unknown, sessionId: string | null, raw: unknown, allocated?: (limit?: 'pending') => void, display?: McpAppDisplayOptions): Promise<unknown> {
    if (!id.safeParse(deviceId).success || !(sessionId === null ? this.deps.host : id.safeParse(sessionId).success) ||
        !raw || Buffer.byteLength(JSON.stringify(raw)) > MCP_APPS_MAX_BYTES)
      throw new Error('MCP_APP_INVALID_REQUEST');
    const device = deviceId as string;
    const rawOperation = raw as Record<string, unknown>;
    const { deviceId: _device, ...stripped } = rawOperation;
    const operation = this.deps.host && rawOperation.op === 'open-resource' ? rawOperation : stripped;
    const parsed = mcpAppOperationSchema.safeParse(operation);
    if (!parsed.success) throw new Error('MCP_APP_INVALID_REQUEST');
    const input = parsed.data;
    if (isSharedTaskPeer(device) && ['open', 'open-resource'].includes(input.op)) throw new Error('MCP_APP_OWNER_ONLY');
    if (input.op === 'open' || input.op === 'open-session' || (input.op === 'open-resource' && this.deps.host))
      return this.open(caller, device, sessionId, input, allocated, display);
    if (input.op === 'cancel-open') {
      await Promise.all([...this.opening].filter((entry) => entry.caller === caller &&
        entry.deviceId === device && entry.sessionId === sessionId && entry.openId === input.openId &&
        entry.owner === this.deps.owner()).map((entry) => this.cancel(entry)));
      return {};
    }
    if (!['context', 'display-mode', 'teardown', ...(this.deps.host ? ['suspend', 'resume', 'wait-for-retention-release'] : [])].includes(input.op))
      throw new Error('MCP_APP_FRAME_REQUIRED');
    const view = 'viewId' in input ? this.views.get(input.viewId) : undefined;
    if (!view || view.caller !== caller || view.deviceId !== device || view.sessionId !== sessionId)
      throw new Error('MCP_APP_VIEW_UNAVAILABLE');
    this.assertView(view);
    if (input.op === 'teardown') {
      await this.close(view, this.deps.host ? { alreadyNotified: input.alreadyNotified, retentionRelease: input.retentionRelease } : {});
      return {};
    }
    if (view.closing) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
    const result = await this.forward(view, input);
    this.assertView(view);
    return result;
  }

  private async open(
    caller: string, deviceId: string, sessionId: string | null,
    input: Extract<z.infer<typeof mcpAppOperationSchema>, { op: 'open' | 'open-session' | 'open-resource' }>,
    allocated?: (limit?: 'pending') => void, display?: McpAppDisplayOptions,
  ): Promise<McpAppSandboxView> {
    const owner = this.deps.owner();
    if (!owner) throw new Error('MCP_APP_OWNER_UNAVAILABLE');
    const count = [...this.opening, ...this.views.values()].filter((entry) => entry.caller === caller && entry.owner === owner).length;
    if (count >= 16) throw new McpAppWindowLimitError('pending');
    const entry: Opening = { owner, caller, deviceId, sessionId, openId: input.openId,
      remoteOpenId: (this.deps.host && input.openId) || randomUUID(), cancelled: false, closeEpoch: this.deps.closeEpoch(deviceId), packageAbort: new AbortController() };
    this.opening.add(entry);
    allocated?.('pending');
    let remoteId: string | undefined;
    let releasedRemote = false;
    let mounted: RemoteView | undefined;
    let stopPackageWatch: (() => void) | undefined;
    try {
      const assertCurrent = () => {
        this.assertLink(entry);
        if (entry.cancelled || this.deps.owner() !== owner) throw new Error('MCP_APP_OPEN_CANCELLED');
        entry.packageAbort.signal.throwIfAborted();
        if (display?.carrier) assertMcpAppCarrierLive(display.carrier);
      };
      const packages = this.deps.viewPackages;
      const usePackage = packages && !isSharedTaskPeer(deviceId) && await packages.prepare(deviceId, assertCurrent);
      if (usePackage) stopPackageWatch = packages.onClose(deviceId, () => {
        entry.packageAbort.abort(new Error('MCP_APP_LINK_CLOSED'));
        if (mounted && this.views.get(mounted.localId) === mounted)
          unmountRemoteAppDocument(mounted.localId, caller);
      });
      const context = { ...input.context, [MCP_APP_CINDY_LINKS]: this.deps.cindyLinks && !isSharedTaskPeer(deviceId) ? true : undefined };
      const { viewPackage: _offer, ...openInput } = { viewPackage: undefined, ...input };
      const document = await this.sdkCache.open(owner, deviceId, { ...openInput, context, openId: entry.remoteOpenId,
        ...(usePackage ? { viewPackage: 1 } : {}),
        ...(openInput.op === 'open' && !isSharedTaskPeer(deviceId) ? { files: 1 } : {}) }, async request => {
        const opening = request.op === 'open' || request.op === 'open-session' || request.op === 'open-resource';
        const raw = await this.call(entry, request, opening ? assertCurrent : undefined);
        if (!opening) {
          if (request.op === 'teardown') remoteId = undefined;
          return raw;
        }
        const parsed = (this.deps.host ? hostDocumentSchema : remoteDocumentSchema).parse(raw);
        remoteId = parsed.viewId;
        allocated?.();
        if (Buffer.byteLength(JSON.stringify(parsed)) > this.maxBytes)
          throw new Error('MCP_APP_DOCUMENT_TOO_LARGE');
        return parsed;
      }, assertCurrent, () => {
        releasedRemote = !remoteId;
      });
      assertCurrent();
      remoteId = document.viewId;
      const view: RemoteView = { ...entry, localId: '', remoteId, links: new Map(), linkEpoch: 0,
        ...(document.files === 1 && (this.deps.host || openInput.op === 'open' && !isSharedTaskPeer(deviceId)) ? { files: true as const } : {}) };
      const readyWhen = input.op === 'open-session' ? document.readyWhen : undefined;
      const descriptor = document.viewPackage;
      if (descriptor) {
        if (!usePackage || document.html) throw new Error('MCP_APP_INVALID_VIEW_PACKAGE');
        const fields = { viewId: remoteId, ticket: descriptor.ticket };
        const content = await this.packageCache.get(owner, deviceId, descriptor, entry.packageAbort.signal,
          (offset, timeoutMs, signal) => this.call(entry, { op: 'package-read', ...fields, offset }, assertCurrent,
            { noResultCache: true, cancelBeforeWrite: signal, requestTimeoutMs: timeoutMs }));
        const result = await this.call(entry, { op: 'package-ready', ...fields }, assertCurrent,
          { noResultCache: true, cancelBeforeWrite: entry.packageAbort.signal, requestTimeoutMs: 2_600 });
        if ((result as { ok?: unknown } | null)?.ok !== true) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
        assertCurrent();
        view.stopPackageWatch = stopPackageWatch;
        const assets = createPageAssets(assetPrefix + descriptor.entry.split('/').map(encodeURIComponent).join('/'),
          Buffer.byteLength(content.html), () => {
            this.assertView(view);
            if (view.closing || !packages.readable(deviceId)) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
          }, (relative, reserve) => {
            const bytes = content.files.get(relative);
            if (bytes) reserve(bytes.length);
            return bytes;
          });
        view.localId = mountRemoteAppDocument({ ...document, html: content.html, readyWhen }, caller, (raw, assertDisplayCurrent) => this.frame(view, raw, assertDisplayCurrent),
          () => this.dispose(view), input.context, assets, display);
      } else {
        view.localId = mountRemoteAppDocument({ ...document, readyWhen }, caller, (raw, assertDisplayCurrent) => this.frame(view, raw, assertDisplayCurrent),
          () => this.dispose(view), input.context, this.hostAssets(view, document), display, view.files, this.deps.host && view.files);
      }
      this.views.set(view.localId, view);
      mounted = view;
      this.opening.delete(entry);
      return { viewId: view.localId, transport: 'sandbox', prefersBorder: document.prefersBorder,
        ...(readyWhen ? { readyWhen } : {}) };
    } catch (error) {
      if (remoteId) {
        releasedRemote = await this.call(entry, { op: 'teardown', viewId: remoteId }).then(() => true, confirmsMcpAppViewGone);
      } else if (!/\bMCP_APP_(?:VIEW_LIMIT|HOST_BUSY)\b/.test(String(error))) {
        const cancel = this.call(entry, { op: 'cancel-open', openId: entry.remoteOpenId }).catch(() => {});
        if (!releasedRemote && !isMcpAppOpenRejectedBeforeAllocation(error)) await cancel;
      }
      const freedLocal = this.opening.delete(entry);
      if (freedLocal || releasedRemote)
        this.deps.released?.(owner, caller, releasedRemote ? deviceId : undefined, freedLocal ? 'pending' : undefined);
      throw error;
    } finally {
      if (!mounted?.stopPackageWatch) stopPackageWatch?.();
    }
  }

  private hostAssets(view: RemoteView, document: McpAppDocument) {
    if (!this.deps.host || !document.assetEntry) return undefined;
    return createPageAssets(document.assetEntry, Buffer.byteLength(document.html), () => {
      this.assertView(view);
      if (view.closing) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
    }, async (relative, reserve) => {
      const path = relative.split('/').map(encodeURIComponent).join('/');
      const bytes = Buffer.from(assetSchema.parse(await this.forward(view, { op: 'asset-read', path })).data, 'base64');
      reserve(bytes.length);
      return bytes;
    });
  }

  private async frame(view: RemoteView, raw: unknown, assertDisplayCurrent: () => void): Promise<unknown> {
    this.assertView(view);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
        Buffer.byteLength(JSON.stringify(raw)) > MCP_APPS_MAX_BYTES) throw new Error('MCP_APP_INVALID_REQUEST');
    const value = raw as Record<string, unknown>;
    const cindy = isSharedTaskPeer(view.deviceId) ? undefined : this.deps.cindyLinks;
    if (value.op === 'open-link') {
      if (view.closing) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
      if (typeof value.linkId !== 'string' || typeof value.url !== 'string') throw new Error('MCP_APP_INVALID_LINK');
      const target = cindy?.parse(value.url);
      const url = target?.url ?? safeAppLink(value.url);
      if (view.links.get(value.linkId) !== url) throw new Error('MCP_APP_INVALID_LINK');
      view.links.delete(value.linkId);
      const linkEpoch = view.linkEpoch;
      const requestedAt = performance.now();
      const authorization = await this.forward(view, { op: 'authorize-link', linkId: value.linkId }, assertDisplayCurrent);
      this.assertView(view);
      assertDisplayCurrent();
      if (view.closing) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
      if (view.linkEpoch !== linkEpoch) throw new Error('MCP_APP_DOCUMENT_CHANGED');
      if (!isMcpAppLinkAuthorizationCurrent(authorization, performance.now() - requestedAt))
        throw new Error('MCP_APP_LINK_NOT_AUTHORIZED');
      if (target && cindy) cindy.open(target, this.deps.host ? undefined : view.deviceId);
      else await this.deps.openLink(url);
      return {};
    }
    const parsed = mcpAppOperationSchema.safeParse({ ...value, viewId: view.localId });
    if (!parsed.success || !['message', 'poll', 'link-result'].includes(parsed.data.op))
      throw new Error('MCP_APP_INVALID_REQUEST');
    const input = parsed.data;
    const message = input.op === 'message' ? input.message as { method?: unknown } | null : null;
    if (message?.method === 'ui/initialize') {
      view.linkEpoch++;
      view.links.clear();
    }
    let sent = input;
    if (input.op === 'message') {
      const { retainedTeardownId, ...messageInput } = input;
      sent = this.deps.host ? {
        ...messageInput, retainedTeardownId,
        message: view.files
          ? rewriteMcpAppFileUrls(input.message, (_url, token) => mcpAppFileUrlPrefix(view.remoteId) + token, view.localId)
          : input.message,
      } : messageInput;
    }
    const result = await (input.op === 'poll' ? this.poll(view, input, assertDisplayCurrent)
      : this.deps.host && input.op === 'message' ? this.deliver(view, sent, assertDisplayCurrent) : this.forward(view, sent, assertDisplayCurrent));
    this.assertView(view);
    assertDisplayCurrent();
    if (input.op === 'poll') {
      if (!Array.isArray(result) || result.length > 256 || Buffer.byteLength(JSON.stringify(result)) > this.maxBytes)
        throw new Error('MCP_APP_INVALID_POLL');
      for (const event of result) {
        if (event?.openLink && typeof event.openLink.id === 'string' && typeof event.openLink.url === 'string') {
          if (view.links.size >= 256 && !view.links.has(event.openLink.id)) throw new Error('MCP_APP_BACKPRESSURE');
          view.links.set(event.openLink.id, cindy?.parse(event.openLink.url)?.url ?? safeAppLink(event.openLink.url));
        }
      }
    }
    if (input.op === 'link-result') view.links.delete(input.linkId);
    if (input.op === 'poll' && view.files)
      return rewriteMcpAppFileUrls(result, (_url, token) => mcpAppFileUrlPrefix(view.localId) + token, view.remoteId);
    return result;
  }

  hasFiles(localId: string): boolean {
    return this.views.get(localId)?.files === true;
  }

  async readFile(localId: string, token: string, request: Request): Promise<Response> {
    const view = this.views.get(localId);
    if (!view?.files || view.closing || !['GET', 'HEAD'].includes(request.method) || !/^[0-9a-f-]{36}$/.test(token))
      return new Response(null, { status: 404 });
    let known: { size: number; mimeType: string } | undefined;
    const read = async (offset: number) => {
      const block = fileBlockSchema.parse(await this.forward(view, { op: 'file-read', token, offset }));
      const bytes = Buffer.from(block.data, 'base64');
      const mimeType = mcpAppFileMimeType(block.mimeType);
      if (block.offset !== offset || offset >= Math.max(block.size, 1) ||
          bytes.length !== Math.min(MCP_APP_FILE_BLOCK_BYTES, block.size - offset) ||
          (known && (known.size !== block.size || known.mimeType !== mimeType)))
        throw new Error('MCP_APP_INVALID_FILE_BLOCK');
      known = { size: block.size, mimeType };
      return bytes;
    };
    try {
      const range = parseByteRange(request.headers.get('range'));
      if (range === null) return new Response(null, { status: 416 });
      const blockOf = (position: number) => Math.floor(position / MCP_APP_FILE_BLOCK_BYTES) * MCP_APP_FILE_BLOCK_BYTES;
      const probeOffset = range && 'start' in range ? blockOf(range.start) : 0;
      const probe = await read(probeOffset).catch(async (error: unknown) => {
        if (probeOffset === 0) throw error;
        await read(0);
        if (known!.size > probeOffset) throw error;
        return undefined;
      });
      const { size, mimeType } = known!;
      const start = !range ? 0 : 'start' in range ? range.start : Math.max(0, size - range.suffix);
      const end = Math.min(size - 1, range && 'end' in range && range.end !== undefined ? range.end : size - 1);
      if (range && (start >= size || end < start))
        return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
      const headers: Record<string, string> = {
        'Content-Type': mimeType, 'Accept-Ranges': 'bytes', 'Content-Length': String(size ? end - start + 1 : 0),
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
      };
      if (request.method === 'HEAD' || size === 0) return new Response(null, { status: range ? 206 : 200, headers });
      let next = blockOf(start);
      let pending: Buffer | undefined = next === probeOffset ? probe : undefined;
      const body = new ReadableStream<Uint8Array>({
        pull: async controller => {
          if (next > end) { controller.close(); return; }
          const bytes = pending ?? await read(next);
          pending = undefined;
          const from = Math.max(start, next) - next;
          const to = Math.min(end + 1, next + bytes.length) - next;
          controller.enqueue(bytes.subarray(from, to));
          next += MCP_APP_FILE_BLOCK_BYTES;
          if (next > end) controller.close();
        },
      });
      return new Response(body, { status: range ? 206 : 200, headers });
    } catch {
      return new Response(null, { status: 404 });
    }
  }

  private cancel(entry: Opening): Promise<unknown> {
    entry.cancelled = true;
    entry.packageAbort.abort(new Error('MCP_APP_OPEN_CANCELLED'));
    if (this.opening.delete(entry)) this.deps.released?.(entry.owner, entry.caller, undefined, 'pending');
    return this.call(entry, { op: 'cancel-open', openId: entry.remoteOpenId });
  }
  private close(view: RemoteView, options: Record<string, unknown> = {}): Promise<void> {
    view.closing ??= (async () => {
      let peer: string | undefined;
      try {
        await this.call(view, { op: 'teardown', viewId: view.remoteId, ...options });
        peer = view.deviceId;
      } catch (error) {
        if (confirmsMcpAppViewGone(error)) peer = view.deviceId;
        throw error;
      } finally {
        if (this.views.get(view.localId) === view) unmountRemoteAppDocument(view.localId, view.caller);
        this.deps.released?.(view.owner, view.caller, peer, 'mounted');
      }
    })();
    if (view.stopPackageWatch && this.views.get(view.localId) === view) unmountRemoteAppDocument(view.localId, view.caller);
    return view.closing;
  }
  private dispose(view: RemoteView): void {
    this.views.delete(view.localId);
    view.stopPackageWatch?.();
    view.links.clear();
    if (!view.closing) void this.call(view, { op: 'teardown', viewId: view.remoteId })
      .then(() => view.deviceId, error => confirmsMcpAppViewGone(error) ? view.deviceId : undefined)
      .then(peer => this.deps.released?.(view.owner, view.caller, peer, 'mounted'));
  }
  async releaseCaller(caller: string): Promise<void> {
    const pending = [...this.opening].filter((entry) => entry.caller === caller).map((entry) => this.cancel(entry));
    for (const view of this.views.values()) if (view.caller === caller) unmountRemoteAppDocument(view.localId, caller);
    await Promise.allSettled(pending);
  }
}

function parseByteRange(header: string | null): { start: number; end?: number } | { suffix: number } | undefined | null {
  if (!header) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return null;
  if (!match[1]) return { suffix: Number(match[2]) };
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : undefined;
  if (!Number.isSafeInteger(start) || (end !== undefined && (!Number.isSafeInteger(end) || end < start))) return null;
  return end === undefined ? { start } : { start, end };
}

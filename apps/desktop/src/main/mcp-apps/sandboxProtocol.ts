import { onWebContentsEvent } from '../webContentsEventHubCore.js';
import { assetPrefix, type createPluginAssets } from './pluginAssets.js';
import { McpAppWindowLimitError } from '@cindy/maker-shared/mcp-app-controller';
import { withHostAppSdk } from '@cindy/maker-shared/mcp-app-sdk';
import { app, protocol, session, webFrameMain, type WebContents, type WebFrameMain } from 'electron';
import { createHash, randomUUID } from 'node:crypto';
import { extractIpcError } from '../../shared/ipcError.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { appCsp, MCP_APPS_MAX_BYTES } from './protocol.js';
import {
  mcpAppSandboxDocument,
  mcpAppFrameUrlAllowed,
  HOST_APP_SDK_PATH,
  CINDY_VIEW_STATE_SDK_PATH,
  CINDY_VIEW_STATE_REACT_SDK_PATH,
  CINDY_COMPOSER_ATTACHMENT_SDK_PATH,
  MCP_APP_RESOURCE_PRESENTED_SCRIPT,
  type McpAppDocument,
} from '../../shared/mcpApps.js';
import { MCP_APP_RETENTION_INTERACTION_SCRIPT, mcpAppDirectSandboxDocument } from './sandboxBridge.js';
import { OwnerScopedAppResourceCache } from './appResourceCache.js';
import { pluginViewControllerId } from './pluginWindowContext.desktop.js';

export const mcpAppSchemePrivilege = {
  scheme: 'cindy-mcp-app',
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
};
const headEndMarker = `<!--cindy-mcp-app-theme-${randomUUID()}-->`;
const frameHeader = 'X-Cindy-Mcp-App-Frame';
let fileReader: ((id: string, token: string, request: Request) => Promise<Response>) | undefined;
export function setMcpAppFileReader(read: typeof fileReader): void { fileReader = read; }
let readOwner = (): object | null => getCurrentDbClientSnapshot() ?? null;
export function setMcpAppDocumentOwner(read: () => object | null): void { readOwner = read; }
let callerCleanup: ((caller: string) => Promise<void>) | undefined;
export function setMcpAppCallerCleanup(cleanup?: (caller: string) => Promise<void>): void {
  callerCleanup = cleanup;
}
export interface McpAppDisplayOptions {
  carrier?: { contents: WebContents; frame: WebFrameMain };
  onLost?: () => Promise<void>;
}
type InvokeMcpAppFrame = (input: unknown, assertDisplayCurrent: () => void) => Promise<unknown>;
interface DisplayMount {
  contentsId: number;
  carrier?: NonNullable<McpAppDisplayOptions['carrier']>;
  sandboxFrame?: WebFrameMain;
  frameTreeNodeId?: number;
  sandboxCommitted?: boolean;
  resourceFrame?: { sandbox: WebFrameMain; frameTreeNodeId: number };
  resourceLost?: true;
  onLost?: McpAppDisplayOptions['onLost'];
}
interface AppDocumentEntry {
  assets?: ReturnType<typeof createPluginAssets>;
  html: string;
  fileKey: string;
  document: McpAppDocument;
  owner: object | null;
  caller?: string;
  display?: DisplayMount;
  remotePackage?: true;
  dispose?: () => void;
  bridge?: { key: string; invoke: InvokeMcpAppFrame };
}
const documents = new Map<string, AppDocumentEntry>();
const viewIdPlaceholder = `__CINDY_VIEW_ID_${randomUUID()}__`;
const preparedHtmlCache = new OwnerScopedAppResourceCache<{ html: string }>();
const sdkAssetHashes = new WeakMap<object, string>();
function hashText(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
function hashSdkAsset(sdk: NonNullable<McpAppDocument['sdk']>): string {
  const cached = sdkAssetHashes.get(sdk);
  if (cached) return cached;
  const addon = sdk.addons?.['cindy/view-state'];
  const composer = sdk.addons?.['cindy/composer-attachment'];
  const value = createHash('sha256')
    .update(sdk.source)
    .update('\0')
    .update(addon?.source ?? '')
    .update('\0')
    .update(addon?.reactSource ?? '')
    .update('\0')
    .update(composer?.source ?? '')
    .digest('hex');
  sdkAssetHashes.set(sdk, value);
  return value;
}
function preparedAppHtml(document: McpAppDocument): string {
  const owner = readOwner();
  const addons = document.sdk?.addons?.['cindy/view-state'];
  const composer = document.sdk?.addons?.['cindy/composer-attachment'];
  const key = `${hashText(document.html)}:${document.sdk ? hashSdkAsset(document.sdk) : 'none'}`;
  const template = (owner && preparedHtmlCache.get(owner, key)) ?? (() => {
    const value = withHostAppSdk(document.html, 'cindy-mcp-app://' + viewIdPlaceholder + '-view' + HOST_APP_SDK_PATH,
      addons || composer ? {
        coreUrl: 'cindy-mcp-app://' + viewIdPlaceholder + '-view' + CINDY_VIEW_STATE_SDK_PATH,
        reactUrl: 'cindy-mcp-app://' + viewIdPlaceholder + '-view' + CINDY_VIEW_STATE_REACT_SDK_PATH,
        ...(composer ? { composerUrl: 'cindy-mcp-app://' + viewIdPlaceholder + '-view' + CINDY_COMPOSER_ATTACHMENT_SDK_PATH } : {}),
      } : undefined, headEndMarker);
    if (owner) preparedHtmlCache.set(owner, key, { html: value });
    return { html: value };
  })();
  return template.html.replaceAll(viewIdPlaceholder, document.viewId);
}

type McpAppThemeContext = {
  cindy?: { composerPet?: boolean };
  theme?: unknown;
  styles?: { variables?: Record<string, unknown> };
};

const themeScript = (context: McpAppThemeContext): string => {
  const encoded = JSON.stringify({
    theme: context.theme === 'dark' || context.theme === 'light' ? context.theme : undefined,
    variables: Object.fromEntries(Object.entries(context.styles?.variables ?? {})
      .filter(([name, value]) => name.startsWith('--color-') && /^--[a-zA-Z0-9_-]+$/.test(name) && typeof value === 'string')),
  }).replace(/</g, '\\u003c');
  return `<script data-cindy-theme>\n(()=>{\nconst initial=${encoded};\nconst root=document.documentElement;\nconst both=()=>{\n const scheme=getComputedStyle(root).colorScheme.toLowerCase().split(/\\s+/);\n if(scheme.includes('light')&&scheme.includes('dark'))return true;\n return [...document.querySelectorAll('meta[name="color-scheme"]')].some(meta=>\n  meta.getAttribute('content')?.toLowerCase().split(/\\s+/).includes('light')&&\n  meta.getAttribute('content')?.toLowerCase().split(/\\s+/).includes('dark'));\n};\nconst supportsBoth=${context.cindy?.composerPet === true ? 'true' : 'both()'};\nconst colorName=/^--color-[a-zA-Z0-9_-]+$/;\nconst written=new Set();\nconst apply=context=>{\n if(!supportsBoth||(context?.theme!=='light'&&context?.theme!=='dark'))return;\n root.style.colorScheme=context.theme;\n for(const [name,value] of Object.entries(context.variables||{})){\n  if(!name.startsWith('--color-')||!colorName.test(name)||typeof value!=='string')continue;\n  if(!written.has(name)&&getComputedStyle(root).getPropertyValue(name).trim()!=='')continue;\n  root.style.setProperty(name,value);\n  written.add(name);\n }\n};\nconst context={theme:initial.theme,variables:initial.variables};\napply(context);\naddEventListener('message',event=>{\n if(event.source!==parent)return;\n const message=event.data;\n if(message?.jsonrpc==='2.0'&&message.method==='ui/notifications/host-context-changed'&&message.params){\n  if(message.params.theme!==undefined)context.theme=message.params.theme;\n  if(message.params.styles?.variables)Object.assign(context.variables,message.params.styles.variables);\n  apply(context);\n }\n});\n})();\n</script>`;
};

export function withMcpAppTheme(html: string, context: McpAppThemeContext, reportDocumentLoad = false, reportInteraction = false): string {
  const resourceScript = (reportDocumentLoad ? MCP_APP_RESOURCE_PRESENTED_SCRIPT : '') +
    (reportInteraction ? MCP_APP_RETENTION_INTERACTION_SCRIPT : '');
  if (context.theme !== 'light' && context.theme !== 'dark') return html.replace(headEndMarker, resourceScript);
  const declared = new Set<string>();
  for (const match of html.matchAll(/color-scheme\s*:\s*([^;}"']+)/gi)) {
    for (const value of match[1].toLowerCase().split(/\s+/))
      if (value === 'light' || value === 'dark') declared.add(value);
  }
  const metaTags = /<meta\b/gi;
  for (let match = metaTags.exec(html); match; match = metaTags.exec(html)) {
    const end = html.indexOf('>', match.index + match[0].length);
    if (end < 0) break;
    const tag = html.slice(match.index, end + 1);
    metaTags.lastIndex = end + 1;
    const name = tag.match(/\bname\s*=\s*["']color-scheme["']/i);
    const content = tag.match(/\bcontent\s*=\s*["']([^"']+)/i)?.[1];
    if (!name || !content) continue;
    for (const value of content.toLowerCase().split(/\s+/))
      if (value === 'light' || value === 'dark') declared.add(value);
  }
  return html.replace(headEndMarker, () => resourceScript + (declared.size === 1 && !context.cindy?.composerPet ? '' : themeScript(context)));
}
function isDisposedFrameError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('Render frame was disposed');
}
async function readBridgeBody(request: Request): Promise<string> {
  const reader = request.body?.getReader();
  if (!reader) throw new Error('MCP_APP_INVALID_REQUEST');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MCP_APPS_MAX_BYTES) {
        await reader.cancel();
        throw new Error('MCP_APP_MESSAGE_TOO_LARGE');
      }
      chunks.push(value);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } finally { reader.releaseLock(); }
}
function createDisplayMount(id: string, caller?: string, options?: McpAppDisplayOptions): DisplayMount | undefined {
  const controllerId = pluginViewControllerId(caller);
  if (controllerId === undefined) return;
  const carrier = options?.carrier;
  if (carrier) assertMcpAppCarrierLive(carrier);
  return {
    contentsId: carrier?.contents.id ?? controllerId,
    carrier: carrier && { ...carrier },
    frameTreeNodeId: carrier?.frame.frameTreeNodeId,
    sandboxCommitted: carrier && isCurrentSandboxFrame(carrier.frame, id),
    onLost: options?.onLost,
  };
}

export function supplyMcpAppDocument(
  document: McpAppDocument, caller?: string, invoke?: InvokeMcpAppFrame,
  dispose?: () => void, hostContext?: McpAppThemeContext, assets?: ReturnType<typeof createPluginAssets>, reportInteraction = false, remotePackage?: true,
  displayOptions?: McpAppDisplayOptions,
): void {
  const display = createDisplayMount(document.viewId, caller, displayOptions);
  documents.set(document.viewId, {
    html: withMcpAppTheme(preparedAppHtml(document), hostContext ?? {}, document.readyWhen === 'document-load', reportInteraction),
    assets, remotePackage, fileKey: randomUUID(), document, owner: readOwner(), caller, display, dispose,
    bridge: invoke ? { key: randomUUID(), invoke } : undefined,
  });
}
export function notifyMcpAppSandboxFailed(frame: WebFrameMain | undefined, reason?: 'MCP_PLUGIN_UNAVAILABLE' | 'MCP_APP_RESOURCE_NAVIGATION_FAILED'): void {
  try {
    const failure = { jsonrpc: '2.0', method: 'ui/notifications/sandbox-failed', params: reason ? { code: reason } : undefined };
    void frame?.executeJavaScript?.(`window.parent.postMessage(${JSON.stringify(failure)}, '*')`).catch(() => {});
  } catch (error) { if (!isDisposedFrameError(error)) throw error; }
}
export function removeMcpAppDocument(id: string, reason?: 'MCP_PLUGIN_UNAVAILABLE'): void {
  const entry = documents.get(id);
  documents.delete(id);
  try {
    const frame = entry?.display?.sandboxFrame;
    if (isCurrentSandboxFrame(frame, id)) notifyMcpAppSandboxFailed(frame, reason);
  } finally { entry?.dispose?.(); }
}
function loseMcpAppDisplay(id: string, entry: AppDocumentEntry): void {
  removeMcpAppDocument(id);
  void entry.display?.onLost?.().catch(() => {});
}
export function clearMcpAppDocuments(): void {
  for (const id of documents.keys()) removeMcpAppDocument(id);
}
export function mountRemoteAppDocument(
  input: unknown, caller: string, invoke?: InvokeMcpAppFrame, dispose?: () => void,
  hostContext?: McpAppThemeContext, assets?: ReturnType<typeof createPluginAssets>, displayOptions?: McpAppDisplayOptions,
  files?: true, reportInteraction = false,
): string {
  const document = input as McpAppDocument;
  if (!readOwner()) throw new Error('MCP_APP_OWNER_UNAVAILABLE');
  if (
    !document ||
    typeof document.html !== 'string' ||
    Buffer.byteLength(document.html) > MCP_APPS_MAX_BYTES
  )
    throw new Error('MCP_APP_INVALID_DOCUMENT');
  if ([...documents.values()].filter((item) => item.caller === caller).length >= 16)
    throw new McpAppWindowLimitError('document');
  const policy = appCsp({ csp: document.policy });
  const id = randomUUID();
  const csp = assets || files ? policy.header.replace(/connect-src [^;]*/, match => match.replace("'none'", '').concat(" 'self'")) : policy.header;
  supplyMcpAppDocument({ ...document, viewId: id, csp, policy: policy.csp }, caller, invoke, dispose, hostContext, assets, reportInteraction, assets ? true : undefined, displayOptions);
  return id;
}
export function unmountRemoteAppDocument(id: string, caller: string): void {
  if (documents.get(id)?.caller !== caller) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
  removeMcpAppDocument(id);
}
export function assertMcpAppDocumentCaller(id: string, caller: string): void {
  const entry = documents.get(id);
  if (!entry || entry.owner !== readOwner() || entry.caller !== caller)
    throw new Error('MCP_APP_VIEW_UNAVAILABLE');
}
function isSandboxFrameUrl(url: string | undefined, id: string): boolean {
  return url?.replace(/\?scheme=[^&#?]*$/, '') === `cindy-mcp-app://${id}/sandbox`;
}

function isCurrentSandboxFrame(frame: WebFrameMain | undefined, id: string): boolean {
  try { return !!frame && !frame.detached && isSandboxFrameUrl(frame.url, id); }
  catch (error) {
    if (!isDisposedFrameError(error)) throw error;
    return false;
  }
}
function currentMount(id: string, entry: AppDocumentEntry): boolean {
  return documents.get(id) === entry && entry.owner === readOwner();
}
export function assertMcpAppCarrierLive(carrier: NonNullable<McpAppDisplayOptions['carrier']>): void {
  try {
    if (!carrier.contents.isDestroyed() && !carrier.contents.isCrashed() && !carrier.frame.detached) return;
  } catch (error) {
    if (!isDisposedFrameError(error)) throw error;
  }
  throw new Error('MCP_APP_VIEW_UNAVAILABLE');
}
function isDisplayContents(display: DisplayMount | undefined, contentsId: number | undefined): display is DisplayMount {
  return !!display && display.contentsId === contentsId && !display.carrier?.contents.isDestroyed();
}

export function registerMcpAppProtocol(): void {
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: ['cindy-mcp-app://*/*'] },
    (details, callback) => {
      const url = new URL(details.url);
      const id = url.hostname.slice(0, -5);
      const resourceEntry = documents.get(id);
      const isAsset = resourceEntry?.assets && url.pathname.startsWith(assetPrefix) && url.pathname !== resourceEntry.assets.entryPath;
      const isPackageEntry = resourceEntry?.remotePackage && url.pathname === resourceEntry.assets?.entryPath;
      if (url.hostname.endsWith('-view') && (isAsset || isPackageEntry || url.pathname.startsWith('/__cindy/files/'))) {
        const entry = resourceEntry;
        const frame = details.frame;
        try {
          const frameUrl = isAsset ? frame?.url.split('#', 1)[0] : frame?.url;
          if (!entry || !frame || frame.detached || entry.owner !== readOwner() ||
              !isDisplayContents(entry.display, details.webContentsId) ||
              (entry.display.carrier && frame.parent !== entry.display.carrier.frame) ||
              (entry.remotePackage && !isCurrentSandboxFrame(frame.parent ?? undefined, id)) ||
              (!isPackageEntry && frameUrl !== `cindy-mcp-app://${url.hostname}${entry.assets?.entryPath ?? '/resource'}`) ||
              !['GET', 'HEAD'].includes(details.method)) { callback({ cancel: true }); return; }
        } catch (error) {
          if (!isDisposedFrameError(error)) throw error;
          callback({ cancel: true }); return;
        }
        const headers = Object.fromEntries(Object.entries(details.requestHeaders)
          .filter(([key]) => key.toLowerCase() !== frameHeader.toLowerCase()));
        callback({ requestHeaders: { ...headers, [frameHeader]: entry.fileKey } }); return;
      }
      if (url.pathname !== '/bridge') { callback({ requestHeaders: details.requestHeaders }); return; }
      const entry = documents.get(url.hostname);
      const frame = details.frame;
      if (details.method !== 'POST' || !entry?.bridge || !frame ||
        entry.owner !== readOwner() ||
        !isDisplayContents(entry.display, details.webContentsId) ||
        !isCurrentSandboxFrame(frame, url.hostname) ||
        (entry.display.carrier && frame !== entry.display.carrier.frame) ||
        (entry.display.sandboxFrame && entry.display.sandboxFrame !== frame)) {
        callback({ cancel: true }); return;
      }
      entry.display.sandboxFrame = frame;
      entry.display.frameTreeNodeId = frame.frameTreeNodeId;
      const headers = Object.fromEntries(Object.entries(details.requestHeaders)
        .filter(([key]) => key.toLowerCase() !== frameHeader.toLowerCase()));
      callback({ requestHeaders: { ...headers, [frameHeader]: entry.bridge.key } });
    },
  );
  session.defaultSession.setPermissionRequestHandler((contents, _permission, callback, details) => {
    callback(!isMcpAppPermissionRequest(contents, details));
  });
  session.defaultSession.setPermissionCheckHandler(
    (contents, permission, origin, details) =>
      permission !== 'deprecated-sync-clipboard-read' &&
      !isMcpAppPermissionRequest(contents, details, origin),
  );
  app.on('web-contents-created', (_event, contents) => {
    const caller = `renderer:${contents.id}`;
    const releaseCaller = () => {
      for (const [id, entry] of documents) if (entry.caller === caller) removeMcpAppDocument(id);
      void callerCleanup?.(caller).catch(() => {});
    };
    const releaseContents = () => {
      releaseCaller();
      for (const [id, entry] of documents) {
        if (entry.display?.carrier?.contents === contents) loseMcpAppDisplay(id, entry);
      }
    };
    onWebContentsEvent(contents, 'destroyed', releaseContents);
    onWebContentsEvent(contents, 'render-process-gone', releaseContents);
    const resourceMount = (frame: WebFrameMain | undefined) => {
      const sandbox = frame?.parent;
      if (!frame || frame.detached || !sandbox || !sandbox.url.startsWith('cindy-mcp-app:')) return;
      const id = new URL(sandbox.url).hostname;
      const entry = documents.get(id);
      const display = entry?.display;
      if (!entry?.bridge || !currentMount(id, entry) || !isDisplayContents(display, contents.id) ||
          !isCurrentSandboxFrame(sandbox, id) ||
          (display.carrier && sandbox !== display.carrier.frame) ||
          (display.sandboxFrame && sandbox !== display.sandboxFrame)) return;
      return { display, sandbox };
    };
    onWebContentsEvent(contents, 'did-frame-navigate', (_event, url, _code, _status, isMainFrame, processId, routingId) => {
      if (isMainFrame) releaseCaller();
      try {
        const frame = webFrameMain.fromId(processId, routingId);
        const frameTreeNodeId = frame?.frameTreeNodeId;
        if (!isMainFrame && frameTreeNodeId !== undefined) {
          const resource = resourceMount(frame);
          if (resource && !resource.display.resourceLost && isMcpAppFrameNavigationAllowed(resource.sandbox.url, url))
            resource.display.resourceFrame = { sandbox: resource.sandbox, frameTreeNodeId };
        }
        for (const [id, entry] of documents) {
          const display = entry.display;
          if (!display || display.contentsId !== contents.id) continue;
          const isCarrierFrame = frameTreeNodeId !== undefined && frameTreeNodeId === display.frameTreeNodeId;
          if (!isCarrierFrame && !(isMainFrame && display.carrier?.contents === contents)) continue;
          if (frame && display.carrier && isCarrierFrame && !display.sandboxCommitted && isCurrentSandboxFrame(frame, id) &&
              isSandboxFrameUrl(url, id) && (!display.sandboxFrame || display.sandboxFrame === frame)) {
            display.carrier.frame = frame;
            display.sandboxCommitted = true;
          } else loseMcpAppDisplay(id, entry);
        }
      } catch (error) { if (!isDisposedFrameError(error)) throw error; }
    });
    const resourceLoadFailed = (_event: Electron.Event, _code: number, description: string, url: string,
      isMainFrame: boolean, processId: number, routingId: number) => {
      if (isMainFrame || description !== 'ERR_BLOCKED_BY_CSP') return;
      try {
        const frame = webFrameMain.fromId(processId, routingId);
        const resource = resourceMount(frame);
        const bound = resource?.display.resourceFrame;
        if (!frame || !resource || !bound || resource.display.resourceLost || bound.sandbox !== resource.sandbox ||
            bound.frameTreeNodeId !== frame.frameTreeNodeId || frame.url !== url ||
            isMcpAppFrameNavigationAllowed(resource.sandbox.url, url)) return;
        resource.display.resourceLost = true;
        notifyMcpAppSandboxFailed(resource.sandbox, 'MCP_APP_RESOURCE_NAVIGATION_FAILED');
      } catch (error) { if (!isDisposedFrameError(error)) throw error; }
    };
    onWebContentsEvent(contents, 'did-fail-provisional-load', resourceLoadFailed);
    onWebContentsEvent(contents, 'did-fail-load', resourceLoadFailed);
    contents.on('before-input-event', (event, input) => {
      if (
        input.type !== 'keyDown' ||
        input.key !== 'Escape' ||
        input.isAutoRepeat ||
        input.isComposing ||
        input.control ||
        input.alt ||
        input.meta ||
        input.shift
      )
        return;
      try {
        for (let frame = contents.focusedFrame; frame; frame = frame.parent) {
          if (!frame.url.startsWith('cindy-mcp-app:')) continue;
          const url = new URL(frame.url);
          if (url.pathname !== '/sandbox' || url.hostname.endsWith('-view')) continue;
          const entry = documents.get(url.hostname);
          if (!entry || entry.owner !== readOwner() ||
              !isDisplayContents(entry.display, contents.id) ||
              (entry.display.carrier && entry.display.carrier.frame !== frame) ||
              (entry.display.sandboxFrame && entry.display.sandboxFrame !== frame)) return;
          event.preventDefault();
          void frame
            .executeJavaScript("window.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}))")
            .catch(() => {});
          return;
        }
      } catch (error) {
        if (!isDisposedFrameError(error)) throw error;
      }
    });
    contents.on('will-frame-navigate', (event) => {
      try {
        const source = event.frame?.url || event.initiator?.url || '';
        let nestedDomains: readonly string[] | undefined;
        for (let ancestor = event.frame?.parent; ancestor; ancestor = ancestor.parent) {
          if (!ancestor.url.startsWith('cindy-mcp-app:')) continue;
          const url = new URL(ancestor.url);
          const entry = documents.get(url.hostname.slice(0, -5));
          if (!url.hostname.endsWith('-view') || url.pathname !== (entry?.assets?.entryPath ?? '/resource')) continue;
          nestedDomains =
            entry?.owner === readOwner()
              ? (entry.document.policy?.frameDomains ?? [])
              : [];
          break;
        }
        if (!isMcpAppFrameNavigationAllowed(source, event.url, nestedDomains))
          event.preventDefault();
      } catch (error) {
        if (!isDisposedFrameError(error)) throw error;
        event.preventDefault();
      }
    });
  });
  protocol.handle('cindy-mcp-app', async (request) => {
    const url = new URL(request.url);
    const id = url.hostname.replace(/-view$/, '');
    const entry = documents.get(id);
    const doc = entry?.document;
    if (!doc || entry?.owner !== readOwner())
      return new Response(null, { status: 404 });
    if (url.hostname === `${id}-view` && url.pathname === HOST_APP_SDK_PATH &&
        request.method === 'GET' && !url.search && !url.hash && doc.sdk) {
      return new Response(doc.sdk.source, { headers: {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      } });
    }
    if (url.hostname === `${id}-view` && url.pathname === CINDY_VIEW_STATE_SDK_PATH && request.method === 'GET' && !url.search && !url.hash && doc.sdk?.addons?.['cindy/view-state'])
      return new Response(doc.sdk.addons['cindy/view-state'].source, { headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
    if (url.hostname === `${id}-view` && url.pathname === CINDY_VIEW_STATE_REACT_SDK_PATH && request.method === 'GET' && !url.search && !url.hash && doc.sdk?.addons?.['cindy/view-state'])
      return new Response(doc.sdk.addons['cindy/view-state'].reactSource, { headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
    if (url.hostname === `${id}-view` && url.pathname === CINDY_COMPOSER_ATTACHMENT_SDK_PATH && request.method === 'GET' && !url.search && !url.hash && doc.sdk?.addons?.['cindy/composer-attachment'])
      return new Response(doc.sdk.addons['cindy/composer-attachment'].source, { headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
    if (url.hostname === `${id}-view` && url.pathname.startsWith('/__cindy/files/')) {
      if (!fileReader || request.headers.get(frameHeader) !== entry.fileKey || url.search || url.hash)
        return new Response(null, { status: 404 });
      const result = await fileReader(id, url.pathname.slice('/__cindy/files/'.length), request);
      return currentMount(id, entry) ? result : new Response(null, { status: 404 });
    }
    if (url.pathname === '/bridge' && url.hostname === id) {
      const bridge = entry.bridge;
      const display = entry.display;
      const frame = display?.sandboxFrame;
      const displayCurrent = () => currentMount(id, entry) &&
        display?.sandboxFrame === frame && isCurrentSandboxFrame(frame, id) &&
        !display?.carrier?.contents.isDestroyed();
      const navigationFailed = () => Response.json({ code: 'MCP_APP_RESOURCE_NAVIGATION_FAILED' }, { status: 410 });
      if (request.method !== 'POST' || !bridge ||
        request.headers.get(frameHeader) !== bridge.key || !displayCurrent())
        return new Response(null, { status: 403 });
      try {
        if (display?.resourceLost) return navigationFailed();
        const text = await readBridgeBody(request);
        if (!displayCurrent()) return new Response(null, { status: 403 });
        if (display?.resourceLost) return navigationFailed();
        const result = await bridge.invoke(JSON.parse(text), () => {
          if (!displayCurrent()) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
          if (display?.resourceLost) throw new Error('MCP_APP_RESOURCE_NAVIGATION_FAILED');
        });
        if (!displayCurrent()) return new Response(null, { status: 403 });
        if (display?.resourceLost) return navigationFailed();
        return Response.json(result, { headers: { 'Cache-Control': 'no-store' } });
      } catch (error) {
        if (display?.resourceLost && displayCurrent()) return navigationFailed();
        const code = error instanceof Error ? (extractIpcError(error)?.message ?? error.message) : undefined;
        if (code === 'MCP_PLUGIN_UNAVAILABLE' || code === 'MCP_APP_SERVER_CHANGED')
          return Response.json({ code }, { status: 410 });
        return new Response(null, { status: 400 });
      }
    }
    if (request.method !== 'GET') return new Response(null, { status: 404 });
    const entryPath = entry.assets?.entryPath ?? '/resource';
    if (entry.remotePackage && url.hostname === id + '-view' && url.pathname === entryPath &&
        request.headers.get(frameHeader) !== entry.fileKey) return new Response(null, { status: 404 });
    if (entry.assets && url.hostname === id + '-view' && url.pathname.startsWith(assetPrefix) && url.pathname !== entryPath) {
      if (request.headers.get(frameHeader) !== entry.fileKey) return new Response(null, { status: 404 });
      const result = await entry.assets.read(url.pathname.slice(assetPrefix.length), request);
      return currentMount(id, entry) ? result : new Response(null, { status: 404 });
    }
    const isSandbox = url.pathname === '/sandbox';
    if (
      isSandbox
        ? url.hostname !== id
        : url.pathname !== entryPath || url.hostname !== `${id}-view`
    )
      return new Response(null, { status: 404 });
    const resourceUrl = `cindy-mcp-app://${id}-view${entryPath}`;
    return new Response(isSandbox
      ? entry.bridge
        ? mcpAppDirectSandboxDocument(resourceUrl, `cindy-mcp-app://${id}/bridge`, url.search === '?scheme=dark' ? 'dark' : 'light')
        : mcpAppSandboxDocument('', resourceUrl)
      : entry.html, {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': isSandbox
          ? `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; frame-src cindy-mcp-app://${id}-view; connect-src ${entry.bridge ? "'self'" : "'none'"}; object-src 'none'; base-uri 'none'; form-action 'none'`
          : doc.csp,
        'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), clipboard-write=()',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  });
}
export function isMcpAppPermissionRequest(
  contents: Pick<WebContents, 'mainFrame'> | null,
  details: {
    requestingUrl?: string;
    embeddingOrigin?: string;
    securityOrigin?: string;
    isMainFrame: boolean;
  },
  origin?: string,
): boolean {
  const sources = [origin, details.requestingUrl, details.embeddingOrigin, details.securityOrigin];
  if (sources.some((value) => value?.startsWith('cindy-mcp-app:'))) return true;
  if (!contents && !details.isMainFrame) return true;
  const frames = contents?.mainFrame.framesInSubtree ?? [];
  return frames.some((frame) => {
    if (details.isMainFrame || (details.requestingUrl && frame.url !== details.requestingUrl))
      return false;
    for (let current: typeof frame | null = frame; current; current = current.parent) {
      if (current.url.startsWith('cindy-mcp-app:')) return true;
    }
    return false;
  });
}
export function isMcpAppFrameNavigationAllowed(
  source: string,
  target: string,
  nestedDomains?: readonly string[],
): boolean {
  if (nestedDomains !== undefined) return mcpAppFrameUrlAllowed(target, nestedDomains);
  if (!source.startsWith('cindy-mcp-app:')) return true;
  try {
    const from = new URL(source),
      to = new URL(target);
    if (to.protocol !== 'cindy-mcp-app:') return false;
    const entryPath = documents.get(from.hostname.replace(/-view$/, ''))?.assets?.entryPath ?? '/resource';
    if (from.hostname.endsWith('-view'))
      return to.hostname === from.hostname && to.pathname === entryPath;
    return to.hostname === from.hostname + '-view' && to.pathname === entryPath;
  } catch {
    return false;
  }
}

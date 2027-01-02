export const MCP_APPS_INVOKE = 'maker:mcp-apps:v1';
export const MCP_APP_VIEW_PACKAGE_CAPABILITY = 'view-package-v1';
export const MCP_APP_VIEW_PACKAGE_BLOCK_BYTES = 64 * 1024;
export const MCP_APP_VIEW_PACKAGE_MAX_BYTES = 4 * 1024 * 1024;

export interface McpAppViewPackage {
  format: 'tar+gzip';
  ticket: string;
  entry: string;
  size: number;
  sha256: string;
  installSha256: string;
}

export function isMcpAppPackageInvoke(channel: string | undefined, args?: readonly unknown[]): boolean {
  const operation = args?.[1];
  return channel === MCP_APPS_INVOKE && !!operation && typeof operation === 'object' &&
    'op' in operation && (operation.op === 'package-read' || operation.op === 'package-ready');
}

export const MCP_APP_FILE_BLOCK_BYTES = 192 * 1024;
export const MCP_APP_FILE_MAX_BYTES = 2 * 1024 * 1024 * 1024;
export const MCP_APP_FILE_CACHE_HASH_MAX_BYTES = 16 * 1024 * 1024;

export const MCP_APP_REMOTE_FILE_ERROR_TOO_LARGE = 'MCP_APP_FILE_TOO_LARGE' as const;
export const MCP_APP_REMOTE_FILE_ERROR_VIEW_LIMIT = 'MCP_APP_VIEW_FILE_LIMIT' as const;
export type McpAppRemoteFileErrorCode =
  | typeof MCP_APP_REMOTE_FILE_ERROR_TOO_LARGE
  | typeof MCP_APP_REMOTE_FILE_ERROR_VIEW_LIMIT;

export interface McpAppRemoteFileError {
  code: McpAppRemoteFileErrorCode;
  size: number;
  maxBytes: number;
}

export function isMcpAppFileInvoke(channel: string | undefined, args?: readonly unknown[]): boolean {
  const operation = args?.[1];
  return channel === MCP_APPS_INVOKE && !!operation && typeof operation === 'object' &&
    'op' in operation && operation.op === 'file-read';
}

export interface McpAppFileBlock {
  offset: number;
  size: number;
  mimeType: string;
  data: string;
  version?: string;
  notModified?: true;
}

const fileVersionPattern = /^[a-f0-9]{64}$/;
export function isMcpAppFileVersion(value: unknown): value is string {
  return typeof value === 'string' && fileVersionPattern.test(value);
}

const fileMimeType = /^[a-z0-9.+-]+\/[a-z0-9.+-]+(?:\s*;\s*[a-z0-9.+-]+\s*=\s*[a-z0-9.+-]+)*$/i;
export function mcpAppFileMimeType(value: string): string {
  return fileMimeType.test(value)
    ? value.replace(/\s*;\s*/g, '; ').replace(/\s*=\s*/g, '=')
    : 'application/octet-stream';
}

export function mcpAppFileUrlPrefix(viewId: string): string {
  return `cindy-mcp-app://${viewId}-view/__cindy/files/`;
}

const fileToken = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function mcpAppFileToken(viewId: string, url: unknown): string | undefined {
  const prefix = mcpAppFileUrlPrefix(viewId);
  if (typeof url !== 'string' || !url.startsWith(prefix)) return;
  const token = url.slice(prefix.length);
  return fileToken.test(token) ? token : undefined;
}

const pluginFileUriPattern = /^(?:cindy-media:|library:|handoff:)/;
export interface McpAppFileRewriteDetail {
  url?: string;
  size?: number;
  mimeType?: string;
  error?: McpAppRemoteFileError;
}
export type McpAppFileRewriteResult = string | undefined | McpAppFileRewriteDetail;

export function rewriteMcpAppFileUrls<T>(
  value: T,
  rewrite: (url: string, token: string, uri?: string) => McpAppFileRewriteResult,
  viewId: string,
): T {
  let budget = 50_000;
  const visit = (input: unknown, depth: number): unknown => {
    if (--budget < 0 || depth > 32 || !input || typeof input !== 'object') return input;
    if (Array.isArray(input)) return input.map(item => visit(item, depth + 1));
    const object = input as Record<string, unknown>;
    const meta = object.type === 'resource_link' && object._meta && typeof object._meta === 'object'
      ? object._meta as Record<string, unknown> : undefined;
    const file = meta?.['cindy/file'] && typeof meta['cindy/file'] === 'object'
      ? meta['cindy/file'] as Record<string, unknown> : undefined;
    const token = mcpAppFileToken(viewId, file?.url);
    if (meta && file && token) {
      const uri = typeof object.uri === 'string' && pluginFileUriPattern.test(object.uri) ? object.uri : undefined;
      const rewritten = rewrite(file.url as string, token, uri);
      const { 'cindy/file': _file, ...rest } = meta;
      if (typeof rewritten === 'string') {
        return { ...object, _meta: rewritten ? { ...rest, 'cindy/file': { ...file, url: rewritten } } : rest };
      }
      if (rewritten && typeof rewritten === 'object') {
        if (rewritten.url) {
          return {
            ...object,
            _meta: {
              ...rest,
              'cindy/file': {
                ...file,
                ...(rewritten.mimeType !== undefined ? { mimeType: rewritten.mimeType } : {}),
                ...(rewritten.size !== undefined ? { size: rewritten.size } : {}),
                url: rewritten.url,
              },
            },
          };
        }
        if (rewritten.error) {
          const { url: _droppedUrl, ...fileMeta } = file;
          return {
            ...object,
            _meta: {
              ...rest,
              'cindy/file': {
                ...fileMeta,
                ...(rewritten.mimeType !== undefined ? { mimeType: rewritten.mimeType } : {}),
                ...(rewritten.size !== undefined ? { size: rewritten.size } : {}),
                error: rewritten.error,
              },
            },
          };
        }
      }
      return { ...object, _meta: rest };
    }
    return Object.fromEntries(Object.entries(object).map(([key, item]) => [key, visit(item, depth + 1)]));
  };
  return visit(value, 0) as T;
}

export interface McpAppFileTokenEntry {
  token: string;
  uri?: string;
}

export function collectMcpAppFileEntries(value: unknown, viewId: string): Map<string, McpAppFileTokenEntry> {
  const entries = new Map<string, McpAppFileTokenEntry>();
  rewriteMcpAppFileUrls(value, (url, token, uri) => {
    const existing = entries.get(token);
    if (!existing) entries.set(token, { token, ...(uri ? { uri } : {}) });
    else if (!existing.uri && uri) existing.uri = uri;
    return url;
  }, viewId);
  return entries;
}

export function collectMcpAppFileTokens(value: unknown, viewId: string): Set<string> {
  const tokens = new Set<string>();
  rewriteMcpAppFileUrls(value, (url, token) => {
    tokens.add(token);
    return url;
  }, viewId);
  return tokens;
}

export const MCP_APP_CINDY_LINKS = 'cindy/open-link';
export const MCP_APP_COMPOSER_ATTACHMENT_EVENT = 'maker:mcp-apps:composer-attachment';
export type McpAppComposerAttachment = {
  sessionId: string;
  viewId: string;
  requestId: string;
  resourceKey: string;
  kind: 'contains';
} | {
  sessionId: string;
  viewId: string;
  attachment: {
    id: string;
    mcpAppResourceKey: string;
    url?: string;
    originalName?: string;
    name: string;
    path: string;
    ext: string;
    size: number;
    category: 'image' | 'pdf' | 'text';
    mimeType: string;
  };
}
export interface PluginSessionSource {
  instanceId: string;
  name: string;
}

export function parsePluginSessionSource(value: unknown): PluginSessionSource | undefined {
  if (!value || typeof value !== 'object') return;
  const entry = value as Partial<PluginSessionSource>;
  if (typeof entry.instanceId !== 'string' || !entry.instanceId || entry.instanceId.length > 256 ||
      typeof entry.name !== 'string' || !entry.name.trim() || entry.name.length > 200) return;
  return { instanceId: entry.instanceId, name: entry.name };
}

export type PluginSessionFilter = 'all' | 'ordinary' | 'plugins' | PluginSessionSource[];

export function parsePluginSessionFilter(value: unknown): PluginSessionFilter {
  if (value === 'ordinary' || value === 'plugins') return value;
  const sources = Array.isArray(value) ? value.slice(0, 100).flatMap(source => parsePluginSessionSource(source) ?? []) : [];
  return sources.length ? sources : 'all';
}

export function matchesPluginSessionSource(
  session: { source?: string | null; pluginSession?: PluginSessionSource },
  filter: PluginSessionFilter | readonly string[] = 'all',
): boolean {
  if (filter === 'all') return true;
  const page = session.source === 'plugin-page';
  if (filter === 'ordinary') return !page;
  if (filter === 'plugins') return page;
  return page && filter.some(item => (typeof item === 'string' ? item : item.instanceId) === session.pluginSession?.instanceId);
}

export const MCP_APP_CARD = 'mcp-app';
export const MCP_APP_LINK_GRANT_MS = 30_000;
export type PluginInstallationSource = {
  kind: 'official' | 'organization' | 'market' | 'third-party' | 'local' | 'unknown';
  namespace?: string;
};
export function parsePluginInstallationSource(value: unknown): PluginInstallationSource {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { kind: 'unknown' };
  const source = value as Record<string, unknown>;
  if (typeof source.kind !== 'string' || !['official', 'organization', 'market', 'third-party', 'local', 'unknown'].includes(source.kind)) return { kind: 'unknown' };
  if (source.kind === 'organization') return typeof source.namespace === 'string' && source.namespace !== 'local' && /^[a-z0-9][a-z0-9-]*$/.test(source.namespace)
    ? { kind: 'organization', namespace: source.namespace } : { kind: 'unknown' };
  return { kind: source.kind as PluginInstallationSource['kind'] };
}
export function parseMcpAppSource(value: unknown): Pick<PluginInstallationSource, 'kind'> {
  if (value && typeof value === 'object' && !Array.isArray(value) &&
      (value as Record<string, unknown>).kind === 'organization') return { kind: 'organization' };
  return { kind: parsePluginInstallationSource(value).kind };
}

export function parseMcpAppCustomMcp(value: unknown): true | { name: string } | undefined {
  if (value === true) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const name = (value as Record<string, unknown>).name;
  return typeof name === 'string' && name.trim() ? { name } : true;
}

export function isExceptionalPluginSource(source: PluginInstallationSource): boolean {
  return !['official', 'organization', 'market'].includes(source.kind);
}

export function pluginSourceWarningKey(value: unknown): string | undefined {
  const source = parsePluginInstallationSource(value);
  return isExceptionalPluginSource(source) ? `mcpApps.source.${source.kind}` : undefined;
}

export function pluginSourceTooltip(name: string, source: unknown, label: (key: string) => string, page?: string): string {
  const warning = pluginSourceWarningKey(source);
  return (page ? `${page} — ` : '') + name + (warning ? ` · ${label(warning)}` : '');
}

export interface PluginUiSource {
  instanceId: string;
  viewId: string;
}
export interface McpAppLinkAuthorization {
  authorized: true;
  validForMs: number;
}
export function isMcpAppLinkAuthorizationCurrent(value: unknown, elapsedMs: number): boolean {
  if (!value || typeof value !== 'object') return false;
  const grant = value as Partial<McpAppLinkAuthorization>;
  return grant.authorized === true && typeof grant.validForMs === 'number' &&
    Number.isFinite(grant.validForMs) && grant.validForMs > 0 &&
    grant.validForMs <= MCP_APP_LINK_GRANT_MS && elapsedMs >= 0 && elapsedMs < grant.validForMs;
}
export type McpAppHostEvent<T> = { generation?: number } & (
  | { seq: number; message: T; openLink?: never }
  | { seq: number; openLink: { id: string; url: string }; message?: never });
export interface McpAppRecord {
  version: 1;
  serverId: string;
  serverRevision: string;
  resourceUri: string;
  connectionId?: string;
  tool: {
    name: string;
    title?: string;
    inputSchema: { type: 'object'; [key: string]: unknown };
    [key: string]: unknown;
  };
  arguments: Record<string, unknown>;
  result?: {
    content: unknown[];
    structuredContent?: Record<string, unknown>;
    _meta?: Record<string, unknown>;
    isError?: boolean;
    [key: string]: unknown;
  };
  cancelled?: string;
}
export { McpAppSdkCache, MCP_APP_HTML_CACHE_MIN_CHARS, mcpAppSdkCacheText } from './mcpAppSdkCache.js';

export interface McpAppDocument {
  readyWhen?: 'document-load';
  viewPackage?: McpAppViewPackage;
  files?: 1;
  fileCache?: 1;
  fileScope?: string;
  assetEntry?: string;
  sdkRef?: string;
  htmlRef?: string;
  sdk?: { source: string; addons?: {
    'cindy/view-state'?: { source: string; reactSource: string };
    'cindy/composer-attachment'?: { source: string };
  } };
  viewId: string;
  transport?: undefined;
  html: string;
  csp: string;
  prefersBorder: boolean;
  policy?: {
    connectDomains?: string[];
    resourceDomains?: string[];
    frameDomains?: string[];
    baseUriDomains?: string[];
  };
}

export const HOST_APP_SDK_PATH = '/__cindy/sdk/ext-apps/app.js';
export const CINDY_VIEW_STATE_SDK_PATH = '/__cindy/sdk/cindy/view-state.js';
export const CINDY_VIEW_STATE_REACT_SDK_PATH = '/__cindy/sdk/cindy/view-state-react.js';
export const CINDY_COMPOSER_ATTACHMENT_SDK_PATH = '/__cindy/sdk/cindy/composer-attachment.js';
export interface McpAppSandboxView {
  viewId: string;
  transport: 'sandbox';
  prefersBorder: boolean;
  readyWhen?: McpAppDocument['readyWhen'];
}
export type McpAppOpenResult = McpAppDocument | McpAppSandboxView;
export function parseMcpAppRecord(content: unknown): McpAppRecord | undefined {
  if (!content || typeof content !== 'object') return;
  const value = (content as { mcpApp?: unknown }).mcpApp;
  if (!value || typeof value !== 'object') return;
  const record = value as McpAppRecord;
  return record.version === 1 &&
    typeof record.serverId === 'string' &&
    typeof record.serverRevision === 'string' &&
    typeof record.resourceUri === 'string' &&
    record.resourceUri.startsWith('ui://') &&
    typeof record.tool?.name === 'string' &&
    record.tool.inputSchema?.type === 'object' &&
    record.arguments &&
    typeof record.arguments === 'object' &&
    !Array.isArray(record.arguments) &&
    (!record.result || Array.isArray(record.result.content))
    ? record
    : undefined;
}

export function mcpAppHistoryText(record: McpAppRecord): string {
  return (record.result?.content ?? [])
    .flatMap((block) => {
      if (!block || typeof block !== 'object') return [];
      const value = block as { type?: unknown; text?: unknown };
      return value.type === 'text' && typeof value.text === 'string' ? [value.text] : [];
    })
    .join('\n\n');
}

export interface McpAppHistory {
  initialHeight?: number;
  plugin?: { name: string; source?: Pick<PluginInstallationSource, 'kind'> };
  customMcp?: true | { name: string };
  title: string;
  text: string;
}

export function mcpAppInitialHeight(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(80, Math.min(720, Math.round(value))) : undefined;
}

function parseHistoryPlugin(value: unknown): McpAppHistory['plugin'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const plugin = value as Record<string, unknown>;
  if (typeof plugin.name !== 'string') return;
  return { name: plugin.name, ...(plugin.source !== undefined ? { source: parseMcpAppSource(plugin.source) } : {}) };
}

export function parseMcpAppHistory(content: unknown): McpAppHistory | undefined {
  const record = parseMcpAppRecord(content);
  if (record) {
    const plugin = parseHistoryPlugin((record.tool._meta as Record<string, unknown> | undefined)?.['cindy/plugin']);
    const customMcp = parseMcpAppCustomMcp((record.tool._meta as Record<string, unknown> | undefined)?.['cindy/custom-mcp']) ?? true;
    const initialHeight = plugin && mcpAppInitialHeight((record.tool._meta as Record<string, unknown> | undefined)?.['cindy/initial-height']);
    return { ...(initialHeight !== undefined ? { initialHeight } : {}), title: plugin?.name ?? (customMcp !== true ? customMcp.name : typeof record.tool.title === 'string' ? record.tool.title : record.tool.name),
      text: mcpAppHistoryText(record), ...(plugin ? { plugin } : { customMcp }) };
  }
  if (!content || typeof content !== 'object' || Array.isArray(content)) return;
  const value = (content as { mcpAppHistory?: unknown }).mcpAppHistory;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const summary = value as Record<string, unknown>;
  if (summary.version === 1 && typeof summary.title === 'string' && typeof summary.text === 'string') {
    const plugin = parseHistoryPlugin(summary.plugin);
    const customMcp = parseMcpAppCustomMcp(summary.customMcp);
    const initialHeight = plugin && mcpAppInitialHeight(summary.initialHeight);
    return { title: summary.title, text: summary.text, ...(initialHeight !== undefined ? { initialHeight } : {}),
      ...(plugin ? { plugin } : customMcp ? { customMcp } : {}) };
  }
}

export function projectMcpAppContent(content: unknown, marked = false): unknown {
  if (!marked) return content;
  let value = content;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { value = undefined; }
  }
  const history = parseMcpAppHistory(value);
  return { mcpAppHistory: { version: 1, title: history?.title ?? '', text: history?.text ?? '',
    ...(history?.initialHeight !== undefined ? { initialHeight: history.initialHeight } : {}),
    ...(history?.plugin ? { plugin: history.plugin } : {}), ...(history?.customMcp ? { customMcp: history.customMcp } : {}) } };
}

export const MCP_APP_RESOURCE_PRESENTED_SCRIPT = `<script data-cindy-resource-presented>
window.addEventListener('load', () => parent.postMessage({type:'cindy:resource-presented'}, '*'), {once:true});
</script>`;

export const MCP_APP_SANDBOX_SCRIPT = `
const frame=document.createElement('iframe');
frame.setAttribute('sandbox','allow-scripts allow-forms');
frame.setAttribute('allow',"camera 'none'; microphone 'none'; geolocation 'none'; clipboard-write 'none'");
frame.style.cssText='border:0;width:100%;height:100%;display:block';
let loaded=false;
let resourceOrigin='null';
let messageGrantUntil=-1;
const post=message=>window.ReactNativeWebView?window.ReactNativeWebView.postMessage(JSON.stringify({key:bridgeKey,message})):window.parent.postMessage(message,'*');
window.addEventListener('keydown',event=>{
 if(event.key==='Escape'&&!event.isComposing&&!event.repeat&&!event.ctrlKey&&!event.altKey&&!event.metaKey&&!event.shiftKey)
  post({jsonrpc:'2.0',method:'ui/notifications/sandbox-escape',params:{}});
});
window.addEventListener('message',event=>{
 const message=event.data;
 if(event.source===frame.contentWindow){
  // WindowProxy identity survives navigation; a replacement document gets no bridge.
  if(!loaded||event.origin!==resourceOrigin)return;
  if(message?.type==='cindy:resource-presented'){
   post({jsonrpc:'2.0',method:'ui/notifications/sandbox-resource-loaded'});return;
  }
  if(message?.type==='cindy:resource-activation'||message?.type==='cindy:resource-interaction'){
   const now=typeof performance==='object'?performance.now():Date.now();
   if(typeof navigator==='object'&&navigator.userActivation?.isActive)messageGrantUntil=now+10000;
   return;
  }
  if(!message||message.jsonrpc!=='2.0'||typeof message.method==='string'&&message.method.startsWith('ui/notifications/sandbox-'))return;
  const hasActivation=typeof navigator==='object'&&Boolean(navigator.userActivation);
  const userActive=hasActivation&&Boolean(navigator.userActivation.isActive);
  const now=typeof performance==='object'?performance.now():Date.now();
  if(message.method==='ui/initialize'){
   messageGrantUntil=-1;
  }else if(message.method==='ui/message'){
   if(hasActivation&&!userActive&&now>messageGrantUntil){
    if('id' in message)frame.contentWindow?.postMessage({jsonrpc:'2.0',id:message.id,error:{code:-32000,message:'MCP_APP_USER_ACTION_REQUIRED'}},resourceOrigin==='null'?'*':resourceOrigin);
    return;
   }
   messageGrantUntil=-1;
  }else if(userActive){
   messageGrantUntil=now+10000;
  }
  post(message);return;
 }
 if(!message||message.jsonrpc!=='2.0'||event.source!==window.parent&&event.source!==window)return;
 if(message.method==='ui/notifications/sandbox-resource-ready'){
  if(loaded)return;
  const resourceUrl=typeof expectedResourceUrl==='string'?expectedResourceUrl:message.params.resourceUrl;
  if(resourceUrl){
   const resource=new URL(resourceUrl),proxy=new URL(window.location.href);
   if(!['http:','https:','cindy-mcp-app:'].includes(resource.protocol)||resource.username||resource.password||
    resource.protocol===proxy.protocol&&resource.host===proxy.host)return;
   // URL.origin can be null for Electron's registered custom scheme.
   resourceOrigin=resource.protocol+'//'+resource.host;
   frame.setAttribute('sandbox','allow-scripts allow-same-origin allow-forms');frame.src=resource.href;
  }
  else{frame.srcdoc=message.params.html;}
  loaded=true;
  document.body.appendChild(frame);return;
 }
 if(loaded)frame.contentWindow?.postMessage(message,resourceOrigin==='null'?'*':resourceOrigin);
});
post({jsonrpc:'2.0',method:'ui/notifications/sandbox-proxy-ready',params:{}});
`;
export function mcpAppSandboxDocument(nativeBridgeKey = '', resourceUrl?: string): string {
  const key = JSON.stringify(nativeBridgeKey).replace(/</g, '\\u003c');
  const resource = JSON.stringify(resourceUrl ?? null).replace(/</g, '\\u003c');
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body{margin:0;width:100%;height:100%;overflow:hidden}</style></head><body><script>const bridgeKey=${key};const expectedResourceUrl=${resource};${MCP_APP_SANDBOX_SCRIPT}</script></body></html>`;
}
export function mcpAppNativeResource(html: string, csp: string): string {
  const escaped = csp.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="${escaped}">${html}`;
}
export function mcpAppFrameUrlAllowed(value: string, domains: readonly string[] = []): boolean {
  if (value === 'about:blank' || value === 'about:srcdoc') return true;
  try {
    const url = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return false;
    return domains.some((domain) => {
      const wildcard = domain.includes('://*.');
      const anyPort = /:\*\/?$/.test(domain);
      const source = new URL(domain.replace('://*.', '://').replace(/:\*(\/?$)/, '$1'));
      return (
        source.protocol === url.protocol &&
        (anyPort || source.port === url.port) &&
        (wildcard ? url.hostname.endsWith('.' + source.hostname) : url.hostname === source.hostname)
      );
    });
  } catch {
    return false;
  }
}

export { decodeAssetPath, pluginAssetType } from './mcpAppPackageAssets.js';

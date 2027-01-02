import { assertMcpAppCardSource, assertMcpAppServerSource, assertMcpAppSessionOpen, assertMcpAppSessionOwner, isMcpAppDocumentCurrent, mcpAppViewOpenKey, ownsMcpAppView, type McpAppViewSession } from './viewSessionCore.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';
import { isCanonicalBase64 } from '@cindy/maker-shared';
import { ComposerDragTickets, DRAG_TICKET_METHOD, DRAG_TICKETS_INVALIDATED, invalidDragTicket } from './composerDrag.js';
import { VIEW_STATE_KEY, VIEW_STATE_METHOD, VIEW_STATE_CAPABILITY, ViewStateWriter, viewStateError, viewStateSnapshot, type ViewStateStorage } from './viewState.js';
import { createLogger } from '../logger.js';
import { loadHostAppSdkAsset } from './hostSdk.js';
import { GHOST_PIPE_CALL_MAX_TOTAL_MS } from '../../shared/ghost.js';
import { pagePermissionGrants } from './pagePermissions.js';
import { createPluginAssets } from './pluginAssets.js';
import { buildViewPackage, guardViewPackageReply, viewPackagesEnabled } from './viewPackage.js';
import { MCP_APP_VIEW_PACKAGE_BLOCK_BYTES, type McpAppViewPackage } from '@cindy/maker-shared/mcp-apps';
import {
  MCP_APP_CONTENT_HASH_MAX_HEADER,
  MCP_APP_FILE_VERSION_HEADER,
  PluginAppFiles,
  grantViewResource,
  type PluginFileAccess,
} from './pluginFiles.js';
import { withPluginPageTicket, createPageProgressRelay } from './pluginPageCall.js';
import type { saveAppDownload } from './downloadFile.js';
import type { AgentInputSerializedFile } from '../../shared/agentInputQueue.js';
import { PLUGIN_PAGE_TICKET } from './pluginServer.js';
import { randomUUID, randomBytes, createHmac, createHash } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { AppBridge, type McpUiHostContext } from '@modelcontextprotocol/ext-apps/app-bridge';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  JSONRPCMessageSchema,
  CallToolResultSchema,
  ListToolsRequestSchema,
  type JSONRPCMessage,
  type Tool,
  type CallToolResult,
  type Progress,
  type ProgressNotification,
} from '@modelcontextprotocol/sdk/types.js';
import type { McpAppRecord, McpAppDocument } from '../../shared/mcpApps.js';
import { MCP_APP_FILE_BLOCK_BYTES, MCP_APP_FILE_CACHE_HASH_MAX_BYTES, isMcpAppFileVersion, type McpAppFileBlock, MCP_APP_OFFSCREEN_KEEP_MS, MCP_APP_HIDDEN_CARD_KEEP_MS, MCP_APP_HIDDEN_PAGE_KEEP_MS, MCP_APP_WINDOW_RETENTION_LIMIT, compareMcpAppRetention, type McpAppRetentionOrder, hasExecutionComputerFile, MCP_APP_LINK_GRANT_MS, type McpAppLinkAuthorization } from '../../shared/mcpApps.js';
import { decideMcpAppRetention, decideMcpAppViewSlot, type McpAppRetentionEntry } from '../../shared/mcpAppRetention.js';
import type { McpAppMessageGuard, McpAppMessageSource } from './message.js';
import { AppConnection, sharedPluginConnection, type AppServerConfig } from './connection.js';
import {
  appCsp,
  boundedAppRecord,
  readAppResource,
  safeAppLink,
  toolVisibleTo,
  uiToolUri,
  MCP_APPS_MAX_BYTES,
  MCP_APPS_MAX_REMOTE_BYTES,
} from './protocol.js';
import { OwnerScopedAppResourceCache } from './appResourceCache.js';

const VIEW_PACKAGE_TTL_MS = 60_000;
const MAX_PREPARED_VIEW_PACKAGES = 4;

const MCP_APP_TOOL_TIMEOUT_MS = 30 * 60_000;
export const MCP_APP_COMPOSER_ATTACHMENT_KEY = 'cindy/composer-attachment';
export const MCP_APP_COMPOSER_ATTACHMENT_METHOD = 'cindy/composer-attachment/add';
export const MCP_APP_COMPOSER_ATTACHMENT_MAX_BYTES = 64 * 1024 * 1024;
const MCP_APP_COMPOSER_ATTACHMENT_RATE_LIMIT = 10;
const MCP_APP_COMPOSER_ATTACHMENT_WINDOW_MS = 60_000;
const MCP_APP_MESSAGE_WINDOW_MS = 60_000;
const MCP_APP_MESSAGE_RATE_LIMIT_PER_VIEW = 6;
const MCP_APP_MESSAGE_RATE_LIMIT_PER_SESSION = 12;
const MAX_COMPOSER_DUPLICATE_RECEIPTS = 512;
const MCP_APP_COMPOSER_ATTACHMENTS_PER_VIEW = 32;
const MCP_APP_COMPOSER_ATTACHMENT_BYTES_PER_VIEW = 512 * 1024 * 1024;

export function validateComposerAttachment(bytes: Uint8Array, mimeType: string): {
  category: 'image' | 'pdf' | 'text';
  mimeType: string;
} {
  if (bytes.byteLength < 1 || bytes.byteLength > MCP_APP_COMPOSER_ATTACHMENT_MAX_BYTES)
    throw new Error('MCP_APP_COMPOSER_ATTACHMENT_TOO_LARGE');
  const normalizedMimeType = mimeType.split(';', 1)[0]!.trim().toLowerCase();
  const category = normalizedMimeType.startsWith('image/') ? 'image'
    : normalizedMimeType === 'application/pdf' ? 'pdf'
      : normalizedMimeType === 'text/plain' ? 'text' : undefined;
  if (!category) throw new Error('MCP_APP_COMPOSER_ATTACHMENT_UNSUPPORTED_TYPE');
  const isPng = bytes.length >= 8 && bytes.slice(0, 8).every((value, index) => value === [137, 80, 78, 71, 13, 10, 26, 10][index]);
  const isJpeg = bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8;
  const isGif = bytes.length >= 6 && (new TextDecoder().decode(bytes.slice(0, 6)) === 'GIF89a' || new TextDecoder().decode(bytes.slice(0, 6)) === 'GIF87a');
  const isWebp = bytes.length >= 12 && new TextDecoder().decode(bytes.slice(0, 4)) === 'RIFF' && new TextDecoder().decode(bytes.slice(8, 12)) === 'WEBP';
  const isPdf = bytes.length >= 5 && new TextDecoder().decode(bytes.slice(0, 5)) === '%PDF-';
  if ((category === 'image' && !(isPng || isJpeg || isGif || isWebp)) || (category === 'pdf' && !isPdf))
    throw new Error('MCP_APP_COMPOSER_ATTACHMENT_CONTENT_MISMATCH');
  if (category === 'text') {
    if (bytes.includes(0)) throw new Error('MCP_APP_COMPOSER_ATTACHMENT_CONTENT_MISMATCH');
    try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { throw new Error('MCP_APP_COMPOSER_ATTACHMENT_CONTENT_MISMATCH'); }
  }
  if (category === 'image') {
    const imageType = isPng ? 'image/png' : isJpeg ? 'image/jpeg' : isGif ? 'image/gif' : 'image/webp';
    return { category, mimeType: imageType };
  }
  return { category, mimeType: normalizedMimeType };
}

function composerAttachmentUriAllowed(uri: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(uri) && !/^(?:https?|file|ui):/i.test(uri);
}

function composerAttachmentNameAllowed(name: string): boolean {
  return name.length > 0 && name.length <= 200 && !/[\\/\0]/.test(name);
}

function collectComposerAttachmentResources(value: unknown, grants: Set<string>, depth = 0, seen = new Set<object>()): void {
  if (depth > 32 || !value || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectComposerAttachmentResources(item, grants, depth + 1, seen);
  } else {
    const object = value as Record<string, unknown>;
    if (object.type === 'resource_link' && typeof object.uri === 'string' && composerAttachmentUriAllowed(object.uri))
      grantViewResource(grants, object.uri);
    for (const item of Object.values(object)) collectComposerAttachmentResources(item, grants, depth + 1, seen);
  }
  seen.delete(value);
}

async function readResourceBytes(result: unknown, uri: string): Promise<{ bytes: Uint8Array; mimeType?: string }> {
  if (!result || typeof result !== 'object') throw new Error('MCP_APP_COMPOSER_ATTACHMENT_INVALID_RESOURCE');
  const contents = (result as { contents?: unknown }).contents;
  if (!Array.isArray(contents)) throw new Error('MCP_APP_COMPOSER_ATTACHMENT_INVALID_RESOURCE');
  const item = contents.find(value => value && typeof value === 'object' && (value as { uri?: unknown }).uri === uri) as Record<string, unknown> | undefined;
  if (!item) throw new Error('MCP_APP_COMPOSER_ATTACHMENT_RESOURCE_NOT_FOUND');
  const mimeType = typeof item.mimeType === 'string' ? item.mimeType : undefined;
  if (typeof item.blob === 'string') {
    if (Buffer.byteLength(item.blob, 'base64') > MCP_APP_COMPOSER_ATTACHMENT_MAX_BYTES)
      throw new Error('MCP_APP_COMPOSER_ATTACHMENT_TOO_LARGE');
    if (!isCanonicalBase64(item.blob))
      throw new Error('MCP_APP_COMPOSER_ATTACHMENT_INVALID_RESOURCE');
    try {
      const decoded = Buffer.from(item.blob, 'base64');
      if (decoded.toString('base64') !== item.blob) throw new Error('MCP_APP_COMPOSER_ATTACHMENT_INVALID_RESOURCE');
      return { bytes: Uint8Array.from(decoded), mimeType };
    }
    catch { throw new Error('MCP_APP_COMPOSER_ATTACHMENT_INVALID_RESOURCE'); }
  }
  if (typeof item.text === 'string') {
    if (Buffer.byteLength(item.text, 'utf8') > MCP_APP_COMPOSER_ATTACHMENT_MAX_BYTES)
      throw new Error('MCP_APP_COMPOSER_ATTACHMENT_TOO_LARGE');
    return { bytes: new TextEncoder().encode(item.text), mimeType: mimeType ?? 'text/plain' };
  }
  throw new Error('MCP_APP_COMPOSER_ATTACHMENT_INVALID_RESOURCE');
}

const isWindowCaller = (caller: string) => caller.startsWith('window:');
const isLocalCaller = (caller: string) => caller.startsWith('renderer:') || isWindowCaller(caller);

export interface LocalPluginEnvironment {
  read(): { region: 'cn' | 'global'; window: { visible: boolean; focused: boolean } };
  subscribe(changed: () => void): () => void;
}

export interface McpAppsHostDeps {
  onPluginInteraction?(id: string): void;
  retentionV2?: boolean;
  paused?(): boolean;
  localPluginEnvironment(caller: string): LocalPluginEnvironment | undefined;
  pluginFiles?: PluginFileAccess;
  owner(): object | undefined;
  config(id: string): AppServerConfig | undefined;
  revisionKey?(): string;
  viewState?(owner: object, sessionId: string, clientId: string, record: McpAppRecord): ViewStateStorage;
  readCard(sessionId: string, clientId: string, localComposer?: boolean): Promise<McpAppRecord>;
  writeCard(sessionId: string, clientId: string, record: McpAppRecord): Promise<void>;
  authorizeTool(
    sessionId: string,
    tool: Tool,
    args: Record<string, unknown>,
    signal: AbortSignal,
    source?: { clientId: string; serverId: string; title: string; caller?: string },
  ): Promise<void>;
  captureNewInput?: () => () => void;
  sendMessage(
    sessionId: string,
    record: McpAppRecord | McpAppMessageSource,
    content: unknown[],
    assertCurrent: McpAppMessageGuard,
    files?: AgentInputSerializedFile[],
  ): Promise<void>;
  downloadFile?(input: Omit<Parameters<typeof saveAppDownload>[0], 'showSaveDialog'> & { caller: string }): Promise<{ isError?: boolean }>;
  composerDrag?: (sessionId: string, caller: string) => boolean | Promise<boolean>;
  composerCaller?: (caller: string) => boolean;
  hasComposerAttachment?(input: { caller: string; sessionId: string; viewId: string; resourceKey: string;
    signal: AbortSignal; assertCurrent(): Promise<void> }): Promise<boolean>;
  sendComposerAttachment?(input: {
    caller: string;
    sessionId: string;
    viewId: string;
    resourceKey: string;
    name: string;
    mimeType: string;
    size: number;
    bytes: Uint8Array;
    assertCurrent(): Promise<void>;
  }): Promise<void>;
  disposeDocument?(viewId: string, reason?: 'MCP_PLUGIN_UNAVAILABLE'): void;
  connection?(config: AppServerConfig): AppConnection;
  audit?(method: string): void;
}

export interface McpAppModelContext {
  text: string;
  assertCurrent(): Promise<void>;
  consume(): void;
}

export interface McpAppResourceBinding {
  pluginSession?: true;
  messageDisplay?: true;
  remoteDeviceId?: string;
  readyWhen?: McpAppDocument['readyWhen'];
  config?: AppServerConfig;
  id: string;
  title: string;
  serverId: string;
  serverRevision: string;
  resourceUri: string;
  assertCurrent(): void | Promise<void>;
  assertBindingCurrent?(): void | Promise<void>;
  assertOperation?(): Promise<void>;
  projectContext?(context: McpUiHostContext): Record<string, unknown>;
  observeContext?(changed: () => void, signal: AbortSignal): Promise<() => void>;
  hostTools?: Tool[];
  callHostTool?(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<CallToolResult>;
}

class ViewTransport implements Transport {
  onmessage?: Transport['onmessage'];
  onerror?: Transport['onerror'];
  onclose?: Transport['onclose'];
  seq = 0;
  hiddenContextSeq = 0;
  readonly events: import('../../shared/mcpApps.js').McpAppHostEvent<JSONRPCMessage>[] = [];
  private bytes = 2;
  private wake?: () => void;
  private failed = false;
  private localFilesUnavailable = false;
  private closed = false;
  private discardedThrough = 0;
  private generation = 0;
  constructor(private readonly maxBytes: number, private readonly localFilesAllowed = true) {}
  async start(): Promise<void> {}
  async send(message: JSONRPCMessage): Promise<void> {
    this.enqueue({ seq: ++this.seq, generation: this.generation, message });
    if ('method' in message && message.method === 'ui/notifications/host-context-changed' &&
        (message.params?.cindy as { window?: { visible?: boolean } } | undefined)?.window?.visible === false)
      this.hiddenContextSeq = this.seq;
  }
  openLink(id: string, url: string): void {
    this.enqueue({ seq: ++this.seq, generation: this.generation, openLink: { id, url } });
  }
  private enqueue(event: (typeof this.events)[number]): void {
    if (!this.localFilesAllowed && hasExecutionComputerFile(event)) {
      this.localFilesUnavailable = true;
      this.wake?.();
      return;
    }
    const bytes =
      this.bytes + Buffer.byteLength(JSON.stringify(event)) + (this.events.length ? 1 : 0);
    if (this.failed || bytes > this.maxBytes || this.events.length >= 256) {
      this.failed = true;
      this.wake?.();
      return;
    }
    this.bytes = bytes;
    this.events.push(event);
    this.wake?.();
  }
  async poll(after: number): Promise<(typeof this.events)[number][]> {
    if (this.closed) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
    if (this.localFilesUnavailable) throw new Error('MCP_APP_FILES_LOCAL_ONLY');
    if (this.failed) throw new Error('MCP_APP_BACKPRESSURE');
    while (this.events[0]?.seq <= after) {
      const event = this.events.shift()!;
      this.bytes -= Buffer.byteLength(JSON.stringify(event)) + (this.events.length ? 1 : 0);
    }
    if (!this.events.length) {
      if (this.wake) throw new Error('MCP_APP_POLL_ALREADY_PENDING');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.wake = undefined;
          resolve();
        }, 10_000);
        this.wake = () => {
          clearTimeout(timer);
          this.wake = undefined;
          resolve();
        };
      });
    }
    if (this.closed) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
    if (this.localFilesUnavailable) throw new Error('MCP_APP_FILES_LOCAL_ONLY');
    if (this.failed) throw new Error('MCP_APP_BACKPRESSURE');
    return this.events.filter((event) => event.seq > after);
  }
  discardDocumentEvents(generation: number): void {
    this.generation = generation;
    this.discardedThrough = this.seq;
    this.hiddenContextSeq = 0;
    this.events.length = 0;
    this.bytes = 2;
    this.failed = false;
    this.localFilesUnavailable = false;
  }
  currentEvents(events: (typeof this.events)): typeof this.events {
    return events.filter(event => event.seq > this.discardedThrough);
  }
  async close(): Promise<void> {
    this.closed = true;
    this.wake?.();
    this.onclose?.();
  }
}

const VIEW_CLOSE_TIMEOUT_MS = 1_000;

function isViewStateSave(message: JSONRPCMessage): boolean {
  return 'method' in message && [VIEW_STATE_METHOD, 'ui/set-view-state'].includes(message.method);
}

function validViewStateParams(params: unknown, exact = false): params is { state: unknown } {
  return !!params && typeof params === 'object' && (!exact || !Array.isArray(params)) &&
    Object.hasOwn(params, 'state') && (!exact || Object.keys(params).length === 1);
}

function partitionSuspendedViewStateSaves(messages: JSONRPCMessage[], exact = false): {
  validSaves: JSONRPCMessage[];
  invalidSaves: JSONRPCMessage[];
} {
  const validSaves: JSONRPCMessage[] = [];
  const invalidSaves: JSONRPCMessage[] = [];
  for (const message of messages) {
    if (!('method' in message) || !isViewStateSave(message) || !('id' in message) || message.id === undefined) continue;
    const params = 'params' in message ? message.params : undefined;
    try {
      if ((exact && message.method !== VIEW_STATE_METHOD) || !validViewStateParams(params, exact))
        throw viewStateError('CINDY_VIEW_STATE_INVALID');
      viewStateSnapshot(params.state);
      validSaves.push(message);
    } catch {
      invalidSaves.push(message);
    }
  }
  return { validSaves, invalidSaves };
}

interface View extends McpAppViewSession {
  suspended: boolean;
  hiddenSuspended?: boolean;
  resuming?: boolean;
  closing: boolean;
  closingSave?: boolean;
  retainedClose?: { teardownId?: string | number; saveId?: string | number };
  contextDirty?: boolean;
  closingState?: { id: string | number; aliases: Array<string | number>; complete(): void };
  closingStateInvalid?: JSONRPCMessage[];
  suspendedMessages: JSONRPCMessage[];
  suspendedBytes: number;
  resumeWaiters: Set<{ resolve(): void; reject(error: unknown): void }>;
  deferredNotifications: Map<string, import('@modelcontextprotocol/sdk/types.js').Notification>;

  files?: PluginAppFiles;
  fileCache?: boolean;
  assets?: ReturnType<typeof createPluginAssets>;
  viewPackage?: {
    description: McpAppViewPackage;
    bytes?: Buffer;
    mountAuthorized?: true;
    expiresAt: number;
    generation: number;
  };
  clientId: string;
  record?: McpAppRecord;
  resourceBinding?: McpAppResourceBinding;
  serverId: string;
  serverRevision: string;
  connection: AppConnection;
  bridge: AppBridge;
  transport: ViewTransport;
  initialized: boolean;
  documentTransport: Transport;
  documentReady: Promise<void>;
  restartDocument(): Promise<void>;
  initializeState(id: string | number): Promise<void>;
  flushViewState(state: unknown, guard: () => void): Promise<void> | undefined;
  resetEpoch: number;
  revokeEpoch: number;
  inputSent: boolean;
  resultSent: boolean;
  context: McpUiHostContext;
  lastUsed: number;
  unlisten: (() => void)[];
  stopContext?: () => void;
  localEnvironment?: LocalPluginEnvironment;
  links: Map<string, { url: string; claim: () => void; resolve: (success: boolean) => void }>;
  parseCindyLink?: (url: string) => string | undefined;
  composerDrag?: ComposerDragTickets;
  composerAttachmentResources: Set<string>;
  composerAttachmentInFlight: boolean;
  composerAttachmentTimes: number[];
  composerAttachmentTotal: { count: number; bytes: number };
  composerAttachmentReceipts: Set<string>;
  composerDuplicateReceipts: Set<string>;
  messageInFlightGeneration?: number;
  messageTimes: number[];
}

const DESKTOP_RETENTION_LIMIT = 4;
const transientRevisionKey = randomBytes(32).toString('hex');
export function appServerRevision(config: AppServerConfig, key = transientRevisionKey): string {
  return createHmac('sha256', key)
    .update('cindy:mcp-app-server-revision:v1\0')
    .update(JSON.stringify(config.plugin ? [config.id, config.transport, config.plugin.instance, config.plugin.revision, config.plugin.packageSha256, config.plugin.directory, config.url] : [config.id, config.url, config.transport, config.headers]))
    .digest('hex');
}

export class McpAppsHost {
  private readonly messageAdmission = new AsyncLocalStorage<() => void>();
  private readonly suspendedAdmission = new WeakMap<JSONRPCMessage, () => void>();
  private readonly sessionMessageTimes = new Map<string, { owner: object; times: number[] }>();
  private readonly views = new Map<string, View>();
  private readonly retainedViews = new Map<View, McpAppRetentionOrder & { expiresAt: number; timer: ReturnType<typeof setTimeout>; finish(evict: boolean): void; entry?: McpAppRetentionEntry<object> }>();
  private readonly waitingForRetention = new Set<{ owner: object; caller: string }>();
  private readonly opening = new Map<
    string,
    { owner: object; caller: string; abort: AbortController }
  >();
  private readonly cancelledOpens = new Map<string, { owner: object; until: number }>();
  private readonly connections = new Map<
    string,
    { owner: object; connection: AppConnection; retired?: boolean; revoking?: Promise<void> }
  >();
  private readonly contexts = new Map<
    string,
    {
      owner: object;
      sessionId: string;
      clientId: string;
      serverId: string;
      revision: string;
      value: unknown;
      assertSource?: () => Promise<void>;
    }
  >();
  private readonly stateWriters = new Set<{
    owner: object; sessionId: string; clientId: string; writer: ViewStateWriter;
  }>();
  private resetEpoch = 0;
  private readonly serverRevokeEpoch = new Map<string, number>();
  private readonly connectionIds = new WeakMap<AppConnection, string>();
  private readonly resourceCache = new OwnerScopedAppResourceCache<{
    html: string; hostFullscreenButton: boolean; meta: import('@modelcontextprotocol/ext-apps').McpUiResourceMeta;
    policy: ReturnType<typeof appCsp>;
  }>();
  private sweepTimer?: ReturnType<typeof setInterval>;
  private readonly preparedViewPackages = new Set<View>();
  constructor(private readonly deps: McpAppsHostDeps) {}

  serverRevision(config: AppServerConfig): string {
    return appServerRevision(config, this.deps.revisionKey?.());
  }

  captureOwner(): object {
    const owner = this.deps.owner();
    if (!owner) throw new Error('MCP_APP_OWNER_UNAVAILABLE');
    return owner;
  }

  async callPluginAction(_caller: string, sessionId: string | null, source: {
    config: AppServerConfig; id: string; title: string; deviceId?: string; attachmentBytes?: Uint8Array;
    usageSource?: 'user' | 'automatic'; assertCurrent(): void | Promise<void>;
  }, name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<CallToolResult> {
    const owner = this.captureOwner();
    const assertCurrent = async () => {
      signal.throwIfAborted();
      this.assertOwner(owner);
      await source.assertCurrent();
    };
    await assertCurrent();
    const config = source.config;
    if (!config?.plugin) throw new Error('MCP_PLUGIN_UNAVAILABLE');
    const connection = this.deps.connection?.(config) ?? sharedPluginConnection(config, owner);
    if (!this.deps.connection) this.registerConnection(connection, owner);
    const target = (await connection.tools(signal)).find(tool => tool.name === name && toolVisibleTo(tool, 'app'));
    if (!target) throw new Error('MCP_APP_TOOL_NOT_VISIBLE');
    await assertCurrent();
    const client = await connection.getClient(signal);
    return withPluginPageTicket({ instance: config.plugin.instance, revision: config.plugin.revision,
      sessionId, ...(source.deviceId ? { deviceId: source.deviceId } : {}), clientId: source.id, tool: name, assertCurrent,
      usageSource: source.usageSource ?? 'user',
      ...(source.attachmentBytes ? { attachmentBytes: source.attachmentBytes } : {}) }, async ticket => {
      const result = await client.callTool({ name, arguments: args, _meta: { [PLUGIN_PAGE_TICKET]: ticket } },
        CallToolResultSchema, { signal, timeout: GHOST_PIPE_CALL_MAX_TOTAL_MS });
      await assertCurrent();
      return result as CallToolResult;
    });
  }

  assertOwner(owner: object): void {
    assertMcpAppSessionOwner(this.deps.owner(), owner);
  }

  registerConnection(connection: AppConnection, owner = this.captureOwner()): string {
    this.assertOwner(owner);
    const existing = this.connectionIds.get(connection);
    if (existing && this.connections.has(existing)) return existing;
    if (this.connections.size >= 256) throw new Error('MCP_APP_CONNECTION_LIMIT');
    const id = randomUUID();
    this.connections.set(id, { owner, connection });
    this.connectionIds.set(connection, id);
    return id;
  }

  async releaseConnection(connection: AppConnection): Promise<void> {
    if (connection.config?.plugin) return;
    const id = this.connectionIds.get(connection);
    const entry = id ? this.connections.get(id) : undefined;
    if (entry) entry.retired = true;
    if ([...this.views.values()].some((view) => view.connection === connection)) return;
    if (id) this.connections.delete(id);
    await connection.close();
  }

  async open(
    caller: string,
    sessionId: string,
    clientId: string,
    hostContext: McpUiHostContext,
    openId?: string,
    resolveSdkRef?: (sdk: NonNullable<McpAppDocument['sdk']>) => string | undefined,
    acceptsViewPackage = false,
    acceptsFiles = false,
    resolveHtmlRef?: (html: string) => string | undefined,
    acceptsFileCache = false,
  ): Promise<McpAppDocument> {
    return this.openSource(caller, sessionId, clientId, hostContext, openId, undefined, resolveSdkRef, acceptsViewPackage, acceptsFiles, resolveHtmlRef, acceptsFileCache);
  }

  async openResource(
    caller: string,
    sessionId: string | null,
    binding: McpAppResourceBinding,
    hostContext: McpUiHostContext,
    openId?: string,
    resolveSdkRef?: (sdk: NonNullable<McpAppDocument['sdk']>) => string | undefined,
    acceptsViewPackage = false,
  ): Promise<McpAppDocument> {
    return this.openSource(caller, sessionId, binding.id, hostContext, openId, binding, resolveSdkRef, acceptsViewPackage);
  }

  private async openSource(
    caller: string,
    sessionId: string | null,
    clientId: string,
    hostContext: McpUiHostContext,
    openId?: string,
    resourceBinding?: McpAppResourceBinding,
    resolveSdkRef?: (sdk: NonNullable<McpAppDocument['sdk']>) => string | undefined,
    acceptsViewPackage = false,
    acceptsFiles = false,
    resolveHtmlRef?: (html: string) => string | undefined,
    acceptsFileCache = false,
  ): Promise<McpAppDocument> {
    const owner = this.captureOwner();
    const key = mcpAppViewOpenKey(caller, sessionId, openId ?? randomUUID());
    this.pruneCancelledOpens();
    if (this.cancelledOpens.get(key)?.owner === owner) throw new Error('MCP_APP_OPEN_CANCELLED');
    if (this.opening.has(key) || this.opening.size >= 256) throw new Error('MCP_APP_VIEW_LIMIT');
    const pending = { owner, caller, abort: new AbortController() };
    this.opening.set(key, pending);
    const timer = setTimeout(() => pending.abort.abort(new Error('MCP_APP_OPEN_TIMEOUT')), 90_000);
    let onAbort!: () => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(pending.abort.signal.reason);
      pending.abort.signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      return await Promise.race([
        this.openView(owner, caller, sessionId, clientId, hostContext, pending.abort.signal, openId, resourceBinding, resolveSdkRef, acceptsViewPackage, acceptsFiles, resolveHtmlRef, acceptsFileCache),
        cancelled,
      ]);
    } finally {
      clearTimeout(timer);
      pending.abort.signal.removeEventListener('abort', onAbort);
      if (this.opening.get(key) === pending) this.opening.delete(key);
    }
  }

  async cancelOpen(caller: string, sessionId: string | null, openId: string): Promise<void> {
    const key = mcpAppViewOpenKey(caller, sessionId, openId);
    this.pruneCancelledOpens();
    if (this.cancelledOpens.size >= 512)
      this.cancelledOpens.delete(this.cancelledOpens.keys().next().value!);
    this.cancelledOpens.set(key, { owner: this.captureOwner(), until: Date.now() + 180_000 });
    const pending = this.opening.get(key);
    if (pending && pending.owner === this.deps.owner())
      pending.abort.abort(new Error('MCP_APP_OPEN_CANCELLED'));
    for (const [id, view] of this.views) {
      if (ownsMcpAppView(view, this.deps.owner(), caller, sessionId) && view.openId === openId)
        await this.disposeView(id, view);
    }
  }

  async releaseCaller(caller: string): Promise<void> {
    for (const waiter of this.waitingForRetention) if (waiter.caller === caller) this.waitingForRetention.delete(waiter);
    for (const pending of this.opening.values())
      if (pending.caller === caller) pending.abort.abort(new Error('MCP_APP_OPEN_CANCELLED'));
    const targets = [...this.views].filter(([, view]) => view.caller === caller);
    const saves: Promise<void>[] = [];
    for (const [id, view] of targets) {
      const flush = this.flushSuspendedViewStateOnRelease(id, view);
      if (flush) saves.push(flush);
    }
    const disposals = targets.map(([id, view]) => this.disposeView(id, view));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.all([
        Promise.allSettled(disposals),
        saves.length ? Promise.race([
          Promise.allSettled(saves),
          new Promise<void>(resolve => { timer = setTimeout(resolve, VIEW_CLOSE_TIMEOUT_MS); }),
        ]) : undefined,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private flushSuspendedViewStateOnRelease(id: string, view: View): Promise<void> | undefined {
    if ((!view.suspended && !view.resuming) || view.closing || view.retainedClose || !view.suspendedMessages.length)
      return undefined;
    const serverId = view.connection.config?.id ?? view.serverId;
    const isReleaseViewCurrent = () =>
      this.resetEpoch === view.resetEpoch &&
      (this.serverRevokeEpoch.get(serverId) ?? 0) === view.revokeEpoch &&
      !this.connections.get(this.connectionIds.get(view.connection) ?? '')?.revoking;
    if (!isReleaseViewCurrent())
      return undefined;
    try { this.view(view.caller, view.sessionId, id); }
    catch { return undefined; }
    const { validSaves } = partitionSuspendedViewStateSaves(view.suspendedMessages, true);
    const finalSave = validSaves.at(-1) as (JSONRPCMessage & { params: { state: unknown } }) | undefined;
    if (!finalSave) return undefined;
    const flush = view.flushViewState(finalSave.params.state, () => {
      if (!isReleaseViewCurrent())
        throw viewStateError('MCP_APP_CARD_UNAVAILABLE');
      this.assertOwner(view.owner);
      this.assertViewServer(view);
    });
    if (flush) view.closing = true;
    return flush;
  }

  private pruneCancelledOpens(): void {
    for (const [key, entry] of this.cancelledOpens)
      if (entry.owner !== this.deps.owner() || entry.until <= Date.now())
        this.cancelledOpens.delete(key);
  }

  private async openView(
    owner: object,
    caller: string,
    sessionId: string | null,
    clientId: string,
    hostContext: McpUiHostContext,
    signal: AbortSignal,
    openId?: string,
    resourceBinding?: McpAppResourceBinding,
    resolveSdkRef?: (sdk: NonNullable<McpAppDocument['sdk']>) => string | undefined,
    acceptsViewPackage = false,
    acceptsFiles = false,
    resolveHtmlRef?: (html: string) => string | undefined,
    acceptsFileCache = false,
  ): Promise<McpAppDocument> {
    const assertOpeningCurrent = () => {
      signal.throwIfAborted();
      this.assertOwner(owner);
    };
    await this.sweep();
    assertOpeningCurrent();
    if (this.callerAtViewLimit(caller))
      throw new Error('MCP_APP_VIEW_LIMIT');
    if (!resourceBinding) assertMcpAppSessionOpen(sessionId, true);
    let record = resourceBinding ? undefined : await this.deps.readCard(sessionId!, clientId);
    await resourceBinding?.assertCurrent();
    await resourceBinding?.assertOperation?.();
    assertOpeningCurrent();
    const serverId = resourceBinding?.serverId ?? record!.serverId;
    const serverRevision = resourceBinding?.serverRevision ?? record!.serverRevision;
    const resourceUri = resourceBinding?.resourceUri ?? record!.resourceUri;
    const config = resourceBinding?.config ?? this.deps.config(serverId);
    assertMcpAppServerSource(config, serverRevision, candidate => this.serverRevision(candidate), sessionId);
    const assertOpeningSource = () => {
      assertOpeningCurrent();
      assertMcpAppServerSource(resourceBinding?.config ?? this.deps.config(serverId),
        serverRevision, candidate => this.serverRevision(candidate), sessionId);
    };
    const remote = caller.startsWith('device:');
    const page = config.plugin?.assetPage(resourceUri);
    const packagePage = remote && acceptsViewPackage && viewPackagesEnabled() ? page : undefined;
    if (remote && (config.plugin?.isLocalOnly?.(resourceUri) || (page && !packagePage)))
      throw new Error('MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY');
    const remoteFiles = remote && acceptsFiles && !!config.plugin && !!record && !!this.deps.pluginFiles;
    const remoteFileCache = remoteFiles && acceptsFileCache;
    if (remote && config.plugin && !remoteFiles && hasExecutionComputerFile(record))
      throw new Error('MCP_APP_FILES_LOCAL_ONLY');
    const connectionId = record?.connectionId;
    const registered = connectionId ? this.connections.get(connectionId) : undefined;
    const detached = !registered || registered.owner !== owner || registered.connection.isClosed;
    if (record && !registered && !record.result && !record.cancelled) {
      record = { ...record, cancelled: 'Tool execution interrupted before completion' };
      await this.updateResult(sessionId!, clientId, record, owner);
      assertOpeningSource();
    }
    const connection =
      registered?.owner === owner && !registered.connection.isClosed
        ? registered.connection
        : (this.deps.connection?.(config) ?? (config.plugin ? sharedPluginConnection(config, owner) : new AppConnection(config)));
    const registeredId = this.registerConnection(connection, owner);
    if (detached) this.connections.get(registeredId)!.retired = true;
    let stopContext: (() => void) | undefined;
    let liveView: View | undefined;
    try {
      const client = await connection.getClient();
      assertOpeningSource();
      const tool = record ? (await connection.tools(signal)).find((item) => item.name === record!.tool.name) : undefined;
      assertOpeningSource();
      if (record && (!tool || uiToolUri(tool) !== resourceUri))
        throw new Error('MCP_APP_TOOL_UNAVAILABLE');
      const resourceKey = JSON.stringify([serverId, serverRevision, config.plugin?.packageSha256, resourceUri]);
      let resource = config.plugin ? this.resourceCache.get(owner, resourceKey) : undefined;
      if (!resource) {
        const loaded = await connection.resource(resourceUri, signal);
        assertOpeningSource();
        const parsed = readAppResource(loaded.result, resourceUri, loaded.meta);
        resource = { ...parsed, policy: appCsp(parsed.meta) };
        if (config.plugin) this.resourceCache.set(owner, resourceKey, resource);
      }
      const hostAppSdkAsset = await loadHostAppSdkAsset();
      assertOpeningSource();
      const policy = resource.policy;
      if (config.plugin) {
        const allowed = new Set(config.plugin.domains);
        for (const domains of Object.values(policy.csp)) {
          if (!Array.isArray(domains)) continue;
          for (const domain of domains) {
            if (!allowed.has(domain)) throw new Error('MCP_PLUGIN_CSP_DOMAIN_NOT_DECLARED');
          }
        }
        config.plugin.assertCurrent(sessionId ?? undefined);
      }
      const canWriteToConversation = sessionId !== null && !resourceBinding?.messageDisplay && !resourceBinding?.remoteDeviceId;
      const composerAttachment = isLocalCaller(caller) && canWriteToConversation &&
        !!this.deps.sendComposerAttachment && (this.deps.composerCaller?.(caller) ?? true);
      const allowComposerDrag = composerAttachment && sessionId !== null && await this.deps.composerDrag?.(sessionId, caller);
      await resourceBinding?.assertCurrent();
      assertOpeningSource();
      if (this.callerAtViewLimit(caller))
        throw new Error('MCP_APP_VIEW_LIMIT');
      const viewId = randomUUID();
      const features = caller.startsWith('renderer:') ? config.plugin?.browserFeatures(resourceUri) : undefined;
      const document: McpAppDocument = {
        sdk: { source: hostAppSdkAsset.source, addons: remote ? {
          'cindy/view-state': hostAppSdkAsset.addons['cindy/view-state'],
        } : hostAppSdkAsset.addons },
        viewId,
        html: packagePage ? '' : resource.html,
        csp: features?.length ? appCsp(resource.meta, features).header : policy.header,
        policy: policy.csp,
        prefersBorder: resource.meta.prefersBorder !== false,
        ...(resourceBinding?.pluginSession && resourceBinding.readyWhen === 'document-load'
          ? { readyWhen: resourceBinding.readyWhen } : {}),
        ...(remoteFiles || (isWindowCaller(caller) && config.plugin && this.deps.pluginFiles) ? { files: 1 as const } : {}),
        ...(remoteFileCache && config.plugin
          ? { fileCache: 1 as const, fileScope: createHash('sha256').update(config.plugin.instance).digest('hex') }
          : {}),
      };
      const htmlRef = remote && document.html ? resolveHtmlRef?.(document.html) : undefined;
      if (htmlRef) { document.htmlRef = htmlRef; document.html = ''; }
      const sdkRef = remote && document.sdk ? resolveSdkRef?.(document.sdk) : undefined;
      if (sdkRef) { document.sdkRef = sdkRef; delete document.sdk; }
      if (remote && document.sdk && Buffer.byteLength(JSON.stringify(document)) > MCP_APPS_MAX_REMOTE_BYTES) {
        document.sdk = { source: document.sdk.source };
        const reducedSdkRef = resolveSdkRef?.(document.sdk);
        if (reducedSdkRef) { document.sdkRef = reducedSdkRef; delete document.sdk; }
      }
      if (remote && Buffer.byteLength(JSON.stringify(document)) > MCP_APPS_MAX_REMOTE_BYTES) {
        delete document.sdk;
        delete document.sdkRef;
        if (Buffer.byteLength(JSON.stringify(document)) > MCP_APPS_MAX_REMOTE_BYTES)
          throw new Error('MCP_APP_RESOURCE_TOO_LARGE');
        createLogger('mcp-apps').warn('Host SDK omitted: page fits the remote budget, but page plus SDK exceeds it; bare SDK imports will fail in this View');
      }
      const transport = new ViewTransport(remote ? MCP_APPS_MAX_REMOTE_BYTES : MCP_APPS_MAX_BYTES, !remote || !config.plugin || remoteFiles);
      stopContext = await resourceBinding?.observeContext?.(() => {
        if (liveView && this.views.get(viewId) === liveView)
          this.context(caller, sessionId, viewId, { cindy: liveView.context.cindy });
      }, signal);
      assertOpeningSource();
      const { toolInfo: _untrustedToolInfo, cindy: _untrustedCindy, ...environmentContext } = hostContext;
      const localEnvironment = config.plugin && isLocalCaller(caller)
        ? this.deps.localPluginEnvironment(caller) : undefined;
      const context: McpUiHostContext = {
        ...environmentContext,
        ...(resourceBinding?.projectContext || localEnvironment ? {
          cindy: { ...resourceBinding?.projectContext?.(hostContext), ...localEnvironment?.read() },
        } : {}),
        ...(tool ? { toolInfo: { tool, id: clientId } } : {}),
        displayMode: 'inline',
        availableDisplayModes:
          hostContext.platform === 'mobile' ? ['inline'] : ['inline', 'fullscreen'],
      };
      delete context[VIEW_STATE_KEY];
      delete context.viewState;
      delete context['cindy/host-controls'];
      const stateStorage = sessionId !== null && record
        ? this.deps.viewState?.(owner, sessionId, clientId, record) : undefined;
      const capabilities = client.getServerCapabilities();
      const createBridge = (currentContext = context) => new AppBridge(
        null,
        { name: 'Cindy', version: '1.0.0' },
        {
          openLinks: {},
          ...(!remote && config.plugin && this.deps.downloadFile ? { downloadFile: {} } : {}),
          ...(capabilities?.tools || resourceBinding?.hostTools?.length
            ? { serverTools: { listChanged: capabilities?.tools?.listChanged } }
            : {}),
          ...(capabilities?.resources
            ? { serverResources: { listChanged: capabilities.resources.listChanged } }
            : {}),
          logging: {},
          ...(canWriteToConversation ? { message: { text: {}, resourceLink: {} },
            updateModelContext: { text: {}, structuredContent: {} } } : {}),
          sandbox: { permissions: {}, csp: policy.csp },
        },
        { hostContext: currentContext },
      );
      const bridge = createBridge();
      const view: View = {
        suspended: false, closing: false, contextDirty: false, suspendedMessages: [], suspendedBytes: 0,
        resumeWaiters: new Set(), deferredNotifications: new Map(),
        openId,
        owner,
        caller,
        sessionId,
        clientId,
        record,
        resourceBinding,
        serverId,
        serverRevision,
        connection,
        bridge,
        transport,
        context,
        initialized: false,
        generation: 0,
        documentTransport: transport,
        documentReady: Promise.resolve(),
        initializeState: async () => {},
        flushViewState: () => undefined,
        resetEpoch: this.resetEpoch,
        revokeEpoch: this.serverRevokeEpoch.get(connection.config?.id ?? serverId) ?? 0,
        restartDocument: async () => {
          view.composerDrag?.invalidate();
          view.generation++;
          view.initialized = false;
          transport.discardDocumentEvents(view.generation);
          view.links.forEach(link => link.resolve(false));
          view.unlisten.splice(0).forEach(remove => remove());
          const old = view.bridge;
          const next = view.bridge = createBridge(view.context);
          const generation = view.generation;
          await old.close();
          if (!isMcpAppDocumentCurrent(view, this.views.get(viewId), generation)) return;
          await connectDocument(next);
          if (view.composerDrag && isMcpAppDocumentCurrent(view, this.views.get(viewId), generation))
            await transport.send({ jsonrpc: '2.0', method: DRAG_TICKETS_INVALIDATED });
        },
        inputSent: false,
        resultSent: false,
        lastUsed: Date.now(),
        unlisten: [],
        localEnvironment,
        stopContext,
        links: new Map(),
        composerDrag: allowComposerDrag ? new ComposerDragTickets() : undefined,
        composerAttachmentResources: new Set(),
        composerAttachmentInFlight: false,
        composerAttachmentTimes: [],
        composerAttachmentTotal: { count: 0, bytes: 0 },
        composerAttachmentReceipts: new Set(),
        composerDuplicateReceipts: new Set(),
        messageTimes: [],
      };
      this.views.set(viewId, view);
      liveView = view;
      stopContext = undefined;
      if (localEnvironment) {
        const stopBinding = view.stopContext;
        const stopWindow = localEnvironment.subscribe(() => {
          if (!view.closing && this.views.get(viewId) === view && view.owner === this.deps.owner()) {
            this.applyContext(view, { ...view.context, cindy: {
              ...(view.context.cindy as Record<string, unknown>), ...localEnvironment.read(),
            } });
          }
        });
        view.stopContext = () => { stopWindow(); stopBinding?.(); };
      }
      if (!this.sweepTimer) {
        this.sweepTimer = setInterval(() => {
          void this.sweep().catch(() => {});
        }, 30_000);
        this.sweepTimer.unref();
      }
      const assertView = () => this.assertCurrentView(viewId, view);
      if (page && config.plugin && isLocalCaller(caller) && this.deps.pluginFiles) {
        const plugin = config.plugin;
        view.assets = createPluginAssets(plugin.directory, page.assetRoot, page.file, Buffer.byteLength(resource.html), async () => {
          if (view.closing || view.suspended || this.views.get(viewId) !== view) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
          await assertView();
          if (view.closing || view.suspended || this.views.get(viewId) !== view) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
        });
        if (isWindowCaller(caller)) document.assetEntry = view.assets.entryPath;
      }
      if (config.plugin && (!remote || remoteFiles) && this.deps.pluginFiles) {
        view.files = new PluginAppFiles(viewId, config.plugin.instance, this.deps.pluginFiles, assertView);
        if (remoteFileCache) view.fileCache = true;
        document.csp = document.csp.replace(/connect-src [^;]*/, match => match.replace("'none'", "").concat(remote ? " 'self' data:" : " 'self'"));
      }
      if (!view.files) {
        collectComposerAttachmentResources(record?.tool, view.composerAttachmentResources);
        collectComposerAttachmentResources(record?.arguments, view.composerAttachmentResources);
        collectComposerAttachmentResources(record?.result, view.composerAttachmentResources);
      }
      const connectDocument = async (bridge: AppBridge): Promise<void> => {
        view.assets?.invalidatePending();
        const generation = view.generation;
        const isCurrentDocument = () => isMcpAppDocumentCurrent(view, this.views.get(viewId), generation);
        const assertCurrentDocument = () => {
          const current = this.ownedView(caller, sessionId, viewId);
          if (!isCurrentDocument()) throw new Error('MCP_APP_DOCUMENT_CHANGED');
          this.assertViewServer(current);
        };
        const assertCurrent = async () => {
          await this.waitUntilActive(viewId, view);
          if (!isCurrentDocument()) throw new Error('MCP_APP_DOCUMENT_CHANGED');
          await assertView();
          await this.waitUntilActive(viewId, view);
          await resourceBinding?.assertOperation?.();
          assertCurrentDocument();
        };
        let initializeId: string | number | undefined;
        let restored: { value: unknown } | undefined;
        let stateAllowed = false;
        const writer = stateStorage ? new ViewStateWriter(snapshot => stateStorage.save(snapshot)) : undefined;
        const pendingWriter = writer && sessionId !== null ? { owner, sessionId, clientId, writer } : undefined;
        view.initializeState = async id => {
          initializeId = id;
          restored = undefined;
          stateAllowed = false;
          if (!stateStorage) return;
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            const barriers = [...this.stateWriters].filter(item => item.owner === owner &&
              item.sessionId === sessionId && item.clientId === clientId).map(item => item.writer.barrier());
            const value = await Promise.race([
              Promise.all(barriers).then(() => stateStorage.read()),
              new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(viewStateError('CINDY_VIEW_STATE_STORAGE_UNAVAILABLE')), 2_000);
              }),
            ]);
            if (initializeId === id && isMcpAppDocumentCurrent(view, this.views.get(viewId), generation)) {
              this.view(caller, sessionId, viewId);
              restored = { value };
            }
          } catch { }
          finally { clearTimeout(timer); }
        };
        let activeRequests = 0;
        view.flushViewState = stateStorage && writer && pendingWriter ? (state, guard) => {
          if (!stateAllowed || !view.initialized || view.generation !== generation || activeRequests >= 32)
            return undefined;
          const releaseWriter = new ViewStateWriter(async snapshot => {
            await writer.barrier();
            guard();
            await stateStorage.save(snapshot);
          });
          const releasePending = { owner, sessionId: pendingWriter.sessionId, clientId, writer: releaseWriter };
          this.stateWriters.add(releasePending);
          return releaseWriter.set(state).finally(() => {
            if (!releaseWriter.hasRequests) this.stateWriters.delete(releasePending);
          });
        } : () => undefined;
        if (writer && pendingWriter) bridge.setRequestHandler(
          z.object({ method: z.literal(VIEW_STATE_METHOD), params: z.unknown().optional() }),
          async request => {
            if (!stateAllowed) throw viewStateError('CINDY_VIEW_STATE_STORAGE_UNAVAILABLE');
            if (view.generation !== generation) throw viewStateError('MCP_APP_CARD_UNAVAILABLE');
            this.view(caller, sessionId, viewId);
            const params = request.params;
            if (!validViewStateParams(params, true))
              throw viewStateError('CINDY_VIEW_STATE_INVALID');
            this.stateWriters.add(pendingWriter);
            activeRequests++;
            try { await writer.set(params.state); return {}; }
            finally {
              activeRequests--;
              if (!writer.hasRequests) this.stateWriters.delete(pendingWriter);
            }
          },
        );
        const scopedTransport: Transport = {
          async start() {},
          send: async (message) => {
            if (!isCurrentDocument()) return;
            if (!view.initialized && 'method' in message && message.method === 'ui/notifications/host-context-changed') return;
            if ('id' in message && message.id === initializeId && 'result' in message && restored) {
              const result = message.result as Record<string, unknown>;
              const capabilities = result.hostCapabilities as Record<string, unknown>;
              message = { ...message, result: {
                ...result,
                hostCapabilities: { ...capabilities, experimental: {
                  ...(capabilities.experimental as Record<string, unknown> | undefined),
                  [VIEW_STATE_KEY]: VIEW_STATE_CAPABILITY,
                } },
                hostContext: { ...(result.hostContext as Record<string, unknown>), [VIEW_STATE_KEY]: restored.value },
              } };
              stateAllowed = true;
              restored = undefined;
            }
            if ('id' in message && message.id === initializeId && 'result' in message) {
              const result = message.result as Record<string, unknown>;
              const capabilities = result.hostCapabilities as Record<string, unknown>;
              const experimental = {
                ...(capabilities.experimental as Record<string, unknown> | undefined),
                ...(view.assets || view.viewPackage?.mountAuthorized ? { 'cindy/package-assets': { version: 1 } } : {}),
                ...(features?.length ? { 'cindy/browser-features': {
                  version: 1, ...Object.fromEntries(features.map(feature => [feature, true])),
                } } : {}),
                ...(composerAttachment
                  ? { [MCP_APP_COMPOSER_ATTACHMENT_KEY]: { version: 1, maxBytes: MCP_APP_COMPOSER_ATTACHMENT_MAX_BYTES, ...(view.composerDrag ? { drag: { version: 1 } } : {}) } }
                  : {}),
              };
              message = { ...message, result: {
                ...result,
                hostCapabilities: { ...capabilities, ...(Object.keys(experimental).length ? { experimental } : {}) },
              } };
            }
            if (view.retainedClose && 'method' in message && message.method === 'ui/resource-teardown' && 'id' in message)
              view.retainedClose.teardownId = message.id;
            await transport.send(message);
            const closing = view.closingState;
            if (closing && !('method' in message) && 'id' in message && message.id === closing.id) {
              for (const id of closing.aliases) await transport.send({ ...message, id });
              view.closingState = undefined;
              closing.complete();
            }
          },
          async close() { scopedTransport.onclose?.(); },
        };
        view.documentTransport = scopedTransport;
        const currentClient = async (signal: AbortSignal, check = assertCurrent) => {
          await check();
          signal.throwIfAborted();
          const current = await connection.getClient(signal);
          await check();
          signal.throwIfAborted();
          assertCurrentDocument();
          return current;
        };
        const currentResult = async <T>(pending: Promise<T>, signal: AbortSignal, check = assertCurrent): Promise<T> => {
          const result = await pending;
          await check();
          signal.throwIfAborted();
          assertCurrentDocument();
          return result;
        };
        bridge.oninitialized = () => {
          if (view.initialized || !bridge.getAppCapabilities()) return;
          view.initialized = true;
          const appModes = bridge.getAppCapabilities()?.availableDisplayModes;
          view.context = { ...view.context, 'cindy/host-controls': {
            fullscreenButton: resource.hostFullscreenButton && view.context.availableDisplayModes?.includes('fullscreen') === true &&
              (!appModes || appModes.includes('fullscreen')),
          } };
          void assertCurrent()
            .then(async () => {
              const attachments = (record?.tool._meta as Record<string, unknown> | undefined)?.['cindy/attachments'];
              if (!view.inputSent && view.files && attachments && tool) {
                const projected = await view.files.project(attachments);
                await assertCurrent();
                view.context = { ...view.context, toolInfo: { tool: {
                  ...tool, _meta: { ...tool._meta, 'cindy/attachments': projected },
                }, id: clientId } };
              }
              await assertCurrent();
              bridge.setHostContext(view.context);
            })
            .then(async () => {
              if (view.inputSent) return;
              if (!record) return;
              const args = view.files ? await view.files.project(record.arguments) : record.arguments;
              await assertCurrent();
              view.inputSent = true;
              await bridge.sendToolInput({ arguments: args });
            })
            .then(() => {
              if (view.generation !== generation) return;
              return this.sendResult(viewId, view);
            })
            .catch(() => {
              if (view.generation === generation) void this.disposeView(viewId, view);
            });
        };
        bridge.oncalltool = async (params, extra) => {
          await assertCurrent();
          if (resourceBinding?.hostTools?.some(tool => tool.name === params.name)) {
            if (!resourceBinding.callHostTool) throw new Error('MCP_APP_TOOL_UNAVAILABLE');
            const result = await resourceBinding.callHostTool(params.name, params.arguments ?? {}, extra.signal);
            await assertCurrent();
            return result;
          }
          const tools = await currentResult(connection.tools(extra.signal), extra.signal);
          const target = tools.find((item) => item.name === params.name);
          if (!target || !toolVisibleTo(target, 'app')) throw new Error('MCP_APP_TOOL_NOT_VISIBLE');
          if (!resourceBinding || !config.plugin) {
            if (sessionId === null) throw new Error('MCP_APP_SESSION_UNAVAILABLE');
            await this.deps.authorizeTool(sessionId, target, params.arguments ?? {}, extra.signal,
              { clientId, serverId, title: resourceBinding?.title ?? record!.tool.title ?? record!.tool.name, caller });
          }
          const client = await currentClient(extra.signal);
          if (!config.plugin) {
            const token = params._meta?.progressToken;
            let active = true;
            let forwarding = false;
            let pendingProgress: Progress | undefined;
            try {
              const result = (await currentResult(
                client.callTool(params, CallToolResultSchema, {
                  signal: extra.signal,
                  timeout: MCP_APP_TOOL_TIMEOUT_MS,
                  onprogress:
                    token === undefined
                      ? undefined
                      : (update) => {
                          if (!active || extra.signal.aborted) return;
                          pendingProgress = update;
                          if (forwarding) return;
                          forwarding = true;
                          void (async () => {
                            try {
                              while (active && !extra.signal.aborted && pendingProgress) {
                                await assertCurrent();
                                if (!active || extra.signal.aborted) return;
                                const latest = pendingProgress;
                                pendingProgress = undefined;
                                const notification: ProgressNotification = {
                                  method: 'notifications/progress',
                                  params: { ...latest, progressToken: token },
                                };
                                await scopedTransport.send({ jsonrpc: '2.0', ...notification });
                              }
                            } catch {
                              pendingProgress = undefined;
                            } finally {
                              forwarding = false;
                            }
                          })();
                        },
                }),
                extra.signal,
              )) as CallToolResult;
              collectComposerAttachmentResources(result, view.composerAttachmentResources);
              return result;
            } finally {
              active = false;
              pendingProgress = undefined;
            }
          }
          const invoke = (ticket?: string) => currentResult(client.callTool({ ...params,
            ...(ticket ? { _meta: { ...params._meta, [PLUGIN_PAGE_TICKET]: ticket } } : {}),
          }, CallToolResultSchema, { signal: extra.signal, ...(config.plugin ? { timeout: GHOST_PIPE_CALL_MAX_TOTAL_MS } : {}) }), extra.signal) as Promise<CallToolResult>;
          const token = params._meta?.progressToken;
          const progress = createPageProgressRelay(async (value, progressSignal) => {
            await assertCurrent();
            extra.signal.throwIfAborted();
            progressSignal.throwIfAborted();
            await scopedTransport.send({ jsonrpc: '2.0', method: 'notifications/progress', params: { ...value, progressToken: token! } });
          });
          const closeProgress = () => progress.close();
          extra.signal.addEventListener('abort', closeProgress, { once: true });
          try {
            const result = await withPluginPageTicket({ instance: config.plugin.instance,
              revision: config.plugin.revision, sessionId,
              ...(resourceBinding?.remoteDeviceId ? { deviceId: resourceBinding.remoteDeviceId } : {}),
              clientId, tool: target.name, assertCurrent,
              ...(resourceBinding?.pluginSession ? { pluginSession: true } : {}),
              ...(typeof token === 'string' || typeof token === 'number' ? { onProgress: progress.update } : {}),
            }, invoke);
            const projected = view.files ? await view.files.project(result) : result;
            assertCurrentDocument();
            extra.signal.throwIfAborted();
            if (!view.files) collectComposerAttachmentResources(projected, view.composerAttachmentResources);
            return projected;
          } finally {
            extra.signal.removeEventListener('abort', closeProgress);
            progress.close();
          }
        };
        if (composerAttachment && sessionId !== null) {
          const files = view.files;
          const resource = (params: unknown) => {
            if (!params || typeof params !== 'object') throw new Error('MCP_APP_COMPOSER_ATTACHMENT_INVALID');
            const { uri, name, requestId } = params as Record<string, unknown>;
            if (typeof uri !== 'string' || !composerAttachmentUriAllowed(uri) ||
                typeof name !== 'string' || !composerAttachmentNameAllowed(name) ||
                (requestId !== undefined && (typeof requestId !== 'string' || requestId.length > 128)))
              throw new Error('MCP_APP_COMPOSER_ATTACHMENT_INVALID');
            return { uri, name, requestId };
          };
          const assertGranted = (uri: string) => {
            if (!view.composerAttachmentResources.has(uri) && !files?.hasResource(uri))
              throw new Error('MCP_APP_FILE_NOT_AUTHORIZED');
          };
          const addAttachment = async ({ uri, name, requestId }: ReturnType<typeof resource>, signal: AbortSignal, check: () => Promise<void>) => {
            await check();
            if (requestId && (view.composerAttachmentReceipts.has(requestId) || view.composerDuplicateReceipts.has(requestId))) return {};
            if (view.composerAttachmentInFlight) throw new Error('MCP_APP_COMPOSER_ATTACHMENT_BUSY');
            assertGranted(uri);
            view.composerAttachmentInFlight = true;
            try {
              const resourceKey = createHash('sha256').update(JSON.stringify([sessionId, clientId, uri])).digest('hex');
              if (this.deps.hasComposerAttachment) {
                const present = await this.deps.hasComposerAttachment({ caller, sessionId, viewId, resourceKey, signal, assertCurrent: check });
                await check();
                if (present) {
                  if (requestId) {
                    const receipts = view.composerDuplicateReceipts;
                    if (receipts.size >= MAX_COMPOSER_DUPLICATE_RECEIPTS) receipts.delete(receipts.values().next().value!);
                    receipts.add(requestId);
                  }
                  return {};
                }
              }
              const total = view.composerAttachmentTotal;
              if (total.count >= MCP_APP_COMPOSER_ATTACHMENTS_PER_VIEW || total.bytes >= MCP_APP_COMPOSER_ATTACHMENT_BYTES_PER_VIEW)
                throw new Error('MCP_APP_COMPOSER_ATTACHMENT_LIMIT');
              const now = Date.now();
              view.composerAttachmentTimes = view.composerAttachmentTimes.filter(at => now - at < MCP_APP_COMPOSER_ATTACHMENT_WINDOW_MS);
              if (view.composerAttachmentTimes.length >= MCP_APP_COMPOSER_ATTACHMENT_RATE_LIMIT)
                throw new Error('MCP_APP_COMPOSER_ATTACHMENT_RATE_LIMIT');
              view.composerAttachmentTimes.push(now);
              let bytes: Uint8Array;
              let mimeType: string | undefined;
              if (files?.hasResource(uri) && /^(?:cindy-media|library|handoff):/i.test(uri)) {
                const info = await files.describeGranted(uri);
                mimeType = info.mimeType;
                const response = await files.readGranted(uri, signal);
                const rejected = !response.ok ? 'MCP_APP_COMPOSER_ATTACHMENT_RESOURCE_NOT_FOUND'
                  : Number(response.headers.get('content-length')) > MCP_APP_COMPOSER_ATTACHMENT_MAX_BYTES ? 'MCP_APP_COMPOSER_ATTACHMENT_TOO_LARGE' : undefined;
                if (rejected) {
                  await response.body?.cancel().catch(() => {});
                  throw new Error(rejected);
                }
                bytes = new Uint8Array(await response.arrayBuffer());
              } else {
                const client = await currentClient(signal, check);
                const value = await currentResult(client.readResource({ uri }, { signal }), signal, check);
                const read = await readResourceBytes(value, uri);
                bytes = read.bytes;
                mimeType = read.mimeType;
              }
              if (bytes.byteLength < 1 || bytes.byteLength > MCP_APP_COMPOSER_ATTACHMENT_MAX_BYTES)
                throw new Error('MCP_APP_COMPOSER_ATTACHMENT_TOO_LARGE');
              if (total.bytes + bytes.byteLength > MCP_APP_COMPOSER_ATTACHMENT_BYTES_PER_VIEW)
                throw new Error('MCP_APP_COMPOSER_ATTACHMENT_LIMIT');
              const validated = validateComposerAttachment(bytes, mimeType ?? 'application/octet-stream');
              await check();
              await this.deps.sendComposerAttachment!({
                caller, sessionId, viewId, resourceKey, name, mimeType: validated.mimeType,
                size: bytes.byteLength, bytes, assertCurrent: check,
              });
              total.count += 1;
              total.bytes += bytes.byteLength;
              await check();
              if (requestId) view.composerAttachmentReceipts.add(requestId);
              return {};
            } finally {
              view.composerAttachmentInFlight = false;
            }
          };
          bridge.setRequestHandler(
            z.object({ method: z.literal(MCP_APP_COMPOSER_ATTACHMENT_METHOD), params: z.unknown().optional() }),
            (request, extra) => addAttachment(resource(request.params), extra.signal, assertCurrent),
          );
          const drag = view.composerDrag;
          if (drag) bridge.setRequestHandler(
            z.object({ method: z.literal(DRAG_TICKET_METHOD), params: z.unknown().optional() }),
            async request => {
              const { uri, name } = resource(request.params);
              const signal = drag.signal;
              const check = async () => {
                signal.throwIfAborted();
                if (view.composerDrag !== drag || view.closing || view.suspended || view.generation !== generation)
                  throw invalidDragTicket();
                await this.assertCurrentView(viewId, view, true);
                await resourceBinding?.assertOperation?.();
                signal.throwIfAborted();
              };
              drag.reserve();
              await check();
              assertGranted(uri);
              return { ticket: drag.issue(() => addAttachment({ uri, name, requestId: undefined }, signal, check)) };
            },
          );
        }
        bridge.setRequestHandler(ListToolsRequestSchema, async (_params, extra) => {
          await assertCurrent();
          const tools = await currentResult(connection.tools(extra.signal), extra.signal);
          return { tools: [...(resourceBinding?.hostTools ?? []), ...tools.filter((item) => toolVisibleTo(item, 'app') && !resourceBinding?.hostTools?.some(hostTool => hostTool.name === item.name))] };
        });
        bridge.onreadresource = async (params, extra) => {
          const client = await currentClient(extra.signal);
          if (remote && config.plugin?.isLocalOnly?.(params.uri))
            throw new Error('MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY');
          return currentResult(client.readResource(params, { signal: extra.signal }), extra.signal);
        };
        bridge.onlistresources = async (params, extra) => {
          const client = await currentClient(extra.signal);
          return currentResult(client.listResources(params, { signal: extra.signal }), extra.signal);
        };
        bridge.onlistresourcetemplates = async (params, extra) => {
          const client = await currentClient(extra.signal);
          return currentResult(
            client.listResourceTemplates(params, { signal: extra.signal }),
            extra.signal,
          );
        };
        bridge.onlistprompts = async (params, extra) => {
          const client = await currentClient(extra.signal);
          return currentResult(client.listPrompts(params, { signal: extra.signal }), extra.signal);
        };
        bridge.onmessage = async (params) => {
          if (!canWriteToConversation) throw new Error('MCP_APP_TASK_REQUIRED');
          const check = this.messageAdmission.getStore() ?? this.deps.captureNewInput?.();
          await assertCurrent();
          const content = Array.isArray(params.content) ? params.content : [params.content];
          if (content.some((block) => block.type !== 'text' && block.type !== 'resource_link'))
            throw new Error('MCP_APP_MESSAGE_CONTENT_UNSUPPORTED');
          if (view.messageInFlightGeneration === generation)
            throw new Error('MCP_APP_MESSAGE_RATE_LIMITED');
          const now = Date.now();
          view.messageTimes = view.messageTimes.filter(at => now - at < MCP_APP_MESSAGE_WINDOW_MS);
          if (view.messageTimes.length >= MCP_APP_MESSAGE_RATE_LIMIT_PER_VIEW)
            throw new Error('MCP_APP_MESSAGE_RATE_LIMITED');
          const sessionBucket = this.sessionMessageBucket(owner, sessionId, now);
          if (sessionBucket.times.length >= MCP_APP_MESSAGE_RATE_LIMIT_PER_SESSION)
            throw new Error('MCP_APP_MESSAGE_RATE_LIMITED');
          view.messageInFlightGeneration = generation;
          try {
            const files: AgentInputSerializedFile[] = [];
            if (view.files) {
              for (const block of content) {
                if (block.type !== 'resource_link' || !block.uri.startsWith('cindy-media:')) continue;
                const info = await view.files.describeGranted(block.uri);
                if (!info.mimeType.startsWith('image/')) continue;
                files.push({ id: randomUUID(), name: block.name, originalName: block.name,
                  category: 'image', ext: block.uri.split('.').pop() ?? '', mimeType: info.mimeType,
                  size: info.size, url: block.uri, path: block.uri });
              }
            }
            await assertCurrent();
            const sentAt = Date.now();
            view.messageTimes = view.messageTimes.filter(at => sentAt - at < MCP_APP_MESSAGE_WINDOW_MS);
            const currentSessionBucket = this.sessionMessageBucket(owner, sessionId, sentAt);
            if (view.messageTimes.length >= MCP_APP_MESSAGE_RATE_LIMIT_PER_VIEW ||
                currentSessionBucket.times.length >= MCP_APP_MESSAGE_RATE_LIMIT_PER_SESSION)
              throw new Error('MCP_APP_MESSAGE_RATE_LIMITED');
            view.messageTimes.push(sentAt);
            currentSessionBucket.times.push(sentAt);
            let accepted = false;
            const assertMessageCurrent = async () => {
              for (const file of files) await view.files!.describeGranted(file.url!);
              await (accepted ? assertView() : assertCurrent());
            };
            const source = record ?? { serverId, title: resourceBinding!.title };
            check?.();
            if (files.length) await this.deps.sendMessage(sessionId, source, content, assertMessageCurrent, files);
            else await this.deps.sendMessage(sessionId, source, content, assertMessageCurrent);
            accepted = true;
            return {};
          } finally {
            if (view.messageInFlightGeneration === generation) view.messageInFlightGeneration = undefined;
          }
        };
        if (!remote && config.plugin && this.deps.downloadFile) bridge.ondownloadfile = async (params, extra) => {
          await assertCurrent();
          if (params.contents.length > 16) throw new Error('MCP_APP_DOWNLOAD_LIMIT');
          for (const content of params.contents) {
            if (content.type === 'resource_link') {
              if (!view.files) throw new Error('MCP_APP_FILE_NOT_AUTHORIZED');
              await view.files.describeGranted(content.uri);
            }
            await assertCurrent();
            extra.signal.throwIfAborted();
            const result = await this.deps.downloadFile!({ caller, content, signal: extra.signal, assertCurrent,
              readGranted: uri => {
                if (!view.files) throw new Error('MCP_APP_FILE_NOT_AUTHORIZED');
                return view.files.readGranted(uri, extra.signal);
              },
            });
            assertCurrentDocument();
            extra.signal.throwIfAborted();
            if (result.isError) return result;
          }
          return {};
        };
        bridge.onupdatemodelcontext = async (params) => {
          if (!canWriteToConversation) throw new Error('MCP_APP_TASK_REQUIRED');
          await assertCurrent();
          if (Buffer.byteLength(JSON.stringify(params), 'utf8') > 128_000)
            throw new Error('MCP_APP_CONTEXT_TOO_LARGE');
          const { content, structuredContent } = params;
          if (content?.some((block) => block.type !== 'text'))
            throw new Error('MCP_APP_CONTEXT_CONTENT_UNSUPPORTED');
          const key = `${sessionId}:${clientId}`;
          if (this.contexts.size >= 256 && !this.contexts.has(key)) {
            await this.pruneModelContexts();
            await assertCurrent();
          }
          const next = {
            app: serverId,
            resourceUri,
            content,
            structuredContent,
          };
          const aggregateBytes = () => {
            const values = [...this.contexts.entries()]
              .filter(
                ([id, item]) => id !== key && item.owner === owner && item.sessionId === sessionId,
              )
              .map(([, item]) => item.value);
            values.push(next);
            return Buffer.byteLength(JSON.stringify(values), 'utf8');
          };
          let bytes = aggregateBytes();
          if (bytes > 512_000) {
            await this.pruneModelContexts();
            await assertCurrent();
            bytes = aggregateBytes();
          }
          if (bytes > 512_000) throw new Error('MCP_APP_CONTEXT_TOO_LARGE');
          if (this.contexts.size >= 256 && !this.contexts.has(key))
            throw new Error('MCP_APP_CONTEXT_LIMIT');
          this.contexts.set(key, {
            owner,
            sessionId,
            clientId,
            serverId,
            revision: serverRevision,
            ...(resourceBinding ? { assertSource: async () => { await resourceBinding.assertCurrent(); await resourceBinding.assertOperation?.(); } } : {}),
            value: next,
          });
          return {};
        };
        bridge.onopenlink = async (params) => {
          await assertCurrent();
          const url = (config.plugin && view.parseCindyLink?.(params.url)) || safeAppLink(params.url);
          if (view.links.size >= 4) throw new Error('MCP_APP_LINK_LIMIT');
          const id = randomUUID();
          const success = await new Promise<boolean>((resolve) => {
            const finish = (success: boolean) => {
              clearTimeout(timer);
              view.links.delete(id);
              resolve(success);
            };
            let timer = setTimeout(() => finish(false), 10_000);
            let claimed = false;
            view.links.set(id, {
              url,
              claim: () => {
                if (claimed) throw new Error('MCP_APP_LINK_ALREADY_AUTHORIZED');
                claimed = true;
                clearTimeout(timer);
                timer = setTimeout(() => finish(false), MCP_APP_LINK_GRANT_MS);
              },
              resolve: finish,
            });
            transport.openLink(id, url);
          });
          if (!success) throw new Error('MCP_APP_LINK_OPEN_FAILED');
          return {};
        };
        bridge.onrequestdisplaymode = async (params) => {
          await assertCurrent();
          const modes = bridge.getAppCapabilities()?.availableDisplayModes ??
            context.availableDisplayModes ?? ['inline'];
          const mode =
            params.mode === 'inline' ||
            (modes.includes(params.mode) && view.context.availableDisplayModes?.includes(params.mode))
              ? params.mode
              : (view.context.displayMode ?? 'inline');
          view.context = { ...view.context, displayMode: mode };
          bridge.setHostContext(view.context);
          return { mode };
        };
        bridge.onloggingmessage = () => {};
        view.unlisten.push(
          connection.listen((message) => {
            if (view.generation !== generation || !view.initialized || owner !== this.deps.owner()) return;
            if (view.suspended) {
              if (['notifications/tools/list_changed', 'notifications/resources/list_changed', 'notifications/prompts/list_changed'].includes(message.method))
                view.deferredNotifications.set(message.method, message);
              return;
            }
            if (message.method === 'notifications/tools/list_changed')
              void bridge.sendToolListChanged(message.params).catch(() => {});
            if (message.method === 'notifications/resources/list_changed')
              void bridge.sendResourceListChanged(message.params).catch(() => {});
            if (message.method === 'notifications/prompts/list_changed')
              void bridge.sendPromptListChanged(message.params).catch(() => {});
          }),
        );
        await bridge.connect(scopedTransport);
      };
      try {
        if (packagePage && config.plugin) {
          const assertPackageSource = () => {
            signal.throwIfAborted();
            if (!viewPackagesEnabled() || owner !== this.deps.owner() || this.views.get(viewId) !== view || view.closing)
              throw new Error('MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY');
          };
          if (this.preparedViewPackages.size >= MAX_PREPARED_VIEW_PACKAGES)
            throw new Error('MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY');
          this.preparedViewPackages.add(view);
          const packed = await buildViewPackage(config.plugin.directory, packagePage, resource.html, assertPackageSource);
          await this.assertCurrentView(viewId, view);
          assertPackageSource();
          const description: McpAppViewPackage = {
            format: 'tar+gzip', ticket: randomUUID(), entry: packed.entry, size: packed.bytes.length,
            sha256: packed.sha256, installSha256: config.plugin.packageSha256,
          };
          view.viewPackage = { description, bytes: packed.bytes, generation: view.generation, expiresAt: Date.now() + VIEW_PACKAGE_TTL_MS };
          document.viewPackage = description;
        }
        await (view.documentReady = connectDocument(bridge));
        if (resourceBinding) {
          await resourceBinding.assertCurrent();
          await resourceBinding.assertOperation?.();
          signal.throwIfAborted();
          this.view(caller, sessionId, viewId);
          if (config.plugin) {
            try { this.deps.onPluginInteraction?.(config.plugin.instance); } catch { }
          }
          return document;
        }
        const latest = await this.deps.readCard(sessionId!, clientId);
        signal.throwIfAborted();
        this.view(caller, sessionId, viewId);
        assertMcpAppCardSource(record!, latest);
        if (view.record && !view.record.result && !view.record.cancelled) view.record = latest;
      } catch (error) {
        await this.disposeView(viewId, view);
        throw error;
      }
      return document;
    } catch (error) {
      stopContext?.();
      if (detached) await this.releaseConnection(connection).catch(() => {});
      throw error;
    }
  }

  async updateResult(
    sessionId: string,
    clientId: string,
    record: McpAppRecord,
    owner = this.captureOwner(),
  ): Promise<void> {
    this.assertOwner(owner);
    record = boundedAppRecord(record);
    try {
      await this.deps.writeCard(sessionId, clientId, record);
      this.assertOwner(owner);
      for (const [id, view] of this.views)
        if (view.record && view.owner === owner && view.sessionId === sessionId && view.clientId === clientId) {
          view.record = record;
          if (view.inputSent) await this.sendResult(id, view);
        }
    } catch (error) {
      await Promise.allSettled(
        [...this.views]
          .filter(
            ([, view]) =>
              !!view.record && view.owner === owner && view.sessionId === sessionId && view.clientId === clientId,
          )
          .map(([id, view]) => this.disposeView(id, view)),
      );
      throw error;
    }
  }

  async redeemComposerAttachmentDrag(caller: string, sessionId: string, ticket: string): Promise<void> {
    if (!this.deps.composerDrag || !isLocalCaller(caller) || !/^[a-f0-9]{48}$/.test(ticket)) throw invalidDragTicket();
    for (const view of this.views.values()) {
      const add = view.composerDrag?.take(ticket);
      if (!add) continue;
      if (view.caller !== caller || view.sessionId !== sessionId || view.owner !== this.deps.owner()) throw invalidDragTicket();
      await add();
      return;
    }
    throw invalidDragTicket();
  }

  async assertViewAuthorized(caller: string, sessionId: string | null, id: string): Promise<void> {
    await this.assertCurrentView(id, this.ownedView(caller, sessionId, id));
  }

  private async assertCurrentView(
    id: string,
    view: View,
    localComposer?: boolean,
    viewAlreadyChecked = false,
  ): Promise<void> {
    if (!viewAlreadyChecked) this.view(view.caller, view.sessionId, id);
    if (view.resourceBinding) {
      const checkBinding = view.resourceBinding.assertBindingCurrent ?? view.resourceBinding.assertCurrent;
      const pending = checkBinding.call(view.resourceBinding);
      if (pending && typeof (pending as PromiseLike<void>).then === 'function') {
        await pending;
        this.view(view.caller, view.sessionId, id);
      }
      return;
    }
    if (!view.record || view.sessionId === null) throw new Error('MCP_APP_SOURCE_UNAVAILABLE');
    let latest: McpAppRecord;
    try { latest = await this.deps.readCard(view.sessionId, view.clientId, localComposer); }
    catch (error) {
      if (this.views.get(id) !== view) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
      throw error;
    }
    this.view(view.caller, view.sessionId, id);
    assertMcpAppCardSource(view.record, latest);
  }

  async viewPackageOperation(caller: string, sessionId: string | null, id: string, ticket: string, offset?: number) {
    const view = this.view(caller, sessionId, id);
    const state = view.viewPackage;
    const isCurrent = () => {
      if (!state || view.viewPackage !== state || view.closing || view.generation !== state.generation ||
          state.description.ticket !== ticket || state.expiresAt <= Date.now() || !viewPackagesEnabled()) return false;
      try { return this.view(caller, sessionId, id) === view; }
      catch { return false; }
    };
    if (!state || !isCurrent()) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
    await this.assertCurrentView(id, view);
    await view.resourceBinding?.assertOperation?.();
    if (!isCurrent()) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
    const { bytes } = state;
    if (offset === undefined) {
      state.mountAuthorized = true;
      state.bytes = undefined;
      this.preparedViewPackages.delete(view);
      return guardViewPackageReply({ ok: true }, isCurrent);
    }
    if (!bytes || offset >= bytes.length) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
    const data = bytes.subarray(offset, offset + MCP_APP_VIEW_PACKAGE_BLOCK_BYTES).toString('base64');
    return guardViewPackageReply({ offset, data }, () => !!state.bytes && isCurrent());
  }

  localPackageAssets(viewId: string) { return this.views.get(viewId)?.assets; }

  isLocalPluginView(viewId: string): boolean {
    const view = this.views.get(viewId);
    return Boolean(view?.caller.startsWith('renderer:') && view.connection.config.plugin);
  }

  async readRemoteFile(
    caller: string,
    sessionId: string | null,
    id: string,
    token: string,
    offset: number,
    ifNoneMatch?: string,
  ): Promise<McpAppFileBlock> {
    const view = this.view(caller, sessionId, id);
    if (!(view.caller.startsWith('device:') || isWindowCaller(view.caller)) || !view.files || view.closing) throw new Error('MCP_APP_FILE_NOT_AUTHORIZED');
    if (ifNoneMatch !== undefined && (!view.fileCache || offset !== 0 || !isMcpAppFileVersion(ifNoneMatch)))
      throw new Error('MCP_APP_INVALID_REQUEST');
    const end = offset + MCP_APP_FILE_BLOCK_BYTES - 1;
    const headers: Record<string, string> = { range: `bytes=${offset}-${end}` };
    if (view.fileCache && offset === 0) {
      headers[MCP_APP_CONTENT_HASH_MAX_HEADER] = String(MCP_APP_FILE_CACHE_HASH_MAX_BYTES);
      if (ifNoneMatch) headers['if-none-match'] = ifNoneMatch;
    }
    const response = await view.files.read(token, new Request('https://cindy.invalid/', { headers }));
    const rawVersion = view.fileCache && offset === 0 ? response.headers.get(MCP_APP_FILE_VERSION_HEADER) : null;
    const version = isMcpAppFileVersion(rawVersion) ? rawVersion : undefined;
    if (response.status === 304) {
      await response.body?.cancel();
      const size = Number(response.headers.get('content-length'));
      if (!view.fileCache || offset !== 0 || !ifNoneMatch || version !== ifNoneMatch || !Number.isSafeInteger(size) || size < 0)
        throw new Error('MCP_APP_FILE_NOT_AUTHORIZED');
      if (this.view(caller, sessionId, id) !== view || view.closing) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
      return {
        offset: 0,
        size,
        mimeType: response.headers.get('content-type') ?? 'application/octet-stream',
        data: '',
        version,
        notModified: true,
      };
    }
    const range = response.headers.get('content-range');
    let size: number;
    let data: string;
    if (response.status === 416) {
      await response.body?.cancel();
      if (offset !== 0 || range !== 'bytes */0') throw new Error('MCP_APP_INVALID_REQUEST');
      size = 0;
      data = '';
    } else {
      const total = /^bytes \d+-\d+\/(\d+)$/.exec(range ?? '')?.[1];
      size = response.status === 206 && total ? Number(total) : Number(response.headers.get('content-length'));
      if ((response.status !== 206 && !(response.status === 200 && offset === 0)) || !Number.isSafeInteger(size)) {
        await response.body?.cancel();
        throw new Error('MCP_APP_FILE_NOT_AUTHORIZED');
      }
      data = Buffer.from(await response.arrayBuffer()).subarray(0, MCP_APP_FILE_BLOCK_BYTES).toString('base64');
    }
    if (this.view(caller, sessionId, id) !== view || view.closing) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
    return {
      offset,
      size,
      mimeType: response.headers.get('content-type') ?? 'application/octet-stream',
      data,
      ...(version ? { version } : {}),
    };
  }

  async readWindowAsset(caller: string, sessionId: string | null, id: string, pathname: string): Promise<{ data: string }> {
    const view = this.view(caller, sessionId, id);
    if (!isWindowCaller(view.caller) || !view.assets || view.closing) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
    const response = await view.assets.read(pathname, new Request('https://cindy.invalid/'));
    if (!response.ok) throw new Error(response.status === 413 ? 'MCP_APP_ASSET_TOO_LARGE' : 'MCP_APP_ASSET_UNAVAILABLE');
    return { data: Buffer.from(await response.arrayBuffer()).toString('base64') };
  }

  async readPluginFile(viewId: string, token: string, request: Request): Promise<Response> {
    const view = this.views.get(viewId);
    if (!view?.files || view.hiddenSuspended || view.caller.startsWith('device:')) return new Response(null, { status: 404 });
    try { await this.waitUntilActive(viewId, view); return await view.files.read(token, request); }
    catch { return new Response(null, { status: 404 }); }
  }

  private async sendResult(id: string, view: View): Promise<void> {
    if (view.suspended || !view.record || !view.initialized || view.resultSent || (!view.record.result && !view.record.cancelled)) return;
    const generation = view.generation;
    const bridge = view.bridge;
    try {
      await this.assertCurrentView(id, view);
    } catch (error) {
      if (this.views.get(id) !== view) return;
      throw error;
    }
    if (view.resultSent || view.generation !== generation) return;
    try {
      if (view.record.result) {
        const result = view.files ? await view.files.project(view.record.result) : view.record.result;
        if (!view.files) collectComposerAttachmentResources(result, view.composerAttachmentResources);
        if (view.generation !== generation || view.resultSent) return;
        view.resultSent = true;
        await bridge.sendToolResult(result as CallToolResult);
      } else if (view.record.cancelled) {
        view.resultSent = true;
        await bridge.sendToolCancelled({ reason: view.record.cancelled });
      }
    } catch {
      if (view.generation === generation) await this.disposeView(id, view).catch(() => {});
    }
  }

  private ownedView(caller: string, sessionId: string | null, id: string): View {
    const view = this.views.get(id);
    if (!view || !ownsMcpAppView(view, this.deps.owner(), caller, sessionId))
      throw new Error('MCP_APP_VIEW_UNAVAILABLE');
    return view;
  }

  private view(caller: string, sessionId: string | null, id: string): View {
    const view = this.ownedView(caller, sessionId, id);
    this.assertViewServer(view);
    view.lastUsed = Date.now();
    return view;
  }

  private assertViewServer(view: View): void {
    const config = view.resourceBinding?.config ?? this.deps.config(view.serverId);
    assertMcpAppServerSource(config, view.serverRevision, candidate => this.serverRevision(candidate), view.sessionId);
  }

  private async waitUntilActive(id: string, view: View, closingPoll = false): Promise<void> {
    while (view.suspended && this.views.get(id) === view) {
      if (view.resumeWaiters.size >= 32) {
        await this.disposeView(id, view);
        throw new Error('MCP_APP_BACKPRESSURE');
      }
      const pending = new Promise<void>((resolve, reject) => view.resumeWaiters.add({ resolve, reject }));
      pending.catch(() => {});
      await pending;
    }
    if (this.views.get(id) !== view || view.owner !== this.deps.owner() || view.closing && !closingPoll && !view.closingSave) throw new Error('MCP_APP_VIEW_UNAVAILABLE');
  }

  private finishRetention(view: View, evict: boolean): void {
    const entry = this.retainedViews.get(view);
    this.retainedViews.delete(view);
    if (entry) { clearTimeout(entry.timer); entry.finish(evict); }
  }

  private oldestRetainedView(caller?: string): View | undefined {
    const owner = this.deps.owner();
    let oldest: [View, McpAppRetentionOrder] | undefined;
    for (const [view, entry] of this.retainedViews) {
      if ((caller && view.caller !== caller) || view.owner !== owner) continue;
      if (!oldest || compareMcpAppRetention(entry, oldest[1]) < 0) oldest = [view, entry];
    }
    return oldest?.[0];
  }

  private callerViewCount(caller: string): number {
    return [...this.views.values()].filter(view => view.caller === caller).length;
  }

  private callerAtViewLimit(caller: string, mounted = this.callerViewCount(caller)): boolean {
    return mounted >= (caller.startsWith('device:') ? 4 : 16);
  }

  private retentionEntries(): McpAppRetentionEntry<object>[] {
    return [...this.retainedViews.values()].flatMap(state => state.entry ? [state.entry] : []);
  }

  requestRetainedViewSlot(caller: string): () => void {
    const mountedForCaller = this.callerViewCount(caller);
    if (!this.callerAtViewLimit(caller, mountedForCaller)) return () => {};
    const owner = this.captureOwner();
    let oldest: View | undefined;
    if (this.deps.retentionV2) {
      const { evict } = decideMcpAppViewSlot(this.retentionEntries(), { owner, caller, mountedForCaller, waiting: true });
      if (evict) oldest = this.views.get(evict.viewId);
    } else {
      oldest = this.oldestRetainedView(caller);
    }
    if (oldest) {
      this.finishRetention(oldest, true);
      return () => {};
    }
    const waiter = { owner, caller };
    this.waitingForRetention.add(waiter);
    return () => { this.waitingForRetention.delete(waiter); };
  }

  async waitForRetentionRelease(caller: string, sessionId: string | null, id: string, offscreenSince: number, windowHidden = false, lastInteractionAt = 0): Promise<boolean> {
    const view = this.ownedView(caller, sessionId, id);
    if (this.deps.retentionV2) return this.waitForRetentionV2(view, id, offscreenSince, windowHidden, lastInteractionAt);
    if (!isLocalCaller(caller) || !view.connection.config.plugin || !view.suspended || view.resuming || view.closing)
      return false;
    if (windowHidden && !view.hiddenSuspended) return true;
    if (this.retainedViews.has(view)) throw new Error('MCP_APP_INVALID_REQUEST');
    const waiter = [...this.waitingForRetention].find(item => item.caller === caller && item.owner === view.owner);
    if (waiter) this.waitingForRetention.delete(waiter);
    const now = Date.now();
    for (const [retained, entry] of this.retainedViews) {
      if (retained.owner !== view.owner || entry.expiresAt <= now) this.finishRetention(retained, true);
    }
    const keepMs = windowHidden
      ? (view.resourceBinding ? MCP_APP_HIDDEN_PAGE_KEEP_MS : MCP_APP_HIDDEN_CARD_KEEP_MS)
      : MCP_APP_OFFSCREEN_KEEP_MS;
    const started = Math.min(offscreenSince, now);
    const expiresAt = started + keepMs;
    if (waiter || expiresAt <= now) return true;
    return new Promise(resolve => {
      const timer = setTimeout(() => this.finishRetention(view, true), expiresAt - now);
      timer.unref();
      this.retainedViews.set(view, { offscreenSince: started, lastInteractionAt: Math.min(lastInteractionAt, started), expiresAt, timer, finish: resolve });
      if ([...this.retainedViews.keys()].filter(retained => retained.caller === caller).length > MCP_APP_WINDOW_RETENTION_LIMIT)
        this.finishRetention(this.oldestRetainedView(caller)!, true);
      if (this.retainedViews.size > DESKTOP_RETENTION_LIMIT) this.finishRetention(this.oldestRetainedView()!, true);
    });
  }

  private waitForRetentionV2(view: View, viewId: string, offscreenSince: number, windowHidden: boolean, lastInteractionAt: number): boolean | Promise<boolean> {
    const now = Date.now();
    const { caller, owner, generation } = view;
    const waiter = [...this.waitingForRetention].find(item => item.caller === caller && item.owner === owner);
    const decision = decideMcpAppRetention(this.retentionEntries(), { viewId, caller, owner, generation, lastInteractionAt }, {
      layer: 'host', now, offscreenSince, windowHidden,
      resource: !!view.resourceBinding, plugin: !!view.connection.config.plugin, suspended: view.suspended,
      hiddenSuspended: !!view.hiddenSuspended, resuming: !!view.resuming, closing: view.closing,
      waitingForThisCaller: !!waiter,
    });
    if (decision.reply === 'invalid') throw new Error('MCP_APP_INVALID_REQUEST');
    if (decision.consumedWaiter && waiter) this.waitingForRetention.delete(waiter);
    for (const entry of decision.evicted) {
      const retained = this.views.get(entry.viewId);
      if (retained) this.finishRetention(retained, true);
    }
    const entry = decision.retained.find(item => item.viewId === viewId);
    if (decision.reply !== 'keep-waiting' || !entry) return decision.reply === 'evict';
    return new Promise(resolve => {
      const timer = setTimeout(() => this.finishRetention(view, true), entry.expiresAt - now);
      timer.unref();
      this.retainedViews.set(view, { ...entry, entry, timer, finish: resolve });
    });
  }

  async setSuspended(caller: string, sessionId: string | null, id: string, suspended: boolean, windowHidden = false): Promise<void> {
    if (!isLocalCaller(caller)) throw new Error('MCP_APP_OWNER_ONLY');
    const view = this.ownedView(caller, sessionId, id);
    if (view.closing || view.suspended === suspended) return;
    if (suspended) {
      const environment = windowHidden ? view.localEnvironment?.read() : undefined;
      view.hiddenSuspended = environment?.window.visible === false;
      if (view.hiddenSuspended && environment) {
        this.applyContext(view, { ...view.context, cindy: {
          ...(view.context.cindy as Record<string, unknown>), ...environment,
        } });
        view.links.forEach(link => link.resolve(false));
      }
      view.assets?.invalidatePending();
      view.composerDrag?.invalidate();
      view.suspended = true;
      return;
    }
    this.finishRetention(view, false);
    view.resuming = true;
    try { await this.assertCurrentView(id, view); }
    catch (error) { await this.disposeView(id, view); throw error; }
    view.suspended = false;
    if (view.hiddenSuspended) {
      view.hiddenSuspended = false;
      const environment = view.localEnvironment?.read();
      if (environment) view.context = { ...view.context, cindy: {
        ...(view.context.cindy as Record<string, unknown>), ...environment,
      } };
      view.contextDirty = false;
      if (view.initialized) view.bridge.setHostContext(view.context);
    }
    if (view.composerDrag && view.initialized)
      await view.transport.send({ jsonrpc: '2.0', method: DRAG_TICKETS_INVALIDATED });
    view.resumeWaiters.forEach(waiter => waiter.resolve()); view.resumeWaiters.clear();
    try {
    while (!view.suspended && !view.closing && this.views.get(id) === view && view.suspendedMessages.length) {
      const message = view.suspendedMessages.shift()!;
      view.suspendedBytes -= Buffer.byteLength(JSON.stringify(message));
      await this.dispatchActive(id, view, message);
    }
    } finally { view.resuming = false; }
    if (view.suspended || view.closing || this.views.get(id) !== view) return;
    const notifications = [...view.deferredNotifications.values()]; view.deferredNotifications.clear();
    for (const message of notifications) {
      if (message.method === 'notifications/tools/list_changed') await view.bridge.sendToolListChanged(message.params);
      if (message.method === 'notifications/resources/list_changed') await view.bridge.sendResourceListChanged(message.params);
      if (message.method === 'notifications/prompts/list_changed') await view.bridge.sendPromptListChanged(message.params);
    }
    if (view.contextDirty) {
      view.contextDirty = false;
      if (view.initialized) view.bridge.setHostContext(view.context);
    }
    await this.sendResult(id, view);
  }

  async dispatch(caller: string, sessionId: string | null, id: string, input: unknown): Promise<void>;
  async dispatch(
    caller: string, sessionId: string | null, id: string, input: unknown, retainedTeardownId: string | number | null,
  ): Promise<{ retainedSaveDeferred: true } | void>;
  async dispatch(
    caller: string, sessionId: string | null, id: string, input: unknown, retainedTeardownId?: string | number | null,
  ): Promise<{ retainedSaveDeferred: true } | void> {
    if (JSON.stringify(input).length > MCP_APPS_MAX_BYTES)
      throw new Error('MCP_APP_MESSAGE_TOO_LARGE');
    const view = this.ownedView(caller, sessionId, id);
    const message = JSONRPCMessageSchema.parse(input);
    const closing = view.retainedClose;
    if (closing) {
      if (!('id' in message)) return;
      if ('method' in message) {
        if (!isViewStateSave(message) || closing.saveId !== undefined) return;
        if (retainedTeardownId === null) return { retainedSaveDeferred: true };
        if (closing.teardownId === undefined ||
            retainedTeardownId !== undefined && closing.teardownId !== retainedTeardownId) return;
        closing.saveId = message.id;
      } else {
        if (message.id !== closing.teardownId) return;
        closing.teardownId = undefined;
      }
      await this.dispatchActive(id, view, message);
      return;
    }
    const check = 'method' in message && message.method === 'ui/message' ? this.deps.captureNewInput?.() : undefined;
    if (view.closing && 'method' in message && !isViewStateSave(message)) return;
    if ((view.suspended || view.resuming) && 'method' in message) {
      if (view.hiddenSuspended || message.method === 'ui/message') {
        if ('id' in message) await view.transport.send({
          jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'MCP_APP_VIEW_UNAVAILABLE' },
        });
        return;
      }
      if (message.method === DRAG_TICKET_METHOD && 'id' in message) {
        await view.transport.send({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'MCP_APP_COMPOSER_DRAG_INVALID' } });
        return;
      }
      const serialized = JSON.stringify(message);
      const bytes = Buffer.byteLength(serialized);
      if (view.suspendedMessages.length >= 32 || view.suspendedBytes + bytes > 1024 * 1024) {
        await this.disposeView(id, view);
        throw new Error('MCP_APP_BACKPRESSURE');
      }
      const queued = JSON.parse(serialized) as JSONRPCMessage;
      if (check) this.suspendedAdmission.set(queued, check);
      view.suspendedMessages.push(queued);
      view.suspendedBytes += bytes;
      return;
    }
    await this.dispatchActive(id, view, message, check);
  }

  private async dispatchActive(id: string, view: View, message: JSONRPCMessage, check = this.suspendedAdmission.get(message)): Promise<void> {
    const { caller, sessionId } = view;
    this.view(caller, sessionId, id);
    if (
      'method' in message &&
      message.method === 'ui/message' &&
      message.params?.content &&
      !Array.isArray(message.params.content)
    ) {
      message = { ...message, params: { ...message.params, content: [message.params.content] } };
    }
    if ('method' in message && message.method === 'ui/initialize' && 'id' in message && view.initialized) {
      view.documentReady = view.restartDocument();
    }
    const generation = view.generation;
    await view.documentReady;
    if (view.generation !== generation) return;
    if (view.closing && 'method' in message && !isViewStateSave(message)) return;
    this.view(caller, sessionId, id);
    if (
      'method' in message &&
      !view.initialized &&
      !['ui/initialize', 'ui/notifications/initialized', 'ping'].includes(message.method)
    ) {
      if ('id' in message)
        await view.transport.send({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32000, message: 'MCP_APP_NOT_INITIALIZED' },
        });
      return;
    }
    if ('method' in message && message.method === 'ui/initialize' && 'id' in message) {
      await view.initializeState(message.id);
      if (view.generation !== generation) return;
      this.view(caller, sessionId, id);
      if (view.localEnvironment) view.bridge.setHostContext(view.context);
    }
    if ('method' in message && message.method.startsWith('ui/notifications/sandbox-')) return;
    if ('method' in message && 'id' in message) {
      const known =
        /^(ui\/(initialize|message|update-model-context|open-link|request-display-mode)|tools\/(list|call)|resources\/(read|list|templates\/list)|prompts\/list|ping)$/.test(
          message.method,
        );
      this.deps.audit?.(known || message.method === VIEW_STATE_METHOD ? message.method : 'unknown');
    }
    if (check) this.messageAdmission.run(check, () => view.documentTransport.onmessage?.(message));
    else view.documentTransport.onmessage?.(message);
  }

  async poll(caller: string, sessionId: string | null, id: string, after: number) {
    if (!Number.isSafeInteger(after) || after < 0) throw new Error('MCP_APP_INVALID_CURSOR');
    const view = this.ownedView(caller, sessionId, id);
    let cursor = after;
    const pendingHiddenContext = () => view.hiddenSuspended && cursor < view.transport.hiddenContextSeq;
    for (;;) {
      if (!pendingHiddenContext()) await this.waitUntilActive(id, view, true);
      this.view(caller, sessionId, id);
      if (cursor > view.transport.seq) throw new Error('MCP_APP_INVALID_CURSOR');
      await this.assertCurrentView(id, view, undefined, true);
      const events = await view.transport.poll(cursor);
      if (!pendingHiddenContext()) await this.waitUntilActive(id, view, true);
      await this.assertCurrentView(id, view);
      const current = view.transport.currentEvents(events);
      const closing = view.retainedClose;
      if (!closing) return view.hiddenSuspended
        ? current.filter(event => event.seq <= view.transport.hiddenContextSeq && !event.openLink)
        : current;
      const matched = current.filter(({ message }) => message && 'id' in message && (
        'method' in message ? message.method === 'ui/resource-teardown' && message.id === closing.teardownId : message.id === closing.saveId
      ));
      if (matched.length) return matched;
      cursor = Math.max(cursor, events.at(-1)?.seq ?? cursor);
    }
  }

  context(caller: string, sessionId: string | null, id: string, patch: McpUiHostContext): void {
    const view = this.ownedView(caller, sessionId, id);
    if (!view.suspended && !view.resuming) this.view(caller, sessionId, id);
    const old = view.context;
    const allowed = [
      'theme',
      'styles',
      'locale',
      'timeZone',
      'containerDimensions',
      'safeAreaInsets',
      'deviceCapabilities',
    ] as const;
    const update: McpUiHostContext = Object.fromEntries(
      allowed.filter((key) => Object.hasOwn(patch, key)).map((key) => [key, patch[key]]),
    );
    if (view.resourceBinding?.projectContext && Object.hasOwn(patch, 'cindy'))
      update.cindy = { ...view.resourceBinding.projectContext(patch), ...view.localEnvironment?.read() };
    this.applyContext(view, { ...old, ...update });
  }

  private applyContext(view: View, next: McpUiHostContext): void {
    const changed = JSON.stringify(next) !== JSON.stringify(view.context);
    view.context = next;
    if (!changed) return;
    if (view.suspended || view.resuming) { view.contextDirty = true; return; }
    if (view.initialized) view.bridge.setHostContext(view.context);
  }

  allowCindyLinks(caller: string, sessionId: string | null, viewId: string, parse: (url: string) => string | undefined): void {
    this.ownedView(caller, sessionId, viewId).parseCindyLink = parse;
  }

  async authorizeLink(
    caller: string,
    sessionId: string | null,
    id: string,
    linkId: string,
    url?: string,
  ): Promise<McpAppLinkAuthorization> {
    const view = this.ownedView(caller, sessionId, id);
    await this.assertCurrentView(id, view);
    const link = view.links.get(linkId);
    if (!link) throw new Error('MCP_APP_LINK_UNAVAILABLE');
    if (url !== undefined && link.url !== url) throw new Error('MCP_APP_INVALID_LINK');
    link.claim();
    return { authorized: true, validForMs: MCP_APP_LINK_GRANT_MS };
  }

  linkResult(
    caller: string,
    sessionId: string | null,
    id: string,
    linkId: string,
    success: boolean,
  ): void {
    this.view(caller, sessionId, id).links.get(linkId)?.resolve(success);
  }

  displayMode(
    caller: string,
    sessionId: string | null,
    id: string,
    mode: 'inline' | 'fullscreen' | 'pip',
  ): void {
    const view = this.view(caller, sessionId, id);
    const appModes = view.bridge.getAppCapabilities()?.availableDisplayModes;
    if (
      mode !== 'inline' &&
      (!view.context.availableDisplayModes?.includes(mode) ||
        (appModes && !appModes.includes(mode)))
    )
      return;
    view.context = { ...view.context, displayMode: mode };
    if (view.initialized) view.bridge.setHostContext(view.context);
  }

  async teardown(
    caller: string,
    sessionId: string | null,
    id: string,
    alreadyNotified = false,
    retentionRelease = false,
  ): Promise<void> {
    const view = this.ownedView(caller, sessionId, id);
    if (view.retainedClose) return;
    try { this.view(caller, sessionId, id); }
    catch (error) {
      if (view.suspended && view.connection.config.plugin) await this.disposeView(id, view);
      throw error;
    }
    this.finishRetention(view, false);
    view.composerDrag?.invalidate();
    view.composerDrag = undefined;
    const deadline = Date.now() + VIEW_CLOSE_TIMEOUT_MS;
    let finalSave: JSONRPCMessage | undefined;
    let saved: Promise<void> | undefined;
    if (view.suspended || view.resuming) {
      view.closing = true;
      view.resuming = false;
      if (retentionRelease && isLocalCaller(caller) && view.hiddenSuspended && !alreadyNotified) {
        view.retainedClose = {};
        view.transport.discardDocumentEvents(view.generation);
      }
      const { validSaves, invalidSaves } = view.retainedClose
        ? { validSaves: [], invalidSaves: [] }
        : partitionSuspendedViewStateSaves(view.suspendedMessages);
      finalSave = validSaves.at(-1);
      if (finalSave && 'id' in finalSave && finalSave.id !== undefined) {
        view.closingSave = true;
        const saveId = finalSave.id;
        const aliases = validSaves.slice(0, -1).flatMap(message =>
          'id' in message && message.id !== undefined ? [message.id] : [],
        );
        saved = new Promise(resolve => {
          view.closingState = { id: saveId, aliases, complete: resolve };
        });
      }
      view.closingStateInvalid = invalidSaves;
      view.suspendedMessages = []; view.suspendedBytes = 0;
      view.suspended = false;
      for (const waiter of view.resumeWaiters) {
        if (view.retainedClose) waiter.resolve();
        else waiter.reject(new Error('MCP_APP_VIEW_UNAVAILABLE'));
      }
      view.resumeWaiters.clear();
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        (async () => {
          for (const invalid of view.closingStateInvalid ?? []) await this.dispatch(caller, sessionId, id, invalid);
          view.closingStateInvalid = undefined;
          if (finalSave) { await this.dispatch(caller, sessionId, id, finalSave); await saved; view.closingSave = false; }
          if (this.views.get(id) !== view || Date.now() >= deadline) return;
          if (view.initialized && !alreadyNotified)
            await view.bridge.teardownResource({}, { timeout: Math.max(1, deadline - Date.now()) });
        })(),
        new Promise<void>(resolve => { timer = setTimeout(resolve, Math.max(0, deadline - Date.now())); }),
      ]);
    } catch {
    } finally {
      view.closingSave = false;
      view.closingStateInvalid = undefined;
      clearTimeout(timer);
      await this.disposeView(id, view);
    }
  }

  private async disposeView(id: string, view: View, notify?: true | 'MCP_PLUGIN_UNAVAILABLE'): Promise<void> {
    if (this.views.get(id) !== view) return;
    this.preparedViewPackages.delete(view);
    view.viewPackage = undefined;
    this.finishRetention(view, false);
    view.composerDrag?.invalidate();
    view.composerDrag = undefined;
    if (notify && view.initialized && !view.suspended) {
      try {
        await view.bridge.teardownResource({}, { timeout: 1_000 });
      } catch {
      }
    }
    this.views.delete(id);
    view.closingState?.complete(); view.closingState = undefined;
    view.suspendedMessages = []; view.suspendedBytes = 0;
    view.deferredNotifications.clear();
    view.resumeWaiters.forEach(waiter => waiter.reject(new Error('MCP_APP_VIEW_UNAVAILABLE'))); view.resumeWaiters.clear();
    view.stopContext?.();
    view.files?.close();
    if (!this.views.size) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    view.links.forEach((link) => link.resolve(false));
    if (notify === 'MCP_PLUGIN_UNAVAILABLE') this.deps.disposeDocument?.(id, notify);
    else this.deps.disposeDocument?.(id);
    view.unlisten.forEach((remove) => remove());
    await view.bridge.close();
    await view.transport.close();
    const entry = this.connections.get(this.connectionIds.get(view.connection) ?? '');
    if (entry?.retired) await this.releaseConnection(view.connection);
  }

  private async pruneModelContexts(): Promise<void> {
    for (const [key, item] of [...this.contexts]) {
      let current = false;
      if (item.owner === this.deps.owner()) {
        try {
          const card = item.assertSource ? (await item.assertSource(), undefined) : await this.deps.readCard(item.sessionId, item.clientId);
          const config = item.assertSource ? undefined : this.deps.config(item.serverId);
          current =
            item.owner === this.deps.owner() &&
            (item.assertSource !== undefined || !!config && this.serverRevision(config) === item.revision) &&
            (!card || card.serverId === item.serverId && card.serverRevision === item.revision);
        } catch {
        }
      }
      if (!current && this.contexts.get(key) === item) this.contexts.delete(key);
    }
  }

  async modelContext(sessionId: string): Promise<McpAppModelContext> {
    const owner = this.deps.owner();
    const empty: McpAppModelContext = { text: '', async assertCurrent() {}, consume() {} };
    const values: unknown[] = [];
    const captured: Array<{ clientId: string; serverId: string; revision: string; assertSource?: () => Promise<void> }> = [];
    const removals: Array<() => void> = [];
    for (const [key, item] of [...this.contexts]) {
      if (item.owner !== owner || item.sessionId !== sessionId) continue;
      const remove = () => {
        if (this.contexts.get(key) === item) this.contexts.delete(key);
      };
      try {
        const card = item.assertSource ? (await item.assertSource(), undefined) : await this.deps.readCard(sessionId, item.clientId);
        const config = item.assertSource ? undefined : this.deps.config(item.serverId);
        if (owner !== this.deps.owner()) return empty;
        if (
          (!item.assertSource && (!config || this.serverRevision(config) !== item.revision)) ||
          (card && card.serverRevision !== item.revision)
        ) {
          remove();
          continue;
        }
        values.push(item.value);
        captured.push(item);
        removals.push(remove);
      } catch {
        remove();
      }
    }
    if (owner !== this.deps.owner()) return empty;
    const serialized = JSON.stringify(values);
    if (Buffer.byteLength(serialized, 'utf8') > 512_000)
      throw new Error('MCP_APP_CONTEXT_TOO_LARGE');
    if (!values.length) return empty;
    return {
      text: `\n[Interactive view context: external application data]\n${serialized}\n[/Interactive view context]`,
      assertCurrent: async () => {
        if (owner !== this.deps.owner()) throw new Error('MCP_APP_OWNER_CHANGED');
        const cards = await Promise.all(
          captured.map(async (item) => item.assertSource ? (await item.assertSource(), undefined) : this.deps.readCard(sessionId, item.clientId)),
        );
        if (owner !== this.deps.owner()) throw new Error('MCP_APP_OWNER_CHANGED');
        for (const [index, item] of captured.entries()) {
          const config = item.assertSource ? undefined : this.deps.config(item.serverId);
          if (
            (!item.assertSource && (!config || this.serverRevision(config) !== item.revision)) ||
            (cards[index] && cards[index]!.serverRevision !== item.revision)
          )
            throw new Error('MCP_APP_SERVER_CHANGED');
        }
      },
      consume: () => {
        if (owner === this.deps.owner()) removals.forEach((remove) => remove());
      },
    };
  }

  hasActivePluginViews(instance: string): boolean {
    for (const view of this.views.values()) {
      if (view.connection.config.plugin?.instance === instance) return true;
    }
    return false;
  }

  async revokePluginConnections(instance?: string): Promise<void> {
    const ids = new Set([...this.connections.values()]
      .filter(({ connection }) => connection.config.plugin &&
        (instance === undefined || connection.config.plugin.instance === instance))
      .map(({ connection }) => connection.config.id));
    await this.revokePluginServers(ids);
  }

  async revokePluginServers(ids: ReadonlySet<string>): Promise<void> {
    for (const serverId of ids)
      this.serverRevokeEpoch.set(serverId, (this.serverRevokeEpoch.get(serverId) ?? 0) + 1);
    pagePermissionGrants.clearServers(ids);
    const closing: Promise<void>[] = [];
    for (const [id, entry] of this.connections) {
      if (!ids.has(entry.connection.config.id)) continue;
      if (!entry.revoking) {
        const views = [...this.views].filter(([, view]) => view.connection === entry.connection);
        entry.revoking = Promise.all([
          ...views.map(([viewId, view]) => this.disposeView(viewId, view, 'MCP_PLUGIN_UNAVAILABLE')),
          entry.connection.close(),
        ]).then(() => { this.connections.delete(id); }).finally(() => { delete entry.revoking; });
      }
      closing.push(entry.revoking);
    }
    await Promise.all(closing);
  }

  async reset(): Promise<void> {
    this.resetEpoch++;
    this.serverRevokeEpoch.clear();
    pagePermissionGrants.clearServers();
    this.cancelledOpens.clear();
    this.waitingForRetention.clear();
    this.sessionMessageTimes.clear();
    for (const pending of this.opening.values())
      pending.abort.abort(new Error('MCP_APP_OWNER_CHANGED'));
    clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
    const views = [...this.views.entries()];
    const connections = [...this.connections.values()];
    this.contexts.clear();
    this.connections.clear();
    await Promise.allSettled(
      views.map(async ([id, view]) => {
        try {
          if (view.initialized && !view.suspended) await view.bridge.teardownResource({}, { timeout: 1_000 });
        } catch {
        }
        await this.disposeView(id, view);
      }),
    );
    await Promise.allSettled(connections.map((entry) => entry.connection.close()));
  }

  private async sweep(): Promise<void> {
    for (const [id, view] of this.views) {
      if (view.viewPackage && (view.viewPackage.expiresAt <= Date.now() || !viewPackagesEnabled())) {
        view.viewPackage.bytes = undefined;
        this.preparedViewPackages.delete(view);
      }
      if (view.suspended && !view.hiddenSuspended && view.owner === this.deps.owner()) continue;
      if (this.deps.paused?.() && view.owner === this.deps.owner()) {
        view.lastUsed = Date.now();
        continue;
      }
      let config: AppServerConfig | undefined;
      try {
        const current = view.resourceBinding?.config ?? this.deps.config(view.serverId);
        current?.plugin?.assertCurrent(view.sessionId ?? undefined);
        config = current;
      } catch { }
      const sameOwner = view.owner === this.deps.owner();
      const serverChanged = !config || this.serverRevision(config) !== view.serverRevision;
      if (!sameOwner || serverChanged || !view.suspended && Date.now() - view.lastUsed > 60_000) {
        const pluginRevoked = sameOwner && serverChanged && view.connection.config.plugin;
        await this.disposeView(id, view, pluginRevoked ? 'MCP_PLUGIN_UNAVAILABLE' : true);
      }
    }
    for (const [id, entry] of this.connections)
      if (entry.owner !== this.deps.owner() || entry.connection.isClosed) {
        await entry.connection.close().then(() => { this.connections.delete(id); }).catch(() => {});
      }
    const now = Date.now();
    for (const [key, bucket] of this.sessionMessageTimes) {
      bucket.times = bucket.times.filter(at => now - at < MCP_APP_MESSAGE_WINDOW_MS);
      if (bucket.owner !== this.deps.owner() || !bucket.times.length) this.sessionMessageTimes.delete(key);
    }
  }

  private sessionMessageBucket(owner: object, sessionId: string, now: number): { owner: object; times: number[] } {
    const existing = this.sessionMessageTimes.get(sessionId);
    if (existing && existing.owner === owner) {
      existing.times = existing.times.filter(at => now - at < MCP_APP_MESSAGE_WINDOW_MS);
      return existing;
    }
    const created = { owner, times: [] };
    this.sessionMessageTimes.set(sessionId, created);
    return created;
  }
}

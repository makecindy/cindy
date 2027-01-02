import { MODEL_CONNECTION_HEADER, type ModelPageConnection } from '../shared/officialModelPaging.js';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { request as requestHttp } from 'undici';

import type { IpcMainInvokeEvent } from 'electron';
import { resolveRemoteInvokeTimeoutMs } from '@cindy/device-link';
import { DEVICE_LINK_RECONCILIATION_PROBE_MARKER } from '@cindy/maker-shared/device-link-contract';
import { PROJECT_SETTINGS_SET_CHANNEL } from '@cindy/maker-shared/project-alias-sync';
import { HOST_PROJECT_SEARCH, HOST_CONTRACT_CHANNELS, type HostChannelDef } from '@cindy/maker-shared/host-channel-contract';
import { isPluginInstallAlwaysAllowForge } from '@cindy/maker-shared/interaction';
import { matchesHostIpcOwnerStamp, HOST_IPC_CALLER_DOCUMENT_HEADER, HOST_GIT_WATCH_STREAM_HEADER, HOST_GUEST_ADOPTION_CAPABILITY, HOST_STARTUP_RESUME_CAPABILITY, HOST_WINDOW_KEY_HEADER, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { createIpcError, isIpcErrorCode } from '../shared/ipc-errors.js';
import { isDataOwnerPushStamp, type DataOwnerPushStamp } from '../shared/dataOwnerPush.js';
import { GHOST_COMPOSER_LIST_CHANNEL } from '../shared/ghostComposer.js';
import { hostFailureIpcError } from '../shared/ipcError.js';
import { guardIpcRegistration, type IpcChannelUsage } from './ipcChannelUsage';
import { HostEventAuthorizationError, startHostEventStream, type HostConnectionState, type HostWallpaperStream } from '@cindy/maker-shared/host-event-stream';
import { verifyHostAttachmentRelease, type CutoverReleaseIdentity } from './hostReleaseIdentityCore.js';

export interface HostDelegationConfig {
  readonly baseUrl: string;
  readonly token: string;
  readonly instanceId?: string;
  readonly expectedRelease?: CutoverReleaseIdentity;
}

import { nativeWindowPublicKeySpki } from './hostWindowRoleCore.js';
import { HOST_DELEGATION_ENV } from './hostDelegationEnv.js';

export { HOST_DELEGATION_ENV };

export function resolveHostDelegation(input: {
  env: NodeJS.ProcessEnv;
  userDataDir: string;
}): HostDelegationConfig | null {
  const raw = input.env[HOST_DELEGATION_ENV]?.trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${HOST_DELEGATION_ENV} must be an absolute URL (got "${raw}")`);
  }
  const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
  if (!loopback || url.protocol !== 'http:' || url.username || url.password) {
    throw new Error(`${HOST_DELEGATION_ENV} must point at loopback; the host never listens off-machine`);
  }
  const tokenPath = path.join(input.userDataDir, 'host-api-token');
  let token: string;
  try {
    token = fs.readFileSync(tokenPath, 'utf-8').trim();
  } catch {
    throw new Error(`host delegation requires the profile API token at ${tokenPath}; run cindy-host once first`);
  }
  if (!token) throw new Error('host delegation token is empty');
  const instanceId = input.env.CINDY_HOST_INSTANCE?.trim();
  if (instanceId && !/^[a-zA-Z0-9-]{1,128}$/.test(instanceId)) throw new Error('Invalid Host instance identity');
  return { baseUrl: url.origin, token, ...(instanceId ? { instanceId } : {}) };
}

export function announceHostWindowKey(config: HostDelegationConfig | null, parent: NodeJS.Process = process) {
  if (parent.env.CINDY_HOST_WINDOW_IPC !== '1') return;
  delete parent.env.CINDY_HOST_WINDOW_IPC;
  if (!parent.connected || !parent.send || !config?.instanceId) return;
  parent.send({ type: 'cindy-window-key-v1', instanceId: config.instanceId, spki: nativeWindowPublicKeySpki }, (error: Error | null) => {
    if (error) console.warn('[host] Window endorsement unavailable');
  });
}

export interface HostClient {
  readonly instanceId?: string;
  request(path: string, body?: unknown, signal?: AbortSignal, extraHeaders?: Record<string, string>): Promise<unknown>;
}

export function createHostClient(config: HostDelegationConfig): HostClient {
  return {
    instanceId: config.instanceId,
    async request(path, body, signal, extraHeaders) {
      const url = `${config.baseUrl}${path}`;
      const init = {
        method: 'POST' as const,
        signal,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${config.token}`,
          ...(config.instanceId ? { 'x-cindy-host-instance': config.instanceId, [HOST_WINDOW_KEY_HEADER]: nativeWindowPublicKeySpki } : {}),
          ...(extraHeaders ?? {}),
        },
        body: JSON.stringify(body ?? null),
      };
      const projectSetInput =
        path === '/api/project-info/desktop-set'
          ? (body as { input?: unknown } | null | undefined)?.input
          : path === '/api/project-info/set'
            ? body
            : undefined;
      const isAsyncImport =
        projectSetInput !== null &&
        typeof projectSetInput === 'object' &&
        (projectSetInput as { asyncImport?: unknown }).asyncImport === true;
      const headersTimeout =
        projectSetInput !== undefined && !isAsyncImport
          ? resolveRemoteInvokeTimeoutMs(PROJECT_SETTINGS_SET_CHANNEL, [projectSetInput])
          : undefined;
      const response = headersTimeout
        ? await requestHttp(url, { ...init, headersTimeout }).then(({ statusCode, body }) => ({
            status: statusCode,
            ok: statusCode >= 200 && statusCode < 300,
            text: () => body.text(),
          }))
        : await fetch(url, { ...init, redirect: 'error' });
      const text = await response.text();
      if (!response.ok) {
        if (path === HOST_PROJECT_SEARCH.start.path && (response.status === 404 || response.status === 501)) {
          throw createIpcError('UNSUPPORTED_CAPABILITY', 'This Host does not support project search');
        }
        if (path === '/api/ghosts/roster-changed') {
          throw Object.assign(new Error('Host refused the roster change'), { status: response.status });
        }
        if ((path === '/api/auth/state' || path === '/control/attachment') && response.status === 401) {
          throw new HostEventAuthorizationError('Host authorization is required');
        }
        if (path.startsWith('/control/im-client/')) {
          let code: unknown;
          try { code = (JSON.parse(text) as { error?: unknown } | null)?.error; } catch { }
          if (code === 'owner_scope_changed') throw createIpcError('OWNER_CHANGED', 'The active account changed; try again');
          if (response.status === 404 && !isIpcErrorCode(code))
            throw createIpcError('UNSUPPORTED_CAPABILITY', 'This Host cannot manage IM transport from the client');
          if (code === 'owner_runtime_unavailable' || code === 'host_instance_required')
            throw createIpcError('PRECONDITION_FAILED', 'The Host account is not ready');
          if (response.status === 401 || response.status === 403)
            throw createIpcError('PERMISSION_DENIED', 'The Host refused the IM settings request');
          throw createIpcError(isIpcErrorCode(code) ? code : 'CONNECTION_FAILED', 'The Host rejected the IM settings request');
        }
        if (['/api/sessions/get', '/api/sessions/create', '/api/input/enqueue'].includes(path) && response.status === 409 &&
          text && JSON.parse(text)?.error === 'owner_scope_changed') {
          throw createIpcError('OWNER_CHANGED', 'Active account changed');
        }
        if ((path.startsWith('/api/auth/accounts/') || path === '/api/auth/logout') && text) {
          try {
            const parsed = JSON.parse(text) as { error?: unknown } | null;
            if (typeof parsed?.error === 'string' && /^[A-Z0-9_]{2,64}$/.test(parsed.error)) {
              if (parsed.error === 'HOST_PROFILE_IN_USE_BY_DESKTOP') {
                throw createIpcError('PRECONDITION_FAILED', 'HOST_PROFILE_IN_USE_BY_DESKTOP');
              }
              const err = new Error(`[${parsed.error}] ${parsed.error}`) as Error & { code?: string };
              err.code = parsed.error;
              throw err;
            }
          } catch (inner) {
            if (inner instanceof Error && (inner as { code?: unknown }).code) throw inner;
          }
        }
        if (text) {
          try {
            const mapped = hostFailureIpcError(JSON.parse(text));
            if (mapped) throw createIpcError(mapped.code, mapped.message);
          } catch (inner) {
            if (inner instanceof Error && (inner as { code?: unknown }).code) throw inner;
          }
        }
        throw new Error(text || `host ${path} failed (${response.status})`);
      }
      return text ? JSON.parse(text) : null;
    },
  };
}

export async function requestHostLocalMode(
  client: HostClient, action: 'enter-local' | 'exit-local', event: IpcMainInvokeEvent,
  captureTrustedDocument: (event: IpcMainInvokeEvent) => { id: string; signal: AbortSignal; assertCurrent(): void },
) {
  const document = captureTrustedDocument(event);
  document.assertCurrent();
  const instance = client.instanceId;
  if (!instance) throw createIpcError('PRECONDITION_FAILED', 'Host instance is required');
  const reply = await client.request('/api/auth/' + action, { document: document.id }, document.signal) as
    { instance?: string; document?: string; state?: unknown } | null;
  document.signal.throwIfAborted();
  document.assertCurrent();
  if (reply?.instance !== instance || reply.document !== document.id || !reply.state)
    throw createIpcError('PRECONDITION_FAILED', 'Local mode receipt changed');
  return reply.state;
}

export async function authorizeHostLocalMode(
  client: HostClient, action: 'enter-local' | 'exit-local',
  window: { id: string; signal: AbortSignal; assertCurrent(): void },
  source: { mode: string; dataOwnerId: string | null; ownerGeneration: number }, stream?: string,
) {
  const instance = client.instanceId;
  if (!instance) throw createIpcError('PRECONDITION_FAILED', 'Host instance is required');
  window.assertCurrent();
  const reply = await client.request('/api/auth/' + action, {
    window: window.id, source: { mode: source.mode, dataOwnerId: source.dataOwnerId, ownerGeneration: source.ownerGeneration },
    ...(stream ? { stream } : {}),
  }, window.signal) as { instance?: unknown; document?: unknown; ticket?: unknown } | null;
  window.signal.throwIfAborted();
  window.assertCurrent();
  if (reply?.instance !== instance || reply.document !== window.id || typeof reply.ticket !== 'string')
    throw createIpcError('PRECONDITION_FAILED', 'Local mode ticket changed');
  const id = reply.ticket;
  return {
    id, instance, document: window.id,
    async assertCommitted() {
      const receipt = await client.request('/api/auth/' + action, { committed: id, window: window.id }, window.signal) as
        { instance?: unknown; document?: unknown; committed?: unknown } | null;
      if (receipt?.instance !== instance || receipt.document !== window.id || receipt.committed !== true)
        throw createIpcError('RESULT_UNKNOWN', 'Local mode result could not be confirmed');
    },
  };
}

export function hostLocalModeAuthorizer(
  client: HostClient,
  openWindow?: (document: { id: string; signal: AbortSignal }) => Promise<{ instance: string; stream: string } | null>,
) {
  return async (
    window: { id: string; signal: AbortSignal; assertCurrent(): void }, _instance: string, action: 'enter-local' | 'exit-local',
    source: { mode: string; dataOwnerId: string | null; ownerGeneration: number },
  ) => {
    const opened = source.dataOwnerId ? await openWindow?.(window) : null;
    if (source.dataOwnerId && opened?.instance !== client.instanceId)
      throw createIpcError('PRECONDITION_FAILED', 'Host local mode unavailable');
    return authorizeHostLocalMode(client, action, window, source, opened?.stream);
  };
}

export const HOST_CLIENT_CAPABILITIES = {
  ghostMirrors: 'ghosts-mirrors',
  ghostComposerList: 'ghosts-composer-list',
} as const;

export const HOST_ATTACHMENT_DECLARATION = { capabilities: [HOST_STARTUP_RESUME_CAPABILITY, HOST_GUEST_ADOPTION_CAPABILITY] } as const;

export async function readHostCapability(client: HostClient, name: string): Promise<boolean | undefined> {
  try {
    const reply = await client.request('/control/attachment', null, AbortSignal.timeout(5000)) as { capabilities?: unknown; protocol?: unknown } | null;
    if (Array.isArray(reply?.capabilities)) return reply.capabilities.includes(name);
    if (reply?.protocol === 1 && reply.capabilities === undefined) return false;
  } catch { }
}

export async function readHostCapabilities(
  client: HostClient, onAttachment?: (capabilities: ReadonlySet<string>, instanceId?: string) => void,
): Promise<ReadonlySet<string>> {
  try {
    const body = await client.request('/control/attachment', HOST_ATTACHMENT_DECLARATION) as { capabilities?: unknown; instanceId?: unknown } | null;
    const offered = Array.isArray(body?.capabilities) ? body.capabilities : [];
    const capabilities = new Set(offered.filter((item): item is string => typeof item === 'string'));
    onAttachment?.(capabilities, typeof body?.instanceId === 'string' ? body.instanceId : undefined);
    return capabilities;
  } catch {
    return new Set();
  }
}

interface ProxiedChannel {
  readonly trustedRenderer?: boolean;
  readonly ownerBound?: boolean;
  readonly channel: string;
  readonly path: string;
  readonly body: (args: unknown[]) => unknown;
  readonly map?: (response: unknown) => unknown;
}

export const PROXIED_CHANNELS: readonly ProxiedChannel[] = [
  ...HOST_CONTRACT_CHANNELS.map((def: HostChannelDef) => ({
    channel: def.desktopChannel,
    path: def.hostPath,
    body: def.body ?? (() => null),
    map: def.map,
    trustedRenderer: def.trustedRenderer,
    ownerBound: def.ownerBound,
  })),
  {
    channel: 'maker:send',
    path: '/api/input/enqueue',
    body: ([sessionId, message, createOpts]) => {
      const options = createOpts as
        | { agentKind?: string; model?: string; workingDir?: string; effort?: string; permissionMode?: string }
        | undefined;
      const text = typeof message === 'string' ? message : (message as { content?: unknown })?.content;
      return {
        sessionId,
        item: {
          clientId: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
          text: typeof text === 'string' ? text : JSON.stringify(text ?? ''),
          persistedContent: typeof text === 'string' ? text : JSON.stringify(text ?? ''),
          model: options?.model ?? '',
          effort: options?.effort ?? '',
          permissionMode: options?.permissionMode ?? '',
          workingDir: options?.workingDir ?? '',
        },
      };
    },
    map: () => ({ accepted: true }),
  },
];

export function claimProxiedChannels(
  ipcMain: unknown,
  log: (channel: string) => void,
  routed: readonly string[] = [],
  negotiated: readonly string[] = [],
): void {
  const deferred = new Set(negotiated);
  const target = ipcMain as {
    handle(channel: string, listener: (...args: never[]) => unknown): void;
    __originalHandle?: (channel: string, listener: (...args: never[]) => unknown) => void;
  };
  const proxied = new Set([
    ...PROXIED_CHANNELS.map((entry) => entry.channel).filter((channel) => !deferred.has(channel)),
    ...routed,
  ]);
  const original = target.__originalHandle ?? target.handle.bind(target);
  target.__originalHandle = original;

  target.handle = (
    channel: string,
    listener: (...args: never[]) => unknown,
  ): void => {
    if (proxied.has(channel)) {
      log(channel);
      return;
    }
    original(channel, listener);
  };
}

export function claimProxiedEventChannels(
  ipcMain: unknown,
  channels: readonly string[],
  log: (channel: string) => void,
): void {
  const target = ipcMain as {
    on(channel: string, listener: (...args: never[]) => unknown): void;
    __originalOn?: (channel: string, listener: (...args: never[]) => unknown) => void;
  };
  const dropped = new Set(channels);
  const original = target.__originalOn ?? target.on.bind(target);
  target.__originalOn = original;
  target.on = (channel, listener) => {
    if (dropped.has(channel)) {
      log(channel);
      return target;
    }
    return original(channel, listener);
  };
}

export interface HostRelaunchActivityPolicy {
  readonly isLocalBusy: () => boolean;
}

export function createHostRelaunchActivityClientDelegate(
  client: HostClient,
  policy?: HostRelaunchActivityPolicy,
) {
  const localBusy = () => {
    try {
      return policy?.isLocalBusy() === true;
    } catch {
      return true;
    }
  };

  return {
    async readBlockingActivity(): Promise<{ busy: boolean; reasons: string[] }> {
      if (localBusy()) return { busy: true, reasons: ['computer-driver-maintenance'] };
      try {
        const response = await client.request('/api/relaunch/blocking-activity', {}) as { busy?: unknown } | null;
        if (localBusy()) return { busy: true, reasons: ['computer-driver-maintenance'] };
        return response?.busy === false
          ? { busy: false, reasons: [] }
          : { busy: true, reasons: ['host-busy'] };
      } catch {
        return { busy: true, reasons: ['host-probe-failed'] };
      }
    },
    async readActivityStatus(): Promise<{
      busy: boolean;
      activeTaskCount?: number;
      hasNonResumableBackgroundWork?: boolean;
    }> {
      const localBefore = localBusy();
      try {
        const response = await client.request('/api/relaunch/status', {}) as {
          busy?: unknown;
          activeTaskCount?: unknown;
          hasNonResumableBackgroundWork?: unknown;
        } | null;
        const hasLocal = localBefore || localBusy();
        if (!response || typeof response.busy !== 'boolean') {
          return { busy: true, ...(hasLocal ? { hasNonResumableBackgroundWork: true } : {}) };
        }
        const activeTaskCount =
          typeof response.activeTaskCount === 'number' ? response.activeTaskCount : undefined;
        const hostNonResumable =
          typeof response.hasNonResumableBackgroundWork === 'boolean'
            ? response.hasNonResumableBackgroundWork
            : undefined;
        if (hasLocal) {
          return {
            busy: true,
            ...(activeTaskCount !== undefined ? { activeTaskCount } : {}),
            hasNonResumableBackgroundWork: true,
          };
        }
        return {
          busy: response.busy,
          ...(activeTaskCount !== undefined ? { activeTaskCount } : {}),
          ...(hostNonResumable !== undefined ? { hasNonResumableBackgroundWork: hostNonResumable } : {}),
        };
      } catch {
        const hasLocal = localBefore || localBusy();
        return { busy: true, ...(hasLocal ? { hasNonResumableBackgroundWork: true } : {}) };
      }
    },
    async readBackgroundActivity(): Promise<{ busy: boolean; reasons: string[] }> {
      if (localBusy()) return { busy: true, reasons: ['computer-driver-maintenance'] };
      try {
        const response = await client.request('/api/relaunch/blocking-activity', { excludeTurns: true }) as {
          busy?: unknown;
        } | null;
        if (localBusy()) return { busy: true, reasons: ['computer-driver-maintenance'] };
        return response?.busy === false
          ? { busy: false, reasons: [] }
          : { busy: true, reasons: ['host-background-busy'] };
      } catch {
        return { busy: true, reasons: ['host-probe-failed'] };
      }
    },
  };
}

export interface HostDelegatedIpcDeps {
  readonly openAccountWindow?: (event: IpcMainInvokeEvent) => Promise<{ id: string; signal: AbortSignal; stream: string } | null>;
  readonly readTaskPrPlugins?: () => Promise<[string, string][]>;
  readonly forwardProjectWrite?: (client: HostClient, event: IpcMainInvokeEvent, input: unknown) => Promise<unknown>;
  readonly createWindowTask?: (event: IpcMainInvokeEvent, body: unknown) => Promise<unknown>;
  readonly assertTrusted?: (event: IpcMainInvokeEvent) => void;
  readonly readOwnerStamp?: () => DataOwnerPushStamp | null;
  readonly client: HostClient;
  readonly authorizePluginApproval?: (event: IpcMainInvokeEvent, channel: string, args: unknown[]) => boolean;
  readonly pluginApprovalHeaders?: (event: IpcMainInvokeEvent, channel: string, args: unknown[]) => Record<string, string> | undefined;
  readonly resolveLocalPluginInstallConsent?: (senderId: number, raw: unknown) => boolean;
  readonly relaunchActivity?: HostRelaunchActivityPolicy;
  readonly readOwner?: () => { dataOwnerId: string | null; ownerGeneration: number };
  readonly deferChannels?: readonly string[];
  readonly ipcMain: {
    removeHandler(channel: string): void;
    handle(
      channel: string,
      listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown,
    ): void;
  };
}

function needsWindowTask(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const body = value as { remoteHostId?: unknown; writableDirs?: unknown; localPluginWorktree?: unknown };
  return !body.remoteHostId && (body.localPluginWorktree !== undefined || (Array.isArray(body.writableDirs) && body.writableDirs.length > 0));
}

async function requestHostDelegatedEntry(
  deps: Pick<HostDelegatedIpcDeps, 'client' | 'readOwner'>,
  entry: ProxiedChannel,
  args: unknown[],
  extraHeaders?: Record<string, string>,
): Promise<unknown> {
  const owner = entry.ownerBound ? deps.readOwner?.() : undefined;
  if (entry.ownerBound && !owner) {
    throw createIpcError('PRECONDITION_FAILED', 'The active account is required');
  }
  const stillSameOwner = () => {
    if (!owner) return true;
    const now = deps.readOwner?.();
    return !!now && now.dataOwnerId === owner.dataOwnerId && now.ownerGeneration === owner.ownerGeneration;
  };
  const body = owner
    ? { ...(entry.body(args) as object), ownerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration }
    : entry.body(args);
  let response: unknown;
  try {
    response = await (extraHeaders
      ? deps.client.request(entry.path, body, undefined, extraHeaders)
      : deps.client.request(entry.path, body));
  } catch (error) {
    if (!stillSameOwner()) throw createIpcError('OWNER_CHANGED', 'The active account changed; try again');
    throw error;
  }
  if (!stillSameOwner()) throw createIpcError('OWNER_CHANGED', 'The active account changed; try again');
  return entry.map ? entry.map(response) : response;
}

export function createHostGhostComposerRead(deps: Pick<HostDelegatedIpcDeps, 'client' | 'readOwner'>) {
  const entry = PROXIED_CHANNELS.find(({ channel }) => channel === GHOST_COMPOSER_LIST_CHANNEL);
  if (!entry?.ownerBound) throw new Error('Owner-bound Host composer route missing');
  return (workingDir?: unknown) => requestHostDelegatedEntry(deps, entry, [workingDir]);
}

export function registerHostDelegatedIpc(deps: HostDelegatedIpcDeps): string[] {
  const installed: string[] = [];
  const target = deps.ipcMain as unknown as {
    __originalHandle?: (
      channel: string,
      listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown,
    ) => void;
    handle: (
      channel: string,
      listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown,
    ) => void;
    removeHandler(channel: string): void;
  };
  const rawHandle = target.__originalHandle
    ? target.__originalHandle.bind(target)
    : target.handle.bind(target);

  const loginVersions = new WeakMap<object, number>();
  const sentLoginRequests = new WeakMap<AbortSignal, Set<Promise<unknown>>>();
  const deferred = new Set(deps.deferChannels ?? []);
  for (const entry of PROXIED_CHANNELS) {
    if (deferred.has(entry.channel)) continue;
    deps.ipcMain.removeHandler(entry.channel);
    rawHandle(entry.channel, async (event, ...args: unknown[]) => {
      if (entry.trustedRenderer || entry.channel === 'auth:logout' || entry.channel === 'local-db:messages:work-details') {
        if (!deps.assertTrusted) throw new Error('Trusted renderer admission is required');
        deps.assertTrusted(event);
      }
      const login = ['auth:dispatch-login-action', 'auth:accounts:cancel-add', 'auth:get-login-state'].includes(entry.channel);
      const sender = event?.sender ?? event ?? deps;
      const action = entry.channel === 'auth:dispatch-login-action' ? (args[0] as { type?: string } | undefined)?.type : undefined;
      if (entry.channel === 'auth:accounts:begin-add' || entry.channel === 'auth:accounts:cancel-add'
        || action === 'back' || action === 'reset' || action === 'cancel-browser') {
        loginVersions.set(sender, (loginVersions.get(sender) ?? 0) + 1);
      }
      const loginVersion = loginVersions.get(sender);
      const preview = entry.channel === 'auth:accounts:list' && args[0] !== undefined;
      const leave = ['auth:accounts:switch', 'auth:logout', 'auth:accounts:begin-add'].includes(entry.channel);
      const rawOptions = args[entry.channel === 'auth:accounts:switch' ? 1 : 0];
      const options = rawOptions && typeof rawOptions === 'object' ? rawOptions : {};
      if (login || preview || (leave && (Object.hasOwn(options, 'sharedExecutionConfirmed') || Object.hasOwn(options, 'sharedExecutionReceipt')))) {
        const owner = deps.readOwnerStamp?.();
        if (login && (!owner?.dataOwnerId || !deps.openAccountWindow)) return requestHostDelegatedEntry(deps, entry, args);
        const document = await deps.openAccountWindow?.(event);
        const checkLoginVersion = () => {
          if ((login || entry.channel === 'auth:accounts:begin-add' || (preview && (args[0] as { leaveAction?: string })?.leaveAction === 'add-account'))
            && loginVersions.get(sender) !== loginVersion) throw createIpcError('AUTH_FLOW_SUPERSEDED', 'Login changed');
        };
        checkLoginVersion();
        if (document && entry.channel === 'auth:accounts:begin-add') {
          const sent = sentLoginRequests.get(document.signal);
          if (sent?.size) await Promise.allSettled([...sent]);
          checkLoginVersion();
        }
        if (login && !document && matchesHostIpcOwnerStamp(deps.readOwnerStamp?.(), owner!))
          return requestHostDelegatedEntry(deps, entry, args);
        if (!document || !owner?.dataOwnerId || document.signal.aborted || !matchesHostIpcOwnerStamp(deps.readOwnerStamp?.(), owner))
          throw createIpcError('OWNER_CHANGED', 'Active account changed');
        const request = requestHostDelegatedEntry(deps, entry, args, {
          [MODEL_CONNECTION_HEADER]: document.stream,
          [HOST_IPC_CALLER_DOCUMENT_HEADER]: document.id,
          'x-cindy-host-owner': owner.dataOwnerId,
          'x-cindy-host-owner-generation': String(owner.ownerGeneration),
        });
        const pending = sentLoginRequests.get(document.signal) ?? new Set<Promise<unknown>>();
        if (login) {
          sentLoginRequests.set(document.signal, pending);
          pending.add(request);
        }
        const result = await request.finally(() => pending.delete(request));
        checkLoginVersion();
        if ((preview || entry.channel === 'auth:get-login-state') && (document.signal.aborted || !matchesHostIpcOwnerStamp(deps.readOwnerStamp?.(), owner)))
          throw createIpcError('OWNER_CHANGED', 'Active account changed');
        return result;
      }
      if (entry.channel === 'ghosts:card:list-by-session' && typeof args[0] === 'object') {
        if (!deps.assertTrusted) throw new Error('Trusted renderer admission is required');
        deps.assertTrusted(event);
        const owner = deps.readOwnerStamp?.();
        if (!owner?.dataOwnerId) throw createIpcError('OWNER_CHANGED', 'Active account changed');
        const result = await requestHostDelegatedEntry(deps, entry, args);
        const taskPrPlugins = await deps.readTaskPrPlugins?.() ?? [];
        if (!matchesHostIpcOwnerStamp(deps.readOwnerStamp?.(), owner))
          throw createIpcError('OWNER_CHANGED', 'Active account changed');
        return { ...(result as object), taskPrPlugins };
      }
      if (entry.channel === 'local-db:sessions:create' && deps.createWindowTask && needsWindowTask(args[0])) {
        if (!deps.assertTrusted) throw new Error('Trusted renderer admission is required');
        deps.assertTrusted(event);
        return deps.createWindowTask(event, args[0]);
      }
      if (entry.channel === PROJECT_SETTINGS_SET_CHANNEL) {
        if (!deps.forwardProjectWrite) throw createIpcError('PERMISSION_DENIED', 'Project window unavailable');
        return deps.forwardProjectWrite(deps.client, event, args[0]);
      }
      if (entry.channel === 'maker:resolve-interaction') {
        const decision = args[1];
        if (
          decision
          && typeof decision === 'object'
          && !Array.isArray(decision)
          && (decision as Record<string, unknown>).behavior === 'allow'
          && ((decision as Record<string, unknown>).kind === undefined || (decision as Record<string, unknown>).kind === 'permission')
          && isPluginInstallAlwaysAllowForge((decision as Record<string, unknown>).permissionUpdates)
        ) {
          if (!deps.assertTrusted) throw createIpcError('PERMISSION_DENIED', 'Trusted renderer admission is required');
          deps.assertTrusted(event);
        }
      }
      let extraHeaders: Record<string, string> | undefined;
      if (['ghosts:request-task-approval', 'ghosts:confirm:resolve', 'ghosts:install-consent:resolve'].includes(entry.channel)) {
        if (entry.channel === 'ghosts:confirm:resolve' || entry.channel === 'ghosts:install-consent:resolve') {
          const rawPayload = args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])
            ? args[0] as Record<string, unknown>
            : null;
          if (
            rawPayload
            && (
              rawPayload.cancel !== undefined
              || rawPayload.alwaysAllowForge !== undefined
              || rawPayload.grantForgeAlwaysAllow !== undefined
              || rawPayload.permissionUpdates !== undefined
              || (
                rawPayload.deferAfterEngineTurns !== undefined
                && (
                  entry.channel !== 'ghosts:install-consent:resolve'
                  || typeof rawPayload.deferAfterEngineTurns !== 'boolean'
                  || (rawPayload.deferAfterEngineTurns && rawPayload.confirmed !== true)
                )
              )
            )
          ) {
            throw createIpcError('INVALID_PARAMS', 'Invalid plugin confirmation response');
          }
        }
        if (deps.authorizePluginApproval?.(event, entry.channel, args) !== true) {
          if (entry.channel === 'ghosts:install-consent:resolve' && deps.resolveLocalPluginInstallConsent && deps.assertTrusted) {
            deps.assertTrusted(event);
            if (deps.resolveLocalPluginInstallConsent(event.sender.id, args[0])) return { handled: true };
          }
          throw createIpcError('PERMISSION_DENIED', 'Host approval requires its trusted owner window.');
        }
        extraHeaders = deps.pluginApprovalHeaders?.(event, entry.channel, args);
      }
      if (entry.channel === 'update-relaunch:blocking-activity') {
        const isLocalBusyNow = () => {
          try {
            return deps.relaunchActivity?.isLocalBusy() === true;
          } catch {
            return true;
          }
        };
        if (isLocalBusyNow()) return true;
        try {
          const response = await deps.client.request(entry.path, entry.body(args));
          if (isLocalBusyNow()) return true;
          return entry.map ? entry.map(response) : response;
        } catch {
          return true;
        }
      }
      if (entry.channel === 'update-relaunch:blocking-summary') {
        const isLocalBusyNow = () => {
          try {
            return deps.relaunchActivity?.isLocalBusy() === true;
          } catch {
            return true;
          }
        };
        if (isLocalBusyNow()) {
          return { busy: true, categories: [], companionNames: [] };
        }
        try {
          const response = await deps.client.request(entry.path, entry.body(args)) as {
            busy?: unknown;
            categories?: unknown;
            companionNames?: unknown;
          } | null;
          if (isLocalBusyNow()) {
            return { busy: true, categories: [], companionNames: [] };
          }
          if (!response || typeof response.busy !== 'boolean') {
            return { busy: true, categories: [], companionNames: [] };
          }
          if (response.busy === false) {
            return { busy: false, categories: [], companionNames: [] };
          }
          return {
            busy: true,
            categories: Array.isArray(response.categories) ? response.categories : [],
            companionNames: Array.isArray(response.companionNames) ? response.companionNames : [],
          };
        } catch {
          return { busy: true, categories: [], companionNames: [] };
        }
      }
      if (entry.channel === 'local-db:sessions:get' && args[1] !== undefined &&
          args[1] !== DEVICE_LINK_RECONCILIATION_PROBE_MARKER) {
        if (!deps.assertTrusted) throw new Error('Trusted renderer admission is required');
        deps.assertTrusted(event);
        const expected = args[1];
        const matchesExpected = (stamp: unknown) =>
          isDataOwnerPushStamp(stamp) && isDataOwnerPushStamp(expected) &&
          stamp.dataOwnerId === expected.dataOwnerId &&
          stamp.ownerGeneration === expected.ownerGeneration;
        if (!matchesExpected(deps.readOwnerStamp?.()))
          throw createIpcError('OWNER_CHANGED', 'Active account changed');
        const response = await deps.client.request(entry.path, {
          sessionId: args[0],
          owner: expected,
        }) as { owner?: unknown; session?: unknown } | null;
        if (!matchesExpected(deps.readOwnerStamp?.()))
          throw createIpcError('OWNER_CHANGED', 'Active account changed');
        if (!response || !Object.hasOwn(response, 'session') || !matchesExpected(response.owner))
          throw createIpcError('UNSUPPORTED_CAPABILITY', 'Host did not verify the account for this read');
        return response.session;
      }
      return requestHostDelegatedEntry(deps, entry, args, extraHeaders);
    });
    installed.push(entry.channel);
  }
  return installed;
}

export interface UnsupportedMakerFallbackDeps {
  readonly ipcMain: unknown;
  readonly channels?: readonly string[];
  readonly log?: (channel: string) => void;
  readonly usage?: IpcChannelUsage;
}

export function installUnsupportedMakerFallbacks(deps: UnsupportedMakerFallbackDeps): void {
  const target = deps.ipcMain as {
    _invokeHandlers?: Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>;
    handle?: (
      channel: string,
      listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown,
    ) => void;
    __originalHandle?: (
      channel: string,
      listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown,
    ) => void;
  };

  const createFallback = (channel: string) => async () => {
    throw createIpcError(
      'UNSUPPORTED_CAPABILITY',
      `Capability ${channel} is not supported in host client mode`,
    );
  };

  if (deps.channels && target.handle) {
    const rawHandle = target.__originalHandle
      ? target.__originalHandle.bind(target)
      : target.handle.bind(target);
    const proxied = new Set(PROXIED_CHANNELS.map((e) => e.channel));
    for (const ch of deps.channels) {
      if (ch.startsWith('maker:') && !proxied.has(ch)) {
        rawHandle(ch, createFallback(ch));
      }
    }
  }

  if (target._invokeHandlers instanceof Map) {
    const handlers = target._invokeHandlers;
    const registering = guardIpcRegistration(target);
    const origHas = handlers.has.bind(handlers);
    const origGet = handlers.get.bind(handlers);
    const fallsBack = (channel: unknown): channel is string =>
      typeof channel === 'string' && channel.startsWith('maker:');
    const logged = new Set<string>();
    handlers.has = (channel: string) => {
      if (origHas(channel)) return true;
      if (registering()) return false;
      if (fallsBack(channel)) return true;
      if (typeof channel === 'string') deps.usage?.record(channel, 'invoke', 'missing');
      return false;
    };
    handlers.get = (channel: string) => {
      const existing = origGet(channel);
      if (existing || registering() || !fallsBack(channel)) return existing;
      if (!logged.has(channel)) {
        logged.add(channel);
        deps.log?.(channel);
      }
      deps.usage?.record(channel, 'invoke', 'unsupported');
      return createFallback(channel);
    };
  }
}

export interface HostDelegatedSyncHandle {
  readCurrent(): Promise<unknown>;
  readonly ready: Promise<void>;
  refresh(): Promise<void>;
  clear(): void;
}

export function registerHostDelegatedSync(input: {
  readonly channel: string;
  readonly path: string;
  readonly client: HostClient;
  readonly map?: (response: unknown) => unknown;
  readonly fallback?: unknown;
  readonly replyFor?: (event: { returnValue: unknown }, value: unknown) => unknown;
  readonly ipcMain: { on(channel: string, listener: (event: { returnValue: unknown }) => void): void };
}): HostDelegatedSyncHandle {
  let installed = false;
  let hasValue = false;
  let current: unknown = input.fallback;
  let snapshot: Promise<void> | undefined;

  const ensureListener = () => {
    if (installed) return;
    installed = true;
    input.ipcMain.on(input.channel, (event) => {
      const value = hasValue ? current : input.fallback;
      event.returnValue = input.replyFor ? input.replyFor(event, value) : value;
    });
  };

  const refresh = (): Promise<void> => {
    const request = input.client.request(input.path).then((response) => {
      if (request !== snapshot) return;
      current = input.map ? input.map(response) : response;
      hasValue = true;
      ensureListener();
    });
    snapshot = request;
    return request;
  };

  const readCurrent = async () => {
    const request = snapshot ?? refresh();
    try {
      await request;
    } catch {
      if (request === snapshot) snapshot = undefined;
      throw createIpcError('CONNECTION_FAILED', 'Host snapshot unavailable');
    }
    if (request !== snapshot) throw createIpcError('PRECONDITION_FAILED', 'Host snapshot changed');
    return current;
  };

  const clear = () => {
    snapshot = undefined;
    hasValue = false;
    current = input.fallback;
  };

  ensureListener();
  const ready = refresh().catch(() => undefined);
  return { ready, refresh, clear, readCurrent };
}

export function pushBelongsToOwner(
  ownerStamp: unknown,
  current: { readonly dataOwnerId: string | null; readonly ownerGeneration: number },
): boolean {
  if (!ownerStamp || typeof ownerStamp !== 'object') return false;
  const stamp = ownerStamp as { dataOwnerId?: unknown; ownerGeneration?: unknown };
  if (typeof stamp.dataOwnerId !== 'string' || typeof stamp.ownerGeneration !== 'number') return false;
  return stamp.dataOwnerId === current.dataOwnerId
    && stamp.ownerGeneration === current.ownerGeneration;
}

export function forwardScheduleEvent(input: {
  readonly event: unknown;
  readonly ownerStamp: unknown;
  readonly boundaryPending: boolean;
  readonly currentOwner: { readonly dataOwnerId: string | null; readonly ownerGeneration: number };
  readonly send: (event: unknown) => void;
}): boolean {
  if (input.boundaryPending) return false;
  if (!pushBelongsToOwner(input.ownerStamp, input.currentOwner)) return false;
  input.send(input.event);
  return true;
}

export interface HostEventBridgeInput {
  readonly baseUrl: string;
  readonly token: string;
  readonly instanceId?: string;
  readonly expectedRelease?: CutoverReleaseIdentity;
  readonly owner?: () => { dataOwnerId: string | null; ownerGeneration: number };
  readonly broadcast: (payload: unknown) => void;
  readonly onSettingsChanged?: (domain: string, value: unknown) => void;
  readonly onSessionChanged?: (event: unknown) => void;
  readonly onMessageCreated?: (event: unknown) => void;
  readonly onMessageDeleted?: (event: unknown) => void;
  readonly onErrorPersisted?: (event: unknown) => void;
  readonly orcaMemberRefresh?: ReturnType<typeof import('./orcaMemberReadCore.js').createOrcaMemberRefresh>;
  readonly onRightSidebarTabsChanged?: (event: unknown) => void;
  readonly onSubagentRunsChanged?: (event: unknown) => void;
  readonly onProjectAliasesChanged?: (event: { catalogChanged?: boolean }) => void;
  readonly onTaskTagsChanged?: (payload: unknown, ownerStamp?: unknown) => void;
  readonly onInputProjection?: (projection: unknown) => void;
  readonly onInteractionRequest?: (payload: unknown) => void;
  readonly onInteractionDismissed?: (payload: unknown) => void;
  readonly onAuthChanged?: (payload: unknown) => void;
  readonly onPluginPush?: (channel: string, payload: unknown, ownerStamp?: unknown) => void;
  readonly onPluginUiState?: (frame: { document: string; streamId: string; ownerStamp: unknown; epoch: string; updates: unknown[] }) => void;
  readonly onProjectSearch?: (id: string, batch: { searchId: string; events: import('@cindy/file-browser-core').SearchEvent[] }) => void;
  readonly onTerminalData?: (payload: unknown, ownerStamp?: unknown) => void;
  readonly onTerminalExit?: (payload: unknown, ownerStamp?: unknown) => void;
  readonly onScheduleEvent?: (event: unknown, ownerStamp?: unknown) => void;
  readonly onError?: (error: unknown) => void;
  readonly onConnectionState?: (state: HostConnectionState) => void;
  readonly onWallpaperProgressReady?: (stream: HostWallpaperStream) => void;
  readonly onModelConnection?: (stream?: ModelPageConnection) => void;
  readonly onGitWatchStream?: (stream?: { id: string; owner: HostIpcOwnerStamp; signal: AbortSignal; client: HostClient }) => void;
  readonly beforeEvents?: (signal: AbortSignal, instanceId?: string) => Promise<void>;
}

export function startHostEventBridge(input: HostEventBridgeInput) {
  const client = createHostClient(input);
  async function eventInstance(signal: AbortSignal): Promise<string | undefined> {
    if (!input.expectedRelease && (input.instanceId || !input.owner)) return input.instanceId;
    const reply = await client.request('/control/attachment', HOST_ATTACHMENT_DECLARATION, signal) as {
      protocol?: unknown; instanceId?: unknown;
    } | null;
    if (reply?.protocol !== 1 || typeof reply.instanceId !== 'string'
      || !/^[a-zA-Z0-9-]{1,128}$/.test(reply.instanceId)) {
      throw new Error('Host attachment did not identify the event instance');
    }
    if (input.instanceId && reply.instanceId !== input.instanceId) {
      throw new Error('Host attachment instance changed');
    }
    if (input.expectedRelease && !verifyHostAttachmentRelease(reply, input.expectedRelease)) {
      throw new Error('Host attachment release mismatch');
    }
    return reply.instanceId;
  }
  let subscribedInstance: string | undefined;
  let subscribedOwner: ReturnType<NonNullable<HostEventBridgeInput['owner']>> | undefined;
  let modelConnection: ModelPageConnection | undefined;
  let modelDisconnect: AbortController | undefined;
  let gitWatchStream: Parameters<NonNullable<HostEventBridgeInput['onGitWatchStream']>>[0];
  const refreshOwner = () => {
    const owner = input.owner?.();
    if (subscribedOwner && owner && (owner.dataOwnerId !== subscribedOwner.dataOwnerId
      || owner.ownerGeneration !== subscribedOwner.ownerGeneration)) {
      subscribedOwner = undefined;
      connection.reconnect();
    }
  };
  const connection = startHostEventStream({
    projectSearch: !!input.onProjectSearch,
    confirmations: true,
    nativeSkillProgress: true,
    pluginUi: !!input.onPluginUiState,
    wallpaperProgress: input.onWallpaperProgressReady && input.onModelConnection && input.owner ? {
      connection: () => modelConnection, owner: input.owner.bind(input), onReady: input.onWallpaperProgressReady.bind(input),
    } : undefined,
    open: async (query, signal) => {
      subscribedOwner = undefined;
      const instance = await eventInstance(signal);
      subscribedInstance = instance;
      if (input.owner) await input.beforeEvents?.(signal, instance);
      signal.throwIfAborted();
      const activeOwner = input.owner?.();
      const owner = activeOwner && input.onWallpaperProgressReady ? { ...activeOwner } : activeOwner;
      subscribedOwner = owner;
      modelDisconnect = new AbortController();
      modelConnection = owner && instance && input.onModelConnection ? { id: randomUUID(), instance, owner,
        signal: AbortSignal.any([signal, modelDisconnect.signal]) } : undefined;
      gitWatchStream = owner?.dataOwnerId && input.onGitWatchStream ? {
        id: randomUUID(), owner, signal, client: createHostClient({ ...input, instanceId: instance }),
      } : undefined;
      return fetch(`${input.baseUrl}/events${query}`, {
        headers: { authorization: 'Bearer ' + input.token,
          ...(instance ? { 'x-cindy-host-instance': instance, [HOST_WINDOW_KEY_HEADER]: nativeWindowPublicKeySpki } : {}),
          ...(input.orcaMemberRefresh ? { 'x-cindy-orca-index': '1' } : {}),
          ...(modelConnection ? { [MODEL_CONNECTION_HEADER]: modelConnection.id } : {}),
          ...(gitWatchStream ? { [HOST_GIT_WATCH_STREAM_HEADER]: gitWatchStream.id } : {}),
          ...(owner ? {
            'x-cindy-host-owner': owner.dataOwnerId ?? '',
            'x-cindy-host-owner-generation': String(owner.ownerGeneration),
          } : {}),
        }, signal, redirect: 'error',
      });
    },
    beforeEvents: async (signal) => {
      await input.beforeEvents?.(signal, subscribedInstance);
      if (!signal.aborted) refreshOwner();
    },
    onState: state => {
      input.orcaMemberRefresh?.state(state, subscribedOwner);
      if (state.status !== 'connected') modelDisconnect?.abort();
      input.onModelConnection?.(state.status === 'connected' ? modelConnection : undefined);
      input.onGitWatchStream?.(state.status === 'connected' ? gitWatchStream : undefined);
      input.onConnectionState?.(state);
    },
    onError: input.onError,
    onEvent: payload => {
      if ((payload?.type === 'input_projection' || payload?.type === 'message_created' || payload?.type === 'error')
        && Object.hasOwn(payload, 'ownerStamp')) {
        const owner = input.owner?.();
        if (!owner?.dataOwnerId || !subscribedOwner || !matchesHostIpcOwnerStamp(payload.ownerStamp, subscribedOwner)
          || !matchesHostIpcOwnerStamp(payload.ownerStamp, owner)) return;
      }
      if (payload?.type === 'project_search') {
        input.onProjectSearch?.(payload.streamId, payload.batch);
      } else if (payload?.type === 'orca_worker_changed') {
        const { type, seq, leadSessionId, sessionId, ownerStamp } = payload;
        const active = input.owner?.();
        if (ownerStamp !== undefined && (!subscribedOwner || !active || !matchesHostIpcOwnerStamp(ownerStamp, active)
          || !matchesHostIpcOwnerStamp(ownerStamp, subscribedOwner))) return;
        if (ownerStamp !== undefined && (typeof leadSessionId !== 'string'
          || !input.orcaMemberRefresh?.event(leadSessionId, ownerStamp))) return;
        input.broadcast({ type, seq, leadSessionId, sessionId });
      } else if (payload?.type === 'input_projection') {
        input.onInputProjection?.(payload.projection);
      } else if (payload?.type === 'interaction_request') {
        input.onInteractionRequest?.({ sessionId: payload.sessionId, request: payload.request });
      } else if (payload?.type === 'interaction_dismissed') {
        input.onInteractionDismissed?.({
          sessionId: payload.sessionId,
          requestId: payload.requestId,
          reason: payload.reason,
          ...(typeof payload.withdrawalReason === 'string' ? { withdrawalReason: payload.withdrawalReason } : {}),
        });
      } else if (payload?.type === 'auth_changed') {
        if (!subscribedOwner || typeof payload.ownerGeneration !== 'number'
          || payload.ownerGeneration >= subscribedOwner.ownerGeneration) input.onAuthChanged?.(payload);
      } else if (payload?.type === 'schedule_event') {
        input.onScheduleEvent?.(payload.event, payload.ownerStamp);
      } else if (payload?.type === 'plugin_push') {
        input.onPluginPush?.(payload.channel, payload.payload, payload.ownerStamp);
      } else if (payload?.type === 'plugin_ui_state') {
        input.onPluginUiState?.({ document: payload.document, streamId: payload.streamId, ownerStamp: payload.ownerStamp,
          epoch: payload.epoch, updates: payload.updates });
      } else if (payload?.type === 'group_resource_changed' && typeof payload.groupId === 'string') {
        input.onPluginPush?.('maker:bot-group:changed', { groupId: payload.groupId, change: 'updated' }, payload.ownerStamp);
      } else if (payload?.type === 'new_maker_worktree_branch_changed') {
        input.onPluginPush?.('maker:new-maker-worktree-branch:changed', payload.snapshot, payload.ownerStamp);
      } else if (payload?.type === 'new_maker_defaults_changed') {
        input.onPluginPush?.('maker:new-maker-draft:changed', payload.defaults, payload.ownerStamp);
      } else if (payload?.type === 'terminal_data') {
        input.onTerminalData?.({ id: payload.id, chunk: payload.chunk, generation: payload.generation, sequence: payload.sequence }, payload.ownerStamp);
      } else if (payload?.type === 'terminal_exit') {
        input.onTerminalExit?.({ id: payload.id, exit: payload.exit, generation: payload.generation }, payload.ownerStamp);
      } else if (payload?.type === 'settings_changed') {
        input.onSettingsChanged?.(payload.domain, payload.value);
      } else if (payload?.type === 'appearance_changed') {
        input.onSettingsChanged?.('appearance', payload.appearance);
      } else if (payload?.type === 'session_changed') {
        input.onSessionChanged?.(payload);
      } else if (payload?.type === 'message_created') {
        input.onMessageCreated?.(payload);
      } else if (payload?.type === 'message_deleted') {
        input.onMessageDeleted?.(payload);
      } else if (payload?.type === 'error_persisted') {
        input.onErrorPersisted?.(payload);
      } else if (payload?.type === 'right_sidebar_tabs_changed') {
        input.onRightSidebarTabsChanged?.({ sessionId: payload.sessionId });
      } else if (payload?.type === 'subagent_runs_changed') {
        input.onSubagentRunsChanged?.(payload);
      } else if (payload?.type === 'project_aliases_changed') {
        input.onProjectAliasesChanged?.(payload);
      } else if (payload?.type === 'task_tags_changed') {
        input.onTaskTagsChanged?.(payload.payload, payload.ownerStamp);
      } else {
        input.broadcast(payload);
      }
    },
  });
  return Object.assign(() => connection.stop(), {
    reconnect: () => connection.reconnect(),
    refreshOwner,
  });
}

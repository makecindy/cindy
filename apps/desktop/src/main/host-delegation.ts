/**
 * Host delegation — run Electron as a client of `cindy-host`.
 *
 * With `CINDY_HOST_API` set, the desktop stops assembling its own runtime and
 * forwards the covered renderer channels to the host's loopback API. Channels
 * outside the allowlist fail loudly instead of silently falling back, so a
 * half-migrated surface is visible rather than pretending to work.
 *
 * The covered set is exactly what the web client already runs end to end:
 * tasks, task messages, providers, agent capabilities, the composer input queue,
 * and the runtime event stream.
 */

import fs from 'node:fs';
import path from 'node:path';

import type { IpcMainInvokeEvent } from 'electron';
import { DEVICE_LINK_RECONCILIATION_PROBE_MARKER } from '@cindy/maker-shared/device-link-contract';
import { PROJECT_SETTINGS_SET_CHANNEL } from '@cindy/maker-shared/project-alias-sync';
import { HOST_CONTRACT_CHANNELS, type HostChannelDef } from '@cindy/maker-shared/host-channel-contract';
import { createIpcError, isIpcErrorCode } from '../shared/ipc-errors.js';
import { isDataOwnerPushStamp, type DataOwnerPushStamp } from '../shared/dataOwnerPush.js';
import { GHOST_COMPOSER_LIST_CHANNEL } from '../shared/ghostComposer.js';
import { hostFailureIpcError } from '../shared/ipcError.js';
import { guardIpcRegistration, type IpcChannelUsage } from './ipcChannelUsage';
import { HostEventAuthorizationError, startHostEventStream, type HostConnectionState } from '@cindy/maker-shared/host-event-stream';

export interface HostDelegationConfig {
  readonly baseUrl: string;
  readonly token: string;
  readonly instanceId?: string;
}

import { HOST_DELEGATION_ENV } from './hostDelegationEnv.js';

export { HOST_DELEGATION_ENV };

/**
 * Resolve the delegation target. Returns null when disabled, and throws when
 * enabled but incomplete — a misconfigured client must not boot a second
 * runtime by accident.
 */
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

export interface HostClient {
  request(path: string, body?: unknown, signal?: AbortSignal): Promise<unknown>;
}

export function createHostClient(config: HostDelegationConfig): HostClient {
  return {
    async request(path, body, signal) {
      const response = await fetch(`${config.baseUrl}${path}`, {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${config.token}`,
          ...(config.instanceId ? { 'x-cindy-host-instance': config.instanceId } : {}),
        },
        body: JSON.stringify(body ?? null),
      });
      const text = await response.text();
      if (!response.ok) {
        if (path === '/api/auth/state' && response.status === 401) {
          throw new HostEventAuthorizationError('Host authorization is required');
        }
        if (path.startsWith('/control/im-client/')) {
          let code: unknown;
          try { code = (JSON.parse(text) as { error?: unknown } | null)?.error; } catch { /* No typed response. */ }
          if (code === 'owner_scope_changed') throw createIpcError('OWNER_CHANGED', 'The active account changed; try again');
          if (response.status === 404 && !isIpcErrorCode(code))
            throw createIpcError('UNSUPPORTED_CAPABILITY', 'This Host cannot manage IM transport from the client');
          if (code === 'owner_runtime_unavailable' || code === 'host_instance_required')
            throw createIpcError('PRECONDITION_FAILED', 'The Host account is not ready');
          if (response.status === 401 || response.status === 403)
            throw createIpcError('PERMISSION_DENIED', 'The Host refused the IM settings request');
          throw createIpcError(isIpcErrorCode(code) ? code : 'CONNECTION_FAILED', 'The Host rejected the IM settings request');
        }
        if (path === '/api/sessions/get' && response.status === 409 &&
          text && JSON.parse(text)?.error === 'owner_scope_changed') {
          throw createIpcError('OWNER_CHANGED', 'Active account changed');
        }
        // Account-switch & in-Host login routes return sanitized `{ error: CODE }` (S5).
        // Preserve fixed uppercase error codes in `[CODE]` format so renderer handlers
        // (e.g. RUNNING_TURNS_CONFIRMATION_REQUIRED §8.5) can react deterministically.
        if (path.startsWith('/api/auth/accounts/') && text) {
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
        // Route rejections and business failures keep their code: a bare Error here
        // would reach the renderer as INTERNAL with the whole JSON as the message.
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

/** Optional Host routes this desktop can use, advertised by `/control/attachment`. */
export const HOST_CLIENT_CAPABILITIES = {
  ghostMirrors: 'ghosts-mirrors',
  ghostComposerList: 'ghosts-composer-list',
} as const;

/**
 * The Host's optional-route advertisement. An older Host (or an unreachable
 * handshake) answers without `capabilities`, so the desktop keeps its own
 * handlers for the six synchronous mirrors and the composer list instead of
 * proxying routes that would answer 404.
 */
export async function readHostCapabilities(client: HostClient): Promise<ReadonlySet<string>> {
  try {
    const body = await client.request('/control/attachment', null) as { capabilities?: unknown } | null;
    const offered = Array.isArray(body?.capabilities) ? body.capabilities : [];
    return new Set(offered.filter((item): item is string => typeof item === 'string'));
  } catch {
    return new Set();
  }
}

interface ProxiedChannel {
  readonly trustedRenderer?: boolean;
  readonly ownerBound?: boolean;
  readonly channel: string;
  readonly path: string;
  /** Renderer args → request body. */
  readonly body: (args: unknown[]) => unknown;
  /** Host response → renderer result, when the shapes differ. */
  readonly map?: (response: unknown) => unknown;
}

/** Channels the host implements, derived from shared host-channel-contract. */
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
    // Legacy composer path: enqueue and report acceptance; the answer arrives on
    // the event stream like any other turn.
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

/**
 * Keep the host's proxies authoritative: the desktop registers some channels
 * outside the runtime block, and a duplicate `ipcMain.handle` would throw. In
 * client mode those registrations are dropped for proxied channels.
 */
/**
 * Keep the host's proxies authoritative: the desktop registers some channels
 * outside the runtime block, and a duplicate `ipcMain.handle` would throw. In
 * client mode those registrations are dropped for proxied channels.
 *
 * Takes `unknown` so the Electron `IpcMain` type is assignable; the shape is
 * validated by the first call.
 */
export function claimProxiedChannels(
  ipcMain: unknown,
  log: (channel: string) => void,
  /** Channels routed through the Host's generic IPC route (host-ipc-proxy). */
  routed: readonly string[] = [],
  /**
   * Channels that stay local until the Host proves it serves them (capability
   * negotiation). Their local registration must survive, so they are not claimed.
   */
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

/**
 * In client mode the Host's mirror cache owns these one-way reads: registration of the
 * embedded `ipcMain.on` listeners happens later (registerGhostIpc), so wrap `on` after
 * the mirror listeners are installed and drop exactly these channels.
 */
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
  /** Whether window-local maintenance (e.g., CuaDriver install/update/permission guide) would be killed by relaunch. */
  readonly isLocalBusy: () => boolean;
}

/**
 * Main-process relaunch activity delegate for client mode (`relaunchBusyActivityIpc.ts`).
 * Combines window-local driver maintenance checks with Host's authoritative runtime probes
 * and fails closed unconditionally whenever Host cannot confirm idle state (Host itself
 * answers 200 `{ busy: false }` only when cleanly signed-out and idle, and 409 during
 * cold start, logout, boundary transitions, or startup errors).
 */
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
  readonly forwardProjectWrite?: (client: HostClient, event: IpcMainInvokeEvent, input: unknown) => Promise<unknown>;
  readonly assertTrusted?: (event: IpcMainInvokeEvent) => void;
  readonly readOwnerStamp?: () => DataOwnerPushStamp | null;
  readonly client: HostClient;
  /** Newly delegated approval paths require the real registered top-level window. */
  readonly authorizePluginApproval?: (event: IpcMainInvokeEvent, channel: string, args: unknown[]) => boolean;
  /** Optional window-local relaunch busy policy for `update-relaunch:*` proxies. */
  readonly relaunchActivity?: HostRelaunchActivityPolicy;
  /** Authoritative owner shown by the windows; composer-list requests carry it and re-check it after the reply. */
  readonly readOwner?: () => { dataOwnerId: string | null; ownerGeneration: number };
  /** Entries whose own Desktop handler chooses whether to delegate. */
  readonly deferChannels?: readonly string[];
  readonly ipcMain: {
    removeHandler(channel: string): void;
    handle(
      channel: string,
      listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown,
    ): void;
  };
}

async function requestHostDelegatedEntry(
  deps: Pick<HostDelegatedIpcDeps, 'client' | 'readOwner'>,
  entry: ProxiedChannel,
  args: unknown[],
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
    response = await deps.client.request(entry.path, body);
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

/**
 * Install the proxies. Call after the desktop's own registrations so these
 * replace them: one channel carries one handler.
 */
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

  const deferred = new Set(deps.deferChannels ?? []);
  for (const entry of PROXIED_CHANNELS) {
    if (deferred.has(entry.channel)) continue;
    deps.ipcMain.removeHandler(entry.channel);
    rawHandle(entry.channel, async (event, ...args: unknown[]) => {
      if (entry.trustedRenderer || entry.channel === 'local-db:messages:work-details') {
        if (!deps.assertTrusted) throw new Error('Trusted renderer admission is required');
        deps.assertTrusted(event);
      }
      if (entry.channel === PROJECT_SETTINGS_SET_CHANNEL) {
        if (!deps.forwardProjectWrite) throw createIpcError('PERMISSION_DENIED', 'Project window unavailable');
        return deps.forwardProjectWrite(deps.client, event, args[0]);
      }
      if (['ghosts:request-task-approval', 'ghosts:confirm:resolve', 'ghosts:install-consent:resolve'].includes(entry.channel)
        && deps.authorizePluginApproval?.(event, entry.channel, args) !== true)
        throw createIpcError('PERMISSION_DENIED', 'Host approval requires its trusted owner window.');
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
        // Per relaunchActivitySummary completeness invariant, any uncategorized local maintenance
        // must surface a generic warning (empty categories/companionNames) rather than a partial list.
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
        // A Host predating scoped reads can answer with an ordinary session row.
        if (!response || !Object.hasOwn(response, 'session') || !matchesExpected(response.owner))
          throw createIpcError('UNSUPPORTED_CAPABILITY', 'Host did not verify the account for this read');
        return response.session;
      }
      return requestHostDelegatedEntry(deps, entry, args);
    });
    installed.push(entry.channel);
  }
  return installed;
}

export interface UnsupportedMakerFallbackDeps {
  readonly ipcMain: unknown;
  readonly channels?: readonly string[];
  /** Called the first time each `maker:*` channel falls back. */
  readonly log?: (channel: string) => void;
  /** Counts every invoke that reaches no handler, ranked later against the channel inventory. */
  readonly usage?: IpcChannelUsage;
}

/**
 * In client mode, any `maker:*` channel outside the proxied contract fails with
 * explicit UNSUPPORTED_CAPABILITY error rather than "No handler registered".
 * Other unhandled channels keep Electron's error and are counted.
 */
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
    // Electron asks has() before get() on every invoke, and handle() asks has()
    // before it registers. Answer only invokes, so later desktop registrations
    // of a `maker:*` channel still succeed.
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
  readonly ready: Promise<void>;
  /** Re-fetch the current owner's synchronous mirror from the Host. */
  refresh(): Promise<void>;
  /** Drop cached per-account data immediately on account switch (§8.6). */
  clear(): void;
}

/**
 * The renderer reads the visibility-owner claim **synchronously** at boot, so the
 * host value is fetched once and replayed from memory instead of doing network
 * I/O inside a sendSync handler. Returns a handle so client mode can clear and
 * refresh the cached value whenever the Host switches accounts (§8.6).
 */
export function registerHostDelegatedSync(input: {
  readonly channel: string;
  readonly path: string;
  readonly client: HostClient;
  /** Host response → the synchronous value the renderer expects. */
  readonly map?: (response: unknown) => unknown;
  /** Value returned while cleared / before the first fetch resolves. */
  readonly fallback?: unknown;
  readonly ipcMain: { on(channel: string, listener: (event: { returnValue: unknown }) => void): void };
}): HostDelegatedSyncHandle {
  let installed = false;
  let hasValue = false;
  let current: unknown = input.fallback;
  let generation = 0;

  const ensureListener = () => {
    if (installed) return;
    installed = true;
    input.ipcMain.on(input.channel, (event) => {
      event.returnValue = hasValue ? current : input.fallback;
    });
  };

  const refresh = (): Promise<void> => {
    const token = ++generation;
    return input.client.request(input.path).then((response) => {
      if (token !== generation) return;
      current = input.map ? input.map(response) : response;
      hasValue = true;
      ensureListener();
    });
  };

  const clear = () => {
    generation += 1;
    hasValue = false;
    current = input.fallback;
  };

  ensureListener();
  const ready = refresh().catch(() => undefined);
  return { ready, refresh, clear };
}

/**
 * Whether a Host-stamped push belongs to the account the windows currently show.
 * Anything missing or malformed is rejected: an unstamped event cannot prove its owner.
 */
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

/**
 * Whether the windows may show this Host scheduler event: no account switch in
 * progress, and the Host stamp matches the account the Host last reported (the
 * delegated auth state in client mode). A different local process generation is
 * not a mismatch by itself.
 */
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

/**
 * Relay the host's runtime event stream into every window on the same push
 * channel the embedded runtime uses.
 */
export interface HostEventBridgeInput {
  readonly baseUrl: string;
  readonly token: string;
  readonly instanceId?: string;
  readonly owner?: () => { dataOwnerId: string | null; ownerGeneration: number };
  readonly broadcast: (payload: unknown) => void;
  readonly onSettingsChanged?: (domain: string, value: unknown) => void;
  readonly onSessionChanged?: (event: unknown) => void;
  readonly onMessageCreated?: (event: unknown) => void;
  readonly onMessageDeleted?: (event: unknown) => void;
  readonly onErrorPersisted?: (event: unknown) => void;
  readonly onRightSidebarTabsChanged?: (event: unknown) => void;
  readonly onSubagentRunsChanged?: (event: unknown) => void;
  readonly onProjectAliasesChanged?: (event: { catalogChanged?: boolean }) => void;
  readonly onInputProjection?: (projection: unknown) => void;
  readonly onInteractionRequest?: (payload: unknown) => void;
  readonly onInteractionDismissed?: (payload: unknown) => void;
  readonly onAuthChanged?: (payload: unknown) => void;
  readonly onPluginPush?: (channel: string, payload: unknown, ownerStamp?: unknown) => void;
  readonly onTerminalData?: (payload: unknown, ownerStamp?: unknown) => void;
  readonly onTerminalExit?: (payload: unknown, ownerStamp?: unknown) => void;
  readonly onScheduleEvent?: (event: unknown, ownerStamp?: unknown) => void;
  readonly onError?: (error: unknown) => void;
  readonly onConnectionState?: (state: HostConnectionState) => void;
  readonly beforeEvents?: (signal: AbortSignal) => Promise<void>;
}

/**
 * Relay the host's runtime event stream into every window on the same push
 * channel the embedded runtime uses.
 */
export function startHostEventBridge(input: HostEventBridgeInput) {
  let subscribedOwner: ReturnType<NonNullable<HostEventBridgeInput['owner']>> | undefined;
  const refreshOwner = () => {
    const owner = input.owner?.();
    if (subscribedOwner && owner && (owner.dataOwnerId !== subscribedOwner.dataOwnerId
      || owner.ownerGeneration !== subscribedOwner.ownerGeneration)) {
      subscribedOwner = undefined;
      connection.reconnect();
    }
  };
  const connection = startHostEventStream({
    confirmations: true,
    nativeSkillProgress: true,
    open: async (query, signal) => {
      subscribedOwner = undefined;
      if (input.owner) await input.beforeEvents?.(signal);
      signal.throwIfAborted();
      const owner = input.owner?.();
      subscribedOwner = owner;
      return fetch(`${input.baseUrl}/events${query}`, {
        headers: { authorization: 'Bearer ' + input.token,
          ...(input.instanceId ? { 'x-cindy-host-instance': input.instanceId } : {}),
          ...(owner ? {
            'x-cindy-host-owner': owner.dataOwnerId ?? '',
            'x-cindy-host-owner-generation': String(owner.ownerGeneration),
          } : {}),
        }, signal, redirect: 'error',
      });
    },
    beforeEvents: async (signal) => {
      await input.beforeEvents?.(signal);
      if (!signal.aborted) refreshOwner();
    },
    onState: state => input.onConnectionState?.(state),
    onError: input.onError,
    onEvent: payload => {
      if (payload?.type === 'input_projection') {
        input.onInputProjection?.(payload.projection);
      } else if (payload?.type === 'interaction_request') {
        input.onInteractionRequest?.({ sessionId: payload.sessionId, request: payload.request });
      } else if (payload?.type === 'interaction_dismissed') {
        input.onInteractionDismissed?.({ sessionId: payload.sessionId, requestId: payload.requestId, reason: payload.reason });
      } else if (payload?.type === 'auth_changed') {
        // A replay may contain an owner event older than the preflight snapshot.
        if (!subscribedOwner || typeof payload.ownerGeneration !== 'number'
          || payload.ownerGeneration >= subscribedOwner.ownerGeneration) input.onAuthChanged?.(payload);
      } else if (payload?.type === 'schedule_event') {
        input.onScheduleEvent?.(payload.event, payload.ownerStamp);
      } else if (payload?.type === 'plugin_push') {
        input.onPluginPush?.(payload.channel, payload.payload, payload.ownerStamp);
      } else if (payload?.type === 'group_resource_changed' && typeof payload.groupId === 'string') {
        input.onPluginPush?.('maker:bot-group:changed', { groupId: payload.groupId, change: 'updated' }, payload.ownerStamp);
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

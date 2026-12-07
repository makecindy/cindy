/**
 * Client-mode proxy for registered IPC channels (`@cindy/maker-shared/host-ipc-registry`).
 *
 * The embedded registrations stay untouched; in client mode each registered
 * channel is answered by forwarding to the Host's generic route. The proxy:
 *
 * - admits the sender with the entry's check: the embedded handler's, or the
 *   registered-app-window check where the embedded handler has none;
 * - negotiates once per Host instance (manifest of channel fingerprints) and
 *   treats anything the Host does not list as UNSUPPORTED_CAPABILITY. Only a
 *   definite answer is kept (a valid manifest, 404 from an older Host, another
 *   protocol); a failed negotiation fails this call and the next call asks again;
 * - stamps every call with the instance and the account the windows currently
 *   show, so a Host that switched account rejects instead of answering;
 * - after a lost connection re-attaches once for all waiting calls, and retries
 *   a read only when the same account and the same contract are confirmed.
 *   Writes are never automatically replayed;
 * - when the launcher pinned an instance, never moves to another one: the event
 *   stream and the dedicated routes of this window stay on the pinned instance,
 *   so a replaced Host is CONNECTION_FAILED until the window itself is handed
 *   over. Only an unpinned proxy learns and follows the instance.
 *
 * Client-mode difference: embedded IPC has no timeout; a proxied call aborts
 * after the entry's timeout (default HOST_IPC_DEFAULT_TIMEOUT_MS).
 */

import { isProfileReleaseFailure } from '../shared/ipc-errors.js';
import { readGhostDisplayLocale, usesGhostDisplayLocale } from '../shared/ghostDisplayLocale.js';
import type { SupportedLocale } from '../shared/locale.js';
import { createMainI18n } from './i18n.js';
import { randomUUID } from 'node:crypto';
import type { IpcMainEvent, IpcMainInvokeEvent } from 'electron';
import {
  HOST_INSTANCE_HEADER,
  HOST_IPC_CONTRACT_HEADER,
  HOST_IPC_CALLER_DOCUMENT_HEADER,
  HOST_IPC_DEFAULT_TIMEOUT_MS,
  HOST_IPC_ENTRIES,
  HOST_IPC_MANIFEST_PATH,
  HOST_IPC_MANIFEST_TIMEOUT_MS,
  HOST_IPC_PROTOCOL,
  HOST_IPC_REJECTION,
  checkHostIpcValue,
  findHostIpcEntry,
  hostIpcAccessForArgs,
  hostIpcFingerprint,
  hostIpcPath,
  matchesHostIpcOwnerStamp,
  type HostIpcEntry,
  type HostIpcSchema,
  type HostIpcSenderKind,
} from '@cindy/maker-shared/host-ipc-registry';

import { createIpcError, isIpcErrorCode } from '../shared/ipc-errors.js';

export interface HostIpcOwnerView {
  readonly dataOwnerId: string | null;
  readonly ownerGeneration: number;
  readonly canEnterApp: boolean;
}

export interface HostIpcProxyDeps {
  readonly baseUrl: string;
  readonly token: string;
  /** Instance pinned by the launcher; learned from `/control/attachment` when absent. */
  readonly instanceId?: string;
  readonly fetch?: typeof fetch;
  /** Host auth state as the windows currently show it. */
  readonly readOwner: () => HostIpcOwnerView;
  readonly readUiLocale?: () => SupportedLocale;
  readonly preconditionMessage?: () => string;
  /** Apply a freshly read Host auth state, so windows and proxy move together. */
  readonly applyAuthState: (state: unknown) => void;
  readonly log?: (message: string, meta?: Record<string, unknown>) => void;
}

interface CallerScope { readonly id?: string; readonly signal: AbortSignal }
interface CallerDocument extends CallerScope { readonly id: string }

export interface HostIpcProxy {
  invoke(entry: HostIpcEntry, args: readonly unknown[], document?: CallerScope): Promise<unknown>;
  /** Queue a one-way renderer event behind earlier events and drop it if the owner or connection moved. */
  captureEvent(entry: HostIpcEntry, args: readonly unknown[], document?: CallerDocument): () => Promise<void>;
  /** Forget the negotiated manifest; the next call negotiates again (e.g. after the event stream reconnects). */
  invalidate(): void;
}

/** Instance changed, the Host is stopping, or the connection failed: the only failures that may re-attach. */
class ReattachNeeded extends Error {
  readonly instance: string | null;
  constructor(message: string, instance: string | null) {
    super(message);
    this.instance = instance;
  }
}

interface Reply { readonly status: number; readonly body: unknown }

const unsupported = (entry: HostIpcEntry) => createIpcError(
  'UNSUPPORTED_CAPABILITY', `Capability ${entry.channel} is not supported in host client mode`,
);

const GROUP_SCHEDULE_CHANNELS = new Set([
  'maker:schedule:create', 'maker:schedule:get', 'maker:schedule:list',
  'maker:schedule:list-runs', 'maker:schedule:update',
]);

const HOST_STOPPING = 'host_stopping';

export function createHostIpcProxy(deps: HostIpcProxyDeps): HostIpcProxy {
  const doFetch = deps.fetch ?? fetch;
  const pinned = deps.instanceId ?? null;
  let instanceId: string | null = pinned;
  let connectionGeneration = 0;
  let manifest: { instanceId: string; load: Promise<Map<string, string>> } | null = null;
  const mismatched = new Set<string>();
  let attaching: Promise<string | null> | null = null;
  let reattaching: Promise<string | null> | null = null;
  let refreshing: Promise<void> | null = null;
  /** Calls whose work may outlive their reply; invalidate() cancels only the wait. */
  const waitingForAcceptedWork = new Set<AbortController>();

  async function post(path: string, body: unknown, options: {
    timeoutMs: number; instance?: string | null; contract?: string; document?: CallerScope;
    uiLocale?: SupportedLocale;
    /** The handler may keep working after it accepts the request (run-now). */
    acceptedWork?: boolean;
  }): Promise<Reply> {
    const controller = new AbortController();
    const document = options.document;
    document?.signal.throwIfAborted();
    let payload: string | undefined;
    try { payload = JSON.stringify(body ?? null); }
    catch { throw createIpcError('INVALID_PARAMS', 'Host request could not be encoded'); }
    const signal = document ? AbortSignal.any([controller.signal, document.signal]) : controller.signal;
    const timer = setTimeout(() => controller.abort(), options.timeoutMs);
    if (options.acceptedWork) waitingForAcceptedWork.add(controller);
    try {
      const response = await doFetch(`${deps.baseUrl}${path}`, {
        method: 'POST',
        redirect: 'error',
        signal,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${deps.token}`,
          ...(options.uiLocale ? { 'accept-language': options.uiLocale } : {}),
          ...(options.instance ? { [HOST_INSTANCE_HEADER]: options.instance } : {}),
          ...(document?.id !== undefined ? { [HOST_IPC_CALLER_DOCUMENT_HEADER]: document.id } : {}),
          ...(options.contract ? { [HOST_IPC_CONTRACT_HEADER]: options.contract } : {}),
        },
        body: payload,
      });
      const text = await response.text();
      let parsed: unknown = null;
      try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
      return { status: response.status, body: parsed };
    } catch (error) {
      if (document?.signal.aborted) {
        // The Host may already have accepted this call. A page revoke (initiated
        // navigation, window close) gives us no trustworthy answer, so report the
        // dedicated unknown outcome and let the run record decide. Never replay.
        if (options.acceptedWork && error === document.signal.reason) {
          throw createIpcError('RESULT_UNKNOWN', 'The page changed after the Host received the request');
        }
        // Before sending, the window's own abort reason still wins.
        document.signal.throwIfAborted();
      }
      if (controller.signal.aborted) {
        // The request was written; a missing answer cannot prove the work failed.
        if (options.acceptedWork) {
          throw createIpcError('RESULT_UNKNOWN', 'The Host took the request; its answer never arrived');
        }
        throw createIpcError('CONNECTION_TIMEOUT', 'Host did not answer in time');
      }
      // A connection that never opened is a pre-send failure even for a channel
      // whose answer may follow acceptance.
      if (options.acceptedWork && !neverOpened(error)) {
        throw createIpcError('RESULT_UNKNOWN', 'The Host took the request; its answer never arrived');
      }
      throw new ReattachNeeded('Host connection failed', options.instance ?? null);
    } finally {
      clearTimeout(timer);
      if (options.acceptedWork) waitingForAcceptedWork.delete(controller);
    }
  }

  /** A connection that never opened cannot have delivered the request. */
  function neverOpened(error: unknown): boolean {
    const cause = (error as { cause?: { code?: unknown } }).cause;
    const code = typeof cause?.code === 'string' ? cause.code : '';
    return code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EAI_AGAIN'
      || code === 'EHOSTUNREACH' || code === 'ENETUNREACH' || code === 'UND_ERR_CONNECT_TIMEOUT';
  }

  /** Learn or confirm the Host instance; `ready` is required before anything is forwarded. */
  function attach(): Promise<string | null> {
    attaching ??= (async () => {
      try {
        const reply = await post('/control/attachment', null, { timeoutMs: HOST_IPC_MANIFEST_TIMEOUT_MS });
        const body = reply.body as { protocol?: unknown; instanceId?: unknown; ready?: unknown } | null;
        if (reply.status !== 200 || body?.protocol !== 1 || typeof body.instanceId !== 'string') {
          deps.log?.('Host attachment unavailable', { status: reply.status });
          return null;
        }
        if (pinned && body.instanceId !== pinned) {
          // Rebinding is the window's handover, not this proxy's: the rest of the
          // window would still talk to the pinned instance.
          deps.log?.('Host instance changed; staying on the pinned instance', { pinned, attached: body.instanceId });
          return null;
        }
        if (body.ready !== true) {
          deps.log?.('Host attachment not ready', { instanceId: body.instanceId });
          return null;
        }
        if (body.instanceId !== instanceId) { manifest = null; mismatched.clear(); }
        instanceId = body.instanceId;
        return body.instanceId;
      } catch (error) {
        if (error instanceof ReattachNeeded || (error as { code?: unknown }).code === 'CONNECTION_TIMEOUT') return null;
        throw error;
      }
    })().finally(() => { attaching = null; });
    return attaching;
  }

  /**
   * One negotiation per instance, shared by concurrent calls. A definite answer
   * is kept until invalidate(); a failure is not, so a single timeout or drop
   * cannot leave every channel unsupported for the life of the window.
   */
  function negotiated(instance: string): Promise<Map<string, string>> {
    if (manifest?.instanceId === instance) return manifest.load;
    const load = (async () => {
      // Throws CONNECTION_TIMEOUT or ReattachNeeded; neither is a definite answer.
      const reply = await post(HOST_IPC_MANIFEST_PATH, null, { timeoutMs: HOST_IPC_MANIFEST_TIMEOUT_MS, instance });
      const body = reply.body as { protocol?: unknown; instanceId?: unknown; entries?: unknown; error?: unknown } | null;
      if (reply.status === 409 && body?.error === HOST_IPC_REJECTION.instanceChanged) throw new ReattachNeeded('Host instance changed', instance);
      if (reply.status === 503 && body?.error === HOST_STOPPING) throw new ReattachNeeded('Host is stopping', instance);
      if (reply.status === 404) {
        // An older Host has no route: its dedicated routes keep working.
        deps.log?.('Host IPC manifest not offered', { status: reply.status });
        return new Map<string, string>();
      }
      if (reply.status === 200 && body?.protocol !== HOST_IPC_PROTOCOL) {
        deps.log?.('Host IPC manifest has another protocol', { protocol: body?.protocol });
        return new Map<string, string>();
      }
      if (reply.status !== 200 || body?.instanceId !== instance || !Array.isArray(body.entries)) {
        deps.log?.('Host IPC manifest unusable', { status: reply.status });
        if (reply.status === 401) throw createIpcError('PERMISSION_DENIED', 'The Host refused this window');
        throw createIpcError('CONNECTION_FAILED', 'Host did not negotiate; try again');
      }
      const offered = new Map<string, string>();
      for (const item of body.entries as Array<{ channel?: unknown; fingerprint?: unknown }>) {
        if (typeof item?.channel === 'string' && typeof item.fingerprint === 'string') offered.set(item.channel, item.fingerprint);
      }
      return offered;
    })();
    manifest = { instanceId: instance, load };
    load.catch(() => { if (manifest?.load === load) manifest = null; });
    return load;
  }

  /** Re-read the Host auth state once for all callers and hand it to the windows. */
  function refreshOwner(targetInstance: string | null = instanceId): Promise<void> {
    refreshing ??= (async () => {
      try {
        const reply = await post('/api/auth/state', null, { timeoutMs: HOST_IPC_MANIFEST_TIMEOUT_MS, instance: targetInstance });
        if (reply.status === 200 && reply.body && typeof reply.body === 'object') deps.applyAuthState(reply.body);
      } catch (error) {
        deps.log?.('Host auth state refresh failed', { reason: error instanceof Error ? error.message : 'unknown' });
      }
    })().finally(() => { refreshing = null; });
    return refreshing;
  }

  /** Shared by every call that hit an instance change or a lost connection. */
  function reattach(): Promise<string | null> {
    reattaching ??= (async () => {
      connectionGeneration += 1;
      manifest = null;
      mismatched.clear();
      const attached = await attach();
      if (!attached) return null;
      await refreshOwner(attached);
      return attached;
    })().finally(() => { reattaching = null; });
    return reattaching;
  }

  function interpret(entry: HostIpcEntry, reply: Reply, instance: string): unknown {
    const body = reply.body as { ok?: unknown; result?: unknown; error?: unknown } | null;
    if (reply.status === 200 && body?.ok === true) {
      // A channel whose work may already run must answer with a verifiable
      // result; a mangled success (relay, proxy) proves nothing about the run.
      if (entry.awaitsAcceptedWork && checkHostIpcValue(entry.result, body.result)) {
        throw createIpcError('RESULT_UNKNOWN', `The Host accepted ${entry.channel} but its answer could not be verified`);
      }
      return body.result;
    }
    const error = body?.error as { code?: unknown; message?: unknown } | string | undefined;
    // Route rejections arrive enveloped; server middleware answers `{ error: '<code>' }`.
    const code = typeof error === 'string' ? error : typeof error?.code === 'string' ? error.code : null;
    const message = typeof error === 'object' && typeof error?.message === 'string' ? error.message : `Host rejected ${entry.channel}`;
    switch (code) {
      case HOST_IPC_REJECTION.instanceChanged:
        throw new ReattachNeeded('Host instance changed', instance);
      case HOST_STOPPING:
        throw new ReattachNeeded('Host is stopping', instance);
      case HOST_IPC_REJECTION.ownerScopeChanged:
        // A missed auth event must not leave this window failing forever.
        void refreshOwner(instance);
        throw createIpcError('OWNER_CHANGED', 'The active account changed; try again');
      case HOST_IPC_REJECTION.contractMismatch:
        mismatched.add(entry.channel);
        throw unsupported(entry);
      case 'not_found':
      case HOST_IPC_REJECTION.channelUnknown:
      case HOST_IPC_REJECTION.channelUnsupported:
        throw unsupported(entry);
      case 'owner_runtime_unavailable': {
        // A Host that can say why (its start was refused because a Cindy desktop app running on its
        // own uses this data) adds a reason and a sentence; older Hosts send only `error`.
        const why = reply.body as { reason?: unknown; message?: unknown } | null;
        if (why?.reason === 'HOST_PROFILE_IN_USE_BY_DESKTOP') {
          const detail = typeof why.message === 'string' && why.message.trim() ? why.message.trim() : 'a Cindy desktop app uses this data';
          throw createIpcError('PRECONDITION_FAILED', `HOST_PROFILE_IN_USE_BY_DESKTOP_AT_START: ${detail}`);
        }
        throw createIpcError('PRECONDITION_FAILED', 'The Host account is not ready');
      }
      case 'unauthorized':
      case HOST_IPC_REJECTION.audienceDenied:
        throw createIpcError('PERMISSION_DENIED', 'The Host refused this window');
      default:
        if (isProfileReleaseFailure(error)) {
          const safe = deps.preconditionMessage?.() ??
            createMainI18n(() => [Intl.DateTimeFormat().resolvedOptions().locale]).t('ipcError.PRECONDITION_FAILED');
          throw createIpcError(error.code, safe);
        }
        if (isIpcErrorCode(code)) throw createIpcError(code, message);
        // Only an accepted-work call turns an unidentifiable reply into an
        // unknown outcome; other channels keep the internal-failure fallback.
        if (entry.awaitsAcceptedWork) {
          throw createIpcError('RESULT_UNKNOWN', `The Host accepted ${entry.channel} but its answer could not be verified`);
        }
        throw createIpcError('INTERNAL', `Host ${entry.channel} failed`);
    }
  }

  /**
   * Explicit own undefined keys mean "clear" only where the entry opts in
   * (nullable patch fields). JSON would drop them and the Host would keep the
   * old value, so encode those as null; omitted keys stay omitted so the Host
   * keeps its value. Other nullable fields keep ordinary JSON semantics.
   */
  function encodeNullableUndefined(schema: HostIpcSchema, value: unknown): unknown {
    if (!value || typeof value !== 'object') return value;
    if (schema.type === 'array') {
      return Array.isArray(value) ? value.map(item => encodeNullableUndefined(schema.items, item)) : value;
    }
    if (schema.type !== 'object' || Array.isArray(value)) return value;
    const input = value as Record<string, unknown>;
    const output: Record<string, unknown> = {};
    for (const key of Object.keys(input)) {
      const property = schema.properties[key];
      const item = input[key];
      if (item === undefined) {
        if (property?.nullable && property.encodeUndefinedAsNull) output[key] = null;
        continue;
      }
      output[key] = property ? encodeNullableUndefined(property, item) : item;
    }
    return output;
  }

  async function attempt(
    entry: HostIpcEntry,
    args: readonly unknown[],
    owner: HostIpcOwnerView,
    document?: CallerScope,
    explicitInstance?: string,
    isCurrent?: (instance: string) => boolean,
  ): Promise<unknown> {
    const instance = explicitInstance ?? instanceId ?? (await attach());
    if (!instance) throw createIpcError('CONNECTION_FAILED', 'Host is not reachable');
    const offered = await negotiated(instance);
    if (GROUP_SCHEDULE_CHANNELS.has(entry.channel)) {
      const extended = findHostIpcEntry(`${entry.channel}:v2`);
      if (extended && offered.get(extended.channel) === hostIpcFingerprint(extended) && !mismatched.has(extended.channel)) {
        entry = extended;
      } else if (entry.access === 'write') {
        const input = args[entry.channel === 'maker:schedule:update' ? 1 : 0];
        if (input && typeof input === 'object' && 'groupDelivery' in input) {
          if (extended) throw unsupported(extended);
          throw unsupported(entry);
        }
      }
    }
    const fingerprint = hostIpcFingerprint(entry);
    document?.signal.throwIfAborted();
    if (offered.get(entry.channel) !== fingerprint || mismatched.has(entry.channel)) throw unsupported(entry);
    // JSON.stringify turns trailing `undefined` array elements into `null`, which would fail
    // non-nullable optional trailing positional params on the Host. Trim trailing `undefined`
    // so calling `fn(a, undefined)` matches omitted optional args `fn(a)`.
    let wireEnd = args.length;
    while (wireEnd > 0 && args[wireEnd - 1] === undefined) wireEnd -= 1;
    const trimmed = wireEnd === args.length ? args : args.slice(0, wireEnd);
    const wireArgs = trimmed.map((value, index) => {
      const schema = entry.params[index];
      return schema ? encodeNullableUndefined(schema, value) : value;
    });
    if (isCurrent && !isCurrent(instance)) return;
    const reply = await post(hostIpcPath(entry.channel), {
      args: wireArgs, owner: { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration },
    }, {
      timeoutMs: entry.timeoutMs ?? HOST_IPC_DEFAULT_TIMEOUT_MS,
      acceptedWork: entry.awaitsAcceptedWork === true,
      instance,
      contract: fingerprint,
      document,
      uiLocale: usesGhostDisplayLocale(entry.channel) ? readGhostDisplayLocale(deps.readUiLocale?.()) : undefined,
    });
    if (document?.signal.aborted) {
      // The reply belongs to a document that was replaced while it was in flight.
      // Discard it; for accepted work the Host owns the outcome now.
      if (entry.awaitsAcceptedWork) {
        throw createIpcError('RESULT_UNKNOWN', 'The page changed while waiting; the run record is the source of truth');
      }
      document.signal.throwIfAborted();
    }
    return interpret(entry, reply, instance);
  }

  function forgetFailedWrite(error: ReattachNeeded): void {
    // Never replay a write automatically, and only clear cached attachment
    // state if it still belongs to the failed instance so concurrent calls
    // that already moved to a newer Host are never clobbered.
    if (!error.instance) return;
    if (manifest?.instanceId === error.instance) manifest = null;
    if (instanceId === error.instance) {
      connectionGeneration += 1;
      mismatched.clear();
      if (!pinned) instanceId = null;
    }
  }

  return {
    async invoke(entry, args, document) {
      document?.signal.throwIfAborted();
      const before = { instanceId, owner: deps.readOwner() };
      const access = hostIpcAccessForArgs(entry, args);
      try {
        return await attempt(entry, args, before.owner, document);
      } catch (error) {
        if (!(error instanceof ReattachNeeded)) throw error;
        if (access !== 'read') {
          forgetFailedWrite(error);
          throw createIpcError('CONNECTION_FAILED', 'Lost the connection to the Host; try again');
        }
        const attached = await reattach();
        if (!attached) {
          throw createIpcError('CONNECTION_FAILED', 'Lost the connection to the Host; try again');
        }
        const after = deps.readOwner();
        // Same account required; generations only compare within one Host process
        // (an unpinned proxy may have followed a replaced Host). Use the actual
        // attempted instance so cold unpinned calls still detect same-Host bumps.
        const previousInstance = error.instance ?? before.instanceId;
        const sameAccount = after.canEnterApp && after.dataOwnerId === before.owner.dataOwnerId
          && (attached !== previousInstance || after.ownerGeneration === before.owner.ownerGeneration);
        if (!sameAccount) throw createIpcError('OWNER_CHANGED', 'The active account changed; try again');
        try {
          // The manifest check inside attempt() refuses a changed or missing contract.
          return await attempt(entry, args, after, document, attached);
        } catch (retryError) {
          if (retryError instanceof ReattachNeeded) {
            throw createIpcError('CONNECTION_FAILED', 'Lost the connection to the Host; try again');
          }
          throw retryError;
        }
      }
    },
    captureEvent(entry, args, document) {
      const owner = { ...deps.readOwner() };
      const connection = connectionGeneration;
      const instance = instanceId;
      const isCurrent = () => {
        const current = deps.readOwner();
        return connection === connectionGeneration && (instance === null || instance === instanceId)
          && owner.canEnterApp && current.canEnterApp && matchesHostIpcOwnerStamp(owner, current);
      };
      return async () => {
        if (!isCurrent()) return;
        try {
          await attempt(entry, args, owner, document, instance ?? undefined,
            attemptedInstance => attemptedInstance === instanceId && isCurrent());
        } catch (error) {
          if (error instanceof ReattachNeeded && connection === connectionGeneration) forgetFailedWrite(error);
          throw error;
        }
      };
    },
    invalidate() {
      connectionGeneration += 1;
      manifest = null;
      mismatched.clear();
      // The window moved to another owner or Host: stop waiting for answers to
      // work that may already run there. The work itself is not cancelled.
      for (const controller of waitingForAcceptedWork) controller.abort();
      waitingForAcceptedWork.clear();
    },
  };
}

type RawHandle = (channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => void;
type RawOn = (channel: string, listener: (event: IpcMainEvent, ...args: unknown[]) => void) => void;

/**
 * Register a proxy for every registry entry. Call in client mode only; the
 * embedded handlers are never registered there.
 */
export function registerHostIpcProxies(input: {
  readonly ipcMain: {
    removeHandler(channel: string): void;
    handle: RawHandle;
    on?: RawOn;
    removeAllListeners?: (channel: string) => void;
  };
  readonly proxy: HostIpcProxy;
  readonly admit: Readonly<Record<HostIpcSenderKind, (event: IpcMainInvokeEvent | IpcMainEvent) => void>>;
  readonly entries?: readonly HostIpcEntry[];
  readonly observeEvent?: (channel: string, event: IpcMainEvent, args: readonly unknown[]) => void;
  readonly invoke?: (event: IpcMainInvokeEvent, entry: HostIpcEntry, args: readonly unknown[], document: CallerDocument) => Promise<unknown>;
  readonly trackWebContents?: (track: (sender: IpcMainInvokeEvent['sender']) => void) => void;
}): string[] {
  const target = input.ipcMain as typeof input.ipcMain & { __originalHandle?: RawHandle };
  const rawHandle = (target.__originalHandle ?? target.handle).bind(target);
  const entries = input.entries ?? HOST_IPC_ENTRIES;
  const outboxCommand = entries.find(entry => entry.channel === 'maker:bot-group:outbox-command');
  // One signal cancels every in-flight invocation for the old document. The
  // next document receives a fresh token even when its WebContents is reused.
  type Document = { id: string; abort: AbortController; outboxOwner?: unknown };
  const documents = new WeakMap<IpcMainInvokeEvent['sender'], Document>();
  const newDocument = (): Document => ({ id: randomUUID(), abort: new AbortController() });
  function currentDocument(sender: IpcMainInvokeEvent['sender']) {
    let document = documents.get(sender);
    if (document) return document;
    document = newDocument();
    documents.set(sender, document);
    const revoke = () => {
      const closing = documents.get(sender);
      if (!closing || closing.abort.signal.aborted) return;
      closing.abort.abort(createIpcError('CONNECTION_CANCELLED', 'The window document changed'));
      // Release even after the claim HTTP response completed. Host scopes this
      // command to the old document and keeps sends that already started.
      if (outboxCommand && closing.outboxOwner) {
        void input.proxy.invoke(outboxCommand, [{ action: 'release', owner: closing.outboxOwner }],
          { id: closing.id, signal: new AbortController().signal }).catch(() => undefined);
      }
    };
    sender.once('destroyed', () => { revoke(); documents.delete(sender); });
    sender.on('render-process-gone', revoke);
    sender.on('did-start-navigation', (details, _url, isInPlace, isMainFrame) => {
      if ((details.isMainFrame ?? isMainFrame) && !(details.isSameDocument ?? isInPlace)) revoke();
    });
    // Until commit, even the outgoing main frame must use the revoked signal.
    const renew = () => {
      if (documents.get(sender)?.abort.signal.aborted) documents.set(sender, newDocument());
    };
    sender.on('did-navigate', () => { revoke(); documents.set(sender, newDocument()); });
    sender.on('did-stop-loading', renew); // A cancelled navigation may keep the old frame.
    return document;
  }
  for (const entry of entries) {
    if (typeof input.admit[entry.sender] !== 'function') throw new Error(`No sender admission for ${entry.sender}`);
    if (entry.ipcKind === 'event' && typeof input.ipcMain.on !== 'function') {
      throw new Error(`ipcMain.on is required for event entry ${entry.channel}`);
    }
  }
  input.trackWebContents?.(currentDocument);
  const registered: string[] = [];
  for (const entry of entries) {
    const admit = input.admit[entry.sender];
    if (entry.ipcKind === 'event') {
      input.ipcMain.removeAllListeners?.(entry.channel);
      let chain = Promise.resolve();
      input.ipcMain.on!(entry.channel, (event, ...args) => {
        try {
          admit(event);
        } catch {
          return;
        }
        input.observeEvent?.(entry.channel, event, args);
        // Serialize one-way events per channel so rapid transitions (e.g. session focus)
        // reach the Host in sender order without unhandled rejections.
        const { id, abort } = currentDocument(event.sender);
        const send = input.proxy.captureEvent(entry, args, { id, signal: abort.signal });
        chain = chain.then(send).catch(() => undefined);
      });
      registered.push(entry.channel);
      continue;
    }
    input.ipcMain.removeHandler(entry.channel);
    rawHandle(entry.channel, async (event, ...args) => {
      admit(event);
      const current = currentDocument(event.sender);
      if (entry === outboxCommand) {
        const command = args[0] as { action?: unknown; owner?: unknown } | undefined;
        if (command?.action === 'claim') current.outboxOwner = command.owner;
      }
      const document = { id: current.id, signal: current.abort.signal };
      return input.invoke ? input.invoke(event, entry, args, document) : input.proxy.invoke(entry, args, document);
    });
    registered.push(entry.channel);
  }
  return registered;
}

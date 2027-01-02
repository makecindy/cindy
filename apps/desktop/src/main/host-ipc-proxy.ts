import { openRouterDiscoveryCatalogUrl } from '@cindy/model-providers';
import { invokeQuotaProxy, isQuotaChannel } from './host-window-adapters/providerQuotaProxyCore.js';
import { invokeVaultWindow, type VaultConnection, type VaultWindow } from './vaultWindowCore.js';
import { createPrivacyDispatch } from './privacyConsentCore.js';
import { deviceLinkSettingsObservation, openSettingsObservation, type DesktopControlCommits } from './device-link/settingsObservationClientCore.js';
import { stripWindowMetadata, nativeWindowPublicKeySpki, type CaptureTrafficWindowInput, type HostWindowRoles } from './hostWindowRoleCore.js';
import {
  createHostMarketShareProxyGuard,
  isMarketShareGuardedChannel,
} from './host-window-adapters/hostMarketShareGuardCore.js';
import { DOCUMENT_LIFETIME_CONTROL, DOCUMENT_LIFETIME_MS, takeClientDirectorySelections } from './maker-ipc/writableDirectoryPickerGrant.js';
import { onceWebContentsEvent, onWebContentsEvent } from './webContentsEventHubCore.js';
import { request as requestHttp } from 'undici';
import { invokeCindyFileWindow } from './cindy-files/cindyFileWindowCore.js';
import { invokeHostLibraryPickWindow } from './host-window-adapters/hostLibraryPickWindowCore.js';
import { invokeProviderOAuth } from './provider-import/providerOAuthWindowCore.js';
import { invokeSetupWindow } from './setup-migration/setupWindowCore.js';
import { invokeProviderImport, observeProviderImportChannel } from './provider-import/providerImportWindowCore.js';
import { invokeMarketSourcePickWindow } from './host-window-adapters/marketSourcePickWindowCore.js';
import { invokeCardActionWithMailPicker } from './host-window-adapters/cardMailAttachmentWindowCore.js';
import { invokeSessionShareImport, isSessionShareWindowChannel } from './session-share/sessionShareWindowCore.js';
import { withAtResourceRequest } from './maker-ipc/atResourceRequests.js';
import { createModelPageConnection } from './plugin-market/modelPageConnection.js';
import { marketUpdateCandidates, type PendingUpdate } from './plugin-market/pendingUpdateCore.js';
import { MODEL_PAGE, CANCEL_MODEL_PAGE, MODEL_CLIENT_VERSION_HEADER, MODEL_CONNECTION_HEADER, MODEL_DOCUMENT_CONTROL, MODEL_SEQUENCE_HEADER,
  isModelPageChannel, type ModelPageConnection } from '../shared/officialModelPaging.js';
import { isProfileReleaseFailure } from '../shared/ipc-errors.js';
import { readGhostDisplayLocale, usesHostUiLocale } from '../shared/ghostDisplayLocale.js';
import type { SupportedLocale } from '../shared/locale.js';
import { createMainI18n } from './i18n.js';
import {
  hasSelectedRepoPath,
  INELIGIBLE_REVIEW_REPOS_RESULT,
} from './git-review/multiRepoPath.js';
import { createRegionalPushDelivery, type RegionalPushDocumentTarget } from './im/regionalPushDelivery.js';
import type { RegionalClientGate } from './im/regionalClientHandoff.js';
import type { RegionalControl, RegionalIdentity, RegionalReceipt } from './im/regionalOwnershipCore.js';
import { createHash, randomUUID } from 'node:crypto';
import type { IpcMainEvent, IpcMainInvokeEvent } from 'electron';
import {
  HOST_INSTANCE_HEADER,
  HOST_WINDOW_KEY_HEADER,
  HOST_IPC_CONTRACT_HEADER,
  HOST_IPC_CALLER_DOCUMENT_HEADER,
  HOST_IPC_FOCUS_CHANNEL,
  HOST_IPC_FOCUS_HEADER,
  HOST_IPC_DEFAULT_TIMEOUT_MS,
  HOST_IPC_DOCUMENT_POLICY,
  HOST_IPC_ENTRIES,
  HOST_IPC_MANIFEST_PATH,
  HOST_IPC_MANIFEST_TIMEOUT_MS,
  HOST_IPC_PROTOCOL,
  PROFILE_UPDATE_CHANNEL, PROFILE_AVATAR_MAX_BYTES,
  HOST_IPC_REJECTION,
  checkHostIpcArgs,
  checkHostIpcValue,
  findHostIpcEntry,
  hostIpcAccessForArgs,
  hostIpcFingerprint,
  hostIpcPath,
  isHostIpcFocusTicket,
  isSavedSettingsRead,
  matchesHostIpcOwnerStamp,
  type HostIpcDocumentPolicy,
  type HostIpcEntry,
  type HostIpcSchema,
  type HostIpcSenderKind,
  HOST_GUEST_ADOPTION_CAPABILITY,
  HOST_STARTUP_RESUME_CAPABILITY,
} from '@cindy/maker-shared/host-ipc-registry';

import { isDataOwnerPushStamp } from '../shared/dataOwnerPush.js';
import { createIpcError, isIpcError, isIpcErrorCode } from '../shared/ipc-errors.js';
import { verifyHostAttachmentRelease, type CutoverReleaseIdentity } from './hostReleaseIdentityCore.js';
import { CONTRIBUTION_EXECUTION_CHANNELS, type ContributionHandoffCall, type ContributionHandoffClient } from './plugin-contributions/contributionHandoffClientCore.js';

export interface HostIpcOwnerView {
  readonly dataOwnerId: string | null;
  readonly ownerGeneration: number;
  readonly canEnterApp: boolean;
}

export interface HostIpcProxyDeps {
  readonly contributionHandoff?: ContributionHandoffClient;
  readonly windows?: HostWindowRoles;
  readonly documentPolicy?: HostIpcDocumentPolicy;
  readonly reconnectModelStream?: () => void;
  readonly readClientVersion?: () => string;
  readonly modelConnection?: () => ModelPageConnection | undefined;
  readonly waitForGuideConnection?: (signal: AbortSignal) => Promise<ModelPageConnection>;
  readonly baseUrl: string;
  readonly token: string;
  readonly instanceId?: string;
  readonly expectedRelease?: CutoverReleaseIdentity;
  readonly fetch?: typeof fetch;
  readonly readOwner: () => HostIpcOwnerView;
  readonly isOwnerBoundaryPending?: () => boolean;
  readonly readUiLocale?: () => SupportedLocale;
  readonly preconditionMessage?: () => string;
  readonly applyAuthState: (state: unknown) => void;
  readonly log?: (message: string, meta?: Record<string, unknown>) => void;
  readonly settingsObservation?: { commits(): DesktopControlCommits | null };
}

interface CallerScope {
  readonly pickedProject?: import('@cindy/maker-core/at-resources').ProjectRootIdentity;
  readonly id?: string;
  readonly signal: AbortSignal;
  readonly paging?: { sequence: number; connection: string; clientVersion: string; locale?: SupportedLocale };
  readonly focusRelease?: number;
  readonly focus?: {
    generation: number;
    documentSignal: AbortSignal;
    waitForCommit(): Promise<unknown> | undefined;
    withLegacyOrder(send: () => Promise<unknown>): Promise<unknown>;
    confirm(send: () => Promise<unknown>): Promise<unknown> | undefined;
  };
}
interface CallerDocument extends CallerScope { readonly id: string }

type RegionalOperation = RegionalReceipt['phase'] | 'query';
export interface RegionalLink {
  control: RegionalControl;
  request(identity: RegionalIdentity, operation: RegionalOperation, id: string, epoch: number, preflight?: boolean): Promise<RegionalReceipt | null>;
  handover(identity: RegionalIdentity, gate: RegionalClientGate, id: string, epoch: number): Promise<RegionalReceipt>;
}

export interface HostIpcProxy {
  captureWindow?: HostWindowRoles['capture'];
  captureVaultConnection?(): VaultConnection | undefined;
  captureTrafficWindow?: HostWindowRoles['captureTrafficWindow'];
  markCaptureTrafficRetiring?(document: CallerDocument): Promise<void>;
  awaitCaptureTrafficDocumentRetired?(documentId: string): Promise<void>;
  captureShareGrantScope?(documentSignal: AbortSignal): (() => boolean) | null;
  openRegional?(document: CallerDocument, target: RegionalPushDocumentTarget): Promise<RegionalLink>;
  receiveRegional?(channel: string, envelope: unknown, stamp: unknown): boolean;
  retireDocument?(document: string): void;
  nativeAuthorization?(document: CallerDocument): Promise<{
    signal: AbortSignal;
    check(): void;
    approve(channel: string, request: string, step: string): Promise<void>;
  }>;
  openLocalModeWindow?(document: { id: string; signal: AbortSignal }): Promise<{ instance: string; stream: string } | null>;
  nativeSettingsObservation?(document: string): Promise<{ epoch: string } | undefined>;
  supports(entry: HostIpcEntry): Promise<boolean | null>;
  invoke(entry: HostIpcEntry, args: readonly unknown[], document?: CallerScope): Promise<unknown>;
  captureEvent(entry: HostIpcEntry, args: readonly unknown[], document?: CallerDocument): () => Promise<void>;
  refreshOwner?(): Promise<boolean>;
  invalidate(): void;
}

class ReattachNeeded extends Error {
  readonly instance: string | null;
  constructor(message: string, instance: string | null) {
    super(message);
    this.instance = instance;
  }
}

interface Reply { readonly status: number; readonly body: unknown }
type NegotiatedHost = { entries: Map<string, string>; focusConfirmation?: boolean; relocationSelections?: boolean };

function legacyProviderCatalogResult(input: unknown, result: unknown): unknown {
  if (!result || typeof result !== 'object' || !('complete' in result) || result.complete !== true) return result;
  const spec = input as { baseUrl: string; modelsUrl?: string | null };
  const catalog = openRouterDiscoveryCatalogUrl(spec.baseUrl, spec.modelsUrl);
  return catalog && !new URL(catalog).search ? { ...result, complete: false } : result;
}

const unsupported = (entry: HostIpcEntry) => createIpcError(
  'UNSUPPORTED_CAPABILITY', `Capability ${entry.channel} is not supported in host client mode`,
);

const FETCH_DEFAULT_TIMEOUT_MS = 300_000;

function isHttpTimeout(error: unknown): boolean {
  const failure = error as { code?: unknown; cause?: { code?: unknown } } | null;
  const code = failure?.cause?.code ?? failure?.code;
  return code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT';
}

const SCHEDULE_V2_CHANNELS = new Set([
  'maker:schedule:create', 'maker:schedule:get', 'maker:schedule:list',
  'maker:schedule:list-runs', 'maker:schedule:list-sidebar-index-runs', 'maker:schedule:update',
]);

const STDIO_MCP_CHANNELS = new Set([
  'maker:mcp:custom:create', 'maker:mcp:custom:update',
]);

const FEISHU_CHAT_SETTINGS = [
  'maker:im-chat-settings:list',
  'maker:im-chat-settings:set',
  'maker:im-chat-settings:resume-members',
];

const OPTIONAL_V2_CHANNELS = new Set([
  'maker:model-price-override:get',
  'maker:model-price-override:reset',
  'maker:model-price-override:set',
  'maker:get-context-usage',
  'maker:usage:history',
]);

const CONTEXT_LIMIT_V2_CHANNELS = new Set([
  'maker:model-compaction:set',
  'maker:model-context-limit:get',
  'maker:model-context-limit:reset',
  'maker:model-context-limit:set',
]);

const SHARED_PREFS_V2_CHANNELS = [
  'maker:hook-control:shared-prefs-get',
  'maker:hook-control:shared-prefs-set',
];

const DISCARD_V2_CHANNELS = new Set([
  'git-review:discard-all',
  'git-review:discard-file',
]);

const GIT_REVIEW_MULTI_REPO_UPGRADE: Readonly<Record<string, string>> = {
  'git-review:branch-diff': 'git-review:branch-diff:v2',
  'git-review:commit': 'git-review:commit:v2',
  'git-review:commit-diff': 'git-review:commit-diff:v2',
  'git-review:commits': 'git-review:commits:v2',
  'git-review:discard-all': 'git-review:discard-all:v3',
  'git-review:discard-file': 'git-review:discard-file:v3',
  'git-review:discard-hunk': 'git-review:discard-hunk:v2',
  'git-review:file-diff': 'git-review:file-diff:v2',
  'git-review:get': 'git-review:get:v2',
  'git-review:image-preview': 'git-review:image-preview:v2',
  'git-review:markdown-preview': 'git-review:markdown-preview:v2',
  'git-review:open-target': 'git-review:open-target:v2',
  'git-review:push': 'git-review:push:v2',
  'git-review:stage-all': 'git-review:stage-all:v2',
  'git-review:stage-file': 'git-review:stage-file:v2',
  'git-review:stage-hunk': 'git-review:stage-hunk:v2',
  'git-review:summary': 'git-review:summary:v2',
  'git-review:unstage-all': 'git-review:unstage-all:v2',
  'git-review:unstage-file': 'git-review:unstage-file:v2',
  'git-review:unstage-hunk': 'git-review:unstage-hunk:v2',
};

const GIT_REVIEW_MULTI_REPO_REQUIRED_CHANNELS = Object.values(GIT_REVIEW_MULTI_REPO_UPGRADE);

const HOST_STOPPING = 'host_stopping';
const STARTUP_AUTO_RESUME_SUMMARY = 'local-db:sessions:startup-auto-resume-summary';

export function createHostIpcProxy(deps: HostIpcProxyDeps): HostIpcProxy {
  const doFetch = deps.fetch ?? fetch;
  const documentPolicy = deps.documentPolicy ?? HOST_IPC_DOCUMENT_POLICY;
  const pinned = deps.instanceId ?? null;
  let instanceId: string | null = deps.expectedRelease ? null : pinned;
  let connectionGeneration = 0;
  let manifest: { instanceId: string; load: Promise<NegotiatedHost> } | null = null;
  const mismatched = new Set<string>();
  let startupResume: { instance: string; confirmed: boolean } | null = null;
  const STARTUP_RESUME_DECLARATION = { capabilities: [HOST_STARTUP_RESUME_CAPABILITY, HOST_GUEST_ADOPTION_CAPABILITY] };
  const noteStartupResume = (instance: string, capabilities: unknown) => {
    startupResume = { instance, confirmed: Array.isArray(capabilities) && capabilities.includes(HOST_STARTUP_RESUME_CAPABILITY) };
  };
  async function startupResumeConfirmed(instance: string): Promise<boolean> {
    if (startupResume?.instance === instance) return startupResume.confirmed;
    try {
      const reply = await post('/control/attachment', STARTUP_RESUME_DECLARATION, { timeoutMs: HOST_IPC_MANIFEST_TIMEOUT_MS, instance });
      const body = reply.body as { instanceId?: unknown; capabilities?: unknown } | null;
      if (reply.status !== 200 || body?.instanceId !== instance) return false;
      noteStartupResume(instance, body.capabilities);
      return startupResume!.confirmed;
    } catch {
      return false;
    }
  }
  let attaching: Promise<string | null> | null = null;
  let reattaching: Promise<string | null> | null = null;
  let refreshing: { generation: number; instance: string | null; promise: Promise<boolean> } | null = null;
  const waitingForAcceptedWork = new Set<AbortController>();

  async function post(path: string, body: unknown, options: {
    timeoutMs: number | null; instance?: string | null; contract?: string; document?: CallerScope;
    uiLocale?: SupportedLocale; focusHeader?: string; streamId?: string;
    acceptedWork?: boolean | 'write';
  }): Promise<Reply> {
    const controller = new AbortController();
    const document = options.document;
    document?.signal.throwIfAborted();
    let payload: string | undefined;
    try { payload = JSON.stringify(body ?? null); }
    catch { throw createIpcError('INVALID_PARAMS', 'Host request could not be encoded'); }
    const signal = document ? AbortSignal.any([controller.signal, document.signal]) : controller.signal;
    const timer = options.timeoutMs === null ? undefined : setTimeout(() => controller.abort(), options.timeoutMs);
    if (options.acceptedWork) waitingForAcceptedWork.add(controller);
    try {
      const init = {
        method: 'POST',
        redirect: 'error' as const,
        signal,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${deps.token}`,
          ...(options.uiLocale ? { 'accept-language': options.uiLocale } : {}),
          ...(options.instance ? { [HOST_INSTANCE_HEADER]: options.instance, [HOST_WINDOW_KEY_HEADER]: nativeWindowPublicKeySpki } : {}),
          ...(document?.id !== undefined ? { [HOST_IPC_CALLER_DOCUMENT_HEADER]: document.id } : {}),
          ...(options.streamId ? { [MODEL_CONNECTION_HEADER]: options.streamId } : {}),
          ...(document?.paging ? { [MODEL_CONNECTION_HEADER]: document.paging.connection,
            [MODEL_CLIENT_VERSION_HEADER]: document.paging.clientVersion, [MODEL_SEQUENCE_HEADER]: String(document.paging.sequence) } : {}),
          ...(options.focusHeader ? { [HOST_IPC_FOCUS_HEADER]: options.focusHeader } : {}),
          ...(options.contract ? { [HOST_IPC_CONTRACT_HEADER]: options.contract } : {}),
        },
        body: payload,
      };
      const url = deps.baseUrl + path;
      const response = (options.timeoutMs === null || options.timeoutMs >= FETCH_DEFAULT_TIMEOUT_MS) && !deps.fetch
        ? await requestHttp(url, {
            ...init, method: 'POST', headersTimeout: options.timeoutMs ?? 0, bodyTimeout: options.timeoutMs ?? 0,
          })
          .then(reply => ({ status: reply.statusCode, text: () => reply.body.text() }))
        : await doFetch(url, init);
      const text = await response.text();
      let parsed: unknown = null;
      try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
      return { status: response.status, body: parsed };
    } catch (error) {
      if (document?.signal.aborted) {
        if (options.acceptedWork && (error === document.signal.reason || (options.acceptedWork === 'write' && !neverOpened(error)))) {
          throw createIpcError('RESULT_UNKNOWN', 'The page changed after the Host received the request');
        }
        document.signal.throwIfAborted();
      }
      if (controller.signal.aborted || isHttpTimeout(error)) {
        if (options.acceptedWork) {
          throw createIpcError('RESULT_UNKNOWN', 'The Host took the request; its answer never arrived');
        }
        throw createIpcError('CONNECTION_TIMEOUT', 'Host did not answer in time');
      }
      if (options.acceptedWork && !neverOpened(error)) {
        throw createIpcError('RESULT_UNKNOWN', 'The Host took the request; its answer never arrived');
      }
      throw new ReattachNeeded('Host connection failed', options.instance ?? null);
    } finally {
      clearTimeout(timer);
      if (options.acceptedWork) waitingForAcceptedWork.delete(controller);
    }
  }

  type DocumentLease = {
    readonly id: string;
    wireId: string;
    signal: AbortSignal;
    instance: string;
    owner: HostIpcOwnerView;
    ready: Promise<string>;
    stream?: ModelPageConnection;
    ticket?: string;
    timer?: NodeJS.Timeout;
    kickRenewal?: () => void;
    regional?: { retire(): void; check(): void; link: RegionalLink };
    validUntil?: number;
    binding?: ReturnType<HostWindowRoles['open']>;
    bindWindow?: (generation: number) => ReturnType<HostWindowRoles['open']>;
    isCaptureTraffic?: boolean;
    openedTicket?: Promise<string | null>;
  };
  type NativeObservationEntry = {
    opening: Promise<{ epoch: string } | undefined>;
    stop(): void;
  };
  type PendingCaptureRetire = {
    readonly id: string;
    readonly wireId: string;
    readonly operation: 'retire' | 'release';
    readonly instance: string;
    readonly owner: HostIpcOwnerView;
    readonly stream: ModelPageConnection;
    ticket?: string;
    readonly openedTicket?: Promise<string | null>;
    inFlight?: Promise<void>;
  };
  const newUuidV7 = () => {
    const time = Date.now().toString(16).padStart(12, '0');
    const random = randomUUID();
    return `${time.slice(0, 8)}-${time.slice(8)}-7${random.slice(15)}`;
  };
  const NATIVE_OBSERVATION_RETRY_BASE_MS = 1_000;
  const NATIVE_OBSERVATION_RETRY_MAX_MS = 30_000;
  const documentLeases = new Map<string, DocumentLease>();
  const nativeObservations = new Map<string, NativeObservationEntry>();
  const nativeObservationDrains = new Map<string, Promise<void>>();
  const nativeObservationRetry = new Map<string, { failures: number; until: number }>();
  let nativeObservationUnsupportedInstance: string | null = null;
  function enqueueObservationDrain(key: string, work: Promise<unknown>) {
    const previous = nativeObservationDrains.get(key) ?? Promise.resolve();
    const next = previous.then(() => work.then(() => undefined, () => undefined));
    nativeObservationDrains.set(key, next);
    void next.finally(() => {
      if (nativeObservationDrains.get(key) === next) nativeObservationDrains.delete(key);
    });
  }
  function recordObservationFailure(key: string) {
    const failures = (nativeObservationRetry.get(key)?.failures ?? 0) + 1;
    const delay = Math.min(NATIVE_OBSERVATION_RETRY_MAX_MS, NATIVE_OBSERVATION_RETRY_BASE_MS * 2 ** (failures - 1));
    nativeObservationRetry.set(key, { failures, until: Date.now() + delay });
  }
  function stopNativeObservation(key: string) {
    nativeObservationRetry.delete(key);
    nativeObservations.get(key)?.stop();
  }
  function ensureNativeSettingsObservation(lease: DocumentLease) {
    const source = deps.settingsObservation;
    const stream = lease.stream;
    const binding = lease.binding;
    if (!source || !stream || !binding || lease.isCaptureTraffic || binding.metadata.windowRole !== 'main') return;
    if (lease.signal.aborted || stream.signal.aborted || connectedLeases.get(lease.id) !== lease) return;
    if (lease.instance !== instanceId || deps.modelConnection?.() !== stream || deps.isOwnerBoundaryPending?.()) return;
    const currentOwner = deps.readOwner();
    if (!currentOwner.canEnterApp || !matchesHostIpcOwnerStamp(lease.owner, currentOwner)) return;
    if (nativeObservationUnsupportedInstance === lease.instance) return;
    const key = lease.id + '\0' + stream.id;
    if (nativeObservations.has(key)) return;
    const retry = nativeObservationRetry.get(key);
    if (retry && Date.now() < retry.until) return;
    const stopController = new AbortController();
    const signal = AbortSignal.any([lease.signal, stream.signal, stopController.signal]);
    const previousDrain = nativeObservationDrains.get(key);
    let active = false;
    let stopDrain: Promise<void> | undefined;
    const removeAbortListener = () => { signal.removeEventListener('abort', onAbort); };
    const clearEntry = () => {
      if (nativeObservations.get(key) === entry) nativeObservations.delete(key);
      removeAbortListener();
    };
    const onAbort = () => { clearEntry(); };
    const entry: NativeObservationEntry = {
      opening: Promise.resolve(undefined),
      stop() {
        clearEntry();
        if (!stopController.signal.aborted) stopController.abort();
        enqueueObservationDrain(key, entry.opening.then(() => stopDrain, () => stopDrain));
      },
    };
    signal.addEventListener('abort', onAbort, { once: true });
    nativeObservations.set(key, entry);
    const checkScope = () => {
      signal.throwIfAborted();
      if (connectedLeases.get(lease.id) !== lease || lease.instance !== instanceId || deps.modelConnection?.() !== stream ||
          (lease.validUntil !== undefined && Date.now() >= lease.validUntil)) {
        throw createIpcError('PRECONDITION_FAILED', 'Window connection was replaced');
      }
      const owner = deps.readOwner();
      if (deps.isOwnerBoundaryPending?.() || !owner.canEnterApp || !matchesHostIpcOwnerStamp(lease.owner, owner)) {
        throw createIpcError('OWNER_CHANGED', 'Window authorization changed');
      }
    };
    entry.opening = (async (): Promise<{ epoch: string } | undefined> => {
      if (previousDrain) await previousDrain;
      if (signal.aborted || nativeObservations.get(key) !== entry) return undefined;
      checkScope();
      const supported = await proxy.supports(deviceLinkSettingsObservation);
      if (signal.aborted || nativeObservations.get(key) !== entry) return undefined;
      if (supported === false) {
        nativeObservationUnsupportedInstance = lease.instance;
        clearEntry();
        return undefined;
      }
      if (supported !== true) throw createIpcError('PRECONDITION_FAILED', 'Desktop settings observation unavailable');
      let commits: DesktopControlCommits | null = null;
      try { commits = source.commits(); } catch {}
      if (!commits) {
        recordObservationFailure(key);
        clearEntry();
        return undefined;
      }
      const observation = await openSettingsObservation(proxy, commits, { id: lease.id, signal }, checkScope, {
        onStop(_reason, settled) {
          stopDrain = settled;
          enqueueObservationDrain(key, settled);
          if (active) clearEntry();
        },
      });
      if (stopDrain !== undefined || signal.aborted || nativeObservations.get(key) !== entry) {
        clearEntry();
        return undefined;
      }
      active = true;
      nativeObservationRetry.delete(key);
      return { epoch: observation.epoch };
    })().catch(error => {
      clearEntry();
      if (!signal.aborted && !stopController.signal.aborted) {
        recordObservationFailure(key);
        deps.log?.('device-link settings observation unavailable', { error: (error as { code?: string })?.code ?? 'UNAVAILABLE' });
      }
      return undefined;
    });
  }
  const relayDocuments = new Map<string, string>();
  const connectedLeases = new Map<string, DocumentLease>();
  const pendingCaptureRetires = new Map<string, PendingCaptureRetire>();
  const captureWireOpened = new WeakSet<AbortSignal>();
  function runPendingCaptureRetire(entry: PendingCaptureRetire): Promise<void> {
    if (entry.inFlight) return entry.inFlight;
    const work = (async () => {
      if (entry.stream.signal.aborted || entry.instance !== instanceId || !matchesHostIpcOwnerStamp(entry.owner, deps.readOwner())) {
        if (pendingCaptureRetires.get(entry.id) === entry) pendingCaptureRetires.delete(entry.id);
        return;
      }
      const ticket = entry.ticket ?? (entry.openedTicket ? await entry.openedTicket.catch(() => null) : null);
      if (!ticket) {
        if (pendingCaptureRetires.get(entry.id) === entry) pendingCaptureRetires.delete(entry.id);
        return;
      }
      entry.ticket = ticket;
      if (entry.stream.signal.aborted || entry.instance !== instanceId || !matchesHostIpcOwnerStamp(entry.owner, deps.readOwner())) {
        if (pendingCaptureRetires.get(entry.id) === entry) pendingCaptureRetires.delete(entry.id);
        return;
      }
      const reply = await control(entry.wireId, entry.instance, entry.owner, { operation: entry.operation, ticket }, undefined, entry.stream);
      if (reply.status === 200 && (reply.body as { ok?: unknown } | null)?.ok === true) {
        if (pendingCaptureRetires.get(entry.id) === entry) pendingCaptureRetires.delete(entry.id);
        return;
      }
      throw createIpcError('PRECONDITION_FAILED', 'Host capture traffic document revocation is not confirmed');
    })();
    entry.inFlight = work;
    return work.finally(() => {
      if (entry.inFlight === work) entry.inFlight = undefined;
    });
  }
  function advanceConnection() {
    connectionGeneration += 1;
    pendingCaptureRetires.clear();
    nativeObservationUnsupportedInstance = null;
    nativeObservationRetry.clear();
    for (const entry of [...nativeObservations.values()]) entry.stop();
    for (const lease of connectedLeases.values()) {
      lease.binding?.stop();
      lease.binding = undefined;
      lease.regional?.retire();
      lease.regional = undefined;
    }
  }
  function currentBinding(lease: DocumentLease) {
    if (!lease.bindWindow) return;
    const binding = lease.binding ??= lease.bindWindow(connectionGeneration);
    if (!binding) throw createIpcError('PERMISSION_DENIED', 'Original Host window unavailable');
    binding.check();
    return binding;
  }
  async function acquireDocument(lease: DocumentLease, observeSettings = true) {
    const binding = currentBinding(lease);
    lease.kickRenewal?.();
    const ticket = await lease.ready;
    binding?.check();
    if (observeSettings) ensureNativeSettingsObservation(lease);
    return { wireId: lease.wireId, ticket, binding };
  }
  function control(id: string, instance: string, owner: HostIpcOwnerView, command: Record<string, unknown>, signal = new AbortController().signal, stream?: ModelPageConnection) {
    return post(hostIpcPath(DOCUMENT_LIFETIME_CONTROL), {
      owner: { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration }, ...command,
    }, { instance, streamId: stream?.id, document: { id, signal }, timeoutMs: HOST_IPC_MANIFEST_TIMEOUT_MS });
  }
  function finishDocument(id: string, operation: 'retire' | 'release', leases = documentLeases) {
    const lease = leases.get(id);
    if (!lease) return;
    clearTimeout(lease.timer);
    lease.timer = undefined;
    lease.kickRenewal = undefined;
    leases.delete(id);
    if (lease.stream) stopNativeObservation(id + '\0' + lease.stream.id);
    lease.binding?.stop();
    lease.regional?.retire();
    if (lease.stream && lease.isCaptureTraffic) {
      if (lease.stream.signal.aborted) return;
      const entry: PendingCaptureRetire = {
        id,
        wireId: lease.wireId,
        operation,
        instance: lease.instance,
        owner: lease.owner,
        stream: lease.stream,
        ticket: lease.ticket,
        openedTicket: lease.openedTicket,
      };
      pendingCaptureRetires.set(id, entry);
      void runPendingCaptureRetire(entry).catch(() => undefined);
      return;
    }
    if (lease.stream && (!lease.ticket || lease.stream.signal.aborted)) return;
    void control(lease.wireId, lease.instance, lease.owner, { operation, ticket: lease.ticket }, undefined, lease.stream).catch(() => undefined);
  }
  function requireOriginalLease(lease: DocumentLease | undefined, signal: AbortSignal) {
    if (!lease?.bindWindow || lease.signal !== signal || (lease.validUntil !== undefined && Date.now() >= lease.validUntil))
      throw createIpcError('PERMISSION_DENIED', 'Original window expired');
  }
  function reconnectExpiredStream(target: ModelPageConnection) {
    if (!target.signal.aborted && deps.modelConnection?.() === target) {
      deps.reconnectModelStream?.();
    }
  }
  function openDocument(id: string, callerSignal: AbortSignal, instance: string, owner: HostIpcOwnerView, stream?: ModelPageConnection, original = false, requireBinding = false, observeSettings = true) {
    callerSignal.throwIfAborted();
    const signal = deps.windows?.documentSignal?.(id) ?? callerSignal;
    signal.throwIfAborted();
    const leases = stream ? connectedLeases : documentLeases;
    const old = leases.get(id);
    if (original && old) {
      requireOriginalLease(old, callerSignal);
      if (old.isCaptureTraffic || old.instance !== instance || old.stream !== stream || !matchesHostIpcOwnerStamp(old.owner, owner))
        throw createIpcError('PERMISSION_DENIED', 'Original window changed');
    }
    if (old && !old.signal.aborted && old.instance === instance && old.stream === stream && matchesHostIpcOwnerStamp(old.owner, owner)) {
      if (stream && old.validUntil !== undefined && Date.now() >= old.validUntil) {
        reconnectExpiredStream(stream);
        throw createIpcError('CONNECTION_CANCELLED', 'Window authorization expired');
      }
      if (requireBinding && !old.bindWindow) throw createIpcError('PERMISSION_DENIED', 'Original Host window unavailable');
      return acquireDocument(old, observeSettings);
    }
    if (old) finishDocument(id, 'release', leases);
    const isSameScope = () => !signal.aborted && instance === instanceId
      && matchesHostIpcOwnerStamp(owner, deps.readOwner()) && leases.get(id) === lease
      && (!stream || (!stream.signal.aborted && deps.modelConnection?.() === stream));
    const assertCurrent = () => {
      signal.throwIfAborted();
      if (!isSameScope() || deps.isOwnerBoundaryPending?.()) {
        throw createIpcError('OWNER_CHANGED', 'Window authorization changed');
      }
    };
    const born = Date.now();
    const rotateCaptureWire = Boolean(stream && captureWireOpened.has(signal));
    const wireId = rotateCaptureWire ? newUuidV7() : id;
    const bindWindow = (generation: number) => stream && (wireId === id
      ? deps.windows?.open(wireId, signal, stream, owner, born, () =>
          generation === connectionGeneration && isSameScope() && !deps.isOwnerBoundaryPending?.() && deps.readOwner().canEnterApp)
      : deps.windows?.open(wireId, signal, stream, owner, born, () =>
          generation === connectionGeneration && isSameScope() && !deps.isOwnerBoundaryPending?.() && deps.readOwner().canEnterApp, id));
    const binding = bindWindow(connectionGeneration);
    if (requireBinding && !binding) throw createIpcError('PERMISSION_DENIED', 'Original Host window unavailable');
    const isCaptureTraffic = Boolean(binding && 'kind' in binding && binding.kind === 'capture-traffic');
    if (rotateCaptureWire && !isCaptureTraffic) {
      throw createIpcError('PERMISSION_DENIED', 'Capture traffic window binding unavailable');
    }
    if (original && (!binding || isCaptureTraffic)) throw createIpcError('PERMISSION_DENIED', 'Original window required');
    if (isCaptureTraffic) captureWireOpened.add(signal);
    const opened = control(wireId, instance, owner, { operation: 'open', born, windowBinding: binding?.metadata }, signal, stream);
    const openedTicket = isCaptureTraffic
      ? opened.then(reply => {
          const ticket = (reply.body as { result?: unknown } | null)?.result;
          return reply.status === 200 && typeof ticket === 'string' ? ticket : null;
        }, () => null)
      : undefined;
    const lease: DocumentLease = { id, wireId, signal, instance, owner, stream, binding, bindWindow: binding ? bindWindow : undefined, isCaptureTraffic, openedTicket, ready: opened.then(reply => {
      assertCurrent();
      const ticket = (reply.body as { result?: unknown } | null)?.result;
      if (reply.status !== 200 || typeof ticket !== 'string') throw createIpcError('PERMISSION_DENIED', 'Host cannot verify the window lifetime');
      lease.ticket = ticket;
      let validUntil = lease.validUntil = born + DOCUMENT_LIFETIME_MS;
      let renewing = false;
      const stopRenewal = (allowResume: boolean) => {
        clearTimeout(lease.timer);
        lease.timer = undefined;
        lease.kickRenewal = allowResume ? () => {
          if (renewing || lease.timer || !isSameScope() || deps.isOwnerBoundaryPending?.()) return;
          lease.kickRenewal = undefined;
          void renew(true);
        } : undefined;
      };
      const expireConnectedLease = () => {
        stopRenewal(false);
        if (stream && isSameScope()) reconnectExpiredStream(stream);
      };
      const isRetryableStatus = (status: number) => status === 408 || status === 429 || (status >= 500 && status <= 599);
      const scheduleRetry = (allowResumeOnExpiry: boolean) => {
        const remaining = validUntil - Date.now();
        if (remaining <= 1_000) {
          if (remaining <= 0 && !allowResumeOnExpiry) {
            expireConnectedLease();
            return;
          }
          stopRenewal(allowResumeOnExpiry);
          return;
        }
        lease.timer = setTimeout(() => { void renew(false); }, Math.min(DOCUMENT_LIFETIME_MS / 12, Math.max(1_000, Math.floor(remaining / 2)))).unref();
      };
      const renew = async (forced: boolean) => {
        if (renewing) return;
        renewing = true;
        clearTimeout(lease.timer);
        lease.timer = undefined;
        let sentRenew = false;
        try {
          if (!isSameScope()) {
            stopRenewal(false);
            return;
          }
          if (deps.isOwnerBoundaryPending?.()) {
            scheduleRetry(true);
            return;
          }
          currentBinding(lease);
          const sent = Date.now();
          if (!forced && sent >= validUntil) {
            expireConnectedLease();
            return;
          }
          sentRenew = true;
          const result = await control(wireId, instance, owner, { operation: 'renew', ticket, sent }, signal, stream);
          if (!isSameScope()) {
            stopRenewal(false);
            return;
          }
          if (result.status === 200) {
            validUntil = lease.validUntil = Math.max(validUntil, sent + DOCUMENT_LIFETIME_MS);
            if (Date.now() >= validUntil) {
              expireConnectedLease();
              return;
            }
            ensureNativeSettingsObservation(lease);
            lease.timer = setTimeout(() => { void renew(false); }, DOCUMENT_LIFETIME_MS / 3).unref();
            return;
          }
          if (isRetryableStatus(result.status)) {
            scheduleRetry(true);
            return;
          }
          if (result.status === 403) {
            expireConnectedLease();
            return;
          }
          stopRenewal(false);
        } catch {
          if (!isSameScope()) {
            stopRenewal(false);
            return;
          }
          scheduleRetry(sentRenew);
        } finally {
          renewing = false;
        }
      };
      lease.timer = setTimeout(() => { void renew(false); }, DOCUMENT_LIFETIME_MS / 3).unref();
      return ticket;
    }) };
    leases.set(id, lease);
    if (stream) {
      const drop = () => { if (leases.get(id) === lease) finishDocument(id, 'release', leases); };
      stream.signal.addEventListener('abort', drop, { once: true, signal });
      void lease.ready.catch(drop);
    }
    return acquireDocument(lease, observeSettings);
  }

  function neverOpened(error: unknown): boolean {
    const failure = error as { code?: unknown; cause?: { code?: unknown } } | null;
    const code = failure?.cause?.code ?? failure?.code;
    return code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EAI_AGAIN'
      || code === 'EHOSTUNREACH' || code === 'ENETUNREACH' || code === 'UND_ERR_CONNECT_TIMEOUT';
  }

  function attach(): Promise<string | null> {
    attaching ??= (async () => {
      try {
        const reply = await post('/control/attachment', STARTUP_RESUME_DECLARATION, { timeoutMs: HOST_IPC_MANIFEST_TIMEOUT_MS });
        const body = reply.body as { protocol?: unknown; instanceId?: unknown; ready?: unknown; capabilities?: unknown } | null;
        if (reply.status !== 200 || body?.protocol !== 1 || typeof body.instanceId !== 'string') {
          deps.log?.('Host attachment unavailable', { status: reply.status });
          return null;
        }
        if (pinned && body.instanceId !== pinned) {
          deps.log?.('Host instance changed; staying on the pinned instance', { pinned, attached: body.instanceId });
          return null;
        }
        if (deps.expectedRelease && !verifyHostAttachmentRelease(body, deps.expectedRelease)) {
          deps.log?.('Host attachment release mismatch; refusing attachment', { attached: body.instanceId });
          return null;
        }
        if (body.ready !== true) {
          deps.log?.('Host attachment not ready', { instanceId: body.instanceId });
          return null;
        }
        if (body.instanceId !== instanceId) { manifest = null; mismatched.clear(); }
        instanceId = body.instanceId;
        noteStartupResume(body.instanceId, body.capabilities);
        return body.instanceId;
      } catch (error) {
        if (error instanceof ReattachNeeded || (error as { code?: unknown }).code === 'CONNECTION_TIMEOUT') return null;
        throw error;
      }
    })().finally(() => { attaching = null; });
    return attaching;
  }

  function negotiated(instance: string): Promise<NegotiatedHost> {
    if (manifest?.instanceId === instance) return manifest.load;
    const load = (async () => {
      const reply = await post(HOST_IPC_MANIFEST_PATH, null, { timeoutMs: HOST_IPC_MANIFEST_TIMEOUT_MS, instance });
      const body = reply.body as {
        protocol?: unknown; instanceId?: unknown; entries?: unknown; error?: unknown; focusConfirmation?: unknown; relocationSelections?: unknown;
      } | null;
      if (reply.status === 409 && body?.error === HOST_IPC_REJECTION.instanceChanged) throw new ReattachNeeded('Host instance changed', instance);
      if (reply.status === 503 && body?.error === HOST_STOPPING) throw new ReattachNeeded('Host is stopping', instance);
      if (reply.status === 404) {
        deps.log?.('Host IPC manifest not offered', { status: reply.status });
        if (deps.expectedRelease) {
          throw createIpcError('CONNECTION_FAILED', 'Host IPC manifest is required for this release');
        }
        return { entries: new Map<string, string>() };
      }
      if (reply.status === 200 && body?.protocol !== HOST_IPC_PROTOCOL) {
        deps.log?.('Host IPC manifest has another protocol', { protocol: body?.protocol });
        if (deps.expectedRelease) {
          throw createIpcError('CONNECTION_FAILED', 'Host IPC manifest protocol is incompatible with this release');
        }
        return { entries: new Map<string, string>() };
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
      return {
        entries: offered,
        focusConfirmation: body.focusConfirmation === true,
        relocationSelections: body.relocationSelections === true,
      };
    })();
    manifest = { instanceId: instance, load };
    load.catch(() => { if (manifest?.load === load) manifest = null; });
    return load;
  }

  function refreshOwner(targetInstance: string | null = instanceId): Promise<boolean> {
    if (refreshing) return refreshing.promise;
    const generation = connectionGeneration;
    const entry = {
      generation,
      instance: targetInstance,
      promise: Promise.resolve(false),
    };
    entry.promise = (async () => {
      try {
        const reply = await post('/api/auth/state', null, { timeoutMs: HOST_IPC_MANIFEST_TIMEOUT_MS, instance: targetInstance });
        if (reply.status === 200 && reply.body && typeof reply.body === 'object') {
          deps.applyAuthState(reply.body);
          return generation === connectionGeneration && targetInstance === instanceId;
        }
        return false;
      } catch (error) {
        deps.log?.('Host auth state refresh failed', { reason: error instanceof Error ? error.message : 'unknown' });
        return false;
      }
    })().finally(() => {
      if (refreshing === entry) refreshing = null;
    });
    refreshing = entry;
    return entry.promise;
  }

  function reattach(): Promise<string | null> {
    reattaching ??= (async () => {
      advanceConnection();
      manifest = null;
      mismatched.clear();
      const attached = await attach();
      if (!attached) return null;
      await refreshOwner(attached);
      return attached;
    })().finally(() => { reattaching = null; });
    return reattaching;
  }

  function interpret(entry: HostIpcEntry, reply: Reply, instance: string, acceptedWork: boolean): unknown {
    const body = reply.body as { ok?: unknown; result?: unknown; error?: unknown } | null;
    if (reply.status === 200 && body?.ok === true) {
      if (acceptedWork && checkHostIpcValue(entry.result, body.result)) {
        throw createIpcError('RESULT_UNKNOWN', `The Host accepted ${entry.channel} but its answer could not be verified`);
      }
      if (entry.channel === 'maker:persist-turn-error-deferred' && body.result === null) return undefined;
      return body.result;
    }
    const error = body?.error as { code?: unknown; message?: unknown } | string | undefined;
    const code = typeof error === 'string' ? error : typeof error?.code === 'string' ? error.code : null;
    const message = typeof error === 'object' && typeof error?.message === 'string' ? error.message : `Host rejected ${entry.channel}`;
    switch (code) {
      case HOST_IPC_REJECTION.instanceChanged:
        throw new ReattachNeeded('Host instance changed', instance);
      case HOST_STOPPING:
        throw new ReattachNeeded('Host is stopping', instance);
      case HOST_IPC_REJECTION.ownerScopeChanged:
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
        if (acceptedWork) {
          throw createIpcError('RESULT_UNKNOWN', `The Host accepted ${entry.channel} but its answer could not be verified`);
        }
        throw createIpcError('INTERNAL', `Host ${entry.channel} failed`);
    }
  }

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
    mainProcessArgs = false,
  ): Promise<unknown> {
    const draftBotCreate = entry.channel === 'local-db:bots:create' &&
      args[0] != null && typeof args[0] === 'object' && !Array.isArray(args[0]) &&
      'creationDraftToken' in args[0] &&
      args[0].creationDraftToken !== undefined && args[0].creationDraftToken !== null && args[0].creationDraftToken !== '';
    const scope = documentPolicy.documentScope(draftBotCreate ? 'local-db:bots:create:v2' : entry.channel, args);
    const connected = scope === 'connection';
    let stream = connected ? deps.modelConnection?.() : undefined;
    if (connected && !stream && entry.channel === 'setup-migration:first-run-guide' && document?.id &&
        owner.dataOwnerId && owner.canEnterApp && !deps.isOwnerBoundaryPending?.() && deps.waitForGuideConnection) {
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(), HOST_IPC_MANIFEST_TIMEOUT_MS);
      try {
        stream = await deps.waitForGuideConnection(AbortSignal.any([document.signal, deadline.signal]));
      } catch {
        throw createIpcError('CONNECTION_CANCELLED', 'Window connection ended');
      } finally {
        clearTimeout(timer);
      }
      document.signal.throwIfAborted();
      const current = deps.readOwner();
      if (deps.isOwnerBoundaryPending?.() || !current.canEnterApp || !matchesHostIpcOwnerStamp(owner, current))
        throw createIpcError('OWNER_CHANGED', 'Window account changed');
    }
    const instance = explicitInstance ?? instanceId ?? (await attach());
    if (!instance) throw createIpcError('CONNECTION_FAILED', 'Host is not reachable');
    const { entries: offered, focusConfirmation, relocationSelections } = await negotiated(instance).catch(error => {
      if ((entry.channel.startsWith('billing:') && entry.access === 'write') ||
          entry.channel === 'maker:create-session' || entry.channel === 'maker:persist-turn-error-deferred') {
        document?.signal.throwIfAborted();
        if (error instanceof ReattachNeeded) forgetFailedWrite(error);
        throw unsupported(entry);
      }
      throw error;
    });
    const piPreRunHook = entry.channel === 'maker:schedule:generate-pre-run-hook' &&
      args[0] != null && typeof args[0] === 'object' && 'agentKind' in args[0] && args[0].agentKind === 'pi';
    if (piPreRunHook || draftBotCreate || SCHEDULE_V2_CHANNELS.has(entry.channel)) {
      const extended = findHostIpcEntry(`${entry.channel}:v2`);
      if (extended && offered.get(extended.channel) === hostIpcFingerprint(extended) && !mismatched.has(extended.channel)) {
        entry = extended;
      } else if (piPreRunHook || draftBotCreate) {
        throw unsupported(extended ?? entry);
      } else if (entry.access === 'write') {
        const input = args[entry.channel === 'maker:schedule:update' ? 1 : 0];
        if (input && typeof input === 'object' && 'groupDelivery' in input) {
          if (extended) throw unsupported(extended);
          throw unsupported(entry);
        }
      }
    }
    if (STDIO_MCP_CHANNELS.has(entry.channel)) {
      const extended = findHostIpcEntry(`${entry.channel}:v2`);
      if (extended && offered.get(extended.channel) === hostIpcFingerprint(extended) && !mismatched.has(extended.channel)) {
        entry = extended;
      } else if (entry.access === 'write') {
        const input = args[0];
        if (input && typeof input === 'object' && 'stdio' in input) throw unsupported(extended ?? entry);
        if (entry.channel === 'maker:mcp:custom:update' && args[1] !== undefined) throw unsupported(extended ?? entry);
      }
    }
    if (entry.channel === 'maker:provider:test-connection' && args[0] && typeof args[0] === 'object'
        && 'kind' in args[0] && args[0].kind === 'adhoc' && 'savedProviderId' in args[0]) {
      const extended = findHostIpcEntry(`${entry.channel}:v2`)!;
      if (offered.get(extended.channel) === hostIpcFingerprint(extended) && !mismatched.has(extended.channel)) {
        entry = extended;
      } else {
        const legacy = { ...args[0] } as Record<string, unknown>;
        delete legacy.savedProviderId;
        delete legacy.savedModelsUrl;
        args = [legacy];
      }
    }
    if (entry.channel === 'maker:provider:detect' || entry.channel === 'maker:provider:models-fetch') {
      const channel = [`${entry.channel}:v3`, `${entry.channel}:v2`].find(name => offered.has(name));
      if (channel) entry = findHostIpcEntry(channel)!;
    }
    if (FEISHU_CHAT_SETTINGS.includes(entry.channel)) {
      const version = ['v4', 'v3'].find(version => FEISHU_CHAT_SETTINGS.every(channel => {
        const extended = findHostIpcEntry(`${channel}:${version}`);
        return extended && offered.get(extended.channel) === hostIpcFingerprint(extended) && !mismatched.has(extended.channel);
      }));
      if (version !== 'v4' && entry.channel === 'maker:im-chat-settings:set'
        && args[2] && typeof args[2] === 'object' && 'inheritedEffort' in args[2]) {
        throw unsupported(findHostIpcEntry(`${entry.channel}:v4`) ?? entry);
      }
      if (version) {
        entry = findHostIpcEntry(`${entry.channel}:${version}`)!;
      } else {
        const usesConnectionId =
          (entry.channel === 'maker:im-chat-settings:list' && args[1] && typeof args[1] === 'object'
            && 'connectionId' in args[1] && (args[1] as { connectionId?: unknown }).connectionId != null)
          || (entry.channel === 'maker:im-chat-settings:set' && args[4] != null)
          || (entry.channel === 'maker:im-chat-settings:resume-members' && args[3] != null);
        const usesV3Patch = entry.channel === 'maker:im-chat-settings:set'
          && args[2] && typeof args[2] === 'object'
          && ('memberPermission' in args[2] || 'groupActivation' in args[2]);
        if (args[0] === 'imessage' || usesConnectionId || usesV3Patch) {
          throw unsupported(findHostIpcEntry(`${entry.channel}:v3`) ?? entry);
        }
        if (args[0] === 'feishu') {
          const supportsVideo = FEISHU_CHAT_SETTINGS.every(channel => {
            const extended = findHostIpcEntry(`${channel}:v2`);
            return extended && offered.get(extended.channel) === hostIpcFingerprint(extended) && !mismatched.has(extended.channel);
          });
          if (supportsVideo) {
            entry = findHostIpcEntry(`${entry.channel}:v2`)!;
          } else if (entry.channel === 'maker:im-chat-settings:set' &&
            args[2] && typeof args[2] === 'object' && 'receiveTopicVideos' in args[2]) {
            throw unsupported(entry);
          }
        }
      }
    }
    if (entry.channel === 'plugin-market:reviews:v3' && !offered.has(entry.channel)) {
      entry = findHostIpcEntry('plugin-market:reviews:v2')!;
    }
    if (entry.channel === 'local-agent:confirmation:answer:v2' &&
      (offered.get(entry.channel) !== hostIpcFingerprint(entry) || mismatched.has(entry.channel))) {
      entry = findHostIpcEntry('local-agent:confirmation:answer')!;
    }
    if (entry.channel === 'maker:memory:tidy-status') {
      const v3 = findHostIpcEntry('maker:memory:tidy-status:v3')!;
      const v2 = findHostIpcEntry('maker:memory:tidy-status:v2')!;
      if (offered.get(v3.channel) === hostIpcFingerprint(v3) && !mismatched.has(v3.channel)) entry = v3;
      else if (offered.get(v2.channel) === hostIpcFingerprint(v2) && !mismatched.has(v2.channel)) entry = v2;
    }
    if (entry.channel === 'maker:mcp:custom:list') {
      const matches = (channel: string) => {
        const candidate = findHostIpcEntry(channel);
        return candidate
          && offered.get(candidate.channel) === hostIpcFingerprint(candidate)
          && !mismatched.has(candidate.channel)
          ? candidate : undefined;
      };
      entry = matches('maker:mcp:custom:list:v3') ?? matches('maker:mcp:custom:list:v2') ?? entry;
    }
    if (entry.channel === 'maker:schedule:test-pre-run-hook') {
      const extended = findHostIpcEntry('maker:schedule:test-pre-run-hook:v2')!;
      if (offered.get(extended.channel) === hostIpcFingerprint(extended) && !mismatched.has(extended.channel)) entry = extended;
    }
    if (OPTIONAL_V2_CHANNELS.has(entry.channel)) {
      const extended = findHostIpcEntry(`${entry.channel}:v2`);
      if (extended && offered.get(extended.channel) === hostIpcFingerprint(extended) && !mismatched.has(extended.channel)) {
        entry = extended;
      } else if (entry.channel === 'maker:model-price-override:set') {
        const quote = args[1];
        if (quote && typeof quote === 'object' && 'timeOfUse' in quote && quote.timeOfUse !== undefined) {
          throw unsupported(extended ?? entry);
        }
      }
    }
    if (CONTEXT_LIMIT_V2_CHANNELS.has(entry.channel)) {
      const extended = findHostIpcEntry(`${entry.channel}:v2`);
      if (extended && offered.get(extended.channel) === hostIpcFingerprint(extended) && !mismatched.has(extended.channel)) {
        entry = extended;
      } else {
        const target = args[0];
        if (target && typeof target === 'object' && 'agentDeviceId' in target && target.agentDeviceId != null && target.agentDeviceId !== '') {
          throw unsupported(extended ?? entry);
        }
      }
    }
    if (SHARED_PREFS_V2_CHANNELS.includes(entry.channel)) {
      const supportsSharedPrefsV2 = SHARED_PREFS_V2_CHANNELS.every(channel => {
        const extended = findHostIpcEntry(`${channel}:v2`);
        return extended && offered.get(extended.channel) === hostIpcFingerprint(extended) && !mismatched.has(extended.channel);
      });
      if (supportsSharedPrefsV2) {
        entry = findHostIpcEntry(`${entry.channel}:v2`)!;
      } else if (entry.channel === 'maker:hook-control:shared-prefs-set') {
        const patch = (args[0] as { patch?: unknown } | undefined)?.patch;
        if (patch && typeof patch === 'object' && 'worktreeMode' in patch && patch.worktreeMode !== undefined) {
          throw unsupported(findHostIpcEntry(`${entry.channel}:v2`) ?? entry);
        }
      }
    }
    if (entry.channel === 'local-db:messages:nav-index') {
      const extended = findHostIpcEntry('local-db:messages:nav-index:v2');
      if (extended && offered.get(extended.channel) === hostIpcFingerprint(extended) && !mismatched.has(extended.channel)) {
        entry = extended;
      }
    }
    if (entry.channel === 'git-review:repos') {
      const reposSupported =
        offered.get(entry.channel) === hostIpcFingerprint(entry) &&
        !mismatched.has(entry.channel) &&
        GIT_REVIEW_MULTI_REPO_REQUIRED_CHANNELS.every(channel => {
          const target = findHostIpcEntry(channel);
          return Boolean(target && offered.get(channel) === hostIpcFingerprint(target) && !mismatched.has(channel));
        });
      if (!reposSupported) {
        return { ...INELIGIBLE_REVIEW_REPOS_RESULT, repos: [] };
      }
    }
    if (Object.hasOwn(GIT_REVIEW_MULTI_REPO_UPGRADE, entry.channel) && hasSelectedRepoPath(args[0])) {
      const extended = findHostIpcEntry(GIT_REVIEW_MULTI_REPO_UPGRADE[entry.channel]!);
      if (extended && offered.get(extended.channel) === hostIpcFingerprint(extended) && !mismatched.has(extended.channel)) {
        entry = extended;
      } else {
        throw unsupported(extended ?? entry);
      }
    }
    if (DISCARD_V2_CHANNELS.has(entry.channel)) {
      const extended = findHostIpcEntry(`${entry.channel}:v2`);
      if (extended && offered.get(extended.channel) === hostIpcFingerprint(extended) && !mismatched.has(extended.channel)) {
        entry = extended;
      } else {
        const payload = args[0] as {
          expectedRepoRoot?: unknown;
          ignoreWhitespace?: unknown;
          targets?: Array<Record<string, unknown>>;
        } | undefined;
        const hasV2Fields = Boolean(
          payload && typeof payload === 'object' && (
            payload.expectedRepoRoot !== undefined ||
            payload.ignoreWhitespace !== undefined ||
            (Array.isArray(payload.targets) && payload.targets.some(
              target => target && typeof target === 'object' && target.expected !== undefined,
            ))
          ),
        );
        if (hasV2Fields) {
          throw unsupported(extended ?? entry);
        }
      }
    }
    if (isModelPageChannel(entry.channel) && [MODEL_PAGE, CANCEL_MODEL_PAGE].some(channel =>
      offered.get(channel) !== hostIpcFingerprint(findHostIpcEntry(channel)!) || mismatched.has(channel))) throw unsupported(entry);
    const fingerprint = hostIpcFingerprint(entry);
    document?.signal.throwIfAborted();
    if (offered.get(entry.channel) !== fingerprint || mismatched.has(entry.channel)) {
      if (entry.channel === STARTUP_AUTO_RESUME_SUMMARY) return { mode: (await startupResumeConfirmed(instance)) ? 'none' : 'disabled', count: 0 };
      throw unsupported(entry);
    }
    let wireEnd = args.length;
    while (wireEnd > 0 && args[wireEnd - 1] === undefined) wireEnd -= 1;
    let trimmed = wireEnd === args.length ? args : args.slice(0, wireEnd);
    if (entry.channel === 'maker:predict-prompt') {
      const input = trimmed[0];
      if (input && typeof input === 'object' && !Array.isArray(input) && !('cancel' in input && input.cancel === true)) {
        const request = { ...input } as Record<string, unknown>;
        delete request.messages;
        delete request.workingDir;
        trimmed = [request, ...trimmed.slice(1)];
      }
    }
    if (entry.channel === 'maker:create-session') {
      const body = trimmed[0] as Record<string, unknown> | undefined;
      if (body && typeof body === 'object' && 'intentScope' in body) {
        const { intentScope, ...input } = body;
        const scope = intentScope as Partial<HostIpcOwnerView> & { instance?: unknown } | null;
        if (!scope || scope.instance !== instance || scope.dataOwnerId !== owner.dataOwnerId ||
            scope.ownerGeneration !== owner.ownerGeneration) throw createIpcError('OWNER_CHANGED', 'Task creation target changed');
        trimmed = [input];
      }
    }
    if (entry.channel === PROFILE_UPDATE_CHANNEL) {
      const input = trimmed[0] as { avatar?: { type?: unknown; data?: unknown } } | null;
      if (input?.avatar?.type === 'set') {
        const { data } = input.avatar;
        if (!(data instanceof Uint8Array) || data.byteLength > PROFILE_AVATAR_MAX_BYTES) {
          throw createIpcError('INVALID_PARAMS', 'Profile avatar bytes are invalid');
        }
        trimmed = [{ ...input, avatar: { ...input.avatar, data: Buffer.from(data).toString('base64') } }, ...trimmed.slice(1)];
      }
    }
    if (entry.channel === 'maker:chat-server:manage') {
      const input = trimmed[0] as { action?: { type?: unknown; avatar?: { type?: unknown; data?: unknown } } } | null;
      if ((input?.action?.type === 'avatar' || input?.action?.type === 'groupAvatar') && input.action.avatar?.type === 'set') {
        const { data } = input.action.avatar;
        if (!(data instanceof Uint8Array) || data.byteLength > PROFILE_AVATAR_MAX_BYTES) {
          throw createIpcError('INVALID_PARAMS', 'Group avatar bytes are invalid');
        }
        trimmed = [{ ...input, action: { ...input.action, avatar: { ...input.action.avatar, data: Buffer.from(data).toString('base64') } } }, ...trimmed.slice(1)];
      }
    }
    const wireArgs = (mainProcessArgs ? trimmed : stripWindowMetadata(trimmed)).map((value, index) => {
      const schema = entry.params[index];
      return schema ? encodeNullableUndefined(schema, value) : value;
    });
    const connectedWrite = connected && hostIpcAccessForArgs(entry, wireArgs) !== 'read';
    const acceptedWork = connectedWrite || entry.awaitsAcceptedWork === true ||
      (entry.awaitsAcceptedWork === 'write' && hostIpcAccessForArgs(entry, wireArgs) === 'write');
    const send = async (caller: CallerScope | undefined, focusHeader?: string) => {
      if (isCurrent && !isCurrent(instance)) return;
      let binding: DocumentLease['binding'];
      let lifetime: { documentTicket: string; writableSelections?: ReturnType<typeof takeClientDirectorySelections> } | undefined;
      let leaseId: string | undefined;
      let wireCaller = caller;
      let expectedWireId: string | undefined;
      if (scope !== null) {
        if (!caller?.id || !owner.dataOwnerId) throw createIpcError('PERMISSION_DENIED', 'Window authorization required');
        if (connected && (!stream || stream.signal.aborted || stream.instance !== instance ||
            deps.modelConnection?.() !== stream || !matchesHostIpcOwnerStamp(stream.owner, owner)))
          throw createIpcError('CONNECTION_CANCELLED', 'Window connection ended');
        leaseId = caller.id;
        const confirmation = entry.channel === 'local-agent:confirmation:answer' || entry.channel === 'local-agent:confirmation:answer:v2';
        if (deps.windows && stream && (entry.channel === 'self-hosted-relay:command' || entry.channel === 'self-hosted-relay:handover')) {
          const relayId = relayDocuments.get(caller.id);
          if (relayId && connectedLeases.get(relayId)?.stream === stream) {
            leaseId = relayId;
          } else if (!deps.windows.documentSignal(caller.id)) {
            leaseId = newUuidV7();
            relayDocuments.set(caller.id, leaseId);
          }
        }
        const document = await openDocument(
          leaseId, caller.signal, instance, owner, stream, false, confirmation && deps.windows !== undefined,
          entry.channel !== deviceLinkSettingsObservation.channel,
        );
        if (stream && (stream.signal.aborted || deps.modelConnection?.() !== stream))
          throw createIpcError('CONNECTION_CANCELLED', 'Window connection ended');
        caller.signal.throwIfAborted();
        const currentOwner = deps.readOwner();
        if (deps.isOwnerBoundaryPending?.() || !matchesHostIpcOwnerStamp(owner, currentOwner) ||
            (entry.channel === 'setup-migration:first-run-guide' && !currentOwner.canEnterApp))
          throw createIpcError('OWNER_CHANGED', 'Window account changed');
        expectedWireId = document.wireId;
        wireCaller = document.wireId === caller.id ? caller : { ...caller, id: document.wireId };
        lifetime = { documentTicket: document.ticket };
        binding = document.binding;
        if (entry.channel === 'maker:set-writable-dirs' && typeof wireArgs[0] === 'string' && Array.isArray(wireArgs[1])) {
          lifetime.writableSelections = takeClientDirectorySelections({
            instance, document: document.wireId, sessionId: wireArgs[0], owner,
          }, caller.signal, wireArgs[1]);
        } else if (entry.channel === 'local-db:sessions:create:v2') {
          const { id, writableDirs } = wireArgs[0] as { id?: unknown; writableDirs?: unknown };
          if (typeof id === 'string' && Array.isArray(writableDirs)) {
            lifetime.writableSelections = takeClientDirectorySelections({
              instance, document: document.wireId, sessionId: id, owner,
            }, caller.signal, writableDirs);
          }
        } else if (entry.channel === 'local-db:session-import:relocate') {
          const request = wireArgs[0] as { sessionId?: unknown; workingDir?: unknown } | null;
          if (request && typeof request.sessionId === 'string' && typeof request.workingDir === 'string') {
            const selections = takeClientDirectorySelections({
              instance, document: document.wireId, sessionId: request.sessionId, owner,
            }, caller.signal, [request.workingDir]);
            if (relocationSelections) lifetime.writableSelections = selections;
          }
        }
      }
      const handoffCall: ContributionHandoffCall = async (channel, arg) => {
        const target = findHostIpcEntry(channel);
        if (!target) throw unsupported(entry);
        return attempt(target, arg === undefined ? [] : [arg], owner, caller, instance, isCurrent, true);
      };
      const handoff = deps.contributionHandoff && CONTRIBUTION_EXECUTION_CHANNELS.has(entry.channel)
        ? { client: deps.contributionHandoff, call: handoffCall } : null;
      if (handoff) {
        const window = binding?.contributionHandoff;
        if (!window) throw createIpcError('PERMISSION_DENIED', 'Original Host window unavailable');
        await handoff.client.ensure(window, handoff.call);
      }
      const download = binding?.subscribe(entry.channel, wireArgs);
      const reply = await post(hostIpcPath(entry.channel), {
        downloadId: download?.downloadId,
        ...lifetime,
        ...((entry.channel === 'maker:worker:project-context'
          || entry.channel === 'maker:worker:create'
          || entry.channel === 'maker:session:enable-orca'
          || entry.channel === 'create-project-from-task:create') && caller?.pickedProject
          ? { pickedProject: caller.pickedProject } : {}),
        args: wireArgs, owner: { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration },
      }, {
        timeoutMs: entry.channel === MODEL_PAGE ? null : entry.timeoutMs ?? HOST_IPC_DEFAULT_TIMEOUT_MS,
        acceptedWork: connectedWrite ? 'write' : acceptedWork && entry.awaitsAcceptedWork,
        streamId: stream?.id,
        instance,
        contract: fingerprint,
        document: wireCaller,
        focusHeader,
        uiLocale: caller?.paging?.locale ?? (usesHostUiLocale(entry.channel) ? readGhostDisplayLocale(deps.readUiLocale?.()) : undefined),
      }).finally(download?.unsubscribe);
      const lease = stream && leaseId ? connectedLeases.get(leaseId) : undefined;
      if (stream && (stream.signal.aborted || deps.modelConnection?.() !== stream || instance !== instanceId ||
          !lease || lease.stream !== stream || lease.wireId !== expectedWireId || lease.ticket !== lifetime?.documentTicket ||
          Date.now() >= (lease.validUntil ?? 0) ||
          deps.isOwnerBoundaryPending?.() || !matchesHostIpcOwnerStamp(owner, deps.readOwner())))
        throw createIpcError(connectedWrite ? 'RESULT_UNKNOWN' : 'OWNER_CHANGED', 'Window connection changed');
      if (caller?.signal.aborted && acceptedWork)
        throw createIpcError('RESULT_UNKNOWN', 'The page changed while waiting; the run record is the source of truth');
      caller?.signal.throwIfAborted();
      try {
        const result = interpret(entry, reply, instance, acceptedWork);
        if (entry.channel.startsWith('plugin-market:')) {
          const items = marketUpdateCandidates(entry.channel, result);
          const pending = findHostIpcEntry('plugin-market:pending-updates')!;
          if (items.length && offered.get(pending.channel) === hostIpcFingerprint(pending) && !mismatched.has(pending.channel)) {
            const updates = await attempt(pending, [], owner, caller, instance, isCurrent).catch(error => {
              if (!isIpcError(error) || !['UNSUPPORTED_CAPABILITY', 'CONNECTION_TIMEOUT', 'INTERNAL'].includes(error.code)) throw error;
              caller?.signal.throwIfAborted();
              if (stream?.signal.aborted || deps.modelConnection?.() !== stream || instance !== instanceId ||
                  deps.isOwnerBoundaryPending?.() || !matchesHostIpcOwnerStamp(owner, deps.readOwner())) throw error;
              return [];
            });
            if (!checkHostIpcValue(pending.result, updates)) {
              for (const item of items) {
                const update = (updates as PendingUpdate[]).find(row => row.pluginId === item.pluginId && row.releaseId === item.releaseId);
                if (update) item.pendingUpdateVersion = update.version;
              }
            }
          }
        }
        return entry.channel === 'maker:provider:models-fetch' ? legacyProviderCatalogResult(wireArgs[0], result) : result;
      } catch (error) {
        if (handoff) await handoff.client.recover(error, handoff.call);
        throw error;
      }
    };
    if (document?.focusRelease !== undefined) {
      return focusConfirmation ? send(document, String(document.focusRelease)) : undefined;
    }
    const focus = document?.focus;
    if (!focus) return send(document);
    if (!focusConfirmation) return focus.withLegacyOrder(() => send(document));
    await focus.waitForCommit();
    if (document.signal.aborted) return;
    const caller = { id: document.id, signal: focus.documentSignal };
    const sequence = String(focus.generation);
    const ticket = await send(caller, sequence);
    if (isHostIpcFocusTicket(ticket)) {
      await focus.confirm(() => send(caller, sequence + ':' + ticket));
    }
  }

  function forgetFailedWrite(error: ReattachNeeded): void {
    if (!error.instance) return;
    if (manifest?.instanceId === error.instance) manifest = null;
    if (instanceId === error.instance) {
      advanceConnection();
      mismatched.clear();
      if (!pinned) instanceId = null;
    }
  }

  const captureModelPage = createModelPageConnection(async (stream, documents, sequence, signal) => {
    const { entries } = await negotiated(stream.instance);
    for (const key of [MODEL_PAGE, CANCEL_MODEL_PAGE]) {
      const entry = findHostIpcEntry(key)!;
      if (entries.get(key) !== hostIpcFingerprint(entry) || mismatched.has(key)) throw unsupported(entry);
    }
    signal.throwIfAborted();
    const reply = await post(MODEL_DOCUMENT_CONTROL, { connection: stream.id, documents, sequence }, {
      instance: stream.instance, document: { signal }, timeoutMs: HOST_IPC_MANIFEST_TIMEOUT_MS,
    });
    if (reply.status !== 200) throw createIpcError('CONNECTION_CANCELLED', 'The model picker connection ended');
  }, stream => { if (deps.modelConnection?.() === stream) deps.reconnectModelStream?.(); });
  const regional = createRegionalPushDelivery({
    boundaryPending: () => !!deps.isOwnerBoundaryPending?.(),
    owner: () => { const owner = deps.readOwner(); return owner.canEnterApp ? owner : null; },
  });
  const proxy: HostIpcProxy = {
    async nativeSettingsObservation(document) {
      const pending = [...nativeObservations].filter(([key]) => key.startsWith(document + '\0')).map(([, entry]) => entry.opening);
      return pending.length ? pending[pending.length - 1] : undefined;
    },
    captureWindow: deps.windows?.capture,
    captureVaultConnection() {
      const generation = connectionGeneration;
      const stream = deps.modelConnection?.();
      const owner = { ...deps.readOwner() };
      if (!stream || !owner.canEnterApp || !owner.dataOwnerId || !matchesHostIpcOwnerStamp(stream.owner, owner)) return;
      return { owner, current() {
        const active = deps.readOwner();
        return generation === connectionGeneration && !stream.signal.aborted && deps.modelConnection?.() === stream &&
          !deps.isOwnerBoundaryPending?.() && active.canEnterApp && matchesHostIpcOwnerStamp(active, owner);
      } };
    },
    captureTrafficWindow: deps.windows?.captureTrafficWindow,
    async markCaptureTrafficRetiring(document) {
      document.signal.throwIfAborted();
      const owner = { ...deps.readOwner() };
      if (!owner.canEnterApp || !owner.dataOwnerId || deps.isOwnerBoundaryPending?.()) {
        throw createIpcError('OWNER_CHANGED', 'Capture traffic account unavailable');
      }
      const instance = instanceId ?? (await attach());
      if (!instance) throw createIpcError('CONNECTION_FAILED', 'Host is not reachable');
      const stream = deps.modelConnection?.();
      if (!stream || stream.signal.aborted || stream.instance !== instance || !matchesHostIpcOwnerStamp(stream.owner, owner)) {
        throw createIpcError('CONNECTION_CANCELLED', 'Window connection ended');
      }
      const { wireId, ticket, binding } = await openDocument(document.id, document.signal, instance, owner, stream);
      if (!binding || !('signCaptureRetiring' in binding) || typeof binding.signCaptureRetiring !== 'function') {
        throw createIpcError('PERMISSION_DENIED', 'Capture traffic window binding unavailable');
      }
      const captureRetireProof = binding.signCaptureRetiring(ticket);
      const reply = await control(
        wireId,
        instance,
        owner,
        { operation: 'mark-retiring', ticket, captureRetireProof },
        document.signal,
        stream,
      );
      if (reply.status !== 200 || (reply.body as { ok?: unknown; result?: unknown } | null)?.ok !== true
        || (reply.body as { result?: unknown } | null)?.result !== true) {
        if (reply.status === 409) throw createIpcError('PRECONDITION_FAILED', 'Host capture traffic retirement unavailable');
        throw createIpcError('PERMISSION_DENIED', 'Host refused capture traffic retirement proof');
      }
    },
    async awaitCaptureTrafficDocumentRetired(documentId) {
      const entry = pendingCaptureRetires.get(documentId);
      if (!entry) return;
      await runPendingCaptureRetire(entry);
    },
    captureShareGrantScope(documentSignal) {
      const generation = connectionGeneration;
      const owner = { ...deps.readOwner() };
      if (documentSignal.aborted || deps.isOwnerBoundaryPending?.() || !owner.canEnterApp) return null;
      let pinnedInstance = instanceId;
      return () => {
        if (documentSignal.aborted || connectionGeneration !== generation || deps.isOwnerBoundaryPending?.()) return false;
        if (pinnedInstance === null && instanceId !== null) pinnedInstance = instanceId;
        if (pinnedInstance !== null && instanceId !== pinnedInstance) return false;
        const current = deps.readOwner();
        return current.canEnterApp && matchesHostIpcOwnerStamp(owner, current);
      };
    },
    receiveRegional(channel, envelope, ownerStamp) {
      const stream = deps.modelConnection?.();
      const value = envelope as { document?: unknown; streamId?: unknown; value?: unknown } | null;
      if (!stream || stream.signal.aborted || value?.streamId !== stream.id || typeof value.document !== 'string') return false;
      const lease = connectedLeases.get(value.document);
      if (lease?.stream !== stream || !lease.regional) return false;
      try { lease.regional.check(); } catch { return false; }
      return regional.receive(stream, { type: 'plugin_push', channel, document: value.document, payload: value.value, ownerStamp });
    },
    async openRegional(document, target) {
      const { id, signal } = document;
      const stream = deps.modelConnection?.();
      const owner = { ...deps.readOwner() };
      const generation = connectionGeneration;
      const deny = (): never => { throw createIpcError('PERMISSION_DENIED', 'Regional IM document unavailable'); };
      if (!stream || !owner.canEnterApp || !owner.dataOwnerId || !matchesHostIpcOwnerStamp(stream.owner, owner)) return deny();
      const instance = stream.instance;
      const page = target.pageGeneration();
      const valid = () => {
        const active = deps.readOwner();
        if (signal.aborted || stream.signal.aborted || deps.modelConnection?.() !== stream || generation !== connectionGeneration ||
            instance !== instanceId || deps.isOwnerBoundaryPending?.() || !active.canEnterApp ||
            !matchesHostIpcOwnerStamp(owner, active) || target.pageGeneration() !== page ||
            target.contents.isDestroyed() || target.frame.isDestroyed() || target.frame.detached) deny();
      };
      valid();
      const { ticket: documentTicket, binding } = await openDocument(id, signal, instance, owner, stream, false, deps.windows !== undefined);
      if (binding && 'kind' in binding && binding.kind === 'capture-traffic') return deny();
      const lease = connectedLeases.get(id);
      if (!lease || lease.stream !== stream || lease.ticket !== documentTicket) return deny();
      const check = () => {
        valid();
        if (connectedLeases.get(id) !== lease || Date.now() >= (lease.validUntil ?? 0)) deny();
      };
      check();
      if (lease.regional) { lease.regional.check(); return lease.regional.link; }
      const registration = regional.register(stream, id, owner, target);
      if (!registration) return deny();
      const connectionId = createHash('sha256').update(JSON.stringify([stream.id, id, documentTicket])).digest('hex');
      const link: RegionalLink = {
        control: { peerInstance: instance, connectionId, assertCurrent: check, assertConnectionCurrent: check, assertDeliveryCurrent: check },
        async request(identity, operation, operationId, epoch, preflight = false) {
          check();
          if (!matchesHostIpcOwnerStamp(owner, identity)) return deny();
          const reply = await post('/api/im/regional-handover', {
            owner: { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration }, documentTicket,
            peerInstance: identity.instance, profile: identity.profile, realm: identity.realm, operation, operationId, epoch, preflight,
          }, { instance, streamId: stream.id, document: { id, signal: AbortSignal.any([signal, stream.signal]) },
            timeoutMs: HOST_IPC_DEFAULT_TIMEOUT_MS, acceptedWork: operation !== 'query' && 'write' });
          check();
          const body = reply.body as { instance: string; document: string; operationId: string; result: RegionalReceipt | null };
          if (reply.status !== 200 || body?.instance !== instance || body.document !== id || body.operationId !== operationId) return deny();
          const receipt = body.result;
          if (receipt === null && operation === 'query') return null;
          if (!receipt || receipt.operationId !== operationId || receipt.generation !== owner.ownerGeneration ||
              receipt.epoch !== (operation === 'prepare' ? epoch + 1 : epoch) ||
              receipt.connection !== createHash('sha256').update(JSON.stringify([connectionId])).digest('hex') ||
              ![receipt.source, receipt.target].includes(instance) || ![receipt.source, receipt.target].includes(identity.instance)) return deny();
          return receipt;
        },
        async handover(identity, gate, op, epoch) {
          const prior = await link.request(identity, 'query', op, epoch + 1, true);
          check();
          if (prior && prior.source !== identity.instance) return deny();
          if (prior && prior.phase !== 'prepare') return prior;
          const drained = await gate.handover(op, epoch);
          if (drained.phase !== 'drained' || drained.epoch !== epoch + 1) return deny();
          return await link.request(identity, 'drained', op, drained.epoch) ?? deny();
        },
      };
      lease.regional = { check, link, retire: registration.retire };
      return link;
    },
    retireDocument(id) {
      const relayId = relayDocuments.get(id);
      if (relayId) {
        relayDocuments.delete(id);
        finishDocument(relayId, 'retire', connectedLeases);
      }
      finishDocument(id, 'retire');
      finishDocument(id, 'retire', connectedLeases);
    },
    async nativeAuthorization(document) {
      const owner = { ...deps.readOwner() };
      const instance = instanceId ?? await attach();
      const stream = deps.modelConnection?.();
      if (!owner.canEnterApp || !owner.dataOwnerId || !instance || !stream || stream.signal.aborted ||
          stream.instance !== instance || !matchesHostIpcOwnerStamp(stream.owner, owner))
        throw createIpcError('PERMISSION_DENIED', 'Original authorization window required');
      const { binding, ticket } = await openDocument(document.id, document.signal, instance, owner, stream, true);
      if (!binding || !('signNativeOAuth' in binding) || !binding.signal)
        throw createIpcError('PERMISSION_DENIED', 'Signed authorization window required');
      const { signal } = binding;
      const check = () => {
        binding.check();
        const lease = connectedLeases.get(document.id);
        requireOriginalLease(lease, document.signal);
        if (!lease || lease.binding !== binding || lease.ticket !== ticket || Date.now() >= (lease.validUntil ?? 0))
          throw createIpcError('CONNECTION_CANCELLED', 'Authorization window expired');
      };
      check();
      return {
        signal,
        check,
        async approve(channel, request, step) {
          check();
          const entry = findHostIpcEntry(channel);
          if (!entry) throw createIpcError('UNSUPPORTED_CAPABILITY', 'Unknown authorization action');
          const signed = binding.signNativeOAuth(ticket, channel, request, step);
          const reply = await attempt(entry, [signed], owner, document, instance);
          check();
          if (!reply || typeof reply !== 'object' || !('request' in reply) || reply.request !== request ||
              !('accepted' in reply) || reply.accepted !== true || Date.now() >= signed.expires)
            throw createIpcError('PERMISSION_DENIED', 'Authorization was not accepted');
        },
      };
    },
    async openLocalModeWindow(document) {
      const owner = deps.readOwner();
      if (!owner.dataOwnerId) return null;
      const instance = instanceId ?? await attach();
      const stream = deps.modelConnection?.();
      if (!instance) throw createIpcError('CONNECTION_FAILED', 'Host is not reachable');
      if (!stream || stream.signal.aborted || stream.instance !== instance || !matchesHostIpcOwnerStamp(stream.owner, owner))
        throw createIpcError('CONNECTION_CANCELLED', 'Window connection ended');
      const { binding } = await openDocument(document.id, document.signal, instance, owner, stream);
      if (binding && 'kind' in binding && binding.kind === 'capture-traffic') {
        throw createIpcError('PERMISSION_DENIED', 'Capture window cannot change local mode');
      }
      if (stream.signal.aborted || deps.modelConnection?.() !== stream || !matchesHostIpcOwnerStamp(owner, deps.readOwner()))
        throw createIpcError('OWNER_CHANGED', 'Window connection changed');
      return { instance, stream: stream.id };
    },
    async supports(entry) {
      try {
        const instance = instanceId ?? await attach();
        if (!instance) return null;
        const generation = connectionGeneration;
        const { entries } = await negotiated(instance);
        if (instance !== instanceId || generation !== connectionGeneration) return null;
        return !mismatched.has(entry.channel) && entries.get(entry.channel) === hostIpcFingerprint(entry);
      } catch (error) {
        if (error instanceof ReattachNeeded) forgetFailedWrite(error);
        return null;
      }
    },
    async invoke(entry, args, document) {
      if (!isQuotaChannel(entry.channel)) document?.signal.throwIfAborted();
      const before = { instanceId, owner: { ...deps.readOwner() } };
      if (entry.channel === 'maker:review:start' && (args[0] as { step?: string } | null)?.step === 'observe') manifest = null;
      if (isQuotaChannel(entry.channel)) {
        const stream = deps.modelConnection?.();
        const { dataOwnerId, ownerGeneration } = before.owner;
        if (!document?.id || document.signal.aborted || !stream || stream.signal.aborted || stream.instance !== before.instanceId ||
            !dataOwnerId || !before.owner.canEnterApp || args.length !== 1 ||
            !matchesHostIpcOwnerStamp(before.owner, stream.owner) || deps.isOwnerBoundaryPending?.())
          throw createIpcError('PERMISSION_DENIED', 'Original quota window required');
        const { id, signal } = document;
        const { binding } = await openDocument(id, signal, stream.instance, before.owner, stream, true);
        if (!binding?.signal || binding.senderId === undefined) throw createIpcError('PERMISSION_DENIED', 'Original quota window required');
        const check = () => {
          requireOriginalLease(connectedLeases.get(id), signal);
          binding.check();
        };
        return invokeQuotaProxy({
          sender: binding.senderId, signal: binding.signal, check, owner: { dataOwnerId, ownerGeneration },
        }, entry.channel, args, target => {
          check();
          return attempt(entry, [args[0], target], before.owner, document, stream.instance);
        });
      }
      if (isModelPageChannel(entry.channel)) {
        const stream = deps.modelConnection?.();
        if (!document?.id || !stream || !matchesHostIpcOwnerStamp(before.owner, stream.owner)
          || deps.isOwnerBoundaryPending?.()) throw createIpcError('CONNECTION_CANCELLED', 'The model picker connection ended');
        const locale = readGhostDisplayLocale(deps.readUiLocale?.());
        const clientVersion = deps.readClientVersion?.();
        if (!clientVersion) throw unsupported(entry);
        const ticket = captureModelPage(stream, document.id, document.signal, entry.channel === CANCEL_MODEL_PAGE);
        if (!ticket) return;
        const check = () => {
          ticket.signal.throwIfAborted();
          if (deps.modelConnection?.() !== stream || deps.isOwnerBoundaryPending?.() || !matchesHostIpcOwnerStamp(before.owner, deps.readOwner()))
            throw createIpcError('OWNER_CHANGED', 'The model picker account changed');
        };
        try {
          await ticket.ready;
          check();
          return await attempt(entry, args, before.owner, { ...document, signal: ticket.signal, paging: { ...ticket, locale, clientVersion } }, stream.instance);
        } finally { check(); }
      }
      const deliver = (result: unknown) => {
        if (entry.channel === 'maker:get-context-breakdown' || isSavedSettingsRead(entry.channel)) {
          document?.signal.throwIfAborted();
          const current = deps.readOwner();
          if (deps.isOwnerBoundaryPending?.() || !current.canEnterApp || !matchesHostIpcOwnerStamp(before.owner, current))
            throw createIpcError('OWNER_CHANGED', 'The active account changed; try again');
        }
        return result;
      };
      if (entry.channel === 'maker:input:move' || entry.channel === 'maker:input:merge') {
        const ownerIndex = entry.channel === 'maker:input:merge' ? 3 : 4;
        if (!before.owner.dataOwnerId || !matchesHostIpcOwnerStamp(args[ownerIndex], before.owner)) {
          throw createIpcError('OWNER_CHANGED', 'The queue belongs to a different account generation');
        }
        args = args.slice(0, ownerIndex);
      }
      const sessionAction = entry.channel === 'maker:composer-draft:mutate' || entry.channel === 'local-db:sessions:touchUserSend' || entry.channel === 'local-db:sessions:dismiss-pending-alerts';
      if (sessionAction) {
        const origin = args.at(-1);
        if (deps.isOwnerBoundaryPending?.() || !isDataOwnerPushStamp(origin) || !origin.dataOwnerId || !before.owner.canEnterApp ||
          !matchesHostIpcOwnerStamp(origin, before.owner)) throw createIpcError('OWNER_CHANGED', 'Active account changed');
        args = args.slice(0, -1);
      }
      const access = hostIpcAccessForArgs(entry, args);
      const checkDelivery = () => {
        if (entry.channel === 'maker:chat-server:hiddenGroups' &&
          (deps.isOwnerBoundaryPending?.() || !before.owner.dataOwnerId || !matchesHostIpcOwnerStamp(before.owner, deps.readOwner()))) {
          throw createIpcError('OWNER_CHANGED', 'The active account changed; try again');
        }
      };
      checkDelivery();
      if (entry.awaitsAcceptedWork === 'write') {
        const problem = checkHostIpcArgs(entry, args);
        if (problem) throw createIpcError('INVALID_PARAMS', problem);
      }
      try {
        const result = await attempt(entry, args, before.owner, document);
        if (sessionAction) {
          const current = deps.readOwner();
          if (deps.isOwnerBoundaryPending?.() || !current.canEnterApp || !matchesHostIpcOwnerStamp(before.owner, current)) throw createIpcError('OWNER_CHANGED', 'Active account changed');
        }
        return deliver(result);
      } catch (error) {
        if (!(error instanceof ReattachNeeded)) throw error;
        if (access !== 'read' || document?.pickedProject || documentPolicy.requiresDocumentLifetime(entry.channel, args)) {
          forgetFailedWrite(error);
          throw createIpcError('CONNECTION_FAILED', 'Lost the connection to the Host; try again');
        }
        const attached = await reattach();
        if (!attached) {
          throw createIpcError('CONNECTION_FAILED', 'Lost the connection to the Host; try again');
        }
        const after = deps.readOwner();
        const previousInstance = error.instance ?? before.instanceId;
        const sameAccount = after.canEnterApp && after.dataOwnerId === before.owner.dataOwnerId
          && (attached !== previousInstance || after.ownerGeneration === before.owner.ownerGeneration);
        checkDelivery();
        if (!sameAccount) throw createIpcError('OWNER_CHANGED', 'The active account changed; try again');
        try {
          return deliver(await attempt(entry, args, after, document, attached));
        } catch (retryError) {
          if (retryError instanceof ReattachNeeded) {
            throw createIpcError('CONNECTION_FAILED', 'Lost the connection to the Host; try again');
          }
          throw retryError;
        }
      } finally {
        checkDelivery();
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
        if (!isCurrent() || document?.signal.aborted) return;
        try {
          await attempt(entry, args, owner, document, instance ?? undefined,
            attemptedInstance => attemptedInstance === instanceId && isCurrent());
        } catch (error) {
          if (document?.signal.aborted) return;
          if (error instanceof ReattachNeeded && connection === connectionGeneration) forgetFailedWrite(error);
          throw error;
        }
      };
    },
    async refreshOwner() {
      const generation = connectionGeneration;
      const targetInstance = instanceId;
      while (refreshing && (refreshing.generation !== generation || refreshing.instance !== targetInstance)) {
        await refreshing.promise;
        if (connectionGeneration !== generation || instanceId !== targetInstance) return false;
      }
      return refreshOwner(targetInstance);
    },
    invalidate() {
      advanceConnection();
      manifest = null;
      mismatched.clear();
      for (const controller of waitingForAcceptedWork) controller.abort();
      waitingForAcceptedWork.clear();
    },
  };
  return proxy;
}

export const DESKTOP_MAIN_PROCESS_CHANNELS: ReadonlySet<string> = new Set([deviceLinkSettingsObservation.channel]);

type RawHandle = (channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => void;
type RawOn = (channel: string, listener: (event: IpcMainEvent, ...args: unknown[]) => void) => void;

export function registerHostIpcProxies(input: {
  readonly ipcMain: {
    removeHandler(channel: string): void;
    handle: RawHandle;
    on?: RawOn;
    removeAllListeners?: (channel: string) => void;
  };
  readonly proxy: Pick<HostIpcProxy, 'invoke' | 'captureEvent' | 'invalidate' | 'retireDocument' | 'captureWindow' | 'captureTrafficWindow' | 'captureShareGrantScope' | 'captureVaultConnection'>;
  readonly vault?: () => VaultWindow | undefined;
  readonly admit: Readonly<Record<HostIpcSenderKind, (event: IpcMainInvokeEvent | IpcMainEvent) => void>>;
  readonly entries?: readonly HostIpcEntry[];
  readonly nativeControls?: readonly HostIpcEntry[];
  readonly observeEvent?: (channel: string, event: IpcMainEvent, args: readonly unknown[]) => void;
  readonly invoke?: (event: IpcMainInvokeEvent, entry: HostIpcEntry, args: readonly unknown[], document: CallerDocument) => Promise<unknown>;
  readonly trackWebContents?: (track: (sender: IpcMainInvokeEvent['sender'], event?: IpcMainInvokeEvent) => CallerDocument) => void;
  readonly trackCaptureDocument?: (track: (event: IpcMainInvokeEvent, input: CaptureTrafficWindowInput) => CallerDocument) => void;
  readonly isFocusedSender?: (event: IpcMainInvokeEvent) => boolean;
  readonly aliases?: readonly HostIpcChannelAlias[];
  readonly openGithubSignIn?: () => boolean;
}): string[] {
  const target = input.ipcMain as typeof input.ipcMain & { __originalHandle?: RawHandle };
  const rawHandle = (target.__originalHandle ?? target.handle).bind(target);
  const entries = input.entries ?? HOST_IPC_ENTRIES;
  const focusEntry = entries.find(entry => entry.channel === HOST_IPC_FOCUS_CHANNEL);
  const outboxCommand = entries.find(entry => entry.channel === 'maker:bot-group:outbox-command');
  const marketShareGuard = createHostMarketShareProxyGuard();
  type Document = { id: string; abort: AbortController; outboxOwner?: unknown;
    focusGeneration: number; latestFocus?: AbortController; focusCommit?: Promise<unknown> };
  const documents = new WeakMap<IpcMainInvokeEvent['sender'], Document>();
  const newDocument = (): Document => {
    const time = Date.now().toString(16).padStart(12, '0');
    const random = randomUUID();
    const id = time.slice(0, 8) + '-' + time.slice(8) + '-7' + random.slice(15);
    const abort = new AbortController();
    const document: Document = { id, abort, focusGeneration: 0 };
    abort.signal.addEventListener('abort', () => retire(document), { once: true });
    return document;
  };
  function retire(closing: Document) {
    input.proxy.retireDocument?.(closing.id);
    if (focusEntry && closing.focusGeneration > 0) {
      const release = input.proxy.captureEvent(focusEntry, [null], {
        id: closing.id, signal: new AbortController().signal, focusRelease: closing.focusGeneration + 1,
      });
      void release().catch(() => undefined);
    }
    if (outboxCommand && closing.outboxOwner) {
      void input.proxy.invoke(outboxCommand, [{ action: 'release', owner: closing.outboxOwner }],
        { id: closing.id, signal: new AbortController().signal }).catch(() => undefined);
    }
  }
  function currentDocument(sender: IpcMainInvokeEvent['sender']) {
    let document = documents.get(sender);
    if (document) return document;
    document = newDocument();
    documents.set(sender, document);
    const revoke = () => {
      const closing = documents.get(sender);
      if (!closing || closing.abort.signal.aborted) return;
      closing.abort.abort(createIpcError('CONNECTION_CANCELLED', 'The window document changed'));
    };
    onceWebContentsEvent(sender, 'destroyed', () => { revoke(); documents.delete(sender); });
    onWebContentsEvent(sender, 'render-process-gone', revoke);
    onWebContentsEvent(sender, 'did-start-navigation', (details, _url, isInPlace, isMainFrame) => {
      if ((details.isMainFrame ?? isMainFrame) && !(details.isSameDocument ?? isInPlace)) revoke();
    });
    const renew = () => {
      if (documents.get(sender)?.abort.signal.aborted) documents.set(sender, newDocument());
    };
    onWebContentsEvent(sender, 'did-navigate', () => { revoke(); documents.set(sender, newDocument()); });
    onWebContentsEvent(sender, 'did-stop-loading', renew);
    return document;
  }
  for (const entry of entries) {
    if (!Object.prototype.hasOwnProperty.call(input.admit, entry.sender) || typeof input.admit[entry.sender] !== 'function') {
      throw new Error(`No sender admission for ${entry.sender}`);
    }
    if (entry.ipcKind === 'event' && typeof input.ipcMain.on !== 'function') {
      throw new Error(`ipcMain.on is required for event entry ${entry.channel}`);
    }
  }
  input.trackWebContents?.((sender, event) => {
    const document = currentDocument(sender);
    if (event && event.sender === sender) input.proxy.captureWindow?.(event, document);
    const { id, abort } = document;
    return { id, signal: abort.signal };
  });
  input.trackCaptureDocument?.((event, captureInput) => {
    const document = currentDocument(event.sender);
    input.proxy.captureTrafficWindow?.(event, document, captureInput);
    return { id: document.id, signal: document.abort.signal };
  });
  const privacyDispatch = createPrivacyDispatch();
  const registered: string[] = [];
  for (const entry of entries) {
    if (input.nativeControls?.includes(entry) || DESKTOP_MAIN_PROCESS_CHANNELS.has(entry.channel)) continue;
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
        const document = currentDocument(event.sender);
        try { input.proxy.captureWindow?.(event, document); } catch { return; }
        const { id, abort } = document;
        if (abort.signal.aborted) return;
        if (entry.channel === HOST_IPC_FOCUS_CHANNEL) {
          document.latestFocus?.abort();
          const latestFocus = document.latestFocus = new AbortController();
          const generation = ++document.focusGeneration;
          const signal = AbortSignal.any([abort.signal, latestFocus.signal]);
          const send = input.proxy.captureEvent(entry, args, { id, signal, focus: {
            generation, documentSignal: abort.signal,
            waitForCommit: () => document.focusCommit,
            withLegacyOrder: work => {
              const result = chain.then(work);
              chain = result.then(() => undefined, () => undefined);
              return result;
            },
            confirm: work => {
              if (abort.signal.aborted || generation !== document.focusGeneration) return;
              const result = work();
              document.focusCommit = result.catch(() => undefined);
              return result;
            },
          } });
          void send().catch(() => undefined);
          return;
        }
        const send = input.proxy.captureEvent(entry, args, { id, signal: abort.signal });
        chain = chain.then(send).catch(() => undefined);
      });
      registered.push(entry.channel);
      continue;
    }
    input.ipcMain.removeHandler(entry.channel);
    const handle = async (event: IpcMainInvokeEvent, ...args: unknown[]) => {
      admit(event);
      if (entry.channel === 'maker:schedule:feishu-delivery' && (args[1] !== undefined || args.length > 2)) {
        throw createIpcError('INVALID_PARAMS', 'Delivery confirmation is unavailable in Host client mode');
      }
      if ((entry.channel === 'ghosts:install-github-release' || entry.channel === 'ghosts:github-release') && args[0] === 'sign-in') {
        return input.openGithubSignIn ? input.openGithubSignIn() : false;
      }
      const current = currentDocument(event.sender);
      input.proxy.captureWindow?.(event, current, entry.channel === 'setup-migration:first-run-guide');
      if (entry === outboxCommand) {
        const command = args[0] as { action?: unknown; owner?: unknown } | undefined;
        if (command?.action === 'claim') current.outboxOwner = command.owner;
      }
      const document = { id: current.id, signal: current.abort.signal };
      if (entry.channel === 'safe-storage-store' || entry.channel === 'safe-storage-remove') {
        return invokeVaultWindow(input.vault?.(), event, document, input.proxy.captureVaultConnection?.(),
          entry.channel, args, intent => input.proxy.invoke(entry, [intent], document));
      }
      if (entry.channel === 'cindy-files:open') {
        return invokeCindyFileWindow(event, document, args, input.proxy.captureShareGrantScope?.(document.signal),
          ticket => input.proxy.invoke(entry, [{ ticket }], document));
      }
      if (entry.channel === 'ghosts:library-pick-location') {
        return invokeHostLibraryPickWindow(event, document, args, input.proxy.captureShareGrantScope?.(document.signal),
          (ghostId, ticket) => input.proxy.invoke(entry, [ghostId, { ticket }], document));
      }
      if (entry.channel === 'setup-migration:first-run-guide' || entry.channel === 'setup-migration:preview') {
        return invokeSetupWindow(event, document, entry.channel, args, body => input.proxy.invoke(entry, [body], document));
      }
      if (entry.channel.startsWith('maker:provider:oauth:')) {
        return invokeProviderOAuth(event, document, entry.channel, args, (key, body) =>
          input.proxy.invoke(findHostIpcEntry(key, entries)!, [body], document));
      }
      if (entry.channel === 'maker:provider:import:file' || entry.channel === 'maker:provider:import:confirm') {
        return invokeProviderImport(event, document, entry.channel, args, body => input.proxy.invoke(entry, [body], document));
      }
      if (entry.channel === 'ghosts:card:action') {
        return invokeCardActionWithMailPicker(event, document, args, body => input.proxy.invoke(entry, [body], document));
      }
      if (entry.channel === 'plugin-market:pick-local-source') {
        return invokeMarketSourcePickWindow(event, document, args, selection => input.proxy.invoke(entry, [selection], document));
      }
      if (isSessionShareWindowChannel(entry.channel)) {
        return invokeSessionShareImport(event, document, entry.channel, args, body => input.proxy.invoke(entry, [body], document));
      }
      if (entry.channel === 'maker:scan-at-resources' && args.length === 3 && typeof args[2] === 'string') {
        return withAtResourceRequest(current, args[2], signal => {
          const caller = signal ? { ...document, signal: AbortSignal.any([signal, document.signal]) } : document;
          const params = args.slice(0, 2);
          return input.invoke ? input.invoke(event, entry, params, caller) : input.proxy.invoke(entry, params, caller);
        });
      }
      const dispatch = () =>
        input.invoke ? input.invoke(event, entry, args, document) : input.proxy.invoke(entry, args, document);
      if (entry.channel === 'maker:provider:import:preview' ||
          entry.channel === 'maker:provider:import:cancel' ||
          entry.channel === 'maker:provider:import:local-edit') {
        return observeProviderImportChannel(
          document,
          entry.channel,
          args,
          () => privacyDispatch(entry.channel, args, dispatch),
        );
      }
      if (isMarketShareGuardedChannel(entry.channel)) {
        return marketShareGuard.invoke({
          channel: entry.channel,
          event,
          args,
          documentId: document.id,
          documentSignal: document.signal,
          captureScope: input.proxy.captureShareGrantScope,
          isFocusedSender: input.isFocusedSender,
          dispatch,
        });
      }
      return privacyDispatch(entry.channel, args, dispatch);
    };
    rawHandle(entry.channel, handle);
    registered.push(entry.channel);
    for (const alias of input.aliases ?? []) {
      if (alias.entry !== entry.channel) continue;
      input.ipcMain.removeHandler(alias.channel);
      rawHandle(alias.channel, async (event, ...args) => {
        admit(event);
        if (alias.invoke) {
          const current = currentDocument(event.sender);
          input.proxy.captureWindow?.(event, current);
          const handled = alias.invoke(event, args, { id: current.id, signal: current.abort.signal });
          if (handled) return handled;
        }
        return handle(event, ...alias.map(args));
      });
      registered.push(alias.channel);
    }
  }
  return registered;
}

export interface HostIpcChannelAlias {
  readonly channel: string;
  readonly entry: string;
  readonly map: (args: readonly unknown[]) => unknown[];
  readonly invoke?: (event: IpcMainInvokeEvent, args: readonly unknown[], document: { id: string; signal: AbortSignal }) => Promise<unknown> | undefined;
}

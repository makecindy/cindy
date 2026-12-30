import { mp4Metadata, readMovieMetadata } from '@cindy/im/media';
import { runOutsideDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import { runOutsideTaskActionContext } from '../../maker-ipc/taskActionAuthorization.js';
import type { DomesticWechatPorts } from '../domesticImOperationsCore.js';
import { captureWechatSettings, readWechatChannelSettings, resetWechatWorkingDir, writeWechatCompanionBinding, writeWechatLongTaskProcessingNotice, writeWechatSyncDesktopReplies, writeWechatWorkingDir } from './channelSettings.js';
import type { DomesticImScope } from '../domesticImOwnershipCore.js';
import { retainStagedBlobHash } from '../../cindy-media/blobIngestGate.js';
import { wechatActivateBindingEpoch, wechatCloseBindingEpoch, wechatCommitPollBatch, wechatStopAll, wechatUnbindCleanup } from '../../localDb/worker/opHandlers/wechatTx.js';
import { getCurrentDbClientSnapshot } from '../../localDb/client/current.js';
import { isDbTransportOutcomeUnknown } from '../../localDb/client/DbTransport.js';
import { findImQuestionReply } from '../shared/questionPresentation';
import { attributeImQuestion } from '../shared/interactionCardModel';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import {
  BaseIM,
  buildInboundMessageFacts,
  type IMCardActionEvent,
  type IMHost,
  type IMMessageEvent,
  type IMStatus,
  type RichChannelIM,
  type SendFileResult,
  type StreamingTextHandle,
} from '@cindy/im';
import {
  asWechatIlinkError,
  chunkWechatText,
  filterWechatMarkdown,
  type WechatUploadRequest,
  WechatIlinkError,
  type WechatAuthorizationEvent,
  type WechatCredentials,
  type WechatInboundMessage,
  type WechatTransport,
} from '@cindy/wechat-ilink';
import type { InteractionDecision, InteractionRequest } from '@cindy/maker-core';
import type { TextInteractionOptions } from '../shared/textInteractionSettlement';
import type { MigratedDecisionResolver, PlanDecisionSource } from '../../maker-ipc/sessionExecutionActions';
import { interactionChoiceReceivedText, permissionOutcomeText } from '../shared/permissionPresentation';

import { autoReviewUnavailablePromptLine, permissionOperationPreview, permissionPromptDescription } from '../shared/autoReviewUnavailablePrompt';
import { buildImReplyContextBlock } from '../shared/replyContext';
import { receivedHistoryScope, recordReceivedImageMessage } from '../shared/receivedImageHistory';
import { captureImContext } from '../../../shared/imMessageSource';
import type { ImSessionRepo } from '../shared/sessionRepo';
import type { ImOrchestratorConfig } from '../shared/types';
import type { ImFinalOutput } from '@cindy/im';
import type { ImTurnRunner } from '../shared/turnRunner';
import { PluginEngineUnsupportedError } from '../../maker-host/engineKind';
import {
  createWechatTurnPermissionPolicy,
  WECHAT_INTERACTION_CONFIRM_TIMEOUT_MS,
  WECHAT_TURN_PERMISSION_POLICY_UNSUPPORTED,
} from './permissionPolicy';
import {
  permissionModeCommandContext,
  renderTextPermissionModePicker,
  renderTextPermissionModeResult,
  resolvePermissionMode,
} from '../shared/permissionModeControl';
import { getImLocale, imText } from '../shared/imText.js';
import { isLocalePreference, modernLocaleOf } from '../../../shared/locale.js';
import { localizedReplyWords, matchesReplyWord, type ReplyWords } from '../shared/replyWords';
import { ui } from './uiText';
import { runWechatWrite, countQueuedWechatTasks, WechatTaskStore, type WechatActiveBinding, type WechatTask } from './taskStore';
import type { WechatExpiryHistoryRow } from '../../localDb/client/tx/types';
import {
  WECHAT_OUTBOX_AGE_LIMIT_MS,
  WECHAT_OUTBOX_ATTEMPT_LIMIT,
} from '../../localDb/client/tx/types';
import type { DbClient } from '../../localDb/client/DbClient';
import type { createWechatMediaStaging, WechatTaskAttachment } from './mediaStagingCore.js';

type Media = ReturnType<typeof createWechatMediaStaging>;

const CREDENTIAL_PREFIX = 'wechat_credentials_';
const DATA_KEY_NAME = 'wechat_data_key_v1';
const DELAYED_REPLY_NOTICE_AFTER_MS = 30 * 60_000;
const AUTH_BASE_URL = 'https://ilinkai.weixin.qq.com';
const EMPTY_POLL_DELAY_MS = 100;
const IDLE_PUMP_DELAY_MS = 200;
const EXPIRY_RECOUNT_ATTEMPTS = 3;
const OUTBOX_ATTEMPTS_PER_ROUND = 3;
const BLOCKING_OUTBOX_ATTEMPT_LIMIT = 2 * OUTBOX_ATTEMPTS_PER_ROUND;
const LINK_FAILURE_CODES: ReadonlySet<string> = new Set(['HTTP_ERROR', 'NETWORK_ERROR', 'TIMEOUT']);
const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const;

export type WechatBotPhase =
  | 'disconnected'
  | 'authorizing'
  | 'waiting_confirmation'
  | 'connected'
  | 'reconnecting'
  | 'needs_reauth'
  | 'disabled_by_policy'
  | 'error';

export interface WechatBotState {
  phase: WechatBotPhase;
  bound: boolean;
  connectedAt?: number;
  lastInboundAt?: number;
  queuedTasks: number;
  errorCode?: string;
}

interface StoredWechatCredentials {
  botToken: string;
  ilinkBotId: string;
  userId: string;
  baseUrl: string;
  boundAt: number;
  bindingEpoch: string;
}

interface WechatTaskPayload {
  text: string;
  platformMessageId?: string;
  replyContext?: string;
  attachments: WechatTaskAttachment[];
  unsupportedMedia: string[];
}

interface ActiveTask {
  task: WechatTask;
  routeSessionId?: string;
  terminalCommitted: boolean;
}

function isMissingWechatReceipt(error: unknown): error is WechatIlinkError {
  return error instanceof WechatIlinkError && ['TIMEOUT', 'NETWORK_ERROR', 'BAD_RESPONSE', 'ABORTED'].includes(error.code);
}

function activePeerIdForSession<
  T extends { routeSessionId?: string; task: { sessionId: string } },
>(activeTasks: ReadonlyMap<string, T>, sessionId: string | undefined): string | null {
  if (!sessionId) return null;
  const peers = [...activeTasks.entries()]
    .filter(([, active]) => (active.routeSessionId ?? active.task.sessionId) === sessionId)
    .map(([peerId]) => peerId);
  return peers.length === 1 ? peers[0]! : null;
}

interface PendingWechatInteraction {
  request: InteractionRequest;
  words: ReplyWords;
  resolve: MigratedDecisionResolver;
  timer: NodeJS.Timeout;
}

interface TurnRuntime {
  publishExpiry(rows: WechatExpiryHistoryRow[]): void;
  runner: ImTurnRunner;
  repo: ImSessionRepo;
  config: ImOrchestratorConfig;
  resetSessionToDefaults(
    sessionId: string,
    config: ImOrchestratorConfig,
    prepared: Awaited<ReturnType<ImSessionRepo['prepareNewSession']>>,
  ): Promise<void>;
}

async function removeBindingFiles(media: Media, paths: readonly string[], scope?: DomesticImScope, ownerRoot?: string): Promise<void> {
  if (!scope) return media.removeReleasedWechatFiles(paths);
  scope.assertCurrent();
  if (!paths.length) return;
  if (!ownerRoot || !path.isAbsolute(ownerRoot)) throw new Error('WECHAT_ATTACHMENT_ROOT_UNAVAILABLE');
  const root = path.join(ownerRoot, 'im-attachments', 'wechat', 'sessions');
  const physicalOwner = await fs.realpath(ownerRoot);
  scope.assertCurrent();
  for (const candidate of paths) {
    const resolved = path.resolve(candidate);
    if (!resolved.startsWith(root + path.sep)) continue;
    const parent = path.dirname(resolved);
    try {
      const physicalParent = await fs.realpath(parent);
      scope.assertCurrent();
      if (physicalParent !== path.join(physicalOwner, path.relative(ownerRoot, parent))) continue;
      await fs.unlink(path.join(physicalParent, path.basename(resolved)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    scope.assertCurrent();
  }
}

function mayContinue(scope?: DomesticImScope, committed?: () => void) {
  committed?.();
  try { scope?.assertCurrent(); return true; }
  catch (error) {
    if (!committed) throw error;
    committed();
    return false;
  }
}

function isScopeCurrent(scope?: DomesticImScope): boolean {
  try {
    scope?.assertCurrent();
    return true;
  } catch {
    return false;
  }
}

export interface WechatIMDeps {
  host: IMHost;
  instanceScope?: DomesticImScope & { assertDeliveryCurrent?(): void };
  getDbClient(): DbClient;
  createTransport(args: {
    credentials: StoredWechatCredentials | null;
    onAuthorizationEvent?: (event: WechatAuthorizationEvent) => void;
  }): WechatTransport;
  openAuthorizationUrl(url: string): Promise<void>;
  captureAccountGeneration(): number | null;
  isAccountGenerationCurrent(generation: number): boolean;
  isCompatibilityDisabled(): boolean;
  processingNoticesEnabled?: () => boolean;
  now?: () => number;
}

export class WechatIM extends BaseIM implements RichChannelIM {
  readonly #deps: WechatIMDeps;
  readonly #instance?: DomesticImScope;
  readonly #statusHandlers = new Set<(status: IMStatus) => void>();
  readonly #messageHandlers = new Set<(event: IMMessageEvent) => void>();
  readonly #activeTasks = new Map<string, ActiveTask>();
  readonly #receiptWarningAt = new Map<string, number>();
  readonly #pendingInteractions = new Map<string, PendingWechatInteraction>();
  #state: Omit<WechatBotState, 'bound'> = { phase: 'disconnected', queuedTasks: 0 };
  #deferredPollState: { epoch: object; phase: WechatBotPhase; errorCode?: string } | null = null;
  #hasBinding = false;
  #store: WechatTaskStore | null = null;
  #turnRuntime: TurnRuntime | null = null;
  #epoch: {
    binding: WechatActiveBinding;
    credentials: StoredWechatCredentials;
    transport: WechatTransport;
    abort: AbortController;
    signal: AbortSignal;
    drain: Promise<void>;
    scope?: DomesticImScope;
    generation: number;
    releaseLeaseListener?: () => void;
  } | null = null;
  #authorizationAbort: AbortController | null = null;
  #authorizationScope?: DomesticImScope;
  #nextExpiryCheckAt = 0;
  #recountAttempts = 0;
  #receiveLinkDown = false;
  #sendLinkDown = false;
  #recountFailures = new WeakMap<AbortSignal, number>();
  #outboxFlushes = new WeakMap<AbortSignal, { promise: Promise<void>; rerun: boolean }>();
  #pollBarrier: Promise<void> = Promise.resolve();
  #compatibilityDisabled = false;
  #compatibilityRevision = 0;
  #lifecycleBarrier: Promise<void> = Promise.resolve();

  constructor(deps: WechatIMDeps, private readonly media: Media) {
    super('wechat', deps.host);
    const original = deps.instanceScope;
    this.#deps = deps;
    if (original) {
      original.assertCurrent();
      if (original.platform !== 'wechat' || !original.owner) throw new Error('WECHAT_ACCOUNT_SCOPE_CLOSED');
      const client = deps.getDbClient();
      const snapshot = getCurrentDbClientSnapshot();
      const clientEpoch = snapshot?.clientEpoch;
      const generation = deps.captureAccountGeneration();
      const checkIdentity = () => {
        if (original.signal.aborted || generation === null || !deps.isAccountGenerationCurrent(generation)
          || deps.getDbClient() !== client || snapshot !== getCurrentDbClientSnapshot()
          || snapshot?.clientEpoch !== clientEpoch || (snapshot && snapshot.client !== client)) throw new Error('WECHAT_ACCOUNT_SCOPE_CLOSED');
      };
      checkIdentity();
      this.#instance = {
        ...original,
        assertCurrent() { checkIdentity(); original.assertCurrent(); },
        assertDelivery() {
          checkIdentity();
          if (typeof original.assertDeliveryCurrent === 'function') original.assertDeliveryCurrent();
          else (original.assertDelivery ?? original.assertCurrent).call(original);
        },
      };
      this.#deps = { ...deps, getDbClient: () => { checkIdentity(); return client; } };
    }
    this.#compatibilityDisabled = deps.isCompatibilityDisabled();
  }

  operationScope(request?: DomesticImScope): DomesticImScope | undefined {
    const instance = this.#instance;
    if (!instance) return request;
    if (!request) return instance;
    if (request.owner !== instance.owner || request.platform !== 'wechat') throw new Error('WECHAT_ACCOUNT_SCOPE_CLOSED');
    return {
      ...request,
      signal: AbortSignal.any([instance.signal, request.signal]),
      assertCurrent() { instance.assertCurrent(); request.assertCurrent(); },
      assertDelivery() { instance.assertDelivery!(); (request.assertDelivery ?? request.assertCurrent).call(request); },
      forBot: id => this.operationScope(request.forBot(id))!,
    };
  }

  #newStore(db: DbClient, key: Uint8Array) {
    const instance = this.#instance;
    return new WechatTaskStore(db, key, instance?.assertCurrent, () => this.#epoch?.signal.throwIfAborted());
  }

  resetWorkingDirectory<T>(update: () => T) { return this.#queueLifecycle(async () => update()); }

  attachTurnRuntime(runtime: TurnRuntime): void {
    if (this.#turnRuntime) throw new Error('WeChat turn runtime already attached.');
    this.#turnRuntime = runtime;
  }

  getState(): WechatBotState {
    return { ...this.#state, bound: this.#hasBinding };
  }

  isOwner(userId: string): boolean {
    return !!this.#epoch && this.#epoch.credentials.userId === userId;
  }

  updateCompanionBinding(update: () => void, options: { cancelPendingIf?: () => boolean; scope?: DomesticImScope; committed?: () => void } = {}): Promise<void> {
    return this.#queueLifecycle(async () => {
      const scope = this.operationScope(options.scope);
      scope?.assertCurrent();
      const cancelPending = options.cancelPendingIf?.() ?? false;
      if (options.cancelPendingIf && !cancelPending) return;
      if (cancelPending) this.cancelAuthorization();
      if (!cancelPending && (this.#authorizationAbort || this.#activeTasks.size || this.#pendingInteractions.size)) {
        throw new Error('WECHAT_CONNECTION_BUSY');
      }
      const epoch = this.#epoch;
      const generation = this.#deps.captureAccountGeneration();
      const db = this.#deps.getDbClient();
      const binding = epoch?.binding ?? await this.#readActiveBindingWithoutKey(db);
      if (!cancelPending && binding && await countQueuedWechatTasks(db, binding.bindingEpoch)) {
        throw new Error('WECHAT_CONNECTION_BUSY');
      }
      if (!cancelPending && this.#activeTasks.size) throw new Error('WECHAT_CONNECTION_BUSY');
      const revision = this.#compatibilityRevision;
      await this.#stopEpoch(scope);
      scope?.assertCurrent();
      let updated = false;
      try {
        if (cancelPending) {
          if (!options.cancelPendingIf?.()) throw new Error('WECHAT_BINDING_CHANGED');
          if (binding) {
            const stop = {
              expiryNotice: imText('imBot.text.wechat.reply.queueExpired'),
              bindingEpoch: binding.bindingEpoch, now: this.#now(),
              errorCode: 'COMPANION_DELETED', cancelPending: true,
            };
            const stopped = scope
              ? runWechatWrite(db, scope.assertCurrent, handle => wechatStopAll(handle, stop), binding.bindingEpoch)
              : await db.tx('wechatStopAll', stop);
            scope?.assertCurrent();
            this.#publishExpiryHistory(stopped?.history, generation);
            const released = await db.query<{ absPath: string }>(
              `SELECT abs_path AS absPath FROM wechat_file_attachments
               WHERE binding_epoch = ? AND status = 'released'`,
              [binding.bindingEpoch],
            );
            scope?.assertCurrent();
            await this.media.removeReleasedWechatFiles(released.map(({ absPath }) => absPath));
          }
        }
        if (!cancelPending && binding && await countQueuedWechatTasks(db, binding.bindingEpoch)) {
          throw new Error('WECHAT_CONNECTION_BUSY');
        }
        scope?.assertCurrent();
        await this.#turnRuntime?.runner.disposeAllSessions();
        scope?.assertCurrent();
        if (cancelPending && !options.cancelPendingIf?.()) throw new Error('WECHAT_BINDING_CHANGED');
        update();
        updated = true;
      } finally {
        if ((!cancelPending || updated) && epoch && this.#isCompatibilityRevisionAllowed(revision)) {
          if (updated && !mayContinue(scope, options.committed)) {
            this.#setState({ phase: 'disconnected', queuedTasks: 0 });
            return;
          }
          const binding = await this.#requireStore().getActiveBinding();
          if (this.#instance && binding && binding.bindingEpoch !== epoch.binding.bindingEpoch) {
            throw new Error('WECHAT_BINDING_EPOCH_STALE');
          }
          if (binding && (!updated || mayContinue(scope, options.committed))) {
            try { await this.#startEpoch(binding, epoch.credentials, revision, scope ?? epoch.scope); }
            catch (error) { if (!updated || mayContinue(scope, options.committed)) throw error; }
          }
        }
      }
    });
  }

  async init(): Promise<void> {
    await this.setCompatibilityDisabled(this.#deps.isCompatibilityDisabled());
    const revision = this.#compatibilityRevision;
    await this.#queueLifecycle(async () => {
      if (this.#store && !this.#compatibilityDisabled) return;
      await this.#resumeStoredBinding(revision);
    });
  }

  setCompatibilityDisabled(disabled: boolean): Promise<void> {
    if (disabled === this.#compatibilityDisabled) return this.#lifecycleBarrier;
    this.#compatibilityDisabled = disabled;
    const revision = ++this.#compatibilityRevision;
    if (disabled) {
      this.cancelAuthorization();
      this.#epoch?.abort.abort();
      this.#setState({
        phase: 'disabled_by_policy',
        queuedTasks: this.#state.queuedTasks,
      });
    }
    return this.#queueLifecycle(() => this.#applyCompatibilityDisabled(disabled, revision));
  }

  async #applyCompatibilityDisabled(disabled: boolean, revision: number): Promise<void> {
    if (revision !== this.#compatibilityRevision || disabled !== this.#compatibilityDisabled) return;
    if (disabled) {
      const stopped = this.#stopEpoch();
      this.#setState({
        phase: 'disabled_by_policy',
        queuedTasks: this.#state.queuedTasks,
      });
      await stopped;
      return;
    }
    if (!this.#hasBinding) {
      this.#setState({ phase: 'disconnected', queuedTasks: 0 });
      return;
    }
    await this.#resumeStoredBinding(revision);
  }

  async #resumeStoredBinding(revision: number): Promise<void> {
    const generation = this.#deps.captureAccountGeneration();
    this.#instance?.assertCurrent();
    const active = await this.#readActiveBindingWithoutKey();
    this.#instance?.assertCurrent();
    if (!this.#isCompatibilityRevisionCurrent(revision)) return;
    if (!active) {
      this.#hasBinding = false;
      this.#setState({
        phase: this.#compatibilityDisabled ? 'disabled_by_policy' : 'disconnected',
        queuedTasks: 0,
      });
      return;
    }
    this.#hasBinding = true;
    if (this.#compatibilityDisabled) {
      this.#setState({ phase: 'disabled_by_policy', queuedTasks: 0 });
      return;
    }
    const key = this.#readDataKey();
    const credentials = this.#readCredentials(active.bindingEpoch);
    if (!key || !credentials) {
      this.#setState({
        phase: 'needs_reauth',
        queuedTasks: 0,
        errorCode: 'credentials_missing',
      });
      return;
    }
    if (!this.#store) {
      const store = this.#newStore(this.#deps.getDbClient(), key);
      const stopped = await store.stopAll({
        expiryNotice: imText('imBot.text.wechat.reply.queueExpired'),
        bindingEpoch: active.bindingEpoch,
        now: this.#now(),
        errorCode: 'PROCESS_RESTARTED',
      }).catch(error => { store.destroy(); throw error; });
      this.#store = store;
      this.#instance?.assertCurrent();
      this.#publishExpiryHistory(stopped?.history, generation);
    }
    if (!this.#isCompatibilityRevisionAllowed(revision)) return;
    await this.#stopEpoch();
    if (!this.#isCompatibilityRevisionAllowed(revision)) return;
    await this.#startEpoch(active, credentials, revision);
  }

  dispose(): Promise<void> {
    this.cancelAuthorization();
    return this.#queueLifecycle(async () => {
      try { await this.#stopEpoch(); }
      finally {
        this.#store?.destroy();
        this.#store = null;
        this.#activeTasks.clear();
        this.#hasBinding = false;
        this.#setState({ phase: 'disconnected', queuedTasks: 0 });
      }
    });
  }

  registerIpc(): void {
  }

  async authorize(signal?: AbortSignal, request?: { scope: DomesticImScope; ownerRoot?: string; openUrl(url: string): Promise<void> }): Promise<{ started: true }> {
    const scope = this.operationScope(request?.scope);
    scope?.assertCurrent();
    const openUrl = (url: string) => request ? request.openUrl(url) : this.#deps.openAuthorizationUrl(url);
    if (scope) signal = signal ? AbortSignal.any([signal, scope.signal]) : scope.signal;
    signal?.throwIfAborted();
    if (this.#deps.isCompatibilityDisabled() && !this.#compatibilityDisabled) {
      await this.setCompatibilityDisabled(true);
    }
    if (this.#compatibilityDisabled) {
      this.#setState({
        phase: 'disabled_by_policy',
        queuedTasks: this.#state.queuedTasks,
      });
      throw new Error('WECHAT_DISABLED_BY_POLICY');
    }
    const compatibilityRevision = this.#compatibilityRevision;
    if (!this.host.secrets.isAvailable()) {
      throw new Error('WECHAT_SAFE_STORAGE_UNAVAILABLE');
    }
    const generation = this.#deps.captureAccountGeneration();
    if (generation === null) throw new Error('WECHAT_ACCOUNT_SCOPE_CLOSED');
    scope?.assertCurrent();
    this.#authorizationScope = undefined;
    this.#authorizationAbort?.abort();
    this.#authorizationAbort = null;
    const abort = new AbortController();
    this.#authorizationAbort = abort;
    this.#authorizationScope = scope;
    const cancelOwn = () => { if (this.#authorizationAbort === abort) this.cancelAuthorization(); };
    signal?.addEventListener('abort', cancelOwn, { once: true });
    if (signal?.aborted) { cancelOwn(); signal.throwIfAborted(); }
    this.#setState({ ...this.#state, phase: 'authorizing', errorCode: undefined });
    const transport = this.#deps.createTransport({
      credentials: null,
      onAuthorizationEvent: (event) => {
        if (
          this.#authorizationAbort !== abort ||
          !this.#isCompatibilityRevisionAllowed(compatibilityRevision)
        ) {
          return;
        }
        try { scope?.assertCurrent(); } catch { return; }
        if (event.status === 'waiting' || event.status === 'scanned') {
          this.#setState({ ...this.#state, phase: 'waiting_confirmation' });
        } else if (event.status === 'qr-refreshed') {
          void openUrl(event.challenge.qrCodeUrl).catch(() => cancelOwn());
        }
      },
    });

    void (async () => {
      try {
        scope?.assertCurrent();
        const challenge = await transport.beginAuthorization(abort.signal);
        if (
          this.#authorizationAbort !== abort ||
          !this.#isGenerationCurrent(generation) ||
          !this.#isCompatibilityRevisionAllowed(compatibilityRevision)
        ) {
          return;
        }
        scope?.assertCurrent();
        this.#setState({ ...this.#state, phase: 'waiting_confirmation' });
        await openUrl(challenge.qrCodeUrl);
        scope?.assertCurrent();
        const credentials = await transport.waitAuthorization(challenge, abort.signal);
        if (
          this.#authorizationAbort !== abort ||
          !this.#isGenerationCurrent(generation) ||
          !this.#isCompatibilityRevisionAllowed(compatibilityRevision)
        ) {
          return;
        }
        scope?.assertCurrent();
        await this.#queueLifecycle(() =>
          this.#activateAuthorizedCredentials(credentials, generation, compatibilityRevision, scope?.forBot(credentials.botId), request?.ownerRoot),
        );
      } catch (error) {
        try { scope?.assertCurrent(); } catch { return; }
        const safe = asWechatIlinkError(error);
        if (
          safe.code !== 'ABORTED' &&
          this.#isGenerationCurrent(generation) &&
          this.#isCompatibilityRevisionAllowed(compatibilityRevision)
        ) {
          this.#setState({
            ...this.#state,
            phase: safe.code === 'AUTH_REPLACED' ? 'needs_reauth' : 'error',
            errorCode: safe.code.toLowerCase(),
          });
        }
      } finally {
        signal?.removeEventListener('abort', cancelOwn);
        if (this.#authorizationAbort === abort) {
          this.#authorizationAbort = null;
          this.#authorizationScope = undefined;
        }
      }
    })();
    return { started: true };
  }

  cancelAuthorization(request?: DomesticImScope): void {
    request?.assertCurrent();
    const original = this.#authorizationScope;
    if (request && original && (original.owner !== request.owner || original.bot !== request.bot)) return;
    this.#authorizationScope = undefined;
    this.#authorizationAbort?.abort();
    this.#authorizationAbort = null;
    if (this.#state.phase === 'authorizing' || this.#state.phase === 'waiting_confirmation') {
      const deferred = this.#epoch && this.#deferredPollState?.epoch === this.#epoch ? this.#deferredPollState : null;
      this.#deferredPollState = null;
      const next = deferred
        ? { ...this.#state, phase: deferred.phase, errorCode: deferred.errorCode }
        : { ...this.#state, phase: authorizationCancelPhase(Boolean(this.#epoch), this.#hasBinding) };
      try {
        if (request) {
          request.assertCurrent();
          this.#instance?.assertCurrent();
        } else {
          (this.#instance ?? original)?.assertCurrent();
        }
      } catch {
        this.#state = next;
        return;
      }
      this.#setState(next);
    }
  }

  unbind(scope?: DomesticImScope, ownerRoot?: string, committed?: () => void): Promise<void> {
    scope = this.operationScope(scope);
    scope?.assertCurrent();
    this.cancelAuthorization(scope);
    return this.#queueLifecycle(() => this.#unbind(scope, ownerRoot, committed));
  }

  async #unbind(scope?: DomesticImScope, ownerRoot?: string, committed?: () => void): Promise<void> {
    scope?.assertCurrent();
    const active = this.#epoch?.binding ?? (await this.#readActiveBindingWithoutKey());
    scope?.assertCurrent();
    if (!active) {
      this.#setState({
        phase: this.#compatibilityDisabled ? 'disabled_by_policy' : 'disconnected',
        queuedTasks: 0,
      });
      return;
    }
    const key = this.#readDataKey();
    if (!key) throw new Error('WECHAT_DATA_KEY_UNAVAILABLE');
    const store = this.#store ?? this.#newStore(this.#deps.getDbClient(), key);
    await this.#stopEpoch(scope);
    const cleanup = await this.#releaseBinding(store, active.bindingEpoch, scope);
    if (mayContinue(scope, committed)) {
      try { await removeBindingFiles(this.media, cleanup.filePaths, scope, ownerRoot); }
      catch (error) { if (mayContinue(scope, committed)) throw error; }
    }
    if (mayContinue(scope, committed)) this.host.secrets.remove(`${CREDENTIAL_PREFIX}${active.bindingEpoch}`);
    if (mayContinue(scope, committed)) this.host.secrets.remove(DATA_KEY_NAME);
    committed?.();
    store.destroy();
    this.#store = null;
    this.#hasBinding = false;
    this.#setState({
      phase: this.#compatibilityDisabled ? 'disabled_by_policy' : 'disconnected',
      queuedTasks: 0,
    });
  }

  onMessage(handler: (event: IMMessageEvent) => void): () => void {
    this.#messageHandlers.add(handler);
    return () => this.#messageHandlers.delete(handler);
  }

  onStatusChange(handler: (status: IMStatus) => void): () => void {
    this.#statusHandlers.add(handler);
    return () => this.#statusHandlers.delete(handler);
  }

  onCardAction(handler: (event: IMCardActionEvent) => void): () => void {
    void handler;
    return () => undefined;
  }

  getStatus(): IMStatus {
    if (this.#state.phase === 'connected') {
      return { kind: 'connected', appId: this.#epoch?.credentials.ilinkBotId ?? 'wechat' };
    }
    if (
      this.#state.phase === 'authorizing' ||
      this.#state.phase === 'waiting_confirmation' ||
      this.#state.phase === 'reconnecting'
    ) {
      return { kind: 'connecting' };
    }
    if (this.#state.phase === 'error' || this.#state.phase === 'needs_reauth') {
      return { kind: 'error', reason: this.#state.errorCode ?? 'wechat_error' };
    }
    return { kind: 'idle' };
  }

  async sendText(
    userId: string,
    text: string,
    opts?: NonNullable<Parameters<RichChannelIM['sendText']>[2]> & { assertCurrent?: () => void },
  ): Promise<{ messageId: string }> {
    const active = this.#activeTasks.get(userId);
    const epoch = this.#epoch;
    if (!epoch || this.#compatibilityDisabled || epoch.signal.aborted) {
      throw new Error('WECHAT_NO_ACTIVE_CONTEXT');
    }
    const contextToken =
      active?.task.contextToken ??
      (
        await this.#requireStore().getLatestPeerContext({
          bindingEpoch: epoch.binding.bindingEpoch,
          peerId: userId,
        })
      )?.contextToken;
    if (!contextToken) throw new Error('WECHAT_PEER_NOT_KNOWN');
    epoch.scope?.assertCurrent();
    opts?.assertCurrent?.();
    if (this.#compatibilityDisabled || epoch.signal.aborted) throw new Error('WECHAT_NO_ACTIVE_CONTEXT');
    const clientId = randomUUID();
    try {
      await epoch.transport.sendMessage(
        {
          peerId: userId,
          text,
          contextToken,
          clientId,
        },
        epoch.signal,
      );
    } catch (error) {
      if (!isMissingWechatReceipt(error)) throw error;
      this.#warnMissingReceipt('sendText', error.code);
      throw Object.assign(new Error('WeChat delivery could not be confirmed.'), { code: 'DELIVERY_UNKNOWN' });
    }
    return { messageId: clientId };
  }

  async getMostRecentPeerId(): Promise<string | null> {
    const epoch = this.#epoch;
    if (!epoch || this.#compatibilityDisabled || epoch.signal.aborted) return null;
    return this.#requireStore().getMostRecentPeer(epoch.binding.bindingEpoch);
  }

  async getOwnerDeliveryTarget(): Promise<{
    receiver: string; bindingEpoch: string; isCurrent: () => boolean;
  } | null> {
    const epoch = this.#epoch;
    const isCurrent = () => !!epoch && this.#epoch === epoch
      && !this.#compatibilityDisabled && !epoch.signal.aborted
      && this.#state.phase === 'connected';
    if (!epoch || !isCurrent() || !epoch.credentials.userId) return null;
    const receiver = epoch.credentials.userId;
    const context = await this.#requireStore().getLatestPeerContext({
      bindingEpoch: epoch.binding.bindingEpoch, peerId: receiver,
    }).catch(error => {
      if (!isCurrent()) return null;
      throw error;
    });
    if (!isCurrent() || !context?.contextToken) return null;
    return { receiver, bindingEpoch: epoch.binding.bindingEpoch, isCurrent };
  }

  getActivePeerIdForSession(sessionId: string | undefined): string | null {
    return activePeerIdForSession(this.#activeTasks, sessionId);
  }

  async handleTextInteraction(
    userId: string,
    request: InteractionRequest,
    options?: TextInteractionOptions,
  ): Promise<InteractionDecision> {
    const shared = options?.sharedPermission;
    if (shared?.decision) return shared.result;
    if (request.kind === 'permission'
      && this.#turnRuntime?.runner.companionBotIdFor?.(this.#epoch?.credentials.ilinkBotId ?? '')
      && !this.isOwner(userId)) {
      return shared ? shared.result
        : defaultWechatInteractionDecision(request, 'desktop_confirmation_not_installed');
    }
    const previous = this.#pendingInteractions.get(userId);
    if (previous) {
      clearTimeout(previous.timer);
      previous.resolve(defaultWechatInteractionDecision(previous.request, 'replaced_by_new_request'));
    }

    let resolvePending!: (decision: InteractionDecision) => void;
    const result = new Promise<InteractionDecision>((resolve) => {
      resolvePending = resolve;
    });
    const withSource = (decision: InteractionDecision, source: PlanDecisionSource = 'system') => {
      if (decision.kind === 'plan_review') options?.recordPlanSource?.(decision, source);
      return decision;
    };
    const settle: MigratedDecisionResolver = (decision, source) => {
      const attributed = withSource(decision, source);
      if (shared) shared.decide(attributed);
      else resolvePending(attributed);
    };
    const timer = setTimeout(() => {
      this.#pendingInteractions.delete(userId);
      settle(defaultWechatInteractionDecision(request, 'wechat_interaction_timeout'));
    }, options?.timeoutMs ?? WECHAT_INTERACTION_CONFIRM_TIMEOUT_MS);
    timer.unref?.();
    const words = localizedReplyWords();
    const entry = { request, words, resolve: settle, timer };
    this.#pendingInteractions.set(userId, entry);
    if (shared) void shared.result.then((decision) => {
      if (this.#pendingInteractions.get(userId) === entry) this.#pendingInteractions.delete(userId);
      clearTimeout(timer);
      resolvePending(decision);
    });
    try {
      for (const part of chunkWechatText(formatWechatInteractionPrompt(request, words))) {
        if (this.#pendingInteractions.get(userId) !== entry) break;
        await this.sendText(userId, part);
      }
      if (shared) void shared.result.then((decision) => this.sendText(userId,
        permissionOutcomeText(decision, request.kind === 'permission' ? request.toolName : undefined),
      )).catch(() => {});
    } catch {
      if (this.#pendingInteractions.get(userId) !== entry) return result;
      clearTimeout(timer);
      this.#pendingInteractions.delete(userId);
      return shared ? shared.result : withSource(defaultWechatInteractionDecision(request, 'wechat_interaction_send_failed'));
    }
    return result;
  }

  cancelTextInteraction(
    userId: string,
    requestId: string,
    decision: InteractionDecision,
  ): boolean {
    const pending = this.#pendingInteractions.get(userId);
    if (!pending || pending.request.requestId !== requestId) return false;
    clearTimeout(pending.timer);
    this.#pendingInteractions.delete(userId);
    pending.resolve(decision);
    return true;
  }

  async sendMarkdownText(userId: string, markdown: string): Promise<{ messageId: string }> {
    const epoch = this.#epoch;
    const assertCurrent = () => {
      if (this.#epoch !== epoch) throw new Error('WECHAT_NO_ACTIVE_CONTEXT');
    };
    const text = filterWechatMarkdown(markdown);
    const [first = '', ...rest] = Array.from(text).length <= MAX_WECHAT_TEXT_CODE_POINTS
      ? [text] : chunkWechatText(text);
    let sent = await this.sendText(userId, first, { assertCurrent });
    for (const chunk of rest) sent = await this.sendText(userId, chunk, { assertCurrent });
    return sent;
  }

  async sendFile(
    userId: string,
    absPath: string,
    displayName?: string,
    opts?: NonNullable<Parameters<RichChannelIM['sendFile']>[3]> & {
      assertCurrent?: () => void;
      expectedFileIdentity?: { realPath: string; dev: bigint; ino: bigint };
    },
  ): Promise<SendFileResult> {
    const epoch = this.#epoch;
    if (!epoch || this.#compatibilityDisabled || epoch.signal.aborted) {
      return { ok: false, reason: 'SEND_FAIL' };
    }
    const contextToken =
      this.#activeTasks.get(userId)?.task.contextToken ??
      (
        await this.#requireStore().getLatestPeerContext({
          bindingEpoch: epoch.binding.bindingEpoch,
          peerId: userId,
        })
      )?.contextToken;
    if (!contextToken) return { ok: false, reason: 'SEND_FAIL' };
    let phase: 'upload' | 'uploaded' | 'sending' = 'upload';
    try {
      const check = () => {
        epoch.scope?.assertCurrent();
        opts?.assertCurrent?.();
        if (this.#compatibilityDisabled || epoch.signal.aborted) throw new Error('WECHAT_SEND_STALE');
      };
      const uploaded = await withOutboundWechatFile(
        absPath,
        displayName,
        check,
        local => epoch.transport.uploadMedia({ peerId: userId, ...local }, epoch.signal),
        opts?.expectedFileIdentity,
      );
      phase = 'uploaded';
      epoch.scope?.assertCurrent();
      opts?.assertCurrent?.();
      if (this.#compatibilityDisabled || epoch.signal.aborted) {
        return { ok: false, reason: 'SEND_FAIL' };
      }
      const clientId = randomUUID();
      phase = 'sending';
      await epoch.transport.sendMedia(
        {
          peerId: userId,
          contextToken,
          clientId,
          uploaded,
        },
        epoch.signal,
      );
      return { ok: true, messageId: clientId };
    } catch (error) {
      const safe = asWechatIlinkError(error);
      if (safe.code === 'SEND_REJECTED') {
        return {
          ok: false,
          reason: safe.ret === undefined ? 'SEND_REJECTED' : `SEND_REJECTED:${safe.ret}`,
        };
      }
      const code =
        error instanceof Error && 'code' in error
          ? String((error as NodeJS.ErrnoException).code)
          : '';
      if (code === 'ENOENT') return { ok: false, reason: 'NOT_FOUND' };
      if (code === 'WECHAT_FILE_EMPTY') return { ok: false, reason: 'EMPTY' };
      if (code === 'WECHAT_FILE_TOO_LARGE') return { ok: false, reason: 'TOO_LARGE' };
      if (phase === 'sending' && isMissingWechatReceipt(error)) {
        this.#warnMissingReceipt('sendFile', error.code);
        return { ok: false, reason: 'DELIVERY_UNKNOWN' };
      }
      return { ok: false, reason: phase === 'upload' ? 'UPLOAD_FAIL' : 'SEND_FAIL' };
    }
  }

  #warnMissingReceipt(operation: 'sendText' | 'sendFile', code: WechatIlinkError['code']): void {
    const key = operation + ':' + code;
    const now = this.#now();
    const previous = this.#receiptWarningAt.get(key);
    if (previous !== undefined && now - previous < 60_000) return;
    this.#receiptWarningAt.set(key, now);
    this.log.warn('WeChat delivery could not be confirmed', { operation, phase: 'sending', code });
  }

  sendInteractiveCard(): Promise<{ messageId: string }> {
    return Promise.reject(new Error('WECHAT_RICH_OUTPUT_UNSUPPORTED'));
  }

  updateInteractiveCard(): Promise<void> {
    return Promise.reject(new Error('WECHAT_RICH_OUTPUT_UNSUPPORTED'));
  }

  patchMarkdownCard(): Promise<void> {
    return Promise.reject(new Error('WECHAT_RICH_OUTPUT_UNSUPPORTED'));
  }

  startStreamingText(
    userId: string,
    initial?: string,
    opts?: { threadTs?: string },
  ): Promise<StreamingTextHandle> {
    void userId;
    void initial;
    void opts;
    return Promise.reject(new Error('WECHAT_RICH_OUTPUT_UNSUPPORTED'));
  }

  async commitFinal(output: ImFinalOutput): Promise<void> {
    const active = this.#activeTasks.get(output.userId);
    if (!active) throw new Error('WECHAT_NO_ACTIVE_TASK');
    const mediaAbsPaths = output.mediaAbsPaths ?? [];
    const unsentImages = output.unsentImagesReported ? 0 : mediaAbsPaths.length - MAX_REPLY_IMAGES;
    const text = unsentImages > 0
      ? [output.text.trimEnd(), imText('imBot.text.shared.images.notSent', { count: unsentImages })].filter(Boolean).join('\n\n')
      : output.text;
    const chunks = chunkWechatText(normalizeFinalOutputText(text));
    if (chunks.length === 0) chunks.push('');
    const kind =
      output.terminal === 'done'
        ? ('final' as const)
        : output.terminal === 'aborted'
          ? ('interrupted' as const)
          : ('error' as const);
    const result = await this.#requireStore().commitTerminal({
      bindingEpoch: active.task.bindingEpoch,
      taskId: active.task.id,
      now: this.#now(),
      outbox: [
        ...chunks.map((chunk, index) => ({
          id: randomUUID(),
          clientId: randomUUID(),
          kind,
          chunkIndex: index,
          text: chunk,
        })),
        ...mediaAbsPaths.slice(0, MAX_REPLY_IMAGES).map((absPath, index) => ({
          id: randomUUID(),
          clientId: randomUUID(),
          kind,
          chunkIndex: chunks.length + index,
          text: '',
          mediaJson: JSON.stringify([{ absPath, clientId: randomUUID() }]),
        })),
      ],
    });
    if (!result.committed) throw new Error('WECHAT_TERMINAL_COMMIT_REJECTED');
    active.terminalCommitted = true;
  }

  async onUserMessagePersisted(args: {
    sessionId: string;
    userMessageId: string | null;
    persisted: boolean;
  }): Promise<void> {
    const bindingEpoch = this.#epoch?.binding.bindingEpoch;
    if (!args.persisted || !args.userMessageId || !bindingEpoch) return;
    try {
      await this.#requireStore().promoteTaskAttachments({
        bindingEpoch,
        taskId: args.userMessageId,
        sessionId: args.sessionId,
        now: this.#now(),
      });
    } catch (error) {
      this.log.warn('WeChat attachment promotion requires repair', {
        task: shortId(args.userMessageId),
        code: machineErrorCode(error),
      });
    }
  }

  async #activateAuthorizedCredentials(
    raw: WechatCredentials,
    generation: number,
    compatibilityRevision: number,
    scope?: DomesticImScope,
    ownerRoot?: string,
  ): Promise<void> {
    scope?.assertCurrent();
    if (
      !this.#isGenerationCurrent(generation) ||
      !this.#isCompatibilityRevisionAllowed(compatibilityRevision)
    ) {
      return;
    }
    const bindingEpoch = randomUUID();
    const stored: StoredWechatCredentials = {
      botToken: raw.token,
      ilinkBotId: raw.botId,
      userId: raw.userId,
      baseUrl: raw.baseUrl,
      boundAt: this.#now(),
      bindingEpoch,
    };
    const key = this.#readDataKey() ?? randomBytes(32);
    const db = this.#deps.getDbClient();
    const store = this.#store ?? this.#newStore(db, key);
    const previous = await store.getActiveBinding();
    scope?.assertCurrent();
    if (!this.#isGenerationCurrent(generation) || !this.#isCompatibilityRevisionAllowed(compatibilityRevision))
      throw new Error('WECHAT_BINDING_EPOCH_STALE');
    const saveCredentials = () => {
      scope?.assertCurrent();
      if (!this.host.secrets.write(DATA_KEY_NAME, Buffer.from(key).toString('base64')))
        throw new Error('WECHAT_DATA_KEY_WRITE_FAILED');
      scope?.assertCurrent();
      if (!this.host.secrets.write(`${CREDENTIAL_PREFIX}${bindingEpoch}`, JSON.stringify(stored)))
        throw new Error('WECHAT_CREDENTIAL_WRITE_FAILED');
    };
    this.#store = store;
    const args = { bindingEpoch, expectedActiveEpoch: previous?.bindingEpoch ?? null, initialCursor: '', now: this.#now() };
    if (!scope) saveCredentials();
    const activated = scope ? runWechatWrite(db, scope.assertCurrent, handle => {
      const activation = wechatActivateBindingEpoch(handle, args);
      if (activation.activated) saveCredentials();
      return activation;
    }) : await store.activateBindingEpoch(args);
    scope?.assertCurrent();
    if (
      !activated.activated ||
      !this.#isGenerationCurrent(generation) ||
      !this.#isCompatibilityRevisionAllowed(compatibilityRevision)
    ) {
      if (scope) throw new Error('WECHAT_BINDING_EPOCH_STALE');
      let restoredPrevious = false;
      if (activated.activated) {
        if (previous) {
          const rollback = await store.activateBindingEpoch({
            bindingEpoch: previous.bindingEpoch,
            expectedActiveEpoch: bindingEpoch,
            initialCursor: previous.cursor,
            now: this.#now(),
          });
          restoredPrevious = rollback.activated;
        } else {
          await store.closeBindingEpoch(bindingEpoch, this.#now());
        }
      }
      this.host.secrets.remove(`${CREDENTIAL_PREFIX}${bindingEpoch}`);
      this.#hasBinding = activated.activated
        ? restoredPrevious
        : activated.activeBindingEpoch !== null;
      throw new Error('WECHAT_BINDING_EPOCH_STALE');
    }
    this.#hasBinding = true;
    await this.#stopEpoch(scope);
    scope?.assertCurrent();
    if (previous) {
      const cleanup = await this.#releaseBinding(store, previous.bindingEpoch, scope);
      scope?.assertCurrent();
      await removeBindingFiles(this.media, cleanup.filePaths, scope, ownerRoot);
      scope?.assertCurrent();
      this.host.secrets.remove(`${CREDENTIAL_PREFIX}${previous.bindingEpoch}`);
    }
    if (!this.#isCompatibilityRevisionAllowed(compatibilityRevision)) return;
    await this.#startEpoch({ bindingEpoch, cursor: '' }, stored, compatibilityRevision, scope);
  }

  async #releaseBinding(store: WechatTaskStore, bindingEpoch: string, scope?: DomesticImScope) {
    if (scope) {
      return runWechatWrite(this.#deps.getDbClient(), scope.assertCurrent, db => {
        wechatCloseBindingEpoch(db, { bindingEpoch, now: this.#now() });
        return wechatUnbindCleanup(db, { bindingEpoch });
      });
    }
    await store.closeBindingEpoch(bindingEpoch, this.#now());
    return store.unbindCleanup(bindingEpoch);
  }

  #startEpoch(
    binding: WechatActiveBinding,
    credentials: StoredWechatCredentials,
    compatibilityRevision: number,
    scope?: DomesticImScope,
  ): Promise<void> {
    return runOutsideTaskActionContext(() =>
      runOutsideDeviceLinkInvokeContext(() =>
        this.#startEpochRuntime(binding, credentials, compatibilityRevision, scope)));
  }

  async #startEpochRuntime(
    binding: WechatActiveBinding,
    credentials: StoredWechatCredentials,
    compatibilityRevision: number,
    scope?: DomesticImScope,
  ): Promise<void> {
    scope?.assertCurrent();
    scope = this.#instance ?? scope;
    scope?.assertCurrent();
    if (!this.#isCompatibilityRevisionAllowed(compatibilityRevision)) return;
    const generation = this.#deps.captureAccountGeneration();
    if (generation === null) throw new Error('WECHAT_ACCOUNT_SCOPE_CLOSED');
    const abort = new AbortController();
    const signal = scope ? AbortSignal.any([abort.signal, scope.signal]) : abort.signal;
    const transport = this.#deps.createTransport({ credentials });
    try {
      scope?.assertCurrent();
      await transport.notifyStart(signal);
    } catch (error) {
      if (!signal.aborted) this.log.warn('WeChat start notification failed; continuing with polling', {
        code: machineErrorCode(error),
      });
    }
    if (
      signal.aborted ||
      !this.#isGenerationCurrent(generation) ||
      !this.#isCompatibilityRevisionAllowed(compatibilityRevision)
    ) {
      if (scope?.signal.aborted && this.#isGenerationCurrent(generation) && !this.#compatibilityDisabled) {
        this.#setState({ phase: 'disconnected', queuedTasks: this.#state.queuedTasks });
      }
      return;
    }
    scope?.assertCurrent();
    this.#nextExpiryCheckAt = 0;
    this.#receiveLinkDown = false;
    this.#sendLinkDown = false;
    const drain = Promise.allSettled([
      this.#pollLoop(binding, transport, signal, generation, scope),
      this.#taskPump(binding, signal, generation, scope),
      this.#outboxLoop(binding, transport, signal, generation, scope),
    ]).then(() => undefined);
    const epoch = { binding, credentials, transport, abort, signal, drain, generation, scope,
      releaseLeaseListener: scope ? () => scope.signal.removeEventListener('abort', revoke) : undefined };
    const revoke = (): void => {
      void this.#queueLifecycle(async () => {
        if (this.#epoch !== epoch) return;
        if (this.#isGenerationCurrent(generation) && !this.#compatibilityDisabled) {
          this.#setState({ phase: 'disconnected', queuedTasks: this.#state.queuedTasks });
        }
        await this.#stopEpoch(undefined, false);
      }).catch(error => this.log.warn('WeChat revoked epoch cleanup failed', { code: machineErrorCode(error) }));
    };
    this.#epoch = epoch;
    scope?.signal.addEventListener('abort', revoke, { once: true });
    if (scope?.signal.aborted) revoke();
    const counted = await this.#countQueuedTasks(binding.bindingEpoch, signal, generation, scope);
    if (counted === null) this.#recountAttempts = EXPIRY_RECOUNT_ATTEMPTS;
    const queuedTasks = counted ?? this.#state.queuedTasks;
    scope?.assertCurrent();
    if (!this.#isCompatibilityRevisionAllowed(compatibilityRevision)) {
      await this.#stopEpoch();
      return;
    }
    this.#setState({
      phase: 'connected',
      connectedAt: this.#now(),
      queuedTasks,
    });
  }

  async #stopEpoch(scope?: DomesticImScope, notifyRemote = true): Promise<void> {
    const epoch = this.#epoch;
    if (!epoch) return;
    scope?.assertCurrent();
    epoch.releaseLeaseListener?.();
    epoch.abort.abort();
    for (const [peerId, pending] of this.#pendingInteractions) {
      clearTimeout(pending.timer);
      pending.resolve(defaultWechatInteractionDecision(pending.request, 'wechat_binding_stopped'));
      this.#pendingInteractions.delete(peerId);
    }
    await stopActiveWechatTurns(
      this.#turnRuntime?.runner ?? null,
      epoch.credentials.ilinkBotId,
      this.#activeTasks.keys(),
    );
    await epoch.drain;
    this.#epoch = null;
    this.#activeTasks.clear();
    if (!notifyRemote) return;
    try {
      scope?.assertCurrent();
      epoch.scope?.assertCurrent();
      await epoch.transport.notifyStop(this.#instance?.signal ?? new AbortController().signal);
    } catch (error) {
      if (this.#instance) {
        scope?.assertCurrent();
        epoch.scope?.assertCurrent();
      }
      this.log.warn('WeChat stop notification failed', {
        code: machineErrorCode(error),
      });
    }
  }

  async #pollLoop(
    binding: WechatActiveBinding,
    transport: WechatTransport,
    signal: AbortSignal,
    generation: number,
    scope?: DomesticImScope,
  ): Promise<void> {
    let cursor = binding.cursor;
    let failures = 0;
    while (!signal.aborted && this.#isGenerationCurrent(generation)) {
      try {
        scope?.assertCurrent();
        const result = await transport.poll(cursor, signal);
        scope?.assertCurrent();
        const now = this.#now();
        const stagedBlobReleases: Array<() => void> = [];
        const releaseStagedBlobs = () => {
          while (stagedBlobReleases.length > 0) stagedBlobReleases.pop()!();
        };
        const retainStagedBlob = (hash: string) => {
          stagedBlobReleases.push(retainStagedBlobHash(hash));
        };
        let committed;
        try {
          const preparedInputs = await Promise.all(
            result.messages.map((message, index) =>
              this.#toTaskInput(
                binding.bindingEpoch,
                message,
                transport,
                signal,
                now,
                index,
                scope,
                retainStagedBlob,
              ),
            ),
          );
          scope?.assertCurrent();
          const interactionIndexes = new Set<number>();
          const answeredSenders = new Set<string>();
          for (const [index, message] of result.messages.entries()) {
            const text = message.text.trim();
            if (text === '/stop' || text === '/stop all') continue;
            if (findImQuestionReply(this, message)) {
              interactionIndexes.add(index);
              continue;
            }
            const pending = this.#pendingInteractions.get(message.senderId);
            if (!pending || answeredSenders.has(message.senderId)) continue;
            interactionIndexes.add(index);
            if (parseWechatInteractionReply(pending.request, message.text, pending.words)) {
              answeredSenders.add(message.senderId);
            }
          }
          const normalPreparedInputs = preparedInputs.filter(
            (_input, index) => !interactionIndexes.has(index),
          );
          const inputs = normalPreparedInputs.map((input) => input.message);
          const mediaBlobs = normalPreparedInputs.flatMap((input) => input.mediaBlobs);
          const mediaRefs = normalPreparedInputs.flatMap((input) => input.mediaRefs);
          const fileAttachments = normalPreparedInputs.flatMap((input) => input.fileAttachments);
          const allFileAttachments = preparedInputs.flatMap((input) => input.fileAttachments);
          for (const blob of mediaBlobs) retainStagedBlob(blob.hash);
          let releasePollBarrier!: () => void;
          this.#pollBarrier = new Promise<void>((resolve) => {
            releasePollBarrier = resolve;
          });
          try {
            scope?.assertCurrent();
            try {
              committed = await this.#requireStore().commitPollBatch({
                bindingEpoch: binding.bindingEpoch,
                expectedCursor: cursor,
                nextCursor: result.cursor,
                expiryNotice: result.messages.length ? imText('imBot.text.wechat.reply.queueExpired') : undefined,
                now,
                messages: inputs,
                mediaBlobs,
                mediaRefs,
                fileAttachments,
              }, scope && !this.#instance
                ? args => runWechatWrite(this.#deps.getDbClient(), scope.assertCurrent, db => wechatCommitPollBatch(db, args))
                : undefined);
            } catch (error) {
              if (allFileAttachments.length > 0 && !isDbTransportOutcomeUnknown(error) && isScopeCurrent(scope)) {
                await this.media.removeUncommittedWechatFiles(allFileAttachments, new Set()).catch(() => undefined);
              }
              throw error;
            } finally {
              releaseStagedBlobs();
            }
            scope?.assertCurrent();
            if (committed.committed) this.#publishExpiryHistory(committed.history, generation);
            await this.media.removeUncommittedWechatFiles(
              allFileAttachments,
              acceptedPollTaskIds(committed),
            );
            if (committed.committed) {
              if (committed.insertedTaskIds.length > 0) this.#nextExpiryCheckAt = 0;
              for (const message of result.messages) {
                await this.#requireStore().refreshPendingOutboxContext({
                  bindingEpoch: binding.bindingEpoch,
                  peerId: message.senderId,
                  contextToken: message.contextToken,
                  now,
                });
              }
            }
            if (committed.committed) {
              for (let index = 0; index < result.messages.length; index += 1) {
                const message = result.messages[index];
                const task = preparedInputs[index]?.message;
                const command = message?.text.trim();
                if (!message || !task || (command !== '/stop' && command !== '/stop all')) {
                  continue;
                }
                if (this.#turnRuntime?.runner.companionBotIdFor?.(this.#epoch?.credentials.ilinkBotId ?? '')
                  && !this.isOwner(message.senderId)) continue;
                await this.#requireStore().cancelForCommand({
                  bindingEpoch: binding.bindingEpoch,
                  commandTaskId: task.id,
                  ...(command === '/stop' ? { peerId: message.senderId } : {}),
                  now,
                });
                if (command === '/stop all') {
                  await this.#turnRuntime?.runner.disposeAllSessions();
                } else {
                  await this.#turnRuntime?.runner.stopActiveTurn({
                    botContextId: this.#epoch?.credentials.ilinkBotId ?? '',
                    userId: message.senderId,
                  });
                }
                const pending = this.#pendingInteractions.get(message.senderId);
                if (pending) {
                  clearTimeout(pending.timer);
                  pending.resolve(
                    defaultWechatInteractionDecision(pending.request, 'wechat_user_stopped'),
                  );
                  this.#pendingInteractions.delete(message.senderId);
                }
              }
            }
            if (committed.committed) {
              for (const index of interactionIndexes) {
                const message = result.messages[index];
                if (message) {
                  scope?.assertCurrent();
                  const answer = findImQuestionReply(this, message, () => this.isOwner(message.senderId) ? 'owner' : 'guest');
                  if (answer) { await answer(); continue; }
                  await this.#handleInteractionReplyMessage(message, transport, signal);
                }
              }
            }
          } finally {
            releasePollBarrier();
          }
        } finally {
          releaseStagedBlobs();
        }
        if (!committed.committed) {
          if (committed.reason !== 'stale-cursor' || committed.activeBindingEpoch !== binding.bindingEpoch
            || typeof committed.currentCursor !== 'string' || committed.currentCursor === cursor) return;
          cursor = committed.currentCursor;
          continue;
        }
        cursor = result.cursor;
        failures = 0;
        this.#receiveLinkDown = false;
        if (this.#state.phase === 'reconnecting') {
          this.#setPollState({ ...this.#state, phase: 'connected', errorCode: undefined });
        }
        if (result.messages.length > 0) {
          const counted = await this.#countQueuedTasks(binding.bindingEpoch, signal, generation, scope);
          if (counted === null) this.#recountAttempts = EXPIRY_RECOUNT_ATTEMPTS;
          scope?.assertCurrent();
          if (signal.aborted || !this.#isGenerationCurrent(generation)) return;
          this.#setPollState({
            ...this.#state,
            phase: 'connected',
            lastInboundAt: now,
            queuedTasks: counted ?? this.#state.queuedTasks,
          });
        } else {
          await delay(EMPTY_POLL_DELAY_MS, signal);
        }
      } catch (error) {
        if (signal.aborted) return;
        scope?.assertCurrent();
        const safe = asWechatIlinkError(error);
        if (safe.code === 'AUTH_REPLACED' || safe.code === 'AUTH_EXPIRED') {
          this.#setPollState({
            ...this.#state,
            phase: 'needs_reauth',
            errorCode: safe.code.toLowerCase(),
          });
          return;
        }
        if (!safe.retryable) {
          this.#setPollState({
            ...this.#state,
            phase: 'error',
            errorCode: safe.code.toLowerCase(),
          });
          return;
        }
        this.#receiveLinkDown = LINK_FAILURE_CODES.has(safe.code);
        this.#setPollState({
          ...this.#state,
          phase: 'reconnecting',
          errorCode: safe.code.toLowerCase(),
        });
        const backoff = RECONNECT_DELAYS_MS[Math.min(failures, RECONNECT_DELAYS_MS.length - 1)];
        failures += 1;
        await delay(withJitter(backoff), signal);
      }
    }
  }

  async #taskPump(
    binding: WechatActiveBinding,
    signal: AbortSignal,
    generation: number,
    scope?: DomesticImScope,
  ): Promise<void> {
    let leaseFailures = 0;
    let releasedInRow = 0;
    let releasedTaskId: string | null = null;
    while (!signal.aborted && this.#isGenerationCurrent(generation)) {
      scope?.assertCurrent();
      await this.#pollBarrier;
      scope?.assertCurrent();
      if (signal.aborted) break;
      let task: WechatTask | null;
      try {
        task = await this.#requireStore().leaseNextTask({
          bindingEpoch: binding.bindingEpoch,
          now: this.#now(),
        });
        leaseFailures = 0;
      } catch (error) {
        await this.#backOffTaskStorage('lease', error, leaseFailures, signal, generation, scope);
        leaseFailures += 1;
        continue;
      }
      scope?.assertCurrent();
      if (signal.aborted) {
        if (task) await this.#requireStore().releaseDispatch(task.bindingEpoch, task.id);
        break;
      }
      if (!task) {
        await delay(IDLE_PUMP_DELAY_MS, signal);
        continue;
      }
      try {
        await this.#processTask(task);
        releasedInRow = 0;
      } catch (error) {
        this.log.warn('WeChat task processing failed', {
          task: shortId(task.id),
          code: machineErrorCode(error),
        });
        if (await this.#settleFailedTask(task, machineErrorCode(error), signal, generation, scope)) {
          if (releasedTaskId !== task.id) releasedInRow = 0;
          releasedTaskId = task.id;
          const untilExpiry = Math.max(0, task.expiresAt - this.#now());
          await delay(Math.min(withJitter(taskStorageBackoff(releasedInRow)), untilExpiry), signal);
          releasedInRow += 1;
        } else {
          releasedInRow = 0;
        }
      }
      if (signal.aborted || !this.#isGenerationCurrent(generation)) break;
      const recounted = await this.#recountQueuedTasks(binding.bindingEpoch, signal, generation, scope);
      if (!recounted) this.#recountAttempts = EXPIRY_RECOUNT_ATTEMPTS;
    }
  }

  async #settleFailedTask(
    task: WechatTask,
    errorCode: string,
    signal: AbortSignal,
    generation: number,
    scope?: DomesticImScope,
  ): Promise<boolean> {
    const store = this.#requireStore();
    for (let failures = 0; failures <= RECONNECT_DELAYS_MS.length; failures += 1) {
      if (failures > 0 && (signal.aborted || !this.#isGenerationCurrent(generation))) return false;
      try {
        const interrupted = await store.commitInterrupted({
          bindingEpoch: task.bindingEpoch,
          taskId: task.id,
          now: this.#now(),
          errorCode,
        });
        return !interrupted && await store.releaseDispatch(task.bindingEpoch, task.id);
      } catch (error) {
        if (failures === RECONNECT_DELAYS_MS.length) {
          this.log.warn('WeChat task settlement abandoned', {
            task: shortId(task.id),
            code: storageErrorCode(error),
          });
          return false;
        }
        await this.#backOffTaskStorage('settle', error, failures, signal, generation, scope);
      }
    }
    return false;
  }

  async #backOffTaskStorage(
    stage: 'lease' | 'settle',
    error: unknown,
    failures: number,
    signal: AbortSignal,
    generation: number,
    scope?: DomesticImScope,
  ): Promise<void> {
    if (signal.aborted || !this.#isGenerationCurrent(generation)) return;
    scope?.assertCurrent();
    if (failures < RECONNECT_DELAYS_MS.length) {
      this.log.warn('WeChat task storage unavailable', { stage, code: storageErrorCode(error) });
    }
    await delay(withJitter(taskStorageBackoff(failures)), signal);
  }

  async #processTask(task: WechatTask): Promise<void> {
    const runtime = this.#turnRuntime;
    if (!runtime) throw new Error('WECHAT_TURN_RUNTIME_NOT_ATTACHED');
    const payload = parseTaskPayload(task.payloadJson);
    const command = payload.text.trim();
    if (
      this.#pendingInteractions.has(task.peerId) &&
      command !== '/stop' &&
      command !== '/stop all'
    ) {
      await this.#processInteractionReply(task, payload.text);
      return;
    }
    if (command === '/stop' || command === '/stop all') {
      const pending = this.#pendingInteractions.get(task.peerId);
      if (pending) {
        clearTimeout(pending.timer);
        pending.resolve(defaultWechatInteractionDecision(pending.request, 'wechat_user_stopped'));
        this.#pendingInteractions.delete(task.peerId);
      }
    }
    if (command.startsWith('/')) {
      await this.#processCommand(task, command);
      return;
    }
    if (!hasWechatTaskContent(payload.text, payload.attachments) && !payload.replyContext) {
      await this.#commitSimpleReply(task, imText('imBot.text.wechat.reply.unsupportedMedia'));
      return;
    }
    const turnInput = prepareWechatTaskTurn(payload);

    const epoch = this.#epoch;
    const botContextId = epoch?.credentials.ilinkBotId ?? '';
    const signal = epoch?.signal;
    const companion = runtime.runner.companionBotIdFor?.(botContextId);
    const peerChatId = task.peerId.trim();
    const requesterIsOwner = this.isOwner(task.peerId);
    const active: ActiveTask = { task, terminalCommitted: false };
    this.#activeTasks.set(task.peerId, active);
    const stopTyping = await this.#startTyping(task);
    let accepted = false;
    let dispatch;
    try {
      if (!signal || signal.aborted) throw new Error('WECHAT_CONNECTION_STOPPED');
      const groupHistoryAccess = receivedHistoryScope('wechat', botContextId, task.peerId);
      if (payload.platformMessageId) {
        await recordReceivedImageMessage({
          scope: groupHistoryAccess,
          messageId: payload.platformMessageId,
          text: payload.text,
          attachments: payload.attachments,
        }).catch(() => this.log.warn('wechat image history indexing failed'));
      }
      dispatch = await runtime.runner.dispatchAgentTurn({
        botContextId,
        groupHistoryAccess,
        userId: task.peerId,
        questionRespondentId: task.peerId,
        userMessageId: task.id,
        channelNoteSource: {
          chatKind: 'direct', chatId: task.peerId,
          ...(companion ? {
            senderId: task.peerId, senderIsOwner: requesterIsOwner,
          } : {}),
        },
        requesterIsOwner,
        ...(companion ? {
          messageOrigin: { chat: { kind: 'direct' as const }, sender: { id: task.peerId, isOwner: requesterIsOwner } },
        } : {}),
        ...(peerChatId ? {
          channelToolScope: {
            channel: 'wechat' as const,
            botId: botContextId,
            laneUserId: task.peerId,
            chatId: peerChatId,
            chatKind: 'direct' as const,
            requesterIsOwner,
            companion: Boolean(companion),
            assertCurrent: () => {
              epoch?.scope?.assertCurrent();
              if (
                !epoch ||
                this.#epoch !== epoch ||
                signal.aborted ||
                Boolean(runtime.runner.companionBotIdFor?.(botContextId)) !== Boolean(companion) ||
                (requesterIsOwner && !this.isOwner(task.peerId))
              ) {
                throw new Error('WECHAT_SCOPE_CHANGED');
              }
            },
          },
        } : {}),
        ...turnInput,
        attachments: payload.attachments,
        queueMode: 'external',
        isInputCurrent: () => !signal.aborted,
        beforeProviderStart: async () => {
          if (signal.aborted) throw new Error('WECHAT_CONNECTION_STOPPED');
          if (!accepted) accepted = await this.#requireStore().markAccepted(task.bindingEpoch, task.id);
          if (!accepted) throw new Error('WECHAT_ACCEPT_CAS_REJECTED');
          if (signal.aborted) throw new Error('WECHAT_CONNECTION_STOPPED');
        },
        onRouteResolved: (sessionId) => {
          if (this.#activeTasks.get(task.peerId) === active) {
            active.routeSessionId = sessionId;
          }
        },
        inheritCompanionOwnerPermissions: true,
        onInteractionStateChange: (state) => {
          if (signal.aborted) return;
          void this.#requireStore().setWaitingDesktop(task.bindingEpoch, task.id, state === 'waiting')
            .catch(error => this.log.warn('WeChat waiting state not persisted', { code: machineErrorCode(error) }));
        },
        ...(() => {
          const turnPermissionPolicy = createWechatTurnPermissionPolicy(task.id, {
            isOwner: requesterIsOwner,
            onInteractionStateChange: (state) => {
              if (signal.aborted) return;
              void this.#requireStore().setWaitingDesktop(task.bindingEpoch, task.id, state === 'waiting')
                .catch(error => this.log.warn('WeChat waiting state not persisted', { code: machineErrorCode(error) }));
            },
          });
          return turnPermissionPolicy ? { turnPermissionPolicy } : {};
        })(),
      });
    } catch (error) {
      if (error instanceof PluginEngineUnsupportedError) {
        dispatch = { kind: 'rejected' as const, reason: error.code };
      } else {
        await stopTyping();
        throw error;
      }
    }

    if (dispatch.kind !== 'accepted') {
      await stopTyping();
      this.#activeTasks.delete(task.peerId);
      if (dispatch.kind === 'busy') {
        await this.#requireStore().releaseDispatch(task.bindingEpoch, task.id);
        await delay(IDLE_PUMP_DELAY_MS);
      } else {
        await this.#commitPreDispatchFailure(task, dispatch.reason, dispatch.notice);
      }
      return;
    }
    let terminal;
    try {
      if (dispatch.queued) await stopTyping();
      terminal = await dispatch.terminal;
    } finally {
      await stopTyping();
    }
    this.#activeTasks.delete(task.peerId);
    if (!active.terminalCommitted) {
      await this.#requireStore().commitInterrupted({
        bindingEpoch: task.bindingEpoch,
        taskId: task.id,
        now: this.#now(),
        errorCode: safeMachineCode(terminal.errorCode ?? 'terminal_output_missing'),
      });
    }
    await this.#flushCurrentOutbox(task.bindingEpoch);
  }

  async #processInteractionReply(task: WechatTask, text: string): Promise<void> {
    const pending = this.#pendingInteractions.get(task.peerId);
    if (!pending) return;
    const accepted = await this.#requireStore().markAccepted(task.bindingEpoch, task.id);
    if (!accepted) throw new Error('WECHAT_ACCEPT_CAS_REJECTED');
    const decision = parseWechatInteractionReply(pending.request, text, pending.words);
    if (!decision) {
      await this.#commitInteractionReply(
        task,
        imText('imBot.text.wechat.interaction.invalidReply', pending.words),
      );
      await this.#flushCurrentOutbox(task.bindingEpoch);
      return;
    }
    clearTimeout(pending.timer);
    this.#pendingInteractions.delete(task.peerId);
    const respondentIsOwner = this.isOwner(task.peerId);
    pending.resolve(attributeImQuestion(decision, respondentIsOwner), respondentIsOwner ? 'user' : 'unverified');
    await this.#commitAcceptedReply(task, interactionChoiceReceivedText());
    await this.#flushCurrentOutbox(task.bindingEpoch);
  }

  async #handleInteractionReplyMessage(
    message: WechatInboundMessage,
    transport: WechatTransport,
    signal: AbortSignal,
  ): Promise<void> {
    const pending = this.#pendingInteractions.get(message.senderId);
    if (!pending) return;
    const decision = parseWechatInteractionReply(pending.request, message.text, pending.words);
    if (decision) {
      clearTimeout(pending.timer);
      this.#pendingInteractions.delete(message.senderId);
      const respondentIsOwner = this.isOwner(message.senderId);
      pending.resolve(attributeImQuestion(decision, respondentIsOwner), respondentIsOwner ? 'user' : 'unverified');
    }
    try {
      await transport.sendMessage(
        {
          peerId: message.senderId,
          text: decision
            ? interactionChoiceReceivedText()
            : imText('imBot.text.wechat.interaction.invalidReply', pending.words),
          contextToken: message.contextToken,
          clientId: randomUUID(),
        },
        signal,
      );
    } catch {
    }
  }

  async #commitInteractionReply(task: WechatTask, text: string): Promise<void> {
    const result = await this.#requireStore().commitTerminal({
      bindingEpoch: task.bindingEpoch,
      taskId: task.id,
      now: this.#now(),
      outbox: chunkWechatText(text).map((chunk, index) => ({
        id: randomUUID(),
        clientId: randomUUID(),
        kind: 'final',
        chunkIndex: index,
        text: chunk,
      })),
    });
    if (!result.committed) throw new Error('WECHAT_INTERACTION_REPLY_REJECTED');
  }

  async #startTyping(task: WechatTask): Promise<() => Promise<void>> {
    const epoch = this.#epoch;
    if (!epoch || this.#compatibilityDisabled || epoch.signal.aborted) {
      return async () => undefined;
    }
    let ticket: string;
    try {
      ticket = await epoch.transport.getTypingTicket(
        task.peerId,
        task.contextToken,
        epoch.signal,
      );
      await epoch.transport.setTyping(task.peerId, ticket, true, epoch.signal);
    } catch {
      return async () => undefined;
    }

    let stopped = false;
    let busy = false;
    const maxProcessingNotices = 4;
    let processingNoticeAttempts = 0;
    let nextHeartbeatAt = this.#now() + 60_000;
    const timer = setInterval(() => {
      if (stopped || busy || this.#compatibilityDisabled || epoch.signal.aborted) return;
      busy = true;
      void (async () => {
        try {
          await epoch.transport.setTyping(task.peerId, ticket, true, epoch.signal);
          if (
            !stopped && !this.#compatibilityDisabled && !epoch.signal.aborted &&
            processingNoticeAttempts < maxProcessingNotices && this.#now() >= nextHeartbeatAt &&
            this.#deps.processingNoticesEnabled?.() !== false
          ) {
            processingNoticeAttempts += 1;
            nextHeartbeatAt = this.#now() + 120_000;
            await epoch.transport.sendMessage(
              {
                peerId: task.peerId,
                text: imText('imBot.text.wechat.reply.stillProcessing'),
                contextToken: task.contextToken,
                clientId: randomUUID(),
              },
              epoch.signal,
            );
          }
        } catch {
        } finally {
          busy = false;
        }
      })();
    }, 5_000);
    timer.unref?.();

    return async () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      try {
        await epoch.transport.setTyping(task.peerId, ticket, false, epoch.signal);
      } catch {
      }
    };
  }

  async #processCommand(task: WechatTask, command: string): Promise<void> {
    const runtime = this.#turnRuntime;
    if (!runtime) throw new Error('WECHAT_TURN_RUNTIME_NOT_ATTACHED');
    const botContextId = this.#epoch?.credentials.ilinkBotId ?? '';
    const companion = runtime.runner.companionBotIdFor?.(botContextId);
    if (companion && !this.isOwner(task.peerId)) {
      await this.#commitSimpleReply(task, imText('imBot.text.wechat.reply.ownerOnlyCommands'));
      return;
    }
    if (companion && /^\/(?:permission|model|project)(?:\s|$)/.test(command)) {
      await this.#commitSimpleReply(task, imText('imBot.text.wechat.reply.companionManagedCommand'));
      return;
    }
    if (/^\/permission(?:\s|$)/.test(command)) {
      await this.#processPermissionCommand(task, command, runtime);
      return;
    }
    switch (command) {
      case '/help':
        await this.#commitSimpleReply(task, imText('imBot.text.wechat.reply.help'));
        return;
      case '/status':
        await this.#commitSimpleReply(
          task,
          imText('imBot.text.wechat.reply.status', { count: this.#state.queuedTasks }),
        );
        return;
      case '/stop':
      case '/stop all':
        await this.#commitSimpleReply(task, imText('imBot.text.wechat.reply.stopped'));
        return;
      case '/new': {
        if (companion) {
          const result = await runtime.runner.rotateCompanionLane?.(botContextId, task.peerId);
          if (result === 'owner-dm') {
            await this.#commitSimpleReply(task, imText('imBot.text.wechat.reply.companionDmNew'));
            return;
          }
          if (result === 'rotated') {
            await this.#commitSimpleReply(task, imText('imBot.text.wechat.reply.newConversation'));
            return;
          }
          if (typeof result === 'object') {
            await this.#commitSimpleReply(task, result.unavailable);
            return;
          }
        }
        const accepted = await this.#requireStore().markAccepted(task.bindingEpoch, task.id);
        if (!accepted) throw new Error('WECHAT_ACCEPT_CAS_REJECTED');
        const prepared = await runtime.repo.prepareNewSession(
          this.#epoch?.credentials.ilinkBotId ?? '',
          task.peerId,
        );
        if (runtime.repo.createFreshSession) {
          const { previous } = await runtime.repo.createFreshSession(
            this.#epoch?.credentials.ilinkBotId ?? '',
            task.peerId,
            undefined,
            prepared,
          );
          if (previous) await runtime.runner.disposeOneSession(previous.id);
        } else {
          const existing = await runtime.repo.findActiveSession(
            this.#epoch?.credentials.ilinkBotId ?? '',
            task.peerId,
          );
          const row =
            existing ??
            (await runtime.repo.createSession(
              this.#epoch?.credentials.ilinkBotId ?? '',
              task.peerId,
              undefined,
              prepared,
            ));
          if (existing) {
            await runtime.resetSessionToDefaults(row.id, runtime.config, prepared);
          }
          await runtime.runner.disposeOneSession(row.id);
        }
        await this.#requireStore().advanceConversationEpoch(
          task.bindingEpoch,
          task.id,
          task.peerId,
        );
        const active: ActiveTask = { task, terminalCommitted: false };
        this.#activeTasks.set(task.peerId, active);
        await this.commitFinal({
          userId: task.peerId,
          text: imText('imBot.text.wechat.reply.newConversation'),
          terminal: 'done',
        });
        this.#activeTasks.delete(task.peerId);
        await this.#flushCurrentOutbox(task.bindingEpoch);
        return;
      }
      default:
        await this.#commitSimpleReply(task, imText('imBot.text.wechat.reply.unknownCommand'));
    }
  }

  async #processPermissionCommand(
    task: WechatTask,
    command: string,
    runtime: TurnRuntime,
  ): Promise<void> {
    const accepted = await this.#requireStore().markAccepted(task.bindingEpoch, task.id);
    if (!accepted) throw new Error('WECHAT_ACCEPT_CAS_REJECTED');

    const botContextId = this.#epoch?.credentials.ilinkBotId ?? '';
    const target = await runtime.runner.resolveRouteTarget(botContextId, task.peerId);
    let reply: string;
    if (!target) {
      reply = ui.agent.apiKeyMissing;
    } else {
      const { row } = target;
      const context = permissionModeCommandContext(
        row.id,
        row.permissionMode,
        await runtime.runner.getPermissionModes(row.agentKind, {
          sessionId: row.id, providerId: row.providerId, agentDeviceId: row.agentDeviceId,
        }),
      );
      const [, rawMode, rawConfirmation] = command.split(/\s+/);
      if (!rawMode) {
        reply = renderTextPermissionModePicker(ui, context);
      } else {
        const mode = resolvePermissionMode(context.modes, rawMode);
        if (!mode) {
          reply = renderTextPermissionModePicker(ui, context);
        } else {
          const result = await runtime.runner.changePermissionMode({
            sessionId: row.id,
            mode: mode.id,
            modes: context.modes,
            confirmedFullAccess: ['confirm', '确认'].includes(rawConfirmation?.toLowerCase()),
          });
          reply = renderTextPermissionModeResult(ui, result);
        }
      }
    }

    await this.#commitAcceptedReply(task, reply);
    await this.#flushCurrentOutbox(task.bindingEpoch);
  }

  async #commitSimpleReply(task: WechatTask, text: string): Promise<void> {
    const accepted = await this.#requireStore().markAccepted(task.bindingEpoch, task.id);
    if (!accepted) throw new Error('WECHAT_ACCEPT_CAS_REJECTED');
    await this.#commitAcceptedReply(task, text);
    await this.#flushCurrentOutbox(task.bindingEpoch);
  }

  async #commitAcceptedReply(task: WechatTask, text: string): Promise<void> {
    const existing = this.#activeTasks.get(task.peerId);
    if (existing && existing.task.id !== task.id) {
      await this.#commitInteractionReply(task, text);
      return;
    }
    const active: ActiveTask = { task, terminalCommitted: false };
    this.#activeTasks.set(task.peerId, active);
    try {
      await this.commitFinal({ userId: task.peerId, text, terminal: 'done' });
    } finally {
      this.#activeTasks.delete(task.peerId);
    }
  }

  async #commitPreDispatchFailure(task: WechatTask, reason: string, notice?: string): Promise<void> {
    const companion = this.#turnRuntime?.runner.companionBotIdFor?.(this.#epoch?.credentials.ilinkBotId ?? '');
    const text = notice ?? wechatPreDispatchFailureText(reason, Boolean(companion));
    const chunks = chunkWechatText(text);
    await this.#requireStore().commitPreDispatchFailure({
      bindingEpoch: task.bindingEpoch,
      taskId: task.id,
      now: this.#now(),
      errorCode: safeMachineCode(reason),
      outbox: chunks.map((chunk, index) => ({
        id: randomUUID(),
        clientId: randomUUID(),
        kind: 'error',
        chunkIndex: index,
        text: chunk,
      })),
    });
    await this.#flushCurrentOutbox(task.bindingEpoch);
  }

  #publishExpiryHistory(history: WechatExpiryHistoryRow[] | undefined, generation: number | null): void {
    if (!history?.length || generation === null || !this.#isGenerationCurrent(generation)) return;
    try {
      this.#turnRuntime?.publishExpiry(history);
    } catch (error) {
      this.log.warn('WeChat expiry history notification failed', { code: machineErrorCode(error) });
    }
  }

  async #outboxLoop(
    binding: WechatActiveBinding,
    transport: WechatTransport,
    signal: AbortSignal,
    generation: number,
    scope?: DomesticImScope,
  ): Promise<void> {
    while (!signal.aborted && this.#isGenerationCurrent(generation)) {
      scope?.assertCurrent();
      const now = this.#now();
      if (now >= this.#nextExpiryCheckAt) {
        this.#nextExpiryCheckAt = Infinity;
        const scan = await this.#requireStore().expirePendingTasks({
          bindingEpoch: binding.bindingEpoch,
          now,
          expiryNotice: imText('imBot.text.wechat.reply.queueExpired'),
        });
        scope?.assertCurrent();
        this.#publishExpiryHistory(scan?.history, generation);
        this.#nextExpiryCheckAt = Math.min(this.#nextExpiryCheckAt, scan?.nextExpiryAt ?? Infinity);
        this.#recountAttempts = EXPIRY_RECOUNT_ATTEMPTS;
      }
      await this.#flushOutbox(transport, binding.bindingEpoch, signal);
      if (this.#recountAttempts > 0 && !signal.aborted) {
        const recounted = await this.#recountQueuedTasks(binding.bindingEpoch, signal, generation, scope);
        this.#recountAttempts = recounted ? 0 : this.#recountAttempts - 1;
      }
      await delay(1_000, signal);
    }
  }

  async #countQueuedTasks(
    bindingEpoch: string,
    signal: AbortSignal,
    generation: number,
    scope?: DomesticImScope,
  ): Promise<number | null> {
    const store = this.#requireStore();
    let queuedTasks: number;
    try {
      queuedTasks = await store.countQueuedTasks(bindingEpoch);
    } catch (error) {
      scope?.assertCurrent();
      if (!signal.aborted && this.#isGenerationCurrent(generation)) {
        const failures = this.#recountFailures.get(signal) ?? 0;
        this.#recountFailures.set(signal, failures + 1);
        if (failures < RECONNECT_DELAYS_MS.length) {
          this.log.warn('WeChat queued task recount failed', { code: storageErrorCode(error) });
        }
      }
      return null;
    }
    this.#recountFailures.delete(signal);
    return queuedTasks;
  }

  async #recountQueuedTasks(
    bindingEpoch: string,
    signal: AbortSignal,
    generation: number,
    scope?: DomesticImScope,
  ): Promise<boolean> {
    const queuedTasks = await this.#countQueuedTasks(bindingEpoch, signal, generation, scope);
    if (queuedTasks === null) return false;
    scope?.assertCurrent();
    if (
      !signal.aborted && this.#epoch?.signal === signal && this.#isGenerationCurrent(generation) &&
      this.#state.queuedTasks !== queuedTasks
    ) {
      this.#setState({ ...this.#state, queuedTasks });
    }
    return true;
  }

  async #flushCurrentOutbox(bindingEpoch: string): Promise<void> {
    const epoch = this.#epoch;
    if (!epoch || epoch.binding.bindingEpoch !== bindingEpoch) return;
    await this.#flushOutbox(epoch.transport, bindingEpoch, epoch.signal);
  }

  async #flushOutbox(
    transport: WechatTransport,
    bindingEpoch: string,
    signal: AbortSignal,
  ): Promise<void> {
    if (!this.#isSendEpochCurrent(bindingEpoch, signal)) return;
    const active = this.#outboxFlushes.get(signal);
    if (active) {
      active.rerun = true;
      return active.promise;
    }
    const state = { rerun: false, promise: Promise.resolve() };
    const sentNotices = new Set<string>();
    state.promise = (async () => {
      try {
        let keepGoing = true;
        do {
          state.rerun = false;
          keepGoing = await this.#drainOutboxOnce(transport, bindingEpoch, signal, sentNotices);
        } while (
          keepGoing && state.rerun && this.#isSendEpochCurrent(bindingEpoch, signal) && !this.#isLinkDown()
        );
      } finally {
        if (this.#outboxFlushes.get(signal) === state) this.#outboxFlushes.delete(signal);
      }
    })();
    this.#outboxFlushes.set(signal, state);
    return state.promise;
  }

  async #drainOutboxOnce(
    transport: WechatTransport,
    bindingEpoch: string,
    signal: AbortSignal,
    sentNotices: Set<string>,
  ): Promise<boolean> {
    const store = this.#requireStore();
    while (this.#isSendEpochCurrent(bindingEpoch, signal) && !this.#isLinkDown()) {
      const due = await store.listDueOutbox(bindingEpoch, this.#now());
      if (due.length === 0) return true;
      let deliveredAny = false;
      const blockedTasks = new Set<string>();
      for (const item of due) {
        if (!this.#isSendEpochCurrent(bindingEpoch, signal) || this.#isLinkDown()) return false;
        if (blockedTasks.has(item.taskId)) continue;
        const nowBeforeSend = this.#now();
        const attemptLimitReached = item.attempts >= WECHAT_OUTBOX_ATTEMPT_LIMIT;
        if (attemptLimitReached) {
          await store.recordOutboxFailure({
            bindingEpoch,
            outboxId: item.id,
            nextRetryAt: nowBeforeSend,
            terminal: true,
            errorCode: 'WECHAT_OUTBOX_ATTEMPTS_EXHAUSTED',
            now: nowBeforeSend,
            fromPending: true,
          });
          blockedTasks.add(item.taskId);
          continue;
        }
        let delivered = false;
        let retryWithFreshContext = false;
        for (let immediateAttempt = 0; immediateAttempt <= OUTBOX_ATTEMPTS_PER_ROUND; immediateAttempt += 1) {
          if (!this.#isSendEpochCurrent(bindingEpoch, signal) || this.#isLinkDown()) return false;
          const priorAttempts = item.attempts + immediateAttempt;
          if (!(await store.claimOutbox(bindingEpoch, item.id, priorAttempts))) break;
          if (!this.#isSendEpochCurrent(bindingEpoch, signal)) {
            await store.recordOutboxFailure({
              bindingEpoch,
              outboxId: item.id,
              nextRetryAt: this.#now(),
              terminal: false,
              errorCode: 'ABORTED',
            });
            return false;
          }
          try {
            await this.#sendOutboxItem(transport, bindingEpoch, item, signal, sentNotices);
            this.#sendLinkDown = false;
            await store.markOutboxDelivered(bindingEpoch, item.id, this.#now());
            delivered = true;
            deliveredAny = true;
            break;
          } catch (error) {
            const failure = classifyOutboxSendError(error);
            const attempts = priorAttempts + 1;
            const now = this.#now();
            const linkFailure = LINK_FAILURE_CODES.has(failure.code);
            this.#sendLinkDown = linkFailure;
            const agesOut = !linkFailure && failure.code !== 'ABORTED';
            const exhausted = attempts >= WECHAT_OUTBOX_ATTEMPT_LIMIT
              || (agesOut && now - item.createdAt >= WECHAT_OUTBOX_AGE_LIMIT_MS);
            const terminal = !failure.retryable || exhausted;
            const retryNow = failure.retryable && !exhausted && !retryWithFreshContext && attempts % OUTBOX_ATTEMPTS_PER_ROUND !== 0;
            const checkBlocking = failure.retryable && !exhausted && !retryNow && attempts >= BLOCKING_OUTBOX_ATTEMPT_LIMIT &&
              this.#isSendEpochCurrent(bindingEpoch, signal);
            const result = await store.recordOutboxFailure({
              bindingEpoch,
              outboxId: item.id,
              nextRetryAt: terminal || retryNow ? now : now + retryDelay(attempts),
              terminal,
              errorCode: failure.code,
              now: agesOut ? now : undefined,
              terminalIfBlocking: checkBlocking
                ? { now, contextNonce: retryWithFreshContext ? undefined : item.contextNonce }
                : undefined,
            });
            if (failure.code === 'AUTH_REPLACED' || failure.code === 'AUTH_EXPIRED') {
              this.#setPollState({
                ...this.#state,
                phase: 'needs_reauth',
                errorCode: failure.code.toLowerCase(),
              });
              return false;
            }
            retryWithFreshContext = result.retryWithFreshContext === true;
            if (!retryNow && !retryWithFreshContext) break;
          }
        }
        if (!delivered) blockedTasks.add(item.taskId);
      }
      if (!deliveredAny) return true;
    }
    return false;
  }

  #isLinkDown(): boolean {
    return this.#receiveLinkDown && this.#sendLinkDown;
  }

  async #sendOutboxItem(
    transport: WechatTransport,
    bindingEpoch: string,
    item: Awaited<ReturnType<WechatTaskStore['listDueOutbox']>>[number],
    signal: AbortSignal,
    sentNotices: Set<string>,
  ): Promise<void> {
    this.#assertSendEpochCurrent(bindingEpoch, signal);
    const { peerId, contextToken } = await this.#requireStore().getOutboxTarget(bindingEpoch, item.taskId);
    this.#assertSendEpochCurrent(bindingEpoch, signal);
    const mediaItems = parseOutboxMedia(item.mediaJson);
    const delayed = (item.text || mediaItems.length > 0) &&
      this.#now() - item.createdAt >= DELAYED_REPLY_NOTICE_AFTER_MS;
    const sendDelayedNotice = async (): Promise<void> => {
      if (!delayed) return;
      const noticeId = createHash('sha256').update(JSON.stringify([
        'wechat-delayed-reply', bindingEpoch, item.taskId, item.kind, item.createdAt,
        contextToken, Math.floor(this.#now() / DELAYED_REPLY_NOTICE_AFTER_MS),
      ])).digest('hex').slice(0, 32);
      const locale = getImLocale();
      const timestamp = new Intl.DateTimeFormat(isLocalePreference(locale) && locale !== 'system' ? modernLocaleOf(locale) : undefined, {
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        timeZoneName: 'shortOffset',
      });
      const notice = imText('imBot.text.wechat.reply.delayedReply', {
        createdAt: timestamp.format(item.createdAt),
        receivedAt: timestamp.format(item.receivedAt),
      });
      let question = '';
      try {
        const payload: unknown = JSON.parse(item.taskPayloadJson);
        if (payload && typeof payload === 'object' && 'text' in payload && typeof payload.text === 'string') {
          question = Array.from(payload.text.replace(/\s+/g, ' ').trim()).slice(0, 120).join('');
        }
      } catch { }
      if (!sentNotices.has(noticeId)) {
        await transport.sendMessage({
          peerId,
          text: question ? `${notice}\n${imText('imBot.text.wechat.reply.delayedReplyQuestion', { question })}` : notice,
          contextToken,
          clientId: noticeId,
        }, signal);
        this.#assertSendEpochCurrent(bindingEpoch, signal);
        sentNotices.add(noticeId);
      }
    };
    if (item.text) {
      await sendDelayedNotice();
      this.#assertSendEpochCurrent(bindingEpoch, signal);
      await transport.sendMessage(
        {
          peerId,
          text: item.text,
          contextToken,
          clientId: item.clientId,
        },
        signal,
      );
    }
    for (const media of mediaItems) {
      this.#assertSendEpochCurrent(bindingEpoch, signal);
      const check = () => this.#assertSendEpochCurrent(bindingEpoch, signal);
      const uploaded = await withOutboundWechatFile(media.absPath, undefined, check, async local => {
        await sendDelayedNotice();
        check();
        return transport.uploadMedia({ peerId, ...local }, signal);
      });
      this.#assertSendEpochCurrent(bindingEpoch, signal);
      await transport.sendMedia(
        {
          peerId,
          contextToken,
          clientId: media.clientId,
          uploaded,
        },
        signal,
      );
    }
  }

  async #toTaskInput(
    bindingEpoch: string,
    message: WechatInboundMessage,
    transport: WechatTransport,
    signal: AbortSignal,
    receivedAt: number,
    index: number,
    scope?: DomesticImScope,
    onStagedBlobHash?: (hash: string) => void,
  ) {
    scope?.assertCurrent();
    const runtime = this.#turnRuntime;
    if (!runtime) throw new Error('WECHAT_TURN_RUNTIME_NOT_ATTACHED');
    const botId = this.#epoch?.credentials.ilinkBotId ?? 'wechat';
    const companion = runtime.runner.companionBotIdFor?.(botId);
    const target = companion ? await runtime.runner.resolveRouteTarget(botId, message.senderId) : null;
    let session = target?.row ?? await runtime.repo.findActiveSession(botId, message.senderId);
    if (!session) {
      const prepared = await runtime.repo.prepareNewSession(botId, message.senderId);
      scope?.assertCurrent();
      session = await runtime.repo.createSession(botId, message.senderId, undefined, prepared);
    }
    const epoch = await this.#requireStore().getConversationEpoch(bindingEpoch, message.senderId);
    const taskId = randomUUID();
    scope?.assertCurrent();
    const staged = await this.media.stageWechatTaskMedia({
      assertCurrent: scope?.assertCurrent,
      bindingEpoch,
      taskId,
      sessionId: session.id,
      media: [...(message.quote?.media ?? []), ...message.media],
      transport,
      signal,
      now: receivedAt,
      ...(onStagedBlobHash ? { onStagedBlobHash } : {}),
    });
    const quote = formatWechatQuote(message);
    return {
      message: {
        id: taskId,
        platformMessageId: message.messageId,
        platformSeq: platformSequence(message, receivedAt, index),
        peerId: message.senderId,
        receivedAt,
        platformCreatedAt: message.createdAt ?? receivedAt,
        sessionId: session.id,
        conversationEpoch: epoch,
        payloadJson: JSON.stringify({
          text: message.text,
          platformMessageId: message.messageId,
          ...(quote ? { replyContext: quote } : {}),
          attachments: staged.attachments,
          unsupportedMedia: staged.unsupportedMedia,
        } satisfies WechatTaskPayload),
        contextToken: message.contextToken,
        overloadReply: {
          outboxId: randomUUID(),
          clientId: randomUUID(),
          text: imText('imBot.text.wechat.reply.overloaded'),
        },
      },
      mediaBlobs: staged.mediaBlobs,
      mediaRefs: staged.mediaRefs,
      fileAttachments: staged.fileAttachments,
    };
  }

  async #readActiveBindingWithoutKey(db = this.#deps.getDbClient()): Promise<WechatActiveBinding | null> {
    const row = await db.queryOne<{
      bindingEpoch: string;
      cursor: string;
    }>(
      `SELECT binding_epoch AS bindingEpoch, sync_cursor AS cursor
       FROM wechat_sync_state
       WHERE is_active = 1
       LIMIT 1`,
    );
    return row ?? null;
  }

  #readDataKey(): Buffer | null {
    const raw = this.host.secrets.read(DATA_KEY_NAME);
    if (!raw) return null;
    try {
      const key = Buffer.from(raw, 'base64');
      return key.byteLength === 32 ? key : null;
    } catch {
      return null;
    }
  }

  #readCredentials(bindingEpoch: string): StoredWechatCredentials | null {
    const raw = this.host.secrets.read(`${CREDENTIAL_PREFIX}${bindingEpoch}`);
    if (!raw) return null;
    try {
      const value = JSON.parse(raw) as Partial<StoredWechatCredentials>;
      return value.bindingEpoch === bindingEpoch &&
        typeof value.botToken === 'string' &&
        value.botToken &&
        typeof value.ilinkBotId === 'string' &&
        value.ilinkBotId &&
        typeof value.userId === 'string' &&
        value.userId &&
        typeof value.baseUrl === 'string' &&
        value.baseUrl.startsWith('https://') &&
        typeof value.boundAt === 'number'
        ? (value as StoredWechatCredentials)
        : null;
    } catch {
      return null;
    }
  }

  #requireStore(): WechatTaskStore {
    this.#instance?.assertCurrent();
    this.#epoch?.scope?.assertCurrent();
    if (!this.#store) throw new Error('WECHAT_STORE_NOT_READY');
    return this.#store;
  }

  #queueLifecycle<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#lifecycleBarrier.then(operation);
    this.#lifecycleBarrier = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  #isCompatibilityRevisionCurrent(revision: number): boolean {
    return revision === this.#compatibilityRevision;
  }

  #isCompatibilityRevisionAllowed(revision: number): boolean {
    return this.#isCompatibilityRevisionCurrent(revision) && !this.#compatibilityDisabled;
  }

  #isSendEpochCurrent(bindingEpoch: string, signal: AbortSignal): boolean {
    const epoch = this.#epoch;
    try { epoch?.scope?.assertCurrent(); } catch { return false; }
    return (
      !this.#compatibilityDisabled &&
      !signal.aborted &&
      epoch?.binding.bindingEpoch === bindingEpoch &&
      epoch.signal === signal
    );
  }

  #assertSendEpochCurrent(bindingEpoch: string, signal: AbortSignal): void {
    if (!this.#isSendEpochCurrent(bindingEpoch, signal)) {
      throw new WechatIlinkError('ABORTED', 'The WeChat send epoch was stopped.', true);
    }
  }

  #isGenerationCurrent(generation: number): boolean {
    return this.#deps.isAccountGenerationCurrent(generation);
  }

  #setPollState(state: Omit<WechatBotState, 'bound'>): void {
    if (!this.#authorizationAbort) {
      this.#deferredPollState = null;
      this.#setState(state);
      return;
    }
    this.#deferredPollState = this.#epoch ? { epoch: this.#epoch, phase: state.phase, errorCode: state.errorCode } : null;
    this.#setState({ ...state, phase: this.#state.phase, errorCode: this.#state.errorCode });
  }

  #setState(state: Omit<WechatBotState, 'bound'>): void {
    this.#state = state;
    try { this.#instance?.assertDelivery?.(); } catch { return; }
    this.host.ipc.broadcast('wechatBot:state-changed', this.getState());
    const status = this.getStatus();
    for (const handler of this.#statusHandlers) handler(status);
  }

  #now(): number {
    return this.#deps.now?.() ?? Date.now();
  }
}

export const WECHAT_AUTH_BASE_URL = AUTH_BASE_URL;

export function sessionIdFor(botId: string, peerId: string): string {
  const digest = createHash('sha256').update(`${botId}\0${peerId}`).digest('hex').slice(0, 32);
  return `wechat_${digest}`;
}

function parseTaskPayload(raw: string): WechatTaskPayload {
  const value = JSON.parse(raw) as Partial<WechatTaskPayload>;
  const attachments = value.attachments ?? [];
  if (
    typeof value.text !== 'string' ||
    (value.replyContext !== undefined && typeof value.replyContext !== 'string') ||
    !Array.isArray(attachments) ||
    !attachments.every(isWechatTaskAttachment) ||
    !Array.isArray(value.unsupportedMedia) ||
    !value.unsupportedMedia.every((item) => typeof item === 'string')
  ) {
    throw new Error('WECHAT_TASK_PAYLOAD_INVALID');
  }
  return {
    text: value.text,
    ...(typeof value.platformMessageId === 'string'
      ? { platformMessageId: value.platformMessageId }
      : {}),
    ...(value.replyContext !== undefined ? { replyContext: value.replyContext } : {}),
    attachments,
    unsupportedMedia: value.unsupportedMedia,
  };
}

function prepareWechatTaskTurn(payload: WechatTaskPayload) {
  const replyPrefix = payload.replyContext
    ? buildImReplyContextBlock({ author: '引用消息', text: payload.replyContext }, payload.text)
    : '';
  return {
    text: payload.text,
    agentText: buildInboundMessageFacts({
      text: payload.text,
      hasReply: !!payload.replyContext,
      attachmentCount: payload.attachments.length,
      unavailable: payload.unsupportedMedia,
    }) + replyPrefix + payload.text,
    ...(replyPrefix ? { contextSnapshot: captureImContext({ replyPrefix, replyMessageCount: 1 }) } : {}),
  };
}

function isWechatTaskAttachment(value: unknown): value is WechatTaskAttachment {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Partial<WechatTaskAttachment>;
  return (
    (item.kind === 'image' || item.kind === 'file') &&
    (item.storage === 'cindy-media' || item.storage === 'file') &&
    typeof item.absPath === 'string' &&
    typeof item.originalName === 'string' &&
    typeof item.mimeType === 'string' &&
    (item.url === undefined || typeof item.url === 'string')
  );
}

function formatWechatQuote(message: WechatInboundMessage): string {
  const quote = message.quote;
  if (!quote) return '';
  const details = [quote.title?.trim(), quote.text?.trim()].filter((item): item is string =>
    Boolean(item),
  );
  if (quote.media.length > 0) details.push(`原消息记录含 ${quote.media.length} 个附件`);
  return details.length > 0 ? `[引用：${details.join('｜')}]` : '';
}

function platformSequence(
  message: WechatInboundMessage,
  receivedAt: number,
  index: number,
): number {
  const parsed = Number.parseInt(message.messageId, 10);
  if (Number.isSafeInteger(parsed)) return parsed;
  return (message.createdAt ?? receivedAt) * 100 + index;
}

function acceptedPollTaskIds(
  result: Awaited<ReturnType<WechatTaskStore['commitPollBatch']>>,
): ReadonlySet<string> {
  if (!result.committed) return new Set();
  const rejected = new Set(result.rejectedTaskIds);
  return new Set(result.insertedTaskIds.filter((taskId) => !rejected.has(taskId)));
}

const MAX_WECHAT_TEXT_CODE_POINTS = 3_500;
export const MAX_REPLY_IMAGES = 4;

const PERMANENT_OUTBOX_ERROR_CODES = new Set([
  'ENOENT',
  'WECHAT_FILE_EMPTY',
  'WECHAT_FILE_TOO_LARGE',
  'WECHAT_OUTBOX_MEDIA_INVALID',
  'WECHAT_OUTBOX_TASK_MISSING',
]);

function classifyOutboxSendError(error: unknown): { code: string; retryable: boolean } {
  const explicitCode =
    error instanceof Error && 'code' in error
      ? String((error as NodeJS.ErrnoException).code ?? '')
      : '';
  const localCode = explicitCode || (error instanceof Error ? error.message : '');
  if (PERMANENT_OUTBOX_ERROR_CODES.has(localCode)) {
    return { code: safeMachineCode(localCode), retryable: false };
  }
  const safe = asWechatIlinkError(error);
  return { code: safe.code, retryable: safe.retryable };
}

async function stopActiveWechatTurns(
  runner: ImTurnRunner | null,
  botContextId: string,
  peerIds: Iterable<string>,
): Promise<void> {
  if (!runner) return;
  await Promise.all(
    [...new Set(peerIds)].map((userId) => runner.stopActiveTurn({ botContextId, userId })),
  );
}

function retryDelay(attempt: number): number {
  return [1_000, 5_000, 30_000, 120_000][Math.min(Math.max(attempt - 1, 0), 3)];
}

interface OutboxMedia {
  absPath: string;
  clientId: string;
}

function parseOutboxMedia(raw: string): OutboxMedia[] {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error('WECHAT_OUTBOX_MEDIA_INVALID');
  }
  if (
    !Array.isArray(value) ||
    value.length > 4 ||
    !value.every(
      (item) =>
        item &&
        typeof item === 'object' &&
        !Array.isArray(item) &&
        typeof (item as Partial<OutboxMedia>).absPath === 'string' &&
        path.isAbsolute((item as Partial<OutboxMedia>).absPath!) &&
        typeof (item as Partial<OutboxMedia>).clientId === 'string' &&
        (item as Partial<OutboxMedia>).clientId!.length > 0,
    )
  ) {
    throw new Error('WECHAT_OUTBOX_MEDIA_INVALID');
  }
  return value as OutboxMedia[];
}

async function withOutboundWechatFile<T>(
  absPath: string,
  displayName: string | undefined,
  check: () => void,
  upload: (input: Omit<WechatUploadRequest, 'peerId'>) => Promise<T>,
  expectedFileIdentity?: { realPath: string; dev: bigint; ino: bigint },
): Promise<T> {
  if (!path.isAbsolute(absPath)) {
    throw Object.assign(new Error('WeChat outbound path must be absolute.'), {
      code: 'ENOENT',
    });
  }
  const canonical = expectedFileIdentity ? expectedFileIdentity.realPath : await fs.realpath(absPath);
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  const handle = await fs.open(canonical, flags);
  try {
    const bigStat = await handle.stat({ bigint: true });
    if (!bigStat.isFile()) {
      throw Object.assign(new Error('WeChat outbound path is not a regular file.'), {
        code: 'ENOENT',
      });
    }
    if (expectedFileIdentity) {
      if (
        bigStat.dev !== expectedFileIdentity.dev
        || bigStat.ino !== expectedFileIdentity.ino
        || (await fs.realpath(canonical)) !== expectedFileIdentity.realPath
      ) {
        throw Object.assign(new Error('WeChat outbound file identity changed.'), {
          code: 'EACCES',
        });
      }
    }
    const stat = { size: Number(bigStat.size), isFile: () => true };
    if (stat.size === 0) {
      throw Object.assign(new Error('WeChat outbound file is empty.'), {
        code: 'WECHAT_FILE_EMPTY',
      });
    }
    if (!Number.isSafeInteger(stat.size + 16)) {
      throw Object.assign(new Error('WeChat outbound file size is not representable.'), {
        code: 'WECHAT_FILE_TOO_LARGE',
      });
    }
    const fileName = sanitizeOutboundFileName(displayName ?? path.basename(absPath));
    const read = async (offset: number, length: number) => {
      check();
      const buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buffer, 0, length, offset);
      check();
      if (!bytesRead) throw new Error('WECHAT_OUTBOUND_FILE_CHANGED');
      return buffer.subarray(0, bytesRead);
    };
    const chunkSize = 256 * 1024;
    const head = await read(0, Math.min(stat.size, chunkSize));
    const candidate = detectOutboundWechatKind(head);
    const movie = candidate === 'video'
      ? head.length === stat.size ? mp4Metadata(head) : await readMovieMetadata(handle, stat.size, check)
      : undefined;
    const kind = movie?.hasVideo === false ? 'file' : candidate;
    const metadata = { fileName, kind, ...(movie?.hasVideo && movie.durationMs ? { durationMs: movie.durationMs } : {}) };
    check();
    if (head.length === stat.size) return await upload({ bytes: head, ...metadata });
    const bytes = {
      byteLength: stat.size,
      async *chunks() {
        let offset = 0;
        while (offset < stat.size) {
          const next = await read(offset, Math.min(chunkSize, stat.size - offset));
          offset += next.length;
          yield next;
        }
        const end = await handle.stat({ bigint: true });
        check();
        if (end.size !== bigStat.size || end.mtimeNs !== bigStat.mtimeNs) throw new Error('WECHAT_OUTBOUND_FILE_CHANGED');
      },
    };
    return await upload({ bytes, ...metadata });
  } finally {
    await handle.close();
  }
}

function sanitizeOutboundFileName(input: string): string {
  const value = path
    .basename(input.normalize('NFKC'))
    .replace(/\p{Cc}/gu, '_')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim()
    .slice(0, 180);
  return value || 'cindy-file.bin';
}

function detectOutboundWechatKind(bytes: Uint8Array): 'image' | 'video' | 'file' {
  const ascii = (offset: number, value: string): boolean =>
    bytes.length >= offset + value.length &&
    Array.from(value).every((char, index) => bytes[offset + index] === char.charCodeAt(0));
  if (
    (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) ||
    (bytes.length >= 8 && bytes[0] === 0x89 && ascii(1, 'PNG\r\n\u001a\n')) ||
    ascii(0, 'GIF87a') ||
    ascii(0, 'GIF89a') ||
    (ascii(0, 'RIFF') && ascii(8, 'WEBP'))
  ) {
    return 'image';
  }
  return ascii(4, 'ftyp') ? 'video' : 'file';
}

function withJitter(value: number): number {
  return Math.round(value * (0.8 + Math.random() * 0.4));
}

function taskStorageBackoff(failures: number): number {
  return RECONNECT_DELAYS_MS[Math.min(failures, RECONNECT_DELAYS_MS.length - 1)]!;
}

const STORAGE_ERROR_CODES: ReadonlySet<string> = new Set([
  'DB_TRANSPORT_NOT_SENT', 'DB_TRANSPORT_OUTCOME_UNKNOWN', 'DB_RPC_CANCELLED', 'WORKER_RPC_ERROR',
  'SQLITE_ERROR', 'SQLITE_BUSY', 'SQLITE_BUSY_RECOVERY', 'SQLITE_BUSY_SNAPSHOT', 'SQLITE_LOCKED',
  'SQLITE_INTERRUPT', 'SQLITE_NOMEM', 'SQLITE_FULL', 'SQLITE_READONLY', 'SQLITE_CANTOPEN',
  'SQLITE_IOERR', 'SQLITE_IOERR_READ', 'SQLITE_IOERR_SHORT_READ', 'SQLITE_NOTADB',
  'SQLITE_CORRUPT', 'SQLITE_CORRUPT_INDEX', 'SQLITE_SCHEMA',
]);

function storageErrorCode(error: unknown): string {
  const code = error instanceof Error ? (error as Error & { code?: unknown }).code : undefined;
  return typeof code === 'string' && STORAGE_ERROR_CODES.has(code) ? code : 'UNKNOWN';
}

function shortId(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 8);
}

function safeMachineCode(value: string): string {
  const normalized = value
    .toUpperCase()
    .replace(/[^A-Z0-9_]+/g, '_')
    .slice(0, 64);
  return normalized || 'PRE_DISPATCH_REJECTED';
}

export function wechatPreDispatchFailureText(reason: string, companion = false): string {
  if (companion && (
    reason.includes(WECHAT_TURN_PERMISSION_POLICY_UNSUPPORTED)
    || reason.includes('unsupported_turn_permission')
  )) {
    return imText('imBot.text.wechat.preDispatch.companionPermissionUnsupported');
  }
  if (reason.includes(`${WECHAT_TURN_PERMISSION_POLICY_UNSUPPORTED}:agent`)) {
    const mode = reason.split(':').pop() ?? '';
    if (mode === 'bypassPermissions' || mode === 'acceptEdits') {
      return `${ui.error.agentUnsupported}\n${ui.error.agentSwitchAlsoCheckPermissionMode}`;
    }
    return ui.error.agentUnsupported;
  }
  if (
    reason.includes(WECHAT_TURN_PERMISSION_POLICY_UNSUPPORTED) ||
    reason.includes('unsupported_turn_permission')
  ) {
    return ui.error.permissionModeUnsupported;
  }
  if (reason === 'missing_auth') {
    return imText('imBot.text.wechat.preDispatch.missingAuth');
  }
  return imText('imBot.text.wechat.preDispatch.generic');
}

function normalizeFinalOutputText(text: string): string {
  return filterWechatMarkdown(text).trim();
}

function hasWechatTaskContent(text: string, attachments: readonly WechatTaskAttachment[]): boolean {
  return text.trim().length > 0 || attachments.length > 0;
}

function formatWechatInteractionPrompt(request: InteractionRequest, words = localizedReplyWords()): string {
  if (request.kind === 'permission') {
    const unavailable = autoReviewUnavailablePromptLine(request);
    const preview = permissionOperationPreview(request);
    const title = imText('imBot.text.wechat.interaction.permissionTitle', {
      tool: request.displayName ?? request.toolName,
    });
    return `${title}
${permissionPromptDescription(request) ?? ''}
${unavailable ? `${unavailable}\n` : ''}${preview ? `${imText('imBot.text.wechat.interaction.operationPreview', { preview })}\n` : ''}${imText('imBot.text.wechat.interaction.permissionReplyHint', words)}`;
  }
  if (request.kind === 'plan_review') {
    const plan = request.plan.length > 6_000 ? `${request.plan.slice(0, 6_000)}…` : request.plan;
    return imText('imBot.text.wechat.interaction.planReview', { plan, ...words });
  }
  const question = request.questions[0];
  if (!question) return imText('imBot.text.wechat.interaction.askNoQuestion');
  const options = (question.options ?? [])
    .slice(0, 9)
    .map((option, index) => `${index + 1}. ${option.label}`)
    .join('\n');
  return imText('imBot.text.wechat.interaction.askQuestion', {
    question: question.question,
    options: options ? `\n${options}\n` : '',
  });
}

function defaultWechatInteractionDecision(
  request: InteractionRequest,
  reason: string,
): InteractionDecision {
  if (request.kind === 'ask_user_question') {
    return { kind: 'ask_user_question', answers: {}, dismissed: true };
  }
  if (request.kind === 'plan_review') {
    return { kind: 'plan_review', behavior: 'deny', reason, dismissed: true };
  }
  return { kind: 'permission', behavior: 'deny', reason };
}

function parseWechatInteractionReply(
  request: InteractionRequest,
  rawText: string,
  words: ReplyWords = localizedReplyWords(),
): InteractionDecision | null {
  const text = rawText.trim();
  if (!text) return null;
  const normalized = text.toLowerCase();
  const is = (fixed: string[], localized: string) => matchesReplyWord(normalized, fixed, localized);
  if (request.kind === 'permission') {
    if (is(['允许', '同意', '确认', 'allow', 'yes', 'y'], words.allow)) {
      return { kind: 'permission', behavior: 'allow' };
    }
    if (is(['拒绝', '不允许', '取消', 'deny', 'no', 'n'], words.deny)) {
      return { kind: 'permission', behavior: 'deny', reason: 'wechat_user_denied' };
    }
    return null;
  }
  if (request.kind === 'plan_review') {
    if (is(['批准', '同意', '确认', '继续', 'approve', 'allow', 'yes', 'y'], words.approve)) {
      return { kind: 'plan_review', behavior: 'allow' };
    }
    if (is(['拒绝', '取消', 'deny', 'no', 'n'], words.deny)) {
      return { kind: 'plan_review', behavior: 'deny', reason: 'wechat_user_denied', dismissed: true };
    }
    return null;
  }
  const question = request.questions[0];
  if (!question) return { kind: 'ask_user_question', answers: {} };
  const index = Number.parseInt(text, 10);
  const option = Number.isInteger(index) && index >= 1 ? question.options?.[index - 1] : undefined;
  return {
    kind: 'ask_user_question',
    answers: { [question.question]: option?.label ?? text },
  };
}

function authorizationCancelPhase(hasEpoch: boolean, hasBinding: boolean): WechatBotPhase {
  if (hasEpoch) return 'connected';
  return hasBinding ? 'needs_reauth' : 'disconnected';
}

function machineErrorCode(error: unknown): string {
  return error instanceof Error ? safeMachineCode(error.message) : 'unknown_error';
}

export const __testing = {
  parseTaskPayload,
  prepareWechatTaskTurn,
  formatWechatQuote,
  activePeerIdForSession,
  acceptedPollTaskIds,
  authorizationCancelPhase,
  classifyOutboxSendError,
  hasWechatTaskContent,
  normalizeFinalOutputText,
  formatWechatInteractionPrompt,
  parseWechatInteractionReply,
  stopActiveWechatTurns,
  wechatPreDispatchFailureText,
};

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      resolve();
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function createDomesticWechatOperations(im: WechatIM, deps: {
  ownerRoot(owner: string): string;
  committed?(): void;
  withLocks<T>(ids: string[], run: () => Promise<T>): Promise<T>;
  botActive(id: string): Promise<boolean>;
  changed(owner: string, state: ReturnType<typeof readWechatChannelSettings>): void;
}): DomesticWechatPorts {
  async function change(request: DomesticImScope, botId?: string | null, allowReassign = false, selected?: string) {
    const scope = im.operationScope(request)!;
    const check = () => scope.assertCurrent();
    const deliver = () => {
      if (deps.committed) deps.committed();
      if (!deps.committed || scope !== request) (scope.assertDelivery ?? scope.assertCurrent).call(scope);
    };
    check();
    const root = deps.ownerRoot(scope.owner);
    const original = captureWechatSettings(root);
    const previous = original.state.companionBotId;
    const ids = [...new Set([botId, previous].filter((id): id is string => !!id))].sort();
    const result = await deps.withLocks(ids, async () => {
      check();
      if (botId && !await deps.botActive(botId)) throw new Error('BOT_INACTIVE');
      check();
      original.check();
      if (botId && previous && previous !== botId && !allowReassign) throw new Error('WECHAT_COMPANION_IN_USE');
      if (botId === undefined) {
        return im.resetWorkingDirectory(() => selected === undefined
          ? resetWechatWorkingDir(root, check, original)
          : writeWechatWorkingDir(selected, root, check, original));
      }
      let state: ReturnType<typeof readWechatChannelSettings> | undefined;
      await im.updateCompanionBinding(() => {
        state = writeWechatCompanionBinding(botId, root, check, original);
      }, { scope: request, committed: deliver });
      if (!state) throw new Error('WECHAT_BINDING_CHANGED');
      return state;
    });
    deliver();
    deps.changed(scope.owner, result);
    deliver();
    return result;
  }
  async function setSyncDesktopReplies(request: DomesticImScope, enabled: boolean) {
    const scope = im.operationScope(request)!;
    const check = () => scope.assertCurrent();
    const deliver = () => {
      if (deps.committed) deps.committed();
      if (!deps.committed || scope !== request) (scope.assertDelivery ?? scope.assertCurrent).call(scope);
    };
    check();
    const root = deps.ownerRoot(scope.owner);
    const original = captureWechatSettings(root);
    const previous = original.state.companionBotId;
    const result = await deps.withLocks(previous ? [previous] : [], async () => {
      check();
      original.check();
      return im.resetWorkingDirectory(() => writeWechatSyncDesktopReplies(enabled, root, check, original));
    });
    deliver();
    deps.changed(scope.owner, result);
    deliver();
    return result;
  }
  async function setLongTaskProcessingNotice(request: DomesticImScope, enabled: boolean) {
    const scope = im.operationScope(request)!;
    const check = () => scope.assertCurrent();
    const deliver = () => {
      if (deps.committed) deps.committed();
      if (!deps.committed || scope !== request) (scope.assertDelivery ?? scope.assertCurrent).call(scope);
    };
    check();
    const root = deps.ownerRoot(scope.owner);
    const original = captureWechatSettings(root);
    const previous = original.state.companionBotId;
    const result = await deps.withLocks(previous ? [previous] : [], async () => {
      check();
      original.check();
      return im.resetWorkingDirectory(() => writeWechatLongTaskProcessingNotice(enabled, root, check, original));
    });
    deliver();
    deps.changed(scope.owner, result);
    deliver();
    return result;
  }
  return {
    state: () => im.getState(),
    authorize: (scope, openUrl) => im.authorize(scope.signal, { scope, openUrl, ownerRoot: deps.ownerRoot(scope.owner) }),
    cancel: scope => im.cancelAuthorization(scope),
    unbind: scope => im.unbind(scope, deps.ownerRoot(scope.owner), deps.committed),
    setCompanion: (botId, allowReassign, scope) => change(scope, botId, allowReassign),
    setSyncDesktopReplies: (enabled, scope) => Promise.resolve().then(() => setSyncDesktopReplies(scope, enabled)),
    setLongTaskProcessingNotice: (enabled, scope) => Promise.resolve().then(() => setLongTaskProcessingNotice(scope, enabled)),
    resetWorkingDirectory: scope => Promise.resolve().then(() => change(scope)),
    setWorkingDirectory: (selected, scope) => Promise.resolve().then(() => change(scope, undefined, false, selected)),
  };
}

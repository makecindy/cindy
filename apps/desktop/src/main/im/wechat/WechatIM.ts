import { findImQuestionReply } from '../shared/questionPresentation';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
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
  WECHAT_MEDIA_MAX_BYTES,
  WechatIlinkError,
  type WechatAuthorizationEvent,
  type WechatCredentials,
  type WechatInboundMessage,
  type WechatTransport,
} from '@cindy/wechat-ilink';
import type { InteractionDecision, InteractionRequest } from '@cindy/maker-core';
import type { SharedPermission } from '../../maker-ipc/sharedPermission';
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
import { imText } from '../shared/imText.desktop';
import { getResolvedMainLocale } from '../../i18n.desktop';
import { modernLocaleOf } from '../../../shared/locale';
import { localizedReplyWords, matchesReplyWord, type ReplyWords } from '../shared/replyWords';
import { ui } from './uiText';
import { countQueuedWechatTasks, WechatTaskStore, type WechatActiveBinding, type WechatTask } from './taskStore';
import type { WechatExpiryHistoryRow } from '../../localDb/client/tx/types';
import type { DbClient } from '../../localDb/client/DbClient';
import {
  removeUncommittedWechatFiles,
  removeReleasedWechatFiles,
  stageWechatTaskMedia,
  type WechatTaskAttachment,
} from './mediaStaging';

const CREDENTIAL_PREFIX = 'wechat_credentials_';
const DATA_KEY_NAME = 'wechat_data_key_v1';
// This is an attribution threshold for queued output, not an inbound task TTL.
const DELAYED_REPLY_NOTICE_AFTER_MS = 30 * 60_000;
const AUTH_BASE_URL = 'https://ilinkai.weixin.qq.com';
const EMPTY_POLL_DELAY_MS = 100;
const IDLE_PUMP_DELAY_MS = 200;
const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const;
const SEND_REJECTION_THRESHOLD = 3;
const SEND_REJECTION_WINDOW_MS = 5 * 60 * 1000;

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
  /** Optional for queued messages saved by older clients. */
  replyContext?: string;
  attachments: WechatTaskAttachment[];
  unsupportedMedia: string[];
}

interface ActiveTask {
  task: WechatTask;
  routeSessionId?: string;
  terminalCommitted: boolean;
  /**
   * Set once this task's own Agent turn passed its accept gate. Until then the
   * session may be running someone else's turn (for example a desktop turn on a
   * wired companion), so stopping the connection must not stop it.
   */
  ownsTurn?: boolean;
}

function activePeerIdForSession<T extends { routeSessionId?: string; task: { sessionId: string } }>(
  activeTasks: ReadonlyMap<string, T>,
  sessionId: string | undefined,
): string | null {
  if (!sessionId) return null;
  const peers = [...activeTasks.entries()]
    .filter(([, active]) => (active.routeSessionId ?? active.task.sessionId) === sessionId)
    .map(([peerId]) => peerId);
  return peers.length === 1 ? peers[0]! : null;
}

class SendRejectionHealth {
  #evidence: { bindingEpoch: string; firstAt: number; count: number } | null = null;

  recordFailure(bindingEpoch: string, error: unknown, now: number): boolean {
    if (asWechatIlinkError(error).code !== 'SEND_REJECTED') return false;
    const evidence = this.#evidence;
    if (
      !evidence ||
      evidence.bindingEpoch !== bindingEpoch ||
      now - evidence.firstAt > SEND_REJECTION_WINDOW_MS
    ) {
      this.#evidence = { bindingEpoch, firstAt: now, count: 1 };
      return false;
    }
    evidence.count += 1;
    return evidence.count >= SEND_REJECTION_THRESHOLD;
  }

  recordSuccess(bindingEpoch: string): void {
    if (this.#evidence?.bindingEpoch === bindingEpoch) this.#evidence = null;
  }

  reset(): void {
    this.#evidence = null;
  }
}

interface PendingWechatInteraction {
  request: InteractionRequest;
  words: ReplyWords;
  resolve: (decision: InteractionDecision) => void;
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

export interface WechatIMDeps {
  host: IMHost;
  getDbClient(): DbClient;
  createTransport(args: {
    credentials: StoredWechatCredentials | null;
    onAuthorizationEvent?: (event: WechatAuthorizationEvent) => void;
  }): WechatTransport;
  openAuthorizationUrl(url: string): Promise<void>;
  captureAccountGeneration(): number | null;
  isAccountGenerationCurrent(generation: number): boolean;
  isCompatibilityDisabled(): boolean;
  now?: () => number;
}

/**
 * Main-process personal WeChat connector.
 *
 * The class implements the rich interface only because the existing shared
 * turn runner still carries legacy card methods in its adapter type. Its
 * output driver is always `chunked-text`; every card method fails loudly so a
 * future regression cannot silently send a fake card over personal WeChat.
 */
export class WechatIM extends BaseIM implements RichChannelIM {
  readonly #deps: WechatIMDeps;
  readonly #statusHandlers = new Set<(status: IMStatus) => void>();
  readonly #messageHandlers = new Set<(event: IMMessageEvent) => void>();
  readonly #activeTasks = new Map<string, ActiveTask>();
  readonly #pendingInteractions = new Map<string, PendingWechatInteraction>();
  #state: Omit<WechatBotState, 'bound'> = { phase: 'disconnected', queuedTasks: 0 };
  #hasBinding = false;
  #store: WechatTaskStore | null = null;
  #turnRuntime: TurnRuntime | null = null;
  #epoch: {
    binding: WechatActiveBinding;
    credentials: StoredWechatCredentials;
    transport: WechatTransport;
    abort: AbortController;
    /**
     * Aborted only when this epoch's authorization is invalidated (repeated
     * send rejection, replaced/expired credential, policy disable). It fences
     * poll commits; an ordinary stop aborts only `abort` so a poll that already
     * returned still persists under its original identity.
     */
    invalidation: AbortController;
    drain: Promise<void>;
    generation: number;
  } | null = null;
  #authorizationAbort: AbortController | null = null;
  #nextExpiryCheckAt = 0;
  #pollBarrier: Promise<void> = Promise.resolve();
  #compatibilityDisabled = false;
  #compatibilityRevision = 0;
  #lifecycleBarrier: Promise<void> = Promise.resolve();
  readonly #sendRejectionHealth = new SendRejectionHealth();
  /**
   * Binding whose credentials this process saw rejected, replaced or expired.
   * Every restart path goes through #startEpoch, which refuses this binding so a
   * companion change or policy toggle cannot report the dead credentials as
   * connected. A successful reauthorization creates a new binding epoch.
   */
  #authInvalidated: { bindingEpoch: string; errorCode: string } | null = null;

  constructor(deps: WechatIMDeps) {
    super('wechat', deps.host);
    this.#deps = deps;
    this.#compatibilityDisabled = deps.isCompatibilityDisabled();
  }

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

  /** Change routing between messages, or cancel pending input when its companion is deleted. */
  updateCompanionBinding(update: () => void, options: { cancelPendingIf?: () => boolean } = {}): Promise<void> {
    return this.#queueLifecycle(async () => {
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
      await this.#stopEpoch();
      let updated = false;
      try {
        if (cancelPending) {
          if (!options.cancelPendingIf?.()) throw new Error('WECHAT_BINDING_CHANGED');
          // Deletion must also settle a disabled/offline connection's durable inbox.
          if (binding) {
            const stopped = await db.tx('wechatStopAll', {
              expiryNotice: imText('imBot.text.wechat.reply.queueExpired'),
              bindingEpoch: binding.bindingEpoch, now: this.#now(),
              errorCode: 'COMPANION_DELETED', cancelPending: true,
            });
            this.#publishExpiryHistory(stopped?.history, generation);
            // Retaining task history must not retain cancelled inbox files.
            // Promoted attachments belong to that history and stay untouched.
            const released = await db.query<{ absPath: string }>(
              `SELECT abs_path AS absPath FROM wechat_file_attachments
               WHERE binding_epoch = ? AND status = 'released'`,
              [binding.bindingEpoch],
            );
            await removeReleasedWechatFiles(released.map(({ absPath }) => absPath));
          }
        }
        // A poll already in flight may have persisted a message while we drained it.
        if (!cancelPending && binding && await countQueuedWechatTasks(db, binding.bindingEpoch)) {
          throw new Error('WECHAT_CONNECTION_BUSY');
        }
        // End the old route's background-output listeners before reusing this transport.
        await this.#turnRuntime?.runner.disposeAllSessions();
        update();
        updated = true;
      } finally {
        // A failed deletion cleanup must not resume work against an archived teammate.
        if ((!cancelPending || updated) && epoch && this.#isCompatibilityRevisionAllowed(revision)) {
          const binding = await this.#requireStore().getActiveBinding();
          if (binding) await this.#startEpoch(binding, epoch.credentials, revision);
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
      this.#epoch?.invalidation.abort();
      this.#epoch?.abort.abort();
      this.#setState({
        phase: 'disabled_by_policy',
        queuedTasks: this.#state.queuedTasks,
      });
    }
    return this.#queueLifecycle(() => this.#applyCompatibilityDisabled(disabled, revision));
  }

  async #applyCompatibilityDisabled(disabled: boolean, revision: number): Promise<void> {
    if (revision !== this.#compatibilityRevision || disabled !== this.#compatibilityDisabled)
      return;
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
    const active = await this.#readActiveBindingWithoutKey();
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
      this.#store = new WechatTaskStore(this.#deps.getDbClient(), key);
      const stopped = await this.#store.stopAll({
        expiryNotice: imText('imBot.text.wechat.reply.queueExpired'),
        bindingEpoch: active.bindingEpoch,
        now: this.#now(),
        errorCode: 'PROCESS_RESTARTED',
      });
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
      await this.#stopEpoch();
      this.#store?.destroy();
      this.#store = null;
      this.#activeTasks.clear();
      this.#hasBinding = false;
      this.#setState({ phase: 'disconnected', queuedTasks: 0 });
    });
  }

  registerIpc(): void {
    // Registered in Desktop Main with a trusted-renderer sender check.
  }

  async authorize(signal?: AbortSignal): Promise<{ started: true }> {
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
    this.cancelAuthorization();
    const abort = new AbortController();
    this.#authorizationAbort = abort;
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
        if (event.status === 'waiting' || event.status === 'scanned') {
          this.#setState({ ...this.#state, phase: 'waiting_confirmation' });
        } else if (event.status === 'qr-refreshed') {
          void this.#deps.openAuthorizationUrl(event.challenge.qrCodeUrl);
        }
      },
    });

    void (async () => {
      try {
        const challenge = await transport.beginAuthorization(abort.signal);
        if (
          this.#authorizationAbort !== abort ||
          !this.#isGenerationCurrent(generation) ||
          !this.#isCompatibilityRevisionAllowed(compatibilityRevision)
        ) {
          return;
        }
        this.#setState({ ...this.#state, phase: 'waiting_confirmation' });
        await this.#deps.openAuthorizationUrl(challenge.qrCodeUrl);
        const credentials = await transport.waitAuthorization(challenge, abort.signal);
        if (
          this.#authorizationAbort !== abort ||
          !this.#isGenerationCurrent(generation) ||
          !this.#isCompatibilityRevisionAllowed(compatibilityRevision)
        ) {
          return;
        }
        await this.#queueLifecycle(() =>
          this.#activateAuthorizedCredentials(credentials, generation, compatibilityRevision),
        );
      } catch (error) {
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
        if (this.#authorizationAbort === abort) this.#authorizationAbort = null;
      }
    })();
    return { started: true };
  }

  cancelAuthorization(): void {
    this.#authorizationAbort?.abort();
    this.#authorizationAbort = null;
    if (this.#state.phase === 'authorizing' || this.#state.phase === 'waiting_confirmation') {
      this.#setState({
        ...this.#state,
        phase: authorizationCancelPhase(Boolean(this.#epoch && !this.#epoch.abort.signal.aborted), this.#hasBinding),
      });
    }
  }

  unbind(): Promise<void> {
    this.cancelAuthorization();
    return this.#queueLifecycle(() => this.#unbind());
  }

  async #unbind(): Promise<void> {
    const active = this.#epoch?.binding ?? (await this.#readActiveBindingWithoutKey());
    if (!active) {
      this.#setState({
        phase: this.#compatibilityDisabled ? 'disabled_by_policy' : 'disconnected',
        queuedTasks: 0,
      });
      return;
    }
    const key = this.#readDataKey();
    if (!key) throw new Error('WECHAT_DATA_KEY_UNAVAILABLE');
    const store = this.#store ?? new WechatTaskStore(this.#deps.getDbClient(), key);
    // Stop the live agent turn while its binding is still valid. Closing the
    // rows first lets a late terminal callback race with cleanup and leaves
    // the attached Desktop session running after the user has unbound.
    await this.#stopEpoch();
    await store.closeBindingEpoch(active.bindingEpoch, this.#now());
    const cleanup = await store.unbindCleanup(active.bindingEpoch);
    await removeReleasedWechatFiles(cleanup.filePaths);
    this.host.secrets.remove(`${CREDENTIAL_PREFIX}${active.bindingEpoch}`);
    this.host.secrets.remove(DATA_KEY_NAME);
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

  async sendText(userId: string, text: string): Promise<{ messageId: string }> {
    const active = this.#activeTasks.get(userId);
    const epoch = this.#epoch;
    if (!epoch || this.#compatibilityDisabled || epoch.abort.signal.aborted) {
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
    const clientId = randomUUID();
    await this.#runSendOperation(epoch.binding.bindingEpoch, epoch.abort.signal, () =>
      epoch.transport.sendMessage(
        {
          peerId: userId,
          text,
          contextToken,
          clientId,
        },
        epoch.abort.signal,
      ),
    );
    return { messageId: clientId };
  }

  async getMostRecentPeerId(): Promise<string | null> {
    const epoch = this.#epoch;
    if (!epoch || this.#compatibilityDisabled || epoch.abort.signal.aborted) return null;
    return this.#requireStore().getMostRecentPeer(epoch.binding.bindingEpoch);
  }

  /** Main-only delivery snapshot; credentials and reply context never leave the transport. */
  async getOwnerDeliveryTarget(): Promise<{
    receiver: string; bindingEpoch: string; isCurrent: () => boolean;
  } | null> {
    const epoch = this.#epoch;
    const isCurrent = () => !!epoch && this.#epoch === epoch
      && !this.#compatibilityDisabled && !epoch.abort.signal.aborted
      && this.#state.phase === 'connected';
    if (!epoch || !isCurrent() || !epoch.credentials.userId) return null;
    const receiver = epoch.credentials.userId;
    const context = await this.#requireStore().getLatestPeerContext({
      bindingEpoch: epoch.binding.bindingEpoch, peerId: receiver,
    }).catch(error => {
      // Teardown clears the store's key while an in-flight read may still finish.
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
    options?: { timeoutMs?: number; sharedPermission?: SharedPermission },
  ): Promise<InteractionDecision> {
    const shared = options?.sharedPermission;
    if (shared?.decision) return shared.result;
    if (request.kind === 'permission'
      && this.#turnRuntime?.runner.companionBotIdFor?.(this.#epoch?.credentials.ilinkBotId ?? '')
      && !this.isOwner(userId)) {
      // The router already mirrors permissions to the owner's Desktop/mobile.
      // A guest must never receive a prompt or a pending WeChat reply slot.
      // The shared route owns cancellation/timeout; without it, fail closed.
      return shared ? shared.result
        : defaultWechatInteractionDecision(request, 'desktop_confirmation_not_installed');
    }
    const previous = this.#pendingInteractions.get(userId);
    if (previous) {
      clearTimeout(previous.timer);
      previous.resolve(
        defaultWechatInteractionDecision(previous.request, 'replaced_by_new_request'),
      );
    }

    let resolvePending!: (decision: InteractionDecision) => void;
    const result = new Promise<InteractionDecision>((resolve) => {
      resolvePending = resolve;
    });
    const settle = (decision: InteractionDecision) => shared ? shared.decide(decision) : resolvePending(decision);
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
      await this.sendText(userId, formatWechatInteractionPrompt(request, words));
      if (shared) void shared.result.then((decision) => this.sendText(userId,
        permissionOutcomeText(decision, request.kind === 'permission' ? request.toolName : undefined),
      )).catch(() => {});
    } catch {
      const pending = this.#pendingInteractions.get(userId);
      if (pending?.request.requestId === request.requestId) {
        clearTimeout(pending.timer);
        this.#pendingInteractions.delete(userId);
      }
      // Denial reasons are classified by exact/prefix match. Raw Error.message
      // is not a system code and would be presented as a user rejection.
      return shared ? shared.result : defaultWechatInteractionDecision(request, 'wechat_interaction_send_failed');
    }
    return result;
  }

  /**
   * Resolve only the exact pending request owned by the central interaction
   * route. Request-id matching prevents a late timeout/release from cancelling
   * a newer one-shot confirmation for the same WeChat peer.
   */
  cancelTextInteraction(userId: string, requestId: string, decision: InteractionDecision): boolean {
    const pending = this.#pendingInteractions.get(userId);
    if (!pending || pending.request.requestId !== requestId) return false;
    clearTimeout(pending.timer);
    this.#pendingInteractions.delete(userId);
    pending.resolve(decision);
    return true;
  }

  sendMarkdownText(userId: string, markdown: string): Promise<{ messageId: string }> {
    return this.sendText(userId, filterWechatMarkdown(markdown));
  }

  async sendFile(userId: string, absPath: string, displayName?: string): Promise<SendFileResult> {
    const epoch = this.#epoch;
    if (!epoch || this.#compatibilityDisabled || epoch.abort.signal.aborted) {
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
    let uploadedSuccessfully = false;
    try {
      const local = await readOutboundWechatFile(absPath, displayName);
      if (this.#compatibilityDisabled || epoch.abort.signal.aborted) {
        return { ok: false, reason: 'SEND_FAIL' };
      }
      const uploaded = await this.#runSendOperation(
        epoch.binding.bindingEpoch,
        epoch.abort.signal,
        () =>
          epoch.transport.uploadMedia(
            {
              peerId: userId,
              bytes: local.bytes,
              fileName: local.fileName,
              kind: local.kind,
            },
            epoch.abort.signal,
          ),
        { recordSuccess: false },
      );
      uploadedSuccessfully = true;
      if (this.#compatibilityDisabled || epoch.abort.signal.aborted) {
        return { ok: false, reason: 'SEND_FAIL' };
      }
      const clientId = randomUUID();
      await this.#runSendOperation(epoch.binding.bindingEpoch, epoch.abort.signal, () =>
        epoch.transport.sendMedia(
          {
            peerId: userId,
            contextToken,
            clientId,
            uploaded,
          },
          epoch.abort.signal,
        ),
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
      return { ok: false, reason: uploadedSuccessfully ? 'SEND_FAIL' : 'UPLOAD_FAIL' };
    }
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
    const chunks = chunkWechatText(normalizeFinalOutputText(output.text));
    // 持久终态需要一个 outbox 项；发送器跳过空 text，仍投递附件并确认任务完成。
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
      outbox: chunks.map((chunk, index) => ({
        id: randomUUID(),
        clientId: randomUUID(),
        kind,
        chunkIndex: index,
        text: chunk,
        ...(index === 0 && output.mediaAbsPaths?.length
          ? {
              mediaJson: JSON.stringify(
                output.mediaAbsPaths.slice(0, 4).map((absPath) => ({
                  absPath,
                  clientId: randomUUID(),
                })),
              ),
            }
          : {}),
      })),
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
  ): Promise<void> {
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
    if (!this.host.secrets.write(DATA_KEY_NAME, Buffer.from(key).toString('base64'))) {
      throw new Error('WECHAT_DATA_KEY_WRITE_FAILED');
    }
    if (!this.host.secrets.write(`${CREDENTIAL_PREFIX}${bindingEpoch}`, JSON.stringify(stored))) {
      throw new Error('WECHAT_CREDENTIAL_WRITE_FAILED');
    }
    const store = this.#store ?? new WechatTaskStore(this.#deps.getDbClient(), key);
    this.#store = store;
    const previous = await store.getActiveBinding();
    const activated = await store.activateBindingEpoch({
      bindingEpoch,
      expectedActiveEpoch: previous?.bindingEpoch ?? null,
      now: this.#now(),
    });
    if (
      !activated.activated ||
      !this.#isGenerationCurrent(generation) ||
      !this.#isCompatibilityRevisionAllowed(compatibilityRevision)
    ) {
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
    await this.#stopEpoch();
    if (previous) {
      await store.closeBindingEpoch(previous.bindingEpoch, this.#now());
      const cleanup = await store.unbindCleanup(previous.bindingEpoch);
      await removeReleasedWechatFiles(cleanup.filePaths);
      this.host.secrets.remove(`${CREDENTIAL_PREFIX}${previous.bindingEpoch}`);
    }
    if (!this.#isCompatibilityRevisionAllowed(compatibilityRevision)) return;
    await this.#startEpoch({ bindingEpoch, cursor: '' }, stored, compatibilityRevision);
  }

  async #startEpoch(
    binding: WechatActiveBinding,
    credentials: StoredWechatCredentials,
    compatibilityRevision: number,
  ): Promise<void> {
    if (!this.#isCompatibilityRevisionAllowed(compatibilityRevision)) return;
    if (binding.bindingEpoch === this.#authInvalidated?.bindingEpoch) {
      this.#setState({
        ...this.#state,
        phase: 'needs_reauth',
        errorCode: this.#authInvalidated.errorCode,
      });
      return;
    }
    this.#sendRejectionHealth.reset();
    const generation = this.#deps.captureAccountGeneration();
    if (generation === null) throw new Error('WECHAT_ACCOUNT_SCOPE_CLOSED');
    const abort = new AbortController();
    const invalidation = new AbortController();
    const transport = this.#deps.createTransport({ credentials });
    try {
      await transport.notifyStart(abort.signal);
    } catch (error) {
      if (abort.signal.aborted) return;
      this.log.warn('WeChat start notification failed; continuing with polling', {
        code: machineErrorCode(error),
      });
    }
    if (
      abort.signal.aborted ||
      !this.#isGenerationCurrent(generation) ||
      !this.#isCompatibilityRevisionAllowed(compatibilityRevision)
    ) {
      return;
    }
    this.#nextExpiryCheckAt = 0;
    const drain = Promise.allSettled([
      this.#pollLoop(binding, transport, abort.signal, invalidation.signal, generation),
      this.#taskPump(binding, abort.signal, generation),
      this.#outboxLoop(binding, transport, abort.signal, generation),
    ]).then(() => undefined);
    const epoch = { binding, credentials, transport, abort, invalidation, drain, generation };
    this.#epoch = epoch;
    const queuedTasks = await this.#requireStore().countQueuedTasks(binding.bindingEpoch);
    if (
      this.#epoch !== epoch ||
      abort.signal.aborted ||
      binding.bindingEpoch === this.#authInvalidated?.bindingEpoch ||
      !this.#isCompatibilityRevisionAllowed(compatibilityRevision)
    ) {
      // The exact epoch was already rejected or replaced (for example by a
      // needs_reauth transition, including a first poll that reported the
      // credentials replaced). Do not stop a newer epoch and do not overwrite
      // the needs_reauth state.
      return;
    }
    this.#setState({
      phase: 'connected',
      connectedAt: this.#now(),
      queuedTasks,
    });
  }

  async #stopEpoch(): Promise<void> {
    const epoch = this.#epoch;
    this.#sendRejectionHealth.reset();
    if (!epoch) return;
    epoch.abort.abort();
    await this.#cancelEpochInteractionsAndTurns(epoch);
    await epoch.drain;
    // A returned poll can still resolve routes and persist its batch while
    // draining. Keep its bot/owner identity until that work has settled.
    this.#epoch = null;
    try {
      await epoch.transport.notifyStop(new AbortController().signal);
    } catch (error) {
      this.log.warn('WeChat stop notification failed', {
        code: machineErrorCode(error),
      });
    }
    this.#activeTasks.clear();
  }

  async #cancelEpochInteractionsAndTurns(epoch: {
    binding: WechatActiveBinding;
    credentials: StoredWechatCredentials;
    transport: WechatTransport;
    abort: AbortController;
    drain: Promise<void>;
    generation: number;
  }): Promise<void> {
    for (const [peerId, pending] of this.#pendingInteractions) {
      clearTimeout(pending.timer);
      pending.resolve(defaultWechatInteractionDecision(pending.request, 'wechat_binding_stopped'));
      this.#pendingInteractions.delete(peerId);
    }
    // Only turns a WeChat task actually started are ours to stop. An undispatched
    // task withdraws itself: the aborted epoch fails its accept gate.
    await stopActiveWechatTurns(
      this.#turnRuntime?.runner ?? null,
      epoch.credentials.ilinkBotId,
      [...this.#activeTasks].filter(([, active]) => active.ownsTurn).map(([peerId]) => peerId),
    );
  }

  async #pollLoop(
    binding: WechatActiveBinding,
    transport: WechatTransport,
    signal: AbortSignal,
    invalidation: AbortSignal,
    generation: number,
  ): Promise<void> {
    // A send rejection can abort this epoch while a poll batch is already in
    // flight. The continuation below must not then publish a 'connected'
    // phase and hide the needs_reauth transition that stopped the epoch.
    const isCurrent = () =>
      this.#isSendEpochCurrent(binding.bindingEpoch, signal) &&
      this.#isGenerationCurrent(generation);
    // Persisting a returned batch is gated only by invalidation: if
    // invalidation wins, the batch never lands (the commit fence makes this
    // atomic against the SQLite worker). An ordinary stop (dispose, companion
    // switch) still persists a poll that already returned, while this epoch's
    // bot/owner identity is retained until drain; post-commit side effects
    // stay gated by isCurrent().
    const canCommit = () =>
      !invalidation.aborted &&
      !this.#compatibilityDisabled &&
      this.#epoch?.binding.bindingEpoch === binding.bindingEpoch &&
      this.#isGenerationCurrent(generation);
    const isCompanionGuest = (senderId: string) =>
      !!this.#turnRuntime?.runner.companionBotIdFor?.(this.#epoch?.credentials.ilinkBotId ?? '')
      && !this.isOwner(senderId);
    let cursor = binding.cursor;
    let failures = 0;
    while (!signal.aborted && this.#isGenerationCurrent(generation)) {
      try {
        const result = await transport.poll(cursor, signal);
        if (!canCommit()) return;
        const now = this.#now();
        const preparations = await Promise.allSettled(
          result.messages.map((message, index) =>
            this.#toTaskInput(binding.bindingEpoch, message, transport, signal, now, index),
          ),
        );
        const preparedInputs = preparations.flatMap((item) =>
          item.status === 'fulfilled' ? [item.value] : [],
        );
        const failed = preparations.find((item) => item.status === 'rejected');
        if (failed) {
          await removeUncommittedWechatFiles(
            preparedInputs.flatMap((input) => input.fileAttachments),
            new Set(),
          );
          throw failed.reason;
        }
        const interactionIndexes = new Set(
          result.messages
            .map((message, index) =>
              (this.#pendingInteractions.has(message.senderId) || findImQuestionReply(this, message)) &&
              message.text.trim() !== '/stop' &&
              message.text.trim() !== '/stop all'
                ? index
                : -1,
            )
            .filter((index) => index >= 0),
        );
        const normalPreparedInputs = preparedInputs.filter(
          (_input, index) => !interactionIndexes.has(index),
        );
        const inputs = normalPreparedInputs.map((input) => input.message);
        const mediaBlobs = normalPreparedInputs.flatMap((input) => input.mediaBlobs);
        const mediaRefs = normalPreparedInputs.flatMap((input) => input.mediaRefs);
        const fileAttachments = normalPreparedInputs.flatMap((input) => input.fileAttachments);
        const allFileAttachments = preparedInputs.flatMap((input) => input.fileAttachments);
        if (!canCommit()) {
          await removeUncommittedWechatFiles(allFileAttachments, new Set());
          return;
        }
        let releasePollBarrier!: () => void;
        this.#pollBarrier = new Promise<void>((resolve) => {
          releasePollBarrier = resolve;
        });
        const commitFence = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
        let committed;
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
            signal: invalidation,
            commitFence,
            controlCommands: result.messages.flatMap((message, index) => {
              const command = message.text.trim();
              if (command !== '/stop' && command !== '/stop all') return [];
              // A companion guest cannot stop the owner's work.
              if (isCompanionGuest(message.senderId)) return [];
              return [{
                commandTaskId: preparedInputs[index]!.message.id,
                ...(command === '/stop' ? { peerId: message.senderId } : {}),
              }];
            }),
            pollEffects: result.messages.map((message) => ({
              peerId: message.senderId,
              contextToken: message.contextToken,
            })),
          });
          if (committed.committed) this.#publishExpiryHistory(committed.history, generation);
          await removeUncommittedWechatFiles(allFileAttachments, acceptedPollTaskIds(committed));
          if (committed.committed && committed.insertedTaskIds.length > 0) this.#nextExpiryCheckAt = 0;
          // Reply contexts were refreshed inside the batch transaction (pollEffects).
          if (!committed.committed || !isCurrent()) return;
          if (committed.committed) {
            for (let index = 0; index < result.messages.length; index += 1) {
              const message = result.messages[index];
              const task = preparedInputs[index]?.message;
              const command = message?.text.trim();
              if (!message || !task || (command !== '/stop' && command !== '/stop all')) {
                continue;
              }
              if (!isCurrent()) return;
              if (isCompanionGuest(message.senderId)) continue;
              if (command === '/stop all') {
                await this.#turnRuntime?.runner.disposeAllSessions();
              } else {
                await this.#turnRuntime?.runner.stopActiveTurn({
                  botContextId: this.#epoch?.credentials.ilinkBotId ?? '',
                  userId: message.senderId,
                });
              }
              if (!isCurrent()) return;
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
          for (const index of interactionIndexes) {
            if (!isCurrent()) return;
            const message = result.messages[index];
            if (message) {
              const answer = committed.committed && findImQuestionReply(this, message);
              if (answer) { await answer(); continue; }
              await this.#handleInteractionReplyMessage(
                message,
                transport,
                binding.bindingEpoch,
                signal,
              );
            }
          }
        } catch (error) {
          // A rejected transaction owns no files. A successful transaction keeps
          // its accepted attachments even if the epoch was stopped afterwards.
          if (!committed && Atomics.load(commitFence, 0) !== 2) {
            await removeUncommittedWechatFiles(allFileAttachments, new Set());
          }
          throw error;
        } finally {
          releasePollBarrier();
        }
        if (!committed.committed || !isCurrent()) return;
        cursor = result.cursor;
        failures = 0;
        if (this.#state.phase === 'reconnecting') {
          this.#setState({ ...this.#state, phase: 'connected', errorCode: undefined });
        }
        if (result.messages.length > 0) {
          const queuedTasks = await this.#requireStore().countQueuedTasks(binding.bindingEpoch);
          if (!isCurrent()) return;
          this.#setState({
            ...this.#state,
            phase: 'connected',
            lastInboundAt: now,
            queuedTasks,
          });
        } else {
          await delay(EMPTY_POLL_DELAY_MS, signal);
        }
      } catch (error) {
        if (!isCurrent()) return;
        const safe = asWechatIlinkError(error);
        if (safe.code === 'AUTH_REPLACED' || safe.code === 'AUTH_EXPIRED') {
          this.#authInvalidated = {
            bindingEpoch: binding.bindingEpoch,
            errorCode: safe.code.toLowerCase(),
          };
          this.#setState({
            ...this.#state,
            phase: 'needs_reauth',
            errorCode: safe.code.toLowerCase(),
          });
          return;
        }
        if (!safe.retryable) {
          this.#setState({
            ...this.#state,
            phase: 'error',
            errorCode: safe.code.toLowerCase(),
          });
          return;
        }
        this.#setState({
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
  ): Promise<void> {
    while (!signal.aborted && this.#isGenerationCurrent(generation)) {
      await this.#pollBarrier;
      if (signal.aborted) break;
      const task = await this.#requireStore().leaseNextTask({
        bindingEpoch: binding.bindingEpoch,
        now: this.#now(),
      });
      // Both awaits above (the poll barrier and the lease) can resolve after a
      // send rejection aborts this exact epoch. The loop condition and the
      // barrier's own abort guard are re-evaluated only on the *next* iteration,
      // so without this recheck the stale pump would dispatch an Agent turn for
      // the dead binding (its work is not yet in #activeTasks, so the epoch
      // cleanup cannot cancel it). If the epoch is gone, release the leased work
      // so it is not lost and exit before any dispatch.
      if (!this.#isSendEpochCurrent(binding.bindingEpoch, signal)) {
        if (task) {
          await this.#requireStore().releaseDispatch(task.bindingEpoch, task.id);
        }
        return;
      }
      if (!task) {
        await delay(IDLE_PUMP_DELAY_MS, signal);
        continue;
      }
      try {
        await this.#processTask(task);
      } catch (error) {
        this.log.warn('WeChat task processing failed', {
          task: shortId(task.id),
          code: machineErrorCode(error),
        });
        const interrupted = await this.#requireStore().commitInterrupted({
          bindingEpoch: task.bindingEpoch,
          taskId: task.id,
          now: this.#now(),
          errorCode: machineErrorCode(error),
        });
        if (!interrupted) {
          await this.#requireStore().releaseDispatch(task.bindingEpoch, task.id);
        }
      }
      const queuedTasks = await this.#requireStore().countQueuedTasks(binding.bindingEpoch);
      // A concurrent send rejection can invalidate the epoch while COUNT waits.
      if (!this.#isSendEpochCurrent(binding.bindingEpoch, signal)) return;
      this.#setState({
        ...this.#state,
        queuedTasks,
      });
    }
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

    const botContextId = this.#epoch?.credentials.ilinkBotId ?? '';
    const signal = this.#epoch?.abort.signal;
    const companion = runtime.runner.companionBotIdFor?.(botContextId);
    const requesterIsOwner = this.isOwner(task.peerId);
    const active: ActiveTask = { task, terminalCommitted: false };
    this.#activeTasks.set(task.peerId, active);
    const stopTyping = await this.#startTyping(task);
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
        // 个人微信只有私聊；渠道说明、引用与投递事实只进模型，落库保留原文。
        channelNoteSource: {
          chatKind: 'direct', chatId: task.peerId,
          ...(companion ? {
            senderId: task.peerId, senderIsOwner: requesterIsOwner,
          } : {}),
        },
        ...(companion ? {
          requesterIsOwner,
          messageOrigin: { chat: { kind: 'direct' as const }, sender: { id: task.peerId, isOwner: requesterIsOwner } },
          channelToolScope: {
            channel: 'wechat' as const,
            botId: botContextId,
            laneUserId: task.peerId,
            chatId: task.peerId,
            chatKind: 'direct' as const,
            requesterIsOwner,
            companion: true as const,
          },
        } : {}),
        ...turnInput,
        attachments: payload.attachments,
        queueMode: 'external',
        beforeProviderStart: async () => {
          if (signal.aborted) throw new Error('WECHAT_CONNECTION_STOPPED');
          const accepted = await this.#requireStore().markAccepted(task.bindingEpoch, task.id);
          if (!accepted) throw new Error('WECHAT_ACCEPT_CAS_REJECTED');
          if (signal.aborted) throw new Error('WECHAT_CONNECTION_STOPPED');
          active.ownsTurn = true;
        },
        onRouteResolved: (sessionId) => {
          if (this.#activeTasks.get(task.peerId) === active) {
            active.routeSessionId = sessionId;
          }
        },
        // The runner decides after resolving the actual route; a stale binding
        // must not relax permissions on the channel-owned fallback session.
        inheritCompanionOwnerPermissions: true,
        turnPermissionPolicy: createWechatTurnPermissionPolicy(task.id, {
          isOwner: requesterIsOwner,
          onInteractionStateChange: (state) => {
            void this.#requireStore().setWaitingDesktop(
              task.bindingEpoch,
              task.id,
              state === 'waiting',
            );
          },
        }),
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
        // 伙伴不可用时 runner 已拼好「伙伴现在接不了消息：原因」, 优先发它而不是通用的「请稍后重试」。
        await this.#commitPreDispatchFailure(task, dispatch.reason, dispatch.notice);
      }
      return;
    }
    let terminal;
    try {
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
    pending.resolve(decision);
    await this.#commitAcceptedReply(task, interactionChoiceReceivedText());
    await this.#flushCurrentOutbox(task.bindingEpoch);
  }

  async #handleInteractionReplyMessage(
    message: WechatInboundMessage,
    transport: WechatTransport,
    bindingEpoch: string,
    signal: AbortSignal,
  ): Promise<void> {
    if (!this.#isSendEpochCurrent(bindingEpoch, signal)) return;
    const pending = this.#pendingInteractions.get(message.senderId);
    if (!pending) return;
    const decision = parseWechatInteractionReply(pending.request, message.text, pending.words);
    if (decision) {
      clearTimeout(pending.timer);
      this.#pendingInteractions.delete(message.senderId);
      pending.resolve(decision);
    }
    try {
      await this.#runSendOperation(bindingEpoch, signal, () =>
        transport.sendMessage(
          {
            peerId: message.senderId,
            text: decision
              ? interactionChoiceReceivedText()
              : imText('imBot.text.wechat.interaction.invalidReply', pending.words),
            contextToken: message.contextToken,
            clientId: randomUUID(),
          },
          signal,
        ),
      );
    } catch {
      // Interaction acknowledgement is best effort; the decision itself has
      // already been correlated in memory and the agent will produce its next
      // durable response.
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
    if (!epoch || this.#compatibilityDisabled || epoch.abort.signal.aborted) {
      return async () => undefined;
    }
    let ticket: string;
    try {
      ticket = await epoch.transport.getTypingTicket(
        task.peerId,
        task.contextToken,
        epoch.abort.signal,
      );
      await epoch.transport.setTyping(task.peerId, ticket, true, epoch.abort.signal);
    } catch {
      return async () => undefined;
    }

    let stopped = false;
    let busy = false;
    const maxProcessingNotices = 4;
    let processingNoticeAttempts = 0;
    let nextHeartbeatAt = this.#now() + 60_000;
    const timer = setInterval(() => {
      if (stopped || busy || this.#compatibilityDisabled || epoch.abort.signal.aborted) return;
      busy = true;
      void (async () => {
        try {
          await epoch.transport.setTyping(task.peerId, ticket, true, epoch.abort.signal);
          if (
            !stopped && !this.#compatibilityDisabled && !epoch.abort.signal.aborted &&
            processingNoticeAttempts < maxProcessingNotices && this.#now() >= nextHeartbeatAt
          ) {
            processingNoticeAttempts += 1;
            nextHeartbeatAt = this.#now() + 120_000;
            await this.#runSendOperation(task.bindingEpoch, epoch.abort.signal, () =>
              epoch.transport.sendMessage(
                {
                  peerId: task.peerId,
                  text: imText('imBot.text.wechat.reply.stillProcessing'),
                  contextToken: task.contextToken,
                  clientId: randomUUID(),
                },
                epoch.abort.signal,
              ),
            );
          }
        } catch {
          // Presence is best effort and must never fail the task.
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
        await epoch.transport.setTyping(task.peerId, ticket, false, epoch.abort.signal);
      } catch {
        // Best-effort presence cleanup.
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
          // 伙伴解析不出: 不新建微信自己的任务(另一个身份), 回「伙伴暂时不可用」。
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
  ): Promise<void> {
    while (!signal.aborted && this.#isGenerationCurrent(generation)) {
      // The task pump can wait indefinitely for an accepted turn. Sweep from
      // the independent delivery loop, even when the channel is idle.
      const now = this.#now();
      if (now >= this.#nextExpiryCheckAt) {
        this.#nextExpiryCheckAt = Infinity;
        const scan = await this.#deps.getDbClient().tx('wechatExpirePendingTasks', {
          bindingEpoch: binding.bindingEpoch,
          now,
          expiryNotice: imText('imBot.text.wechat.reply.queueExpired'),
        });
        this.#publishExpiryHistory(scan?.history, generation);
        // A poll that inserted another message during the scan invalidated the deadline.
        this.#nextExpiryCheckAt = Math.min(this.#nextExpiryCheckAt, scan?.nextExpiryAt ?? Infinity);
      }
      await this.#flushOutbox(transport, binding.bindingEpoch, signal);
      await delay(1_000, signal);
    }
  }

  async #flushCurrentOutbox(bindingEpoch: string): Promise<void> {
    const epoch = this.#epoch;
    if (!epoch || epoch.binding.bindingEpoch !== bindingEpoch) return;
    await this.#flushOutbox(epoch.transport, bindingEpoch, epoch.abort.signal);
  }

  async #flushOutbox(
    transport: WechatTransport,
    bindingEpoch: string,
    signal: AbortSignal,
  ): Promise<void> {
    if (!this.#isSendEpochCurrent(bindingEpoch, signal)) return;
    const store = this.#requireStore();
    // Bounded to this flush batch; never retain across epochs.
    const sentNotices = new Set<string>();
    for (const item of await store.listDueOutbox(bindingEpoch, this.#now())) {
      if (!this.#isSendEpochCurrent(bindingEpoch, signal)) return;
      for (let immediateAttempt = 0; immediateAttempt < 3; immediateAttempt += 1) {
        if (!this.#isSendEpochCurrent(bindingEpoch, signal)) return;
        if (!(await store.claimOutbox(bindingEpoch, item.id))) break;
        if (!this.#isSendEpochCurrent(bindingEpoch, signal)) {
          await store.recordOutboxFailure({
            bindingEpoch,
            outboxId: item.id,
            nextRetryAt: this.#now(),
            terminal: false,
            errorCode: 'ABORTED',
          });
          return;
        }
        try {
          await this.#sendOutboxItem(transport, bindingEpoch, item, signal, sentNotices);
          await store.markOutboxDelivered(bindingEpoch, item.id, this.#now());
          break;
        } catch (error) {
          const failure = classifyOutboxSendError(error);
          const retryNow = failure.retryable && immediateAttempt < 2;
          await store.recordOutboxFailure({
            bindingEpoch,
            outboxId: item.id,
            nextRetryAt: failure.retryable
              ? retryNow
                ? this.#now()
                : this.#now() + retryDelay(item.attempts + immediateAttempt + 1)
              : this.#now(),
            terminal: !failure.retryable,
            errorCode: failure.code,
          });
          if (signal.aborted || this.#state.phase === 'needs_reauth') {
            return;
          }
          if (!retryNow) break;
        }
      }
    }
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
      // Keep the original chunk and its idempotency key intact (including full-
      // size chunks and media-only output). Retries/restarts reuse a separate,
      // deterministic notice ID within this persisted context and delivery window.
      // A notice can succeed while the body fails: fresh inbound context or a
      // later window must show attribution again instead of deduplicating it away.
      // All chunks of one output share the notice. Never send stale content if it fails.
      const timestamp = new Intl.DateTimeFormat(modernLocaleOf(getResolvedMainLocale()), {
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        timeZoneName: 'shortOffset',
      });
      const notice = imText('imBot.text.wechat.reply.delayedReply', {
        createdAt: timestamp.format(item.createdAt),
        receivedAt: timestamp.format(item.receivedAt),
      });
      // Old/partial payloads can still be attributed by their receive time.
      let question = '';
      try {
        const payload: unknown = JSON.parse(item.taskPayloadJson);
        if (payload && typeof payload === 'object' && 'text' in payload && typeof payload.text === 'string') {
          question = Array.from(payload.text.replace(/\s+/g, ' ').trim()).slice(0, 120).join('');
        }
      } catch { /* Attribution must not make an old reply undeliverable. */ }
      if (!sentNotices.has(noticeId)) {
        await this.#runSendOperation(bindingEpoch, signal, () => transport.sendMessage({
          peerId,
          text: question ? `${notice}\n${imText('imBot.text.wechat.reply.delayedReplyQuestion', { question })}` : notice,
          contextToken,
          clientId: noticeId,
        }, signal), { recordSuccess: false });
        this.#assertSendEpochCurrent(bindingEpoch, signal);
        // Share one confirmed notice across this reply's chunks. Unknown sends
        // still retry; later batches/restarts reuse the same receiver dedup key.
        sentNotices.add(noticeId);
      }
    };
    if (item.text) {
      await sendDelayedNotice();
      await this.#runSendOperation(bindingEpoch, signal, () =>
        transport.sendMessage(
          {
            peerId,
            text: item.text,
            contextToken,
            clientId: item.clientId,
          },
          signal,
        ),
        { recordSuccess: false },
      );
    }
    for (const media of mediaItems) {
      this.#assertSendEpochCurrent(bindingEpoch, signal);
      // Keep the existing partial-delivery order: text and valid media before a
      // later bad file still send, but a bad first file cannot leave only a notice.
      const local = await readOutboundWechatFile(media.absPath);
      this.#assertSendEpochCurrent(bindingEpoch, signal);
      await sendDelayedNotice();
      const uploaded = await this.#runSendOperation(bindingEpoch, signal, () =>
        transport.uploadMedia(
          {
            peerId,
            bytes: local.bytes,
            fileName: local.fileName,
            kind: local.kind,
          },
          signal,
        ),
        { recordSuccess: false },
      );
      this.#assertSendEpochCurrent(bindingEpoch, signal);
      await this.#runSendOperation(bindingEpoch, signal, () =>
        transport.sendMedia(
          {
            peerId,
            contextToken,
            clientId: media.clientId,
            uploaded,
          },
          signal,
        ),
        { recordSuccess: false },
      );
    }
    // The whole outbox item is the success boundary: only after every
    // constituent send succeeded do we clear prior SEND_REJECTED evidence.
    // An empty item completes locally without any send, so it proves nothing
    // about delivery and must not reset the evidence.
    if ((item.text || mediaItems.length > 0) && this.#isSendEpochCurrent(bindingEpoch, signal)) {
      this.#sendRejectionHealth.recordSuccess(bindingEpoch);
    }
  }

  async #toTaskInput(
    bindingEpoch: string,
    message: WechatInboundMessage,
    transport: WechatTransport,
    signal: AbortSignal,
    receivedAt: number,
    index: number,
  ) {
    const runtime = this.#turnRuntime;
    if (!runtime) throw new Error('WECHAT_TURN_RUNTIME_NOT_ATTACHED');
    const botId = this.#epoch?.credentials.ilinkBotId ?? 'wechat';
    // Resolve the companion before staging media and persisting the durable task: its
    // message/media ownership must be the same as the session used by dispatch.
    const companion = runtime.runner.companionBotIdFor?.(botId);
    const target = companion ? await runtime.runner.resolveRouteTarget(botId, message.senderId) : null;
    const session = target?.row ?? await (async () => {
      const prepared = await runtime.repo.prepareNewSession(botId, message.senderId);
      return await runtime.repo.findActiveSession(botId, message.senderId)
        ?? await runtime.repo.createSession(botId, message.senderId, undefined, prepared);
    })();
    const epoch = await this.#requireStore().getConversationEpoch(bindingEpoch, message.senderId);
    const taskId = randomUUID();
    const staged = await stageWechatTaskMedia({
      bindingEpoch,
      taskId,
      sessionId: session.id,
      media: [...(message.quote?.media ?? []), ...message.media],
      transport,
      signal,
      now: receivedAt,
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
    return (
      !this.#compatibilityDisabled &&
      !signal.aborted &&
      epoch?.binding.bindingEpoch === bindingEpoch &&
      epoch.abort.signal === signal
    );
  }

  #assertSendEpochCurrent(bindingEpoch: string, signal: AbortSignal): void {
    if (!this.#isSendEpochCurrent(bindingEpoch, signal)) {
      throw new WechatIlinkError('ABORTED', 'The WeChat send epoch was stopped.', true);
    }
  }

  async #runSendOperation<T>(
    bindingEpoch: string,
    signal: AbortSignal,
    operation: () => Promise<T>,
    options?: { recordSuccess?: boolean },
  ): Promise<T> {
    try {
      this.#assertSendEpochCurrent(bindingEpoch, signal);
      const result = await operation();
      if (
        options?.recordSuccess !== false &&
        this.#isSendEpochCurrent(bindingEpoch, signal)
      ) {
        this.#sendRejectionHealth.recordSuccess(bindingEpoch);
      }
      return result;
    } catch (error) {
      if (this.#isSendEpochCurrent(bindingEpoch, signal)) {
        const safe = asWechatIlinkError(error);
        let shouldTransition = false;
        if (safe.code === 'AUTH_EXPIRED' || safe.code === 'AUTH_REPLACED') {
          shouldTransition = true;
        } else if (safe.code === 'SEND_REJECTED') {
          shouldTransition = this.#sendRejectionHealth.recordFailure(
            bindingEpoch,
            error,
            this.#now(),
          );
        }
        if (shouldTransition) {
          this.#sendRejectionHealth.reset();
          this.#authInvalidated = { bindingEpoch, errorCode: safe.code.toLowerCase() };
          if (this.#state.phase !== 'needs_reauth') {
            this.#setState({
              ...this.#state,
              phase: 'needs_reauth',
              errorCode: safe.code.toLowerCase(),
            });
          }
          const epoch = this.#epoch;
          if (epoch) {
            epoch.invalidation.abort();
            epoch.abort.abort();
            // Clean up this exact epoch's interactions and turns without
            // nulling this.#epoch or draining it; a newer epoch may already
            // own the slot, and a stale operation must never clean it.
            if (this.#epoch === epoch) {
              await this.#cancelEpochInteractionsAndTurns(epoch);
            }
          }
        }
      }
      throw error;
    }
  }

  #isGenerationCurrent(generation: number): boolean {
    return this.#deps.isAccountGenerationCurrent(generation);
  }

  #setState(state: Omit<WechatBotState, 'bound'>): void {
    this.#state = state;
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

async function readOutboundWechatFile(
  absPath: string,
  displayName?: string,
): Promise<{
  bytes: Uint8Array;
  fileName: string;
  kind: 'image' | 'video' | 'file';
}> {
  if (!path.isAbsolute(absPath)) {
    throw Object.assign(new Error('WeChat outbound path must be absolute.'), {
      code: 'ENOENT',
    });
  }
  const handle = await fs.open(absPath, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw Object.assign(new Error('WeChat outbound path is not a regular file.'), {
        code: 'ENOENT',
      });
    }
    if (stat.size === 0) {
      throw Object.assign(new Error('WeChat outbound file is empty.'), {
        code: 'WECHAT_FILE_EMPTY',
      });
    }
    if (stat.size > WECHAT_MEDIA_MAX_BYTES) {
      throw Object.assign(new Error('WeChat outbound file exceeds 5 MB.'), {
        code: 'WECHAT_FILE_TOO_LARGE',
      });
    }
    const bytes = await handle.readFile();
    if (bytes.byteLength !== stat.size) {
      throw new Error('WECHAT_OUTBOUND_FILE_CHANGED');
    }
    return {
      bytes,
      fileName: sanitizeOutboundFileName(displayName ?? path.basename(absPath)),
      kind: detectOutboundWechatKind(bytes),
    };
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

/**
 * 派发前失败的用户可见文案(纯函数,便于单测)。reason 来源:
 *  - `${WECHAT_TURN_PERMISSION_POLICY_UNSUPPORTED}:agent:<mode>` — Agent 未声明
 *    turnPermissionPolicy(如 Pi),任何模式都不可用 → 引导换 Agent;
 *  - `${WECHAT_TURN_PERMISSION_POLICY_UNSUPPORTED}:mode:<mode>` — 当前权限模式
 *    在该 Agent 的 unsupportedPermissionModes 里 → 引导换权限模式;
 *  - 旧格式 `TURN_PERMISSION_POLICY_UNSUPPORTED:<mode>` / `unsupported_turn_permission`
 *    保持既有兼容行为,兜底按「换权限模式」处理;
 *  - 'missing_auth' — 未连接模型服务;
 *  - 其余 — 通用重试提示。
 */
export function wechatPreDispatchFailureText(reason: string, companion = false): string {
  if (companion && (
    reason.includes(WECHAT_TURN_PERMISSION_POLICY_UNSUPPORTED)
    || reason.includes('unsupported_turn_permission')
  )) {
    return imText('imBot.text.wechat.preDispatch.companionPermissionUnsupported');
  }
  if (reason.includes(`${WECHAT_TURN_PERMISSION_POLICY_UNSUPPORTED}:agent`)) {
    // 当前权限模式若是换 Agent 后仍不兼容的档位(bypassPermissions / acceptEdits),
    // 仅换 Agent 会在新 Agent 上再次命中权限模式错误,补一条 /permission 提示。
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
    return { kind: 'ask_user_question', answers: {} };
  }
  if (request.kind === 'plan_review') {
    return { kind: 'plan_review', behavior: 'deny', reason };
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
      return { kind: 'plan_review', behavior: 'deny', reason: 'wechat_user_denied' };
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
  SendRejectionHealth,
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

import path from 'node:path';
import {
  VoiceCallContext,
  buildVoiceOpeningGreeting,
  formatVoiceCallHandoffMessage,
  summarizeVoiceCallTaskProgress,
  type NativeVoiceCallReference,
  type VoiceCallActiveTaskSummary,
  type VoiceCallHandoffDelivery,
  type VoiceCallLiveSessionState,
  type VoiceCallMainChatTurn,
  type VoiceCallRecord,
  type VoiceCallTaskProgress,
  type VoiceCallTaskProgressEvent,
} from '@cindy/maker-core';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { remoteVisibleSessionSql } from '../localDb/ipc/botRemoteVisibility.js';
import {
  createMessage,
  broadcastMessageAgentMetaUpdate,
  subscribeSessionMessageBroadcast,
} from '../localDb/ipc/messages.js';
import { captureDataOwnerBroadcastScope } from '../device-link/broadcast-tap.js';
import { extractText as extractStoredMessageText } from '../sessionTaskSummary.logic.js';
import {
  requestExplicitUtilityText,
  requestUtilityText,
} from '../utility-model/oneShotCandidates.js';
import {
  isVoiceCompanionBindingValid,
  isVoiceSessionBindingValid,
  readVoiceCompanionRoute,
  readVoiceSessionRoute,
} from './semanticExit.js';
import {
  dispatchVoiceTask,
  dispatchVoiceTaskWithReceipt,
  listVoiceTasks,
  manageVoiceSessionQueue,
  openVoiceTask,
  readVoiceCallMemory,
  readVoiceCallUserMemory,
  readVoiceCallUserName,
  readVoiceSessionState,
  stopVoiceSessionTurn,
  type VoiceOpenTaskResult,
  type VoiceSessionQueueAction,
  type VoiceSessionQueueManageResult,
  type VoiceSessionStopResult,
  type VoiceTaskDispatchResult,
  type VoiceTaskListResult,
  type VoiceTaskListView,
} from './taskBridge.js';
import { createLogger } from '../logger.js';
import type { ForwardedRequestSource } from '../../shared/forwardedRequest.js';
import { UI_ACTION_TRIGGER_PREFIX } from '@cindy/maker-shared/synthetic-trigger';

const log = createLogger('voice-conversation');
const DEFAULT_POLL_MS = 600;
const WAKEUP_POLL_MS = 50;
const CHAT_SYNC_DEBOUNCE_MS = 150;
const PROGRESS_INITIAL_DELAY_MS = 18_000;
const PROGRESS_MIN_INTERVAL_MS = 60_000;
const PROGRESS_MAX_UPDATES = 4;

export type VoiceChatMessageSnapshot = {
  role: 'user' | 'assistant' | 'error';
  text: string;
  at?: string;
  completed?: boolean;
};

export type VoiceChatStateSnapshot = {
  ok?: boolean;
  sessionId?: string;
  isCurrent?: boolean;
  title?: string;
  project?: string;
  session: VoiceCallLiveSessionState | null;
  recentMessages: VoiceChatMessageSnapshot[];
  reason?: string;
};

export type VoiceChatSyncUpdate = {
  sessionTitle?: string;
  messages: VoiceChatMessageSnapshot[];
  state: VoiceCallLiveSessionState | null;
};

export type VoiceNativeHandoffReceipt = {
  accepted: boolean;
  taskId?: string;
  delivery?: 'started' | 'queued' | 'steered' | 'already-active';
  queuedMessageId?: string;
  queuePosition?: number;
  activeTurnRunning?: boolean;
  canSteer?: boolean;
  reason?: string;
};

type VoiceInputSettingsSnapshot = {
  language?: string;
  dictionaryEntries?: readonly { text: string; source?: string; frequency?: number }[];
};

function resolveVoiceTranscriptionLanguage(
  settingsLanguage: string | undefined,
  locale: string | undefined,
): string | undefined {
  const explicit = settingsLanguage?.trim().toLowerCase();
  if (explicit && explicit !== 'auto') {
    const match = /^([a-z]{2})(?:[-_]|$)/.exec(explicit);
    if (match) return match[1];
  }
  const loc = locale?.trim().toLowerCase();
  if (loc && /^zh(?:[-_]|$)/.test(loc)) return 'zh';
  return undefined;
}

function classifyHandoffError(error: unknown): string {
  const name = error instanceof Error ? error.name : '';
  const message = error instanceof Error ? error.message : '';
  if (name === 'BotRouteWaitingForIdleError') return 'route_waiting_idle';
  if (name === 'BotCapabilityRefreshDeferredError') return 'capability_refresh_deferred';
  if (
    message === 'call_ended' ||
    message === 'call_owner_changed' ||
    message === 'call_binding_changed'
  ) {
    return message;
  }
  return 'dispatch_failed';
}

function formatCallCurrentTime(locale: string | undefined, now = new Date()): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const formatted = new Intl.DateTimeFormat(locale || undefined, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(now);
    return tz ? `${formatted} (${tz})` : formatted;
  } catch {
    return now.toISOString();
  }
}

function formatMainChatTurnTime(
  createdAt: number | string | null | undefined,
  locale: string | undefined,
): string | undefined {
  if (createdAt === null || createdAt === undefined) return undefined;
  const ms = typeof createdAt === 'number' ? createdAt : Date.parse(String(createdAt));
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  try {
    return new Intl.DateTimeFormat(locale || undefined, {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(5, 16).replace('T', ' ');
  }
}

/** Owner-bound call adapter. Transcript bytes live only in the call card's
 * metadata, not ordinary chat text, model handoff history or memory learning. */
export class CompanionCallDialogue {
  private context: VoiceCallContext | undefined;
  private readonly db = getCurrentDbClientSnapshot();
  private readonly owner = activeOwnerScopeKey();
  private readonly broadcastScope = captureDataOwnerBroadcastScope();
  private saveTail: Promise<unknown> = Promise.resolve();
  private saved = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private timerDelayMs = Number.POSITIVE_INFINITY;
  private chatSyncTimer: ReturnType<typeof setTimeout> | undefined;
  private syncingChat = false;
  private chatSyncQueued = false;
  private chatSyncStartRowId = 0;
  private readonly syncedChatRowIds = new Set<number>();
  private readonly deliveredResultRowIds = new Set<number>();
  private readonly handoffReceipts = new Map<string, VoiceTaskDispatchResult>();
  private readonly steeredHandoffTargetTurnIds = new Map<string, string>();
  private latestLiveState: VoiceCallLiveSessionState | null = null;
  private observedMainChat: VoiceCallMainChatTurn[] = [];
  private unsubscribeBroadcast: (() => void) | undefined;
  private ended = false;
  private clearBoundary: number | null = null;
  private polling = false;
  private knownInputs = new Map<string, string>();
  private nativeReference: NativeVoiceCallReference = {
    companionName: 'Cindy',
    identity: '',
  };
  private transcriptionPromptText = '';
  private transcriptionLanguageValue: string | undefined;
  private isChineseCall = true;
  private readonly progressStates = new Map<
    string,
    { acceptedAt: number; lastSentAt: number; lastKey: string; sentCount: number }
  >();
  private readonly pendingNativeUserInputs: Array<{ id: string; at: number }> = [];
  private lastHandoffRequestInput: { id: string; at: number } | null = null;

  constructor(
    private readonly input: {
      callId: string;
      botId?: string;
      sessionId: string;
      mode?: 'speech' | 'realtime';
      emit(record: VoiceCallRecord): void;
      nativeResult?(taskId: string, text: string): void;
      nativeProgress?(taskId: string, progress: VoiceCallTaskProgress): boolean | void;
      nativeChatSync?(update: VoiceChatSyncUpdate): void;
      getLocale?(): string;
      getVoiceInputSettings?(): VoiceInputSettingsSnapshot;
      now?(): number;
    },
  ) {}

  private async readActiveRoute() {
    if (this.input.botId) {
      return readVoiceCompanionRoute(this.input.botId, this.input.sessionId);
    }
    if (typeof readVoiceSessionRoute === 'function') {
      return readVoiceSessionRoute(this.input.sessionId);
    }
    return null;
  }

  private async hasValidTargetBinding(): Promise<boolean> {
    if (this.input.botId) {
      if (typeof isVoiceCompanionBindingValid === 'function') {
        return isVoiceCompanionBindingValid(this.input.botId, this.input.sessionId);
      }
      return Boolean(await readVoiceCompanionRoute(this.input.botId, this.input.sessionId));
    }
    if (typeof isVoiceSessionBindingValid === 'function') {
      return isVoiceSessionBindingValid(this.input.sessionId);
    }
    return Boolean(await this.readActiveRoute());
  }

  private current = (): boolean =>
    !isAppSessionBoundaryPending() &&
    this.owner === activeOwnerScopeKey() &&
    this.db === getCurrentDbClientSnapshot();

  private assertCurrent = (): void => {
    if (!this.current()) throw new Error('call_owner_changed');
  };

  private assertActive = (): void => {
    this.assertCurrent();
    if (this.ended) throw new Error('call_ended');
  };

  private createAuthorizationGuard() {
    const validate = async () => {
      this.assertCurrent();
      if (this.ended) throw new Error('call_ended');
      const row = await this.db!.client.queryOne<{ clearedAt: number | null }>(
        'SELECT cleared_at AS clearedAt FROM sessions WHERE id = ?',
        [this.input.sessionId],
      );
      if (
        !row ||
        row.clearedAt !== this.clearBoundary ||
        !(await this.hasValidTargetBinding())
      )
        throw new Error('call_binding_changed');
      this.assertCurrent();
    };
    return { validate, assertCurrent: this.assertActive };
  }

  private async readLiveStateSafe(targetSessionId = this.input.sessionId): Promise<VoiceCallLiveSessionState | null> {
    try {
      if (typeof readVoiceSessionState !== 'function') return null;
      return await readVoiceSessionState(targetSessionId);
    } catch {
      return null;
    }
  }

  private async readActiveTasksSnapshot(): Promise<VoiceCallActiveTaskSummary[]> {
    if (!this.db) return [];
    try {
      const rows = await this.db.client.query<{
        id: string;
        title: string | null;
        workingDir: string | null;
        projectDir: string | null;
        workspaceKind: string | null;
        summary: string | null;
        listPreview: string | null;
        activeTurnStartedAt: number | null;
        lastTurnEndedAt: number | null;
      }>(
        `SELECT id, title, working_dir AS workingDir, project_dir AS projectDir,
            workspace_kind AS workspaceKind, summary, list_preview AS listPreview,
            active_turn_started_at AS activeTurnStartedAt,
            last_turn_ended_at AS lastTurnEndedAt
          FROM sessions
          WHERE status = 'active'
            AND hidden_at IS NULL
            AND id != ?
            AND source IN ('desktop', 'scheduler', 'learn', 'plugin', 'shared')
            AND (orca_role IS NULL OR orca_role != 'worker')
          ORDER BY COALESCE(last_activity_at, user_send_at, created_at) DESC
          LIMIT 20`,
        [this.input.sessionId],
      );
      const tasks: VoiceCallActiveTaskSummary[] = [];
      for (const row of rows) {
        const title = (row.title ?? '').trim();
        if (!title) continue;
        const dir =
          row.workspaceKind === 'dialogue'
            ? ''
            : (row.projectDir || row.workingDir || '').trim();
        const project = dir ? path.basename(dir) : undefined;
        const running =
          typeof row.activeTurnStartedAt === 'number' &&
          (typeof row.lastTurnEndedAt !== 'number' ||
            row.activeTurnStartedAt > row.lastTurnEndedAt);
        const summary = (row.summary || row.listPreview || '').trim();
        tasks.push({
          id: row.id,
          title,
          ...(project ? { project } : {}),
          running,
          ...(summary ? { summary: summary.slice(0, 120) } : {}),
        });
      }
      return tasks;
    } catch {
      /* Minimal schemas in isolated unit tests omit optional session columns. */
      return [];
    }
  }

  async start(): Promise<void> {
    this.assertActive();
    const isCompanion = Boolean(this.input.botId);
    const bindingValid = isCompanion
      ? (await this.readActiveRoute()) !== null || (this.input.mode === 'realtime' && (await this.hasValidTargetBinding()))
      : await this.hasValidTargetBinding();
    if (!bindingValid || !this.db) throw new Error('call_model_unavailable');

    let name = 'Cindy';
    let identity = '';
    let userContext = '';
    let botMemory = '';
    let userMemory = '';
    let taskTitle: string | undefined;
    let projectName: string | undefined;
    let workingDir: string | undefined;

    if (isCompanion && this.input.botId) {
      const profile = await this.db.client.queryOne<{
        name: string;
        identity: string;
        configuration: string;
        clearedAt: number | null;
      }>(
        `SELECT p.display_name AS name, v.identity_source AS identity, v.capabilities_json AS configuration,
          s.cleared_at AS clearedAt FROM bot_profiles p
          JOIN bot_profile_versions v ON v.bot_id = p.id AND v.version = p.current_version
          JOIN sessions s ON s.id = p.canonical_session_id
          WHERE p.id = ? AND s.id = ?`,
        [this.input.botId, this.input.sessionId],
      );
      if (!profile) throw new Error('call_profile_unavailable');
      this.clearBoundary = profile.clearedAt;
      name = profile.name;
      identity = profile.identity;
      try {
        const config = JSON.parse(profile.configuration) as {
          userContextSource?: unknown;
          memory?: boolean;
        };
        if (typeof config.userContextSource === 'string')
          userContext = config.userContextSource.slice(0, 16_000);
        if (config.memory !== false) {
          botMemory = (await readVoiceCallMemory(this.input.botId).catch(() => '')).slice(0, 16_000);
          try {
            if (typeof readVoiceCallUserMemory === 'function') {
              userMemory = (await readVoiceCallUserMemory().catch(() => '')).slice(0, 16_000);
            }
          } catch {
            userMemory = '';
          }
        }
      } catch {
        /* Identity still works with an old incomplete profile. */
      }
    } else {
      let sessionRow: {
        title?: string | null;
        workspaceKind?: string | null;
        workingDir?: string | null;
        projectDir?: string | null;
        summary?: string | null;
        clearedAt: number | null;
      } | null = null;
      try {
        sessionRow =
          (await this.db.client.queryOne<{
            title: string | null;
            workspaceKind: string | null;
            workingDir: string | null;
            projectDir: string | null;
            summary: string | null;
            clearedAt: number | null;
          }>(
            `SELECT title, workspace_kind AS workspaceKind, working_dir AS workingDir,
              project_dir AS projectDir, summary, cleared_at AS clearedAt
            FROM sessions WHERE id = ?`,
            [this.input.sessionId],
          )) ?? null;
      } catch {
        sessionRow =
          (await this.db.client.queryOne<{ clearedAt: number | null }>(
            'SELECT cleared_at AS clearedAt FROM sessions WHERE id = ?',
            [this.input.sessionId],
          )) ?? null;
      }
      if (!sessionRow) throw new Error('call_profile_unavailable');
      this.clearBoundary = sessionRow.clearedAt;
      taskTitle = (sessionRow.title ?? '').trim() || undefined;
      const dir =
        sessionRow.workspaceKind === 'dialogue'
          ? ''
          : (sessionRow.projectDir || sessionRow.workingDir || '').trim();
      workingDir = dir || undefined;
      projectName = dir ? path.basename(dir) : undefined;
      identity = (sessionRow.summary ?? '').trim().slice(0, 16_000);
      try {
        if (typeof readVoiceCallUserMemory === 'function') {
          userMemory = (await readVoiceCallUserMemory().catch(() => '')).slice(0, 16_000);
        }
      } catch {
        userMemory = '';
      }
    }

    const recent = await this.db.client.query<{
      rowid?: number;
      role: string;
      content: string;
      createdAt?: number | string | null;
    }>(
      `SELECT rowid, role, content, created_at AS createdAt FROM messages WHERE session_id = ? AND rewind_at IS NULL
        AND role IN ('user','assistant') AND content NOT IN ('','""')
        AND (? IS NULL OR created_at > ?) ORDER BY created_at DESC LIMIT 12`,
      [this.input.sessionId, this.clearBoundary, this.clearBoundary],
    );
    const maxRow = await this.db.client
      .queryOne<{ maxRowId: number | null }>(
        'SELECT COALESCE(MAX(rowid), 0) AS maxRowId FROM messages WHERE session_id = ?',
        [this.input.sessionId],
      )
      .catch(() => null);
    this.chatSyncStartRowId = typeof maxRow?.maxRowId === 'number' ? maxRow.maxRowId : 0;
    this.assertActive();
    const [activeTasks, liveSessionState] = await Promise.all([
      this.readActiveTasksSnapshot(),
      this.readLiveStateSafe(),
    ]);
    this.latestLiveState = liveSessionState;
    this.assertActive();
    const locale = (() => {
      try {
        return this.input.getLocale?.();
      } catch {
        return undefined;
      }
    })();
    const mainChat = [...recent]
      .reverse()
      .map((row) => {
        const at = formatMainChatTurnTime(row.createdAt, locale);
        return {
          role: row.role,
          content: extractStoredMessageText(row.content, row.role),
          ...(at ? { at } : {}),
        };
      })
      .filter((row) => row.content.trim().length > 0);
    this.observedMainChat = mainChat.slice(-16);
    const userName = (() => {
      try {
        return typeof readVoiceCallUserName === 'function' ? readVoiceCallUserName() : '';
      } catch {
        return '';
      }
    })();
    const voiceSettings = (() => {
      try {
        return this.input.getVoiceInputSettings?.();
      } catch {
        return undefined;
      }
    })();
    this.isChineseCall =
      (typeof locale === 'string' && /^zh(?:[-_]|$)/i.test(locale.trim())) ||
      (!locale && /[\u4e00-\u9fff]/.test(`${name}\n${taskTitle ?? ''}\n${identity}`));
    this.transcriptionLanguageValue = resolveVoiceTranscriptionLanguage(
      voiceSettings?.language,
      locale,
    );
    this.nativeReference = {
      companionName: name,
      identity,
      ...(!isCompanion ? { targetKind: 'session' as const } : {}),
      ...(taskTitle ? { taskTitle } : {}),
      ...(projectName ? { projectName } : {}),
      ...(workingDir ? { workingDir } : {}),
      ...(userName ? { userName } : {}),
      ...(userContext ? { userContext } : {}),
      ...(locale ? { locale } : {}),
      currentTime: formatCallCurrentTime(locale),
      ...(userMemory ? { userMemory } : {}),
      ...(botMemory ? { botMemory } : {}),
      ...(activeTasks.length ? { activeTasks } : {}),
      ...(liveSessionState ? { liveSessionState } : {}),
      ...(mainChat.length ? { mainChat } : {}),
    };
    // Do NOT send comma-separated keyword lists in OpenAI Realtime
    // `transcription.prompt`: Whisper/4o-transcribe treats `prompt` as prior
    // transcript prefix and echoes the list verbatim on low-energy audio/noise.
    // Rely on `transcription.language` + `noise_reduction: near_field` instead.
    this.transcriptionPromptText = '';
    const legacyMemory = [userMemory, botMemory].filter(Boolean).join('\n\n');
    const contextIdentity = isCompanion
      ? `${name}\n${identity}\n${userContext}`
      : [
          `Cindy`,
          taskTitle ? `Task: ${taskTitle}` : '',
          projectName ? `Project: ${projectName}` : '',
          identity,
        ]
          .filter(Boolean)
          .join('\n');
    this.context = new VoiceCallContext({
      callId: this.input.callId,
      identity: contextIdentity.slice(0, 32_000),
      reference: JSON.stringify({
        mainChat,
        memoryIndex: legacyMemory,
        ...(activeTasks.length ? { activeTasks } : {}),
      }).slice(-40_000),
      generate: async (prompt, systemPrompt, signal, onText) => {
        this.assertActive();
        const route = await this.readActiveRoute();
        this.assertActive();
        if (signal.aborted) throw new Error('call_response_failed');
        if (route) {
          const result = await requestExplicitUtilityText(prompt, {
            source: 'voice-dialogue',
            sessionId: this.input.sessionId,
            ...route,
            systemPrompt,
            signal,
            maxTokens: 4_096,
            timeoutMs: 60_000,
            disableReasoning: true,
            onText,
            beforeDispatch: async () => {
              if (signal.aborted || !this.current() || this.ended) return false;
              const latest = await this.readActiveRoute();
              return (
                !signal.aborted && this.current() && !this.ended &&
                latest?.providerId === route.providerId &&
                latest.agentKind === route.agentKind &&
                latest.model === route.model
              );
            },
          });
          if (!result.ok) throw new Error('call_response_failed');
          return result.text;
        }
        if (isCompanion || typeof requestUtilityText !== 'function') {
          throw new Error('call_model_unavailable');
        }
        const { getMaker } = await import('../maker-host/index.js');
        const result = await requestUtilityText(getMaker(), prompt, {
          source: 'voice-dialogue',
          sessionId: this.input.sessionId,
          systemPrompt,
          signal,
          maxTokens: 4_096,
          timeoutMs: 60_000,
          disableReasoning: true,
          onText,
          beforeDispatch: async () => {
            if (!this.current() || this.ended) return false;
            return this.current() && !this.ended && (await this.hasValidTargetBinding());
          },
        });
        if (!result.ok) throw new Error('call_response_failed');
        return result.text;
      },
      handoff: async ({ id, inputId, original, supplement, delivery }) => {
        this.assertCurrent();
        if (this.ended) return false;
        // The owner said this in the call (2026-11-05): it is the owner's request, reviewed as
        // their own words. The ids let the call find the background work it started.
        const source: ForwardedRequestSource = { sessionId: this.input.sessionId, clientId: inputId,
          plainBody: true, delegatedText: original };
        const authorizationGuard = this.createAuthorizationGuard();
        const turns = this.context?.record.turns ?? [];
        const currentIndex = turns.findIndex((turn) => turn.id === inputId);
        const recentTurns = (currentIndex >= 0 ? turns.slice(0, currentIndex) : turns).filter(
          (turn) => turn.complete !== false && !turn.failed && turn.text.trim().length > 0,
        );
        const message = formatVoiceCallHandoffMessage({
          original,
          supplement,
          recentTurns,
        });
        let receipt: VoiceTaskDispatchResult = { ok: false };
        try {
          const payload = {
            targetSessionId: this.input.sessionId,
            clientId: id,
            // Original stays the request; host-recorded prior call turns resolve spoken
            // pronouns, and the voice model's supplement stays explicitly non-authoritative.
            message,
            persistedContent: original,
            autoReviewUserText: { kind: 'agent-request' as const, request: source },
            resumeWithStoredPermissionMode: true as const,
            authorizationGuard,
            ...(delivery ? { delivery } : {}),
          };
          let dispatchWithReceiptFn: typeof dispatchVoiceTaskWithReceipt | undefined;
          try {
            if (typeof dispatchVoiceTaskWithReceipt === 'function') {
              dispatchWithReceiptFn = dispatchVoiceTaskWithReceipt;
            }
          } catch {
            dispatchWithReceiptFn = undefined;
          }
          receipt = dispatchWithReceiptFn
            ? await dispatchWithReceiptFn(payload)
            : { ok: await dispatchVoiceTask(payload) };
        } catch (error) {
          const reason = classifyHandoffError(error);
          this.handoffReceipts.set(id, { ok: false, reason });
          log.warn('call task handoff failed', {
            callId: this.input.callId,
            clientId: id,
            reason,
          });
          return false;
        }
        const accepted = receipt.ok;
        this.handoffReceipts.set(id, receipt);
        if (accepted && receipt.delivery === 'steered' && receipt.activeTurnClientId) {
          this.recordSteeredHandoffTarget(id, receipt.activeTurnClientId);
        }
        log.info('call task handoff', {
          callId: this.input.callId,
          clientId: id,
          accepted,
          ...(receipt.delivery ? { delivery: receipt.delivery } : {}),
          ...(receipt.queuePosition !== undefined ? { queuePosition: receipt.queuePosition } : {}),
          priorTurns: recentTurns.length,
        });
        if (accepted && !this.ended) {
          const now = (this.input.now ?? Date.now)();
          this.progressStates.set(id, {
            acceptedAt: now,
            lastSentAt: 0,
            lastKey: '',
            sentCount: 0,
          });
          this.ensureMessageSubscription();
          this.schedulePoll();
        }
        return accepted;
      },
      changed: (record, persist) => {
        if (this.current()) this.input.emit(record);
        // Serialize snapshots so an older streaming update cannot overwrite the
        // terminal record. Save only complete turns / handoff changes.
        if (persist) this.save(record);
      },
      result: this.input.nativeResult,
    });
    this.save(this.context.record);
    await this.saveTail;
    this.assertActive();
    if (!this.saved) throw new Error('call_record_unavailable');
    this.input.emit(this.context.record);
    if (this.input.nativeChatSync) {
      this.ensureMessageSubscription();
    }
  }

  nativeContext(): NativeVoiceCallReference {
    this.assertActive();
    return this.nativeReference;
  }
  /** Build the concise localized opening greeting for this live call. */
  openingGreetingText(): string {
    this.assertActive();
    return buildVoiceOpeningGreeting(this.nativeReference);
  }
  /** Record the speech-mode opening greeting in the call transcript without touching main chat. */
  recordOpeningGreeting(text: string): boolean {
    this.assertActive();
    const trimmed = text.trim();
    if (!trimmed) return false;
    return this.context?.recordNativeTurn(`opening-greeting:${this.input.callId}`, 'assistant', trimmed, true) ?? false;
  }
  /** Context snapshot enriched with recent turns & live state for seamless auto-reconnect. */
  nativeReconnectContext(): NativeVoiceCallReference {
    this.assertActive();
    const callResumeTurns = (this.context?.record.turns ?? [])
      .filter((turn) => turn.complete !== false && !turn.failed && turn.text.trim().length > 0)
      .slice(-12)
      .map((turn) => ({ role: turn.role, content: turn.text }));
    return {
      ...this.nativeReference,
      currentTime: formatCallCurrentTime(this.nativeReference.locale),
      ...(this.latestLiveState ? { liveSessionState: this.latestLiveState } : {}),
      ...(this.observedMainChat.length ? { mainChat: this.observedMainChat.slice(-12) } : {}),
      ...(callResumeTurns.length ? { callResumeTurns } : {}),
    };
  }
  nativeTranscriptionPrompt(): string {
    this.assertActive();
    return this.transcriptionPromptText;
  }
  nativeTranscriptionLanguage(): string | undefined {
    this.assertActive();
    return this.transcriptionLanguageValue;
  }
  beginNativeTurn(id: string, role?: 'user' | 'assistant'): void {
    this.assertActive();
    this.context?.beginNativeTurn(id);
    if (role === 'user' && id) {
      const now = (this.input.now ?? Date.now)();
      if (!this.pendingNativeUserInputs.some((item) => item.id === id)) {
        this.pendingNativeUserInputs.push({ id, at: now });
        if (this.pendingNativeUserInputs.length > 8) this.pendingNativeUserInputs.shift();
      }
    }
  }
  nativeTurn(id: string, role: 'user' | 'assistant', text: string, complete = true): boolean {
    this.assertActive();
    if (role === 'user') {
      const idx = this.pendingNativeUserInputs.findIndex((item) => item.id === id);
      if (idx >= 0) this.pendingNativeUserInputs.splice(idx, 1);
    }
    return this.context?.recordNativeTurn(id, role, text, complete) ?? false;
  }
  /**
   * Record a user subtitle produced by the local ASR sidecar (e.g. Volcengine
   * SAUC) when OpenAI Realtime runs without `input.transcription`. Splices into
   * the oldest open native user turn slot so bubbles stay chronologically
   * aligned with assistant replies without interfering with `handoff_task`.
   */
  sidecarUserTurn(asrId: string, text: string): boolean {
    this.assertActive();
    const trimmed = text.trim();
    if (!trimmed || !this.context) return false;
    const now = (this.input.now ?? Date.now)();
    // Drop stale open slots older than 30s so a long silent burst doesn't misalign.
    while (
      this.pendingNativeUserInputs.length > 0 &&
      now - this.pendingNativeUserInputs[0].at > 30_000
    ) {
      this.pendingNativeUserInputs.shift();
    }
    // If `handoff_task` already seeded the user bubble from realtime's `request`
    // moments ago and no newer user speech slot opened, absorb this trailing ASR
    // final to avoid showing duplicate user bubbles for the same utterance.
    if (
      this.lastHandoffRequestInput &&
      now - this.lastHandoffRequestInput.at <= 5_000 &&
      !this.pendingNativeUserInputs.some((item) => item.at > this.lastHandoffRequestInput!.at)
    ) {
      this.lastHandoffRequestInput = null;
      return false;
    }
    const slot = this.pendingNativeUserInputs.shift();
    if (slot) {
      return this.context.recordNativeTurn(slot.id, 'user', trimmed, true);
    }
    return this.context.recordNativeTurn(`asr:${asrId}`, 'user', trimmed, true);
  }
  nativeHandoff(
    id: string,
    supplement: string,
    requestText?: string,
    delivery?: VoiceCallHandoffDelivery,
  ): Promise<boolean> {
    this.assertActive();
    const idx = this.pendingNativeUserInputs.findIndex((item) => item.id === id);
    if (idx >= 0) this.pendingNativeUserInputs.splice(idx, 1);
    const request = requestText?.trim();
    if (request && this.context) {
      const existing = this.context.record.turns.find(
        (turn) => turn.id === id && turn.role === 'user' && turn.complete,
      );
      if (!existing) {
        this.context.recordNativeTurn(id, 'user', request, true);
        this.lastHandoffRequestInput = { id, at: (this.input.now ?? Date.now)() };
      }
      return this.context.handoffNativeTurn(id, supplement, request, delivery);
    }
    return this.context?.handoffNativeTurn(id, supplement, undefined, delivery) ?? Promise.resolve(false);
  }

  async nativeHandoffWithReceipt(
    id: string,
    supplement: string,
    requestText?: string,
    delivery?: VoiceCallHandoffDelivery,
  ): Promise<VoiceNativeHandoffReceipt> {
    const taskId = `voice-task:${this.input.callId}:${id}`;
    const accepted = await this.nativeHandoff(id, supplement, requestText, delivery);
    const receipt = this.handoffReceipts.get(taskId);
    if (!receipt) {
      return { accepted, ...(accepted ? { taskId } : {}) };
    }
    return {
      accepted,
      ...(accepted ? { taskId } : {}),
      ...(receipt.delivery ? { delivery: receipt.delivery } : {}),
      ...(receipt.queuedMessageId ? { queuedMessageId: receipt.queuedMessageId } : {}),
      ...(receipt.queuePosition !== undefined ? { queuePosition: receipt.queuePosition } : {}),
      ...(receipt.activeTurnRunning !== undefined
        ? { activeTurnRunning: receipt.activeTurnRunning }
        : {}),
      ...(receipt.canSteer !== undefined ? { canSteer: receipt.canSteer } : {}),
      ...(receipt.reason ? { reason: receipt.reason } : {}),
    };
  }

  async getChatState(
    input?: number | { sessionId?: string; limit?: number },
  ): Promise<VoiceChatStateSnapshot> {
    this.assertActive();
    const rawSessionId = typeof input === 'object' && input ? input.sessionId?.trim() : undefined;
    const targetSessionId = rawSessionId || this.input.sessionId;
    const isCurrent = targetSessionId === this.input.sessionId;
    const requestedLimit = typeof input === 'number' ? input : input?.limit;
    const defaultLimit = isCurrent ? 8 : 6;
    const maxLimit = isCurrent ? 20 : 15;
    const maxChars = isCurrent ? 800 : 500;
    const clamped =
      typeof requestedLimit === 'number' && Number.isFinite(requestedLimit)
        ? Math.max(1, Math.min(maxLimit, Math.floor(requestedLimit)))
        : defaultLimit;

    let clearBoundary = this.clearBoundary;
    let targetTitle: string | undefined;
    let targetProject: string | undefined;

    if (!isCurrent) {
      if (!this.db) {
        return { ok: false, sessionId: targetSessionId, isCurrent: false, session: null, recentMessages: [], reason: 'NOT_FOUND' };
      }
      const targetRow = await this.db.client.queryOne<{
        title: string | null;
        workingDir: string | null;
        projectDir: string | null;
        workspaceKind: string | null;
        clearedAt: number | null;
      }>(
        `SELECT title, working_dir AS workingDir, project_dir AS projectDir,
          workspace_kind AS workspaceKind, cleared_at AS clearedAt
         FROM sessions
         WHERE id = ? AND status != 'deleted' AND hidden_at IS NULL
           AND (orca_role IS NULL OR orca_role != 'worker')
           AND ${remoteVisibleSessionSql('sessions')}`,
        [targetSessionId],
      );
      this.assertActive();
      if (!targetRow) {
        return {
          ok: false,
          sessionId: targetSessionId,
          isCurrent: false,
          session: null,
          recentMessages: [],
          reason: 'NOT_FOUND',
        };
      }
      clearBoundary = targetRow.clearedAt;
      targetTitle = (targetRow.title ?? '').trim().slice(0, 100) || undefined;
      const dir =
        targetRow.workspaceKind === 'dialogue'
          ? ''
          : (targetRow.projectDir || targetRow.workingDir || '').trim();
      targetProject = dir ? path.basename(dir) : undefined;
    }

    const [session, rows] = await Promise.all([
      this.readLiveStateSafe(targetSessionId),
      this.db
        ? this.db.client.query<{
            role: string;
            content: string;
            meta: string | null;
            createdAt?: number | string | null;
          }>(
            `SELECT role, content, agent_meta AS meta, created_at AS createdAt FROM messages
              WHERE session_id = ? AND rewind_at IS NULL
                AND role IN ('user', 'assistant', 'error')
                AND content NOT IN ('', '""')
                AND (? IS NULL OR created_at > ?)
              ORDER BY rowid DESC LIMIT ?`,
            [targetSessionId, clearBoundary, clearBoundary, clamped * 3],
          )
        : Promise.resolve([]),
    ]);
    this.assertActive();
    if (isCurrent) this.latestLiveState = session;
    const locale = this.nativeReference.locale;
    const recentMessages: VoiceChatMessageSnapshot[] = [];
    for (const row of rows) {
      let meta: Record<string, unknown> | null = null;
      try {
        meta = JSON.parse(row.meta ?? '{}') as Record<string, unknown>;
      } catch {
        meta = null;
      }
      if (meta?.voiceCall || meta?.autoResume === true || meta?.assistantPhase === 'commentary') {
        continue;
      }
      const text = extractStoredMessageText(row.content, row.role).trim();
      if (!text) continue;
      if (row.role === 'user' && text.startsWith(UI_ACTION_TRIGGER_PREFIX)) continue;
      const at = formatMainChatTurnTime(row.createdAt, locale);
      recentMessages.push({
        role: row.role === 'error' ? 'error' : row.role === 'user' ? 'user' : 'assistant',
        text: text.slice(0, maxChars),
        ...(at ? { at } : {}),
        ...(row.role === 'assistant' ? { completed: meta?.turnCompleted === true } : {}),
      });
      if (recentMessages.length >= clamped) break;
    }
    recentMessages.reverse();
    return {
      ok: true,
      sessionId: targetSessionId,
      isCurrent,
      ...(targetTitle ? { title: targetTitle } : {}),
      ...(targetProject ? { project: targetProject } : {}),
      session,
      recentMessages,
    };
  }

  async listTasks(input?: {
    view?: VoiceTaskListView;
    query?: string;
    limit?: number;
  }): Promise<VoiceTaskListResult> {
    this.assertActive();
    const view = input?.view ?? 'all';
    try {
      if (typeof listVoiceTasks !== 'function') {
        return {
          ok: false,
          view,
          totalMatching: 0,
          counts: { inbox: 0, working: 0, needsAttention: 0 },
          tasks: [],
          reason: 'TASK_LIST_UNAVAILABLE',
        };
      }
      const res = await listVoiceTasks({
        ...input,
        currentSessionId: this.input.sessionId,
      });
      this.assertActive();
      return res;
    } catch (error) {
      return {
        ok: false,
        view,
        totalMatching: 0,
        counts: { inbox: 0, working: 0, needsAttention: 0 },
        tasks: [],
        reason: classifyHandoffError(error),
      };
    }
  }

  async openTask(sessionId: string): Promise<VoiceOpenTaskResult> {
    this.assertActive();
    try {
      if (typeof openVoiceTask !== 'function') {
        return { ok: false, sessionId, reason: 'OPEN_TASK_UNAVAILABLE' };
      }
      const result = await openVoiceTask({
        targetSessionId: sessionId,
        authorizationGuard: this.createAuthorizationGuard(),
      });
      log.info('call open_task settled', {
        callId: this.input.callId,
        ok: result.ok,
      });
      return result;
    } catch (error) {
      return {
        ok: false,
        sessionId,
        reason: classifyHandoffError(error),
      };
    }
  }

  async stopCurrentTurn(): Promise<VoiceSessionStopResult> {
    this.assertActive();
    try {
      const result = await stopVoiceSessionTurn({
        targetSessionId: this.input.sessionId,
        authorizationGuard: this.createAuthorizationGuard(),
      });
      log.info('call stop_chat settled', {
        callId: this.input.callId,
        ok: result.ok,
        status: result.status,
      });
      return result;
    } catch (error) {
      return {
        ok: false,
        status: 'failed',
        reason: classifyHandoffError(error),
      };
    }
  }

  async manageQueue(input: {
    action: VoiceSessionQueueAction;
    queuedMessageId: string;
    message?: string;
    position?: number;
  }): Promise<VoiceSessionQueueManageResult> {
    this.assertActive();
    try {
      const result = await manageVoiceSessionQueue({
        targetSessionId: this.input.sessionId,
        action: input.action,
        queuedMessageId: input.queuedMessageId,
        ...(input.message !== undefined ? { message: input.message } : {}),
        ...(input.position !== undefined ? { position: input.position } : {}),
        authorizationGuard: this.createAuthorizationGuard(),
      });
      if (result.ok && input.action === 'cancel') {
        this.progressStates.delete(input.queuedMessageId);
        this.steeredHandoffTargetTurnIds.delete(input.queuedMessageId);
        this.context?.cancelHandoff(input.queuedMessageId);
      } else if (
        result.ok &&
        input.action === 'steer' &&
        result.delivery === 'steered' &&
        result.activeTurnClientId &&
        this.context?.record.handoffs.some(
          (item) => item.id === input.queuedMessageId && item.state === 'accepted',
        )
      ) {
        this.recordSteeredHandoffTarget(input.queuedMessageId, result.activeTurnClientId);
      }
      log.info('call manage_queue settled', {
        callId: this.input.callId,
        action: input.action,
        ok: result.ok,
        ...(result.delivery ? { delivery: result.delivery } : {}),
      });
      return result;
    } catch (error) {
      return {
        ok: false,
        action: input.action,
        queuedMessageId: input.queuedMessageId,
        reason: classifyHandoffError(error),
      };
    }
  }
  nativeInterrupt(id: string): void { if (!this.ended) this.context?.interruptNativeTurn(id); }

  private ensureMessageSubscription(): void {
    if (this.unsubscribeBroadcast || this.ended || typeof subscribeSessionMessageBroadcast !== 'function')
      return;
    this.unsubscribeBroadcast = subscribeSessionMessageBroadcast(this.input.sessionId, () => {
      this.nudgePoll();
      this.scheduleChatSync();
    });
  }

  private clearMessageSubscription(): void {
    this.unsubscribeBroadcast?.();
    this.unsubscribeBroadcast = undefined;
  }

  private scheduleChatSync(): void {
    if (!this.input.nativeChatSync || this.ended || !this.current()) return;
    if (this.syncingChat) {
      this.chatSyncQueued = true;
      return;
    }
    if (this.chatSyncTimer) return;
    this.chatSyncTimer = setTimeout(() => {
      this.chatSyncTimer = undefined;
      void this.syncLiveChat();
    }, CHAT_SYNC_DEBOUNCE_MS);
  }

  private async syncLiveChat(): Promise<void> {
    if (!this.input.nativeChatSync || this.ended || !this.current() || !this.db) return;
    this.syncingChat = true;
    try {
      const rows = await this.db.client.query<{
        rowid: number;
        clientId: string | null;
        role: string;
        content: string;
        meta: string | null;
        createdAt?: number | string | null;
      }>(
        `SELECT rowid, client_id AS clientId, role, content, agent_meta AS meta, created_at AS createdAt
          FROM messages
          WHERE session_id = ? AND rewind_at IS NULL AND rowid > ?
          AND (? IS NULL OR created_at > ?)
          AND (role IN ('user', 'error') OR (
            role = 'assistant' AND CASE WHEN json_valid(agent_meta)
              THEN json_extract(agent_meta, '$.turnCompleted') = 1 END
          ))
          ORDER BY rowid DESC LIMIT 40`,
        [this.input.sessionId, this.chatSyncStartRowId, this.clearBoundary, this.clearBoundary],
      );
      if (this.ended || !this.current()) return;
      const voiceTaskPrefix = `voice-task:${this.input.callId}:`;
      const acceptedHandoffIds = new Set<string>();
      for (const task of this.context?.record.handoffs ?? []) {
        if (task.state !== 'accepted') continue;
        for (const id of this.handoffTurnClientIds(task.id)) {
          acceptedHandoffIds.add(id);
        }
      }

      const newMessages: VoiceChatMessageSnapshot[] = [];
      const locale = this.nativeReference.locale;

      // The provider needs recent completed turns. Re-read this bounded window so
      // a durable assistant row can enter it when its completion metadata arrives.
      for (const row of rows.reverse()) {
        let meta: Record<string, unknown> | null = null;
        try {
          meta = JSON.parse(row.meta ?? '{}') as Record<string, unknown>;
        } catch {
          meta = null;
        }
        const isAssistant = row.role === 'assistant';
        const isVoiceCallCard = Boolean(meta?.voiceCall);
        const isReplyToActiveVoiceHandoff =
          (isAssistant || row.role === 'error') &&
          typeof meta?.replyToClientId === 'string' &&
          acceptedHandoffIds.has(meta.replyToClientId);

        if (
          !this.syncedChatRowIds.has(row.rowid) &&
          !this.deliveredResultRowIds.has(row.rowid) &&
          !isVoiceCallCard &&
          !isReplyToActiveVoiceHandoff &&
          meta?.autoResume !== true &&
          meta?.assistantPhase !== 'commentary' &&
          (row.role === 'user' ||
            row.role === 'error' ||
            (isAssistant && meta?.turnCompleted === true))
        ) {
          const text = extractStoredMessageText(row.content, row.role).trim();
          const isOwnVoiceUserRow =
            row.role === 'user' &&
            typeof row.clientId === 'string' &&
            row.clientId.startsWith(voiceTaskPrefix);
          const isHiddenTrigger =
            row.role === 'user' && text.startsWith(UI_ACTION_TRIGGER_PREFIX);

          if (text && !isOwnVoiceUserRow && !isHiddenTrigger) {
            const at = formatMainChatTurnTime(row.createdAt, locale);
            const entry: VoiceChatMessageSnapshot = {
              role: row.role === 'error' ? 'error' : row.role === 'user' ? 'user' : 'assistant',
              text: text.slice(0, 800),
              ...(at ? { at } : {}),
              ...(isAssistant ? { completed: true } : {}),
            };
            newMessages.push(entry);
            if (entry.role !== 'error') {
              this.observedMainChat.push({
                role: entry.role,
                content: entry.text,
                ...(at ? { at } : {}),
              });
              if (this.observedMainChat.length > 16) {
                this.observedMainChat.splice(0, this.observedMainChat.length - 16);
              }
            }
          }
          this.syncedChatRowIds.add(row.rowid);
          if (this.syncedChatRowIds.size > 500) {
            const oldest = this.syncedChatRowIds.values().next().value;
            if (typeof oldest === 'number') this.syncedChatRowIds.delete(oldest);
          }
        }

      }

      if (newMessages.length > 0 && !this.ended && this.current()) {
        const state = await this.readLiveStateSafe();
        this.latestLiveState = state;
        if (!this.ended && this.current()) {
          const sessionTitle =
            this.nativeReference.targetKind === 'session'
              ? this.nativeReference.taskTitle
              : this.nativeReference.companionName;
          this.input.nativeChatSync({
            ...(sessionTitle ? { sessionTitle } : {}),
            messages: newMessages,
            state,
          });
        }
      }
    } catch {
      /* Live chat sync is best-effort and must never interrupt the voice call. */
    } finally {
      this.syncingChat = false;
      if (this.chatSyncQueued && !this.ended && this.current()) {
        this.chatSyncQueued = false;
        this.scheduleChatSync();
      }
    }
  }

  private nudgePoll(): void {
    if (this.ended || !this.current()) return;
    if (!this.context?.record.handoffs.some((item) => item.state === 'accepted')) return;
    this.schedulePoll(WAKEUP_POLL_MS);
  }

  private save(record: VoiceCallRecord): void {
    const snapshot = structuredClone(record);
    let stage: 'owner' | 'insert' | 'update' | 'publish' = 'owner';
    this.saveTail = this.saveTail
      .catch(() => undefined)
      .then(async () => {
        this.assertCurrent();
        const id = `voice-call:${this.input.callId}`;
        stage = 'insert';
        await createMessage(
          this.input.sessionId,
          {
            clientId: id,
            role: 'assistant',
            content: '',
            createdAt: record.startedAt,
            agentMeta: { voiceCall: snapshot },
          },
          {
            broadcastOwnerScope: this.broadcastScope,
            expectedClearBoundaryMs: this.clearBoundary,
            // createMessage captures this owner's DbClient synchronously and
            // checks /clear atomically in message.insert. Its staged publication
            // callback cannot be combined with that guard. Fence broadcasts by
            // both owner and DB generation, then recheck before the next write.
            shouldBroadcast: this.current,
          },
        );
        this.assertCurrent();
        stage = 'update';
        const result = await this.db!.client.exec(
          `UPDATE messages SET agent_meta = json_set(COALESCE(agent_meta, '{}'), '$.voiceCall', json(?))
          WHERE session_id = ? AND client_id = ? AND rewind_at IS NULL
          AND EXISTS (SELECT 1 FROM sessions WHERE id = ? AND cleared_at IS ?)`,
          [
            JSON.stringify(snapshot),
            this.input.sessionId,
            id,
            this.input.sessionId,
            this.clearBoundary,
          ],
        );
        this.assertCurrent();
        if (!result.changes) return;
        this.saved = true;
        stage = 'publish';
        await broadcastMessageAgentMetaUpdate(this.input.sessionId, id, this.broadcastScope);
      })
      .catch((error: unknown) => {
        // Only controlled classifications: database errors can contain SQL,
        // transcript values or paths and must not enter diagnostics verbatim.
        const ownerCurrent = this.current();
        const cleared = typeof error === 'object' && error !== null &&
          'code' in error && error.code === 'REMOTE_OPTIMISTIC_INPUT_CLEARED';
        log.warn('call record persistence failed', {
          callId: this.input.callId,
          ownerCurrent,
          stage,
          reason: !ownerCurrent ? 'owner_changed' : cleared ? 'cleared' : 'storage_failed',
        });
      });
  }

  async submit(id: string, text: string, forceHandoff: boolean): Promise<boolean> {
    this.assertCurrent();
    if (this.ended || !this.context || !text.trim() || this.context.record.turns.length >= 2_000)
      return false;
    const previous = this.knownInputs.get(id);
    if (previous !== undefined && previous !== text) return false;
    this.knownInputs.set(id, text);
    const result = this.context.submit(id, text, forceHandoff);
    // Ordinary input is accepted into the call immediately. Generation failure
    // is reported through its owned transcript, never by holding the mic queue.
    return forceHandoff ? result : true;
  }

  promote(id: string): Promise<boolean> {
    this.assertCurrent();
    return this.ended
      ? Promise.resolve(false)
      : (this.context?.promote(id) ?? Promise.resolve(false));
  }

  private schedulePoll(delayMs = DEFAULT_POLL_MS): void {
    if (this.ended || this.polling || !this.current()) return;
    if (this.timer) {
      if (delayMs >= this.timerDelayMs) return;
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.timerDelayMs = delayMs;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.timerDelayMs = Number.POSITIVE_INFINITY;
      void this.poll();
    }, delayMs);
  }

  private handoffTurnRoot(taskId: string): string {
    let current = taskId;
    for (let remaining = this.steeredHandoffTargetTurnIds.size; remaining > 0; remaining--) {
      const target = this.steeredHandoffTargetTurnIds.get(current);
      if (!target) return current;
      current = target;
    }
    return this.steeredHandoffTargetTurnIds.has(current) ? taskId : current;
  }

  private recordSteeredHandoffTarget(taskId: string, targetTurnClientId: string): void {
    const rootTurnId = this.handoffTurnRoot(targetTurnClientId);
    if (rootTurnId !== taskId) {
      this.steeredHandoffTargetTurnIds.set(taskId, rootTurnId);
    }
  }

  private acceptedTurnSiblings(rootTurnId: string) {
    return (this.context?.record.handoffs ?? []).filter(
      (item) => item.state === 'accepted' && this.handoffTurnRoot(item.id) === rootTurnId,
    );
  }

  private handoffTurnClientIds(taskId: string): Set<string> {
    const rootTurnId = this.handoffTurnRoot(taskId);
    const ids = new Set<string>([taskId, rootTurnId]);
    for (const sibling of this.acceptedTurnSiblings(rootTurnId)) {
      ids.add(sibling.id);
    }
    return ids;
  }

  private tryDeliverCandidateRow(
    taskId: string,
    row: { rowid?: number; role: string; content: string; meta: string | null },
    parsedMeta: Record<string, unknown> | null,
  ): boolean {
    if (!this.context) return false;
    const settleTurnResult = (text: string) => {
      if (typeof row.rowid === 'number') {
        this.deliveredResultRowIds.add(row.rowid);
        this.syncedChatRowIds.add(row.rowid);
      }
      if (row.role === 'assistant') {
        const at = formatMainChatTurnTime(Date.now(), this.nativeReference.locale);
        this.observedMainChat.push({ role: 'assistant', content: text.slice(0, 800), ...(at ? { at } : {}) });
        if (this.observedMainChat.length > 16) {
          this.observedMainChat.splice(0, this.observedMainChat.length - 16);
        }
      }
      // The active client ID advances on each steer. Follow the receipt chain
      // before settling earlier handoffs silently and announcing the latest one.
      const rootTurnId = this.handoffTurnRoot(taskId);
      const siblings = this.acceptedTurnSiblings(rootTurnId);
      const primary = siblings.at(-1) ?? { id: taskId };
      for (const sibling of siblings) {
        if (sibling.id !== primary.id) {
          this.progressStates.delete(sibling.id);
          this.steeredHandoffTargetTurnIds.delete(sibling.id);
          this.context!.deliverResult(sibling.id, text, true);
        }
      }
      this.progressStates.delete(primary.id);
      this.steeredHandoffTargetTurnIds.delete(primary.id);
      this.context!.deliverResult(primary.id, text, false);
    };
    if (row.role === 'error') {
      settleTurnResult(
        JSON.stringify({
          status: 'failed',
          message: 'The task did not complete. Details are in the main chat.',
        }),
      );
      return true;
    }
    if (row.role !== 'assistant' || !parsedMeta) return false;
    if (
      parsedMeta.turnCompleted !== true ||
      parsedMeta.voiceCall ||
      parsedMeta.assistantPhase === 'commentary'
    )
      return false;
    // The message writer stores strings verbatim; older rows can be
    // JSON-encoded strings. Use the existing text reader for both.
    const content = extractStoredMessageText(row.content, row.role);
    if (!content.trim()) return false;
    settleTurnResult(content.slice(0, 32_000));
    return true;
  }

  private async poll(): Promise<void> {
    this.polling = true;
    try {
      if (!this.current() || this.ended || !this.context || !this.db) return;
      for (const task of this.context.record.handoffs.filter((item) => item.state === 'accepted')) {
        // Re-check in case an earlier sibling steered onto the same turn already settled this task.
        if (task.state !== 'accepted') continue;
        // Prefer exact replyToClientId correlation so overlapping handoffs or
        // later user turns never orphan an earlier in-flight task result; follow
        // interrupted-turn autoResume chains linked via recoveryCheckpoint; fall
        // back to scanning up to the next real user turn for legacy rows lacking it.
        const rows = await this.db.client.query<{
          rowid: number;
          clientId: string | null;
          role: string;
          content: string;
          meta: string | null;
        }>(
          `SELECT m.rowid, m.client_id AS clientId, m.role, m.content, m.agent_meta AS meta FROM messages m
            WHERE m.session_id = ? AND m.rewind_at IS NULL AND m.rowid >
              (SELECT rowid FROM messages WHERE session_id = ? AND client_id = ?)
            ORDER BY m.rowid LIMIT 200`,
          [this.input.sessionId, this.input.sessionId, task.id],
        );
        if (!this.current() || this.ended) return;
        const parsed = rows.map((row) => {
          let meta: Record<string, unknown> | null = null;
          try {
            meta = JSON.parse(row.meta ?? '{}') as Record<string, unknown>;
          } catch {
            meta = null;
          }
          return { row, meta };
        });

        // Follow synthetic autoResume user rows belonging to this handoff so
        // mid-turn failover/recovery does not break result delivery.
        const linkedClientIds = this.handoffTurnClientIds(task.id);
        let latestLinkedResumeIndex = -1;
        let seenUnrelatedUser = false;
        for (let i = 0; i < parsed.length; i += 1) {
          const item = parsed[i]!;
          if (item.row.role !== 'user') continue;
          if (item.meta?.autoResume === true) {
            const checkpoint =
              item.meta.recoveryCheckpoint &&
              typeof item.meta.recoveryCheckpoint === 'object' &&
              !Array.isArray(item.meta.recoveryCheckpoint)
                ? (item.meta.recoveryCheckpoint as Record<string, unknown>)
                : null;
            const rootId =
              typeof checkpoint?.rootUserClientId === 'string' ? checkpoint.rootUserClientId : '';
            const failedId =
              typeof checkpoint?.failedUserClientId === 'string'
                ? checkpoint.failedUserClientId
                : '';
            const linked =
              rootId || failedId
                ? linkedClientIds.has(rootId) || linkedClientIds.has(failedId)
                : !seenUnrelatedUser;
            if (linked) {
              if (typeof item.row.clientId === 'string' && item.row.clientId) {
                linkedClientIds.add(item.row.clientId);
              }
              latestLinkedResumeIndex = i;
              continue;
            }
          }
          if (item.row.clientId && linkedClientIds.has(item.row.clientId)) continue;
          seenUnrelatedUser = true;
        }

        let delivered = false;
        const matchedReplyRows: Array<{
          row: { role: string; content: string; meta: string | null };
          meta: Record<string, unknown> | null;
        }> = [];
        for (let i = 0; i < parsed.length; i += 1) {
          const item = parsed[i]!;
          const replyTo = item.meta?.replyToClientId;
          if (typeof replyTo !== 'string' || !linkedClientIds.has(replyTo)) continue;
          matchedReplyRows.push(item);
          if (item.row.role === 'error' && i < latestLinkedResumeIndex) continue;
          if (this.tryDeliverCandidateRow(task.id, item.row, item.meta)) {
            delivered = true;
            break;
          }
        }
        if (delivered) {
          this.progressStates.delete(task.id);
          continue;
        }

        const fallbackRows: Array<{
          row: { role: string; content: string; meta: string | null };
          meta: Record<string, unknown> | null;
        }> = [];
        for (let i = 0; i < parsed.length; i += 1) {
          const item = parsed[i]!;
          if (item.row.role === 'user') {
            if (item.row.clientId && linkedClientIds.has(item.row.clientId)) continue;
            break;
          }
          if (
            typeof item.meta?.replyToClientId === 'string' &&
            !linkedClientIds.has(item.meta.replyToClientId)
          )
            continue;
          fallbackRows.push(item);
          if (item.row.role === 'error' && i < latestLinkedResumeIndex) continue;
          if (this.tryDeliverCandidateRow(task.id, item.row, item.meta)) {
            delivered = true;
            break;
          }
        }
        if (delivered) {
          this.progressStates.delete(task.id);
          continue;
        }

        const siblings = this.acceptedTurnSiblings(this.handoffTurnRoot(task.id));
        if (siblings.at(-1)?.id === task.id) {
          this.maybeEmitTaskProgress(
            task.id,
            matchedReplyRows.length > 0 ? matchedReplyRows : fallbackRows,
          );
        }
      }
    } catch {
      log.warn('call result observation failed', { callId: this.input.callId });
    } finally {
      this.polling = false;
      if (this.context?.record.handoffs.some((item) => item.state === 'accepted')) {
        this.ensureMessageSubscription();
        this.schedulePoll();
      } else if (!this.input.nativeChatSync) {
        this.clearMessageSubscription();
      }
    }
  }

  private maybeEmitTaskProgress(
    taskId: string,
    rows: ReadonlyArray<{
      row: { role: string; content: string; meta: string | null };
      meta: Record<string, unknown> | null;
    }>,
  ): void {
    if (!this.input.nativeProgress || !rows.length) return;
    const now = (this.input.now ?? Date.now)();
    let state = this.progressStates.get(taskId);
    if (!state) {
      state = { acceptedAt: now, lastSentAt: 0, lastKey: '', sentCount: 0 };
      this.progressStates.set(taskId, state);
    }
    const elapsedMs = now - state.acceptedAt;
    if (elapsedMs < PROGRESS_INITIAL_DELAY_MS) return;
    if (state.sentCount >= PROGRESS_MAX_UPDATES) return;
    if (state.lastSentAt > 0 && now - state.lastSentAt < PROGRESS_MIN_INTERVAL_MS) return;

    const events: VoiceCallTaskProgressEvent[] = [];
    for (const { row, meta } of rows) {
      if (row.role === 'tool_use') {
        events.push({ role: 'tool_use', content: row.content });
      } else if (row.role === 'assistant' && !meta?.voiceCall) {
        const text = extractStoredMessageText(row.content, row.role);
        if (text.trim()) {
          events.push({
            role: 'assistant',
            content: text,
            turnCompleted: meta?.turnCompleted === true,
          });
        }
      }
    }
    const milestone = summarizeVoiceCallTaskProgress(events, { zh: this.isChineseCall });
    if (!milestone || milestone.key === 'tool:dispatch-task') return;
    if (state.sentCount > 0 && milestone.key === state.lastKey) return;

    const delivered = this.input.nativeProgress(taskId, {
      elapsedSec: Math.max(1, Math.round(elapsedMs / 1000)),
      summary: milestone.summary,
    });
    if (delivered !== false) {
      state.lastSentAt = now;
      state.lastKey = milestone.key;
      state.sentCount += 1;
    }
  }

  async end(): Promise<void> {
    this.ended = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.timerDelayMs = Number.POSITIVE_INFINITY;
    clearTimeout(this.chatSyncTimer);
    this.chatSyncTimer = undefined;
    this.chatSyncQueued = false;
    this.progressStates.clear();
    this.handoffReceipts.clear();
    this.steeredHandoffTargetTurnIds.clear();
    this.pendingNativeUserInputs.length = 0;
    this.lastHandoffRequestInput = null;
    this.clearMessageSubscription();
    this.context?.end();
    await this.saveTail;
  }
}

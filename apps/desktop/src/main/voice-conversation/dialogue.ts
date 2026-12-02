import path from 'node:path';
import {
  VoiceCallContext,
  formatVoiceCallHandoffMessage,
  summarizeVoiceCallTaskProgress,
  type NativeVoiceCallReference,
  type VoiceCallActiveTaskSummary,
  type VoiceCallRecord,
  type VoiceCallTaskProgress,
  type VoiceCallTaskProgressEvent,
} from '@cindy/maker-core';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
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
  readVoiceCallMemory,
  readVoiceCallUserMemory,
  readVoiceCallUserName,
} from './taskBridge.js';
import { createLogger } from '../logger.js';
import type { ForwardedRequestSource } from '../../shared/forwardedRequest.js';

const log = createLogger('voice-conversation');
const DEFAULT_POLL_MS = 600;
const WAKEUP_POLL_MS = 50;
const PROGRESS_INITIAL_DELAY_MS = 18_000;
const PROGRESS_MIN_INTERVAL_MS = 25_000;
const PROGRESS_MAX_UPDATES = 1;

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
    const route = await this.readActiveRoute();
    const bindingValid = isCompanion
      ? route !== null || (this.input.mode === 'realtime' && (await this.hasValidTargetBinding()))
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

    const recent = await this.db.client.query<{ role: string; content: string; createdAt?: number | string | null }>(
      `SELECT role, content, created_at AS createdAt FROM messages WHERE session_id = ? AND rewind_at IS NULL
        AND role IN ('user','assistant') AND content NOT IN ('','""')
        AND (? IS NULL OR created_at > ?) ORDER BY created_at DESC LIMIT 12`,
      [this.input.sessionId, this.clearBoundary, this.clearBoundary],
    );
    this.assertActive();
    const activeTasks = await this.readActiveTasksSnapshot();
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
              if (!this.current() || this.ended) return false;
              const latest = await this.readActiveRoute();
              return (
                this.current() && !this.ended && JSON.stringify(latest) === JSON.stringify(route)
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
      handoff: async ({ id, inputId, original, supplement }) => {
        this.assertCurrent();
        if (this.ended) return false;
        // The owner said this in the call (2026-11-05): it is the owner's request, reviewed as
        // their own words. The ids let the call find the background work it started.
        const source: ForwardedRequestSource = { sessionId: this.input.sessionId, clientId: inputId,
          plainBody: true, delegatedText: original };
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
        let accepted = false;
        try {
          accepted = await dispatchVoiceTask({
            targetSessionId: this.input.sessionId,
            clientId: id,
            // Original stays the request; host-recorded prior call turns resolve spoken
            // pronouns, and the voice model's supplement stays explicitly non-authoritative.
            message,
            persistedContent: original,
            autoReviewUserText: { kind: 'agent-request', request: source },
            resumeWithStoredPermissionMode: true,
            authorizationGuard: { validate, assertCurrent: this.assertActive },
          });
        } catch (error) {
          log.warn('call task handoff failed', {
            callId: this.input.callId,
            clientId: id,
            reason: classifyHandoffError(error),
          });
          return false;
        }
        log.info('call task handoff', {
          callId: this.input.callId,
          clientId: id,
          accepted,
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
  }

  nativeContext(): NativeVoiceCallReference {
    this.assertActive();
    return this.nativeReference;
  }
  /** Context snapshot enriched with recent turns from this call for seamless auto-reconnect. */
  nativeReconnectContext(): NativeVoiceCallReference {
    this.assertActive();
    const callResumeTurns = (this.context?.record.turns ?? [])
      .filter((turn) => turn.complete !== false && !turn.failed && turn.text.trim().length > 0)
      .slice(-12)
      .map((turn) => ({ role: turn.role, content: turn.text }));
    return {
      ...this.nativeReference,
      currentTime: formatCallCurrentTime(this.nativeReference.locale),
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
  nativeHandoff(id: string, supplement: string, requestText?: string): Promise<boolean> {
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
      return this.context.handoffNativeTurn(id, supplement, request);
    }
    return this.context?.handoffNativeTurn(id, supplement) ?? Promise.resolve(false);
  }
  nativeInterrupt(id: string): void { if (!this.ended) this.context?.interruptNativeTurn(id); }

  private ensureMessageSubscription(): void {
    if (this.unsubscribeBroadcast || this.ended || typeof subscribeSessionMessageBroadcast !== 'function')
      return;
    this.unsubscribeBroadcast = subscribeSessionMessageBroadcast(this.input.sessionId, () => {
      this.nudgePoll();
    });
  }

  private clearMessageSubscription(): void {
    this.unsubscribeBroadcast?.();
    this.unsubscribeBroadcast = undefined;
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

  private tryDeliverCandidateRow(
    taskId: string,
    row: { role: string; content: string; meta: string | null },
    parsedMeta: Record<string, unknown> | null,
  ): boolean {
    if (!this.context) return false;
    if (row.role === 'error') {
      this.context.deliverResult(
        taskId,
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
    this.context.deliverResult(taskId, content.slice(0, 32_000));
    return true;
  }

  private async poll(): Promise<void> {
    this.polling = true;
    try {
      if (!this.current() || this.ended || !this.context || !this.db) return;
      for (const task of this.context.record.handoffs.filter((item) => item.state === 'accepted')) {
        // Prefer exact replyToClientId correlation so overlapping handoffs or
        // later user turns never orphan an earlier in-flight task result; follow
        // interrupted-turn autoResume chains linked via recoveryCheckpoint; fall
        // back to scanning up to the next real user turn for legacy rows lacking it.
        const rows = await this.db.client.query<{
          clientId: string | null;
          role: string;
          content: string;
          meta: string | null;
        }>(
          `SELECT m.client_id AS clientId, m.role, m.content, m.agent_meta AS meta FROM messages m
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
        const linkedClientIds = new Set<string>([task.id]);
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

        this.maybeEmitTaskProgress(
          task.id,
          matchedReplyRows.length > 0 ? matchedReplyRows : fallbackRows,
        );
      }
    } catch {
      log.warn('call result observation failed', { callId: this.input.callId });
    } finally {
      this.polling = false;
      if (this.context?.record.handoffs.some((item) => item.state === 'accepted')) {
        this.ensureMessageSubscription();
        this.schedulePoll();
      } else {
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
    this.progressStates.clear();
    this.pendingNativeUserInputs.length = 0;
    this.lastHandoffRequestInput = null;
    this.clearMessageSubscription();
    this.context?.end();
    await this.saveTail;
  }
}

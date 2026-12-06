/**
 * Unified turn-level notification policy ("turn silence"), shared by Desktop Main
 * and the Node Host (Electron-free).
 *
 * Replaces scheduler-only silence checks with a general per-session active-turn
 * policy that covers scheduled runs, `send_to_session(..., silent: true)`,
 * Orca `send_to_lead(..., silent: true)`, and in-turn `silence_current_turn` /
 * `notify_current_turn` tool calls.
 *
 * Safety invariants (fail-safe):
 * - Only successful non-continuation `done` events can be silenced; terminal
 *   errors and user interaction requests (permission / ask_user / plan_review /
 *   input_handoff) are never silenced.
 * - State lives in memory only: a process crash/restart defaults back to normal
 *   notification rather than dropping an alert.
 * - Human intervention (new prompt, steer, continue) immediately restores normal
 *   notification and cancels any pending quiet auto-archive for that turn.
 */

import { randomUUID } from 'node:crypto';
import type { AgentEvent } from '@cindy/maker-core';
import { isSilencedSchedulerTurn } from '../scheduler-host/silent-output.js';

export type TurnNotificationMode = 'notify' | 'silent';

const completionSilenceByEvent = new WeakMap<Pick<AgentEvent, 'turnOrigin' | 'agentMeta'>, boolean>();

export function stampTurnCompletionPolicy(
  registry: (Pick<TurnNotificationRegistry, 'isSilenced' | 'hasQuietArchivePending'> &
    Partial<Pick<TurnNotificationRegistry, 'getActiveRecord'>>) | null | undefined,
  sessionId: string,
  event: AgentEvent,
  originalEvent: AgentEvent = event,
): AgentEvent {
  const record = registry?.getActiveRecord?.(sessionId);
  const sameGeneration = event.sessionTurnGeneration == null || record?.turnGeneration == null ||
    event.sessionTurnGeneration === record.turnGeneration;
  const explicit = sameGeneration ? record?.explicitOverride : undefined;
  const silent = explicit !== 'notify' && (registry?.isSilenced(sessionId, event) ?? isEventMarkedSilentCompletion(event));
  completionSilenceByEvent.set(originalEvent, silent);
  if (!silent && explicit !== 'notify') return event;
  return {
    ...event,
    agentMeta: {
      ...event.agentMeta,
      ...(silent ? { silentCompletion: true, ...(registry?.hasQuietArchivePending(sessionId) ? { quietArchivePending: true } : {}) } : {}),
      ...(explicit ? { turnInboxPolicy: explicit } : {}),
    },
  };
}

export interface QuietTurnArchivePolicy {
  /** Host epoch ms captured when the silent task or turn started. */
  startedAtMs: number;
  /** True when the session was newly created solely for this silent dispatch. */
  createdForSilentDispatch: boolean;
  /** Prior `archived_at` preserved if an archived session was restored for a quiet turn. */
  priorArchivedAt?: number | null;
}

export interface TurnNotificationRecord {
  sessionId: string;
  mode: TurnNotificationMode;
  /** Explicit per-turn override (`send_to_session(silent)`, `silence_current_turn`, `notify_current_turn`). */
  explicitOverride?: TurnNotificationMode;
  /** Host project key (`local:<dir>` / `remote:<host>:<dir>`) for dynamic project-level Do-Not-Disturb. */
  projectKey?: string | null;
  /** True when the turn was dispatched with `silent: true` (skipped upfront list/snooze bump). */
  presetSilent: boolean;
  /** Unique token identifying this silent turn for `SilencedRelayHoldRegistry`. */
  turnToken: string;
  clientId?: string;
  turnGeneration?: number | null;
  quietArchive?: QuietTurnArchivePolicy;
}

export interface BeginTurnNotificationInput {
  mode: TurnNotificationMode;
  presetSilent?: boolean;
  projectKey?: string | null;
  clientId?: string;
  turnGeneration?: number | null;
  quietArchive?: QuietTurnArchivePolicy;
  /**
   * When an automatic continuation (silent-stop / transient reconnect auto-resume)
   * re-dispatches the same logical turn, preserve its active mode and quietArchive.
   */
  preserveExistingForAutoResume?: boolean;
}

export interface SettledTurnNotification {
  silenced: boolean;
  presetSilent: boolean;
  turnToken?: string;
  quietArchive?: QuietTurnArchivePolicy;
}

export type TurnNotificationChangeEvent =
  | { type: 'silenced'; sessionId: string; turnToken: string }
  | { type: 'notified'; sessionId: string; turnToken: string }
  | { type: 'settled'; sessionId: string; turnToken: string; silenced: boolean };

export interface TurnNotificationRegistry {
  beginTurn(sessionId: string, input: BeginTurnNotificationInput): TurnNotificationRecord;
  bindTurnGeneration(sessionId: string, turnGeneration: number | null | undefined): void;
  bindProjectKey(sessionId: string, projectKey: string | null | undefined): void;
  setMode(sessionId: string, mode: TurnNotificationMode): TurnNotificationRecord;
  onUserAction(sessionId: string): void;
  noteUserInteraction(sessionId: string): boolean;
  getActiveRecord(sessionId: string): TurnNotificationRecord | undefined;
  isSilenced(sessionId: string, event?: Pick<AgentEvent, 'turnOrigin' | 'agentMeta' | 'sessionTurnGeneration'>): boolean;
  getInflightSilentToken(sessionId: string): string | null;
  hasQuietArchivePending(sessionId: string): boolean;
  settleTurn(sessionId: string, outcome: 'done' | 'error' | 'aborted', generation?: number): SettledTurnNotification;
  clearSession(sessionId: string): void;
  clearAll(): void;
  subscribe(listener: (event: TurnNotificationChangeEvent) => void): () => void;
}

export interface TurnNotificationRegistryOptions {
  createToken?: () => string;
  /** Dynamic check for project-level Do-Not-Disturb (Plan B: silences normal completions while preserving error/interaction alerts). */
  isProjectKeyMuted?: (projectKey: string) => boolean;
}

export function createTurnNotificationRegistry(
  optionsOrCreateToken?: TurnNotificationRegistryOptions | (() => string),
): TurnNotificationRegistry {
  const createToken =
    typeof optionsOrCreateToken === 'function'
      ? optionsOrCreateToken
      : (optionsOrCreateToken?.createToken ?? (() => `silent-turn:${randomUUID()}`));
  const isProjectKeyMuted =
    typeof optionsOrCreateToken === 'object' ? optionsOrCreateToken?.isProjectKeyMuted : undefined;
  const records = new Map<string, TurnNotificationRecord>();
  const listeners = new Set<(event: TurnNotificationChangeEvent) => void>();

  const resolveMode = (record: TurnNotificationRecord): TurnNotificationMode => {
    if (record.explicitOverride !== undefined) return record.explicitOverride;
    if (record.projectKey && isProjectKeyMuted?.(record.projectKey) === true) return 'silent';
    return record.mode;
  };

  const emit = (event: TurnNotificationChangeEvent): void => {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        // Best-effort observer notification; never disrupt turn lifecycle.
      }
    }
  };

  return {
    beginTurn(sessionId, input) {
      const existing = records.get(sessionId);
      if (input.preserveExistingForAutoResume && existing) {
        const preserved: TurnNotificationRecord = {
          ...existing,
          ...(input.clientId !== undefined ? { clientId: input.clientId } : {}),
          ...(input.turnGeneration !== undefined ? { turnGeneration: input.turnGeneration } : {}),
          ...(input.projectKey !== undefined ? { projectKey: input.projectKey } : {}),
        };
        records.set(sessionId, preserved);
        return preserved;
      }
      const wasSilent = existing ? resolveMode(existing) === 'silent' : false;
      const projectKey = input.projectKey !== undefined ? input.projectKey : existing?.projectKey;
      const record: TurnNotificationRecord = {
        sessionId,
        mode: input.mode,
        ...(input.mode === 'silent' ? { explicitOverride: 'silent' as const } : {}),
        ...(projectKey !== undefined ? { projectKey } : {}),
        presetSilent: input.presetSilent === true,
        turnToken: createToken(),
        ...(input.clientId !== undefined ? { clientId: input.clientId } : {}),
        ...(input.turnGeneration !== undefined ? { turnGeneration: input.turnGeneration } : {}),
        ...(input.quietArchive ? { quietArchive: { ...input.quietArchive } } : {}),
      };
      records.set(sessionId, record);
      const nowSilent = resolveMode(record) === 'silent';
      if (nowSilent) {
        emit({ type: 'silenced', sessionId, turnToken: record.turnToken });
      } else if (wasSilent && existing) {
        emit({ type: 'notified', sessionId, turnToken: existing.turnToken });
      }
      return record;
    },

    bindTurnGeneration(sessionId, turnGeneration) {
      if (typeof turnGeneration !== 'number') return;
      const record = records.get(sessionId);
      if (!record) return;
      record.turnGeneration = turnGeneration;
    },

    bindProjectKey(sessionId, projectKey) {
      if (projectKey === undefined) return;
      const existing = records.get(sessionId);
      if (existing) {
        if (existing.projectKey === undefined) {
          existing.projectKey = projectKey;
        }
        return;
      }
      if (!projectKey) return;
      const created: TurnNotificationRecord = {
        sessionId,
        mode: 'notify',
        projectKey,
        presetSilent: false,
        turnToken: createToken(),
      };
      records.set(sessionId, created);
      if (resolveMode(created) === 'silent') {
        emit({ type: 'silenced', sessionId, turnToken: created.turnToken });
      }
    },

    setMode(sessionId, mode) {
      const existing = records.get(sessionId);
      if (existing) {
        const before = resolveMode(existing);
        existing.mode = mode;
        existing.explicitOverride = mode;
        if (mode === 'notify') {
          // Explicit request to notify the user cancels auto-archive so the task stays open.
          existing.quietArchive = undefined;
        }
        if (before !== mode) {
          emit({
            type: mode === 'silent' ? 'silenced' : 'notified',
            sessionId,
            turnToken: existing.turnToken,
          });
        }
        return existing;
      }
      const created: TurnNotificationRecord = {
        sessionId,
        mode,
        explicitOverride: mode,
        presetSilent: false,
        turnToken: createToken(),
      };
      records.set(sessionId, created);
      if (mode === 'silent') {
        emit({ type: 'silenced', sessionId, turnToken: created.turnToken });
      }
      return created;
    },

    onUserAction(sessionId) {
      const existing = records.get(sessionId);
      if (!existing) return;
      const wasSilent = resolveMode(existing) === 'silent';
      existing.mode = 'notify';
      existing.explicitOverride = undefined;
      existing.quietArchive = undefined;
      const stillSilent = resolveMode(existing) === 'silent';
      if (wasSilent && !stillSilent) {
        emit({ type: 'notified', sessionId, turnToken: existing.turnToken });
      }
    },

    noteUserInteraction(sessionId) {
      const record = records.get(sessionId);
      if (!record?.presetSilent) return false;
      record.quietArchive = undefined;
      return true;
    },

    getActiveRecord(sessionId) {
      return records.get(sessionId);
    },

    isSilenced(sessionId, event) {
      if (event && isEventMarkedSilentCompletion(event)) return true;
      const record = records.get(sessionId);
      if (!record || resolveMode(record) !== 'silent') return false;
      if (
        event?.sessionTurnGeneration !== undefined &&
        record.turnGeneration !== undefined &&
        record.turnGeneration !== null &&
        event.sessionTurnGeneration !== record.turnGeneration
      ) {
        return false;
      }
      return true;
    },

    getInflightSilentToken(sessionId) {
      const record = records.get(sessionId);
      return record && resolveMode(record) === 'silent' ? record.turnToken : null;
    },

    hasQuietArchivePending(sessionId) {
      const record = records.get(sessionId);
      return record !== undefined && resolveMode(record) === 'silent' && record.quietArchive !== undefined;
    },

    settleTurn(sessionId, outcome, generation) {
      const record = records.get(sessionId);
      if (!record || (generation !== undefined && record.turnGeneration != null && record.turnGeneration !== generation)) {
        return { silenced: false, presetSilent: false };
      }
      records.delete(sessionId);
      const silenced = outcome === 'done' && resolveMode(record) === 'silent';
      emit({ type: 'settled', sessionId, turnToken: record.turnToken, silenced });
      return {
        silenced,
        presetSilent: record.presetSilent,
        turnToken: record.turnToken,
        ...(silenced && record.quietArchive ? { quietArchive: record.quietArchive } : {}),
      };
    },

    clearSession(sessionId) {
      const record = records.get(sessionId);
      if (!record) return;
      records.delete(sessionId);
      emit({ type: 'settled', sessionId, turnToken: record.turnToken, silenced: false });
    },

    clearAll() {
      const prev = [...records.values()];
      records.clear();
      for (const record of prev) {
        emit({ type: 'settled', sessionId: record.sessionId, turnToken: record.turnToken, silenced: false });
      }
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/**
 * Pure check against event metadata + scheduler live probe (does not require
 * access to the turn registry instance; works in IM relays, Host, and Island).
 */
export function isEventMarkedSilentCompletion(
  event: Pick<AgentEvent, 'turnOrigin' | 'agentMeta'> | undefined,
): boolean {
  if (!event || event.agentMeta?.turnInboxPolicy === 'notify') return false;
  return event.agentMeta?.silentCompletion === true || isSilencedSchedulerTurn(event.turnOrigin);
}

/** Live host turn-silence probe for modules that observe turns without importing register.ts (IM/Hook relays). */
let turnSilenceProbe: ((sessionId: string) => boolean) | null = null;

export function setTurnSilenceProbe(probe: ((sessionId: string) => boolean) | null): void {
  turnSilenceProbe = probe;
}

export function isTurnSilencedByProbe(sessionId: string): boolean {
  return turnSilenceProbe?.(sessionId) === true;
}

export function isSilencedTurnEvent(
  sessionId: string,
  event: Pick<AgentEvent, 'turnOrigin' | 'agentMeta'> | undefined,
): boolean {
  const captured = event && completionSilenceByEvent.get(event);
  if (captured !== undefined) return captured;
  if (event?.agentMeta?.turnInboxPolicy === 'notify') return false;
  return isEventMarkedSilentCompletion(event) || isTurnSilencedByProbe(sessionId);
}

/**
 * Per-turn wire-only notice attached to preset-silent dispatches (never enters
 * system prompt, DB transcript, or queued visible text).
 */
export function buildSilentTurnWireNote(
  hint?: { agentKind: 'claude-code' | 'codex' | 'pi' },
): string {
  const notifyCall = hint?.agentKind === 'pi'
    ? 'cindy_mcp_call_tool，server="cindy_helper"，tool="call_tool"，args={"name":"notify_current_turn","args":{}}'
    : 'cindy_helper 的 call_tool({ name: "notify_current_turn", args: {} })';
  return (
    '[静默轮次] 本轮默认静默：正常完成后不通知用户、不产生未读提醒，也不会把本任务放入收件箱「待处理」' +
    '（对话记录仍保留）。若确认本轮有需要用户关注或处理的结果，请调用 ' +
    `${notifyCall} 主动恢复提醒；出错或需要用户交互时仍会自动提醒。`
  );
}

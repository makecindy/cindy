/**
 * remoteExecutionTracker —— 被控端区分「查看本机」与「正在本机执行命令/任务」的纯状态机。
 * ---------------------------------------------------------------------------
 * 背景：仅订阅 `session:<id>` 只代表远端窗口打开了该任务页面（可能在看，甚至只是停在后台）；
 * 只有当远端确实向本机发起了执行类命令且该任务/操作正在本机运行，或远端正通过远程桌面操控本机时，
 * 才属于高提示强度的 `executing` 状态；其余受控订阅归为温和的 `viewing`。
 *
 * 本模块无 Electron / socket 依赖，Desktop 与 Node Host 共用且易于单测。
 */

import { DL_SESSION_HANDOFF_CHANNEL, SESSION_ACTIVITY_CHANNEL } from '@cindy/device-link';
import { isTerminalAgentErrorEvent } from '@cindy/maker-core';
import { isTurnContinuationBoundaryEvent } from '@cindy/maker-shared/turn-continuation';
import { MAKER_PUSH } from '../maker-ipc/channels.js';
import type { ActiveController } from './subscriptions.js';

const DEFAULT_STARTUP_GRACE_MS = 15_000;
const MAX_INTERACTION_REQUEST_MAPPINGS = 256;

const REMOTE_EXECUTION_CHANNELS: ReadonlySet<string> = new Set([
  'maker:send',
  'maker:steer',
  'maker:input:enqueue',
  'maker:input:steer',
  'maker:input:resume',
  'maker:input:retry-last-error',
  'maker:input:compact',
  'maker:compact-session',
  'maker:goal:set',
  'maker:goal:resume',
  'maker:resolve-interaction',
  'maker:review:start',
  'maker:images:retry',
  DL_SESSION_HANDOFF_CHANNEL,
]);

const REMOTE_STOP_CHANNELS: ReadonlySet<string> = new Set([
  'maker:abort-session',
  'maker:input:stop',
  'maker:close-session',
  'maker:goal:pause',
  'maker:goal:clear',
]);

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const SESSION_HANDOFF_EXECUTE_ACTIONS: ReadonlySet<string> = new Set([
  'create',
  'steer',
  'queue-steer',
]);

const SESSION_CONTROL_EXECUTE_SUBACTIONS: ReadonlySet<string> = new Set([
  'resume',
  'retry',
  'compact',
]);

function classifySessionHandoffCommand(args: readonly unknown[]): 'execute' | 'stop' | 'ignore' {
  const req = recordOf(args[0]);
  if (!req) return 'ignore';
  const action = req.action;
  if (action === undefined) return 'execute';
  if (typeof action !== 'string') return 'ignore';
  if (SESSION_HANDOFF_EXECUTE_ACTIONS.has(action)) return 'execute';
  if (action === 'stop-turn') return 'stop';
  if (action === 'control-session') {
    const subAction = recordOf(req.control)?.action;
    if (typeof subAction === 'string' && SESSION_CONTROL_EXECUTE_SUBACTIONS.has(subAction)) {
      return 'execute';
    }
    if (subAction === 'pause') return 'stop';
  }
  return 'ignore';
}

export function isRemoteExecutionChannel(channel: string): boolean {
  return REMOTE_EXECUTION_CHANNELS.has(channel);
}

export function isRemoteExecutionCommand(channel: string, args: readonly unknown[]): boolean {
  if (!REMOTE_EXECUTION_CHANNELS.has(channel)) return false;
  if (channel === DL_SESSION_HANDOFF_CHANNEL) {
    return classifySessionHandoffCommand(args) === 'execute';
  }
  return true;
}

export function isRemoteStopChannel(channel: string): boolean {
  return REMOTE_STOP_CHANNELS.has(channel);
}

export function extractRemoteCommandSessionId(
  channel: string,
  args: readonly unknown[],
  result?: unknown,
  resolveInteractionSession?: (requestId: string) => string | undefined,
): string | undefined {
  if (channel === 'maker:goal:set') {
    return nonEmptyString(recordOf(args[0])?.sessionId);
  }
  if (channel === 'maker:review:start') {
    const res = recordOf(result);
    return nonEmptyString(res?.reviewerSessionId)
      ?? nonEmptyString(res?.sessionId);
  }
  if (channel === DL_SESSION_HANDOFF_CHANNEL) {
    if (classifySessionHandoffCommand(args) !== 'execute') return undefined;
    const res = recordOf(result);
    const req = recordOf(args[0]);
    return nonEmptyString(res?.targetSessionId)
      ?? nonEmptyString(res?.sessionId)
      ?? nonEmptyString(req?.sessionId)
      ?? nonEmptyString(req?.targetSessionId);
  }
  if (channel === 'maker:resolve-interaction') {
    const requestId = nonEmptyString(args[0]);
    return requestId ? resolveInteractionSession?.(requestId) : undefined;
  }
  if (REMOTE_EXECUTION_CHANNELS.has(channel)) {
    return nonEmptyString(args[0]);
  }
  return undefined;
}

export function extractRemoteStopSessionId(
  channel: string,
  args: readonly unknown[],
): string | undefined {
  if (channel === DL_SESSION_HANDOFF_CHANNEL) {
    if (classifySessionHandoffCommand(args) !== 'stop') return undefined;
    return nonEmptyString(recordOf(args[0])?.sessionId);
  }
  if (!REMOTE_STOP_CHANNELS.has(channel)) return undefined;
  return nonEmptyString(args[0]);
}

export interface RemoteDesktopSessionActivity {
  peer: string;
  controlling: boolean;
}

interface SessionExecutionEntry {
  deviceId: string;
  timer?: ReturnType<typeof setTimeout>;
}

type SessionExecutionPhase = 'running' | 'waiting';

interface InFlightCommandEntry {
  deviceId: string;
  channel: string;
  args: readonly unknown[];
  sessionId?: string;
  terminalSessions: Set<string>;
}

export interface RemoteExecutionTracker {
  beginCommand(deviceId: string, channel: string, args: readonly unknown[]): symbol | null;
  finishCommand(token: symbol | null, ok: boolean, result?: unknown): void;
  observeStopCommand(channel: string, args: readonly unknown[]): void;
  observeBroadcast(channel: string, payload: unknown): void;
  setRemoteDesktopSession(session: RemoteDesktopSessionActivity | null): void;
  needsBroadcastTap(): boolean;
  onBroadcastTapDetached(): void;
  mergeControllers(
    subscribedControllers: readonly ActiveController[],
    resolveName: (deviceId: string) => string,
  ): ActiveController[];
  clearDevice(deviceId: string): void;
  clearAll(): void;
}

export function createRemoteExecutionTracker(options: {
  onChanged: () => void;
  startupGraceMs?: number;
}): RemoteExecutionTracker {
  const startupGraceMs = options.startupGraceMs ?? DEFAULT_STARTUP_GRACE_MS;
  const inFlightCommands = new Map<symbol, InFlightCommandEntry>();
  const sessionOwners = new Map<string, SessionExecutionEntry>();
  const sessionPhases = new Map<string, SessionExecutionPhase>();
  const interactionSessionByRequestId = new Map<string, string>();
  let remoteDesktopSession: RemoteDesktopSessionActivity | null = null;
  let lastSignature = '';

  const resolveInteractionSession = (requestId: string): string | undefined =>
    interactionSessionByRequestId.get(requestId);

  const rememberInteractionRequest = (requestId: string, sessionId: string): void => {
    interactionSessionByRequestId.delete(requestId);
    interactionSessionByRequestId.set(requestId, sessionId);
    if (interactionSessionByRequestId.size > MAX_INTERACTION_REQUEST_MAPPINGS) {
      const oldest = interactionSessionByRequestId.keys().next().value;
      if (oldest !== undefined) interactionSessionByRequestId.delete(oldest);
    }
  };

  const computeExecutingDeviceIds = (): Set<string> => {
    const out = new Set<string>();
    for (const entry of inFlightCommands.values()) out.add(entry.deviceId);
    for (const [sessionId, entry] of sessionOwners) {
      if (sessionPhases.get(sessionId) !== 'waiting') out.add(entry.deviceId);
    }
    if (remoteDesktopSession?.controlling) out.add(remoteDesktopSession.peer);
    return out;
  };

  const needsBroadcastTap = (): boolean => inFlightCommands.size > 0 || sessionOwners.size > 0;

  const computeSignature = (): string => {
    const executing = [...computeExecutingDeviceIds()].sort().join(',');
    const rd = remoteDesktopSession
      ? `${remoteDesktopSession.peer}:${remoteDesktopSession.controlling ? '1' : '0'}`
      : '';
    return `${executing}|${rd}|${needsBroadcastTap()}`;
  };

  const emitIfChanged = (): void => {
    const next = computeSignature();
    if (next === lastSignature) return;
    lastSignature = next;
    options.onChanged();
  };

  const clearSessionOwner = (sessionId: string): void => {
    const existing = sessionOwners.get(sessionId);
    if (!existing) return;
    if (existing.timer !== undefined) clearTimeout(existing.timer);
    sessionOwners.delete(sessionId);
  };

  const markSessionDispatched = (deviceId: string, sessionId: string): void => {
    clearSessionOwner(sessionId);
    if (sessionPhases.has(sessionId)) {
      sessionOwners.set(sessionId, { deviceId });
      return;
    }
    const timer = setTimeout(() => {
      const current = sessionOwners.get(sessionId);
      if (!current || current.timer !== timer) return;
      sessionOwners.delete(sessionId);
      emitIfChanged();
    }, startupGraceMs);
    (timer as { unref?: () => void }).unref?.();
    sessionOwners.set(sessionId, { deviceId, timer });
  };

  const observeSessionPhase = (sessionId: string, phase: SessionExecutionPhase | 'ended'): void => {
    if (phase === 'ended') {
      sessionPhases.delete(sessionId);
      for (const cmd of inFlightCommands.values()) {
        cmd.terminalSessions.add(sessionId);
      }
      clearSessionOwner(sessionId);
    } else {
      sessionPhases.set(sessionId, phase);
      const entry = sessionOwners.get(sessionId);
      if (entry?.timer !== undefined) {
        clearTimeout(entry.timer);
        entry.timer = undefined;
      }
    }
    emitIfChanged();
  };

  return {
    beginCommand(deviceId, channel, args) {
      if (!isRemoteExecutionCommand(channel, args)) return null;
      const sessionId = extractRemoteCommandSessionId(
        channel,
        args,
        undefined,
        resolveInteractionSession,
      );
      const token = Symbol(channel);
      inFlightCommands.set(token, {
        deviceId,
        channel,
        args,
        sessionId,
        terminalSessions: new Set(),
      });
      emitIfChanged();
      return token;
    },

    finishCommand(token, ok, result) {
      if (!token) return;
      const entry = inFlightCommands.get(token);
      if (!entry) return;
      inFlightCommands.delete(token);
      if (ok) {
        const sessionId = extractRemoteCommandSessionId(
          entry.channel,
          entry.args,
          result,
          resolveInteractionSession,
        ) ?? entry.sessionId;
        if (sessionId && !(entry.terminalSessions.has(sessionId) && !sessionPhases.has(sessionId))) {
          markSessionDispatched(entry.deviceId, sessionId);
        }
      }
      emitIfChanged();
    },

    observeStopCommand(channel, args) {
      const sessionId = extractRemoteStopSessionId(channel, args);
      if (!sessionId) return;
      observeSessionPhase(sessionId, 'ended');
    },

    observeBroadcast(channel, payload) {
      const obj = recordOf(payload);
      if (!obj) return;
      const sessionId = nonEmptyString(obj.sessionId);
      if (!sessionId) return;

      if (channel === MAKER_PUSH.INTERACTION_REQUEST) {
        const req = recordOf(obj.request);
        const requestId = nonEmptyString(req?.requestId);
        if (requestId) rememberInteractionRequest(requestId, sessionId);
        return;
      }

      if (channel === SESSION_ACTIVITY_CHANNEL) {
        const phase = nonEmptyString(obj.phase);
        if (phase === 'running') {
          observeSessionPhase(sessionId, 'running');
        } else if (phase === 'completed' || phase === 'error') {
          observeSessionPhase(sessionId, 'ended');
        } else if (phase === 'needs-interaction') {
          observeSessionPhase(sessionId, 'waiting');
        }
        return;
      }

      if (channel === MAKER_PUSH.EVENT) {
        const event = recordOf(obj.event);
        if (!event || event.turnScope === 'background' || isTurnContinuationBoundaryEvent(event)) return;
        const { type, data } = event;
        if (type === 'status') {
          const isRunning = recordOf(data)?.isRunning;
          if (isRunning === false) {
            observeSessionPhase(sessionId, 'ended');
          } else if (isRunning === true && sessionPhases.get(sessionId) !== 'waiting') {
            observeSessionPhase(sessionId, 'running');
          }
        } else if (type === 'done' || (type === 'error' && isTerminalAgentErrorEvent({ type, data }))) {
          observeSessionPhase(sessionId, 'ended');
        }
        return;
      }

      if (channel === MAKER_PUSH.STATUS_CHANGED) {
        if (obj.status === 'closed') {
          observeSessionPhase(sessionId, 'ended');
        }
      }
    },

    setRemoteDesktopSession(session) {
      const next = session?.peer ? { peer: session.peer, controlling: session.controlling === true } : null;
      if (
        remoteDesktopSession?.peer === next?.peer
        && remoteDesktopSession?.controlling === next?.controlling
      ) {
        return;
      }
      remoteDesktopSession = next;
      emitIfChanged();
    },

    needsBroadcastTap,

    onBroadcastTapDetached() {
      sessionPhases.clear();
    },

    mergeControllers(subscribedControllers, resolveName) {
      const executingIds = computeExecutingDeviceIds();
      if (executingIds.size === 0 && !remoteDesktopSession) {
        return [...subscribedControllers];
      }
      const byId = new Map<string, ActiveController>();
      for (const controller of subscribedControllers) {
        byId.set(
          controller.deviceId,
          executingIds.has(controller.deviceId)
            ? { deviceId: controller.deviceId, name: controller.name, activity: 'executing' }
            : { deviceId: controller.deviceId, name: controller.name },
        );
      }
      for (const deviceId of executingIds) {
        if (!byId.has(deviceId)) {
          byId.set(deviceId, {
            deviceId,
            name: resolveName(deviceId),
            activity: 'executing',
          });
        }
      }
      if (remoteDesktopSession && !byId.has(remoteDesktopSession.peer)) {
        byId.set(remoteDesktopSession.peer, {
          deviceId: remoteDesktopSession.peer,
          name: resolveName(remoteDesktopSession.peer),
          ...(remoteDesktopSession.controlling ? { activity: 'executing' as const } : {}),
        });
      }
      return [...byId.values()];
    },

    clearDevice(deviceId) {
      for (const [token, entry] of inFlightCommands) {
        if (entry.deviceId === deviceId) inFlightCommands.delete(token);
      }
      for (const [sessionId, entry] of sessionOwners) {
        if (entry.deviceId === deviceId) clearSessionOwner(sessionId);
      }
      if (remoteDesktopSession?.peer === deviceId) {
        remoteDesktopSession = null;
      }
      emitIfChanged();
    },

    clearAll() {
      inFlightCommands.clear();
      for (const entry of sessionOwners.values()) {
        if (entry.timer !== undefined) clearTimeout(entry.timer);
      }
      sessionOwners.clear();
      sessionPhases.clear();
      interactionSessionByRequestId.clear();
      remoteDesktopSession = null;
      lastSignature = '';
    },
  };
}

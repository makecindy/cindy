import type { ResponseObserver } from '@cindy/anthropic-compat-proxy';
import { isTerminalAgentErrorEvent, type AgentEvent } from '@cindy/maker-core/events';
import { classifyBackgroundCommand } from '@cindy/maker-core/background-command-kind';
import type { Session } from '@cindy/maker-core';
import { createLogger } from '../logger.js';

const log = createLogger('claude-bg-activity');

const ACTIVITY_WINDOW_MS = 30_000;
const TURN_END_GRACE_MS = 2_500;
const STICKY_CACHE_LIMIT = 512;
const STREAM_TOUCH_THROTTLE_MS = 5_000;
const COMMAND_WORK_END_GRACE_MS = 5_000;
const PLUGIN_ENGINE_OPEN_WORK_CAP_MS = 31 * 60_000;
const PLUGIN_ENGINE_WORK_EVENT_TYPES: ReadonlySet<string> = new Set([
  'text',
  'thinking',
  'tool_use',
  'tool_result',
  'tool_result_full',
]);
const PLUGIN_ENGINE_DAEMON_FLAG_KEY = /^is_?daemon$/i;
const PLUGIN_ENGINE_COMMAND_KEYS: ReadonlySet<string> = new Set([
  'command',
  'commandline',
  'command_line',
  'cmd',
  'script',
]);

export function isLongRunningPluginEngineTool(input: unknown): boolean {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const fields = input as Record<string, unknown>;
  for (const [key, value] of Object.entries(fields)) {
    if (value === true && PLUGIN_ENGINE_DAEMON_FLAG_KEY.test(key)) return true;
  }
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value !== 'string' || !PLUGIN_ENGINE_COMMAND_KEYS.has(key.toLowerCase())) continue;
    if (classifyBackgroundCommand(value) === 'service') return true;
  }
  return false;
}

interface EngineOpenToolEntry {
  waitSince: number | null;
  subagent: boolean;
}

interface SessionActivityState {
  lastActivityAt: number;
  lastTurnEndAt: number;
  turnRunning: boolean;
  active: boolean;
  offTimer: NodeJS.Timeout | null;
  engineActivityAt: number;
  engineOpenTools: Map<string, EngineOpenToolEntry>;
  engineActive: boolean;
  islandBackgroundWorkActive: boolean;
  commandWork: boolean;
  executorCommandWork: Set<string>;
  commandWorkActive: boolean;
  commandWorkOffTimer: NodeJS.Timeout | null;
  codexSubagentActive: boolean;
  displayActive: boolean;
}

const states = new Map<string, SessionActivityState>();
const stickySdkToSession = new Map<string, string>();

let broadcaster: ((payload: { sessionId: string; active: boolean }) => void) | null = null;
let commandWorkBroadcaster: ((payload: { sessionId: string; active: boolean }) => void) | null =
  null;
type PluginEngineBackgroundWorkListener = (
  sessionId: string,
  active: boolean,
  options: { turnStarting: boolean },
) => void;
let pluginEngineListener: PluginEngineBackgroundWorkListener | null = null;

export function setPluginEngineBackgroundWorkListener(fn: PluginEngineBackgroundWorkListener | null): void {
  pluginEngineListener = fn;
}

export function setClaudeBackgroundActivityBroadcaster(
  fn: ((payload: { sessionId: string; active: boolean }) => void) | null,
): void {
  broadcaster = fn;
}

function ensureState(sessionId: string): SessionActivityState {
  let st = states.get(sessionId);
  if (!st) {
    st = {
      lastActivityAt: 0,
      lastTurnEndAt: 0,
      turnRunning: false,
      active: false,
      offTimer: null,
      engineActivityAt: 0,
      engineOpenTools: new Map(),
      engineActive: false,
      islandBackgroundWorkActive: false,
      commandWork: false,
      executorCommandWork: new Set(),
      commandWorkActive: false,
      commandWorkOffTimer: null,
      codexSubagentActive: false,
      displayActive: false,
    };
    states.set(sessionId, st);
  }
  return st;
}

function openToolActiveUntil(waitSince: number | null): number {
  if (waitSince === null) return 0;
  return waitSince + PLUGIN_ENGINE_OPEN_WORK_CAP_MS;
}

function pruneExpiredEngineOpenTools(st: SessionActivityState, now: number): void {
  if (st.engineOpenTools.size === 0) return;
  for (const [id, entry] of st.engineOpenTools) {
    if (entry.waitSince !== null && now > openToolActiveUntil(entry.waitSince)) {
      st.engineOpenTools.delete(id);
    }
  }
}

type EngineTerminalClearScope = 'none' | 'turn' | 'runtime';

function terminalClearScopeForPluginEngineEvent(
  event: AgentEvent,
  data: Record<string, unknown>,
): EngineTerminalClearScope {
  if (event.turnScope === 'background') return 'none';
  if (event.type === 'error') {
    if (!isTerminalAgentErrorEvent(event)) return 'none';
    const reason = typeof data.reason === 'string' ? data.reason : undefined;
    if (
      reason === 'acp-agent-exited'
      || reason === 'remote_agent_restarted'
      || reason === 'remote_agent_closed'
      || typeof data.remoteCloseReason === 'string'
    ) {
      return 'runtime';
    }
    return 'turn';
  }
  if (event.type === 'done') {
    const reason = typeof data.reason === 'string' ? data.reason : undefined;
    if (reason === 'remote_agent_restarted' || typeof data.remoteCloseReason === 'string') {
      return 'runtime';
    }
    if (data.status === 'cancelled') return 'turn';
    if (typeof data.stopReason === 'string' && data.stopReason.length > 0 && data.stopReason !== 'end_turn') {
      return 'turn';
    }
  }
  return 'none';
}

function engineActiveUntil(st: SessionActivityState): number {
  let until = 0;
  if (st.engineActivityAt > 0 && st.engineActivityAt >= st.lastTurnEndAt) {
    until = st.engineActivityAt + ACTIVITY_WINDOW_MS;
  }
  for (const entry of st.engineOpenTools.values()) {
    const toolUntil = openToolActiveUntil(entry.waitSince);
    if (toolUntil > until) until = toolUntil;
  }
  return until;
}

function activeUntil(st: SessionActivityState): number {
  if (st.turnRunning || st.lastTurnEndAt <= 0) return 0;
  const proxyUntil =
    st.lastActivityAt > st.lastTurnEndAt + TURN_END_GRACE_MS
      ? st.lastActivityAt + ACTIVITY_WINDOW_MS
      : 0;
  return Math.max(proxyUntil, engineActiveUntil(st));
}

function shouldBeActive(st: SessionActivityState, now: number): boolean {
  return now <= activeUntil(st);
}

function setActive(
  sessionId: string,
  st: SessionActivityState,
  next: boolean,
  options: { turnStarting?: boolean; now?: number } = {},
): void {
  const now = options.now ?? Date.now();
  setEngineActive(
    sessionId,
    st,
    next && !st.turnRunning && st.lastTurnEndAt > 0 && now <= engineActiveUntil(st),
    options.turnStarting === true,
  );
  if (st.active === next) return;
  st.active = next;
  if (!next && st.offTimer) {
    clearTimeout(st.offTimer);
    st.offTimer = null;
  }
  log.info(next ? 'session background activity detected' : 'session background activity cleared', {
    sessionId,
  });
  syncDisplayActive(sessionId, st);
}

function syncDisplayActive(sessionId: string, st: SessionActivityState): void {
  const next = st.active || st.codexSubagentActive;
  if (st.displayActive === next) return;
  st.displayActive = next;
  try {
    broadcaster?.({ sessionId, active: next });
  } catch (err) {
    log.warn('background activity broadcast threw', { sessionId, error: String(err) });
  }
}

export function bindCodexSubagentActivity(
  session: Pick<Session, 'id' | 'agentKind' | 'remoteHostId' | 'agentDeviceId' | 'hasRunningSubagents' | 'onEvent'>,
): () => void {
  if (session.agentKind !== 'codex' || session.remoteHostId || session.agentDeviceId) return () => {};
  const update = (active: boolean): void => {
    const st = active ? ensureState(session.id) : states.get(session.id);
    if (!st || st.codexSubagentActive === active) return;
    st.codexSubagentActive = active;
    syncDisplayActive(session.id, st);
  };
  let disposed = false;
  update(session.hasRunningSubagents());
  const unsubscribe = session.onEvent((event) => {
    if (disposed || event.type !== 'agent_task_update' || event.source !== 'codex') return;
    update(session.hasRunningSubagents());
  });
  return () => {
    if (disposed) return;
    disposed = true;
    unsubscribe();
    update(false);
  };
}

export function getSessionBackgroundDisplayActivity(sessionId: string): boolean {
  return states.get(sessionId)?.displayActive === true;
}

export function listSessionBackgroundDisplayActivity(): string[] {
  const ids: string[] = [];
  for (const [sessionId, st] of states) {
    if (st.displayActive) ids.push(sessionId);
  }
  return ids;
}

function syncIslandBackgroundWork(
  sessionId: string,
  st: SessionActivityState,
  turnStarting: boolean,
): void {
  const next = st.engineActive || st.commandWorkActive;
  if (st.islandBackgroundWorkActive === next) return;
  st.islandBackgroundWorkActive = next;
  try {
    pluginEngineListener?.(sessionId, next, { turnStarting });
  } catch (err) {
    log.warn('plugin engine background work listener threw', { sessionId, error: String(err) });
  }
}

function setEngineActive(
  sessionId: string,
  st: SessionActivityState,
  next: boolean,
  turnStarting: boolean,
): void {
  if (st.engineActive === next) return;
  st.engineActive = next;
  syncIslandBackgroundWork(sessionId, st, turnStarting);
}

function armOffTimer(sessionId: string, st: SessionActivityState, now = Date.now()): void {
  if (st.offTimer) clearTimeout(st.offTimer);
  const delay = Math.max(50, activeUntil(st) - now + 50);
  st.offTimer = setTimeout(() => {
    st.offTimer = null;
    evaluate(sessionId, st);
  }, delay);
}

function evaluate(sessionId: string, st: SessionActivityState, now = Date.now()): void {
  pruneExpiredEngineOpenTools(st, now);
  const next = shouldBeActive(st, now);
  setActive(sessionId, st, next, { now });
  if (next) armOffTimer(sessionId, st, now);
}

export function observePluginEngineEvent(sessionId: string, event: AgentEvent): void {
  const data =
    event.data && typeof event.data === 'object' ? (event.data as Record<string, unknown>) : {};
  const background = event.turnScope === 'background' && PLUGIN_ENGINE_WORK_EVENT_TYPES.has(event.type);
  const now = Date.now();
  let st = states.get(sessionId);
  if (st) pruneExpiredEngineOpenTools(st, now);
  if (event.type === 'tool_use' && typeof data.toolUseId === 'string' && data.toolUseId) {
    if (data.runtimeActivity === 'snapshot' || isLongRunningPluginEngineTool(data.input)) {
      st?.engineOpenTools.delete(data.toolUseId);
    } else if (data.acpInputPatch === true) {
      const existing = st?.engineOpenTools.get(data.toolUseId);
      if (existing && data.toolName === 'acp:subagent') existing.subagent = true;
    } else {
      st ??= ensureState(sessionId);
      const existing = st.engineOpenTools.get(data.toolUseId);
      if (existing) {
        if (data.toolName === 'acp:subagent') existing.subagent = true;
      } else {
        st.engineOpenTools.set(data.toolUseId, {
          waitSince: st.turnRunning ? null : now,
          subagent: data.toolName === 'acp:subagent',
        });
      }
    }
  } else if ((event.type === 'tool_result' || event.type === 'tool_result_full') && st) {
    const ids = Array.isArray(data.toolUseIds) ? data.toolUseIds : [data.toolUseId];
    for (const id of ids) if (typeof id === 'string') st.engineOpenTools.delete(id);
  } else if (event.type === 'agent_task_update' && st && data.provider === 'acp' && typeof data.taskId === 'string') {
    const entry = st.engineOpenTools.get(data.taskId);
    if (entry?.subagent) {
      if (data.status === 'running') {
        if (entry.waitSince !== null) entry.waitSince = now;
      } else if (data.status === 'completed' || data.status === 'failed' || data.status === 'stopped') {
        st.engineOpenTools.delete(data.taskId);
      }
    }
  } else if (st) {
    const clearScope = terminalClearScopeForPluginEngineEvent(event, data);
    if (clearScope === 'runtime') {
      st.engineOpenTools.clear();
      st.engineActivityAt = 0;
    } else if (clearScope === 'turn') {
      for (const [id, entry] of st.engineOpenTools) {
        if (!entry.subagent) st.engineOpenTools.delete(id);
      }
      if (st.engineOpenTools.size === 0) st.engineActivityAt = 0;
    }
  }
  if (background) {
    st ??= ensureState(sessionId);
    st.engineActivityAt = now;
  }
  if (st && !st.turnRunning) evaluate(sessionId, st, now);
}

export function isClaudeContextUsageProbeUrl(url: string): boolean {
  return url.split('?', 1)[0].endsWith('/count_tokens');
}

export function recordClaudeApiActivity(sdkSessionId: string, resolvedSessionId: string | null): void {
  let sessionId = resolvedSessionId;
  if (sessionId) {
    if (!stickySdkToSession.has(sdkSessionId)) {
      stickySdkToSession.set(sdkSessionId, sessionId);
      if (stickySdkToSession.size > STICKY_CACHE_LIMIT) {
        const oldest = stickySdkToSession.keys().next().value;
        if (oldest !== undefined) stickySdkToSession.delete(oldest);
      }
    }
  } else {
    sessionId = stickySdkToSession.get(sdkSessionId) ?? null;
  }
  if (!sessionId) return;
  const st = ensureState(sessionId);
  st.lastActivityAt = Date.now();
  evaluate(sessionId, st);
}

export function noteClaudeSessionTurnState(sessionId: string, running: boolean): void {
  const st = ensureState(sessionId);
  if (st.turnRunning === running) return;
  const now = Date.now();
  if (running) {
    pruneExpiredEngineOpenTools(st, now);
    st.turnRunning = true;
    setActive(sessionId, st, false, { turnStarting: true, now });
  } else {
    st.turnRunning = false;
    st.lastTurnEndAt = now;
    for (const entry of st.engineOpenTools.values()) {
      if (entry.waitSince === null) entry.waitSince = now;
    }
    evaluate(sessionId, st, now);
  }
  evaluateCommandWork(sessionId, st);
}

export function hasWorkingBackgroundCommand(
  tasks: ReadonlyArray<{ taskType?: string; backgroundCommandKind?: 'work' | 'service' }>,
): boolean {
  return tasks.some(
    (task) => task.taskType === 'local_bash' && task.backgroundCommandKind !== 'service',
  );
}

function setCommandWorkActive(
  sessionId: string,
  st: SessionActivityState,
  next: boolean,
  turnStarting = false,
): void {
  if (st.commandWorkOffTimer) {
    clearTimeout(st.commandWorkOffTimer);
    st.commandWorkOffTimer = null;
  }
  if (st.commandWorkActive === next) return;
  st.commandWorkActive = next;
  syncIslandBackgroundWork(sessionId, st, turnStarting);
  try {
    commandWorkBroadcaster?.({ sessionId, active: next });
  } catch (err) {
    log.warn('background command work broadcast threw', { sessionId, error: String(err) });
  }
}

function hasCommandWork(st: SessionActivityState): boolean {
  return st.commandWork || st.executorCommandWork.size > 0;
}

function evaluateCommandWork(sessionId: string, st: SessionActivityState): void {
  if (st.turnRunning) {
    setCommandWorkActive(sessionId, st, false, true);
    return;
  }
  if (hasCommandWork(st)) {
    setCommandWorkActive(sessionId, st, true, false);
    return;
  }
  if (!st.commandWorkActive || st.commandWorkOffTimer) return;
  st.commandWorkOffTimer = setTimeout(() => {
    st.commandWorkOffTimer = null;
    if (st.turnRunning || !hasCommandWork(st)) setCommandWorkActive(sessionId, st, false, st.turnRunning);
  }, COMMAND_WORK_END_GRACE_MS);
}

export function setClaudeBackgroundCommandWorkBroadcaster(
  fn: ((payload: { sessionId: string; active: boolean }) => void) | null,
): void {
  commandWorkBroadcaster = fn;
}

export function noteClaudeSessionBackgroundCommandWork(sessionId: string, hasWork: boolean): void {
  const existing = states.get(sessionId);
  if (!existing && !hasWork) return;
  const st = existing ?? ensureState(sessionId);
  st.commandWork = hasWork;
  evaluateCommandWork(sessionId, st);
}

export function noteExecutorBackgroundCommandWork(
  sessionId: string,
  reporterId: string,
  hasWork: boolean,
): void {
  const existing = states.get(sessionId);
  if (!existing && !hasWork) return;
  const st = existing ?? ensureState(sessionId);
  if (hasWork) st.executorCommandWork.add(reporterId);
  else st.executorCommandWork.delete(reporterId);
  evaluateCommandWork(sessionId, st);
}

export function listClaudeBackgroundCommandWorkSessions(): string[] {
  const ids: string[] = [];
  for (const [sessionId, st] of states) {
    if (st.commandWorkActive) ids.push(sessionId);
  }
  return ids;
}

export function clearPluginEngineBackgroundActivity(sessionId: string): void {
  const st = states.get(sessionId);
  if (!st) return;
  st.engineOpenTools.clear();
  st.engineActivityAt = 0;
  if (!st.turnRunning) evaluate(sessionId, st);
}

export function clearClaudeSessionBackgroundActivity(sessionId: string): void {
  const st = states.get(sessionId);
  if (!st) return;
  st.codexSubagentActive = false;
  setActive(sessionId, st, false);
  syncDisplayActive(sessionId, st);
  if (st.offTimer) {
    clearTimeout(st.offTimer);
    st.offTimer = null;
  }
  st.commandWork = false;
  st.executorCommandWork.clear();
  setCommandWorkActive(sessionId, st, false);
  states.delete(sessionId);
}

export function getClaudeSessionBackgroundActivity(sessionId: string): boolean {
  return states.get(sessionId)?.active === true;
}

export function listActiveClaudeBackgroundActivitySessions(): string[] {
  const ids: string[] = [];
  for (const [sessionId, st] of states) {
    if (st.active) ids.push(sessionId);
  }
  return ids;
}

export function resetClaudeBackgroundActivityForTests(): void {
  for (const [sessionId, st] of states) {
    if (st.offTimer) clearTimeout(st.offTimer);
    if (st.commandWorkOffTimer) clearTimeout(st.commandWorkOffTimer);
    void sessionId;
  }
  states.clear();
  stickySdkToSession.clear();
  broadcaster = null;
  commandWorkBroadcaster = null;
  pluginEngineListener = null;
}

export function createClaudeSessionActivityResponseObserver(
  resolveSessionId: (sdkSessionId: string) => string | null,
): ResponseObserver {
  return ({ requestHeaders, url }) => {
    if (isClaudeContextUsageProbeUrl(url)) return null;
    const sdkSessionId = requestHeaders['x-claude-code-session-id'];
    if (!sdkSessionId) return null;
    let lastTouch = 0;
    const touch = (): void => {
      const now = Date.now();
      if (now - lastTouch < STREAM_TOUCH_THROTTLE_MS) return;
      lastTouch = now;
      recordClaudeApiActivity(sdkSessionId, resolveSessionId(sdkSessionId));
    };
    touch();
    return { onData: touch, onEnd: touch, onError: touch };
  };
}

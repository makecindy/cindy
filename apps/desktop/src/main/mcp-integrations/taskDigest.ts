import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import { visibleSessionQueueBlock } from '@cindy/maker-shared/queue';
import { redactLocalPathText } from '../maker-ipc/coldPiRehydrationFailure.js';
import type {
  TaskDigestCurrentRoute,
  TaskDigestPhase,
  TaskDigestRoute,
  TaskDigestRouteChange,
  TaskDigestRouteEndpoint,
  TaskDigestWire,
} from '@cindy/mcps';
import type { WatchedSession } from '../../shared/botAutonomy.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';

type Failure = { ok: false; errorCode: 'NOT_FOUND' | 'REMOTE_UNAVAILABLE' | 'INVALID_ARGS' | 'HOST_NOT_READY' | 'INTERNAL'; message: string };

export interface TaskDigestSessionFacts {
  pinned?: boolean;
  title: string;
  status: string;
  route: TaskDigestCurrentRoute | null;
  runtimeGeneration?: number | null;
  lastRouteChange?: TaskDigestRouteChange | null;
  shared?: boolean;
  clearedAt?: number | null;
  startedAtMs?: number | null;
  endedAtMs?: number | null;
}

export interface TaskDigestActivity {
  phase: string;
  queueBlock?: TaskDigestWire['queue_block'];
  currentTurnActive?: boolean;
  currentActionSummary?: string | null;
  source?: string;
  interactionKind?: string | null;
  startedAtMs?: number | null;
  lastActivityAtMs?: number | null;
  runtimeGeneration?: number | null;
  route?: TaskDigestCurrentRoute | null;
  lastRouteChange?: TaskDigestRouteChange | null;
  provisioningError?: string | null;
}

export interface TaskDigestExchange {
  lastUserAsk: string | null;
  lastAssistantLine: string | null;
}

export interface TaskDigestFailure {
  phase: 'errored' | 'usage-limit';
  error: string | null;
  errorReason: string | null;
}

export interface TaskDigestDeps {
  now(): number;
  watched(sessionKey: string): WatchedSession | null;
  local: {
    readSession(sessionId: string): Promise<TaskDigestSessionFacts | null>;
    readActivity(sessionId: string): Promise<TaskDigestActivity | null>;
    readLastExchange(sessionId: string): Promise<TaskDigestExchange>;
    readError?(sessionId: string, activity: TaskDigestActivity | null, facts: TaskDigestSessionFacts): Promise<string | null>;
    queuedCount(sessionId: string): Promise<number | null>;
    queuePaused?(sessionId: string): boolean | undefined;
    prStatus(sessionId: string): Promise<string | null>;
    suggestRoute(params: {
      callerSessionId?: string;
      targetSessionId: string;
      current: TaskDigestRoute;
      failure: TaskDigestFailure;
    }): Promise<TaskDigestRoute | null>;
  };
  remote?: {
    deviceName(deviceId: string): Promise<string | null>;
    readSession(deviceId: string, sessionId: string): Promise<TaskDigestSessionFacts | null>;
    readActivity(deviceId: string, sessionId: string): Promise<TaskDigestActivity | null>;
    readLastExchange(deviceId: string, sessionId: string): Promise<TaskDigestExchange>;
    readError?(deviceId: string, sessionId: string, activity: TaskDigestActivity | null, facts: TaskDigestSessionFacts): Promise<string | null>;
    readRuntime?(deviceId: string, sessionId: string, callerSessionId?: string): Promise<TaskDigestActivity | null>;
    readQueueState?(deviceId: string, sessionId: string): Promise<{ queuedCount: number | null; queuePaused?: boolean }>;
    prStatus(deviceId: string, sessionId: string): Promise<string | null>;
  };
}

export function fallbackDigestPhase(activity: TaskDigestActivity | null): TaskDigestPhase {
  if (activity?.currentTurnActive === true && activity.phase !== 'needs-interaction') return 'running';
  switch (activity?.phase) {
    case 'provisioning':
      return 'provisioning';
    case 'running':
      return 'running';
    case 'needs-interaction':
      return /permission|approval/i.test(activity.interactionKind ?? '') ? 'waiting-permission' : 'waiting-answer';
    case 'error':
      return 'errored';
    case 'completed':
      return 'finished';
    default:
      return 'idle';
  }
}

export function watchedToolInFlight(watched: WatchedSession | null, local: boolean): boolean | undefined {
  return local && typeof watched?.toolInFlight === 'boolean' ? watched.toolInFlight : undefined;
}

function minutesSince(now: number, since: number | null | undefined): number | null {
  if (typeof since !== 'number' || !Number.isFinite(since) || since <= 0) return null;
  return Math.max(0, Math.floor((now - since) / 60_000));
}

export function formatPrStatuses(
  results: ReadonlyArray<
    | {
        ok: true;
        provider?: 'github' | 'gitlab';
        host?: string;
        owner?: string;
        prNumber: number;
        repo: string;
        status: string;
        unresolvedCount: number | null;
        checks?: {
          total: number;
          failed: number;
          pending: number;
          passed: number;
          skipped: number;
        } | null;
        observedAt?: number;
      }
    | {
        ok: false;
        provider?: 'github' | 'gitlab';
        host?: string;
        owner?: string;
        prNumber: number;
        repo: string;
      }
  >,
): string | null {
  const parts = results.slice(0, 3).map((pr) => {
    const label =
      pr.provider === 'gitlab'
        ? `MR ${pr.host}/${pr.owner ? `${pr.owner}/` : ''}${pr.repo}!${pr.prNumber}`
        : `PR ${pr.repo}#${pr.prNumber}`;
    if (!pr.ok) return `${label} 状态未知`;
    const unresolved = pr.unresolvedCount ? `,${pr.unresolvedCount} 条评审未解决` : '';
    const c = pr.checks;
    const ci = !c
      ? 'CI 未知'
      : c.failed
        ? `CI ${c.failed} 失败`
        : c.pending
          ? `CI ${c.pending} 进行中`
          : !c.total
            ? '无检查'
            : c.passed === c.total
              ? 'CI 通过'
              : `CI ${c.passed} 通过/${c.skipped} 跳过`;
    const age = pr.observedAt
      ? `,${Math.max(0, Math.floor((Date.now() - pr.observedAt) / 60000))} 分钟前`
      : '';
    return `${label} ${pr.status}${unresolved},${ci}${age}`;
  });
  return parts.length ? parts.join(';') : null;
}

const settle = async <T>(read: () => Promise<T>, fallback: T): Promise<T> => {
  try {
    return await read();
  } catch {
    return fallback;
  }
};

const RECOVERABLE_LIST_FAILURES = new Set(['INVOKE_TIMEOUT', 'PEER_RESET', 'BACKPRESSURE', 'REMOTE_SHAPE']);

function isRecoverableListFailure(error: unknown): boolean {
  if (!(error instanceof Error) || error.cause != null) return false;
  const { code } = error as { code?: unknown };
  if (typeof code !== 'string' || !RECOVERABLE_LIST_FAILURES.has(code)) return false;
  for (const [embedded] of error.message.matchAll(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/gi)) {
    if (embedded.toUpperCase() !== code) return false;
  }
  return true;
}

function reusableRuntimeActivity(runtime: TaskDigestActivity, facts: TaskDigestSessionFacts): TaskDigestActivity | null {
  if (runtime.phase === 'error' && !runtime.currentTurnActive) {
    const at = runtime.lastActivityAtMs;
    if (typeof at !== 'number' || !Number.isFinite(at) || at <= (facts.clearedAt ?? 0)
      || at < Math.max(facts.startedAtMs ?? 0, runtime.startedAtMs ?? 0)) return null;
  }
  return { ...runtime, currentActionSummary: null };
}

export function createTaskDigestReader(deps: TaskDigestDeps) {
  return async (args: { sessionId: string; callerSessionId?: string }): Promise<
    { ok: true; digest: TaskDigestWire } | Failure
  > => {
    const key = args.sessionId.trim();
    const parts = key.split('::');
    if (!key || parts.length > 2 || parts.some((part) => !part)) {
      return { ok: false, errorCode: 'INVALID_ARGS', message: '任务 id 格式不对:本机写 id,另一台电脑写 deviceId::sessionId' };
    }
    const watched = deps.watched(key);
    const now = deps.now();

    if (parts.length === 2) {
      const [deviceId, sessionId] = parts as [string, string];
      const remote = deps.remote;
      if (!remote) return { ok: false, errorCode: 'REMOTE_UNAVAILABLE', message: '这台电脑没有开启跨电脑读取' };
      let facts: TaskDigestSessionFacts | null;
      try {
        facts = await remote.readSession(deviceId, sessionId);
      } catch (error) {
        return {
          ok: false,
          errorCode: 'REMOTE_UNAVAILABLE',
          message: `读不到那台电脑上的任务(可能离线或未允许远程控制):${error instanceof Error ? error.message : String(error)}`,
        };
      }
      if (!facts || facts.status === 'deleted') return { ok: false, errorCode: 'NOT_FOUND', message: '那台电脑上没有这件任务' };
      let recoverFromQueue = false;
      const [listed, exchange, prStatus, deviceName, queueState] = await Promise.all([
        settle(() => remote.readActivity(deviceId, sessionId).catch((error: unknown) => {
          recoverFromQueue = isRecoverableListFailure(error);
          return null;
        }), null),
        settle(() => remote.readLastExchange(deviceId, sessionId), { lastUserAsk: null, lastAssistantLine: null }),
        settle(() => remote.prStatus(deviceId, sessionId), null),
        settle(() => remote.deviceName(deviceId), null),
        settle(
          () => remote.readQueueState?.(deviceId, sessionId) ?? Promise.resolve({ queuedCount: null }),
          { queuedCount: null },
        ),
      ]);
      const listUnavailable = listed === null && recoverFromQueue && !queueState.queuePaused;
      const checkIdle = !facts.shared && !watched && !!args.callerSessionId
        && (listed
          ? listed.phase === 'idle' && !listed.currentTurnActive
          : listUnavailable);
      const checkQueue = !facts.shared && !queueState.queuePaused && !!queueState.queuedCount;
      const runtime = checkIdle || checkQueue
        ? await settle(() => remote.readRuntime?.(deviceId, sessionId, args.callerSessionId) ?? Promise.resolve(null), null)
        : null;
      const reused = recoverFromQueue && runtime && !watched && args.callerSessionId && (checkQueue || checkIdle)
        ? reusableRuntimeActivity(runtime, facts)
        : null;
      const runtimeActivity = checkIdle && runtime
        ? runtime.phase === 'idle' && !runtime.currentActionSummary && listed?.currentActionSummary
          ? { ...runtime, currentActionSummary: listed.currentActionSummary }
          : runtime
        : null;
      const activity = listed ? (runtimeActivity ?? listed) : reused;
      const phase = watched?.phase ?? fallbackDigestPhase(activity);
      const error = !facts.shared && !reused && (phase === 'errored' || (activity?.phase === 'idle' && !watched))
        ? await settle(() => remote.readError?.(deviceId, sessionId, activity, facts) ?? Promise.resolve(null), null)
        : null;
      const remoteRoute = facts.route ? { ...facts.route } : null;
      if (remoteRoute && !facts.shared && remoteRoute.provider_device_id && remoteRoute.provider_device_name === undefined) {
        if (remoteRoute.source_kind === 'share') {
          remoteRoute.provider_device_name = null;
        } else if (remoteRoute.source_kind === 'local') {
          remoteRoute.provider_device_name = watched?.deviceName ?? deviceName ?? null;
        } else if (remoteRoute.source_kind === 'device') {
          remoteRoute.provider_device_name = remoteRoute.provider_device_id === deviceId
            ? (watched?.deviceName ?? deviceName ?? null)
            : await settle(() => remote.deviceName(remoteRoute.provider_device_id!), null);
        }
      }
      const queueBlock = checkQueue ? runtime?.queueBlock : undefined;
      const remoteFacts = remoteRoute === facts.route ? facts : { ...facts, route: remoteRoute };
      return {
        ok: true,
        digest: assemble({
          key, now, watched, facts: remoteFacts,
          activity: error && activity?.phase === 'idle' ? { ...activity, phase: 'error' } : activity,
          exchange, prStatus, error,
          local: false,
          device: watched?.deviceName ?? deviceName ?? deviceId,
          queuedCount: queueState.queuedCount, queueBlock,
          queuePaused: facts.shared ? undefined : queueState.queuePaused,
          suggestedRoute: null,
          runtimeGeneration: activity?.runtimeGeneration ?? facts.runtimeGeneration ?? null,
        }),
      };
    }

    const facts = await deps.local.readSession(key);
    if (!facts) return { ok: false, errorCode: 'NOT_FOUND', message: '没有找到这件任务，请先核对任务 ID。' };
    if (facts.status === 'deleted') return { ok: false, errorCode: 'NOT_FOUND', message: '这件任务已删除。' };
    const [activity, exchange, prStatus, queuedCount] = await Promise.all([
      settle(() => deps.local.readActivity(key), null),
      settle(() => deps.local.readLastExchange(key), { lastUserAsk: null, lastAssistantLine: null }),
      settle(() => deps.local.prStatus(key), null),
      settle(() => deps.local.queuedCount(key), null),
    ]);
    const current = activity?.route ?? facts.route;
    const phase = watched?.phase ?? fallbackDigestPhase(activity);
    const error = !facts.shared && phase === 'errored'
      ? await settle(() => deps.local.readError?.(key, activity, facts) ?? Promise.resolve(null), null)
      : null;
    const suggestedRoute = current && current.harness !== 'acp' && !activity?.provisioningError && (phase === 'errored' || phase === 'usage-limit')
      ? await settle(() => deps.local.suggestRoute({
        callerSessionId: args.callerSessionId,
        targetSessionId: key,
        current,
        failure: { phase, error: watched?.error ?? null, errorReason: watched?.errorReason ?? null },
      }), null)
      : null;
    const currentBlock = activity?.queueBlock && !facts.shared && queuedCount !== 0
      ? (await settle(() => deps.local.readActivity(key), null))?.queueBlock
      : undefined;
    return {
      ok: true,
      digest: assemble({
        key, now, watched, facts, activity, exchange, prStatus, queuedCount, suggestedRoute, error,
        queueBlock: currentBlock,
        queuePaused: facts.shared ? undefined : deps.local.queuePaused?.(key),
        local: true,
        device: null,
        runtimeGeneration: activity?.runtimeGeneration ?? null,
      }),
    };
  };
}

function assemble(input: {
  key: string;
  error: string | null;
  now: number;
  watched: WatchedSession | null;
  facts: TaskDigestSessionFacts;
  activity: TaskDigestActivity | null;
  exchange: TaskDigestExchange;
  prStatus: string | null;
  queuedCount: number | null;
  queuePaused?: boolean;
  queueBlock?: TaskDigestWire['queue_block'];
  suggestedRoute: TaskDigestRoute | null;
  runtimeGeneration: number | null;
  local: boolean;
  device: string | null;
}): TaskDigestWire {
  const { watched, activity } = input;
  const phase: TaskDigestPhase = watched?.phase ?? fallbackDigestPhase(activity);
  const toolInFlight = watchedToolInFlight(watched, input.local);
  const since = watched
    ? watched.phaseSince
    : phase === 'running'
      ? (activity?.startedAtMs ?? activity?.lastActivityAtMs)
      : activity?.lastActivityAtMs;
  const rawRoute = activity?.route ?? input.facts.route;
  const currentRoute = rawRoute && input.facts.shared && ('provider_device_name' in rawRoute || 'model_group' in rawRoute)
    ? (() => {
        const { provider_device_name: _omitted, model_group: _omittedGroup, ...safeRoute } = rawRoute;
        return safeRoute;
      })()
    : rawRoute;
  const lastRouteChange = input.facts.shared
    ? null
    : (activity && 'lastRouteChange' in activity
      ? activity.lastRouteChange ?? null
      : input.facts.lastRouteChange ?? null);
  const queueBlock = !input.facts.shared && input.queuedCount !== 0 && !input.queuePaused
    ? visibleSessionQueueBlock(input.queueBlock)
    : undefined;
  const currentActionSummary = queueBlock?.code === 'STARTUP_FAILED' && (phase === 'finished' || phase === 'idle')
    ? '任务启动失败，队首消息待处理'
    : !input.facts.shared && typeof activity?.currentActionSummary === 'string'
      ? activity.currentActionSummary.trim()
      : undefined;
  return {
    session_id: input.key,
    device: input.device,
    ...(input.facts.pinned !== undefined && { pinned: input.facts.pinned }),
    title: watched?.title || input.facts.title,
    phase,
    ...(currentActionSummary ? { current_action_summary: currentActionSummary } : {}),
    elapsed_minutes: minutesSince(input.now, since),
    idle_minutes: minutesSince(input.now, watched?.lastActivityAt ?? activity?.lastActivityAtMs),
    last_user_ask: input.facts.shared ? null : input.exchange.lastUserAsk,
    last_assistant_line: input.facts.shared ? null : input.exchange.lastAssistantLine,
    pending_question: watched?.pendingQuestion ?? null,
    error: input.facts.shared ? null : taskDigestErrorSummary(watched?.error ?? input.error),
    current_route: currentRoute,
    ...(lastRouteChange ? { last_route_change: lastRouteChange } : {}),
    runtime_generation: input.runtimeGeneration,
    suggested_route: input.suggestedRoute,
    pr_status: input.prStatus,
    queued_count: input.queuedCount,
    ...(queueBlock && { queue_block: queueBlock }),
    ...(input.queuePaused === undefined ? {} : { queue_paused: input.queuePaused }),
    follower_bot_id: watched?.followerBotId ?? null,
    creator_bot_id: watched?.creatorBotId ?? null,
    ...(toolInFlight === undefined ? {} : { tool_in_flight: toolInFlight }),
    ...(input.facts.shared ? { shared_task: true } : {}),
  };
}

export function historyContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => (block && typeof block === 'object' && (block as { type?: unknown }).type === 'text'
        ? String((block as { text?: unknown }).text ?? '') : ''))
      .filter(Boolean)
      .join('\n');
  }
  if (content && typeof content === 'object') {
    const record = content as { text?: unknown; content?: unknown };
    if (typeof record.text === 'string') return record.text;
    if (record.content !== undefined) return historyContentText(record.content);
  }
  return '';
}

const VALID_ROUTE_CHANGE_ACTORS = new Set<TaskDigestRouteChange['by']>([
  'user',
  'agent',
  'fallback',
  'model-group',
  'provider-group',
  'config-sync',
  'scheduler',
  'unknown',
]);
const SAFE_DIGEST_REASON = /^[A-Za-z0-9_.:-]{1,64}$/;

export function parseTaskDigestRouteChange(value: unknown): TaskDigestRouteChange | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const at = typeof record.at === 'string' && Number.isFinite(Date.parse(record.at)) ? record.at : null;
  const by = typeof record.by === 'string' && VALID_ROUTE_CHANGE_ACTORS.has(record.by as TaskDigestRouteChange['by'])
    ? (record.by as TaskDigestRouteChange['by'])
    : null;
  if (!at || !by) return null;
  const parseEndpoint = (raw: unknown): TaskDigestRouteEndpoint | null => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const ep = raw as Record<string, unknown>;
    const rawKind = typeof ep.agentKind === 'string' ? ep.agentKind : typeof ep.harness === 'string' ? ep.harness : null;
    const harness: TaskDigestRouteEndpoint['harness'] | null =
      rawKind === 'codex' || rawKind === 'pi' || rawKind === 'acp' || rawKind === 'claude-code'
        ? rawKind
        : rawKind === 'cc'
          ? 'claude-code'
          : null;
    if (!harness) return null;
    const opt = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
    const device = opt(ep.provider_device_id) ?? opt(ep.agentDeviceId) ?? 'local';
    return {
      harness,
      model: opt(ep.model),
      provider_id: opt(ep.provider_id) ?? opt(ep.providerId),
      provider_device_id: device,
    };
  };
  const from = parseEndpoint(record.from);
  const to = parseEndpoint(record.to);
  if (!from || !to) return null;
  const rawReason = typeof record.reason === 'string' ? record.reason.trim() : null;
  const reason = rawReason && SAFE_DIGEST_REASON.test(rawReason) ? rawReason : null;
  return { at, by, reason, from, to };
}

export function sessionFactsFromRow(row: unknown): TaskDigestSessionFacts | null {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const record = row as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null);
  const agentKind = text(record.agentKind);
  const harness = agentKind === 'codex' || agentKind === 'pi' || agentKind === 'acp'
    ? agentKind
    : agentKind ? 'claude-code' : null;
  const model = text(record.model);
  const hasAgentDevice = 'agentDeviceId' in record && record.agentDeviceId !== undefined;
  const rawAgentDeviceId = hasAgentDevice ? text(record.agentDeviceId) : undefined;
  const sourceKind: 'local' | 'device' | 'share' | undefined = !hasAgentDevice
    ? undefined
    : !rawAgentDeviceId
      ? 'local'
      : isProviderShareAgentDeviceId(rawAgentDeviceId)
        ? 'share'
        : 'device';
  const shared = text(record.source) === 'shared';
  const lastRouteChange = shared ? null : parseTaskDigestRouteChange(record.runtimeLastRouteChange);
  const clearedAt = typeof record.clearedAt === 'number' ? record.clearedAt
    : typeof record.clearedAt === 'string' ? Date.parse(record.clearedAt) : NaN;
  return {
    ...(record.pinnedAt !== undefined && { pinned: record.pinnedAt !== null }),
    title: text(record.title) ?? '',
    status: text(record.status) ?? 'active',
    ...(Number.isFinite(clearedAt) ? { clearedAt } : {}),
    ...(typeof record.activeTurnStartedAt === 'number' && Number.isFinite(record.activeTurnStartedAt) ? { startedAtMs: record.activeTurnStartedAt } : {}),
    ...(typeof record.lastTurnEndedAt === 'number' && Number.isFinite(record.lastTurnEndedAt) ? { endedAtMs: record.lastTurnEndedAt } : {}),
    ...(typeof record.runtimeGeneration === 'number' && Number.isFinite(record.runtimeGeneration) ? { runtimeGeneration: record.runtimeGeneration } : {}),
    ...(shared ? { shared: true } : {}),
    ...(lastRouteChange ? { lastRouteChange } : {}),
    route: harness && model
      ? {
          harness,
          model,
          provider_id: text(record.providerId),
          effort: text(record.effort),
          fast: (record.fastMode === 'ultrafast' ? 'ultrafast' : record.fastMode === true),
          ...(hasAgentDevice
            ? {
                provider_device_id: rawAgentDeviceId ?? 'local',
                source_kind: sourceKind,
              }
            : {}),
        }
      : null,
  };
}

export function taskDigestErrorSummary(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const text = redactLocalPathText(redactSensitiveText(value));
  return text ? Array.from(text).slice(0, 300).join('') : null;
}

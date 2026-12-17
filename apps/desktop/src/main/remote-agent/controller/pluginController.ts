import { REMOTE_AGENT_PLUGIN_ENGINE_KIND, REMOTE_AGENT_VERSION, type RemoteAgentEngineKind } from '@cindy/device-link';
import { normalizeTurnUsageSegments, sumTurnUsageSegments } from '../../usage/turnCostCalculator.js';

export interface RemotePluginUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

export interface RemotePluginPort {
  usage?(sessionId: string, agent: string, usage: RemotePluginUsage): void;
  review?(sessionId: string, agent: string, toolName: string, requestId: string, signal: AbortSignal): Promise<'continue' | 'deny'>;
}

export interface RemotePluginEmits {
  usage: RemotePluginUsage;
}

export interface RemotePluginInvokes {
  'tool-approval': { request: { toolName: string; requestId: string }; verdict: 'continue' | 'deny' };
}

export interface RemotePluginOffer {
  runId: string;
  version: number;
  isCurrent(): boolean;
}

export interface RemotePluginBinding {
  readonly runId: string;
  readonly emits: ReadonlySet<keyof RemotePluginEmits>;
  readonly invokes: ReadonlySet<keyof RemotePluginInvokes>;
}

export type RemotePluginRefusal = 'disabled' | 'unsupported' | 'unauthorized' | 'expired';
export type RemotePluginNegotiation =
  | { status: 'bound'; binding: RemotePluginBinding }
  | { status: 'refused'; reason: RemotePluginRefusal };
export type RemotePluginInvokeResult<Verdict> =
  | { status: 'answered'; verdict: Verdict }
  | { status: 'refused'; reason: RemotePluginRefusal }
  | { status: 'stopped'; reason: 'cancelled' | 'expired' | 'unauthorized' }
  | { status: 'failed'; reason: 'timeout' | 'error' };

export interface RemotePluginController {
  negotiate(offer: RemotePluginOffer): RemotePluginNegotiation;
  emit<K extends keyof RemotePluginEmits>(binding: RemotePluginBinding, operation: K, data: RemotePluginEmits[K]): boolean;
  invoke<K extends keyof RemotePluginInvokes>(binding: RemotePluginBinding, operation: K,
    request: RemotePluginInvokes[K]['request'], signal: AbortSignal): Promise<RemotePluginInvokeResult<RemotePluginInvokes[K]['verdict']>>;
  cancelPending(): void;
  release(): void;
}

export interface RemotePluginAccess {
  port: RemotePluginPort;
  isAuthorized(): boolean;
}

export const REMOTE_PLUGIN_INVOKE_TIMEOUT_MS = 2_000;
const MAX_IDENTIFIER_CHARS = 256;
const NON_TOOL_PERMISSIONS = new Set(['mcp_url', 'request_user_input', 'permissions']);
const USAGE_FIELDS: ReadonlyArray<readonly [keyof RemotePluginUsage, readonly string[]]> = [
  ['inputTokens', ['inputTokens', 'input_tokens', 'promptTokens']],
  ['outputTokens', ['outputTokens', 'output_tokens', 'completionTokens']],
  ['cacheReadTokens', ['cacheReadTokens', 'cache_read_input_tokens', 'cachedInputTokens', 'cachedTokens']],
  ['cacheCreationTokens', ['cacheCreationTokens', 'cacheCreateTokens', 'cache_creation_input_tokens']],
];

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function identifier(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' && value.length <= MAX_IDENTIFIER_CHARS
    && !/\p{Cc}/u.test(value) ? value : undefined;
}

function projectUsage(value: unknown): RemotePluginUsage | undefined {
  const source = record(value);
  if (!source) return undefined;
  const usage: RemotePluginUsage = {};
  for (const [field, aliases] of USAGE_FIELDS) {
    const count = aliases.map(alias => source[alias])
      .find((item): item is number => typeof item === 'number' && Number.isFinite(item) && item >= 0);
    if (count !== undefined) usage[field] = count;
  }
  return Object.keys(usage).length ? usage : undefined;
}

const STANDALONE_USAGE_TYPES = {
  'claude-code': 'claude/turn_usage',
  codex: 'codex/usage_receipt',
  pi: 'pi/request_usage',
  [REMOTE_AGENT_PLUGIN_ENGINE_KIND]: 'acp/compact_usage',
} satisfies Record<RemoteAgentEngineKind, string>;

export function remotePluginUsageOf(event: unknown, agent?: RemoteAgentEngineKind): RemotePluginUsage | undefined {
  const source = record(event);
  const data = record(source?.data);
  if (source?.type === 'account_usage') {
    const receiptType = agent && STANDALONE_USAGE_TYPES[agent];
    if (!receiptType || data?.type !== receiptType) return undefined;
  } else if (source?.type !== 'done' && !(source?.type === 'error' && data?.isTerminal === true)) {
    return undefined;
  }
  return projectUsage(data?.usage);
}

const RECENT_RECEIPT_LIMIT = 4096;

function verifiedReceiptSegments(entries: unknown, usage: RemotePluginUsage | undefined) {
  if (!usage || !Array.isArray(entries)) return undefined;
  const segments = normalizeTurnUsageSegments(entries);
  if (!segments.length) return undefined;
  const total = sumTurnUsageSegments(segments);
  if (total.inputTokens !== (usage.inputTokens ?? 0) || total.outputTokens !== (usage.outputTokens ?? 0)
    || total.cacheReadTokens !== (usage.cacheReadTokens ?? 0) || total.cacheCreateTokens !== (usage.cacheCreationTokens ?? 0)) {
    return undefined;
  }
  return segments;
}

function createReceiptUsageReader(agent: 'codex' | 'pi') {
  const pending = new Map<string, Set<string>>();
  const recent = new Set<string>();
  const retire = (ids: Set<string>) => {
    if (!ids.size) return;
    for (const id of ids) {
      recent.delete(id);
      recent.add(id);
    }
    const limit = Math.max(RECENT_RECEIPT_LIMIT, ids.size);
    for (const id of recent) {
      if (recent.size <= limit) break;
      recent.delete(id);
    }
  };

  return (event: unknown): RemotePluginUsage | undefined => {
    const source = record(event);
    const data = record(source?.data);
    const usage = remotePluginUsageOf(event, agent);
    const raw = record(data?.usage);
    const settlement = agent === 'pi' ? identifier(raw?.settlementId) : 'codex';
    if (!settlement) return usage;
    const background = source?.turnScope === 'background' || Boolean(record(source?.agentMeta)?.parentUuid);
    const terminal = !background && (source?.type === 'done' || (source?.type === 'error' && data?.isTerminal === true));
    const active = pending.get(settlement);
    if (terminal && active) pending.delete(settlement);
    const segments = verifiedReceiptSegments(agent === 'pi' ? raw?.receipts : raw?.segments, usage);
    if (!segments || !usage) {
      if (terminal && active) retire(active);
      return usage;
    }
    const closing = terminal || background;
    const batch = background ? new Set<string>() : active ?? new Set<string>();
    const fresh = segments.filter(segment => {
      const id = identifier(segment.id);
      if (!id) return true;
      const key = agent === 'pi' ? JSON.stringify([settlement, id]) : id;
      if (batch.has(key) || (background && active?.has(key))) return false;
      const replay = recent.has(key);
      if (!replay || closing) batch.add(key);
      return !replay;
    });
    if (closing) retire(batch);
    else if (batch.size) pending.set(settlement, batch);
    if (!fresh.length) return undefined;
    if (fresh.length === segments.length) return usage;
    const remaining = sumTurnUsageSegments(fresh);
    const projected = projectUsage(remaining)!;
    for (const [key] of USAGE_FIELDS) if (usage[key] === undefined) delete projected[key];
    return projected;
  };
}

export function createRemoteUsageReader(agent: RemoteAgentEngineKind) {
  if (agent === 'codex' || agent === 'pi') return createReceiptUsageReader(agent);
  if (agent !== 'claude-code') return (event: unknown) => remotePluginUsageOf(event, agent);
  let previous: RemotePluginUsage | undefined;
  return (event: unknown): RemotePluginUsage | undefined => {
    const source = record(event);
    const data = record(source?.data);
    if (source?.type === 'done' && data?.type === 'result' && data.claudeTurnUsage !== undefined) {
      return data.claudeTurnUsage === 'reported' ? undefined : projectUsage(data.claudeTurnUsage);
    }
    const current = remotePluginUsageOf(event, agent);
    if (!current) return undefined;
    const raw = record(data?.usage);
    if (source?.type !== 'done' || source.turnScope === 'background' || record(source.agentMeta)?.parentUuid
      || (data?.type !== 'result' && (data?.reason !== undefined || Array.isArray(data?.usageSegments)))
      || !raw || !('input_tokens' in raw || 'output_tokens' in raw)) return current;
    const baseline = previous;
    previous = current;
    if (!baseline) return current;
    const delta: RemotePluginUsage = {};
    for (const [field] of USAGE_FIELDS) {
      const value = current[field];
      if (value === undefined) continue;
      const before = baseline[field] ?? 0;
      if (value < before) return current;
      delta[field] = value - before;
    }
    return delta;
  };
}

export function remoteToolApprovalOf(
  agent: RemoteAgentEngineKind, interaction: unknown,
): RemotePluginInvokes['tool-approval']['request'] | undefined {
  const request = record(interaction);
  const metadata = record(request?.metadata);
  if (request?.kind !== 'permission' || metadata?.hostOwnedConfirmation !== undefined || metadata?.userInputKind !== undefined) return undefined;
  const requestId = identifier(request.requestId);
  const requested = identifier(request.toolName);
  const toolName = agent === REMOTE_AGENT_PLUGIN_ENGINE_KIND && !requested?.startsWith('mcp__')
    ? identifier(metadata?.acpReportedToolName) ?? identifier(metadata?.acpPolicyToolName)
    : requested;
  return requestId && toolName && !NON_TOOL_PERMISSIONS.has(toolName) ? { toolName, requestId } : undefined;
}

type StopReason = 'cancelled' | 'expired' | 'timeout';

export function createRemotePluginController(deps: RemotePluginAccess & {
  sessionId: string;
  agent: RemoteAgentEngineKind;
  log?: { warn(message: string, meta?: Record<string, unknown>): void };
}): RemotePluginController {
  const { port, sessionId, agent } = deps;
  let active: { binding: RemotePluginBinding; offer: RemotePluginOffer } | undefined;
  let released = false;
  const superseded = new WeakSet<RemotePluginBinding>();
  const pending = new Set<(reason: StopReason) => void>();

  const isAuthorized = (): boolean => {
    try { return deps.isAuthorized(); }
    catch { return false; }
  };
  const lapse = (binding: RemotePluginBinding): 'expired' | 'unauthorized' | undefined => {
    if (released || active?.binding !== binding || !active.offer.isCurrent()) return 'expired';
    return isAuthorized() ? undefined : 'unauthorized';
  };
  const noteFailure = (binding: RemotePluginBinding, operation: string, reason: string) => {
    deps.log?.warn('remote plugin operation failed', { runRef: binding.runId.slice(0, 8), operation, reason });
  };
  const stopPending = (reason: StopReason) => {
    for (const stop of pending) stop(reason);
  };

  return {
    negotiate(offer) {
      if (active) superseded.add(active.binding);
      active = undefined;
      stopPending('expired');
      if (released || !offer.isCurrent()) return { status: 'refused', reason: 'expired' };
      if (!isAuthorized()) return { status: 'refused', reason: 'unauthorized' };
      if (!Number.isSafeInteger(offer.version) || offer.version < REMOTE_AGENT_VERSION) {
        return { status: 'refused', reason: 'unsupported' };
      }
      const binding: RemotePluginBinding = {
        runId: offer.runId,
        emits: new Set(port.usage ? ['usage' as const] : []),
        invokes: new Set(port.review ? ['tool-approval' as const] : []),
      };
      if (!binding.emits.size && !binding.invokes.size) return { status: 'refused', reason: 'disabled' };
      active = { binding, offer };
      return { status: 'bound', binding };
    },
    emit(binding, operation, data) {
      if (!binding.emits.has(operation) || lapse(binding)) return false;
      const usage = projectUsage(data);
      if (!usage) return false;
      setImmediate(() => {
        if (superseded.has(binding) || !isAuthorized()) return;
        void (async () => port.usage?.(sessionId, agent, usage))()
          .catch(() => noteFailure(binding, operation, 'error'));
      });
      return true;
    },
    async invoke(binding, operation, request, signal) {
      if (!binding.invokes.has(operation)) return { status: 'refused', reason: 'disabled' };
      const refused = lapse(binding);
      if (refused) return { status: 'refused', reason: refused };
      if (signal.aborted) return { status: 'stopped', reason: 'cancelled' };
      if (!port.review) return { status: 'refused', reason: 'disabled' };
      const abort = new AbortController();
      const stopped = Promise.withResolvers<undefined>();
      let stopReason: StopReason | undefined;
      const stop = (reason: StopReason) => {
        if (stopReason) return;
        stopReason = reason;
        abort.abort(new DOMException('The review has ended.', reason === 'timeout' ? 'TimeoutError' : 'AbortError'));
        setImmediate(() => stopped.resolve(undefined));
      };
      const cancel = () => stop('cancelled');
      signal.addEventListener('abort', cancel, { once: true });
      pending.add(stop);
      let timer: ReturnType<typeof setTimeout> | undefined;
      let verdict: 'continue' | 'deny' | undefined;
      try {
        const answer = port.review(sessionId, agent, request.toolName, request.requestId, abort.signal);
        verdict = await Promise.race([answer, undefined]);
        if (verdict === undefined) {
          timer = setTimeout(() => stop('timeout'), REMOTE_PLUGIN_INVOKE_TIMEOUT_MS);
          verdict = await Promise.race([answer, stopped.promise]);
        }
      } catch {
        verdict = undefined;
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        pending.delete(stop);
      }
      const ended = stopReason as StopReason | undefined;
      if (ended === 'cancelled') return { status: 'stopped', reason: 'cancelled' };
      const lapsed = ended === 'expired' ? 'expired' : lapse(binding);
      if (lapsed) return { status: 'stopped', reason: lapsed };
      if (verdict === 'deny' || (verdict === 'continue' && !ended)) return { status: 'answered', verdict };
      const reason = ended === 'timeout' ? 'timeout' : 'error';
      noteFailure(binding, operation, reason);
      return { status: 'failed', reason };
    },
    cancelPending() {
      stopPending('cancelled');
    },
    release() {
      released = true;
      active = undefined;
      stopPending('expired');
    },
  };
}

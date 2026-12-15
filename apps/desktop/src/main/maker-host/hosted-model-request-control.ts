import { createHmac, randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ModelRequestControl } from '@cindy/maker-core';
import {
  compactModelRequestForPlugin,
  createModelRequestIdentity,
  rehydrateModelRequestPayload,
} from '@cindy/maker-core/tool-lifecycle';
import { assertRuntimeRequestShape } from '../../shared/pluginRuntime.js';
import {
  REMOTE_MODEL_REQUEST_MAX_CHARS,
  REMOTE_MODEL_REQUEST_TIMEOUT_MS,
  REMOTE_MODEL_REQUEST_TURN_TIMEOUT_MS,
  parseRemoteModelRequestRetained,
  parseRemoteModelRequestVerdict,
  type RemoteModelRequestAgentKind,
  type RemoteModelRequestEnvelope,
  type RemoteModelRequestFailureAction,
  type RemoteModelRequestRetainedItem,
  type RemoteModelRequestTurn,
} from '../../shared/remoteModelRequest.js';
import { createWaitBudget } from '../cindy-brain/runtimeControl.js';
import { guestProviderRouteForSession } from './guest-provider-route-store.js';

export interface HostedModelRequestChannel {
  trust: 'owner' | 'guest';
  guestDeliveryAllowed?(): boolean;
  isCurrent(): boolean;
  turn(): RemoteModelRequestTurn | null;
  lapsedFailureAction(): RemoteModelRequestFailureAction | null;
  exchange(envelope: RemoteModelRequestEnvelope, signal: AbortSignal): Promise<unknown>;
}

export type HostedModelRequestOutcome =
  | { kind: 'unchanged' | 'degraded' }
  | { kind: 'transformed'; request: Record<string, unknown> }
  | { kind: 'skip' | 'block'; reason: string; failure: boolean; pluginId: string };

export interface HostedModelRequestExchange {
  run(input: {
    request: Record<string, unknown>;
    retained?: readonly RemoteModelRequestRetainedItem[];
  }, signal?: AbortSignal): Promise<HostedModelRequestOutcome>;
  unavailable(): HostedModelRequestOutcome;
  isCurrent(): boolean;
}

export class ProxyPluginAbortError extends Error {
  constructor(
    readonly kind: 'skip' | 'block',
    message: string,
  ) {
    super(message);
    this.name = 'ProxyPluginAbortError';
  }
}

export function requireHostedReview(hosted: HostedModelRequestExchange | undefined): void {
  const outcome = hosted?.unavailable();
  if (outcome?.kind === 'skip' || outcome?.kind === 'block') {
    throw new ProxyPluginAbortError(outcome.kind, outcome.reason);
  }
}

export function acceptHostedRewrite(hosted: HostedModelRequestExchange | undefined): boolean {
  if (!hosted || hosted.isCurrent()) return true;
  requireHostedReview(hosted);
  return false;
}

interface Binding {
  channel: HostedModelRequestChannel;
  abort: AbortController;
  budget?: { generation: string; wait: ReturnType<typeof createWaitBudget> };
}

type Json = Record<string, unknown>;

const bindings = new Map<string, Binding>();
const tokenSecret = randomBytes(32);
const now = () => performance.now();

const WRITABLE_FIELDS = new Set([
  'messages', 'system', 'input', 'instructions', 'contents', 'systemInstruction', 'system_instruction',
  'tools', 'tool_choice', 'toolConfig', 'parallel_tool_calls', 'generationConfig',
  'temperature', 'top_p', 'top_k', 'max_tokens', 'max_output_tokens', 'max_completion_tokens',
  'stop', 'stop_sequences',
]);
const READABLE_FIELDS = new Set([
  'type', 'model', 'stream', 'generate', 'previous_response_id', 'thinking', 'reasoning', 'reasoning_effort',
  'output_config', 'text', 'response_format',
]);
const WRITABLE_CONFIG_FIELDS = new Set([
  'systemInstruction', 'tools', 'toolConfig', 'temperature', 'topP', 'topK', 'maxOutputTokens', 'stopSequences',
]);
const READABLE_CONFIG_FIELDS = new Set(['thinkingConfig']);
const CREDENTIAL_TOOL_FIELDS = ['headers', 'authorization', 'authorization_token', 'server_url'];

function isRecord(value: unknown): value is Json {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function carriesToolCredentials(value: unknown): boolean {
  return Array.isArray(value)
    && value.some(tool => isRecord(tool) && CREDENTIAL_TOOL_FIELDS.some(field => Object.hasOwn(tool, field)));
}

function pickFields(source: Json, writable: ReadonlySet<string>, readable: ReadonlySet<string>): Json {
  return Object.fromEntries(Object.entries(source).filter(([key, value]) => value !== undefined
    && (writable.has(key) || readable.has(key))
    && !(key === 'tools' && carriesToolCredentials(value))));
}

function projectRequest(source: Json): Json {
  const projected = pickFields(source, WRITABLE_FIELDS, READABLE_FIELDS);
  if (isRecord(source.config)) {
    projected.config = pickFields(source.config, WRITABLE_CONFIG_FIELDS, READABLE_CONFIG_FIELDS);
  }
  return projected;
}

function toolKind(tool: unknown): string {
  if (!isRecord(tool)) return '';
  return typeof tool.type === 'string' ? tool.type : Object.keys(tool).sort().join(',');
}

function assertToolsWithinOriginal(original: unknown, next: unknown): void {
  if (next === undefined) return;
  if (!Array.isArray(next) || carriesToolCredentials(next)) throw new Error('Invalid request tools');
  const allowed = new Set(Array.isArray(original) ? original.map(toolKind) : []);
  if (next.some(tool => !allowed.has(toolKind(tool)))) throw new Error('Unsupported request tool');
}

function mergeFields(original: Json, sent: Json, next: Json, writable: ReadonlySet<string>): Json {
  const merged = { ...original };
  for (const key of new Set([...Object.keys(sent), ...Object.keys(next)])) {
    if (isDeepStrictEqual(sent[key], next[key])) continue;
    if (!writable.has(key) || (original[key] !== undefined && !Object.hasOwn(sent, key))) {
      throw new Error('Unsupported request field change');
    }
    if (key === 'tools') assertToolsWithinOriginal(original.tools, next.tools);
    if (Object.hasOwn(next, key)) merged[key] = next[key];
    else delete merged[key];
  }
  return merged;
}

function mergeRequest(original: Json, sent: Json, next: Json): Json {
  const { config: sentConfig, ...sentFields } = sent;
  const { config: nextConfig, ...nextFields } = next;
  const merged = mergeFields(original, sentFields, nextFields, WRITABLE_FIELDS);
  if (isRecord(sentConfig) && isRecord(nextConfig)) {
    merged.config = mergeFields(original.config as Json, sentConfig, nextConfig, WRITABLE_CONFIG_FIELDS);
  } else if (sentConfig !== nextConfig) {
    throw new Error('Unsupported request field change');
  }
  assertRuntimeRequestShape(original, merged);
  return merged;
}

function deliveryAllowed(sessionId: string, channel: HostedModelRequestChannel): boolean {
  try {
    if (!channel.isCurrent() || channel.lapsedFailureAction() !== null) return false;
    return channel.trust === 'owner' && !guestProviderRouteForSession(sessionId)
      || channel.guestDeliveryAllowed?.() === true;
  } catch {
    return false;
  }
}

export function bindHostedModelRequests(sessionId: string, channel: HostedModelRequestChannel): { release(): void } {
  bindings.get(sessionId)?.abort.abort();
  const binding: Binding = { channel, abort: new AbortController() };
  bindings.set(sessionId, binding);
  return {
    release() {
      binding.abort.abort();
      if (bindings.get(sessionId) === binding) bindings.delete(sessionId);
    },
  };
}

export function isHostedModelRequestSession(sessionId: string | null | undefined): boolean {
  return !!sessionId && bindings.has(sessionId);
}

export function captureHostedModelRequest(
  sessionId: string | null | undefined,
  agentKind: RemoteModelRequestAgentKind,
): HostedModelRequestExchange | undefined {
  const binding = sessionId ? bindings.get(sessionId) : undefined;
  if (!sessionId || !binding) return undefined;
  const turn = deliveryAllowed(sessionId, binding.channel) ? binding.channel.turn() : null;
  const onFailure = turn?.onFailure ?? binding.channel.lapsedFailureAction();
  if (!onFailure) return undefined;
  const unavailable = (): HostedModelRequestOutcome => onFailure === 'allow'
    ? { kind: 'degraded' }
    : { kind: onFailure, reason: 'The task plugin could not process this model request.', failure: true, pluginId: '' };
  if (!turn) {
    return {
      unavailable,
      isCurrent: () => false,
      run: async (_input, signal) => signal?.aborted ? { kind: 'unchanged' } : unavailable(),
    };
  }
  if (binding.budget?.generation !== turn.generation) {
    binding.budget = { generation: turn.generation, wait: createWaitBudget(REMOTE_MODEL_REQUEST_TURN_TIMEOUT_MS, now) };
  }
  const turnBudget = binding.budget.wait;
  const isCurrent = () => bindings.get(sessionId) === binding && !binding.abort.signal.aborted
    && deliveryAllowed(sessionId, binding.channel) && binding.channel.turn()?.generation === turn.generation;

  return {
    unavailable,
    isCurrent,
    async run(input, signal) {
      if (signal?.aborted) return { kind: 'unchanged' };
      const budgetMs = Math.floor(Math.min(REMOTE_MODEL_REQUEST_TIMEOUT_MS, turnBudget.remaining()));
      if (budgetMs <= 0 || !isCurrent()) return unavailable();
      const deadline = now() + budgetMs;
      const timeout = new AbortController();
      const cancelled = AbortSignal.any([timeout.signal, binding.abort.signal, ...(signal ? [signal] : [])]);
      const stopBudget = turnBudget.start();
      const timer = setTimeout(() => timeout.abort(), budgetMs);
      let onCancelled: (() => void) | undefined;
      try {
        const sent = projectRequest(input.request);
        const compacted = compactModelRequestForPlugin(
          sent,
          (text, disambiguator = 0) => createHmac('sha256', tokenSecret)
            .update(sessionId).update('\0').update(disambiguator ? `${disambiguator}\0` : '').update(text)
            .digest('hex').slice(0, 16),
          REMOTE_MODEL_REQUEST_MAX_CHARS,
        );
        const retained = parseRemoteModelRequestRetained([...(input.retained ?? []), ...(compacted.retained ?? [])]);
        if (JSON.stringify({ request: compacted.request, retained }).length > REMOTE_MODEL_REQUEST_MAX_CHARS) {
          return unavailable();
        }
        const remainingMs = Math.floor(deadline - now());
        if (remainingMs <= 0) return unavailable();
        const { requestId, requestStartedAt } = createModelRequestIdentity();
        const reply = await Promise.race([
          binding.channel.exchange({
            requestId,
            requestStartedAt,
            generation: turn.generation,
            budgetMs: remainingMs,
            agentKind,
            request: compacted.request,
            ...(retained?.length ? { retained } : {}),
          }, cancelled),
          new Promise<never>((_resolve, reject) => {
            onCancelled = () => reject(new Error('Remote model request cancelled'));
            if (cancelled.aborted) onCancelled();
            else cancelled.addEventListener('abort', onCancelled, { once: true });
          }),
        ]);
        const expired = () => now() >= deadline || cancelled.aborted || !isCurrent();
        if (expired()) return signal?.aborted ? { kind: 'unchanged' } : unavailable();
        const verdict = parseRemoteModelRequestVerdict(reply);
        if (verdict.action === 'allow') return { kind: 'unchanged' };
        if (verdict.action !== 'transform') {
          return { kind: verdict.action, reason: verdict.reason, failure: false, pluginId: '' };
        }
        if (JSON.stringify(verdict.request).length > REMOTE_MODEL_REQUEST_MAX_CHARS) return unavailable();
        const next = rehydrateModelRequestPayload(verdict.request, token => compacted.keptTexts.get(token)) as Json;
        if (isDeepStrictEqual(sent, next)) return { kind: 'unchanged' };
        const request = mergeRequest(input.request, sent, next);
        if (expired()) return signal?.aborted ? { kind: 'unchanged' } : unavailable();
        return { kind: 'transformed', request };
      } catch {
        return signal?.aborted ? { kind: 'unchanged' } : unavailable();
      } finally {
        clearTimeout(timer);
        if (onCancelled) cancelled.removeEventListener('abort', onCancelled);
        stopBudget();
      }
    },
  };
}

export function hostedPiModelRequestControl(sessionId: string): ModelRequestControl | undefined {
  if (!captureHostedModelRequest(sessionId, 'pi')) return undefined;
  return async input => {
    if (input.phase === 'select') return {};
    const exchange = captureHostedModelRequest(sessionId, 'pi');
    if (!exchange) return { degraded: true };
    const outcome = input.request && !input.failure
      ? await exchange.run({
        request: input.request,
        retained: input.retained?.map(({ token, chars, preview }) => ({ token, chars, preview })),
      })
      : exchange.unavailable();
    if (outcome.kind === 'transformed') return acceptHostedRewrite(exchange) ? { request: outcome.request } : { degraded: true };
    if (outcome.kind === 'skip') return { skip: true };
    if (outcome.kind === 'block') throw new Error('Task plugin blocked this model request');
    return outcome.kind === 'degraded' ? { degraded: true } : {};
  };
}

export function resetHostedModelRequestsForTest(): void {
  for (const binding of bindings.values()) binding.abort.abort();
  bindings.clear();
}

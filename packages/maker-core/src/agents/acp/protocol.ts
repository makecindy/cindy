/**
 * Agent Client Protocol (ACP) v1 wire subset used by Cindy's generic ACP engine.
 *
 * Source of truth: https://agentclientprotocol.com (schema/v1/schema.json). Only
 * the fields Cindy reads or writes are typed here. Reads are tolerant in the same
 * way the schema is (`x-deserialize-default-on-error`): malformed optional fields
 * fall back to defaults instead of failing the whole message, because agents in
 * the wild send partial objects. Nothing in this file knows about a concrete
 * agent (DSH, Gemini, ...) or about plugins.
 */

import { isIP } from 'node:net';
import type { GenerationTrace } from '@cindy/maker-shared/usage-format';

export const ACP_PROTOCOL_VERSION = 1;

/** JSON-RPC error codes defined by ACP v1 on top of the JSON-RPC 2.0 reserved range. */
export const ACP_ERROR_AUTH_REQUIRED = -32000;
export const ACP_ERROR_RESOURCE_NOT_FOUND = -32002;
export const JSONRPC_METHOD_NOT_FOUND = -32601;
export const JSONRPC_INVALID_PARAMS = -32602;
export const JSONRPC_INTERNAL_ERROR = -32603;

/** ACP Elicitation (form mode): agent asks client to present a structured form to the user. */
export const ACP_ELICITATION_CREATE_METHOD = 'elicitation/create';

export type AcpElicitationValue = string | number | boolean | string[];

export type AcpElicitationResult =
  | { action: 'accept'; content: Record<string, AcpElicitationValue> }
  | { action: 'decline' }
  | { action: 'cancel' };

/**
 * Same-turn steering. ACP v1 has no way to add input to a running prompt, so
 * agents that can do it (claude-agent-acp, codex-acp, oh-my-pi, zcode-acp, ...)
 * share this extension request: `{ sessionId, prompt: ContentBlock[], _meta? }`,
 * answered with `{ outcome: 'injected' | 'queued' | 'promptRequired' | 'startedNewTurn' }`.
 * Agents advertise it in the `initialize` result as top-level
 * `_meta.steering.supported: true`. Request `_meta.steering.idleBehavior: 'promptRequired'`
 * asks an agent whose turn already ended to hand the content back instead of
 * starting a turn on its own.
 */
export const ACP_STEERING_METHOD = '_session/steering';

/**
 * Cindy extension, the per-turn permission gate (docs/dev-rules/protocol-compatibility/plugin-harnesses.md
 * 每轮权限闸). An agent that can send `session/request_permission` for every tool call of a turn before
 * running it advertises top-level `_meta.permissionGate.supported: true` in the `initialize` result.
 * Cindy then marks turns that carry a host permission policy (IM group, guest and personal WeChat turns)
 * or allow no tools with `_meta.permissionGate.scope: 'all-tool-calls'` on `session/prompt`, and the agent
 * asks before each tool call it makes for that prompt, including work it continues after answering.
 * Every prompt on a supporting agent carries a permissionGate.turnId, even without a scope. The
 * agent echoes that ID from the originating prompt on every permission request. The host rejects
 * requests whose turn no longer owns the permission surface.
 * Without the advertisement policy turns are refused, exactly like a built-in engine that cannot enforce
 * the policy; other turns are unaffected.
 */
export const ACP_PERMISSION_GATE_SCOPE = 'all-tool-calls';

/**
 * Cindy extension (docs/dev-rules/protocol-compatibility/plugin-harnesses.md 引擎账号): an entry may
 * classify a JSON-RPC error of `session/new|load|resume|prompt` as
 * `error.data._meta.cindy = { kind, resetsAt?, model?, proxy? }` so Cindy can distinguish account
 * limits, sign-in failures, service overload and upstream/proxy connectivity failures. Unknown kinds
 * are ordinary errors.
 */
export type AcpCindyErrorKind = 'usage-limit' | 'auth-required' | 'overloaded' | 'network-error';
export interface AcpCindyError {
  kind: AcpCindyErrorKind;
  /** Unix epoch milliseconds at which the usage limit resets. */
  resetsAt?: number;
  model?: string;
  /** Sanitized outbound proxy endpoint (`host:port` or `scheme://host:port`, never userinfo). */
  proxy?: string;
}

const ACP_PROXY_HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;
const ACP_PROXY_PORT_RE = /^[1-9]\d{0,4}$/;
const ACP_PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks5h:', 'socks:']);

function isValidAcpProxyHost(host: string): boolean {
  if (!host || host.length > 255) return false;
  if (host.startsWith('[') && host.endsWith(']')) {
    return isIP(host.slice(1, -1)) === 6;
  }
  return isIP(host) === 4 || ACP_PROXY_HOSTNAME_RE.test(host);
}

function isValidAcpProxyPort(rawPort: string): boolean {
  if (!ACP_PROXY_PORT_RE.test(rawPort)) return false;
  const port = Number(rawPort);
  return port >= 1 && port <= 65535;
}

function sanitizeAcpProxy(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  // eslint-disable-next-line no-control-regex
  if (!trimmed || trimmed.length > 256 || /[\u0000-\u001f\u007f\s]/.test(trimmed)) return undefined;
  const colonIdx = trimmed.lastIndexOf(':');
  if (colonIdx > 0 && !trimmed.includes('://')) {
    const host = trimmed.slice(0, colonIdx);
    const port = trimmed.slice(colonIdx + 1);
    if (isValidAcpProxyHost(host) && isValidAcpProxyPort(port)) return `${host}:${port}`;
    return undefined;
  }
  try {
    const parsed = new URL(trimmed);
    if (!ACP_PROXY_PROTOCOLS.has(parsed.protocol)) return undefined;
    if (!isValidAcpProxyHost(parsed.hostname)) return undefined;
    if (parsed.port !== '' && !isValidAcpProxyPort(parsed.port)) return undefined;
    // Reject explicit port 0 (WHATWG URL clears default ports but keeps ":0" as port "0").
    const hostAuthority = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
    return `${parsed.protocol}//${hostAuthority}`;
  } catch {
    return undefined;
  }
}

export function readAcpCindyError(data: unknown): AcpCindyError | null {
  const meta = asRecord(asRecord(asRecord(data)._meta).cindy);
  const kind = meta.kind;
  if (kind !== 'usage-limit' && kind !== 'auth-required' && kind !== 'overloaded' && kind !== 'network-error') return null;
  const resetsAt = meta.resetsAt;
  const model = meta.model;
  const proxy = kind === 'network-error' ? sanitizeAcpProxy(meta.proxy) : undefined;
  return {
    kind,
    ...(kind === 'usage-limit' && typeof resetsAt === 'number' && Number.isSafeInteger(resetsAt) && resetsAt > 0
      ? { resetsAt } : {}),
    ...(typeof model === 'string' && model.length > 0 && model.length <= 256 ? { model } : {}),
    ...(proxy ? { proxy } : {}),
  };
}

/**
 * Turn-error fields Cindy's failure policy already understands (usage limit with its reset time,
 * overloaded service) for a classified agent error. A failed sign-in is carried by the turn's
 * `acp-auth-required` reason instead, so it never enters the built-in engines' login retries;
 * connectivity failures stay out of account quota/overload cooling.
 */
export function acpCindyErrorSignals(error: AcpCindyError): Record<string, unknown> {
  switch (error.kind) {
    case 'usage-limit':
      return { usageLimit: true, ...(error.resetsAt !== undefined ? { usageResetAt: error.resetsAt } : {}) };
    case 'overloaded':
      return { errorStatus: 529 };
    case 'auth-required':
    case 'network-error':
      return {};
  }
}

export type AcpRecord = Record<string, unknown>;

export type AcpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string; uri?: string }
  | { type: 'resource_link'; uri: string; name: string; mimeType?: string };

export interface AcpHttpHeader { name: string; value: string }
export interface AcpEnvVariable { name: string; value: string }

/** `name` is the wire id; `displayName` is what the user sees in settings, when the two differ. */
export type AcpMcpServer =
  | { type: 'http'; name: string; displayName?: string; url: string; headers: AcpHttpHeader[] }
  | { type: 'sse'; name: string; displayName?: string; url: string; headers: AcpHttpHeader[] }
  | { name: string; displayName?: string; command: string; args: string[]; env: AcpEnvVariable[] };

export interface AcpAgentCapabilities {
  loadSession: boolean;
  promptCapabilities: { image: boolean; audio: boolean; embeddedContext: boolean };
  mcpCapabilities: { http: boolean; sse: boolean };
  sessionCapabilities: { resume: boolean; close: boolean; list: boolean; additionalDirectories: boolean; systemPrompt: boolean };
}

export interface AcpAuthMethod { id: string; name: string; type?: string }

export interface AcpInitializeResult {
  protocolVersion: number;
  agentCapabilities: AcpAgentCapabilities;
  authMethods: AcpAuthMethod[];
  /** Explicit handshake value, separately from ACP's default of false. */
  reportedImageInput?: boolean;
  agentInfo?: { name: string; title?: string; version: string };
  /** The agent takes ACP_STEERING_METHOD (top-level `_meta.steering.supported`). */
  steering: boolean;
  /** The agent honors ACP_PERMISSION_GATE_SCOPE turns (top-level `_meta.permissionGate.supported`). */
  permissionGate: boolean;
}

export interface AcpReferencePrice {
  currency: 'USD' | 'CNY';
  inputPerMtok?: number;
  outputPerMtok?: number;
  cacheReadPerMtok?: number;
  cacheWritePerMtok?: number;
}

/** An ACP endpoint may quote this exact select value in currency units per million tokens. */
function parseReferencePrice(raw: unknown): AcpReferencePrice | undefined {
  const price = asRecord(raw);
  if (price.currency !== 'USD' && price.currency !== 'CNY') return undefined;
  const result: AcpReferencePrice = { currency: price.currency };
  for (const key of ['inputPerMtok', 'outputPerMtok', 'cacheReadPerMtok', 'cacheWritePerMtok'] as const) {
    const rate = price[key];
    if (rate === undefined) continue;
    if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0) return undefined;
    result[key] = rate;
  }
  return result;
}

export interface AcpConfigSelectOption {
  referencePrice?: AcpReferencePrice;
  value: string;
  name: string;
  description?: string;
  /** Display group name when the agent publishes grouped options. */
  group?: string;
}

export interface AcpConfigOption {
  id: string;
  name: string;
  /** `mode` | `model` | `model_config` | `thought_level` | any agent-defined string. */
  category?: string;
  type: 'select' | 'boolean';
  currentValue: string | boolean;
  options: AcpConfigSelectOption[];
}

export type AcpStopReason = 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled';

/**
 * Tokens one prompt turn used, from the `usage` of the `session/prompt` result. Field names follow
 * the per-turn `done.data.usage` other engines emit, so usage ledgers and plugins read it without
 * an ACP branch. `inputTokens` excludes cached tokens.
 */
export interface AcpTurnUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

export interface AcpPromptUsageReceipt {
  usage: AcpTurnUsage;
  usageModel: string;
  usagePrice?: AcpReferencePrice;
}

/**
 * Display-only generation timing emitted alongside `acp/prompt_end` so message-level
 * `turnUsageDetails` can render post-turn tok/s and the speed curve without altering
 * the pure token counts in `usage`.
 */
export interface AcpTurnTiming {
  durationMs?: number;
  turnDurationMs?: number;
  generationTrace?: GenerationTrace;
}

/**
 * Optional Cindy extension (`usage_update._meta.cindy.requestUsage`): per-LLM-request
 * output reported mid-turn by a plugin engine that can observe individual model calls.
 * Display/speed calibration only; billing and usage ledgers continue to settle on
 * `PromptResponse.usage`.
 */
export interface AcpCindyRequestUsage {
  outputTokens: number;
  thoughtTokens?: number;
  durationMs?: number;
}

export type AcpToolCallStatus = 'pending' | 'in_progress' | 'completed' | 'failed';

/** Union of `ToolCall` and `ToolCallUpdate`: every field but the id may be absent. */
export interface AcpToolCallFields {
  toolCallId: string;
  title?: string;
  name?: string;
  kind?: string;
  status?: AcpToolCallStatus;
  content?: unknown[];
  locations?: Array<{ path: string; line?: number }>;
  rawInput?: unknown;
  rawOutput?: unknown;
}

export type AcpPermissionOptionKind = 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind: AcpPermissionOptionKind | string;
}

export type AcpPermissionOutcome =
  | { outcome: 'cancelled' }
  | { outcome: 'selected'; optionId: string };

export interface AcpPlanEntry {
  content: string;
  priority: string;
  status: string;
}

export function asRecord(value: unknown): AcpRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as AcpRecord : {};
}

export function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asBoolean(value: unknown): boolean {
  return value === true;
}

/** `{}` (present) means supported; absent or `null` means unsupported. */
function capabilityPresent(value: unknown): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function normalizeInitializeResult(raw: unknown): AcpInitializeResult {
  const result = asRecord(raw);
  const caps = asRecord(result.agentCapabilities);
  const prompt = asRecord(caps.promptCapabilities);
  const mcp = asRecord(caps.mcpCapabilities);
  const session = asRecord(caps.sessionCapabilities);
  const sessionSnake = asRecord(caps.session_capabilities);
  const agentInfo = asRecord(result.agentInfo);
  const name = asNonEmptyString(agentInfo.name);
  const version = asNonEmptyString(agentInfo.version);
  return {
    protocolVersion: typeof result.protocolVersion === 'number' ? result.protocolVersion : -1,
    agentCapabilities: {
      loadSession: asBoolean(caps.loadSession) || asBoolean(caps.load_session),
      promptCapabilities: {
        image: asBoolean(prompt.image),
        audio: asBoolean(prompt.audio),
        embeddedContext: asBoolean(prompt.embeddedContext),
      },
      mcpCapabilities: { http: asBoolean(mcp.http), sse: asBoolean(mcp.sse) },
      sessionCapabilities: {
        resume: capabilityPresent(session.resume) || capabilityPresent(sessionSnake.resume),
        close: capabilityPresent(session.close) || capabilityPresent(sessionSnake.close),
        list: capabilityPresent(session.list) || capabilityPresent(sessionSnake.list),
        additionalDirectories: capabilityPresent(session.additionalDirectories)
          || capabilityPresent(sessionSnake.additionalDirectories)
          || capabilityPresent(sessionSnake.additional_directories),
        systemPrompt: capabilityPresent(session.systemPrompt),
      },
    },
    ...(typeof prompt.image === 'boolean' ? { reportedImageInput: prompt.image } : {}),
    authMethods: Array.isArray(result.authMethods)
      ? result.authMethods.flatMap((entry) => {
          const method = asRecord(entry);
          const id = asNonEmptyString(method.id);
          const methodName = asNonEmptyString(method.name);
          if (!id || !methodName) return [];
          const type = asNonEmptyString(method.type);
          return [{ id, name: methodName, ...(type ? { type } : {}) }];
        })
      : [],
    ...(name && version
      ? { agentInfo: { name, version, ...(asNonEmptyString(agentInfo.title) ? { title: agentInfo.title as string } : {}) } }
      : {}),
    steering: asRecord(asRecord(result._meta).steering).supported === true,
    permissionGate: asRecord(asRecord(result._meta).permissionGate).supported === true,
  };
}

function normalizeSelectOption(raw: unknown, group?: string): AcpConfigSelectOption | null {
  const option = asRecord(raw);
  const value = asNonEmptyString(option.value);
  const name = asNonEmptyString(option.name);
  if (!value || !name) return null;
  const description = asNonEmptyString(option.description);
  const price = parseReferencePrice(asRecord(asRecord(option._meta).cindy).referencePrice);
  return { value, name, ...(price ? { referencePrice: price } : {}), ...(description ? { description } : {}), ...(group ? { group } : {}) };
}

/** Flattens grouped select options and drops invalid entries (schema: skip-invalid-items). */
export function normalizeConfigOptions(raw: unknown): AcpConfigOption[] {
  if (!Array.isArray(raw)) return [];
  const out: AcpConfigOption[] = [];
  for (const entry of raw) {
    const option = asRecord(entry);
    const id = asNonEmptyString(option.id);
    const name = asNonEmptyString(option.name);
    if (!id || !name) continue;
    const category = asNonEmptyString(option.category);
    if (option.type === 'boolean') {
      if (typeof option.currentValue !== 'boolean') continue;
      out.push({ id, name, ...(category ? { category } : {}), type: 'boolean', currentValue: option.currentValue, options: [] });
      continue;
    }
    if (option.type !== 'select' || typeof option.currentValue !== 'string') continue;
    const values: AcpConfigSelectOption[] = [];
    for (const item of Array.isArray(option.options) ? option.options : []) {
      const record = asRecord(item);
      if (Array.isArray(record.options)) {
        const groupName = asNonEmptyString(record.name);
        for (const grouped of record.options) {
          const normalized = normalizeSelectOption(grouped, groupName);
          if (normalized) values.push(normalized);
        }
        continue;
      }
      const normalized = normalizeSelectOption(item);
      if (normalized) values.push(normalized);
    }
    out.push({ id, name, ...(category ? { category } : {}), type: 'select', currentValue: option.currentValue, options: values });
  }
  return out;
}

const TOOL_STATUSES: ReadonlySet<string> = new Set(['pending', 'in_progress', 'completed', 'failed']);

export function normalizeToolCallFields(raw: unknown): AcpToolCallFields | null {
  const record = asRecord(raw);
  const toolCallId = asNonEmptyString(record.toolCallId);
  if (!toolCallId) return null;
  const fields: AcpToolCallFields = { toolCallId };
  const title = asNonEmptyString(record.title);
  if (title) fields.title = title;
  const name = asNonEmptyString(record.name);
  if (name) fields.name = name;
  const kind = asNonEmptyString(record.kind);
  if (kind) fields.kind = kind;
  if (typeof record.status === 'string' && TOOL_STATUSES.has(record.status)) {
    fields.status = record.status as AcpToolCallStatus;
  }
  if (Array.isArray(record.content)) fields.content = record.content;
  if (Array.isArray(record.locations)) {
    fields.locations = record.locations.flatMap((entry) => {
      const location = asRecord(entry);
      const path = asNonEmptyString(location.path);
      if (!path) return [];
      return [{ path, ...(typeof location.line === 'number' ? { line: location.line } : {}) }];
    });
  }
  if ('rawInput' in record && record.rawInput !== undefined) fields.rawInput = record.rawInput;
  if ('rawOutput' in record && record.rawOutput !== undefined) fields.rawOutput = record.rawOutput;
  return fields;
}

export function normalizePermissionOptions(raw: unknown): AcpPermissionOption[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    const option = asRecord(entry);
    const optionId = asNonEmptyString(option.optionId);
    const name = asNonEmptyString(option.name);
    const kind = asNonEmptyString(option.kind);
    return optionId && name && kind ? [{ optionId, name, kind }] : [];
  });
}

/** Extracts slash-command names from `available_commands_update.availableCommands`. */
export function normalizeAvailableCommandNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const names: string[] = [];
  for (const entry of raw) {
    const name = asNonEmptyString(asRecord(entry).name)?.trim().replace(/^\/+/, '');
    if (name) names.push(name);
  }
  return names;
}

const STOP_REASONS: ReadonlySet<string> = new Set(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled']);

/** Unknown stop reasons are treated as a normal end of turn rather than an error. */
export function normalizeStopReason(raw: unknown): AcpStopReason {
  const stopReason = asRecord(raw).stopReason;
  return typeof stopReason === 'string' && STOP_REASONS.has(stopReason) ? stopReason as AcpStopReason : 'end_turn';
}

function tokenCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * `usage` of a `session/prompt` result (ACP `PromptResponse.usage`, unstable): the tokens of this
 * turn only, not a session total. Absent or malformed usage is `undefined`, never zero, so a turn
 * without a report is not recorded as free.
 *
 * Agents disagree on whether `inputTokens` already contains the cached tokens. `totalTokens`
 * settles it: Antigravity reports input + output + cached = total (input excludes the cache),
 * while an agent passing through OpenAI-style counts reports input + output = total. Counting the
 * cache twice would inflate usage, so the second form is converted to the first.
 */
export function normalizeTurnUsage(raw: unknown): AcpTurnUsage | undefined {
  const usage = asRecord(asRecord(raw).usage);
  const input = tokenCount(usage.inputTokens);
  const outputTokens = tokenCount(usage.outputTokens);
  if (input === null || outputTokens === null) return undefined;
  const cacheReadTokens = tokenCount(usage.cachedReadTokens) ?? 0;
  const cacheCreationTokens = tokenCount(usage.cachedWriteTokens) ?? 0;
  const cached = cacheReadTokens + cacheCreationTokens;
  const thoughtTokens = tokenCount(usage.thoughtTokens) ?? tokenCount(usage.reasoningTokens) ?? 0;
  const totalTokens = tokenCount(usage.totalTokens);
  const inputIncludesCache =
    cached > 0 &&
    totalTokens !== null &&
    (totalTokens === input + outputTokens ||
      (thoughtTokens > 0 && totalTokens === input + outputTokens + thoughtTokens));
  return {
    inputTokens: inputIncludesCache ? Math.max(0, input - cached) : input,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
  };
}

/**
 * Reasoning/thinking token share of a `session/prompt` result (`PromptResponse.usage.thoughtTokens`),
 * kept separate from `AcpTurnUsage` so existing ledger shapes stay unchanged while the speed meter
 * calibrates thinking summaries against real counts.
 */
export function normalizeTurnThoughtTokens(raw: unknown): number | undefined {
  const usage = asRecord(asRecord(raw).usage);
  const thought = tokenCount(usage.thoughtTokens) ?? tokenCount(usage.reasoningTokens);
  if (thought === null) return undefined;
  const output = tokenCount(usage.outputTokens);
  return output !== null ? Math.min(output, thought) : thought;
}

/** Reads optional `usage_update._meta.cindy.requestUsage` emitted by compatible ACP plugins. */
export function readAcpCindyRequestUsage(update: unknown): AcpCindyRequestUsage | null {
  const raw = asRecord(asRecord(asRecord(asRecord(update)._meta).cindy).requestUsage);
  const output = tokenCount(raw.outputTokens);
  if (output === null || output <= 0) return null;
  const outputTokens = Math.floor(output);
  if (outputTokens <= 0) return null;
  const thought = tokenCount(raw.thoughtTokens) ?? tokenCount(raw.reasoningTokens);
  const duration = typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs) && raw.durationMs > 0
    ? raw.durationMs
    : undefined;
  return {
    outputTokens,
    ...(thought !== null ? { thoughtTokens: Math.min(outputTokens, Math.floor(thought)) } : {}),
    ...(duration !== undefined ? { durationMs: duration } : {}),
  };
}

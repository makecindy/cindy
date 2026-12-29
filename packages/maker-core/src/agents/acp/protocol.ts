import { isIP } from 'node:net';
import {
  readAcpActionRequiredDetails,
  sanitizeAcpActionRequiredText,
  type AcpActionRequiredDetails,
} from '@cindy/maker-shared/error-redaction';
import type { ExecutionActor } from '@cindy/maker-shared/execution-policy';
import type { GenerationTrace } from '@cindy/maker-shared/usage-format';

export const ACP_PROTOCOL_VERSION = 1;

export const ACP_ERROR_AUTH_REQUIRED = -32000;
export const ACP_ERROR_RESOURCE_NOT_FOUND = -32002;
export const JSONRPC_METHOD_NOT_FOUND = -32601;
export const JSONRPC_INVALID_PARAMS = -32602;
export const JSONRPC_INTERNAL_ERROR = -32603;

export const ACP_ELICITATION_CREATE_METHOD = 'elicitation/create';

export type AcpElicitationValue = string | number | boolean | string[];

export type AcpElicitationResult =
  | { action: 'accept'; content: Record<string, AcpElicitationValue> }
  | { action: 'decline' }
  | { action: 'cancel' };

export const ACP_STEERING_METHOD = '_session/steering';
export const ACP_SET_MCP_SERVERS_METHOD = '_session/set_mcp_servers';
export const ACP_INVALIDATE_SESSION_PERMISSIONS_METHOD = '_cindy/invalidateSessionPermissions';

export type AcpSessionPermissionsInvalidationReason = 'permission_mode_changed' | 'plan_mode_changed';

export const ACP_PERMISSION_GATE_SCOPE = 'all-tool-calls';

export type AcpCindyErrorKind = 'usage-limit' | 'auth-required' | 'overloaded' | 'network-error';
export interface AcpCindyClassifiedError {
  kind: AcpCindyErrorKind;
  resetsAt?: number;
  model?: string;
  proxy?: string;
}

export type AcpCindyError = AcpCindyClassifiedError | AcpCindyActionRequired;
export type AcpCindyActionRequired = { kind: 'action-required'; userMessage: string } & AcpActionRequiredDetails;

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
    const hostAuthority = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
    return `${parsed.protocol}//${hostAuthority}`;
  } catch {
    return undefined;
  }
}

export function readAcpCindyError(data: unknown): AcpCindyError | null {
  const meta = asRecord(asRecord(asRecord(data)._meta).cindy);
  const kind = meta.kind;
  if (kind === 'action-required') {
    const userMessage = sanitizeAcpActionRequiredText(meta.userMessage);
    return userMessage ? { kind, userMessage, ...readAcpActionRequiredDetails(meta) } : null;
  }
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

export function acpCindyErrorSignals(error: AcpCindyError): Record<string, unknown> {
  switch (error.kind) {
    case 'usage-limit':
      return { usageLimit: true, ...(error.resetsAt !== undefined ? { usageResetAt: error.resetsAt } : {}) };
    case 'overloaded':
      return { errorStatus: 529 };
    case 'action-required': {
      const { action, userMessages } = error;
      return { actionRequired: { ...(action ? { action } : {}), ...(userMessages ? { userMessages } : {}) } };
    }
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

export type AcpMcpServer =
  | { type: 'http'; name: string; url: string; headers: AcpHttpHeader[] }
  | { type: 'sse'; name: string; url: string; headers: AcpHttpHeader[] }
  | { name: string; command: string; args: string[]; env: AcpEnvVariable[] };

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
  reportedImageInput?: boolean;
  agentInfo?: { name: string; title?: string; version: string };
  steering: boolean;
  permissionGate: boolean;
  mcpHotReload: boolean;
}

export type AcpCindyActor = ExecutionActor;

export interface AcpCindyRefusal {
  readonly kind: 'policy';
  readonly message?: string;
}

export function readAcpCindyRefusal(raw: unknown): AcpCindyRefusal | null {
  const refusal = asRecord(asRecord(asRecord(asRecord(raw)._meta).cindy).refusal);
  if (refusal.kind !== 'policy') return null;
  const message = sanitizeAcpActionRequiredText(refusal.message);
  return message ? { kind: 'policy', message } : { kind: 'policy' };
}

export interface AcpReferencePrice {
  currency: 'USD' | 'CNY';
  inputPerMtok?: number;
  outputPerMtok?: number;
  cacheReadPerMtok?: number;
  cacheWritePerMtok?: number;
}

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
  group?: string;
}

export interface AcpConfigOption {
  id: string;
  name: string;
  category?: string;
  type: 'select' | 'boolean';
  currentValue: string | boolean;
  options: AcpConfigSelectOption[];
}

export type AcpStopReason = 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled';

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

export interface AcpTurnTiming {
  durationMs?: number;
  turnDurationMs?: number;
  generationTrace?: GenerationTrace;
}

export interface AcpCindyRequestUsage {
  outputTokens: number;
  thoughtTokens?: number;
  durationMs?: number;
}

export type AcpToolCallStatus = 'pending' | 'in_progress' | 'completed' | 'failed';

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
export type AcpPermissionOptionScope = 'session';

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind: AcpPermissionOptionKind | string;
  scope?: AcpPermissionOptionScope;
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
    mcpHotReload: asRecord(asRecord(result._meta).mcpHotReload).supported === true
      || asRecord(asRecord(asRecord(result._meta).cindy).mcpHotReload).supported === true,
  };
}

export interface AcpNativeSessionInfo {
  sessionId: string;
  cwd: string;
  title?: string;
  updatedAt?: number;
}

export function normalizeSessionListResult(raw: unknown): { sessions: AcpNativeSessionInfo[]; nextCursor?: string } {
  const result = asRecord(raw);
  const nextCursor = asNonEmptyString(result.nextCursor);
  return {
    sessions: (Array.isArray(result.sessions) ? result.sessions : []).flatMap((entry) => {
      const session = asRecord(entry);
      const sessionId = asNonEmptyString(session.sessionId);
      const cwd = asNonEmptyString(session.cwd);
      if (!sessionId || !cwd) return [];
      const title = asNonEmptyString(session.title)?.trim();
      const updatedAt = typeof session.updatedAt === 'string' ? Date.parse(session.updatedAt) : NaN;
      return [{ sessionId, cwd, ...(title ? { title } : {}), ...(Number.isFinite(updatedAt) ? { updatedAt } : {}) }];
    }),
    ...(nextCursor ? { nextCursor } : {}),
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
    if (!optionId || !name || !kind) return [];
    const scope = asRecord(asRecord(option._meta).cindy).scope === 'session' ? 'session' as const : undefined;
    return [{ optionId, name, kind, ...(scope ? { scope } : {}) }];
  });
}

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

export function normalizeStopReason(raw: unknown): AcpStopReason {
  const stopReason = asRecord(raw).stopReason;
  return typeof stopReason === 'string' && STOP_REASONS.has(stopReason) ? stopReason as AcpStopReason : 'end_turn';
}

function tokenCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function classifyAcpUsageAccounting(usage: Record<string, unknown>): {
  input: number;
  output: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  thoughtTokens: number;
  inputIncludesCache: boolean;
  outputExcludesThought: boolean;
} | null {
  const input = tokenCount(usage.inputTokens);
  const output = tokenCount(usage.outputTokens);
  if (input === null || output === null) return null;
  const cacheReadTokens = tokenCount(usage.cachedReadTokens) ?? 0;
  const cacheCreationTokens = tokenCount(usage.cachedWriteTokens) ?? 0;
  const cached = cacheReadTokens + cacheCreationTokens;
  const thoughtTokens = tokenCount(usage.thoughtTokens) ?? tokenCount(usage.reasoningTokens) ?? 0;
  const totalTokens = tokenCount(usage.totalTokens);
  const base = input + output;
  const includesReasoning = (withoutThought: number) =>
    thoughtTokens <= output && totalTokens === withoutThought;
  const excludesReasoning = (withoutThought: number) =>
    thoughtTokens > 0 && totalTokens === withoutThought + thoughtTokens;
  const cacheCanBeIncluded = cached > 0 && cached <= input;
  const separateCacheMatches = includesReasoning(base + cached) || excludesReasoning(base + cached);
  const inputIncludesCache = cacheCanBeIncluded && !separateCacheMatches &&
    (includesReasoning(base) || excludesReasoning(base));
  const outputExcludesThought = excludesReasoning(inputIncludesCache ? base : base + cached) &&
    !includesReasoning(base + cached) && !(cacheCanBeIncluded && includesReasoning(base));
  return {
    input,
    output,
    cacheReadTokens,
    cacheCreationTokens,
    thoughtTokens,
    inputIncludesCache,
    outputExcludesThought,
  };
}

export function normalizeTurnUsage(raw: unknown): AcpTurnUsage | undefined {
  const classified = classifyAcpUsageAccounting(asRecord(asRecord(raw).usage));
  if (!classified) return undefined;
  const cached = classified.cacheReadTokens + classified.cacheCreationTokens;
  return {
    inputTokens: classified.inputIncludesCache ? Math.max(0, classified.input - cached) : classified.input,
    outputTokens: classified.outputExcludesThought ? classified.output + classified.thoughtTokens : classified.output,
    cacheReadTokens: classified.cacheReadTokens,
    cacheCreationTokens: classified.cacheCreationTokens,
  };
}

export function normalizeTurnThoughtTokens(raw: unknown): number | undefined {
  const usage = asRecord(asRecord(raw).usage);
  const thought = tokenCount(usage.thoughtTokens) ?? tokenCount(usage.reasoningTokens);
  if (thought === null) return undefined;
  const classified = classifyAcpUsageAccounting(usage);
  if (classified) {
    const effectiveOutput = classified.outputExcludesThought
      ? classified.output + classified.thoughtTokens
      : classified.output;
    return Math.min(effectiveOutput, thought);
  }
  const output = tokenCount(usage.outputTokens);
  return output !== null ? Math.min(output, thought) : thought;
}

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

export function readAcpCindyAutoCompactThreshold(
  update: unknown,
  contextWindow: number,
): { present: boolean; value?: number } {
  const cindy = asRecord(asRecord(asRecord(update)._meta).cindy);
  if (!('autoCompactThreshold' in cindy)) return { present: false };
  const raw = cindy.autoCompactThreshold;
  if (
    typeof raw === 'number'
    && Number.isSafeInteger(raw)
    && raw > 0
    && Number.isFinite(contextWindow)
    && contextWindow > 0
    && raw < contextWindow
  ) {
    return { present: true, value: raw };
  }
  return { present: true };
}

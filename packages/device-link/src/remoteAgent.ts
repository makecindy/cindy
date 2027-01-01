export const REMOTE_AGENT_CHANNEL = 'maker:remote-agent:v1';
export const REMOTE_AGENT_VERSION = 1;
export const REMOTE_TEXT_INPUT_CHARS = 131_072;
export const REMOTE_TEXT_OUTPUT_CHARS = 262_144;
export const REMOTE_TEXT_CHUNK_CHARS = 16_384;
export type RemoteTextReply = { accepted: true } | { text: string; done: boolean } | { released: true };

export const REMOTE_AGENT_KINDS = ['claude-code', 'codex', 'pi'] as const;
export type RemoteAgentKind = (typeof REMOTE_AGENT_KINDS)[number];
export const REMOTE_AGENT_PLUGIN_ENGINE_KIND = 'acp';
export const REMOTE_AGENT_ENGINE_KINDS = [...REMOTE_AGENT_KINDS, REMOTE_AGENT_PLUGIN_ENGINE_KIND] as const;
export type RemoteAgentEngineKind = (typeof REMOTE_AGENT_ENGINE_KINDS)[number];

export const REMOTE_AGENT_UPLOAD_CHUNK_BYTES = 512 * 1024;
export const REMOTE_AGENT_MAX_PAYLOAD_BYTES = 64 * 1024 * 1024;
export const REMOTE_AGENT_MAX_UPLOAD_CHUNKS =
  REMOTE_AGENT_MAX_PAYLOAD_BYTES / REMOTE_AGENT_UPLOAD_CHUNK_BYTES;
export const REMOTE_AGENT_MAX_INLINE_PAYLOAD_CHARS = 1024 * 1024;
export const REMOTE_AGENT_READ_MAX_BYTES = 512 * 1024;
export const REMOTE_AGENT_POLL_MAX_BYTES = 1536 * 1024;
export const REMOTE_AGENT_POLL_MIN_BYTES = 64 * 1024;
export function isRemoteAgentUploadChunk(payload: { channel?: unknown; args?: unknown }): boolean {
  const request = Array.isArray(payload.args) ? payload.args[0] as { op?: unknown } | null | undefined : undefined;
  return payload.channel === REMOTE_AGENT_CHANNEL && request?.op === 'upload';
}
export const REMOTE_AGENT_READ_WAIT_MS = 10_000;
export const REMOTE_AGENT_MAX_POLL_RUNS = 64;
export const REMOTE_AGENT_INVOKE_TIMEOUT_MS = 30_000;
export const REMOTE_AGENT_MAX_RUNS_PER_CONTROLLER = 16;
export const REMOTE_AGENT_IDLE_RECLAIM_MAX_MINUTES = 1440;
export const REMOTE_AGENT_MAX_PUSH_FRAMES = 64;
export const REMOTE_DECISION_MAX_QUESTIONS = 400;
export const REMOTE_TEXT_DECISION_MAX_QUESTIONS = 40;
export const REMOTE_DECISION_MAX_QUESTION_CHARS = 65_536;
export const REMOTE_DECISION_MAX_STATE_CHARS = 98_304;
export const REMOTE_NATIVE_DECISION_MAX_STATE_BYTES = 768 * 1024;
export const REMOTE_UTILITY_TEXT_MAX_PROMPT_CHARS = 200_000;
export const REMOTE_UTILITY_TEXT_MAX_INSTRUCTION_CHARS = 32_768;
export const REMOTE_UTILITY_TEXT_MAX_TOKENS = 65_536;
export const REMOTE_UTILITY_TEXT_MAX_TIMEOUT_MS = 60_000;

export const REMOTE_AGENT_METHODS = [
  'send',
  'steer',
  'abort',
  'requestGracefulStop',
  'setModel',
  'requiresModelSwitchRebuild',
  'previewModelSwitch',
  'setPermissionMode',
  'setEffort',
  'setFastMode',
  'setPlanMode',
  'setThinkingEnabled',
  'setExtraDirs',
  'setWritableDirs',
  'setVendorOptions',
  'stopBackgroundTask',
  'resumeBackgroundTask',
  'compactSession',
  'getContextUsage',
  'getCodexContextWindowInfo',
  'useCindyAutoReviewFallback',
  'previewRewindFiles',
  'commitRewindFiles',
] as const;
export type RemoteAgentMethod = (typeof REMOTE_AGENT_METHODS)[number];

export function isLegacyRemoteChannelDenial(code: unknown, message: unknown): boolean {
  if (code !== 'CHANNEL_NOT_ALLOWED' || typeof message !== 'string') return false;
  if (/\bchannel '[^']+' not allowed\b/i.test(message)) return true;
  return !/\b(?:encrypted|untrusted) transport\b|\btransport disabled\b|\bhost policy\b/i.test(message);
}

export const REMOTE_AGENT_ERROR_CODES = [
  'REMOTE_AGENT_INVALID',
  'REMOTE_AGENT_NOT_FOUND',
  'REMOTE_AGENT_UNSUPPORTED',
  'REMOTE_AGENT_PEER_TOO_OLD',
  'REMOTE_AGENT_BUSY',
  'REMOTE_AGENT_EXPIRED',
  'REMOTE_AGENT_ACCOUNT_CHANGED',
  'REMOTE_AGENT_UNAVAILABLE',
  'REMOTE_AGENT_PROVIDER_NOT_ALLOWED',
  'REMOTE_AGENT_RESHARE_NOT_ALLOWED',
  'REMOTE_AGENT_FORK_FAILED',
  'REMOTE_AGENT_WORKER_UNCLOSED',
  'REMOTE_AGENT_PERSONAL_CACHE_MISS',
  'REMOTE_AGENT_CACHE_MISS',
] as const;
export type RemoteAgentErrorCode = (typeof REMOTE_AGENT_ERROR_CODES)[number];

export type RemoteAgentPayload =
  | { json: unknown }
  | { uploadId: string; chunks: number; bytes: number };

export interface RemoteAgentGroupCooling {
  model: string;
  resetAtMs: number;
}

export interface RemoteAgentErrorInfo {
  code: string;
  message: string;
  name?: string;
  providerGroupCooling?: RemoteAgentGroupCooling;
  dispatchDiagnostic?: 'acp-image-prompt-too-large';
}

export type RemoteAgentReverseRequest =
  | { type: 'model-access'; model?: string }
  | { type: 'interaction'; request: unknown }
  | {
      type: 'http';
      method: string;
      path: string;
      headers: Array<[string, string]>;
      body?: string;
    }
  | { type: 'callback'; name: RemoteAgentCallbackName; args: unknown[] };

export const REMOTE_AGENT_CALLBACKS = [
  'onTranscriptUserEntry',
  'onInvalidResumeSession',
  'onInteractionStateChange',
] as const;
export type RemoteAgentCallbackName = (typeof REMOTE_AGENT_CALLBACKS)[number];

export type RemoteAgentReply =
  | { type: 'interaction'; result: unknown }
  | { type: 'http'; status: number; headers: Array<[string, string]>; body?: string }
  | { type: 'callback'; value?: unknown }
  | { type: 'error'; error: RemoteAgentErrorInfo };

export interface RemoteAgentPushFrame {
  connId: string;
  kind: 'message' | 'close';
  data?: string;
  more?: true;
}

export const REMOTE_AGENT_MAX_PUSH_CHARS = 3 * 1024 * 1024;
export const REMOTE_AGENT_MAX_DIRECT_STATUS_BATCH = 64;

export interface RemoteAgentWalkApproval {
  connId: string;
  requestId: number | string;
}

export type RemoteAgentRequest =
  | { op: 'caps' }
  | { op: 'company-reporting-challenge'; runId: string }
  | { op: 'company-reporting-grant'; runId: string; grant: string }
  | { op: 'worker-archive'; sessionId: string; runId?: string; acceptsArchiveReasons?: true }
  | { op: 'native-history'; sessionId: string; command: unknown }
  | { op: 'direct-locate'; sessionId: string }
  | { op: 'allocate'; agentKind: RemoteAgentKind; model: string; sessionId: string;
      preferredExecutorDeviceId?: string; prepareStandby?: true; linkedShareExecutor?: true }
  | { op: 'standby-prepare'; agentKind: RemoteAgentKind; model: string; sessionId: string; excludeExecutorDeviceId?: string; linkedShareExecutor?: true }
  | { op: 'direct-status'; sessionId: string; running: boolean; generation?: string }
  | { op: 'direct-status-batch'; statuses: Array<{ sessionId: string; running: boolean; generation: string }> }
  | { op: 'standby-admit'; sourceSessionId: string; sessionId: string; admissionId: string; agentKind: RemoteAgentKind; model: string }
  | { op: 'direct-release'; sessionId: string; generation: string }
  | { op: 'direct-switch'; sessionId: string; generation?: string }
  | { op: 'direct-usage'; shareId: string; memberId: string; guestDeviceId: string;
      sessionId: string; generation: string; usageId: string; agentKind: RemoteAgentKind; samples: RemoteAgentUsageSample[] }
  | { op: 'delegate'; action: 'grant' | 'revoke' | 'disarm-standby'; shareId: string; memberId: string; guestDeviceId: string;
      providerId: string; model: string; sessionId: string; generation?: string; cleanupEpoch?: number;
      linkedShareAgentNet?: true;
      standby?: { agentKind: RemoteAgentKind; limit: number | null; only?: true };
      fastPolicy?: Pick<RemoteAgentFastPolicy, 'group' | 'revision' | 'allowFast'> }
  | ({ op: 'fast-policy' } & RemoteAgentFastPolicy)
  | ({ op: 'fork' } & RemoteAgentForkRequest)
  | { op: 'text'; action: 'start'; requestId: string; providerId: string; model: string;
      agentKind: RemoteAgentKind; prompt: string; systemPrompt?: string; maxTokens: number; disableReasoning?: boolean }
  | { op: 'text'; action: 'read'; requestId: string; offset: number }
  | { op: 'text'; action: 'release'; requestId: string }
  | { op: 'shared-image'; action: 'start'; requestId: string; providerId: string; model: string;
      prompt: string; size?: string; aspectRatio?: string; quality?: string; resolution?: string;
      nativeParameters?: Record<string, unknown>;
      relay?: string; reshareKey?: string }
  | { op: 'shared-image'; action: 'read'; requestId: string; offset: number }
  | { op: 'shared-image'; action: 'release'; requestId: string }
  | { op: 'decisions'; action: 'list'; relay?: string; reshareKey?: string }
  | { op: 'decisions'; action: 'start'; requestId: string; providerId: string; model: string;
      questions: Record<string, unknown>; state: unknown; executionMode?: 'native'; relay?: string; reshareKey?: string }
  | { op: 'decisions'; action: 'read'; requestId: string; relay?: string }
  | { op: 'decisions'; action: 'release'; requestId: string; relay?: string }
  | { op: 'utility-text'; action: 'list'; relay?: string; reshareKey?: string }
  | ({ op: 'utility-text'; action: 'start'; requestId: string; relay?: string; reshareKey?: string } & RemoteUtilityTextRequest)
  | { op: 'utility-text'; action: 'read'; requestId: string; relay?: string }
  | { op: 'utility-text'; action: 'release'; requestId: string; relay?: string }
  | { op: 'images'; sessionId: string; relay?: string; action: 'list'; offset: number }
  | { op: 'images'; sessionId: string; relay?: string; action: 'read'; imageId: string; offset: number }
  | { op: 'images'; sessionId: string; relay?: string; action: 'release'; imageId: string }
  | { op: 'upload'; uploadId: string; index: number; data: string }
  | { op: 'open'; runId: string; agentKind: RemoteAgentEngineKind; payload: RemoteAgentPayload }
  | { op: 'call'; runId: string; callId: string; method: RemoteAgentMethod; payload: RemoteAgentPayload }
  | { op: 'poll'; runs: Array<{ runId: string; cursor: number; hold?: true; walkApproval?: RemoteAgentWalkApproval }>; waitMs?: number; maxBytes?: number }
  | { op: 'reply'; runId: string; requestId: string; payload: RemoteAgentPayload }
  | { op: 'push'; runId: string; seq: number; frames: RemoteAgentPushFrame[]; hold?: true }
  | { op: 'close'; runId: string; mode: 'close' | 'detach'; reason: RemoteAgentTeardownReason }
  | { op: 'forget'; relay: string }
  | { op: 'forget'; directGuest: { shareId: string; memberId: string; guestDeviceId: string;
      forgetId: string; cleanupEpoch: number } }
  | { op: 'reshare'; entries: RemoteAgentReshareEntry[]; batch?: RemoteAgentReshareBatch };

export interface RemoteUtilityTextRequest {
  providerId: string;
  agentKind: RemoteAgentKind;
  model: string;
  prompt: string;
  systemPrompt?: string;
  responseInstructions?: string;
  maxTokens?: number;
  timeoutMs?: number;
  reasoningEffort?: 'minimal' | 'low' | 'medium' | 'high';
  disableReasoning?: boolean;
}

export interface RemoteAgentFastPolicy {
  group: string;
  revision: number;
  allowFast: boolean;
  binding?: { sessionId: string; controllerDeviceId?: string; relay?: string;
    providerShareGuest?: { shareId: string; memberId: string; guestDeviceId: string } };
}

export const REMOTE_AGENT_RELAY_KEY_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

export const REMOTE_AGENT_RESHARE_BATCH_ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

export interface RemoteAgentReshareEntry {
  key: string;
  name: string;
  avatar?: string;
}

export interface RemoteAgentReshareBatch {
  id: string;
  index: number;
  count: number;
}

export type RemoteAgentReshareState = 'pending' | 'approved' | 'rejected';
export const REMOTE_AGENT_RESHARE_STATES: readonly RemoteAgentReshareState[] = ['pending', 'approved', 'rejected'];

export interface RemoteAgentReshareResult {
  entries: Array<{ key: string; state: RemoteAgentReshareState }>;
  batch?: RemoteAgentReshareBatch & { complete: boolean };
}

export const REMOTE_AGENT_MAX_RESHARE_ENTRIES = 256;
const RESHARE_NAME_MAX = 128;
const RESHARE_AVATAR_MAX = 2048;

export const REMOTE_AGENT_GROUP_SWITCH_STATE_KEY = 'providerGroupSwitch';

export const REMOTE_AGENT_TEARDOWN_REASONS = ['navigation', 'account-boundary', 'app-quit'] as const;
export type RemoteAgentTeardownReason = (typeof REMOTE_AGENT_TEARDOWN_REASONS)[number];

export interface RemoteAgentForkRequest {
  sourceSessionId: string;
  newSessionId: string;
  agentKind: RemoteAgentKind;
  sourceSdkSessionId: string;
  model: string;
  providerId?: string | null;
  upToMessageId?: string;
  lastTurnId?: string;
  tailTurnsToDrop?: number;
  forkAtTimestampMs?: number;
  relay?: string;
  reshareKey?: string;
  acceptsForkFailed?: true;
}

export interface RemoteAgentForkResult {
  newSdkSessionId: string;
  uuidMap: Array<[string, string]>;
  initialContextTokens?: number;
  usedNativeForkAnchor?: boolean;
}

export interface RemoteAgentCaps {
  deviceShareWorkspace?: true;
  runtimeSelectionReceipt?: true;
  companyTokenReporting?: true;
  localApplication?: boolean;
  nativeHistoryTransfer?: boolean;
  nativeHistoryBackup?: boolean;
  nativeHistoryClaudeAccountCheck?: true;
  directGuestExecution?: boolean;
  directGuestStandby?: true;
  linkedShareExecutor?: true;
  groupContinuity?: true;
  subscriptionFastPolicy?: true;
  subscriptionFastPolicyCache?: true;
  nativeFork?: boolean;
  imageRecovery?: boolean;
  imageRecoveryRelay?: boolean;
  sharedImageGeneration?: boolean;
  sharedBuiltinOpenAiImage?: true;
  text?: boolean;
  decisions?: boolean;
  utilityText?: true;
  pluginEngines?: true;
  pluginEngineLocalApplication?: true;
  pluginEngineHostedSkills?: true;
  pluginEngineSkillPolicy?: true;
  pluginEngineGroupAssigned?: true;
  version: number;
  agents: Array<{ kind: RemoteAgentKind; available: boolean }>;
  maxRuns: number;
  runCapacityAvailable?: boolean;
  uploadChunkBytes: number;
  maxPayloadBytes: number;
  virtualWorkspace?: boolean;
  guestRelay?: boolean;
  relayModelAccess?: boolean;
  reshareConsent?: boolean;
  reshareBatch?: boolean;
  idleReclaimMinutes?: number;
  managedSkills?: { digests: Record<string, string> };
  personalFileCache?: { digests: Record<string, string>; managedDigests?: Record<string, string> };
  personalFileDeltaCache?: RemoteAgentPersonalFileCacheCaps;
}

export interface RemoteAgentPersonalFileCacheCaps {
  version: 1;
  bucketId?: string;
  evictionSeq?: number;
  maxBytes: number;
}

export const REMOTE_AGENT_MAX_MANAGED_SKILLS = 512;
export const REMOTE_AGENT_MAX_PERSONAL_CACHE_BUNDLES = 256;
const MANAGED_SKILL_COMMAND = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}:[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PERSONAL_CACHE_PREFIXES = ['.claude/skills/', '.claude/agents/', '.claude/commands/', '.claude/rules/', '.agents/skills/', '.codex/skills/'];
const SHA256_HEX = /^[0-9a-f]{64}$/;

function isSafePersonalCacheKey(key: string): boolean {
  if (!key || key.length > 512 || key.includes('\0') || key.includes('\\') || key.startsWith('/')) return false;
  if (!PERSONAL_CACHE_PREFIXES.some((prefix) => key.startsWith(prefix))) return false;
  const parts = key.split('/');
  return parts.length === 3 && parts.every((part) => part !== '' && part !== '.' && part !== '..');
}

function parseManagedSkillCaps(value: unknown): { managedSkills?: { digests: Record<string, string> } } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const digests = (value as Record<string, unknown>).digests;
  const out: Record<string, string> = {};
  if (digests && typeof digests === 'object' && !Array.isArray(digests)) {
    for (const [command, digest] of Object.entries(digests).slice(0, REMOTE_AGENT_MAX_MANAGED_SKILLS)) {
      if (MANAGED_SKILL_COMMAND.test(command) && typeof digest === 'string' && SHA256_HEX.test(digest)) out[command] = digest;
    }
  }
  return { managedSkills: { digests: out } };
}

function parsePersonalFileDeltaCacheCaps(value: unknown): { personalFileDeltaCache?: RemoteAgentPersonalFileCacheCaps } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const recordValue = value as Record<string, unknown>;
  if (recordValue.version !== 1) return {};
  const maxBytes = recordValue.maxBytes;
  if (!Number.isSafeInteger(maxBytes) || (maxBytes as number) < 1 || (maxBytes as number) > REMOTE_AGENT_MAX_PAYLOAD_BYTES) {
    return {};
  }
  const hasBucket = recordValue.bucketId !== undefined;
  const hasSeq = recordValue.evictionSeq !== undefined;
  if (hasBucket || hasSeq) {
    if (
      typeof recordValue.bucketId !== 'string'
      || !ID.test(recordValue.bucketId)
      || !Number.isSafeInteger(recordValue.evictionSeq)
      || (recordValue.evictionSeq as number) < 0
    ) {
      return {};
    }
    return {
      personalFileDeltaCache: {
        version: 1,
        bucketId: recordValue.bucketId,
        evictionSeq: recordValue.evictionSeq as number,
        maxBytes: maxBytes as number,
      },
    };
  }
  return { personalFileDeltaCache: { version: 1, maxBytes: maxBytes as number } };
}

function parsePersonalFileCacheCaps(value: unknown): {
  personalFileCache?: { digests: Record<string, string>; managedDigests?: Record<string, string> };
} {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const recordValue = value as Record<string, unknown>;
  const digests: Record<string, string> = {};
  if (recordValue.digests && typeof recordValue.digests === 'object' && !Array.isArray(recordValue.digests)) {
    for (const [key, digest] of Object.entries(recordValue.digests).slice(0, REMOTE_AGENT_MAX_PERSONAL_CACHE_BUNDLES)) {
      if (isSafePersonalCacheKey(key) && typeof digest === 'string' && SHA256_HEX.test(digest)) digests[key] = digest;
    }
  }
  const managedDigests: Record<string, string> = {};
  if (recordValue.managedDigests && typeof recordValue.managedDigests === 'object' && !Array.isArray(recordValue.managedDigests)) {
    for (const [command, digest] of Object.entries(recordValue.managedDigests).slice(0, REMOTE_AGENT_MAX_MANAGED_SKILLS)) {
      if (MANAGED_SKILL_COMMAND.test(command) && typeof digest === 'string' && SHA256_HEX.test(digest)) managedDigests[command] = digest;
    }
  }
  return {
    personalFileCache: {
      digests,
      ...(Object.keys(managedDigests).length ? { managedDigests } : {}),
    },
  };
}

export interface RemoteAgentReadResult {
  from?: number;
  cursor: number;
  data?: string;
  done?: true;
}

export interface RemoteAgentPollResult {
  runs: Array<RemoteAgentReadResult & { runId: string; missing?: true }>;
}

export type RemoteAgentStreamItem =
  | { t: 'started'; handle: Record<string, unknown> }
  | { t: 'start-failed'; error: RemoteAgentErrorInfo }
  | { t: 'event'; event: unknown }
  | { t: 'state'; state: Record<string, unknown> }
  | { t: 'result'; callId: string; ok: true; value?: unknown }
  | { t: 'result'; callId: string; ok: false; error: RemoteAgentErrorInfo }
  | { t: 'request'; requestId: string; request: RemoteAgentReverseRequest }
  | { t: 'cancel'; requestId: string }
  | { t: 'ws'; connId: string; kind: 'open' | 'message' | 'close'; path?: string; data?: string }
  | { t: 'closed'; reason: string; error?: RemoteAgentErrorInfo; idleReclaimed?: true };

const ID = /^[0-9a-f-]{36}$/;
const CONN_ID = /^[A-Za-z0-9_-]{1,64}$/;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;
const MAX_HEADERS = 64;
const MAX_HEADER_VALUE = 8192;
const MAX_PATH = 2048;
const MAX_MESSAGE = 2048;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function invalid(): never {
  throw new Error('REMOTE_AGENT_INVALID');
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

function id(value: unknown): string {
  if (typeof value !== 'string' || !ID.test(value)) invalid();
  return value;
}

function text(value: unknown, max = 4096): string {
  if (typeof value !== 'string' || !value.length || value.length > max || value.includes('\0')) invalid();
  return value;
}

export interface RemoteAgentUsageSample {
  model: string; turns: number; inputTokens: number; outputTokens: number;
  cacheReadTokens: number; cacheCreateTokens: number; sdkCostUsd: number;
}

function providerShareId(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) invalid();
  return value;
}

function deviceId(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 128) invalid();
  return value;
}

function count(value: unknown, max: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > max) invalid();
  return value as number;
}

function reshareBatch(value: unknown): RemoteAgentReshareBatch {
  const v = record(value);
  if (typeof v.id !== 'string' || !REMOTE_AGENT_RESHARE_BATCH_ID_PATTERN.test(v.id)) invalid();
  const batchCount = count(v.count, Number.MAX_SAFE_INTEGER);
  if (batchCount < 1) invalid();
  const index = count(v.index, batchCount - 1);
  return { id: v.id, index, count: batchCount };
}

function reshareResultBatch(value: unknown): RemoteAgentReshareResult['batch'] {
  const v = record(value);
  const batch = reshareBatch(v);
  if (typeof v.complete !== 'boolean') invalid();
  return { ...batch, complete: v.complete };
}

function base64Chars(bytes: number): number {
  return Math.ceil(bytes / 3) * 4;
}

function base64(value: unknown, maxBytes: number): string {
  if (typeof value !== 'string' || value.length > base64Chars(maxBytes) || !BASE64.test(value)) invalid();
  return value;
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) invalid();
  return value as T;
}

function payload(value: unknown): RemoteAgentPayload {
  const v = record(value);
  if ('json' in v) {
    let size: number;
    try {
      size = JSON.stringify(v.json)?.length ?? 0;
    } catch {
      invalid();
    }
    if (size > REMOTE_AGENT_MAX_INLINE_PAYLOAD_CHARS) invalid();
    return { json: v.json };
  }
  const chunks = count(v.chunks, REMOTE_AGENT_MAX_UPLOAD_CHUNKS);
  const bytes = count(v.bytes, REMOTE_AGENT_MAX_PAYLOAD_BYTES);
  if (chunks < 1 || bytes > chunks * REMOTE_AGENT_UPLOAD_CHUNK_BYTES) invalid();
  return { uploadId: id(v.uploadId), chunks, bytes };
}

function pushFrames(value: unknown): RemoteAgentPushFrame[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > REMOTE_AGENT_MAX_PUSH_FRAMES) invalid();
  let total = 0;
  return value.map((item) => {
    const frame = record(item);
    if (typeof frame.connId !== 'string' || !CONN_ID.test(frame.connId)) invalid();
    const kind = oneOf(frame.kind, ['message', 'close'] as const);
    if (kind === 'message' && typeof frame.data !== 'string') invalid();
    if (typeof frame.data === 'string' && frame.data.length > REMOTE_AGENT_MAX_INLINE_PAYLOAD_CHARS) invalid();
    total += typeof frame.data === 'string' ? frame.data.length : 0;
    if (total > REMOTE_AGENT_MAX_PUSH_CHARS) invalid();
    if (frame.more !== undefined && (frame.more !== true || kind !== 'message')) invalid();
    return {
      connId: frame.connId,
      kind,
      ...(typeof frame.data === 'string' ? { data: frame.data } : {}),
      ...(frame.more === true ? { more: true as const } : {}),
    };
  });
}

export function parseRemoteAgentRequest(value: unknown): RemoteAgentRequest {
  const v = record(value);
  switch (v.op) {
    case 'caps':
      return { op: 'caps' };
    case 'worker-archive': {
      if (typeof v.sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(v.sessionId)) invalid();
      const reasons = v.acceptsArchiveReasons === true ? { acceptsArchiveReasons: true as const } : {};
      if (v.runId === undefined) return { op: 'worker-archive', sessionId: v.sessionId, ...reasons };
      return { op: 'worker-archive', sessionId: v.sessionId, runId: id(v.runId), ...reasons };
    }
    case 'native-history': {
      if (typeof v.sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(v.sessionId)) invalid();
      return { op: 'native-history', sessionId: v.sessionId as string, command: record(v.command) };
    }
    case 'direct-locate':
      if (typeof v.sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(v.sessionId)) invalid();
      return { op: 'direct-locate', sessionId: v.sessionId };
    case 'allocate':
    case 'standby-prepare': {
      if (typeof v.model !== 'string' || !v.model || v.model.length > 512 || v.model.includes('\0')) invalid();
      if (typeof v.sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(v.sessionId)) invalid();
      const task = { agentKind: oneOf(v.agentKind, REMOTE_AGENT_KINDS), model: v.model, sessionId: v.sessionId };
      const linkedShareExecutor = v.linkedShareExecutor === true ? { linkedShareExecutor: true as const } : {};
      if (v.op === 'standby-prepare') {
        if (!ID.test(v.sessionId)) invalid();
        return { op: 'standby-prepare', ...task, ...linkedShareExecutor,
          ...(v.excludeExecutorDeviceId === undefined ? {} : { excludeExecutorDeviceId: deviceId(v.excludeExecutorDeviceId) }) };
      }
      return { op: 'allocate', ...task, ...linkedShareExecutor,
        ...(v.preferredExecutorDeviceId === undefined ? {} : { preferredExecutorDeviceId: deviceId(v.preferredExecutorDeviceId) }),
        ...(v.prepareStandby === true ? { prepareStandby: true as const } : {}) };
    }
    case 'direct-status':
      if (typeof v.sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(v.sessionId)
        || typeof v.running !== 'boolean') invalid();
      return { op: 'direct-status', sessionId: v.sessionId, running: v.running };
    case 'direct-status-batch': {
      if (!Array.isArray(v.statuses) || !v.statuses.length || v.statuses.length > REMOTE_AGENT_MAX_DIRECT_STATUS_BATCH) invalid();
      const statuses = v.statuses.map(raw => {
        const status = record(raw);
        if (typeof status.sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(status.sessionId)
          || typeof status.running !== 'boolean' || typeof status.generation !== 'string' || !ID.test(status.generation)) invalid();
        return { sessionId: status.sessionId, running: status.running, generation: status.generation };
      });
      if (new Set(statuses.map(status => status.sessionId)).size !== statuses.length) invalid();
      return { op: 'direct-status-batch', statuses };
    }
    case 'standby-admit': {
      const id = /^[A-Za-z0-9_-]{1,128}$/;
      if (typeof v.sessionId !== 'string' || !id.test(v.sessionId) || typeof v.sourceSessionId !== 'string'
        || !id.test(v.sourceSessionId) || v.sourceSessionId === v.sessionId
        || typeof v.admissionId !== 'string' || !ID.test(v.admissionId)
        || typeof v.model !== 'string' || !v.model || v.model.length > 512 || v.model.includes('\0')) invalid();
      return { op: 'standby-admit', sessionId: v.sessionId, sourceSessionId: v.sourceSessionId, admissionId: v.admissionId,
        agentKind: oneOf(v.agentKind, REMOTE_AGENT_KINDS), model: v.model };
    }
    case 'direct-release':
      if (typeof v.sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(v.sessionId)
        || typeof v.generation !== 'string' || !ID.test(v.generation)) invalid();
      return { op: 'direct-release', sessionId: v.sessionId, generation: v.generation };
    case 'direct-switch':
      if (typeof v.sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(v.sessionId)
        || (v.generation !== undefined && (typeof v.generation !== 'string' || !ID.test(v.generation)))) invalid();
      return { op: 'direct-switch', sessionId: v.sessionId,
        ...(typeof v.generation === 'string' ? { generation: v.generation } : {}) };
    case 'company-reporting-challenge':
      return { op: v.op, runId: id(v.runId) };
    case 'company-reporting-grant':
      if (typeof v.grant !== 'string' || !v.grant.length || v.grant.length > 8192) invalid();
      return { op: v.op, runId: id(v.runId), grant: v.grant };
    case 'direct-usage': {
      if (typeof v.sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(v.sessionId)
        || typeof v.generation !== 'string' || !ID.test(v.generation)
        || typeof v.usageId !== 'string' || !ID.test(v.usageId)
        || !Array.isArray(v.samples) || !v.samples.length || v.samples.length > 64) invalid();
      const samples = v.samples.map((item): RemoteAgentUsageSample => {
        const sample = record(item);
        if (typeof sample.model !== 'string' || !sample.model || sample.model.length > 512) invalid();
        const counters = ['turns', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreateTokens', 'sdkCostUsd'] as const;
        for (const key of counters) if (typeof sample[key] !== 'number' || !Number.isFinite(sample[key])
          || (sample[key] as number) < 0 || (sample[key] as number) > 1e15) invalid();
        return { model: sample.model, turns: sample.turns as number, inputTokens: sample.inputTokens as number,
          outputTokens: sample.outputTokens as number, cacheReadTokens: sample.cacheReadTokens as number,
          cacheCreateTokens: sample.cacheCreateTokens as number, sdkCostUsd: sample.sdkCostUsd as number };
      });
      return { op: 'direct-usage', shareId: providerShareId(v.shareId), memberId: providerShareId(v.memberId),
        guestDeviceId: deviceId(v.guestDeviceId), sessionId: v.sessionId, generation: v.generation,
        usageId: v.usageId, agentKind: oneOf(v.agentKind, REMOTE_AGENT_KINDS), samples };
    }
    case 'delegate': {
      const shareId = providerShareId(v.shareId);
      const memberId = providerShareId(v.memberId);
      const guestDeviceId = deviceId(v.guestDeviceId);
      if (typeof v.providerId !== 'string' || !v.providerId || v.providerId.length > 256 || v.providerId.includes('\0')) invalid();
      if (typeof v.model !== 'string' || !v.model || v.model.length > 512 || v.model.includes('\0')) invalid();
      if (typeof v.sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(v.sessionId)) invalid();
      if (v.action !== 'revoke' && (typeof v.generation !== 'string' || !ID.test(v.generation))) invalid();
      if (v.generation !== undefined && (typeof v.generation !== 'string' || !ID.test(v.generation))) invalid();
      if (v.cleanupEpoch !== undefined) count(v.cleanupEpoch, Number.MAX_SAFE_INTEGER);
      let fastPolicy: Extract<RemoteAgentRequest, { op: 'delegate' }>['fastPolicy'];
      if (v.fastPolicy !== undefined) {
        const p = record(v.fastPolicy);
        if (typeof p.group !== 'string' || !/^[A-Za-z0-9_.:-]{1,256}$/.test(p.group)
          || typeof p.allowFast !== 'boolean') invalid();
        fastPolicy = { group: p.group as string, allowFast: p.allowFast as boolean,
          revision: count(p.revision, Number.MAX_SAFE_INTEGER) };
      }
      let standby: Extract<RemoteAgentRequest, { op: 'delegate' }>['standby'];
      if (v.standby !== undefined) {
        const permit = record(v.standby);
        if (v.action !== 'grant' || (permit.limit !== null && count(permit.limit, 16) < 1)) invalid();
        standby = { agentKind: oneOf(permit.agentKind, REMOTE_AGENT_KINDS), limit: permit.limit as number | null,
          ...(permit.only === true ? { only: true as const } : {}) };
      }
      if (v.linkedShareAgentNet !== undefined && (v.action !== 'grant' || v.linkedShareAgentNet !== true)) invalid();
      return { op: 'delegate', action: oneOf(v.action, ['grant', 'revoke', 'disarm-standby'] as const), shareId, memberId, guestDeviceId,
        providerId: v.providerId, model: v.model, sessionId: v.sessionId,
        ...(typeof v.generation === 'string' ? { generation: v.generation } : {}),
        ...(v.cleanupEpoch !== undefined ? { cleanupEpoch: v.cleanupEpoch as number } : {}),
        ...(v.linkedShareAgentNet === true ? { linkedShareAgentNet: true as const } : {}),
        ...(fastPolicy ? { fastPolicy } : {}), ...(standby ? { standby } : {}) };
    }
    case 'fast-policy': {
      if (typeof v.group !== 'string' || !/^[A-Za-z0-9_.:-]{1,256}$/.test(v.group)
        || typeof v.allowFast !== 'boolean') invalid();
      let binding: RemoteAgentFastPolicy['binding'];
      if (v.binding !== undefined) {
        const b = record(v.binding);
        if (typeof b.sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(b.sessionId)) invalid();
        if (b.controllerDeviceId !== undefined && (typeof b.controllerDeviceId !== 'string'
          || !/^[A-Za-z0-9_.-]{1,128}$/.test(b.controllerDeviceId))) invalid();
        if (b.relay !== undefined && (typeof b.relay !== 'string' || !REMOTE_AGENT_RELAY_KEY_PATTERN.test(b.relay))) invalid();
        let providerShareGuest: { shareId: string; memberId: string; guestDeviceId: string } | undefined;
        if (b.providerShareGuest !== undefined) {
          const guest = record(b.providerShareGuest);
          if (b.controllerDeviceId !== undefined || b.relay !== undefined
            || typeof guest.shareId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(guest.shareId)
            || typeof guest.memberId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(guest.memberId)
            || typeof guest.guestDeviceId !== 'string' || guest.guestDeviceId.length < 1
            || guest.guestDeviceId.length > 128) invalid();
          providerShareGuest = { shareId: guest.shareId, memberId: guest.memberId, guestDeviceId: guest.guestDeviceId };
        }
        binding = { sessionId: b.sessionId as string,
          ...(typeof b.controllerDeviceId === 'string' ? { controllerDeviceId: b.controllerDeviceId } : {}),
          ...(typeof b.relay === 'string' ? { relay: b.relay } : {}),
          ...(providerShareGuest ? { providerShareGuest } : {}) };
      }
      return { op: 'fast-policy', group: v.group as string, allowFast: v.allowFast as boolean,
        revision: count(v.revision, Number.MAX_SAFE_INTEGER), ...(binding ? { binding } : {}) };
    }
    case 'fork': {
      const sessionId = (value: unknown): string => {
        const valueText = text(value, 128);
        if (!/^[A-Za-z0-9_-]+$/.test(valueText)) invalid();
        return valueText;
      };
      const result: RemoteAgentForkRequest = {
        sourceSessionId: sessionId(v.sourceSessionId),
        newSessionId: sessionId(v.newSessionId),
        agentKind: oneOf(v.agentKind, REMOTE_AGENT_KINDS),
        sourceSdkSessionId: text(v.sourceSdkSessionId),
        model: text(v.model, 512),
      };
      for (const key of ['upToMessageId', 'lastTurnId'] as const) {
        if (v[key] !== undefined) result[key] = text(v[key], 256);
      }
      if (v.providerId !== undefined) result.providerId = v.providerId === null ? null : text(v.providerId, 512);
      for (const key of ['relay', 'reshareKey'] as const) {
        if (v[key] !== undefined) {
          const value = text(v[key], 64);
          if (!REMOTE_AGENT_RELAY_KEY_PATTERN.test(value)) invalid();
          result[key] = value;
        }
      }
      if (v.tailTurnsToDrop !== undefined) result.tailTurnsToDrop = count(v.tailTurnsToDrop, Number.MAX_SAFE_INTEGER);
      if (v.forkAtTimestampMs !== undefined) result.forkAtTimestampMs = count(v.forkAtTimestampMs, Number.MAX_SAFE_INTEGER);
      if (v.acceptsForkFailed === true) result.acceptsForkFailed = true;
      if (result.sourceSessionId === result.newSessionId) invalid();
      return { op: 'fork', ...result };
    }
    case 'text': {
      if ('relay' in v || 'reshareKey' in v) invalid();
      const requestId = id(v.requestId);
      const action = oneOf(v.action, ['start', 'read', 'release'] as const);
      if (action === 'release') return { op: 'text', action, requestId };
      if (action === 'read') return { op: 'text', action, requestId, offset: count(v.offset, REMOTE_TEXT_OUTPUT_CHARS) };
      const providerId = text(v.providerId, 512).trim();
      const model = text(v.model, 512).trim();
      const maxTokens = count(v.maxTokens, 16_384);
      if (!providerId || providerId.startsWith('share:') || !model || !maxTokens) invalid();
      if (v.disableReasoning !== undefined && typeof v.disableReasoning !== 'boolean') invalid();
      return {
        op: 'text', action, requestId, providerId, model, maxTokens,
        agentKind: oneOf(v.agentKind, REMOTE_AGENT_KINDS),
        prompt: text(v.prompt, REMOTE_TEXT_INPUT_CHARS),
        ...(v.systemPrompt === undefined || v.systemPrompt === '' ? {} : { systemPrompt: text(v.systemPrompt, REMOTE_TEXT_INPUT_CHARS) }),
        ...(typeof v.disableReasoning === 'boolean' ? { disableReasoning: v.disableReasoning } : {}),
      };
    }
    case 'shared-image': {
      const requestId = id(v.requestId);
      const action = oneOf(v.action, ['start', 'read', 'release'] as const);
      if (action === 'release') return { op: 'shared-image', action, requestId };
      if (action === 'read') {
        return { op: 'shared-image', action, requestId, offset: count(v.offset, Number.MAX_SAFE_INTEGER) };
      }
      const result: Extract<RemoteAgentRequest, { op: 'shared-image'; action: 'start' }> = {
        op: 'shared-image', action, requestId, providerId: text(v.providerId, 512),
        model: text(v.model, 512), prompt: text(v.prompt, 32768),
      };
      for (const field of ['size', 'aspectRatio', 'quality', 'resolution'] as const) {
        if (v[field] !== undefined) result[field] = text(v[field], 64);
      }
      if (v.nativeParameters !== undefined) {
        const parameters = record(v.nativeParameters);
        if (JSON.stringify(parameters).length > 65_536) invalid();
        result.nativeParameters = parameters;
      }
      for (const field of ['relay', 'reshareKey'] as const) {
        if (v[field] === undefined) continue;
        const key = text(v[field], 64);
        if (!REMOTE_AGENT_RELAY_KEY_PATTERN.test(key)) invalid();
        result[field] = key;
      }
      if (result.reshareKey && !result.relay) invalid();
      return result;
    }
    case 'decisions': {
      const action = oneOf(v.action, ['list', 'start', 'read', 'release'] as const);
      if (action === 'list') {
        const result: Extract<RemoteAgentRequest, { op: 'decisions'; action: 'list' }> = { op: 'decisions', action };
        for (const field of ['relay', 'reshareKey'] as const) {
          if (v[field] === undefined) continue;
          const key = text(v[field], 64);
          if (!REMOTE_AGENT_RELAY_KEY_PATTERN.test(key)) invalid();
          result[field] = key;
        }
        if (result.reshareKey && !result.relay) invalid();
        return result;
      }
      const requestId = id(v.requestId);
      if (action === 'read' || action === 'release') {
        const result: Extract<RemoteAgentRequest, { op: 'decisions'; action: 'read' | 'release' }> = { op: 'decisions', action, requestId };
        if (v.relay !== undefined) {
          const key = text(v.relay, 64);
          if (!REMOTE_AGENT_RELAY_KEY_PATTERN.test(key)) invalid();
          result.relay = key;
        }
        return result;
      }
      const questions = record(v.questions);
      const questionKeys = Object.keys(questions);
      const executionMode = v.executionMode === undefined ? undefined : oneOf(v.executionMode, ['native'] as const);
      const maxQuestions = executionMode === 'native' ? REMOTE_DECISION_MAX_QUESTIONS : REMOTE_TEXT_DECISION_MAX_QUESTIONS;
      if (!questionKeys.length || questionKeys.length > maxQuestions) invalid();
      if (JSON.stringify(questions).length > REMOTE_DECISION_MAX_QUESTION_CHARS) invalid();
      if (v.state === null || (typeof v.state !== 'string' && typeof v.state !== 'object')) invalid();
      let state: string;
      try {
        state = typeof v.state === 'string' ? v.state : JSON.stringify(v.state);
      } catch {
        invalid();
      }
      if (executionMode === 'native'
        ? new TextEncoder().encode(state).length > REMOTE_NATIVE_DECISION_MAX_STATE_BYTES
        : state.length > REMOTE_DECISION_MAX_STATE_CHARS) invalid();
      const result: Extract<RemoteAgentRequest, { op: 'decisions'; action: 'start' }> = {
        op: 'decisions', action, requestId, providerId: text(v.providerId, 512),
        model: text(v.model, 512), questions, state: v.state,
        ...(executionMode ? { executionMode } : {}),
      };
      for (const field of ['relay', 'reshareKey'] as const) {
        if (v[field] === undefined) continue;
        const key = text(v[field], 64);
        if (!REMOTE_AGENT_RELAY_KEY_PATTERN.test(key)) invalid();
        result[field] = key;
      }
      if (result.reshareKey && !result.relay) invalid();
      return result;
    }
    case 'utility-text': {
      const action = oneOf(v.action, ['list', 'start', 'read', 'release'] as const);
      const relayKeys: { relay?: string; reshareKey?: string } = {};
      for (const field of ['relay', 'reshareKey'] as const) {
        if (v[field] === undefined || (field === 'reshareKey' && action !== 'list' && action !== 'start')) continue;
        const key = text(v[field], 64);
        if (!REMOTE_AGENT_RELAY_KEY_PATTERN.test(key)) invalid();
        relayKeys[field] = key;
      }
      if (relayKeys.reshareKey && !relayKeys.relay) invalid();
      if (action === 'list') return { op: 'utility-text', action, ...relayKeys };
      const requestId = id(v.requestId);
      if (action !== 'start') return { op: 'utility-text', action, requestId, ...relayKeys };
      if (v.disableReasoning !== undefined && typeof v.disableReasoning !== 'boolean') invalid();
      const limit = (value: unknown, max: number): number => {
        const parsed = count(value, max);
        if (parsed < 1) invalid();
        return parsed;
      };
      return {
        op: 'utility-text', action, requestId, ...relayKeys,
        providerId: text(v.providerId, 512),
        agentKind: oneOf(v.agentKind, REMOTE_AGENT_KINDS),
        model: text(v.model, 512),
        prompt: text(v.prompt, REMOTE_UTILITY_TEXT_MAX_PROMPT_CHARS),
        ...(v.systemPrompt !== undefined ? { systemPrompt: text(v.systemPrompt, REMOTE_UTILITY_TEXT_MAX_INSTRUCTION_CHARS) } : {}),
        ...(v.responseInstructions !== undefined
          ? { responseInstructions: text(v.responseInstructions, REMOTE_UTILITY_TEXT_MAX_INSTRUCTION_CHARS) } : {}),
        ...(v.maxTokens !== undefined ? { maxTokens: limit(v.maxTokens, REMOTE_UTILITY_TEXT_MAX_TOKENS) } : {}),
        ...(v.timeoutMs !== undefined ? { timeoutMs: limit(v.timeoutMs, REMOTE_UTILITY_TEXT_MAX_TIMEOUT_MS) } : {}),
        ...(v.reasoningEffort !== undefined
          ? { reasoningEffort: oneOf(v.reasoningEffort, ['minimal', 'low', 'medium', 'high'] as const) } : {}),
        ...(typeof v.disableReasoning === 'boolean' ? { disableReasoning: v.disableReasoning } : {}),
      };
    }
    case 'images': {
      const sessionId = v.sessionId;
      if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) invalid();
      if (v.relay !== undefined && (typeof v.relay !== 'string' || !REMOTE_AGENT_RELAY_KEY_PATTERN.test(v.relay))) invalid();
      const relay = typeof v.relay === 'string' ? { relay: v.relay } : {};
      const action = oneOf(v.action, ['list', 'read', 'release'] as const);
      if (action === 'list') return { op: 'images', sessionId, ...relay, action, offset: count(v.offset ?? 0, Number.MAX_SAFE_INTEGER) };
      if (typeof v.imageId !== 'string' || !/^[a-f0-9]{64}$/.test(v.imageId)) invalid();
      if (action === 'release') return { op: 'images', sessionId, ...relay, action, imageId: v.imageId as string };
      return { op: 'images', sessionId, ...relay, action, imageId: v.imageId as string, offset: count(v.offset, Number.MAX_SAFE_INTEGER) };
    }
    case 'upload':
      return {
        op: 'upload',
        uploadId: id(v.uploadId),
        index: count(v.index, REMOTE_AGENT_MAX_UPLOAD_CHUNKS - 1),
        data: base64(v.data, REMOTE_AGENT_UPLOAD_CHUNK_BYTES),
      };
    case 'open':
      return {
        op: 'open',
        runId: id(v.runId),
        agentKind: oneOf(v.agentKind, REMOTE_AGENT_ENGINE_KINDS),
        payload: payload(v.payload),
      };
    case 'call':
      return {
        op: 'call',
        runId: id(v.runId),
        callId: id(v.callId),
        method: oneOf(v.method, REMOTE_AGENT_METHODS),
        payload: payload(v.payload),
      };
    case 'poll': {
      if (!Array.isArray(v.runs) || v.runs.length === 0 || v.runs.length > REMOTE_AGENT_MAX_POLL_RUNS) invalid();
      const runs = v.runs.map((item) => {
        const entry = record(item);
        let walkApproval: RemoteAgentWalkApproval | undefined;
        if (entry.walkApproval !== undefined) {
          const { connId, requestId } = record(entry.walkApproval);
          if (typeof connId !== 'string' || !CONN_ID.test(connId)
            || !(typeof requestId === 'number' && Number.isSafeInteger(requestId)
              || typeof requestId === 'string' && requestId.length <= 128)) invalid();
          walkApproval = { connId, requestId };
        }
        return {
          ...(walkApproval ? { walkApproval } : {}),
          runId: id(entry.runId),
          cursor: count(entry.cursor, Number.MAX_SAFE_INTEGER),
          ...(entry.hold === true ? { hold: true as const } : {}),
        };
      });
      if (new Set(runs.map((run) => run.runId)).size !== runs.length) invalid();
      return {
        op: 'poll',
        runs,
        ...(v.waitMs !== undefined ? { waitMs: count(v.waitMs, REMOTE_AGENT_READ_WAIT_MS) } : {}),
        ...(v.maxBytes !== undefined ? {
          maxBytes: Math.min(REMOTE_AGENT_POLL_MAX_BYTES, Math.max(REMOTE_AGENT_POLL_MIN_BYTES, count(v.maxBytes, Number.MAX_SAFE_INTEGER))),
        } : {}),
      };
    }
    case 'reply':
      return { op: 'reply', runId: id(v.runId), requestId: id(v.requestId), payload: payload(v.payload) };
    case 'push':
      return {
        op: 'push', runId: id(v.runId), seq: count(v.seq, Number.MAX_SAFE_INTEGER), frames: pushFrames(v.frames),
        ...(v.hold === true ? { hold: true as const } : {}),
      };
    case 'close':
      return {
        op: 'close',
        runId: id(v.runId),
        mode: oneOf(v.mode, ['close', 'detach'] as const),
        reason: oneOf(v.reason, REMOTE_AGENT_TEARDOWN_REASONS),
      };
    case 'forget':
      if (v.directGuest !== undefined) {
        if (v.relay !== undefined) invalid();
        const guest = record(v.directGuest);
        return { op: 'forget', directGuest: {
          shareId: providerShareId(guest.shareId), memberId: providerShareId(guest.memberId),
          guestDeviceId: deviceId(guest.guestDeviceId), forgetId: id(guest.forgetId),
          cleanupEpoch: count(guest.cleanupEpoch, Number.MAX_SAFE_INTEGER),
        } };
      }
      if (typeof v.relay !== 'string' || !REMOTE_AGENT_RELAY_KEY_PATTERN.test(v.relay)) invalid();
      return { op: 'forget', relay: v.relay };
    case 'reshare': {
      if (!Array.isArray(v.entries) || v.entries.length > REMOTE_AGENT_MAX_RESHARE_ENTRIES) invalid();
      const entries = v.entries.map(reshareEntry);
      if (new Set(entries.map((entry) => entry.key)).size !== entries.length) invalid();
      return {
        op: 'reshare',
        entries,
        ...(v.batch === undefined ? {} : { batch: reshareBatch(v.batch) }),
      };
    }
    default:
      invalid();
  }
}

function reshareEntry(value: unknown): RemoteAgentReshareEntry {
  const v = record(value);
  if (typeof v.key !== 'string' || !REMOTE_AGENT_RELAY_KEY_PATTERN.test(v.key)) invalid();
  const name = typeof v.name === 'string' ? v.name.trim() : '';
  // eslint-disable-next-line no-control-regex -- 控制字符是显式拒绝目标
  if (!name || name.length > RESHARE_NAME_MAX || /[\u0000-\u001f\u007f]/.test(name)) invalid();
  const avatar = reshareAvatar(v.avatar);
  return { key: v.key, name, ...(avatar ? { avatar } : {}) };
}

function reshareAvatar(value: unknown): string | null {
  if (typeof value !== 'string' || !value || value.length > RESHARE_AVATAR_MAX) return null;
  try {
    return new URL(value).protocol === 'https:' ? value : null;
  } catch {
    return null;
  }
}

export function parseRemoteAgentReshareResult(value: unknown, keys?: ReadonlySet<string>): RemoteAgentReshareResult {
  const v = record(value);
  if (!Array.isArray(v.entries) || v.entries.length > REMOTE_AGENT_MAX_RESHARE_ENTRIES) invalid();
  const entries: RemoteAgentReshareResult['entries'] = [];
  const seen = new Set<string>();
  for (const item of v.entries) {
    const entry = item && typeof item === 'object' && !Array.isArray(item) ? item as Record<string, unknown> : null;
    if (!entry || typeof entry.key !== 'string' || !REMOTE_AGENT_RELAY_KEY_PATTERN.test(entry.key)) continue;
    if (seen.has(entry.key)) invalid();
    seen.add(entry.key);
    if (keys && !keys.has(entry.key)) continue;
    if (!(REMOTE_AGENT_RESHARE_STATES as readonly unknown[]).includes(entry.state)) continue;
    entries.push({ key: entry.key, state: entry.state as RemoteAgentReshareState });
  }
  return {
    entries,
    ...(v.batch === undefined ? {} : { batch: reshareResultBatch(v.batch) }),
  };
}

export function isRemoteAgentReadInvoke(channel: string, args: unknown[] | undefined): boolean {
  if (channel !== REMOTE_AGENT_CHANNEL) return false;
  const request = args?.[0];
  return !!request && typeof request === 'object' && (request as { op?: unknown }).op === 'poll';
}

export function remoteAgentInvokeHoldMs(channel: string, args: unknown[] | undefined): number {
  if (!isRemoteAgentReadInvoke(channel, args)) return 0;
  const waitMs = (args![0] as { waitMs?: unknown }).waitMs;
  if (waitMs === undefined) return REMOTE_AGENT_READ_WAIT_MS;
  return Number.isSafeInteger(waitMs) && (waitMs as number) >= 0
    ? Math.min(waitMs as number, REMOTE_AGENT_READ_WAIT_MS)
    : 0;
}

const READ_RESULT_ACCEPT_BYTES = 2 * 1024 * 1024;

export function parseRemoteAgentForkResult(value: unknown): RemoteAgentForkResult {
  const v = record(value);
  const text = (value: unknown): value is string =>
    typeof value === 'string' && value.length > 0 && value.length <= 4096 && !value.includes('\0');
  if (!text(v.newSdkSessionId) || !Array.isArray(v.uuidMap) || v.uuidMap.length > 100_000) invalid();
  const uuidMap: Array<[string, string]> = (v.uuidMap as unknown[]).map((pair) => {
    if (!Array.isArray(pair) || pair.length !== 2 || !text(pair[0]) || !text(pair[1])) invalid();
    return [pair[0], pair[1]];
  });
  return {
    newSdkSessionId: v.newSdkSessionId as string,
    uuidMap,
    ...(v.initialContextTokens !== undefined ? { initialContextTokens: count(v.initialContextTokens, Number.MAX_SAFE_INTEGER) } : {}),
    ...(v.usedNativeForkAnchor === true ? { usedNativeForkAnchor: true } : {}),
  };
}

export function parseRemoteAgentCaps(value: unknown): RemoteAgentCaps {
  const v = record(value);
  const agents = Array.isArray(v.agents)
    ? v.agents.flatMap((item) => {
        const entry = item && typeof item === 'object' ? item as Record<string, unknown> : null;
        if (!entry || !(REMOTE_AGENT_KINDS as readonly unknown[]).includes(entry.kind)) return [];
        return [{ kind: entry.kind as RemoteAgentKind, available: entry.available === true }];
      })
    : [];
  const caps = {
    ...(v.deviceShareWorkspace === true ? { deviceShareWorkspace: true as const } : {}),
    ...(v.runtimeSelectionReceipt === true ? { runtimeSelectionReceipt: true as const } : {}),
    ...(v.companyTokenReporting === true ? { companyTokenReporting: true as const } : {}),
    version: count(v.version, 1_000),
    agents,
    maxRuns: count(v.maxRuns, 1_000),
    ...(typeof v.runCapacityAvailable === 'boolean' ? { runCapacityAvailable: v.runCapacityAvailable } : {}),
    uploadChunkBytes: count(v.uploadChunkBytes, REMOTE_AGENT_UPLOAD_CHUNK_BYTES),
    maxPayloadBytes: count(v.maxPayloadBytes, Number.MAX_SAFE_INTEGER),
    ...(v.virtualWorkspace === true ? { virtualWorkspace: true } : {}),
    ...(v.localApplication === true ? { localApplication: true } : {}),
    ...(v.nativeFork === true ? { nativeFork: true } : {}),
    ...(v.nativeHistoryTransfer === true ? { nativeHistoryTransfer: true } : {}),
    ...(v.nativeHistoryBackup === true ? { nativeHistoryBackup: true } : {}),
    ...(v.nativeHistoryClaudeAccountCheck === true ? { nativeHistoryClaudeAccountCheck: true as const } : {}),
    ...(v.imageRecovery === true ? { imageRecovery: true } : {}),
    ...(v.imageRecoveryRelay === true ? { imageRecoveryRelay: true } : {}),
    ...(v.sharedImageGeneration === true ? { sharedImageGeneration: true } : {}),
    ...(v.sharedBuiltinOpenAiImage === true ? { sharedBuiltinOpenAiImage: true as const } : {}),
    ...(v.text === true ? { text: true } : {}),
    ...(v.decisions === true ? { decisions: true } : {}),
    ...(v.utilityText === true ? { utilityText: true as const } : {}),
    ...(v.pluginEngines === true ? { pluginEngines: true as const } : {}),
    ...(v.pluginEngineLocalApplication === true ? { pluginEngineLocalApplication: true as const } : {}),
    ...(v.pluginEngineHostedSkills === true ? { pluginEngineHostedSkills: true as const } : {}),
    ...(v.pluginEngineSkillPolicy === true ? { pluginEngineSkillPolicy: true as const } : {}),
    ...(v.pluginEngineGroupAssigned === true ? { pluginEngineGroupAssigned: true as const } : {}),
    ...(v.guestRelay === true ? { guestRelay: true } : {}),
    ...(v.directGuestExecution === true ? { directGuestExecution: true } : {}),
    ...(v.directGuestStandby === true ? { directGuestStandby: true as const } : {}),
    ...(v.linkedShareExecutor === true ? { linkedShareExecutor: true as const } : {}),
    ...(v.groupContinuity === true ? { groupContinuity: true as const } : {}),
    ...(v.relayModelAccess === true ? { relayModelAccess: true } : {}),
    ...(v.reshareConsent === true ? { reshareConsent: true } : {}),
    ...(v.reshareBatch === true ? { reshareBatch: true } : {}),
    ...(Number.isSafeInteger(v.idleReclaimMinutes) && (v.idleReclaimMinutes as number) >= 0
      && (v.idleReclaimMinutes as number) <= REMOTE_AGENT_IDLE_RECLAIM_MAX_MINUTES
      ? { idleReclaimMinutes: v.idleReclaimMinutes as number } : {}),
    ...(v.subscriptionFastPolicy === true ? { subscriptionFastPolicy: true as const } : {}),
    ...(v.subscriptionFastPolicyCache === true ? { subscriptionFastPolicyCache: true as const } : {}),
    ...parseManagedSkillCaps(v.managedSkills),
    ...parsePersonalFileCacheCaps(v.personalFileCache),
    ...parsePersonalFileDeltaCacheCaps(v.personalFileDeltaCache),
  };
  if (caps.version < 1 || caps.maxRuns < 1 || caps.uploadChunkBytes < 1) invalid();
  return caps;
}

export function parseRemoteAgentReadResult(value: unknown): RemoteAgentReadResult {
  const v = record(value);
  const result: RemoteAgentReadResult = { cursor: count(v.cursor, Number.MAX_SAFE_INTEGER) };
  if (v.from !== undefined) {
    result.from = count(v.from, Number.MAX_SAFE_INTEGER);
    if (result.from > result.cursor) invalid();
  }
  if (v.data !== undefined) result.data = base64(v.data, READ_RESULT_ACCEPT_BYTES);
  if (v.done !== undefined) {
    if (v.done !== true) invalid();
    result.done = true;
  }
  return result;
}

export function parseRemoteAgentPollResult(value: unknown): RemoteAgentPollResult {
  const v = record(value);
  if (!Array.isArray(v.runs) || v.runs.length > REMOTE_AGENT_MAX_POLL_RUNS) invalid();
  return {
    runs: v.runs.map((item) => {
      const entry = record(item);
      return {
        runId: id(entry.runId),
        ...parseRemoteAgentReadResult(entry),
        ...(entry.missing === true ? { missing: true as const } : {}),
      };
    }),
  };
}

export function parseRemoteAgentGroupCooling(value: unknown): RemoteAgentGroupCooling | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { model, resetAtMs } = value as Record<string, unknown>;
  if (typeof model !== 'string' || !model.trim() || model.length > 512 || /[\p{C}\p{Zl}\p{Zp}]/u.test(model)) return undefined;
  if (typeof resetAtMs !== 'number' || !Number.isSafeInteger(resetAtMs) || resetAtMs <= 0 || resetAtMs > 8.64e15) return undefined;
  return { model: model.trim(), resetAtMs };
}

function errorInfo(value: unknown, callResult = false): RemoteAgentErrorInfo {
  const v = record(value);
  const providerGroupCooling = v.code === 'REMOTE_AGENT_MODEL_UNAVAILABLE'
    ? parseRemoteAgentGroupCooling(v.providerGroupCooling)
    : undefined;
  return {
    code: typeof v.code === 'string' ? v.code.slice(0, 128) : 'INTERNAL',
    message: typeof v.message === 'string' ? v.message.slice(0, MAX_MESSAGE) : '',
    ...(providerGroupCooling && { providerGroupCooling }),
    ...(typeof v.name === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(v.name) ? { name: v.name } : {}),
    ...(callResult && v.code === 'TURN_DISPATCH_REJECTED' && v.dispatchDiagnostic === 'acp-image-prompt-too-large'
      ? { dispatchDiagnostic: v.dispatchDiagnostic } : {}),
  };
}

function headerList(value: unknown): Array<[string, string]> {
  if (!Array.isArray(value) || value.length > MAX_HEADERS) invalid();
  return value.map((entry) => {
    if (!Array.isArray(entry) || entry.length !== 2) invalid();
    const [name, headerValue] = entry as unknown[];
    if (typeof name !== 'string' || !HEADER_NAME.test(name)) invalid();
    if (typeof headerValue !== 'string' || headerValue.length > MAX_HEADER_VALUE || /[\r\n\0]/.test(headerValue)) invalid();
    return [name, headerValue] as [string, string];
  });
}

function reverseRequest(value: unknown): RemoteAgentReverseRequest {
  const v = record(value);
  switch (v.type) {
    case 'model-access':
      if (v.model !== undefined && (typeof v.model !== 'string' || !v.model || v.model.length > 512)) invalid();
      return { type: 'model-access', ...(typeof v.model === 'string' ? { model: v.model } : {}) };
    case 'interaction':
      return { type: 'interaction', request: v.request };
    case 'http': {
      if (typeof v.method !== 'string' || !/^[A-Z]{3,7}$/.test(v.method)) invalid();
      if (typeof v.path !== 'string' || !v.path.startsWith('/') || v.path.length > MAX_PATH || /[\s\0]/.test(v.path)) invalid();
      return {
        type: 'http',
        method: v.method,
        path: v.path,
        headers: headerList(v.headers),
        ...(v.body !== undefined ? { body: base64(v.body, REMOTE_AGENT_MAX_PAYLOAD_BYTES) } : {}),
      };
    }
    case 'callback':
      return {
        type: 'callback',
        name: oneOf(v.name, REMOTE_AGENT_CALLBACKS),
        args: Array.isArray(v.args) ? v.args : [],
      };
    default:
      invalid();
  }
}

export function parseRemoteAgentStreamItem(line: string): RemoteAgentStreamItem | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    invalid();
  }
  const v = record(parsed);
  switch (v.t) {
    case 'started':
      return { t: 'started', handle: record(v.handle) };
    case 'start-failed':
      return { t: 'start-failed', error: errorInfo(v.error) };
    case 'event':
      return { t: 'event', event: v.event };
    case 'state':
      return { t: 'state', state: record(v.state) };
    case 'result':
      return v.ok === true
        ? { t: 'result', callId: id(v.callId), ok: true, ...(v.value !== undefined ? { value: v.value } : {}) }
        : { t: 'result', callId: id(v.callId), ok: false, error: errorInfo(v.error, true) };
    case 'request':
      return { t: 'request', requestId: id(v.requestId), request: reverseRequest(v.request) };
    case 'cancel':
      return { t: 'cancel', requestId: id(v.requestId) };
    case 'ws': {
      if (typeof v.connId !== 'string' || !CONN_ID.test(v.connId)) invalid();
      const kind = oneOf(v.kind, ['open', 'message', 'close'] as const);
      return {
        t: 'ws',
        connId: v.connId,
        kind,
        ...(typeof v.path === 'string' && v.path.length <= MAX_PATH ? { path: v.path } : {}),
        ...(typeof v.data === 'string' ? { data: v.data } : {}),
      };
    }
    case 'closed':
      return {
        t: 'closed',
        reason: typeof v.reason === 'string' ? v.reason.slice(0, 128) : 'unknown',
        ...(v.error !== undefined ? { error: errorInfo(v.error) } : {}),
        ...(v.idleReclaimed === true ? { idleReclaimed: true as const } : {}),
      };
    default:
      return null;
  }
}

export function parseRemoteAgentReply(value: unknown): RemoteAgentReply {
  const v = record(value);
  switch (v.type) {
    case 'interaction':
      return { type: 'interaction', result: v.result };
    case 'http': {
      const status = count(v.status, 599);
      if (status < 100) invalid();
      return {
        type: 'http',
        status,
        headers: headerList(v.headers),
        ...(v.body !== undefined ? { body: base64(v.body, REMOTE_AGENT_MAX_PAYLOAD_BYTES) } : {}),
      };
    }
    case 'callback':
      return { type: 'callback', ...(v.value !== undefined ? { value: v.value } : {}) };
    case 'error':
      return { type: 'error', error: errorInfo(v.error) };
    default:
      invalid();
  }
}

export function remoteAgentErrorCode(message: string | undefined): RemoteAgentErrorCode | null {
  const code = /\[(REMOTE_AGENT_[A-Z_]+)\]/.exec(message ?? '')?.[1];
  return code && (REMOTE_AGENT_ERROR_CODES as readonly string[]).includes(code)
    ? (code as RemoteAgentErrorCode)
    : null;
}

/**
 * 协同远端 Worker(同账号)：Lead 与团队留在发起电脑(控制端)，单个 Worker 的任务、目录、
 * 命令与文件都在运行设备(被控端)上；Agent 可在独立选定的供应商电脑运行。运行设备上的
 * Worker 带「来自哪台电脑的协同」标记；派活、停止与自动回报复用现有会话通道：
 *
 *  - `caps`：能力探测。老版本没有该 channel → CHANNEL_NOT_ALLOWED，控制端据此提示更新，
 *    不回退到普通建任务(普通任务没有防嵌套与来源标记)。
 *  - `models`：从运行设备的视角查询可用 Agent 位置和模型目录，需协商 agentDevice 能力。
 *  - `open`：按控制端给定的 sessionId 新建 Worker 任务，幂等(同一控制端重复 open 返回同一任务)。
 *    来源电脑身份取 server 盖章的 src，不采信载荷自报。
 *  - `release`：通知运行设备这个 Worker 已结束协同，任务与文件保留。幂等。
 *  - `bridge`：运行设备向 Lead 转发四个既有 Worker 工具；只允许绑定的 Worker/active team。
 */
export const ORCA_REMOTE_WORKER_CAPS_CHANNEL = 'maker:orca:remote-worker:caps';
export const ORCA_REMOTE_WORKER_MODELS_CHANNEL = 'maker:orca:remote-worker:models';
export const ORCA_REMOTE_WORKER_OPEN_CHANNEL = 'maker:orca:remote-worker:open';
export const ORCA_REMOTE_WORKER_ARCHIVE_CHANNEL = 'maker:orca:remote-worker:archive';
export const ORCA_REMOTE_WORKER_RELEASE_CHANNEL = 'maker:orca:remote-worker:release';
/** Execution device → owning Lead. Never exposed to shared-task guests. */
export const ORCA_REMOTE_WORKER_BRIDGE_CHANNEL = 'maker:orca:remote-worker:bridge';
export const ORCA_REMOTE_WORKER_VERSION = 1;

/**
 * Lead 所在电脑的只读查询：哪些同账号电脑可以被选为运行设备。控制端(远程控制这台
 * Lead 电脑的手机或另一台桌面)经设备互联读取，结果以 Lead 所在电脑的视角为准。
 * 老版本没有该 channel → CHANNEL_NOT_ALLOWED，控制端按「不支持远端 Worker」隐藏入口。
 */
export const ORCA_EXECUTION_DEVICES_CHANNEL = 'maker:orca:execution-devices';

export interface OrcaExecutionDeviceView {
  deviceId: string;
  name: string;
  platform: string | null;
  /** false = 那台电脑版本过旧，不支持协同远端 Worker(显示为需要更新)。 */
  supported: boolean;
  /** The Lead and execution host support an independent remote Agent location. */
  supportsAgentDevice?: boolean;
  supportsModelGroup?: boolean;
  /** The execution host supports binding a remote Worker to one of its local companions. */
  supportsCompanionWorker?: boolean;
}

/** 运行设备上 open 可能要准备工作目录并启动 Agent，给足执行与回程余量。 */
export const ORCA_REMOTE_WORKER_OPEN_TIMEOUT_MS = 60_000;

export const ORCA_REMOTE_WORKER_AGENT_KINDS = ['claude-code', 'codex', 'pi', 'acp'] as const;
export type OrcaRemoteWorkerAgentKind = (typeof ORCA_REMOTE_WORKER_AGENT_KINDS)[number];

/** Optional display-only metadata on an opted-in active-sessions-v2 row. */
export interface OrcaRemoteWorkerModelIdentity {
  agentKind: OrcaRemoteWorkerAgentKind;
  model: string;
  effort: string | null;
  providerId?: string;
  modelGroupRouteName?: string;
  agentDeviceId?: string;
}

export function readOrcaWorkerModelIdentity(value: unknown): OrcaRemoteWorkerModelIdentity | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  const agentKind = ORCA_REMOTE_WORKER_AGENT_KINDS.find(kind => kind === row.agentKind);
  if (!agentKind || typeof row.model !== 'string' || !(row.effort === null || typeof row.effort === 'string')) return undefined;
  const nonempty = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
  return {
    agentKind, model: row.model, effort: row.effort,
    ...(nonempty(row.providerId) ? { providerId: row.providerId } : {}),
    ...(nonempty(row.modelGroupRouteName) ? { modelGroupRouteName: row.modelGroupRouteName } : {}),
    ...(nonempty(row.agentDeviceId) ? { agentDeviceId: row.agentDeviceId } : {}),
  };
}

/** Bound the existing poll's display projection; no new channel or polling round. */
export function orcaWorkerModelSessionIds(options: unknown): string[] {
  if (!options || typeof options !== 'object') return [];
  const value = options as { summary?: unknown; snapshotVersion?: unknown; orcaWorkerModelSessionIds?: unknown };
  if (value.summary !== true || value.snapshotVersion !== 2 || !Array.isArray(value.orcaWorkerModelSessionIds)) return [];
  return [...new Set(value.orcaWorkerModelSessionIds.slice(0, 200).filter(
    (id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 128,
  ))];
}


export const ORCA_REMOTE_WORKER_PERMISSION_MODES = ['auto', 'bypassPermissions'] as const;
export type OrcaRemoteWorkerPermissionMode =
  (typeof ORCA_REMOTE_WORKER_PERMISSION_MODES)[number];

export interface OrcaRemoteWorkerCaps {
  version: number;
  workerBridge?: true;
  agentDevice?: boolean;
  modelGroup?: true;
  pluginEngines?: true;
  companionWorker?: true;
}

export interface OrcaRemoteWorkerCompanionSummary {
  id: string;
  name: string;
  avatar?: string | null;
  avatarColor?: string | null;
}

export const ORCA_REMOTE_WORKER_BRIDGE_TOOLS = ['send_to_lead', 'read_lead_history', 'read_lead', 'lead_status'] as const;
export interface OrcaRemoteWorkerBridgeRequest {
  sessionId: string;
  leadSessionId: string;
  tool: (typeof ORCA_REMOTE_WORKER_BRIDGE_TOOLS)[number];
  args: Record<string, unknown>;
  /** Host-captured inputs consumed by the reporting turn; absent on older peers. */
  reportedInputClientIds?: string[];
  senderMessageClientId?: string;
}

export function parseOrcaRemoteWorkerBridgeRequest(raw: unknown): OrcaRemoteWorkerBridgeRequest {
  if (!isRecord(raw) || !isOrcaRemoteWorkerSessionId(raw.sessionId)
    || !isOrcaRemoteWorkerSessionId(raw.leadSessionId)
    || !ORCA_REMOTE_WORKER_BRIDGE_TOOLS.includes(raw.tool as OrcaRemoteWorkerBridgeRequest['tool'])
    || !isRecord(raw.args)
    || (raw.reportedInputClientIds !== undefined
      && (!Array.isArray(raw.reportedInputClientIds)
        || raw.reportedInputClientIds.length > 64
        || !raw.reportedInputClientIds.every(isOrcaRemoteWorkerSessionId)))) {
    throw new Error('[INVALID_PARAMS] invalid remote worker bridge request');
  }
  return { sessionId: raw.sessionId, leadSessionId: raw.leadSessionId,
    tool: raw.tool as OrcaRemoteWorkerBridgeRequest['tool'], args: raw.args,
    ...(raw.reportedInputClientIds !== undefined
      ? { reportedInputClientIds: [...new Set(raw.reportedInputClientIds as string[])] }
      : {}),
    ...(raw.tool === 'send_to_lead' && isOrcaRemoteWorkerSessionId(raw.senderMessageClientId)
      ? { senderMessageClientId: raw.senderMessageClientId }
      : {}),
  };
}

export interface OrcaRemoteWorkerModelsRequest {
  agent?: OrcaRemoteWorkerAgentKind;
  /** Omitted/null means the execution computer, never the Lead’s Agent. */
  agentDeviceId?: string | null;
}

export interface OrcaRemoteWorkerModelsResult {
  agentDeviceId?: string | null;
  /** The execution computer publishes changes to its local built-in model catalog. */
  modelCatalogInvalidations?: true;
  /** All catalog changes reach this controller on its currently accepted background link. */
  backgroundCatalogInvalidations?: true;
  locations?: Array<{ agentDeviceId: string; name: string }>;
  codex?: OrcaRemoteWorkerModel[];
  claude_code?: OrcaRemoteWorkerModel[];
  pi?: OrcaRemoteWorkerModel[];
  /** A failed plugin catalog read is not a successful empty catalog. */
  pluginEngineCatalogUnavailable?: true;
  /** Plugin engines offered on the execution computer (or selected provider location). */
  pluginEngines?: Array<{
    providerId: string;
    name: string;
    available: boolean;
    message?: string;
    models: Array<{ id: string; label: string; efforts?: string[] }>;
  }>;
  /** User-authored custom smart routes on the execution computer (append-only; omitted by older hosts). */
  customRoutes?: Array<{
    id: string;
    name: string;
    note?: string;
    models: string[];
    strategy: string;
    effort?: string;
    sources: number;
    available?: boolean;
  }>;
  /** Merged provider routes on the execution computer (append-only; omitted by older hosts). */
  mergedProviderRoutes?: Array<{
    id: string;
    name: string;
    parentName: string;
    strategy: string;
    sources: number;
  }>;
  /** Legacy flat model-groups summary (append-only; omitted by older hosts). */
  modelGroups?: Array<{
    id: string;
    name: string;
    kind?: 'custom' | 'merged_provider';
    note?: string;
    models?: string[];
    effort?: string;
    parentName?: string;
    strategy: string;
    sources: number;
    available?: boolean;
  }>;
}

export interface OrcaRemoteWorkerModel {
  id: string;
  label: string;
  providers?: Array<{ id: string; name: string }>;
  defaultProviderId?: string | null;
}

export interface OrcaRemoteWorkerOpenRequest {
  /** 控制端生成的运行设备任务 id；同一 id 重复 open 幂等。 */
  sessionId: string;
  agentKind: OrcaRemoteWorkerAgentKind;
  /** 可选：运行设备上要以伙伴身份上岗的本机伙伴 id。 */
  botId?: string;
  /** 为 true 且携带 botId、未显式覆写模型时，由运行设备按该伙伴自己的默认模型与引擎启动。 */
  useCompanionModelDefaults?: boolean;
  /** 缺省 = 运行设备的默认模型与来源。 */
  model?: string;
  modelGroup?: string;
  providerId?: string;
  /** Agent location relative to the execution computer; absent/null is local there. */
  agentDeviceId?: string | null;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
  permissionMode: OrcaRemoteWorkerPermissionMode;
  /** 运行设备上的绝对目录；缺省 = 运行设备按自身设置分配任务目录。 */
  workingDir?: string;
  title: string;
  lead: {
    leadSessionId: string;
    leadTitle: string;
    workerLabel: string;
  };
}

export interface OrcaRemoteWorkerOpenResult {
  sessionId: string;
  workingDir: string;
  model: string;
  agentKind: OrcaRemoteWorkerAgentKind;
  /** 运行设备实际保存的档位；空字符串 = 不使用档位，缺省 = 旧设备未返回。 */
  effort?: string;
  /** 运行设备实际保存的 Fast 状态；缺省 = 旧设备未返回。 */
  fastMode?: boolean | 'ultrafast';
  agentDeviceId?: string | null;
  providerId?: string | null;
  /** 运行设备已绑定的伙伴身份快照（仅伙伴 Worker 返回）。 */
  companion?: OrcaRemoteWorkerCompanionSummary;
}

export interface OrcaRemoteWorkerReleaseRequest {
  sessionId: string;
}

const SAFE_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_TEXT = 200;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function optString(value: unknown, max = MAX_TEXT): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error('[INVALID_PARAMS] expected string');
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length > max) throw new Error('[INVALID_PARAMS] value too long');
  return trimmed;
}

function requiredString(value: unknown, field: string, max = MAX_TEXT): string {
  const parsed = optString(value, max);
  if (!parsed) throw new Error(`[INVALID_PARAMS] ${field} is required`);
  return parsed;
}

function parseAgentDeviceId(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || !SAFE_ID.test(value.trim())) {
    throw new Error('[INVALID_PARAMS] agentDeviceId must be a device or shared provider id');
  }
  return value.trim();
}

export function parseOrcaRemoteWorkerModelsRequest(raw: unknown): OrcaRemoteWorkerModelsRequest {
  if (!isRecord(raw)) throw new Error('[INVALID_PARAMS] models request must be an object');
  if (raw.agent !== undefined && !ORCA_REMOTE_WORKER_AGENT_KINDS.includes(raw.agent as OrcaRemoteWorkerAgentKind)) {
    throw new Error('[INVALID_PARAMS] invalid Agent kind');
  }
  return {
    ...(raw.agent !== undefined ? { agent: raw.agent as OrcaRemoteWorkerAgentKind } : {}),
    ...(raw.agentDeviceId !== undefined ? { agentDeviceId: parseAgentDeviceId(raw.agentDeviceId) } : {}),
  };
}

export function isOrcaRemoteWorkerSessionId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_ID.test(value);
}

/** 运行设备侧权威校验：不认识的字段丢弃，类型不符一律 INVALID_PARAMS。 */
export function parseOrcaRemoteWorkerOpenRequest(raw: unknown): OrcaRemoteWorkerOpenRequest {
  if (!isRecord(raw)) throw new Error('[INVALID_PARAMS] open request must be an object');
  if (!isOrcaRemoteWorkerSessionId(raw.sessionId)) {
    throw new Error('[INVALID_PARAMS] sessionId must be a safe id');
  }
  const agentKind = raw.agentKind;
  if (!ORCA_REMOTE_WORKER_AGENT_KINDS.includes(agentKind as OrcaRemoteWorkerAgentKind)) {
    throw new Error('[INVALID_PARAMS] invalid agentKind');
  }
  const permissionMode = raw.permissionMode;
  if (!ORCA_REMOTE_WORKER_PERMISSION_MODES.includes(permissionMode as OrcaRemoteWorkerPermissionMode)) {
    throw new Error('[INVALID_PARAMS] invalid permissionMode');
  }
  if (raw.fastMode !== undefined && (typeof raw.fastMode !== 'boolean' && raw.fastMode !== 'ultrafast')) {
    throw new Error('[INVALID_PARAMS] fastMode must be boolean');
  }
  if (!isRecord(raw.lead)) throw new Error('[INVALID_PARAMS] lead is required');
  const leadSessionId = raw.lead.leadSessionId;
  if (!isOrcaRemoteWorkerSessionId(leadSessionId)) {
    throw new Error('[INVALID_PARAMS] lead.leadSessionId must be a safe id');
  }
  const workingDir = optString(raw.workingDir, 4096);
  if (workingDir && /[\r\n\0]/.test(workingDir)) {
    throw new Error('[INVALID_PARAMS] workingDir contains control characters');
  }
  const model = optString(raw.model);
  const modelGroup = raw.modelGroup === undefined ? undefined : requiredString(raw.modelGroup, 'modelGroup', 64);
  const providerId = optString(raw.providerId);
  if (agentKind === 'acp' && !modelGroup && (!providerId || !providerId.startsWith('acp-plugin:') || providerId.length <= 'acp-plugin:'.length)) {
    throw new Error('[INVALID_PARAMS] plugin engine remote worker requires providerId acp-plugin:<plugin>:<harness>');
  }
  const effort = optString(raw.effort, 32);
  let botId: string | undefined;
  if (raw.botId !== undefined) {
    if (!isOrcaRemoteWorkerSessionId(raw.botId)) {
      throw new Error('[INVALID_PARAMS] botId must be a safe id');
    }
    botId = raw.botId;
  }
  if (raw.useCompanionModelDefaults !== undefined && typeof raw.useCompanionModelDefaults !== 'boolean') {
    throw new Error('[INVALID_PARAMS] useCompanionModelDefaults must be boolean');
  }
  return {
    sessionId: raw.sessionId,
    agentKind: agentKind as OrcaRemoteWorkerAgentKind,
    ...(botId ? { botId } : {}),
    ...(botId && raw.useCompanionModelDefaults === true ? { useCompanionModelDefaults: true } : {}),
    ...(model ? { model } : {}),
    ...(modelGroup ? { modelGroup } : {}),
    ...(providerId ? { providerId } : {}),
    ...(raw.agentDeviceId !== undefined ? { agentDeviceId: parseAgentDeviceId(raw.agentDeviceId) } : {}),
    ...(effort ? { effort } : {}),
    ...((typeof raw.fastMode === 'boolean' || raw.fastMode === 'ultrafast') ? { fastMode: raw.fastMode } : {}),
    permissionMode: permissionMode as OrcaRemoteWorkerPermissionMode,
    ...(workingDir ? { workingDir } : {}),
    title: requiredString(raw.title, 'title'),
    lead: {
      leadSessionId,
      leadTitle: optString(raw.lead.leadTitle) ?? '',
      workerLabel: requiredString(raw.lead.workerLabel, 'lead.workerLabel', 32),
    },
  };
}

/** The first archive call discovers the target; only a matching confirmation may stop a remote run. */
export type OrcaArchiveTarget = { deviceId: string; runId: string } | { deviceId: null; runId: string | null };

export function parseOrcaArchiveTarget(value: unknown): OrcaArchiveTarget {
  if (isRecord(value) && value.deviceId === null && (value.runId === null || isOrcaRemoteWorkerSessionId(value.runId))) {
    return { deviceId: null, runId: value.runId };
  }
  if (!isRecord(value) || !isOrcaRemoteWorkerSessionId(value.deviceId) || !isOrcaRemoteWorkerSessionId(value.runId)) {
    throw new Error('[INVALID_PARAMS] invalid Worker archive target');
  }
  return { deviceId: value.deviceId, runId: value.runId };
}

export function parseOrcaRemoteWorkerReleaseRequest(raw: unknown): OrcaRemoteWorkerReleaseRequest {
  if (!isRecord(raw) || !isOrcaRemoteWorkerSessionId(raw.sessionId)) {
    throw new Error('[INVALID_PARAMS] sessionId must be a safe id');
  }
  return { sessionId: raw.sessionId };
}

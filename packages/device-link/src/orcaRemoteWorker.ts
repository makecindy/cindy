export const ORCA_REMOTE_WORKER_CAPS_CHANNEL = 'maker:orca:remote-worker:caps';
export const ORCA_REMOTE_WORKER_MODELS_CHANNEL = 'maker:orca:remote-worker:models';
export const ORCA_REMOTE_WORKER_OPEN_CHANNEL = 'maker:orca:remote-worker:open';
export const ORCA_REMOTE_WORKER_WORKTREE_CHANNEL = 'maker:orca:remote-worker:worktree:v1';
export const ORCA_REMOTE_WORKER_ARCHIVE_CHANNEL = 'maker:orca:remote-worker:archive';
export const ORCA_REMOTE_WORKER_RELEASE_CHANNEL = 'maker:orca:remote-worker:release';
export const ORCA_REMOTE_WORKER_BRIDGE_CHANNEL = 'maker:orca:remote-worker:bridge';
export const ORCA_REMOTE_WORKER_VERSION = 1;

export const ORCA_EXECUTION_DEVICES_CHANNEL = 'maker:orca:execution-devices';

export interface OrcaExecutionDeviceView {
  deviceId: string;
  name: string;
  platform: string | null;
  supported: boolean;
  supportsAgentDevice?: boolean;
  supportsModelGroup?: boolean;
  supportsCompanionWorker?: boolean;
}

export const ORCA_REMOTE_WORKER_OPEN_TIMEOUT_MS = 60_000;

export const ORCA_REMOTE_WORKER_AGENT_KINDS = ['claude-code', 'codex', 'pi', 'acp'] as const;
export type OrcaRemoteWorkerAgentKind = (typeof ORCA_REMOTE_WORKER_AGENT_KINDS)[number];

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
  archiveReasons?: true;
  ownedWorktree?: 1;
  agentDevice?: boolean;
  modelCatalogSnapshot?: true;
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
  snapshotOnly?: true;
  omitLocations?: true;
  agent?: OrcaRemoteWorkerAgentKind;
  agentDeviceId?: string | null;
}

export interface OrcaRemoteWorkerModelsResult {
  agentDeviceId?: string | null;
  modelCatalogInvalidations?: true;
  backgroundCatalogInvalidations?: true;
  locations?: Array<{ agentDeviceId: string; name: string }>;
  codex?: OrcaRemoteWorkerModel[];
  claude_code?: OrcaRemoteWorkerModel[];
  pi?: OrcaRemoteWorkerModel[];
  pluginEngineCatalogUnavailable?: true;
  pluginEngines?: Array<{
    providerId: string;
    name: string;
    available: boolean;
    message?: string;
    models: Array<{ id: string; label: string; efforts?: string[] }>;
  }>;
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
  mergedProviderRoutes?: Array<{
    id: string;
    name: string;
    parentName: string;
    strategy: string;
    sources: number;
  }>;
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

export function workerCatalogShareId(location: unknown): string | undefined {
  if (!isRecord(location) || typeof location.agentDeviceId !== 'string') return;
  const id = location.agentDeviceId.trim();
  return id.startsWith('share:') ? id.slice('share:'.length) : undefined;
}

export function workerCatalogReferencesShare(result: unknown): boolean {
  return !!workerCatalogShareId(result) || (isRecord(result) && Array.isArray(result.locations)
    && result.locations.some(location => !!workerCatalogShareId(location)));
}

export function projectDaemonWorkerCatalog(request: unknown, result?: unknown): unknown {
  if (workerCatalogShareId(request) || workerCatalogShareId(result)) {
    throw new Error('[UNSUPPORTED_CAPABILITY] Shared Worker model discovery requires a direct connection');
  }
  if (!isRecord(result) || !Array.isArray(result.locations)) return result;
  return { ...result, locations: result.locations.filter(location => !workerCatalogShareId(location)) };
}

export interface OrcaRemoteWorkerModel {
  id: string;
  label: string;
  providers?: Array<{ id: string; name: string }>;
  defaultProviderId?: string | null;
}

export interface OrcaRemoteWorkerOpenRequest {
  sessionId: string;
  agentKind: OrcaRemoteWorkerAgentKind;
  botId?: string;
  useCompanionModelDefaults?: boolean;
  model?: string;
  modelGroup?: string;
  providerId?: string;
  agentDeviceId?: string | null;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
  fastModeCarried?: true;
  permissionMode: OrcaRemoteWorkerPermissionMode;
  workingDir?: string;
  title: string;
  hidden?: boolean;
  lead: {
    leadSessionId: string;
    leadTitle: string;
    workerLabel: string;
    routeTaskEffort?: string | null;
  };
}

export interface OrcaRemoteWorkerOpenResult {
  sessionId: string;
  workingDir: string;
  model: string;
  agentKind: OrcaRemoteWorkerAgentKind;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
  agentDeviceId?: string | null;
  providerId?: string | null;
  companion?: OrcaRemoteWorkerCompanionSummary;
}

export interface OrcaRemoteWorkerWorktreeIdentity {
  sessionId: string;
  leadSessionId: string;
  teamId: string;
  workerId: string;
}

export type OrcaRemoteWorkerWorktreeRequest =
  | (OrcaRemoteWorkerWorktreeIdentity & OrcaRemoteWorkerOpenRequest & {
      action: 'open';
      workingDir: string;
      sourceRef?: string;
    })
  | (OrcaRemoteWorkerWorktreeIdentity & { action: 'status' | 'archive' | 'abandon' });

export type OrcaRemoteWorkerWorktreeResult = OrcaRemoteWorkerWorktreeIdentity & (
  | { state: 'missing' | 'archived' }
  | { state: 'abandoned'; creationFailure?: string; retainedWorktreePath?: string | null }
  | { state: 'pending'; reason?: 'checkout-identity-unconfirmed' }
  | { state: 'ready'; worker: OrcaRemoteWorkerOpenResult; branch: string; generation: string }
);

export function parseOrcaRemoteWorkerWorktreeRequest(raw: unknown): OrcaRemoteWorkerWorktreeRequest {
  if (!isRecord(raw)) throw new Error('[INVALID_PARAMS] Worker worktree request must be an object');
  const { action, sessionId, leadSessionId, teamId, workerId } = raw;
  if (!isOrcaRemoteWorkerSessionId(sessionId) || !isOrcaRemoteWorkerSessionId(leadSessionId)
    || !isOrcaRemoteWorkerSessionId(teamId) || !isOrcaRemoteWorkerSessionId(workerId)) {
    throw new Error('[INVALID_PARAMS] invalid Worker worktree identity');
  }
  const identity = { sessionId, leadSessionId, teamId, workerId };
  if (action === 'status' || action === 'archive' || action === 'abandon') {
    if (Object.keys(raw).some(key => key !== 'action' && !Object.hasOwn(identity, key))) {
      throw new Error('[INVALID_PARAMS] unexpected Worker worktree field');
    }
    return { ...identity, action };
  }
  if (action !== 'open') throw new Error('[INVALID_PARAMS] unknown Worker worktree action');
  const open = parseOrcaRemoteWorkerOpenRequest(raw);
  if (Object.keys(raw).some(key => !Object.hasOwn(open, key) && !Object.hasOwn(identity, key)
    && key !== 'action' && key !== 'sourceRef')) {
    throw new Error('[INVALID_PARAMS] unexpected Worker worktree field');
  }
  if (!open.workingDir || open.lead.leadSessionId !== leadSessionId || open.agentDeviceId) {
    throw new Error('[INVALID_PARAMS] Worker worktree requires a project and Agent on the execution computer');
  }
  const sourceRef = optString(raw.sourceRef, 512);
  if (sourceRef && (sourceRef.startsWith('-') || /[\0\r\n]/.test(sourceRef))) {
    throw new Error('[INVALID_PARAMS] invalid Worker worktree source');
  }
  return { ...open, ...identity, action, workingDir: open.workingDir, ...(sourceRef ? { sourceRef } : {}) };
}

export function isOrcaRemoteWorkerWorktreeStatus(raw: unknown): boolean {
  return isRecord(raw) && raw.action === 'status';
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

export function stripOrcaRemoteWorkerTrailingSpaces(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 0x20) end--;
  return value.slice(0, end);
}

export function normalizeOrcaRemoteWorkerWorkingDir(value: string): string {
  const trimmed = value.trim();
  if (!value.startsWith('/')) return trimmed;
  const trailingSpaces = value.slice(stripOrcaRemoteWorkerTrailingSpaces(value).length);
  return trimmed + trailingSpaces;
}

function parseWorkingDir(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error('[INVALID_PARAMS] expected string');
  const workingDir = normalizeOrcaRemoteWorkerWorkingDir(value);
  if (workingDir.trim().length === 0) return undefined;
  if (workingDir.length > 4096) throw new Error('[INVALID_PARAMS] value too long');
  return workingDir;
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
  if ((raw.snapshotOnly !== undefined && raw.snapshotOnly !== true)
    || (raw.omitLocations !== undefined && raw.omitLocations !== true)) {
    throw new Error('[INVALID_PARAMS] invalid model discovery options');
  }
  return {
    ...(raw.snapshotOnly === true ? { snapshotOnly: true } : {}),
    ...(raw.omitLocations === true ? { omitLocations: true } : {}),
    ...(raw.agent !== undefined ? { agent: raw.agent as OrcaRemoteWorkerAgentKind } : {}),
    ...(raw.agentDeviceId !== undefined ? { agentDeviceId: parseAgentDeviceId(raw.agentDeviceId) } : {}),
  };
}

export function isOrcaRemoteWorkerSessionId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_ID.test(value);
}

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
  const workingDir = parseWorkingDir(raw.workingDir);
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
  if (raw.hidden !== undefined && typeof raw.hidden !== 'boolean') {
    throw new Error('[INVALID_PARAMS] hidden must be boolean');
  }
  const rawRouteTaskEffort = raw.lead.routeTaskEffort;
  const routeTaskEffort = rawRouteTaskEffort === undefined || rawRouteTaskEffort === null
    || (typeof rawRouteTaskEffort === 'string' && rawRouteTaskEffort.length <= 32) ? rawRouteTaskEffort : '';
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
    ...(raw.fastModeCarried === true ? { fastModeCarried: true as const } : {}),
    permissionMode: permissionMode as OrcaRemoteWorkerPermissionMode,
    ...(workingDir ? { workingDir } : {}),
    title: requiredString(raw.title, 'title'),
    ...(raw.hidden === true ? { hidden: true } : {}),
    lead: {
      leadSessionId,
      leadTitle: optString(raw.lead.leadTitle) ?? '',
      workerLabel: requiredString(raw.lead.workerLabel, 'lead.workerLabel', 32),
      ...(modelGroup && routeTaskEffort !== undefined ? { routeTaskEffort } : {}),
    },
  };
}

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

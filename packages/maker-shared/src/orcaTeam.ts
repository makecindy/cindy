import { readOrcaWorkerModelIdentity, type OrcaRemoteWorkerAgentKind } from '@cindy/device-link/orca-remote-worker';

export const ORCA_PREDEFINED_WORKER_ROLES = ['reviewer', 'developer', 'tester'] as const;

export const ORCA_STARTER_TASK_WORKER_ROLES: readonly string[] = ['reviewer', 'tester'];

export function resolveOrcaWorkerRoleName(
  name: string,
  builtinDisplayName: (role: string) => string,
): string {
  const typed = name.trim();
  const lower = typed.toLowerCase();
  return (
    ORCA_PREDEFINED_WORKER_ROLES.find(
      (role) => role === lower || builtinDisplayName(role).trim().toLowerCase() === lower,
    ) ?? typed
  );
}

export function orcaWorkerTaskAfterRoleChange(
  current: string,
  previousDefault: string,
  nextDefault: string,
): string {
  return current.trim() === '' || current === previousDefault ? nextDefault : current;
}

export const ORCA_WORKER_ROLE_MAX_LENGTH = 32;

export const ORCA_WORKER_LABEL_MAX_LENGTH = 32;

const ORCA_WORKER_LABEL_PATTERN = /^[a-z0-9_-]+$/i;

export type OrcaWorkerAgentKind = 'claude-code' | 'codex' | 'pi';
export type OrcaWorkerPermissionMode = 'auto' | 'bypassPermissions';
export type OrcaWorkerStatus = 'idle' | 'running' | 'done' | 'error';

export const DEFAULT_ORCA_WORKER_AGENT: OrcaWorkerAgentKind = 'codex';
export const DEFAULT_ORCA_WORKER_EFFORT = 'high';
export const DEFAULT_ORCA_WORKER_MODELS: Readonly<Record<OrcaWorkerAgentKind, string>> = {
  codex: 'codex/gpt-5.5',
  'claude-code': 'claude-opus-4-7',
  pi: 'claude-sonnet-4-6',
};

export function normalizeOrcaWorkerLabel(
  value: string,
): { ok: true; value: string } | { ok: false; message: string } {
  const label = value.trim();
  if (!label) return { ok: false, message: 'label required' };
  if (label.length > ORCA_WORKER_LABEL_MAX_LENGTH) {
    return { ok: false, message: 'label must be 1-32 chars' };
  }
  if (!ORCA_WORKER_LABEL_PATTERN.test(label)) {
    return { ok: false, message: 'label may only contain letters, numbers, hyphens and underscores' };
  }
  return { ok: true, value: label.toLowerCase() };
}

export function normalizeOrcaWorkerRole(
  value: string,
): { ok: true; value: string } | { ok: false; message: string } {
  const role = value.trim();
  if (!role) return { ok: false, message: 'role required' };
  if (role.length > ORCA_WORKER_ROLE_MAX_LENGTH) {
    return { ok: false, message: 'role must be 1-32 chars' };
  }
  return { ok: true, value: role };
}

export function orcaWorkerSessionTitle(role: string, label: string): string {
  return role.trim().toLowerCase() === label.trim().toLowerCase()
    ? `Worker · ${role}`
    : `Worker · ${role} · ${label}`;
}

export function createWorkerLabel(role: string, existingLabels: readonly string[]): string {
  const base = trimHyphens(
    role
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-'),
  ).slice(0, 24) || 'worker';
  const existing = new Set(existingLabels.map((label) => label.toLowerCase()));
  if (!existing.has(base)) return base;

  for (let index = 2; index < 1000; index += 1) {
    const suffix = `-${index}`;
    const candidate = `${base.slice(0, 32 - suffix.length)}${suffix}`;
    if (!existing.has(candidate)) return candidate;
  }

  return `${base.slice(0, 27)}-${Date.now().toString(36).slice(-4)}`;
}

function trimHyphens(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === '-') start += 1;
  while (end > start && value[end - 1] === '-') end -= 1;
  return value.slice(start, end);
}

export function shouldShowWorkerLabel(role: string, label: string | null | undefined): label is string {
  return typeof label === 'string' && label.length > 0 && label !== role;
}

export function buildDraftWorkerInitialTask(
  initialTask: string | undefined,
  pendingLeadInput: string | undefined,
): string | undefined {
  const task = initialTask?.trim();
  if (!task) return undefined;

  const pending = pendingLeadInput?.trim();
  if (!pending) return task;

  return [
    task,
    '',
    'Pending Lead input:',
    'The Lead has not sent this input yet, so it is not available in Lead session history. Use it only as context for the Worker task above; do not treat it as a replacement task.',
    pending,
  ].join('\n');
}

export interface OrcaTeamWorker {
  workerId: string;
  sessionId: string;
  role: string;
  label: string | null;
  status: OrcaWorkerStatus;
  focused: boolean;
  bot?: { id: string; name: string };
  agentKind: OrcaRemoteWorkerAgentKind;
  providerId?: string;
  pluginEngineProviderId?: string;
  modelGroupRouteName?: string;
  model: string | null;
  effort: string | null;
  title: string | null;
  agentDeviceId?: string;
  executionDevice?: OrcaWorkerExecutionDevice;
}

export interface OrcaWorkerExecutionDevice {
  deviceId: string;
  remoteSessionId: string;
  deviceName: string | null;
  reachable: boolean | null;
  workingDir?: string;
}

function executionDevice(value: unknown): OrcaWorkerExecutionDevice | undefined {
  const row = record(value);
  const deviceId = text(row?.deviceId);
  const remoteSessionId = text(row?.remoteSessionId);
  if (!row || !deviceId || !remoteSessionId) return undefined;
  const workingDir = text(row.workingDir);
  return {
    deviceId,
    remoteSessionId,
    deviceName: text(row.deviceName),
    reachable: typeof row.reachable === 'boolean' ? row.reachable : null,
    ...(workingDir ? { workingDir } : {}),
  };
}

const remoteWorkerEfforts = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] as const;

export type OrcaRemoteWorkerDefault = {
  model: string;
  effort?: typeof remoteWorkerEfforts[number];
} & (
  | { agent: OrcaWorkerAgentKind; providerId?: never }
  | { agent: 'acp'; providerId: string }
);

export function parseRemoteWorkerDefault(value: unknown): OrcaRemoteWorkerDefault | undefined {
  const row = record(value);
  if (!row || Object.keys(row).some(key => !['agent', 'model', 'effort', 'providerId'].includes(key))) return;
  const { agent, model, providerId } = row;
  if (typeof model !== 'string' || !model || model !== model.trim() || model.length > 512 || /[\x00-\x1f\x7f]/.test(model)) return;
  const effort = remoteWorkerEfforts.find(item => item === row.effort);
  if (row.effort !== undefined && !effort) return;
  const choice = { model, ...(effort ? { effort } : {}) };
  if (agent === 'acp') {
    if (typeof providerId !== 'string' || providerId.length > 512 || !/^acp-plugin:[^\s:]+:[^\s]+$/.test(providerId)
      || effort === 'ultra' || effort === 'persistent') return;
    return { agent, providerId, ...choice };
  }
  if (providerId !== undefined || (agent !== 'codex' && agent !== 'claude-code' && agent !== 'pi')) return;
  return { agent, ...choice };
}

export interface OrcaCollaborationSettings {
  remoteWorkerModel?: OrcaRemoteWorkerDefault;
  workerSoftLimit: number;
  workerHardLimit: number;
  workerIdleReleaseMinutes: number;
}

export const DEFAULT_ORCA_COLLABORATION_SETTINGS: OrcaCollaborationSettings = {
  workerSoftLimit: 5,
  workerHardLimit: 8,
  workerIdleReleaseMinutes: 30,
};

export const DEFAULT_ORCA_WORKER_PERMISSION_MODE: OrcaWorkerPermissionMode = 'bypassPermissions';

export function isFullAccessLeadPermissionMode(leadPermissionMode: unknown): boolean {
  return leadPermissionMode === 'bypassPermissions';
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function agentKind(value: unknown): OrcaRemoteWorkerAgentKind {
  return value === 'codex' || value === 'pi' || value === 'acp' ? value : 'claude-code';
}

function workerStatus(value: unknown): OrcaWorkerStatus {
  return value === 'running' || value === 'done' || value === 'error' ? value : 'idle';
}

export function parseOrcaPermissionMode(value: unknown): OrcaWorkerPermissionMode | null {
  return value === 'auto' || value === 'bypassPermissions' ? value : null;
}

export function parseOrcaTeamWorkers(value: unknown): OrcaTeamWorker[] {
  if (!Array.isArray(value)) return [];
  const workers: OrcaTeamWorker[] = [];
  for (const item of value) {
    const row = record(item);
    const workerId = text(row?.id);
    const sessionId = text(row?.sessionId);
    if (!row || !workerId || !sessionId) continue;
    const session = record(row.session);
    const bot = record(row.bot);
    const botId = text(bot?.id);
    const botName = text(bot?.name);
    const model = readOrcaWorkerModelIdentity(row.modelIdentity) ?? session;
    const agent = agentKind(model?.agentKind);
    const providerId = text(model?.providerId);
    const modelGroupRouteName = text(model?.modelGroupRouteName);
    const agentDeviceId = text(model?.agentDeviceId);
    workers.push({
      workerId,
      sessionId,
      role: text(row.role) ?? 'developer',
      label: text(row.label),
      status: workerStatus(row.status),
      focused: row.focused === true,
      ...(botId && botName ? { bot: { id: botId, name: botName } } : {}),
      agentKind: agent,
      ...(providerId ? { providerId } : {}),
      ...(agent === 'acp' && providerId ? { pluginEngineProviderId: providerId } : {}),
      ...(modelGroupRouteName ? { modelGroupRouteName } : {}),
      model: text(model?.model),
      effort: text(model?.effort),
      title: text(session?.title),
      ...(agentDeviceId ? { agentDeviceId } : {}),
      ...(executionDevice(row.executionDevice)
        ? { executionDevice: executionDevice(row.executionDevice) }
        : {}),
    });
  }
  return workers;
}

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : fallback;
}

export function parseOrcaCollaborationSettings(value: unknown): OrcaCollaborationSettings {
  const row = record(value);
  if (!row) return DEFAULT_ORCA_COLLABORATION_SETTINGS;
  const defaults = DEFAULT_ORCA_COLLABORATION_SETTINGS;
  const remoteWorkerModel = parseRemoteWorkerDefault(row.remoteWorkerModel);
  return {
    ...(remoteWorkerModel ? { remoteWorkerModel } : {}),
    workerSoftLimit: positiveInt(row.workerSoftLimit, defaults.workerSoftLimit),
    workerHardLimit: positiveInt(row.workerHardLimit, defaults.workerHardLimit),
    workerIdleReleaseMinutes: positiveInt(row.workerIdleReleaseMinutes, defaults.workerIdleReleaseMinutes),
  };
}

export function readOrcaTeamLeadSessionId(value: unknown): string | null {
  return text(record(value)?.leadSessionId);
}

export function orcaWorkerSlotState(
  workers: readonly OrcaTeamWorker[],
  settings: Pick<OrcaCollaborationSettings, 'workerSoftLimit' | 'workerHardLimit'>,
): 'ok' | 'soft' | 'hard' {
  if (workers.length >= settings.workerHardLimit) return 'hard';
  if (workers.length >= settings.workerSoftLimit) return 'soft';
  return 'ok';
}

export function readOrcaCollabPolicy(
  value: unknown,
  workspaceKind: 'project' | 'dialogue',
): { enabled: boolean; unsupported: boolean } {
  const row = record(value);
  if (workspaceKind === 'dialogue' && row?.collabWorkspaceKind !== 'dialogue') {
    return { enabled: false, unsupported: true };
  }
  return { enabled: row?.effectiveEnabled === true, unsupported: false };
}

export interface OrcaLeadWorkerSessionLike {
  id: string;
  status: string;
  deviceLinkDeviceId?: string | null;
  canonicalDeviceId?: string | null;
  orcaRole?: string | null;
  orcaLeadSessionId?: string | null;
  orcaRemoteLead?: {
    leadDeviceId: string;
    leadSessionId: string;
    releasedAt?: number;
  } | null;
}

export interface OrcaBoundSessionRef {
  sessionId: string;
  deviceId: string | null;
}

export type OrcaRetainedWorkerProjection = readonly [
  leadSessionId: string,
  leadDeviceId: string | null,
  workers: readonly OrcaBoundSessionRef[],
];

export function normalizeOrcaDeviceId(
  deviceId: string | null | undefined,
  selfDeviceId?: string | null,
): string | null {
  if (!deviceId) return null;
  return selfDeviceId && deviceId === selfDeviceId ? null : deviceId;
}

export function orcaLeadSessionKey(
  sessionId: string,
  deviceId?: string | null,
  selfDeviceId?: string | null,
): string {
  const normalized = normalizeOrcaDeviceId(deviceId, selfDeviceId);
  return `${normalized ?? ''}\0${sessionId}`;
}

function appendUniqueWorkerRef(
  index: Map<string, OrcaBoundSessionRef[]>,
  leadKey: string,
  ref: OrcaBoundSessionRef,
): void {
  const list = index.get(leadKey);
  if (!list) {
    index.set(leadKey, [ref]);
    return;
  }
  if (!list.some((item) => item.sessionId === ref.sessionId && item.deviceId === ref.deviceId)) {
    list.push(ref);
  }
}

export function indexActiveOrcaWorkersByLead(
  sessions: Iterable<OrcaLeadWorkerSessionLike>,
  options?: {
    selfDeviceId?: string | null;
    retainedProjections?: Iterable<OrcaRetainedWorkerProjection>;
  },
): Map<string, OrcaBoundSessionRef[]> {
  const selfDeviceId = options?.selfDeviceId ?? null;
  const index = new Map<string, OrcaBoundSessionRef[]>();
  for (const session of sessions) {
    if (session.status !== 'active') continue;
    const workerRef: OrcaBoundSessionRef = {
      sessionId: session.id,
      deviceId: normalizeOrcaDeviceId(session.deviceLinkDeviceId, selfDeviceId),
    };
    const remote = session.orcaRemoteLead;
    if (remote) {
      if (remote.releasedAt != null) continue;
      const leadKey = orcaLeadSessionKey(remote.leadSessionId, remote.leadDeviceId, selfDeviceId);
      appendUniqueWorkerRef(index, leadKey, workerRef);
      continue;
    }
    if (session.orcaRole === 'worker' && session.orcaLeadSessionId) {
      const primaryKey = orcaLeadSessionKey(
        session.orcaLeadSessionId,
        session.deviceLinkDeviceId,
        selfDeviceId,
      );
      appendUniqueWorkerRef(index, primaryKey, workerRef);
      if (session.canonicalDeviceId && session.canonicalDeviceId !== session.deviceLinkDeviceId) {
        const canonicalKey = orcaLeadSessionKey(
          session.orcaLeadSessionId,
          session.canonicalDeviceId,
          selfDeviceId,
        );
        appendUniqueWorkerRef(index, canonicalKey, workerRef);
      }
    }
  }
  if (options?.retainedProjections) {
    for (const [leadSessionId, leadDeviceId, workers] of options.retainedProjections) {
      const leadKey = orcaLeadSessionKey(leadSessionId, leadDeviceId, selfDeviceId);
      for (const worker of workers) {
        appendUniqueWorkerRef(index, leadKey, {
          sessionId: worker.sessionId,
          deviceId: normalizeOrcaDeviceId(worker.deviceId, selfDeviceId),
        });
      }
    }
  }
  return index;
}

export function getActiveOrcaWorkersForLead(
  index: ReadonlyMap<string, readonly OrcaBoundSessionRef[]>,
  lead: { id: string; deviceLinkDeviceId?: string | null; canonicalDeviceId?: string | null },
  selfDeviceId?: string | null,
): readonly OrcaBoundSessionRef[] {
  const primary = index.get(orcaLeadSessionKey(lead.id, lead.deviceLinkDeviceId, selfDeviceId));
  if (!lead.canonicalDeviceId || lead.canonicalDeviceId === lead.deviceLinkDeviceId) {
    return primary ?? [];
  }
  const canonical = index.get(orcaLeadSessionKey(lead.id, lead.canonicalDeviceId, selfDeviceId));
  if (!canonical?.length) return primary ?? [];
  if (!primary?.length) return canonical;
  const merged = [...primary];
  for (const ref of canonical) {
    if (!merged.some((item) => item.sessionId === ref.sessionId && item.deviceId === ref.deviceId)) {
      merged.push(ref);
    }
  }
  return merged;
}

const ORCA_DISPATCH_TOOLS = ['send_to_worker', 'create_worker', 'create_workers', 'interrupt_worker', 'list_workers'] as const;
export type OrcaDispatchTool = typeof ORCA_DISPATCH_TOOLS[number];

function receiptRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return undefined; }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function orcaDispatchToolFromCall(name: string, input: unknown): { tool: OrcaDispatchTool; input: unknown } | undefined {
  const prefix = ['mcp__cindy_orca__', 'mcp:cindy_orca:'].find(prefix => name.startsWith(prefix));
  if (!prefix) return;
  const direct = name.slice(prefix.length);
  const envelope = direct === 'call_tool' ? receiptRecord(input) : undefined;
  const tool = ORCA_DISPATCH_TOOLS.find(candidate => candidate === (direct === 'call_tool' ? envelope?.name : direct));
  if (tool) return { tool, input: direct === 'call_tool' ? envelope?.args : input };
}

const receiptText = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : null;
export const orcaDispatchWorkerTitle = (title: string | null): string | null => title?.replace(/^Worker · /, '').trim() || null;

function unwrapOrcaReceipt(value: unknown, depth = 0, error = false): Record<string, unknown> | undefined {
  if (depth > 4) return;
  if (typeof value === 'string') {
    const text = value.trim();
    const open = '<tool_use_error>';
    const close = '</tool_use_error>';
    if (text.startsWith(open) && text.endsWith(close)) {
      const record = receiptRecord(text.slice(open.length, -close.length));
      return record?.ok === false && receiptText(record.errorCode) ? record : undefined;
    }
    try { return unwrapOrcaReceipt(JSON.parse(value), depth + 1, error); } catch { return; }
  }
  if (Array.isArray(value)) {
    const part = value.length === 1 ? receiptRecord(value[0]) : undefined;
    if (part?.type === 'text') return unwrapOrcaReceipt(part.text, depth + 1, error);
    return;
  }
  const record = receiptRecord(value);
  if (!record) return;
  const hasError = error || record.isError === true;
  if (record.ok === true) return hasError ? undefined : record;
  if (record.ok === false) return receiptText(record.errorCode) ? record : undefined;
  if (record.type === 'text') return unwrapOrcaReceipt(record.text, depth + 1, hasError);
  if (record.content !== undefined) return unwrapOrcaReceipt(record.content, depth + 1, hasError);
}

export interface OrcaDispatchTask {
  sessionId: string;
  title: string | null;
  created: boolean;
  orcaDispatch: true;
  orcaWorkerRef?: true;
  orcaWorkerId?: string;
}

export interface OrcaDispatchEvidence {
  tasks: OrcaDispatchTask[];
  pendingBatchId?: string;
  waitedBatchId?: string;
}

function confirmedBatchTasks(values: unknown, single = false): OrcaDispatchTask[] {
  if (!Array.isArray(values)) return [];
  return values.flatMap(value => {
    const item = receiptRecord(value);
    if (!item || (!single && item.status !== 'created') ||
        (item.initial_task_state !== 'delivered' && item.initial_task_state !== 'queued')) return [];
    const sessionId = receiptText(item.worker_session_id);
    const orcaWorkerId = receiptText(item.worker_id);
    return sessionId ? [{
      sessionId, title: receiptText(item.label) ?? receiptText(item.role), created: true, orcaDispatch: true as const,
      ...(orcaWorkerId && { orcaWorkerId }),
    }] : [];
  });
}

export function projectOrcaDispatchReceipt(call: { tool: OrcaDispatchTool; input: unknown }, content: unknown): OrcaDispatchEvidence | undefined {
  const receipt = unwrapOrcaReceipt(content);
  if (!receipt) return;
  if (call.tool === 'create_workers') {
    const batch = receipt.ok === false ? receiptRecord(receipt.data) : receipt;
    const id = receipt.ok === true && receipt.status === 'in_progress' ? receiptText(receipt.batch_id) : null;
    return { tasks: confirmedBatchTasks(batch?.results ?? receiptRecord(batch?.data)?.results), ...(id && { pendingBatchId: id }) };
  }
  if (receipt.ok !== true) return;
  if (call.tool === 'list_workers') {
    const id = receiptText(receiptRecord(call.input)?.wait_for_batch);
    if (!id || !Array.isArray(receipt.creation_batches)) return;
    const batch = receipt.creation_batches.map(receiptRecord).find(item => item?.batch_id === id &&
      (item.status === 'completed' || item.status === 'in_progress' || item.status === 'interrupted'));
    if (batch) return { tasks: confirmedBatchTasks(batch.results), waitedBatchId: id };
    return;
  }
  if (call.tool === 'create_worker') return { tasks: confirmedBatchTasks([receipt], true) };
  const sessionId = receiptText(receipt.target_session_id);
  if (sessionId) return { tasks: [{
    sessionId, title: orcaDispatchWorkerTitle(receiptText(receipt.target_title)), created: false, orcaDispatch: true, orcaWorkerRef: true,
  }] };
}

export function collectOrcaDispatchEvidence(
  evidence: OrcaDispatchEvidence | undefined, pending: Set<string>,
): readonly OrcaDispatchTask[] {
  if (!evidence) return [];
  if (evidence.pendingBatchId) pending.add(evidence.pendingBatchId);
  if (evidence.waitedBatchId && !pending.has(evidence.waitedBatchId)) return [];
  return evidence.tasks;
}

export interface OrcaDispatchWorkerRef {
  workerId: string;
  sessionId: string;
  label: string | null;
  role: string;
}

export function resolveOrcaDispatchTargets(tasks: readonly Pick<OrcaDispatchTask, 'sessionId' | 'title' | 'orcaWorkerRef' | 'orcaWorkerId'>[], workers: readonly OrcaDispatchWorkerRef[]): { key: string; sessionId?: string; title: string | null }[] {
  const targets = new Map<string, { key: string; sessionId?: string; title: string | null }>();
  const createdSessions = new Set<string>();
  const createdByWorkerId = new Map<string, string>();
  for (const task of tasks) {
    if (task.orcaWorkerRef) continue;
    createdSessions.add(task.sessionId);
    if (task.orcaWorkerId) createdByWorkerId.set(task.orcaWorkerId, task.sessionId);
  }
  for (const task of tasks) {
    const worker = workers.find(worker => worker.sessionId === task.sessionId)
      ?? (task.orcaWorkerRef ? workers.find(worker => worker.workerId === task.sessionId) : undefined);
    const sessionId = worker?.sessionId ?? (!task.orcaWorkerRef || createdSessions.has(task.sessionId)
      ? task.sessionId : createdByWorkerId.get(task.sessionId));
    const key = sessionId ?? task.sessionId;
    const previous = targets.get(key);
    const title = receiptText(worker?.label) ?? receiptText(worker?.role) ?? task.title;
    targets.set(key, {
      key, sessionId: sessionId ?? previous?.sessionId, title: orcaDispatchWorkerTitle(title ?? previous?.title ?? null),
    });
  }
  return [...targets.values()];
}

export const ORCA_DISPATCH_NAME_LIMIT = 3;

export function truncateOrcaDispatchName(title: string): string {
  const chars = Array.from(title);
  return chars.length > 24 ? `${chars.slice(0, 24).join('')}…` : title;
}

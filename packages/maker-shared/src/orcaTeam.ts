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
  agentKind: OrcaWorkerAgentKind;
  pluginEngineProviderId?: string;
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

export interface OrcaCollaborationSettings {
  workerSoftLimit: number;
  workerHardLimit: number;
  workerIdleReleaseMinutes: number;
}

export const DEFAULT_ORCA_COLLABORATION_SETTINGS: OrcaCollaborationSettings = {
  workerSoftLimit: 5,
  workerHardLimit: 8,
  workerIdleReleaseMinutes: 0,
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

function agentKind(value: unknown): OrcaWorkerAgentKind {
  return value === 'codex' || value === 'pi' ? value : 'claude-code';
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
    workers.push({
      workerId,
      sessionId,
      role: text(row.role) ?? 'developer',
      label: text(row.label),
      status: workerStatus(row.status),
      focused: row.focused === true,
      agentKind: agentKind(session?.agentKind),
      ...(session?.agentKind === 'acp' && text(session?.providerId)
        ? { pluginEngineProviderId: text(session?.providerId)! }
        : {}),
      model: text(session?.model),
      effort: text(session?.effort),
      title: text(session?.title),
      ...(text(session?.agentDeviceId) ? { agentDeviceId: text(session?.agentDeviceId)! } : {}),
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
  return {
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

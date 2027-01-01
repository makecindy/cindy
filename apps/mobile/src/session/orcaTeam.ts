import {
  createWorkerLabel,
  parseOrcaTeamWorkers,
  readOrcaCollabPolicy,
  type OrcaCollaborationSettings,
  type OrcaTeamWorker,
  type OrcaWorkerAgentKind,
  type OrcaWorkerPermissionMode,
} from '@cindy/maker-shared/orca-team';
import {
  formatRemoteError,
  isDeviceUnresponsiveRemoteError,
  isPeerAppNotRunningError,
  isTransientRemoteError,
} from '@cindy/maker-shared/device-link-contract';
import { isSubscriptionDirectRoute } from '@cindy/model-providers/classification';
import { isLocalOnlyProviderForAgent } from '@cindy/model-providers/provider-identity';
import {
  chatEligibleSourcesForModel,
  effectiveSourceIdForModel,
  getModel,
  type ProviderView,
} from '@cindy/model-providers/registry';
import type { AgentKind } from '@cindy/model-providers/types';
import { normalizeMobileAgentCapabilities } from '@/session/agentCapabilities';
import { humanizeRemoteError } from '@/device-link/remoteStatus';
import { APP_NOT_RUNNING_MAX_RETRIES, withTransientRemoteRetry } from '@/device-link/remoteRetry';
import { i18n } from '@/i18n';
import type {
  MobileMakerTransport,
  MobileOrcaEnableOptions,
} from '@/device-link/mobileMakerTransport';
import type { RemoteSession } from '@/session/types';
import { DeviceLinkError, isInFlightDeviceLinkError, type OrcaExecutionDeviceView } from '@cindy/device-link';
import type { MobileAgentCapabilities } from '@/session/agentCapabilities';
import type { OrcaWorkerCreationPrefs } from '@/session/orcaWorkerPrefs';

export type { OrcaTeamWorker, OrcaCollaborationSettings, OrcaWorkerAgentKind, OrcaWorkerPermissionMode };
export type OrcaWorkerFormAgentKind = OrcaWorkerAgentKind | 'acp';

export interface OrcaWorkerFormValue {
  role: string;
  modelSelectionExplicit?: boolean;
  modelGroup?: { id: string; name: string; effort?: string };
  agent: OrcaWorkerFormAgentKind;
  model: { id: string; providerId: string | null; effort: string | null; fast: boolean | 'ultrafast'; fromRemoteDefault?: boolean } | null;
  permissionMode: OrcaWorkerPermissionMode;
  followPermissionDefault?: boolean;
  initialTask: string;
  executionDeviceId?: string;
  remoteDirMode?: 'dialogue' | 'path';
  remoteDir?: string;
  agentDeviceId?: string | null;
}

export function orcaWorkerAgentElsewhere(
  form: Pick<OrcaWorkerFormValue, 'agentDeviceId' | 'executionDeviceId'>,
  leadAgentDeviceId?: string | null,
): boolean {
  const deviceId = form.agentDeviceId === undefined && !form.executionDeviceId
    ? leadAgentDeviceId : form.agentDeviceId;
  return typeof deviceId === 'string';
}

export function parseOrcaExecutionDevices(value: unknown): OrcaExecutionDeviceView[] {
  const devices = (value as { devices?: unknown } | null)?.devices;
  if (!Array.isArray(devices)) return [];
  return devices.flatMap((item) => {
    const row = item as Record<string, unknown> | null;
    if (!row || typeof row.deviceId !== 'string' || !row.deviceId) return [];
    return [{
      deviceId: row.deviceId,
      name: typeof row.name === 'string' && row.name ? row.name : row.deviceId,
      platform: typeof row.platform === 'string' ? row.platform : null,
      supported: row.supported === true,
      ...(row.supportsAgentDevice === true ? { supportsAgentDevice: true } : {}),
      ...(row.supportsModelGroup === true ? { supportsModelGroup: true } : {}),
    }];
  });
}

export function isAbsoluteOrcaWorkerDir(value: string): boolean {
  return /^(\/|[a-zA-Z]:[\\/]|\\\\)/.test(value.trim());
}

export function orcaAgentKindForSession(session: Pick<RemoteSession, 'agentKind'>): OrcaWorkerAgentKind {
  return session.agentKind === 'codex' || session.agentKind === 'pi' ? session.agentKind : 'claude-code';
}

export function orcaWorkerFormFromPrefs(
  prefs: OrcaWorkerCreationPrefs,
  agent: OrcaWorkerAgentKind,
): OrcaWorkerFormValue {
  const remembered = prefs.agents[agent];
  return {
    role: 'developer',
    agent,
    model: { id: remembered.model, providerId: remembered.providerId ?? null, effort: remembered.effort, fast: remembered.fast },
    permissionMode: prefs.workerPermissionMode,
    initialTask: '',
  };
}

export function convergeOrcaWorkerModel(
  model: OrcaWorkerFormValue['model'],
  capabilities: Pick<MobileAgentCapabilities, 'availableModels' | 'hasFastMode'> | null,
): OrcaWorkerFormValue['model'] {
  if (!model || !capabilities) return model;
  const option = capabilities.availableModels.find((item) => item.id === model.id);
  if (!option) return null;
  if (model.providerId) return model;
  const effort = model.effort && option.efforts.includes(model.effort)
    ? model.effort
    : option.defaultEffort ?? option.efforts[0] ?? null;
  return {
    ...model,
    effort,
    fast: option.supportsFastMode && capabilities.hasFastMode && (model.fast !== 'ultrafast' || option.supportsUltrafastMode) ? model.fast : false,
  };
}

export function narrowOrcaWorkerProvider(
  form: OrcaWorkerFormValue,
  providers: readonly ProviderView[] | null,
  leadAgentDeviceId?: string | null,
): OrcaWorkerFormValue {
  const model = form.model;
  if (!model || !providers || model.fromRemoteDefault || form.agent === 'acp' || orcaWorkerAgentElsewhere(form, leadAgentDeviceId)) return form;
  const views = [...providers];
  const providerId = model.providerId
    && chatEligibleSourcesForModel(views, model.id, form.agent).some((candidate) => candidate.id === model.providerId)
    ? model.providerId
    : null;
  if (form.modelSelectionExplicit && model.providerId && providerId !== model.providerId) return form;
  const narrowed = providerId === model.providerId ? form : { ...form, model: { ...model, providerId } };
  const sourceId = providerId ?? effectiveSourceIdForModel(views, null, model.id, form.agent);
  const provider = sourceId ? views.find((candidate) => candidate.id === sourceId) : undefined;
  const entry = provider ? getModel(provider, model.id, form.agent) : undefined;
  if (!entry) return narrowed;
  const efforts: readonly string[] = entry.efforts ?? [];
  const effort = entry.efforts === undefined
    ? model.effort
    : efforts.length === 0
      ? null
      : model.effort && efforts.includes(model.effort)
      ? model.effort
      : entry.defaultEffort ?? efforts[0] ?? null;
  const fast = entry.supportsFastMode === true && (model.fast !== 'ultrafast' || entry.supportsUltrafastMode) ? model.fast : false;
  return effort === model.effort && fast === model.fast
    ? narrowed
    : { ...narrowed, model: { ...model, providerId, effort, fast } };
}

export function orcaWorkerProvidersForLead(
  providers: readonly ProviderView[],
  sshRemote: boolean,
): readonly ProviderView[] {
  if (!sshRemote) return providers;
  return providers.map((provider) => {
    const models: ProviderView['models'] = {};
    for (const agent of Object.keys(provider.models) as AgentKind[]) {
      models[agent] = isLocalOnlyProviderForAgent(provider, agent)
        ? []
        : (provider.models[agent] ?? []).filter((model) => !isSubscriptionDirectRoute(model.id));
    }
    return { ...provider, models };
  });
}

function formWireFields(form: OrcaWorkerFormValue) {
  if (form.executionDeviceId && form.remoteDirMode === 'path' && !isAbsoluteOrcaWorkerDir(form.remoteDir ?? '')) {
    throw new Error('[INVALID_PARAMS] execution device working directory must be absolute');
  }
  const model = form.modelGroup?.effort && !form.executionDeviceId ? null : form.model;
  return {
    ...(model ? { model: model.id } : {}),
    ...(form.modelGroup ? { modelGroup: form.modelGroup.id } : {}),
    ...(form.modelGroup?.effort ? { effort: form.modelGroup.effort } : model?.effort ? { effort: model.effort } : {}),
    ...(model ? form.agent === 'acp' && model.fast ? { carriedFast: model.fast } : { fast: model.fast } : {}),
    ...(model?.providerId ? { providerId: model.providerId } : {}),
    ...(!form.followPermissionDefault ? { workerPermissionMode: form.permissionMode } : {}),
    ...(form.followPermissionDefault ? { followsWorkerPermissionDefault: true as const } : {}),
    ...(form.executionDeviceId ? {
      executionDeviceId: form.executionDeviceId,
      ...(form.remoteDirMode === 'path' ? { workingDir: form.remoteDir?.trim() } : {}),
    } : {}),
    ...(form.agentDeviceId !== undefined ? { agentDeviceId: form.agentDeviceId } : {}),
  };
}

export function buildOrcaEnableOptions(
  form: OrcaWorkerFormValue,
  delegateTask?: string,
): MobileOrcaEnableOptions {
  const role = form.role.trim() || 'developer';
  const task = delegateTask?.trim();
  return {
    workerAgent: form.agent,
    role,
    label: createWorkerLabel(role, []),
    ...formWireFields(form),
    ...(task ? { delegateTask: task } : {}),
  };
}

const ORCA_ERROR_CODES = [
  'PLUGIN_ENGINE_CANNOT_LEAD',
  'WORKER_LIMIT_HARD_EXCEEDED',
  'NO_PROVIDER_FOR_AGENT',
  'PROVIDER_ROUTE_UNAVAILABLE',
  'BUDGET_MODEL_REQUIRES_API_MODE',
  'INVALID_PARAMS',
  'PRECONDITION_FAILED',
  'WORKER_CREATION_IN_PROGRESS',
  'WORKER_NOT_FOUND',
  'DUPLICATE_LABEL',
  'WORKER_STATE_CHANGED',
  'ORCA_CREATE_UNCONFIRMED',
  'ORCA_ACTION_UNCONFIRMED',
] as const;

const DETERMINISTIC_SETTINGS_DENIAL_MARKERS = [
  'PERMISSION_DENIED',
  'ACCESS_REVOKED',
  'CHANNEL_NOT_ALLOWED',
  'UNSUPPORTED_CAPABILITY',
] as const;

export function isOrcaUnsupportedError(error: unknown): boolean {
  return formatRemoteError(error).includes('CHANNEL_NOT_ALLOWED');
}

export function isOrcaSettingsDeterministicallyDenied(error: unknown): boolean {
  const text = formatRemoteError(error);
  return DETERMINISTIC_SETTINGS_DENIAL_MARKERS.some((marker) => text.includes(marker));
}

export function isOrcaDuplicateLabelError(error: unknown): boolean {
  return formatRemoteError(error).includes('DUPLICATE_LABEL');
}

export function isOrcaAmbiguousTimeout(error: unknown): boolean {
  return isAmbiguousTimeout(error);
}

const UNCONFIRMED_DISPATCH_ERROR_MARKERS = [
  'ORCA_ACTION_UNCONFIRMED',
  'DELIVERY_UNKNOWN',
  'REMOTE_RESULT_UNKNOWN',
  'PEER_RESET',
  'BACKPRESSURE',
  'NETWORK_ERROR',
  'DEVICE_LINK_NOT_CONNECTED',
  'NOT_CONNECTED',
  'LINK_NOT_OPEN',
  'DEVICE_OFFLINE',
  'DEVICE_UNRESPONSIVE',
  'NETWORK_UNAVAILABLE',
  'Network request failed',
] as const;

function isDefinitelyUnsentDeviceLinkError(error: unknown): boolean {
  return error instanceof DeviceLinkError
    && (error.inFlight === false || error.expiredBeforeDelivery === true);
}

export function isOrcaDispatchOutcomeUnconfirmed(error: unknown): boolean {
  if (isInFlightDeviceLinkError(error) || isAmbiguousTimeout(error)) return true;
  if (isTransientRemoteError(error) || isDeviceUnresponsiveRemoteError(error)) return true;
  const text = formatRemoteError(error);
  return UNCONFIRMED_DISPATCH_ERROR_MARKERS.some((marker) => text.includes(marker));
}

function isAmbiguousTimeout(error: unknown): boolean {
  const text = formatRemoteError(error);
  return text.includes('INVOKE_TIMEOUT') || text.includes('REQUEST_TIMEOUT') || text.includes('DEVICE_LINK_TIMEOUT');
}

export function describeOrcaError(error: unknown, fallbackKey: string | null): string {
  if (isOrcaUnsupportedError(error)) return i18n.t('session.collab.errors.unsupported');
  const text = formatRemoteError(error);
  if (text.includes('REMOTE_AGENT_DEVICE_UNREACHABLE')) return i18n.t('session.remoteError.REMOTE_AGENT_UNAVAILABLE');
  const shareCode = /REMOTE_AGENT_SHARE_(?:PAUSED|REMOVED|UNAVAILABLE)/.exec(text)?.[0];
  if (shareCode) return i18n.t(`session.remoteError.${shareCode}`);
  if (text.includes('DEVICE_LINK_ACCESS_REVOKED')) return i18n.t('session.screen.accessRevoked');
  const code = ORCA_ERROR_CODES.find((candidate) => text.includes(candidate));
  if (code) return i18n.t(`session.collab.errors.${code}`);
  const generic = humanizeRemoteError(error);
  return fallbackKey ? `${i18n.t(fallbackKey)}${generic ? ` ${generic}` : ''}` : generic;
}

export type OrcaCollabEntryStatus =
  | 'ineligible'
  | 'loading'
  | 'ready'
  | 'disabled'
  | 'unsupported'
  | 'unavailable';

export function isOrcaCollabEligible(
  session: Pick<RemoteSession, 'orcaRole' | 'orcaRemoteLead' | 'workspaceKind' | 'workingDir'> | null,
): boolean {
  if (!session || session.orcaRole === 'worker' || session.orcaRemoteLead) return false;
  if (session.workspaceKind === 'dialogue') return true;
  return session.workspaceKind === 'project' && !!session.workingDir?.trim();
}

export async function readOrcaCollabEntryStatus(
  maker: MobileMakerTransport,
  session: Pick<RemoteSession, 'orcaRole' | 'orcaRemoteLead' | 'workspaceKind' | 'workingDir' | 'remoteHostId'>,
  agent: OrcaWorkerFormAgentKind,
): Promise<Exclude<OrcaCollabEntryStatus, 'loading'>> {
  if (!isOrcaCollabEligible(session)) return 'ineligible';
  let capabilities;
  try {
    const probeAgent = agent === 'acp'
      ? (await withTransientRemoteRetry(() => maker.listAvailableAgents(), { maxAttempts: 3 }).catch(() => []))[0] ?? 'claude-code'
      : agent;
    capabilities = normalizeMobileAgentCapabilities(
      await withTransientRemoteRetry(() => maker.getCapabilities(probeAgent), { maxAttempts: 3 }),
    );
  } catch (error) {
    return isOrcaUnsupportedError(error) ? 'unsupported' : 'unavailable';
  }
  if (capabilities?.supportsOrcaWorkerPermissionMode !== true) return 'unsupported';
  if (session.orcaRole === 'lead') return 'ready';
  const workingDir = session.remoteHostId ? undefined : session.workingDir?.trim() || undefined;
  try {
    const policy = readOrcaCollabPolicy(
      await withTransientRemoteRetry(() => maker.orca.getCollabPolicy(workingDir, session.workspaceKind), { maxAttempts: 3 }),
      session.workspaceKind,
    );
    if (policy.unsupported) return 'unsupported';
    return policy.enabled ? 'ready' : 'disabled';
  } catch (error) {
    return isOrcaUnsupportedError(error) ? 'unsupported' : 'unavailable';
  }
}

export function orcaCollabEntryHint(status: OrcaCollabEntryStatus): string | null {
  switch (status) {
    case 'loading': return i18n.t('session.collab.loadingHint');
    case 'disabled': return i18n.t('session.collab.disabledHint');
    case 'unsupported': return i18n.t('session.collab.errors.unsupported');
    case 'unavailable': return i18n.t('session.collab.unavailableHint');
    default: return null;
  }
}

const TIMEOUT_RECOVERY_ATTEMPTS = 4;
const TIMEOUT_RECOVERY_DELAY_MS = 3000;
const TIMEOUT_RECOVERY_DEADLINE_MS = 30_000;
const MAX_LABEL_ATTEMPTS = 20;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function assertWorkerPermissionSupported(
  maker: MobileMakerTransport,
  agent: OrcaWorkerFormAgentKind,
  placement: { executionDeviceId?: string; agentDeviceId?: string | null; modelGroup?: OrcaWorkerFormValue['modelGroup'] | string },
): Promise<void> {
  const probeAgent = agent === 'acp' || placement.modelGroup || placement.executionDeviceId || typeof placement.agentDeviceId === 'string'
    ? (await maker.listAvailableAgents())[0]
    : agent;
  const capabilities = probeAgent
    ? normalizeMobileAgentCapabilities(await maker.getCapabilities(probeAgent))
    : null;
  if (capabilities?.supportsOrcaWorkerPermissionMode !== true) {
    throw new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] controlled device does not support Orca Worker permission mode');
  }
  if (placement.modelGroup && capabilities?.supportsOrcaWorkerModelGroup !== true) {
    throw new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] controlled device does not support Worker model groups');
  }
  if (placement.agentDeviceId !== undefined && capabilities?.supportsOrcaWorkerAgentDevice !== true) {
    throw new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] controlled device does not support choosing the Worker agent location');
  }
}

async function probeCommittedWorker(
  maker: MobileMakerTransport,
  leadSessionId: string,
  predicate: (worker: OrcaTeamWorker) => boolean,
): Promise<OrcaTeamWorker | null> {
  const deadline = Date.now() + TIMEOUT_RECOVERY_DEADLINE_MS;
  let appNotRunningFailures = 0;
  for (let attempt = 0; attempt < TIMEOUT_RECOVERY_ATTEMPTS; attempt += 1) {
    if (attempt > 0) await delay(TIMEOUT_RECOVERY_DELAY_MS);
    if (Date.now() >= deadline) return null;
    try {
      const match = parseOrcaTeamWorkers(await maker.orca.listWorkers(leadSessionId)).find(predicate);
      if (match) return match;
    } catch (probeError) {
      if (!isTransientRemoteError(probeError)) return null;
      if (isPeerAppNotRunningError(probeError) && ++appNotRunningFailures > APP_NOT_RUNNING_MAX_RETRIES) return null;
    }
  }
  return null;
}

export async function enableOrcaTeam(
  maker: MobileMakerTransport,
  leadSessionId: string,
  options: MobileOrcaEnableOptions,
): Promise<{ workerSessionId: string | null }> {
  await assertWorkerPermissionSupported(maker, options.workerAgent, options);
  try {
    const result = await maker.orca.enable(leadSessionId, options);
    return { workerSessionId: typeof result?.workerSessionId === 'string' ? result.workerSessionId : null };
  } catch (error) {
    const alreadyExists = formatRemoteError(error).includes('ALREADY_EXISTS');
    if (!alreadyExists && (isDefinitelyUnsentDeviceLinkError(error) || !isOrcaDispatchOutcomeUnconfirmed(error))) throw error;
    const committed = await probeCommittedWorker(maker, leadSessionId, () => true);
    if (committed) return { workerSessionId: committed.sessionId };
    if (alreadyExists || isAmbiguousTimeout(error)) throw error;
    throw new Error('[ORCA_ACTION_UNCONFIRMED] team start could not be confirmed', { cause: error });
  }
}

export async function createOrcaWorker(
  maker: MobileMakerTransport,
  leadSessionId: string,
  form: OrcaWorkerFormValue,
  existingWorkers: readonly OrcaTeamWorker[],
): Promise<{ workerSessionId: string | null }> {
  await assertWorkerPermissionSupported(maker, form.agent, form);
  const role = form.role.trim() || 'developer';
  const submit = async (label: string) => {
    try {
      const result = await maker.orca.createWorker({
        leadSessionId,
        role,
        label,
        agent: form.agent,
        ...formWireFields(form),
        ...(form.initialTask.trim() ? { initialTask: form.initialTask.trim() } : {}),
      });
      return typeof result?.workerSessionId === 'string' ? result.workerSessionId : null;
    } catch (error) {
      if (isDefinitelyUnsentDeviceLinkError(error) || !isOrcaDispatchOutcomeUnconfirmed(error)) throw error;
      const committed = await probeCommittedWorker(
        maker,
        leadSessionId,
        (worker) => worker.label?.toLowerCase() === label,
      );
      if (committed) return committed.sessionId;
      throw new Error('[ORCA_CREATE_UNCONFIRMED] worker creation could not be confirmed', { cause: error });
    }
  };
  const allocated = existingWorkers
    .map((worker) => worker.label)
    .filter((label): label is string => !!label);
  for (let attempt = 0; attempt < MAX_LABEL_ATTEMPTS; attempt += 1) {
    const label = createWorkerLabel(role, allocated);
    try {
      return { workerSessionId: await submit(label) };
    } catch (error) {
      if (!isOrcaDuplicateLabelError(error)) throw error;
      allocated.push(label);
    }
  }
  throw new Error('[DUPLICATE_LABEL] no unique worker label available');
}

export async function archiveOrcaWorker(
  maker: MobileMakerTransport,
  leadSessionId: string,
  workerId: string,
): Promise<void> {
  try {
    await maker.orca.archiveWorker(leadSessionId, workerId);
  } catch (error) {
    if (!isAmbiguousTimeout(error)) throw error;
    const archived = await maker.orca.listWorkers(leadSessionId)
      .then((raw) => !parseOrcaTeamWorkers(raw).some((worker) => worker.workerId === workerId))
      .catch(() => false);
    if (archived) return;
    throw new Error('[ORCA_ACTION_UNCONFIRMED] worker archive timed out and could not be confirmed');
  }
}

export async function idleOrcaWorker(
  maker: MobileMakerTransport,
  leadSessionId: string,
  workerId: string,
): Promise<void> {
  try {
    await maker.orca.idleWorker(leadSessionId, workerId);
  } catch (error) {
    if (formatRemoteError(error).includes('ALREADY_IDLE')) return;
    if (!isAmbiguousTimeout(error)) throw error;
    const isIdle = await maker.orca.listWorkers(leadSessionId)
      .then((raw) => parseOrcaTeamWorkers(raw).some((worker) => worker.workerId === workerId && worker.status === 'idle'))
      .catch(() => false);
    if (isIdle) return;
    throw new Error('[ORCA_ACTION_UNCONFIRMED] worker idle timed out and could not be confirmed');
  }
}

export function buildOrcaWorkerUpdatePatch(
  baseline: { role: string; label: string },
  draft: { role: string; label: string },
): { role?: string; label?: string } | null {
  const nextRole = draft.role.trim();
  const nextLabel = draft.label.trim().toLowerCase();
  const baseRole = baseline.role.trim();
  const baseLabel = baseline.label.trim().toLowerCase();
  const patch: { role?: string; label?: string } = {};
  if (nextRole && nextRole !== baseRole) patch.role = nextRole;
  if (nextLabel && nextLabel !== baseLabel) patch.label = nextLabel;
  return patch.role !== undefined || patch.label !== undefined ? patch : null;
}

export async function updateOrcaWorker(
  maker: MobileMakerTransport,
  input: { leadSessionId: string; workerId: string; role?: string; label?: string },
): Promise<void> {
  try {
    await maker.orca.updateWorker(input);
  } catch (error) {
    if (!isAmbiguousTimeout(error)) throw error;
    throw new Error('[ORCA_ACTION_UNCONFIRMED] worker update timed out and could not be confirmed');
  }
}

const DISPATCH_SNAPSHOT_MIN_STRICT_SPAN_MS = 1_000;
const DISPATCH_SNAPSHOT_MIN_RETAINED_SPAN_MS = 100;
const DISPATCH_SNAPSHOT_COMPACT_WINDOW_MS = 60_000;

export function resolveOrcaDispatchSnapshotBeforeMs(params: {
  messages?: readonly { role: string; createdAt?: string | null }[];
  session?: Pick<RemoteSession, 'userSendAt' | 'lastActivityAt' | 'updatedAt' | 'createdAt' | '_count'> | null;
  hasOlderMessages?: boolean;
  usedSnapshotMs?: ReadonlySet<number>;
  nowMs?: number;
  recentLimit?: number;
  salt?: number;
}): number {
  const nowMs = Math.max(0, Math.floor(params.nowMs ?? Date.now()));
  const recentLimit = Math.max(1, params.recentLimit ?? 8);
  const parseMs = (value?: string | null): number | null => {
    if (!value) return null;
    const ms = Date.parse(value);
    return Number.isFinite(ms) && ms >= 0 ? Math.floor(ms) : null;
  };

  const historyTimestamps: number[] = [];
  for (const msg of params.messages ?? []) {
    if (msg.role !== 'user' && msg.role !== 'assistant') continue;
    const ms = parseMs(msg.createdAt);
    if (ms !== null) historyTimestamps.push(ms);
  }
  historyTimestamps.sort((a, b) => a - b);

  let baseMs: number | null = null;
  let windowStartIndex = 0;
  const hasLoadedRecentWindow = historyTimestamps.length > 0;
  if (hasLoadedRecentWindow) {
    windowStartIndex = Math.max(0, historyTimestamps.length - recentLimit);
    baseMs = historyTimestamps[windowStartIndex];
  } else if (params.session) {
    baseMs = parseMs(params.session.userSendAt)
      ?? parseMs(params.session.lastActivityAt)
      ?? parseMs(params.session.updatedAt)
      ?? parseMs(params.session.createdAt);
  }

  const hasUnloadedOlder = params.hasOlderMessages === true
    || (typeof params.session?._count?.messages === 'number'
      && params.session._count.messages > (params.messages?.length ?? 0));

  const maxAllowedMs = Math.max(0, nowMs - 1);
  let upperBound = Math.max(
    0,
    Math.floor(baseMs !== null ? Math.min(baseMs, maxAllowedMs) : maxAllowedMs),
  );
  const compactLowerBound = Math.max(0, upperBound - DISPATCH_SNAPSHOT_COMPACT_WINDOW_MS + 1);
  let lowerBound: number;
  if (hasLoadedRecentWindow && (windowStartIndex > 0 || hasUnloadedOlder)) {
    const scanStartIndex = windowStartIndex > 0 ? windowStartIndex : 1;
    let selectedRange: { lo: number; hi: number } | null = null;
    let widestRange: { lo: number; hi: number; span: number } | null = null;
    for (let i = scanStartIndex; i < historyTimestamps.length; i += 1) {
      const hi = Math.max(0, Math.floor(Math.min(historyTimestamps[i], maxAllowedMs)));
      const prev = historyTimestamps[i - 1];
      const lo = prev < hi ? prev + 1 : hi;
      const gapSpan = hi - lo + 1;
      if (gapSpan >= DISPATCH_SNAPSHOT_MIN_STRICT_SPAN_MS) {
        selectedRange = { lo, hi };
        break;
      }
      if (!widestRange || gapSpan > widestRange.span) {
        widestRange = { lo, hi, span: gapSpan };
      }
    }
    if (selectedRange) {
      lowerBound = selectedRange.lo;
      upperBound = selectedRange.hi;
    } else if (widestRange && widestRange.span >= DISPATCH_SNAPSHOT_MIN_RETAINED_SPAN_MS) {
      lowerBound = widestRange.lo;
      upperBound = widestRange.hi;
    } else {
      lowerBound = compactLowerBound;
    }
  } else {
    lowerBound = compactLowerBound;
  }
  const span = upperBound - lowerBound + 1;

  let candidate = upperBound;
  if (span > 1) {
    const salt = Number.isFinite(params.salt) ? Math.floor(params.salt as number) : 0;
    const mixed = Math.imul((nowMs & 0xffffffff) ^ (salt & 0xffffffff), 2654435761) >>> 0;
    candidate = upperBound - (mixed % span);
  }

  const used = params.usedSnapshotMs;
  if (used && used.has(candidate)) {
    let found = false;
    if (span > 1) {
      for (let step = 1; step < span; step += 1) {
        const next = lowerBound + ((candidate - lowerBound - step + span) % span);
        if (!used.has(next)) {
          candidate = next;
          found = true;
          break;
        }
      }
    }
    if (!found) {
      candidate = lowerBound;
      while (candidate > 0 && used.has(candidate)) candidate -= 1;
      while (used.has(candidate)) candidate += 1;
    }
  }
  return candidate;
}

export async function dispatchOrcaWorkerTask(
  maker: MobileMakerTransport,
  leadSessionId: string,
  workerSessionId: string,
  task: string,
  snapshotBeforeMs: number,
): Promise<void> {
  const trimmed = task.trim();
  if (!trimmed) throw new Error('[INVALID_PARAMS] task required');
  if (!Number.isFinite(snapshotBeforeMs) || snapshotBeforeMs < 0) {
    throw new Error('[INVALID_PARAMS] snapshotBeforeMs must be a non-negative number');
  }
  try {
    await maker.orca.dispatchUiAssignment(leadSessionId, workerSessionId, trimmed, snapshotBeforeMs, false);
  } catch (error) {
    if (!isAmbiguousTimeout(error)) throw error;
    throw new Error('[ORCA_ACTION_UNCONFIRMED] worker dispatch timed out and could not be confirmed');
  }
}

export interface OrcaTeamBarSummary {
  total: number;
  running: number;
  errorCount: number;
  remoteCount: number;
}

export function summarizeOrcaTeamBar(workers: readonly OrcaTeamWorker[]): OrcaTeamBarSummary {
  let running = 0;
  let errorCount = 0;
  let remoteCount = 0;
  for (const worker of workers) {
    if (worker.status === 'running') running += 1;
    if (worker.status === 'error') errorCount += 1;
    if (worker.executionDevice) remoteCount += 1;
  }
  return { total: workers.length, running, errorCount, remoteCount };
}

export function orcaCollabDraftTargetKey(
  deviceId: string | null | undefined,
  workspaceKind: string | null | undefined,
  workingDir: string | null | undefined,
): string {
  return [deviceId ?? '', workspaceKind ?? '', workingDir ?? ''].join('\u0000');
}

const orcaStartFailures = new Map<string, string>();
const orcaStartFailureListeners = new Set<(sessionId: string) => void>();

export function rememberOrcaStartFailure(sessionId: string, message: string): void {
  orcaStartFailures.set(sessionId, message);
  for (const listener of orcaStartFailureListeners) listener(sessionId);
}

export function subscribeOrcaStartFailure(listener: (sessionId: string) => void): () => void {
  orcaStartFailureListeners.add(listener);
  return () => { orcaStartFailureListeners.delete(listener); };
}

export function takeOrcaStartFailure(sessionId: string): string | null {
  const message = orcaStartFailures.get(sessionId) ?? null;
  orcaStartFailures.delete(sessionId);
  return message;
}

export function orcaWorkerStatusLabel(status: OrcaTeamWorker['status']): string {
  return i18n.t(`session.collab.status.${status}`);
}

export function orcaWorkerDisplayName(worker: Pick<OrcaTeamWorker, 'role' | 'label'>): string {
  return worker.label && worker.label !== worker.role ? `${worker.role} #${worker.label}` : worker.role;
}

export function orcaAgentLabel(agent: OrcaWorkerFormAgentKind): string {
  return agent === 'acp'
    ? i18n.t('models.pluginEngines.genericName')
    : agent === 'codex'
      ? 'Codex'
      : agent === 'pi'
        ? 'Pi'
        : 'Claude Code';
}

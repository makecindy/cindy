import { isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '../contexts/dataOwnerGeneration';
import type {
  OrcaRole,
  Session,
  SessionStatus,
  UsageHistorySession,
  WorkspaceKind,
} from '@/lib/ccAgent.types';
import { ApiError } from '@/lib/httpClient';
import { recoverForkRequest, type ForkRequest, type ForkReceipt, type ForkClientReceipt } from '@cindy/maker-shared/fork-request';
import { extractIpcError } from '@/utils/ipcError';
import { makerApiFor } from '@/lib/makerTransport';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import {
  invalidateLocalSessionReadFlight,
  readLocalSessionInFlight,
} from '@/lib/localSessionReadFlight';
import type { SessionReference } from '../../shared/sessionReference';
import { patchSessionWithDeleteTarget, type SessionDeleteTarget } from '@cindy/maker-shared/device-link-contract';
import type { PLUGIN_ENGINE_AGENT_KIND } from '../../shared/pluginEngines';

export type ListStatusFilter = 'active' | 'archived' | 'all';

export type SessionStatusWriteTarget =
  | { kind: 'local' }
  | { kind: 'device-link'; deviceId: string };

const sessionCreateErrorSources = new WeakMap<ApiError, unknown>();

export function getSessionCreateErrorSource(error: unknown): unknown {
  if (error instanceof ApiError && sessionCreateErrorSources.has(error)) {
    return sessionCreateErrorSources.get(error);
  }
  return error;
}

function wrap<T>(p: Promise<T>, errorSources?: WeakMap<ApiError, unknown>): Promise<T> {
  return p.catch((source: unknown) => {
    const ipcError = extractIpcError(source);
    const error = new ApiError(
      ipcError?.code ?? 'UNKNOWN',
      0,
      ipcError?.message ?? (source instanceof Error ? source.message : String(source)),
    );
    errorSources?.set(error, source);
    throw error;
  });
}

export type SessionListOptions = {
  before?: { updatedAt: number; id: string };
  ids?: string[];
  includePinned?: boolean;
  fresh?: boolean;
  usageHistory?: boolean;
};

type SessionListRegularOptions = Omit<SessionListOptions, 'usageHistory'> & {
  usageHistory?: false | undefined;
};
type SessionListUsageOptions = Omit<SessionListOptions, 'usageHistory'> & {
  usageHistory: true;
};

export function list(
  limit?: number,
  status?: ListStatusFilter,
  options?: SessionListRegularOptions,
): Promise<Session[]>;
export function list(
  limit?: number,
  status?: ListStatusFilter,
  options?: SessionListUsageOptions,
): Promise<UsageHistorySession[]>;
export function list(
  limit?: number,
  status?: ListStatusFilter,
  options?: SessionListOptions,
): Promise<Session[] | UsageHistorySession[]>;
export async function list(
  limit: number = 20,
  status?: ListStatusFilter,
  options?: SessionListOptions,
): Promise<Session[] | UsageHistorySession[]> {
  return wrap(window.electronAPI.localDb.sessions.list(limit, status, options));
}

export async function create(body?: {
  id?: string;
  title?: string;
  workingDir?: string;
  workspaceKind?: WorkspaceKind;
  localPluginWorktree?: { name: string; sourceBranch: string; sparseProfile?: string };
  model?: string;
  effort?: string;
  permissionMode?: string;
  fastMode?: boolean | 'ultrafast';
  planModeEnabled?: boolean;
  agentKind?: 'cc' | 'codex' | 'pi' | typeof PLUGIN_ENGINE_AGENT_KIND;
  orcaRole?: OrcaRole | null;
  extraDirs?: string[];
  writableDirs?: string[];
  remoteHostId?: string;
  agentDeviceId?: string;
  providerId?: string | null;
  source?: 'cindy-make';
  provisional?: boolean;
}): Promise<Session> {
  return wrap(window.electronAPI.localDb.sessions.create(body), sessionCreateErrorSources);
}

const wrappedGetFlights = new WeakMap<Promise<Session>, Promise<Session>>();

export function get(
  id: string,
  owner?: import('@/../shared/dataOwnerPush').DataOwnerPushStamp,
): Promise<Session> {
  if (owner) return wrap(window.electronAPI.localDb.sessions.get(id, owner));
  const raw = readLocalSessionInFlight(id);
  const existing = wrappedGetFlights.get(raw);
  if (existing) return existing;
  const wrapped = wrap(raw);
  wrappedGetFlights.set(raw, wrapped);
  return wrapped;
}

export async function resolveReferences(sessionIds: readonly string[]): Promise<SessionReference[]> {
  return wrap(window.electronAPI.localDb.sessions.resolveReferences(Array.from(sessionIds)));
}

export async function restoreIfArchived(
  id: string,
  expected: Pick<Session, 'workingDir' | 'workspaceKind' | 'remoteHostId'>,
): Promise<Session | null> {
  invalidateLocalSessionReadFlight(id);
  try {
    return await wrap(
      window.electronAPI.localDb.sessions.restoreIfArchived(id, {
        workingDir: expected.workingDir,
        workspaceKind: expected.workspaceKind,
        remoteHostId: expected.remoteHostId ?? null,
      }),
    );
  } finally {
    invalidateLocalSessionReadFlight(id);
  }
}

export async function update(
  id: string,
  patch: {
    title?: string;
    workingDir?: string;
    workspaceKind?: WorkspaceKind;
    model?: string;
    effort?: string;
    permissionMode?: string;
    fastMode?: boolean | 'ultrafast';
    planModeEnabled?: boolean;
    sdkSessionId?: string | null;
    totalTokenUsage?: number;
    totalCostUsd?: number;
    contextTokens?: number;
    contextWindow?: number;
    contextWindowBudget?: number | null;
    clearedAt?: string | null;
    pinnedAt?: string | null;
    status?: SessionStatus;
    deleteTarget?: SessionDeleteTarget;
    discardWorktreeChanges?: true;
    orcaRole?: OrcaRole | null;
    extraDirs?: string[];
    writableDirs?: string[];
    providerId?: string | null;
    notificationsMuted?: boolean;
    snoozedUntil?: string | null;
    inboxHandled?: string | null | { reopen: string };
  },
): Promise<Session> {
  invalidateLocalSessionReadFlight(id);
  try {
    return await wrap(window.electronAPI.localDb.sessions.update(id, patch));
  } finally {
    invalidateLocalSessionReadFlight(id);
  }
}

export async function patchMeta(
  sessionId: string,
  patch: {
    status?: SessionStatus;
    title?: string;
    pinnedAt?: string | null;
    notificationsMuted?: boolean;
    snoozedUntil?: string | null;
    inboxHandled?: string | null | { reopen: string };
  },
  target?: SessionStatusWriteTarget,
): Promise<Session> {
  if (patch.notificationsMuted !== undefined) {
    return update(sessionId, { notificationsMuted: patch.notificationsMuted });
  }
  const deviceId = target ? (target.kind === 'device-link' ? target.deviceId : undefined) : getStickySessionDeviceId(sessionId);
  if (deviceId) {
    return wrap(
      window.electronAPI.deviceLink.invoke(deviceId, 'local-db:sessions:patch-meta', [
        sessionId,
        patch,
      ]) as Promise<Session>,
    );
  }
  return update(sessionId, patch);
}

export async function resolveStatusWriteTarget(
  sessionId: string,
): Promise<SessionStatusWriteTarget> {
  const deviceId = getStickySessionDeviceId(sessionId);
  if (!deviceId) return { kind: 'local' };

  try {
    const state = await window.electronAPI.deviceLink.getState();
    if (!state.disabledControlDeviceIds?.includes(deviceId)) {
      return { kind: 'device-link', deviceId };
    }
  } catch {
    return { kind: 'device-link', deviceId };
  }

  try {
    await get(sessionId);
    return { kind: 'local' };
  } catch {
    return { kind: 'device-link', deviceId };
  }
}

export async function setStatus(
  sessionId: string,
  status: SessionStatus,
  target?: SessionStatusWriteTarget,
  discardWorktreeChanges?: true,
  deleteTarget?: SessionDeleteTarget,
): Promise<Session> {
  const patch = status === 'archived' ? { status, pinnedAt: null, ...(discardWorktreeChanges && { discardWorktreeChanges }) }
    : { status };
  const resolvedTarget = target ?? (await resolveStatusWriteTarget(sessionId));
  if (resolvedTarget.kind === 'local') return update(sessionId, deleteTarget ? { ...patch, deleteTarget } : patch);
  return wrap(patchSessionWithDeleteTarget(patch, deleteTarget, body =>
    window.electronAPI.deviceLink.invoke(
      resolvedTarget.deviceId,
      'local-db:sessions:patch-meta',
      [sessionId, body],
    ) as Promise<Session>,
  ));
}

export async function touchUserSend(id: string, atMs: number, owner: DataOwnerGeneration): Promise<void> {
  invalidateLocalSessionReadFlight(id);
  try {
    return await wrap(window.electronAPI.localDb.sessions.touchUserSend(id, atMs, { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation }));
  } finally {
    if (isDataOwnerGenerationCurrent(owner)) invalidateLocalSessionReadFlight(id);
  }
}

export async function forkAtMessage(
  sourceSessionId: string,
  messageClientId: string,
): Promise<Session> {
  return wrap(
    makerApiFor(sourceSessionId).fork(sourceSessionId, messageClientId) as Promise<Session>,
  );
}

export async function getForkCapabilities(sourceSessionId: string, messageClientId?: string): Promise<{ forkRequestVersion?: number; historyHandoff?: boolean; forkTeamContext?: boolean; handoffMembers?: string[] }> {
  try {
    return await wrap(makerApiFor(sourceSessionId).fork({ action: 'capabilities', sourceSessionId, messageClientId })) as { forkRequestVersion?: number; historyHandoff?: boolean; forkTeamContext?: boolean; handoffMembers?: string[] };
  } catch (error) {
    const code = error instanceof ApiError ? error.code : undefined;
    if (code === 'INVALID_PARAMS' || code === 'CHANNEL_NOT_ALLOWED' || code === 'UNSUPPORTED_CAPABILITY') return {};
    throw error;
  }
}

export async function requestFork(request: ForkRequest): Promise<ForkClientReceipt<Session>> {
  return recoverForkRequest(request, async value => {
    const result = await wrap(makerApiFor(value.sourceSessionId).fork(value)) as ForkReceipt<Session>;
    if (!result || !['not-sent', 'pending', 'unknown', 'failed', 'complete'].includes(result.state)) {
      throw new ApiError('UNSUPPORTED_CAPABILITY', 0, 'Update Cindy on the task computer to recover this fork');
    }
    return result;
  });
}

export async function forkStripEncrypted(sourceSessionId: string): Promise<Session> {
  return wrap(
    makerApiFor(sourceSessionId).forkStripEncrypted(sourceSessionId) as Promise<Session>,
  );
}

export async function rewindPreview(
  sessionId: string,
  clientId: string,
): Promise<RewindFilesResultPayload> {
  return wrap(makerApiFor(sessionId).rewindPreview(sessionId, clientId));
}

export async function rewindCommit(
  sessionId: string,
  clientId: string,
  opts?: { requireLatestUser?: boolean; stopIfRunning?: boolean; allowFileRestore?: boolean; confirmedBatchClientIds?: readonly string[] },
): Promise<Session> {
  return wrap(
    makerApiFor(sessionId).rewindCommit(sessionId, clientId, opts) as Promise<Session>,
  );
}

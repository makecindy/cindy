import { isOwnedWorkerReply, ownedWorkerRequestSignature, ownedWorkerRetainedPath, parseOwnedWorkerReady, readOwnedWorkerCreationFailure, type LeadOwnedWorker, type OwnedWorkerLedger } from './orcaRemoteWorkerWorktreeCore.js';
import { createId } from '@paralleldrive/cuid2';
import { readInputDeliveryReceipts } from '../localDb/agentInputQueueSnapshots.js';
import {
  DeviceLinkError,
  isLegacyRemoteChannelDenial,
  parseOrcaArchiveTarget,
  ORCA_REMOTE_WORKER_ARCHIVE_CHANNEL,
  ORCA_REMOTE_WORKER_CAPS_CHANNEL,
  ORCA_REMOTE_WORKER_MODELS_CHANNEL,
  ORCA_REMOTE_WORKER_OPEN_CHANNEL,
  ORCA_REMOTE_WORKER_WORKTREE_CHANNEL,
  type InvokeResultPayload,
  type OrcaExecutionDeviceView,
  type OrcaRemoteWorkerCaps,
  type OrcaRemoteWorkerModelsRequest,
  type OrcaRemoteWorkerModelsResult,
  type OrcaRemoteWorkerOpenResult as DeviceOpenResult,
  type OrcaRemoteWorkerWorktreeRequest,
} from '@cindy/device-link';
import { isMobilePlatform } from '@cindy/maker-shared/device-list';
import type { EngineKind } from '@cindy/maker-core';

import type { DeviceLinkDeviceView } from '../../shared/deviceLinkIpc.js';
import {
  archiveSingleWorkerSession,
  getRemoteWorkerByProxySession,
  getActiveTeamByLead,
  getTeamById,
  settleOwnedRemoteWorkerRegistration,
  readOwnedRemoteWorkerRegistration,
  listActiveRemoteWorkers,
  listUnreleasedEndedRemoteWorkers,
  markWorkerRemoteReleased,
  markWorkerRemoteStopConfirmed,
  getWorkerRemoteReleaseState,
  saveWorkerRemoteReport,
  saveRemoteWorkerOpen,
  removeRemoteWorkerOpen,
  listOrphanRemoteWorkerOpens,
  addRemoteWorker,
  removeWorker,
} from '../localDb/orcaTeamStore.js';
import { createHostSendFailure } from '../maker-host/send-outcome.js';
import {
  agentDeviceCatalogFailure,
  type OrcaRemoteWorkerOpenResult,
  type OrcaWorkerCreationDeps,
  type OrcaWorkerCreationErrorCode,
} from './orcaWorkerCreationService.js';
import {
  createOrcaRemoteWorkerRuntime,
  type OrcaRemoteWorkerRuntimeDeps,
  type OrcaRemoteWorkerRuntime,
  type RemoteWorkerTurnEnd,
} from './orcaRemoteWorkerRuntime.js';
import type { OrcaTeamService, OrcaTeamServiceDeps } from './orcaTeamService.js';
import { runAcceptedRollback } from './acceptedCallbackRunner.js';
import {
  readRemoteWorkerCompanion,
  removeRemoteWorkerCompanion,
  saveRemoteWorkerCompanion,
} from './orcaRemoteCompanionStore.js';

const CAPS_PROBE_TIMEOUT_MS = 5_000;
const RELEASE_RETRY_MS = 5 * 60_000;
const EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
const REMOTE_DIR_ERRORS = new Set([
  'REMOTE_WORKDIR_NOT_FOUND',
  'REMOTE_WORKDIR_NOT_DIRECTORY',
  'REMOTE_WORKDIR_INVALID',
  'REMOTE_WORKDIR_UNAVAILABLE',
]);

export interface OrcaRemoteWorkersDeps {
  getOwnerToken?(): unknown;
  ownedWorktrees?: {
    ledger(): OwnedWorkerLedger;
    captureWrite(): () => void;
    withLeadLock<T>(id: string, run: () => Promise<T>): Promise<T>;
    invoke(deviceId: string, request: OrcaRemoteWorkerWorktreeRequest, preSend: () => void): Promise<InvokeResultPayload>;
  };
  runInBackground?<T>(run: () => T): T;
  remoteInvoke(deviceId: string, channel: string, args: unknown[]): Promise<InvokeResultPayload>;
  listDevices(): Promise<{ devices: DeviceLinkDeviceView[]; stale?: boolean; partial?: boolean; accountDirectory?: boolean }>;
  getTeamService(): OrcaTeamService | null;
  notifyBlockedInput: OrcaRemoteWorkerRuntimeDeps['notifyBlockedInput'];
  broadcastOrcaWorkerChanged(leadSessionId: string): void;
  readLeadTitle(leadSessionId: string): Promise<string>;
  resolveSenderMessageClientId?(sessionId: string): Promise<string | undefined>;
  log: {
    info(message: string, fields?: Record<string, unknown>): void;
    warn(message: string, fields?: Record<string, unknown>): void;
  };
}

export interface OrcaExecutionDirectory {
  devices: OrcaExecutionDeviceView[];
  authoritative: boolean;
}

export async function invokeDeviceValue(
  remoteInvoke: OrcaRemoteWorkersDeps['remoteInvoke'],
  deviceId: string,
  channel: string,
  args: unknown[],
): Promise<unknown> {
  let result: InvokeResultPayload;
  try {
    result = await remoteInvoke(deviceId, channel, args);
  } catch (err) {
    if (err instanceof DeviceLinkError) {
      throw Object.assign(new Error(`[${err.code}] ${err.message}`), {
        inFlight: err.inFlight === true,
      });
    }
    throw err;
  }
  if (result.ok) return result.result;
  const code =
    result.error.code === 'IPC_ERROR'
      ? (/^\[([A-Z_]+)\]/.exec(result.error.message)?.[1] ?? 'IPC_ERROR')
      : result.error.code;
  const prefix = `[${code}]`;
  throw new Error(result.error.message.startsWith(prefix) ? result.error.message : `${prefix} ${result.error.message}`);
}

function codeOf(err: unknown): string | null {
  const message = err instanceof Error ? err.message : String(err);
  return /^\[([A-Z_]+)\]/.exec(message)?.[1] ?? null;
}

function isLegacyChannelNotAllowedError(err: unknown): boolean {
  return isLegacyRemoteChannelDenial(codeOf(err), err instanceof Error ? err.message : String(err));
}

class OwnedWorkerArchiveError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

export function workerArchiveFailure(err: unknown) {
  const code = err instanceof OwnedWorkerArchiveError ? codeOf(err) : null;
  const errorCode = code === 'ACCESS_REVOKED' || code === 'REMOTE_DISABLED' || code === 'DEVICE_LINK_CONTROL_DISABLED' ? 'PERMISSION_DENIED'
    : code === 'PERMISSION_DENIED' || code === 'DELIVERY_UNKNOWN' || code === 'UNSUPPORTED_CAPABILITY' ? code : 'INTERNAL';
  return {
    ok: false as const, errorCode,
    message: err instanceof Error ? err.message : String(err),
  };
}

export function isExecutionDeviceCandidate(device: DeviceLinkDeviceView): boolean {
  return (
    device.online &&
    device.remoteControlEnabled &&
    device.controlEnabled &&
    !device.isSelf &&
    !isMobilePlatform(device.platform)
  );
}

export function createOrcaRemoteWorkers(deps: OrcaRemoteWorkersDeps) {
  const deviceNames = new Map<string, string>();
  const opening = new Set<string>();
  const endedWithoutLedgerUpdate = new Map<string, unknown>();
  const releases = new Map<string, Promise<void>>();
  const backgroundOwnedReleases = new Map<string, Promise<void>>();
  const lastOwnedRetryFailureCode = new Map<string, string>();
  const explicitOwnedSettlements = new Map<string, Set<symbol>>();
  const endingOwnedTeams = new Map<string, Set<symbol>>();
  const creationOwners = new Map<string, unknown>();
  const openLocks = new Map<string, Promise<unknown>>();
  let releaseRetryTimer: ReturnType<typeof setInterval> | null = null;
  let startInFlight: { owner: unknown; promise: Promise<void> } | null = null;
  const trackToken = (map: Map<string, Set<symbol>>, key: string): () => void => {
    const token = Symbol();
    let set = map.get(key);
    if (!set) {
      set = new Set();
      map.set(key, set);
    }
    set.add(token);
    return () => {
      set.delete(token);
      if (set.size === 0 && map.get(key) === set) map.delete(key);
    };
  };
  const runInBackground = <T>(run: () => T): T => deps.runInBackground ? deps.runInBackground(run) : run();
  const ownerToken = () => (deps.getOwnerToken ? deps.getOwnerToken() : deps);
  let activeOwner: unknown = ownerToken();
  const ownerCurrent = () => activeOwner === ownerToken();
  const assertOwner = (owner: unknown) => {
    if (owner !== ownerToken() || owner !== activeOwner)
      throw new Error('remote worker owner changed');
  };
  const invoke = async (deviceId: string, channel: string, args: unknown[]) => {
    const owner = ownerToken();
    if (!ownerCurrent()) throw new Error('remote worker owner changed');
    const value = await invokeDeviceValue(deps.remoteInvoke, deviceId, channel, args);
    if (owner !== ownerToken()) throw new Error('remote worker owner changed');
    return value;
  };
  const nameOf = (deviceId: string) => deviceNames.get(deviceId) || '另一台电脑';

  async function withOpenLock<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    const previous = openLocks.get(sessionId) ?? Promise.resolve();
    const operation = previous.catch(() => undefined).then(task);
    openLocks.set(sessionId, operation);
    try {
      return await operation;
    } finally {
      if (openLocks.get(sessionId) === operation) openLocks.delete(sessionId);
    }
  }

  const runtime: OrcaRemoteWorkerRuntime = createOrcaRemoteWorkerRuntime({
    createReportId: createId,
    readLeadReportReceipt: async (lead, clientId) => (await readInputDeliveryReceipts(lead, [clientId]))[0]?.state ?? 'unknown',
    captureReportedTurn: (sessionId) => {
      const service = deps.getTeamService();
      const capture = service?.captureWorkerTerminalTurn(sessionId);
      const owner = ownerToken();
      return async commit => {
        assertOwner(owner);
        if (!service || !capture) throw new Error('remote worker team unavailable');
        await service.settleReportedWorker(capture, commit);
      };
    },
    invoke,
    deviceName: nameOf,
    saveReport: saveWorkerRemoteReport,
    isOwnerCurrent: ownerCurrent,
    notifyBlockedInput: deps.notifyBlockedInput,
    onTurnStarted: async (proxySessionId) => {
      await deps.getTeamService()?.handleWorkerTurnStarted(proxySessionId);
    },
    captureTurnEnded: (proxySessionId) => {
      const service = deps.getTeamService();
      const capture = service?.captureWorkerTerminalTurn(proxySessionId);
      const owner = ownerToken();
      return async (turn: RemoteWorkerTurnEnd, remoteReport) => {
        if (!service || !capture || owner !== ownerToken()) return false;
        await service.handleWorkerTerminalTurn({
          sessionId: proxySessionId,
          status: turn.status,
          finalText: turn.finalText,
          capture,
          remoteReport,
          ...(turn.diagnostic ? { diagnostic: turn.diagnostic } : {}),
        });
        return (
          owner === ownerToken() &&
          service.captureWorkerTerminalTurn(proxySessionId).autoBridgeIdentity !==
            capture.autoBridgeIdentity
        );
      };
    },
    onWorkerStateChanged: deps.broadcastOrcaWorkerChanged,
    now: Date.now,
    setTimeout: (fn, ms) => {
      const handle = runInBackground(() => setTimeout(fn, ms));
      handle.unref?.();
      return handle;
    },
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    log: deps.log,
  });

  async function refreshDirectory() {
    const directory = await deps.listDevices();
    for (const device of directory.devices) if (device.name) deviceNames.set(device.deviceId, device.name);
    return directory;
  }

  async function refreshDeviceNames(): Promise<DeviceLinkDeviceView[]> {
    return (await refreshDirectory()).devices;
  }

  async function probeSupported(deviceId: string): Promise<OrcaRemoteWorkerCaps | false | null> {
    try {
      const caps = await Promise.race([
        invoke(deviceId, ORCA_REMOTE_WORKER_CAPS_CHANNEL, []),
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error('[INVOKE_TIMEOUT] caps probe timed out')),
            CAPS_PROBE_TIMEOUT_MS,
          ).unref?.(),
        ),
      ]);
      return caps && typeof caps === 'object' && 'version' in caps && caps.version === 1
        ? caps as OrcaRemoteWorkerCaps : false;
    } catch (err) {
      return isLegacyChannelNotAllowedError(err) ? false : null;
    }
  }

  async function listExecutionDirectory(): Promise<OrcaExecutionDirectory> {
    const directory = await refreshDirectory();
    const candidates = directory.devices.filter(isExecutionDeviceCandidate);
    const supported = await Promise.all(candidates.map(device => probeSupported(device.deviceId)));
    const devices = candidates.flatMap((device, index) => {
      const caps = supported[index];
      if (caps === null) return [];
      return [{
        deviceId: device.deviceId,
        name: device.name,
        platform: device.platform,
        supported: caps !== false,
        ...(caps && caps.agentDevice === true ? { supportsAgentDevice: true } : {}),
        ...(caps && caps.modelGroup === true ? { supportsModelGroup: true } : {}),
        ...(caps && caps.companionWorker === true ? { supportsCompanionWorker: true } : {}),
      }];
    }).sort((a, b) => Number(b.supported) - Number(a.supported) || a.name.localeCompare(b.name));
    return { devices, authoritative: directory.stale !== true && directory.partial !== true };
  }

  function releaseAndMark(row: {
    workerId: string;
    deviceId: string;
    remoteSessionId: string;
    remoteStopConfirmedAt?: number | null;
  }, check?: () => void): Promise<void> {
    if ('worktreeBranch' in row && row.worktreeBranch) return Promise.resolve();
    const existing = releases.get(row.workerId);
    if (existing) return existing;
    const owner = ownerToken();
    const allowed = () => {
      if (owner !== ownerToken()) return false;
      check?.();
      return true;
    };
    const operation = (async () => {
      if (!ownerCurrent() || !allowed()) return;
      const phase = await getWorkerRemoteReleaseState(row.workerId);
      if (!phase || phase.remoteReleasedAt || !allowed()) return;
      if (!phase.remoteStopConfirmedAt) {
        if (!(await runtime.abortRemote(row)) || !allowed()) return;
        await markWorkerRemoteStopConfirmed(row.workerId);
      }
      if (!allowed()) return;
      if (await runtime.release(row)) {
        if (allowed()) {
          await markWorkerRemoteReleased(row.workerId);
          if (phase.removeAfterRelease && allowed()) await removeWorker(row.workerId);
        }
      }
    })();
    releases.set(row.workerId, operation);
    return operation.finally(() => {
      if (releases.get(row.workerId) === operation) releases.delete(row.workerId);
    });
  }

  function openedWorkerResult(
    input: Parameters<NonNullable<OrcaWorkerCreationDeps['openRemoteWorker']>>[0],
    opened: DeviceOpenResult, remoteSessionId: string, owner: unknown, ownedEntry?: LeadOwnedWorker, recovered = false,
  ): OrcaRemoteWorkerOpenResult {
    const proxySessionId = ownedEntry?.proxySessionId ?? createId();
    const agent: EngineKind = opened.agentKind ?? input.agent;
    assertOwner(owner);
    const proxySession = {
      title: input.title,
      agentKind: agent === 'claude-code' ? 'cc' : agent,
      model: opened.model || input.model || '',
      effort: opened.effort !== undefined
        ? opened.effort
        : input.effort && EFFORTS.has(input.effort) ? input.effort : null,
      permissionMode: input.permissionMode,
      fastMode: opened.fastMode ?? (input.fast ?? false),
      ...(opened.providerId !== undefined || input.providerId ? { providerId: opened.providerId ?? input.providerId ?? null } : {}),
      ...(opened.agentDeviceId !== undefined ? { agentDeviceId: opened.agentDeviceId } : {}),
    };
    creationOwners.set(proxySessionId, owner);
    return {
      ok: true,
      proxySessionId,
      proxySession,
      ...(ownedEntry?.ready ? { worktree: { branch: ownedEntry.ready.branch, path: opened.workingDir }, recovered } : {}),
      remoteSessionId: opened.sessionId || remoteSessionId,
      agent,
      model: opened.model,
      workingDir: opened.workingDir,
      ...(opened.agentDeviceId !== undefined ? { agentDeviceId: opened.agentDeviceId } : {}),
      ...(opened.providerId !== undefined ? { providerId: opened.providerId } : {}),
      ...(opened.companion ? { companion: opened.companion } : {}),
    };
  }

  function readOwnedByProxy(proxySessionId: string, required = true): LeadOwnedWorker | undefined {
    const records = required ? deps.ownedWorktrees?.ledger().read().lead : readOwnedRecordsForCleanup();
    return records && Object.values(records).find(entry => entry.proxySessionId === proxySessionId);
  }

  function findPendingOwnedWorker(input: { teamId: string; label: string }, required = true): LeadOwnedWorker | undefined {
    try {
      const ledger = deps.ownedWorktrees?.ledger().read();
      return ledger && Object.values(ledger.lead).find(entry =>
        (entry.phase === 'opening' || entry.phase === 'archiving') && entry.teamId === input.teamId && entry.label === input.label);
    } catch (error) {
      if (required) throw error;
    }
  }

  function unconfirmedWorker(entry: LeadOwnedWorker, context?: string) {
    return { ok: false as const, errorCode: 'DELIVERY_UNKNOWN' as const,
      message: `${context ? context + ' ' : ''}原 Worker ${entry.workerId} 的结果仍未确认。请按原编号核对或归档，尚未派发首条任务。` };
  }

  function readOwnedRecordsForCleanup() {
    try {
      return deps.ownedWorktrees?.ledger().read().lead;
    } catch (error) {
      deps.log.warn('Worker worktree ledger unavailable for cleanup', { code: codeOf(error) });
    }
  }

  async function settleOwnedWorker(
    entry: LeadOwnedWorker,
    beforeMutation?: () => Promise<void>,
    finishRegisteredArchive?: (check: () => void) => Promise<number>,
    options?: { background?: boolean },
  ) {
    const owner = ownerToken();
    const untrackExplicit = options?.background ? null : trackToken(explicitOwnedSettlements, entry.sessionId);
    try {
      return await withOpenLock(entry.sessionId, () => settleOwnedWorkerLocked(owner, entry, beforeMutation, finishRegisteredArchive));
    } catch (error) {
      throw new OwnedWorkerArchiveError(error);
    } finally {
      untrackExplicit?.();
    }
  }

  async function settleOwnedWorkerLocked(
    owner: unknown,
    entry: LeadOwnedWorker,
    beforeMutation?: () => Promise<void>,
    finishRegisteredArchive?: (check: () => void) => Promise<number>,
  ) {
    assertOwner(owner);
    const ports = deps.ownedWorktrees;
    if (!ports) throw new Error('[UNSUPPORTED_CAPABILITY] Worker worktree cleanup is unavailable');
    const ledger = ports.ledger();
    const writeCheck = ports.captureWrite();
    const check = () => {
      assertOwner(owner);
      writeCheck();
    };
    const current = ledger.read().lead[entry.sessionId];
    if (!current || current.workerId !== entry.workerId || current.teamId !== entry.teamId ||
        current.proxySessionId !== entry.proxySessionId || current.deviceId !== entry.deviceId)
      throw new Error('[PRECONDITION_FAILED] Worker worktree registration changed');
    if (current.phase === 'archived') {
      let withdrawn = 0;
      if (current.ready && finishRegisteredArchive) {
        const local = await readOwnedRemoteWorkerRegistration(current);
        check();
        if (local !== 'missing' && local !== 'archived') {
          throw new Error('[PRECONDITION_FAILED] Local Worker registration changed');
        }
        if (local === 'archived') {
          await beforeMutation?.();
          check();
          withdrawn = await finishRegisteredArchive(check);
          check();
        }
      }
      return { retainedWorktreePath: current.retainedWorktreePath, withdrawn };
    }
    entry = current;
    await beforeMutation?.();
    check();
    const next: LeadOwnedWorker = { ...entry, phase: 'archiving' };
    if (entry.phase !== 'archiving') {
      ledger.update(draft => { draft.lead[entry.sessionId] = next; }, check);
    }
    const { sessionId, workerId, leadSessionId, teamId } = entry;
    const receipt = await invokeDeviceValue((device, _channel, args) =>
      ports.invoke(device, args[0] as OrcaRemoteWorkerWorktreeRequest, check), entry.deviceId,
      ORCA_REMOTE_WORKER_WORKTREE_CHANNEL, [{ action: entry.ready ? 'archive' : 'abandon', sessionId, workerId, leadSessionId, teamId }])
      .catch(error => {
        const code = codeOf(error);
        if (code === 'INVOKE_TIMEOUT' || code === 'LINK_NOT_OPEN' || code === 'PEER_RESET' || code === 'DEVICE_OFFLINE' ||
            code === 'NOT_CONNECTED' || code === 'DEVICE_LINK_NOT_CONNECTED') {
          throw new Error(`[DELIVERY_UNKNOWN] 原 Worker ${workerId} 的清理结果尚未确认，请用原编号重试。`, { cause: error });
        }
        throw error;
      });
    check();
    if (isOwnedWorkerReply(receipt, entry) && receipt.state === 'pending' && receipt.reason === 'checkout-identity-unconfirmed') {
      throw new Error(`[DELIVERY_UNKNOWN] 原 Worker ${workerId} 的检出身份无法确认，目录已保留待确认。`);
    }
    if (!isOwnedWorkerReply(receipt, entry) || (receipt.state !== 'archived' && receipt.state !== 'abandoned')) {
      throw new Error('[DELIVERY_UNKNOWN] Worker worktree cleanup not confirmed. Check the original Worker ID.');
    }
    const retainedWorktreePath = receipt.state === 'abandoned' && receipt.retainedWorktreePath !== undefined
      ? ownedWorkerRetainedPath(receipt.retainedWorktreePath) ?? null : undefined;
    const local = await readOwnedRemoteWorkerRegistration(entry);
    check();
    if (local === 'changed') throw new Error('[PRECONDITION_FAILED] Local Worker registration changed');
    let withdrawn = 0;
    if (local !== 'missing') {
      await settleOwnedRemoteWorkerRegistration(entry, check);
      check();
      if (finishRegisteredArchive) {
        await beforeMutation?.();
        check();
        withdrawn = await finishRegisteredArchive(check);
        check();
      }
    }
    runtime.untrack(entry.proxySessionId);
    ledger.update(draft => { draft.lead[entry.sessionId] = { ...next, phase: 'archived', leadTitle: undefined, retainedWorktreePath }; }, check);
    return { retainedWorktreePath, withdrawn };
  }

  const isEndedTeamStatus = (status: unknown): boolean =>
    status === 'completed' || status === 'cancelled' || status === 'failed';

  async function listEndedOwnedWorkers(
    owner: unknown,
    deviceId?: string,
  ): Promise<LeadOwnedWorker[]> {
    const records = readOwnedRecordsForCleanup();
    if (!records) return [];
    const candidates = Object.values(records).filter(
      entry =>
        entry.phase !== 'archived'
        && (!deviceId || entry.deviceId === deviceId)
        && !endingOwnedTeams.has(entry.teamId),
    );
    if (candidates.length === 0) return [];
    const teamCache = new Map<string, Awaited<ReturnType<typeof getTeamById>> | null>();
    const ended: LeadOwnedWorker[] = [];
    for (const entry of candidates) {
      if (owner !== ownerToken() || !ownerCurrent()) return [];
      if (endingOwnedTeams.has(entry.teamId)) continue;
      let team = teamCache.get(entry.teamId);
      if (team === undefined) {
        team = await getTeamById(entry.teamId).catch((err) => {
          const failureCode = codeOf(err) ?? 'TEAM_LOOKUP_FAILED';
          const lookupKey = `team:${entry.teamId}`;
          if (lastOwnedRetryFailureCode.get(lookupKey) !== failureCode) {
            lastOwnedRetryFailureCode.set(lookupKey, failureCode);
            deps.log.warn('orca remote worker: owned worktree team lookup failed', {
              teamId: entry.teamId,
              code: failureCode,
            });
          }
          return null;
        });
        if (owner !== ownerToken() || !ownerCurrent()) return [];
        if (team !== null) lastOwnedRetryFailureCode.delete(`team:${entry.teamId}`);
        teamCache.set(entry.teamId, team);
      }
      if (!team || !isEndedTeamStatus(team.status)) continue;
      ended.push(entry);
    }
    return ended;
  }

  function retryEndedOwnedWorker(entry: LeadOwnedWorker, owner: unknown): Promise<void> {
    if (owner !== ownerToken() || !ownerCurrent()) return Promise.resolve();
    if (endingOwnedTeams.has(entry.teamId) || explicitOwnedSettlements.has(entry.sessionId)) {
      return Promise.resolve();
    }
    const existing = backgroundOwnedReleases.get(entry.sessionId);
    if (existing) return existing;
    if (openLocks.has(entry.sessionId)) return Promise.resolve();
    const op = settleOwnedWorker(
      entry,
      async () => {
        assertOwner(owner);
        if (endingOwnedTeams.has(entry.teamId) || explicitOwnedSettlements.has(entry.sessionId)) {
          throw new Error('[PRECONDITION_FAILED] Worker worktree archive is already in progress');
        }
        const team = await getTeamById(entry.teamId);
        assertOwner(owner);
        if (!team || !isEndedTeamStatus(team.status)) {
          throw new Error('[PRECONDITION_FAILED] Worker team is still active');
        }
      },
      undefined,
      { background: true },
    )
      .then(() => {
        lastOwnedRetryFailureCode.delete(entry.sessionId);
      })
      .catch((err) => {
        const failureCode = codeOf(err) ?? 'UNKNOWN';
        if (lastOwnedRetryFailureCode.get(entry.sessionId) !== failureCode) {
          lastOwnedRetryFailureCode.set(entry.sessionId, failureCode);
          deps.log.warn('orca remote worker: owned worktree archive retry failed', {
            workerId: entry.workerId,
            code: failureCode,
          });
        }
      })
      .finally(() => {
        if (backgroundOwnedReleases.get(entry.sessionId) === op) {
          backgroundOwnedReleases.delete(entry.sessionId);
        }
      });
    backgroundOwnedReleases.set(entry.sessionId, op);
    return op;
  }

  async function retryPendingReleases(
    directoryRead?: Promise<Awaited<ReturnType<OrcaRemoteWorkersDeps['listDevices']>> | null>,
    deviceId?: string,
    includeOwned = true,
  ): Promise<void> {
    const owner = ownerToken();
    if (!ownerCurrent()) return;
    const allRows = await listUnreleasedEndedRemoteWorkers().catch(() => []);
    if (owner !== ownerToken() || !ownerCurrent()) return;
    const rows = allRows.filter(
      row => !row.worktreeBranch && (!deviceId || row.deviceId === deviceId),
    );
    const ownedEntries = includeOwned ? await listEndedOwnedWorkers(owner, deviceId) : [];
    if (owner !== ownerToken() || !ownerCurrent()) return;
    const directory = rows.length > 0 || ownedEntries.length > 0
      ? await (directoryRead ?? deps.listDevices().catch(() => null)) : null;
    if (owner !== ownerToken() || !ownerCurrent()) return;
    const listedDeviceIds = directory?.accountDirectory === true && !directory.stale && !directory.partial
      ? new Set(directory.devices.map(device => device.deviceId)) : null;
    await Promise.all([
      ...rows.filter(row => !listedDeviceIds || listedDeviceIds.has(row.deviceId)).map((row) =>
        releaseAndMark(row).catch((err) =>
          deps.log.warn('orca remote worker: release retry failed', {
            workerId: row.workerId,
            err: String(err),
          }),
        ),
      ),
      ...ownedEntries
        .filter(entry => !listedDeviceIds || listedDeviceIds.has(entry.deviceId))
        .map(entry => retryEndedOwnedWorker(entry, owner)),
    ]);
    const orphans = await listOrphanRemoteWorkerOpens().catch(() => []);
    if (owner !== ownerToken() || !ownerCurrent()) return;
    for (const row of orphans) {
      if (deviceId && row.deviceId !== deviceId) continue;
      if (opening.has(row.remoteSessionId) || owner !== ownerToken() || !ownerCurrent()) continue;
      try {
        await withOpenLock(row.remoteSessionId, async () => {
          assertOwner(owner);
          if (opening.has(row.remoteSessionId)) return;
          const [candidate] = await listOrphanRemoteWorkerOpens(row.remoteSessionId);
          assertOwner(owner);
          if (!candidate) return;
          const session = await invoke(row.deviceId, 'local-db:sessions:get', [
            row.remoteSessionId,
          ]);
          if (session) {
            if (await runtime.release(row)) {
              if (owner === ownerToken()) await removeRemoteWorkerOpen(row.remoteSessionId);
            }
          } else if (Date.now() - row.createdAt > 24 * 60 * 60_000) {
            if (owner === ownerToken()) await removeRemoteWorkerOpen(row.remoteSessionId);
          }
        });
      } catch {
      }
    }
  }

  async function restore(owner: unknown): Promise<void> {
    if (activeOwner !== owner) {
      releases.clear();
      backgroundOwnedReleases.clear();
      lastOwnedRetryFailureCode.clear();
      opening.clear();
    }
    activeOwner = owner;
    runtime.reset();
    if (releaseRetryTimer) clearInterval(releaseRetryTimer);
    releaseRetryTimer = null;
    const rows = await listActiveRemoteWorkers();
    if (owner !== ownerToken() || owner !== activeOwner) return;
    for (const row of rows) {
      if (row.pendingReport)
        deps.getTeamService()?.restoreWorkerPendingReport(row.proxySessionId, row);
      runtime.track(row);
    }
    const directoryRead = refreshDirectory().catch(() => null);
    void retryPendingReleases(directoryRead);
    releaseRetryTimer = setInterval(() => void retryPendingReleases(), RELEASE_RETRY_MS);
    releaseRetryTimer.unref?.();
  }

  return {
    runtime,
    runReportDelivery: runtime.runReportDelivery,
    captureReportSettlement(sessionId: string, reportedInputClientIds: readonly string[]): () => Promise<void> {
      const service = deps.getTeamService();
      const capture = service?.captureWorkerTerminalTurn(sessionId);
      const settle = service && capture
        ? runtime.captureReportSettlement(sessionId, reportedInputClientIds, commit => service.settleReportedWorker(capture, commit))
        : undefined;
      return async () => {
        await settle?.();
      };
    },

    start,
    isRemoteWorker,

    stop(): void {
      activeOwner = Symbol('stopped');
      runtime.stop();
      if (releaseRetryTimer) clearInterval(releaseRetryTimer);
      releaseRetryTimer = null;
    },

    deviceName: nameOf,
    workerStatusProjection(proxySessionId: string, deviceId: string) {
      const workingDir = runtime.workingDir(proxySessionId);
      const modelIdentity = runtime.modelIdentity(proxySessionId);
      const companion = readRemoteWorkerCompanion(proxySessionId, deviceId);
      return {
        deviceName: nameOf(deviceId),
        reachable: runtime.isReachable(proxySessionId),
        isTurnRunning: runtime.get(proxySessionId)?.deviceId === deviceId && runtime.isTurnRunning(proxySessionId, 'confirmed'),
        ...(workingDir ? { workingDir } : {}),
        ...(modelIdentity ? { modelIdentity } : {}),
        ...(companion
          ? {
              bot: {
                id: companion.id,
                name: companion.name,
                avatar: companion.avatar ?? '',
                avatarColor: companion.avatarColor ?? '',
              },
            }
          : {}),
      };
    },

    listExecutionDirectory,
    async listExecutionDevices(): Promise<OrcaExecutionDeviceView[]> {
      return (await listExecutionDirectory()).devices;
    },
    async readModels(deviceId: string, request: OrcaRemoteWorkerModelsRequest): Promise<OrcaRemoteWorkerModelsResult> {
      const owner = ownerToken();
      assertOwner(owner);
      const devices = await refreshDeviceNames();
      assertOwner(owner);
      if (!devices.some(device => device.deviceId === deviceId && isExecutionDeviceCandidate(device))) {
        throw new Error('[REMOTE_AGENT_DEVICE_UNREACHABLE] Worker execution computer is unavailable');
      }
      if (request.snapshotOnly || request.omitLocations) {
        const caps = await probeSupported(deviceId);
        assertOwner(owner);
        if (!caps || caps.modelCatalogSnapshot !== true)
          throw new Error('[UNSUPPORTED_CAPABILITY] The execution computer does not support model catalog snapshots');
      }
      try {
        const result = await invoke(deviceId, ORCA_REMOTE_WORKER_MODELS_CHANNEL, [request]) as OrcaRemoteWorkerModelsResult;
        assertOwner(owner);
        const requestedSource = request.agentDeviceId === 'local' || request.agentDeviceId === deviceId ? null : request.agentDeviceId;
        if (!result || typeof result !== 'object' || Array.isArray(result)
          || (result.agentDeviceId ?? null) !== (requestedSource ?? null)) {
          throw new Error('[UNSUPPORTED_CAPABILITY] The execution computer did not confirm the requested model source');
        }
        return result;
      } catch (error) {
        if (codeOf(error) === 'CHANNEL_NOT_ALLOWED') throw new Error('[UNSUPPORTED_CAPABILITY] Update the Worker execution computer to select its remote providers');
        throw error;
      }
    },
    async readRemotePluginEngineSupport(deviceId: string): Promise<{
      supportsPluginEngines: boolean;
      pluginEngines: NonNullable<OrcaRemoteWorkerModelsResult['pluginEngines']>;
    } | null> {
      const owner = ownerToken();
      assertOwner(owner);
      try {
        const devices = await refreshDeviceNames();
        assertOwner(owner);
        if (!devices.some(device => device.deviceId === deviceId && isExecutionDeviceCandidate(device))) {
          return null;
        }
        const caps = await probeSupported(deviceId);
        assertOwner(owner);
        if (!caps || caps.pluginEngines !== true) {
          return { supportsPluginEngines: false, pluginEngines: [] };
        }
        const request: OrcaRemoteWorkerModelsRequest = {
          agentDeviceId: null,
          ...(caps.modelCatalogSnapshot === true ? { snapshotOnly: true, omitLocations: true } : {}),
        };
        const result = await invoke(deviceId, ORCA_REMOTE_WORKER_MODELS_CHANNEL, [request]) as OrcaRemoteWorkerModelsResult;
        assertOwner(owner);
        if (
          !result
          || typeof result !== 'object'
          || Array.isArray(result)
          || (result.agentDeviceId ?? null) !== null
          || result.pluginEngineCatalogUnavailable
        ) {
          return { supportsPluginEngines: true, pluginEngines: [] };
        }
        const pluginEngines = Array.isArray(result.pluginEngines)
          ? result.pluginEngines.filter((engine) =>
              Boolean(engine)
              && typeof engine === 'object'
              && typeof engine.providerId === 'string'
              && typeof engine.available === 'boolean'
              && Array.isArray(engine.models))
          : [];
        return {
          supportsPluginEngines: true,
          pluginEngines,
        };
      } catch {
        return null;
      }
    },
    async findPendingOwnedWorker(input: { teamId: string; label: string; required?: boolean }) {
      const entry = findPendingOwnedWorker(input, input.required);
      if (!entry) return undefined;
      if (entry.phase === 'archiving' || input.required === false) throw new Error(unconfirmedWorker(entry).message);
      const local = await readOwnedRemoteWorkerRegistration(entry);
      if (local === 'changed' || local === 'archived') {
        throw new Error(`[DELIVERY_UNKNOWN] Check original Worker ${entry.workerId} before creating again`);
      }
      return { workerId: entry.workerId, attached: local === 'attached' };
    },

    async retryOwnedArchive(leadSessionId: string, workerRef: string, beforeMutation: () => Promise<void>) {
      const entries = readOwnedRecordsForCleanup();
      const entry = entries && Object.values(entries).find(value => value.leadSessionId === leadSessionId
        && (value.phase === 'opening' || value.phase === 'archiving' || value.phase === 'archived')
        && (value.workerId === workerRef || value.proxySessionId === workerRef));
      if (!entry) return undefined;
      const { retainedWorktreePath, withdrawn } = await settleOwnedWorker(entry, beforeMutation, check => {
        const service = deps.getTeamService();
        if (!service) throw new Error('[PRECONDITION_FAILED] Worker team service is unavailable');
        return service.completeSettledRemoteWorkerArchive({
          leadSessionId, teamId: entry.teamId, workerId: entry.workerId, workerSessionId: entry.proxySessionId,
        }, check);
      });
      return { ok: true as const, workerId: entry.workerId, retainedWorktreePath,
        ...(withdrawn > 0 ? { withdrawnFailureNotices: withdrawn } : {}) };
    },

    async endTeamWithOwnedWorkers(teamId: string, ending: (check?: () => void) => Promise<void>, check?: () => void) {
      const ports = deps.ownedWorktrees;
      if (!ports) return ending(check);
      const owner = ownerToken();
      const team = await getTeamById(teamId);
      const assertCurrent = () => { assertOwner(owner); check?.(); };
      assertCurrent();
      if (!team) return ending(assertCurrent);
      await ports.withLeadLock(team.leadSessionId, async () => {
        const untrackEnding = trackToken(endingOwnedTeams, teamId);
        try {
          assertCurrent();
          try {
            const ledger = ports.ledger();
            if (Object.values(ledger.read().lead).some(entry => entry.teamId === teamId && entry.phase !== 'archived')) {
              const write = ports.captureWrite();
              ledger.update(draft => {
                for (const entry of Object.values(draft.lead)) {
                  if (entry.teamId === teamId && entry.phase !== 'archived') {
                    draft.lead[entry.sessionId] = { ...entry, phase: 'archiving' };
                  }
                }
              }, () => { assertCurrent(); write(); });
            }
          } catch (error) {
            endedWithoutLedgerUpdate.set(teamId, owner);
            deps.log.warn('Worker worktree archive ownership remains pending', { teamId, code: codeOf(error) });
          }
          await ending(assertCurrent);
        } finally {
          untrackEnding();
        }
      });
    },

    async openRemoteWorker(
      input: Parameters<NonNullable<OrcaWorkerCreationDeps['openRemoteWorker']>>[0],
      beforeOpen?: () => void,
    ): Promise<OrcaRemoteWorkerOpenResult> {
      const owner = ownerToken();
      assertOwner(owner);
      const owned = input.worktree !== undefined;
      const pending = findPendingOwnedWorker(input, owned);
      if (pending && (!owned || pending.phase === 'archiving')) return unconfirmedWorker(pending);
      if (pending?.ready) {
        let registration: Awaited<ReturnType<typeof readOwnedRemoteWorkerRegistration>>;
        try {
          registration = await readOwnedRemoteWorkerRegistration(pending);
        } catch {
          return unconfirmedWorker(pending, '无法读取原 Worker 记录。');
        }
        assertOwner(owner);
        if (registration === 'attached') {
          if (pending.workerId !== input.workerId || pending.deviceId !== input.deviceId ||
              pending.leadSessionId !== input.leadSessionId) return unconfirmedWorker(pending);
          beforeOpen?.();
          input.assertLease?.();
          return openedWorkerResult(input, pending.ready.worker, pending.sessionId, owner, pending, true);
        }
        if (registration !== 'missing') return unconfirmedWorker(pending);
      }
      const devices = await refreshDeviceNames().catch(() => null);
      assertOwner(owner);
      const device = devices?.find((item) => item.deviceId === input.deviceId);
      if (devices && (!device || !isExecutionDeviceCandidate(device))) {
        if (pending) return unconfirmedWorker(pending, '指定电脑当前不可用。');
        return {
          ok: false,
          errorCode: 'REMOTE_AGENT_DEVICE_UNREACHABLE',
          message: `${device?.name ?? '指定的电脑'} 当前不可用：需要在线，且已开启「允许远程控制」。`,
        };
      }
      const name = nameOf(input.deviceId);
      const supported = await probeSupported(input.deviceId);
      assertOwner(owner);
      if (supported === false) {
        if (pending) return unconfirmedWorker(pending, '指定电脑当前不支持该请求。');
        return {
          ok: false,
          errorCode: 'UNSUPPORTED_CAPABILITY',
          message: `${name} 的 Cindy 版本过旧，需要更新后才能运行协同 Worker。`,
        };
      }
      if (supported === null) {
        if (pending) return unconfirmedWorker(pending, '指定电脑当前不可达。');
        return {
          ok: false,
          errorCode: 'REMOTE_AGENT_DEVICE_UNREACHABLE',
          message: `${name} 当前不可达，Worker 没有创建。`,
        };
      }
      if (owned && (!deps.ownedWorktrees || supported.ownedWorktree !== 1)) {
        if (pending) return unconfirmedWorker(pending, '指定电脑当前不支持远程 Worker worktree。');
        return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: `${name} 不支持为远程 Worker 新建 worktree。` };
      }
      const nonLocalAgent = input.agentDeviceId && input.agentDeviceId !== input.deviceId && input.agentDeviceId !== 'local';
      if (nonLocalAgent && supported.agentDevice !== true) {
        return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY',
          message: `${name} 需要更新后才能为跨设备 Worker 选择 Agent 所在电脑。` };
      }
      if (input.agent === 'acp' && supported.pluginEngines !== true) {
        return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'Update the Worker execution computer to use plugin engines. No Worker was created.' };
      }
      if (input.modelGroup && supported.modelGroup !== true) {
        return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY',
          message: 'The execution computer does not support Worker model groups' };
      }
      if (input.botId && supported.companionWorker !== true) {
        return {
          ok: false,
          errorCode: 'UNSUPPORTED_CAPABILITY',
          message: `${name} 的 Cindy 版本过旧，需要更新后才能拉取这台电脑上的伙伴参与协同。`,
        };
      }
      const remoteSessionId = pending?.sessionId ?? createId();
      let opened: DeviceOpenResult | undefined;
      let ownedEntry = pending;
      let recovered = false;
      let uncertainOpen = false;
      beforeOpen?.();
      if (!owned) await saveRemoteWorkerOpen(input.deviceId, remoteSessionId);
      assertOwner(owner);
      opening.add(remoteSessionId);
      try {
        const openArgs = [
          {
            sessionId: remoteSessionId,
            agentKind: input.agent,
            ...(input.botId ? { botId: input.botId } : {}),
            ...(input.botId && input.useCompanionModelDefaults ? { useCompanionModelDefaults: true } : {}),
            ...(input.model ? { model: input.model } : {}),
            ...(input.modelGroup ? { modelGroup: input.modelGroup } : {}),
            ...(input.providerId ? { providerId: input.providerId } : {}),
            ...(input.agentDeviceId !== undefined && supported.agentDevice === true
              ? { agentDeviceId: nonLocalAgent ? input.agentDeviceId : null } : {}),
            ...(input.effort ? { effort: input.effort } : {}),
            ...(input.fast !== undefined ? { fastMode: input.fast }
              : input.carriedFast ? { fastMode: input.carriedFast, fastModeCarried: true as const } : {}),
            permissionMode: input.permissionMode,
            ...(input.workingDir ? { workingDir: input.workingDir } : {}),
            title: input.title,
            ...(input.hidden === true ? { hidden: true } : {}),
            lead: {
              leadSessionId: input.leadSessionId,
              ...(input.modelGroup && input.routeTaskEffort !== undefined ? { routeTaskEffort: input.routeTaskEffort } : {}),
              leadTitle: pending?.leadTitle ?? await deps.readLeadTitle(input.leadSessionId).catch(() => ''),
              workerLabel: input.label,
            },
          },
        ];
        assertOwner(owner);
        try {
          if (owned) {
            const ports = deps.ownedWorktrees!;
            const ledger = ports.ledger();
            const writable = ports.captureWrite();
            const check = () => { assertOwner(owner); writable(); beforeOpen?.(); input.assertLease?.(); };
            const { entry, request } = await ports.withLeadLock(input.leadSessionId, async () => {
              const team = await getActiveTeamByLead(input.leadSessionId);
              check();
              if (team?.id !== input.teamId) throw new Error('[PRECONDITION_FAILED] Worker team ended');
              const current = findPendingOwnedWorker(input);
              const leadTitle = current?.leadTitle ?? openArgs[0]!.lead.leadTitle.trim();
              const request: OrcaRemoteWorkerWorktreeRequest = {
                ...openArgs[0]!, agentKind: input.agent, workingDir: input.workingDir!, action: 'open',
                teamId: input.teamId, workerId: input.workerId, leadSessionId: input.leadSessionId,
                lead: { ...openArgs[0]!.lead, leadTitle },
                ...(input.worktree?.sourceBranch ? { sourceRef: input.worktree.sourceBranch } : {}),
              };
              const signature = ownedWorkerRequestSignature(request);
              if (current && (current.phase !== 'opening' || current.sessionId !== request.sessionId || current.signature !== signature ||
                  current.workerId !== request.workerId || current.deviceId !== input.deviceId))
                throw new Error(`[DELIVERY_UNKNOWN] Check original Worker ${current.workerId} before creating again`);
              if (current) return { entry: current, request };
              const entry: LeadOwnedWorker = {
                sessionId: request.sessionId, workerId: input.workerId, leadSessionId: input.leadSessionId,
                teamId: input.teamId, deviceId: input.deviceId, proxySessionId: createId(), label: input.label,
                signature, leadTitle, phase: 'opening',
              };
              ledger.update(draft => { draft.lead[entry.sessionId] = entry; }, check);
              return { entry, request };
            });
            ownedEntry = entry;
            const stillOpening = () => {
              check();
              if ((endedWithoutLedgerUpdate.has(entry.teamId) && endedWithoutLedgerUpdate.get(entry.teamId) === owner) || ledger.read().lead[entry.sessionId]?.phase !== 'opening')
                throw new Error('[PRECONDITION_FAILED] Worker team ended');
            };
            const registration = await readOwnedRemoteWorkerRegistration(entry);
            stillOpening();
            if (registration === 'changed' || registration === 'archived')
              throw new Error(`[DELIVERY_UNKNOWN] Check original Worker ${entry.workerId} before creating again`);
            if (registration === 'attached') {
              opened = entry.ready!.worker;
              recovered = true;
            } else {
              const receipt = await invokeDeviceValue((device, _channel, args) =>
                ports.invoke(device, args[0] as OrcaRemoteWorkerWorktreeRequest, stillOpening), input.deviceId,
                ORCA_REMOTE_WORKER_WORKTREE_CHANNEL, [request]);
              stillOpening();
              const creationFailure = readOwnedWorkerCreationFailure(receipt, entry);
              if (creationFailure) {
                await ports.withLeadLock(input.leadSessionId, async () => {
                  stillOpening();
                  ledger.update(draft => {
                    const current = draft.lead[entry.sessionId];
                    if (current?.signature !== entry.signature || current.ready) {
                      throw new Error('[PRECONDITION_FAILED] Worker worktree registration changed');
                    }
                    draft.lead[entry.sessionId] = { ...current, phase: 'archived', leadTitle: undefined };
                  }, stillOpening);
                });
                check();
                return { ok: false, errorCode: 'WORKTREE_CREATION_FAILED',
                  message: `远程 Worker 的 worktree 创建失败，已清理。原因：${creationFailure}。可以在修正后用同名重试。` };
              }
              const ready = parseOwnedWorkerReady(receipt, entry);
              if (!ready) throw new Error(`[DELIVERY_UNKNOWN] Check original Worker ${entry.workerId} before creating again`);
              ownedEntry = { ...entry, ready };
              ledger.update(draft => { draft.lead[entry.sessionId] = ownedEntry!; }, stillOpening);
              opened = ready.worker;
            }
          } else {
            opened = (await invoke(input.deviceId, ORCA_REMOTE_WORKER_OPEN_CHANNEL, openArgs)) as DeviceOpenResult;
          }
        } catch (err) {
          if (owned) throw err;
          if (codeOf(err) === 'DELIVERY_UNKNOWN') {
            uncertainOpen = true;
            throw err;
          }
          if (codeOf(err) !== 'INVOKE_TIMEOUT' && (err as { inFlight?: boolean }).inFlight !== true)
            throw err;
          uncertainOpen = true;
          opened = (await invoke(
            input.deviceId,
            ORCA_REMOTE_WORKER_OPEN_CHANNEL,
            openArgs,
          )) as DeviceOpenResult;
        }
      } catch (err) {
        const code = codeOf(err);
        if (owned) {
          return {
            ok: false, errorCode: ownedEntry ? 'DELIVERY_UNKNOWN' : 'UNSUPPORTED_CAPABILITY',
            message: `${err instanceof Error ? err.message : String(err)}${ownedEntry ? ` 核对原 Worker ${ownedEntry.workerId} 后再继续；也可以用 archive_worker 按原编号取消。尚未派活。` : ''}`,
          };
        }
        if (
          !uncertainOpen &&
          owner === ownerToken() &&
          (code === 'CHANNEL_NOT_ALLOWED' || code === 'ALREADY_EXISTS') &&
          (err as { inFlight?: boolean }).inFlight !== true
        ) {
          await removeRemoteWorkerOpen(remoteSessionId);
        }
        if (code === 'CHANNEL_NOT_ALLOWED' && input.workingDir) {
          return {
            ok: false,
            errorCode: 'INVALID_PARAMS',
            message: `${name} 上找不到这个目录或不允许使用：${input.workingDir}。Worker 没有创建。`,
          };
        }
        if (
          code === 'NOT_FOUND' ||
          code === 'INVALID_PARAMS' ||
          code === 'WORKDIR_NOT_FOUND' ||
          code === 'NOT_A_DIRECTORY' ||
          (code !== null && REMOTE_DIR_ERRORS.has(code))
        ) {
          return {
            ok: false,
            errorCode:
              code !== null && REMOTE_DIR_ERRORS.has(code)
                ? (code as Extract<OrcaWorkerCreationErrorCode, `REMOTE_WORKDIR_${string}`>)
                : code === 'NOT_FOUND'
                  ? 'NOT_FOUND'
                  : 'INVALID_PARAMS',
            message: `${name} 拒绝了创建请求：${err instanceof Error ? err.message : String(err)}`,
          };
        }
        if (code === 'CHANNEL_NOT_ALLOWED') {
          return {
            ok: false,
            errorCode: 'UNSUPPORTED_CAPABILITY',
            message: `${name} 的 Cindy 版本过旧，需要更新后才能运行协同 Worker。`,
          };
        }
        const agentFailure = agentDeviceCatalogFailure(err);
        if (!uncertainOpen && (code?.startsWith('DEVICE_LINK_') || code === agentFailure.errorCode)) {
          return agentFailure;
        }
        deps.log.warn('orca remote worker: open failed', { deviceId: input.deviceId, code });
        if (uncertainOpen) {
          return {
            ok: false,
            errorCode: code === 'DELIVERY_UNKNOWN' ? code : 'INTERNAL',
            message: `无法确认 ${name} 上的创建结果，尚未派活。连接恢复后会核对并解除未关联任务的协同标记。`,
          };
        }
        return {
          ok: false,
          errorCode:
            (code === 'INVOKE_TIMEOUT' || code === 'DEVICE_OFFLINE' || code === 'NOT_CONNECTED' || code === 'LINK_NOT_OPEN')
              ? 'REMOTE_AGENT_DEVICE_UNREACHABLE'
              : 'INTERNAL',
          message: `在 ${name} 上创建 Worker 失败：${err instanceof Error ? err.message : String(err)}`,
        };
      } finally {
        if (!opened) opening.delete(remoteSessionId);
      }
      return openedWorkerResult(input, opened, remoteSessionId, owner, ownedEntry, recovered);
    },

    async recordRemoteWorker(
      input: Parameters<NonNullable<OrcaWorkerCreationDeps['recordRemoteWorker']>>[0],
    ) {
      const owner = creationOwners.has(input.proxySessionId)
        ? creationOwners.get(input.proxySessionId)
        : deps.getOwnerToken
          ? Symbol('unknown creation')
          : ownerToken();
      return withOpenLock(input.remoteSessionId, async () => {
        let recovered = false;
        assertOwner(owner);
        if (input.worktree) {
          const ports = deps.ownedWorktrees!;
          const ledger = ports.ledger();
          const write = ports.captureWrite();
          const entry = ledger.read().lead[input.remoteSessionId];
          if (!entry?.ready || entry.proxySessionId !== input.proxySessionId || entry.workerId !== input.workerId
            || entry.deviceId !== input.deviceId || entry.teamId !== input.teamId || entry.leadSessionId !== input.leadSessionId
            || entry.ready.branch !== input.worktree.branch) throw new Error('[PRECONDITION_FAILED] Worker worktree registration changed');
          const check = () => {
            write(); input.assertLease?.(); assertOwner(owner);
            if ((endedWithoutLedgerUpdate.has(entry.teamId) && endedWithoutLedgerUpdate.get(entry.teamId) === owner) || ledger.read().lead[entry.sessionId]?.phase !== 'opening')
                throw new Error('[PRECONDITION_FAILED] Worker team ended');
          };
          await ports.withLeadLock(input.leadSessionId, async () => {
            const recorded = await readOwnedRemoteWorkerRegistration(entry);
            check();
            if (recorded === 'missing' && !input.recovered) {
              await addRemoteWorker({ ...input, ownedWorktree: { branch: entry.ready!.branch, leadSessionId: entry.leadSessionId, assertCurrent: check } });
            } else if (recorded === 'attached') {
              recovered = true;
            } else {
              throw new Error('[PRECONDITION_FAILED] Worker worktree registration changed');
            }
            if (await readOwnedRemoteWorkerRegistration(entry) !== 'attached') throw new Error('[DELIVERY_UNKNOWN] Worker worktree registration unconfirmed');
            check();
            ledger.update(draft => { draft.lead[entry.sessionId] = { ...entry, phase: 'attached', leadTitle: undefined }; }, check);
          });
        } else {
          await addRemoteWorker(input);
        }
        assertOwner(owner);
        if (input.companion) {
          saveRemoteWorkerCompanion(input.proxySessionId, {
            ...input.companion,
            deviceId: input.deviceId,
          });
        }
        opening.delete(input.remoteSessionId);
        const { workingDir, proxySession: _proxySession, label: _label, role: _role, companion: _companion,
          worktree: _worktree, assertLease: _assertLease, ...ref } = input;
        runtime.track({ ...ref, lastBridgedMessageId: null }, { workingDir });
        deps.broadcastOrcaWorkerChanged(input.leadSessionId);
        creationOwners.delete(input.proxySessionId);
        return recovered ? { recovered: true as const } : undefined;
      });
    },

    async discardRemoteWorker(input: {
      proxySessionId: string;
      deviceId: string;
      remoteSessionId: string;
    }) {
      const before = ownerToken();
      const registered = await getRemoteWorkerByProxySession(input.proxySessionId);
      const ordinaryOpen = !registered && (await listOrphanRemoteWorkerOpens(input.remoteSessionId))
        .some(entry => entry.remoteSessionId === input.remoteSessionId && entry.deviceId === input.deviceId);
      assertOwner(before);
      const owned = (!registered || registered.worktreeBranch) && !ordinaryOpen ? readOwnedByProxy(input.proxySessionId) : undefined;
      if (owned) {
        if (owned.deviceId !== input.deviceId || owned.sessionId !== input.remoteSessionId)
          throw new Error('[PRECONDITION_FAILED] Worker worktree registration changed');
        await settleOwnedWorker(owned);
        return;
      }
      const owner = creationOwners.has(input.proxySessionId)
        ? creationOwners.get(input.proxySessionId)
        : deps.getOwnerToken
          ? Symbol('unknown creation')
          : ownerToken();
      if (owner !== ownerToken() || !ownerCurrent()) return;
      await withOpenLock(input.remoteSessionId, async () => {
        assertOwner(owner);
        opening.delete(input.remoteSessionId);
        removeRemoteWorkerCompanion(input.proxySessionId);
        const row = await getRemoteWorkerByProxySession(input.proxySessionId);
        assertOwner(owner);
        if (row && row.deviceId === input.deviceId && row.remoteSessionId === input.remoteSessionId) {
          if (row.worktreeBranch) throw new Error('[DELIVERY_UNKNOWN] Worker worktree ledger is unavailable');
          await removeWorker(row.workerId);
          assertOwner(owner);
          runtime.untrack(input.proxySessionId);
          await releaseAndMark(row);
          creationOwners.delete(input.proxySessionId);
          return;
        }
        if (await runtime.release(input)) {
          assertOwner(owner);
          await removeRemoteWorkerOpen(input.remoteSessionId);
        }
        assertOwner(owner);
        creationOwners.delete(input.proxySessionId);
      });
    },

    archive,
    wrapTeamDeps,
    async rollbackCreatedWorker(proxySessionId: string, check?: () => void): Promise<boolean> {
      const owner = ownerToken();
      assertOwner(owner);
      const row = await getRemoteWorkerByProxySession(proxySessionId);
      assertOwner(owner);
      const owned = !row || row.worktreeBranch ? readOwnedByProxy(proxySessionId, !!row?.worktreeBranch) : undefined;
      if (owned) {
        await settleOwnedWorker(owned, check && (async () => check()));
        return true;
      }
      if (!row) return false;
      if (row.worktreeBranch) throw new Error('[DELIVERY_UNKNOWN] Worker worktree ledger is unavailable');
      check?.();
      await removeWorker(row.workerId, check);
      assertOwner(owner);
      check?.();
      runtime.untrack(proxySessionId);
      await releaseAndMark(row, check);
      return true;
    },

    async releaseEnded(proxySessionIds: readonly string[]): Promise<void> {
      assertOwner(ownerToken());
      for (const id of proxySessionIds) runtime.untrack(id);
      await retryPendingReleases(undefined, undefined, false);
    },

    async retryPendingReleases(deviceId?: string): Promise<void> {
      if (!releaseRetryTimer || !ownerCurrent()) return;
      await retryPendingReleases(undefined, deviceId);
    },

    async archiveEndedOwnedWorkers(scope: { teamId?: string; leadSessionId?: string }, beforeMutation?: () => Promise<void>) {
      const owner = ownerToken();
      const records = readOwnedRecordsForCleanup();
      const pending = new Set<string>();
      const settled = new Set<string>();
      let attempted = false;
      if (records) {
        for (const entry of Object.values(records)) {
          if ((scope.leadSessionId && entry.leadSessionId !== scope.leadSessionId) || entry.phase === 'archived' ||
              (scope.teamId && scope.teamId !== entry.teamId)) continue;
          const team = await getTeamById(entry.teamId);
          assertOwner(owner);
          if (!team || team.status === 'active') continue;
          attempted = true;
          try {
            await settleOwnedWorker(entry, beforeMutation);
            settled.add(entry.sessionId);
          } catch (error) {
            assertOwner(owner);
            pending.add(entry.workerId);
            deps.log.warn('Worker worktree archive remains pending', { workerId: entry.workerId, code: codeOf(error) });
          }
        }
      }
      const rows = await listUnreleasedEndedRemoteWorkers();
      assertOwner(owner);
      for (const row of rows) {
        if (
          row.worktreeBranch
          && (!scope.leadSessionId || row.leadSessionId === scope.leadSessionId)
          && (!scope.teamId || row.teamId === scope.teamId)
          && (!records || !settled.has(row.remoteSessionId))
        ) {
          pending.add(row.workerId);
        }
      }
      return { attempted: attempted || pending.size > 0, pendingWorkerArchives: [...pending].map(workerId => ({ workerId, status: 'archive_pending' as const })) };
    },
  };

  async function start(): Promise<void> {
    const owner = ownerToken();
    if (startInFlight && startInFlight.owner === owner) return startInFlight.promise;
    if (releaseRetryTimer && owner === activeOwner) return;
    const promise = runInBackground(() => restore(owner));
    startInFlight = { owner, promise };
    try {
      await promise;
    } finally {
      if (startInFlight?.promise === promise) startInFlight = null;
    }
  }

  async function isRemoteWorker(sessionId: string): Promise<boolean> {
    const owner = ownerToken();
    if (!runtime.isRemote(sessionId) || !ownerCurrent()) await start();
    assertOwner(owner);
    if (runtime.isRemote(sessionId)) return true;
    const row = await getRemoteWorkerByProxySession(sessionId);
    assertOwner(owner);
    return row !== null;
  }

  async function archive(
    proxySessionId: string,
    beforeMutation?: () => Promise<void>,
    assertCurrent?: () => void,
  ): Promise<void> {
    const owner = ownerToken();
    assertOwner(owner);
    const row = await getRemoteWorkerByProxySession(proxySessionId);
    assertOwner(owner);
    if (!row) throw new Error('Remote Worker route unavailable');
    if (row.worktreeBranch) {
      const owned = readOwnedByProxy(proxySessionId);
      if (!owned) throw new OwnedWorkerArchiveError('[DELIVERY_UNKNOWN] Worker worktree ledger is unavailable');
      await settleOwnedWorker(owned, beforeMutation);
      return;
    }
    const request = async (payload: object) => {
      await beforeMutation?.();
      assertOwner(owner);
      try {
        return await invoke(row.deviceId, ORCA_REMOTE_WORKER_ARCHIVE_CHANNEL, [{ sessionId: row.remoteSessionId, ...payload }]);
      } catch (err) {
        deps.log.warn('Orca Worker archive request failed', { deviceId: row.deviceId, channel: ORCA_REMOTE_WORKER_ARCHIVE_CHANNEL, code: codeOf(err) });
        if (isLegacyChannelNotAllowedError(err)) {
          throw new Error('[UNSUPPORTED_CAPABILITY] 请更新 Worker 所在电脑上的 Cindy 后重试归档。');
        }
        if (codeOf(err) === 'CHANNEL_NOT_ALLOWED') {
          throw new Error('[UNSUPPORTED_CAPABILITY] 暂时连不上 Worker 所在电脑，无法确认 Worker 已停止，Worker 已保留。请等它在线后重试归档。');
        }
        if (codeOf(err) === 'UNSUPPORTED_CAPABILITY' && err instanceof Error) {
          const caps = await probeSupported(row.deviceId);
          if (caps && caps.archiveReasons !== true) {
            throw new Error(`${err.message} 若 Worker 所在电脑上的 Cindy 不是最新版本，请先更新它后重试归档。`);
          }
        }
        throw err;
      }
    };
    let receipt = await request({ prepare: true });
    if (receipt && typeof receipt === 'object' && 'target' in receipt) {
      if (!('sessionId' in receipt) || receipt.sessionId !== row.remoteSessionId) throw new Error('Worker archive target changed');
      receipt = await request({ target: parseOrcaArchiveTarget(receipt.target) });
    }
    if (!receipt || typeof receipt !== 'object' || !('runtimeClosed' in receipt) || receipt.runtimeClosed !== true) {
      throw new Error('运行设备尚未确认 Worker 已关闭，请重试归档。');
    }
    await beforeMutation?.();
    assertOwner(owner);
    await markWorkerRemoteStopConfirmed(row.workerId);
    assertOwner(owner);
    await markWorkerRemoteReleased(row.workerId);
    assertOwner(owner);
    await archiveSingleWorkerSession(proxySessionId, async () => {
      await beforeMutation?.();
      assertOwner(owner);
    }, ...(assertCurrent ? [assertCurrent] as const : []));
    assertOwner(owner);
    runtime.untrack(proxySessionId);
  }

  function wrapTeamDeps(base: OrcaTeamServiceDeps): OrcaTeamServiceDeps {
    const unsupportedQueue = {
      ok: false,
      errorCode: 'UNSUPPORTED_CAPABILITY',
      message: 'Lead 无法查看或修改远端 Worker 的待发队列。请在执行设备上打开已获授权的原任务，查看或处理待发消息。',
    } as const;
    const remote = (sessionId: string) => runtime.isRemote(sessionId);
    const wrapped: OrcaTeamServiceDeps = {
      ...base,
      isRemoteWorkerSession: isRemoteWorker,
      isRemoteTurnRunning: id => runtime.isTurnRunning(id, 'confirmed'),
      sendAutoBridgeToLead: (lead, message, workerId, report, reportClientId, sourceMessageClientId) => report
        ? runtime.runReportDelivery(report.proxySessionId, report.inputClientIds,
          async (clientId, onRejected) => {
            const remoteAnchor = report.senderMessageClientId;
            const result = remoteAnchor
              ? await base.sendAutoBridgeToLead(lead, message, workerId, undefined, clientId, remoteAnchor)
              : await base.sendAutoBridgeToLead(lead, message, workerId, undefined, clientId);
            if (!result.accepted && result.reportRejected) onRejected();
            return result;
          },
          result => result.accepted, { messageId: report.messageId, alreadyReported: { accepted: true } })
        : sourceMessageClientId
          ? base.sendAutoBridgeToLead(lead, message, workerId, undefined, reportClientId, sourceMessageClientId)
          : reportClientId
            ? base.sendAutoBridgeToLead(lead, message, workerId, undefined, reportClientId)
            : base.sendAutoBridgeToLead(lead, message, workerId),
      getLiveSession: (sessionId) =>
        remote(sessionId)
          ? runtime.isTurnRunning(sessionId)
            ? { isTurnRunning: () => true }
            : null
          : base.getLiveSession(sessionId),
      resumeWorkerSession: async (worker, link) => {
        if (await isRemoteWorker(worker.sessionId)) return;
        await base.resumeWorkerSession(worker, link);
      },
      closeWorkerSession: async (sessionId, beforeClose, intent) => {
        if (!(await isRemoteWorker(sessionId))) return base.closeWorkerSession(sessionId, beforeClose);
        await beforeClose?.();
        if (intent !== 'archive') await runtime.abort(sessionId);
      },
      closeWorkerSessionIfIdle: async (sessionId, sendLockHeld, options) =>
        (await isRemoteWorker(sessionId))
          ? options?.intent === 'explicit-release' && !runtime.isTurnRunning(sessionId)
          : base.closeWorkerSessionIfIdle(sessionId, sendLockHeld),
      hasPendingWorkerInput: async (sessionId) =>
        (await isRemoteWorker(sessionId))
          ? runtime.hasPendingReport(sessionId)
          : base.hasPendingWorkerInput(sessionId),
      archiveWorkerSession: async (sessionId, beforeMutation, ...assertCurrent) => {
        if (!(await isRemoteWorker(sessionId))) return base.archiveWorkerSession(sessionId, beforeMutation, ...assertCurrent);
        await base.withSessionSendLock(sessionId, () => archive(sessionId, beforeMutation, ...assertCurrent));
      },
      dispatchWorkerMessage: async (params) => {
        if (!(await isRemoteWorker(params.targetSessionId))) return base.dispatchWorkerMessage(params);
        if (params.imagePaths?.length) {
          return {
            ok: false,
            dispatchOutcome: {
              ...createHostSendFailure(
                'SEND_FAILED',
                'image attachments are only supported for local sessions; cross-device workers cannot read files stored on the Lead machine',
              ),
              ...(params.initialTaskClientId ? { rejectedBeforeDispatch: true as const } : {}),
              source: params.dispatchMeta.source,
              context: params.dispatchMeta.context,
            },
          };
        }
        return base.withSessionSendLock(params.targetSessionId, async () => {
          const dispatchOwner = ownerToken();
          const clientId = params.initialTaskClientId ?? createId();
          const meta = { source: params.dispatchMeta.source, context: params.dispatchMeta.context };
          let acceptedDidRun = false;
          let rollbackDidRun = false;
          const rollbackAccepted = async () => {
            if (acceptedDidRun && !rollbackDidRun) {
              rollbackDidRun = true;
              await runAcceptedRollback(params.onAcceptedRollback, params.targetSessionId, clientId, deps.log);
            }
            if (dispatchOwner !== ownerToken() || !ownerCurrent()
              || !runtime.isRemote(params.targetSessionId)
              || runtime.hasPendingReport(params.targetSessionId)) return;
            const service = deps.getTeamService();
            if (service) await service.settleReportedWorker(service.captureWorkerTerminalTurn(params.targetSessionId))
              .catch((error) => deps.log.warn('orca remote worker: report reconciliation failed', {
                workerId: params.workerId,
                err: error instanceof Error ? error.message : String(error),
              }));
          };
          try {
            const ref = runtime.get(params.targetSessionId);
            const senderMessageClientId = ref && deps.resolveSenderMessageClientId
              ? await deps.resolveSenderMessageClientId(ref.leadSessionId).catch(() => undefined)
              : undefined;
            const result = await runtime.dispatch({
              proxySessionId: params.targetSessionId,
              rawContent: params.message,
              initialTask: params.initialTask,
              clientId,
              ...(senderMessageClientId ? { senderMessageClientId } : {}),
              beforeEnqueue: async () => {
                if (!params.onAccepted) return;
                acceptedDidRun = true;
                await params.onAccepted();
              },
            });
            if (!result.ok) {
              await rollbackAccepted();
              return {
                ok: false,
                dispatchOutcome: {
                  ...createHostSendFailure(
                    result.code === 'DEVICE_UNREACHABLE'
                      ? 'HOST_NOT_READY'
                      : result.code === 'SESSION_NOT_FOUND'
                        ? 'SESSION_NOT_FOUND'
                        : 'SEND_FAILED',
                    result.message,
                  ),
                  ...meta,
                },
              };
            }
            await params.onAcceptedCommit?.();
            runtime.confirmDispatchAccepted(params.targetSessionId, clientId);
            if (result.mode === 'unknown') {
              return {
                ok: false,
                dispatchOutcome: {
                  ...meta,
                  kind: 'host-send',
                  accepted: false,
                  code: 'DELIVERY_UNKNOWN',
                  message: '远端未确认消息是否送达，正在按原消息核对，请勿重复派发。',
                },
              };
            }
            return {
              ok: true,
              mode: result.mode,
              ...(result.mode !== 'queued' ? { agentKind: result.agentKind } : {}),
              clientId,
              dispatchOutcome:
                result.mode === 'queued'
                  ? {
                      kind: 'session-dispatch',
                      source: meta.source,
                      dispatched: true,
                      wakeKind: 'queued',
                    }
                  : { kind: 'session-dispatch', source: meta.source, dispatched: true },
              targetTitle: null,
              targetLastUserSendAt: null,
            };
          } catch (err) {
            await runtime.rejectDispatchAcceptance(params.targetSessionId, clientId).catch((rollbackError) =>
              deps.log.warn('orca remote worker: acceptance rollback persistence failed', {
                workerId: params.workerId,
                err: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
              }),
            );
            await rollbackAccepted();
            throw err;
          }
        });
      },
      reserveWorkerMessage: async (params) => {
        if (!(await isRemoteWorker(params.targetSessionId))) return base.reserveWorkerMessage(params);
        await params.beforeReserve?.();
        if (params.onReserved) await params.onReserved();
        else await runtime.abort(params.targetSessionId);
        return wrapped.dispatchWorkerMessage({
          targetSessionId: params.targetSessionId,
          message: params.message,
          workerId: params.workerId,
          dispatchMeta: params.dispatchMeta,
          onAccepted: params.onAccepted,
          onAcceptedRollback: params.onAcceptedRollback,
          onAcceptedCommit: params.onAcceptedCommit,
        });
      },
      requestWorkerInterrupt: async (sessionId) => {
        if (!(await isRemoteWorker(sessionId))) return base.requestWorkerInterrupt(sessionId);
        const requested = await runtime.abort(sessionId);
        return { stopOutcome: requested ? 'requested' : 'unconfirmed', queuePaused: false };
      },
      getWorkerQueuePaused: (sessionId) =>
        remote(sessionId) ? false : base.getWorkerQueuePaused(sessionId),
      getSessionQueueSnapshot: async (sessionId) =>
        (await isRemoteWorker(sessionId))
          ? unsupportedQueue
          : base.getSessionQueueSnapshot(sessionId),
      ensureWorkerQueueRestored: async (sessionId) =>
        (await isRemoteWorker(sessionId)) ? unsupportedQueue : base.ensureWorkerQueueRestored(sessionId),
      removeQueuedMessage: (sessionId, clientId, expected) =>
        remote(sessionId) ? false : base.removeQueuedMessage(sessionId, clientId, expected),
      replaceQueuedMessage: (sessionId, clientId, next, expected) =>
        remote(sessionId) ? false : base.replaceQueuedMessage(sessionId, clientId, next, expected),
      steerStoredQueuedMessage: async (sessionId, clientId) =>
        (await isRemoteWorker(sessionId))
          ? { kind: 'queued', reason: 'STEER_UNSUPPORTED' }
          : base.steerStoredQueuedMessage(sessionId, clientId),
      moveQueuedMessage: (sessionId, clientId, position) =>
        remote(sessionId) ? null : base.moveQueuedMessage(sessionId, clientId, position),
      mergeQueuedMessages: (sessionId, clientIds, buildReplacement) =>
        remote(sessionId)
          ? false
          : base.mergeQueuedMessages(sessionId, clientIds, buildReplacement),
    };
    return wrapped;
  }
}

export type OrcaRemoteWorkers = ReturnType<typeof createOrcaRemoteWorkers>;

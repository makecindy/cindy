import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { makerApiForDevice } from '@/lib/makerTransport';
import { orcaTeamEnableRuns } from './orcaTeamEnableRun';

type EnableOrcaOptions = Parameters<typeof window.electronAPI.maker.enableOrca>[1];

export interface DeferredUiAssignment {
  workerSessionId: string;
  initialTask: string;
  snapshotBeforeMs: number;
  leadMessageClientId?: string;
  deviceId?: string;
}

const STORAGE_KEY = 'xdt:deferredUiAssignment:v1';
const STORAGE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
let activeDataOwnerId: string | null = null;
const dispatchesInFlight = new Map<string, Promise<void>>();
const consumedAssignments = new Set<string>();

interface StoredAssignment {
  assignment: DeferredUiAssignment;
  state: 'pending' | 'uncertain';
  createdAt: number;
}

function storageKey(): string {
  return activeDataOwnerId
    ? `${STORAGE_KEY}:${encodeURIComponent(activeDataOwnerId)}`
    : STORAGE_KEY;
}

function assignmentKey(leadSessionId: string, workerSessionId: string): string {
  return `${activeDataOwnerId ?? ''}\u0000${leadSessionId}\u0000${workerSessionId}`;
}

function readTable(): Record<string, StoredAssignment> {
  try {
    const raw = window.localStorage.getItem(storageKey());
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, Partial<StoredAssignment>>;
    const now = Date.now();
    const table = Object.fromEntries(
      Object.entries(parsed).filter(([, value]) =>
        !!value?.assignment
        && (value.state === 'pending' || value.state === 'uncertain')
        && typeof value.createdAt === 'number'
        && now - value.createdAt <= STORAGE_TTL_MS),
    ) as Record<string, StoredAssignment>;
    if (Object.keys(table).length !== Object.keys(parsed).length) writeTable(table);
    return table;
  } catch {
    writeTable({});
    return {};
  }
}

function writeTable(table: Record<string, StoredAssignment>): void {
  try {
    if (Object.keys(table).length === 0) window.localStorage.removeItem(storageKey());
    else window.localStorage.setItem(storageKey(), JSON.stringify(table));
  } catch {
  }
}

export function setDeferredUiAssignmentOwner(ownerId: string | null): void {
  activeDataOwnerId = ownerId;
}

export function rememberDeferredUiAssignment(
  leadSessionId: string,
  assignment: DeferredUiAssignment | undefined,
): void {
  if (!assignment) return;
  consumedAssignments.delete(assignmentKey(leadSessionId, assignment.workerSessionId));
  const table = readTable();
  table[leadSessionId] = { assignment, state: 'pending', createdAt: Date.now() };
  writeTable(table);
}

export function createDeferredUiAssignment(params: {
  options: EnableOrcaOptions;
  workerSessionId: string;
  snapshotBeforeMs: number;
  leadMessageClientId?: string;
  deviceId?: string;
}): DeferredUiAssignment | undefined {
  if (params.options.deferDelegateTask !== true) return undefined;
  const initialTask = params.options.delegateTask?.trim();
  if (!initialTask) return undefined;
  return {
    workerSessionId: params.workerSessionId,
    initialTask,
    snapshotBeforeMs: params.snapshotBeforeMs,
    ...(params.leadMessageClientId ? { leadMessageClientId: params.leadMessageClientId } : {}),
    ...(params.deviceId ? { deviceId: params.deviceId } : {}),
  };
}

export function getRecoverableDeferredUiAssignment(params: {
  leadSessionId: string;
  messages: ReadonlyArray<{
    clientId?: string;
    role: string;
    createdAt?: string;
    isPendingPersist?: boolean;
  }>;
  deviceId?: string;
  remoteRouteUnavailable: boolean;
}): DeferredUiAssignment | undefined {
  const stored = readTable()[params.leadSessionId];
  if (stored?.state !== 'pending') return undefined;
  if (
    stored.assignment.deviceId
    && (
      stored.assignment.deviceId !== params.deviceId
      || params.remoteRouteUnavailable
    )
  ) {
    return undefined;
  }
  const hasDurableUserAfterSnapshot = params.messages.some((message) => {
    if (message.role !== 'user' || message.isPendingPersist === true) return false;
    if (stored.assignment.leadMessageClientId && message.clientId !== stored.assignment.leadMessageClientId) return false;
    const createdAtMs = typeof message.createdAt === 'string'
      ? Date.parse(message.createdAt)
      : Number.NaN;
    return Number.isFinite(createdAtMs)
      && createdAtMs >= stored.assignment.snapshotBeforeMs;
  });
  return hasDurableUserAfterSnapshot ? stored.assignment : undefined;
}

export function dispatchDeferredUiAssignment(
  leadSessionId: string,
  assignment: DeferredUiAssignment | undefined,
  options: { waitForLeadHistory?: boolean } = {},
): Promise<void> {
  const existing = dispatchesInFlight.get(leadSessionId);
  if (existing) return existing;

  const operation = (async () => {
    const table = readTable();
    const stored = table[leadSessionId];
    if (stored?.state === 'uncertain') return;
    if (
      !stored
      && assignment
      && consumedAssignments.has(assignmentKey(leadSessionId, assignment.workerSessionId))
    ) return;
    const target = stored?.state === 'pending' ? stored.assignment : assignment;
    if (!target) return;
    table[leadSessionId] = {
      assignment: target,
      state: 'uncertain',
      createdAt: stored?.createdAt ?? Date.now(),
    };
    writeTable(table);
    consumedAssignments.add(assignmentKey(leadSessionId, target.workerSessionId));
    const maker = target.deviceId
      ? makerApiForDevice(target.deviceId)
      : window.electronAPI.maker;
    const owner = getDataOwnerGeneration();
    const receipt = await maker.dispatchOrcaUiAssignment(
      leadSessionId,
      target.workerSessionId,
      target.initialTask,
      target.snapshotBeforeMs,
      options.waitForLeadHistory !== false,
    );
    if (!isDataOwnerGenerationCurrent(owner)) return;
    if (receipt && typeof receipt === 'object' && 'ok' in receipt && receipt.ok === true) {
      orcaTeamEnableRuns.confirmFirstAssignment(leadSessionId, target.workerSessionId);
    }
    const latest = readTable();
    if (latest[leadSessionId]?.assignment.workerSessionId === target.workerSessionId) {
      delete latest[leadSessionId];
      writeTable(latest);
    }
  })();
  dispatchesInFlight.set(leadSessionId, operation);
  void operation.finally(() => {
    if (dispatchesInFlight.get(leadSessionId) === operation) {
      dispatchesInFlight.delete(leadSessionId);
    }
  }).catch(() => undefined);
  return operation;
}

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
const assignmentListeners = new Set<() => void>();
let assignmentRevision = 0;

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

function appendedAssignmentKey(leadSessionId: string, workerSessionId: string): string {
  return `${leadSessionId}\u0000${workerSessionId}`;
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

export function subscribeDeferredUiAssignments(listener: () => void): () => void {
  assignmentListeners.add(listener);
  return () => { assignmentListeners.delete(listener); };
}

export function getDeferredUiAssignmentRevision(): number {
  return assignmentRevision;
}

function notifyPendingAssignmentsChanged() {
  assignmentRevision++;
  for (const listener of assignmentListeners) listener();
}

export function rememberDeferredUiAssignment(
  leadSessionId: string,
  assignment: DeferredUiAssignment | undefined,
  { appended = false }: { appended?: boolean } = {},
): void {
  if (!assignment) return;
  consumedAssignments.delete(assignmentKey(leadSessionId, assignment.workerSessionId));
  const table = readTable();
  const entryKey = appended ? appendedAssignmentKey(leadSessionId, assignment.workerSessionId) : leadSessionId;
  table[entryKey] = { assignment, state: 'pending', createdAt: Date.now() };
  writeTable(table);
  notifyPendingAssignmentsChanged();
}

export function releaseRejectedLeadInputRequirement(leadSessionId: string, clientId: string): void {
  const table = readTable();
  let changed = false;
  for (const [key, entry] of Object.entries(table)) {
    const { leadMessageClientId, ...assignment } = entry.assignment;
    if (entry.state !== 'pending' || leadMessageClientId !== clientId) continue;
    if (key !== leadSessionId && key !== appendedAssignmentKey(leadSessionId, assignment.workerSessionId)) continue;
    table[key] = { ...entry, assignment };
    changed = true;
  }
  if (!changed) return;
  writeTable(table);
  notifyPendingAssignmentsChanged();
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

interface RecoveryInput {
  leadSessionId: string;
  messages: ReadonlyArray<{
    clientId?: string;
    role: string;
    createdAt?: string;
    isPendingPersist?: boolean;
  }>;
  deviceId?: string;
  remoteRouteUnavailable: boolean;
}

function recoverAssignment(stored: StoredAssignment | undefined, params: RecoveryInput): DeferredUiAssignment | undefined {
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

export function getRecoverableDeferredUiAssignment(params: RecoveryInput): DeferredUiAssignment | undefined {
  return recoverAssignment(readTable()[params.leadSessionId], params);
}

export function getRecoverableAppendedUiAssignments(params: RecoveryInput): DeferredUiAssignment[] {
  return Object.entries(readTable()).flatMap(([key, stored]) => {
    if (key !== appendedAssignmentKey(params.leadSessionId, stored.assignment.workerSessionId)) return [];
    const recovered = recoverAssignment(stored, params);
    return recovered ? [recovered] : [];
  });
}

export function dispatchDeferredUiAssignment(
  leadSessionId: string,
  assignment: DeferredUiAssignment | undefined,
  options: { waitForLeadHistory?: boolean; appended?: boolean } = {},
): Promise<void> {
  if (options.appended && !assignment) return Promise.resolve();
  const entryKey = options.appended && assignment
    ? appendedAssignmentKey(leadSessionId, assignment.workerSessionId)
    : leadSessionId;
  const dispatchKey = options.appended && assignment
    ? assignmentKey(leadSessionId, assignment.workerSessionId)
    : leadSessionId;
  const existing = dispatchesInFlight.get(dispatchKey);
  if (existing) return existing;

  const operation = (async () => {
    const table = readTable();
    const stored = table[entryKey];
    if (stored?.state === 'uncertain') return;
    if (
      !stored
      && assignment
      && consumedAssignments.has(assignmentKey(leadSessionId, assignment.workerSessionId))
    ) return;
    const target = stored?.state === 'pending' ? stored.assignment : assignment;
    if (!target) return;
    table[entryKey] = {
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
      const queued = 'wakeKind' in receipt && receipt.wakeKind === 'queued';
      if (options.appended) {
        orcaTeamEnableRuns.confirmAppendedAssignment(leadSessionId, target.workerSessionId, queued);
      } else {
        orcaTeamEnableRuns.confirmFirstAssignment(leadSessionId, target.workerSessionId, queued);
      }
    }
    const latest = readTable();
    if (latest[entryKey]?.assignment.workerSessionId === target.workerSessionId) {
      delete latest[entryKey];
      writeTable(latest);
    }
  })();
  dispatchesInFlight.set(dispatchKey, operation);
  void operation.finally(() => {
    if (dispatchesInFlight.get(dispatchKey) === operation) {
      dispatchesInFlight.delete(dispatchKey);
    }
  }).catch(() => undefined);
  return operation;
}

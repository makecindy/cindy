import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import {
  CLOUD_HOST_UPDATE_UNSUPPORTED,
  isCloudHostUpdateInProgress,
  type CloudHostUpdateOperation,
  type CloudHostUpdateReason,
  type CloudHostUpdateStatus,
  type CloudHostUpdateStatusResult,
} from '../../../shared/cloudComputer';
import { extractIpcError } from '@/utils/ipcError';
import { useWindowShown } from '@/hooks/useWindowVisible';

export const CLOUD_HOST_UPDATE_POLL_MS = 5_000;
export const CLOUD_HOST_UPDATE_ACCEPTED_WAIT_MS = 60_000;
export const CLOUD_HOST_UPDATE_RESULT_TTL_MS = 30 * 60_000;

export type CloudHostUpdateOutcome = Exclude<CloudHostUpdateStatus, 'queued' | 'running'>;

export type CloudHostUpdateView =
  | { kind: 'loading' }
  | { kind: 'unsupported' }
  | { kind: 'error' }
  | { kind: 'unavailable'; reason: CloudHostUpdateReason | null }
  | { kind: 'in-progress'; targetVersion: string | null }
  | {
      kind: 'ready';
      latestVersion: string;
      upToDate: boolean;
      outcome: { status: CloudHostUpdateOutcome; targetVersion: string | null } | null;
    };

function versionParts(version: string | null | undefined): number[] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version?.trim() ?? '');
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export function isAtLeastVersion(current: string | null | undefined, latest: string): boolean {
  const a = versionParts(current);
  const b = versionParts(latest);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return true;
}

function recentOutcome(
  operation: CloudHostUpdateOperation | null,
  startedHere: ReadonlySet<string>,
  nowMs: number,
): { status: CloudHostUpdateOutcome; targetVersion: string | null } | null {
  if (!operation || isCloudHostUpdateInProgress(operation.status)) return null;
  const finished = operation.finishedAt ? Date.parse(operation.finishedAt) : Number.NaN;
  const recent = Number.isFinite(finished) && nowMs - finished <= CLOUD_HOST_UPDATE_RESULT_TTL_MS;
  if (!startedHere.has(operation.id) && !recent) return null;
  return { status: operation.status as CloudHostUpdateOutcome, targetVersion: operation.toVersion };
}

export function describeCloudHostUpdate(
  status: CloudHostUpdateStatusResult | 'loading' | 'error',
  currentVersion: string | null | undefined,
  startedHere: ReadonlySet<string> = new Set(),
  nowMs = Date.now(),
): CloudHostUpdateView {
  if (status === 'loading') return { kind: 'loading' };
  if (status === 'error') return { kind: 'error' };
  if (!status.supported || status.reason === 'disabled') return { kind: 'unsupported' };
  const operation = status.operation;
  if (operation && isCloudHostUpdateInProgress(operation.status)) {
    return { kind: 'in-progress', targetVersion: operation.toVersion ?? status.latest?.version ?? null };
  }
  if (!status.available || !status.latest) {
    return { kind: 'unavailable', reason: status.reason };
  }
  const outcome = recentOutcome(operation, startedHere, nowMs);
  const justUpdated = outcome?.status === 'updated' && outcome.targetVersion === status.latest.version;
  return {
    kind: 'ready',
    latestVersion: status.latest.version,
    upToDate: justUpdated || isAtLeastVersion(currentVersion, status.latest.version),
    outcome,
  };
}

export type CloudHostUpdateRequestOutcome =
  | { ok: true }
  | { ok: false; code: 'UNAVAILABLE' | 'RESULT_UNKNOWN' | 'FAILED' };

function createOperationId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID();
  const hex = () => Math.floor(Math.random() * 0x10000).toString(16).padStart(4, '0');
  return `${hex()}${hex()}-${hex()}-4${hex().slice(1)}-a${hex().slice(1)}-${hex()}${hex()}${hex()}`;
}

export function useCloudHostUpdate(options: { open: boolean; computerId: string | null | undefined }) {
  const { open, computerId } = options;
  const [status, setStatus] = useState<CloudHostUpdateStatusResult | 'loading' | 'error'>('loading');
  const [submitting, setSubmitting] = useState(false);
  const [startedHere, setStartedHere] = useState<ReadonlySet<string>>(() => new Set());
  const [reads, setReads] = useState(0);
  const generation = useRef(0);
  const acceptedAwaitingStatus = useRef<AcceptedOperation | null>(null);
  const shown = useWindowShown();

  const read = useCallback(async () => {
    const api = window.electronAPI?.deviceLink?.cloudComputerHostUpdateStatus;
    if (!computerId) return;
    const current = generation.current;
    if (!api) {
      setStatus(CLOUD_HOST_UPDATE_UNSUPPORTED);
      return;
    }
    try {
      const next = await api(computerId);
      if (generation.current === current) setStatus(withAcceptedOperation(acceptedAwaitingStatus, next));
    } catch (error) {
      if (generation.current !== current) return;
      const code = extractIpcError(error)?.code;
      if (code === 'UNSUPPORTED_CAPABILITY' || code === 'NOT_FOUND') setStatus(CLOUD_HOST_UPDATE_UNSUPPORTED);
      else setStatus((prev) => (isTracking(prev) ? prev : 'error'));
    } finally {
      if (generation.current === current) setReads((count) => count + 1);
    }
  }, [computerId]);

  useEffect(() => {
    generation.current += 1;
    acceptedAwaitingStatus.current = null;
    setStatus('loading');
    setStartedHere(new Set());
    if (!open || !computerId) return;
    void read();
  }, [open, computerId, read]);

  const inProgress = isTracking(status);
  useEffect(() => {
    if (!open || !inProgress || !shown) return;
    const timer = setTimeout(() => void read(), CLOUD_HOST_UPDATE_POLL_MS);
    return () => clearTimeout(timer);
  }, [open, inProgress, shown, read, reads]);
  const wasShown = useRef(shown);
  useEffect(() => {
    const back = shown && !wasShown.current;
    wasShown.current = shown;
    if (back && open && inProgress) void read();
  }, [shown, open, inProgress, read]);

  const request = useCallback(
    async (force: boolean): Promise<CloudHostUpdateRequestOutcome> => {
      const api = window.electronAPI?.deviceLink?.cloudComputerHostUpdate;
      if (!computerId || !api || submitting) return { ok: false, code: 'FAILED' };
      setSubmitting(true);
      const operationId = createOperationId();
      setStartedHere((prev) => new Set(prev).add(operationId));
      try {
        const accepted = await api({ computerId, operationId, force });
        if (accepted.id !== operationId) setStartedHere((prev) => new Set(prev).add(accepted.id));
        const acceptedAt = Date.now();
        const operation: CloudHostUpdateOperation = {
          id: accepted.id,
          status: accepted.status,
          fromVersion: null,
          toVersion: null,
          message: null,
          requestedAt: new Date(acceptedAt).toISOString(),
          finishedAt: null,
        };
        if (isCloudHostUpdateInProgress(accepted.status)) acceptedAwaitingStatus.current = { operation, acceptedAt };
        setStatus((prev) =>
          prev === 'loading' || prev === 'error'
            ? prev
            : { ...prev, operation: { ...operation, toVersion: prev.latest?.version ?? null } },
        );
        void read();
        return { ok: true };
      } catch (error) {
        const code = extractIpcError(error)?.code;
        void read();
        if (code === 'CLOUD_COMPUTER_STATE_CHANGED') return { ok: false, code: 'UNAVAILABLE' };
        if (code === 'RESULT_UNKNOWN') return { ok: false, code: 'RESULT_UNKNOWN' };
        return { ok: false, code: 'FAILED' };
      } finally {
        setSubmitting(false);
      }
    },
    [computerId, read, submitting],
  );

  return { status, startedHere, submitting, request, refresh: read };
}

type AcceptedOperation = { operation: CloudHostUpdateOperation; acceptedAt: number };

function withAcceptedOperation(
  awaitingRef: MutableRefObject<AcceptedOperation | null>,
  next: CloudHostUpdateStatusResult,
): CloudHostUpdateStatusResult {
  const awaiting = awaitingRef.current;
  if (!awaiting) return next;
  const notVisibleYet =
    next.operation?.id !== awaiting.operation.id &&
    Date.now() - awaiting.acceptedAt < CLOUD_HOST_UPDATE_ACCEPTED_WAIT_MS;
  if (notVisibleYet) {
    return { ...next, operation: { ...awaiting.operation, toVersion: next.latest?.version ?? null } };
  }
  awaitingRef.current = null;
  return next;
}

function isTracking(status: CloudHostUpdateStatusResult | 'loading' | 'error'): boolean {
  return status !== 'loading' && status !== 'error' && isCloudHostUpdateInProgress(status.operation?.status);
}

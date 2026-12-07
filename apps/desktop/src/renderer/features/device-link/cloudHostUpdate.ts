import { useCallback, useEffect, useRef, useState } from 'react';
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

/** How often the dialog asks again while the service is updating the Host. */
export const CLOUD_HOST_UPDATE_POLL_MS = 5_000;
/** A finished update stays on screen this long after it ended, then the dialog shows the plain state. */
export const CLOUD_HOST_UPDATE_RESULT_TTL_MS = 30 * 60_000;

/** Finished outcomes the dialog names; queued / running show as in progress. */
export type CloudHostUpdateOutcome = Exclude<CloudHostUpdateStatus, 'queued' | 'running'>;

export type CloudHostUpdateView =
  /** Still reading the service. */
  | { kind: 'loading' }
  /** The service has no Host update (older server, feature off): keep the usual Host dialog. */
  | { kind: 'unsupported' }
  /** The service could not be read. */
  | { kind: 'error' }
  /** The service cannot update this Host now. */
  | { kind: 'unavailable'; reason: CloudHostUpdateReason | null }
  | { kind: 'in-progress'; targetVersion: string | null }
  | {
      kind: 'ready';
      latestVersion: string;
      /** The Host already runs the latest version: no update button. */
      upToDate: boolean;
      /** The last update and how it ended, while it is recent. */
      outcome: { status: CloudHostUpdateOutcome; targetVersion: string | null } | null;
    };

function versionParts(version: string | null | undefined): number[] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version?.trim() ?? '');
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/** Whether `current` is at least `latest`; unknown versions are never treated as current. */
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

/**
 * What the dialog shows for a cloud Host, from the service's answer and the version the
 * device reports. A finished update stays visible when it was started from this dialog or
 * ended within the last half hour.
 */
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
  // A Host that just updated may still report its old version for a moment.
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

/**
 * Reads and starts the service-run update of a cloud Host while the dialog is open. Polls
 * every few seconds while an update is in progress and the window is shown; a read that fails
 * meanwhile keeps the update on screen and is retried. Stops when the dialog closes.
 */
export function useCloudHostUpdate(options: { open: boolean; computerId: string | null | undefined }) {
  const { open, computerId } = options;
  const [status, setStatus] = useState<CloudHostUpdateStatusResult | 'loading' | 'error'>('loading');
  const [submitting, setSubmitting] = useState(false);
  const [startedHere, setStartedHere] = useState<ReadonlySet<string>>(() => new Set());
  // Counts finished reads, so the next poll is scheduled even when a read leaves the status as it was.
  const [reads, setReads] = useState(0);
  const generation = useRef(0);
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
      if (generation.current === current) setStatus(next);
    } catch (error) {
      if (generation.current !== current) return;
      // A Host window whose Host has no such channel yet behaves like an older server.
      const code = extractIpcError(error)?.code;
      if (code === 'UNSUPPORTED_CAPABILITY' || code === 'NOT_FOUND') setStatus(CLOUD_HOST_UPDATE_UNSUPPORTED);
      // A brief network failure does not drop an update being followed: it stays on screen and is read again.
      else setStatus((prev) => (isTracking(prev) ? prev : 'error'));
    } finally {
      if (generation.current === current) setReads((count) => count + 1);
    }
  }, [computerId]);

  useEffect(() => {
    generation.current += 1;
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
  // Hidden or minimized, the window stops asking; shown again, it reads at once.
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
      // Remember the id up front so the result still shows if the receipt is lost.
      setStartedHere((prev) => new Set(prev).add(operationId));
      try {
        const accepted = await api({ computerId, operationId, force });
        if (accepted.id !== operationId) setStartedHere((prev) => new Set(prev).add(accepted.id));
        setStatus((prev) =>
          prev === 'loading' || prev === 'error'
            ? prev
            : {
                ...prev,
                operation: {
                  id: accepted.id,
                  status: accepted.status,
                  fromVersion: null,
                  toVersion: prev.latest?.version ?? null,
                  message: null,
                  requestedAt: new Date().toISOString(),
                  finishedAt: null,
                },
              },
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

/** Whether the status shows an update the service is still running. */
function isTracking(status: CloudHostUpdateStatusResult | 'loading' | 'error'): boolean {
  return status !== 'loading' && status !== 'error' && isCloudHostUpdateInProgress(status.operation?.status);
}

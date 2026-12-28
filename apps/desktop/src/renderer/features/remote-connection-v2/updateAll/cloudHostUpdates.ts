import {
  CLOUD_HOST_UPDATE_UNSUPPORTED,
  type CloudHostUpdateRequest,
  type CloudHostUpdateStatusResult,
} from '../../../../shared/cloudComputer';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { extractIpcError } from '@/utils/ipcError';
import type { UpdateQueueCloudAnswer } from './updateQueueRunner';

const RETRY_MS = 15_000;
const checkedAt = new Map<string, number>();
const reading = new Map<string, Promise<CloudHostUpdateStatusResult | null>>();
const listeners = new Set<() => void>();
export type CloudHostUpdateStatuses = ReadonlyMap<string, CloudHostUpdateStatusResult | null>;

let snapshot: CloudHostUpdateStatuses = new Map();

function publish(next: CloudHostUpdateStatuses): void {
  snapshot = next;
  for (const listener of listeners) listener();
}

function reset(): void {
  checkedAt.clear();
  reading.clear();
  publish(new Map());
}

subscribeDataOwnerGeneration(reset);

export const cloudHostUpdateStore = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  getSnapshot: () => snapshot,
  resetForTest: reset,
};

export function readCloudHostUpdate(
  computerId: string,
  options: { maxAgeMs?: number } = {},
): Promise<CloudHostUpdateStatusResult | null> {
  const known = snapshot.get(computerId) ?? null;
  const age = Date.now() - (checkedAt.get(computerId) ?? 0);
  if (age < (known ? options.maxAgeMs ?? 0 : options.maxAgeMs ? RETRY_MS : 0)) return Promise.resolve(known);
  const inflight = reading.get(computerId);
  if (inflight) return inflight;
  const api = window.electronAPI?.deviceLink?.cloudComputerHostUpdateStatus;
  if (!api) return Promise.resolve(null);
  const owner = getDataOwnerGeneration();
  const request = api(computerId)
    .catch((error: unknown) => {
      const code = extractIpcError(error)?.code;
      return code === 'UNSUPPORTED_CAPABILITY' || code === 'NOT_FOUND' ? CLOUD_HOST_UPDATE_UNSUPPORTED : null;
    })
    .then((result) => {
      if (reading.get(computerId) === request) reading.delete(computerId);
      if (!isDataOwnerGenerationCurrent(owner)) return null;
      checkedAt.set(computerId, Date.now());
      if (result || !snapshot.has(computerId)) publish(new Map(snapshot).set(computerId, result));
      return result;
    });
  reading.set(computerId, request);
  return request;
}

export async function requestCloudHostUpdate(request: CloudHostUpdateRequest): Promise<UpdateQueueCloudAnswer> {
  const api = window.electronAPI?.deviceLink?.cloudComputerHostUpdate;
  if (!api) return { ok: false, code: 'failed' };
  try {
    const accepted = await api(request);
    return { ok: true, operationId: accepted.id };
  } catch (error) {
    const code = extractIpcError(error)?.code;
    if (code === 'CLOUD_COMPUTER_STATE_CHANGED') return { ok: false, code: 'changed' };
    return { ok: false, code: code === 'RESULT_UNKNOWN' ? 'unknown' : 'failed' };
  }
}

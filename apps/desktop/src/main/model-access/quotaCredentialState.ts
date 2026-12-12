import type { AuthState } from '../authManager.js';
import type { ModelAccessStatus } from '../../shared/modelAccess.js';

let owner: string | null = null;
let endpoint: string | null = null;
let source: ModelAccessStatus['source'] = null;
let synchronized = false;
let generation = 0;
const listeners = new Set<(ownerKey: string | null) => void>();

export function noteQuotaCredentialStatus(ownerKey: string | null, status: ModelAccessStatus): void {
  const nextEndpoint = status.endpoint?.trim().replace(/\/+$/, '') || null;
  const reset = owner !== ownerKey || status.state === 'idle';
  const nextReady = status.state === 'ok' && status.source === 'server' && !!nextEndpoint;
  const sourceChanged = source !== status.source || endpoint !== nextEndpoint;
  if (reset || sourceChanged) synchronized = false;
  const changed = sourceChanged || (!synchronized && nextReady);
  if (nextReady) synchronized = true;
  owner = ownerKey;
  source = status.source;
  endpoint = nextEndpoint;
  if (reset || changed) {
    generation++;
    for (const listener of listeners) listener(ownerKey);
  }
}

export function quotaCredentialGeneration(): number { return generation; }
export function onQuotaCredentialSourceChanged(listener: (ownerKey: string | null) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function cloudQuotaOwnerKey(auth: Pick<AuthState, 'mode' | 'dataOwnerId' | 'ownerGeneration'>): string | null {
  return auth.mode === 'cloud' && auth.dataOwnerId
    ? `cloud:${auth.dataOwnerId}:${auth.ownerGeneration}` : null;
}

let readCurrentCredentialStatus: (() => ModelAccessStatus | null) | null = null;
export function setQuotaCredentialStatusReader(reader: () => ModelAccessStatus | null): void {
  readCurrentCredentialStatus = reader;
}

export function __resetQuotaCredentialStateForTesting(
  ownerKey: string | null,
  status: ModelAccessStatus,
): void {
  owner = ownerKey;
  endpoint = status.endpoint?.trim().replace(/\/+$/, '') || null;
  source = status.source;
  synchronized = status.state === 'ok' && status.source === 'server' && !!endpoint;
  generation = 0;
  readCurrentCredentialStatus = null;
}

export function refreshQuotaCredentialOwner(ownerKey: string): void {
  if (owner === ownerKey) return;
  const status = readCurrentCredentialStatus?.();
  if (status) noteQuotaCredentialStatus(ownerKey, status);
}

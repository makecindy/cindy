import { HOST_WINDOW_KEY_HEADER } from '@cindy/maker-shared/host-ipc-registry';
import {
  GUEST_ADOPTION_PHASES, parseGuestAdoptionOffer, type GuestAdoptionOffer,
  type GuestAdoptionPhase, type GuestAdoptionRequest,
} from '../shared/guestAdoption.js';
import type { HostDelegationConfig } from './host-delegation.js';
import { nativeWindowPublicKeySpki } from './hostWindowRoleCore.js';

export type HostLocalDbEnsureResult =
  | { readonly ready: true }
  | { readonly ready: false; readonly guestAdoption: GuestAdoptionOffer }
  | { readonly ready: false; readonly error: { readonly code: string; readonly message: string } };

export interface HostGuestAdoptionProgress {
  readonly phase: GuestAdoptionPhase;
  readonly fraction: number;
  readonly resumed: boolean;
}

const initFailed = (message: string): HostLocalDbEnsureResult => ({ ready: false, error: { code: 'DB_INIT_FAILED', message } });

function parseEnsureResult(value: unknown): HostLocalDbEnsureResult {
  if (value && typeof value === 'object') {
    const r = value as { ready?: unknown; guestAdoption?: unknown; error?: { code?: unknown; message?: unknown } };
    if (r.ready === true) return { ready: true };
    if (r.ready === false) {
      const offer = parseGuestAdoptionOffer(r.guestAdoption);
      if (offer) return { ready: false, guestAdoption: offer };
      if (typeof r.error?.code === 'string' && typeof r.error?.message === 'string') {
        return { ready: false, error: { code: r.error.code, message: r.error.message } };
      }
    }
  }
  return initFailed('unexpected host database readiness response');
}

export async function requestHostLocalDbEnsureReady(
  config: HostDelegationConfig,
  input: { readonly userId: string; readonly guestAdoption?: GuestAdoptionRequest },
  onProgress?: (progress: HostGuestAdoptionProgress) => void,
  fetchImpl: typeof fetch = fetch,
): Promise<HostLocalDbEnsureResult> {
  const response = await fetchImpl(`${config.baseUrl}/api/local-db/ensure-ready`, {
    method: 'POST',
    redirect: 'error',
    headers: {
      accept: 'application/x-ndjson',
      'content-type': 'application/json',
      authorization: `Bearer ${config.token}`,
      ...(config.instanceId
        ? { 'x-cindy-host-instance': config.instanceId, [HOST_WINDOW_KEY_HEADER]: nativeWindowPublicKeySpki }
        : {}),
    },
    body: JSON.stringify({ userId: input.userId, ...(input.guestAdoption ? { guestAdoption: input.guestAdoption } : {}) }),
  });
  if (response.status === 404) return { ready: true };
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    return initFailed(text || `host /api/local-db/ensure-ready failed (${response.status})`);
  }
  if (!(response.headers.get('content-type') ?? '').toLowerCase().includes('application/x-ndjson') || !response.body) {
    const text = await response.text();
    return parseEnsureResult(text ? JSON.parse(text) : null);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let finalResult: HostLocalDbEnsureResult | null = null;
  const consumeLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line) return;
    const parsed = JSON.parse(line) as { type?: unknown; phase?: unknown; fraction?: unknown; resumed?: unknown; result?: unknown };
    if (parsed.type === 'progress' && typeof parsed.phase === 'string'
      && (GUEST_ADOPTION_PHASES as readonly string[]).includes(parsed.phase)
      && typeof parsed.fraction === 'number' && typeof parsed.resumed === 'boolean') {
      onProgress?.({ phase: parsed.phase as GuestAdoptionPhase, fraction: parsed.fraction, resumed: parsed.resumed });
    } else if (parsed.type === 'result') {
      finalResult = parseEnsureResult(parsed.result);
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
      consumeLine(buffer.slice(0, nl));
      buffer = buffer.slice(nl + 1);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) consumeLine(buffer);
  return finalResult ?? initFailed('host database readiness stream ended without a result');
}

export const MEDIA_PLAINTEXT_CHUNK_BYTES = 1024 * 1024;
export const MEDIA_ENCRYPTED_HEADER_BYTES = 221;
export const MEDIA_TRANSFER_DIRECT = 'direct-v1';
export const MEDIA_TRANSFER_HEADER = 'x-agent-net-media-transfer';

export interface DirectMediaRequest {
  method: 'GET' | 'PUT' | 'POST';
  url: string;
  headers: Record<string, string>;
  expiresAt: number;
}

export function directMediaRequestValid(value: unknown): value is DirectMediaRequest {
  if (!value || typeof value !== 'object') return false;
  const request = value as Record<string, unknown>;
  if (!['GET', 'PUT', 'POST'].includes(request.method as string) || typeof request.url !== 'string' || request.url.length > 4096
    || !Number.isSafeInteger(request.expiresAt) || !request.headers || typeof request.headers !== 'object' || Array.isArray(request.headers)) return false;
  const headers = Object.entries(request.headers as Record<string, unknown>);
  if (headers.length > 16 || !headers.every(([name, header]) => /^[A-Za-z0-9-]{1,64}$/.test(name) && typeof header === 'string' && header.length <= 1024
    && !/[\r\n]/.test(header) && !['authorization', 'cookie', 'host'].includes(name.toLowerCase()))) return false;
  try {
    const url = new URL(request.url);
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password && !url.hash;
  } catch { return false; }
}

export interface DirectMediaGrant {
  request: DirectMediaRequest;
  accelerate?: DirectMediaRequest;
  preferAccelerate?: boolean;
}

export const DIRECT_ACCELERATE_PREFERENCE_TTL_MS = 30 * 60_000;
export const DIRECT_READ_HEDGE_DELAY_MS = 1_500;
export const DIRECT_UPLOAD_DEFAULT_TIMEOUT_MS = 600_000;
export const DIRECT_UPLOAD_FALLBACK_TIMEOUT_MS = 60_000;
export const DIRECT_UPLOAD_PRIMARY_CUTOFF_MIN_MS = 6_000;
export const DIRECT_UPLOAD_PRIMARY_CUTOFF_MAX_MS = 15_000;
export const DIRECT_UPLOAD_SLOW_FLOOR_BYTES_PER_SEC = 128 * 1024;
export const DIRECT_UPLOAD_SLOW_SAMPLE_MIN_MS = 2_500;
export const DIRECT_UPLOAD_PROBE_THRESHOLD_BYTES = 2 * MEDIA_PLAINTEXT_CHUNK_BYTES;
export const DIRECT_UPLOAD_PROBE_CHUNK_BYTES = MEDIA_ENCRYPTED_HEADER_BYTES + MEDIA_PLAINTEXT_CHUNK_BYTES + 16;

function isAllowedDirectProtocol(url: string, allowHttp: boolean): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || (allowHttp && parsed.protocol === 'http:');
  } catch {
    return false;
  }
}

export function parseDirectMediaGrant(value: unknown, allowHttp: boolean): DirectMediaGrant {
  const envelope = value && typeof value === 'object'
    ? value as { request?: unknown; accelerate?: unknown; preferAccelerate?: unknown }
    : null;
  if (!envelope || !directMediaRequestValid(envelope.request)) throw new Error('INVALID_DIRECT_MEDIA_REQUEST');
  if (!isAllowedDirectProtocol(envelope.request.url, allowHttp)) throw new Error('INSECURE_DIRECT_MEDIA_REQUEST');
  const request = envelope.request;
  const candidate = envelope.accelerate;
  if (
    directMediaRequestValid(candidate)
    && isAllowedDirectProtocol(candidate.url, allowHttp)
    && candidate.method === request.method
    && candidate.url !== request.url
  ) {
    return {
      request,
      accelerate: candidate,
      ...(envelope.preferAccelerate === true ? { preferAccelerate: true } : {}),
    };
  }
  return { request };
}

export function directUploadPrimaryCutoffMs(bytes: number): number {
  const scaled = Math.ceil(Math.max(1, bytes) / DIRECT_UPLOAD_SLOW_FLOOR_BYTES_PER_SEC) * 1000;
  return Math.min(DIRECT_UPLOAD_PRIMARY_CUTOFF_MAX_MS, Math.max(DIRECT_UPLOAD_PRIMARY_CUTOFF_MIN_MS, scaled));
}

export function isSlowDirectUpload(bytes: number, elapsedMs: number): boolean {
  if (elapsedMs < DIRECT_UPLOAD_SLOW_SAMPLE_MIN_MS) return false;
  return (bytes * 1000) / elapsedMs < DIRECT_UPLOAD_SLOW_FLOOR_BYTES_PER_SEC;
}

export class DirectMediaRouteState {
  private accelerateUntil = 0;
  private suppressAccelerateUntil = 0;
  private primaryCalibrated = false;
  private resetGeneration = 0;

  constructor(private readonly now: () => number = Date.now) {}

  get generation(): number {
    return this.resetGeneration;
  }

  prefersAccelerate(serverHint = false): boolean {
    const current = this.now();
    if (current < this.suppressAccelerateUntil) return false;
    if (current < this.accelerateUntil) return true;
    return serverHint === true;
  }

  shouldProbeFirstChunk(serverHint = false): boolean {
    return !this.primaryCalibrated && !this.prefersAccelerate(serverHint);
  }

  preferAccelerate(): void {
    this.accelerateUntil = this.now() + DIRECT_ACCELERATE_PREFERENCE_TTL_MS;
    this.suppressAccelerateUntil = 0;
    this.primaryCalibrated = false;
  }

  noteAccelerateHealthy(): void {
    const current = this.now();
    if (current < this.accelerateUntil) {
      this.accelerateUntil = current + DIRECT_ACCELERATE_PREFERENCE_TTL_MS;
    }
    this.suppressAccelerateUntil = 0;
  }

  notePrimaryHealthy(): void {
    this.primaryCalibrated = true;
    this.accelerateUntil = 0;
  }

  notePrimarySlow(): void {
    if (this.now() < this.suppressAccelerateUntil) {
      this.primaryCalibrated = true;
      return;
    }
    this.preferAccelerate();
  }

  notePrimaryUploadOutcome(bytes: number, elapsedMs: number, hasAccelerate: boolean): void {
    if (hasAccelerate && isSlowDirectUpload(bytes, elapsedMs)) {
      this.notePrimarySlow();
      return;
    }
    this.notePrimaryHealthy();
  }

  clearAccelerate(): void {
    this.accelerateUntil = 0;
    this.suppressAccelerateUntil = this.now() + DIRECT_ACCELERATE_PREFERENCE_TTL_MS;
  }

  reset(): void {
    this.accelerateUntil = 0;
    this.suppressAccelerateUntil = 0;
    this.primaryCalibrated = false;
    this.resetGeneration += 1;
  }
}

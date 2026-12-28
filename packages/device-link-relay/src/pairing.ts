import { randomUUID } from 'node:crypto';
import {
  createDeviceCredential,
  createSecret,
  createVerifyCode,
  hashSecret,
  safeEqualHex,
} from './credentials';
import { nodeRelayAuthCrypto } from '@cindy/device-link/node-relay-crypto';
import { isRelayPublicKey, verifyRelayDeviceCert, type RelayDeviceCert } from '@cindy/device-link/relay-auth';
import { RelayError } from './errors';
import { DEVICE_ID_PATTERN, normalizeName, type RelayStore, type StoredDevice } from './store';

export const JOIN_CODE_TTL_MS = 10 * 60 * 1000;
const PAIR_REQUEST_TTL_MS = 10 * 60 * 1000;
const MAX_ACTIVE_JOIN_CODES = 5;
const MAX_PENDING_REQUESTS = 5;
const SUBMIT_WINDOW_MS = 10 * 60 * 1000;
const MAX_SUBMITS_PER_SOURCE = 20;
const PROOF_PATTERN = /^[A-Za-z0-9_-]{43}$/;

type PairStatus = 'pending' | 'approved' | 'rejected';

interface PairRequest {
  requestId: string;
  pollTokenHash: string;
  deviceId: string;
  deviceName: string;
  platform: string | null;
  appVersion: string | null;
  publicKey: string;
  proof: string;
  verifyCode: string;
  createdAt: number;
  expiresAt: number;
  status: PairStatus;
  cert?: RelayDeviceCert;
  latestPoll?: symbol;
}

export interface PairRequestView {
  requestId: string;
  deviceId: string;
  deviceName: string;
  platform: string | null;
  appVersion: string | null;
  publicKey: string;
  proof: string;
  verifyCode: string;
  createdAt: string;
  expiresAt: string;
  replacesExisting: boolean;
}

export type PollResult =
  | { status: 'pending' }
  | { status: 'rejected' }
  | { status: 'expired' }
  | { status: 'approved'; credential: string; deviceId: string; cert: RelayDeviceCert };

function optionalShortString(value: unknown, max: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > max) throw new RelayError('BAD_REQUEST', 'invalid field');
  return value;
}

export class Pairing {
  private readonly joinCodes = new Map<string, number>();
  private readonly requests = new Map<string, PairRequest>();
  private readonly waiters = new Map<string, Set<() => void>>();
  private readonly submitsBySource = new Map<string, number[]>();

  constructor(
    private readonly store: RelayStore,
    private readonly now: () => number,
    private readonly onAdmitted: (device: StoredDevice) => void,
  ) {}

  createJoinCode(): { code: string; expiresAt: string } {
    this.expire();
    if (this.joinCodes.size >= MAX_ACTIVE_JOIN_CODES) {
      throw new RelayError('RATE_LIMITED', 'too many active join codes');
    }
    const code = createSecret();
    const expiresAt = this.now() + JOIN_CODE_TTL_MS;
    this.joinCodes.set(hashSecret(code), expiresAt);
    return { code, expiresAt: new Date(expiresAt).toISOString() };
  }

  submit(body: Record<string, unknown>, source: string): { requestId: string; pollToken: string; verifyCode: string } {
    this.expire();
    this.limitSource(source);
    const { code, deviceId, accountUserId } = body;
    const deviceName = normalizeName(body.deviceName);
    if (typeof code !== 'string' || typeof deviceId !== 'string' || !DEVICE_ID_PATTERN.test(deviceId) || !deviceName) {
      throw new RelayError('BAD_REQUEST', 'invalid pairing request');
    }
    if (!isRelayPublicKey(body.publicKey) || typeof body.proof !== 'string' || !PROOF_PATTERN.test(body.proof)) {
      throw new RelayError('BAD_REQUEST', 'this Cindy version is too old to join a signed relay');
    }
    const platform = optionalShortString(body.platform, 32);
    const appVersion = optionalShortString(body.appVersion, 64);
    const codeHash = hashSecret(code);
    const codeExpiresAt = this.joinCodes.get(codeHash);
    if (codeExpiresAt === undefined || codeExpiresAt < this.now()) {
      throw new RelayError('FORBIDDEN', 'invalid or expired join code');
    }
    if (accountUserId !== this.store.ownerUserId) {
      throw new RelayError('ACCOUNT_MISMATCH', 'this relay belongs to another Cindy account');
    }
    if (this.store.get(deviceId)?.role === 'owner') {
      throw new RelayError('FORBIDDEN', 'the owner device is already part of this relay');
    }
    const pending = [...this.requests.values()].filter((request) => request.status === 'pending');
    if (pending.length >= MAX_PENDING_REQUESTS) throw new RelayError('RATE_LIMITED', 'too many pending requests');

    this.joinCodes.delete(codeHash);
    const pollToken = createSecret();
    const createdAt = this.now();
    const request: PairRequest = {
      requestId: randomUUID(),
      pollTokenHash: hashSecret(pollToken),
      deviceId,
      deviceName,
      platform,
      appVersion,
      publicKey: body.publicKey,
      proof: body.proof,
      verifyCode: createVerifyCode(),
      createdAt,
      expiresAt: createdAt + PAIR_REQUEST_TTL_MS,
      status: 'pending',
    };
    this.requests.set(request.requestId, request);
    return { requestId: request.requestId, pollToken, verifyCode: request.verifyCode };
  }

  listPending(): PairRequestView[] {
    this.expire();
    return [...this.requests.values()]
      .filter((request) => request.status === 'pending')
      .map((request) => ({
        requestId: request.requestId,
        deviceId: request.deviceId,
        deviceName: request.deviceName,
        platform: request.platform,
        appVersion: request.appVersion,
        publicKey: request.publicKey,
        proof: request.proof,
        verifyCode: request.verifyCode,
        createdAt: new Date(request.createdAt).toISOString(),
        expiresAt: new Date(request.expiresAt).toISOString(),
        replacesExisting: this.store.get(request.deviceId) !== undefined,
      }));
  }

  decide(requestId: string, approve: boolean, rawCert?: unknown): void {
    this.expire();
    const request = this.requests.get(requestId);
    if (!request || request.status !== 'pending') throw new RelayError('NOT_FOUND', 'pairing request not found');
    if (approve) {
      const cert = verifyRelayDeviceCert(nodeRelayAuthCrypto, this.store.ownerPublicKey, this.store.relayId, rawCert);
      if (!cert || cert.deviceId !== request.deviceId || cert.publicKey !== request.publicKey || cert.role !== 'member') {
        throw new RelayError('BAD_REQUEST', 'approval requires a certificate for the requesting device');
      }
      request.cert = cert;
    }
    request.status = approve ? 'approved' : 'rejected';
    request.expiresAt = this.now() + PAIR_REQUEST_TTL_MS;
    this.wake(requestId);
  }

  async poll(requestId: string, pollToken: unknown, waitMs: number, signal?: AbortSignal): Promise<PollResult> {
    const request = this.authorizePoll(requestId, pollToken);
    if (!request) return { status: 'expired' };
    if (signal?.aborted) return { status: 'pending' };
    const poll = Symbol('poll');
    request.latestPoll = poll;
    if (request.status === 'pending' && waitMs > 0) {
      const untilExpiry = request.expiresAt - this.now() + 1;
      await this.waitForWake(requestId, Math.min(waitMs, untilExpiry), signal);
    }
    this.expire();
    if (signal?.aborted || request.latestPoll !== poll) return { status: 'pending' };
    const current = this.requests.get(requestId);
    if (!current) return { status: 'expired' };
    if (current.status === 'pending') return { status: 'pending' };
    this.requests.delete(requestId);
    if (current.status === 'rejected') return { status: 'rejected' };
    const { credential, credentialHash } = createDeviceCredential();
    const device = this.store.admitMember({
      deviceId: current.deviceId,
      credentialHash,
      cert: current.cert!,
      reportedName: current.deviceName,
      platform: current.platform,
      appVersion: current.appVersion,
      now: this.now(),
    });
    this.onAdmitted(device);
    return { status: 'approved', credential, deviceId: device.deviceId, cert: device.cert };
  }

  wakeAll(): void {
    for (const requestId of [...this.waiters.keys()]) this.wake(requestId);
  }

  private authorizePoll(requestId: string, pollToken: unknown): PairRequest | null {
    this.expire();
    const request = this.requests.get(requestId);
    if (!request) return null;
    if (typeof pollToken !== 'string' || !safeEqualHex(hashSecret(pollToken), request.pollTokenHash)) {
      throw new RelayError('FORBIDDEN', 'invalid poll token');
    }
    return request;
  }

  private wake(requestId: string): void {
    for (const done of this.waiters.get(requestId) ?? []) done();
  }

  private waitForWake(requestId: string, waitMs: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const waiting = this.waiters.get(requestId) ?? new Set<() => void>();
      this.waiters.set(requestId, waiting);
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        waiting.delete(done);
        if (!waiting.size) this.waiters.delete(requestId);
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      signal?.addEventListener('abort', done, { once: true });
      waiting.add(done);
    });
  }

  private limitSource(source: string): void {
    const now = this.now();
    const recent = (this.submitsBySource.get(source) ?? []).filter((at) => now - at < SUBMIT_WINDOW_MS);
    if (recent.length >= MAX_SUBMITS_PER_SOURCE) {
      this.submitsBySource.set(source, recent);
      throw new RelayError('RATE_LIMITED', 'too many pairing attempts');
    }
    recent.push(now);
    this.submitsBySource.set(source, recent);
  }

  private expire(): void {
    const now = this.now();
    for (const [hash, expiresAt] of this.joinCodes) if (expiresAt < now) this.joinCodes.delete(hash);
    for (const [requestId, request] of this.requests) {
      if (request.expiresAt < now) {
        this.requests.delete(requestId);
        this.wake(requestId);
      }
    }
    for (const [source, times] of this.submitsBySource) {
      if (times.every((at) => now - at >= SUBMIT_WINDOW_MS)) this.submitsBySource.delete(source);
    }
  }
}

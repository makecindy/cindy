import { randomBytes, randomInt } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setImmediate } from 'node:timers/promises';
import { sha256HexChunked } from './incremental-hash.js';

const MIN_BODY_BYTES = 1_000_000;
const MAX_BODY_BYTES = 67_108_864;
const TTL_MS = 10 * 60 * 1000;
const MAX_CACHE_BYTES = 128 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 64;
const COMPARE_SLICE_BYTES = 64 * 1024;
const MIN_SAVINGS_BYTES = 1024;
const YIELD_SLICE_MS = 8;
const MAX_COMPARISON_WAIT_MS = 200;
const MAX_QUEUED_COMPARISONS = 16;
const OTHER_CREDENTIAL_HEADERS = new Set(['api-key', 'x-litellm-api-key', 'x-goog-api-key', 'ocp-apim-subscription-key']);
const PREFIX = Buffer.from([0, 0x44, 0x45, 0x4c, 0x54, 0x41, 0x31, 0x0a]);
const PATHS = new Set(['/v1/responses', '/responses', '/v1/messages', '/v1/chat/completions', '/chat/completions']);
const VERSION = /^1\.([1-9][0-9]{0,12})\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/;
const RESERVED_HEADERS = new Set(['content-encoding', 'content-digest', 'content-md5', 'digest', 'signature', 'signature-input', 'x-amz-content-sha256']);

export function isDeltaHeader(name: string): boolean {
  return name.toLowerCase().startsWith('x-delta-');
}

export function canSendDelta(method: string, path: string, headers: Readonly<Record<string, string>>, body: Buffer): boolean {
  const queryIndex = path.indexOf('?');
  const pathname = queryIndex === -1 ? path : path.slice(0, queryIndex);
  const query = queryIndex === -1 ? '' : path.slice(queryIndex + 1);
  return method === 'POST' && PATHS.has(pathname) &&
    (queryIndex === -1 || (pathname === '/v1/messages' && query === 'beta=true')) &&
    body.length >= MIN_BODY_BYTES && body.length <= MAX_BODY_BYTES &&
    headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase() === 'application/json' &&
    !Object.keys(headers).some(name => RESERVED_HEADERS.has(name.toLowerCase())) &&
    !headers.authorization?.startsWith('AWS4-');
}

export function hasDuplicateDeltaCredentials(names: readonly string[]): boolean {
  const credentialNames = names.map(name => name.toLowerCase()).filter(name => name === 'authorization' || name === 'x-api-key');
  return new Set(credentialNames).size !== credentialNames.length;
}

export function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end--;
  return value.slice(0, end);
}

function gatewayGroupKey(gateway: string, providerId?: string): string {
  const endpoint = trimTrailingSlashes(gateway);
  return JSON.stringify([endpoint.endsWith('/v1') ? endpoint.slice(0, -3) : endpoint, providerId ?? null]);
}

export function managedDeltaRoute(upstream: string, endpoint: string, headers: Readonly<Record<string, string>>, credential: string): boolean {
  try {
    const selected = new URL(upstream);
    const current = new URL(endpoint);
    const names = Object.keys(headers);
    if (!credential || /[\s,]/.test(credential) || hasDuplicateDeltaCredentials(names) ||
      names.some(name => OTHER_CREDENTIAL_HEADERS.has(name.toLowerCase()))) return false;
    const authorization = names.find(name => name.toLowerCase() === 'authorization');
    const apiKey = names.find(name => name.toLowerCase() === 'x-api-key');
    return selected.origin === current.origin &&
      trimTrailingSlashes(selected.pathname) === trimTrailingSlashes(current.pathname) &&
      selected.search === current.search &&
      (authorization !== undefined || apiKey !== undefined) &&
      (authorization === undefined || headers[authorization] === `Bearer ${credential}`) &&
      (apiKey === undefined || headers[apiKey] === credential);
  } catch {
    return false;
  }
}

function isContinuation(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

export async function deltaBoundaries(previous: Buffer, current: Buffer): Promise<{ h: number; t: number }> {
  const common = Math.min(previous.length, current.length);
  let head = 0;
  let tail = 0;
  let sliceStart = performance.now();
  const yieldIfNeeded = async (): Promise<void> => {
    if (performance.now() - sliceStart < YIELD_SLICE_MS) return;
    await setImmediate();
    sliceStart = performance.now();
  };
  while (head < common) {
    const end = Math.min(head + COMPARE_SLICE_BYTES, common);
    if (!previous.subarray(head, end).equals(current.subarray(head, end))) {
      while (head < end && previous[head] === current[head]) head++;
      break;
    }
    head = end;
    await yieldIfNeeded();
  }
  while (head > 0 && (isContinuation(previous[head]) || isContinuation(current[head]))) head--;
  while (tail < common - head) {
    const end = Math.min(tail + COMPARE_SLICE_BYTES, common - head);
    if (!previous.subarray(previous.length - end, previous.length - tail)
      .equals(current.subarray(current.length - end, current.length - tail))) {
      while (tail < end && previous[previous.length - tail - 1] === current[current.length - tail - 1]) tail++;
      break;
    }
    tail = end;
    await yieldIfNeeded();
  }
  while (tail > 0 && (isContinuation(previous[previous.length - tail]) || isContinuation(current[current.length - tail]))) tail--;
  return { h: head, t: tail };
}

export async function encodeDelta(body: Buffer, version: string, h: number, t: number): Promise<{ body: Buffer; metadata: string }> {
  const s = await sha256HexChunked(body);
  return {
    body: Buffer.concat([PREFIX, body.subarray(h, body.length - t)]),
    metadata: JSON.stringify({ v: version, h, t, n: body.length, s }),
  };
}

export async function encodeRequestDelta(previous: Buffer, body: Buffer, version: string, minimumSavings: number = MIN_SAVINGS_BYTES) {
  const { h, t } = await deltaBoundaries(previous, body);
  if (h + t < minimumSavings + PREFIX.length) return null;
  const delta = await encodeDelta(body, version, h, t);
  return delta.metadata.length <= 512 && h + t >= minimumSavings + PREFIX.length + delta.metadata.length ? delta : null;
}

export function deltaRejection(value: string | string[] | undefined): 'refresh' | 'cooldown' | undefined {
  switch (value) {
    case 'miss': case 'mismatch': case 'invalid':
      return 'refresh';
    case 'busy': case 'unavailable': case 'disabled':
      return 'cooldown';
  }
  return undefined;
}

interface DeltaBase {
  body: Buffer;
  version: string;
  expiresAt: number;
  sequence: number;
}

interface DeltaGateway {
  readonly id: string;
  cooldownUntil: number;
  requests: number;
}

interface DeltaScope {
  gateway: DeltaGateway;
  session: string;
  confirmedSequence: number;
  expiresAt: number;
  base?: DeltaBase;
}

export interface DeltaDispatch {
  scope: string;
  session: string;
  gateway: DeltaGateway;
  sequence: number;
  baseSequence?: number;
  sentDelta: boolean;
  wireBody?: Buffer;
  headers: Record<string, string>;
  confirmed?: true;
}

export class RequestDeltaStore {
  private readonly scopes = new Map<string, DeltaScope>();
  private bytes = 0;
  readonly #gateways = new Map<DeltaGateway, { groupKey: string; credential: string }>();
  readonly #gatewayGroups = new Map<string, Map<string, DeltaGateway>>();
  private sequence = 0;
  private comparing = false;
  private readonly comparisonQueue: Array<{ deadline: number; finish: (acquired: boolean) => void }> = [];
  private expiryTimer?: NodeJS.Timeout;

  constructor(private readonly maxBytes = MAX_CACHE_BYTES, private readonly maxEntries = MAX_CACHE_ENTRIES,
    private readonly now = Date.now) {}

  clear(): void {
    this.discardBases();
    this.#gateways.clear();
    this.#gatewayGroups.clear();
  }

  discardBases(): void {
    for (const scope of this.scopes.values()) this.dropBase(scope);
    this.scopes.clear();
    for (const gateway of this.#gateways.keys()) gateway.cooldownUntil = 0;
    this.scheduleExpiry();
  }

  retainGateway(gateway: string, credential: string, providerId?: string): DeltaGateway {
    const groupKey = gatewayGroupKey(gateway, providerId);
    const group = this.#gatewayGroups.get(groupKey) ?? new Map<string, DeltaGateway>();
    let selected = group.get(credential);
    if (!selected) {
      selected = { id: randomBytes(16).toString('base64url'), cooldownUntil: 0, requests: 0 };
      group.set(credential, selected);
      this.#gatewayGroups.set(groupKey, group);
      this.#gateways.set(selected, { groupKey, credential });
    }
    selected.requests++;
    return selected;
  }

  releaseGateway(gateway: DeltaGateway): void {
    gateway.requests--;
    if (this.isCurrentGateway(gateway)) this.scheduleExpiry();
  }

  clearGateway(gateway: string, credential: string, providerId?: string): void {
    const selected = this.#gatewayGroups.get(gatewayGroupKey(gateway, providerId))?.get(credential);
    if (!selected) return;
    this.removeGateway(selected);
    for (const [scope, state] of this.scopes) {
      if (state.gateway === selected) this.remove(scope);
    }
    this.scheduleExpiry();
  }

  private removeGateway(gateway: DeltaGateway): void {
    const registration = this.#gateways.get(gateway);
    if (!registration) return;
    this.#gateways.delete(gateway);
    const group = this.#gatewayGroups.get(registration.groupKey)!;
    group.delete(registration.credential);
    if (group.size === 0) this.#gatewayGroups.delete(registration.groupKey);
  }

  async prepare(input: {
    identity: string;
    upstream: string;
    path: string;
    query?: string;
    model: string;
    body: Buffer;
    forceFull?: boolean;
  }, gateway: DeltaGateway): Promise<DeltaDispatch | undefined> {
    if (!this.isCurrentGateway(gateway)) return;
    const now = this.now();
    if (now < gateway.cooldownUntil) return;
    const scope = JSON.stringify([input.upstream, gateway.id, input.identity, input.path, input.query ?? '', input.model]);
    this.evictExpired(now);
    const state = this.scopes.get(scope) ?? {
      gateway, session: randomBytes(16).toString('base64url'), confirmedSequence: 0, expiresAt: now + TTL_MS,
    };
    this.touch(scope, state);
    const headers: Record<string, string> = { 'x-delta-accept': '1', 'x-delta-session': state.session };
    const dispatch: DeltaDispatch = { scope, session: state.session, gateway, sequence: 0, baseSequence: state.base?.sequence, sentDelta: false, headers };
    if (input.forceFull || !state.base) return dispatch;
    const lease = this.acquireComparison();
    if (!(typeof lease === 'boolean' ? lease : await lease)) return dispatch;
    try {
      const current = this.current(dispatch);
      if (!current || this.now() < gateway.cooldownUntil) return;
      const base = current.base;
      dispatch.baseSequence = base?.sequence;
      if (!base || base.expiresAt <= this.now()) return dispatch;
      const delta = await encodeRequestDelta(base.body, input.body, base.version);
      if (!this.current(dispatch) || this.now() < gateway.cooldownUntil) return;
      if (delta && current.base === base && base.expiresAt > this.now()) {
        dispatch.headers['x-delta-base'] = delta.metadata;
        dispatch.wireBody = delta.body;
        dispatch.sentDelta = true;
      }
      return dispatch;
    } finally {
      this.releaseComparison();
    }
  }

  private acquireComparison(): boolean | Promise<boolean> {
    if (!this.comparing) {
      this.comparing = true;
      return true;
    }
    if (this.comparisonQueue.length >= MAX_QUEUED_COMPARISONS) return false;
    return new Promise(resolve => {
      const entry = {
        deadline: performance.now() + MAX_COMPARISON_WAIT_MS,
        finish: (acquired: boolean) => {
          clearTimeout(timeout);
          resolve(acquired);
        },
      };
      const timeout = setTimeout(() => {
        const index = this.comparisonQueue.indexOf(entry);
        if (index !== -1) this.comparisonQueue.splice(index, 1);
        entry.finish(false);
      }, MAX_COMPARISON_WAIT_MS);
      this.comparisonQueue.push(entry);
    });
  }

  private releaseComparison(): void {
    while (this.comparisonQueue.length) {
      const entry = this.comparisonQueue.shift()!;
      const acquired = performance.now() < entry.deadline;
      entry.finish(acquired);
      if (acquired) return;
    }
    this.comparing = false;
  }

  markSent(dispatch: DeltaDispatch): boolean {
    const now = this.now();
    const state = this.current(dispatch);
    if (!state || dispatch.gateway.cooldownUntil > now || state.expiresAt <= now) return false;
    const base = state.base;
    if (dispatch.sentDelta && (!base || base.expiresAt <= now || base.sequence !== dispatch.baseSequence)) {
      delete dispatch.headers['x-delta-base'];
      dispatch.wireBody = undefined;
      dispatch.sentDelta = false;
    }
    dispatch.sequence = ++this.sequence;
    return true;
  }

  settle(dispatch: DeltaDispatch, body: Buffer, status: number, version: string | string[] | undefined): void {
    const state = this.current(dispatch);
    if (!state) return;
    const { scope, sequence } = dispatch;
    const now = this.now();
    const match = typeof version === 'string' ? VERSION.exec(version) : null;
    const expiresAt = match ? Math.min(Number(match[1]) * 1000, now + TTL_MS) : 0;
    if (status < 200 || status >= 300 || expiresAt <= now || body.length > this.maxBytes || body.length > MAX_BODY_BYTES) {
      this.invalidate(dispatch);
      return;
    }
    if (sequence <= state.confirmedSequence) return;
    this.dropBase(state);
    this.touch(scope, state);
    while (this.bytes + body.length > this.maxBytes) {
      this.remove(this.scopes.keys().next().value!);
    }
    const owned = Buffer.from(body);
    state.base = { body: owned, version: version as string, expiresAt, sequence };
    state.confirmedSequence = sequence;
    state.expiresAt = expiresAt;
    dispatch.confirmed = true;
    this.bytes += owned.length;
    this.touch(scope, state);
  }

  invalidate(dispatch: DeltaDispatch): void {
    const state = this.current(dispatch);
    if (!state) return;
    const { baseSequence, confirmed, sequence } = dispatch;
    if (state.base && (state.base.sequence === baseSequence || (confirmed && state.base.sequence === sequence))) {
      this.dropBase(state);
      this.scheduleExpiry();
    }
  }

  cooldown(dispatch: DeltaDispatch): void {
    if (this.isCurrentGateway(dispatch.gateway)) dispatch.gateway.cooldownUntil = this.now() + randomInt(55_000, 65_001);
  }

  isCurrentGateway(gateway: DeltaGateway): boolean {
    return this.#gateways.has(gateway);
  }

  private current(dispatch: DeltaDispatch): DeltaScope | undefined {
    if (!this.isCurrentGateway(dispatch.gateway)) return;
    const state = this.scopes.get(dispatch.scope);
    return state?.session === dispatch.session ? state : undefined;
  }

  private touch(key: string, state: DeltaScope): void {
    this.scopes.delete(key);
    this.scopes.set(key, state);
    while (this.bytes > this.maxBytes || this.scopes.size > this.maxEntries) {
      this.remove(this.scopes.keys().next().value!);
    }
    this.scheduleExpiry();
  }

  private dropBase(state: DeltaScope): void {
    if (!state.base) return;
    this.bytes -= state.base.body.length;
    state.base = undefined;
  }

  private remove(key: string): void {
    const state = this.scopes.get(key);
    if (state) this.dropBase(state);
    this.scopes.delete(key);
  }

  private evictExpired(now: number): void {
    for (const [key, scope] of this.scopes) {
      if (scope.expiresAt <= now) this.remove(key);
    }
  }

  private scheduleExpiry(): void {
    clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined;
    const now = this.now();
    const cached = new Set<DeltaGateway>();
    for (const scope of this.scopes.values()) {
      if (scope.base) cached.add(scope.gateway);
    }
    let expiresAt = Infinity;
    for (const gateway of this.#gateways.keys()) {
      if (gateway.requests || cached.has(gateway)) continue;
      if (gateway.cooldownUntil <= now) this.removeGateway(gateway);
      else expiresAt = Math.min(expiresAt, gateway.cooldownUntil);
    }
    for (const [key, scope] of this.scopes) {
      if (this.isCurrentGateway(scope.gateway)) expiresAt = Math.min(expiresAt, scope.expiresAt);
      else this.remove(key);
    }
    if (!Number.isFinite(expiresAt)) return;
    this.expiryTimer = setTimeout(() => {
      this.evictExpired(this.now());
      this.scheduleExpiry();
    }, Math.max(1, expiresAt - now));
    this.expiryTimer.unref();
  }
}

export const requestDeltas = new RequestDeltaStore();
export const clearManagedRequestDeltas = (): void => requestDeltas.clear();

export const clearManagedRequestDeltaGateway = (gateway: string, credential: string, providerId?: string): void =>
  requestDeltas.clearGateway(gateway, credential, providerId);

export const discardManagedRequestDeltaBases = (): void => requestDeltas.discardBases();

import { PROTOCOL_VERSION, type Envelope } from './protocol.js';
import { DEVICE_SIGNATURE_RESPONSE_CHANNEL } from './deviceSignedPushes.js';
export const DEVICE_SIGNATURE_PURPOSE = 'cindy-device-link/device-signature/1';
export const DEVICE_SIGNATURE_REQUEST_CHANNEL = 'device-link:device-signature:request';
export const DEVICE_SIGNATURE_LARGE_BODY_CHARS = 8 * 1024;
const LARGE_DIGEST_WAIT_MS = 1_000;
const MAX_NONCE_CHARS = 128;
const MAX_ORDER_AFTER = 2 ** 52;
const MAX_ORDER_PEERS = 256;
const ANSWER_WINDOW_MS = 10_000;
const ANSWERS_PER_PEER = 10;
const ANSWERS_IN_TOTAL = 50;
const OWN_NUMBER_KINDS: ReadonlySet<string> = new Set(['push', 'link-close']);
const ENVELOPE_ID_KINDS: ReadonlySet<string> = new Set(['invoke', 'link-open', 'link-accept']);

export interface DeviceSignature {
  v: 1;
  at: number;
  o: number;
  n?: string;
  s: string;
}

export interface DeviceSignatureFields {
  from: string;
  to: string;
  kind: string;
  channel: string;
  id: string;
  at: number;
  order: number;
  digest: string;
}

export interface DeviceSigningKey {
  deviceId: string;
  now(): number;
  sign(text: string): string;
}

export interface DeviceSigner {
  key(): DeviceSigningKey | null;
  digest(body: string): string;
  digestLarge?(body: string): Promise<string>;
}

export function deviceSignatureText(fields: DeviceSignatureFields): string {
  return JSON.stringify([DEVICE_SIGNATURE_PURPOSE, fields.from, fields.to, fields.kind, fields.channel,
    fields.id, fields.at, fields.order, fields.digest]);
}

export function signedChannel(payload: unknown): string {
  const channel = (payload as { channel?: unknown } | null | undefined)?.channel;
  return typeof channel === 'string' ? channel : '';
}

function withoutDeviceSignature<T>(payload: T): T {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !('deviceSignature' in payload)) return payload;
  const body: { deviceSignature?: unknown } = { ...payload };
  delete body.deviceSignature;
  return body as T;
}

export function withDeviceSignature<T extends Omit<Envelope, 'id'> & { id?: string }>(
  signer: DeviceSigner | null | undefined,
  env: T,
  newId: () => string,
  bodyDigest?: string,
  orderOf: (at: number) => number = at => at,
): T {
  const ownNumber = OWN_NUMBER_KINDS.has(env.kind);
  if (!env.dst || !env.payload || typeof env.payload !== 'object' || Array.isArray(env.payload)
    || (!ownNumber && !(env.id && ENVELOPE_ID_KINDS.has(env.kind)))) return env;
  const payload = withoutDeviceSignature(env.payload);
  const unsigned = payload === env.payload ? env : { ...env, payload };
  if (!signer) return unsigned;
  try {
    const key = signer.key();
    if (!key) return unsigned;
    const nonce = ownNumber ? newId() : undefined;
    const at = key.now(), order = orderOf(at);
    const s = key.sign(deviceSignatureText({
      from: key.deviceId,
      to: env.dst,
      kind: env.kind,
      channel: signedChannel(payload),
      id: nonce ?? env.id!,
      at,
      order,
      digest: bodyDigest ?? signer.digest(JSON.stringify(payload)),
    }));
    const deviceSignature: DeviceSignature = { v: 1, at, o: order, ...(nonce ? { n: nonce } : {}), s };
    return { ...env, payload: { ...payload, deviceSignature } };
  } catch {
    return unsigned;
  }
}

export interface LargeBodyTurn {
  digest?: string;
  leave(): void;
}

interface LargeBodyLane {
  tail: Promise<void>;
  waiting: Set<(error: Error) => void>;
  pushes: AbortController;
}

export class LargeBodyDigests {
  private readonly lanes = new Map<string, LargeBodyLane>();

  enter(signer: DeviceSigner | null | undefined, dst: string, payload?: unknown,
    cancelled: ReadonlyArray<AbortSignal | undefined> = []): Promise<LargeBodyTurn> | undefined {
    const known = this.lanes.get(dst);
    const body = this.largeBody(signer, payload);
    if (!known && body === undefined) return undefined;
    const lane = known ?? { tail: Promise.resolve(), waiting: new Set(), pushes: new AbortController() };
    let leave!: () => void;
    const left = new Promise<void>((resolve) => { leave = resolve; });
    const earlier = lane.tail;
    const tail = earlier.then(() => left);
    lane.tail = tail;
    this.lanes.set(dst, lane);
    void tail.then(() => { if (lane.tail === tail && this.lanes.get(dst) === lane) this.lanes.delete(dst); });
    const digest = body === undefined ? undefined : this.digest(signer!, body);
    return new Promise<LargeBodyTurn>((resolve, reject) => {
      const signals = cancelled.filter((signal): signal is AbortSignal => signal !== undefined);
      const finish = () => {
        lane.waiting.delete(fail);
        for (const signal of signals) signal.removeEventListener('abort', abort);
      };
      const fail = (error: unknown) => { finish(); leave(); reject(error); };
      const abort = () => fail(signals.find(signal => signal.aborted)?.reason ?? new Error('cancelled'));
      lane.waiting.add(fail);
      for (const signal of signals) signal.addEventListener('abort', abort, { once: true });
      if (signals.some(signal => signal.aborted)) { abort(); return; }
      void earlier.then(() => digest).then((value) => { finish(); resolve({ ...(value === undefined ? {} : { digest: value }), leave }); });
    });
  }

  enterPush(dst: string): Promise<LargeBodyTurn> | undefined {
    const lane = this.lanes.get(dst);
    return lane && this.enter(null, dst, undefined, [lane.pushes.signal]);
  }

  dropPushes(dst: string, error: Error): void {
    const lane = this.lanes.get(dst);
    if (!lane) return;
    const { pushes } = lane;
    lane.pushes = new AbortController();
    pushes.abort(error);
  }

  abandon(dst: string, error: Error): void {
    const lane = this.lanes.get(dst);
    this.lanes.delete(dst);
    for (const fail of [...lane?.waiting ?? []]) fail(error);
  }

  abandonAll(error: Error, keep?: (dst: string) => boolean): void {
    for (const dst of [...this.lanes.keys()]) if (!keep?.(dst)) this.abandon(dst, error);
  }

  private largeBody(signer: DeviceSigner | null | undefined, payload: unknown): string | undefined {
    if (!signer?.digestLarge || payload === undefined) return undefined;
    try {
      const body = signer.key() ? JSON.stringify(withoutDeviceSignature(payload)) : '';
      return body.length > DEVICE_SIGNATURE_LARGE_BODY_CHARS ? body : undefined;
    } catch {
      return undefined;
    }
  }

  private async digest(signer: DeviceSigner, body: string): Promise<string | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        signer.digestLarge!(body),
        new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), LARGE_DIGEST_WAIT_MS); }),
      ]);
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }
}

export function deviceSignatureRequestNonce(env: Envelope): string | null {
  if (env.kind !== 'push' || signedChannel(env.payload) !== DEVICE_SIGNATURE_REQUEST_CHANNEL) return null;
  const nonce = (env.payload as { payload?: { n?: unknown } | null }).payload?.n;
  return typeof nonce === 'string' && nonce.length > 0 && nonce.length <= MAX_NONCE_CHARS ? nonce : null;
}

export class DeviceSignatureAnswerLimit {
  private readonly peers = new Map<string, { since: number; count: number }>();
  private total = { since: Number.NEGATIVE_INFINITY, count: 0 };

  allow(peer: string, now: number): boolean {
    if (now - this.total.since >= ANSWER_WINDOW_MS) this.total = { since: now, count: 0 };
    for (const [other, { since }] of this.peers) if (now - since >= ANSWER_WINDOW_MS) this.peers.delete(other);
    const answers = this.peers.get(peer) ?? { since: now, count: 0 };
    if (answers.count >= ANSWERS_PER_PEER || this.total.count >= ANSWERS_IN_TOTAL) return false;
    answers.count += 1;
    this.total.count += 1;
    this.peers.set(peer, answers);
    return true;
  }
}

export class DeviceSignatureOrders {
  private readonly last = new Map<string, number>();

  next(peer: string | undefined, at: number): number {
    const last = peer === undefined ? undefined : this.last.get(peer);
    if (last === undefined) return at;
    if (at > last) { this.last.delete(peer!); return at; }
    this.last.set(peer!, last + 1);
    return last + 1;
  }

  continueAfter(peer: string, question: Envelope): void {
    const after = (question.payload as { payload?: { after?: unknown } | null }).payload?.after;
    if (typeof after !== 'number' || !Number.isSafeInteger(after) || after < 0 || after > MAX_ORDER_AFTER) return;
    this.last.delete(peer);
    if (this.last.size >= MAX_ORDER_PEERS) this.last.delete(this.last.keys().next().value!);
    this.last.set(peer, after);
  }
}

export function deviceSignatureResponse(dst: string, nonce: string): Envelope {
  return { v: PROTOCOL_VERSION, kind: 'push', dst, payload: { channel: DEVICE_SIGNATURE_RESPONSE_CHANNEL, payload: { n: nonce } } };
}

export function carriesDeviceSignature(payload: unknown): boolean {
  const value = (payload as { deviceSignature?: { v?: unknown; s?: unknown } } | null | undefined)?.deviceSignature;
  return !!value && typeof value === 'object' && value.v === 1 && typeof value.s === 'string';
}

import {
  DEVICE_LINK_REVOCATION_COUNTS_V1, DeviceLinkRevocationError, type DeviceLinkReadTarget, type DeviceLinkRevocationCapture,
  type DeviceLinkRevocationEvidence,
} from '@cindy/maker-shared/device-link-revocation';
import { randomUUID } from 'node:crypto';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

export interface SettingsObservationConnection {
  readonly key: string;
  readonly signal: AbortSignal;
  current(): boolean;
}

export interface SettingsObservationPorts {
  readonly hostInstance: string;
  ownerId(): string | null;
  profileKey(): string | null;
  holdGeneration(): number;
  held(): boolean;
  fileVersion(): string | undefined;
  fileDigest(version: string): string | undefined;
}

type Observed = Readonly<{
  epoch: string;
  observer: string;
  connection: SettingsObservationConnection;
  owner: string;
  profileKey: string;
  hold: number;
  seq: number;
  attested: boolean;
  version?: string;
  counts: Readonly<Record<string, number>>;
}>;

const MAX_ID = 256;
const MAX_COUNTS = 4096;

function refuse(): never {
  return throwIpcError('PRECONDITION_FAILED', 'Desktop settings observation is not continuous');
}

function text(value: unknown, required = true): value is string {
  return typeof value === 'string' ? value.length > 0 && value.length <= MAX_ID && value.trim() === value : !required && value === undefined;
}

function parseCounts(value: unknown): Readonly<Record<string, number>> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) return;
  const entries = Object.entries(value);
  if (entries.length > MAX_COUNTS) return;
  const counts: Record<string, number> = {};
  for (const [key, count] of entries) {
    if (!key || key.length > 1024 || !Number.isSafeInteger(count) || (count as number) < 0) return;
    counts[key] = count as number;
  }
  return Object.freeze(counts);
}

function parse(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) refuse();
  const message = raw as Record<string, unknown>;
  const operation = message.operation;
  if (operation === 'close') return text(message.epoch) ? { operation, epoch: message.epoch } as const : refuse();
  if ((operation !== 'open' && operation !== 'attest' && operation !== 'commit') || !text(message.observer) ||
      !Number.isSafeInteger(message.seq) || (message.seq as number) < 0) refuse();
  const seq = message.seq as number;
  if (operation === 'open') {
    if (message.version !== undefined || message.counts !== undefined || message.digest !== undefined || message.epoch !== undefined) refuse();
    return { operation, observer: message.observer, seq } as const;
  }
  const counts = parseCounts(message.counts);
  if (!counts || !text(message.version) || !text(message.epoch)) refuse();
  if (operation === 'commit') {
    if (message.digest !== undefined) refuse();
    return { operation, epoch: message.epoch, observer: message.observer, seq, version: message.version, counts } as const;
  }
  if (typeof message.digest !== 'string' || !/^[0-9a-f]{64}$/.test(message.digest)) refuse();
  return { operation, epoch: message.epoch, observer: message.observer, seq, version: message.version, digest: message.digest, counts } as const;
}

function monotonic(previous: Readonly<Record<string, number>>, next: Readonly<Record<string, number>>) {
  return Object.entries(previous).every(([key, count]) => (next[key] ?? -1) >= count);
}

export function createSettingsObservation(ports: SettingsObservationPorts) {
  let active: Observed | undefined;

  function retire() {
    active = undefined;
  }

  function current(): Observed | undefined {
    const observed = active;
    if (!observed) return;
    try {
      if (!observed.connection.signal.aborted && observed.connection.current() && ports.ownerId() === observed.owner &&
          ports.profileKey() === observed.profileKey && !ports.held() && ports.holdGeneration() === observed.hold) return observed;
    } catch {}
    retire();
  }

  function evidence(): DeviceLinkRevocationEvidence | undefined {
    const observed = current();
    if (!observed?.attested || !observed.version) return;
    let version: string | undefined;
    try { version = ports.fileVersion(); } catch {}
    if (version !== observed.version) return;
    return { format: DEVICE_LINK_REVOCATION_COUNTS_V1, counts: observed.counts };
  }

  function proven(version: string, digest: string) {
    try { return ports.fileVersion() === version && ports.fileDigest(version) === digest && ports.fileVersion() === version; } catch {
      return false;
    }
  }

  function receive(raw: unknown, connection: SettingsObservationConnection) {
    let message: ReturnType<typeof parse>;
    try { message = parse(raw); } catch (error) {
      retire();
      throw error;
    }
    if (message.operation === 'close') {
      if (active?.epoch === message.epoch && active.connection.key === connection.key) retire();
      return { epoch: message.epoch, closed: true };
    }
    if (message.operation === 'open') {
      retire();
      const owner = ports.ownerId();
      const profileKey = ports.profileKey();
      if (!owner || !profileKey || ports.held() || connection.signal.aborted || !connection.current()) refuse();
      const epoch = randomUUID();
      active = Object.freeze({
        epoch, observer: message.observer, connection, owner, profileKey, hold: ports.holdGeneration(), seq: message.seq,
        attested: false, counts: Object.freeze({}),
      });
      return { epoch, seq: message.seq };
    }
    const observed = current();
    if (!observed || observed.epoch !== message.epoch || observed.connection.key !== connection.key ||
        observed.observer !== message.observer || !monotonic(observed.counts, message.counts) ||
        (message.operation === 'attest'
          ? observed.attested || message.seq < observed.seq || !proven(message.version, message.digest)
          : !observed.attested || message.seq !== observed.seq + 1)) {
      retire();
      refuse();
    }
    if (message.operation === 'attest') {
      active = Object.freeze({ ...observed, attested: true, seq: message.seq, version: message.version, counts: message.counts });
      return { epoch: observed.epoch, seq: message.seq };
    }
    active = Object.freeze({ ...observed, seq: message.seq, version: message.version, counts: message.counts });
    return { epoch: observed.epoch, seq: message.seq };
  }

  return {
    receive,
    evidence,
    current,
    retire,
  };
}

type Reader = {
  capture(target: DeviceLinkReadTarget): DeviceLinkRevocationCapture;
  assertCurrent(capture: DeviceLinkRevocationCapture): void;
};

export function bindObservedSettings<T extends Reader>(reader: T, observation: ReturnType<typeof createSettingsObservation>,
  hostInstance: string): T {
  function unknown(target: DeviceLinkReadTarget): DeviceLinkRevocationCapture {
    return { state: 'unknown', target, reason: 'evidence-unavailable' };
  }
  return {
    ...reader,
    capture(target: DeviceLinkReadTarget): DeviceLinkRevocationCapture {
      const before = observation.current();
      const inner = reader.capture(target);
      if (inner.state !== 'current') return inner;
      if (!before || observation.current() !== before) return unknown(target);
      return { state: 'current', target, stamp: JSON.stringify([hostInstance, before.epoch, inner.stamp]) };
    },
    assertCurrent(capture: DeviceLinkRevocationCapture): void {
      if (capture.state !== 'current') return reader.assertCurrent(capture);
      let parsed: unknown;
      try { parsed = JSON.parse(capture.stamp); } catch {}
      const before = observation.current();
      if (!Array.isArray(parsed) || parsed.length !== 3 || parsed[0] !== hostInstance || !before || parsed[1] !== before.epoch ||
          typeof parsed[2] !== 'string') throw new DeviceLinkRevocationError(unknown(capture.target));
      reader.assertCurrent({ ...capture, stamp: parsed[2] });
      if (observation.current() !== before) throw new DeviceLinkRevocationError(unknown(capture.target));
    },
  };
}

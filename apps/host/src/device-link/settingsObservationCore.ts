import {
  DEVICE_LINK_REVOCATION_COUNTS_V1, DeviceLinkRevocationError, type DeviceLinkReadTarget, type DeviceLinkRevocationCapture,
  type DeviceLinkRevocationEvidence,
} from '@cindy/maker-shared/device-link-revocation';
import { randomUUID } from 'node:crypto';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { SettingsHandover, SettingsOwnership, SettingsRelease } from './settingsOwnershipCore.ts';

export interface SettingsObservationConnection {
  readonly key: string;
  readonly signal: AbortSignal;
  current(): boolean;
  endedNormally?(): boolean;
}

export interface SettingsObservationPorts {
  readonly hostInstance: string;
  ownerId(): string | null;
  profileKey(): string | null;
  holdGeneration(): number;
  held(): boolean;
  fileVersion(): string | undefined;
  fileDigest(version: string): string | undefined;
  readonly ownership?: Pick<SettingsOwnership, 'begin' | 'handback'>;
  pidAlive?(pid: number): boolean;
  committed?(version: string | undefined): void;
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
  pid?: number;
  handover?: SettingsHandover;
  version?: string;
  counts: Readonly<Record<string, number>>;
  onAbort?: () => void;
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
  if (operation === 'close') {
    return text(message.epoch) && (message.handback === undefined || typeof message.handback === 'boolean')
      ? { operation, epoch: message.epoch, handback: message.handback === true } as const : refuse();
  }
  if ((operation !== 'open' && operation !== 'attest' && operation !== 'commit') || !text(message.observer) ||
      !Number.isSafeInteger(message.seq) || (message.seq as number) < 0) refuse();
  const seq = message.seq as number;
  if (operation === 'open') {
    if (message.version !== undefined || message.counts !== undefined || message.digest !== undefined || message.epoch !== undefined ||
        (message.pid !== undefined && (!Number.isSafeInteger(message.pid) || (message.pid as number) < 2))) refuse();
    return { operation, observer: message.observer, seq, pid: message.pid as number | undefined } as const;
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

  function retire(how: SettingsRelease = 'abnormal') {
    const observed = active;
    active = undefined;
    if (!observed) return;
    if (observed.onAbort) observed.connection.signal.removeEventListener('abort', observed.onAbort);
    if (observed.handover) observed.handover.release(how);
    else if (how === 'normal' && observed.pid !== undefined) ports.ownership?.handback({ pid: observed.pid });
    ports.committed?.(undefined);
  }

  function ended(observed: Observed): SettingsRelease {
    try {
      return observed.connection.signal.aborted && observed.connection.endedNormally?.() === true && ports.ownerId() === observed.owner &&
        ports.profileKey() === observed.profileKey && !ports.held() && ports.holdGeneration() === observed.hold ? 'normal' : 'abnormal';
    } catch {
      return 'abnormal';
    }
  }

  function current(): Observed | undefined {
    const observed = active;
    if (!observed) return;
    try {
      if (!observed.connection.signal.aborted && observed.connection.current() && ports.ownerId() === observed.owner &&
          ports.profileKey() === observed.profileKey && !ports.held() && ports.holdGeneration() === observed.hold) return observed;
    } catch {}
    if (active === observed) retire(ended(observed));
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
      if (active?.epoch === message.epoch && active.connection.key === connection.key) retire(message.handback ? 'normal' : 'abnormal');
      return { epoch: message.epoch, closed: true };
    }
    if (message.operation === 'open') {
      retire();
      const owner = ports.ownerId();
      const profileKey = ports.profileKey();
      const pid = message.pid;
      if (!owner || !profileKey || ports.held() || connection.signal.aborted || !connection.current() ||
          (ports.ownership && (pid === undefined || ports.pidAlive?.(pid) === false))) refuse();
      const epoch = randomUUID();
      const onAbort = ports.ownership ? () => { if (active?.epoch === epoch) current(); } : undefined;
      active = Object.freeze({
        epoch, observer: message.observer, connection, owner, profileKey, hold: ports.holdGeneration(), seq: message.seq,
        attested: false, counts: Object.freeze({}), ...(pid === undefined ? {} : { pid }), ...(onAbort ? { onAbort } : {}),
      });
      if (onAbort) connection.signal.addEventListener('abort', onAbort, { once: true });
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
      if (ports.ownership) return handOver(observed, message, ports.ownership);
      active = Object.freeze({ ...observed, attested: true, seq: message.seq, version: message.version, counts: message.counts });
      ports.committed?.(undefined);
      return { epoch: observed.epoch, seq: message.seq };
    }
    active = Object.freeze({ ...observed, seq: message.seq, version: message.version, counts: message.counts });
    ports.committed?.(message.version);
    return { epoch: observed.epoch, seq: message.seq };
  }

  async function handOver(observed: Observed, message: Extract<ReturnType<typeof parse>, { operation: 'attest' }>,
    ownership: Pick<SettingsOwnership, 'begin'>) {
    let handover: SettingsHandover;
    try {
      handover = ownership.begin({ pid: observed.pid ?? 0 });
    } catch (error) {
      retire();
      throw error;
    }
    const pending: Observed = Object.freeze({ ...observed, handover });
    active = pending;
    await handover.drained;
    if (current() !== pending) refuse();
    if (!proven(message.version, message.digest)) {
      retire('normal');
      refuse();
    }
    try {
      handover.confirm();
    } catch (error) {
      retire('normal');
      throw error;
    }
    active = Object.freeze({ ...pending, attested: true, seq: message.seq, version: message.version, counts: message.counts });
    ports.committed?.(undefined);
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

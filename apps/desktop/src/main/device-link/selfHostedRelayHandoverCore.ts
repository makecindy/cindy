import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { watchPath } from '../pathWatch.js';
import type { RelayHostHandOverSteps } from './selfHostedRelayHostRunnerCore.js';

export const RELAY_HANDOVER_FILE = 'host-handover.json';

export type RelayHandoverPhase = 'stopping' | 'released' | 'host-running' | 'returned';

export interface RelayHandoverRecord {
  readonly version: 1;
  readonly handoverId: string;
  readonly owner: string;
  readonly phase: RelayHandoverPhase;
  readonly desktopInstance: string;
  readonly hostInstance: string | null;
  readonly updatedAt: number;
}

export type RelayHandoverRead =
  | { status: 'none' }
  | { status: 'unreadable' }
  | { status: 'record'; record: RelayHandoverRecord };

export interface RelayHandoverProof {
  readonly status: 'released';
  readonly handoverId: string;
  readonly owner: string;
  readonly lockFile: string;
  readonly releasedAt: number;
}

export type RelayHandoverErrorCode =
  | 'RELAY_HANDED_OVER'
  | 'RELAY_HANDOVER_CONFLICT'
  | 'RELAY_HANDOVER_NOT_RELEASED'
  | 'RELAY_HANDOVER_MISMATCH';

export class RelayHandoverError extends Error {
  constructor(readonly code: RelayHandoverErrorCode, message: string) {
    super(message);
    this.name = 'RelayHandoverError';
  }
}

const PHASES: readonly RelayHandoverPhase[] = ['stopping', 'released', 'host-running', 'returned'];

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256;
}

function parseRecord(text: string): RelayHandoverRecord | null {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return null; }
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (record.version !== 1 || !nonEmpty(record.handoverId) || !nonEmpty(record.owner) || !nonEmpty(record.desktopInstance) ||
      !PHASES.includes(record.phase as RelayHandoverPhase) || !(record.hostInstance === null || nonEmpty(record.hostInstance)) ||
      typeof record.updatedAt !== 'number' || !Number.isFinite(record.updatedAt)) {
    return null;
  }
  return {
    version: 1,
    handoverId: record.handoverId,
    owner: record.owner,
    phase: record.phase as RelayHandoverPhase,
    desktopInstance: record.desktopInstance,
    hostInstance: record.hostInstance as string | null,
    updatedAt: record.updatedAt,
  };
}

export function readRelayHandover(file: string): RelayHandoverRead {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? { status: 'none' } : { status: 'unreadable' };
  }
  const record = parseRecord(text);
  return record ? { status: 'record', record } : { status: 'unreadable' };
}

export function writeRelayHandover(file: string, record: RelayHandoverRecord): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(record), { mode: 0o600, flush: true });
    fs.renameSync(temporary, file);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

export function removeRelayHandover(file: string): void {
  fs.rmSync(file, { force: true });
}

export interface RelayHandoverWatcher {
  close(): void;
}

export type RelayHandoverWatch = (directory: string, changed: (name: string | null) => void,
  failed: () => void) => RelayHandoverWatcher;

export interface RelayHandoverReturnOptions {
  lockFree(): boolean;
  watch?: RelayHandoverWatch;
  later?(run: () => void, attempt: number): () => void;
}

const watchDirectory: RelayHandoverWatch = (directory, changed, failed) => {
  const watcher = watchPath(directory, {}, (_event, name) => changed(name === null ? null : String(name)));
  watcher.on('error', failed);
  return watcher;
};

const LOCK_RETRY_MS = 25;
const LOCK_RETRY_MAX_MS = 1_000;

const retryLater = (run: () => void, attempt: number) => {
  // real-wait: Host seals the record just before it releases the relay lock, and nothing signals the release itself
  const timer = setTimeout(run, Math.min(LOCK_RETRY_MS * 2 ** Math.min(attempt, 6), LOCK_RETRY_MAX_MS));
  timer.unref?.();
  return () => clearTimeout(timer);
};

export function watchRelayHandoverReturn(file: string, handoverId: string, onReturned: () => void,
  options: RelayHandoverReturnOptions): () => void {
  const name = path.basename(file);
  const later = options.later ?? retryLater;
  let closed = false;
  let watcher: RelayHandoverWatcher | null = null;
  let cancelRetry: (() => void) | null = null;
  let attempts = 0;
  let failed = false;
  const stop = () => {
    if (closed) return;
    closed = true;
    cancelRetry?.();
    cancelRetry = null;
    if (!failed) watcher?.close();
  };
  const check = () => {
    if (closed) return;
    cancelRetry?.();
    cancelRetry = null;
    const read = readRelayHandover(file);
    if (read.status !== 'record' || read.record.handoverId !== handoverId || read.record.phase !== 'returned') return;
    if (!options.lockFree()) {
      cancelRetry = later(check, attempts++);
      return;
    }
    stop();
    onReturned();
  };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  watcher = (options.watch ?? watchDirectory)(path.dirname(file), changed => {
    if (!failed && (changed === null || changed === name)) check();
  }, () => {
    failed = true;
    watcher?.close();
    check();
  });
  check();
  return stop;
}

export interface DesktopRelayHandoverPorts {
  file(): string;
  lockFile(): string;
  owner(): string | null;
  instance: string;
  now?(): number;
}

export type DesktopRelayHandoverStatus =
  | { status: 'none' }
  | { status: 'unreadable' }
  | { status: 'record'; handoverId: string; phase: RelayHandoverPhase };

export type DesktopRelayResumeResult = 'resumed' | 'mismatch' | 'not-returned';

export function createDesktopRelayHandover(ports: DesktopRelayHandoverPorts) {
  const now = ports.now ?? Date.now;
  let resumeId: string | null = null;

  function settledForDesktop(record: RelayHandoverRecord, owner: string | null): boolean {
    if (record.owner !== owner) return false;
    if (record.phase === 'returned') return true;
    return record.phase === 'stopping' && (record.desktopInstance !== ports.instance || record.handoverId === resumeId);
  }

  function admitStart(): () => void {
    const file = ports.file();
    const read = readRelayHandover(file);
    if (read.status === 'none') return () => {};
    if (read.status === 'record' && settledForDesktop(read.record, ports.owner())) {
      const admitted = read.record;
      return () => {
        const current = readRelayHandover(file);
        if (current.status !== 'record' || current.record.handoverId !== admitted.handoverId || current.record.phase !== admitted.phase) return;
        removeRelayHandover(file);
        resumeId = null;
      };
    }
    throw new RelayHandoverError('RELAY_HANDED_OVER', 'The local relay is handed over to Host');
  }

  function begin(handoverId: string = randomUUID()) {
    const owner = ports.owner();
    const file = ports.file();
    const lockFile = ports.lockFile();
    let written: RelayHandoverRecord | null = null;
    const steps: RelayHostHandOverSteps = {
      prepare() {
        if (!owner || ports.owner() !== owner) {
          throw new RelayHandoverError('RELAY_HANDOVER_CONFLICT', 'The relay account changed before the handover');
        }
        const read = readRelayHandover(file);
        if (read.status === 'unreadable' || (read.status === 'record' && !settledForDesktop(read.record, owner))) {
          throw new RelayHandoverError('RELAY_HANDOVER_CONFLICT', 'Another relay handover is still open');
        }
        const starting: RelayHandoverRecord = { version: 1, handoverId, owner, phase: 'stopping', desktopInstance: ports.instance, hostInstance: null,
          updatedAt: now() };
        writeRelayHandover(file, starting);
        written = starting;
      },
      seal() {
        const discardStopping = () => {
          const current = readRelayHandover(file);
          if (current.status === 'record' && current.record.handoverId === handoverId && current.record.phase === 'stopping') {
            removeRelayHandover(file);
          }
        };
        if (!written || ports.owner() !== owner) {
          if (written) discardStopping();
          throw new RelayHandoverError('RELAY_HANDOVER_CONFLICT', 'The relay account changed during the handover');
        }
        const sealed: RelayHandoverRecord = { ...written, phase: 'released', updatedAt: now() };
        try {
          writeRelayHandover(file, sealed);
        } catch (error) {
          discardStopping();
          throw error;
        }
        written = sealed;
      },
    };
    return {
      handoverId,
      steps,
      written: () => written,
      proof(): RelayHandoverProof | null {
        if (written?.phase !== 'released' || !owner) return null;
        return { status: 'released', handoverId, owner, lockFile, releasedAt: written.updatedAt };
      },
    };
  }

  function status(): DesktopRelayHandoverStatus {
    const read = readRelayHandover(ports.file());
    if (read.status !== 'record') return read;
    return { status: 'record', handoverId: read.record.handoverId, phase: read.record.phase };
  }

  function awaitingReturn(): string | null {
    const read = readRelayHandover(ports.file());
    if (read.status !== 'record' || read.record.owner !== ports.owner()) return null;
    return read.record.phase === 'stopping' ? null : read.record.handoverId;
  }

  function resume(handoverId: string): DesktopRelayResumeResult {
    const read = readRelayHandover(ports.file());
    if (read.status === 'none') {
      resumeId = null;
      return 'resumed';
    }
    if (read.status === 'unreadable') return 'not-returned';
    const { record } = read;
    if (record.owner !== ports.owner() || record.handoverId !== handoverId) return 'mismatch';
    if (record.phase === 'released' || record.phase === 'host-running') return 'not-returned';
    if (record.phase === 'stopping' && record.desktopInstance === ports.instance) resumeId = handoverId;
    return 'resumed';
  }

  return { admitStart, begin, status, awaitingReturn, resume };
}

export type DesktopRelayHandover = ReturnType<typeof createDesktopRelayHandover>;

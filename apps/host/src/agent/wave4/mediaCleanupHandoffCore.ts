import { WRITER_ADMISSION_LEDGER_FILE } from '@cindy/maker-core/handover-gate';
import { isHostLeaseDatabaseName } from '../../runtime-lock.js';
import fs from 'node:fs';
import path from 'node:path';
import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { dataOwnerStorageKey } from '../../../../desktop/src/main/dataOwnerPath.js';
import { ownerDatabasePath } from '../../../../desktop/src/main/localDb/modelDefaultsProfile.js';
import { remoteMediaTraffic } from '../../../../desktop/src/main/device-link/remoteMediaDrainCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';

type Check = () => void;
type Acknowledgement = {
  document: DocumentRegistration;
  operation: symbol;
  writers: number;
  localEntries: number;
};

export interface MediaWindowPause {
  drained: Promise<Acknowledgement>;
  assertCurrent: Check;
  release(): Promise<void> | void;
}

export interface CleanupParticipants {
  captureProfiles(): {
    complete: boolean;
    profiles: readonly {
      root: string;
      ledger: string;
      owner: DocumentRegistration['owner'];
      openedLedger: Pick<fs.BigIntStats, 'dev' | 'ino' | 'birthtimeNs'>;
    }[];
    assertCurrent: Check;
  };
  capture(): {
    revision: number;
    complete: boolean;
    documents: readonly DocumentRegistration[];
  };
  pause(document: DocumentRegistration, operation: symbol, signal: AbortSignal): MediaWindowPause;
}

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Media cleanup requires all writers and windows to be accounted for');
}

function identity(file: string, directory: boolean) {
  const entry = fs.lstatSync(file, { bigint: true });
  if (!entry.ino || (directory ? !entry.isDirectory() : !entry.isFile() || entry.nlink !== 1n) ||
      fs.realpathSync.native(file) !== file) unavailable();
  return [entry.dev, entry.ino, entry.birthtimeNs].join('/');
}

export function captureSingleMediaLedger(
  participants: CleanupParticipants, profile: string, stamp: DocumentRegistration['owner'], databasePath: string,
) {
  const proof = participants.captureProfiles();
  const owner = stamp.dataOwnerId;
  const opened = proof.profiles[0]?.openedLedger;
  if (!opened?.ino) unavailable();
  const expected = [opened.dev, opened.ino, opened.birthtimeNs].join('/');
  const checkScope = () => {
    proof.assertCurrent();
    const [source] = proof.profiles;
    if (proof.complete !== true || proof.profiles.length !== 1 || source.root !== profile ||
        source.ledger !== databasePath || !matchesHostIpcOwnerStamp(source.owner, stamp)) unavailable();
  };
  checkScope();
  if (!owner || !/^[a-zA-Z0-9_-]+$/.test(owner) || process.env.XDT_OFFICIAL_SHARED_PROFILE === '1' ||
      process.env.XDT_SCHEDULER_PASSIVE === '1') unavailable();
  const file = ownerDatabasePath(profile, owner);
  if (databasePath !== file) unavailable();
  const name = path.basename(file);
  const owners = path.join(profile, 'owners');
  const key = dataOwnerStorageKey(owner);
  function inspect() {
    const entries = fs.readdirSync(profile);
    if (!entries.includes(name)) unavailable();
    for (const entry of entries) {
      if (entry === name || entry === name + '.model-defaults-origin.v1.json') continue;
      const base = entry.replace(/-(wal|shm|journal)$/, '');
      if (base === name || base === WRITER_ADMISSION_LEDGER_FILE || isHostLeaseDatabaseName(base)) {
        identity(path.join(profile, entry), false);
        continue;
      }
      if (/\.(?:db|sqlite3?)(?:$|[.-])/i.test(entry)) unavailable();
    }
    const values = [identity(profile, true), identity(file, false)];
    if (values[1] !== expected) unavailable();
    if (fs.lstatSync(owners, { bigint: true, throwIfNoEntry: false })) {
      values.push(identity(owners, true));
      const accounts = fs.readdirSync(owners);
      if (accounts.length !== 1 || accounts[0] !== key) unavailable();
      values.push(identity(path.join(owners, key), true));
    }
    return values.join(':');
  }
  const initial = inspect();
  return () => {
    checkScope();
    if (initial !== inspect()) unavailable();
  };
}

export async function withMediaCleanupHandoff<T>(
  participants: CleanupParticipants,
  origin: RequestDocumentScope,
  check: Check,
  work: (verify: Check) => Promise<T>,
): Promise<T> {
  check();
  const { registration, signal } = origin;
  const operation = Symbol();
  const initial = participants.capture();
  const revision = initial.revision;
  const windows = new Set(initial.documents);
  if (!Number.isSafeInteger(revision) || revision < 0 || initial.complete !== true ||
      !windows.has(registration) || initial.documents.length !== windows.size) unavailable();

  const roster = () => {
    check();
    signal.throwIfAborted();
    const now = participants.capture();
    if (now.complete !== true || now.revision !== revision || now.documents.length !== windows.size ||
        new Set(now.documents).size !== windows.size) unavailable();
    for (const doc of now.documents) {
      if (!windows.has(doc) || !matchesHostIpcOwnerStamp(registration.owner, doc.owner)) unavailable();
      doc.signal.throwIfAborted();
    }
  };
  roster();
  const pauses = new Map<DocumentRegistration, MediaWindowPause>();
  const stop = new AbortController();
  const cancelled = AbortSignal.any([signal, stop.signal, ...Array.from(windows, doc => doc.signal)]);
  const local = remoteMediaTraffic.pause();
  const deadline = setTimeout(() => stop.abort(), 12_000);
  deadline.unref();
  try {
    for (const doc of windows) {
      roster();
      const pause = participants.pause(doc, operation, cancelled);
      if (!pause || typeof pause.release !== 'function') unavailable();
      pauses.set(doc, pause);
      void pause.drained.catch(() => undefined);
      if (typeof pause.assertCurrent !== 'function') unavailable();
    }
    const acknowledged = Promise.all(Array.from(pauses, async ([doc, pause]) => {
      const receipt = await pause.drained;
      if (receipt.document !== doc || receipt.operation !== operation ||
          receipt.writers !== 0 || receipt.localEntries !== 0) unavailable();
    }));
    const interrupted = Promise.withResolvers<never>();
    const abort = () => interrupted.reject(new Error('Media cleanup interrupted'));
    cancelled.addEventListener('abort', abort, { once: true });
    try {
      if (cancelled.aborted) abort();
      await Promise.race([Promise.all([local.drain(), acknowledged]), interrupted.promise]);
    } finally {
      clearTimeout(deadline);
      cancelled.removeEventListener('abort', abort);
    }
    const verify = () => {
      cancelled.throwIfAborted();
      local.assertDrained();
      for (const pause of pauses.values()) pause.assertCurrent();
      roster();
    };
    verify();
    return await work(verify);
  } finally {
    clearTimeout(deadline);
    stop.abort();
    try {
      const releases = await Promise.allSettled(Array.from(pauses.values(), async pause => pause.release()));
      if (releases.some(item => item.status === 'rejected')) unavailable();
    } finally {
      local();
    }
  }
}

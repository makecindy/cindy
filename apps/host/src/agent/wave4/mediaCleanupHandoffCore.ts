import { randomUUID } from 'node:crypto';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { drainMediaDesktop } from '../../assembly/media-desktop-drain.js';
import { WRITER_ADMISSION_LEDGER_FILE } from '@cindy/maker-core/handover-gate';
import Database from 'better-sqlite3';
import { isHostLeaseDatabaseName, knownHostLeaseFileState } from '../../runtime-lock.js';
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
  operation: string;
  writers: number;
  localEntries: number;
};

export interface MediaWindowPause {
  drained: Promise<Acknowledgement>;
  assertCurrent: Check;
  release(): Promise<void> | void;
}

export interface CleanupParticipants {
  captureWindowSet(expected: ReadonlySet<DocumentRegistration>): Check;
  captureProfiles(): {
    assertExclusive: Check;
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
  pause?(document: DocumentRegistration, operation: string, signal: AbortSignal): MediaWindowPause;
  recheck?(): Promise<void>;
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

const historyFile = 'history-write-isolation.db';
const profileLock = /^(?:handover-reboot\.sqlite|[A-Za-z0-9_.-]+\.(?:mutation-)?lock\.(?:db|sqlite))$/;

function historyRevision(file: string) {
  const stat = fs.lstatSync(file, { bigint: true });
  return [identity(file, false), stat.size, stat.ctimeNs, stat.mtimeNs].join('/');
}

function inspectHistory(file: string) {
  const revision = historyRevision(file);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const header = Buffer.alloc(20);
    if (fs.readSync(fd, header) !== 20 || header.toString('latin1', 0, 16) !== 'SQLite format 3\0' ||
        header[18] !== 1 || header[19] !== 1) unavailable();
    const db = new Database(file, { readonly: true, fileMustExist: true, timeout: 0 });
    try {
      const entries = db.prepare('SELECT name, sql FROM sqlite_schema ORDER BY name LIMIT 4').all() as
        { name: string; sql: string | null }[];
      const expected = [
        'CREATE TABLE history_write ( resource TEXT PRIMARY KEY, execution TEXT NOT NULL, executor TEXT NOT NULL, baseline TEXT NOT NULL, claim_id TEXT NOT NULL )',
        'CREATE INDEX history_write_execution ON history_write(execution)',
      ];
      if (entries.length !== 3 || entries[2].name !== 'sqlite_autoindex_history_write_1' || entries[2].sql !== null ||
          expected.some((sql, i) => entries[i].sql?.replace(/\s+/g, ' ') !== sql) ||
          db.prepare('SELECT 1 FROM history_write LIMIT 1').get() || db.pragma('quick_check(1)', { simple: true }) !== 'ok')
        unavailable();
    } finally { db.close(); }
    if (historyRevision(file) !== revision) unavailable();
    return revision;
  } finally { fs.closeSync(fd); }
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
    proof.assertExclusive();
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
  let history: string | undefined;
  function inspect() {
    const entries = fs.readdirSync(profile);
    if (!entries.includes(name) || entries.some(entry => entry.toLowerCase() === 'profiles')) unavailable();
    for (const entry of entries) {
      if (entry === historyFile) continue;
      if (entry === name || entry === name + '.model-defaults-origin.v1.json') continue;
      if (entry === name + '.migration-runtime.json') {
        identity(path.join(profile, entry), false);
        continue;
      }
      const base = entry.replace(/-(wal|shm|journal)$/, '');
      if (isHostLeaseDatabaseName(base)) {
        const lease = path.join(profile, entry);
        if (entry !== base || !knownHostLeaseFileState(lease, fs.lstatSync(lease, { bigint: true }))) unavailable();
        continue;
      }
      if (base === name || base === WRITER_ADMISSION_LEDGER_FILE || profileLock.test(base)) {
        identity(path.join(profile, entry), false);
        continue;
      }
      if (/\.(?:db|sqlite3?)(?:$|[.-])/i.test(entry)) unavailable();
    }
    const values = [identity(profile, true), identity(file, false)];
    if (values[1] !== expected) unavailable();
    if (entries.includes(historyFile)) {
      const file = path.join(profile, historyFile);
      history ??= inspectHistory(file);
      if (history !== historyRevision(file)) unavailable();
      values.push(history);
    }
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
  context: HostIpcHandlerContext,
  check: Check,
  work: (verify: Check, confirm: () => Promise<void>) => Promise<T>,
): Promise<T> {
  check();
  const { registration, signal } = origin;
  const operation = randomUUID();
  const initial = participants.capture();
  const revision = initial.revision;
  const windows = new Set(initial.documents);
  if (!Number.isSafeInteger(revision) || revision < 0 || initial.complete !== true ||
      !windows.has(registration) || initial.documents.length !== windows.size) unavailable();

  const checkWindows = participants.captureWindowSet(windows);
  const roster = () => {
    check();
    checkWindows();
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
  let released = false;
  async function settle() {
    if (released) return;
    released = true;
    const results = await Promise.allSettled(Array.from(pauses.values(), async pause => pause.release()));
    if (results.some(item => item.status === 'rejected')) unavailable();
  }
  let desktop: Awaited<ReturnType<typeof drainMediaDesktop>>;
  try {
    for (const doc of participants.pause ? windows : []) {
      roster();
      const pause = participants.pause!(doc, operation, cancelled);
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
      const drain = drainMediaDesktop(context, windows, operation, cancelled);
      [desktop] = await Promise.race([Promise.all([drain, local.drain(), acknowledged]), interrupted.promise]);
      await Promise.race([settle(), interrupted.promise]);
    } finally {
      clearTimeout(deadline);
      cancelled.removeEventListener('abort', abort);
    }
    const verify = () => {
      cancelled.throwIfAborted();
      desktop.check();
      local.assertDrained();
      for (const pause of pauses.values()) pause.assertCurrent();
      roster();
    };
    verify();
    const confirm = async () => {
      verify();
      const expiry = setTimeout(() => stop.abort(), 5000);
      const aborted = Promise.withResolvers<never>();
      const interrupt = () => aborted.reject(new Error('Desktop confirmation interrupted'));
      cancelled.addEventListener('abort', interrupt, { once: true });
      try {
        await Promise.race([desktop.confirm(), aborted.promise]);
        verify();
        if (participants.recheck) {
          await Promise.race([participants.recheck(), aborted.promise]);
          verify();
        }
      } finally {
        cancelled.removeEventListener('abort', interrupt);
        clearTimeout(expiry);
      }
    };
    try { return await work(verify, confirm); }
    finally { await desktop.release(); }
  } finally {
    clearTimeout(deadline);
    stop.abort();
    try {
      if (!released) {
        const timeout = Promise.withResolvers<never>();
        const timer = setTimeout(() => timeout.reject(Error('Media release interrupted')), 5000);
        try { await Promise.race([settle(), timeout.promise]); } finally { clearTimeout(timer); }
      }
    } finally {
      local();
    }
  }
}

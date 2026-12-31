import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { createSqliteExclusiveFileLock } from '@cindy/maker-core/runtime-owner-lock';
import { restartStableIdentity } from '../restartStableIdentityCore.js';
import type { DomesticPlatform, DomesticProcess } from './domesticImOwnershipCore.js';

export interface RegionalIdentity {
  readonly dataOwnerId: string;
  readonly realm: string;
  readonly ownerGeneration: number;
  readonly profile: string;
  readonly instance: string;
}

export interface RegionalGuard {
  assertCurrent(): void;
  assertDeliveryCurrent?(): void;
}

export interface RegionalControl extends RegionalGuard {
  readonly peerInstance: string;
  readonly connectionId: string;
  assertConnectionCurrent(): void;
}

type Phase = 'prepare' | 'drained' | 'take' | 'active' | 'abort';
export interface RegionalReceipt {
  readonly operationId: string;
  readonly epoch: number;
  readonly phase: Phase;
  readonly generation: number;
  readonly source: string;
  readonly target: string;
  readonly holder: DomesticProcess;
  readonly connection: string;
}

export interface RegionalEvidence {
  preflight(): void;
  assertDrained(receipt: Readonly<RegionalReceipt>): void;
  assertActive(receipt: Readonly<RegionalReceipt>): void;
  assertRecovery(previous: Readonly<RegionalReceipt> | null): void;
}

function refuse(): never { throw new Error('[PRECONDITION_FAILED] Regional IM ownership could not be verified'); }
function sync(result: unknown) { if (result !== undefined) refuse(); }
function id(value: string) { if (typeof value !== 'string' || !value || value !== value.trim() || value.length > 512) refuse(); return value; }
const digest = (...values: string[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const inspectEntry = (file: string) => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
const key = (s: fs.BigIntStats) => [s.dev, s.ino, s.birthtimeNs].join('/');
function readFileStat(file: string, links = 1n) {
  const s = inspectEntry(file);
  if (!s?.isFile() || !s.ino || s.nlink !== links) refuse();
  return s;
}
function fileKey(file: string, links = 1n) {
  return key(readFileStat(file, links));
}
function ensureFile(file: string) {
  if (!inspectEntry(file)) {
    try { fs.closeSync(fs.openSync(file, 'wx', 0o600)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  return fileKey(file);
}
class Occupied extends Error { constructor() { super('[PRECONDITION_FAILED] Regional IM lease is occupied'); } }
function exclusive(file: string, check: () => void) {
  check();
  const identity = ensureFile(file);
  const lock = createSqliteExclusiveFileLock(file, name => {
    check();
    if (fileKey(name) !== identity) refuse();
    return new Database(name, { fileMustExist: true, timeout: 0 });
  });
  if (!lock.tryAcquire()) throw new Occupied();
  function current() { if (!lock.isHeld() || fileKey(file) !== identity) refuse(); }
  try { current(); check(); } catch (e) { lock.release(); throw e; }
  return { current, release: lock.release, identity };
}
export function assertRegionalDelivery(guard: RegionalGuard) {
  if (typeof guard.assertDeliveryCurrent === 'function') sync(guard.assertDeliveryCurrent());
  else sync(guard.assertCurrent());
}

interface Ledger {
  rows: Map<string, RegionalReceipt>;
  orderedRows: RegionalReceipt[];
  last?: RegionalReceipt;
  checksum: string;
  bytes: number;
  complete: number;
  legacy: boolean;
}

export function createRegionalOwnership(side: DomesticProcess, original: RegionalIdentity,
  lifetime: RegionalGuard, evidence: RegionalEvidence) {
  const identity = Object.freeze({ ...original });
  const root = fs.realpathSync.native(identity.profile);
  const rootStat = fs.lstatSync(root, { bigint: true });
  const physical = key(rootStat);
  const stablePhysical = process.platform === 'win32' ? physical : restartStableIdentity(rootStat);
  const partition = digest(id(identity.realm), id(identity.dataOwnerId));
  id(identity.instance);
  if (!Number.isSafeInteger(identity.ownerGeneration) || identity.ownerGeneration < 0) refuse();
  const prefix = path.join(root, 'regional-im-' + partition);
  const lockFile = prefix + '.lock.sqlite', journal = prefix + '.receipts', anchor = prefix + '.binding';
  const stage = prefix + '.receipts.upgrade', stageAnchor = prefix + '.binding.upgrade';
  let held: ReturnType<typeof exclusive> | undefined;
  let term: AbortController | undefined;
  let writing = false;
  let local: Readonly<RegionalReceipt> | undefined;
  let liveJournal: string | undefined;
  const claims = new Map<string, symbol>();
  function syncDir(dir: string) {
    if (process.platform === 'win32') return;
    const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
  function physicalCurrent() {
    if (fs.realpathSync.native(identity.profile) !== root || key(fs.lstatSync(root, { bigint: true })) !== physical) refuse();
  }
  const write = () => { sync(lifetime.assertCurrent()); physicalCurrent(); };
  const deliver = () => { assertRegionalDelivery(lifetime); physicalCurrent(); };
  function isPendingUpgradeAnchor(k: string): boolean {
    if (process.platform === 'win32') return false;
    const pendingAnchor = inspectEntry(stageAnchor);
    if (!pendingAnchor?.isFile() || !pendingAnchor.ino || pendingAnchor.nlink !== 2n || key(pendingAnchor) !== k) {
      return false;
    }
    const priorAnchor = inspectEntry(anchor);
    return Boolean(priorAnchor?.isFile() && priorAnchor.ino && priorAnchor.nlink === 1n && key(priorAnchor) !== k);
  }
  function inspectJournal(): { key: string; pendingUpgrade: boolean } {
    const k = fileKey(journal, 2n);
    const anchorStat = inspectEntry(anchor);
    let pendingUpgrade = false;
    if (anchorStat?.isFile() && anchorStat.ino && anchorStat.nlink === 2n && key(anchorStat) === k) {
      pendingUpgrade = false;
    } else if (isPendingUpgradeAnchor(k)) {
      pendingUpgrade = true;
    } else {
      refuse();
    }
    if (liveJournal && liveJournal !== k) refuse();
    return { key: k, pendingUpgrade };
  }
  function journalKey() {
    return inspectJournal().key;
  }
  function cleanupStaleUpgradeFiles() {
    const live = inspectEntry(journal);
    const liveKey = live?.isFile() && live.ino ? key(live) : null;
    for (const candidate of [stage, stageAnchor]) {
      const stat = inspectEntry(candidate);
      if (stat?.isFile() && (!liveKey || key(stat) !== liveKey)) {
        fs.unlinkSync(candidate);
        syncDir(root);
      }
    }
  }
  function settlePendingUpgrade(checkLock: () => void) {
    if (process.platform === 'win32') return;
    const current = inspectJournal();
    if (current.pendingUpgrade) {
      checkLock();
      fs.renameSync(stageAnchor, anchor);
      syncDir(root);
    }
    cleanupStaleUpgradeFiles();
  }
  function validReceipt(row: unknown): row is RegionalReceipt {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
    const r = row as Record<string, unknown>;
    const keys = Object.keys(r);
    if (keys.length !== 8) return false;
    if (typeof r.operationId !== 'string' || !r.operationId || r.operationId !== r.operationId.trim() || r.operationId.length > 512) return false;
    if (typeof r.epoch !== 'number' || !Number.isSafeInteger(r.epoch) || r.epoch < 1) return false;
    if (r.phase !== 'prepare' && r.phase !== 'drained' && r.phase !== 'take' && r.phase !== 'active' && r.phase !== 'abort') return false;
    if (typeof r.generation !== 'number' || !Number.isSafeInteger(r.generation) || r.generation < 0) return false;
    if (typeof r.source !== 'string' || !r.source || r.source !== r.source.trim() || r.source.length > 512) return false;
    if (typeof r.target !== 'string' || !r.target || r.target !== r.target.trim() || r.target.length > 512 || r.source === r.target) return false;
    if (r.holder !== 'desktop' && r.holder !== 'host') return false;
    if (typeof r.connection !== 'string' || !/^[a-f0-9]{64}$/.test(r.connection)) return false;
    return true;
  }
  function assertLedgerStep(prev: RegionalReceipt | undefined, row: RegionalReceipt, seenOps: Map<string, RegionalReceipt>) {
    if (!prev) {
      if (row.epoch !== 1 || row.phase !== 'take' || row.holder !== 'desktop') refuse();
      return;
    }
    if (row.operationId === prev.operationId) {
      if (row.epoch !== prev.epoch || row.generation !== prev.generation ||
          row.source !== prev.source || row.target !== prev.target || row.connection !== prev.connection) refuse();
      if (prev.phase === 'prepare' && (row.phase === 'drained' || row.phase === 'abort') && row.holder === prev.holder) return;
      if (prev.phase === 'drained' && row.phase === 'take' && row.holder !== prev.holder) return;
      if (prev.phase === 'drained' && row.phase === 'abort' && row.holder === prev.holder) return;
      if (prev.phase === 'take' && (row.phase === 'active' || row.phase === 'abort') && row.holder === prev.holder) return;
      if (prev.phase === 'active' && row.phase === 'abort' && row.holder === prev.holder) return;
      refuse();
    }
    if (seenOps.has(row.operationId) || row.epoch !== prev.epoch + 1) refuse();
    if (row.phase === 'prepare') {
      if (prev.phase !== 'active' || row.holder !== prev.holder || row.generation !== prev.generation) refuse();
      return;
    }
    if (row.phase === 'take') {
      if (prev.phase !== 'abort' && prev.phase !== 'active' && prev.phase !== 'take') refuse();
      return;
    }
    refuse();
  }
  function readLedger(fd: number): Ledger {
    const inspected = inspectJournal();
    const k = inspected.key;
    const fdStat = fs.fstatSync(fd, { bigint: true });
    if (key(fdStat) !== k) refuse();
    const lockStat = readFileStat(lockFile);
    const buf = fs.readFileSync(fd);
    const complete = buf.lastIndexOf(10) + 1;
    const legacySeed = digest(partition, physical, key(lockStat), k);
    const stableSeed = process.platform === 'win32'
      ? legacySeed
      : digest(partition, stablePhysical, restartStableIdentity(lockStat), restartStableIdentity(fdStat));
    const parsedLines: Array<[RegionalReceipt, string]> = [];
    for (const line of buf.subarray(0, complete).toString('utf8').split('\n').slice(0, -1)) {
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { refuse(); }
      if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[1] !== 'string' || !validReceipt(parsed[0])) refuse();
      parsedLines.push(parsed as [RegionalReceipt, string]);
    }
    const verify = (seed: string, legacy: boolean): Ledger | null => {
      const ledger: Ledger = { rows: new Map(), orderedRows: [], checksum: seed, bytes: buf.length, complete, legacy };
      for (const [row, checksum] of parsedLines) {
        if (checksum !== digest(ledger.checksum, JSON.stringify(row))) return null;
        assertLedgerStep(ledger.last, row, ledger.rows);
        const frozen = Object.freeze(row);
        ledger.checksum = checksum; ledger.last = frozen; ledger.rows.set(row.operationId, frozen); ledger.orderedRows.push(frozen);
      }
      return ledger;
    };
    const ledger = verify(stableSeed, false)
      ?? (!inspected.pendingUpgrade && stableSeed !== legacySeed && parsedLines.length > 0 ? verify(legacySeed, true) : null);
    if (!ledger) refuse();
    if (inspectJournal().key !== k) refuse();
    return ledger;
  }
  function writeLedgerRow(fd: number, ledger: Ledger, row: RegionalReceipt, checkWrite: () => void) {
    if (!ledger.legacy) {
      checkWrite();
      if (fs.fstatSync(fd, { bigint: true }).size !== BigInt(ledger.bytes)) refuse();
      const frame = Buffer.from(JSON.stringify([row, digest(ledger.checksum, JSON.stringify(row))]) + '\n');
      if (ledger.bytes !== ledger.complete) { checkWrite(); fs.ftruncateSync(fd, ledger.complete); }
      checkWrite();
      if (fs.writeSync(fd, frame, 0, frame.length, ledger.complete) !== frame.length) refuse();
      fs.fsyncSync(fd);
      return;
    }
    checkWrite();
    if (fs.fstatSync(fd, { bigint: true }).size !== BigInt(ledger.bytes)) refuse();
    const lockStat = readFileStat(lockFile);
    const allRows = [...ledger.orderedRows, row];
    cleanupStaleUpgradeFiles();
    let stageFd: number | undefined;
    let publishedJournal = false;
    try {
      stageFd = fs.openSync(stage, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
      const stageStat = fs.fstatSync(stageFd, { bigint: true });
      if (!stageStat.isFile() || !stageStat.ino || stageStat.nlink !== 1n) refuse();
      let chain = digest(partition, stablePhysical, restartStableIdentity(lockStat), restartStableIdentity(stageStat));
      const lines: string[] = [];
      for (const entry of allRows) {
        chain = digest(chain, JSON.stringify(entry));
        lines.push(JSON.stringify([entry, chain]));
      }
      const payload = Buffer.from(lines.join('\n') + '\n', 'utf8');
      if (fs.writeSync(stageFd, payload, 0, payload.length, 0) !== payload.length) refuse();
      fs.fsyncSync(stageFd);
      fs.closeSync(stageFd);
      stageFd = undefined;
      syncDir(root);
      fs.linkSync(stage, stageAnchor);
      syncDir(root);
      checkWrite();
      fs.renameSync(stage, journal);
      publishedJournal = true;
      if (held) liveJournal = fileKey(journal, 2n);
      syncDir(root);
      fs.renameSync(stageAnchor, anchor);
      syncDir(root);
    } finally {
      if (stageFd !== undefined) fs.closeSync(stageFd);
      if (!publishedJournal) {
        try { cleanupStaleUpgradeFiles(); } catch {}
      }
    }
  }
  function requestIdentity(control: RegionalControl, op: string) {
    assertRegionalDelivery(control); deliver(); id(op); id(control.connectionId);
    if (id(control.peerInstance) === identity.instance) refuse();
  }
  function assertAudience(control: RegionalControl, found: RegionalReceipt) {
    if (found.generation !== identity.ownerGeneration ||
        ![found.source, found.target].includes(identity.instance) ||
        ![found.source, found.target].includes(id(control.peerInstance)) ||
        found.connection !== digest(id(control.connectionId))) refuse();
  }
  function query(control: RegionalControl, operationId: string) {
    requestIdentity(control, operationId);
    if (!inspectEntry(journal)) {
      if (inspectEntry(anchor) || inspectEntry(lockFile)) refuse();
      return null;
    }
    const fd = fs.openSync(journal, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    let found: RegionalReceipt | undefined;
    try { found = readLedger(fd).rows.get(operationId); } finally { fs.closeSync(fd); }
    assertRegionalDelivery(control); deliver();
    if (!found) return null;
    assertAudience(control, found);
    return Object.freeze(found);
  }
  function request(control: RegionalControl) { write(); sync(control.assertCurrent()); }
  function release() {
    term?.abort(); term = undefined; local = undefined;
    held?.release(); held = undefined; liveJournal = undefined;
  }
  function acquire(control: RegionalControl, bootstrap = false) {
    if (held) refuse();
    request(control);
    if (!inspectEntry(lockFile)) {
      if (!bootstrap || (inspectEntry(journal)?.size ?? 0n) !== 0n) refuse();
      if (!inspectEntry(anchor)) {
        ensureFile(journal); request(control);
        try { fs.linkSync(journal, anchor); }
        catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
      }
    }
    const binding = journalKey();
    held = exclusive(lockFile, () => request(control));
    liveJournal = binding;
    try {
      settlePendingUpgrade(() => { request(control); held!.current(); });
    } catch (error) {
      release();
      throw error;
    }
  }
  function transaction(control: RegionalControl, run: (ledger: Ledger) => RegionalReceipt) {
    const check = () => { request(control); if (!held) refuse(); held.current(); journalKey(); };
    if (writing) refuse();
    check();
    settlePendingUpgrade(() => { request(control); if (!held) refuse(); held.current(); });
    const fd = fs.openSync(journal, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW ?? 0));
    writing = true;
    try {
      const ledger = readLedger(fd);
      const row = run(ledger);
      check();
      if (ledger.rows.get(row.operationId) === row) return Object.freeze(row);
      writeLedgerRow(fd, ledger, row, check);
      return Object.freeze(row);
    } finally { writing = false; fs.closeSync(fd); }
  }
  function reply(control: RegionalControl, row: RegionalReceipt) {
    deliver(); assertRegionalDelivery(control); return row;
  }
  function receipt(control: RegionalControl, op: string, epoch: number, phase: Phase, target: string) {
    if (!Number.isSafeInteger(epoch) || epoch < 1) refuse();
    const source = target === identity.instance ? id(control.peerInstance) : identity.instance;
    if (source === target) refuse();
    return { operationId: id(op), epoch, phase, generation: identity.ownerGeneration, source,
      target: id(target), holder: side, connection: digest(id(control.connectionId)) };
  }
  function grant(row: RegionalReceipt, control: RegionalControl) {
    const stop = new AbortController();
    term = stop; local = row;
    function verify() { if (stop.signal.aborted || term !== stop || !held || liveJournal !== journalKey()) refuse(); held.current(); }
    const check = () => { write(); sync(control.assertConnectionCurrent()); verify(); };
    const delivery = () => { deliver(); sync(control.assertConnectionCurrent()); verify(); };
    const start = () => { check(); sync(control.assertCurrent()); };
    let startupIssued = false;
    return {
      signal: stop.signal, epoch: row.epoch, holder: side, assertCurrent: check, assertDeliveryCurrent: delivery,
      claimStartup() {
        start();
        if (startupIssued) refuse();
        startupIssued = true;
        return start;
      },
      reserveCredential(platform: DomesticPlatform, actualBotId: string, assertClosed: () => void) {
        check();
        if (!['wechat','wecom','dingtalk'].includes(platform)) refuse();
        const identityKey = digest(platform, id(actualBotId));
        if (claims.has(identityKey)) refuse();
        const resource = exclusive(path.join(root, 'regional-im-credential-' + identityKey + '.sqlite'), check);
        const token = Symbol();
        claims.set(identityKey, token);
        return {
          assertCurrent() { check(); resource.current(); },
          assertDeliveryCurrent() { delivery(); resource.current(); },
          releaseAfterClose() {
            if (claims.get(identityKey) !== token) return;
            sync(assertClosed()); resource.release(); claims.delete(identityKey);
          },
        };
      },
    };
  }
  type Result = { receipt: RegionalReceipt; lease?: ReturnType<typeof grant> };
  function recover(control: RegionalControl, op: string, expectedEpoch: number): Result {
    requestIdentity(control, op);
    const fresh = side === 'desktop' && expectedEpoch === 0 && (inspectEntry(journal)?.size ?? 0n) === 0n;
    const replay = fresh ? null : query(control, op);
    if (replay) return { receipt: replay };
    request(control); sync(evidence.preflight());
    if (fresh || !inspectEntry(journal)) {
      if (side !== 'desktop' || expectedEpoch !== 0) refuse();
      sync(evidence.assertRecovery(null));
    }
    acquire(control, side === 'desktop');
    let row: RegionalReceipt;
    let reconciled = false;
    try {
      row = transaction(control, ledger => {
        const existing = ledger.rows.get(op);
        if (existing) {
          assertAudience(control, existing);
          reconciled = true;
          return existing;
        }
        const previous = ledger.last;
        if ((!previous && side !== 'desktop') || (previous?.epoch ?? 0) !== expectedEpoch) refuse();
        sync(evidence.assertRecovery(previous ?? null)); sync(evidence.preflight());
        return receipt(control, op, expectedEpoch + 1, 'take', identity.instance);
      });
    } catch (e) { release(); throw e; }
    if (reconciled) { release(); return { receipt: reply(control, row) }; }
    const lease = grant(row, control);
    return { receipt: reply(control, row), lease };
  }
  function prepare(control: RegionalControl, op: string, expectedEpoch: number) {
    const replay = query(control, op);
    if (replay) {
      if (local && term?.signal.aborted && replay.phase === 'prepare' && replay.epoch === local.epoch + 1 &&
          replay.source === identity.instance) local = replay;
      return replay;
    }
    const row = transaction(control, ledger => {
      const current = ledger.last;
      if (!current || current.phase !== 'active' || current.operationId !== local?.operationId || current.epoch !== expectedEpoch) refuse();
      sync(evidence.preflight());
      request(control); term?.abort();
      return receipt(control, op, expectedEpoch + 1, 'prepare', control.peerInstance);
    });
    term = undefined; local = row;
    return reply(control, row);
  }
  function update(control: RegionalControl, op: string, epoch: number, from: Phase[], to: Phase, proof: (r: RegionalReceipt) => void) {
    return transaction(control, ledger => {
      const r = ledger.last;
      if (!r || r.operationId !== op || r.epoch !== epoch || !from.includes(r.phase) ||
          r.generation !== identity.ownerGeneration || r.connection !== digest(control.connectionId)) refuse();
      const taking = to === 'take';
      const sourceSide = r.phase === 'prepare';
      if ((sourceSide ? r.source : r.target) !== identity.instance ||
          (sourceSide ? r.target : r.source) !== control.peerInstance ||
          (taking ? r.holder === side : r.holder !== side) || (!taking && local?.operationId !== op)) refuse();
      sync(proof(r));
      return { ...r, phase: to, holder: side };
    });
  }
  function drained(control: RegionalControl, op: string, epoch: number) {
    const replay = query(control, op);
    if (replay && replay.epoch === epoch && replay.phase !== 'prepare') {
      if (replay.phase === 'drained' && local?.operationId === op) releaseRetired();
      return replay;
    }
    const row = update(control, op, epoch, ['prepare'], 'drained', r => {
      sync(evidence.assertDrained(r)); if (claims.size) refuse();
    });
    release(); return reply(control, row);
  }
  async function take(control: RegionalControl, op: string, epoch: number): Promise<Result> {
    for (let attempt = 0; ; attempt++) {
      const known = query(control, op);
      if (!known || known.epoch !== epoch) refuse();
      if (known.phase === 'take' || known.phase === 'active' || known.phase === 'abort') return { receipt: known };
      if (known.phase !== 'drained') refuse();
      request(control); sync(evidence.preflight());
      try { acquire(control); }
      catch (error) {
        if (!(error instanceof Occupied) || attempt >= 3) throw error;
        await delay(2 ** attempt); continue;
      }
      let row: RegionalReceipt;
      try { row = update(control, op, epoch, ['drained'], 'take', () => evidence.preflight()); }
      catch (error) { release(); throw error; }
      const lease = grant(row, control);
      return { receipt: reply(control, row), lease };
    }
  }
  function active(control: RegionalControl, op: string, epoch: number) {
    const known = query(control, op);
    if (known?.phase === 'active' && known.epoch === epoch) return known;
    const row = update(control, op, epoch, ['take'], 'active', r => {
      if (!term || term.signal.aborted) refuse();
      sync(evidence.assertActive(r));
    });
    local = row; return reply(control, row);
  }
  function abort(control: RegionalControl, op: string, epoch: number) {
    const known = query(control, op);
    if (known?.phase === 'abort' && known.epoch === epoch) {
      if (local?.operationId === op) releaseRetired();
      return known;
    }
    const row = update(control, op, epoch, ['prepare','take','active'], 'abort', r => {
      term?.abort(); sync(evidence.assertDrained(r)); if (claims.size) refuse();
    });
    release(); return reply(control, row);
  }
  function inspectRecovery(control: RegionalControl): { epoch: number; previous: Readonly<RegionalReceipt> | null } {
    request(control);
    id(control.connectionId);
    if (id(control.peerInstance) === identity.instance) refuse();
    if (held || writing) refuse();
    sync(evidence.preflight());
    if (!inspectEntry(journal)) {
      if (inspectEntry(anchor) || inspectEntry(lockFile) || side !== 'desktop') refuse();
      sync(evidence.assertRecovery(null));
      request(control);
      return { epoch: 0, previous: null };
    }
    const fd = fs.openSync(journal, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    let ledger: Ledger;
    try { ledger = readLedger(fd); } finally { fs.closeSync(fd); }
    if (ledger.bytes === 0) {
      if (side !== 'desktop') refuse();
      sync(evidence.assertRecovery(null));
      request(control);
      return { epoch: 0, previous: null };
    }
    if (!ledger.last) refuse();
    sync(evidence.assertRecovery(ledger.last));
    request(control);
    return { epoch: ledger.last.epoch, previous: ledger.last };
  }
  function appendRetiredAbort(
    lock: ReturnType<typeof exclusive>,
    expected: Readonly<RegionalReceipt>,
    requireExactMatch: boolean,
  ): Readonly<RegionalReceipt> | null {
    const checkLock = () => { physicalCurrent(); lock.current(); journalKey(); };
    if (writing) refuse();
    checkLock();
    settlePendingUpgrade(() => { physicalCurrent(); lock.current(); });
    const fd = fs.openSync(journal, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW ?? 0));
    writing = true;
    try {
      const ledger = readLedger(fd);
      const r = ledger.last;
      if (!r) {
        if (requireExactMatch) return null;
        refuse();
      }
      const sameIdentity = r.operationId === expected.operationId
        && r.epoch === expected.epoch
        && r.generation === identity.ownerGeneration
        && r.holder === side
        && r.source === expected.source
        && r.target === expected.target
        && r.connection === expected.connection
        && (r.phase === 'prepare' ? r.source : r.target) === identity.instance;
      if (!sameIdentity) {
        if (requireExactMatch) return null;
        refuse();
      }
      if (r.phase === 'abort') return Object.freeze(r);
      if (requireExactMatch ? r.phase !== expected.phase : !['prepare', 'take', 'active'].includes(r.phase)) {
        if (requireExactMatch) return null;
        refuse();
      }
      term?.abort();
      sync(evidence.assertDrained(r));
      if (claims.size) refuse();
      const row: RegionalReceipt = { ...r, phase: 'abort', holder: side };
      writeLedgerRow(fd, ledger, row, checkLock);
      return Object.freeze(row);
    } finally { writing = false; fs.closeSync(fd); }
  }
  function retireCleanly(previous?: Readonly<RegionalReceipt>): Readonly<RegionalReceipt> | null {
    if (writing) refuse();
    if (local) {
      if (!held) refuse();
      term?.abort();
      sync(evidence.assertDrained(local));
      if (claims.size) refuse();
      const row = appendRetiredAbort(held, local, false);
      release();
      return row;
    }
    if (held || !previous || previous.holder !== side || previous.target !== identity.instance ||
        previous.generation !== identity.ownerGeneration || !['take', 'active'].includes(previous.phase)) {
      return null;
    }
    physicalCurrent();
    if (!inspectEntry(journal) || !inspectEntry(lockFile)) return null;
    sync(evidence.assertDrained(previous));
    if (claims.size) refuse();
    let lock: ReturnType<typeof exclusive>;
    try { lock = exclusive(lockFile, physicalCurrent); }
    catch (error) {
      if (error instanceof Occupied) return null;
      throw error;
    }
    try {
      return appendRetiredAbort(lock, previous, true);
    } finally {
      lock.release();
    }
  }
  function tail(): Readonly<RegionalReceipt> | null {
    physicalCurrent();
    if (!inspectEntry(journal)) {
      if (inspectEntry(anchor) || inspectEntry(lockFile)) refuse();
      return null;
    }
    const fd = fs.openSync(journal, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try { return readLedger(fd).last ?? null; } finally { fs.closeSync(fd); }
  }
  function abortDrained(op: string, epoch: number): Readonly<RegionalReceipt> | null {
    if (writing || held || local) refuse();
    physicalCurrent();
    if (!inspectEntry(journal) || !inspectEntry(lockFile)) refuse();
    let lock: ReturnType<typeof exclusive>;
    try { lock = exclusive(lockFile, physicalCurrent); }
    catch (error) {
      if (error instanceof Occupied) return null;
      throw error;
    }
    const checkLock = () => { physicalCurrent(); lock.current(); journalKey(); };
    writing = true;
    let fd: number | undefined;
    try {
      checkLock();
      settlePendingUpgrade(() => { physicalCurrent(); lock.current(); });
      fd = fs.openSync(journal, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW ?? 0));
      const ledger = readLedger(fd);
      const r = ledger.last;
      if (!r || r.operationId !== id(op) || r.epoch !== epoch || r.generation !== identity.ownerGeneration) return null;
      if (r.phase === 'abort') return Object.freeze(r);
      if (r.phase !== 'drained' || r.holder !== side) return null;
      const row: RegionalReceipt = { ...r, phase: 'abort', holder: side };
      writeLedgerRow(fd, ledger, row, checkLock);
      return Object.freeze(row);
    } finally {
      writing = false;
      if (fd !== undefined) fs.closeSync(fd);
      lock.release();
    }
  }
  function releaseRetired() {
    if (writing) refuse();
    if (!local) return;
    term?.abort(); sync(evidence.assertDrained(local)); if (claims.size) refuse();
    release();
  }
  return { prepare, drained, take, active, query, recover, abort, inspectRecovery, retireCleanly, releaseRetired, tail, abortDrained };
}

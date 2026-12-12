import fs, { type BigIntStats } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DESKTOP_REMOTE_OUTBOX_TTL_MS, outboxMediaUrls, parseDesktopRemoteOutboxRecord,
  type DesktopRemoteOutboxRecord as Row } from './remoteOutboxStoreCore.js';
import { DESKTOP_REMOTE_OUTBOX_MAX_CLIENT_ID_LENGTH, DESKTOP_REMOTE_OUTBOX_MAX_SESSION_ID_LENGTH,
  normalizeDesktopRemoteOutboxId } from '../../shared/desktopRemoteOutboxContract.js';
import type { AccountOperationScope } from '../localDb/ipc/accountRecordActionsCore.js';
import { throwIpcError } from '../utils/ipcValidate.js';

type State = { version: 1; nextSeq: number; records: Row[] };
type Remove = { sessionId: string; clientId: string; kind?: Row['kind'] };
type Check = () => void;
type Ports = {
  accountDirectory: string;
  withMediaLock<T>(run: (assertMediaLock: Check) => Promise<T>): Promise<T>;
  assertMediaAvailable(url: string): void;
  now?: () => number;
};

function changed(): never { return throwIpcError('PRECONDITION_FAILED', 'Outbox identity changed'); }
function same(a: BigIntStats, b: BigIntStats) {
  return a.ino !== 0n && a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
}
function version(stat: BigIntStats | undefined) {
  return stat && [stat.dev, stat.ino, stat.birthtimeNs, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}
function accountRoot(dir: string) {
  const stat = fs.lstatSync(dir, { bigint: true });
  if (!stat.isDirectory() || !stat.ino || path.relative(dir, fs.realpathSync.native(dir)) !== '' ||
      !path.isAbsolute(dir) || path.normalize(dir) !== dir) changed();
  return stat;
}
function fileAt(file: string) {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (stat && (!stat.isFile() || !stat.ino || stat.nlink !== 1n)) changed();
  return stat;
}
function checkedOpen(file: string, flags: number) {
  const noFollow = fs.constants.O_NOFOLLOW;
  if (!noFollow) throwIpcError('UNSUPPORTED_CAPABILITY', 'No-follow outbox open unavailable');
  return fs.openSync(file, flags | noFollow, 0o600);
}
function pinnedQueue(dir: string) {
  const root = accountRoot(dir), file = path.join(dir, 'desktop-remote-outbox.json');
  const checkRoot = () => { if (!same(root, accountRoot(dir))) changed(); };
  function checkFile(expected: string | undefined) {
    checkRoot();
    if (version(fileAt(file)) !== expected) changed();
  }
  function read(): { expected: string | undefined; raw: State } {
    checkRoot();
    const expected = version(fileAt(file));
    if (expected === undefined) return { expected, raw: { version: 1, nextSeq: 1, records: [] } };
    const fd = checkedOpen(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
      if (version(fs.fstatSync(fd, { bigint: true })) !== expected) changed();
      checkFile(expected);
      const bytes = fs.readFileSync(fd, 'utf8');
      checkFile(expected);
      return { expected, raw: JSON.parse(bytes) as State };
    } finally { fs.closeSync(fd); }
  }
  function publish(expected: string | undefined, state: State, checkWrite: Check) {
    const payload = JSON.stringify(state);
    const tmp = file + '.' + randomUUID() + '.tmp';
    const check = () => { checkWrite(); checkFile(expected); };
    check();
    const fd = checkedOpen(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL);
    let owned: BigIntStats | undefined;
    function checkTemp() {
      const current = fileAt(tmp);
      if (!owned || !current || !same(owned, current)) changed();
    }
    try {
      try {
        owned = fs.fstatSync(fd, { bigint: true });
        check(); checkTemp();
        fs.writeFileSync(fd, payload);
      } finally { fs.closeSync(fd); }
      check(); checkTemp();
      fs.renameSync(tmp, file);
      checkRoot();
      const installed = fileAt(file);
      if (!installed || !same(owned, installed)) changed();
    } catch (primary) {
      try {
        checkRoot();
        if (fileAt(tmp)) { checkTemp(); fs.unlinkSync(tmp); }
      } catch (cleanup) {
        throw new AggregateError([primary, cleanup], primary instanceof Error ? primary.message : 'Outbox publish failed', { cause: primary });
      }
      throw primary;
    }
  }
  return { read, publish, checkRoot };
}

const key = (row: Row) => JSON.stringify([row.kind, row.sessionId, row.clientId]);
function normalize(raw: State, now: number) {
  outboxMediaUrls(raw);
  const rows = new Map<string, Row>();
  let nextSeq = raw.nextSeq, dirty = false;
  for (const input of raw.records) {
    const row = parseDesktopRemoteOutboxRecord(input)!;
    if (now - row.updatedAt > DESKTOP_REMOTE_OUTBOX_TTL_MS) { dirty = true; continue; }
    nextSeq = Math.max(nextSeq, row.localSeq + 1);
    rows.set(key(row), row);
  }
  const records = [...rows.values()].sort((a, b) => a.localSeq - b.localSeq);
  return { state: { version: 1 as const, nextSeq, records }, dirty: dirty || nextSeq !== raw.nextSeq };
}

export function createScopedOutbox(ports: Ports) {
  const disk = pinnedQueue(ports.accountDirectory);
  const now = ports.now ?? Date.now;
  let tail: Promise<void> = Promise.resolve();
  async function run<T>(scope: AccountOperationScope, mutating: boolean,
    apply: (state: State) => { value: T; updated: boolean }) {
    if (scope.origin !== 'document') throwIpcError('PERMISSION_DENIED', 'Trusted outbox document required');
    if (mutating) scope.write();
    else scope.read();
    const work = () => ports.withMediaLock(async checkMedia => {
      scope.read();
      const { raw, expected } = disk.read();
      const { state, dirty } = normalize(raw, now());
      const { value, updated } = apply(state);
      if (dirty || updated) disk.publish(expected, state, () => { checkMedia(); scope.write(); });
      return value;
    });
    const result = tail.then(work);
    tail = result.then(() => {}, () => {});
    try { return await result; }
    finally { scope.read(); disk.checkRoot(); }
  }
  function remove(scope: AccountOperationScope, id: string, match: (r: Row) => boolean) {
    const sessionId = normalizeDesktopRemoteOutboxId(id, DESKTOP_REMOTE_OUTBOX_MAX_SESSION_ID_LENGTH);
    if (!sessionId) throwIpcError('INVALID_PARAMS', 'sessionId required');
    return run(scope, true, state => {
      const before = state.records.length;
      state.records = state.records.filter(r => r.sessionId !== sessionId || !match(r));
      const count = before - state.records.length;
      return { value: count, updated: count > 0 };
    });
  }
  return {
    list: (scope: AccountOperationScope) => run(scope, false, state => ({ value: state.records, updated: false })),
    upsert: (scope: AccountOperationScope, input: unknown) => {
      const row = parseDesktopRemoteOutboxRecord(input);
      if (!row) throwIpcError('INVALID_PARAMS', 'invalid desktop remote outbox record');
      return run(scope, true, state => {
        for (const url of outboxMediaUrls({ version: 1, nextSeq: 1, records: [row] })) ports.assertMediaAvailable(url);
        const index = state.records.findIndex(r => key(r) === key(row));
        row.localSeq = index >= 0 ? state.records[index].localSeq : row.localSeq || state.nextSeq;
        state.nextSeq = Math.max(state.nextSeq, row.localSeq + 1);
        row.updatedAt = now();
        if (index < 0) state.records.push(row);
        else state.records[index] = row;
        state.records.sort((a, b) => a.localSeq - b.localSeq);
        return { value: structuredClone(row), updated: true };
      });
    },
    async remove(scope: AccountOperationScope, input: Remove) {
      const clientId = normalizeDesktopRemoteOutboxId(input.clientId, DESKTOP_REMOTE_OUTBOX_MAX_CLIENT_ID_LENGTH);
      if (!clientId) throwIpcError('INVALID_PARAMS', 'clientId required');
      return (await remove(scope, input.sessionId, r => r.clientId === clientId && (!input.kind || input.kind === r.kind))) > 0;
    },
    removeSession: (scope: AccountOperationScope, id: string) => remove(scope, id, () => true),
  };
}

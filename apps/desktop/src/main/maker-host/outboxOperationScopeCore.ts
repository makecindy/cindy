import fs from 'node:fs';
import path from 'node:path';
import { bindOutboxFile, serializeOutboxOperation, DESKTOP_REMOTE_OUTBOX_TTL_MS, mergeOutboxRecord, nextOutboxVersion, outboxMediaUrls, parseDesktopRemoteOutboxRecord,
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
  const file = path.join(ports.accountDirectory, 'desktop-remote-outbox.json');
  const disk = bindOutboxFile(file);
  const now = ports.now ?? Date.now;
  async function run<T>(scope: AccountOperationScope, mutating: boolean,
    apply: (state: State) => { value: T; updated: boolean }) {
    if (scope.origin !== 'document') throwIpcError('PERMISSION_DENIED', 'Trusted outbox document required');
    if (mutating) scope.write();
    else scope.read();
    const work = () => ports.withMediaLock(async checkMedia => {
      scope.read();
      disk.checkRoot();
      if (!fs.constants.O_NOFOLLOW && process.platform !== 'win32' && fs.existsSync(file))
        throwIpcError('UNSUPPORTED_CAPABILITY', 'No-follow outbox open unavailable');
      const { raw, expected } = disk.read();
      const { state, dirty } = normalize(raw, now());
      const { value, updated } = apply(state);
      if (dirty || updated) {
        scope.write();
        checkMedia();
        scope.write();
        if (!fs.constants.O_NOFOLLOW && process.platform !== 'win32')
          throwIpcError('UNSUPPORTED_CAPABILITY', 'No-follow outbox open unavailable');
        disk.publish(expected, state, scope.write);
      }
      return value;
    });
    const result = serializeOutboxOperation(file, work);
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
      const parsed = parseDesktopRemoteOutboxRecord(input);
      if (!parsed) throwIpcError('INVALID_PARAMS', 'invalid desktop remote outbox record');
      return run(scope, true, state => {
        for (const url of outboxMediaUrls({ version: 1, nextSeq: 1, records: [parsed] })) ports.assertMediaAvailable(url);
        const index = state.records.findIndex(r => key(r) === key(parsed));
        const existing = state.records[index];
        const row = mergeOutboxRecord(existing, parsed);
        if (row === existing) return { value: structuredClone(existing), updated: false };
        row.localSeq = existing ? existing.localSeq : row.localSeq || state.nextSeq;
        state.nextSeq = Math.max(state.nextSeq, row.localSeq + 1);
        row.updatedAt = nextOutboxVersion(existing, now());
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

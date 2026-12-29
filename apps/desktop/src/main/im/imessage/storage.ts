import fs from 'node:fs';
import path from 'node:path';
import type { BlueBubblesState, BlueBubblesStateStorage, BlueBubblesReceiptUpdate } from '@cindy/im';
import { applyBlueBubblesReceiptUpdate } from '@cindy/im';
import { atomicWriteFileSync, readAtomicFileSync } from '../../utils/atomicWriteFile';
import { ownerScopedUserDataPath as ownerScopedImUserDataPath } from '../../appSessionState.js';

type StoredBlueBubblesState = BlueBubblesState & { epoch?: number };
type JournalRecord = { epoch: number; update: BlueBubblesReceiptUpdate };

const isEpoch = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;

function parseSnapshot(raw: string): { snapshot: BlueBubblesState; epoch: number } {
  const parsed = JSON.parse(raw) as StoredBlueBubblesState;
  const epoch = parsed && typeof parsed === 'object' && isEpoch(parsed.epoch) ? parsed.epoch : 0;
  if (parsed && typeof parsed === 'object' && 'epoch' in parsed) delete parsed.epoch;
  return { snapshot: parsed, epoch };
}

function parseJournalRecord(raw: string): JournalRecord {
  const parsed = JSON.parse(raw) as Partial<JournalRecord> & Partial<BlueBubblesReceiptUpdate>;
  if (parsed && isEpoch(parsed.epoch) && 'update' in parsed && parsed.update && !('kind' in parsed)) {
    return { epoch: parsed.epoch, update: parsed.update };
  }
  return { epoch: 0, update: parsed as BlueBubblesReceiptUpdate };
}

export function blueBubblesStateStorage(connectionId: string): BlueBubblesStateStorage {
  if (!/^[a-f0-9]{12}$/.test(connectionId)) throw new Error('Invalid iMessage connection');
  const file = ownerScopedImUserDataPath('imessage', `${connectionId}.json`);
  const journal = `${file}.journal`;
  let state: BlueBubblesState | null = null;
  let epoch = 0;
  let entries = 0;
  let appendBlocked = false;
  let journalNeedsClear = false;
  let journalNeedsTailRepair = false;
  const clearJournal = () => {
    try {
      atomicWriteFileSync(journal, '', { durable: true });
      journalNeedsClear = false;
      journalNeedsTailRepair = false;
    } catch {
      journalNeedsClear = true;
      journalNeedsTailRepair = true;
    }
  };
  const repairJournalTail = () => {
    const fd = fs.openSync(journal, 'r+');
    try {
      const pending = fs.readFileSync(fd);
      const completeLength = pending.lastIndexOf('\n') + 1;
      if (completeLength !== pending.length) fs.ftruncateSync(fd, completeLength);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    journalNeedsTailRepair = false;
  };
  const checkpoint = (candidate: BlueBubblesState) => {
    let baseEpoch = epoch;
    if (state === null) {
      try {
        const existing = readAtomicFileSync(file);
        if (existing !== null) baseEpoch = Math.max(baseEpoch, parseSnapshot(existing).epoch);
      } catch {
      }
    }
    const nextEpoch = baseEpoch + 1;
    atomicWriteFileSync(file, JSON.stringify({ ...candidate, epoch: nextEpoch }), { durable: true });
    state = candidate;
    epoch = nextEpoch;
    entries = 0;
    appendBlocked = false;
    if (process.platform !== 'win32') {
      try {
        const directory = fs.openSync(path.dirname(file), 'r');
        try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
      } catch {
      }
    }
    clearJournal();
  };
  return {
    read: () => {
      const content = readAtomicFileSync(file);
      const pending = readAtomicFileSync(journal) ?? '';
      if (content === null) {
        if (pending) throw new Error('BLUEBUBBLES_RECEIPT_CHECKPOINT_MISSING');
        state = null;
        epoch = 0;
        entries = 0;
        journalNeedsClear = false;
        journalNeedsTailRepair = false;
        return null;
      }
      const { snapshot: loaded, epoch: snapshotEpoch } = parseSnapshot(content);
      const end = pending.lastIndexOf('\n');
      let loadedEntries = 0;
      let hadStaleRecords = false;
      for (const line of pending.slice(0, end + 1).split('\n').filter(Boolean)) {
        const record = parseJournalRecord(line);
        if (record.epoch !== snapshotEpoch) { hadStaleRecords = true; continue; }
        applyBlueBubblesReceiptUpdate(loaded, record.update);
        loadedEntries += 1;
      }
      state = loaded;
      epoch = snapshotEpoch;
      entries = loadedEntries;
      journalNeedsClear = false;
      journalNeedsTailRepair = end + 1 !== pending.length;
      if (appendBlocked) checkpoint(loaded);
      else if (hadStaleRecords || journalNeedsTailRepair) {
        try { checkpoint(loaded); } catch {
          journalNeedsClear = loadedEntries === 0;
        }
      }
      return structuredClone(state);
    },
    write: next => { checkpoint(structuredClone(next)); },
    update: update => {
      if (!state) throw new Error('BLUEBUBBLES_RECEIPTS_NOT_LOADED');
      if (appendBlocked) throw new Error('BLUEBUBBLES_RECEIPT_JOURNAL_NEEDS_REPAIR');
      if (journalNeedsClear && entries === 0) clearJournal();
      const fd = fs.openSync(journal, 'a', 0o600);
      try {
        if (journalNeedsTailRepair) repairJournalTail();
        const length = fs.fstatSync(fd).size;
        try {
          fs.writeFileSync(fd, `${JSON.stringify({ epoch, update })}\n`);
          fs.fsyncSync(fd);
        } catch (error) {
          try {
            const rollback = fs.openSync(journal, 'r+');
            try {
              fs.ftruncateSync(rollback, length);
              fs.fsyncSync(rollback);
            } finally { fs.closeSync(rollback); }
          } catch {
            appendBlocked = true;
          }
          throw error;
        }
      } finally { fs.closeSync(fd); }
      applyBlueBubblesReceiptUpdate(state, update);
      entries += 1;
      journalNeedsClear = false;
      if (entries >= 1000) {
        try { checkpoint(state); } catch {
        }
      }
    },
  };
}

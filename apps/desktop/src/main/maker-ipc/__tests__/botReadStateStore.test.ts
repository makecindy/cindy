import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const config = vi.hoisted(() => ({ dir: '' }));
vi.mock('../../appSessionState.js', () => ({ ownerScopedUserDataPath: () => config.dir }));

import {
  applyBotReadPositions,
  applyBotReadStateUpdate,
  loadAcknowledgedBotReadState,
  loadBotReadState,
  markBotReadPositions,
  normalizeBotReadState,
  onBotReadStateChanged,
  pruneBotReadPositions,
  readAcknowledgedBotReadPosition,
  readBotReadPosition,
  seedBotReadPositions,
} from '../botReadStateStore';
import { applyBotReadStateUpdateAt, createBotReadStateLedger, readBotReadStateSnapshotAt, seedBotReadPositionsAt } from '../botReadStateStoreCore';

const file = () => path.join(config.dir, 'bot-read-state.json');
let tmpDir = '';

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-read-ledger-'));
  config.dir = tmpDir;
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

it('only moves positions forward and lets a seed fill only a missing position', () => {
  const current = { 'bot-1': 200, 'group:g': 100 };
  expect(applyBotReadPositions(current, { 'bot-1': 150, 'group:g': 300, 'bot-2': 50 }, 'mark')).toEqual({
    next: { 'bot-1': 200, 'group:g': 300, 'bot-2': 50 }, changed: ['group:g', 'bot-2'],
  });
  expect(applyBotReadPositions(current, { 'bot-1': 900, 'thread:s': 400 }, 'seed')).toEqual({
    next: { 'bot-1': 200, 'group:g': 100, 'thread:s': 400 }, changed: ['thread:s'],
  });
  expect(applyBotReadPositions(current, { 'bot-1': 100 }, 'mark').next).toBe(current);
});

it('drops malformed reports without touching the rest', () => {
  expect(normalizeBotReadState({ 'bot-1': 10.7, 'bad id': 5, 'bot-2': -1, 'bot-3': Number.NaN, 'group:': 3, 'thread:t': '9' }))
    .toEqual({ 'bot-1': 10 });
});

it('prunes deleted companions and local groups only when that kind is listed, never topics', () => {
  const current = { 'bot-1': 1, 'bot-gone': 2, 'group:g': 3, 'group:gone': 4, 'thread:t': 5 };
  expect(pruneBotReadPositions(current, { botIds: ['bot-1'] })).toEqual({
    next: { 'bot-1': 1, 'group:g': 3, 'group:gone': 4, 'thread:t': 5 }, changed: ['bot-gone'],
  });
  expect(pruneBotReadPositions(current, { groupIds: ['g'] }).changed).toEqual(['group:gone']);
});

const oldTopics = (from: number, count: number) =>
  Object.fromEntries(Array.from({ length: count }, (_, index) => [`thread:t${from + index}`, 1_000_000 - from - index]));

it('keeps a freshly read old topic after 2001 records, through a reopen and an ordinary overflow', () => {
  markBotReadPositions(oldTopics(0, 2000));
  markBotReadPositions({ 'thread:oldest': 5 });
  expect(loadBotReadState()['thread:oldest']).toBe(5);
  expect(loadAcknowledgedBotReadState()['thread:oldest']).toBe(5);
  expect(Object.keys(loadBotReadState())).toHaveLength(2001);
  markBotReadPositions(Object.fromEntries(Array.from({ length: 2001 }, (_, index) => [`bot-${index}`, 2_000_000 + index])));
  const reopened = loadBotReadState();
  expect(reopened).toMatchObject({ 'thread:oldest': 5, 'thread:t1999': 1_000_000 - 1999, 'bot-2000': 2_002_000 });
  expect(Object.keys(reopened).filter(key => !key.startsWith('thread:'))).toHaveLength(2000);
  expect(reopened).not.toHaveProperty('bot-0');
});

it('forgets the topic written longest ago first and never the one just written', () => {
  markBotReadPositions(oldTopics(0, 20_000));
  markBotReadPositions({ 'thread:t0': 1_000_001 });
  markBotReadPositions({ 'thread:late': 1 });
  const positions = loadBotReadState();
  expect(positions).toMatchObject({ 'thread:late': 1, 'thread:t0': 1_000_001 });
  expect(positions).not.toHaveProperty('thread:t1');
  expect(Object.keys(positions)).toHaveLength(20_000);
});

it('reads the original electron-store file and never promotes a new seed to an acknowledgement', () => {
  fs.writeFileSync(file(), JSON.stringify({ positions: { legacy: 90 } }, null, '\t'));
  const changed = vi.fn();
  const off = onBotReadStateChanged(changed);
  try {
    expect(loadBotReadState()).toEqual({ legacy: 90 });
    expect(loadAcknowledgedBotReadState()).toEqual({ legacy: 90 });

    seedBotReadPositions({ fresh: 200 });
    expect(loadBotReadState()).toEqual({ legacy: 90, fresh: 200 });
    expect(loadAcknowledgedBotReadState()).toEqual({ legacy: 90 });
    expect(readBotReadPosition('fresh')).toBe(200);
    expect(readAcknowledgedBotReadPosition('fresh')).toBeNull();
    expect(JSON.parse(fs.readFileSync(file(), 'utf8'))).toEqual({
      positions: { legacy: 90, fresh: 200 },
      acknowledgedPositions: { legacy: 90 },
    });
    markBotReadPositions({ fresh: 150 });
    expect(loadAcknowledgedBotReadState()).toEqual({ legacy: 90, fresh: 150 });
    expect(readAcknowledgedBotReadPosition('fresh')).toBe(150);
    expect(loadBotReadState().fresh).toBe(200);
    expect(changed).toHaveBeenCalledTimes(2);
  } finally { off(); }
});

it('applies one { mark, seed, prune } report and leaves a failed write and its listeners untouched', () => {
  markBotReadPositions({ 'bot-a': 100, 'group:g': 50 });
  const changed = vi.fn();
  const off = onBotReadStateChanged(changed);
  try {
    const keys = applyBotReadStateUpdate({
      mark: { 'bot-a': 120 },
      seed: { 'bot-b': 10 },
      prune: { botIds: ['bot-a', 'bot-b'], groupIds: [] },
    });
    expect(keys.sort()).toEqual(['bot-a', 'bot-b', 'group:g']);
    expect(loadBotReadState()).toEqual({ 'bot-a': 120, 'bot-b': 10 });
    expect(fs.readdirSync(config.dir)).toEqual(['bot-read-state.json']);

    changed.mockClear();
    const blocked = path.join(config.dir, 'blocked');
    fs.writeFileSync(blocked, 'not a directory');
    config.dir = path.join(blocked, 'child');
    expect(() => markBotReadPositions({ 'bot-a': 999 })).toThrow();
    expect(changed).not.toHaveBeenCalled();
  } finally {
    off();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

it('restores renderer topic positions over automatic seeds without moving real acknowledgements back', () => {
  seedBotReadPositions({ 'thread:restored': 2000 });
  expect(loadBotReadState()['thread:restored']).toBe(2000);

  applyBotReadStateUpdate({ seed: { 'thread:restored': 1000 } });
  expect(loadBotReadState()['thread:restored']).toBe(1000);
  expect(readAcknowledgedBotReadPosition('thread:restored')).toBeNull();
  expect(applyBotReadStateUpdate({ seed: { 'thread:restored': 0.5 } })).toEqual([]);
  expect(loadBotReadState()['thread:restored']).toBe(1000);

  markBotReadPositions({ 'thread:restored': 2500 });
  applyBotReadStateUpdate({ seed: { 'thread:restored': 1000 } });
  expect(loadBotReadState()['thread:restored']).toBe(2500);
  expect(readAcknowledgedBotReadPosition('thread:restored')).toBe(2500);
});

it('keeps a restored cursor over an existing automatic seed through repeated write failures and a late scan', () => {
  seedBotReadPositions({ 'thread:restored': 2000 });
  const changed = vi.fn();
  const off = onBotReadStateChanged(changed);
  const write = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => {
    throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
  });
  try {
    expect(() => applyBotReadStateUpdate({ seed: { 'thread:restored': 1000 } })).toThrow(/ENOSPC/);
    expect(loadBotReadState()).toEqual({ 'thread:restored': 1000 });
    expect(() => seedBotReadPositions({ 'thread:restored': 3000 })).toThrow(/ENOSPC/);
    expect(readBotReadStateSnapshotAt(config.dir)).toEqual({ positions: { 'thread:restored': 1000 }, acknowledgedPositions: {} });
    expect(changed).not.toHaveBeenCalled();
    write.mockRestore();
    expect(loadBotReadState()).toEqual({ 'thread:restored': 1000 });
    expect(JSON.parse(fs.readFileSync(file(), 'utf8'))).toEqual({ positions: { 'thread:restored': 1000 }, acknowledgedPositions: {} });
    expect(changed).toHaveBeenCalledExactlyOnceWith(['thread:restored']);
  } finally {
    write.mockRestore();
    off();
  }
});

it('shares a failed creation seed with the roster for the same owner and reconciles it with later reports', () => {
  const ledger = createBotReadStateLedger(() => config.dir);
  const write = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => {
    throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
  });
  try {
    expect(() => seedBotReadPositionsAt(config.dir, { 'thread:new': 1 })).toThrow(/ENOSPC/);
    ledger.seed({ 'thread:new': 200 });
    expect(ledger.load()).toEqual({ 'thread:new': 1 });
    expect(ledger.loadAcknowledged()).toEqual({});
    ledger.update({ mark: { 'thread:new': 250 }, seed: { 'thread:new': 100 } });
    expect(ledger.load()).toEqual({ 'thread:new': 250 });
    expect(ledger.loadAcknowledged()).toEqual({ 'thread:new': 250 });
  } finally {
    write.mockRestore();
  }
});

it('writes one atomic rename for a mark+seed+prune report', () => {
  const rename = vi.spyOn(fs, 'renameSync');
  try {
    const keys = applyBotReadStateUpdateAt(config.dir, {
      mark: { 'bot-a': 100 }, seed: { 'bot-b': 50 }, prune: { botIds: ['bot-a', 'bot-b'] },
    });
    expect(rename).toHaveBeenCalledTimes(1);
    expect(keys.sort()).toEqual(['bot-a', 'bot-b']);
    expect(loadBotReadState()).toEqual({ 'bot-a': 100, 'bot-b': 50 });
    expect(fs.readdirSync(config.dir)).toEqual(['bot-read-state.json']);
  } finally {
    rename.mockRestore();
  }
});

it('drops legacy group failure read keys when reading or normalizing persisted state', () => {
  fs.writeFileSync(file(), JSON.stringify({
    positions: { 'bot-1': 500, 'thread:failure.group.run.1': 100 },
    acknowledgedPositions: { 'bot-1': 500, 'thread:failure.group.run.1': 100 },
  }, null, '\t'));
  expect(loadBotReadState()).toEqual({ 'bot-1': 500 });
  expect(loadAcknowledgedBotReadState()).toEqual({ 'bot-1': 500 });
  expect(markBotReadPositions({ 'thread:failure.group.run.2': 200 })).toEqual([]);
});

it('leaves the same inode and no broadcast when an older seed is trimmed by the 2,000-entry bound', () => {
  const positions: Record<string, number> = {};
  for (let i = 0; i < 2000; i += 1) positions['bot-' + i] = 10_000 - i;
  fs.writeFileSync(file(), JSON.stringify({ positions, acknowledgedPositions: {} }, null, '\t'));
  const before = fs.statSync(file(), { bigint: true });
  const bytes = fs.readFileSync(file(), 'utf8');
  const changed = vi.fn();
  const off = onBotReadStateChanged(changed);
  try {
    expect(applyBotReadStateUpdateAt(config.dir, { seed: { 'bot-ancient': 1 } })).toEqual([]);
    const after = fs.statSync(file(), { bigint: true });
    expect(after.ino).toBe(before.ino);
    expect(fs.readFileSync(file(), 'utf8')).toBe(bytes);
    expect(changed).not.toHaveBeenCalled();
  } finally {
    off();
  }
});

it('an ENOSPC failure leaves the original ledger and no temp file behind', () => {
  fs.writeFileSync(file(), JSON.stringify({ positions: { old: 100 } }, null, '\t'));
  const before = fs.readFileSync(file(), 'utf8');
  const write = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => {
    throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  });
  const changed = vi.fn();
  const off = onBotReadStateChanged(changed);
  try {
    expect(() => applyBotReadStateUpdateAt(config.dir, { mark: { old: 200 } })).toThrow(/ENOSPC/);
    expect(fs.readFileSync(file(), 'utf8')).toBe(before);
    expect(fs.readdirSync(config.dir)).toEqual(['bot-read-state.json']);
    expect(changed).not.toHaveBeenCalled();
  } finally {
    off();
    write.mockRestore();
  }
});

it('retains a failed topic seed and retries the same initial position without acknowledging it', () => {
  const ledger = createBotReadStateLedger(() => config.dir);
  const write = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => {
    throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  });
  try {
    expect(() => ledger.seed({ 'thread:topic': 100 })).toThrow(/ENOSPC/);
    expect(ledger.load()).toEqual({ 'thread:topic': 100 });
    expect(ledger.loadAcknowledged()).toEqual({});
    expect(JSON.parse(fs.readFileSync(file(), 'utf8'))).toEqual({
      positions: { 'thread:topic': 100 }, acknowledgedPositions: {},
    });
  } finally {
    write.mockRestore();
  }
});

it('lets a real mark replace a failed topic seed before its retry', () => {
  const ledger = createBotReadStateLedger(() => config.dir);
  const write = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => {
    throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  });
  try {
    expect(() => ledger.seed({ 'thread:topic': 100 })).toThrow(/ENOSPC/);
    expect(ledger.mark({ 'thread:topic': 200 })).toEqual(['thread:topic']);
    expect(ledger.load()).toEqual({ 'thread:topic': 200 });
    expect(ledger.loadAcknowledged()).toEqual({ 'thread:topic': 200 });
  } finally {
    write.mockRestore();
  }
});

it('keeps failed topic seeds scoped to their owner directory', () => {
  const firstOwnerDir = path.join(config.dir, 'first-owner');
  const secondOwnerDir = path.join(config.dir, 'second-owner');
  let ownerDir = firstOwnerDir;
  const ledger = createBotReadStateLedger(() => ownerDir);
  const write = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => {
    throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  });
  try {
    expect(() => ledger.seed({ 'thread:topic': 100 })).toThrow(/ENOSPC/);
    ownerDir = secondOwnerDir;
    expect(ledger.load()).toEqual({});
    ownerDir = firstOwnerDir;
    expect(ledger.load()).toEqual({ 'thread:topic': 100 });
  } finally {
    write.mockRestore();
  }
});

it('bounds failed topic seed retention to the persisted topic limit', () => {
  const ledger = createBotReadStateLedger(() => config.dir);
  const positions = Object.fromEntries(Array.from({ length: 20_001 }, (_, index) => [`thread:topic-${index}`, index + 1]));
  const write = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(() => {
    throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  });
  try {
    expect(() => ledger.seed(positions)).toThrow(/ENOSPC/);
    const saved = ledger.load();
    expect(Object.keys(saved)).toHaveLength(20_000);
    expect(saved).not.toHaveProperty('thread:topic-0');
    expect(saved).toHaveProperty('thread:topic-20000', 20_001);
  } finally {
    write.mockRestore();
  }
});

it('keeps failed topic seeds for earlier owners when more than eight owners switch', () => {
  let ownerDir = path.join(config.dir, 'owner-0');
  const ledger = createBotReadStateLedger(() => ownerDir);
  const write = vi.spyOn(fs, 'writeFileSync').mockImplementation(() => {
    throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  });
  try {
    for (let index = 0; index < 9; index += 1) {
      ownerDir = path.join(config.dir, `owner-${index}`);
      expect(() => ledger.seed({ 'thread:topic': index + 100 })).toThrow(/ENOSPC/);
    }
  } finally {
    write.mockRestore();
  }

  ownerDir = path.join(config.dir, 'owner-0');
  expect(ledger.load()).toEqual({ 'thread:topic': 100 });
});

it('a read error other than ENOENT refuses the write and keeps the original file', () => {
  fs.writeFileSync(file(), JSON.stringify({ positions: { old: 100 } }, null, '\t'));
  const before = fs.readFileSync(file(), 'utf8');
  const read = vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => {
    throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
  });
  try {
    expect(() => applyBotReadStateUpdateAt(config.dir, { mark: { old: 200 } })).toThrow(/EIO/);
  } finally {
    read.mockRestore();
  }
  expect(fs.readFileSync(file(), 'utf8')).toBe(before);
});

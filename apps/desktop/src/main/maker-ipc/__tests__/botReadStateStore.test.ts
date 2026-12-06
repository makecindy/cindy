/**
 * The host read ledger merges reports from this computer's windows, the phone and other Macs.
 * The persisted layer is the zero-Electron core shared with cindy-host; these tests use a real
 * temporary directory, so they also pin the on-disk file name and JSON shape the desktop has
 * always written (electron-store: bot-read-state.json, tab-indented, {positions, acknowledgedPositions}).
 */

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
  seedBotReadPositions,
} from '../botReadStateStore';
import { applyBotReadStateUpdateAt } from '../botReadStateStoreCore';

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
  // A phone that just met bot-1 seeds "now"; the computer's older read position stays.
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

it('reads the original electron-store file and never promotes a new seed to an acknowledgement', () => {
  // Byte-for-byte what conf wrote for the original scalar ledger: tabs, no acknowledgements.
  fs.writeFileSync(file(), JSON.stringify({ positions: { legacy: 90 } }, null, '\t'));
  const changed = vi.fn();
  const off = onBotReadStateChanged(changed);
  try {
    expect(loadBotReadState()).toEqual({ legacy: 90 });
    expect(loadAcknowledgedBotReadState()).toEqual({ legacy: 90 });

    seedBotReadPositions({ fresh: 200 });
    expect(loadBotReadState()).toEqual({ legacy: 90, fresh: 200 });
    expect(loadAcknowledgedBotReadState()).toEqual({ legacy: 90 });
    expect(JSON.parse(fs.readFileSync(file(), 'utf8'))).toEqual({
      positions: { legacy: 90, fresh: 200 },
      acknowledgedPositions: { legacy: 90 },
    });
    // A real read below an automatic seed remains a distinct user intention.
    markBotReadPositions({ fresh: 150 });
    expect(loadAcknowledgedBotReadState()).toEqual({ legacy: 90, fresh: 150 });
    expect(loadBotReadState().fresh).toBe(200); // upstream scalar contract retained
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
    // Pruned keys are changes too: they invalidate the removed group's controller row.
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

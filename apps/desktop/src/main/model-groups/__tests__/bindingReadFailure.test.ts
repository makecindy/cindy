import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { modelGroupCandidateKey } from '../../../shared/modelGroups.js';
import {
  bindModelGroupSession,
  clearModelGroupSessionState,
  isModelGroupSessionDetached,
  peekModelGroupSessionBinding,
  persistAppliedModelGroupBinding,
  readModelGroupSessionBinding,
  unbindModelGroupSession,
} from '../sessionBindings.js';

const fixture = vi.hoisted(() => ({ file: '' }));
vi.mock('../../ownerContext.js', () => ({
  configureOwnerContext: () => {},
  activeDataOwnerId: () => 'fixture',
  ownerScopedPath: () => fixture.file,
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const selection = { type: 'route' as const, id: 'coding' };
const pickedKey = modelGroupCandidateKey({ agentKind: 'codex', providerId: 'source', model: 'model' });
const taskA = { selection, pickedKey, at: 1, taskEffort: true as const, taskEffortLevel: 'high' };

let dir = '';
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'binding-read-failure-'));
  fixture.file = path.join(dir, 'bindings.json');
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function saveTaskA(): string {
  expect(bindModelGroupSession('a', selection, pickedKey, 1, { taskEffort: true, taskEffortLevel: 'high' })).toBe(true);
  return fs.readFileSync(fixture.file, 'utf8');
}

function corruptCopies(): string[] {
  return fs.readdirSync(dir).filter(name => name.startsWith(`${path.basename(fixture.file)}.corrupt-`));
}

function expectWritesRefused(): void {
  expect(bindModelGroupSession('b', selection, pickedKey, 2)).toBe(false);
  expect(() => unbindModelGroupSession('b', 2, { throwOnFailure: true })).toThrow('The route could not be detached');
  expect(() => persistAppliedModelGroupBinding('b', null)).toThrow('The selected route could not be saved');
}

describe('model group binding recovery on read failure and corruption', () => {
  it.each(['EBUSY', 'EACCES', 'EIO'])('refuses writes and preserves both disk and in-memory cache on %s read failure', code => {
    const saved = saveTaskA();
    expect(readModelGroupSessionBinding('a')).toEqual(taskA);

    const realRead = fs.readFileSync;
    const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(((target, options) => {
      if (target === fixture.file) throw Object.assign(new Error(`synthetic ${code}`), { code });
      return realRead(target, options);
    }) as typeof fs.readFileSync);
    try {
      expectWritesRefused();
      expect(readModelGroupSessionBinding('a')).toBeNull();
      expect(peekModelGroupSessionBinding('a')).toEqual(taskA);
    } finally {
      spy.mockRestore();
    }

    expect(fs.readFileSync(fixture.file, 'utf8')).toBe(saved);
    expect(corruptCopies()).toEqual([]);
    expect(bindModelGroupSession('b', selection, pickedKey, 2)).toBe(true);
    expect(readModelGroupSessionBinding('a')).toEqual(taskA);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('keeps other tasks on real POSIX EACCES permission denial', () => {
    const saved = saveTaskA();
    fs.chmodSync(fixture.file, 0o000);
    try {
      expectWritesRefused();
      expect(readModelGroupSessionBinding('a')).toBeNull();
      expect(peekModelGroupSessionBinding('a')).toEqual(taskA);
    } finally {
      fs.chmodSync(fixture.file, 0o600);
    }
    expect(fs.readFileSync(fixture.file, 'utf8')).toBe(saved);
    expect(corruptCopies()).toEqual([]);
    expect(bindModelGroupSession('b', selection, pickedKey, 2)).toBe(true);
    expect(readModelGroupSessionBinding('a')).toEqual(taskA);
  });

  it.each([
    ['invalid json', '{not json'],
    ['empty file', ''],
    ['non-object root', '[]'],
  ])('preserves one copy of a %s main file before recovering other tasks from a healthy .bak', (_label, damaged) => {
    const saved = saveTaskA();
    fs.writeFileSync(`${fixture.file}.bak`, saved);
    fs.writeFileSync(fixture.file, damaged);

    expect(bindModelGroupSession('b', selection, pickedKey, 2)).toBe(true);
    expect(readModelGroupSessionBinding('a')).toEqual(taskA);
    expect(readModelGroupSessionBinding('b')).toEqual({ selection, pickedKey, at: 2 });
    const firstCopies = corruptCopies();
    expect(firstCopies).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, firstCopies[0]!), 'utf8')).toBe(damaged);

    fs.writeFileSync(`${fixture.file}.bak`, saved);
    fs.writeFileSync(fixture.file, damaged);
    expect(bindModelGroupSession('c', selection, pickedKey, 3)).toBe(true);
    expect(readModelGroupSessionBinding('a')).toEqual(taskA);
    expect(readModelGroupSessionBinding('c')).toEqual({ selection, pickedKey, at: 3 });
    expect(corruptCopies()).toHaveLength(1);
  });

  it('recovers solely from .bak without merging partial entries from the damaged main file', () => {
    const saved = saveTaskA();
    const extraTask = { selection, pickedKey, at: 9, taskEffort: true as const, taskEffortLevel: 'low' };
    const partiallyDamaged = JSON.stringify({
      bindings: { a: taskA, extra: extraTask },
      detached: 'corrupt-field',
    });
    fs.writeFileSync(`${fixture.file}.bak`, saved);
    fs.writeFileSync(fixture.file, partiallyDamaged);

    expect(bindModelGroupSession('b', selection, pickedKey, 2)).toBe(true);
    expect(readModelGroupSessionBinding('a')).toEqual(taskA);
    expect(readModelGroupSessionBinding('b')).toEqual({ selection, pickedKey, at: 2 });
    expect(readModelGroupSessionBinding('extra')).toBeNull();
    const copies = corruptCopies();
    expect(copies).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, copies[0]!), 'utf8')).toBe(partiallyDamaged);
  });

  it('refuses .bak recovery write when saving the corrupt main copy fails', () => {
    const saved = saveTaskA();
    const damaged = '{damaged-with-bak';
    fs.writeFileSync(`${fixture.file}.bak`, saved);
    fs.writeFileSync(fixture.file, damaged);
    const digest = createHash('sha256').update(Buffer.from(damaged)).digest('hex');
    fs.mkdirSync(`${fixture.file}.corrupt-${digest}`);

    expectWritesRefused();
    expect(fs.readFileSync(fixture.file, 'utf8')).toBe(damaged);
    expect(fs.readFileSync(`${fixture.file}.bak`, 'utf8')).toBe(saved);
  });

  it.each([
    ['invalid json', '{not json'],
    ['empty file', ''],
    ['non-object root', 'null'],
  ])('preserves one copy of a %s file without backup and continues writing', (_label, damaged) => {
    saveTaskA();
    fs.writeFileSync(fixture.file, damaged);

    clearModelGroupSessionState('missing');
    expect(corruptCopies()).toHaveLength(1);
    expect(bindModelGroupSession('b', selection, pickedKey, 2)).toBe(true);
    expect(readModelGroupSessionBinding('b')).toEqual({ selection, pickedKey, at: 2 });

    fs.writeFileSync(fixture.file, damaged);
    expect(bindModelGroupSession('c', selection, pickedKey, 3)).toBe(true);
    const copies = corruptCopies();
    expect(copies).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, copies[0]!), 'utf8')).toBe(damaged);
  });

  it('salvages valid entries from a partially structured damaged file after preserving a copy', () => {
    saveTaskA();
    const partiallyDamaged = JSON.stringify({
      bindings: { a: taskA },
      detached: 'corrupt-field',
    });
    fs.writeFileSync(fixture.file, partiallyDamaged);

    expect(bindModelGroupSession('b', selection, pickedKey, 2)).toBe(true);
    expect(readModelGroupSessionBinding('a')).toEqual(taskA);
    expect(readModelGroupSessionBinding('b')).toEqual({ selection, pickedKey, at: 2 });
    const copies = corruptCopies();
    expect(copies).toHaveLength(1);
    expect(fs.readFileSync(path.join(dir, copies[0]!), 'utf8')).toBe(partiallyDamaged);
  });

  it('refuses writes and leaves the original damaged file untouched if saving the corrupt copy fails', () => {
    saveTaskA();
    const damaged = '{broken-json';
    fs.writeFileSync(fixture.file, damaged);
    const digest = createHash('sha256').update(Buffer.from(damaged)).digest('hex');
    fs.mkdirSync(`${fixture.file}.corrupt-${digest}`);

    expectWritesRefused();
    expect(fs.readFileSync(fixture.file, 'utf8')).toBe(damaged);
  });

  it('keeps a complete copy of both files when the main file and backup are damaged', () => {
    const damaged = '{broken-main';
    const damagedBackup = '{broken-backup';
    fs.writeFileSync(fixture.file, damaged);
    fs.writeFileSync(`${fixture.file}.bak`, damagedBackup);
    const digest = createHash('sha256').update(damaged).digest('hex');
    fs.writeFileSync(`${fixture.file}.corrupt-${digest}`, damaged.slice(0, 3));

    expect(readModelGroupSessionBinding('b')).toBeNull();
    expect(bindModelGroupSession('b', selection, pickedKey, 2)).toBe(true);
    expect(readModelGroupSessionBinding('b')).toEqual({ selection, pickedKey, at: 2 });
    const copies = fs.readdirSync(dir).filter(name => name.includes('.corrupt-'));
    expect(copies.map(name => fs.readFileSync(path.join(dir, name), 'utf8')).sort()).toEqual([damagedBackup, damaged].sort());
  });

  it('creates the file normally when neither main file nor backup exists', () => {
    expect(readModelGroupSessionBinding('b')).toBeNull();
    expect(fs.existsSync(fixture.file)).toBe(false);
    expect(bindModelGroupSession('b', selection, pickedKey, 2)).toBe(true);
    expect(readModelGroupSessionBinding('b')).toEqual({ selection, pickedKey, at: 2 });

    fs.rmSync(fixture.file);
    unbindModelGroupSession('b', 3, { throwOnFailure: true });
    expect(isModelGroupSessionDetached('b')).toBe(true);
    expect(JSON.parse(fs.readFileSync(fixture.file, 'utf8'))).toEqual({ bindings: {}, detached: { b: 3 } });
  });

  it('keeps tasks from the backup when only the main file is missing', () => {
    saveTaskA();
    fs.renameSync(fixture.file, `${fixture.file}.bak`);
    expect(bindModelGroupSession('b', selection, pickedKey, 2)).toBe(true);
    expect(readModelGroupSessionBinding('a')).toEqual(taskA);
  });
});

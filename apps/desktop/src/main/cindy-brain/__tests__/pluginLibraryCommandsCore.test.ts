import { DatabaseSync } from 'node:sqlite';
import { captureLibrarySelection } from '../pluginLibraryCommandsCore.js';
import { trashGhostLibrary } from '../libraryTrash.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  finishLegacyLibraryReattach,
  type LegacyLibraryReattachDeps,
  type LegacyLibraryReattachJournal,
} from '../libraryLegacyReattach.js';

it.each(['trash', 'move'] as const)('preserves the original libraries when the lease changes during %s', async phase => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reattach-lease-'));
  const library = (id: string) => path.join(root, id);
  const original = library('previous');
  const destination = library('current');
  const trash = library('trash');
  const journalFile = library('journal.json');
  const stale = new Error('lease changed');
  let generation = 1;
  let captured = generation;
  const deps: LegacyLibraryReattachDeps = {
    journalFile: () => journalFile, defaultRoot: library,
    stagingRoot: id => path.join(root, 'staging', id), trashRoot: () => trash,
    assertCustomBindingRelocatable: vi.fn(), relocateCustomBinding: vi.fn(),
    customRoot: async () => null, relocateMeta: vi.fn(), relocateStaging: vi.fn(),
    assertCurrent: () => { if (captured !== generation) throw stale; },
  };
  try {
    fs.mkdirSync(original);
    fs.writeFileSync(path.join(original, 'data'), 'previous library');
    let newLibrary = null;
    if (phase === 'trash') {
      fs.mkdirSync(destination);
      fs.writeFileSync(path.join(destination, 'data'), 'current library');
      const identity = fs.lstatSync(destination, { bigint: true });
      newLibrary = { dev: String(identity.dev), ino: String(identity.ino) };
    }
    const journal: LegacyLibraryReattachJournal = {
      version: 2, fromId: 'previous', toId: 'current', oldLocation: 'default',
      trashName: 'replaced', newLibrary, newStaging: null,
    };
    const bytes = JSON.stringify(journal);
    fs.writeFileSync(journalFile, bytes);
    if (phase === 'trash') {
      const mkdir = fs.promises.mkdir.bind(fs.promises);
      vi.spyOn(fs.promises, 'mkdir').mockImplementation(async (...args) => {
        const result = await mkdir(...args);
        if (args[0] === trash) generation++;
        return result;
      });
    } else {
      const lstat = fs.promises.lstat.bind(fs.promises);
      vi.spyOn(fs.promises, 'lstat').mockImplementation(async (...args) => {
        try { return await lstat(args[0], { bigint: true }); } finally { if (args[0] === destination) generation++; }
      });
    }
    await expect(finishLegacyLibraryReattach(journal, deps)).rejects.toThrow(stale);
    expect(fs.readFileSync(path.join(original, 'data'), 'utf8')).toBe('previous library');
    expect(fs.existsSync(destination)).toBe(phase === 'trash');
    if (phase === 'trash') expect(fs.readFileSync(path.join(destination, 'data'), 'utf8')).toBe('current library');
    expect(fs.existsSync(path.join(trash, 'replaced'))).toBe(false);
    expect(fs.readFileSync(journalFile, 'utf8')).toBe(bytes);
    expect(deps.relocateMeta).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    captured = generation;
    await finishLegacyLibraryReattach(journal, deps);
    expect(fs.readFileSync(path.join(destination, 'data'), 'utf8')).toBe('previous library');
    expect(fs.existsSync(journalFile)).toBe(false);
  } finally {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it.each([false, true])('trashes the confirmed SQLite library only, replacement=%s', async replaced => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'library-selection-'));
  const root = path.join(dir, 'current'), saved = path.join(dir, 'original');
  const file = (base: string) => path.join(base, 'catalog.sqlite');
  function plant(value: number) {
    fs.mkdirSync(root);
    const db = new DatabaseSync(file(root));
    try {
      db.exec('create table items(value integer)');
      db.prepare('insert into items values(?)').run(value);
    } finally { db.close(); }
    return fs.readFileSync(file(root));
  }
  try {
    const original = plant(1);
    const binding = { root, generation: 1 };
    const selection = await captureLibrarySelection(async () => binding, b => b.root, () => {});
    let expected = original;
    if (replaced) {
      fs.renameSync(root, saved);
      expected = plant(2);
    }
    const remove = vi.fn(async () => {});
    const result = await trashGhostLibrary('fixture', {
      resolveLibraryRoot: async () => root, trashRoot: () => path.join(dir, 'trash'),
      assertSource: selection.assertRoot, removeBinding: remove,
    });
    expect(result.ok).toBe(!replaced);
    expect(remove).toHaveBeenCalledTimes(replaced ? 0 : 1);
    expect(fs.readFileSync(file(result.ok ? result.trashedPath : root))).toEqual(expected);
    if (replaced) expect(fs.readFileSync(file(saved))).toEqual(original);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

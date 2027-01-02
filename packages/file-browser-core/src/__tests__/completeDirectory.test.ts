import { afterEach, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listDir, readFile, statEntry } from '../scanner';
import { loadIgnoreMatcher } from '../ignore';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

it('filters canonical ancestor links while preserving sibling aliases', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'complete-dir-'));
  roots.push(root);
  for (const name of ['a/child', 'b', 'normal']) await fs.mkdir(path.join(root, name), { recursive: true });
  for (const [name, target] of [
    ['a/self', 'a'], ['a/back', ''], ['a/child/back', 'a'],
    ['a/to-b', 'b'], ['b/to-a', 'a'], ['b/ok', 'normal'], ['b/also-ok', 'normal'],
  ]) await fs.symlink(path.join(root, target), path.join(root, name), 'junction');
  const matcher = { ignores: () => false };
  expect((await listDir(root, 'a', matcher)).map(e => e.name)).toEqual(['child', 'to-b']);
  expect(await listDir(root, 'a/child', matcher)).toEqual([]);
  expect((await listDir(root, 'a/to-b', matcher)).map(e => e.name)).toEqual(['also-ok', 'ok']);
});

it.each(['.git', '.GIT', '.Git'])('hides aliases into %s metadata and rechecks their target when expanding', async (metadata) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'complete-dir-'));
  roots.push(root);
  for (const name of [`repo/${metadata}/objects`, 'repo/.github', 'container', 'normal']) {
    await fs.mkdir(path.join(root, name), { recursive: true });
  }
  await fs.writeFile(path.join(root, 'repo', metadata, 'objects/note.md'), 'metadata');
  for (const [name, target] of [
    ['git-alias', `repo/${metadata}`], ['container/objects', `repo/${metadata}/objects`],
    ['github-alias', 'repo/.github'], ['changing', 'normal'],
  ]) await fs.symlink(path.join(root, target), path.join(root, name), 'junction');
  const matcher = await loadIgnoreMatcher(root);
  expect((await listDir(root, '', matcher)).map(e => e.name))
    .toEqual(['changing', 'container', 'github-alias', 'normal', 'repo']);
  expect(await listDir(root, 'container', matcher, { docMode: true })).toEqual([]);
  expect((await listDir(root, '', matcher, { docMode: true })).map(e => e.name)).not.toContain('container');
  await fs.unlink(path.join(root, 'changing'));
  await fs.symlink(path.join(root, 'repo', metadata, 'objects'), path.join(root, 'changing'), 'junction');
  await expect(listDir(root, 'changing', matcher)).rejects.toThrow(/\.git/);
  expect((await listDir(root, `repo/${metadata}/objects`)).map(e => e.name)).toEqual(['note.md']);
});

it('bounds directory entry scans and still returns every link across batches', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'complete-dir-'));
  roots.push(root);
  await fs.mkdir(path.join(root, 'target'));
  for (let i = 0; i < 130; i++) {
    await fs.symlink(path.join(root, 'target'), path.join(root, `alias${i}`), 'junction');
  }
  const original = fs.lstat;
  let active = 0;
  let peak = 0;
  const probe = vi.spyOn(fs, 'lstat').mockImplementation(async (...args) => {
    active++;
    peak = Math.max(peak, active);
    try { return await original(...args); } finally { active--; }
  });
  try {
    const entries = await listDir(root, '', { ignores: () => false });
    expect(entries.map(e => e.name)).toEqual([
      ...Array.from({ length: 130 }, (_, i) => `alias${i}`), 'target',
    ]);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(64);
    expect(active).toBe(0);
  } finally {
    probe.mockRestore();
  }
});

it('does not count documents reachable only through hidden ancestor links', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'complete-dir-'));
  roots.push(root);
  for (const name of ['empty', 'a', 'b/empty', 'valid']) await fs.mkdir(path.join(root, name), { recursive: true });
  await fs.writeFile(path.join(root, 'note.md'), 'root');
  await fs.writeFile(path.join(root, 'a/note.md'), 'ancestor');
  await fs.writeFile(path.join(root, 'valid/note.md'), 'visible');
  for (const [name, target] of [
    ['empty/back', ''], ['a/to-b', 'b'], ['b/empty/back', 'a'], ['alias', 'valid'],
  ]) await fs.symlink(path.join(root, target), path.join(root, name), 'junction');
  const matcher = { ignores: () => false };
  expect((await listDir(root, '', matcher, { docMode: true })).map(e => e.name))
    .not.toContain('empty');
  expect(await listDir(root, 'empty', matcher, { docMode: true })).toEqual([]);
  expect(await listDir(root, 'a/to-b', matcher, { docMode: true })).toEqual([]);
  expect((await listDir(root, 'alias', matcher, { docMode: true })).map(e => e.name)).toEqual(['note.md']);
});

it('bounds nested document scans across sibling probes without losing late documents', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'complete-dir-'));
  roots.push(root);
  for (const parent of ['a', 'b']) {
    for (let i = 0; i < 70; i++) await fs.mkdir(path.join(root, parent, `d${String(i).padStart(3, '0')}`), { recursive: true });
  }
  await fs.writeFile(path.join(root, 'b/d069/note.md'), 'late document');
  const reader: { readdir(dir: string, options: { withFileTypes: true }): Promise<Dirent[]> } = fs;
  const original = reader.readdir.bind(fs);
  let active = 0;
  let peak = 0;
  const probe = vi.spyOn(reader, 'readdir').mockImplementation(async (...args) => {
    active++;
    peak = Math.max(peak, active);
    try { return await original(...args); } finally { active--; }
  });
  try {
    expect((await listDir(root, '', { ignores: () => false }, { docMode: true })).map(e => e.name)).toEqual(['b']);
    expect(peak).toBeLessThanOrEqual(64);
    expect(active).toBe(0);
  } finally { probe.mockRestore(); }
});

it('separates complete enumeration from tree presentation filters', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'complete-dir-'));
  roots.push(root);
  for (const name of ['dist', 'build', 'vendor']) await fs.mkdir(path.join(root, name));
  for (const name of ['.env', 'asset.meta', 'index.html']) await fs.writeFile(path.join(root, name), 'fixture');
  await fs.writeFile(path.join(root, 'dist/app.js'), 'fixture');
  expect((await listDir(root, '')).map(e => e.name).sort()).toEqual(
    ['.env', 'asset.meta', 'build', 'dist', 'index.html', 'vendor'],
  );
  const matcher = await loadIgnoreMatcher(root, { hideMetaFiles: true, honorVcsIgnore: false });
  expect((await listDir(root, '', matcher)).map(e => e.name)).toEqual(['.env', 'index.html']);
  expect((await listDir(root, 'dist')).map(e => e.relPath)).toEqual(['dist/app.js']);
  await expect(listDir(root, '', null, { maxEntries: 2 })).rejects.toThrow('DIRECTORY_TOO_LARGE');
  await expect(listDir(root, '', null, { maxEntries: NaN })).rejects.toThrow('Invalid');
  const accepts = (name: string) => name.startsWith('.') || name === 'dist';
  for (const opts of [{ maxEntries: 2 }, {}]) expect((await listDir(root, '', null, { ...opts, accepts })).map(e => e.name).sort()).toEqual(['.env', 'dist']);
  await expect(listDir(root, '../')).rejects.toThrow('escapes');
});

it('excludes symlinks to unaccepted or external targets before maxEntries and in docMode', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'complete-dir-'));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'complete-outside-'));
  roots.push(root, outside);
  for (const name of ['hidden', 'visible', 'box']) await fs.mkdir(path.join(root, name), { recursive: true });
  await fs.writeFile(path.join(root, 'hidden/secret.md'), '# secret');
  await fs.writeFile(path.join(root, 'visible/note.md'), '# visible');
  await fs.symlink(path.join(root, 'hidden'), path.join(root, 'to-hidden'), 'junction');
  await fs.symlink(outside, path.join(root, 'to-outside'), 'junction');
  await fs.symlink(path.join(root, 'hidden'), path.join(root, 'box/nested-hidden'), 'junction');
  const matcher = await loadIgnoreMatcher(root);
  const accepts = (relPath: string) => relPath !== 'hidden' && !relPath.startsWith('hidden/');
  const limited = await listDir(root, '', matcher, { maxEntries: 2, accepts });
  expect(limited.map(e => e.name).sort()).toEqual(['box', 'visible']);
  const docs = await listDir(root, '', matcher, { docMode: true, accepts });
  expect(docs.map(e => e.name)).toEqual(['visible']);
});

it('retains realpath boundaries when listing without presentation filters', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'complete-dir-'));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'complete-outside-'));
  roots.push(root, outside);
  await fs.symlink(outside, path.join(root, 'link'), 'junction');
  expect(await listDir(root, '')).toEqual([]);
  await expect(listDir(root, 'link')).rejects.toThrow('escapes');
});

it('presents internal directory links and expands them using their logical paths', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'complete-dir-'));
  roots.push(root);
  await fs.mkdir(path.join(root, 'documents'));
  await fs.writeFile(path.join(root, 'documents/note.md'), 'linked document');
  await fs.symlink(path.join(root, 'documents'), path.join(root, 'alias'), 'junction');
  const matcher = await loadIgnoreMatcher(root);

  expect(await listDir(root, '', matcher)).toEqual([
    expect.objectContaining({ name: 'alias', relPath: 'alias', type: 'directory', size: 0, symlinkTarget: 'documents' }),
    expect.objectContaining({ name: 'documents', type: 'directory' }),
  ]);
  expect(await listDir(root, 'alias', matcher)).toEqual([
    expect.objectContaining({ relPath: 'alias/note.md', type: 'file', size: 15 }),
  ]);
  expect(await readFile(root, 'alias/note.md')).toMatchObject({ content: 'linked document' });
  expect(await statEntry(root, 'alias')).toMatchObject({ type: 'directory' });
  expect((await listDir(root, '')).map(entry => entry.name)).toEqual(['documents']);
});

it('applies directory ignores to aliases and hides invalid or external directory links', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'complete-dir-'));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'complete-outside-'));
  roots.push(root, outside);
  await fs.mkdir(path.join(root, 'documents'));
  await fs.writeFile(path.join(root, '.gitignore'), 'alias/\n');
  await fs.symlink(path.join(root, 'documents'), path.join(root, 'alias'), 'junction');
  await fs.symlink(path.join(root, 'missing'), path.join(root, 'broken'), 'junction');
  await fs.symlink(outside, path.join(root, 'outside'), 'junction');
  const matcher = await loadIgnoreMatcher(root);
  expect((await listDir(root, '', matcher)).map(entry => entry.name)).toEqual(['documents', '.gitignore']);
  await expect(listDir(root, 'outside', matcher)).rejects.toThrow('escapes');

  await fs.unlink(path.join(root, 'alias'));
  await fs.symlink(outside, path.join(root, 'alias'), 'junction');
  await expect(listDir(root, 'alias', matcher)).rejects.toThrow('escapes');
});

it('finds documents through directory links without following cycles or sharing alias filters', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'complete-dir-'));
  roots.push(root);
  for (const name of ['documents', 'container', 'empty']) await fs.mkdir(path.join(root, name));
  await fs.writeFile(path.join(root, 'documents/note.md'), 'doc');
  await fs.symlink(path.join(root, 'documents'), path.join(root, 'container/docs'), 'junction');
  await fs.symlink(path.join(root, 'empty'), path.join(root, 'empty/loop'), 'junction');
  await fs.symlink(root, path.join(root, 'documents/back'), 'junction');
  await fs.writeFile(path.join(root, '.gitignore'), 'documents/\ncontainer/docs/note.md\n');
  const matcher = await loadIgnoreMatcher(root);
  expect(await listDir(root, '', matcher, { docMode: true })).toEqual([]);
  await fs.symlink(path.join(root, 'documents'), path.join(root, 'container/visible'), 'junction');
  expect((await listDir(root, '', matcher, { docMode: true })).map(entry => entry.name))
    .toEqual(['container']);
  expect((await listDir(root, 'container', matcher, { docMode: true })).map(entry => entry.name))
    .toEqual(['visible']);
  const unfiltered = { ignores: () => false };
  expect((await listDir(root, '', unfiltered, { docMode: true })).map(entry => entry.name))
    .toEqual(['container', 'documents']);
  expect((await listDir(root, 'container', unfiltered, { docMode: true })).map(entry => entry.name))
    .toEqual(['docs', 'visible']);
  expect((await listDir(root, 'container/docs', unfiltered, { docMode: true })).map(entry => entry.name))
    .toContain('note.md');
});

it('orders numeric filename segments naturally with directories first', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'complete-dir-'));
  roots.push(root);
  for (const name of ['Chapter10', 'chapter2']) await fs.mkdir(path.join(root, name));
  for (const name of ['01.md', '02.md', '3.md', '10.md', '29.md', '30.md', 'part2-10.md', 'Part2-3.md']) {
    await fs.writeFile(path.join(root, name), 'fixture');
  }
  expect((await listDir(root, '')).map(entry => entry.name)).toEqual([
    'chapter2', 'Chapter10', '01.md', '02.md', '3.md', '10.md', '29.md', '30.md',
    'Part2-3.md', 'part2-10.md',
  ]);
});

it.each([
  ['equal numeric values', ['1.md', '001.md', '01.md']],
  ['text, accents and character width', ['README.md', 'apple.md', 'a.md', 'Ａ.md', 'á.md', 'zebra.md']],
])('preserves legacy ordering for %s', async (_label, names) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'complete-dir-'));
  roots.push(root);
  for (const name of names) await fs.writeFile(path.join(root, name), 'fixture');
  const expected = [...names].sort((a, b) => a.toLocaleLowerCase().localeCompare(b.toLocaleLowerCase()));
  const entries = await fs.readdir(root, { withFileTypes: true });
  entries.sort((a, b) => expected.indexOf(b.name) - expected.indexOf(a.name));
  const reader: { readdir(dir: string, options: { withFileTypes: true }): Promise<Dirent[]> } = fs;
  const readDir = vi.spyOn(reader, 'readdir').mockResolvedValueOnce(entries);
  try {
    expect((await listDir(root, '')).map(entry => entry.name)).toEqual(expected);
  } finally {
    readDir.mockRestore();
  }
});

it('aborts bounded listDir early via opendir without reading remaining entries', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'complete-dir-'));
  roots.push(root);
  await Promise.all(
    Array.from({ length: 40 }, (_, i) => fs.writeFile(path.join(root, `f${i}.txt`), 'x')),
  );
  const originalOpendir = fs.opendir.bind(fs);
  let readCalls = 0;
  let closed = false;
  const spy = vi.spyOn(fs, 'opendir').mockImplementation(async (...args) => {
    const handle = await originalOpendir(...args);
    const originalRead = handle.read.bind(handle);
    const originalClose = handle.close.bind(handle);
    handle.read = (async () => {
      readCalls += 1;
      return originalRead();
    }) as typeof handle.read;
    handle.close = (async () => {
      closed = true;
      return originalClose();
    }) as typeof handle.close;
    return handle;
  });
  try {
    await expect(listDir(root, '', null, { maxEntries: 5 })).rejects.toThrow('DIRECTORY_TOO_LARGE');
    expect(readCalls).toBe(6);
    expect(closed).toBe(true);
    const exact = await listDir(root, '', null, { maxEntries: 40 });
    expect(exact).toHaveLength(40);
  } finally {
    spy.mockRestore();
  }
});

it('skips lstat on non-doc regular files in docMode', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'complete-dir-'));
  roots.push(root);
  await fs.writeFile(path.join(root, 'README.md'), '# hi');
  await Promise.all(
    Array.from({ length: 30 }, (_, i) => fs.writeFile(path.join(root, `mod${i}.ts`), 'export {};')),
  );
  const lstatSpy = vi.spyOn(fs, 'lstat');
  try {
    const entries = await listDir(root, '', { ignores: () => false }, { docMode: true });
    expect(entries.map((entry) => entry.name)).toEqual(['README.md']);
    expect(lstatSpy).toHaveBeenCalledTimes(1);
  } finally {
    lstatSpy.mockRestore();
  }
});

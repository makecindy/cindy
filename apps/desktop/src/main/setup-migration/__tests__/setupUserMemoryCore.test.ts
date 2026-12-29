import { writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile, readFile, link } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, expect, it } from 'vitest';
import { MakerMemoryManager, USER_MEMORY_SCOPE_KEY, type MakerMemoryManagerDeps } from '@cindy/maker-core';
import { parseSetupMemoryEntries, type SetupMemoryEntry } from '@cindy/device-link';
import { collectSetupUserMemory, hasSetupUserMemory, importSetupUserMemory } from '../setupUserMemoryCore.js';

const logger: MakerMemoryManagerDeps['logger'] = {
  trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger,
};
const devices = new Map<string, MakerMemoryManager>();
async function device() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cindy-memory-device-'));
  const manager = new MakerMemoryManager({
    basePath: root, sqliteFactory: file => new Database(file), logger, agents: {}, initialEnabled: true,
  });
  devices.set(root, manager);
  return { root, manager };
}
afterEach(async () => {
  for (const [root, manager] of devices) {
    manager.dispose();
    await rm(root, { recursive: true, force: true });
  }
  devices.clear();
});
const entry: SetupMemoryEntry = { type: 'user', name: 'drink', title: 'Drink', description: 'Favorite', body: 'oolong' };
const check = async () => {};

it('imports only account memories to an empty device, indexes them, then skips a repeated copy', async () => {
  const old = await device();
  const target = await device();
  const account = await old.manager.getStore(USER_MEMORY_SCOPE_KEY);
  await account.write(entry);
  await (await old.manager.getStore(old.root)).write({ ...entry, body: 'project only' });
  expect(hasSetupUserMemory(target.root)).toBe(false);
  expect(hasSetupUserMemory(old.root)).toBe(true);
  const batch = await collectSetupUserMemory(old.root, () => {});
  expect(batch).toEqual([entry]);
  const copy = () => importSetupUserMemory(target.manager, target.root, batch, check);
  expect(await copy()).toBe('done');
  const received = await target.manager.getStore(USER_MEMORY_SCOPE_KEY);
  expect(await received.search('oolong')).toHaveLength(1);
  expect(await received.getIndex()).toContain('user_drink.md');
  expect(await copy()).toBe('skipped');
  expect(await received.list()).toHaveLength(1);
  expect((await account.read('user_drink.md')).body).toBe('oolong');
});

it('keeps conflicting and target-only data while adding missing memories', async () => {
  const target = await device();
  const store = await target.manager.getStore(USER_MEMORY_SCOPE_KEY);
  await store.write({ ...entry, body: 'sencha' });
  await store.write({ ...entry, name: 'other' });
  const incoming = [entry, { ...entry, name: 'new', body: 'with spaces  \n' }];
  expect(await importSetupUserMemory(target.manager, target.root, incoming, check)).toBe('conflict');
  expect(await store.list()).toHaveLength(3);
  expect((await store.read('user_drink.md')).body).toBe('sencha');
  expect((await store.read('user_new.md')).body).toBe('with spaces  \n');
});

it('can restore a selected project note under a changed directory without leaking it to account or other scopes', async () => {
  const old = await device();
  const target = await device();
  const original = path.join(old.root, 'source-project');
  const destination = path.join(target.root, 'renamed-project');
  const unrelated = path.join(target.root, 'other-project');
  for (const dir of [original, destination, unrelated]) await mkdir(dir);
  const source = await old.manager.getStore(original);
  const note = { ...entry, type: 'project' as const, name: 'build', body: 'projectfixture' };
  await source.write(note);
  const { frontmatter, slug, body } = await source.read('project_build.md');
  const restored = await target.manager.getStore(destination);
  await restored.createMissing({
    type: frontmatter.type, name: slug, title: frontmatter.title, description: frontmatter.description, body,
  }, () => {});
  expect(await restored.search(note.body)).toHaveLength(1);
  expect(await (await target.manager.getStore(unrelated)).search(note.body)).toHaveLength(0);
  expect(await (await target.manager.getStore(USER_MEMORY_SCOPE_KEY)).search(note.body)).toHaveLength(0);
  expect(hasSetupUserMemory(old.root)).toBe(false);
  expect(await source.search(note.body)).toHaveLength(1);
});

it('refuses linked source files, invalid batches and a changed account', async () => {
  const old = await device();
  const store = await old.manager.getStore(USER_MEMORY_SCOPE_KEY);
  await store.write(entry);
  await link(path.join(old.root, 'user-memory/user_drink.md'), path.join(old.root, 'copy.md'));
  await expect(collectSetupUserMemory(old.root, () => {})).rejects.toThrow('SETUP_MEMORY_FAILED');
  expect(() => parseSetupMemoryEntries([entry, entry])).toThrow('SETUP_TRANSFER_INVALID');
  expect(() => parseSetupMemoryEntries([{ ...entry, name: '../bad' }])).toThrow('SETUP_TRANSFER_INVALID');
  const target = await device();
  await expect(importSetupUserMemory(target.manager, target.root, [entry], async () => {
    throw new Error('owner changed');
  })).rejects.toThrow('owner changed');
  expect(hasSetupUserMemory(target.root)).toBe(false);
});

it('respects an existing empty file detected before publication', async () => {
  const target = await device();
  const store = await target.manager.getStore(USER_MEMORY_SCOPE_KEY);
  const file = path.join(target.root, 'user-memory/user_drink.md');
  await writeFile(file, '');
  await expect(store.createMissing(entry, () => {})).rejects.toMatchObject({ code: 'already-exists' });
  expect(await readFile(file, 'utf8')).toBe('');
});

it('never replaces a target file that appears during publication', async () => {
  const target = await device();
  const store = await target.manager.getStore(USER_MEMORY_SCOPE_KEY);
  const file = path.join(target.root, 'user-memory/user_drink.md');
  await expect(store.createMissing(entry, () => {
    writeFileSync(file, 'saved locally', { flag: 'wx' });
  })).rejects.toMatchObject({ code: 'EEXIST' });
  expect(await readFile(file, 'utf8')).toBe('saved locally');
});

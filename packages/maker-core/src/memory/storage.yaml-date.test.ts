import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Logger } from '../interfaces/logger.js';
import { MakerMemoryStore } from './store.js';

const logger: Logger = {
  trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; },
};
const filename = 'project_release.md';
const neighbor = 'project_neighbor.md';
const defaults = { title: 'Release', description: 'Release notes', updatedAt: '"2026-04-01T08:00:00.000Z"' };
const changes = { title: 'Edited', description: 'Edited notes', body: 'editedkeyword' };

describe('memory files with unquoted YAML dates', () => {
  let dir: string;
  let db: Database.Database;
  let store: MakerMemoryStore;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-memory-yaml-date-'));
    db = new Database(':memory:');
    store = new MakerMemoryStore({ storageDir: dir, absWorkdir: dir, db, logger });
    await writeShard(neighbor, {});
  });

  afterEach(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  async function writeShard(name: string, fields: Partial<typeof defaults>): Promise<void> {
    const { title, description, updatedAt } = { ...defaults, ...fields };
    await fs.writeFile(
      path.join(dir, name),
      `---\ntitle: ${title}\ndescription: ${description}\ntype: project\nupdatedAt: ${updatedAt}\n---\nshippedkeyword\n`,
      'utf8',
    );
  }

  it('parses memory headers as plain data only', async () => {
    const fields = JSON.stringify({ title: 'Release', description: 'Release notes', type: 'project' });
    await fs.writeFile(path.join(dir, filename), `---js\n${fields}\n---\nshippedkeyword\n`, 'utf8');
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect((await store.list()).map((record) => record.filename)).toEqual([neighbor]);
      await expect(store.read(filename)).rejects.toMatchObject({ code: 'invalid-frontmatter' });
    }
  });

  it.each(['title', 'description'] as const)('opens, lists and searches the project when %s is a date', async (field) => {
    await writeShard(filename, { [field]: '2026-05-01' });

    const records = await store.list();

    expect(records.map((record) => record.filename)).toEqual([neighbor, filename]);
    expect(records[1].frontmatter[field]).toBe('2026-05-01');
    expect((await store.search('2026-05-01')).map((hit) => hit.filename)).toEqual([filename]);
    expect((await store.search('shippedkeyword')).map((hit) => hit.filename).sort()).toEqual([neighbor, filename]);
    expect(await store.getIndex()).toContain('2026-05-01');
  });

  it.each([
    ['2026-05-01', '2026-05-01'],
    ['2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z'],
    ['2026-05-01T08:00:00+08:00 # release', '2026-05-01T08:00:00+08:00'],
    ['!!timestamp 2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z'],
    ['2026-04-30T20:00:00-04:00', '2026-04-30T20:00:00-04:00'],
    ['"2026-05-01T00:00:00Z"', '2026-05-01T00:00:00Z'],
    ['2026-05-01T08:30:00.123456Z', '2026-05-01T08:30:00.123456Z'],
  ])('preserves the title %s through a body-only edit and reopen', async (written, title) => {
    await writeShard(filename, { title: written, updatedAt: '2026-05-01T08:30:00Z' });
    const opened = await store.read(filename);
    expect(opened.frontmatter.title).toBe(title);
    expect(opened.frontmatter.updatedAt).toBe('2026-05-01T08:30:00.000Z');
    expect((await store.list()).find((record) => record.filename === filename)?.frontmatter.title).toBe(title);
    expect(await store.search(title)).toEqual([expect.objectContaining({ filename, title })]);

    const saved = await store.update(filename, opened.frontmatter.updatedAt, {
      title: opened.frontmatter.title, description: opened.frontmatter.description, body: changes.body,
    });

    expect(saved.frontmatter.title).toBe(title);
    expect(await fs.readFile(path.join(dir, filename), 'utf8')).toContain(title);
    const reopened = new MakerMemoryStore({ storageDir: dir, absWorkdir: dir, db, logger });
    expect(await reopened.read(filename)).toMatchObject({ frontmatter: { title }, body: changes.body });
    expect(await reopened.getIndex()).toContain(`[${filename}] ${title}`);
  });

  it('keeps an aliased title independent from the same timestamp used as the version', async () => {
    const title = '2026-05-01T08:30:00+08:00';
    await fs.writeFile(path.join(dir, filename), [
      '---', `updatedAt: &release ${title}`, 'title: *release', 'description: Release notes',
      'type: project', '---', 'original',
    ].join('\r\n'));

    const opened = await store.read(filename);
    expect(opened.frontmatter).toMatchObject({ title, updatedAt: '2026-05-01T00:30:00.000Z' });
    const saved = await store.update(filename, opened.frontmatter.updatedAt, changes);
    expect(saved.frontmatter.title).toBe(changes.title);
  });

  it.each([
    ['2026-05-01', '2026-05-01'],
    ['2026-05-01T08:30:00Z', '2026-05-01T08:30:00.000Z'],
  ])('reads updatedAt %s as a stable version that can be saved and then deleted', async (written, version) => {
    await writeShard(filename, { updatedAt: written });
    const opened = await store.read(filename);
    expect(opened.frontmatter.updatedAt).toBe(version);

    const saved = await store.update(filename, opened.frontmatter.updatedAt, changes);

    expect(saved).toMatchObject({ body: changes.body, frontmatter: { title: changes.title } });
    expect(await store.search('editedkeyword')).toEqual([expect.objectContaining({ filename })]);
    await store.delete(filename, saved.frontmatter.updatedAt);
    expect((await store.list()).map((record) => record.filename)).toEqual([neighbor]);
  });

  it('deletes a memory directly when its updatedAt is a date', async () => {
    await writeShard(filename, { updatedAt: '2026-05-01' });
    const opened = await store.read(filename);
    expect(opened.frontmatter.updatedAt).toBe('2026-05-01');

    await store.delete(filename, opened.frontmatter.updatedAt);

    await expect(store.read(filename)).rejects.toMatchObject({ code: 'not-found' });
  });

  it('still rejects saving and deleting from a version opened before another save', async () => {
    await writeShard(filename, { updatedAt: '2026-05-01' });
    const opened = await store.read(filename);
    await store.update(filename, '2026-05-01', changes);

    const stale = opened.frontmatter.updatedAt;
    await expect(store.update(filename, stale, { ...changes, body: 'Stale' })).rejects.toMatchObject({ code: 'version-conflict' });
    await expect(store.delete(filename, stale)).rejects.toMatchObject({ code: 'version-conflict' });
    expect((await store.read(filename)).body).toBe(changes.body);
  });
});

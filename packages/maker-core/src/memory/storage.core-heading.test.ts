import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MemoryStorage } from './storage.js';
import { DEFAULT_MEMORY_CONFIG, MemoryError, PROJECT_MEMORY_HARD_BYTES } from './types.js';

let dir: string;
let storage: MemoryStorage;
const filename = 'MEMORY.md';

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-core-heading-'));
  storage = new MemoryStorage(dir, DEFAULT_MEMORY_CONFIG, undefined, true);
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('native core memory heading', () => {
  const cases = [
    {
      name: 'mixed spacing after empty and invalid headings',
      body: ['#\t  ', '#No separator', '# ' + ' '.repeat(4096) + 'Draft\u2028continued', ' #\t  Real heading\t ', 'Notes'].join('\r\n'),
      title: 'Real heading',
      heading: ' #\t  Real heading\t ',
    },
    { name: 'backticks only', body: ['```markdown', '# Example heading', '```'].join('\n'), title: 'MEMORY', heading: null },
    { name: 'tildes only', body: ['Intro', '  ~~~markdown', '# Example heading', '  ~~~'].join('\n'), title: 'MEMORY', heading: null },
    { name: 'unclosed fence', body: ['```markdown', '# Example heading', '~~~', '# Another example'].join('\n'), title: 'MEMORY', heading: null },
    { name: 'real heading after long fence', body: ['````markdown', '# Example heading', '```', '# Still an example', '```` trailing', '# Still fenced', '`````', '## Subheading', '# Real heading', 'Notes'].join('\n'), title: 'Real heading', heading: '# Real heading' },
    { name: 'real heading after tilde fence with CRLF', body: ['Intro', '~~~markdown', '# Example heading', '```', '# Another example', '~~~~', ' # Real heading', 'Notes'].join('\r\n'), title: 'Real heading', heading: ' # Real heading' },
  ];

  it.each(cases)('renames the displayed title without changing literal examples ($name)', async ({ body, title, heading }) => {
    await storage.writeRaw(filename, body);
    const opened = await storage.read(filename);
    expect(opened.frontmatter.title).toBe(title);
    expect((await storage.readCoreMemory())?.frontmatter.title).toBe(title);
    const saved = await storage.update(filename, opened.frontmatter.updatedAt, {
      title: 'New title', description: 'Fixture', body: opened.body,
    });
    const expected = heading
      ? body.replace(heading, heading.startsWith(' ') ? ' # New title' : '# New title')
      : '# New title\n\n' + body;
    expect(saved.frontmatter.title).toBe('New title');
    expect(saved.body).toBe(expected);
    expect(await fs.readFile(path.join(dir, filename), 'utf8')).toBe(expected + '\n');
    expect(await storage.read(filename)).toEqual(saved);
  });

  it('does not insert a heading when editing body text without renaming a headingless core', async () => {
    const body = ['```markdown', '# Example heading', '```'].join('\n');
    await storage.writeRaw(filename, body);
    const opened = await storage.read(filename);
    const updated = body + '\n\nMore notes';
    const saved = await storage.update(filename, opened.frontmatter.updatedAt, {
      title: opened.frontmatter.title, description: 'Fixture', body: updated,
    });
    expect(saved.frontmatter.title).toBe('MEMORY');
    expect(saved.body).toBe(updated);
    expect(await fs.readFile(path.join(dir, filename), 'utf8')).toBe(updated + '\n');
  });

  it('keeps a new core heading typed in a headingless MEMORY.md across autosave without a title field edit', async () => {
    await storage.writeRaw(filename, '- buy milk');
    const opened = await storage.read(filename);
    expect(opened.frontmatter.title).toBe('MEMORY');
    const body = '- buy milk\n\n# Project planning';
    const saved = await storage.update(filename, opened.frontmatter.updatedAt, {
      title: opened.frontmatter.title, description: 'buy milk', body,
    });
    expect(saved.body).toBe(body);
    expect(saved.frontmatter.title).toBe('Project planning');
    expect(await fs.readFile(path.join(dir, filename), 'utf8')).toBe(`${body}\n`);
    expect(await storage.read(filename)).toEqual(saved);

    const synced = await storage.update(filename, saved.frontmatter.updatedAt, {
      title: saved.frontmatter.title, description: 'buy milk', body: '# Stale heading\n- updated',
    });
    expect(synced.frontmatter.title).toBe('Project planning');
    expect(synced.body).toBe('# Project planning\n- updated');
  });

  it('retains fenced examples and unrelated frontmatter when changing a metadata title', async () => {
    const body = ['```markdown', '# Example heading', '```'].join('\n');
    await storage.writeRaw(filename, '---\ntitle: Existing title\ncustom: Keep me\n---\n' + body + '\n');
    const opened = await storage.read(filename);
    const saved = await storage.update(filename, opened.frontmatter.updatedAt, {
      title: 'New title', description: 'Fixture', body: opened.body,
    });
    expect(saved.frontmatter.title).toBe('New title');
    expect(saved.body).toBe(body);
    expect(await fs.readFile(path.join(dir, filename), 'utf8')).toContain('custom: Keep me');
  });
});

describe('native topic note heading', () => {
  it('ignores fenced example headings and syncs with a real heading after the fence', async () => {
    await storage.writeRaw('release-notes.md', ['```markdown', '# Example heading', '```', '', 'Notes'].join('\n'));
    expect((await storage.read('release-notes.md')).frontmatter.title).toBe('release notes');

    await storage.writeRaw('release-rules.md', ['```markdown', '# Example heading', '```', '', '# Release rules', '', 'Notes'].join('\n'));
    expect((await storage.read('release-rules.md')).frontmatter.title).toBe('Release rules');
  });

  it('renames a heading that is not on the first line instead of prepending another one', async () => {
    const body = ['Intro line.', '', '# Old title', '', 'Body'].join('\n');
    await storage.writeRaw('notes.md', body);
    const opened = await storage.read('notes.md');
    expect(opened.frontmatter.title).toBe('Old title');
    const saved = await storage.update('notes.md', opened.frontmatter.updatedAt, {
      title: 'New title', description: 'Body', body,
    });
    expect(saved.frontmatter.title).toBe('New title');
    expect(await fs.readFile(path.join(dir, 'notes.md'), 'utf8')).toBe(
      ['Intro line.', '', '# New title', '', 'Body', ''].join('\n'),
    );
  });

  it('keeps a new topic heading as it is typed across autosaves without a title field edit', async () => {
    await storage.writeRaw('todo.md', '- buy milk');
    let opened = await storage.read('todo.md');
    expect(opened.frontmatter.title).toBe('todo');
    for (const heading of ['Project planning', 'Project planning notes']) {
      const body = `- buy milk\n\n# ${heading}`;
      const saved = await storage.update('todo.md', opened.frontmatter.updatedAt, {
        title: opened.frontmatter.title, description: 'buy milk', body,
      });
      expect(saved.body).toBe(body);
      expect(saved.frontmatter.title).toBe(heading);
      expect(await fs.readFile(path.join(dir, 'todo.md'), 'utf8')).toBe(`${body}\n`);
      opened = await storage.read('todo.md');
      expect(opened).toEqual(saved);
    }
  });

  it('applies an explicit rename to a newly added topic heading', async () => {
    await storage.writeRaw('todo.md', '- buy milk');
    const opened = await storage.read('todo.md');
    const saved = await storage.update('todo.md', opened.frontmatter.updatedAt, {
      title: 'Groceries', description: 'buy milk', body: '- buy milk\n\n# Project planning',
    });
    expect(saved.body).toBe('- buy milk\n\n# Groceries');
    expect(saved.frontmatter.title).toBe('Groceries');
  });

  it('does not insert a heading when editing the body of a headingless note without renaming it', async () => {
    const body = '- buy milk\n- call mom';
    await storage.writeRaw('todo.md', body);
    const opened = await storage.read('todo.md');
    expect(opened.frontmatter.title).toBe('todo');
    const saved = await storage.update('todo.md', opened.frontmatter.updatedAt, {
      title: opened.frontmatter.title, description: 'buy milk', body: `${body}\n- ship`,
    });
    expect(saved.body).toBe(`${body}\n- ship`);
    expect(await fs.readFile(path.join(dir, 'todo.md'), 'utf8')).toBe(`${body}\n- ship\n`);

    const renamed = await storage.update('todo.md', saved.frontmatter.updatedAt, {
      title: 'Groceries', description: 'buy milk', body: saved.body,
    });
    expect(renamed.body).toBe(`# Groceries\n\n${body}\n- ship`);
  });

  it.each([
    ['headingless', 'a'.repeat(PROJECT_MEMORY_HARD_BYTES)],
    ['with a heading', `# A\n${'a'.repeat(PROJECT_MEMORY_HARD_BYTES - 4)}`],
  ])('rejects renaming a %s topic note past the hard byte limit', async (_name, body) => {
    await storage.writeRaw('max-note.md', body);
    const opened = await storage.read('max-note.md');
    expect(opened.body).toBe(body);
    await expect(storage.update('max-note.md', opened.frontmatter.updatedAt, {
      title: 'Longer title', description: 'Body', body,
    })).rejects.toMatchObject({ code: 'shard-too-large' });
    expect(await fs.readFile(path.join(dir, 'max-note.md'), 'utf8')).toBe(body);
  });
});

describe('updating shards with missing or malformed frontmatter', () => {
  it.each([
    ['partial frontmatter', '---\ntitle: Draft\n---\nold body\n'],
    ['plain markdown without frontmatter', '# Draft\nold body\n'],
    ['malformed YAML frontmatter', '---\ntitle: a: b: c\n---\nold body\n'],
  ])('updates and appends native-edit project shards over %s', async (_label, existingRaw) => {
    await fs.writeFile(path.join(dir, 'project_notes.md'), existingRaw, 'utf8');
    await storage.write({
      type: 'project',
      name: 'project_notes.md',
      title: 'Updated Notes',
      description: 'Updated description',
      body: 'new body',
      mode: 'update',
    });
    expect(await storage.read('project_notes.md')).toMatchObject({
      frontmatter: { title: 'Updated Notes', description: 'Updated description', type: 'project' },
      body: 'new body',
    });

    await fs.writeFile(path.join(dir, 'project_notes.md'), existingRaw, 'utf8');
    await storage.write({
      type: 'project',
      name: 'project_notes.md',
      title: 'Appended Notes',
      description: 'Appended description',
      body: 'extra line',
      mode: 'append',
    });
    const appended = await storage.read('project_notes.md');
    expect(appended.body).toContain('old body');
    expect(appended.body).toContain('extra line');
  });

  it('overwrites legacy shards with missing or malformed frontmatter on mode update and classifies malformed YAML on read', async () => {
    const legacyDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-legacy-frontmatter-'));
    try {
      const legacy = new MemoryStorage(legacyDir, DEFAULT_MEMORY_CONFIG, undefined, false);
      await legacy.init(legacyDir);
      await fs.writeFile(path.join(legacyDir, 'project_broken.md'), '---\ntitle: a: b: c\n---\nold\n', 'utf8');
      await expect(legacy.read('project_broken.md')).rejects.toSatisfy(
        (error: unknown) => error instanceof MemoryError && error.code === 'invalid-frontmatter',
      );
      await legacy.write({
        type: 'project',
        name: 'project_broken.md',
        title: 'Repaired',
        description: 'Repaired description',
        body: 'clean body',
        mode: 'update',
      });
      expect(await legacy.read('project_broken.md')).toMatchObject({
        frontmatter: { title: 'Repaired', description: 'Repaired description', type: 'project' },
        body: 'clean body',
      });
    } finally {
      await fs.rm(legacyDir, { recursive: true, force: true });
    }
  });
});

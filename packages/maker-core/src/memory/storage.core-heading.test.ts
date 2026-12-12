import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MemoryStorage } from './storage.js';
import { DEFAULT_MEMORY_CONFIG } from './types.js';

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

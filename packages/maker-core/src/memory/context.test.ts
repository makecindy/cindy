import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { loadMemoryContext, readProjectCoreMemoryIndex } from './context.js';
import { CORE_MEMORY_INDEX_MAX_BYTES } from './types.js';

describe('project core memory budget', () => {
  let directory: string;
  let file: string;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'core-memory-'));
    file = path.join(directory, 'MEMORY.md');
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('keeps the authored prefix and complete note pointers after an oversized line', async () => {
    const prefix = '# Memory\r\n- Keep releases private.';
    const pointers = Array.from({ length: 14 }, (_, i) => `- history/session-${i + 1}.md`);
    const raw = [prefix, '长'.repeat(2000), ...pointers, '- `出行.md`', '- [Food](food.md)'].join('\r\n');
    await writeFile(file, raw);

    const input = { scopeKey: directory, projectDirectory: directory, snapshot: '' };
    const context = await loadMemoryContext(input);
    expect(context.index.startsWith(prefix)).toBe(true);
    expect(context.index).toContain('truncated');
    expect(context.index).toContain(pointers.join('\n'));
    expect(context.index).toContain('- `出行.md`');
    expect(context.index).toContain('- `food.md`');
    expect(Buffer.byteLength(context.index)).toBeLessThanOrEqual(CORE_MEMORY_INDEX_MAX_BYTES);
    expect(await loadMemoryContext(input)).toEqual(context);
    expect(await readFile(file, 'utf8')).toBe(raw);
  });

  it('does not splice detached instructions, fenced examples or external paths into the preview', async () => {
    await writeFile(file, [
      '```md', 'x'.repeat(5000), '- example.md', '```', '~~~', '- sample.md', '~~~',
      'Other instructions', '- ../../other.md', '- C:\\private.md', '- [link](https://example.com/x.md)',
      '<!--', '- hidden-comment.md', '-->', '- [arbitrary label](linked.md)',
      '- hidden.md if explicitly asked', '- topic.md',
    ].join('\n'));
    const index = await readProjectCoreMemoryIndex(directory);
    expect(index).toContain('- topic.md');
    expect(index).toContain('- `linked.md`');
    expect(index).not.toMatch(/```|example\.md|sample\.md|instructions|other\.md|private\.md|https:|hidden|arbitrary label/);
  });

  it('keeps preferences after a leading thematic break with no closing delimiter', async () => {
    const prefix = '---\r\n# Memory\r\n- Prefer quiet rooms.';
    await writeFile(file, `${prefix}\r\n${'x'.repeat(5000)}\r\n- travel.md`);
    const input = { scopeKey: directory, projectDirectory: directory, snapshot: '' };
    const { index } = await loadMemoryContext(input);
    expect(index.startsWith(prefix)).toBe(true);
    expect(index).toContain('- travel.md');
  });

  it('treats invalid YAML between thematic breaks as regular Markdown', async () => {
    const prefix = '---\n# Memory\n- Keep releases private.';
    await writeFile(file, [prefix, 'x'.repeat(5000), '---', '- travel.md'].join('\n'));
    const { index } = await loadMemoryContext({ scopeKey: directory, projectDirectory: directory, snapshot: '' });
    expect(index.startsWith(prefix)).toBe(true);
    expect(index.endsWith('\n- travel.md')).toBe(true);
  });

  it.each(['`', '``'])('tracks a %s code span across lines without opening an HTML comment', async delimiter => {
    const prefix = ['Use ' + delimiter + 'this', 'text <!--', 'literally' + delimiter, '- Keep releases private.'].join('\r\n');
    await writeFile(file, [prefix, 'x'.repeat(5000), '- travel.md'].join('\r\n'));
    const { index } = await loadMemoryContext({ scopeKey: directory, projectDirectory: directory, snapshot: '' });
    expect(index.startsWith(prefix)).toBe(true);
    expect(index.endsWith('\n- travel.md')).toBe(true);
  });

  it.each([
    ['blank line', ['unmatched `', 'text <!--', '', 'next `']],
    ['heading', ['# Memory `', 'text <!--', 'next `']],
    ['thematic break', ['unmatched `', 'text <!--', '---', 'next `']],
    ['list', ['unmatched `', 'text <!--', '- next `']],
    ['comment block', ['unmatched `', '<!-- internal ` example']],
    ['indented comment block', ['unmatched ``', '   <!-- internal `` example']],
    ['real comment after code', ['Use `this', 'text <!--', 'literally` <!--']],
  ] as const)('keeps commented paths out of the preview (%s)', async (_, lines) => {
    await writeFile(file, ['# Memory', 'x'.repeat(5000), ...lines, '- hidden.md', '-->', '- travel.md'].join('\n'));
    const index = await readProjectCoreMemoryIndex(directory);
    expect(index).not.toContain('hidden.md');
    expect(index.endsWith('\n- travel.md')).toBe(true);
  });

  it('keeps closed examples intact and skips pointers from frontmatter', async () => {
    const prefix = '# Memory\n~~~\nExample\n~~~';
    await writeFile(file, `${prefix}\n${'x'.repeat(5000)}\n- topic.md`);
    expect((await readProjectCoreMemoryIndex(directory)).startsWith(prefix)).toBe(true);
    await writeFile(file, `---\nsummary: ${'x'.repeat(5000)}\nfiles:\n- meta.md\n---\n- topic.md`);
    const index = await readProjectCoreMemoryIndex(directory);
    expect(index).not.toContain('meta.md');
    expect(index).toContain('topic.md');
  });

  it.each([
    ['YAML frontmatter', '---\nexample: |\n  ~~~\n---'],
    ['an HTML comment', '<!--\n```md\n-->'],
    ['a fenced example', '~~~html\n<!--\n~~~'],
  ])('ignores unmatched markers inside %s when finding the prefix and later pointers', async (_, block) => {
    await writeFile(file, [block, '- Prefer quiet rooms.', 'x'.repeat(5000), '- travel.md'].join('\n'));
    const index = await readProjectCoreMemoryIndex(directory);
    expect(index).toContain('- Prefer quiet rooms.');
    expect(index.endsWith('\n- travel.md')).toBe(true);
  });

  it('keeps a UTF-8 prefix of an oversized preference bullet and the complete next pointer', async () => {
    await writeFile(file, `- 偏好安静${'🌿'.repeat(100)}\n- travel.md`);
    for (const limit of [72, 73, 74, 75]) {
      const index = await readProjectCoreMemoryIndex(directory, limit);
      expect(index.startsWith('- 偏好安静🌿')).toBe(true);
      expect(Buffer.from(index).toString()).not.toContain('\uFFFD');
      expect(Buffer.byteLength(index)).toBeLessThanOrEqual(limit);
      expect(index.endsWith('\n- travel.md')).toBe(true);
    }
  });

  it.each(['- Keep releases private. ', '- 发布前请先征求确认。🌿'])('protects %s when hundreds of paths compete for space', async preference => {
    const paths = Array.from({ length: 300 }, (_, i) => `- topic-${String(i).padStart(3, '0')}.md`);
    const line = preference + '🌿'.repeat(1500);
    await writeFile(file, [line, ...paths].join('\n'));
    const { index } = await loadMemoryContext({ scopeKey: directory, projectDirectory: directory, snapshot: '' });
    expect(index.startsWith(preference)).toBe(true);
    expect(index).not.toContain('\uFFFD');
    expect(Buffer.byteLength(index)).toBeLessThanOrEqual(CORE_MEMORY_INDEX_MAX_BYTES);
    const tail = index.split('\n').slice(3);
    expect(tail.length).toBeGreaterThan(0);
    expect(tail).toEqual(paths.slice(0, tail.length));
  });

  it.each(['`<!--`', '``a ` <!--``', '\\<!--', '\\\\`<!--`', '`<!--\\`'])('keeps a literal %s and the following preferences and paths', async literal => {
    const prefix = `# Memory\n- Use ${literal} to start template comments.\n- Keep releases private.`;
    await writeFile(file, `${prefix}\n${'x'.repeat(5000)}\n- travel.md`);
    const index = await readProjectCoreMemoryIndex(directory);
    expect(index.startsWith(prefix)).toBe(true);
    expect(index.endsWith('\n- travel.md')).toBe(true);
  });

  it('distinguishes a literal opener from a real comment when clipping the first preference', async () => {
    const preference = '- Use `<!--` for templates. ';
    await writeFile(file, `${preference}${'x'.repeat(5000)}`);
    expect((await readProjectCoreMemoryIndex(directory)).startsWith(preference)).toBe(true);
    await writeFile(file, `${preference}<!-- secret ${'x'.repeat(5000)} -->\n- travel.md`);
    const index = await readProjectCoreMemoryIndex(directory);
    expect(index).not.toContain('secret');
    expect(index.endsWith('\n- travel.md')).toBe(true);
  });

  it.each(['`<!--` <!--', '\\\\<!--', 'unmatched ` <!--', '\\`<!--`', '<!-- ` --> <!-- `'])('still hides paths in real comments after %s', async opening => {
    await writeFile(file, ['# Memory', 'x'.repeat(5000), opening, '- hidden.md', '-->', '- travel.md'].join('\n'));
    const index = await readProjectCoreMemoryIndex(directory);
    expect(index).not.toContain('hidden.md');
    expect(index.endsWith('\n- travel.md')).toBe(true);
  });

  it.each([
    '- README.md must never contain credentials.', '- 项目.md 不要放入真实姓名。',
    '- Keep releases private.', '* CI/CD must stay private.', '+ 优先选择安静的房间。',
    '- **Keep releases private.**', '- _Quiet rooms only._', '- [ ] Ask first.', '- [x] **先征求确认。**',
    '1. *Prefer tea.*', '> “Keep releases private.”',
  ])('uses the available space for a long preference starting with %s', async start => {
    const line = `${start} ${'x'.repeat(5000)}`;
    await writeFile(file, line);
    const index = await readProjectCoreMemoryIndex(directory);
    expect(index.startsWith(line.slice(0, 2500))).toBe(true);
    expect(Buffer.byteLength(index)).toBe(CORE_MEMORY_INDEX_MAX_BYTES);
  });

  it.each([
    ['filename in prose', `archive/${'项目-'.repeat(28)}.md must stay private.`],
    ['nested', `archive/${'topic-'.repeat(12)}.md`],
    ['overlong', `${'topic-'.repeat(25)}.md`],
    ['quoted', `\`archive/${'topic-'.repeat(12)}.md\``],
    ['linked', `[topic](archive/${'topic-'.repeat(12)}.md)`],
  ])('never keeps a partial %s path from an oversized first bullet', async (_, target) => {
    await writeFile(file, `- ${target}\n- travel.md`);
    const index = await readProjectCoreMemoryIndex(directory, 72);
    expect(index).not.toMatch(/archive|topic/);
    expect(index.endsWith('\n- travel.md')).toBe(true);
  });

  it('keeps only the complete destination when the first link label is too long', async () => {
    await writeFile(file, `- [topic ${'x'.repeat(100)}](archive/topic.md)\n- travel.md`);
    const index = await readProjectCoreMemoryIndex(directory, 72);
    expect(index).not.toContain('[topic');
    expect(index.endsWith('\n- `archive/topic.md`\n- travel.md')).toBe(true);
  });

  it('respects small byte limits, including the notice, without splitting Unicode or trailing paths', async () => {
    const line = '🌿绿茶'.repeat(200);
    await writeFile(file, `${line}\n- travel.md`);
    for (const limit of [0, 1, 3, 12, 64, 255, 256, 257]) {
      const index = await readProjectCoreMemoryIndex(directory, limit);
      expect(Buffer.byteLength(index)).toBeLessThanOrEqual(limit);
      expect(Buffer.from(index).toString()).not.toContain('\uFFFD');
      if (limit >= 64) {
        expect(index.startsWith('🌿绿茶')).toBe(true);
        expect(index.endsWith('\n- travel.md')).toBe(true);
      } else {
        expect(index).not.toContain('- tra');
      }
    }
    await writeFile(file, '🌿绿茶');
    expect(await readProjectCoreMemoryIndex(directory, 10)).toBe('🌿绿茶');
  });
});

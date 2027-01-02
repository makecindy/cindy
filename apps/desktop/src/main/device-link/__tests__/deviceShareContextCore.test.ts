import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { readSharedProjectContext } from '../deviceShareContextCore.js';

function project() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'shared-context-')));
  onTestFinished(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'project');
  const task = join(root, 'task');
  mkdirSync(task, { recursive: true });
  return { base, root, task, signal: new AbortController().signal };
}

it('accepts a direct task directory and rejects sibling paths and directory links', async () => {
  const { base, root, task, signal } = project();
  const sibling = join(base, 'project-other');
  const linked = join(root, 'linked');
  mkdirSync(sibling);
  symlinkSync(sibling, linked, process.platform === 'win32' ? 'junction' : 'dir');
  writeFileSync(join(root, 'AGENTS.md'), 'project');
  writeFileSync(join(task, 'CLAUDE.md'), 'task');

  expect((await readSharedProjectContext(root, task, signal)).documents).toEqual([
    { source: 'AGENTS.md', text: 'project' }, { source: join('task', 'CLAUDE.md'), text: 'task' },
  ]);
  await expect(readSharedProjectContext(root, sibling, signal)).rejects.toThrow('DEVICE_SHARE_DENIED');
  await expect(readSharedProjectContext(root, linked, signal)).rejects.toThrow('DEVICE_SHARE_DENIED');
});

it('stops at a linked repository marker without inheriting outer instructions or skills', async () => {
  const { base, root, task, signal } = project();
  const outerSkill = join(root, '.agents', 'skills', 'outer');
  mkdirSync(outerSkill, { recursive: true });
  mkdirSync(join(root, '.git'));
  mkdirSync(join(base, 'metadata'));
  symlinkSync(join(base, 'metadata'), join(task, '.git'), process.platform === 'win32' ? 'junction' : 'dir');
  writeFileSync(join(root, 'AGENTS.md'), 'outer');
  writeFileSync(join(outerSkill, 'SKILL.md'), 'outer');
  writeFileSync(join(task, 'AGENTS.md'), 'task');

  expect(await readSharedProjectContext(root, task, signal)).toEqual({
    isGitRepo: false, documents: [{ source: join('task', 'AGENTS.md'), text: 'task' }],
  });
});

it('keeps skill references inert and excludes hard links, hooks and personal settings', async () => {
  const { base, root, signal } = project();
  const skill = join(root, '.agents', 'skills', 'guide');
  mkdirSync(skill, { recursive: true });
  mkdirSync(join(root, '.claude'));
  writeFileSync(join(base, 'private.md'), 'private');
  linkSync(join(base, 'private.md'), join(root, 'AGENTS.md'));
  writeFileSync(join(root, '.claude', 'settings.json'), '{"hooks":{}}');
  writeFileSync(join(root, '.mcp.json'), '{"mcpServers":{}}');
  writeFileSync(join(skill, 'SKILL.md'), '@next.md');
  writeFileSync(join(skill, 'next.md'), '@SKILL.md\n@../../../../private.md');
  writeFileSync(join(skill, 'run.js'), 'throw Error()');

  expect((await readSharedProjectContext(root, root, signal)).documents).toEqual([
    { source: join('.agents', 'skills', 'guide', 'SKILL.md'), text: '@next.md' },
  ]);
});

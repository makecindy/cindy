import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { captureProjectRoot } from './project-root-identity.js';
import { scanClaudeSlashCommands, scanProjectAtResources, scanWorkspaceFileResources } from './palette-scanner.js';

describe('scanProjectAtResources', () => {
  it('caps project agent descriptions at 500 characters for frontmatter and fallback', async ({ onTestFinished }) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-project-agents-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const agentsDir = path.join(root, '.claude', 'agents');
    await mkdir(agentsDir, { recursive: true });
    const description = 'a'.repeat(480) + ' first-marker ' + 'b'.repeat(300) + ' tail-marker';
    const fallbackDescription = 'c'.repeat(500) + ' fallback-tail-marker';
    const newline = String.fromCharCode(10);
    await writeFile(path.join(agentsDir, 'frontmatter.md'), '---' + newline + 'description: ' + description + newline + '---' + newline + newline + '# Frontmatter agent' + newline, 'utf8');
    await writeFile(path.join(agentsDir, 'fallback.md'), fallbackDescription + newline, 'utf8');
    const identity = await captureProjectRoot(root);
    const check = () => {};

    const result = await scanProjectAtResources(identity, true, 20, undefined, check);
    const frontmatterAgent = result.items.find((item) => item.relPath === '.claude/agents/frontmatter.md');
    const fallbackAgent = result.items.find((item) => item.relPath === '.claude/agents/fallback.md');
    expect(frontmatterAgent?.description).toHaveLength(500);
    expect(frontmatterAgent?.description).toContain('first-marker');
    expect(frontmatterAgent?.description).not.toContain('tail-marker');
    expect(fallbackAgent?.description).toHaveLength(500);
    expect(fallbackAgent?.description).not.toContain('fallback-tail-marker');

    const tailQuery = await scanProjectAtResources(identity, true, 20, 'fallback-tail-marker', check);
    expect(tailQuery.items.some((item) => item.relPath === '.claude/agents/fallback.md')).toBe(false);
  });

  it('matches project agent descriptions stored in decomposed form', async ({ onTestFinished }) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-project-agent-decomposed-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const agentsDir = path.join(root, '.claude', 'agents');
    await mkdir(agentsDir, { recursive: true });
    const description = 'Café 说明'.normalize('NFD');
    const newline = String.fromCharCode(10);
    await writeFile(
      path.join(agentsDir, 'guide.md'),
      '---' + newline + 'description: ' + description + newline + '---' + newline + newline + '# Guide' + newline,
      'utf8',
    );
    const identity = await captureProjectRoot(root);
    const check = () => {};

    for (const query of ['café', 'cafe']) {
      const result = await scanProjectAtResources(identity, true, 20, query, check);
      expect(result.items.some((item) => item.relPath === '.claude/agents/guide.md')).toBe(true);
    }
  });
});

describe('scanWorkspaceFileResources', () => {
  it('finds deep queried documents after the unfiltered cap would truncate', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-palette-'));

    for (let i = 0; i < 5; i += 1) {
      await mkdir(path.join(root, `aaa-${i}`));
      await writeFile(path.join(root, `aaa-${i}`, `noise-${i}.md`), `noise ${i}`);
    }

    const productDir = path.join(root, 'zzz', 'taptap-product');
    await mkdir(productDir, { recursive: true });
    await writeFile(path.join(productDir, 'prd.md'), '# PRD');

    const unfiltered = await scanWorkspaceFileResources(root, 3);
    expect(unfiltered.truncated).toBe(true);
    expect(unfiltered.items.some((item) => item.relPath === 'zzz/taptap-product/prd.md')).toBe(false);

    const filtered = await scanWorkspaceFileResources(root, 3, { query: 'taptap-product' });
    expect(filtered.items.some((item) => item.relPath === 'zzz/taptap-product')).toBe(true);
    expect(filtered.items.some((item) => item.relPath === 'zzz/taptap-product/prd.md')).toBe(true);
  });

  it('finds names stored in decomposed form and returns the path as stored', async ({ onTestFinished }) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-palette-decomposed-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const stored = ['résumé.txt', '보고서.txt', 'プロジェクト.txt', '项目说明.txt'].map((name) =>
      name.normalize('NFD'),
    );
    for (const name of stored) await writeFile(path.join(root, name), name);
    const find = async (query: string) =>
      (await scanWorkspaceFileResources(root, 20, { query })).items.map((item) => item.relPath);

    for (const [index, query] of ['résumé', '보고서', 'プロジェクト', '项目说明'].entries()) {
      expect(await find(query)).toEqual([stored[index]]);
    }
    expect(await find('resume')).toEqual([stored[0]]);
  });

  it('honors the directory limit, file-only results and the path filter', async ({ onTestFinished }) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-palette-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    for (const dir of ['report-a', 'report-b']) {
      await mkdir(path.join(root, dir));
      await writeFile(path.join(root, dir, 'report.md'), dir);
    }
    const scan = async (options: Parameters<typeof scanWorkspaceFileResources>[2]) => {
      const { items, truncated } = await scanWorkspaceFileResources(root, 20, { query: 'report', includeDirectories: false, ...options });
      return { paths: items.map(item => item.relPath), truncated };
    };
    expect(await scan({})).toEqual({ paths: ['report-a/report.md', 'report-b/report.md'], truncated: false });
    expect(await scan({ maxDirectories: 2 })).toEqual({ paths: ['report-a/report.md'], truncated: true });
    expect(await scan({ includePath: file => !file.startsWith(path.join(root, 'report-a')) }))
      .toEqual({ paths: ['report-b/report.md'], truncated: false });
  });
});

describe('scanClaudeSlashCommands', () => {
  it('lists global Claude commands and skills without a working directory', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-palette-'));
    const home = path.join(root, 'home');
    const commandsDir = path.join(home, '.claude', 'commands');
    const skillDir = path.join(home, '.claude', 'skills', 'global-only');

    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    const homedir = vi.spyOn(os, 'homedir').mockReturnValue(home);
    try {
      await mkdir(commandsDir, { recursive: true });
      await mkdir(skillDir, { recursive: true });
      await writeFile(path.join(commandsDir, 'global-command.md'), '# Global command\n', 'utf8');
      await writeFile(
        path.join(skillDir, 'SKILL.md'),
        '---\ndescription: available without a project\n---\n\nbody\n',
        'utf8',
      );

      const commands = await scanClaudeSlashCommands();

      expect(commands).toEqual(expect.arrayContaining([
        expect.objectContaining({
          name: 'global-command',
          source: 'user',
          scope: 'global',
        }),
        expect.objectContaining({
          name: 'global-only',
          description: 'available without a project',
          source: 'skill',
          scope: 'global',
        }),
      ]));
    } finally {
      vi.unstubAllEnvs();
      homedir.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('discovers one namespace level and stops at the third level', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-palette-nested-'));
    const home = path.join(root, 'home');
    const skillsDir = path.join(home, '.claude', 'skills');
    const nested = path.join(skillsDir, '@scope', 'nested');
    const tooDeep = path.join(skillsDir, '@scope', 'group', 'too-deep');

    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    const homedir = vi.spyOn(os, 'homedir').mockReturnValue(home);
    try {
      for (const skillDir of [nested, tooDeep]) {
        await mkdir(skillDir, { recursive: true });
        await writeFile(
          path.join(skillDir, 'SKILL.md'),
          `---\ndescription: ${path.basename(skillDir)}\n---\nbody\n`,
          'utf8',
        );
      }

      const commands = await scanClaudeSlashCommands();

      expect(commands.map((command) => command.name)).toContain('nested');
      expect(commands.map((command) => command.name)).not.toContain('too-deep');
    } finally {
      vi.unstubAllEnvs();
      homedir.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('includes skill directories that are symlinked into the global Claude skills root', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-palette-'));
    const home = path.join(root, 'home');
    const workingDir = path.join(root, 'work');
    const targetSkill = path.join(root, 'shared-skills', 'shared-global');
    const linkedSkill = path.join(home, '.claude', 'skills', 'shared-global');

    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    const homedir = vi.spyOn(os, 'homedir').mockReturnValue(home);
    try {
      await mkdir(targetSkill, { recursive: true });
      await mkdir(path.dirname(linkedSkill), { recursive: true });
      await mkdir(workingDir, { recursive: true });
      await writeFile(
        path.join(targetSkill, 'SKILL.md'),
        '---\ndescription: shared skill\n---\n\nbody\n',
        'utf8',
      );
      await symlink(targetSkill, linkedSkill, process.platform === 'win32' ? 'junction' : 'dir');

      const commands = await scanClaudeSlashCommands(workingDir);

      expect(commands).toContainEqual(expect.objectContaining({
        name: 'shared-global',
        description: 'shared skill',
        source: 'skill',
        scope: 'global',
      }));
    } finally {
      vi.unstubAllEnvs();
      homedir.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('parses YAML block-scalar descriptions with chomping indicators (>- / |-)', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-palette-'));
    const home = path.join(root, 'home');
    const workingDir = path.join(root, 'work');
    const skillsDir = path.join(workingDir, '.claude', 'skills');

    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    const homedir = vi.spyOn(os, 'homedir').mockReturnValue(home);
    try {
      await mkdir(workingDir, { recursive: true });
      await mkdir(path.join(skillsDir, 'folded'), { recursive: true });
      await writeFile(
        path.join(skillsDir, 'folded', 'SKILL.md'),
        '---\nname: folded\ndescription: >-\n  first folded line\n  second folded line\nversion: 1.0.0\n---\n\nbody\n',
        'utf8',
      );
      await mkdir(path.join(skillsDir, 'literal'), { recursive: true });
      await writeFile(
        path.join(skillsDir, 'literal', 'SKILL.md'),
        '---\ndescription: |-\n  literal line one\n  literal line two\n---\n\nbody\n',
        'utf8',
      );

      const commands = await scanClaudeSlashCommands(workingDir);

      expect(commands).toContainEqual(expect.objectContaining({
        name: 'folded',
        description: 'first folded line second folded line',
      }));
      expect(commands).toContainEqual(expect.objectContaining({
        name: 'literal',
        description: 'literal line one\nliteral line two',
      }));
    } finally {
      vi.unstubAllEnvs();
      homedir.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('reflects SKILL.md edits, additions, and deletions immediately across repeated Claude scans', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-palette-'));
    const home = path.join(root, 'home');
    const workingDir = path.join(root, 'work');
    const skillsDir = path.join(workingDir, '.claude', 'skills');

    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    const homedir = vi.spyOn(os, 'homedir').mockReturnValue(home);
    try {
      await mkdir(path.join(skillsDir, 'alpha'), { recursive: true });
      const alphaMd = path.join(skillsDir, 'alpha', 'SKILL.md');
      await writeFile(alphaMd, '---\ndescription: v1 description\n---\n\nbody\n', 'utf8');

      const first = await scanClaudeSlashCommands(workingDir);
      expect(first).toContainEqual(expect.objectContaining({ name: 'alpha', description: 'v1 description' }));

      await writeFile(alphaMd, '---\ndescription: v2 updated description\n---\n\nbody\n', 'utf8');
      await mkdir(path.join(skillsDir, 'beta'), { recursive: true });
      await writeFile(path.join(skillsDir, 'beta', 'SKILL.md'), '---\ndescription: beta desc\n---\n\nbody\n', 'utf8');

      const second = await scanClaudeSlashCommands(workingDir);
      expect(second).toContainEqual(expect.objectContaining({ name: 'alpha', description: 'v2 updated description' }));
      expect(second).toContainEqual(expect.objectContaining({ name: 'beta', description: 'beta desc' }));

      await rm(path.join(skillsDir, 'alpha'), { recursive: true, force: true });
      const third = await scanClaudeSlashCommands(workingDir);
      expect(third.map((item) => item.name)).toEqual(['beta']);
    } finally {
      vi.unstubAllEnvs();
      homedir.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });
});

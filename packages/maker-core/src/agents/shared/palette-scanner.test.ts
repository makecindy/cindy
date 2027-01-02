import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { captureProjectRoot } from './project-root-identity.js';
import {
  scanClaudeAtResources,
  scanClaudeSlashCommands,
  scanProjectAtResources,
  scanWorkspaceFileResources,
} from './palette-scanner.js';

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
  it('skips Unity output trees before listing them and still searches inside Assets', async ({ onTestFinished }) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-unity-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const generated = ['Library', 'TEMP', 'obj', 'Logs', 'UserSettings'];
    await mkdir(path.join(root, 'ProjectSettings'));
    for (const dir of [...generated, 'Assets/Library/Scripts']) {
      await mkdir(path.join(root, dir), { recursive: true });
      await writeFile(path.join(root, dir, 'Player.cs'), '');
    }

    const visited = new Set<string>();
    const result = await scanWorkspaceFileResources(root, 20, {
      query: 'Player.cs',
      assertDirectory: async dir => { visited.add(path.relative(root, dir)); },
    });
    expect([...visited].filter(dir => generated.includes(dir))).toEqual([]);
    expect(result.items.map(item => item.relPath)).toEqual(['Assets/Library/Scripts/Player.cs']);
    const suggestions = await scanWorkspaceFileResources(root, 20);
    expect(suggestions.items.filter(item => item.type === 'dir').map(item => item.relPath))
      .toEqual(['Assets', 'ProjectSettings', 'Assets/Library', 'Assets/Library/Scripts']);
  });

  it('keeps ordinary Library folders searchable without both Unity markers', async ({ onTestFinished }) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-library-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    await mkdir(path.join(root, 'Assets'));
    await writeFile(path.join(root, 'ProjectSettings'), '');
    await mkdir(path.join(root, 'Library'));
    await writeFile(path.join(root, 'Library', 'catalog.txt'), '');

    const result = await scanWorkspaceFileResources(root, 20, { query: 'catalog' });
    expect(result.items.map(item => item.relPath)).toEqual(['Library/catalog.txt']);
  });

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

  it('skips builtin cache and generated directories across case variants without hiding lookalikes', async ({ onTestFinished }) => {
    const exactRoot = await mkdtemp(path.join(os.tmpdir(), 'xdt-palette-ignore-exact-'));
    const variantRoot = await mkdtemp(path.join(os.tmpdir(), 'xdt-palette-ignore-variant-'));
    onTestFinished(() => rm(exactRoot, { recursive: true, force: true }));
    onTestFinished(() => rm(variantRoot, { recursive: true, force: true }));
    const fixtures: Array<{ root: string; ignored: string[] }> = [
      {
        root: exactRoot,
        ignored: [
          'node_modules',
          'bin',
          'build',
          'dist',
          'out',
          'target',
          'vendor',
          '__pycache__',
          'venv',
          'AssetDepotOutput',
          'ChuangXiangEditorCache',
        ],
      },
      {
        root: variantRoot,
        ignored: [
          'NODE_MODULES',
          'BIN',
          'Build',
          'dIst',
          'OUT',
          'TARGET',
          'Vendor',
          '__PYCACHE__',
          'VENV',
          'assetdepotoutput',
          'chuangxiangeditorcache',
        ],
      },
    ];
    for (const { root, ignored } of fixtures) {
      for (const dir of ignored) {
        await mkdir(path.join(root, dir, 'nested'), { recursive: true });
        await writeFile(path.join(root, dir, 'nested', 'hidden-cache-marker.txt'), dir);
      }
      for (const dir of ['LibraryTools', 'obj-tools']) {
        await mkdir(path.join(root, dir), { recursive: true });
        await writeFile(path.join(root, dir, 'lookalike-marker.cs'), dir);
      }
    }

    for (const { root, ignored } of fixtures) {
      const unscoped = await scanWorkspaceFileResources(root, 200);
      for (const dir of ignored) {
        expect(
          unscoped.items.filter((item) => item.relPath === dir || item.relPath.startsWith(`${dir}/`)),
          dir,
        ).toEqual([]);
      }
      expect(unscoped.items.map((item) => item.relPath)).toEqual(
        expect.arrayContaining(['LibraryTools/lookalike-marker.cs', 'obj-tools/lookalike-marker.cs']),
      );

      const hiddenQuery = await scanWorkspaceFileResources(root, 200, { query: 'hidden-cache-marker' });
      expect(hiddenQuery.items).toEqual([]);
      const lookalikeQuery = await scanWorkspaceFileResources(root, 200, { query: 'lookalike-marker' });
      expect(lookalikeQuery.items.map((item) => item.relPath)).toEqual(
        expect.arrayContaining(['LibraryTools/lookalike-marker.cs', 'obj-tools/lookalike-marker.cs']),
      );
    }

    const unityRoot = await mkdtemp(path.join(os.tmpdir(), 'xdt-palette-ignore-unity-'));
    onTestFinished(() => rm(unityRoot, { recursive: true, force: true }));
    const unityIgnored = ['LIBRARY', 'temp', 'OBJ', 'logs', 'USERSETTINGS'];
    await mkdir(path.join(unityRoot, 'ProjectSettings'), { recursive: true });
    for (const dir of unityIgnored) {
      await mkdir(path.join(unityRoot, dir, 'nested'), { recursive: true });
      await writeFile(path.join(unityRoot, dir, 'nested', 'hidden-cache-marker.txt'), dir);
    }
    await mkdir(path.join(unityRoot, 'Assets', 'Temp'), { recursive: true });
    await writeFile(path.join(unityRoot, 'Assets', 'Temp', 'nested-source-marker.txt'), 'keep');
    for (const dir of ['LibraryTools', 'obj-tools']) {
      await mkdir(path.join(unityRoot, dir), { recursive: true });
      await writeFile(path.join(unityRoot, dir, 'lookalike-marker.cs'), dir);
    }

    const unityUnscoped = await scanWorkspaceFileResources(unityRoot, 200);
    for (const dir of unityIgnored) {
      expect(
        unityUnscoped.items.filter((item) => item.relPath === dir || item.relPath.startsWith(`${dir}/`)),
        dir,
      ).toEqual([]);
    }
    expect(unityUnscoped.items.map((item) => item.relPath)).toEqual(
      expect.arrayContaining([
        'LibraryTools/lookalike-marker.cs',
        'obj-tools/lookalike-marker.cs',
        'Assets/Temp/nested-source-marker.txt',
      ]),
    );
    const unityHidden = await scanWorkspaceFileResources(unityRoot, 200, { query: 'hidden-cache-marker' });
    expect(unityHidden.items).toEqual([]);
    const unityNested = await scanWorkspaceFileResources(unityRoot, 200, { query: 'nested-source-marker' });
    expect(unityNested.items.map((item) => item.relPath)).toEqual(['Assets/Temp/nested-source-marker.txt']);
  });

  it('keeps .claude, directory completion candidates, and deep Assets files', async ({ onTestFinished }) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'xdt-palette-assets-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const agentsDir = path.join(root, '.claude', 'agents');
    await mkdir(agentsDir, { recursive: true });
    await writeFile(path.join(agentsDir, 'helper.md'), '---\ndescription: helper agent\n---\n\nbody\n', 'utf8');
    const modelsDir = path.join(root, 'Assets', 'Art', 'Models');
    await mkdir(modelsDir, { recursive: true });
    await writeFile(path.join(modelsDir, 'hero.prefab'), 'prefab', 'utf8');

    const result = await scanWorkspaceFileResources(root, 200);
    expect(result.items).toEqual(expect.arrayContaining([
      { type: 'dir', name: '.claude', relPath: '.claude' },
      { type: 'dir', name: 'Assets', relPath: 'Assets' },
      { type: 'dir', name: 'Art', relPath: 'Assets/Art' },
      { type: 'dir', name: 'Models', relPath: 'Assets/Art/Models' },
      { type: 'file', name: 'hero.prefab', relPath: 'Assets/Art/Models/hero.prefab' },
    ]));

    const claudeResult = await scanClaudeAtResources(root, 200);
    expect(claudeResult.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'agent', name: 'helper', relPath: '.claude/agents/helper.md' }),
      { type: 'dir', name: '.claude', relPath: '.claude' },
      { type: 'dir', name: 'Assets', relPath: 'Assets' },
      { type: 'file', name: 'hero.prefab', relPath: 'Assets/Art/Models/hero.prefab' },
    ]));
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

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { withHostSuppressedSkillPaths } from '../capability-routing';
import { createPluginEngineSkillLister } from '../pluginEngineSkills';

describe('plugin-engine Skill list', () => {
  it('discovers folders through the isolated scan and keeps managed Skills and enable switches', async () => {
    const scanCustomizations = vi.fn(async () => ({
      errors: [],
      items: [
        { engine: 'pi' as const, kind: 'skill', scope: 'user', name: 'review', description: 'Review code', absolutePath: '/skills/review', mdPath: '/skills/review/SKILL.md' },
        { engine: 'pi' as const, kind: 'skill', scope: 'repo', name: 'off', description: 'Turned off', absolutePath: '/repo/.agents/skills/off' },
        { engine: 'pi' as const, kind: 'skill', scope: 'user', name: 'disabled-by-engine', absolutePath: '/skills/x', enabled: false },
        { engine: 'pi' as const, kind: 'skill', scope: 'repo', name: 'deploy', absolutePath: '/repo/.agents/skills/deploy', mdPath: '/repo/.agents/skills/deploy/SKILL.md' },
      ],
    }));
    const list = createPluginEngineSkillLister({
      listManagedSkills: async () => [{ name: 'pr', description: 'Carry a PR', path: '/managed/pr/SKILL.md' }],
      scanCustomizations,
      readDisabledSkillPaths: () => ['/repo/.agents/skills/off/SKILL.md'],
    });
    expect(await list({ workingDir: '/repo' })).toEqual([
      { name: 'pr', description: 'Carry a PR', path: '/managed/pr/SKILL.md', scope: 'user', managed: true },
      { name: 'review', description: 'Review code', path: '/skills/review/SKILL.md', scope: 'user' },
      { name: 'deploy', path: '/repo/.agents/skills/deploy/SKILL.md', scope: 'repo' },
    ]);
    expect(scanCustomizations).toHaveBeenCalledWith('pi', { workingDirs: ['/repo'], kinds: ['skill'] });
    await list({});
    expect(scanCustomizations).toHaveBeenLastCalledWith('pi', { workingDirs: [], kinds: ['skill'] });
  });

  it('keeps both empty and nonempty launch snapshots across later preference changes', async () => {
    const list = createPluginEngineSkillLister({
      listManagedSkills: async () => [{ name: 'shared', path: '/shared/SKILL.md' }],
      scanCustomizations: async () => ({ errors: [], items: [] }),
      readDisabledSkillPaths: () => ['/shared'],
    });
    expect(await list({ workingDir: '/a', disabledSkillPaths: [] })).toMatchObject([{ name: 'shared' }]);
    expect(await list({ workingDir: '/a', disabledSkillPaths: ['/shared'] })).toEqual([]);
    expect(await list({ workingDir: '/a' })).toEqual([]);
  });

  it('marks bundled Cindy authoring Skills as builtin for startup footprint breakdowns', async () => {
    const list = createPluginEngineSkillLister({
      listManagedSkills: async () => [
        { name: 'cindy-plugin-creator', description: 'Create plugins', path: '/managed/cindy-plugin-creator/SKILL.md' },
        { name: 'pr', description: 'Carry a PR', path: '/managed/pr/SKILL.md' },
      ],
      scanCustomizations: async () => ({ errors: [], items: [] }),
      readDisabledSkillPaths: () => [],
    });
    expect(await list({ workingDir: '/repo' })).toEqual([
      {
        name: 'cindy-plugin-creator',
        description: 'Create plugins',
        path: '/managed/cindy-plugin-creator/SKILL.md',
        scope: 'user',
        managed: true,
        builtin: true,
      },
      { name: 'pr', description: 'Carry a PR', path: '/managed/pr/SKILL.md', scope: 'user', managed: true },
    ]);
  });

  it('filters both the linked home Skill and an independent project copy of cua-driver', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-acp-cua-skill-'));
    try {
      const cuaTarget = path.join(homeDir, '.cua-driver', 'skills', 'cua-driver');
      const agentsLink = path.join(homeDir, '.agents', 'skills', 'cua-driver');
      const keepSkill = path.join(homeDir, '.agents', 'skills', 'review');
      fs.mkdirSync(cuaTarget, { recursive: true });
      fs.writeFileSync(path.join(cuaTarget, 'SKILL.md'), '---\nname: cua-driver\n---\n');
      fs.mkdirSync(path.dirname(agentsLink), { recursive: true });
      fs.symlinkSync(cuaTarget, agentsLink, process.platform === 'win32' ? 'junction' : 'dir');
      fs.mkdirSync(keepSkill, { recursive: true });
      fs.writeFileSync(path.join(keepSkill, 'SKILL.md'), '---\nname: review\n---\n');

      const repo = path.join(homeDir, 'repo');
      const projectCopy = path.join(repo, '.agents', 'skills', 'cua-driver');
      const list = createPluginEngineSkillLister({
        listManagedSkills: async () => [{ name: 'pr', description: 'Carry a PR', path: '/managed/pr/SKILL.md' }],
        scanCustomizations: async () => ({
          errors: [],
          items: [
            { engine: 'pi', kind: 'skill', scope: 'user', name: 'driver-alias', description: 'Raw CLI', absolutePath: agentsLink, mdPath: path.join(agentsLink, 'SKILL.md') },
            { engine: 'pi', kind: 'skill', scope: 'repo', name: 'cua-driver', absolutePath: projectCopy },
            { engine: 'pi', kind: 'skill', scope: 'user', name: 'review', description: 'Review code', absolutePath: keepSkill, mdPath: path.join(keepSkill, 'SKILL.md') },
          ],
        }),
        readDisabledSkillPaths: () => withHostSuppressedSkillPaths([], { homeDir, env: {} }),
      });

      const skills = await list({ workingDir: repo });
      expect(skills.map((s) => s.name)).toEqual(['pr', 'review']);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('deduplicates symlinks by canonical physical path and prefers managed over repo over user', async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-acp-dedupe-skill-'));
    try {
      const linkType = process.platform === 'win32' ? 'junction' : 'dir';
      const managedDir = path.join(tempRoot, 'managed', 'pr');
      const repoDir = path.join(tempRoot, 'repo');
      const repoSkillDir = path.join(repoDir, '.agents', 'skills', 'project-flow');
      const userAgentsDir = path.join(tempRoot, 'home', '.agents', 'skills');
      const userManagedLink = path.join(userAgentsDir, 'cindy-pr-link');
      const repoManagedLink = path.join(repoDir, '.agents', 'skills', 'pr-repo-alias');
      const userProjectLink = path.join(userAgentsDir, 'project-flow-alias');
      const disabledDir = path.join(tempRoot, 'managed', 'disabled-skill');
      const userDisabledLink = path.join(userAgentsDir, 'disabled-alias');

      fs.mkdirSync(managedDir, { recursive: true });
      fs.writeFileSync(path.join(managedDir, 'SKILL.md'), '---\nname: pr\n---\n');
      fs.mkdirSync(repoSkillDir, { recursive: true });
      fs.writeFileSync(path.join(repoSkillDir, 'SKILL.md'), '---\nname: project-flow\n---\n');
      fs.mkdirSync(disabledDir, { recursive: true });
      fs.writeFileSync(path.join(disabledDir, 'SKILL.md'), '---\nname: disabled-skill\n---\n');
      fs.mkdirSync(userAgentsDir, { recursive: true });
      fs.symlinkSync(managedDir, userManagedLink, linkType);
      fs.symlinkSync(managedDir, repoManagedLink, linkType);
      fs.symlinkSync(repoSkillDir, userProjectLink, linkType);
      fs.symlinkSync(disabledDir, userDisabledLink, linkType);

      const list = createPluginEngineSkillLister({
        listManagedSkills: async () => [
          { name: 'pr', description: 'Carry a PR', path: path.join(managedDir, 'SKILL.md') },
          { name: 'disabled-skill', description: 'Turned off', path: path.join(disabledDir, 'SKILL.md') },
        ],
        scanCustomizations: async () => ({
          errors: [],
          items: [
            { engine: 'pi', kind: 'skill', scope: 'user', name: 'cindy-pr-link', description: 'User symlink copy', absolutePath: userManagedLink, mdPath: path.join(userManagedLink, 'SKILL.md') },
            { engine: 'pi', kind: 'skill', scope: 'repo', name: 'pr-repo-alias', description: 'Repo symlink copy', absolutePath: repoManagedLink, mdPath: path.join(repoManagedLink, 'SKILL.md') },
            { engine: 'pi', kind: 'skill', scope: 'user', name: 'project-flow-alias', description: 'Global symlink to project', absolutePath: userProjectLink, mdPath: path.join(userProjectLink, 'SKILL.md') },
            { engine: 'pi', kind: 'skill', scope: 'repo', name: 'project-flow', description: 'Current project flow', absolutePath: repoSkillDir, mdPath: path.join(repoSkillDir, 'SKILL.md') },
            { engine: 'pi', kind: 'skill', scope: 'user', name: 'disabled-alias', description: 'Disabled via link', absolutePath: userDisabledLink, mdPath: path.join(userDisabledLink, 'SKILL.md') },
          ],
        }),
        readDisabledSkillPaths: () => [path.join(userDisabledLink, 'SKILL.md')],
      });

      const skills = await list({ workingDir: repoDir });
      expect(skills).toEqual([
        { name: 'pr', aliases: ['cindy-pr-link', 'pr-repo-alias'], description: 'Carry a PR', path: path.join(managedDir, 'SKILL.md'), scope: 'user', managed: true },
        { name: 'project-flow', aliases: ['project-flow-alias'], description: 'Current project flow', path: path.join(repoSkillDir, 'SKILL.md'), scope: 'repo' },
      ]);
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

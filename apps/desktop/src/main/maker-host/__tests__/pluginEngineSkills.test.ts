import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { withHostSuppressedSkillPaths } from '../capability-routing';
import { createPluginEngineSkillLister } from '../pluginEngineSkills';

describe('plugin-engine Skill list', () => {
  it('applies storage exclusions to actual discovered sources without hiding the private managed copy', async () => {
    const formal = path.join('/formal/learn', 'SKILL.md');
    const suppressed = vi.fn((sources: readonly string[]) => sources.filter(source => source === formal));
    const list = createPluginEngineSkillLister({
      listManagedSkills: async () => [{ name: 'learn', path: '/private/learn/SKILL.md' }],
      scanCustomizations: async () => ({ errors: [], items: [{ engine: 'pi', kind: 'skill', scope: 'repo', name: 'learn', absolutePath: '/formal/learn' }] }),
      readDisabledSkillPaths: () => [], getSuppressedSkillPaths: suppressed,
    });
    expect((await list({ workingDir: '/repo' })).map(skill => skill.path)).toEqual(['/private/learn/SKILL.md']);
    expect(suppressed).toHaveBeenCalledExactlyOnceWith(['/private/learn/SKILL.md', formal]);
  });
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
});

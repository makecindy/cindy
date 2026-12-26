import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { collectPluginEngineSkillNames, formatPluginEngineSkillList } from './briefing.js';
import { expandPluginEngineSkillInvocation, findInvokedSkill, formatPluginEngineAgentSkills } from './skill-invocation.js';

describe('physical Skill aliases', () => {
  it('expands aliases but shows only the primary name and prefers an independent primary name', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'skill-alias-'));
    try {
      const file = path.join(dir, 'SKILL.md');
      await writeFile(file, '---\nname: project-flow\n---\nunique body');
      const skill = { name: 'project-flow', aliases: ['project-flow-alias'], path: file };
      const other = { name: 'project-flow-alias', path: '/other/SKILL.md' };
      expect(await expandPluginEngineSkillInvocation('/project-flow-alias arg', async () => [skill])).toContain('unique body');
      expect(findInvokedSkill('/PROJECT-FLOW-ALIAS', [skill, other])?.skill).toBe(other);
      expect(collectPluginEngineSkillNames([skill])).toContain('project-flow-alias');
      expect(formatPluginEngineAgentSkills([skill]).skills.map((entry) => entry.name)).toEqual(['project-flow']);
      expect(formatPluginEngineSkillList([skill])).not.toContain('project-flow-alias');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

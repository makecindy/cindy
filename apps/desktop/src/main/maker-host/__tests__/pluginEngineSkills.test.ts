import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { withHostSuppressedSkillPaths } from '../capability-routing';
import { createPluginEngineSkillLister } from '../pluginEngineSkills';

// Review (#12294, Codex P2)：插件引擎首轮 Skill 清单此前经 Pi 的同步目录扫描在 Main 上执行，大或慢的 Skill 目录会
// 阻塞其他任务。生产入口 installPluginEngines → AcpAgent 调用的 listSessionSkills 即本函数。覆盖缺口：目录发现必须走
// 隔离的扫描进程，并保留 Cindy 管理/插件 Skill 与用户启用开关。最小失败输入：一个托管 Skill、两个扫描到的 Skill
// （其一被用户停用、其一被引擎标为未启用）。unit tier。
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
    // `scope` feeds the `/` menu's Skill details (Review #12732): managed Skills are for every task,
    // and `managed: true` keeps them prioritized ahead of scanned folders in the ACP briefing.
    expect(await list({ workingDir: '/repo' })).toEqual([
      { name: 'pr', description: 'Carry a PR', path: '/managed/pr/SKILL.md', scope: 'user', managed: true },
      { name: 'review', description: 'Review code', path: '/skills/review/SKILL.md', scope: 'user' },
      { name: 'deploy', path: '/repo/.agents/skills/deploy/SKILL.md', scope: 'repo' },
    ]);
    expect(scanCustomizations).toHaveBeenCalledWith('pi', { workingDirs: ['/repo'], kinds: ['skill'] });
    // A new task's `/` menu before it has a folder: only the shared Skills.
    await list({});
    expect(scanCustomizations).toHaveBeenLastCalledWith('pi', { workingDirs: [], kinds: ['skill'] });
  });

  // Regression: ACP plugin engines receive their Skill briefing and `/` menu via
  // createPluginEngineSkillLister; a symlinked ~/.agents/skills/cua-driver must
  // be dropped, as must an independent project copy reported by the scanner.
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

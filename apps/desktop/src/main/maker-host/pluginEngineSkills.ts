/**
 * The Skills a plugin-engine task is told about before its first message (docs/plans/acp-plugin-bridge.md
 * 「插件与 Skill 告知」): the same scope as the built-in Pi engine — Cindy-managed and approved plugin
 * Skills, Pi's discovery directories for the task folder, and the user's enable switches.
 *
 * Directory discovery runs in the isolated, time-limited scan process (`scanLocalCustomizations`), never
 * as a synchronous scan on Main, so a large or slow Skill folder cannot block other tasks while a plugin
 * engine starts.
 */

import path from 'node:path';
import { filterDisabledSkillEntries, type ListCustomizationsOptions, type ListCustomizationsResult, type PluginEngineBriefingSkill } from '@cindy/maker-core';
import { DESKTOP_DRIVER_SKILL_NAME } from './capability-routing.js';

export interface PluginEngineSkillPorts {
  listManagedSkills(): Promise<ReadonlyArray<{ name: string; description?: string; path?: string }>>;
  scanCustomizations(engine: 'pi', options: ListCustomizationsOptions): Promise<ListCustomizationsResult>;
  readDisabledSkillPaths(): readonly string[] | Promise<readonly string[]>;
}

/**
 * Also the list a plugin-engine task's `/` menu shows (`AcpAgent.listAgentSkills`), so the menu offers what
 * the engine expands. Without a folder (a new task with no project yet) only the shared Skills are listed.
 */
export function createPluginEngineSkillLister(ports: PluginEngineSkillPorts) {
  return async ({ workingDir }: { workingDir?: string }): Promise<PluginEngineBriefingSkill[]> => {
    const [managed, scanned] = await Promise.all([
      ports.listManagedSkills(),
      ports.scanCustomizations('pi', { workingDirs: workingDir ? [workingDir] : [], kinds: ['skill'] }),
    ]);
    // Project copies need not share the physical identity of the driver's global Skill.
    const discovered = scanned.items
      .filter((item) => item.kind === 'skill' && item.enabled !== false
        && item.name !== DESKTOP_DRIVER_SKILL_NAME && path.basename(item.absolutePath) !== DESKTOP_DRIVER_SKILL_NAME)
      .map((item) => ({
        name: item.name,
        description: item.description,
        path: item.mdPath ?? path.join(item.absolutePath, 'SKILL.md'),
        scope: item.scope === 'repo' ? 'repo' as const : 'user' as const,
        managed: false,
      }));
    const skills = await filterDisabledSkillEntries(
      [...managed.map((skill) => ({ ...skill, scope: 'user' as const, managed: true })), ...discovered],
      await ports.readDisabledSkillPaths(),
    );
    return skills.map((skill) => ({
      name: skill.name,
      ...(skill.description ? { description: skill.description } : {}),
      ...(skill.path ? { path: skill.path } : {}),
      scope: skill.scope,
      ...(skill.managed ? { managed: true } : {}),
    }));
  };
}

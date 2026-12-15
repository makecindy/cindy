import path from 'node:path';
import { filterDisabledSkillEntries, type ListCustomizationsOptions, type ListCustomizationsResult, type PluginEngineBriefingSkill } from '@cindy/maker-core';
import { DESKTOP_DRIVER_SKILL_NAME } from './capability-routing.js';

export interface PluginEngineSkillPorts {
  listManagedSkills(): Promise<ReadonlyArray<{ name: string; description?: string; path?: string }>>;
  scanCustomizations(engine: 'pi', options: ListCustomizationsOptions): Promise<ListCustomizationsResult>;
  readDisabledSkillPaths(): readonly string[] | Promise<readonly string[]>;
  getSuppressedSkillPaths?(discoveredPaths: readonly string[]): readonly string[] | Promise<readonly string[]>;
}

export function createPluginEngineSkillLister(ports: PluginEngineSkillPorts) {
  return async ({ workingDir }: { workingDir?: string }): Promise<PluginEngineBriefingSkill[]> => {
    const [managed, scanned] = await Promise.all([
      ports.listManagedSkills(),
      ports.scanCustomizations('pi', { workingDirs: workingDir ? [workingDir] : [], kinds: ['skill'] }),
    ]);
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
    const candidates = [...managed.map((skill) => ({ ...skill, scope: 'user' as const, managed: true })), ...discovered];
    const skills = await filterDisabledSkillEntries(candidates, [
      ...await ports.readDisabledSkillPaths(),
      ...await ports.getSuppressedSkillPaths?.(candidates.flatMap(skill => skill.path ? [skill.path] : [])) ?? [],
    ]);
    return skills.map((skill) => ({
      name: skill.name,
      ...(skill.description ? { description: skill.description } : {}),
      ...(skill.path ? { path: skill.path } : {}),
      scope: skill.scope,
      ...(skill.managed ? { managed: true } : {}),
    }));
  };
}

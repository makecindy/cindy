import path from 'node:path';
import {
  canonicalSkillPathAsync,
  filterDisabledSkillEntries,
  type ListCustomizationsOptions,
  type ListCustomizationsResult,
  type PluginEngineBriefingSkill,
} from '@cindy/maker-core';
import { CINDY_BUILT_IN_SKILL_NAMES } from '../../shared/cindyBuiltInSkills.js';
import { DESKTOP_DRIVER_SKILL_NAME } from './capability-routing.js';

export interface PluginEngineSkillPorts {
  listManagedSkills(): Promise<ReadonlyArray<{ name: string; description?: string; path?: string }>>;
  scanCustomizations(engine: 'pi', options: ListCustomizationsOptions): Promise<ListCustomizationsResult>;
  readDisabledSkillPaths(): readonly string[] | Promise<readonly string[]>;
}

const BUILT_IN_SKILL_NAMES = new Set<string>(CINDY_BUILT_IN_SKILL_NAMES);

function pluginEngineSkillPriority(skill: { managed?: boolean; scope?: 'user' | 'repo' }): number {
  if (skill.managed) return 2;
  if (skill.scope === 'repo') return 1;
  return 0;
}

export function createPluginEngineSkillLister(ports: PluginEngineSkillPorts) {
  return async ({ workingDir, disabledSkillPaths }: { workingDir?: string; disabledSkillPaths?: readonly string[] }): Promise<PluginEngineBriefingSkill[]> => {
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
        builtin: false,
      }));
    const skills = await filterDisabledSkillEntries(
      [...managed.map((skill) => ({
        ...skill,
        scope: 'user' as const,
        managed: true,
        ...(BUILT_IN_SKILL_NAMES.has(skill.name) ? { builtin: true } : {}),
      })), ...discovered],
      disabledSkillPaths ?? await ports.readDisabledSkillPaths(),
    );
    const identities = await Promise.all(
      skills.map((skill) => {
        const rawPath = skill.path?.trim();
        return rawPath ? canonicalSkillPathAsync(rawPath) : Promise.resolve(null);
      }),
    );
    const deduped: Array<typeof skills[number] & { aliases?: string[] }> = [];
    const slotByIdentity = new Map<string, number>();
    for (let i = 0; i < skills.length; i += 1) {
      const skill = skills[i]!;
      const identity = identities[i];
      if (!identity) {
        deduped.push(skill);
        continue;
      }
      const existingIndex = slotByIdentity.get(identity);
      if (existingIndex === undefined) {
        slotByIdentity.set(identity, deduped.length);
        deduped.push(skill);
        continue;
      }
      const existing = deduped[existingIndex]!;
      const replace = pluginEngineSkillPriority(skill) > pluginEngineSkillPriority(existing);
      const winner = replace ? skill : existing;
      const loser = replace ? existing : skill;
      const aliases = [...(existing.aliases ?? []), loser.name]
        .filter((name, index, all) => name.toLowerCase() !== winner.name.toLowerCase()
          && all.findIndex((other) => other.toLowerCase() === name.toLowerCase()) === index);
      deduped[existingIndex] = { ...winner, ...(aliases.length ? { aliases } : { aliases: undefined }) };

    }
    return deduped.map((skill) => ({
      name: skill.name,
      ...(skill.aliases?.length ? { aliases: skill.aliases } : {}),
      ...(skill.description ? { description: skill.description } : {}),
      ...(skill.path ? { path: skill.path } : {}),
      scope: skill.scope,
      ...(skill.managed ? { managed: true } : {}),
      ...(skill.builtin ? { builtin: true } : {}),
    }));
  };
}

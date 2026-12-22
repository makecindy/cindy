import {
  CINDY_LEARN_NAME,
  CINDY_SKILL_CREATOR_NAME,
  CINDY_PLUGIN_CREATOR_NAME,
  CINDY_THEME_CREATOR_NAME,
  isCindyBuiltInSkillMetadata,
} from '../../../../shared/cindyBuiltInSkills';

export const SKILL_CREATOR_DESCRIPTION_KEY = 'skillhub.builtIn.skillCreator.description' as const;
export const LEARN_DESCRIPTION_KEY = 'skillhub.builtIn.learn.description' as const;
export const PLUGIN_CREATOR_DESCRIPTION_KEY = 'skillhub.builtIn.pluginCreator.description' as const;
export const THEME_CREATOR_DESCRIPTION_KEY = 'skillhub.builtIn.themeCreator.description' as const;

const BUILT_IN_SKILL_ORDER = new Map([
  [CINDY_SKILL_CREATOR_NAME, 0],
  [CINDY_LEARN_NAME, 1],
  [CINDY_PLUGIN_CREATOR_NAME, 2],
  [CINDY_THEME_CREATOR_NAME, 3],
]);

export function builtInSkillDescriptionKey(
  skill: {
    builtIn?: boolean;
    name: string;
    description?: string;
    scope?: string;
  },
): typeof SKILL_CREATOR_DESCRIPTION_KEY | typeof LEARN_DESCRIPTION_KEY | typeof PLUGIN_CREATOR_DESCRIPTION_KEY | typeof THEME_CREATOR_DESCRIPTION_KEY | undefined {
  if (!isCindyBuiltInSkillMetadata(skill)) return undefined;
  if (skill.name === CINDY_SKILL_CREATOR_NAME) return SKILL_CREATOR_DESCRIPTION_KEY;
  if (skill.name === CINDY_LEARN_NAME) return LEARN_DESCRIPTION_KEY;
  if (skill.name === CINDY_PLUGIN_CREATOR_NAME) return PLUGIN_CREATOR_DESCRIPTION_KEY;
  if (skill.name === CINDY_THEME_CREATOR_NAME) return THEME_CREATOR_DESCRIPTION_KEY;
  return undefined;
}

export function prioritizeCindyBuiltInSkills<Skill extends {
  builtIn?: boolean;
  name: string;
  description?: string;
  scope?: string;
}>(skills: ReadonlyArray<Skill>): Skill[] {
  return skills
    .map((skill, index) => ({ skill, index }))
    .sort((left, right) => {
      const leftPriority = isCindyBuiltInSkillMetadata(left.skill)
        ? BUILT_IN_SKILL_ORDER.get(left.skill.name) ?? BUILT_IN_SKILL_ORDER.size
        : Number.POSITIVE_INFINITY;
      const rightPriority = isCindyBuiltInSkillMetadata(right.skill)
        ? BUILT_IN_SKILL_ORDER.get(right.skill.name) ?? BUILT_IN_SKILL_ORDER.size
        : Number.POSITIVE_INFINITY;
      if (leftPriority !== rightPriority) return leftPriority < rightPriority ? -1 : 1;
      return left.index - right.index;
    })
    .map(({ skill }) => skill);
}

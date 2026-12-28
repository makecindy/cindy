import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { refreshOnceAfter } from '../hooks/useSkillhub';

export function setSkillsEnabled(
  skills: readonly SkillhubSkill[],
  enabled: boolean,
): Promise<{ changed: SkillhubSkill[]; failed: SkillhubSkill[] }> {
  const owner = getDataOwnerGeneration();
  return refreshOnceAfter(async () => {
    const changed: SkillhubSkill[] = [];
    const failed: SkillhubSkill[] = [];
    for (const skill of skills) {
      if (!isDataOwnerGenerationCurrent(owner)) break;
      try {
        await window.electronAPI.skillhub.setEnabled({ absolutePath: skill.absolutePath, skillId: skill.id, enabled });
        changed.push(skill);
      } catch {
        failed.push(skill);
      }
    }
    return { changed, failed };
  });
}

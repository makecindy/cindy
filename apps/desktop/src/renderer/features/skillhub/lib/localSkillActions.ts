import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { refresh } from '../hooks/useSkillhub';
import { keepIdleSkills } from './idleSkillReminder';
import { showUninstallCleanup } from './uninstallCleanupNotifications';

type LocalSkill = Pick<SkillhubSkill, 'absolutePath' | 'id'>;
export type LocalSkillUninstallOutcome = 'cancelled' | 'failed' | 'removed' | 'cleanup-pending';

export async function setLocalSkillEnabled(skill: LocalSkill, enabled: boolean): Promise<SkillhubSkill[]> {
  await window.electronAPI.skillhub.setEnabled({ absolutePath: skill.absolutePath, skillId: skill.id, enabled });
  if (enabled) keepIdleSkills(getDataOwnerGeneration().dataOwnerId, [skill.absolutePath]);
  return refresh();
}

export async function uninstallLocalSkill(
  skill: LocalSkill & Pick<SkillhubSkill, 'name'>,
  onRemoved?: (cleanupPending: boolean) => void,
): Promise<LocalSkillUninstallOutcome> {
  const result = await window.electronAPI.skillhub.uninstall(skill.absolutePath, skill.id);
  if (!result.success) return result.errorCode === 'CANCELLED' ? 'cancelled' : 'failed';
  const cleanupPending = Boolean(result.cleanupToken);
  if (result.cleanupToken) showUninstallCleanup(result.cleanupToken, skill.name, refresh);
  onRemoved?.(cleanupPending);
  await refresh();
  return cleanupPending ? 'cleanup-pending' : 'removed';
}

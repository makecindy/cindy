import { useCallback, useEffect, useMemo, useState } from 'react';
import { useAuth } from '@/contexts/AuthContext';
import type { IdleSkillsResult } from '../../../../shared/idleSkills';
import { dismissIdleSkills, readIdleReminder, remindableIdleSkills } from '../lib/idleSkillReminder';
import { useSkillhub } from './useSkillhub';

export interface IdleSkillEntry {
  skill: SkillhubSkill;
  lastUsedAt: number | null;
}

export function useIdleSkills(active: boolean) {
  const { dataOwnerId } = useAuth();
  const { skills, bootstrapped, loading, error } = useSkillhub();
  const [found, setFound] = useState<{ ownerId: string | null; result: IdleSkillsResult } | null>(null);
  const [refreshCount, setRefreshCount] = useState(0);
  const [reminderRevision, setReminderRevision] = useState(0);
  const enabled = active && bootstrapped && !loading && !error && skills.length > 0;

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void window.electronAPI.skillhub.getIdleSkills()
      .then((result) => {
        if (cancelled || result.status === 'pending') return;
        setFound({ ownerId: dataOwnerId, result });
      })
      .catch(() => {
        if (!cancelled) setFound(null);
      });
    return () => { cancelled = true; };
  }, [dataOwnerId, enabled, refreshCount, skills]);

  useEffect(() => {
    if (!active) return;
    return window.electronAPI.skillhub.onUsageAnalyticsRefreshed(() => setRefreshCount((count) => count + 1));
  }, [active]);

  const entries = useMemo((): IdleSkillEntry[] => {
    if (!found || found.ownerId !== dataOwnerId) return [];
    const byId = new Map(skills.map((skill) => [skill.id, skill]));
    return remindableIdleSkills(found.result.skills, readIdleReminder(dataOwnerId))
      .flatMap(({ id, absolutePath, lastUsedAt }) => {
        const skill = byId.get(id);
        return skill?.absolutePath === absolutePath && skill.cindyEnabled !== false ? [{ skill, lastUsedAt }] : [];
      })
      .sort((a, b) => (a.lastUsedAt ?? 0) - (b.lastUsedAt ?? 0) || a.skill.name.localeCompare(b.skill.name));
  }, [dataOwnerId, found, reminderRevision, skills]);

  const dismiss = useCallback(() => {
    dismissIdleSkills(dataOwnerId, entries.map(({ skill }) => skill.absolutePath));
    setReminderRevision((revision) => revision + 1);
  }, [dataOwnerId, entries]);

  return { entries, windowDays: found?.result.windowDays ?? 0, dismiss };
}

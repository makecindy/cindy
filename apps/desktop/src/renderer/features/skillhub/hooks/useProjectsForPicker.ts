import { useMemo } from 'react';
import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';

import { useCCSessions } from '@/hooks/useCCSessions';
import { groupSkillhubSessions } from '../lib/groupSkillhubSessions';
import { useProvisionalDraftProjectTaskId } from '@/features/cc-agent/hooks/useProvisionalDraftProjectTaskId';
import { useSkillhubTarget } from '../SkillhubTargetContext';

export interface PickerProject {
  projectRoot: string;
  displayName: string;
}

export function useProjectsForPicker(): { projects: PickerProject[]; loading: boolean } {
  const target = useSkillhubTarget();
  const { sessions, isLoading } = useCCSessions();
  const provisionalDraftTaskId = useProvisionalDraftProjectTaskId();
  const localPlatform = window.electronAPI?.platform ?? '';

  const projects = useMemo<PickerProject[]>(() => {
    if (isLoading) return [];
    const { projects: grouped } = groupSkillhubSessions(sessions, { provisionalDraftTaskId, localPlatform });
    return grouped.map((p) => ({
      projectRoot: p.workingDir,
      displayName: p.displayName,
    }));
  }, [sessions, isLoading, provisionalDraftTaskId, localPlatform]);

  const source = target ? target.projects : projects;
  const pickable = useMemo(() => source.filter((p) => !isTeammateProjectPath(p.projectRoot)), [source]);
  return { projects: pickable, loading: target ? !target.state.bootstrapped : isLoading };
}

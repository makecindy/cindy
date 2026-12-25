import { useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { teammateFolderName, teammateFolderOfProjectPath } from '@cindy/maker-shared/teammate-project';
import { useBotProfiles } from '@/features/bots/botStore';
import { useProjectAliases } from '@/features/cc-agent/hooks/useProjectAliases';
import { normalizeProjectAliases } from '@/features/cc-agent/lib/projectGrouping';
import { projectKeyComparisonKey } from '../../../../shared/projectKeys';

function lastPathSegment(input: string): string {
  return input.split(/[\\/]/).filter(Boolean).pop() ?? input;
}

export function useProjectLabel(): (workingDir: string) => string {
  const { t } = useTranslation();
  const bots = useBotProfiles();
  const { aliases } = useProjectAliases();
  const localPlatform = typeof window !== 'undefined' ? window.electronAPI?.platform ?? '' : '';
  const aliasesByComparison = useMemo(
    () => normalizeProjectAliases(aliases, localPlatform),
    [aliases, localPlatform],
  );
  return useCallback((workingDir: string) => {
    const folder = teammateFolderOfProjectPath(workingDir);
    const bot = folder ? bots.find((candidate) => teammateFolderName(candidate.id) === folder) : undefined;
    if (bot) return t('scheduler.list.section.teammate', { name: bot.name });
    const key = projectKeyComparisonKey(`local:${workingDir}`, localPlatform);
    return (key && aliasesByComparison.get(key)) || lastPathSegment(workingDir);
  }, [aliasesByComparison, bots, localPlatform, t]);
}

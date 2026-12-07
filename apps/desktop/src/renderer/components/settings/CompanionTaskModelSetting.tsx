import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';

import { ModelSelector } from '@/components/new-chat/ModelSelector';
import { Button } from '@/components/ui/button';
import { SettingsCard, SettingsRow } from '@/components/ui/settings-rows';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useModelPickerAgents } from '@/hooks/useAvailableAgents';
import { usePluginEngines } from '@/hooks/usePluginEngines';
import { toast } from '@/lib/toast';
import { companionTaskEffortSchema, type CompanionTaskModel } from '../../../shared/companionTaskModelSettings';
import { isPluginEngineEffort } from '../../../shared/pluginEngines';
import { modelGroupsSettings } from './ModelGroupsSection.settings-search';

const NO_BUILTIN_ENGINES = [] as const;

export function CompanionTaskModelSetting() {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  return <CompanionTaskModelSettingForOwner key={`${owner.dataOwnerId}:${owner.generation}`} owner={owner} />;
}

function CompanionTaskModelSettingForOwner({ owner }: { owner: DataOwnerGeneration }) {
  const { t } = useTranslation();
  const [route, setRoute] = useState<CompanionTaskModel | null>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [pending, setPending] = useState(false);
  const saving = useRef(false);
  const mounted = useRef(false);
  const engines = usePluginEngines(route !== undefined);
  // A saved default is for future tasks, not a live Harness that needs to stay in the list.
  const builtinEngines = useModelPickerAgents(undefined, undefined, route !== undefined) ?? NO_BUILTIN_ENGINES;
  const entry = modelGroupsSettings.companionTaskModel;
  const title = t(entry.titleKey);
  useEffect(() => {
    mounted.current = true;
    void window.electronAPI?.maker?.companionTaskModelGet?.().then(value => {
      if (mounted.current && isDataOwnerGenerationCurrent(owner)) setRoute(value);
    }).catch(() => {
      if (mounted.current && isDataOwnerGenerationCurrent(owner)) setLoadFailed(true);
    });
    return () => { mounted.current = false; };
  }, [owner]);

  const save = async (next: CompanionTaskModel | null, recover?: true) => {
    if (saving.current) return false;
    saving.current = true;
    setPending(true);
    try {
      const saved = await window.electronAPI.maker.companionTaskModelSet(next, {
        dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation,
      }, recover);
      if (!mounted.current || !isDataOwnerGenerationCurrent(owner)) return false;
      setRoute(saved);
      setLoadFailed(false);
      return true;
    } catch {
      if (mounted.current && isDataOwnerGenerationCurrent(owner)) toast.error(t('modelGroups.companionTaskModel.saveFailed'));
      return false;
    } finally {
      saving.current = false;
      if (mounted.current && isDataOwnerGenerationCurrent(owner)) setPending(false);
    }
  };

  const vendor = route?.agentKind;
  const isPlugin = route?.agentKind === 'acp';
  const follow = t('modelGroups.companionTaskModel.followChat');
  return (
    <SettingsCard id={modelGroupsSettings.companionTaskModel.targetId} className="mt-3">
      <SettingsRow wrap title={title} hint={t(loadFailed ? 'modelGroups.companionTaskModel.loadFailed' : entry.descriptionKey)} trailing={loadFailed ? (
        <Button
          variant="secondary"
          size="sm"
          disabled={pending}
          data-settings-search-action="Back up the unreadable local task model preference and restore chat inheritance"
          onClick={() => { void save(null, true); }}
        >
          {t('modelGroups.companionTaskModel.recover')}
        </Button>
      ) : (
        <ModelSelector
          purpose="task-config"
          localOnlyReason="companion-task-on-this-computer"
          data-setting-id={entry.id}
          ariaContext={title}
          triggerVariant="field"
          popoverSide="bottom"
          disabled={route === undefined || pending}
          modelId={isPlugin ? '' : route?.model ?? ''}
          currentProviderId={isPlugin ? undefined : route?.providerId}
          vendorKey={vendor === 'claude-code' ? 'cc' : vendor === 'acp' ? undefined : vendor}
          effort={route?.effort ?? ''}
          checkSavedSource
          fastModeConfigurable={false}
          unifiedAgents={builtinEngines}
          onModelChange={() => false}
          onEffortChange={effort => {
            const parsed = companionTaskEffortSchema.safeParse(effort || undefined);
            return route && parsed.success ? save({ ...route, effort: parsed.data }) : false;
          }}
          onUnifiedSelect={({ engine, modelId, providerId, effort }) => {
            const parsed = companionTaskEffortSchema.safeParse(effort || undefined);
            return parsed.success && save({
              agentKind: engine === 'cc' ? 'claude-code' : engine, model: modelId, providerId, effort: parsed.data,
            });
          }}
          pluginEngines={{
            engines,
            active: isPlugin ? { providerId: route.providerId, modelId: route.model,
              effort: isPluginEngineEffort(route.effort) ? route.effort : undefined } : null,
            onSelect: ({ modelId, providerId, effort }) => save({ agentKind: 'acp', model: modelId, providerId, effort }),
          }}
          fallbackOption={{ label: follow, active: route === null, onSelect: () => route === null ? undefined : save(null) }}
        />
      )} />
    </SettingsCard>
  );
}

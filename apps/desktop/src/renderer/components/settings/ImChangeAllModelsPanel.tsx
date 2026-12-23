import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { SETTINGS_HINT, SettingsCard, SettingsField, SettingsRow } from '@/components/ui/settings-rows';
import { toast } from '@/lib/toast';
import { isImDefaultAgentKind } from '../../../shared/imDefaultSettings';
import type { HookPrefsPatch } from '../../../shared/hookControlIpc';
import { WorkspacePrefsEditor, type HookWorkspacePrefsState } from './HookWorkspacePrefsEditor';
import { useImExistingTasks } from './ImExistingTasksNote';
import { changeAllImModels, imDefaultChoice, readProjectsWithOwnModel, type ImBotTarget, type ImModelChoice } from './imChangeAllModels';

type Draft = Omit<ImModelChoice, 'agentKind'> & { agentKind: ImModelChoice['agentKind'] | null };

const EMPTY: Draft = {
  agentKind: null, model: '', effort: null, providerId: null, agentDeviceId: null, modelGroup: null,
};

export function ImChangeAllModelsPanel({ bots, botNames, onDone }: {
  bots: readonly ImBotTarget[];
  botNames: readonly string[];
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(EMPTY);
  const [projects, setProjects] = useState<number | null>(null);
  const [running, setRunning] = useState(false);
  const { tasks } = useImExistingTasks();

  useEffect(() => {
    let active = true;
    void readProjectsWithOwnModel(window.electronAPI)
      .then((rows) => { if (active) setProjects(rows.length); })
      .catch(() => {});
    void window.electronAPI.maker.imDefaultSettingsGet()
      .then((settings) => { if (active) setDraft((current) => (current.agentKind ? current : imDefaultChoice(settings) ?? current)); })
      .catch(() => {});
    return () => { active = false; };
  }, []);

  const route = useCallback((providerId?: string | null, agentDeviceId?: string | null, modelGroup?: string | null) => ({
    ...(providerId !== undefined ? { providerId } : {}),
    ...(agentDeviceId !== undefined ? { agentDeviceId } : {}),
    ...(modelGroup !== undefined ? { modelGroup } : {}),
  }), []);
  const applyPatch = useCallback(async (
    _alias: string, patch: HookPrefsPatch, providerId?: string | null, agentDeviceId?: string | null, modelGroup?: string | null,
  ) => {
    setDraft((current) => ({
      ...current,
      ...(isImDefaultAgentKind(patch.agentKind) ? { agentKind: patch.agentKind } : {}),
      ...(patch.model !== undefined ? { model: patch.model ?? '' } : {}),
      ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
      ...route(providerId, agentDeviceId, modelGroup),
    }));
    return true;
  }, [route]);

  const state = useMemo<HookWorkspacePrefsState>(() => ({
    prefsFor: (workspace) => ({
      workspace, agentKind: draft.agentKind, model: draft.model || null, effort: draft.effort, permissionMode: null,
    }),
    providerSourceFor: () => draft.providerId,
    agentDeviceFor: () => draft.agentDeviceId,
    modelGroupFor: () => draft.modelGroup,
    applyProviderSource: async (_alias, providerId, agentDeviceId, modelGroup) => {
      setDraft((current) => ({ ...current, ...route(providerId, agentDeviceId, modelGroup) }));
      return true;
    },
    editable: !running,
    pendingWs: null,
    hint: null,
    retry: null,
    imDefaults: null,
    reloadImDefaults: async () => {},
    applyPatch,
  }), [draft, running, route, applyPatch]);

  const run = async () => {
    const { agentKind } = draft;
    if (!agentKind || !draft.model || running) return;
    setRunning(true);
    try {
      const result = await changeAllImModels(window.electronAPI, { ...draft, agentKind }, bots, {
        defaults: t('settings.imBot.sections.defaults'),
        chat: t('settings.tina.chat.title'),
        tasks: t('settings.imBot.changeAll.tasks'),
      });
      const listed = (names: string[]) => names.join(t('bots.channels.handedOverSeparator'));
      if (result.unsupported.length > 0) {
        toast.warning(t('settings.imBot.changeAll.unsupported', { names: listed(result.unsupported) }));
      }
      if (result.failed.length > 0) {
        toast.error(t('settings.imBot.changeAll.partial', { names: listed(result.failed) }));
        return;
      }
      toast.success(t('settings.imBot.changeAll.done', { count: result.tasks }));
      onDone();
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="mt-6 flex min-w-0 flex-col gap-4">
      <SettingsCard>
        <SettingsField title={t('settings.imBot.changeAll.model')}>
          <WorkspacePrefsEditor alias={t('settings.imBot.changeAll.title')} state={state} modelOnly />
        </SettingsField>
        <SettingsRow title={t('settings.imBot.changeAll.bots')}
          value={botNames.join(t('bots.channels.handedOverSeparator')) || t('settings.imBot.changeAll.none')} />
        <SettingsRow title={t('settings.imBot.changeAll.projects')} hint={t('settings.imBot.changeAll.projectsHint')}
          value={projects === null ? undefined : t('settings.imBot.changeAll.projectsValue', { count: projects })} />
        <SettingsRow title={t('settings.imBot.changeAll.tasks')} hint={t('settings.imBot.changeAll.tasksHint')}
          value={t('settings.imBot.changeAll.tasksValue', { count: tasks.length })} />
      </SettingsCard>
      <p className={SETTINGS_HINT}>{t('settings.imBot.changeAll.unchanged')}</p>
      <Button
        data-settings-search-action="Change the model for every bot, project and existing task"
        variant="cta"
        size="md"
        type="button"
        className="w-fit"
        disabled={!draft.agentKind || !draft.model || running}
        loading={running}
        onClick={() => void run()}
      >
        {t('settings.imBot.changeAll.confirm')}
      </Button>
    </div>
  );
}

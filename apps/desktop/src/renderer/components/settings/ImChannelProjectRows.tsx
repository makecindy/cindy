import { ChevronRight } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { useProviders } from '@/hooks/useProviders';
import { Select } from '@/components/ui/select';
import { SettingsCard } from '@/components/ui/settings-rows';
import { toast } from '@/lib/toast';
import type { PersonalChannelState } from '../../../shared/botImConnection';
import type { HookWorkspacePrefs } from '../../../shared/hookControlIpc';
import type { ImDefaultSettingsChannel } from '../../../shared/imDefaultSettings';
import { PLUGIN_ENGINE_DEFAULT_MODEL } from '../../../shared/pluginEngines';
import { useImBotNav } from './ImBotPageParts';
import { ImBotDefaultsField, ImDefaultSettingsSection } from './ImDefaultSettingsSection';
import { ImExistingTasksNote, useImExistingTasks } from './ImExistingTasksNote';

import { imBotSettings } from './ImBotSection.settings-search';

type Channel = PersonalChannelState['channel'];
const DIALOGUE = '__dialogue__';

function channelApi() {
  const api = (window as { electronAPI?: Partial<Window['electronAPI']> }).electronAPI?.botImConnection;
  return api && typeof api.getPersonalChannel === 'function' && typeof api.setPersonalChannelProject === 'function'
    ? api
    : null;
}

export function usePersonalChannelProject(channel: Channel) {
  const [state, setState] = useState<PersonalChannelState | null>(null);
  const [pending, setPending] = useState(false);
  const [supported] = useState(() => channelApi() !== null);

  useEffect(() => {
    const api = channelApi();
    if (!api) return;
    let cancelled = false;
    const off = api.onPersonalChannelChanged?.((next) => {
      if (!cancelled && next.channel === channel) setState(next);
    });
    void api.getPersonalChannel!({ channel }).then((next) => { if (!cancelled) setState(next); }).catch(() => {});
    return () => { cancelled = true; off?.(); };
  }, [channel]);

  const refresh = useCallback(() => {
    void channelApi()?.getPersonalChannel?.({ channel }).then(setState).catch(() => {});
  }, [channel]);

  const change = useCallback(async (projectDir: string | null): Promise<boolean> => {
    const api = channelApi();
    if (!api || pending) return false;
    setPending(true);
    try {
      setState(await api.setPersonalChannelProject!({ channel, projectDir }));
      return true;
    } catch {
      return false;
    } finally {
      setPending(false);
    }
  }, [channel, pending]);

  const project = state?.projectDir ? state.projects.find((item) => item.dir === state.projectDir) ?? null : null;
  return { supported, state, project, pending, change, refresh };
}

function FollowProjectField({ label, value, onOpen, settingId }: {
  label: string;
  value: string;
  onOpen: () => void;
  settingId?: string;
}) {
  return (
    <ImBotDefaultsField label={label}>
      <button
        type="button"
        data-setting-id={settingId}
        data-settings-search-action="Open Projects and models to change this project's model or permissions"
        onClick={onOpen}
        className="flex h-10 w-full min-w-0 items-center gap-1 overflow-hidden rounded-full border border-[var(--border-default)] bg-[var(--settings-input-bg)] px-3 text-left text-13 text-[var(--text-primary)] outline-none transition-colors duration-[var(--motion-fast)] hover:bg-[var(--surface-hover-soft)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
      >
        <span className="min-w-0 flex-1 truncate">{value}</span>
        <ChevronRight size={14} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />
      </button>
    </ImBotDefaultsField>
  );
}

export function ImBotDefaultsCard({ channel, appName, settingId }: {
  channel: Channel & ImDefaultSettingsChannel;
  appName: string;
  settingId?: string;
}) {
  const { t, i18n } = useTranslation();
  const nav = useImBotNav();
  const { confirm } = useConfirmDialog();
  const { supported, state, project, pending, change, refresh } = usePersonalChannelProject(channel);
  const [projectPref, setProjectPref] = useState<HookWorkspacePrefs | null>(null);
  const { providers } = useProviders();
  const existingTasks = useImExistingTasks();

  useEffect(() => {
    if (!project) {
      setProjectPref(null);
      return;
    }
    const api = (window as { electronAPI?: Partial<Window['electronAPI']> }).electronAPI?.hookControl;
    if (!api || typeof api.getSharedProjectPrefs !== 'function') return;
    let cancelled = false;
    const load = () => {
      void api.getSharedProjectPrefs!()
        .then(({ prefs }) => {
          if (cancelled) return;
          setProjectPref(prefs.prefs.find((row) => row.workspace === project.name) ?? null);
        })
        .catch(() => {});
    };
    load();
    const off = api.onSharedProjectPrefsChanged?.((prefs) => {
      if (cancelled) return;
      setProjectPref(prefs.prefs.find((row) => row.workspace === project.name) ?? null);
      refresh();
    });
    return () => { cancelled = true; off?.(); };
  }, [project, refresh]);

  const label = t('settings.imBot.rows.project');
  const options = state
    ? [
        { value: DIALOGUE, label: t('settings.imBot.rows.projectDialogue') },
        ...state.projects.map((item) => ({ value: item.dir, label: item.name })),
        ...(state.projectDir && !project
          ? [{ value: state.projectDir, label: t('settings.imBot.rows.projectMissing'), disabled: true }]
          : []),
      ]
    : [];

  const select = async (value: string) => {
    if (!state) return;
    const next = value === DIALOGUE ? null : value;
    if (next === state.projectDir) return;
    if (next) {
      const name = state.projects.find((item) => item.dir === next)?.name ?? next;
      let mode: string | null = null;
      try {
        const { prefs } = await window.electronAPI.hookControl.getSharedProjectPrefs();
        mode = prefs.prefs.find((row) => row.workspace === name)?.permissionMode ?? null;
      } catch { }
      if (!mode || mode === 'bypassPermissions') {
        const ok = await confirm({
          title: t('settings.imBot.rows.projectFullAccessTitle', { name }),
          description: t('settings.imBot.rows.projectFullAccessDescription', { name, app: appName }),
          confirmText: t('settings.imBot.rows.projectFullAccessConfirm'),
          cancelText: t('settings.imBot.rows.projectFullAccessCancel'),
        });
        if (!ok) return;
      }
    }
    if (!(await change(next))) toast.error(t('settings.imBot.rows.projectUpdateFailed'));
  };

  const permissionLabel = (mode: string) => {
    const key = `newChat.permissionSelector.modes.${projectPref?.agentKind === 'codex' ? 'codex' : 'claude-code'}.${mode}.label`;
    return i18n.exists(key) ? t(key) : mode;
  };
  const modelName = (id: string) =>
    providers.flatMap((provider) => Object.values(provider.models ?? {}).flat()).find((model) => model?.id === id)?.name ?? id;
  const followedModel = state?.projectModel ?? projectPref?.model ?? null;
  const projectModel = !followedModel
    ? t('settings.imBot.rows.projectDefaultModel')
    : followedModel === PLUGIN_ENGINE_DEFAULT_MODEL ? t('newChat.pluginEngines.defaultModel') : modelName(followedModel);
  const projectPermission = permissionLabel(projectPref?.permissionMode || 'bypassPermissions');

  return (
    <SettingsCard>
      <div className="grid grid-cols-1 gap-x-3 gap-y-3 px-4 pb-3 pt-3.5 min-[520px]:grid-cols-[minmax(0,1fr)_minmax(0,1.55fr)_minmax(0,1.15fr)]">
        {supported && state ? (
          <ImBotDefaultsField label={label}>
            <Select data-setting-id={settingId ?? imBotSettings[channel].id} data-settings-search-action="Choose which project new tasks from this bot go into" label={label} value={state.projectDir ?? DIALOGUE}
              options={options} width="full" disabled={pending} onValueChange={(value) => void select(value)} />
          </ImBotDefaultsField>
        ) : null}
        {project ? (
          <>
            <FollowProjectField settingId={settingId}
              label={t('settings.imBot.rows.followProjectField', { field: t('settings.imBot.rows.model') })}
              value={projectModel} onOpen={() => nav.openProjects({ alias: project.name, field: 'model' })} />
            <FollowProjectField settingId={settingId}
              label={t('settings.imBot.rows.followProjectField', { field: t('settings.imBot.rows.permission') })}
              value={projectPermission} onOpen={() => nav.openProjects({ alias: project.name, field: 'permission' })} />
          </>
        ) : (
          <ImDefaultSettingsSection channel={channel} variant="fields" />
        )}
      </div>
      <div className="flex flex-col gap-2 px-4 pb-3.5 text-12 leading-[1.5] text-[var(--text-secondary)]">
        <p>
          {project
            ? t('settings.imBot.rows.defaultsProjectHint', { name: project.name })
            : t('settings.imBot.rows.defaultsDialogueHint')}
        </p>
        <ImExistingTasksNote state={existingTasks}
          covers={(task) => task.personal && task.channel === channel && task.workspace === (project?.name ?? null)} />
      </div>
    </SettingsCard>
  );
}

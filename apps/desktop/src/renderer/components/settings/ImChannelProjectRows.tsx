/**
 * 个人机器人页的「新任务默认」(设置 → IM 机器人 → 某平台)：项目 / 模型 / 权限三格并排（2026-11-30 产品定稿，
 * 参照微信群插件的管理页；窄时竖排）。
 *
 * 规则不变（2026-11-30 产品决策：老的统一的项目设置留着，用户不设置就用项目里的模型）：
 *   - 选了项目：新任务放进这个侧栏项目，模型与权限跟随它在「项目与模型」里的那一行（官方机器人、插件、
 *     个人飞书群用的同一份）。两格显示「跟随项目」与它此刻的值，点开去「项目与模型」改。
 *   - 选「对话」：任务放在机器人自己的对话目录，模型与权限就地改（这个平台自己的设置）。
 *   - 某个群或私聊要用别的模型，在下面的「群聊和私聊」里单独改。
 * 项目那一行没设权限时按完全访问跑，换进这样的项目前先确认。旧 preload 没有接口时只显示模型与权限。
 */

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

  // 项目在「项目与模型」里换了模型时重读一次, 拿到它此刻解析出的模型。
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

/** 选了项目时「模型」「权限」两格：显示跟随的项目与它此刻的值，点开去「项目与模型」改。 */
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

/** 「新任务默认」卡：项目 / 模型 / 权限并排。 */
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
        // 选过的项目已不在侧栏: 显示出来让人看见并改掉, 任务此时落回对话目录。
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
      // 选的时候现读一次那个项目的权限档(没填 = 完全访问, 同插件与官方机器人)。
      let mode: string | null = null;
      try {
        const { prefs } = await window.electronAPI.hookControl.getSharedProjectPrefs();
        mode = prefs.prefs.find((row) => row.workspace === name)?.permissionMode ?? null;
      } catch { /* 读不到按最宽的档位提示 */ }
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
  // 模型显示名字(与旁边的模型选择器一致), 目录里找不到时退回模型 ID。
  const modelName = (id: string) =>
    providers.flatMap((provider) => Object.values(provider.models ?? {}).flat()).find((model) => model?.id === id)?.name ?? id;
  // 优先用主进程按「项目与模型」(含智能路由)此刻解析出的模型; 解析不出时退回那一行存的模型。
  const followedModel = state?.projectModel ?? projectPref?.model ?? null;
  const projectModel = !followedModel
    ? t('settings.imBot.rows.projectDefaultModel')
    : followedModel === PLUGIN_ENGINE_DEFAULT_MODEL ? t('newChat.pluginEngines.defaultModel') : modelName(followedModel);
  // 「项目与模型」那一行没填权限时按完全访问跑(同插件与官方机器人), 如实显示。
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
              value={projectModel} onOpen={nav.openProjects} />
            <FollowProjectField settingId={settingId}
              label={t('settings.imBot.rows.followProjectField', { field: t('settings.imBot.rows.permission') })}
              value={projectPermission} onOpen={nav.openProjects} />
          </>
        ) : (
          <ImDefaultSettingsSection channel={channel} variant="fields" />
        )}
      </div>
      <p className="px-4 pb-3.5 text-12 leading-[1.5] text-[var(--text-secondary)]">
        {project
          ? t('settings.imBot.rows.defaultsProjectHint', { name: project.name })
          : t('settings.imBot.rows.defaultsDialogueHint')}
      </p>
    </SettingsCard>
  );
}

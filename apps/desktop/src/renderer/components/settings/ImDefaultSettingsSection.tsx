/**
 * 单个 IM 渠道的新会话设置。
 *
 * 每个渠道保存自己的 Agent / 模型路由。现有 IM 会话不会因为这里保存而被
 * 静默改写；非 thread 渠道通过 `/new` 显式应用。
 */

import { useModelPickerAgents } from '@/hooks/useAvailableAgents';
import {
  connectedProvidersForAgent,
  getModel,
  isModelSelectableForNewRoute,
} from '@cindy/model-providers';
import { MessageSquare, AlertTriangle } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { ModelSelector } from '@/components/new-chat/ModelSelector';
import { previewModelGroup, useModelGroups } from '@/features/model-groups/modelGroupsClient';
import type { ModelGroupSelection } from '../../../shared/modelGroups';
import { useModelRouteDevices } from '@/hooks/useModelRouteDevices';
import { PermissionSelector } from '@/components/new-chat/PermissionSelector';
import { type ModelDescriptor, useAgentCapabilities } from '@/hooks/useAgentCapabilities';
import { useProviders } from '@/hooks/useProviders';
import { useDeviceProviders } from '@/hooks/useDeviceProviders';
import { deriveModelsFromProviders } from '@/lib/providerModels';
import { toast } from '@/lib/toast';
import type { Effort } from '@/lib/userPreferences.types';
import { cn } from '@/lib/utils';
import {
  activeImDefaultAgentSettings,
  IM_DEFAULT_EFFORT_OVERRIDES,
  IM_DEFAULT_PLUGIN_ENGINE_SETTINGS,
  IM_DEFAULT_SETTINGS,
  isUnconditionalTurnPolicyChannel,
  isImDefaultPermissionMode,
  type ImDefaultBuiltinAgentKind,
  type ImDefaultAgentKind,
  type ImDefaultEffort,
  type ImDefaultSettingsChannel,
  type ImDefaultSettingsPatch,
  type ImDefaultSettingsState,
  isImDefaultEffort,
} from '../../../shared/imDefaultSettings';
import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  isPluginEngineEffort,
} from '../../../shared/pluginEngines';
import type { PluginEngineSelection } from '@/lib/pluginEngineSelection';
import { DefaultOverrideControls } from './DefaultOverrideControls';
import { Button } from '@/components/ui/button';
import { buildAgentSettingsPatch, mergeSettingsPatch } from './imDefaultSettingsLogic';
import { useSettingsPluginEngines } from './useSettingsPluginEngines';

function vendorKeyFor(agentKind: ImDefaultAgentKind): 'cc' | 'codex' | 'pi' {
  return agentKind === 'codex' ? 'codex' : agentKind === 'pi' ? 'pi' : 'cc';
}

/** AgentSelect 的 vendor → IM 默认配置的 agentKind。 */
function agentKindOfVendor(vendor: string): ImDefaultBuiltinAgentKind {
  return vendor === 'cc' ? 'claude-code' : vendor === 'pi' ? 'pi' : 'codex';
}

export interface ImDefaultSettingsSummary {
  agentKind: ImDefaultAgentKind;
  model: string;
  providerId?: string | null;
  agentDeviceId?: string | null;
}

/** 机器人页「新任务默认」里一格：小标签 + 表单字段（与群设置的三格同形）。 */
export function ImBotDefaultsField({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="grid min-w-0 content-start gap-1.5">
      <span className="text-12 leading-[1.5] text-[var(--text-secondary)]">{label}</span>
      {children}
    </div>
  );
}

export function ImDefaultSettingsSection({
  channel,
  descriptionChannel = channel,
  embedded = false,
  variant = 'section',
  onSummaryChange,
}: {
  /** Omit to edit the global defaults used by official hook channels. */
  channel?: ImDefaultSettingsChannel;
  /**
   * 只换说明文案的键(不影响读写 scope)。
   *
   * 官方 hook 卡曾有一个 'officialHook' 变体(写 global scope), 已随「新对话配置」
   * 区块一并移除 —— 它与目录行的 agent/model/effort 是同一份配置的两个入口, 画成
   * 平级两套只会让人以为可以分别设。global scope 仍是目录行的兜底层, 只是不再有
   * UI 入口(与 X 卡今天一致)。
   */
  descriptionChannel?: ImDefaultSettingsChannel;
  embedded?: boolean;
  /**
   * section = 完整的「新对话配置」区块；fields = 机器人页「新任务默认」里的「模型」「权限」两格
   * （2026-11-30 主人定稿：项目 / 模型 / 权限并排，模型永远显示具体名字）；group-permission = 飞书
   * 「更多设置」里的「群里新建任务的权限」（原在「新对话配置」里）。
   */
  variant?: 'section' | 'fields' | 'group-permission';
  onSummaryChange?: (summary: ImDefaultSettingsSummary | null) => void;
}) {
  const { t } = useTranslation();
  const [settings, setSettings] = useState<ImDefaultSettingsState | null>(null);
  const [pending, setPending] = useState(false);
  const settingsRequestVersion = useRef(0);
  const activeRouteSettings = settings ? activeImDefaultAgentSettings(settings) : null;
  const isPluginEngineRoute = settings?.agentKind === 'acp' && !!activeRouteSettings?.providerId;
  const agentDeviceId = activeRouteSettings?.agentDeviceId ?? null;
  const builtinAgentDeviceId = isPluginEngineRoute ? null : agentDeviceId;
  const local = useProviders();
  const remote = useDeviceProviders(builtinAgentDeviceId ?? undefined);
  const providers = builtinAgentDeviceId ? remote.providers : local.providers;
  const cc = useAgentCapabilities('claude-code', builtinAgentDeviceId ?? undefined);
  const codex = useAgentCapabilities('codex', builtinAgentDeviceId ?? undefined);
  const pi = useAgentCapabilities('pi', builtinAgentDeviceId ?? undefined);
  const routeDevices = useModelRouteDevices({ controlledDeviceId: null, leadAgentDeviceId: builtinAgentDeviceId });
  const settingsPluginEngines = useSettingsPluginEngines(isPluginEngineRoute ? agentDeviceId : null);
  const { config: modelGroupsConfig } = useModelGroups();
  const lastUnifiedRef = useRef<ImDefaultSettingsPatch | null>(null);

  const pickerAgents = useModelPickerAgents(
    settings?.agentKind === 'acp' ? 'claude-code' : (settings?.agentKind ?? 'claude-code'),
    builtinAgentDeviceId,
  );

  useEffect(() => {
    let cancelled = false;
    const version = ++settingsRequestVersion.current;
    setSettings(null);
    setPending(false);
    void window.electronAPI.maker
      .imDefaultSettingsGet(channel)
      .then((state) => {
        if (!cancelled && version === settingsRequestVersion.current) setSettings(state);
      })
      .catch((err) => {
        if (!cancelled) {
          toast.error(err instanceof Error ? err.message : t('settings.imBot.defaults.loadFailed'));
        }
      });
    return () => {
      cancelled = true;
      if (version === settingsRequestVersion.current) settingsRequestVersion.current++;
    };
  }, [channel, t]);

  useEffect(() => {
    if (!settings) return;
    const active = activeImDefaultAgentSettings(settings);
    onSummaryChange?.({
      agentKind: settings.agentKind,
      model: active.model,
      ...(settings.agentKind === 'acp'
        ? { providerId: active.providerId, agentDeviceId: active.agentDeviceId ?? null }
        : {}),
    });
  }, [onSummaryChange, settings]);

  const modelsByAgent = useMemo<Record<ImDefaultBuiltinAgentKind, ModelDescriptor[]>>(() => {
    // 准入口径:IM 默认模型是「从零挑一个」的清单,停用的供应商/模型与能力模型
    // 不该可选 —— 否则 headless runner 派发时才降级换模型,用户无感(PR #744 review)。
    const fromProviders = {
      'claude-code': deriveModelsFromProviders(providers, 'claude-code', {
        admissionFiltered: true,
      }),
      codex: deriveModelsFromProviders(providers, 'codex', { admissionFiltered: true }),
      pi: deriveModelsFromProviders(providers, 'pi', { admissionFiltered: true }),
    };
    return {
      'claude-code': fromProviders['claude-code'].length
        ? fromProviders['claude-code']
        : (cc.capabilities?.availableModels ?? []),
      codex: fromProviders.codex.length
        ? fromProviders.codex
        : (codex.capabilities?.availableModels ?? []),
      pi: fromProviders.pi.length ? fromProviders.pi : (pi.capabilities?.availableModels ?? []),
    };
  }, [providers, cc.capabilities, codex.capabilities, pi.capabilities]);

  const resolveProviderId = useCallback(
    (agentKind: ImDefaultBuiltinAgentKind, modelId: string, providerId: string | null): string | null => {
      if (!providerId) return null;
      const provider = connectedProvidersForAgent(providers, agentKind).find(
        (p) => p.id === providerId,
      );
      if (!provider) return null;
      // 只看 id 是否存在不够(issue #882 第 3 点,2026-07 review 第 18 轮):该来源这份
      // 具体条目若是非聊天类型,不能落成 IM 渠道的显式默认来源,否则渠道发消息会打进
      // image/audio/embedding 端点。
      const catalogModel = getModel(provider, modelId, agentKind);
      return catalogModel &&
        isModelSelectableForNewRoute(catalogModel, { userProvider: provider.source === 'user' })
        ? providerId
        : null;
    },
    [providers],
  );

  const resolveEffort = useCallback(
    (agentKind: ImDefaultBuiltinAgentKind, modelId: string, requested: Effort): ImDefaultEffort => {
      const model = modelsByAgent[agentKind].find((m) => m.id === modelId);
      const requestedEffort = toImDefaultEffort(requested);
      if (!model || model.efforts.length === 0) {
        return requestedEffort ?? IM_DEFAULT_SETTINGS.agents[agentKind].effort;
      }
      if (requestedEffort && model.efforts.includes(requestedEffort)) return requestedEffort;
      const override = IM_DEFAULT_EFFORT_OVERRIDES[modelId];
      if (override && model.efforts.includes(override)) return override;
      const defaultEffort = toImDefaultEffort(model.defaultEffort);
      if (defaultEffort && model.efforts.includes(defaultEffort)) return defaultEffort;
      return toImDefaultEffort(model.efforts[0]) ?? IM_DEFAULT_SETTINGS.agents[agentKind].effort;
    },
    [modelsByAgent],
  );

  const persist = useCallback(
    async (patch: ImDefaultSettingsPatch) => {
      if (!settings || pending) return false;
      // A displayed automatic route may use a different engine than the stored empty default.
      if (patch.agents && !patch.agentKind) patch = { ...patch, agentKind: settings.agentKind };
      const previous = settings;
      const version = ++settingsRequestVersion.current;
      setPending(true);
      setSettings(mergeSettingsPatch(settings, patch));
      try {
        const next = await window.electronAPI.maker.imDefaultSettingsSet(patch, channel);
        if (version === settingsRequestVersion.current) setSettings(next);
        return true;
      } catch (err) {
        if (version !== settingsRequestVersion.current) return false;
        setSettings(previous);
        toast.error(err instanceof Error ? err.message : t('settings.imBot.defaults.saveFailed'));
        return false;
      } finally {
        if (version === settingsRequestVersion.current) setPending(false);
      }
    },
    [channel, pending, settings, t],
  );

  const reset = useCallback(async () => {
    if (pending) return;
    const version = ++settingsRequestVersion.current;
    setPending(true);
    try {
      const next = await window.electronAPI.maker.imDefaultSettingsReset(channel);
      if (version !== settingsRequestVersion.current) return;
      setSettings(next);
      toast.success(t('settings.defaults.restored'));
    } catch (err) {
      if (version !== settingsRequestVersion.current) return;
      toast.error(err instanceof Error ? err.message : t('settings.defaults.restoreFailed'));
    } finally {
      if (version === settingsRequestVersion.current) setPending(false);
    }
  }, [channel, pending, t]);

  const automaticMode =
    settings?.automaticModel ??
    (settings ? settings.agentKind !== 'acp' && !activeImDefaultAgentSettings(settings).model : false);
  useEffect(() => {
    if (!automaticMode || pending || local.loading) return;
    const version = ++settingsRequestVersion.current;
    void window.electronAPI.maker
      .imDefaultSettingsGet(channel)
      .then((next) => {
        if (version === settingsRequestVersion.current) setSettings(next);
      })
      .catch(() => {
        // Retain the last display snapshot; normal settings writes report their own errors.
      });
    return () => {
      if (version === settingsRequestVersion.current) settingsRequestVersion.current++;
    };
  }, [automaticMode, channel, local.loading, local.providers, pending]);

  if (!settings && variant === 'fields') {
    return (
      <>
        <ImBotDefaultsField label={t('settings.imBot.rows.model')}>
          <span className="flex min-h-8 items-center text-13 text-[var(--text-tertiary)]">{t('settings.imBot.defaults.loading')}</span>
        </ImBotDefaultsField>
        <ImBotDefaultsField label={t('settings.imBot.rows.permission')}>{null}</ImBotDefaultsField>
      </>
    );
  }

  if (!settings) {
    return (
      <div
        className={cn(
          'text-13 text-[var(--text-tertiary)]',
          embedded
            ? 'py-2'
            : 'rounded-xl border border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)] px-4 py-5',
        )}
      >
        {t('settings.imBot.defaults.loading')}
      </div>
    );
  }

  const activeSettings = activeImDefaultAgentSettings(settings);
  const automaticModel = settings.automaticModel ?? (settings.agentKind !== 'acp' && !activeSettings.model);
  // 按选中 Agent 的 capabilities 判断:未声明 / 声明了但 supported.supported !== true
  // 的 Agent(如 Pi / 插件引擎)无法在「无条件挂逐条权限确认」的渠道(个人微信)使用。
  const selectedAgentCaps =
    settings.agentKind === 'claude-code' ? cc : settings.agentKind === 'codex' ? codex : pi;
  const selectedAgentCapabilitiesReady =
    !selectedAgentCaps.loading &&
    selectedAgentCaps.error === null &&
    selectedAgentCaps.capabilities !== null;
  const selectedTurnPolicy = selectedAgentCaps.capabilities?.turnPermissionPolicy;
  const selectedAgentUnsupported =
    settings.agentKind === 'acp' ||
    (selectedAgentCapabilitiesReady && selectedTurnPolicy?.supported.supported !== true);
  const selectedPermissionModeUnsupported =
    settings.agentKind !== 'acp' &&
    selectedAgentCapabilitiesReady &&
    selectedTurnPolicy?.supported.supported === true &&
    selectedTurnPolicy.unsupportedPermissionModes.includes(settings.permissionMode);
  // 渠道默认权限模式若是换 Agent 后仍不兼容的档位(Claude Code / Codex 的
  // unsupportedPermissionModes 并集:bypassPermissions / acceptEdits),仅换 Agent
  // 会在新会话(/new)上再次命中权限模式错误,警告需附加 /permission 提示。
  const modeUnsupportedAfterSwitch =
    settings.permissionMode === 'bypassPermissions' || settings.permissionMode === 'acceptEdits';
  const turnPolicyWarning =
    channel !== undefined && isUnconditionalTurnPolicyChannel(channel)
      ? selectedAgentUnsupported
        ? 'agent'
        : selectedPermissionModeUnsupported
          ? 'mode'
          : null
      : null;

  const changeModel = (
    model: string,
    providerId: string | null = activeSettings.providerId,
    reconciledEffort?: Effort,
  ) => {
    if (settings.agentKind === 'acp') {
      return persist({
        ...(settings.modelGroup ? { modelGroup: null } : {}),
        ...buildAgentSettingsPatch('acp', {
          ...activeSettings,
          model,
          providerId,
          effort: isImDefaultEffort(reconciledEffort) ? reconciledEffort : activeSettings.effort,
        }),
      });
    }
    const nextProviderId = builtinAgentDeviceId
      ? providerId
      : resolveProviderId(settings.agentKind, model, providerId);
    const effort = isImDefaultEffort(reconciledEffort)
      ? reconciledEffort
      : resolveEffort(settings.agentKind, model, activeSettings.effort);
    return persist({
      ...(settings.modelGroup ? { modelGroup: null } : {}),
      ...buildAgentSettingsPatch(settings.agentKind, {
        ...settings.agents[settings.agentKind],
        model,
        providerId: nextProviderId,
        effort,
      }),
    });
  };

  const changeEffort = (effort: Effort) => {
    if (!isImDefaultEffort(effort) || effort === activeSettings.effort) return;
    if (settings.agentKind === 'acp') {
      return persist(
        buildAgentSettingsPatch('acp', {
          ...activeSettings,
          effort,
        }),
      );
    }
    return persist(
      buildAgentSettingsPatch(settings.agentKind, {
        ...settings.agents[settings.agentKind],
        effort,
      }),
    );
  };

  const selectModelGroup = async (selection: ModelGroupSelection) => {
    const group = modelGroupsConfig.routes.find((route) => route.id === selection.id);
    const preview = await previewModelGroup(selection);
    if (preview?.outcome !== 'routed') {
      toast.warning(t('modelGroups.picker.chooseUnavailable', { name: group?.name ?? '' }));
      return;
    }
    if (preview.route.agentKind === 'acp') {
      if (channel && isUnconditionalTurnPolicyChannel(channel)) {
        toast.warning(t('modelGroups.picker.chooseUnavailable', { name: group?.name ?? '' }));
        return;
      }
      await persist({
        agentKind: 'acp',
        modelGroup: selection.id,
        ...buildAgentSettingsPatch('acp', {
          providerId: preview.route.providerId,
          model: preview.route.model || PLUGIN_ENGINE_DEFAULT_MODEL,
          effort: isImDefaultEffort(preview.route.effort) ? preview.route.effort : '',
          agentDeviceId: preview.route.agentDeviceId ?? null,
        }),
      });
      return;
    }
    const agentKind: ImDefaultBuiltinAgentKind =
      preview.route.agentKind === 'cc' ? 'claude-code' : preview.route.agentKind;
    if (channel && isUnconditionalTurnPolicyChannel(channel) && agentKind === 'pi') {
      toast.warning(t('modelGroups.picker.chooseUnavailable', { name: group?.name ?? '' }));
      return;
    }
    const effort = isImDefaultEffort(preview.route.effort)
      ? preview.route.effort
      : resolveEffort(agentKind, preview.route.model, settings.agents[agentKind].effort);
    await persist({
      agentKind,
      modelGroup: selection.id,
      ...buildAgentSettingsPatch(agentKind, {
        ...settings.agents[agentKind],
        model: preview.route.model,
        providerId: preview.route.providerId,
        agentDeviceId: preview.route.agentDeviceId ?? null,
        effort,
      }),
    });
  };

  const showPluginEngines = settingsPluginEngines.hasSources || isPluginEngineRoute;

  const modelPicker = (
    <ModelSelector
      remoteAgent={routeDevices.devices && { devices: routeDevices.devices, selectedDeviceId: builtinAgentDeviceId }}
      // 字段上的模型名 / 来源图标按已存路由所在的目录解析(另一台电脑或分享的供应商),
      // 只传 remoteAgent 时 trigger 只查本机目录,远程模型显示成「模型信息暂不可用」。
      deviceId={builtinAgentDeviceId ?? undefined}
      agentDevice={
        builtinAgentDeviceId
          ? {
              deviceId: builtinAgentDeviceId,
              name:
                routeDevices.devices?.find((device) => device.deviceId === builtinAgentDeviceId)?.name ?? null,
            }
          : null
      }
      fastModeConfigurable={false}
      unifiedAgents={pickerAgents}
      modelGroups={{
        config: modelGroupsConfig,
        active: settings.modelGroup && modelGroupsConfig.routes.some((r) => r.id === settings.modelGroup)
          ? { type: 'route', id: settings.modelGroup }
          : null,
        onSelect: (selection) => { void selectModelGroup(selection); },
        onAttach: (selection) => {
          const last = lastUnifiedRef.current;
          lastUnifiedRef.current = null;
          void persist({ ...(last ?? {}), modelGroup: selection.id });
        },
        onManage: () => { window.location.hash = '#/settings?tab=model-groups'; },
      }}
      pluginEngines={showPluginEngines ? {
        engines: settingsPluginEngines.engines,
        active: isPluginEngineRoute && activeSettings.model
          ? {
              providerId: activeSettings.providerId!,
              ...(agentDeviceId ? { deviceId: agentDeviceId } : {}),
              modelId: activeSettings.model,
              ...(isPluginEngineEffort(activeSettings.effort) ? { effort: activeSettings.effort } : {}),
            }
          : null,
        readCatalogue: settingsPluginEngines.readCatalogue,
        onSelect: (selection: PluginEngineSelection) => {
          void persist({
            agentKind: 'acp',
            ...(settings.modelGroup ? { modelGroup: null } : {}),
            ...buildAgentSettingsPatch('acp', {
              providerId: selection.providerId,
              model: selection.modelId || PLUGIN_ENGINE_DEFAULT_MODEL,
              effort: selection.effort ?? '',
              ...(selection.deviceId ? { agentDeviceId: selection.deviceId } : {}),
            }),
          });
        },
      } : undefined}
      onUnifiedSelect={({ engine, modelId, providerId, effort, agentDevice }) => {
        const agentKind = agentKindOfVendor(engine);
        const patch: ImDefaultSettingsPatch = {
          agentKind,
          ...(settings.modelGroup ? { modelGroup: null } : {}),
          ...buildAgentSettingsPatch(agentKind, {
            ...settings.agents[agentKind],
            model: modelId,
            providerId,
            agentDeviceId: agentDevice?.deviceId ?? null,
            effort: isImDefaultEffort(effort) ? effort : resolveEffort(agentKind, modelId, ''),
          }),
        };
        lastUnifiedRef.current = patch;
        return persist(patch);
      }}
      modelId={activeSettings.model}
      effort={activeSettings.effort}
      onModelChange={(modelId) => changeModel(modelId)}
      onEffortChange={changeEffort}
      vendorKey={vendorKeyFor(settings.agentKind)}
      currentProviderId={isPluginEngineRoute ? null : activeSettings.providerId}
      onProviderChange={(providerId, modelId, reconciledEffort) => {
        changeModel(modelId ?? activeSettings.model, providerId, reconciledEffort);
      }}
      switching={pending}
      triggerVariant="field"
      popoverSide="bottom"
    />
  );

  if (variant === 'group-permission') {
    return (
      <div className="flex flex-col gap-2">
        <PermissionSelector
          permissionMode={settings.groupPermissionMode}
          vendorKey={vendorKeyFor(settings.agentKind)}
          triggerVariant="field"
          disabled={pending}
          ariaContext={t('settings.imBot.defaults.groupPermissionLabel')}
          onPermissionModeChange={(mode) => {
            if (isImDefaultPermissionMode(mode) && mode !== settings.groupPermissionMode) void persist({ groupPermissionMode: mode });
          }}
        />
        <p className="text-12 leading-[1.5] text-[var(--text-secondary)]">{t('settings.imBot.defaults.groupPermissionDescription')}</p>
      </div>
    );
  }

  const applyAutomatic = () =>
    persist({
      agentKind: IM_DEFAULT_SETTINGS.agentKind,
      ...(settings.modelGroup ? { modelGroup: null } : {}),
      agents:
        settings.agentKind === 'acp' || settings.agents.acp
          ? {
              ...IM_DEFAULT_SETTINGS.agents,
              acp: IM_DEFAULT_PLUGIN_ENGINE_SETTINGS,
            }
          : IM_DEFAULT_SETTINGS.agents,
    });

  if (variant === 'fields') {
    const fixed = !(automaticModel && !settings.modelGroup);
    return (
      <>
        <ImBotDefaultsField label={t('settings.imBot.rows.model')}>
          {modelPicker}
          {/* 选定过模型或智能路由后, 留一个回到自动选择的入口。 */}
          {fixed && (
            <Button data-settings-search-action="Return the default IM model to automatic selection"
              className="justify-self-start" size="sm" tone="quiet" disabled={pending} onClick={() => void applyAutomatic()}>
              {t('settings.imBot.defaults.useAutomatic')}
            </Button>
          )}
        </ImBotDefaultsField>
        <ImBotDefaultsField label={t('settings.imBot.rows.permission')}>
          <PermissionSelector
            permissionMode={settings.permissionMode}
            vendorKey={vendorKeyFor(settings.agentKind)}
            triggerVariant="field"
            disabled={pending}
            ariaContext={t('settings.imBot.rows.permission')}
            onPermissionModeChange={(mode) => {
              if (isImDefaultPermissionMode(mode) && mode !== settings.permissionMode) void persist({ permissionMode: mode });
            }}
          />
        </ImBotDefaultsField>
      </>
    );
  }

  return (
    <ImDefaultSettingsSectionView
      settings={settings}
      channel={channel}
      descriptionChannel={descriptionChannel}
      embedded={embedded}
      pending={pending}
      reset={reset}
      automaticModel={automaticModel && !settings.modelGroup}
      activeModel={activeSettings.model}
      turnPolicyWarning={turnPolicyWarning}
      modeUnsupportedAfterSwitch={modeUnsupportedAfterSwitch}
      useAutomatic={applyAutomatic}
      onGroupPermissionChange={(groupPermissionMode) => persist({ groupPermissionMode })}
      modelPicker={modelPicker}
    />
  );
}

/** Native section frame shared by ready, loading and failed cloud reads. */
export function ImDefaultSettingsSectionFrame({
  descriptionChannel,
  embedded = false,
  controls,
  children,
}: {
  descriptionChannel?: ImDefaultSettingsChannel;
  embedded?: boolean;
  controls?: ReactNode;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <section
      className={cn(
        'flex flex-col gap-4',
        embedded
          ? 'py-1'
          : [
              'rounded-xl p-4',
              'border border-[var(--settings-theme-card-border)]',
              'bg-[var(--settings-theme-card-bg)]',
            ],
      )}
      aria-label={t('settings.imBot.defaults.title')}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[var(--settings-input-bg)]">
            <MessageSquare size={18} className="text-[var(--settings-section-title)]" />
          </div>
          <div className="min-w-0">
            <h3 className="text-14 font-medium leading-none text-[var(--settings-section-title)]">
              {t('settings.imBot.defaults.title')}
            </h3>
            <p className="mt-2 text-12 leading-[1.45] text-[var(--settings-section-desc)]">
              {t(`settings.imBot.defaults.channelDescriptions.${descriptionChannel}`)}
            </p>
          </div>
        </div>
        {controls}
      </div>

      {children}
    </section>
  );
}

/** Shared local/cloud presentation; it never reads local settings or credentials. */
export function ImDefaultSettingsSectionView({
  settings,
  channel,
  descriptionChannel = channel,
  embedded = false,
  pending,
  deviceId,
  reset,
  automaticModel,
  activeModel,
  modelPicker,
  useAutomatic,
  onGroupPermissionChange,
  turnPolicyWarning = null,
  modeUnsupportedAfterSwitch = false,
  showAutomaticUnavailable = true,
}: {
  settings: Pick<ImDefaultSettingsState, 'agentKind' | 'groupPermissionMode' | 'isCustomized'>;
  channel?: ImDefaultSettingsChannel;
  descriptionChannel?: ImDefaultSettingsChannel;
  embedded?: boolean;
  pending: boolean;
  deviceId?: string;
  reset(): unknown;
  automaticModel: boolean;
  activeModel: string;
  modelPicker: ReactNode;
  useAutomatic(): unknown;
  onGroupPermissionChange(mode: ImDefaultSettingsState['groupPermissionMode']): unknown;
  turnPolicyWarning?: 'agent' | 'mode' | null;
  modeUnsupportedAfterSwitch?: boolean;
  showAutomaticUnavailable?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <ImDefaultSettingsSectionFrame
      descriptionChannel={descriptionChannel}
      embedded={embedded}
      controls={
        <DefaultOverrideControls
          isCustomized={settings.isCustomized}
          disabled={pending}
          onReset={() => void reset()}
        />
      }
    >
      <div>
        <div className="flex flex-col gap-2">
          <span className="text-12 font-medium text-[var(--text-secondary)]">
            {t('settings.imBot.defaults.modelLabel')}
          </span>
          <div className="flex flex-wrap items-center justify-between gap-2 text-12 text-[var(--text-secondary)]">
            <span>
              {t(
                automaticModel
                  ? 'settings.imBot.defaults.automatic'
                  : 'settings.imBot.defaults.fixed',
              )}
            </span>
            {!automaticModel && (
              <Button data-settings-search-action="Return the default IM model to automatic selection"
                size="sm" tone="quiet" disabled={pending} onClick={() => void useAutomatic()}>
                {t('settings.imBot.defaults.useAutomatic')}
              </Button>
            )}
          </div>
          {automaticModel && !activeModel && showAutomaticUnavailable && (
            <p className="text-12 text-[var(--text-secondary)]">
              {t('settings.imBot.defaults.automaticUnavailable')}
            </p>
          )}
          {modelPicker}
        </div>
      </div>

      {/* 飞书专属: 群里新建任务统一用的权限档(默认自动审批) —— 群里 @bot 开话题、
          群里 /new、群里 /ctr 都以它为准, 上面那个权限档只管私聊。群上下文含成员
          可控内容; 用户显式选择「完全访问」时群护栏取缔(不挂强确认策略, 直接
          执行), 防注入过滤仍独立生效。共享 PermissionSelector — 权限语义与
          新建对话工具栏同一份。 */}
      {channel === 'feishu' && (
        <div className="flex flex-col gap-2">
          <span className="text-12 font-medium text-[var(--text-secondary)]">
            {t('settings.imBot.defaults.groupPermissionLabel')}
          </span>
          <PermissionSelector
            deviceId={deviceId}
            permissionMode={settings.groupPermissionMode}
            vendorKey={vendorKeyFor(settings.agentKind)}
            triggerVariant="field"
            disabled={pending}
            ariaContext={t('settings.imBot.defaults.groupPermissionLabel')}
            onPermissionModeChange={(mode) => {
              if (isImDefaultPermissionMode(mode)) {
                void onGroupPermissionChange(mode);
              }
            }}
          />
          <p className="text-11 leading-[1.45] text-[var(--text-secondary)]">
            {t('settings.imBot.defaults.groupPermissionDescription')}
          </p>
        </div>
      )}

      {turnPolicyWarning && (
        <div
          role="status"
          aria-live="polite"
          aria-atomic="true"
          className="flex items-start gap-2 rounded-lg bg-[var(--warning-bg-soft)] px-3 py-2"
        >
          <AlertTriangle
            size={14}
            className="mt-0.5 shrink-0 text-[var(--warning-fg)]"
            aria-hidden
          />
          <div className="min-w-0">
            {turnPolicyWarning === 'agent' ? (
              <>
                <p className="text-11 leading-[1.45] text-[var(--text-secondary)]">
                  {t('settings.imBot.defaults.agentUnsupportedOnChannelHint', {
                    agent:
                      settings.agentKind === 'acp'
                        ? t('newChat.pluginEngines.genericName')
                        : t(`settings.imBot.defaults.agents.${settings.agentKind}`),
                  })}
                </p>
                {modeUnsupportedAfterSwitch && (
                  <p className="mt-1 text-11 leading-[1.45] text-[var(--text-secondary)]">
                    {t('settings.imBot.defaults.agentUnsupportedOnChannelModeHint')}
                  </p>
                )}
              </>
            ) : (
              <p className="text-11 leading-[1.45] text-[var(--text-secondary)]">
                {t('settings.imBot.defaults.permissionModeUnsupportedOnChannelHint')}
              </p>
            )}
          </div>
        </div>
      )}
    </ImDefaultSettingsSectionFrame>
  );
}

function toImDefaultEffort(effort: Effort | null | undefined): ImDefaultEffort | null {
  return isImDefaultEffort(effort) ? effort : null;
}

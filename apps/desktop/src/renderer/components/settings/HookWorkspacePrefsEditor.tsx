import type { ImProjectTarget } from './ImBotPageParts';
import { useModelPickerAgents } from '@/hooks/useAvailableAgents';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import { useAgentCapabilities, type AgentCapabilities } from '@/hooks/useAgentCapabilities';
import { ModelSelector } from '@/components/new-chat/ModelSelector';
import { previewModelGroup, useModelGroups } from '@/features/model-groups/modelGroupsClient';
import { resolveDeviceModelGroup, useDeviceModelGroups } from '@/features/model-groups/remoteModelGroups';
import { MODEL_GROUPS_DEFAULTS, type ModelGroupSelection } from '../../../shared/modelGroups';
import { useModelRouteDevices } from '@/hooks/useModelRouteDevices';
import { usePickerPluginEngines } from '@/hooks/usePickerPluginEngines';
import { useSettingsTarget } from './settingsTarget';
import { imBotSettings } from './ImBotSection.settings-search';
import { useSettingDefinition } from './useSettingDefinition';
import { agentDeviceModelMemoryAccessors } from '@/state/agentDeviceModelMemory';
import { PermissionSelector } from '@/components/new-chat/PermissionSelector';
import { Select } from '@/components/ui/select';
import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  PLUGIN_ENGINE_FALLBACK_PERMISSION_MODES,
  type PluginEngineSelection,
} from '@/lib/pluginEngineSelection';
import type { MakerVendor } from '@/lib/ccAgent.types';
import {
  getProviderModelEffort,
  setProviderModelChoice,
  setProviderModelEffort,
  getProviderModelFast,
  setProviderModelFast,
} from '@/state/providerModelMemory';
import {
  HOOK_CHAT_WORKSPACE_ALIAS,
  type HookPrefsPatch,
  type HookWorkspacePrefs,
  type HookWorkspaceProviderSourceEntry,
} from '../../../shared/hookControlIpc';
import type { ImDefaultSettingsState } from '../../../shared/imDefaultSettings';
import { isPluginEngineEffort } from '../../../shared/pluginEngines';
import {
  BUILTIN_AGENT_KINDS,
  HOOK_DEFAULT_PERMISSION_MODE,
  isBuiltinKnownAgent,
  isKnownAgent,
  patchForModelChange,
  resolveEffectiveRow,
  type BuiltinKnownAgent,
  type ImDefaultsLike,
  type PrefsAgentCaps,
} from './hookWorkspacePrefsLogic';

function emptyPrefs(workspace: string): HookWorkspacePrefs {
  return { workspace, model: null, effort: null, agentKind: null, permissionMode: null };
}

function toPrefsCaps(caps: AgentCapabilities | null): PrefsAgentCaps | null {
  if (caps === null) return null;
  return {
    models: caps.availableModels.map((m) => ({
      id: m.id,
      efforts: m.efforts,
      defaultEffort: m.defaultEffort,
    })),
    permissionModes: caps.permissionModes.map((pm) => ({ id: pm.id })),
  };
}

export interface HookWorkspacePrefsState {
  prefsFor: (alias: string) => HookWorkspacePrefs;
  providerSourceFor: (alias: string) => string | null;
  agentDeviceFor: (alias: string) => string | null;
  modelGroupFor?: (alias: string) => string | null;
  applyProviderSource: (alias: string, providerId: string | null, agentDeviceId?: string | null, modelGroup?: string | null) => Promise<boolean>;
  editable: boolean;
  pendingWs: string | null;
  hint: string | null;
  retry: (() => void) | null;
  imDefaults: ImDefaultsLike | null;
  reloadImDefaults: () => Promise<void>;
  applyPatch: (
    workspace: string,
    patch: HookPrefsPatch,
    alsoProviderSource?: string | null,
    agentDeviceId?: string | null,
    modelGroup?: string | null,
  ) => Promise<boolean>;
}

const SHARED_SOURCE_CHANNEL = 'shared';

export function useHookWorkspacePrefs(): HookWorkspacePrefsState {
  const { t } = useTranslation();
  const { api } = useSettingsTarget();
  const [prefs, setPrefs] = useState<HookWorkspacePrefs[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [pendingWs, setPendingWs] = useState<string | null>(null);
  const [imDefaults, setImDefaults] = useState<ImDefaultsLike | null>(null);
  const [providerSources, setProviderSources] = useState<HookWorkspaceProviderSourceEntry[]>([]);
  const providerSourceRevisionRef = useRef(0);
  const fetchRevisionRef = useRef(0);
  const mutationRevisionRef = useRef(0);

  const fetchImDefaults = useCallback(async (): Promise<void> => {
    try {
      const state: ImDefaultSettingsState = await api.imDefaultSettingsGet(undefined);
      setImDefaults({ agentKind: state.agentKind, agents: state.agents });
    } catch {
    }
  }, [api]);

  const fetchPrefs = useCallback(async () => {
    const revision = ++fetchRevisionRef.current;
    try {
      const res = await api.hookControl.getSharedProjectPrefs();
      if (revision !== fetchRevisionRef.current) return;
      setPrefs(res.prefs.prefs);
      setLoadError(false);
    } catch {
      if (revision === fetchRevisionRef.current) setLoadError(true);
    }
  }, [api]);

  useEffect(() => {
    let active = true;
    const offPrefs = api.hookControl.onSharedProjectPrefsChanged((view) => {
      fetchRevisionRef.current += 1;
      setPrefs(view.prefs);
      setLoadError(false);
    });
    void fetchPrefs();
    void fetchImDefaults();
    const initialSourcesRevision = providerSourceRevisionRef.current;
    void api.hookControl
      .getWorkspaceProviderSources()
      .then((res) => {
        if (active && providerSourceRevisionRef.current === initialSourcesRevision) {
          setProviderSources(res.entries);
        }
      })
      .catch(() => {});
    const offProviderSources = api.hookControl.onWorkspaceProviderSourcesChanged(
      (entries) => {
        providerSourceRevisionRef.current += 1;
        setProviderSources(entries);
      },
    );
    return () => {
      active = false;
      fetchRevisionRef.current += 1;
      mutationRevisionRef.current += 1;
      offPrefs();
      offProviderSources();
    };
  }, [api, fetchPrefs, fetchImDefaults]);

  const prefsFor = useCallback(
    (alias: string): HookWorkspacePrefs =>
      (prefs ?? []).find((entry) => entry.workspace === alias) ?? emptyPrefs(alias),
    [prefs],
  );

  const providerRouteFor = useCallback((alias: string) => {
    const entry = providerSources.find(
      (e) => e.channel === SHARED_SOURCE_CHANNEL && e.workspace === alias,
    );
    if (entry) return entry;
    const agentKind = prefsFor(alias).agentKind;
    return imDefaults?.agents[isKnownAgent(agentKind) ? agentKind : imDefaults.agentKind] ?? null;
  }, [providerSources, prefsFor, imDefaults]);
  const providerSourceFor = useCallback((alias: string): string | null =>
    providerRouteFor(alias)?.providerId ?? null, [providerRouteFor]);
  const agentDeviceFor = useCallback((alias: string): string | null =>
    providerRouteFor(alias)?.agentDeviceId ?? null, [providerRouteFor]);
  const modelGroupFor = useCallback((alias: string): string | null => {
    const entry = providerSources.find(
      (e) => e.channel === SHARED_SOURCE_CHANNEL && e.workspace === alias,
    );
    return entry?.modelGroup ?? null;
  }, [providerSources]);

  const applyProviderSource = useCallback(
    (alias: string, providerId: string | null, agentDeviceId?: string | null, modelGroup?: string | null) => {
      const revision = ++providerSourceRevisionRef.current;
      return api.hookControl
        .setWorkspaceProviderSource({
          channel: SHARED_SOURCE_CHANNEL,
          teamId: null,
          workspace: alias,
          providerId,
          ...(agentDeviceId !== undefined ? { agentDeviceId } : {}),
          ...(modelGroup !== undefined ? { modelGroup } : {}),
        })
        .then((res) => {
          if (revision === providerSourceRevisionRef.current) setProviderSources(res.entries);
          return true;
        })
        .catch((err: unknown) => {
          if (revision === providerSourceRevisionRef.current) {
            toast.error(extractIpcError(err)?.message ?? t('settings.tina.prefs.toast.saveFailed'));
          }
          return false;
        });
    },
    [api, t],
  );

  const applyPatch = useCallback(
    (
      workspace: string,
      patch: HookPrefsPatch,
      alsoProviderSource?: string | null,
      agentDeviceId?: string | null,
      modelGroup?: string | null,
    ) => {
      const revision = ++fetchRevisionRef.current;
      const mutationRevision = ++mutationRevisionRef.current;
      setPendingWs(workspace);
      return api.hookControl
        .setSharedProjectPrefs(workspace, patch)
        .then(async (res) => {
          if (alsoProviderSource !== undefined) {
            if (!await applyProviderSource(workspace, alsoProviderSource, agentDeviceId, modelGroup)) return false;
          }
          if (revision !== fetchRevisionRef.current) return true;
          fetchRevisionRef.current += 1;
          setPrefs(res.prefs.prefs);
          setLoadError(false);
          return true;
        })
        .catch((err: unknown) => {
          if (revision !== fetchRevisionRef.current) return false;
          toast.error(extractIpcError(err)?.message ?? t('settings.tina.prefs.toast.saveFailed'));
          void fetchPrefs();
          return false;
        })
        .finally(() => {
          if (mutationRevision === mutationRevisionRef.current) setPendingWs(null);
        });
    },
    [api, fetchPrefs, t, applyProviderSource],
  );

  return {
    prefsFor,
    providerSourceFor,
    agentDeviceFor,
    modelGroupFor,
    applyProviderSource,
    editable: prefs !== null && !loadError,
    pendingWs,
    hint: loadError ? t('settings.tina.prefs.loadFailed') : null,
    retry: loadError ? () => void fetchPrefs() : null,
    imDefaults,
    reloadImDefaults: fetchImDefaults,
    applyPatch,
  };
}

function PrefsField({
  linked,
  label,
  className,
  children,
}: {
  linked?: boolean;
  label: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div id={linked ? 'im-project-linked-field' : undefined} className={cn('flex min-w-0 flex-col', className)}>
      <span className="sr-only">{label}</span>
      {children}
    </div>
  );
}

function toVendorKey(agentKind: string | null): 'cc' | 'codex' | 'pi' {
  return agentKind === 'codex' || agentKind === 'pi' ? agentKind : 'cc';
}

export function WorkspacePrefsEditor({
  alias,
  state,
  modelOnly = false,
  target,
}: {
  target?: ImProjectTarget;
  alias: string;
  state: HookWorkspacePrefsState;
  modelOnly?: boolean;
}) {
  const { t } = useTranslation();
  const linkedField = target?.alias === alias ? target.field : undefined;
  const projectsSetting = useSettingDefinition(imBotSettings.projects, t);
  const { deviceId: targetDeviceId } = useSettingsTarget();
  const prefs = state.prefsFor(alias);
  const providerSource = state.providerSourceFor(alias);
  const agentDeviceId = state.agentDeviceFor(alias);
  const isPluginEngine =
    prefs.agentKind === 'acp' ||
    (!isKnownAgent(prefs.agentKind) && state.imDefaults?.agentKind === 'acp');
  const builtinAgentDeviceId = isPluginEngine ? null : agentDeviceId;
  const catalogDeviceId = targetDeviceId ?? builtinAgentDeviceId;
  const routeDevices = useModelRouteDevices({
    controlledDeviceId: null,
    leadAgentDeviceId: targetDeviceId ? null : builtinAgentDeviceId,
  });
  const pickerPluginEngines = usePickerPluginEngines({
    enabled: true,
    hostDeviceId: targetDeviceId,
    rememberedDeviceIds: isPluginEngine ? [agentDeviceId] : [],
  });
  const activePluginEngine = isPluginEngine
    ? pickerPluginEngines.findEngine(providerSource, agentDeviceId)
    : null;
  const acpCaps = useMemo<PrefsAgentCaps>(
    () => ({
      models: (activePluginEngine?.models ?? []).map((m) => ({
        id: m.id,
        efforts: m.efforts ?? [],
        defaultEffort: m.defaultEffort ?? null,
      })),
      permissionModes: (
        activePluginEngine?.permissionModes ?? PLUGIN_ENGINE_FALLBACK_PERMISSION_MODES
      ).map((pm) => ({ id: pm.id })),
    }),
    [activePluginEngine],
  );
  const claudeCaps = useAgentCapabilities('claude-code', catalogDeviceId ?? undefined);
  const codexCaps = useAgentCapabilities('codex', catalogDeviceId ?? undefined);
  const piCaps = useAgentCapabilities('pi', catalogDeviceId ?? undefined);
  const capsByAgent = useMemo(
    () =>
      ({
        'claude-code': claudeCaps.capabilities,
        codex: codexCaps.capabilities,
        pi: piCaps.capabilities,
      }) as Record<BuiltinKnownAgent, AgentCapabilities | null>,
    [claudeCaps.capabilities, codexCaps.capabilities, piCaps.capabilities],
  );
  const capsOf = useCallback(
    (agentKind: string): AgentCapabilities | null =>
      BUILTIN_AGENT_KINDS.includes(agentKind as BuiltinKnownAgent)
        ? capsByAgent[agentKind as BuiltinKnownAgent]
        : null,
    [capsByAgent],
  );

  const eff = resolveEffectiveRow(prefs, state.imDefaults, (k) =>
    k === 'acp' ? acpCaps : toPrefsCaps(capsOf(k)),
  );
  const effAgentCaps = capsOf(eff.agentKind.id ?? '');
  const disabled = !state.editable || state.pendingWs === alias;
  const vendorKey = toVendorKey(eff.agentKind.id);

  const pickerAgents = useModelPickerAgents(
    vendorKey === 'cc' ? 'claude-code' : vendorKey === 'pi' ? 'pi' : 'codex',
    catalogDeviceId,
  );
  const showPluginEngines = pickerPluginEngines.hasSources || isPluginEngine;
  const localGroups = useModelGroups(!targetDeviceId);
  const remoteGroups = useDeviceModelGroups(targetDeviceId ?? null, !!targetDeviceId);
  const groupsConfig = targetDeviceId ? remoteGroups.config ?? MODEL_GROUPS_DEFAULTS : localGroups.config;
  const groupsAvailable = !targetDeviceId || !!remoteGroups.config;
  const activeModelGroupId = state.modelGroupFor?.(alias) ?? null;
  const lastUnifiedSelectionRef = useRef<{ providerId: string; agentDeviceId: string | null } | null>(null);

  const selectWorkspaceModelGroup = async (selection: ModelGroupSelection) => {
    const group = groupsConfig.routes.find((r) => r.id === selection.id);
    const preview = targetDeviceId
      ? await resolveDeviceModelGroup(targetDeviceId, selection, undefined, undefined, undefined)
      : await previewModelGroup(selection);
    if (preview?.outcome !== 'routed') {
      toast.warning(t('modelGroups.picker.chooseUnavailable', { name: group?.name ?? '' }));
      return;
    }
    const agentKind = preview.route.agentKind === 'cc' ? 'claude-code' : preview.route.agentKind;
    await state.applyPatch(
      alias,
      { agentKind, model: preview.route.model, effort: preview.route.effort ?? null },
      preview.route.providerId,
      preview.route.agentDeviceId ?? null,
      selection.id,
    );
  };

  const applyModel = (next: string) => {
    if (isPluginEngine) return;
    if (next === prefs.model || eff.agentKind.id === null) return;
    const patch = patchForModelChange(eff.agentKind.id, next, prefs, toPrefsCaps(effAgentCaps));
    if (activeModelGroupId) {
      const currentProvider = state.providerSourceFor(alias);
      return state.applyPatch(alias, patch, currentProvider ?? undefined, agentDeviceId, null);
    }
    return state.applyPatch(alias, patch);
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      <PrefsField linked={linkedField === 'model'} label={t('settings.tina.prefs.modelLabel')} className="flex-1 basis-[200px]">
        <ModelSelector
          purpose="im-config"
          {...(targetDeviceId
            ?
              { deviceId: targetDeviceId, remoteAgent: undefined }
            : {
                remoteAgent: routeDevices.devices && {
                  devices: routeDevices.devices,
                  selectedDeviceId: builtinAgentDeviceId,
                },
                deviceId: builtinAgentDeviceId ?? undefined,
                agentDevice: builtinAgentDeviceId
                  ? {
                      deviceId: builtinAgentDeviceId,
                      name:
                        routeDevices.devices?.find((device) => device.deviceId === builtinAgentDeviceId)?.name ?? null,
                    }
                  : null,
              })}
          fastModeConfigurable={false}
          unifiedAgents={pickerAgents}
          pluginEngines={
            showPluginEngines
              ? {
                  engines: pickerPluginEngines.engines,
                  active:
                    isPluginEngine && providerSource && eff.model.id
                      ? {
                          providerId: providerSource,
                          ...(agentDeviceId ? { deviceId: agentDeviceId } : {}),
                          modelId: eff.model.id,
                          ...(isPluginEngineEffort(eff.effort.id) ? { effort: eff.effort.id } : {}),
                        }
                      : null,
                  readCatalogue: pickerPluginEngines.readCatalogue,
                  onSelect: (selection: PluginEngineSelection) => {
                    const patch = {
                      agentKind: 'acp' as const,
                      model: selection.modelId || PLUGIN_ENGINE_DEFAULT_MODEL,
                      effort: selection.effort ?? null,
                    };
                    const targetDevice = selection.deviceId ?? null;
                    return activeModelGroupId
                      ? state.applyPatch(alias, patch, selection.providerId, targetDevice, null)
                      : state.applyPatch(alias, patch, selection.providerId, targetDevice);
                  },
                }
              : undefined
          }
          readModelGroupDevices={targetDeviceId ? remoteGroups.read : undefined}
          {...(groupsAvailable ? {
            modelGroups: {
              config: groupsConfig,
              active: activeModelGroupId && groupsConfig.routes.some((r) => r.id === activeModelGroupId)
                ? { type: 'route' as const, id: activeModelGroupId }
                : null,
              onSelect: (selection: ModelGroupSelection) => { void selectWorkspaceModelGroup(selection); },
              onAttach: (selection: ModelGroupSelection) => {
                const last = lastUnifiedSelectionRef.current;
                lastUnifiedSelectionRef.current = null;
                if (last) void state.applyProviderSource(alias, last.providerId, last.agentDeviceId, selection.id);
              },
              ...(targetDeviceId ? {} : { onManage: () => { window.location.hash = '#/settings?tab=model-groups'; } }),
            },
          } : {})}
          onUnifiedSelect={({ engine, modelId, providerId, effort, agentDevice }) => {
            lastUnifiedSelectionRef.current = { providerId, agentDeviceId: agentDevice?.deviceId ?? null };
            const patch = { agentKind: engine === 'cc' ? 'claude-code' : engine, model: modelId, effort: effort || null };
            const targetDevice = agentDevice?.deviceId ?? null;
            return activeModelGroupId
              ? state.applyPatch(alias, patch, providerId, targetDevice, null)
              : state.applyPatch(alias, patch, providerId, targetDevice);
          }}
          modelId={(modelOnly ? prefs.model : eff.model.id) ?? ''}
          effort={(modelOnly && !prefs.model ? null : eff.effort.id) ?? ''}
          vendorKey={vendorKey}
          triggerVariant="field"
          popoverSide="bottom"
          dense
          ariaContext={`${t('settings.tina.prefs.modelLabel')} · ${alias}`}
          disabled={disabled}
          reselectEmitsChange
          unknownModelLabel={(id) => id}
          modelMemory={catalogDeviceId ? agentDeviceModelMemoryAccessors(catalogDeviceId) : {
            getEffort: getProviderModelEffort,
            setEffort: setProviderModelEffort,
            setChoice: setProviderModelChoice,
            getFast: getProviderModelFast,
            setFast: setProviderModelFast,
          }}
          currentProviderId={isPluginEngine ? null : providerSource}
          onProviderChange={(providerId, modelId, reconciledEffort) => {
            if (isPluginEngine || eff.agentKind.id === null) return false;
            const caps = toPrefsCaps(effAgentCaps);
            if (modelId) {
              const patch = patchForModelChange(eff.agentKind.id, modelId, prefs, caps);
              if (reconciledEffort !== undefined) {
                patch.effort = reconciledEffort || null;
              } else {
                const remembered =
                  providerId && isBuiltinKnownAgent(eff.agentKind.id)
                    ? getProviderModelEffort(eff.agentKind.id, providerId, modelId)
                    : undefined;
                if (
                  remembered &&
                  caps?.models.find((m) => m.id === modelId)?.efforts.includes(remembered)
                ) {
                  patch.effort = remembered;
                }
              }
              return state.applyPatch(alias, patch, providerId, builtinAgentDeviceId);
            } else {
              void state.applyProviderSource(alias, providerId, builtinAgentDeviceId);
            }
          }}
          onModelChange={applyModel}
          onEffortChange={(next) => {
            if (isPluginEngine) return;
            if (next !== prefs.effort) return state.applyPatch(alias, { effort: next });
          }}
        />
      </PrefsField>
      {modelOnly ? null : <PrefsField linked={linkedField === 'permission'} label={t('settings.tina.prefs.permissionLabel')} className="basis-[148px]">
        <PermissionSelector
          permissionMode={eff.permissionMode.id ?? HOOK_DEFAULT_PERMISSION_MODE}
          vendorKey={vendorKey}
          pluginEngineModes={
            isPluginEngine
              ? (activePluginEngine?.permissionModes ?? PLUGIN_ENGINE_FALLBACK_PERMISSION_MODES)
              : undefined
          }
          triggerVariant="field"
          dense
          ariaContext={`${t('settings.tina.prefs.permissionLabel')} · ${alias}`}
          disabled={disabled || (!isPluginEngine && effAgentCaps === null)}
          onPermissionModeChange={(next) => {
            if (next !== prefs.permissionMode) state.applyPatch(alias, { permissionMode: next });
          }}
        />
      </PrefsField>}
      {modelOnly || alias === HOOK_CHAT_WORKSPACE_ALIAS ? null : (
        <PrefsField label={t('settings.tina.prefs.worktreeModeLabel')} className="basis-[148px]">
          <Select
            {...projectsSetting.controlProps}
            size="compact"
            width="full"
            label={`${t('settings.tina.prefs.worktreeModeLabel')} · ${alias}`}
            value={prefs.worktreeMode === 'direct' ? 'direct' : 'on-demand'}
            disabled={disabled}
            options={[
              {
                value: 'on-demand',
                label: t('settings.tina.prefs.worktreeModeOnDemand'),
                description: t('settings.tina.prefs.worktreeModeOnDemandHint'),
              },
              {
                value: 'direct',
                label: t('settings.tina.prefs.worktreeModeDirect'),
                description: t('settings.tina.prefs.worktreeModeDirectHint'),
              },
            ]}
            onValueChange={(next) => {
              const value = next === 'direct' ? 'direct' : null;
              if ((prefs.worktreeMode ?? null) !== value) {
                void state.applyPatch(alias, { worktreeMode: value });
              }
            }}
          />
        </PrefsField>
      )}
    </div>
  );
}

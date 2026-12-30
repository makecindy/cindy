import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isSharedTaskPeer } from '@cindy/device-link';
import { useTranslation } from 'react-i18next';
import { ModelRouteSelector } from '@/components/new-chat/ModelRouteSelector';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Collapse } from '@/components/ui/collapse';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { SearchInput } from '@/components/ui/search-input';
import { Select, type SelectOption } from '@/components/ui/select';
import { SETTINGS_DIVIDER, SettingsCard, SettingsNotice, SettingsSection } from '@/components/ui/settings-rows';
import { Spinner } from '@/components/ui/spinner';
import { useOptionalAuthDeviceId } from '@/contexts/AuthContext';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { previewModelGroup, useModelGroups } from '@/features/model-groups/modelGroupsClient';
import { useProviderShareAgentDevices } from '@/features/provider-share/useProviderShareAgentDevices';
import { useAvailableAgents } from '@/hooks/useAvailableAgents';
import { useSelectableDevices } from '@/hooks/useControllableDevices';
import { useControlledModelLocations } from '@/hooks/useControlledModelLocations';
import {
  findPluginEngine,
  requestPluginEnginesRefresh,
  useDevicesPluginEngines,
  usePluginEngines,
  useRemotePluginEngines,
} from '@/hooks/usePluginEngines';
import { deviceDisplayName } from '@/lib/deviceName';
import {
  controlledPluginEngineSources,
  PLUGIN_ENGINE_DEFAULT_MODEL,
  remotePluginEngineChoices,
  type PluginEngineChoice,
  type PluginEngineSelection,
  type PluginEngineSource,
} from '@/lib/pluginEngineSelection';
import { useRemoteProviderDisable } from '@/lib/remoteProviderDisable';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { extractIpcError } from '@/utils/ipcError';
import type { BotGroupSummary, ChatGroupAction } from '../../../shared/botGroupChat';
import { modelCatalogKey } from '../../../shared/controlledModelCatalog';
import {
  DEFAULT_GROUP_BOT_RUNTIME_STATE,
  DEFAULT_GROUP_BOT_SETTINGS,
  GROUP_BOT_SYSTEM_PROMPT_MAX_CHARS,
  deriveGroupBotEffectivePermissions,
  groupBotNeedsServerToolsGrant,
  type GroupBotEffectiveLevel,
  type GroupBotGuestPermission,
  type GroupBotModelAgentKind,
  type GroupBotModelRouteOverride,
  type GroupBotProfileFallback,
  type GroupBotProjectMode,
  type GroupBotSettings,
  type GroupBotSettingsEntry,
  type GroupBotSettingsPatch,
  type GroupBotSettingsView,
  type GroupBotWhoCanAsk,
} from '../../../shared/groupBotSettings';
import { MODEL_GROUPS_DEFAULTS, type ModelGroupSelection, type ModelGroupsConfig } from '../../../shared/modelGroups';
import { isPluginEngineEffort } from '../../../shared/pluginEngines';
import { isProviderShareAgentDeviceId } from '../../../shared/providerShare';
import { BotAvatar } from './BotAvatar';
import { ChatBotAccessField } from './ChatBotAccessField';
import { refreshBotGroups } from './botGroupStore';
import { chatErrorKey } from './chatError';
import { hostDeclaresBotSettings, invokeBotSettings, readBotSettingsCaps } from './remoteBotSettingsClient';

const K = 'bots.groupChat.server.settings.botControls';
const PROJECT_FOLLOW = '__follow__';
const PROJECT_NONE = '__none__';
const IDLE_LIMIT_CHOICES = [3, 5, 10, 20] as const;

function vendorKeyFor(kind: GroupBotModelAgentKind): 'cc' | 'codex' | 'pi' {
  return kind === 'codex' ? 'codex' : kind === 'pi' || kind === 'acp' ? 'pi' : 'cc';
}

function agentKindOfVendor(vendor: string): GroupBotModelAgentKind {
  return vendor === 'cc' ? 'claude-code' : vendor === 'pi' ? 'pi' : vendor === 'acp' ? 'acp' : 'codex';
}

function baseNameOf(dir: string | null | undefined): string {
  if (!dir) return '';
  const cleaned = dir.replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || dir;
}

export type ChatGroupBotProfileFallback = GroupBotProfileFallback;

export interface ChatGroupBotRemoteTarget {
  deviceId: string;
  botId?: string;
  deviceName?: string;
}

export function ChatGroupBotControls({
  group,
  member,
  botProfile,
  remoteTarget,
  disabled = false,
  onSettingsChanged,
  onReadError,
}: {
  group: BotGroupSummary;
  member: BotGroupSummary['members'][number];
  botProfile?: ChatGroupBotProfileFallback;
  remoteTarget?: ChatGroupBotRemoteTarget;
  disabled?: boolean;
  onSettingsChanged?: (entry: GroupBotSettingsEntry) => void;
  onReadError?: () => void;
}) {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();

  const botId = remoteTarget?.botId ?? member.botId;
  const remoteDeviceId = remoteTarget?.deviceId ?? null;
  const [view, setView] = useState<GroupBotSettingsView | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [promptOpen, setPromptOpen] = useState(false);
  const [promptDraft, setPromptDraft] = useState('');
  const [memberQuery, setMemberQuery] = useState('');
  const [optimisticAccess, setOptimisticAccess] = useState<'none' | 'chat' | 'tools' | null>(null);

  const effectiveBotProfile: ChatGroupBotProfileFallback | undefined = view?.botProfile
    ? {
        ...view.botProfile,
        ...(view.botProfile.fastMode !== undefined
          ? { fastMode: view.botProfile.fastMode }
          : botProfile?.fastMode !== undefined
            ? { fastMode: botProfile.fastMode }
            : {}),
        ...(view.botProfile.modelGroup !== undefined
          ? { modelGroup: view.botProfile.modelGroup }
          : botProfile?.modelGroup !== undefined
            ? { modelGroup: botProfile.modelGroup }
            : {}),
      }
    : botProfile;
  const fallbackRoute: GroupBotModelRouteOverride = effectiveBotProfile ?? {
    agentKind: 'codex',
    model: '',
    providerId: null,
    effort: 'high',
    fastMode: false,
    modelGroup: null,
  };
  const activeRoute = view?.settings.modelRoute ?? fallbackRoute;
  const customizedRoute = view?.settings.modelRoute !== null && view?.settings.modelRoute !== undefined;
  const routeIsPluginEngine = activeRoute.agentKind === 'acp' && !!activeRoute.providerId;

  const selfDeviceId = useOptionalAuthDeviceId();
  const { availableVendors, loaded: availableAgentsLoaded } = useAvailableAgents(remoteDeviceId ?? undefined);
  const visibleVendors = useMemo<readonly ('pi' | 'codex' | 'cc')[]>(
    () => (availableAgentsLoaded
      ? (['pi', 'codex', 'cc'] as const).filter((vendor) => availableVendors.has(vendor))
      : ['pi', 'codex', 'cc']),
    [availableAgentsLoaded, availableVendors],
  );
  const unifiedAgents = useMemo<readonly ('pi' | 'codex' | 'claude-code')[]>(
    () => visibleVendors.map((vendor) => (vendor === 'cc' ? 'claude-code' : vendor)),
    [visibleVendors],
  );
  const { devices: selectableDevices } = useSelectableDevices();
  const rememberedPluginEngineDeviceIds = useMemo(
    () => (routeIsPluginEngine && activeRoute.agentDeviceId ? [activeRoute.agentDeviceId] : []),
    [routeIsPluginEngine, activeRoute.agentDeviceId],
  );
  const {
    pluginEngineDevices: sharedPluginEngineDevices = [],
    nameFor: providerShareDeviceName,
    isReceived: isReceivedProviderShare,
  } = useProviderShareAgentDevices(rememberedPluginEngineDeviceIds, remoteDeviceId ?? undefined);
  const hostLocations = useControlledModelLocations(remoteDeviceId ?? undefined, selfDeviceId);
  const localPluginEnginesNeeded = !remoteDeviceId
    || (!!selfDeviceId && rememberedPluginEngineDeviceIds.includes(selfDeviceId) && hostLocations === undefined);
  const localPluginEngines = usePluginEngines(localPluginEnginesNeeded);
  const {
    engines: remoteHostPluginEngines,
    refresh: refreshRemoteHostPluginEngines,
  } = useRemotePluginEngines(remoteDeviceId ?? undefined, remoteDeviceId ? 'once' : false);
  const pluginEngineDevicesKey = JSON.stringify(
    !remoteDeviceId
      ? [
          ...selectableDevices
            .filter((device) => !isProviderShareAgentDeviceId(device.deviceId) && !isSharedTaskPeer(device.deviceId)
              && (device.online || rememberedPluginEngineDeviceIds.includes(device.deviceId)))
            .map(({ deviceId: id, name }): [string, string | null, string?] => [id, name ?? null]),
          ...sharedPluginEngineDevices
            .map(({ deviceId: id, name }): [string, string | null, string?] => [id, name || null]),
          ...rememberedPluginEngineDeviceIds
            .filter((id) => isProviderShareAgentDeviceId(id)
              && !sharedPluginEngineDevices.some((item) => item.deviceId === id))
            .map((id): [string, string | null, string?] => [id, providerShareDeviceName?.(id) ?? null]),
        ]
      : hostLocations !== undefined
        ? (() => {
            const sources = controlledPluginEngineSources(
              remoteDeviceId,
              hostLocations.map(({ agentDeviceId, name, favoriteSource }) => ({
                deviceId: agentDeviceId,
                name,
                ...(favoriteSource ? { favoriteSource } : {}),
              })),
              (id) => (isReceivedProviderShare?.(id) ? providerShareDeviceName?.(id) : null),
            );
            const existingIds = new Set(sources.map((source) => source.deviceId));
            for (const id of rememberedPluginEngineDeviceIds) {
              if (id === remoteDeviceId || isSharedTaskPeer(id) || existingIds.has(id)) continue;
              const catalogueKey = modelCatalogKey(id, remoteDeviceId);
              if (!catalogueKey) continue;
              const shareName = isProviderShareAgentDeviceId(id) && isReceivedProviderShare?.(id)
                ? providerShareDeviceName?.(id)
                : null;
              sources.push({
                deviceId: id,
                name: shareName ?? selectableDevices.find((item) => item.deviceId === id)?.name ?? null,
                catalogueKey,
              });
            }
            return sources.map(({ deviceId: id, name, catalogueKey }): [string, string | null, string?] => [
              id,
              name ?? null,
              catalogueKey,
            ]);
          })()
        : rememberedPluginEngineDeviceIds
            .filter((id) => id !== remoteDeviceId && id !== selfDeviceId && !isSharedTaskPeer(id))
            .map((id): [string, string | null, string?] => [
              id,
              selectableDevices.find((item) => item.deviceId === id)?.name
                ?? providerShareDeviceName?.(id)
                ?? null,
            ]),
  );
  const pluginEngineDevices = useMemo<readonly PluginEngineSource[]>(
    () => (JSON.parse(pluginEngineDevicesKey) as Array<[string, string | null, string?]>)
      .map(([id, name, catalogueKey]) => ({ deviceId: id, name, ...(catalogueKey ? { catalogueKey } : {}) })),
    [pluginEngineDevicesKey],
  );
  const pluginEngineCatalogueKeys = useMemo(
    () => pluginEngineDevices.map((device) => device.catalogueKey ?? device.deviceId),
    [pluginEngineDevices],
  );
  const { catalogues: devicePluginEngines, read: readDevicePluginEngines } = useDevicesPluginEngines(pluginEngineCatalogueKeys);
  const rememberedPluginEngineDevicesKey = useMemo(
    () => pluginEngineDevices
      .filter((device) => rememberedPluginEngineDeviceIds.includes(device.deviceId))
      .map((device) => device.catalogueKey ?? device.deviceId)
      .join('\n'),
    [rememberedPluginEngineDeviceIds, pluginEngineDevices],
  );
  useEffect(() => {
    if (!rememberedPluginEngineDevicesKey) return;
    for (const id of rememberedPluginEngineDevicesKey.split('\n')) readDevicePluginEngines(id);
  }, [rememberedPluginEngineDevicesKey, readDevicePluginEngines]);

  const remoteDisable = useRemoteProviderDisable();
  const pluginEngineChoices = useMemo<readonly PluginEngineChoice[]>(() => {
    const remoteChoices = remotePluginEngineChoices(
      pluginEngineDevices,
      devicePluginEngines,
      deviceDisplayName,
      localPluginEngines,
      remoteDeviceId ? undefined : remoteDisable,
    );
    if (remoteDeviceId) {
      const own: PluginEngineChoice[] = [...(remoteHostPluginEngines ?? [])];
      const base: PluginEngineChoice[] = remoteChoices.length ? [...own, ...remoteChoices] : own;
      if (routeIsPluginEngine && activeRoute.providerId && activeRoute.agentDeviceId && activeRoute.agentDeviceId !== remoteDeviceId) {
        if (!base.some((item) => item.providerId === activeRoute.providerId && item.deviceId === activeRoute.agentDeviceId)) {
          const catalogueKey = pluginEngineDevices.find((item) => item.deviceId === activeRoute.agentDeviceId)?.catalogueKey
            ?? activeRoute.agentDeviceId;
          const source = devicePluginEngines.get(catalogueKey)
            ?? (activeRoute.agentDeviceId === selfDeviceId && hostLocations === undefined ? localPluginEngines : []);
          const engine = findPluginEngine(source, activeRoute.providerId);
          if (engine) {
            const name = pluginEngineDevices.find((item) => item.deviceId === activeRoute.agentDeviceId)?.name
              ?? selectableDevices.find((item) => item.deviceId === activeRoute.agentDeviceId)?.name
              ?? providerShareDeviceName?.(activeRoute.agentDeviceId)
              ?? undefined;
            base.push({ ...engine, deviceId: activeRoute.agentDeviceId, deviceName: deviceDisplayName(activeRoute.agentDeviceId, name) });
          }
        }
      }
      return base;
    }
    return remoteChoices.length ? [...localPluginEngines, ...remoteChoices] : localPluginEngines;
  }, [
    remoteDeviceId,
    remoteHostPluginEngines,
    routeIsPluginEngine,
    activeRoute.providerId,
    activeRoute.agentDeviceId,
    selfDeviceId,
    hostLocations,
    localPluginEngines,
    devicePluginEngines,
    selectableDevices,
    providerShareDeviceName,
    pluginEngineDevices,
    remoteDisable,
  ]);
  const hasLocalPluginEnginesRef = useRef(false);
  hasLocalPluginEnginesRef.current = localPluginEngines.length > 0;
  const readPluginEngineCatalogues = useCallback(() => {
    if (remoteDeviceId) {
      refreshRemoteHostPluginEngines();
      readDevicePluginEngines();
      return;
    }
    if (hasLocalPluginEnginesRef.current) requestPluginEnginesRefresh();
    readDevicePluginEngines();
  }, [remoteDeviceId, refreshRemoteHostPluginEngines, readDevicePluginEngines]);

  const localGroups = !remoteDeviceId;
  const { config: localGroupsConfig } = useModelGroups(localGroups);
  const hostModelGroups = view?.modelGroups;
  const groupsAllowed = localGroups || (!!remoteDeviceId && !!hostModelGroups);
  const groupsConfig: ModelGroupsConfig = localGroups ? localGroupsConfig : hostModelGroups ?? MODEL_GROUPS_DEFAULTS;
  const lastUnified = useRef<GroupBotModelRouteOverride | null>(null);
  const groupPickSeq = useRef(0);

  const mounted = useRef(true);
  const saving = useRef(false);
  const onSettingsChangedRef = useRef(onSettingsChanged);
  onSettingsChangedRef.current = onSettingsChanged;
  const onReadErrorRef = useRef(onReadError);
  onReadErrorRef.current = onReadError;
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    setOptimisticAccess(null);
  }, [member.guestAccess, member.accessRevision]);

  useEffect(() => {
    if (!botId) {
      setView(null);
      setLoading(false);
      return;
    }
    const read = remoteDeviceId
      ? () => invokeBotSettings<GroupBotSettingsView>(remoteDeviceId, 'groupSettings.get', botId, { groupId: group.id })
      : typeof window.electronAPI.maker?.groupBotSettingsGet === 'function'
        ? () => window.electronAPI.maker.groupBotSettingsGet({ groupId: group.id, botId })
        : null;
    if (!read) {
      setView(null);
      setLoading(false);
      return;
    }
    const owner = getDataOwnerGeneration();
    let cancelled = false;
    setView(null);
    setLoading(true);
    setError('');
    void read()
      .then((next) => {
        if (cancelled || !mounted.current || !isDataOwnerGenerationCurrent(owner)) return;
        setView(next);
        setPromptDraft(next.settings.systemPrompt);
        onSettingsChangedRef.current?.({ settings: next.settings, runtime: next.runtime });
      })
      .catch(() => {
        if (cancelled || !mounted.current || !isDataOwnerGenerationCurrent(owner)) return;
        setError(t(chatErrorKey('REQUEST_FAILED')));
        onReadErrorRef.current?.();
      })
      .finally(() => {
        if (!cancelled && mounted.current && isDataOwnerGenerationCurrent(owner)) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [group.id, botId, remoteDeviceId, t]);

  const settings: GroupBotSettings = view?.settings ?? DEFAULT_GROUP_BOT_SETTINGS;
  const runtime = view?.runtime ?? DEFAULT_GROUP_BOT_RUNTIME_STATE;
  const serverAccess = optimisticAccess ?? member.guestAccess ?? 'chat';
  const guestEnabled = serverAccess !== 'none';
  const locked = disabled || busy || loading || !view || !member.isOwned || !botId || member.accessRevision === undefined;

  const humanMembers = useMemo(
    () => group.members.filter((m) => m.actorKind === 'human' && !m.isSelf && !!m.actorId),
    [group.members],
  );
  const filteredHumans = useMemo(() => {
    const q = memberQuery.trim().toLowerCase();
    if (!q) return humanMembers;
    return humanMembers.filter((m) => m.name.toLowerCase().includes(q));
  }, [humanMembers, memberQuery]);

  const saveLocal = useCallback(async (patch: GroupBotSettingsPatch): Promise<GroupBotSettingsView | null> => {
    if (!botId) return null;
    const write = remoteDeviceId
      ? () => invokeBotSettings<GroupBotSettingsView>(remoteDeviceId, 'groupSettings.set', botId, { groupId: group.id, patch })
      : typeof window.electronAPI.maker?.groupBotSettingsSet === 'function'
        ? () => window.electronAPI.maker.groupBotSettingsSet({ groupId: group.id, botId, patch })
        : null;
    if (!write) return null;
    const owner = getDataOwnerGeneration();
    const next = await write();
    if (!mounted.current || !isDataOwnerGenerationCurrent(owner)) return null;
    setView(next);
    if (patch.systemPrompt !== undefined) setPromptDraft(next.settings.systemPrompt);
    onSettingsChanged?.({ settings: next.settings, runtime: next.runtime });
    return next;
  }, [botId, group.id, remoteDeviceId, onSettingsChanged]);

  const syncServerAccess = useCallback(async (access: 'none' | 'chat' | 'tools'): Promise<boolean> => {
    if (!member.actorId || member.accessRevision === undefined) return false;
    const owner = getDataOwnerGeneration();
    setOptimisticAccess(access);
    const action: ChatGroupAction = {
      type: 'botAccess',
      actorId: member.actorId,
      access,
      expectedRevision: member.accessRevision,
    };
    const result = await window.electronAPI.maker.chatServer.manage({ groupId: group.id, action });
    if (!mounted.current || !isDataOwnerGenerationCurrent(owner)) return false;
    if (!result.ok) {
      setOptimisticAccess(null);
      setError(t(chatErrorKey(result.errorCode)));
      refreshBotGroups();
      return false;
    }
    refreshBotGroups();
    return true;
  }, [group.id, member.actorId, member.accessRevision, t]);

  const withBusy = useCallback(async (fn: () => Promise<void>) => {
    if (saving.current || locked) return;
    saving.current = true;
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch {
      if (mounted.current) setError(t(chatErrorKey('REQUEST_FAILED')));
    } finally {
      saving.current = false;
      if (mounted.current) setBusy(false);
    }
  }, [locked, t]);

  const handleProjectChange = (value: string) => {
    void withBusy(async () => {
      let patch: GroupBotSettingsPatch;
      if (value === PROJECT_FOLLOW) {
        patch = { projectMode: 'follow', projectDir: null };
      } else if (value === PROJECT_NONE) {
        patch = { projectMode: 'none', projectDir: null };
      } else {
        patch = { projectMode: 'project' as GroupBotProjectMode, projectDir: value };
      }
      await saveLocal(patch);
    });
  };

  const handleModelRouteChange = (nextRoute: GroupBotModelRouteOverride | null) => {
    void withBusy(async () => {
      await saveLocal({ modelRoute: nextRoute });
    });
  };

  const handleSavePrompt = () => {
    void withBusy(async () => {
      await saveLocal({ systemPrompt: promptDraft.trim() });
      setPromptOpen(false);
    });
  };

  const handleClearPrompt = () => {
    void withBusy(async () => {
      setPromptDraft('');
      await saveLocal({ systemPrompt: '' });
      setPromptOpen(false);
    });
  };

  const handleToggleGuestMemory = (checked: boolean) => {
    void withBusy(async () => {
      await saveLocal({ allowGuestMemory: checked });
    });
  };

  const handleToggleGuestEnabled = (checked: boolean) => {
    void withBusy(async () => {
      const target: 'none' | 'chat' | 'tools' = !checked
        ? 'none'
        : groupBotNeedsServerToolsGrant(settings.guestPermission)
          ? 'tools'
          : 'chat';
      await syncServerAccess(target);
    });
  };

  const handleWhoCanAskChange = (whoCanAsk: GroupBotWhoCanAsk) => {
    if (whoCanAsk === settings.whoCanAsk) return;
    void withBusy(async () => {
      await saveLocal({ whoCanAsk });
    });
  };

  const handleToggleTrustedMember = (actorId: string, checked: boolean) => {
    void withBusy(async () => {
      const set = new Set(settings.trustedMemberIds);
      if (checked) set.add(actorId);
      else set.delete(actorId);
      await saveLocal({ trustedMemberIds: [...set] });
    });
  };

  const handleGuestPermissionChange = (nextPermission: GroupBotGuestPermission) => {
    if (nextPermission === settings.guestPermission && (
      !guestEnabled || (groupBotNeedsServerToolsGrant(nextPermission) ? serverAccess === 'tools' : serverAccess === 'chat')
    )) return;
    void withBusy(async () => {
      if (nextPermission === 'same-as-owner' || nextPermission === 'auto') {
        const owner = getDataOwnerGeneration();
        const confirmed = await confirm({
          title: t(`${K}.permissionConfirm.${nextPermission}.title`, { name: member.name }),
          description: t(`${K}.permissionConfirm.${nextPermission}.description`, { name: member.name }),
          confirmText: t(`${K}.permissionConfirm.confirm`),
          cancelText: t('bots.cancel'),
          confirmVariant: 'destructive',
        });
        if (!confirmed || !mounted.current || !isDataOwnerGenerationCurrent(owner)) return;
      }
      const saved = await saveLocal({ guestPermission: nextPermission });
      if (!saved) return;
      if (guestEnabled) {
        const needed: 'chat' | 'tools' = groupBotNeedsServerToolsGrant(nextPermission) ? 'tools' : 'chat';
        if (serverAccess !== needed) {
          await syncServerAccess(needed);
        }
      }
    });
  };

  const handleToggleIdleLimit = (checked: boolean) => {
    void withBusy(async () => {
      await saveLocal({ idleGuestLimitEnabled: checked });
    });
  };

  const handleIdleLimitMaxChange = (value: string) => {
    const num = Number(value);
    if (!Number.isFinite(num) || num === settings.idleGuestLimitMax) return;
    void withBusy(async () => {
      await saveLocal({ idleGuestLimitMax: num });
    });
  };

  const handleResumeGuests = () => {
    if (!botId) return;
    const resume = remoteDeviceId
      ? () => invokeBotSettings<GroupBotSettingsView>(remoteDeviceId, 'groupSettings.resumeGuests', botId, { groupId: group.id })
      : typeof window.electronAPI.maker?.groupBotSettingsResumeGuests === 'function'
        ? () => window.electronAPI.maker.groupBotSettingsResumeGuests({ groupId: group.id, botId })
        : null;
    if (!resume) return;
    void withBusy(async () => {
      const owner = getDataOwnerGeneration();
      const next = await resume();
      if (!mounted.current || !isDataOwnerGenerationCurrent(owner)) return;
      setView(next);
      onSettingsChangedRef.current?.({ settings: next.settings, runtime: next.runtime });
    });
  };

  const projectValue = settings.projectMode === 'none'
    ? PROJECT_NONE
    : settings.projectMode === 'project' && settings.projectDir
      ? settings.projectDir
      : PROJECT_FOLLOW;
  const effectiveProjectName = baseNameOf(view?.effectiveProjectDir);
  const projectOptions: SelectOption[] = useMemo(() => {
    const followLabel = effectiveProjectName
      ? t(`${K}.project.followWith`, { name: effectiveProjectName })
      : t(`${K}.project.followNone`);
    const list: SelectOption[] = [
      { value: PROJECT_FOLLOW, label: followLabel },
      { value: PROJECT_NONE, label: t(`${K}.project.none`) },
    ];
    const seen = new Set<string>();
    for (const p of view?.availableProjects ?? []) {
      if (seen.has(p.path)) continue;
      seen.add(p.path);
      list.push({ value: p.path, label: p.name });
    }
    if (settings.projectMode === 'project' && settings.projectDir && !seen.has(settings.projectDir)) {
      list.push({ value: settings.projectDir, label: baseNameOf(settings.projectDir) });
    }
    return list;
  }, [effectiveProjectName, settings.projectDir, settings.projectMode, t, view?.availableProjects]);

  const showPluginEngines = pluginEngineChoices.length > 0 || pluginEngineDevices.length > 0 || routeIsPluginEngine;
  const selectPluginModel = (selection: PluginEngineSelection, modelGroup?: string) => {
    const nextAgentDeviceId = selection.deviceId && selection.deviceId !== remoteDeviceId
      ? selection.deviceId
      : null;
    handleModelRouteChange({
      agentKind: 'acp',
      model: selection.modelId || PLUGIN_ENGINE_DEFAULT_MODEL,
      providerId: selection.providerId,
      agentDeviceId: nextAgentDeviceId,
      effort: selection.effort ?? null,
      fastMode: false,
      modelGroup: modelGroup ?? null,
    });
  };
  const pickModelGroup = async (selection: ModelGroupSelection) => {
    const seq = ++groupPickSeq.current;
    const targetGroup = groupsConfig.routes.find((route) => route.id === selection.id);
    const name = targetGroup?.name ?? '';
    const canUseGroupKind = (kind: 'cc' | 'codex' | 'pi' | 'acp'): boolean =>
      kind === 'acp' ? true : visibleVendors.includes(kind);
    if (!localGroups) {
      const source = targetGroup?.candidates.find((candidate) => !candidate.off && canUseGroupKind(candidate.agentKind));
      if (!source && !activeRoute.model) {
        toast.warning(t('modelGroups.picker.chooseUnavailable', { name }));
        return;
      }
      handleModelRouteChange(source ? {
        agentKind: agentKindOfVendor(source.agentKind),
        model: source.model,
        providerId: source.providerId ?? null,
        agentDeviceId: source.agentDeviceId && source.agentDeviceId !== remoteDeviceId ? source.agentDeviceId : null,
        effort: targetGroup?.effort ?? null,
        fastMode: false,
        modelGroup: selection.id,
      } : {
        ...activeRoute,
        modelGroup: selection.id,
      });
      return;
    }
    const result = await previewModelGroup(selection);
    if (!mounted.current || seq !== groupPickSeq.current) return;
    if (result?.outcome !== 'routed' || !canUseGroupKind(result.route.agentKind)) {
      toast.warning(t('modelGroups.picker.chooseUnavailable', { name }));
      return;
    }
    const { route } = result;
    handleModelRouteChange({
      agentKind: agentKindOfVendor(route.agentKind),
      model: route.model,
      providerId: route.providerId ?? null,
      agentDeviceId: route.agentDeviceId ?? null,
      effort: route.effort || null,
      fastMode: false,
      modelGroup: selection.id,
    });
  };

  const permissionChoices: ReadonlyArray<{
    value: GroupBotGuestPermission;
    title: string;
    hint: string;
    recommended?: boolean;
  }> = [
    { value: 'chat', title: `${K}.guestPerm.chatTitle`, hint: `${K}.guestPerm.chatHint` },
    { value: 'read-only-project', title: `${K}.guestPerm.readOnlyTitle`, hint: `${K}.guestPerm.readOnlyHint`, recommended: true },
    { value: 'auto', title: `${K}.guestPerm.autoTitle`, hint: `${K}.guestPerm.autoHint` },
    { value: 'same-as-owner', title: `${K}.guestPerm.sameAsOwnerTitle`, hint: `${K}.guestPerm.sameAsOwnerHint` },
  ];

  const effectivePermissions = useMemo(
    () => deriveGroupBotEffectivePermissions({
      serverAccess,
      settings,
      runtime,
      effectiveProjectDir: view?.effectiveProjectDir ?? null,
    }),
    [serverAccess, settings, runtime, view?.effectiveProjectDir],
  );
  const formatEffectiveLevel = (level: GroupBotEffectiveLevel, memoryRead = false) => {
    const base = t(`${K}.effectivePermissions.levels.${level}`);
    return memoryRead ? `${base} · ${t(`${K}.effectivePermissions.memoryTag`)}` : base;
  };
  const degradedNoticeText = effectivePermissions.degradedReason === 'guests-paused'
    ? t(`${K}.effectivePermissions.degraded.guestsPaused`)
    : effectivePermissions.degradedReason === 'server-tools-local-chat'
      ? t(`${K}.effectivePermissions.degraded.serverToolsLocalChat`)
      : effectivePermissions.degradedReason === 'read-only-no-project'
        ? t(`${K}.effectivePermissions.degraded.readOnlyNoProject`)
        : null;
  const effectivePermissionRows: ReadonlyArray<{ id: string; label: string; value: string; muted?: boolean }> = [
    {
      id: 'owner',
      label: t(`${K}.effectivePermissions.rows.owner.label`),
      value: t(`${K}.effectivePermissions.rows.owner.value`),
    },
    {
      id: 'trustedMembers',
      label: effectivePermissions.trustedMembers.mode === 'trusted'
        ? t(`${K}.effectivePermissions.rows.trustedMembers.labelTrusted`, { count: effectivePermissions.trustedMembers.count })
        : t(`${K}.effectivePermissions.rows.trustedMembers.labelAll`),
      value: formatEffectiveLevel(effectivePermissions.trustedMembers.level, effectivePermissions.trustedMembers.memoryRead),
    },
    {
      id: 'otherMembers',
      label: t(`${K}.effectivePermissions.rows.otherMembers.label`),
      value: formatEffectiveLevel(effectivePermissions.otherMembers.level, effectivePermissions.otherMembers.memoryRead),
      muted: effectivePermissions.otherMembers.level === 'ignored' || effectivePermissions.otherMembers.level === 'disabled',
    },
    {
      id: 'ownCompanions',
      label: t(`${K}.effectivePermissions.rows.ownCompanions.label`),
      value: t(`${K}.effectivePermissions.rows.ownCompanions.value`),
    },
    {
      id: 'otherBotsAndAssistant',
      label: t(`${K}.effectivePermissions.rows.otherBotsAndAssistant.label`),
      value: t(`${K}.effectivePermissions.rows.otherBotsAndAssistant.value`, {
        level: formatEffectiveLevel(effectivePermissions.otherBotsAndAssistant.otherBotsLevel),
      }),
    },
  ];

  const promptPreview = settings.systemPrompt.trim()
    ? settings.systemPrompt.trim().replace(/\s+/g, ' ').slice(0, 60)
    : t(`${K}.systemPrompt.empty`);

  if (loading && !view) {
    return (
      <div className="flex items-center justify-center py-8" data-testid="chat-group-bot-controls-loading">
        <Spinner size={16} className="text-[var(--text-tertiary)]" />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6" data-testid="chat-group-bot-controls">
      {error && <SettingsNotice tone="error">{error}</SettingsNotice>}

      <SettingsSection title={t(`${K}.runtimeSectionTitle`)}>
        <SettingsCard className="flex flex-col gap-3.5 px-4 py-3.5">
          <div className="grid grid-cols-1 gap-3">
            <div className="flex flex-col gap-1.5">
              <span className="text-12 leading-[1.5] text-[var(--text-secondary)]">{t(`${K}.project.label`)}</span>
              <Select
                label={t(`${K}.project.label`)}
                value={projectValue}
                options={projectOptions}
                width="full"
                disabled={locked}
                onValueChange={handleProjectChange}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <span className="text-12 leading-[1.5] text-[var(--text-secondary)]">{t(`${K}.model.label`)}</span>
              <ModelRouteSelector
                purpose="im-config"
                deviceId={remoteDeviceId ?? undefined}
                agentDeviceId={routeIsPluginEngine ? undefined : activeRoute.agentDeviceId}
                fastModeConfigurable={false}
                fastMode={routeIsPluginEngine ? false : Boolean(activeRoute.fastMode)}
                unifiedPanel
                unifiedAgents={unifiedAgents}
                pluginEngines={showPluginEngines ? {
                  engines: pluginEngineChoices,
                  active: routeIsPluginEngine && activeRoute.model
                    ? {
                        providerId: activeRoute.providerId!,
                        ...(activeRoute.agentDeviceId ? { deviceId: activeRoute.agentDeviceId } : {}),
                        modelId: activeRoute.model,
                        ...(isPluginEngineEffort(activeRoute.effort) ? { effort: activeRoute.effort } : {}),
                      }
                    : null,
                  readCatalogue: readPluginEngineCatalogues,
                  onSelect: (selection) => selectPluginModel(selection),
                  onSelectMerged: selectPluginModel,
                } : undefined}
                {...(groupsAllowed ? {
                  modelGroups: {
                    config: groupsConfig,
                    memberPinned: !!activeRoute.providerId && !activeRoute.modelGroup,
                    active: activeRoute.modelGroup && groupsConfig.routes.some((item) => item.id === activeRoute.modelGroup)
                      ? { type: 'route' as const, id: activeRoute.modelGroup }
                      : null,
                    onSelect: (selection: ModelGroupSelection) => { void pickModelGroup(selection); },
                    ...(localGroups ? {
                      onAttach: (selection: ModelGroupSelection) => {
                        const last = lastUnified.current;
                        lastUnified.current = null;
                        if (!last) return;
                        handleModelRouteChange({ ...last, modelGroup: selection.id });
                      },
                      onManage: () => { window.location.hash = '#/settings?tab=model-groups'; },
                    } : {}),
                  },
                } : {})}
                fallbackOption={{
                  active: !customizedRoute,
                  label: t(`${K}.model.followBot`),
                  badge: t('newChat.modelSelector.follow.badgeDefault'),
                  onSelect: () => handleModelRouteChange(null),
                }}
                reselectEmitsChange
                onUnifiedSelect={({ engine, modelId, providerId, effort, fast, agentDevice }) => {
                  const nextAgentDeviceId = agentDevice?.deviceId && agentDevice.deviceId !== remoteDeviceId
                    ? agentDevice.deviceId
                    : null;
                  const nextRoute: GroupBotModelRouteOverride = {
                    agentKind: agentKindOfVendor(engine),
                    model: modelId,
                    providerId: providerId ?? null,
                    agentDeviceId: nextAgentDeviceId,
                    effort: effort ?? null,
                    fastMode: Boolean(fast),
                    modelGroup: null,
                  };
                  lastUnified.current = nextRoute;
                  handleModelRouteChange(nextRoute);
                }}
                modelId={activeRoute.model}
                effort={activeRoute.effort ?? ''}
                onModelChange={(modelId) => handleModelRouteChange({ ...activeRoute, model: modelId, modelGroup: null })}
                onEffortChange={(effort) => {
                  if (!activeRoute.model) return;
                  handleModelRouteChange({ ...activeRoute, effort });
                }}
                onProviderChange={(providerId, modelId, reconciledEffort) => {
                  const nextModel = modelId ?? activeRoute.model;
                  if (!nextModel) return;
                  handleModelRouteChange({
                    ...activeRoute,
                    providerId: providerId ?? null,
                    model: nextModel,
                    effort: reconciledEffort || null,
                    modelGroup: null,
                  });
                }}
                vendorKey={vendorKeyFor(activeRoute.agentKind)}
                currentProviderId={routeIsPluginEngine ? null : (activeRoute.providerId ?? null)}
                switching={locked}
                triggerVariant="field"
                popoverSide="bottom"
                ariaContext={`${t(`${K}.model.label`)} · ${member.name}`}
              />
              {customizedRoute && (
                <div>
                  <button
                    type="button"
                    disabled={locked}
                    onClick={() => handleModelRouteChange(null)}
                    className="text-12 leading-[1.45] text-[var(--text-secondary)] underline-offset-2 hover:text-[var(--text-primary)] hover:underline disabled:opacity-50"
                  >
                    {t(`${K}.model.resetToBot`)}
                  </button>
                </div>
              )}
            </div>
          </div>

          <div className="rounded-lg border border-[var(--border-default)] bg-[var(--surface-hover-soft)]/50 px-3 py-2.5">
            <div className="flex items-start justify-between gap-2.5">
              <div className="min-w-0 flex-1">
                <p className="text-13 font-medium leading-[1.43] text-[var(--text-primary)]">
                  {t(`${K}.systemPrompt.label`)}
                </p>
                <p className="mt-0.5 truncate text-12 leading-[1.45] text-[var(--text-secondary)]">
                  {promptPreview}
                </p>
              </div>
              <Button
                variant="secondary"
                size="sm"
                disabled={locked}
                onClick={() => {
                  setPromptDraft(settings.systemPrompt);
                  setPromptOpen((open) => !open);
                }}
              >
                {promptOpen ? t(`${K}.systemPrompt.collapse`) : t(`${K}.systemPrompt.edit`)}
              </Button>
            </div>
            <Collapse open={promptOpen}>
              <div className="mt-2.5 flex flex-col gap-2">
                <textarea
                  value={promptDraft}
                  maxLength={GROUP_BOT_SYSTEM_PROMPT_MAX_CHARS}
                  rows={4}
                  disabled={locked}
                  placeholder={t(`${K}.systemPrompt.placeholder`)}
                  onChange={(event) => setPromptDraft(event.currentTarget.value)}
                  className="w-full resize-y rounded-lg border border-[var(--border-default)] bg-[var(--surface)] px-3 py-2 text-13 leading-[1.5] text-[var(--text-primary)] placeholder:text-[var(--text-placeholder)] outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                />
                <div className="flex items-center justify-between gap-2">
                  <span className="text-11 tabular-nums text-[var(--text-tertiary)]">
                    {promptDraft.length} / {GROUP_BOT_SYSTEM_PROMPT_MAX_CHARS}
                  </span>
                  <div className="flex items-center gap-2">
                    {settings.systemPrompt.trim() && (
                      <Button variant="secondary" size="xs" disabled={locked} onClick={handleClearPrompt}>
                        {t(`${K}.systemPrompt.clear`)}
                      </Button>
                    )}
                    <Button
                      variant="cta"
                      size="xs"
                      disabled={locked || promptDraft.trim() === settings.systemPrompt.trim()}
                      onClick={handleSavePrompt}
                    >
                      {t('bots.groupChat.server.settings.save')}
                    </Button>
                  </div>
                </div>
              </div>
            </Collapse>
          </div>

          <label className="grid cursor-pointer grid-cols-[auto_minmax(0,1fr)] items-start gap-2.5 pt-0.5">
            <Checkbox
              className="mt-0.5"
              checked={settings.allowGuestMemory}
              disabled={locked}
              onChange={(event) => handleToggleGuestMemory(event.currentTarget.checked)}
            />
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="text-13 font-medium leading-[1.43] text-[var(--text-primary)]">
                {t(`${K}.memory.label`)}
              </span>
              <span className="text-12 leading-[1.45] text-[var(--text-secondary)]">
                {t(`${K}.memory.hint`, { name: member.name })}
              </span>
            </span>
          </label>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title={t(`${K}.guestSectionTitle`, { name: member.name })}
        caption={
          remoteTarget
            ? remoteTarget.deviceName
              ? t(`${K}.scopeCaptionRemote`, { device: remoteTarget.deviceName })
              : t(`${K}.scopeCaptionRemoteUnknown`)
            : t(`${K}.scopeCaption`)
        }
      >
        <SettingsCard className="flex flex-col gap-4 px-4 py-3.5">
          <label className="grid cursor-pointer grid-cols-[auto_minmax(0,1fr)] items-start gap-2.5">
            <Checkbox
              className="mt-0.5"
              checked={guestEnabled}
              disabled={locked}
              onChange={(event) => handleToggleGuestEnabled(event.currentTarget.checked)}
            />
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="text-13 font-medium leading-[1.43] text-[var(--text-primary)]">
                {t(`${K}.guestEnabled.label`)}
              </span>
              <span className="text-12 leading-[1.45] text-[var(--text-secondary)]">
                {t(`${K}.guestEnabled.hint`, { name: member.name })}
              </span>
            </span>
          </label>

          <Collapse open={guestEnabled}>
            <div className="flex flex-col gap-4 border-t border-[var(--border-default)] pt-3.5">
              <div className="flex flex-col gap-2" role="radiogroup" aria-label={t(`${K}.whoCanAsk.label`)}>
                <span className="text-12 font-medium leading-[1.45] text-[var(--text-secondary)]">
                  {t(`${K}.whoCanAsk.label`)}
                </span>
                {(['all', 'trusted'] as const).map((option) => {
                  const selected = settings.whoCanAsk === option;
                  return (
                    <button
                      key={option}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      disabled={locked}
                      onClick={() => handleWhoCanAskChange(option)}
                      className="flex items-start gap-2.5 rounded-lg py-0.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:opacity-50"
                    >
                      <span
                        aria-hidden
                        className={cn(
                          'relative mt-0.5 h-[16px] w-[16px] shrink-0 rounded-full border-[1.5px] transition-colors duration-[var(--motion-fast)]',
                          selected
                            ? 'border-[var(--switch-track-on)] after:absolute after:inset-[3px] after:rounded-full after:bg-[var(--switch-track-on)]'
                            : 'border-[var(--text-tertiary)]',
                        )}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block text-13 leading-[1.43] text-[var(--text-primary)]">
                          {t(`${K}.whoCanAsk.${option}Title`)}
                        </span>
                        <span className="block text-12 leading-[1.45] text-[var(--text-secondary)]">
                          {t(`${K}.whoCanAsk.${option}Hint`)}
                        </span>
                      </span>
                    </button>
                  );
                })}

                <Collapse open={settings.whoCanAsk === 'trusted'}>
                  <div className="mt-1.5 flex flex-col gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--surface-hover-soft)]/40 p-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-12 text-[var(--text-secondary)]">
                        {t(`${K}.whoCanAsk.selectedCount`, { count: settings.trustedMemberIds.length })}
                      </span>
                    </div>
                    {humanMembers.length > 6 && (
                      <SearchInput
                        value={memberQuery}
                        onChange={setMemberQuery}
                        placeholder={t(`${K}.whoCanAsk.searchPlaceholder`)}
                      />
                    )}
                    {filteredHumans.length === 0 ? (
                      <p className="py-2 text-center text-12 text-[var(--text-tertiary)]">
                        {t(`${K}.whoCanAsk.empty`)}
                      </p>
                    ) : (
                      <div className="flex max-h-44 flex-col gap-1 overflow-y-auto pr-1">
                        {filteredHumans.map((person) => {
                          const actorId = person.actorId!;
                          const checked = settings.trustedMemberIds.includes(actorId);
                          return (
                            <label
                              key={actorId}
                              className="flex cursor-pointer items-center gap-2 rounded-lg px-1.5 py-1 hover:bg-[var(--surface-hover-soft)]"
                            >
                              <Checkbox
                                checked={checked}
                                disabled={locked}
                                onChange={(event) => handleToggleTrustedMember(actorId, event.currentTarget.checked)}
                              />
                              <BotAvatar bot={person} size="xs" />
                              <span className="min-w-0 flex-1 truncate text-12 text-[var(--text-primary)]">
                                {person.name}
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </Collapse>
              </div>

              <div className="flex flex-col gap-2" role="radiogroup" aria-label={t(`${K}.guestPerm.label`)}>
                <span className="text-12 font-medium leading-[1.45] text-[var(--text-secondary)]">
                  {t(`${K}.guestPerm.label`)}
                </span>
                {permissionChoices.map((choice) => {
                  const selected = settings.guestPermission === choice.value;
                  return (
                    <button
                      key={choice.value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      disabled={locked}
                      onClick={() => handleGuestPermissionChange(choice.value)}
                      className="flex items-start gap-2.5 rounded-lg py-0.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:opacity-50"
                    >
                      <span
                        aria-hidden
                        className={cn(
                          'relative mt-0.5 h-[16px] w-[16px] shrink-0 rounded-full border-[1.5px] transition-colors duration-[var(--motion-fast)]',
                          selected
                            ? 'border-[var(--switch-track-on)] after:absolute after:inset-[3px] after:rounded-full after:bg-[var(--switch-track-on)]'
                            : 'border-[var(--text-tertiary)]',
                        )}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="flex flex-wrap items-center gap-1.5 text-13 leading-[1.43] text-[var(--text-primary)]">
                          <span>{t(choice.title)}</span>
                          {choice.recommended && (
                            <span className="rounded bg-[var(--surface-hover-soft)] px-1.5 py-px text-11 font-medium text-[var(--text-secondary)]">
                              {t(`${K}.guestPerm.recommendedTag`)}
                            </span>
                          )}
                        </span>
                        <span className="mt-0.5 block text-12 leading-[1.45] text-[var(--text-secondary)]">
                          {t(choice.hint, { name: member.name })}
                        </span>
                      </span>
                    </button>
                  );
                })}
                {settings.guestPermission === 'read-only-project' && !view?.effectiveProjectDir && (
                  <p className="pl-6 text-12 leading-[1.45] text-[var(--warning-fg)]">
                    {t(`${K}.guestPerm.readOnlyNoProjectHint`)}
                  </p>
                )}
                {settings.guestPermission === 'same-as-owner' && (
                  <p className="pl-6 text-12 leading-[1.45] text-[var(--text-danger)]">
                    {t(`${K}.guestPerm.sameAsOwnerWarning`, { name: member.name })}
                  </p>
                )}
              </div>

              <div className="flex flex-col gap-2 border-t border-[var(--border-default)] pt-3">
                <label className="grid cursor-pointer grid-cols-[auto_minmax(0,1fr)] items-start gap-2.5">
                  <Checkbox
                    className="mt-0.5"
                    checked={settings.idleGuestLimitEnabled}
                    disabled={locked}
                    onChange={(event) => handleToggleIdleLimit(event.currentTarget.checked)}
                  />
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="text-13 leading-[1.43] text-[var(--text-primary)]">
                      {t(`${K}.idleLimit.label`)}
                    </span>
                    <span className="text-12 leading-[1.45] text-[var(--text-secondary)]">
                      {t(`${K}.idleLimit.hint`, { limit: settings.idleGuestLimitMax })}
                    </span>
                  </span>
                </label>

                {settings.idleGuestLimitEnabled && (
                  <div className="flex flex-wrap items-center gap-2 pl-6">
                    <span className="text-12 text-[var(--text-secondary)]">{t(`${K}.idleLimit.maxLabel`)}</span>
                    <Select
                      size="compact"
                      width="sm"
                      label={t(`${K}.idleLimit.maxLabel`)}
                      value={String(settings.idleGuestLimitMax)}
                      disabled={locked}
                      options={IDLE_LIMIT_CHOICES.map((n) => ({
                        value: String(n),
                        label: t(`${K}.idleLimit.countOption`, { count: n }),
                      }))}
                      onValueChange={handleIdleLimitMaxChange}
                    />
                  </div>
                )}

                {runtime.guestPaused && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--surface-hover-soft)]/60 px-3 py-2">
                    <span className="text-12 leading-[1.45] text-[var(--warning-fg)]" role="status">
                      {t(`${K}.idleLimit.pausedNotice`, { count: runtime.consecutiveGuestReplies })}
                    </span>
                    <Button variant="secondary" size="xs" disabled={locked} onClick={handleResumeGuests}>
                      {t(`${K}.idleLimit.resume`)}
                    </Button>
                  </div>
                )}
              </div>
            </div>
          </Collapse>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title={t(`${K}.effectivePermissions.title`)}
        caption={t(`${K}.effectivePermissions.note`)}
        testId="chat-group-effective-permissions"
      >
        <SettingsCard>
          {degradedNoticeText && (
            <div
              role="status"
              data-testid="chat-group-effective-permissions-degraded"
              className="border-b border-[var(--border-default)] bg-[var(--surface-hover-soft)]/60 px-4 py-2.5 text-12 leading-[1.45] text-[var(--warning-fg)]"
            >
              {degradedNoticeText}
            </div>
          )}
          {effectivePermissionRows.map((row) => (
            <div
              key={row.id}
              data-testid={`chat-group-effective-permissions-row-${row.id}`}
              className={cn(SETTINGS_DIVIDER, 'flex flex-col gap-0.5 px-4 py-2.5')}
            >
              <span className="text-13 font-medium leading-[1.43] text-[var(--text-primary)] tabular-nums">
                {row.label}
              </span>
              <span
                className={cn(
                  'text-12 leading-[1.45] [overflow-wrap:anywhere]',
                  row.muted ? 'text-[var(--text-tertiary)]' : 'text-[var(--text-secondary)]',
                )}
              >
                {row.value}
              </span>
            </div>
          ))}
        </SettingsCard>
      </SettingsSection>
    </div>
  );
}

type RemoteSupportState = 'checking' | 'ready' | 'unsupported' | 'failed';

export function RemoteGroupBotControls({
  group,
  member,
  deviceId,
  remoteBotId,
  deviceName,
  online,
  controlOff,
  disabled = false,
  onSettingsChanged,
}: {
  group: BotGroupSummary;
  member: BotGroupSummary['members'][number];
  deviceId: string;
  remoteBotId?: string;
  deviceName: string;
  online: boolean;
  controlOff: boolean;
  disabled?: boolean;
  onSettingsChanged?: (entry: GroupBotSettingsEntry) => void;
}) {
  const { t } = useTranslation();
  const effectiveBotId = remoteBotId ?? member.botId;
  const deviceLabel = deviceName.trim() || t('bots.cloud.unknownDevice');
  const canInvoke = typeof window.electronAPI.deviceLink?.invoke === 'function';
  const [support, setSupport] = useState<RemoteSupportState>('checking');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!online || controlOff || !canInvoke) return;
    const owner = getDataOwnerGeneration();
    let cancelled = false;
    setSupport('checking');
    void (async () => {
      try {
        if (!(await hostDeclaresBotSettings(deviceId))) {
          if (!cancelled && isDataOwnerGenerationCurrent(owner)) setSupport('unsupported');
          return;
        }
        const caps = await readBotSettingsCaps(deviceId);
        if (cancelled || !isDataOwnerGenerationCurrent(owner)) return;
        const supported = caps.ops.includes('groupSettings.get')
          && caps.ops.includes('groupSettings.set')
          && caps.ops.includes('groupSettings.resumeGuests');
        setSupport(supported ? 'ready' : 'unsupported');
      } catch (err) {
        if (cancelled || !isDataOwnerGenerationCurrent(owner)) return;
        setSupport(extractIpcError(err)?.code === 'UNSUPPORTED_CAPABILITY' ? 'unsupported' : 'failed');
      }
    })();
    return () => { cancelled = true; };
  }, [deviceId, online, controlOff, canInvoke, attempt]);

  if (!online) {
    return (
      <div className="flex flex-col gap-4" data-testid="remote-group-bot-controls-fallback">
        <SettingsNotice>{t(`${K}.remoteOfflineNotice`, { device: deviceLabel })}</SettingsNotice>
        <ChatBotAccessField groupId={group.id} member={member} disabled={disabled} />
      </div>
    );
  }

  if (controlOff) {
    return (
      <div className="flex flex-col gap-4" data-testid="remote-group-bot-controls-fallback">
        <SettingsNotice>{t(`${K}.remoteControlOffNotice`, { device: deviceLabel })}</SettingsNotice>
        <ChatBotAccessField groupId={group.id} member={member} disabled={disabled} />
      </div>
    );
  }

  if (!canInvoke) {
    return <ChatBotAccessField groupId={group.id} member={member} disabled={disabled} />;
  }

  if (support === 'checking') {
    return (
      <div className="flex items-center justify-center py-8" data-testid="remote-group-bot-controls-loading">
        <Spinner size={16} className="text-[var(--text-tertiary)]" />
      </div>
    );
  }

  if (support === 'ready') {
    return (
      <ChatGroupBotControls
        key={`${deviceId}:${effectiveBotId}`}
        group={group}
        member={member}
        remoteTarget={{ deviceId, botId: effectiveBotId, deviceName: deviceLabel }}
        disabled={disabled}
        onSettingsChanged={onSettingsChanged}
        onReadError={() => setSupport('failed')}
      />
    );
  }

  if (support === 'unsupported') {
    return (
      <div className="flex flex-col gap-4" data-testid="remote-group-bot-controls-fallback">
        <SettingsNotice>{t(`${K}.remoteUnsupportedNotice`, { device: deviceLabel })}</SettingsNotice>
        <ChatBotAccessField groupId={group.id} member={member} disabled={disabled} />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4" data-testid="remote-group-bot-controls-fallback">
      <SettingsNotice
        tone="error"
        action={(
          <Button variant="secondary" size="xs" onClick={() => setAttempt((value) => value + 1)}>
            {t(`${K}.remoteRetry`)}
          </Button>
        )}
      >
        {t(`${K}.remoteLoadFailedNotice`, { device: deviceLabel })}
      </SettingsNotice>
      <ChatBotAccessField groupId={group.id} member={member} disabled={disabled} />
    </div>
  );
}

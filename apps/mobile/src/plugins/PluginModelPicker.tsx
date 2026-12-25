import { ALL_PLUGIN_PICKER_AGENTS, usePluginPickerEngines } from "./usePluginPickerEngines";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, Platform } from "react-native";
import { useTranslation } from "react-i18next";
import type {
  PluginModelPickerRequest,
  PluginModelSelection,
} from "@cindy/device-link";
import { useDeviceLink } from "@/device-link/DeviceLinkContext";
import { useDeviceProviders } from "@/device-link/useDeviceProviders";
import { useMobileMakerTransport } from "@/device-link/useMobileMakerTransport";
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
} from "@/auth/authOwnerGeneration";
import { useRemoteAgentCatalogs } from '@/session/useRemoteAgentCatalogs';
import { ModelPickerSheet } from "@/session/ModelPickerSheet";
import {
  resolveHostModelGroup,
  useHostModelGroupPickerOptions,
  useHostModelGroupsPayload,
} from "@/session/hostModelGroups";
import type { MobileModelMemoryAccessors } from "@/session/draftModelMemory";
import type { MobileModelConfiguration } from "@/session/unifiedMobileModels";
import {
  buildAgentCapabilitiesCacheKey,
  getCachedAgentCapabilities,
} from "@/session/agentCapabilitiesCache";
import { loadMobileAgentCapabilities } from "@/session/loadMobileAgentCapabilities";
import type { MobileAgentCapabilities } from "@/session/agentCapabilities";
import {
  isPluginEngineEffort,
  PLUGIN_ENGINE_DEFAULT_MODEL,
  type MobilePluginEngineSelection,
} from "@/session/pluginEngines";

const modelMemoryKey = (...parts: string[]) => JSON.stringify(parts);

export function PluginModelPicker({
  request,
  deviceId,
  onAnswer,
  pushRefreshActive = true,
}: {
  request: PluginModelPickerRequest;
  deviceId: string;
  onAnswer(
    route: PluginModelSelection | null,
  ): Promise<{ handled: boolean; accepted: boolean }>;
  pushRefreshActive?: boolean;
}) {
  const { t } = useTranslation();
  const link = useDeviceLink();
  const providers = useDeviceProviders(deviceId, true),
    maker = useMobileMakerTransport(deviceId);
  const [capabilities, setCapabilities] =
    useState<MobileAgentCapabilities | null>(null);
  const [busy, setBusy] = useState(false);
  const [selection, setSelection] = useState<MobileModelConfiguration | null>(() =>
    request.initial && request.initial.agentKind !== "acp" ? {
      agent: request.initial.agentKind === "cc" ? "claude-code" : request.initial.agentKind,
      providerId: request.initial.providerId,
      modelId: request.initial.model,
      effort: request.initial.effort,
      fast: request.initial.fastMode,
    } : null,
  );
  const [pluginEngineSelection, setPluginEngineSelection] =
    useState<MobilePluginEngineSelection | null>(() =>
      request.initial?.agentKind === "acp" && (!request.initial.agentDeviceId || request.allowRemote)
        ? {
            deviceId: request.initial.agentDeviceId ?? null,
            providerId: request.initial.providerId,
            modelId: request.initial.model || PLUGIN_ENGINE_DEFAULT_MODEL,
            ...(isPluginEngineEffort(request.initial.effort)
              ? { effort: request.initial.effort }
              : {}),
          }
        : null,
    );
  const [agentDeviceId, setAgentDeviceId] = useState<string | null>(
    request.initial?.agentKind === "acp" ? null : (request.initial?.agentDeviceId ?? null),
  );
  const [selectedModelGroup, setSelectedModelGroup] = useState<string | null>(
    request.initial?.modelGroup ?? null,
  );
  const hostModelGroupsPayload = useHostModelGroupsPayload(deviceId, maker, true, link.connectionEpoch);
  const keepDeviceIds = [...new Set([agentDeviceId, pluginEngineSelection?.deviceId].filter((id): id is string => !!id))];
  const remoteCatalogs = useRemoteAgentCatalogs({ enabled: request.allowRemote === true, controlledDeviceId: deviceId,
    keepDeviceIds });
  const pluginEngines = usePluginPickerEngines({
    maker, deviceId, pickerOpen: true, activePlugin: !!pluginEngineSelection,
    activeDeviceId: pluginEngineSelection?.deviceId ?? null,
    allowRemote: request.allowRemote === true, pushRefreshActive, remoteCatalogs,
  });
  const remoteSupported = request.allowRemote
    ? { catalogs: remoteCatalogs, selectedDeviceId: agentDeviceId, hostDeviceId: deviceId }
    : undefined;
  const modelMemory = useRequestModelMemory();
  const owner = useRef(getMobileAuthOwner()).current,
    alive = useRef(true),
    lock = useRef(false),
    finished = useRef(false);
  const onAnswerRef = useRef(onAnswer);
  onAnswerRef.current = onAnswer;
  const current = useCallback(
    () => alive.current && isMobileAuthOwnerCurrent(owner),
    [owner],
  );
  const agent =
    selection?.agent ?? "codex";
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    let cancelled = false;
    const cached = getCachedAgentCapabilities(buildAgentCapabilitiesCacheKey(deviceId, agent));
    if (cached) setCapabilities(cached);
    void loadMobileAgentCapabilities({
      deviceId,
      agentKind: agent,
      openLink: link.openLink,
      getCapabilities: (kind) => maker.getCapabilities(kind as typeof agent),
      isCurrent: () => !cancelled && current(),
    })
      .then((result) => {
        if (!cancelled && current()) setCapabilities(result);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [deviceId, link.openLink, maker, agent]);
  const answer = useCallback(async (route: PluginModelSelection | null) => {
    if (lock.current || finished.current || !current()) return false;
    lock.current = true;
    setBusy(true);
    try {
      const result = await onAnswerRef.current(route);
      if (result.accepted) {
        finished.current = true;
        return true;
      }
      if (current()) Alert.alert(t("plugins.modelsUnavailable"));
    } catch {
      if (current()) Alert.alert(t("plugins.modelsUnavailable"));
    } finally {
      lock.current = false;
      if (current()) setBusy(false);
    }
    return false;
  }, [current, t]);
  const pickModelGroupRoute = useCallback(async (
    id: string,
    overrides?: { effort?: string; fastMode?: boolean | "ultrafast" },
  ): Promise<boolean> => {
    const result = await resolveHostModelGroup(
      maker,
      id,
      overrides ? { effort: overrides.effort || undefined, fastMode: overrides.fastMode } : undefined,
      request.allowRemote ? undefined : { agentDeviceId: null },
    );
    if (!current()) return false;
    if (!result || result.outcome !== "routed") {
      Alert.alert(t("models.modelGroups.picker.chooseUnavailable", { name: result?.groupName ?? "" }));
      return false;
    }
    const { route } = result;
    const isAcp = route.agentKind === "acp";
    const accepted = await answer({
      ...(route.agentDeviceId && request.allowRemote ? { agentDeviceId: route.agentDeviceId } : {}),
      agentKind: route.agentKind,
      providerId: route.providerId,
      model: isAcp ? (route.model || PLUGIN_ENGINE_DEFAULT_MODEL) : route.model,
      effort: route.effort ?? overrides?.effort ?? "",
      fastMode: isAcp ? false : (route.fastMode ?? overrides?.fastMode ?? false),
      modelGroup: id,
    });
    if (accepted && current()) {
      setPluginEngineSelection(null);
      setSelectedModelGroup(id);
    }
    return accepted;
  }, [answer, current, maker, request.allowRemote, t]);
  const pickerModelGroupExtras = useMemo(
    () => ({
      sourceRoutesPayload: hostModelGroupsPayload,
      activeRouteId: selectedModelGroup,
      onPickMerged: (routeId: string, config: MobileModelConfiguration) =>
        pickModelGroupRoute(routeId, { effort: config.effort, fastMode: config.fast }),
    }),
    [hostModelGroupsPayload, pickModelGroupRoute, selectedModelGroup],
  );
  const pickerModelGroupOptions = useHostModelGroupPickerOptions(
    hostModelGroupsPayload?.groups ?? null,
    selectedModelGroup,
    pickModelGroupRoute,
    t,
    pickerModelGroupExtras,
  );
  const configurePluginEngine = useCallback((next: MobilePluginEngineSelection) => {
    setSelection(null);
    setAgentDeviceId(null);
    setSelectedModelGroup(null);
    setPluginEngineSelection(next);
    return true;
  }, []);
  const selectPluginEngine = useCallback(async (next: MobilePluginEngineSelection) => {
    const accepted = await answer({
      ...(request.allowRemote && next.deviceId ? { agentDeviceId: next.deviceId } : {}),
      agentKind: "acp",
      providerId: next.providerId,
      model: next.modelId || PLUGIN_ENGINE_DEFAULT_MODEL,
      effort: next.effort ?? "",
      fastMode: false,
    });
    if (accepted && current()) {
      setSelection(null);
      setAgentDeviceId(null);
      setSelectedModelGroup(null);
      setPluginEngineSelection(next);
    }
    return accepted;
  }, [answer, current, request.allowRemote]);
  const pluginEngineOptions = useMemo(
    () => (pluginEngines.engines.length || pluginEngineSelection
      ? {
          engines: pluginEngines.engines,
          active: pluginEngineSelection,
          onConfigure: configurePluginEngine,
          onSelect: selectPluginEngine,
          onOpen: pluginEngines.refresh,
        }
      : undefined),
    [configurePluginEngine, pluginEngines.engines, pluginEngines.refresh, pluginEngineSelection, selectPluginEngine],
  );
  return (
    <ModelPickerSheet
      visible
      title={`${request.ghostName} · ${t("models.picker.title")}`}
      onClose={() => {
        void answer(null);
      }}
      agentKind={agent}
      providers={providers.providers}
      providersReady={providers.ready}
      providersUnsupported={providers.unsupported}
      modelVisibilityOverrides={providers.modelVisibilityOverrides}
      flatOptions={[]}
      capabilities={capabilities}
      activeModelId={selection?.modelId ?? ""}
      selectedProviderId={selection?.providerId ?? null}
      selectedEffort={selection?.effort ?? ""}
      selectedFastMode={selection?.fast ?? false}
      modelMemory={modelMemory}
      loading={providers.loading}
      disabled={busy}
      hidePermissionTrigger
      activePermissionMode=""
      permissionOptions={[]}
      onSelectPermissionMode={() => {}}
      onSelectFlatModel={() => {}}
      onSelectProviderRow={() => {}}
      keyboardAvoidingBehavior={Platform.OS === "ios" ? "padding" : "height"}
      emptyHint={t("plugins.modelsUnavailable")}
      unified={{
        preferenceScope: "request",
        scope: JSON.stringify([owner.accountKey, deviceId]),
        agents: ALL_PLUGIN_PICKER_AGENTS,
        loadCapabilities: (kind, isOpen) => loadMobileAgentCapabilities({
          deviceId,
          agentKind: kind,
          openLink: link.openLink,
          getCapabilities: (targetKind) => maker.getCapabilities(targetKind as typeof kind),
          isCurrent: () => isOpen() && current(),
        }),
        remote: remoteSupported,
        ...(pluginEngineOptions ? { pluginEngines: pluginEngineOptions } : {}),
        ...(pickerModelGroupOptions ? { modelGroups: pickerModelGroupOptions } : {}),
        onConfigure: async (value, source) => {
          setPluginEngineSelection(null);
          setSelectedModelGroup(null);
          setAgentDeviceId(source?.deviceId ?? null);
          setSelection(value);
          return true;
        },
        onSelect: async (value, source) => {
          const accepted = await answer({
            ...(source?.deviceId ? { agentDeviceId: source.deviceId } : {}),
            agentKind: value.agent === "claude-code" ? "cc" : value.agent,
            providerId: value.providerId,
            model: value.modelId,
            effort: value.effort ?? "",
            fastMode: value.fast,
          });
          if (accepted && current()) {
            setPluginEngineSelection(null);
            setSelectedModelGroup(null);
            setAgentDeviceId(source?.deviceId ?? null);
            setSelection(value);
          }
          return accepted;
        },
      }}
    />
  );
}

function useRequestModelMemory(): MobileModelMemoryAccessors {
  const [memory, setMemory] = useState<Record<string, { effort?: string; fast?: boolean | "ultrafast" }>>({});
  return useMemo<MobileModelMemoryAccessors>(() => {
    const edit = (id: string, patch: { effort?: string; fast?: boolean | "ultrafast" }) =>
      setMemory((current) => ({ ...current, [id]: { ...current[id], ...patch } }));
    return {
      getEffort: (agent, provider, model) => memory[modelMemoryKey(agent, provider, model)]?.effort,
      setEffort: (agent, provider, model, effort) => edit(modelMemoryKey(agent, provider, model), { effort }),
      clearEffort: (agent, provider, model) => edit(modelMemoryKey(agent, provider, model), { effort: undefined }),
      getFast: (agent, provider, model) => memory[modelMemoryKey(agent, provider, model)]?.fast,
      setFast: (agent, provider, model, fast) => edit(modelMemoryKey(agent, provider, model), { fast }),
      clearFast: (agent, provider, model) => edit(modelMemoryKey(agent, provider, model), { fast: undefined }),
    };
  }, [memory]);
}

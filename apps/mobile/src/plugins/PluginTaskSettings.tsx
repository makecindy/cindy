import { ALL_PLUGIN_PICKER_AGENTS, usePluginPickerEngines } from "./usePluginPickerEngines";
import { usePluginManagementSlot, type PluginSlotHolder } from "./pluginManagementSlot";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  type AlertButton,
  Platform,
  Pressable,
  StyleSheet,
  View,
} from "react-native";
import { ChevronRight } from "lucide-react-native";
import { useTranslation } from "react-i18next";
import type { PluginTaskPreferences } from "@cindy/device-link";
import { Text } from "@/components/AppText";
import { useDeviceLinkActions } from "@/device-link/useDeviceLinkActions";
import { useDeviceProviders } from "@/device-link/useDeviceProviders";
import { useMobileMakerTransport } from "@/device-link/useMobileMakerTransport";
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
} from "@/auth/authOwnerGeneration";
import { ContextSheet, ContextSheetRow, useContextSheetDismissAction } from "@/session/ContextSheet";
import { ModelPickerSheet } from "@/session/ModelPickerSheet";
import {
  resolveHostModelGroup,
  useHostModelGroupPickerOptions,
  useHostModelGroupsPayload,
} from "@/session/hostModelGroups";
import {
  buildAgentCapabilitiesCacheKey,
  getCachedAgentCapabilities,
} from "@/session/agentCapabilitiesCache";
import { loadMobileAgentCapabilities } from "@/session/loadMobileAgentCapabilities";
import type { MobileAgentCapabilities } from "@/session/agentCapabilities";
import type { MobileModelConfiguration } from "@/session/unifiedMobileModels";
import {
  findPluginEngine,
  isPluginEngineEffort,
  PLUGIN_ENGINE_DEFAULT_MODEL,
  pluginEngineModelName,
  type MobilePluginEngineSelection,
} from "@/session/pluginEngines";
import { useRemoteAgentCatalogs } from "@/session/useRemoteAgentCatalogs";
import { permissionPresentation } from "@/session/permissionPresentation";
import {
  iconSize,
  fontWeight,
  lineHeight,
  radius,
  spacing,
  typeScale,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from "@/theme";
import { invokePlugin } from "./pluginClient";

function PermissionOptions({ buttons, active }: { buttons: AlertButton[]; active(): boolean }) {
  const dismiss = useContextSheetDismissAction();
  return buttons.map((button, index) => (
    <ContextSheetRow
      key={index}
      label={button.text ?? ""}
      onPress={() => { if (active()) dismiss(() => button.onPress?.()); }}
      testID="plugins.taskPermission.option"
    />
  ));
}

export function PluginTaskSettings({
  deviceId,
  pluginId,
  holder: who,
  pushRefreshActive = true,
}: {
  deviceId: string;
  pluginId: string;
  holder: PluginSlotHolder;
  pushRefreshActive?: boolean;
}) {
  const { t } = useTranslation(),
    { invoke, openLink } = useDeviceLinkActions(),
    { colors } = useTheme(),
    styles = useThemedStyles(makeStyles);
  const [preferences, setPreferences] = useState<PluginTaskPreferences>();
  const [error, setError] = useState(false),
    [picker, setPicker] = useState(false),
    [busy, setBusy] = useState(false);
  const maker = useMobileMakerTransport(deviceId),
    providers = useDeviceProviders(deviceId, picker);
  const [capabilities, setCapabilities] =
    useState<MobileAgentCapabilities | null>(null);
  const { slot } = usePluginManagementSlot();
  const blocked = !slot.available(who);
  const alive = useRef(true),
    owner = useRef(getMobileAuthOwner()).current;
  const current = useCallback(
    () => alive.current && isMobileAuthOwnerCurrent(owner),
    [owner],
  );
  const call = <T,>(action: string, input: Record<string, unknown> = {}) =>
    invokePlugin<T>(
      (device, channel, args) =>
        invoke(device, channel, args, {
          preSend: () => {
            if (!current()) throw new Error("PLUGIN_SETTINGS_CLOSED");
          },
        }),
      deviceId,
      pluginId,
      action,
      input,
    );
  const load = async () => {
    try {
      const value = await call<PluginTaskPreferences>("task-settings:get");
      if (
        !value ||
        typeof value.revision !== "string" ||
        !value.config ||
        !Array.isArray(value.permissionModes)
      )
        throw new Error("PLUGIN_SETTINGS_INVALID");
      if (current()) {
        setPreferences(value);
        setError(false);
      }
    } catch {
      if (current()) setError(true);
    }
  };
  useEffect(() => {
    alive.current = true;
    void load();
    return () => {
      alive.current = false;
    };
  }, []);
  const config = preferences?.config;
  const isAcpConfig = config?.agentKind === "acp";
  const agent =
    config?.agentKind === "cc"
      ? "claude-code"
      : config?.agentKind === "codex" || config?.agentKind === "pi"
        ? config.agentKind
        : "codex";
  useEffect(() => {
    let cancelled = false;
    if (!picker) return;
    const cached = getCachedAgentCapabilities(buildAgentCapabilitiesCacheKey(deviceId, agent));
    if (cached) setCapabilities(cached);
    void loadMobileAgentCapabilities({
      deviceId,
      agentKind: agent,
      openLink,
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
  }, [deviceId, openLink, picker, maker, agent]);
  const save = async (patch: Record<string, unknown>) => {
    if (!preferences || !current()) return false;
    const token = slot.tryAcquire("task-settings", who);
    if (!token) return false;
    setBusy(true);
    try {
      const value = await call<PluginTaskPreferences>("task-settings:set", {
        expectedRevision: preferences.revision,
        ...patch,
      });
      if (!current()) return false;
      setPreferences(value);
      setError(false);
      return true;
    } catch {
      if (current()) {
        setError(true);
        Alert.alert(t("plugins.actionFailed"));
      }
      return false;
    } finally {
      slot.release(token);
      if (current()) setBusy(false);
    }
  };
  const [permissionMenu, setPermissionMenu] = useState<AlertButton[] | null>(null);
  const activeMenu = useRef<AlertButton[] | null>(null);
  const showPermissionMenu = (buttons: AlertButton[] | null) => {
    activeMenu.current = buttons;
    setPermissionMenu(buttons);
  };
  const isCurrentMenu = () => permissionMenu !== null && activeMenu.current === permissionMenu;
  const choosePermission = () => {
    if (!preferences || busy) return;
    const buttons: AlertButton[] = [
      ...preferences.permissionModes.map((mode) => ({
        text: permissionPresentation(mode).label,
        onPress: () => {
          if (mode === "auto")
            Alert.alert(
              t("plugins.taskPermission"),
              t("plugins.autoPermissionHint"),
              [
                { text: t("plugins.cancel"), style: "cancel" },
                {
                  text: t("plugins.confirm"),
                  onPress: () => {
                    void save({ permissionMode: mode });
                  },
                },
              ],
            );
          else void save({ permissionMode: mode });
        },
      })),
      {
        text: t("plugins.followDefault"),
        onPress: () => {
          void save({ permissionMode: null });
        },
      },
      { text: t("plugins.cancel"), style: "cancel" },
    ];
    if (Platform.OS === "android" && buttons.length > 3) showPermissionMenu(buttons);
    else Alert.alert(t("plugins.taskPermission"), t("plugins.permissionHint"), buttons);
  };
  const agentDeviceId = config?.agentDeviceId ?? null;
  const activeModelGroup = config?.modelGroup ?? null;
  const hostModelGroupsPayload = useHostModelGroupsPayload(
    deviceId,
    maker,
    picker || activeModelGroup !== null,
  );
  const remoteSupported = preferences?.remoteRoutes === true;
  const remoteCatalogs = useRemoteAgentCatalogs({
    enabled: remoteSupported && (picker || agentDeviceId !== null),
    controlledDeviceId: deviceId,
    keepDeviceIds: agentDeviceId ? [agentDeviceId] : [],
    keepOnly: !picker,
  });
  const pluginEngines = usePluginPickerEngines({
    maker, deviceId, pickerOpen: picker, activePlugin: isAcpConfig,
    activeDeviceId: isAcpConfig ? agentDeviceId : null,
    allowRemote: remoteSupported, pushRefreshActive, remoteCatalogs,
  });
  const location = agentDeviceId
    ? remoteCatalogs.find((catalog) => catalog.deviceId === agentDeviceId)
    : undefined;
  const activePluginEngine = useMemo(
    () =>
      isAcpConfig && config?.providerId && (!agentDeviceId || remoteSupported)
        ? {
            deviceId: agentDeviceId,
            providerId: config.providerId,
            modelId: config.model || PLUGIN_ENGINE_DEFAULT_MODEL,
            ...(isPluginEngineEffort(config.effort) ? { effort: config.effort } : {}),
          }
        : null,
    [agentDeviceId, config, isAcpConfig, remoteSupported],
  );
  const matchedPluginEngine = activePluginEngine
    ? findPluginEngine(pluginEngines.engines, activePluginEngine.providerId, agentDeviceId)
    : undefined;
  const modelName = isAcpConfig
    ? pluginEngineModelName(matchedPluginEngine, config?.model)
      ?? (config?.model && config.model !== PLUGIN_ENGINE_DEFAULT_MODEL
        ? config.model
        : matchedPluginEngine?.name ?? t("models.pluginEngines.genericName"))
    : ((agentDeviceId ? (location?.providers ?? []) : providers.providers)
        .find((p) => p.id === config?.providerId)
        ?.models[agent]?.find((m) => m.id === config?.model)?.name ??
      config?.model);
  const activeRouteLabel = activeModelGroup
    ? (hostModelGroupsPayload?.groups.find((g) => g.id === activeModelGroup)?.name
      ?? hostModelGroupsPayload?.expandedRoutes.find((r) => r.id === activeModelGroup)?.parent.name
      ?? null)
    : null;
  const sourceName = matchedPluginEngine?.deviceName ?? location?.name;
  const concreteName = modelName && sourceName ? `${modelName} · ${sourceName}` : modelName;
  const name = activeRouteLabel
    ? (concreteName ? `${activeRouteLabel} (${concreteName})` : activeRouteLabel)
    : concreteName;
  const saveRef = useRef(save);
  saveRef.current = save;
  const selectModelGroupForTask = useCallback(async (
    id: string,
    overrides?: { effort?: string; fastMode?: boolean | "ultrafast" },
  ): Promise<boolean> => {
    const resolved = await resolveHostModelGroup(
      maker,
      id,
      overrides ? { effort: overrides.effort || undefined, fastMode: overrides.fastMode } : undefined,
      remoteSupported ? undefined : { agentDeviceId: null },
    );
    if (!current()) return false;
    if (!resolved || resolved.outcome !== "routed") {
      Alert.alert(t("models.modelGroups.picker.chooseUnavailable", { name: resolved?.groupName ?? "" }));
      return false;
    }
    const { route } = resolved;
    const isAcp = route.agentKind === "acp";
    const ok = await saveRef.current({
      model: {
        agentKind: route.agentKind,
        model: isAcp ? (route.model || PLUGIN_ENGINE_DEFAULT_MODEL) : route.model,
        providerId: route.providerId,
        ...(remoteSupported ? { agentDeviceId: route.agentDeviceId ?? null } : {}),
        ...(route.effort || overrides?.effort ? { effort: route.effort ?? overrides?.effort } : {}),
        fastMode: isAcp ? false : (route.fastMode ?? overrides?.fastMode ?? false),
        modelGroup: id,
      },
    });
    if (ok && current()) setPicker(false);
    return ok;
  }, [current, maker, remoteSupported, t]);
  const taskModelGroupExtras = useMemo(
    () => ({
      sourceRoutesPayload: hostModelGroupsPayload,
      activeRouteId: activeModelGroup,
      onPickMerged: (routeId: string, value: MobileModelConfiguration) =>
        selectModelGroupForTask(routeId, { effort: value.effort, fastMode: value.fast }),
    }),
    [activeModelGroup, hostModelGroupsPayload, selectModelGroupForTask],
  );
  const taskModelGroupOptions = useHostModelGroupPickerOptions(
    hostModelGroupsPayload?.groups ?? null,
    activeModelGroup,
    selectModelGroupForTask,
    t,
    taskModelGroupExtras,
  );
  const selectPluginEngine = useCallback(async (next: MobilePluginEngineSelection) => {
    const result = await saveRef.current({
      model: {
        agentKind: "acp",
        model: next.modelId || PLUGIN_ENGINE_DEFAULT_MODEL,
        providerId: next.providerId,
        ...(remoteSupported ? { agentDeviceId: next.deviceId ?? null } : {}),
        ...(next.effort ? { effort: next.effort } : {}),
        fastMode: false,
      },
    });
    if (result && current()) setPicker(false);
    return result;
  }, [current, remoteSupported]);
  const pluginEngineOptions = useMemo(
    () => (pluginEngines.engines.length || activePluginEngine
      ? {
          engines: pluginEngines.engines,
          active: activePluginEngine,
          onSelect: selectPluginEngine,
          onOpen: pluginEngines.refresh,
        }
      : undefined),
    [activePluginEngine, pluginEngines.engines, pluginEngines.refresh, selectPluginEngine],
  );
  return (
    <View>
      <Text style={styles.sectionLabel}>{t("plugins.taskSettings")}</Text>
      <View style={styles.card}>
        <Pressable
          accessibilityRole="button"
          disabled={!preferences || busy || blocked || error}
          style={styles.row}
          onPress={() => setPicker(true)}
        >
          <View style={styles.fill}>
            <Text style={styles.title}>{t("plugins.taskModel")}</Text>
            <Text style={styles.secondary}>
              {name ?? t("plugins.followDefault")}
            </Text>
          </View>
          <ChevronRight size={iconSize.md} color={colors.textTertiary} />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          disabled={!preferences || busy || blocked || error}
          style={styles.row}
          onPress={choosePermission}
        >
          <Text style={[styles.title, styles.fill]}>
            {t("plugins.taskPermission")}
          </Text>
          <Text style={styles.secondary}>
            {preferences
              ? permissionPresentation(
                  config?.permissionMode ?? preferences.defaultPermissionMode,
                ).label
              : ""}
          </Text>
          <ChevronRight size={iconSize.md} color={colors.textTertiary} />
        </Pressable>
        {config?.model ? (
          <Pressable
            accessibilityRole="button"
            disabled={busy || blocked || error}
            style={styles.row}
            onPress={() => {
              void save({ model: null });
            }}
          >
            <Text style={styles.secondary}>{t("plugins.followDefault")}</Text>
          </Pressable>
        ) : null}
      </View>
      <Text style={styles.hint}>{t("plugins.taskSettingsHint")}</Text>
      {agentDeviceId ? (
        <Text style={styles.hint}>{t("plugins.remoteQuickAnswerHint")}</Text>
      ) : null}
      {busy || (!preferences && !error) ? (
        <ActivityIndicator color={colors.textSecondary} />
      ) : null}
      {error ? (
        <Pressable
          accessibilityRole="button"
          style={styles.row}
          onPress={() => {
            void load();
          }}
        >
          <Text style={styles.secondary}>{t("plugins.settingsReload")}</Text>
        </Pressable>
      ) : null}
      {Platform.OS === "android" ? (
        <ContextSheet
          visible={permissionMenu !== null}
          onClose={() => { if (isCurrentMenu()) showPermissionMenu(null); }}
          title={t("plugins.taskPermission")}
          keyboardAvoidingBehavior="height"
          testID="plugins.taskPermissions"
        >
          <Text style={styles.hint}>{t("plugins.permissionHint")}</Text>
          {permissionMenu ? (
            <PermissionOptions buttons={permissionMenu} active={() => isCurrentMenu() && current()} />
          ) : null}
        </ContextSheet>
      ) : null}
      <ModelPickerSheet
        visible={picker}
        onClose={() => setPicker(false)}
        agentKind={agent}
        providers={providers.providers}
        providersReady={providers.ready}
        providersUnsupported={providers.unsupported}
        modelVisibilityOverrides={providers.modelVisibilityOverrides}
        flatOptions={[]}
        capabilities={capabilities}
        activeModelId={isAcpConfig ? "" : (config?.model ?? "")}
        selectedProviderId={isAcpConfig ? null : (config?.providerId ?? null)}
        selectedEffort={isAcpConfig ? "" : (config?.effort ?? "")}
        selectedFastMode={isAcpConfig ? false : (config?.fastMode ?? false)}
        loading={providers.loading}
        disabled={busy || blocked || error}
        hidePermissionTrigger
        activePermissionMode={
          config?.permissionMode ?? preferences?.defaultPermissionMode ?? ""
        }
        permissionOptions={[]}
        onSelectPermissionMode={() => {}}
        onSelectFlatModel={() => {}}
        onSelectProviderRow={() => {}}
        keyboardAvoidingBehavior={Platform.OS === "ios" ? "padding" : "height"}
        emptyHint={t("plugins.modelsUnavailable")}
        unified={{
          remote: remoteSupported
            ? {
                catalogs: remoteCatalogs,
                selectedDeviceId: isAcpConfig ? null : agentDeviceId,
                hostDeviceId: deviceId,
              }
            : undefined,
          ...(pluginEngineOptions ? { pluginEngines: pluginEngineOptions } : {}),
          scope: JSON.stringify([owner.accountKey, deviceId]),
          fallbackOption: {
            title: t("plugins.followDefault"),
            selected: !config?.model,
            onSelect: async () => {
              const result = await save({ model: null });
              if (result && current()) setPicker(false);
              return result;
            },
          },
          agents: ALL_PLUGIN_PICKER_AGENTS,
          ...(taskModelGroupOptions ? { modelGroups: taskModelGroupOptions } : {}),
          loadCapabilities: (kind, isOpen) => loadMobileAgentCapabilities({
            deviceId,
            agentKind: kind,
            openLink,
            getCapabilities: (targetKind) => maker.getCapabilities(targetKind as typeof kind),
            isCurrent: () => isOpen() && current(),
          }),
          onSelect: async (value, source) => {
            const result = await save({
              model: {
                agentKind: value.agent === "claude-code" ? "cc" : value.agent,
                model: value.modelId,
                providerId: value.providerId,
                ...(remoteSupported ? { agentDeviceId: source?.deviceId ?? null } : {}),
                ...(value.effort ? { effort: value.effort } : {}),
                fastMode: value.fast,
              },
            });
            if (result && current()) setPicker(false);
            return result;
          },
        }}
      />
    </View>
  );
}
const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    fill: { flex: 1 },
    sectionLabel: {
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.semibold,
      color: colors.textTertiary,
      marginBottom: spacing.sm,
    },
    card: {
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: colors.border,
      borderRadius: radius.container,
      backgroundColor: colors.surfaceElevated,
      overflow: "hidden",
    },
    row: {
      minHeight: 52,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      flexDirection: "row",
      alignItems: "center",
      gap: spacing.sm,
    },
    title: {
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.regular,
      color: colors.textPrimary,
    },
    secondary: {
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.regular,
      color: colors.textSecondary,
    },
    hint: {
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
      color: colors.textSecondary,
      marginVertical: spacing.sm,
    },
  });

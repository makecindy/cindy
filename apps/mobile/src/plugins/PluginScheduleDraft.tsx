import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  AppState,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  useWindowDimensions,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTranslation } from "react-i18next";
import type { PluginNativeIntent } from "@cindy/device-link";
import {
  parseScheduleUnsupportedReason,
  type ScheduleUnsupportedReason,
} from "@cindy/maker-shared/schedule-errors";
import {
  createMobileScheduleDraft,
  buildMobileScheduleInput,
  validateMobileScheduleDraft,
} from "@cindy/maker-shared/schedule-form";
import { Text, TextInput } from "@/components/AppText";
import { useDeviceLink } from "@/device-link/DeviceLinkContext";
import { useDeviceProviders } from "@/device-link/useDeviceProviders";
import { useMobileMakerTransport } from "@/device-link/useMobileMakerTransport";
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
} from "@/auth/authOwnerGeneration";
import { getSelfHostedRelayRouteGeneration } from "@/device-link/selfHostedRelayRouting";
import {
  buildAgentCapabilitiesCacheKey,
  getCachedAgentCapabilities,
} from "@/session/agentCapabilitiesCache";
import { loadMobileAgentCapabilities } from "@/session/loadMobileAgentCapabilities";
import type { MobileAgentCapabilities } from "@/session/agentCapabilities";
import { ModelPickerSheet } from "@/session/ModelPickerSheet";
import {
  resolveHostModelGroup,
  useHostModelGroupPickerOptions,
  useHostModelGroupsPayload,
} from "@/session/hostModelGroups";
import type { MobileModelConfiguration } from "@/session/unifiedMobileModels";
import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  findPluginEngine,
  isPluginEngineEffort,
  pluginEngineModelName,
  useControlledRemotePluginEngines,
  usePluginEngines,
  type MobilePluginEngineSelection,
} from "@/session/pluginEngines";
import { useRemoteAgentCatalogs } from "@/session/useRemoteAgentCatalogs";
import { SheetModal } from "@/session/SheetModal";
import { ALL_PLUGIN_PICKER_AGENTS } from "@/plugins/usePluginPickerEngines";
import {
  fontWeight,
  lineHeight,
  radius,
  spacing,
  typeScale,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from "@/theme";

const SCHEDULE_REFUSAL_KEYS = {
  'agent-location': 'plugins.automationRemoteAgentLocationUnsupported',
  'desktop-notifications': 'plugins.automationDesktopNotificationUnsupported',
  'bound-model-selection': 'plugins.automationBoundModelSelectionUnsupported',
} as const satisfies Record<ScheduleUnsupportedReason, string>;

const isAgentNotRegisteredError = (error: unknown) =>
  /Agent '[^']+' is not registered/i.test(error instanceof Error ? error.message : String(error ?? ''));

const readCachedScheduleCapabilities = (deviceId: string): MobileAgentCapabilities | null => {
  for (const agent of ALL_PLUGIN_PICKER_AGENTS) {
    const cached = getCachedAgentCapabilities(buildAgentCapabilitiesCacheKey(deviceId, agent));
    if (cached) return cached;
  }
  return null;
};

function isSameValueRecord(a: object, b: object): boolean {
  const left = a as Record<string, unknown>,
    right = b as Record<string, unknown>;
  return [...Object.keys(a), ...Object.keys(b)].every((key) =>
    Object.is(left[key], right[key]),
  );
}

export function PluginScheduleDraft({
  intent,
  deviceId,
  onClose,
  pushRefreshActive = true,
}: {
  intent: Extract<PluginNativeIntent, { kind: "schedule" }>;
  deviceId: string;
  onClose(): void;
  pushRefreshActive?: boolean;
}) {
  const { t } = useTranslation(),
    { colors } = useTheme(),
    styles = useThemedStyles(makeStyles);
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const [picker, setPicker] = useState(false),
    [pickerVisible, setPickerVisible] = useState(false),
    [busy, setBusy] = useState(false),
    [saveError, setSaveError] = useState<string | null>(null);
  const link = useDeviceLink(),
    maker = useMobileMakerTransport(deviceId),
    providers = useDeviceProviders(deviceId, picker);
  const [capabilities, setCapabilities] = useState<MobileAgentCapabilities | null>();
  const remoteSupported = capabilities?.supportsScheduleAgentDeviceSelection === true;
  const owner = useRef(getMobileAuthOwner()).current,
    alive = useRef(true),
    sent = useRef(false),
    epoch = useRef(link.connectionEpoch).current;
  const liveEpoch = useRef(link.connectionEpoch);
  liveEpoch.current = link.connectionEpoch;
  const [draft, setDraft] = useState(() => ({
    ...createMobileScheduleDraft(),
    name: intent.name,
    prompt: intent.prompt,
    model: "",
    providerId: "",
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    ...(intent.intervalMs ? { sourceIntervalMs: intent.intervalMs } : {}),
  }));
  const [frequency, setFrequency] = useState<
    "daily" | "weekdays" | "interval" | "custom"
  >(intent.intervalMs ? "interval" : "daily");
  const [clock, setClock] = useState("09:00");
  const applyFrequency = (next: typeof frequency) => {
    setFrequency(next);
    const [hour, minute] = clock.split(":").map(Number);
    setDraft((d) => ({
      ...d,
      intervalMinutes: "",
      intervalMinutesTouched: next !== "interval",
      sourceIntervalMs:
        next === "interval" ? (intent.intervalMs ?? 3600000) : undefined,
      cronExpr:
        next === "daily" || next === "weekdays"
          ? `${minute} ${hour} * * ${next === "weekdays" ? "1-5" : "*"}`
          : d.cronExpr,
    }));
  };
  const [checkEnabled, setCheckEnabled] = useState(true);
  const [initial] = useState(() => ({
    draft: { ...draft, intervalMinutesTouched: undefined },
    frequency,
    clock,
  }));
  useEffect(() => {
    let cancelled = false;
    const probeOwner = getMobileAuthOwner();
    const relayGen = getSelfHostedRelayRouteGeneration();
    const isProbeCurrent = () =>
      !cancelled && isMobileAuthOwnerCurrent(probeOwner) && getSelfHostedRelayRouteGeneration() === relayGen;
    const cached = readCachedScheduleCapabilities(deviceId);
    setCapabilities(cached ?? undefined);
    void (async () => {
      for (const agent of ALL_PLUGIN_PICKER_AGENTS) {
        if (!isProbeCurrent()) return;
        try {
          const value = await loadMobileAgentCapabilities({
            deviceId,
            agentKind: agent,
            openLink: link.openLink,
            getCapabilities: () => maker.getCapabilities(agent),
            isCurrent: isProbeCurrent,
          });
          if (isProbeCurrent()) setCapabilities(value);
          return;
        } catch (error) {
          if (!isProbeCurrent()) return;
          if (!isAgentNotRegisteredError(error)) {
            setCapabilities(readCachedScheduleCapabilities(deviceId));
            return;
          }
        }
      }
      if (isProbeCurrent()) setCapabilities(readCachedScheduleCapabilities(deviceId));
    })();
    return () => {
      cancelled = true;
    };
  }, [deviceId, link.openLink, maker]);
  const remoteCatalogs = useRemoteAgentCatalogs({
    enabled: (picker || !!draft.modelAgentDeviceId) && remoteSupported,
    controlledDeviceId: deviceId,
    keepDeviceIds: draft.modelAgentDeviceId ? [draft.modelAgentDeviceId] : [],
  });
  const pluginEngines = usePluginEngines(
    maker,
    deviceId,
    picker || draft.agentKind === "acp",
    pushRefreshActive,
    link.connectionEpoch,
  );
  const remotePluginEngines = useControlledRemotePluginEngines({
    controlledDeviceId: deviceId,
    enabled: (picker || !!draft.modelAgentDeviceId) && remoteSupported,
    pushRefreshActive,
    discoverAll: picker && remoteSupported,
    refreshOnDiscoveryOpen: true,
    invoke: link.invoke,
    remoteCatalogs,
    keepDeviceIds: draft.modelAgentDeviceId ? [draft.modelAgentDeviceId] : [],
    connectionEpoch: link.connectionEpoch,
  });
  const allPluginEngines = useMemo(
    () => [
      ...pluginEngines.engines,
      ...(remoteSupported ? remotePluginEngines.engines : []),
    ],
    [pluginEngines.engines, remotePluginEngines.engines, remoteSupported],
  );
  const onPluginEnginesOpen = useCallback(() => {
    pluginEngines.refresh();
  }, [pluginEngines.refresh]);
  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );
  const isCurrent = () => alive.current &&
    isMobileAuthOwnerCurrent(owner) &&
    liveEpoch.current === epoch &&
    AppState.currentState === "active";
  const assertCurrent = () => {
    if (!isCurrent()) throw new Error("PLUGIN_DRAFT_CLOSED");
  };
  const save = async () => {
    if (sent.current || capabilities === undefined || !draft.model || !draft.providerId) return;
    const validation =
      frequency === "interval" &&
      draft.intervalMinutesTouched &&
      !draft.intervalMinutes.trim()
        ? { message: t("plugins.automationInvalid") }
        : (frequency === "daily" || frequency === "weekdays") &&
            !/^([01]\d|2[0-3]):[0-5]\d$/.test(clock)
          ? { message: t("plugins.automationTimeInvalid") }
          : validateMobileScheduleDraft(draft, {
              translate: (_key, _fallback, _values) =>
                t("plugins.automationInvalid"),
            });
    if (validation) return;
    try {
      assertCurrent();
    } catch {
      return;
    }
    sent.current = true;
    setBusy(true);
    setSaveError(null);
    try {
      const result = await link.invoke<{ id: string }>(
        deviceId,
        "maker:schedule:create",
        [{ ...buildMobileScheduleInput({
          ...draft,
          notifyDesktop: draft.notifyDesktop && capabilities?.supportsScheduleDesktopNotification !== false,
        }),
          ...(checkEnabled && intent.preRunPlugin ? { preRunPlugin: intent.preRunPlugin } : {}),
        }],
        { preSend: assertCurrent },
      );
      if (!result || typeof result.id !== "string")
        throw new Error("PLUGIN_DRAFT_UNCONFIRMED");
      assertCurrent();
      onClose();
    } catch (error) {
      if (alive.current) {
        const invalidParamsPrefix = '[INVALID_PARAMS]';
        const suffix = isCurrent() && error instanceof Error && error.message.startsWith(invalidParamsPrefix)
          ? error.message.slice(invalidParamsPrefix.length)
          : '';
        const reason = suffix.trimStart();
        const refusal = reason && reason.length < suffix.length ? reason : undefined;
        const unsupported = refusal && parseScheduleUnsupportedReason(refusal);
        const localizedRefusal = unsupported ? t(SCHEDULE_REFUSAL_KEYS[unsupported]) : refusal;
        if (refusal) sent.current = false;
        setSaveError(localizedRefusal ?? t("plugins.automationUnconfirmed"));
      }
    } finally {
      if (alive.current) setBusy(false);
    }
  };
  const validation =
    frequency === "interval" &&
    draft.intervalMinutesTouched &&
    !draft.intervalMinutes.trim()
      ? { message: t("plugins.automationInvalid") }
      : (frequency === "daily" || frequency === "weekdays") &&
          !/^([01]\d|2[0-3]):[0-5]\d$/.test(clock)
        ? { message: t("plugins.automationTimeInvalid") }
        : validateMobileScheduleDraft(draft, {
            translate: (_key, _fallback, _values) =>
              t("plugins.automationInvalid"),
          });
  const hostModelGroupsPayload = useHostModelGroupsPayload(
    deviceId,
    maker,
    picker || Boolean(draft.modelGroup),
    link.connectionEpoch,
  );
  const assertCurrentRef = useRef(assertCurrent);
  assertCurrentRef.current = assertCurrent;
  const selectScheduleModelGroup = useCallback(async (
    id: string,
    overrides?: { effort?: string; fastMode?: boolean | "ultrafast" },
  ): Promise<boolean> => {
    const resolved = await resolveHostModelGroup(
      maker,
      id,
      overrides ? { effort: overrides.effort || undefined, fastMode: overrides.fastMode } : undefined,
      remoteSupported ? undefined : { agentDeviceId: null },
    );
    assertCurrentRef.current();
    if (!resolved || resolved.outcome !== "routed") return false;
    const { route } = resolved;
    const mappedAgent = route.agentKind === "cc" ? "claude-code" : route.agentKind;
    setDraft((d) => ({
      ...d,
      ...(route.agentDeviceId && remoteSupported
        ? { modelAgentKind: mappedAgent, modelAgentDeviceId: route.agentDeviceId }
        : { modelAgentKind: undefined, modelAgentDeviceId: undefined }),
      agentKind: mappedAgent,
      model: route.model,
      providerId: route.providerId,
      effort: route.effort ?? overrides?.effort ?? "",
      fastMode: route.fastMode ?? overrides?.fastMode ?? false,
      modelGroup: id,
    }));
    setPickerVisible(false);
    return true;
  }, [maker, remoteSupported]);
  const scheduleModelGroupExtras = useMemo(
    () => ({
      sourceRoutesPayload: hostModelGroupsPayload,
      activeRouteId: draft.modelGroup ?? null,
      onPickMerged: (routeId: string, value: MobileModelConfiguration) =>
        selectScheduleModelGroup(routeId, { effort: value.effort, fastMode: value.fast }),
    }),
    [draft.modelGroup, hostModelGroupsPayload, selectScheduleModelGroup],
  );
  const scheduleModelGroupOptions = useHostModelGroupPickerOptions(
    hostModelGroupsPayload?.groups ?? null,
    draft.modelGroup ?? null,
    selectScheduleModelGroup,
    t,
    scheduleModelGroupExtras,
  );
  const remoteCatalog = draft.modelAgentDeviceId
    ? remoteCatalogs.find((catalog) => catalog.deviceId === draft.modelAgentDeviceId)
    : undefined;
  const draftIsPluginEngine = draft.agentKind === "acp";
  const activePluginEngine = useMemo(
    () =>
      draftIsPluginEngine && draft.providerId
        ? {
            providerId: draft.providerId,
            ...(draft.modelAgentDeviceId ? { deviceId: draft.modelAgentDeviceId } : {}),
            modelId: draft.model || PLUGIN_ENGINE_DEFAULT_MODEL,
            ...(isPluginEngineEffort(draft.effort) ? { effort: draft.effort } : {}),
          }
        : null,
    [draft.effort, draft.model, draft.modelAgentDeviceId, draft.providerId, draftIsPluginEngine],
  );
  const selectPluginEngine = useCallback(async (selection: MobilePluginEngineSelection) => {
    assertCurrentRef.current();
    setDraft((d) => ({
      ...d,
      agentKind: "acp",
      modelAgentKind: "acp",
      modelAgentDeviceId: selection.deviceId || undefined,
      model: selection.modelId || PLUGIN_ENGINE_DEFAULT_MODEL,
      providerId: selection.providerId,
      effort: selection.effort || "",
      fastMode: false,
      modelGroup: undefined,
    }));
    setPickerVisible(false);
    return true;
  }, []);
  const pluginEngineOptions = useMemo(
    () => (allPluginEngines.length > 0 || activePluginEngine
      ? {
          engines: allPluginEngines,
          active: activePluginEngine,
          onOpen: onPluginEnginesOpen,
          onSelect: selectPluginEngine,
        }
      : undefined),
    [activePluginEngine, allPluginEngines, onPluginEnginesOpen, selectPluginEngine],
  );
  const activeEngine = draftIsPluginEngine
    ? findPluginEngine(allPluginEngines, draft.providerId, draft.modelAgentDeviceId || null)
    : null;
  const shownModel = draft.agentKind === "acp"
    ? [
        activeEngine?.name ?? t("models.pluginEngines.genericName"),
        pluginEngineModelName(activeEngine, draft.model)
          ?? (draft.model === PLUGIN_ENGINE_DEFAULT_MODEL
            ? t("models.pluginEngines.defaultModel")
            : draft.model),
      ]
        .filter(Boolean)
        .join(" · ")
    : (remoteCatalog?.providers ?? providers.providers)
        .find((provider) => provider.id === draft.providerId)
        ?.models[draft.agentKind]?.find((model) => model.id === draft.model)
        ?.name ?? draft.model;
  const remoteName = remoteCatalog?.name ?? (draftIsPluginEngine ? activeEngine?.deviceName : undefined);
  const activeRouteLabel = draft.modelGroup
    ? (hostModelGroupsPayload?.groups.find((g) => g.id === draft.modelGroup)?.name
      ?? hostModelGroupsPayload?.expandedRoutes.find((r) => r.id === draft.modelGroup)?.parent.name
      ?? null)
    : null;
  const concreteModelName = remoteName ? `${shownModel} · ${remoteName}` : shownModel;
  const modelName = activeRouteLabel
    ? (concreteModelName ? `${activeRouteLabel} (${concreteModelName})` : activeRouteLabel)
    : concreteModelName;
  const dirty =
    !isSameValueRecord({ ...draft, intervalMinutesTouched: undefined }, initial.draft) ||
    frequency !== initial.frequency ||
    clock !== initial.clock ||
    !checkEnabled;
  const requestClose = () => {
    if (sent.current || !dirty) return onClose();
    Alert.alert(
      t("automations.form.unsavedTitle"),
      t("automations.form.unsavedBody"),
      [
        { text: t("automations.form.keepEditing"), style: "cancel" },
        { text: t("automations.form.discard"), style: "destructive", onPress: onClose },
      ],
    );
  };
  return (
    <>
      <SheetModal
        visible={!picker}
        onClosed={() => { if (picker) setPickerVisible(true); }}
        keyboardAvoiding
        onBackdropPress={() => {}}
        onRequestClose={requestClose}
      >
        <ScrollView
          keyboardShouldPersistTaps="handled"
          style={{ flexGrow: 0, maxHeight: height - insets.top - spacing.lg }}
          contentContainerStyle={[styles.sheet, { paddingBottom: insets.bottom + spacing.lg }]}
        >
          <Text style={styles.title}>{t("plugins.automationDraft")}</Text>
          <Text style={styles.hint}>
            {intent.ghostName} · {t("plugins.automationDraftHint")}
          </Text>
          {intent.preRunPlugin ? (
            <View style={styles.checkRow}>
              <Text style={styles.checkLabel}>{t("plugins.automationCheck", { name: intent.ghostName })}</Text>
              <Switch value={checkEnabled} onValueChange={setCheckEnabled} disabled={sent.current}
                accessibilityLabel={t("plugins.automationCheck", { name: intent.ghostName })} />
            </View>
          ) : null}
          <Text style={styles.body}>{t("plugins.automationName")}</Text>
          <TextInput
            accessibilityLabel={t("plugins.automationName")}
            value={draft.name}
            editable={!sent.current}
            maxLength={80}
            onChangeText={(name) => setDraft((d) => ({ ...d, name }))}
            style={styles.input}
          />
          <Text style={styles.body}>{t("plugins.automationPrompt")}</Text>
          <TextInput
            accessibilityLabel={t("plugins.automationPrompt")}
            value={draft.prompt}
            editable={!sent.current}
            multiline
            maxLength={12000}
            onChangeText={(prompt) => setDraft((d) => ({ ...d, prompt }))}
            style={styles.input}
          />
          <View style={styles.frequencies}>
            {(["daily", "weekdays", "interval", "custom"] as const).map(
              (value) => (
                <Pressable
                  key={value}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: frequency === value }}
                  disabled={sent.current}
                  style={[
                    styles.frequency,
                    frequency === value && styles.selectedFrequency,
                  ]}
                  onPress={() => applyFrequency(value)}
                >
                  <Text style={styles.body}>
                    {t(`plugins.frequency_${value}`)}
                  </Text>
                </Pressable>
              ),
            )}
          </View>
          {frequency === "daily" || frequency === "weekdays" ? (
            <TextInput
              accessibilityLabel={t("plugins.automationTime")}
              value={clock}
              placeholder="09:00"
              placeholderTextColor={colors.textPlaceholder}
              maxLength={5}
              autoCorrect={false}
              editable={!sent.current}
              onChangeText={(value) => {
                setClock(value);
                if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) return;
                const [hour, minute] = value.split(":").map(Number);
                setDraft((d) => ({
                  ...d,
                  cronExpr: `${minute} ${hour} * * ${frequency === "weekdays" ? "1-5" : "*"}`,
                }));
              }}
              style={styles.input}
            />
          ) : frequency === "interval" ? (
            <>
              <Text style={styles.body}>{t("plugins.automationInterval")}</Text>
              <TextInput
                accessibilityLabel={t("plugins.automationInterval")}
                placeholder={
                  draft.sourceIntervalMs
                    ? String(draft.sourceIntervalMs / 60000)
                    : ""
                }
                placeholderTextColor={colors.textPlaceholder}
                value={draft.intervalMinutes}
                keyboardType="number-pad"
                editable={!sent.current}
                onChangeText={(intervalMinutes) =>
                  setDraft((d) => ({
                    ...d,
                    intervalMinutes,
                    intervalMinutesTouched: true,
                  }))
                }
                style={styles.input}
              />
            </>
          ) : (
            <>
              <Text style={styles.body}>{t("plugins.automationCron")}</Text>
              <TextInput
                accessibilityLabel={t("plugins.automationCron")}
                value={draft.cronExpr}
                autoCapitalize="none"
                autoCorrect={false}
                editable={!sent.current}
                onChangeText={(cronExpr) =>
                  setDraft((d) => ({ ...d, cronExpr }))
                }
                style={styles.input}
              />
            </>
          )}
          <TextInput
            accessibilityLabel={t("plugins.automationTimezone")}
            value={draft.timezone}
            autoCapitalize="none"
            autoCorrect={false}
            editable={!sent.current}
            onChangeText={(timezone) => setDraft((d) => ({ ...d, timezone }))}
            style={styles.input}
          />
          <Pressable
            accessibilityRole="button"
            disabled={sent.current}
            style={styles.row}
            onPress={() => setPicker(true)}
          >
            <Text style={styles.body}>
              {modelName || t("plugins.taskModel")}
            </Text>
          </Pressable>
          {validation ? (
            <Text style={styles.hint}>{validation.message}</Text>
          ) : null}
          {saveError ? <Text style={styles.hint}>{saveError}</Text> : null}
          {busy ? <ActivityIndicator color={colors.textSecondary} /> : null}
          <View style={styles.buttons}>
            <Pressable
              accessibilityRole="button"
              style={styles.row}
              onPress={onClose}
            >
              <Text style={styles.body}>{t("plugins.cancel")}</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={
                sent.current ||
                capabilities === undefined ||
                !!validation ||
                !draft.model ||
                !draft.providerId
              }
              style={styles.row}
              onPress={() => void save()}
            >
              <Text style={styles.body}>{t("plugins.saveConfiguration")}</Text>
            </Pressable>
          </View>
        </ScrollView>
      </SheetModal>
      <ModelPickerSheet
        visible={pickerVisible}
        onClose={() => setPickerVisible(false)}
        onClosed={() => setPicker(false)}
        agentKind={draft.agentKind === "acp" ? "claude-code" : draft.agentKind}
        providers={providers.providers}
        providersReady={providers.ready}
        providersUnsupported={providers.unsupported}
        modelVisibilityOverrides={providers.modelVisibilityOverrides}
        flatOptions={[]}
        capabilities={null}
        activeModelId={draftIsPluginEngine ? "" : draft.model}
        selectedProviderId={draftIsPluginEngine ? null : (draft.providerId || null)}
        selectedEffort={draftIsPluginEngine ? "" : draft.effort}
        selectedFastMode={draftIsPluginEngine ? false : draft.fastMode}
        loading={providers.loading && allPluginEngines.length === 0}
        disabled={busy || sent.current}
        hidePermissionTrigger
        activePermissionMode=""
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
                selectedDeviceId: draft.modelAgentDeviceId || null,
                hostDeviceId: deviceId,
              }
            : undefined,
          scope: JSON.stringify([owner.accountKey, deviceId]),
          agents: ALL_PLUGIN_PICKER_AGENTS,
          ...(scheduleModelGroupOptions ? { modelGroups: scheduleModelGroupOptions } : {}),
          loadCapabilities: (kind, isOpen) => loadMobileAgentCapabilities({
            deviceId,
            isCurrent: isOpen,
            agentKind: kind,
            openLink: link.openLink,
            getCapabilities: (targetKind) => maker.getCapabilities(targetKind as typeof kind),
          }),
          ...(pluginEngineOptions ? { pluginEngines: pluginEngineOptions } : {}),
          onSelect: async (value, source) => {
            assertCurrent();
            setDraft((d) => ({
              ...d,
              ...(source?.deviceId
                ? { modelAgentKind: value.agent, modelAgentDeviceId: source.deviceId }
                : { modelAgentKind: undefined, modelAgentDeviceId: undefined }),
              agentKind: value.agent,
              model: value.modelId,
              providerId: value.providerId,
              effort: value.effort || "",
              fastMode: value.fast,
              modelGroup: undefined,
            }));
            setPickerVisible(false);
            return true;
          },
        }}
      />
    </>
  );
}
const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    sheet: {
      backgroundColor: colors.surfaceElevated,
      padding: spacing.lg,
      gap: spacing.md,
    },
    checkRow: { flexDirection: "row", alignItems: "center", gap: spacing.md, minHeight: 44 },
    checkLabel: { flex: 1, fontSize: typeScale.body, lineHeight: lineHeight.body,
      fontWeight: fontWeight.medium, color: colors.textPrimary },
    frequencies: { flexDirection: "row", flexWrap: "wrap", gap: spacing.sm },
    frequency: {
      minHeight: 44,
      justifyContent: "center",
      paddingHorizontal: spacing.sm,
      borderRadius: radius.control,
      borderWidth: 1,
      borderColor: colors.border,
    },
    selectedFrequency: {
      backgroundColor: colors.surfaceChip,
      borderColor: colors.borderStrong,
    },
    buttons: { flexDirection: "row", gap: spacing.lg },
    row: { minHeight: 44, paddingVertical: spacing.sm },
    title: {
      fontSize: typeScale.title,
      lineHeight: lineHeight.title,
      fontWeight: fontWeight.semibold,
      color: colors.textPrimary,
    },
    body: {
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.regular,
      color: colors.textPrimary,
    },
    hint: {
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.regular,
      color: colors.textTertiary,
    },
    input: {
      fontSize: typeScale.bodySmall,
      lineHeight: lineHeight.bodySmall,
      fontWeight: fontWeight.regular,
      color: colors.textPrimary,
      borderColor: colors.border,
      borderWidth: StyleSheet.hairlineWidth,
      borderRadius: radius.control,
      minHeight: 44,
      padding: spacing.sm,
    },
  });

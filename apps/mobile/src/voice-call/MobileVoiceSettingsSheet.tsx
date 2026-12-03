import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Check, RefreshCw, X } from 'lucide-react-native';
import { useTranslation } from 'react-i18next';
import {
  DL_VOICE_CALL_CHANNEL,
  type RemoteVoiceCallModelOption,
  type RemoteVoiceCallProtocol,
  type RemoteVoiceCallSelection,
  type RemoteVoiceCallSettingsResult,
} from '@cindy/device-link';
import { useAuth } from '@/auth/AuthContext';
import { Text, TextInput } from '@/components/AppText';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import {
  fontWeight,
  iconSize,
  iconStroke,
  radius,
  spacing,
  textStyles,
  useTheme,
  useThemedStyles,
  type ThemeColors,
} from '@/theme';
import {
  buildSelectionForModel,
  classifyRemoteVoiceSettingsError,
  COMPATIBLE_REMOTE_REALTIME_PROTOCOLS,
  findRemoteVoiceModel,
  isCindyGatewayAlias,
  parseRemoteVoiceSettingsResult,
  remoteVoiceModelKey,
  remoteVoiceSelectionKey,
  resolveRemoteVoiceOptions,
  visibleRemoteVoiceModels,
} from './mobileVoiceSettingsModel';
import { useMobileVoiceCallState } from './mobileVoiceCallStore';

export interface MobileVoiceSettingsSheetProps {
  visible: boolean;
  deviceId: string;
  deviceName: string;
  botId: string;
  botName: string;
  online: boolean;
  onClose: () => void;
  onClosed?: () => void;
}

export function MobileVoiceSettingsSheet(props: MobileVoiceSettingsSheetProps) {
  const { accountGeneration } = useAuth();
  const key = JSON.stringify([accountGeneration, props.deviceId, props.botId]);
  return <MobileVoiceSettingsSheetContent key={key} {...props} />;
}

function MobileVoiceSettingsSheetContent({
  visible,
  deviceId,
  deviceName,
  botId,
  botName,
  online,
  onClose,
  onClosed,
}: MobileVoiceSettingsSheetProps) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const insets = useSafeAreaInsets();
  const { invoke, openLink } = useDeviceLink();
  const callState = useMobileVoiceCallState();

  const [data, setData] = useState<RemoteVoiceCallSettingsResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errorKind, setErrorKind] = useState<'unsupported_host' | 'offline' | 'failed' | null>(null);
  const [saveError, setSaveError] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);
  const [manualVoice, setManualVoice] = useState('');

  const epochRef = useRef(0);
  const savingRef = useRef(false);
  const wasVisibleRef = useRef(visible);

  const load = useCallback(async () => {
    if (!online) {
      setErrorKind('offline');
      return;
    }
    const epoch = ++epochRef.current;
    setLoading(true);
    setErrorKind(null);
    setSaveError(false);
    try {
      await openLink(deviceId);
      const raw = await invoke(deviceId, DL_VOICE_CALL_CHANNEL, [{ op: 'get-settings', botId }]);
      if (epochRef.current !== epoch) return;
      const parsed = parseRemoteVoiceSettingsResult(raw);
      if (!parsed) {
        setErrorKind('unsupported_host');
        return;
      }
      setData(parsed);
    } catch (cause) {
      if (epochRef.current !== epoch) return;
      setErrorKind(classifyRemoteVoiceSettingsError(cause));
    } finally {
      if (epochRef.current === epoch) setLoading(false);
    }
  }, [botId, deviceId, invoke, online, openLink]);

  useEffect(() => {
    if (visible) {
      setManualOpen(false);
      setManualVoice('');
      setSaving(savingRef.current);
      if (online) void load();
    } else if (wasVisibleRef.current) {
      epochRef.current += 1;
      if (Platform.OS !== 'ios') onClosed?.();
    }
    wasVisibleRef.current = visible;
  }, [visible, online, load, onClosed]);

  const persist = useCallback(
    async (next: RemoteVoiceCallSelection | null) => {
      if (savingRef.current || !online) return;
      savingRef.current = true;
      setSaving(true);
      setSaveError(false);
      const epoch = epochRef.current;
      try {
        await openLink(deviceId);
        const raw = await invoke(deviceId, DL_VOICE_CALL_CHANNEL, [
          { op: 'set-settings', botId, selection: next },
        ]);
        if (epochRef.current !== epoch) return;
        const parsed = parseRemoteVoiceSettingsResult(raw);
        if (parsed) {
          setData(parsed);
          setManualOpen(false);
          setManualVoice('');
        } else {
          setSaveError(true);
        }
      } catch (cause) {
        if (epochRef.current !== epoch) return;
        const kind = classifyRemoteVoiceSettingsError(cause);
        if (kind === 'unsupported_host') setErrorKind('unsupported_host');
        else setSaveError(true);
      } finally {
        savingRef.current = false;
        setSaving(false);
      }
    },
    [botId, deviceId, invoke, online, openLink],
  );

  const models = data?.models ?? [];
  const selection = data?.selection ?? null;
  const previousSelection = data?.previousSelection ?? null;
  const resolvedDefault = data?.resolvedDefault ?? null;

  const visibleModels = useMemo(
    () => visibleRemoteVoiceModels(models, selection, previousSelection),
    [models, selection, previousSelection],
  );
  const selectedModel = useMemo(
    () => findRemoteVoiceModel(models, selection),
    [models, selection],
  );
  const activeSelection = selection ?? resolvedDefault;
  const activeModel = useMemo(
    () => findRemoteVoiceModel(models, activeSelection),
    [models, activeSelection],
  );

  const formatModelTitle = useCallback(
    (model: Pick<RemoteVoiceCallModelOption, 'providerId' | 'providerName' | 'id' | 'name'>) => {
      const alias = isCindyGatewayAlias(model.providerId, model.id);
      if (alias === 'standard') return t('message.voiceCall.settings.cindyStandard');
      if (alias === 'pro') return t('message.voiceCall.settings.cindyPro');
      const provider =
        model.providerId === 'xd'
          ? t('message.voiceCall.settings.cindyProvider')
          : model.providerName;
      return [model.name, provider].filter(Boolean).join(' · ');
    },
    [t],
  );

  const formatModelSubtitle = useCallback(
    (model: RemoteVoiceCallModelOption): string | null => {
      const alias = isCindyGatewayAlias(model.providerId, model.id);
      if (alias === 'standard') return t('message.voiceCall.settings.cindyStandardHint');
      if (alias === 'pro') return t('message.voiceCall.settings.cindyProHint');
      if (model.providerId !== 'xd') return t('message.voiceCall.settings.byokBadge');
      return null;
    },
    [t],
  );

  const voiceOptions = useMemo(() => {
    if (!activeSelection) return [];
    return resolveRemoteVoiceOptions(activeModel, activeSelection.protocol);
  }, [activeModel, activeSelection]);

  const currentVoice = activeSelection?.voice ?? '';
  const hasCustomVoiceSelected =
    !!currentVoice && !voiceOptions.some((option) => option.id === currentVoice);

  const inCallForBot =
    callState.target?.botId === botId &&
    callState.target?.deviceId === deviceId &&
    callState.snapshot.phase !== 'idle';

  const selectVoice = useCallback(
    (voice: string) => {
      const trimmed = voice.trim();
      if (!trimmed || !activeSelection) return;
      void persist({ ...activeSelection, voice: trimmed });
    },
    [activeSelection, persist],
  );

  const selectProtocol = useCallback(
    (protocol: RemoteVoiceCallProtocol) => {
      if (!activeSelection) return;
      const voices = resolveRemoteVoiceOptions(activeModel, protocol);
      const nextVoice = voices.some((v) => v.id === activeSelection.voice)
        ? activeSelection.voice
        : voices[0]?.id ?? activeSelection.voice;
      void persist({ ...activeSelection, protocol, voice: nextVoice });
    },
    [activeModel, activeSelection, persist],
  );

  const defaultSummary = useMemo(() => {
    if (!resolvedDefault) return t('message.voiceCall.settings.defaultNone');
    const matched = findRemoteVoiceModel(models, resolvedDefault);
    if (matched) return formatModelTitle(matched);
    const alias = isCindyGatewayAlias(resolvedDefault.providerId, resolvedDefault.modelId);
    if (alias === 'standard') return t('message.voiceCall.settings.cindyStandard');
    if (alias === 'pro') return t('message.voiceCall.settings.cindyPro');
    return resolvedDefault.modelId;
  }, [formatModelTitle, models, resolvedDefault, t]);

  const selectedKey = selection ? remoteVoiceSelectionKey(selection) : null;
  const controlsDisabled = loading || saving || !online;

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      onDismiss={Platform.OS === 'ios' ? () => onClosed?.() : undefined}
      onRequestClose={onClose}
    >
      <View
        style={[
          styles.root,
          { paddingTop: spacing.md, paddingBottom: Math.max(insets.bottom, spacing.lg) },
        ]}
      >
        <View style={styles.grabber} />
        <View style={styles.header}>
          <View style={styles.headerTitleGroup}>
            <Text style={styles.headerTitle} numberOfLines={1}>
              {t('message.voiceCall.settings.title')}
            </Text>
            <Text style={styles.headerSubtitle} numberOfLines={1}>
              {[botName, deviceName].filter(Boolean).join(' · ')}
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('message.voiceCall.settings.refresh')}
            disabled={loading || saving || !online}
            hitSlop={spacing.sm}
            onPress={() => void load()}
            style={({ pressed }) => [
              styles.headerIconButton,
              (loading || saving || !online) && styles.disabled,
              pressed && styles.pressed,
            ]}
            testID="voiceSettings.refresh"
          >
            <RefreshCw
              size={iconSize.sm}
              strokeWidth={iconStroke.regular}
              color={colors.textSecondary}
            />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('message.voiceCall.settings.close')}
            hitSlop={spacing.sm}
            onPress={onClose}
            style={({ pressed }) => [styles.headerIconButton, pressed && styles.pressed]}
            testID="voiceSettings.close"
          >
            <X size={iconSize.md} strokeWidth={iconStroke.regular} color={colors.textSecondary} />
          </Pressable>
        </View>

        <ScrollView
          style={styles.scroll}
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="handled"
        >
          {!online ? (
            <View style={styles.banner}>
              <Text style={styles.bannerText}>
                {t('message.voiceCall.settings.offline', { device: deviceName })}
              </Text>
            </View>
          ) : null}

          {inCallForBot ? (
            <View style={styles.banner}>
              <Text style={styles.bannerText}>
                {t('message.voiceCall.settings.nextCallHint')}
              </Text>
            </View>
          ) : null}

          {errorKind === 'unsupported_host' ? (
            <View style={styles.banner}>
              <Text style={styles.bannerText}>
                {t('message.voiceCall.settings.hostUpgrade', { device: deviceName })}
              </Text>
            </View>
          ) : errorKind === 'failed' ? (
            <View style={styles.banner} accessibilityRole="alert">
              <Text style={styles.errorText}>{t('message.voiceCall.settings.loadFailed')}</Text>
              <Pressable
                accessibilityRole="button"
                onPress={() => void load()}
                style={({ pressed }) => [styles.retryButton, pressed && styles.pressed]}
              >
                <Text style={styles.retryButtonLabel}>
                  {t('message.voiceCall.settings.retry')}
                </Text>
              </Pressable>
            </View>
          ) : null}

          {saveError ? (
            <View style={styles.banner} accessibilityRole="alert">
              <Text style={styles.errorText}>{t('message.voiceCall.settings.saveFailed')}</Text>
            </View>
          ) : null}

          {loading && !data ? (
            <View style={styles.loadingBox}>
              <ActivityIndicator color={colors.textSecondary} />
            </View>
          ) : data ? (
            <>
              <View style={styles.section}>
                <View style={styles.sectionHeaderRow}>
                  <Text accessibilityRole="header" style={styles.sectionLabel}>
                    {t('message.voiceCall.settings.modelSection')}
                  </Text>
                  {saving ? <ActivityIndicator size="small" color={colors.textSecondary} /> : null}
                </View>

                <View style={styles.card}>
                  <Pressable
                    accessibilityRole="radio"
                    accessibilityState={{ checked: selection === null, disabled: controlsDisabled }}
                    disabled={controlsDisabled}
                    onPress={() => void persist(null)}
                    style={({ pressed }) => [styles.row, pressed && styles.pressed]}
                    testID="voiceSettings.model.default"
                  >
                    <View style={styles.rowTextGroup}>
                      <Text style={styles.rowTitle}>
                        {t('message.voiceCall.settings.followDefault')}
                      </Text>
                      <Text style={styles.rowSubtitle} numberOfLines={2}>
                        {t('message.voiceCall.settings.followDefaultHint', {
                          model: defaultSummary,
                        })}
                      </Text>
                    </View>
                    {selection === null ? (
                      <Check
                        size={iconSize.md}
                        strokeWidth={iconStroke.medium}
                        color={colors.textPrimary}
                      />
                    ) : null}
                  </Pressable>

                  {visibleModels.map((model) => {
                    const key = remoteVoiceModelKey(model);
                    const selected = selectedKey === key;
                    const subtitle = formatModelSubtitle(model);
                    return (
                      <Pressable
                        key={key}
                        accessibilityRole="radio"
                        accessibilityState={{ checked: selected, disabled: controlsDisabled }}
                        disabled={controlsDisabled}
                        onPress={() =>
                          void persist(buildSelectionForModel(model, previousSelection))
                        }
                        style={({ pressed }) => [
                          styles.row,
                          styles.rowDivider,
                          pressed && styles.pressed,
                        ]}
                        testID={`voiceSettings.model.${model.id}`}
                      >
                        <View style={styles.rowTextGroup}>
                          <Text style={styles.rowTitle} numberOfLines={1}>
                            {formatModelTitle(model)}
                          </Text>
                          {subtitle ? (
                            <Text style={styles.rowSubtitle} numberOfLines={2}>
                              {subtitle}
                            </Text>
                          ) : null}
                        </View>
                        {selected ? (
                          <Check
                            size={iconSize.md}
                            strokeWidth={iconStroke.medium}
                            color={colors.textPrimary}
                          />
                        ) : null}
                      </Pressable>
                    );
                  })}

                  {selection && !selectedModel ? (
                    <View style={[styles.row, styles.rowDivider]}>
                      <View style={styles.rowTextGroup}>
                        <Text style={styles.rowTitle} numberOfLines={1}>
                          {selection.modelId}
                        </Text>
                        <Text style={styles.errorText}>
                          {t('message.voiceCall.settings.modelUnavailable')}
                        </Text>
                      </View>
                    </View>
                  ) : null}
                </View>

                {visibleModels.length === 0 ? (
                  <Text style={styles.footnote}>
                    {t('message.voiceCall.settings.noModelsHint', { device: deviceName })}
                  </Text>
                ) : (
                  <Text style={styles.footnote}>
                    {t('message.voiceCall.settings.byokDesktopHint', { device: deviceName })}
                  </Text>
                )}
              </View>

              {activeSelection && activeModel && !activeModel.protocolLocked ? (
                <View style={styles.section}>
                  <Text accessibilityRole="header" style={styles.sectionLabel}>
                    {t('message.voiceCall.settings.protocolSection')}
                  </Text>
                  <View style={styles.card}>
                    {COMPATIBLE_REMOTE_REALTIME_PROTOCOLS.map((protocol, index) => {
                      const selected = activeSelection.protocol === protocol;
                      return (
                        <Pressable
                          key={protocol}
                          accessibilityRole="radio"
                          accessibilityState={{ checked: selected, disabled: controlsDisabled }}
                          disabled={controlsDisabled}
                          onPress={() => selectProtocol(protocol)}
                          style={({ pressed }) => [
                            styles.row,
                            index > 0 && styles.rowDivider,
                            pressed && styles.pressed,
                          ]}
                        >
                          <Text style={styles.rowTitle}>
                            {protocol === 'openai-realtime'
                              ? 'OpenAI Realtime'
                              : 'Qwen-Audio Realtime'}
                          </Text>
                          {selected ? (
                            <Check
                              size={iconSize.md}
                              strokeWidth={iconStroke.medium}
                              color={colors.textPrimary}
                            />
                          ) : null}
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              ) : null}

              {activeSelection ? (
                <View style={styles.section}>
                  <Text accessibilityRole="header" style={styles.sectionLabel}>
                    {t('message.voiceCall.settings.voiceSection')}
                  </Text>
                  <View style={styles.card}>
                    {voiceOptions.map((option, index) => {
                      const selected = currentVoice === option.id;
                      return (
                        <Pressable
                          key={option.id}
                          accessibilityRole="radio"
                          accessibilityState={{ checked: selected, disabled: controlsDisabled }}
                          disabled={controlsDisabled}
                          onPress={() => selectVoice(option.id)}
                          style={({ pressed }) => [
                            styles.row,
                            index > 0 && styles.rowDivider,
                            pressed && styles.pressed,
                          ]}
                          testID={`voiceSettings.voice.${option.id}`}
                        >
                          <Text style={styles.rowTitle}>{option.name}</Text>
                          {selected ? (
                            <Check
                              size={iconSize.md}
                              strokeWidth={iconStroke.medium}
                              color={colors.textPrimary}
                            />
                          ) : null}
                        </Pressable>
                      );
                    })}

                    {hasCustomVoiceSelected ? (
                      <View
                        style={[
                          styles.row,
                          voiceOptions.length > 0 && styles.rowDivider,
                        ]}
                      >
                        <View style={styles.rowTextGroup}>
                          <Text style={styles.rowTitle}>{currentVoice}</Text>
                          <Text style={styles.rowSubtitle}>
                            {t('message.voiceCall.settings.customVoiceActive')}
                          </Text>
                        </View>
                        <Check
                          size={iconSize.md}
                          strokeWidth={iconStroke.medium}
                          color={colors.textPrimary}
                        />
                      </View>
                    ) : null}

                    <Pressable
                      accessibilityRole="button"
                      disabled={controlsDisabled}
                      onPress={() => {
                        setManualOpen((prev) => !prev);
                        if (!manualOpen) setManualVoice(hasCustomVoiceSelected ? currentVoice : '');
                      }}
                      style={({ pressed }) => [
                        styles.row,
                        (voiceOptions.length > 0 || hasCustomVoiceSelected) && styles.rowDivider,
                        pressed && styles.pressed,
                      ]}
                      testID="voiceSettings.voice.manualToggle"
                    >
                      <Text style={styles.rowSecondaryAction}>
                        {t('message.voiceCall.settings.manualVoice')}
                      </Text>
                    </Pressable>
                  </View>

                  {manualOpen ? (
                    <View style={styles.manualRow}>
                      <TextInput
                        accessibilityLabel={t('message.voiceCall.settings.manualVoicePlaceholder')}
                        autoCapitalize="none"
                        autoCorrect={false}
                        editable={!controlsDisabled}
                        onChangeText={setManualVoice}
                        onSubmitEditing={() => selectVoice(manualVoice)}
                        placeholder={t('message.voiceCall.settings.manualVoicePlaceholder')}
                        placeholderTextColor={colors.textPlaceholder}
                        returnKeyType="done"
                        style={styles.manualInput}
                        value={manualVoice}
                      />
                      <Pressable
                        accessibilityRole="button"
                        disabled={controlsDisabled || !manualVoice.trim()}
                        onPress={() => selectVoice(manualVoice)}
                        style={({ pressed }) => [
                          styles.manualSaveButton,
                          (controlsDisabled || !manualVoice.trim()) && styles.disabled,
                          pressed && styles.pressed,
                        ]}
                      >
                        <Text style={styles.manualSaveLabel}>
                          {t('message.voiceCall.settings.applyVoice')}
                        </Text>
                      </Pressable>
                    </View>
                  ) : null}

                  <Text style={styles.footnote}>
                    {t('message.voiceCall.settings.scopeFootnote')}
                  </Text>
                </View>
              ) : null}
            </>
          ) : null}
        </ScrollView>
      </View>
    </Modal>
  );
}

const makeStyles = (colors: ThemeColors) =>
  StyleSheet.create({
    root: {
      backgroundColor: colors.surface,
      flex: 1,
    },
    grabber: {
      alignSelf: 'center',
      backgroundColor: colors.sheetGrabber,
      borderRadius: radius.pill,
      height: 4,
      marginBottom: spacing.sm,
      width: 36,
    },
    header: {
      alignItems: 'center',
      borderBottomColor: colors.border,
      borderBottomWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row',
      gap: spacing.sm,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
    },
    headerTitleGroup: {
      flex: 1,
      gap: spacing.xs,
      minWidth: 0,
    },
    headerTitle: {
      ...textStyles.subtitle,
      color: colors.textPrimary,
      fontWeight: fontWeight.semibold,
    },
    headerSubtitle: {
      ...textStyles.caption,
      color: colors.textTertiary,
    },
    headerIconButton: {
      alignItems: 'center',
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      height: 36,
      justifyContent: 'center',
      width: 36,
    },
    scroll: {
      flex: 1,
    },
    scrollContent: {
      gap: spacing.xl,
      padding: spacing.lg,
    },
    loadingBox: {
      alignItems: 'center',
      justifyContent: 'center',
      paddingVertical: spacing.xxl,
    },
    banner: {
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      gap: spacing.sm,
      padding: spacing.md,
    },
    bannerText: {
      ...textStyles.footnote,
      color: colors.textSecondary,
    },
    errorText: {
      ...textStyles.footnote,
      color: colors.errorText,
    },
    retryButton: {
      alignSelf: 'flex-start',
      backgroundColor: colors.surfaceChip,
      borderRadius: radius.pill,
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.xs,
    },
    retryButtonLabel: {
      ...textStyles.footnote,
      color: colors.textPrimary,
      fontWeight: fontWeight.medium,
    },
    section: {
      gap: spacing.sm,
    },
    sectionHeaderRow: {
      alignItems: 'center',
      flexDirection: 'row',
      justifyContent: 'space-between',
      paddingHorizontal: spacing.xs,
    },
    sectionLabel: {
      ...textStyles.footnote,
      color: colors.textTertiary,
      fontWeight: fontWeight.semibold,
      paddingHorizontal: spacing.xs,
    },
    card: {
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.container,
      borderWidth: StyleSheet.hairlineWidth,
      overflow: 'hidden',
    },
    row: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.md,
      minHeight: 48,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.md,
    },
    rowDivider: {
      borderTopColor: colors.border,
      borderTopWidth: StyleSheet.hairlineWidth,
    },
    rowTextGroup: {
      flex: 1,
      gap: spacing.xs,
      minWidth: 0,
    },
    rowTitle: {
      ...textStyles.body,
      color: colors.textPrimary,
      flexShrink: 1,
    },
    rowSubtitle: {
      ...textStyles.footnote,
      color: colors.textSecondary,
    },
    rowSecondaryAction: {
      ...textStyles.body,
      color: colors.textSecondary,
    },
    footnote: {
      ...textStyles.footnote,
      color: colors.textTertiary,
      paddingHorizontal: spacing.xs,
    },
    manualRow: {
      alignItems: 'center',
      flexDirection: 'row',
      gap: spacing.sm,
    },
    manualInput: {
      ...textStyles.body,
      backgroundColor: colors.surfaceElevated,
      borderColor: colors.border,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      color: colors.textPrimary,
      flex: 1,
      minHeight: 44,
      paddingHorizontal: spacing.lg,
      paddingVertical: spacing.sm,
    },
    manualSaveButton: {
      alignItems: 'center',
      backgroundColor: colors.cta,
      borderRadius: radius.pill,
      justifyContent: 'center',
      minHeight: 44,
      paddingHorizontal: spacing.lg,
    },
    manualSaveLabel: {
      ...textStyles.bodySmall,
      color: colors.ctaText,
      fontWeight: fontWeight.medium,
    },
    disabled: {
      opacity: 0.45,
    },
    pressed: {
      opacity: 0.72,
    },
  });

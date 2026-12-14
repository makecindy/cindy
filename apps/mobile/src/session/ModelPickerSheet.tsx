import type { ScrollViewInstance, TextInputInstance } from 'react-native';
import { modelNeedsReselection } from './modelReselection';
import {
  NATIVE_SHEET_DISMISS_FALLBACK_MS,
} from './nativeModalPresentation';
import { UnifiedModelPickerSheet, type UnifiedMobilePickerOptions } from './UnifiedModelPickerSheet';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, Search, X } from 'lucide-react-native';
import { Animated, Dimensions, Easing, Platform, Pressable, StyleSheet, View, useWindowDimensions } from 'react-native';

import { Text, TextInput } from '@/components/AppText';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { MobileAgentCapabilities, MobileChoiceOption, MobileModelOption } from '@/session/agentCapabilities';
import type { DeviceApiKeyStatus } from '@/device-link/deviceModelMetaCache';
import type { MobileModelPricingMap } from '@/device-link/mobileMakerTransport';
import type { ProviderView } from '@cindy/model-providers/registry';
import type { AgentKind } from '@cindy/model-providers/types';
import { MobileModelPickerList, type ModelOptionsOpenTarget } from '@/session/MobileModelPickerList';
import { MobileAgentSwitcher } from '@/session/MobileAgentSwitcher';
import { MobilePermissionPickerList } from '@/session/MobilePermissionPickerList';
import { ModelOptionsSheetView } from '@/session/ModelOptionsSheetView';
import { ComposerSheet } from './ComposerSheet';
import { ModelPickerNativeHeader } from './ModelPickerNativeHeader';
import { SheetModal } from '@/session/SheetModal';
import { SheetSurface } from '@/session/SheetSurface';
import { computeContextSheetSnapHeights, type ContextSheetSnap } from '@/session/contextSheetModel';
import type { MobileModelMemoryAccessors } from '@/session/draftModelMemory';
import {
  canUseFlatModelFallback,
  filterFlatModelOptions,
  findOptionsTarget,
  modelPickerSheetTitle,
  settleModelPickerSheetBack,
  type ModelPickerSheetView,
} from '@/session/modelPickerSheetModel';
import { rowFastEditable } from '@/session/modelPickerRows';
import { permissionPresentation } from '@/session/permissionPresentation';
import {
  buildMobileModelSections,
  flattenProviderSections,
  type ProviderModelRow,
} from '@/session/providerModelSections';
import { iconSize, iconStroke, useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, lineHeight, motionDuration, motionEasing, radius, spacing, typeScale } from '@/theme/tokens';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import {
  mobileAgentLabel,
  type MobileSessionAgentKind,
} from '@/session/sessionAgentSwitch';

const SECONDARY_SLIDE_IN_EASING = Easing.bezier(...motionEasing.out);
const SECONDARY_SLIDE_OUT_EASING = Easing.bezier(...motionEasing.in);

const EMPTY_FLAT_OPTIONS: readonly MobileModelOption[] = [];

export interface ModelPickerSheetProps {
  title?: string;
  unified: UnifiedMobilePickerOptions;
  visible: boolean;
  onClose(): void;
  onClosed?(): void;
  providers: readonly ProviderView[];
  modelVisibilityOverrides?: Record<string, boolean>;
  flatOptions: readonly MobileModelOption[];
  providersReady?: boolean;
  providersUnsupported?: boolean;
  agentKind: AgentKind;
  agentSwitch?: {
    currentAgentKind: MobileSessionAgentKind;
    browsingAgentKind: MobileSessionAgentKind;
    disabled?: boolean;
    onBrowseAgent(next: MobileSessionAgentKind): boolean | void | Promise<boolean | void>;
  };
  capabilities: MobileAgentCapabilities | null;
  activeModelId: string;
  existingSessionRoute?: boolean;
  subscriptionTaskId?: string;
  selectedProviderId: string | null;
  selectedEffort: string;
  selectedFastMode: boolean | 'ultrafast';
  loading?: boolean;
  disabled?: boolean;
  emptyHint?: string;
  loadingHint?: string;
  onSelectProviderRow(row: ProviderModelRow): void;
  onSelectFlatModel(option: MobileModelOption): void;
  onChangeSelectedEffort?(effort: string): void;
  onChangeSelectedFastMode?(enabled: boolean | 'ultrafast'): void | Promise<void>;
  modelMemory?: MobileModelMemoryAccessors;
  pricing?: MobileModelPricingMap | null;
  apiKeyStatus?: DeviceApiKeyStatus;
  permissionOptions: readonly MobileChoiceOption[];
  activePermissionMode: string;
  onSelectPermissionMode(mode: string): void;
  permissionDisabled?: boolean;
  hidePermissionTrigger?: boolean;
  keyboardAvoidingBehavior: 'height' | 'padding' | undefined;
  testID?: string;
}

const CLOSED_UNMOUNT_FALLBACK_MS = NATIVE_SHEET_DISMISS_FALLBACK_MS + 100;

export function ModelPickerSheet(props: ModelPickerSheetProps) {
  if (props.unified && !props.providersUnsupported) return <UnifiedModelPickerSheet {...props} unified={props.unified} />;
  return <LegacyModelPickerSheet {...props} />;
}

function LegacyModelPickerSheet(props: ModelPickerSheetProps) {
  const [mounted, setMounted] = useState(props.visible);
  if (props.visible && !mounted) setMounted(true);
  const visibleRef = useRef(props.visible);
  visibleRef.current = props.visible;
  const onClosedRef = useRef(props.onClosed);
  onClosedRef.current = props.onClosed;
  useEffect(() => {
    if (props.visible || !mounted) return;
    const timer = setTimeout(() => {
      if (!visibleRef.current) setMounted(false);
    }, CLOSED_UNMOUNT_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [props.visible, mounted]);
  const handleClosed = useCallback(() => {
    if (!visibleRef.current) setMounted(false);
    onClosedRef.current?.();
  }, []);
  if (!props.visible && !mounted) return null;
  return <LegacyModelPickerSheetBody {...props} onClosed={handleClosed} />;
}
function LegacyModelPickerSheetBody({
  visible,
  title,
  onClose,
  onClosed,
  providers,
  modelVisibilityOverrides,
  flatOptions,
  providersReady = false,
  providersUnsupported = false,
  agentKind,
  agentSwitch,
  capabilities,
  activeModelId,
  selectedProviderId,
  existingSessionRoute,
  selectedEffort,
  selectedFastMode,
  loading = false,
  disabled = false,
  emptyHint,
  loadingHint,
  onSelectProviderRow,
  onSelectFlatModel,
  onChangeSelectedEffort,
  onChangeSelectedFastMode,
  modelMemory,
  pricing = null,
  apiKeyStatus = 'unknown',
  permissionOptions,
  activePermissionMode,
  onSelectPermissionMode,
  permissionDisabled = false,
  hidePermissionTrigger = false,
  keyboardAvoidingBehavior,
  testID = 'modelSheet',
}: ModelPickerSheetProps) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const { height: windowHeight } = useWindowDimensions();
  const insets = useSafeAreaInsets();

  const [view, setView] = useState<ModelPickerSheetView>({ kind: 'models' });
  const [primarySnap, setPrimarySnap] = useState<ContextSheetSnap>('half');
  const [secondarySnap, setSecondarySnap] = useState<ContextSheetSnap>('half');
  const [query, setQuery] = useState('');
  const scrollRef = useRef<ScrollViewInstance | null>(null);
  const searchInputRef = useRef<TextInputInstance>(null);
  const didAutoScrollRef = useRef(false);
  const secondaryTranslate = useRef(new Animated.Value(windowHeight)).current;
  const secondaryAnimatingRef = useRef(false);

  const windowHeightRef = useRef(windowHeight);
  useEffect(() => {
    windowHeightRef.current = windowHeight;
  }, [windowHeight]);

  useEffect(() => {
    if (!visible) return;
    setView({ kind: 'models' });
    setPrimarySnap('half');
    setSecondarySnap('half');
    setQuery('');
    didAutoScrollRef.current = false;
    secondaryTranslate.setValue(windowHeightRef.current);
    secondaryAnimatingRef.current = false;
  }, [visible, secondaryTranslate]);

  const heights = useMemo(
    () => computeContextSheetSnapHeights({ safeAreaTopInset: insets.top, screenHeight: windowHeight }),
    [insets.top, windowHeight],
  );

  const sections = useMemo(
    () =>
      buildMobileModelSections({
        providers,
        agentKind,
        selectedModelId: activeModelId,
        selectedProviderId,
        query,
        visibilityOverrides: modelVisibilityOverrides,
        existingSessionRoute,
      }),
    [providers, modelVisibilityOverrides, agentKind, activeModelId, selectedProviderId, query, existingSessionRoute],
  );
  const providerRows = useMemo(() => flattenProviderSections(sections.sections), [sections]);
  const allSections = useMemo(
    () =>
      buildMobileModelSections({
        providers,
        agentKind,
        selectedModelId: activeModelId,
        selectedProviderId,
        visibilityOverrides: modelVisibilityOverrides,
        existingSessionRoute,
      }),
    [providers, modelVisibilityOverrides, agentKind, activeModelId, selectedProviderId, existingSessionRoute],
  );
  const allRows = useMemo(() => flattenProviderSections(allSections.sections), [allSections]);
  const filteredFlatOptions = useMemo(
    () => filterFlatModelOptions(flatOptions, query),
    [flatOptions, query],
  );
  const browsingOtherAgent = !!agentSwitch
    && agentSwitch.browsingAgentKind !== agentSwitch.currentAgentKind;
  const allowFlatFallback = canUseFlatModelFallback({ providers, providersReady, providersUnsupported, browsingOtherAgent, loading });
  const availableFlatOptions = allowFlatFallback ? flatOptions : EMPTY_FLAT_OPTIONS;
  const effectiveFlatOptions = allowFlatFallback ? filteredFlatOptions : EMPTY_FLAT_OPTIONS;

  const hasQuery = query.trim().length > 0;
  const noResults = hasQuery && providerRows.length === 0 && effectiveFlatOptions.length === 0;

  const reduceMotion = useReduceMotionEnabled();
  const animateSecondary = reduceMotion === false;
  const openSecondary = useCallback(
    (next: ModelPickerSheetView) => {
      if (Platform.OS === 'ios') { setView(next); return; }
      if (secondaryAnimatingRef.current) return;
      const search = searchInputRef.current;
      if (next.kind === 'options' && Platform.OS === 'android' && search?.isFocused()) {
        const screen = Dimensions.get('screen');
        // The list stays mounted behind the options page; release its hidden editor without clearing the query.
        if (Math.min(screen.width, screen.height) >= 600) search.blur();
      }
      secondaryAnimatingRef.current = true;
      setSecondarySnap('half');
      setView(next);
      secondaryTranslate.setValue(windowHeight);
      Animated.timing(secondaryTranslate, {
        duration: animateSecondary ? motionDuration.enter : 0,
        easing: SECONDARY_SLIDE_IN_EASING,
        toValue: 0,
        useNativeDriver: true,
      }).start(() => {
        secondaryAnimatingRef.current = false;
      });
    },
    [animateSecondary, secondaryTranslate, windowHeight],
  );
  const handleOpenOptions = useCallback(
    (target: ModelOptionsOpenTarget) =>
      openSecondary({ kind: 'options', providerId: target.providerId, modelId: target.modelId }),
    [openSecondary],
  );
  const backToModels = useCallback(() => {
    if (Platform.OS === 'ios') { setView({ kind: 'models' }); return; }
    if (secondaryAnimatingRef.current) return;
    secondaryAnimatingRef.current = true;
    Animated.timing(secondaryTranslate, {
      duration: animateSecondary ? motionDuration.exit : 0,
      easing: SECONDARY_SLIDE_OUT_EASING,
      toValue: windowHeight,
      useNativeDriver: true,
    }).start(() => {
      secondaryAnimatingRef.current = false;
      setView({ kind: 'models' });
    });
  }, [animateSecondary, secondaryTranslate, windowHeight]);

  const handleRequestClose = useCallback(() => {
    const settled = settleModelPickerSheetBack(view);
    if (settled.close) {
      onClose();
      return;
    }
    backToModels();
  }, [view, onClose, backToModels]);

  const optionsTarget = useMemo(
    () => findOptionsTarget(view, allRows, availableFlatOptions),
    [view, allRows, availableFlatOptions],
  );
  useEffect(() => {
    if (view.kind === 'options' && !optionsTarget) backToModels();
  }, [view, optionsTarget, backToModels]);

  const handlePrimarySnapChange = useCallback((next: ContextSheetSnap) => {
    if (next === 'half' && Platform.OS === 'android') searchInputRef.current?.blur();
    setPrimarySnap(next);
  }, []);

  const handleSelectedRowLayout = useCallback(
    (y: number): void => {
      if (didAutoScrollRef.current || hasQuery) return;
      didAutoScrollRef.current = true;
      scrollRef.current?.scrollTo({ y: Math.max(0, y - 44), animated: false });
    },
    [hasQuery],
  );

  const secondaryTitle = modelPickerSheetTitle(view, allRows, availableFlatOptions);
  const permission = permissionPresentation(
    activePermissionMode,
    permissionOptions.find((o) => o.id === activePermissionMode)?.label,
  );
  const permissionLabel = permission.label;

  const searchRow = (
    <View style={styles.searchRow}>
      <Search color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
      <TextInput
        accessibilityLabel={t('models.picker.searchAccessibility')}
        autoCapitalize="none"
        autoCorrect={false}
        onFocus={Platform.OS === 'android' ? () => setPrimarySnap('full') : undefined}
        onChangeText={setQuery}
        placeholder={t('models.picker.searchPlaceholder')}
        placeholderTextColor={colors.textPlaceholder}
        ref={searchInputRef}
        style={styles.searchInput}
        testID={`${testID}.search`}
        value={query}
      />
      {query ? (
        <Pressable
          accessibilityLabel={t('devices.detail.search.clearA11y')}
          accessibilityRole="button"
          hitSlop={8}
          onPress={() => setQuery('')}
          style={({ pressed }) => [styles.searchClear, pressed && { opacity: 0.6 }]}
          testID={`${testID}.search.clear`}
        >
          <X color={colors.textTertiary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
        </Pressable>
      ) : null}
    </View>
  );

  const agentContent = (<>
      {providersReady && modelNeedsReselection(modelVisibilityOverrides, agentKind, activeModelId, selectedProviderId) ? (
        <Text style={styles.modelHiddenHint} testID={`${testID}.modelHiddenHint`}>
          {t('session.common.modelHiddenReselect', { model: activeModelId })}
        </Text>
      ) : null}
      {agentSwitch ? (
        <>
          <MobileAgentSwitcher
            disabled={disabled || agentSwitch.disabled}
            onChange={async (next) => {
              const changed = await agentSwitch.onBrowseAgent(next);
              if (changed === false) return false;
              setQuery('');
              if (view.kind !== 'models') backToModels();
              return true;
            }}
            value={agentSwitch.browsingAgentKind}
          />
          {browsingOtherAgent ? (
            <Text style={styles.agentSwitchHint} testID={`${testID}.agentSwitchHint`}>
              {t('models.picker.agentSwitchHint', { agent: mobileAgentLabel(agentSwitch.browsingAgentKind) })}
            </Text>
          ) : null}
        </>
      ) : null}
    </>);

  const primaryPinnedTop = (
    <View style={styles.pinnedTop}>
      {agentContent}
      {searchRow}
    </View>
  );

  const permissionRowDisabled = permissionDisabled || browsingOtherAgent;
  const permissionRow = hidePermissionTrigger ? null : (
    <Pressable
      accessibilityLabel={t('models.picker.permissionModeAccessibility', { mode: permissionLabel })}
      accessibilityRole="button"
      accessibilityState={{ disabled: permissionRowDisabled }}
      disabled={permissionRowDisabled}
      onPress={() => openSecondary({ kind: 'permission' })}
      style={({ pressed }) => [
        styles.permissionRow,
        permissionRowDisabled && styles.permissionRowDisabled,
        pressed && { opacity: 0.6 },
      ]}
      testID={`${testID}.permissionTrigger`}
    >
      <View style={styles.permissionRowMain}>
        <Text numberOfLines={1} style={styles.permissionRowTitle}>
          {t('models.picker.permissionTitle')}
        </Text>
        <Text numberOfLines={1} style={styles.permissionRowSubtitle}>
          {permissionLabel}
        </Text>
      </View>
      <ChevronRight color={colors.textTertiary} size={iconSize.md} strokeWidth={iconStroke.regular} />
    </Pressable>
  );

  const modelList = (          <MobileModelPickerList
            activeModelId={activeModelId}
            activeSourceId={sections.activeSourceId}
            agentKind={agentKind}
            apiKeyStatus={apiKeyStatus}
            capabilities={capabilities}
            disabled={disabled}
            emptyHint={browsingOtherAgent
              ? t('models.picker.crossAgentEmptyHint', { agent: mobileAgentLabel(agentSwitch!.browsingAgentKind) })
              : emptyHint}
            flatOptions={effectiveFlatOptions}
            loading={loading}
            loadingHint={loadingHint}
            modelMemory={modelMemory}
            providerRows={providerRows}
            onOpenOptions={handleOpenOptions}
            onSelectFlatModel={onSelectFlatModel}
            onSelectProviderRow={onSelectProviderRow}
            onSelectedRowLayout={handleSelectedRowLayout}
            selectedEffort={selectedEffort}
            selectedFastMode={selectedFastMode}
            testID={`${testID}.option`}
          />);
  const secondaryContent = (view.kind === 'permission' ? (
              <MobilePermissionPickerList
                activeMode={activePermissionMode}
                disabled={permissionDisabled}
                onSelect={(mode) => {
                  onSelectPermissionMode(mode);
                  backToModels();
                }}
                options={permissionOptions}
                testID={`${testID}.permissionOption`}
              />
            ) : view.kind === 'options' && optionsTarget ? (
              <ModelOptionsSheetView
                agentKind={agentKind}
                capabilities={capabilities}
                contextWindow={optionsTarget.contextWindow}
                disabled={disabled}
                displayName={optionsTarget.displayName}
                fastEditable={optionsTarget.provider
                  ? rowFastEditable({
                      provider: optionsTarget.provider,
                      modelId: optionsTarget.model.id,
                      agentKind,
                      hasFastModeCap: capabilities?.hasFastMode === true,
                    })
                  : capabilities?.hasFastMode === true &&
                    optionsTarget.model.supportsFastMode === true}
                model={optionsTarget.model}
                modelMemory={modelMemory}
                onChangeSelectedEffort={onChangeSelectedEffort}
                onChangeSelectedFastMode={onChangeSelectedFastMode}
                pricing={pricing}
                provider={optionsTarget.provider}
                providerId={view.providerId}
                selected={
                  view.modelId === activeModelId &&
                  (view.providerId === null || view.providerId === sections.activeSourceId)
                }
                selectedEffort={selectedEffort}
                selectedFastMode={selectedFastMode}
                testID={`${testID}.options`}
              />
            ) : null);
  if (Platform.OS === 'ios') {
    return (
      <ComposerSheet nativeContent visible={visible} onClose={onClose} onClosed={onClosed} backLabel={t('models.picker.backToModels')}
        title={view.kind === 'models' ? title ?? t('models.picker.title') : secondaryTitle}
        onBack={view.kind === 'models' ? undefined : backToModels} testID={testID}>
        {view.kind === 'models' ? <>
          <ModelPickerNativeHeader query={query} onChangeQuery={setQuery}
            agentContent={agentContent} noResults={noResults} permissionLabel={permissionLabel}
            permissionDisabled={permissionDisabled || browsingOtherAgent}
            onPermission={hidePermissionTrigger ? undefined : () => openSecondary({ kind: 'permission' })}
            testID={testID} />
          {!noResults ? modelList : null}
        </> : secondaryContent}
      </ComposerSheet>
    );
  }

  return (
    <SheetModal
      onClosed={onClosed}
      backdropTestID={`${testID}.backdrop`}
      keyboardAvoiding
      keyboardAvoidingBehavior={keyboardAvoidingBehavior}
      onBackdropPress={onClose}
      onRequestClose={handleRequestClose}
      visible={visible}
    >
      <View
        accessibilityElementsHidden={view.kind !== 'models'}
        importantForAccessibility={view.kind !== 'models' ? 'no-hide-descendants' : 'auto'}
        pointerEvents={view.kind !== 'models' ? 'none' : 'auto'}
      >
        <SheetSurface
          bottomInset={insets.bottom}
          heights={heights}
          onClose={onClose}
          onSnapChange={handlePrimarySnapChange}
          pinnedTop={primaryPinnedTop}
          scrollRef={scrollRef}
          snap={primarySnap}
          testID={testID}
          title={title ?? t('models.picker.title')}
        >
          {permissionRow}
          {noResults ? (
            <Text style={styles.noResults} testID={`${testID}.noResults`}>{t('models.picker.noResults')}</Text>
          ) : (
            modelList
          )}
        </SheetSurface>
      </View>
      {view.kind !== 'models' ? (
        <Animated.View
          style={[styles.secondaryLayer, { transform: [{ translateY: secondaryTranslate }] }]}
          testID={`${testID}.secondaryLayer`}
        >
          <Pressable
            accessibilityLabel={t('models.picker.backToModels')}
            accessibilityRole="button"
            onPress={backToModels}
            style={styles.secondaryBackdrop}
            testID={`${testID}.secondaryBackdrop`}
          />
          <SheetSurface
            backAccessibilityLabel={t('models.picker.backToModels')}
            bottomInset={insets.bottom}
            heights={heights}
            onBack={backToModels}
            onClose={backToModels}
            onSnapChange={setSecondarySnap}
            snap={secondarySnap}
            testID={view.kind === 'permission' ? `${testID}.permissionSheet` : `${testID}.optionsSheet`}
            title={secondaryTitle}
          >
            {secondaryContent}
          </SheetSurface>
        </Animated.View>
      ) : null}
    </SheetModal>
  );
}

function makeStyles(colors: ThemeColors) {
  return {
    secondaryLayer: {
      bottom: 0,
      justifyContent: 'flex-end' as const,
      left: 0,
      position: 'absolute' as const,
      right: 0,
      top: 0,
    },
    secondaryBackdrop: {
      backgroundColor: colors.overlay,
      flex: 1,
    },
    searchRow: {
      alignItems: 'center' as const,
      borderColor: colors.borderStrong,
      borderRadius: radius.pill,
      borderWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row' as const,
      gap: spacing.sm,
      marginBottom: spacing.xs,
      minHeight: 36,
      paddingLeft: spacing.md,
      paddingRight: spacing.xs,
    },
    searchClear: {
      alignItems: 'center' as const,
      height: 36,
      justifyContent: 'center' as const,
      width: 36,
    },
    searchInput: {
      color: colors.textPrimary,
      flex: 1,
      fontSize: typeScale.footnote,
      minWidth: 0,
      paddingVertical: 0,
    },
    noResults: {
      color: colors.textTertiary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.md,
      textAlign: 'center' as const,
    },
    pinnedTop: {
      gap: spacing.sm,
    },
    modelHiddenHint: {
      color: colors.textSecondary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
      paddingHorizontal: spacing.xs,
    },
    agentSwitchHint: {
      color: colors.textTertiary,
      fontSize: typeScale.footnote,
      lineHeight: lineHeight.caption,
      paddingHorizontal: spacing.xs,
    },
    permissionRow: {
      alignItems: 'center' as const,
      borderBottomColor: colors.border,
      borderBottomWidth: StyleSheet.hairlineWidth,
      flexDirection: 'row' as const,
      gap: spacing.md,
      minHeight: 52,
    },
    permissionRowMain: {
      flex: 1,
      minWidth: 0,
    },
    permissionRowTitle: {
      color: colors.textPrimary,
      fontSize: typeScale.body,
      lineHeight: lineHeight.body,
      fontWeight: fontWeight.medium,
    },
    permissionRowSubtitle: {
      color: colors.textSecondary,
      fontSize: typeScale.caption,
      lineHeight: lineHeight.caption,
      fontWeight: fontWeight.regular,
    },
    permissionRowDisabled: {
      opacity: 0.5,
    },
  };
}

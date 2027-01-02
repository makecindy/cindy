import { mcpAppInitialHeight, parseMcpAppSource, parseMcpAppCustomMcp, isExceptionalPluginSource } from '@cindy/maker-shared/mcp-apps';
import { MCP_APP_MAX_HEIGHT } from '@cindy/maker-shared/mcp-app-controller';
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ActivityIndicator, Dimensions, Keyboard, Pressable, StyleSheet, View, type ViewInstance } from 'react-native';
import { MessageListRevealContext, MessageListKeepKeyboardContext } from './messageListReveal';
import { MessageListItemViewableContext, MessageListVisibilityContext } from './messageListVisibility';
import { useTranslation } from 'react-i18next';
import { isSharedTaskPeer } from '@cindy/device-link';
import { Text } from '@/components/AppText';
import { useTheme, textStyles, fontWeight, radius, spacing } from '@/theme';
import { useMcpAppViews, NativeMcpAppSlot, mcpAppSurfaceAvailable } from './McpAppViews';
import type { McpAppView, McpAppViewState } from './mcpAppView';
import { MCP_APP_DEFAULT_HEIGHT, MCP_APP_LOADING_HEIGHT } from './mcpAppView';
import { getLoadedMobileHeights, getMobileHeights, subscribeMobileHeights } from './mcpAppMeasuredHeights';

interface McpAppCardProps {
  initialHeight?: unknown;
  pageSession?: true;
  onPageReady?(ready: boolean): void;
  onManagePlugin?(): void;
  plugin?: unknown; customMcp?: unknown;
  deviceId?: string; sessionId: string; clientId: string; title: string; active?: boolean; fallbackText?: string;
}
function McpAppIdentity({ title, plugin, customMcp }: Pick<McpAppCardProps, 'title' | 'plugin' | 'customMcp'>) {
  const { t } = useTranslation();
  const { colors } = useTheme();
  const identity = plugin && typeof plugin === 'object' ? plugin as { name?: string; source?: unknown } : undefined;
  const origin = identity?.source === undefined ? undefined : parseMcpAppSource(identity.source);
  const custom = parseMcpAppCustomMcp(customMcp);
  const label = origin && isExceptionalPluginSource(origin) ? t(`mcpApps.source.${origin.kind}`) : custom ? t('mcpApps.customMcp') : undefined;
  return <><Text style={[styles.title, { color: colors.textPrimary }]}>{identity?.name || (custom && custom !== true ? custom.name : title) || t('mcpApps.appName')}</Text>
    {label && <Text style={[styles.source, { color: custom ? colors.textSecondary : colors.warningFg }]}>{label}</Text>}</>;
}

export function McpAppCard(props: McpAppCardProps) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  if (isSharedTaskPeer(props.deviceId) && !props.pageSession) return (
    <View style={[styles.card, { borderColor: colors.border, backgroundColor: colors.surface }]}>
      <View style={styles.header}>
        <McpAppIdentity {...props} />
      </View>
      {props.fallbackText ? <Text selectable style={[styles.historyText, { color: colors.textPrimary }]}>{props.fallbackText}</Text> : null}
      <Text style={[styles.error, { color: colors.textSecondary }]}>{t('mcpApps.sharedTaskReadOnly')}</Text>
    </View>
  );
  return <MeasuredMcpAppCard {...props} />;
}

function MeasuredMcpAppCard(props: McpAppCardProps) {
  useSyncExternalStore(subscribeMobileHeights, getLoadedMobileHeights);
  return <InteractiveMcpAppCard {...props} />;
}

function InteractiveMcpAppCard({ deviceId, sessionId, clientId, title, active = true, fallbackText, plugin, customMcp, initialHeight, pageSession, onPageReady, onManagePlugin }: McpAppCardProps) {
  const host = useMcpAppViews();
  const { colors, mode } = useTheme();
  const { t, i18n } = useTranslation();
  const [attempt, setAttempt] = useState(0);
  const [view, setView] = useState<McpAppView>();
  const pageHeight = mcpAppInitialHeight(initialHeight);
  const declaredHeight = pageHeight ?? MCP_APP_DEFAULT_HEIGHT;
  const [state, setState] = useState<McpAppViewState>({ loading: true, height: declaredHeight, unmeasured: true });
  const foreground = host?.foreground ?? false;
  const list = useContext(MessageListVisibilityContext);
  const rowVisible = useContext(MessageListItemViewableContext);
  const card = useRef<ViewInstance>(null);
  const [watchQuota, setWatchQuota] = useState(false);
  const [quotaOffscreen, setQuotaOffscreen] = useState(false);
  const checkQuota = useRef<() => boolean>(() => true);
  checkQuota.current = () => {
    const bounds = card.current?.getBoundingClientRect?.();
    const viewport = list?.viewport?.();
    const visible = active && rowVisible !== false && (!list || !bounds || (bounds.height > 0 &&
      bounds.bottom > (viewport?.top ?? 0) && bounds.top < (viewport?.bottom ?? Dimensions.get('window').height)));
    setQuotaOffscreen(!visible);
    return visible;
  };
  useLayoutEffect(() => {
    if (!watchQuota) return;
    checkQuota.current();
    return list?.onViewportChange(() => { checkQuota.current(); });
  }, [watchQuota, list, active, rowVisible]);
  useEffect(() => {
    if (view?.document) setWatchQuota(false);
  }, [view?.document]);
  const surfaceActive = (active || !!state.focus) && !quotaOffscreen;
  const width = useRef(0);
  const viewportHeight = useRef(0);
  const frame = useRef<ViewInstance>(null);
  const reveal = useContext(MessageListRevealContext);
  const keepKeyboard = useContext(MessageListKeepKeyboardContext);
  const revealFocus = useRef(() => {});
  revealFocus.current = () => {
    const rect = state.focus;
    if (!rect || !reveal || !foreground || view?.closing) return;
    frame.current?.measureInWindow((_x, y) => {
      if (Number.isFinite(y)) reveal({ top: y + rect.top, bottom: y + rect.bottom });
    });
  };
  useEffect(() => {
    if (!state.focus || !foreground || view?.closing) return;
    return keepKeyboard?.();
  }, [!!state.focus, foreground, view?.closing, keepKeyboard]);
  useEffect(() => {
    let frameId: number | undefined;
    const schedule = () => {
      if (frameId !== undefined) cancelAnimationFrame(frameId);
      frameId = requestAnimationFrame(() => revealFocus.current());
    };
    schedule();
    const subscriptions = ['keyboardDidShow', 'keyboardDidChangeFrame'].map(name =>
      Keyboard.addListener(name as 'keyboardDidShow', schedule));
    return () => {
      subscriptions.forEach(subscription => subscription.remove());
      if (frameId !== undefined) cancelAnimationFrame(frameId);
    };
  }, [state.focus, foreground]);
  const context = useMemo(() => ({
    platform: 'mobile', theme: mode, locale: i18n.resolvedLanguage ?? i18n.language,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    deviceCapabilities: { touch: true, hover: false }, containerDimensions: { maxHeight: MCP_APP_MAX_HEIGHT },
    styles: { variables: {
      '--color-background-primary': colors.surface, '--color-background-secondary': colors.surfaceElevated,
      '--color-text-primary': colors.textPrimary, '--color-text-secondary': colors.textSecondary,
      '--color-text-tertiary': colors.textTertiary, '--color-border-primary': colors.border, '--font-sans': 'system-ui, sans-serif',
    } },
  }), [mode, colors, i18n.resolvedLanguage, i18n.language]);
  const contextRef = useRef(context);
  contextRef.current = context;
  const isPlugin = !!plugin || pageSession === true;
  const open = host?.open;
  const release = host?.release;
  const hasHost = !!host;
  const quotaOffscreenRef = useRef(quotaOffscreen);
  quotaOffscreenRef.current = quotaOffscreen;
  const foregroundRef = useRef(foreground);
  foregroundRef.current = foreground;
  const rememberedHeights = getLoadedMobileHeights();
  const inactive = !surfaceActive || (hasHost && !foreground);
  const placeholderHeights = inactive ? rememberedHeights : null;
  useEffect(() => {
    const measuredWidth = frame.current?.getBoundingClientRect?.().width ?? width.current;
    setView(undefined);
    if (inactive) {
      const remembered = deviceId ? (placeholderHeights ?? getMobileHeights()).get(JSON.stringify([deviceId, sessionId, clientId]), measuredWidth) : undefined;
      setState((previous) => ({ ...previous, height: remembered ?? previous.height ?? declaredHeight, loading: false,
        ...(remembered !== undefined ? { unmeasured: undefined } : {}),
        error: quotaOffscreen ? 'mcpApps.viewLimit' : undefined }));
      return;
    }
    if (!mcpAppSurfaceAvailable || !open) {
      setState((previous) => ({ ...previous, loading: false,
        error: !mcpAppSurfaceAvailable && isPlugin ? 'mcpApps.openOnPluginComputer' : 'mcpApps.mobileUpdateRequired' }));
      return;
    }
    if (!deviceId) {
      setState((previous) => ({ ...previous, loading: false, error: 'mcpApps.loadFailed' }));
      return;
    }
    const quotaVisible = () => {
      setWatchQuota(true);
      return checkQuota.current();
    };
    const current = pageSession
      ? open(deviceId, sessionId, clientId, contextRef.current, isPlugin, quotaVisible, declaredHeight, true)
      : open(deviceId, sessionId, clientId, contextRef.current, isPlugin, quotaVisible, declaredHeight, false, list ?? undefined);
    if (pageSession && viewportHeight.current > 0) current.setViewport(measuredWidth, viewportHeight.current);
    else current.setWidth(measuredWidth);
    setView(current);
    const unsubscribe = current.subscribe(setState);
    return () => {
      unsubscribe();
      if (release) {
        release(current, {
          grace: !pageSession && !quotaOffscreenRef.current && foregroundRef.current && !!list,
          scope: list,
        });
      } else {
        void current.close();
      }
    };
  }, [open, release, list, inactive, placeholderHeights, deviceId, sessionId, clientId, attempt, quotaOffscreen, isPlugin, declaredHeight, pageSession]);
  useEffect(() => { if (!view?.closing) void view?.controller.context(context).catch(() => {}); }, [view, context]);
  useEffect(() => {
    if (rememberedHeights) view?.adoptRememberedHeight();
  }, [view, rememberedHeights]);
  const { error, loading, height, filesUnavailable, fileLimitError } = state;
  const ready = pageSession === true && surfaceActive && foreground && state.ready === true
    && !!view?.nativeDocument && !view.closing;
  useEffect(() => {
    if (!onPageReady) return;
    onPageReady(ready);
    return () => onPageReady(false);
  }, [onPageReady, ready]);
  const pluginUnavailable = pageSession &&
    (error === 'mcpApps.sessionDisabled' || error === 'mcpApps.sessionUninstalled');
  const showLoading = surfaceActive && loading;
  const showSpinner = pageSession && showLoading;
  const compact = !pageSession && pageHeight === undefined && state.unmeasured === true;
  const showRetry = mcpAppSurfaceAvailable && !!error && !pluginUnavailable && error !== 'mcpApps.openOnPluginComputer';
  const containerStyle = pageSession ? styles.page : styles.card;
  return (
    <View ref={card} collapsable={false} onLayout={() => { if (watchQuota) checkQuota.current(); }} style={[containerStyle, { borderColor: colors.border, backgroundColor: colors.surface }]}>
      {(!pageSession || showSpinner || showRetry) && <View style={styles.header}>
        {!pageSession && <McpAppIdentity title={title} plugin={plugin} customMcp={customMcp} />}
        {showSpinner && <ActivityIndicator size="small" color={colors.textSecondary} />}
        {showRetry && <Pressable accessibilityRole="button" onPress={() => setAttempt((value) => value + 1)} style={styles.retry}>
          <Text style={[styles.action, { color: colors.textPrimary }]}>{t('mcpApps.retry')}</Text>
        </Pressable>}
      </View>}
      {error && <Text accessibilityRole="alert" style={[styles.error, { color: colors.textSecondary }]}>{t(error)}</Text>}
      {pluginUnavailable && onManagePlugin && <Pressable accessibilityRole="button" onPress={onManagePlugin} style={styles.retry}>
        <Text style={[styles.action, { color: colors.textPrimary }]}>{t('mcpApps.sessionPluginDetails')}</Text>
      </Pressable>}
      {filesUnavailable && <Text style={[styles.error, { color: colors.textSecondary }]}>{t('mcpApps.filesOnExecutionComputer')}</Text>}
      {!error && !filesUnavailable && fileLimitError && <Text style={[styles.error, { color: colors.textSecondary }]}>{t(fileLimitError)}</Text>}
      {(error || filesUnavailable) && fallbackText ? <Text selectable style={[styles.historyText, { color: colors.textPrimary }]}>{fallbackText}</Text> : null}
      {!error && !filesUnavailable && <View ref={frame} collapsable={false} style={pageSession ? styles.page : compact ? styles.compactFrame : { height }} onLayout={(event) => {
        width.current = event.nativeEvent.layout.width;
        viewportHeight.current = event.nativeEvent.layout.height;
        if (pageSession) view?.setViewport(width.current, viewportHeight.current);
        else view?.setWidth(width.current);
        revealFocus.current();
      }}>
        {surfaceActive && foreground && view && NativeMcpAppSlot ? <NativeMcpAppSlot surfaceId={view.id} style={compact ? { height } : styles.page} /> : null}
        {!pageSession && showLoading && <View pointerEvents="none" style={[styles.loading, { backgroundColor: colors.surface }]}>
          <ActivityIndicator size="small" color={colors.textSecondary} />
          <Text style={[styles.loadingText, { color: colors.textSecondary }]}>{t('mcpApps.loading')}</Text>
        </View>}
      </View>}
    </View>
  );
}
const styles = StyleSheet.create({
  page: { flex: 1 },
  compactFrame: { height: MCP_APP_LOADING_HEIGHT, overflow: 'hidden' },
  loading: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: spacing.sm },
  loadingText: { ...textStyles.footnote },
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.container, overflow: 'hidden', marginVertical: spacing.sm },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: spacing.md, paddingVertical: spacing.sm },
  title: { ...textStyles.subtitle, fontWeight: fontWeight.medium, flex: 1 },
  source: { ...textStyles.caption },
  action: { ...textStyles.body, fontWeight: fontWeight.medium },
  error: { ...textStyles.footnote, paddingHorizontal: spacing.md, paddingBottom: spacing.md },
  historyText: { ...textStyles.bodyLarge, paddingHorizontal: spacing.md, paddingBottom: spacing.md },
  retry: { minHeight: 44, minWidth: 44, alignItems: 'center', justifyContent: 'center' },
});

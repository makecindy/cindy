import { MCP_APP_OFFSCREEN_KEEP_MS, MCP_APP_HIDDEN_CARD_KEEP_MS, MCP_APP_HIDDEN_PAGE_KEEP_MS, MCP_APP_WINDOW_RETENTION_LIMIT, compareMcpAppRetention, type McpAppRetentionOrder, mcpAppInitialHeight } from '../../../shared/mcpApps';
import { Maximize2 } from 'lucide-react';
import { parseMcpAppSource, parseMcpAppCustomMcp, isExceptionalPluginSource } from '@cindy/maker-shared/mcp-apps';
import { McpAppPermissionPrompt } from './McpAppPermissionPrompt';
import { isPluginUiElementVisible, subscribePluginUiRegions } from '@/cindy-brain/pluginUiVisibility';
import { observeHostTheme, readHostColorScheme } from '@/cindy-brain/ghostPanelTheme';
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type Ref } from 'react';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { isSharedTaskPeer } from '@cindy/device-link';
import {
  McpAppController,
  MCP_APP_MAX_HEIGHT,
  McpAppHeightGuard,
  mcpAppFailureKey,
  confirmsMcpAppViewGone,
  type McpAppResourceSource,
  type AppInvoker,
} from '@cindy/maker-shared/mcp-app-controller';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { CONTENT_HEADER_HEIGHT_PX } from '@/components/layout/ContentHeader';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { desktopMcpAppHeights, desktopSidebarMcpAppHeights } from '@/lib/mcpAppMeasuredHeights';
import { createLogger } from '@/lib/logger';
import { Spinner } from '@/components/ui/spinner';
import { isWindowHidden } from '@/lib/hiddenAnimationGate';
import { findMcpAppBackdropColor } from './mcpAppBackdrop';
import { createMcpAppIframeShell, type McpAppSandboxShell } from './mcpAppIframeShell';
import { bindMcpAppCardRetention, createMcpAppCardVisibilityDelivery } from './mcpAppCardRetention';
import {
  mcpAppSandboxCommand,
  mcpAppSandboxNotice,
  mcpAppSandboxPetNotice,
  type McpAppSandboxNotification,
} from '../../../shared/mcpAppSandboxNotifications';
import { getDraft } from '@/lib/composerDraftStore';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerIdCurrent, subscribeDataOwnerGeneration, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { appendMcpAppComposerAttachment } from '@/lib/mcpAppComposerAttachment';

function mcpInitializeFailureKey(error: unknown):
  | 'mcpApps.unauthorized'
  | 'mcpApps.httpClientError'
  | 'mcpApps.httpServerError'
  | 'mcpApps.networkError'
  | undefined {
  const text = String(error);
  if (!text.includes('MCP_APP_INITIALIZE_FAILED')) return undefined;
  if (/\b401\b|unauthorized/.test(text)) return 'mcpApps.unauthorized';
  if (text.includes('network_error')) return 'mcpApps.networkError';
  if (text.includes('http_server_error')) return 'mcpApps.httpServerError';
  if (/http_client_error|http_redirect/.test(text)) return 'mcpApps.httpClientError';
  return undefined;
}

const appFailureCodes = new Set([
  'MCP_APP_FILES_LOCAL_ONLY', 'MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY', 'MCP_APP_REQUEST_FAILED', 'MCP_APP_SANDBOX_FAILED',
  'MCP_APP_RESOURCE_NAVIGATION_FAILED',
  'MCP_APP_INITIALIZATION_FAILED', 'MCP_APP_INITIALIZE_FAILED', 'MCP_APP_INITIALIZATION_TIMEOUT',
  'MCP_APP_OPEN_TIMEOUT', 'MCP_APP_OPEN_CANCELLED', 'MCP_APP_CARD_UNAVAILABLE',
  'MCP_APP_CARD_TOO_LARGE', 'MCP_APP_DOCUMENT_TOO_LARGE', 'MCP_APP_INVALID_DOCUMENT',
  'MCP_APP_INVALID_RESOURCE', 'MCP_APP_RESOURCE_MISSING', 'MCP_APP_RESOURCE_NOT_FOUND',
  'MCP_APP_RESOURCE_TOO_LARGE', 'MCP_APP_SERVER_CHANGED', 'MCP_APP_VIEW_UNAVAILABLE',
  'MCP_APP_VIEW_LIMIT', 'MCP_APP_SESSION_UNAVAILABLE', 'MCP_APP_OWNER_CHANGED',
  'MCP_APP_OWNER_ONLY', 'MCP_APP_OWNER_UNAVAILABLE', 'MCP_APP_CONNECTION_CLOSED',
  'MCP_APP_CONNECTION_LIMIT', 'MCP_APP_INVALID_POLL', 'MCP_APP_CHANNEL_NOT_ALLOWED',
  'MCP_APP_INVALID_CSP_DOMAIN', 'MCP_PLUGIN_UNAVAILABLE', 'MCP_PLUGIN_CSP_DOMAIN_NOT_DECLARED',
  'MCP_APP_REMOTE_DEVICE_UNSUPPORTED', 'CHANNEL_NOT_ALLOWED', 'CHANNEL_NOT_FOUND', 'UNKNOWN_CHANNEL', 'NOT_FOUND',
]);
const MCP_APP_DEFAULT_HEIGHT = 320;
const MCP_APP_SIDEBAR_LOADING_HEIGHT = 48;
const MCP_APP_LOADING_INDICATOR_DELAY_MS = 400;
const MCP_APP_HEIGHT_FALLBACK_DELAY_MS = 500;
const MCP_APP_RESTORED_SHRINK_GRACE_MS = 2_000;
const MCP_APP_INITIAL_TOOL_LAYOUT_LIMIT_MS = 15_000;
const pendingHeightRestores = new Set<() => void>();
function afterCardLayout(restore: () => void): () => void {
  if (!pendingHeightRestores.size) queueMicrotask(() => {
    flushSync(() => {
      pendingHeightRestores.forEach(readHeight => readHeight());
      pendingHeightRestores.clear();
    });
  });
  pendingHeightRestores.add(restore);
  return () => { pendingHeightRestores.delete(restore); };
}

const retainedLocalViews = new Map<object, McpAppRetentionOrder & { expiresAt: number; windowHidden: boolean; release(retentionEnded?: true): void }>();
let retainedLocalViewsTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleRetainedLocalViews(): void {
  clearTimeout(retainedLocalViewsTimer);
  retainedLocalViewsTimer = undefined;
  const expiresAt = Math.min(...Array.from(retainedLocalViews.values(), item => item.expiresAt));
  if (!Number.isFinite(expiresAt)) return;
  retainedLocalViewsTimer = setTimeout(() => {
    const now = Date.now();
    for (const [key, item] of retainedLocalViews) if (item.expiresAt <= now) {
      retainedLocalViews.delete(key); item.release(true);
    }
    scheduleRetainedLocalViews();
  }, Math.max(0, expiresAt - Date.now()));
}
function forgetRetainedLocalView(key: object): void {
  if (retainedLocalViews.delete(key)) scheduleRetainedLocalViews();
}
function retainLocalView(key: object, windowHidden: boolean, keepMs: number, lastInteractionAt: number, release: (retentionEnded?: true) => void): boolean {
  if (retainedLocalViews.has(key)) return true;
  const offscreenSince = Date.now();
  retainedLocalViews.set(key, { offscreenSince, lastInteractionAt, expiresAt: offscreenSince + keepMs, windowHidden, release });
  if (retainedLocalViews.size > MCP_APP_WINDOW_RETENTION_LIMIT) {
    const [oldest, item] = [...retainedLocalViews].sort((a, b) => compareMcpAppRetention(a[1], b[1]))[0];
    retainedLocalViews.delete(oldest); item.release(true);
  }
  scheduleRetainedLocalViews();
  return retainedLocalViews.has(key);
}

function logAppFailure(error: unknown, phase: 'open' | 'sandbox' | 'initialize' | 'active' | 'exit-fullscreen', sessionId: string | null, clientId: string): void {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const code = message.match(/\b[A-Z][A-Z_]+\b/g)?.find(value => appFailureCodes.has(value)) ?? 'UNKNOWN';
  const stage = code.endsWith('_TIMEOUT') ? 'timeout' : code === 'MCP_APP_SANDBOX_FAILED' ? 'sandbox' : phase;
  const event = phase === 'exit-fullscreen' ? 'App fullscreen exit not delivered' : 'App View failed';
  const write = (card: string) => createLogger('mcp-apps').warn(event, { code, stage, card });
  void (async () => {
    try {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify([sessionId, clientId])));
      write(Array.from(new Uint8Array(digest).slice(0, 6), byte => byte.toString(16).padStart(2, '0')).join(''));
    } catch { write('unavailable'); }
  })();
}

let cachedHostClassName: string | undefined;
let cachedHostDataTheme: string | undefined;
let cachedHostStyleCssText: string | undefined;
let cachedThemeVarsText: string | undefined;
let cachedHostStyleVariables: Record<string, string> | undefined;

function readHostStyleVariables(root: HTMLElement): Record<string, string> {
  const className = root.className;
  const dataTheme = root.dataset.theme ?? '';
  const cssText = root.style.cssText;
  const themeVarsText = document.getElementById('theme-vars')?.textContent ?? '';
  if (
    cachedHostStyleVariables &&
    cachedHostClassName === className &&
    cachedHostDataTheme === dataTheme &&
    cachedHostStyleCssText === cssText &&
    cachedThemeVarsText === themeVarsText
  ) {
    return cachedHostStyleVariables;
  }
  const style = getComputedStyle(root);
  const variable = (name: string) => style.getPropertyValue(name).trim();
  const variables: Record<string, string> = {
    '--color-background-primary': variable('--surface'),
    '--color-background-secondary': variable('--surface-elevated'),
    '--color-background-tertiary': variable('--surface-hover'),
    '--color-text-primary': variable('--text-primary'),
    '--color-text-secondary': variable('--text-secondary'),
    '--color-text-tertiary': variable('--text-tertiary'),
    '--color-border-primary': variable('--border-default'),
    '--color-border-secondary': variable('--border-subtle'),
    '--color-text-danger': variable('--error-fg'),
    '--color-text-warning': variable('--warning-fg'),
    '--font-sans': variable('--font-sans') || style.fontFamily,
    '--font-mono': variable('--font-mono'),
    '--border-radius-md': '8px',
  };
  cachedHostClassName = className;
  cachedHostDataTheme = dataTheme;
  cachedHostStyleCssText = cssText;
  cachedThemeVarsText = themeVarsText;
  cachedHostStyleVariables = variables;
  return variables;
}

function invalidateHostStyleVariablesCache(): void {
  cachedHostClassName = undefined;
  cachedHostDataTheme = undefined;
  cachedHostStyleCssText = undefined;
  cachedThemeVarsText = undefined;
  cachedHostStyleVariables = undefined;
}

function hostContext(locale: string, element: HTMLElement, fixed = false): Record<string, unknown> {
  const root = document.documentElement;
  return {
    theme: root.classList.contains('dark') ? 'dark' : 'light',
    locale,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    platform: 'desktop',
    userAgent: 'Cindy',
    deviceCapabilities: {
      touch: navigator.maxTouchPoints > 0,
      hover: matchMedia('(hover: hover)').matches,
    },
    ...(!fixed || element.clientWidth > 0 && element.clientHeight > 0 ? { containerDimensions: { width: Math.round(element.clientWidth), ...(fixed ? { height: Math.round(element.clientHeight) } : { maxHeight: MCP_APP_MAX_HEIGHT }) } } : {}),
    styles: {
      variables: readHostStyleVariables(root),
    },
  };
}

interface McpAppCardProps {
  initialHeight?: unknown;
  sessionId: string | null;
  clientId: string;
  title: string;
  fallbackText?: string;
  plugin?: unknown;
  customMcp?: unknown;
  composerPlacement?: string;
  chrome?: 'card' | 'panel';
  sizing?: 'content' | 'fill' | 'sidebar-section';
  sidebarHeight?: number;
  sidebarHeightPreview?: boolean;
  sidebarHeightCommitVersion?: number;
  sidebarViewportRef?: Ref<HTMLDivElement>;
  source?: McpAppResourceSource | 'session';
  pageSessionDeviceId?: string | null;
  deviceId?: string | null;
  targetDeviceId?: string | null;
  remoteSessionDeviceId?: string | null;
  petSurface?: ComposerPetSurface;
  onPageReady?(ready: boolean): void;
  onManagePlugin?(): void;
  contextSource?: { read(): Record<string, unknown>; subscribe(changed: () => void): () => void };
  onUnavailable?(): void;
}

function McpAppIdentity({ title, plugin, customMcp }: Pick<McpAppCardProps, 'title' | 'plugin' | 'customMcp'>) {
  const { t } = useTranslation();
  const identity = plugin && typeof plugin === 'object' ? plugin as { name?: string; source?: unknown } : undefined;
  const origin = identity?.source === undefined ? undefined : parseMcpAppSource(identity.source);
  const custom = parseMcpAppCustomMcp(customMcp);
  const label = origin && isExceptionalPluginSource(origin) ? t(`mcpApps.source.${origin.kind}`) : custom ? t('mcpApps.customMcp') : undefined;
  return <><span className="min-w-0 truncate">{identity?.name || (custom && custom !== true ? custom.name : title) || t('mcpApps.appName')}</span>
    {label && <span className={`shrink-0 ${custom ? 'text-[var(--text-secondary)]' : 'text-[var(--warning-fg)]'}`}>{label}</span>}</>;
}

export interface ComposerPetSurface {
  connect(send: (event: Record<string, unknown>) => void): () => void;
  position(left: number, lift: number, settled?: boolean): void;
  visibility(visible: boolean): void;
}

const noopSubscribe = () => () => {};
const initialOwner: DataOwnerGeneration = { dataOwnerId: null, generation: 0 };
const getInitialOwner = () => initialOwner;

export function McpAppCard(props: McpAppCardProps) {
  const { t } = useTranslation();
  const stickyDeviceId = useSyncExternalStore(
    remoteProjectsStore.subscribe,
    () => props.source === 'session' ? props.pageSessionDeviceId ?? undefined
      : props.sessionId === null ? undefined : getStickySessionDeviceId(props.sessionId),
    () => undefined,
  );
  const explicitTargetDeviceId = props.targetDeviceId || props.remoteSessionDeviceId || props.deviceId || undefined;
  const deviceId = explicitTargetDeviceId ? undefined : stickyDeviceId;
  const declaredSource = props.source === 'session' ? undefined : props.source;
  const composerActionId = declaredSource?.composerAction?.id;
  const retentionV2 = typeof window !== 'undefined' && window.electronAPI?.mcpAppRetentionV2 === true &&
    deviceId === undefined && !composerActionId;
  const owner = useSyncExternalStore(
    retentionV2 ? subscribeDataOwnerGeneration : noopSubscribe,
    retentionV2 ? getDataOwnerGeneration : getInitialOwner,
    getInitialOwner,
  );
  const ownerGate = useRef<{ sourceKey: string; ownerId: string | null; invalidated: boolean }>({
    sourceKey: '', ownerId: null, invalidated: false,
  });
  let nextGate: typeof ownerGate.current | undefined;
  let ownerKey: string | undefined = '';
  if (retentionV2) {
    const sourceKey = JSON.stringify([props.sessionId, props.clientId, deviceId,
      ...(explicitTargetDeviceId ? [explicitTargetDeviceId] : []),
      declaredSource?.instanceId, declaredSource?.viewId, composerActionId]);
    const previous = ownerGate.current.sourceKey === sourceKey ? ownerGate.current : { ownerId: null, invalidated: false };
    const ownerId = previous.ownerId ?? owner.dataOwnerId;
    const invalidated = previous.invalidated || (owner.dataOwnerId !== null && owner.dataOwnerId !== ownerId);
    nextGate = { sourceKey, ownerId, invalidated };
    const waitingForOwner = owner.dataOwnerId === null && (owner.generation !== 0 || ownerId !== null);
    ownerKey = invalidated || waitingForOwner ? undefined : JSON.stringify([owner.dataOwnerId, owner.generation]);
  }
  useLayoutEffect(() => {
    if (nextGate) ownerGate.current = nextGate;
  }, [nextGate]);
  if ((isSharedTaskPeer(deviceId) || explicitTargetDeviceId && isSharedTaskPeer(explicitTargetDeviceId)) && props.source !== 'session') {
    const title = props.title ? t('mcpApps.cardTitle', { title: props.title }) : t('mcpApps.appName');
    return (
      <section className="my-3 overflow-hidden rounded-xl border border-border" aria-label={title}>
        <div className="flex h-7 items-center gap-2 px-2 text-12 text-[var(--text-secondary)]"><McpAppIdentity {...props} /></div>
        {props.fallbackText && (
          <p className="px-3 pb-3 whitespace-pre-wrap break-words text-14 text-[var(--text-primary)]">
            {props.fallbackText}
          </p>
        )}
        <p className="px-3 pb-3 text-13 text-[var(--text-secondary)]">{t('mcpApps.sharedTaskReadOnly')}</p>
      </section>
    );
  }
  if (ownerKey === undefined) return null;
  return <InteractiveMcpAppCard key={ownerKey} {...props} deviceId={deviceId} targetDeviceId={explicitTargetDeviceId} retentionV2={retentionV2} />;
}

function InteractiveMcpAppCard({ sessionId, clientId, title, fallbackText, deviceId, targetDeviceId, plugin, source, composerPlacement, contextSource, onUnavailable, petSurface, onPageReady, onManagePlugin, customMcp, initialHeight, chrome = 'card', sizing = 'content', sidebarHeight, sidebarHeightPreview, sidebarHeightCommitVersion, sidebarViewportRef, retentionV2 }: McpAppCardProps & { deviceId?: string; targetDeviceId?: string; retentionV2: boolean }) {
  const { t, i18n } = useTranslation();
  const [canFullscreen, setCanFullscreen] = useState(false);
  const appTitle = title || t('mcpApps.appName');
  const isPageSession = source === 'session';
  const declaredSource = isPageSession ? undefined : source;
  const composerActionId = declaredSource?.composerAction?.id;
  const localPlugin = deviceId === undefined && Boolean(plugin || source);
  const retentionDisplay = useRef<ReturnType<typeof bindMcpAppCardRetention> | undefined>(undefined);
  const pageReady = useRef(onPageReady); pageReady.current = onPageReady;
  const card = useRef<HTMLDialogElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const controllerRef = useRef<McpAppController | undefined>(undefined);
  const [attempt, setAttempt] = useState(0);
  const navigationRecovery = useRef<{ key: string; at: number; stopped?: true; reopenFullscreen?: boolean } | undefined>(undefined);
  const navigationRecoveryKey = JSON.stringify([sessionId, clientId, deviceId,
    ...(targetDeviceId ? [targetDeviceId] : []), declaredSource?.instanceId, declaredSource?.viewId, composerActionId]);
  const mountedNavigationKey = useRef<string | undefined>(undefined);
  const pendingNavigationClose = useRef<{ key: string; controller: McpAppController } | undefined>(undefined);
  const [error, setError] = useState<ReturnType<typeof mcpAppFailureKey> | 'mcpApps.pluginRevoked' | 'mcpApps.invalidCspDomain' | 'mcpApps.pluginCspRejected' | 'mcpApps.filesOnExecutionComputer' | 'mcpApps.remoteDeviceUnsupported' | 'mcpApps.unauthorized' | 'mcpApps.httpClientError' | 'mcpApps.httpServerError' | 'mcpApps.networkError'>();
  const [loading, setLoading] = useState(true);
  const heights = desktopMcpAppHeights;
  const heightKey = JSON.stringify(targetDeviceId
    ? [deviceId ?? null, targetDeviceId, sessionId, clientId]
    : [deviceId ?? null, sessionId, clientId]);
  const rememberLayout = !source && sizing === 'content' && chrome === 'card';
  const sidebarSection = sizing === 'sidebar-section';
  const sidebarHeights = sidebarSection ? desktopSidebarMcpAppHeights : undefined;
  const sidebarHeightKey = sidebarSection
    ? JSON.stringify(targetDeviceId
      ? [deviceId ?? null, targetDeviceId, sessionId, clientId, declaredSource?.instanceId, declaredSource?.viewId, composerPlacement]
      : [deviceId ?? null, sessionId, clientId, declaredSource?.instanceId, declaredSource?.viewId, composerPlacement])
    : undefined;
  const [height, setHeight] = useState<number>();
  const [mode, setMode] = useState('inline');
  const modeRef = useRef(mode); modeRef.current = mode;
  const manualHeight = sidebarSection && mode === 'inline' ? sidebarHeight : undefined;
  const previewHeight = manualHeight !== undefined && sidebarHeightPreview === true;
  const previewHeightRef = useRef(previewHeight); previewHeightRef.current = previewHeight;
  const previewMeasurementRef = useRef<{ height: number; remember: boolean } | undefined>(undefined);
  const previousPreviewRef = useRef(previewHeight);
  const previousCommitVersionRef = useRef(sidebarHeightCommitVersion);
  const adoptHeightRef = useRef<((height: number, remember?: boolean) => void) | undefined>(undefined);
  const fixed = sizing === 'fill' || mode === 'fullscreen';
  const fixedViewport = fixed || manualHeight !== undefined;
  const fixedRef = useRef(fixed); fixedRef.current = fixed;
  const fixedViewportRef = useRef(fixedViewport); fixedViewportRef.current = fixedViewport;
  const [border, setBorder] = useState(true);
  const [visible, setVisible] = useState(false);
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const localeRef = useRef(locale);
  localeRef.current = locale;
  const contextSourceRef = useRef(contextSource);
  contextSourceRef.current = contextSource;
  const unavailableRef = useRef(onUnavailable); unavailableRef.current = onUnavailable;
  const [revealed, setRevealed] = useState(false);
  const visibleRef = useRef(visible);
  const revealedRef = useRef(false);
  const retentionKey = useRef({}).current;
  const lastInteractionAt = useRef(0);
  const [retained, setRetained] = useState(false);
  const enabled = visible || retained;
  const updateContextRef = useRef<(() => void) | undefined>(undefined);
  const retainedWindowToClose = useRef<McpAppController | undefined>(undefined);
  const setSandboxWindowPaused = useRef<((paused: boolean) => void) | undefined>(undefined);
  const backdropPaintRef = useRef<(() => void) | undefined>(undefined);

  useLayoutEffect(() => {
    if (fixed) return;
    if (sidebarHeightKey) { setHeight(sidebarHeights?.get(sidebarHeightKey)); return; }
    if (!rememberLayout) { setHeight(undefined); return; }
    return afterCardLayout(() => {
      if (root.current) setHeight(heights.get(heightKey, root.current.clientWidth));
    });
  }, [heightKey, heights, rememberLayout, fixed, sidebarHeights, sidebarHeightKey]);

  useEffect(() => {
    const element = card.current;
    if (!element) return;
    let intersecting = !!composerActionId;
    let windowHidden = isWindowHidden();
    const update = () => {
      const windowVisible = !windowHidden && document.visibilityState !== 'hidden';
      const regionVisible = isPluginUiElementVisible(element);
      const next = intersecting && windowVisible && regionVisible;
      if (composerActionId && !next) unavailableRef.current?.();
      const wasVisible = visibleRef.current;
      visibleRef.current = next;
      if (next) retainedWindowToClose.current = undefined;
      if (retentionV2) {
        retentionDisplay.current?.observe({
          windowVisible, regionVisible, intersecting, wasVisible, localPlugin,
          revealed: revealedRef.current, eligible: !petSurface && !composerActionId, resource: !!source,
        }, lastInteractionAt.current);
        setVisible(next);
        return;
      }
      const entry = retainedLocalViews.get(retentionKey);
      const retainHiddenWindow = localPlugin && !windowVisible && revealedRef.current && (wasVisible || entry !== undefined);
      if (!petSurface && (wasVisible || entry) && !composerActionId && !next && (windowVisible || retainHiddenWindow) && !(windowVisible && entry?.windowHidden) && regionVisible && deviceId === undefined && controllerRef.current?.document) {
        const keepMs = retainHiddenWindow ? (source ? MCP_APP_HIDDEN_PAGE_KEEP_MS : MCP_APP_HIDDEN_CARD_KEEP_MS) : MCP_APP_OFFSCREEN_KEEP_MS;
        const controller = controllerRef.current;
        setRetained(retainLocalView(retentionKey, retainHiddenWindow, keepMs, lastInteractionAt.current, retentionEnded => {
          if (retentionEnded && retainHiddenWindow)
            retainedWindowToClose.current = controller;
          setRetained(false);
        }));
      } else {
        forgetRetainedLocalView(retentionKey);
        setRetained(false);
      }
      setVisible(next);
    };
    const observer = composerActionId ? undefined : new IntersectionObserver(([entry]) => {
      if (!localPlugin || entry.isIntersecting || (!windowHidden && document.visibilityState !== 'hidden')) intersecting = entry.isIntersecting;
      update();
    }, { rootMargin: '80px 0px' });
    observer?.observe(element);
    if (composerActionId) update();
    document.addEventListener('visibilitychange', update);
    const stopWindowHidden = window.electronAPI?.onWindowHiddenChange?.((hidden) => { windowHidden = hidden; update(); });
    const stopRegions = subscribePluginUiRegions(() => {
      backdropPaintRef.current?.();
      update();
    });
    return () => {
      observer?.disconnect();
      document.removeEventListener('visibilitychange', update);
      stopWindowHidden?.();
      stopRegions();
      if (!retentionV2) forgetRetainedLocalView(retentionKey);
      visibleRef.current = false;
    };
  }, [deviceId, retentionKey, composerActionId, petSurface, localPlugin, !!source, retentionV2]);

  useLayoutEffect(() => {
    if (!retentionV2) return;
    mountedNavigationKey.current = navigationRecoveryKey;
    return () => {
      mountedNavigationKey.current = undefined;
      pendingNavigationClose.current = undefined;
    };
  }, [navigationRecoveryKey, retentionV2]);

  useLayoutEffect(() => {
    const element = root.current;
    if (!element || !enabled ||
        (navigationRecovery.current?.key === navigationRecoveryKey && navigationRecovery.current.stopped)) return;
    if (retentionV2 && pendingNavigationClose.current?.key === navigationRecoveryKey) return;
    if (!visibleRef.current) { setRetained(false); setVisible(false); return; }
    const recovery = navigationRecovery.current;
    const restoreFullscreen = recovery?.key === navigationRecoveryKey && recovery.reopenFullscreen && mode === 'fullscreen';
    if (recovery?.reopenFullscreen) recovery.reopenFullscreen = false;
    setRevealed(false);
    revealedRef.current = false;
    lastInteractionAt.current = 0;
    pageReady.current?.(false);
    setCanFullscreen(false);
    let disposed = false;
    let closeRetainedWindow = false;
    let navigationLost = false;
    let sandboxWindowPaused = false;
    let pausedResumeEpoch = 0;
    let pausedResumeSucceeded = false;
    let ordinaryClosing = false;
    let closeHandshakeSent = false;
    let revealedFrame = false;
    let initialized = false;
    let resultDelivered = Boolean(source || sessionId === null);
    let sizeDelivered = false;
    let latestHeight: number | undefined;
    let measuredWidth = 0;
    const openingWidth = element.clientWidth;
    let restoredHeight = rememberLayout ? heights.get(heightKey, openingWidth) : undefined;
    let heightFallbackTimer: ReturnType<typeof setTimeout> | undefined;
    const adoptHeight = (height: number, remember = true) => {
      if (initialized && restoredHeight !== undefined && height < restoredHeight &&
          (measuredWidth === openingWidth || heights.get(heightKey, measuredWidth) === restoredHeight)) return;
      restoredHeight = undefined;
      if (remember) {
        clearTimeout(heightFallbackTimer);
        if (rememberLayout && visibleRef.current && measuredWidth > 0 && measuredWidth === element.clientWidth)
          heights.remember(heightKey, measuredWidth, height);
        if (sidebarHeightKey && visibleRef.current) sidebarHeights?.remember(sidebarHeightKey, height);
      }
      setHeight(height);
    };
    adoptHeightRef.current = adoptHeight;
    let revealedAt: number | undefined;
    let initialToolActive = false;
    let toolSettledAt: number | undefined;
    const finishHeightFallback = () => {
      restoredHeight = undefined;
      if (disposed || fixedRef.current || latestHeight === undefined || measuredWidth !== element.clientWidth) return;
      adoptHeight(latestHeight);
    };
    const scheduleRestoredShrink = () => {
      if (restoredHeight === undefined || revealedAt === undefined) return;
      const limit = revealedAt + MCP_APP_INITIAL_TOOL_LAYOUT_LIMIT_MS;
      const deadline = initialToolActive ? limit : Math.min(limit, Math.max(
        revealedAt + MCP_APP_RESTORED_SHRINK_GRACE_MS,
        (toolSettledAt ?? -Infinity) + MCP_APP_HEIGHT_FALLBACK_DELAY_MS,
      ));
      clearTimeout(heightFallbackTimer);
      heightFallbackTimer = setTimeout(finishHeightFallback, Math.max(0, deadline - performance.now()));
    };
    let handshakeStarted = false;
    let sessionReady = false;
    let revealTimer: ReturnType<typeof setTimeout> | undefined;
    let staticTimer: ReturnType<typeof setTimeout> | undefined;
    let maxTimer: ReturnType<typeof setTimeout> | undefined;
    let loadingTimer: ReturnType<typeof setTimeout> | undefined;
    let phase: 'open' | 'sandbox' | 'initialize' | 'active' = 'open';
    const heightGuard = new McpAppHeightGuard(() => createLogger('mcp-apps').warn('App height feedback loop bounded'));
    heightGuard.resize(openingWidth);
    let hadFixedViewport = fixedViewportRef.current;
    let shell: McpAppSandboxShell | undefined;
    let displayRetention: ReturnType<typeof bindMcpAppCardRetention> | undefined;
    let localViewId: string | undefined;
    let disconnectPet: (() => void) | undefined;
    const connectPet = () => {
      if (!petSurface || !shell || !initialized || !revealedFrame || disposed || disconnectPet) return;
      disconnectPet = petSurface.connect(event => {
        if (!disposed && visibleRef.current) shell?.send({ type: mcpAppSandboxCommand.composerPet, version: 1, event });
      });
    };
    const invalidatePausedResume = () => {
      pausedResumeEpoch++;
      pausedResumeSucceeded = false;
    };
    const pauseSandboxWindow = (paused: boolean) => {
      invalidatePausedResume();
      if (!shell) return;
      sandboxWindowPaused = paused;
      shell.send({ type: mcpAppSandboxCommand.windowPaused, paused });
    };
    setSandboxWindowPaused.current = pauseSandboxWindow;
    const paintFrameBackdrop = () => {
      if (!petSurface) shell?.paintBackdrop(findMcpAppBackdropColor(element));
    };
    backdropPaintRef.current = paintFrameBackdrop;
    const syncSandboxScheme = () => {
      shell?.send({ type: mcpAppSandboxCommand.colorScheme, scheme: readHostColorScheme() });
    };
    const draftResourceKey = (key: string) => composerPlacement ? JSON.stringify([composerPlacement, key]) : key;
    const draftOwner = getDataOwnerGeneration();
    const stopComposerAttachment = !isPageSession && deviceId === undefined && targetDeviceId === undefined && sessionId !== null
      ? window.electronAPI?.maker?.onMcpAppComposerAttachment?.((payload) => {
          if (payload.sessionId !== sessionId || payload.viewId !== localViewId) return;
          const sameOwner = isDataOwnerIdCurrent(draftOwner);
          if ('requestId' in payload) {
            const key = draftResourceKey(payload.resourceKey);
            const present = sameOwner && !!getDraft(sessionId)?.attachments.some(file => file.mcpAppResourceKey === key);
            void window.electronAPI.maker.mcpApps(sessionId, { op: 'host-result', requestId: payload.requestId, result: present }).catch(() => {});
            return;
          }
          if (!sameOwner) return;
          appendMcpAppComposerAttachment(sessionId, {
            ...payload.attachment, mcpAppResourceKey: draftResourceKey(payload.attachment.mcpAppResourceKey),
          });
        })
      : undefined;
    const finishPausedResumeClose = () => {
      if (!ordinaryClosing || !pausedResumeSucceeded || closeHandshakeSent || closeRetainedWindow ||
          !sandboxWindowPaused || !shell || navigationLost || !isDataOwnerGenerationCurrent(draftOwner)) return;
      closeHandshakeSent = true;
      pausedResumeSucceeded = false;
      shell.send({ type: mcpAppSandboxCommand.closeRetained });
    };
    const invoke: AppInvoker = (id, input) => {
      if (input.op === 'suspend') invalidatePausedResume();
      const epoch = input.op === 'resume' && sandboxWindowPaused && shell ? pausedResumeEpoch : undefined;
      const result = window.electronAPI.maker.mcpApps(id,
        targetDeviceId && input.op === 'open-resource' ? { ...input, deviceId: targetDeviceId }
        : deviceId ? { ...input, deviceId }
        : localPlugin && input.op === 'wait-for-view-slot' ? { ...input, yieldRetainedPluginView: true }
        : closeRetainedWindow && input.op === 'teardown' ? { ...input, retentionRelease: true } : input);
      if (epoch === undefined) return result;
      return result.then(value => {
        if (epoch === pausedResumeEpoch && sandboxWindowPaused && shell) {
          pausedResumeSucceeded = true;
          finishPausedResumeClose();
        }
        return value;
      });
    };
    const visibilityDelivery = retentionV2 ? createMcpAppCardVisibilityDelivery(invoke) : undefined;
    const fail = (error: unknown) => {
      const lost = error instanceof Error && error.message === 'MCP_APP_RESOURCE_NAVIGATION_FAILED';
      if (lost) navigationLost = true;
      if (!disposed && !composerActionId && lost) {
        if (retentionV2) {
          if (pendingNavigationClose.current?.controller === controller) return;
          pendingNavigationClose.current = { key: navigationRecoveryKey, controller };
          displayRetention?.dispose();
          if (retentionDisplay.current === displayRetention) retentionDisplay.current = undefined;
        }
        const now = performance.now();
        const previous = navigationRecovery.current;
        const available = previous?.key !== navigationRecoveryKey || now - previous.at >= 30_000;
        void controller.close().then(() => true, confirmsMcpAppViewGone).then(released => {
          if (retentionV2) {
            if (pendingNavigationClose.current?.controller !== controller) return;
            pendingNavigationClose.current = undefined;
            if (mountedNavigationKey.current !== navigationRecoveryKey || !isDataOwnerGenerationCurrent(draftOwner)) return;
          } else if (disposed || !isDataOwnerIdCurrent(draftOwner)) return;
          if (released && available && visibleRef.current) {
            navigationRecovery.current = { key: navigationRecoveryKey, at: now, reopenFullscreen: modeRef.current === 'fullscreen' };
            dispose();
            setRetained(false);
            setAttempt(value => value + 1);
            return;
          }
          if (!released || !available) {
            navigationRecovery.current = { key: navigationRecoveryKey, at: now, stopped: true };
            failView(error, retentionV2);
          } else {
            dispose();
          }
          setRetained(false);
        });
        return;
      }
      failView(error);
    };
    const failView = (error: unknown, confirmedNavigationFailure = false) => {
      if (!disposed || confirmedNavigationFailure) {
        logAppFailure(error, phase, sessionId, clientId);
        setLoading(false);
        if (isPageSession && /MCP_APP_PLUGIN_DISABLED/.test(String(error))) setError('mcpApps.sessionDisabled');
        else if (isPageSession && /MCP_APP_PLUGIN_UNINSTALLED/.test(String(error))) setError('mcpApps.sessionUninstalled');
        else if (/\bMCP_APP_INVALID_CSP_DOMAIN\b/.test(String(error))) setError('mcpApps.invalidCspDomain');
        else if (/\bMCP_APP_REMOTE_DEVICE_UNSUPPORTED\b/.test(String(error))) setError('mcpApps.remoteDeviceUnsupported');
        else setError(/MCP_APP_FILES_LOCAL_ONLY/.test(String(error)) ? 'mcpApps.filesOnExecutionComputer' : /MCP_PLUGIN_CSP_DOMAIN_NOT_DECLARED/.test(String(error)) ? 'mcpApps.pluginCspRejected' : (plugin || isPageSession) && /MCP_PLUGIN_UNAVAILABLE|MCP_APP_SERVER_CHANGED|MCP_APP_VIEW_UNAVAILABLE/.test(String(error)) ? 'mcpApps.pluginRevoked' : mcpInitializeFailureKey(error) ?? mcpAppFailureKey(error));
        setMode('inline');
        dispose();
        unavailableRef.current?.();
      }
    };
    const controller = new McpAppController(
      visibilityDelivery?.invoke ?? invoke,
      sessionId,
      clientId,
      message => shell?.postProxyRpc(message),
      (message) => {
        if (disposed) return;
        if (message.method === mcpAppSandboxNotice.handshakeStarted) {
          if (composerActionId && handshakeStarted) { fail(new Error('MCP_APP_VIEW_UNAVAILABLE')); return; }
          if (petSurface) { disconnectPet?.(); disconnectPet = undefined; initialized = false; }
          handshakeStarted = true;
          if (isPageSession) initialized = false;
        }
        if (message.method === mcpAppSandboxNotice.resultDelivered) resultDelivered = true;
        if (message.method === mcpAppSandboxNotice.initialized) { phase = 'active'; initialized = true; connectPet(); }
        if (message.method === mcpAppSandboxNotice.sizeChanged) {
          if (initialized && resultDelivered) sizeDelivered = true;
          const value = message.params?.height;
          if (!fixedRef.current && visibleRef.current && typeof value === 'number' && Number.isFinite(value) && value > 0) {
            measuredWidth = element.clientWidth;
            const nextHeight = fixedViewportRef.current ? McpAppHeightGuard.clamp(value) : heightGuard.accept(value);
            if (previewHeightRef.current) {
              previewMeasurementRef.current = { height: nextHeight, remember: !initialized || resultDelivered };
            } else {
              latestHeight = nextHeight;
              if ((initialized && resultDelivered) || revealedFrame) {
                adoptHeight(nextHeight, !initialized || resultDelivered);
              }
            }
          }
        }
        if (initialized && resultDelivered && (sizeDelivered || petSurface) && !revealedFrame) reveal();
        if (initialized && resultDelivered && !revealedFrame && revealTimer === undefined)
          revealTimer = setTimeout(reveal, 150);
        if (message.method === mcpAppSandboxNotice.escape) setMode('inline');
        if (message.method === mcpAppSandboxNotice.hostContextChanged) {
          const controls = message.params?.['cindy/host-controls'];
          if (controls && typeof controls === 'object') setCanFullscreen((controls as { fullscreenButton?: unknown }).fullscreenButton === true);
          const mode = message.params?.displayMode;
          if (!petSurface && !composerActionId && (mode === 'inline' || mode === 'fullscreen')) setMode(mode);
        }
      },
      fail,
      undefined,
      source,
      isPageSession ? ready => {
        if (disposed) return;
        sessionReady = ready;
        if (ready && controller.document?.readyWhen === 'document-load' && !revealedFrame) {
          phase = 'active';
          reveal();
        } else if (!ready || revealedFrame) {
          pageReady.current?.(ready);
        }
      } : undefined,
    );
    controllerRef.current = controller;
    setLoading(false);
    loadingTimer = setTimeout(() => { if (!disposed && !revealedFrame) setLoading(true); }, MCP_APP_LOADING_INDICATOR_DELAY_MS);
    setError(undefined);
    if (!restoreFullscreen) setMode('inline');
    const receiveNotification = (message: McpAppSandboxNotification) => {
      if (message.method === mcpAppSandboxNotice.failed && message.params?.code === 'MCP_APP_RESOURCE_NAVIGATION_FAILED')
        navigationLost = true;
      if (message.method === mcpAppSandboxNotice.interaction) {
        if (localPlugin && !disposed && visibleRef.current && revealedRef.current) lastInteractionAt.current = Date.now();
        return;
      }
      if (message.method === mcpAppSandboxNotice.hiddenActivity) {
        if (retentionV2) {
          displayRetention?.hiddenActivity();
          return;
        }
        const entry = retainedLocalViews.get(retentionKey);
        if (entry?.windowHidden) {
          forgetRetainedLocalView(retentionKey);
          entry.release();
        }
        return;
      }
      if (message.method === mcpAppSandboxNotice.initialToolActive) {
        const active = message.params?.active;
        if (!disposed && deviceId === undefined && restoredHeight !== undefined &&
            typeof active === 'boolean' && active !== initialToolActive) {
          initialToolActive = active;
          if (!active) toolSettledAt = performance.now();
          scheduleRestoredShrink();
        }
        return;
      }
      controller.receive(message);
    };
    const reveal = () => {
      if (disposed || revealedFrame || (petSurface && !initialized)) return;
      revealedFrame = true;
      connectPet();
      revealedAt = performance.now();
      clearTimeout(revealTimer); clearTimeout(staticTimer); clearTimeout(maxTimer);
      clearTimeout(loadingTimer);
      shell?.reveal();
      if (!initialized || fixedRef.current ||
          (restoredHeight !== undefined && latestHeight !== undefined && latestHeight >= restoredHeight)) {
        restoredHeight = undefined;
      }
      if (!fixedRef.current && !initialized && latestHeight !== undefined) adoptHeight(latestHeight);
      if (restoredHeight !== undefined) scheduleRestoredShrink();
      else if (!fixedRef.current && initialized && !sizeDelivered && latestHeight !== undefined) {
        heightFallbackTimer = setTimeout(finishHeightFallback, MCP_APP_HEIGHT_FALLBACK_DELAY_MS);
      }
      if (sidebarSection && latestHeight === undefined) {
        setHeight(current => current ?? MCP_APP_DEFAULT_HEIGHT);
      }
      revealedRef.current = true;
      setRevealed(true);
      if (isPageSession && sessionReady) pageReady.current?.(true);
      setLoading(false);
    };
    const readContext = () => {
      const source = contextSourceRef.current?.read() as Record<string, unknown> | undefined;
      const sourceContext = source?.context && typeof source.context === 'object' && !Array.isArray(source.context)
        ? source.context as Record<string, unknown> : undefined;
      const cindy = targetDeviceId
        ? { ...(source ?? {}), context: { ...(sourceContext ?? {}),
            ...(sessionId !== null && sourceContext?.sessionId === undefined ? { sessionId } : {}),
            deviceId: targetDeviceId } }
        : source;
      return { ...hostContext(localeRef.current, element, fixedViewportRef.current),
        ...(cindy || petSurface ? { cindy: {
          ...cindy, ...(petSurface ? { composerPet: true } : {}),
        } } : {}) };
    };
    let lastContext = '';
    let queued = false;
    let sending = false;
    let pendingContext: Record<string, unknown> | undefined;
    const flush = async () => {
      if (sending || disposed || !opened || !visibleRef.current) return;
      sending = true;
      try {
        while (!disposed && visibleRef.current && pendingContext) {
          const latest = pendingContext;
          pendingContext = undefined;
          await controller.context(latest);
        }
      } catch { }
      finally { sending = false; }
    };
    const update = () => {
      if (disposed) return;
      const hasFixedViewport = fixedViewportRef.current;
      if (sidebarSection && hadFixedViewport && !hasFixedViewport) heightGuard.reset();
      hadFixedViewport = hasFixedViewport;
      if (queued || !visibleRef.current) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (disposed || !visibleRef.current || (fixedViewportRef.current && (element.clientWidth <= 0 || element.clientHeight <= 0))) return;
        const context = readContext();
        const serialized = JSON.stringify(context);
        if (serialized === lastContext) return;
        lastContext = serialized;
        if (!fixedRef.current) heightGuard.resize(element.clientWidth);
        pendingContext = context;
        void flush();
      });
    };
    updateContextRef.current = update;
    const unsubscribeContext = contextSourceRef.current?.subscribe(update);
    const initialContext = readContext();
    lastContext = JSON.stringify(initialContext);
    let opened = false;
    let waitingObserver: IntersectionObserver | undefined;
    let reopenOnEntry = false;
    let firstIntersection: ((visible: boolean) => void) | undefined;
    const checkWaitingCard = () => new Promise<boolean>(resolve => {
      firstIntersection = resolve;
      waitingObserver?.disconnect();
      const observer = new IntersectionObserver(([entry]) => {
        if (disposed || observer !== waitingObserver) return;
        const waitingVisible = entry.isIntersecting && visibleRef.current;
        if (!waitingVisible) {
          reopenOnEntry = true;
          void controller.close().catch(() => {});
        } else if (reopenOnEntry) {
          reopenOnEntry = false;
          setAttempt(value => value + 1);
        }
        firstIntersection?.(waitingVisible);
        firstIntersection = undefined;
      });
      waitingObserver = observer;
      observer.observe(card.current!);
    });
    void controller
      .open(initialContext, petSurface || composerActionId ? undefined : async waiting => {
        if (disposed || !visibleRef.current) return false;
        clearTimeout(loadingTimer);
        if (!waiting) {
          if (!await checkWaitingCard() || disposed || !visibleRef.current) return false;
          const latest = readContext();
          lastContext = JSON.stringify(latest);
          pendingContext = undefined;
          void controller.context(latest);
        }
        setError(waiting ? 'mcpApps.viewLimit' : undefined);
        setLoading(!waiting);
        return waiting ? checkWaitingCard() : true;
      })
      .then(async (document) => {
        if (!document || disposed) return;
        if (restoreFullscreen && modeRef.current === 'fullscreen') {
          await controller.displayMode('fullscreen');
          if (disposed) return;
        }
        opened = true;
        waitingObserver?.disconnect();
        void flush();
        phase = 'sandbox';
        localViewId = document.viewId;
        setBorder(document.prefersBorder);
        const backdrop = petSurface ? 'transparent' : findMcpAppBackdropColor(element);
        shell = createMcpAppIframeShell(window, {
          viewId: localViewId,
          title: appTitle,
          scheme: readHostColorScheme(),
          backdrop,
          interactive: !petSurface,
          onPetNotice: message => {
            if (!petSurface || disposed || !disconnectPet || !visibleRef.current) return;
            if (message.type === mcpAppSandboxPetNotice.visibility) petSurface.visibility(message.visible);
            else petSurface.position(message.left, message.lift, message.settled === true);
          },
          onLoad: () => {
            if (disposed) return;
            syncSandboxScheme();
            if (phase === 'sandbox') phase = 'initialize';
            staticTimer = setTimeout(() => { if (!handshakeStarted) reveal(); }, 150);
          },
          onNotification: receiveNotification,
          onProxyReady: resourceUrl => controller.sandboxReady(resourceUrl),
          onProxyRpc: message => controller.receive(message),
        });
        if (visibilityDelivery) {
          displayRetention = bindMcpAppCardRetention({
            controller, viewId: localViewId, owner: draftOwner, setRetained,
            deliverVisibility: visibilityDelivery.deliver,
            isVisible: () => visibleRef.current,
            pauseWindow: pauseSandboxWindow,
            waitForRelease: entry => window.electronAPI.maker.mcpApps(sessionId, {
              op: 'wait-for-retention-release', viewId: entry.viewId, offscreenSince: entry.offscreenSince,
              lastInteractionAt: entry.lastInteractionAt, ...(entry.windowHidden ? { windowHidden: true } : {}),
            }),
            onResumed: () => updateContextRef.current?.(),
            onResumeFailed: () => { setRetained(false); setVisible(false); },
            onRetainedClose: () => { retainedWindowToClose.current = controller; },
          });
          retentionDisplay.current = displayRetention;
        }
        shell.mount(element);
        maxTimer = setTimeout(reveal, 1_500);
      })
      .catch((error) => {
        fail(error);
      });
    const stopThemeObserver = observeHostTheme(() => {
      invalidateHostStyleVariablesCache();
      syncSandboxScheme();
      paintFrameBackdrop();
      update();
    });
    const sizeObserver = new ResizeObserver(update);
    sizeObserver.observe(element);
    function dispose(ordinaryCleanup = false) {
      if (disposed) return;
      disposed = true;
      disconnectPet?.();
      revealedRef.current = false;
      pageReady.current?.(false);
      waitingObserver?.disconnect();
      firstIntersection?.(false);
      if (retentionV2) {
        displayRetention?.dispose();
        retentionDisplay.current = undefined;
      } else forgetRetainedLocalView(retentionKey);
      updateContextRef.current = undefined;
      setSandboxWindowPaused.current = undefined;
      clearTimeout(revealTimer); clearTimeout(staticTimer); clearTimeout(maxTimer); clearTimeout(heightFallbackTimer);
      clearTimeout(loadingTimer);
      controllerRef.current = undefined;
      if (retainedWindowToClose.current === controller) {
        retainedWindowToClose.current = undefined;
        if (!retentionV2 || isDataOwnerGenerationCurrent(draftOwner)) {
          closeRetainedWindow = true;
          shell?.send({ type: mcpAppSandboxCommand.closeRetained });
        }
      }
      if (ordinaryCleanup && !closeRetainedWindow) {
        ordinaryClosing = true;
        finishPausedResumeClose();
      }
      controller.prepareNativeClose();
      unsubscribeContext?.();
      pendingContext = undefined;
      stopThemeObserver();
      sizeObserver.disconnect();
      if (backdropPaintRef.current === paintFrameBackdrop) backdropPaintRef.current = undefined;
      shell?.hideForClose();
      void controller
        .close()
        .catch(() => {})
        .finally(() => {
          stopComposerAttachment?.();
          invalidatePausedResume();
          shell?.dispose();
          shell = undefined;
        });
    }
    return () => {
      if (adoptHeightRef.current === adoptHeight) adoptHeightRef.current = undefined;
      dispose(true);
    };
  }, [sessionId, clientId, attempt, appTitle, enabled, deviceId, targetDeviceId, localPlugin, isPageSession, declaredSource?.instanceId, declaredSource?.viewId, composerActionId, composerPlacement, petSurface, sidebarSection, heights, heightKey, rememberLayout, sidebarHeights, sidebarHeightKey, navigationRecoveryKey, retentionV2]);

  useLayoutEffect(() => {
    const wasPreview = previousPreviewRef.current;
    previousPreviewRef.current = previewHeight;
    const committed = sidebarHeightCommitVersion !== previousCommitVersionRef.current;
    previousCommitVersionRef.current = sidebarHeightCommitVersion;
    if (wasPreview && !previewHeight) {
      const pending = previewMeasurementRef.current;
      previewMeasurementRef.current = undefined;
      if (committed && pending) adoptHeightRef.current?.(pending.height, pending.remember);
    } else if (!previewHeight) {
      previewMeasurementRef.current = undefined;
    }
  }, [previewHeight, sidebarHeightCommitVersion]);

  useLayoutEffect(() => {
    const controller = controllerRef.current;
    if (retentionV2) {
      retentionDisplay.current?.commitVisibility(visible);
      return;
    }
    if (!controller || deviceId !== undefined || !enabled) return;
    if (retained && !visible) {
      const entry = retainedLocalViews.get(retentionKey);
      const release = (retentionEnded?: true) => {
        if (!entry || retainedLocalViews.get(retentionKey) !== entry) return;
        forgetRetainedLocalView(retentionKey);
        entry.release(retentionEnded);
      };
      if (entry?.windowHidden) setSandboxWindowPaused.current?.(true);
      void controller.suspend(entry?.windowHidden).then(async () => {
        if (!localPlugin || !entry || retainedLocalViews.get(retentionKey) !== entry || !controller.document) return;
        const evict = await window.electronAPI.maker.mcpApps(sessionId, {
          op: 'wait-for-retention-release', viewId: controller.document.viewId, offscreenSince: entry.offscreenSince,
          lastInteractionAt: entry.lastInteractionAt,
          ...(entry.windowHidden ? { windowHidden: true } : {}),
        });
        if (evict === true) release(true);
      }).catch(() => release());
    } else {
      void controller.resume().then(() => {
        if (controllerRef.current === controller && visibleRef.current) {
          setSandboxWindowPaused.current?.(false);
          updateContextRef.current?.();
        }
      }).catch(() => {
        if (controllerRef.current !== controller) return;
        forgetRetainedLocalView(retentionKey); setRetained(false); setVisible(false);
      });
    }
  }, [enabled, retained, visible, deviceId, localPlugin, sessionId, retentionKey, retentionV2]);

  useEffect(() => {
    if (visibleRef.current) updateContextRef.current?.();
  }, [locale]);
  useLayoutEffect(() => {
    if (mode !== 'fullscreen') return;
    const dialog = card.current;
    if (!dialog) return;
    const previousFocus = document.activeElement as HTMLElement | null;
    dialog.close();
    dialog.showModal();
    dialog.querySelector<HTMLButtonElement>('button[data-exit-fullscreen]')?.focus();
    return () => {
      dialog.close();
      dialog.setAttribute('open', '');
      if (root.current && visibleRef.current) void controllerRef.current?.context(hostContext(localeRef.current, root.current, fixedViewportRef.current)).catch(() => {});
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [mode]);
  useLayoutEffect(() => { backdropPaintRef.current?.(); }, [fixedViewport, mode, chrome, sizing]);
  useLayoutEffect(() => { updateContextRef.current?.(); }, [fixedViewport, mode, manualHeight]);
  const exitFullscreen = () => {
    setMode('inline');
    void controllerRef.current?.displayMode('inline').catch((error) => logAppFailure(error, 'exit-fullscreen', sessionId, clientId));
  };
  const retry = () => {
    if (retentionV2) pendingNavigationClose.current = undefined;
    navigationRecovery.current = undefined;
    setAttempt(value => value + 1);
  };
  const showSpinner = loading && visible && !revealed;
  const pluginUnavailable = isPageSession &&
    (error === 'mcpApps.sessionDisabled' || error === 'mcpApps.sessionUninstalled');
  const canRetryHere = error && error !== 'mcpApps.openOnPluginComputer' && error !== 'mcpApps.remoteDeviceUnsupported';
  const frameHeight = height ?? (rememberLayout ? mcpAppInitialHeight(initialHeight) : undefined) ?? MCP_APP_DEFAULT_HEIGHT;
  const sectionHeight = manualHeight ?? height ?? MCP_APP_SIDEBAR_LOADING_HEIGHT;
  const frameMount = (
    <div
      ref={root}
      aria-busy={visible && !revealed ? true : undefined}
      style={{ height: error ? 0 : fixedViewport ? undefined : frameHeight, flex: fixedViewport ? 1 : undefined, minHeight: 0 }}
    />
  );
  if (petSurface) return (
    <dialog open ref={card} aria-label={appTitle} className="pointer-events-none static m-0 flex h-full w-full flex-col overflow-hidden border-0 bg-transparent p-0">
      {frameMount}
    </dialog>
  );
  return (
    <dialog
      ref={card}
      open
      className={
        mode === 'fullscreen'
          ? 'mcp-app-fullscreen fixed inset-4 z-float m-0 flex h-auto max-h-none w-auto max-w-none flex-col rounded-xl border border-border bg-[var(--surface-elevated)] p-0 text-inherit'
          : chrome === 'panel' ? `static m-0 flex w-full min-h-0 max-w-none flex-col border-0 bg-transparent p-0 text-inherit ${fixedViewport ? 'h-full flex-1' : ''}` : `static mx-0 my-3 w-full max-w-none overflow-hidden rounded-xl bg-transparent p-0 text-inherit ${border ? 'border border-border' : 'border-0'}`
      }
      style={mode === 'fullscreen' && window.electronAPI?.platform === 'darwin'
        ? { marginTop: CONTENT_HEADER_HEIGHT_PX }
        : undefined}
      role={mode === 'fullscreen' ? 'dialog' : 'region'}
      aria-modal={mode === 'fullscreen' ? true : undefined}
      aria-label={appTitle}
      onCancel={(event) => {
        event.preventDefault();
        exitFullscreen();
      }}
    >
      {(chrome === 'card' || mode === 'fullscreen') && <div className="flex h-7 shrink-0 items-center gap-2 px-2 text-12 text-[var(--text-secondary)]">
        <McpAppIdentity title={title} plugin={plugin} customMcp={customMcp} />
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {showSpinner && <Spinner size={14} />}
          {canRetryHere && error !== 'mcpApps.filesOnExecutionComputer' && <Button variant="secondary" size="sm" onClick={retry}>{t('mcpApps.retry')}</Button>}
          {!error && (mode === 'fullscreen' || revealed && canFullscreen) && <Button variant="secondary" tone="quiet" size="sm" className={mode === 'fullscreen' ? undefined : 'h-7 w-7 p-0'}
            data-exit-fullscreen={mode === 'fullscreen' ? true : undefined}
            style={mode === 'fullscreen' ? WINDOW_NO_DRAG_STYLE : undefined}
            aria-label={t(mode === 'fullscreen' ? 'mcpApps.exitFullscreen' : 'mcpApps.fullscreen')}
            title={t(mode === 'fullscreen' ? 'mcpApps.exitFullscreen' : 'mcpApps.fullscreen')}
            onClick={() => mode === 'fullscreen' ? exitFullscreen() : void controllerRef.current?.displayMode('fullscreen').catch(() => {})}>
            {mode === 'fullscreen' ? t('mcpApps.exitFullscreen') : <Maximize2 size={14} />}
          </Button>}
        </div>
      </div>}
      {chrome === 'panel' && mode !== 'fullscreen' && !sidebarSection && showSpinner && <div className="flex justify-center p-3"><Spinner size={16} /></div>}
      {chrome === 'panel' && mode !== 'fullscreen' && canRetryHere && error !== 'mcpApps.sessionDisabled' && error !== 'mcpApps.sessionUninstalled' && <div className="p-3"><Button variant="secondary" size="sm" onClick={retry}>{t('mcpApps.retry')}</Button></div>}
      {!isPageSession && sessionId !== null && !composerActionId && <McpAppPermissionPrompt sessionId={sessionId} clientId={clientId} />}
      {error && (
        <p role="alert" className="px-3 pb-3 text-13 text-[var(--text-secondary)]">
          {t(error)}
        </p>
      )}
      {pluginUnavailable && onManagePlugin && <div className="px-3 pb-3">
        <Button variant="secondary" size="sm" onClick={onManagePlugin}>{t('mcpApps.sessionPluginDetails')}</Button>
      </div>}
      {error && fallbackText && (
        <p className="whitespace-pre-wrap break-words px-3 pb-3 text-14 text-[var(--text-primary)]">
          {fallbackText}
        </p>
      )}
      {sidebarSection ? (
        <div
          ref={mode === 'inline' && !error ? sidebarViewportRef : undefined}
          className={mode === 'fullscreen' ? 'flex min-h-0 flex-1' : manualHeight !== undefined
            ? 'relative flex min-h-0 shrink-0 overflow-hidden'
            : 'relative shrink-0 overflow-hidden transition-[height] duration-[var(--motion-base)] ease-[var(--motion-ease-move)] motion-reduce:transition-none'}
          style={{ height: error ? 0 : mode === 'fullscreen' ? undefined : sectionHeight }}
        >
          {frameMount}
          {mode !== 'fullscreen' && showSpinner && <div className="pointer-events-none absolute inset-0 grid place-items-center"><Spinner size={16} /></div>}
        </div>
      ) : frameMount}
    </dialog>
  );
}

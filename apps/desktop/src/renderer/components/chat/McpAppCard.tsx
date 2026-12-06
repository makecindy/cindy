import { mcpAppInitialHeight } from '@cindy/maker-shared/mcp-apps';
import { Maximize2 } from 'lucide-react';
import { parseMcpAppSource, parseMcpAppCustomMcp, isExceptionalPluginSource } from '@cindy/maker-shared/mcp-apps';
import { McpAppPermissionPrompt } from './McpAppPermissionPrompt';
import { isPluginUiElementVisible, subscribePluginUiRegions } from '@/cindy-brain/pluginUiVisibility';
import { observeHostTheme, readHostColorScheme } from '@/cindy-brain/ghostPanelTheme';
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { isSharedTaskPeer } from '@cindy/device-link';
import {
  McpAppController,
  MCP_APP_MAX_HEIGHT,
  McpAppHeightGuard,
  mcpAppFailureKey,
  type McpAppResourceSource,
  type AppRpc,
  type AppInvoker,
} from '@cindy/maker-shared/mcp-app-controller';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { CONTENT_HEADER_HEIGHT_PX } from '@/components/layout/ContentHeader';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { desktopMcpAppHeights, desktopPopoverMcpAppHeights, desktopSidebarMcpAppHeights } from '@/lib/mcpAppMeasuredHeights';
import { createLogger } from '@/lib/logger';
import { Spinner } from '@/components/ui/spinner';
import { isWindowHidden } from '@/lib/hiddenAnimationGate';
import { findMcpAppBackdropColor } from './mcpAppBackdrop';
import { getDraft } from '@/lib/composerDraftStore';
import { getDataOwnerGeneration, isDataOwnerIdCurrent } from '@/contexts/dataOwnerGeneration';
import { appendMcpAppComposerAttachment } from '@/lib/mcpAppComposerAttachment';

// Local diagnostics only: renderer logs remain excluded from log uploads. Never
// log the original exception; it may contain HTML, tool data or credential URLs.
const appFailureCodes = new Set([
  'MCP_APP_FILES_LOCAL_ONLY', 'MCP_APP_REQUEST_FAILED', 'MCP_APP_SANDBOX_FAILED',
  'MCP_APP_INITIALIZATION_FAILED', 'MCP_APP_INITIALIZE_FAILED', 'MCP_APP_INITIALIZATION_TIMEOUT',
  'MCP_APP_OPEN_TIMEOUT', 'MCP_APP_OPEN_CANCELLED', 'MCP_APP_CARD_UNAVAILABLE',
  'MCP_APP_CARD_TOO_LARGE', 'MCP_APP_DOCUMENT_TOO_LARGE', 'MCP_APP_INVALID_DOCUMENT',
  'MCP_APP_INVALID_RESOURCE', 'MCP_APP_RESOURCE_MISSING', 'MCP_APP_RESOURCE_NOT_FOUND',
  'MCP_APP_RESOURCE_TOO_LARGE', 'MCP_APP_SERVER_CHANGED', 'MCP_APP_VIEW_UNAVAILABLE',
  'MCP_APP_VIEW_LIMIT', 'MCP_APP_SESSION_UNAVAILABLE', 'MCP_APP_OWNER_CHANGED',
  'MCP_APP_OWNER_ONLY', 'MCP_APP_OWNER_UNAVAILABLE', 'MCP_APP_CONNECTION_CLOSED',
  'MCP_APP_CONNECTION_LIMIT', 'MCP_APP_INVALID_POLL', 'MCP_APP_CHANNEL_NOT_ALLOWED',
  'MCP_APP_INVALID_CSP_DOMAIN', 'MCP_PLUGIN_UNAVAILABLE', 'MCP_PLUGIN_CSP_DOMAIN_NOT_DECLARED',
  'CHANNEL_NOT_ALLOWED', 'CHANNEL_NOT_FOUND', 'UNKNOWN_CHANNEL', 'NOT_FOUND',
]);
const MCP_APP_DEFAULT_HEIGHT = 320;
const MCP_APP_SIDEBAR_LOADING_HEIGHT = 48;
const MCP_APP_LOADING_INDICATOR_DELAY_MS = 400;
const MCP_APP_POPOVER_LOADING_INDICATOR_DELAY_MS = 250;
const MCP_APP_HEIGHT_FALLBACK_DELAY_MS = 500;
const MCP_APP_RESTORED_SHRINK_GRACE_MS = 2_000;
const MCP_APP_INITIAL_TOOL_LAYOUT_LIMIT_MS = 15_000;
// A history page can mount several cards in one React commit. Read all settled
// column widths before React commits any of their restored heights.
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

const MCP_APP_OFFSCREEN_KEEP_MS = 5_000;
const MCP_APP_OFFSCREEN_KEEP_LIMIT = 2;
// §8.7: one renderer-wide expiry timer, at most two five-second local leases.
const retainedLocalViews = new Map<object, { expiresAt: number; release(): void }>();
let retainedLocalViewsTimer: ReturnType<typeof setTimeout> | undefined;
function scheduleRetainedLocalViews(): void {
  clearTimeout(retainedLocalViewsTimer);
  retainedLocalViewsTimer = undefined;
  const next = retainedLocalViews.values().next().value;
  if (!next) return;
  retainedLocalViewsTimer = setTimeout(() => {
    const now = Date.now();
    for (const [key, item] of retainedLocalViews) if (item.expiresAt <= now) {
      retainedLocalViews.delete(key); item.release();
    }
    scheduleRetainedLocalViews();
  }, Math.max(0, next.expiresAt - Date.now()));
}
function forgetRetainedLocalView(key: object): void {
  if (retainedLocalViews.delete(key)) scheduleRetainedLocalViews();
}
function retainLocalView(key: object, release: () => void): void {
  if (retainedLocalViews.has(key)) return; // Repeated observer events never renew the lease.
  retainedLocalViews.set(key, { expiresAt: Date.now() + MCP_APP_OFFSCREEN_KEEP_MS, release });
  while (retainedLocalViews.size > MCP_APP_OFFSCREEN_KEEP_LIMIT) {
    const [oldest, item] = retainedLocalViews.entries().next().value!;
    retainedLocalViews.delete(oldest); item.release();
  }
  scheduleRetainedLocalViews();
}
function releaseAllRetainedLocalViews(): void {
  const items = [...retainedLocalViews.values()];
  retainedLocalViews.clear(); scheduleRetainedLocalViews();
  items.forEach(item => item.release());
}

function logAppFailure(error: unknown, phase: 'open' | 'sandbox' | 'initialize' | 'active' | 'exit-fullscreen', sessionId: string | null, clientId: string): void {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const code = message.match(/\b[A-Z][A-Z_]+\b/g)?.find(value => appFailureCodes.has(value)) ?? 'UNKNOWN';
  const stage = code.endsWith('_TIMEOUT') ? 'timeout' : code === 'MCP_APP_SANDBOX_FAILED' ? 'sandbox' : phase;
  const event = phase === 'exit-fullscreen' ? 'App fullscreen exit not delivered' : 'App View failed';
  const write = (card: string) => createLogger('mcp-apps').warn(event, { code, stage, card });
  // A stable digest supports correlation without writing task/card identifiers.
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
  /** Optional discriminator (e.g. dynamic item / input key) to partition compact panel height caches. */
  panelHeightDiscriminator?: string;
  chrome?: 'card' | 'panel';
  sizing?: 'content' | 'fill' | 'sidebar-section' | 'popover';
  source?: McpAppResourceSource | 'session';
  /** Explicit origin for a Session page. null is the local provider. */
  pageSessionDeviceId?: string | null;
  onPageReady?(ready: boolean): void;
  onRevealStateChange?(state: 'loading' | 'ready' | 'error'): void;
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

export function McpAppCard(props: McpAppCardProps) {
  const { t } = useTranslation();
  const deviceId = useSyncExternalStore(
    remoteProjectsStore.subscribe,
    () => props.source === 'session' ? props.pageSessionDeviceId ?? undefined
      : props.sessionId === null ? undefined : getStickySessionDeviceId(props.sessionId),
    () => undefined,
  );
  // Shared-task peers can read history, but must not create an interactive View.
  if (isSharedTaskPeer(deviceId) && props.source !== 'session') {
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
  return <InteractiveMcpAppCard {...props} deviceId={deviceId} />;
}

/** Untrusted HTML always sits across an origin boundary, without Cindy's preload. */
function InteractiveMcpAppCard({ sessionId, clientId, title, fallbackText, deviceId, plugin, source, composerPlacement, panelHeightDiscriminator, contextSource, onUnavailable, onPageReady, onRevealStateChange, onManagePlugin, customMcp, initialHeight, chrome = 'card', sizing = 'content' }: McpAppCardProps & { deviceId?: string }) {
  const { t, i18n } = useTranslation();
  const [canFullscreen, setCanFullscreen] = useState(false);
  const appTitle = title || t('mcpApps.appName');
  const isPageSession = source === 'session';
  const declaredSource = isPageSession ? undefined : source;
  const composerActionId = declaredSource?.composerAction?.id;
  const pageReady = useRef(onPageReady); pageReady.current = onPageReady;
  const revealStateChange = useRef(onRevealStateChange); revealStateChange.current = onRevealStateChange;
  const card = useRef<HTMLDialogElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const controllerRef = useRef<McpAppController | undefined>(undefined);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<ReturnType<typeof mcpAppFailureKey> | 'mcpApps.pluginRevoked' | 'mcpApps.invalidCspDomain' | 'mcpApps.pluginCspRejected' | 'mcpApps.filesOnExecutionComputer'>();
  const [loading, setLoading] = useState(true);
  const heights = desktopMcpAppHeights;
  const heightKey = JSON.stringify([deviceId ?? null, sessionId, clientId]);
  const rememberLayout = !source && sizing === 'content' && chrome === 'card';
  const sidebarSection = sizing === 'sidebar-section';
  const popoverPanel = sizing === 'popover';
  const compactPanel = sidebarSection || popoverPanel;
  const panelHeights = sidebarSection
    ? desktopSidebarMcpAppHeights
    : popoverPanel
      ? desktopPopoverMcpAppHeights
      : undefined;
  const panelHeightKey = compactPanel
    ? JSON.stringify([deviceId ?? null, sessionId, clientId, declaredSource?.instanceId, declaredSource?.viewId, composerPlacement, panelHeightDiscriminator ?? null])
    : undefined;
  const declaredInitialHeight = mcpAppInitialHeight(initialHeight);
  const [height, setHeight] = useState<number | undefined>(() => (panelHeightKey ? panelHeights?.get(panelHeightKey) : undefined));
  const [mode, setMode] = useState('inline');
  const fixed = sizing === 'fill' || mode === 'fullscreen';
  const fixedRef = useRef(fixed); fixedRef.current = fixed;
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
  const retentionKey = useRef({}).current;
  const [retained, setRetained] = useState(false);
  const enabled = visible || retained;
  const updateContextRef = useRef<(() => void) | undefined>(undefined);
  const backdropPaintRef = useRef<(() => void) | undefined>(undefined);

  useLayoutEffect(() => {
    if (fixed) return;
    if (panelHeightKey) { setHeight(panelHeights?.get(panelHeightKey)); return; }
    if (!rememberLayout) { setHeight(undefined); return; }
    // The session sets its column width in a parent layout effect, after the
    // card's effect. Read the settled width and apply the height before paint.
    return afterCardLayout(() => {
      if (root.current) setHeight(heights.get(heightKey, root.current.clientWidth));
    });
  }, [heightKey, heights, rememberLayout, fixed, panelHeights, panelHeightKey]);

  useEffect(() => {
    // A failed View collapses; observe the card so its retry stays visible.
    const element = card.current;
    if (!element) return;
    let intersecting = !!composerActionId;
    let windowHidden = isWindowHidden();
    const update = () => {
      const windowVisible = !windowHidden && document.visibilityState !== 'hidden';
      const regionVisible = isPluginUiElementVisible(element);
      const next = intersecting && windowVisible && regionVisible;
      if (composerActionId && !next) unavailableRef.current?.();
      visibleRef.current = next;
      if (!windowVisible) releaseAllRetainedLocalViews();
      if (!composerActionId && !next && windowVisible && regionVisible && deviceId === undefined && controllerRef.current?.document) {
        retainLocalView(retentionKey, () => setRetained(false));
        setRetained(true);
      } else {
        forgetRetainedLocalView(retentionKey);
        setRetained(false);
      }
      setVisible(next);
    };
    // The native button already passed the visible composer gate. Its inert
    // action frame has no viewport share to observe and can never be retained.
    const observer = composerActionId ? undefined : new IntersectionObserver(([entry]) => {
      intersecting = entry.isIntersecting;
      update();
    }, { rootMargin: '80px 0px' });
    observer?.observe(element);
    if (composerActionId) update();
    document.addEventListener('visibilitychange', update);
    const stopWindowHidden = window.electronAPI?.onWindowHiddenChange?.((hidden) => { windowHidden = hidden; update(); });
    const stopRegions = subscribePluginUiRegions(() => {
      // Sidebar/panel visibility updates the document data attribute rather than
      // the theme class. Repaint this card without observing the whole document.
      backdropPaintRef.current?.();
      update();
    });
    return () => {
      observer?.disconnect();
      document.removeEventListener('visibilitychange', update);
      stopWindowHidden?.();
      stopRegions();
      forgetRetainedLocalView(retentionKey);
      visibleRef.current = false;
    };
  }, [deviceId, retentionKey, composerActionId]);

  useLayoutEffect(() => {
    const element = root.current;
    if (!element || !enabled) return;
    if (!visibleRef.current) { setRetained(false); return; }
    setRevealed(false);
    revealStateChange.current?.('loading');
    pageReady.current?.(false);
    setCanFullscreen(false);
    let disposed = false;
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
        if (panelHeightKey && visibleRef.current) panelHeights?.remember(panelHeightKey, height);
      }
      setHeight(height);
    };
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
      // The reply goes to the guest first. Give its promise handler and the SDK's
      // layout observer time to report. If nothing changes, use the last report.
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
    let frame: HTMLIFrameElement | undefined;
    let localViewId: string | undefined;
    const paintFrameBackdrop = () => {
      if (frame) frame.style.backgroundColor = findMcpAppBackdropColor(element);
    };
    backdropPaintRef.current = paintFrameBackdrop;
    const syncSandboxScheme = () => {
      if (frame?.contentWindow && localViewId) frame.contentWindow.postMessage(
        { type: 'cindy:sandbox-color-scheme', scheme: readHostColorScheme() },
        `cindy-mcp-app://${localViewId}`,
      );
    };
    // The same declared View may be placed on multiple messages in one task.
    const draftResourceKey = (key: string) => composerPlacement ? JSON.stringify([composerPlacement, key]) : key;
    // Drafts are stored per data owner. A delivery that arrives after an account
    // switch belongs to the previous owner and must not enter the new one's draft.
    const draftOwner = getDataOwnerGeneration();
    const stopComposerAttachment = !isPageSession && deviceId === undefined && sessionId !== null
      ? window.electronAPI?.maker?.onMcpAppComposerAttachment?.((payload) => {
          // Accept a delivery that crosses teardown: the listener lives until close()
          // settles, after which Main can no longer send for this View.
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
    const invoke: AppInvoker = (id, input) =>
      window.electronAPI.maker.mcpApps(id, deviceId ? { ...input, deviceId } : input);
    const post = (message: AppRpc) => frame?.contentWindow?.postMessage(message, '*');
    const fail = (error: unknown) => {
      if (!disposed) {
        logAppFailure(error, phase, sessionId, clientId);
        setLoading(false);
        revealStateChange.current?.('error');
        if (isPageSession && /MCP_APP_PLUGIN_DISABLED/.test(String(error))) setError('mcpApps.sessionDisabled');
        else if (isPageSession && /MCP_APP_PLUGIN_UNINSTALLED/.test(String(error))) setError('mcpApps.sessionUninstalled');
        else if (/\bMCP_APP_INVALID_CSP_DOMAIN\b/.test(String(error))) setError('mcpApps.invalidCspDomain');
        else setError(/MCP_APP_FILES_LOCAL_ONLY/.test(String(error)) ? 'mcpApps.filesOnExecutionComputer' : /MCP_PLUGIN_CSP_DOMAIN_NOT_DECLARED/.test(String(error)) ? 'mcpApps.pluginCspRejected' : (plugin || isPageSession) && /MCP_PLUGIN_UNAVAILABLE|MCP_APP_SERVER_CHANGED|MCP_APP_VIEW_UNAVAILABLE/.test(String(error)) ? 'mcpApps.pluginRevoked' : mcpAppFailureKey(error));
        setMode('inline');
        dispose();
        unavailableRef.current?.();
      }
    };
    const controller = new McpAppController(
      invoke,
      sessionId,
      clientId,
      post,
      (message) => {
        if (disposed) return;
        if (message.method === 'ui/notifications/sandbox-handshake-started') {
          if (composerActionId && handshakeStarted) { fail(new Error('MCP_APP_VIEW_UNAVAILABLE')); return; }
          handshakeStarted = true;
          if (isPageSession) initialized = false;
        }
        if (message.method === 'ui/notifications/sandbox-result-delivered') resultDelivered = true;
        if (message.method === 'ui/notifications/initialized') { phase = 'active'; initialized = true; }
        if (message.method === 'ui/notifications/size-changed') {
          // Only a size observed after both readiness gates is allowed to reveal
          // the page; the automatic pre-result size can still show the old frame.
          if (initialized && resultDelivered) sizeDelivered = true;
          const value = message.params?.height;
          if (!fixedRef.current && visibleRef.current && typeof value === 'number' && Number.isFinite(value) && value > 0) {
            measuredWidth = element.clientWidth;
            const nextHeight = heightGuard.accept(value);
            latestHeight = nextHeight;
            if ((initialized && resultDelivered) || revealedFrame) {
              adoptHeight(nextHeight, !initialized || resultDelivered);
            }
          }
        }
        if (initialized && resultDelivered && sizeDelivered && !revealedFrame) reveal();
        if (initialized && resultDelivered && !revealedFrame && revealTimer === undefined)
          revealTimer = setTimeout(reveal, 150);
        if (message.method === 'ui/notifications/sandbox-escape') setMode('inline');
        if (message.method === 'ui/notifications/host-context-changed') {
          const controls = message.params?.['cindy/host-controls'];
          if (controls && typeof controls === 'object') setCanFullscreen((controls as { fullscreenButton?: unknown }).fullscreenButton === true);
          const mode = message.params?.displayMode;
          if (!composerActionId && (mode === 'inline' || mode === 'fullscreen')) setMode(mode);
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
    loadingTimer = setTimeout(
      () => { if (!disposed && !revealedFrame) setLoading(true); },
      popoverPanel ? MCP_APP_POPOVER_LOADING_INDICATOR_DELAY_MS : MCP_APP_LOADING_INDICATOR_DELAY_MS,
    );
    setError(undefined);
    setMode('inline');
    const receive = (event: MessageEvent) => {
      if (!frame || event.source !== frame.contentWindow) return;
      const message = event.data as AppRpc;
      if (message?.method === 'ui/notifications/sandbox-initial-tool-active') {
        const active = message.params?.active;
        if (!disposed && deviceId === undefined && restoredHeight !== undefined &&
            event.origin === `cindy-mcp-app://${localViewId}` && message.jsonrpc === '2.0' &&
            typeof active === 'boolean' && active !== initialToolActive) {
          initialToolActive = active;
          if (!active) toolSettledAt = performance.now();
          scheduleRestoredShrink();
        }
        return;
      }
      if (message?.method === 'ui/notifications/sandbox-resource-loaded' &&
          event.origin !== `cindy-mcp-app://${localViewId}`) return;
      if (message?.method === 'ui/notifications/sandbox-proxy-ready') {
        controller.sandboxReady(`cindy-mcp-app://${localViewId}-view/resource`);
      } else controller.receive(message);
    };
    const reveal = () => {
      if (disposed || revealedFrame) return;
      revealedFrame = true;
      revealedAt = performance.now();
      clearTimeout(revealTimer); clearTimeout(staticTimer); clearTimeout(maxTimer);
      clearTimeout(loadingTimer);
      if (frame) { frame.style.opacity = '1'; frame.style.pointerEvents = 'auto'; }
      // Result delivery can precede an SDK page's first content render. Give a
      // restored frame one fixed window from reveal before accepting a shrink.
      // Repeated spinner sizes update latestHeight but never restart the timer.
      if (!initialized || fixedRef.current ||
          (restoredHeight !== undefined && latestHeight !== undefined && latestHeight >= restoredHeight)) {
        restoredHeight = undefined;
      }
      if (!fixedRef.current && !initialized && latestHeight !== undefined) adoptHeight(latestHeight);
      if (restoredHeight !== undefined) scheduleRestoredShrink();
      else if (!fixedRef.current && initialized && !sizeDelivered && latestHeight !== undefined) {
        heightFallbackTimer = setTimeout(finishHeightFallback, MCP_APP_HEIGHT_FALLBACK_DELAY_MS);
      }
      // A sidebar or popover already waiting on a reported size keeps its compact footprint.
      // Give pages with no size notification their declared height or the standard viewport once visible.
      if (compactPanel && latestHeight === undefined) {
        setHeight(current => current ?? (popoverPanel ? declaredInitialHeight : undefined) ?? MCP_APP_DEFAULT_HEIGHT);
      }
      setRevealed(true);
      revealStateChange.current?.('ready');
      if (isPageSession && sessionReady) pageReady.current?.(true);
      setLoading(false);
    };
    window.addEventListener('message', receive);
    const readContext = () => ({ ...hostContext(localeRef.current, element, fixedRef.current),
      ...(contextSourceRef.current ? { cindy: contextSourceRef.current.read() } : {}) });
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
      } catch { /* Optional state cannot break the original content. */ }
      finally { sending = false; }
    };
    const update = () => {
      if (queued || disposed) return;
      if (!visibleRef.current) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (disposed || !visibleRef.current || (fixedRef.current && (element.clientWidth <= 0 || element.clientHeight <= 0))) return;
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
    // Keep the existing preload margin for ordinary opens. A quota waiter needs a real
    // viewport intersection so a nearby offscreen card cannot take the available slot.
    let waitingObserver: IntersectionObserver | undefined;
    let reopenOnEntry = false;
    let firstIntersection: ((visible: boolean) => void) | undefined;
    const checkWaitingCard = () => new Promise<boolean>(resolve => {
      firstIntersection = resolve;
      // Ask Chromium for a fresh intersection on admission too. A scroll can
      // precede the last observer notification in the frame that freed a slot.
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
      .open(initialContext, composerActionId ? undefined : async waiting => {
        if (disposed || !visibleRef.current) return false;
        clearTimeout(loadingTimer);
        if (!waiting) {
          // Measure the compact waiting card before expanding the loading placeholder.
          if (!await checkWaitingCard() || disposed || !visibleRef.current) return false;
          const latest = readContext();
          lastContext = JSON.stringify(latest);
          pendingContext = undefined;
          void controller.context(latest);
        }
        setError(waiting ? 'mcpApps.viewLimit' : undefined);
        if (waiting) revealStateChange.current?.('error');
        setLoading(!waiting);
        return waiting ? checkWaitingCard() : true;
      })
      .then(async (document) => {
        if (!document || disposed) return;
        opened = true;
        waitingObserver?.disconnect();
        void flush();
        phase = 'sandbox';
        localViewId = document.viewId;
        setBorder(document.prefersBorder);
        // Compute backdrop BEFORE inserting the iframe so getComputedStyle reads
        // the clean pre-mutation tree rather than forcing a synchronous style
        // recalculation right after appendChild(frame).
        const initialBackdrop = findMcpAppBackdropColor(element);
        frame = window.document.createElement('iframe');
        frame.title = appTitle;
        frame.addEventListener('load', () => {
          if (disposed) return;
          // A theme change during navigation can precede the wrapper's message listener.
          syncSandboxScheme();
          if (phase === 'sandbox') phase = 'initialize';
          // This fallback only renders the frame. The controller owns Session readiness.
          staticTimer = setTimeout(() => { if (!handshakeStarted) reveal(); }, 150);
        }, { once: true });
        frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms');
        frame.setAttribute(
          'allow',
          "camera 'none'; microphone 'none'; geolocation 'none'; clipboard-write 'none'",
        );
        frame.style.cssText = 'width:100%;height:100%;display:block;border:0;opacity:0;pointer-events:none';
        frame.style.backgroundColor = initialBackdrop;
        frame.src = `cindy-mcp-app://${localViewId}/sandbox?scheme=${readHostColorScheme()}`;
        element.appendChild(frame);
        maxTimer = setTimeout(reveal, 1_500);
      })
      .catch((error) => {
        fail(error);
      });
    // Same-mode theme switches change only data-theme and the token stylesheet,
    // so watch the full host theme surface, as plugin panels do.
    const stopThemeObserver = observeHostTheme(() => {
      invalidateHostStyleVariablesCache();
      syncSandboxScheme();
      paintFrameBackdrop();
      update();
    });
    const sizeObserver = new ResizeObserver(update);
    sizeObserver.observe(element);
    function dispose() {
      if (disposed) return;
      disposed = true;
      pageReady.current?.(false);
      waitingObserver?.disconnect();
      firstIntersection?.(false);
      forgetRetainedLocalView(retentionKey);
      updateContextRef.current = undefined;
      clearTimeout(revealTimer); clearTimeout(staticTimer); clearTimeout(maxTimer); clearTimeout(heightFallbackTimer);
      clearTimeout(loadingTimer);
      controllerRef.current = undefined;
      // Notify before hiding the frame; close() retains the View until the
      // teardown response arrives or the bounded wait expires.
      controller.prepareNativeClose();
      unsubscribeContext?.();
      pendingContext = undefined;
      stopThemeObserver();
      sizeObserver.disconnect();
      if (backdropPaintRef.current === paintFrameBackdrop) backdropPaintRef.current = undefined;
      // Layout cleanup runs before React removes the ancestor message tree.
      // Keep a live frame connected for the bounded teardown, including on failure.
      if (frame) {
        // Keep the outgoing iframe at its current size so the App can receive
        // ui/resource-teardown and reply while the task is unmounting.
        const { top, left, width, height } = frame.getBoundingClientRect();
        Object.assign(frame.style, {
          position: 'fixed', top: `${top}px`, left: `${left}px`,
          width: `${width}px`, height: `${height}px`,
          opacity: '0', pointerEvents: 'none',
        });
        frame.inert = true;
        const body = document.body as HTMLElement & {
          moveBefore?: (node: Node, child: Node | null) => void;
        };
        if (frame.isConnected && body.isConnected && frame.ownerDocument === body.ownerDocument) {
          try {
            body.moveBefore?.(frame, null);
          } catch {
            // A rejected atomic move must not prevent close/listener cleanup.
            // Never reinsert a disconnected frame: that would reload the App.
          }
        }
      }
      void controller
        .close()
        .catch(() => {})
        .finally(() => {
          stopComposerAttachment?.();
          frame?.remove();
          frame = undefined;
          window.removeEventListener('message', receive);
        });
    }
    return dispose;
  }, [sessionId, clientId, attempt, appTitle, enabled, deviceId, isPageSession, declaredSource?.instanceId, declaredSource?.viewId, composerActionId, composerPlacement, compactPanel, popoverPanel, declaredInitialHeight, heights, heightKey, rememberLayout, panelHeights, panelHeightKey]);

  useLayoutEffect(() => {
    const controller = controllerRef.current;
    if (!controller || deviceId !== undefined || !enabled) return;
    if (retained && !visible) {
      void controller.suspend().catch(() => { forgetRetainedLocalView(retentionKey); setRetained(false); });
    } else {
      void controller.resume().then(() => updateContextRef.current?.()).catch(() => {
        forgetRetainedLocalView(retentionKey); setRetained(false); setVisible(false);
      });
    }
  }, [enabled, retained, visible, deviceId, retentionKey]);

  useEffect(() => {
    if (visibleRef.current) updateContextRef.current?.();
  }, [locale]);
  useLayoutEffect(() => {
    if (mode !== 'fullscreen') return;
    const dialog = card.current;
    if (!dialog) return;
    const previousFocus = document.activeElement as HTMLElement | null;
    // The same native dialog stays mounted inline and fullscreen. Its modal
    // top layer supplies inert background and cross-frame Tab containment
    // without moving or remounting the live, cross-origin App document.
    dialog.close();
    dialog.showModal();
    dialog.querySelector<HTMLButtonElement>('button[data-exit-fullscreen]')?.focus();
    return () => {
      dialog.close();
      dialog.setAttribute('open', '');
      if (root.current && visibleRef.current) void controllerRef.current?.context(hostContext(localeRef.current, root.current, fixedRef.current)).catch(() => {});
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [mode]);
  // The card keeps one live iframe while switching between inline and fullscreen.
  // Repaint its fallback only after those layout-driving props change.
  useLayoutEffect(() => { backdropPaintRef.current?.(); }, [fixed, mode, chrome, sizing]);
  useLayoutEffect(() => { updateContextRef.current?.(); }, [fixed, mode]);
  // Exit locally; the modal blocks the window.
  const exitFullscreen = () => {
    setMode('inline');
    void controllerRef.current?.displayMode('inline').catch((error) => logAppFailure(error, 'exit-fullscreen', sessionId, clientId));
  };
  const showSpinner = loading && visible && !revealed;
  const pluginUnavailable = isPageSession &&
    (error === 'mcpApps.sessionDisabled' || error === 'mcpApps.sessionUninstalled');
  const frameHeight = height ?? (rememberLayout || popoverPanel ? declaredInitialHeight : undefined) ?? MCP_APP_DEFAULT_HEIGHT;
  const compactPanelHeight = height ?? (popoverPanel ? declaredInitialHeight : undefined) ?? MCP_APP_SIDEBAR_LOADING_HEIGHT;
  const frameMount = (
    <div
      ref={root}
      aria-busy={visible && !revealed ? true : undefined}
      style={{ height: error ? 0 : fixed ? undefined : frameHeight, flex: fixed ? 1 : undefined, minHeight: 0 }}
    />
  );
  return (
    <dialog
      ref={card}
      open
      className={
        mode === 'fullscreen'
          ? 'mcp-app-fullscreen fixed inset-4 z-float m-0 flex h-auto max-h-none w-auto max-w-none flex-col rounded-xl border border-border bg-[var(--surface-elevated)] p-0 text-inherit'
          : chrome === 'panel' ? `static m-0 flex w-full min-h-0 max-w-none flex-col border-0 bg-transparent p-0 text-inherit ${fixed ? 'h-full flex-1' : ''}` : `static mx-0 my-3 w-full max-w-none overflow-hidden rounded-xl bg-transparent p-0 text-inherit ${border ? 'border border-border' : 'border-0'}`
      }
      // The modal's top layer still shares the macOS window controls and drag geometry.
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
          {error && error !== 'mcpApps.filesOnExecutionComputer' && <Button variant="secondary" size="sm" onClick={() => setAttempt(value => value + 1)}>{t('mcpApps.retry')}</Button>}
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
      {chrome === 'panel' && mode !== 'fullscreen' && !compactPanel && showSpinner && <div className="flex justify-center p-3"><Spinner size={16} /></div>}
      {chrome === 'panel' && mode !== 'fullscreen' && error && error !== 'mcpApps.sessionDisabled' && error !== 'mcpApps.sessionUninstalled' && <div className="p-3"><Button variant="secondary" size="sm" onClick={() => setAttempt(value => value + 1)}>{t('mcpApps.retry')}</Button></div>}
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
      {compactPanel ? (
        // Clip the frame during the transition so the guest receives only the final viewport size.
        <div
          className={fixed ? 'flex min-h-0 flex-1' : 'relative shrink-0 overflow-hidden transition-[height] duration-[var(--motion-base)] ease-[var(--motion-ease-move)] motion-reduce:transition-none'}
          style={{ height: error ? 0 : fixed ? undefined : compactPanelHeight }}
        >
          {frameMount}
          {!fixed && showSpinner && <div className="pointer-events-none absolute inset-0 grid place-items-center"><Spinner size={16} /></div>}
        </div>
      ) : frameMount}
    </dialog>
  );
}

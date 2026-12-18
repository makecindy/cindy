import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import { formatVideoReceiveQuality } from '@cindy/maker-shared/remote-desktop-quality';
import {
  SlidersHorizontal,
  Check,
  ChevronLeft,
  ChevronRight,
  Info,
  Scaling,
  Maximize2,
  Clipboard,
  Shield,
  ZoomIn,
  ZoomOut,
  X,
  Monitor,
  createLucideIcon,
} from 'lucide-react';
import {
  REMOTE_DESKTOP_CONNECTION_ROUTES,
  REMOTE_DESKTOP_VIDEO_QUALITIES,
  REMOTE_DESKTOP_IDLE_MINUTES,
  REMOTE_DESKTOP_DEFAULT_IDLE_MINUTES,
  type RemoteDesktopConnectionRoute,
  type RemoteDesktopDisplayMode,
  type RemoteDesktopVideoQuality,
} from '@cindy/device-link';
import { WindowControls } from '@/components/title-bar/WindowControls';
import { useMacFullscreen } from '@/hooks/useMacFullscreen';
import i18n from '@/i18n';
import {
  clipboardFailureKey,
  DesktopViewerController,
  type ViewerSnapshot,
} from './viewerController';
import { RemoteDesktopAiActionBar } from './RemoteDesktopAiActionBar';
import { extractIpcError } from '@/utils/ipcError';
import { Select, type SelectProps } from '@/components/ui/select';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Switch } from '@/components/ui/switch';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Tip } from '@/components/ui/tooltip';
import { toast, ToastContainer } from '@/components/ui/toast';
import { CustomResolution } from './CustomResolution';
import { supportsWindowDisplay } from './displayChoices';

const TOOLBAR_REVEAL_EDGE = 8;
const TOOLBAR_HIDE_MARGIN = 16;
const MAC_FULLSCREEN_TITLEBAR = 32;
const CONNECTION_INFO_STORAGE_KEY = 'remoteDesktop.viewer.showConnectionInfo';

function readShowConnectionInfo(): boolean {
  try {
    return window.localStorage.getItem(CONNECTION_INFO_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

function macFullscreenSystemInset(): number {
  const { width, availTop } = window.screen as Screen & { availTop?: number };
  const zoom = width > 0 && window.innerWidth > 0 ? width / window.innerWidth : 1;
  const menuBar = Math.max(0, (availTop ?? 0) - window.screenY);
  return Math.ceil((menuBar + MAC_FULLSCREEN_TITLEBAR) / zoom);
}

const QUALITY_LABELS = {
  auto: 'remoteDesktop.viewer.automatic',
  saver: 'remoteDesktop.viewer.saver',
  hd: 'remoteDesktop.viewer.hd',
} as const satisfies Record<RemoteDesktopVideoQuality, string>;

const ROUTE_LABELS = {
  auto: 'remoteDesktop.viewer.routeAuto',
  direct: 'remoteDesktop.viewer.routeDirect',
  relay: 'remoteDesktop.viewer.routeRelay',
} as const satisfies Record<RemoteDesktopConnectionRoute, string>;

type ViewerSelectSlot = 'toolbarDisplay' | 'panelDisplay' | 'panelResolution' | 'panelIdleLock';

export function RemoteDesktopViewerWindow() {
  const { t } = useTranslation();
  const { isMac, isFullscreen } = useMacFullscreen();
  const api = window.electronAPI.remoteDesktopViewer;
  const root = useRef<HTMLDivElement>(null),
    toolbar = useRef<HTMLElement>(null),
    controller = useRef<DesktopViewerController | null>(null);
  const [state, setState] = useState<ViewerSnapshot | null>(null);
  const [showConnectionInfo, setShowConnectionInfo] = useState(readShowConnectionInfo);
  const [settings, setSettings] = useState<
    'display' | 'resolution' | 'clipboard' | 'security' | null
  >(null),
    [openSelects, setOpenSelects] = useState<Partial<Record<ViewerSelectSlot, true>>>({}),
    [notice, setNotice] = useState<string | null>(null),
    [closeGeneration, setCloseGeneration] = useState<number | null>(null);
  const selectOpen = Object.keys(openSelects).length > 0;
  const clearOpenSelects = useCallback(() => {
    setOpenSelects((current) => (Object.keys(current).length > 0 ? {} : current));
  }, []);
  const [toolbarRevealed, setToolbarRevealed] = useState(false);
  const [systemInset, setSystemInset] = useState(0);
  const [modes, setModes] = useState<RemoteDesktopDisplayMode[]>([]);
  const [modesStatus, setModesStatus] = useState<'idle' | 'loading' | 'failed'>('idle');
  const generation = useRef(-1);
  const sessionBindingGen = useRef(0);
  const latestState = useRef<ViewerSnapshot | null>(null);
  const activePanel = useRef(settings);
  const safetyNotice = state?.safety.notice;
  const clipboardNotice = safetyNotice?.startsWith('clipboardSync') ? safetyNotice : null;
  const clipboardNoticeVersion = state?.safety.clipboardNoticeVersion;
  const persistentSafetyNotice = clipboardNotice ? null : safetyNotice;
  useEffect(() => {
    if (!clipboardNotice) return;
    const id = toast.info(t(`remoteDesktop.${clipboardNotice}`), { duration: 4000 });
    return () => toast.dismiss(id);
  }, [clipboardNotice, clipboardNoticeVersion, t]);
  const clipboardAttempt = useRef(0);
  const handoffView = !!state?.target?.handoff;
  const showClipboardPanel =
    handoffView ||
    Boolean(
      state?.ready &&
        state.caps &&
        !state.caps.clipboardSync &&
        (state.caps.clipboardText || state.caps.clipboardContent),
    );
  useEffect(() => {
    if (!showClipboardPanel && settings === 'clipboard') setSettings(null);
  }, [showClipboardPanel, settings]);
  const pasteFailure = state?.pasteFailure;
  useEffect(() => {
    if (pasteFailure) setNotice(t(clipboardFailureKey(new Error(pasteFailure.code), 'paste')));
  }, [pasteFailure, t]);
  activePanel.current = settings;
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === CONNECTION_INFO_STORAGE_KEY || event.key === null) {
        setShowConnectionInfo(readShowConnectionInfo());
      }
    };
    window.addEventListener('storage', sync);
    setShowConnectionInfo(readShowConnectionInfo());
    return () => window.removeEventListener('storage', sync);
  }, []);
  const changeShowConnectionInfo = (enabled: boolean) => {
    setShowConnectionInfo(enabled);
    try {
      if (enabled) window.localStorage.setItem(CONNECTION_INFO_STORAGE_KEY, 'true');
      else window.localStorage.removeItem(CONNECTION_INFO_STORAGE_KEY);
    } catch {
    }
  };
  const requestClose = useCallback(() => {
    controller.current?.releaseInput();
    setSettings(null);
    clearOpenSelects();
    if (!latestState.current?.ready) {
      const owner = generation.current;
      void controller.current?.close().catch(() => {
        if (owner !== generation.current) return;
        setNotice(i18n.t('remoteDesktop.viewer.disconnectFailed'));
      });
      return;
    }
    setCloseGeneration(generation.current);
  }, [clearOpenSelects]);
  useEffect(() => {
    setToolbarRevealed(false);
    setSystemInset(0);
    if (!isFullscreen) return;
    const move = (event: PointerEvent) => {
      if (event.clientY <= TOOLBAR_REVEAL_EDGE) setToolbarRevealed(true);
      else if (event.clientY > (toolbar.current?.offsetHeight ?? 0) + TOOLBAR_HIDE_MARGIN)
        setToolbarRevealed(false);
    };
    const measure = () => setSystemInset(macFullscreenSystemInset());
    measure();
    window.addEventListener('pointermove', move, true);
    window.addEventListener('resize', measure);
    return () => {
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('resize', measure);
    };
  }, [isFullscreen]);
  useEffect(() => {
    if (!root.current) return;
    controller.current = new DesktopViewerController(api, root.current, (snapshot) => {
      latestState.current = snapshot;
      setState(snapshot);
    });
    const off = api.onActive((value) => {
      if (value.generation !== generation.current || !value.active) {
        setCloseGeneration(null);
        setSettings(null);
        clearOpenSelects();
        setNotice(null);
        setModes([]);
        if (!value.active) (document.activeElement as HTMLElement | null)?.blur();
      }
      generation.current = value.generation;
      if (typeof value.sessionBindingGen === 'number') {
        sessionBindingGen.current = value.sessionBindingGen;
      }
    });
    const locale = api.onLocale((value) => {
      void i18n.changeLanguage(value);
    });
    const closeRequested = api.onCloseRequested((value) => {
      if (value === generation.current) requestClose();
    });
    const hidden = api.onHidden?.((value) => controller.current?.setHidden(value));
    const blur = () => {
      controller.current?.releaseInput();
      void api.inputFocus(generation.current, false).catch(() => {});
    };
    const focus = (event: FocusEvent) => {
      void api
        .inputFocus(generation.current, (event.target as HTMLElement)?.id === 'keyboard-input')
        .catch(() => {});
    };
    const focusOut = (event: FocusEvent) => {
      if ((event.target as HTMLElement)?.id !== 'keyboard-input') return;
      void api.inputFocus(generation.current, false).catch(() => {});
    };
    document.addEventListener('focusin', focus);
    document.addEventListener('focusout', focusOut);
    window.addEventListener('blur', blur);
    void api
      .state()
      .then((value) => {
        generation.current = Math.max(generation.current, value.generation);
        if (typeof value.sessionBindingGen === 'number') {
          sessionBindingGen.current = Math.max(sessionBindingGen.current, value.sessionBindingGen);
        }
      })
      .catch(() => {});
    void api
      .rendererReady()
      .then(() => api.presentationReady())
      .catch(() => {});
    return () => {
      off();
      locale();
      closeRequested();
      hidden?.();
      document.removeEventListener('focusin', focus);
      document.removeEventListener('focusout', focusOut);
      window.removeEventListener('blur', blur);
      controller.current?.dispose();
      controller.current = null;
    };
  }, [api, clearOpenSelects, requestClose]);
  const desktop = !state?.target?.handoff && !state?.target?.screen;
  const stopped = state?.status === 'stopped';
  const privacyFailed = desktop &&
    (state?.error === 'privacyStartFailed' || state?.error === 'privacyStartTimeout');
  const privacyStartUnsupported =
    desktop &&
    state?.error === 'privacyStartFailed' &&
    state.privacyStartUnsupported === true;
  const connectionLabel = state?.error
    ? 'remoteDesktop.disconnected'
    : state?.status === 'privacyStarting'
      ? 'remoteDesktop.privacyStarting'
      : state?.status === 'reconnecting'
        ? 'remoteDesktop.reconnecting'
        : 'remoteDesktop.connecting';
  const windowDisplay = desktop && supportsWindowDisplay(state?.caps);
  const systemModes =
    desktop && !windowDisplay && state?.caps?.displayModes && state.caps.resolutionRestore;
  const sourceDisplay = state?.caps?.displays.find((item) => item.id === state.displayId);
  const display = state?.fittedDisplay ?? sourceDisplay;
  const multipleDisplays =
    !state?.target?.handoff && !state?.target?.screen && (state?.caps?.displays.length ?? 0) > 1;
  const displayOptions =
    state?.caps?.displays.map((item, index) => ({
      value: item.id,
      label: item.name?.trim() || t('remoteDesktop.displayNumber', { number: index + 1 }),
    })) ?? [];
  const selectDisplay = (value: string) => {
    if (value === state?.displayId) return;
    setModes([]);
    setSettings(null);
    controller.current?.selectDisplay(value);
  };
  const editing = settings === 'resolution' && windowDisplay && !!state?.ready && !!display;
  const customTrigger = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(false);
  useLayoutEffect(() => {
    if (wasEditing.current && settings === 'display') customTrigger.current?.focus();
    wasEditing.current = editing;
  }, [editing, settings]);
  useEffect(() => {
    if (stopped) {
      setCloseGeneration(null);
      setSettings(null);
      clearOpenSelects();
      setNotice(null);
    } else if (settings === 'resolution' && !editing) setSettings('display');
  }, [clearOpenSelects, settings, editing, stopped]);
  const resolutionMode = state?.fittedDisplay?.fixed
    ? 'fixed'
    : state?.fittedDisplay
      ? 'window'
      : 'native';
  const displayDisabled = !state?.controlling || state.controlPending || state.closing;
  const modeRequest = useRef(0);
  const loadModes = useCallback(() => {
    const owner = generation.current;
    const request = ++modeRequest.current;
    setModesStatus('loading');
    void controller.current
      ?.resolutionModes()
      .then((value) => {
        if (owner !== generation.current || request !== modeRequest.current) return;
        setModes(value);
        setModesStatus('idle');
      })
      .catch(() => {
        if (owner === generation.current && request === modeRequest.current) setModesStatus('failed');
      });
  }, []);
  useEffect(() => {
    setModes([]);
    setModesStatus('idle');
    if (settings === 'display' && systemModes && state?.ready) loadModes();
    return () => {
      modeRequest.current++;
    };
  }, [loadModes, settings, systemModes, state?.displayId, state?.ready]);
  const openPanel = (panel: 'display' | 'clipboard' | 'security', open: boolean) => {
    controller.current?.releaseInput();
    setSettings((current) => {
      if (open) return panel;
      return current === panel || (current === 'resolution' && panel === 'display') ? null : current;
    });
  };
  const onSelectOpenChange = useCallback((slot: ViewerSelectSlot, open: boolean) => {
    setOpenSelects((current) => {
      if (open) return current[slot] ? current : { ...current, [slot]: true };
      if (!current[slot]) return current;
      const next = { ...current };
      delete next[slot];
      return next;
    });
    if (open) controller.current?.releaseInput();
  }, []);
  const windowTarget = state?.caps?.displays.find((display) => display.id === state.windowTarget);
  const workspaceAction = (action: 'workspaceLeft' | 'workspaceRight' | 'omarchyMenu') => {
    const owner = generation.current;
    void controller.current?.workspaceAction(action).catch(() => {
      if (owner === generation.current) setNotice(t('remoteDesktop.viewer.actionFailed'));
    });
  };
  const action = 'remote-viewer-action';
  const measured = state?.videoQuality && formatVideoReceiveQuality(state.videoQuality, i18n.resolvedLanguage);
  const quality = measured && [
    measured.fps !== null ? `${measured.fps} FPS` : null,
    measured.loss !== null ? t('remoteDesktop.packetLoss', { value: measured.loss }) : null,
  ].filter(Boolean).join(' · ');
  const network = state?.ready && (
    <span className="remote-viewer-network">
      {t(
        state.transport === 'screenshots'
          ? 'remoteDesktop.screenshotRelay'
          : state.transport === 'relay'
            ? 'remoteDesktop.videoRelay'
            : state.transport === 'direct'
              ? 'remoteDesktop.directConnection'
              : 'remoteDesktop.live',
      )}
      <span>
        {' '}
        ·{' '}
        {state.receiveRate == null
          ? '— KB/s'
          : state.receiveRate >= 1_000_000
            ? `${(state.receiveRate / 1_000_000).toFixed(1)} MB/s`
            : `${Math.round(state.receiveRate / 1000)} KB/s`}
      </span>
      {state.latency !== null && (
        <span className="remote-viewer-latency">
          {' · '}{t('remoteDesktop.networkRoundTrip', { value: Math.round(state.latency) })}
        </span>
      )}
      {quality && <span className="remote-viewer-quality"> · {quality}</span>}
    </span>
  );
  const coversOnExit = state?.caps?.exitProtection === 'privacy-screen';
  const exitHintKey = coversOnExit
    ? 'remoteDesktop.lockOnExitHintPrivacy'
    : 'remoteDesktop.lockOnExitHint';
  const privacyStartUnavailable =
    state?.caps?.platform === 'win32' && state.caps.privacyScreenOnStart !== true && !state.safety.privacyActive;
  const preference = (key: 'privacyScreen' | 'hostMute' | 'lockOnExit') =>
    state && (
      <div className="remote-viewer-preference" key={key}>
        <label htmlFor={`viewer-${key}`}>
          <span>{t(`remoteDesktop.${key}`)}</span>
          <Switch
            id={`viewer-${key}`}
            checked={state.preferences[key]}
            disabled={
              !state.ready ||
              state.closing ||
              (!state.caps?.[key] && !state.preferences[key]) ||
              (key !== 'lockOnExit' && !state.controlling && !state.preferences[key])
            }
            onCheckedChange={(enabled) => void controller.current?.preference({ [key]: enabled })}
          />
        </label>
        <p>
          {t(
            !state.ready
              ? 'remoteDesktop.loadingSettings'
              : !state.caps?.[key] || (key === 'privacyScreen' && privacyStartUnavailable)
                ? 'remoteDesktop.settingUnsupported'
                : key === 'privacyScreen' && state.safety.privacyActive
                  ? 'remoteDesktop.privacyActive'
                  : key === 'lockOnExit'
                    ? exitHintKey
                    : `remoteDesktop.${key}Hint`,
          )}
        </p>
        {key === 'lockOnExit' && state.caps?.lockOnExit && state.caps.exitProtection === 'lock' && (
          <p>{t('remoteDesktop.lockedEnablePrivacyHint')}</p>
        )}
      </div>
    );
  return (
    <div
      className={`remote-viewer-window ${isFullscreen ? 'remote-viewer-fullscreen' : ''}`}
      onPointerDownCapture={(event) => {
        if (settings && root.current?.contains(event.target as Node)) {
          event.preventDefault();
          event.stopPropagation();
          setSettings(null);
        }
      }}
    >
      <header
        ref={toolbar}
        className="remote-viewer-toolbar"
        data-revealed={toolbarRevealed || undefined}
        data-settings-open={!!settings || undefined}
        data-select-open={selectOpen || undefined}
        style={
          {
            paddingLeft: isMac && !isFullscreen ? 82 : 12,
            '--remote-viewer-system-inset': `${systemInset}px`,
          } as CSSProperties
        }
      >
        <Monitor size={16} />
        <div className="remote-viewer-heading">
          <span className="remote-viewer-title">
            {state?.target?.name ?? t('remoteDesktop.title')}
            {state?.window && (
              <>
                <span aria-hidden="true"> · </span>
                {t('remoteDesktop.handoffWindow', { app: state.window.app })}
              </>
            )}
          </span>
          <div className="remote-viewer-status">
            <span>
              {state?.closing
                ? t(
                    state.preferences.lockOnExit && state.caps?.lockOnExit && !coversOnExit
                      ? 'remoteDesktop.lockingOnExit'
                      : 'remoteDesktop.disconnecting',
                  )
                : state?.ready && state.controlling
                  ? t('remoteDesktop.controlling')
                  : t(connectionLabel)}
            </span>
            {state?.ready && (
              <span className="remote-viewer-toolbar-network">
                <span aria-hidden="true"> · </span>
                {t(
                  state.transport === 'screenshots'
                    ? 'remoteDesktop.screenshotRelay'
                    : state.transport === 'relay'
                      ? 'remoteDesktop.videoRelay'
                      : state.transport === 'direct'
                        ? 'remoteDesktop.directConnection'
                        : 'remoteDesktop.live',
                )}
              </span>
            )}
          </div>
        </div>
        {!stopped && multipleDisplays && (
          <div
            className="remote-viewer-display-group"
            role="group"
            aria-label={t('remoteDesktop.display')}
          >
            <Monitor className="remote-viewer-display-icon" size={14} aria-hidden="true" />
            <ViewerSelect
              slot="toolbarDisplay"
              label={t('remoteDesktop.display')}
              size="inline"
              className="remote-viewer-display-select"
              disabled={state?.controlPending}
              value={state?.displayId ?? ''}
              options={displayOptions}
              onValueChange={selectDisplay}
              onSlotOpenChange={onSelectOpenChange}
            />
          </div>
        )}
        {!stopped && !state?.target?.handoff && (
          <div
            className="remote-viewer-toolgroup"
            role="group"
            aria-label={t('remoteDesktop.viewer.controlGroup')}
          >
            {state?.caps?.workspaceNavigation ? (
              <>
                <ViewerTool
                  label={t('remoteDesktop.workspaceLeft')}
                  disabled={!state.controlling || state.controlPending}
                  onClick={() => workspaceAction('workspaceLeft')}
                >
                  <WorkspaceLeftIcon size={16} />
                </ViewerTool>
                <ViewerTool
                  label={t('remoteDesktop.workspaceRight')}
                  disabled={!state.controlling || state.controlPending}
                  onClick={() => workspaceAction('workspaceRight')}
                >
                  <WorkspaceRightIcon size={16} />
                </ViewerTool>
              </>
            ) : (
              <>
                <ViewerTool
                  label={t('remoteDesktop.allWindows')}
                  disabled={!state?.controlling || state.controlPending}
                  onClick={() =>
                    controller.current?.keys(
                      state?.caps?.platform === 'darwin'
                        ? ['ControlLeft', 'ArrowUp']
                        : ['MetaLeft', 'Tab'],
                    )
                  }
                >
                  <AllWindowsIcon size={16} />
                </ViewerTool>
                <ViewerTool
                  label={t('remoteDesktop.showDesktop')}
                  disabled={!state?.controlling || state.controlPending}
                  onClick={() =>
                    controller.current?.keys(
                      state?.caps?.platform === 'darwin' ? ['F11'] : ['MetaLeft', 'KeyD'],
                    )
                  }
                >
                  <ShowDesktopIcon size={16} />
                </ViewerTool>
              </>
            )}
            {state?.caps?.omarchyMenu && (
              <ViewerTool
                label={t('remoteDesktop.omarchyMenu')}
                disabled={!state.controlling || state.controlPending}
                onClick={() => workspaceAction('omarchyMenu')}
              >
                <OmarchyMenuIcon size={16} />
              </ViewerTool>
            )}
          </div>
        )}
        {!stopped && <div className="remote-viewer-zoom-group" role="group" aria-label={t('remoteDesktop.fit')}>
          <ViewerTool
            label={t('remoteDesktop.zoomOut')}
            disabled={!state?.ready}
            onClick={() => controller.current?.zoom('out')}
          >
            <ZoomOut size={18} />
          </ViewerTool>
          <ViewerTool
            label={t('remoteDesktop.fit')}
            pressed={(state?.scaleMode ?? 'fit') === 'fit'}
            disabled={!state?.ready}
            onClick={() => controller.current?.fit()}
          >
            <ZoomModeIcon />
          </ViewerTool>
          <ViewerTool
            label={t('remoteDesktop.actualSize')}
            pressed={state?.scaleMode === 'actual'}
            disabled={!state?.ready}
            onClick={() => controller.current?.actualSize()}
          >
            <ZoomModeIcon actual />
          </ViewerTool>
          <span className="remote-viewer-zoom-divider" aria-hidden="true" />
          <ViewerTool
            label={t('remoteDesktop.zoomIn')}
            disabled={!state?.ready}
            onClick={() => controller.current?.zoom('in')}
          >
            <ZoomIn size={18} />
          </ViewerTool>
        </div>}
        {!stopped && <div
          className="remote-viewer-panels"
          role="group"
          aria-label={t('remoteDesktop.viewer.settings')}
        >
          <ViewerPanel
            label={t('remoteDesktop.viewer.displayPanel')}
            icon={<SlidersHorizontal size={16} />}
            className="remote-viewer-media rounded-xl"
            open={settings === 'display' || settings === 'resolution'}
            restoreFocus={() => activePanel.current === null}
            onOpenChange={(open) => openPanel('display', open)}
            detail={
              editing && display
                ? {
                    label: t('remoteDesktop.viewer.customResolution'),
                    back: () => setSettings('display'),
                    body: (
                      <CustomResolution
                        key={state?.displayId}
                        display={display}
                        disabled={displayDisabled}
                        apply={async (size) => {
                          const owner = generation.current;
                          await controller.current?.fixedResolution(size);
                          if (owner === generation.current)
                            setSettings((current) => (current === 'resolution' ? 'display' : current));
                        }}
                      />
                    ),
                  }
                : undefined
            }
          >
            {(multipleDisplays || (windowDisplay && display)) && (
              <div className="flex min-w-0 items-center gap-2">
                <Monitor className="shrink-0 text-[var(--text-secondary)]" size={16} />
                {multipleDisplays ? (
                  <ViewerSelect
                    slot="panelDisplay"
                    label={t('remoteDesktop.display')}
                    size="inline"
                    className="-ml-1 min-w-0 shrink rounded-lg text-13 font-medium"
                    disabled={state?.controlPending}
                    value={state?.displayId ?? ''}
                    options={displayOptions}
                    onValueChange={selectDisplay}
                    onSlotOpenChange={onSelectOpenChange}
                  />
                ) : (
                  <span className="truncate text-13 font-medium">
                    {sourceDisplay?.name || t('remoteDesktop.display')}
                  </span>
                )}
                {windowDisplay && display && (
                  <span className="ml-auto shrink-0 text-12 tabular-nums text-[var(--text-secondary)]">
                    {display.width} × {display.height}
                  </span>
                )}
              </div>
            )}
            {windowDisplay && state && (
              <div className="flex flex-col gap-2">
                <SegmentedControl<'native' | 'window'>
                  fullWidth
                  className="remote-viewer-choices"
                  height={72}
                  optionHeight={72}
                  optionClassName="flex-col rounded-xl px-2 text-13"
                  aria-label={t('remoteDesktop.viewer.resolution')}
                  disabled={displayDisabled}
                  value={resolutionMode === 'fixed' ? null : resolutionMode}
                  options={[
                    {
                      value: 'native',
                      label: (
                        <>
                          <Monitor size={22} />
                          {t('remoteDesktop.viewer.remoteNative')}
                        </>
                      ),
                    },
                    {
                      value: 'window',
                      label: (
                        <>
                          <Maximize2 size={22} />
                          {t('remoteDesktop.viewer.followWindow')}
                        </>
                      ),
                      title: t('remoteDesktop.viewer.windowResolutionHint'),
                    },
                  ]}
                  onValueChange={(value) => {
                    const owner = generation.current;
                    const change =
                      value === 'native'
                        ? controller.current?.restoreDisplay()
                        : controller.current?.followWindow();
                    void change?.catch(() => {
                      if (owner === generation.current && latestState.current?.ready)
                        setNotice(t('remoteDesktop.viewer.settingsFailed'));
                    });
                  }}
                />
                {display && (
                  <Button
                    ref={customTrigger}
                    variant="secondary"
                    tone="quiet"
                    size="lg"
                    className="remote-viewer-custom justify-start gap-2 rounded-lg px-2 text-13 font-normal text-[var(--text-primary)]"
                    disabled={displayDisabled}
                    aria-pressed={resolutionMode === 'fixed'}
                    aria-label={
                      resolutionMode === 'fixed'
                        ? t('remoteDesktop.viewer.fixedSize', {
                            width: display.width,
                            height: display.height,
                          })
                        : undefined
                    }
                    onClick={() => setSettings('resolution')}
                  >
                    <Scaling size={16} />
                    <span className="truncate">
                      {t('remoteDesktop.viewer.customResolution')}
                    </span>
                    {resolutionMode === 'fixed' && <Check size={15} />}
                    <ChevronRight size={15} className="ml-auto text-[var(--text-secondary)]" />
                  </Button>
                )}
                {state.displayChangeFailed && (
                  <span role="alert" className="text-12 text-[var(--error-fg)]">
                    {t('remoteDesktop.viewer.settingsFailed')}
                  </span>
                )}
              </div>
            )}
            {state?.caps?.windowDisplay && !state.window && !state.screen && (
              <div className="remote-viewer-panel-section">
                <label className="remote-viewer-toggle-row" htmlFor="viewer-follow-window">
                  <span>{t('remoteDesktop.followWindow')}</span>
                  <Switch
                    id="viewer-follow-window"
                    checked={state.followWindow !== false}
                    disabled={displayDisabled}
                    onCheckedChange={(enabled) => controller.current?.setFollowWindow(enabled)}
                  />
                </label>
                <Button
                  variant="secondary"
                  disabled={displayDisabled}
                  onClick={async () => {
                    const owner = generation.current;
                    setSettings(null);
                    const moved = await controller.current?.moveWindowHere();
                    if (owner === generation.current && !moved)
                      setNotice(t('remoteDesktop.moveWindowFailed'));
                  }}
                >
                  {t('remoteDesktop.moveWindowHere')}
                </Button>
              </div>
            )}
            {state?.caps?.videoSettings && (
              <div className="remote-viewer-panel-section">
                <FormField label={t('remoteDesktop.viewer.fps')} className="remote-viewer-field">
                  {() => (
                    <SegmentedControl
                      fullWidth
                      aria-label={t('remoteDesktop.viewer.fps')}
                      value={String(state.settings.fps) as '30' | '60'}
                      options={[
                        { value: '30', label: '30 fps' },
                        { value: '60', label: '60 fps' },
                      ]}
                      onValueChange={(value) =>
                        controller.current?.settings({ fps: Number(value) as 30 | 60 })
                      }
                    />
                  )}
                </FormField>
                <FormField
                  label={t('remoteDesktop.viewer.quality')}
                  labelAction={<SettingHelp text={t('remoteDesktop.viewer.qualityHint')} />}
                  className="remote-viewer-field"
                >
                  {() => (
                    <SegmentedControl
                      fullWidth
                      aria-label={t('remoteDesktop.viewer.quality')}
                      value={state.settings.quality}
                      options={REMOTE_DESKTOP_VIDEO_QUALITIES.map((value) => ({
                        value,
                        label: t(QUALITY_LABELS[value]),
                      }))}
                      onValueChange={(quality) => controller.current?.settings({ quality })}
                    />
                  )}
                </FormField>
              </div>
            )}
            {modesStatus === 'loading' && (
              <p role="status">{t('remoteDesktop.loadingDisplayModes')}</p>
            )}
            {modesStatus === 'failed' && (
              <div role="status">
                <p>{t('remoteDesktop.displayModesFailed')}</p>
                <Button variant="secondary" onClick={loadModes}>
                  {t('remoteDesktop.retry')}
                </Button>
              </div>
            )}
            {systemModes && modes.length > 0 && (
              <FormField
                label={t('remoteDesktop.viewer.resolution')}
                className="remote-viewer-field remote-viewer-field-wide"
              >
                {(control) => (
                  <ViewerSelect
                    {...control}
                    slot="panelResolution"
                    className="w-full"
                    label={t('remoteDesktop.viewer.resolution')}
                    disabled={!state?.controlling || state.controlPending}
                    value={modes.find((mode) => mode.current)?.id ?? ''}
                    options={modes.map((mode) => ({
                      value: mode.id,
                      label: [
                        `${mode.width} × ${mode.height}`,
                        mode.native && t('remoteDesktop.nativeResolution'),
                      ]
                        .filter(Boolean)
                        .join(' · '),
                    }))}
                    onValueChange={(value) => {
                      const mode = modes.find((item) => item.id === value);
                      if (!mode) return;
                      const request = modeRequest.current;
                      void controller.current
                        ?.resolution(mode)
                        .then(() => {
                          if (request === modeRequest.current) loadModes();
                        })
                        .catch(() => {
                          if (request === modeRequest.current && latestState.current?.ready)
                            setNotice(t('remoteDesktop.viewer.settingsFailed'));
                        });
                    }}
                    onSlotOpenChange={onSelectOpenChange}
                  />
                )}
              </FormField>
            )}

            {systemModes && modes.length > 0 && (
              <p>{t('remoteDesktop.viewer.resolutionHint')}</p>
            )}
            <div className="remote-viewer-panel-section">
              {state?.caps?.systemAudio && (
                <label className="remote-viewer-toggle-row" htmlFor="viewer-audio">
                  <span>{t('remoteDesktop.viewer.sound')}</span>
                  <Switch
                    id="viewer-audio"
                    checked={state.settings.audio}
                    disabled={!state.ready || state.closing}
                    onCheckedChange={(audio) => controller.current?.settings({ audio })}
                  />
                </label>
              )}
              {(state?.caps?.hostMute || state?.preferences.hostMute) && preference('hostMute')}
            </div>
            <div className="remote-viewer-panel-section">
              <FormField
                label={t('remoteDesktop.viewer.connectionRoute')}
                labelAction={<SettingHelp text={t('remoteDesktop.viewer.connectionRouteHint')} />}
                hint={
                  state?.preferences.connectionRoute === 'relay' && state.turnAvailable === false
                    ? t('remoteDesktop.viewer.connectionRouteRelayUnavailable')
                    : undefined
                }
                className="remote-viewer-field"
              >
                {() => (
                  <SegmentedControl
                    fullWidth
                    aria-label={t('remoteDesktop.viewer.connectionRoute')}
                    disabled={!state?.ready || state.closing}
                    value={state?.preferences.connectionRoute ?? 'auto'}
                    options={REMOTE_DESKTOP_CONNECTION_ROUTES.map((value) => ({
                      value,
                      label: t(ROUTE_LABELS[value]),
                    }))}
                    onValueChange={(route) => controller.current?.connectionRoute(route)}
                  />
                )}
              </FormField>
              <label className="remote-viewer-toggle-row" htmlFor="viewer-show-connection-info">
                <span>{t('remoteDesktop.viewer.showConnectionInfo')}</span>
                <Switch
                  id="viewer-show-connection-info"
                  checked={showConnectionInfo}
                  onCheckedChange={changeShowConnectionInfo}
                />
              </label>
              {network}
            </div>
          </ViewerPanel>
          {showClipboardPanel && (
            <ViewerPanel
              label={t('remoteDesktop.viewer.clipboardPanel')}
              icon={<Clipboard size={16} />}
              open={settings === 'clipboard'}
              restoreFocus={() => activePanel.current === null}
              onOpenChange={(open) => openPanel('clipboard', open)}
            >
              {state && (
                <>
                  {(handoffView || state.caps?.clipboardText || state.caps?.clipboardContent) && (
                    <div className="flex gap-2">
                      {(handoffView ? (['paste'] as const) : (['copy', 'paste'] as const)).map(
                        (action) => (
                          <Button
                            key={action}
                            variant="secondary"
                            disabled={!state.controlling || state.closing}
                            onClick={() => {
                              const attempt = ++clipboardAttempt.current;
                              setNotice(null);
                              void controller.current?.clipboard(action).catch((error) => {
                                if (
                                  attempt === clipboardAttempt.current &&
                                  !(error instanceof Error && error.message === 'DESKTOP_STOPPED')
                                )
                                  setNotice(t(clipboardFailureKey(error, action)));
                              });
                            }}
                          >
                            {t(`remoteDesktop.${action}`)}
                          </Button>
                        ),
                      )}
                    </div>
                  )}
                  {state.safety.clipboardProgress !== null && (
                    <progress
                      aria-label={t('remoteDesktop.clipboardSync')}
                      max={1}
                      value={state.safety.clipboardProgress}
                    />
                  )}
                </>
              )}
            </ViewerPanel>
          )}
          <ViewerPanel
            label={t('remoteDesktop.viewer.securityPanel')}
            icon={<Shield size={16} />}
            open={settings === 'security'}
            restoreFocus={() => activePanel.current === null}
            onOpenChange={(open) => openPanel('security', open)}
          >
            {preference('privacyScreen')}
            {preference('lockOnExit')}
            {!state?.caps?.hostIdle && (
              <FormField
                label={t('remoteDesktop.idleLock')}
                className="remote-viewer-field"
                hint={
                  state?.caps && !state.caps.idleLock
                    ? t('remoteDesktop.settingUnsupported')
                    : undefined
                }
              >
                {(field) => (
                  <ViewerSelect
                    {...field}
                    slot="panelIdleLock"
                    label={t('remoteDesktop.idleLock')}
                    value={String(
                      state?.preferences.idleTimeoutMinutes ?? REMOTE_DESKTOP_DEFAULT_IDLE_MINUTES,
                    )}
                    disabled={!state?.ready || state.closing || !state.caps?.idleLock}
                    options={REMOTE_DESKTOP_IDLE_MINUTES.map((minutes) => ({
                      value: String(minutes),
                      label:
                        minutes === 0
                          ? t('remoteDesktop.idleNever')
                          : t('remoteDesktop.idleMinutes', { count: minutes }),
                    }))}
                    onValueChange={(value) =>
                      void controller.current?.preference({ idleTimeoutMinutes: Number(value) })
                    }
                    onSlotOpenChange={onSelectOpenChange}
                  />
                )}
              </FormField>
            )}
            <div className="remote-viewer-panel-section">
              {state && (
                <>
                  {isMac && state.caps?.platform === 'darwin' && (
                    <div className="flex flex-col gap-2">
                      <label className="remote-viewer-toggle-row" htmlFor="viewer-autoUnlock">
                        <span>{t('remoteDesktop.autoUnlock')}</span>
                        {state.credential && (
                          <Switch
                            id="viewer-autoUnlock"
                            checked={state.credential.autoUnlock}
                            disabled={!state.ready || state.closing || state.credentialBusy}
                            onCheckedChange={(enabled) =>
                              void controller.current?.credential(enabled ? 'enable' : 'disable')
                            }
                          />
                        )}
                      </label>
                      <p>{t('remoteDesktop.autoUnlockHint')}</p>
                      {state.credential?.autoUnlock && (
                        <label className="remote-viewer-toggle-row" htmlFor="viewer-biometric">
                          <span>{t('remoteDesktop.biometricVerification')}</span>
                          <Switch
                            id="viewer-biometric"
                            checked={state.credential.biometricVerification}
                            disabled={
                              !state.ready ||
                              state.closing ||
                              state.credentialBusy ||
                              (!state.credential.biometricAvailable &&
                                !state.credential.biometricVerification)
                            }
                            onCheckedChange={(enabled) =>
                              void controller.current?.credential('biometric', enabled)
                            }
                          />
                        </label>
                      )}
                      <p>{t('remoteDesktop.autoUnlockStorageHint')}</p>
                      {!state.credential && state.credentialBusy && (
                        <p role="status">{t('remoteDesktop.loadingSettings')}</p>
                      )}
                      {state.credentialNotice && (
                        <div role="alert">
                          <p>{t(`remoteDesktop.${state.credentialNotice}`)}</p>
                          <Button
                            variant="secondary"
                            onClick={() => controller.current?.retryCredential()}
                          >
                            {t('remoteDesktop.retry')}
                          </Button>
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          </ViewerPanel>
        </div>}
        {!isMac && <WindowControls onClose={requestClose} />}
      </header>
      <div ref={root} className="remote-viewer-content">
        <div id="stage" tabIndex={0} aria-label={t('remoteDesktop.title')}>
          <div id="bg" aria-hidden="true">
            <canvas id="bg-canvas" />
          </div>
          <img id="image" alt="" />
          <video id="video" autoPlay muted playsInline />
          <div id="cursor">
            <img id="cursor-image" alt="" />
          </div>
        </div>
        <textarea
          id="keyboard-input"
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          aria-label={t('remoteDesktop.viewer.inputHint')}
        />
        <div id="mouse-buttons" hidden>
          <Button variant="secondary" id="mouse-left" />
          <Button variant="secondary" id="mouse-right" />
          <Button variant="secondary" id="mouse-wheel">
            <span id="mouse-wheel-grip" />
          </Button>
        </div>
        {!state?.closing &&
          (!state?.ready ||
            !state.controlling ||
            state.error ||
            state.status === 'reconnecting') && (
            <div className="remote-viewer-connection" data-privacy-failed={privacyFailed || undefined} role="status">
              {stopped && state.error !== 'disconnected' && (
                <span>{t('remoteDesktop.disconnected')}</span>
              )}
              <span>
                {state?.error
                  ? t(
                      state.error === 'connectionBusy' && state.caps?.connectionTakeover
                        ? 'remoteDesktop.connectionBusyTakeover'
                        : privacyStartUnsupported
                          ? 'remoteDesktop.privacyStartUnsupported'
                          : `remoteDesktop.${state.error}`,
                    )
                  : t(
                      state?.controlPending && state.status !== 'reconnecting'
                        ? 'remoteDesktop.viewer.controlPending'
                        : connectionLabel,
                    )}
              </span>
              {privacyFailed && (
                <span className="remote-viewer-connection-hint">
                  {t('remoteDesktop.privacyConnectWithoutHint')}
                </span>
              )}
              {stopped && state.error === 'disconnected' && (
                <span>{t('settings.devices.toast.remoteSessionEnded')}</span>
              )}
              {state?.error && !stopped && (
                <Button
                  variant="secondary"
                  className={action}
                  onClick={() => controller.current?.retry()}
                >
                  {t(
                    state.error === 'connectionBusy' && state.caps?.connectionTakeover
                      ? 'remoteDesktop.takeoverConnection'
                      : 'remoteDesktop.connect',
                  )}
                </Button>
              )}
              {privacyFailed && (
                <Button
                  variant="secondary"
                  className={action}
                  onClick={() => void controller.current?.preference({ privacyScreen: false })}
                >
                  {t('remoteDesktop.connectWithoutPrivacy')}
                </Button>
              )}
              {!stopped && state?.error === 'permissionHint' && (
                <Button
                  variant="secondary"
                  className={action}
                  onClick={() => {
                    void controller.current
                      ?.permissionGuide()
                      .then(() => setNotice(t('remoteDesktop.permissionGuideOpened')))
                      .catch(() => setNotice(t('remoteDesktop.permissionActionFailed')));
                    setSettings('security');
                  }}
                >
                  {t('remoteDesktop.openGuideOnComputer')}
                </Button>
              )}
            </div>
          )}
        {showConnectionInfo && network && (
          <div className="remote-viewer-network-overlay">{network}</div>
        )}
        {state?.ready && !state.closing && (
          <RemoteDesktopAiActionBar
            ready={state.ready}
            closing={state.closing}
            sensitiveHandoffActive={Boolean(state.target?.handoff)}
            frameCaptureSupported={!state.screen && !state.target?.screen}
            onSendFrameToTask={async () => {
              if (state.screen || state.target?.screen) return;
              if (state.target?.handoff) {
                toast.info(t('remoteDesktop.aiBar.captureBlockedSensitive'));
                return;
              }
              const originGen = generation.current;
              const originBindingGen = sessionBindingGen.current;
              try {
                await api.sendFrameToTask?.(originGen, {
                  sessionBindingGen: originBindingGen,
                  ...(state.displayId ? { displayId: state.displayId } : {}),
                });
                if (
                  generation.current === originGen &&
                  sessionBindingGen.current === originBindingGen
                ) {
                  toast.success(t('remoteDesktop.aiBar.frameSent'));
                }
              } catch (error) {
                if (
                  generation.current !== originGen ||
                  sessionBindingGen.current !== originBindingGen
                ) {
                  return;
                }
                const parsed = extractIpcError(error);
                if (parsed?.message === 'HANDOFF_SENSITIVE_BLOCKED') {
                  toast.info(t('remoteDesktop.aiBar.captureBlockedSensitive'));
                } else {
                  toast.error(t('remoteDesktop.aiBar.captureFailed'));
                }
              }
            }}
            onHandBackToAgent={async () => {
              const originGen = generation.current;
              const originBindingGen = sessionBindingGen.current;
              try {
                await api.handBackToAgent?.(originGen, originBindingGen);
                if (
                  generation.current === originGen &&
                  sessionBindingGen.current === originBindingGen
                ) {
                  toast.success(t('remoteDesktop.aiBar.handBackSent'));
                }
              } catch {
                if (
                  generation.current === originGen &&
                  sessionBindingGen.current === originBindingGen
                ) {
                  toast.error(t('remoteDesktop.aiBar.handBackFailed'));
                }
              }
            }}
          />
        )}
        <span className="sr-only" role="status">
          {state?.safety.privacyActive ? t('remoteDesktop.privacyActive') : ''}
        </span>
        {windowTarget && state?.controlling && !notice && !persistentSafetyNotice && (
          <div className="remote-viewer-feedback" role="status">
            <Button variant="secondary" onClick={() => controller.current?.selectDisplay(windowTarget.id)}>
              {t('remoteDesktop.windowOnDisplay', { display: windowTarget.name })}
            </Button>
          </div>
        )}
        {!stopped && (notice || persistentSafetyNotice) && (
          <div className="remote-viewer-feedback" role="status">
            <span>{notice ?? t(`remoteDesktop.${persistentSafetyNotice}`)}</span>
            {!notice && persistentSafetyNotice && (
              <Button
                variant="secondary"
                onClick={() => void controller.current?.refreshSafety(true)}
              >
                {t('remoteDesktop.retry')}
              </Button>
            )}
            {notice && (
              <ViewerTool
                label={t('remoteDesktop.closePermissionGuide')}
                onClick={() => setNotice(null)}
              >
                <X size={14} />
              </ViewerTool>
            )}
          </div>
        )}
      </div>
      <ToastContainer />
      <ConfirmDialog
        open={!stopped && closeGeneration !== null}
        onOpenChange={(open) => {
          if (!open) setCloseGeneration(null);
        }}
        title={t('remoteDesktop.viewer.confirmDisconnect')}
        description={
          t('remoteDesktop.viewer.confirmDisconnectHint') +
          (state?.preferences.lockOnExit && state.caps?.lockOnExit
            ? ` ${t(exitHintKey)}`
            : '')
        }
        confirmText={t('remoteDesktop.disconnect')}
        onConfirm={() => {
          if (closeGeneration === null || closeGeneration !== generation.current) return;
          void controller.current?.close().catch(() => {
            if (closeGeneration !== generation.current) return;
            setNotice(
              t(
                state?.preferences.lockOnExit && state.caps?.lockOnExit
                  ? 'remoteDesktop.lockOnExitFailed'
                  : 'remoteDesktop.viewer.disconnectFailed',
              ),
            );
            setSettings('security');
          });
        }}
      />
    </div>
  );
}

const WorkspaceLeftIcon = createLucideIcon('RemoteDesktopWorkspaceLeft', [
  ['rect', { x: '3', y: '3', width: '18', height: '14', rx: '2', key: 'screen' }],
  ['path', { d: 'M12 17v4M8 21h8M15 10H9m3-3-3 3 3 3', key: 'direction' }],
]);

const WorkspaceRightIcon = createLucideIcon('RemoteDesktopWorkspaceRight', [
  ['rect', { x: '3', y: '3', width: '18', height: '14', rx: '2', key: 'screen' }],
  ['path', { d: 'M12 17v4M8 21h8M9 10h6m-3-3 3 3-3 3', key: 'direction' }],
]);

const OmarchyMenuIcon = createLucideIcon('RemoteDesktopOmarchyMenu', [
  [
    'path',
    {
      d: 'm1200 1200h-480v-80h400v-1040h-479.996v160h-400v720h720v-720h-80v-80h159.996v880h-400v160h-640v-1200h1200zm-1120-80h480v-80h-400l.004-400h-80.004zm0-560h80.004v-400h400v-80h-480.004z',
      transform: 'scale(0.02)',
      fill: 'currentColor',
      fillRule: 'evenodd',
      clipRule: 'evenodd',
      stroke: 'none',
      key: 'official-mark',
    },
  ],
]);

const AllWindowsIcon = createLucideIcon('RemoteDesktopAllWindows', [
  ['path', { d: 'M4 16a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v1', key: 'rear' }],
  ['rect', { x: '7', y: '8', width: '15', height: '13', rx: '2', key: 'front' }],
  ['path', { d: 'M7 12h15', key: 'titlebar' }],
]);

const ShowDesktopIcon = createLucideIcon('RemoteDesktopShowDesktop', [
  ['rect', { x: '2', y: '3', width: '20', height: '14', rx: '2', key: 'screen' }],
  ['path', { d: 'M8 13h8', key: 'dock' }],
  ['path', { d: 'M12 17v4M8 21h8', key: 'stand' }],
]);

function ZoomModeIcon({ actual = false }: { actual?: boolean }) {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-ink-icon=""
    >
      <circle cx="11" cy="11" r="8" />
      <path d="m21 21-4.3-4.3" />
      {actual ? (
        <path d="m9 9 2-2v8m-2 0h4" />
      ) : (
        <path
          fill="currentColor"
          stroke="none"
          d="M11 5.5 8.5 8.5h5ZM16.5 11l-3-2.5v5ZM11 16.5l2.5-3h-5ZM5.5 11l3 2.5v-5Z"
        />
      )}
    </svg>
  );
}

function ViewerTool({
  label,
  children,
  onClick,
  disabled,
  pressed,
}: {
  label: string;
  children: ReactNode;
  onClick(): void;
  disabled?: boolean;
  pressed?: boolean;
}) {
  return (
    <Tip text={label} side="bottom">
      <Button
        variant="secondary"
        tone="quiet"
        className="remote-viewer-tool"
        aria-label={label}
        aria-pressed={pressed}
        disabled={disabled}
        onClick={onClick}
      >
        {children}
      </Button>
    </Tip>
  );
}

function SettingHelp({ text }: { text: string }) {
  return (
    <Tip text={text}>
      <Button
        variant="secondary"
        tone="quiet"
        size="xs"
        className="w-6 shrink-0 px-0 text-[var(--text-secondary)]"
        aria-label={text}
      >
        <Info size={14} />
      </Button>
    </Tip>
  );
}

function ViewerSelect({
  slot,
  onSlotOpenChange,
  ...props
}: Omit<SelectProps, 'onOpenChange'> & {
  slot: ViewerSelectSlot;
  onSlotOpenChange(slot: ViewerSelectSlot, open: boolean): void;
}) {
  useLayoutEffect(() => () => onSlotOpenChange(slot, false), [onSlotOpenChange, slot]);
  return <Select {...props} onOpenChange={(open) => onSlotOpenChange(slot, open)} />;
}

function ViewerPanel({
  label,
  icon,
  open,
  restoreFocus,
  onOpenChange,
  className = 'rounded-xl shadow-none',
  detail,
  children,
}: {
  label: string;
  icon: ReactNode;
  open: boolean;
  restoreFocus(): boolean;
  onOpenChange(open: boolean): void;
  className?: string;
  detail?: { label: string; back(): void; body: ReactNode };
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const content = useRef<HTMLDivElement>(null);
  const isDetail = !!detail;
  useLayoutEffect(() => {
    if (isDetail) content.current?.focus();
  }, [isDetail]);
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <Tip text={label} side="bottom">
          <Button
            variant="secondary"
            tone="quiet"
            className="remote-viewer-tool"
            aria-label={label}
            aria-pressed={open}
          >
            {icon}
          </Button>
        </Tip>
      </PopoverTrigger>
      <PopoverContent
        ref={content}
        align="end"
        sideOffset={10}
        collisionPadding={12}
        aria-label={label}
        className={`remote-viewer-popover ${className}`}
        onEscapeKeyDown={(event) => {
          if (detail) {
            event.preventDefault();
            detail.back();
          }
        }}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          content.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          if (!restoreFocus()) event.preventDefault();
        }}
      >
        <div className="remote-viewer-panel-heading">
          {detail && (
            <ViewerTool label={t('remoteDesktop.back')} onClick={detail.back}>
              <ChevronLeft size={18} />
            </ViewerTool>
          )}
          <strong className="min-w-0 flex-1">{detail?.label ?? label}</strong>
          <ViewerTool
            label={t('remoteDesktop.closePermissionGuide')}
            onClick={() => onOpenChange(false)}
          >
            <X size={16} />
          </ViewerTool>
        </div>
        {detail?.body ?? children}
      </PopoverContent>
    </Popover>
  );
}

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
  ArrowDownLeft,
  ArrowUpRight,
  SlidersHorizontal,
  Check,
  ChevronLeft,
  ChevronRight,
  Columns2,
  ExternalLink,
  Info,
  Plus,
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
  supportsRemoteDesktopPrivacyStart,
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
import { RemoteDesktopSplitPane } from './RemoteDesktopSplitPane';
import { supportsWindowDisplay } from './displayChoices';

const TOOLBAR_REVEAL_EDGE = 8;
const TOOLBAR_HIDE_MARGIN = 16;
const MAC_FULLSCREEN_TITLEBAR = 32;
const TAB_TEAR_OFF_THRESHOLD_PX = 28;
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
    'displays' | 'display' | 'resolution' | 'clipboard' | 'security' | null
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
  const [splitDisplayId, setSplitDisplayId] = useState<string | null>(null);
  const [splitRatio, setSplitRatio] = useState(50);
  const [focusedPane, setFocusedPane] = useState<'primary' | 'split'>('primary');
  const [dragGhost, setDragGhost] = useState<{
    displayId: string;
    label: string;
    x: number;
    y: number;
  } | null>(null);
  const workspaceRef = useRef<HTMLDivElement>(null);
  const suppressTabClickRef = useRef<string | null>(null);
  const generation = useRef(-1);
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
  const fileNotice = state?.fileNotice;
  useEffect(() => {
    if (fileNotice) toast.info(t(`remoteDesktop.viewer.${fileNotice.key}`), { duration: 4000 });
  }, [fileNotice, t]);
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
  const siblingDisplays = new Set(state?.siblingDisplays ?? []);
  const hasSiblingWindows = siblingDisplays.size > 0;
  const windowDisplay = desktop && !hasSiblingWindows && supportsWindowDisplay(state?.caps);
  const systemModes =
    desktop && !windowDisplay && state?.caps?.displayModes && state.caps.resolutionRestore;
  const sourceDisplay = state?.caps?.displays.find((item) => item.id === state.displayId);
  const display = state?.fittedDisplay ?? sourceDisplay;
  const multipleDisplays =
    !state?.target?.handoff && !state?.target?.screen && (state?.caps?.displays.length ?? 0) > 1;
  const canMultiDisplay =
    desktop && multipleDisplays && state?.caps?.multiDisplay === true && Boolean(api.openDisplay);
  const namedDisplays =
    state?.caps?.displays.map((item, index) => ({
      id: item.id,
      label: item.name?.trim() || t('remoteDesktop.displayNumber', { number: index + 1 }),
    })) ?? [];
  const currentDisplayLabel = namedDisplays.find((item) => item.id === state?.displayId)?.label;
  const otherDisplays = namedDisplays.filter((item) => item.id !== state?.displayId);
  const unopenedDisplays = otherDisplays.filter((item) => !siblingDisplays.has(item.id));
  const displayOptions = namedDisplays.map((item) => ({
    value: item.id,
    label: siblingDisplays.has(item.id)
      ? `${item.label} · ${t('remoteDesktop.viewer.displayWindowOpen')}`
      : item.label,
  }));
  const selectDisplay = (value: string) => {
    if (value === state?.displayId) return;
    setModes([]);
    setSettings(null);
    controller.current?.selectDisplay(value);
  };
  const openDisplayWindow = (
    displayId: string,
    position?: { screenX: number; screenY: number },
  ) => {
    const owner = generation.current;
    setSettings(null);
    if (splitDisplayId === displayId) {
      setSplitDisplayId(null);
      setFocusedPane('primary');
    }
    void controller.current?.openDisplay(displayId, position).catch(() => {
      if (owner === generation.current) setNotice(t('remoteDesktop.viewer.openDisplayFailed'));
    });
  };
  const mergeDisplayWindow = (displayId: string, activate = true) => {
    const owner = generation.current;
    setSettings(null);
    void controller.current?.mergeDisplay(displayId, activate).catch(() => {
      if (owner === generation.current) setNotice(t('remoteDesktop.viewer.openDisplayFailed'));
    });
  };
  const mergeAllDisplayWindows = () => {
    const owner = generation.current;
    setSettings(null);
    void controller.current?.mergeAllDisplays().catch(() => {
      if (owner === generation.current) setNotice(t('remoteDesktop.viewer.openDisplayFailed'));
    });
  };
  const openAllDisplayWindows = () => {
    const owner = generation.current;
    setSettings(null);
    if (splitDisplayId) {
      setSplitDisplayId(null);
      setFocusedPane('primary');
    }
    for (const item of unopenedDisplays) {
      void controller.current?.openDisplay(item.id).catch(() => {
        if (owner === generation.current) setNotice(t('remoteDesktop.viewer.openDisplayFailed'));
      });
    }
  };
  const splitDisplay =
    canMultiDisplay &&
    splitDisplayId &&
    splitDisplayId !== state?.displayId &&
    !siblingDisplays.has(splitDisplayId)
      ? (state?.caps?.displays.find((item) => item.id === splitDisplayId) ?? null)
      : null;
  const splitDisplayLabel = splitDisplay
    ? (namedDisplays.find((item) => item.id === splitDisplay.id)?.label ?? splitDisplay.id)
    : null;
  const openSplitFor = async (targetDisplayId: string) => {
    if (!canMultiDisplay || !state?.ready || state.closing || targetDisplayId === state.displayId)
      return;
    setSettings(null);
    if (siblingDisplays.has(targetDisplayId)) {
      const owner = generation.current;
      try {
        await controller.current?.mergeDisplay(targetDisplayId, false);
      } catch {
        if (owner === generation.current) setNotice(t('remoteDesktop.viewer.openDisplayFailed'));
        return;
      }
    }
    setSplitDisplayId(targetDisplayId);
    setFocusedPane('split');
  };
  const toggleSplitView = () => {
    if (splitDisplay) {
      setSplitDisplayId(null);
      setFocusedPane('primary');
      return;
    }
    const candidate = unopenedDisplays[0] ?? otherDisplays[0];
    if (!candidate) return;
    void openSplitFor(candidate.id);
  };
  const startSplitResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !workspaceRef.current) return;
    event.preventDefault();
    const box = workspaceRef.current.getBoundingClientRect();
    if (box.width <= 0) return;
    const onMove = (moveEvent: PointerEvent) => {
      const pct = ((moveEvent.clientX - box.left) / box.width) * 100;
      setSplitRatio(Math.max(28, Math.min(72, pct)));
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };
  const startTabTearOff = (
    event: React.PointerEvent<HTMLElement>,
    displayId: string,
    label: string,
  ) => {
    if (
      event.button !== 0 ||
      !canMultiDisplay ||
      !state?.ready ||
      state.closing ||
      displayId === state.displayId ||
      siblingDisplays.has(displayId)
    )
      return;
    if ((event.target as HTMLElement | null)?.closest('.remote-viewer-tab-action')) return;
    const startY = event.clientY;
    let tornOff = false;
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKey);
    };
    const onMove = (moveEvent: PointerEvent) => {
      if (
        !tornOff &&
        (Math.abs(moveEvent.clientY - startY) > TAB_TEAR_OFF_THRESHOLD_PX ||
          moveEvent.clientY > 64 ||
          moveEvent.clientY < -8)
      ) {
        tornOff = true;
      }
      if (tornOff) {
        setDragGhost({
          displayId,
          label,
          x: moveEvent.clientX,
          y: moveEvent.clientY,
        });
      }
    };
    const onCancel = () => {
      cleanup();
      setDragGhost(null);
    };
    const onKey = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key === 'Escape') onCancel();
    };
    const onUp = (upEvent: PointerEvent) => {
      cleanup();
      setDragGhost(null);
      if (!tornOff) return;
      suppressTabClickRef.current = displayId;
      queueMicrotask(() => {
        if (suppressTabClickRef.current === displayId) suppressTabClickRef.current = null;
      });
      openDisplayWindow(displayId, { screenX: upEvent.screenX, screenY: upEvent.screenY });
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKey);
  };
  useEffect(() => {
    if (stopped || !canMultiDisplay) {
      setSplitDisplayId(null);
      setFocusedPane('primary');
    } else if (splitDisplayId && (splitDisplayId === state?.displayId || siblingDisplays.has(splitDisplayId))) {
      setSplitDisplayId(null);
      setFocusedPane('primary');
    }
  }, [stopped, canMultiDisplay, splitDisplayId, state?.displayId, state?.siblingDisplays]);
  useEffect(() => {
    if (!multipleDisplays || !state?.ready || state.closing) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const modifier = isMac ? event.metaKey && !event.ctrlKey && !event.altKey : event.altKey && !event.metaKey && !event.ctrlKey;
      if (!modifier || event.shiftKey) return;
      const match = /^Digit([1-9])$/.exec(event.code);
      if (!match) return;
      const index = Number(match[1]) - 1;
      const target = namedDisplays[index];
      if (!target) return;
      event.preventDefault();
      if (target.id === splitDisplayId) {
        setFocusedPane('split');
        controller.current?.releaseInput();
        return;
      }
      if (target.id === state.displayId) {
        setFocusedPane('primary');
        return;
      }
      selectDisplay(target.id);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [multipleDisplays, isMac, namedDisplays, splitDisplayId, state?.ready, state?.closing, state?.displayId]);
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
  const openPanel = (panel: 'displays' | 'display' | 'clipboard' | 'security', open: boolean) => {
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
  const windowsPrivacy = state?.caps?.platform === 'win32';
  const privacyStartUnavailable = windowsPrivacy && !supportsRemoteDesktopPrivacyStart(state.caps);
  const privacyActiveKey = windowsPrivacy ? 'remoteDesktop.windowsPrivacyActive' : 'remoteDesktop.privacyActive';
  const privacyHintKey = windowsPrivacy ? 'remoteDesktop.windowsPrivacyScreenHint' : 'remoteDesktop.privacyScreenHint';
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
              ((!state.caps?.[key] || (key === 'privacyScreen' && privacyStartUnavailable)) &&
                !state.preferences[key]) ||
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
                : key === 'privacyScreen'
                  ? state.safety.privacyActive ? privacyActiveKey : privacyHintKey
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
        if (settings && workspaceRef.current?.contains(event.target as Node)) {
          event.preventDefault();
          event.stopPropagation();
          setSettings(null);
        }
      }}
    >
      <header
        ref={toolbar}
        className="remote-viewer-toolbar"
        data-multi-display={(!stopped && multipleDisplays) || undefined}
        data-revealed={toolbarRevealed || undefined}
        data-settings-open={!!settings || undefined}
        data-select-open={selectOpen || undefined}
        style={
          {
            paddingLeft: isMac && !isFullscreen ? 78 : 12,
            '--remote-viewer-system-inset': `${systemInset}px`,
          } as CSSProperties
        }
      >
        <div className="remote-viewer-host">
          <span
            className={`remote-viewer-host-dot${state?.ready && state.controlling ? ' remote-viewer-host-dot-live' : ''}`}
            aria-hidden="true"
          />
          <div className="remote-viewer-heading">
            <span className="remote-viewer-title">
              {state?.target?.name ?? t('remoteDesktop.title')}
              {!multipleDisplays && hasSiblingWindows && currentDisplayLabel && (
                <>
                  <span aria-hidden="true"> · </span>
                  {currentDisplayLabel}
                </>
              )}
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
                      state.preferences.lockOnExit &&
                        state.caps?.lockOnExit &&
                        !coversOnExit &&
                        !hasSiblingWindows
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
        </div>
        {!stopped && multipleDisplays && (
          <>
            <span className="remote-viewer-header-divider" aria-hidden="true" />
            <div
              className="remote-viewer-tabs"
              role="tablist"
              aria-label={t('remoteDesktop.display')}
            >
              {namedDisplays.map((item) => {
                const isPrimary = item.id === state?.displayId;
                const isSplit = item.id === splitDisplay?.id;
                const isDetached = !isPrimary && !isSplit && siblingDisplays.has(item.id);
                const canDragTab =
                  canMultiDisplay &&
                  Boolean(state?.ready) &&
                  !state?.closing &&
                  !isPrimary &&
                  !isDetached;
                return (
                  <div
                    key={item.id}
                    className="remote-viewer-tab"
                    data-active={isPrimary || undefined}
                    data-split={isSplit || undefined}
                    data-detached={isDetached || undefined}
                    data-draggable={canDragTab || undefined}
                    onPointerDown={(event) => startTabTearOff(event, item.id, item.label)}
                  >
                    <button
                      type="button"
                      role="tab"
                      className="remote-viewer-tab-main"
                      aria-selected={isPrimary || isSplit}
                      disabled={state?.controlPending}
                      title={item.label}
                      onClick={() => {
                        if (suppressTabClickRef.current === item.id) return;
                        if (isPrimary) {
                          setFocusedPane('primary');
                          return;
                        }
                        if (isSplit) {
                          setFocusedPane('split');
                          controller.current?.releaseInput();
                          return;
                        }
                        selectDisplay(item.id);
                      }}
                    >
                      {isDetached ? (
                        <ExternalLink size={13} className="remote-viewer-tab-icon-detached" aria-hidden="true" />
                      ) : (
                        <Monitor size={13} className="remote-viewer-tab-icon" aria-hidden="true" />
                      )}
                      <span className="remote-viewer-tab-label">{item.label}</span>
                      {isSplit && <span className="remote-viewer-tab-split-dot" aria-hidden="true" />}
                    </button>
                    {canMultiDisplay && !isPrimary && !isDetached && !isSplit && (
                      <div className="remote-viewer-tab-actions">
                        <Tip
                          text={t('remoteDesktop.viewer.detachDisplayWindow', { display: item.label })}
                          side="bottom"
                        >
                          <button
                            type="button"
                            className="remote-viewer-tab-action"
                            aria-label={t('remoteDesktop.viewer.detachDisplayWindow', {
                              display: item.label,
                            })}
                            disabled={!state?.ready || state.closing}
                            onClick={(event) => {
                              event.stopPropagation();
                              openDisplayWindow(item.id);
                            }}
                          >
                            <ArrowUpRight size={12} />
                          </button>
                        </Tip>
                      </div>
                    )}
                    {canMultiDisplay && isSplit && (
                      <div className="remote-viewer-tab-actions remote-viewer-tab-actions-visible">
                        <Tip
                          text={t('remoteDesktop.viewer.detachDisplayWindow', {
                            display: item.label,
                          })}
                          side="bottom"
                        >
                          <button
                            type="button"
                            className="remote-viewer-tab-action"
                            aria-label={t('remoteDesktop.viewer.detachDisplayWindow', {
                              display: item.label,
                            })}
                            disabled={!state?.ready || state.closing}
                            onClick={(event) => {
                              event.stopPropagation();
                              openDisplayWindow(item.id);
                            }}
                          >
                            <ArrowUpRight size={12} />
                          </button>
                        </Tip>
                        <Tip text={t('remoteDesktop.viewer.exitSplitView')} side="bottom">
                          <button
                            type="button"
                            className="remote-viewer-tab-action"
                            aria-label={t('remoteDesktop.viewer.exitSplitView')}
                            onClick={(event) => {
                              event.stopPropagation();
                              setSplitDisplayId(null);
                              setFocusedPane('primary');
                            }}
                          >
                            <X size={12} />
                          </button>
                        </Tip>
                      </div>
                    )}
                    {canMultiDisplay && isDetached && Boolean(api.mergeDisplay) && (
                      <div className="remote-viewer-tab-actions remote-viewer-tab-actions-visible">
                        <Tip
                          text={t('remoteDesktop.viewer.mergeDisplayWindow', { display: item.label })}
                          side="bottom"
                        >
                          <button
                            type="button"
                            className="remote-viewer-tab-action"
                            aria-label={t('remoteDesktop.viewer.mergeDisplayWindow', {
                              display: item.label,
                            })}
                            disabled={!state?.ready || state.closing}
                            onClick={(event) => {
                              event.stopPropagation();
                              mergeDisplayWindow(item.id, true);
                            }}
                          >
                            <ArrowDownLeft size={12} />
                          </button>
                        </Tip>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            {canMultiDisplay && (
              <div className="remote-viewer-tab-add">
                <ViewerPanel
                  label={t('remoteDesktop.viewer.multiDisplayWindows')}
                  icon={<Plus size={15} />}
                  className="remote-viewer-displays-popover rounded-xl shadow-none"
                  open={settings === 'displays'}
                  pressed={hasSiblingWindows}
                  disabled={!state?.ready || state.closing}
                  restoreFocus={() => activePanel.current === null}
                  onOpenChange={(open) => openPanel('displays', open)}
                >
                  <div className="remote-viewer-display-list">
                    {namedDisplays.map((item) => {
                      const isCurrent = item.id === state?.displayId;
                      const isSplit = item.id === splitDisplay?.id;
                      const isOpen = siblingDisplays.has(item.id);
                      if (isCurrent) {
                        return (
                          <div
                            key={item.id}
                            className="remote-viewer-display-row remote-viewer-display-row-current"
                          >
                            <span className="remote-viewer-display-row-name">
                              <Check size={14} />
                              <span className="truncate">{item.label}</span>
                            </span>
                            <span className="remote-viewer-display-row-status">
                              {t('remoteDesktop.viewer.currentDisplay')}
                            </span>
                          </div>
                        );
                      }
                      return (
                        <div key={item.id} className="remote-viewer-display-entry">
                          <Button
                            variant="secondary"
                            tone="quiet"
                            className="remote-viewer-display-row flex-1 justify-between px-2 text-13 font-normal"
                            disabled={!state?.ready || state.closing}
                            onClick={() => openDisplayWindow(item.id)}
                          >
                            <span className="remote-viewer-display-row-name">
                              <Monitor size={14} />
                              <span className="truncate">{item.label}</span>
                            </span>
                            <span className="remote-viewer-display-row-status">
                              {t(
                                isSplit
                                  ? 'remoteDesktop.viewer.splitPaneActive'
                                  : isOpen
                                    ? 'remoteDesktop.viewer.displayWindowOpen'
                                    : 'remoteDesktop.viewer.openInNewWindow',
                              )}
                            </span>
                          </Button>
                          {isOpen && Boolean(api.mergeDisplay) && (
                            <Button
                              variant="secondary"
                              tone="quiet"
                              size="xs"
                              className="shrink-0 px-2 text-12"
                              disabled={!state?.ready || state.closing}
                              onClick={() => mergeDisplayWindow(item.id, true)}
                            >
                              {t('remoteDesktop.viewer.mergeIntoWindow')}
                            </Button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                  <div className="remote-viewer-display-footer">
                    <Button
                      variant="secondary"
                      disabled={!state?.ready || state.closing}
                      onClick={toggleSplitView}
                    >
                      <Columns2 size={14} />
                      {t(
                        splitDisplay
                          ? 'remoteDesktop.viewer.exitSplitView'
                          : 'remoteDesktop.viewer.splitInWindow',
                      )}
                    </Button>
                    {unopenedDisplays.length > 0 && (
                      <Button
                        variant="secondary"
                        disabled={!state?.ready || state.closing}
                        onClick={openAllDisplayWindows}
                      >
                        {t('remoteDesktop.viewer.openAllDisplays')}
                      </Button>
                    )}
                    {hasSiblingWindows && Boolean(api.mergeAllDisplays) && (
                      <Button
                        variant="secondary"
                        disabled={!state?.ready || state.closing}
                        onClick={mergeAllDisplayWindows}
                      >
                        {t('remoteDesktop.viewer.mergeAllDisplays')}
                      </Button>
                    )}
                  </div>
                </ViewerPanel>
              </div>
            )}
            <div className="remote-viewer-toolbar-spacer" aria-hidden="true" />
          </>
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
        {!stopped && multipleDisplays && canMultiDisplay && (
          <div className="remote-viewer-split-group">
            <ViewerTool
              label={t(
                splitDisplay
                  ? 'remoteDesktop.viewer.exitSplitView'
                  : 'remoteDesktop.viewer.splitInWindow',
              )}
              pressed={Boolean(splitDisplay)}
              disabled={!state?.ready || state.closing}
              onClick={toggleSplitView}
            >
              <Columns2 size={16} />
            </ViewerTool>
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
            {canMultiDisplay && otherDisplays.length > 0 && (
              <div className="remote-viewer-panel-section">
                <div className="remote-viewer-display-list">
                  {otherDisplays.map((item) => {
                    const isOpen = siblingDisplays.has(item.id);
                    const isSplit = item.id === splitDisplay?.id;
                    return (
                      <div key={item.id} className="remote-viewer-display-entry">
                        <Button
                          variant="secondary"
                          tone="quiet"
                          className="remote-viewer-display-row flex-1 justify-between px-2 text-13 font-normal"
                          disabled={!state?.ready || state.closing}
                          onClick={() => openDisplayWindow(item.id)}
                        >
                          <span className="remote-viewer-display-row-name">
                            <Monitor size={14} />
                            <span className="truncate">{item.label}</span>
                          </span>
                          <span className="remote-viewer-display-row-status">
                            {t(
                              isSplit
                                ? 'remoteDesktop.viewer.splitPaneActive'
                                : isOpen
                                  ? 'remoteDesktop.viewer.displayWindowOpen'
                                  : 'remoteDesktop.viewer.openInNewWindow',
                            )}
                          </span>
                        </Button>
                        {isOpen && Boolean(api.mergeDisplay) && (
                          <Button
                            variant="secondary"
                            tone="quiet"
                            size="xs"
                            className="shrink-0 px-2 text-12"
                            disabled={!state?.ready || state.closing}
                            onClick={() => mergeDisplayWindow(item.id, true)}
                          >
                            {t('remoteDesktop.viewer.mergeIntoWindow')}
                          </Button>
                        )}
                      </div>
                    );
                  })}
                </div>
                <div className="remote-viewer-display-footer">
                  <Button
                    variant="secondary"
                    disabled={!state?.ready || state.closing}
                    onClick={toggleSplitView}
                  >
                    <Columns2 size={14} />
                    {t(
                      splitDisplay
                        ? 'remoteDesktop.viewer.exitSplitView'
                        : 'remoteDesktop.viewer.splitInWindow',
                    )}
                  </Button>
                  {unopenedDisplays.length > 1 && (
                    <Button
                      variant="secondary"
                      disabled={!state?.ready || state.closing}
                      onClick={openAllDisplayWindows}
                    >
                      {t('remoteDesktop.viewer.openAllDisplays')}
                    </Button>
                  )}
                  {hasSiblingWindows && Boolean(api.mergeAllDisplays) && (
                    <Button
                      variant="secondary"
                      disabled={!state?.ready || state.closing}
                      onClick={mergeAllDisplayWindows}
                    >
                      {t('remoteDesktop.viewer.mergeAllDisplays')}
                    </Button>
                  )}
                </div>
              </div>
            )}
            {state?.caps?.windowDisplay && !state.window && !state.screen && !hasSiblingWindows && (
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
                <>
                  <label className="remote-viewer-toggle-row" htmlFor="viewer-audio">
                    <span>{t('remoteDesktop.viewer.sound')}</span>
                    <Switch
                      id="viewer-audio"
                      checked={state.settings.audio}
                      disabled={!state.ready || state.closing}
                      onCheckedChange={(audio) => controller.current?.settings({ audio })}
                    />
                  </label>
                  {state.audioOwner === false && state.settings.audio && (
                    <p>{t('remoteDesktop.viewer.audioInOtherWindow')}</p>
                  )}
                </>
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
      <div
        ref={workspaceRef}
        className={`remote-viewer-workspace${splitDisplay ? ' remote-viewer-workspace-split' : ''}`}
      >
        <div
          className={`remote-viewer-primary-pane${splitDisplay && focusedPane === 'primary' ? ' remote-viewer-split-pane-focused' : ''}`}
          style={splitDisplay ? { flexBasis: `calc(${splitRatio}% - 2.5px)` } : undefined}
          onPointerDown={() => setFocusedPane('primary')}
        >
          {splitDisplay && (
            <div className="remote-viewer-pane-bar">
              <div className="remote-viewer-pane-title">
                <span
                  className={`remote-viewer-pane-dot${state?.ready ? ' remote-viewer-pane-dot-live' : ''}`}
                  aria-hidden="true"
                />
                <Monitor size={12} aria-hidden="true" />
                <span className="truncate">{currentDisplayLabel ?? state?.displayId}</span>
                {display && (
                  <span className="remote-viewer-pane-meta tabular-nums">
                    {display.width} × {display.height}
                  </span>
                )}
                {focusedPane === 'primary' && state?.controlling && (
                  <span className="remote-viewer-pane-badge">{t('remoteDesktop.controlling')}</span>
                )}
              </div>
              <div className="remote-viewer-pane-actions">
                <Tip text={t('remoteDesktop.viewer.focusSingleDisplay')} side="bottom">
                  <Button
                    type="button"
                    variant="secondary"
                    tone="quiet"
                    className="remote-viewer-pane-btn"
                    aria-label={t('remoteDesktop.viewer.focusSingleDisplay')}
                    onClick={() => {
                      setSplitDisplayId(null);
                      setFocusedPane('primary');
                    }}
                  >
                    <Maximize2 size={12} />
                  </Button>
                </Tip>
              </div>
            </div>
          )}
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
        <div id="file-target" className="remote-file-target" hidden>
          {t('remoteDesktop.viewer.fileDropHere')}
        </div>
        {state?.caps?.desktopFileStream && state.controlling && state.safety.filePaused !== undefined && (
          <div className="remote-viewer-feedback" role="status">
            <span>{t(state.safety.filePausedDirect ? 'remoteDesktop.viewer.filePausedDirect' : 'remoteDesktop.viewer.filePaused')} · {Math.floor(state.safety.filePaused * 100)}%</span>
            <Button variant="secondary" onClick={() => controller.current?.resumeFileTransfer()}>
              {t('remoteDesktop.viewer.fileResume')}
            </Button>
            <Button variant="secondary" onClick={() => controller.current?.cancelFileTransfer()}>
              {t('commonUi.confirmDialog.cancel')}
            </Button>
          </div>
        )}
        {state?.caps?.desktopFiles && state.controlling && state.safety.fileProgress !== undefined && (
          <div className="remote-viewer-feedback" role="status">
            <span>{t('remoteDesktop.viewer.fileTransfer')}</span>
            <progress aria-label={t('remoteDesktop.viewer.fileTransfer')} max={1} value={state.safety.fileProgress} />
            <span>{Math.floor(state.safety.fileProgress * 100)}%</span>
            {state.safety.fileProgress < 1 && (
              <Button variant="secondary" onClick={() => controller.current?.cancelFileTransfer()}>
                {t('commonUi.confirmDialog.cancel')}
              </Button>
            )}
          </div>
        )}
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
        <span className="sr-only" role="status">
          {state?.safety.privacyActive ? t(privacyActiveKey) : ''}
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
        </div>
        {splitDisplay && (
          <>
            <div
              className="remote-viewer-split-divider"
              role="separator"
              aria-orientation="vertical"
              aria-label={t('remoteDesktop.viewer.resizeSplitView')}
              onPointerDown={startSplitResize}
              onDoubleClick={() => setSplitRatio(50)}
            />
            <div className="remote-viewer-secondary-pane">
              <RemoteDesktopSplitPane
                api={api}
                generation={controller.current?.generation ?? Math.max(0, generation.current)}
                display={splitDisplay}
                displayLabel={splitDisplayLabel ?? splitDisplay.id}
                fps={state?.settings.fps ?? 30}
                quality={state?.settings.quality ?? 'auto'}
                focused={focusedPane === 'split'}
                onFocus={() => {
                  setFocusedPane('split');
                  controller.current?.releaseInput();
                }}
                onPromote={() => {
                  const target = splitDisplay.id;
                  setSplitDisplayId(null);
                  setFocusedPane('primary');
                  selectDisplay(target);
                }}
                onDetach={() => {
                  const target = splitDisplay.id;
                  setSplitDisplayId(null);
                  setFocusedPane('primary');
                  openDisplayWindow(target);
                }}
                onClose={() => {
                  setSplitDisplayId(null);
                  setFocusedPane('primary');
                }}
              />
            </div>
          </>
        )}
      </div>
      {dragGhost && (
        <div
          className="remote-viewer-drag-ghost"
          style={{ left: dragGhost.x + 14, top: dragGhost.y + 14 }}
          aria-hidden="true"
        >
          <Monitor size={14} />
          <span>{t('remoteDesktop.viewer.dragToDetachHint', { display: dragGhost.label })}</span>
          <ArrowUpRight size={13} />
        </div>
      )}
      <ToastContainer />
      <ConfirmDialog
        open={!stopped && closeGeneration !== null}
        onOpenChange={(open) => {
          if (!open) setCloseGeneration(null);
        }}
        title={t('remoteDesktop.viewer.confirmDisconnect')}
        description={
          t('remoteDesktop.viewer.confirmDisconnectHint') +
          (state?.preferences.lockOnExit && state.caps?.lockOnExit && !hasSiblingWindows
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
  pressed,
  disabled,
  restoreFocus,
  onOpenChange,
  className = 'rounded-xl shadow-none',
  detail,
  children,
}: {
  label: string;
  icon: ReactNode;
  open: boolean;
  pressed?: boolean;
  disabled?: boolean;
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
            aria-pressed={open || pressed}
            disabled={disabled}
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

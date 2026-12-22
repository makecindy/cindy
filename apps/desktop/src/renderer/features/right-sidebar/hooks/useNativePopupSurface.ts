import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

import { createLogger } from '@/lib/logger';
import { isNativeSurfaceOccluded, refreshNativeSurfaceOcclusion, subscribeNativeSurfaceOcclusion } from '@/lib/nativeSurfaceOcclusion';

import { intersectNativeSurfaceRects, readNativeSurfaceRect, type NativeSurfaceRect } from '../../../../shared/nativeSurfaceGeometry';

import type {
  RsbNativePopupBoundsUpdate,
  RsbNativePopupCommand,
  RsbNativePopupSnapshot,
} from '../../../../shared/rsbNativePopup';
import type { UseBrowserWebviewResult } from './useBrowserWebview';

const log = createLogger('rightSidebar.nativePopupSurface');

const EMPTY_SNAPSHOT: RsbNativePopupSnapshot = {
  url: 'about:blank',
  title: '',
  favicon: null,
  isLoading: false,
  canGoBack: false,
  canGoForward: false,
  isAudible: false,
  crash: null,
};

function isCoveredByGlobalOverlay(slot: HTMLElement, x: number, y: number): boolean {
  const document = slot.ownerDocument;
  const window = document.defaultView!;
  for (const hit of document.elementsFromPoint(x, y)) {
    if (hit.contains(slot) || slot.contains(hit)) return false;
    let element: Element | null = hit;
    while (element && !element.contains(slot)) {
      if (element === document.fullscreenElement) return true;
      if (window.getComputedStyle(element).position === 'fixed') {
        const rect = element.getBoundingClientRect();
        if (
          rect.left <= 0 && rect.top <= 0 &&
          rect.right >= window.innerWidth && rect.bottom >= window.innerHeight
        ) return true;
      }
      element = element.parentElement;
    }
  }
  return false;
}

const HIDDEN_BOUNDS = { x: 0, y: 0, width: 1, height: 1 };
const HIDE_RETRY_DELAY_MS = 16;
interface PopupMount {
  supersede(): readonly NativeSurfaceRect[];
  unsubscribe(): void;
}

const popupMounts = new WeakMap<Document, Map<string, PopupMount>>();
let popupBoundsRevision = 0;

function visibleSlotRect(slot: HTMLElement, window: Window): NativeSurfaceRect | null {
  const rect = readNativeSurfaceRect(slot.getBoundingClientRect());
  const viewport = window.visualViewport;
  if (!rect) return null;
  let clipped = intersectNativeSurfaceRects(rect, {
    x: viewport?.offsetLeft ?? 0,
    y: viewport?.offsetTop ?? 0,
    width: viewport?.width ?? window.innerWidth,
    height: viewport?.height ?? window.innerHeight,
  });
  for (let ancestor = slot.parentElement; ancestor && clipped; ancestor = ancestor.parentElement) {
    const { overflowX, overflowY } = window.getComputedStyle(ancestor);
    const clipX = /^(auto|scroll|hidden|clip|overlay)$/.test(overflowX);
    const clipY = /^(auto|scroll|hidden|clip|overlay)$/.test(overflowY);
    if (!clipX && !clipY) continue;
    const bounds = ancestor.getBoundingClientRect();
    const scaleX = ancestor.offsetWidth ? bounds.width / ancestor.offsetWidth : 1;
    const scaleY = ancestor.offsetHeight ? bounds.height / ancestor.offsetHeight : 1;
    clipped = intersectNativeSurfaceRects(clipped, {
      x: clipX ? bounds.left + ancestor.clientLeft * scaleX : clipped.x,
      y: clipY ? bounds.top + ancestor.clientTop * scaleY : clipped.y,
      width: clipX ? ancestor.clientWidth * scaleX : clipped.width,
      height: clipY ? ancestor.clientHeight * scaleY : clipped.height,
    });
  }
  return clipped;
}

function legacySlotRect(rect: DOMRect, window: Window): NativeSurfaceRect | null {
  const x = Math.max(0, Math.ceil(rect.left));
  const y = Math.max(0, Math.ceil(rect.top));
  const width = Math.min(window.innerWidth, Math.floor(rect.right)) - x;
  const height = Math.min(window.innerHeight, Math.floor(rect.bottom)) - y;
  return rect.width > 0 && rect.height > 0 && width > 0 && height > 0 ? { x, y, width, height } : null;
}

function watchPopupBounds(
  slot: HTMLDivElement,
  surfaceId: string,
  isVisible: () => boolean,
  geometry: boolean,
  overlay: boolean,
  takeFocus: (canFocus: boolean) => boolean,
) {
  const document = slot.ownerDocument;
  const window = document.defaultView!;
  const viewport = geometry ? window.visualViewport : null;
  const setBounds = (bounds: NativeSurfaceRect, visible: boolean, focus = false) => {
    const update: RsbNativePopupBoundsUpdate = { surfaceId, bounds, visible, revision: ++popupBoundsRevision, ...(focus ? { focus } : {}) };
    return window.electronAPI.rsbNativePopup.setBounds(update);
  };
  const readBounds = () => isVisible() && slot.isConnected
    ? (geometry ? visibleSlotRect(slot, window) : legacySlotRect(slot.getBoundingClientRect(), window))
    : null;

  const mounts = popupMounts.get(document) ?? new Map<string, PopupMount>();
  popupMounts.set(document, mounts);
  const previousMount = mounts.get(surfaceId);
  let inheritedBounds = previousMount?.supersede() ?? [];
  let disposed = false;
  let superseded = false;
  let frame = 0;
  let mayBeVisible = true;
  let lastShown: NativeSurfaceRect | undefined;
  let lastPotentialBounds: NativeSurfaceRect | null = null;
  let lastAppliedBounds: NativeSurfaceRect | null = null;
  let applying = false;
  let hiding: Promise<void> | undefined;
  let unsubscribe: (() => void) | undefined;
  const forgetMount = () => {
    if (mounts.get(surfaceId) === mount) mounts.delete(surfaceId);
    unsubscribe?.();
  };
  const hideOnce = async () => {
    const result = await setBounds(HIDDEN_BOUNDS, false);
    if (result?.ok !== true) throw new Error('Native popup hide was not confirmed');
  };
  const hide = (): Promise<void> | undefined => {
    if (superseded) return hiding;
    window.cancelAnimationFrame(frame);
    takeFocus(false);
    lastShown = undefined;
    if (hiding || !mayBeVisible) return hiding;
    const pending = hideOnce().catch(async () => {
      await new Promise(resolve => window.setTimeout(resolve, HIDE_RETRY_DELAY_MS));
      if (!superseded) await hideOnce();
    });
    hiding = pending;
    void pending.then(() => {
      if (superseded) return;
      hiding = undefined;
      mayBeVisible = false;
      inheritedBounds = [];
      lastAppliedBounds = null;
      lastPotentialBounds = null;
      if (overlay) refreshNativeSurfaceOcclusion(document);
      if (disposed) forgetMount();
      else schedule();
    }, () => {
      if (superseded) return;
      hiding = undefined;
    });
    return pending;
  };

  const isCovered = (bounds: NativeSurfaceRect) =>
    (overlay && isNativeSurfaceOccluded(document, bounds, surface))
    || (overlay && document.fullscreenElement && !document.fullscreenElement.contains(slot))
    || isCoveredByGlobalOverlay(slot, bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  const reconcile = (allowShow: boolean) => {
    if (disposed || superseded) return;
    const bounds = readBounds();
    if (!bounds || isCovered(bounds)) {
      takeFocus(false);
      void hide()?.catch(() => undefined);
      return;
    }
    if (!allowShow || hiding || applying) return;
    const focus = takeFocus(true);
    if (!focus && lastShown && lastShown.x === bounds.x && lastShown.y === bounds.y
      && lastShown.width === bounds.width && lastShown.height === bounds.height) return;
    lastShown = bounds;
    lastPotentialBounds = bounds;
    mayBeVisible = true;
    applying = true;
    void setBounds(bounds, true, focus).then(result => {
      if (mayBeVisible && result?.ok === true) {
        inheritedBounds = [];
        lastAppliedBounds = bounds;
      }
      applying = false;
      if (!disposed) schedule();
    }, () => {
      applying = false;
      if (lastShown === bounds) lastShown = undefined;
    });
  };
  const schedule = () => {
    window.cancelAnimationFrame(frame);
    if (disposed || superseded) return;
    frame = window.requestAnimationFrame(() => reconcile(true));
  };
  const sync = () => {
    if (superseded || (!isVisible() && !mayBeVisible)) return;
    if (overlay) refreshNativeSurfaceOcclusion(document);
    reconcile(false);
    schedule();
  };
  const onViewportResize = () => {
    if (geometry) lastShown = undefined;
    sync();
  };
  const surface: Parameters<typeof subscribeNativeSurfaceOcclusion>[1] = {
    bounds: () => [
      disposed ? null : readBounds(),
      lastPotentialBounds,
      lastAppliedBounds,
      ...inheritedBounds,
    ],
    hide,
    sync: schedule,
  };
  const mount: PopupMount = {
    supersede: () => {
      superseded = true;
      window.cancelAnimationFrame(frame);
      return [lastPotentialBounds, lastAppliedBounds, ...inheritedBounds].filter(bounds => bounds !== null);
    },
    unsubscribe: () => unsubscribe?.(),
  };
  mounts.set(surfaceId, mount);
  unsubscribe = overlay ? subscribeNativeSurfaceOcclusion(document, surface) : undefined;
  previousMount?.unsubscribe();
  const resizeObserver = new ResizeObserver(sync);
  resizeObserver.observe(slot);
  const intersectionObserver = new IntersectionObserver(sync);
  intersectionObserver.observe(slot);
  const overlayObserver = new MutationObserver(sync);
  overlayObserver.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['class', 'style', 'hidden', 'open', 'data-state', 'data-exiting'],
  });
  document.addEventListener('fullscreenchange', sync);
  document.addEventListener('transitionend', sync, true);
  document.addEventListener('animationend', sync, true);
  window.addEventListener('resize', onViewportResize);
  window.addEventListener('scroll', sync, true);
  viewport?.addEventListener('resize', onViewportResize);
  viewport?.addEventListener('scroll', sync);
  sync();
  const dispose = () => {
    disposed = true;
    window.cancelAnimationFrame(frame);
    if (!superseded) {
      const hidden = hide();
      if (hidden) void hidden.catch(() => undefined);
      else forgetMount();
    }
    resizeObserver.disconnect();
    intersectionObserver.disconnect();
    overlayObserver.disconnect();
    document.removeEventListener('fullscreenchange', sync);
    document.removeEventListener('transitionend', sync, true);
    document.removeEventListener('animationend', sync, true);
    window.removeEventListener('resize', onViewportResize);
    window.removeEventListener('scroll', sync, true);
    viewport?.removeEventListener('resize', onViewportResize);
    viewport?.removeEventListener('scroll', sync);
  };
  return { sync, dispose };
}

export interface UseNativePopupSurfaceResult extends Omit<UseBrowserWebviewResult, 'reuseNavigation'> {
  closed: boolean;
}

export function useNativePopupSurface(
  surfaceId: string | undefined,
  sessionId: string | undefined,
  tabId: string,
  slotRef: RefObject<HTMLDivElement | null>,
  visible: boolean,
  focusRequest = 0,
): UseNativePopupSurfaceResult {
  const [snapshot, setSnapshot] = useState<RsbNativePopupSnapshot>(EMPTY_SNAPSHOT);
  const [closed, setClosed] = useState(false);
  const [claimFlags, setClaimFlags] = useState<{ surfaceId: string; popupGeometry: boolean; popupOverlay: boolean }>();
  const geometry = claimFlags?.surfaceId === surfaceId && claimFlags?.popupGeometry === true;
  const overlay = claimFlags?.surfaceId === surfaceId && claimFlags?.popupOverlay === true;
  const closedPopup = (geometry || overlay) && closed;
  const consumedFocusRequest = useRef(focusRequest);
  const enhancedInputs = useRef({ visible, focusRequest });
  const enhancedSync = useRef<(() => void) | undefined>(undefined);

  useLayoutEffect(() => {
    enhancedInputs.current = { visible, focusRequest };
    enhancedSync.current?.();
  }, [visible, focusRequest]);

  useEffect(() => {
    if (!surfaceId || !sessionId) return;
    let cancelled = false;
    const off = window.electronAPI.rsbNativePopup.onEvent((event) => {
      if (cancelled || event.surfaceId !== surfaceId) return;
      if (event.type === 'closed') {
        setClosed(true);
      } else {
        setSnapshot(event.snapshot);
      }
    });
    void window.electronAPI.rsbNativePopup
      .claim({ surfaceId, sessionId, tabId })
      .then((result) => {
        if (cancelled) return;
        if (!result.alive) {
          setClosed(true);
          return;
        }
        if (result.popupGeometry === true || result.popupOverlay === true) {
          setClaimFlags({
            surfaceId,
            popupGeometry: result.popupGeometry === true,
            popupOverlay: result.popupOverlay === true,
          });
        }
        setSnapshot(result.snapshot);
      })
      .catch((err) => {
        if (!cancelled) log.warn('native popup claim failed', { surfaceId, err });
      });
    return () => {
      cancelled = true;
      off();
    };
  }, [sessionId, surfaceId, tabId]);

  useEffect(() => {
    if (!surfaceId || (!geometry && !overlay) || closedPopup) return;
    const slot = slotRef.current;
    if (!slot) return;
    const bounds = watchPopupBounds(slot, surfaceId, () => enhancedInputs.current.visible, geometry, overlay, (canFocus) => {
      const request = enhancedInputs.current.focusRequest;
      const focus = canFocus && consumedFocusRequest.current !== request;
      consumedFocusRequest.current = request;
      return focus;
    });
    enhancedSync.current = bounds.sync;
    return () => {
      enhancedSync.current = undefined;
      bounds.dispose();
    };
  }, [slotRef, surfaceId, geometry, overlay, closedPopup]);

  useEffect(() => {
    if (!surfaceId || geometry || overlay) return;
    const slot = slotRef.current;
    let frame = 0;
    let lastUpdate: {
      surfaceId: string;
      bounds: { x: number; y: number; width: number; height: number };
      visible: boolean;
    } | undefined;
    const sync = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const rect = slot?.getBoundingClientRect();
        const left = rect ? Math.max(0, Math.ceil(rect.left)) : 0;
        const top = rect ? Math.max(0, Math.ceil(rect.top)) : 0;
        const right = rect ? Math.min(window.innerWidth, Math.floor(rect.right)) : 1;
        const bottom = rect ? Math.min(window.innerHeight, Math.floor(rect.bottom)) : 1;
        const width = Math.max(1, right - left);
        const height = Math.max(1, bottom - top);
        const actuallyVisible =
          visible &&
          Boolean(rect) &&
          rect!.width > 0 &&
          rect!.height > 0 &&
          right > left &&
          bottom > top &&
          !isCoveredByGlobalOverlay(slot!, (left + right) / 2, (top + bottom) / 2);
        const focus = actuallyVisible && consumedFocusRequest.current !== focusRequest;
        consumedFocusRequest.current = focusRequest;
        if (
          !focus && lastUpdate?.visible === actuallyVisible &&
          lastUpdate.bounds.x === left && lastUpdate.bounds.y === top &&
          lastUpdate.bounds.width === width && lastUpdate.bounds.height === height
        ) return;
        const update = {
          surfaceId,
          bounds: { x: left, y: top, width, height },
          visible: actuallyVisible,
          ...(focus ? { focus: true } : {}),
        };
        lastUpdate = update;
        void window.electronAPI.rsbNativePopup
          .setBounds(update)
          .catch(() => { if (lastUpdate === update) lastUpdate = undefined; });
      });
    };
    const resizeObserver = slot ? new ResizeObserver(sync) : null;
    if (slot) resizeObserver?.observe(slot);
    const intersectionObserver = slot ? new IntersectionObserver(sync) : null;
    if (slot) intersectionObserver?.observe(slot);
    const overlayObserver = visible ? new MutationObserver(sync) : null;
    overlayObserver?.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'hidden', 'open', 'data-state'],
    });
    document.addEventListener('fullscreenchange', sync);
    document.addEventListener('transitionend', sync, true);
    document.addEventListener('animationend', sync, true);
    window.addEventListener('resize', sync);
    window.addEventListener('scroll', sync, true);
    sync();
    return () => {
      cancelAnimationFrame(frame);
      resizeObserver?.disconnect();
      intersectionObserver?.disconnect();
      overlayObserver?.disconnect();
      document.removeEventListener('fullscreenchange', sync);
      document.removeEventListener('transitionend', sync, true);
      document.removeEventListener('animationend', sync, true);
      window.removeEventListener('resize', sync);
      window.removeEventListener('scroll', sync, true);
      void window.electronAPI.rsbNativePopup
        .setBounds({
          surfaceId,
          bounds: { x: 0, y: 0, width: 1, height: 1 },
          visible: false,
        })
        .catch(() => undefined);
    };
  }, [slotRef, surfaceId, visible, focusRequest, geometry, overlay]);

  const command = useCallback(
    (input: RsbNativePopupCommand) => {
      if (!surfaceId) return;
      void window.electronAPI.rsbNativePopup
        .command({ ...input, surfaceId })
        .catch((err) => log.warn('native popup command failed', { surfaceId, err }));
    },
    [surfaceId],
  );

  const navigate = useCallback(
    (url: string) => {
      setSnapshot((current) => ({ ...current, url, favicon: null, isLoading: true, crash: null }));
      command({ command: 'navigate', url });
    },
    [command],
  );
  const reload = useCallback(() => {
    setSnapshot((current) => ({ ...current, isLoading: true, crash: null }));
    command({ command: 'reload' });
  }, [command]);
  const goBack = useCallback(() => command({ command: 'go-back' }), [command]);
  const goForward = useCallback(() => command({ command: 'go-forward' }), [command]);
  const stop = useCallback(() => {
    setSnapshot((current) => ({ ...current, isLoading: false }));
    command({ command: 'stop' });
  }, [command]);

  return {
    wrapper: null,
    webview: null,
    ...snapshot,
    resourceAlert: null,
    navigate,
    reload,
    goBack,
    goForward,
    stop,
    dismissResourceAlert: () => undefined,
    closed,
  };
}

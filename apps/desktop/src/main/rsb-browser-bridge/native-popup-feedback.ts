import type { WebContents } from 'electron';

import type { RsbBrowserAutomationCursorEvent } from '../../shared/rsbBrowserBridge.js';

export interface NativePopupFeedbackTarget {
  surfaceId: string;
  webContents: WebContents;
  ownerWebContents: WebContents | null;
  crash: { reason: string } | null;
  feedbackControlled: boolean;
  feedbackCursor: RsbBrowserAutomationCursorEvent | null;
  feedbackCssKey: string | null;
  feedbackGeneration: number;
  feedbackSuspendCount: number;
}

export const NATIVE_POPUP_CURSOR_IDLE_MS = 2_400;

const OVERLAY_ROOT_ID = '__cindy-rsb-agent-feedback__';
const SUSPEND_EXEC_TIMEOUT_MS = 250;

const NATIVE_POPUP_FEEDBACK_CSS = `
#${OVERLAY_ROOT_ID} {
  position: fixed !important;
  inset: 0 !important;
  margin: 0 !important;
  padding: 0 !important;
  border: 0 !important;
  background: transparent !important;
  pointer-events: none !important;
  user-select: none !important;
  z-index: 2147483647 !important;
  box-sizing: border-box !important;
}
#${OVERLAY_ROOT_ID} .__cindy-rsb-agent-glow__ {
  position: fixed !important;
  inset: 0 !important;
  pointer-events: none !important;
  user-select: none !important;
  box-sizing: border-box !important;
  box-shadow:
    inset 0 0 0 2px color-mix(in srgb, #417CDD 72%, transparent),
    inset 0 0 18px 2px color-mix(in srgb, #417CDD 26%, transparent),
    inset 0 0 40px 0 color-mix(in srgb, #417CDD 12%, transparent) !important;
  opacity: 0.94;
}
@media (prefers-color-scheme: dark) {
  #${OVERLAY_ROOT_ID} .__cindy-rsb-agent-glow__ {
    box-shadow:
      inset 0 0 0 2px color-mix(in srgb, #417CDD 84%, transparent),
      inset 0 0 22px 2px color-mix(in srgb, #417CDD 34%, transparent),
      inset 0 0 46px 0 color-mix(in srgb, #417CDD 16%, transparent) !important;
  }
}
@keyframes __cindy-rsb-glow-breathe__ {
  0%, 100% { opacity: 0.78; }
  50% { opacity: 1; }
}
#${OVERLAY_ROOT_ID} .__cindy-rsb-agent-cursor-layer__ {
  position: fixed !important;
  inset: 0 !important;
  overflow: hidden !important;
  pointer-events: none !important;
  user-select: none !important;
}
#${OVERLAY_ROOT_ID} .__cindy-rsb-agent-cursor__ {
  position: absolute !important;
  left: 0 !important;
  top: 0 !important;
  pointer-events: none !important;
  user-select: none !important;
  will-change: transform;
}
#${OVERLAY_ROOT_ID} .__cindy-rsb-agent-cursor-pointer__ {
  display: block !important;
  margin-left: -2.5px !important;
  margin-top: -2.5px !important;
  transform-origin: 2.5px 2.5px;
  pointer-events: none !important;
}
#${OVERLAY_ROOT_ID} .__cindy-rsb-agent-cursor--pressed__ .__cindy-rsb-agent-cursor-pointer__ {
  transform: scale(0.9);
}
#${OVERLAY_ROOT_ID} .__cindy-rsb-agent-cursor-outline__ {
  fill: none !important;
  stroke: rgba(15, 23, 42, 0.34) !important;
  stroke-width: 4.5 !important;
  stroke-linejoin: round !important;
}
#${OVERLAY_ROOT_ID} .__cindy-rsb-agent-cursor-shape__ {
  fill: #417CDD !important;
  stroke: #ffffff !important;
  stroke-width: 2 !important;
  stroke-linejoin: round !important;
}
#${OVERLAY_ROOT_ID} .__cindy-rsb-agent-cursor-ring__ {
  position: absolute !important;
  left: 0 !important;
  top: 0 !important;
  width: 28px !important;
  height: 28px !important;
  margin-left: -14px !important;
  margin-top: -14px !important;
  border-radius: 9999px !important;
  border: 2px solid #417CDD !important;
  background-color: color-mix(in srgb, #417CDD 16%, transparent) !important;
  pointer-events: none !important;
  opacity: 0;
}
@keyframes __cindy-rsb-cursor-ripple__ {
  0% { transform: scale(0.35); opacity: 0.92; }
  100% { transform: scale(1.45); opacity: 0; }
}
@media (prefers-reduced-motion: no-preference) {
  #${OVERLAY_ROOT_ID} .__cindy-rsb-agent-glow__ {
    animation: __cindy-rsb-glow-breathe__ 2.8s ease-in-out infinite;
  }
  #${OVERLAY_ROOT_ID} .__cindy-rsb-agent-cursor__ {
    transition: transform 220ms cubic-bezier(0.22, 1, 0.36, 1);
  }
  #${OVERLAY_ROOT_ID} .__cindy-rsb-agent-cursor-pointer__ {
    transition: transform 120ms ease-out;
  }
  #${OVERLAY_ROOT_ID} .__cindy-rsb-agent-cursor-ring__ {
    animation: __cindy-rsb-cursor-ripple__ 480ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
  }
}
@media (prefers-reduced-motion: reduce) {
  #${OVERLAY_ROOT_ID} .__cindy-rsb-agent-glow__ {
    animation: none !important;
    opacity: 1 !important;
  }
  #${OVERLAY_ROOT_ID} .__cindy-rsb-agent-cursor__,
  #${OVERLAY_ROOT_ID} .__cindy-rsb-agent-cursor-pointer__ {
    transition: none !important;
  }
  #${OVERLAY_ROOT_ID} .__cindy-rsb-agent-cursor-ring__ {
    animation: none !important;
    transform: scale(0.85);
    opacity: 0.72;
  }
}
@media (forced-colors: active) {
  #${OVERLAY_ROOT_ID} .__cindy-rsb-agent-glow__ {
    box-shadow: none !important;
    border: 2px solid Highlight !important;
    forced-color-adjust: none !important;
  }
  #${OVERLAY_ROOT_ID} .__cindy-rsb-agent-cursor-outline__ {
    stroke: Canvas !important;
    forced-color-adjust: none !important;
  }
  #${OVERLAY_ROOT_ID} .__cindy-rsb-agent-cursor-shape__ {
    fill: Highlight !important;
    stroke: Canvas !important;
    forced-color-adjust: none !important;
  }
  #${OVERLAY_ROOT_ID} .__cindy-rsb-agent-cursor-ring__ {
    border-color: Highlight !important;
    background-color: transparent !important;
    forced-color-adjust: none !important;
  }
}
@media print {
  #${OVERLAY_ROOT_ID} {
    display: none !important;
  }
}
`;

function readValidZoomFactor(target: unknown): number | null {
  try {
    const raw = (target as { getZoomFactor?: () => number } | null | undefined)?.getZoomFactor?.();
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : null;
  } catch {
    return null;
  }
}

export function resolveNativePopupCursor(
  cursor: RsbBrowserAutomationCursorEvent,
  record: Pick<NativePopupFeedbackTarget, 'webContents' | 'ownerWebContents'>,
): RsbBrowserAutomationCursorEvent {
  const guestZoom = readValidZoomFactor(record.webContents) ?? 1;
  const owner =
    record.ownerWebContents && !record.ownerWebContents.isDestroyed()
      ? record.ownerWebContents
      : null;
  const ownerZoom = readValidZoomFactor(owner) ?? 1;
  const scale = ownerZoom / guestZoom;
  return {
    ...cursor,
    x: Number.isFinite(cursor.x) ? Math.max(0, cursor.x * scale) : 0,
    y: Number.isFinite(cursor.y) ? Math.max(0, cursor.y * scale) : 0,
  };
}

function buildMountScript(cursor: RsbBrowserAutomationCursorEvent | null): string {
  const payload = JSON.stringify({
    rootId: OVERLAY_ROOT_ID,
    cursor,
  });
  return `(() => {
    const cfg = ${payload};
    const host = document.documentElement;
    if (!host) return;
    let root = document.getElementById(cfg.rootId);
    if (!root) {
      root = document.createElement('div');
      root.id = cfg.rootId;
      root.setAttribute('aria-hidden', 'true');
      root.setAttribute('data-cindy-automation-overlay', 'true');
      const glow = document.createElement('div');
      glow.className = '__cindy-rsb-agent-glow__';
      root.appendChild(glow);
      host.appendChild(root);
    }
    root.style.removeProperty('display');
    const existingLayer = root.querySelector('.__cindy-rsb-agent-cursor-layer__');
    if (!cfg.cursor) {
      if (existingLayer) existingLayer.remove();
      return;
    }
    let layer = existingLayer;
    if (!layer) {
      layer = document.createElement('div');
      layer.className = '__cindy-rsb-agent-cursor-layer__';
      root.appendChild(layer);
    }
    let cursorEl = layer.querySelector('.__cindy-rsb-agent-cursor__');
    if (!cursorEl) {
      cursorEl = document.createElement('div');
      cursorEl.className = '__cindy-rsb-agent-cursor__';
      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('width', '32');
      svg.setAttribute('height', '32');
      svg.setAttribute('viewBox', '0 0 32 32');
      svg.setAttribute('fill', 'none');
      svg.setAttribute('aria-hidden', 'true');
      svg.setAttribute('class', '__cindy-rsb-agent-cursor-pointer__');
      const d = 'M2.5 2.5L11.2 28.2L15.1 18.6L24.8 14.8L2.5 2.5Z';
      const outline = document.createElementNS(ns, 'path');
      outline.setAttribute('d', d);
      outline.setAttribute('class', '__cindy-rsb-agent-cursor-outline__');
      const shape = document.createElementNS(ns, 'path');
      shape.setAttribute('d', d);
      shape.setAttribute('class', '__cindy-rsb-agent-cursor-shape__');
      svg.appendChild(outline);
      svg.appendChild(shape);
      cursorEl.appendChild(svg);
      layer.appendChild(cursorEl);
    }
    const maxW = typeof window.innerWidth === 'number' && window.innerWidth > 0 ? window.innerWidth : 0;
    const maxH = typeof window.innerHeight === 'number' && window.innerHeight > 0 ? window.innerHeight : 0;
    const x = maxW > 0 ? Math.min(Math.max(0, cfg.cursor.x), maxW) : Math.max(0, cfg.cursor.x);
    const y = maxH > 0 ? Math.min(Math.max(0, cfg.cursor.y), maxH) : Math.max(0, cfg.cursor.y);
    cursorEl.style.transform = 'translate3d(' + x.toFixed(1) + 'px, ' + y.toFixed(1) + 'px, 0)';
    cursorEl.classList.toggle('__cindy-rsb-agent-cursor--pressed__', cfg.cursor.pressed === true);
    const showRing = cfg.cursor.action === 'click' || cfg.cursor.action === 'drag';
    const prevRing = cursorEl.querySelector('.__cindy-rsb-agent-cursor-ring__');
    if (showRing) {
      if (cursorEl.getAttribute('data-ring-seq') !== String(cfg.cursor.seq)) {
        if (prevRing) prevRing.remove();
        const ring = document.createElement('span');
        ring.className = '__cindy-rsb-agent-cursor-ring__';
        cursorEl.insertBefore(ring, cursorEl.firstChild);
        cursorEl.setAttribute('data-ring-seq', String(cfg.cursor.seq));
      }
    } else if (prevRing) {
      prevRing.remove();
      cursorEl.removeAttribute('data-ring-seq');
    }
  })()`;
}

function buildHideScript(): string {
  const id = JSON.stringify(OVERLAY_ROOT_ID);
  return `new Promise((resolve) => {
    const root = document.getElementById(${id});
    if (!root) {
      resolve(false);
      return;
    }
    root.style.setProperty('display', 'none', 'important');
    if (typeof requestAnimationFrame === 'function') {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve(true);
      };
      const fallback = setTimeout(done, 32);
      requestAnimationFrame(() => {
        clearTimeout(fallback);
        done();
      });
      return;
    }
    resolve(true);
  })`;
}

function buildClearCursorScript(): string {
  const id = JSON.stringify(OVERLAY_ROOT_ID);
  return `(() => {
    const root = document.getElementById(${id});
    const layer = root && root.querySelector('.__cindy-rsb-agent-cursor-layer__');
    if (layer) layer.remove();
  })()`;
}

function buildRemoveScript(): string {
  const id = JSON.stringify(OVERLAY_ROOT_ID);
  return `(() => {
    const root = document.getElementById(${id});
    if (root) root.remove();
  })()`;
}

function safeExecuteScript(wc: WebContents, script: string): void {
  if (wc.isDestroyed()) return;
  const exec = (wc as unknown as { executeJavaScript?: (code: string, userGesture?: boolean) => Promise<unknown> }).executeJavaScript;
  if (typeof exec !== 'function') return;
  try {
    void Promise.resolve(exec.call(wc, script, false)).catch(() => undefined);
  } catch {
  }
}

async function safeExecuteScriptBounded(wc: WebContents, script: string): Promise<void> {
  if (wc.isDestroyed()) return;
  const exec = (wc as unknown as { executeJavaScript?: (code: string, userGesture?: boolean) => Promise<unknown> }).executeJavaScript;
  if (typeof exec !== 'function') return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve(exec.call(wc, script, false)).catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SUSPEND_EXEC_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } catch {
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function safeRemoveCss(wc: WebContents, key: string): void {
  if (wc.isDestroyed()) return;
  const remove = (wc as unknown as { removeInsertedCSS?: (cssKey: string) => Promise<void> }).removeInsertedCSS;
  if (typeof remove !== 'function') return;
  try {
    void Promise.resolve(remove.call(wc, key)).catch(() => undefined);
  } catch {
  }
}

const cssInsertInFlight = new WeakMap<NativePopupFeedbackTarget, number>();
const cursorIdleTimers = new WeakMap<NativePopupFeedbackTarget, ReturnType<typeof setTimeout>>();
const pendingHidePromises = new WeakMap<NativePopupFeedbackTarget, Promise<void>>();

function clearCursorIdleTimer(record: NativePopupFeedbackTarget): void {
  const existing = cursorIdleTimers.get(record);
  if (existing !== undefined) {
    clearTimeout(existing);
    cursorIdleTimers.delete(record);
  }
}

export function scheduleNativePopupCursorIdleClear(record: NativePopupFeedbackTarget): void {
  clearCursorIdleTimer(record);
  const timer = setTimeout(() => {
    cursorIdleTimers.delete(record);
    clearNativePopupFeedbackCursor(record);
  }, NATIVE_POPUP_CURSOR_IDLE_MS);
  (timer as { unref?: () => void }).unref?.();
  cursorIdleTimers.set(record, timer);
}

export function applyNativePopupFeedback(record: NativePopupFeedbackTarget): void {
  const wc = record.webContents;
  if (
    !record.feedbackControlled
    || record.feedbackSuspendCount > 0
    || record.crash !== null
    || wc.isDestroyed()
  ) {
    return;
  }
  const generation = record.feedbackGeneration;
  if (record.feedbackCssKey === null && cssInsertInFlight.get(record) !== generation) {
    const insert = (wc as unknown as { insertCSS?: (css: string) => Promise<string> }).insertCSS;
    if (typeof insert === 'function') {
      cssInsertInFlight.set(record, generation);
      try {
        void Promise.resolve(insert.call(wc, NATIVE_POPUP_FEEDBACK_CSS))
          .then((key) => {
            if (cssInsertInFlight.get(record) === generation) {
              cssInsertInFlight.delete(record);
            }
            if (typeof key !== 'string' || key === '') return;
            if (
              record.feedbackGeneration !== generation
              || !record.feedbackControlled
              || record.crash !== null
              || wc.isDestroyed()
            ) {
              safeRemoveCss(wc, key);
              return;
            }
            if (record.feedbackCssKey && record.feedbackCssKey !== key) {
              safeRemoveCss(wc, record.feedbackCssKey);
            }
            record.feedbackCssKey = key;
          })
          .catch(() => {
            if (cssInsertInFlight.get(record) === generation) {
              cssInsertInFlight.delete(record);
            }
          });
      } catch {
        if (cssInsertInFlight.get(record) === generation) {
          cssInsertInFlight.delete(record);
        }
      }
    }
  }
  const scaledCursor = record.feedbackCursor
    ? resolveNativePopupCursor(record.feedbackCursor, record)
    : null;
  safeExecuteScript(wc, buildMountScript(scaledCursor));
}

export function resetNativePopupFeedbackForNavigation(record: NativePopupFeedbackTarget): void {
  clearCursorIdleTimer(record);
  record.feedbackGeneration += 1;
  record.feedbackCursor = null;
  record.feedbackCssKey = null;
  cssInsertInFlight.delete(record);
}

export function clearNativePopupFeedbackCursor(record: NativePopupFeedbackTarget): void {
  clearCursorIdleTimer(record);
  record.feedbackCursor = null;
  if (
    !record.feedbackControlled
    || record.feedbackSuspendCount > 0
    || record.crash !== null
    || record.webContents.isDestroyed()
  ) {
    return;
  }
  safeExecuteScript(record.webContents, buildClearCursorScript());
}

export function clearNativePopupFeedback(record: NativePopupFeedbackTarget): void {
  clearCursorIdleTimer(record);
  pendingHidePromises.delete(record);
  record.feedbackGeneration += 1;
  record.feedbackControlled = false;
  record.feedbackCursor = null;
  const cssKey = record.feedbackCssKey;
  record.feedbackCssKey = null;
  cssInsertInFlight.delete(record);
  if (record.webContents.isDestroyed()) return;
  safeExecuteScript(record.webContents, buildRemoveScript());
  if (cssKey) {
    safeRemoveCss(record.webContents, cssKey);
  }
}

export async function suspendNativePopupFeedback(record: NativePopupFeedbackTarget): Promise<void> {
  record.feedbackSuspendCount += 1;
  if (!record.feedbackControlled || record.crash !== null || record.webContents.isDestroyed()) {
    return;
  }
  let pending = pendingHidePromises.get(record);
  if (!pending) {
    pending = safeExecuteScriptBounded(record.webContents, buildHideScript()).finally(() => {
      if (pendingHidePromises.get(record) === pending) {
        pendingHidePromises.delete(record);
      }
    });
    pendingHidePromises.set(record, pending);
  }
  await pending;
}

export function resumeNativePopupFeedback(record: NativePopupFeedbackTarget): void {
  record.feedbackSuspendCount = Math.max(0, record.feedbackSuspendCount - 1);
  if (record.feedbackSuspendCount === 0) {
    pendingHidePromises.delete(record);
    applyNativePopupFeedback(record);
  }
}

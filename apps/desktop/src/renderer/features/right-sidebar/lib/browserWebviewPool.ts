import type { WebviewTag } from 'electron';
import type { BrowserReleaseReason } from '../../../../shared/rsbBrowserBridge';

import { BROWSER_PARTITION } from './browserPartition';
import { releaseBrowserAudio } from './browserWebviewAudio';

export type BrowserWebviewGuestFailure =
  | { kind: 'render-process-gone'; reason: string }
  | { kind: 'unresponsive'; reason: 'unresponsive' };

export interface BrowserWebviewSlotClipInset {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface BrowserWebviewSlotGeometry {
  left: number;
  top: number;
  width: number;
  height: number;
  clipInset?: BrowserWebviewSlotClipInset | null;
}

interface PoolEntry {
  tabId: string;
  wrapper: HTMLDivElement;
  webview: WebviewTag;
  lastAccess: number;
  guestFailure: BrowserWebviewGuestFailure | null;
  retentionRevision: number;
  visibleConsumers: number;
  lastVisibleSize: { width: number; height: number } | null;
  activeOwner: HTMLElement | null;
  presentationKey: string;
}

const POOL_CAPACITY = 5;
const POOL_CONTAINER_ID = 'browser-webview-pool';
const DEFAULT_PARKED_WIDTH = 1280;
const DEFAULT_PARKED_HEIGHT = 720;

function normalizePx(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 100) / 100;
}

function formatClipPath(clipInset: BrowserWebviewSlotClipInset | null | undefined): string {
  if (!clipInset) return 'none';
  const top = Math.max(0, normalizePx(clipInset.top));
  const right = Math.max(0, normalizePx(clipInset.right));
  const bottom = Math.max(0, normalizePx(clipInset.bottom));
  const left = Math.max(0, normalizePx(clipInset.left));
  if (top === 0 && right === 0 && bottom === 0 && left === 0) return 'none';
  return `inset(${top}px ${right}px ${bottom}px ${left}px)`;
}

export class BrowserCapacityProtectedError extends Error {
  constructor() {
    super('BROWSER_CAPACITY_PROTECTED: release or close a protected page before opening another');
    this.name = 'BrowserCapacityProtectedError';
  }
}

class BrowserWebviewPoolImpl {
  private entries = new Map<string, PoolEntry>();
  private lifecycleCleanups = new Map<string, () => void>();
  private accessCounter = 0;
  private container: HTMLDivElement | null = null;
  private pinned = new Set<string>();
  private retained = new Set<string>();
  private retentionUnknown = new Set<string>();
  private foreground: string | null = null;
  private retentionListeners = new Set<() => void>();
  private admissionListeners = new Set<() => void>();

  onAdmissionChange(listener: () => void): () => void {
    this.admissionListeners.add(listener);
    return () => { this.admissionListeners.delete(listener); };
  }

  private fireAdmissionChange(): void {
    for (const listener of this.admissionListeners) {
      try { listener(); }
      catch { }
    }
  }

  onRetentionChange = (listener: () => void): (() => void) => {
    this.retentionListeners.add(listener);
    return () => { this.retentionListeners.delete(listener); };
  };

  isRetained(tabId: string): boolean { return this.retained.has(tabId); }
  isRetentionUnknown(tabId: string): boolean { return this.retentionUnknown.has(tabId); }

  setRetained(tabId: string, retained: boolean, confirmed = true): void {
    const entry = this.entries.get(tabId);
    if (!entry) return;
    entry.retentionRevision += 1;
    if (retained) this.retained.add(tabId);
    else this.retained.delete(tabId);
    if (!confirmed) this.retentionUnknown.add(tabId);
    else this.retentionUnknown.delete(tabId);
    this.fireAdmissionChange();
    for (const listener of this.retentionListeners) listener();
  }

  setForeground(tabId: string | null): void {
    if (this.foreground === tabId) return;
    this.foreground = tabId;
    this.fireAdmissionChange();
  }

  canAcquire(): boolean {
    return this.entries.size < POOL_CAPACITY || [...this.entries.values()].some((entry) => !this.isProtected(entry));
  }

  protectVisible(tabId: string): () => void {
    const entry = this.entries.get(tabId);
    if (!entry) return () => undefined;
    entry.visibleConsumers += 1;
    if (entry.visibleConsumers === 1) this.fireAdmissionChange();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      entry.visibleConsumers -= 1;
      if (entry.visibleConsumers === 0 && this.entries.get(tabId) === entry) this.fireAdmissionChange();
    };
  }

  private isProtected(entry: PoolEntry): boolean {
    return entry.visibleConsumers > 0 || this.pinned.has(entry.tabId) || this.retained.has(entry.tabId) || entry.tabId === this.foreground;
  }

  evictForResources(tabId: string, expectedWebContentsId: number): boolean {
    const entry = this.entries.get(tabId);
    if (!entry || this.isProtected(entry)) return false;
    try { if (entry.webview.getWebContentsId() !== expectedWebContentsId) return false; }
    catch { return false; }
    this.release(tabId, 'watchdog');
    return true;
  }


  private ensureContainer(): HTMLDivElement {
    if (this.container && this.container.isConnected) return this.container;
    const existing = document.getElementById(POOL_CONTAINER_ID);
    if (existing instanceof HTMLDivElement) {
      this.container = existing;
      return existing;
    }
    const div = document.createElement('div');
    div.id = POOL_CONTAINER_ID;
    div.style.cssText = 'position:fixed;inset:0;pointer-events:none;';
    div.setAttribute('data-swipe-nav-ignore', '');
    (document.getElementById('root') ?? document.body).appendChild(div);
    this.container = div;
    return div;
  }

  private applyParkedPresentation(entry: PoolEntry): void {
    const width = entry.lastVisibleSize?.width ?? DEFAULT_PARKED_WIDTH;
    const height = entry.lastVisibleSize?.height ?? DEFAULT_PARKED_HEIGHT;
    const key = `parked:${width}:${height}`;
    entry.activeOwner = null;
    if (entry.presentationKey === key) return;
    entry.presentationKey = key;
    const { style } = entry.wrapper;
    style.left = '0px';
    style.top = '0px';
    style.width = `${width}px`;
    style.height = `${height}px`;
    style.opacity = '0';
    style.zIndex = '-1';
    style.pointerEvents = 'none';
    style.clipPath = 'none';
    entry.wrapper.inert = true;
    entry.wrapper.setAttribute('inert', '');
    entry.webview.setAttribute('tabindex', '-1');
    const active = document.activeElement;
    if (active instanceof HTMLElement && entry.wrapper.contains(active)) {
      active.blur();
    }
    entry.wrapper.dataset.poolPresentation = 'parked';
    entry.wrapper.setAttribute('aria-hidden', 'true');
  }

  acquire(tabId: string): PoolEntry {
    const existing = this.entries.get(tabId);
    if (existing) {
      existing.lastAccess = ++this.accessCounter;
      return existing;
    }
    if (this.entries.size >= POOL_CAPACITY) {
      this.evictLRU();
    }
    const container = this.ensureContainer();
    const wrapper = document.createElement('div');
    wrapper.dataset.poolTabId = tabId;
    wrapper.style.cssText =
      'position:fixed;display:flex;background-color:var(--surface);';
    const webview = document.createElement('webview') as WebviewTag;
    webview.setAttribute('partition', BROWSER_PARTITION);
    webview.setAttribute('allowpopups', 'true');
    webview.setAttribute('style', 'flex:1;width:100%;height:100%;');
    wrapper.appendChild(webview);

    const entry: PoolEntry = {
      tabId,
      wrapper,
      webview,
      lastAccess: ++this.accessCounter,
      guestFailure: null,
      retentionRevision: 0,
      visibleConsumers: 0,
      lastVisibleSize: null,
      activeOwner: null,
      presentationKey: '',
    };
    this.applyParkedPresentation(entry);
    this.lifecycleCleanups.set(tabId, this.observeGuestLifecycle(entry));
    container.appendChild(wrapper);
    this.entries.set(tabId, entry);
    this.fireEntryCreated(tabId);
    return entry;
  }

  projectToSlot(
    tabId: string,
    owner: HTMLElement,
    geometry: BrowserWebviewSlotGeometry,
  ): void {
    const entry = this.entries.get(tabId);
    if (!entry) return;
    const left = normalizePx(geometry.left);
    const top = normalizePx(geometry.top);
    const width = normalizePx(geometry.width);
    const height = normalizePx(geometry.height);
    if (width < 1 || height < 1) {
      this.park(tabId, owner);
      return;
    }
    const clipPath = formatClipPath(geometry.clipInset);
    const key = `visible:${left}:${top}:${width}:${height}:${clipPath}`;
    entry.activeOwner = owner;
    entry.lastVisibleSize = { width, height };
    if (entry.presentationKey === key) return;
    entry.presentationKey = key;
    const { style } = entry.wrapper;
    style.left = `${left}px`;
    style.top = `${top}px`;
    style.width = `${width}px`;
    style.height = `${height}px`;
    style.opacity = '1';
    style.zIndex = '1';
    style.removeProperty('pointer-events');
    style.clipPath = clipPath;
    entry.wrapper.inert = false;
    entry.wrapper.removeAttribute('inert');
    entry.webview.removeAttribute('tabindex');
    entry.wrapper.dataset.poolPresentation = 'visible';
    entry.wrapper.removeAttribute('aria-hidden');
  }

  park(tabId: string, owner?: HTMLElement | null): void {
    const entry = this.entries.get(tabId);
    if (!entry) return;
    if (owner && entry.activeOwner && entry.activeOwner !== owner) return;
    this.applyParkedPresentation(entry);
  }

  peek(tabId: string): PoolEntry | null {
    return this.entries.get(tabId) ?? null;
  }

  touch(tabId: string): void {
    const e = this.entries.get(tabId);
    if (e) e.lastAccess = ++this.accessCounter;
  }

  release(tabId: string, reason: BrowserReleaseReason = 'explicit-close'): void {
    const e = this.entries.get(tabId);
    if (!e) return;
    const cleanup = this.lifecycleCleanups.get(tabId);
    if (cleanup) {
      cleanup();
      this.lifecycleCleanups.delete(tabId);
    }
    e.activeOwner = null;
    this.setRetained(tabId, false);
    if (this.foreground === tabId) this.foreground = null;
    releaseBrowserAudio(e.webview);
    e.wrapper.remove();
    this.entries.delete(tabId);
    if (this.pinned.delete(tabId)) {
      this.firePinChange(tabId, false);
    }
    this.fireRelease(tabId, reason);
    this.fireAdmissionChange();
  }

  pinForAutomation(tabId: string): boolean {
    if (this.pinned.has(tabId)) return false;
    this.pinned.add(tabId);
    this.firePinChange(tabId, true);
    this.fireAdmissionChange();
    return true;
  }

  unpinForAutomation(tabId: string): boolean {
    if (!this.pinned.delete(tabId)) return false;
    this.firePinChange(tabId, false);
    this.fireAdmissionChange();
    return true;
  }

  isPinnedForAutomation(tabId: string): boolean {
    return this.pinned.has(tabId);
  }

  onPinChange(listener: (tabId: string, pinned: boolean) => void): () => void {
    this.pinListeners.add(listener);
    return () => {
      this.pinListeners.delete(listener);
    };
  }

  onRelease(listener: (tabId: string, reason?: BrowserReleaseReason) => void): () => void {
    this.releaseListeners.add(listener);
    return () => {
      this.releaseListeners.delete(listener);
    };
  }

  onGuestClose(listener: (tabId: string) => void): () => void {
    this.guestCloseListeners.add(listener);
    return () => {
      this.guestCloseListeners.delete(listener);
    };
  }

  onEntryCreated(listener: (tabId: string) => void): () => void {
    this.entryCreatedListeners.add(listener);
    return () => {
      this.entryCreatedListeners.delete(listener);
    };
  }

  private observeGuestLifecycle(entry: PoolEntry): () => void {
    const onRenderProcessGone = (event: Electron.RenderProcessGoneEvent) => {
      if (this.entries.get(entry.tabId) !== entry) return;
      this.setRetained(entry.tabId, false);
      entry.guestFailure = {
        kind: 'render-process-gone',
        reason: event.details.reason,
      };
    };
    const onUnresponsive = () => {
      entry.guestFailure = { kind: 'unresponsive', reason: 'unresponsive' };
    };
    const onResponsive = () => {
      if (entry.guestFailure?.kind === 'unresponsive') {
        entry.guestFailure = null;
      }
    };
    const onStartLoading = () => {
      entry.guestFailure = null;
    };
    const onGuestClose = () => this.fireGuestClose(entry.tabId);

    entry.webview.addEventListener('render-process-gone', onRenderProcessGone);
    entry.webview.addEventListener('unresponsive', onUnresponsive);
    entry.webview.addEventListener('responsive', onResponsive);
    entry.webview.addEventListener('did-start-loading', onStartLoading);
    entry.webview.addEventListener('close', onGuestClose);
    return () => {
      entry.webview.removeEventListener('render-process-gone', onRenderProcessGone);
      entry.webview.removeEventListener('unresponsive', onUnresponsive);
      entry.webview.removeEventListener('responsive', onResponsive);
      entry.webview.removeEventListener('did-start-loading', onStartLoading);
      entry.webview.removeEventListener('close', onGuestClose);
    };
  }

  private evictLRU(): void {
    let victim: PoolEntry | null = null;
    for (const entry of this.entries.values()) {
      if (this.isProtected(entry)) continue;
      if (!victim || entry.lastAccess < victim.lastAccess) victim = entry;
    }
    if (!victim) throw new BrowserCapacityProtectedError();
    this.release(victim.tabId, 'lru');
  }

  private pinListeners = new Set<(tabId: string, pinned: boolean) => void>();
  private releaseListeners = new Set<(tabId: string, reason?: BrowserReleaseReason) => void>();
  private guestCloseListeners = new Set<(tabId: string) => void>();
  private entryCreatedListeners = new Set<(tabId: string) => void>();

  private firePinChange(tabId: string, pinned: boolean): void {
    for (const l of this.pinListeners) {
      try {
        l(tabId, pinned);
      } catch {
      }
    }
  }

  private fireRelease(tabId: string, reason: BrowserReleaseReason): void {
    for (const l of this.releaseListeners) {
      try {
        l(tabId, reason);
      } catch {
      }
    }
  }

  private fireGuestClose(tabId: string): void {
    for (const l of this.guestCloseListeners) {
      try {
        l(tabId);
      } catch {
      }
    }
  }

  private fireEntryCreated(tabId: string): void {
    for (const l of this.entryCreatedListeners) {
      try {
        l(tabId);
      } catch {
      }
    }
  }

  releaseAll(): void {
    for (const tabId of [...this.entries.keys()]) {
      this.release(tabId, 'host-transition');
    }
  }

  inspectTabIds(): string[] {
    return [...this.entries.values()]
      .sort((a, b) => a.lastAccess - b.lastAccess)
      .map((e) => e.tabId);
  }
}

export const browserWebviewPool = new BrowserWebviewPoolImpl();

export const BROWSER_WEBVIEW_POOL_CAPACITY = POOL_CAPACITY;

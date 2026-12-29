import type { WebviewTag } from 'electron';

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
  lastVisibleSize: { width: number; height: number } | null;
  activeOwner: HTMLElement | null;
  presentationKey: string;
  pauseOrigin: string | undefined;
  pauseTimer: ReturnType<typeof setTimeout> | null;
}

const POOL_CAPACITY = 5;
const PARKED_PAUSE_DELAY_MS = 10_000;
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

class BrowserWebviewPoolImpl {
  private entries = new Map<string, PoolEntry>();
  private lifecycleCleanups = new Map<string, () => void>();
  private accessCounter = 0;
  private container: HTMLDivElement | null = null;
  private pinned = new Set<string>();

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
    this.syncParkedPause(entry);
  }

  private isOnPauseOrigin(entry: PoolEntry): boolean {
    if (!entry.pauseOrigin) return false;
    try {
      return new URL(entry.webview.getURL()).origin === entry.pauseOrigin;
    } catch {
      return false;
    }
  }

  private syncParkedPause(entry: PoolEntry): void {
    if (entry.wrapper.dataset.poolPresentation !== 'parked' || this.pinned.has(entry.tabId)) return;
    if (!this.isOnPauseOrigin(entry)) {
      this.resume(entry);
      return;
    }
    if (entry.pauseTimer !== null || entry.wrapper.style.visibility === 'hidden') return;
    entry.pauseTimer = setTimeout(() => {
      entry.pauseTimer = null;
      if (this.isOnPauseOrigin(entry)) entry.wrapper.style.visibility = 'hidden';
    }, PARKED_PAUSE_DELAY_MS);
  }

  private resume(entry: PoolEntry): void {
    if (entry.pauseTimer !== null) clearTimeout(entry.pauseTimer);
    entry.pauseTimer = null;
    entry.wrapper.style.removeProperty('visibility');
  }

  setPauseOrigin(tabId: string, pauseOrigin: string | undefined): void {
    const entry = this.entries.get(tabId);
    if (!entry || entry.pauseOrigin === pauseOrigin) return;
    entry.pauseOrigin = pauseOrigin;
    this.syncParkedPause(entry);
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
      lastVisibleSize: null,
      activeOwner: null,
      presentationKey: '',
      pauseOrigin: undefined,
      pauseTimer: null,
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
    this.resume(entry);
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

  release(tabId: string): void {
    const e = this.entries.get(tabId);
    if (!e) return;
    const cleanup = this.lifecycleCleanups.get(tabId);
    if (cleanup) {
      cleanup();
      this.lifecycleCleanups.delete(tabId);
    }
    e.activeOwner = null;
    this.resume(e);
    releaseBrowserAudio(e.webview);
    e.wrapper.remove();
    this.entries.delete(tabId);
    if (this.pinned.delete(tabId)) {
      this.firePinChange(tabId, false);
    }
    this.fireRelease(tabId);
  }

  pinForAutomation(tabId: string): boolean {
    if (this.pinned.has(tabId)) return false;
    this.pinned.add(tabId);
    const entry = this.entries.get(tabId);
    if (entry) this.resume(entry);
    this.firePinChange(tabId, true);
    return true;
  }

  unpinForAutomation(tabId: string): boolean {
    if (!this.pinned.delete(tabId)) return false;
    const entry = this.entries.get(tabId);
    if (entry) this.syncParkedPause(entry);
    this.firePinChange(tabId, false);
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

  onRelease(listener: (tabId: string) => void): () => void {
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
    const onGuestCommit = () => {
      if (entry.pauseOrigin) this.syncParkedPause(entry);
    };
    const onGuestClose = () => this.fireGuestClose(entry.tabId);

    entry.webview.addEventListener('render-process-gone', onRenderProcessGone);
    entry.webview.addEventListener('unresponsive', onUnresponsive);
    entry.webview.addEventListener('responsive', onResponsive);
    entry.webview.addEventListener('did-start-loading', onStartLoading);
    entry.webview.addEventListener('did-navigate', onGuestCommit);
    entry.webview.addEventListener('dom-ready', onGuestCommit);
    entry.webview.addEventListener('close', onGuestClose);
    return () => {
      entry.webview.removeEventListener('render-process-gone', onRenderProcessGone);
      entry.webview.removeEventListener('unresponsive', onUnresponsive);
      entry.webview.removeEventListener('responsive', onResponsive);
      entry.webview.removeEventListener('did-start-loading', onStartLoading);
      entry.webview.removeEventListener('did-navigate', onGuestCommit);
      entry.webview.removeEventListener('dom-ready', onGuestCommit);
      entry.webview.removeEventListener('close', onGuestClose);
    };
  }

  private evictLRU(): void {
    let oldestUnpinned: PoolEntry | null = null;
    let oldestAny: PoolEntry | null = null;
    for (const e of this.entries.values()) {
      if (!oldestAny || e.lastAccess < oldestAny.lastAccess) oldestAny = e;
      if (this.pinned.has(e.tabId)) continue;
      if (!oldestUnpinned || e.lastAccess < oldestUnpinned.lastAccess) oldestUnpinned = e;
    }
    const victim = oldestUnpinned ?? oldestAny;
    if (victim) this.release(victim.tabId);
  }

  private pinListeners = new Set<(tabId: string, pinned: boolean) => void>();
  private releaseListeners = new Set<(tabId: string) => void>();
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

  private fireRelease(tabId: string): void {
    for (const l of this.releaseListeners) {
      try {
        l(tabId);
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
      this.release(tabId);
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
export const BROWSER_WEBVIEW_PARKED_PAUSE_DELAY_MS = PARKED_PAUSE_DELAY_MS;

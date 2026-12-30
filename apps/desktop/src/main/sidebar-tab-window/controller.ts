import type { BrowserWindow, WebContents } from 'electron';
import { broadcastWindowHiddenState } from '../windowHiddenBroadcast.js';

import type { RsbWindowTabSnapshot } from '../../shared/rightSidebarWindow.js';
import type {
  SidebarTabReturnSnapshot,
  SidebarTabReturnedPayload,
  SidebarTabPreviewSlot,
  SidebarTabWindowAssignment,
  SidebarTabWindowAssignmentPayload,
  SidebarTabWindowFocusOptions,
  SidebarTabWindowFocusResult,
  SidebarTabWindowOpenRequest,
  SidebarTabWindowTabRef,
  SidebarTabWindowsState,
} from '../../shared/sidebarTabWindow.js';
import {
  SIDEBAR_TAB_WINDOW_ASSIGNED_CHANNEL,
  SIDEBAR_TAB_WINDOW_CLOSE_REQUESTED_CHANNEL,
  SIDEBAR_TAB_WINDOW_LOCALE_CHANGED_CHANNEL,
  SIDEBAR_TAB_WINDOW_TEARDOWN_CHANNEL,
  SIDEBAR_TAB_WINDOW_VISIBILITY_CHANGED_CHANNEL,
} from '../../shared/sidebarTabWindow.js';
import type { SupportedLocale } from '../../shared/locale.js';

interface ControllerLogger {
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

export interface SidebarTabWindowsControllerDeps {
  createWindow: (cascadeIndex: number) => BrowserWindow;
  broadcastState: (state: SidebarTabWindowsState) => void;
  sendToWindow: (win: BrowserWindow, channel: string, payload: unknown) => void;
  notifyTabReturned: (payload: SidebarTabReturnedPayload) => void;
  positionWindow?: (win: BrowserWindow, point: { x: number; y: number }) => void;
  enableSpareReplenish?: boolean;
  isQuitting: () => boolean;
  log: ControllerLogger;
}

const DEFAULT_OPEN_TIMEOUT_MS = 5000;
const TEARDOWN_TIMEOUT_MS = 1_500;
const SPARE_REPLENISH_DELAY_MS = 1_500;
const MAX_SPARE_RECOVERY_ATTEMPTS = 1;

export interface WindowSlot {
  win: BrowserWindow;
  assignment: SidebarTabWindowAssignment | null;
  handoffSnapshots: Map<string, SidebarTabReturnSnapshot>;
  assignmentDelivered: boolean;
  rendererReady: boolean;
  presentationReady: boolean;
  visible: boolean;
  pendingOpen: boolean;
  adoptedSnapshots: Map<string, SidebarTabReturnSnapshot>;
  pendingPosition: { x: number; y: number } | null;
  pendingReveals: Map<string | null, { tabId: string; statePatch: SidebarTabWindowFocusOptions['statePatch'] }>;
  destroyingWindow: boolean;
  tearingDown: boolean;
  openTimeout: NodeJS.Timeout | null;
  teardownTimeout: NodeJS.Timeout | null;
}

function snapshotBoundTo(
  snapshot: SidebarTabReturnSnapshot | null,
  tabId: string,
  sessionId: string | null,
): SidebarTabReturnSnapshot | null {
  if (!snapshot || sessionId === null) return null;
  return snapshot.tab.id === tabId && snapshot.sessionId === sessionId ? snapshot : null;
}

function rememberTransfer(slot: WindowSlot, { tabId, sessionId, handoff }: SidebarTabWindowOpenRequest): void {
  if (!handoff || handoff.persistable || handoff.sessionId !== sessionId) return;
  const tab = handoff.tabs.find((item) => item.id === tabId);
  if (tab) slot.handoffSnapshots.set(tabId, { sessionId, tab });
}

function reloadHandoff(slot: WindowSlot, includeAdopted = false): RsbWindowTabSnapshot | null {
  const assignment = slot.assignment;
  if (!assignment?.sessionId) return null;
  const tabs: RsbWindowTabSnapshot['tabs'] = [];
  for (const { tabId, sessionId } of assignment.tabs) {
    if (sessionId !== assignment.sessionId) continue;
    const snapshot = slot.handoffSnapshots.get(tabId) ?? (includeAdopted ? slot.adoptedSnapshots.get(tabId) : undefined);
    if (snapshot?.sessionId === sessionId) tabs.push(snapshot.tab);
  }
  if (!tabs.length) return null;
  return {
    sessionId: assignment.sessionId,
    tabs,
    activeTabId: tabs[tabs.length - 1].id,
    persistable: false,
  };
}

export class SidebarTabWindowsController {
  private readonly slots = new Map<string, WindowSlot>();
  private readonly tabToWindow = new Map<string, { windowId: string; previewSlot?: SidebarTabPreviewSlot; returning?: boolean }>();
  private readonly tabTopicKeys = new Map<string, string>();
  private readonly tearingDownSlots = new Set<WindowSlot>();
  private windowSeq = 0;
  private spare: WindowSlot | null = null;
  private spareRecoveryAttempts = 0;
  private replenishTimer: NodeJS.Timeout | null = null;
  private disposed = false;
  private locale: SupportedLocale | null = null;

  constructor(private readonly deps: SidebarTabWindowsControllerDeps) {}

  getState(): SidebarTabWindowsState {
    const out: SidebarTabWindowsState = {};
    for (const slot of this.slots.values()) {
      if (!slot.assignment || slot.win.isDestroyed()) continue;
      for (const tab of slot.assignment.tabs) {
        const topicKey = this.tabTopicKeys.get(tab.tabId);
        const previewSlot = this.tabToWindow.get(tab.tabId)?.previewSlot;
        out[tab.tabId] = {
          windowId: slot.assignment.windowId,
          sessionId: tab.sessionId,
          open: slot.visible || slot.pendingOpen,
          ...(topicKey ? { topicKey } : {}),
          ...(previewSlot ? { previewSlot } : {}),
        };
      }
    }
    return out;
  }

  prewarm(): void {
    if (this.disposed) return;
    if (this.spare && !this.spare.win.isDestroyed()) return;
    this.spare = this.createSlot();
  }

  setLocale(locale: SupportedLocale): void {
    this.locale = locale;
    for (const slot of this.allSlots()) {
      if (slot.win.isDestroyed()) continue;
      try {
        slot.win.webContents.send(SIDEBAR_TAB_WINDOW_LOCALE_CHANGED_CHANNEL, locale);
      } catch {
      }
    }
  }

  open(request: SidebarTabWindowOpenRequest): boolean {
    if (this.disposed) return false;
    if (this.tabToWindow.has(request.tabId)) {
      this.focus(request.tabId);
      return true;
    }
    const target = request.targetWindowId ? this.slots.get(request.targetWindowId) : undefined;
    if (target?.assignment && !target.win.isDestroyed() && this.canHost(target, request)) {
      this.addTabToSlot(target, request);
      this.broadcast();
      this.deliverAssignment(target);
      this.focus(request.tabId);
      this.deps.log.info('sidebar tab moved into window', {
        tabId: request.tabId,
        windowId: target.assignment.windowId,
      });
      return true;
    }
    const slot = this.takeSpare() ?? this.createSlot();
    if (!slot) return false;
    const windowId = `w${++this.windowSeq}`;
    slot.assignment = {
      windowId,
      sessionId: request.sessionId,
      tabs: [{ tabId: request.tabId, sessionId: request.sessionId }],
      context: request.context,
    };
    rememberTransfer(slot, request);
    slot.assignmentDelivered = false;
    slot.presentationReady = false;
    slot.pendingOpen = true;
    slot.pendingPosition = request.position ?? null;
    slot.pendingReveals.clear();
    this.slots.set(windowId, slot);
    this.tabToWindow.set(request.tabId, { windowId });
    if (request.topicKey) this.tabTopicKeys.set(request.tabId, request.topicKey);
    this.broadcast();
    if (slot.rendererReady) this.deliverAssignment(slot);
    this.scheduleOpenFallback(slot);
    this.scheduleSpareReplenish();
    this.deps.log.info('sidebar tab window assigned', {
      windowId,
      tabId: request.tabId,
      sessionId: request.sessionId,
      prewarmed: slot.rendererReady,
    });
    return true;
  }

  private canHost(slot: WindowSlot, request: SidebarTabWindowOpenRequest): boolean {
    if (!slot.assignment) return false;
    if (request.sessionId === null || slot.assignment.sessionId === null) return true;
    return slot.assignment.sessionId === request.sessionId;
  }

  private addTabToSlot(slot: WindowSlot, request: SidebarTabWindowOpenRequest): void {
    if (!slot.assignment) return;
    if (
      request.sessionId !== null &&
      (slot.assignment.sessionId === null || request.context.subagentsAvailable)
    ) {
      slot.assignment = {
        ...slot.assignment,
        sessionId: request.sessionId,
        context: request.context,
      };
    }
    rememberTransfer(slot, request);
    slot.assignment.tabs = [
      ...slot.assignment.tabs,
      { tabId: request.tabId, sessionId: request.sessionId },
    ];
    this.tabToWindow.set(request.tabId, { windowId: slot.assignment.windowId });
    if (request.topicKey) this.tabTopicKeys.set(request.tabId, request.topicKey);
  }

  private removeTabFromSlot(slot: WindowSlot, tabId: string): SidebarTabWindowTabRef | null {
    if (!slot.assignment) return null;
    const ref = slot.assignment.tabs.find((tab) => tab.tabId === tabId) ?? null;
    if (!ref) return null;
    slot.assignment.tabs = slot.assignment.tabs.filter((tab) => tab.tabId !== tabId);
    if (this.tabToWindow.get(tabId)?.windowId === slot.assignment.windowId) this.tabToWindow.delete(tabId);
    this.tabTopicKeys.delete(tabId);
    slot.adoptedSnapshots.delete(tabId);
    slot.handoffSnapshots.delete(tabId);
    slot.pendingReveals.delete(tabId);
    if (slot.pendingReveals.get(null)?.tabId === tabId) slot.pendingReveals.delete(null);
    if (!slot.assignment.tabs.some((tab) => tab.sessionId !== null)) {
      slot.assignment = { ...slot.assignment, sessionId: null };
    }
    return ref;
  }

  private slotForTab(tabId: string): WindowSlot | null {
    const windowId = this.tabToWindow.get(tabId)?.windowId;
    const slot = windowId ? this.slots.get(windowId) : undefined;
    return slot ?? null;
  }

  focus(tabId: string, options: SidebarTabWindowFocusOptions = {}): SidebarTabWindowFocusResult {
    const binding = this.tabToWindow.get(tabId);
    if (!binding) return false;
    const slot = this.slots.get(binding.windowId);
    if (!slot || slot.win.isDestroyed()) return false;
    const navigation = options.statePatch?.pluginPreviewNavigation;
    if (navigation && (slot.tearingDown || !slot.assignment?.tabs.some(
      (tab) => tab.tabId === tabId && tab.sessionId === navigation.sessionId,
    ))) return false;
    if (navigation) {
      const { ownerStamp, instanceId, slot: previewSlot } = navigation.pluginPreview;
      const claimed = binding.previewSlot;
      if (claimed && claimed.ownerStamp.dataOwnerId === ownerStamp.dataOwnerId &&
          claimed.ownerStamp.ownerGeneration === ownerStamp.ownerGeneration) {
        if (claimed.instanceId !== instanceId || claimed.slot !== previewSlot) return 'preview-slot-conflict';
      } else if (claimed || previewSlot) {
        binding.previewSlot = previewSlot ? { ownerStamp, instanceId, slot: previewSlot } : undefined;
        this.broadcast();
      }
    }
    if (navigation || (!slot.visible && slot.pendingOpen)) {
      if (slot.rendererReady && !(navigation && binding.returning)) {
        this.deliverAssignment(slot, tabId, options.statePatch);
      } else {
        const key = navigation ? tabId : null;
        slot.pendingReveals.delete(key);
        slot.pendingReveals.set(key, { tabId, statePatch: options.statePatch });
      }
      return true;
    }
    const reveal = options.userInitiated !== false || options.navigate === true;
    if (!slot.visible && !reveal) return false;
    this.deliverAssignment(slot, tabId, options.statePatch);
    if (!reveal) return true;
    if (slot.win.isMinimized()) slot.win.restore();
    slot.win.show();
    broadcastWindowHiddenState(slot.win);
    slot.win.moveTop?.();
    slot.win.focus();
    if (!slot.visible) {
      slot.visible = true;
      this.deps.sendToWindow(slot.win, SIDEBAR_TAB_WINDOW_VISIBILITY_CHANGED_CHANNEL, {
        visible: true,
      });
      this.broadcast();
    }
    return true;
  }

  closeForTab(tabId: string): void {
    const slot = this.slotForTab(tabId);
    if (!slot?.assignment) return;
    const ref = this.removeTabFromSlot(slot, tabId);
    if (slot.assignment.tabs.length === 0) {
      this.teardownAndCloseSlot(slot, 'close-for-tab');
    } else {
      this.deliverAssignment(slot);
    }
    if (ref && !this.deps.isQuitting()) {
      this.deps.notifyTabReturned({
        sessionId: ref.sessionId,
        tabId,
        snapshot: null,
        reason: 'closed',
      });
    }
    this.broadcast();
    this.deps.log.info('sidebar tab window dropped closed tab', { tabId });
  }

  setReturning(tabId: string, returning: boolean): void {
    const binding = this.tabToWindow.get(tabId);
    const slot = this.slotForTab(tabId);
    if (!binding || !slot || Boolean(binding.returning) === returning) return;
    binding.returning = returning;
    const pending = slot.pendingReveals.get(tabId);
    if (!returning && slot.rendererReady && pending) {
      slot.pendingReveals.delete(tabId);
      this.deliverAssignment(slot, tabId, pending.statePatch);
    }
  }

  mergeBack(sender: WebContents, tabId: string, snapshot: SidebarTabReturnSnapshot | null): void {
    const slot = this.slotForSender(sender);
    const ref = slot?.assignment?.tabs.find((tab) => tab.tabId === tabId);
    if (!slot?.assignment || !ref) return;
    const returned = this.captureReturn(slot, ref, 'merge', snapshot);
    this.removeTabFromSlot(slot, tabId);
    if (slot.assignment.tabs.length === 0) {
      this.teardownAndCloseSlot(slot, 'merge-back');
    } else {
      this.deliverAssignment(slot);
    }
    this.broadcast();
    if (!this.deps.isQuitting()) this.deps.notifyTabReturned(returned);
    this.deps.log.info('sidebar tab merged back', { tabId, withSnapshot: snapshot !== null });
  }

  returnGlobalTab(tabId: string): boolean {
    const slot = this.slotForTab(tabId);
    if (!slot?.assignment) return false;
    const ref = slot.assignment.tabs.find((tab) => tab.tabId === tabId);
    if (!ref || ref.sessionId !== null) return false;
    this.removeTabFromSlot(slot, tabId);
    if (slot.assignment.tabs.length === 0) {
      this.teardownAndCloseSlot(slot, 'return-global-tab');
    } else {
      this.deliverAssignment(slot);
    }
    if (!this.deps.isQuitting()) {
      this.deps.notifyTabReturned({ sessionId: null, tabId, snapshot: null, reason: 'merge' });
    }
    this.broadcast();
    return true;
  }

  adoptTab(
    sender: WebContents,
    tabId: string,
    sessionId: string | null,
    snapshot: SidebarTabReturnSnapshot | null = null,
    topicKey?: string,
  ): boolean {
    const slot = this.slotForSender(sender);
    if (!slot?.assignment) return false;
    const existingWindow = this.tabToWindow.get(tabId)?.windowId;
    if (existingWindow) return existingWindow === slot.assignment.windowId;
    if (
      sessionId !== null &&
      slot.assignment.sessionId !== null &&
      slot.assignment.sessionId !== sessionId
    ) {
      this.deps.log.warn('adopt tab rejected: session mismatch', { tabId, sessionId });
      return false;
    }
    if (slot.assignment.sessionId === null && sessionId !== null) {
      slot.assignment = { ...slot.assignment, sessionId };
    }
    slot.assignment.tabs = [...slot.assignment.tabs, { tabId, sessionId }];
    this.tabToWindow.set(tabId, { windowId: slot.assignment.windowId });
    if (topicKey) this.tabTopicKeys.set(tabId, topicKey);
    const bound = snapshotBoundTo(snapshot, tabId, sessionId);
    if (bound) slot.adoptedSnapshots.set(tabId, bound);
    this.broadcast();
    this.deliverAssignment(slot);
    return true;
  }

  getAssignment(sender: WebContents): SidebarTabWindowAssignmentPayload | null {
    const slot = this.slotForSender(sender);
    if (!slot?.assignment) return null;
    slot.assignmentDelivered = true;
    return {
      ...slot.assignment,
      handoff: reloadHandoff(slot, true),
    };
  }

  markRendererReady(sender: WebContents): void {
    const slot = this.slotForSender(sender);
    if (!slot) return;
    slot.rendererReady = true;
    if (this.locale) {
      try {
        sender.send(SIDEBAR_TAB_WINDOW_LOCALE_CHANGED_CHANNEL, this.locale);
      } catch {
      }
    }
    const focus = slot.pendingReveals.get(null);
    slot.pendingReveals.delete(null);
    for (const [key, pending] of slot.pendingReveals) {
      if (key !== null && this.tabToWindow.get(key)?.returning) continue;
      this.deliverAssignment(slot, pending.tabId, pending.statePatch);
      slot.pendingReveals.delete(key);
    }
    if (focus || !slot.assignmentDelivered) this.deliverAssignment(slot, focus?.tabId, focus?.statePatch);
  }

  markPresentationReady(sender: WebContents): void {
    const slot = this.slotForSender(sender);
    if (!slot?.assignment) return;
    slot.presentationReady = true;
    if (slot.pendingOpen) this.showAndFocus(slot);
  }

  markTeardownDone(sender: WebContents): void {
    const slot = this.tearingDownSlotForSender(sender);
    if (!slot || slot.destroyingWindow) return;
    slot.destroyingWindow = true;
    try {
      if (!slot.win.isDestroyed()) slot.win.close();
    } catch (error) {
      this.deps.log.warn('sidebar tab window close after teardown failed, falling back to destroy', {
        windowId: slot.assignment?.windowId ?? null,
        error: error instanceof Error ? error.message : String(error),
      });
      this.disposeSlot(slot);
      return;
    }
    if (!slot.win.isDestroyed() && this.tearingDownSlots.has(slot)) {
      this.scheduleTeardownFallback(slot, 'close-after-teardown');
    }
  }

  slotForSender(sender: WebContents): WindowSlot | null {
    for (const slot of this.allSlots()) {
      if (!slot.win.isDestroyed() && slot.win.webContents === sender) return slot;
    }
    return null;
  }

  getWebContentsForTab(tabId: string): WebContents | null {
    const slot = this.slotForTab(tabId);
    if (!slot || slot.win.isDestroyed()) return null;
    return slot.win.webContents;
  }

  getReadOnlyTabHostsForSession(
    sessionId: string,
  ): Array<{ webContents: WebContents; tabIds: string[] }> {
    const out: Array<{ webContents: WebContents; tabIds: string[] }> = [];
    for (const slot of this.slots.values()) {
      if (
        !slot.assignment
        || !slot.rendererReady
        || (!slot.presentationReady && !slot.visible)
        || slot.tearingDown
        || slot.destroyingWindow
        || slot.win.isDestroyed()
      ) {
        continue;
      }
      const tabIds = slot.assignment.tabs
        .filter((tab) => tab.sessionId === sessionId)
        .map((tab) => tab.tabId);
      if (tabIds.length === 0) continue;
      out.push({ webContents: slot.win.webContents, tabIds });
    }
    return out;
  }

  isTabPoppedOut(tabId: string): boolean {
    const slot = this.slotForTab(tabId);
    return Boolean(slot && !slot.win.isDestroyed());
  }

  slotOwnsTab(slot: WindowSlot, tabId: string): boolean {
    return slot.assignment?.tabs.some((tab) => tab.tabId === tabId) ?? false;
  }

  destroyAllWindows(): void {
    this.clearReplenishTimer();
    for (const slot of [...this.allSlots(), ...this.tearingDownSlots]) {
      this.clearTimeouts(slot);
      slot.destroyingWindow = true;
      try {
        if (!slot.win.isDestroyed()) slot.win.destroy();
      } catch {
      }
    }
    this.slots.clear();
    this.tabToWindow.clear();
    this.tabTopicKeys.clear();
    this.tearingDownSlots.clear();
    this.spare = null;
    this.spareRecoveryAttempts = 0;
    if (!this.disposed) this.broadcast();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.destroyAllWindows();
  }

  private allSlots(): WindowSlot[] {
    const out = [...this.slots.values()];
    if (this.spare) out.push(this.spare);
    return out;
  }

  private takeSpare(): WindowSlot | null {
    const spare = this.spare;
    this.spare = null;
    if (!spare || spare.win.isDestroyed()) return null;
    return spare;
  }

  private createSlot(): WindowSlot | null {
    let win: BrowserWindow;
    try {
      win = this.deps.createWindow(this.slots.size);
    } catch (error) {
      this.deps.log.warn('sidebar tab window creation failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
    const slot: WindowSlot = {
      win,
      assignment: null,
      handoffSnapshots: new Map(),
      assignmentDelivered: false,
      rendererReady: false,
      presentationReady: false,
      visible: false,
      pendingOpen: false,
      adoptedSnapshots: new Map(),
      pendingPosition: null,
      pendingReveals: new Map(),
      destroyingWindow: false,
      tearingDown: false,
      openTimeout: null,
      teardownTimeout: null,
    };

    win.on('close', (event) => {
      if (slot.destroyingWindow || this.disposed || this.deps.isQuitting()) return;
      event.preventDefault();
      if (slot.tearingDown) return;
      this.requestCloseFromNative(slot);
    });
    win.on('show', () => this.onNativeVisibilityChanged(slot, true));
    win.on('hide', () => this.onNativeVisibilityChanged(slot, false));
    win.on('closed', () => this.onClosed(slot));
    win.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace) this.onRendererReloadStarted(slot);
    });
    win.webContents.on(
      'did-fail-load',
      (_event, errorCode, errorDescription, _validatedUrl, isMainFrame) => {
        if (isMainFrame && errorCode !== -3) {
          this.invalidateSlot(slot, `load failed (${errorCode}): ${errorDescription}`);
        }
      },
    );
    win.webContents.on('render-process-gone', (_event, details) => {
      this.invalidateSlot(slot, `renderer process gone: ${details.reason}`);
    });
    return slot;
  }

  private deliverAssignment(
    slot: WindowSlot,
    revealTabId?: string,
    revealStatePatch?: Record<string, unknown>,
  ): void {
    if (!slot.assignment || slot.win.isDestroyed()) return;
    if (!slot.rendererReady) return;
    slot.assignmentDelivered = true;
    const payload: SidebarTabWindowAssignmentPayload = {
      ...slot.assignment,
      handoff: reloadHandoff(slot),
      ...(revealTabId ? { revealTabId } : {}),
      ...(revealStatePatch ? { revealStatePatch } : {}),
    };
    this.deps.sendToWindow(slot.win, SIDEBAR_TAB_WINDOW_ASSIGNED_CHANNEL, payload);
  }

  private showAndFocus(slot: WindowSlot): void {
    this.clearOpenTimeout(slot);
    slot.pendingOpen = false;
    if (slot.win.isDestroyed()) return;
    if (slot.pendingPosition) {
      const point = slot.pendingPosition;
      slot.pendingPosition = null;
      try {
        this.deps.positionWindow?.(slot.win, point);
      } catch (error) {
        this.deps.log.warn('position sidebar tab window failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (slot.win.isMinimized()) slot.win.restore();
    slot.win.show();
    broadcastWindowHiddenState(slot.win);
    slot.win.focus();
    slot.visible = true;
    this.deps.sendToWindow(slot.win, SIDEBAR_TAB_WINDOW_VISIBILITY_CHANGED_CHANNEL, {
      visible: true,
    });
    this.broadcast();
  }

  private onNativeVisibilityChanged(slot: WindowSlot, visible: boolean): void {
    if (slot.win.isDestroyed() || slot.destroyingWindow || slot.tearingDown || this.disposed) return;
    if (slot.visible === visible && !slot.pendingOpen) return;
    slot.visible = visible;
    if (visible) slot.pendingOpen = false;
    try {
      this.deps.sendToWindow(slot.win, SIDEBAR_TAB_WINDOW_VISIBILITY_CHANGED_CHANNEL, {
        visible,
      });
    } catch {
    }
    if (slot.assignment) this.broadcast();
  }

  private requestCloseFromNative(slot: WindowSlot): void {
    if (!slot.assignment) {
      this.disposeSlot(slot);
      return;
    }
    if (slot.rendererReady) {
      this.deps.sendToWindow(slot.win, SIDEBAR_TAB_WINDOW_CLOSE_REQUESTED_CHANNEL, undefined);
      return;
    }
    this.finishSlot(slot, 'merge');
  }

  private captureReturn(
    slot: WindowSlot,
    { sessionId, tabId }: SidebarTabWindowTabRef,
    reason: SidebarTabReturnedPayload['reason'],
    snapshot = slot.adoptedSnapshots.get(tabId) ?? null,
  ): SidebarTabReturnedPayload {
    const preview = slot.pendingReveals.get(tabId)?.statePatch?.pluginPreviewNavigation;
    return {
      sessionId, tabId, reason,
      snapshot: snapshotBoundTo(snapshot, tabId, sessionId),
      ...(preview ? { preview } : {}),
    };
  }

  private finishSlot(slot: WindowSlot, reason: SidebarTabReturnedPayload['reason']): void {
    const assignment = slot.assignment;
    const returns = assignment?.tabs.map((tab) => this.captureReturn(slot, tab, reason)) ?? [];
    if (reason === 'crash' || !slot.rendererReady || this.deps.isQuitting()) {
      this.disposeSlot(slot);
    } else {
      this.teardownAndCloseSlot(slot, reason);
    }
    this.broadcast();
    if (!this.deps.isQuitting()) {
      for (const returned of returns) this.deps.notifyTabReturned(returned);
    }
    this.deps.log.info('sidebar tab window finished', {
      windowId: assignment?.windowId,
      tabIds: assignment?.tabs.map((tab) => tab.tabId),
      reason,
    });
  }

  private onClosed(slot: WindowSlot): void {
    const returns = slot.assignment?.tabs.map((tab) => this.captureReturn(slot, tab, 'crash')) ?? [];
    this.clearTimeouts(slot);
    this.tearingDownSlots.delete(slot);
    if (this.spare === slot) this.spare = null;
    const assignment = slot.assignment;
    if (assignment && this.slots.get(assignment.windowId) === slot) {
      this.slots.delete(assignment.windowId);
      for (const tab of assignment.tabs) {
        if (this.tabToWindow.get(tab.tabId)?.windowId === assignment.windowId) {
          this.tabToWindow.delete(tab.tabId);
        }
        this.tabTopicKeys.delete(tab.tabId);
      }
    }
    if (slot.destroyingWindow || slot.tearingDown || this.deps.isQuitting()) return;
    if (assignment) {
      this.broadcast();
      for (const returned of returns) this.deps.notifyTabReturned(returned);
    }
  }

  private scheduleOpenFallback(slot: WindowSlot): void {
    this.clearOpenTimeout(slot);
    slot.openTimeout = setTimeout(() => {
      slot.openTimeout = null;
      if (slot.win.isDestroyed() || !slot.pendingOpen) return;
      if (!slot.rendererReady) {
        this.invalidateSlot(slot, 'renderer readiness timed out');
        return;
      }
      if (!slot.visible) this.showAndFocus(slot);
    }, DEFAULT_OPEN_TIMEOUT_MS);
    slot.openTimeout.unref?.();
  }

  private clearOpenTimeout(slot: WindowSlot): void {
    if (!slot.openTimeout) return;
    clearTimeout(slot.openTimeout);
    slot.openTimeout = null;
  }

  private clearTeardownTimeout(slot: WindowSlot): void {
    if (!slot.teardownTimeout) return;
    clearTimeout(slot.teardownTimeout);
    slot.teardownTimeout = null;
  }

  private tearingDownSlotForSender(sender: WebContents): WindowSlot | null {
    for (const slot of this.tearingDownSlots) {
      if (!slot.win.isDestroyed() && slot.win.webContents === sender) return slot;
    }
    return null;
  }

  private scheduleSpareReplenish(): void {
    if (this.deps.enableSpareReplenish === false || this.disposed || this.replenishTimer) return;
    this.replenishTimer = setTimeout(() => {
      this.replenishTimer = null;
      this.prewarm();
    }, SPARE_REPLENISH_DELAY_MS);
    this.replenishTimer.unref?.();
  }

  private clearReplenishTimer(): void {
    if (!this.replenishTimer) return;
    clearTimeout(this.replenishTimer);
    this.replenishTimer = null;
  }

  private onRendererReloadStarted(slot: WindowSlot): void {
    if (slot.win.isDestroyed()) return;
    if (slot.tearingDown) {
      this.deps.log.warn('sidebar tab window reloaded during teardown, forcing destroy', {
        windowId: slot.assignment?.windowId ?? null,
      });
      this.disposeSlot(slot);
      return;
    }
    for (const [id, snapshot] of slot.adoptedSnapshots) slot.handoffSnapshots.set(id, snapshot);
    slot.rendererReady = false;
    slot.presentationReady = false;
    slot.assignmentDelivered = false;
    for (const { tabId } of slot.assignment?.tabs ?? []) {
      const binding = this.tabToWindow.get(tabId);
      if (binding) binding.returning = undefined;
    }
    if (slot.assignment && (slot.visible || slot.pendingOpen)) {
      slot.pendingOpen = true;
      this.scheduleOpenFallback(slot);
    }
  }

  private invalidateSlot(slot: WindowSlot, reason: string): void {
    if (slot.win.isDestroyed()) return;
    if (slot.tearingDown) {
      this.deps.log.warn('sidebar tab window invalidated during teardown, forcing destroy', {
        windowId: slot.assignment?.windowId ?? null,
        reason,
      });
      this.disposeSlot(slot);
      return;
    }
    if (!slot.assignment) {
      this.deps.log.warn('sidebar tab spare window invalidated', { reason });
      this.disposeSlot(slot);
      if (this.spareRecoveryAttempts >= MAX_SPARE_RECOVERY_ATTEMPTS) {
        this.deps.log.error('sidebar tab spare window recovery exhausted', { reason });
        return;
      }
      this.spareRecoveryAttempts += 1;
      this.scheduleSpareReplenish();
      return;
    }
    this.deps.log.warn('sidebar tab window invalidated, returning tabs to sidebar', {
      windowId: slot.assignment.windowId,
      tabIds: slot.assignment.tabs.map((tab) => tab.tabId),
      reason,
    });
    this.finishSlot(slot, 'crash');
  }

  private detachSlotFromTracking(slot: WindowSlot): void {
    this.clearOpenTimeout(slot);
    slot.pendingReveals.clear();
    if (this.spare === slot) this.spare = null;
    const assignment = slot.assignment;
    if (assignment && this.slots.get(assignment.windowId) === slot) {
      this.slots.delete(assignment.windowId);
      for (const tab of assignment.tabs) {
        if (this.tabToWindow.get(tab.tabId)?.windowId === assignment.windowId) {
          this.tabToWindow.delete(tab.tabId);
        }
        this.tabTopicKeys.delete(tab.tabId);
      }
    }
  }

  private teardownAndCloseSlot(slot: WindowSlot, reason: string): void {
    if (slot.tearingDown) return;
    this.detachSlotFromTracking(slot);
    if (
      slot.win.isDestroyed() ||
      slot.win.webContents.isDestroyed() ||
      this.disposed ||
      this.deps.isQuitting() ||
      !slot.rendererReady
    ) {
      this.disposeSlot(slot);
      return;
    }
    slot.tearingDown = true;
    this.tearingDownSlots.add(slot);
    try {
      this.deps.sendToWindow(slot.win, SIDEBAR_TAB_WINDOW_TEARDOWN_CHANNEL, undefined);
    } catch (error) {
      this.deps.log.warn('sidebar tab window teardown dispatch failed, falling back to destroy', {
        windowId: slot.assignment?.windowId ?? null,
        reason,
        error: error instanceof Error ? error.message : String(error),
      });
      this.disposeSlot(slot);
      return;
    }
    this.scheduleTeardownFallback(slot, reason);
  }

  private scheduleTeardownFallback(slot: WindowSlot, reason: string): void {
    this.clearTeardownTimeout(slot);
    slot.teardownTimeout = setTimeout(() => {
      slot.teardownTimeout = null;
      if (!this.tearingDownSlots.has(slot)) return;
      this.deps.log.warn('sidebar tab window teardown timed out, falling back to destroy', {
        windowId: slot.assignment?.windowId ?? null,
        reason,
        timeoutMs: TEARDOWN_TIMEOUT_MS,
      });
      this.disposeSlot(slot);
    }, TEARDOWN_TIMEOUT_MS);
    slot.teardownTimeout.unref?.();
  }

  private disposeSlot(slot: WindowSlot): void {
    this.clearTimeouts(slot);
    this.tearingDownSlots.delete(slot);
    this.detachSlotFromTracking(slot);
    slot.destroyingWindow = true;
    try {
      if (!slot.win.isDestroyed()) slot.win.destroy();
    } catch {
    }
  }

  private clearTimeouts(slot: WindowSlot): void {
    this.clearOpenTimeout(slot);
    slot.pendingReveals.clear();
    this.clearTeardownTimeout(slot);
  }

  private broadcast(): void {
    this.deps.broadcastState(this.getState());
  }
}

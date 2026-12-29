import type { WebContents } from 'electron';

import type {
  RsbBrowserAutomationCursorEvent,
  RsbBrowserAutomationFeedbackEvent,
} from '../../shared/rsbBrowserBridge.js';

interface RegistryLogger {
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
}

export type WebContentsLookup = (id: number) => WebContents | null | undefined;

export interface TabRecord {
  sessionId: string;
  tabId: string;
  webContentsId: number;
}

export interface TabRegistryOptions {
  lookupWebContents: WebContentsLookup;
  logger: RegistryLogger;
}

export type PinChangeListener = (tabId: string, pinned: boolean) => void;
export type AutomationFeedbackListener = (event: RsbBrowserAutomationFeedbackEvent) => void;
export type AutomationControlLease = (() => void) & { isActive?: () => boolean };

export class TabRegistry {
  private readonly previewOpeners = new WeakMap<WebContents, TabRecord>();
  private readonly previewTargets = new Map<string, { webContentsId: number; visible: boolean }>();
  private readonly records = new Map<string, TabRecord>();
  private readonly pinned = new Set<string>();
  private readonly manualPins = new Set<string>();
  private readonly pinLeases = new Map<string, Set<symbol>>();
  private readonly automationControlled = new Set<string>();
  private readonly manualAutomationControl = new Set<string>();
  private readonly automationControlLeases = new Map<string, Set<symbol>>();
  private readonly destroyedCleanup = new Map<string, () => void>();
  private readonly pinListeners = new Set<PinChangeListener>();
  private readonly automationFeedbackListeners = new Set<AutomationFeedbackListener>();
  private readonly reportListeners = new Set<(record: TabRecord) => void>();

  constructor(private readonly opts: TabRegistryOptions) {}

  report(record: TabRecord): void {
    this.detachDestroyedListener(record.tabId);
    this.records.set(record.tabId, record);
    this.attachDestroyedListener(record);
    this.notifyReport(record);
  }

  reportPreviewOpener(record: TabRecord, guest: WebContents, visible: boolean): void {
    const previous = this.previewOpeners.get(guest);
    const current = this.previewTargets.get(record.tabId);
    if (previous?.tabId === record.tabId && current && current.webContentsId !== record.webContentsId) return;
    this.previewOpeners.set(guest, record);
    this.previewTargets.set(record.tabId, { webContentsId: record.webContentsId, visible });
    if (current?.webContentsId !== record.webContentsId) {
      guest.once('destroyed', () => {
        if (this.previewTargets.get(record.tabId)?.webContentsId === record.webContentsId) {
          this.previewTargets.delete(record.tabId);
        }
      });
      this.notifyReport(record);
    }
  }

  private notifyReport(record: TabRecord): void {
    for (const l of this.reportListeners) {
      try {
        l(record);
      } catch (err) {
        this.opts.logger.warn('report listener threw (ignored)', err);
      }
    }
  }

  onReport(listener: (record: TabRecord) => void): () => void {
    this.reportListeners.add(listener);
    return () => this.reportListeners.delete(listener);
  }

  release(tabId: string, expectedWebContentsId?: number): void {
    const record = this.records.get(tabId);
    if (!record) return;
    if (
      expectedWebContentsId !== undefined &&
      record.webContentsId !== expectedWebContentsId
    ) {
      this.opts.logger.info('ignored stale release (webContentsId mismatch)', {
        tabId,
        expected: expectedWebContentsId,
        current: record.webContentsId,
      });
      return;
    }
    this.manualAutomationControl.delete(tabId);
    this.automationControlLeases.delete(tabId);
    const wasControlled = this.automationControlled.delete(tabId);
    if (wasControlled) {
      this.fireAutomationFeedback({ kind: 'control-state', tabId, active: false });
    }
    this.detachDestroyedListener(tabId);
    this.records.delete(tabId);
    this.manualPins.delete(tabId);
    this.pinLeases.delete(tabId);
    if (this.pinned.delete(tabId)) {
      this.firePinChange(tabId, false);
    }
  }

  reconcile(
    liveTabIds: string[],
  ): { dropped: string[]; kept: number; pinnedTabIds: string[]; controlledTabIds: string[] } {
    const liveSet = new Set(liveTabIds);
    const dropped: string[] = [];
    for (const [tabId, record] of this.records) {
      if (liveSet.has(tabId)) continue;
      const wc = this.opts.lookupWebContents(record.webContentsId);
      if (!wc || wc.isDestroyed()) {
        dropped.push(tabId);
      }
    }
    for (const tabId of dropped) {
      this.release(tabId);
    }
    return {
      dropped,
      kept: this.records.size,
      pinnedTabIds: [...this.pinned],
      controlledTabIds: [...this.automationControlled],
    };
  }

  findByWebContentsId(webContentsId: number): TabRecord | null {
    for (const record of this.records.values()) {
      if (record.webContentsId === webContentsId) return record;
    }
    const guest = this.opts.lookupWebContents(webContentsId);
    return guest && !guest.isDestroyed() ? this.previewOpeners.get(guest) ?? null : null;
  }

  getPreviewGuest(tabId: string): WebContents | null {
    const id = this.previewTargets.get(tabId)?.webContentsId;
    if (id === undefined) return null;
    const guest = this.opts.lookupWebContents(id);
    if (guest && !guest.isDestroyed() && this.previewOpeners.get(guest)?.tabId === tabId) return guest;
    this.previewTargets.delete(tabId);
    return null;
  }

  listResourceTargets(): Array<Pick<TabRecord, 'tabId' | 'webContentsId'>> {
    const targets: Array<Pick<TabRecord, 'tabId' | 'webContentsId'>> = this.listAll();
    for (const [tabId, { webContentsId }] of this.previewTargets) {
      if (!this.records.has(tabId)) targets.push({ tabId, webContentsId });
    }
    return targets;
  }

  previewVisibility(tabId: string): boolean | undefined {
    return this.records.has(tabId) ? undefined : this.previewTargets.get(tabId)?.visible;
  }

  getWebContentsByTabId(tabId: string): WebContents | null {
    const record = this.records.get(tabId);
    if (!record) return null;
    const wc = this.opts.lookupWebContents(record.webContentsId);
    if (!wc || wc.isDestroyed()) {
      this.release(tabId);
      return null;
    }
    return wc;
  }

  listAll(): TabRecord[] {
    return [...this.records.values()];
  }

  listBySession(sessionId: string): TabRecord[] {
    return [...this.records.values()].filter((r) => r.sessionId === sessionId);
  }

  pin(tabId: string): boolean {
    if (this.manualPins.has(tabId)) return false;
    this.manualPins.add(tabId);
    if (this.pinned.has(tabId)) return false;
    this.pinned.add(tabId);
    this.firePinChange(tabId, true);
    return true;
  }

  unpin(tabId: string): boolean {
    if (!this.manualPins.delete(tabId)) return false;
    if ((this.pinLeases.get(tabId)?.size ?? 0) > 0) return false;
    if (!this.pinned.delete(tabId)) return false;
    this.firePinChange(tabId, false);
    return true;
  }

  acquirePinLease(tabId: string): () => void {
    const token = Symbol(tabId);
    const leases = this.pinLeases.get(tabId) ?? new Set<symbol>();
    leases.add(token);
    this.pinLeases.set(tabId, leases);
    if (!this.pinned.has(tabId)) {
      this.pinned.add(tabId);
      this.firePinChange(tabId, true);
    }
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const current = this.pinLeases.get(tabId);
      if (!current?.delete(token)) return;
      if (current.size > 0) return;
      this.pinLeases.delete(tabId);
      if (this.manualPins.has(tabId)) return;
      if (this.pinned.delete(tabId)) this.firePinChange(tabId, false);
    };
  }

  isPinned(tabId: string): boolean {
    return this.pinned.has(tabId);
  }

  listPinned(): string[] {
    return [...this.pinned];
  }

  onPinChange(listener: PinChangeListener): () => void {
    this.pinListeners.add(listener);
    return () => this.pinListeners.delete(listener);
  }

  setAutomationControl(tabId: string, active: boolean): boolean {
    if (active) {
      if (this.manualAutomationControl.has(tabId)) return false;
      this.manualAutomationControl.add(tabId);
      if (this.automationControlled.has(tabId)) return false;
      this.automationControlled.add(tabId);
      this.fireAutomationFeedback({ kind: 'control-state', tabId, active: true });
      return true;
    }
    if (!this.manualAutomationControl.delete(tabId)) return false;
    if ((this.automationControlLeases.get(tabId)?.size ?? 0) > 0) return false;
    if (!this.automationControlled.delete(tabId)) return false;
    this.fireAutomationFeedback({ kind: 'control-state', tabId, active: false });
    return true;
  }

  acquireAutomationControlLease(tabId: string): AutomationControlLease {
    const token = Symbol(tabId);
    const leases = this.automationControlLeases.get(tabId) ?? new Set<symbol>();
    leases.add(token);
    this.automationControlLeases.set(tabId, leases);
    if (!this.automationControlled.has(tabId)) {
      this.automationControlled.add(tabId);
      this.fireAutomationFeedback({ kind: 'control-state', tabId, active: true });
    }
    let active = true;
    const release: AutomationControlLease = () => {
      if (!active) return;
      active = false;
      const current = this.automationControlLeases.get(tabId);
      if (!current?.delete(token)) return;
      if (current.size > 0) return;
      this.automationControlLeases.delete(tabId);
      if (this.manualAutomationControl.has(tabId)) return;
      if (this.automationControlled.delete(tabId)) {
        this.fireAutomationFeedback({ kind: 'control-state', tabId, active: false });
      }
    };
    release.isActive = () => active && (this.automationControlLeases.get(tabId)?.has(token) ?? false);
    return release;
  }

  emitAutomationCursor(tabId: string, cursor: RsbBrowserAutomationCursorEvent): void {
    if (!this.automationControlled.has(tabId)) return;
    this.fireAutomationFeedback({ kind: 'cursor', tabId, cursor });
  }

  clearAutomationCursor(tabId: string): void {
    this.fireAutomationFeedback({ kind: 'cursor-clear', tabId });
  }

  isAutomationControlled(tabId: string): boolean {
    return this.automationControlled.has(tabId);
  }

  listAutomationControlled(): string[] {
    return [...this.automationControlled];
  }

  onAutomationFeedback(listener: AutomationFeedbackListener): () => void {
    this.automationFeedbackListeners.add(listener);
    return () => this.automationFeedbackListeners.delete(listener);
  }

  private fireAutomationFeedback(event: RsbBrowserAutomationFeedbackEvent): void {
    for (const listener of this.automationFeedbackListeners) {
      try {
        listener(event);
      } catch (err) {
        this.opts.logger.warn('automation feedback listener threw (ignored)', err);
      }
    }
  }

  private attachDestroyedListener(record: TabRecord): void {
    const wc = this.opts.lookupWebContents(record.webContentsId);
    if (!wc) {
      this.opts.logger.warn('webContents not found at report time', record);
      return;
    }
    const onDestroyed = () => {
      const current = this.records.get(record.tabId);
      if (current && current.webContentsId === record.webContentsId) {
        this.release(record.tabId);
      }
    };
    const onStartNavigation = (
      _event: unknown,
      _url: string,
      isSameDocument: boolean,
      isMainFrame: boolean,
    ) => {
      if (!isMainFrame || isSameDocument) return;
      const current = this.records.get(record.tabId);
      if (
        current
        && current.webContentsId === record.webContentsId
        && this.automationControlled.has(record.tabId)
      ) {
        this.clearAutomationCursor(record.tabId);
      }
    };
    wc.once('destroyed', onDestroyed);
    const hasOn = typeof (wc as unknown as { on?: unknown }).on === 'function';
    if (hasOn) {
      (wc as unknown as { on: (event: string, cb: (...args: unknown[]) => void) => void }).on(
        'did-start-navigation',
        onStartNavigation as (...args: unknown[]) => void,
      );
    }
    this.destroyedCleanup.set(record.tabId, () => {
      try {
        wc.removeListener('destroyed', onDestroyed);
        if (hasOn) {
          wc.removeListener(
            'did-start-navigation',
            onStartNavigation as (...args: unknown[]) => void,
          );
        }
      } catch {
      }
    });
  }

  private detachDestroyedListener(tabId: string): void {
    const cleanup = this.destroyedCleanup.get(tabId);
    if (!cleanup) return;
    this.destroyedCleanup.delete(tabId);
    cleanup();
  }

  private firePinChange(tabId: string, pinned: boolean): void {
    for (const l of this.pinListeners) {
      try {
        l(tabId, pinned);
      } catch (err) {
        this.opts.logger.warn('pin listener threw (ignored)', err);
      }
    }
  }
}

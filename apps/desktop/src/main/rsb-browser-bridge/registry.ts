import type { WebContents } from 'electron';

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
  retentionAllowed?: () => boolean;
}

export type PinChangeListener = (tabId: string, pinned: boolean) => void;

export class TabRegistry {
  private readonly previewOpeners = new WeakMap<WebContents, TabRecord>();
  private readonly previewTargets = new Map<string, { webContentsId: number; visible: boolean }>();
  private readonly records = new Map<string, TabRecord>();
  private readonly pinned = new Set<string>();
  private readonly retained = new Map<string, number>();
  private readonly retentionGenerations = new Map<string, number>();
  private nextRetentionGeneration = 0;
  private readonly revokedGuests = new Set<number>();
  private readonly retentionInvalidatedListeners = new Set<(record: TabRecord) => void>();

  onRetentionInvalidated(listener: (record: TabRecord) => void): () => void {
    this.retentionInvalidatedListeners.add(listener);
    return () => { this.retentionInvalidatedListeners.delete(listener); };
  }

  revokeRetentions(): void {
    for (const record of this.records.values()) {
      this.revokedGuests.add(record.webContentsId);
      for (const listener of this.retentionInvalidatedListeners) listener(record);
    }
    this.retained.clear();
  }

  private readonly lifecycle: Array<{ tabId: string; webContentsId: number; reason: string }> = [];

  lifecycleSnapshot() { return this.lifecycle.map((entry) => ({ ...entry })); }

  isRetained(tabId: string): boolean {
    const record = this.records.get(tabId);
    return !!record && this.retained.get(tabId) === record.webContentsId;
  }

  retentionGeneration(tabId: string): number {
    const generation = this.retentionGenerations.get(tabId);
    if (generation === undefined) throw new Error('RETENTION_TARGET_CHANGED');
    return generation;
  }

  setRetained(sessionId: string, tabId: string, webContentsId: number, retained: boolean): boolean {
    const record = this.records.get(tabId);
    if (this.opts.retentionAllowed?.() === false || this.revokedGuests.has(webContentsId)) throw new Error('RETENTION_REVOKED');
    if (!record || record.sessionId !== sessionId || record.webContentsId !== webContentsId || !this.getWebContentsByTabId(tabId)) {
      throw new Error('RETENTION_TARGET_CHANGED');
    }
    if (retained) {
      if (!this.retained.has(tabId) && this.retained.size >= 5) throw new Error('RETENTION_CAPACITY');
      this.retained.set(tabId, webContentsId);
    } else this.retained.delete(tabId);
    return this.isRetained(tabId);
  }

  private readonly manualPins = new Set<string>();
  private readonly pinLeases = new Map<string, Set<symbol>>();
  private readonly destroyedCleanup = new Map<string, () => void>();
  private readonly pinListeners = new Set<PinChangeListener>();
  private readonly reportListeners = new Set<(record: TabRecord) => void>();

  constructor(private readonly opts: TabRegistryOptions) {}

  report(record: TabRecord): void {
    const previous = this.records.get(record.tabId);
    if (previous && previous.sessionId !== record.sessionId) throw new Error('TAB_SOURCE_MISMATCH');
    if (previous && previous.webContentsId !== record.webContentsId) this.release(record.tabId, previous.webContentsId, 'guest-replaced');
    this.detachDestroyedListener(record.tabId);
    this.records.set(record.tabId, record);
    if (!this.retentionGenerations.has(record.tabId)) {
      this.retentionGenerations.set(record.tabId, ++this.nextRetentionGeneration);
    }
    this.attachDestroyedListener(record);
    if (previous && previous.webContentsId !== record.webContentsId) {
      this.firePinChange(record.tabId, this.isPinned(record.tabId));
    }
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

  release(tabId: string, expectedWebContentsId?: number, reason = 'explicit-release'): void {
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
    this.lifecycle.push({ tabId, webContentsId: record.webContentsId, reason });
    if (this.lifecycle.length > 100) this.lifecycle.shift();
    this.retained.delete(tabId);
    this.revokedGuests.delete(record.webContentsId);
    this.detachDestroyedListener(tabId);
    this.records.delete(tabId);
    this.retentionGenerations.delete(tabId);
    this.manualPins.delete(tabId);
    this.pinLeases.delete(tabId);
    if (this.pinned.delete(tabId)) {
      this.firePinChange(tabId, false);
    }
  }

  reconcile(liveTabIds: string[]): { dropped: string[]; kept: number; pinnedTabIds: string[] } {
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
      this.release(tabId, undefined, 'reconcile');
    }
    return {
      dropped,
      kept: this.records.size,
      pinnedTabIds: [...this.pinned],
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
      this.release(tabId, record.webContentsId, 'guest-destroyed');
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

  private attachDestroyedListener(record: TabRecord): void {
    const wc = this.opts.lookupWebContents(record.webContentsId);
    if (!wc) {
      this.opts.logger.warn('webContents not found at report time', record);
      return;
    }
    const onDestroyed = () => {
      const current = this.records.get(record.tabId);
      if (current && current.webContentsId === record.webContentsId) {
        this.release(record.tabId, record.webContentsId, 'guest-destroyed');
      }
    };
    const onProcessGone = () => {
      const current = this.records.get(record.tabId);
      if (current?.webContentsId !== record.webContentsId) return;
      this.retained.delete(record.tabId);
      this.retentionGenerations.set(record.tabId, ++this.nextRetentionGeneration);
      this.lifecycle.push({ tabId: record.tabId, webContentsId: record.webContentsId, reason: 'guest-crashed' });
      if (this.lifecycle.length > 100) this.lifecycle.shift();
      for (const listener of this.retentionInvalidatedListeners) listener(current);
    };
    wc.once('destroyed', onDestroyed);
    wc.on('render-process-gone', onProcessGone);
    this.destroyedCleanup.set(record.tabId, () => {
      try {
        wc.removeListener('destroyed', onDestroyed);
        wc.removeListener('render-process-gone', onProcessGone);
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

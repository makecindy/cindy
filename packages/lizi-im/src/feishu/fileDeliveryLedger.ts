export interface FileDeliveryReceipt { ok: boolean; messageId?: string; reason?: string }
export interface UnknownTopicReceipt { key: string; digest: string; messageId?: string }
export class UnknownTopicReceipts {
  constructor(private readonly storage: { read(): string | null; write(value: string): void }) {}
  private read(): UnknownTopicReceipt[] {
    const raw = this.storage.read();
    if (raw !== null && raw.length > 2 * 1024 * 1024) throw new Error('DELIVERY_STORAGE_INVALID');
    const data = raw === null ? { version: 1, entries: [] } : JSON.parse(raw);
    if (data?.version !== 1 || !Array.isArray(data.entries) || data.entries.length > 4096 ||
        data.entries.some((e: UnknownTopicReceipt) => !e || typeof e.key !== 'string' ||
          !/^[a-f0-9]{64}$/.test(e.key) || typeof e.digest !== 'string' || !/^[a-f0-9]{64}$/.test(e.digest) ||
          (e.messageId !== undefined && (typeof e.messageId !== 'string' || e.messageId.length > 256 || !/^om_[A-Za-z0-9_-]+$/.test(e.messageId)))) ||
        new Set(data.entries.map((e: UnknownTopicReceipt) => e.key)).size !== data.entries.length) {
      throw new Error('DELIVERY_STORAGE_INVALID');
    }
    return data.entries;
  }
  get(key: string): UnknownTopicReceipt | undefined { return this.read().find(entry => entry.key === key); }
  put(entry: UnknownTopicReceipt): void {
    const entries = this.read();
    const index = entries.findIndex(current => current.key === entry.key);
    if (index < 0) {
      if (entries.length >= 4096) throw new Error('DELIVERY_STORAGE_FULL');
      entries.push(entry);
    } else entries[index] = entry;
    this.storage.write(JSON.stringify({ version: 1, entries }));
  }
  remove(...keys: string[]): void {
    const removed = new Set(keys);
    this.storage.write(JSON.stringify({ version: 1, entries: this.read().filter(entry => !removed.has(entry.key)) }));
  }
  removeVerifiedMessage(messageId: string): void {
    this.storage.write(JSON.stringify({ version: 1, entries: this.read().filter(entry => entry.messageId !== messageId) }));
  }
}
export interface FileDeliveryPayload {
  sessionId: string; lane: string; root: string; name: string; filePath: string;
  identity: string; digest: string; base64: string; createdAt: number;
}
export interface FileDeliveryEntry {
  key: string;
  state: 'pending' | 'sending' | 'sent' | 'uncertain';
  messageId?: string;
  reason?: string;
  payload?: FileDeliveryPayload;
}
export class FileDeliveryLedger {
  private tail: Promise<unknown> = Promise.resolve();
  private readonly safeRollbacks = new Map<string, { reason: string; assertStorageCurrent: () => void }>();
  constructor(private readonly storage: {
    read(): string | null;
    write(value: string): void;
    readReceipt?(key: string): string | null;
    writeReceipt?(key: string, messageId: string): void;
  }) {}
  private read(): { version: number; entries: FileDeliveryEntry[] } {
    const raw = this.storage.read();
    const ledger = raw ? JSON.parse(raw) : { version: 1, entries: [] };
    if (![1, 2].includes(ledger?.version) || !Array.isArray(ledger.entries) || ledger.entries.length > 4096 ||
        ledger.entries.some((e: FileDeliveryEntry) => !e || typeof e.key !== 'string' ||
          !['pending', 'sending', 'sent', 'uncertain'].includes(e.state) ||
          (e.messageId !== undefined && (typeof e.messageId !== 'string' || !e.messageId)))) {
      throw new Error('DELIVERY_STORAGE_INVALID');
    }
    if (new Set(ledger.entries.map((e: FileDeliveryEntry) => e.key)).size !== ledger.entries.length)
      throw new Error('DELIVERY_STORAGE_INVALID');
    return ledger;
  }
  private compact(ledger: { version: number; entries: FileDeliveryEntry[] }): boolean {
    let changed = false;
    let archived = 0;
    ledger.entries = ledger.entries.filter(entry => {
      if (archived < 32 && entry.state === 'sent' && entry.messageId && this.storage.writeReceipt && this.storage.readReceipt) {
        this.storage.writeReceipt(entry.key, entry.messageId);
        if (this.storage.readReceipt(entry.key) !== entry.messageId) throw new Error('DELIVERY_STORAGE_FAILED');
        changed = true;
        archived++;
        ledger.version = 2;
        return false;
      }
      if (entry.payload?.base64 && Date.now() - entry.payload.createdAt > 24 * 60 * 60 * 1000) {
        entry.payload.base64 = '';
        changed = true;
      }
      return true;
    });
    return changed;
  }
  private safeRetryReason(entry: FileDeliveryEntry): string | undefined {
    const rollback = this.safeRollbacks.get(entry.key);
    if (!rollback) return;
    if (entry.state !== 'sending' || entry.messageId) {
      this.safeRollbacks.delete(entry.key);
      return;
    }
    try {
      rollback.assertStorageCurrent();
    } catch {
      this.safeRollbacks.delete(entry.key);
      return;
    }
    return rollback.reason;
  }
  pending(): Promise<FileDeliveryEntry[]> {
    return this.recoveryEntries().then(entries => entries.filter(e => e.state === 'pending' && e.payload));
  }
  recoveryEntries(): Promise<FileDeliveryEntry[]> {
    const run = this.tail.then(() => {
      const ledger = this.read();
      let changed = this.compact(ledger);
      const entries: FileDeliveryEntry[] = [];
      for (const entry of ledger.entries) {
        const reason = this.safeRetryReason(entry);
        if (reason !== undefined) {
          entries.push({ ...entry, state: 'pending', reason });
          continue;
        }
        if (entry.state === 'sending') { entry.state = 'uncertain'; entry.reason = 'DELIVERY_UNKNOWN'; changed = true; }
        if (entry.state !== 'sent') entries.push(entry);
      }
      if (changed) this.storage.write(JSON.stringify(ledger));
      return entries;
    });
    this.tail = run.catch(() => undefined);
    return run;
  }
  reconcile(key: string, assertCurrent: () => void, verify: (entry: FileDeliveryEntry) => Promise<boolean>): Promise<FileDeliveryReceipt> {
    const run = this.tail.then(async () => {
      assertCurrent();
      const ledger = this.read();
      const archived = this.storage.readReceipt?.(key);
      if (archived) return { ok: true, messageId: archived };
      const entry = ledger.entries.find(e => e.key === key);
      if (entry?.state === 'sent' && entry.messageId) return { ok: true, messageId: entry.messageId };
      if (!entry?.messageId || !['sending', 'uncertain'].includes(entry.state))
        return { ok: false, reason: 'DELIVERY_UNKNOWN' };
      let verified = false;
      try { verified = await verify(structuredClone(entry)); } catch { }
      assertCurrent();
      if (!verified) return { ok: false, reason: 'DELIVERY_UNKNOWN' };
      entry.state = 'sent'; delete entry.reason; delete entry.payload;
      this.storage.write(JSON.stringify(ledger));
      return { ok: true, messageId: entry.messageId };
    });
    this.tail = run.catch(() => undefined);
    return run;
  }
  deliver(key: string, assertCurrent: () => void, send: () => Promise<FileDeliveryReceipt>, payload?: FileDeliveryPayload, assertStorageCurrent: () => void = assertCurrent): Promise<FileDeliveryReceipt> {
    const run = this.tail.then(async () => {
      assertCurrent();
      const ledger = this.read();
      const save = () => { assertCurrent(); this.storage.write(JSON.stringify(ledger)); };
      if (this.compact(ledger)) save();
      const archived = this.storage.readReceipt?.(key);
      if (archived) return { ok: true, messageId: archived };
      let entry = ledger.entries.find(e => e.key === key);
      const canRetry = entry !== undefined && this.safeRetryReason(entry) !== undefined;
      if (entry?.state === 'sent') return entry.messageId
        ? { ok: true, messageId: entry.messageId } : { ok: false, reason: 'DELIVERY_UNKNOWN' };
      if (!canRetry && (entry?.state === 'sending' || entry?.state === 'uncertain')) {
        entry.state = 'uncertain'; save();
        return { ok: false, reason: 'DELIVERY_UNKNOWN' };
      }
      const refreshPayload = payload && !entry?.payload?.base64;
      if (refreshPayload && (payload.base64.length > 42 * 1024 * 1024 ||
        ledger.entries.reduce((n, e) => n + (e.payload?.base64.length ?? 0), 0) + payload.base64.length > 64 * 1024 * 1024)) {
        throw new Error('DELIVERY_STORAGE_FULL');
      }
      if (!entry) {
        if (ledger.entries.length >= 4096) throw new Error('DELIVERY_STORAGE_FULL');
        entry = { key, state: 'pending', ...(payload ? { payload } : {}) };
        ledger.entries.push(entry); save();
      } else if (refreshPayload) {
        entry.payload = payload;
        save();
      }
      entry.state = 'sending'; save();
      this.safeRollbacks.delete(key);
      let receipt: FileDeliveryReceipt;
      try { receipt = await send(); }
      catch { receipt = { ok: false, reason: 'DELIVERY_UNKNOWN' }; }
      if (receipt.ok && receipt.messageId) {
        entry.state = 'sent'; entry.messageId = receipt.messageId; delete entry.reason; delete entry.payload;
      } else {
        if (receipt.messageId) entry.messageId = receipt.messageId;
        const safeToRetry = !receipt.messageId && (/^SEND_REJECTED:[1-9][0-9]*$/.test(receipt.reason ?? '') || ['UPLOAD_FAIL', 'NOT_FOUND', 'EMPTY', 'TOO_LARGE', 'PERMISSION_DENIED', 'NO_ACTIVE_FEISHU_SCOPE'].includes(receipt.reason ?? ''));
        entry.state = safeToRetry ? 'pending' : 'uncertain';
        entry.reason = safeToRetry ? receipt.reason : 'DELIVERY_UNKNOWN';
        receipt = { ok: false, reason: entry.reason };
      }
      assertStorageCurrent();
      try {
        this.storage.write(JSON.stringify(ledger));
      } catch (error) {
        if (entry.state === 'pending' && entry.reason !== undefined) {
          this.safeRollbacks.set(key, { reason: entry.reason, assertStorageCurrent });
        }
        throw error;
      }
      return receipt;
    });
    this.tail = run.catch(() => undefined);
    return run;
  }
}

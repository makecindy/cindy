import {
  BACKOFF_STEPS_MS,
  DEDUPE_WINDOW_MS,
  ERROR_FLUSH_DEBOUNCE_MS,
  MAX_BATCH_BYTES,
  MAX_BATCH_EVENTS,
  MAX_MEMORY_QUEUE,
  MAX_META_KEYS,
  MAX_PERSISTED_BYTES,
  MAX_PERSISTED_QUEUE,
  MAX_RETRY_AFTER_MS,
  PERIODIC_FLUSH_MS,
  REPEAT_COUNT_META_KEY,
  sanitizeMeta,
  sanitizeStructuredDiagnosticEvent,
  truncateDiagnosticText,
  utf8ByteLength,
  type StructuredDiagnosticEvent,
  type StructuredDiagnosticEventInput,
  type StructuredDiagnosticMeta,
  type StructuredDiagnosticMetaValue,
} from './diagnosticEventSchema.js';

export const DIAGNOSTIC_QUEUE_STORAGE_KEY = 'cindy.structuredDiagnostics.queue.v1';
export const ANONYMOUS_DIAGNOSTIC_SCOPE = 'anonymous';
export const PENDING_DIAGNOSTIC_SCOPE = 'pending';
export const DIAGNOSTIC_SEND_TIMEOUT_MS = 30_000;
export const DIAGNOSTIC_PERMISSION_TIMEOUT_MS = 5_000;

export interface StructuredDiagnosticQueueEntry {
  id: string;
  buildVersion: string;
  clientSessionId: string;
  accountScope: string;
  event: StructuredDiagnosticEvent;
}

export interface DiagnosticQueueStorage {
  getItem(key: string): string | null | undefined | Promise<string | null | undefined>;
  setItem(key: string, value: string): void | Promise<void>;
  removeItem(key: string): void | Promise<void>;
}

export type StructuredDiagnosticFlushReason = 'error' | 'periodic' | 'manual' | 'online' | 'retry' | 'drain';

export interface StructuredDiagnosticBatchContext {
  locale: string | null;
  platform: StructuredDiagnosticMeta | null;
}

export interface StructuredDiagnosticBatch {
  batchId: string;
  reason: StructuredDiagnosticFlushReason;
  buildVersion: string;
  clientSessionId: string;
  accountScope: string;
  entryIds: string[];
  events: StructuredDiagnosticEvent[];
  byteLength: number;
  context: StructuredDiagnosticBatchContext;
}

export type StructuredDiagnosticSendResult =
  | { ok: true }
  | { ok: false; status?: number; retryAfter?: string | number | null; error?: string };

export type DiagnosticUploadPermission = 'allowed' | 'denied' | 'unknown';

export type DiagnosticTimerCancel = () => void;

export interface StructuredDiagnosticsReporterDeps {
  storage: DiagnosticQueueStorage;
  storageKey?: string;
  sendBatch(batch: StructuredDiagnosticBatch): Promise<StructuredDiagnosticSendResult>;
  getAuthScope(): string | null | undefined;
  getOnline(): boolean;
  getBuildVersion(): string;
  getRoute(): string | null | undefined;
  getLocale(): string | null | undefined;
  getPlatformMeta(): Record<string, unknown> | null | undefined;
  canUpload?(): DiagnosticUploadPermission | Promise<DiagnosticUploadPermission>;
  beforeFlush?(): boolean | void | Promise<boolean | void>;
  now(): number;
  randomId(): string;
  scheduleTimer(callback: () => void, delayMs: number): DiagnosticTimerCancel;
  enabled: boolean;
}

export interface StructuredDiagnosticsStatus {
  enabled: boolean;
  pendingCount: number;
  uploading: boolean;
  lastUploadedAt: number | null;
  lastBatchId: string | null;
  lastError: string | null;
}

export type StructuredDiagnosticFlushResult =
  | { kind: 'uploaded'; batchId: string; count: number }
  | { kind: 'dropped-poison'; batchId: string }
  | { kind: 'failed'; batchId: string; retryInMs: number; status?: number }
  | { kind: 'disabled' | 'busy' | 'offline' | 'backoff' | 'retry-after' | 'denied' | 'unknown' | 'auth-pending' | 'empty' | 'cancelled' };

export interface SelectBoundedBatchOptions {
  maxEvents?: number;
  maxBytes?: number;
  excludeIds?: ReadonlySet<string>;
}

export interface BoundedBatchSelection {
  buildVersion: string;
  clientSessionId: string;
  accountScope: string;
  entryIds: string[];
  events: StructuredDiagnosticEvent[];
  byteLength: number;
}

const SIGNATURE_META_KEYS = ['service', 'code', 'disposition', 'region', 'action', 'wasOpen', 'phase', 'channel', 'kind', 'reason'] as const;

function eventsByteLength(events: readonly StructuredDiagnosticEvent[]): number {
  return utf8ByteLength(JSON.stringify(events));
}

function withoutKey<T extends object, K extends keyof T>(value: T, key: K): Omit<T, K> {
  const copy = { ...value };
  delete copy[key];
  return copy;
}

function shrinkEventToFit(event: StructuredDiagnosticEvent, maxBytes: number): StructuredDiagnosticEvent {
  const fits = (candidate: StructuredDiagnosticEvent) => eventsByteLength([candidate]) <= maxBytes;
  let candidate: StructuredDiagnosticEvent = { ...event };
  while (!fits(candidate) && candidate.stack !== undefined) {
    const half = Math.floor(candidate.stack.length / 2);
    candidate = half > 16
      ? { ...candidate, stack: truncateDiagnosticText(candidate.stack, half) }
      : withoutKey(candidate, 'stack');
  }
  while (!fits(candidate) && candidate.message.length > 16) {
    candidate = { ...candidate, message: truncateDiagnosticText(candidate.message, Math.floor(candidate.message.length / 2)) };
  }
  if (!fits(candidate) && candidate.meta) {
    const repeat = candidate.meta[REPEAT_COUNT_META_KEY];
    candidate = typeof repeat === 'number'
      ? { ...candidate, meta: { [REPEAT_COUNT_META_KEY]: repeat } }
      : withoutKey(candidate, 'meta');
  }
  if (!fits(candidate)) {
    candidate = { ts: event.ts, level: event.level, category: event.category, message: '', ...(event.code ? { code: event.code } : {}) };
  }
  return candidate;
}

export function selectBoundedBatch(
  entries: readonly StructuredDiagnosticQueueEntry[],
  options: SelectBoundedBatchOptions = {},
): BoundedBatchSelection | null {
  const maxEvents = Math.max(1, Math.min(options.maxEvents ?? MAX_BATCH_EVENTS, MAX_BATCH_EVENTS));
  const maxBytes = Math.max(256, Math.min(options.maxBytes ?? MAX_BATCH_BYTES, MAX_BATCH_BYTES));
  const exclude = options.excludeIds;
  const head = entries.find((entry) => !exclude?.has(entry.id));
  if (!head) return null;
  const selection: BoundedBatchSelection = {
    buildVersion: head.buildVersion,
    clientSessionId: head.clientSessionId,
    accountScope: head.accountScope,
    entryIds: [],
    events: [],
    byteLength: 2,
  };
  for (const entry of entries) {
    if (selection.events.length >= maxEvents) break;
    if (exclude?.has(entry.id)) continue;
    if (
      entry.buildVersion !== head.buildVersion
      || entry.clientSessionId !== head.clientSessionId
      || entry.accountScope !== head.accountScope
    ) {
      continue;
    }
    const separator = selection.events.length > 0 ? 1 : 0;
    const eventBytes = utf8ByteLength(JSON.stringify(entry.event));
    if (selection.byteLength + separator + eventBytes > maxBytes) {
      if (selection.events.length > 0) break;
      const shrunk = shrinkEventToFit(entry.event, maxBytes);
      selection.entryIds.push(entry.id);
      selection.events.push(shrunk);
      selection.byteLength = eventsByteLength(selection.events);
      break;
    }
    selection.entryIds.push(entry.id);
    selection.events.push(entry.event);
    selection.byteLength += separator + eventBytes;
  }
  return selection;
}

export function parseRetryAfterMs(value: unknown, nowMs: number): number | null {
  let delay: number | null = null;
  if (typeof value === 'number' && !Number.isNaN(value)) {
    delay = value * 1000;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      delay = Number(trimmed) * 1000;
    } else if (trimmed) {
      const at = Date.parse(trimmed);
      if (Number.isFinite(at)) delay = at - nowMs;
    }
  }
  if (delay === null || Number.isNaN(delay) || delay <= 0) return null;
  return Math.min(Math.ceil(delay), MAX_RETRY_AFTER_MS);
}

function sameSignature(left: StructuredDiagnosticQueueEntry, right: StructuredDiagnosticQueueEntry): boolean {
  if (
    left.buildVersion !== right.buildVersion
    || left.clientSessionId !== right.clientSessionId
    || left.accountScope !== right.accountScope
  ) {
    return false;
  }
  const a = left.event;
  const b = right.event;
  if (
    a.category !== b.category
    || a.level !== b.level
    || a.code !== b.code
    || a.message !== b.message
    || a.peerId !== b.peerId
  ) {
    return false;
  }
  return SIGNATURE_META_KEYS.every((key) => a.meta?.[key] === b.meta?.[key]);
}

function withRepeatCount(meta: StructuredDiagnosticMeta | undefined, repeatCount: number): StructuredDiagnosticMeta {
  const next: StructuredDiagnosticMeta = { ...(meta ?? {}) };
  next[REPEAT_COUNT_META_KEY] = repeatCount;
  const keys = Object.keys(next);
  if (keys.length > MAX_META_KEYS) {
    const removable = keys.filter(
      (key) => key !== REPEAT_COUNT_META_KEY && !(SIGNATURE_META_KEYS as readonly string[]).includes(key),
    );
    for (const key of removable.reverse()) {
      if (Object.keys(next).length <= MAX_META_KEYS) break;
      delete next[key];
    }
  }
  return next;
}

function restoreQueueEntry(value: unknown): StructuredDiagnosticQueueEntry | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const isShortString = (item: unknown): item is string => typeof item === 'string' && item.length > 0 && item.length <= 128;
  if (!isShortString(raw.id) || !isShortString(raw.buildVersion) || !isShortString(raw.clientSessionId) || !isShortString(raw.accountScope)) {
    return null;
  }
  const event = sanitizeStructuredDiagnosticEvent(raw.event);
  if (!event) return null;
  return { id: raw.id, buildVersion: raw.buildVersion, clientSessionId: raw.clientSessionId, accountScope: raw.accountScope, event };
}

export function serializePersistedDiagnosticQueue(entries: readonly StructuredDiagnosticQueueEntry[]): string | null {
  const kept: string[] = [];
  const envelopeBytes = utf8ByteLength('{"v":1,"entries":[]}');
  let bytes = envelopeBytes;
  for (let index = entries.length - 1; index >= 0 && kept.length < MAX_PERSISTED_QUEUE; index -= 1) {
    const encoded = JSON.stringify(entries[index]);
    const nextBytes = bytes + utf8ByteLength(encoded) + (kept.length > 0 ? 1 : 0);
    if (nextBytes > MAX_PERSISTED_BYTES) {
      if (kept.length === 0) continue;
      break;
    }
    kept.push(encoded);
    bytes = nextBytes;
  }
  if (kept.length === 0) return null;
  return `{"v":1,"entries":[${kept.reverse().join(',')}]}`;
}

export function restorePersistedDiagnosticQueue(raw: string | null | undefined): StructuredDiagnosticQueueEntry[] {
  if (typeof raw !== 'string' || !raw || utf8ByteLength(raw) > MAX_PERSISTED_BYTES * 2) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || (parsed as { v?: unknown }).v !== 1) return [];
    const list = (parsed as { entries?: unknown }).entries;
    if (!Array.isArray(list)) return [];
    const restored: StructuredDiagnosticQueueEntry[] = [];
    for (const item of list.slice(-MAX_PERSISTED_QUEUE)) {
      const entry = restoreQueueEntry(item);
      if (entry) restored.push(entry);
    }
    return restored;
  } catch {
    return [];
  }
}

export interface RecordStructuredDiagnosticOptions {
  flushImmediately?: boolean;
}

export class StructuredDiagnosticsReporter {
  private readonly deps: StructuredDiagnosticsReporterDeps;
  private readonly storageKey: string;
  private readonly clientSessionId: string;
  private enabled: boolean;
  private disposed = false;
  private queue: StructuredDiagnosticQueueEntry[] = [];
  private readonly inFlightEntryIds = new Set<string>();
  private uploading = false;
  private queueGeneration = 0;
  private backoffIndex = 0;
  private nextAttemptAt = 0;
  private serverRetryAfterDeadline = 0;
  private batchEventLimit = MAX_BATCH_EVENTS;
  private hydrated = false;
  private hydrating: Promise<void> | null = null;
  private persistChain: Promise<void> = Promise.resolve();
  private persistQueued = false;
  private lastUploadedAt: number | null = null;
  private lastBatchId: string | null = null;
  private lastError: string | null = null;
  private errorTimer: DiagnosticTimerCancel | null = null;
  private periodicTimer: DiagnosticTimerCancel | null = null;
  private retryTimer: DiagnosticTimerCancel | null = null;
  private readonly listeners = new Set<(status: StructuredDiagnosticsStatus) => void>();

  constructor(deps: StructuredDiagnosticsReporterDeps) {
    this.deps = deps;
    this.storageKey = deps.storageKey ?? DIAGNOSTIC_QUEUE_STORAGE_KEY;
    this.clientSessionId = truncateDiagnosticText(String(deps.randomId()), 64);
    this.enabled = deps.enabled === true;
  }

  getClientSessionId(): string {
    return this.clientSessionId;
  }

  async start(): Promise<void> {
    if (this.disposed) return;
    if (!this.enabled) {
      await this.removePersisted();
      return;
    }
    this.armPeriodic();
    await this.hydrate();
  }

  getStatus(): StructuredDiagnosticsStatus {
    return {
      enabled: this.enabled,
      pendingCount: this.queue.length,
      uploading: this.uploading,
      lastUploadedAt: this.lastUploadedAt,
      lastBatchId: this.lastBatchId,
      lastError: this.lastError,
    };
  }

  subscribeStatus(listener: (status: StructuredDiagnosticsStatus) => void): () => void {
    this.listeners.add(listener);
    listener(this.getStatus());
    return () => {
      this.listeners.delete(listener);
    };
  }

  peekQueue(): readonly StructuredDiagnosticQueueEntry[] {
    return this.queue.map((entry) => ({ ...entry, event: { ...entry.event, ...(entry.event.meta ? { meta: { ...entry.event.meta } } : {}) } }));
  }

  reconcileQueue(
    transform: (entry: StructuredDiagnosticQueueEntry) => StructuredDiagnosticEventInput | null | undefined,
  ): boolean {
    if (this.disposed || this.queue.length === 0) return false;
    let changed = false;
    const next: StructuredDiagnosticQueueEntry[] = [];
    for (const entry of this.queue) {
      if (this.inFlightEntryIds.has(entry.id)) {
        next.push(entry);
        continue;
      }
      const snapshot: StructuredDiagnosticQueueEntry = {
        ...entry,
        event: { ...entry.event, ...(entry.event.meta ? { meta: { ...entry.event.meta } } : {}) },
      };
      const decision = transform(snapshot);
      if (decision === undefined) {
        next.push(entry);
        continue;
      }
      if (decision === null) {
        changed = true;
        continue;
      }
      const raw: StructuredDiagnosticEventInput = { ...decision, ts: decision.ts ?? entry.event.ts };
      if (raw.meta && typeof raw.meta === 'object' && !Array.isArray(raw.meta)) {
        raw.meta = withoutKey(raw.meta as Record<string, unknown>, REPEAT_COUNT_META_KEY);
      }
      const sanitized = sanitizeStructuredDiagnosticEvent(raw, {
        fallbackTs: entry.event.ts,
        maxMetaKeys: MAX_META_KEYS - 1,
      });
      if (!sanitized) {
        next.push(entry);
        continue;
      }
      const previousRepeat = entry.event.meta?.[REPEAT_COUNT_META_KEY];
      const finalEvent = typeof previousRepeat === 'number' && Number.isFinite(previousRepeat) && previousRepeat > 1
        ? { ...sanitized, meta: withRepeatCount(sanitized.meta, previousRepeat) }
        : sanitized;
      next.push({ ...entry, event: finalEvent });
      changed = true;
    }
    if (!changed) return false;
    this.queue = next;
    this.persist();
    this.emit();
    return true;
  }

  record(input: StructuredDiagnosticEventInput, options: RecordStructuredDiagnosticOptions = {}): boolean {
    if (!this.enabled || this.disposed) return false;
    const now = this.deps.now();
    const raw: StructuredDiagnosticEventInput = { ...input, ts: input.ts ?? now };
    if (raw.route === undefined) raw.route = this.safeCall(() => this.deps.getRoute(), undefined);
    if (raw.meta && typeof raw.meta === 'object' && !Array.isArray(raw.meta)) {
      raw.meta = withoutKey(raw.meta as Record<string, unknown>, REPEAT_COUNT_META_KEY);
    }
    const event = sanitizeStructuredDiagnosticEvent(raw, { fallbackTs: now, maxMetaKeys: MAX_META_KEYS - 1 });
    if (!event) return false;
    const scope = this.reconcileScope();
    const entry: StructuredDiagnosticQueueEntry = {
      id: String(this.deps.randomId()),
      buildVersion: this.buildVersion(),
      clientSessionId: this.clientSessionId,
      accountScope: scope,
      event,
    };
    const last = this.queue[this.queue.length - 1];
    if (
      last
      && !this.inFlightEntryIds.has(last.id)
      && sameSignature(last, entry)
      && event.ts - last.event.ts >= 0
      && event.ts - last.event.ts <= DEDUPE_WINDOW_MS
    ) {
      const previous = last.event.meta?.[REPEAT_COUNT_META_KEY];
      const repeatCount = (typeof previous === 'number' && Number.isFinite(previous) ? previous : 1) + 1;
      last.event = { ...last.event, ts: event.ts, meta: withRepeatCount(last.event.meta, repeatCount) };
    } else {
      this.queue.push(entry);
      this.enforceMemoryCap();
    }
    this.persist();
    if (event.level === 'error' || options.flushImmediately) this.armErrorFlush();
    this.armPeriodic();
    this.emit();
    return true;
  }

  recordManualSnapshot(counters: Record<string, StructuredDiagnosticMetaValue>): boolean {
    return this.record({ level: 'info', category: 'manual-snapshot', code: 'MANUAL_SNAPSHOT', message: 'manual snapshot', meta: counters });
  }

  notifyOnline(): void {
    if (!this.enabled || this.disposed || this.queue.length === 0) return;
    const now = this.deps.now();
    this.nextAttemptAt = Math.min(this.nextAttemptAt, this.serverRetryAfterDeadline);
    const due = Math.max(now, this.serverRetryAfterDeadline);
    this.armRetry(due - now, 'online');
  }

  notifyAuthScopeChanged(): void {
    if (!this.enabled || this.disposed) return;
    const before = this.queue.length;
    this.reconcileScope();
    if (this.queue.length !== before) this.emit();
  }

  setEnabled(enabled: boolean): void {
    if (this.disposed) return;
    if (enabled === this.enabled) {
      if (!enabled) this.clearQueue();
      return;
    }
    this.enabled = enabled;
    if (!enabled) {
      this.clearQueue();
      this.cancelTimer('periodicTimer');
      this.emit();
      return;
    }
    this.armPeriodic();
    this.emit();
    void this.hydrate();
  }

  clearOnSignOut(): void {
    this.clearQueue();
    this.emit();
  }

  async flush(options: { force?: boolean; reason?: StructuredDiagnosticFlushReason } = {}): Promise<StructuredDiagnosticFlushResult> {
    if (!this.enabled || this.disposed) return { kind: 'disabled' };
    if (this.uploading) return { kind: 'busy' };
    const reason = options.reason ?? (options.force ? 'manual' : 'periodic');
    const startedAt = this.deps.now();
    if (this.serverRetryAfterDeadline > startedAt) return { kind: 'retry-after' };
    if (!options.force && this.nextAttemptAt > startedAt) return { kind: 'backoff' };
    if (!this.safeCall(() => this.deps.getOnline(), false)) return { kind: 'offline' };
    this.uploading = true;
    this.emit();
    try {
      return await this.flushLocked(reason);
    } finally {
      this.uploading = false;
      this.emit();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.queueGeneration += 1;
    this.cancelTimer('errorTimer');
    this.cancelTimer('periodicTimer');
    this.cancelTimer('retryTimer');
    this.listeners.clear();
  }

  private async flushLocked(reason: StructuredDiagnosticFlushReason): Promise<StructuredDiagnosticFlushResult> {
    const generation = this.queueGeneration;
    await this.hydrate();
    if (generation !== this.queueGeneration || !this.enabled) return { kind: 'cancelled' };
    const permission = this.deps.canUpload
      ? await this.withTimeout(async () => this.deps.canUpload!(), DIAGNOSTIC_PERMISSION_TIMEOUT_MS, 'unknown' as const, 'unknown' as const)
      : 'allowed';
    if (generation !== this.queueGeneration || !this.enabled) return { kind: 'cancelled' };
    if (permission === 'denied') {
      this.clearQueue();
      return { kind: 'denied' };
    }
    if (permission !== 'allowed') return { kind: 'unknown' };
    if (this.reconcileScope() === PENDING_DIAGNOSTIC_SCOPE) return { kind: 'auth-pending' };
    if (this.deps.beforeFlush && this.queue.some((entry) => !this.inFlightEntryIds.has(entry.id))) {
      const proceed = await this.deps.beforeFlush();
      if (proceed === false || generation !== this.queueGeneration || !this.enabled) return { kind: 'cancelled' };
      if (this.reconcileScope() === PENDING_DIAGNOSTIC_SCOPE) return { kind: 'auth-pending' };
    }
    const selection = selectBoundedBatch(this.queue, { maxEvents: this.batchEventLimit, excludeIds: this.inFlightEntryIds });
    if (!selection || selection.events.length === 0) return { kind: 'empty' };
    const captureGen = this.queueGeneration;
    const batch: StructuredDiagnosticBatch = {
      batchId: truncateDiagnosticText(String(this.deps.randomId()), 64),
      reason,
      buildVersion: selection.buildVersion,
      clientSessionId: selection.clientSessionId,
      accountScope: selection.accountScope,
      entryIds: selection.entryIds,
      events: selection.events,
      byteLength: selection.byteLength,
      context: this.batchContext(),
    };
    for (const id of batch.entryIds) this.inFlightEntryIds.add(id);
    let result: StructuredDiagnosticSendResult;
    try {
      result = await this.withTimeout(
        () => this.deps.sendBatch(batch),
        DIAGNOSTIC_SEND_TIMEOUT_MS,
        { ok: false, error: 'timeout' },
        { ok: false, error: 'send-threw' },
      );
    } finally {
      for (const id of batch.entryIds) this.inFlightEntryIds.delete(id);
    }
    if (captureGen !== this.queueGeneration || !this.enabled) return { kind: 'cancelled' };
    const now = this.deps.now();
    if (result.ok) {
      const sent = new Set(batch.entryIds);
      this.queue = this.queue.filter((entry) => !sent.has(entry.id));
      this.backoffIndex = 0;
      this.nextAttemptAt = 0;
      this.batchEventLimit = MAX_BATCH_EVENTS;
      this.lastUploadedAt = now;
      this.lastBatchId = batch.batchId;
      this.lastError = null;
      this.persist();
      if (this.queue.length > 0) this.armRetry(0, 'drain');
      return { kind: 'uploaded', batchId: batch.batchId, count: batch.entryIds.length };
    }
    const retryAfterMs = parseRetryAfterMs(result.retryAfter, now);
    if (retryAfterMs !== null) this.serverRetryAfterDeadline = now + retryAfterMs;
    if (result.status === 413) {
      const retryInMs = Math.max(0, this.serverRetryAfterDeadline - now);
      if (batch.entryIds.length === 1) {
        const poison = batch.entryIds[0];
        this.queue = this.queue.filter((entry) => entry.id !== poison);
        this.lastError = 'payload-too-large';
        this.persist();
        if (this.queue.length > 0) this.armRetry(retryInMs, 'drain');
        return { kind: 'dropped-poison', batchId: batch.batchId };
      }
      this.batchEventLimit = Math.max(1, Math.ceil(batch.entryIds.length / 2));
      this.nextAttemptAt = 0;
      this.lastError = 'payload-too-large';
      this.armRetry(retryInMs, 'retry');
      return { kind: 'failed', batchId: batch.batchId, retryInMs, status: 413 };
    }
    const step = BACKOFF_STEPS_MS[Math.min(this.backoffIndex, BACKOFF_STEPS_MS.length - 1)];
    this.backoffIndex += 1;
    this.nextAttemptAt = Math.max(now + step, this.serverRetryAfterDeadline);
    this.lastError = typeof result.status === 'number' && result.status > 0 ? `http-${result.status}` : 'network';
    const retryInMs = this.nextAttemptAt - now;
    this.armRetry(retryInMs, 'retry');
    return { kind: 'failed', batchId: batch.batchId, retryInMs, ...(typeof result.status === 'number' ? { status: result.status } : {}) };
  }

  private batchContext(): StructuredDiagnosticBatchContext {
    const locale = this.safeCall(() => this.deps.getLocale(), null);
    const safeLocale = typeof locale === 'string' && /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8}){0,3}$/.test(locale) ? locale : null;
    const platform = sanitizeMeta(this.safeCall(() => this.deps.getPlatformMeta(), null)) ?? null;
    return { locale: safeLocale, platform };
  }

  private buildVersion(): string {
    const value = this.safeCall(() => this.deps.getBuildVersion(), '');
    const trimmed = typeof value === 'string' ? value.trim().slice(0, 80) : '';
    return trimmed || 'unknown';
  }

  private reconcileScope(): string {
    const raw = this.safeCall<string | null | undefined>(() => this.deps.getAuthScope(), undefined);
    if (raw === undefined) return PENDING_DIAGNOSTIC_SCOPE;
    const scope = typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, 128) : ANONYMOUS_DIAGNOSTIC_SCOPE;
    let changed = false;
    const next: StructuredDiagnosticQueueEntry[] = [];
    for (const entry of this.queue) {
      if (entry.accountScope === scope || this.inFlightEntryIds.has(entry.id)) {
        next.push(entry);
      } else if (entry.accountScope === PENDING_DIAGNOSTIC_SCOPE) {
        next.push({ ...entry, accountScope: scope });
        changed = true;
      } else {
        changed = true;
      }
    }
    if (changed) {
      this.queue = next;
      this.persist();
    }
    return scope;
  }

  private enforceMemoryCap(): void {
    while (this.queue.length > MAX_MEMORY_QUEUE) {
      const index = this.queue.findIndex((entry) => !this.inFlightEntryIds.has(entry.id));
      if (index < 0) break;
      this.queue.splice(index, 1);
    }
  }

  private clearQueue(): void {
    this.queueGeneration += 1;
    this.persistQueued = false;
    this.queue = [];
    this.inFlightEntryIds.clear();
    this.backoffIndex = 0;
    this.nextAttemptAt = 0;
    this.batchEventLimit = MAX_BATCH_EVENTS;
    this.cancelTimer('errorTimer');
    this.cancelTimer('retryTimer');
    void this.removePersisted();
  }

  private async hydrate(): Promise<void> {
    if (this.hydrated || this.disposed) return;
    if (this.hydrating) return this.hydrating;
    const generation = this.queueGeneration;
    this.hydrating = (async () => {
      let raw: string | null | undefined;
      try {
        await this.persistChain;
        raw = await this.deps.storage.getItem(this.storageKey);
      } catch {
        this.hydrating = null;
        this.lastError = 'storage';
        return;
      }
      this.hydrating = null;
      this.hydrated = true;
      if (generation === this.queueGeneration && this.enabled) {
        const restored = restorePersistedDiagnosticQueue(raw).filter(
          (entry) => entry.accountScope !== PENDING_DIAGNOSTIC_SCOPE || entry.clientSessionId === this.clientSessionId,
        );
        if (restored.length > 0) {
          const known = new Set(this.queue.map((entry) => entry.id));
          this.queue = [...restored.filter((entry) => !known.has(entry.id)), ...this.queue];
          this.reconcileScope();
          this.enforceMemoryCap();
        }
      }
      if (this.enabled && this.queue.length > 0) this.persist();
      this.emit();
    })();
    return this.hydrating;
  }

  private persist(): void {
    if (!this.hydrated) {
      void this.hydrate();
      return;
    }
    if (this.persistQueued) return;
    this.persistQueued = true;
    const generation = this.queueGeneration;
    this.persistChain = this.persistChain.then(async () => {
      if (generation !== this.queueGeneration) return;
      this.persistQueued = false;
      const serialized = this.enabled ? serializePersistedDiagnosticQueue(this.queue) : null;
      try {
        if (serialized === null) await this.deps.storage.removeItem(this.storageKey);
        else await this.deps.storage.setItem(this.storageKey, serialized);
      } catch {
        this.lastError = 'storage';
      }
    });
  }

  private removePersisted(): Promise<void> {
    this.persistChain = this.persistChain.then(async () => {
      try {
        await this.deps.storage.removeItem(this.storageKey);
      } catch {
        this.lastError = 'storage';
      }
    });
    return this.persistChain;
  }

  whenPersisted(): Promise<void> {
    return this.persistChain;
  }

  private armErrorFlush(): void {
    if (this.errorTimer || this.disposed) return;
    this.errorTimer = this.deps.scheduleTimer(() => {
      this.errorTimer = null;
      void this.flush({ reason: 'error' });
    }, ERROR_FLUSH_DEBOUNCE_MS);
  }

  private armPeriodic(): void {
    if (this.periodicTimer || !this.enabled || this.disposed) return;
    this.periodicTimer = this.deps.scheduleTimer(() => {
      this.periodicTimer = null;
      if (!this.enabled) return;
      this.armPeriodic();
      if (this.queue.length > 0) void this.flush({ reason: 'periodic' });
    }, PERIODIC_FLUSH_MS);
  }

  private armRetry(delayMs: number, reason: StructuredDiagnosticFlushReason): void {
    this.cancelTimer('retryTimer');
    if (this.disposed || !this.enabled) return;
    this.retryTimer = this.deps.scheduleTimer(() => {
      this.retryTimer = null;
      void this.flush({ reason });
    }, Math.max(0, delayMs));
  }

  private cancelTimer(name: 'errorTimer' | 'periodicTimer' | 'retryTimer'): void {
    const cancel = this[name];
    this[name] = null;
    if (cancel) {
      try {
        cancel();
      } catch {
        this.lastError = 'timer';
      }
    }
  }

  private emit(): void {
    if (this.listeners.size === 0) return;
    const status = this.getStatus();
    for (const listener of this.listeners) {
      try {
        listener(status);
      } catch {
        this.lastError = 'listener';
      }
    }
  }

  private withTimeout<T>(run: () => Promise<T> | T, timeoutMs: number, onTimeout: T, onError: T): Promise<T> {
    return new Promise<T>((resolve) => {
      let settled = false;
      const finish = (value: T) => {
        if (settled) return;
        settled = true;
        cancel();
        resolve(value);
      };
      const cancel = this.deps.scheduleTimer(() => finish(onTimeout), timeoutMs);
      let pending: Promise<T>;
      try {
        pending = Promise.resolve(run());
      } catch {
        finish(onError);
        return;
      }
      pending.then(finish, () => finish(onError));
    });
  }

  private safeCall<T>(read: () => T, fallback: T): T {
    try {
      return read();
    } catch {
      return fallback;
    }
  }
}

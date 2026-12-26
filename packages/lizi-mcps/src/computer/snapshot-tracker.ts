export type SnapshotValidation =
  | { ok: true }
  | {
      ok: false;
      reason: 'unknown_snapshot' | 'superseded' | 'window_mismatch';
      latestSnapshotId?: string;
    };

interface SnapshotMeta {
  windowKey: string;
  sessionKey: string;
  pid: number;
  windowId: number;
  driverSnapshotId?: string;
  carried?: boolean;
  elements?: Map<string, number>;
  indices?: Set<number>;
  frames?: Map<number, ElementFrame>;
  secureElements?: Set<number>;
  secureFocused?: boolean;
  secureFocusUnknown?: boolean;
}

export interface WindowObservationScope {
  query?: string;
  max_elements?: number;
  max_depth?: number;
}

const MAX_TRACKED_WINDOWS = 256;
const MAX_TRACKED_SNAPSHOTS = 1024;

export class WindowSnapshotTracker {
  private readonly latestByWindow = new Map<string, {
    snapshotId?: string;
    scope?: WindowObservationScope;
  }>();
  private readonly metaById = new Map<string, SnapshotMeta>();
  private readonly aliasToId = new Map<string, string>();
  private seq = 0;
  private evictedWindow = false;

  clear(): void {
    this.evictedWindow = false;
    this.latestByWindow.clear();
    this.metaById.clear();
    this.aliasToId.clear();
  }

  private windowKey(sessionKey: string, pid: number, windowId: number): string {
    return `${sessionKey}\u0000${pid}\u0000${windowId}`;
  }

  private aliasKey(sessionKey: string, alias: string): string {
    return `${sessionKey}\u0000${alias}`;
  }

  record(sessionId: string | undefined, pid: number, windowId: number, scope?: WindowObservationScope): string {
    const sessionKey = sessionId ?? '';
    const windowKey = this.windowKey(sessionKey, pid, windowId);
    this.reserveWindow(windowKey);
    while (this.metaById.size >= MAX_TRACKED_SNAPSHOTS) {
      const oldestId = this.metaById.keys().next().value;
      if (oldestId === undefined) break;
      this.metaById.delete(oldestId);
      for (const [alias, id] of this.aliasToId) {
        if (id === oldestId) this.aliasToId.delete(alias);
      }
    }
    this.seq += 1;
    const id = `ws-${this.seq.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    this.latestByWindow.set(windowKey, { snapshotId: id, scope });
    this.metaById.set(id, { windowKey, sessionKey, pid, windowId });
    return id;
  }

  observationScope(sessionId: string | undefined, pid: number, windowId: number): WindowObservationScope | undefined {
    return this.latestByWindow.get(this.windowKey(sessionId ?? '', pid, windowId))?.scope;
  }

  beginRead(sessionId: string | undefined, pid: number, windowId: number): () => boolean {
    const key = this.windowKey(sessionId ?? '', pid, windowId);
    const scope = this.latestByWindow.get(key)?.scope;
    this.reserveWindow(key);
    this.latestByWindow.set(key, { scope });
    return this.guardObservation(sessionId, pid, windowId);
  }

  private reserveWindow(key: string): void {
    this.latestByWindow.delete(key);
    if (this.latestByWindow.size >= MAX_TRACKED_WINDOWS) {
      const oldest = this.latestByWindow.keys().next().value;
      this.evictedWindow = true;
      if (oldest !== undefined) this.latestByWindow.delete(oldest);
    }
  }

  guardObservation(sessionId: string | undefined, pid: number, windowId: number): () => boolean {
    const key = this.windowKey(sessionId ?? '', pid, windowId);
    const observed = this.latestByWindow.get(key);
    return () => this.latestByWindow.get(key) === observed
      && (!observed?.snapshotId || this.metaById.has(observed.snapshotId));
  }

  requiresFreshIndex(sessionId: string | undefined, pid: number, windowId: number | undefined, index: number): boolean {
    if (windowId === undefined) return this.evictedWindow || this.latestByWindow.size > 0;
    const window = this.latestByWindow.get(this.windowKey(sessionId ?? '', pid, windowId));
    if (!window) return this.evictedWindow;
    return !window.snapshotId || !this.metaById.get(window.snapshotId)?.indices?.has(index);
  }

  invalidate(
    sessionId: string | undefined,
    pid: number,
    windowId: number,
  ): void {
    const key = this.windowKey(sessionId ?? '', pid, windowId);
    const window = this.latestByWindow.get(key);
    if (window) this.latestByWindow.set(key, { scope: window.scope });
  }

  latestObservation(
    sessionId: string | undefined,
    pid: number,
    windowId: number,
  ): { snapshotId: string; driverSnapshotId?: string } | undefined {
    const snapshotId = this.latestByWindow.get(this.windowKey(sessionId ?? '', pid, windowId))?.snapshotId;
    const meta = snapshotId === undefined ? undefined : this.metaById.get(snapshotId);
    return snapshotId === undefined || !meta
      ? undefined
      : { snapshotId, ...(meta.driverSnapshotId ? { driverSnapshotId: meta.driverSnapshotId } : {}) };
  }

  carryForward(
    sessionId: string | undefined,
    fromSnapshotId: string,
    driverSnapshotId: string,
  ): string | undefined {
    const sessionKey = sessionId ?? '';
    const from = this.metaById.get(fromSnapshotId);
    if (!from || from.sessionKey !== sessionKey || !from.driverSnapshotId) return undefined;
    if (driverSnapshotId.length === 0 || driverSnapshotId === from.driverSnapshotId) return undefined;
    if (this.aliasToId.has(this.aliasKey(sessionKey, driverSnapshotId))) return undefined;
    const window = this.latestByWindow.get(from.windowKey);
    if (!window || window.snapshotId !== undefined) return undefined;
    const prefix = `${from.driverSnapshotId}:`;
    const elements = new Map<string, number>();
    for (const [token, index] of from.elements ?? []) {
      if (token.startsWith(prefix)) {
        elements.set(`${driverSnapshotId}:${token.slice(prefix.length)}`, index);
      }
    }
    const secureElements = new Set(from.secureElements ?? []);
    const id = this.record(sessionId, from.pid, from.windowId, window.scope);
    this.registerAlias(id, driverSnapshotId);
    const meta = this.metaById.get(id);
    if (meta) Object.assign(meta, {
      elements, indices: from.indices, secureElements, secureFocused: from.secureFocused === true,
      secureFocusUnknown: from.secureFocusUnknown === true, carried: true,
    });
    return id;
  }

  registerAlias(snapshotId: string, alias: string): void {
    const meta = this.metaById.get(snapshotId);
    if (alias.length === 0 || alias === snapshotId || !meta) return;
    meta.driverSnapshotId = alias;
    const key = this.aliasKey(meta.sessionKey, alias);
    if (this.aliasToId.has(key)) return;
    if (this.aliasToId.size >= MAX_TRACKED_SNAPSHOTS) {
      const oldestAlias = this.aliasToId.keys().next().value;
      if (oldestAlias !== undefined) this.aliasToId.delete(oldestAlias);
    }
    this.aliasToId.set(key, snapshotId);
  }

  driverSnapshotId(sessionId: string | undefined, snapshotId: string): string | undefined {
    const sessionKey = sessionId ?? '';
    const id = this.aliasToId.get(this.aliasKey(sessionKey, snapshotId)) ?? snapshotId;
    const meta = this.metaById.get(id);
    return meta?.sessionKey === sessionKey ? meta.driverSnapshotId : undefined;
  }

  sameSnapshot(sessionId: string | undefined, left: string, right: string): boolean {
    const key = sessionId ?? '';
    const a = this.aliasToId.get(this.aliasKey(key, left)) ?? left;
    const b = this.aliasToId.get(this.aliasKey(key, right)) ?? right;
    return a === b && this.metaById.get(a)?.sessionKey === key;
  }

  windowId(sessionId: string | undefined, snapshotId: string): number | undefined {
    const key = sessionId ?? '';
    const id = this.aliasToId.get(this.aliasKey(key, snapshotId)) ?? snapshotId;
    const meta = this.metaById.get(id);
    return meta?.sessionKey === key ? meta.windowId : undefined;
  }

  recordElements(snapshotId: string, elements: unknown): void {
    const meta = this.metaById.get(snapshotId);
    if (!meta || !Array.isArray(elements)) return;
    meta.elements = new Map();
    meta.indices = new Set();
    meta.frames = new Map();
    meta.secureElements = new Set();
    meta.secureFocused = false;
    meta.secureFocusUnknown = false;
    let hasSecureElement = false;
    let hasSecureWithoutFocusMetadata = false;
    let hasFocusedElement = false;
    for (const element of elements.slice(0, 2000)) {
      const secure = isSecureElementMetadata(element);
      let focus: boolean | undefined;
      for (const field of [element?.focused, element?.is_focused, element?.isFocused]) {
        if (typeof field !== 'boolean') continue;
        if (field) {
          focus = true;
          break;
        }
        focus = false;
      }
      if (focus === true) hasFocusedElement = true;
      if (secure) {
        hasSecureElement = true;
        if (focus === undefined) hasSecureWithoutFocusMetadata = true;
        if (focus === true) meta.secureFocused = true;
      }
      if (typeof element?.element_index !== 'number') continue;
      meta.indices.add(element.element_index);
      if (typeof element.element_token === 'string') meta.elements.set(element.element_token, element.element_index);
      const frame = readFrame(element.frame);
      if (frame) meta.frames.set(element.element_index, frame);
      if (secure) meta.secureElements.add(element.element_index);
    }
    meta.secureFocusUnknown = hasSecureElement && hasSecureWithoutFocusMetadata
      && !meta.secureFocused && !hasFocusedElement;
  }

  isSecureElement(
    sessionId: string | undefined,
    pid: number,
    windowId: number | undefined,
    index: number | undefined,
    snapshotId?: string,
  ): boolean {
    if (index === undefined && windowId === undefined && snapshotId === undefined) {
      return this.hasSecureWindowState(sessionId, pid, meta => meta.secureFocused === true);
    }
    const meta = this.targetMeta(sessionId, pid, windowId, snapshotId);
    return index === undefined ? meta?.secureFocused === true : meta?.secureElements?.has(index) === true;
  }

  isSecureFocusUnknown(
    sessionId: string | undefined,
    pid: number,
    windowId: number | undefined,
    snapshotId?: string,
  ): boolean {
    if (windowId === undefined && snapshotId === undefined) {
      return this.hasSecureWindowState(sessionId, pid, meta => meta.secureFocusUnknown === true);
    }
    return this.targetMeta(sessionId, pid, windowId, snapshotId)?.secureFocusUnknown === true;
  }

  private hasSecureWindowState(
    sessionId: string | undefined,
    pid: number,
    matches: (meta: SnapshotMeta) => boolean,
  ): boolean {
    const sessionKey = sessionId ?? '';
    const prefix = `${sessionKey}\u0000${pid}\u0000`;
    for (const [key, window] of this.latestByWindow) {
      if (!key.startsWith(prefix) || window.snapshotId === undefined) continue;
      const meta = this.metaById.get(window.snapshotId);
      if (meta?.sessionKey === sessionKey && meta.pid === pid && matches(meta)) return true;
    }
    return false;
  }

  isCarried(sessionId: string | undefined, pid: number, windowId: number | undefined, snapshotId?: string): boolean {
    return this.targetMeta(sessionId, pid, windowId, snapshotId)?.carried === true;
  }

  elementFrame(
    sessionId: string | undefined,
    pid: number,
    windowId: number | undefined,
    index: number,
    snapshotId?: string,
  ): ElementFrame | undefined {
    return this.targetMeta(sessionId, pid, windowId, snapshotId)?.frames?.get(index);
  }

  private targetMeta(sessionId: string | undefined, pid: number, windowId: number | undefined, snapshotId?: string): SnapshotMeta | undefined {
    const key = sessionId ?? '';
    const id = snapshotId !== undefined
      ? this.aliasToId.get(this.aliasKey(key, snapshotId)) ?? snapshotId
      : windowId !== undefined ? this.latestByWindow.get(this.windowKey(key, pid, windowId))?.snapshotId : undefined;
    const meta = id === undefined ? undefined : this.metaById.get(id);
    return meta?.sessionKey === key && meta.pid === pid ? meta : undefined;
  }

  elementReference(sessionId: string | undefined, token: string, observationId?: string) {
    const canonicalId = observationId === undefined ? undefined
      : this.aliasToId.get(this.aliasKey(sessionId ?? '', observationId)) ?? observationId;
    for (const [snapshotId, meta] of this.metaById) {
      if (canonicalId !== undefined && snapshotId !== canonicalId) continue;
      const index = meta.elements?.get(token);
      if (meta.sessionKey === (sessionId ?? '') && index !== undefined) {
        return { snapshotId, index, windowId: meta.windowId };
      }
    }
    return undefined;
  }

  validate(
    sessionId: string | undefined,
    snapshotId: string,
    pid: number,
    windowId?: number,
  ): SnapshotValidation {
    const sessionKey = sessionId ?? '';
    const canonicalSnapshotId = this.aliasToId.get(this.aliasKey(sessionKey, snapshotId)) ?? snapshotId;
    const meta = this.metaById.get(canonicalSnapshotId);
    if (!meta || meta.sessionKey !== sessionKey) {
      return { ok: false, reason: 'unknown_snapshot' };
    }
    if (meta.pid !== pid || (windowId !== undefined && meta.windowId !== windowId)) {
      return {
        ok: false,
        reason: 'window_mismatch',
        latestSnapshotId: this.latestByWindow.get(meta.windowKey)?.snapshotId,
      };
    }
    const latest = this.latestByWindow.get(meta.windowKey)?.snapshotId;
    if (latest !== canonicalSnapshotId) {
      return { ok: false, reason: 'superseded', latestSnapshotId: latest };
    }
    return { ok: true };
  }
}

export interface ElementFrame {
  x: number;
  y: number;
  w: number;
  h: number;
}

function readFrame(raw: unknown): ElementFrame | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const { x, y, w, h } = raw as Record<string, unknown>;
  return [x, y, w, h].every((value) => typeof value === 'number' && Number.isFinite(value))
    ? { x: x as number, y: y as number, w: w as number, h: h as number }
    : undefined;
}

function isSecureElementMetadata(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const el = raw as Record<string, unknown>;
  if (el.is_password === true || el.isPassword === true || el.secure === true || el.is_secure === true) {
    return true;
  }
  for (const field of [el.role, el.subrole, el.control_type, el.input_type]) {
    if (typeof field !== 'string') continue;
    const lower = field.toLowerCase();
    if (lower.includes('securetext') || lower.includes('password')) {
      return true;
    }
  }
  return false;
}

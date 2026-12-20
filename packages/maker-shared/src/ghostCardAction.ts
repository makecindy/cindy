
export const GHOST_CARD_PENDING_LABEL_ATTR = 'data-ghost-pending-label';
export const GHOST_CARD_PENDING_LABEL_MAX_LEN = 32;
export const PLUGIN_CARD_PENDING_PRIMITIVE = 'plugin-card-pending';
export const GHOST_CARD_ACTION_ACK_TYPE = 'card-action-ack';
export const GHOST_CARD_ACTION_ACK_NOTE_MAX_LEN = 200;

export const GHOST_CARD_PENDING_SLOW_MS = 4_000;
export const GHOST_CARD_PENDING_UNCONFIRMED_MS = 45_000;
export const GHOST_CARD_PENDING_ACCEPTED_MAX_MS = 5 * 60_000;
export const GHOST_CARD_PENDING_LEGACY_MS = 8_000;

const CLICK_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const ACTION_ID_RE = /^[A-Za-z0-9_:-]{1,128}$/;

export type GhostCardPendingPhase = 'pending' | 'slow' | 'unconfirmed' | 'rejected';

export interface GhostCardPendingView {
  clickId: string;
  actionId: string;
  label?: string;
  phase: GhostCardPendingPhase;
  note?: string;
}

export interface GhostCardPendingRecord extends GhostCardPendingView {
  startedAt: number;
  acceptedAt?: number;
}

export function isGhostCardClickId(value: unknown): value is string {
  return typeof value === 'string' && CLICK_ID_RE.test(value);
}

function plainText(raw: unknown, max: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  // eslint-disable-next-line no-control-regex
  const text = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  return [...text].length > max ? [...text].slice(0, max).join('') : text;
}

export interface GhostCardTaskShortcut {
  icon: 'gamepad' | 'globe' | 'panel';
  title?: string;
}

export const TASK_SHORTCUT_COOLDOWN_TTL_MS = 5 * 60_000;
const TASK_SHORTCUT_COOLDOWN_MAX_ENTRIES = 128;

export interface TaskShortcutCooldownScope {
  ownerScope: string;
  deviceId: string;
  epoch: number;
  peerEpoch?: number;
}

interface CooldownEpoch {
  epoch: number;
  peerEpoch: number;
}

function compareCooldownEpoch(a: CooldownEpoch, b: CooldownEpoch): number {
  if (a.epoch !== b.epoch) return a.epoch - b.epoch;
  return a.peerEpoch - b.peerEpoch;
}

export function isTaskShortcutUnavailableError(error: unknown, getChannel: string): boolean {
  if (!error || typeof error !== 'object' || !('message' in error) || typeof error.message !== 'string') return false;
  const code = 'code' in error ? error.code : undefined;
  if (code !== undefined && code !== 'IPC_ERROR' && code !== 'NOT_FOUND') return false;
  const prefix = '[NOT_FOUND] ';
  const message = error.message.startsWith(prefix) ? error.message.slice(prefix.length)
    : code === 'NOT_FOUND' ? error.message : undefined;
  return message === 'Card does not exist' ||
    message === 'Task shortcuts unavailable' ||
    message === "remote resource collection 'plugin-results' does not exist" ||
    message === `no local IPC handler for channel '${getChannel}'`;
}

export function createTaskShortcutPeerCooldown(
  getChannel: string,
  options?: { ttlMs?: number; maxEntries?: number },
) {
  const ttlMs = options?.ttlMs ?? TASK_SHORTCUT_COOLDOWN_TTL_MS;
  const maxEntries = Math.max(1, options?.maxEntries ?? TASK_SHORTCUT_COOLDOWN_MAX_ENTRIES);
  const entries = new Map<string, { deviceId: string; epoch: number; peerEpoch: number; until: number }>();
  const highestEpochs = new Map<string, CooldownEpoch>();

  const keyOf = (scope: Pick<TaskShortcutCooldownScope, 'ownerScope' | 'deviceId'>) =>
    JSON.stringify([scope.ownerScope, scope.deviceId]);

  const epochOf = (scope: Pick<TaskShortcutCooldownScope, 'epoch' | 'peerEpoch'>): CooldownEpoch => ({
    epoch: scope.epoch,
    peerEpoch: scope.peerEpoch ?? 0,
  });

  const trim = <T>(map: Map<string, T>) => {
    while (map.size > maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  };

  const noteEpoch = (key: string, current: CooldownEpoch): CooldownEpoch => {
    const prev = highestEpochs.get(key);
    const highest = !prev || compareCooldownEpoch(current, prev) >= 0 ? current : prev;
    highestEpochs.delete(key);
    highestEpochs.set(key, highest);
    trim(highestEpochs);
    return highest;
  };

  return {
    active(scope: TaskShortcutCooldownScope, now = Date.now()): boolean {
      const key = keyOf(scope);
      const current = epochOf(scope);
      const highest = noteEpoch(key, current);
      if (compareCooldownEpoch(current, highest) < 0) return false;
      const entry = entries.get(key);
      if (!entry) return false;
      if (compareCooldownEpoch(entry, current) !== 0 || now >= entry.until) {
        entries.delete(key);
        return false;
      }
      entries.delete(key);
      entries.set(key, entry);
      return true;
    },
    recordMiss(scope: TaskShortcutCooldownScope, error: unknown, now = Date.now()): boolean {
      if (!isTaskShortcutUnavailableError(error, getChannel)) return false;
      const key = keyOf(scope);
      const current = epochOf(scope);
      const prev = highestEpochs.get(key);
      if (prev && compareCooldownEpoch(current, prev) < 0) return false;
      noteEpoch(key, current);
      entries.delete(key);
      entries.set(key, {
        deviceId: scope.deviceId,
        epoch: current.epoch,
        peerEpoch: current.peerEpoch,
        until: now + ttlMs,
      });
      trim(entries);
      return true;
    },
    clearScope(scope: Pick<TaskShortcutCooldownScope, 'ownerScope' | 'deviceId'>): void {
      entries.delete(keyOf(scope));
    },
    clearDevice(deviceId: string): void {
      for (const [key, entry] of entries) {
        if (entry.deviceId === deviceId) entries.delete(key);
      }
    },
    clear(): void {
      entries.clear();
      highestEpochs.clear();
    },
  };
}

export function normalizeGhostCardTaskShortcut(icon: unknown, rawTitle?: unknown): GhostCardTaskShortcut | undefined {
  if (icon !== 'gamepad' && icon !== 'globe' && icon !== 'panel') return undefined;
  const title = plainText(rawTitle, 80);
  return title ? { icon, title } : { icon };
}

export function normalizeGhostCardPendingLabel(raw: unknown): string | undefined {
  return plainText(raw, GHOST_CARD_PENDING_LABEL_MAX_LEN);
}

export function normalizeGhostCardActionAckNote(raw: unknown): string | undefined {
  return plainText(raw, GHOST_CARD_ACTION_ACK_NOTE_MAX_LEN);
}

export function isGhostCardPendingLocking(view: GhostCardPendingView | null | undefined): boolean {
  return view?.phase === 'pending' || view?.phase === 'slow';
}

export function beginGhostCardPending(input: { clickId: string; actionId: string; label?: string; now: number }): GhostCardPendingRecord {
  return {
    clickId: input.clickId,
    actionId: input.actionId,
    ...(input.label ? { label: input.label } : {}),
    phase: 'pending',
    startedAt: input.now,
  };
}

export function ghostCardPendingDeadline(record: GhostCardPendingRecord): number | null {
  if (!record.label) return record.phase === 'pending' ? record.startedAt + GHOST_CARD_PENDING_LEGACY_MS : null;
  if (record.phase === 'pending') return record.startedAt + GHOST_CARD_PENDING_SLOW_MS;
  if (record.phase === 'slow') {
    return record.acceptedAt !== undefined
      ? Math.max(record.startedAt + GHOST_CARD_PENDING_UNCONFIRMED_MS, record.acceptedAt + GHOST_CARD_PENDING_ACCEPTED_MAX_MS)
      : record.startedAt + GHOST_CARD_PENDING_UNCONFIRMED_MS;
  }
  return null;
}

export function advanceGhostCardPending(record: GhostCardPendingRecord, now: number): GhostCardPendingRecord | null {
  let next = record;
  for (let deadline = ghostCardPendingDeadline(next); deadline !== null && now >= deadline; deadline = ghostCardPendingDeadline(next)) {
    if (!next.label) return null;
    next = { ...next, phase: next.phase === 'pending' ? 'slow' : 'unconfirmed' };
  }
  return next;
}

export function acknowledgeGhostCardPending(
  record: GhostCardPendingRecord,
  ack: { status: 'accepted' | 'rejected'; note?: string },
  now: number,
): GhostCardPendingRecord {
  if (!isGhostCardPendingLocking(record)) return record;
  if (ack.status === 'rejected') {
    return { ...record, phase: 'rejected', ...(ack.note ? { note: ack.note } : {}) };
  }
  return record.acceptedAt === undefined ? { ...record, acceptedAt: now } : record;
}

export function ghostCardPendingView(record: GhostCardPendingRecord): GhostCardPendingView {
  return {
    clickId: record.clickId,
    actionId: record.actionId,
    ...(record.label ? { label: record.label } : {}),
    phase: record.phase,
    ...(record.note ? { note: record.note } : {}),
  };
}

export function parseGhostCardPendingView(data: unknown): GhostCardPendingView | null | undefined {
  if (!data || typeof data !== 'object' || !('pending' in data)) return undefined;
  const raw = (data as { pending?: unknown }).pending;
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (!isGhostCardClickId(value.clickId) || typeof value.actionId !== 'string' || !ACTION_ID_RE.test(value.actionId)) return null;
  if (value.phase !== 'pending' && value.phase !== 'slow' && value.phase !== 'unconfirmed' && value.phase !== 'rejected') return null;
  const label = normalizeGhostCardPendingLabel(value.label);
  const note = normalizeGhostCardActionAckNote(value.note);
  return {
    clickId: value.clickId,
    actionId: value.actionId,
    ...(label ? { label } : {}),
    phase: value.phase,
    ...(note ? { note } : {}),
  };
}

export interface GhostCardLocalClick {
  actionId: string;
  label?: string;
  startedAt: number;
  revision: string;
  seenClickId?: string;
  seenSeq?: number;
}

export function shouldReleaseGhostCardLocalClick(
  local: GhostCardLocalClick,
  input: { revision: string; host: GhostCardPendingView | null | undefined; reportedSeq?: number; now: number },
): boolean {
  if (input.host && input.host.clickId !== local.seenClickId && input.host.actionId === local.actionId) return true;
  if (input.reportedSeq !== undefined) {
    if (input.reportedSeq !== (local.seenSeq ?? 0)) return true;
  } else if (input.revision !== local.revision) return true;
  return input.now - local.startedAt >= GHOST_CARD_PENDING_LEGACY_MS;
}

export interface GhostCardBusyState {
  actionId: string;
  label?: string;
  slow: boolean;
}

export function resolveGhostCardBusy(
  local: GhostCardLocalClick | null | undefined,
  host: GhostCardPendingView | null | undefined,
): GhostCardBusyState | null {
  if (host && isGhostCardPendingLocking(host)) {
    return { actionId: host.actionId, ...(host.label ? { label: host.label } : {}), slow: host.phase === 'slow' };
  }
  if (local) return { actionId: local.actionId, ...(local.label ? { label: local.label } : {}), slow: false };
  return null;
}

export function ghostCardPendingNotice(host: GhostCardPendingView | null | undefined): { kind: 'unconfirmed' | 'rejected'; note?: string } | null {
  if (host?.phase === 'unconfirmed') return { kind: 'unconfirmed' };
  if (host?.phase === 'rejected') return { kind: 'rejected', ...(host.note ? { note: host.note } : {}) };
  return null;
}

export function ghostCardOffersAction(html: string, actionId: string): boolean {
  for (const match of html.matchAll(/<[a-z][a-z0-9]*\b([^>]*)>/gi)) {
    const attrs = match[1];
    if (/(?:^|\s)data-ghost-action="([^"]*)"/.exec(attrs)?.[1] !== actionId) continue;
    if (/(?:^|\s)disabled(?:\s|$|=)/.test(attrs) || /(?:^|\s)aria-disabled="true"/.test(attrs)) continue;
    return true;
  }
  return false;
}

export function ghostCardUpdateAnswersPending(record: GhostCardPendingRecord, html: string): boolean {
  if (!record.label || record.acceptedAt !== undefined) return true;
  return !ghostCardOffersAction(html, record.actionId);
}

export function readGhostCardPendingLabel(html: string, actionId: string): string | undefined {
  if (!ACTION_ID_RE.test(actionId)) return undefined;
  for (const match of html.matchAll(/<[a-z][a-z0-9]*\b([^>]*)>/gi)) {
    const attrs = match[1];
    const action = /(?:^|\s)data-ghost-action="([^"]*)"/.exec(attrs)?.[1];
    if (action !== actionId) continue;
    const raw = /(?:^|\s)data-ghost-pending-label="([^"]*)"/.exec(attrs)?.[1];
    if (raw === undefined) continue;
    return normalizeGhostCardPendingLabel(decodeAttr(raw));
  }
  return undefined;
}

function decodeAttr(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|#39);/gi, (entity, body: string) => {
    const key = body.toLowerCase();
    if (key === 'amp') return '&';
    if (key === 'lt') return '<';
    if (key === 'gt') return '>';
    if (key === 'quot') return '"';
    if (key === 'apos' || key === '#39') return "'";
    const code = key.startsWith('#x') ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });
}

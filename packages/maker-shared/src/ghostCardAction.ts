// Lifecycle of a click on a plugin card button, shared by the desktop host that records it and every
// client (desktop card, phone card, a desktop viewing another computer's card) that draws it.
//
// A click is only "done" when the plugin answers with a new card or a reply; a delivery receipt only
// means the plugin received the event. Clients never end the state on their own clock, except for the
// local optimistic lock that covers the gap until the host's own record arrives.

/** Button attribute declaring the text shown while the click is being processed (e.g. "Publishing…"). */
export const GHOST_CARD_PENDING_LABEL_ATTR = 'data-ghost-pending-label';
export const GHOST_CARD_PENDING_LABEL_MAX_LEN = 32;
/** Remote readers that understand `pending` in the `plugin-card-actions` block declare this primitive. */
export const PLUGIN_CARD_PENDING_PRIMITIVE = 'plugin-card-pending';
/** Plugin → host reply to a `card-action` event carrying a `clickId`. */
export const GHOST_CARD_ACTION_ACK_TYPE = 'card-action-ack';
export const GHOST_CARD_ACTION_ACK_NOTE_MAX_LEN = 200;

/** After this long without an answer the card says the network is slow, and stays locked. */
export const GHOST_CARD_PENDING_SLOW_MS = 4_000;
/** Without any answer by now the click is reported as unconfirmed and the buttons unlock. */
export const GHOST_CARD_PENDING_UNCONFIRMED_MS = 45_000;
/** A plugin that accepted the click has this long to replace the card before it counts as unconfirmed. */
export const GHOST_CARD_PENDING_ACCEPTED_MAX_MS = 5 * 60_000;
/** Buttons without a processing text keep the earlier behaviour: locked until the card changes, at most this long. */
export const GHOST_CARD_PENDING_LEGACY_MS = 8_000;

const CLICK_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const ACTION_ID_RE = /^[A-Za-z0-9_:-]{1,128}$/;

export type GhostCardPendingPhase = 'pending' | 'slow' | 'unconfirmed' | 'rejected';

/** What clients receive and draw. `null` = nothing in flight; `undefined` = the host does not report clicks. */
export interface GhostCardPendingView {
  clickId: string;
  actionId: string;
  /** Present only for buttons that declared a processing text. */
  label?: string;
  phase: GhostCardPendingPhase;
  /** The plugin's own explanation of a refusal, plain text. */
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

export function normalizeGhostCardPendingLabel(raw: unknown): string | undefined {
  return plainText(raw, GHOST_CARD_PENDING_LABEL_MAX_LEN);
}

export function normalizeGhostCardActionAckNote(raw: unknown): string | undefined {
  return plainText(raw, GHOST_CARD_ACTION_ACK_NOTE_MAX_LEN);
}

/** True while the card must stay locked and show the processing text. */
export function isGhostCardPendingLocking(view: GhostCardPendingView | null | undefined): boolean {
  return view?.phase === 'pending' || view?.phase === 'slow';
}

/** Start of a click. Buttons without a processing text never reach `slow` or `unconfirmed`. */
export function beginGhostCardPending(input: { clickId: string; actionId: string; label?: string; now: number }): GhostCardPendingRecord {
  return {
    clickId: input.clickId,
    actionId: input.actionId,
    ...(input.label ? { label: input.label } : {}),
    phase: 'pending',
    startedAt: input.now,
  };
}

/** When the record next changes on its own, or `null` when only an answer can change it. */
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

/**
 * Applies every timed step that is due. Returns `null` when the record should disappear (a button
 * without a processing text whose window ran out), the same object when nothing is due.
 */
export function advanceGhostCardPending(record: GhostCardPendingRecord, now: number): GhostCardPendingRecord | null {
  let next = record;
  for (let deadline = ghostCardPendingDeadline(next); deadline !== null && now >= deadline; deadline = ghostCardPendingDeadline(next)) {
    if (!next.label) return null;
    next = { ...next, phase: next.phase === 'pending' ? 'slow' : 'unconfirmed' };
  }
  return next;
}

/** The plugin's reply. A refusal unlocks at once; acceptance keeps the card locked until the new card. */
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

/**
 * Reads `pending` from a `plugin-card-actions` block. `undefined` means the host does not report
 * clicks (an older host); `null` means nothing is in flight. Anything malformed counts as nothing.
 */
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

/** A click the client has sent but the host has not reported yet. */
export interface GhostCardLocalClick {
  actionId: string;
  label?: string;
  startedAt: number;
  /** The card revision the click was made on; a different revision means the plugin answered. */
  revision: string;
  /** The host record already on screen when the user clicked (an earlier, finished click). */
  seenClickId?: string;
  /** How many clicks the host had reported for this card when the user clicked; see `reportedSeq`. */
  seenSeq?: number;
}

/**
 * Whether the client may drop its optimistic lock: once the host has reported the click (its record
 * then decides), or once the card changed where card and record arrive together, or when the
 * legacy window ends for hosts and buttons that never report.
 *
 * `reportedSeq` counts click records the host has pushed for this card. It is given where card
 * updates and click records arrive separately (this computer's cards): a quick click may start and
 * finish before the card is drawn, and a card refresh alone must not end a click still in flight.
 * Readers that get the card and its record in one snapshot (phones, other computers) leave it out.
 */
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

/** What the card draws: the host's record wins; the local click covers the gap before it arrives. */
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

/** A finished click the card should explain under its buttons, if any. */
export function ghostCardPendingNotice(host: GhostCardPendingView | null | undefined): { kind: 'unconfirmed' | 'rejected'; note?: string } | null {
  if (host?.phase === 'unconfirmed') return { kind: 'unconfirmed' };
  if (host?.phase === 'rejected') return { kind: 'rejected', ...(host.note ? { note: host.note } : {}) };
  return null;
}

/** True when the card still has an enabled control for this action. */
export function ghostCardOffersAction(html: string, actionId: string): boolean {
  for (const match of html.matchAll(/<[a-z][a-z0-9]*\b([^>]*)>/gi)) {
    const attrs = match[1];
    if (/(?:^|\s)data-ghost-action="([^"]*)"/.exec(attrs)?.[1] !== actionId) continue;
    if (/(?:^|\s)disabled(?:\s|$|=)/.test(attrs) || /(?:^|\s)aria-disabled="true"/.test(attrs)) continue;
    return true;
  }
  return false;
}

/**
 * Whether a new version of the card answers the click. A plugin that refreshes the card for other
 * reasons before it reaches the click leaves the clicked button in place; that refresh is not the
 * answer. Once the plugin has accepted the click, its next card is the answer.
 */
export function ghostCardUpdateAnswersPending(record: GhostCardPendingRecord, html: string): boolean {
  if (!record.label || record.acceptedAt !== undefined) return true;
  return !ghostCardOffersAction(html, record.actionId);
}

/** Reads the processing text a card declares for one action, from sanitized card HTML. */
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

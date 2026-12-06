/**
 * botReadStateStoreCore — the owner-scoped "seen up to" ledger for companion
 * conversations, without Electron.
 *
 * One account's read positions for companions (`<botId>`), early local groups
 * (`group:<groupId>`) and private-chat topics (`thread:<sessionId>`). The file
 * layout is the one the desktop already shipped with `electron-store`:
 * `<ownerRoot>/bot-read-state.json`, a single JSON object holding `positions`
 * and the optional `acknowledgedPositions` ledger. Conf's writer indents with
 * tabs and replaces the file atomically; this core writes the same shape the
 * same way so an older desktop build and the Host can alternate on one profile.
 *
 * Reads never write (no mkdir, no repair, no delete): a damaged or unreadable
 * file falls back to empty positions for this read and is left untouched.
 * Writes are a synchronous read-merge-write with a same-directory temp file and
 * rename, so a crash leaves either the old or the new file. Cross-process
 * writers are separated by the profile hold, as for the desktop's own windows.
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export type BotReadStateMap = Record<string, number>;

interface BotReadStateShape {
  positions: BotReadStateMap;
  /** Optional for backwards-compatible reads of the original scalar ledger. */
  acknowledgedPositions?: BotReadStateMap;
}

/** Bounded: companions, local groups and topics of one account, not a history. */
const MAX_BOT_READ_STATE_ENTRIES = 2000;
const KEY_PATTERN = /^(?:group:|thread:)?[A-Za-z0-9_.-]{1,160}$/;
const FILE = 'bot-read-state.json';
const MAX_PRUNE_IDS = 5000;

export function isBotReadStateKey(key: unknown): key is string {
  return typeof key === 'string' && KEY_PATTERN.test(key);
}

function validAt(at: unknown): at is number {
  return typeof at === 'number' && Number.isFinite(at) && at > 0;
}

/** Valid keys and times only; the 2,000-entry bound is applied by normalizeBotReadState. */
function validBotReadStateEntries(value: unknown): Array<[string, number]> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const entries: Array<[string, number]> = [];
  for (const [key, at] of Object.entries(value as Record<string, unknown>)) {
    if (isBotReadStateKey(key) && validAt(at)) entries.push([key, Math.floor(at)]);
  }
  return entries;
}

/** Drop malformed keys and times; keep the newest positions when over the bound. */
export function normalizeBotReadState(value: unknown): BotReadStateMap {
  const entries = validBotReadStateEntries(value);
  if (entries.length > MAX_BOT_READ_STATE_ENTRIES) {
    entries.sort((left, right) => right[1] - left[1]);
    entries.length = MAX_BOT_READ_STATE_ENTRIES;
  }
  return Object.fromEntries(entries);
}

/**
 * Merge reported positions without the capacity bound. A report that also prunes must not evict a
 * live companion before the prune runs: the bound is applied once, to the final maps.
 */
function mergeBotReadPositions(
  current: BotReadStateMap,
  positions: unknown,
  mode: 'mark' | 'seed',
): { next: BotReadStateMap; changed: string[] } {
  const next = { ...current };
  const changed: string[] = [];
  for (const [key, at] of validBotReadStateEntries(positions)) {
    const previous = next[key];
    if (mode === 'seed' ? previous !== undefined : previous !== undefined && previous >= at) continue;
    next[key] = at;
    changed.push(key);
  }
  return { next: changed.length ? next : current, changed };
}

/**
 * Merge reported positions. `seed` only fills keys that have none; otherwise a position only
 * moves forward. Returns the keys that actually changed.
 */
export function applyBotReadPositions(
  current: BotReadStateMap,
  positions: unknown,
  mode: 'mark' | 'seed',
): { next: BotReadStateMap; changed: string[] } {
  const merged = mergeBotReadPositions(current, positions, mode);
  return { next: merged.changed.length ? normalizeBotReadState(merged.next) : current, changed: merged.changed };
}

/**
 * Forget positions of companions or local groups that no longer exist. A list that is not
 * given leaves that kind untouched; topics are dropped with nothing here.
 */
export function pruneBotReadPositions(
  current: BotReadStateMap,
  alive: { botIds?: readonly string[]; groupIds?: readonly string[] },
): { next: BotReadStateMap; changed: string[] } {
  const bots = alive.botIds ? new Set(alive.botIds) : null;
  const groups = alive.groupIds ? new Set(alive.groupIds.map(id => `group:${id}`)) : null;
  const next: BotReadStateMap = {};
  const changed: string[] = [];
  for (const [key, at] of Object.entries(current)) {
    const dead = key.startsWith('group:') ? groups !== null && !groups.has(key)
      : key.startsWith('thread:') ? false
        : bots !== null && !bots.has(key);
    if (dead) changed.push(key);
    else next[key] = at;
  }
  return { next: changed.length ? next : current, changed };
}

function isErrnoCode(error: unknown, code: string): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === code;
}

/** Parse one on-disk document into the two ledgers; a damaged body reads as an empty one. */
function parseDocument(raw: unknown): BotReadStateShape {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { positions: {} };
  const record = raw as Record<string, unknown>;
  return {
    positions: normalizeBotReadState(record.positions),
    ...(record.acknowledgedPositions !== undefined
      ? { acknowledgedPositions: normalizeBotReadState(record.acknowledgedPositions) }
      : {}),
  };
}

/**
 * Display read: a missing, unreadable or damaged file shows an empty ledger for this read and is
 * left untouched. Never use this result to decide a write; see readDocumentStrict.
 */
function readDocumentForDisplay(dir: string): BotReadStateShape {
  try {
    return parseDocument(JSON.parse(fs.readFileSync(path.join(dir, FILE), 'utf8')));
  } catch {
    return { positions: {} };
  }
}

/**
 * Durable read before a write. Only ENOENT means there is no ledger yet; an OS read error (EIO,
 * EACCES, EPERM...) must reach the caller so the write is refused and the original file survives.
 * A body that is not valid JSON is treated as a damaged document to repair on the next successful
 * write, matching the electron-store clearInvalidConfig behaviour this core replaced.
 */
function readDocumentStrict(dir: string): BotReadStateShape {
  let text: string;
  try {
    text = fs.readFileSync(path.join(dir, FILE), 'utf8');
  } catch (error) {
    if (isErrnoCode(error, 'ENOENT')) return { positions: {} };
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { positions: {} };
  }
  return parseDocument(raw);
}

/** Same file name, JSON shape and tab indentation as the electron-store writer. */
function writeDocument(dir: string, document: BotReadStateShape): void {
  const file = path.join(dir, FILE);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${FILE}.${process.pid}.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(document, null, '\t'), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    throw error;
  }
}

export function readBotReadStateSnapshotAt(dir: string) {
  const { positions, acknowledgedPositions } = readDocumentForDisplay(dir);
  return { positions, acknowledgedPositions: acknowledgedPositions ?? positions };
}

export function loadBotReadStateAt(dir: string): BotReadStateMap {
  return readBotReadStateSnapshotAt(dir).positions;
}

export function loadAcknowledgedBotReadStateAt(dir: string): BotReadStateMap {
  return readBotReadStateSnapshotAt(dir).acknowledgedPositions;
}

function changedKeysBetween(before: BotReadStateMap, after: BotReadStateMap): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter(key => before[key] !== after[key]);
}

/**
 * One temp + rename for the whole updated ledger, and only when the final maps differ from what
 * was read: an operation that cancels out (an older seed at the 2,000-entry bound) leaves the
 * same inode and returns no key, so nothing is written and no window is woken.
 */
function commitIfChanged(
  dir: string,
  positionsBefore: BotReadStateMap,
  acknowledgementsBefore: BotReadStateMap,
  positions: BotReadStateMap,
  acknowledgedPositions: BotReadStateMap,
): string[] {
  const changed = [
    ...new Set([
      ...changedKeysBetween(positionsBefore, positions),
      ...changedKeysBetween(acknowledgementsBefore, acknowledgedPositions),
    ]),
  ];
  if (!changed.length) return [];
  writeDocument(dir, { positions, acknowledgedPositions });
  return changed;
}

/** Advance positions (never backwards). Returns the changed keys. */
export function markBotReadPositionsAt(dir: string, positions: unknown): string[] {
  const before = readDocumentStrict(dir);
  const acksBefore = before.acknowledgedPositions ?? before.positions;
  const marked = mergeBotReadPositions(before.positions, positions, 'mark');
  const acks = mergeBotReadPositions(acksBefore, positions, 'mark');
  return commitIfChanged(
    dir, before.positions, acksBefore,
    normalizeBotReadState(marked.next), normalizeBotReadState(acks.next),
  );
}

/** Give conversations without a position one; existing positions stay. */
export function seedBotReadPositionsAt(dir: string, positions: unknown): string[] {
  const before = readDocumentStrict(dir);
  const acksBefore = before.acknowledgedPositions ?? before.positions;
  const seeded = mergeBotReadPositions(before.positions, positions, 'seed');
  return commitIfChanged(dir, before.positions, acksBefore, normalizeBotReadState(seeded.next), acksBefore);
}

export function pruneBotReadStateAt(
  dir: string,
  alive: { botIds?: readonly string[]; groupIds?: readonly string[] },
): string[] {
  const before = readDocumentStrict(dir);
  const acksBefore = before.acknowledgedPositions ?? before.positions;
  const pruned = pruneBotReadPositions(before.positions, alive);
  const acks = pruneBotReadPositions(acksBefore, alive);
  return commitIfChanged(
    dir, before.positions, acksBefore,
    normalizeBotReadState(pruned.next), normalizeBotReadState(acks.next),
  );
}

function idList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.slice(0, MAX_PRUNE_IDS).filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 160);
}

/**
 * Apply one { mark?, seed?, prune? } report from a window or a remote controller.
 * The caller owns the account check; this only touches the ledger for dir.
 *
 * The whole report is one transaction: one strict read, the three operations merged in memory,
 * the 2,000-entry bound applied to the final maps, then a single temp + rename only when the
 * net result differs. A no-op report leaves the same inode, and a failed write leaves no partial
 * file. Returns the keys that net-changed so the caller can push and invalidate projections.
 */
export function applyBotReadStateUpdateAt(dir: string, raw: unknown): string[] {
  const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const before = readDocumentStrict(dir);
  const acksBefore = before.acknowledgedPositions ?? before.positions;
  let positions = before.positions;
  let acknowledgedPositions = acksBefore;
  if (body.mark !== undefined) {
    positions = mergeBotReadPositions(positions, body.mark, 'mark').next;
    acknowledgedPositions = mergeBotReadPositions(acknowledgedPositions, body.mark, 'mark').next;
  }
  if (body.seed !== undefined) {
    positions = mergeBotReadPositions(positions, body.seed, 'seed').next;
  }
  const prune = body.prune && typeof body.prune === 'object' ? body.prune as Record<string, unknown> : null;
  if (prune) {
    const botIds = idList(prune.botIds);
    const groupIds = idList(prune.groupIds);
    if (botIds || groupIds) {
      const alive = { ...(botIds ? { botIds } : {}), ...(groupIds ? { groupIds } : {}) };
      positions = pruneBotReadPositions(positions, alive).next;
      acknowledgedPositions = pruneBotReadPositions(acknowledgedPositions, alive).next;
    }
  }
  // The bound is applied once, to both final maps, so the write and the net-change test agree.
  return commitIfChanged(
    dir,
    before.positions,
    acksBefore,
    normalizeBotReadState(positions),
    normalizeBotReadState(acknowledgedPositions),
  );
}

/** One ledger instance bound to an owner directory; listeners fire after a successful write. */
export function createBotReadStateLedger(getDir: () => string) {
  const listeners = new Set<(changedKeys: readonly string[]) => void>();
  const notify = (changed: string[]) => {
    for (const listener of listeners) {
      try { listener(changed); } catch { /* observers never block the write */ }
    }
  };
  return {
    load: () => loadBotReadStateAt(getDir()),
    loadAcknowledged: () => loadAcknowledgedBotReadStateAt(getDir()),
    readPosition: (key: string): number | null => loadBotReadStateAt(getDir())[key] ?? null,
    mark: (positions: unknown): string[] => {
      const changed = markBotReadPositionsAt(getDir(), positions);
      if (changed.length) notify(changed);
      return changed;
    },
    seed: (positions: unknown): string[] => {
      const changed = seedBotReadPositionsAt(getDir(), positions);
      if (changed.length) notify(changed);
      return changed;
    },
    prune: (alive: { botIds?: readonly string[]; groupIds?: readonly string[] }): string[] => {
      const changed = pruneBotReadStateAt(getDir(), alive);
      if (changed.length) notify(changed);
      return changed;
    },
    update: (raw: unknown): string[] => {
      const changed = applyBotReadStateUpdateAt(getDir(), raw);
      if (changed.length) notify(changed);
      return changed;
    },
    onChanged: (listener: (changedKeys: readonly string[]) => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

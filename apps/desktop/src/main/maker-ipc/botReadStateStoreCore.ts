import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { getSystemErrorMap } from 'node:util';
import { createLogger } from '../logger.js';

export type BotReadStateMap = Record<string, number>;

interface BotReadStateShape {
  positions: BotReadStateMap;
  acknowledgedPositions?: BotReadStateMap;
}

const MAX_BOT_READ_STATE_ENTRIES = 2000;
const MAX_TOPIC_READ_STATE_ENTRIES = 20_000;
const TOPIC_KEY_PREFIX = 'thread:';
const KEY_PATTERN = /^(?:group:|thread:)?[A-Za-z0-9_.-]{1,160}$/;
const LEGACY_GROUP_FAILURE_READ_PREFIX = 'thread:failure.';
const FILE = 'bot-read-state.json';
const MAX_PRUNE_IDS = 5000;
const MAX_PENDING_TOPIC_SEEDS_PER_OWNER = MAX_TOPIC_READ_STATE_ENTRIES;
const log = createLogger('bot-read-state');
let lastSeedFailure: string | undefined;

function seedFailureCode(error: unknown): string {
  const errno = (error as NodeJS.ErrnoException | null)?.errno;
  return (typeof errno === 'number' && getSystemErrorMap().get(errno)?.[0])
    || (error as NodeJS.ErrnoException | null)?.code || 'UNKNOWN';
}

function recordSeedFailure(error: unknown): void {
  const code = seedFailureCode(error);
  if (lastSeedFailure !== code) log.warn('topic read position initialization failed', { code });
  lastSeedFailure = code;
}

function recordSeedRecovery(): void {
  if (lastSeedFailure) log.info('topic read position initialization recovered');
  lastSeedFailure = undefined;
}

export function seedTopicReadPositions(positions: BotReadStateMap, persist: (positions: BotReadStateMap) => void): void {
  if (!Object.keys(positions).length) return;
  try {
    persist(positions);
    recordSeedRecovery();
  } catch (error) {
    recordSeedFailure(error);
  }
}

export function isBotReadStateKey(key: unknown): key is string {
  return typeof key === 'string' && KEY_PATTERN.test(key);
}

function validAt(at: unknown): at is number {
  return typeof at === 'number' && Number.isFinite(at) && at > 0;
}

function validBotReadStateEntries(value: unknown): Array<[string, number]> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  const entries: Array<[string, number]> = [];
  for (const [key, at] of Object.entries(value as Record<string, unknown>)) {
    if (isBotReadStateKey(key) && !key.startsWith(LEGACY_GROUP_FAILURE_READ_PREFIX) && validAt(at)) {
      entries.push([key, Math.floor(at)]);
    }
  }
  return entries;
}

export function normalizeBotReadState(value: unknown): BotReadStateMap {
  const entries = validBotReadStateEntries(value);
  const topics = entries.filter(([key]) => key.startsWith(TOPIC_KEY_PREFIX));
  if (entries.length - topics.length <= MAX_BOT_READ_STATE_ENTRIES && topics.length <= MAX_TOPIC_READ_STATE_ENTRIES) {
    return Object.fromEntries(entries);
  }
  const ordinary = entries.filter(([key]) => !key.startsWith(TOPIC_KEY_PREFIX))
    .sort((left, right) => right[1] - left[1]).slice(0, MAX_BOT_READ_STATE_ENTRIES);
  return Object.fromEntries([...ordinary, ...topics.slice(-MAX_TOPIC_READ_STATE_ENTRIES)]);
}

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
    if (key.startsWith(TOPIC_KEY_PREFIX)) delete next[key];
    next[key] = at;
    changed.push(key);
  }
  return { next: changed.length ? next : current, changed };
}

export function applyBotReadPositions(
  current: BotReadStateMap,
  positions: unknown,
  mode: 'mark' | 'seed',
): { next: BotReadStateMap; changed: string[] } {
  const merged = mergeBotReadPositions(current, positions, mode);
  return { next: merged.changed.length ? normalizeBotReadState(merged.next) : current, changed: merged.changed };
}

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

function readDocumentForDisplay(dir: string): BotReadStateShape {
  try {
    return parseDocument(JSON.parse(fs.readFileSync(path.join(dir, FILE), 'utf8')));
  } catch {
    return { positions: {} };
  }
}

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

function writeDocument(dir: string, document: BotReadStateShape): void {
  const file = path.join(dir, FILE);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${FILE}.${process.pid}.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(document, null, '\t'), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { }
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
  return commitIfChanged(
    dir,
    before.positions,
    acksBefore,
    normalizeBotReadState(positions),
    normalizeBotReadState(acknowledgedPositions),
  );
}

export function createBotReadStateLedger(getDir: () => string) {
  const listeners = new Set<(changedKeys: readonly string[]) => void>();
  const pendingTopicSeedsByDir = new Map<string, Map<string, number>>();
  const notify = (changed: string[]) => {
    for (const listener of listeners) {
      try { listener(changed); } catch { }
    }
  };
  const dir = () => path.resolve(getDir());
  const pendingFor = (ownerDir: string, create = false): Map<string, number> | undefined => {
    const existing = pendingTopicSeedsByDir.get(ownerDir);
    if (existing) {
      pendingTopicSeedsByDir.delete(ownerDir);
      pendingTopicSeedsByDir.set(ownerDir, existing);
      return existing;
    }
    if (!create) return undefined;
    const pending = new Map<string, number>();
    pendingTopicSeedsByDir.set(ownerDir, pending);
    return pending;
  };
  const clearPending = (ownerDir: string, keys: Iterable<string>) => {
    const pending = pendingFor(ownerDir);
    if (!pending) return;
    for (const key of keys) pending.delete(key);
    if (!pending.size) pendingTopicSeedsByDir.delete(ownerDir);
  };
  const topicSeeds = (positions: unknown): BotReadStateMap => Object.fromEntries(
    validBotReadStateEntries(positions).filter(([key]) => key.startsWith(TOPIC_KEY_PREFIX)),
  );
  const prepareSeeds = (ownerDir: string, positions: unknown): BotReadStateMap => {
    const pending = pendingFor(ownerDir);
    const prepared: BotReadStateMap = {};
    for (const [key, at] of validBotReadStateEntries(positions)) {
      prepared[key] = key.startsWith(TOPIC_KEY_PREFIX) ? pending?.get(key) ?? at : at;
    }
    return prepared;
  };
  const stageFailedSeeds = (ownerDir: string, positions: unknown) => {
    const candidates = topicSeeds(positions);
    if (!Object.keys(candidates).length) return;
    const pending = pendingFor(ownerDir, true)!;
    for (const [key, at] of Object.entries(candidates)) {
      if (pending.has(key)) continue;
      if (pending.size >= MAX_PENDING_TOPIC_SEEDS_PER_OWNER) {
        const oldest = pending.keys().next().value;
        if (oldest !== undefined) pending.delete(oldest);
      }
      pending.set(key, at);
    }
  };
  const retryPendingSeeds = (ownerDir: string) => {
    const pending = pendingFor(ownerDir);
    if (!pending?.size) return;
    try {
      const current = readDocumentStrict(ownerDir);
      const candidates: BotReadStateMap = {};
      for (const [key, at] of pending) {
        if (current.positions[key] !== undefined || current.acknowledgedPositions?.[key] !== undefined) pending.delete(key);
        else candidates[key] = at;
      }
      if (!Object.keys(candidates).length) {
        if (!pending.size) pendingTopicSeedsByDir.delete(ownerDir);
        recordSeedRecovery();
        return;
      }
      const changed = seedBotReadPositionsAt(ownerDir, candidates);
      clearPending(ownerDir, Object.keys(candidates));
      if (changed.length) notify(changed);
      recordSeedRecovery();
    } catch (error) {
      recordSeedFailure(error);
    }
  };
  const load = (ownerDir: string): BotReadStateMap => {
    retryPendingSeeds(ownerDir);
    const positions = loadBotReadStateAt(ownerDir);
    const pending = pendingFor(ownerDir);
    if (!pending) return positions;
    for (const [key, at] of pending) {
      if (positions[key] === undefined) positions[key] = at;
      else pending.delete(key);
    }
    if (!pending.size) pendingTopicSeedsByDir.delete(ownerDir);
    return positions;
  };
  return {
    load: () => load(dir()),
    loadAcknowledged: () => loadAcknowledgedBotReadStateAt(dir()),
    readPosition: (key: string): number | null => load(dir())[key] ?? null,
    readAcknowledgedPosition: (key: string): number | null => loadAcknowledgedBotReadStateAt(dir())[key] ?? null,
    mark: (positions: unknown): string[] => {
      const ownerDir = dir();
      const changed = markBotReadPositionsAt(ownerDir, positions);
      clearPending(ownerDir, validBotReadStateEntries(positions).map(([key]) => key));
      if (changed.length) notify(changed);
      return changed;
    },
    seed: (positions: unknown): string[] => {
      const ownerDir = dir();
      const prepared = prepareSeeds(ownerDir, positions);
      try {
        const changed = seedBotReadPositionsAt(ownerDir, prepared);
        clearPending(ownerDir, Object.keys(topicSeeds(prepared)));
        if (changed.length) notify(changed);
        recordSeedRecovery();
        return changed;
      } catch (error) {
        stageFailedSeeds(ownerDir, prepared);
        throw error;
      }
    },
    prune: (alive: { botIds?: readonly string[]; groupIds?: readonly string[] }): string[] => {
      const changed = pruneBotReadStateAt(dir(), alive);
      if (changed.length) notify(changed);
      return changed;
    },
    update: (raw: unknown): string[] => {
      const ownerDir = dir();
      const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
      const preparedSeed = body.seed === undefined ? undefined : prepareSeeds(ownerDir, body.seed);
      const markedKeys = new Set(validBotReadStateEntries(body.mark).map(([key]) => key));
      const nextBody = preparedSeed === undefined ? body : { ...body, seed: preparedSeed };
      try {
        const changed = applyBotReadStateUpdateAt(ownerDir, nextBody);
        clearPending(ownerDir, [...markedKeys, ...Object.keys(topicSeeds(preparedSeed))]);
        if (changed.length) notify(changed);
        if (preparedSeed !== undefined) recordSeedRecovery();
        return changed;
      } catch (error) {
        if (preparedSeed !== undefined) {
          const retained: BotReadStateMap = {};
          for (const [key, at] of Object.entries(topicSeeds(preparedSeed))) {
            if (!markedKeys.has(key)) retained[key] = at;
          }
          stageFailedSeeds(ownerDir, retained);
          if (Object.keys(retained).length) recordSeedFailure(error);
        }
        throw error;
      }
    },
    onChanged: (listener: (changedKeys: readonly string[]) => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

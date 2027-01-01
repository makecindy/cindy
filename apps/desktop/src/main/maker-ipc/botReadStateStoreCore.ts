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
  return typeof at === 'number' && Number.isFinite(at) && at >= 1;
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

type TopicSeedSource = 'automatic' | 'renderer';
type TopicSeeds = Map<string, { at: number; source: TopicSeedSource }>;
const pendingTopicSeedsByDir = new Map<string, TopicSeeds>();

function mergeTopicSeeds(current: BotReadStateMap, acknowledged: BotReadStateMap, seeds?: TopicSeeds): BotReadStateMap {
  if (!seeds?.size) return current;
  const next = { ...current };
  for (const [key, { at, source }] of seeds) {
    if (source === 'automatic' && next[key] !== undefined) continue;
    const position = Math.max(at, acknowledged[key] ?? 0);
    if (next[key] === position) continue;
    delete next[key];
    next[key] = position;
  }
  return next;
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
  const acknowledged = acknowledgedPositions ?? positions;
  const pending = pendingTopicSeedsByDir.get(path.resolve(dir));
  return {
    positions: pending ? normalizeBotReadState(mergeTopicSeeds(positions, acknowledged, pending)) : positions,
    acknowledgedPositions: acknowledged,
  };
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
  return commitReadStateReport(dir, { mark: positions }, 'automatic');
}

export function seedBotReadPositionsAt(dir: string, positions: unknown): string[] {
  return commitReadStateReport(dir, { seed: positions }, 'automatic');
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
  return commitReadStateReport(dir, body, 'renderer');
}

function commitReadStateReport(dir: string, body: Record<string, unknown>, source: TopicSeedSource): string[] {
  const ownerDir = path.resolve(dir);
  const pending = pendingTopicSeedsByDir.get(ownerDir);
  const topics: TopicSeeds = new Map(pending);
  const ordinary = new Map<string, number>();
  for (const [key, at] of validBotReadStateEntries(body.seed)) {
    if (!key.startsWith(TOPIC_KEY_PREFIX)) {
      ordinary.set(key, at);
      continue;
    }
    if (source === 'automatic' && topics.has(key)) continue;
    topics.delete(key);
    topics.set(key, { at, source });
  }
  try {
    const changed = writeReadStateReport(ownerDir, body, topics, ordinary);
    if (topics.size) {
      pendingTopicSeedsByDir.delete(ownerDir);
      recordSeedRecovery();
    }
    return changed;
  } catch (error) {
    for (const [key] of validBotReadStateEntries(body.mark)) {
      const retained = pending?.get(key);
      if (retained) topics.set(key, retained);
      else topics.delete(key);
    }
    if (topics.size) {
      pendingTopicSeedsByDir.set(ownerDir, topics.size > MAX_PENDING_TOPIC_SEEDS_PER_OWNER
        ? new Map([...topics].slice(-MAX_PENDING_TOPIC_SEEDS_PER_OWNER)) : topics);
      recordSeedFailure(error);
    }
    throw error;
  }
}

function writeReadStateReport(
  dir: string, body: Record<string, unknown>, topics: TopicSeeds, ordinary: Map<string, number>,
): string[] {
  const before = readDocumentStrict(dir);
  const acksBefore = before.acknowledgedPositions ?? before.positions;
  let positions = mergeTopicSeeds(before.positions, acksBefore, topics);
  let acknowledgedPositions = acksBefore;
  if (body.mark !== undefined) {
    positions = mergeBotReadPositions(positions, body.mark, 'mark').next;
    acknowledgedPositions = mergeBotReadPositions(acknowledgedPositions, body.mark, 'mark').next;
  }
  if (ordinary.size) positions = mergeBotReadPositions(positions, Object.fromEntries(ordinary), 'seed').next;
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
  const notify = (changed: string[]) => {
    if (changed.length) {
      for (const listener of listeners) {
        try { listener(changed); } catch { }
      }
    }
    return changed;
  };
  const dir = () => path.resolve(getDir());
  const load = (): BotReadStateMap => {
    const ownerDir = dir();
    if (pendingTopicSeedsByDir.has(ownerDir)) {
      try {
        notify(commitReadStateReport(ownerDir, {}, 'automatic'));
      } catch (error) {
        recordSeedFailure(error);
      }
    }
    return loadBotReadStateAt(ownerDir);
  };
  return {
    load,
    loadAcknowledged: () => loadAcknowledgedBotReadStateAt(dir()),
    readPosition: (key: string): number | null => load()[key] ?? null,
    readAcknowledgedPosition: (key: string): number | null => loadAcknowledgedBotReadStateAt(dir())[key] ?? null,
    mark: (positions: unknown) => notify(markBotReadPositionsAt(dir(), positions)),
    seed: (positions: unknown) => notify(seedBotReadPositionsAt(dir(), positions)),
    prune: (alive: { botIds?: readonly string[]; groupIds?: readonly string[] }) => notify(pruneBotReadStateAt(dir(), alive)),
    update: (raw: unknown) => notify(applyBotReadStateUpdateAt(dir(), raw)),
    onChanged: (listener: (changedKeys: readonly string[]) => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

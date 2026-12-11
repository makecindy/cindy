import type { HlcTimestamp } from './hlc';
import { hlcNodeId, isCanonicalHlc } from './hlc';

export const VOICE_DICTIONARY_SYNC_VERSION = 1;

export type GCounter = Record<string, number>;

export type DictionaryStage = 'candidate' | 'entry';

export type DictionaryTermSource = 'manual' | 'automatic';

export interface SyncAliasState {
  text: string;
  textStamp: HlcTimestamp;
  counters: GCounter;
  lastSeenAt: number;
}

export interface DictionaryIncarnation {
  tag: HlcTimestamp;
  text: string;
  textStamp: HlcTimestamp;
  source: DictionaryTermSource;
  stage: DictionaryStage;
  counters: GCounter;
  aliases: Record<string, SyncAliasState>;
  createdAt: number;
  updatedAt: number;
}

export interface DictionaryRecord {
  incarnations: Record<HlcTimestamp, DictionaryIncarnation>;
  tombstones: Record<HlcTimestamp, HlcTimestamp>;
}

export interface DictionarySuppression {
  text: string;
  stamp: HlcTimestamp;
}

export interface VoiceDictionarySyncState {
  version: typeof VOICE_DICTIONARY_SYNC_VERSION;
  mutationVector?: Record<string, HlcTimestamp>;
  records: Record<string, DictionaryRecord>;
  suppressed: Record<string, DictionarySuppression>;
}

export function createDictionaryMap<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

export function copyDictionaryMap<T>(map: Record<string, T> | undefined | null): Record<string, T> {
  const next = createDictionaryMap<T>();
  if (!map) return next;
  for (const key of Object.keys(map)) next[key] = map[key];
  return next;
}

export function withDictionaryKey<T>(
  map: Record<string, T> | undefined | null,
  key: string,
  value: T,
): Record<string, T> {
  const next = copyDictionaryMap(map);
  next[key] = value;
  return next;
}

export function hasDictionaryKey(map: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(map, key);
}

export function createEmptySyncState(): VoiceDictionarySyncState {
  return {
    version: VOICE_DICTIONARY_SYNC_VERSION,
    records: createDictionaryMap(),
    suppressed: createDictionaryMap(),
  };
}

export function isValidSyncState(raw: unknown): raw is VoiceDictionarySyncState {
  if (!isPlainRecord(raw)) return false;
  const candidate = raw as Partial<VoiceDictionarySyncState>;
  if (candidate.version !== VOICE_DICTIONARY_SYNC_VERSION) return false;
  if (!isPlainRecord(candidate.records) || !isPlainRecord(candidate.suppressed)) return false;
  if (candidate.mutationVector !== undefined) {
    if (!isPlainRecord(candidate.mutationVector)) return false;
    for (const [nodeId, stamp] of Object.entries(candidate.mutationVector)) {
      if (!isCanonicalHlc(stamp) || hlcNodeId(stamp) !== nodeId) return false;
    }
  }

  for (const record of Object.values(candidate.records)) {
    if (!isPlainRecord(record)) return false;
    const { incarnations, tombstones } = record as Partial<DictionaryRecord>;
    if (!isPlainRecord(incarnations) || !isPlainRecord(tombstones)) return false;
    for (const [tag, value] of Object.entries(tombstones)) {
      if (!isCanonicalHlc(tag) || !isCanonicalHlc(value)) return false;
    }
    for (const [tag, incarnation] of Object.entries(incarnations)) {
      if (!isCanonicalHlc(tag)) return false;
      if (!isValidIncarnation(incarnation)) return false;
      if ((incarnation as Partial<DictionaryIncarnation>).tag !== tag) return false;
    }
  }

  for (const suppression of Object.values(candidate.suppressed)) {
    if (!isPlainRecord(suppression)) return false;
    const { text, stamp } = suppression as Partial<DictionarySuppression>;
    if (typeof text !== 'string' || !isCanonicalHlc(stamp)) return false;
  }
  return true;
}

function isValidIncarnation(raw: unknown): boolean {
  if (!isPlainRecord(raw)) return false;
  const value = raw as Partial<DictionaryIncarnation>;
  if (!isCanonicalHlc(value.tag) || typeof value.text !== 'string') return false;
  if (!isCanonicalHlc(value.textStamp)) return false;
  if (value.source !== 'manual' && value.source !== 'automatic') return false;
  if (value.stage !== 'entry' && value.stage !== 'candidate') return false;
  if (!isValidTimestamp(value.createdAt) || !isValidTimestamp(value.updatedAt)) return false;
  if (!isValidCounter(value.counters)) return false;
  if (!isPlainRecord(value.aliases)) return false;
  for (const alias of Object.values(value.aliases)) {
    if (!isPlainRecord(alias)) return false;
    const aliasValue = alias as Partial<SyncAliasState>;
    if (typeof aliasValue.text !== 'string' || !isCanonicalHlc(aliasValue.textStamp)) return false;
    if (!isValidTimestamp(aliasValue.lastSeenAt)) return false;
    if (!isValidCounter(aliasValue.counters)) return false;
  }
  return true;
}

function isValidCounter(raw: unknown): boolean {
  if (!isPlainRecord(raw)) return false;
  for (const value of Object.values(raw)) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return false;
  }
  return true;
}

function isValidTimestamp(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function listLiveIncarnations(record: DictionaryRecord): DictionaryIncarnation[] {
  return Object.values(record.incarnations)
    .filter((incarnation) => !hasDictionaryKey(record.tombstones, incarnation.tag))
    .sort((a, b) => (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));
}

export function readCounterTotal(counters: GCounter): number {
  let total = 0;
  for (const value of Object.values(counters)) {
    if (Number.isFinite(value) && value > 0) total += Math.floor(value);
  }
  return total;
}

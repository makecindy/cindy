import { compareHlc, formatHlc, hlcWallMs, tickHlc, type HlcClock, type HlcTimestamp } from './hlc';
import { DICTIONARY_CANDIDATE_PROMOTION_COUNT } from '../dictionaryLearningPolicy';
import { MATERIALIZED_ID_PREFIX, materializeDictionary, pickDisplayText } from './materialize';
import { deriveMoveTag } from './move-tag';
import { createMovedAliasResolver } from './moved-aliases';
import { dictionaryTermKey, normalizeDictionaryTermText } from './text';
import {
  createAliasRemovalMarker,
  gcExpiredRemovedAliases,
  indexAliasRemovalMarkers,
  isAliasRemovalMarkerKey,
  readAliasStateVisibleCount,
  readAliasVisibleCount,
} from './alias-removal';
import {
  copyDictionaryMap,
  createDictionaryMap,
  hasDictionaryKey,
  listLiveIncarnations,
  readCounterTotal,
  withDictionaryKey,
  type DictionaryIncarnation,
  type DictionaryRecord,
  type DictionaryStage,
  type DictionaryTermSource,
  type SyncAliasState,
  type VoiceDictionarySyncState,
} from './types';

export interface MutationResult {
  state: VoiceDictionarySyncState;
  clock: HlcClock;
  changed: boolean;
}

export interface LearningEventInput {
  text: string;
  aliases?: string[];
  stage: DictionaryStage;
  nowMs: number;
}

export function recordLearningEvent(
  state: VoiceDictionarySyncState,
  clock: HlcClock,
  input: LearningEventInput,
): MutationResult {
  const text = normalizeDictionaryTermText(input.text);
  const key = dictionaryTermKey(text);
  if (!key) return { state, clock, changed: false };

  const record = state.records[key];
  const live = record ? listLiveIncarnations(record) : [];
  if (hasDictionaryKey(state.suppressed, key) && !live.some((item) => item.source === 'manual')) {
    return { state, clock, changed: false };
  }

  const aliasTexts = normalizeAliasTexts(input.aliases, key);
  const ticked = tickHlc(clock, input.nowMs);

  if (live.length === 0) {
    return {
      state: putRecord(state, key, {
        incarnations: {
          [ticked.stamp]: createIncarnation({
            tag: ticked.stamp,
            text,
            source: 'automatic',
            stage: input.stage,
            nodeId: clock.nodeId,
            aliasTexts,
            nowMs: input.nowMs,
          }),
        },
        tombstones: record?.tombstones ?? {},
      }),
      clock: ticked.clock,
      changed: true,
    };
  }

  const target = live[0];
  const targetAliases = createMovedAliasResolver(state)(key, target);
  const nextCount = live.reduce((sum, item) => sum + readCounterTotal(item.counters), 0) + 1;
  return {
    state: putRecord(state, key, {
      ...record!,
      incarnations: {
        ...copyDictionaryMap(record!.incarnations),
        [target.tag]: bumpIncarnation({ ...target, aliases: targetAliases }, {
          nodeId: clock.nodeId,
          stage: nextCount >= DICTIONARY_CANDIDATE_PROMOTION_COUNT ? 'entry' : input.stage,
          aliasTexts,
          stamp: ticked.stamp,
          nowMs: input.nowMs,
        }),
      },
    }, ticked.clock),
    clock: ticked.clock,
    changed: true,
  };
}

export interface SeedTermInput {
  allowTombstonedRevival?: boolean;
  text: string;
  source: DictionaryTermSource;
  stage: DictionaryStage;
  count: number;
  aliases?: ReadonlyArray<{ text: string; count?: number }>;
  nowMs: number;
}

export function promoteTermToEntry(
  state: VoiceDictionarySyncState,
  clock: HlcClock,
  input: { termKey: string; nowMs: number; markManual?: boolean },
): MutationResult {
  const key = dictionaryTermKey(input.termKey);
  const record = key ? state.records[key] : undefined;
  if (!key || !record) return { state, clock, changed: false };
  const live = listLiveIncarnations(record);
  const needsPromotion = live.some(
    (item) => item.stage !== 'entry' || (input.markManual === true && item.source !== 'manual'),
  );
  if (live.length === 0 || !needsPromotion) {
    return { state, clock, changed: false };
  }

  const ticked = tickHlc(clock, input.nowMs);
  const incarnations = copyDictionaryMap(record.incarnations);
  for (const incarnation of live) {
    const nextStage = 'entry';
    const nextSource = input.markManual === true ? 'manual' : incarnation.source;
    if (incarnation.stage === nextStage && incarnation.source === nextSource) continue;
    incarnations[incarnation.tag] = {
      ...incarnation,
      stage: nextStage,
      source: nextSource,
      updatedAt: Math.max(incarnation.updatedAt, input.nowMs),
    };
  }
  return {
    state: putRecord(state, key, { ...record, incarnations }, ticked.clock),
    clock: ticked.clock,
    changed: true,
  };
}

export function promoteEligibleDictionaryCandidates(
  state: VoiceDictionarySyncState,
  clock: HlcClock,
  nowMs: number,
): MutationResult {
  let next = state;
  let nextClock = clock;
  for (const [key, record] of Object.entries(state.records)) {
    const live = listLiveIncarnations(record);
    if (hasDictionaryKey(state.suppressed, key) || live.some((item) => item.stage === 'entry')) continue;
    const count = live.reduce((sum, item) => sum + readCounterTotal(item.counters), 0);
    if (count < DICTIONARY_CANDIDATE_PROMOTION_COUNT) continue;
    const promoted = promoteTermToEntry(next, nextClock, {
      termKey: key,
      nowMs: Math.max(nowMs, ...live.map((item) => item.updatedAt)),
    });
    next = promoted.state;
    nextClock = promoted.clock;
  }
  return { state: next, clock: nextClock, changed: next !== state };
}

export function seedTerm(
  state: VoiceDictionarySyncState,
  clock: HlcClock,
  input: SeedTermInput,
): MutationResult {
  const text = normalizeDictionaryTermText(input.text);
  const key = dictionaryTermKey(text);
  if (!key) return { state, clock, changed: false };
  const existing = state.records[key];
  if (existing && listLiveIncarnations(existing).length > 0) {
    return { state, clock, changed: false };
  }
  if (existing && input.allowTombstonedRevival === false) {
    return { state, clock, changed: false };
  }
  if (input.source === 'automatic' && hasDictionaryKey(state.suppressed, key)) {
    return { state, clock, changed: false };
  }

  const ticked = tickHlc(clock, input.nowMs);
  const count = Math.max(1, Math.floor(input.count));
  const incarnation = createIncarnation({
    tag: ticked.stamp,
    text,
    source: input.source,
    stage: input.stage,
    nodeId: clock.nodeId,
    aliasTexts: [],
    nowMs: input.nowMs,
  });

  const aliases = createDictionaryMap<SyncAliasState>();
  for (const alias of input.aliases ?? []) {
    const aliasText = normalizeDictionaryTermText(alias?.text);
    const aliasKey = dictionaryTermKey(aliasText);
    if (!aliasKey || aliasKey === key || hasDictionaryKey(aliases, aliasKey)) continue;
    aliases[aliasKey] = {
      text: aliasText,
      textStamp: ticked.stamp,
      counters: withDictionaryKey(null, clock.nodeId, Math.max(1, Math.floor(alias?.count ?? 1))),
      lastSeenAt: input.nowMs,
    };
  }

  const incarnations = createDictionaryMap<DictionaryIncarnation>();
  incarnations[ticked.stamp] = {
    ...incarnation,
    counters: withDictionaryKey(null, clock.nodeId, count),
    aliases,
  };
  return {
    state: putRecord(state, key, {
      incarnations: { ...copyDictionaryMap(existing?.incarnations), ...incarnations },
      tombstones: copyDictionaryMap(existing?.tombstones),
    }),
    clock: ticked.clock,
    changed: true,
  };
}

export interface ManualEntryInput {
  text: string;
  nowMs: number;
}

export function addManualEntry(
  state: VoiceDictionarySyncState,
  clock: HlcClock,
  input: ManualEntryInput,
): MutationResult {
  const text = normalizeDictionaryTermText(input.text);
  const key = dictionaryTermKey(text);
  if (!key) return { state, clock, changed: false };

  const record = state.records[key];
  const live = record ? listLiveIncarnations(record) : [];
  const noop = live.some((item) => item.source === 'manual' && item.stage === 'entry');
  if (noop) return { state, clock, changed: false };

  const ticked = tickHlc(clock, input.nowMs);
  return {
    state: putRecord(state, key, {
      incarnations: {
        ...copyDictionaryMap(record?.incarnations),
        [ticked.stamp]: createIncarnation({
          tag: ticked.stamp,
          text,
          source: 'manual',
          stage: 'entry',
          nodeId: clock.nodeId,
          aliasTexts: [],
          nowMs: input.nowMs,
        }),
      },
      tombstones: record?.tombstones ?? {},
    }),
    clock: ticked.clock,
    changed: true,
  };
}

export interface DeleteTermsInput {
  termKeys: ReadonlyArray<string>;
  nowMs: number;
  suppressAutomatic?: boolean;
}

export function deleteTerms(
  state: VoiceDictionarySyncState,
  clock: HlcClock,
  input: DeleteTermsInput,
): MutationResult {
  let nextState = state;
  let nextClock = clock;
  let changed = false;

  for (const rawKey of input.termKeys) {
    const key = dictionaryTermKey(rawKey);
    const record = key ? nextState.records[key] : undefined;
    if (!record) continue;
    const live = listLiveIncarnations(record);
    if (live.length === 0) continue;

    const ticked = tickHlc(nextClock, input.nowMs);
    nextClock = ticked.clock;

    const tombstones: Record<HlcTimestamp, HlcTimestamp> = copyDictionaryMap(record.tombstones);
    for (const incarnation of live) tombstones[incarnation.tag] = ticked.stamp;

    const isAutomatic = !live.some((item) => item.source === 'manual');
    nextState = putRecord(nextState, key, { ...record, tombstones }, ticked.clock);
    if (input.suppressAutomatic !== false && isAutomatic && !hasDictionaryKey(nextState.suppressed, key)) {
      nextState = {
        ...nextState,
        suppressed: withDictionaryKey(nextState.suppressed, key, {
          text: pickDisplayText(live),
          stamp: ticked.stamp,
        }),
      };
    }
    changed = true;
  }

  return { state: nextState, clock: nextClock, changed };
}

export interface RenameTermInput {
  termKey: string;
  nextText: string;
  nowMs: number;
}

export function renameTerm(
  state: VoiceDictionarySyncState,
  clock: HlcClock,
  input: RenameTermInput,
): MutationResult {
  const fromKey = dictionaryTermKey(input.termKey);
  const nextText = normalizeDictionaryTermText(input.nextText);
  const toKey = dictionaryTermKey(nextText);
  if (!fromKey || !toKey) return { state, clock, changed: false };

  const record = state.records[fromKey];
  const resolveMovedAliases = createMovedAliasResolver(state);
  const live = record
    ? listLiveIncarnations(record).map((incarnation) => ({
        ...incarnation,
        aliases: resolveMovedAliases(fromKey, incarnation),
      }))
    : [];
  if (live.length === 0) return { state, clock, changed: false };

  if (fromKey !== toKey) {
    const ticked = tickHlc(clock, input.nowMs);
    const moved = createDictionaryMap<DictionaryIncarnation>();
    for (const incarnation of live) {
      const movedTag = deriveMoveTag(incarnation.tag, toKey);
      moved[movedTag] = {
        ...incarnation,
        tag: movedTag,
        text: nextText,
        textStamp: ticked.stamp,
        source: 'manual',
        stage: 'entry',
        updatedAt: input.nowMs,
      };
    }

    const removed = deleteTerms(state, ticked.clock, {
      termKeys: [fromKey],
      nowMs: input.nowMs,
      suppressAutomatic: false,
    });

    const target = removed.state.records[toKey];
    return {
      state: putRecord(removed.state, toKey, {
        incarnations: { ...copyDictionaryMap(target?.incarnations), ...moved },
        tombstones: copyDictionaryMap(target?.tombstones),
      }),
      clock: removed.clock,
      changed: true,
    };
  }

  if (live.every((item) => item.text === nextText && item.source === 'manual')) {
    return { state, clock, changed: false };
  }

  const ticked = tickHlc(clock, input.nowMs);
  const incarnations: Record<HlcTimestamp, DictionaryIncarnation> = copyDictionaryMap(record!.incarnations);
  for (const incarnation of live) {
    incarnations[incarnation.tag] = {
      ...incarnation,
      text: nextText,
      textStamp: ticked.stamp,
      source: 'manual',
      updatedAt: Math.max(incarnation.updatedAt, input.nowMs),
    };
  }
  return {
    state: putRecord(state, fromKey, { ...record!, incarnations }),
    clock: ticked.clock,
    changed: true,
  };
}

export interface ReplaceTermAliasesInput {
  termKey: string;
  primaryText?: string;
  aliases: ReadonlyArray<string>;
  nowMs: number;
}

export function replaceTermAliases(
  state: VoiceDictionarySyncState,
  clock: HlcClock,
  input: ReplaceTermAliasesInput,
): MutationResult {
  const key = dictionaryTermKey(input.termKey);
  const record = key ? state.records[key] : undefined;
  const resolveMovedAliases = createMovedAliasResolver(state);
  const live = record
    ? listLiveIncarnations(record).map((incarnation) => ({
        ...incarnation,
        aliases: resolveMovedAliases(key, incarnation),
      }))
    : [];
  if (!key || !record || live.length === 0) return { state, clock, changed: false };

  const primaryKey = dictionaryTermKey(input.primaryText ?? input.termKey);
  const aliasTexts = normalizeAliasTexts(input.aliases, primaryKey);
  const desired = new Map(aliasTexts.map((text) => [dictionaryTermKey(text), text]));
  const current = new Map<string, { text: string; stamp: HlcTimestamp }>();
  for (const incarnation of live) {
    const removalIndex = indexAliasRemovalMarkers(incarnation.aliases);
    for (const [aliasKey, alias] of Object.entries(incarnation.aliases)) {
      if (isAliasRemovalMarkerKey(aliasKey)) continue;
      const removal = removalIndex.get(aliasKey);
      if (readAliasStateVisibleCount(alias, removal) === 0) continue;
      const existing = current.get(aliasKey);
      if (!existing || compareHlc(alias.textStamp, existing.stamp) > 0) {
        current.set(aliasKey, { text: alias.text, stamp: alias.textStamp });
      }
    }
  }
  const unchanged =
    current.size === desired.size &&
    [...desired].every(([aliasKey, text]) => current.get(aliasKey)?.text === text) &&
    live.every((incarnation) => incarnation.source === 'manual' && incarnation.stage === 'entry');
  if (unchanged) return { state, clock, changed: false };

  const ticked = tickHlc(clock, input.nowMs);
  const primaryTag = [...live].sort((a, b) => a.tag.localeCompare(b.tag))[0].tag;
  const incarnations = copyDictionaryMap(record.incarnations);

  for (const incarnation of live) {
    const aliases = copyDictionaryMap(incarnation.aliases);
    const floors = indexAliasRemovalMarkers(incarnation.aliases);

    for (const [aliasKey, existing] of Object.entries(incarnation.aliases)) {
      if (isAliasRemovalMarkerKey(aliasKey)) continue;
      const desiredText = desired.get(aliasKey);
      if (desiredText !== undefined) {
        if (existing.text !== desiredText) {
          aliases[aliasKey] = {
            ...existing,
            text: desiredText,
            textStamp: ticked.stamp,
          };
        }
        continue;
      }

      const removal = floors?.get(aliasKey);
      const visibleCount = readAliasStateVisibleCount(existing, removal);
      if (visibleCount === 0) continue;
      const counterVisibleCount = readAliasVisibleCount(existing.counters, removal?.floor);
      for (const [counterNodeId, rawCount] of Object.entries(existing.counters)) {
        const removedCount = Math.floor(rawCount);
        if (removedCount <= (removal?.floor[counterNodeId] ?? 0)) continue;
        const marker = createAliasRemovalMarker(ticked.stamp, {
          aliasKey,
          counterNodeId,
          removedCount,
        });
        aliases[marker.key] = marker.state;
      }
      if (counterVisibleCount === 0) {
        const fallbackCounter = Object.entries(existing.counters)
          .filter(([, rawCount]) => Math.floor(rawCount) > 0)
          .sort(([nodeA], [nodeB]) => nodeA.localeCompare(nodeB))[0];
        if (fallbackCounter) {
          const [counterNodeId, rawCount] = fallbackCounter;
          const marker = createAliasRemovalMarker(ticked.stamp, {
            aliasKey,
            counterNodeId,
            removedCount: Math.floor(rawCount),
          });
          aliases[marker.key] = marker.state;
        }
      }
    }

    if (incarnation.tag === primaryTag) {
      for (const [aliasKey, text] of desired) {
        if (current.has(aliasKey)) continue;
        const existing = aliases[aliasKey];
        const removal = floors?.get(aliasKey);
        const counters = copyDictionaryMap(existing?.counters);
        counters[clock.nodeId] =
          Math.max(counters[clock.nodeId] ?? 0, removal?.floor[clock.nodeId] ?? 0) + 1;
        aliases[aliasKey] = {
          ...(existing ?? {
            counters,
            lastSeenAt: input.nowMs,
          }),
          text,
          textStamp: ticked.stamp,
          counters,
          lastSeenAt: Math.max(existing?.lastSeenAt ?? 0, input.nowMs),
        };
      }
    }

    incarnations[incarnation.tag] = {
      ...incarnation,
      source: 'manual',
      stage: 'entry',
      aliases,
      updatedAt: Math.max(incarnation.updatedAt, input.nowMs),
    };
  }

  return {
    state: putRecord(state, key, { ...record, incarnations }, ticked.clock),
    clock: ticked.clock,
    changed: true,
  };
}

export function termKeyFromMaterializedId(
  state: VoiceDictionarySyncState,
  entryId: string,
  limits?: Parameters<typeof materializeDictionary>[1],
): string | null {
  const trimmed = entryId.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith(MATERIALIZED_ID_PREFIX)) {
    const key = trimmed.slice(MATERIALIZED_ID_PREFIX.length);
    return hasDictionaryKey(state.records, key) ? key : null;
  }
  const match = materializeDictionary(state, limits).entries.find((entry) => entry.id === trimmed);
  return match ? dictionaryTermKey(match.text) : null;
}

export interface GcOptions {
  nowMs: number;
  ttlMs: number;
}

export const DEFAULT_TOMBSTONE_TTL_MS = 180 * 24 * 60 * 60 * 1000;

export const MAX_AUTOMATIC_CANDIDATE_RECORDS = 2_000;

export function pruneWeakAutomaticCandidates(
  state: VoiceDictionarySyncState,
  clock: HlcClock,
  options: { maxRecords?: number; nowMs: number },
): MutationResult {
  const limit = Math.max(0, options.maxRecords ?? MAX_AUTOMATIC_CANDIDATE_RECORDS);
  const candidates: Array<{ key: string; weight: number }> = [];
  for (const [key, record] of Object.entries(state.records)) {
    const live = listLiveIncarnations(record);
    if (live.length === 0) continue;
    if (live.some((item) => item.stage === 'entry' || item.source === 'manual')) continue;
    candidates.push({
      key,
      weight: live.reduce((sum, item) => sum + readCounterTotal(item.counters), 0),
    });
  }
  if (candidates.length <= limit) return { state, clock, changed: false };

  const doomed = candidates
    .sort((a, b) => a.weight - b.weight || (a.key < b.key ? -1 : 1))
    .slice(0, candidates.length - limit)
    .map((item) => item.key);

  return deleteTerms(state, clock, {
    termKeys: doomed,
    nowMs: options.nowMs,
    suppressAutomatic: false,
  });
}

export function gcTombstones(
  state: VoiceDictionarySyncState,
  options: GcOptions,
): VoiceDictionarySyncState {
  const threshold = options.nowMs - options.ttlMs;
  const hasExpiredState = Object.values(state.records).some(
    (record) =>
      Object.values(record.tombstones).some((stamp) => hlcWallMs(stamp) < threshold) ||
      Object.values(record.incarnations).some((incarnation) =>
        Object.entries(incarnation.aliases).some(
          ([aliasKey, alias]) =>
            isAliasRemovalMarkerKey(aliasKey) && hlcWallMs(alias.textStamp) < threshold,
        ),
      ),
  );
  if (!hasExpiredState) return state;

  const resolveMovedAliases = createMovedAliasResolver(state);
  const records: Record<string, DictionaryRecord> = createDictionaryMap<DictionaryRecord>();
  let changed = false;

  for (const [key, record] of Object.entries(state.records)) {
    const tombstones: Record<HlcTimestamp, HlcTimestamp> = createDictionaryMap<HlcTimestamp>();
    const expired = new Set<HlcTimestamp>();
    for (const [tag, stamp] of Object.entries(record.tombstones)) {
      if (hlcWallMs(stamp) < threshold) {
        expired.add(tag);
        changed = true;
      }
      else tombstones[tag] = stamp;
    }
    const incarnations: Record<HlcTimestamp, DictionaryIncarnation> = createDictionaryMap<DictionaryIncarnation>();
    for (const [tag, incarnation] of Object.entries(record.incarnations)) {
      if (!expired.has(tag)) {
        const resolvedAliases = resolveMovedAliases(key, incarnation);
        const aliases = gcExpiredRemovedAliases(resolvedAliases, threshold);
        changed = changed || aliases !== resolvedAliases;
        incarnations[tag] = {
          ...incarnation,
          aliases,
        };
      }
    }
    if (Object.keys(incarnations).length > 0 || Object.keys(tombstones).length > 0) {
      records[key] = { incarnations, tombstones };
    }
  }

  return changed ? { ...state, records } : state;
}

function putRecord(
  state: VoiceDictionarySyncState,
  key: string,
  record: DictionaryRecord,
  mutationClock?: HlcClock,
): VoiceDictionarySyncState {
  const next = { ...state, records: withDictionaryKey(state.records, key, record) };
  if (mutationClock) {
    next.mutationVector = withDictionaryKey(state.mutationVector, mutationClock.nodeId, formatHlc(mutationClock));
  }
  return next;
}

function createIncarnation(input: {
  tag: HlcTimestamp;
  text: string;
  source: DictionaryTermSource;
  stage: DictionaryStage;
  nodeId: string;
  aliasTexts: ReadonlyArray<string>;
  nowMs: number;
}): DictionaryIncarnation {
  return {
    tag: input.tag,
    text: input.text,
    textStamp: input.tag,
    source: input.source,
    stage: input.stage,
    counters: { [input.nodeId]: 1 },
    aliases: buildAliases({}, input.aliasTexts, input.nodeId, input.tag, input.nowMs),
    createdAt: input.nowMs,
    updatedAt: input.nowMs,
  };
}

function bumpIncarnation(
  incarnation: DictionaryIncarnation,
  input: {
    nodeId: string;
    stage: DictionaryStage;
    aliasTexts: ReadonlyArray<string>;
    stamp: HlcTimestamp;
    nowMs: number;
  },
): DictionaryIncarnation {
  return {
    ...incarnation,
    stage: incarnation.stage === 'entry' || input.stage === 'entry' ? 'entry' : 'candidate',
    counters: {
      ...copyDictionaryMap(incarnation.counters),
      [input.nodeId]: (incarnation.counters[input.nodeId] ?? 0) + 1,
    },
    aliases: buildAliases(incarnation.aliases, input.aliasTexts, input.nodeId, input.stamp, input.nowMs),
    updatedAt: Math.max(incarnation.updatedAt, input.nowMs),
  };
}

function buildAliases(
  current: Record<string, SyncAliasState>,
  aliasTexts: ReadonlyArray<string>,
  nodeId: string,
  stamp: HlcTimestamp,
  nowMs: number,
): Record<string, SyncAliasState> {
  if (aliasTexts.length === 0) return current;
  const next: Record<string, SyncAliasState> = copyDictionaryMap(current);
  for (const aliasText of aliasTexts) {
    const aliasKey = dictionaryTermKey(aliasText);
    if (!aliasKey) continue;
    const existing = next[aliasKey];
    next[aliasKey] = existing
      ? {
          text: aliasText,
          textStamp: stamp,
          counters: { ...existing.counters, [nodeId]: (existing.counters[nodeId] ?? 0) + 1 },
          lastSeenAt: Math.max(existing.lastSeenAt, nowMs),
        }
      : {
          text: aliasText,
          textStamp: stamp,
          counters: { [nodeId]: 1 },
          lastSeenAt: nowMs,
        };
  }
  return next;
}

function normalizeAliasTexts(aliases: ReadonlyArray<string> | undefined, termKey: string): string[] {
  if (!aliases || aliases.length === 0) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of aliases) {
    const text = normalizeDictionaryTermText(raw);
    const key = dictionaryTermKey(text);
    if (!key || key === termKey || isAliasRemovalMarkerKey(key) || seen.has(key)) continue;
    seen.add(key);
    result.push(text);
  }
  return result;
}

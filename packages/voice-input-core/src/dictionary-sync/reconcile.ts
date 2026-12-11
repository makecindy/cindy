import { tickHlc, type HlcClock } from './hlc';
import { deleteTerms, promoteTermToEntry, seedTerm, type MutationResult } from './mutate';
import { dictionaryTermKey, normalizeDictionaryTermText } from './text';
import {
  hasDictionaryKey,
  withDictionaryKey,
  type DictionaryTermSource,
  type VoiceDictionarySyncState,
} from './types';

export interface LocalDictionarySnapshot {
  entries: ReadonlyArray<{
    text: string;
    source: DictionaryTermSource;
    frequency?: number;
    aliases?: ReadonlyArray<{ text: string; count?: number }>;
  }>;
  suppressedTexts: ReadonlyArray<string>;
  candidates?: ReadonlyArray<{
    text: string;
    evidenceCount?: number;
    aliases?: ReadonlyArray<{ text: string; count?: number }>;
  }>;
}

export interface ReconcileInput {
  snapshot: LocalDictionarySnapshot;
  lastMaterializedKeys: ReadonlyArray<string>;
  allowTombstonedRevival?: boolean;
  nowMs: number;
}

export function reconcileFromLocalSnapshot(
  state: VoiceDictionarySyncState,
  clock: HlcClock,
  input: ReconcileInput,
): MutationResult {
  let nextState = state;
  let nextClock = clock;
  let changed = false;

  for (const rawText of input.snapshot.suppressedTexts ?? []) {
    const text = normalizeDictionaryTermText(rawText);
    const key = dictionaryTermKey(text);
    if (!key || hasDictionaryKey(nextState.suppressed, key)) continue;
    const result = deleteTerms(nextState, nextClock, {
      termKeys: [key],
      nowMs: input.nowMs,
      suppressAutomatic: true,
    });
    nextState = result.state;
    nextClock = result.clock;
    if (!hasDictionaryKey(nextState.suppressed, key)) {
      const stamped = addSuppression(nextState, nextClock, key, text, input.nowMs);
      nextState = stamped.state;
      nextClock = stamped.clock;
    }
    changed = true;
  }

  const currentByKey = new Map<
    string,
    {
      text: string;
      source: DictionaryTermSource;
      frequency: number;
      aliases: ReadonlyArray<{ text: string; count?: number }>;
    }
  >();
  for (const entry of input.snapshot.entries) {
    const text = normalizeDictionaryTermText(entry.text);
    const key = dictionaryTermKey(text);
    if (!key) continue;
    currentByKey.set(key, {
      text,
      source: entry.source === 'manual' ? 'manual' : 'automatic',
      frequency: readCount(entry.frequency),
      aliases: entry.aliases ?? [],
    });
  }

  const previousKeys = new Set(
    input.lastMaterializedKeys.map((key) => dictionaryTermKey(key)).filter(Boolean),
  );

  for (const [key, entry] of currentByKey) {
    if (previousKeys.has(key)) continue;
    const result = seedTerm(nextState, nextClock, {
      text: entry.text,
      source: entry.source,
      stage: 'entry',
      count: entry.frequency,
      aliases: entry.aliases,
      nowMs: input.nowMs,
      allowTombstonedRevival: input.allowTombstonedRevival ?? true,
    });
    if (!result.changed) {
      const promoted = promoteTermToEntry(nextState, nextClock, { termKey: key, nowMs: input.nowMs });
      if (promoted.changed) {
        nextState = promoted.state;
        nextClock = promoted.clock;
        changed = true;
      }
      continue;
    }
    nextState = result.state;
    nextClock = result.clock;
    changed = true;
  }

  for (const candidate of input.snapshot.candidates ?? []) {
    const text = normalizeDictionaryTermText(candidate.text);
    const key = dictionaryTermKey(text);
    if (!key || hasDictionaryKey(nextState.records, key) || currentByKey.has(key)) continue;
    const result = seedTerm(nextState, nextClock, {
      text,
      source: 'automatic',
      stage: 'candidate',
      count: readCount(candidate.evidenceCount),
      aliases: candidate.aliases,
      nowMs: input.nowMs,
    });
    nextState = result.state;
    nextClock = result.clock;
    changed = changed || result.changed;
  }

  const removedKeys = [...previousKeys].filter((key) => !currentByKey.has(key));
  if (removedKeys.length > 0) {
    const result = deleteTerms(nextState, nextClock, {
      termKeys: removedKeys,
      nowMs: input.nowMs,
      suppressAutomatic: false,
    });
    nextState = result.state;
    nextClock = result.clock;
    changed = changed || result.changed;
  }

  return { state: nextState, clock: nextClock, changed };
}

function readCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 1;
}

function addSuppression(
  state: VoiceDictionarySyncState,
  clock: HlcClock,
  key: string,
  text: string,
  nowMs: number,
): { state: VoiceDictionarySyncState; clock: HlcClock } {
  const ticked = tickHlc(clock, nowMs);
  return {
    state: {
      ...state,
      suppressed: withDictionaryKey(state.suppressed, key, { text, stamp: ticked.stamp }),
    },
    clock: ticked.clock,
  };
}

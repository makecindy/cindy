import { describe, expect, it } from 'vitest';

import {
  addManualEntry,
  createEmptySyncState,
  createHlcClock,
  DEFAULT_MATERIALIZE_LIMITS,
  deleteTerms,
  materializeDictionary,
  mergeSyncStates,
  reconcileFromLocalSnapshot,
} from '../dictionary-sync';

describe('墓碑与重建', () => {
  it('降级回收允许越过墓碑重建(老客户端刚加回来的词)', () => {
    const added = addManualEntry(createEmptySyncState(), createHlcClock('a', 1_000), {
      text: 'Cindy',
      nowMs: 1_000,
    });
    const removed = deleteTerms(added.state, added.clock, { termKeys: ['cindy'], nowMs: 2_000 });

    const result = reconcileFromLocalSnapshot(removed.state, removed.clock, {
      snapshot: { entries: [{ text: 'Cindy', source: 'manual', frequency: 3 }], suppressedTexts: [] },
      lastMaterializedKeys: [],
      nowMs: 3_000,
    });

    expect(materializeDictionary(result.state).entries.map((entry) => entry.text)).toEqual(['Cindy']);
  });

  it('sidecar 恢复不越过墓碑 —— 别的设备删掉的词不会复活', () => {
    const added = addManualEntry(createEmptySyncState(), createHlcClock('b', 1_000), {
      text: 'Cindy',
      nowMs: 1_000,
    });
    const peerAfterDelete = deleteTerms(added.state, added.clock, {
      termKeys: ['cindy'],
      nowMs: 2_000,
    });

    const merged = mergeSyncStates(createEmptySyncState(), peerAfterDelete.state);
    const recovered = reconcileFromLocalSnapshot(merged, createHlcClock('a', 5_000), {
      snapshot: { entries: [{ text: 'Cindy', source: 'manual', frequency: 9 }], suppressedTexts: [] },
      lastMaterializedKeys: [],
      nowMs: 5_000,
      allowTombstonedRevival: false,
    });

    expect(materializeDictionary(recovered.state).entries).toEqual([]);
    expect(materializeDictionary(mergeSyncStates(recovered.state, peerAfterDelete.state)).entries)
      .toEqual([]);
  });

  it('恢复模式仍然认领对端没删过的词', () => {
    const peer = addManualEntry(createEmptySyncState(), createHlcClock('b', 1_000), {
      text: 'Orca',
      nowMs: 1_000,
    });
    const recovered = reconcileFromLocalSnapshot(peer.state, createHlcClock('a', 5_000), {
      snapshot: {
        entries: [
          { text: 'Orca', source: 'manual', frequency: 4 },
          { text: 'Vibe Coding', source: 'manual', frequency: 2 },
        ],
        suppressedTexts: [],
      },
      lastMaterializedKeys: [],
      nowMs: 5_000,
      allowTombstonedRevival: false,
    });

    expect(materializeDictionary(recovered.state).entries.map((entry) => entry.text).sort()).toEqual([
      'Orca',
      'Vibe Coding',
    ]);
  });

  it('降级期间老客户端把候选词转正,回收要认下这次转正', () => {
    const seeded = reconcileFromLocalSnapshot(createEmptySyncState(), createHlcClock('a', 1_000), {
      snapshot: {
        entries: [],
        suppressedTexts: [],
        candidates: [{ text: 'Cindy', evidenceCount: 2 }],
      },
      lastMaterializedKeys: [],
      nowMs: 1_000,
    });
    expect(materializeDictionary(seeded.state).candidates.map((item) => item.text)).toEqual(['Cindy']);

    const promoted = reconcileFromLocalSnapshot(seeded.state, seeded.clock, {
      snapshot: {
        entries: [{ text: 'Cindy', source: 'automatic', frequency: 2 }],
        suppressedTexts: [],
      },
      lastMaterializedKeys: [],
      nowMs: 2_000,
    });

    const materialized = materializeDictionary(promoted.state);
    expect(materialized.entries.map((entry) => entry.text)).toEqual(['Cindy']);
    expect(materialized.candidates).toEqual([]);
    expect(materialized.entries[0].frequency).toBe(2);
  });
});

describe('上限裁决', () => {
  it('手动词条不会被高频自动词条挤出上限,展示顺序仍按频次', () => {
    let state = createEmptySyncState();
    let clock = createHlcClock('a', 1_000);
    for (let index = 0; index < 5; index += 1) {
      const result = reconcileFromLocalSnapshot(state, clock, {
        snapshot: {
          entries: [{ text: `auto-${index}`, source: 'automatic', frequency: 50 + index }],
          suppressedTexts: [],
        },
        lastMaterializedKeys: [],
        nowMs: 1_000 + index,
      });
      state = result.state;
      clock = result.clock;
    }
    const manual = addManualEntry(state, clock, { text: '内部代号', nowMs: 2_000 });
    state = manual.state;

    const materialized = materializeDictionary(state, { ...DEFAULT_MATERIALIZE_LIMITS, maxEntries: 3 });
    const texts = materialized.entries.map((entry) => entry.text);
    expect(texts).toContain('内部代号');
    expect(texts).toHaveLength(3);
    const frequencies = materialized.entries.map((entry) => entry.frequency);
    expect([...frequencies].sort((a, b) => b - a)).toEqual(frequencies);
  });
});

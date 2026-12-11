import { describe, expect, it } from 'vitest';

import {
  DEFAULT_TOMBSTONE_TTL_MS,
  addManualEntry,
  buildStateVersionVector,
  createEmptySyncState,
  createHlcClock,
  deleteTerms,
  gcTombstones,
  materializeDictionary,
  mergeSyncStates,
  recordLearningEvent,
  reconcileFromLocalSnapshot,
  versionVectorDominates,
  type HlcClock,
  type VoiceDictionarySyncState,
} from '../dictionary-sync';

const PROTOTYPE_NAMES = [
  'constructor',
  'toString',
  'valueOf',
  'hasOwnProperty',
  '__proto__',
  'isPrototypeOf',
  'propertyIsEnumerable',
];

interface Device {
  state: VoiceDictionarySyncState;
  clock: HlcClock;
}

function device(nodeId: string, wallMs = 1_000): Device {
  return { state: createEmptySyncState(), clock: createHlcClock(nodeId, wallMs) };
}

describe('原型链成员名作为词条', () => {
  it('能被手动添加,并且真的出现在词典里', () => {
    const a = device('a');
    for (const [index, name] of PROTOTYPE_NAMES.entries()) {
      const result = addManualEntry(a.state, a.clock, { text: name, nowMs: 1_000 + index });
      expect(result.changed).toBe(true);
      a.state = result.state;
      a.clock = result.clock;
    }
    const texts = materializeDictionary(a.state).entries.map((entry) => entry.text).sort();
    expect(texts).toEqual([...PROTOTYPE_NAMES].sort());
  });

  it('能被自动学习记录,频次正常累积', () => {
    const a = device('a');
    for (let round = 0; round < 3; round += 1) {
      const result = recordLearningEvent(a.state, a.clock, {
        text: 'constructor',
        aliases: ['construct or'],
        stage: 'entry',
        nowMs: 1_000 + round,
      });
      expect(result.changed).toBe(true);
      a.state = result.state;
      a.clock = result.clock;
    }
    const entry = materializeDictionary(a.state).entries[0];
    expect(entry.text).toBe('constructor');
    expect(entry.frequency).toBe(3);
  });

  it('能被删除,并且抑制集合对它生效', () => {
    const a = device('a');
    const learned = recordLearningEvent(a.state, a.clock, {
      text: 'toString',
      aliases: ['to string'],
      stage: 'entry',
      nowMs: 1_000,
    });
    a.state = learned.state;
    a.clock = learned.clock;

    const removed = deleteTerms(a.state, a.clock, { termKeys: ['tostring'], nowMs: 2_000 });
    a.state = removed.state;
    a.clock = removed.clock;
    expect(materializeDictionary(a.state).entries).toEqual([]);
    expect(materializeDictionary(a.state).suppressedTexts).toEqual(['toString']);

    const relearn = recordLearningEvent(a.state, a.clock, {
      text: 'toString',
      aliases: ['to string'],
      stage: 'entry',
      nowMs: 3_000,
    });
    expect(materializeDictionary(relearn.state).entries).toEqual([]);
  });

  it('跨设备合并不丢失', () => {
    const a = device('a');
    const b = device('b', 5_000);
    const learnedA = recordLearningEvent(a.state, a.clock, {
      text: '__proto__',
      aliases: ['proto'],
      stage: 'entry',
      nowMs: 1_000,
    });
    a.state = learnedA.state;
    const learnedB = recordLearningEvent(b.state, b.clock, {
      text: 'valueOf',
      aliases: ['value of'],
      stage: 'entry',
      nowMs: 6_000,
    });
    b.state = learnedB.state;

    const merged = mergeSyncStates(a.state, b.state);
    expect(materializeDictionary(merged).entries.map((entry) => entry.text).sort()).toEqual([
      '__proto__',
      'valueOf',
    ]);
    expect(materializeDictionary(mergeSyncStates(b.state, a.state))).toEqual(
      materializeDictionary(merged),
    );
  });

  it('墓碑回收不会丢掉存活的原型名词条', () => {
    const a = device('a');
    const kept = addManualEntry(a.state, a.clock, { text: '__proto__', nowMs: 1_000 });
    a.state = kept.state;
    a.clock = kept.clock;
    const doomed = addManualEntry(a.state, a.clock, { text: 'Orca', nowMs: 1_100 });
    a.state = doomed.state;
    a.clock = doomed.clock;
    const removed = deleteTerms(a.state, a.clock, { termKeys: ['orca'], nowMs: 2_000 });
    a.state = removed.state;

    const collected = gcTombstones(a.state, {
      nowMs: 2_000 + DEFAULT_TOMBSTONE_TTL_MS + 1,
      ttlMs: DEFAULT_TOMBSTONE_TTL_MS,
    });
    expect(materializeDictionary(collected).entries.map((entry) => entry.text)).toEqual(['__proto__']);
  });

  it('首次迁移时不会被当成「已存在」而静默丢弃', () => {
    const result = reconcileFromLocalSnapshot(createEmptySyncState(), createHlcClock('a', 1_000), {
      snapshot: {
        entries: PROTOTYPE_NAMES.map((name, index) => ({
          text: name,
          source: 'manual' as const,
          frequency: index + 2,
        })),
        suppressedTexts: [],
      },
      lastMaterializedKeys: [],
      nowMs: 2_000,
    });

    const materialized = materializeDictionary(result.state);
    expect(materialized.entries.map((entry) => entry.text).sort()).toEqual(
      [...PROTOTYPE_NAMES].sort(),
    );
    for (const [index, name] of PROTOTYPE_NAMES.entries()) {
      const entry = materialized.entries.find((item) => item.text === name);
      expect(`${name}=${entry?.frequency}`).toBe(`${name}=${index + 2}`);
    }
  });
});

describe('版本向量的键也来自不可信输入', () => {
  it('返回的是无原型字典 —— nodeId 叫 __proto__ 也不会读到原型链上的值', () => {
    const state = addManualEntry(createEmptySyncState(), createHlcClock('__proto__', 1_000), {
      text: 'Cindy',
      nowMs: 1_000,
    }).state;

    const vector = buildStateVersionVector(state);
    expect(Object.getPrototypeOf(vector)).toBeNull();
    expect(vector['__proto__']).toBeTypeOf('string');
    expect(vector['constructor']).toBeUndefined();
    expect(vector['toString']).toBeUndefined();

    expect(versionVectorDominates(vector, vector)).toBe(true);
    expect(versionVectorDominates(buildStateVersionVector(createEmptySyncState()), vector)).toBe(false);

    const roundTripped = JSON.parse(JSON.stringify(vector)) as Record<string, string>;
    expect(Object.keys(roundTripped)).toEqual(['__proto__']);
    expect(Object.getOwnPropertyDescriptor(roundTripped, '__proto__')?.value).toBe(
      vector['__proto__'],
    );
  });
});

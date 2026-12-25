import { describe, expect, it } from 'vitest';

import {
  DEFAULT_MATERIALIZE_LIMITS,
  addManualEntry,
  createEmptySyncState,
  createHlcClock,
  deleteTerms,
  materializeDictionary,
  mergeSyncStates,
  recordLearningEvent,
  type HlcClock,
  type VoiceDictionarySyncState,
} from '../dictionary-sync';

interface Device {
  state: VoiceDictionarySyncState;
  clock: HlcClock;
}

function device(nodeId: string, wallMs = 1_000): Device {
  return { state: createEmptySyncState(), clock: createHlcClock(nodeId, wallMs) };
}

function learn(target: Device, text: string, nowMs: number, aliases: string[] = []): void {
  const result = recordLearningEvent(target.state, target.clock, {
    text,
    aliases,
    stage: 'entry',
    nowMs,
  });
  target.state = result.state;
  target.clock = result.clock;
}

describe('dictionary sync — 物化上限', () => {
  it('超出上限的词条只是不物化,不产生墓碑,状态里仍然保留', () => {
    const a = device('a');
    for (let index = 0; index < 6; index += 1) {
      for (let times = 0; times <= index; times += 1) learn(a, `term-${index}`, 1_000 + index * 10 + times);
    }

    const limits = { ...DEFAULT_MATERIALIZE_LIMITS, maxEntries: 3 };
    const materialized = materializeDictionary(a.state, limits);
    expect(materialized.entries.map((entry) => entry.text)).toEqual(['term-5', 'term-4', 'term-3']);

    expect(Object.keys(a.state.records)).toHaveLength(6);
    for (const record of Object.values(a.state.records)) {
      expect(Object.keys(record.tombstones)).toEqual([]);
    }

    for (let times = 0; times < 5; times += 1) learn(a, 'term-0', 2_000 + times);
    expect(materializeDictionary(a.state, limits).entries.map((entry) => entry.text)).toContain('term-0');
  });

  it('上限裁决在不同设备上结果一致,与词条写入顺序无关', () => {
    const a = device('a');
    const b = device('b', 5_000);
    const terms = ['alpha', 'bravo', 'charlie', 'delta'];
    terms.forEach((term, index) => {
      for (let times = 0; times <= index; times += 1) learn(a, term, 1_000 + index * 10 + times);
    });
    [...terms].reverse().forEach((term, index) => {
      learn(b, term, 6_000 + index);
    });

    const limits = { ...DEFAULT_MATERIALIZE_LIMITS, maxEntries: 2 };
    const merged1 = mergeSyncStates(a.state, b.state);
    const merged2 = mergeSyncStates(b.state, a.state);
    expect(materializeDictionary(merged1, limits)).toEqual(materializeDictionary(merged2, limits));
  });

  it('频次并列时按主键做确定性兜底排序', () => {
    const a = device('a');
    learn(a, 'zulu', 1_000);
    learn(a, 'alpha', 1_000);
    const limits = { ...DEFAULT_MATERIALIZE_LIMITS, maxEntries: 1 };
    expect(materializeDictionary(a.state, limits).entries[0].text).toBe('alpha');
  });

  it('别名超过上限时按计数截断,并保持跨设备一致', () => {
    const a = device('a');
    const aliases = Array.from({ length: 12 }, (_, index) => `alias-${index}`);
    aliases.forEach((alias, index) => {
      for (let times = 0; times < aliases.length - index; times += 1) {
        learn(a, 'Cindy', 1_000 + index * 20 + times, [alias]);
      }
    });
    const materialized = materializeDictionary(a.state);
    expect(materialized.entries[0].aliases).toHaveLength(DEFAULT_MATERIALIZE_LIMITS.maxAliases);
    expect(materialized.entries[0].aliases[0].text).toBe('alias-0');
    const counts = materialized.entries[0].aliases.map((alias) => alias.count);
    expect([...counts].sort((x, y) => y - x)).toEqual(counts);
  });
});

describe('dictionary sync — 物化语义', () => {
  it('抑制只压制自动词条,手动词条照常显示', () => {
    const a = device('a');
    learn(a, 'Orca', 1_000);
    const deleted = deleteTerms(a.state, a.clock, { termKeys: ['orca'], nowMs: 2_000 });
    a.state = deleted.state;
    a.clock = deleted.clock;
    expect(materializeDictionary(a.state).suppressedTexts).toEqual(['Orca']);

    const added = addManualEntry(a.state, a.clock, { text: 'Orca', nowMs: 3_000 });
    a.state = added.state;
    const materialized = materializeDictionary(a.state);
    expect(materialized.entries.map((entry) => entry.text)).toEqual(['Orca']);
    expect(materialized.suppressedTexts).toEqual(['Orca']);
  });

  it('同一个词只出现在 entries 或 candidates 之一', () => {
    const a = device('a');
    const candidate = recordLearningEvent(a.state, a.clock, {
      text: 'device-link',
      stage: 'candidate',
      nowMs: 1_000,
    });
    a.state = candidate.state;
    a.clock = candidate.clock;
    expect(materializeDictionary(a.state).candidates.map((item) => item.text)).toEqual(['device-link']);
    expect(materializeDictionary(a.state).entries).toEqual([]);

    const promoted = recordLearningEvent(a.state, a.clock, {
      text: 'device-link',
      stage: 'entry',
      nowMs: 1_100,
    });
    a.state = promoted.state;
    expect(materializeDictionary(a.state).candidates).toEqual([]);
    expect(materializeDictionary(a.state).entries.map((item) => item.text)).toEqual(['device-link']);
  });

  it('一端手动确认过的词条,合并后来源保持 manual', () => {
    const a = device('a');
    const b = device('b', 4_000);
    learn(a, 'Cindy', 1_000);
    b.state = mergeSyncStates(b.state, a.state);
    const added = addManualEntry(b.state, b.clock, { text: 'Cindy', nowMs: 5_000 });
    b.state = added.state;

    learn(a, 'Cindy', 6_000);
    const merged = mergeSyncStates(a.state, b.state);
    expect(materializeDictionary(merged).entries[0].source).toBe('manual');
  });

  it('展示文本取最新写法,且两端一致', () => {
    const a = device('a');
    const b = device('b', 4_000);
    learn(a, 'litellm', 1_000);
    b.state = mergeSyncStates(b.state, a.state);
    const renamed = addManualEntry(b.state, b.clock, { text: 'LiteLLM', nowMs: 5_000 });
    b.state = renamed.state;

    const forward = materializeDictionary(mergeSyncStates(a.state, b.state));
    const backward = materializeDictionary(mergeSyncStates(b.state, a.state));
    expect(forward.entries[0].text).toBe('LiteLLM');
    expect(forward).toEqual(backward);
  });
});

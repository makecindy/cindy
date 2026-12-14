import { describe, expect, it } from 'vitest';

import {
  createEmptySyncState,
  createHlcClock,
  materializeDictionary,
  promoteTermToEntry,
  recordLearningEvent,
} from '../dictionary-sync';

describe('dictionary sync — 候选词手动晋升', () => {
  it('手动晋升候选词保留证据计数和别名，并标记为 manual 正式词条', () => {
    const clock = createHlcClock('node-a', 2_000);
    const learned = recordLearningEvent(createEmptySyncState(), clock, {
      text: 'SherpaONNX',
      aliases: ['舌帕 onnx'],
      stage: 'candidate',
      nowMs: 2_000,
    });
    const promoted = promoteTermToEntry(learned.state, learned.clock, {
      termKey: 'SherpaONNX',
      nowMs: 2_100,
      markManual: true,
    });
    expect(promoted.changed).toBe(true);
    const materialized = materializeDictionary(promoted.state);
    expect(materialized.candidates).toEqual([]);
    expect(materialized.entries).toHaveLength(1);
    expect(materialized.entries[0]).toMatchObject({
      text: 'SherpaONNX',
      source: 'manual',
      frequency: 1,
    });
    expect(materialized.entries[0].aliases.map((alias) => alias.text)).toEqual(['舌帕 onnx']);
  });

});

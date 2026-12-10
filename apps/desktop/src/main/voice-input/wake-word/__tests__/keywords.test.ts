import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { buildWakeWordKeywords, loadWakeWordLexicon, phraseTokens, wakeWordLabel } from '../keywords.js';
import type { WakeWordModelSpec } from '../protocol.js';

const modelDir = path.resolve(__dirname, '../../../../../resources/voice-models/wake-word');
const spec: WakeWordModelSpec = {
  encoder: path.join(modelDir, 'encoder.int8.onnx'),
  decoder: path.join(modelDir, 'decoder.onnx'),
  joiner: path.join(modelDir, 'joiner.int8.onnx'),
  tokens: path.join(modelDir, 'tokens.txt'),
  lexicon: path.join(modelDir, 'en.phone'),
};
const lexicon = loadWakeWordLexicon(spec);

describe('wake word keyword conversion', () => {
  it('converts Chinese names to pinyin tokens', () => {
    expect(phraseTokens('hi 小明', lexicon)).toEqual(['HH', 'AY1', 'x', 'iǎo', 'm', 'íng']);
  });

  it('converts English names through the phone lexicon', () => {
    expect(phraseTokens('hi Luna', lexicon)).toEqual(['HH', 'AY1', 'L', 'UW1', 'N', 'AH0']);
  });

  it('normalizes umlaut finals after j q x', () => {
    expect(phraseTokens('hi 军', lexicon)).toEqual(['HH', 'AY1', 'j', 'ūn']);
    expect(phraseTokens('hi 雪', lexicon)).toEqual(['HH', 'AY1', 'x', 'uě']);
  });

  it('rejects names outside the Chinese and English lexicon', () => {
    expect(phraseTokens('hi こんにちは', lexicon)).toBeNull();
    expect(phraseTokens('hi Unknownname', lexicon)).toBeNull();
  });

  it('builds labeled keyword lines and skips duplicates', () => {
    const result = buildWakeWordKeywords(
      [
        { botId: 'bot-1', phrase: 'hi 小明' },
        { botId: 'bot-2', phrase: 'hi 小明' },
        { botId: 'bot-3', phrase: 'hi Luna' },
      ],
      lexicon,
    );
    expect(result.lines).toEqual(['HH AY1 x iǎo m íng @wake_bot-1', 'HH AY1 L UW1 N AH0 @wake_bot-3']);
    expect(result.labels.get('wake_bot-3')).toBe('bot-3');
  });

  it('sanitizes labels', () => {
    expect(wakeWordLabel('bot:1/2')).toBe('wake_bot_1_2');
  });
});

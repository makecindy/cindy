import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { buildWakeWordKeywords, loadWakeWordLexicon, phraseTokens, wakeWordLabel } from '../keywords.js';

function testLexicon() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wake-lexicon-'));
  const tokens = path.join(dir, 'tokens.txt');
  const lexicon = path.join(dir, 'en.phone');
  try {
    fs.writeFileSync(tokens, 'HH AY1 x iǎo m íng L UW1 N AH0 D R T AE1 NG Y OW1 S AA1 P W IY1 j ūn uě'.split(' ').join('\n'));
    fs.writeFileSync(lexicon, [
      'hi HH AY1', 'luna L UW1 N AH0', "d'artagnan D AH0 R T AE1 NG Y AH0 N",
      "don't D OW1 N T", 'stop S T AA1 P', "we're W IY1 R", 'were W R', 'here HH IY1 R',
    ].join('\n'));
    return loadWakeWordLexicon({ tokens, lexicon });
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
}

const lexicon = testLexicon();

describe('wake word keyword conversion', () => {
  it('converts Chinese names to pinyin tokens', () => {
    expect(phraseTokens('hi 小明', lexicon)).toEqual(['HH', 'AY1', 'x', 'iǎo', 'm', 'íng']);
  });

  it('converts English names through the phone lexicon', () => {
    expect(phraseTokens('hi Luna', lexicon)).toEqual(['HH', 'AY1', 'L', 'UW1', 'N', 'AH0']);
  });

  it('looks up English spellings with apostrophes before stripping them', () => {
    expect(phraseTokens("hi D'Artagnan", lexicon)).toEqual([
      'HH', 'AY1', 'D', 'AH0', 'R', 'T', 'AE1', 'NG', 'Y', 'AH0', 'N',
    ]);
    expect(phraseTokens("don't stop", lexicon)).toEqual([
      'D', 'OW1', 'N', 'T', 'S', 'T', 'AA1', 'P',
    ]);
    expect(phraseTokens("we're here", lexicon)).toEqual(['W', 'IY1', 'R', 'HH', 'IY1', 'R']);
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

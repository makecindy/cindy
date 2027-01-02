import fs from 'node:fs';

import { pinyin } from 'pinyin-pro';

import type { WakeWordModelSpec } from './protocol.js';

export type WakeWordLexicon = {
  tokens: Set<string>;
  english: Map<string, string>;
};

export type WakeWordKeywordSource = {
  botId: string;
  phrase: string;
};

export type WakeWordKeywordResult = {
  lines: string[];
  labels: Map<string, string>;
  unresolved: string[];
};

const HAN = /\p{Script=Han}/u;
const JQX = new Set(['j', 'q', 'x']);
const UMLAUT_FINALS: Record<string, string> = {
  'ǖ': 'ū',
  'ǘ': 'ú',
  'ǚ': 'ǔ',
  'ǜ': 'ù',
  'ü': 'u',
};

export function loadWakeWordLexicon(spec: Pick<WakeWordModelSpec, 'tokens' | 'lexicon'>): WakeWordLexicon {
  const tokens = new Set<string>();
  for (const line of fs.readFileSync(spec.tokens, 'utf8').split('\n')) {
    const token = line.trim().split(/\s+/)[0];
    if (token) tokens.add(token);
  }
  const english = new Map<string, string>();
  for (const line of fs.readFileSync(spec.lexicon, 'utf8').split('\n')) {
    const separator = line.indexOf(' ');
    if (separator <= 0) continue;
    english.set(line.slice(0, separator).toLowerCase(), line.slice(separator + 1).trim());
  }
  return { tokens, english };
}

function hanTokens(character: string, lexicon: WakeWordLexicon): string[] | null {
  const initial = pinyin(character, { pattern: 'initial', toneType: 'symbol' });
  let final = pinyin(character, { pattern: 'final', toneType: 'symbol' });
  if (JQX.has(initial)) {
    final = final.replace(/[ǖǘǚǜü]/g, (mark) => UMLAUT_FINALS[mark] ?? mark);
  }
  const pieces = [initial, final].filter(Boolean);
  if (pieces.length === 0 || !pieces.every((token) => lexicon.tokens.has(token))) return null;
  return pieces;
}

function latinTokens(word: string, lexicon: WakeWordLexicon): string[] | null {
  const lower = word.toLowerCase();
  const stripped = lower.replace(/'/g, '');
  const pronunciation =
    lexicon.english.get(lower) ?? (stripped !== lower ? lexicon.english.get(stripped) : undefined);
  if (!pronunciation) return null;
  const phones = pronunciation.split(/\s+/).filter(Boolean);
  return phones.length > 0 && phones.every((phone) => lexicon.tokens.has(phone)) ? phones : null;
}

export function phraseTokens(phrase: string, lexicon: WakeWordLexicon): string[] | null {
  const unsupported = phrase.normalize('NFC').replace(/[\p{Script=Han}A-Za-z'\s,，.。!！?？、·]/gu, '');
  if (unsupported.length > 0) return null;
  const tokens: string[] = [];
  for (const match of phrase.normalize('NFC').matchAll(/\p{Script=Han}|[A-Za-z']+/gu)) {
    const value = match[0];
    const next = HAN.test(value) ? hanTokens(value, lexicon) : latinTokens(value, lexicon);
    if (!next) return null;
    tokens.push(...next);
  }
  return tokens.length > 0 ? tokens : null;
}

export function wakeWordLabel(botId: string): string {
  return `wake_${botId.replace(/[^A-Za-z0-9_-]/g, '_')}`;
}

export function buildWakeWordKeywords(
  sources: WakeWordKeywordSource[],
  lexicon: WakeWordLexicon,
): WakeWordKeywordResult {
  const lines: string[] = [];
  const labels = new Map<string, string>();
  const unresolved: string[] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    const tokens = phraseTokens(source.phrase, lexicon);
    if (!tokens) {
      unresolved.push(source.botId);
      continue;
    }
    const signature = tokens.join(' ');
    if (seen.has(signature)) continue;
    seen.add(signature);
    const label = wakeWordLabel(source.botId);
    lines.push(`${signature} @${label}`);
    labels.set(label, source.botId);
  }
  return { lines, labels, unresolved };
}

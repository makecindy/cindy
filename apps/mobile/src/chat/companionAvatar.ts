import { chatHttpsUrl } from './chatServerClient';

export function companionImageUrl(value: string | null | undefined): string | null {
  if (!value || !/^https:\/\/[^/\\\s]/i.test(value)) return null;
  try { return chatHttpsUrl(value); } catch { return null; }
}

const fallbackGlyph = /^(?:[\u{1f1e6}-\u{1f1ff}]{2}|.[\p{M}\u{1f3fb}-\u{1f3ff}]*(?:\u200d.[\p{M}\u{1f3fb}-\u{1f3ff}]*)*)$/u;
const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

export function isCompanionGlyph(value: string | undefined): boolean {
  if (!value || value.trim() !== value || /[\u0000-\u001f\u007f]/.test(value)) return false;
  if (!segmenter) return fallbackGlyph.test(value);
  const iterator = segmenter.segment(value)[Symbol.iterator]();
  return !iterator.next().done && iterator.next().done === true;
}

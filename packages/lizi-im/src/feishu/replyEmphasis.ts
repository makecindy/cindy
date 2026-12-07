import { parse, postprocess, preprocess } from 'micromark';
import { cjkFriendlyExtension } from 'micromark-extension-cjk-friendly';
import { gfmAutolinkLiteral } from 'micromark-extension-gfm-autolink-literal';

const extensions = [gfmAutolinkLiteral(), cjkFriendlyExtension()];
const ordinary = /[^\s\p{P}\p{S}]/u;
// Micromark permits the other attention marker directly inside a * run.
const punctuation = /^(?![*_])[\p{P}\p{S}]/u;

/** Adapt only paired emphasis in the source snapshot, before the card drops inline backticks. */
export function spaceReplyEmphasis(source: string): string {
  if (!/[*_]/.test(source) || !/\P{ASCII}/u.test(source)) return source;

  // A standard * run cannot open between a word and punctuation, or close in
  // the reverse position. An underscore also cannot open/close inside a word.
  // Keep the bounds of whole runs so nested *** never gets split by a space.
  const open = new Set<number>();
  const close = new Set<number>();
  for (const match of source.matchAll(/\*+|_+/g)) {
    const start = match.index;
    const end = start + match[0].length;
    const before = source.charAt(start - 1);
    const after = source.charAt(end);
    const underscore = match[0][0] === '_';
    if (ordinary.test(before) && (underscore || punctuation.test(after))) open.add(start);
    if (ordinary.test(after) && (underscore || punctuation.test(before))) close.add(end);
  }
  if (!open.size && !close.size) return source;

  // Micromark skips an initial BOM when assigning source offsets.
  const bom = source.startsWith('\uFEFF') ? 1 : 0;
  const events = postprocess(parse({ extensions }).document().write(preprocess()(source, undefined, true)));
  const parts: string[] = [];
  let last = 0;
  let linkEnd = 0;
  let protectedEnd = 0;
  for (const [kind, token] of events) {
    if (kind === 'enter' && (token.type === 'link' || token.type === 'image')) {
      linkEnd = token.end.offset;
    }
    if (kind === 'enter' && token.type === 'label') {
      // Shortcut and collapsed references use their visible label as the lookup key.
      const suffixLength = linkEnd - token.end.offset;
      if (suffixLength === 0 || (suffixLength === 2 && source.startsWith('[]', token.end.offset + bom))) {
        protectedEnd = Math.max(protectedEnd, token.end.offset);
      }
    }
    if (token.type !== 'strong' && token.type !== 'emphasis') continue;
    if (token.start.offset < protectedEnd && token.end.offset <= protectedEnd) continue;
    const opening = kind === 'enter';
    const at = (opening ? token.start.offset : token.end.offset) + bom;
    if (!(opening ? open : close).has(at)) continue;
    parts.push(source.slice(last, at), ' ');
    last = at;
  }
  return parts.length ? parts.join('') + source.slice(last) : source;
}

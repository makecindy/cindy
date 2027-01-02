import type { EditorState } from '@tiptap/pm/state';

import { COMPOSER_QUOTE_NODE_TYPE } from '@/lib/composerQuoteDocument';

export interface TriggerSlash {
  kind: 'slash';
  sigil: '/' | '$';
  query: string;
  from: number;
  inlineSkill?: true;
}
export interface TriggerAt {
  kind: 'at';
  query: string;
  from: number;
}
export type TriggerState = TriggerSlash | TriggerAt | { kind: 'none' };

const GHOST_SIGIL_CHARS = ['$', '＄', '¥', '￥'] as const;

const SLASH_IME_ALIAS_CHARS = ['、'] as const;

export function detectTrigger(
  state: EditorState,
  buddyName?: string,
  inlineSkillFrom?: number | null,
): TriggerState {
  const { selection } = state;
  if (!selection.empty) return { kind: 'none' };

  const pos = selection.from;
  const $pos = state.doc.resolve(pos);

  const parent = $pos.parent;
  if (parent.type.name !== 'paragraph') return { kind: 'none' };

  const offsetInParent = $pos.parentOffset;
  let textSoFar = '';
  let consumed = 0;
  parent.forEach((child) => {
    if (consumed >= offsetInParent) return;
    const size = child.nodeSize;
    if (child.type.name === 'mentionChip' || child.type.name === COMPOSER_QUOTE_NODE_TYPE) {
      textSoFar = '';
      consumed += size;
      return;
    }
    if (child.isText) {
      const remaining = offsetInParent - consumed;
      const slice = (child.text ?? '').slice(0, remaining);
      textSoFar += slice;
      consumed += slice.length;
    } else {
      if (child.type.name === 'hardBreak') textSoFar += '\n';
      consumed += size;
    }
  });

  const buddyPrefix = buddyName?.trim().toLowerCase();
  const extendedBuddyPrefix = buddyPrefix && /[\s/]/.test(buddyPrefix) && !/[\r\n]/.test(buddyPrefix)
    ? `${buddyPrefix}:`
    : undefined;
  const matchesBuddyQuery = (query: string) => {
    if (!extendedBuddyPrefix || !/[\s/]/.test(query) || /[\r\n]/.test(query)) return false;
    const normalized = query.toLowerCase();
    return extendedBuddyPrefix.startsWith(normalized)
      || (normalized.startsWith(extendedBuddyPrefix) && !/[\s/]/.test(normalized.slice(extendedBuddyPrefix.length)));
  };
  const slashIdx = textSoFar.lastIndexOf('/');
  const afterSlash = textSoFar.slice(slashIdx + 1);
  const ordinarySlash = slashIdx >= 0 && (slashIdx === 0 || /\s/.test(textSoFar[slashIdx - 1]))
    && !/\s/.test(afterSlash);
  if (extendedBuddyPrefix) {
    const lastSeparator = textSoFar.search(/[\s/][^\s/]*$/);
    const earliestSlash = Math.max(0, lastSeparator - extendedBuddyPrefix.length);
    for (let idx = slashIdx; idx >= earliestSlash; idx = idx === 0 ? -1 : textSoFar.lastIndexOf('/', idx - 1)) {
      if (idx > 0 && !/\s/.test(textSoFar[idx - 1])) continue;
      const query = textSoFar.slice(idx + 1);
      if (ordinarySlash && idx < slashIdx && query.length < extendedBuddyPrefix.length) continue;
      if (matchesBuddyQuery(query)) {
        return { kind: 'slash', sigil: '/', query, from: pos - (textSoFar.length - idx) };
      }
    }
  }
  if (ordinarySlash) {
    return { kind: 'slash', sigil: '/', query: afterSlash, from: pos - (textSoFar.length - slashIdx) };
  }

  const firstChar = textSoFar[0];
  if (firstChar !== undefined && (SLASH_IME_ALIAS_CHARS as readonly string[]).includes(firstChar)) {
    const from = pos - textSoFar.length;
    const afterAlias = textSoFar.slice(1);
    if (from === 1 && (!/\s/.test(afterAlias) || matchesBuddyQuery(afterAlias))) {
      return { kind: 'slash', sigil: '/', query: afterAlias, from };
    }
  }

  let dollarIdx = -1;
  for (const sigil of GHOST_SIGIL_CHARS) {
    const idx = textSoFar.lastIndexOf(sigil);
    if (idx > dollarIdx) dollarIdx = idx;
  }
  if (dollarIdx >= 0) {
    const beforeDollar = dollarIdx === 0 ? '' : textSoFar[dollarIdx - 1];
    const dollarAllowed = dollarIdx === 0 || /\s/.test(beforeDollar);
    const afterDollar = textSoFar.slice(dollarIdx + 1);
    if (dollarAllowed && !/\s/.test(afterDollar)) {
      return {
        kind: 'slash',
        sigil: '$',
        query: afterDollar,
        from: pos - (textSoFar.length - dollarIdx),
      };
    }
  }

  const atIdx = textSoFar.lastIndexOf('@');
  if (atIdx >= 0) {
    const before = atIdx === 0 ? '' : textSoFar[atIdx - 1];
    const allowed = atIdx === 0 || /\s/.test(before);
    const after = textSoFar.slice(atIdx + 1);
    const from = pos - (textSoFar.length - atIdx);
    if (allowed && !/\s/.test(after)) {
      return {
        kind: 'at',
        query: after,
        from,
      };
    }
  }

  if (slashIdx > 0 && inlineSkillFrom === pos - afterSlash.length - 1 && !/\s/.test(afterSlash)) {
    let start = slashIdx;
    while (start > 0 && !/\s/.test(textSoFar[start - 1])) start--;
    const prefix = textSoFar.slice(start, slashIdx);
    if (prefix && !/[\\/]/.test(prefix) && !prefix.endsWith(':') && !/^[\d.]+$/.test(prefix)) {
      return { kind: 'slash', sigil: '/', query: afterSlash, from: inlineSkillFrom, inlineSkill: true };
    }
  }

  return { kind: 'none' };
}

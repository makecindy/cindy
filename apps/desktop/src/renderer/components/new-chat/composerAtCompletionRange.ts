import type { Node as PMNode } from '@tiptap/pm/model';
import type { Selection } from '@tiptap/pm/state';

import { resolveSlashCommandRunEnd } from './SlashCommandDecoration';

export interface ComposerReplacementRange {
  from: number;
  to: number;
}

/** Resolve only the text owned by an exact typed `@` completion. */
export function resolveAtResourceCompletionRange(
  doc: PMNode,
  selection: Selection,
  from: number,
  query: string,
  names: readonly string[],
): ComposerReplacementRange | null {
  const cursorEnd = from + 1 + query.length;
  if (!selection.empty || selection.from !== cursorEnd) return null;
  if (!query) return { from, to: cursorEnd };

  const sortedNames = [...names].sort((a, b) => b.length - a.length);
  let runEnd = resolveSlashCommandRunEnd(doc, from, query, sortedNames);
  if (runEnd === cursorEnd) {
    const $cursor = doc.resolve(cursorEnd);
    const parent = $cursor.parent;
    for (const rawName of sortedNames) {
      const name = rawName.trim();
      if (!name.toLowerCase().startsWith(query.toLowerCase())) continue;
      const suffix = name.slice(query.length);
      if (!suffix) continue;
      const suffixEnd = $cursor.parentOffset + suffix.length;
      if (suffixEnd > parent.content.size) continue;
      const actualSuffix = parent.textBetween($cursor.parentOffset, suffixEnd, '\n', '\0');
      if (actualSuffix.toLowerCase() !== suffix.toLowerCase()) continue;
      const next = parent.childAfter(suffixEnd);
      const nextCharacter =
        next.node?.isText && next.offset !== undefined
          ? (next.node.text ?? '')[suffixEnd - next.offset]
          : undefined;
      if (nextCharacter && /\p{P}/u.test(nextCharacter)) {
        runEnd = cursorEnd + suffix.length;
        break;
      }
    }
  }

  return { from, to: runEnd };
}

export interface DirectoryDrilldownReplacement {
  to: number;
  text: string;
  selectionOffset: number | null;
}

/** Reuse a separator already typed after the caret when entering a directory. */
export function getDirectoryDrilldownReplacement(
  doc: PMNode,
  to: number,
  directoryQuery: string,
): DirectoryDrilldownReplacement {
  const next = doc.resolve(to).nodeAfter;
  const nextText = next?.isText ? (next.text ?? '') : '';
  const hasTypedPathSeparator = /^[\\/]/.test(nextText);
  const prefix = `@${directoryQuery}`;
  const addProtectiveSpace =
    !hasTypedPathSeparator && !!next?.isText && !/^[\s\p{P}]/u.test(nextText);
  return {
    to: hasTypedPathSeparator ? to + 1 : to,
    text: addProtectiveSpace ? `${prefix} ` : prefix,
    selectionOffset: addProtectiveSpace ? prefix.length : null,
  };
}

/** Whether a selected mention needs a separator before the preserved draft. */
export function mentionNeedsTrailingSeparator(doc: PMNode, to: number): boolean {
  const next = doc.resolve(to).nodeAfter;
  if (!next?.isText) return true;
  const text = next.text ?? '';
  return !/^\p{P}/u.test(text) && !/^\s/u.test(text);
}

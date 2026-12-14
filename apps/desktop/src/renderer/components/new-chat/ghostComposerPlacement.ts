import type { Editor } from '@tiptap/core';

import type { GhostCommandSource } from '../../../shared/ghostComposer';
import { formatGhostCommandInsertion } from '../../cindy-brain/ghostCommand';
import { findGhostCommandMatch } from './GhostCommandDecoration';

export function focusComposerEndNextFrame(editor: Editor): void {
  window.requestAnimationFrame(() => {
    if (!editor.isDestroyed && editor.isEditable) editor.commands.focus('end');
  });
}

export function placeGhostAtComposerStart(
  editor: Editor,
  ghost: GhostCommandSource,
  installedRoster: readonly GhostCommandSource[],
): boolean {
  const insertion = formatGhostCommandInsertion(ghost, installedRoster);
  if (!insertion || editor.isDestroyed || !editor.isEditable) return false;

  const { doc } = editor.state;
  const match = findGhostCommandMatch(doc, [...installedRoster], {
    includeDisabled: true,
    ambiguousBareToken: true,
  });
  const transaction = editor.state.tr;

  if (match) {
    const nextCharacter =
      match.to < doc.content.size
        ? doc.textBetween(match.to, Math.min(match.to + 1, doc.content.size), '\n', '\n')
        : '';
    transaction.insertText(
      `${insertion}${nextCharacter && /\s/u.test(nextCharacter) ? '' : ' '}`,
      match.from,
      match.to,
    );
  } else {
    const firstBlock = doc.firstChild;
    if (firstBlock?.isTextblock) {
      transaction.insertText(`${insertion} `, 1);
    } else {
      const paragraphType = editor.state.schema.nodes.paragraph;
      if (!paragraphType) return false;
      transaction.insert(0, paragraphType.create(null, editor.state.schema.text(`${insertion} `)));
    }
  }

  editor.view.dispatch(transaction);
  focusComposerEndNextFrame(editor);
  return true;
}

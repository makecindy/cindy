import { type Extension, RangeSetBuilder, StateField, type Text } from '@codemirror/state';
import { Decoration, type DecorationSet, EditorView } from '@codemirror/view';
import { classifyDiffLines } from './diffLineClassification';

const addLine = Decoration.line({ class: 'cm-diff-add-line' });
const delLine = Decoration.line({ class: 'cm-diff-del-line' });

function buildDecorations(doc: Text): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  let pos = 0;
  for (const { text, type } of classifyDiffLines(doc.iterLines())) {
    const deco = type === 'add' ? addLine : type === 'del' ? delLine : null;
    if (deco) builder.add(pos, pos, deco);
    pos += text.length + 1;
  }
  return builder.finish();
}

const diffLineField = StateField.define<DecorationSet>({
  create(state) {
    return buildDecorations(state.doc);
  },
  update(decorations, transaction) {
    return transaction.docChanged ? buildDecorations(transaction.state.doc) : decorations;
  },
  provide: (field) => EditorView.decorations.from(field),
});

const diffLineTheme = EditorView.theme({
  '.cm-diff-add-line': { backgroundColor: 'var(--diff-add-bg)', color: 'var(--diff-add-fg)' },
  '.cm-diff-del-line': { backgroundColor: 'var(--diff-del-bg)', color: 'var(--diff-del-fg)' },
});

export const diffLineHighlight: Extension = [diffLineField, diffLineTheme];

export function isDiffLanguage(language: string | undefined): boolean {
  const normalized = language?.toLowerCase();
  return normalized === 'diff' || normalized === 'patch';
}

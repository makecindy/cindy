// @vitest-environment jsdom
import { type Node as PMNode, Schema } from '@tiptap/pm/model';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { describe, expect, it } from 'vitest';

import { serializeComposerDocumentPrefix } from '../components/new-chat/composerContentSerialization';
import { isSelectionInListOrCodeBlock } from '../components/new-chat/ComposerListNodes';
import { pastedTableToMarkdown } from '../components/new-chat/pastedTableMarkdown';

function createTestSchema(): Schema {
  return new Schema({
    nodes: {
      doc: { content: 'block+' },
      paragraph: { group: 'block', content: 'inline*' },
      bulletList: { group: 'block', content: 'listItem+' },
      listItem: { content: 'paragraph block*' },
      text: { group: 'inline' },
      hardBreak: { inline: true, group: 'inline', selectable: false },
      pastedTextChip: {
        inline: true,
        group: 'inline',
        atom: true,
        attrs: { text: { default: '' }, display: { default: '' } },
      },
      composerQuote: {
        inline: true,
        group: 'inline',
        atom: true,
        attrs: {
          quoteId: { default: 'q1' },
          text: { default: 'quoted' },
          sourceType: { default: 'message' },
        },
      },
    },
  });
}

function makeParagraph(schema: Schema, lines: string[]) {
  const children: PMNode[] = [];
  lines.forEach((line, index) => {
    if (index > 0) children.push(schema.nodes.hardBreak!.create());
    if (line.length > 0) children.push(schema.text(line));
  });
  return schema.nodes.paragraph!.create(null, children);
}

function createViewAtEnd(schema: Schema, blocks: ReturnType<typeof makeParagraph>[]) {
  const doc = schema.nodes.doc!.create(null, blocks);
  const state = EditorState.create({
    schema,
    doc,
    selection: TextSelection.atEnd(doc),
  });
  return { state } as unknown as EditorView;
}

const SAMPLE_TABLE_HTML = '<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>';
const SAMPLE_TSV = 'A\tB\n1\t2';

describe('PR #29222 r5107103746: list-contained code fence before top-level fence', () => {
  const schema = createTestSchema();

  it('keeps paste inside an unclosed top-level tilde fence after a closed list tilde fence', () => {
    const view = createViewAtEnd(schema, [
      schema.nodes.bulletList!.create(null, [
        schema.nodes.listItem!.create(null, [
          makeParagraph(schema, ['~~~', 'x', '~~~']),
        ]),
      ]),
      makeParagraph(schema, ['~~~', '']),
    ]);
    const prefix = serializeComposerDocumentPrefix(view.state.doc, view.state.selection.from);
    expect(isSelectionInListOrCodeBlock(view, prefix)).toBe(true);
    expect(pastedTableToMarkdown(SAMPLE_TABLE_HTML, SAMPLE_TSV)).toContain('| A | B |');
  });

  it('keeps paste inside an unclosed top-level backtick fence after a closed list backtick fence', () => {
    const view = createViewAtEnd(schema, [
      schema.nodes.bulletList!.create(null, [
        schema.nodes.listItem!.create(null, [
          makeParagraph(schema, ['```', 'x', '```']),
        ]),
      ]),
      makeParagraph(schema, ['```', '']),
    ]);
    const prefix = serializeComposerDocumentPrefix(view.state.doc, view.state.selection.from);
    expect(isSelectionInListOrCodeBlock(view, prefix)).toBe(true);
  });

  it('allows table conversion after a closed list fence and closed top-level fence', () => {
    const view = createViewAtEnd(schema, [
      schema.nodes.bulletList!.create(null, [
        schema.nodes.listItem!.create(null, [
          makeParagraph(schema, ['~~~', 'x', '~~~']),
        ]),
      ]),
      makeParagraph(schema, ['~~~', 'code', '~~~', '']),
    ]);
    const prefix = serializeComposerDocumentPrefix(view.state.doc, view.state.selection.from);
    expect(isSelectionInListOrCodeBlock(view, prefix)).toBe(false);
  });

  it('handles negative controls: plain paragraph and top-level unclosed fence without list', () => {
    const plainView = createViewAtEnd(schema, [makeParagraph(schema, ['hello'])]);
    expect(
      isSelectionInListOrCodeBlock(
        plainView,
        serializeComposerDocumentPrefix(plainView.state.doc, plainView.state.selection.from),
      ),
    ).toBe(false);

    const fenceView = createViewAtEnd(schema, [makeParagraph(schema, ['~~~', ''])]);
    expect(
      isSelectionInListOrCodeBlock(
        fenceView,
        serializeComposerDocumentPrefix(fenceView.state.doc, fenceView.state.selection.from),
      ),
    ).toBe(true);
  });

  it('keeps paste inside an unclosed fence immediately after an inline composerQuote', () => {
    const view = createViewAtEnd(schema, [
      schema.nodes.paragraph!.create(null, [
        schema.text('intro'),
        schema.nodes.composerQuote!.create({ quoteId: 'q1', text: 'quoted' }),
        schema.text('~~~'),
        schema.nodes.hardBreak!.create(),
      ]),
    ]);
    const prefix = serializeComposerDocumentPrefix(view.state.doc, view.state.selection.from);
    expect(isSelectionInListOrCodeBlock(view, prefix)).toBe(true);
  });
});

import { describe, expect, it } from 'vitest';
import { Schema } from '@tiptap/pm/model';
import { EditorState } from '@tiptap/pm/state';

import {
  clampEditorTextRangeToDoc,
  mapEditorTextRange,
  resolveInsertedTextRange,
} from '../editorRangeMapping';

const schema = new Schema({
  nodes: {
    doc: { content: 'paragraph+' },
    paragraph: { content: 'text*' },
    text: {},
  },
});

function stateWith(text: string): EditorState {
  return EditorState.create({
    doc: schema.node('doc', null, [schema.node('paragraph', null, text ? [schema.text(text)] : [])]),
  });
}

describe('mapEditorTextRange', () => {
  it('returns null for a missing range', () => {
    const state = stateWith('hello');
    expect(mapEditorTextRange(null, state.tr.insertText('x', 1))).toBeNull();
  });

  it('keeps a collapsed cursor collapsed after an insertion at that exact spot', () => {
    const state = stateWith('hello');
    const cursor = { from: 6, to: 6 };
    const mapped = mapEditorTextRange(cursor, state.tr.insertText('ABC', 6));

    expect(mapped).toEqual({ from: 9, to: 9 });
  });

  it('keeps text inserted at the range start outside the range', () => {
    const state = stateWith('hello world');
    const selection = { from: 7, to: 12 };
    const mapped = mapEditorTextRange(selection, state.tr.insertText('XY', 7));

    expect(mapped).toEqual({ from: 9, to: 14 });
    expect(state.tr.insertText('XY', 7).doc.textBetween(mapped!.from, mapped!.to)).toBe('world');
  });

  it('keeps text inserted at the range end outside the range', () => {
    const state = stateWith('hello world');
    const selection = { from: 1, to: 6 };
    const mapped = mapEditorTextRange(selection, state.tr.insertText('XY', 6));

    expect(mapped).toEqual({ from: 1, to: 6 });
    expect(state.tr.insertText('XY', 6).doc.textBetween(mapped!.from, mapped!.to)).toBe('hello');
  });

  it('shifts the whole range when text lands before it', () => {
    const state = stateWith('hello world');
    const selection = { from: 7, to: 12 };
    const mapped = mapEditorTextRange(selection, state.tr.insertText('XY', 1));

    expect(mapped).toEqual({ from: 9, to: 14 });
    expect(state.tr.insertText('XY', 1).doc.textBetween(mapped!.from, mapped!.to)).toBe('world');
  });

  it('snaps an anchor back inside the paragraph after a full-document replacement', () => {
    const state = stateWith('');
    const tr = state.tr.replaceWith(0, state.doc.content.size, schema.node('paragraph'));
    const mapped = mapEditorTextRange({ from: 1, to: 1 }, tr);

    expect(mapped).toEqual({ from: 1, to: 1 });
    expect(tr.doc.resolve(mapped!.from).parent.isTextblock).toBe(true);
    const inserted = tr.doc.type.schema === schema
      ? EditorState.create({ doc: tr.doc }).tr.insertText('上屏文字', mapped!.from, mapped!.to).doc
      : null;
    expect(inserted?.childCount).toBe(1);
    expect(inserted?.textContent).toBe('上屏文字');
  });
});

describe('clampEditorTextRangeToDoc', () => {
  it('pulls block-boundary positions onto the nearest inline position', () => {
    const doc = stateWith('hi').doc;
    expect(clampEditorTextRangeToDoc({ from: 0, to: 0 }, doc)).toEqual({ from: 1, to: 1 });
    expect(clampEditorTextRangeToDoc({ from: doc.content.size, to: doc.content.size }, doc)).toEqual({
      from: 3,
      to: 3,
    });
  });

  it('clamps out-of-bounds offsets and normalizes inverted ranges', () => {
    const doc = stateWith('hi').doc;
    expect(clampEditorTextRangeToDoc({ from: 999, to: 999 }, doc)).toEqual({ from: 3, to: 3 });
    expect(clampEditorTextRangeToDoc({ from: 3, to: 1 }, doc)).toEqual({ from: 1, to: 3 });
  });

  it('preserves the endpoints of a non-collapsed (AllSelection) range', () => {
    const doc = stateWith('hello').doc;
    expect(clampEditorTextRangeToDoc({ from: 0, to: doc.content.size }, doc)).toEqual({
      from: 0,
      to: doc.content.size,
    });
  });

  it('keeps a mapped non-collapsed range spanning the whole document', () => {
    const state = stateWith('hello');
    const size = state.doc.content.size;
    const tr = state.tr.insertText('X', 3);
    const mapped = mapEditorTextRange({ from: 0, to: size }, tr);

    expect(mapped!.from).toBe(0);
    expect(mapped!.to).toBe(tr.doc.content.size);
  });
});

describe('resolveInsertedTextRange', () => {
  it('reports where the text landed after a whole-document replacement', () => {
    const state = stateWith('旧的内容');
    const to = state.doc.content.size;
    const tr = state.tr.insertText('上屏文字', 0, to);
    const range = resolveInsertedTextRange(tr, 0, '上屏文字'.length);

    expect(tr.doc.childCount).toBe(1);
    expect(range).toEqual({ start: 1, end: 1 + '上屏文字'.length });
    expect(tr.doc.textBetween(range.start, range.end)).toBe('上屏文字');
  });

  it('reports the inserted span for an ordinary collapsed insertion', () => {
    const state = stateWith('abc');
    const tr = state.tr.insertText('XY', 2, 2);
    const range = resolveInsertedTextRange(tr, 2, 2);

    expect(range).toEqual({ start: 2, end: 4 });
    expect(tr.doc.textBetween(range.start, range.end)).toBe('XY');
  });
});

// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { Schema } from '@tiptap/pm/model';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import { type EditorProps, EditorView } from '@tiptap/pm/view';
import { createWindowsSelectionReplacementPlugin } from '../components/new-chat/WindowsSelectionReplacement';

const schema = new Schema({
  nodes: {
    doc: { content: 'paragraph+' },
    paragraph: { content: 'text*', toDOM: () => ['p', 0] },
    text: {},
  },
});
let active: EditorView | undefined;

afterEach(() => {
  active?.destroy();
  active = undefined;
  document.body.replaceChildren();
});

function editor(start: number, handleKeyDown?: EditorProps['handleKeyDown']) {
  const doc = schema.node('doc', null, [schema.node('paragraph', null, [schema.text('a')])]);
  const view = new EditorView(document.body, {
    handleKeyDown,
    handleScrollToSelection: () => true,
    state: EditorState.create({
      schema,
      doc,
      selection: TextSelection.create(doc, start),
      plugins: [createWindowsSelectionReplacementPlugin()],
    }),
  });
  active = view;
  view.focus();
  return view;
}

function nativeEdge(view: EditorView, key: string, offset: number) {
  expect(
    view.dom.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })),
  ).toBe(true);
  document.getSelection()!.collapse(view.dom.querySelector('p')!.firstChild!, offset);
}

describe('native Windows line navigation', () => {
  it.each([
    ['Home', 2, 0, 'ba'],
    ['End', 1, 1, 'ab'],
  ] as const)(
    '%s followed immediately by input inserts at the visible caret',
    (key, start, offset, expected) => {
      const view = editor(start);
      nativeEdge(view, key, offset);
      view.dom.dispatchEvent(
        new InputEvent('beforeinput', {
          inputType: 'insertText',
          data: 'b',
          bubbles: true,
          cancelable: true,
        }),
      );
      expect(view.state.doc.textContent).toBe(expected);
    },
  );

  it.each([
    ['Home', 2, 0, 1, ['', 'a']],
    ['End', 1, 1, 2, ['a', '']],
  ] as const)(
    '%s updates the first selection read by a consuming Enter command',
    (key, start, offset, expectedHead, paragraphs) => {
      let firstHead: number | undefined;
      const view = editor(start, (current, event) => {
        if (event.key !== 'Enter') return false;
        firstHead = current.state.selection.head;
        current.dispatch(current.state.tr.split(firstHead));
        return true;
      });
      nativeEdge(view, key, offset);
      const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      view.dom.dispatchEvent(enter);
      const actual: string[] = [];
      view.state.doc.forEach((node) => actual.push(node.textContent));
      expect({ consumed: enter.defaultPrevented, firstHead, paragraphs: actual }).toEqual({
        consumed: true,
        firstHead: expectedHead,
        paragraphs,
      });
    },
  );

  it.each([
    ['Home', 2, 0],
    ['End', 1, 1],
  ] as const)('does not synchronize a %s already consumed by a command', (key, start, offset) => {
    let firstHead: number | undefined;
    const view = editor(start, (current, event) => {
      if (event.key === key) return true;
      if (event.key !== 'Enter') return false;
      firstHead = current.state.selection.head;
      return true;
    });
    const navigation = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    view.dom.dispatchEvent(navigation);
    expect(navigation.defaultPrevented).toBe(true);
    document.getSelection()!.collapse(view.dom.querySelector('p')!.firstChild!, offset);
    view.dom.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    );
    expect(firstHead).toBe(start);
    expect(view.state.selection.head).toBe(start);
  });

  it('preserves the native Home movement in a recently focused editor without typing', () => {
    const view = editor(2);
    nativeEdge(view, 'Home', 0);
    document.dispatchEvent(new Event('selectionchange'));
    expect(view.state.selection.head).toBe(1);
    expect(document.getSelection()?.anchorOffset).toBe(0);
  });

  it('replaces a reverse selection rather than collapsing it', () => {
    const view = editor(2);
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 2, 1)));
    const event = new InputEvent('beforeinput', {
      inputType: 'insertText',
      data: '你',
      cancelable: true,
    });
    view.dom.dispatchEvent(event);
    expect(view.state.doc.textContent).toBe('你');
    expect(event.defaultPrevented).toBe(true);
  });

  it('leaves ongoing composition to the browser and accepts committed text', () => {
    const view = editor(2);
    nativeEdge(view, 'Home', 0);
    view.dom.dispatchEvent(new KeyboardEvent('keyup', { key: 'Home', bubbles: true }));
    const preedit = new InputEvent('beforeinput', {
      inputType: 'insertCompositionText',
      data: 'n',
      isComposing: true,
      cancelable: true,
    });
    view.dom.dispatchEvent(preedit);
    expect(preedit.defaultPrevented).toBe(false);
    expect(view.state.doc.textContent).toBe('a');
    view.dom.dispatchEvent(
      new InputEvent('beforeinput', { inputType: 'insertText', data: '你', cancelable: true }),
    );
    expect(view.state.doc.textContent).toBe('你a');
  });
});

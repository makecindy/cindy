// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Schema } from '@tiptap/pm/model';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import { EditorView } from '@tiptap/pm/view';

import { createWindowsSelectionReplacementPlugin } from '../components/new-chat/WindowsSelectionReplacement';

const schema = new Schema({
  nodes: {
    doc: { content: 'paragraph+' },
    paragraph: { content: 'inline*', toDOM: () => ['p', 0] },
    text: { group: 'inline' },
    hardBreak: { inline: true, group: 'inline', toDOM: () => ['br'] },
  },
});

const rect = (top: number, left: number, width: number, height: number) =>
  ({
    top,
    bottom: top + height,
    left,
    right: left + width,
    width,
    height,
    x: left,
    y: top,
    toJSON() {},
  }) as DOMRect;

let view: EditorView | null = null;

afterEach(() => {
  view?.destroy();
  view = null;
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('Windows composer typed input layout cost', () => {
  it('does not force synchronous layout reads when inserting text through beforeinput', () => {
    const doc = schema.nodes.doc.create(
      null,
      schema.nodes.paragraph.create(null, schema.text('hello')),
    );
    const state = EditorState.create({
      schema,
      doc,
      selection: TextSelection.create(doc, 6),
    });
    const mount = document.body.appendChild(document.createElement('div'));
    view = new EditorView(mount, {
      state,
      plugins: [createWindowsSelectionReplacementPlugin()],
    });
    view.focus();

    let rectReads = 0;
    let metricReads = 0;
    let computedReads = 0;
    const rangeRect = rect(40, 10, 40, 20);
    Range.prototype.getClientRects = () => {
      rectReads += 1;
      return Object.assign([rangeRect], { item: () => rangeRect }) as unknown as DOMRectList;
    };
    Range.prototype.getBoundingClientRect = () => {
      rectReads += 1;
      return rangeRect;
    };
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => {
      rectReads += 1;
      return rect(0, 0, 800, 600);
    });
    for (const prop of ['clientWidth', 'clientHeight', 'offsetWidth', 'offsetHeight'] as const) {
      vi.spyOn(HTMLElement.prototype, prop, 'get').mockImplementation(() => {
        metricReads += 1;
        return prop.endsWith('Width') ? 800 : 600;
      });
    }
    const originalGetComputedStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
      computedReads += 1;
      return originalGetComputedStyle(element, pseudo);
    });

    const event = new InputEvent('beforeinput', {
      bubbles: true,
      cancelable: true,
      inputType: 'insertText',
      data: 'a',
    });
    view.dom.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(view.state.doc.textContent).toBe('helloa');
    expect({ rectReads, metricReads, computedReads }).toEqual({
      rectReads: 0,
      metricReads: 0,
      computedReads: 0,
    });
  });
});

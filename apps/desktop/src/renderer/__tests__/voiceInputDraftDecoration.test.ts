import { describe, expect, it } from 'vitest';
import type { Editor } from '@tiptap/core';
import { Schema } from '@tiptap/pm/model';
import { EditorState } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';

import {
  createVoiceInputDraftPlugin,
  clearVoiceInputDraftInTransaction,
  setVoiceInputDraftDecoration,
  type VoiceInputCaretState,
} from '../components/new-chat/VoiceInputDraftDecoration';

const META_KEY = 'voiceInputDraftDecoration';

const schema = new Schema({
  nodes: {
    doc: { content: 'paragraph+' },
    paragraph: { content: 'text*' },
    text: {},
  },
});

function makeState(textContent: string) {
  const plugin = createVoiceInputDraftPlugin();
  const paragraph = schema.nodes.paragraph.create(
    null,
    textContent ? schema.text(textContent) : undefined,
  );
  const doc = schema.nodes.doc.create(null, [paragraph]);
  const state = EditorState.create({ schema, doc, plugins: [plugin] });
  return { plugin, state };
}

type DraftMeta = {
  text: string;
  source: 'partial' | 'stable' | 'refinement' | null;
  from: number;
  to: number;
  anchorLocked?: boolean;
  caretState?: VoiceInputCaretState | null;
};

function applyDraftMeta(state: EditorState, meta: DraftMeta): EditorState {
  return state.apply(
    state.tr.setMeta(META_KEY, {
      anchorLocked: true,
      caretState: null,
      ...meta,
    }),
  );
}

function widgetKeys(plugin: ReturnType<typeof createVoiceInputDraftPlugin>, state: EditorState) {
  const decorations = plugin.getState(state)?.decorations;
  const keys = (decorations?.find() ?? [])
    .map((deco) => (deco.spec as { key?: string }).key)
    .filter((key): key is string => typeof key === 'string');
  return {
    draft: keys.find((key) => key.startsWith('voice-input-draft:')) ?? null,
    caret: keys.find((key) => key.startsWith('voice-input-caret:')) ?? null,
  };
}

describe('voice input draft decoration anti-flicker contract', () => {
  it.each([false, true])('clears the draft atomically with committed text (replacement=%s)', (replace) => {
    const { plugin, state } = makeState(replace ? '原来的文字' : '');
    const from = 1;
    const to = replace ? state.doc.content.size - 1 : 1;
    const draft = applyDraftMeta(state, { text: '最终文字', source: 'stable', from, to, caretState: 'processing' });
    const oldCommit = draft.apply(draft.tr.insertText('最终文字', from, to));
    expect(plugin.getState(oldCommit)?.text).toBe('最终文字');
    const committed = draft.apply(clearVoiceInputDraftInTransaction(draft.tr.insertText('最终文字', from, to)));
    expect(committed.doc.textContent).toBe('最终文字');
    expect(plugin.getState(committed)?.text).toBe('');
    expect(widgetKeys(plugin, committed).draft).toBeNull();
    expect(widgetKeys(plugin, committed).caret).not.toBeNull();
  });
  it('keeps the draft widget key stable across streamed text and source updates', () => {
    const { plugin, state } = makeState('前文');
    const listening = applyDraftMeta(state, {
      text: '第一段',
      source: 'partial',
      from: 1,
      to: 1,
      caretState: 'listening',
    });
    const moreText = applyDraftMeta(listening, {
      text: '第一段 第二段更长的内容',
      source: 'partial',
      from: 1,
      to: 1,
      caretState: 'listening',
    });
    const stable = applyDraftMeta(moreText, {
      text: '第一段 第二段更长的内容',
      source: 'stable',
      from: 1,
      to: 1,
      caretState: 'listening',
    });

    const first = widgetKeys(plugin, listening);
    const second = widgetKeys(plugin, moreText);
    const third = widgetKeys(plugin, stable);
    expect(first.draft).not.toBeNull();
    expect(second.draft).toBe(first.draft);
    expect(third.draft).toBe(first.draft);
    expect(second.caret).toBe(first.caret);
    expect(third.caret).toBe(first.caret);
  });

  it('keeps keys stable across refinement preview tokens over a replaced range', () => {
    const { plugin, state } = makeState('这是已经上屏的一段较长的听写文字');
    const range = { from: 1, to: 1 + '这是已经上屏的一段较长的听写文字'.length };
    const token1 = applyDraftMeta(state, {
      text: '这是润色后',
      source: 'refinement',
      ...range,
      caretState: 'processing',
    });
    const token2 = applyDraftMeta(token1, {
      text: '这是润色后更完整的预览文本',
      source: 'refinement',
      ...range,
      caretState: 'processing',
    });

    const first = widgetKeys(plugin, token1);
    const second = widgetKeys(plugin, token2);
    expect(first.draft).not.toBeNull();
    expect(second.draft).toBe(first.draft);
    expect(second.caret).toBe(first.caret);
  });

  it('recreates the caret widget only when caretState switches', () => {
    const { plugin, state } = makeState('前文');
    const listening = applyDraftMeta(state, {
      text: '草稿',
      source: 'partial',
      from: 1,
      to: 1,
      caretState: 'listening',
    });
    const processing = applyDraftMeta(listening, {
      text: '草稿',
      source: 'partial',
      from: 1,
      to: 1,
      caretState: 'processing',
    });
    expect(widgetKeys(plugin, listening).caret).not.toBe(widgetKeys(plugin, processing).caret);
  });

  it('renders a caret-only decoration before the first partial, and nothing when idle', () => {
    const { plugin, state } = makeState('前文');
    const caretOnly = applyDraftMeta(state, {
      text: '',
      source: null,
      from: 1,
      to: 1,
      caretState: 'listening',
    });
    expect(widgetKeys(plugin, caretOnly)).toEqual({
      draft: null,
      caret: expect.stringContaining('voice-input-caret:listening:'),
    });

    const idle = applyDraftMeta(caretOnly, {
      text: '',
      source: null,
      from: 1,
      to: 1,
      caretState: null,
    });
    expect(plugin.getState(idle)?.decorations.find()).toHaveLength(0);
  });

  it('syncs streamed text and source into the existing widget DOM in place', () => {
    const { plugin, state } = makeState('前文');
    const updated = applyDraftMeta(state, {
      text: '新的流式文本',
      source: 'stable',
      from: 1,
      to: 1,
      caretState: 'listening',
    });

    const node = { textContent: '旧文本', dataset: {} as Record<string, string | undefined> };
    const fakeView = {
      state: updated,
      dom: {
        querySelector: (selector: string) =>
          selector === '[data-voice-draft-inline="true"]' ? node : null,
      },
    } as unknown as EditorView;

    const pluginView = plugin.spec.view!(fakeView);
    pluginView.update!(fakeView, state);
    expect(node.textContent).toBe('新的流式文本');
    expect(node.dataset.voiceDraftSource).toBe('stable');

    const cleared = applyDraftMeta(updated, {
      text: '新的流式文本',
      source: null,
      from: 1,
      to: 1,
      caretState: 'listening',
    });
    (fakeView as { state: EditorState }).state = cleared;
    pluginView.update!(fakeView, updated);
    expect(node.dataset.voiceDraftSource).toBeUndefined();
  });

  it('keeps the caret anchor inside the paragraph when the document is rebuilt wholesale', () => {
    const { plugin, state } = makeState('');
    const listening = applyDraftMeta(state, {
      text: '',
      source: null,
      from: 1,
      to: 1,
      caretState: 'listening',
    });
    expect(plugin.getState(listening)).toMatchObject({ from: 1, to: 1 });

    const rebuilt = listening.apply(
      listening.tr.replaceWith(
        0,
        listening.doc.content.size,
        schema.nodes.paragraph.create(),
      ),
    );
    const anchor = plugin.getState(rebuilt);
    expect(anchor).toMatchObject({ from: 1, to: 1 });
    const widget = plugin.getState(rebuilt)?.decorations.find()[0];
    expect(widget?.from).toBe(1);
    expect(rebuilt.doc.resolve(widget!.from).parent.isTextblock).toBe(true);
  });

  it('keeps a collapsed anchor collapsed across a full-document replacement', () => {
    const { plugin, state } = makeState('已经上屏的文字');
    const listening = applyDraftMeta(state, {
      text: '流式草稿',
      source: 'partial',
      from: 1 + '已经上屏的文字'.length,
      to: 1 + '已经上屏的文字'.length,
      caretState: 'listening',
    });
    const rebuilt = listening.apply(
      listening.tr.replaceWith(
        0,
        listening.doc.content.size,
        schema.nodes.paragraph.create(null, schema.text('已经上屏的文字')),
      ),
    );
    const anchor = plugin.getState(rebuilt);
    expect(anchor?.from).toBe(anchor?.to);
    expect(rebuilt.doc.resolve(anchor!.from).parent.isTextblock).toBe(true);
  });

  it('keeps a whole-document replacement range while rendering widgets inline', () => {
    const { plugin, state } = makeState('已经上屏的文字');
    const full = { from: 0, to: state.doc.content.size };
    const listening = applyDraftMeta(state, {
      text: '新的听写文字',
      source: 'partial',
      ...full,
      caretState: 'listening',
    });

    expect(plugin.getState(listening)).toMatchObject(full);
    const decorations = plugin.getState(listening)!.decorations.find();
    const replaced = decorations.find(
      (deco) => (deco.spec as { key?: string }).key === undefined,
    );
    expect({ from: replaced!.from, to: replaced!.to }).toEqual(full);
    for (const deco of decorations.filter((d) => (d.spec as { key?: string }).key)) {
      expect(deco.from).toBe(1);
      expect(listening.doc.resolve(deco.from).parent.isTextblock).toBe(true);
    }
  });

  it('deduplicates identical setVoiceInputDraftDecoration calls without dispatching', () => {
    const { state } = makeState('前文');
    let current = state;
    let dispatches = 0;
    const fakeEditor = {
      isDestroyed: false,
      get state() {
        return current;
      },
      view: {
        dispatch(tr: Parameters<EditorState['apply']>[0]) {
          dispatches += 1;
          current = current.apply(tr);
        },
      },
    } as unknown as Editor;

    setVoiceInputDraftDecoration(fakeEditor, '草稿', 'partial', { from: 1, to: 1 }, 'listening');
    expect(dispatches).toBe(1);
    setVoiceInputDraftDecoration(fakeEditor, '草稿', 'partial', { from: 1, to: 1 }, 'listening');
    expect(dispatches).toBe(1);
    setVoiceInputDraftDecoration(fakeEditor, '草稿更新', 'partial', { from: 1, to: 1 }, 'listening');
    expect(dispatches).toBe(2);
  });
});

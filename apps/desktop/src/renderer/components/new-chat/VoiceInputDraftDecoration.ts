import { Extension, type Editor } from '@tiptap/core';
import { Plugin, PluginKey, type EditorState, type Transaction } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import type { Node as PMNode } from '@tiptap/pm/model';
import type { VoiceInputDraftSource } from '@cindy/voice-input-core';

import {
  clampEditorTextRangeToDoc,
  clampToInlinePosition,
} from '../../voice-input/editorRangeMapping';
import { MIC_WAVE_ICON_SVG } from '../../voice-input/VoiceInputMicWaveIcon';

export type VoiceInputCaretState = 'listening' | 'stopping' | 'processing';

type VoiceInputDraftMeta = {
  text: string;
  source: VoiceInputDraftSource | null;
  from: number;
  to: number;
  anchorLocked: boolean;
  caretState: VoiceInputCaretState | null;
};

type VoiceInputDraftDecorationState = VoiceInputDraftMeta & {
  decorations: DecorationSet;
};

const PLUGIN_KEY = new PluginKey<VoiceInputDraftDecorationState>('voiceInputDraftDecoration');
const META_KEY = 'voiceInputDraftDecoration';

export function clearVoiceInputDraftInTransaction(tr: Transaction): Transaction {
  return tr.setMeta(META_KEY, {
    text: '', source: null,
    from: tr.selection.from, to: tr.selection.from,
    anchorLocked: false, caretState: 'stopping',
  } satisfies VoiceInputDraftMeta);
}

export type VoiceInputReplacementRange = {
  from: number;
  to: number;
};

export type VoiceInputReplacementRangeUpdate = {
  changed: boolean;
  range: VoiceInputReplacementRange | null;
};

function clampRange(doc: PMNode, from: number, to: number): { from: number; to: number } {
  return clampEditorTextRangeToDoc({ from, to }, doc);
}

export function resolveVoiceInputReplacementRange(
  tr: Transaction,
  oldState: EditorState,
): VoiceInputReplacementRangeUpdate {
  const meta = tr.getMeta(META_KEY) as VoiceInputDraftMeta | undefined;
  if (meta) {
    const range = clampRange(tr.doc, meta.from, meta.to);
    return {
      changed: true,
      range: meta.text && range.to > range.from ? range : null,
    };
  }
  const old = PLUGIN_KEY.getState(oldState);
  if (!old?.text || old.to <= old.from) {
    return { changed: false, range: null };
  }
  const range = tr.docChanged
    ? clampRange(tr.doc, tr.mapping.map(old.from, -1), tr.mapping.map(old.to, 1))
    : clampRange(tr.doc, old.from, old.to);
  return {
    changed: false,
    range: range.to > range.from ? range : null,
  };
}

const PROCESSING_CARET_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path data-voice-spinner-arc d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>`;

function createCaretElement(caretState: VoiceInputCaretState): HTMLSpanElement {
  const caret = document.createElement('span');
  caret.dataset.voiceCaret = 'true';
  caret.dataset.voiceCaretState = caretState;
  if (caretState === 'listening') {
    caret.dataset.voiceMicActive = 'true';
  }
  caret.innerHTML = caretState === 'listening' ? MIC_WAVE_ICON_SVG : PROCESSING_CARET_SVG;
  return caret;
}

function createDecorations(
  doc: PMNode,
  text: string,
  source: VoiceInputDraftSource | null,
  from: number,
  to: number,
  caretState: VoiceInputCaretState | null,
): DecorationSet {
  if (!text && !caretState) return DecorationSet.empty;
  const range = clampRange(doc, from, to);
  const widgetPosition = clampToInlinePosition(doc, range.from);
  const decorations: Decoration[] = [];
  if (text && range.to > range.from) {
    decorations.push(
      Decoration.inline(range.from, range.to, {
        class: 'voice-input-draft-replaced',
        'data-voice-draft-replaced': 'true',
      }),
    );
  }
  if (text) {
    decorations.push(
      Decoration.widget(
        widgetPosition,
        () => {
          const node = document.createElement('span');
          node.dataset.voiceDraftInline = 'true';
          if (source) node.dataset.voiceDraftSource = source;
          node.append(document.createTextNode(text));
          return node;
        },
        {
          key: `voice-input-draft:${widgetPosition}:${range.to}`,
          side: 1,
        },
      ),
    );
  }
  if (caretState) {
    decorations.push(
      Decoration.widget(
        widgetPosition,
        () => createCaretElement(caretState),
        {
          key: `voice-input-caret:${caretState}:${widgetPosition}`,
          side: 2,
        },
      ),
    );
  }
  return DecorationSet.create(doc, decorations);
}

function createState(
  doc: PMNode,
  text: string,
  source: VoiceInputDraftSource | null,
  from: number,
  to: number,
  anchorLocked: boolean,
  caretState: VoiceInputCaretState | null,
): VoiceInputDraftDecorationState {
  const range = clampRange(doc, from, to);
  return {
    text,
    source,
    from: range.from,
    to: range.to,
    anchorLocked,
    caretState,
    decorations: createDecorations(doc, text, source, range.from, range.to, caretState),
  };
}

export type VoiceInputDraftRange = {
  from: number;
  to: number;
};

export function setVoiceInputDraftDecoration(
  editor: Editor | null,
  text: string,
  source: VoiceInputDraftSource | null,
  range?: VoiceInputDraftRange | null,
  caretState: VoiceInputCaretState | null = null,
): void {
  if (!editor || editor.isDestroyed) return;
  const from = range?.from ?? editor.state.selection.from;
  const to = range?.to ?? editor.state.selection.to;
  const anchorLocked = Boolean(range);
  const current = PLUGIN_KEY.getState(editor.state);
  if (
    current?.text === text &&
    current.source === source &&
    current.from === from &&
    current.to === to &&
    current.anchorLocked === anchorLocked &&
    current.caretState === caretState
  ) return;
  editor.view.dispatch(
    editor.state.tr.setMeta(META_KEY, {
      text,
      source,
      from,
      to,
      anchorLocked,
      caretState,
    } satisfies VoiceInputDraftMeta),
  );
}

export function createVoiceInputDraftPlugin(): Plugin<VoiceInputDraftDecorationState> {
  return new Plugin<VoiceInputDraftDecorationState>({
    key: PLUGIN_KEY,
    state: {
      init(_config, state: EditorState) {
        return createState(state.doc, '', null, state.selection.from, state.selection.to, false, null);
      },
      apply(tr: Transaction, old: VoiceInputDraftDecorationState) {
        const meta = tr.getMeta(META_KEY) as VoiceInputDraftMeta | undefined;
        if (meta) {
          return createState(
            tr.doc,
            meta.text,
            meta.source,
            meta.from,
            meta.to,
            meta.anchorLocked,
            meta.caretState,
          );
        }
        if (!old.text && !old.caretState) return old;
        if (tr.selectionSet) {
          if (!old.anchorLocked) {
            return createState(
              tr.doc,
              old.text,
              old.source,
              tr.selection.from,
              tr.selection.to,
              false,
              old.caretState,
            );
          }
        }
        if (tr.docChanged) {
          const collapsed = old.from === old.to;
          const mappedFrom = tr.mapping.map(old.from, collapsed ? 1 : -1);
          const mappedTo = collapsed ? mappedFrom : tr.mapping.map(old.to, 1);
          return createState(
            tr.doc,
            old.text,
            old.source,
            mappedFrom,
            mappedTo,
            old.anchorLocked,
            old.caretState,
          );
        }
        return old;
      },
    },
    props: {
      decorations(state) {
        return this.getState(state)?.decorations ?? DecorationSet.empty;
      },
    },
    view() {
      return {
        update(view) {
          const pluginState = PLUGIN_KEY.getState(view.state);
          if (!pluginState?.text) return;
          const node = view.dom.querySelector<HTMLElement>('[data-voice-draft-inline="true"]');
          if (!node) return;
          if (node.textContent !== pluginState.text) {
            node.textContent = pluginState.text;
          }
          if ((node.dataset.voiceDraftSource ?? null) !== pluginState.source) {
            if (pluginState.source) {
              node.dataset.voiceDraftSource = pluginState.source;
            } else {
              delete node.dataset.voiceDraftSource;
            }
          }
        },
      };
    },
  });
}

export const VoiceInputDraftDecoration = Extension.create({
  name: 'voiceInputDraftDecoration',

  addProseMirrorPlugins() {
    return [createVoiceInputDraftPlugin()];
  },
});

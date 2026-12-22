import { Extension, type Editor } from '@tiptap/core';
import { Plugin, PluginKey, type EditorState, type Transaction } from '@tiptap/pm/state';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';
import type { Node as PMNode } from '@tiptap/pm/model';

import { isLooseBase64Chars, parseBase64DataUrl } from '@cindy/maker-shared';
import {
  findGhostByCommand,
  findGhostByCommandIncludingDisabled,
  ghostCommandTokenLength,
  parseGhostCommandToken,
} from '@/cindy-brain/ghostCommand';
import type { GhostCommandSource } from '../../../shared/ghostComposer';
import { listGhostsByCommand } from '../../../shared/pluginIdentity';

const PLUGIN_KEY = new PluginKey<GhostCommandPluginState>('ghostCommandDecoration');
const META_KEY = 'ghostCommandDecoration';
const SOURCE_LABELS_META_KEY = 'ghostCommandSourceLabels';

export interface GhostSourceLabels {
  team: string;
}

interface GhostCommandPluginState {
  ghosts: GhostCommandSource[];
  sourceLabels: GhostSourceLabels | null;
  decorations: DecorationSet;
}

const SIGILS = new Set(['$', '＄', '¥', '￥']);

function isSafeIconDataUrl(value: string): boolean {
  const parsed = parseBase64DataUrl(value, /^data:image\/[a-z0-9.+-]+;base64$/i);
  return parsed !== null && isLooseBase64Chars(parsed.payload);
}

export interface GhostCommandMatch {
  from: number;
  wordEnd: number;
  to: number;
  ghost: GhostCommandSource;
}

export function findGhostCommandMatch(
  doc: PMNode,
  ghosts: GhostCommandSource[],
  options: {
    includeDisabled?: boolean;
    ambiguousBareToken?: boolean;
  } = {},
): GhostCommandMatch | null {
  if (ghosts.length === 0) return null;
  let paraPos = 0;
  for (let pi = 0; pi < doc.childCount; pi++) {
    const para = doc.child(pi);
    if (para.type.name !== 'paragraph') {
      return null;
    }
    let childPos = paraPos + 1;
    for (let ci = 0; ci < para.childCount; ci++) {
      const child = para.child(ci);
      if (child.type.name === 'mentionChip') return null;
      if (child.isText) {
        const text = child.text ?? '';
        const first = /\S/.exec(text);
        if (first) {
          const i = first.index;
          if (!SIGILS.has(text[i])) return null;
          const token = parseGhostCommandToken(text.slice(i));
          if (!token) return null;
          const after = i + 1 + ghostCommandTokenLength(token);
          if (after < text.length) {
            if (!/\s/.test(text[after])) return null;
          } else {
            const next = ci + 1 < para.childCount ? para.child(ci + 1) : null;
            if (next && next.type.name !== 'hardBreak') return null;
          }
          const ghost = (options.includeDisabled
            ? findGhostByCommandIncludingDisabled(ghosts, token.word, token.namespace)
            : findGhostByCommand(ghosts, token.word, token.namespace))
            ?? (options.ambiguousBareToken && token.namespace === null
              ? listGhostsByCommand(ghosts, token.word, !options.includeDisabled)[0]
              : undefined);
          if (!ghost) return null;
          return {
            from: childPos + i,
            wordEnd: childPos + i + 1 + token.word.length,
            to: childPos + after,
            ghost,
          };
        }
      }
      childPos += child.nodeSize;
    }
    paraPos += para.nodeSize;
  }
  return null;
}

export function ghostPillAttrs(ghost: GhostCommandSource): Record<string, string> {
  const attrs: Record<string, string> = {
    class: 'ghost-cmd-pill',
    'data-ghost-cmd': ghost.manifest.id,
    title: ghost.manifest.name,
  };
  const icon = ghost.iconDataUrl;
  if (icon && isSafeIconDataUrl(icon)) {
    attrs['data-ghost-cmd-icon'] = '';
    attrs.style = `--ghost-cmd-icon:url("${icon}")`;
  }
  return attrs;
}

export interface GhostQualifierDisplay {
  label: string | null;
}

export function ghostQualifierDisplay(
  ghost: { namespace?: string | null; manifest: { command?: string } },
  qualified: boolean,
  labels: GhostSourceLabels | null,
  roster: readonly { namespace?: string | null; manifest: { command?: string } }[],
): GhostQualifierDisplay | null {
  if (!qualified || !labels || ghost.namespace === undefined) return null;
  const command = ghost.manifest.command?.toLowerCase();
  const unknownSibling = roster.some((other) =>
    other !== ghost &&
    other.namespace === undefined &&
    other.manifest.command?.toLowerCase() === command);
  if (unknownSibling) return null;
  return { label: ghost.namespace === null ? null : labels.team };
}

function buildDecorations(
  doc: PMNode,
  ghosts: GhostCommandSource[],
  sourceLabels: GhostSourceLabels | null,
): DecorationSet {
  const match = findGhostCommandMatch(doc, ghosts);
  if (!match) return DecorationSet.empty;
  const decorations = [
    Decoration.inline(match.from, match.from + 1, { class: 'ghost-cmd-sigil' }),
  ];
  const display = ghostQualifierDisplay(match.ghost, match.to > match.wordEnd, sourceLabels, ghosts);
  if (display) {
    decorations.push(
      Decoration.inline(match.from + 1, match.wordEnd, {
        ...ghostPillAttrs(match.ghost),
        ...(display.label ? { 'data-ghost-cmd-origin': display.label } : {}),
      }),
      Decoration.inline(match.wordEnd, match.to, { class: 'ghost-cmd-qualifier' }),
    );
  } else {
    decorations.push(Decoration.inline(match.from + 1, match.to, ghostPillAttrs(match.ghost)));
  }
  return DecorationSet.create(doc, decorations);
}

const TRAILING_SPACE_RE = /^[^\S\r\n]/;

export function applyGhostCommandBackspace(view: EditorView): boolean {
  const { state } = view;
  if (!state.selection.empty) return false;
  const ghosts = PLUGIN_KEY.getState(state)?.ghosts;
  if (!ghosts || ghosts.length === 0) return false;
  const match = findGhostCommandMatch(state.doc, ghosts);
  if (!match) return false;

  const after = state.doc.resolve(match.to).nodeAfter;
  if (!after?.isText || !TRAILING_SPACE_RE.test(after.text ?? '')) return false;
  if (state.selection.from !== match.to + 1) return false;

  view.dispatch(state.tr.delete(match.from, match.to + 1).scrollIntoView());
  return true;
}

export function setGhostCommandRoster(
  editor: Editor | null,
  ghosts: GhostCommandSource[],
  sourceLabels: GhostSourceLabels | null = null,
): void {
  if (!editor || editor.isDestroyed) return;
  const current = PLUGIN_KEY.getState(editor.state);
  if (current && current.ghosts === ghosts && current.sourceLabels === sourceLabels) return;
  editor.view.dispatch(
    editor.state.tr.setMeta(META_KEY, ghosts).setMeta(SOURCE_LABELS_META_KEY, sourceLabels),
  );
}

export function createGhostCommandPlugin(): Plugin<GhostCommandPluginState> {
  return new Plugin<GhostCommandPluginState>({
    key: PLUGIN_KEY,
    state: {
      init(_config, state: EditorState): GhostCommandPluginState {
        return { ghosts: [], sourceLabels: null, decorations: buildDecorations(state.doc, [], null) };
      },
      apply(tr: Transaction, old: GhostCommandPluginState): GhostCommandPluginState {
        const roster = tr.getMeta(META_KEY) as GhostCommandSource[] | undefined;
        if (roster) {
          const labelsMeta = tr.getMeta(SOURCE_LABELS_META_KEY) as GhostSourceLabels | null | undefined;
          const sourceLabels = labelsMeta === undefined ? old.sourceLabels : labelsMeta;
          return { ghosts: roster, sourceLabels, decorations: buildDecorations(tr.doc, roster, sourceLabels) };
        }
        if (!tr.docChanged) return old;
        return { ...old, decorations: buildDecorations(tr.doc, old.ghosts, old.sourceLabels) };
      },
    },
    props: {
      decorations(state) {
        return this.getState(state)?.decorations ?? DecorationSet.empty;
      },
    },
  });
}

export const GhostCommandDecoration = Extension.create({
  name: 'ghostCommandDecoration',

  addProseMirrorPlugins() {
    return [createGhostCommandPlugin()];
  },
});

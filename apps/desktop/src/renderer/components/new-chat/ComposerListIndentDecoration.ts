import { Extension } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view';
import type { EditorState, Transaction } from '@tiptap/pm/state';
import type { Node as PMNode } from '@tiptap/pm/model';
import { matchListPrefix } from '@/lib/composerListContinuation';
import {
  findSlashCommandMatches,
  getSlashCommandRoster,
  getSlashCommandRosterUpdate,
  type SlashCommandMatch,
} from './SlashCommandDecoration';
import {
  resolveVoiceInputReplacementRange,
  type VoiceInputReplacementRange,
} from './VoiceInputDraftDecoration';
import { hasCjkContextPunctuation } from './CjkPunctuationUtils';

const TAB_SIZE = 8;

export interface ListCompositionScope {
  from: number;
  to: number;
}

type ListDecorationPluginState = {
  decorations: DecorationSet;
  suspendedForComposition: boolean;
  compositionScope: ListCompositionScope | null;
};

type CompositionMeta = 'suspend' | 'resume';

const PLUGIN_STATE_KEY = new PluginKey<ListDecorationPluginState>(
  'composerListIndentDecorationState',
);

type ListDecorationLayout = 'node' | 'paragraph';
const NODE_LAYOUT_SPEC = { composerListLayout: 'node' satisfies ListDecorationLayout };
const PARAGRAPH_LAYOUT_SPEC = {
  composerListLayout: 'paragraph' satisfies ListDecorationLayout,
};

function decorationLayout(decoration: Decoration): ListDecorationLayout | null {
  const layout = (decoration.spec as { composerListLayout?: unknown }).composerListLayout;
  return layout === 'node' || layout === 'paragraph' ? layout : null;
}

function overlapsScope(range: { from: number; to: number }, scope: ListCompositionScope): boolean {
  return range.from < scope.to && range.to > scope.from;
}

function resolveCompositionScope(
  decorations: DecorationSet,
  state: EditorState,
): ListCompositionScope | null {
  const { $from, $to } = state.selection;
  if (!$from.parent.isTextblock || !$to.parent.isTextblock) return null;
  if ($from.depth === 0 || $to.depth === 0) return null;
  const blockFrom = $from.before();
  const blockTo = $to.after();
  const owned = decorations
    .find(blockFrom, blockTo)
    .filter((decoration) => overlapsScope(decoration, { from: blockFrom, to: blockTo }));
  if (owned.length === 0) return null;
  if (owned.every((decoration) => decorationLayout(decoration) === 'node')) return null;
  if (!$from.sameParent($to) || owned.some((d) => decorationLayout(d) === 'paragraph')) {
    return { from: blockFrom, to: blockTo };
  }

  const contentStart = $from.start();
  let lineFrom = contentStart;
  let lineTo = $from.end();
  let foundLineEnd = false;
  $from.parent.forEach((child, offset) => {
    if (child.type.name !== 'hardBreak') return;
    const breakPos = contentStart + offset;
    if (breakPos < $from.pos) {
      lineFrom = breakPos + child.nodeSize;
    } else if (breakPos >= $to.pos && !foundLineEnd) {
      lineTo = breakPos;
      foundLineEnd = true;
    }
  });
  return { from: lineFrom, to: lineTo };
}

export function listDecorationCompositionScope(state: EditorState): ListCompositionScope | null {
  const pluginState = PLUGIN_STATE_KEY.getState(state);
  if (!pluginState) return null;
  if (pluginState.suspendedForComposition) return pluginState.compositionScope;
  return resolveCompositionScope(pluginState.decorations, state);
}

function isQuotePrefix(prefix: string): boolean {
  return prefix.trimStart().startsWith('>');
}

function classNames(...names: string[]): string {
  return names.filter(Boolean).join(' ');
}

function addFallbackPrefixedLine(
  decorations: Decoration[],
  block: PMNode,
  contentBase: number,
  line: { start: number; end: number },
  prefixLength: number,
  prefix: string,
  options: { prefixHasCjkPunctuation: boolean; longRunBody: boolean },
): void {
  const from = contentBase + line.start;
  const to = contentBase + line.end;
  const prefixTo = from + prefixLength;
  const quote = isQuotePrefix(prefix);
  decorations.push(
    Decoration.inline(from, prefixTo, {
      class: classNames(
        'composer-list-fallback-prefix',
        prefix.includes('\t') ? 'composer-list-tab-indent' : '',
        options.prefixHasCjkPunctuation ? 'composer-list-cjk-font' : '',
        quote ? 'composer-list-quote' : '',
      ),
      'data-composer-list-prefix-length': String(prefixLength),
      style: listPrefixIndentStyle(prefix),
    }),
  );
  if (prefixTo >= to) return;
  if (options.longRunBody) {
    decorations.push(
      Decoration.inline(prefixTo, to, {
        class: classNames('composer-list-fallback-long-run-body', quote ? 'composer-list-quote' : ''),
      }),
    );
    return;
  }
  block.nodesBetween(prefixTo - contentBase, to - contentBase, (node, pos) => {
    if (!node.isText) return false;
    const segmentFrom = Math.max(contentBase + pos, prefixTo);
    const segmentTo = Math.min(contentBase + pos + node.nodeSize, to);
    if (segmentFrom < segmentTo) {
      decorations.push(
        Decoration.inline(segmentFrom, segmentTo, {
          class: classNames('composer-list-fallback-body', quote ? 'composer-list-quote' : ''),
        }),
      );
    }
    return false;
  });
}

const ATOM_PLACEHOLDER = '\uFFFC';
const LONG_ALPHANUMERIC_BODY_RE = /^\s*[A-Za-z0-9]{12,}\s*$/;
interface ListIndentValues {
  ch: number;
  em: number;
}

function listPrefixIndentValues(prefix: string): ListIndentValues {
  let ch = 0;
  let em = 0;
  for (const char of prefix) {
    if (char >= '0' && char <= '9') {
      ch += 1;
    } else if (char === '\t') {
      ch += TAB_SIZE;
    } else if (char === '、' || char === '\u3000') {
      em += 1;
    } else if (char === '>') {
      ch += 1;
    } else {
      ch += 0.4;
    }
  }
  return {
    ch: Number(ch.toFixed(2)),
    em: Number(em.toFixed(2)),
  };
}

function listIndentValue({ ch, em }: ListIndentValues): string {
  return em > 0 ? `calc(${ch}ch + ${em}em)` : `${ch}ch`;
}

function widestListIndentValue(values: ListIndentValues[]): string {
  const candidates = [...new Set(values.map(listIndentValue))];
  if (candidates.length === 0) return '0ch';
  if (candidates.length === 1) return candidates[0]!;
  return `max(${candidates.join(', ')})`;
}

function addLongRunDecoration(
  decorations: Decoration[],
  from: number,
  to: number,
  prefixLength: number,
  prefix: string,
  markerClass = '',
): void {
  const prefixTo = from + prefixLength;
  const quoteClass = isQuotePrefix(prefix) ? 'composer-list-quote' : '';
  decorations.push(
    Decoration.inline(from, prefixTo, {
      class: classNames('composer-list-long-run-marker', markerClass, quoteClass),
      style: listPrefixIndentStyle(prefix),
    }),
    Decoration.inline(prefixTo, to, {
      class: classNames('composer-list-long-run-body', quoteClass),
      style: listPrefixIndentStyle(prefix),
    }),
  );
}

export function listPrefixIndentStyle(prefix: string): string {
  const { ch, em } = listPrefixIndentValues(prefix);
  const positive = listIndentValue({ ch, em });
  const negative = em > 0 ? `calc(-${ch}ch - ${em}em)` : `-${ch}ch`;
  return [`--composer-list-hang:${positive}`, `--composer-list-hang-negative:${negative}`]
    .map((declaration) => `${declaration};`)
    .join('');
}

export function buildListIndentDecorations(
  doc: PMNode,
  slashCommandMatches: ReadonlyArray<Pick<SlashCommandMatch, 'from' | 'to'>> = [],
  voiceReplacementRange: VoiceInputReplacementRange | null = null,
): DecorationSet {
  const decorations: Decoration[] = [];

  doc.descendants((block, blockPos) => {
    if (!block.isTextblock) return true;
    const contentBase = blockPos + 1;

    let lineText = '';
    let lineStartOffset = 0;
    let lineEndOffset = 0;
    let lineHasInlineAtom = false;
    const hardBreaks: number[] = [];
    const lines: Array<{
      text: string;
      start: number;
      end: number;
      hasInlineAtom: boolean;
    }> = [];
    const flushLine = () => {
      lines.push({
        text: lineText,
        start: lineStartOffset,
        end: lineEndOffset,
        hasInlineAtom: lineHasInlineAtom,
      });
    };
    block.nodesBetween(0, block.content.size, (node, pos) => {
      if (node.type.name === 'hardBreak') {
        lineEndOffset = pos;
        flushLine();
        hardBreaks.push(pos);
        lineText = '';
        lineStartOffset = pos + node.nodeSize;
        lineEndOffset = lineStartOffset;
        lineHasInlineAtom = false;
      } else if (node.isText) {
        lineText += node.text ?? '';
        lineEndOffset = pos + node.nodeSize;
      } else {
        lineText += ATOM_PLACEHOLDER;
        lineEndOffset = pos + node.nodeSize;
        lineHasInlineAtom = true;
      }
      return false;
    });
    lineEndOffset = block.content.size;
    flushLine();

    const lineMatches = lines.map((line) => ({
      line,
      match: /[\r\n]/.test(line.text) ? null : matchListPrefix(line.text),
    }));
    const hasFallbackLine = lineMatches.some(({ line, match }) => {
      if (!match) return false;
      const overlapsSlashCommandPill = slashCommandMatches.some(
        (slashMatch) =>
          slashMatch.from < contentBase + line.end && slashMatch.to > contentBase + line.start,
      );
      const overlapsVoiceReplacement =
        voiceReplacementRange !== null &&
        voiceReplacementRange.from < contentBase + line.end &&
        voiceReplacementRange.to > contentBase + line.start;
      return (
        line.hasInlineAtom ||
        overlapsSlashCommandPill ||
        (lines.length > 1 && (overlapsVoiceReplacement || hasCjkContextPunctuation(line.text)))
      );
    });
    const matchedPrefixes = lineMatches
      .filter(({ match }) => Boolean(match))
      .map(({ line, match }) => line.text.slice(0, match!.prefixLength));
    const fallbackStyle = widestListIndentValue(matchedPrefixes.map(listPrefixIndentValues));

    const quoteOnly = hasFallbackLine && matchedPrefixes.every(isQuotePrefix);
    if (hasFallbackLine) {
      decorations.push(
        Decoration.node(
          blockPos,
          blockPos + block.nodeSize,
          {
            class: classNames(
              'composer-list-fallback-container',
              quoteOnly ? 'composer-list-quote-container' : '',
            ),
            style: `--composer-list-fallback-indent:${fallbackStyle};`,
          },
          PARAGRAPH_LAYOUT_SPEC,
        ),
      );
      hardBreaks.forEach((breakPos) => {
        decorations.push(
          Decoration.node(
            contentBase + breakPos,
            contentBase + breakPos + 1,
            { class: 'composer-list-fallback-break' },
            PARAGRAPH_LAYOUT_SPEC,
          ),
        );
      });
    }

    const addLineDecoration = ({ line, match }: (typeof lineMatches)[number]) => {
      if (!match) {
        if (hasFallbackLine && lines.length > 1 && line.end > line.start) {
          const hasCjkPunctuation = hasCjkContextPunctuation(line.text);
          decorations.push(
            Decoration.inline(contentBase + line.start, contentBase + line.end, {
              class: [
                'composer-list-fallback-unindented',
                !quoteOnly && /^[ \t\u3000]/.test(line.text) ? 'composer-list-prefix-indent' : '',
                hasCjkPunctuation ? 'composer-list-cjk-punctuation-font' : '',
              ]
                .filter(Boolean)
                .join(' '),
            }),
          );
        }
        return;
      }
      const from = contentBase + line.start;
      const to = contentBase + line.end;
      const prefix = line.text.slice(0, match.prefixLength);
      const body = line.text.slice(match.prefixLength);
      const hasTabPrefix = prefix.includes('\t');
      const prefixHasCjkPunctuation =
        match !== null && hasCjkContextPunctuation(line.text, 0, match.prefixLength);
      const lineClass = hasTabPrefix ? 'composer-list-tab-indent' : '';
      if (hasFallbackLine) {
        addFallbackPrefixedLine(decorations, block, contentBase, line, match.prefixLength, prefix, {
          prefixHasCjkPunctuation,
          longRunBody: LONG_ALPHANUMERIC_BODY_RE.test(body) && !hasTabPrefix,
        });
        return;
      }
      if (LONG_ALPHANUMERIC_BODY_RE.test(body) && !hasTabPrefix) {
        addLongRunDecoration(
          decorations,
          from,
          to,
          match.prefixLength,
          prefix,
          prefixHasCjkPunctuation ? 'composer-list-cjk-font' : '',
        );
        return;
      }
      decorations.push(
        Decoration.inline(from, to, {
          class: [
            'composer-list-line-indent',
            lineClass,
            isQuotePrefix(prefix) ? 'composer-list-quote' : '',
          ]
            .filter(Boolean)
            .join(' '),
          'data-composer-list-prefix-length': String(match.prefixLength),
          style: listPrefixIndentStyle(prefix),
        }),
      );
    };

    if (lines.length === 1) {
      const [{ line, match }] = lineMatches;
      const prefix = match ? line.text.slice(0, match.prefixLength) : '';
      const body = line && match ? line.text.slice(match.prefixLength) : '';
      const hasLongAlphanumericBody = LONG_ALPHANUMERIC_BODY_RE.test(body);
      const prefixHasCjkPunctuation =
        match !== null && hasCjkContextPunctuation(line.text, 0, match.prefixLength);
      const hasTabPrefix = prefix.includes('\t');
      if (line && match && hasFallbackLine) {
        addFallbackPrefixedLine(
          decorations,
          block,
          contentBase,
          line,
          match.prefixLength,
          prefix,
          { prefixHasCjkPunctuation, longRunBody: false },
        );
      } else if (
        line &&
        match &&
        !line.hasInlineAtom &&
        (!hasLongAlphanumericBody || prefix.includes('\t'))
      ) {
        decorations.push(
          Decoration.node(
            blockPos,
            blockPos + block.nodeSize,
            {
              class: [
                'composer-list-block-indent',
                hasTabPrefix ? 'composer-list-tab-indent' : '',
                isQuotePrefix(prefix) ? 'composer-list-quote' : '',
              ]
                .filter(Boolean)
                .join(' '),
              'data-composer-list-prefix-length': String(match.prefixLength),
              style: listPrefixIndentStyle(prefix),
            },
            NODE_LAYOUT_SPEC,
          ),
        );
      } else if (
        line &&
        match &&
        !line.hasInlineAtom &&
        hasLongAlphanumericBody &&
        !prefix.includes('\t')
      ) {
        addLongRunDecoration(
          decorations,
          contentBase + line.start,
          contentBase + line.end,
          match.prefixLength,
          prefix,
          prefixHasCjkPunctuation ? 'composer-list-cjk-font' : '',
        );
      } else if (line && match) {
        decorations.push(
          Decoration.inline(
            contentBase + line.start,
            contentBase + line.start + match.prefixLength,
            {
              class: prefix.includes('\t')
                ? `composer-list-prefix-indent composer-list-tab-indent${
                    prefixHasCjkPunctuation ? ' composer-list-cjk-font' : ''
                  }`
                : `composer-list-prefix-indent${
                    prefixHasCjkPunctuation ? ' composer-list-cjk-font' : ''
                  }`,
              'data-composer-list-prefix-length': String(match.prefixLength),
              style: listPrefixIndentStyle(prefix),
            },
          ),
        );
      }
    } else {
      lineMatches.forEach(addLineDecoration);
    }

    return false;
  });

  return DecorationSet.create(doc, decorations);
}

export const ComposerListIndentDecoration = Extension.create({
  name: 'composerListIndentDecoration',

  addProseMirrorPlugins() {
    let resumeTimer: ReturnType<typeof setTimeout> | null = null;
    let resumePending = false;

    const scheduleResume = (view: EditorView): void => {
      if (resumeTimer !== null) clearTimeout(resumeTimer);
      resumePending = true;
      resumeTimer = setTimeout(() => {
        resumeTimer = null;
        resumePending = false;
        if (view.isDestroyed || view.composing) return;
        if (!PLUGIN_STATE_KEY.getState(view.state)?.suspendedForComposition) return;
        view.dispatch(
          view.state.tr
            .setMeta(PLUGIN_STATE_KEY, 'resume' satisfies CompositionMeta)
            .setMeta('addToHistory', false),
        );
      }, 0);
    };

    return [
      new Plugin<ListDecorationPluginState>({
        key: PLUGIN_STATE_KEY,
        state: {
          init(_config, state: EditorState) {
            const roster = getSlashCommandRoster(state);
            return {
              decorations: buildListIndentDecorations(
                state.doc,
                findSlashCommandMatches(state.doc, roster),
                null,
              ),
              suspendedForComposition: false,
              compositionScope: null,
            };
          },
          apply(tr: Transaction, old: ListDecorationPluginState, oldState: EditorState) {
            const compositionMeta = tr.getMeta(PLUGIN_STATE_KEY) as CompositionMeta | undefined;
            if (compositionMeta === 'suspend') {
              const scope = resolveCompositionScope(old.decorations, oldState);
              const suspended = scope
                ? old.decorations
                    .find(scope.from, scope.to)
                    .filter((decoration) => overlapsScope(decoration, scope))
                : [];
              return {
                decorations:
                  suspended.length > 0 ? old.decorations.remove(suspended) : old.decorations,
                suspendedForComposition: true,
                compositionScope: scope,
              };
            }

            const rosterUpdate = getSlashCommandRosterUpdate(tr);
            const voiceReplacement = resolveVoiceInputReplacementRange(tr, oldState);
            if (old.suspendedForComposition && compositionMeta !== 'resume') {
              if (!tr.docChanged) return old;
              const scope = old.compositionScope;
              return {
                decorations: old.decorations.map(tr.mapping, tr.doc),
                suspendedForComposition: true,
                compositionScope: scope
                  ? { from: tr.mapping.map(scope.from, -1), to: tr.mapping.map(scope.to, 1) }
                  : null,
              };
            }
            if (
              compositionMeta !== 'resume' &&
              !tr.docChanged &&
              rosterUpdate === undefined &&
              !voiceReplacement.changed
            ) {
              return old;
            }
            const roster = rosterUpdate ?? getSlashCommandRoster(oldState);
            return {
              decorations: buildListIndentDecorations(
                tr.doc,
                findSlashCommandMatches(tr.doc, roster),
                voiceReplacement.range,
              ),
              suspendedForComposition: false,
              compositionScope: null,
            };
          },
        },
        props: {
          decorations(state) {
            return this.getState(state)?.decorations ?? DecorationSet.empty;
          },
          handleDOMEvents: {
            compositionstart(view) {
              if (resumeTimer !== null) {
                clearTimeout(resumeTimer);
                resumeTimer = null;
              }
              resumePending = false;
              if (!PLUGIN_STATE_KEY.getState(view.state)?.suspendedForComposition) {
                view.dispatch(
                  view.state.tr
                    .setMeta(PLUGIN_STATE_KEY, 'suspend' satisfies CompositionMeta)
                    .setMeta('addToHistory', false),
                );
              }
              return false;
            },
            compositionend(view) {
              scheduleResume(view);
              return false;
            },
          },
        },
        view(editorView) {
          if (
            (resumePending || !editorView.composing) &&
            PLUGIN_STATE_KEY.getState(editorView.state)?.suspendedForComposition
          ) {
            scheduleResume(editorView);
          }
          return {
            destroy() {
              if (resumeTimer !== null) clearTimeout(resumeTimer);
              resumeTimer = null;
            },
          };
        },
      }),
    ];
  },
});

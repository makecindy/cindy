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
import {
  hasCjkContextPunctuation,
  visitCjkContextPunctuation,
} from './CjkPunctuationUtils';
import {
  listDecorationCompositionScope,
  type ListCompositionScope,
} from './ComposerListIndentDecoration';

type CjkDecorationPluginState = {
  decorations: DecorationSet;
  suspendedForComposition: boolean;
};

type CompositionMeta = 'suspend' | 'resume';

const PLUGIN_KEY = new PluginKey<CjkDecorationPluginState>('cjkPunctDecoration');

const LONG_ALPHANUMERIC_BODY_RE = /^\s*[A-Za-z0-9]{12,}\s*$/;

type ListLineRange = { from: number; to: number };

function listLineRanges(
  doc: PMNode,
  slashCommandMatches: ReadonlyArray<Pick<SlashCommandMatch, 'from' | 'to'>> = [],
  voiceReplacementRange: VoiceInputReplacementRange | null = null,
): ListLineRange[] {
  const ranges: ListLineRange[] = [];
  doc.descendants((block, blockPos) => {
    if (!block.isTextblock) return true;
    const contentBase = blockPos + 1;
    let lineText = '';
    let lineStart = 0;
    let lineEnd = 0;
    let lineHasInlineAtom = false;
    const lines: Array<{
      text: string;
      start: number;
      end: number;
      hasInlineAtom: boolean;
    }> = [];
    const flush = () => {
      lines.push({
        text: lineText,
        start: lineStart,
        end: lineEnd,
        hasInlineAtom: lineHasInlineAtom,
      });
    };
    block.nodesBetween(0, block.content.size, (node, pos) => {
      if (node.type.name === 'hardBreak') {
        lineEnd = pos;
        flush();
        lineText = '';
        lineStart = pos + node.nodeSize;
        lineEnd = lineStart;
        lineHasInlineAtom = false;
      } else if (node.isText) {
        lineText += node.text ?? '';
        lineEnd = pos + node.nodeSize;
      } else {
        lineText += '\uFFFC';
        lineEnd = pos + node.nodeSize;
        lineHasInlineAtom = true;
      }
      return false;
    });
    lineEnd = block.content.size;
    flush();
    const lineMatches = lines.map((line) => ({
      line,
      match: matchListPrefix(line.text),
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
    lineMatches.forEach(({ line, match }) => {
      if (!match) {
        if (hasFallbackLine && lines.length > 1 && line.end > line.start) {
          ranges.push({ from: contentBase + line.start, to: contentBase + line.end });
        }
        return;
      }
      const prefixFrom = contentBase + line.start;
      const prefixTo = prefixFrom + match.prefixLength;
      const body = line.text.slice(match.prefixLength);
      if (
        hasFallbackLine ||
        (lines.length === 1 &&
          LONG_ALPHANUMERIC_BODY_RE.test(body) &&
          !line.text.slice(0, match.prefixLength).includes('\t'))
      ) {
        ranges.push({ from: prefixFrom, to: prefixTo });
      }
    });
    return false;
  });
  return ranges;
}

const CJK_FONT_STACK =
  "'PingFang SC','Hiragino Sans GB'," +
  "'Microsoft YaHei UI','Microsoft YaHei'," +
  "'Noto Sans CJK SC','Source Han Sans SC'," +
  "'HarmonyOS Sans SC',sans-serif";

function buildDecorations(
  doc: PMNode,
  slashCommandMatches: ReadonlyArray<Pick<SlashCommandMatch, 'from' | 'to'>> = [],
  voiceReplacementRange: VoiceInputReplacementRange | null = null,
  suspendedListScope: ListCompositionScope | null = null,
): DecorationSet {
  const decorations: Decoration[] = [];
  let listRanges: ListLineRange[] | undefined;
  let rangeIndex = 0;
  doc.descendants((node, pos) => {
    if (!node.isText || !node.text) return;
    visitCjkContextPunctuation(node.text, (index) => {
      listRanges ??= listLineRanges(doc, slashCommandMatches, voiceReplacementRange).filter(
        (range) =>
          !suspendedListScope ||
          range.from >= suspendedListScope.to ||
          range.to <= suspendedListScope.from,
      );
      const from = pos + index;
      while (rangeIndex < listRanges.length && listRanges[rangeIndex].to <= from) rangeIndex += 1;
      if (rangeIndex < listRanges.length && listRanges[rangeIndex].from <= from) return;
      decorations.push(
        Decoration.inline(from, from + 1, {
          style: `font-family:${CJK_FONT_STACK}`,
        }),
      );
    });
  });

  return DecorationSet.create(doc, decorations);
}

export const CjkPunctDecoration = Extension.create({
  name: 'cjkPunctDecoration',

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
        if (!PLUGIN_KEY.getState(view.state)?.suspendedForComposition) return;
        view.dispatch(
          view.state.tr
            .setMeta(PLUGIN_KEY, 'resume' satisfies CompositionMeta)
            .setMeta('addToHistory', false),
        );
      }, 0);
    };

    return [
      new Plugin<CjkDecorationPluginState>({
        key: PLUGIN_KEY,
        state: {
          init(_config, state: EditorState) {
            const roster = getSlashCommandRoster(state);
            return {
              decorations: buildDecorations(state.doc, findSlashCommandMatches(state.doc, roster)),
              suspendedForComposition: false,
            };
          },
          apply(tr: Transaction, old: CjkDecorationPluginState, oldState: EditorState) {
            const compositionMeta = tr.getMeta(PLUGIN_KEY) as CompositionMeta | undefined;
            if (compositionMeta === 'suspend') {
              const roster = getSlashCommandRoster(oldState);
              return {
                decorations: buildDecorations(
                  tr.doc,
                  findSlashCommandMatches(tr.doc, roster),
                  resolveVoiceInputReplacementRange(tr, oldState).range,
                  listDecorationCompositionScope(oldState),
                ),
                suspendedForComposition: true,
              };
            }

            const rosterUpdate = getSlashCommandRosterUpdate(tr);
            const voiceReplacement = resolveVoiceInputReplacementRange(tr, oldState);
            if (old.suspendedForComposition && compositionMeta !== 'resume') {
              return {
                decorations: tr.docChanged
                  ? old.decorations.map(tr.mapping, tr.doc)
                  : old.decorations,
                suspendedForComposition: true,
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
              decorations: buildDecorations(
                tr.doc,
                findSlashCommandMatches(tr.doc, roster),
                voiceReplacement.range,
              ),
              suspendedForComposition: false,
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
              if (!PLUGIN_KEY.getState(view.state)?.suspendedForComposition) {
                view.dispatch(
                  view.state.tr
                    .setMeta(PLUGIN_KEY, 'suspend' satisfies CompositionMeta)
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
            PLUGIN_KEY.getState(editorView.state)?.suspendedForComposition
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

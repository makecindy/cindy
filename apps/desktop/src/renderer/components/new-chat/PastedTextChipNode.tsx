/**
 * Atomic long-paste chip for the composer. The full text remains the payload
 * sent to the Agent; the NodeView only collapses its editable presentation.
 */
import { Node, mergeAttributes, type Editor } from '@tiptap/core';
import { closeHistory } from '@tiptap/pm/history';
import { Fragment, type Node as ProseMirrorNode } from '@tiptap/pm/model';
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';
import { FileText } from 'lucide-react';

import { InlineReferenceChip } from '@/components/chat/InlineReferenceChip';
import { LONG_PASTE_MAX_CHARS } from './longPasteText';

export interface PastedTextChipAttrs {
  /** Full original text, inlined unchanged when the message is sent. */
  text: string;
  /** Localized compact label, including line count. */
  display: string;
}

function countLineBreaks(text: string): number {
  let count = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) count += 1;
  }
  return count;
}

/** Update or delete one captured long-paste atom without touching neighbours. */
export function applyPastedTextChipEdit(
  editor: Editor,
  nodePos: number,
  expectedText: string,
  nextAttrs: PastedTextChipAttrs | null,
): boolean {
  const { doc } = editor.state;
  if (!Number.isInteger(nodePos) || nodePos < 0 || nodePos >= doc.content.size) return false;
  const current = doc.nodeAt(nodePos);
  if (
    !current ||
    current.type.name !== 'pastedTextChip' ||
    (current.attrs as PastedTextChipAttrs).text !== expectedText
  ) {
    return false;
  }

  const tr = nextAttrs
    ? editor.state.tr.setNodeMarkup(nodePos, undefined, { ...current.attrs, ...nextAttrs })
    : editor.state.tr.delete(nodePos, nodePos + current.nodeSize);
  editor.view.dispatch(closeHistory(tr));
  return true;
}

/** Replace an oversized edited chip with ordinary text while preserving line breaks. */
export function replacePastedTextChipWithPlainText(
  editor: Editor,
  nodePos: number,
  expectedText: string,
  nextText: string,
): boolean {
  const { doc } = editor.state;
  if (!Number.isInteger(nodePos) || nodePos < 0 || nodePos >= doc.content.size) return false;
  const current = doc.nodeAt(nodePos);
  if (
    !current ||
    current.type.name !== 'pastedTextChip' ||
    (current.attrs as PastedTextChipAttrs).text !== expectedText
  ) {
    return false;
  }

  const hardBreak = editor.state.schema.nodes.hardBreak;
  if (!hardBreak) return false;
  const nodes: ProseMirrorNode[] = [];
  nextText.split('\n').forEach((line, index) => {
    if (index > 0) nodes.push(hardBreak.create());
    if (line) nodes.push(editor.state.schema.text(line));
  });
  const tr = editor.state.tr.replaceWith(
    nodePos,
    nodePos + current.nodeSize,
    Fragment.from(nodes),
  );
  editor.view.dispatch(closeHistory(tr));
  return true;
}

function PastedTextChipNodeView({ node, selected }: NodeViewProps) {
  const attrs = node.attrs as PastedTextChipAttrs;
  const oversized = attrs.text.length > LONG_PASTE_MAX_CHARS;

  return (
    <NodeViewWrapper
      as="span"
      data-pasted-text-chip=""
      data-pasted-text={oversized ? undefined : attrs.text}
      data-display={attrs.display}
      data-drag-handle=""
      draggable={true}
      contentEditable={false}
      style={{ userSelect: 'none', WebkitUserSelect: 'none' }}
      className="inline-flex max-w-[min(240px,55vw)] cursor-grab select-none align-middle active:cursor-grabbing"
    >
      <InlineReferenceChip
        label={attrs.display}
        icon={<FileText aria-hidden />}
        tooltip={oversized ? attrs.display : attrs.text}
        tooltipMono
        tooltipContentClassName="max-h-64 w-80 max-w-[70vw] overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere]"
        ariaLabel={attrs.display}
        selected={selected}
        // 同 MentionChipNode:composer 的原子节点不参与文字级 selection。
        textSelectable={false}
        className="cursor-pointer"
      />
    </NodeViewWrapper>
  );
}

export const PastedTextChipNode = Node.create<Record<string, never>, Record<string, never>>({
  name: 'pastedTextChip',
  inline: true,
  group: 'inline',
  atom: true,
  selectable: true,
  draggable: true,

  addAttributes() {
    return {
      text: {
        default: '',
        // ProseMirror serializes from the document when copying. Keep the
        // payload in that HTML even when the live NodeView omits it.
        parseHTML: (element) => {
          const encoded = element.getAttribute('data-pasted-text-json');
          if (encoded !== null) {
            try {
              const text: unknown = JSON.parse(encoded);
              if (typeof text === 'string') return text;
            } catch {
              // Fall back to the original attribute for external markup.
            }
          }
          return element.getAttribute('data-pasted-text') ?? '';
        },
        renderHTML: (attrs) => {
          const text = (attrs as PastedTextChipAttrs).text;
          if (text.length > LONG_PASTE_MAX_CHARS) {
            // The copy handler writes the complete payload to text/plain. Keep
            // rich HTML bounded so quote-heavy input is not duplicated into
            // large, entity-escaped attributes.
            return {
              'data-pasted-text-length': text.length,
              'data-pasted-text-line-breaks': countLineBreaks(text),
            };
          }
          // HTML parsing normalizes CR and null characters in attributes.
          // Keep the old attribute readable by older clients.
          return /[\r\u0000]/.test(text)
            ? { 'data-pasted-text': text, 'data-pasted-text-json': JSON.stringify(text) }
            : { 'data-pasted-text': text };
        },
      },
      display: {
        default: '',
        parseHTML: (element) => element.getAttribute('data-display') ?? '',
        renderHTML: (attrs) => ({ 'data-display': attrs.display }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'span[data-pasted-text-chip]' }];
  },

  renderHTML({ HTMLAttributes, node }) {
    const attrs = node.attrs as PastedTextChipAttrs;
    const chipAttrs = mergeAttributes(HTMLAttributes, {
      'data-pasted-text-chip': '',
      'aria-label': attrs.display,
      class:
        'inline-flex min-w-0 max-w-[min(240px,55vw)] select-none items-center align-middle ' +
        'gap-1.5 rounded-full border border-[var(--border-default)] px-2 py-0.5 ' +
        'bg-[var(--surface-chip)] text-[var(--text-primary)] text-12 font-normal leading-5',
      style: 'color: var(--text-primary); user-select: none; -webkit-user-select: none; -webkit-user-drag: element;',
      draggable: 'true',
      contenteditable: 'false',
    });
    return [
      'span',
      chipAttrs,
      [
        'http://www.w3.org/2000/svg svg',
        {
          xmlns: 'http://www.w3.org/2000/svg',
          width: '14',
          height: '14',
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          'stroke-width': '2',
          'stroke-linecap': 'round',
          'stroke-linejoin': 'round',
          style: 'color: var(--text-primary); flex-shrink: 0;',
        },
        ['path', { d: 'M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z' }],
        ['path', { d: 'M14 2v4a2 2 0 0 0 2 2h4' }],
        ['path', { d: 'M10 9H8' }],
        ['path', { d: 'M16 13H8' }],
        ['path', { d: 'M16 17H8' }],
      ],
      ['span', { class: 'min-w-0 truncate' }, attrs.display],
    ];
  },

  addNodeView() {
    return ReactNodeViewRenderer(PastedTextChipNodeView);
  },
});

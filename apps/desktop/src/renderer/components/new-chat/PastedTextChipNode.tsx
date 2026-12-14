import { Node, mergeAttributes, type Editor } from '@tiptap/core';
import { closeHistory } from '@tiptap/pm/history';
import { Fragment, Slice, type Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Plugin } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from '@tiptap/react';
import { FileText } from 'lucide-react';

import { InlineReferenceChip } from '@/components/chat/InlineReferenceChip';
import { i18n } from '@/i18n';

import { countPasteLines, isLongPasteText, LONG_PASTE_MAX_CHARS } from './longPasteText';

export const PASTED_TEXT_DOM_ATTR_MAX_CHARS = 65_536;
export const PASTED_TEXT_TOOLTIP_MAX_CHARS = 4_096;
export const PASTED_TEXT_REF_MAX_ENTRIES = 16;
export const PASTED_TEXT_REF_MAX_TOTAL_CHARS = 64_000_000;
export const PASTED_TEXT_REF_ATTR = 'data-pasted-text-ref';
export const PASTED_TEXT_UNCACHED_REF = 'cindy-pasted-ref:uncached';

const OWN_CHIP_MARKUP_RE =
  /data-(?:mention-chip|pasted-text-chip|composer-quote|quick-start-pill)/;

function createPastedTextRefPrefix(): string {
  const randomId =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  return `cindy-pasted-ref:${randomId}:`;
}

const PASTED_TEXT_REF_PREFIX = createPastedTextRefPrefix();
let nextPastedTextRefId = 0;
let pastedTextRefTotalChars = 0;
const pastedTextRefToValue = new Map<string, string>();
const pastedTextValueToRef = new Map<string, string>();

interface PendingLongTransferState {
  kind: 'paste' | 'drop';
  event: ClipboardEvent | DragEvent;
  text: string;
  bypassHtml: boolean;
  unresolvedRef: boolean;
}

const pendingLongTransferByView = new WeakMap<EditorView, PendingLongTransferState>();
let activeTransferState: PendingLongTransferState | null = null;

export function formatPastedTextTooltipPreview(text: string): string {
  if (text.length <= PASTED_TEXT_TOOLTIP_MAX_CHARS) return text;
  let cutoff = PASTED_TEXT_TOOLTIP_MAX_CHARS;
  const lastCodeUnit = text.charCodeAt(cutoff - 1);
  if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) {
    cutoff -= 1;
  }
  return `${text.slice(0, cutoff)}…`;
}

export function registerPastedTextRef(text: string): string | null {
  if (text.length > PASTED_TEXT_REF_MAX_TOTAL_CHARS) {
    return null;
  }
  const existing = pastedTextValueToRef.get(text);
  if (existing !== undefined) {
    pastedTextRefToValue.delete(existing);
    pastedTextRefToValue.set(existing, text);
    return existing;
  }
  const token = `${PASTED_TEXT_REF_PREFIX}${++nextPastedTextRefId}`;
  pastedTextRefToValue.set(token, text);
  pastedTextValueToRef.set(text, token);
  pastedTextRefTotalChars += text.length;

  while (
    pastedTextRefToValue.size > PASTED_TEXT_REF_MAX_ENTRIES ||
    pastedTextRefTotalChars > PASTED_TEXT_REF_MAX_TOTAL_CHARS
  ) {
    const oldest = pastedTextRefToValue.entries().next();
    if (oldest.done) break;
    const [oldestToken, oldestText] = oldest.value;
    pastedTextRefToValue.delete(oldestToken);
    pastedTextValueToRef.delete(oldestText);
    pastedTextRefTotalChars -= oldestText.length;
  }
  return token;
}

export function resolvePastedTextRef(token: string): string | undefined {
  const value = pastedTextRefToValue.get(token);
  if (value === undefined) return undefined;
  pastedTextRefToValue.delete(token);
  pastedTextRefToValue.set(token, value);
  return value;
}

export function clearPastedTextRefs(): void {
  pastedTextRefToValue.clear();
  pastedTextValueToRef.clear();
  pastedTextRefTotalChars = 0;
}

export function getPastedTextRefRegistryStats(): { count: number; totalChars: number } {
  return {
    count: pastedTextRefToValue.size,
    totalChars: pastedTextRefTotalChars,
  };
}

function htmlHasLivePastedTextRef(html: string): boolean {
  let searchFrom = 0;
  while (searchFrom < html.length) {
    const index = html.indexOf(PASTED_TEXT_REF_PREFIX, searchFrom);
    if (index < 0) return false;
    let end = index + PASTED_TEXT_REF_PREFIX.length;
    while (end < html.length) {
      const code = html.charCodeAt(end);
      if (code < 48 || code > 57) break;
      end += 1;
    }
    if (pastedTextRefToValue.has(html.slice(index, end))) return true;
    searchFrom = end;
  }
  return false;
}

function shouldBypassHtmlParseForLongPaste(html: string, text: string): boolean {
  if (!OWN_CHIP_MARKUP_RE.test(html)) return true;
  if (html.length > LONG_PASTE_MAX_CHARS) return true;
  if (text.length > LONG_PASTE_MAX_CHARS && !htmlHasLivePastedTextRef(html)) return true;
  return false;
}

function formatFallbackChipLabel(text: string): string {
  return i18n.t('newChat.pastedText.chipLabel', {
    lines: countPasteLines(text),
  });
}

function clearPendingTransfer(view: EditorView): void {
  const existing = pendingLongTransferByView.get(view);
  pendingLongTransferByView.delete(view);
  if (existing && activeTransferState === existing) {
    activeTransferState = null;
  }
}

function beginPendingTransfer(
  view: EditorView,
  kind: 'paste' | 'drop',
  event: ClipboardEvent | DragEvent,
  dataTransfer: DataTransfer | null | undefined,
): boolean {
  const text = dataTransfer?.getData('text/plain') || dataTransfer?.getData('Text') || '';
  const html = dataTransfer?.getData('text/html') ?? '';
  if (!html) {
    clearPendingTransfer(view);
    return false;
  }
  const bypassHtml =
    Boolean(text) && isLongPasteText(text) && shouldBypassHtmlParseForLongPaste(html, text);
  const state: PendingLongTransferState = {
    kind,
    event,
    text,
    bypassHtml,
    unresolvedRef: false,
  };
  pendingLongTransferByView.set(view, state);
  activeTransferState = state;
  queueMicrotask(() => {
    if (pendingLongTransferByView.get(view) === state) {
      pendingLongTransferByView.delete(view);
    }
    if (activeTransferState === state) {
      activeTransferState = null;
    }
  });
  return false;
}

function buildPlainTextSlice(view: EditorView, text: string): Slice {
  const hardBreak = view.state.schema.nodes.hardBreak;
  if (!hardBreak) {
    return new Slice(Fragment.from(view.state.schema.text(text)), 0, 0);
  }
  const nodes: ProseMirrorNode[] = [];
  text.split('\n').forEach((line, index) => {
    if (index > 0) nodes.push(hardBreak.create());
    if (line) nodes.push(view.state.schema.text(line));
  });
  return new Slice(Fragment.from(nodes), 0, 0);
}

function buildFallbackSliceForTransfer(
  view: EditorView,
  text: string,
  unresolvedRef: boolean,
): Slice | null {
  if (!text) {
    return unresolvedRef ? Slice.empty : null;
  }
  const chipType = view.state.schema.nodes.pastedTextChip;
  if (chipType && isLongPasteText(text)) {
    const node = chipType.create({
      text,
      display: formatFallbackChipLabel(text),
    });
    return new Slice(Fragment.from(node), 0, 0);
  }
  if (unresolvedRef) {
    return buildPlainTextSlice(view, text);
  }
  return null;
}

export interface PastedTextChipAttrs {
  text: string;
  display: string;
}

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
  const inlineDomText =
    attrs.text.length <= PASTED_TEXT_DOM_ATTR_MAX_CHARS ? attrs.text : undefined;

  return (
    <NodeViewWrapper
      as="span"
      data-pasted-text-chip=""
      data-pasted-text={inlineDomText}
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
        tooltip={formatPastedTextTooltipPreview(attrs.text)}
        tooltipMono
        tooltipContentClassName="max-h-64 w-80 max-w-[70vw] overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere]"
        ariaLabel={attrs.display}
        selected={selected}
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
        parseHTML: (element) => {
          const ref = element.getAttribute(PASTED_TEXT_REF_ATTR);
          if (ref !== null) {
            const resolved = resolvePastedTextRef(ref);
            if (resolved !== undefined) return resolved;
            if (activeTransferState) activeTransferState.unresolvedRef = true;
            return '';
          }
          return element.getAttribute('data-pasted-text') ?? '';
        },
        renderHTML: (attrs) => {
          const value = typeof attrs.text === 'string' ? attrs.text : '';
          if (value.length > PASTED_TEXT_DOM_ATTR_MAX_CHARS) {
            const ref = registerPastedTextRef(value);
            return { [PASTED_TEXT_REF_ATTR]: ref ?? PASTED_TEXT_UNCACHED_REF };
          }
          return { 'data-pasted-text': value };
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

  addProseMirrorPlugins() {
    return [
      new Plugin({
        props: {
          handleDOMEvents: {
            paste: (view, event) => {
              const clipboardEvent = event as ClipboardEvent;
              return beginPendingTransfer(view, 'paste', clipboardEvent, clipboardEvent.clipboardData);
            },
            drop: (view, event) => {
              if (view.dragging) {
                clearPendingTransfer(view);
                return false;
              }
              const dragEvent = event as DragEvent;
              return beginPendingTransfer(view, 'drop', dragEvent, dragEvent.dataTransfer);
            },
          },
          clipboardTextParser: (text, $context, _plain, view) => {
            if (!isLongPasteText(text) || $context.parent.type.spec.code) {
              return undefined as unknown as Slice;
            }
            const chipType = view.state.schema.nodes.pastedTextChip;
            if (!chipType) {
              return undefined as unknown as Slice;
            }
            const node = chipType.create({
              text,
              display: formatFallbackChipLabel(text),
            });
            return new Slice(Fragment.from(node), 0, 0);
          },
          transformPastedHTML: (html, view) => {
            const pending = pendingLongTransferByView.get(view);
            if (pending?.bypassHtml) return '';
            return html;
          },
          transformPasted: (slice, view) => {
            const pending = pendingLongTransferByView.get(view);
            if (!pending || pending.kind !== 'drop') return slice;
            pendingLongTransferByView.delete(view);
            if (activeTransferState === pending) activeTransferState = null;
            if (!pending.bypassHtml && !pending.unresolvedRef) return slice;
            return buildFallbackSliceForTransfer(view, pending.text, pending.unresolvedRef) ?? slice;
          },
          handlePaste: (view, event) => {
            const pending = pendingLongTransferByView.get(view);
            pendingLongTransferByView.delete(view);
            if (activeTransferState === pending) activeTransferState = null;
            if (!pending || pending.kind !== 'paste' || pending.event !== event) return false;
            if (!pending.bypassHtml && !pending.unresolvedRef) return false;
            if (!view.editable) return false;

            const text =
              event.clipboardData?.getData('text/plain') ||
              event.clipboardData?.getData('Text') ||
              '';
            if (!text) {
              if (pending.unresolvedRef) {
                event.preventDefault();
                return true;
              }
              return false;
            }

            const chipType = view.state.schema.nodes.pastedTextChip;
            if (chipType && isLongPasteText(text)) {
              event.preventDefault();
              const node = chipType.create({
                text,
                display: formatFallbackChipLabel(text),
              });
              view.dispatch(view.state.tr.replaceSelectionWith(node).scrollIntoView());
              return true;
            }
            if (pending.unresolvedRef) {
              event.preventDefault();
              view.dispatch(view.state.tr.insertText(text).scrollIntoView());
              return true;
            }
            return false;
          },
        },
      }),
    ];
  },

  addNodeView() {
    return ReactNodeViewRenderer(PastedTextChipNodeView);
  },
});

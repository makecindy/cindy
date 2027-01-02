import { InputRule, Node, mergeAttributes, wrappingInputRule, type NodeConfig } from '@tiptap/core';
import { Fragment, NodeRange, Slice, type Node as PMNode, type NodeType } from '@tiptap/pm/model';
import { liftListItem, sinkListItem, splitListItem } from '@tiptap/pm/schema-list';
import { Selection, TextSelection, type EditorState } from '@tiptap/pm/state';
import { canJoin, ReplaceAroundStep } from '@tiptap/pm/transform';
import type { EditorView } from '@tiptap/pm/view';
import type { ComposerSendShortcutPreference } from '@/hooks/useComposerSendShortcutPreference';
import { applyListContinuation } from '@/lib/composerListContinuation';
import { composerDocumentContainsList, plainTextToComposerDocument } from '@/lib/composerListDocument';
import { hasUserVisibleText } from '../../../shared/visibleText';

const BULLET_MARKER_RE = /^([-+*•])([ \t]+)$/;
const ORDERED_MARKER_RE = /^([1-9]\d{0,8})([.)])([ \t]+)$/;
const CJK_ORDERED_MARKER_RE = /^([1-9]\d{0,1})(、)$/;

type BulletMarker = '-' | '+' | '*' | '•';
type OrderedMarker = '.' | ')' | '、';

interface OrderedListAttrs {
  start: number;
  marker: OrderedMarker;
  separator: string;
}

interface SelectedTaskPrefix {
  bodyIsEmpty: boolean;
  caretAtOrAfterPrefix: boolean;
  caretAtParagraphEnd: boolean;
}

interface PlainListParagraphMarker {
  kind: 'bullet' | 'ordered';
  prefixLength: number;
  attrs: Record<string, unknown>;
}

interface FenceState {
  char: '`' | '~';
  length: number;
}

function fenceOpening(text: string): FenceState | null {
  const match = text.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
  if (!match || (match[1][0] === '`' && match[2].includes('`'))) return null;
  return { char: match[1][0] as FenceState['char'], length: match[1].length };
}

function isFenceClosing(text: string, state: FenceState): boolean {
  const pattern = new RegExp(`^ {0,3}${state.char}{${state.length},}[ \\t]*$`);
  return pattern.test(text);
}

function scanFenceState(text: string, initialFence: FenceState | null): FenceState | null {
  let fence = initialFence;
  for (const line of text.split(/\r\n?|\n/)) {
    if (fence) {
      if (isFenceClosing(line, fence)) fence = null;
      continue;
    }
    fence = fenceOpening(line);
  }
  return fence;
}

function paragraphFenceLeafText(node: PMNode): string {
  if (node.type.name === 'hardBreak') return '\n';
  if (node.type.name === 'pastedTextChip') return String(node.attrs.text ?? '');
  if (node.type.name === 'composerQuote') return '\n\n';
  if (node.type.name === 'mentionChip') return '@';
  return ' ';
}

function paragraphFenceText(paragraph: PMNode, to = paragraph.content.size): string {
  return paragraph.textBetween(0, to, '\n', paragraphFenceLeafText);
}

function paragraphOffsetIsInsideFence(paragraph: PMNode, offset: number): boolean {
  return scanFenceState(paragraphFenceText(paragraph, offset), null) !== null;
}

function expandedPrefixWidth(prefix: string): number {
  let width = 0;
  for (const ch of prefix) {
    width += ch === '\t' ? 4 - (width % 4) : 1;
  }
  return width;
}

function appendListFenceLines(node: PMNode, baseIndent: string, lines: string[]): void {
  const start = node.type.name === 'orderedList' ? Number(node.attrs.start) || 1 : 1;
  node.forEach((item, _offset, index) => {
    const rawMarker =
      (typeof item.attrs.marker === 'string' && item.attrs.marker ? item.attrs.marker : null) ??
      (typeof node.attrs.marker === 'string' && node.attrs.marker ? node.attrs.marker : null);
    const rawSep =
      (typeof item.attrs.separator === 'string' && item.attrs.separator ? item.attrs.separator : null) ??
      (typeof node.attrs.separator === 'string' && node.attrs.separator ? node.attrs.separator : ' ');
    const marker =
      node.type.name === 'orderedList'
        ? `${start + index}${rawMarker ?? '.'}${rawSep}`
        : `${rawMarker ?? '-'}${rawSep}`;
    const itemIndent = `${baseIndent}${' '.repeat(expandedPrefixWidth(marker))}`;
    let firstChild = true;
    item.forEach((child) => {
      if (child.type.name === 'bulletList' || child.type.name === 'orderedList') {
        appendListFenceLines(child, itemIndent, lines);
      } else {
        const text = child.textBetween(0, child.content.size, '\n', paragraphFenceLeafText);
        text.split(/\r\n?|\n/).forEach((line, lineIndex) => {
          const prefix = firstChild && lineIndex === 0 ? `${baseIndent}${marker}` : itemIndent;
          lines.push(`${prefix}${line}`);
        });
      }
      firstChild = false;
    });
  });
}

function documentFenceStateInfoBefore(
  doc: PMNode,
  position: number,
): { fence: FenceState | null; seenNonWhitespace: boolean } {
  let fence: FenceState | null = null;
  let seenNonWhitespace = false;
  doc.forEach((node, nodeOffset) => {
    if (nodeOffset >= position) return;
    if (node.type.name === 'paragraph') {
      const rawText = paragraphFenceText(node);
      const text = seenNonWhitespace ? rawText : rawText.trimStart();
      if (text.length > 0) seenNonWhitespace = true;
      fence = scanFenceState(text, fence);
    } else if (fence) {
      if (node.type.name === 'bulletList' || node.type.name === 'orderedList') {
        const lines: string[] = [];
        appendListFenceLines(node, '', lines);
        fence = scanFenceState(lines.join('\n'), fence);
      } else {
        const text = node.textBetween(0, node.content.size, '\n', paragraphFenceLeafText);
        fence = scanFenceState(text, fence);
      }
    } else if (node.textContent.trim().length > 0) {
      seenNonWhitespace = true;
    }
  });
  return { fence, seenNonWhitespace };
}

function documentFenceStateBefore(doc: PMNode, position: number): FenceState | null {
  return documentFenceStateInfoBefore(doc, position).fence;
}

function plainListParagraphMarker(text: string): PlainListParagraphMarker | null {
  const bullet = text.match(/^([-+*•])([ \t]+)/);
  if (bullet) {
    return {
      kind: 'bullet',
      prefixLength: bullet[0].length,
      attrs: { marker: bullet[1], separator: bullet[2] },
    };
  }
  const ordered = text.match(/^([1-9]\d{0,8})([.)])([ \t]+)/);
  if (ordered) {
    return {
      kind: 'ordered',
      prefixLength: ordered[0].length,
      attrs: { start: Number(ordered[1]), marker: ordered[2], separator: ordered[3] },
    };
  }
  return null;
}

function followingHardBreakOffset(paragraph: PMNode, from: number): number | undefined {
  if (from >= paragraph.content.size) return undefined;
  let offset: number | undefined;
  paragraph.nodesBetween(from, paragraph.content.size, (node, pos) => {
    if (offset === undefined && node.type.name === 'hardBreak') offset = pos;
    return false;
  });
  return offset;
}

function hardBreakListInputRule(
  find: RegExp,
  type: NodeType,
  getAttributes: (match: RegExpMatchArray) => object = () => ({}),
): InputRule {
  return new InputRule({
    find: (text) => {
      const lineStart = text.lastIndexOf('\n');
      if (lineStart < 0) return null;
      const line = text.slice(lineStart + 1);
      const match = line.match(find);
      if (!match) return null;
      return {
        text: line,
        index: lineStart + 1,
        data: { attributes: getAttributes(match) },
      };
    },
    handler: ({ state, range, match }) => {
      const $markerStart = state.doc.resolve(range.from);
      if ($markerStart.depth !== 1 || $markerStart.parent.type.name !== 'paragraph') return null;

      const paragraph = $markerStart.parent;
      const paragraphStart = $markerStart.start();
      const markerOffset = range.from - paragraphStart;
      const hardBreak = paragraph.nodeAt(markerOffset - 1);
      if (hardBreak?.type.name !== 'hardBreak') return null;
      if (paragraphOffsetIsInsideFence(paragraph, markerOffset)) return null;
      if (documentFenceStateBefore(state.doc, $markerStart.before(1))) return null;

      const followingBreak = followingHardBreakOffset(paragraph, range.to - paragraphStart);
      const itemType = state.schema.nodes.listItem;
      if (!itemType) return null;

      const tr = state.tr;
      if (followingBreak !== undefined) {
        const nextLine = paragraphStart + followingBreak;
        tr.delete(nextLine, nextLine + 1).split(nextLine);
      }
      const breakPosition = range.from - hardBreak.nodeSize;
      tr.delete(breakPosition, range.to).split(breakPosition);
      const $item = tr.doc.resolve(breakPosition + 2);
      tr.wrap(new NodeRange($item, $item, 0), [
        { type, attrs: match.data?.attributes },
        { type: itemType },
      ]);
      tr.setSelection(TextSelection.create(tr.doc, $item.pos + 2));
    },
  });
}

function fenceAwareWrappingInputRule(
  config: Parameters<typeof wrappingInputRule>[0],
): InputRule {
  const rule = wrappingInputRule(config);
  return new InputRule({
    find: rule.find,
    handler: (props) => {
      const $markerStart = props.state.doc.resolve(props.range.from);
      if (
        $markerStart.depth === 1 &&
        documentFenceStateBefore(props.state.doc, $markerStart.before(1))
      ) {
        return null;
      }
      if ($markerStart.parent.type.name === 'paragraph') {
        const paragraphStart = $markerStart.start();
        const followingBreak = followingHardBreakOffset(
          $markerStart.parent,
          props.range.to - paragraphStart,
        );
        if (followingBreak !== undefined) {
          const position = paragraphStart + followingBreak;
          const tr = props.state.tr.delete(position, position + 1).split(position);
          if (position === props.range.to) {
            tr.setSelection(TextSelection.create(tr.doc, position));
          }
        }
      }
      return rule.handler(props);
    },
  });
}

const listItemConfig: NodeConfig = {
  name: 'listItem',
  group: 'block',
  content: 'paragraph block*',
  defining: true,
  parseHTML() {
    return [{ tag: 'li' }];
  },
  renderHTML({ HTMLAttributes }) {
    return ['li', mergeAttributes(HTMLAttributes), 0];
  },
};

export const ComposerListItem = Node.create(listItemConfig);

export const ComposerBulletList = Node.create({
  name: 'bulletList',
  group: 'block',
  content: 'listItem+',
  defining: true,
  addAttributes() {
    return {
      marker: {
        default: '-',
        parseHTML: (element) => {
          const value = element.getAttribute('data-marker');
          return value === '+' || value === '*' || value === '•' ? value : '-';
        },
        renderHTML: (attributes) =>
          attributes.marker === '-' ? {} : { 'data-marker': attributes.marker },
      },
      separator: {
        default: ' ',
        parseHTML: (element) => element.getAttribute('data-separator') || ' ',
        renderHTML: (attributes) =>
          attributes.separator === ' ' ? {} : { 'data-separator': attributes.separator },
      },
    };
  },
  parseHTML() {
    return [{ tag: 'ul' }];
  },
  renderHTML({ HTMLAttributes }) {
    return ['ul', mergeAttributes(HTMLAttributes), 0];
  },
  addInputRules() {
    return [
      fenceAwareWrappingInputRule({
        find: BULLET_MARKER_RE,
        type: this.type,
        joinPredicate: (match, before) =>
          before.attrs.marker === match[1] && before.attrs.separator === match[2],
        getAttributes: (match) => ({
          marker: match[1] as BulletMarker,
          separator: match[2],
        }),
      }),
      hardBreakListInputRule(BULLET_MARKER_RE, this.type, (match) => ({
        marker: match[1] as BulletMarker,
        separator: match[2],
      })),
    ];
  },
});

function orderedAttrs(match: RegExpMatchArray): OrderedListAttrs {
  const marker = (match[2] ?? '、') as OrderedMarker;
  return {
    start: Number(match[1] ?? 1),
    marker,
    ...(marker === '、' ? { separator: '' } : { separator: match[3] ?? ' ' }),
  };
}

function canJoinOrderedList(match: RegExpMatchArray, before: PMNode): boolean {
  const attrs = orderedAttrs(match);
  return (
    before.attrs.marker === attrs.marker &&
    (before.attrs.separator ?? (attrs.marker === '、' ? '' : ' ')) === attrs.separator &&
    before.attrs.start + before.childCount === attrs.start
  );
}

export const ComposerOrderedList = Node.create({
  name: 'orderedList',
  group: 'block',
  content: 'listItem+',
  defining: true,
  addAttributes() {
    return {
      start: {
        default: 1,
        parseHTML: (element) => {
          const value = Number(element.getAttribute('start'));
          return Number.isInteger(value) && value > 0 ? value : 1;
        },
        renderHTML: (attributes) => (attributes.start === 1 ? {} : { start: attributes.start }),
      },
      marker: {
        default: '.',
        parseHTML: (element) => {
          const value = element.getAttribute('data-marker');
          return value === ')' || value === '、' ? value : '.';
        },
        renderHTML: (attributes) =>
          attributes.marker === '.' ? {} : { 'data-marker': attributes.marker },
      },
      separator: {
        default: ' ',
        parseHTML: (element) => {
          const marker = element.getAttribute('data-marker');
          return marker === '、' ? '' : element.getAttribute('data-separator') || ' ';
        },
        renderHTML: (attributes) =>
          attributes.marker === '、' || attributes.separator === ' '
            ? {}
            : { 'data-separator': attributes.separator },
      },
    };
  },
  parseHTML() {
    return [{ tag: 'ol' }];
  },
  renderHTML({ node, HTMLAttributes }) {
    const start = Number(node.attrs.start);
    const lastItem = start + Math.max(node.childCount - 1, 0);
    const markerDigits =
      Number.isInteger(start) && start > 0 && Number.isInteger(lastItem)
        ? String(lastItem).length
        : 1;
    return [
      'ol',
      mergeAttributes(HTMLAttributes, { 'data-marker-digits': String(markerDigits) }),
      0,
    ];
  },
  addInputRules() {
    return [
      fenceAwareWrappingInputRule({
        find: ORDERED_MARKER_RE,
        type: this.type,
        joinPredicate: canJoinOrderedList,
        getAttributes: orderedAttrs,
      }),
      fenceAwareWrappingInputRule({
        find: CJK_ORDERED_MARKER_RE,
        type: this.type,
        joinPredicate: canJoinOrderedList,
        getAttributes: orderedAttrs,
      }),
      hardBreakListInputRule(ORDERED_MARKER_RE, this.type, orderedAttrs),
      hardBreakListInputRule(CJK_ORDERED_MARKER_RE, this.type, orderedAttrs),
    ];
  },
});

function selectedListItemDepth(view: EditorView): number | null {
  const { $from } = view.state.selection;
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    if ($from.node(depth).type.name === 'listItem') return depth;
  }
  return null;
}

function selectedListItemIsEmpty(view: EditorView, depth: number): boolean {
  const item = view.state.selection.$from.node(depth);
  const paragraph = item.firstChild;
  return (
    item.childCount === 1 &&
    paragraph?.type.name === 'paragraph' &&
    paragraph.content.content.every((node) => node.isText && !hasUserVisibleText(node.text))
  );
}

function liftComposerListItem(view: EditorView, itemType: NodeType): boolean {
  const { state } = view;
  const { $from, $to } = state.selection;
  let range = $from.blockRange(
    $to,
    (node) => node.childCount > 0 && node.firstChild?.type === itemType,
  );
  if (!range) return false;
  if (range.depth < 2 || $from.node(range.depth - 1).type !== itemType) {
    return liftListItem(itemType)(state, view.dispatch);
  }

  const tr = state.tr;
  const outerListDepth = range.depth - 2;
  const end = range.end;
  const endOfList = range.$to.end(range.depth);
  if (end < endOfList) {
    tr.step(
      new ReplaceAroundStep(
        end - 1,
        endOfList,
        end,
        endOfList,
        new Slice(Fragment.from(itemType.create(null, range.parent.copy())), 1, 0),
        1,
        true,
      ),
    );
    range = new NodeRange(tr.doc.resolve(range.$from.pos), tr.doc.resolve(endOfList), range.depth);
  }
  tr.lift(range, outerListDepth);
  const $after = tr.doc.resolve(tr.mapping.map(end, -1) - 1);
  if (canJoin(tr.doc, $after.pos) && $after.nodeBefore?.type === $after.nodeAfter?.type) {
    tr.join($after.pos);
  }
  view.dispatch(tr.scrollIntoView());
  return true;
}

function liftEmptyStructuredListItem(view: EditorView, itemType: NodeType): boolean {
  const { $from } = view.state.selection;
  const paragraph = $from.parent;
  if (paragraph.type.name === 'paragraph' && paragraph.content.size > 0) {
    view.dispatch(view.state.tr.delete($from.start(), $from.end()));
  }
  return liftComposerListItem(view, itemType);
}

function selectedListItemIsOnlyTaskParagraph(view: EditorView, depth: number): boolean {
  const item = view.state.selection.$from.node(depth);
  return item.childCount === 1 && item.firstChild === view.state.selection.$from.parent;
}

function selectedTaskPrefix(view: EditorView): SelectedTaskPrefix | null {
  const { $from } = view.state.selection;
  const paragraph = $from.parent;
  if (paragraph.type.name !== 'paragraph') return null;
  const text = paragraph.textBetween(0, paragraph.content.size, '\uFFFC', '\uFFFC');
  const match = text.match(/^\[[ xX]\](?:[ \t]+|$)/);
  if (!match) return null;
  return {
    bodyIsEmpty: !hasUserVisibleText(text.slice(match[0].length)),
    caretAtOrAfterPrefix: $from.parentOffset >= match[0].length,
    caretAtParagraphEnd: $from.parentOffset === paragraph.content.size,
  };
}

function backspaceAfterStructuredList(view: EditorView): boolean {
  const { state } = view;
  const { $from } = state.selection;
  if (
    !state.selection.empty ||
    $from.depth !== 1 ||
    $from.parent.type.name !== 'paragraph' ||
    $from.parent.content.size !== 0 ||
    $from.parentOffset !== 0
  ) {
    return false;
  }
  const paragraphPosition = $from.before(1);
  const previous = state.doc.resolve(paragraphPosition).nodeBefore;
  if (previous?.type.name !== 'bulletList' && previous?.type.name !== 'orderedList') return false;

  const tr = state.tr.delete(paragraphPosition, paragraphPosition + $from.parent.nodeSize);
  tr.setSelection(Selection.near(tr.doc.resolve(paragraphPosition), -1));
  view.dispatch(tr.scrollIntoView());
  return true;
}

export function handleStructuredListBreak(view: EditorView): boolean {
  const { state } = view;
  const itemType = state.schema.nodes.listItem;
  const itemDepth = selectedListItemDepth(view);
  if (!itemType || !state.selection.empty || itemDepth === null) return false;
  const taskPrefix = selectedTaskPrefix(view);
  if (
    taskPrefix?.bodyIsEmpty &&
    taskPrefix.caretAtOrAfterPrefix &&
    taskPrefix.caretAtParagraphEnd
  ) {
    if (!selectedListItemIsOnlyTaskParagraph(view, itemDepth)) return false;
    return liftEmptyStructuredListItem(view, itemType);
  }
  if (selectedListItemIsEmpty(view, itemDepth)) {
    return liftEmptyStructuredListItem(view, itemType);
  }
  const split = splitListItem(itemType)(state, view.dispatch);
  if (split && taskPrefix?.caretAtOrAfterPrefix) {
    view.dispatch(view.state.tr.insertText('[ ] ').scrollIntoView());
  }
  return split;
}

export function handleComposerListEnter(
  view: EditorView,
  event: KeyboardEvent,
  preference: ComposerSendShortcutPreference,
  multiline = false,
): boolean {
  if (
    event.key !== 'Enter' ||
    event.metaKey ||
    event.ctrlKey ||
    event.isComposing ||
    !(
      event.shiftKey ||
      event.altKey ||
      preference === 'modifier-enter' ||
      (preference === 'smart' && multiline)
    )
  ) return false;

  const { $from } = view.state.selection;
  if ($from.parent.type.spec.code) return false;
  if (
    $from.depth === 1 &&
    scanFenceState(
      $from.parent.textBetween(0, $from.parentOffset, '\n', '\n'),
      documentFenceStateBefore(view.state.doc, $from.before(1)),
    )
  ) return false;

  return handleStructuredListBreak(view) || applyListContinuation(view);
}

function listItemAncestorCount($pos: EditorState['selection']['$from']): number {
  let count = 0;
  for (let depth = $pos.depth; depth > 0; depth -= 1) {
    if ($pos.node(depth).type.name === 'listItem') count += 1;
  }
  return count;
}

export function handleComposerListTab(view: EditorView, event: KeyboardEvent): boolean {
  if (
    event.key !== 'Tab' ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey ||
    event.isComposing
  ) return false;
  const itemType = view.state.schema.nodes.listItem;
  if (!itemType || selectedListItemDepth(view) === null) return false;

  const { $from, $to } = view.state.selection;
  if (event.shiftKey) {
    const nested = listItemAncestorCount($from) > 1 && listItemAncestorCount($to) > 1;
    if (nested) liftComposerListItem(view, itemType);
  } else {
    sinkListItem(itemType)(view.state, view.dispatch);
  }
  return true;
}

export function handleStructuredListBackspace(view: EditorView): boolean {
  const { state } = view;
  if (backspaceAfterStructuredList(view)) return true;
  const itemType = state.schema.nodes.listItem;
  const { $from } = state.selection;
  const itemDepth = selectedListItemDepth(view);
  const taskPrefix = selectedTaskPrefix(view);
  const emptyItem = itemDepth !== null && selectedListItemIsEmpty(view, itemDepth);
  const emptyItemCaret =
    emptyItem &&
    ($from.parentOffset === 0 || $from.parentOffset === $from.parent.content.size);
  if (
    !itemType ||
    !state.selection.empty ||
    itemDepth === null ||
    (taskPrefix
      ? !taskPrefix.bodyIsEmpty ||
        !taskPrefix.caretAtOrAfterPrefix ||
        !taskPrefix.caretAtParagraphEnd ||
        !selectedListItemIsOnlyTaskParagraph(view, itemDepth)
      : (!emptyItemCaret && $from.parentOffset !== 0) || !emptyItem)
  ) {
    return false;
  }
  return liftEmptyStructuredListItem(view, itemType);
}

function getTrailingPlainListParagraph(view: EditorView): {
  paragraph: PMNode;
  marker: PlainListParagraphMarker;
  paragraphPosition: number;
} | null {
  const { state } = view;
  const { $from } = state.selection;
  if (
    !state.selection.empty ||
    $from.depth !== 1 ||
    $from.parent.type.name !== 'paragraph' ||
    $from.parentOffset !== $from.parent.content.size ||
    $from.after(1) !== state.doc.content.size
  ) {
    return null;
  }

  const paragraph = $from.parent;
  let hasHardBreak = false;
  paragraph.forEach((child) => {
    if (child.type.name === 'hardBreak') hasHardBreak = true;
  });
  if (hasHardBreak) return null;

  const text = paragraph.textBetween(0, paragraph.content.size, '\uFFFC', '\uFFFC');
  const marker = plainListParagraphMarker(text);
  const first = paragraph.firstChild;
  if (!marker || first?.type.name !== 'text' || (first.text?.length ?? 0) < marker.prefixLength) {
    return null;
  }
  return { paragraph, marker, paragraphPosition: $from.before(1) };
}

export function hasTrailingPlainListParagraph(view: EditorView): boolean {
  return getTrailingPlainListParagraph(view) !== null;
}

export function isTrailingEmptyTopLevelParagraph(view: EditorView): boolean {
  const { state } = view;
  const { $from } = state.selection;
  if (
    !state.selection.empty ||
    $from.depth !== 1 ||
    $from.parent.type.name !== 'paragraph' ||
    $from.parentOffset !== $from.parent.content.size ||
    $from.after(1) !== state.doc.content.size
  ) {
    return false;
  }
  return (
    $from.parent.content.size === 0 ||
    ($from.parent.childCount === 1 && $from.parent.firstChild?.type.name === 'hardBreak')
  );
}

function isClipboardList(node: PMNode | null): boolean {
  return node?.type.name === 'orderedList' || node?.type.name === 'bulletList';
}

export function topLevelClipboardContent(slice: Slice): Fragment {
  let content = slice.content;
  for (let depth = slice.openStart; depth >= 2; depth -= 2) {
    const list = content.firstChild;
    const item = list?.firstChild;
    if (!list || item?.type.name !== 'listItem' || !isClipboardList(item.firstChild)) {
      break;
    }

    let rest = content.cut(list.nodeSize);
    if (list.childCount > 1) {
      const attrs =
        list.type.name === 'orderedList'
          ? { ...list.attrs, start: Number(list.attrs.start) + 1 }
          : list.attrs;
      rest = rest.addToStart(list.type.create(attrs, list.content.cut(item.nodeSize)));
    }
    content = item.content.append(rest);
  }
  return content;
}

function hasListItemAncestor($pos: EditorState['selection']['$from']): boolean {
  for (let depth = $pos.depth; depth > 0; depth -= 1) {
    if ($pos.node(depth).type.name === 'listItem') return true;
  }
  return false;
}

export function isSelectionInListOrCodeBlock(
  view: EditorView,
  serializedPrefix?: string,
): boolean {
  const { state } = view;
  const { $from, $to } = state.selection;
  if (hasListItemAncestor($from) || hasListItemAncestor($to)) return true;
  if ($from.parent.type.spec.code || $to.parent.type.spec.code) return true;
  if ($from.depth === 1 && $from.parent.type.name === 'paragraph') {
    const before = documentFenceStateInfoBefore(state.doc, $from.before(1));
    const rawPrefix = paragraphFenceText($from.parent, $from.parentOffset);
    const prefix = before.seenNonWhitespace ? rawPrefix : rawPrefix.trimStart();
    return scanFenceState(prefix, before.fence) !== null;
  }
  if (serializedPrefix !== undefined) {
    return scanFenceState(serializedPrefix, null) !== null;
  }
  return false;
}

export function handleComposerTextPaste(
  view: EditorView,
  rawText: string,
  html: string | undefined,
  slice: Slice,
): boolean {
  const { state } = view;
  const { $from } = state.selection;
  const text = rawText.replace(/\r\n?/g, '\n');
  const inList = selectedListItemDepth(view) !== null;
  const copiedList =
    html?.includes('data-pm-slice') &&
    slice.content.childCount === 1 &&
    isClipboardList(slice.content.firstChild);
  if (inList && copiedList) return false;
  const pasteIntoTrailingEmptyLine = isTrailingEmptyTopLevelParagraph(view);
  let fragment: Fragment | null = null;
  if (pasteIntoTrailingEmptyLine || isTopLevelBlockSelection(view)) {
    if (copiedList) {
      fragment = topLevelClipboardContent(slice);
    } else {
      const normalized = plainTextToComposerDocument(text);
      if (composerDocumentContainsList(normalized)) {
        fragment = state.schema.nodeFromJSON(normalized).content;
      }
    }
  }
  if (fragment) {
    if (pasteIntoTrailingEmptyLine && $from.parent.content.size > 0) {
      fragment = fragment.addToStart(state.schema.nodes.paragraph.create());
    }
    const tr = pasteIntoTrailingEmptyLine
      ? state.tr.replaceWith($from.before(1), $from.after(1), fragment)
      : state.tr.replaceSelection(new Slice(fragment, 0, 0));
    if (pasteIntoTrailingEmptyLine) tr.setSelection(TextSelection.atEnd(tr.doc));
    view.dispatch(tr.scrollIntoView());
    return true;
  }
  if ((html || inList) && text.includes('\n')) {
    const nodes: PMNode[] = [];
    text.split('\n').forEach((line, index) => {
      if (index > 0) nodes.push(state.schema.nodes.hardBreak.create());
      if (line) nodes.push(state.schema.text(line));
    });
    view.dispatch(state.tr.replaceSelection(new Slice(Fragment.from(nodes), 0, 0)).scrollIntoView());
    return true;
  }
  if (!html) return false;
  view.dispatch(state.tr.insertText(text));
  return true;
}

export function isTopLevelBlockSelection(view: EditorView): boolean {
  const { state } = view;
  const { $from, $to } = state.selection;
  const spansTopLevelBlocks =
    !state.selection.empty &&
    $from.depth === 1 &&
    $to.depth === 1 &&
    $from.parentOffset === 0 &&
    $to.parentOffset === $to.parent.content.size
  if (spansTopLevelBlocks) return true;
  return (
    !state.selection.empty &&
    $from.depth === 0 &&
    $to.depth === 0 &&
    $from.pos === 0 &&
    $to.pos === state.doc.content.size
  );
}

export function promoteTrailingPlainListParagraph(view: EditorView): boolean {
  const trailing = getTrailingPlainListParagraph(view);
  if (!trailing) return false;
  const { state } = view;
  const { paragraph, marker, paragraphPosition } = trailing;
  if (documentFenceStateBefore(state.doc, paragraphPosition)) return false;

  const paragraphType = state.schema.nodes.paragraph;
  const itemType = state.schema.nodes.listItem;
  const listType =
    marker.kind === 'ordered' ? state.schema.nodes.orderedList : state.schema.nodes.bulletList;
  if (!paragraphType || !itemType || !listType) return false;

  const body = paragraph.content.cut(marker.prefixLength);
  const list = listType.create(
    marker.attrs,
    itemType.create(null, paragraphType.create(paragraph.attrs, body)),
  );
  const tr = state.tr.replaceWith(paragraphPosition, paragraphPosition + paragraph.nodeSize, list);
  tr.setSelection(TextSelection.atEnd(tr.doc));
  view.dispatch(tr.scrollIntoView());
  return true;
}

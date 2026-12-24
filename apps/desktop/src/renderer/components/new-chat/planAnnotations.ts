export interface PlanAnnotation {
  id: string;
  quote: string;
  comment: string;
}

export interface PlanAnnotationFeedbackLabels {
  quoteLabel: string;
  commentLabel: string;
}

export interface PlanAnnotationDraft {
  selectionDraft: { quote: string; commenting: boolean } | null;
  newComment: string;
  editingAnnotationId: string | null;
  editingComment: string;
}

export const EMPTY_PLAN_ANNOTATION_DRAFT: PlanAnnotationDraft = {
  selectionDraft: null,
  newComment: '',
  editingAnnotationId: null,
  editingComment: '',
};

const MAX_PLAN_ANNOTATION_QUOTE_LENGTH = 400;

const BLOCK_TAGS = new Set([
  'ADDRESS',
  'ARTICLE',
  'ASIDE',
  'BLOCKQUOTE',
  'DD',
  'DIV',
  'DL',
  'DT',
  'FIGCAPTION',
  'FIGURE',
  'FOOTER',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'HR',
  'LI',
  'MAIN',
  'NAV',
  'OL',
  'P',
  'PRE',
  'SECTION',
  'TABLE',
  'TBODY',
  'TD',
  'TFOOT',
  'TH',
  'THEAD',
  'TR',
  'UL',
]);

const INTERACTIVE_SELECTOR = 'button, input, select, textarea, [contenteditable="true"]';

let nextAnnotationId = 0;

export function createPlanAnnotationId(): string {
  nextAnnotationId += 1;
  return `plan-annotation-${nextAnnotationId}`;
}

export function normalizePlanAnnotationQuote(raw: string): string {
  return raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .trim()
    .replace(/\n{3,}/g, '\n\n');
}

export function truncatePlanAnnotationQuote(
  quote: string,
  maxLength = MAX_PLAN_ANNOTATION_QUOTE_LENGTH,
): string {
  const chars = Array.from(quote);
  if (chars.length <= maxLength) return quote;
  return `${chars.slice(0, maxLength).join('').trimEnd()}…`;
}

function serializeNode(node: Node): string {
  if (node.nodeType === 3) return node.nodeValue ?? '';
  if (node.nodeType !== 1) return '';
  const element = node as Element;
  if (element.tagName === 'BR') return '\n';
  const inner = Array.from(element.childNodes).map(serializeNode).join('');
  if (BLOCK_TAGS.has(element.tagName)) return `\n${inner}\n`;
  return inner;
}

export function readPlanSelectionQuote(
  selection: Selection | null,
  root: HTMLElement | null,
): string | null {
  if (!selection || !root || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  if (range.collapsed) return null;
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
  const startElement =
    range.startContainer.nodeType === 1
      ? (range.startContainer as Element)
      : range.startContainer.parentElement;
  const endElement =
    range.endContainer.nodeType === 1
      ? (range.endContainer as Element)
      : range.endContainer.parentElement;
  if (startElement?.closest(INTERACTIVE_SELECTOR) || endElement?.closest(INTERACTIVE_SELECTOR)) {
    return null;
  }
  const wrapper = document.createElement('div');
  wrapper.appendChild(range.cloneContents());
  const normalized = normalizePlanAnnotationQuote(serializeNode(wrapper));
  if (!normalized) return null;
  return truncatePlanAnnotationQuote(normalized);
}

function formatQuoteBlock(quote: string): string {
  return quote
    .split('\n')
    .map((line) => (line ? `> ${line}` : '>'))
    .join('\n');
}

export function formatPlanReviewFeedback(
  annotations: readonly PlanAnnotation[],
  overallFeedback: string,
  labels: PlanAnnotationFeedbackLabels,
): string {
  const sections: string[] = [];
  for (const annotation of annotations) {
    const comment = annotation.comment.trim();
    if (!comment) continue;
    const quote = annotation.quote.trim();
    const parts: string[] = [];
    if (quote) parts.push(`${labels.quoteLabel}\n${formatQuoteBlock(quote)}`);
    parts.push(`${labels.commentLabel}\n${comment}`);
    sections.push(parts.join('\n\n'));
  }
  const overall = overallFeedback.trim();
  if (overall) sections.push(overall);
  return sections.join('\n\n');
}

export function hasBlankPlanAnnotationEdit(
  annotations: readonly PlanAnnotation[],
  draft: PlanAnnotationDraft | undefined,
): boolean {
  if (!draft?.editingAnnotationId || draft.editingComment.trim()) return false;
  return annotations.some((annotation) => annotation.id === draft.editingAnnotationId);
}

export function resolvePlanAnnotationDrafts(
  annotations: readonly PlanAnnotation[],
  draft: PlanAnnotationDraft | undefined,
): PlanAnnotation[] {
  if (!draft) return [...annotations];
  const editingComment = draft.editingComment.trim();
  const resolved = annotations.map((annotation) =>
    annotation.id === draft.editingAnnotationId && editingComment
      ? { ...annotation, comment: editingComment }
      : annotation,
  );
  const newComment = draft.newComment.trim();
  if (!draft.selectionDraft?.commenting || !newComment) return resolved;
  return [
    ...resolved,
    { id: 'plan-annotation-draft', quote: draft.selectionDraft.quote, comment: newComment },
  ];
}

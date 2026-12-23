const BODY_SELECTOR = '[data-selection-quote-body]';
const NON_BODY_SELECTOR = '[hidden], [aria-hidden="true"], [inert], .select-none, button, script, style, template';
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function normalize(value: string) {
  return value.normalize('NFC').toLowerCase().replace(/ς/g, 'σ').replace(/\s+/g, ' ');
}

export function collectSessionHistoryMatches(message: HTMLElement, keyword: string): Range[] {
  const query = normalize(keyword).trim();
  if (!query) return [];
  const ranges: Range[] = [];
  let nodes: Text[] = [];
  const clamped: HTMLElement[] = [];

  function flush() {
    const text = nodes.map((node) => node.data).join('');
    const searchable = normalize(text);
    if (searchable.includes(query)) {
      const offsets: { start: number; end: number }[] = [];
      if (searchable !== text) {
        let space = false;
        for (const { segment, index } of graphemes.segment(text)) {
          const folded = normalize(segment);
          if (folded === ' ' && space) {
            offsets[offsets.length - 1].end = index + segment.length;
          } else {
            for (let offset = 0; offset < folded.length; offset++) {
              offsets.push({ start: index, end: index + segment.length });
            }
          }
          space = folded === ' ';
        }
      }
      let nodeIndex = 0;
      let nodeStart = 0;
      function locate(offset: number) {
        while (nodeIndex < nodes.length - 1 && nodeStart + nodes[nodeIndex].length <= offset) {
          nodeStart += nodes[nodeIndex++].length;
        }
        return { node: nodes[nodeIndex], offset: offset - nodeStart };
      }
      let previousEnd = -1;
      for (let match = searchable.indexOf(query); match !== -1; match = searchable.indexOf(query, match + query.length)) {
        const start = offsets[match]?.start ?? match;
        const end = offsets[match + query.length - 1]?.end ?? match + query.length;
        if (start < previousEnd) continue;
        previousEnd = end;
        const first = locate(start);
        const last = locate(end - 1);
        const range = message.ownerDocument.createRange();
        range.setStart(first.node, first.offset);
        range.setEnd(last.node, last.offset + 1);
        if (clamped.length) {
          const rects = Array.from(range.getClientRects());
          const bottom = Math.min(...clamped.map((element) => element.getBoundingClientRect().bottom));
          if (!rects.length || rects.some((rect) => rect.bottom > bottom + 1)) continue;
        }
        ranges.push(range);
      }
    }
    nodes = [];
  }

  function visit(element: HTMLElement) {
    if (element.matches(NON_BODY_SELECTOR)) {
      flush();
      return;
    }
    const style = getComputedStyle(element);
    if (style.display === 'none' || style.visibility !== 'visible' || style.contentVisibility === 'hidden') {
      flush();
      return;
    }
    const boundary = !['inline', 'contents'].includes(style.display) || element.tagName === 'BR';
    if (boundary) flush();
    const clamp = Number(style.webkitLineClamp) > 0;
    if (clamp) clamped.push(element);
    if (element instanceof HTMLDetailsElement && !element.open) {
      const summary = element.querySelector<HTMLElement>(':scope > summary');
      if (summary) visit(summary);
    } else {
      for (const node of element.childNodes) {
        if (node instanceof Text && node.length) nodes.push(node);
        else if (node instanceof HTMLElement) visit(node);
      }
    }
    if (boundary || clamp) flush();
    if (clamp) clamped.pop();
  }

  for (const body of message.querySelectorAll<HTMLElement>(BODY_SELECTOR)) {
    if (body.closest('[data-message-client-id]') !== message) continue;
    if (body.parentElement?.closest(BODY_SELECTOR) || body.closest(NON_BODY_SELECTOR)) continue;
    if (body.getClientRects().length === 0 && getComputedStyle(body).display !== 'contents') continue;
    visit(body);
    flush();
  }
  return ranges;
}

export function clearSessionHistoryHighlights(names: readonly [string, string]) {
  if (typeof CSS === 'undefined') return;
  CSS.highlights?.delete(names[0]);
  CSS.highlights?.delete(names[1]);
}

export function paintSessionHistoryHighlights(
  names: readonly [string, string],
  ranges: readonly Range[],
  current: number,
) {
  clearSessionHistoryHighlights(names);
  if (typeof CSS === 'undefined' || !CSS.highlights || typeof Highlight === 'undefined' || !ranges[current]) return;
  const all = new Highlight();
  for (const range of ranges) all.add(range);
  CSS.highlights.set(names[0], all);
  const active = new Highlight();
  active.add(ranges[current]);
  active.priority = 1;
  CSS.highlights.set(names[1], active);
}

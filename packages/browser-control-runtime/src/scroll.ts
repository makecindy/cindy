export type BrowserScrollDirection = 'up' | 'down' | 'left' | 'right';

export interface BrowserScrollInput {
  direction?: unknown;
  pixels?: unknown;
  deltaX?: unknown;
  deltaY?: unknown;
}

export interface BrowserScrollDelta {
  direction: BrowserScrollDirection;
  pixels: number;
  deltaX: number;
  deltaY: number;
}

export const DEFAULT_SCROLL_PIXELS = 600;
export const MAX_SCROLL_PIXELS = 20_000;

function finiteDelta(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(-MAX_SCROLL_PIXELS, Math.min(MAX_SCROLL_PIXELS, Math.round(value)))
    : 0;
}

export function resolveScrollDelta(input: BrowserScrollInput): BrowserScrollDelta {
  if (input.deltaX !== undefined || input.deltaY !== undefined) {
    const deltaX = finiteDelta(input.deltaX);
    const deltaY = finiteDelta(input.deltaY);
    const direction: BrowserScrollDirection = Math.abs(deltaX) > Math.abs(deltaY)
      ? deltaX < 0 ? 'left' : 'right'
      : deltaY < 0 ? 'up' : 'down';
    return { direction, pixels: Math.max(Math.abs(deltaX), Math.abs(deltaY)), deltaX, deltaY };
  }
  const direction: BrowserScrollDirection = input.direction === 'up' || input.direction === 'left' || input.direction === 'right'
    ? input.direction
    : 'down';
  const pixels = input.pixels === undefined ? DEFAULT_SCROLL_PIXELS : Math.abs(finiteDelta(input.pixels));
  const signed = direction === 'up' || direction === 'left' ? -pixels : pixels;
  const horizontal = direction === 'left' || direction === 'right';
  return { direction, pixels, deltaX: horizontal ? signed : 0, deltaY: horizontal ? 0 : signed };
}

export const SCROLL_IN_PAGE_FN = `function (element, selector, dx, dy) {
  var doc = document;
  var root = doc.scrollingElement || doc.documentElement;
  var start = element || null;
  if (!start && selector) {
    start = doc.querySelector(selector);
    if (!start) throw new Error("scroll selector matched no element: " + selector);
  }
  var scrollable = function (node) {
    if (node === root) {
      return (dx !== 0 && root.scrollWidth > root.clientWidth) || (dy !== 0 && root.scrollHeight > root.clientHeight);
    }
    var style = getComputedStyle(node);
    var x = dx !== 0 && /(auto|scroll|overlay)/.test(style.overflowX) && node.scrollWidth > node.clientWidth;
    var y = dy !== 0 && /(auto|scroll|overlay)/.test(style.overflowY) && node.scrollHeight > node.clientHeight;
    return x || y;
  };
  var parentOf = function (node) {
    if (node.parentElement) return node.parentElement;
    var owner = node.getRootNode ? node.getRootNode() : null;
    return owner && owner.host ? owner.host : null;
  };
  if (!start && !scrollable(root)) start = doc.elementFromPoint(innerWidth / 2, innerHeight / 2);
  var target = start;
  while (target && target !== root && !(target.nodeType === 1 && scrollable(target))) target = parentOf(target);
  if (!target) target = root;
  var beforeX = target.scrollLeft;
  var beforeY = target.scrollTop;
  target.scrollBy({ left: dx, top: dy, behavior: "instant" });
  var x = Math.round(target.scrollLeft);
  var y = Math.round(target.scrollTop);
  var maxX = Math.max(0, Math.round(target.scrollWidth - target.clientWidth));
  var maxY = Math.max(0, Math.round(target.scrollHeight - target.clientHeight));
  var style = getComputedStyle(target);
  var mode = style.writingMode;
  var vertical = mode !== "horizontal-tb";
  var inlineReversed = (style.direction === "rtl") !== (mode === "sideways-lr");
  var blockReversed = mode === "vertical-rl" || mode === "sideways-rl";
  if (target !== root && /^(inline-)?flex$/.test(style.display)) {
    if (style.flexDirection === "row-reverse") inlineReversed = !inlineReversed;
    if (style.flexDirection === "column-reverse") blockReversed = !blockReversed;
  }
  var edges = function (offset, extent, reversed) {
    var lower = reversed ? -extent : 0;
    var upper = reversed ? 0 : extent;
    return { atLower: extent === 0 || offset <= lower + 1, atUpper: extent === 0 || offset >= upper - 1 };
  };
  var horizontalEdges = edges(x, maxX, vertical ? blockReversed : inlineReversed);
  var verticalEdges = edges(y, maxY, vertical ? inlineReversed : blockReversed);
  var movedX = Math.round(target.scrollLeft - beforeX);
  var movedY = Math.round(target.scrollTop - beforeY);
  return {
    scrolled: movedX !== 0 || movedY !== 0,
    target: target === root ? "page" : "element",
    scroll: {
      x: x, y: y, maxX: maxX, maxY: maxY, movedX: movedX, movedY: movedY,
      atTop: verticalEdges.atLower, atBottom: verticalEdges.atUpper,
      atLeft: horizontalEdges.atLower, atRight: horizontalEdges.atUpper
    }
  };
}`;

export function buildScrollFnSource(options: { selector?: string; deltaX: number; deltaY: number }): string {
  const selectorLiteral = JSON.stringify(options.selector ?? null).replace(/[<>\u2028\u2029]/g,
    character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
  return `(element) => (${SCROLL_IN_PAGE_FN})(element, ${selectorLiteral}, ${finiteDelta(options.deltaX)}, ${finiteDelta(options.deltaY)})`;
}

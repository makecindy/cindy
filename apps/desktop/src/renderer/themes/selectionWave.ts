import { THEME_DECORATION_DEFAULTS, type ThemeSelectionDecoration } from '../../shared/themeDecorations';

type Box = Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>;
interface Stroke { left: number; right: number; y: number }

export function selectionStrokes(boxes: Box[], clip: Box): Stroke[] {
  const fragments = boxes.map(box => ({
    left: Math.max(clip.left, box.left), right: Math.min(clip.right, box.right),
    middle: (box.top + box.bottom) / 2, height: box.bottom - box.top, y: box.bottom - 2,
  })).filter(box => box.right > box.left && box.height > 3 && box.height < 65 && box.y >= clip.top && box.y < clip.bottom)
    .sort((a, b) => a.middle - b.middle);
  const strokes: Stroke[] = [];
  for (let first = 0; first < fragments.length;) {
    const row = fragments[first];
    let end = first + 1;
    while (end < fragments.length && fragments[end].middle - row.middle <= Math.min(row.height, fragments[end].height) / 3) end++;
    let previous: Stroke | undefined;
    for (const box of fragments.slice(first, end).sort((a, b) => a.left - b.left)) {
      if (previous && box.left <= previous.right + 4) {
        previous.right = Math.max(previous.right, box.right);
        previous.y = Math.max(previous.y, box.y);
      } else {
        previous = { left: box.left, right: box.right, y: box.y };
        strokes.push(previous);
      }
    }
    first = end;
  }
  return strokes;
}

function wave({ left, right, y }: Stroke) {
  const point = (x: number) => `${x.toFixed(1)} ${(y + 1.3 * Math.sin(x * 0.46)).toFixed(1)}`;
  let path = `M${point(left)}`;
  for (let x = Math.ceil(left / 2) * 2; x < right; x += 2) path += `L${point(x)}`;
  return path + `L${point(right)}`;
}

const namespace = 'http://www.w3.org/2000/svg';
const editable = 'input,textarea,[contenteditable]:not([contenteditable="false"])';

// A body-level path cannot follow two different clipping or stacking contexts.
// Leave the native underline in charge for mixed selections and very large trees.
export function hasMixedSelectionContext(range: Range, root: Element): boolean {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  let visited = 0;
  for (let child = walker.nextNode(); child; child = walker.nextNode()) {
    if (++visited > 256) return true;
    if (!range.intersectsNode(child)) continue;
    const style = getComputedStyle(child as Element);
    if ((style.overflowX && style.overflowX !== 'visible') ||
        (style.overflowY && style.overflowY !== 'visible') ||
        style.writingMode?.startsWith('vertical')) return true;
  }
  return false;
}

export function watchSelectionWave(selection: ThemeSelectionDecoration, color: string): () => void {
  const controller = new AbortController();
  const options = { capture: true, passive: true, signal: controller.signal };
  const forced = matchMedia('(forced-colors: active)');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const svg = document.createElementNS(namespace, 'svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;pointer-events:none';
  svg.classList.add('z-raised');
  svg.style.color = color;
  const line = document.createElementNS(namespace, 'path');
  const nib = document.createElementNS(namespace, 'path');
  const thickness = selection.thickness ?? THEME_DECORATION_DEFAULTS.selectionThickness;
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  line.setAttribute('stroke-width', String(thickness));
  nib.setAttribute('stroke-width', String(thickness * 1.5));
  nib.setAttribute('pathLength', '1');
  nib.setAttribute('stroke-dasharray', '1');
  nib.style.opacity = '0';
  svg.append(line, nib);
  let frame = 0;
  let pressure: Animation | undefined;
  let dragging = false;
  let observedRoot: Element | null = null;
  const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => queue());
  const observe = (root: Element | null) => {
    if (root === observedRoot) return;
    resize?.disconnect();
    observedRoot = root;
    for (let ancestor = root; ancestor; ancestor = ancestor.parentElement) resize?.observe(ancestor);
  };
  const clear = () => {
    observe(null);
    pressure?.cancel();
    svg.remove();
    delete document.documentElement.dataset.themeSelectionWave;
  };

  function paint() {
    frame = 0;
    const selected = document.getSelection();
    if (!selected || selected.isCollapsed || selected.rangeCount !== 1 || forced.matches || document.activeElement?.closest(editable)) return clear();
    const range = selected.getRangeAt(0);
    const node = range.commonAncestorContainer;
    const root = node instanceof Element ? node : node.parentElement;
    if (!root || root.closest(`${editable},dialog,[role="dialog"],[data-radix-popper-content-wrapper]`)) return clear();
    if (hasMixedSelectionContext(range, root)) return clear();
    const clip = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
    for (let element: Element | null = root; element && element !== document.documentElement; element = element.parentElement) {
      const style = getComputedStyle(element);
      if (style.writingMode.startsWith('vertical')) return clear();
      if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
      const box = element.getBoundingClientRect();
      if (style.overflowX !== 'visible') {
        clip.left = Math.max(clip.left, box.left);
        clip.right = Math.min(clip.right, box.right);
      }
      if (style.overflowY !== 'visible') {
        clip.top = Math.max(clip.top, box.top);
        clip.bottom = Math.min(clip.bottom, box.bottom);
      }
    }
    const rects = range.getClientRects();
    if (rects.length > 1800) return clear();
    const strokes = selectionStrokes(Array.from(rects), clip);
    if (!strokes.length) return clear();
    observe(root);
    line.setAttribute('d', strokes.map(wave).join(''));
    if (!svg.isConnected) document.body.append(svg);
    document.documentElement.dataset.themeSelectionWave = '';
    pressure?.cancel();
    if (dragging && !reduced.matches && document.documentElement.dataset.cindyReducedMotion !== 'true') {
      const backward = selected.focusNode === range.startContainer && selected.focusOffset === range.startOffset;
      const tip = backward ? strokes[0] : strokes[strokes.length - 1];
      const atLeft = backward !== (getComputedStyle(root).direction === 'rtl');
      nib.setAttribute('d', wave(atLeft ? { ...tip, right: Math.min(tip.right, tip.left + 24) } : { ...tip, left: Math.max(tip.left, tip.right - 24) }));
      pressure = nib.animate([
        { opacity: 0.72, strokeDashoffset: atLeft ? -1 : 1 },
        { opacity: 0.6, strokeDashoffset: 0, offset: 0.7 },
        { opacity: 0, strokeDashoffset: 0 },
      ], { duration: 115, easing: 'ease-out' });
    }
  }

  const queue = () => { if (!frame && (svg.isConnected || !document.getSelection()?.isCollapsed)) frame = requestAnimationFrame(paint); };
  document.addEventListener('pointerdown', e => { dragging = e.isPrimary && e.button === 0; }, options);
  const release = () => { dragging = false; };
  document.addEventListener('pointerup', release, options);
  document.addEventListener('pointercancel', release, options);
  window.addEventListener('blur', release, options);
  document.addEventListener('selectionchange', queue, options);
  document.addEventListener('scroll', queue, options);
  window.addEventListener('resize', queue, options);
  forced.addEventListener('change', queue, options);
  reduced.addEventListener('change', queue, options);
  queue();
  return () => { controller.abort(); cancelAnimationFrame(frame); clear(); };
}

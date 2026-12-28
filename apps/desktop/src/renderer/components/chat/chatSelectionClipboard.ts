import type { ClipboardEvent } from 'react';
import {
  SHARE_DEFERRED_IMAGE_SRC_ATTR,
  SHARE_PENDING_IMAGE_ATTR,
  sanitizeDeferredImageSrc,
} from '@/lib/shareConversationImage';

export const CHAT_SELECTION_EXCLUDE_SELECTOR = '.sr-only, [data-chat-video-preview], [data-chat-copy-exclude]';

export function isChatSelectionRow(style: CSSStyleDeclaration): boolean {
  return ['grid', 'inline-grid'].includes(style.display) ||
    (['flex', 'inline-flex'].includes(style.display) && !style.flexDirection.startsWith('column'));
}

export function hasChatSelectionGap(style: CSSStyleDeclaration): boolean {
  const gap = style.columnGap && style.columnGap !== 'normal'
    ? style.columnGap : style.gap.split(/\s+/).at(-1) ?? '';
  return ['grid', 'inline-grid'].includes(style.display) ||
    (isChatSelectionRow(style) && (parseFloat(gap) > 0 ||
      ['space-between', 'space-around', 'space-evenly'].includes(style.justifyContent)));
}

const EDITABLE_SELECTOR = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';
const SEMANTIC_CONTAINER_SELECTOR = 'a, strong, b, em, i, u, s, del, code, pre, p, h1, h2, h3, h4, h5, h6, blockquote, ul, ol, li, table, thead, tbody, tfoot, tr, th, td';

function isEditable(node: Node): boolean {
  const element = node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement;
  return Boolean(element?.closest(EDITABLE_SELECTOR));
}

function resolveRestorableImageSrc(element: Element): string | null {
  if (!element.matches('img')) return null;
  const deferredSrc = element.getAttribute(SHARE_DEFERRED_IMAGE_SRC_ATTR);
  if (deferredSrc !== null) {
    return sanitizeDeferredImageSrc(deferredSrc);
  }
  if (element.hasAttribute(SHARE_PENDING_IMAGE_ATTR)) {
    const currentSrc = element.getAttribute('src')?.trim() ?? '';
    return currentSrc ? currentSrc : null;
  }
  return null;
}

export function copyChatSelection(event: ClipboardEvent<HTMLElement>): void {
  if (event.defaultPrevented || !event.clipboardData) return;

  const container = event.currentTarget;
  const selection = container.ownerDocument.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return;

  const range = selection.getRangeAt(0);
  if (
    !container.contains(range.startContainer) ||
    !container.contains(range.endContainer) ||
    isEditable(event.target as Node) ||
    isEditable(range.startContainer) ||
    isEditable(range.endContainer)
  ) return;

  const text = selection.toString();
  if (!text) return;

  const doc = container.ownerDocument;
  let needsRenderedPlainText = false;
  const styles = new Map<Element, CSSStyleDeclaration>();
  const styleOf = (element: Element): CSSStyleDeclaration => {
    let style = styles.get(element);
    if (!style) {
      style = doc.defaultView!.getComputedStyle(element);
      styles.set(element, style);
    }
    return style;
  };
  const inheritedStyle = (element: Element, property: string): string => {
    for (let current: Element | null = element; current; current = current.parentElement) {
      const value = styleOf(current).getPropertyValue(property);
      if (value && value !== 'inherit' && !(property === 'user-select' && value === 'auto')) return value;
    }
    return '';
  };
  const unselectable = (element: Element): boolean => {
    if (element.matches('img[alt=""]') && element.closest('[aria-hidden="true"].select-none')) {
      needsRenderedPlainText = true;
      return true;
    }
    if (inheritedStyle(element, 'user-select') !== 'none') return false;
    if (element.closest('[data-chat-copy-content], [data-inline-reference-chip]:not(.select-none), [data-chat-mermaid], [data-chat-image-preview], img')) {
      needsRenderedPlainText = true;
      return false;
    }
    return true;
  };
  const whitespaceOf = (element: Element): string => inheritedStyle(element, 'white-space');
  const preservesWhitespace = (value: string): boolean => /^(pre|pre-wrap|pre-line|break-spaces)$/.test(value);
  const sourceByCopy = new WeakMap<Element, Element>();
  const preserveOrderedStart = (source: Element, copy: Element): void => {
    if (!source.matches('ol')) return;
    const first = [...copy.children].find(child => child.matches('li'));
    const original = first && sourceByCopy.get(first);
    if (!original) return;
    const list = source as HTMLOListElement;
    const items = [...list.children].filter(child => child.matches('li')) as HTMLLIElement[];
    let ordinal = list.hasAttribute('start') ? list.start : list.reversed ? items.length : 1;
    for (const item of items) {
      if (/^[+-]?\d+$/.test(item.getAttribute('value')?.trim() ?? '')) ordinal = item.value;
      if (item === original) {
        (copy as HTMLOListElement).start = ordinal;
        return;
      }
      ordinal += list.reversed ? -1 : 1;
    }
  };
  const shell = (element: Element): Element => {
    const copy = element.cloneNode(false) as Element;
    sourceByCopy.set(copy, element);
    for (const attribute of ['style', 'class', 'bgcolor', 'color']) copy.removeAttribute(attribute);
    if (element.matches('[role="button"], [data-inline-reference-chip]') && !element.matches('a[href]')) {
      for (const attribute of ['role', 'tabindex', 'aria-label', 'aria-expanded', 'aria-controls', 'aria-haspopup', 'data-split-pane-route-action']) copy.removeAttribute(attribute);
    }
    const whitespace = whitespaceOf(element);
    if (preservesWhitespace(whitespace)) copy.setAttribute('style', `white-space: ${whitespace};`);
    const decoration = (element as HTMLElement).style.textDecorationLine;
    if (decoration) (copy as HTMLElement).style.textDecorationLine = decoration;
    if (element.matches('img')) {
      copy.removeAttribute(SHARE_PENDING_IMAGE_ATTR);
      copy.removeAttribute(SHARE_DEFERRED_IMAGE_SRC_ATTR);
      const deferredSrc = element.getAttribute(SHARE_DEFERRED_IMAGE_SRC_ATTR);
      if (deferredSrc !== null) {
        const safeSrc = sanitizeDeferredImageSrc(deferredSrc);
        if (safeSrc) copy.setAttribute('src', safeSrc);
      }
    }
    if (element.matches('img:not([data-gallery-src]):not([data-chat-audio-cover])') &&
        !element.closest('[data-chat-image-preview]')) {
      const image = element as HTMLImageElement;
      const target = copy as HTMLImageElement;
      const computed = styleOf(element);
      for (const property of ['width', 'height', 'max-width', 'max-height', 'aspect-ratio', 'object-fit']) {
        const value = image.style.getPropertyValue(property) || computed.getPropertyValue(property);
        if (value && value !== 'none' && value !== 'auto') target.style.setProperty(property, value);
      }
      if (!target.style.maxWidth) target.style.maxWidth = '100%';
      if (target.style.aspectRatio && !image.style.height) target.style.height = 'auto';
      target.removeAttribute('role');
      target.removeAttribute('tabindex');
    }
    if (element.matches('[data-chat-image-preview] img, img[data-gallery-src]')) {
      for (const property of ['width', 'height', 'max-width', 'max-height', 'object-fit', 'object-position']) {
        const value = (element as HTMLImageElement).style.getPropertyValue(property);
        if (value) (copy as HTMLImageElement).style.setProperty(property, value);
      }
      const fit = styleOf(element).objectFit;
      if (fit) (copy as HTMLImageElement).style.objectFit = fit;
      const image = element as HTMLImageElement;
      const parent = image.parentElement as HTMLElement | null;
      const width = parent?.style.width;
      const ratio = parent?.style.aspectRatio;
      if (image.style.width === '100%' && image.style.height === '100%' &&
          width && ratio && /^\d+(?:\.\d+)?px$/.test(width) && /^1(?:\s*\/\s*1)?$/.test(ratio)) {
        const target = copy as HTMLImageElement;
        target.style.width = width;
        target.style.maxWidth = '100%';
        target.style.height = 'auto';
        target.style.maxHeight = width;
        target.style.aspectRatio = ratio;
      }
      copy.removeAttribute('role');
      copy.removeAttribute('tabindex');
    }
    if (element.matches('[data-chat-image-preview] img, img[data-gallery-src]')) {
      const media = element.closest<HTMLElement>('.rich-answer-media');
      const geometry = [['width', '--rich-width'], ['height', '--rich-height'],
        ['max-width', '--rich-maxWidth'],
        ['min-height', '--rich-minHeight'], ['max-height', '--rich-maxHeight']] as const;
      if (media && geometry.some(([, token]) => media.style.getPropertyValue(token))) {
        const target = copy as HTMLImageElement;
        target.style.maxWidth = '100%';
        target.style.height = 'auto';
        for (const [property, token] of geometry) {
          const value = media.style.getPropertyValue(token);
          if (value) target.style.setProperty(property, property === 'max-width' ? `min(100%, ${value})` : value);
        }
      }
    }
    if (element.closest('.katex-html')) {
      const computed = styleOf(element);
      for (const property of ['display', 'position', 'top', 'right', 'bottom', 'left',
        'width', 'height', 'min-width', 'max-width', 'min-height', 'max-height',
        'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
        'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
        'vertical-align', 'line-height', 'font-size', 'font-style', 'font-weight',
        'letter-spacing', 'text-align', 'white-space', 'transform',
        'border-top-style', 'border-top-width', 'border-right-style', 'border-right-width',
        'border-bottom-style', 'border-bottom-width', 'border-left-style', 'border-left-width',
        'border-collapse', 'border-spacing']) {
        const value = (element as HTMLElement).style.getPropertyValue(property) || computed.getPropertyValue(property);
        if (value) (copy as HTMLElement).style.setProperty(property, value);
      }
      if (element.localName === 'svg') (copy as SVGElement).style.fill = 'currentColor';
      if (/^KaTeX_/i.test(computed.fontFamily)) (copy as HTMLElement).style.fontFamily = computed.fontFamily;
    }
    if (element.matches('img[data-chat-audio-cover]')) {
      for (const property of ['width', 'height']) {
        const value = (element.parentElement as HTMLElement | null)?.style.getPropertyValue(property);
        if (value) (copy as HTMLImageElement).style.setProperty(property, value);
      }
      const fit = styleOf(element).objectFit;
      if (fit) (copy as HTMLImageElement).style.objectFit = fit;
    }
    return copy;
  };
  const preserveTextBoundaries = (source: Element, copy: Element | DocumentFragment): void => {
    if (!copy.textContent?.trim() || source.closest('.katex-html')) return;
    const style = styleOf(source);
    if (hasChatSelectionGap(style)) {
      let previous: Node | undefined;
      for (const child of [...copy.childNodes]) {
        if (previous && !/\s$/.test(previous.textContent ?? '') && !/^\s/.test(child.textContent ?? '')) {
          copy.insertBefore(doc.createTextNode(' '), child);
          needsRenderedPlainText = true;
        }
        previous = child;
      }
    }
    const parentStyle = source.parentElement && styleOf(source.parentElement);
    const rowItem = style.display === 'block' && parentStyle && isChatSelectionRow(parentStyle);
    if (source.matches('span, label') && !rowItem && ['block', 'flex', 'grid'].includes(style.display)) {
      copy.prepend(doc.createElement('br'), doc.createTextNode('\n'));
      copy.append(doc.createElement('br'), doc.createTextNode('\n'));
      needsRenderedPlainText = true;
    }
  };
  const cloneSelected = (node: Node): Node | null => {
    if (!range.intersectsNode(node)) return null;
    const sourceElement = node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement;
    if (sourceElement?.closest(CHAT_SELECTION_EXCLUDE_SELECTOR)) {
      needsRenderedPlainText = true;
      return null;
    }
    const parent = node.parentElement;
    if (parent?.matches('details:not([open])') &&
        node !== [...parent.children].find(child => child.matches('summary'))) {
      needsRenderedPlainText = true;
      return null;
    }
    if (node.nodeType === Node.TEXT_NODE) {
      const parent = node.parentElement!;
      if (['hidden', 'collapse'].includes(inheritedStyle(parent, 'visibility')) || unselectable(parent)) return null;
      const start = node === range.startContainer ? range.startOffset : 0;
      const end = node === range.endContainer ? range.endOffset : node.textContent!.length;
      return doc.createTextNode(node.textContent!.slice(start, end));
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return null;
    const element = node as Element;
    const restoredImageSrc = resolveRestorableImageSrc(element);
    if (styleOf(element).contentVisibility === 'hidden') return null;
    if (styleOf(element).display === 'none' && !restoredImageSrc) return null;
    if (element.matches('img') && element.hasAttribute(SHARE_DEFERRED_IMAGE_SRC_ATTR) && !restoredImageSrc) return null;
    if (styleOf(element).opacity === '0') {
      needsRenderedPlainText = true;
      return null;
    }
    if (element.matches('[data-chat-rich-bar]') &&
        !['hidden', 'collapse'].includes(inheritedStyle(element, 'visibility')) &&
        !unselectable(element)) {
      const bar = element.firstElementChild as HTMLElement | null;
      if (!bar) return null;
      const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('data-chat-rich-bar', '');
      svg.setAttribute('width', '100%');
      svg.setAttribute('height', styleOf(element).height || '8px');
      const rect = doc.createElementNS(svg.namespaceURI, 'rect');
      rect.setAttribute('x', bar.style.marginLeft);
      rect.setAttribute('width', bar.style.width);
      rect.setAttribute('height', '100%');
      rect.setAttribute('rx', styleOf(element).borderRadius || '0');
      const paint = bar.style.backgroundColor;
      const neutral = !paint || /^(?:currentcolor|var\(--(?:text-(?:primary|secondary|tertiary)|border-default)\))$/i.test(paint);
      rect.setAttribute('fill', neutral ? 'currentColor'
        : paint.startsWith('var(') ? styleOf(bar).backgroundColor : paint);
      svg.appendChild(rect);
      return svg;
    }
    if (element.matches('svg') && element.closest('[data-inline-reference-chip] [aria-hidden="true"]')) return null;
    if (element.matches('[data-chat-mermaid] > svg, svg[data-chat-rich-svg]') && range.comparePoint(element, 0) === 0 &&
        range.comparePoint(element, element.childNodes.length) === 0 &&
        !['hidden', 'collapse'].includes(inheritedStyle(element, 'visibility')) &&
        !unselectable(element)) {
      const copy = element.cloneNode(true) as SVGElement;
      const originals = [element, ...element.querySelectorAll('*')];
      const copies = [copy, ...copy.querySelectorAll('*')];
      if (element.hasAttribute('data-chat-rich-svg')) {
        const chart = element.getAttribute('data-chat-rich-svg') === 'chart';
        originals.forEach((original, index) => {
          const target = copies[index] as SVGElement;
          for (const attribute of ['style', 'class', 'color', 'bgcolor']) target.removeAttribute(attribute);
          const authored = (original as SVGElement).style;
          const ink = authored.getPropertyValue('color');
          if (ink && !/^(?:currentcolor|var\(--(?:text-(?:primary|secondary|tertiary)|border-default)\))$/i.test(ink)) {
            target.style.color = ink.startsWith('var(') ? styleOf(original).color : ink;
          }
          for (const property of ['fill', 'stroke']) {
            const paint = authored.getPropertyValue(property);
            if (!paint) continue;
            const neutral = /^(?:currentcolor|var\(--(?:text-(?:primary|secondary|tertiary)|border-default)\))$/i.test(paint);
            target.style.setProperty(property, neutral ? 'currentColor'
              : paint.startsWith('var(') ? styleOf(original).getPropertyValue(property) : paint);
          }
          if (chart && original.localName === 'line') target.style.stroke = 'currentColor';
          if (chart && original.localName === 'text') target.style.fontSize = styleOf(original).fontSize;
          for (const property of ['width', 'height', 'max-width', 'max-height',
            'font-size', 'font-family', 'font-weight', 'font-style', 'letter-spacing']) {
            const value = authored.getPropertyValue(property);
            if (value) target.style.setProperty(property, value);
          }
        });
        if (chart) {
          copy.style.width ||= '100%';
          copy.style.maxWidth ||= '100%';
        }
        copy.style.fill ||= 'currentColor';
        return copy;
      }
      for (const property of ['max-width', 'max-height']) {
        const value = styleOf(element).getPropertyValue(property);
        if (value && value !== 'none') {
          copy.style.setProperty(property, value);
          copy.style.width = 'auto';
          copy.style.height = 'auto';
        }
      }
      const presentation = ['fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width',
        'stroke-opacity', 'stroke-dasharray', 'stroke-dashoffset', 'stroke-linecap',
        'stroke-linejoin', 'stroke-miterlimit', 'opacity', 'color', 'font-family',
        'font-size', 'font-weight', 'font-style', 'text-anchor', 'dominant-baseline',
        'marker-start', 'marker-mid', 'marker-end', 'visibility', 'white-space'];
      originals.forEach((original, index) => {
        const target = copies[index] as SVGElement | HTMLElement;
        for (const property of presentation) {
          const value = styleOf(original).getPropertyValue(property);
          if (value) target.style.setProperty(property, value.replaceAll(`${doc.URL.split('#')[0]}#`, '#'));
        }
      });
      return copy;
    }
    if (element.matches('.katex')) {
      const math = element.querySelector('.katex-mathml > math');
      const visual = element.querySelector('.katex-html');
      let fullVisual = Boolean(visual && range.comparePoint(visual, 0) === 0 &&
        range.comparePoint(visual, visual.childNodes.length) === 0);
      if (visual && !fullVisual) {
        const walker = doc.createTreeWalker(visual, NodeFilter.SHOW_TEXT);
        const leaves: Node[] = [];
        while (walker.nextNode()) {
          if (walker.currentNode.textContent?.replace(/[\s\u200b]/g, '')) leaves.push(walker.currentNode);
        }
        const drawings = [...visual.querySelectorAll('svg')];
        fullVisual = leaves.length > 0 && leaves.every(leaf =>
          range.comparePoint(leaf, 0) === 0 && range.comparePoint(leaf, leaf.textContent!.length) === 0) &&
          drawings.every(drawing => range.comparePoint(drawing, 0) === 0 &&
            range.comparePoint(drawing, drawing.childNodes.length) === 0);
      }
      if (math && fullVisual) {
        const copy = math.cloneNode(true) as Element;
        for (const part of [copy, ...copy.querySelectorAll('*')]) {
          for (const attribute of ['style', 'class', 'bgcolor', 'color']) part.removeAttribute(attribute);
        }
        needsRenderedPlainText = true;
        return copy;
      }
      if (math && visual) {
        needsRenderedPlainText = true;
        const copy = cloneSelected(visual) as Element | null;
        copy?.removeAttribute('aria-hidden');
        return copy;
      }
    }
    if (element.matches('li.task-list-item > input[type="checkbox"][disabled]')) {
      if (['hidden', 'collapse'].includes(inheritedStyle(element, 'visibility')) ||
          unselectable(element)) return null;
      needsRenderedPlainText = true;
      return doc.createTextNode((element as HTMLInputElement).checked ? '☑' : '☐');
    }
    if (element.matches('input, textarea, select')) {
      needsRenderedPlainText = true;
      return null;
    }
    if (element.matches('button, [data-chat-mermaid]')) {
      const children = doc.createDocumentFragment();
      for (const child of element.childNodes) {
        const selected = cloneSelected(child);
        if (selected) children.appendChild(selected);
      }
      preserveTextBoundaries(element, children);
      return children.hasChildNodes() ? children : null;
    }
    const copy = shell(element);
    for (const child of element.childNodes) {
      const selected = cloneSelected(child);
      if (selected) copy.appendChild(selected);
    }
    preserveOrderedStart(element, copy);
    preserveTextBoundaries(element, copy);
    const preservesEmpty = Boolean(element.closest('.katex-html')) || element.matches('br, img, hr, th, td') ||
      element.namespaceURI === 'http://www.w3.org/2000/svg' ||
      (!element.hasChildNodes() && element.matches(SEMANTIC_CONTAINER_SELECTOR));
    if (!copy.hasChildNodes() && !preservesEmpty) return null;
    if (!copy.hasChildNodes() && (['hidden', 'collapse'].includes(inheritedStyle(element, 'visibility')) ||
        unselectable(element))) return null;
    return copy;
  };

  const content = doc.createElement('div');
  let fragment: Node = doc.createDocumentFragment();
  const originalCommon = range.commonAncestorContainer;
  const commonElement = originalCommon.nodeType === Node.ELEMENT_NODE
    ? originalCommon as Element : originalCommon.parentElement;
  const equation = commonElement?.closest('.katex');
  const common = equation && container.contains(equation) ? equation : originalCommon;
  const commonIsAtomic = common.nodeType === Node.ELEMENT_NODE && (common as Element).matches('.katex, svg');
  for (const node of common.nodeType === Node.TEXT_NODE || commonIsAtomic ? [common] : common.childNodes) {
    const selected = cloneSelected(node);
    if (selected) fragment.appendChild(selected);
  }
  const commonBoundariesApplied = common.nodeType === Node.ELEMENT_NODE && !commonIsAtomic;
  if (commonBoundariesApplied) preserveTextBoundaries(common as Element, fragment as DocumentFragment);
  let ancestor = range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
    ? range.commonAncestorContainer as Element
    : range.commonAncestorContainer.parentElement;
  if (commonIsAtomic) ancestor = common.parentElement;
  while (ancestor && ancestor !== container) {
    if (ancestor.matches(SEMANTIC_CONTAINER_SELECTOR) || preservesWhitespace(whitespaceOf(ancestor))) {
      const wrapper = shell(ancestor);
      wrapper.appendChild(fragment);
      preserveOrderedStart(ancestor, wrapper);
      if (!commonBoundariesApplied || ancestor !== common) preserveTextBoundaries(ancestor, wrapper);
      fragment = wrapper;
    }
    ancestor = ancestor.parentElement;
  }
  content.append(fragment);

  let plainText = text;
  if (needsRenderedPlainText) {
    const staging = doc.createElement('div');
    staging.setAttribute('aria-hidden', 'true');
    staging.style.cssText = 'position:fixed;left:-100000px;top:0;';
    staging.appendChild(content);
    try {
      doc.body.appendChild(staging);
      plainText = content.innerText ?? content.textContent ?? '';
    } finally {
      staging.remove();
    }
  }
  event.clipboardData.setData('text/plain', plainText);
  event.clipboardData.setData('text/html', content.innerHTML);
  event.preventDefault();
}

import { readMailCard } from '@cindy/maker-shared/ghost-card-form';

/** Native mail fields are rendered by the parent. Their hidden serialized copy
 * must not navigate the footer iframe on every keystroke, including conflicts. */
export function mailCardFooterHtml(html: string): string {
  if (!readMailCard(html)) return html;
  const fragment = document.createElement('template');
  fragment.innerHTML = html;
  fragment.content.querySelectorAll('[data-cindy-mail], [data-ghost-form]').forEach(node => node.remove());
  return fragment.innerHTML;
}

/** Attributes whose change alters host bridge listeners or managed slot identity. */
const REPLACE_ON_ATTR_CHANGE = [
  'data-ghost-action',
  'data-ghost-submit',
  'data-ghost-link',
  'data-ghost-session-link',
  'data-ghost-task-archive',
  'data-ghost-copy-link',
  'data-ghost-audio',
  'data-ghost-audio-duration',
  'data-ghost-icon',
  'data-ghost-pr-status',
  'data-ghost-pr-open-only',
  'data-ghost-pr-merge-ready',
  'data-ghost-live',
  'src',
  'data-ghost-model',
] as const;

const HOST_VISIBILITY_ATTRS = [
  'data-ghost-pr-open-only',
  'data-ghost-pr-merge-ready',
  'data-ghost-task-archive',
  'data-ghost-copy-link',
] as const;

function shouldReplaceElement(oldEl: Element, nextEl: Element): boolean {
  if (oldEl.hasAttribute('data-xdt-pr-tile')) return true;
  for (const attr of REPLACE_ON_ATTR_CHANGE) {
    if (oldEl.getAttribute(attr) !== nextEl.getAttribute(attr)) return true;
  }
  const sourceStyle = oldEl.getAttribute('data-xdt-source-style');
  if (sourceStyle !== null && HOST_VISIBILITY_ATTRS.some(attr => oldEl.hasAttribute(attr))) {
    if (sourceStyle !== (nextEl.getAttribute('style') ?? '')) return true;
  }
  if (oldEl.tagName === 'DIV' && oldEl.hasAttribute('data-ghost-pr-status')) {
    const prevSource = oldEl.getAttribute('data-xdt-pr-slot-source');
    if (prevSource !== null && prevSource !== nextEl.innerHTML) return true;
  }
  return false;
}

/**
 * Reconcile a loaded sandboxed card document in place without navigating its
 * iframe browsing context. Matching interactive nodes stay mounted, host-owned
 * markers (`data-xdt-*`) and managed subtrees (filled icons, live PR status,
 * mounted audio scrubbers, host-injected styles) are preserved, and stale
 * transient attributes (such as non-mail click locks) are cleared immediately.
 */
export function updateGhostCardDocument(
  doc: Document,
  srcDoc: string,
  options?: { preserveSubmitLock?: boolean },
): void {
  const preserveSubmitLock = options?.preserveSubmitLock === true;
  const next = new DOMParser().parseFromString(srcDoc, 'text/html');
  const preservedHeadStyles = Array.from(doc.head.querySelectorAll('style[data-xdt-host-style]'));
  for (const styleEl of preservedHeadStyles) styleEl.remove();

  const update = (target: Node, source: Node): void => {
    if (target.nodeType === 3) {
      if (target.nodeValue !== source.nodeValue) target.nodeValue = source.nodeValue;
      return;
    }
    if (target.nodeType === 1) {
      const element = target as HTMLElement;
      const srcEl = source as Element;
      const keepSubmitLock =
        preserveSubmitLock &&
        element.hasAttribute('data-ghost-submit') &&
        element.getAttribute('aria-disabled') === 'true';

      for (const attr of Array.from(element.attributes)) {
        if (attr.name.startsWith('data-xdt-')) continue;
        if (keepSubmitLock && attr.name === 'aria-disabled') continue;
        if (!srcEl.hasAttribute(attr.name)) element.removeAttribute(attr.name);
      }
      for (const attr of Array.from(srcEl.attributes)) {
        if (element.getAttribute(attr.name) !== attr.value) {
          element.setAttribute(attr.name, attr.value);
          if (attr.name === 'style' && element.hasAttribute('data-ghost-copy-link')) {
            delete element.dataset.xdtCopyRevealed;
          }
        }
      }
      if (keepSubmitLock) {
        element.style.opacity = '0.5';
        element.style.pointerEvents = 'none';
      }
      if (element.hasAttribute('data-ghost-icon') && element.dataset.xdtIconFilled === element.getAttribute('data-ghost-icon')) {
        return;
      }
      if (element.hasAttribute('data-ghost-audio') && element.dataset.xdtAudioBridged === '1') {
        return;
      }
      if (element.tagName === 'DIV' && element.hasAttribute('data-ghost-pr-status') &&
        element.dataset.xdtPrSlotSource !== undefined && element.dataset.xdtPrSlotSource === srcEl.innerHTML) {
        return;
      }
      for (const child of Array.from(element.children)) {
        if (child.hasAttribute('data-x-auto-archive-hint')) child.remove();
      }
    }
    const children = Array.from(source.childNodes);
    children.forEach((child, index) => {
      const old = target.childNodes[index];
      if (!old) {
        target.appendChild(doc.importNode(child, true));
      } else if (
        old.nodeType !== child.nodeType ||
        old.nodeName !== child.nodeName ||
        (old.nodeType === 1 && shouldReplaceElement(old as Element, child as Element))
      ) {
        target.replaceChild(doc.importNode(child, true), old);
      } else {
        update(old, child);
      }
    });
    while (target.childNodes.length > children.length) target.lastChild!.remove();
  };

  update(doc.head, next.head);
  for (const styleEl of preservedHeadStyles) doc.head.appendChild(styleEl);
  update(doc.body, next.body);
}

/** Update the host-authored mail footer without navigating its browsing context.
 * Matching action nodes stay in place so a save between pointerdown and click
 * cannot discard the user's send gesture. */
export function updateMailCardDocument(doc: Document, srcDoc: string): void {
  updateGhostCardDocument(doc, srcDoc, { preserveSubmitLock: true });
}

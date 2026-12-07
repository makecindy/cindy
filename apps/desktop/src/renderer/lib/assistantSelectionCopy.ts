import type { ClipboardEvent } from 'react';

const MEDIA_SELECTOR = 'img, video, audio, canvas, iframe, object, embed';

function selectionWithoutListWrapper(
  selection: Selection,
  container: HTMLElement,
): { text: string; html: string } | null {
  if (selection.rangeCount !== 1 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  const startNode = range.startContainer;
  const startElement =
    startNode.nodeType === Node.ELEMENT_NODE ? (startNode as Element) : startNode.parentElement;
  const item = startElement?.closest('li');
  if (
    !item ||
    !['OL', 'UL'].includes(item.parentElement?.tagName ?? '') ||
    item.querySelector('li')
  ) {
    return null;
  }
  if (!item.contains(range.endContainer)) return null;
  if (!container.contains(item)) return null;
  const fragment = range.cloneContents();
  fragment.querySelectorAll('[data-fixed-menu-anchor]').forEach((el) => el.remove());
  if (fragment.querySelector(MEDIA_SELECTOR)) return null;
  const text = selection.toString();
  if (!text.trim()) return null;
  let html: Node = fragment;
  const common = range.commonAncestorContainer;
  for (
    let el = common.nodeType === Node.ELEMENT_NODE ? (common as Element) : common.parentElement;
    el && el !== item;
    el = el.parentElement
  ) {
    const shell = el.cloneNode(false);
    shell.appendChild(html);
    html = shell;
  }
  const holder = document.createElement('div');
  holder.appendChild(html);
  return { text, html: holder.innerHTML };
}

export function handleAssistantCopy(event: ClipboardEvent<HTMLElement>): void {
  const selection = window.getSelection();
  const picked = selection ? selectionWithoutListWrapper(selection, event.currentTarget) : null;
  if (!picked) return;
  event.clipboardData?.setData('text/plain', picked.text);
  event.clipboardData?.setData('text/html', picked.html);
  event.preventDefault();
}

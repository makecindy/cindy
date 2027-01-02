import type { ClipboardEvent } from 'react';
import { copyChatSelection } from '@/components/chat/chatSelectionClipboard';

const MEDIA_SELECTOR = 'img, video, audio, canvas, iframe, object, embed';

function singleListItem(
  selection: Selection,
  container: HTMLElement,
): HTMLElement | null {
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
  if (fragment.querySelector(MEDIA_SELECTOR)) return null;
  return selection.toString().trim() ? item : null;
}

export function handleAssistantCopy(event: ClipboardEvent<HTMLElement>): void {
  const selection = window.getSelection();
  const item = selection ? singleListItem(selection, event.currentTarget) : null;
  if (!item) return;
  copyChatSelection(event, { stopBefore: item });
}

import { isUpwardWheelIntent, shouldUnpinOnUpIntent } from '../../components/chat/autoFollowIntent';
import { useCallback, useEffect, useRef, type RefObject, type MutableRefObject, type MouseEvent, type PointerEvent, type WheelEvent, type KeyboardEvent, type UIEvent } from 'react';

export function useProcessDisclosureScroll(
  scrollRef: RefObject<HTMLDivElement | null>,
  contentRef: RefObject<HTMLDivElement | null>,
  stickToBottom: MutableRefObject<boolean>,
  bottomThreshold: number,
) {
  const inspecting = useRef(false);
  const previousTop = useRef(0);
  const previousSize = useRef({ height: 0, viewport: 0 });
  const draggingScrollbar = useRef<{ following: boolean; top: number; movedUp: boolean; pointerId: number } | null>(null);
  const resumeFollow = useCallback(() => {
    inspecting.current = false;
    if (contentRef.current) contentRef.current.style.minHeight = '';
    stickToBottom.current = true;
  }, [contentRef, stickToBottom]);
  const finishPointerPause = useCallback((pointerId: number) => {
    const gesture = draggingScrollbar.current;
    if (!gesture || gesture.pointerId !== pointerId) return;
    draggingScrollbar.current = null;
    const element = scrollRef.current;
    if (!element || !gesture.following || gesture.movedUp || inspecting.current || element.scrollTop < gesture.top) return;
    stickToBottom.current = true;
    element.scrollTop = element.scrollHeight;
  }, [scrollRef, stickToBottom]);
  useEffect(() => {
    const finish = (event: globalThis.PointerEvent) => finishPointerPause(event.pointerId);
    window.addEventListener('pointerup', finish, true);
    window.addEventListener('pointercancel', finish, true);
    return () => {
      window.removeEventListener('pointerup', finish, true);
      window.removeEventListener('pointercancel', finish, true);
      draggingScrollbar.current = null;
    };
  }, [finishPointerPause]);
  const atBottom = (element: HTMLDivElement) => element.scrollHeight - element.scrollTop - element.clientHeight < bottomThreshold;
  const rememberPosition = useCallback((element: HTMLDivElement) => {
    previousTop.current = element.scrollTop;
    previousSize.current = { height: element.scrollHeight, viewport: element.clientHeight };
  }, []);
  const pinToBottom = useCallback((element: HTMLDivElement) => {
    element.scrollTop = element.scrollHeight;
    rememberPosition(element);
  }, [rememberPosition]);
  const handleUpIntent = (element: HTMLDivElement) => {
    if (shouldUnpinOnUpIntent(element)) stickToBottom.current = false;
    else if (stickToBottom.current) rememberPosition(element);
  };
  const viewportContentHeight = (element: HTMLDivElement, content: HTMLDivElement) => {
    const outsideContent = element.scrollHeight - content.getBoundingClientRect().height;
    return Math.max(0, element.scrollTop + element.clientHeight - outsideContent);
  };
  return {
    inspecting,
    resumeFollow,
    pinToBottom,
    onPointerDown(event: PointerEvent<HTMLDivElement>) {
      draggingScrollbar.current = event.target === event.currentTarget
        ? { following: stickToBottom.current, top: event.currentTarget.scrollTop, movedUp: false, pointerId: event.pointerId } : null;
      if (draggingScrollbar.current) {
        rememberPosition(event.currentTarget);
        stickToBottom.current = false;
      }
    },
    onPointerUp(event: PointerEvent<HTMLDivElement>) {
      finishPointerPause(event.pointerId);
    },
    onClickCapture(event: MouseEvent<HTMLDivElement>) {
      if (!(event.target instanceof Element) || !event.target.closest('button[data-scroll-disclosure-header]')) return;
      const content = contentRef.current;
      if (!content || !content.contains(event.target)) return;
      rememberPosition(event.currentTarget);
      inspecting.current = true;
      stickToBottom.current = false;
      content.style.minHeight = `${viewportContentHeight(event.currentTarget, content)}px`;
    },
    onWheel(event: WheelEvent<HTMLDivElement>) {
      if (event.ctrlKey || event.metaKey) return;
      if (event.defaultPrevented || !(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
      if (isUpwardWheelIntent(event)) handleUpIntent(event.currentTarget);
      if (inspecting.current && event.deltaY > 0 && Math.abs(event.deltaY) >= Math.abs(event.deltaX) && atBottom(event.currentTarget)) {
        resumeFollow();
        event.currentTarget.scrollTop = event.currentTarget.scrollHeight;
        return true;
      }
    },
    onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
      if (event.defaultPrevented || !(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
      if (event.target instanceof Element && event.target.closest('input, textarea, [contenteditable="true"]')) return;
      if (['ArrowUp', 'PageUp', 'Home'].includes(event.key) || (event.key === ' ' && event.shiftKey)) {
        handleUpIntent(event.currentTarget);
      }
      if (event.key === 'End' && inspecting.current) {
        resumeFollow();
        event.currentTarget.scrollTop = event.currentTarget.scrollHeight;
        return true;
      }
    },
    onScroll(event: UIEvent<HTMLDivElement>) {
      const element = scrollRef.current;
      if (!element || element !== event.currentTarget) return false;
      const movedUp = element.scrollTop < previousTop.current
        && (draggingScrollbar.current !== null || (element.scrollHeight === previousSize.current.height
          && element.clientHeight === previousSize.current.viewport));
      if (draggingScrollbar.current && movedUp) draggingScrollbar.current.movedUp = true;
      const keepFollowing = stickToBottom.current && previousSize.current.height > 0 && !movedUp;
      if (keepFollowing && !inspecting.current && previousSize.current.height <= previousSize.current.viewport
        && element.scrollTop === previousTop.current && element.scrollHeight > element.clientHeight) {
        pinToBottom(element);
        return true;
      }
      const content = contentRef.current;
      if (inspecting.current && content?.style.minHeight && element.scrollTop < previousTop.current) {
        content.style.minHeight = `${Math.min(parseFloat(content.style.minHeight), viewportContentHeight(element, content))}px`;
      }
      if (inspecting.current && atBottom(element) && element.scrollTop > previousTop.current) {
        const previousGap = previousSize.current.height - previousSize.current.viewport - previousTop.current;
        const roundedAtEnd = previousGap <= 1 && element.scrollTop - previousTop.current <= 1;
        if (!roundedAtEnd) resumeFollow();
      }
      rememberPosition(element);
      return !inspecting.current && (keepFollowing || atBottom(element));
    },
  };
}

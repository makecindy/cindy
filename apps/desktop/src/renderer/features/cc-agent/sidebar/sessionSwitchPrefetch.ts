export function shouldPrefetchSessionOnPointerDown(
  event: Pick<
    PointerEvent,
    'button' | 'pointerType' | 'shiftKey' | 'metaKey' | 'ctrlKey'
  >,
  opts: { isActive: boolean; isEditing: boolean },
): boolean {
  return (
    !opts.isActive &&
    !opts.isEditing &&
    event.pointerType === 'mouse' &&
    event.button === 0 &&
    !event.shiftKey &&
    !event.metaKey &&
    !event.ctrlKey
  );
}

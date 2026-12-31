export function keyboardListLift(height: number, limit: number, emptyBelow: number): number {
  'worklet';
  return Math.min(limit, Math.max(0, height - emptyBelow));
}

export function liftAfterKeyboardLeaves({ offset, lift, content, viewport, gap, bottomAligned }: {
  offset: number;
  lift: number;
  content: number;
  viewport: number;
  gap: number;
  bottomAligned: boolean;
}): number {
  'worklet';
  const rows = content - gap;
  const emptyAbove = bottomAligned ? Math.max(0, viewport - rows) : 0;
  const nextOffset = Math.max(0, Math.min(offset, rows - viewport));
  return Math.max(0, offset + lift - gap + emptyAbove - nextOffset);
}

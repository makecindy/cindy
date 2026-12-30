export function keyboardListLift(height: number, cap: number, emptyBelow: number): number {
  'worklet';
  return Math.min(cap, Math.max(0, height - emptyBelow));
}

export function leaveKeyboardList(input: {
  offset: number;
  content: number;
  viewport: number;
  gap: number;
  lift: number;
  covered: number;
  bottomAligned: boolean;
  emptyBelow: number;
}): { offset: number; lift: number; cap: number } {
  'worklet';
  const rows = input.content - input.gap;
  const fill = input.bottomAligned ? Math.max(0, input.viewport - rows) : 0;
  const position = input.offset + input.lift - input.gap + fill;
  const offset = Math.max(0, Math.min(position, rows - input.viewport));
  const lift = Math.max(0, position - offset);
  return { offset, lift, cap: lift >= input.covered - input.emptyBelow - 1 ? Infinity : lift };
}

export function seekKeyboardList(input: {
  target: number;
  content: number;
  viewport: number;
  trimmed: number;
  covered: number;
  lift: number;
}): { offset: number; lift: number } {
  'worklet';
  const end = Math.max(0, input.content - input.viewport + input.covered);
  const target = Number.isFinite(input.target) ? Math.max(0, input.target) : end;
  const furthest = Math.max(0, input.content - input.viewport + input.trimmed);
  const offset = target - input.lift;
  if (offset < 0) return { offset: 0, lift: target };
  if (offset <= furthest || input.lift >= input.covered) return { offset, lift: input.lift };
  const lift = Math.min(input.covered, target - furthest);
  return { offset: target - lift, lift };
}

const caughtFrames = new WeakMap<object, string[]>();
const componentNames = new Set([
  'Popper', 'PopperAnchor', 'PopperContent', 'Tooltip', 'TooltipTrigger', 'TooltipContent',
  'Popover', 'PopoverTrigger', 'PopoverAnchor', 'DropdownMenu', 'DropdownMenuTrigger',
  'Slot', 'SlotClone', 'MessageStream', 'CCAgentSessionView', 'SendButton', 'RolePillDropdown',
  'button', 'svg', 'span', 'div',
]);

export function captureRouteError(error: unknown, { componentStack }: { componentStack?: string }): void {
  if (!error || typeof error !== 'object' || !componentStack) return;
  const frames: string[] = [];
  for (const line of componentStack.slice(0, 16_384).split('\n')) {
    const name = /^\s*at (\w+)(?: \(|$)/.exec(line)?.[1];
    if (name && componentNames.has(name)) frames.push(name);
    if (frames.length === 16) break;
  }
  caughtFrames.set(error, frames);
}

export function routeDepthTrace(error: unknown) {
  if (!(error instanceof Error) || !/^(?:Minified React error #185\b|Maximum update depth exceeded\b)/.test(error.message)) return;
  return { errorName: 'Error', code: 'REACT_185', componentStack: caughtFrames.get(error) ?? [] };
}

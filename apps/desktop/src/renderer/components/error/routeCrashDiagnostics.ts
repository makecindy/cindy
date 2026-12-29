const caughtFrames = new WeakMap<object, string[]>();
const componentNames = new Set([
  'Popper', 'PopperAnchor', 'PopperContent', 'Tooltip', 'TooltipTrigger', 'TooltipContent',
  'Popover', 'PopoverTrigger', 'PopoverAnchor', 'DropdownMenu', 'DropdownMenuTrigger',
  'Slot', 'SlotClone', 'MessageStream', 'CCAgentSessionView', 'SendButton', 'RolePillDropdown',
]);
const hostNames = new Set(['button', 'svg', 'span', 'div']);
const MAX_FRAMES = 16;

export function captureRouteError(error: unknown, { componentStack }: { componentStack?: string }): void {
  if (!error || typeof error !== 'object' || !componentStack) return;
  const frames: string[] = [];
  let components = 0;
  for (const line of componentStack.slice(0, 16_384).split('\n')) {
    const name = /^\s*at (\w+)(?: \(|$)/.exec(line)?.[1];
    if (!name) continue;
    if (componentNames.has(name)) {
      frames.push(name);
      if (++components === MAX_FRAMES) break;
    } else if (frames.length < MAX_FRAMES && hostNames.has(name)) {
      frames.push(name);
    }
  }
  let remainingHosts = MAX_FRAMES - components;
  caughtFrames.set(error, frames.filter((name) => !hostNames.has(name) || remainingHosts-- > 0));
}

export function routeDepthTrace(error: unknown) {
  if (!(error instanceof Error) || !/^(?:Minified React error #185\b|Maximum update depth exceeded\b)/.test(error.message)) return;
  return { errorName: 'Error', code: 'REACT_185', componentStack: caughtFrames.get(error) ?? [] };
}

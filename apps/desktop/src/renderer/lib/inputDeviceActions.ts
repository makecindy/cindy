import type { InputDeviceRendererAction } from '../../shared/inputDevices';

export type InputDeviceActionHandler = (action: InputDeviceRendererAction) => boolean | void;

const handlers = new Set<InputDeviceActionHandler>();
const cardHandlers = new Set<InputDeviceActionHandler>();
const bridges = new Set<() => void>();

export function subscribeInputDeviceAction(
  handler: InputDeviceActionHandler,
  { card = false }: { card?: boolean } = {},
): () => void {
  const target = card ? cardHandlers : handlers;
  target.add(handler);
  return () => {
    target.delete(handler);
  };
}

export function dispatchInputDeviceAction(action: InputDeviceRendererAction): void {
  for (const listener of [...handlers, ...cardHandlers].reverse()) {
    if (listener(action) === true) break;
  }
}

export function attachInputDeviceActionBridge(connect: () => (() => void) | null | undefined): void {
  if (typeof window === 'undefined') return;
  const unsubscribe = connect();
  if (unsubscribe) bridges.add(unsubscribe);
}

export function __resetInputDeviceActionsForTests(): void {
  handlers.clear();
  cardHandlers.clear();
  for (const unsubscribe of bridges) unsubscribe();
  bridges.clear();
}

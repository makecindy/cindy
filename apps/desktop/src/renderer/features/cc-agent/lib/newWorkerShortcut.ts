export type NewWorkerShortcutHandler = () => boolean | Promise<boolean>;

const handlers = new Set<NewWorkerShortcutHandler>();

export function subscribeNewWorkerShortcut(handler: NewWorkerShortcutHandler): () => void {
  handlers.add(handler);
  return () => handlers.delete(handler);
}

export async function requestNewWorkerFromShortcut(): Promise<boolean> {
  for (const handler of [...handlers]) {
    if (await handler()) return true;
  }
  return false;
}

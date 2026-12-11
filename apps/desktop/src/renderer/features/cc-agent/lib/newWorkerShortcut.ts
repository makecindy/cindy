export type NewWorkerShortcutHandler = (leadSessionId?: string) => boolean | Promise<boolean>;

const handlers = new Set<NewWorkerShortcutHandler>();

export function subscribeNewWorkerShortcut(handler: NewWorkerShortcutHandler): () => void {
  handlers.add(handler);
  return () => handlers.delete(handler);
}

export async function requestNewWorkerFromShortcut(leadSessionId?: string): Promise<boolean> {
  for (const handler of [...handlers]) {
    if (await handler(leadSessionId)) return true;
  }
  return false;
}

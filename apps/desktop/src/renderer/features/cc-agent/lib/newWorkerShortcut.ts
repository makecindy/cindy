export type NewWorkerShortcutHandler = (leadSessionId?: string) => boolean | Promise<boolean>;

const handlers = new Map<NewWorkerShortcutHandler, string | undefined>();
const pending = new Map<string, (handler?: NewWorkerShortcutHandler) => void>();

export function subscribeNewWorkerShortcut(handler: NewWorkerShortcutHandler, leadSessionId?: string): () => void {
  handlers.set(handler, leadSessionId);
  if (leadSessionId) pending.get(leadSessionId)?.(handler);
  return () => handlers.delete(handler);
}

export async function requestNewWorkerFromShortcut(leadSessionId?: string): Promise<boolean> {
  for (const handler of [...handlers.keys()]) {
    if (await handler(leadSessionId)) return true;
  }
  return false;
}

export async function requestNewWorkerWhenPanelVisible(
  leadSessionId: string,
  isCurrent: () => boolean,
): Promise<boolean> {
  const visible = [...handlers].find(([, leadId]) => leadId === leadSessionId)?.[0];
  const handler = visible ?? await new Promise<NewWorkerShortcutHandler | undefined>((resolve) => {
    pending.get(leadSessionId)?.();
    const finish = (visibleHandler?: NewWorkerShortcutHandler) => {
      clearTimeout(timeout);
      pending.delete(leadSessionId);
      resolve(visibleHandler);
    };
    const timeout = setTimeout(finish, 5000);
    pending.set(leadSessionId, finish);
  });
  return handler && handlers.has(handler) && isCurrent() ? handler(leadSessionId) : false;
}

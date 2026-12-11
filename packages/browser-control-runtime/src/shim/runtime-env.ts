type UnhandledRejectionHandler = (reason: unknown, promise: Promise<unknown>) => void;

const handlers = new Set<UnhandledRejectionHandler>();
let installed = false;

function ensureProcessHook(): void {
  if (installed) return;
  installed = true;
  process.on('unhandledRejection', (reason, promise) => {
    for (const h of handlers) {
      try {
        h(reason, promise as Promise<unknown>);
      } catch {
      }
    }
  });
}

export function registerUnhandledRejectionHandler(handler: UnhandledRejectionHandler): () => void {
  ensureProcessHook();
  handlers.add(handler);
  return () => {
    handlers.delete(handler);
  };
}

export function danger(text: string): string {
  return text;
}

export function info(text: string): string {
  return text;
}

export const defaultRuntime = {
  platform: process.platform,
  isInteractive: false,
};

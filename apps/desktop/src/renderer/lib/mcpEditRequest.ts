const OPEN_TIMEOUT_MS = 15_000;
const MCP_SETTINGS_HASH = '#/settings?tab=builtin-tools';

interface McpEditRequest { id: string; settle: (opened: boolean) => void }

let pending: McpEditRequest | null = null;
const listeners = new Set<() => void>();

function publish(next: McpEditRequest | null): void {
  pending = next;
  for (const listener of listeners) listener();
}

export function requestMcpServerEdit(id: string): Promise<boolean> {
  pending?.settle(false);
  return new Promise(resolve => {
    const request: McpEditRequest = {
      id,
      settle: opened => {
        clearTimeout(timer);
        if (pending === request) publish(null);
        resolve(opened);
      },
    };
    const timer = setTimeout(() => request.settle(false), OPEN_TIMEOUT_MS);
    publish(request);
    window.location.hash = MCP_SETTINGS_HASH;
  });
}

export const mcpEditRequest = {
  read: () => pending,
  subscribe: (listener: () => void) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
};

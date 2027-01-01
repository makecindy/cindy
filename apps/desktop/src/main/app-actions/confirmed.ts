type Args = Record<string, unknown>;

const href = (address: unknown) => typeof address === 'string' && URL.canParse(address) ? new URL(address).href : '';
export const importTarget = (importId: unknown, address: unknown) => `${importId} ${href(address)}`;

const TARGETS: Partial<Record<string, (args: Args) => unknown[]>> = {
  'skills.delete': ({ id }) => [id],
  'local-app.revoke': ({ connectionId }) => [connectionId],
  'provider-import.add': ({ items }) => (items as { importId: string; addresses: string[] }[])
    .flatMap(({ importId, addresses }) => addresses.map(address => importTarget(importId, address))),
};

const running = new Set<{ action: string; targets: Set<unknown> }>();

export async function withConfirmedAppAction<T>(action: string, args: Args, run: () => Promise<T>): Promise<T> {
  const entry = { action, targets: new Set(TARGETS[action]?.(args) ?? [action]) };
  running.add(entry);
  try {
    return await run();
  } finally {
    running.delete(entry);
  }
}

export function takeConfirmedAppAction(action: string, target: unknown = action): boolean {
  for (const entry of running) if (entry.action === action && entry.targets.delete(target)) return true;
  return false;
}

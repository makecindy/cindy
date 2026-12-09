import { describe, expect, it, vi } from 'vitest';

import { registerHostDelegatedIpc } from '../host-delegation.js';

describe('ghosts:composer-list owner binding', () => {
  it('sends the authoritative owner and refuses a reply that lands after a switch', async () => {
    let owner = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const bodies: unknown[] = [];
    const client = {
      request: async (_path: string, body: unknown) => {
        bodies.push(body);
        await gate;
        return [{ ghostId: 'plugin-a' }];
      },
    };
    let handler!: (event: unknown, ...args: unknown[]) => unknown;
    registerHostDelegatedIpc({
      client: client as never,
      assertTrusted: () => {},
      readOwner: () => owner,
      ipcMain: {
        handle(channel: string, listener: (event: never, ...args: unknown[]) => unknown) {
          if (channel === 'ghosts:composer-list') handler = listener as never;
        },
        removeHandler: () => {},
      },
    });
    const pending = handler({}, '/repo');
    await vi.waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toEqual({ workingDir: '/repo', ownerId: 'owner-a', ownerGeneration: 1 });
    owner = { dataOwnerId: 'owner-b', ownerGeneration: 2 };
    release();
    await expect(pending).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
  });
});

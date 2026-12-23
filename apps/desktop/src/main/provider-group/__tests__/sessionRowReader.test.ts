import { afterEach, describe, expect, it } from 'vitest';

import type { DbClient } from '../../localDb/client/DbClient.js';
import { clearCurrentDbClient, getDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import { providerGroupSessionRowReader } from '../sessionGroupCore.js';

afterEach(() => { clearCurrentDbClient(); });

describe('provider group session row reader', () => {
  it('turns a database that is not ready into a rejection the callers fall back from, and reads the current one later', async () => {
    const read = providerGroupSessionRowReader(() => getDbClient().drizzle);
    let pending: Promise<unknown> | undefined;
    expect(() => { pending = read('s-gone'); }).not.toThrow();
    await expect(pending).rejects.toThrow('DbClient not ready');
    await expect(read('s-gone').catch(() => null)).resolves.toBeNull();

    const queried: string[] = [];
    const drizzle = {
      select: () => ({ from: () => ({ where: () => ({ limit: async () => { queried.push('select'); return []; } }) }) }),
    } as unknown as DbClient['drizzle'];
    setCurrentDbClient({ drizzle } as unknown as DbClient, 'synthetic-owner');
    await expect(read('s-gone')).resolves.toBeNull();
    expect(queried).toEqual(['select']);
  });
});

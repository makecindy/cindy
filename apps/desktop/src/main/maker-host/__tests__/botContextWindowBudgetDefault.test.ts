import { describe, expect, it, vi } from 'vitest';

let rows: Array<{ capabilitiesJson: string }> = [];
let machineDefault: number | null = null;

vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: () => ({
    drizzle: {
      select: () => ({
        from: () => ({
          innerJoin: () => ({
            innerJoin: () => ({
              where: () => ({
                limit: async () => rows,
              }),
            }),
          }),
        }),
      }),
    },
  }),
}));
vi.mock('../bot-context-window-default-store.js', () => ({
  readBuddyContextWindowDefault: () => machineDefault,
}));
vi.mock('../logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: vi.fn(), warn: vi.fn() }) },
}));

import { readBotContextWindowBudget } from '../bot-context-budget';

describe('readBotContextWindowBudget', () => {
  it("keeps the buddy's own value over this computer's default", async () => {
    rows = [{ capabilitiesJson: JSON.stringify({ contextWindowBudget: 300_000 }) }];
    machineDefault = 500_000;
    expect(await readBotContextWindowBudget('session-1')).toBe(300_000);
  });

  it('falls back to the machine default when the buddy has no value of its own', async () => {
    rows = [{ capabilitiesJson: JSON.stringify({ memory: true }) }];
    machineDefault = 500_000;
    expect(await readBotContextWindowBudget('session-1')).toBe(500_000);
  });

  it('does not apply the machine default to a session that belongs to no buddy', async () => {
    rows = [];
    machineDefault = 500_000;
    expect(await readBotContextWindowBudget('session-1')).toBeNull();
  });

  it('treats an unusable stored value as absent', async () => {
    rows = [{ capabilitiesJson: JSON.stringify({ contextWindowBudget: 999 }) }];
    machineDefault = null;
    expect(await readBotContextWindowBudget('session-1')).toBeNull();
  });

  it('survives an unreadable profile row', async () => {
    rows = [{ capabilitiesJson: '{ not json' }];
    machineDefault = 262_144;
    expect(await readBotContextWindowBudget('session-1')).toBe(262_144);
  });
});

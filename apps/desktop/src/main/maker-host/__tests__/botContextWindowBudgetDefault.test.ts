import { describe, expect, it, vi } from 'vitest';

/**
 * 伙伴默认窗口的两处来源：伙伴资料里自己的值优先，没存值时回落到这台电脑的
 * 「默认上下文上限」（设置页那一行，管所有没单独设置的伙伴）。
 *
 * 这里直接跑真实入口 `readBotContextWindowBudget`，只把数据库与设置文件换成受控值：
 * 要锁住的是「谁的会话」这一条边界 —— 不是伙伴会话时不能因为机器上设过默认值就换窗口。
 */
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

  // 库读不了不能连带让会话起不来：预算缺席时引擎回退到模型级上限 / 目录默认。
  it('survives an unreadable profile row', async () => {
    rows = [{ capabilitiesJson: '{ not json' }];
    machineDefault = 262_144;
    expect(await readBotContextWindowBudget('session-1')).toBe(262_144);
  });
});

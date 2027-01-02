import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceView } from '@cindy/device-link';

vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: () => ({
    readSnapshot: () => null,
    readPinnedDeviceIds: () => [],
    writeSnapshot: () => true,
    clearSnapshot: () => undefined,
  }),
}));

const { clearUsageWidgetState, readUsageWidgetStore, refreshUsageWidgets } = await import('@/widgets/usageWidgetSync');
const { automaticUsageComputers, chooseAutomaticComputer, rankUsageWidgetComputers } = await import('@/widgets/usageWidgetAutomatic');

const DAY = 24 * 3_600_000;
const START = new Date(2026, 11, 20, 12).getTime();

interface Computer {
  platform?: string;
  online?: boolean;
  remoteControl?: boolean;
  answers?: boolean;
  tokens?: number | null;
  accounts?: number;
  old?: boolean;
  ungrouped?: boolean;
}

function household(computers: Record<string, Computer>) {
  const asked: string[] = [];
  const latest = { current: {
    readDeviceList: async () => ({
      accountDirectory: true as const,
      devices: Object.entries(computers).map(([id, computer]): DeviceView => ({
        deviceId: id, name: id, platform: computer.platform ?? 'darwin', appVersion: '1', lastSeenAt: null,
        online: computer.online ?? true, busy: false, remoteControlEnabled: computer.remoteControl ?? computer.online ?? true, isSelf: false,
      })),
    }),
    invoke: (async (id: string) => {
      asked.push(id);
      const computer = computers[id]!;
      if (computer.answers === false) throw new Error('timeout');
      return { ok: true, snapshot: {
        version: 1,
        sources: Array.from({ length: computer.accounts ?? 1 }, (_, index) => ({ id: `${id}-${index}` })),
        ...(computer.old || computer.ungrouped ? {} : { routing: { defaultScope: 'merged', scopes: [{ id: 'merged', label: '', sources: [] }] } }),
        ...(computer.tokens === undefined ? {} : { localTokens7d: computer.tokens }),
        usage: { scope: 'all', days: [], daily: [] }, strings: {},
      } };
    }) as never,
    accountGeneration: 1,
    userId: 'user' as string | null,
  } };
  return {
    computers,
    asked,
    async refresh(nowMs: number, scope?: 'all') {
      asked.length = 0;
      await refreshUsageWidgets(latest, 1, () => true, { nowMs: () => nowMs, ...(scope ? { scope } : {}) });
      return readUsageWidgetStore()!;
    },
  };
}

beforeEach(() => clearUsageWidgetState());

describe('automatic computer', () => {
  it('settles on the busiest computer instead of the first to answer', async () => {
    const home = household({ laptop: { tokens: 10 }, studio: { platform: 'linux', tokens: 900 } });
    const store = await home.refresh(START);
    expect(store.autoDeviceId).toBe('studio');
    expect(automaticUsageComputers(store)).toEqual({ name: 'studio' });
  });

  it('leaves computers without merged accounts out while another one has them', async () => {
    const home = household({ old: { old: true, accounts: 11 }, studio: { platform: 'linux' } });
    expect((await home.refresh(START)).autoDeviceId).toBe('studio');
    clearUsageWidgetState();
    expect((await household({ old: { old: true } }).refresh(START)).autoDeviceId).toBe('old');
  });

  it('compares an up-to-date computer that has no grouped accounts by its usage', async () => {
    const home = household({ studio: { ungrouped: true, tokens: 50_000 }, laptop: { tokens: 1 } });
    expect((await home.refresh(START)).autoDeviceId).toBe('studio');
    home.computers.studio!.tokens = null;
    expect((await home.refresh(START + DAY)).autoDeviceId).toBe('studio');
  });

  it('borrows the next busiest computer and returns as soon as the usual one is back', async () => {
    const home = household({ mini: { tokens: 5 }, laptop: { tokens: 300 }, studio: { tokens: 900 } });
    await home.refresh(START);
    home.computers.studio!.online = false;
    let store = await home.refresh(START + 60_000);
    expect(store.autoDeviceId).toBe('laptop');
    expect(automaticUsageComputers(store)).toEqual({ name: 'laptop', standsInFor: 'studio' });
    home.computers.studio!.online = true;
    home.computers.studio!.answers = false;
    store = await home.refresh(START + 120_000);
    expect(home.asked).toEqual(['studio', 'laptop']);
    expect(store.autoDeviceId).toBe('laptop');
    home.computers.studio!.answers = true;
    store = await home.refresh(START + 180_000);
    expect(home.asked).toEqual(['studio']);
    expect(store.autoDeviceId).toBe('studio');
  });

  it('compares computers once a day and switches after three days in a row', async () => {
    const home = household({ studio: { tokens: 900 }, laptop: { tokens: 100 } });
    await home.refresh(START);
    home.computers.laptop!.tokens = 5_000;
    await home.refresh(START + 60_000);
    expect(home.asked).toEqual(['studio']);
    for (const day of [1, 2]) {
      expect((await home.refresh(START + day * DAY)).autoDeviceId).toBe('studio');
      expect(home.asked).toEqual(['studio', 'laptop']);
    }
    expect((await home.refresh(START + 3 * DAY)).autoDeviceId).toBe('laptop');
  });

  it('starts the count again when the usual computer catches up', async () => {
    const home = household({ studio: { tokens: 900 }, laptop: { tokens: 5_000 } });
    home.computers.laptop!.online = false;
    await home.refresh(START);
    home.computers.laptop!.online = true;
    await home.refresh(START + DAY);
    await home.refresh(START + 2 * DAY);
    home.computers.studio!.tokens = 4_900;
    await home.refresh(START + 3 * DAY);
    home.computers.studio!.tokens = 900;
    expect((await home.refresh(START + 4 * DAY)).autoDeviceId).toBe('studio');
    expect(readUsageWidgetStore()?.automatic?.behindDays).toBe(1);
  });

  it('gives up a usual computer that has been away for over a week', async () => {
    const home = household({ studio: { tokens: 900 }, laptop: { tokens: 100 } });
    await home.refresh(START);
    home.computers.studio!.online = false;
    expect(automaticUsageComputers(await home.refresh(START + 6 * DAY)).standsInFor).toBe('studio');
    expect(automaticUsageComputers(await home.refresh(START + 8 * DAY))).toEqual({ name: 'laptop' });
  });

  it('replaces a usual computer once remote control is switched off on it', async () => {
    const home = household({ studio: { tokens: 900 }, laptop: { tokens: 100 } });
    await home.refresh(START);
    home.computers.studio!.remoteControl = false;
    expect(automaticUsageComputers(await home.refresh(START + 60_000))).toEqual({ name: 'laptop' });
  });

  it.each([undefined, 'all'] as const)('remembers remote control was off after the computer goes offline (seen by %s refresh)', async (scope) => {
    const home = household({ studio: { tokens: 900 }, laptop: { tokens: 100 } });
    await home.refresh(START);
    home.computers.studio!.remoteControl = false;
    await home.refresh(START + 60_000, scope);
    home.computers.studio!.online = false;
    for (const day of [1, 2, 3, 4]) {
      expect(automaticUsageComputers(await home.refresh(START + day * DAY))).toEqual({ name: 'laptop' });
    }
    expect(readUsageWidgetStore()?.automatic?.deviceId).toBe('laptop');
    home.computers.studio!.online = true;
    home.computers.studio!.remoteControl = true;
    for (const day of [5, 6, 7]) await home.refresh(START + day * DAY);
    expect(readUsageWidgetStore()).toMatchObject({ autoDeviceId: 'studio' });
    expect(readUsageWidgetStore()).not.toHaveProperty('remoteControlOff');
  });

  it('replaces a usual computer that left the account in the same refresh', async () => {
    const home = household({ studio: { tokens: 900 }, laptop: { tokens: 100 } });
    await home.refresh(START);
    delete home.computers.studio;
    const store = await home.refresh(START + 60_000);
    expect(store.autoDeviceId).toBe('laptop');
    expect(store.automatic?.deviceId).toBe('laptop');
  });

  it('does not fall back to a remote-control-off computer when the only remaining enabled computer is offline', async () => {
    const home = household({ studio: { tokens: 900 }, laptop: { tokens: 100 } });
    await home.refresh(START);
    home.computers.studio!.remoteControl = false;
    home.computers.laptop!.online = false;
    home.computers.laptop!.remoteControl = true;
    const storeWithLaptopSnapshot = await home.refresh(START + 60_000);
    expect(storeWithLaptopSnapshot.autoDeviceId).toBe('laptop');
    expect(storeWithLaptopSnapshot.automatic?.deviceId).toBe('laptop');
    expect(storeWithLaptopSnapshot.remoteControlOff).toEqual(['studio']);
    expect(automaticUsageComputers(storeWithLaptopSnapshot)).toEqual({ name: 'laptop' });

    clearUsageWidgetState();
    const cold = household({ studio: { tokens: 900 }, laptop: { online: false, remoteControl: true } });
    await cold.refresh(START);
    expect(readUsageWidgetStore()?.autoDeviceId).toBe('studio');
    cold.computers.studio!.remoteControl = false;
    const storeWithoutLaptopSnapshot = await cold.refresh(START + 60_000);
    expect(storeWithoutLaptopSnapshot.autoDeviceId).toBeNull();
    expect(storeWithoutLaptopSnapshot.automatic).toBeUndefined();
    expect(storeWithoutLaptopSnapshot.remoteControlOff).toEqual(['studio']);
    expect(automaticUsageComputers(storeWithoutLaptopSnapshot)).toEqual({});
  });
});

describe('ranking', () => {
  const reading = (id: string, tokens: number | null, accounts = 1, canGroup = true) => ({ id, tokens, accounts, canGroup });

  it('lets the wider account view win only when usage is close', () => {
    expect(rankUsageWidgetComputers([reading('busy', 100, 2), reading('wide', 85, 9), reading('quiet', 50, 20)]))
      .toEqual(['wide', 'busy', 'quiet']);
  });

  it('puts unmeasured computers after measured ones, and ungrouped ones last', () => {
    expect(rankUsageWidgetComputers([reading('old', 900, 11, false), reading('unmeasured', null, 9), reading('measured', 1)]))
      .toEqual(['measured', 'unmeasured', 'old']);
  });

  it('moves off an ungrouped computer at the first comparison that finds a grouped one', () => {
    const previous = { deviceId: 'old', checkedOn: '2026-12-20', behindDays: 0 };
    expect(chooseAutomaticComputer(previous, [reading('old', 900, 11, false), reading('studio', null)], '2026-12-21'))
      .toEqual({ deviceId: 'studio', checkedOn: '2026-12-21', behindDays: 0 });
  });
});

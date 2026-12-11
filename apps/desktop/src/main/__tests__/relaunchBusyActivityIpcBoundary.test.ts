import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  trusted: true,
  reads: 0,
  turnReads: 0,
  selects: 0,
  dbRows: [] as unknown[],
  dbError: null as Error | null,
  dbHang: false,
  removed: [] as string[],
  log: {
    warn: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      if (h.handlers.has(channel)) {
        throw new Error(`Attempted to register a second handler for '${channel}'`);
      }
      h.handlers.set(channel, handler);
    }),
    removeHandler: vi.fn((channel: string) => {
      h.removed.push(channel);
      h.handlers.delete(channel);
    }),
  },
}));
vi.mock('../logger', () => ({
  createLogger: () => h.log,
}));
vi.mock('../security/trustedAppRenderer', () => ({
  assertTrustedAppRendererEvent: () => {
    if (!h.trusted) throw new Error('[PERMISSION_DENIED] 此操作只能从 Cindy 主页面发起');
  },
}));
vi.mock('../localDb/client/current', () => ({
  getDbClient: () => {
    if (h.dbError) throw h.dbError;
    const chain = {
      from: () => chain,
      leftJoin: () => chain,
      where: () => (h.dbHang ? new Promise(() => {}) : Promise.resolve(h.dbRows)),
    };
    return { drizzle: { select: () => { h.selects += 1; return chain; } } };
  },
}));

import {
  RELAUNCH_BLOCKING_ACTIVITY_CHANNEL,
  RELAUNCH_BLOCKING_SUMMARY_CHANNEL,
  readRelaunchActivityStatus,
  readRelaunchBackgroundActivity,
  readRelaunchBlockingActivity,
  registerRelaunchBusyActivityIpc,
  setRelaunchActivityClientDelegate,
} from '../relaunchBusyActivityIpc.js';
import { RELAUNCH_TURN_FACTS_BUDGET_MS, readRelaunchTurnFacts } from '../relaunchTurnFacts.js';

function countingSources(busy: boolean) {
  return () => ({
    anySessionInTurn: (): boolean => { h.reads += 1; return busy; },
    listClaudeBackgroundSessions: (): readonly string[] => { h.reads += 1; return []; },
    anyGhostSessionBusy: (): boolean => { h.reads += 1; return false; },
    anyBackgroundBashRunning: (): boolean => { h.reads += 1; return false; },
    anyCindySlotJobRunning: (): boolean => { h.reads += 1; return false; },
    anyPiSubagentRunning: (): boolean => { h.reads += 1; return false; },
    anySchedulerRunRunning: async (): Promise<boolean> => { h.reads += 1; return false; },
  });
}

const fakeEvent = {} as never;

beforeEach(() => {
  h.handlers.clear();
  h.trusted = true;
  h.reads = 0;
  h.turnReads = 0;
  h.selects = 0;
  h.dbRows = [];
  h.dbError = null;
  h.dbHang = false;
  h.removed = [];
  h.log.info.mockClear();
});

describe('registerRelaunchBusyActivityIpc', () => {
  it('注册在约定的 channel 上', () => {
    registerRelaunchBusyActivityIpc(countingSources(false));
    expect(h.handlers.has(RELAUNCH_BLOCKING_ACTIVITY_CHANNEL)).toBe(true);
  });

  it('可信 sender:正常返回判定结果', async () => {
    registerRelaunchBusyActivityIpc(countingSources(true));
    const handler = h.handlers.get(RELAUNCH_BLOCKING_ACTIVITY_CHANNEL)!;
    await expect(handler(fakeEvent)).resolves.toBe(true);
    expect(h.reads).toBeGreaterThan(0);
  });

  it('重复注册不抛错（splash 重试路径），且 handler 仍然可用', async () => {
    registerRelaunchBusyActivityIpc(countingSources(true));
    expect(() => registerRelaunchBusyActivityIpc(countingSources(true))).not.toThrow();
    expect(h.removed).toContain(RELAUNCH_BLOCKING_ACTIVITY_CHANNEL);

    const handler = h.handlers.get(RELAUNCH_BLOCKING_ACTIVITY_CHANNEL)!;
    await expect(handler(fakeEvent)).resolves.toBe(true);
  });

  it('busy 的手动查询打 INFO', async () => {
    registerRelaunchBusyActivityIpc(countingSources(true));
    const handler = h.handlers.get(RELAUNCH_BLOCKING_ACTIVITY_CHANNEL)!;
    await expect(handler(fakeEvent)).resolves.toBe(true);
    expect(h.log.info).toHaveBeenCalledTimes(1);
    expect(h.log.info.mock.calls[0]?.[0]).toBe('manual relaunch has live activity');
  });

  it('silent:true 的 busy 结果不打 INFO（横幅延后轮询）', async () => {
    registerRelaunchBusyActivityIpc(countingSources(true));
    const handler = h.handlers.get(RELAUNCH_BLOCKING_ACTIVITY_CHANNEL)!;
    await expect(handler(fakeEvent, { silent: true })).resolves.toBe(true);
    expect(h.log.info).not.toHaveBeenCalled();
  });

  it('横幅异步读取 Pi 时，手动重启仍能查到刚启动的定时脚本', async () => {
    let schedulerRunning = false;
    let finishBannerProbe!: (busy: boolean) => void;
    const readPiActivityForBanner = vi.fn(() => new Promise<boolean>((resolve) => {
      finishBannerProbe = resolve;
    }));
    const readPiForRestart = vi.fn(() => false);
    registerRelaunchBusyActivityIpc(() => ({
      ...countingSources(false)(),
      anyPiSubagentRunning: readPiForRestart,
      anySchedulerRunRunning: async () => schedulerRunning,
    }), { readPiActivityForBanner });
    const handler = h.handlers.get(RELAUNCH_BLOCKING_ACTIVITY_CHANNEL)!;

    const banner = handler(fakeEvent, { silent: true });
    expect(readPiActivityForBanner).toHaveBeenCalledOnce();
    expect(readPiForRestart).not.toHaveBeenCalled();
    schedulerRunning = true;
    await expect(handler(fakeEvent)).resolves.toBe(true);
    expect(readPiForRestart).toHaveBeenCalledTimes(2);

    finishBannerProbe(false);
    await expect(banner).resolves.toBe(true);
    expect(readPiForRestart).toHaveBeenCalledTimes(2);
  });

  it('非 boolean true 的 silent 不当静默', async () => {
    registerRelaunchBusyActivityIpc(countingSources(true));
    const handler = h.handlers.get(RELAUNCH_BLOCKING_ACTIVITY_CHANNEL)!;
    await expect(handler(fakeEvent, { silent: 'true' })).resolves.toBe(true);
    expect(h.log.info).toHaveBeenCalledTimes(1);
  });

  it('不可信 sender(WebView / 子 frame / 未登记窗口):拒绝，且一个来源都不读', async () => {
    h.trusted = false;
    registerRelaunchBusyActivityIpc(countingSources(true));
    const handler = h.handlers.get(RELAUNCH_BLOCKING_ACTIVITY_CHANNEL)!;
    await expect(handler(fakeEvent)).rejects.toThrow('PERMISSION_DENIED');
    expect(h.reads).toBe(0);
  });
});

describe('readRelaunchBackgroundActivity', () => {
  it('ignores model turns but still reads every background source, scheduler included', async () => {
    let schedulerRead = false;
    registerRelaunchBusyActivityIpc(() => ({
      ...countingSources(true)(),
      anySchedulerRunRunning: async () => { schedulerRead = true; return false; },
    }));
    await expect(readRelaunchBackgroundActivity()).resolves.toMatchObject({ busy: false });
    expect(schedulerRead).toBe(true);
  });

  it('reports background work a restart would stop', async () => {
    registerRelaunchBusyActivityIpc(() => ({
      ...countingSources(false)(),
      anyBackgroundBashRunning: () => true,
    }));
    await expect(readRelaunchBackgroundActivity()).resolves.toMatchObject({
      busy: true,
      reasons: ['background-bash'],
    });
  });

  it('prefers anyNonResumableSchedulerRunRunning so resumable scheduled turns do not count as background work', async () => {
    registerRelaunchBusyActivityIpc(() => ({
      ...countingSources(true)(),
      anySchedulerRunRunning: async () => true,
      anyNonResumableSchedulerRunRunning: async () => false,
    }));
    await expect(readRelaunchBackgroundActivity()).resolves.toEqual({ busy: false, reasons: [] });
  });
});


describe('relaunch blocking summary', () => {
  function sources(overrides: Record<string, unknown> = {}) {
    return () => ({
      anySessionInTurn: (): boolean => false,
      listClaudeBackgroundSessions: (): readonly string[] => [],
      anyGhostSessionBusy: (): boolean => false,
      anyBackgroundBashRunning: (): boolean => false,
      anyCindySlotJobRunning: (): boolean => false,
      anyPiSubagentRunning: (): boolean => false,
      anySchedulerRunRunning: async (): Promise<boolean> => false,
      ...overrides,
    });
  }

  it('keeps the boolean channel a real boolean when nothing is running', async () => {
    registerRelaunchBusyActivityIpc(sources(), {
      describeTurns: async () => {
        h.turnReads += 1;
        return { companions: [{ name: 'Cindy' }], conversation: false };
      },
    });
    const handler = h.handlers.get(RELAUNCH_BLOCKING_ACTIVITY_CHANNEL)!;
    await expect(handler(fakeEvent)).resolves.toBe(false);
    expect(h.turnReads).toBe(0);
    const internal = await readRelaunchBlockingActivity();
    expect(internal).toEqual({ busy: false, reasons: [] });
  });

  it('lists every readable category and a visible teammate name, not the first hit only', async () => {
    registerRelaunchBusyActivityIpc(sources({
      anySessionInTurn: () => true,
      anyBackgroundBashRunning: () => true,
      anyCindySlotJobRunning: () => true,
      anyPiSubagentRunning: () => true,
      listClaudeBackgroundSessions: () => ['claude-session'],
      anyGhostSessionBusy: () => false,
    }), {
      describeTurns: async () => {
        h.turnReads += 1;
        return {
          companions: [{ name: 'Cindy' }, { name: 'Mika' }],
          conversation: true,
        };
      },
    });
    const handler = h.handlers.get(RELAUNCH_BLOCKING_SUMMARY_CHANNEL)!;
    const result = await handler(fakeEvent);
    expect(result).toEqual({
      busy: true,
      categories: [
        'companion',
        'conversation',
        'background-command',
        'generation',
        'subtask',
      ],
      companionNames: ['Cindy', 'Mika'],
    });
    expect(h.turnReads).toBe(1);
    expect(JSON.stringify(result)).not.toContain('claude-session');
    expect(JSON.stringify(h.log.info.mock.calls)).not.toContain('Cindy');
  });


  it('does not call an unspecified plugin action a generation', async () => {
    registerRelaunchBusyActivityIpc(sources({
      anyGhostSessionBusy: () => true,
      anyBackgroundBashRunning: () => true,
    }));
    const handler = h.handlers.get(RELAUNCH_BLOCKING_SUMMARY_CHANNEL)!;
    await expect(handler(fakeEvent)).resolves.toEqual({
      busy: true,
      categories: [],
      companionNames: [],
    });
    const booleanHandler = h.handlers.get(RELAUNCH_BLOCKING_ACTIVITY_CHANNEL)!;
    await expect(booleanHandler(fakeEvent)).resolves.toBe(true);
  });

  it('drops teammate names once listing them would hide the restart choice', async () => {
    registerRelaunchBusyActivityIpc(sources({ anySessionInTurn: () => true }), {
      describeTurns: async () => ({
        companions: [{ name: 'Ada' }, { name: 'Bea' }, { name: 'Cleo' }, { name: 'Dora' }],
        conversation: false,
      }),
    });
    const handler = h.handlers.get(RELAUNCH_BLOCKING_SUMMARY_CHANNEL)!;
    await expect(handler(fakeEvent)).resolves.toEqual({
      busy: true,
      categories: ['companion'],
      companionNames: [],
    });
  });

  it('reports a scheduled run when that is the activity', async () => {
    registerRelaunchBusyActivityIpc(sources({
      anySchedulerRunRunning: async () => true,
    }), {
      describeTurns: async () => {
        h.turnReads += 1;
        return { companions: [{ name: 'Cindy' }], conversation: true };
      },
    });
    const handler = h.handlers.get(RELAUNCH_BLOCKING_SUMMARY_CHANNEL)!;
    await expect(handler(fakeEvent)).resolves.toEqual({
      busy: true,
      categories: ['scheduled-task'],
      companionNames: [],
    });
    expect(h.turnReads).toBe(0);
  });

  it('reports a non-resumable scheduled run alongside active turns without flagging resumable scheduled turns', async () => {
    registerRelaunchBusyActivityIpc(sources({
      anySessionInTurn: () => true,
      anySchedulerRunRunning: async () => true,
      anyNonResumableSchedulerRunRunning: async () => true,
    }), {
      describeTurns: async () => ({ companions: [], conversation: true }),
    });
    const handler = h.handlers.get(RELAUNCH_BLOCKING_SUMMARY_CHANNEL)!;
    await expect(handler(fakeEvent)).resolves.toEqual({
      busy: true,
      categories: ['conversation', 'scheduled-task'],
      companionNames: [],
    });

    registerRelaunchBusyActivityIpc(sources({
      anySessionInTurn: () => true,
      anySchedulerRunRunning: async () => true,
      anyNonResumableSchedulerRunRunning: async () => false,
    }), {
      describeTurns: async () => ({ companions: [], conversation: true }),
    });
    await expect(h.handlers.get(RELAUNCH_BLOCKING_SUMMARY_CHANNEL)!(fakeEvent)).resolves.toEqual({
      busy: true,
      categories: ['conversation'],
      companionNames: [],
    });
  });

  it('drops unsafe names and keeps only the teammate category', async () => {
    registerRelaunchBusyActivityIpc(sources({ anySessionInTurn: () => true }), {
      describeTurns: async () => ({
        companions: [{ name: '3c4c962a-1111-4111-8111-111111111111' }, { name: 'Cindy' }],
        conversation: false,
      }),
    });
    const handler = h.handlers.get(RELAUNCH_BLOCKING_SUMMARY_CHANNEL)!;
    await expect(handler(fakeEvent)).resolves.toEqual({
      busy: true,
      categories: ['companion'],
      companionNames: [],
    });
  });

  it('keeps the generic summary when any source cannot be classified', async () => {
    registerRelaunchBusyActivityIpc(sources({
      anySessionInTurn: () => { throw new Error('probe down'); },
      anyBackgroundBashRunning: () => true,
    }));
    const handler = h.handlers.get(RELAUNCH_BLOCKING_SUMMARY_CHANNEL)!;
    await expect(handler(fakeEvent)).resolves.toEqual({
      busy: true,
      categories: [],
      companionNames: [],
    });
    const booleanHandler = h.handlers.get(RELAUNCH_BLOCKING_ACTIVITY_CHANNEL)!;
    await expect(booleanHandler(fakeEvent)).resolves.toBe(true);
  });

  it('does not read activity or teammate facts for an untrusted sender', async () => {
    h.trusted = false;
    registerRelaunchBusyActivityIpc(sources({ anySessionInTurn: () => { h.reads += 1; return true; } }), {
      describeTurns: async () => {
        h.turnReads += 1;
        return { companions: [], conversation: true };
      },
    });
    const handler = h.handlers.get(RELAUNCH_BLOCKING_SUMMARY_CHANNEL)!;
    await expect(handler(fakeEvent)).rejects.toThrow('PERMISSION_DENIED');
    expect(h.reads).toBe(0);
    expect(h.turnReads).toBe(0);
  });
});

describe('readRelaunchTurnFacts', () => {
  it('classifies a visible teammate and a normal chat without returning the session id', async () => {
    h.dbRows = [
      { id: 'bot-session', source: 'bot', displayName: 'Cindy', botStatus: 'active', hiddenAt: null },
      { id: 'task-session', source: 'desktop', displayName: null, botStatus: null, hiddenAt: null },
    ];
    await expect(readRelaunchTurnFacts(['bot-session', 'task-session'])).resolves.toEqual({
      companions: [{ name: 'Cindy' }],
      conversation: true,
    });
    expect(h.selects).toBe(1);
  });

  it('falls back when the teammate name query exceeds its short budget', async () => {
    vi.useFakeTimers();
    h.dbHang = true;
    try {
      const pending = readRelaunchTurnFacts(['bot-session']);
      await vi.advanceTimersByTimeAsync(RELAUNCH_TURN_FACTS_BUDGET_MS);
      await expect(pending).resolves.toBeNull();
      expect(h.selects).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not call a delegated background task a teammate reply', async () => {
    h.dbRows = [
      {
        id: 'delegated',
        source: 'desktop',
        displayName: 'Cindy',
        botStatus: 'active',
        hiddenAt: null,
        linkRole: 'delegation',
      },
    ];
    await expect(readRelaunchTurnFacts(['delegated'])).resolves.toEqual({
      companions: [],
      conversation: true,
    });
    h.dbRows = [
      {
        id: 'delegated-bot',
        source: 'bot',
        displayName: 'Cindy',
        botStatus: 'active',
        hiddenAt: null,
        linkRole: 'delegation',
      },
    ];
    await expect(readRelaunchTurnFacts(['delegated-bot'])).resolves.toEqual({
      companions: [],
      conversation: true,
    });
  });

  it('keeps a canonical welcome as a visible teammate reply', async () => {
    h.dbRows = [
      {
        id: 'welcome',
        source: 'bot',
        displayName: 'Cindy',
        botStatus: 'active',
        hiddenAt: null,
        linkRole: 'canonical',
      },
    ];
    await expect(readRelaunchTurnFacts(['welcome'])).resolves.toEqual({
      companions: [{ name: 'Cindy' }],
      conversation: false,
    });
  });

  it('does not expose a hidden teammate name', async () => {
    h.dbRows = [
      { id: 'bot-session', source: 'bot', displayName: 'Cindy', botStatus: 'active', hiddenAt: 1 },
    ];
    await expect(readRelaunchTurnFacts(['bot-session'])).resolves.toEqual({
      companions: [{ name: null }],
      conversation: false,
    });
  });

  it('returns null when the row lookup fails or a requested turn is missing', async () => {
    h.dbError = new Error('db down');
    await expect(readRelaunchTurnFacts(['bot-session'])).resolves.toBeNull();
    expect(h.selects).toBe(0);
    h.dbError = null;
    h.dbRows = [];
    await expect(readRelaunchTurnFacts(['missing-session'])).resolves.toBeNull();
  });

  it('does not query once there are too many turns to classify safely', async () => {
    const ids = Array.from({ length: 33 }, (_, index) => 'session-' + index);
    await expect(readRelaunchTurnFacts(ids)).resolves.toBeNull();
    expect(h.selects).toBe(0);
  });
});

describe('setRelaunchActivityClientDelegate', () => {
  it('routes main-process relaunch probes to the Host delegate in client mode and restores embedded probes when cleared', async () => {
    const readBlockingActivity = vi.fn(async () => ({ busy: false, reasons: [] }));
    const readActivityStatus = vi.fn(async () => ({
      busy: true,
      activeTaskCount: 3,
      hasNonResumableBackgroundWork: true,
    }));
    const readBackgroundActivity = vi.fn(async () => ({ busy: true, reasons: ['host-background-busy'] }));
    const readsBeforeDelegate = h.reads;
    setRelaunchActivityClientDelegate({
      readBlockingActivity,
      readActivityStatus,
      readBackgroundActivity,
    });
    try {
      await expect(readRelaunchBlockingActivity()).resolves.toEqual({ busy: false, reasons: [] });
      await expect(readRelaunchActivityStatus()).resolves.toEqual({
        busy: true,
        activeTaskCount: 3,
        hasNonResumableBackgroundWork: true,
      });
      await expect(readRelaunchBackgroundActivity()).resolves.toEqual({
        busy: true,
        reasons: ['host-background-busy'],
      });
      expect(readBlockingActivity).toHaveBeenCalledTimes(1);
      expect(readActivityStatus).toHaveBeenCalledTimes(1);
      expect(readBackgroundActivity).toHaveBeenCalledTimes(1);
      expect(h.reads).toBe(readsBeforeDelegate);
    } finally {
      setRelaunchActivityClientDelegate(null);
    }
    await expect(readRelaunchBlockingActivity()).resolves.toEqual({ busy: true, reasons: ['session-in-turn'] });
    await expect(readRelaunchActivityStatus()).resolves.toEqual({
      busy: true,
      hasNonResumableBackgroundWork: false,
    });
    await expect(readRelaunchBackgroundActivity()).resolves.toEqual({ busy: false, reasons: [] });
    expect(h.reads).toBeGreaterThan(readsBeforeDelegate);
    expect(readBlockingActivity).toHaveBeenCalledTimes(1);
    expect(readActivityStatus).toHaveBeenCalledTimes(1);
    expect(readBackgroundActivity).toHaveBeenCalledTimes(1);
  });
});

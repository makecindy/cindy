import { describe, expect, it, vi } from 'vitest';

import {
  CODEX_MODEL_BACKFILL_MAX_LIVE_ATTEMPTS,
  createCodexModelBackfillCoordinator,
  maybeBackfillCodexModels,
  type CodexBackfillDeps,
} from '../codex-model-backfill.js';
import { unobservedStage } from '../readiness-stage-timings.js';

function makeDeps(over: Partial<CodexBackfillDeps> = {}): CodexBackfillDeps {
  return {
    hasCodexLogin: async () => true,
    hasCodexModels: () => false,
    refreshLive: async () => true,
    onApplied: vi.fn(),
    log: { info: vi.fn(), warn: vi.fn() },
    ...over,
  };
}

describe('maybeBackfillCodexModels', () => {
  it('未登录 → 跳过,不拉不广播', async () => {
    const refreshLive = vi.fn(async () => true);
    const onApplied = vi.fn();
    const r = await maybeBackfillCodexModels(makeDeps({ hasCodexLogin: async () => false, refreshLive, onApplied }));
    expect(r).toBe('skipped-unauthed');
    expect(refreshLive).not.toHaveBeenCalled();
    expect(onApplied).not.toHaveBeenCalled();
  });

  it('已有 codex 模型 → 跳过,不重复起 app-server', async () => {
    const refreshLive = vi.fn(async () => true);
    const r = await maybeBackfillCodexModels(
      makeDeps({ hasCodexModels: () => true, isModelListStale: async () => false, refreshLive }),
    );
    expect(r).toBe('skipped-has-models');
    expect(refreshLive).not.toHaveBeenCalled();
  });

  it('已有模型但清单过期 → 仍 live 拉取并广播', async () => {
    const refreshLive = vi.fn(async () => true);
    const onApplied = vi.fn();
    const r = await maybeBackfillCodexModels(
      makeDeps({ hasCodexModels: () => true, isModelListStale: async () => true, refreshLive, onApplied }),
    );
    expect(r).toBe('applied');
    expect(refreshLive).toHaveBeenCalledOnce();
    expect(onApplied).toHaveBeenCalledOnce();
  });

  it('已登录 + 无模型 + live applied → 广播', async () => {
    const onApplied = vi.fn();
    const r = await maybeBackfillCodexModels(makeDeps({ refreshLive: async () => true, onApplied }));
    expect(r).toBe('applied');
    expect(onApplied).toHaveBeenCalledOnce();
  });

  it('live 未 applied(app-server 起不来等)→ 不广播,记 warn', async () => {
    const onApplied = vi.fn();
    const warn = vi.fn();
    const r = await maybeBackfillCodexModels(
      makeDeps({ refreshLive: async () => false, onApplied, log: { info: vi.fn(), warn } }),
    );
    expect(r).toBe('not-applied');
    expect(onApplied).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
  });

  it('refreshLive 抛错 → 吞掉记 warn,不影响启动(返回 error)', async () => {
    const warn = vi.fn();
    const onApplied = vi.fn();
    const r = await maybeBackfillCodexModels(
      makeDeps({
        refreshLive: async () => {
          throw new Error('app-server spawn failed');
        },
        onApplied,
        log: { info: vi.fn(), warn },
      }),
    );
    expect(r).toBe('error');
    expect(onApplied).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      'startup codex model backfill threw',
      expect.objectContaining({ error: 'app-server spawn failed' }),
    );
  });
});

describe('createCodexModelBackfillCoordinator', () => {
  it('hands the stage observer to the live refresh it starts', async () => {
    const refreshLive = vi.fn(async () => true);
    const coordinator = createCodexModelBackfillCoordinator(makeDeps({ refreshLive }));

    await expect(coordinator.request({ observe: unobservedStage })).resolves.toBe('applied');
    expect(refreshLive).toHaveBeenCalledExactlyOnceWith(unobservedStage);
  });

  it('未授权不消费重试额度,授权就绪后仍能补拉', async () => {
    let authed = false;
    const refreshLive = vi.fn(async () => true);
    const onApplied = vi.fn();
    const coordinator = createCodexModelBackfillCoordinator(
      makeDeps({ hasCodexLogin: async () => authed, refreshLive, onApplied }),
    );

    await expect(coordinator.request()).resolves.toBe('skipped-unauthed');
    expect(refreshLive).not.toHaveBeenCalled();

    authed = true;
    await expect(coordinator.request()).resolves.toBe('applied');
    expect(onApplied).toHaveBeenCalledOnce();
  });

  it('清单在场与否每次现查,被 auth 边界收口清空后还能重新拉回来', async () => {
    let hasModels = false;
    const refreshLive = vi.fn(async () => {
      hasModels = true;
      return true;
    });
    const coordinator = createCodexModelBackfillCoordinator(
      makeDeps({ hasCodexModels: () => hasModels, refreshLive }),
    );

    await expect(coordinator.request()).resolves.toBe('applied');
    await expect(coordinator.request()).resolves.toBe('skipped-has-models');
    expect(refreshLive).toHaveBeenCalledOnce();

    hasModels = false;
    await expect(coordinator.request()).resolves.toBe('applied');
    expect(refreshLive).toHaveBeenCalledTimes(2);
  });

  it('过期清单本代拉过一次后,cache 尚未回写也不重复拉;换代后再判过期', async () => {
    const refreshLive = vi.fn(async () => true);
    const coordinator = createCodexModelBackfillCoordinator(
      makeDeps({ hasCodexModels: () => true, isModelListStale: async () => true, refreshLive }),
    );

    await expect(coordinator.request()).resolves.toBe('applied');
    await expect(coordinator.request()).resolves.toBe('skipped-has-models');
    expect(refreshLive).toHaveBeenCalledOnce();

    coordinator.reset();
    await expect(coordinator.request()).resolves.toBe('applied');
    expect(refreshLive).toHaveBeenCalledTimes(2);
  });

  it.each([
    { hasModels: true, outcome: 'skipped-has-models', requests: 0 },
    { hasModels: false, outcome: 'applied', requests: 1 },
  ])('登录已拿到实时清单，目录有模型为 $hasModels 时返回 $outcome', async ({
    hasModels, outcome, requests,
  }) => {
    const refreshLive = vi.fn(async () => true);
    const coordinator = createCodexModelBackfillCoordinator(
      makeDeps({ hasCodexModels: () => hasModels, isModelListStale: async () => true, refreshLive }),
    );

    await expect(coordinator.request({ liveModelsApplied: true })).resolves.toBe(outcome);
    expect(refreshLive).toHaveBeenCalledTimes(requests);
  });

  it('读缓存期间登录已拿到清单时，合并后的请求跳过补拉', async () => {
    let finishCacheRead!: (stale: boolean) => void;
    const cacheRead = new Promise<boolean>((resolve) => { finishCacheRead = resolve; });
    const isModelListStale = vi.fn(() => cacheRead);
    const refreshLive = vi.fn(async () => true);
    const coordinator = createCodexModelBackfillCoordinator(
      makeDeps({ hasCodexModels: () => true, isModelListStale, refreshLive }),
    );

    const startup = coordinator.request();
    await Promise.resolve();
    expect(isModelListStale).toHaveBeenCalledOnce();
    const login = coordinator.request({ liveModelsApplied: true });
    finishCacheRead(true);

    await expect(Promise.all([startup, login])).resolves.toEqual([
      'skipped-has-models', 'skipped-has-models',
    ]);
    expect(refreshLive).not.toHaveBeenCalled();
  });

  it('并发请求合并成一次拉取,不各起一个 app-server', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const refreshLive = vi.fn(async () => {
      await gate;
      return true;
    });
    const coordinator = createCodexModelBackfillCoordinator(makeDeps({ refreshLive }));

    const a = coordinator.request();
    const b = coordinator.request();
    release();
    await expect(Promise.all([a, b])).resolves.toEqual(['applied', 'applied']);
    expect(refreshLive).toHaveBeenCalledOnce();
  });

  it('真跑过 app-server 的失败到封顶就停手,reset 后恢复额度', async () => {
    const refreshLive = vi.fn(async () => false);
    const coordinator = createCodexModelBackfillCoordinator(makeDeps({ refreshLive }));

    for (let i = 0; i < CODEX_MODEL_BACKFILL_MAX_LIVE_ATTEMPTS; i += 1) {
      await expect(coordinator.request()).resolves.toBe('not-applied');
    }
    await expect(coordinator.request()).resolves.toBe('skipped-exhausted');
    expect(refreshLive).toHaveBeenCalledTimes(CODEX_MODEL_BACKFILL_MAX_LIVE_ATTEMPTS);

    coordinator.reset();
    await expect(coordinator.request()).resolves.toBe('not-applied');
    expect(refreshLive).toHaveBeenCalledTimes(CODEX_MODEL_BACKFILL_MAX_LIVE_ATTEMPTS + 1);
  });

  it('reset 作废在途那次的写回权 —— 旧账号结果不得落地', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const onApplied = vi.fn();
    const warn = vi.fn();
    const coordinator = createCodexModelBackfillCoordinator(
      makeDeps({
        refreshLive: async () => {
          await gate;
          return true;
        },
        onApplied,
        log: { info: vi.fn(), warn },
      }),
    );

    const oldAccountFlight = coordinator.request();
    coordinator.reset();
    release();
    await expect(oldAccountFlight).resolves.toBe('applied');
    expect(onApplied).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('auth boundary changed mid-flight'));
  });

  it('换代后的失败不占新边界的重试额度', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const refreshLive = vi
      .fn<() => Promise<boolean>>()
      .mockImplementationOnce(async () => {
        await gate;
        return false;
      })
      .mockResolvedValue(false);
    const coordinator = createCodexModelBackfillCoordinator(makeDeps({ refreshLive }));

    const stale = coordinator.request();
    coordinator.reset();
    release();
    await stale;

    for (let i = 0; i < CODEX_MODEL_BACKFILL_MAX_LIVE_ATTEMPTS; i += 1) {
      await expect(coordinator.request()).resolves.toBe('not-applied');
    }
    await expect(coordinator.request()).resolves.toBe('skipped-exhausted');
  });

  it('未授权抖动不会耗尽额度', async () => {
    const refreshLive = vi.fn(async () => true);
    const coordinator = createCodexModelBackfillCoordinator(
      makeDeps({ hasCodexLogin: async () => false, refreshLive }),
    );

    for (let i = 0; i < CODEX_MODEL_BACKFILL_MAX_LIVE_ATTEMPTS + 2; i += 1) {
      await expect(coordinator.request()).resolves.toBe('skipped-unauthed');
    }
    expect(refreshLive).not.toHaveBeenCalled();
  });
});

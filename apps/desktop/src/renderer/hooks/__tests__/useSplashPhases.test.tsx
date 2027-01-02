// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  envStatus: 'idle' as string,
  step: undefined as 1 | 2 | undefined,
  totalSteps: undefined as 2 | undefined,
  checkEnvironment: vi.fn(async () => undefined),
  authInitializing: false,
  mode: 'cloud' as 'cloud' | 'local',
  coverHeld: false,
  ownerBoundaryPending: false,
  updateErrorCode: undefined as string | undefined,
  hasPersistedSession: false,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/contexts/EnvCheckContext', () => ({
  useEnvCheck: () => ({
    status: mocks.envStatus,
    downloadProgress: 0,
    downloadInfo: { progress: 0 },
    updateVersion: undefined,
    step: mocks.step,
    totalSteps: mocks.totalSteps,
    resetSignal: 0,
    checkEnvironment: mocks.checkEnvironment,
  }),
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ isInitializing: mocks.authInitializing, mode: mocks.mode }),
}));

vi.mock('@/hooks/useUpdateStatus', () => ({
  useUpdateStatus: () => ({ errorCode: mocks.updateErrorCode }),
}));

vi.mock('@/contexts/AppShellCoverContext', () => ({
  useAppShellCover: () => ({
    coverHeld: mocks.coverHeld,
    startupTarget: mocks.authInitializing || mocks.coverHeld || mocks.ownerBoundaryPending ? 'splash' : 'app',
    reportLocalDbGate: () => {},
  }),
}));

import { useSplash } from '../useSplash';

describe('useSplash phase 表', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.envStatus = 'idle';
    mocks.step = undefined;
    mocks.totalSteps = undefined;
    mocks.authInitializing = false;
    mocks.mode = 'cloud';
    mocks.coverHeld = false;
    mocks.ownerBoundaryPending = false;
    mocks.updateErrorCode = undefined;
    mocks.hasPersistedSession = false;
    mocks.checkEnvironment.mockClear();
    (
      window as unknown as {
        electronAPI: {
          clientEndpoints: { websiteUrl: string };
          authHasPersistedSessionHintSync: () => boolean;
        };
        open: typeof window.open;
      }
    ).electronAPI = {
      clientEndpoints: { websiteUrl: 'https://cindy.example/download' },
      authHasPersistedSessionHintSync: () => mocks.hasPersistedSession,
    };
    window.matchMedia = vi.fn().mockReturnValue({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }) as unknown as typeof window.matchMedia;
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it.each([
    ['checking_update', 'splash_checking_update'],
    ['updating', 'splash_updating'],
    ['update_done', 'splash_update_done'],
    ['manifest_failed', 'splash_manifest_failed'],
    ['download_failed', 'splash_download_failed'],
    ['checking', 'splash_checking'],
    ['downloading', 'splash_downloading'],
    ['passed', 'splash_passed'],
    ['failed', 'splash_failed'],
  ])('envStatus=%s → phase=%s', (envStatus, expected) => {
    mocks.envStatus = envStatus;
    const { result } = renderHook(() => useSplash());
    expect(result.current.phase).toBe(expected);
  });

  it('idle 保持 init(envStatus 未进入任何分支)', () => {
    mocks.envStatus = 'idle';
    const { result } = renderHook(() => useSplash());
    expect(result.current.phase).toBe('init');
  });

  it('spawn 覆盖:update_done + updater_spawn_failed → splash_spawn_failed(Effect 2b)', () => {
    mocks.envStatus = 'update_done';
    mocks.updateErrorCode = 'updater_spawn_failed';
    const { result } = renderHook(() => useSplash());
    expect(result.current.phase).toBe('splash_spawn_failed');
    expect(result.current.showSpawnFailedDialog).toBe(true);
  });

  it('fade-out 触发:passed ∧ 3s 地板 ∧ auth 初始化完成 → fading_out → 500ms fallback → splash_done', () => {
    mocks.envStatus = 'passed';
    const { result } = renderHook(() => useSplash());
    expect(result.current.phase).toBe('splash_passed');

    act(() => {
      vi.advanceTimersByTime(2_999);
    });
    expect(result.current.phase).toBe('splash_passed');
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current.phase).toBe('fading_out');

    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(result.current.phase).toBe('splash_done');
  });

  it.each([false, true])('本地模式就绪后立即淡出，仍等待账号边界和数据库（持久会话 %s）', (persisted) => {
    mocks.mode = 'local';
    mocks.hasPersistedSession = persisted;
    mocks.envStatus = 'checking';
    const { result, rerender } = renderHook(() => useSplash());
    expect(result.current.phase).toBe('splash_checking');
    mocks.envStatus = 'passed';
    mocks.ownerBoundaryPending = true;
    rerender();
    expect(result.current.phase).toBe('splash_passed');
    mocks.ownerBoundaryPending = false;
    mocks.coverHeld = true;
    rerender();
    expect(result.current.phase).toBe('splash_passed');
    mocks.coverHeld = false;
    rerender();
    expect(result.current.phase).toBe('fading_out');
    mocks.ownerBoundaryPending = true;
    rerender();
    expect(result.current.phase).toBe('splash_passed');
  });

  it('cancels an in-flight fade when the target returns to pending and preserves environment errors', () => {
    mocks.envStatus = 'passed';
    const hook = renderHook(() => useSplash());
    act(() => vi.advanceTimersByTime(3_000));
    expect(hook.result.current.phase).toBe('fading_out');
    const oldTransitionEnd = hook.result.current.onTransitionEnd;
    mocks.ownerBoundaryPending = true;
    hook.rerender();
    act(() => {
      oldTransitionEnd({ propertyName: 'opacity' } as React.TransitionEvent);
      vi.advanceTimersByTime(1_000);
    });
    expect(hook.result.current.phase).toBe('splash_passed');
    mocks.ownerBoundaryPending = false;
    hook.rerender();
    expect(hook.result.current.phase).toBe('fading_out');
    mocks.envStatus = 'failed';
    mocks.ownerBoundaryPending = true;
    hook.rerender();
    expect(hook.result.current.phase).toBe('splash_failed');
  });

  it('已有持久会话的返回启动使用 2s 地板，仍等待真实就绪条件', () => {
    mocks.envStatus = 'passed';
    mocks.hasPersistedSession = true;
    const { result } = renderHook(() => useSplash());

    act(() => {
      vi.advanceTimersByTime(1_999);
    });
    expect(result.current.phase).toBe('splash_passed');

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current.phase).toBe('fading_out');
    expect(result.current.isReturningSession).toBe(true);

    act(() => {
      vi.advanceTimersByTime(349);
    });
    expect(result.current.phase).toBe('fading_out');
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current.phase).toBe('splash_done');
  });

  it('返回启动认证未完成时，超过 2s 仍等认证完成才淡出', () => {
    mocks.envStatus = 'passed';
    mocks.hasPersistedSession = true;
    mocks.authInitializing = true;
    const { result, rerender } = renderHook(() => useSplash());
    act(() => {
      vi.advanceTimersByTime(2_001);
    });
    expect(result.current.phase).toBe('splash_passed');
    expect(result.current.isReturningSession).toBe(true);

    mocks.authInitializing = false;
    rerender();
    expect(result.current.phase).toBe('fading_out');
  });

  it('返回启动数据库未就绪时，超过 2s 仍等主界面可画才淡出', () => {
    mocks.envStatus = 'passed';
    mocks.hasPersistedSession = true;
    mocks.coverHeld = true;
    const { result, rerender } = renderHook(() => useSplash());
    act(() => {
      vi.advanceTimersByTime(2_001);
    });
    expect(result.current.phase).toBe('splash_passed');
    expect(result.current.isReturningSession).toBe(true);

    mocks.coverHeld = false;
    rerender();
    expect(result.current.phase).toBe('fading_out');
  });

  it('三失败弹窗 booleans 与 phase 一一对应且互斥', () => {
    for (const [envStatus, key] of [
      ['manifest_failed', 'showManifestFailedDialog'],
      ['download_failed', 'showDownloadFailedDialog'],
    ] as const) {
      mocks.envStatus = envStatus;
      const { result, unmount } = renderHook(() => useSplash());
      expect(result.current[key]).toBe(true);
      expect(
        [
          result.current.showManifestFailedDialog,
          result.current.showDownloadFailedDialog,
          result.current.showSpawnFailedDialog,
        ].filter(Boolean).length,
      ).toBe(1);
      unmount();
    }
  });

  it('CTA 动作语义:manifest/download 重试 → checkEnvironment;spawn →「前往下载」window.open,不触发 retry', () => {
    mocks.envStatus = 'manifest_failed';
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null);
    const { result } = renderHook(() => useSplash());

    act(() => result.current.onRetryManifest());
    expect(mocks.checkEnvironment).toHaveBeenCalledTimes(1);

    act(() => result.current.onRetryDownload());
    expect(mocks.checkEnvironment).toHaveBeenCalledTimes(2);

    act(() => result.current.onSpawnFailedDownload());
    expect(openSpy).toHaveBeenCalledWith('https://cindy.example/download', '_blank');
    expect(mocks.checkEnvironment).toHaveBeenCalledTimes(2);
    openSpy.mockRestore();
  });

  it('onTipsClick 仅在 splash_failed 触发 checkEnvironment', () => {
    mocks.envStatus = 'checking';
    const { result, rerender } = renderHook(() => useSplash());
    act(() => result.current.onTipsClick());
    expect(mocks.checkEnvironment).not.toHaveBeenCalled();

    mocks.envStatus = 'failed';
    rerender();
    act(() => result.current.onTipsClick());
    expect(mocks.checkEnvironment).toHaveBeenCalledTimes(1);
  });

  it('downloading D 场景 (x/2) 标签进 tipsText(waking + suffix)', () => {
    mocks.envStatus = 'downloading';
    mocks.step = 1;
    mocks.totalSteps = 2;
    const { result } = renderHook(() => useSplash());
    expect(result.current.tipsText).toBe('splash.tips.waking(1/2)');
    expect(result.current.isDownloading).toBe(true);
  });
});

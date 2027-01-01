// @vitest-environment jsdom
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authState = vi.hoisted(() => ({
  owner: 'credit-vis-a',
  credit: vi.fn(),
}));

vi.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({
    dataOwnerId: authState.owner,
    dataOwnerGeneration: 1,
    mode: 'cloud',
    user: { membershipKind: 'personal' },
  }),
}));

vi.mock('../../features/billing/api', () => ({
  billingApi: { getCreditUsage: authState.credit },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts?.count !== undefined ? `${key}:${opts.count}` : key,
  }),
}));

import { BotRelativeTimestamp } from '../../features/bots/BotRelativeTimestamp';
import { installHiddenAnimationGate } from '../../lib/hiddenAnimationGate';
import { useModelAccessCreditUsageResult } from '../useModelAccessCreditUsage';
import { useXboxGamepad } from '../useXboxGamepad';

function setDocumentVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state,
  });
  document.dispatchEvent(new Event('visibilitychange'));
}

function makeCredit(available: string) {
  return {
    available,
    plan: { remaining: '0', used: '0', total: '0' },
    purchased: { remaining: available, used: '0', total: available },
    promotional: { remaining: '0', used: '0', total: '0' },
  };
}

describe('visibility-gated polling hooks and relative clock', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setDocumentVisibility('visible');
    authState.credit.mockReset();
  });

  afterEach(() => {
    cleanup();
    setDocumentVisibility('visible');
    Reflect.deleteProperty(window, 'electronAPI');
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('pauses useXboxGamepad 2s probe while hidden and probes once immediately on resume', async () => {
    let emitHidden: ((hidden: boolean) => void) | undefined;
    const probe = vi.fn(async () => {});
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        onWindowHiddenChange: (cb: (hidden: boolean) => void) => {
          emitHidden = cb;
          return () => {
            emitHidden = undefined;
          };
        },
        xboxGamepad: {
          getState: vi.fn(async () => ({ xbox: null })),
          onStateChanged: vi.fn(() => () => {}),
          probe,
          setSettings: vi.fn(),
          resetSettings: vi.fn(),
        },
      },
    });
    const disposeGate = installHiddenAnimationGate();
    try {
      const view = renderHook(() => useXboxGamepad({ family: 'xbox', watchConnection: true }));
      await act(async () => {});
      expect(probe).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(probe).toHaveBeenCalledTimes(2);

      await act(async () => {
        setDocumentVisibility('hidden');
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(probe).toHaveBeenCalledTimes(2);

      await act(async () => {
        setDocumentVisibility('visible');
      });
      expect(probe).toHaveBeenCalledTimes(3);

      await act(async () => {
        emitHidden?.(true);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000);
      });
      expect(probe).toHaveBeenCalledTimes(3);

      await act(async () => {
        emitHidden?.(false);
      });
      expect(probe).toHaveBeenCalledTimes(4);

      view.unmount();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000);
      });
      expect(probe).toHaveBeenCalledTimes(4);
    } finally {
      disposeGate();
    }
  });

  it('pauses useModelAccessCreditUsage polling while hidden and catches up only after the interval elapses', async () => {
    let emitHidden: ((hidden: boolean) => void) | undefined;
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        onWindowHiddenChange: (cb: (hidden: boolean) => void) => {
          emitHidden = cb;
          return () => {
            emitHidden = undefined;
          };
        },
      },
    });
    authState.owner = 'credit-vis-b';
    authState.credit.mockResolvedValue(makeCredit('42'));
    const disposeGate = installHiddenAnimationGate();
    try {
      setDocumentVisibility('hidden');
      const view = renderHook(() => useModelAccessCreditUsageResult(true));
      await act(async () => {});
      expect(authState.credit).not.toHaveBeenCalled();

      await act(async () => {
        setDocumentVisibility('visible');
      });
      expect(authState.credit).toHaveBeenCalledTimes(1);
      expect(view.result.current.usage?.available).toBe('42');

      await act(async () => {
        emitHidden?.(true);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20_000);
      });
      expect(authState.credit).toHaveBeenCalledTimes(1);

      await act(async () => {
        emitHidden?.(false);
      });
      expect(authState.credit).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(40_000);
      });
      expect(authState.credit).toHaveBeenCalledTimes(2);

      await act(async () => {
        emitHidden?.(true);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      expect(authState.credit).toHaveBeenCalledTimes(2);

      await act(async () => {
        emitHidden?.(false);
      });
      expect(authState.credit).toHaveBeenCalledTimes(3);

      view.unmount();
    } finally {
      disposeGate();
    }
  });

  it('updates BotRelativeTimestamp without re-rendering its parent and pauses the 30s clock while hidden', async () => {
    let emitHidden: ((hidden: boolean) => void) | undefined;
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        onWindowHiddenChange: (cb: (hidden: boolean) => void) => {
          emitHidden = cb;
          return () => {
            emitHidden = undefined;
          };
        },
      },
    });
    const disposeGate = installHiddenAnimationGate();
    try {
      vi.setSystemTime(10_000_000);
      const messageAt = 10_000_000 - 30_000;
      let parentRenders = 0;

      function ParentContainer() {
        parentRenders += 1;
        return (
          <span data-testid="ts">
            <BotRelativeTimestamp timestampAt={messageAt} />
          </span>
        );
      }

      render(<ParentContainer />);
      expect(parentRenders).toBe(1);
      expect(screen.getByTestId('ts').textContent).toBe('now');

      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(screen.getByTestId('ts').textContent).toBe('ccAgent.time.relative.minute:1');
      expect(parentRenders).toBe(1);

      await act(async () => {
        emitHidden?.(true);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(180_000);
      });
      expect(screen.getByTestId('ts').textContent).toBe('ccAgent.time.relative.minute:1');
      expect(parentRenders).toBe(1);

      await act(async () => {
        emitHidden?.(false);
      });
      expect(screen.getByTestId('ts').textContent).toBe('ccAgent.time.relative.minute:4');
      expect(parentRenders).toBe(1);
    } finally {
      disposeGate();
    }
  });
});

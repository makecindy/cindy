// @vitest-environment jsdom
import { createElement, StrictMode, type ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useCrossAgentMigrationDialog } from '../useCrossAgentConvertPrompt';

const mocks = vi.hoisted(() => ({
  stepListeners: new Set<(ev: CrossAgentStepEvent) => void>(),
  convert: vi.fn(),
  toastSuccess: vi.fn(),
  toastWarning: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn() }),
}));

vi.mock('@/lib/toast', () => ({
  toast: {
    success: mocks.toastSuccess,
    warning: mocks.toastWarning,
    error: mocks.toastError,
  },
}));

vi.mock('@/lib/crossAgentConvertService', () => ({
  crossAgentConvertService: {
    convert: (...args: unknown[]) => mocks.convert(...args),
    onStep: (cb: (ev: CrossAgentStepEvent) => void) => {
      mocks.stepListeners.add(cb);
      return () => mocks.stepListeners.delete(cb);
    },
  },
}));

const mcpItem: CrossAgentMigrationItem = {
  id: 'mcp:0',
  kind: 'mcp',
  direction: 'to-codex',
  label: 'MCP',
  source: '/project/.mcp.json',
  target: '/project/.codex/config.toml',
};

function emitStep(ev: CrossAgentStepEvent): void {
  for (const listener of mocks.stepListeners) listener(ev);
}

describe('useCrossAgentMigrationDialog', () => {
  beforeEach(() => {
    mocks.stepListeners.clear();
    mocks.convert.mockReset();
    mocks.toastSuccess.mockReset();
    mocks.toastWarning.mockReset();
    mocks.toastError.mockReset();
  });

  it('shows warning toast once for active conversion manual-action steps and ignores outside events under StrictMode', async () => {
    let resolveConvert!: (summary: { total: number; successCount: number; skippedCount: number; failedCount: number }) => void;
    mocks.convert.mockImplementation(
      () => new Promise((resolve) => {
        resolveConvert = resolve;
      }),
    );

    const wrapper = ({ children }: { children: ReactNode }) => createElement(StrictMode, null, children);
    const { result } = renderHook(() => useCrossAgentMigrationDialog(), { wrapper });

    act(() => {
      emitStep({ itemId: 'mcp:0', status: 'success', detail: 'other-window-idle', needsManualAction: true });
    });
    expect(mocks.toastWarning).not.toHaveBeenCalled();

    let flowPromise!: Promise<void>;
    act(() => {
      flowPromise = result.current.runMigrationFlow([mcpItem]);
    });
    act(() => {
      emitStep({ itemId: 'mcp:0', status: 'success', detail: 'other-window-asking', needsManualAction: true });
    });
    expect(mocks.toastWarning).not.toHaveBeenCalled();

    act(() => {
      result.current.onConfirm();
    });
    const detail = '新增 1 个 server（需手动处理请求头: mixed）';
    act(() => {
      emitStep({ itemId: 'agents-md:0', status: 'success', detail: 'unrelated-item', needsManualAction: true });
      emitStep({ itemId: 'mcp:0', status: 'success', detail, needsManualAction: true });
      emitStep({ itemId: 'mcp:0', status: 'success', detail, needsManualAction: true });
    });
    expect(mocks.toastWarning).toHaveBeenCalledTimes(1);
    expect(mocks.toastWarning).toHaveBeenCalledWith(detail);

    await act(async () => {
      resolveConvert({ total: 1, successCount: 1, skippedCount: 0, failedCount: 0 });
      await flowPromise;
    });
    act(() => {
      emitStep({ itemId: 'mcp:0', status: 'success', detail: 'stale-after-finish', needsManualAction: true });
    });
    expect(mocks.toastWarning).toHaveBeenCalledTimes(1);
  });
});

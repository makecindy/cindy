// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useCrossAgentMigrationDialog } from '../useCrossAgentConvertPrompt';

const mocks = vi.hoisted(() => ({
  stepListeners: new Set<(ev: CrossAgentStepEvent) => void>(),
  convert: vi.fn(),
  toastSuccess: vi.fn(),
  toastWarning: vi.fn(),
  toastError: vi.fn(),
  logError: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, args?: Record<string, unknown>) =>
      args ? `${key}:${JSON.stringify(args)}` : key,
  }),
}));

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ error: mocks.logError, warn: vi.fn(), info: vi.fn() }),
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

function emitStep(ev: CrossAgentStepEvent): void {
  for (const listener of mocks.stepListeners) listener(ev);
}

const mcpItem: CrossAgentMigrationItem = {
  id: 'mcp:0',
  kind: 'mcp',
  direction: 'to-codex',
  label: '.mcp.json -> .codex/config.toml',
  source: '/project/.mcp.json',
  target: '/project/.codex/config.toml',
};

const agentsMdItem: CrossAgentMigrationItem = {
  id: 'agents-md:0',
  kind: 'agents-md',
  direction: 'to-codex',
  label: 'CLAUDE.md -> AGENTS.md',
  source: '/project/CLAUDE.md',
  target: '/project/AGENTS.md',
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.stepListeners.clear();
});

describe('useCrossAgentMigrationDialog', () => {
  it('shows a warning toast listing only MCP server and header names when manual headers are required', async () => {
    mocks.convert.mockImplementation(async () => {
      emitStep({ itemId: mcpItem.id, status: 'running' });
      emitStep({
        itemId: mcpItem.id,
        status: 'success',
        detail: '新增 1 个 server（以下请求头需要手动处理: defaultExpr.Authorization, defaultExpr.X-Key）',
        manualHeaders: ['defaultExpr.Authorization', 'defaultExpr.X-Key'],
        target: mcpItem.target,
      });
      return { total: 1, successCount: 1, skippedCount: 0, failedCount: 0 };
    });

    const { result } = renderHook(() => useCrossAgentMigrationDialog());
    let flow!: Promise<void>;
    act(() => {
      flow = result.current.runMigrationFlow([mcpItem]);
    });
    expect(result.current.open).toBe(true);
    expect(result.current.phase).toBe('asking');

    await act(async () => {
      result.current.onConfirm();
      await flow;
    });

    expect(result.current.open).toBe(false);
    expect(result.current.phase).toBe('closed');
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    expect(mocks.toastWarning).toHaveBeenCalledTimes(1);
    const message = String(mocks.toastWarning.mock.calls[0]?.[0] ?? '');
    expect(message).toContain('logic.toasts.migrationDoneAll');
    expect(message).toContain('logic.toasts.migrationManualHeadersSuffix');
    expect(message).toContain('defaultExpr.Authorization, defaultExpr.X-Key');
    expect(message).not.toContain('fallback-secret');
    expect(message).not.toContain('${');
  });

  it('includes manual header names in the partial-failure warning toast when another step fails', async () => {
    mocks.convert.mockImplementation(async () => {
      emitStep({
        itemId: mcpItem.id,
        status: 'success',
        detail: '新增 1 个 server（以下请求头需要手动处理: billing.X-Api-Key）',
        manualHeaders: ['billing.X-Api-Key'],
        target: mcpItem.target,
      });
      emitStep({ itemId: agentsMdItem.id, status: 'failed', detail: 'EACCES' });
      return { total: 2, successCount: 1, skippedCount: 0, failedCount: 1 };
    });

    const { result } = renderHook(() => useCrossAgentMigrationDialog());
    let flow!: Promise<void>;
    act(() => {
      flow = result.current.runMigrationFlow([mcpItem, agentsMdItem]);
    });

    await act(async () => {
      result.current.onConfirm();
      await flow;
    });

    expect(mocks.toastSuccess).not.toHaveBeenCalled();
    expect(mocks.toastWarning).toHaveBeenCalledTimes(1);
    const message = String(mocks.toastWarning.mock.calls[0]?.[0] ?? '');
    expect(message).toContain('logic.toasts.migrationPartial');
    expect(message).toContain('logic.toasts.migrationManualHeadersSuffix');
    expect(message).toContain('billing.X-Api-Key');
  });

  it('keeps the existing success toast unchanged when no manual headers are required', async () => {
    mocks.convert.mockImplementation(async () => {
      emitStep({ itemId: mcpItem.id, status: 'success', detail: '新增 1 个 server' });
      return { total: 1, successCount: 1, skippedCount: 0, failedCount: 0 };
    });

    const { result } = renderHook(() => useCrossAgentMigrationDialog());
    let flow!: Promise<void>;
    act(() => {
      flow = result.current.runMigrationFlow([mcpItem]);
    });

    await act(async () => {
      result.current.onConfirm();
      await flow;
    });

    expect(mocks.toastWarning).not.toHaveBeenCalled();
    expect(mocks.toastSuccess).toHaveBeenCalledTimes(1);
    const message = String(mocks.toastSuccess.mock.calls[0]?.[0] ?? '');
    expect(message).toContain('logic.toasts.migrationDoneAll');
    expect(message).not.toContain('migrationManualHeadersSuffix');
  });

  it('ignores manual-header step events from another project with the same item id and clears state between runs', async () => {
    mocks.convert
      .mockImplementationOnce(async () => {
        emitStep({
          itemId: mcpItem.id,
          status: 'success',
          detail: '新增 1 个 server（以下请求头需要手动处理: first.Authorization）',
          manualHeaders: ['first.Authorization'],
          target: mcpItem.target,
        });
        return { total: 1, successCount: 1, skippedCount: 0, failedCount: 0 };
      })
      .mockImplementationOnce(async () => {
        emitStep({
          itemId: agentsMdItem.id,
          status: 'success',
          manualHeaders: ['foreign.Secret-Header'],
          target: '/other-project/.codex/config.toml',
        });
        emitStep({ itemId: agentsMdItem.id, status: 'success', detail: 'ok' });
        return { total: 1, successCount: 1, skippedCount: 0, failedCount: 0 };
      });

    const { result } = renderHook(() => useCrossAgentMigrationDialog());

    let flow1!: Promise<void>;
    act(() => {
      flow1 = result.current.runMigrationFlow([mcpItem]);
    });
    await act(async () => {
      result.current.onConfirm();
      await flow1;
    });
    expect(mocks.toastWarning).toHaveBeenCalledTimes(1);

    let flow2!: Promise<void>;
    act(() => {
      flow2 = result.current.runMigrationFlow([agentsMdItem]);
    });
    await act(async () => {
      result.current.onConfirm();
      await flow2;
    });
    expect(mocks.toastWarning).toHaveBeenCalledTimes(1);
    expect(mocks.toastSuccess).toHaveBeenCalledTimes(1);
    expect(String(mocks.toastSuccess.mock.calls[0]?.[0] ?? '')).not.toContain('first.Authorization');
    expect(String(mocks.toastSuccess.mock.calls[0]?.[0] ?? '')).not.toContain('foreign.Secret-Header');
  });

  it('still lists manual header names when the step event arrives after the convert result', async () => {
    mocks.convert.mockResolvedValue({ total: 1, successCount: 1, skippedCount: 0, failedCount: 0 });

    const { result } = renderHook(() => useCrossAgentMigrationDialog());
    let flow!: Promise<void>;
    act(() => {
      flow = result.current.runMigrationFlow([mcpItem]);
    });
    await act(async () => {
      result.current.onConfirm();
      await flow;
    });
    expect(mocks.toastSuccess).toHaveBeenCalledTimes(1);
    expect(mocks.toastWarning).not.toHaveBeenCalled();

    act(() => {
      emitStep({
        itemId: mcpItem.id,
        status: 'success',
        manualHeaders: ['late.Authorization'],
        target: mcpItem.target,
      });
    });
    expect(mocks.toastWarning).toHaveBeenCalledTimes(1);
    expect(String(mocks.toastWarning.mock.calls[0]?.[0] ?? '')).toContain('late.Authorization');
  });
});

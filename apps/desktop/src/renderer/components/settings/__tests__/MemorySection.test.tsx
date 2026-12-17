// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/lib/toast';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string, options?: { resetAt?: string }) => options?.resetAt ? `${key}: ${options.resetAt}` : key,
    i18n: { language: 'en', resolvedLanguage: 'zh-CN' },
  }),
}));
vi.mock('@/components/ui/tooltip', () => ({ Tip: ({ children }: { children: React.ReactNode }) => children }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: async () => false }),
}));

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { MemorySection } from '../MemorySection';

const CLAUDE = 'settings.memory.agents.claude-code.label';
const CODEX = 'settings.memory.agents.codex.label';
const state = { isCustomized: false, customizedKeys: [], defaults: { maker: true, claudeCode: true, codex: true } };
const poolLimit = '[SUBSCRIPTION_POOL_MODEL_LIMITED] Subscription usage limit for this model';
const resetAt = Date.UTC(2099, 0, 17, 9, 30);
const localizedReset = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(resetAt);
const ordinary429 = `Unexpected request failure (HTTP 429)\nresetAtMs=${resetAt}`;
const loginFailure = '[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] Subscription login required';

describe('MemorySection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setDataOwnerGeneration('memory-section-test', 1);
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        maker: {
          memoryGet: vi.fn(async () => ({ enabled: true, source: 'host-runtime' })),
          memoryGetSettings: vi.fn(async () => ({ maker: true, claudeCode: true, codex: true })),
          memoryGetSettingsState: vi.fn(async () => ({ maker: true, claudeCode: true, codex: true, ...state })),
          makerMemorySetEnabled: vi.fn(async () => ({ effective: 'next-session', codexRestartDeferred: false, ...state })),
          memoryTidyRun: vi.fn(),
        },
      },
    });
  });

  it('shows the Claude Code and Codex rows only while Cindy memory is off', async () => {
    render(<MemoryRouter><MemorySection /></MemoryRouter>);
    expect(await screen.findByText('settings.memory.maker.label')).toBeTruthy();
    expect(screen.queryByText(CLAUDE)).toBeNull();
    expect(screen.queryByText(CODEX)).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByLabelText('settings.memory.maker.toggleAria'));
    });
    await waitFor(() => expect(screen.getByText(CLAUDE)).toBeTruthy());
    expect(screen.getByText(CODEX)).toBeTruthy();
    expect(window.electronAPI.maker.makerMemorySetEnabled).toHaveBeenCalledWith(false);

    await act(async () => {
      fireEvent.click(screen.getByLabelText('settings.memory.maker.toggleAria'));
    });
    await waitFor(() => expect(screen.queryByText(CLAUDE)).toBeNull());
    expect(screen.queryByText(CODEX)).toBeNull();
  });

  it.each([
    ['pool limit with reset', `${poolLimit}\nresetAtMs=${resetAt}`, `subscriptionAccounts.quotaExhausted chat.subscriptionAccountError.poolRetryUntil: ${localizedReset}`],
    ['pool limit without reset', poolLimit, 'subscriptionAccounts.quotaExhausted'],
    ['ordinary 429', ordinary429, ordinary429],
    ['subscription login failure', loginFailure, loginFailure],
  ])('shows the tidy failure for %s', async (_name, summary, expected) => {
    vi.mocked(window.electronAPI.maker.memoryTidyRun).mockResolvedValueOnce({ outcome: 'error', summary, touchedBots: [] });
    render(<MemoryRouter><MemorySection /></MemoryRouter>);

    fireEvent.click(await screen.findByRole('button', { name: 'settings.memory.tidy.runNow' }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledExactlyOnceWith(expected));
    expect(window.electronAPI.maker.memoryTidyRun).toHaveBeenCalledTimes(1);
  });
});

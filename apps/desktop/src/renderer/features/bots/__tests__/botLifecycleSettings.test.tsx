// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';

import { runBotLifecycleAction, type BotProfile } from '../botStore';
import { BotLifecycleSettings } from '../BotLifecycleSettings';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(async () => true) }),
}));

vi.mock('../botStore', async (importOriginal) => {
  const original = await importOriginal<typeof import('../botStore')>();
  return { ...original, runBotLifecycleAction: vi.fn() };
});

function bot(status: BotProfile['status']): BotProfile {
  return {
    id: 'bot-1',
    name: 'Helper',
    description: '',
    avatar: '🤖',
    avatarColor: 'violet',
    enabled: true,
    status,
    skills: [],
    capabilities: {
      model: 'test-model',
      effort: '',
      fastMode: false,
      harness: 'pi',
      modelChain: [
        { harness: 'pi', model: 'test-model', providerId: null, effort: '', fastMode: false },
      ],
      skillMode: 'inherit',
      skillsExcluded: [],
      toolsetMode: 'inherit',
      toolsets: [],
      mcpMode: 'inherit',
      mcpServers: [],
      memory: true,
      permissions: 'ask',
    },
    createdAt: 1,
    sessions: [],
  };
}

beforeEach(() => {
  vi.mocked(runBotLifecycleAction).mockReset();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      localDb: {
        bots: {
          health: vi.fn(async () => null),
          lifecycleEvents: vi.fn(async () => []),
          searchHistory: vi.fn(async () => ({ results: [] })),
        },
      },
    },
  });
});

afterEach(cleanup);

describe('BotLifecycleSettings v1 actions', () => {
  it('restarts from settings with pending and success feedback and no confirmation', async () => {
    let finish!: () => void;
    vi.mocked(runBotLifecycleAction).mockImplementation(() => new Promise((resolve) => {
      finish = () => resolve({ botId: 'bot-1', action: 'restart', status: 'active',
        affected: { sessions: 1, routes: 0, automations: 0, delegations: 0, deliveries: 0, worktrees: 0 } });
    }));
    render(<MemoryRouter><BotLifecycleSettings bot={bot('active')} onOpenSession={vi.fn()} /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'bots.lifecycle.restart' }));
    expect(runBotLifecycleAction).toHaveBeenCalledWith({ botId: 'bot-1', action: 'restart' });
    const pending = screen.getByRole('button', { name: 'bots.lifecycle.restarting' }) as HTMLButtonElement;
    expect(pending.disabled).toBe(true);
    fireEvent.click(pending);
    expect(runBotLifecycleAction).toHaveBeenCalledOnce();
    finish();
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('bots.lifecycle.restarted'));
  });

  it('keeps restart available after a failed attempt', async () => {
    vi.mocked(runBotLifecycleAction).mockRejectedValueOnce(new Error('unavailable'));
    render(<MemoryRouter><BotLifecycleSettings bot={bot('active')} onOpenSession={vi.fn()} /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'bots.lifecycle.restart' }));
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect((screen.getByRole('button', { name: 'bots.lifecycle.restart' }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('renders history search on its own settings page', async () => {
    render(<MemoryRouter><BotLifecycleSettings bot={bot('active')} onOpenSession={vi.fn()} /></MemoryRouter>);
    const restart = screen.getByRole('button', { name: 'bots.lifecycle.restart' });
    expect(restart.closest('details')).toBeNull();
    expect(screen.getByRole('textbox', { name: 'bots.historySearch.title' })).toBeTruthy();
    fireEvent.change(screen.getByRole('textbox', { name: 'bots.historySearch.title' }), { target: { value: 'project' } });
    fireEvent.click(screen.getByRole('button', { name: 'bots.historySearch.search' }));
    await waitFor(() => expect(screen.getByText('bots.historySearch.empty')).toBeTruthy());
    expect(window.electronAPI.localDb.bots.searchHistory).toHaveBeenCalledWith({ botId: 'bot-1', query: 'project', limit: 20 });
  });

  it('submits the history search from the form and clears the last result with the clear button', async () => {
    render(<MemoryRouter><BotLifecycleSettings bot={bot('active')} onOpenSession={vi.fn()} /></MemoryRouter>);
    const box = screen.getByRole('textbox', { name: 'bots.historySearch.title' }) as HTMLInputElement;
    fireEvent.change(box, { target: { value: 'project' } });
    fireEvent.submit(box.form!);
    await waitFor(() => expect(screen.getByText('bots.historySearch.empty')).toBeTruthy());
    expect(window.electronAPI.localDb.bots.searchHistory).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'commonUi.clearSearch' }));
    expect(box.value).toBe('');
    expect(screen.queryByText('bots.historySearch.empty')).toBeNull();
    expect(document.activeElement).toBe(box);
    expect(window.electronAPI.localDb.bots.searchHistory).toHaveBeenCalledTimes(1);
  });

  it.each(['resolve', 'reject'] as const)(
    'drops a pending history search cleared before it returns (%s)',
    async (outcome) => {
      let settle!: () => void;
      vi.mocked(window.electronAPI.localDb.bots.searchHistory).mockImplementation(
        () =>
          new Promise((resolve, reject) => {
            settle = () =>
              outcome === 'resolve' ? resolve({ results: [] } as never) : reject(new Error('offline'));
          }),
      );
      render(<MemoryRouter><BotLifecycleSettings bot={bot('active')} onOpenSession={vi.fn()} /></MemoryRouter>);
      const box = screen.getByRole('textbox', { name: 'bots.historySearch.title' }) as HTMLInputElement;
      fireEvent.change(box, { target: { value: 'project' } });
      fireEvent.submit(box.form!);
      await waitFor(() => expect(screen.getByRole('button', { name: 'bots.historySearch.searching' })).toBeTruthy());

      fireEvent.click(screen.getByRole('button', { name: 'commonUi.clearSearch' }));
      expect(box.value).toBe('');
      expect(screen.getByRole('button', { name: 'bots.historySearch.search' })).toBeTruthy();

      await act(async () => {
        settle();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.queryByText('bots.historySearch.empty')).toBeNull();
      expect(screen.queryByText('bots.historySearch.failed')).toBeNull();
      expect(screen.queryByRole('button', { name: 'bots.historySearch.searching' })).toBeNull();
      expect(screen.getByRole('button', { name: 'bots.historySearch.search' })).toBeTruthy();
    },
  );

  const priorSearchResult = {
    results: [{
      session: { id: 'invoice-task', title: 'Invoice history', updatedAt: '2026-12-01T01:20:00Z' },
      contentHit: null,
    }],
  } as Awaited<ReturnType<typeof window.electronAPI.localDb.bots.searchHistory>>;

  it('clears completed search results with the keyboard and keeps archived history', async () => {
    const user = userEvent.setup();
    const search = vi.mocked(window.electronAPI.localDb.bots.searchHistory);
    search.mockResolvedValueOnce(priorSearchResult);
    const profile: BotProfile = {
      ...bot('active'),
      sessions: [{ id: 'archive', title: 'Archived conversation', kind: 'history', updatedAt: 2 }],
    };
    render(<MemoryRouter><BotLifecycleSettings bot={profile} mode="history" onOpenSession={vi.fn()} /></MemoryRouter>);
    const box = screen.getByRole<HTMLInputElement>('textbox', { name: 'bots.historySearch.title' });

    await user.type(box, 'invoice{Enter}');
    await screen.findByRole('button', { name: /Invoice history/ });
    await user.keyboard('{Control>}a{/Control}{Backspace}');

    expect(box.value).toBe('');
    expect(screen.queryByRole('button', { name: /Invoice history/ })).toBeNull();
    expect(screen.getByRole('button', { name: /Archived conversation/ })).toBeTruthy();
    expect(document.activeElement).toBe(box);
    expect(search).toHaveBeenCalledOnce();
  });

  it.each(['resolve', 'reject'] as const)('ignores a pending history search after keyboard clear (%s)', async (outcome) => {
    const user = userEvent.setup();
    const search = vi.mocked(window.electronAPI.localDb.bots.searchHistory);
    const pending = Promise.withResolvers<typeof priorSearchResult>();
    search.mockReturnValueOnce(pending.promise);
    render(<MemoryRouter><BotLifecycleSettings bot={bot('active')} mode="history" onOpenSession={vi.fn()} /></MemoryRouter>);
    const box = screen.getByRole<HTMLInputElement>('textbox', { name: 'bots.historySearch.title' });

    await user.type(box, 'invoice{Enter}');
    expect(screen.getByRole('button', { name: 'bots.historySearch.searching' })).toBeTruthy();
    await user.keyboard('{Control>}a{/Control}{Backspace}');
    expect(box.value).toBe('');
    await act(async () => {
      if (outcome === 'resolve') pending.resolve(priorSearchResult);
      else pending.reject(new Error('offline'));
    });

    expect(screen.queryByRole('button', { name: /Invoice history/ })).toBeNull();
    expect(screen.queryByText('bots.historySearch.failed')).toBeNull();
    expect(screen.queryByRole('button', { name: 'bots.historySearch.searching' })).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'bots.historySearch.search' }).disabled).toBe(true);
    expect(search).toHaveBeenCalledOnce();
  });

  it('treats whitespace as clear and only searches when the user submits a keyword', async () => {
    const user = userEvent.setup();
    const search = vi.mocked(window.electronAPI.localDb.bots.searchHistory);
    search.mockResolvedValueOnce(priorSearchResult);
    render(<MemoryRouter><BotLifecycleSettings bot={bot('active')} mode="history" onOpenSession={vi.fn()} /></MemoryRouter>);
    const box = screen.getByRole<HTMLInputElement>('textbox', { name: 'bots.historySearch.title' });

    await user.type(box, 'invoice');
    expect(search).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'bots.historySearch.search' }));
    await screen.findByRole('button', { name: /Invoice history/ });
    await user.click(box);
    await user.keyboard('{Control>}a{/Control}   ');

    expect(box.value).toBe('   ');
    expect(screen.queryByRole('button', { name: /Invoice history/ })).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'bots.historySearch.search' }).disabled).toBe(true);
    expect(search).toHaveBeenCalledExactlyOnceWith({ botId: 'bot-1', query: 'invoice', limit: 20 });
  });

  it('offers deletion and restart without a pause action', async () => {
    render(
      <MemoryRouter>
        <BotLifecycleSettings bot={bot('active')} onOpenSession={vi.fn()} />
      </MemoryRouter>,
    );

    expect(screen.queryByRole('button', { name: 'bots.lifecycle.pause' })).toBeNull();
    expect(screen.getByRole('button', { name: 'bots.lifecycle.deleteTitle' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'bots.lifecycle.archive' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'bots.lifecycle.restore' })).toBeNull();
  });

  it('allows deleting a legacy stopped teammate but does not offer restart', async () => {
    render(
      <MemoryRouter>
        <BotLifecycleSettings bot={bot('archived')} onOpenSession={vi.fn()} />
      </MemoryRouter>,
    );

    expect(screen.getByRole('button', { name: 'bots.lifecycle.deleteTitle' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'bots.lifecycle.restart' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'bots.lifecycle.pause' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'bots.lifecycle.resume' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'bots.lifecycle.restore' })).toBeNull();
  });
});

it('only deletes after confirmation and purges local project and worktrees by default', async () => {
  vi.mocked(runBotLifecycleAction).mockResolvedValueOnce({
    botId: 'bot-1',
    action: 'delete',
    status: 'deleted',
    affected: { sessions: 0, routes: 0, automations: 0, delegations: 0, deliveries: 0, worktrees: 0 },
  });
  const deleted = vi.fn();
  render(<MemoryRouter><BotLifecycleSettings bot={bot('active')} mode="actions" onDeleted={deleted} onOpenSession={vi.fn()} /></MemoryRouter>);
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'bots.lifecycle.deleteTitle' }));
  await screen.findByRole('alertdialog');
  expect(runBotLifecycleAction).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'bots.lifecycle.delete' }));
  await waitFor(() => expect(deleted).toHaveBeenCalledWith('bot-1'));
  expect(runBotLifecycleAction).toHaveBeenCalledWith({
    botId: 'bot-1',
    action: 'delete',
    confirmName: 'Helper',
    keepLocalProject: false,
    keepTaskHistory: false,
    worktreeDisposition: 'recycle',
  });
});
it('does not restart when a pending settings save cannot finish', async () => {
  render(<MemoryRouter><BotLifecycleSettings bot={bot('active')} mode="actions" beforeAction={async () => false} onOpenSession={vi.fn()} /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: 'bots.lifecycle.restart' }));
  await waitFor(() => expect((screen.getByRole('button', { name: 'bots.lifecycle.restart' }) as HTMLButtonElement).disabled).toBe(false));
  expect(runBotLifecycleAction).not.toHaveBeenCalled();
});

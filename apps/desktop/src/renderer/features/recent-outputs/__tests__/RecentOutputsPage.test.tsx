// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RecentOutputItem, RecentOutputsPage as Page } from '../../../../shared/recentOutputs';

const mocks = vi.hoisted(() => ({
  recentOutputs: vi.fn(),
  navigate: vi.fn(),
  toastError: vi.fn(),
  openPath: vi.fn(),
  running: new Set<string>() as ReadonlySet<string>,
  owner: 'owner-1',
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, string>) =>
      values ? `${key}:${Object.values(values).join(',')}` : key,
    i18n: { language: 'en' },
  }),
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => mocks.navigate }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ dataOwnerId: mocks.owner }) }));
vi.mock('@/hooks/useSessionRunningStatus', () => ({
  useSessionRunningStatus: () => ({ runningSessionIds: mocks.running }),
}));
vi.mock('@/lib/messageService', () => ({ recentOutputs: mocks.recentOutputs }));
vi.mock('@/lib/orcaSessionIdentity', () => ({
  resolveSessionRoute: async (id: string) => `/cc-agent/${id}`,
}));
vi.mock('@/lib/toast', () => ({ toast: { error: mocks.toastError, success: vi.fn() } }));
vi.mock('@/components/chat/useFileChipContextMenu', () => ({
  useFileChipContextMenu: () => ({ onContextMenu: vi.fn(), openAt: vi.fn(), onActivate: vi.fn(), menu: null }),
}));
vi.mock('@/components/ui/tooltip', () => ({ Tip: ({ children }: { children: React.ReactNode }) => children }));

import { RecentOutputsPage } from '../RecentOutputsPage';

let reveal: (() => void) | null = null;

function output(name: string, fields: Partial<RecentOutputItem> = {}): RecentOutputItem {
  return {
    key: `/garden/${name}`, path: `/garden/${name}`, name, createdAt: 1_760_000_000_000, missing: false,
    delivered: false, sessionId: 'garden', sessionTitle: 'Garden plan',
    anchor: { messageId: 'ask', messageClientId: 'c-ask' }, ...fields,
  };
}

function page(items: RecentOutputItem[], nextCursor: Page['nextCursor'] = null): Page {
  return { items, supersededKeys: [], nextCursor };
}

async function settle(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  mocks.recentOutputs.mockReset();
  mocks.navigate.mockReset();
  mocks.toastError.mockReset();
  mocks.openPath.mockReset().mockResolvedValue({ success: true });
  mocks.running = new Set();
  reveal = null;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
      reveal = () => callback([{ isIntersecting: true }]);
    }
    observe() {}
    disconnect() {
      reveal = null;
    }
  });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { openPath: mocks.openPath } });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('RecentOutputsPage', () => {
  it('opens a file and jumps to the request behind it', async () => {
    mocks.recentOutputs.mockResolvedValue(page([output('plan.pdf')]));
    render(<RecentOutputsPage />);
    await settle();

    fireEvent.click(screen.getByRole('button', { name: 'plan.pdf' }));
    await settle();
    expect(mocks.openPath).toHaveBeenCalledWith('/garden/plan.pdf');
    expect(mocks.toastError).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'recentOutputs.openTaskNamed:Garden plan' }));
    await settle();
    expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/garden', { state: { searchJump: {
      kind: 'conversation-search', sessionId: 'garden', messageId: 'ask', messageClientId: 'c-ask',
    } } });
  });

  it('shows a missing file as text that still leads to its task', async () => {
    mocks.recentOutputs.mockResolvedValue(page([output('old.csv', { missing: true })]));
    render(<RecentOutputsPage />);
    await settle();

    expect(screen.queryByRole('button', { name: 'old.csv' })).toBeNull();
    expect(screen.getByText('old.csv')).toBeTruthy();
    expect(screen.getByText('recentOutputs.missing')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'recentOutputs.openTaskNamed:Garden plan' })).toBeTruthy();
  });

  it('says so when a file cannot be opened and marks it once it is gone', async () => {
    mocks.recentOutputs.mockResolvedValueOnce(page([output('plan.pdf')]));
    mocks.openPath.mockResolvedValue({ success: false, error: 'internal detail' });
    render(<RecentOutputsPage />);
    await settle();
    mocks.recentOutputs.mockResolvedValueOnce(page([output('plan.pdf', { missing: true })]));

    fireEvent.click(screen.getByRole('button', { name: 'plan.pdf' }));
    await settle();

    expect(mocks.toastError).toHaveBeenCalledWith('recentOutputs.openFailed:plan.pdf');
    expect(screen.getByText('recentOutputs.missing')).toBeTruthy();
  });

  it('tells an empty list, an empty search and a failure apart', async () => {
    mocks.recentOutputs.mockResolvedValue(page([]));
    render(<RecentOutputsPage />);
    expect(screen.queryByText('recentOutputs.emptyTitle')).toBeNull();
    await settle();
    expect(screen.getByText('recentOutputs.emptyTitle')).toBeTruthy();

    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'poster' } });
    await settle(200);
    expect(mocks.recentOutputs).toHaveBeenLastCalledWith({ limit: 40, before: null, query: 'poster' });
    expect(screen.getByText('recentOutputs.noMatch:poster')).toBeTruthy();

    mocks.recentOutputs.mockRejectedValueOnce(new Error('internal detail'));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'map' } });
    await settle(200);
    expect(screen.getByRole('alert').textContent).toContain('recentOutputs.loadFailed');
    expect(screen.queryByText(/internal detail/)).toBeNull();

    mocks.recentOutputs.mockResolvedValue(page([output('map.png')]));
    fireEvent.click(screen.getByRole('button', { name: 'commonUi.retry' }));
    await settle();
    expect(screen.getByRole('button', { name: 'map.png' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps looking through older history on its own, then waits for scrolling', async () => {
    const cursor = { createdAt: 10, id: 'm10' };
    let answer: (value: Page) => void = () => {};
    mocks.recentOutputs
      .mockResolvedValueOnce(page([], cursor))
      .mockImplementationOnce(() => new Promise<Page>((resolve) => { answer = resolve; }));
    render(<RecentOutputsPage />);
    await settle();
    expect(screen.getByRole('status').textContent).toContain('recentOutputs.lookingBack');
    expect(screen.queryByText('recentOutputs.emptyTitle')).toBeNull();

    const many = Array.from({ length: 40 }, (_, index) => output(`week-${index}.csv`));
    await act(async () => answer(page(many, { createdAt: 5, id: 'm5' })));
    await settle();
    expect(mocks.recentOutputs).toHaveBeenCalledTimes(2);

    mocks.recentOutputs.mockResolvedValueOnce(page([output('first.csv')]));
    await act(async () => reveal?.());
    await settle();
    expect(mocks.recentOutputs).toHaveBeenLastCalledWith({ limit: 40, before: { createdAt: 5, id: 'm5' } });
    expect(screen.getByRole('button', { name: 'first.csv' })).toBeTruthy();
    expect(reveal).toBeNull();
  });

  it('picks up new files when the window returns or a task finishes, without clearing the list', async () => {
    mocks.recentOutputs.mockResolvedValue(page([output('plan.pdf')]));
    mocks.running = new Set(['garden']);
    const view = render(<RecentOutputsPage />);
    await settle();

    mocks.recentOutputs.mockResolvedValue(page([output('new.csv', { createdAt: 1_760_000_100_000 }), output('plan.pdf')]));
    fireEvent(window, new Event('focus'));
    expect(screen.getByRole('button', { name: 'plan.pdf' })).toBeTruthy();
    await settle();
    expect(screen.getByRole('button', { name: 'new.csv' })).toBeTruthy();

    mocks.recentOutputs.mockResolvedValue(page([output('final.pdf', { createdAt: 1_760_000_200_000 })]));
    mocks.running = new Set();
    view.rerender(<RecentOutputsPage />);
    await settle(1_000);
    expect(screen.getByRole('button', { name: 'final.pdf' })).toBeTruthy();
  });

  it('ignores an answer that belongs to an earlier search or account', async () => {
    const answers: ((value: Page) => void)[] = [];
    mocks.recentOutputs.mockImplementation(() => new Promise<Page>((resolve) => answers.push(resolve)));
    const view = render(<RecentOutputsPage />);
    await settle();
    mocks.owner = 'owner-2';
    view.rerender(<RecentOutputsPage />);
    await settle();
    await act(async () => answers[1]!(page([output('second.pdf')])));
    await act(async () => answers[0]!(page([output('first.pdf')])));
    await settle();
    expect(screen.getByRole('button', { name: 'second.pdf' })).toBeTruthy();
    expect(screen.queryByText('first.pdf')).toBeNull();
    mocks.owner = 'owner-1';
  });
});

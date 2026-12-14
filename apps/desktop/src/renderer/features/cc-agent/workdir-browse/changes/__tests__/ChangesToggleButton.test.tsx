// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({
  summary: { data: null as unknown, loading: false, error: null, errorCode: null, refresh: vi.fn(), setData: vi.fn() },
  useReviewDirtySummary: vi.fn(),
}));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children: ReactElement }) => children,
}));
vi.mock('@/features/right-sidebar/plugins/review/useReviewGitState', () => ({
  useReviewDirtySummary: (sessionId: string | null, deviceId: string | null) => {
    hooks.useReviewDirtySummary(sessionId, deviceId);
    return hooks.summary;
  },
}));

import { ChangesToggleButton } from '../ChangesToggleButton';

function dirty(totalFiles: number) {
  hooks.summary = {
    ...hooks.summary,
    data: {
      sessionId: 's1',
      disabledReason: null,
      disabledMessage: null,
      totalFiles,
      stagedFiles: 0,
      unstagedFiles: totalFiles,
      untrackedFiles: 0,
      unmergedFiles: 0,
      dirty: true,
    },
  };
}

beforeEach(() => {
  hooks.summary = { data: null, loading: false, error: null, errorCode: null, refresh: vi.fn(), setData: vi.fn() };
  hooks.useReviewDirtySummary.mockClear();
});

afterEach(cleanup);

describe('ChangesToggleButton', () => {
  it('shows a bare toggle until the summary is read or the tree is clean', () => {
    const { unmount } = render(<ChangesToggleButton sessionId="s1" deviceId={null} onToggle={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'ccAgent.workdirBrowse.changes.toggle' }).textContent).toBe('');
    unmount();
    hooks.summary = {
      ...hooks.summary,
      data: { sessionId: 's1', disabledReason: null, disabledMessage: null, totalFiles: 0, stagedFiles: 0, unstagedFiles: 0, untrackedFiles: 0, unmergedFiles: 0, dirty: false },
    };
    render(<ChangesToggleButton sessionId="s1" deviceId={null} onToggle={vi.fn()} />);
    expect(screen.queryByText('0')).toBeNull();
  });

  it('counts changed files next to the icon and asks the summary for the same session and device', () => {
    dirty(7);
    render(<ChangesToggleButton sessionId="s1" deviceId="device-3" onToggle={vi.fn()} />);
    expect(hooks.useReviewDirtySummary).toHaveBeenCalledWith('s1', 'device-3');
    expect(screen.getByText('7').parentElement?.className).toContain('bg-[var(--bot-unread-bg)]');
    expect(screen.queryByRole('button', { name: 'ccAgent.workdirBrowse.changes.toggle' })).toBeNull();
  });

  it('caps large counts and keeps the whole control clickable', () => {
    dirty(1440);
    const onToggle = vi.fn();
    render(<ChangesToggleButton sessionId="s1" deviceId={null} onToggle={onToggle} />);
    expect(screen.getByText('99+')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'ccAgent.workdirBrowse.changes.toggleWithCount' }));
    expect(onToggle).toHaveBeenCalledTimes(1);
  });
});

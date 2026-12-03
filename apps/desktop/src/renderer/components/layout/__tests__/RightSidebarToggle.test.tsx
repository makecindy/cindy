// @vitest-environment jsdom

import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const useOrcaWorkersAttentionToneMock = vi.fn();

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/features/right-sidebar/plugins/orca-workers/OrcaWorkersAttentionIcon', () => ({
  getOrcaWorkersAttentionLabelKey: (tone: 'error' | 'awaiting' | 'done') =>
    tone === 'error'
      ? 'orca.rolePill.errorBadgeAria'
      : tone === 'awaiting'
        ? 'orca.rolePill.awaitingBadgeAria'
        : 'orca.rolePill.unread',
  useOrcaWorkersAttentionTone: (...args: unknown[]) =>
    useOrcaWorkersAttentionToneMock(...args),
}));

import { RightSidebarToggle } from '../RightSidebarToggle';
import { RightSidebarToggleWithOrcaAttention } from '../RightSidebarToggleWithOrcaAttention';

describe('RightSidebarToggle', () => {
  beforeEach(() => {
    useOrcaWorkersAttentionToneMock.mockReset();
    useOrcaWorkersAttentionToneMock.mockReturnValue(null);
  });

  it.each([true, false])(
    'uses one stable show label for the fixed trigger when collapsed=%s',
    (collapsed) => {
      const onToggle = vi.fn();
      render(
        <RightSidebarToggle
          action="show"
          collapsed={collapsed}
          onToggle={onToggle}
        />,
      );

      const button = screen.getByRole('button', {
        name: 'rightSidebar.tabs.controls.showAria',
      });
      expect(button.getAttribute('title')).toBeNull();
      fireEvent.click(button);
      expect(onToggle).toHaveBeenCalledOnce();
    },
  );

  it('keeps the panel-owned toggle labels stateful', () => {
    const { rerender } = render(
      <RightSidebarToggle collapsed onToggle={vi.fn()} />,
    );
    expect(screen.getByRole('button', { name: 'contentHeader.expandPanel' })).toBeTruthy();

    rerender(<RightSidebarToggle collapsed={false} onToggle={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'contentHeader.collapsePanel' })).toBeTruthy();
  });

  it('shows attention dot only when collapsed and not a close action', () => {
    const { container, rerender } = render(
      <RightSidebarToggle
        collapsed
        onToggle={vi.fn()}
        attentionTone="error"
        attentionLabel="orca.rolePill.errorBadgeAria"
      />,
    );

    const badge = screen.getByRole('img', { name: 'orca.rolePill.errorBadgeAria' });
    expect(badge).toBeTruthy();
    expect(container.querySelector('.bg-\\[var\\(--card-status-error\\)\\]')).toBeTruthy();

    rerender(
      <RightSidebarToggle
        collapsed={false}
        onToggle={vi.fn()}
        attentionTone="error"
        attentionLabel="orca.rolePill.errorBadgeAria"
      />,
    );
    expect(screen.queryByRole('img', { name: 'orca.rolePill.errorBadgeAria' })).toBeNull();

    rerender(
      <RightSidebarToggle
        action="close"
        collapsed
        onToggle={vi.fn()}
        attentionTone="error"
        attentionLabel="orca.rolePill.errorBadgeAria"
      />,
    );
    expect(screen.queryByRole('img', { name: 'orca.rolePill.errorBadgeAria' })).toBeNull();
  });

  it('subscribes to Orca attention only when collapsed with a sessionId', () => {
    useOrcaWorkersAttentionToneMock.mockReturnValue('awaiting');

    const { container, rerender } = render(
      <RightSidebarToggleWithOrcaAttention
        action="toggle"
        collapsed
        sessionId="lead-1"
        onToggle={vi.fn()}
      />,
    );

    expect(useOrcaWorkersAttentionToneMock).toHaveBeenCalledWith('lead-1', false);
    expect(screen.getByRole('img', { name: 'orca.rolePill.awaitingBadgeAria' })).toBeTruthy();
    expect(container.querySelector('.bg-\\[var\\(--card-status-awaiting\\)\\]')).toBeTruthy();

    useOrcaWorkersAttentionToneMock.mockClear();
    rerender(
      <RightSidebarToggleWithOrcaAttention
        action="toggle"
        collapsed={false}
        sessionId="lead-1"
        onToggle={vi.fn()}
      />,
    );
    expect(useOrcaWorkersAttentionToneMock).not.toHaveBeenCalled();
    expect(screen.queryByRole('img', { name: 'orca.rolePill.awaitingBadgeAria' })).toBeNull();

    useOrcaWorkersAttentionToneMock.mockClear();
    rerender(
      <RightSidebarToggleWithOrcaAttention
        action="toggle"
        collapsed
        sessionId={null}
        onToggle={vi.fn()}
      />,
    );
    expect(useOrcaWorkersAttentionToneMock).not.toHaveBeenCalled();
  });
});

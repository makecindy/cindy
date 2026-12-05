// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  status: 'running',
  localTaskKind: null as 'error' | 'awaiting' | null,
  isLocal: true,
}));
const useWorkerProjectionMock = vi.fn((sessionId: string) => ({
  workers: sessionId === 'lead-1'
    ? [{ workerId: 'worker-1', sessionId: 'worker-session', focused: true, status: state.status }]
    : [],
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/features/cc-agent/hooks/workerProjectionStore', () => ({
  useWorkerProjection: (sessionId: string) => useWorkerProjectionMock(sessionId),
}));
vi.mock('@/features/cc-agent/lib/orcaWorkerTaskAttention', () => ({
  useOrcaWorkerTaskAttentionKinds: () =>
    state.localTaskKind ? new Map([['worker-session', state.localTaskKind]]) : new Map(),
  isLocalOrcaWorkerTask: () => state.isLocal,
  localOrcaWorkerSessionIds: () => (state.isLocal ? ['worker-session'] : []),
}));

import {
  clearWorkerAttention,
  markWorkerAttention,
} from '@/features/cc-agent/lib/workerAttentionStore';
import { RightSidebarToggle } from '../RightSidebarToggle';
import { RightSidebarToggleWithOrcaAttention } from '../RightSidebarToggleWithOrcaAttention';

describe('RightSidebarToggle', () => {
  beforeEach(() => {
    state.status = 'running';
    state.localTaskKind = null;
    state.isLocal = true;
    useWorkerProjectionMock.mockClear();
    clearWorkerAttention('worker-1');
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
    const { rerender } = render(
      <RightSidebarToggle
        collapsed
        onToggle={vi.fn()}
        attentionBadge={<span role="img" aria-label="unread" />}
      />,
    );

    expect(screen.getByRole('img', { name: 'unread' })).toBeTruthy();

    rerender(
      <RightSidebarToggle
        collapsed={false}
        onToggle={vi.fn()}
        attentionBadge={<span role="img" aria-label="unread" />}
      />,
    );
    expect(screen.queryByRole('img', { name: 'unread' })).toBeNull();

    rerender(
      <RightSidebarToggle
        action="close"
        collapsed
        onToggle={vi.fn()}
        attentionBadge={<span role="img" aria-label="unread" />}
      />,
    );
    expect(screen.queryByRole('img', { name: 'unread' })).toBeNull();
  });

  it('subscribes to Orca attention only when collapsed with a sessionId', () => {
    state.localTaskKind = 'awaiting';

    const { container, rerender } = render(
      <RightSidebarToggleWithOrcaAttention
        action="toggle"
        collapsed
        sessionId="lead-1"
        onToggle={vi.fn()}
      />,
    );

    expect(useWorkerProjectionMock).toHaveBeenCalledWith('lead-1');
    expect(screen.getByRole('img', { name: 'orca.rolePill.awaitingBadgeAria' })).toBeTruthy();
    expect(container.querySelector('.bg-\\[var\\(--card-status-awaiting\\)\\]')).toBeTruthy();

    useWorkerProjectionMock.mockClear();
    rerender(
      <RightSidebarToggleWithOrcaAttention
        action="toggle"
        collapsed={false}
        sessionId="lead-1"
        onToggle={vi.fn()}
      />,
    );
    expect(useWorkerProjectionMock).not.toHaveBeenCalled();
    expect(screen.queryByRole('img', { name: 'orca.rolePill.awaitingBadgeAria' })).toBeNull();

    useWorkerProjectionMock.mockClear();
    rerender(
      <RightSidebarToggleWithOrcaAttention
        action="toggle"
        collapsed
        sessionId={null}
        onToggle={vi.fn()}
      />,
    );
    expect(useWorkerProjectionMock).not.toHaveBeenCalled();
  });

  it('keeps keyboard focus on the same button when the panel opens and closes', () => {
    const onToggle = vi.fn();
    const toggle = (collapsed: boolean) => (
      <RightSidebarToggleWithOrcaAttention collapsed={collapsed} sessionId="lead-1" onToggle={onToggle} />
    );
    const { rerender } = render(toggle(true));
    const button = screen.getByRole('button', { name: 'contentHeader.expandPanel' });
    act(() => button.focus());

    rerender(toggle(false));
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'contentHeader.collapsePanel' }),
    );
    rerender(toggle(true));
    expect(document.activeElement).toBe(button);
  });

  it('omits green done badge on collapsed toggle while showing error for local and remote workers', () => {
    state.status = 'done';
    markWorkerAttention('worker-1');

    const { container, rerender } = render(
      <RightSidebarToggleWithOrcaAttention collapsed sessionId="lead-1" onToggle={vi.fn()} />,
    );
    expect(screen.queryByRole('img')).toBeNull();

    state.localTaskKind = 'error';
    rerender(
      <RightSidebarToggleWithOrcaAttention collapsed sessionId="lead-1" onToggle={vi.fn()} />,
    );
    expect(screen.getByRole('img', { name: 'orca.rolePill.errorBadgeAria' })).toBeTruthy();
    expect(container.querySelector('.bg-\\[var\\(--card-status-error\\)\\]')).toBeTruthy();

    state.localTaskKind = null;
    state.isLocal = false;
    state.status = 'done';
    rerender(
      <RightSidebarToggleWithOrcaAttention collapsed sessionId="lead-1" onToggle={vi.fn()} />,
    );
    expect(screen.queryByRole('img')).toBeNull();

    state.status = 'error';
    rerender(
      <RightSidebarToggleWithOrcaAttention collapsed sessionId="lead-1" onToggle={vi.fn()} />,
    );
    expect(screen.getByRole('img', { name: 'orca.rolePill.errorBadgeAria' })).toBeTruthy();
    expect(container.querySelector('.bg-\\[var\\(--card-status-error\\)\\]')).toBeTruthy();
  });

  // Long press is a separate activation from the click toggle; a missing click
  // guard would both toggle the panel and persist the new state.
  function renderLongPressToggle() {
    const onToggle = vi.fn();
    const onLongPress = vi.fn();
    const view = render(
      <RightSidebarToggle collapsed onToggle={onToggle} onLongPress={onLongPress} />,
    );
    return { button: view.getByRole('button'), onToggle, onLongPress };
  }

  function pointerDown(button: HTMLElement) {
    fireEvent.pointerDown(button, {
      button: 0,
      pointerId: 1,
      isPrimary: true,
      clientX: 1,
      clientY: 1,
    });
  }

  it('keeps a short press as a normal toggle', () => {
    const { button, onToggle, onLongPress } = renderLongPressToggle();
    pointerDown(button);
    fireEvent.pointerUp(button, { pointerId: 1 });
    fireEvent.click(button);
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onLongPress).not.toHaveBeenCalled();
  });

  it('activates persistence after two seconds and suppresses the release click', () => {
    vi.useFakeTimers();
    const { button, onToggle, onLongPress } = renderLongPressToggle();
    pointerDown(button);
    act(() => vi.advanceTimersByTime(2000));
    expect(onLongPress).toHaveBeenCalledTimes(1);
    fireEvent.pointerUp(button, { pointerId: 1 });
    fireEvent.click(button);
    expect(onToggle).not.toHaveBeenCalled();
  });
});

describe('RightSidebarToggle long press', () => {
  it('still toggles on a plain click', () => {
    const onToggle = vi.fn();
    render(
      <RightSidebarToggle action="toggle" collapsed onToggle={onToggle} onLongPress={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'contentHeader.expandPanel' }));
    expect(onToggle).toHaveBeenCalledOnce();
  });
});

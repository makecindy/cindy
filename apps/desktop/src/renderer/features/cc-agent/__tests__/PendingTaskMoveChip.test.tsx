// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { PendingTaskMoveChip } from '../PendingTaskMoveChip';
import {
  clearPendingLocalTaskMoveNotice,
  setPendingLocalTaskMoveNotice,
  taskMoveKey,
} from '../sidebar/taskMoveDispatch';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options && 'name' in options ? `${key}(${String(options.name)})` : key,
  }),
}));

afterEach(cleanup);

it('renders only for the session with a pending move and cancels inline from the header chip', () => {
  const key = taskMoveKey('task', null);
  const onCancel = vi.fn();
  const notice = {
    name: 'TapTap Play',
    cancel: () => {
      onCancel();
      clearPendingLocalTaskMoveNotice(key, notice);
    },
  };
  try {
    render(<PendingTaskMoveChip session={{ id: 'other-task' }} />);
    act(() => {
      setPendingLocalTaskMoveNotice(key, notice);
    });
    expect(screen.queryByRole('status')).toBeNull();
    cleanup();

    render(<PendingTaskMoveChip session={{ id: 'task' }} />);
    const chip = screen.getByRole('status');
    expect(chip.getAttribute('aria-label')).toBe('taskMove.banner.waiting(TapTap Play)');
    expect(chip.textContent).toContain('taskMove.headerChip.waiting(TapTap Play)');
    fireEvent.click(screen.getByRole('button', { name: 'taskMove.banner.cancel' }));
    expect(onCancel).toHaveBeenCalledOnce();
    expect(screen.queryByRole('status')).toBeNull();
  } finally {
    act(() => {
      clearPendingLocalTaskMoveNotice(key, notice);
    });
  }
});

it('scopes remote-device pending moves by deviceId and sessionId', () => {
  const key = taskMoveKey('task', 'device-a');
  const notice = { name: 'Studio Project', cancel: vi.fn() };
  try {
    act(() => {
      setPendingLocalTaskMoveNotice(key, notice);
    });
    render(<PendingTaskMoveChip session={{ id: 'task', deviceLinkDeviceId: 'device-b' }} />);
    expect(screen.queryByRole('status')).toBeNull();
    cleanup();

    render(<PendingTaskMoveChip session={{ id: 'task', deviceLinkDeviceId: 'device-a' }} />);
    expect(screen.getByRole('status').textContent).toContain('taskMove.headerChip.waiting(Studio Project)');
  } finally {
    act(() => {
      clearPendingLocalTaskMoveNotice(key, notice);
    });
  }
});

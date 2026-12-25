// @vitest-environment jsdom

import { render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SessionNotificationProvider } from '../SessionNotificationProvider';

const mocks = vi.hoisted(() => ({
  scheduleIndex: new Map<string, unknown>(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

vi.mock('@/features/bots/useViewedBotSessionId', () => ({
  useViewedBotSessionId: () => undefined,
}));

vi.mock('@/hooks/useCCSessions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useCCSessions')>();
  return {
    ...actual,
    useCCSessionsAllStatuses: () => [
      { id: 'task-1', title: 'Automation task', source: 'desktop', status: 'active' },
    ],
  };
});

vi.mock('@/hooks/useSessionRunningStatus', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useSessionRunningStatus')>();
  return {
    ...actual,
    useSessionRunningStatus: () => ({}),
  };
});

vi.mock('../hooks/useAutomationScheduleSessionIndex', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../hooks/useAutomationScheduleSessionIndex')>();
  return {
    ...actual,
    usePublishedAutomationScheduleSessionIndex: () => mocks.scheduleIndex,
  };
});

const clearAttention = vi.fn(async () => undefined);
const markRunRead = vi.fn(async () => undefined);

beforeEach(() => {
  clearAttention.mockClear();
  markRunRead.mockClear();
  mocks.scheduleIndex = new Map([
    ['task-1', {
      scheduleId: 'schedule-1',
      scheduleName: 'Daily',
      unreadRunIds: ['run-1'],
      hasUnreadRun: true,
      unreadFailedRunIds: [],
      hasUnreadFailedRun: false,
    }],
  ]);
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      platform: 'darwin',
      notificationClearSessionAttention: clearAttention,
      maker: { schedule: { markRunRead } },
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('viewed task attention sync without mounted sidebar feature content', () => {
  it('clears the viewed task attention and its automation unread run', async () => {
    render(
      <MemoryRouter initialEntries={['/cc-agent/task-1']}>
        <SessionNotificationProvider>
          <div data-testid="main" />
        </SessionNotificationProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(clearAttention).toHaveBeenCalledWith('task-1', 'passive');
    });
    expect(markRunRead).toHaveBeenCalledWith('run-1');
  });
});

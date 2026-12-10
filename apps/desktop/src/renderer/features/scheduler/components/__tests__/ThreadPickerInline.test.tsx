// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  list: vi.fn(
    async () =>
      [] as Array<{
        id: string;
        title: string;
        agentKind: 'cc' | 'codex' | 'pi';
        source?: string;
      }>,
  ),
}));

vi.mock('@/lib/sessionService', () => ({ list: mocks.list }));
vi.mock('@/hooks/useModelRouteDevices', () => ({ useModelRouteDevices: () => ({ devices: undefined }) }));
vi.mock('@/contexts/AuthContext', () => ({ useOptionalAuthUser: () => null }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));

import { ThreadPickerInline } from '../ScheduleChips';

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  Element.prototype.releasePointerCapture = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('ThreadPickerInline 会话引用状态', () => {
  it('does not offer Review tasks as scheduler targets', async () => {
    mocks.list.mockResolvedValueOnce([
      { id: 'session-review', title: 'Review task', agentKind: 'codex', source: 'review' },
      { id: 'session-normal', title: 'Desktop task', agentKind: 'codex', source: 'desktop' },
    ]);

    render(<ThreadPickerInline value="" onSelect={vi.fn()} />);

    const trigger = await screen.findByRole('combobox', { name: 'scheduler.editor.thread.label' });
    fireEvent.keyDown(trigger, { key: 'Enter' });

    expect(await screen.findByRole('option', { name: 'Desktop task · Codex' })).toBeDefined();
    expect(screen.queryByRole('option', { name: 'Review task · Codex' })).toBeNull();
  });

  it('普通绑定会话被删除后要求重新选择且不再显示打开入口', async () => {
    render(
      <ThreadPickerInline
        value="session-deleted"
        onSelect={vi.fn()}
        onOpen={vi.fn()}
        reference={{
          sessionId: 'session-deleted',
          state: 'deleted',
          status: 'deleted',
          agentKind: 'codex',
        }}
      />,
    );

    const trigger = await screen.findByRole('combobox', { name: 'scheduler.editor.thread.label' });
    expect(trigger.textContent).toContain('scheduler.editor.thread.deletedBinding');

    expect(mocks.list).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByRole('button', { name: 'scheduler.editor.runSession.card.open' }),
    ).toBeNull();
  });
});

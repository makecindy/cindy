// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { BotGroupExecutionFailureView, BotGroupFailureAlert, BotGroupThreadSummary } from '../../../../shared/botGroupChat';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      if (!params) return key;
      const suffix = Object.entries(params).map(([k, v]) => `${k}=${String(v)}`).join(',');
      return `${key}:${suffix}`;
    },
  }),
}));

const ownerState = vi.hoisted(() => ({
  current: 'owner-a',
  listeners: new Set<() => void>(),
}));

vi.mock('@/contexts/dataOwnerGeneration', () => ({
  getDataOwnerGeneration: () => ({ dataOwnerId: ownerState.current, generation: 1 }),
  subscribeDataOwnerGeneration: (listener: () => void) => {
    ownerState.listeners.add(listener);
    return () => { ownerState.listeners.delete(listener); };
  },
}));

import {
  dismissGroupFailureKeys,
  getPendingInChatGroupFailures,
  resetBotGroupFailureAlertsForTest,
  restoreGroupFailureKeys,
} from '../botGroupFailureAlerts';
import { BotGroupThreadHint } from '../BotGroupThreadHint';
import { BotGroupInlineFailureNote } from '../BotGroupRuntimeFailureNotice';

const makeAlert = (over: Partial<BotGroupFailureAlert> = {}): BotGroupFailureAlert => ({
  key: 'exec-1:1',
  executionId: 'exec-1',
  epoch: 1,
  sourceMessageId: 'msg-1',
  threadRootId: null,
  botId: 'bot-1',
  botName: 'Cindy',
  code: 'RUNTIME_TIMEOUT',
  planId: null,
  updatedAt: 2_000,
  ...over,
});

describe('botGroupFailureAlerts (optimistic in-chat hide state)', () => {
  beforeEach(() => {
    ownerState.current = 'owner-a';
    resetBotGroupFailureAlertsForTest();
  });

  it('keeps all unacknowledged failures pending, hides dismissed keys optimistically, and resets on account switch', () => {
    const oldBuried = makeAlert({ key: 'old:1', updatedAt: 1_000 });
    const recentMain = makeAlert({ key: 'main:1', updatedAt: 2_500 });
    const recentThread = makeAlert({ key: 'thread:1', updatedAt: 3_000, threadRootId: 'root-1' });
    const group = { id: 'g-1', failureAlerts: [recentThread, recentMain, oldBuried] };

    expect(getPendingInChatGroupFailures(group)).toEqual([recentThread, recentMain, oldBuried]);

    dismissGroupFailureKeys('g-1', [recentThread]);
    expect(getPendingInChatGroupFailures(group)).toEqual([recentMain, oldBuried]);

    dismissGroupFailureKeys('g-1', [recentMain, oldBuried]);
    expect(getPendingInChatGroupFailures(group)).toEqual([]);

    restoreGroupFailureKeys('g-1', [recentMain]);
    expect(getPendingInChatGroupFailures(group)).toEqual([recentMain]);

    dismissGroupFailureKeys('g-1', [recentMain]);
    expect(getPendingInChatGroupFailures(group)).toEqual([]);

    const brandNew = makeAlert({ key: 'new:1', updatedAt: 4_000 });
    expect(getPendingInChatGroupFailures({ ...group, failureAlerts: [brandNew, recentThread, recentMain] }))
      .toEqual([brandNew]);

    ownerState.current = 'owner-b';
    for (const listener of ownerState.listeners) listener();
    expect(getPendingInChatGroupFailures(group)).toEqual([recentThread, recentMain, oldBuried]);
  });
});

describe('BotGroupThreadHint failure locate pill', () => {
  it('marks snapped failures read immediately on open while keeping them visible to locate, and orders failure -> mention -> thread', () => {
    const onLocate = vi.fn();
    const onReadFailures = vi.fn();
    const single = makeAlert({ key: 't1:1', botName: '小满', threadRootId: 'root-1' });

    const { rerender } = render(
      <BotGroupThreadHint
        threads={[]}
        openRootId="root-1"
        onOpen={vi.fn()}
        failures={[single]}
        onLocateFailure={onLocate}
        onReadFailures={onReadFailures}
      />,
    );
    const pill = screen.getByTestId('group-attention-hint');
    expect(pill.getAttribute('data-count')).toBe('1');
    expect(pill.textContent).toContain('bots.groupChat.failureHint.title');
    fireEvent.click(pill);
    expect(onReadFailures).toHaveBeenCalledExactlyOnceWith([single]);
    expect(onLocate).not.toHaveBeenCalled();

    rerender(
      <BotGroupThreadHint
        threads={[]}
        openRootId={null}
        onOpen={vi.fn()}
        failures={[]}
        onLocateFailure={onLocate}
        onReadFailures={onReadFailures}
      />,
    );
    expect(screen.getByTestId('group-attention-hint').getAttribute('data-count')).toBe('1');
    expect(screen.getByTestId('group-attention-hint').textContent).toContain('bots.groupChat.failureHint.title');
    fireEvent.click(screen.getByTestId('group-attention-hint'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByTestId('group-attention-hint').getAttribute('data-count')).toBe('1');
    rerender(
      <BotGroupThreadHint
        threads={[]}
        openRootId={null}
        onOpen={vi.fn()}
        failures={[]}
        suppressed
        onLocateFailure={onLocate}
        onReadFailures={onReadFailures}
      />,
    );
    expect(screen.queryByTestId('group-attention-hint')).toBeNull();
    rerender(
      <BotGroupThreadHint
        threads={[]}
        openRootId={null}
        onOpen={vi.fn()}
        failures={[]}
        suppressed={false}
        onLocateFailure={onLocate}
        onReadFailures={onReadFailures}
      />,
    );
    expect(screen.getByTestId('group-attention-hint').getAttribute('data-count')).toBe('1');
    fireEvent.click(screen.getByTestId('group-attention-hint'));
    expect(onReadFailures).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText('小满'));
    expect(onLocate).toHaveBeenCalledExactlyOnceWith(single);
    expect(screen.queryByTestId('group-attention-hint')).toBeNull();

    const second = makeAlert({ key: 'm1:1', botName: 'Cindy', threadRootId: null, code: 'AUTH_REQUIRED' });
    const mention = { messageId: 'm-1', authorName: 'Nana', text: 'Please check' };
    const followedThread = {
      rootId: 'root-followed',
      rootText: 'Follow up',
      replyCount: 2,
      following: true,
      unread: { count: 1, mentioned: false, latest: 10 },
    } as BotGroupThreadSummary;
    onReadFailures.mockClear();
    rerender(
      <BotGroupThreadHint
        threads={[followedThread]}
        openRootId={null}
        onOpen={vi.fn()}
        failures={[single, second]}
        mentions={[mention]}
        onLocateFailure={onLocate}
        onReadFailures={onReadFailures}
      />,
    );
    const capsule = screen.getByTestId('group-attention-hint');
    expect(capsule.getAttribute('data-count')).toBe('4');
    expect([...capsule.querySelectorAll('[data-attention-kind]')].map(el => el.getAttribute('data-attention-kind')))
      .toEqual(['failure', 'mention', 'thread']);
    fireEvent.click(capsule);
    expect(onReadFailures).toHaveBeenCalledExactlyOnceWith([single, second]);
    const sections = [...screen.getByRole('dialog').querySelectorAll('section')].map(el => el.getAttribute('data-testid'));
    expect(sections).toEqual(['group-failure-list', 'group-mention-list', 'group-thread-updates']);

    const later = makeAlert({ key: 'later:1', botName: 'LaterBot', updatedAt: 9_000 });
    rerender(
      <BotGroupThreadHint
        threads={[followedThread]}
        openRootId={null}
        onOpen={vi.fn()}
        failures={[later]}
        mentions={[]}
        onLocateFailure={onLocate}
        onReadFailures={onReadFailures}
      />,
    );
    expect(screen.getByTestId('group-attention-hint').getAttribute('data-count')).toBe('5');
    expect(screen.queryByText('LaterBot')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.server.thread.hintDismiss' }));
    expect(onReadFailures).toHaveBeenLastCalledWith([later]);
    rerender(
      <BotGroupThreadHint
        threads={[followedThread]}
        openRootId={null}
        onOpen={vi.fn()}
        failures={[]}
        mentions={[]}
        onLocateFailure={onLocate}
        onReadFailures={onReadFailures}
      />,
    );
    expect(screen.queryByTestId('group-attention-hint')).toBeNull();
  });
});

describe('BotGroupInlineFailureNote (Scheme C)', () => {
  it('renders a compact single-line failure caption and opens details with diagnostics on click', () => {
    const failure: BotGroupExecutionFailureView = {
      executionId: 'exec-1',
      epoch: 1,
      sourceMessageId: 'msg-1',
      botId: 'bot-1',
      botName: '小满',
      code: 'AUTH_REQUIRED',
      planId: null,
      localDiagnostic: { stage: 'runtime', httpStatus: 401, errorCode: 'INVALID_API_KEY', summary: '401 unauthorized', recordedAt: 1_000 },
    };
    render(<BotGroupInlineFailureNote members={[]} failures={[failure]} align="end" />);
    const trigger = screen.getByTestId('bot-group-inline-failure');
    expect(trigger.textContent).toContain('bots.groupChat.notice.runtimeFailure.AUTH_REQUIRED:name=小满');
    expect(screen.queryByTestId('bot-group-inline-failure-popover')).toBeNull();

    fireEvent.click(trigger);
    const popover = screen.getByTestId('bot-group-inline-failure-popover');
    expect(popover.textContent).toContain('小满');
    expect(popover.textContent).toContain('401 unauthorized');
  });
});

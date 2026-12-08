// @vitest-environment jsdom
/**
 * Unit: verify Desktop in-chat failure locate state (botGroupFailureAlerts), BotGroupThreadHint
 * failure pill/popover, and BotGroupInlineFailureNote (Scheme C) inline caption + detail popover.
 * Gap: prior Desktop bot group tests only covered legacy centered failure rows and mention hints.
 * Minimal failing input: a group with pending main/thread failures located or dismissed in-chat,
 * and an inline failure note clicked to inspect diagnostics.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { BotGroupExecutionFailureView, BotGroupFailureAlert } from '../../../../shared/botGroupChat';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      if (!params) return key;
      const suffix = Object.entries(params).map(([k, v]) => `${k}=${String(v)}`).join(',');
      return `${key}:${suffix}`;
    },
  }),
}));

vi.mock('@/contexts/dataOwnerGeneration', () => ({
  getDataOwnerGeneration: () => ({ dataOwnerId: 'owner-a', generation: 1 }),
  subscribeDataOwnerGeneration: () => () => {},
}));

import {
  dismissAllGroupFailures,
  dismissGroupFailureKeys,
  getPendingInChatGroupFailures,
  pinGroupFailureBaseline,
  resetBotGroupFailureAlertsForTest,
  resolveGroupFailureBaseline,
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

describe('botGroupFailureAlerts (in-chat locate state)', () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetBotGroupFailureAlertsForTest();
  });

  it('hides buried pre-baseline failures on first sight, dismisses single located alerts, and clears all with dismissAll', () => {
    const oldBuried = makeAlert({ key: 'old:1', updatedAt: 1_000 });
    const recentMain = makeAlert({ key: 'main:1', updatedAt: 2_500 });
    const recentThread = makeAlert({ key: 'thread:1', updatedAt: 3_000, threadRootId: 'root-1' });
    const group = {
      id: 'g-1',
      lastMessage: { authorKind: 'user' as const, authorName: 'Me', preview: 'hi', createdAt: 2_500 },
      failureAlerts: [recentThread, recentMain, oldBuried],
    };

    expect(getPendingInChatGroupFailures(group)).toEqual([recentThread, recentMain]);

    dismissGroupFailureKeys('g-1', [recentThread], 2_499);
    expect(getPendingInChatGroupFailures(group)).toEqual([recentMain]);

    dismissAllGroupFailures('g-1', [recentMain], 2_499);
    expect(getPendingInChatGroupFailures(group)).toEqual([]);

    const brandNew = makeAlert({ key: 'new:1', updatedAt: 4_000 });
    expect(getPendingInChatGroupFailures({ ...group, failureAlerts: [brandNew, recentThread, recentMain] }))
      .toEqual([brandNew]);
  });

  it('pins the first-sight baseline so subsequent ordinary messages never hide an unviewed failure', () => {
    const failure = makeAlert({ key: 'unviewed:1', updatedAt: 2_000 });
    const initialGroup = {
      id: 'g-baseline-pin',
      lastMessage: { authorKind: 'user' as const, authorName: 'Me', preview: 'hi', createdAt: 2_000 },
      failureAlerts: [failure],
    };
    const baseline = resolveGroupFailureBaseline(initialGroup);
    expect(baseline).toBe(1_999);
    expect(getPendingInChatGroupFailures(initialGroup)).toEqual([failure]);
    pinGroupFailureBaseline(initialGroup.id, baseline);

    // Later unrelated messages advance lastMessage.createdAt past the failure timestamp;
    // the unviewed failure must remain pending until viewed, located, or dismissed.
    const afterNewMessages = {
      ...initialGroup,
      lastMessage: { authorKind: 'user' as const, authorName: 'Peer', preview: 'chatting', createdAt: 5_000 },
    };
    expect(getPendingInChatGroupFailures(afterNewMessages)).toEqual([failure]);
  });

  it('keeps unsaved in-memory dismissal authoritative when localStorage.setItem throws over stale disk state', () => {
    const failure = makeAlert({ key: 'quota:1', updatedAt: 2_000 });
    const group = {
      id: 'g-quota',
      lastMessage: { authorKind: 'user' as const, authorName: 'Me', preview: 'hi', createdAt: 2_000 },
      failureAlerts: [failure],
    };
    pinGroupFailureBaseline(group.id, 1_999);
    expect(getPendingInChatGroupFailures(group)).toEqual([failure]);

    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError', 'QuotaExceededError');
    });
    try {
      dismissAllGroupFailures(group.id, [failure], 1_999);
      expect(getPendingInChatGroupFailures(group)).toEqual([]);
    } finally {
      setItemSpy.mockRestore();
    }
  });
});

describe('BotGroupThreadHint failure locate pill', () => {
  it('locates directly on single failure click and expands popover for multiple failures', () => {
    const onLocate = vi.fn();
    const onDismiss = vi.fn();
    const single = makeAlert({ key: 't1:1', botName: '小满', threadRootId: 'root-1' });

    const { rerender } = render(
      <BotGroupThreadHint
        threads={[]}
        openRootId={null}
        onOpen={vi.fn()}
        failures={[single]}
        onLocateFailure={onLocate}
        onDismissFailures={onDismiss}
      />,
    );
    const pill = screen.getByTestId('group-failure-hint');
    expect(pill.textContent).toContain('bots.groupChat.failureHint.one:name=小满');
    expect(pill.textContent).toContain('bots.groupChat.mask.catchup.thread');
    fireEvent.click(pill);
    expect(onLocate).toHaveBeenCalledExactlyOnceWith(single);

    const second = makeAlert({ key: 'm1:1', botName: 'Cindy', threadRootId: null, code: 'AUTH_REQUIRED' });
    rerender(
      <BotGroupThreadHint
        threads={[]}
        openRootId={null}
        onOpen={vi.fn()}
        failures={[single, second]}
        onLocateFailure={onLocate}
        onDismissFailures={onDismiss}
      />,
    );
    fireEvent.click(screen.getByTestId('group-failure-hint'));
    expect(screen.getByTestId('group-failure-list')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'bots.groupChat.failureHint.dismissAll' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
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
    render(<BotGroupInlineFailureNote failures={[failure]} align="end" />);
    const trigger = screen.getByTestId('bot-group-inline-failure');
    expect(trigger.textContent).toContain('bots.groupChat.notice.runtimeFailure.AUTH_REQUIRED:name=小满');
    expect(screen.queryByTestId('bot-group-inline-failure-popover')).toBeNull();

    fireEvent.click(trigger);
    const popover = screen.getByTestId('bot-group-inline-failure-popover');
    expect(popover.textContent).toContain('小满');
    expect(popover.textContent).toContain('401 unauthorized');
  });
});

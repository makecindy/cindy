// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { HistoryViewController, historyViewLeaves, historyWorkSummaries, projectHistoryView } from '@cindy/maker-shared/message-window';
import { requestChatTaskFocus } from '@/features/right-sidebar/plugins/background-tasks/chatTaskFocusIntent';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import * as makerChatModule from '@/lib/makerChatStore';
import { makerChatStore, type HistoryChatMessage } from '@/lib/makerChatStore';
import * as transport from '@/lib/makerTransport';
import { toast } from '@/lib/toast';
import i18n from '@/i18n';
import * as history from '../../lib/sessionHistoryLocation';
import { storedHistoryFixture, storedSubagentHistory } from '../../lib/__tests__/storedHistoryFixture';
import { useSessionMessageNavigation } from '../useSessionMessageNavigation';

const sessionId = 'search-navigation';
const target = { id: 'stored', clientId: 'recent', role: 'user' as const, content: 'match' };
const jump = { kind: 'conversation-search' as const, sessionId, messageId: target.id, messageClientId: target.clientId };

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function view() {
  return new HistoryViewController<HistoryChatMessage>({ page: vi.fn(), details: vi.fn(), expanded: vi.fn() });
}

async function readingSession(locateCloudMessage?: (clientId: string) => Promise<boolean>) {
  const location = { sessionId, section: view(), tail: view() };
  const locate = vi.spyOn(history, 'locateSessionHistoryHit').mockResolvedValue({ location });
  const error = vi.spyOn(toast, 'error').mockReturnValue('failed');
  const snapshot = { ...makerChatStore.getSnapshot(sessionId), messages: [target] };
  vi.spyOn(makerChatStore, 'getSnapshot').mockReturnValue(snapshot);
  const { result } = renderHook(() => useSessionMessageNavigation(sessionId, null, undefined, false, { locateCloudMessage }));
  await act(async () => { requestChatTaskFocus(sessionId, 'old', 'history-search'); });
  expect(result.current.readingLocation).toBe(location);
  return { result, location, locate, error, snapshot, consume: vi.fn() };
}

it.each(['id', 'clientId'] as const)('switches to the loaded hit using its returned client ID (%s)', async kind => {
  const { result, snapshot, location, consume } = await readingSession();
  snapshot.messages = [];
  const loader = vi.spyOn(makerChatStore, kind === 'id' ? 'loadAroundMessage' : 'loadAroundMessageClientId')
    .mockResolvedValue({ ...target, clientId: 'resolved' });
  const messageId = kind === 'id' ? target.id : target.clientId;
  await act(async () => { result.current.jumpToSearchHit({ ...jump, messageIdKind: kind, messageId }, consume); });
  expect(loader).toHaveBeenCalledWith(sessionId, messageId, { radius: 60 });
  expect(result.current.focusedMessageTarget?.clientId).toBe('resolved');
  expect(result.current.readingLocation).toBeNull();
  expect(location.section.isActive()).toBe(false);
  expect(consume).toHaveBeenCalledOnce();
});

it.each(['user', 'assistant'] as const)('opens and focuses a cold subagent %s from global search while retaining the in-session filter', async role => {
  const session = `search-subagent-${role}`;
  const stored = storedSubagentHistory(session);
  const row = stored[role];
  const { tail, page, pageAfter, around } = await storedHistoryFixture(session, stored.rows);
  vi.spyOn(makerChatModule, 'getRemoteHistoryView').mockReturnValue(tail);
  vi.spyOn(transport, 'aroundMessagesByClientIdFor').mockImplementation(around);
  const error = vi.spyOn(toast, 'error').mockReturnValue('failed');
  const raw = vi.spyOn(makerChatStore, 'loadAroundMessage');
  const consume = vi.fn();
  const { result } = renderHook(() => useSessionMessageNavigation(session, null, undefined, false));

  await act(async () => { requestChatTaskFocus(session, row.clientId, 'history-search'); });
  expect(result.current.focusedMessageTarget).toBeNull();
  expect(result.current.readingLocation).toBeNull();
  expect(error).toHaveBeenCalledExactlyOnceWith(i18n.t('ccAgent.search.jumpFailed'));
  error.mockClear();
  pageAfter.mockClear();

  await act(async () => {
    result.current.jumpToSearchHit({ ...jump, sessionId: session, messageId: row.id, messageClientId: row.clientId }, consume);
  });
  expect(result.current.focusedMessageTarget?.clientId).toBe(row.clientId);
  const snapshot = result.current.readingLocation?.section.getSnapshot();
  if (!snapshot) throw new Error('Missing search reading window');
  const summary = historyWorkSummaries(snapshot.items).find(item => item.parentToolUseId === stored.root);
  if (!summary) throw new Error('Missing deferred Agent');
  expect(snapshot.expanded.has(summary.key)).toBe(true);
  expect(snapshot.details.get(summary.key)?.messages).toContainEqual(expect.objectContaining({ id: row.id, role }));
  expect(pageAfter).toHaveBeenCalledExactlyOnceWith({ anchorId: row.clientId, anchorKind: 'clientId', inclusive: true, lazyDetails: true });
  expect(page).toHaveBeenCalledOnce();
  expect(raw).not.toHaveBeenCalled();
  expect(error).not.toHaveBeenCalled();
  expect(consume).toHaveBeenCalledOnce();
});

it.each(['askUser', 'planReview', 'syntheticTrigger', 'privateReply'] as const)('opens the indexed %s hit by client ID in a bot session', async hit => {
  const session = `search-indexed-${hit}`;
  const stored = storedSubagentHistory(session);
  const row = stored[hit];
  const { tail, page, pageAfter } = await storedHistoryFixture(session, stored.rows);
  vi.spyOn(makerChatModule, 'getRemoteHistoryView').mockReturnValue(tail);
  const error = vi.spyOn(toast, 'error').mockReturnValue('failed');
  const consume = vi.fn();
  const { result } = renderHook(() => useSessionMessageNavigation(session, null, undefined, true));

  await act(async () => {
    result.current.jumpToSearchHit({ ...jump, sessionId: session, messageId: row.id, messageClientId: row.clientId }, consume);
  });
  expect(result.current.focusedMessageTarget?.clientId).toBe(row.clientId);
  const snapshot = result.current.readingLocation?.section.getSnapshot();
  if (!snapshot) throw new Error('Missing search reading window');
  const visible = historyViewLeaves(snapshot.items).flatMap(item => item.type === 'messages' ? item.messages : []);
  expect(visible).toContainEqual(expect.objectContaining({ id: row.id, clientId: row.clientId, role: row.role }));
  expect(pageAfter).toHaveBeenCalledExactlyOnceWith({ anchorId: row.clientId, anchorKind: 'clientId', inclusive: true, lazyDetails: true });
  expect(page).toHaveBeenCalledOnce();
  expect(error).not.toHaveBeenCalled();
  expect(consume).toHaveBeenCalledOnce();
});

it.each([true, false])('only exits history after a failed load if the hit is now present (%s)', async available => {
  const { result, snapshot, location, error, consume } = await readingSession();
  snapshot.messages = [];
  vi.spyOn(makerChatStore, 'loadAroundMessage').mockImplementation(async () => {
    if (available) snapshot.messages = [target];
    throw new Error('offline');
  });
  await act(async () => { result.current.jumpToSearchHit(jump, consume); });
  expect(result.current.focusedMessageTarget?.clientId).toBe(available ? target.clientId : 'old');
  expect(result.current.readingLocation).toBe(available ? null : location);
  expect(error).toHaveBeenCalledTimes(available ? 0 : 1);
  expect(consume).toHaveBeenCalledOnce();
});

function sectionWith(...rows: HistoryChatMessage[]) {
  const section = new HistoryViewController<HistoryChatMessage>({
    page: vi.fn(async () => ({
      version: 1 as const, items: projectHistoryView(rows, false, true), nextCursor: null, hasMore: false,
    })),
    details: vi.fn(), expanded: vi.fn(),
  });
  return section.refresh().then(() => section);
}

const sectionRows: HistoryChatMessage[] = [
  { id: 'stored-head', clientId: 'head', role: 'user', content: 'question', createdAt: new Date(1).toISOString() },
  { id: 'stored-anchor', clientId: 'anchor', role: 'assistant', content: 'answer', createdAt: new Date(2).toISOString() },
];

async function followingSession() {
  const session = await readingSession();
  session.location.section = await sectionWith(...sectionRows);
  return session;
}

it('joins the latest messages without focusing anything, so the reading position is not taken away', async () => {
  const { result, location, error } = await followingSession();
  const join = vi.spyOn(history, 'loadNewerSessionHistoryLocation').mockResolvedValue('connected');
  const order: string[] = [];
  const focused = result.current.focusedMessageTarget;
  let outcome: unknown;
  await act(async () => {
    outcome = await result.current.loadFollowingMessages({
      isCurrent: () => true,
      beforeExit: () => order.push(result.current.readingLocation ? 'captured-in-section' : 'captured-late'),
    });
  });
  expect(outcome).toBe('connected');
  expect(join.mock.calls[0][0]).toBe(location);
  expect(order).toEqual(['captured-in-section']);
  expect(result.current.readingLocation).toBeNull();
  expect(result.current.focusedMessageTarget).toBe(focused);
  expect(location.section.isActive()).toBe(false);
  expect(error).not.toHaveBeenCalled();
});

it.each(['unjoinable', 'unreadable'])('stays in the section without a toast when following messages are %s', async kind => {
  const { result, location, error } = await followingSession();
  const extend = vi.spyOn(history, 'loadNewerSessionHistoryLocation').mockResolvedValue('reconnect-failed');
  if (kind === 'unreadable') extend.mockRejectedValue(new Error('offline'));
  const beforeExit = vi.fn();
  let outcome: unknown;
  await act(async () => {
    outcome = await result.current.loadFollowingMessages({ isCurrent: () => true, beforeExit });
  });
  expect(outcome).toBe('failed');
  expect(beforeExit).not.toHaveBeenCalled();
  expect(result.current.readingLocation).toBe(location);
  expect(error).not.toHaveBeenCalled();
});

it('does not cancel a jump that is still loading and yields to a newer one', async () => {
  const { result, location, locate } = await followingSession();
  let release!: (value: 'extended') => void;
  const extend = vi.spyOn(history, 'loadNewerSessionHistoryLocation')
    .mockImplementation(() => new Promise(resolve => { release = resolve; }));
  let pending!: Promise<unknown>;
  locate.mockImplementation(() => new Promise(() => {}));
  await act(async () => { requestChatTaskFocus(sessionId, 'still-loading', 'history-search'); });
  await act(async () => {
    pending = result.current.loadFollowingMessages({ isCurrent: () => true, beforeExit: vi.fn() });
  });
  expect(locate.mock.calls.at(-1)?.[5]()).toBe(true);
  await act(async () => { requestChatTaskFocus(sessionId, 'newer', 'history-search'); });
  expect(extend.mock.calls[0][1]()).toBe(false);
  await act(async () => { release('extended'); });
  expect(await pending).toBe('stale');
  expect(result.current.readingLocation).toBe(location);
});

it('invalidates an earlier history lookup or continuation even on the direct path', async () => {
  const { result, locate, location, consume } = await followingSession();
  const load = vi.spyOn(makerChatStore, 'loadAroundMessage');
  const extend = vi.spyOn(history, 'loadNewerSessionHistoryLocation').mockResolvedValue('connected');
  await act(async () => {
    requestChatTaskFocus(sessionId, 'earlier', 'history-search');
    result.current.jumpToSearchHit(jump, consume);
  });
  expect(locate.mock.calls.at(-1)?.[5]()).toBe(false);
  expect(result.current.focusedMessageTarget?.clientId).toBe(target.clientId);
  expect(result.current.readingLocation).toBeNull();
  locate.mockResolvedValue({ location: { ...location, section: await sectionWith(...sectionRows) } });
  await act(async () => { requestChatTaskFocus(sessionId, 'old', 'history-search'); });
  await act(async () => {
    const resume = result.current.loadFollowingMessages({ isCurrent: () => true, beforeExit: vi.fn() });
    result.current.jumpToSearchHit(jump, consume);
    await resume;
  });
  expect(extend.mock.calls[0][1]()).toBe(false);
  expect(result.current.focusedMessageTarget?.clientId).toBe(target.clientId);
  expect(load).not.toHaveBeenCalled();
});

it('leaves the section for an ordinary task focus and ignores an older pending sidebar lookup', async () => {
  const { result, location, consume, error } = await readingSession();
  vi.spyOn(makerChatStore, 'loadAroundMessage').mockResolvedValue(null);
  await act(async () => {
    result.current.jumpToSearchHit({ ...jump, messageClientId: 'missing' }, consume);
    requestChatTaskFocus(sessionId, target.clientId);
  });
  expect(result.current.readingLocation).toBeNull();
  expect(location.section.isActive()).toBe(false);
  expect(result.current.focusedMessageTarget?.clientId).toBe(target.clientId);
  expect(consume).toHaveBeenCalledOnce();
  expect(error).not.toHaveBeenCalled();
});

it('does not let a superseded route overwrite a newer history result or consume a replacement route', async () => {
  const { result, location, error, consume } = await readingSession();
  const missing = { ...jump, messageClientId: 'missing' };
  vi.spyOn(makerChatStore, 'loadAroundMessage').mockResolvedValueOnce(target).mockResolvedValueOnce(null);
  await act(async () => {
    result.current.jumpToSearchHit(missing, consume);
    requestChatTaskFocus(sessionId, 'another', 'history-search');
  });
  expect(result.current.readingLocation).toBe(location);
  expect(result.current.focusedMessageTarget?.clientId).toBe('another');
  expect(consume).toHaveBeenCalledOnce();
  await act(async () => {
    result.current.jumpToSearchHit(missing, consume)?.();
    result.current.jumpToSearchHit({ ...jump, sessionId: 'elsewhere' }, consume);
  });
  expect(consume).toHaveBeenCalledOnce();
  expect(error).not.toHaveBeenCalled();
  expect(result.current.readingLocation).toBe(location);
});

it('exits the reading section without focusing the latest message and invalidates pending lookups', async () => {
  const { result, location, locate } = await readingSession();
  await act(async () => {
    requestChatTaskFocus(sessionId, 'pending-old', 'history-search');
    result.current.exitReadingLocation();
  });
  expect(locate.mock.calls.at(-1)?.[5]()).toBe(false);
  expect(result.current.readingLocation).toBeNull();
  expect(result.current.focusedMessageTarget).toBeNull();
  expect(location.section.isActive()).toBe(false);
});

it('jumps directly to cold user and answered ask_user targets via a single forward read per target and shows toast on failure', async () => {
  const coldSessionId = 'cold-nav-jump-session';
  const coldUser: HistoryChatMessage = {
    id: 'stored-cold-u1',
    clientId: 'cold-u1',
    role: 'user',
    content: 'Very old prompt',
    createdAt: new Date(1_000).toISOString(),
  };
  const coldUserSuccessor: HistoryChatMessage = {
    id: 'stored-cold-a1',
    clientId: 'cold-a1',
    role: 'assistant',
    content: 'Very old answer',
    createdAt: new Date(1_100).toISOString(),
  };
  const coldAsk: HistoryChatMessage = {
    id: 'stored-cold-ask2',
    clientId: 'cold-ask2',
    role: 'ask_user',
    content: 'Deploy target?',
    askUserStatus: 'answered',
    askUserRequestId: 'req-cold-2',
    askUserAnswers: { q1: 'prod' },
    createdAt: new Date(2_000).toISOString(),
  };
  const coldAskSuccessor: HistoryChatMessage = {
    id: 'stored-cold-a2',
    clientId: 'cold-a2',
    role: 'assistant',
    content: 'Deploying prod',
    createdAt: new Date(2_100).toISOString(),
  };
  const tailMsg: HistoryChatMessage = {
    id: 'stored-tail-20',
    clientId: 'tail-u20',
    role: 'user',
    content: 'Latest prompt',
    createdAt: new Date(20_000).toISOString(),
  };

  const pageAfter = vi.fn(async (opts: import('@cindy/maker-shared/message-window').HistoryViewAfterOptions) => {
    const rows = opts.anchorId === coldUser.clientId ? [coldUser, coldUserSuccessor]
      : opts.anchorId === coldAsk.clientId ? [coldAsk, coldAskSuccessor] : null;
    if (!rows) throw new Error('[NOT_FOUND] Missing anchor');
    return { version: 1 as const, items: projectHistoryView(rows, false, true),
      hasMoreNewer: true, nextNewerCursor: rows[1].id,
      hasMoreOlder: rows[0] === coldAsk, prevCursor: rows[0] === coldAsk ? coldAsk.id : null, reachedStoredEnd: false };
  });
  const page = vi.fn(async () => ({ version: 1 as const,
    items: projectHistoryView([tailMsg], false, true), nextCursor: 'cursor-page-19', hasMore: true }));
  const tail = new HistoryViewController<HistoryChatMessage>({ page, pageAfter, details: vi.fn(), expanded: vi.fn() });
  await tail.refresh();
  vi.spyOn(makerChatModule, 'getRemoteHistoryView').mockReturnValue(tail);
  const aroundSpy = vi.spyOn(transport, 'aroundMessagesByClientIdFor');
  const toastErrorSpy = vi.spyOn(toast, 'error').mockReturnValue('toast-id');

  const { result } = renderHook(() => useSessionMessageNavigation(coldSessionId, null, undefined, false));

  let userOk = false;
  await act(async () => {
    userOk = await result.current.locateNavRailTarget(coldUser.clientId);
  });
  expect(userOk).toBe(true);
  expect(aroundSpy).not.toHaveBeenCalled();
  expect(pageAfter).toHaveBeenCalledExactlyOnceWith({
    anchorId: coldUser.clientId, anchorKind: 'clientId', inclusive: true, lazyDetails: true,
  });
  expect(result.current.readingLocation?.section).toBeDefined();

  let askOk = false;
  await act(async () => {
    askOk = await result.current.locateNavRailTarget(coldAsk.clientId);
  });
  expect(askOk).toBe(true);
  expect(aroundSpy).not.toHaveBeenCalled();
  expect(pageAfter).toHaveBeenCalledTimes(2);
  expect(page).toHaveBeenCalledOnce();
  expect(result.current.readingLocation?.section).toBeDefined();

  let missingOk = true;
  await act(async () => {
    missingOk = await result.current.locateNavRailTarget('missing-client-id');
  });
  expect(missingOk).toBe(false);
  expect(toastErrorSpy).toHaveBeenCalledTimes(1);
});

it('falls back to locateCloudMessage for cloud-history search hits missing from local SQLite', async () => {
  const cloudSessionId = 'cloud-search-session';
  const toastErrorSpy = vi.spyOn(toast, 'error').mockReturnValue('toast-id');
  vi.spyOn(makerChatStore, 'loadAroundMessageClientId').mockResolvedValueOnce(null);
  const locateCloudMessage = vi.fn(async (clientId: string) => clientId === 'cloud-history:m-pruned-1');
  const consume = vi.fn();

  const { result } = renderHook(() => useSessionMessageNavigation(
    cloudSessionId,
    null,
    undefined,
    true,
    { locateCloudMessage },
  ));

  await act(async () => {
    result.current.jumpToSearchHit({
      kind: 'conversation-search',
      sessionId: cloudSessionId,
      messageId: 'cloud-history:m-pruned-1',
      messageClientId: 'cloud-history:m-pruned-1',
      messageIdKind: 'clientId',
    }, consume);
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(locateCloudMessage).toHaveBeenCalledWith('cloud-history:m-pruned-1');
  expect(result.current.focusedMessageTarget?.clientId).toBe('cloud-history:m-pruned-1');
  expect(toastErrorSpy).not.toHaveBeenCalled();
  expect(consume).toHaveBeenCalledTimes(1);
});

it.each([true, false])('restores the cloud question timeline only for a current rail jump (%s)', async current => {
  let active = true;
  const cloud = vi.fn(async () => {
    active = current;
    return true;
  });
  const { result, location, error } = await readingSession(cloud);
  vi.spyOn(history, 'locateSessionNavTarget').mockResolvedValue(null);
  await act(async () => {
    expect(await result.current.locateNavRailTarget('cloud-history:q', () => active)).toBe(current);
  });
  expect(cloud).toHaveBeenCalledWith('cloud-history:q');
  expect(result.current.readingLocation).toBe(current ? null : location);
  expect(error).not.toHaveBeenCalled();
});

it.each([
  ['not-found', false],
  ['error', false],
  ['error', true],
  ['loaded', true],
] as const)('only exits the historical section on ordinary task focus once the target is ready (%s, available=%s)', async (outcome, available) => {
  const { result, snapshot, location, error } = await readingSession();
  snapshot.messages = [];
  let release!: () => void;
  vi.spyOn(makerChatStore, 'loadAroundMessageClientId').mockImplementation(
    () => new Promise((resolve, reject) => {
      release = () => {
        if (outcome === 'loaded') {
          resolve({ ...target, clientId: 'resolved' });
          return;
        }
        if (available) snapshot.messages = [target];
        if (outcome === 'error') reject(new Error('offline'));
        else resolve(null);
      };
    }),
  );
  await act(async () => { requestChatTaskFocus(sessionId, target.clientId); });
  expect(result.current.readingLocation).toBe(location);
  expect(location.section.isActive()).toBe(true);
  await act(async () => { release(); });
  expect(result.current.readingLocation).toBe(available ? null : location);
  expect(location.section.isActive()).toBe(!available);
  expect(result.current.focusedMessageTarget?.clientId).toBe(
    outcome === 'loaded' ? 'resolved' : available ? target.clientId : 'old',
  );
  expect(error).toHaveBeenCalledTimes(available ? 0 : 1);
});

it.each(['forward', 'legacy'] as const)('cold-loads an off-page pending ask source target and exits detached reading for tail targets (%s)', async mode => {
  const askSessionId = 'ask-source-cold-session';
  const oldUser: HistoryChatMessage = {
    id: 'row-u-old',
    clientId: 'client-u-old',
    role: 'user',
    content: 'Please draft the announcement',
    createdAt: new Date(1_000).toISOString(),
  };
  const oldDraft: HistoryChatMessage = {
    id: 'row-asst-old',
    clientId: 'client-asst-old',
    role: 'assistant',
    content: 'Final draft ready for review.',
    createdAt: new Date(2_000).toISOString(),
  };
  const oldAskSuccessor: HistoryChatMessage = {
    id: 'row-after-old',
    clientId: 'client-after-old',
    role: 'user',
    content: 'Another topic',
    createdAt: new Date(4_000).toISOString(),
  };
  const tailMsg: HistoryChatMessage = {
    id: 'row-tail-latest',
    clientId: 'client-tail-latest',
    role: 'assistant',
    content: 'Latest reply',
    createdAt: new Date(20_000).toISOString(),
  };

  const page = vi.fn(async (before?: string) => {
    if (before === oldAskSuccessor.id) {
      return {
        version: 1 as const,
        items: projectHistoryView([oldUser, oldDraft], false, true),
        nextCursor: null,
        hasMore: false,
      };
    }
    return { version: 1 as const, items: projectHistoryView([tailMsg], false, true), nextCursor: 'cursor-older', hasMore: true };
  });
  const pageAfter = vi.fn(async (_opts: import('@cindy/maker-shared/message-window').HistoryViewAfterOptions) => {
    if (mode === 'legacy') {
      throw new Error("[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel 'local-db:messages:view-after' not allowed remotely");
    }
    return { version: 1 as const, items: projectHistoryView([oldUser, oldDraft], false, true),
      prevCursor: null, hasMoreOlder: false, nextNewerCursor: oldDraft.id, hasMoreNewer: true, reachedStoredEnd: false };
  });
  const tail = new HistoryViewController<HistoryChatMessage>({ page, pageAfter, details: vi.fn(), expanded: vi.fn() });
  await tail.refresh();

  if (mode === 'legacy') vi.spyOn(remoteProjectsStore, 'getSessionDeviceId').mockReturnValue('ask-source-host');
  vi.spyOn(makerChatModule, 'getRemoteHistoryView').mockReturnValue(tail);
  vi.spyOn(makerChatStore, 'getSnapshot').mockReturnValue({
    ...makerChatStore.getSnapshot(askSessionId),
    messages: [oldDraft, tailMsg],
  });
  const aroundSpy = vi.spyOn(transport, 'aroundMessagesByClientIdFor').mockImplementation(async (_sid, cid) => {
    if (cid === 'client-ask-old') {
      return [
        { ...oldUser, sessionId: askSessionId, agentMeta: null, toolUseId: null },
        { ...oldDraft, sessionId: askSessionId, agentMeta: null, toolUseId: null },
        {
          id: 'row-subagent-internal',
          clientId: 'client-subagent-internal',
          sessionId: askSessionId,
          role: 'assistant',
          content: 'Subagent scratchpad',
          createdAt: new Date(2_500).toISOString(),
          agentMeta: { parentUuid: 'toolu_01SubagentTest' },
          toolUseId: null,
        },
        {
          id: 'row-empty-asst',
          clientId: 'client-empty-asst',
          sessionId: askSessionId,
          role: 'assistant',
          content: '',
          createdAt: new Date(2_800).toISOString(),
          agentMeta: null,
          toolUseId: null,
        },
        {
          id: 'row-ask-old',
          clientId: 'client-ask-old',
          sessionId: askSessionId,
          role: 'ask_user',
          content: {
            status: 'pending',
            requestId: 'req-old-1',
            questions: [{ id: 'q1', question: 'How should I send the draft?' }],
          },
          createdAt: new Date(3_000).toISOString(),
          agentMeta: null,
          toolUseId: null,
        },
      ];
    }
    if (cid === oldDraft.clientId) {
      return [
        { ...oldUser, sessionId: askSessionId, agentMeta: null, toolUseId: null },
        { ...oldDraft, sessionId: askSessionId, agentMeta: null, toolUseId: null },
        { ...oldAskSuccessor, sessionId: askSessionId, agentMeta: null, toolUseId: null },
      ];
    }
    return [];
  });
  const toastErrorSpy = vi.spyOn(toast, 'error').mockReturnValue('toast-id');

  const { result } = renderHook(() => useSessionMessageNavigation(askSessionId, null, undefined, false));

  await act(async () => {
    result.current.locateFocusMessage('client-ask-old', {
      resolveAskAnchor: {
        persistId: 'client-ask-old',
        requestId: 'req-old-1',
        questions: [{ id: 'q1', question: 'How should I send the draft?' }],
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(aroundSpy.mock.calls).toEqual([
    [askSessionId, 'client-ask-old', { radius: 20 }],
    ...(mode === 'legacy' ? [[askSessionId, oldDraft.clientId, { radius: 60 }]] : []),
  ]);
  expect(pageAfter).toHaveBeenCalledExactlyOnceWith({ anchorId: oldDraft.clientId, anchorKind: 'clientId', inclusive: true, lazyDetails: true });
  expect(page.mock.calls).toEqual(mode === 'legacy' ? [[undefined], [oldAskSuccessor.id]] : [[undefined]]);
  expect(result.current.readingLocation?.section).toBeDefined();
  expect(result.current.focusedMessageTarget?.clientId).toBe(oldDraft.clientId);
  expect(toastErrorSpy).not.toHaveBeenCalled();

  const openedSection = result.current.readingLocation!.section;
  const focusRequest = result.current.focusedMessageTarget!.requestId;
  await act(async () => {
    result.current.locateFocusMessage(oldDraft.clientId);
  });
  expect(result.current.readingLocation?.section).toBe(openedSection);
  expect(result.current.focusedMessageTarget?.requestId).toBe(focusRequest + 1);
  expect(pageAfter).toHaveBeenCalledOnce();
  expect(page).toHaveBeenCalledTimes(mode === 'legacy' ? 2 : 1);

  await act(async () => {
    result.current.locateFocusMessage(tailMsg.clientId);
  });

  expect(result.current.readingLocation).toBeNull();
  expect(openedSection.isActive()).toBe(false);
  expect(result.current.focusedMessageTarget?.clientId).toBe(tailMsg.clientId);
});

it('restores the viewport before reconnecting without issuing a new focus request', async () => {
  const { result, location } = await readingSession();
  vi.spyOn(history, 'loadNewerSessionHistoryLocation').mockResolvedValue('connected');
  const focus = result.current.focusedMessageTarget;
  const beforeConnect = vi.fn(() => expect(location.section.isActive()).toBe(true));
  await act(async () => { await result.current.loadFollowingMessages({ isCurrent: () => true, beforeExit: beforeConnect }); });
  expect(beforeConnect).toHaveBeenCalledOnce();
  expect(result.current.readingLocation).toBeNull();
  expect(result.current.focusedMessageTarget).toBe(focus);
  expect(location.section.isActive()).toBe(false);
});

it.each(['removal', 'reset'] as const)('drops a section and its pending continuation after a history %s', async (event) => {
  let remove!: () => void;
  vi.spyOn(makerChatStore, 'subscribeToMessageRemovals').mockImplementation((_, call) => {
    remove = () => call(['stored']);
    return () => {};
  });
  const { result, location } = await readingSession();
  let finish!: (outcome: 'connected') => void;
  const load = vi.spyOn(history, 'loadNewerSessionHistoryLocation')
    .mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  const beforeConnect = vi.fn();
  await act(async () => {
    const continuation = result.current.loadFollowingMessages({ isCurrent: () => true, beforeExit: beforeConnect });
    if (event === 'removal') remove();
    else {
      location.tail.setActive(false);
      location.tail.reset();
    }
    finish('connected');
    await continuation;
  });
  expect(load.mock.calls[0]?.[1]()).toBe(false);
  expect(beforeConnect).not.toHaveBeenCalled();
  expect(result.current.readingLocation).toBeNull();
  expect(location.section.isActive()).toBe(false);
});

it.each([
  "[CHANNEL_NOT_ALLOWED] channel 'local-db:messages:view-after' not allowed remotely",
  "Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel 'local-db:messages:view-after' not allowed remotely",
  "channel 'local-db:messages:view-after' is not registered",
  "No handler registered for 'local-db:messages:view-after'",
])('recognizes a missing forward history channel reported as %s', (message) => {
  expect(makerChatModule.isHistoryViewAfterUnsupported(new Error(message))).toBe(true);
});

it.each(['NOT_FOUND', 'UNSUPPORTED_CAPABILITY', 'PERMISSION_DENIED', 'INVOKE_TIMEOUT', 'ABORTED'])('never downgrades a forward history failure with %s', (code) => {
  expect(makerChatModule.isHistoryViewAfterUnsupported(new Error(`[${code}] No handler registered for 'local-db:messages:view-after'`))).toBe(false);
});

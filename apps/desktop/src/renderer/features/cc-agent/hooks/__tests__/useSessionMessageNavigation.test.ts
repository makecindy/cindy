// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { HistoryViewController, projectHistoryView } from '@cindy/maker-shared/message-window';
import { requestChatTaskFocus } from '@/features/right-sidebar/plugins/background-tasks/chatTaskFocusIntent';
import * as makerChatModule from '@/lib/makerChatStore';
import { makerChatStore, type HistoryChatMessage } from '@/lib/makerChatStore';
import * as transport from '@/lib/makerTransport';
import { toast } from '@/lib/toast';
import * as history from '../../lib/sessionHistoryLocation';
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

async function readingSession() {
  const location = { sessionId, section: view(), tail: view() };
  const locate = vi.spyOn(history, 'locateSessionHistoryHit').mockResolvedValue({ location });
  const error = vi.spyOn(toast, 'error').mockReturnValue('failed');
  const snapshot = { ...makerChatStore.getSnapshot(sessionId), messages: [target] };
  vi.spyOn(makerChatStore, 'getSnapshot').mockReturnValue(snapshot);
  const { result } = renderHook(() => useSessionMessageNavigation(sessionId, null, undefined, false));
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

it('invalidates an earlier history lookup or continuation even on the direct path', async () => {
  const { result, locate, location, consume } = await readingSession();
  const load = vi.spyOn(makerChatStore, 'loadAroundMessage');
  const extend = vi.spyOn(history, 'loadNewerSessionHistoryLocation').mockResolvedValue('connected');
  await act(async () => {
    requestChatTaskFocus(sessionId, 'earlier', 'history-search');
    result.current.jumpToSearchHit(jump, consume);
  });
  expect(locate.mock.calls.at(-1)?.[5]()).toBe(false);
  expect(result.current.focusedMessageTarget?.clientId).toBe(target.clientId);
  expect(result.current.readingLocation).toBeNull();
  locate.mockResolvedValue({ location: { ...location, section: view() } });
  await act(async () => { requestChatTaskFocus(sessionId, 'old', 'history-search'); });
  await act(async () => {
    const resume = result.current.loadNewerInReadingLocation({ id: 'anchor', clientId: 'anchor', createdAt: new Date(1).toISOString() }, vi.fn());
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

it('restores the viewport before reconnecting without issuing a new focus request', async () => {
  const { result, location } = await readingSession();
  vi.spyOn(history, 'loadNewerSessionHistoryLocation').mockResolvedValue('connected');
  const focus = result.current.focusedMessageTarget;
  const beforeConnect = vi.fn(() => expect(location.section.isActive()).toBe(true));
  await act(async () => { await result.current.loadNewerInReadingLocation(undefined, beforeConnect); });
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
    const continuation = result.current.loadNewerInReadingLocation(undefined, beforeConnect);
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

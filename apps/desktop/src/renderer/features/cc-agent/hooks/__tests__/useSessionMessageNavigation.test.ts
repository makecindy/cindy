// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { HistoryViewController } from '@cindy/maker-shared/message-window';
import * as previewGuard from '@/components/chat/messageStreamAnnotationGuard';
import { requestChatTaskFocus } from '@/features/right-sidebar/plugins/background-tasks/chatTaskFocusIntent';
import { makerChatStore, type HistoryChatMessage } from '@/lib/makerChatStore';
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

it('keeps the historical section and message focus while annotating', async () => {
  const { result, location, locate, consume } = await readingSession();
  const blockPreview = vi.spyOn(previewGuard, 'focusBlockingAnnotationPreview').mockReturnValue(true);
  const next = { sessionId, section: view(), tail: view() };
  next.section.setActive(true);
  locate.mockResolvedValue({ location: next });
  await act(async () => { requestChatTaskFocus(sessionId, 'different', 'history-search'); });
  await act(async () => { await result.current.resumeTimeline(); });
  await act(async () => { result.current.jumpToSearchHit(jump, consume); });
  expect(blockPreview).toHaveBeenCalledWith(true, result.current.previewStreamId);
  expect(result.current.readingLocation).toBe(location);
  expect(result.current.focusedMessageTarget?.clientId).toBe('old');
  expect(location.section.isActive()).toBe(true);
  expect(next.section.isActive()).toBe(false);
  expect(consume).toHaveBeenCalledOnce();
});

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
  const extend = vi.spyOn(history, 'extendSessionHistoryLocation').mockResolvedValue('connected');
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
    const resume = result.current.resumeTimeline({ ...target, clientId: 'anchor', createdAt: new Date(1).toISOString() });
    result.current.jumpToSearchHit(jump, consume);
    await resume;
  });
  expect(extend.mock.calls[0][2]()).toBe(false);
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

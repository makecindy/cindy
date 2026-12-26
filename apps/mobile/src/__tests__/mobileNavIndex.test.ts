import { ASYNC_QUESTION_REPLY_CLIENT_ID_PREFIX } from '@cindy/maker-shared/interaction';
import { describe, expect, it } from 'vitest';
import {
  classifyNavIndexError, filterNavIndexByBoundary, mapNavIndexEntryToMyQuestion,
  mergeLoadedWithIndexedQuestions, normalizeNavIndexPageResult, prependOlderNavIndexQuestions,
  shouldFetchMobileNavIndex, type MobileNavIndexEntry,
} from '../session/mobileNavIndex';
import { currentMyQuestion, type MyQuestion } from '../session/myQuestions';
import { buildMobileMessageRenderItems, type MobileMessageRenderItem } from '../session/messageRenderModel';

const entry = (id: string, ms?: number): MobileNavIndexEntry => ({
  id, sender: ms === undefined ? {} : { createdAt: new Date(ms).toISOString() }, isOwn: true, preview: id,
});
const question = (clientId: string, createdAtMs?: number, rowKey = ''): MyQuestion => ({
  clientId, createdAtMs, rowKey, preview: clientId, isOwn: true,
});
const assistantWindow = () => buildMobileMessageRenderItems([{
  id: 'assistant', clientId: 'assistant', sessionId: 'session', role: 'assistant',
  content: 'An answer', toolUseId: null, agentMeta: null, createdAt: new Date(20).toISOString(),
}]);
const activeInput = {
  settingsOpen: true, hasUnloadedHistory: true, isWorker: false, companionChat: false,
  isScheduleDetail: false, remoteHistoryAvailable: true, creationBlocksReads: false,
  deviceId: 'device', sessionId: 'session',
};

describe('mobile question index', () => {
  it('normalizes paginated and older array replies', () => {
    const entries = [entry('u1')];
    const current = { entries, hasMore: true, nextCursor: { createdAt: 10, rowid: 12 }, clearedAtMs: null };
    expect(normalizeNavIndexPageResult(current, 99)).toEqual(current);
    expect(normalizeNavIndexPageResult(entries, 99)).toEqual({ entries, hasMore: false, nextCursor: null, clearedAtMs: 99 });
    expect(normalizeNavIndexPageResult({ ...current, hasMore: true, nextCursor: null }, null)).toBeNull();
    expect(normalizeNavIndexPageResult({ ...current, entries: [{ id: 'broken' }] }, null)).toBeNull();
  });

  it.each([{ createdAt: Infinity, rowid: 1 }, { createdAt: 3, rowid: 2.5 }, { createdAt: 3, rowid: 0 }])(
    'rejects an unusable history cursor %j',
    nextCursor => expect(normalizeNavIndexPageResult({ entries: [], hasMore: true, clearedAtMs: null, nextCursor }, null)).toBeNull(),
  );

  it.each([
    [{ code: 'DEVICE_LINK_CHANNEL_NOT_ALLOWED' }, 'unsupported', 'NAV_INDEX_UNSUPPORTED'],
    ['[CHANNEL_NOT_ALLOWED] private context', 'unsupported', 'NAV_INDEX_UNSUPPORTED'],
    [{ code: 'IPC_ERROR', message: '[UNSUPPORTED_CAPABILITY] private context' }, 'unsupported', 'NAV_INDEX_UNSUPPORTED'],
    [{ code: 'ACCESS_REVOKED' }, 'denied', 'SYNC_ACCESS_REVOKED'],
    ['[PERMISSION_DENIED] private context', 'denied', 'SYNC_PERMISSION_DENIED'],
    [{ name: 'AbortError' }, 'aborted', 'SYNC_ABORTED'],
    ...['ABORT_ERR', 'ABORTED', 'CANCELLED', 'CANCELED'].map((code): [unknown, string, string] => [{ code }, 'aborted', 'SYNC_ABORTED']),
    [{ code: 'PAYLOAD_TOO_LARGE' }, 'oversized', 'NAV_INDEX_OVERSIZED'],
    ['[PRECONDITION_FAILED] REMOTE_NAV_INDEX_TOO_LARGE', 'oversized', 'NAV_INDEX_OVERSIZED'],
    [{ code: 'INVALID_NAV_INDEX_PAYLOAD' }, 'other', 'NAV_INDEX_INVALID_PAYLOAD'],
    [new Error('private context'), 'other', 'SYNC_FAILED'],
  ])('classifies %j into controlled diagnostics', (error, kind, code) => {
    expect(classifyNavIndexError(error)).toEqual({ kind, code });
  });

  it('carries question type, timestamp, and the projected remote author', () => {
    expect(mapNavIndexEntryToMyQuestion({ ...entry('answer', 13), isAnswer: true, attachmentsOnly: 1,
      answerRequestId: 'request', responderName: 'Teammate' })).toMatchObject({
      clientId: 'answer', rowKey: '', createdAtMs: 13, attachmentKind: 'image', answerRequestId: 'request', responderName: 'Teammate',
    });
    expect(mapNavIndexEntryToMyQuestion({ ...entry('orca'), isOwn: false, orcaSource: 'worker',
      sender: { automationOrigin: { kind: 'session', orca: true, orcaSenderLabel: 'Backend' }, sharedAuthorName: 'Alex' } }))
      .toMatchObject({ source: { agentSender: { kind: 'worker', role: 'Backend' }, sharedAuthorName: 'Alex' } });
    expect(mapNavIndexEntryToMyQuestion({ ...entry('im'), isOwn: false, attachmentsOnly: 2,
      sender: { hookSource: { im: 'telegram', origin: { sender: { id: 'Alex' }, chat: { name: 'Group' } } } } }))
      .toMatchObject({ attachmentKind: 'file', imSenderName: 'Alex', source: { hookSource: { im: 'telegram', channelName: 'Group' } } });
  });

  it('keeps the attachment type from the index for attachment-only prompts', () => {
    const image = { ...entry('image', 13), preview: 'photo.png', attachmentKind: 'image' as const };
    const file = { ...entry('file', 14), preview: 'notes.pdf', attachmentKind: 'file' as const };
    expect(mapNavIndexEntryToMyQuestion(image).attachmentKind).toBe('image');
    expect(mapNavIndexEntryToMyQuestion(file).attachmentKind).toBe('file');
    expect(mapNavIndexEntryToMyQuestion({ ...entry('unnamed', 15), attachmentsOnly: 1 }).attachmentKind).toBe('file');
  });

  it('stops at the side-chat boundary while keeping equal and missing timestamps', () => {
    const entries = [entry('before', 9), entry('equal', 10), { ...entry('invalid'), sender: { createdAt: 'invalid' } }, entry('missing')];
    expect(filterNavIndexByBoundary(entries, 10)).toEqual({ entries: entries.slice(1), hitBoundary: true });
    expect(filterNavIndexByBoundary(entries, undefined)).toEqual({ entries, hitBoundary: false });
  });

  it('inserts a detached loaded window into the correct time range and uses richer loaded entries', () => {
    const indexed = [question('1', 1), question('3', 3), question('5', 5), question('6', 6)];
    const loaded = [question('2', 2, 'row2'), question('3', 3, 'row3'), question('4', 4, 'row4')];
    const result = mergeLoadedWithIndexedQuestions(indexed, loaded);
    expect(result.map(row => row.clientId)).toEqual(['1', '2', '3', '4', '5', '6']);
    expect(result[2]).toBe(loaded[1]);
    expect(mergeLoadedWithIndexedQuestions(null, loaded)).toBe(loaded);
  });

  it('uses the existing timeline as an anchor for rows without reliable timestamps', () => {
    const indexed = [question('older'), question('anchor'), question('later')];
    const loaded = [question('island', NaN, 'island-row'), question('anchor', undefined, 'anchor-row')];
    expect(mergeLoadedWithIndexedQuestions(indexed, loaded).map(row => row.clientId))
      .toEqual(['older', 'island', 'anchor', 'later']);
  });

  it('prefers the queued reply to an answered card across page boundaries', () => {
    const clientId = `${ASYNC_QUESTION_REPLY_CLIENT_ID_PREFIX}request:123`;
    const card = { ...question('card', 9, 'loaded-card'), answerRequestId: 'request' };
    const reply = { ...question(clientId, 10), answerRequestId: 'request' };
    expect(prependOlderNavIndexQuestions([reply], [card])).toEqual([reply]);
    expect(mergeLoadedWithIndexedQuestions([card], [reply])).toEqual([reply]);
  });

  it('only enables while an eligible menu is open', () => {
    expect(shouldFetchMobileNavIndex(activeInput)).toBe(true);
    for (const patch of [
      { settingsOpen: false }, { hasUnloadedHistory: false }, { isWorker: true }, { companionChat: true },
      { isScheduleDetail: true }, { remoteHistoryAvailable: false }, { creationBlocksReads: true },
      { deviceId: '' }, { sessionId: '' },
    ]) expect(shouldFetchMobileNavIndex({ ...activeInput, ...patch })).toBe(false);
  });

  it('highlights the latest indexed question in a live window with no loaded questions', () => {
    const items = assistantWindow();
    const position = { anchor: { key: items[0].key, viewportOffset: 0 }, atEnd: false };
    const questions = [question('first', 1), question('latest', 19)];
    expect(currentMyQuestion(questions, items, position)).toBe('latest');
  });

  it('uses the anchor timestamp in a detached window with no loaded questions', () => {
    const items = assistantWindow();
    const position = { anchor: { key: items[0].key, viewportOffset: 0 }, atEnd: false };
    const questions = [question('first', 1), question('closest', 20), question('undated', NaN), question('latest', 30)];
    expect(currentMyQuestion(questions, items, position, true)).toBe('closest');
    const fork: MobileMessageRenderItem = { type: 'fork_origin', key: 'fork', parentSessionId: 'parent', forkedAtMessageId: 'source' };
    const forkPosition = { anchor: { key: fork.key, viewportOffset: 0 }, atEnd: false };
    expect(currentMyQuestion(questions, [fork, ...items], forkPosition, true)).toBe('closest');
    expect(currentMyQuestion([question('first', 21), question('later', 22)], items, position, true)).toBe('first');
    expect(currentMyQuestion([question('first'), question('undated', NaN)], items, position, true)).toBe('undated');
  });

  it('highlights the adjacent older question at the start of the detached window', () => {
    const questions = [question('oldest'), question('previous'), question('visible', 3, 'visible-row'), question('latest', 4)];
    const items = [{ key: 'start' }, { key: 'visible-row' }] as MobileMessageRenderItem[];
    expect(currentMyQuestion(questions, items, { anchor: { key: 'start', viewportOffset: 0 }, atEnd: false })).toBe('previous');
    expect(currentMyQuestion(questions, items, undefined, true)).toBe('visible');
    expect(currentMyQuestion(questions, items, { anchor: null, atEnd: true })).toBe('latest');
  });
});

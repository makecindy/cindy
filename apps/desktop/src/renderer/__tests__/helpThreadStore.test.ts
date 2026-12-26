import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  __hydrateHelpThreadForTest,
  __resetHelpThreadStoreForTest,
  appendAssistantMessage,
  appendUserMessage,
  askHelp,
  getHelpThreadState,
  markMessageFeedbackSubmitted,
  resetHelpThread,
} from '@/lib/helpThreadStore';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { HelpAnswerResult, HelpMessage } from '@/../shared/helpTypes';

const UNOWNED_KEY = 'xdt-help-thread-v1';
const KEY = `${UNOWNED_KEY}:account-a`;

function createStorageMock() {
  let store: Record<string, string> = {};
  return {
    getItem: (k: string): string | null => (k in store ? store[k] : null),
    setItem: (k: string, v: string): void => {
      store[k] = String(v);
    },
    removeItem: (k: string): void => {
      delete store[k];
    },
    clear: (): void => {
      store = {};
    },
  };
}

let storageMock: ReturnType<typeof createStorageMock>;

function setHelpAsk(impl: (request: { messages: HelpMessage[] }) => Promise<HelpAnswerResult>): void {
  (window as unknown as { electronAPI: { maker: { helpAsk: unknown } } }).electronAPI.maker.helpAsk = impl;
}

beforeEach(() => {
  storageMock = createStorageMock();
  vi.stubGlobal('localStorage', storageMock);
  vi.stubGlobal('window', {
    electronAPI: { maker: { helpAsk: async () => ({ kind: 'no-answer' }) as HelpAnswerResult } },
  });
  setDataOwnerGeneration('account-a');
  __resetHelpThreadStoreForTest();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('hydrate', () => {
  it('loads valid persisted messages', () => {
    storageMock.setItem(
      KEY,
      JSON.stringify({ messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'yo' }] }),
    );
    __hydrateHelpThreadForTest();
    expect(getHelpThreadState().messages).toHaveLength(2);
  });

  it('stays empty on invalid JSON', () => {
    storageMock.setItem(KEY, '{not json');
    __hydrateHelpThreadForTest();
    expect(getHelpThreadState().messages).toHaveLength(0);
  });

  it('stays empty when nothing is persisted', () => {
    __hydrateHelpThreadForTest();
    expect(getHelpThreadState().messages).toHaveLength(0);
  });

  it('filters out malformed entries', () => {
    storageMock.setItem(
      KEY,
      JSON.stringify({ messages: [{ role: 'user', content: 'ok' }, { role: 'x' }, { foo: 1 }] }),
    );
    __hydrateHelpThreadForTest();
    expect(getHelpThreadState().messages).toEqual([
      { role: 'user', content: 'ok', id: expect.any(String) },
    ]);
  });

  it('backfills stable ids on messages that pre-date the id field', () => {
    storageMock.setItem(
      KEY,
      JSON.stringify({
        messages: [
          { role: 'user', content: 'a' },
          { role: 'assistant', content: 'b' },
        ],
      }),
    );
    __hydrateHelpThreadForTest();
    const messages = getHelpThreadState().messages;
    expect(messages).toHaveLength(2);
    expect(typeof messages[0].id).toBe('string');
    expect(typeof messages[1].id).toBe('string');
    expect(messages[0].id).not.toBe(messages[1].id);
  });

  it('preserves the existing id on already-tagged messages', () => {
    storageMock.setItem(
      KEY,
      JSON.stringify({
        messages: [{ role: 'user', content: 'a', id: 'preserved-id' }],
      }),
    );
    __hydrateHelpThreadForTest();
    expect(getHelpThreadState().messages[0].id).toBe('preserved-id');
  });
});

describe('askHelp', () => {
  it('appends the user message then the assistant answer (with action)', async () => {
    setHelpAsk(async () => ({
      kind: 'ai',
      answer: 'Use Import.',
      action: { kind: 'settings-tab', tab: 'import' },
    }));
    await askHelp('how?', 'en');
    const { messages, pending } = getHelpThreadState();
    expect(pending).toBe(false);
    expect(messages).toEqual([
      { role: 'user', content: 'how?', id: expect.any(String) },
      {
        role: 'assistant',
        content: 'Use Import.',
        action: { kind: 'settings-tab', tab: 'import' },
        id: expect.any(String),
      },
    ]);
  });

  it('sets pending during flight and clears it after', async () => {
    let resolve!: (r: HelpAnswerResult) => void;
    setHelpAsk(() => new Promise<HelpAnswerResult>((r) => { resolve = r; }));
    const p = askHelp('q', 'en');
    expect(getHelpThreadState().pending).toBe(true);
    expect(getHelpThreadState().messages).toHaveLength(1);
    resolve({ kind: 'ai', answer: 'a' });
    await p;
    expect(getHelpThreadState().pending).toBe(false);
    expect(getHelpThreadState().messages).toHaveLength(2);
  });

  it('ignores a second send while one is pending', async () => {
    let resolve!: (r: HelpAnswerResult) => void;
    setHelpAsk(() => new Promise<HelpAnswerResult>((r) => { resolve = r; }));
    const p = askHelp('q1', 'en');
    await askHelp('q2', 'en');
    expect(getHelpThreadState().messages).toEqual([
      { role: 'user', content: 'q1', id: expect.any(String) },
    ]);
    resolve({ kind: 'ai', answer: 'a' });
    await p;
  });

  it('drops a late answer after the thread was reset (epoch guard)', async () => {
    let resolve!: (r: HelpAnswerResult) => void;
    setHelpAsk(() => new Promise<HelpAnswerResult>((r) => { resolve = r; }));
    const p = askHelp('q', 'en');
    resetHelpThread();
    resolve({ kind: 'ai', answer: 'late' });
    await p;
    expect(getHelpThreadState().messages).toHaveLength(0);
  });

  it('stores a no-answer result as an empty assistant turn', async () => {
    setHelpAsk(async () => ({ kind: 'no-answer' }));
    await askHelp('q', 'en');
    expect(getHelpThreadState().messages[1]).toEqual({
      role: 'assistant',
      content: '',
      id: expect.any(String),
    });
  });
});

describe('appendAssistantMessage', () => {
  it('is a no-op when the thread is empty (late append after reset)', () => {
    appendAssistantMessage({ kind: 'ai', answer: 'stray' });
    expect(getHelpThreadState().messages).toHaveLength(0);
  });
});

describe('markMessageFeedbackSubmitted', () => {
  it('tags the matching assistant message with the draft id', () => {
    appendUserMessage('q');
    appendAssistantMessage({ kind: 'ai', answer: 'a' });
    const assistantId = getHelpThreadState().messages[1].id;
    expect(assistantId).toBeTruthy();
    markMessageFeedbackSubmitted(assistantId!, 'draft-1');
    expect(getHelpThreadState().messages[1].feedbackDraftId).toBe('draft-1');
    expect(getHelpThreadState().messages[0].feedbackDraftId).toBeUndefined();
  });

  it('is a no-op when the id is unknown (defensive against stale clicks)', () => {
    appendUserMessage('q');
    appendAssistantMessage({ kind: 'ai', answer: 'a' });
    markMessageFeedbackSubmitted('not-a-real-id', 'draft-x');
    expect(getHelpThreadState().messages[1].feedbackDraftId).toBeUndefined();
  });

  it('is a no-op when the target is a user row (defensive)', () => {
    appendUserMessage('q');
    const userId = getHelpThreadState().messages[0].id;
    markMessageFeedbackSubmitted(userId!, 'draft-x');
    expect(getHelpThreadState().messages[0].feedbackDraftId).toBeUndefined();
  });
});

describe('persistence', () => {
  it('coalesces writes within the debounce window', () => {
    vi.useFakeTimers();
    const setItem = vi.spyOn(storageMock, 'setItem');
    appendUserMessage('a');
    appendUserMessage('b');
    expect(setItem).not.toHaveBeenCalled();
    vi.advanceTimersByTime(150);
    expect(setItem).toHaveBeenCalledTimes(1);
    const saved = JSON.parse(storageMock.getItem(KEY) ?? '{}') as { messages: { content: string }[] };
    expect(saved.messages.map((m) => m.content)).toEqual(['a', 'b']);
  });

  it('reset clears both memory and persisted storage', () => {
    vi.useFakeTimers();
    appendUserMessage('a');
    vi.advanceTimersByTime(150);
    expect(storageMock.getItem(KEY)).toBeTruthy();
    resetHelpThread();
    expect(getHelpThreadState().messages).toHaveLength(0);
    expect(storageMock.getItem(KEY)).toBeNull();
  });
});

describe('account isolation', () => {
  const contents = () => getHelpThreadState().messages.map((m) => m.content);

  it('neither shows nor sends another account\'s thread, and brings each one back', async () => {
    const sent: string[][] = [];
    setHelpAsk(async ({ messages }) => {
      sent.push(messages.map((m) => m.content));
      return { kind: 'ai', answer: `answer ${sent.length}` };
    });
    await askHelp('from a', 'en');

    setDataOwnerGeneration(null);
    expect(contents()).toEqual([]);
    setDataOwnerGeneration('account-b');
    expect(contents()).toEqual([]);
    await askHelp('from b', 'en');
    expect(sent).toEqual([['from a'], ['from b']]);

    setDataOwnerGeneration('account-a');
    expect(contents()).toEqual(['from a', 'answer 1']);
    resetHelpThread();
    setDataOwnerGeneration('account-b');
    expect(contents()).toEqual(['from b', 'answer 2']);
  });

  it('drops an answer that arrives after switching accounts', async () => {
    const resolvers: ((r: HelpAnswerResult) => void)[] = [];
    setHelpAsk(() => new Promise<HelpAnswerResult>((r) => { resolvers.push(r); }));
    const fromA = askHelp('from a', 'en');
    setDataOwnerGeneration('account-b');
    expect(getHelpThreadState().pending).toBe(false);
    const fromB = askHelp('from b', 'en');

    resolvers[0]({ kind: 'ai', answer: 'for a' });
    await fromA;
    expect(contents()).toEqual(['from b']);
    expect(getHelpThreadState().pending).toBe(true);

    resolvers[1]({ kind: 'ai', answer: 'for b' });
    await fromB;
    expect(contents()).toEqual(['from b', 'for b']);
  });

  it('keeps a pending question when the same account is refreshed', async () => {
    let resolve!: (r: HelpAnswerResult) => void;
    setHelpAsk(() => new Promise<HelpAnswerResult>((r) => { resolve = r; }));
    const asked = askHelp('q', 'en');
    setDataOwnerGeneration('account-a');
    resolve({ kind: 'ai', answer: 'a' });
    await asked;
    expect(contents()).toEqual(['q', 'a']);
  });

  it('shows a thread saved without an account to nobody and removes it', () => {
    storageMock.setItem(UNOWNED_KEY, JSON.stringify({ messages: [{ role: 'user', content: 'whose?' }] }));
    __hydrateHelpThreadForTest();
    expect(contents()).toEqual([]);
    setDataOwnerGeneration('account-b');
    expect(contents()).toEqual([]);
    expect(storageMock.getItem(UNOWNED_KEY)).toBeNull();
  });

  it('sends and saves nothing while no account is active', async () => {
    vi.useFakeTimers();
    const ask = vi.fn(async () => ({ kind: 'no-answer' }) as HelpAnswerResult);
    setHelpAsk(ask);
    const setItem = vi.spyOn(storageMock, 'setItem');
    setDataOwnerGeneration(null);
    await askHelp('q', 'en');
    vi.advanceTimersByTime(150);
    expect(ask).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
    expect(contents()).toEqual([]);
  });
});

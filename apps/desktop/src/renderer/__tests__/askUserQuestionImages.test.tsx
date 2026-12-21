// @vitest-environment jsdom

import { createElement } from 'react';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import i18n from '@/i18n';
import { SplitPaneFocusContext } from '@/features/cc-agent/splitPaneFocus';
import type { ChatMessage, PendingAskUser } from '@/lib/makerChatStore';
import { AskUserQuestionBubble } from '../components/chat/AskUserQuestionBubble';
import { AskUserQuestionPrompt } from '../components/new-chat/AskUserQuestionPrompt';

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const BLOB_URL_1 = `cindy-media://blobs/${'1'.repeat(64)}.png`;
const BLOB_URL_2 = `cindy-media://blobs/${'2'.repeat(64)}.png`;

function makeImageFile(name: string, path?: string, type = 'image/png'): File {
  const file = new File([PNG_BYTES], name, { type });
  if (path) Object.defineProperty(file, 'path', { value: path });
  return file;
}

const electronApiMocks = {
  getFilePath: vi.fn((file: File) => (file as File & { path?: string }).path ?? ''),
  cacheImageFromBuffer: vi.fn(async () => ({ url: BLOB_URL_1 })),
  cacheImageFromPath: vi.fn(async ({ originalName }: { originalName?: string }) => ({
    url: originalName?.includes('second') ? BLOB_URL_2 : BLOB_URL_1,
  })),
  readImageFromClipboard: vi.fn(async (): Promise<ArrayBuffer | null> => null),
  cleanupCachedImages: vi.fn(async () => undefined),
};

beforeEach(async () => {
  await i18n.changeLanguage('en');
  vi.clearAllMocks();
  (window as unknown as { electronAPI?: Record<string, unknown> }).electronAPI = {
    ...electronApiMocks,
  };
});

afterEach(() => {
  cleanup();
});

function renderPrompt(
  pending: PendingAskUser,
  options?: { allowImageAttachments?: boolean; onAnswer?: ReturnType<typeof vi.fn> },
) {
  const onAnswer = options?.onAnswer ?? vi.fn();
  const view = render(
    createElement(AskUserQuestionPrompt, {
      sessionId: 'sess-img',
      allowImageAttachments: options?.allowImageAttachments ?? true,
      pending,
      onAnswer,
      viewerState: 'expanded',
      onViewerStateChange: () => {},
      draft: null,
      onDraftChange: () => {},
    }),
  );
  return { view, onAnswer };
}

describe('AskUserQuestionPrompt paste ownership', () => {
  const card = (
    sessionId: string,
    enabled: boolean,
    focused: boolean,
    { freeText = false, hostVisible = true, minimized = false, allowImages = true } = {},
  ) => (
    <SplitPaneFocusContext.Provider value={focused}>
      <AskUserQuestionPrompt
        sessionId={sessionId}
        keyboardShortcutsEnabled={enabled}
        allowImageAttachments={allowImages}
        hostVisible={hostVisible}
        pending={{ requestId: sessionId, delivery: 'async', questions: [{
          question: sessionId, options: freeText ? [] : [{ label: 'Select' }],
        }] }}
        onAnswer={vi.fn()}
        viewerState={minimized ? 'minimized' : 'expanded'}
        onViewerStateChange={vi.fn()}
        draft={null}
        onDraftChange={vi.fn()}
      />
    </SplitPaneFocusContext.Provider>
  );

  const pasteImage = async (target: EventTarget) => {
    const file = makeImageFile('clip.png');
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: { items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }] },
    });
    await act(async () => { target.dispatchEvent(event); });
    return event.defaultPrevented;
  };

  it.each([
    { enabled: false, focused: true },
    { enabled: true, focused: false },
  ])('routes unfocused paste to the active task, not the first listener ($enabled, $focused)', async ({ enabled, focused }) => {
    const pair = (activeFirst: boolean) => (
      <>
        {card('A', activeFirst || enabled, activeFirst || focused)}
        {card('B', !activeFirst || enabled, !activeFirst || focused)}
      </>
    );
    const view = render(pair(false));
    expect(await pasteImage(document.body)).toBe(true);
    expect(electronApiMocks.cacheImageFromBuffer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: 'B' }));
    view.rerender(pair(true));
    expect(await pasteImage(document.body)).toBe(true);
    expect(electronApiMocks.cacheImageFromBuffer).toHaveBeenCalledTimes(2);
    expect(electronApiMocks.cacheImageFromBuffer).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: 'A' }));
  });

  it.each([{ hostVisible: false }, { minimized: true }, { allowImages: false }])(
    'does not intercept a window paste when unavailable (%j)',
    async (options) => {
      render(card('A', true, true, options));
      expect(await pasteImage(document.body)).toBe(false);
      expect(electronApiMocks.cacheImageFromBuffer).not.toHaveBeenCalled();
    },
  );

  it('keeps native text paste and leaves another input alone', async () => {
    const view = render(<><input aria-label="Search" />{card('A', true, true, { freeText: true })}</>);
    expect(document.activeElement).toBe(view.getByPlaceholderText('Type your answer…'));
    expect(fireEvent.paste(document.body, {
      clipboardData: { items: [{ kind: 'string', type: 'text/plain' }] },
    })).toBe(true);
    expect(await pasteImage(view.getByLabelText('Search'))).toBe(false);
    expect(electronApiMocks.cacheImageFromBuffer).not.toHaveBeenCalled();
  });

  it('does not steal focus or global paste but still accepts a paste directly into the inactive answer field', async () => {
    const view = render(<><input aria-label="Search" autoFocus />{card('A', false, true, { freeText: true })}</>);
    expect(document.activeElement).toBe(view.getByLabelText('Search'));
    expect(await pasteImage(document.body)).toBe(false);
    expect(electronApiMocks.cacheImageFromBuffer).not.toHaveBeenCalled();
    const answer = view.getByPlaceholderText('Type your answer…');
    answer.focus();
    expect(await pasteImage(answer)).toBe(true);
    expect(electronApiMocks.cacheImageFromBuffer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: 'A' }));
  });
});

describe('AskUserQuestionPrompt local async image attachments', () => {
  it.each([false, true])('submits a pasted image without fabricating text (empty DOM file: %s)', async empty => {
    const { view, onAnswer } = renderPrompt({
      requestId: 'req-async-pure',
      delivery: 'async',
      questions: [
        {
          question: 'Which screen has the bug?',
          options: [{ label: 'Option A' }, { label: 'Option B' }],
        },
      ],
    });

    if (empty) electronApiMocks.readImageFromClipboard.mockResolvedValueOnce(PNG_BYTES.buffer);
    const pastedFile = empty ? new File([], 'clip.png', { type: 'image/png' }) : makeImageFile('clip.png');
    const pasteEvent = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(pasteEvent, 'clipboardData', {
      value: {
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => pastedFile }],
      },
    });
    await act(async () => {
      window.dispatchEvent(pasteEvent);
    });

    await waitFor(() => {
      expect(view.getByTestId('ask-user-image-strip')).not.toBeNull();
    });
    expect(electronApiMocks.readImageFromClipboard).toHaveBeenCalledTimes(empty ? 1 : 0);
    expect(electronApiMocks.cacheImageFromBuffer).toHaveBeenCalledWith(expect.objectContaining({ buffer: PNG_BYTES }));
    expect(electronApiMocks.cacheImageFromBuffer).toHaveBeenCalledOnce();

    fireEvent.click(view.getByRole('button', { name: 'Send answer' }));

    expect(onAnswer).toHaveBeenCalledTimes(1);
    const [reqId, answers, attachments] = onAnswer.mock.calls[0];
    expect(reqId).toBe('req-async-pure');
    expect(answers).toEqual({ 'Which screen has the bug?': '' });
    expect(attachments).toHaveLength(1);
    expect(attachments[0]).toMatchObject({ category: 'image', url: BLOB_URL_1 });
  });

  it('keeps single-select 1-click fast path and supports option + note + drop + pick + remove in draft mode', async () => {
    const fast = renderPrompt({
      requestId: 'req-fast',
      delivery: 'async',
      questions: [{ question: 'Pick fast?', options: [{ label: 'Plan A' }, { label: 'Plan B' }] }],
    });
    fireEvent.click(fast.view.getByText('Plan A'));
    expect(fast.onAnswer).toHaveBeenCalledWith('req-fast', { 'Pick fast?': 'Plan A' });
    cleanup();

    const { view, onAnswer } = renderPrompt({
      requestId: 'req-combo',
      delivery: 'async',
      questions: [{ question: 'Which option?', options: [{ label: 'Plan A' }, { label: 'Plan B' }] }],
    });

    const firstFile = makeImageFile('first.png', 'C:\\shots\\first.png');
    const cardRoot = view.getByTestId('ask-user-add-image').closest('div.relative')!;
    fireEvent.drop(cardRoot, {
      dataTransfer: { types: ['Files'], files: [firstFile] },
    });
    await waitFor(() => {
      expect(view.getByAltText('first.png')).not.toBeNull();
    });

    const secondFile = makeImageFile('second.png', 'C:\\shots\\second.png');
    fireEvent.change(view.getByTestId('ask-user-image-input'), {
      target: { files: [secondFile] },
    });
    await waitFor(() => {
      expect(view.getByAltText('second.png')).not.toBeNull();
    });

    fireEvent.click(view.getByRole('button', { name: 'Remove first.png' }));
    expect(view.queryByAltText('first.png')).toBeNull();
    expect(view.getByAltText('second.png')).not.toBeNull();

    fireEvent.click(view.getByText('Plan B'));
    expect(onAnswer).not.toHaveBeenCalled();

    fireEvent.change(view.getByPlaceholderText('Type your answer…'), {
      target: { value: 'Button alignment is off' },
    });
    fireEvent.click(view.getByRole('button', { name: 'Send answer' }));

    expect(onAnswer).toHaveBeenCalledTimes(1);
    const [reqId, answers, attachments] = onAnswer.mock.calls[0];
    expect(reqId).toBe('req-combo');
    expect(answers).toEqual({
      'Which option?': JSON.stringify(['Plan B', 'Button alignment is off']),
    });
    expect(attachments).toHaveLength(1);
    expect(attachments[0]).toMatchObject({ name: 'second.png', url: BLOB_URL_2 });
  });

  it('rejects non-image files inline and hides image controls on sync, form, and remote questions', async () => {
    const syncView = renderPrompt({
      requestId: 'req-sync',
      questions: [{ question: 'Blocking?', options: [{ label: 'Yes' }] }],
    });
    expect(syncView.view.queryByTestId('ask-user-add-image')).toBeNull();
    cleanup();

    const remoteView = renderPrompt(
      {
        requestId: 'req-remote',
        delivery: 'async',
        questions: [{ question: 'Remote?', options: [{ label: 'Yes' }] }],
      },
      { allowImageAttachments: false },
    );
    expect(remoteView.view.queryByTestId('ask-user-add-image')).toBeNull();
    cleanup();

    const formView = renderPrompt({
      requestId: 'req-form',
      delivery: 'async',
      questions: [{ question: 'Required?', answerConstraints: { required: true } }],
    });
    expect(formView.view.queryByTestId('ask-user-add-image')).toBeNull();
    cleanup();

    const asyncView = renderPrompt({
      requestId: 'req-reject',
      delivery: 'async',
      questions: [{ question: 'Attach screenshot?' }],
    });
    const textFile = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    Object.defineProperty(textFile, 'path', { value: 'C:\\notes.txt' });
    fireEvent.change(asyncView.view.getByTestId('ask-user-image-input'), {
      target: { files: [textFile] },
    });
    await waitFor(() => {
      expect(asyncView.view.getByTestId('ask-user-image-rejections')).not.toBeNull();
    });
    expect(asyncView.view.queryByTestId('ask-user-image-strip')).toBeNull();
  });

  it('caps cumulative image attachments at 20 and shows an inline limit notice', async () => {
    const { view } = renderPrompt({
      requestId: 'req-limit',
      delivery: 'async',
      questions: [{ question: 'Attach screenshots?' }],
    });
    const batch = Array.from({ length: 21 }, (_, idx) =>
      makeImageFile(`shot-${idx + 1}.png`, `C:\\shots\\shot-${idx + 1}.png`),
    );
    fireEvent.change(view.getByTestId('ask-user-image-input'), {
      target: { files: batch },
    });
    await waitFor(() => {
      expect(view.getByTestId('ask-user-image-rejections').textContent).toContain('20');
    });
    expect(electronApiMocks.cacheImageFromPath).toHaveBeenCalledTimes(20);
    expect(view.getAllByRole('button', { name: /^Remove shot-/ })).toHaveLength(20);
  });
});

describe('AskUserQuestionPrompt single-select answers without image attachments', () => {
  it.each([
    { scenario: 'remote async', delivery: 'async' as const, allowImageAttachments: false },
    { scenario: 'local blocking', delivery: undefined, allowImageAttachments: true },
    { scenario: 'remote blocking', delivery: undefined, allowImageAttachments: false },
  ])('submits a $scenario option with a typed note and hides the image button', ({ delivery, allowImageAttachments }) => {
    const { view, onAnswer } = renderPrompt(
      {
        requestId: 'req-remote-combo',
        delivery,
        questions: [{ question: 'Which option?', options: [{ label: 'Plan A' }, { label: 'Plan B' }] }],
      },
      { allowImageAttachments },
    );

    fireEvent.click(view.getByText('Type something else…'));
    expect(view.queryByTestId('ask-user-add-image')).toBeNull();

    const input = view.getByPlaceholderText('Type your answer…') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'Keep header compact' } });

    const option = view.getByRole('button', { name: /^Plan B/ });
    fireEvent.click(option);
    expect(onAnswer).not.toHaveBeenCalled();
    expect(option.getAttribute('aria-pressed')).toBe('true');
    expect(input.value).toBe('Keep header compact');
    const send = view.getByRole('button', { name: 'Send answer' }) as HTMLButtonElement;
    expect(send.disabled).toBe(false);

    fireEvent.click(send);

    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(onAnswer).toHaveBeenCalledWith('req-remote-combo', {
      'Which option?': JSON.stringify(['Plan B', 'Keep header compact']),
    });
  });

  it('keeps 1-click fast advance on unexpanded blocking single-select and preserves selection when going back to add a supplement', () => {
    vi.useFakeTimers();
    try {
      const { view, onAnswer } = renderPrompt(
        {
          requestId: 'req-blocking-back-supplement',
          questions: [
            { id: 'q1', question: 'First question?', options: [{ label: 'Plan A' }, { label: 'Plan B' }] },
            { id: 'q2', question: 'Second question?', options: [{ label: 'Ship now' }, { label: 'Defer' }] },
          ],
        },
        { allowImageAttachments: true },
      );

      fireEvent.click(view.getByRole('button', { name: /^Plan A/ }));
      act(() => {
        vi.advanceTimersByTime(250);
      });
      expect(view.getByText('Second question?')).not.toBeNull();
      expect(onAnswer).not.toHaveBeenCalled();

      fireEvent.click(view.getByRole('button', { name: /Back/ }));
      act(() => {
        vi.advanceTimersByTime(250);
      });
      expect(view.getByText('First question?')).not.toBeNull();

      fireEvent.click(view.getByText('Type something else…'));
      const planA = view.getByRole('button', { name: /^Plan A/ });
      expect(planA.getAttribute('aria-pressed')).toBe('true');

      fireEvent.change(view.getByPlaceholderText('Type your answer…'), {
        target: { value: 'Add note after returning' },
      });
      fireEvent.click(view.getByTestId('ask-user-custom-next'));
      act(() => {
        vi.advanceTimersByTime(250);
      });
      expect(view.getByText('Second question?')).not.toBeNull();

      fireEvent.click(view.getByRole('button', { name: /^Ship now/ }));
      expect(onAnswer).toHaveBeenCalledTimes(1);
      expect(onAnswer).toHaveBeenCalledWith('req-blocking-back-supplement', {
        q1: JSON.stringify(['Plan A', 'Add note after returning']),
        q2: 'Ship now',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { scenario: 'a blocking question with answer constraints', delivery: undefined, answerConstraints: { required: true }, allowImageAttachments: false },
    { scenario: 'an async question with answer constraints', delivery: 'async' as const, answerConstraints: { required: true }, allowImageAttachments: true },
  ])('immediately submits only the option for $scenario', ({ delivery, answerConstraints, allowImageAttachments }) => {
    const { view, onAnswer } = renderPrompt(
      {
        requestId: 'req-option-only',
        delivery,
        questions: [{ question: 'Which option?', options: [{ label: 'Plan A' }], answerConstraints }],
      },
      { allowImageAttachments },
    );

    fireEvent.click(view.getByText('Type something else…'));
    fireEvent.change(view.getByPlaceholderText('Type your answer…'), {
      target: { value: 'Keep header compact' },
    });
    const option = view.getByRole('button', { name: /^Plan A/ });
    expect(option.getAttribute('aria-pressed')).toBeNull();
    fireEvent.click(option);

    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(onAnswer).toHaveBeenCalledWith('req-option-only', { 'Which option?': 'Plan A' });
  });
});

describe('AskUserQuestionBubble answer image rendering', () => {
  it('renders pure-image answers without marking them Skipped, and renders combined answers with images', () => {
    const pureImageMsg: ChatMessage = {
      clientId: 'ask-pure-img',
      role: 'ask_user',
      content: 'Which layout?',
      isStreaming: false,
      askUserStatus: 'answered',
      askUserQuestions: [{ question: 'Which layout?' }],
      askUserAnswers: { 'Which layout?': '' },
      askUserImages: [{ url: BLOB_URL_1, mimeType: 'image/png', originalName: 'pure.png' }],
    };
    const pureView = render(createElement(AskUserQuestionBubble, { message: pureImageMsg, sessionId: 'sess-img' }));
    expect(pureView.queryByText('Skipped')).toBeNull();
    expect(pureView.getByTestId('ask-user-answer-images')).not.toBeNull();
    expect(pureView.getByAltText('pure.png')).not.toBeNull();
    cleanup();

    const comboMsg: ChatMessage = {
      clientId: 'ask-combo-img',
      role: 'ask_user',
      content: 'Which option?',
      isStreaming: false,
      askUserStatus: 'answered',
      askUserQuestions: [{ question: 'Which option?', options: [{ label: 'Plan B' }] }],
      askUserAnswers: { 'Which option?': JSON.stringify(['Plan B', 'Keep header compact']) },
      askUserImages: [{ url: BLOB_URL_2, mimeType: 'image/png', originalName: 'marked.png' }],
    };
    const comboView = render(createElement(AskUserQuestionBubble, { message: comboMsg, sessionId: 'sess-img' }));
    expect(comboView.getByText('Plan B')).not.toBeNull();
    expect(comboView.getByText('Keep header compact')).not.toBeNull();
    expect(comboView.getByAltText('marked.png')).not.toBeNull();
  });
});

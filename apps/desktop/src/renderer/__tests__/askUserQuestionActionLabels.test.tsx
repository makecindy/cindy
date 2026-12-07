// @vitest-environment jsdom

import { createElement } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import i18n from '@/i18n';
import type { PendingAskUser } from '@/lib/makerChatStore';
import { _clearSmartResolveCache } from '@/lib/localPathResolver';
import { AskUserQuestionPrompt } from '../components/new-chat/AskUserQuestionPrompt';
import { AskUserQuestionBubble } from '../components/chat/AskUserQuestionBubble';
import { BotGroupPendingInteraction } from '../features/bots/BotGroupPendingInteraction';
import { Tooltip } from '@/components/ui/tooltip';
// This test exercises keyboard ownership in the real preview, not its cold
// bundle load. Preload once before rendering: React may start the lazy import
// only when async act commits, after dynamicImportSettled has already returned.
import '@/components/chat/TextLightbox';

const links = vi.hoisted(() => ({ html: vi.fn(), url: vi.fn(), lane: {} as Record<string, unknown>, answer: vi.fn() }));
vi.mock('@/lib/makerChatStore', () => ({ makerChatStore: {
  subscribeLight: () => () => undefined,
  getLightSnapshot: () => links.lane,
  answerUserQuestion: links.answer,
  setAskUserDraft: vi.fn(),
  setAskUserViewerState: vi.fn(),
} }));
vi.mock('@/state/agentIslandActivity', () => ({ useAgentIslandActivity: () => null }));
vi.mock('@/components/chat/useOpenWithMenu', async (original) => ({
  ...await original<typeof import('@/components/chat/useOpenWithMenu')>(),
  openHtmlFileByPreference: links.html,
  activateMessageUrl: links.url,
}));
// Navigation helpers moved out of the hook module; components import them
// directly, so the test must mock that module too.
vi.mock('@/components/chat/messageLinkActions', async (original) => ({
  ...await original<typeof import('@/components/chat/messageLinkActions')>(),
  openHtmlFileByPreference: links.html,
  activateMessageUrl: links.url,
}));

beforeEach(async () => {
  await i18n.changeLanguage('en');
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function renderAskUser(
  pending: PendingAskUser,
  onAnswer: (requestId: string, answers: Record<string, string>) => void = vi.fn(),
) {
  return render(
    createElement(AskUserQuestionPrompt, {
      sessionId: 'ask-actions',
      pending,
      onAnswer,
      viewerState: 'expanded',
      onViewerStateChange: () => {},
      draft: null,
      onDraftChange: () => {},
    }),
  );
}

describe('AskUserQuestionPrompt action labels', () => {
  // Unit: previewing evidence must not answer the question while focus stays
  // on its link. HTML-opening tests never mount the real TextLightbox.
  it('keeps number keys and Escape in the file preview without answering', async () => {
    _clearSmartResolveCache();
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 0));
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
      resolvePathBatch: vi.fn(async () => ({ 'notes.txt': { status: 'unique', candidates: ['/repo/notes.txt'], kind: 'file' } })),
      readTextFilePreview: vi.fn(() => new Promise(() => {})),
    } });
    const onAnswer = vi.fn();
    const view = render(createElement(Tooltip.Provider, null, createElement(AskUserQuestionPrompt, {
      sessionId: 'preview-evidence', workingDir: '/repo',
      pending: { requestId: 'preview', questions: [{ question: '请查看 notes.txt', options: [{ label: 'Accept' }] }] },
      onAnswer, viewerState: 'expanded', onViewerStateChange: vi.fn(), draft: null, onDraftChange: vi.fn(),
    })));
    const link = await view.findByRole('link', { name: 'notes.txt' });
    link.focus();
    // PR #9754 CI: the real editor's cold import can exceed the DOM wait's
    // 1s budget on Windows. Finish loading before checking keyboard behavior.
    await act(async () => {
      fireEvent.click(link);
      await import('../components/chat/TextLightbox');
    });
    await waitFor(() => expect(document.querySelector('[data-text-lightbox-card]')).not.toBeNull());
    await view.findByRole('tooltip');
    vi.useFakeTimers();
    // The focused preview toolbar tooltip consumes the first Escape, preserving
    // the preview and unanswered question; the next press dismisses the document.
    fireEvent.keyDown(link, { key: 'Escape' });
    expect(view.queryByRole('tooltip')).toBeNull();
    expect(document.querySelector('[data-text-lightbox-card]')).not.toBeNull();
    expect(onAnswer).not.toHaveBeenCalled();
    fireEvent.keyDown(link, { key: '1' });
    expect(onAnswer).not.toHaveBeenCalled();
    fireEvent.keyDown(link, { key: 'Escape' });
    act(() => vi.advanceTimersByTime(200));
    expect(document.querySelector('[data-text-lightbox-card]')).toBeNull();
    expect(onAnswer).not.toHaveBeenCalled();
  });
  // Unit: the real group prompt must resolve a relative file against the lane,
  // not an empty directory. Task-page evidence tests do not exercise this caller.
  it('opens group question evidence from the lane directory without answering', async () => {
    _clearSmartResolveCache();
    links.html.mockClear();
    links.answer.mockClear();
    links.lane = { pendingAskUser: { requestId: 'group-question', questions: [{
      question: '请查看 sidebar-layout-v1.html', options: [{ label: 'Accept' }],
    }] }, askUserViewerState: 'expanded', askUserDraft: null };
    const get = vi.fn(async () => ({ id: 'lane', workingDir: '/group-project', remoteHostId: null }));
    const resolvePathBatch = vi.fn(async ({ workingDir, hrefs }: { workingDir: string; hrefs: string[] }) =>
      Object.fromEntries(hrefs.map((href) => [href, workingDir === '/group-project'
        ? { status: 'unique', candidates: ['/group-project/sidebar-layout-v1.html'], kind: 'file' }
        : { status: 'none', candidates: [] }])));
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { localDb: { sessions: { get } }, resolvePathBatch } });
    // #8033: the real group surface has a router for the original-task entry.
    // Keep the evidence/answer assertions below on that same production component.
    const view = render(createElement(BotGroupPendingInteraction, { sessionId: 'lane', bot: { id: 'bot', name: 'Bot', avatar: '', avatarColor: 'red' } }), { wrapper: MemoryRouter });
    fireEvent.click(await view.findByRole('link', { name: 'sidebar-layout-v1.html' }));
    expect(links.html).toHaveBeenCalledWith('lane', '/group-project/sidebar-layout-v1.html', expect.any(Function),
      expect.objectContaining({ workingDir: '/group-project' }));
    expect(links.answer).not.toHaveBeenCalled();
  });
  // Unit regression: the existing answer tests never opened evidence in a title.
  // Minimal input: a bare HTML filename + URL. The real prompt/resolver must
  // open the correct origin without answering, and preserve the original answer key.
  it.each([null, 'ssh-host'])('opens verified question evidence for origin %s without answering', async (remoteHostId) => {
    _clearSmartResolveCache();
    links.html.mockClear();
    links.url.mockImplementation((event) => event.preventDefault());
    const resolvePathBatch = vi.fn(async ({ hrefs }: { hrefs: string[] }) => Object.fromEntries(hrefs.map((href) => [href,
      href === 'sidebar-layout-v1.html'
        ? { status: 'unique', candidates: ['/repo/sidebar-layout-v1.html'], kind: 'file' }
        : { status: 'none', candidates: [] },
    ])));
    const chatStat = vi.fn(async ({ absPath }: { absPath: string }) => ({
      verdict: absPath.endsWith('missing.html') ? 'nonfile' : 'file',
    }));
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { resolvePathBatch, fileBrowser: { chatStat } } });
    const question = '请查看 sidebar-layout-v1.html 或 https://example.com/view。 missing.html';
    const onAnswer = vi.fn();
    const view = render(createElement(AskUserQuestionPrompt, {
      sessionId: 'evidence', workingDir: '/repo', remoteHostId,
      pending: { requestId: 'review', questions: [{ question, options: [{ label: 'Accept' }] }] },
      onAnswer, viewerState: 'expanded', onViewerStateChange: vi.fn(), draft: null, onDraftChange: vi.fn(),
    }));
    const file = await view.findByRole('link', { name: 'sidebar-layout-v1.html' });
    fireEvent.click(file);
    fireEvent.keyDown(file, { key: 'Enter' });
    expect(links.html).toHaveBeenCalledWith('evidence', '/repo/sidebar-layout-v1.html', expect.any(Function),
      expect.objectContaining({ workingDir: '/repo', origin: remoteHostId ? { kind: 'ssh', remoteHostId } : { kind: 'local' } }));
    fireEvent.click(view.getByRole('link', { name: 'https://example.com/view' }));
    expect(links.url).toHaveBeenCalledWith(expect.anything(), 'evidence', 'https://example.com/view', expect.any(Function));
    expect(onAnswer).not.toHaveBeenCalled();
    expect(view.queryByRole('link', { name: 'missing.html' })).toBeNull();
    if (remoteHostId) expect(resolvePathBatch).not.toHaveBeenCalled();
    fireEvent.click(view.getByText('Accept'));
    expect(onAnswer).toHaveBeenCalledWith('review', { [question]: 'Accept' });
  });
  it('distinguishes updating an answer from keeping it when revisiting a middle question', async () => {
    const view = renderAskUser({
      requestId: 'req-revisit',
      questions: [
        { question: 'First question', options: [{ label: 'A' }] },
        { question: 'Second question', options: [{ label: 'B' }] },
      ],
    });

    fireEvent.click(view.getByText('Type something else…'));
    fireEvent.change(view.getByPlaceholderText('Type your answer…'), {
      target: { value: 'Custom answer' },
    });
    expect((view.getByTestId('ask-user-custom-next') as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(view.getByTestId('ask-user-custom-next'));
    await waitFor(() => expect(view.queryByText('Second question')).not.toBeNull());
    await waitFor(() => expect(view.queryByRole('button', { name: /Back/ })).not.toBeNull());

    fireEvent.click(view.getByRole('button', { name: /Back/ }));
    await waitFor(() => expect(view.queryByText('First question')).not.toBeNull());
    await waitFor(() => expect(view.queryByTestId('ask-user-custom-next')).not.toBeNull());

    expect((view.getByTestId('ask-user-custom-next') as HTMLButtonElement).disabled).toBe(false);
  });

  it('uses Submit for a custom answer on the final question without a footer duplicate', () => {
    const onAnswer = vi.fn();
    const view = renderAskUser(
      {
        requestId: 'req-submit',
        questions: [{ question: 'Final question', options: [{ label: 'A' }] }],
      },
      onAnswer,
    );

    fireEvent.click(view.getByText('Type something else…'));
    fireEvent.change(view.getByPlaceholderText('Type your answer…'), {
      target: { value: 'Updated answer' },
    });
    expect(view.getAllByRole('button', { name: 'Send answer' })).toHaveLength(1);
    fireEvent.click(view.getByRole('button', { name: 'Send answer' }));

    expect(onAnswer).toHaveBeenCalledWith('req-submit', {
      'Final question': 'Updated answer',
    });
  });

  it('does not show an inert footer Submit for an unanswered final single-select question', () => {
    const view = renderAskUser({
      requestId: 'req-final-unanswered',
      questions: [{ question: 'Final question', options: [{ label: 'A' }] }],
    });

    expect(view.queryByRole('button', { name: 'Send answer' })).toBeNull();
  });

  it('keeps the footer Submit for a final multi-select question', () => {
    const onAnswer = vi.fn();
    const view = renderAskUser(
      {
        requestId: 'req-final-multi-select',
        questions: [
          {
            question: 'Final multi-select question',
            multiSelect: true,
            options: [{ label: 'A' }, { label: 'B' }],
          },
        ],
      },
      onAnswer,
    );

    const submit = view.getByRole('button', { name: 'Send answer' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);

    fireEvent.click(view.getByText('A'));
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);

    expect(onAnswer).toHaveBeenCalledWith('req-final-multi-select', {
      'Final multi-select question': '["A"]',
    });
  });

  it('provides localized prompt copy in every supported locale', async () => {
    const expected = {
      en: ['Next', 'Send answer'],
      'zh-CN': ['下一题', '发送答复'],
      'zh-TW': ['下一題', '傳送答覆'],
      ja: ['次へ', '回答を送信'],
      ko: ['다음', '답변 보내기'],
    } as const;
    // 非英文语言包按需加载；t(key, { lng }) 只读已加载的语言。
    await i18n.loadLanguages(Object.keys(expected));

    for (const [locale, labels] of Object.entries(expected)) {
      expect(i18n.t('chat.askUserQuestion.next', { lng: locale })).toBe(labels[0]);
      expect(i18n.t('chat.askUserQuestion.submit', { lng: locale })).toBe(labels[1]);
      expect(i18n.t('chat.askUserQuestion.customAnswer', { lng: locale })).not.toBe(
        'chat.askUserQuestion.customAnswer',
      );
      expect(i18n.t('chat.askUserQuestion.answerPlaceholder', { lng: locale })).not.toBe(
        'chat.askUserQuestion.answerPlaceholder',
      );
    }
  });

  // Regression: multi-question cards and pending queues needed random-access navigation without
  // premature submit on Q4 while Q1-Q3 are unanswered, and a lightweight jump link back to source images.
  // Entry: real AskUserQuestionPrompt; tier: unit.
  it('supports pending overview switching, random-access 4-question navigation without premature submit, and source image jump', async () => {
    const onAnswer = vi.fn();
    const onSelectQuestion = vi.fn();
    const onJumpToMessage = vi.fn();
    const q1: PendingAskUser = {
      requestId: 'req-4q',
      delivery: 'async',
      questions: [
        {
          id: 'q1',
          header: 'Cover',
          question: 'Pick cover image',
          options: [
            {
              label: 'Option A',
              description: 'Warm lighting',
              preview: 'Preview snippet A',
            },
            { label: 'Option B' },
          ],
        },
        { id: 'q2', header: 'Tone', question: 'Pick tone', options: [{ label: 'Calm' }] },
        { id: 'q3', header: 'Ratio', question: 'Pick ratio', options: [{ label: '16:9' }] },
        { id: 'q4', header: 'Export', question: 'Pick export', options: [{ label: 'PNG' }] },
      ],
    };
    const q2: PendingAskUser = {
      requestId: 'req-other',
      delivery: 'async',
      questions: [{ question: 'Another pending question?', options: [{ label: 'Yes' }] }],
    };

    const view = render(
      createElement(
        Tooltip.Provider,
        null,
        createElement(AskUserQuestionPrompt, {
          sessionId: 'ask-nav',
          pending: q1,
          pendingQuestions: [q1, q2],
          onSelectQuestion,
          onAnswer,
          sourceContextTarget: { clientId: 'msg-source-images', kind: 'image' },
          onJumpToMessage,
          viewerState: 'expanded',
          onViewerStateChange: () => {},
          draft: null,
          onDraftChange: () => {},
        }),
      ),
    );

    // Pending overview bar lets user switch directly to another queued question.
    expect(view.getByTestId('ask-user-pending-overview')).toBeTruthy();
    expect(view.getByTestId('ask-user-close-all')).toBeTruthy();
    fireEvent.click(view.getByTestId('ask-user-queue-item-1'));
    expect(onSelectQuestion).toHaveBeenCalledWith('req-other');

    // Option preview and source jump soft-link render; jumping to source images does NOT answer.
    expect(view.getByText('Preview snippet A')).toBeTruthy();
    fireEvent.click(view.getByTestId('ask-user-source-jump'));
    expect(onJumpToMessage).toHaveBeenCalledWith('msg-source-images');
    expect(onAnswer).not.toHaveBeenCalled();

    // Jump straight to Q4 via step pills and pick PNG: must NOT submit early while Q1-Q3 unanswered.
    fireEvent.click(view.getByTestId('ask-user-step-3'));
    expect(view.getByText('Pick export')).toBeTruthy();
    fireEvent.click(view.getByText('PNG'));
    expect(onAnswer).not.toHaveBeenCalled();
    // Should wrap back to first unanswered question (Q1) once slide transition finishes.
    await waitFor(() => {
      expect(view.queryByText('Pick cover image')).not.toBeNull();
      expect(view.queryByRole('button', { name: 'Skip' })).not.toBeNull();
    });

    // Finish Q1, skip Q2 explicitly, answer Q3 -> all 4 addressed -> submits with skippedKeys.
    fireEvent.click(view.getByText('Option A'));
    await waitFor(() => {
      expect(view.queryByText('Pick tone')).not.toBeNull();
      expect(view.queryByRole('button', { name: 'Skip' })).not.toBeNull();
    });
    fireEvent.click(view.getByRole('button', { name: 'Skip' }));
    await waitFor(() => {
      expect(view.queryByText('Pick ratio')).not.toBeNull();
      expect(view.queryByRole('button', { name: 'Skip' })).not.toBeNull();
    });
    fireEvent.click(view.getByText('16:9'));
    expect(onAnswer).toHaveBeenCalledWith(
      'req-4q',
      { q4: 'PNG', q1: 'Option A', q2: '', q3: '16:9' },
      { skippedKeys: ['q2'] },
    );
  });

  // #16380: exercise the desktop history bubble with persisted free-text answers.
  it('displays JSON array text verbatim in settled free-input questions', () => {
    const view = render(createElement(AskUserQuestionBubble, {
      sessionId: 's1',
      message: {
        clientId: 'json', id: 'json', role: 'ask_user', content: '', askUserStatus: 'answered',
        askUserQuestions: [{ question: 'Empty array?' }, { question: 'Numbers?' }],
        askUserAnswers: { 'Empty array?': '[]', 'Numbers?': '[1,2]' },
      },
    }));
    expect(view.getByText('[]')).toBeTruthy();
    expect(view.getByText('[1,2]')).toBeTruthy();
    expect(view.queryByText('Skipped')).toBeNull();
  });

  it('renders partial 1-of-4 history accurately with collaborator attribution and safe inline follow-up', async () => {
    const onFollowUp = vi.fn(async () => true);
    const keep = '[Recommended] Keep';
    const custom = 'My decision (Recommended)';
    const view = render(
      createElement(AskUserQuestionBubble, {
        sessionId: 'shared-1',
        message: {
          clientId: 'msg-partial',
          id: 'msg-partial',
          role: 'ask_user',
          content: '',
          askUserRequestId: 'ask-partial',
          askUserStatus: 'answered',
          askUserAnsweredBy: { kind: 'shared_member', displayName: 'Fico' },
          askUserQuestions: [
            { id: 'q1', question: 'First?', multiSelect: true, options: [{ label: 'Done（推荐）' }] },
            { id: 'q2', question: 'Second?', options: [{ label: keep }, { label: 'Drop' }] },
            { id: 'q3', question: 'Third?' },
            { id: 'q4', question: 'Fourth?' },
          ],
          askUserAnswers: { q1: JSON.stringify(['Done（推荐）', custom]) },
        },
        onFollowUp,
      }),
    );

    expect(view.getByText('Answered by Fico')).toBeTruthy();
    expect(view.getByText('Partially answered (1/4)')).toBeTruthy();
    // Unanswered sub-questions must show Unanswered, never Skipped.
    expect(view.getAllByText('Unanswered')).toHaveLength(3);
    expect(view.queryByText('Skipped')).toBeNull();
    // P3-3: only an offered answer is projected in history; a literal custom answer survives.
    expect(view.getByText('Done')).toBeTruthy();
    expect(view.getByText('Recommended', { exact: true })).toBeTruthy();
    expect(view.getByText(custom)).toBeTruthy();

    // Inline follow-up answers unanswered sub-questions without faking live RPC approval.
    fireEvent.click(view.getByTestId('ask-user-followup-toggle'));
    fireEvent.click(view.getByRole('button', { name: 'Keep Recommended' }));
    fireEvent.click(view.getByTestId('ask-user-followup-submit'));
    await waitFor(() =>
      expect(onFollowUp).toHaveBeenCalledWith(
        [{ id: 'q2', question: 'Second?', options: [{ label: keep }, { label: 'Drop' }] }],
        { q2: keep },
      ),
    );
  });

  // Regression: unstarted async cards and multi-card queues need one-click Close / Close all (dismissed {}),
  // and history cards must surface existing follow-ups, source-image jump links, readOnly gating, and accurate badges.
  // Entry: AskUserQuestionPrompt + AskUserQuestionBubble; tier: unit.
  it('supports unstarted async close, close-all overview, follow-up indicators, and history badges', () => {
    const onAnswer = vi.fn();
    const q1: PendingAskUser = {
      requestId: 'req-async-1',
      delivery: 'async',
      questions: [{ question: 'First async?', options: [{ label: 'A' }] }],
    };
    const q2: PendingAskUser = {
      requestId: 'req-async-2',
      delivery: 'async',
      questions: [{ question: 'Second async?', options: [{ label: 'B' }] }],
    };
    const promptView = render(
      createElement(
        Tooltip.Provider,
        null,
        createElement(AskUserQuestionPrompt, {
          sessionId: 'close-async',
          pending: q1,
          pendingQuestions: [q1, q2],
          onSelectQuestion: vi.fn(),
          onAnswer,
          viewerState: 'expanded',
          onViewerStateChange: () => {},
          draft: null,
          onDraftChange: () => {},
        }),
      ),
    );
    // Unstarted async card exposes single Close without requiring a draft first.
    fireEvent.click(promptView.getByTestId('ask-user-close'));
    expect(onAnswer).toHaveBeenCalledWith('req-async-1', {});
    onAnswer.mockClear();
    // Multi-card overview exposes Close all to dismiss every queued async card with {}.
    fireEvent.click(promptView.getByTestId('ask-user-close-all'));
    expect(onAnswer).toHaveBeenNthCalledWith(1, 'req-async-1', {});
    expect(onAnswer).toHaveBeenNthCalledWith(2, 'req-async-2', {});

    const readOnlyView = render(
      createElement(AskUserQuestionBubble, {
        sessionId: 'shared-1',
        readOnly: true,
        message: {
          clientId: 'msg-ro',
          role: 'ask_user',
          content: '',
          askUserRequestId: 'ask-ro',
          askUserStatus: 'expired',
          askUserQuestions: [{ id: 'q1', question: 'Still open?' }],
          askUserAnswers: {},
        },
      }),
    );
    expect(readOnlyView.queryByTestId('ask-user-followup-toggle')).toBeNull();

    const allSkippedView = render(
      createElement(AskUserQuestionBubble, {
        sessionId: 'shared-1',
        message: {
          clientId: 'msg-skip',
          role: 'ask_user',
          content: '',
          askUserRequestId: 'ask-skip',
          askUserStatus: 'answered',
          askUserAnsweredBy: { kind: 'shared_member', displayName: 'Fico' },
          askUserQuestions: [{ id: 'q1', question: 'Skip me?' }],
          askUserAnswers: { q1: '' },
          askUserSkippedKeys: ['q1'],
        },
      }),
    );
    expect(allSkippedView.queryByTestId('ask-user-collaborator-badge')).toBeNull();

    const onJumpToMessage = vi.fn();
    const followedUpView = render(
      createElement(AskUserQuestionBubble, {
        sessionId: 'shared-1',
        message: {
          clientId: 'msg-fu-card',
          role: 'ask_user',
          content: '',
          askUserRequestId: 'ask-fu',
          askUserStatus: 'expired',
          askUserQuestions: [{ id: 'q1', question: 'Pick image?' }],
          askUserAnswers: {},
        },
        followUpEntry: { status: 'sent', clientId: 'msg-fu-reply' },
        sourceContextTarget: { clientId: 'msg-src-img', kind: 'image' },
        onJumpToMessage,
      }),
    );
    fireEvent.click(followedUpView.getByTestId('ask-user-followup-status-badge'));
    expect(onJumpToMessage).toHaveBeenCalledWith('msg-fu-reply');
    expect(followedUpView.getByTestId('ask-user-followup-toggle').textContent).toBe('Add follow-up');
    fireEvent.click(followedUpView.getByTestId('ask-user-history-source-jump'));
    expect(onJumpToMessage).toHaveBeenCalledWith('msg-src-img');
    followedUpView.unmount();

    const sendingFollowUpView = render(
      createElement(AskUserQuestionBubble, {
        sessionId: 'shared-1',
        message: {
          clientId: 'msg-fu-sending',
          role: 'ask_user',
          content: '',
          askUserRequestId: 'ask-fu-2',
          askUserStatus: 'expired',
          askUserQuestions: [{ id: 'q1', question: 'Pending reply?' }],
          askUserAnswers: {},
        },
        followUpEntry: { status: 'sending', clientId: 'question-reply:followup:ask-fu-2:deadbeef' },
      }),
    );
    expect(sendingFollowUpView.getByTestId('ask-user-followup-status-badge').textContent).toContain(
      'Sending follow-up',
    );

    const ownerView = render(
      createElement(AskUserQuestionBubble, {
        sessionId: 'shared-1',
        message: {
          clientId: 'msg-owner',
          role: 'ask_user',
          content: '',
          askUserRequestId: 'ask-owner',
          askUserStatus: 'answered',
          askUserAnsweredBy: { kind: 'owner' },
          askUserQuestions: [{ id: 'q1', question: 'Ship?' }],
          askUserAnswers: { q1: 'Yes' },
        },
      }),
    );
    expect(ownerView.getByTestId('ask-user-collaborator-badge').textContent).toBe('Answered by owner');
  });

  // Regression (PR #14278 Codex review): clearing or modifying a previously confirmed multi-select
  // or free-text answer and switching away via step pills / Back must drop confirmation and stale
  // answers so submitting another question cannot send deselected choices or unvalidated drafts.
  // Entry: AskUserQuestionPrompt; minimal input: confirm Q1 -> jump back -> clear/edit -> jump Q2 -> answer Q2; tier: unit.
  it('clears confirmation and stale answers when clearing or editing a confirmed question before switching', async () => {
    const onAnswer = vi.fn();
    const pending: PendingAskUser = {
      requestId: 'req-clear-confirm',
      delivery: 'async',
      questions: [
        {
          id: 'q1',
          header: 'Targets',
          question: 'Pick targets',
          multiSelect: true,
          options: [{ label: 'Alpha' }, { label: 'Beta' }],
        },
        {
          id: 'q2',
          header: 'Note',
          question: 'Write note',
          answerConstraints: { required: true, minLength: 3 },
        },
      ],
    };

    const view = render(
      createElement(
        Tooltip.Provider,
        null,
        createElement(AskUserQuestionPrompt, {
          sessionId: 'clear-confirm',
          pending,
          onAnswer,
          viewerState: 'expanded',
          onViewerStateChange: () => {},
          draft: null,
          onDraftChange: () => {},
        }),
      ),
    );

    // Confirm Q1 multi-select ("Alpha"), advance to Q2.
    fireEvent.click(view.getByText('Alpha'));
    fireEvent.click(view.getByRole('button', { name: 'Next' }));
    await waitFor(() => {
      expect(view.queryByText('Write note')).not.toBeNull();
      expect((view.getByTestId('ask-user-step-0') as HTMLButtonElement).disabled).toBe(false);
    });

    // Jump back to Q1, uncheck "Alpha", and jump to Q2 without confirming.
    fireEvent.click(view.getByTestId('ask-user-step-0'));
    expect(view.getByText('Pick targets')).toBeTruthy();
    fireEvent.click(view.getByText('Alpha'));
    fireEvent.click(view.getByTestId('ask-user-step-1'));
    expect(view.getByText('Write note')).toBeTruthy();

    // Answering Q2 must NOT submit the cleared stale Q1 answer; it wraps back to Q1 (unchecked).
    const q2Input = view.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(q2Input, { target: { value: 'hello' } });
    fireEvent.keyDown(q2Input, { key: 'Enter' });
    expect(onAnswer).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(view.queryByText('Pick targets')).not.toBeNull();
      expect((view.getByTestId('ask-user-step-1') as HTMLButtonElement).disabled).toBe(false);
    });
    const alphaBox = view.getAllByRole('checkbox')[0] as HTMLInputElement;
    expect(alphaBox.checked).toBe(false);

    // Jump to Q2, clear the previously confirmed free-text ("hello"), then use Back to return to Q1.
    fireEvent.click(view.getByTestId('ask-user-step-1'));
    const q2InputAgain = view.getByRole('textbox') as HTMLTextAreaElement;
    expect(q2InputAgain.value).toBe('hello');
    fireEvent.change(q2InputAgain, { target: { value: '' } });
    fireEvent.click(view.getByRole('button', { name: /Back/ }));
    await waitFor(() => {
      expect(view.queryByText('Pick targets')).not.toBeNull();
      expect((view.getByTestId('ask-user-step-1') as HTMLButtonElement).disabled).toBe(false);
    });

    // Now confirming Q1 ("Beta") must NOT submit stale Q2 ("hello"); it advances to Q2 with empty text.
    fireEvent.click(view.getByText('Beta'));
    fireEvent.click(view.getByRole('button', { name: 'Next' }));
    expect(onAnswer).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(view.queryByText('Write note')).not.toBeNull();
      expect((view.getByTestId('ask-user-step-0') as HTMLButtonElement).disabled).toBe(false);
    });
    const q2Empty = view.getByRole('textbox') as HTMLTextAreaElement;
    expect(q2Empty.value).toBe('');

    // Re-enter valid Q2 and submit: only current confirmed answers are emitted.
    fireEvent.change(q2Empty, { target: { value: 'final' } });
    fireEvent.keyDown(q2Empty, { key: 'Enter' });
    expect(onAnswer).toHaveBeenCalledWith('req-clear-confirm', {
      q1: JSON.stringify(['Beta']),
      q2: 'final',
    });
  });
});

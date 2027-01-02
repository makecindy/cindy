// @vitest-environment jsdom

import { createElement } from 'react';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { OwnedSharedTasksContext } from '@/features/device-link/ownedSharedTasks';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import i18n from '@/i18n';
import type { PendingAskUser } from '@/lib/makerChatStore';
import { _clearSmartResolveCache } from '@/lib/localPathResolver';
import { collectUnsentWork } from '@/lib/unsentWork';
import { AskUserQuestionPrompt } from '../components/new-chat/AskUserQuestionPrompt';
import { AskUserQuestionBubble, toAskQuestionContextMessages } from '../components/chat/AskUserQuestionBubble';
import { BotGroupPendingInteraction } from '../features/bots/BotGroupPendingInteraction';
import { Tooltip } from '@/components/ui/tooltip';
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
  it.each([false, true])('does not activate a dragged option and still accepts keyboard clicks (multi=%s)', (multiSelect) => {
    const onAnswer = vi.fn();
    const view = renderAskUser({
      requestId: 'copy',
      questions: [{ question: 'Which?', multiSelect, options: [{ label: 'Blue', description: 'Cool tone' }] }],
    }, onAnswer);
    const label = view.getByText('Blue');
    const description = view.getByText('Cool tone');
    const selection = document.getSelection()!;
    fireEvent.mouseDown(label, { clientY: 10 });
    selection.setBaseAndExtent(label, 0, description, 1);
    fireEvent.mouseUp(description, { clientY: 30 });
    fireEvent.click(description, { detail: 1, clientY: 30 });
    expect(onAnswer).not.toHaveBeenCalled();
    if (multiSelect) {
      const checkbox = view.getByRole('checkbox', { name: /Blue/ }) as HTMLInputElement;
      expect(checkbox.checked).toBe(false);
      fireEvent.mouseDown(checkbox, { clientX: 10 });
      fireEvent.mouseUp(checkbox, { clientX: 11 });
      fireEvent.click(checkbox, { detail: 1, clientX: 11 });
      expect(checkbox.checked).toBe(true);
      fireEvent.click(checkbox, { detail: 0 });
      expect(checkbox.checked).toBe(false);
    } else {
      fireEvent.click(view.getByRole('button', { name: /Blue/ }), { detail: 0 });
      expect(onAnswer).toHaveBeenCalledWith('copy', { 'Which?': 'Blue' });
    }
  });

  it('describes the minimize action on keyboard focus', async () => {
    const view = renderAskUser({ requestId: 'tip', questions: [{ question: 'Which?', options: [{ label: 'Blue' }] }] });
    const minimize = view.getByRole('button', { name: 'Minimize question prompt' });
    fireEvent.keyDown(document, { key: 'Tab' });
    fireEvent.focus(minimize);
    expect((await view.findByRole('tooltip')).textContent).toBe(minimize.getAttribute('aria-label'));
  });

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
    await act(async () => {
      fireEvent.click(link);
      await import('../components/chat/TextLightbox');
    });
    await waitFor(() => expect(document.querySelector('[data-text-lightbox-card]')).not.toBeNull());
    await view.findByRole('tooltip');
    vi.useFakeTimers();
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
    const view = render(createElement(BotGroupPendingInteraction, { sessionId: 'lane', bot: { id: 'bot', name: 'Bot', avatar: '', avatarColor: 'red' } }), { wrapper: MemoryRouter });
    fireEvent.click(await view.findByRole('link', { name: 'sidebar-layout-v1.html' }));
    expect(links.html).toHaveBeenCalledWith('lane', '/group-project/sidebar-layout-v1.html', expect.any(Function),
      expect.objectContaining({ workingDir: '/group-project' }));
    expect(links.answer).not.toHaveBeenCalled();
  });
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
    expect(links.url).toHaveBeenCalledWith(expect.anything(), 'evidence', 'https://example.com/view', expect.any(Function),
      { sessionId: 'evidence', origin: remoteHostId ? { kind: 'ssh', remoteHostId } : { kind: 'local' } });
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

    expect(view.getByTestId('ask-user-pending-overview')).toBeTruthy();
    expect(view.getByTestId('ask-user-close-all')).toBeTruthy();
    fireEvent.click(view.getByTestId('ask-user-queue-item-1'));
    expect(onSelectQuestion).toHaveBeenCalledWith('req-other');

    expect(view.getByText('Preview snippet A')).toBeTruthy();
    fireEvent.click(view.getByTestId('ask-user-source-jump'));
    expect(onJumpToMessage).toHaveBeenCalledWith('msg-source-images');
    expect(onAnswer).not.toHaveBeenCalled();

    fireEvent.click(view.getByTestId('ask-user-step-3'));
    expect(view.getByText('Pick export')).toBeTruthy();
    fireEvent.click(view.getByText('PNG'));
    expect(onAnswer).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(view.queryByText('Pick cover image')).not.toBeNull();
      expect(view.queryByRole('button', { name: 'Skip' })).not.toBeNull();
    });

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

  it('shows the saved answer without a host badge in a personal session', () => {
    const view = render(
      <AskUserQuestionBubble
        sessionId="personal"
        ownerDeviceId={null}
        message={{
          clientId: 'saved-answer', role: 'ask_user', content: '', askUserStatus: 'answered',
          askUserQuestions: [{ id: 'q', question: 'Continue?' }], askUserAnswers: { q: 'Yes' },
          askUserAnsweredBy: { kind: 'owner' },
        }}
      />,
    );
    expect(view.getByText('Yes')).toBeTruthy();
    expect(view.queryByTestId('ask-user-collaborator-badge')).toBeNull();
  });

  it('tracks hosted tasks by both session and computer as sharing starts and stops', () => {
    const task = {
      sessionId: 's', hostDeviceId: 'pc', ownerAccountId: 'me', sharedTaskId: 'share',
      title: 'Hosted', revision: 1, local: true,
    };
    const card = (device: string | null, tasks: typeof task[]) => (
      <OwnedSharedTasksContext.Provider value={tasks}>
        <AskUserQuestionBubble
          sessionId="s"
          ownerDeviceId={device}
          message={{
            clientId: 'owner', role: 'ask_user', content: '', askUserStatus: 'answered',
            askUserQuestions: [{ id: 'q', question: 'Continue?' }], askUserAnswers: { q: 'Yes' },
            askUserAnsweredBy: { kind: 'owner' },
          }}
        />
      </OwnedSharedTasksContext.Provider>
    );
    const view = render(card(null, []));
    const badge = () => view.queryByTestId('ask-user-collaborator-badge');
    expect(badge()).toBeNull();
    view.rerender(card(null, [task]));
    expect(badge()?.textContent).toBe('Answered by owner');
    view.rerender(card('other-pc', [task]));
    expect(badge()).toBeNull();
    view.rerender(card('pc', [{ ...task, local: false }]));
    expect(badge()?.textContent).toBe('Answered by owner');
    view.rerender(card('pc', [{ ...task, local: false, sessionId: 'other' }]));
    expect(badge()).toBeNull();
    view.rerender(card(null, []));
    expect(badge()).toBeNull();
    expect(view.getByText('Yes')).toBeTruthy();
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
    expect(view.getAllByText('Unanswered')).toHaveLength(3);
    expect(view.queryByText('Skipped')).toBeNull();
    expect(view.getByText('Done')).toBeTruthy();
    expect(view.getByText('Recommended', { exact: true })).toBeTruthy();
    expect(view.getByText(custom)).toBeTruthy();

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

  it('opens the answer form for a question left unanswered by an app exit', async () => {
    const onFollowUp = vi.fn(async () => true);
    const message = {
      clientId: 'msg-exit',
      id: 'msg-exit',
      role: 'ask_user' as const,
      content: '',
      askUserRequestId: 'ask-exit',
      askUserStatus: 'expired' as const,
      askUserQuestions: [{ id: 'file', question: 'a.txt or b.txt?', options: [{ label: 'a.txt' }, { label: 'b.txt' }] }],
    };
    const view = render(createElement(AskUserQuestionBubble, { sessionId: 's', message, onFollowUp }));
    expect(view.queryByTestId('ask-user-followup-editor-0')).toBeNull();

    view.rerender(createElement(AskUserQuestionBubble, { sessionId: 's', message, onFollowUp, autoOpenFollowUp: true }));
    expect(view.getByTestId('ask-user-followup-editor-0')).toBeTruthy();
    expect(await collectUnsentWork()).toEqual([]);
    fireEvent.click(view.getByRole('button', { name: 'b.txt' }));
    expect(await collectUnsentWork()).toEqual(['question']);
    fireEvent.click(view.getByTestId('ask-user-followup-submit'));
    await waitFor(() => expect(onFollowUp).toHaveBeenCalledWith(message.askUserQuestions, { file: 'b.txt' }));
    await waitFor(async () => expect(await collectUnsentWork()).toEqual([]));

    view.rerender(createElement(AskUserQuestionBubble, {
      sessionId: 's', message: { ...message, clientId: 'msg-ro' }, readOnly: true, autoOpenFollowUp: true, key: 'ro',
    }));
    expect(view.queryByTestId('ask-user-followup-editor-0')).toBeNull();
  });

  it('keeps hook order stable when AskUserQuestionBubble transitions from empty to populated and back', async () => {
    const onFollowUp = vi.fn(async () => true);
    const emptyMessage = {
      clientId: 'msg-transition',
      id: 'msg-transition',
      role: 'ask_user' as const,
      content: '',
      askUserRequestId: 'ask-transition',
      askUserStatus: 'expired' as const,
      askUserQuestions: [],
    };
    const populatedMessage = {
      ...emptyMessage,
      askUserQuestions: [{ id: 'q1', question: 'Pick one?', options: [{ label: 'Alpha' }] }],
    };

    const view = render(createElement(AskUserQuestionBubble, {
      sessionId: 's', message: emptyMessage, onFollowUp, autoOpenFollowUp: true,
    }));
    expect(view.queryByTestId('ask-user-history-bubble')).toBeNull();
    expect(await collectUnsentWork()).toEqual([]);

    view.rerender(createElement(AskUserQuestionBubble, {
      sessionId: 's', message: populatedMessage, onFollowUp, autoOpenFollowUp: true,
    }));
    expect(view.getByTestId('ask-user-history-bubble')).toBeTruthy();
    fireEvent.click(view.getByRole('button', { name: 'Alpha' }));
    expect(await collectUnsentWork()).toEqual(['question']);

    view.rerender(createElement(AskUserQuestionBubble, {
      sessionId: 's', message: emptyMessage, onFollowUp, autoOpenFollowUp: true,
    }));
    expect(view.queryByTestId('ask-user-history-bubble')).toBeNull();
    expect(await collectUnsentWork()).toEqual([]);
  });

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
    fireEvent.click(promptView.getByTestId('ask-user-close'));
    expect(onAnswer).toHaveBeenCalledWith('req-async-1', {});
    onAnswer.mockClear();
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
        ownerDeviceId: sharedTaskHostPeer('share', 'pc'),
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

    fireEvent.click(view.getByText('Alpha'));
    fireEvent.click(view.getByRole('button', { name: 'Next' }));
    await waitFor(() => {
      expect(view.queryByText('Write note')).not.toBeNull();
      expect((view.getByTestId('ask-user-step-0') as HTMLButtonElement).disabled).toBe(false);
    });

    fireEvent.click(view.getByTestId('ask-user-step-0'));
    expect(view.getByText('Pick targets')).toBeTruthy();
    fireEvent.click(view.getByText('Alpha'));
    fireEvent.click(view.getByTestId('ask-user-step-1'));
    expect(view.getByText('Write note')).toBeTruthy();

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

    fireEvent.click(view.getByTestId('ask-user-step-1'));
    const q2InputAgain = view.getByRole('textbox') as HTMLTextAreaElement;
    expect(q2InputAgain.value).toBe('hello');
    fireEvent.change(q2InputAgain, { target: { value: '' } });
    fireEvent.click(view.getByRole('button', { name: /Back/ }));
    await waitFor(() => {
      expect(view.queryByText('Pick targets')).not.toBeNull();
      expect((view.getByTestId('ask-user-step-1') as HTMLButtonElement).disabled).toBe(false);
    });

    fireEvent.click(view.getByText('Beta'));
    fireEvent.click(view.getByRole('button', { name: 'Next' }));
    expect(onAnswer).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(view.queryByText('Write note')).not.toBeNull();
      expect((view.getByTestId('ask-user-step-0') as HTMLButtonElement).disabled).toBe(false);
    });
    const q2Empty = view.getByRole('textbox') as HTMLTextAreaElement;
    expect(q2Empty.value).toBe('');

    fireEvent.change(q2Empty, { target: { value: 'final' } });
    fireEvent.keyDown(q2Empty, { key: 'Enter' });
    expect(onAnswer).toHaveBeenCalledWith('req-clear-confirm', {
      q1: JSON.stringify(['Beta']),
      q2: 'final',
    });
  });

  it('filters synthetic snapshots, subagent internals, and hidden ask tool rows when building context messages', () => {
    const context = toAskQuestionContextMessages([
      { clientId: 'u-1', id: 'row-u-1', role: 'user', content: 'Review the banner' },
      {
        clientId: 'asst-1',
        id: 'row-asst-1',
        role: 'assistant',
        content: 'Here is the updated banner',
        images: [{ url: 'cindy-media://blobs/banner.png', mimeType: 'image/png', originalName: 'banner.png' }],
      },
      {
        clientId: 'sub-asst',
        id: 'row-sub-asst',
        role: 'assistant',
        content: 'Internal subagent trace',
        parentToolUseId: 'agent-1',
      },
      {
        clientId: 'tu-ask',
        id: 'row-tu-ask',
        role: 'tool_use',
        toolName: 'AskUserQuestion',
        toolUseId: 'tu-ask-1',
        content: '',
      },
      {
        clientId: 'ask-synthetic',
        id: 'row-ask-synthetic',
        role: 'ask_user',
        content: '',
        askUserRequestId: 'req-old',
        syntheticPendingSnapshot: true,
      },
      {
        clientId: 'u-hidden-trigger',
        id: 'row-u-hidden-trigger',
        role: 'user',
        content: '[UI_ACTION_TRIGGER] continue',
        isSyntheticTrigger: true,
      },
      {
        clientId: 'u-visible-card',
        id: 'row-u-visible-card',
        role: 'user',
        content: '[UI_ACTION_TRIGGER] resume',
        isSyntheticTrigger: true,
        systemCardType: 'auto-resume',
      },
    ]);

    expect(context).toEqual([
      { clientId: 'u-1', id: 'row-u-1', role: 'user' },
      {
        clientId: 'asst-1',
        id: 'row-asst-1',
        role: 'assistant',
        text: 'Here is the updated banner',
        hasImage: true,
        imageRefs: ['cindy-media://blobs/banner.png'],
      },
      {
        clientId: 'u-hidden-trigger',
        id: 'row-u-hidden-trigger',
        role: 'user',
        isSyntheticTrigger: true,
      },
      {
        clientId: 'u-visible-card',
        id: 'row-u-visible-card',
        role: 'user',
      },
    ]);
  });
});

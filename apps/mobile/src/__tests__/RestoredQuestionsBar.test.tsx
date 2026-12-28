// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { readFileSync } from 'node:fs';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => {
  const element = (tag: string) => ({ children, onPress, disabled, testID, accessibilityLabel, accessibilityHint, accessibilityState }: {
    children?: ReactNode; onPress?: () => void; disabled?: boolean; testID?: string; accessibilityLabel?: string;
    accessibilityHint?: string; accessibilityState?: { expanded?: boolean };
  }) => createElement(tag, {
    onClick: disabled ? undefined : onPress, disabled, 'data-testid': testID, 'aria-label': accessibilityLabel,
    'aria-description': accessibilityHint,
    'aria-expanded': accessibilityState?.expanded,
  }, children);
  return {
    View: element('div'),
    ScrollView: element('div'),
    Pressable: element('button'),
    Text: element('span'),
    TextInput: ({ value, onChangeText, testID }: { value?: string; onChangeText?: (value: string) => void; testID?: string }) =>
      createElement('input', { value, 'data-testid': testID, onChange: (event: { target: { value: string } }) => onChangeText?.(event.target.value) }),
    StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
    useWindowDimensions: () => ({ width: 390, height: 844 }),
    Platform: { OS: 'ios', select: (value: { ios?: unknown }) => value.ios },
  };
});
vi.mock('lucide-react-native', () => ({ ArrowUpRight: () => null, Check: () => null, ChevronDown: () => null, ChevronLeft: () => null, ChevronRight: () => null, ChevronUp: () => null, Sparkles: () => null }));
vi.mock('@/components/AppText', () => ({
  Text: ({ children, testID }: { children?: ReactNode; testID?: string }) => createElement('span', { 'data-testid': testID }, children),
  TextInput: ({ value, onChangeText, testID }: { value?: string; onChangeText?: (value: string) => void; testID?: string }) =>
    createElement('input', { value, 'data-testid': testID, onChange: (event: { target: { value: string } }) => onChangeText?.(event.target.value) }),
}));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useTheme: () => ({ colors: tokens.lightColors }), useThemedStyles: (make: (colors: unknown) => unknown) => make(tokens.lightColors) };
});

import { i18n } from '@/i18n';
import { normalizeInputProjection } from '@/session/inputProjection';
import { restoredAskUserCard } from '@/session/messageNormalize';
import {
  readRestoredQuestionRow, RestoredQuestionsBar, restoredFailureStillNeedsNotice, settleRestoredFollowUpFailure, type RestoredFollowUpFailure,
} from '@/session/RestoredQuestionsBar';
import type { RemoteMessage } from '@/session/types';

const row = (index: number, status = 'cancelled'): RemoteMessage => ({
  id: `m${index}`, clientId: `card-${index}`, sessionId: 's1', role: 'ask_user',
  content: { requestId: `q${index}`, status, delivery: 'async', questions: [{ question: `Question ${index}?`, options: [{ label: `Answer ${index}` }] }] },
  createdAt: new Date(Date.UTC(2026, 11, 27, 13, index)).toISOString(),
} as unknown as RemoteMessage);

let host: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  await i18n.changeLanguage('en');
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const byTestId = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const press = async (element: Element | null) => { await act(async () => { (element as HTMLElement).click(); }); };
const label = (text: string) => host.querySelector<HTMLElement>(`[aria-label="${text}"]`);
const findButton = (text: string) => [...host.querySelectorAll('button')].find((item) => item.textContent?.includes(text)) ?? null;
const cardNotice = () => byTestId('message.askUserCard.notice')?.textContent ?? null;
const staleText = () => i18n.t('interaction.panel.restoredStale');

function mount(props: Partial<Parameters<typeof RestoredQuestionsBar>[0]> = {}) {
  const calls = {
    load: vi.fn(async (clientId: string) => [0, 1, 2].map((index) => row(index)).find((item) => item.clientId === clientId) ?? null),
    recheck: vi.fn(async () => ['card-0', 'card-1', 'card-2'] as readonly string[]),
    onFollowUp: vi.fn(async (_submission: unknown, _report: (failure: RestoredFollowUpFailure) => void) => true),
    onDismiss: vi.fn(async () => true),
    onNotice: vi.fn(),
    onDetachedFailure: vi.fn(),
    onDismissed: vi.fn(),
  };
  const render = async (overrides: Partial<Parameters<typeof RestoredQuestionsBar>[0]> = {}) => act(async () => root.render(
    <RestoredQuestionsBar sessionId="s1" clientIds={['card-0', 'card-1', 'card-2']} batch="batch-1" liveQuestionActive={false}
      {...calls} {...props} {...overrides} />,
  ));
  return { calls, render };
}

describe('questions from before restart on the phone', () => {
  it('reads the restored card ids from the task detail, and leaves older computers without the field alone', () => {
    expect(normalizeInputProjection({ sessionId: 's1', pendingQueue: [], restoredQuestionClientIds: ['card-0', 7], restoredQuestionBatch: 'b' }))
      .toMatchObject({ restoredQuestionClientIds: ['card-0'], restoredQuestionBatch: 'b' });
    expect(normalizeInputProjection({ sessionId: 's1', pendingQueue: [], restoredQuestionClientIds: [] }).restoredQuestionClientIds).toEqual([]);
    expect(normalizeInputProjection({ sessionId: 's1', pendingQueue: [] })).not.toHaveProperty('restoredQuestionClientIds');
  });

  it('shows the latest original card even when the local copy still says it is waiting', () => {
    expect(restoredAskUserCard(row(0, 'pending'))?.classification.unansweredQuestions).toHaveLength(1);
    expect(restoredAskUserCard(row(0, 'answered'))).toBeNull();
  });

  it('opens on the first card with a waiting dot and pages through the others', async () => {
    const { render } = mount();
    await render();
    expect(host.textContent).toContain('Question 0?');
    expect(byTestId('session.restoredQuestions.dot')).not.toBeNull();
    expect(host.textContent).toContain(i18n.t('interaction.panel.restoredTitle', { count: 3 }));
    expect(byTestId('session.restoredQuestions.pager')?.textContent).toContain('1/3');
    await press(label(i18n.t('interaction.panel.restoredNext')));
    expect(host.textContent).toContain('Question 1?');
    expect(host.textContent).not.toContain(i18n.t('interaction.panel.cancelFollowUp'));
    expect(host.textContent).not.toContain(i18n.t('interaction.panel.questionUnanswered'));
    expect(host.textContent).toContain(i18n.t('interaction.panel.restoredFollowUpDisclaimer'));
    expect(host.textContent).not.toContain(i18n.t('interaction.panel.restoredDismissHint'));
    expect(byTestId('session.restoredQuestions.close')?.getAttribute('aria-label')).toBe(i18n.t('interaction.panel.restoredDismiss'));
    expect(byTestId('session.restoredQuestions.close')?.getAttribute('aria-description')).toBe(i18n.t('interaction.panel.restoredDismissHint'));
  });

  it('starts collapsed behind a live question, opens on tap, and keeps a user collapse', async () => {
    const { render } = mount();
    await render({ liveQuestionActive: true });
    expect(host.textContent).not.toContain('Question 0?');
    await press(byTestId('session.restoredQuestions.toggle'));
    expect(host.textContent).toContain('Question 0?');
    await press(byTestId('session.restoredQuestions.toggle'));
    await render({ liveQuestionActive: false });
    expect(host.textContent).not.toContain('Question 0?');
  });

  it('checks the card again before sending and only sends cards that are still restored', async () => {
    const { calls, render } = mount();
    await render();
    calls.recheck.mockResolvedValueOnce(['card-1', 'card-2']);
    await press(findButton('Answer 0'));
    await press(byTestId('message.askUserCard.followUpSubmit'));
    expect(calls.onNotice).toHaveBeenCalledExactlyOnceWith(staleText());
    expect(calls.onFollowUp).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain('Question 0?');
    await render({ clientIds: ['card-0', 'card-1', 'card-2'] });
    await act(async () => root.render(<></>));
    await render();
    await press(findButton('Answer 0'));
    await press(byTestId('message.askUserCard.followUpSubmit'));
    expect(calls.onFollowUp).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'q0' }), expect.any(Function));
    expect(byTestId('session.restoredQuestions.pager')?.textContent).toContain('2/3');
  });

  it('says the check failed instead of calling the card handled when the computer cannot be asked, and sends on retry', async () => {
    const { calls, render } = mount();
    await render();
    calls.recheck.mockRejectedValueOnce(new Error('offline'));
    await press(findButton('Answer 0'));
    await press(byTestId('message.askUserCard.followUpSubmit'));
    expect(cardNotice()).toBe(i18n.t('interaction.panel.restoredVerifyFailed'));
    expect(calls.onNotice).not.toHaveBeenCalled();
    expect(calls.onFollowUp).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Question 0?');
    await press(byTestId('message.askUserCard.followUpSubmit'));
    expect(calls.onFollowUp).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'q0' }), expect.any(Function));
  });

  const rejectWith = (error: Error) => async (_submission: unknown, report: (failure: RestoredFollowUpFailure) => void) => {
    settleRestoredFollowUpFailure(error, () => report('handled'), () => report('refused'), () => report('unconfirmed'));
    return false;
  };

  it('drops the card and says it was already handled only when the computer marks it answered on the other device', async () => {
    const { calls, render } = mount();
    calls.onFollowUp.mockImplementationOnce(rejectWith(
      new Error('Error invoking remote method: Error: [PRECONDITION_FAILED] RESTORED_QUESTION_ALREADY_ANSWERED')));
    await render();
    await press(findButton('Answer 0'));
    await press(byTestId('message.askUserCard.followUpSubmit'));
    expect(calls.onNotice).toHaveBeenCalledExactlyOnceWith(staleText());
    expect(cardNotice()).toBeNull();
    expect(host.textContent).not.toContain('Question 0?');
    expect(host.textContent).toContain('Question 1?');
    expect(byTestId('session.restoredQuestions.pager')?.textContent).toContain('1/2');
  });

  it.each([
    ['the input was superseded', '[PRECONDITION_FAILED] REMOTE_OPTIMISTIC_INPUT_SUPERSEDED: input preparation was superseded', 'refused'],
    ['the account is switching', '[PRECONDITION_FAILED] Account is changing', 'refused'],
    ['a clear is in progress', '[PRECONDITION_FAILED] Task history boundary changed', 'refused'],
    ['the link dropped', '[DEVICE_OFFLINE] peer is offline', 'unconfirmed'],
    ['the computer did not answer in time', '[INVOKE_TIMEOUT] invoke timed out', 'unconfirmed'],
    ['the link is not connected', '[NOT_CONNECTED] link is not connected', 'unconfirmed'],
    ['an unknown error happened', 'socket closed unexpectedly', 'unconfirmed'],
  ] as const)('keeps the card and the chosen answer when %s, and shows on that card whether it was refused or just unconfirmed', async (_case, message, outcome) => {
    const { calls, render } = mount();
    calls.onFollowUp.mockImplementationOnce(rejectWith(new Error(message)));
    await render();
    await press(findButton('Answer 0'));
    await press(byTestId('message.askUserCard.followUpSubmit'));
    expect(cardNotice()).toBe(i18n.t(outcome === 'refused' ? 'interaction.panel.restoredSendFailed' : 'interaction.panel.restoredSendUnconfirmed'));
    expect(calls.onNotice).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Question 0?');
    expect(byTestId('session.restoredQuestions.pager')?.textContent).toContain('1/3');
    await press(byTestId('message.askUserCard.followUpSubmit'));
    expect(calls.onFollowUp).toHaveBeenLastCalledWith(expect.objectContaining({ requestId: 'q0' }), expect.any(Function));
  });

  const pendingFailure = (calls: ReturnType<typeof mount>['calls']) => {
    let settle!: (failure: RestoredFollowUpFailure) => void;
    calls.onFollowUp.mockImplementationOnce((_submission, report) => new Promise<boolean>((resolve) => {
      settle = (failure) => { report(failure); resolve(false); };
    }));
    return (failure: RestoredFollowUpFailure) => act(async () => { settle(failure); });
  };

  it('says nothing when the unconfirmed answer had in fact been received and the computer already removed the card', async () => {
    const { calls, render } = mount();
    const fail = pendingFailure(calls);
    await render();
    await press(findButton('Answer 0'));
    await press(byTestId('message.askUserCard.followUpSubmit'));
    await render({ clientIds: ['card-1', 'card-2'] });
    expect(host.textContent).toContain('Question 1?');
    await fail('unconfirmed');
    expect(cardNotice()).toBeNull();
    expect(calls.onNotice).not.toHaveBeenCalled();
    expect(calls.onDetachedFailure).not.toHaveBeenCalled();
  });

  const unconfirmedText = () => i18n.t('interaction.panel.restoredSendUnconfirmed');
  const refusedText = () => i18n.t('interaction.panel.restoredSendFailed');

  it('keeps a failure that arrives after the user turned away on its own card, says which card, and shows it again on return', async () => {
    const { calls, render } = mount();
    const fail = pendingFailure(calls);
    await render();
    await press(findButton('Answer 0'));
    await press(byTestId('message.askUserCard.followUpSubmit'));
    await press(label(i18n.t('interaction.panel.restoredNext')));
    expect(host.textContent).toContain('Question 1?');
    await fail('unconfirmed');
    expect(cardNotice()).toBeNull();
    expect(calls.onNotice).toHaveBeenCalledExactlyOnceWith(`${i18n.t('interaction.panel.restoredPage', { index: 1, total: 3 })} · ${unconfirmedText()}`);
    await press(label(i18n.t('interaction.panel.restoredPrevious')));
    expect(host.textContent).toContain('Question 0?');
    expect(cardNotice()).toBe(unconfirmedText());
    await press(findButton('Answer 0'));
    expect(cardNotice()).toBeNull();
  });

  it('numbers the turned-away failure by the latest card list while the shorter list is still loading, and stays quiet once the card is gone', async () => {
    const { calls, render } = mount();
    const fail = pendingFailure(calls);
    await render();
    await press(label(i18n.t('interaction.panel.restoredPrevious')));
    expect(host.textContent).toContain('Question 2?');
    await press(findButton('Answer 2'));
    await press(byTestId('message.askUserCard.followUpSubmit'));
    await press(label(i18n.t('interaction.panel.restoredNext')));
    expect(host.textContent).toContain('Question 0?');
    calls.load.mockImplementation(() => new Promise(() => {}));
    await render({ clientIds: ['card-1', 'card-2'] });
    await fail('unconfirmed');
    expect(calls.onNotice).toHaveBeenCalledExactlyOnceWith(`${i18n.t('interaction.panel.restoredPage', { index: 2, total: 2 })} · ${unconfirmedText()}`);

    const gone = mount();
    const failGone = pendingFailure(gone.calls);
    await gone.render();
    await press(label(i18n.t('interaction.panel.restoredPrevious')));
    await press(findButton('Answer 2'));
    await press(byTestId('message.askUserCard.followUpSubmit'));
    await press(label(i18n.t('interaction.panel.restoredNext')));
    gone.calls.load.mockImplementation(() => new Promise(() => {}));
    await gone.render({ clientIds: ['card-0', 'card-1'] });
    await failGone('unconfirmed');
    expect(gone.calls.onNotice).not.toHaveBeenCalled();
  });

  it('shows each card its own failure when two cards fail one after the other', async () => {
    const { calls, render } = mount();
    calls.onFollowUp
      .mockImplementationOnce(rejectWith(new Error('[INVOKE_TIMEOUT] invoke timed out')))
      .mockImplementationOnce(rejectWith(new Error('[PRECONDITION_FAILED] Account is changing')));
    await render();
    await press(findButton('Answer 0'));
    await press(byTestId('message.askUserCard.followUpSubmit'));
    expect(cardNotice()).toBe(unconfirmedText());
    await press(label(i18n.t('interaction.panel.restoredNext')));
    expect(cardNotice()).toBeNull();
    await press(findButton('Answer 1'));
    await press(byTestId('message.askUserCard.followUpSubmit'));
    expect(cardNotice()).toBe(refusedText());
    await press(label(i18n.t('interaction.panel.restoredPrevious')));
    expect(cardNotice()).toBe(unconfirmedText());
  });

  it('leaves nothing behind once a resubmitted answer goes through', async () => {
    const { calls, render } = mount();
    calls.onFollowUp.mockImplementationOnce(rejectWith(new Error('[INVOKE_TIMEOUT] invoke timed out')));
    await render();
    await press(findButton('Answer 0'));
    await press(byTestId('message.askUserCard.followUpSubmit'));
    expect(cardNotice()).toBe(unconfirmedText());
    await press(byTestId('message.askUserCard.followUpSubmit'));
    expect(calls.onFollowUp).toHaveBeenCalledTimes(2);
    expect(cardNotice()).toBeNull();
    await press(label(i18n.t('interaction.panel.restoredPrevious')));
    expect(cardNotice()).toBeNull();
  });

  it('clears the card notice once the user changes the answer', async () => {
    const { calls, render } = mount();
    calls.onFollowUp.mockImplementationOnce(rejectWith(new Error('[INVOKE_TIMEOUT] invoke timed out')));
    await render();
    await press(findButton('Answer 0'));
    await press(byTestId('message.askUserCard.followUpSubmit'));
    expect(cardNotice()).toBe(i18n.t('interaction.panel.restoredSendUnconfirmed'));
    await press(findButton('Answer 0'));
    expect(cardNotice()).toBeNull();
  });

  it('hands an unconfirmed answer to the page when the bar vanished because the link dropped, which then says so', async () => {
    const { calls, render } = mount();
    const fail = pendingFailure(calls);
    await render();
    await press(findButton('Answer 0'));
    await press(byTestId('message.askUserCard.followUpSubmit'));
    await act(async () => root.render(<></>));
    await fail('unconfirmed');
    expect(calls.onDetachedFailure).toHaveBeenCalledExactlyOnceWith('card-0');
    expect(restoredFailureStillNeedsNotice(undefined, 'card-0')).toBe(true);
    expect(restoredFailureStillNeedsNotice(['card-0', 'card-1'], 'card-0')).toBe(true);
    expect(restoredFailureStillNeedsNotice(['card-1'], 'card-0')).toBe(false);
  });

  it('stops reminding with the batch it was shown and tells the user when it already changed', async () => {
    const { calls, render } = mount();
    await render();
    expect(byTestId('session.restoredQuestions.close')?.textContent).toBe(i18n.t('interaction.panel.restoredDismiss'));
    await press(byTestId('session.restoredQuestions.close'));
    expect(calls.onDismiss).toHaveBeenCalledWith('batch-1');
    expect(calls.onDismissed).toHaveBeenCalledOnce();
    calls.onDismiss.mockResolvedValueOnce(false);
    await press(byTestId('session.restoredQuestions.close'));
    expect(calls.onNotice).toHaveBeenCalledExactlyOnceWith(staleText());
    expect(calls.onDismissed).toHaveBeenCalledOnce();
    expect(calls.onFollowUp).not.toHaveBeenCalled();
  });

  it('replaces a local copy of the original card with the fetched one, but never inserts an old card into the timeline', async () => {
    const around = vi.fn(async () => [row(0, 'pending'), row(1)]);
    const merge = vi.fn();
    expect(await readRestoredQuestionRow({ sessionId: 's1', clientId: 'card-0', around, hasLocalRow: () => false, merge })).toMatchObject({ clientId: 'card-0' });
    expect(merge).not.toHaveBeenCalled();
    await readRestoredQuestionRow({ sessionId: 's1', clientId: 'card-0', around, hasLocalRow: (id) => id === 'card-0', merge });
    expect(merge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ clientId: 'card-0' }));
    expect(around).toHaveBeenCalledWith('s1', 'card-0', { radius: 0 });
  });

  it('keeps a card it could not read in the bar, says so and can retry', async () => {
    const { calls, render } = mount();
    calls.load.mockRejectedValueOnce(new Error('offline'));
    await render();
    expect(byTestId('session.restoredQuestions.unavailable')?.textContent).toContain(i18n.t('interaction.panel.restoredLoadFailed'));
    expect(byTestId('session.restoredQuestions.pager')?.textContent).toContain('1/3');
    await press(byTestId('session.restoredQuestions.retry'));
    expect(host.textContent).toContain('Question 0?');
  });

  it('is wired to the owner task detail, replaces the cached card with the fetched one, and closes through the computer', () => {
    const screen = readFileSync('app/sessions/[sessionId].tsx', 'utf8');
    expect(screen).toContain('(inputProjection.restoredQuestionClientIds?.length ?? 0) > 0 && canUseComposer && !shareSelectionActive && !isSharedTaskPeer(deviceId)');
    expect(screen).toContain('sessionId, clientId, around: maker.aroundMessagesByClientId,');
    expect(screen).toContain('hasLocalRow: (id) => remoteSessionStore.getMessages(sessionId).some((item) => item.clientId === id),');
    expect(screen).toContain('merge: (row) => remoteSessionStore.mergeMessages(sessionId, [{ ...row, cacheReceipt: nextHistoryCacheReceipt() }], { authority }),');
    expect(screen).toContain('liveQuestionActive={pending.length > 0}');
    expect(screen).toContain('onFollowUp={handleFollowUpAskUser}');
    expect(screen).toContain('onDismiss={(batch) => maker.dismissRestoredQuestions(sessionId, batch)}');
    expect(screen).toContain('onNotice={(message) => showTransientNotice(message, SESSION_TRANSIENT_NOTICE_READ_MS)}');
    expect(screen).toContain('if (!restoredFailureStillNeedsNotice(restoredQuestionIdsRef.current, clientId)) return;');
    expect(screen).toContain("showTransientNotice(t('interaction.panel.restoredSendUnconfirmed'), SESSION_TRANSIENT_NOTICE_READ_MS);");
    expect(screen).not.toMatch(/setError\(t\('interaction\.panel\.restored/);
    expect(screen).toContain("onDismissed={() => showTransientNotice(t('interaction.panel.restoredDismissHint'), SESSION_TRANSIENT_NOTICE_READ_MS)}");
    expect(screen).toContain("if (report) settleRestoredFollowUpFailure(err, () => report('handled'), () => report('refused'), () => report('unconfirmed'));");
    expect(screen).toContain("const restoredOpts = report ? { restoredQuestion: true } : {};");
    expect(screen).toContain("await maker.input.steer(sessionId, queued, { touchUserSend: true, ...restoredOpts })");
    expect(screen).toContain("await maker.input.enqueue(sessionId, queued, { sendAtMs: Date.now(), ...restoredOpts })");
    const transport = readFileSync('src/device-link/mobileMakerTransport.ts', 'utf8');
    expect(transport).toContain('call("agent-island:completion-action", [sessionId, "dismiss-restored-questions", batch])');
  });
});

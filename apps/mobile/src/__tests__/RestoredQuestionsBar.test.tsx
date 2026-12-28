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
import { readRestoredQuestionRow, RestoredQuestionsBar, settleRestoredFollowUpFailure } from '@/session/RestoredQuestionsBar';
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

function mount(props: Partial<Parameters<typeof RestoredQuestionsBar>[0]> = {}) {
  const calls = {
    load: vi.fn(async (clientId: string) => [0, 1, 2].map((index) => row(index)).find((item) => item.clientId === clientId) ?? null),
    recheck: vi.fn(async () => ['card-0', 'card-1', 'card-2'] as readonly string[]),
    onFollowUp: vi.fn(async (_submission: unknown, _onAlreadyHandled: () => void) => true),
    onDismiss: vi.fn(async () => true),
    onStale: vi.fn(),
    onVerifyFailed: vi.fn(),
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
    expect(calls.onStale).toHaveBeenCalledOnce();
    expect(calls.onFollowUp).not.toHaveBeenCalled();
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
    expect(calls.onVerifyFailed).toHaveBeenCalledOnce();
    expect(calls.onStale).not.toHaveBeenCalled();
    expect(calls.onFollowUp).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Question 0?');
    await press(byTestId('message.askUserCard.followUpSubmit'));
    expect(calls.onFollowUp).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'q0' }), expect.any(Function));
  });

  const rejectWith = (error: Error, onRefused: () => void, onUnconfirmed: () => void = vi.fn()) =>
    async (_submission: unknown, onAlreadyHandled: () => void) => {
      settleRestoredFollowUpFailure(error, onAlreadyHandled, onRefused, onUnconfirmed);
      return false;
    };

  it('drops the card and says it was already handled only when the computer marks it answered on the other device', async () => {
    const { calls, render } = mount();
    const onNotSent = vi.fn();
    calls.onFollowUp.mockImplementationOnce(rejectWith(
      new Error('Error invoking remote method: Error: [PRECONDITION_FAILED] RESTORED_QUESTION_ALREADY_ANSWERED'), onNotSent));
    await render();
    await press(findButton('Answer 0'));
    await press(byTestId('message.askUserCard.followUpSubmit'));
    expect(calls.onStale).toHaveBeenCalledOnce();
    expect(onNotSent).not.toHaveBeenCalled();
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
  ] as const)('keeps the card and the chosen answer when %s, and only says it was not sent when the computer refused', async (_case, message, outcome) => {
    const { calls, render } = mount();
    const onRefused = vi.fn();
    const onUnconfirmed = vi.fn();
    calls.onFollowUp.mockImplementationOnce(rejectWith(new Error(message), onRefused, onUnconfirmed));
    await render();
    await press(findButton('Answer 0'));
    await press(byTestId('message.askUserCard.followUpSubmit'));
    expect(onRefused).toHaveBeenCalledTimes(outcome === 'refused' ? 1 : 0);
    expect(onUnconfirmed).toHaveBeenCalledTimes(outcome === 'unconfirmed' ? 1 : 0);
    expect(calls.onStale).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Question 0?');
    expect(byTestId('session.restoredQuestions.pager')?.textContent).toContain('1/3');
    await press(byTestId('message.askUserCard.followUpSubmit'));
    expect(calls.onFollowUp).toHaveBeenLastCalledWith(expect.objectContaining({ requestId: 'q0' }), expect.any(Function));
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
    expect(calls.onStale).toHaveBeenCalledOnce();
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
    expect(screen).toContain("onVerifyFailed={() => setError(t('interaction.panel.restoredVerifyFailed'))}");
    expect(screen).toContain("onDismissed={() => showTransientNotice(t('interaction.panel.restoredDismissHint'), SESSION_TRANSIENT_NOTICE_READ_MS)}");
    expect(screen).toContain("settleRestoredFollowUpFailure(err, onAlreadyHandled, () => setError(t('interaction.panel.restoredSendFailed')),");
    expect(screen).toContain("() => setError(t('interaction.panel.restoredSendUnconfirmed')));");
    expect(screen).toContain("const restoredOpts = onAlreadyHandled ? { restoredQuestion: true } : {};");
    expect(screen).toContain("await maker.input.steer(sessionId, queued, { touchUserSend: true, ...restoredOpts })");
    expect(screen).toContain("await maker.input.enqueue(sessionId, queued, { sendAtMs: Date.now(), ...restoredOpts })");
    const transport = readFileSync('src/device-link/mobileMakerTransport.ts', 'utf8');
    expect(transport).toContain('call("agent-island:completion-action", [sessionId, "dismiss-restored-questions", batch])');
  });
});

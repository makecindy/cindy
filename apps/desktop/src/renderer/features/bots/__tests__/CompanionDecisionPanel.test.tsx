// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InteractionOutcome, PendingAskUser, PendingPermission } from '@/lib/makerChatStore';

const mocks = vi.hoisted(() => ({
  answerUserQuestion: vi.fn(),
  respondToPermission: vi.fn(),
  setAskUserDraft: vi.fn(),
  navigate: vi.fn(),
  sessionDevice: undefined as string | undefined,
  devices: [] as { deviceId: string; connected: boolean }[],
  pendingPermission: null as PendingPermission | null,
  draft: undefined as Record<string, unknown> | undefined,
}));

vi.mock('react-router-dom', () => ({ useNavigate: () => mocks.navigate }));
vi.mock('react-i18next', () => {
  const t = (key: string, options?: Record<string, unknown>) =>
    [key, options?.count, options?.answer, options?.device].filter((part) => part !== undefined).join(':');
  return { useTranslation: () => ({ t }) };
});
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    answerUserQuestion: mocks.answerUserQuestion,
    respondToPermission: mocks.respondToPermission,
    setAskUserDraft: mocks.setAskUserDraft,
    peekPendingInteractions: () => ({ pendingAskUser: { requestId: 'one' }, pendingPermission: mocks.pendingPermission }),
    peekQuestionDraft: () => mocks.draft,
    refreshPendingInteractions: async () => true,
  },
}));
vi.mock('@/lib/orcaSessionIdentity', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/orcaSessionIdentity')>(),
  resolveSessionRoute: async (id: string) => `/cc-agent/${id}`,
}));
vi.mock('@/hooks/useReducedMotion', () => ({ useReducedMotion: () => true }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({ useDeviceLinkDeviceList: () => null }));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  useRemoteDevices: () => mocks.devices,
  remoteProjectsStore: {
    getDeviceList: () => mocks.devices, getSessionDeviceId: () => mocks.sessionDevice, pinSessionOrigin: vi.fn(),
    getDeviceConnectionGeneration: () => 0,
  },
}));
vi.mock('../useRemoteBots', () => ({ useRemoteBots: () => [] }));

import { CompanionDecisionReminder } from '../CompanionDecisionPanel';
import { answerDecisionPermission, answerDecisionQuestion } from '../companionDecisionActions';
import { finishDecisionSubmission, resetCompanionDecisionStoreForTests, syncDecisionChecks } from '../companionDecisionStore';
import type { CompanionDecision, CompanionProblem } from '../companionDecisions';

const base = (id: string, sessionId = 'task') => ({
  key: `:${sessionId}:${id}`, sessionId, contentSessionId: sessionId, deviceId: null, deviceName: null,
  title: `Topic ${id}`, requestId: id,
});
const question = (id: string, sessionId?: string): Extract<CompanionDecision, { kind: 'question' }> => {
  const item = { question: `Question ${id}?`, options: [{ label: 'Yes' }, { label: 'No' }] };
  return { ...base(id, sessionId), kind: 'question', question: item, ask: { requestId: id, questions: [item] } as unknown as PendingAskUser };
};
const permission = (id: string): Extract<CompanionDecision, { kind: 'permission' }> => ({
  ...base(id), kind: 'permission', preview: 'git push origin main',
  permission: { requestId: id, toolName: 'Bash', input: { command: 'git push origin main' } } as PendingPermission,
});
const visual = (id: string): CompanionDecision => ({ ...base(id), kind: 'visual', text: 'Which look?' });
const strip = (decisions: readonly CompanionDecision[], problems: readonly CompanionProblem[] = []) =>
  <CompanionDecisionReminder name="Asuka" decisions={decisions} problems={problems} mainSessionId="main" />;
const capsule = () => document.querySelector<HTMLElement>('[data-companion-decision-reminder]');
const openPanel = () => {
  fireEvent.click(capsule()!);
  act(() => { vi.advanceTimersByTime(500); });
};
const settle = (id: string, outcome: InteractionOutcome) => act(() => finishDecisionSubmission(`:task:${id}`, outcome));
const remote = <T extends CompanionDecision,>(decision: T): T => ({
  ...decision, key: `pc:${decision.contentSessionId}:${decision.requestId}`, deviceId: 'pc', deviceName: 'PC',
});
const setConnected = (connected: boolean) => { mocks.devices = [{ deviceId: 'pc', connected }]; };

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.sessionDevice = undefined;
  mocks.devices = [];
  mocks.pendingPermission = null;
  mocks.draft = undefined;
  resetCompanionDecisionStoreForTests();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('companion decision panel', () => {
  it('uses the same panel for one and for many items', () => {
    const view = render(strip([question('one')]));
    openPanel();
    expect(screen.getByRole('dialog').querySelectorAll('[data-decision-card]')).toHaveLength(1);
    view.rerender(strip([question('one'), permission('two'), visual('three')]));
    expect(screen.getByRole('dialog').querySelectorAll('[data-decision-card]')).toHaveLength(3);
    expect(screen.getByRole('button', { name: 'bots.decisions.openToChoose' })).toBeTruthy();
    expect(screen.queryByText(/always/i)).toBeNull();
  });

  it('sends one answer for a double click, with the condition attached', () => {
    render(strip([question('one'), question('two')]));
    openPanel();
    fireEvent.change(screen.getAllByRole('textbox')[0]!, { target: { value: 'after lunch' } });
    const yes = screen.getAllByRole('button', { name: 'Yes' })[0]!;
    fireEvent.click(yes);
    fireEvent.click(yes);
    expect(mocks.answerUserQuestion).toHaveBeenCalledTimes(1);
    expect(mocks.answerUserQuestion.mock.calls[0]!.slice(0, 3)).toEqual([
      'task', 'one', { 'Question one?': JSON.stringify(['Yes', 'after lunch']) },
    ]);
    expect(mocks.setAskUserDraft).toHaveBeenCalledWith('task', expect.objectContaining({ customInput: 'after lunch' }));
  });

  it('shows the exact command and offers only this one approval', () => {
    render(strip([permission('one')]));
    openPanel();
    expect(screen.getByText('git push origin main')).toBeTruthy();
    expect(screen.getByText('bots.decisions.runsOn:bots.decisions.thisComputer')).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'bots.decisions.allowOnce' }));
    expect(mocks.respondToPermission).toHaveBeenCalledWith('task', { behavior: 'allow' }, expect.objectContaining({ requestId: 'one' }));
  });

  it('answers either of two approvals of one task, not only the first', () => {
    render(strip([permission('one'), permission('two')]));
    openPanel();
    fireEvent.click(screen.getAllByRole('button', { name: 'bots.decisions.deny' })[1]!);
    fireEvent.click(screen.getAllByRole('button', { name: 'bots.decisions.allowOnce' })[0]!);
    expect(mocks.respondToPermission.mock.calls.map(([, result, target]) => [result.behavior, target.requestId, target.queued]))
      .toEqual([['deny', 'two', true], ['allow', 'one', true]]);
  });

  it('gives the buttons back only after the item is confirmed to be waiting', () => {
    render(strip([permission('one')]));
    openPanel();
    fireEvent.click(screen.getByRole('button', { name: 'bots.decisions.allowOnce' }));
    settle('one', 'unconfirmed');
    expect(screen.getByText('bots.decisions.unconfirmed')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'bots.decisions.allowOnce' })).toBeNull();
    expect(screen.getByRole('button', { name: 'bots.decisions.openTopic' })).toBeTruthy();
    settle('one', 'retry');
    expect(screen.getByRole('button', { name: 'bots.decisions.allowOnce' })).toBeTruthy();
  });

  it('keeps answered items in place and closes after the last one', () => {
    const view = render(strip([question('one'), question('two')]));
    openPanel();
    fireEvent.click(screen.getAllByRole('button', { name: 'Yes' })[0]!);
    settle('one', 'accepted');
    view.rerender(strip([question('two')]));
    expect(screen.getByText('bots.decisions.answered:Yes')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(2_000); });
    expect(screen.getByRole('dialog')).toBeTruthy();
    view.rerender(strip([]));
    expect(screen.getByText('bots.decisions.elsewhere')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(capsule()).toBeNull();
  });

  it('measures the page again only when its own content changed, not on every refresh', () => {
    const measure = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(100);
    const decisions = [question('one'), question('two')];
    const view = render(strip(decisions));
    openPanel();
    measure.mockClear();
    view.rerender(strip([...decisions]));
    expect(measure).not.toHaveBeenCalled();
    view.rerender(strip([...decisions, question('three')]));
    expect(measure).toHaveBeenCalled();
  });

  it('ignores clicks for a moment when an arrival displaced the buttons, and only then', () => {
    let shifted = 0;
    vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function offsetTop(this: HTMLElement) {
      return this.dataset.decisionCard === ':task:one' ? shifted : 500;
    });
    const view = render(strip([question('one')]));
    openPanel();
    view.rerender(strip([question('one'), question('two')]));
    shifted = 80;
    view.rerender(strip([question('one'), question('two'), question('three')]));
    fireEvent.click(screen.getAllByRole('button', { name: 'Yes' })[0]!);
    expect(mocks.answerUserQuestion).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(450); });
    fireEvent.click(screen.getAllByRole('button', { name: 'Yes' })[0]!);
    expect(mocks.answerUserQuestion).toHaveBeenCalledTimes(1);

    view.rerender(strip([question('one'), question('two'), question('three'), question('four')]));
    fireEvent.click(screen.getAllByRole('button', { name: 'Yes' })[1]!);
    expect(mocks.answerUserQuestion).toHaveBeenCalledTimes(2);
  });

  it('ignores clicks for a moment when a shorter list pulls the scrolled cards down', () => {
    const view = render(strip([question('one'), question('two')]));
    openPanel();
    const scroller = document.querySelector<HTMLElement>('[data-decision-scroller]')!;
    scroller.scrollTop = 200;
    fireEvent.scroll(scroller);
    scroller.scrollTop = 120;
    view.rerender(strip([question('one')]));
    fireEvent.click(screen.getAllByRole('button', { name: 'Yes' })[0]!);
    expect(mocks.answerUserQuestion).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(450); });
    fireEvent.click(screen.getAllByRole('button', { name: 'Yes' })[0]!);
    expect(mocks.answerUserQuestion).toHaveBeenCalledTimes(1);
  });

  it('opens the original topic', async () => {
    render(strip([visual('one')]));
    openPanel();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'bots.decisions.openToChoose' })); });
    expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/task');
  });

  it('opens a worker through its lead even when it runs on another computer', async () => {
    mocks.sessionDevice = 'mini';
    render(strip([{
      ...visual('one'), sessionId: 'proxy', contentSessionId: 'far-chat', deviceId: 'pc',
      lead: { sessionId: 'lead', deviceId: 'mini' },
    }]));
    openPanel();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'bots.decisions.openToChoose' })); });
    expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/lead?device=mini&worker=proxy');
  });

  it('still opens the topic on the named computer when another one holds the same session id', async () => {
    mocks.sessionDevice = 'other';
    render(strip([{ ...visual('one'), deviceId: 'pc', deviceName: 'PC' }]));
    openPanel();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'bots.decisions.openToChoose' })); });
    expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/task?device=pc');
  });

  it('sends nothing when the session no longer belongs to the computer on the card', () => {
    render(strip([{ ...permission('one'), deviceId: 'pc', deviceName: 'PC' }, { ...question('two'), deviceId: 'pc', deviceName: 'PC' }]));
    openPanel();
    fireEvent.click(screen.getByRole('button', { name: 'bots.decisions.allowOnce' }));
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
    expect(mocks.respondToPermission).not.toHaveBeenCalled();
    expect(mocks.answerUserQuestion).not.toHaveBeenCalled();
  });

  it('keeps the original topic and unconfirmed status while the source disappears offline', async () => {
    mocks.sessionDevice = 'pc';
    setConnected(true);
    const item = remote(permission('one'));
    const view = render(strip([item]));
    openPanel();
    fireEvent.click(screen.getByRole('button', { name: 'bots.decisions.allowOnce' }));
    act(() => finishDecisionSubmission(item.key, 'unconfirmed'));

    setConnected(false);
    view.rerender(strip([item]));
    expect(screen.getByRole('status').textContent).toBe('bots.decisions.offlineUnconfirmed');
    view.rerender(strip([]));
    expect(screen.getByRole('status').textContent).toBe('bots.decisions.offlineUnconfirmed');
    expect(screen.queryAllByText('bots.decisions.allDone')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'bots.decisions.allowOnce' })).toBeNull();
    expect(mocks.respondToPermission).toHaveBeenCalledTimes(1);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'bots.decisions.openTopic' })); });
    expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/task?device=pc');
  });

  it.each(['ended', 'accepted'] as const)('waits past reconnect for an authoritative %s outcome', (outcome) => {
    mocks.sessionDevice = 'pc';
    setConnected(true);
    const item = remote(permission('one'));
    const view = render(strip([item]));
    openPanel();
    fireEvent.click(screen.getByRole('button', { name: 'bots.decisions.allowOnce' }));
    act(() => finishDecisionSubmission(item.key, 'unconfirmed'));

    setConnected(false);
    view.rerender(strip([]));
    setConnected(true);
    view.rerender(strip([]));
    expect(screen.getByRole('status').textContent).toBe('bots.decisions.unconfirmed');
    expect(screen.queryByRole('button', { name: 'bots.decisions.allowOnce' })).toBeNull();
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(mocks.respondToPermission).toHaveBeenCalledTimes(1);

    act(() => finishDecisionSubmission(item.key, outcome));
    expect(screen.getByRole('status').textContent).toBe(outcome === 'accepted' ? 'bots.decisions.allowed' : 'bots.decisions.ended');
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each([true, false])('updates a vanished permission only after a snapshot returns (pending=%s)', async (pending) => {
    mocks.sessionDevice = 'pc';
    setConnected(true);
    const item = remote(permission('one'));
    const view = render(strip([item]));
    openPanel();
    fireEvent.click(screen.getByRole('button', { name: 'bots.decisions.allowOnce' }));
    act(() => finishDecisionSubmission(item.key, 'unconfirmed'));
    view.rerender(strip([]));
    mocks.pendingPermission = pending ? item.permission : null;

    await act(async () => {
      syncDecisionChecks(Symbol('main-chat'), [{
        key: 'pc:task', sessionId: 'task', waiting: false, hasContent: false, deviceId: 'pc', reachable: true, generation: 'back',
      }]);
    });
    expect(mocks.respondToPermission).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'bots.decisions.allowOnce' })).toBeNull();
    if (pending) {
      expect(screen.getByRole('status').textContent).toBe('bots.decisions.open.complex');
      act(() => { vi.advanceTimersByTime(1_000); });
      expect(screen.getByRole('dialog')).toBeTruthy();
      view.rerender(strip([item]));
      fireEvent.click(screen.getByRole('button', { name: 'bots.decisions.allowOnce' }));
      expect(mocks.respondToPermission).toHaveBeenCalledTimes(2);
    } else {
      expect(screen.getByRole('status').textContent).toBe('bots.decisions.noLongerPending');
      act(() => { vi.advanceTimersByTime(1_000); });
      expect(screen.queryByRole('dialog')).toBeNull();
    }
  });

  it('blocks both decisions at the card and the submission entry points while the device is known offline', () => {
    mocks.sessionDevice = 'pc';
    setConnected(false);
    const approval = remote(permission('one'));
    const ask = remote(question('two'));
    const view = render(strip([approval, ask]));
    openPanel();
    expect(screen.getAllByRole('status').map((status) => status.textContent)).toEqual([
      'bots.decisions.offline', 'bots.decisions.offline',
    ]);
    expect(screen.queryByRole('button', { name: 'bots.decisions.allowOnce' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'bots.decisions.deny' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Yes' })).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getAllByRole('button', { name: 'bots.decisions.openTopic' })).toHaveLength(2);
    expect(answerDecisionPermission(approval, true)).toBe(false);
    expect(answerDecisionQuestion(ask, 'Yes', '')).toBe(false);
    expect(mocks.respondToPermission).not.toHaveBeenCalled();
    expect(mocks.answerUserQuestion).not.toHaveBeenCalled();

    mocks.devices = [];
    view.rerender(strip([approval, ask]));
    fireEvent.click(screen.getByRole('button', { name: 'bots.decisions.allowOnce' }));
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
    expect(mocks.respondToPermission).toHaveBeenCalledTimes(1);
    expect(mocks.answerUserQuestion).toHaveBeenCalledTimes(1);
  });

  it('adds a condition without dropping the rest of the draft', () => {
    mocks.draft = { requestId: 'one', attachments: ['kept'], customInput: 'old' };
    render(strip([question('one')]));
    openPanel();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'new' } });
    expect(mocks.setAskUserDraft).toHaveBeenCalledWith('task', expect.objectContaining({ attachments: ['kept'], customInput: 'new' }));
  });

  it('never displays an unadopted answer as answered or flashes an unavailable placeholder during a concurrent submit race', () => {
    const view = render(strip([question('one')]));
    openPanel();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'alpha' } });
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));

    const unavailablePlaceholder: CompanionDecision = {
      key: ':task:',
      sessionId: 'task',
      contentSessionId: 'task',
      deviceId: null,
      deviceName: null,
      title: 'Topic one',
      kind: 'open',
      requestId: null,
      reason: 'unavailable',
      text: null,
    };
    view.rerender(strip([unavailablePlaceholder]));
    expect(screen.queryByText(/bots\.decisions\.answered/)).toBeNull();
    expect(screen.queryByText('bots.decisions.open.unavailable')).toBeNull();
    expect(screen.queryByText('bots.decisions.elsewhere')).toBeNull();

    view.rerender(strip([]));
    expect(screen.queryByText(/bots\.decisions\.answered/)).toBeNull();
    expect(screen.queryByText('bots.decisions.elsewhere')).toBeNull();
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(screen.getByRole('dialog')).toBeTruthy();

    settle('one', 'ended');
    expect(screen.getByText('bots.decisions.ended')).toBeTruthy();
    expect(screen.queryByText(/bots\.decisions\.answered/)).toBeNull();
    expect(screen.queryByText('bots.decisions.open.unavailable')).toBeNull();
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('failed tasks', () => {
  const problem = (id: string, extra: Partial<CompanionProblem> = {}): CompanionProblem => ({
    ...base(id, id), kind: 'problem', requestId: 'problem', error: null, errorReason: null, cause: null, onThisComputer: true, ...extra,
  });
  const failed = (problems: readonly CompanionProblem[], decisions: readonly CompanionDecision[] = []) => strip(decisions, problems);

  it('shares one capsule with waiting items but counts separately', () => {
    render(failed([problem('broken')], [question('one')]));
    expect(screen.getByRole('button').textContent).toBe('bots.decisions.waiting:1bots.decisions.failed:1');
  });

  it('names the task, the computer and the reason, and only offers to open it', async () => {
    mocks.sessionDevice = 'pc';
    render(failed([problem('broken', { deviceId: 'pc', deviceName: 'PC', onThisComputer: false })]));
    openPanel();
    const card = document.querySelector('[data-decision-card]')!;
    expect(card.textContent).toContain('Topic broken · PC');
    expect(card.textContent).toContain('bots.decisions.problem.interrupted');
    expect(card.querySelectorAll('button')).toHaveLength(1);
    act(() => { vi.advanceTimersByTime(500); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'bots.decisions.openTask' })); });
    expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/broken?device=pc');
  });

  it('shows the real reason when there is one', () => {
    render(failed([problem('broken', { error: 'fetch failed' })]));
    openPanel();
    expect(document.querySelector('[data-decision-card]')?.textContent).toContain('fetch failed');
  });

  it('says why the companion itself cannot work, without a button back to the chat that is already open', () => {
    render(failed([problem('main', { title: '', cause: 'quota' })]));
    openPanel();
    const card = document.querySelector('[data-decision-card]')!;
    expect(card.textContent).toContain('bots.decisions.problem.quota');
    expect(card.querySelectorAll('button')).toHaveLength(0);
  });

  it('opens the main chat of the same companion on another computer', async () => {
    mocks.sessionDevice = 'pc';
    render(failed([problem('far-main', { title: '', cause: 'attention', deviceId: 'pc', deviceName: 'PC', onThisComputer: false })]));
    openPanel();
    act(() => { vi.advanceTimersByTime(500); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'bots.decisions.openMain' })); });
    expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/far-main?device=pc');
  });
});

describe('main chat reminder', () => {
  const placeAtTheBottom = () => vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    { x: 300, y: 700, left: 300, top: 700, right: 420, bottom: 730, width: 120, height: 30, toJSON: () => ({}) });
  const reminder = (decisions: readonly CompanionDecision[]) => render(strip(decisions));

  it('stays out of the way while the only waiting item is the card already above the composer', () => {
    reminder([question('one', 'main')]);
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('starts at the first item when the list does not fit, and adds arrivals after the last one', () => {
    placeAtTheBottom();
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(900);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(900);
    const panel = strip;
    const view = render(panel([question('one'), question('two')]));
    fireEvent.click(screen.getByRole('button'));
    act(() => { vi.advanceTimersByTime(500); });
    view.rerender(panel([question('three'), question('one'), question('two')]));
    const dialog = screen.getByRole('dialog');
    expect([...dialog.querySelectorAll<HTMLElement>('[data-decision-card]')].map((card) => card.dataset.decisionCard))
      .toEqual([':task:one', ':task:two', ':task:three']);
    expect(dialog.querySelector('[data-decision-scroller]')?.scrollTop).toBe(0);
  });

  it('switches to adding after the last item once a growing list no longer fits', () => {
    placeAtTheBottom();
    let full = 200;
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => full);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(() => full);
    const panel = (ids: string[]) => strip(ids.map((id) => question(id)));
    const view = render(panel(['one']));
    fireEvent.click(screen.getByRole('button'));
    full = 400;
    view.rerender(panel(['two', 'one']));
    view.rerender(panel(['three', 'two', 'one']));
    expect([...screen.getByRole('dialog').querySelectorAll<HTMLElement>('[data-decision-card]')].map((card) => card.dataset.decisionCard))
      .toEqual([':task:two', ':task:one', ':task:three']);
  });

  it('ignores clicks for a moment when a long list shrinks to fit and its cards move down', () => {
    placeAtTheBottom();
    let full = 900;
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => full);
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => Math.min(full, 300));
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(() => full);
    const view = render(strip([question('one'), question('two')]));
    fireEvent.click(screen.getByRole('button'));
    act(() => { vi.advanceTimersByTime(500); });
    full = 200;
    view.rerender(strip([question('one')]));
    fireEvent.click(screen.getAllByRole('button', { name: 'Yes' })[0]!);
    expect(mocks.answerUserQuestion).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(450); });
    fireEvent.click(screen.getAllByRole('button', { name: 'Yes' })[0]!);
    expect(mocks.answerUserQuestion).toHaveBeenCalledTimes(1);
  });

  it('counts everything, including that card, once something else waits', () => {
    reminder([question('one', 'main'), question('two')]);
    expect(screen.getByRole('button').textContent).toBe('bots.decisions.waiting:2');
  });
});

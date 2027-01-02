// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { GhostCardPendingView } from '@cindy/maker-shared/ghost-card-action';
import { GhostToolCard } from '@/components/chat/GhostToolCard';
import { __resetGhostCardStoreForTest, ingestCardPending } from '@/cindy-brain/ghostCardStore';
import { toast } from '@/lib/toast';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } }),
}));
vi.mock('@/cindy-brain/useGhostCardThemeVars', () => ({ useGhostCardThemeVars: () => '' }));
vi.mock('@/cindy-brain/useInstalledGhosts', () => ({ useInstalledGhosts: () => [] }));
vi.mock('@/contexts/PrRefsContext', () => ({
  useTaskPrArchiveEligibility: () => ({ eligible: true, checkEligibility: () => true }),
  usePrStatuses: () => ({ statuses: new Map() }),
}));

const CALL = 'card';
const NOT_SENT = 'chat.ghostCall.actionNotSent';
const form = '<div data-ghost-form="[{&quot;name&quot;:&quot;value&quot;,&quot;label&quot;:&quot;Value&quot;,&quot;value&quot;:&quot;A&quot;}]"></div>';
const markup = {
  button: '<button data-ghost-action="save" data-ghost-pending-label="处理中">保存</button>',
  form: `${form}<button data-ghost-action="save" data-ghost-pending-label="处理中" data-ghost-submit="true">保存</button>`,
  prompt: '<button data-ghost-action="save" data-ghost-pending-label="处理中" data-ghost-prompt="说明">保存</button>',
  unlabeled: '<button data-ghost-action="save">保存</button>',
};
const view = (clickId: string, phase: GhostCardPendingView['phase'], label: string | undefined = '处理中'): GhostCardPendingView => ({
  clickId, actionId: 'save', phase, ...(label ? { label } : {}), ...(phase === 'rejected' ? { note: '本轮未执行' } : {}),
});
const noticeText = { rejected: '本轮未执行', unconfirmed: 'chat.ghostCall.actionUnconfirmed' };

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  cleanup();
  __resetGhostCardStoreForTest();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function renderCard(kind: keyof typeof markup, options: { reports?: boolean; initial?: GhostCardPendingView } = {}) {
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  const error = vi.spyOn(toast, 'error').mockReturnValue('');
  const snapshot: Record<string, GhostCardPendingView> = options.initial ? { [CALL]: options.initial } : {};
  const replies: PromiseWithResolvers<{ ok: boolean }>[] = [];
  const dispatchCardAction = vi.fn(() => {
    const reply = Promise.withResolvers<{ ok: boolean }>();
    replies.push(reply);
    return reply.promise;
  });
  vi.stubGlobal('electronAPI', { ghosts: {
    dispatchCardAction,
    ...(options.reports === false ? {} : { onCardPending: () => () => {}, getCardPendingSnapshot: async () => ({ ...snapshot }) }),
  } });
  render(<GhostToolCard callId={CALL} ghostId="demo" toolName="demo" toolInput={{}} height={80} running={false} sessionId="s" html={markup[kind]} />);
  const frame = screen.getByTitle('chat.ghostCall.cardAria') as HTMLIFrameElement;
  const doc = frame.contentDocument!;
  doc.open(); doc.write(frame.srcdoc); doc.close();
  fireEvent.load(frame);
  await act(async () => {});
  const button = () => doc.querySelector<HTMLButtonElement>('[data-ghost-action="save"]')!;
  const click = async () => {
    const sent = dispatchCardAction.mock.calls.length;
    await act(async () => { fireEvent.click(button()); });
    expect(dispatchCardAction).toHaveBeenCalledTimes(sent + 1);
  };
  const host = (pending: GhostCardPendingView | null) => {
    if (pending) snapshot[CALL] = pending;
    else delete snapshot[CALL];
  };
  const push = (pending: GhostCardPendingView | null) => act(async () => { ingestCardPending(CALL, pending); });
  const reply = (result: { ok: boolean } | Error) => act(async () => {
    const last = replies.at(-1)!;
    if (result instanceof Error) last.reject(result);
    else last.resolve(result);
  });
  const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
  return { error, button, click, host, push, reply, settle };
}

it.each((['rejected', 'unconfirmed'] as const).flatMap(phase =>
  (['button', 'form'] as const).flatMap(kind =>
    (['push first', 'result first', 'result before every push'] as const).map(order => [phase, kind, order] as const)),
))('shows only the card notice for a %s %s click: %s', async (phase, kind, order) => {
  const card = await renderCard(kind);
  await card.click();
  if (order !== 'result before every push') await card.push(view('click-one', 'pending'));
  card.host(view('click-one', phase));
  if (order === 'push first') await card.push(view('click-one', phase));
  await card.reply({ ok: false });
  if (order === 'result before every push') await card.push(view('click-one', 'pending'));
  if (order !== 'push first') await card.push(view('click-one', phase));
  await card.settle();
  expect(screen.getByRole('status').textContent).toBe(noticeText[phase]);
  expect(card.error).not.toHaveBeenCalled();
  expect(card.button().hasAttribute('aria-disabled')).toBe(false);
});

it('keeps prompt input after the plugin rejects it without adding a send failure', async () => {
  const card = await renderCard('prompt');
  fireEvent.click(card.button());
  const input = () => screen.getByPlaceholderText<HTMLTextAreaElement>('说明');
  fireEvent.change(input(), { target: { value: '保留的内容' } });
  await act(async () => { fireEvent.keyDown(input(), { key: 'Enter' }); });
  await card.push(view('click-one', 'pending'));
  card.host(view('click-one', 'rejected'));
  await card.push(view('click-one', 'rejected'));
  await card.reply({ ok: false });
  expect(card.error).not.toHaveBeenCalled();
  expect(input().value).toBe('保留的内容');
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'chat.mivoAction.promptSend' }).disabled).toBe(false);
});

it.each([
  ['button', 'the connection drops', new Error('offline')],
  ['form', 'the connection drops', new Error('offline')],
  ['button', 'the Host refuses to send', { ok: false }],
  ['form', 'the Host refuses to send', { ok: false }],
] as const)('reports a %s click that was not sent when %s', async (kind, _reason, result) => {
  const card = await renderCard(kind);
  await card.click();
  await card.reply(result);
  expect(card.error).toHaveBeenCalledExactlyOnceWith(NOT_SENT);
});

it('reports a click the Host started but could not hand to the plugin', async () => {
  const card = await renderCard('button');
  await card.click();
  await card.push(view('click-one', 'pending'));
  await card.push(null);
  await card.reply({ ok: false });
  expect(card.error).toHaveBeenCalledExactlyOnceWith(NOT_SENT);
});

it('reports a failed click when card state is not available', async () => {
  const card = await renderCard('button', { reports: false });
  await card.click();
  await card.reply({ ok: false });
  expect(card.error).toHaveBeenCalledExactlyOnceWith(NOT_SENT);
});

it('reports a failed click on a button without a pending label', async () => {
  const card = await renderCard('unlabeled');
  await card.click();
  await card.push(view('click-one', 'pending', ''));
  await card.push(null);
  await card.reply({ ok: false });
  expect(card.error).toHaveBeenCalledExactlyOnceWith(NOT_SENT);
});

it.each(['button', 'form'] as const)('reports a new %s failure while the previous rejection is still shown', async kind => {
  const card = await renderCard(kind);
  await card.click();
  await card.push(view('click-one', 'pending'));
  card.host(view('click-one', 'rejected'));
  await card.push(view('click-one', 'rejected'));
  await card.reply({ ok: false });
  expect(card.error).not.toHaveBeenCalled();
  await card.click();
  await card.reply({ ok: false });
  expect(screen.getByRole('status').textContent).toBe(noticeText.rejected);
  expect(card.error).toHaveBeenCalledExactlyOnceWith(NOT_SENT);
});

it('reports a new failure when the previous rejection came from the initial snapshot', async () => {
  const card = await renderCard('button', { initial: view('click-old', 'rejected') });
  expect(screen.getByRole('status').textContent).toBe(noticeText.rejected);
  await card.click();
  await card.reply({ ok: false });
  expect(card.error).toHaveBeenCalledExactlyOnceWith(NOT_SENT);
});

it('reports a new failure when the Host still holds a rejection this window never received', async () => {
  const card = await renderCard('button');
  card.host(view('click-old', 'rejected'));
  await card.click();
  await card.reply({ ok: false });
  await card.settle();
  expect(card.error).toHaveBeenCalledExactlyOnceWith(NOT_SENT);
});

it('does not take a rejection of another action for the failed click', async () => {
  const card = await renderCard('button');
  await card.click();
  const other = { ...view('click-other', 'rejected'), actionId: 'other' };
  card.host(other);
  await card.push(other);
  await card.reply({ ok: false });
  await card.settle();
  expect(card.error).toHaveBeenCalledExactlyOnceWith(NOT_SENT);
});

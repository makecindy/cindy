// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Message } from '@/lib/ccAgent.types';
import { listMessagesFor } from '@/lib/makerTransport';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SessionHistorySearch } from '../../SessionHistorySearch';
import { requestChatTaskFocus } from '@/features/right-sidebar/plugins/background-tasks/chatTaskFocusIntent';

vi.mock('@/features/right-sidebar/plugins/background-tasks/chatTaskFocusIntent', () => ({ requestChatTaskFocus: vi.fn() }));
vi.mock('@/lib/makerTransport', () => ({ listMessagesFor: vi.fn(), aroundMessagesFor: vi.fn(async () => []) }));
vi.mock('@/lib/makerChatStore', () => ({ mapServerMessages: (rows: Message[]) => [...rows].reverse() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));

const at = (y: number, m: number, d: number, h = 0, min = 0, s = 0, ms = 0) => new Date(y, m - 1, d, h, min, s, ms).getTime();
let nextId = 500;
function message(createdMs: number, role: Message['role'], content: string, sessionId = 's'): Message {
  const id = nextId--;
  return { id: String(id), clientId: 'client-' + id, sessionId, role, content, createdAt: new Date(createdMs).toISOString(), toolUseId: null, agentMeta: null };
}
const clock = (ms: number) => new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(ms));

function history(sessionId = 's') {
  nextId = 500;
  return [
    message(at(2026, 3, 11, 0, 0, 0, 0), 'assistant', 'next day needle', sessionId),
    message(at(2026, 3, 10, 23, 59, 59, 999), 'user', 'late needle', sessionId),
    message(at(2026, 3, 10, 12, 30), 'assistant', 'noon note', sessionId),
    message(at(2026, 3, 10, 0, 0, 0, 0), 'user', 'early needle', sessionId),
    message(at(2026, 3, 9, 23, 59, 59, 999), 'assistant', 'previous day needle', sessionId),
  ];
}
function serve(rows: Message[]) {
  vi.mocked(listMessagesFor).mockImplementation(async (_sid, opts) => {
    if (opts?.before) return [];
    return opts?.beforeTs == null ? rows : rows.filter(row => Date.parse(row.createdAt) < opts.beforeTs!);
  });
}
function open(props: Partial<Parameters<typeof SessionHistorySearch>[0]> = {}) {
  const view = render(<SessionHistorySearch sessionId="s" {...props} />);
  fireEvent(view.container.querySelector('[data-session-history-search]')!, new Event('open-session-history-search'));
  return view;
}
const fromInput = () => screen.getByLabelText('ccAgent.search.dateFrom') as HTMLInputElement;
const toInput = () => screen.getByLabelText('ccAgent.search.dateTo') as HTMLInputElement;
const setDates = (from: string, to: string) => {
  fireEvent.change(fromInput(), { target: { value: from } });
  fireEvent.change(toInput(), { target: { value: to } });
};
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(200); });
const previews = () => screen.queryAllByRole('button').map(button => button.textContent ?? '').filter(text => /needle|note/.test(text));

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(listMessagesFor).mockReset();
  vi.mocked(requestChatTaskFocus).mockReset();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('reads nothing while both the keyword and the dates are empty', async () => {
  serve(history());
  open();
  await settle();
  expect(fromInput().value).toBe('');
  expect(toInput().value).toBe('');
  expect(listMessagesFor).not.toHaveBeenCalled();
  expect(screen.queryByRole('status')).toBeNull();
});

it('lists every visible message of the chosen local day with its local date and time, and jumps to the original', async () => {
  const rows = history();
  serve(rows);
  open();
  setDates('2026-03-10', '2026-03-10');
  await settle();
  expect(vi.mocked(listMessagesFor).mock.calls[0]).toEqual(['s', { limit: 100, beforeTs: at(2026, 3, 11) }]);
  expect(previews()).toHaveLength(3);
  expect(previews().map(text => text.replace(/^.*?(late needle|noon note|early needle)$/, '$1'))).toEqual(['late needle', 'noon note', 'early needle']);
  expect(screen.queryByText(/next day needle|previous day needle/)).toBeNull();
  const noon = screen.getByRole('button', { name: /noon note/ });
  const time = noon.querySelector('time')!;
  expect(time.textContent).toBe(clock(at(2026, 3, 10, 12, 30)));
  expect(time.getAttribute('datetime')).toBe(new Date(at(2026, 3, 10, 12, 30)).toISOString());
  fireEvent.click(noon);
  expect(requestChatTaskFocus).toHaveBeenLastCalledWith('s', rows[2].clientId, 'history-search');
});

it('combines the keyword with the dates and supports a single open end', async () => {
  serve(history());
  open();
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'needle' } });
  setDates('2026-03-10', '2026-03-10');
  await settle();
  expect(previews().map(text => text.replace(/^.*?(late needle|early needle)$/, '$1'))).toEqual(['late needle', 'early needle']);

  setDates('2026-03-10', '');
  await settle();
  expect(previews()).toHaveLength(3);
  expect(vi.mocked(listMessagesFor).mock.calls.at(-1)).toEqual(['s', { limit: 100, before: undefined }]);

  setDates('', '2026-03-09');
  await settle();
  expect(previews()).toHaveLength(1);
  expect(previews()[0]).toContain('previous day needle');
});

it('clears both dates in one action, drops the date-only results and stops reading', async () => {
  serve(history());
  open();
  setDates('2026-03-10', '2026-03-10');
  await settle();
  expect(previews()).toHaveLength(3);
  const reads = vi.mocked(listMessagesFor).mock.calls.length;
  fireEvent.click(screen.getByRole('button', { name: 'ccAgent.search.clearDates' }));
  await settle();
  expect(fromInput().value).toBe('');
  expect(toInput().value).toBe('');
  expect(previews()).toHaveLength(0);
  expect(listMessagesFor).toHaveBeenCalledTimes(reads);
  expect(screen.queryByRole('button', { name: 'ccAgent.search.clearDates' })).toBeNull();
});

it('explains an inverted range and sends no request, with or without a keyword', async () => {
  serve(history());
  open();
  setDates('2026-03-11', '2026-03-10');
  await settle();
  expect(screen.getByRole('alert').textContent).toBe('ccAgent.search.dateRangeInvalid');
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'needle' } });
  await settle();
  expect(screen.getByRole('alert').textContent).toBe('ccAgent.search.dateRangeInvalid');
  expect(listMessagesFor).not.toHaveBeenCalled();
  expect(previews()).toHaveLength(0);

  setDates('2026-03-10', '2026-03-10');
  await settle();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(previews()).toHaveLength(2);
});

it('never shows messages older than the side-chat boundary even when the chosen day starts earlier', async () => {
  serve(history());
  open({ fromMsInclusive: at(2026, 3, 10, 12, 30) });
  setDates('2026-03-10', '2026-03-10');
  await settle();
  expect(previews().map(text => text.replace(/^.*?(late needle|noon note)$/, '$1'))).toEqual(['late needle', 'noon note']);
  expect(screen.queryByText(/early needle/)).toBeNull();
});

it('ignores a late reply from a superseded date query and from a closed panel', async () => {
  const first = Promise.withResolvers<Message[]>();
  const rows = history();
  vi.mocked(listMessagesFor).mockImplementationOnce(() => first.promise);
  open();
  setDates('2026-03-09', '2026-03-09');
  await settle();
  expect(listMessagesFor).toHaveBeenCalledTimes(1);

  vi.mocked(listMessagesFor).mockImplementation(async (_sid, opts) => (opts?.before ? [] : rows.filter(row => Date.parse(row.createdAt) < (opts?.beforeTs ?? Infinity))));
  setDates('2026-03-10', '2026-03-10');
  await settle();
  expect(previews()).toHaveLength(3);
  await act(async () => { first.resolve(rows); await vi.advanceTimersByTimeAsync(0); });
  expect(previews()).toHaveLength(3);
  expect(screen.queryByText(/previous day needle/)).toBeNull();

  const closing = Promise.withResolvers<Message[]>();
  vi.mocked(listMessagesFor).mockImplementation(() => closing.promise);
  setDates('2026-03-09', '2026-03-09');
  await settle();
  fireEvent.click(screen.getByRole('button', { name: 'findInPage.close' }));
  await act(async () => { closing.resolve(rows); await vi.advanceTimersByTimeAsync(0); });
  expect(screen.queryByRole('search')).toBeNull();
  expect(previews()).toHaveLength(0);
});

it('starts a different task with empty dates and drops the previous task late reply', async () => {
  const late = Promise.withResolvers<Message[]>();
  vi.mocked(listMessagesFor).mockImplementationOnce(() => late.promise);
  const view = render(<SessionHistorySearch key="a" sessionId="a" />);
  fireEvent(view.container.querySelector('[data-session-history-search]')!, new Event('open-session-history-search'));
  setDates('2026-03-10', '2026-03-10');
  await settle();
  expect(vi.mocked(listMessagesFor).mock.calls[0]![0]).toBe('a');

  view.rerender(<SessionHistorySearch key="b" sessionId="b" />);
  fireEvent(view.container.querySelector('[data-session-history-search]')!, new Event('open-session-history-search'));
  expect(fromInput().value).toBe('');
  expect(toInput().value).toBe('');
  await act(async () => { late.resolve(history('a')); await vi.advanceTimersByTimeAsync(200); });
  expect(previews()).toHaveLength(0);
  expect(listMessagesFor).toHaveBeenCalledTimes(1);
});

it('ships the date filter copy in every locale', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const { join } = await import('node:path');
  const root = join(process.cwd(), 'src/renderer/i18n/locales');
  const locales = readdirSync(root).filter(name => !name.startsWith('.')).sort();
  expect(locales).toHaveLength(13);
  for (const locale of locales) {
    const search = (JSON.parse(readFileSync(join(root, locale, 'common.json'), 'utf8')) as {
      ccAgent: { search: Record<string, unknown> };
    }).ccAgent.search;
    const copy = ['dateFrom', 'dateTo', 'clearDates', 'dateRangeInvalid'].map(key => search[key]);
    expect(copy.every(text => typeof text === 'string' && text.trim().length > 0), locale).toBe(true);
    expect(new Set(copy).size, locale).toBe(4);
  }
});

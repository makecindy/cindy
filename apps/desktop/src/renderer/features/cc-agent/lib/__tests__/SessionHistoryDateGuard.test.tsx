// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { Message } from '@/lib/ccAgent.types';
import type { PendingPermission } from '@/lib/makerChatStore';
import { listMessagesFor } from '@/lib/makerTransport';
import { PermissionPrompt } from '@/components/new-chat/PermissionPrompt';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SessionHistorySearch } from '../../SessionHistorySearch';
import { resolveSessionHistoryDateRange } from '../sessionHistoryDateRange';

vi.mock('@/lib/makerTransport', () => ({ listMessagesFor: vi.fn(), aroundMessagesFor: vi.fn(async () => []) }));
vi.mock('@/lib/makerChatStore', () => ({ mapServerMessages: (rows: Message[]) => [...rows].reverse() }));
vi.mock('react-i18next', () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t, i18n: { language: 'en' } }) };
});

const midnight = (y: number, m: number, d: number) => new Date(y, m - 1, d).getTime();
const rows: Message[] = [10, 9, 8].map((day) => ({
  id: String(day), clientId: `client-${day}`, sessionId: 's', role: 'user', content: `note ${day}`,
  createdAt: new Date(2026, 2, day, 12).toISOString(), toolUseId: null, agentMeta: null,
}));
const reads = vi.mocked(listMessagesFor);
const from = () => screen.getByLabelText<HTMLInputElement>('ccAgent.search.dateFrom');
const to = () => screen.getByLabelText<HTMLInputElement>('ccAgent.search.dateTo');
const keyword = () => screen.getByPlaceholderText<HTMLInputElement>('findInPage.placeholder');
const clearDates = () => screen.getByRole('button', { name: 'ccAgent.search.clearDates' });
const alertText = () => screen.queryByRole('alert')?.textContent ?? null;
const noteCount = () => screen.queryAllByRole('button', { name: /note \d/ }).length;
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const press = (key: string) => fireEvent.keyDown(document.activeElement ?? document.body, { key });
const put = (input: HTMLInputElement, value: string) => fireEvent.change(input, { target: { value } });

function typed(input: HTMLInputElement, value: string, badInput = false) {
  act(() => input.focus());
  fireEvent.keyDown(input, { key: '0' });
  Object.defineProperty(input, 'validity', { configurable: true, value: { badInput } });
  if (input.value !== value) put(input, value);
  fireEvent.keyUp(input, { key: '0' });
}

function open(floor?: number) {
  const onRespond = vi.fn();
  const permission = { requestId: 'r', toolName: 'Bash', input: { command: 'echo synthetic' } } as PendingPermission;
  const view = render(<>
    <SessionHistorySearch sessionId="s" fromMsInclusive={floor} />
    <PermissionPrompt permission={permission} onRespond={onRespond} />
  </>);
  fireEvent(view.container.querySelector('[data-session-history-search]')!, new Event('open-session-history-search'));
  return onRespond;
}

beforeEach(() => {
  vi.useFakeTimers();
  reads.mockReset();
  reads.mockImplementation(async (_session, options) => options?.before ? []
    : rows.filter((row) => Date.parse(row.createdAt) < (options?.beforeTs ?? Infinity)));
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

it.each(['Enter', 'Escape', '1'])('keeps %s away from the permission card after the dates are cleared', async (key) => {
  const onRespond = open();
  put(from(), '2026-03-10');
  await pass(200);
  act(() => clearDates().focus());
  fireEvent.click(clearDates());
  expect(document.activeElement).toBe(from());
  press(key);
  expect(onRespond).not.toHaveBeenCalled();
  expect(screen.queryByRole('search') === null).toBe(key === 'Escape');
});

it.each(['Enter', 'Escape'])('keeps %s away from the permission card after the keyword is cleared', async (key) => {
  const onRespond = open();
  put(keyword(), 'note');
  await pass(200);
  fireEvent.click(screen.getByRole('button', { name: 'commonUi.clearSearch' }));
  expect(document.activeElement).toBe(keyword());
  press(key);
  expect(onRespond).not.toHaveBeenCalled();
});

it.each(['0002-03-10', '0020-03-10', '0202-03-10', '1969-12-31', '6031-02-02', '10000-01-01', '60310-02-02'])(
  'never reads history for the implausible date %s', async (value) => {
    expect(resolveSessionHistoryDateRange({ from: value, to: '' })).toEqual({ kind: 'incomplete' });
    expect(resolveSessionHistoryDateRange({ from: '', to: value, floorMs: 5 })).toEqual({ kind: 'incomplete' });
    open();
    put(keyword(), 'note');
    put(from(), value);
    await pass(5_000);
    expect(reads).not.toHaveBeenCalled();
    expect(alertText()).toBe('ccAgent.search.dateIncomplete');
    put(from(), '');
    put(to(), value);
    await pass(5_000);
    expect(reads).not.toHaveBeenCalled();
  },
);

it('accepts the first and last plausible days', () => {
  const year = new Date().getFullYear() + 1;
  expect(resolveSessionHistoryDateRange({ from: '1970-01-01', to: `${year}-12-31` })).toEqual({
    kind: 'range', fromMsInclusive: midnight(1970, 1, 1), toMsExclusive: midnight(year + 1, 1, 1),
  });
  expect(resolveSessionHistoryDateRange({ from: '', to: `${year + 1}-01-01` })).toEqual({ kind: 'incomplete' });
});

it('keeps results steady while the year is typed and reads once for the finished date', async () => {
  open();
  put(from(), '2026-03-08');
  await pass(200);
  expect(noteCount()).toBe(3);
  expect(reads).toHaveBeenCalledTimes(1);
  for (const value of ['0002-03-09', '0020-03-09', '0202-03-09']) {
    typed(to(), value);
    await pass(600);
    expect([value, alertText(), noteCount(), reads.mock.calls.length]).toEqual([value, null, 3, 1]);
  }
  typed(to(), '2026-03-09');
  await pass(200);
  expect(alertText()).toBeNull();
  expect(noteCount()).toBe(2);
  expect(reads).toHaveBeenCalledTimes(2);
  expect(reads.mock.lastCall).toEqual(['s', { limit: 100, beforeTs: midnight(2026, 3, 10) }]);
});

it('does not flash an inverted range between two typed day digits but explains it once typing stops', async () => {
  open();
  put(from(), '2026-03-08');
  await pass(200);
  typed(to(), '2026-03-01');
  await pass(400);
  expect([alertText(), noteCount()]).toEqual([null, 3]);
  await pass(1_000);
  expect([alertText(), noteCount()]).toEqual(['ccAgent.search.dateRangeInvalid', 0]);
  fireEvent.keyDown(to(), { key: '0' });
  expect(alertText()).toBe('ccAgent.search.dateRangeInvalid');
  typed(to(), '2026-03-10');
  expect(alertText()).toBeNull();
});

it('treats a half-filled date as unfinished instead of empty, explains it on leaving, and can clear it', async () => {
  open();
  put(keyword(), 'note');
  put(from(), '2026-03-09');
  await pass(200);
  expect(noteCount()).toBe(2);
  typed(from(), '', true);
  await pass(400);
  expect([alertText(), reads.mock.calls.length]).toEqual([null, 1]);
  act(() => keyword().focus());
  expect(alertText()).toBe('ccAgent.search.dateIncomplete');
  put(keyword(), 'note 1');
  await pass(5_000);
  expect(noteCount()).toBe(0);
  expect(reads).toHaveBeenCalledTimes(1);
  const reset = vi.spyOn(from(), 'value', 'set');
  Object.defineProperty(from(), 'validity', { configurable: true, value: { badInput: false } });
  fireEvent.click(clearDates());
  expect(reset).toHaveBeenCalledWith('');
  expect(alertText()).toBeNull();
  await pass(200);
  expect(noteCount()).toBe(1);
});

it('ties each message to the dates it is about', () => {
  open();
  expect(from().getAttribute('aria-describedby')).toBeNull();
  put(from(), '0202-03-10');
  const message = screen.getByRole('alert');
  expect(message.id).not.toBe('');
  expect([from(), to()].map((input) => [input.getAttribute('aria-invalid'), input.getAttribute('aria-describedby')]))
    .toEqual([['true', message.id], [null, null]]);
  put(from(), '2026-03-11');
  put(to(), '2026-03-10');
  expect([from(), to()].map((input) => [input.getAttribute('aria-invalid'), input.getAttribute('aria-describedby')]))
    .toEqual([['true', message.id], ['true', message.id]]);
});

it('keeps the side-chat floor once an unfinished date is completed', async () => {
  open(new Date(2026, 2, 9, 0).getTime());
  put(to(), '0202-03-10');
  await pass(5_000);
  expect(reads).not.toHaveBeenCalled();
  put(to(), '2026-03-10');
  await pass(200);
  expect(noteCount()).toBe(2);
});

it('ships distinct unfinished-date copy in every locale', async () => {
  type Catalog = { default: { ccAgent: { search: Record<string, string> } } };
  const catalogs: Record<string, () => Promise<Catalog>> = import.meta.glob('../../../../i18n/locales/*/common.json');
  expect(Object.keys(catalogs)).toHaveLength(13);
  for (const [file, load] of Object.entries(catalogs)) {
    const { dateIncomplete, dateRangeInvalid } = (await load()).default.ccAgent.search;
    expect(dateIncomplete?.trim(), file).toBeTruthy();
    expect(dateIncomplete, file).not.toBe(dateRangeInvalid);
  }
});

it('respects a newly received side-chat start while a partial date is still being typed', async () => {
  const view = render(<SessionHistorySearch sessionId="s" />);
  fireEvent(view.container.querySelector('[data-session-history-search]')!, new Event('open-session-history-search'));
  put(from(), '2026-03-08');
  await pass(200);
  expect(noteCount()).toBe(3);
  typed(to(), '0202-03-10');
  view.rerender(<SessionHistorySearch sessionId="s" fromMsInclusive={midnight(2026, 3, 10)} />);
  await pass(220);
  expect(screen.queryByRole('button', { name: /note 8/ })).toBeNull();
  expect(screen.queryByRole('button', { name: /note 9/ })).toBeNull();
  expect(alertText()).toBeNull();
  typed(to(), '2026-03-10');
  await pass(200);
  expect(noteCount()).toBe(1);
  expect(screen.getByRole('button', { name: /note 10/ })).toBeTruthy();
});

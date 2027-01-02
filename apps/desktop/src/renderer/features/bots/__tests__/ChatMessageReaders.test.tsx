// @vitest-environment jsdom
import { cleanup, fireEvent, render as renderUI, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { Tooltip } from '@/components/ui/tooltip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatReadReceipt } from '../ChatMessageReaders';
import type { BotGroupMemberView, BotGroupMessageReaders } from '../../../../shared/botGroupChat';

const mocks = vi.hoisted(() => ({ readers: vi.fn(), react: vi.fn(), reactors: vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en' },
  t: (key: string, o?: Record<string, unknown>) => `${key.replace('bots.groupChat.server.', '')}${o ? `:${JSON.stringify(o)}` : ''}` }) }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/contexts/dataOwnerGeneration', () => ({ getDataOwnerGeneration: () => 1, isDataOwnerGenerationCurrent: () => true }));

const render = (ui: ReactNode) => renderUI(<Tooltip.Provider>{ui}</Tooltip.Provider>);
const member = (actorId: string, name: string) => ({ actorId, botId: actorId, name, avatar: '', avatarUrl: null, avatarColor: 'violet', status: 'active' }) as BotGroupMemberView;
const members = [member('a', 'Ada'), member('b', 'Bo'), member('c', 'Cy'), member('d', 'Di')];
const list = (readers: string[], others = 0): BotGroupMessageReaders => ({ messageId: 'm1', eligibleCount: readers.length + others, readCount: readers.length, listed: true,
  readers: readers.map((actorId, index) => ({ actorId, name: actorId.toUpperCase(), readAt: 1_700_000_000_000 + index * 60_000, formerMember: false })) });


const mount = (props: { read?: boolean; interactive?: boolean } = {}) => render(
  <div className="relative">
    <ChatReadReceipt groupId="room" messageId="m1" read={props.read ?? true} members={members} interactive={props.interactive ?? true} />
  </div>);
const check = () => screen.getByTestId('read-receipt');

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: { chatServer: mocks } } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('the read check', () => {
  it('is only a mark while messages are picked for sharing or the group cannot list readers, and never asks', () => {
    mount({ read: false, interactive: false });
    expect(check().tagName).toBe('SPAN');
    expect(check().getAttribute('aria-label')).toBe('readStatusSent');
    cleanup();
    mount({ read: true, interactive: false });
    expect(check().getAttribute('aria-label')).toBe('readStatusRead');
    expect(check().hasAttribute('data-share-exclude')).toBe(true);
    fireEvent.click(check());
    expect(mocks.readers).not.toHaveBeenCalled();
  });

  it('is a labelled button that reads the list only when opened, then shows readers, then who has not', async () => {
    mocks.readers.mockResolvedValue({ ok: true, readers: list(['a', 'b', 'c', 'd'], 1) });
    mount();
    expect(check().tagName).toBe('BUTTON');
    expect(check().getAttribute('aria-label')).toBe('readersView');
    expect(check().hasAttribute('data-share-exclude')).toBe(true);
    expect(mocks.readers).not.toHaveBeenCalled();
    fireEvent.click(check());
    expect(await screen.findByText('Ada')).toBeTruthy();
    expect(mocks.readers).toHaveBeenCalledOnce();
    expect(mocks.readers).toHaveBeenCalledWith({ groupId: 'room', messageId: 'm1' });
    const popover = screen.getByRole('dialog');
    expect(['Ada', 'Bo', 'Cy', 'Di'].every(name => within(popover).queryByText(name))).toBe(true);
    expect(within(popover).getByText('readersHeading')).toBeTruthy();
    expect(within(popover).queryByText(/readersUnreadHeading/)).toBeNull();
    expect(within(popover).getAllByRole('listitem')).toHaveLength(4);
    expect(popover.querySelector('time')).toBeNull();
    expect(within(popover).getAllByRole('listitem').slice(0, 4).map(item => item.querySelector('span.truncate')?.textContent)).toEqual(['Ada', 'Bo', 'Cy', 'Di']);
    expect(check().getAttribute('aria-label')).toContain('readersCount');
  });

  it('reads the list again when the message gets read while it is open, and forgets it when closed', async () => {
    mocks.readers.mockResolvedValueOnce({ ok: true, readers: list([], 1) });
    const view = mount({ read: false });
    fireEvent.click(check());
    expect(await screen.findByText('readersNone')).toBeTruthy();
    mocks.readers.mockResolvedValueOnce({ ok: true, readers: list(['a'], 0) });
    view.rerender(<Tooltip.Provider><div className="relative"><ChatReadReceipt groupId="room" messageId="m1" read members={members} interactive /></div></Tooltip.Provider>);
    expect(await screen.findByText('Ada')).toBeTruthy();
    expect(mocks.readers).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(check().getAttribute('aria-label')).toContain('readersCount');
    view.rerender(<Tooltip.Provider><div className="relative"><ChatReadReceipt groupId="room" messageId="m1" read={false} members={members} interactive /></div></Tooltip.Provider>);
    await waitFor(() => expect(check().getAttribute('aria-label')).toBe('readersView'));
  });

  it('resets or reloads readers when the target messageId changes', async () => {
    mocks.readers.mockResolvedValueOnce({ ok: true, readers: list(['a'], 0) });
    const view = mount({ read: true });
    fireEvent.click(check());
    expect(await screen.findByText('Ada')).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    view.rerender(<Tooltip.Provider><div className="relative"><ChatReadReceipt groupId="room" messageId="m2" read members={members} interactive /></div></Tooltip.Provider>);
    await waitFor(() => expect(check().getAttribute('aria-label')).toBe('readersView'));
    mocks.readers.mockResolvedValueOnce({ ok: true, readers: { ...list(['b'], 0), messageId: 'm2' } });
    fireEvent.click(check());
    expect(await screen.findByText('Bo')).toBeTruthy();
    expect(mocks.readers).toHaveBeenLastCalledWith({ groupId: 'room', messageId: 'm2' });
    mocks.readers.mockResolvedValueOnce({ ok: true, readers: { ...list(['c'], 0), messageId: 'm3' } });
    view.rerender(<Tooltip.Provider><div className="relative"><ChatReadReceipt groupId="room" messageId="m3" read members={members} interactive /></div></Tooltip.Provider>);
    expect(await screen.findByText('Cy')).toBeTruthy();
    expect(mocks.readers).toHaveBeenLastCalledWith({ groupId: 'room', messageId: 'm3' });
  });

  it('closes with Esc and gives focus back to the check', async () => {
    mocks.readers.mockResolvedValue({ ok: true, readers: list(['a']) });
    mount();
    check().focus();
    fireEvent.click(check());
    await screen.findByRole('dialog');
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(check());
  });

  it('opens from a single check too: nobody has read it, and no one is listed', async () => {
    mocks.readers.mockResolvedValue({ ok: true, readers: list([], 2) });
    mount({ read: false });
    fireEvent.click(check());
    const popover = await screen.findByRole('dialog');
    expect(await within(popover).findByText('readersNone')).toBeTruthy();
    expect(within(popover).queryAllByRole('listitem')).toHaveLength(0);
    expect(check().getAttribute('aria-label')).toBe('readersNone');
  });

  it('falls back to a plain mark when the server says only the author may read the list', async () => {
    mocks.readers.mockResolvedValueOnce({ ok: false, errorCode: 'MESSAGE_AUTHOR_REQUIRED' });
    mount();
    fireEvent.click(check());
    await waitFor(() => expect(check().tagName).toBe('SPAN'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(check().hasAttribute('data-share-exclude')).toBe(true);
  });

  it('gives how many have read, and no names, in a group the server does not list', async () => {
    mocks.readers.mockResolvedValue({ ok: true, readers: { messageId: 'm1', eligibleCount: 180, readCount: 37, listed: false, readers: [] } });
    mount();
    fireEvent.click(check());
    const popover = await screen.findByRole('dialog');
    expect(await within(popover).findByText(/readersOfTotal.*"read":37.*"total":180/)).toBeTruthy();
    expect(within(popover).getByText('readersTooLarge')).toBeTruthy();
    expect(within(popover).queryAllByRole('listitem')).toHaveLength(0);
    expect(check().getAttribute('aria-label')).toMatch(/readersOfTotal.*"read":37.*"total":180/);
  });

  it('shows relevant read and unread members in a large group when provided, and omits empty sections', async () => {
    mocks.readers.mockResolvedValueOnce({
      ok: true,
      readers: {
        messageId: 'm1',
        eligibleCount: 180,
        readCount: 37,
        listed: false,
        readers: [],
        relevant: {
          readers: [{ actorId: 'a', name: 'Ada', readAt: 1_700_000_000_000, formerMember: false }],
          unread: [{ actorId: 'b', name: 'Bo', readAt: null, formerMember: false }],
        },
      },
    });
    mount();
    fireEvent.click(check());
    const mixed = await screen.findByRole('dialog');
    expect(await within(mixed).findByText(/readersOfTotal.*"read":37.*"total":180/)).toBeTruthy();
    expect(within(mixed).getByText('readersRelevantNote')).toBeTruthy();
    expect(within(mixed).getByText('readersHeading')).toBeTruthy();
    expect(within(mixed).getByText('readersUnreadHeading')).toBeTruthy();
    expect(within(mixed).getAllByRole('listitem').map(item => item.querySelector('span.truncate')?.textContent)).toEqual(['Ada', 'Bo']);
    expect(within(mixed).queryByText('readersTooLarge')).toBeNull();
    cleanup();

    mocks.readers.mockResolvedValueOnce({
      ok: true,
      readers: {
        messageId: 'm1',
        eligibleCount: 180,
        readCount: 12,
        listed: false,
        readers: [],
        relevant: {
          readers: [],
          unread: [{ actorId: 'b', name: 'Bo', readAt: null, formerMember: false }],
        },
      },
    });
    mount();
    fireEvent.click(check());
    const unreadOnly = await screen.findByRole('dialog');
    expect(await within(unreadOnly).findByText('readersUnreadHeading')).toBeTruthy();
    expect(within(unreadOnly).queryByText('readersHeading')).toBeNull();
    expect(within(unreadOnly).getAllByRole('listitem')).toHaveLength(1);
    cleanup();

    mocks.readers.mockResolvedValueOnce({
      ok: true,
      readers: {
        messageId: 'm1',
        eligibleCount: 180,
        readCount: 5,
        listed: false,
        readers: [],
        relevant: { readers: [], unread: [] },
      },
    });
    mount();
    fireEvent.click(check());
    const emptyRelevant = await screen.findByRole('dialog');
    expect(await within(emptyRelevant).findByText('readersRelevantNote')).toBeTruthy();
    expect(within(emptyRelevant).queryByText('readersHeading')).toBeNull();
    expect(within(emptyRelevant).queryByText('readersUnreadHeading')).toBeNull();
    expect(within(emptyRelevant).queryAllByRole('listitem')).toHaveLength(0);
  });

  it('uses server formerMember status rather than mislabelling synced or unlisted active members as former', async () => {
    mocks.readers.mockResolvedValueOnce({
      ok: true,
      readers: {
        messageId: 'm1',
        eligibleCount: 2000,
        readCount: 120,
        listed: false,
        readers: [],
        relevant: {
          readers: [{ actorId: 'newly-joined', name: 'Nora', readAt: 1_700_000_000_000, formerMember: false }],
          unread: [{ actorId: 'departed', name: 'Owen', readAt: null, formerMember: true }],
        },
      },
    });
    mount();
    fireEvent.click(check());
    const popover = await screen.findByRole('dialog');
    expect(await within(popover).findByText('Nora')).toBeTruthy();
    expect(within(popover).queryByText(/reactorFormer.*Nora/)).toBeNull();
    expect(within(popover).getByText(/reactorFormer.*Owen/)).toBeTruthy();
  });

  it('says so when the list cannot be read or the group is too large', async () => {
    mocks.readers.mockResolvedValueOnce({ ok: false, errorCode: 'REQUEST_FAILED' });
    mount();
    fireEvent.click(check());
    expect(await screen.findByText('readersFailed')).toBeTruthy();
    cleanup();
    mocks.readers.mockResolvedValueOnce({ ok: false, errorCode: 'GROUP_TOO_LARGE' });
    mount();
    fireEvent.click(check());
    expect(await screen.findByText('readersTooLarge')).toBeTruthy();
  });
});

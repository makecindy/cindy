// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { ChatGroupJoinRequestsView } from '../ChatGroupJoinRequestsView';

const mocks = vi.hoisted(() => ({ manage: vi.fn(), success: vi.fn(), info: vi.fn(), refreshBotGroups: vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
vi.mock('../botGroupStore', () => ({ refreshBotGroups: mocks.refreshBotGroups }));
vi.mock('@/lib/toast', () => ({ toast: { success: mocks.success, info: mocks.info } }));

const k = (name: string) => `bots.groupChat.server.settings.${name}`;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.manage.mockReset();
  setDataOwnerGeneration('account', 1);
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { maker: { chatServer: { manage: mocks.manage } } },
  });
});

afterEach(() => { cleanup(); });

describe('ChatGroupJoinRequestsView', () => {
  it('loads pending requests, approves a request, and declines with ban', async () => {
    mocks.manage
      .mockResolvedValueOnce({
        ok: true,
        joinRequests: {
          requests: [
            {
              id: 'req-1',
              groupId: 'room-1',
              status: 'pending',
              actorId: 'actor-1',
              displayName: 'Alex External',
              external: true,
              sourceKind: 'invite_link',
              inviterName: 'Dana',
              note: 'Working on Q4 launch',
              createdAt: '2026-12-16T09:00:00.000Z',
            },
            {
              id: 'req-2',
              groupId: 'room-1',
              status: 'pending',
              actorId: 'actor-2',
              displayName: 'Spam Account',
              external: true,
              sourceKind: 'public_address',
              createdAt: '2026-12-16T09:05:00.000Z',
            },
          ],
          hasMore: false,
          nextBefore: null,
        },
      })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true });

    render(<ChatGroupJoinRequestsView groupId="room-1" />);
    await screen.findByTestId('join-request-req-1');
    expect(screen.getByText('Working on Q4 launch')).toBeTruthy();

    const approveButtons = screen.getAllByRole('button', { name: k('joinRequestApprove') });
    await act(async () => fireEvent.click(approveButtons[0]));
    expect(mocks.manage).toHaveBeenCalledWith({
      groupId: 'room-1',
      action: { type: 'decideJoinRequest', requestId: 'req-1', decision: 'approve' },
    });
    expect(screen.queryByTestId('join-request-req-1')).toBeNull();

    const banButton = screen.getByRole('button', { name: k('joinRequestRejectAndBan') });
    await act(async () => fireEvent.click(banButton));
    expect(mocks.manage).toHaveBeenCalledWith({
      groupId: 'room-1',
      action: { type: 'decideJoinRequest', requestId: 'req-2', decision: 'reject_and_ban' },
    });
    expect(screen.getByText(k('joinRequestsEmpty'))).toBeTruthy();
  });

  it('removes already decided requests cleanly on concurrent admin conflict', async () => {
    mocks.manage
      .mockResolvedValueOnce({
        ok: true,
        joinRequests: {
          requests: [{
            id: 'req-9',
            groupId: 'room-1',
            status: 'pending',
            actorId: 'actor-9',
            displayName: 'Taylor',
            sourceKind: 'invite_link',
            createdAt: '2026-12-16T09:00:00.000Z',
          }],
          hasMore: false,
          nextBefore: null,
        },
      })
      .mockResolvedValueOnce({ ok: false, errorCode: 'JOIN_REQUEST_ALREADY_DECIDED' });

    render(<ChatGroupJoinRequestsView groupId="room-1" />);
    await screen.findByTestId('join-request-req-9');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: k('joinRequestApprove') })));
    expect(mocks.info).toHaveBeenCalledWith('bots.groupChat.server.joinRequestAlreadyDecided');
    expect(screen.queryByTestId('join-request-req-9')).toBeNull();
  });

  const pending = {
    id: 'req-1', groupId: 'room-1', status: 'pending', actorId: 'actor-1', displayName: 'Alex',
    sourceKind: 'invite_link', createdAt: '2026-12-16T09:00:00.000Z',
  };
  const listed = (requests: unknown[]) => ({ ok: true, joinRequests: { requests, hasMore: false, nextBefore: null } });

  it.each([
    ['a refused read', () => Promise.resolve({ ok: false, errorCode: 'FORBIDDEN' })],
    ['a rejected call', () => Promise.reject(new Error('offline'))],
  ])('offers a retry instead of the empty state after %s', async (_name, fail) => {
    mocks.manage.mockImplementationOnce(fail).mockImplementationOnce(fail).mockResolvedValueOnce(listed([pending]));
    render(<ChatGroupJoinRequestsView groupId="room-1" />);
    await screen.findByRole('alert');
    expect(screen.queryByText(k('joinRequestsEmpty'))).toBeNull();

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'commonUi.retry' })));
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.queryByText(k('joinRequestsEmpty'))).toBeNull();

    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'commonUi.retry' })));
    expect(mocks.manage).toHaveBeenCalledTimes(3);
    expect(screen.getByTestId('join-request-req-1')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: 'commonUi.retry' })).toBeNull();
  });

  it('keeps the empty state for a successful empty response', async () => {
    mocks.manage.mockResolvedValueOnce(listed([]));
    render(<ChatGroupJoinRequestsView groupId="room-1" />);
    expect(await screen.findByText(k('joinRequestsEmpty'))).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: 'commonUi.retry' })).toBeNull();
  });

  it('keeps the list without a reload action when a decision fails', async () => {
    mocks.manage.mockResolvedValueOnce(listed([pending])).mockResolvedValueOnce({ ok: false, errorCode: 'REQUEST_FAILED' });
    render(<ChatGroupJoinRequestsView groupId="room-1" />);
    await screen.findByTestId('join-request-req-1');
    await act(async () => fireEvent.click(screen.getByRole('button', { name: k('joinRequestApprove') })));
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.getByTestId('join-request-req-1')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'commonUi.retry' })).toBeNull();
  });
});

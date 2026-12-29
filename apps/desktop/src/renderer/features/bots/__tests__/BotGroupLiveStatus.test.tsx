// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { BotGroupMemberView } from '../../../../shared/botGroupChat';
import { BotGroupProgressStrip, BotGroupSpeakingLine, type BotGroupLiveSpeaker } from '../BotGroupLiveStatus';

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  local: null as null | Record<string, unknown>,
  t: (key: string, options?: Record<string, unknown>) => {
    const values = options ? Object.entries(options).filter(([, value]) => value !== undefined && value !== '').map(([, value]) => String(value)) : [];
    return values.length ? `${key}:${values.join('|')}` : key;
  },
}));

vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: mocks.t, i18n: { language: 'en-US', resolvedLanguage: 'en' } }),
}));
vi.mock('react-router-dom', async (original) => ({
  ...(await original<typeof import('react-router-dom')>()),
  useNavigate: () => mocks.navigate,
}));
vi.mock('@/state/agentIslandActivity', async (original) => ({
  ...(await original<typeof import('@/state/agentIslandActivity')>()),
  useAgentIslandActivity: (sessionId: string) => sessionId ? mocks.local : null,
}));
vi.mock('@/features/device-link/remoteSessionActivityStore', async (original) => ({
  ...(await original<typeof import('@/features/device-link/remoteSessionActivityStore')>()),
  useRemoteSessionActivity: () => null,
}));
vi.mock('../BotGroupPendingInteraction', () => ({ BotGroupPendingInteraction: () => null }));
vi.mock('../BotGroupLivePreview', () => ({ BotGroupProcessNotes: () => null, BotGroupRemoteProcessNotes: () => null }));

afterEach(() => {
  cleanup();
  mocks.local = null;
  mocks.navigate.mockReset();
});

const member: BotGroupMemberView = { botId: 'cindy', name: 'Cindy', avatar: null, avatarColor: null, assistant: true, status: 'active' } as unknown as BotGroupMemberView;

function speaker(overrides: Partial<BotGroupLiveSpeaker> & { requesterName?: string } = {}): BotGroupLiveSpeaker {
  return { member, displayName: 'Cindy', sessionId: null, activity: 'reply', executionId: 'work-1', isSelfRequested: true,
    executionStatus: 'running', ...overrides } as BotGroupLiveSpeaker;
}

function renderStrip(lead: BotGroupLiveSpeaker, props: Partial<Parameters<typeof BotGroupProgressStrip>[0]> = {}) {
  render(<BotGroupProgressStrip step={null} speakers={[lead]} onStop={props.onStop ?? vi.fn()} stopping={false} {...props} />);
  return screen.getByTestId('bot-group-work');
}

function header(work: HTMLElement) {
  return within(work).getByTestId('bot-group-work-header');
}

function subtitle(work: HTMLElement) {
  return within(work).getByTestId('bot-group-work-subtitle');
}

describe('desktop group assistant work row', () => {
  it('puts the bare nickname beside the avatar and the requester under it without a separator', () => {
    const work = renderStrip(speaker({ requesterName: 'Ann', executionStatus: 'queued' }));
    const name = within(header(work)).getByText('Cindy');
    expect(name.textContent).toBe('Cindy');
    expect(work.firstElementChild!.nextElementSibling!.firstElementChild).toBe(header(work));
    expect(subtitle(work).textContent).toContain('bots.groupChat.progress.replyTo:Ann');
    expect(subtitle(work).textContent).toContain('bots.groupChat.progress.queued');
    expect(header(work).compareDocumentPosition(subtitle(work)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(work.textContent).not.toContain('actingFor');
    expect(work.textContent).not.toContain('·');
  });

  it('says it is replying to the requester instead of repeating a separate processing label', () => {
    const work = renderStrip(speaker({ requesterName: 'Ann' }));
    expect(subtitle(work).textContent).toContain('bots.groupChat.progress.replyingTo:Ann');
    expect(work.textContent).not.toContain('chat.teammateProcess.processing');
    expect(work.textContent).not.toContain('bots.groupChat.progress.replyTo:');
  });

  it.each([
    ['queued', { executionStatus: 'queued' as const }, 'bots.groupChat.progress.queued'],
    ['needs input', { executionStatus: 'needs_input' as const }, 'bots.groupChat.waitingConfirm'],
    ['stopping', { stopping: true }, 'bots.groupChat.progress.stopping'],
  ])('keeps the real %s state next to the requester', (_label, overrides, status) => {
    const work = renderStrip(speaker({ requesterName: 'Ann', ...overrides }));
    expect(subtitle(work).textContent).toContain('bots.groupChat.progress.replyTo:Ann');
    expect(subtitle(work).textContent).toContain(status);
    expect(work.textContent).not.toContain('bots.groupChat.progress.replyingTo');
  });

  it('keeps the elapsed time next to the requester', () => {
    const work = renderStrip(speaker({ requesterName: 'Ann', executionId: undefined, startedAt: Date.now() - 12_000 }));
    expect(subtitle(work).textContent).toContain('bots.groupChat.progress.replyTo:Ann');
    expect(subtitle(work).textContent).toContain('chat.teammateProcess.elapsed:');
  });

  it('shows only the real state when nobody requested the work', () => {
    const work = renderStrip(speaker());
    expect(within(header(work)).getByText('Cindy')).toBeTruthy();
    expect(subtitle(work).textContent).toContain('chat.teammateProcess.processing');
    expect(work.textContent).not.toContain('bots.groupChat.progress.replyTo');
    expect(work.textContent).not.toContain('bots.groupChat.progress.replyingTo');
  });

  it('places the stop button at the end of the nickname row and keeps view process below', () => {
    const onStop = vi.fn();
    const work = renderStrip(speaker({ requesterName: 'Ann', sessionId: 'lane' }), { onStop });
    const stop = within(work).getByRole('button', { name: 'bots.groupChat.progress.stop' });
    const row = header(work);
    expect(row.contains(stop)).toBe(true);
    expect(row.lastElementChild!.contains(stop)).toBe(true);
    expect(within(row).getByText('Cindy').compareDocumentPosition(stop) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const view = within(work).getByRole('button', { name: 'bots.groupChat.progress.viewProcess' });
    expect(row.contains(view)).toBe(false);
    fireEvent.click(stop);
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it('keeps the stop permission and pending state', () => {
    const hidden = renderStrip(speaker({ requesterName: 'Ann' }), { canStop: false });
    expect(within(hidden).queryByRole('button', { name: 'bots.groupChat.progress.stop' })).toBeNull();
    cleanup();
    const foreign = renderStrip(speaker({ requesterName: 'Ann', isSelfRequested: false, sessionId: 'lane' }), { showStop: false });
    expect(within(foreign).queryByRole('button', { name: 'bots.groupChat.progress.stop' })).toBeNull();
    expect(within(foreign).queryByRole('button', { name: 'bots.groupChat.progress.viewProcess' })).toBeNull();
    cleanup();
    const pending = renderStrip(speaker({ requesterName: 'Ann' }), { stopPending: true });
    expect(within(header(pending)).getByRole('button', { name: 'bots.groupChat.progress.stop' }).hasAttribute('disabled')).toBe(true);
  });

  it('mentions the member from both the avatar and the nickname with the bare name', () => {
    const onMentionMember = vi.fn();
    const work = renderStrip(speaker({ requesterName: 'Ann' }), { onMentionMember, assistantEnabled: true });
    const actions = within(work).getAllByRole('button', { name: 'bots.groupChat.mention.memberAction:Cindy' });
    expect(actions).toHaveLength(2);
    expect(header(work).contains(actions[1]!)).toBe(true);
    actions.forEach(action => fireEvent.click(action));
    expect(onMentionMember).toHaveBeenCalledTimes(2);
    expect(onMentionMember).toHaveBeenCalledWith('cindy');
  });

  it('keeps the subtitle as the expand control', () => {
    const work = renderStrip(speaker({ requesterName: 'Ann', sessionId: 'lane', executionId: undefined, startedAt: Date.now() - 5_000 }));
    const disclosure = within(work).getByRole('button', { expanded: true });
    expect(disclosure.contains(subtitle(work))).toBe(true);
    expect(header(work).contains(disclosure)).toBe(false);
    fireEvent.click(disclosure);
    expect(disclosure.getAttribute('aria-expanded')).toBe('false');
  });

  it('truncates a long nickname without pushing the stop button out', () => {
    const work = renderStrip(speaker({ displayName: 'A very long assistant nickname that keeps going', requesterName: 'Someone with a long name' }));
    const name = within(header(work)).getByText('A very long assistant nickname that keeps going');
    expect(name.className).toContain('truncate');
    expect(name.getAttribute('title')).toBe('A very long assistant nickname that keeps going');
    const stop = within(header(work)).getByRole('button', { name: 'bots.groupChat.progress.stop' });
    expect(stop.closest('[data-testid="bot-group-work-header"] > *')!.className).toContain('shrink-0');
  });

  it.each(['running', 'queued'] as const)('keeps a long requester readable on hover while %s', executionStatus => {
    const requesterName = 'LongRequesterNameWithoutSpaces'.repeat(3);
    const work = renderStrip(speaker({ requesterName, executionStatus }));
    const label = within(subtitle(work)).getByTitle(requesterName);
    expect(label.textContent).toContain(requesterName);
    expect(label.classList.contains('truncate')).toBe(true);
  });

  it('names the requester on the planning line without the old separator', () => {
    render(<BotGroupSpeakingLine speaker={speaker({ activity: 'planning', requesterName: 'Ann', executionId: undefined, executionStatus: undefined })} />);
    const line = screen.getByTestId('bot-group-speaking');
    expect(within(line).getByText('Cindy').textContent).toBe('Cindy');
    expect(line.textContent).toContain('bots.groupChat.progress.replyTo:Ann');
    expect(line.textContent).not.toContain('·');
  });
});

// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { BotTaskOwnerChip } from '../BotTaskOwnerChip';

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  ensure: vi.fn(),
  delegators: new Map<string, unknown>(),
  attached: new Map<string, unknown>(),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, options?: Record<string, unknown>) => `${key}:${JSON.stringify(options)}` }),
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => mocks.navigate }));
vi.mock('../BotAvatar', () => ({ BotAvatar: ({ bot }: any) => <span data-avatar={bot.name} /> }));
vi.mock('../botStore', () => ({ ensureBotProfilesLoaded: mocks.ensure }));
vi.mock('../botFollowScopes', () => ({
  useSessionDelegatingBot: (session: { id: string }) => mocks.delegators.get(session.id) ?? null,
  useSessionAttachedBot: (session: { id: string }) => mocks.attached.get(session.id) ?? null,
}));

const lizi = { id: 'bot/a', name: 'LiZi' };
const session = (id: string) => ({ id, status: 'active', source: 'desktop' }) as any;
beforeEach(() => {
  mocks.delegators = new Map([['task', lizi]]);
  mocks.attached = new Map();
  mocks.ensure.mockReset().mockResolvedValue([]);
  mocks.navigate.mockReset();
});
afterEach(cleanup);

it("names a Bot's background task in its ordinary header and leads back to that Bot", () => {
  render(<BotTaskOwnerChip session={session('task')} />);
  expect(mocks.ensure).toHaveBeenCalledTimes(1);
  expect(screen.getByText('bots.session.ownedByBot:{"name":"LiZi"}')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'bots.session.backToBot:{"name":"LiZi"}' }));
  expect(mocks.navigate).toHaveBeenCalledWith('/bots/bot%2Fa');
});

it('stays out of the way for a task no Bot is responsible for', () => {
  const { container } = render(<BotTaskOwnerChip session={session('plain')} />);
  expect(container.firstChild).toBeNull();
});

it('forwards createdBySession.messageClientId as searchJump state when jumping back to the Bot', () => {
  const anchored = {
    ...session('task'),
    createdBySession: { kind: 'session', sessionId: 'bot-chat-1', messageClientId: 'u-42' },
  } as any;
  render(<BotTaskOwnerChip session={anchored} />);
  fireEvent.click(screen.getByRole('button', { name: 'bots.session.backToBot:{"name":"LiZi"}' }));
  expect(mocks.navigate).toHaveBeenCalledWith('/bots/bot%2Fa', {
    state: {
      searchJump: {
        kind: 'conversation-search',
        sessionId: 'bot-chat-1',
        messageId: 'u-42',
        messageIdKind: 'clientId',
        messageClientId: 'u-42',
      },
    },
  });
});

it('names an attached ordinary task using ownedMark and leads back to that Bot', () => {
  mocks.attached.set('plain', { id: 'bot/b', name: 'Dash', avatar: 'cindy://avatar/preset/dash', avatarColor: 'green' });
  render(<BotTaskOwnerChip session={session('plain')} />);
  expect(screen.getByText('bots.workbench.ownedMark:{"names":"Dash"}')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'bots.session.backToBot:{"name":"Dash"}' }));
  expect(mocks.navigate).toHaveBeenCalledWith('/bots/bot%2Fb');
});

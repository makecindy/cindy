// @vitest-environment jsdom
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { BotGroupAvatarStack, BotGroupSidebarAvatar } from '../BotGroupAvatars';
import { BotGroupPlanCard, BotGroupPlanFollowUpRow } from '../BotGroupPlan';
import { BotGroupThreadShareQuote } from '../BotGroupThreadViews';
import type { BotGroupMemberView, BotGroupPlanView } from '../../../../shared/botGroupChat';

afterEach(cleanup);

it('shows the member artwork in plan steps and next-step prompts, with a removed-member fallback', async () => {
  const member: BotGroupMemberView = {
    botId: 'filo', name: 'Filo', avatar: '', avatarColor: 'violet', status: 'active',
    avatarUrl: 'https://cdn.example.com/filo.png',
  };
  const step = { position: 0, botId: 'filo', botName: 'Filo', task: 'Check the result', status: 'pending' as const };
  const plan: BotGroupPlanView = {
    id: 'p1', status: 'waiting', organizerBotId: 'filo', organizerName: 'Filo', steps: [step],
    currentStep: null, workDir: null, branch: null, createdAt: 1, updatedAt: 1,
  };
  const noop = () => {};
  const content = (members: BotGroupMemberView[]) => <>
    <BotGroupPlanCard plan={plan} members={members} actionable={false} pending={null}
      onStart={noop} onDismiss={noop} onEditStep={noop} />
    <BotGroupPlanFollowUpRow plan={plan} followUp={{ kind: 'continue', next: step }}
      members={members} pending={null} onContinue={noop} onRetry={noop} onEnd={noop} />
  </>;
  const { container, rerender } = render(content([member]));
  await waitFor(() => expect(Array.from(container.querySelectorAll('img'), img => img.getAttribute('src')))
    .toEqual([member.avatarUrl, member.avatarUrl]));
  rerender(content([]));
  expect(container.querySelector('img')).toBeNull();
  expect(container.querySelector('[data-testid="bot-group-plan-step"]')?.textContent).toContain('Filo');
  expect(container.querySelector('[data-testid="bot-group-plan-follow-up"]')?.textContent).toContain('Filo');
});

it('elevates plan step cards and thread share quotes when rendered outside a bubble', () => {
  const step = { position: 0, botId: 'filo', botName: 'Filo', task: 'Review notes', status: 'pending' as const };
  const plan: BotGroupPlanView = {
    id: 'p2', status: 'proposed', organizerBotId: 'filo', organizerName: 'Filo', steps: [step],
    currentStep: null, workDir: null, branch: null, createdAt: 1, updatedAt: 1,
  };
  const share = {
    status: 'available' as const,
    threadRootId: 'r1',
    messageId: 'm1',
    authorKind: 'bot' as const,
    authorBotId: 'filo',
    authorName: 'Filo',
    sharedByAuthor: false,
    content: 'Shared summary',
    attachments: [],
    createdAt: 1792990000000,
    edited: false,
  };
  const noop = () => {};
  const { container, rerender } = render(<>
    <BotGroupPlanCard plan={plan} members={[]} actionable={false} pending={null} onStart={noop} onDismiss={noop} onEditStep={noop} />
    <BotGroupThreadShareQuote share={share} members={[]} attachments={null} inset />
  </>);
  expect(container.querySelector('[data-testid="bot-group-plan-steps"]')?.className).toContain('bg-[var(--surface)]');
  expect(container.querySelector('figure')?.className).toContain('bg-[var(--surface)]');

  rerender(<>
    <BotGroupPlanCard plan={plan} members={[]} actionable={false} inset={false} pending={null} onStart={noop} onDismiss={noop} onEditStep={noop} />
    <BotGroupThreadShareQuote share={share} members={[]} attachments={null} inset={false} />
  </>);
  for (const el of [container.querySelector('[data-testid="bot-group-plan-steps"]'), container.querySelector('figure')]) {
    expect(el?.className).toContain('bg-[var(--surface-elevated)]');
    expect(el?.className).toContain('border-[var(--border-default)]');
  }
});

it('shows the group picture in place of the member collage everywhere it is set', async () => {
  const group = { name: 'Design crew', avatarUrl: 'https://cdn.example.com/group.png' };
  const avatarMembers = [
    { botId: 'a', name: 'Alpha', avatar: '', avatarColor: 'violet' },
    { botId: 'b', name: 'Bravo', avatar: '', avatarColor: 'violet' },
  ];
  const { container, rerender } = render(<>
    <BotGroupSidebarAvatar members={avatarMembers} group={group} />
    <BotGroupAvatarStack members={avatarMembers} group={group} />
  </>);
  await waitFor(() => expect(Array.from(container.querySelectorAll('img'), img => img.getAttribute('src'))).toEqual([group.avatarUrl, group.avatarUrl]));
  rerender(<>
    <BotGroupSidebarAvatar members={avatarMembers} group={{ ...group, avatarUrl: null }} />
    <BotGroupAvatarStack members={avatarMembers} group={{ ...group, avatarUrl: null }} />
  </>);
  expect(container.querySelector('img')).toBeNull();
  expect(container.textContent).toBe('BAAB');
});

const members = ['Zulu', 'Alpha', 'Mike', 'Quebec', 'Bravo', 'Echo', 'Charlie', 'Delta'].map(
  (name) => ({ botId: name, name, avatar: '', avatarColor: 'violet' }),
);

function frontToBackInitials(container: HTMLElement) {
  return Array.from(container.firstElementChild!.children)
    .reverse()
    .map((avatar) => avatar.textContent)
    .join('');
}

describe.each([false, true])('sidebar avatars (compact=%s)', (compact) => {
  it.each([
    [2, 'ZA'],
    [3, 'ZAM'],
    [4, 'ZAMQ'],
    [5, 'ZAMQB'],
    [8, 'ZAMQB'],
  ] as const)('stacks the first members front to back for %i members', (count, initials) => {
    const { container } = render(
      <BotGroupSidebarAvatar members={members.slice(0, count)} compact={compact} />,
    );
    expect(frontToBackInitials(container)).toBe(initials);
  });

  it('follows a changed group order without retaining the old visible members', () => {
    const { container, rerender } = render(
      <BotGroupSidebarAvatar members={members} compact={compact} />,
    );
    rerender(<BotGroupSidebarAvatar members={[...members].reverse()} compact={compact} />);
    expect(frontToBackInitials(container)).toBe('DCEBQ');
  });
});

// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock('@/lib/sessionService', async (original) => ({
  ...await original<typeof import('@/lib/sessionService')>(),
  resolveReferences: async ([sessionId]: string[]) => [{ sessionId, state: 'missing' }],
}));
vi.mock('@/contexts/AuthContext', () => ({ useOptionalAuthDeviceId: () => 'local-device' }));
vi.mock('@/lib/makerTransport', () => ({ getSessionFor: async () => null, getSessionOnDevice: async (id: string) => remoteSession(id) }));

vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router-dom')>();
  return { ...actual, useNavigate: () => mocks.navigate };
});
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      values ? `${key}:${Object.values(values).join(',')}` : key,
  }),
}));

import { companionChatTarget } from '@/features/bots/companionChatTarget';
import { SessionNavigationModeProvider } from '@/features/cc-agent/embeddedSessionNavigation';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import {
  __resetStickySessionOriginForTest,
  getStickySessionDeviceId,
} from '@/features/device-link/stickySessionOrigin';
import type { Session } from '@/lib/ccAgent.types';

import { AutomationOriginBadge } from '../AutomationOriginBadge';

function remoteSession(id: string): Session {
  return {
    id,
    title: id,
    status: 'active',
    workingDir: '/repo',
    workspaceKind: 'project',
  } as Session;
}

afterEach(() => {
  remoteProjectsStore.clear();
  remoteProjectsStore.__resetPinnedOriginsForTest();
  __resetStickySessionOriginForTest();
  mocks.navigate.mockReset();
});

describe('AutomationOriginBadge', () => {
  it('keeps a remote host task remote while the relay mirror is being rebuilt', () => {
    remoteProjectsStore.setDeviceSessions('dev-A', 'A', [remoteSession('host-task')]);
    // The session view has already resolved (and cached) this task as remote.
    expect(getStickySessionDeviceId('host-task')).toBe('dev-A');
    // Relay reconnect: the live registry is cleared before the snapshot returns.
    remoteProjectsStore.clear();
    const pin = vi.spyOn(remoteProjectsStore, 'pinSessionOrigin');

    render(
      <AutomationOriginBadge
        automationOrigin={{
          kind: 'session',
          senderSessionId: 'source-task',
          senderSessionTitle: 'Source',
        }}
        hostSessionId="host-task"
      />,
    );
    fireEvent.click(screen.getByRole('button'));

    expect(pin).toHaveBeenCalledWith('dev-A', 'source-task');
    expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/source-task');
  });

  it('renders a redacted shared-task source as static text', () => {
    render(
      <AutomationOriginBadge automationOrigin={{ kind: 'session' }} hostSessionId="guest-task" />,
    );
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText('chat.userMessage.sessionSent')).toBeTruthy();
  });

  it.each([
    { sourceType: 'groupRequest', activation: 'click', senderBotId: undefined },
    { sourceType: 'groupThread', activation: 'keyboard', senderBotId: 'bot-1' },
  ] as const)(
    'opens the source group for $sourceType via $activation and reports split-pane navigation',
    async ({ sourceType, activation, senderBotId }) => {
      const groupId = 'feedback#1';
      const expectedRoute = '/bots/groups/feedback%231';
      const onSessionNavigate = vi.fn();
      render(
        <SessionNavigationModeProvider mode="split-pane" onSessionNavigate={onSessionNavigate}>
          <AutomationOriginBadge
            automationOrigin={{
              kind: 'session',
              ...(senderBotId ? { senderBotId } : {}),
              [sourceType]: { groupId, groupName: 'Feedback chat', speakerId: 'member-1' },
            }}
          />
        </SessionNavigationModeProvider>,
      );

      const button = screen.getByRole('button', { name: /Feedback chat/ });
      expect(button.getAttribute('data-split-pane-route-action')).toBe('');
      expect(button.getAttribute('title')).toBe(
        [
          'chat.userMessage.groupViewChat',
          `chat.userMessage.sourceIds.group:${groupId}`,
          'chat.userMessage.sourceIds.member:member-1',
          ...(senderBotId ? [`chat.userMessage.sourceIds.teammate:${senderBotId}`] : []),
        ].join('\n'),
      );
      if (activation === 'keyboard') {
        const user = userEvent.setup();
        await user.tab();
        expect(document.activeElement).toBe(button);
        await user.keyboard('{Enter}');
      } else {
        fireEvent.click(button);
      }
      expect(companionChatTarget(expectedRoute)).toBe(expectedRoute);
      expect(onSessionNavigate).toHaveBeenCalledWith(expectedRoute, expectedRoute);
      expect(mocks.navigate).toHaveBeenCalledWith(expectedRoute);
      expect(onSessionNavigate.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.navigate.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
      );
    },
  );

  it.each([
    { label: 'sidebar-embedded view', mode: 'sidebar-embedded' as const, groupId: 'feedback' },
    { label: 'traversal group id', mode: 'route-owner' as const, groupId: '..' },
    { label: 'blank group id', mode: 'route-owner' as const, groupId: '   ' },
  ])('shows the group source as static text in $label', ({ mode, groupId }) => {
    render(
      <SessionNavigationModeProvider mode={mode}>
        <AutomationOriginBadge
          automationOrigin={{
            kind: 'session',
            groupRequest: { groupId, groupName: 'Feedback chat', speakerId: 'member-1' },
          }}
        />
      </SessionNavigationModeProvider>,
    );

    const text = screen.getByText(/Feedback chat/);
    expect(screen.queryByRole('button')).toBeNull();
    expect(text.closest('[title]')?.getAttribute('title')).toBe(
      `chat.userMessage.sourceIds.group:${groupId}\nchat.userMessage.sourceIds.member:member-1`,
    );
    fireEvent.click(text);
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  // Regression: cross-device source labels were inert. Exercise the real link routing hook.
  it.each(['dev-A', 'local-device'])('opens a device-qualified source on %s', async (deviceId) => {
    const pin = vi.spyOn(remoteProjectsStore, 'pinSessionOrigin');
    pin.mockClear();
    render(
      <AutomationOriginBadge
        automationOrigin={{ kind: 'session', senderSessionId: `${deviceId}::source-task`, senderSessionTitle: 'Source' }}
      />,
    );
    const button = screen.getByRole('button');
    expect(button.getAttribute('title')).toBe(
      `chat.userMessage.sessionViewSource\nchat.userMessage.sourceIds.session:${deviceId}::source-task`,
    );
    fireEvent.click(button);
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/source-task', undefined));
    if (deviceId === 'local-device') expect(pin).not.toHaveBeenCalled();
    else expect(getStickySessionDeviceId('source-task')).toBe(deviceId);
  });

  it('lists the source session id under the existing tooltip line', () => {
    render(
      <AutomationOriginBadge
        automationOrigin={{ kind: 'session', senderSessionId: 'source-task', senderSessionTitle: 'Source' }}
      />,
    );
    expect(screen.getByRole('button').getAttribute('title')).toBe(
      'chat.userMessage.sessionViewSource\nchat.userMessage.sourceIds.session:source-task',
    );
  });

  it('lists the teammate id and the task id for a teammate sender', () => {
    render(
      <AutomationOriginBadge
        automationOrigin={{
          kind: 'session',
          senderSessionId: 'bot-task',
          senderBotId: 'bot-1',
          senderBotName: 'Cindy',
        }}
      />,
    );
    expect(screen.getByRole('button').getAttribute('title')).toBe(
      [
        'chat.userMessage.sessionViewSource',
        'chat.userMessage.sourceIds.teammate:bot-1',
        'chat.userMessage.sourceIds.session:bot-task',
      ].join('\n'),
    );
  });

  it('lists the automation id and opens the automation', () => {
    render(
      <AutomationOriginBadge
        automationOrigin={{ kind: 'scheduler', scheduleId: 'sched-1', scheduleName: 'Nightly' }}
      />,
    );
    const button = screen.getByRole('button');
    expect(button.textContent).toBe('chat.userMessage.automationSentNamed:Nightly');
    expect(button.getAttribute('title')).toBe(
      'chat.userMessage.automationViewTask\nchat.userMessage.sourceIds.automation:sched-1',
    );
    fireEvent.click(button);
    expect(mocks.navigate).toHaveBeenCalledTimes(1);
  });

  it('renders a redacted automation source (shared-task guest) as static text', () => {
    render(<AutomationOriginBadge automationOrigin={{ kind: 'scheduler' }} />);
    expect(screen.queryByRole('button')).toBeNull();
    const label = screen.getByText('chat.userMessage.automationSent');
    expect(label.closest('[title]')).toBeNull();
  });

  it('shows the IM channel for hook turns instead of an automation, without navigation', () => {
    render(
      <AutomationOriginBadge
        automationOrigin={{ kind: 'scheduler', scheduleId: 'hook:conn-1', scheduleName: 'Hook · Team Slack' }}
        hookIm="slack"
      />,
    );
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByText(/automationSent/)).toBeNull();
    expect(
      screen.getByText('chat.userMessage.hookChannelFrom:settings.tina.prefs.providerSlack'),
    ).toBeTruthy();
  });

  it('falls back to the hook connection name when the IM platform is unknown', () => {
    render(
      <AutomationOriginBadge
        automationOrigin={{ kind: 'scheduler', scheduleId: 'hook:conn-1', scheduleName: 'Hook · Team Slack' }}
      />,
    );
    expect(screen.getByText('chat.userMessage.hookChannelFrom:Team Slack')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('renders nothing for an Orca origin without a recorded sender session', () => {
    const { container } = render(
      <AutomationOriginBadge automationOrigin={{ kind: 'session', orca: true, orcaSenderLabel: '前端' }} />,
    );
    expect(container.innerHTML).toBe('');
  });

  // Unit regression (message-source.md「来源对话段定位」2026-12-05):
  // clicking a session or group source with an anchor jumps directly to that conversation segment.
  it('jumps to the anchored conversation turn for both same-device and cross-device session sources', async () => {
    const onSessionNavigate = vi.fn();
    const { unmount } = render(
      <SessionNavigationModeProvider mode="split-pane" onSessionNavigate={onSessionNavigate}>
        <AutomationOriginBadge
          automationOrigin={{
            kind: 'session',
            senderSessionId: 'source-task',
            senderMessageClientId: 'turn-user-12',
            senderSessionTitle: 'Source',
          }}
        />
      </SessionNavigationModeProvider>,
    );
    fireEvent.click(screen.getByRole('button'));
    expect(onSessionNavigate).toHaveBeenCalledWith('source-task', 'source-task');
    expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/source-task', {
      state: {
        searchJump: {
          kind: 'conversation-search',
          sessionId: 'source-task',
          messageId: 'turn-user-12',
          messageIdKind: 'clientId',
          messageClientId: 'turn-user-12',
        },
      },
    });
    expect(onSessionNavigate.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.navigate.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
    unmount();
    mocks.navigate.mockReset();

    render(
      <AutomationOriginBadge
        automationOrigin={{
          kind: 'session',
          senderSessionId: 'dev-A::remote-task',
          senderMessageClientId: 'remote-turn-9',
          senderSessionTitle: 'Remote Source',
        }}
      />,
    );
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent/remote-task', {
        state: {
          searchJump: {
            kind: 'conversation-search',
            sessionId: 'remote-task',
            messageId: 'remote-turn-9',
            messageIdKind: 'clientId',
            messageClientId: 'remote-turn-9',
          },
        },
      }),
    );
    expect(getStickySessionDeviceId('remote-task')).toBe('dev-A');
  });

  it('navigates to the anchored group message/thread while reporting the base group route to split-pane', () => {
    const messageId = '11111111-1111-4111-8111-111111111111';
    const threadRootId = '22222222-2222-4222-8222-222222222222';
    const onSessionNavigate = vi.fn();
    render(
      <SessionNavigationModeProvider mode="split-pane" onSessionNavigate={onSessionNavigate}>
        <AutomationOriginBadge
          automationOrigin={{
            kind: 'session',
            groupThread: {
              groupId: 'feedback#1',
              groupName: 'Feedback chat',
              speakerId: 'member-1',
              messageId,
              threadRootId,
            },
          }}
        />
      </SessionNavigationModeProvider>,
    );
    fireEvent.click(screen.getByRole('button'));
    expect(onSessionNavigate).toHaveBeenCalledWith('/bots/groups/feedback%231', '/bots/groups/feedback%231');
    expect(mocks.navigate).toHaveBeenCalledWith(
      `/bots/groups/feedback%231?messageId=${messageId}&threadRootId=${threadRootId}`,
    );
  });
});

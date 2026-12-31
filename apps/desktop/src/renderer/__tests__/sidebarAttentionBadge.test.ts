// @vitest-environment jsdom

import { createElement } from 'react';
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Session } from '@/lib/ccAgent.types';
import {
  isSidebarRightStatusUnreadOrBusy,
  projectSidebarSessionActivity,
  resolveSessionRowRightStatus,
  resolveSidebarRightStatus,
} from '../features/cc-agent/sidebar/sidebarRightStatus';
import { SidebarRightStatusIndicator } from '../features/cc-agent/sidebar/SidebarRightStatusIndicator';
import { SessionStatusIcon } from '../features/cc-agent/sidebar/SessionStatusIcon';

const sidebarState = vi.hoisted(() => ({
  hasDraft: false,
  hasPausedQueue: false,
}));

vi.mock('react-i18next', () => ({
  initReactI18next: {
    type: '3rdParty',
    init: vi.fn(),
  },
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/hooks/useComposerDraftPresence', () => ({
  useComposerDraftPresence: () => sidebarState.hasDraft,
}));

vi.mock('@/hooks/useSessionPausedQueue', () => ({
  useSessionPausedQueue: () => sidebarState.hasPausedQueue,
}));

vi.mock('@/components/sidebar/VendorIcon', () => ({
  VendorIcon: () => createElement('span', { 'data-testid': 'vendor-icon' }),
  agentKindToVendor: (kind: string | null | undefined) =>
    kind === 'codex' ? 'codex' : kind === 'pi' ? 'pi' : 'cc',
  engineIconKindOf: (kind: string | null | undefined) =>
    kind === 'acp' ? 'acp' : kind === 'codex' ? 'codex' : kind === 'pi' ? 'pi' : 'cc',
}));

afterEach(() => {
  cleanup();
  sidebarState.hasDraft = false;
  sidebarState.hasPausedQueue = false;
});

const session = {
  id: 'session-1',
  agentKind: 'cc',
  status: 'active',
} as Session;

function attentionDot(container: HTMLElement): Element | undefined {
  return Array.from(container.querySelectorAll('span')).find((node) => {
    const className = node.getAttribute('class') ?? '';
    return className.includes('bg-[var(--card-status-');
  });
}

describe('sidebar right status priority', () => {
  it('keeps error/awaiting above running and running above unread-done', () => {
    const resolve = (input: Parameters<typeof projectSidebarSessionActivity>[0]) =>
      resolveSidebarRightStatus(projectSidebarSessionActivity(input));
    expect(resolve({
      sessionId: 'session-1',
      attentionKind: 'error',
      isUrgentFromContext: false,
      isRunning: true,
      hasAttentionNotification: true,
    })).toBe('error');
    const runningWithStaleError = projectSidebarSessionActivity({
      sessionId: 'session-1',
      attentionKind: 'error',
      isUrgentFromContext: false,
      isRunning: true,
      hasAttentionNotification: true,
    });
    expect(runningWithStaleError).toMatchObject({
      phase: 'error',
      attention: true,
      currentTurnActive: true,
    });
    expect(resolveSidebarRightStatus(runningWithStaleError)).toBe('error');
    const remoteRunningWithStaleError = projectSidebarSessionActivity({
      sessionId: 'remote-session',
      liveActivity: {
        phase: 'error',
        currentTurnActive: true,
        source: 'live',
      },
      attentionKind: undefined,
      isUrgentFromContext: true,
      isRunning: false,
      hasAttentionNotification: false,
    });
    expect(remoteRunningWithStaleError).toMatchObject({
      phase: 'error',
      attention: true,
      currentTurnActive: true,
    });
    expect(resolveSidebarRightStatus(remoteRunningWithStaleError)).toBe('error');
    expect(resolve({
      sessionId: 'session-1',
      attentionKind: undefined,
      isUrgentFromContext: true,
      isRunning: true,
      hasAttentionNotification: true,
    })).toBe('error');
    expect(projectSidebarSessionActivity({
      sessionId: 'session-1',
      liveActivity: { phase: 'running' },
      attentionKind: undefined,
      isUrgentFromContext: true,
      isRunning: false,
      hasAttentionNotification: false,
    })).toMatchObject({
      phase: 'error',
      attention: true,
      currentTurnActive: true,
    });
    expect(resolve({
      sessionId: 'session-1',
      attentionKind: undefined,
      isUrgentFromContext: true,
      isRunning: false,
      hasAttentionNotification: false,
    })).toBe('error');
    expect(resolve({
      sessionId: 'session-1',
      attentionKind: 'done',
      isUrgentFromContext: true,
      isRunning: false,
      hasAttentionNotification: false,
    })).toBe('error');
    expect(resolve({
      sessionId: 'session-1',
      attentionKind: 'awaiting',
      isUrgentFromContext: false,
      isRunning: true,
      hasAttentionNotification: true,
    })).toBe('awaiting');
    expect(resolve({
      sessionId: 'session-1',
      attentionKind: 'done',
      isUrgentFromContext: false,
      isRunning: true,
      hasAttentionNotification: true,
    })).toBe('running');
    expect(resolve({
      sessionId: 'session-1',
      attentionKind: 'done',
      isUrgentFromContext: false,
      isRunning: false,
      hasAttentionNotification: true,
    })).toBe('done');
    expect(resolve({
      sessionId: 'session-1',
      attentionKind: undefined,
      isUrgentFromContext: false,
      isRunning: false,
      hasAttentionNotification: true,
    })).toBe('done');
    expect(resolve({
      sessionId: 'session-1',
      attentionKind: undefined,
      isUrgentFromContext: false,
      isRunning: false,
      hasAttentionNotification: false,
    })).toBe('time');
    expect(resolve({
      sessionId: 'session-1',
      attentionKind: 'error',
      isUrgentFromContext: false,
      isRunning: false,
      hasAttentionNotification: false,
    })).toBe('time');
  });
});

describe('sidebar queued status', () => {
  it('shows a queued session as waiting instead of idle, without overriding live states', () => {
    const idle = projectSidebarSessionActivity({
      sessionId: 'session-1',
      attentionKind: undefined,
      isUrgentFromContext: false,
      isRunning: false,
      hasAttentionNotification: false,
    });
    expect(resolveSidebarRightStatus(idle)).toBe('time');
    expect(resolveSessionRowRightStatus(idle, true)).toBe('queued');
    expect(resolveSessionRowRightStatus(idle, false)).toBe('time');

    expect(resolveSessionRowRightStatus(projectSidebarSessionActivity({
      sessionId: 'session-1',
      attentionKind: 'error',
      isUrgentFromContext: false,
      isRunning: false,
      hasAttentionNotification: true,
    }), true)).toBe('error');
    expect(resolveSessionRowRightStatus(projectSidebarSessionActivity({
      sessionId: 'session-1',
      attentionKind: 'awaiting',
      isUrgentFromContext: false,
      isRunning: false,
      hasAttentionNotification: true,
    }), true)).toBe('awaiting');
    expect(resolveSessionRowRightStatus(projectSidebarSessionActivity({
      sessionId: 'session-1',
      attentionKind: undefined,
      isUrgentFromContext: false,
      isRunning: true,
      hasAttentionNotification: false,
    }), true)).toBe('running');
  });

  it('labels the queued indicator with the same word the queued bubble uses', () => {
    const { getByRole } = render(
      createElement(SidebarRightStatusIndicator, { kind: 'queued', isActive: false }),
    );
    expect(getByRole('img').getAttribute('aria-label')).toBe('newChat.pendingQueue.queued');
  });

  it.each([true, false])('keeps the running spinner on the running accent (selected: %s)', (isActive) => {
    const { getByRole } = render(
      createElement(SidebarRightStatusIndicator, { kind: 'running', isActive }),
    );
    expect(getByRole('img').getAttribute('class')).toContain('text-[var(--status-bar-accent)]');
  });

  it('spells out only the states that need the user when labels are shown', () => {
    const renderText = (kind: 'awaiting' | 'error' | 'done') => {
      const view = render(
        createElement(SidebarRightStatusIndicator, { kind, isActive: false, showLabel: true }),
      );
      const text = view.container.textContent;
      view.unmount();
      return text;
    };
    expect(renderText('awaiting')).toBe('ccAgent.sidebar.status.needsAttentionShort');
    expect(renderText('error')).toBe('ccAgent.sidebar.status.errorShort');
    expect(renderText('done')).toBe('');
  });

  it('marks running, done, awaiting, and error as emphasized row states while idle and queued stay normal', () => {
    expect(isSidebarRightStatusUnreadOrBusy('running')).toBe(true);
    expect(isSidebarRightStatusUnreadOrBusy('done')).toBe(true);
    expect(isSidebarRightStatusUnreadOrBusy('awaiting')).toBe(true);
    expect(isSidebarRightStatusUnreadOrBusy('error')).toBe(true);
    expect(isSidebarRightStatusUnreadOrBusy('time')).toBe(false);
    expect(isSidebarRightStatusUnreadOrBusy('queued')).toBe(false);
    expect(isSidebarRightStatusUnreadOrBusy('auto-continue')).toBe(false);
  });
});

describe('sidebar attention badge', () => {  it('renders attention badge while the session is running', () => {
    const { container } = render(
      createElement(SessionStatusIcon, {
        session,
        isRunning: true,
        isAttached: false,
        hasAttentionNotification: true,
        isActive: false,
      }),
    );

    expect(attentionDot(container)).toBeDefined();
  });

  it('does not render attention badge when there is no notification', () => {
    const { container } = render(
      createElement(SessionStatusIcon, {
        session,
        isRunning: true,
        isAttached: false,
        hasAttentionNotification: false,
        isActive: false,
      }),
    );

    expect(attentionDot(container)).toBeUndefined();
  });
});

describe('sidebar draft indicator', () => {
  it('uses the dedicated high-contrast color for unsent content', () => {
    sidebarState.hasDraft = true;

    const { getByTitle } = render(
      createElement(SessionStatusIcon, {
        session,
        isRunning: false,
        isAttached: false,
        hasAttentionNotification: false,
        isActive: false,
      }),
    );

    expect(getByTitle('ccAgent.sidebar.hasDraft').className).toContain(
      'text-[var(--sidebar-draft-indicator)]',
    );
  });
});

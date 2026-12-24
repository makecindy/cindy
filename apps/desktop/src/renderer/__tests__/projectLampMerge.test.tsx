// @vitest-environment jsdom

import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ProjectNode,
  type ProjectNodeProps,
} from '../features/cc-agent/sidebar/sections/ProjectNode';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('../features/cc-agent/sidebar/SessionEntryList', () => ({
  INDENTED_SESSIONS_CLASS: 'indented-sessions',
  SessionEntryList: () => null,
}));

afterEach(cleanup);

function props(): ProjectNodeProps {
  return {
    project: {
      projectKey: 'local:demo',
      displayName: 'Demo project',
      workingDir: '/demo',
      scope: 'local',
      sessions: [],
      remoteHostId: null,
      deviceLinkDeviceId: null,
      deviceLinkDeviceName: null,
      deviceLinkConnectionStatus: null,
      segments: 1,
      latestActivityAt: '2026-09-10T00:00:00Z',
    },
    statusFilter: 'active',
    isCollapsed: true,
    parentSectionCollapsed: false,
    runningSessionIds: new Set(),
    attachedSessionIds: new Set(),
    notifications: new Set(),
    scheduleSessionIndex: new Map(),
    disableSessionCollapse: false,
    onToggle: vi.fn(),
    onSettings: vi.fn(),
    onRenameProject: vi.fn(),
    onSessionClick: vi.fn(),
    onAction: vi.fn(),
    onRename: vi.fn(),
    onTogglePin: vi.fn(),
    onMoveSession: vi.fn(),
    projectOptions: [],
    onScheduleAction: vi.fn(),
    onCreateInProject: vi.fn(),
    onOpenConversationSearch: vi.fn(),
    onOpenInExplorer: vi.fn(),
    onBrowseFiles: vi.fn(),
    onArchiveAll: vi.fn(),
  };
}

describe('project lamp after upstream sidebar merge', () => {
  it.each([false, true])(
    'keeps one unread indicator after the collapsed project title while a sibling runs (indentSessions=%s)',
    (indentSessions) => {
      const { container } = render(
        <ProjectNode
          {...props()}
          indentSessions={indentSessions}
          collapsedAttentionTone="done"
          lamp={{ running: true, dotTone: 'done' }}
        />,
      );
      const header = container.querySelector('[data-project-header]')!;
      const slot = header.querySelector('.group\\/slot')!;
      const titleGroup = header.querySelector('.flex-1')!;
      const title = titleGroup.querySelector('span.min-w-0.max-w-full.shrink.truncate')!;
      expect(title.textContent).toBe('Demo project');
      expect(title.classList.contains('font-semibold')).toBe(indentSessions);
      expect(title.compareDocumentPosition(slot) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(slot.querySelector('[data-sidebar-right-status="done"]')).not.toBeNull();
      expect(slot.querySelectorAll('.rounded-full').length).toBe(1);
      expect(titleGroup.querySelectorAll('.rounded-full').length).toBe(0);
      expect(header.querySelector('.session-status-breathing')).not.toBeNull();
    },
  );

  it.each([null, 'done', 'error'] as const)(
    'shows awaiting ahead of %s unless an error needs attention',
    (collapsedAttentionTone) => {
      const { container } = render(
        <ProjectNode
          {...props()}
          collapsedAttentionTone={collapsedAttentionTone}
          lamp={{ running: false, dotTone: 'awaiting' }}
        />,
      );
      const header = container.querySelector('[data-project-header]')!;
      const tone = collapsedAttentionTone === 'error' ? 'error' : 'awaiting';
      expect(header.querySelector(`[data-sidebar-right-status="${tone}"]`)).not.toBeNull();
      expect(header.querySelectorAll('.rounded-full')).toHaveLength(1);
    },
  );

  it.each(['error', 'awaiting', 'done'] as const)('leaves expanded project %s attention and running state to its child rows', (dotTone) => {
    const { container } = render(
      <ProjectNode
        {...props()}
        isCollapsed={false}
        collapsedAttentionTone="error"
        lamp={{ running: true, dotTone }}
      />,
    );
    const header = container.querySelector('[data-project-header]')!;
    expect(header.querySelectorAll('.rounded-full').length).toBe(0);
    expect(header.querySelector('.session-status-breathing')).toBeNull();
  });
});

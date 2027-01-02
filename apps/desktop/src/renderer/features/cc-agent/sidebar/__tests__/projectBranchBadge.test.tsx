// @vitest-environment jsdom

import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { GitHeadInfo } from '@/lib/gitContext.types';
import { ProjectNode, type ProjectNodeProps } from '../sections/ProjectNode';

const branchState = vi.hoisted(() => ({ head: null as GitHeadInfo | null }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, string>) => {
      if (key === 'ccAgent.gitContext.detached') return 'Detached HEAD';
      if (key === 'ccAgent.gitContext.branchTooltip' && options?.branch) {
        return `Current branch: ${options.branch}`;
      }
      if (key === 'ccAgent.gitContext.branchAria' && options?.branch) {
        return `Current branch ${options.branch}`;
      }
      return key;
    },
  }),
}));
vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('../SessionEntryList', () => ({
  SessionEntryList: () => <div data-testid="session-entry-list" />,
}));
vi.mock('../useProjectGitBranch', async () => {
  const actual = await vi.importActual<typeof import('../useProjectGitBranch')>(
    '../useProjectGitBranch',
  );
  return {
    ...actual,
    useProjectGitBranch: () => branchState.head,
  };
});

afterEach(() => {
  cleanup();
  branchState.head = null;
});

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
    isCollapsed: false,
    sessionVariant: 'list',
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

describe('project branch badge in the sidebar project list', () => {
  it('shows the current branch next to the project name', () => {
    branchState.head = { kind: 'branch', branch: 'feature/sidebar-branch', shortSha: 'abc1234' };
    const { container } = render(<ProjectNode {...props()} />);
    const badge = container.querySelector<HTMLElement>('[data-project-branch]');
    expect(badge?.textContent).toBe('feature/sidebar-branch');
    expect(badge?.getAttribute('aria-label')).toBe('Current branch feature/sidebar-branch');
  });

  it('shows the short sha when HEAD is detached', () => {
    branchState.head = { kind: 'detached', branch: null, shortSha: 'abc1234' };
    const { container } = render(<ProjectNode {...props()} />);
    const badge = container.querySelector<HTMLElement>('[data-project-branch]');
    expect(badge?.textContent).toBe('Detached HEAD abc1234');
  });

  it('renders no branch badge when the project has no git head', () => {
    const { container } = render(<ProjectNode {...props()} />);
    expect(container.querySelector('[data-project-branch]')).toBeNull();
  });
});

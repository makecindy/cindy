// @vitest-environment jsdom

import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ProjectNode,
  type ProjectNodeProps,
} from '../sections/ProjectNode';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('../SessionEntryList', () => ({
  SessionEntryList: () => <div data-testid="session-entry-list" />,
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

describe('project and task hierarchy in the list sidebar', () => {
  it('gives the project heading a stronger weight and color than task rows', () => {
    const { container } = render(<ProjectNode {...props()} />);
    const header = container.querySelector<HTMLElement>('[data-project-header]')!;
    expect(header.classList.contains('font-semibold')).toBe(true);
    expect(header.classList.contains('text-[var(--sidebar-nav-text)]')).toBe(true);
    expect(header.classList.contains('font-normal')).toBe(false);
    expect(header.classList.contains('text-[var(--sidebar-list-muted)]')).toBe(false);
  });

  it('keeps the task group container without extra leading indent', () => {
    const { container } = render(<ProjectNode {...props()} />);
    const list = container.querySelector<HTMLElement>('[data-testid="session-entry-list"]')!;
    const group = list.parentElement!;
    expect(group.classList.contains('flex')).toBe(true);
    expect(group.classList.contains('flex-col')).toBe(true);
    expect(group.classList.contains('gap-0.5')).toBe(true);
    expect(group.classList.contains('pt-0.5')).toBe(true);
    expect(Array.from(group.classList).some((name) => /^p[lxy]?-/.test(name))).toBe(false);
  });
});

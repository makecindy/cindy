// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { useEffect } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostProjectAliasesSnapshot } from '@cindy/maker-shared/project-alias-sync';
import { useSidebarHierarchy } from '@/hooks/useSidebarHierarchy';
import {
  ProjectNode,
  type ProjectNodeProps,
} from '../sections/ProjectNode';

let mockProjectInfo: HostProjectAliasesSnapshot | null = null;

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('../SessionEntryList', () => ({ SessionEntryList: () => null }));
vi.mock('../../hooks/useProjectInfo', () => ({
  useProjectInfo: () => mockProjectInfo,
  toggleProjectNotificationsMuted: vi.fn(),
}));
vi.mock('../ProjectIcon', () => ({
  ProjectIcon: ({ value }: { value: string | null }) => (
    <span data-testid="mock-project-icon" data-value={value ?? ''} />
  ),
  useAutomaticProjectIcon: () => ({ result: null, loading: false }),
}));

function HierarchyBridge({ enabled }: { enabled: boolean }) {
  const { setEnabled } = useSidebarHierarchy();
  useEffect(() => {
    setEnabled(enabled);
  }, [enabled, setEnabled]);
  return null;
}

function makeProps(): ProjectNodeProps {
  return {
    project: {
      projectKey: 'local:/Projects/Toolkit',
      displayName: 'Toolkit',
      workingDir: '/Projects/Toolkit',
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

describe('ProjectNode stronger hierarchy icons', () => {
  beforeEach(() => {
    localStorage.clear();
    mockProjectInfo = {
      aliases: [],
      icons: { 'local:/Projects/Toolkit': 'symbol:Code:purple' },
      platform: 'darwin',
      settingsSupported: true,
      settingsVersion: 5,
      ownerStamp: { dataOwnerId: 'test', ownerGeneration: 1 },
    };
  });

  afterEach(async () => {
    await act(async () => {
      render(<HierarchyBridge enabled={false} />);
    });
    cleanup();
    localStorage.clear();
  });

  it('preserves the default folder icon when stronger hierarchy is off', () => {
    const { container, queryByTestId } = render(<ProjectNode {...makeProps()} />);
    expect(queryByTestId('mock-project-icon')).toBeNull();
    expect(container.querySelector('[data-sidebar-project-icon="folder"]')).not.toBeNull();
    expect(container.querySelector('[data-sidebar-tree-chevron="true"]')).toBeNull();
  });

  it('shows the configured custom project icon and tree chevron when stronger hierarchy is on', async () => {
    const view = render(
      <>
        <HierarchyBridge enabled={true} />
        <ProjectNode {...makeProps()} />
      </>,
    );
    await act(async () => {});
    const icon = view.getByTestId('mock-project-icon');
    expect(icon.getAttribute('data-value')).toBe('symbol:Code:purple');
    expect(view.container.querySelector('[data-sidebar-project-icon="custom"]')).not.toBeNull();
    expect(view.container.querySelector('[data-sidebar-tree-chevron="true"]')).not.toBeNull();
  });

  it('keeps the custom icon wrapper in flow and renders the running ring as a child when collapsed and running', async () => {
    const view = render(
      <>
        <HierarchyBridge enabled={true} />
        <ProjectNode
          {...makeProps()}
          isCollapsed={true}
          lamp={{ running: true, dotTone: null }}
        />
      </>,
    );
    await act(async () => {});
    const wrapper = view.container.querySelector('[data-sidebar-project-icon="custom"]');
    expect(wrapper).not.toBeNull();
    expect(wrapper?.className).toContain('relative');
    expect(wrapper?.className).toContain('size-4');
    expect(wrapper?.className).not.toContain('project-icon-running-ring');
    const ring = wrapper?.querySelector('[data-project-icon-running="true"]');
    expect(ring).not.toBeNull();
    expect(ring?.className).toContain('project-icon-running-ring');
  });

  it('keeps the folder icon fallback when no custom or automatic icon is set', async () => {
    mockProjectInfo = {
      aliases: [],
      icons: {},
      platform: 'darwin',
      settingsSupported: true,
      settingsVersion: 5,
      ownerStamp: { dataOwnerId: 'test', ownerGeneration: 1 },
    };
    const view = render(
      <>
        <HierarchyBridge enabled={true} />
        <ProjectNode {...makeProps()} />
      </>,
    );
    await act(async () => {});
    expect(view.queryByTestId('mock-project-icon')).toBeNull();
    expect(view.container.querySelector('[data-sidebar-project-icon="folder"]')).not.toBeNull();
    expect(view.container.querySelector('[data-sidebar-tree-chevron="true"]')).not.toBeNull();
  });
});

describe('stronger hierarchy task title emphasis', () => {
  it('preserves unread and busy emphasis across SessionItem, SessionCard, and globals.css', () => {
    const sidebarDir = resolve(__dirname, '..');
    const sessionItemSource = readFileSync(resolve(sidebarDir, 'SessionItem.tsx'), 'utf8');
    const sessionCardSource = readFileSync(resolve(sidebarDir, 'SessionCard.tsx'), 'utf8');
    const globalsSource = readFileSync(
      resolve(__dirname, '..', '..', '..', '..', 'styles', 'globals.css'),
      'utf8',
    );

    expect(sessionItemSource).toContain("data-sidebar-task-emphasized={emphasized ? 'true' : undefined}");
    expect(sessionItemSource).toContain('emphasized={emphasizeTitle}');
    expect(sessionCardSource.match(/emphasized=\{emphasizeTitle\}/g)).toHaveLength(2);
    expect(globalsSource).toContain(
      "[data-sidebar-stronger-hierarchy] [aria-current='page'] :is([data-sidebar-task-title]:not([data-sidebar-task-emphasized='true']), [data-sidebar-task-title]:not([data-sidebar-task-emphasized='true']) > span)",
    );
    expect(globalsSource).toContain(
      "[data-sidebar-stronger-hierarchy] :is([data-sidebar-task-title][data-sidebar-task-emphasized='true'], [data-sidebar-task-title][data-sidebar-task-emphasized='true'] > span) {\n  font-weight: 600;\n}",
    );
  });
});

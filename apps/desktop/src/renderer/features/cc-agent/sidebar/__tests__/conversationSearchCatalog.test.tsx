// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { ConversationSearchProvider, useConversationSearchContext } from '../conversationSearchContext';

const fixture = vi.hoisted(() => ({
  catalogKey: 'device:cloud:/repo/empty',
  peerSelection: 'all' as 'all' | string[],
  search: {
    lockedProjectKey: 'device:cloud:/repo/empty',
    projectSelection: 'all',
    dismiss: vi.fn(),
    clearLock: vi.fn(),
    setProjectSelection: vi.fn(),
    trimmed: '',
  },
  localRows: [{ path: '/another/project', lastUsedAt: '2026-01-01T00:00:00Z' }],
  noRows: [],
  noKeys: new Set<string>(),
  noAliases: new Map<string, string>(),
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }));
vi.mock('@/hooks/useCCSessions', () => ({ useCCSessionsAllStatuses: () => fixture.noRows }));
vi.mock('@/hooks/useRecentWorkdirs', () => ({ useRecentWorkdirs: () => ({ entries: fixture.localRows }) }));
vi.mock('@/hooks/useRemoteSshHosts', () => ({ useRemoteSshHosts: () => fixture.noRows }));
vi.mock('@/hooks/useStableTranslation', () => ({ useStableTranslation: () => ({ i18n: { language: 'en' } }) }));
vi.mock('@/features/device-link/useMachineSwitcher', () => ({
  useEffectiveSelectedMachineId: () => fixture.peerSelection,
  useSwitcherDevices: () => fixture.noRows,
}));
vi.mock('../../hooks/useHiddenProjects', () => ({
  useHiddenProjects: () => ({ hiddenProjectKeys: fixture.noKeys, initialSnapshot: { dataOwnerId: null } }),
}));
vi.mock('../../hooks/useProjectAliases', () => ({ useProjectAliases: () => ({ aliases: fixture.noAliases }) }));
vi.mock('../../hooks/useSidebarFilter', () => ({
  useSidebarPluginSources: () => ({ pluginSources: 'all', setPluginSources: vi.fn() }),
}));
vi.mock('../../hooks/useProvisionalDraftProjectTaskId', () => ({ useProvisionalDraftProjectTaskId: () => null }));
vi.mock('../ConversationSearchBox', async (original) => ({
  ...await original<typeof import('../ConversationSearchBox')>(),
  useConversationSearch: () => fixture.search,
}));

beforeEach(() => {
  vi.clearAllMocks();
  fixture.peerSelection = 'all';
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { platform: 'linux' } });
  remoteProjectsStore.setDeviceSessions('cloud', 'Cloud', []);
  remoteProjectsStore.setDeviceSessions('other', 'Other', []);
});
afterEach(() => {
  cleanup();
  remoteProjectsStore.clear();
});

const wrapper = ({ children }: { children: ReactNode }) =>
  <ConversationSearchProvider>{children}</ConversationSearchProvider>;
const row = (path: string) => ({ path, lastUsedAt: '2026-01-01T00:00:00Z' });

it('retains search scoped to a catalog-only remote project while another project is present', () => {
  remoteProjectsStore.setRecentWorkdirs('cloud', [row('/repo/empty')]);
  remoteProjectsStore.setRecentWorkdirs('other', [row('/repo/empty')]);
  const view = renderHook(useConversationSearchContext, { wrapper });
  expect(view.result.current.allKnownProjects.map(p => p.projectKey).sort()).toEqual(
    ['device:cloud:/repo/empty', 'device:other:/repo/empty', 'local:/another/project'],
  );
  expect(fixture.search.dismiss).not.toHaveBeenCalled();
  expect(fixture.search.clearLock).not.toHaveBeenCalled();

  act(() => remoteProjectsStore.setRecentWorkdirs('cloud', [{ ...row('/repo/empty'), hidden: true }]));
  expect(view.result.current.allKnownProjects.map(p => p.projectKey)).not.toContain(fixture.catalogKey);
  expect(fixture.search.clearLock).toHaveBeenCalled();
});

it('does not include catalog-only projects from a different selected machine', () => {
  fixture.peerSelection = ['other'];
  remoteProjectsStore.setRecentWorkdirs('cloud', [row('/repo/empty')]);
  remoteProjectsStore.setRecentWorkdirs('other', [row('/repo/empty'), { ...row('/removed'), exists: false }]);
  const view = renderHook(useConversationSearchContext, { wrapper });
  expect(view.result.current.allKnownProjects.map(p => p.projectKey)).toEqual(['device:other:/repo/empty']);
  expect(fixture.search.clearLock).toHaveBeenCalled();
});

it.each(['remove', 'hide'])('clears a lock when the only catalog-backed project is no longer visible: %s', change => {
  fixture.peerSelection = ['cloud'];
  remoteProjectsStore.setRecentWorkdirs('cloud', [row('/repo/empty')]);
  const view = renderHook(useConversationSearchContext, { wrapper });
  expect(view.result.current.allKnownProjects.map(p => p.projectKey)).toEqual([fixture.catalogKey]);
  expect(fixture.search.clearLock).not.toHaveBeenCalled();

  const next = change === 'remove' ? [] : [{ ...row('/repo/empty'), hidden: true }];
  act(() => remoteProjectsStore.setRecentWorkdirs('cloud', next));
  expect(view.result.current.allKnownProjects).toEqual([]);
  expect(fixture.search.clearLock).toHaveBeenCalledTimes(1);
});

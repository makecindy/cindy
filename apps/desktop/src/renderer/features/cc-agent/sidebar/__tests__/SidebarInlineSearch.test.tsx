// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useConversationSearchRequest } from '@/state/conversationSearchRequest';
import type { ProjectNode } from '../../lib/projectGrouping';
import { useConversationSearch } from '../ConversationSearchBox';
import { getSearchProjectScope, setSearchDraft, setSearchProjectScope } from '../conversationSearchDraft';
import { SidebarInlineSearch } from '../SidebarInlineSearch';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/hooks/useAppShortcut', () => ({ useAppShortcutDisplay: () => '' }));

function project(name: string): ProjectNode {
  return {
    projectKey: 'local:/' + name,
    displayName: name,
    workingDir: '/' + name,
    scope: 'local',
    remoteHostId: null,
    deviceLinkDeviceId: null,
    deviceLinkDeviceName: null,
    deviceLinkConnectionStatus: null,
    sessions: [],
    segments: 1,
    latestActivityAt: '2026-12-01T12:00:00Z',
  };
}

function Search({ projects }: { projects: ProjectNode[] }) {
  const search = useConversationSearch({
    enabled: true,
    navigate: vi.fn(),
    allKnownProjects: projects,
    projectFilterRequest: useConversationSearchRequest(),
  });
  return <SidebarInlineSearch search={search} allKnownProjects={projects} openSignal={0} />;
}

beforeEach(() => {
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { platform: 'linux' } });
});

afterEach(() => {
  cleanup();
  setSearchDraft('');
  setSearchProjectScope('all');
  Reflect.deleteProperty(window, 'electronAPI');
});

function focusSearch(projects: ProjectNode[]) {
  render(<Search projects={projects} />);
  fireEvent.mouseEnter(screen.getByRole('button', { name: 'ccAgent.search.open' }).parentElement!);
  const input = screen.getByRole('textbox');
  expect(screen.queryByRole('group')).toBeNull();
  act(() => input.focus());
  return input;
}

it('offers the first three eligible projects in sidebar activity order only on an empty search', () => {
  const input = focusSearch([
    project('Zulu'), project('owners/me/bots/buddy/workspace'), project('Alpha'), project('Beta'), project('Older'),
  ]);
  const group = screen.getByRole('group', { name: 'ccAgent.sidebar.projects' });
  expect(within(group).getAllByRole('button').map((button) => button.textContent))
    .toEqual(['Zulu', 'Alpha', 'Beta']);
  fireEvent.change(input, { target: { value: 'keyword' } });
  expect(screen.queryByRole('group')).toBeNull();
  fireEvent.change(input, { target: { value: '' } });
  expect(screen.getByRole('group')).toBeTruthy();
  act(() => input.blur());
  expect(screen.queryByRole('group')).toBeNull();
});

it('scopes the search and returns focus to the input after choosing a project', () => {
  const input = focusSearch([{ ...project('Notes'), searchableExtraSessionIds: ['archived-worker'] }]);
  const option = screen.getByRole('button', { name: 'Notes' });
  act(() => option.focus());
  fireEvent.click(option);
  expect(screen.queryByRole('group')).toBeNull();
  expect(screen.getByText('Notes')).toBeTruthy();
  expect(document.activeElement).toBe(input);
  expect(getSearchProjectScope()).toMatchObject({
    kind: 'project', key: 'local:/Notes', sessionIds: ['archived-worker'],
  });
});

it('keeps an existing project filter intact', () => {
  setSearchProjectScope(['local:/Notes']);
  focusSearch([project('Notes'), project('Other')]);
  expect(screen.queryByRole('group')).toBeNull();
});

it('dismisses the suggestions with Escape without selecting a project', () => {
  const input = focusSearch([project('Notes')]);
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(screen.queryByRole('group')).toBeNull();
  expect(getSearchProjectScope()).toBe('all');
});

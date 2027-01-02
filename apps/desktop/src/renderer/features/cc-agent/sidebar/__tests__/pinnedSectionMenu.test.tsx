// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { PinnedSection, type PinnedSectionProps, type PinnedSidebarEntry } from '../sections/PinnedSection';

const view = vi.hoisted(() => ({ mode: 'list', setMode: vi.fn() }));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/hooks/useSidebarCardMode', () => ({ useSidebarCardMode: () => view }));

const props: PinnedSectionProps = {
  sortBy: 'recency',
  onSortByChange: vi.fn(),
  entries: [{ kind: 'project', id: 'demo', project: { sessions: [] }, displaySessions: [] } as unknown as PinnedSidebarEntry],
  allKnownProjects: [],
  renderProject: () => null,
  runningSessionIds: new Set(),
  attachedSessionIds: new Set(),
  notifications: new Set(),
  onSessionClick: vi.fn(),
  onAction: vi.fn(),
  onRename: vi.fn(),
  onTogglePin: vi.fn(),
  onReorder: vi.fn(),
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it('reports the current sorting and row style of the pinned display menu', async () => {
  render(<PinnedSection {...props} />);
  const openMenu = async () => {
    fireEvent.keyDown(screen.getByRole('button', { name: 'ccAgent.sidebar.viewStyle' }), { key: 'Enter' });
    await screen.findByRole('menu');
  };
  await openMenu();
  expect(screen.getAllByRole('group').map((group) => [
    document.getElementById(group.getAttribute('aria-labelledby') ?? '')?.textContent,
    within(group).getAllByRole('menuitemradio').map((row) => [row.textContent, row.getAttribute('aria-checked')]),
  ])).toEqual([
    ['ccAgent.sidebar.filterSortByHeading', [
      ['ccAgent.sidebar.filterSortBy.manual', 'false'],
      ['ccAgent.sidebar.filterSortBy.activity', 'true'],
    ]],
    ['ccAgent.sidebar.displayHeading', [
      ['ccAgent.sidebar.viewStyleList', 'false'],
      ['ccAgent.sidebar.viewStyleCard', 'false'],
      ['ccAgent.sidebar.viewStyleListWide', 'true'],
    ]],
  ]);
  expect(screen.getByRole('group', { name: 'ccAgent.sidebar.filterSortByHeading' }).hasAttribute('aria-label')).toBe(false);
  expect(screen.getByRole('group', { name: 'ccAgent.sidebar.displayHeading' }).hasAttribute('aria-label')).toBe(false);
  fireEvent.click(screen.getByRole('menuitemradio', { name: 'ccAgent.sidebar.filterSortBy.manual' }));
  expect(props.onSortByChange).toHaveBeenCalledWith('manual');
  await openMenu();
  fireEvent.click(screen.getByRole('menuitemradio', { name: 'ccAgent.sidebar.viewStyleList' }));
  expect(view.setMode).toHaveBeenCalledWith('text');
});

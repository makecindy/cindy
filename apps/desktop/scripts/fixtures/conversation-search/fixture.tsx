import { groupSessions } from '../../../src/renderer/features/cc-agent/lib/projectGrouping';
import { fuzzyFilterAndRank } from '../../../src/renderer/features/cc-agent/lib/fuzzyMatch';
import { forbid, mountPage, subscription } from '../../ui-page/harness';
import {
  ConversationSearchBox,
  SearchResultsBody,
  useConversationSearch,
  type SearchResultTaskMenuActions,
} from '../../../src/renderer/features/cc-agent/sidebar/ConversationSearchBox';
import { SidebarInlineSearch } from '../../../src/renderer/features/cc-agent/sidebar/SidebarInlineSearch';
import {
  buildFallbackSessionFromSearchSummary,
  createSearchResultTaskMenuActions,
} from '../../../src/renderer/features/cc-agent/sidebar/SearchResultTaskMenu';
import type { ConversationSearchResultItem } from '../../../src/shared/conversationSearch';

const tags = [
  { id: 'important', name: 'Important', nameCustomized: true, color: 'red' as const, favoriteOrder: null, revision: 1 },
  { id: 'later', name: 'Later', nameCustomized: true, color: 'blue' as const, favoriteOrder: null, revision: 1 },
];
const results: ConversationSearchResultItem[] = [
  { title: 'Searchable labels', tags },
  { title: 'Search a very long task title that should truncate before hiding its labels', tags },
  { title: 'Search without labels', tags: [] },
  { title: 'Search from an older host' },
].map((row, index) => ({
  session: {
    id: `fixture-${index}`, ...row,
    workingDir: index === 0 ? '/projects/research' : null, workspaceKind: 'dialogue', agentKind: 'cc', status: 'active',
    userSendAt: null, updatedAt: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z',
    _count: { messages: 2 },
  },
  matchKind: 'title', titleMatchIndices: [0, 1, 2, 3, 4, 5], titleScore: 1,
  contentHit: null, contentHits: [], rankScore: 1,
}));

const emojiQuery = '🚀';
const emojiResults = fuzzyFilterAndRank(
  ['📌 发布计划 🚀', '🙂 周报 🪀', '🚀 新版本上线'],
  emojiQuery,
  title => title,
).map(({ item: title, indices, score }, index) => ({
  ...results[2],
  session: { ...results[2].session, id: `emoji-${index}`, title },
  titleMatchIndices: indices,
  titleScore: score,
}));

const pathHighlightResults = [
  ['adjacent', '/😀/AaAa/İ/AbCd'],
  ['scattered', '/A-a-A-a-A-a-A-a-A/keep-end'],
].map(([id, workingDir]) => ({
  ...results[0],
  session: { ...results[0].session, id, workingDir },
  titleMatchIndices: [],
}));

const companionResult: ConversationSearchResultItem = {
  session: {
    id: 'fixture-companion',
    title: 'Search teammate private chat',
    workingDir: null,
    workspaceKind: 'dialogue',
    agentKind: 'pi',
    status: 'active',
    source: 'bot',
    userSendAt: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    _count: { messages: 2 },
    companion: { id: 'bot-1', name: 'Melody', role: 'canonical', readOnly: false },
  },
  matchKind: 'title',
  titleMatchIndices: [0, 1, 2, 3, 4, 5],
  titleScore: 1,
  contentHit: null,
  contentHits: [],
  rankScore: 0.9,
};

const contextMenuResults: ConversationSearchResultItem[] = [...results, companionResult];
const liveById = new Map(
  contextMenuResults.map((row) => [
    row.session.id,
    buildFallbackSessionFromSearchSummary(row.session),
  ]),
);

const filterProjectNames = ['cindy-demo', 'design-system', ...Array.from({ length: 16 }, (_, i) => `demo-project-${i + 1}`)];
const filterProjects = groupSessions(filterProjectNames.map(name => ({
  ...buildFallbackSessionFromSearchSummary(results[0].session),
  id: `fixture-${name}`, workingDir: `/projects/${name}`, workspaceKind: 'project', userSendAt: results[0].session.updatedAt,
}))).projects;

const fixtureTaskMenu: SearchResultTaskMenuActions = createSearchResultTaskMenuActions({
  resolveSession: (summary) => liveById.get(summary.id) ?? null,
  onAction: forbid('taskMenu.onAction'),
  onRename: forbid('taskMenu.onRename'),
  onTogglePin: forbid('taskMenu.onTogglePin'),
  onMoveSession: forbid('taskMenu.onMoveSession'),
  projectOptions: [],
});

const noProjects: [] = [];
function InlineSearchRow() {
  const search = useConversationSearch({ enabled: true, navigate: () => {}, allKnownProjects: noProjects });
  return (
    <div className="p-3">
      <div data-row="above" className="h-8" />
      <SidebarInlineSearch search={search} allKnownProjects={noProjects} openSignal={0} />
      <div data-row="below" className="h-8" />
    </div>
  );
}

mountPage({
  route: '/',
  host: {
    sidebarSettings: {
      loadSnapshot: () => ({ dataOwnerId: null, ownerGeneration: 0, pinnedOrderIsAuthoritative: true,
        pinnedOrder: [], hiddenProjectKeys: [], hiddenMainViewGhostIds: [] }),
      onPinnedOrderChanged: subscription('pinnedOrder'),
      onHiddenProjectKeysChanged: subscription('hiddenProjects'),
    },
    ghosts: {
      listSync: () => ({ ghosts: [] }),
      onChanged: subscription('installedGhosts'),
      runtimePlugins: async () => ({}),
      listControlPointCandidates: async () => [],
    },
    sharedTask: {
      host: async () => ({ available: false, detail: null }),
    },
    localDb: {
      taskTags: {
        execute: async () => ({
          tags,
          sessions: results.map((row) => ({
            sessionId: row.session.id,
            tags: row.session.tags ?? [],
          })),
        }),
      },
    },
    worktreeRemovalPreview: async () => ({ hasWorktree: false, dirty: false }),
    maker: {
      openSessionInNewWindow: forbid('maker.openSessionInNewWindow'),
    },
  },
  render: (ctx) => ctx.case.startsWith('inline') ? <InlineSearchRow /> : ctx.case === 'pinned-filter' ? (
    <ConversationSearchBox navigate={() => {}} allKnownProjects={filterProjects} allowedSessionIds={[]}
      hiddenProjectKeys={new Set()} defaultOpen />
  ) : (
    <SearchResultsBody
      trimmed={ctx.case === 'emoji-titles' ? emojiQuery : ctx.case === 'path-highlights' ? 'a İ abc bcd' : 'Search'}
      status="done"
      results={
        ctx.case === 'many-tags'
          ? results.map((row) => ({
              ...row,
              session: {
                ...row.session,
                tags: Array.from({ length: 32 }, (_, index) => ({
                  ...tags[index % 2],
                  id: `tag-${index}`,
                  name: `Tag ${index}`,
                })),
              },
            }))
          : ctx.case === 'context-menu'
            ? contextMenuResults
            : ctx.case === 'emoji-titles' ? emojiResults
              : ctx.case === 'path-highlights' ? pathHighlightResults : results
      }
      taskMenu={ctx.case === 'context-menu' ? fixtureTaskMenu : undefined}
      onSelect={(item) => {
        document.body.dataset.selectedSession = item.session.id;
      }}
    />
  ),
});

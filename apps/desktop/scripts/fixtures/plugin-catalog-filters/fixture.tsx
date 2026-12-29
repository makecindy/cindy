import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { mountPage, type UiPageContext } from '../../ui-page/harness';
import { GhostPluginCard, MarketPluginCard } from '../../../src/renderer/features/plugin/GhostPluginPage';
import { PluginCatalogView } from '../../../src/renderer/features/plugin/PluginCatalogView';
import { emptyPluginBrowserCache, type PluginBrowserCache } from '../../../src/renderer/features/plugin/PluginCatalogBrowser';
import type { PluginCatalogFilter } from '../../../src/renderer/features/plugin/lib/pluginMarketPresentation';
import type { PluginMarketItem, PluginMarketPage, PluginMarketQuery } from '../../../src/shared/pluginMarket';
import duneWallpaper from '../../../src/renderer/assets/wallpapers/thumbnails/dune-dawn.webp';

const noop = () => {};
const base: PluginMarketItem = {
  pluginId: 'fixture-0', ghostId: 'fixture', namespace: null, name: 'Fixture', description: '',
  author: 'Cindy', publisherKind: 'official', scope: 'public', sourceType: 'server',
  sourceMarketName: null, organizationId: null, defaultInstall: false,
  releaseId: 'fixture-release', version: '1.0.0', publishedAt: '2026-11-09T00:00:00Z',
  icon: null, installState: 'not-installed', enabled: null,
};
const official: Array<[string, string]> = [
  ['GitLab', 'Work with the GitLab projects, merge requests and pipelines you can access.'],
  ['Notion', 'Search and read pages, query data sources and update page content.'],
  ['GitHub', 'Search repositories, review pull requests and manage issues.'],
  ['Google Drive', 'Find, read and organize the files in your drive.'],
];
const community: Array<[string, string]> = [
  ['ntfy', 'Send notifications to your phone and desktop.'],
  ['Weekly Report', 'Draft a weekly report from your tasks and calendar.'],
  ['Pixel Stickers', 'Post expressions anywhere on your desktop.'],
  ['Markdown Tables', 'Turn copied spreadsheets into Markdown tables.'],
];
const team: Array<[string, string]> = [
  ['XD Atlassian', 'Query and update Jira issues and Confluence pages.'],
  ['XD Feishu', 'Read and write Feishu documents, sheets and calendars.'],
  ['Budget Board', 'Review purchase requests and team budgets.'],
  ['Release Desk', 'Follow builds and release approvals for your team.'],
];
const items = [
  ...official.map(([name, description], index) => ({ ...base, pluginId: `official-${index}`, ghostId: `official-${index}`, name, description })),
  ...community.map(([name, description], index) => ({ ...base, pluginId: `community-${index}`, ghostId: `community-${index}`,
    name, description, publisherKind: 'personal' as const })),
  ...team.map(([name, description], index) => ({ ...base, pluginId: `team-${index}`, ghostId: `team-${index}`, name, description,
    scope: 'organization' as const, organizationId: 'fixture-team', author: 'XD' })),
];

const recommendations = items.slice(0, 3);
const added: PluginMarketItem[] = [
  { ...base, pluginId: 'added-0', ghostId: 'added-0', name: '飞书', description: '连接飞书账号后读写云文档、多维表格、消息和日历。',
    organizationAdopted: true, installState: 'installed', enabled: true },
  { ...base, pluginId: 'added-1', ghostId: 'added-1', name: '周报助手', description: '根据任务和日历起草周报。',
    publisherKind: 'personal', organizationAdopted: true },
];

function page(input: PluginMarketQuery, enterprise: boolean, teamAdded = false): Promise<PluginMarketPage> {
  if (input.cursor) return new Promise(() => {});
  const rows = [...(teamAdded ? added : []), ...items].filter(item => enterprise || item.scope !== 'organization').filter(item =>
    input.scope === 'public' ? item.scope === 'public'
      : input.scope === 'organization' ? item.scope === 'organization' || item.organizationAdopted === true : true);
  return Promise.resolve({
    items: rows, nextCursor: 'more', unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [],
    sort: input.sort === 'default' ? 'updated' : input.sort,
    sorts: [{ key: 'updated', label: '最近更新' }, { key: 'trending', label: '最近热门' }, { key: 'downloads', label: '最多下载' }],
    counts: enterprise
      ? { all: 150, public: 122, official: 33, community: 89, organization: 28, personal: 0, custom: 0,
        ...(teamAdded ? { organizationAdopted: added.length } : {}) }
      : { all: 122, public: 122, official: 33, community: 89, organization: 0, personal: 0, custom: 0 },
  });
}

function Fixture({ ctx }: { ctx: UiPageContext }) {
  const { t } = useTranslation();
  const order = useRef({ ids: recommendations.map(item => item.pluginId) });
  const enterprise = ctx.case !== 'personal';
  const installed = ctx.case === 'installed-wallpaper';
  const searching = ctx.case.endsWith('search');
  const [scope, setScope] = useState<PluginCatalogFilter>(ctx.case.endsWith('team') || ctx.case === 'enterprise-team-added' ? 'organization' : 'all');
  const [query, setQuery] = useState(searching ? 'Git' : '');
  const [total, setTotal] = useState<number | null>(null);
  const cacheRef = useRef<PluginBrowserCache>(emptyPluginBrowserCache());
  const scrollRef = useRef<HTMLElement | null>(null);
  const tabsRef = useRef<HTMLDivElement | null>(null);
  return (
    <div className="h-screen">
      <PluginCatalogView catalog={{
        query, onQueryChange: setQuery, searchScope: scope, onSearchScope: setScope,
        scrollRef, onScroll: noop, tabsRef, tab: installed ? 'installed' : 'market', onSelectTab: noop,
        target: ctx.case.endsWith('-wallpaper') ? { computer: {
          selected: null, onSelect: noop, directory: { candidates: [], target: undefined, online: true, relayOnline: false },
        } } : {}, installedTotal: installed ? items.length : 6, installedCount: searching ? 0 : undefined,
        installedGrid: installed ? { count: items.length, renderItem: index => {
          const item = items[index]!;
          return <GhostPluginCard item={{ id: item.ghostId, name: item.name, description: item.description, enabled: true }}
            marketItem={item} onPrimary={noop} onManage={noop} />;
        } } : undefined,
        recommendations: ctx.case === 'recommendations-wallpaper' ? {
          loading: false, active: true, busy: false, items: recommendations, order: order.current,
          shuffle: { title: t('settings.ghosts.page.todayRecommendations'), label: t('newChat.homeSuggestions.shuffle'),
            candidates: recommendations, onChange: noop },
          renderItem: (item, featured, deck) => <MarketPluginCard compact featured={featured} item={item}
            recommendationDeck={deck} busy={false} onSelect={noop} onInstall={noop} onIconLoadError={noop} />,
        } : undefined,
        market: {
          cacheRef, ownerKey: 'fixture', revision: '1', scope, onScope: setScope,
          showOrganization: enterprise, visible: !installed, total,
          onCounts: counts => { if (!query.trim()) setTotal(counts?.all ?? null); },
          loadPage: input => page(input, enterprise, ctx.case === 'enterprise-team-added'),
          renderItem: (item, metric) => <MarketPluginCard item={item} metric={metric} busy={false}
            onSelect={noop} onInstall={noop} onIconLoadError={noop} />,
        },
      }} />
    </div>
  );
}

mountPage({ route: '/plugins', render: ctx => {
  if (ctx.case.endsWith('-wallpaper')) {
    document.documentElement.style.setProperty('--app-wallpaper-image', `url("${duneWallpaper}")`);
    document.documentElement.style.setProperty('--app-wallpaper-veil', '35%');
    document.documentElement.dataset.wallpaperActive = 'true';
  }
  return <Fixture ctx={ctx} />;
} });

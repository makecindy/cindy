import { useState } from 'react';
import { mountPage, subscription } from '../../ui-page/harness';
import type { InstalledGhost } from '../../../src/shared/ghost';
import type { PluginMarketDetail, PluginReviewTarget } from '../../../src/shared/pluginMarket';
import { setDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import { ChatSessionFileProvider } from '../../../src/renderer/components/chat/ChatSessionFileContext';
import { GhostFulfillmentContext, GhostSummonCard } from '../../../src/renderer/components/chat/GhostSummonCard';
import { MarketPluginDetailView } from '../../../src/renderer/features/plugin/MarketPluginDetailView';
import { GhostPluginDetailView } from '../../../src/renderer/features/plugin/GhostPluginDetailView';
import { GhostPluginCard, MarketPluginCard } from '../../../src/renderer/features/plugin/GhostPluginPage';
import { toGhostPluginDetail, toGhostPluginListItem } from '../../../src/renderer/features/plugin/lib/ghostPluginViewModel';
import contract from '../../../../../packages/plugin-protocol/src/__tests__/fixtures/plugin-review-contract-v1.json';

const noop = () => {};
const detailMode = (name: string) => name === 'default' ? 'card' : name.replace(/(?:-(?:narrow|loading|motion|reduced|submit|detail))+$/, '');
const pluginId = `c${'a'.repeat(24)}`;
const serverRoot = 'https://plugins.example.invalid';
const reviewSource = { serverRoot, ownerKey: 'fixture-owner' };
const noRatings = { average: null, count: 0, distribution: { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 } };
const moderatedReviewText = '这一版搜索结果更清楚了。切换仓库后，希望能保留刚才的筛选条件。';
const publishedReview = { ...contract.created.review, id: 'fixture-published-review', stars: 4,
  text: '查功能入口很方便，下载之后就能用。', anonymous: false, author: { label: 'Example User', avatarUrl: null } };
const publishedSummary = { ...noRatings, average: 4, count: 1, distribution: { ...noRatings.distribution, '4': 1 } };
const ghosts: InstalledGhost[] = ['example-search', 'example-repository'].map((id, index) => ({
  manifest: { schemaVersion: 3, id, name: index ? 'Repository' : 'Search', version: index ? '2.0.0' : '1.0.0', kind: 'chip', entry: 'main.js',
    description: '插件评分与评价的验收样本' },
  instanceKey: `_root__${id}`, namespace: null, namespaceState: 'confirmed', dir: `/fixture/_ns/_root/${id}`, enabled: false,
  publishingSource: { kind: 'public-market', pluginId }, approval: { state: 'approved', revision: 'fixture-approval' },
}));
const detail: PluginMarketDetail = {
  pluginId, ghostId: ghosts[0].manifest.id, namespace: null, name: 'Search', author: null, publisherKind: 'personal',
  description: '插件评分与评价的验收样本', sourceType: 'server', sourceMarketName: null, scope: 'public', organizationId: null,
  defaultInstall: false, releaseId: 'fixture-release', version: '1.0.0', publishedAt: '2026-11-17T00:00:00.000Z', icon: null,
  installState: 'installed', enabled: false, manifest: ghosts[0].manifest, downloadStatistics: { requestCount: '1248' },
  usageStatistics: { usageCount: '24', usageCountLast7Days: '7', asOf: '2026-11-17T00:00:00.000Z' },
  ratingStatistics: contract.created.summary, reviewSource,
};
setDataOwnerGeneration('fixture-owner', 1);

function InstalledReviewShortcut({ update }: { update: boolean }) {
  const [view, setView] = useState<'list' | 'reviews' | 'detail'>('list');
  const ghost = { ...ghosts[0], enabled: true };
  const market = { ...detail, enabled: true, ratingStatistics: publishedSummary };
  if (view === 'list') return <div className="plugin-management-layout-root">
    <GhostPluginCard item={{ ...toGhostPluginListItem(ghost), canUse: true }}
      updateVersion={update ? '1.1.0' : undefined} onUpdate={noop}
      marketItem={market} onPrimary={noop} onManage={() => setView('detail')} onReviews={() => setView('reviews')} />
  </div>;
  return <GhostPluginDetailView ghost={ghost} detail={toGhostPluginDetail(ghost)} marketItem={market}
    onShowDetails={view === 'reviews' ? () => setView('detail') : undefined}
    panelStatus={null} toggleDisabled={false} onBack={() => setView('list')} onToggle={noop} onUse={noop}
    onUpdate={noop} onUpdateFromFile={noop} onUninstall={noop} />;
}

void mountPage({
  route: '/plugins',
  host: ctx => {
    const mode = detailMode(ctx.case);
    const accountFree = mode === 'account-free';
    const status = mode === 'pending-review' ? 'pending' : mode === 'rejected-review' ? 'rejected' : null;
    let review = mode === 'empty' || mode === 'shortcut' || accountFree ? null : status
      ? { ...contract.created.review, text: moderatedReviewText, textModerationStatus: status }
      : contract.created.review;
    const otherReviews = status === 'pending' || mode === 'shortcut' || accountFree ? [publishedReview] : [];
    let summary = mode === 'empty' || status === 'rejected' ? noRatings : otherReviews.length ? publishedSummary : contract.created.summary;
    const counters = { target: 0, mine: 0, writes: 0, public: 0 };
    const paged = ctx.case.startsWith('installed-paged');
    const samples = paged ? Array.from({ length: 25 }, (_, index) => ({
      ...contract.created.review, id: 'demo-' + index, stars: 5 as const,
      text: '可以直接追踪调用入口和相关提交，切换仓库时也能保留阅读位置。',
      anonymous: index % 2 === 1,
      author: { label: index % 2 ? '用户' : '林柏', avatarUrl: null },
      updatedAt: new Date(Date.UTC(2026, 10, 19 - index)).toISOString(),
    })) : [];
    let finishMine: (() => void) | undefined;
    Object.assign(window, { __ratingFixture: counters, __ratingFinishMine: () => finishMine?.() });
    return {
      ghosts: { listSync: () => ({ ghosts }), onChanged: subscription('ghostsChanged'), listBackgroundTasks: async () => ({ items: [] }) },
      pluginMarket: {
        reviewTarget: async (request: { instanceId?: string; pluginId?: string }): Promise<PluginReviewTarget> => {
          counters.target++;
          return { ...reviewSource, pluginId: request.pluginId ?? (request.instanceId?.includes('repository') ? `c${'b'.repeat(24)}` : pluginId),
            installedVersion: mode === 'market' ? null : request.instanceId?.includes('repository') ? '2.0.0' : '1.0.0',
            ...(accountFree ? { canReadOwnReview: false } : {}) };
        },
        myReview: async (target: PluginReviewTarget) => {
          counters.mine++;
          if (ctx.case.includes('-loading')) await new Promise<void>(resolve => { finishMine = resolve; });
          return { review: target.pluginId === pluginId ? review : null, authorPreview: { label: 'Example User', avatarUrl: null } };
        },
        reviews: async (_target: PluginReviewTarget, cursor: string | null) => {
          counters.public++;
          if (paged) return { items: cursor ? samples.slice(19) : samples.slice(0, 20),
            nextCursor: cursor ? null : 'next-20', summary: { average: 5, count: 25, distribution: { '1': 0, '2': 0, '3': 0, '4': 0, '5': 25 } } };
          if (status || accountFree) return { items: otherReviews, nextCursor: null, summary };
          return { items: review ? [review, ...otherReviews] : otherReviews, nextCursor: null, summary };
        },
        putMyReview: async (target: PluginReviewTarget, input: { anonymous: boolean; stars: 1 | 2 | 3 | 4 | 5; text: string }) => {
          counters.writes++;
          const distribution = { ...summary.distribution };
          const count = summary.count + (review ? 0 : 1);
          if (review) distribution[review.stars]--;
          distribution[input.stars]++;
          review = { ...contract.created.review, ...input, version: target.installedVersion ?? '1.0.0',
            author: { label: input.anonymous ? 'Anonymous' : 'Example User', avatarUrl: null }, updatedAt: '2026-11-17T01:00:00.000Z' };
          const total = Object.entries(distribution).reduce((sum, [stars, votes]) => sum + Number(stars) * votes, 0);
          summary = { average: total / count, count, distribution };
          return { review, summary };
        },
      },
    };
  },
  render: ctx => { const mode = detailMode(ctx.case); return <div className="h-full min-w-0 bg-[var(--surface)] text-[var(--text-primary)]">
    <p className="px-4 pt-3 text-11 text-[var(--text-tertiary)]">验收样本 · 模拟评价数据</p>
    {['card', 'multi'].includes(mode) ? <div className="mx-auto max-w-[600px] p-4">
      <ChatSessionFileProvider value={{ sessionId: 'fixture-session', workingDir: '', origin: { kind: 'local' }, localConfirmed: true }}>
        <GhostFulfillmentContext.Provider value={new Map([['fixture-message', { ghostIds: new Set(mode === 'multi' ? ghosts.map(g => g.instanceKey!) : [ghosts[0].instanceKey!]),
          pendingGhostIds: new Set([ghosts[0].instanceKey!]), running: true }]])}>
          <GhostSummonCard directive={{ kind: 'semantic', ghostIds: [ghosts[0].instanceKey!] }} messageClientId="fixture-message" running />
        </GhostFulfillmentContext.Provider>
      </ChatSessionFileProvider>
    </div> : mode === 'list' ? <div className="grid gap-3 p-4 min-[640px]:grid-cols-2">
      {[detail, { ...detail, pluginId: 'without-rating', name: 'No ratings', ratingStatistics: undefined }].map(item => <MarketPluginCard key={item.pluginId} item={item} busy={false} onSelect={noop} onInstall={noop} onIconLoadError={noop} />)}
    </div> : mode.startsWith('shortcut') ? <InstalledReviewShortcut update={mode === 'shortcut-update'} />
      : mode === 'market' ? <MarketPluginDetailView detail={{ ...detail, installState: 'not-installed' }} busy={false}
      onBack={noop} onInstall={ctx.case.includes('-detail') ? noop : undefined} onIconLoadError={noop} />
      : <GhostPluginDetailView ghost={ghosts[0]} detail={toGhostPluginDetail(ghosts[0])}
          marketItem={mode === 'empty' || mode === 'rejected-review' ? { ...detail, ratingStatistics: noRatings }
            : mode === 'pending-review' || mode === 'account-free' ? { ...detail, ratingStatistics: publishedSummary } : detail}
          panelStatus={null} toggleDisabled={false} onBack={noop} onToggle={noop} onUse={noop} onUpdate={noop} onUpdateFromFile={noop} onUninstall={noop} />}
  </div>; },
});

import { useState } from 'react';
import { mountPage } from '../../ui-page/harness';
import { useTranslation } from 'react-i18next';
import { GhostPluginCard, MarketPluginCard } from '../../../src/renderer/features/plugin/GhostPluginPage';
import { GhostPluginDetailView, PluginDetailHeader } from '../../../src/renderer/features/plugin/GhostPluginDetailView';
import { MarketPluginDetailView } from '../../../src/renderer/features/plugin/MarketPluginDetailView';
import type { InstalledGhost } from '../../../src/shared/ghost';
import { toGhostPluginDetail, toGhostPluginListItem } from '../../../src/renderer/features/plugin/lib/ghostPluginViewModel';
import type { PluginMarketItem } from '../../../src/shared/pluginMarket';
import taptapIcon from './assets/taptap-cli.png?url';
import notionIcon from './assets/notion.png?url';
import simulatorIcon from './assets/simulator.png?url';

const noop = () => {};
const official: PluginMarketItem = {
  pluginId: 'fixture-official', ghostId: 'github', namespace: null, name: 'GitHub',
  description: 'Search repositories, review pull requests and manage issues.',
  author: 'Cindy', publisherKind: 'official', scope: 'public', sourceType: 'server',
  sourceMarketName: null, organizationId: null, defaultInstall: false,
  releaseId: 'fixture-release', version: '1.0.0', publishedAt: '2026-11-09T00:00:00Z',
  icon: null, installState: 'not-installed', enabled: null,
  downloadStatistics: { requestCount: '12480' },
};
const community: PluginMarketItem = { ...official, pluginId: 'fixture-community', ghostId: 'ntfy',
  name: 'ntfy', author: 'PRIVATE_AUTHOR', publisherKind: 'personal',
  description: 'Send notifications to your devices.', downloadStatistics: { requestCount: '0' } };
const team: PluginMarketItem = { ...official, pluginId: 'fixture-team', ghostId: 'xd-atlassian',
  name: 'XD Atlassian', scope: 'organization', organizationId: 'fixture-team', author: 'XD',
  description: 'Work with Jira issues and Confluence pages.' };
const custom: PluginMarketItem = { ...official, pluginId: 'fixture-custom', ghostId: 'cindy-ping',
  name: 'Cindy Ping', sourceType: 'git-market', sourceMarketName: 'My marketplace',
  description: 'Post expressions anywhere on your desktop.', downloadStatistics: undefined };
const teamAddedOfficial: PluginMarketItem = { ...official, pluginId: 'fixture-team-added', ghostId: 'feishu', name: '飞书',
  description: '连接飞书账号后读写云文档、多维表格、消息和日历。', organizationAdopted: true, installState: 'installed', enabled: true };
const teamAddedCommunity: PluginMarketItem = { ...community, pluginId: 'fixture-team-added-community', ghostId: 'weekly-report',
  name: '周报助手', description: '根据任务和日历起草周报。', organizationAdopted: true, downloadStatistics: { requestCount: '860' } };
const recommendations = [official,
  { ...official, pluginId: 'fixture-notion', ghostId: 'notion', name: 'Notion',
    description: 'Search and update your workspace.', downloadStatistics: { requestCount: '3201' } },
  { ...official, pluginId: 'fixture-long', ghostId: 'google-drive',
    name: 'Google Drive with an intentionally long plugin name',
    description: 'Find and organize your files.', downloadStatistics: { requestCount: '10934' } }];

const previewRecommendations: PluginMarketItem[] = [
  { ...official, pluginId: 'fixture-taptap', ghostId: 'taptap-cli', name: 'TapTap CLI',
    description: 'TapTap 开发者业务插件：调用本机已安装的官方 taptap-cli，处理登录、身份与开发者业务。',
    downloadStatistics: { requestCount: '4041' }, icon: {
      url: taptapIcon, mimeType: 'image/png', sha256: '1'.repeat(64), sizeBytes: 9030, expiresAt: '2099-01-01T00:00:00.000Z',
    } },
  { ...official, pluginId: 'fixture-notion', ghostId: 'cindy-notion', name: 'Notion',
    description: '连接你的 Notion 工作区，搜索和读取页面、查询 data source，并创建或更新页面内容。',
    downloadStatistics: { requestCount: '573' }, icon: {
      url: notionIcon, mimeType: 'image/png', sha256: '2'.repeat(64), sizeBytes: 76525, expiresAt: '2099-01-01T00:00:00.000Z',
    } },
  { ...official, pluginId: 'fixture-simulator', ghostId: 'baguette-simulator', name: '设备模拟器',
    description: '在统一设备列表和任务侧栏中查看、操作 iPhone、iPad、Apple TV、Vision Pro 等设备。',
    downloadStatistics: { requestCount: '5255' }, icon: {
      url: simulatorIcon, mimeType: 'image/png', sha256: '3'.repeat(64), sizeBytes: 15074, expiresAt: '2099-01-01T00:00:00.000Z',
    } },
];

const byokFixture: InstalledGhost = {
  manifest: {
    schemaVersion: 3, kind: 'chip', id: 'byok-fixture-engine', name: 'BYOK 联调插件',
    version: '1.0.2', description: '仅供本机 BYOK 主流程验证', entry: 'main.js',
    harnesses: [{ id: 'test-engine', name: 'BYOK 联调引擎', protocol: 'acp', entry: 'engine.cjs',
      byokModelRelay: { protocol: 'anthropic-messages' } }],
  },
  dir: '/fixtures/byok-fixture-engine', namespace: 'acme', namespaceState: 'confirmed',
  enabled: true, approval: { state: 'approved', revision: 'fixture' },
  byokManagedBy: ['Acme AI'],
};
const teamFixture: InstalledGhost = {
  ...byokFixture, byokManagedBy: undefined,
  manifest: { ...byokFixture.manifest, id: 'team-tool-fixture', name: '团队查询工具', description: '查询团队记录。',
    tools: [{ name: 'lookup', description: 'Look up a record.' }] },
};

const reconnectFixture: InstalledGhost = {
  ...teamFixture, namespace: null,
  manifest: { ...teamFixture.manifest, id: 'jira-fixture', name: 'Jira', description: '查询和更新 Jira 事项。' },
  oauthReauthorizationSuggested: {},
};
const reusedReconnectFixture: InstalledGhost = {
  ...reconnectFixture,
  manifest: { ...reconnectFixture.manifest, id: 'weekly-report-fixture', name: '周报助手', description: '根据 Jira 事项起草周报。' },
  oauthReauthorizationSuggested: { sourcePluginName: 'Jira' },
};

function ReconnectSuggestedFixture() {
  const { t } = useTranslation();
  const [opened, setOpened] = useState<InstalledGhost | null>(null);
  if (opened) return <GhostPluginDetailView ghost={null} detail={toGhostPluginDetail(opened)}
    panelStatus={null} onBack={() => setOpened(null)} onToggle={noop} onUse={noop} onUpdate={noop}
    onUpdateFromFile={noop} onUninstall={noop} toggleDisabled={false} />;
  return <main className="mx-auto min-w-0 max-w-[944px] p-6">
    <h2 className="mb-4 text-20 font-medium text-[var(--text-primary)]">{t('settings.ghosts.page.installedSection')}</h2>
    {[reconnectFixture, reusedReconnectFixture].map(ghost => <GhostPluginCard key={ghost.manifest.id}
      item={toGhostPluginListItem(ghost)} onManage={() => setOpened(ghost)} onPrimary={noop} />)}
  </main>;
}

function ByokManagedFixture({ unbound = false }: { unbound?: boolean }) {
  const { t } = useTranslation();
  const [detailOpen, setDetailOpen] = useState(unbound);
  const ghost = unbound ? { ...byokFixture, byokManagedBy: undefined, byokBindingRequired: true as const } : byokFixture;
  if (detailOpen) return <GhostPluginDetailView ghost={null} detail={toGhostPluginDetail(ghost)}
    panelStatus={null} onBack={() => setDetailOpen(false)} onToggle={noop} onUse={noop} onUpdate={noop}
    onUpdateFromFile={noop} onUninstall={noop} toggleDisabled={false} />;
  return <main className="mx-auto min-w-0 max-w-[944px] p-6">
    <h2 className="mb-4 text-20 font-medium text-[var(--text-primary)]">{t('settings.ghosts.page.installedSection')}</h2>
    <GhostPluginCard item={toGhostPluginListItem(ghost)} onManage={() => setDetailOpen(true)} onPrimary={noop} />
    <GhostPluginCard item={toGhostPluginListItem(teamFixture)} onManage={noop} onPrimary={noop} />
  </main>;
}

function PluginIdentityFixture({ mode }: { mode: string }) {
  const { t } = useTranslation();
  const recommended = mode === 'preview' ? previewRecommendations : recommendations;
  const detailPending = mode.startsWith('detail-loading');
  const pending = mode === 'install-loading';
  if (mode.startsWith('reconnect-suggested')) return <ReconnectSuggestedFixture />;
  if (mode === 'byok-managed' || mode === 'byok-unbound') return <ByokManagedFixture unbound={mode === 'byok-unbound'} />;
  if (mode === 'team-added-detail') return <MarketPluginDetailView detail={{ ...teamAddedOfficial, installState: 'not-installed', enabled: null, manifest: {
    schemaVersion: 3, id: 'feishu', name: '飞书', version: '1.0.0', kind: 'chip', entry: 'main.js',
  } }} busy={false} onBack={noop} onInstall={noop} onIconLoadError={noop} />;
  if (mode === 'team-added') return <main className="mx-auto min-w-0 max-w-[944px] p-6">
    <section>
      <h2 className="mb-4 text-20 font-medium text-[var(--text-primary)]">{t('settings.ghosts.page.marketSection')}</h2>
      <div className="grid grid-cols-1 gap-3 min-[640px]:grid-cols-2">
        {[{ ...teamAddedOfficial, installState: 'not-installed' as const, enabled: null }, teamAddedCommunity, official, team].map(item => <MarketPluginCard key={item.pluginId}
          item={item} busy={false} onSelect={noop} onInstall={noop} onIconLoadError={noop} />)}
      </div>
    </section>
    <section className="mt-6">
      <h2 className="mb-4 text-20 font-medium text-[var(--text-primary)]">{t('settings.ghosts.page.installedSection')}</h2>
      <div className="grid grid-cols-1 gap-3">
        <GhostPluginCard item={{ id: 'feishu', name: '飞书', description: teamAddedOfficial.description ?? '', enabled: true,
          origin: 'public', publisherKind: 'official', organizationAdopted: true }} marketItem={teamAddedOfficial} onPrimary={noop} onManage={noop} />
        <GhostPluginCard item={{ id: 'github', name: 'GitHub', description: official.description ?? '', enabled: true,
          origin: 'public', publisherKind: 'official' }} marketItem={{ ...official, installState: 'installed', enabled: true }} onPrimary={noop} onManage={noop} />
      </div>
    </section>
  </main>;
  return detailPending
    ? <MarketPluginDetailView detail={community} refreshing busy={false} onBack={noop} onInstall={noop} onIconLoadError={noop} />
    : mode === 'market-detail'
    ? <MarketPluginDetailView detail={{ ...community, manifest: {
      schemaVersion: 3, id: 'ntfy', name: 'ntfy', version: '1.0.0', kind: 'chip', entry: 'main.js',
    } }} busy={false} onBack={noop} onInstall={noop} onIconLoadError={noop} />
    : mode === 'local-detail'
      ? <main className="mx-auto max-w-[824px] p-6"><PluginDetailHeader id="local-report"
        name="Weekly report" description="A plugin developed on this computer."
        origin="local" version="1.0.0" /></main>
      : <main className="mx-auto min-w-0 max-w-[944px] p-6">
        <section>
          <h2 className="mb-4 text-20 font-medium text-[var(--text-primary)]">{t('settings.ghosts.page.todayRecommendations')}</h2>
          <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,220px),1fr))] gap-3">
            {recommended.map(item => <MarketPluginCard compact key={item.pluginId} item={item}
              busy={pending}
              pending={pending && item.pluginId === official.pluginId}
              onSelect={noop} onInstall={noop} onIconLoadError={noop} />)}
          </div>
        </section>
        <section className="mt-6">
          <h2 className="mb-4 text-20 font-medium text-[var(--text-primary)]">{t('settings.ghosts.page.marketSection')}</h2>
          <div className="grid grid-cols-1 gap-3 min-[640px]:grid-cols-2">
            {(mode === 'preview' ? previewRecommendations : [official, community, team, custom]).map(item => <MarketPluginCard key={item.pluginId}
              item={item} busy={pending}
              pending={pending && item.pluginId === official.pluginId}
              onSelect={noop} onInstall={noop} onIconLoadError={noop} />)}
            {mode !== 'preview' ? <GhostPluginCard item={{ id: 'local-report', name: 'Weekly report', description: 'A plugin developed on this computer.', origin: 'local' }}
              onPrimary={noop} onManage={noop} /> : null}
          </div>
        </section>
      </main>;
}

mountPage({ render: ctx => <PluginIdentityFixture mode={ctx.case} /> });

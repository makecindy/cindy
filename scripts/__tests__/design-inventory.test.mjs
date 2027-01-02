import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { matchBareColors } from '../shared/hardcoded-color-match.mjs';
import {
  GENERATED_BEGIN,
  GENERATED_END,
  INVENTORY_REL_PATH,
  VIEW_ENTRY_REL_PATHS,
  RENDERER_INDEX_REL_PATH,
  ROUTER_REL_PATH,
  buildGeneratedSurfaces,
  catalogSurfaces,
  compareGenerated,
  defaultHumanSeed,
  defaultHumanAnnotation,
  ensureHumanRows,
  extractHumanSurfaceIds,
  extractRendererEntries,
  extractRouterFacts,
  extractViewEntries,
  filterInventoryBareColors,
  findOrphanHumanIds,
  formatOrphanReport,
  listLayoutExclusions,
  listRedirectExclusions,
  mergeInventoryDocument,
  normalizeDocEol,
  productionRouterCoverage,
  renderGeneratedBlock,
  renderStatsReport,
  splitInventoryDocument,
  stripJsComments,
} from '../shared/design-inventory.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const INVENTORY_PATH = path.join(ROOT, ...INVENTORY_REL_PATH.split('/'));
const ROUTER_PATH = path.join(ROOT, ...ROUTER_REL_PATH.split('/'));
const RENDERER_INDEX_PATH = path.join(ROOT, ...RENDERER_INDEX_REL_PATH.split('/'));
const CLI_PATH = path.join(ROOT, 'scripts', 'design-inventory.mjs');

function readRouter() {
  return fs.readFileSync(ROUTER_PATH, 'utf8');
}

test('DS-8: every desktop globals.css surface includes its generated token stylesheet', () => {
  const { surfaces } = buildGeneratedSurfaces(ROOT);
  const consumers = surfaces.filter(surface => surface.platform === 'desktop'
    && surface.styleSources.includes('apps/desktop/src/renderer/styles/globals.css'));
  assert.equal(consumers.length, 11);
  for (const surface of consumers) {
    assert.ok(surface.styleSources.includes('apps/desktop/src/renderer/styles/generated/tokens.css'), surface.id);
  }
});

function tinySurface(id = 'desktop.test.surface') {
  return {
    id,
    platform: 'desktop',
    title: '测试面',
    productionEntry: 'fixture',
    reachableComponents: ['FixtureView'],
    styleSources: ['apps/desktop/src/renderer/fixture.tsx'],
    tokenCount: 1,
    bareColors: 2,
    bareRadii: 3,
    routerPaths: ['/fixture'],
  };
}

function renderWithCoverage(surfaces, routerSource, extra = {}) {
  return renderGeneratedBlock(surfaces, {
    generateCommand: 'pnpm design:inventory',
    routerCoverage: productionRouterCoverage(routerSource, extra.catalog ?? catalogSurfaces()),
    redirects: listRedirectExclusions(routerSource),
  });
}

test('stripJsComments: 去掉插在对象字面量里的行注释,不碰 https://', () => {
  const source = `
    {
      // Issue Tracker — 已迁移
      path: 'issues',
      element: <IssueTrackerFeatureLayout />,
    }
    const url = 'https://example.test/agent';
  `;
  const stripped = stripJsComments(source);
  assert.equal(stripped.includes('Issue Tracker'), false);
  assert.equal(stripped.includes("path: 'issues'"), true);
  const urlLine = stripped.split('\n').find((line) => line.includes('const url'));
  assert.equal(urlLine, "    const url = 'https://example.test/agent';");
});

test('extractRouterFacts: 真实 router.tsx 的三类去向逐条钉死', () => {
  const { production, redirects, layouts } = extractRouterFacts(readRouter());

  assert.deepEqual(production.map((row) => `${row.path} ${row.component}`), [
    '/add-account AddAccountLoginPage',
    '/apps/:ghostId GhostMainViewFeatureLayout',
    '/bots BotsHomeView',
    '/bots/:botId BotsHomeView',
    '/bots/:botId/direct/:threadId BotDirectMessageView',
    '/bots/:botId/history/:sessionId BotHistorySessionView',
    '/bots/:botId/session/:sessionId BotSessionView',
    '/bots/groups/:groupId BotGroupChatView',
    '/bots/list BotsListView',
    '/bots/market/:packageId? BotMarketRoute',
    '/bots/remote/:deviceId/:botId RemoteBotSessionView',
    '/bots/remote/:deviceId/:botId/history/:sessionId BotHistorySessionView',
    '/bots/remote/:deviceId/:botId/session/:sessionId RemoteBotSessionView',
    '/bots/roster BotRosterView',
    '/cc-agent/:sessionId CCAgentSessionView',
    '/cc-agent/boot SecondaryWindowBootGate',
    '/cc-agent/files/:sessionId WorkdirBrowseRoute',
    '/cc-agent/new NewMakerDraftRoute',
    '/cc-agent/orca/:sessionId OrcaWorkflowRoute',
    '/cc-agent/scheduled SchedulerPage',
    '/cloud-settings CloudSettingsRoute',
    '/device-settings CloudSettingsRoute',
    '/issues IssueTrackerFeatureLayout',
    '/login LoginPage',
    '/maker-experimental MakerExperimentalView',
    '/messages PeerInboxFeatureLayout',
    '/plugins GhostPluginPage',
    '/settings SettingsView',
    '/sidebar-window SidebarWindowLayout',
    '/skillhub SkillhubLocalLayout',
    '/skillhub/detail SkillhubDetailRoute',
    '/skillhub/local/:kind/global/:name LegacySkillDetailRedirect',
    '/skillhub/local/:kind/project/:projectHash/:name LegacySkillDetailRedirect',
    '/skillhub/local/by-path LegacySkillDetailRedirect',
    '/skillhub/market SkillhubMarketListView',
    '/skillhub/market/:kind/:name LegacySkillDetailRedirect',
    '/skillhub/market/:name LegacySkillDetailRedirect',
    '/skillhub/market/manage/:name LegacySkillDetailRedirect',
  ]);

  assert.deepEqual(redirects.map((row) => `${row.path} -> ${row.to}`), [
    '/ -> (runtime home entry redirect)',
    '/billing -> /settings?tab=billing',
    '/cc-agent -> (runtime session redirect)',
    '/cc-agent/new-dialogue -> /cc-agent/new',
    '/cc-agent/orca/new -> /cc-agent/new',
    '/skillhub -> /skillhub/local',
  ]);

  assert.deepEqual(layouts.map((row) => `${row.path} ${row.component}`), [
    '/ CCAgentFeatureLayout',
    '/ LocalDbGate',
    '/ MainLayout',
    '/ ProtectedRoute',
    '/bots BotsFeatureLayout',
    '/login GuestRoute',
    '/skillhub SkillhubFeatureLayout',
  ]);
});

test('extractRouterFacts: 注释插在 { 与 path 之间仍能抽出;Navigate 不得跨对象绑定', () => {
  const fixture = `
    export const router = createHashRouter([
      {
        // Issue Tracker — 已迁移至 GitHub
        path: 'issues',
        element: <IssueTrackerFeatureLayout />,
      },
      { path: 'scheduled', element: <SchedulerPage /> },
      { path: 'new-dialogue', element: <Navigate to="/cc-agent/new" replace /> },
      { path: 'settings', element: <SettingsView /> },
      { path: 'billing', element: <Navigate to="/settings?tab=billing" replace /> },
    ]);
  `;
  const { production, redirects } = extractRouterFacts(fixture);
  assert.deepEqual(
    production.map((row) => `${row.path}:${row.component}`),
    ['/issues:IssueTrackerFeatureLayout', '/scheduled:SchedulerPage', '/settings:SettingsView'],
  );
  assert.deepEqual(
    redirects.map((row) => `${row.path}->${row.to}`),
    ['/billing->/settings?tab=billing', '/new-dialogue->/cc-agent/new'],
  );
});

test('extractRouterFacts: 嵌套 children 的全路径由结构拼出,不靠前缀表', () => {
  const fixture = `
    export const router = createHashRouter([
      {
        path: '/',
        element: <ProtectedRoute />,
        children: [
          {
            path: 'deep',
            element: <DeepFeatureLayout />,
            children: [
              { index: true, element: <Navigate to="/deep/one" replace /> },
              { path: 'one', element: <DeepOne /> },
              { path: 'nested/:id', element: <DeepNested /> },
            ],
          },
        ],
      },
    ]);
  `;
  const { production, redirects, layouts } = extractRouterFacts(fixture);
  assert.deepEqual(
    production.map((row) => row.path),
    ['/deep', '/deep/nested/:id', '/deep/one'],
  );
  assert.deepEqual(
    redirects.map((row) => `${row.path}->${row.to}`),
    ['/deep->/deep/one'],
  );
  assert.deepEqual(
    layouts.map((row) => row.component),
    ['ProtectedRoute'],
  );
});

test('连续两次渲染 GENERATED 区块字节一致', () => {
  const routerSource = readRouter();
  const surfaces = [tinySurface()];
  const first = renderWithCoverage(surfaces, routerSource);
  const second = renderWithCoverage(surfaces, routerSource);
  assert.equal(first, second);
  assert.equal(first.includes('Date.now'), false);
  assert.equal(/\b(?:[A-Z]:\\|\/Users\/)\S+/.test(first), false, 'GENERATED 不得含绝对路径');
});

test('排序用码点序而非 localeCompare——跨平台字节一致', () => {
  const source = `
    export const router = createHashRouter([
      { path: 'b-x', element: <BView /> },
      { path: 'bx', element: <BXView /> },
      { path: 'a', element: <AView /> },
    ]);
  `;
  const { production } = extractRouterFacts(source);
  const codepointSorted = [...production].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  assert.deepEqual(production, codepointSorted);
  assert.deepEqual(
    production.map((row) => row.path),
    ['/a', '/b-x', '/bx'],
  );
});

test('人工区块被改后 merge 仍原样保留', () => {
  const generated = renderGeneratedBlock([tinySurface()], {
    generateCommand: 'pnpm design:inventory',
    routerCoverage: { mapped: [], missing: [] },
    redirects: [],
  });
  const human =
    '\n## 人工标注\n\n| ID | owner | 迁移状态 | protected | 目标道路 | 下一动作 |\n| --- | --- | --- | --- | --- | --- |\n| `desktop.test.surface` | kiro | pilot | 手改标签 | 手改道路 | 手改动作 |\n';
  const existing = `# Cindy 生产 UI 台账\n${generated}${human}`;
  const nextGenerated = renderGeneratedBlock([{ ...tinySurface(), title: '改名后的测试面' }], {
    generateCommand: 'pnpm design:inventory',
    routerCoverage: { mapped: [], missing: [] },
    redirects: [],
  });
  const merged = mergeInventoryDocument(existing, nextGenerated);
  const parts = splitInventoryDocument(merged);
  assert.equal(parts.suffix, human);
  assert.equal(parts.suffix.includes('手改标签'), true);
  assert.equal(parts.generated.includes('改名后的测试面'), true);
  assert.equal(parts.generated.includes('| 测试面 |'), false);
});

test('compareGenerated: 最新通过、过期失败', () => {
  const generated = renderGeneratedBlock([tinySurface()], {
    generateCommand: 'pnpm design:inventory',
    routerCoverage: { mapped: [], missing: [] },
    redirects: [],
  });
  const doc = `# 台账\n${generated}\n人工区\n`;
  assert.equal(compareGenerated(doc, generated).equal, true);
  const stale = doc.replace('生产入口', '入口');
  assert.equal(compareGenerated(stale, generated).equal, false);
});

test('router.tsx 每条生产路由都能映射到 surface,布局壳在排除清单', () => {
  const routerSource = readRouter();
  const catalog = catalogSurfaces();
  const coverage = productionRouterCoverage(routerSource, catalog);
  assert.deepEqual(
    coverage.missing,
    [],
    `未映射生产路由: ${coverage.missing.map((row) => row.path).join(', ')}`,
  );
  assert.deepEqual(
    coverage.stale,
    [],
    `catalog 已失效路由: ${coverage.stale.join(', ')}`,
  );
  const mappedPaths = coverage.mapped.map((row) => row.path);
  assert.ok(mappedPaths.includes('/issues'));
  assert.ok(mappedPaths.includes('/login'));
  assert.ok(mappedPaths.includes('/skillhub'));
  assert.ok(mappedPaths.includes('/skillhub/market'));
  assert.equal(mappedPaths.includes('/'), false);
  assert.equal(mappedPaths.includes('/cc-agent'), false);
  assert.equal(mappedPaths.includes('/billing'), false);

  const layoutPaths = new Set(listLayoutExclusions(routerSource).map((row) => row.path));
  assert.ok(layoutPaths.has('/'));
  assert.ok(layoutPaths.has('/login'));
  assert.ok(layoutPaths.has('/bots'));
  assert.ok(layoutPaths.has('/skillhub'));

  const redirects = listRedirectExclusions(routerSource);
  const redirectPaths = redirects.map((row) => row.path);
  assert.ok(redirectPaths.includes('/'));
  assert.ok(redirectPaths.includes('/cc-agent'));
  assert.ok(redirectPaths.includes('/skillhub'));
  assert.ok(redirectPaths.includes('/billing'));
  assert.ok(redirectPaths.includes('/cc-agent/new-dialogue'));
});

test('GENERATED 只含登记字段,统计与样式来源只进按需报告', () => {
  const generated = renderGeneratedBlock([tinySurface()], {
    routerCoverage: { mapped: [], missing: [] },
    redirects: [],
  });
  assert.equal(generated.includes('| ID | 平台 | 标题 | 生产入口 |\n'), true);
  for (const leaked of ['FixtureView', 'apps/desktop/src/renderer/fixture.tsx', '| 1 | 2 | 3 |', '| Token 数 |']) {
    assert.equal(generated.includes(leaked), false, `GENERATED 不得含 ${leaked}`);
  }
  assert.equal(generated.includes('计数快照日期'), false);
  assert.equal(generated.includes('`pnpm design:inventory:report`'), true);

  const report = renderStatsReport([tinySurface()]);
  assert.equal(report.includes('| ID | 平台 | 可达组件 | 样式来源 | Token 数 | 裸颜色 | 裸圆角 |'), true);
  assert.equal(report.includes('| `desktop.test.surface` | desktop | FixtureView | apps/desktop/src/renderer/fixture.tsx | 1 | 2 | 3 |'), true);
  assert.equal(report.includes('hardcoded-color-match.mjs'), true);
  assert.equal(report.includes(GENERATED_BEGIN), false);

  const auditSource = fs.readFileSync(path.join(ROOT, 'scripts', 'hardcoded-color-audit.mjs'), 'utf8');
  assert.equal(/from ['"]\.\/shared\/hardcoded-color-match\.mjs['"]/.test(auditSource), true);
  assert.equal(/HEX_RE\s*=/.test(auditSource), false, 'audit 不得再内联第二套 HEX 正则');

  const hits = matchBareColors('color:#fff; background:rgb(1, 2, 3); border-color:rgba(0,0,0,.4); hsl(120, 10%, 20%); hsla(1,2%,3%,.5)');
  assert.deepEqual(hits, ['#fff', 'rgb(1, 2, 3)', 'rgba(0,0,0,.4)']);
  assert.deepEqual(matchBareColors("const label = 'hsl(120, 10%, 20%)';"), []);
});

test('孤儿人工行只报告不删除', () => {
  const generated = renderGeneratedBlock([tinySurface()], {
    generateCommand: 'pnpm design:inventory',
    routerCoverage: { mapped: [], missing: [] },
    redirects: [],
  });
  const human =
    '\n| ID | owner | 迁移状态 | protected | 目标道路 | 下一动作 |\n| --- | --- | --- | --- | --- | --- |\n| `desktop.test.surface` | unassigned | legacy | — | x | y |\n| `desktop.orphan.gone` | unassigned | legacy | — | x | y |\n';
  const doc = `# 台账\n${generated}${human}`;
  const merged = mergeInventoryDocument(doc, generated);
  assert.equal(merged.includes('desktop.orphan.gone'), true);
  const orphans = findOrphanHumanIds(
    splitInventoryDocument(merged).suffix,
    ['desktop.test.surface'],
  );
  assert.deepEqual(orphans, ['desktop.orphan.gone']);
  assert.match(formatOrphanReport(orphans), /desktop\.orphan\.gone/);
  assert.equal(formatOrphanReport([]), '');
});

test('fixture 新增或删除一条生产路由会改变 GENERATED,使 compare 失败', () => {
  const baseRouter = `
    export const router = createHashRouter([
      { path: 'fixture', element: <FixtureView /> },
    ]);
  `;
  const addedRouter = `
    export const router = createHashRouter([
      { path: 'fixture', element: <FixtureView /> },
      { path: 'extra', element: <ExtraView /> },
    ]);
  `;
  const removedRouter = `
    export const router = createHashRouter([
    ]);
  `;
  const catalog = [
    {
      id: 'desktop.test.surface',
      routerPaths: ['/fixture'],
    },
  ];
  const surfaces = [tinySurface()];
  const base = renderGeneratedBlock(surfaces, {
    generateCommand: 'pnpm design:inventory',
    routerCoverage: productionRouterCoverage(baseRouter, catalog),
    redirects: listRedirectExclusions(baseRouter),
  });
  const added = renderGeneratedBlock(surfaces, {
    generateCommand: 'pnpm design:inventory',
    routerCoverage: productionRouterCoverage(addedRouter, catalog),
    redirects: listRedirectExclusions(addedRouter),
  });
  const removed = renderGeneratedBlock(surfaces, {
    generateCommand: 'pnpm design:inventory',
    routerCoverage: productionRouterCoverage(removedRouter, catalog),
    redirects: listRedirectExclusions(removedRouter),
  });
  assert.notEqual(added, base);
  assert.equal(added.includes('`/extra`'), true);
  assert.equal(added.includes('UNMAPPED'), true);
  assert.notEqual(removed, base);
  assert.equal(removed.includes('`/fixture`'), false);
  const doc = `# 台账\n${base}\n`;
  assert.equal(compareGenerated(doc, added).equal, false);
  assert.equal(compareGenerated(doc, removed).equal, false);
});

test('catalog 路由被删除后 stale 反向核对能发现,不再静默通过', () => {
  const routerSource = `
    export const router = createHashRouter([
      { path: 'fixture', element: <FixtureView /> },
    ]);
  `;
  const catalog = [
    { id: 'desktop.test.surface', routerPaths: ['/fixture'] },
    { id: 'desktop.test.renamed', routerPaths: ['/old-name'] },
  ];
  const coverage = productionRouterCoverage(routerSource, catalog);
  assert.deepEqual(coverage.missing, []);
  assert.deepEqual(coverage.stale, ['/old-name']);
  const freshCoverage = productionRouterCoverage(routerSource, [
    { id: 'desktop.test.surface', routerPaths: ['/fixture'] },
  ]);
  assert.deepEqual(freshCoverage.stale, []);
});

test('路径保留但 element 换组件时 componentMismatch 能发现', () => {
  const routerSource = `
    export const router = createHashRouter([
      { path: 'fixture', element: <NewSwappedView /> },
    ]);
  `;
  const catalog = [
    {
      id: 'desktop.test.surface',
      routerPaths: ['/fixture'],
      routeEntryComponents: { '/fixture': 'FixtureView' },
    },
  ];
  const coverage = productionRouterCoverage(routerSource, catalog);
  assert.deepEqual(coverage.missing, []);
  assert.deepEqual(coverage.stale, []);
  assert.deepEqual(coverage.componentMismatch, [
    {
      path: '/fixture',
      actualComponent: 'NewSwappedView',
      catalogComponents: ['FixtureView'],
      surfaceId: 'desktop.test.surface',
    },
  ]);
  const okCoverage = productionRouterCoverage(routerSource, [
    {
      id: 'desktop.test.surface',
      routerPaths: ['/fixture'],
      routeEntryComponents: { '/fixture': 'NewSwappedView' },
    },
  ]);
  assert.deepEqual(okCoverage.componentMismatch, []);
  const legacyCoverage = productionRouterCoverage(routerSource, [
    { id: 'desktop.test.surface', routerPaths: ['/fixture'] },
  ]);
  assert.deepEqual(legacyCoverage.componentMismatch, []);
});

test('多路由 surface 内部换入口组件(并集内)也会被发现', () => {
  const routerSource = `
    export const router = createHashRouter([
      { path: 'home', element: <DetailView /> },
      { path: 'detail/:id', element: <DetailView /> },
    ]);
  `;
  const catalog = [
    {
      id: 'desktop.test.multi',
      routerPaths: ['/home', '/detail/:id'],
      routeEntryComponents: { '/home': 'HomeView', '/detail/:id': 'DetailView' },
    },
  ];
  const coverage = productionRouterCoverage(routerSource, catalog);
  assert.deepEqual(coverage.componentMismatch, [
    {
      path: '/home',
      actualComponent: 'DetailView',
      catalogComponents: ['HomeView'],
      surfaceId: 'desktop.test.multi',
    },
  ]);
});

test('componentMismatch 报错路径可完整渲染,不再 TypeError', () => {
  const routerSource = `
    export const router = createHashRouter([
      { path: 'fixture', element: <SwappedView /> },
    ]);
  `;
  const catalog = [
    {
      id: 'desktop.test.surface',
      routerPaths: ['/fixture'],
      routeEntryComponents: { '/fixture': 'FixtureView' },
    },
  ];
  const coverage = productionRouterCoverage(routerSource, catalog);
  assert.deepEqual(coverage.componentMismatch[0].catalogComponents, ['FixtureView']);
  assert.ok(Array.isArray(coverage.componentMismatch[0].catalogComponents));
  const mismatchLine = coverage.componentMismatch
    .map(
      (row) =>
        `  - ${row.path}: router 实际 ${row.actualComponent}, catalog 登记 ${row.catalogComponents.join(' / ')}（surface ${row.surfaceId}）`,
    )
    .join('\n');
  assert.match(mismatchLine, /\/fixture: router 实际 SwappedView, catalog 登记 FixtureView/);
  const missingPathCatalog = [
    {
      id: 'desktop.test.partial',
      routerPaths: ['/fixture'],
      routeEntryComponents: { '/other': 'OtherView' },
    },
  ];
  const partial = productionRouterCoverage(routerSource, missingPathCatalog);
  if (partial.componentMismatch.length > 0) {
    assert.ok(Array.isArray(partial.componentMismatch[0].catalogComponents));
    partial.componentMismatch[0].catalogComponents.join(' / ');
  }
});

test('真实 router.tsx 的每条路由组件都与 catalog 的 routeEntryComponents 一致', () => {
  const coverage = productionRouterCoverage(readRouter(), catalogSurfaces());
  assert.deepEqual(
    coverage.componentMismatch,
    [],
    `组件不一致: ${JSON.stringify(coverage.componentMismatch)}`,
  );
  const missingRegistration = catalogSurfaces().filter(
    (surface) =>
      (surface.routerPaths ?? []).length > 0 &&
      Object.keys(surface.routeEntryComponents ?? {}).length === 0,
  );
  assert.deepEqual(
    missingRegistration.map((surface) => surface.id),
    [],
    '路由级 surface 必须登记 routeEntryComponents',
  );
  const incomplete = catalogSurfaces().filter((surface) => {
    const paths = surface.routerPaths ?? [];
    const entries = surface.routeEntryComponents ?? {};
    return paths.length > 0 && paths.some((routePath) => entries[routePath] === undefined);
  });
  assert.deepEqual(
    incomplete.map((surface) => surface.id),
    [],
    'routeEntryComponents 必须覆盖 routerPaths 的每条路径',
  );
});

test('styleRoot 路径不存在时 missingStyleRoots 报告,统计不静默归零', () => {
  const base = {
    platform: 'desktop',
    title: '测试面',
    productionEntry: 'fixture',
    reachableComponents: ['FixtureView'],
    routerPaths: [],
  };
  const catalog = [
    {
      ...base,
      id: 'desktop.test.surface',
      styleRoots: ['scripts/__tests__/design-inventory.test.mjs'],
    },
    {
      ...base,
      id: 'desktop.test.gone',
      styleRoots: ['apps/desktop/src/renderer/does-not-exist.tsx'],
    },
  ];
  const { surfaces, missingStyleRoots } = buildGeneratedSurfaces(ROOT, { catalog });
  assert.deepEqual(missingStyleRoots, ['apps/desktop/src/renderer/does-not-exist.tsx']);
  const ok = surfaces.find((surface) => surface.id === 'desktop.test.surface');
  assert.ok(ok.styleSources.length > 0);
  const gone = surfaces.find((surface) => surface.id === 'desktop.test.gone');
  assert.deepEqual(gone.styleSources, []);
  const real = buildGeneratedSurfaces(ROOT, {});
  assert.deepEqual(real.missingStyleRoots, []);
});

test('catalog 含 App 顶层非路由生产 UI(LegacyMigrationDialog)且统计非零', () => {
  const catalog = catalogSurfaces();
  const migration = catalog.find((surface) => surface.id === 'desktop.auth.legacy-migration');
  assert.ok(migration, 'catalog 必须登记 desktop.auth.legacy-migration');
  assert.deepEqual(migration.routerPaths, []);
  assert.equal(migration.productionEntry.includes('LegacyMigrationDialog'), true);
  const { surfaces } = buildGeneratedSurfaces(ROOT, {});
  const generated = surfaces.find((surface) => surface.id === 'desktop.auth.legacy-migration');
  assert.ok(generated, 'GENERATED 必须含 desktop.auth.legacy-migration 行');
  assert.ok(generated.tokenCount > 0, '迁移弹窗消费 --login-* token,统计不得为 0');
  assert.ok(
    generated.styleSources.includes('apps/desktop/src/renderer/components/auth/LegacyMigrationDialog.tsx'),
  );
});

test('薄壳 surface 经 extraStyleRoots 继承被委托 surface 的样式事实', () => {
  const { surfaces } = buildGeneratedSurfaces(ROOT, {});
  const login = surfaces.find((surface) => surface.id === 'desktop.auth.login');
  const addAccount = surfaces.find((surface) => surface.id === 'desktop.auth.add-account');
  assert.ok(login && addAccount);
  assert.deepEqual(
    { tokens: addAccount.tokenCount, colors: addAccount.bareColors, radii: addAccount.bareRadii },
    { tokens: login.tokenCount, colors: login.bareColors, radii: login.bareRadii },
  );
});

test('Orca 工作台继承会话视图样式事实,不再把聊天界面统计成全 0', () => {
  const { surfaces } = buildGeneratedSurfaces(ROOT, {});
  const session = surfaces.find((surface) => surface.id === 'desktop.chat.session');
  const orca = surfaces.find((surface) => surface.id === 'desktop.chat.orca-workflow');
  assert.ok(session && orca);
  assert.ok(
    orca.reachableComponents.includes('CCAgentSessionView'),
    'CCAgentSessionView 必须列入 orca 可达组件',
  );
  assert.ok(orca.tokenCount >= session.tokenCount && orca.tokenCount > 0);
  assert.ok(orca.bareColors >= session.bareColors && orca.bareColors > 0);
  assert.ok(orca.bareRadii >= session.bareRadii && orca.bareRadii > 0);
});

test('inventory 与 audit 共用语义色、注释与 fallback 分类', () => {
  assert.deepEqual(matchBareColors('hsl(var(--content-area))'), []);
  assert.deepEqual(matchBareColors('/* PR #104 */'), []);
  assert.deepEqual(matchBareColors('hsl(var(--content-area, #fff))'), ['#fff']);
  assert.deepEqual(filterInventoryBareColors(matchBareColors('rgba(var(--overlay)) rgb(1,2,3)')), ['rgb(1,2,3)']);
  const withComments = `
    // PR #104 撤 wave4 双红渐变
    /* 坐标 @(698,1046) */
    const style = { color: '#ff0000' };
  `;
  const hits = filterInventoryBareColors(matchBareColors(stripJsComments(withComments)));
  assert.deepEqual(hits, ['#ff0000']);
  const { surfaces } = buildGeneratedSurfaces(ROOT, {});
  const login = surfaces.find((surface) => surface.id === 'desktop.auth.login');
  assert.ok(login.bareColors < 42, `注释剥离应移除登录页注释色(实际 ${login.bareColors})`);
  const market = surfaces.find((surface) => surface.id === 'desktop.skillhub.market');
  assert.equal(market.bareColors, 0);
});

test('市场页直接渲染的子组件纳入样式统计', () => {
  const catalog = catalogSurfaces();
  const market = catalog.find((surface) => surface.id === 'desktop.skillhub.market');
  assert.ok(market);
  for (const component of ['MarketCard', 'InstallTargetPicker', 'SkillhubMarketDetailView', 'MarketInfoEditDialog', 'VisibilityEditorDialog']) {
    assert.ok(
      market.reachableComponents.includes(component),
      `${component} 必须列入市场页可达组件`,
    );
  }
  assert.ok(market.styleRoots.includes('apps/desktop/src/renderer/features/skillhub/components'));
  const { surfaces } = buildGeneratedSurfaces(ROOT, {});
  const generated = surfaces.find((surface) => surface.id === 'desktop.skillhub.market');
  assert.ok(
    generated.styleSources.some((file) => file.endsWith('components/MarketCard.tsx')),
    'MarketCard.tsx 必须进样式来源',
  );
  assert.ok(generated.styleSources.length > 1, '不能只扫入口文件');
});

test('view 分支覆盖守卫: renderer 入口的 view→组件映射必须与 catalog 一致', () => {
  const actualViews = new Map(VIEW_ENTRY_REL_PATHS.flatMap((entryPath) => [
    ...extractViewEntries(fs.readFileSync(path.join(ROOT, entryPath), 'utf8')),
  ]));
  assert.deepEqual(Object.fromEntries(actualViews), {
    'computer-permission-backdrop': 'ComputerPermissionBackdrop',
    'computer-permission-guide': 'ComputerPermissionGuideWindow',
    'voice-input-dictionary-toast': 'VoiceInputDictionaryToast',
    'voice-input-overlay': 'VoiceInputOverlay',
  });
  const covered = new Map(
    catalogSurfaces().flatMap((surface) => Object.entries(surface.viewEntryComponents ?? {})),
  );
  for (const [view, component] of actualViews) {
    assert.ok(covered.has(view), `未映射 view 分支: ${view}`);
    assert.equal(covered.get(view), component, `view ${view} 的渲染组件不一致`);
  }
  for (const [view] of covered) {
    assert.ok(actualViews.has(view), `已失效 view 登记: ${view}`);
  }
});

test('extractViewEntries: view 名保留但渲染组件换了会被发现(fixture)', () => {
  const swapped = `
    const isVoiceInputOverlay = view === 'voice-input-overlay';
    if (isVoiceInputOverlay) {
      const { VoiceInputDictionaryToast } = await import('./voice-input/VoiceInputDictionaryToast');
      root.render(<VoiceInputDictionaryToast />);
    }
  `;
  const mappings = extractViewEntries(swapped);
  assert.deepEqual(Object.fromEntries(mappings), {
    'voice-input-overlay': 'VoiceInputDictionaryToast',
  });
  const added = `
    const isNewOverlay = view === 'brand-new-overlay';
    if (isNewOverlay) {
      const { NewOverlay } = await import('./NewOverlay');
      root.render(<NewOverlay />);
    }
  `;
  assert.deepEqual(Object.fromEntries(extractViewEntries(added)), {
    'brand-new-overlay': 'NewOverlay',
  });
  const withComment = `
    // view === 'commented-view' 已退役
    const isX = view === 'live-view';
  `;
  assert.deepEqual(Object.fromEntries(extractViewEntries(withComment)), {});
});

test('Token 统计基于去注释源码,注释里的 var(--xxx) 占位符不进基线', () => {
  const source = `
    // 占位示例:var(--placeholder-doc-only)
    /* var(--another-doc-token) */
    const style = { color: 'var(--real-token)', bg: 'hsl(var(--real-hsl-token))' };
  `;
  const stripped = stripJsComments(source);
  const tokens = new Set();
  for (const match of stripped.matchAll(/(?:hsl\(\s*var\(|var\()(--[a-zA-Z0-9-]+)/g)) {
    tokens.add(match[1]);
  }
  assert.deepEqual([...tokens].sort(), ['--real-hsl-token', '--real-token']);
});

test('CSS 文件同样剥块注释后统计,globals.css 注释色值不进基线', () => {
  const cssWithComments = `
    /* 高亮主题示例:#ffffff / #f0fff4 / #ffeef0 */
    :root {
      --real-value: #102030;
    }
    .card { border-radius: 8px; }
  `;
  const stripped = stripJsComments(cssWithComments);
  assert.equal(stripped.includes('#ffffff'), false);
  assert.equal(stripped.includes('#102030'), true);
  const hits = filterInventoryBareColors(matchBareColors(stripped));
  assert.deepEqual(hits, ['#102030']);
  const { surfaces } = buildGeneratedSurfaces(ROOT, {});
  const shell = surfaces.find((surface) => surface.id === 'desktop.shell.main-layout');
  assert.ok(
    shell.bareColors < 92,
    `CSS 注释剥离后主窗口裸色应低于 92(实际 ${shell.bareColors})`,
  );
  assert.ok(shell.bareColors > 0, '真实规则色值仍应计入');
});

test('skillhub.local 纳入保留列表布局及直接渲染子组件的样式事实', () => {
  const catalog = catalogSurfaces();
  const local = catalog.find((surface) => surface.id === 'desktop.skillhub.local');
  assert.ok(local);
  for (const component of ['SkillhubLocalLayout', 'SkillhubHomeView', 'PluginManagementLayout', 'SkillhubMarketDetailView', 'InstallTargetPicker']) {
    assert.ok(
      local.reachableComponents.includes(component),
      `${component} 必须列入 skillhub.local 可达组件`,
    );
  }
  assert.ok(
    local.styleRoots.includes('apps/desktop/src/renderer/features/plugin/PluginManagementLayout.tsx'),
  );
  const { surfaces } = buildGeneratedSurfaces(ROOT, {});
  const generated = surfaces.find((surface) => surface.id === 'desktop.skillhub.local');
  assert.ok(generated.styleSources.some((file) => file.endsWith('SkillhubLocalLayout.tsx')));
  assert.ok(generated.styleSources.some((file) => file.endsWith('SkillhubHomeView.tsx')));
  assert.ok(generated.styleSources.some((file) => file.endsWith('skillhub-home.css')));
  assert.ok(generated.styleSources.some((file) => file.endsWith('SkillCategoryFilterBar.tsx')));
  assert.ok(generated.styleSources.some((file) => file.endsWith('PluginManagementLayout.tsx')));
  assert.ok(generated.tokenCount > 33, `子组件并入后 token 数应高于只扫路由组件(实际 ${generated.tokenCount})`);
});

test('plugins.installed 纳入直接渲染子组件与 plugin-motion.css', () => {
  const catalog = catalogSurfaces();
  const installed = catalog.find((surface) => surface.id === 'desktop.plugins.installed');
  assert.ok(installed);
  for (const component of [
    'PluginManagementLayout',
    'MarketPluginDetailView',
    'PluginProjectMenu',
    'MyPluginsPage',
    'AddMarketplaceDialog',
    'UpdateAllDialog',
  ]) {
    assert.ok(
      installed.reachableComponents.includes(component),
      `${component} 必须列入 plugins.installed 可达组件`,
    );
  }
  assert.ok(
    installed.styleRoots.includes('apps/desktop/src/renderer/features/plugin/plugin-motion.css'),
  );
  const { surfaces } = buildGeneratedSurfaces(ROOT, {});
  const generated = surfaces.find((surface) => surface.id === 'desktop.plugins.installed');
  assert.ok(generated.styleSources.some((file) => file.endsWith('plugin-motion.css')));
  assert.ok(generated.styleSources.some((file) => file.endsWith('MyPluginsPage.tsx')));
});

test('主窗口壳纳入全局基础样式 globals.css', () => {
  const catalog = catalogSurfaces();
  const shell = catalog.find((surface) => surface.id === 'desktop.shell.main-layout');
  assert.ok(shell);
  assert.ok(
    shell.styleRoots.includes('apps/desktop/src/renderer/styles/globals.css'),
  );
  const { surfaces } = buildGeneratedSurfaces(ROOT, {});
  const generated = surfaces.find((surface) => surface.id === 'desktop.shell.main-layout');
  assert.ok(generated.styleSources.some((file) => file.endsWith('styles/globals.css')));
  assert.ok(generated.bareColors > 3, `globals.css 并入后裸色应高于 3(实际 ${generated.bareColors})`);
});

test('主窗口壳纳入 MainLayout 直接挂载的全局浮层', () => {
  const catalog = catalogSurfaces();
  const shell = catalog.find((surface) => surface.id === 'desktop.shell.main-layout');
  assert.ok(shell);
  for (const component of [
    'GhostMediaLightboxHost',
    'UpdateNoticeDialog',
    'FeishuConflictDialogHost',
    'SessionShareImportWizard',
  ]) {
    assert.ok(
      shell.reachableComponents.includes(component),
      `${component} 必须列入主窗口壳可达组件`,
    );
  }
  const { surfaces } = buildGeneratedSurfaces(ROOT, {});
  const generated = surfaces.find((surface) => surface.id === 'desktop.shell.main-layout');
  assert.ok(generated.styleSources.some((file) => file.endsWith('GhostMediaLightboxHost.tsx')));
  assert.ok(generated.styleSources.some((file) => file.endsWith('UpdateNoticeDialog.tsx')));
  assert.ok(generated.styleSources.some((file) => file.endsWith('FeishuConflictDialogHost.tsx')));
  assert.ok(generated.styleSources.some((file) => file.endsWith('SessionShareImportWizard.tsx')));
});

test('主窗口壳与右侧栏独立窗口纳入 RightSidebarShell 的实现目录', () => {
  const rightSidebarTree = 'apps/desktop/src/renderer/features/right-sidebar';
  const catalog = catalogSurfaces();
  for (const surfaceId of ['desktop.shell.main-layout', 'desktop.window.sidebar']) {
    const surface = catalog.find((entry) => entry.id === surfaceId);
    assert.ok(surface, surfaceId);
    assert.ok(
      surface.styleRoots.includes(rightSidebarTree),
      `${surfaceId} 必须登记 features/right-sidebar`,
    );
    assert.ok(
      surface.reachableComponents.includes('RightSidebarShell'),
      `${surfaceId} 可达组件须含 RightSidebarShell`,
    );
  }
  const { surfaces } = buildGeneratedSurfaces(ROOT, {});
  const shell = surfaces.find((surface) => surface.id === 'desktop.shell.main-layout');
  assert.ok(shell.styleSources.some((file) => file.endsWith('right-sidebar/RightSidebarShell.tsx')));
  assert.ok(shell.styleSources.some((file) => file.endsWith('TabBar.tsx')));
  assert.ok(
    shell.styleSources.some((file) => file.endsWith('FileBrowserBody.css')),
    'file-browser 插件样式须进主窗口壳统计',
  );
  assert.ok(
    shell.bareRadii > 103,
    `并入右侧栏实现后主窗口裸圆角应高于 103(实际 ${shell.bareRadii})`,
  );
  const sidebarWindow = surfaces.find((surface) => surface.id === 'desktop.window.sidebar');
  assert.ok(
    sidebarWindow.styleSources.some((file) => file.endsWith('right-sidebar/RightSidebarShell.tsx')),
  );
});

test('设置页纳入 sortable.css（providers tab 拖拽行样式）', () => {
  const catalog = catalogSurfaces();
  const settings = catalog.find((surface) => surface.id === 'desktop.settings');
  assert.ok(settings);
  assert.ok(
    settings.styleRoots.includes('apps/desktop/src/renderer/styles/sortable.css'),
  );
  const { surfaces } = buildGeneratedSurfaces(ROOT, {});
  const generated = surfaces.find((surface) => surface.id === 'desktop.settings');
  assert.ok(generated.styleSources.some((file) => file.endsWith('styles/sortable.css')));
});

test('独立窗口 surface 纳入各自 entry 导入的 globals.css', () => {
  const globalsPath = 'apps/desktop/src/renderer/styles/globals.css';
  const catalog = catalogSurfaces();
  for (const surfaceId of [
    'desktop.window.resource-usage',
    'desktop.window.sidebar',
  ]) {
    const surface = catalog.find((entry) => entry.id === surfaceId);
    assert.ok(surface, surfaceId);
    assert.ok(
      surface.styleRoots.includes(globalsPath),
      `${surfaceId} 必须登记 globals.css`,
    );
  }
  const { surfaces } = buildGeneratedSurfaces(ROOT, {});
  for (const surfaceId of [
    'desktop.window.resource-usage',
    'desktop.window.sidebar',
  ]) {
    const generated = surfaces.find((entry) => entry.id === surfaceId);
    assert.ok(
      generated.styleSources.some((file) => file.endsWith('styles/globals.css')),
      `${surfaceId} 统计必须含 globals.css`,
    );
    assert.ok(generated.tokenCount > 4, `${surfaceId} token 应高于 4(实际 ${generated.tokenCount})`);
    assert.ok(generated.bareColors > 2, `${surfaceId} 裸色应高于 2(实际 ${generated.bareColors})`);
  }
});

test('语音浮窗纳入 globals.css 与直接渲染的 VoiceInputStatusNotice', () => {
  const catalog = catalogSurfaces();
  const overlay = catalog.find((surface) => surface.id === 'desktop.window.voice-overlay');
  assert.ok(overlay);
  assert.ok(overlay.styleRoots.includes('apps/desktop/src/renderer/styles/globals.css'));
  assert.ok(
    overlay.reachableComponents.includes('VoiceInputStatusNotice'),
    'VoiceInputStatusNotice 必须列入可达组件',
  );
  const { surfaces } = buildGeneratedSurfaces(ROOT, {});
  const generated = surfaces.find((surface) => surface.id === 'desktop.window.voice-overlay');
  assert.ok(generated.styleSources.some((file) => file.endsWith('VoiceInputStatusNotice.tsx')));
  assert.ok(generated.styleSources.some((file) => file.endsWith('styles/globals.css')));
  assert.ok(generated.tokenCount > 8, `token 应高于 8(实际 ${generated.tokenCount})`);
  assert.ok(generated.bareColors > 2, `裸色应高于 2(实际 ${generated.bareColors})`);
  assert.ok(generated.bareRadii > 10, `裸圆角应高于 10(实际 ${generated.bareRadii})`);
});

test('裸圆角统计覆盖 React style 对象的 camelCase borderRadius', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-radius-inventory-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = 'apps/desktop/src/renderer/fixture.tsx';
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), `
    export const Fixture = () => <div className="rounded-full" style={{ borderRadius: '9999px' }} />;
    // borderRadius: 99 is a comment, not a style.
  `);
  const catalog = [{ ...catalogSurfaces().find(surface => surface.id === 'desktop.chat.session'),
    styleRoots: [file], extraStyleRoots: [] }];
  const result = buildGeneratedSurfaces(root, { catalog }).surfaces[0];
  assert.ok(result.styleSources.includes(file));
  assert.equal(result.bareRadii, 2, 'class and camelCase style both count, comments do not');
});

test('DS-8: desktop cat todo count uses a readable badge with matching line height', () => {
  const css = fs.readFileSync(path.join(path.dirname(RENDERER_INDEX_PATH), 'cat-mini.css'), 'utf8');
  const badge = /(?:^|\n)sup\s*\{([^}]+)\}/.exec(css)?.[1];
  assert.ok(badge);
  const declarations = new Map(badge.trim().split(';').map(entry => entry.trim().split(/:\s*/)));
  assert.equal(declarations.get('font-size'), '10px');
  assert.equal(declarations.get('min-width'), '16px');
  assert.equal(declarations.get('height'), '16px');
  assert.equal(declarations.get('line-height'), declarations.get('height'));
});

test('renderer 模块图入口双向核对: index.tsx 的参数→入口模块映射必须与 catalog 一致', () => {
  const actualEntries = extractRendererEntries(fs.readFileSync(RENDERER_INDEX_PATH, 'utf8'));
  assert.deepEqual(Object.fromEntries(actualEntries), {
    catMini: './cat-mini-entry',
    view: './voice-input-overlay-entry',
    cloudLoginWindow: './cloud-login-entry',
    recordingPreview: './recording-preview-entry',
    remoteDesktopViewer: './remote-desktop-viewer-entry',
    deviceTerminal: './device-terminal-entry',
    resourceUsageWindow: './resource-usage-entry',
    sidebarWindow: './sidebar-window-entry',
    regionScreenshot: './region-screenshot-entry',
    regionScreenshotEditor: './region-screenshot-entry',
    regionScreenshotPin: './region-screenshot-pin-entry',
    quotaTray: './quota-tray-entry',
  });
  const covered = new Map(
    catalogSurfaces().flatMap((surface) =>
      Object.entries(surface.rendererEntryModules ?? {}),
    ),
  );
  for (const [param, module] of actualEntries) {
    assert.ok(covered.has(param), `未映射模块图入口: ${param}`);
    assert.equal(covered.get(param), module, `参数 ${param} 的入口模块不一致`);
  }
  for (const [param] of covered) {
    assert.ok(actualEntries.has(param), `已失效模块图入口登记: ${param}`);
  }
});

test('extractRendererEntries: 参数保留但分支换入口模块会被发现(fixture)', () => {
  const swapped = `
    const urlParams = new URLSearchParams(window.location.search);
    const isSidebarWindow = urlParams.get('sidebarWindow') === '1';
    void (isSidebarWindow
      ? import('./brand-new-window-entry')
      : import('./main-entry')
    );
  `;
  assert.deepEqual(Object.fromEntries(extractRendererEntries(swapped)), {
    sidebarWindow: './brand-new-window-entry',
  });
  const added = `
    const urlParams = new URLSearchParams(window.location.search);
    const isNew = urlParams.get('brandNewWindow') === '1';
    void (isNew ? import('./brand-new-entry') : import('./main-entry'));
  `;
  assert.deepEqual(Object.fromEntries(extractRendererEntries(added)), {
    brandNewWindow: './brand-new-entry',
  });
  const withComment = `
    // urlParams.get('retired-window') 已退役
    const isX = urlParams.get('live-window') === '1';
  `;
  assert.deepEqual(Object.fromEntries(extractRendererEntries(withComment)), {});
});

test('extraStyleRoots 失效引用会被报告,不静默展开为空', () => {
  const base = {
    platform: 'desktop',
    title: '测试面',
    productionEntry: 'fixture',
    reachableComponents: ['FixtureView'],
    routerPaths: [],
  };
  const catalog = [
    { ...base, id: 'desktop.test.surface', styleRoots: ['scripts/__tests__/design-inventory.test.mjs'] },
    {
      ...base,
      id: 'desktop.test.thin-shell',
      styleRoots: [],
      extraStyleRoots: ['desktop.test.does-not-exist'],
    },
  ];
  const { surfaces, danglingExtraStyleRoots } = buildGeneratedSurfaces(ROOT, { catalog });
  assert.deepEqual(danglingExtraStyleRoots, ['desktop.test.thin-shell → desktop.test.does-not-exist']);
  const thin = surfaces.find((surface) => surface.id === 'desktop.test.thin-shell');
  assert.deepEqual(thin.styleSources, []);
  const real = buildGeneratedSurfaces(ROOT, {});
  assert.deepEqual(real.danglingExtraStyleRoots, []);
});

test('defaultHumanSeed: 全量 legacy + unassigned,protected 与迁移状态正交', () => {
  const seed = defaultHumanSeed(catalogSurfaces());
  const ids = extractHumanSurfaceIds(seed);
  assert.deepEqual(ids, [...ids].sort((a, b) => a.localeCompare(b)));
  assert.equal(ids.includes('desktop.auth.login'), true);
  assert.equal(seed.includes('|  |'), false, '不得有空 owner 单元格');
  assert.equal(seed.includes('unassigned'), true);
  assert.equal(seed.includes('| legacy |'), true);
  assert.equal(seed.includes('| pilot |'), false);
  assert.equal(seed.includes('Mobile 已纳入同一台账的静态入口发现'), true);
  assert.equal(seed.includes('cindy-updater/ui'), true);
  assert.equal(seed.includes('DESIGN.md §16 登录链路'), true);
  assert.equal(seed.includes('DESIGN.md §15 CINDY 皮肤族'), true);
  assert.equal(seed.includes('exceptions/color.md 语义豁免色族消费者'), true);
  assert.equal(seed.includes('登记成员 workflow-status-cell'), true);
  assert.equal(seed.includes('登记成员 usage-heatmap-day / usage-token-bar'), true);
  assert.equal(seed.includes('system-category-square'), true);
  assert.equal(seed.includes('复用 desktop.chat.session'), true);
  assert.equal(
    seed.includes('2px status micro-cells'),
    false,
    '已被 09-07 data mark 登记取代的旧分类不得回流种子',
  );
});

test('真实台账文件含 GENERATED 标记,人工区覆盖全部 surface ID', () => {
  const doc = fs.readFileSync(INVENTORY_PATH, 'utf8');
  assert.equal(doc.includes(GENERATED_BEGIN), true);
  assert.equal(doc.includes(GENERATED_END), true);
  const catalogIds = catalogSurfaces().map((surface) => surface.id).sort();
  const humanIds = extractHumanSurfaceIds(splitInventoryDocument(doc).suffix).sort();
  assert.deepEqual(humanIds, catalogIds);
  assert.equal(findOrphanHumanIds(splitInventoryDocument(doc).suffix, catalogIds).length, 0);
});

test('ensureHumanRows 补行后人工表仍按 surface ID 有序', () => {
  const generated = renderGeneratedBlock([tinySurface()], {
    generateCommand: 'pnpm design:inventory',
    routerCoverage: { mapped: [], missing: [] },
    redirects: [],
  });
  const human =
    '\n## 人工标注\n\n| ID | owner | 迁移状态 | protected | 目标道路 | 下一动作 |\n| --- | --- | --- | --- | --- | --- |\n| `desktop.test.surface` | kiro | pilot | x | y | z |\n| `desktop.test.zz-tail` | kiro | pilot | x | y | z |\n';
  const existing = `# Cindy 生产 UI 台账\n${generated}${human}`;
  const nextSurfaces = [
    { id: 'desktop.test.surface' },
    { id: 'desktop.test.a-new' },
    { id: 'desktop.test.zz-tail' },
  ];
  const merged = ensureHumanRows(existing, nextSurfaces);
  const ids = extractHumanSurfaceIds(splitInventoryDocument(merged).suffix);
  assert.deepEqual(ids, [...ids].sort((a, b) => a.localeCompare(b)));
  assert.deepEqual(ids, ['desktop.test.a-new', 'desktop.test.surface', 'desktop.test.zz-tail']);
});

test.describe('CLI', { concurrency: false }, () => {
  test('CLI --check 在当前台账上通过', () => {
    const result = spawnSync(process.execPath, [CLI_PATH, '--check'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /GENERATED 区块最新/);
  });

  test('CLI 连续两次 generate,GENERATED 区块字节一致', () => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'design-inventory-idem-'));
    const sandboxDoc = path.join(sandbox, 'design-inventory.md');
    fs.copyFileSync(INVENTORY_PATH, sandboxDoc);
    const run = () =>
      spawnSync(process.execPath, [CLI_PATH], {
        cwd: ROOT,
        encoding: 'utf8',
        env: { ...process.env, CINDY_INVENTORY_DOC: sandboxDoc },
      });
    try {
      const firstRun = run();
      assert.equal(firstRun.status, 0, firstRun.stderr || firstRun.stdout);
      const first = splitInventoryDocument(fs.readFileSync(sandboxDoc, 'utf8')).generated;
      const secondRun = run();
      assert.equal(secondRun.status, 0, secondRun.stderr || secondRun.stdout);
      const second = splitInventoryDocument(fs.readFileSync(sandboxDoc, 'utf8')).generated;
      assert.equal(normalizeDocEol(first), normalizeDocEol(second));
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  test('CLI 测试不改写真实台账文件', () => {
    const before = fs.readFileSync(INVENTORY_PATH, 'utf8');
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'design-inventory-guard-'));
    const sandboxDoc = path.join(sandbox, 'design-inventory.md');
    fs.copyFileSync(INVENTORY_PATH, sandboxDoc);
    try {
      const gen = spawnSync(process.execPath, [CLI_PATH], {
        cwd: ROOT,
        encoding: 'utf8',
        env: { ...process.env, CINDY_INVENTORY_DOC: sandboxDoc },
      });
      assert.equal(gen.status, 0, gen.stderr || gen.stdout);
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
    const after = fs.readFileSync(INVENTORY_PATH, 'utf8');
    assert.equal(
      normalizeDocEol(after),
      normalizeDocEol(before),
      '真实台账被测试改写:CLI 必须经 CINDY_INVENTORY_DOC 重定向写盘',
    );
  });

  test('CLI generate 不写日期:连续生成字节一致,--check 通过', () => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'design-inventory-cli-'));
    const sandboxDoc = path.join(sandbox, 'design-inventory.md');
    fs.copyFileSync(INVENTORY_PATH, sandboxDoc);
    const run = (args) =>
      spawnSync(process.execPath, [CLI_PATH, ...args], {
        cwd: ROOT,
        encoding: 'utf8',
        env: { ...process.env, CINDY_INVENTORY_DOC: sandboxDoc },
      });
    try {
      const gen = run([]);
      assert.equal(gen.status, 0, gen.stderr || gen.stdout);
      const doc = fs.readFileSync(sandboxDoc, 'utf8');
      assert.doesNotMatch(doc, /计数快照日期/);
      const again = run([]);
      assert.equal(again.status, 0, again.stderr || again.stdout);
      assert.equal(fs.readFileSync(sandboxDoc, 'utf8'), doc);
      const check = run(['--check']);
      assert.equal(check.status, 0, check.stderr || check.stdout);
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });
});

test('os.tmpdir 仅作隔离证明:测试不得把绝对路径写进 GENERATED', () => {
  const generated = renderGeneratedBlock([tinySurface()], {
    generateCommand: 'pnpm design:inventory',
    routerCoverage: { mapped: [], missing: [] },
    redirects: [],
  });
  assert.equal(generated.includes(os.tmpdir()), false);
  assert.equal(generated.includes(ROOT), false);
});

test('Mobile actual route families and shared visible consumers are discoverable without claiming migration', async () => {
  const { mobileRouteCoverage, mobileCatalogSurfaces } = await import('../shared/design-inventory.mjs');
  const coverage = mobileRouteCoverage(ROOT);
  assert.deepEqual(coverage.missing, []);
  assert.deepEqual(coverage.stale, []);
  assert.equal(coverage.mapped.find(r=>r.path.endsWith('devices/desktop/[deviceId].tsx')).component, 'RemoteDesktopRoute');
  const { surfaces } = buildGeneratedSurfaces(ROOT);
  for (const [id, ends] of [
    ['mobile.chat.session', ['MessageRenderer.tsx', 'CompanionMessageCard.tsx', 'AuthorizationMessageCard.tsx', 'FailedScheduleNotice.tsx']],
    ['mobile.remote-desktop', ['RemoteDesktopScreen.tsx', 'viewerHtml.ts']],
    ['mobile.settings', ['settings.tsx']],
    ['mobile.plugins', ['PluginsScreen.tsx', 'PluginPage.tsx', 'PluginDetailView.ios.tsx', 'PluginToolChips.tsx', 'PluginNativeIntent.tsx']],
    ['mobile.overlay.connection-startup', ['ConnectionNoticeOverlay.tsx', 'ConnectionBanner.tsx']],
  ]) {
    const surface = surfaces.find(s=>s.id===id);
    assert.ok(surface, id);
    for (const end of ends) assert.ok(surface.styleSources.some(f=>f.endsWith(end)), `${id}: ${end}`);
  }
  for (const surface of mobileCatalogSurfaces()) assert.equal(defaultHumanAnnotation(surface.id).status, 'legacy');
  assert.ok(!surfaces.some(s=>/preview|listperf/.test(s.id) && s.platform==='mobile'));
  assert.equal(coverage.mapped.find(r=>r.path==='apps/mobile/app/index.tsx').surfaceId,'mobile.home');
});

test('Mobile new, removed, renamed routes and missing dev gates cannot silently pass', async (t) => {
  const { mobileRouteCoverage } = await import('../shared/design-inventory.mjs');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-mobile-inventory-'));
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
  const app = path.join(temp,'apps/mobile/app');fs.mkdirSync(app,{recursive:true});
  const catalog=[{id:'mobile.resource',mobileRoutes:['resources/[id].tsx']}];
  fs.mkdirSync(path.join(app,'resources'));fs.writeFileSync(path.join(app,'resources/[id].tsx'),'export default function Resource() { return <View />; }');
  assert.deepEqual(mobileRouteCoverage(temp,catalog).missing,[]);
  fs.writeFileSync(path.join(app,'new.tsx'),'export default function NewScreen() { return <View />; }');
  assert.deepEqual(mobileRouteCoverage(temp,catalog).missing,['apps/mobile/app/new.tsx']);
  fs.renameSync(path.join(app,'resources/[id].tsx'),path.join(app,'resources/[resourceId].tsx'));
  assert.deepEqual(mobileRouteCoverage(temp,catalog).stale,['resources/[id].tsx']);
  fs.writeFileSync(path.join(app,'listperf.tsx'),'export default function LiveScreen() { return <View />; }');
  assert.ok(mobileRouteCoverage(temp,catalog).missing.includes('apps/mobile/app/listperf.tsx'));
  const pluginPreview = path.join(app, 'plugin-management-preview.tsx');
  fs.writeFileSync(pluginPreview, 'export default function Preview() { return <View />; }');
  assert.ok(mobileRouteCoverage(temp,catalog).missing.includes('apps/mobile/app/plugin-management-preview.tsx'));
  fs.writeFileSync(pluginPreview, 'const demosEnabled = __DEV__ && process.env.EXPO_PUBLIC_CINDY_PLUGIN_DEMOS === "1"; export default function Preview() { if (!MOBILE_VISUAL_MOCK_ENABLED && !demosEnabled) return <Redirect href="/" />; return <View />; }');
  assert.equal(mobileRouteCoverage(temp,catalog).missing.includes('apps/mobile/app/plugin-management-preview.tsx'), false);
  const groupPreview = path.join(app, 'group-execution-preview.tsx');
  fs.writeFileSync(groupPreview, 'export default function Preview() { return <View />; }');
  assert.ok(mobileRouteCoverage(temp,catalog).missing.includes('apps/mobile/app/group-execution-preview.tsx'));
  fs.writeFileSync(groupPreview, 'export default function Preview() { if (!MOBILE_VISUAL_MOCK_ENABLED) return <Redirect href="/" />; return <View />; }');
  assert.equal(mobileRouteCoverage(temp,catalog).missing.includes('apps/mobile/app/group-execution-preview.tsx'), false);
});

test('Mobile reexports, embedded viewer HTML, platform variants and codepoint ordering survive closure', async (t) => {
  const { mobileStyleClosure } = await import('../shared/design-inventory.mjs');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-mobile-closure-'));
  t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
  const files={
    'apps/mobile/app/sample.tsx': "export { default } from '@/screen';",
    'apps/mobile/src/screen.ts': "export { default } from './Screen';",
    'apps/mobile/src/Screen.tsx': "import View from './View'; import { html } from './viewerHtml'; export default View;",
    'apps/mobile/src/View.ios.tsx':'export default function IOS() { return null; }',
    'apps/mobile/src/View.android.tsx':'export default function Android() { return null; }',
    'apps/mobile/src/viewerHtml.ts':'export const html = `<body></body>`;',
  };
  for(const [f,s] of Object.entries(files)){ const target=path.join(temp,...f.split('/'));fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,s); }
  const closure=mobileStyleClosure(temp,['apps/mobile/app/sample.tsx']);
  assert.deepEqual(closure,[...Object.keys(files)].filter(f=>f!=='apps/mobile/src/screen.ts').sort());
});

test('Mobile additions preserve every existing human decision byte and default only new rows', async () => {
  const { mobileCatalogSurfaces } = await import('../shared/design-inventory.mjs');
  const generated=renderGeneratedBlock([tinySurface()]);
  const human='\n| ID | owner | 迁移状态 | protected | 目标道路 | 下一动作 |\n| --- | --- | --- | --- | --- | --- |\n| `desktop.test.surface` | human | pilot | protected | approved route | keep exactly |\n';
  const doc=ensureHumanRows(`# Inventory\n${generated}${human}`,mobileCatalogSurfaces());
  assert.ok(doc.includes(human.trim()));
  assert.ok(doc.includes('| `mobile.chat.session` | unassigned | legacy |'));
});

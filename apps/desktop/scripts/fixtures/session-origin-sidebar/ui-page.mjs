import assert from 'node:assert/strict';

export default {
  name: 'session-origin-sidebar',
  entry: './fixture.tsx',
  viewport: { width: 780, height: 520 },
  real: 'SessionItem, SessionCard, PluginUiProvider, SessionOriginMark, SessionOriginChip, OrcaRemoteLeadBadge, SidebarFilterPopover and filterSidebarTasks with real themes and translations',
  notCovered: 'Host SQLite persistence, plugin runtime, remote device transport and navigation targets; uses representative fixture sessions and plugin states.',
  stubs: {
    'src/renderer/lib/makerChatStore': {
      partial: "import { makerChatStore as real } from './src/renderer/lib/makerChatStore'; export const makerChatStore = { ...real, ensureInitialMessages() {} };",
    },
    'src/renderer/cindy-brain/useInstalledGhosts': {
      partial: `const plugins = [{ enabled: true, approvedSessionBadges: ['cache'], dir: '/fixture', approval: { state: 'approved', revision: 'fixture' },
        manifest: { schemaVersion: 3, id: 'cache', name: '缓存助手', kind: 'chip', entry: 'main.js', version: '1', tools: [],
          mcpApps: { ui: { resources: [{ uri: 'ui://cache', file: 'cache.html' }], tools: {} },
            host: { contributions: [{ id: 'cache', title: '缓存', position: 'session.badge', kind: 'status' }] } } } }];
        export const useInstalledGhosts = () => plugins;`,
    },
    'src/renderer/contexts/AuthContext': {
      partial: 'export const useAuth = () => ({ dataOwnerId: "fixture", isAuthenticated: false });',
    },
    'src/renderer/contexts/PrRefsContext': {
      partial: 'export const usePrRefsForSession = () => []; export const usePrActions = () => ({ registerPrConsumer: () => () => {} });',
    },
    'src/renderer/features/device-link/useDeviceLinkDeviceList': {
      partial: 'export const useDeviceLinkDeviceList = () => [];',
    },
    'src/renderer/features/device-link/useMachineSwitcher': {
      partial: "export const useEffectiveSelectedMachineId = () => 'all'; export const useMachineSwitcher = () => ({ devices: [], select() {} });",
    },
    'src/renderer/features/cc-agent/hooks/useRemoteHostProjectOrders': {
      partial: "export const useLocalHostProjectOrder = () => ({ snapshot: undefined }); export const useRemoteHostProjectOrders = () => ({ orders: new Map() }); export const projectOrderWriteScopeForSelection = () => ({ kind: 'viewer' }); export const controllerManualOrderForDevice = () => [];",
    },
    'src/renderer/features/scheduler/lib/scheduleSessionBinding': {
      partial: 'export const useSessionBoundSchedules = () => [];',
    },
    'src/renderer/features/bots/botFollowScopes': {
      partial: 'export const useSessionFollowers = () => []; export const useSessionDelegatingBot = () => null; export const matchesTaskCreators = () => true;',
    },
  },
  cases: {
    badges: {
      about: 'Two local sessions with independent plugin cache deadlines in pinned, single and double rows',
      data: { badges: true }, viewport: { width: 344, height: 540 },
    },
    default: {
      about: 'Sidebar provenance icons for createdBySession and orcaRemoteLead, header chips, and unified automation + task-origin filters',
    },
  },
  async check(page, ui) {
    if (ui.data.badges) {
      const sidebar = page.getByTestId('badge-sidebar');
      const badges = sidebar.locator('[data-session-badge]');
      await badges.nth(5).waitFor();
      assert.equal(await sidebar.locator('time').count(), 6);
      const heights = () => sidebar.locator('[data-session-id]').evaluateAll(rows => rows.map(row => row.offsetHeight));
      const before = await heights();
      const more = await ui.t('ccAgent.sidebar.sessionMenu.moreActions');
      const archive = await ui.t('ccAgent.sidebar.sessionMenu.archived');
      for (const kind of ['card', 'text', 'list']) {
        const group = page.getByTestId(kind);
        const badge = group.locator('[data-session-badge="warning"]');
        await badge.hover();
        await page.getByRole('tooltip').filter({ hasText: '预计缓存剩余时间' }).first().waitFor();
        if (kind === 'text') await ui.capture('hover');
        await badge.click();
        assert.equal(await sidebar.getAttribute('data-active'), 'second');
        const first = group.locator('[data-session-id="first"]');
        await first.click();
        await first.getByRole('button', { name: more, exact: true }).click();
        await page.getByRole('menu').first().waitFor();
        await page.keyboard.press('Escape');
        await page.getByRole('menu').first().waitFor({ state: 'hidden' });
        await first.hover();
        await first.getByRole('button', { name: archive, exact: true }).click();
        await first.getByRole('button', { name: archive, exact: true }).click();
        assert.equal(await sidebar.getAttribute('data-archived'), kind + 'first');
        assert.equal(await sidebar.getAttribute('data-active'), 'first');
      }
      await page.mouse.move(1, 1);
      await sidebar.evaluate(el => { el.style.width = '175px'; });
      for (const kind of ['text', 'list']) {
        await page.getByTestId(kind).locator('[data-session-badge]').first().waitFor({ state: 'hidden' });
      }
      assert.equal(await sidebar.locator('time').count(), 6);
      assert.deepEqual(await heights(), before);
      await sidebar.evaluate(el => { el.style.width = ''; });
      await badges.nth(5).waitFor();
      await sidebar.locator('button').filter({ has: page.locator('svg.lucide-sliders-horizontal') }).click();
      await page.getByRole('menuitem').filter({ hasText: await ui.t('ccAgent.sidebar.taskInfoHeading') }).first().press('ArrowRight');
      const setting = page.getByRole('menuitemcheckbox', { name: await ui.t('ccAgent.sidebar.taskInfo.pluginBadges'), exact: true });
      await setting.click();
      await badges.first().waitFor({ state: 'hidden' });
      assert.deepEqual(await heights(), before);
      await page.keyboard.press('Escape');
      await page.keyboard.press('Escape');
      await page.mouse.click(1, 1);
      assert.equal(await sidebar.locator('time').count(), 6);
      return;
    }
    const textRows = page.locator('[data-testid="text-rows"] [data-session-id]');
    await textRows.first().waitFor();
    assert.equal(await textRows.count(), 5);
    assert.equal(await page.locator('[data-testid="text-rows"] [data-testid="session-origin-task-task-created"]').count(), 1);
    assert.equal(await page.locator('[data-testid="text-rows"] [data-testid="session-origin-orca-remote-orca-remote"]').count(), 1);
    assert.equal(await page.locator('[data-testid="text-rows"] [data-session-id="user-task"] [data-testid^="session-origin-"]').count(), 0);
    assert.equal(await page.getByTestId('session-header-origin-task-created').count(), 1);
    await ui.capture('before');

    await page
      .locator('button')
      .filter({ has: page.locator('svg.lucide-sliders-horizontal') })
      .click({ force: true });
    await page
      .getByRole('menuitem')
      .filter({ hasText: await ui.t('ccAgent.sidebar.hideHeading') })
      .first()
      .press('ArrowRight');
    await page
      .getByRole('menuitemcheckbox', { name: await ui.t('ccAgent.sidebar.hideOptions.automations'), exact: true })
      .click();
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="text-rows"] [data-session-id]').length === 3,
    );
    await page
      .getByRole('menuitemcheckbox', { name: await ui.t('ccAgent.sidebar.hideOptions.taskCreated'), exact: true })
      .click();
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="text-rows"] [data-session-id]').length === 2,
    );
    await ui.capture('filtered');
  },
};

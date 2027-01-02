export default {
  name: 'sidebar-status-dot-alignment',
  entry: './fixture.tsx',
  viewport: { width: 320, height: 520 },
  real: 'SidebarTopNav, ProjectsSection, SessionGroupNode, ProjectNode, DeviceSectionHeader, AutomationSessionGroupItem, SessionItem and SessionCard',
  notCovered: 'Full desktop shell, live IPC remote-desktop capability checks and persisted sidebar preferences.',
  stubs: {
    'src/renderer/contexts/AuthContext': {
      partial: 'export const useAuth = () => ({ dataOwnerId: "fixture", dataOwnerGeneration: 1, isAuthenticated: false });',
    },
    'src/renderer/contexts/PluginReviewUpdatesContext': {
      partial: 'export const usePluginReviewUpdates = () => ({ updates: [{ status: "approved", unread: true }] });',
    },
    'src/renderer/cindy-brain/useInstalledGhosts': {
      partial: 'export const useInstalledGhosts = () => []; export const readInstalledGhostsSnapshot = () => [];',
    },
    'src/renderer/cindy-brain/ghostUnreadStore': {
      partial: 'export const useAnyGhostUnread = () => false;',
    },
    'src/renderer/cindy-brain/ghostMainViews': {
      partial: 'export const useGhostMainViews = () => ({ declared: [], routeCapable: [], sidebarVisible: [] });',
    },
    'src/renderer/features/cc-agent/sidebar/conversationSearchContext': `export const useConversationSearchContext = () => ({
      search: { query: '', trimmed: '', lockedProjectKey: null, lockedSessionGroupName: null, setQuery: () => {}, resume: () => {}, clearLock: () => {}, status: 'idle', results: [], handleSelect: () => {} },
      allKnownProjects: [],
      openSignal: 0,
    });`,
    'src/renderer/features/device-link/useDeviceLinkDeviceList': {
      partial: `export const useDeviceLinkDeviceList = () => ([
        { deviceId: "remote-collapsed", name: "Studio", platform: "darwin", app: "cindy", appVersion: "1.0.0", deviceInfo: { modelLabel: "Mac mini" }, lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false },
        { deviceId: "remote-open", name: "Workstation", platform: "darwin", app: "cindy", appVersion: "1.0.0", deviceInfo: { modelLabel: "MacBook Pro" }, lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false },
      ]);
      export const useDeviceLinkDeviceListRequestState = () => ({ status: "ready", error: null });
      const iconInputs = {
        self: { deviceId: "local-device", platform: "darwin", modelLabel: "Mac Studio", osVersion: null, app: "cindy", name: "Local" },
        "remote-collapsed": { deviceId: "remote-collapsed", platform: "darwin", modelLabel: "Mac mini", osVersion: null, app: "cindy", name: "Studio" },
        "remote-open": { deviceId: "remote-open", platform: "darwin", modelLabel: "MacBook Pro", osVersion: null, app: "cindy", name: "Workstation" },
      };
      export const useDeviceLinkDeviceIconInputs = (target) => (target ? iconInputs[target] ?? null : null);`,
    },
    'src/renderer/features/remote-desktop/useRemoteDesktopAvailability': {
      partial: 'export const useRemoteDesktopAvailability = () => ({ available: true, checking: false, retryable: false, retry: () => {}, prepare: () => {}, markUnavailable: () => {} });',
    },
  },
  cases: {
    default: { about: 'Text mode: top nav, collapsed groups, project, automation group and task dots share one vertical column and swap on hover' },
    list: { about: 'List mode: collapsed groups, project, automation group and list task card dots share one vertical column' },
    devices: { about: 'Device grouping (text mode): each device header leads with its hardware icon (Mac Studio / Mac mini / MacBook); remote task rows end with the same icon; collapsed device dots align with nested group/project/task dots and swap on hover' },
    'remote-rows': { about: 'Flat list with the remote icon enabled: remote task rows end with their own device icon (Mac mini / MacBook) instead of a generic monitor; hovering the icon opens the same device card as the session title bar' },
    'devices-list': { about: 'Device grouping (list mode): collapsed device dots align with list cards and folder rows' },
    'project-folders': { about: 'Create and rename a project group, bring two local projects together, collapse it, and return projects to the sidebar' },
  },
  async ready(page) {
    await page.locator('[data-sidebar-right-status="done"]').first().waitFor();
  },
  async check(page, ui) {
    await page.mouse.move(4, 4);

    if (ui.case === 'project-folders') {
      const row = (name) => page.locator('[data-project-header]').filter({ hasText: name }).first();
      const moveMenu = async (name) => {
        await row(name).click({ button: 'right' });
        const label = await ui.t('ccAgent.sidebar.projectFolder.move');
        await page.getByRole('menuitem', { name: label }).hover();
      };
      const group = page.locator('[data-sidebar-project-folder]');
      const cindy = row('Cindy');
      const toolkit = row('Toolkit');

      await moveMenu('Cindy');
      await page.getByRole('menuitem', { name: await ui.t('ccAgent.sidebar.projectFolder.create') }).click();
      await page.getByRole('textbox', { name: await ui.t('ccAgent.sidebar.projectFolder.name') }).fill('Product');
      await page.getByRole('button', { name: await ui.t('ccAgent.sidebar.projectFolder.save') }).click();
      await group.locator(cindy).waitFor();

      await moveMenu('Toolkit');
      await page.getByRole('menuitemradio', { name: 'Product' }).click();
      await group.locator(toolkit).waitFor();
      await ui.capture('expanded');

      await group.getByRole('button', { name: 'Product', exact: true }).click();
      await group.locator(cindy).waitFor({ state: 'hidden' });
      await group.locator(toolkit).waitFor({ state: 'hidden' });
      await ui.capture('collapsed');

      const saved = await page.evaluate(() => {
        const key = 'cc-agent.sidebar.projectFolders.v1.owner.fixture';
        const folders = JSON.parse(localStorage.getItem(key) ?? '[]');
        window.dispatchEvent(new StorageEvent('storage', { key }));
        return folders.map(({ name, collapsed, projectKeys }) => ({ name, collapsed, count: projectKeys.length }));
      });
      if (saved.length !== 1 || saved[0].name !== 'Product' || !saved[0].collapsed || saved[0].count !== 2) {
        throw new Error(`Expected two projects in the saved, collapsed group: ${JSON.stringify(saved)}`);
      }
      await group.getByRole('button', { name: 'Product', exact: true, expanded: false }).waitFor();
      await group.getByRole('button', { name: await ui.t('ccAgent.sidebar.projectFolder.actions', { name: 'Product' }) }).click();
      await page.getByRole('menuitem', { name: await ui.t('ccAgent.sidebar.projectFolder.rename') }).click();
      await page.getByRole('textbox', { name: await ui.t('ccAgent.sidebar.projectFolder.name') }).fill('Client projects');
      await page.getByRole('button', { name: await ui.t('ccAgent.sidebar.projectFolder.save') }).click();
      await group.getByRole('button', { name: 'Client projects', exact: true, expanded: false }).click();
      await group.locator(toolkit).waitFor();

      await moveMenu('Toolkit');
      await page.getByRole('menuitemradio', { name: await ui.t('ccAgent.sidebar.projectFolder.ungrouped') }).click();
      await group.locator(toolkit).waitFor({ state: 'detached' });
      await toolkit.waitFor();
      await group.getByRole('button', { name: await ui.t('ccAgent.sidebar.projectFolder.actions', { name: 'Client projects' }) }).click();
      await page.getByRole('menuitem', { name: await ui.t('ccAgent.sidebar.projectFolder.remove') }).click();
      await group.waitFor({ state: 'detached' });
      await cindy.waitFor();
      await ui.capture('ungrouped');
      return;
    }

    const measureDoneDots = async () =>
      page.evaluate(() => {
        const results = [];
        const seen = new Set();
        for (const el of document.querySelectorAll('span.rounded-full')) {
          const style = window.getComputedStyle(el);
          const isGreenDot =
            el.style.backgroundColor.includes('--card-status-done') ||
            el.className.includes('--card-status-done');
          if (!isGreenDot) continue;
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0 || Number(style.opacity) === 0) continue;
          if (seen.has(el)) continue;
          seen.add(el);
          const row = el.closest('[role="button"], button, [data-session-id]') ?? el.parentElement;
          const isTopNav = !el.closest('[data-sidebar-right-status]') && !el.closest('[role="img"]');
          results.push({
            kind: isTopNav ? 'top-nav' : 'right-status',
            label: (row?.textContent ?? '').trim().slice(0, 32),
            centerX: Math.round((rect.left + rect.width / 2) * 10) / 10,
            centerY: Math.round((rect.top + rect.height / 2) * 10) / 10,
            width: Math.round(rect.width * 10) / 10,
          });
        }
        return results;
      });

    const dots = await measureDoneDots();
    const minCount = 4;
    if (dots.length < minCount) {
      throw new Error(`Expected at least ${minCount} visible done dots, got ${dots.length}: ${JSON.stringify(dots)}`);
    }

    const checked = (ui.case === 'list' || ui.case === 'devices-list')
      ? dots.filter((d) => d.kind === 'right-status')
      : dots;
    const xs = checked.map((d) => d.centerX);
    const spread = Math.max(...xs) - Math.min(...xs);
    if (spread > 1) {
      throw new Error(`Status dots are misaligned (spread=${spread}px): ${JSON.stringify(checked)}`);
    }

    await ui.capture('rest');

    const dialogueLabel = await ui.t('ccAgent.sidebar.dialogues');
    const dialogueRow = page
      .locator('[role="button"][aria-expanded="false"]')
      .filter({ hasText: dialogueLabel })
      .first();
    if (await dialogueRow.count()) {
      const createBtn = dialogueRow.getByRole('button').first();
      const restPointer = await createBtn.evaluate((el) => window.getComputedStyle(el.parentElement).pointerEvents);
      if (restPointer !== 'none') {
        throw new Error(`Collapsed dialogue create button should be pointer-events:none at rest, got ${restPointer}`);
      }
      await dialogueRow.hover();
      await page.waitForTimeout(180);
      const hoverState = await dialogueRow.evaluate((row) => {
        const dot = row.querySelector('[data-sidebar-right-status="done"]');
        const btn = row.querySelector('button');
        return {
          dotOpacity: dot ? Number(window.getComputedStyle(dot.parentElement).opacity) : null,
          btnOpacity: btn ? Number(window.getComputedStyle(btn.parentElement).opacity) : null,
          btnPointer: btn ? window.getComputedStyle(btn.parentElement).pointerEvents : null,
        };
      });
      if (hoverState.dotOpacity !== 0 || hoverState.btnOpacity !== 1 || hoverState.btnPointer !== 'auto') {
        throw new Error(`Collapsed dialogue hover should swap dot for create button: ${JSON.stringify(hoverState)}`);
      }
      await ui.capture('hover-dialogue');
      await page.mouse.move(4, 4);
      await page.waitForTimeout(180);
    }

    if (ui.case === 'remote-rows') {
      const trigger = page.locator('[data-device-info-trigger]').first();
      await trigger.hover();
      const card = page.locator('[role="tooltip"], [data-radix-popper-content-wrapper]').filter({ hasText: 'Studio' }).first();
      await card.waitFor({ timeout: 3000 });
      await ui.capture('hover-device-info');
      await page.mouse.move(4, 4);
      await page.waitForTimeout(180);
    }

    if (ui.case === 'devices' || ui.case === 'devices-list') {
      const studioBtn = page.locator('button[aria-expanded="false"]').filter({ hasText: 'Studio' }).first();
      await studioBtn.hover();
      await page.waitForTimeout(180);
      const deviceHover = await studioBtn.evaluate((btn) => {
        const dot = btn.querySelector('[data-sidebar-right-status="done"]');
        const host = btn.parentElement;
        const actionBtn = host?.querySelector('button[data-device-header-action="true"]');
        return {
          dotOpacity: dot ? Number(window.getComputedStyle(dot.parentElement).opacity) : null,
          actionOpacity: actionBtn ? Number(window.getComputedStyle(actionBtn.parentElement).opacity) : null,
          actionPointer: actionBtn ? window.getComputedStyle(actionBtn.parentElement).pointerEvents : null,
        };
      });
      if (deviceHover.dotOpacity !== 0 || deviceHover.actionOpacity !== 1 || deviceHover.actionPointer !== 'auto') {
        throw new Error(`Collapsed device hover should swap dot for action buttons: ${JSON.stringify(deviceHover)}`);
      }
      await ui.capture('hover-device');
      await page.mouse.move(4, 4);
    }
  },
};

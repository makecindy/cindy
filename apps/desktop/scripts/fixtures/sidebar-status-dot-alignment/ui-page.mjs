import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const avatarData =
  'data:image/png;base64,' +
  readFileSync(new URL('../../../../mobile/assets/bot-presets/cindy.png', import.meta.url)).toString('base64');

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
      partial: 'export const useRemoteDesktopAvailability = () => ({ available: true, checking: false, retryable: false, retry: () => {}, markUnavailable: () => {} });',
    },
  },
  cases: {
    'hierarchy-text': {
      data: { avatarData },
      viewport: { width: 320, height: 680 },
      about: 'Stronger hierarchy renders 3-level tree (device > project with custom icon > indented tasks with model icons) in compact text mode',
    },
    'hierarchy-list': {
      data: { avatarData },
      viewport: { width: 320, height: 780 },
      about: 'Stronger hierarchy renders 3-level tree with custom project icons, indented model icons, and aligned previews in list mode',
    },
    default: { about: 'Text mode: top nav, collapsed groups, project, automation group and task dots share one vertical column and swap on hover' },
    list: { about: 'List mode: collapsed groups, project, automation group and list task card dots share one vertical column' },
    devices: { about: 'Device grouping (text mode): each device header leads with its hardware icon (Mac Studio / Mac mini / MacBook); remote task rows end with the same icon; collapsed device dots align with nested group/project/task dots and swap on hover' },
    'remote-rows': { about: 'Flat list with the remote icon enabled: remote task rows end with their own device icon (Mac mini / MacBook) instead of a generic monitor; hovering the icon opens the same device card as the session title bar' },
    'devices-list': { about: 'Device grouping (list mode): collapsed device dots align with list cards and folder rows' },
  },
  async ready(page) {
    await page.locator('[data-sidebar-right-status="done"]').first().waitFor();
  },
  async check(page, ui) {
    // Move pointer to neutral area so no row starts hovered.
    await page.mouse.move(4, 4);

    if (ui.case === 'hierarchy-text' || ui.case === 'hierarchy-list') {
      const sidebar = page.locator('[data-ui-page-subject]');
      const deviceHeader = sidebar.locator('[data-sidebar-device-header]').first();
      const deviceTitle = sidebar.locator('[data-sidebar-device-title]').first();
      const cindyRow = sidebar.locator('[data-project-working-dir="local:/Projects/Cindy"] [data-project-header]');
      const toolkitHeader = sidebar.locator('[data-project-working-dir="local:/Projects/Toolkit"] [data-project-header]');
      const row = sidebar.locator('[data-session-id="proj-open-done"]');
      const title = sidebar.locator('[data-sidebar-project-title]').filter({ hasText: 'Toolkit' });
      const measure = () => row.evaluate(el => ({
        left: el.getBoundingClientRect().left,
        right: el.getBoundingClientRect().right,
        background: getComputedStyle(el).backgroundColor,
      }));
      await row.waitFor();
      const baseline = await measure();
      const baselineProjectLeft = await toolkitHeader.evaluate(el => el.getBoundingClientRect().left);
      const baselineDeviceLeft = await deviceHeader.evaluate(el => el.getBoundingClientRect().left);
      const baselineDeviceSize = await deviceTitle.evaluate(el => parseFloat(getComputedStyle(el).fontSize));
      const normalWeight = await title.evaluate(el => getComputedStyle(el).fontWeight);
      assert.equal(await sidebar.getAttribute('data-sidebar-stronger-hierarchy'), null);
      assert.equal(await cindyRow.locator('img').count(), 0);
      await ui.capture('default-hierarchy');

      const header = sidebar.locator('[class~="group/sidebar-header"]');
      await header.hover();
      const trigger = header.locator('button[aria-haspopup="menu"][aria-pressed]');
      await trigger.click();
      const option = page.getByRole('menuitemcheckbox', { name: await ui.t('ccAgent.sidebar.strongerHierarchy') });
      assert.equal(await option.getAttribute('aria-checked'), 'false');
      await option.click();
      assert.equal(await option.getAttribute('aria-checked'), 'true');
      await ui.capture('display-settings');
      await page.keyboard.press('Escape');
      await option.waitFor({ state: 'hidden' });
      await page.mouse.move(4, 4);
      await trigger.blur();
      await page.getByRole('tooltip').waitFor({ state: 'hidden' });

      await cindyRow.locator('img').waitFor();
      const enabled = await measure();
      const enabledProjectLeft = await toolkitHeader.evaluate(el => el.getBoundingClientRect().left);
      const enabledDeviceLeft = await deviceHeader.evaluate(el => el.getBoundingClientRect().left);
      const enabledDeviceSize = await deviceTitle.evaluate(el => parseFloat(getComputedStyle(el).fontSize));
      const strong = await title.evaluate(el => getComputedStyle(el).fontWeight);
      assert.equal(await row.getAttribute('aria-current'), 'page');
      const time = row.locator('[data-sidebar-task-time]');
      const secondary = await time.evaluate(el => {
        const actual = getComputedStyle(el).color;
        const probe = document.createElement('span');
        probe.style.color = 'var(--text-secondary-mid)';
        el.append(probe);
        const expected = getComputedStyle(probe).color;
        probe.remove();
        return { actual, expected };
      });
      assert.equal(secondary.actual, secondary.expected);
      if (ui.case === 'hierarchy-list') {
        const summary = row.locator('[data-sidebar-task-summary]');
        assert.ok((await summary.textContent()).trim());
        assert.equal(await summary.evaluate(el => getComputedStyle(el).color), secondary.actual);
      }
      assert.equal(await sidebar.getAttribute('data-sidebar-stronger-hierarchy'), 'true');
      assert.ok(enabledDeviceSize > baselineDeviceSize, 'Level 1 device title should step up');
      assert.equal(Math.round(enabledDeviceLeft - baselineDeviceLeft), 0);
      assert.equal(Math.round(enabledProjectLeft - baselineProjectLeft), 20);
      assert.equal(Math.round(enabled.left - baseline.left), 46);
      assert.equal(enabled.right, baseline.right);
      assert.equal(enabled.background, baseline.background);
      const deviceWeight = await deviceTitle.evaluate(el => Number(getComputedStyle(el).fontWeight));
      const taskTitle = row.locator('[data-sidebar-task-title] > span').first();
      const taskSize = await taskTitle.evaluate(el => parseFloat(getComputedStyle(el).fontSize));
      const projectSize = await title.evaluate(el => parseFloat(getComputedStyle(el).fontSize));
      assert.ok(deviceWeight > Number(strong), 'Level 1 device weight should be heavier than Level 2 project');
      assert.ok(enabledDeviceSize > projectSize && projectSize > taskSize, 'Font size should step down across all 3 tree levels');
      assert.ok(Number(strong) > Number(normalWeight));
      assert.equal(await toolkitHeader.locator('[data-sidebar-project-icon="custom"]').count(), 1);
      assert.equal(await toolkitHeader.locator('[data-sidebar-tree-chevron="true"]').count(), 1);
      assert.equal(await sidebar.getAttribute('data-sidebar-hierarchy-guides'), 'strong');
      await ui.capture('stronger-hierarchy');

      // Switch tree guide lines from strong -> subtle -> none via the settings submenu.
      const deviceChildren = sidebar.locator('[data-sidebar-device-children]').first();
      const readGuideLine = () =>
        deviceChildren.evaluate((el) => {
          const style = getComputedStyle(el, '::before');
          return { display: style.display, width: style.width };
        });
      assert.equal((await readGuideLine()).width, '2px');

      await header.hover();
      await trigger.click();
      const guideTrigger = page.getByRole('menuitem', {
        name: new RegExp(`^${await ui.t('ccAgent.sidebar.hierarchyGuideLineHeading')}`),
      });
      await guideTrigger.hover();
      const subtleOption = page.getByRole('menuitem', {
        name: await ui.t('ccAgent.sidebar.hierarchyGuideLine.subtle'),
        exact: true,
      });
      await subtleOption.waitFor();
      await subtleOption.click();
      assert.equal(await sidebar.getAttribute('data-sidebar-hierarchy-guides'), 'subtle');
      assert.equal((await readGuideLine()).width, '1px');
      await page.keyboard.press('Escape');
      await option.waitFor({ state: 'hidden' });
      await page.mouse.move(4, 4);
      await trigger.blur();
      await page.getByRole('tooltip').waitFor({ state: 'hidden' });
      await ui.capture('guides-subtle');

      await header.hover();
      await trigger.click();
      await guideTrigger.hover();
      const noneOption = page.getByRole('menuitem', {
        name: await ui.t('ccAgent.sidebar.hierarchyGuideLine.none'),
        exact: true,
      });
      await noneOption.waitFor();
      await noneOption.click();
      assert.equal(await sidebar.getAttribute('data-sidebar-hierarchy-guides'), 'none');
      assert.equal((await readGuideLine()).display, 'none');
      await page.keyboard.press('Escape');
      await option.waitFor({ state: 'hidden' });
      await page.mouse.move(4, 4);
      await trigger.blur();
      await page.getByRole('tooltip').waitFor({ state: 'hidden' });
      await ui.capture('guides-none');
      return;
    }

    const measureDoneDots = async () =>
      page.evaluate(() => {
        const results = [];
        const seen = new Set();
        // Measure every green dot rendered in the sidebar (SidebarRightStatusIndicator,
        // AutomationSessionGroupItem inline dot, and SidebarTopNav AttentionDot).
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

    // In list mode, SidebarTopNav stays on pill-row geometry (2px right of list cards),
    // while all task-list rows/folders/device headers share one exact vertical column.
    const checked = (ui.case === 'list' || ui.case === 'devices-list')
      ? dots.filter((d) => d.kind === 'right-status')
      : dots;
    const xs = checked.map((d) => d.centerX);
    const spread = Math.max(...xs) - Math.min(...xs);
    if (spread > 1) {
      throw new Error(`Status dots are misaligned (spread=${spread}px): ${JSON.stringify(checked)}`);
    }

    await ui.capture('rest');

    // Verify hover-replacement on collapsed dialogue folder (when present).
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

    // Hovering a remote device icon opens the same device card as the session title bar.
    if (ui.case === 'remote-rows') {
      const trigger = page.locator('[data-device-info-trigger]').first();
      await trigger.hover();
      const card = page.locator('[role="tooltip"], [data-radix-popper-content-wrapper]').filter({ hasText: 'Studio' }).first();
      await card.waitFor({ timeout: 3000 });
      await ui.capture('hover-device-info');
      await page.mouse.move(4, 4);
      await page.waitForTimeout(180);
    }

    // Verify hover-replacement on collapsed remote device header in device cases.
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

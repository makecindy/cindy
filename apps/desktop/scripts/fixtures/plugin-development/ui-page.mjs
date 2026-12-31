import assert from 'node:assert/strict';

async function checkWallpaperText(hint) {
  const contrast = await hint.evaluate(el => {
    const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    function paint(color) {
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      const channels = Array.from(context.getImageData(0, 0, 1, 1).data.slice(0, 3), byte => {
        const value = byte / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      });
      return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
    }
    return ['black', 'white'].map(wallpaper => {
      paint(wallpaper);
      const background = paint(getComputedStyle(el.parentElement).backgroundColor);
      const text = paint(getComputedStyle(el).color);
      return (Math.max(text, background) + 0.05) / (Math.min(text, background) + 0.05);
    });
  });
  assert.ok(Math.min(...contrast) >= 4.5, `Wallpaper text contrast: ${contrast.join(', ')}`);
}

async function openInstalledPermissions(page, ui) {
  const record = page.getByRole('region', { name: await ui.t('settings.ghosts.detail.recordTitle'), exact: true });
  const summary = record.locator('summary').filter({ hasText: await ui.t('settings.ghosts.detail.permissionsTitle') });
  const details = summary.locator('..');
  if (!await details.evaluate(element => element.open)) await summary.click();
  return { summary, details };
}

export default {
  name: 'plugin-development', entry: './fixture.tsx', viewport: { width: 900, height: 900 },
  real: 'Installed plugin details, development identity label, browser selection and permission rows',
  notCovered: 'Native registration, actual accounts and PDF preview; host data is simulated.',
  stubs: {
    'src/renderer/contexts/AuthContext': `export const useAuth = () => ({ mode: 'cloud', dataOwnerId: 'fixture', dataOwnerGeneration: 1, isAuthenticated: true, user: { id: 'fixture-user', membershipKind: 'personal' } }); export const useOptionalAuthUser = () => null; export const useOptionalAuthDeviceId = () => 'fixture'; export const useOptionalDataOwnerGeneration = () => 1;`,
    'src/renderer/contexts/PluginReviewUpdatesContext': `const value = { updates: [], refresh: async () => {}, markRead: async () => {} }; export const usePluginReviewUpdates = () => value;`,
  },
  cases: {
    default: { about: 'Development instance and browser selection' },
    narrow: { about: 'Development details at phone width', viewport: { width: 360, height: 900 } },
    authoring: { about: 'Choose the exact local or market instance before submission', viewport: { width: 360, height: 900 } },
    market: { about: 'Market details do not offer in-place file updates' },
    'mixed-install': { about: 'Full install dialog with permissions across categories', viewport: { width: 560, height: 760 } },
    'prompt-install': { about: 'Inline action install consent with readable permissions', viewport: { width: 440, height: 620 } },
    'prompt-update': { about: 'Inline action update with distinct added and removed permissions', viewport: { width: 440, height: 620 } },
    'mcp-app-permissions': { about: 'Plugin views grouped in permissions for an installed inline-action plugin', viewport: { width: 760, height: 820 } },
    permissions: { about: 'Explicit auto-tool and native-host permission rows', viewport: { width: 360, height: 900 } },
    'host-tools': { about: 'Installed Host tool declarations without supplementary approval' },
    storage: { about: 'Plugin storage disclosure with simulated usage', viewport: { width: 420, height: 940 } },
    'storage-custom': { about: 'Unavailable custom storage on a narrow window', viewport: { width: 360, height: 940 } },
    'surface-alignment': { about: 'Equal plugin section widths and shared wallpaper fill', viewport: { width: 1240, height: 1050 } },
    'retired-wallpaper': { about: 'The retired simulator shares its wallpaper with the back bar.', viewport: { width: 840, height: 660 } },
    'remote-source': { about: 'Remote plugin provenance without a misleading local detail link', viewport: { width: 360, height: 240 } },
    'host-tool-permissions': { about: 'Install consent for the five Host tool groups', viewport: { width: 360, height: 900 } },
  },
  async check(page, ui) {
    if (ui.case === 'retired-wallpaper') {
      const back = page.getByTestId('plugin-detail-top-bar');
      const canvasFill = () => back.evaluate(el => getComputedStyle(el.parentElement).backgroundColor);
      const plain = await canvasFill();
      await page.evaluate(() => { document.documentElement.dataset.wallpaperActive = 'true'; });
      await ui.capture('wallpaper');
      if (ui.role === 'before') return;
      assert.notEqual(plain, 'rgba(0, 0, 0, 0)');
      assert.equal(await canvasFill(), 'rgba(0, 0, 0, 0)');
      await checkWallpaperText(page.getByText(await ui.t('settings.ghosts.retirement.embeddedSimulator.dataNotice'), { exact: true }));
      return;
    }
    if (ui.case === 'mcp-app-permissions') {
      const { summary, details } = await openInstalledPermissions(page, ui);
      const draft = details.getByText(await ui.t('settings.ghosts.perm.hostUi.capabilities.draft'), { exact: true });
      await draft.waitFor({ state: 'visible' });
      const row = draft.locator('..');
      assert.equal(await row.getByText(await ui.t('settings.ghosts.perm.uiHost'), { exact: true }).count(), 1);
      assert.equal(await page.getByText('read_prompt', { exact: true }).count(), 0);
      await summary.scrollIntoViewIfNeeded();
      await ui.capture('permissions');
      return;
    }
    if (ui.case === 'surface-alignment') {
      await page.getByText(await ui.t('settings.ghosts.backgroundTasks.empty'), { exact: true }).waitFor();
      await page.getByText(await ui.t('settings.ghosts.handoff.empty'), { exact: true }).waitFor();
      await page.getByText(await ui.t('settings.ghosts.controlPoints.title'), { exact: true }).waitFor();
      await page.getByText(await ui.t('settings.ghosts.detail.sidebarEntryTitle'), { exact: true }).waitFor();
      await page.getByText(await ui.t('settings.ghosts.detail.fileOpenerTitle'), { exact: true }).waitFor();
      const cards = page.locator([
        '[data-plugin-detail-end]', '.ghost-errand-prefs',
        'section div.min-h-20[class*="settings-theme-card-bg"]',
        ...['ghost-background-tasks-title', 'ghost-control-points-title', 'ghost-handoff-title']
          .map(id => `section[aria-labelledby="${id}"] > [class*="settings-theme-card-bg"]`),
      ].join(', '));
      const measure = () => cards.evaluateAll(elements => elements.map(el => ({
        left: el.getBoundingClientRect().left,
        right: el.getBoundingClientRect().right,
        fill: getComputedStyle(el).backgroundColor,
      })));
      const plain = await measure();
      assert.equal(plain.length, 7);
      assert.ok(plain.every(card => card.left === plain[0].left && card.right === plain[0].right && card.fill === plain[0].fill));
      const taskRefresh = page.getByRole('button', { name: await ui.t('settings.ghosts.backgroundTasks.refresh'), exact: true });
      const filesRefresh = page.getByRole('button', { name: await ui.t('settings.ghosts.handoff.refresh'), exact: true });
      const rightEdge = locator => locator.evaluate(el => el.getBoundingClientRect().right);
      assert.equal(await rightEdge(taskRefresh), await rightEdge(filesRefresh));
      await page.evaluate(() => document.documentElement.dataset.wallpaperActive = 'true');
      const wallpaper = await measure();
      assert.notEqual(wallpaper[0].fill, plain[0].fill);
      assert.ok(wallpaper.every(card => card.fill === wallpaper[0].fill));
      const topBar = page.getByTestId('plugin-detail-top-bar');
      const backdrop = () => topBar.evaluate(el => {
        const style = getComputedStyle(el);
        return { image: style.backgroundImage, attachment: style.backgroundAttachment, filter: style.backdropFilter, transition: style.transitionProperty };
      });
      const wallpaperBar = await backdrop();
      assert.equal(wallpaperBar.image, await page.locator('body').evaluate(el => getComputedStyle(el, '::before').backgroundImage));
      assert.notEqual(wallpaperBar.image, 'none');
      assert.ok(wallpaperBar.attachment.split(', ').every(value => value === 'fixed'));
      assert.equal(wallpaperBar.transition, 'none');
      await topBar.evaluate(async bar => {
        const scroller = bar.closest('main');
        const original = getComputedStyle(bar).backgroundImage;
        const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
        for (const offset of [450, 0, 750, 0, 350]) {
          const previous = scroller.scrollTop;
          scroller.scrollTop = offset;
          await frame();
          if (scroller.scrollTop === previous) throw new Error(`Rapid scroll to ${offset} did not move the page from ${previous}`);
          if (getComputedStyle(bar).backgroundImage !== original) throw new Error('Header wallpaper switched during rapid scroll');
        }
      });
      await page.locator('[data-plugin-detail-end]').scrollIntoViewIfNeeded();
      await page.waitForFunction(() =>
        document.querySelector('[data-testid="plugin-detail-top-bar"]')?.classList.contains('bg-[var(--surface)]'));
      const crossfade = await topBar.evaluate(bar => {
        const root = document.documentElement;
        root.style.setProperty('--app-wallpaper-previous-image', 'linear-gradient(red, red)');
        root.dataset.wallpaperTransition = 'true';
        const oldHeader = getComputedStyle(bar, '::before');
        const oldCanvas = getComputedStyle(document.body, '::after');
        const result = { header: oldHeader.backgroundImage, canvas: oldCanvas.backgroundImage, attachment: oldHeader.backgroundAttachment };
        delete root.dataset.wallpaperTransition;
        root.style.removeProperty('--app-wallpaper-previous-image');
        return result;
      });
      assert.notEqual(crossfade.canvas, 'none');
      assert.equal(crossfade.header, crossfade.canvas);
      assert.ok(crossfade.attachment.split(', ').every(value => value === 'fixed'));
      await page.evaluate(() => document.documentElement.dataset.wallpaperBlur = 'true');
      assert.notEqual((await backdrop()).filter, 'none');
      await page.evaluate(() => delete document.documentElement.dataset.wallpaperBlur);
      await ui.capture('wallpaper-aligned');
      if (ui.role !== 'before') {
        for (const key of ['backgroundTasks', 'controlPoints', 'handoff']) {
          const hint = page.getByText(await ui.t(`settings.ghosts.${key}.description`), { exact: true });
          await checkWallpaperText(hint);
        }
      }
      await page.evaluate(() => delete document.documentElement.dataset.wallpaperActive);
      assert.equal((await backdrop()).image, 'none');
      const solidBar = await topBar.evaluate(el => getComputedStyle(el).backgroundColor);
      await page.evaluate(() => document.documentElement.dataset.desktopBackground = 'true');
      assert.notEqual((await backdrop()).filter, 'none');
      assert.notEqual(await topBar.evaluate(el => getComputedStyle(el).backgroundColor), solidBar);
      await ui.capture('desktop-transparent');
      return;
    }
    if (ui.case === 'storage' || ui.case === 'storage-custom') {
      const summary = page.locator('summary').filter({ has: page.getByText(await ui.t('settings.ghosts.library.title'), { exact: true }) });
      const custom = ui.case === 'storage-custom';
      const location = page.getByText(custom ? '/Volumes/ExternalStorage/Documents/PluginData/BrowserArchive'
        : await ui.t('settings.ghosts.library.locationDefault'), { exact: true });
      await page.getByText(await ui.t('settings.ghosts.detail.infoTitle'), { exact: true }).scrollIntoViewIfNeeded();
      assert.equal(await location.count(), 0);
      await ui.capture('storage-collapsed');
      await summary.evaluate(element => element.click());
      await location.waitFor();
      if (custom) {
        await page.getByText(await ui.t('settings.ghosts.library.stateDiskMissing'), { exact: true }).waitFor();
        await page.getByRole('button', { name: await ui.t('settings.ghosts.library.unbind'), exact: true }).waitFor();
      }
      await page.getByRole('button', { name: await ui.t('settings.ghosts.library.deleteData'), exact: true }).scrollIntoViewIfNeeded();
      await ui.capture('storage-expanded');
      return;
    }
    if (ui.case === 'remote-source') {
      assert.equal(await page.getByRole('button').count(), 0);
      return;
    }
    if (ui.case === 'mixed-install') {
      const dialog = page.getByRole('alertdialog');
      assert.equal(await dialog.getByRole('heading', { name: await ui.t('settings.ghosts.installConsent.purposeTitle'), exact: true }).count(), 1);
      const risks = dialog.getByRole('heading', { name: await ui.t('settings.ghosts.installConsent.risksTitle'), exact: true }).locator('..');
      assert.equal(await risks.getByText(await ui.t('settings.ghosts.installConsent.riskConsequences.userFiles'), { exact: true }).count(), 1);
      assert.equal(await risks.getByRole('listitem').count(), 1);
      assert.equal(await dialog.getByRole('button', { name: await ui.t('settings.ghosts.installConsent.confirmInstall'), exact: true }).isVisible(), true);
      const permissions = dialog.getByText(await ui.t('settings.ghosts.detail.permissionsTitle'), { exact: true });
      assert.equal(await permissions.locator('..').getAttribute('open'), null);
      await ui.capture('summary');
      const riskToggle = risks.getByRole('button', { name: await ui.t('settings.ghosts.installConsent.risksTitle'), exact: true });
      assert.equal(await riskToggle.getAttribute('aria-expanded'), 'true');
      await riskToggle.press('Space');
      assert.equal(await riskToggle.getAttribute('aria-expanded'), 'false');
      assert.equal(await risks.getByRole('listitem').count(), 0);
      await ui.capture('risks-collapsed');
      await riskToggle.press('Enter');
      assert.equal(await riskToggle.getAttribute('aria-expanded'), 'true');
      assert.equal(await risks.getByRole('listitem').count(), 1);
      await permissions.click();
      for (const key of ['deviceAndFiles', 'accountsAndNetwork', 'tasksAndModels', 'codeAndBackground', 'interfaceAndNotifications']) {
        assert.equal(await dialog.getByRole('heading', { name: await ui.t('settings.ghosts.installConsent.permissionGroups.' + key), exact: true }).count(), 1);
      }
      return;
    }
    if (ui.case === 'prompt-install' || ui.case === 'prompt-update') {
      if (ui.case === 'prompt-update') {
        const overview = page.getByRole('heading', { name: await ui.t('settings.ghosts.contribution.releaseNotes'), exact: true }).locator('..');
        assert.equal(await overview.getByText(await ui.t('settings.ghosts.installConsent.changedSummary'), { exact: true }).count(), 1);
        assert.equal(await overview.getByText(/api\.example\.test/).count(), 1);
        if (ui.locale.startsWith('zh')) assert.match(await overview.locator('dd').first().innerText(), /、/);
        const risks = page.getByRole('heading', { name: await ui.t('settings.ghosts.installConsent.risksTitle'), exact: true }).locator('..');
        const changed = risks.getByRole('heading', { name: await ui.t('settings.ghosts.installConsent.changedRisks'), exact: true }).locator('..');
        assert.equal(await changed.getByText(await ui.t('settings.ghosts.installConsent.riskOutcomes.localProgram'), { exact: true }).count(), 1);
        assert.equal(await changed.getByText(await ui.t('settings.ghosts.installConsent.riskConsequences.residentProgramAdded'), { exact: true }).count(), 1);
        assert.equal(await risks.getByRole('heading', { name: await ui.t('settings.ghosts.installConsent.retainedRisks'), exact: true }).count(), 0);
        const riskToggle = risks.getByRole('button', { name: await ui.t('settings.ghosts.installConsent.risksTitle'), exact: true });
        await riskToggle.click();
        assert.equal(await risks.getByRole('listitem').count(), 0);
        await riskToggle.click();
        assert.equal(await risks.getByRole('listitem').count(), 1);
      } else {
        assert.equal(await page.getByRole('heading', { name: await ui.t('settings.ghosts.installConsent.risksTitle'), exact: true }).count(), 0);
      }
      await ui.capture('overview');
      await page.getByText(await ui.t('settings.ghosts.detail.permissionsTitle'), { exact: true }).click();
      assert.equal(await page.getByText(await ui.t('settings.ghosts.perm.hostUi.capabilities.draft'), { exact: true }).count(), 1);
      assert.equal(await page.getByText(await ui.t('settings.ghosts.perm.mcpUi'), { exact: true }).count(), 0);
      const details = page.locator('details details').filter({ hasText: 'read_prompt' });
      assert.equal(await details.count(), 1);
      assert.equal(await details.getAttribute('open'), null);
      if (ui.case === 'prompt-update') {
        const removed = page.getByRole('heading', { name: await ui.t('settings.ghosts.installConsent.removedTitle'), exact: true }).locator('..');
        assert.equal(await removed.getByText(/api\.example\.test/).count(), 1);
      }
      await ui.capture('summary');
      await details.locator('summary').click();
      assert.notEqual(await details.getAttribute('open'), null);
      return;
    }
    if (ui.case === 'permissions' || ui.case === 'host-tool-permissions') return;
    if (ui.case === 'host-tools') {
      await ui.capture('installed-host-capabilities');
      const { details } = await openInstalledPermissions(page, ui);
      const more = details.locator('button[aria-controls][aria-expanded]');
      assert.equal(await more.getAttribute('aria-expanded'), 'false');
      await more.click();
      assert.equal(await more.getAttribute('aria-expanded'), 'true');
      for (const key of ['hostTools_history', 'hostTools_control', 'hostTools_handoff', 'hostTools_settings', 'hostTools_scheduler', 'subscribeMessage', 'subscribeTaskState']) {
        assert.equal(await details.getByText(await ui.t(`settings.ghosts.perm.${key}`), { exact: true }).count(), 1);
      }
      await details.getByText(await ui.t('settings.ghosts.perm.hostTools_schedulerDetail'), { exact: true }).scrollIntoViewIfNeeded();
      await ui.capture('scheduler-permission');
      return;
    }
    if (ui.case === 'authoring') {
      const versions = page.getByRole('navigation', { name: await ui.t('settings.ghosts.contribution.history'), exact: true });
      await versions.getByRole('combobox', { name: await ui.t('settings.ghosts.contribution.localVersion'), exact: true }).click();
      await page.getByRole('option', { name: `1.1.0 · ${await ui.t('settings.ghosts.page.origin.local')}`, exact: true }).click();
      const button = page.getByRole('button', { name: await ui.t('settings.ghosts.contribution.submitVersion', { version: '1.1.0' }), exact: true });
      await button.waitFor();
      await ui.capture('local-selected');
      await button.click();
      assert.equal(await page.locator('html').getAttribute('data-submitted-instance'), '_ns__local__example');
      return;
    }
    if (ui.case === 'market') {
      await page.getByRole('button', { name: await ui.t('settings.ghosts.detail.moreActions'), exact: true }).click();
      assert.equal(await page.getByRole('menuitem', { name: await ui.t('settings.ghosts.detail.updateFromFile'), exact: true }).count(), 0);
      await ui.capture('market-actions');
      return;
    }

    const details = page.getByText(await ui.t('settings.ghosts.detail.infoTitle'), { exact: true });
    await details.click();
    await page.getByText(await ui.t('settings.ghosts.detail.localDevelopment'), { exact: true }).waitFor();
    await details.click();
    const button = page.getByRole('button', { name: await ui.t('settings.ghosts.detail.browserUse'), exact: true });
    await button.click();
    await page.getByRole('status').filter({ hasText: await ui.t('settings.ghosts.detail.browserActivated') }).waitFor();
    await ui.capture('browser-selected');
  },
};

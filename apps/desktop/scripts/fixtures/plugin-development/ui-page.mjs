import assert from 'node:assert/strict';
export default {
  name: 'plugin-development', entry: './fixture.tsx', viewport: { width: 900, height: 900 },
  real: 'Installed plugin details, development identity label, browser selection and permission rows',
  notCovered: 'Native registration, actual accounts and PDF preview; host data is simulated.',
  stubs: {
    'src/renderer/contexts/AuthContext': `export const useAuth = () => ({ mode: 'cloud', dataOwnerId: 'fixture', dataOwnerGeneration: 1, isAuthenticated: true, user: { id: 'fixture-user', membershipKind: 'personal' } }); export const useOptionalAuthUser = () => null; export const useOptionalAuthDeviceId = () => 'fixture'; export const useOptionalDataOwnerGeneration = () => ({ dataOwnerId: 'fixture', generation: 1 });`,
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
    'mcp-app-permissions': { about: 'MCP Apps grouped in permissions for an installed inline-action plugin', viewport: { width: 760, height: 820 } },
    permissions: { about: 'Explicit auto-tool and native-host permission rows', viewport: { width: 360, height: 900 } },
    'host-tools': { about: 'Installed Host tool declarations without supplementary approval' },
    'remote-source': { about: 'Remote plugin provenance without a misleading local detail link', viewport: { width: 360, height: 240 } },
    'host-tool-permissions': { about: 'Install consent for the five Host tool groups', viewport: { width: 360, height: 900 } },
  },
  async check(page, ui) {
    if (ui.case === 'mcp-app-permissions') {
      const record = page.getByRole('region', { name: await ui.t('settings.ghosts.detail.recordTitle'), exact: true });
      const permissions = record.locator('summary').filter({ hasText: await ui.t('settings.ghosts.detail.permissionsTitle') });
      if (!await permissions.locator('..').evaluate(details => details.open)) await permissions.click();
      const draft = record.getByText(await ui.t('settings.ghosts.perm.hostUi.capabilities.draft'), { exact: true });
      await draft.waitFor({ state: 'visible' });
      const row = draft.locator('..');
      assert.equal(await row.getByText(await ui.t('settings.ghosts.perm.uiHost'), { exact: true }).count(), 1);
      assert.equal(await page.getByText('read_prompt', { exact: true }).count(), 0);
      await permissions.scrollIntoViewIfNeeded();
      await ui.capture('permissions');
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
      await page.getByRole('button', { name: await ui.t('settings.ghosts.detail.viewAllPermissions'), exact: true }).click();
      for (const key of ['hostTools_history', 'hostTools_control', 'hostTools_handoff', 'hostTools_settings', 'hostTools_scheduler', 'subscribeMessage', 'subscribeTaskState']) {
        assert.equal(await page.getByRole('dialog').getByText(await ui.t(`settings.ghosts.perm.${key}`), { exact: true }).count(), 1);
      }
      await page.getByRole('dialog').getByText(await ui.t('settings.ghosts.perm.hostTools_schedulerDetail'), { exact: true }).scrollIntoViewIfNeeded();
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

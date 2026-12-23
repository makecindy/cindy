import assert from 'node:assert/strict';

export default {
  name: 'provider-group-accounts',
  entry: './fixture.tsx',
  viewport: { width: 900, height: 620 },
  real: 'ProviderGroupSection, RemoteProviderGroupMembers, GroupMemberQuota, GroupMemberAccountList, QuotaHoverCard shared columns, translations and themes',
  notCovered:
    'Real subscription reads, sign-in and other computers over device link. Accounts and usage are fixture data.',
  stubs: {
    'src/renderer/hooks/useProviders': `
      const { data } = JSON.parse(document.getElementById('ui-page-context').textContent);
      const count = data.peerAccounts || data.single ? 1 : data.states ? 3 : 2;
      const accounts = data.pending ? { subscriptionAccountPool: 'anthropic' } : {
        subscriptionAccountKeys: Array.from({ length: count }, (_, index) => 'demo-' + (index + 1)),
      };
      export const useProviders = () => ({
      providers: [{
        ...accounts,
        id: 'anthropic',
        name: 'Anthropic',
        source: 'builtin',
        connected: true,
        auth: { method: 'oauth', native: 'claude' },
        routing: {},
      }],
    });`,
  },
  cases: {
    'local-three-accounts': {
      about: 'Local group management expands two computers with three accounts by default',
      viewport: { width: 900, height: 760 },
      data: { peerAccounts: 2 },
    },
    'local-five-accounts': {
      about: 'Local group management leaves two computers with five accounts collapsed',
      data: { peerAccounts: 4 },
    },
    'remote-three-accounts': {
      about: 'Remote group details expand two computers with three accounts by default',
      viewport: { width: 900, height: 760 },
      data: { remote: true, peerAccounts: 2 },
    },
    'remote-five-accounts': {
      about: 'Remote group details leave two computers with five accounts collapsed',
      data: { remote: true, peerAccounts: 4 },
    },
    default: {
      about: 'Two signed-in accounts on one computer, one nearly out of weekly quota',
      data: {},
    },
    states: {
      about: 'A paused account and one that needs signing in again',
      data: { states: true },
    },
    'missing-usage': {
      about: 'An authenticated account whose first usage snapshot is unavailable',
      data: { missingUsage: true },
    },
    narrow: {
      about: 'Long account names at a narrow settings width',
      viewport: { width: 420, height: 760 },
      data: { long: true },
    },
    single: {
      about: 'One account displays its own quota without a repeated account name',
      data: { single: true },
    },
    'single-added-paused': {
      about: 'A paused account is excluded and cannot restore the default quota card',
      data: { singleAdded: 'paused' },
    },
    'single-added-signed-out': {
      about: 'One added account needs login and never borrows the unused default quota',
      data: { singleAdded: 'signed-out' },
    },
    'pending-accounts': {
      about: 'The local row never shrinks while its account list is pending',
      data: { pending: true },
    },
    'pending-remote-accounts': {
      about: 'The remote row keeps its height through mouse and keyboard expansion',
      data: { pending: true, remote: true },
    },
  },
  async ready(page) {
    if (await page.locator('main[data-pending-accounts]').count()) {
      await page.locator('[data-member-state="available"]').first().waitFor();
      return;
    }
    const peerCount = Number(await page.locator('main').getAttribute('data-peer-accounts'));
    if (peerCount) {
      await page.locator('[data-member-state="available"]').nth(1).waitFor();
      if (peerCount > 2) return;
      await page.getByTestId('provider-group-member-account').nth(2).waitFor();
      return;
    }
    await page.locator('[data-testid="provider-group-member"] button[aria-expanded="true"]').first().waitFor();
    await page
      .getByTestId('provider-group-member-quota')
      .locator('[role="progressbar"], [data-testid="provider-group-member-account"], p')
      .first()
      .waitFor();
  },
  async check(page, ui) {
    assert.equal(
      await page.locator('main').evaluate((element) => element.scrollWidth <= element.clientWidth),
      true,
    );
    if (ui.data.peerAccounts) {
      const rows = page.getByTestId(ui.data.remote ? 'remote-provider-group-member' : 'provider-group-member');
      const expanded = ui.data.peerAccounts === 2;
      assert.equal(await rows.count(), 2);
      assert.equal(await rows.locator(`button.group[aria-expanded="${expanded}"]`).count(), 2);
      assert.equal(await page.getByTestId('provider-group-member-quota').count(), expanded ? 2 : 0);
      assert.equal(await page.getByTestId('provider-group-member-account').count(), expanded ? 3 : 0);
      return;
    }
    if (ui.data.pending) {
      const rowSelector = ui.data.remote
        ? '[data-testid="remote-provider-group-member"]'
        : '[data-testid="provider-group-member"]';
      const row = page.locator(rowSelector).first();
      const button = row.locator('button[aria-expanded]').first();
      for (const interaction of ['mouse', 'keyboard']) {
        await row.evaluate((element) => {
          const button = element.querySelector('button[aria-expanded]');
          const probe = {
            initial: element.getBoundingClientRect().height,
            initialContainer: element.parentElement.getBoundingClientRect().height,
            samples: [], running: true,
          };
          window.__quotaHeightProbe = probe;
          const sample = () => {
            probe.samples.push({
              height: element.getBoundingClientRect().height,
              container: element.parentElement.getBoundingClientRect().height,
              button: button.getBoundingClientRect().height,
              accounts: element.querySelectorAll('[data-testid="provider-group-member-account"]').length,
              bars: element.querySelectorAll('[role="progressbar"]').length,
            });
            if (probe.running) requestAnimationFrame(sample);
          };
          sample();
        });
        if (interaction === 'mouse') await button.click();
        else { await button.focus(); await button.press('Enter'); }
        await page.evaluate(() => new Promise(resolve => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        }));
        await ui.capture(`${interaction}-opening`);
        await row.getByText(await ui.t('providerGroup.member.quota.loading'), { exact: true }).waitFor();
        await ui.capture(`${interaction}-loading`);
        await ui.emit('accountsReady', null);
        await row.getByTestId('provider-group-member-account').nth(1).waitFor();
        await ui.capture(`${interaction}-loaded`);
        const probe = await page.evaluate(() => {
          window.__quotaHeightProbe.running = false;
          return window.__quotaHeightProbe;
        });
        assert.ok(probe.samples.length > 2, 'sampled intermediate browser frames');
        const minimum = Math.min(...probe.samples.map(sample => sample.height));
        assert.ok(minimum >= probe.initial - 0.5,
          `${interaction} row shrank from ${probe.initial}px to ${minimum}px`);
        const minimumContainer = Math.min(...probe.samples.map(sample => sample.container));
        assert.ok(minimumContainer >= probe.initialContainer - 0.5,
          `${interaction} cell border shrank from ${probe.initialContainer}px to ${minimumContainer}px`);
        assert.ok(probe.samples.every(sample => Math.abs(sample.button - probe.samples[0].button) < 0.5),
          `${interaction} changed the header height`);
        assert.ok(probe.samples.every(sample => sample.bars === 0 || sample.accounts === 2),
          'never paints a standalone default card before the account list');
        await button.click();
        await row.locator('button[aria-expanded="false"]').first().waitFor();
        assert.equal((await row.boundingBox()).height, probe.initial);
      }
      return;
    }
    const accounts = page.getByTestId('provider-group-member-account');
    if (ui.case === 'single') {
      await accounts.first().waitFor();
      assert.equal(await accounts.count(), 1);
      assert.equal(await accounts.getByText('first@example.com', { exact: true }).count(), 0);
      assert.equal(await accounts.getByRole('progressbar').count(), 3);
      return;
    }
    if (ui.case === 'single-added-paused') {
      assert.equal(await accounts.count(), 0);
      assert.equal(await page.getByRole('progressbar').count(), 0);
      return;
    }
    await accounts.first().waitFor();
    if (ui.case.startsWith('single-added-')) {
      assert.equal(await accounts.count(), 1);
      assert.equal(await accounts.getByText('second@example.com', { exact: true }).count(), 0);
      await accounts
        .getByText(
          await ui.t(
            'subscriptionAccounts.signedOut',
          ),
          { exact: true },
        )
        .waitFor();
      assert.equal(await accounts.getByRole('progressbar').count(), 0);
      return;
    }
    assert.equal(await accounts.count(), 2);
    const accountBars = accounts.getByRole('progressbar');
    if (ui.case === 'default' || ui.case === 'narrow') {
      assert.equal(await accountBars.count(), 5);
      assert.equal(await page.getByRole('progressbar').count(), 6);
    }
    const bars = await accountBars.evaluateAll((elements) =>
      elements.map((element) => {
        const box = element.getBoundingClientRect();
        return `${Math.round(box.left)}-${Math.round(box.right)}`;
      }),
    );
    assert.equal(new Set(bars).size, 1, bars.join(', '));
    if (ui.case === 'states') {
      assert.equal(await page.getByText('second@example.com', { exact: true }).count(), 0);
      await accounts.nth(1).getByText(await ui.t('subscriptionAccounts.signedOut'), { exact: true }).waitFor();
      assert.equal(await accounts.nth(1).getByRole('progressbar').count(), 0);
    }
    if (ui.case === 'missing-usage') {
      await accounts
        .nth(1)
        .getByText(await ui.t('quotaCard.noWindows'), { exact: true })
        .waitFor();
      assert.equal(await accounts.nth(1).getByRole('progressbar').count(), 0);
    }
  },
};

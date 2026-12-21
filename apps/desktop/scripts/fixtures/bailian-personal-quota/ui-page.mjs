import assert from 'node:assert/strict';
import go from '../opencode-go-quota/ui-page.mjs';

export const provider = {
  id: 'bailian-personal', name: 'Bailian Token Plan', source: 'user', connected: true,
  auth: { method: 'apiKey' }, access: { kind: 'api' },
  routing: { codex: { upstream: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', catalogPresetId: 'aliyun-bailian-token-plan-cn' } },
};

export default {
  ...go,
  name: 'bailian-personal-quota',
  entry: './bailian-personal-quota-fixture.tsx',
  notCovered: 'Official CLI credentials and native panels. Synthetic account quota only.',
  stubs: { ...go.stubs, 'src/renderer/hooks/useProviders': `export const useProviders = () => ({ providers: [${JSON.stringify(provider)}] });` },
  cases: {
    default: { about: 'Bailian monthly remaining quota', data: {} },
    narrow: { about: 'Monthly quota at 320px', viewport: { width: 320, height: 740 }, data: {} },
    multi: { about: 'Two independent monthly quotas and no quota for an unbound connection', viewport: { width: 320, height: 1040 }, data: { multi: true } },
    unavailable: { about: 'No quota when sign-in fails', data: { error: true } },
    expired: { about: 'No stale number after reset', data: { expired: true } },
  },
  async ready(page) { await page.getByTestId('provider-usage-module').first().waitFor(); },
  async check(page, ui) {
    const settings = page.getByTestId('bailian-first').getByTestId('provider-usage-module');
    const chip = page.getByTestId('bailian-task-chip');
    const absent = ui.case === 'unavailable' || ui.case === 'expired';
    if (absent) {
      await settings.getByRole('button', { name: await ui.t('providerAccountUsage.bailian.connect'), exact: true }).waitFor({ state: ui.case === 'expired' ? 'hidden' : 'visible' });
      assert.equal(await settings.getByRole('progressbar').count(), 0);
      assert.ok(!(await chip.textContent()).includes('80%'));
    } else {
      await settings.getByText('80%', { exact: true }).waitFor();
      await chip.getByText(/80%/).waitFor();
      assert.equal(await settings.getByRole('progressbar').count(), 1);
      if (ui.case === 'multi') {
        const second = page.getByTestId('bailian-second');
        const unbound = page.getByTestId('bailian-unbound');
        await second.getByText('35%', { exact: true }).waitFor();
        await unbound.getByRole('button', { name: await ui.t('providerAccountUsage.bailian.connect'), exact: true }).waitFor();
        assert.equal(await unbound.getByRole('progressbar').count(), 0);
        assert.ok(!(await second.textContent()).includes('80%'));
      }
    }
  },
};

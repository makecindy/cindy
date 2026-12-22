import assert from 'node:assert/strict';
import personal from '../bailian-personal-quota/ui-page.mjs';

const provider = {
  id: 'bailian-coding', name: 'Bailian Coding Plan', source: 'user', connected: true,
  auth: { method: 'apiKey' }, access: { kind: 'api' },
  routing: { codex: { upstream: 'https://coding.dashscope.aliyuncs.com/v1', catalogPresetId: 'aliyun-bailian-coding' } },
};

export default {
  ...personal,
  name: 'bailian-coding-quota',
  entry: './bailian-coding-quota-fixture.tsx',
  stubs: { ...personal.stubs, 'src/renderer/hooks/useProviders': `export const useProviders = () => ({ providers: [${JSON.stringify(provider)}] });` },
  cases: {
    default: { about: 'Confirmed connection with three official quota windows', data: {} },
    narrow: { about: 'Confirmed connection at 320px', viewport: { width: 320, height: 740 }, data: {} },
    pending: { about: 'No quota before explicit confirmation', data: { pending: true } },
    failed: { about: 'An authorized connection can disconnect after a failed refresh', data: { failed: true } },
    'cli-missing': { about: 'Connecting without the official CLI shows the installation hint', data: { cliMissing: true } },
  },
  async check(page, ui) {
    const settings = page.getByTestId('provider-usage-module');
    if (ui.case === 'cli-missing') {
      await settings.getByRole('button', { name: await ui.t('providerAccountUsage.bailian.connect') }).click();
      await settings.getByText(await ui.t('providerAccountUsage.bailian.cliMissing'), { exact: true }).waitFor();
      return;
    }
    if (ui.case === 'failed') {
      await settings.getByRole('button', { name: await ui.t('providerAccountUsage.bailian.disconnect') }).waitFor();
      await settings.getByRole('button', { name: await ui.t('providerAccountUsage.kimi.refresh') }).waitFor();
      assert.equal(await settings.getByRole('progressbar').count(), 0);
      return;
    }
    if (ui.case === 'pending') {
      await settings.getByRole('button', { name: await ui.t('providerAccountUsage.bailianCodingConfirm') }).waitFor();
      assert.equal(await settings.getByRole('progressbar').count(), 0);
      return;
    }
    await settings.getByText('62%', { exact: true }).waitFor();
    assert.equal(await settings.getByRole('progressbar').count(), 3);
    await page.getByTestId('bailian-task-chip').getByText('5%', { exact: true }).waitFor();
  },
};

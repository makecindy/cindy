import assert from 'node:assert/strict';
import go from '../opencode-go-quota/ui-page.mjs';

const provider = {
  id: 'qianfan-personal', name: 'Baidu Qianfan Token Plan', source: 'user', connected: true,
  auth: { method: 'apiKey' }, access: { kind: 'api' },
  routing: { codex: { upstream: 'https://qianfan.baidubce.com/v2/tokenplan/personal' } },
};

export default {
  ...go,
  name: 'qianfan-personal-quota',
  entry: './qianfan-personal-quota-fixture.tsx',
  notCovered: 'The isolated browser sign-in and real console read need a personal plan account.',
  stubs: { ...go.stubs, 'src/renderer/hooks/useProviders': `export const useProviders = () => ({ providers: [${JSON.stringify(provider)}] });` },
  cases: {
    default: { about: 'Settings and task use the same personal quota', data: {} },
    narrow: { about: 'Personal quota at 320px', viewport: { width: 320, height: 740 }, data: {} },
    disconnected: { about: 'Disconnected account has no balance', data: { disconnected: true } },
  },
  async ready(page) { await page.getByTestId('provider-usage-module').waitFor(); },
  async check(page, ui) {
    const settings = page.getByTestId('provider-usage-module');
    const chip = page.getByTestId('qianfan-task-chip');
    if (ui.case === 'disconnected') {
      await settings.getByRole('button', { name: await ui.t('providerAccountUsage.qianfan.connect') }).waitFor();
      assert.equal(await settings.getByRole('progressbar').count(), 0);
      assert.ok(!(await chip.textContent()).includes('80%'));
    } else {
      await settings.getByText('80%', { exact: true }).waitFor();
      await chip.getByText(/80%/).waitFor();
      assert.equal(await settings.getByRole('progressbar').count(), 1);
    }
  },
};

import assert from 'node:assert/strict';

export default {
  name: 'rich-evidence',
  entry: './fixture.tsx',
  viewport: { width: 760, height: 520 },
  real: 'RichAnswer evidence browser, responsive comparison and failure filter.',
  notCovered: 'The records are fixture data. Opening the original report is not exercised.',
  stubs: {
    'src/renderer/contexts/AuthContext':
      'export const useAuth = () => ({user:{id:"fixture"}}); export const useOptionalDataOwnerGeneration = () => 0; export const useOptionalAuthUser = () => null; export const useOptionalAuthDeviceId = () => null;',
  },
  cases: { default: { about: 'Review a failed catalog lookup alongside a passing control.' } },
  async check(page) {
    const filter = page.getByRole('checkbox', { name: '只看失败' });
    await page.getByText('库存商品已加入报价。', { exact: true }).waitFor();
    await filter.check();
    await page.getByText('目录里有商品，查询却返回无匹配。', { exact: true }).waitFor();
    assert.equal(await page.getByRole('combobox').locator('option[value="pass"]').count(), 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  },
};

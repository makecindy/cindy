import assert from 'node:assert/strict';

export default {
  name: 'plan-review-card',
  entry: './fixture.tsx',
  viewport: { width: 760, height: 400 },
  real: 'PlanViewerCard header, toolbar, plan content and editor',
  notCovered: 'Agent submission and file persistence',
  cases: {
    default: { about: 'Plan review without selection comment instructions' },
    edit: { about: 'Plan editing without inline comment instructions' },
  },
  async check(page, ui) {
    assert.equal(await page.locator('textarea').count(), ui.case === 'edit' ? 1 : 0);
    assert.ok(await page.getByRole('button').count() > 0);
    assert.doesNotMatch(await page.locator('body').innerText(), /选中文字即可|@ 评论模式|inline comments/i);
  },
};

import assert from 'node:assert/strict';

export default {
  name: 'review-multi-repo',
  entry: './fixture.tsx',
  viewport: { width: 420, height: 540 },
  real: 'ReviewTabBody, ReviewRepoSelector, diff viewer, translations and themes',
  notCovered: 'Real git process execution and filesystem scanning (covered by git-integration and Host tests)',
  cases: {
    default: {
      about: 'Multi-repo workspace default view with repo selector above review toolbar',
    },
    'dropdown-expanded': {
      about: 'Expanded repo selector popover with branches, changed counts, search box, and truncation notice',
    },
    'narrow-long-path': {
      about: 'Narrow review sidebar with a very long repository path and branch truncated cleanly',
      viewport: { width: 280, height: 420 },
    },
    'single-repo': {
      about: 'Single-repo workspace renders unchanged without a repo selector',
      viewport: { width: 420, height: 420 },
    },
  },
  async check(page, ui) {
    await page.locator('[data-review-file-id]').first().waitFor();

    if (ui.case === 'single-repo') {
      assert.equal(await page.locator('button[aria-haspopup="listbox"]').count(), 0);
      await ui.capture('single-repo');
      return;
    }

    const trigger = page.locator('button[aria-haspopup="listbox"]');
    await trigger.waitFor();

    if (ui.case === 'dropdown-expanded') {
      await trigger.click();
      await page.getByRole('combobox').waitFor();
      await page.getByRole('listbox').waitFor();
      assert.ok((await page.getByRole('option').count()) >= 6);
      await ui.capture('dropdown-expanded');
      return;
    }

    await ui.capture(ui.case);
  },
};

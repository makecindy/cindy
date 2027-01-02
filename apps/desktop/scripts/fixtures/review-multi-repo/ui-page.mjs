import assert from 'node:assert/strict';

async function assertOptionFullyVisible(page, optionLocator, label) {
  const box = await page.getByRole('listbox').evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return {
      top: rect.top,
      bottom: rect.bottom,
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    };
  });
  const row = await optionLocator.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return { top: rect.top, bottom: rect.bottom, text: el.textContent?.trim() };
  });
  assert.ok(
    row.top >= box.top - 1 && row.bottom <= box.bottom + 1,
    `${label} not fully visible: row=[${row.top.toFixed(1)}, ${row.bottom.toFixed(1)}] (${row.text}) vs listbox=[${box.top.toFixed(1)}, ${box.bottom.toFixed(1)}] scrollTop=${box.scrollTop} clientH=${box.clientHeight} scrollH=${box.scrollHeight}`,
  );
}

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
    'dropdown-long-list': {
      about: 'Expanded repo selector with 22 repos scrolls the last selected item into view and wraps back to the first item on ArrowDown',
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
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await assertOptionFullyVisible(page, page.locator('[role="option"][aria-selected="true"]'), 'selected repo');
      await ui.capture('dropdown-expanded');
      return;
    }

    if (ui.case === 'dropdown-long-list') {
      await trigger.click();
      const search = page.getByRole('combobox');
      await search.waitFor();
      await page.getByRole('listbox').waitFor();
      assert.equal(await page.getByRole('option').count(), 22);
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await assertOptionFullyVisible(page, page.locator('[role="option"][aria-selected="true"]'), 'last selected repo (22/22)');
      const scrollTopBeforeHover = await page.getByRole('listbox').evaluate((el) => el.scrollTop);
      assert.ok(scrollTopBeforeHover > 0, `expected listbox to scroll down, got scrollTop=${scrollTopBeforeHover}`);
      await page.getByRole('option').nth(15).dispatchEvent('mousemove');
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
      const scrollTopAfterHover = await page.getByRole('listbox').evaluate((el) => el.scrollTop);
      assert.equal(scrollTopAfterHover, scrollTopBeforeHover, 'mouse move must not cause listbox scroll jump');
      await search.press('End');
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
      await ui.capture('dropdown-long-list-last');
      await search.press('ArrowDown');
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await assertOptionFullyVisible(page, page.getByRole('option').first(), 'wrapped first repo (1/22)');
      return;
    }

    await ui.capture(ui.case);
  },
};

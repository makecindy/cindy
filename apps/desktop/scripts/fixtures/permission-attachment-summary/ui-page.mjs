import assert from 'node:assert/strict';

async function assertFullName(page, fullName) {
  const tooltip = page.locator('[role="tooltip"]').first();
  await tooltip.waitFor();
  assert.equal(await tooltip.innerText(), fullName);
  const visibleTip = await tooltip.evaluate((label) => {
    const content = label.parentElement;
    const rect = content.getBoundingClientRect();
    return {
      text: content.firstChild.textContent,
      inside: rect.width > 0 && rect.height > 0 && rect.left >= 0 && rect.right <= window.innerWidth
        && rect.top >= 0 && rect.bottom <= window.innerHeight && content.scrollWidth <= content.clientWidth + 1,
    };
  });
  assert.deepEqual(visibleTip, { text: fullName, inside: true });
}

export default {
  name: 'permission-attachment-summary',
  entry: './fixture.tsx',
  viewport: { width: 760, height: 640 },
  real: 'PermissionPrompt, Button, Kbd, Tip, BotAvatar, official mountPage themes (Light and Dark) and translations',
  notCovered: 'Main-process attachment ref issuance and group upload delivery; covered by teammateAttachmentRefs and taskActionAuthorization tests',
  cases: {
    default: { about: 'External group with 6 attachments (collapsed/expanded), main group, topic, 120-char filename, and no-attachment control' },
    narrow: { about: 'Narrow desktop split pane width overflow check for 120-char filename', viewport: { width: 410, height: 680 } },
    split: { about: 'Clipped and fully visible filenames in a 280px pane', viewport: { width: 760, height: 680 } },
    short: { about: 'Ten attachments in a bottom-aligned short session', viewport: { width: 760, height: 420 } },
  },
  async check(page, ui) {
    const attachBox = page.getByTestId('perm-attach-box');
    await attachBox.waitFor();
    if (ui.case === 'split') {
      const pane = page.getByTestId('split-pane');
      const names = page.getByTestId('perm-file-name');
      const clipped = names.first();
      const fullName = '季度财务归档核对清单.pdf';
      assert.equal(await pane.evaluate((el) => el.clientWidth), 280);
      assert.deepEqual(await names.evaluateAll((nodes) => nodes.map(({ firstElementChild: el }) =>
        el.scrollWidth > el.clientWidth)), [true, false]);
      assert.equal(await names.last().evaluate((el) => el.tabIndex), -1);
      assert.equal(await clipped.evaluate((el) => el.tabIndex), 0);
      await page.keyboard.press('Tab');
      assert.ok(await clipped.evaluate((el) => document.activeElement === el));
      await assertFullName(page, fullName);
      await ui.capture('split-keyboard');
      await page.keyboard.press('Tab');
      await page.getByRole('tooltip').waitFor({ state: 'hidden' });
      await clipped.hover();
      await assertFullName(page, fullName);
      await ui.capture('split-hover');
      await page.mouse.move(700, 500);
      for (const width of [600, 280]) {
        await pane.evaluate((el, value) => { el.style.width = value + 'px'; }, width);
        await page.waitForFunction((expected) =>
          document.querySelector('[data-testid="perm-file-name"]').tabIndex === expected,
          width === 280 ? 0 : -1, { timeout: 3000 });
      }
      return;
    }

    const list = page.getByTestId('perm-file-list');
    assert.equal(await list.locator('li').count(), 5);
    assert.equal(await page.getByTestId('perm-external-badge').isVisible(), true);
    await ui.capture(ui.case === 'short' ? 'external-10-collapsed' : 'external-6-collapsed');

    const toggle = page.getByTestId('perm-files-toggle');
    await toggle.click();
    if (ui.case === 'short') {
      assert.equal(await list.locator('li').count(), 10);
      const assertPinned = async () => {
        const height = await page.evaluate(() => window.innerHeight);
        const deny = page.getByRole('button', { name: await ui.t('agentIsland.native.deny') });
        const allow = page.getByRole('button', { name: await ui.t('agentIsland.native.allowOnce') });
        const banner = page.getByTestId('perm-target-banner');
        for (const item of [banner, page.getByTestId('perm-target-group'), page.getByTestId('perm-target-topic'),
          page.getByTestId('perm-external-badge'), deny, allow]) {
          const rect = await item.boundingBox();
          assert.ok(rect && rect.height > 0 && rect.y >= 0 && rect.y + rect.height <= height, JSON.stringify(rect));
        }
      };
      await assertPinned();
      const region = page.getByTestId('perm-files-scroll');
      await toggle.focus();
      await page.keyboard.press('Shift+Tab');
      assert.ok(await region.evaluate((el) => el === document.activeElement && el.scrollHeight > el.clientHeight));
      for (const [key, index] of [['End', 9], ['Home', 0]]) {
        await page.keyboard.press(key);
        await page.waitForFunction((i) => {
          const scroll = document.querySelector('[data-testid="perm-files-scroll"]');
          const area = scroll.getBoundingClientRect();
          const row = document.querySelectorAll('[data-testid="perm-file-list"] li')[i].getBoundingClientRect();
          const edge = i === 0 ? 0 : scroll.scrollHeight - scroll.clientHeight;
          return Math.abs(scroll.scrollTop - edge) <= 1 && row.height > 0 && row.top >= area.top - 1 && row.bottom <= area.bottom + 1;
        }, index);
        await assertPinned();
        await ui.capture(`ten-files-${index + 1}`);
      }
      return;
    }
    assert.equal(await list.locator('li').count(), 6);
    assert.match((await list.textContent()) ?? '', /示例验收对照说明_06\.pdf/);
    await ui.capture('external-6-expanded');

    await page.getByTestId('scenario-long-name').click();
    const longNameEl = page.getByTestId('perm-file-name').first();
    await longNameEl.waitFor();
    assert.equal(await longNameEl.getAttribute('data-truncated'), 'true');
    const displayed = (await longNameEl.textContent()) ?? '';
    assert.ok(displayed.includes('…'));
    assert.ok(displayed.endsWith('.pdf'));
    const layoutMetrics = await page.evaluate(() => {
      const box = document.querySelector('[data-testid="perm-attach-box"]');
      const tail = document.querySelector('[data-testid="perm-file-name-tail"]');
      if (!box || !tail) return { ok: false, boxOverflow: true, tailVisible: false };
      const boxRect = box.getBoundingClientRect();
      const tailRect = tail.getBoundingClientRect();
      const boxOverflow = box.scrollWidth > box.clientWidth + 1;
      const tailVisible = tailRect.width > 0 && tailRect.right <= boxRect.right + 1;
      return { ok: !boxOverflow && tailVisible, boxOverflow, tailVisible };
    });
    assert.equal(layoutMetrics.ok, true, `layoutMetrics: ${JSON.stringify(layoutMetrics)}`);

    await longNameEl.hover();
    const fullName = await longNameEl.getAttribute('data-full-name');
    assert.match(fullName, /全套说明汇编_v02\.pdf/);
    await assertFullName(page, fullName);
    await ui.capture('long-name');

    await page.getByTestId('scenario-main-one').click();
    await page.getByTestId('perm-target-group').waitFor();
    assert.equal(await page.getByTestId('perm-target-topic').count(), 0);
    assert.equal(await page.getByTestId('perm-external-badge').count(), 0);
    await ui.capture('main-1');

    await page.getByTestId('scenario-no-attach').click();
    await page.locator('pre').waitFor();
    assert.equal(await page.getByTestId('perm-attach-box').count(), 0);
    await ui.capture('no-attach-control');

    await page.getByTestId('scenario-external-six').click();
    await page.getByTestId('perm-external-badge').waitFor();
  },
};

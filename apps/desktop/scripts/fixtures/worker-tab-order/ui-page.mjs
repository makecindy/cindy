import assert from 'node:assert/strict';
export default {
  name: 'worker-tab-order',
  entry: './worker-tab-order-fixture.tsx',
  viewport: { width: 800, height: 260 },
  real: 'WorkerListToolbar, SortableList, Worker tab-order preference, themes and translations',
  notCovered: 'Full Desktop restart, real account switching, remote host integration and mobile UI',
  stubs: {
    'src/renderer/hooks/useAppShortcut': `export const useAppShortcutDisplay = () => '';`,
  },
  cases: {
    default: { about: 'Pointer drag, keyboard reorder, click focus, and restoring order after remount' },
    dropdown: { about: 'Drag Worker rows using the handle and see tabs update', viewport: { width: 800, height: 480 } },
    'cancel-escape': { about: 'Escape closes the menu without saving a drag', viewport: { width: 800, height: 480 } },
    'cancel-pointer': { about: 'Pointer cancellation rolls the drag back without saving', viewport: { width: 800, height: 480 } },
    'cancel-members': { about: 'Removing a different Worker during a drag preserves the remaining order', viewport: { width: 800, height: 480 } },
    narrow: { about: 'Horizontal overflow and drag at compact sidebar width', viewport: { width: 360, height: 260 } },
  },
  async check(page, ui) {
    const strip = page.getByTestId('worker-tabs-scroller');
    const ids = () => strip.locator('[data-sortable-id]').evaluateAll((els) => els.map((el) => el.dataset.sortableId));
    const tab = (id) => strip.locator(`[data-sortable-id="${id}"] [data-worker-tab]`);
    await tab('frontend').waitFor();
    if (ui.case.startsWith('cancel-')) {
      await page.locator('button[aria-expanded]:has(svg.lucide-ellipsis-vertical)').click();
      const rows = page.locator('[data-sortable-scope^="orca-worker-menu-"]');
      const handle = rows.locator('[data-sortable-id="reviewer"] [data-worker-order-handle]');
      const start = await handle.boundingBox();
      const end = await rows.locator('[data-sortable-id="tester"]').boundingBox();
      const x = start.x + start.width / 2;
      const y = start.y + start.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x, y + 8, { steps: 4 });
      await page.waitForFunction(() => document.body.classList.contains('xdt-sorting'));
      await page.mouse.move(x, end.y + end.height - 2, { steps: 20 });
      await page.waitForFunction(() => document.querySelectorAll('[data-sortable-scope^="orca-worker-menu-"] [data-sortable-id]')[1]?.getAttribute('data-sortable-id') === 'tester');
      const original = await ids();
      if (ui.case === 'cancel-escape') {
        await page.keyboard.press('Escape');
        await rows.waitFor({ state: 'detached' });
      } else if (ui.case === 'cancel-pointer') {
        await page.evaluate(() => document.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true })));
      } else {
        await page.evaluate(() => window.dispatchEvent(new Event('fixture:remove-first-worker')));
      }
      await page.waitForFunction(() =>
        !document.body.classList.contains('xdt-sorting') && !document.querySelector('.sortable-fallback'));
      await page.mouse.up();
      const expected = ui.case === 'cancel-members' ? original.slice(1) : original;
      assert.deepEqual(await ids(), expected);
      if (ui.case !== 'cancel-escape') {
        assert.deepEqual(await rows.locator('[data-sortable-id]').evaluateAll((els) => els.map((el) => el.dataset.sortableId)), expected);
      }
      assert.equal(await page.evaluate(() => Object.keys(localStorage).some((key) => key.startsWith('orca-worker-tab-order-v1:'))), false);
      await ui.capture('cancelled');
      return;
    }
    if (ui.case === 'dropdown') {
      await page.locator('button[aria-expanded]:has(svg.lucide-ellipsis-vertical)').click();
      const rows = page.locator('[data-sortable-scope^="orca-worker-menu-"]');
      const handle = rows.locator('[data-sortable-id="frontend"] [data-worker-order-handle]');
      const target = rows.locator('[data-sortable-id="reviewer"]');
      await handle.waitFor();
      await ui.capture('dropdown-before');
      const start = await handle.boundingBox();
      const end = await target.boundingBox();
      const x = start.x + start.width / 2;
      const y = start.y + start.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x, y + 8, { steps: 4 });
      await page.waitForFunction(() => document.body.classList.contains('xdt-sorting'));
      await page.mouse.move(x, end.y + end.height - 2, { steps: 20 });
      await page.waitForFunction(() => document.querySelector('[data-sortable-scope^="orca-worker-menu-"] [data-sortable-id]')?.getAttribute('data-sortable-id') === 'reviewer');
      await page.mouse.up();
      assert.deepEqual((await ids()).slice(0, 2), ['reviewer', 'frontend']);
      assert.equal(await page.getByTestId('focused-worker').textContent(), 'frontend');
      await ui.capture('dropdown-reordered');
      return;
    }

    await ui.capture('before');
    const a = await tab('frontend').boundingBox();
    const b = await tab('reviewer').boundingBox();
    await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
    await page.mouse.down();
    await page.mouse.move(a.x + a.width / 2 + 8, a.y + a.height / 2, { steps: 4 });
    await page.waitForFunction(() => document.body.classList.contains('xdt-sorting'));
    await page.mouse.move(b.x + b.width - 8, b.y + b.height / 2, { steps: 20 });
    await page.waitForFunction(() => document.querySelector('[data-sortable-id]')?.getAttribute('data-sortable-id') === 'reviewer');
    await page.mouse.up();
    assert.deepEqual((await ids()).slice(0, 2), ['reviewer', 'frontend']);
    assert.equal(await page.getByTestId('focused-worker').textContent(), 'frontend');
    await page.mouse.move(10, 230);
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Remount', exact: true }).click();
    assert.deepEqual((await ids()).slice(0, 2), ['reviewer', 'frontend']);
    await tab('frontend').focus();
    await page.keyboard.press('Alt+ArrowLeft');
    assert.deepEqual((await ids()).slice(0, 2), ['frontend', 'reviewer']);
    await tab('reviewer').click();
    assert.equal(await page.getByTestId('focused-worker').textContent(), 'reviewer');
    await tab('frontend').focus();
    await page.keyboard.press('Alt+ArrowRight');
    await ui.capture('reordered');
    if (ui.case === 'narrow') {
      const start = await tab('frontend').boundingBox();
      const viewport = await strip.boundingBox();
      await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
      await page.mouse.down();
      await page.mouse.move(start.x + start.width / 2 + 8, start.y + start.height / 2, { steps: 4 });
      await page.waitForFunction(() => document.body.classList.contains('xdt-sorting'));
      await page.mouse.move(viewport.x + viewport.width - 3, start.y + start.height / 2, { steps: 10 });
      await page.waitForFunction(() => {
        const el = document.querySelector('[data-testid="worker-tabs-scroller"]');
        return el.scrollLeft + el.clientWidth >= el.scrollWidth - 2;
      });
      const endX = viewport.x + viewport.width - 2;
      await page.mouse.move(endX - 8, start.y + start.height / 2, { steps: 4 });
      await page.mouse.move(endX, start.y + start.height / 2, { steps: 8 });
      await page.waitForFunction(() => {
        const rows = document.querySelectorAll('[data-testid="worker-tabs-scroller"] [data-sortable-id]');
        return rows[rows.length - 1]?.getAttribute('data-sortable-id') === 'frontend';
      });
      await page.mouse.up();
      assert.equal((await ids()).at(-1), 'frontend');
      assert.equal(await page.getByTestId('focused-worker').textContent(), 'reviewer');
      await ui.capture('overflow-reordered');
    }
  },
};

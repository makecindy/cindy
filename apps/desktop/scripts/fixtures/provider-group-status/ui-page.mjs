import assert from 'node:assert/strict';

export default {
  name: 'provider-group-status',
  entry: './provider-group-status-fixture.tsx',
  viewport: { width: 1000, height: 680 },
  real: 'ProviderGroupSection with its drag handles (SortableSettingsRows), RemoteProviderGroupMembers, collapsed quota status, translations and themes',
  notCovered: 'Real subscription reads, account routing, cross-device transport and Windows. All states and reset times are fixture data.',
  cases: {
    default: { about: 'Idle, busy, quota exhausted with known/unknown reset, and generic cooldown' },
    remote: { about: 'The same collapsed statuses in the same-account read-only list' },
    'add-computer': { about: 'Scroll a long candidate list and add the last computer' },
    narrow: { about: 'Long translated quota status wraps alongside the existing controls', viewport: { width: 540, height: 900 } },
    // 2026-11-28 user decision: the order of the computers is set on the provider page (it used to be set only in
    // Smart routing, with up and down arrows). Rule: docs/product-rules/provider-groups.md "电脑的先后".
    // Minimal failing input: five computers; the other computers have no handle, dragging one or pressing the arrow
    // keys on it does not save the new order, or this computer can be moved out of its place.
    reorder: { about: 'The other computers are dragged by their handle or moved with the arrow keys; this computer keeps its place' },
  },
  async ready(page) {
    await page.getByText('XD-1254678', { exact: true }).waitFor();
  },
  async check(page, ui) {
    if (ui.case === 'add-computer') {
      await page.getByRole('button', { name: await ui.t('providerGroup.section.addComputer'), exact: true }).click();
      const dialog = page.getByTestId('provider-group-add-dialog');
      const candidates = dialog.getByTestId('provider-group-candidate');
      await candidates.first().hover();
      await page.mouse.wheel(0, 3000);
      const last = candidates.last();
      if (ui.role === 'before') {
        await ui.capture('after-wheel');
        return;
      }
      // Checking via click alone would let Playwright scroll even an overflow-hidden list.
      await page.waitForFunction(() => {
        const row = document.querySelectorAll('[data-testid="provider-group-candidate"]').item(29);
        if (!row) return false;
        const rect = row.getBoundingClientRect();
        return row.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      });
      await last.click();
      await ui.capture('after-wheel');
      await dialog.getByRole('button', { name: await ui.t('providerGroup.add.confirm'), exact: true }).click();
      await dialog.waitFor({ state: 'hidden' });
      assert.equal(await page.evaluate(() => window.groupStatusFixture.saved.at(-1)?.at(-1)), 'device:available-30:openai');
      return;
    }
    const rows = page.getByTestId(ui.case === 'remote' ? 'remote-provider-group-member' : 'provider-group-member');
    assert.equal(await rows.count(), 5);
    const exhausted = await ui.t('providerGroup.member.status.quotaExhausted');
    assert.equal(await rows.nth(2).getByText(exhausted, { exact: false }).count(), 1);
    assert.ok((await rows.nth(2).innerText()).includes(await ui.t('quotaCard.resetIn', {
      duration: `6${await ui.t('todaySpend.unit.day')} 1${await ui.t('todaySpend.unit.hour')}`,
    })));
    assert.equal(await rows.nth(3).getByText(exhausted, { exact: true }).count(), 1);
    assert.ok((await rows.nth(3).innerText()).includes(await ui.t('providerGroup.member.runningCount', { count: 2 })));
    assert.equal(await rows.nth(4).getByText(exhausted, { exact: false }).count(), 0);
    assert.equal(await page.locator('button[aria-expanded="true"]').count(), 0);
    if (ui.case === 'remote') return;
    // Every other computer has a handle on its left; this computer (first row) has none and keeps its place.
    const handles = page.locator('[data-testid="provider-group-member"] [data-row-drag-handle]');
    assert.equal(await handles.count(), 4);
    assert.equal(await rows.nth(0).locator('[data-row-drag-handle]').count(), 0);
    if (ui.case !== 'reorder') return;
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const names = () => rows.evaluateAll((items) => items.map((item) => item.querySelector('.font-medium')?.textContent));
    const saved = () => page.evaluate(() => window.groupStatusFixture.saved);
    // The first row is this computer, named in the interface language.
    assert.deepEqual((await names()).slice(1), ['Work PC', 'XD-1254678', 'Windows Laptop', 'Mac mini']);
    // Dragging the last computer above the one before it saves the group with its members in the new order.
    const from = await rows.nth(4).locator('[data-row-drag-handle]').boundingBox();
    const to = await rows.nth(3).boundingBox();
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2 - 8, { steps: 4 });
    await ui.capture('dragging');
    await page.mouse.move(from.x + from.width / 2, to.y + 4, { steps: 8 });
    await page.mouse.up();
    await page.waitForFunction(() => window.groupStatusFixture.saved.length === 1);
    const order = (...computers) => ['local', ...computers.map((index) => `device:computer-${index}:openai`)];
    assert.deepEqual((await saved())[0], order(1, 2, 4, 3));
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="provider-group-member"]')[3]?.textContent?.includes('Mac mini'));
    // The keyboard moves the same row one place at a time from its handle, and focus stays on it so the next key keeps
    // moving it. Once it is right below this computer it cannot go further up: this computer keeps its place.
    await rows.nth(3).locator('[data-row-drag-handle]').focus();
    for (const count of [2, 3]) {
      await page.keyboard.press('ArrowUp');
      await page.waitForFunction((expected) => window.groupStatusFixture.saved.length === expected, count);
      await page.waitForFunction((row) => document.querySelectorAll('[data-testid="provider-group-member"]')[row]?.contains(document.activeElement), 4 - count);
    }
    await page.keyboard.press('ArrowUp');
    assert.deepEqual(await saved(), [order(1, 2, 4, 3), order(1, 4, 2, 3), order(4, 1, 2, 3)]);
    assert.deepEqual((await names()).slice(1), ['Mac mini', 'Work PC', 'XD-1254678', 'Windows Laptop']);
    await ui.capture('reordered');
  },
};

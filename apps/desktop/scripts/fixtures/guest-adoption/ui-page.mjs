import assert from 'node:assert/strict';
export default {
  name: 'guest-adoption', entry: './guest-adoption-fixture.tsx', viewport: { width: 640, height: 640 },
  real: 'GuestAdoptionPrompt choose, progress and failure views with production checkboxes, buttons and copy',
  notCovered: 'Fixture counts and progress; the startup gate, database copy, resume after restart and the completion toast are covered by unit tests',
  cases: {
    default: { about: 'Personal account: every item with content is checked and 带入 is the main button' },
    org: { about: 'Organization account: 暂不 is the main button and the subscription starts unchecked' },
    adopting: { about: 'Carrying in progress with the current step and percentage' },
    resumed: { about: 'Carrying resumed after the app was reopened' },
    failed: { about: 'Carrying did not finish; retry or continue without it' },
  },
  async check(page, ui) {
    if (ui.case === 'default' || ui.case === 'org') {
      const accept = page.getByRole('button', { name: await ui.t('localDbGate.guestAdoption.accept') });
      const boxes = page.getByRole('checkbox');
      assert.equal(await boxes.count(), 7);
      const cut = await page.locator('li label > span').evaluateAll((spans) =>
        spans.filter((span) => span.scrollWidth > span.clientWidth + 1).map((span) => span.textContent));
      assert.deepEqual(cut, [], 'item labels must not be cut off');
      assert.equal(await boxes.last().isChecked(), ui.case === 'default');
      const checked = [];
      for (const box of await boxes.all()) if (await box.isChecked()) { checked.push(box); await box.click(); }
      assert.equal(await accept.isDisabled(), true);
      await ui.capture('nothing-checked');
      for (const box of checked) await box.click();
      assert.equal(await accept.isDisabled(), false);
      await page.mouse.move(0, 0);
    }
    if (ui.case === 'adopting' || ui.case === 'resumed') {
      const bar = page.getByRole('progressbar');
      assert.equal(await bar.getAttribute('aria-valuenow'), ui.case === 'adopting' ? '42' : '91');
    }
    if (ui.case === 'failed') {
      await page.getByRole('button', { name: await ui.t('localDbGate.guestAdoption.retry') }).waitFor();
      await page.getByRole('button', { name: await ui.t('localDbGate.guestAdoption.skip') }).waitFor();
    }
  },
};

import assert from 'node:assert/strict';

// All model selector purposes side by side (model-selector-unified §1.2 入口表, owner ruling r19):
// one width rule (content width, 300–460px, never narrower than the field), narrow rows below 400px,
// the follow-default first row with 「现在是 X」, and row-end depth menus only on full-config purposes.
const ENTRIES = [
  { id: 'companion', label: 'task-config', purpose: 'task-config', width: 300 },
  { id: 'im-default', label: 'im-config', purpose: 'im-config', width: 300,
    follow: { label: 'newChat.modelSelector.follow.automatic', badge: 'newChat.modelSelector.follow.badgeAuto' } },
  { id: 'subagent', label: 'model-only', purpose: 'model-only', width: 300, modelOnly: true,
    follow: { label: 'settings.subagentModels.unspecified' } },
  { id: 'route-source', label: 'route-source', purpose: 'route-source', width: 280, routeSource: true,
    placeholder: 'modelGroups.settings.chooseModel' },
  { id: 'wide-field', label: 'task-config (wide)', purpose: 'task-config', width: 540 },
];

export default {
  name: 'model-selector-entries',
  entry: './fixture.tsx',
  viewport: { width: 760, height: 760 },
  real: 'ModelSelector field trigger, ModelSelectorPopover, UnifiedModelPanel, UnifiedModelRow (wide and narrow), follow-default row, row-end depth menu, themes and translations',
  notCovered: 'Real accounts and settings writes; each entry uses fixture catalog data and local state, the entry wiring is covered by unit tests and modelPickerSourceGuard',
  cases: {
    default: { about: 'Every purpose at a desktop window width', data: { entries: ENTRIES } },
    narrow: { about: 'A 360px window: the panel shrinks below 400px and rows switch to the narrow layout', viewport: { width: 360, height: 760 },
      data: { entries: ENTRIES.filter((entry) => entry.id !== 'wide-field').map((entry) => ({ ...entry, width: 240 })) } },
    'filter-stability': {
      about: 'Companion and model-only fields keep their width while browsing two providers',
      data: { entries: ENTRIES.filter((entry) => entry.id === 'companion' || entry.id === 'subagent') },
    },
  },
  async check(page, ui) {
    const viewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
    let sawNarrowPanel = false;
    let checkedNarrowSourceDetails = 0;
    for (const entry of ui.data.entries) {
      const field = page.locator(`[data-entry="${entry.id}"] [data-entry-field]`);
      const trigger = field.locator('button[aria-haspopup="listbox"]');
      const fieldBox = await field.boundingBox();
      assert.ok(fieldBox, `${entry.id}: field is laid out`);
      // Two buttons only: the settings field is 36px whatever the entry.
      const triggerBox = await trigger.boundingBox();
      assert.ok(Math.abs(triggerBox.height - 36) <= 0.5, `${entry.id}: field trigger is 36px, got ${triggerBox.height}`);
      if (entry.placeholder) {
        assert.equal((await trigger.innerText()).trim(), await ui.t(entry.placeholder), `${entry.id}: placeholder text`);
      }
      if (entry.follow?.badge) {
        // Following: the trigger shows the resolved model and the small tag.
        assert.equal((await trigger.locator('[data-follow-badge]').innerText()).trim(), await ui.t(entry.follow.badge));
      }

      await trigger.click();
      const panel = page.locator('[data-unified-model-panel]');
      await panel.waitFor();
      if (ui.case === 'filter-stability') {
        // Browser regression for model-selector-unified §1.2: short visible rows and a
        // longer hidden model straddle the compact row threshold. A single snapshot
        // cannot detect the panel resizing repeatedly while its filter stays selected.
        let openWidth;
        for (const rail of ['all', 'provider:openai', 'provider:xai', 'all']) {
          await panel.locator(`[data-rail-item="${rail}"]`).click();
          const samples = await panel.evaluate(async (element) => {
            await document.fonts.ready;
            const widths = [];
            for (let frame = 0; frame < 18; frame++) {
              await new Promise(requestAnimationFrame);
              if (frame >= 4) widths.push(element.offsetWidth);
            }
            return widths;
          });
          const widths = [...new Set(samples)];
          assert.equal(widths.length, 1, `${entry.id} ${rail}: panel width oscillated: ${widths.join(', ')}`);
          openWidth ??= widths[0];
          assert.equal(widths[0], openWidth, `${entry.id} ${rail}: switching the filter resized the panel`);
        }
        await ui.capture(entry.id);
        await page.keyboard.press('Escape');
        await panel.waitFor({ state: 'detached' });
        continue;
      }
      await page.locator('[data-unified-anchor]').first().waitFor();
      const panelBox = await panel.boundingBox();
      // One width rule: at least max(300, field) unless the window is narrower; at most 460 or the field.
      const cap = Math.min(460, viewport.width - 48);
      const floor = Math.min(Math.max(300, fieldBox.width), viewport.width - 16);
      assert.ok(panelBox.width >= Math.min(floor, cap) - 1, `${entry.id}: panel ${panelBox.width}px narrower than ${floor}px`);
      assert.ok(panelBox.width <= Math.max(cap, fieldBox.width) + 1, `${entry.id}: panel ${panelBox.width}px wider than the cap`);
      assert.ok(panelBox.x >= -0.5 && panelBox.x + panelBox.width <= viewport.width + 0.5, `${entry.id}: panel leaves the window`);

      // Rows never overflow; the model name keeps priority (narrow rows below 400px).
      const narrowExpected = panelBox.width < 400;
      const rows = page.locator('[data-unified-model-panel] [data-unified-anchor]');
      const rowCount = await rows.count();
      for (let index = 0; index < rowCount; index += 1) {
        const overflow = await rows.nth(index).evaluate((row) => row.scrollWidth - row.clientWidth);
        assert.ok(overflow <= 1, `${entry.id}: row ${index} overflows by ${overflow}px`);
      }
      const secondLinePrices = await page.locator('[data-unified-model-panel] [data-model-row-second-line]').count();
      if (narrowExpected) {
        sawNarrowPanel = true;
        assert.ok(secondLinePrices > 0, `${entry.id}: narrow panel moves prices to the second line`);
        const sourceDetails = page.locator('[data-unified-model-panel] [data-model-row-second-line] [data-model-source-details]');
        const sourceCount = await sourceDetails.count();
        checkedNarrowSourceDetails += sourceCount;
        for (let index = 0; index < sourceCount; index += 1) {
          const box = await sourceDetails.nth(index).boundingBox();
          assert.ok(box && box.width > 1, `${entry.id}: narrow row ${index} source details collapsed to ${box?.width ?? 0}px`);
        }
      } else {
        assert.equal(secondLinePrices, 0, `${entry.id}: wide panel keeps prices on the first line`);
      }

      // Follow-default is the first list row; while following it carries 「现在是 X」 when a model resolves.
      if (entry.follow) {
        const follow = page.locator('[data-follow-session-row]');
        assert.ok((await follow.innerText()).includes(await ui.t(entry.follow.label)), `${entry.id}: follow row label`);
        if (entry.follow.badge) assert.equal(await follow.locator('[data-follow-detail]').count(), 1, `${entry.id}: follow row says what it resolves to`);
      }

      // No footer controls in any entry (#13993); full-config purposes adjust depth from the row-end tag.
      assert.equal(await page.locator('[data-model-quick-config] [role="slider"]').count(), 0, `${entry.id}: no footer slider`);
      const adjustable = ['task-config', 'im-config', 'one-shot'].includes(entry.purpose);
      const rowMenus = await page.locator('[data-unified-model-panel] button[data-unified-triple]').count();
      if (adjustable) assert.ok(rowMenus > 0, `${entry.id}: row-end depth tags open the quick menu`);
      else assert.equal(rowMenus, 0, `${entry.id}: model-only entries have no depth menu`);

      await ui.capture(entry.id);
      await page.keyboard.press('Escape');
      await panel.waitFor({ state: 'detached' });
    }
    if (sawNarrowPanel) {
      assert.ok(checkedNarrowSourceDetails > 0, 'narrow panels must render at least one source details line');
    }
  },
};

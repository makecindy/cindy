import assert from 'node:assert/strict';
import base from '../cloud-instance-sidebar/ui-page.mjs';

export default {
  ...base,
  name: 'sidebar-device-group-sticky-header',
  entry: '../cloud-instance-sidebar/fixture.tsx',
  viewport: { width: 360, height: 260 },
  cases: {
    default: {
      about: 'A long local device section keeps its header at the top of the shared scroller',
    },
  },
  real: `${base.real}; the check uses the shared sidebar scroll container`,
  notCovered: `${base.notCovered} The added rows are synthetic geometry, not production sessions.`,
  async check(page) {
    const before = await page.evaluate(() => {
      const root = document.querySelector('[data-sidebar-fixture]');
      const scroller = root?.firstElementChild;
      const header = document.querySelector('[class*="group/device-header"]');
      const section = header?.parentElement;
      if (!(scroller instanceof HTMLElement) || !(section instanceof HTMLElement))
        throw new Error('missing scroller or device section');
      scroller.style.height = '180px';
      scroller.style.overflowY = 'auto';
      for (let index = 0; index < 40; index += 1) {
        const row = document.createElement('div');
        row.textContent = `Fixture task ${index + 1}`;
        row.style.height = '24px';
        section.appendChild(row);
      }
      return { scrollHeight: scroller.scrollHeight };
    });
    assert.ok(before.scrollHeight > 180, 'fixture has enough content to scroll');
    await page.evaluate(() => {
      const root = document.querySelector('[data-sidebar-fixture]');
      if (root?.firstElementChild instanceof HTMLElement) root.firstElementChild.scrollTop = 240;
    });
    await page.waitForFunction(() => {
      const header = document.querySelector('[class*="group/device-header"]');
      const scroller = document.querySelector('[data-sidebar-fixture]')?.firstElementChild;
      if (!(header instanceof HTMLElement) || !(scroller instanceof HTMLElement)) return false;
      const h = header.getBoundingClientRect();
      const s = scroller.getBoundingClientRect();
      return scroller.scrollTop > 0 && Math.abs(h.top - s.top) < 1;
    });
    await page.screenshot({ path: 'tmp/sidebar-device-group-sticky-header-proof.png' });
  },
};

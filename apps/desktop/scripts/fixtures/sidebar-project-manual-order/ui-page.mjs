export default {
  name: 'sidebar-project-manual-order',
  entry: './fixture.tsx',
  viewport: { width: 420, height: 560 },
  real: 'ProjectNode, SessionEntryList, SessionCard and SortableList manual ordering',
  notCovered:
    'The main list model, filter popover and persisted sidebar preferences; this page reorders in memory and prints the resulting order.',
  stubs: {
    'src/renderer/contexts/AuthContext': {
      partial: 'export const useAuth = () => ({ dataOwnerId: "fixture", isAuthenticated: false });',
    },
  },
  cases: {
    default: {
      data: {},
      about: 'Two project groups whose tasks can be dragged into a manual order',
    },
  },
  async ready(page) {
    await page.locator('[data-session-id="cindy-release"]').waitFor();
  },
  async check(page, ui) {
    const rows = page.locator('[data-session-id]');
    if ((await rows.count()) !== 7) throw new Error('expected 7 visible task rows');
    await ui.capture('initial-order');
    const order = await page.locator('[data-manual-order-state]').textContent();
    if (!order?.includes('cindy-release > cindy-sidebar')) {
      throw new Error('unexpected initial order: ' + order);
    }
    const from = await page.locator('[data-session-id="cindy-issue"]').boundingBox();
    const to = await page.locator('[data-session-id="cindy-release"]').boundingBox();
    if (!from || !to) throw new Error('missing drag boxes');
    await page.mouse.move(from.x + 40, from.y + from.height / 2);
    await page.mouse.down();
    for (let step = 1; step <= 20; step += 1) {
      await page.mouse.move(from.x + 40, from.y + from.height / 2 + ((to.y - from.y) * step) / 20);
      await page.waitForTimeout(16);
    }
    await page.mouse.up();
    await page.waitForTimeout(300);
    const after = await page.locator('[data-manual-order-state]').textContent();
    if (!after?.startsWith('Cindy: cindy-issue > cindy-release')) {
      throw new Error('drag did not reorder: ' + after);
    }
  },
};

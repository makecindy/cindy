import assert from 'node:assert/strict';

export async function switchAndMeasure(page, id) {
  return page.evaluate(async (id) => {
    const button = document.querySelector('[data-testid="' + id + '"]');
    const start = performance.now();
    button.click();
    const result = {};
    const targets = id === 'lead' ? ['lead', 'worker'] : [id];
    while (performance.now() - start < 4000) {
      await new Promise(requestAnimationFrame);
      if (button.ariaPressed !== 'true') continue;
      result.selected ??= performance.now() - start;
      for (const target of targets) {
        const root = document.querySelector('[data-pane="' + target + '"] [data-scroll-container]');
        const row = root?.querySelector('.msg-stream-items > [data-render-item-key]:last-child');
        if (!row?.textContent.includes('已完成 ' + target)) continue;
        const bounds = root.getBoundingClientRect();
        const text = row.querySelectorAll('h3, p, td');
        if (Array.from(text).some(node => {
          const rect = node.getBoundingClientRect();
          return rect.height > 0 && rect.top >= bounds.top && rect.bottom <= bounds.bottom;
        })) {
          result[target] ??= performance.now() - start;
        }
      }
      if (targets.every(target => result[target])) return result;
    }
    throw new Error('Missing visible message in ' + id + ' ' + JSON.stringify(result));
  }, id);
}

export default {
  name: 'session-switch',
  entry: './fixture.tsx',
  viewport: { width: 1280, height: 800 },
  stubs: {
    'src/renderer/components/chat/GhostToolCard':
      'export const GhostToolCard = () => null; export const MailCardEditor = () => null; export const CARD_EXPAND_TOGGLE_EVENT = "xdt-card-expand-toggle";',
    'src/renderer/voice-input/workletUrl': 'export const getVoiceInputWorkletUrl = () => "";',
  },
  real: 'Router navigation, session message streams, viewport, Markdown and tool groups',
  notCovered: 'Full sidebar, session store transport, live agent and host startup',
  cases: { default: { about: 'Switch between short, long and two-column conversations' } },
  async check(page, ui) {
    for (const id of ['long', 'lead', 'short']) {
      await switchAndMeasure(page, id);
      if (id === 'lead') await ui.capture('two-panes');
    }
    const masks = await page.evaluate(() => {
      const root = document.querySelector('[data-pane="short"] [data-scroll-container]');
      const nested = root.appendChild(document.createElement('div'));
      nested.dataset.scrollContainer = '';
      const styles = [];
      for (const [key, value] of [['wallpaperMotion', 'dynamic'], ['wallpaperBlur', 'true'], ['desktopBackground', 'true']]) {
        document.documentElement.dataset[key] = value;
        styles.push([getComputedStyle(root).maskImage, getComputedStyle(nested).maskImage]);
        delete document.documentElement.dataset[key];
      }
      nested.remove();
      return styles;
    });
    for (const [root, nested] of masks) {
      assert.match(root, /64px/);
      assert.equal(nested, 'none');
    }
    await page.evaluate(() => {
      for (const id of ['long', 'lead', 'long']) document.querySelector('[data-testid="' + id + '"]').click();
    });
    await page.locator('[data-pane="long"] .msg-stream-items').getByText('已完成 long 的本组测量。', { exact: false }).last().waitFor();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.deepEqual(await page.locator('[data-pane]').evaluateAll(nodes => nodes.map(n => n.dataset.pane)), ['long']);
    await ui.capture('last-switch');
  },
};

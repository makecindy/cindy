import assert from 'node:assert/strict';

const flowchart = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 520 160" width="520" height="160">
  <title>Order flow</title>
  <defs><marker id="arrow" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="10" markerHeight="7" orient="auto"><path d="M0 0 L10 5 L0 10 z" fill="#333"/></marker></defs>
  <rect x="20" y="50" width="120" height="60" rx="8" fill="#E3F2FD" stroke="#1E88E5" stroke-width="2"/>
  <text x="80" y="85" text-anchor="middle" font-size="14" fill="#333">Start</text>
  <line x1="140" y1="80" x2="196" y2="80" stroke="#333" stroke-width="2" marker-end="url(#arrow)"/>
  <rect x="200" y="50" width="120" height="60" rx="8" fill="#E8F5E9" stroke="#43A047" stroke-width="2"/>
  <text x="260" y="85" text-anchor="middle" font-size="14" fill="#333">Process</text>
  <path d="M320 80 L386 80" stroke="#333" stroke-width="2" marker-end="url(#arrow)"/>
  <rect x="390" y="50" width="120" height="60" rx="8" fill="#FFF3E0" stroke="#FB8C00" stroke-width="2"/>
  <text x="450" y="85" text-anchor="middle" font-size="14" fill="#333">Done</text>
</svg>`;
const gradient = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 200">
  <defs>
    <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#87CEEB"/><stop offset="100%" stop-color="#ffffff"/></linearGradient>
    <radialGradient id="sun"><stop offset="0" stop-color="#FFD54F"/><stop offset="1" stop-color="#FF8F00"/></radialGradient>
    <filter id="shadow"><feDropShadow dx="2" dy="2" stdDeviation="3"/></filter>
  </defs>
  <rect width="300" height="200" fill="url(#sky)"/>
  <circle cx="230" cy="60" r="30" fill="url(#sun)" filter="url(#shadow)"/>
  <path d="M0 160 Q 75 110 150 160 T 300 160 V200 H0 Z" fill="#66BB6A"/>
</svg>`;
const hostile = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 60" onload="document.title='pwned'">
  <script>document.title='pwned'</script>
  <a href="javascript:document.title='pwned'"><rect x="10" y="10" width="40" height="40" fill="#2563eb" onclick="document.title='pwned'"/></a>
  <foreignObject width="120" height="60"><div xmlns="http://www.w3.org/1999/xhtml"><img src="x" onerror="document.title='pwned'"/></div></foreignObject>
  <image href="https://example.invalid/track.png" width="10" height="10"/>
  <circle cx="90" cy="30" r="20" fill="#16a34a"/>
</svg>`;
const icon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="96" height="96" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
  <path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>
  <polyline points="9 22 9 12 15 12 15 22"/>
</svg>`;
const scheme = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 80" width="240" height="80">
  <style>
    .box { fill: #F5F5F5; stroke: #333333; }
    .label { fill: #111111; font-size: 16px; }
    @media (prefers-color-scheme: dark) { .box { fill: #2A2A2A; stroke: #DDDDDD; } .label { fill: #EEEEEE; } }
  </style>
  <rect class="box" x="4" y="4" width="232" height="72" rx="10"/>
  <text class="label" x="120" y="46" text-anchor="middle">Follows day and night</text>
</svg>`;
const legend = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 120" width="440" height="240">
  <polyline points="10,100 60,60 110,80 160,30 210,50" fill="none" stroke="#3F51B5" stroke-width="2"/>
  <polyline points="10,90 60,95 110,50 160,70 210,20" fill="none" stroke="#9C27B0" stroke-width="2"/>
  <polyline points="10,70 60,40 110,90 160,60 210,80" fill="none" stroke="#009688" stroke-width="2"/>
  <text x="10" y="15" font-size="10"><tspan fill="#3F51B5">North</tspan> <tspan fill="#9C27B0">South</tspan> <tspan fill="#009688">West</tspan></text>
</svg>`;
const broken = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><title>Nothing to draw</title></svg>';

const drawing = (page) => page.locator('[data-chat-svg-block] svg[data-chat-rich-svg]');
const frame = (page) => page.locator('[data-chat-svg-drawing]');
const canvas = (page) => page.locator('[data-chat-svg-drawing] [data-svg-canvas]');
async function checkCanvas(page, ui) {
  if (ui.theme !== 'dark') {
    assert.equal(await canvas(page).count(), 0, 'no canvas in light mode');
    return;
  }
  assert.equal(await canvas(page).count(), 1, 'a light canvas in dark mode');
  const look = await canvas(page).evaluate((node) => {
    const style = getComputedStyle(node);
    const card = getComputedStyle(node.closest('[data-chat-svg-drawing]'));
    const box = node.getBoundingClientRect();
    const outer = node.closest('[data-chat-svg-drawing]').getBoundingClientRect();
    return {
      background: style.backgroundColor,
      border: style.borderTopColor,
      borderWidth: style.borderTopWidth,
      radius: style.borderTopLeftRadius,
      cardBackground: card.backgroundColor,
      inside: box.left > outer.left && box.right < outer.right && box.top > outer.top && box.bottom < outer.bottom,
      wrapsPicture: !!node.querySelector('svg[data-chat-rich-svg]'),
    };
  });
  assert.equal(look.background, 'rgb(253, 253, 248)');
  assert.notEqual(look.cardBackground, look.background, 'the card itself stays dark');
  assert.notEqual(look.border, look.background, 'the canvas edge is visible');
  assert.equal(look.borderWidth, '1px');
  assert.notEqual(look.radius, '0px');
  assert.ok(look.inside && look.wrapsPicture, 'the canvas only wraps the picture');
}
const fillOf = (locator) => locator.evaluate((node) => getComputedStyle(node).fill);
const strokeOf = (locator) => locator.evaluate((node) => getComputedStyle(node).stroke);
const sourceCode = (page) => page.locator('[data-chat-svg-block] code.language-svg');
const button = async (scope, ui, key) => scope.getByRole('button', { name: await ui.t(key), exact: true });
const viewOriginal = async (page, ui) =>
  page.locator(`[data-chat-svg-block] button[aria-label="${await ui.t('chat.svg.viewOriginal')}"]`);

async function captureClipboard(page) {
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text) => { document.documentElement.dataset.copied = text; } },
    });
  });
}

async function checkViewer(page, ui) {
  const layer = page.locator('[data-svg-original-lightbox]');
  await layer.waitFor();
  const stage = layer.locator('[data-svg-original-stage]');
  const image = stage.locator('img');
  assert.equal(await image.count(), 1, 'one image holds the original');
  assert.match(await image.getAttribute('src'), /^data:image\/svg\+xml/);
  await page.waitForFunction(() => {
    const img = document.querySelector('[data-svg-original-stage] img');
    return img?.complete && img.naturalWidth > 0;
  });
  assert.equal(await stage.getAttribute('data-backdrop'), 'light');
  await ui.capture('viewer-light');
  for (const [key, value] of [['chat.svg.backgroundDark', 'dark'], ['chat.svg.backgroundChecker', 'checker'], ['chat.svg.backgroundLight', 'light']]) {
    const choice = await button(layer, ui, key);
    await choice.click();
    assert.equal(await stage.getAttribute('data-backdrop'), value);
    assert.equal(await choice.getAttribute('aria-pressed'), 'true');
    if (value === 'checker') await ui.capture('viewer-checker');
  }
  const fit = await button(layer, ui, 'chat.svg.fit');
  const actual = await button(layer, ui, 'chat.svg.actualSize');
  assert.equal(await fit.getAttribute('aria-pressed'), 'true');
  const fitWidth = await image.evaluate((img) => img.getBoundingClientRect().width);
  await actual.click();
  assert.equal(await actual.getAttribute('aria-pressed'), 'true');
  await page.waitForFunction(
    (before) => Math.abs(document.querySelector('[data-svg-original-stage] img').getBoundingClientRect().width - before) > 1,
    fitWidth,
  );
  await ui.capture('viewer-actual');
  await fit.click();
  assert.equal(await fit.getAttribute('aria-pressed'), 'true');
  await page.keyboard.press('Escape');
  await layer.waitFor({ state: 'detached' });
}

export default {
  name: 'chat-svg-block',
  entry: './fixture.tsx',
  viewport: { width: 840, height: 640 },
  real: 'MarkdownRenderer, MarkdownSvgBlock, svgToRichVector, RichVectorSvg, SvgOriginalLightbox, streaming reveal, translations and theme',
  notCovered:
    'Full application, model streaming transport, OS clipboard readback, file save dialog and mobile native rendering. Clipboard writes are captured at navigator.clipboard.',
  stubs: {
    'src/renderer/contexts/AuthContext': {
      partial: 'export const useAuth = () => ({ user: { id: "chat-svg-block-fixture" } }); export const useOptionalAuthDeviceId = () => undefined;',
    },
  },
  cases: {
    default: { about: 'A closed fence draws natively; one button switches between image and source; copy and view original', data: { source: flowchart } },
    streaming: { about: 'An open fence shows source while streaming and draws once it closes', data: { source: flowchart, streaming: true } },
    unsupported: { about: 'A fence with nothing to draw shows source with a note and keeps view original', data: { source: broken } },
    'too-large': { about: 'A fence over the size limit shows source instead of a truncated picture', data: { tooLarge: true } },
    lossy: { about: 'Gradients and filters draw approximately with a hint that opens the original', data: { source: gradient } },
    hostile: { about: 'Scripts, handlers, links and foreign content never run, inline or in the original', data: { source: hostile } },
    'current-color': { about: 'A currentColor icon follows the theme text color with no canvas', data: { source: icon } },
    'color-scheme': { about: 'prefers-color-scheme rules pick the light or dark colors with no canvas', data: { source: scheme } },
    legend: { about: 'Original colors stay, including each colored tspan of a legend line', data: { source: legend } },
    'cindy-ui-code': { about: 'A cindy-ui code node with language svg stays a plain code block next to a previewed svg fence', data: { source: flowchart, cindyUi: true } },
  },
  async check(page, ui) {
    await captureClipboard(page);
    if (ui.case === 'streaming') {
      await sourceCode(page).waitFor();
      assert.equal(await drawing(page).count(), 0, 'an open fence stays source');
      assert.equal(await (await viewOriginal(page, ui)).count(), 0, 'no original before the fence closes');
      await ui.capture('open-fence');
      await page.getByRole('button', { name: 'Close fence', exact: true }).click();
      await drawing(page).waitFor();
      await ui.capture('closed-while-streaming');
      await page.getByRole('button', { name: 'Finish reply', exact: true }).click();
      await page.getByText('Done.', { exact: true }).waitFor();
      assert.equal(await drawing(page).count(), 1);
      return;
    }
    if (ui.case === 'unsupported' || ui.case === 'too-large') {
      await sourceCode(page).waitFor();
      assert.equal(await drawing(page).count(), 0, 'never a partial picture');
      await page.getByText(await ui.t('chat.svg.unsupported'), { exact: true }).waitFor();
      assert.equal(await (await button(page, ui, 'chat.svg.viewSource')).count(), 0, 'nothing to toggle to');
      const copy = await button(page, ui, 'chat.svg.copy');
      await copy.click();
      const copied = await page.evaluate(() => document.documentElement.dataset.copied);
      if (ui.data.source) assert.equal(copied, ui.data.source + '\n');
      else assert.ok(copied.startsWith('<svg') && copied.trimEnd().endsWith('</svg>') && copied.length > 128 * 1024, 'the whole original is copied');
      await (await viewOriginal(page, ui)).click();
      await page.locator('[data-svg-original-lightbox]').waitFor();
      await ui.capture('original');
      await page.keyboard.press('Escape');
      await page.locator('[data-svg-original-lightbox]').waitFor({ state: 'detached' });
      return;
    }
    await drawing(page).waitFor();
    if (ui.case === 'cindy-ui-code') {
      assert.equal(await page.locator('[data-chat-svg-block]').count(), 1, 'only the reply fence becomes a picture');
      assert.equal(await page.locator('svg[data-chat-rich-svg]').count(), 1, 'the cindy-ui code node is not drawn');
      const plain = page.locator('pre:not([data-chat-svg-block] pre) code.language-svg');
      assert.equal(await plain.count(), 1, 'the cindy-ui code node stays a code block');
      assert.equal(await plain.textContent(), ui.data.source + '\n');
      await plain.scrollIntoViewIfNeeded();
      await ui.capture('cindy-ui-code');
      return;
    }
    if (ui.case === 'current-color' || ui.case === 'color-scheme') {
      assert.equal(await canvas(page).count(), 0, 'a day and night svg has no canvas');
      if (ui.case === 'current-color') {
        const text = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--text-primary').trim());
        const path = drawing(page).locator('path');
        assert.ok((await path.getAttribute('style')).includes('var(--text-primary)'), `icon stroke follows the theme (${text})`);
      } else {
        const dark = ui.theme === 'dark';
        assert.equal(await fillOf(drawing(page).locator('rect')), dark ? 'rgb(42, 42, 42)' : 'rgb(245, 245, 245)');
        assert.equal(await fillOf(drawing(page).locator('text')), dark ? 'rgb(238, 238, 238)' : 'rgb(17, 17, 17)');
      }
      await ui.capture('themed');
      return;
    }
    if (ui.case === 'legend') {
      const spans = drawing(page).locator('text tspan');
      assert.equal(await spans.count(), 3);
      assert.deepEqual(
        await Promise.all([0, 1, 2].map((index) => fillOf(spans.nth(index)))),
        ['rgb(63, 81, 181)', 'rgb(156, 39, 176)', 'rgb(0, 150, 136)'],
      );
      assert.equal(await strokeOf(drawing(page).locator('polyline').first()), 'rgb(63, 81, 181)');
      await checkCanvas(page, ui);
      await ui.capture('legend');
      return;
    }
    if (ui.case === 'lossy') {
      const hint = page.getByText(await ui.t('chat.svg.lossyHint'), { exact: true });
      await hint.waitFor();
      await hint.click();
      await checkViewer(page, ui);
      return;
    }
    if (ui.case === 'hostile') {
      const block = page.locator('[data-chat-svg-block]');
      assert.equal(await block.locator('[onload], [onclick], [onerror], a, foreignObject, image, script').count(), 0);
      assert.ok((await drawing(page).locator('rect, circle').count()) >= 2, 'the harmless shapes still draw');
      await (await viewOriginal(page, ui)).click();
      await page.locator('[data-svg-original-lightbox]').waitFor();
      await page.waitForFunction(() => document.querySelector('[data-svg-original-stage] img')?.complete);
      await ui.capture('original');
      await page.keyboard.press('Escape');
      await page.locator('[data-svg-original-lightbox]').waitFor({ state: 'detached' });
      assert.notEqual(await page.title(), 'pwned', 'nothing in the svg ran');
      return;
    }
    assert.equal(await drawing(page).getAttribute('aria-label'), 'Order flow');
    assert.equal(await fillOf(drawing(page).locator('rect').first()), 'rgb(227, 242, 253)', 'original colors in every theme');
    await checkCanvas(page, ui);
    assert.equal(await (await button(page, ui, 'chat.svg.viewImage')).count(), 0);
    await (await button(page, ui, 'chat.svg.viewSource')).click();
    await sourceCode(page).waitFor();
    assert.equal(await drawing(page).count(), 0);
    assert.equal(await (await button(page, ui, 'chat.svg.viewSource')).count(), 0);
    await ui.capture('source');
    await (await button(page, ui, 'chat.svg.viewImage')).click();
    await drawing(page).waitFor();
    await page.locator('[data-chat-svg-block]').hover();
    await (await button(page, ui, 'chat.svg.copy')).click();
    await (await button(page, ui, 'chat.svg.copied')).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.copied), ui.data.source + '\n');
    await page.locator('[data-chat-svg-drawing]').click();
    await checkViewer(page, ui);
  },
};

import assert from 'node:assert/strict';

// ```svg fences in replies draw natively through the cindy-ui vector path and open the
// untouched original as an <img data:> layer. jsdom can neither decode the original image
// nor lay out the stage, so the browser checks real decoding, switching and theme tokens.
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
// Every hostile part tries to change the document title; none may run.
const hostile = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 60" onload="document.title='pwned'">
  <script>document.title='pwned'</script>
  <a href="javascript:document.title='pwned'"><rect x="10" y="10" width="40" height="40" fill="#2563eb" onclick="document.title='pwned'"/></a>
  <foreignObject width="120" height="60"><div xmlns="http://www.w3.org/1999/xhtml"><img src="x" onerror="document.title='pwned'"/></div></foreignObject>
  <image href="https://example.invalid/track.png" width="10" height="10"/>
  <circle cx="90" cy="30" r="20" fill="#16a34a"/>
</svg>`;
const broken = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><title>Nothing to draw</title></svg>';

const drawing = (page) => page.locator('[data-chat-svg-block] svg[data-chat-rich-svg]');
const sourceCode = (page) => page.locator('[data-chat-svg-block] code.language-svg');
const button = async (scope, ui, key) => scope.getByRole('button', { name: await ui.t(key), exact: true });
// The drawing itself also opens the original; this is the toolbar action.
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

/** The original opens as one decoded <img>; backgrounds and fit / 1:1 switch in place. */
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
  cases: {
    default: { about: 'A closed fence draws natively; one button switches between image and source; copy and view original', data: { source: flowchart } },
    streaming: { about: 'An open fence shows source while streaming and draws once it closes', data: { source: flowchart, streaming: true } },
    unsupported: { about: 'A fence with nothing to draw shows source with a note and keeps view original', data: { source: broken } },
    'too-large': { about: 'A fence over the size limit shows source instead of a truncated picture', data: { tooLarge: true } },
    lossy: { about: 'Gradients and filters draw approximately with a hint that opens the original', data: { source: gradient } },
    hostile: { about: 'Scripts, handlers, links and foreign content never run, inline or in the original', data: { source: hostile } },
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
      // Like every code block, the copied fence body keeps its final newline.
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
    // default
    assert.equal(await drawing(page).getAttribute('aria-label'), 'Order flow');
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

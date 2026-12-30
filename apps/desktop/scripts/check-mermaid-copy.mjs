#!/usr/bin/env node
/* global process, URL, window, Image, Blob, document, Buffer, console */
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import postcss from 'postcss';
import tailwind from 'tailwindcss';
import loadConfig from 'tailwindcss/loadConfig.js';
import { chromium } from 'playwright-core';
import { urlAssets } from './ui-page/build.mjs';

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const renderer = path.join(desktop, 'src/renderer');
const temp = mkdtempSync(path.join(os.tmpdir(), 'cindy-mermaid-copy-'));
const sourceOverride = process.argv[3] ? readFileSync(process.argv[3], 'utf8').trim() : undefined;
const evidence = process.argv[4];
if (evidence) mkdirSync(evidence, { recursive: true });
let browser;
try {
  const config = loadConfig(path.join(desktop, 'tailwind.config.ts'));
  config.content = [
    path.join(renderer, 'components/chat/*.tsx'),
    path.join(renderer, 'components/ui/*.tsx'),
  ];
  const css = (
    await postcss([tailwind(config)]).process(
      readFileSync(path.join(renderer, 'styles/generated/tokens.css'), 'utf8') +
        '\n' +
        readFileSync(path.join(renderer, 'styles/globals.css'), 'utf8').replace(
          /^@import.*$/gm,
          '',
        ),
      { from: undefined },
    )
  ).css;
  const bundle = await esbuild.build({
    entryPoints: [path.join(desktop, 'scripts/fixtures/mermaid-copy/mermaid-copy-fixture.tsx')],
    write: false,
    outfile: path.join(temp, 'mermaid-copy.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    jsx: 'automatic',
    tsconfig: path.join(desktop, 'tsconfig.json'),
    plugins: [urlAssets()],
    loader: {
      '.svg': 'dataurl',
      '.gif': 'dataurl',
      '.png': 'dataurl',
      '.woff2': 'dataurl',
      '.woff': 'dataurl',
      '.ttf': 'dataurl',
    },
    define: { 'import.meta.env.PROD': 'true', 'import.meta.env.DEV': 'false' },
  });
  const script = bundle.outputFiles.find(
    (file) => path.basename(file.path) === 'mermaid-copy.js',
  ).text;
  const styles =
    css +
    bundle.outputFiles
      .filter((file) => file.path.endsWith('.css'))
      .map((file) => file.text)
      .join('\n');
  browser = await chromium.launch({
    headless: true,
    ...(process.argv[2] ? { executablePath: process.argv[2] } : {}),
  });
  const page = await browser.newPage({ viewport: { width: 1100, height: 1000 } });
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== 'http://fixture.local') return route.abort();
    if (url.pathname === '/mermaid-copy.js')
      return route.fulfill({ contentType: 'text/javascript', body: script });
    if (url.pathname === '/mermaid-copy.css')
      return route.fulfill({ contentType: 'text/css', body: styles });
    return route.fulfill({
      contentType: 'text/html',
      headers: {
        'Content-Security-Policy':
          "default-src 'self'; script-src 'self' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; object-src 'none'; frame-src 'none'",
      },
      body: '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/mermaid-copy.css"><style>body{margin:24px;background:var(--surface);color:var(--text-primary);font-family:var(--app-font-ui-default)}</style><div id="root"></div><div id="editor"></div><script type="module" src="/mermaid-copy.js"></script>',
    });
  });
  await page.goto('http://fixture.local/');
  await page.waitForFunction(() => Boolean(window.fixture));
  const fixtureSource = await page.evaluate(() => window.fixture.source);
  const raw = sourceOverride ?? fixtureSource;
  const diagram = '#root svg[viewBox]:not([class*="lucide"])';
  const label = (key) => page.evaluate((k) => window.fixture.label(k), key);
  async function mount(simplified = false, dark = false, locale = 'zh-CN', source = raw) {
    const oldDiagram = await page.$(diagram);
    await page.evaluate(
      (args) => window.fixture.render(...args),
      [source, simplified, dark, locale],
    );
    if (oldDiagram) await page.waitForFunction((svg) => !svg.isConnected, oldDiagram);
    await page.waitForSelector(`${diagram} :is(.nodes foreignObject, .messageText)`);
  }
  async function copyCount(count) {
    await page.waitForFunction(
      (expected) =>
        window.fixture.copies.length === expected ||
        window.fixture.getToastSnapshot().some((item) => !item.exiting && item.variant === 'error'),
      count,
    );
    assert.equal(
      await page.evaluate(() => window.fixture.copies.length),
      count,
      'The production copy button must reach the native sink without a failure toast',
    );
  }
  async function validatePng(selector, copyIndex = 0, source = raw) {
    const result = await page.evaluate(
      async ({ selector, copyIndex }) => {
        const { png, plainText } = window.fixture.copies[copyIndex];
        const image = new Image();
        const url = URL.createObjectURL(new Blob([new Uint8Array(png)], { type: 'image/png' }));
        try {
          image.src = url;
          await image.decode();
          const canvas = document.createElement('canvas');
          canvas.width = image.naturalWidth;
          canvas.height = image.naturalHeight;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(image, 0, 0);
          const svg = document.querySelector(selector);
          const svgRect = svg.getBoundingClientRect();
          const countInk = (r) => {
            const x = Math.max(
              0,
              Math.floor(((r.left - svgRect.left) / svgRect.width) * canvas.width),
            );
            const y = Math.max(
              0,
              Math.floor(((r.top - svgRect.top) / svgRect.height) * canvas.height),
            );
            const w = Math.max(1, Math.floor((r.width / svgRect.width) * canvas.width));
            const h = Math.max(1, Math.floor((r.height / svgRect.height) * canvas.height));
            const pixels = ctx.getImageData(x, y, w, h).data;
            let varied = 0;
            for (let i = 0; i < pixels.length; i += 4) {
              if (
                Math.abs(pixels[i] - pixels[0]) +
                  Math.abs(pixels[i + 1] - pixels[1]) +
                  Math.abs(pixels[i + 2] - pixels[2]) >
                60
              )
                varied++;
            }
            return varied;
          };
          const icons = [...svg.querySelectorAll('.nodes g.database-icon')];
          return {
            signature: png.slice(0, 8),
            bytes: png.length,
            width: canvas.width,
            height: canvas.height,
            labelPixels: [...svg.querySelectorAll('.nodes foreignObject')].map((el) =>
              countInk(el.getBoundingClientRect()),
            ),
            iconPixels: icons.map((icon) => countInk(icon.getBoundingClientRect())),
            gapPixels: icons.map((icon) => {
              const { right, top, width, height } = icon.getBoundingClientRect();
              return countInk({ left: right + width / 5, top, width: width / 3, height });
            }),
            plainText,
          };
        } finally {
          URL.revokeObjectURL(url);
        }
      },
      { selector, copyIndex },
    );
    assert.deepEqual(result.signature, [137, 80, 78, 71, 13, 10, 26, 10]);
    assert(result.bytes > 1000);
    assert(result.width > 100 && result.height > 100);
    assert(result.width <= 4096 && result.height <= 4096);
    assert(
      result.labelPixels.length >= 5 && result.labelPixels.every((count) => count > 20),
      JSON.stringify(result),
    );
    assert.equal(result.plainText, selector.startsWith('#editor') ? source : source + '\n');
    assert(
      result.gapPixels.every((pixels) => pixels === 0),
      'Copied text must not run into a database icon',
    );
    return result;
  }
  const results = [];
  for (const simplified of [false, true]) {
    for (const dark of [false, true]) {
      await mount(simplified, dark, 'zh-CN', fixtureSource);
      const oldFailure = await page.evaluate(async (selector) => {
        const rawSvg = document.querySelector(selector).outerHTML;
        const image = new Image();
        image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(rawSvg)}`;
        try {
          await image.decode();
          return null;
        } catch (error) {
          return error.name;
        }
      }, diagram);
      assert.equal(oldFailure, 'EncodingError');
      if (raw !== fixtureSource) await mount(simplified, dark);
      await page
        .getByRole('button', { name: await label('chat.mermaid.copy'), exact: true })
        .click();
      await copyCount(1);
      const png = await validatePng(diagram);
      await page
        .getByRole('button', { name: await label('chat.mermaid.copied'), exact: true })
        .waitFor();
      await page.locator(diagram).click({ button: 'right' });
      await page
        .getByRole('menuitem', { name: await label('chat.media.copyImage'), exact: true })
        .click();
      await copyCount(2);
      await page.locator('[role=menuitem]:visible').first().waitFor({ state: 'hidden' });
      await validatePng(diagram, 1);
      if (evidence && simplified) {
        const suffix = dark ? 'dark' : 'light';
        await page.screenshot({ path: path.join(evidence, `mermaid-panel-${suffix}.png`) });
        const bytes = await page.evaluate(() => window.fixture.copies[0].png);
        writeFileSync(path.join(evidence, `mermaid-export-${suffix}.png`), Buffer.from(bytes));
      }
      await page
        .getByRole('button', { name: await label('chat.mermaid.zoom'), exact: true })
        .click();
      await page
        .getByRole('button', { name: await label('chat.mermaid.copy'), exact: true })
        .last()
        .click();
      await copyCount(3);
      await validatePng(diagram, 2);
      results.push({
        simplified,
        dark,
        bytes: png.bytes,
        size: [png.width, png.height],
        labelPixels: png.labelPixels,
      });
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => document.body.style.overflow !== 'hidden');
    }
  }
  async function openSavedDiagram(source, dark) {
    await mount(false, dark, 'zh-CN', source);
    await page.getByRole('button', { name: await label('chat.mermaid.zoom'), exact: true }).click();
    await page.evaluate(() => {
      window.savedDiagram = null;
      window.electronAPI.saveMediaAs = async ({ url }) => {
        window.savedDiagram = url;
        return { canceled: false };
      };
    });
    await page.getByRole('button', { name: await label('chat.media.saveAs'), exact: true }).click();
    const url = await page.waitForFunction(() => window.savedDiagram);
    const saved = await browser.newPage();
    await saved.goto(await url.jsonValue());
    return saved;
  }
  async function closeSavedDiagram(saved) {
    await saved.close();
    await page.keyboard.press('Escape');
    await page.locator('[data-mermaid-lightbox-overlay]').waitFor({ state: 'detached' });
    await page.waitForFunction(() => document.body.style.overflow !== 'hidden');
  }
  for (const dark of [false, true]) {
    const saved = await openSavedDiagram('flowchart TD\n A[Start] --> B{Ready?}', dark);
    const diagramColors = (root) =>
      root.evaluate((svg) => ({
        fill: window.getComputedStyle(svg.querySelector('.decision')).fill,
        stroke: window.getComputedStyle(svg.querySelector('.flowchart-link')).stroke,
        text: window.getComputedStyle(svg.querySelector('.nodeLabel')).color,
      }));
    assert.deepEqual(
      await diagramColors(saved.locator('svg.flowchart')),
      await diagramColors(page.locator(diagram)),
    );
    await closeSavedDiagram(saved);
  }
  const sequence = 'sequenceDiagram\n Client->>Server: Request\n Server-->>Client: Response';
  for (const dark of [true, false]) {
    const saved = await openSavedDiagram(sequence, dark);
    const preview = page.locator('[data-mermaid-lightbox-overlay] svg:has(.messageText)');
    const sequenceColors = (root) =>
      root.evaluate((svg) => ({
        messages: [...svg.querySelectorAll('.messageText')].map((el) => ({
          text: el.textContent,
          fill: window.getComputedStyle(el).fill,
        })),
        lines: [...svg.querySelectorAll('.messageLine0, .messageLine1')].map(
          (el) => window.getComputedStyle(el).stroke,
        ),
        arrow: window.getComputedStyle(svg.querySelector('marker path')).fill,
        background: window.getComputedStyle(svg.parentElement ?? svg).backgroundColor,
        viewBox: svg.getAttribute('viewBox'),
        width: svg.getAttribute('width'),
        height: svg.getAttribute('height'),
      }));
    const colors = await sequenceColors(saved.locator('svg'));
    assert.equal(colors.messages.length, 2);
    assert.equal(colors.lines.length, 2);
    assert.deepEqual(colors, await sequenceColors(preview));
    await closeSavedDiagram(saved);
  }
  const custom = await openSavedDiagram('---\nconfig:\n  theme: forest\n---\n' + sequence, true);
  assert.equal(
    await custom.locator('svg').evaluate((svg) => window.getComputedStyle(svg).backgroundColor),
    'rgba(0, 0, 0, 0)',
  );
  await closeSavedDiagram(custom);
  for (const locale of ['zh-CN', 'zh-TW', 'en', 'ja', 'ko']) {
    await mount(true, false, locale);
    await page.evaluate(() => window.fixture.setRejectCopy(true));
    await page.getByRole('button', { name: await label('chat.mermaid.copy'), exact: true }).click();
    await page.waitForFunction(() =>
      window.fixture
        .getToastSnapshot()
        .some(
          (item) => !item.exiting && item.message === window.fixture.label('ipcError.INTERNAL'),
        ),
    );
    assert.equal(await page.evaluate(() => window.fixture.copies.length), 0);
    assert.equal(
      await page
        .getByRole('button', { name: await label('chat.mermaid.copied'), exact: true })
        .count(),
      0,
    );
    assert(
      await page.evaluate(() =>
        window.fixture.logs.some((entry) => String(entry[2]).includes('"stage":"clipboard"')),
      ),
    );
  }
  await mount();
  await page.evaluate(() => window.fixture.setDecodeFailure(true));
  await page.getByRole('button', { name: await label('chat.mermaid.copy'), exact: true }).click();
  await page.waitForFunction(() =>
    window.fixture
      .getToastSnapshot()
      .some(
        (item) => !item.exiting && item.message === window.fixture.label('chat.media.copyFailed'),
      ),
  );
  assert.equal(await page.evaluate(() => window.fixture.copies.length), 0);
  assert(
    await page.evaluate(() =>
      window.fixture.logs.some((entry) => String(entry[2]).includes('"stage":"rasterize"')),
    ),
  );
  await page.evaluate(() => window.fixture.setDecodeFailure(false));
  await mount();
  await page.evaluate((raw) => window.fixture.renderEditor(raw), raw);
  await page.waitForSelector('#editor svg .nodes foreignObject');
  await page
    .locator('#editor')
    .getByRole('button', {
      name: await label('ccAgent.workdirBrowse.mermaidEditor.toolbarCopy'),
      exact: true,
    })
    .click();
  await copyCount(1);
  await validatePng('#editor svg[viewBox]:not([class*="lucide"])');
  await page.evaluate(() => window.fixture.render('not-a-diagram'));
  await page.getByText(await label('chat.mermaid.renderFailed'), { exact: true }).waitFor();
  await page.evaluate(() =>
    window.fixture.render(`flowchart LR
      A[Start] --> B{Ready?} --> C{Done?}
      B --> D{{Hexagon}} --> E[/Input/] --> F[/Output\\]
      B --> G{Linked?} --> H{Outlined?}:::accent
      click G "https://example.org/"
      click H "https://example.org/"
      classDef accent stroke:tomato
      style C fill:gold`),
  );
  const flowchart = page.locator('#root [data-chat-mermaid] svg.flowchart');
  await flowchart.locator('rect.decision').first().waitFor();
  assert.equal(
    await flowchart.locator('.node rect.basic').evaluate((el) => window.getComputedStyle(el).rx),
    '14px',
  );
  const colors = (text) =>
    flowchart
      .locator('.node')
      .filter({ hasText: text })
      .locator('.label-container')
      .evaluate((el) => {
        const { fill, stroke } = window.getComputedStyle(el);
        return { fill, stroke };
      });
  const step = await colors('Start');
  const decision = await colors('Ready?');
  assert.notEqual(decision.fill, step.fill);
  assert.notEqual(decision.stroke, step.stroke);
  assert.equal(await flowchart.locator('a .label-container').count(), 2);
  assert.deepEqual(await colors('Linked?'), decision);
  assert.deepEqual(await colors('Done?'), { ...decision, fill: 'rgb(255, 215, 0)' });
  assert.deepEqual(await colors('Outlined?'), { ...decision, stroke: 'rgb(255, 99, 71)' });
  for (const text of ['Hexagon', 'Input', 'Output']) {
    assert.deepEqual(await colors(text), step);
  }
  const databaseSource = `flowchart TD
    A[Client] --> B[API]
    B --> C[数据库说明]
    B --> D[("PostgreSQL 数据库")]
    C --> E@{ shape: db, label: "Archive<br/>历史数据" }
    D --> E
    E --x F[Stop]
    click D "https://example.org/storage"`;
  await page.evaluate((source) => window.fixture.render(source), databaseSource);
  const database = flowchart.locator('.node').filter({ hasText: 'PostgreSQL' });
  await database.waitFor();
  assert.equal(await flowchart.locator('a g.database-icon').count(), 1);
  assert.equal(await flowchart.locator('rect.label-container.database').count(), 2);
  const archive = flowchart.locator('.node').filter({ hasText: '历史数据' });
  assert.equal(await archive.locator('g.database-icon').count(), 1);
  assert.notEqual(
    await flowchart
      .locator('marker[id$="-crossEnd"] path')
      .evaluate((el) => window.getComputedStyle(el).stroke),
    'none',
  );
  const approach = await flowchart.locator('path[data-id="L_D_E_0"]').evaluate((path) => {
    const length = path.getTotalLength();
    const x = (distance) => path.getPointAtLength(distance).x;
    return [Math.abs(x(0) - x(length)), Math.abs(x(length) - x(length - 1))];
  });
  assert(approach[0] > 5 && approach[1] < 0.25, 'A curved branch should enter the card vertically');
  const card = database.locator('rect.label-container.database');
  const sibling = flowchart
    .locator('.node')
    .filter({ hasText: '数据库说明' })
    .locator('rect.basic');
  const bounds = await card.boundingBox();
  const icon = await database.locator('g.database-icon').boundingBox();
  const text = await database.locator('.nodeLabel').boundingBox();
  assert(Number.parseFloat(await card.evaluate((el) => window.getComputedStyle(el).rx)) > 0);
  assert(Math.abs(bounds.height - (await sibling.boundingBox()).height) < 1);
  assert(bounds.x < icon.x && icon.x + icon.width < text.x);
  assert(text.x + text.width < bounds.x + bounds.width);
  await page.getByRole('button', { name: await label('chat.mermaid.copy'), exact: true }).click();
  await copyCount(1);
  const { iconPixels } = await validatePng(diagram, 0, databaseSource);
  assert.equal(iconPixels.length, 2);
  assert(
    iconPixels.every((pixels) => pixels > 20),
    'The copied database icons must be visible',
  );
  await page.evaluate(() =>
    window.fixture.render(
      '---\nconfig:\n  flowchart:\n    padding: 2\n---\nflowchart LR\n A[(Compact)]',
    ),
  );
  const compact = flowchart.locator('.node').filter({ hasText: 'Compact' });
  await compact.waitFor();
  const compactIcon = await compact.locator('g.database-icon').boundingBox();
  const compactText = await compact.locator('.nodeLabel').boundingBox();
  assert(
    compactIcon.x + compactIcon.width < compactText.x,
    'Small padding must preserve the icon gap',
  );
  await page.evaluate(() =>
    window.fixture.render('---\nconfig:\n  theme: forest\n---\nflowchart TD\n A[(Custom)]'),
  );
  await flowchart.locator('.node').filter({ hasText: 'Custom' }).waitFor();
  assert.equal(await flowchart.locator('g.database-icon').count(), 0);
  assert.equal(await flowchart.locator('.node path.label-container').count(), 1);
  const decisionFlow = `flowchart TD
    A[Start] --> B[Left]
    A --> C[Right]
    B --> D{Ready?}
    C --> D`;
  await page.evaluate((source) => window.fixture.render(source), decisionFlow);
  await flowchart.locator('rect.decision').waitFor();
  const branch = flowchart.locator('path[data-id="L_A_B_0"]');
  const originalPath = await branch.getAttribute('d');
  await page.evaluate(
    (source) => window.fixture.render(source),
    decisionFlow + '\nclick D "https://example.org/"',
  );
  await flowchart.locator('a .decision').waitFor();
  assert.equal(await branch.getAttribute('d'), originalPath);
  await page.evaluate(() =>
    window.fixture.render('C4Context\nPerson(a, "Alice")\nRel(a, missing, "reads")'),
  );
  await page.getByText(await label('chat.mermaid.renderFailed'), { exact: true }).waitFor();
  assert.equal(await page.locator('body > div[id^="dstaging-"]').count(), 0);
  assert.deepEqual(pageErrors, []);
  console.log(
    JSON.stringify(
      {
        passed: true,
        browser: browser.version(),
        results,
        localizedFailures: 5,
        rasterizeFailure: true,
        editorCopy: true,
      },
      null,
      2,
    ),
  );
} finally {
  await browser?.close();
  rmSync(temp, { recursive: true, force: true });
}

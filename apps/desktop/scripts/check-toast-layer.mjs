#!/usr/bin/env node
/* global process, window, document, console, getComputedStyle, MutationObserver */
// Opt-in real Chromium regression: production CSS/tokens, theme service, toast store,
// ToastContainer, DownloadToast, and Radix Dialog. No account or Electron runtime.
// Usage: node apps/desktop/scripts/check-toast-layer.mjs [Chromium path] [evidence directory]
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import postcss from 'postcss';
import tailwind from 'tailwindcss';
import loadConfig from 'tailwindcss/loadConfig.js';
import { chromium } from 'playwright-core';

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const renderer = path.join(desktop, 'src/renderer');
const fixture = path.join(desktop, 'scripts/fixtures/toast-layer/toast-layer-fixture.tsx');
const evidence = process.argv[3];
if (evidence) mkdirSync(evidence, { recursive: true });

const config = loadConfig(path.join(desktop, 'tailwind.config.ts'));
config.content = [path.join(renderer, 'components/ui/**/*.{ts,tsx}'), fixture];
const css = (await postcss([tailwind(config)]).process(
  readFileSync(path.join(renderer, 'styles/generated/tokens.css'), 'utf8') + '\n' +
  readFileSync(path.join(renderer, 'styles/globals.css'), 'utf8').replace(/^@import.*$/gm, ''),
  { from: undefined },
)).css;
const bundle = await esbuild.build({
  entryPoints: [fixture], write: false, outfile: 'toast-layer.js', bundle: true,
  platform: 'browser', format: 'iife', jsx: 'automatic',
  tsconfig: path.join(desktop, 'tsconfig.json'),
  loader: { '.svg': 'dataurl', '.png': 'dataurl', '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl' },
  define: { 'import.meta.env.PROD': 'true', 'import.meta.env.DEV': 'false' },
  // Not exercising celebration here. Its Vite-specific worker constructor is unused.
  plugins: [{
    name: 'unused-confetti-worker',
    setup(build) {
      build.onResolve({ filter: /confetti\.worker\?worker&inline$/ }, () => ({ path: 'confetti', namespace: 'unused-worker' }));
      build.onLoad({ filter: /.*/, namespace: 'unused-worker' }, () => ({ contents: 'export default class UnusedWorker {}' }));
    },
  }],
});
const js = bundle.outputFiles.find(file => file.path.endsWith('.js')).text;
const styles = css + bundle.outputFiles.filter(file => file.path.endsWith('.css')).map(file => file.text).join('\n');
const html = '<!doctype html><html><head><meta charset="utf-8"><style>' + styles +
  '</style></head><body><div id="root"></div><script>' + js.replace(/<\/script/gi, '<\\/script') + '</script></body></html>';

const browser = await chromium.launch({
  headless: true, ...(process.argv[2] ? { executablePath: process.argv[2] } : {}),
});
const results = [];
try {
  for (const variant of ['light', 'dark', 'win32', 'nested', 'late', 'dismissible']) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, reducedMotion: 'reduce' });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    // Set the URL without using a file or network service.
    const query = variant === 'dismissible' ? '' : 'blocking';
    const url = 'http://toast-layer.test/?' + [query, variant].filter(Boolean).join('&');
    await page.route(url, route => route.fulfill({ contentType: 'text/html', body: html }));
    await page.goto(url);
    await page.locator('#show').click();
    await page.locator('#modal').waitFor({ state: 'visible' });
    if (variant === 'late') {
      // The host's app subtree must not get new children or style mutations when a toast arrives.
      await page.evaluate(() => {
        const root = document.getElementById('root');
        const observed = { count: 0, rect: root.getBoundingClientRect().toJSON() };
        const observer = new MutationObserver(records => { observed.count += records.length; });
        observer.observe(root, { subtree: true, childList: true, attributes: true });
        window.rootChanges = observed;
      });
      await page.locator('#emit').click();
    }
    await page.waitForFunction(() =>
      document.querySelectorAll('[data-toast-id]').length === 3 &&
      [...document.querySelectorAll('[data-toast-id] > div')].every(node => getComputedStyle(node).opacity === '1'),
    );
    if (variant === 'nested') await page.locator('#nested').click();
    const snapshot = await page.evaluate(() => {
      const root = document.getElementById('root');
      const scrim = document.getElementById('nested-scrim') ?? document.getElementById('scrim');
      return {
        containment: getComputedStyle(root).contain,
        containers: [...document.querySelectorAll('[data-toast-container]')].map(node => ({
          placement: node.getAttribute('data-toast-container'), directBodyChild: node.parentElement === document.body,
          z: getComputedStyle(node).zIndex,
        })),
        blur: getComputedStyle(scrim).backdropFilter,
        bodyPointer: getComputedStyle(document.body).pointerEvents,
        backgroundHidden: !!document.getElementById('background').closest('[aria-hidden=true]'),
        theme: document.documentElement.dataset.theme,
        panels: [...document.querySelectorAll('[data-toast-id]')].map(wrapper => {
          const panel = wrapper.querySelector('[role=alert],[role=status]');
          const rect = panel.getBoundingClientRect();
          const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
          const actualHit = document.elementFromPoint(x, y);
          // For paint ordering only: temporarily make the panel hit-testable. Restore it
          // immediately, without clicking or changing the modal's pointer lock.
          const previous = panel.style.pointerEvents;
          panel.style.pointerEvents = 'auto';
          const aboveScrim = document.elementFromPoint(x, y)?.closest('[data-toast-id]') === wrapper;
          panel.style.pointerEvents = previous;
          return {
            pointer: getComputedStyle(panel).pointerEvents,
            aboveScrim, hit: actualHit?.id,
            background: getComputedStyle(panel).backgroundColor,
            color: getComputedStyle(panel).color,
          };
        }),
        rootChanges: window.rootChanges && {
          count: window.rootChanges.count,
          sameRect: JSON.stringify(window.rootChanges.rect) === JSON.stringify(root.getBoundingClientRect().toJSON()),
        },
      };
    });
    assert.equal(snapshot.containment, 'size layout style');
    assert.deepEqual(snapshot.containers.map(c => c.placement), ['top-center', 'top-right']);
    assert.ok(snapshot.containers.every(c => c.directBodyChild && c.z === '10100'));
    assert.equal(snapshot.blur, variant === 'win32' ? 'none' : 'blur(4px)');
    assert.equal(snapshot.bodyPointer, 'none');
    assert.equal(snapshot.backgroundHidden, true);
    assert.ok(snapshot.panels.every(p => p.aboveScrim && p.pointer === 'none' && p.hit === (variant === 'nested' ? 'nested-scrim' : 'scrim')));
    if (variant === 'late') assert.deepEqual(snapshot.rootChanges, { count: 0, sameRect: true });
    if (evidence) await page.screenshot({ path: path.join(evidence, 'after-' + variant + '.png') });

    // Radix must still trap keyboard focus in the active modal; live-region
    // visibility is not permission to tab into an outside toast action.
    const focusOwner = variant === 'nested' ? '#nested-modal' : '#modal';
    for (let tab = 0; tab < 5; tab++) {
      await page.keyboard.press('Tab');
      assert.ok(await page.evaluate(selector => document.querySelector(selector).contains(document.activeElement), focusOwner));
    }


    // Real coordinate clicks: a toast is visible, but its actions cannot override the modal lock.
    // The existing modal policy decides whether clicking its scrim dismisses it.
    const accept = page.locator('[data-toast-container="top-right"] button', { hasText: 'Accept' });
    const openDownload = page.locator('[data-toast-container="top-center"] button', { hasText: 'Open' });
    const clickAt = async locator => {
      const box = await locator.boundingBox();
      assert.ok(box);
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    };
    await clickAt(accept);
    assert.equal(await page.evaluate(() => window.counters.accept), 0);
    if (variant === 'dismissible') {
      await page.locator('#modal').waitFor({ state: 'detached' });
    } else {
      assert.equal(await page.locator('#modal').count(), 1);
      await clickAt(openDownload);
      assert.equal(await page.evaluate(() => window.counters.download), 0);
      assert.equal(await page.locator('#modal').count(), 1);
      if (variant === 'nested') {
        assert.equal(await page.locator('#nested-modal').count(), 1);
        await page.getByRole('button', { name: 'Close nested' }).click();
        assert.equal(await page.evaluate(() => getComputedStyle(document.body).pointerEvents), 'none');
      }
      await page.locator('#close').click();
      await page.locator('#modal').waitFor({ state: 'detached' });
    }
    await accept.click();
    await openDownload.click();
    assert.deepEqual(await page.evaluate(() => window.counters), { accept: 1, download: 1, background: 0 });
    assert.equal(await page.evaluate(() => getComputedStyle(document.body).pointerEvents), 'auto');
    assert.deepEqual(errors, []);
    results.push({ variant, ...snapshot });
    await page.close();
  }
  assert.notEqual(results[0].panels[0].background, results[1].panels[0].background);
  assert.notEqual(results[0].panels[0].color, results[1].panels[0].color);
  console.log(JSON.stringify(results, null, 2));
  console.log('PASS: real Chromium toast layering, themes, nested/blocked/dismissible dialogs, late arrival and Windows no-blur CSS.');
} finally {
  await browser.close();
}

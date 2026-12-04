import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { main } from './unified-report.mjs';

// System browser integration. Check file://, filters and local hash matching with the network offline.
test(
  'offline matrix filters and opens only a matching original',
  { skip: !process.env.CINDY_REPORT_BROWSER },
  async (t) => {
    const { chromium } = await import('playwright-core');
    const dir = await mkdtemp(join(tmpdir(), 'cindy-report-browser-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const input = join(dir, 'source.json'),
      out = join(dir, 'result');
    await writeFile(
      input,
      JSON.stringify({
        schema: 'cindy-native-session-growth',
        engine: 'pi',
        passed: true,
        turns: [{ turn: 1, beforeBytes: 0, afterBytes: 19, deltaBytes: 19 }],
      }),
    );
    await main(['--baseline', input, '--out', out]);
    const browser = await chromium.launch({ executablePath: process.env.CINDY_REPORT_BROWSER });
    t.after(() => browser.close());
    for (const colorScheme of ['light', 'dark']) {
      const page = await browser.newPage({ colorScheme, offline: true });
      const errors = [],
        external = [];
      page.on('pageerror', (err) => errors.push(err.message));
      page.on('request', (req) => {
        if (/^https?:/.test(req.url())) external.push(req.url());
      });
      await page.goto(pathToFileURL(join(out, 'comparison.html')).href);
      assert.ok(await page.getByText('缺少原生压缩后重建的成对起止收据').isVisible());
      await page.locator('#platform').selectOption('unknown');
      assert.equal(await page.locator('tbody tr:visible').count(), 2);
      assert.ok(await page.getByText('缺少原生压缩后重建的成对起止收据').isHidden());
      assert.ok(await page.getByText(/重点场景缺数据：/).isVisible());
      await page.locator('#platform').selectOption('');
      assert.ok(await page.getByText('缺少原生压缩后重建的成对起止收据').isVisible());
      await page.locator('#engine').selectOption('pi');
      assert.equal(await page.locator('tbody tr:visible').count(), 2);
      assert.equal(
        await page.evaluate(
          (s) => matchMedia('(prefers-color-scheme: ' + s + ')').matches,
          colorScheme,
        ),
        true,
      );
      await page.locator('#sources').setInputFiles(input);
      await page.getByText('已匹配 1 份原件').waitFor({ state: 'attached' });
      assert.equal(await page.locator('a[data-sha][href^="blob:"]').count(), 2);
      assert.deepEqual(errors, []);
      assert.deepEqual(external, []);
      await page.close();
    }
  },
);

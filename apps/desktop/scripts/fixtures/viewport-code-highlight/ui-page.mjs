import assert from 'node:assert/strict';

export default {
  name: 'viewport-code-highlight',
  entry: './fixture.tsx',
  viewport: { width: 920, height: 560 },
  real: 'MarkdownRenderer, rehypeHighlightShared, viewportCodeHighlight (CSS.highlights), markdownGuard, FindInPageBar and CodeBlockPre copy',
  notCovered: 'Full desktop window shell, OS clipboard readback, streaming IPC and mobile rendering. Clipboard writes are captured at navigator.clipboard.',
  cases: {
    default: {
      about: 'Large 100 KB TS code block uses CSS.highlights viewport windowing, coexists with FindInPageBar, and copies verbatim',
      data: { mode: 'large-code' },
    },
    'oversized-list': {
      about: 'Reply with >10,000 list items and mixed line endings degrades to chunked plain text without building list DOM',
      data: { mode: 'oversized-list' },
    },
  },
  async check(page, ui) {
    if (ui.case === 'oversized-list') {
      const fallback = page.locator('[data-markdown-plain-fallback="true"]');
      await fallback.waitFor();
      const metrics = await page.evaluate(() => {
        const root = document.querySelector('[data-markdown-plain-fallback="true"]');
        return {
          liCount: document.querySelectorAll('li').length,
          chunkCount: root ? root.querySelectorAll(':scope > div').length : 0,
          firstLines: root?.firstElementChild?.textContent?.split('\n').length,
          secondChunk: root?.children[1]?.textContent?.slice(0, 60) ?? '',
          firstText: root?.firstElementChild?.textContent?.slice(0, 60) ?? '',
        };
      });
      assert.equal(metrics.liCount, 0);
      assert.equal(metrics.chunkCount, Math.ceil(10_050 / 200));
      assert.ok(metrics.firstText.includes('sample_item_1'));
      assert.equal(metrics.firstLines, 200);
      assert.ok(metrics.secondChunk.startsWith('- sample_item_201:'));
      return;
    }

    const code = page.locator('pre code[data-viewport-highlight="ts"]');
    await code.waitFor();

    const initial = await page.evaluate(() => {
      const el = document.querySelector('pre code[data-viewport-highlight="ts"]');
      const styleEl = document.head.querySelector('style[data-cindy-code-highlights="true"]');
      const kw = CSS.highlights.get('cindy-code-keyword');
      const kwRanges = kw ? [...kw] : [];
      return {
        spanCount: el ? el.querySelectorAll('span').length : -1,
        childNodes: el ? el.childNodes.length : -1,
        textLength: el?.textContent?.length ?? 0,
        kwPriority: kw?.priority ?? null,
        kwSize: kw?.size ?? 0,
        maxEndOffset: kwRanges.reduce((m, r) => Math.max(m, r.endOffset), 0),
        styleText: styleEl?.textContent ?? '',
        isDark: document.documentElement.classList.contains('dark'),
      };
    });

    assert.equal(initial.spanCount, 0, 'Large code block must render 0 syntax span nodes');
    assert.equal(initial.childNodes, 1, 'Large code block must keep a single text node');
    assert.ok(initial.textLength > 100_000, 'Fixture code should exceed 100 KB');
    assert.equal(initial.kwPriority, -1, 'Syntax highlight priority must sit below find-in-page');
    assert.ok(initial.kwSize > 0, 'Visible viewport lines must register CSS.highlights ranges');
    assert.ok(
      initial.maxEndOffset < initial.textLength * 0.5,
      `Expected windowed highlighting, got maxEndOffset=${initial.maxEndOffset}/${initial.textLength}`,
    );
    const expectedColor = initial.isDark ? 'rgb(255, 123, 114)' : 'rgb(215, 58, 73)';
    assert.ok(
      initial.styleText.includes(`::highlight(cindy-code-keyword) { color: ${expectedColor}; }`),
      `Expected theme keyword color ${expectedColor} in highlight stylesheet`,
    );

    await page.evaluate(() => {
      const scroller = document.querySelector('[data-testid="viewport-code-scroller"]');
      scroller.scrollTop = Math.floor(scroller.scrollHeight * 0.5);
    });
    await page.waitForFunction(() => {
      const el = document.querySelector('pre code[data-viewport-highlight="ts"]');
      const kw = CSS.highlights.get('cindy-code-keyword');
      if (!el || !kw || kw.size === 0) return false;
      const first = [...kw][0];
      return first.startOffset > (el.textContent?.length ?? 0) * 0.25;
    });

    const findKey = ui.platform === 'darwin' ? 'Meta+f' : 'Control+f';
    await page.keyboard.press(findKey);
    const searchbox = page.getByRole('searchbox');
    await searchbox.waitFor();
    await searchbox.fill('computeOrderTotal_450');
    await page.getByText('1/1', { exact: true }).waitFor();

    const coexist = await page.evaluate(() => {
      const match = CSS.highlights.get('cindy-find-in-page-match');
      const active = CSS.highlights.get('cindy-find-in-page-active');
      const kw = CSS.highlights.get('cindy-code-keyword');
      return {
        matchSize: match?.size ?? 0,
        activeSize: active?.size ?? 0,
        kwSize: kw?.size ?? 0,
        kwPriority: kw?.priority ?? null,
        matchPriority: match?.priority ?? null,
        activePriority: active?.priority ?? null,
      };
    });
    assert.equal(coexist.matchSize, 1);
    assert.equal(coexist.activeSize, 1);
    assert.ok(coexist.kwSize > 0);
    assert.ok(coexist.kwPriority < coexist.matchPriority && coexist.matchPriority < coexist.activePriority);

    await ui.capture('scrolled-with-find');

    await page.keyboard.press('Escape');
    await searchbox.waitFor({ state: 'detached' });

    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async (text) => {
            document.documentElement.dataset.copiedLength = String(text.length);
          },
        },
      });
    });
    const copyBtn = page.getByRole('button', {
      name: await ui.t('chat.markdownRenderer.copyCode'),
      exact: true,
    });
    await copyBtn.click();
    await page
      .getByRole('button', { name: await ui.t('chat.markdownRenderer.codeCopied'), exact: true })
      .waitFor();
    const copiedLength = await page.evaluate(() => Number(document.documentElement.dataset.copiedLength ?? 0));
    assert.equal(copiedLength, initial.textLength);
  },
};

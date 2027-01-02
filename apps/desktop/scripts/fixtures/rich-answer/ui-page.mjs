import assert from 'node:assert/strict';
export default {
  name: 'rich-answer',
  entry: './rich-answer-fixture.tsx',
  viewport: { width: 560, height: 480 },
  real: 'RichAnswer controls, AssistantMessage list fallback, message preview, explicit click, submitted state and theme tokens',
  notCovered: 'Real host sending, queue delivery and model continuation; covered separately in isolated Desktop.',
  stubs: {
    'src/renderer/contexts/AuthContext': {
      partial: 'export const useAuth = () => ({ user: { id: "rich-fixture" } }); export const useOptionalAuthUser = () => null; export const useOptionalDataOwnerGeneration = () => 0;',
    },
  },
  cases: {
    recovery: { about: 'Recover rejected source without losing adjacent text', viewport: { width: 360, height: 620 } },
    'at-list-limit': { about: 'AssistantMessage renders the list at the limit and an explicit send button' },
    'oversized-answer': { about: 'AssistantMessage keeps the same send button after a guarded list' },
    range: { about: 'The track stays in place when a drag changes the digit count' },
    default: { about: 'Edit values and explicitly submit the displayed message' },
    narrow: { about: 'Controls and submitted message at 320px', viewport: { width: 320, height: 520 } },
    'long-options': { about: 'Long choices wrap as a unit and shorter choices share the remaining row', viewport: { width: 720, height: 180 } },
    'long-options-narrow': { about: 'Stacked options keep long labels visible at 320px', viewport: { width: 320, height: 360 } },
    'long-options-preview': { about: 'Descriptive choices get a row each; expanding the preview never selects a choice', viewport: { width: 720, height: 440 } },
    'weighted-options': { about: 'A partial second row starts below both previews in a weighted grid', viewport: { width: 720, height: 520 } },
    'weighted-options-expandable': { about: 'An expandable choice keeps its place in a multi-row weighted grid', viewport: { width: 720, height: 520 } },
    readonly: { about: 'Read-only history cannot send a message' },
    'argument-limit': { about: '#13479: a send expression with 33 entries keeps selection editable and explains the limit at 320px', viewport: { width: 320, height: 520 } },
    'invalid-image': { about: '#9158: invalid image references offer explicit redelivery rather than reloading the placeholder' },
    'invalid-image-narrow': { about: 'Invalid image recovery wraps at 320px', viewport: { width: 320, height: 520 } },
    'invalid-image-readonly': { about: 'Read-only invalid images cannot submit recovery messages' },
    'side-by-side-options': { about: 'Long choices reflow across rows while action buttons keep their labels inside', viewport: { width: 780, height: 540 } },
    'side-by-side-options-fixed': { about: 'Explicitly weighted columns align buttons with different label and preview heights', viewport: { width: 780, height: 540 } },
    'side-by-side-options-narrow': { about: 'Long option and link button labels wrap inside 320px without horizontal overflow', viewport: { width: 320, height: 760 } },
  },
  async check(page, ui) {
    if (ui.case === 'recovery') {
      await page.locator('.rich-answer summary').click();
      const source = page.locator('.rich-answer pre');
      await source.waitFor();
      assert.match(await source.textContent(), /Missing paragraph/);
      assert.equal(await page.locator('.rich-answer').evaluate(el => el.scrollWidth <= el.clientWidth), true);
      return;
    }
    if (ui.case === 'oversized-answer' || ui.case === 'at-list-limit') {
      const degraded = ui.case === 'oversized-answer';
      const button = page.getByRole('button', { name: '查看汇总' });
      const sent = page.getByTestId('sent-messages').locator('p');
      assert.equal(await page.locator('li').count(), degraded ? 0 : 10_000);
      assert.equal(await page.locator('[data-markdown-plain-fallback] > div').count(), degraded ? 51 : 0);
      assert.doesNotMatch(await page.locator('main').textContent(), /cindy-ui|"op"/);
      assert.equal(await sent.count(), 0);
      await button.scrollIntoViewIfNeeded();
      await ui.capture('before-click');
      await button.click();
      await sent.waitFor();
      assert.deepEqual(await sent.allTextContents(), ['请汇总检查结果。']);
      return;
    }
    if (ui.case === 'range') {
      const thumb = page.getByRole('slider', { name: '进度' });
      const track = page.locator('.cindy-slider-track');
      const output = page.locator('output');
      assert.equal(await output.textContent(), '9%');
      const start = await thumb.boundingBox();
      const before = await track.boundingBox();
      const center = start.y + start.height / 2;
      await page.mouse.move(start.x + start.width / 2, center);
      await page.mouse.down();
      try {
        await page.mouse.move(before.x + before.width, center, { steps: 5 });
        assert.equal(await output.textContent(), '100%');
        assert.deepEqual(await track.boundingBox(), before);
      } finally {
        await page.mouse.up();
      }
      return;
    }
    if (ui.case.startsWith('weighted-options')) {
      const grid = page.locator('[data-rich-node="options"]');
      const checkRows = async () => {
        const { cells, gap } = await grid.evaluate(el => ({
          gap: parseFloat(getComputedStyle(el).rowGap),
          cells: [...el.children].map(cell => ({
            button: cell.querySelector('.rich-answer-button').getBoundingClientRect().toJSON(),
            preview: cell.querySelector('.rich-answer-send-preview').getBoundingClientRect().toJSON(),
            alert: cell.querySelector('[role="alert"]')?.getBoundingClientRect().toJSON(),
          })),
        }));
        assert.equal(cells.length, 3);
        const [first, second, last] = cells;
        assert.equal(first.button.top, second.button.top);
        assert.equal(first.button.bottom, second.button.bottom);
        assert.ok(second.button.left >= first.button.right);
        assert.equal(last.button.left, first.button.left);
        if (second.alert) assert.ok(second.alert.top >= second.preview.bottom);
        const expectedTop = Math.max(first.preview.bottom, second.alert?.bottom ?? second.preview.bottom) + gap;
        assert.ok(Math.abs(last.button.top - expectedTop) <= 1, `Last choice starts at ${last.button.top}, expected ${expectedTop}`);
      };
      await checkRows();
      await grid.getByRole('button', { name: await ui.t('richAnswer.showMore') }).first().click();
      await checkRows();
      await grid.locator('.rich-answer-button').nth(1).click();
      await grid.getByRole('alert').waitFor();
      await checkRows();
      return;
    }
    if (ui.case.startsWith('long-options')) {
      const options = page.locator('[data-rich-node="options"]');
      const buttons = options.locator('.rich-answer-send > button');
      const labels = await buttons.evaluateAll(elements => elements.map(button => {
        const box = button.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(button.querySelector('.rich-answer-choice-label') ?? button);
        const lines = [...range.getClientRects()].filter(line => line.width > 0);
        return {
          top: box.top,
          lines: new Set(lines.map(line => line.top)).size,
          fits: lines.every(line => line.left >= box.left && line.right <= box.right && line.top >= box.top && line.bottom <= box.bottom),
        };
      }));
      assert.deepEqual(labels.map(label => label.fits), [true, true, true], 'Every label fits inside its own button');
      if (ui.case === 'long-options') {
        assert.deepEqual(labels.map(label => label.lines), [1, 1, 1]);
        assert.ok(labels[0].top < labels[1].top && labels[1].top === labels[2].top);
      } else {
        assert.ok(labels[0].top < labels[1].top && labels[1].top < labels[2].top);
        if (ui.case === 'long-options-narrow') {
          assert.deepEqual(labels.map(label => label.lines > 1), [true, true, false]);
        } else {
          await options.getByRole('button', { name: await ui.t('richAnswer.showMore') }).click();
          assert.equal(await page.getByTestId('sent-messages').innerText(), '');
          const expected = await options.locator('.rich-answer-caption').first().innerText();
          const selected = buttons.first();
          const title = await selected.locator('.rich-answer-choice-label').innerText();
          await selected.click();
          assert.equal(await page.getByTestId('sent-messages').textContent(), expected);
          assert.equal(await selected.isDisabled(), true);
          assert.equal(await selected.locator('.rich-answer-choice-label').innerText(), title);
        }
      }
      return;
    }
    if (ui.case.startsWith('side-by-side-options')) {
      await ui.capture('options');
      const metrics = await page.evaluate(() => {
        const root = document.querySelector('[data-rich-answer]');
        const rootRect = root.getBoundingClientRect();
        const buttons = [...root.querySelectorAll('.cindy-button')].map((el) => {
          const rect = el.getBoundingClientRect();
          const range = document.createRange();
          range.selectNodeContents(el);
          const contentRect = range.getBoundingClientRect();
          return {
            text: el.textContent?.trim() ?? '',
            inGrid: Boolean(el.closest('[data-rich-node="options"]')),
            left: rect.left,
            right: rect.right,
            top: rect.top,
            bottom: rect.bottom,
            width: rect.width,
            height: rect.height,
            scrollWidth: el.scrollWidth,
            clientWidth: el.clientWidth,
            contentLeft: contentRect.left,
            contentRight: contentRect.right,
          };
        });
        return {
          rootLeft: rootRect.left,
          rootRight: rootRect.right,
          docScrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
          buttons,
        };
      });
      assert.equal(metrics.buttons.length, 5);
      assert.ok(metrics.docScrollWidth <= metrics.innerWidth + 1, `Horizontal page overflow: ${metrics.docScrollWidth} > ${metrics.innerWidth}`);
      for (const btn of metrics.buttons) {
        assert.ok(btn.scrollWidth <= btn.clientWidth + 1, `Button scrollWidth overflow for "${btn.text}": ${btn.scrollWidth} > ${btn.clientWidth}`);
        assert.ok(btn.contentLeft >= btn.left - 1 && btn.contentRight <= btn.right + 1, `Button text spills past pill bounds for "${btn.text}": [${btn.contentLeft}, ${btn.contentRight}] vs [${btn.left}, ${btn.right}]`);
        assert.ok(btn.left >= metrics.rootLeft - 1 && btn.right <= metrics.rootRight + 1, `Button exceeds answer bounds for "${btn.text}"`);
      }
      const gridButtons = metrics.buttons.filter((btn) => btn.inGrid);
      assert.equal(gridButtons.length, 3);
      if (ui.case === 'side-by-side-options') {
        assert.ok(gridButtons[2].top >= gridButtons[0].bottom, 'Long choices should flow onto another row');
        for (const [index, button] of gridButtons.entries()) {
          for (const previous of gridButtons.slice(0, index)) {
            assert.ok(button.top >= previous.bottom || button.left >= previous.right, 'Choices must not overlap');
          }
        }
      }
      if (ui.case === 'side-by-side-options-fixed') {
        assert.ok(gridButtons[0].right <= gridButtons[1].left + 1, `Column 1 overlaps column 2: ${gridButtons[0].right} > ${gridButtons[1].left}`);
        assert.ok(gridButtons[1].right <= gridButtons[2].left + 1, `Column 2 overlaps column 3: ${gridButtons[1].right} > ${gridButtons[2].left}`);
        assert.ok(Math.abs(gridButtons[0].bottom - gridButtons[1].bottom) <= 2 && Math.abs(gridButtons[1].bottom - gridButtons[2].bottom) <= 2, 'Side-by-side send buttons should stay bottom-aligned');
        assert.ok(gridButtons.every((btn) => btn.height > 36), `Expected wrapped multi-line option buttons, got heights ${gridButtons.map((b) => b.height).join(', ')}`);
      }
      const third = page.getByRole('button', { name: /前半段清晰留白/ });
      await third.click();
      await third.getByText(await ui.t('richAnswer.sent'), { exact: true }).waitFor({ state: 'attached' });
      assert.equal(await third.isDisabled(), true);
      assert.equal(await page.getByTestId('sent-messages').innerText(), '按「前半段清晰留白 + 列表区紧凑高密度」的折中方案重排首页，改完截前后对比图给我看');
      return;
    }
    if (ui.case.startsWith('invalid-image')) {
      assert.equal(await page.getByRole('status').innerText(), await ui.t('richAnswer.invalidImageReference'));
      const button = page.getByRole('button', { name: await ui.t('richAnswer.requestImageAgain'), exact: true });
      assert.equal(await page.getByTestId('sent-messages').innerText(), '');
      assert.equal(await page.locator('img').count(), 0);
      if (ui.case.endsWith('readonly')) { assert.equal(await button.isDisabled(), true); return; }
      const message = await ui.t('richAnswer.requestImageAgainMessage', { name: JSON.stringify('图片对比'), source: JSON.stringify('cindy-media://__SCALE__') });
      assert.equal(await page.getByText(message, { exact: true }).count(), 1);
      await ui.capture('invalid-image');
      await button.click();
      await page.getByRole('button', { name: await ui.t('richAnswer.sent'), exact: true }).waitFor();
      assert.equal(await page.getByTestId('sent-messages').innerText(), message);
      await ui.capture('requested');
      return;
    }
    const button = page.getByRole('button', { name: '请帮我安排' });
    if (ui.case === 'argument-limit') {
      const destination = page.getByLabel('目的地');
      await destination.selectOption('博物馆');
      assert.equal(await destination.inputValue(), '博物馆');
      assert.equal(await button.isDisabled(), true);
      assert.equal(await page.getByTestId('sent-messages').innerText(), '');
      const explanation = page.getByRole('status');
      assert.equal(await explanation.count(), 1);
      assert.equal(await explanation.textContent(), await ui.t('richAnswer.sendTooManyArguments', { limit: 32 }));
      return;
    }
    if (await button.isDisabled()) { assert.equal(await page.getByTestId('sent-messages').innerText(), ''); return; }
    await page.getByLabel('目的地').selectOption('博物馆');
    assert.equal(await page.getByTestId('sent-messages').innerText(), '');
    await ui.capture('edited');
    await button.click();
    await page.getByRole('button', { name: await ui.t('richAnswer.sent'), exact: true }).waitFor();
    assert.equal(await page.getByTestId('sent-messages').innerText(), '请安排周末去博物馆。慢慢逛，不赶时间');
    await ui.capture('submitted');
  },
};

import assert from 'node:assert/strict';
export default {
  name: 'rich-answer',
  entry: './rich-answer-fixture.tsx',
  viewport: { width: 560, height: 480 },
  real: 'RichAnswer controls, message preview, explicit click, submitted state and theme tokens',
  notCovered: 'Real host sending, queue delivery and model continuation; covered separately in isolated Desktop.',
  stubs: {
    'src/renderer/contexts/AuthContext': 'export const useAuth = () => ({ user: { id: "rich-fixture" } }); export const useOptionalAuthUser = () => null; export const useOptionalDataOwnerGeneration = () => 0;',
  },
  cases: {
    default: { about: 'Edit values and explicitly submit the displayed message' },
    narrow: { about: 'Controls and submitted message at 320px', viewport: { width: 320, height: 520 } },
    readonly: { about: 'Read-only history cannot send a message' },
    'argument-limit': { about: '#13479: a send expression with 33 entries keeps selection editable and explains the limit at 320px', viewport: { width: 320, height: 520 } },
    'invalid-image': { about: '#9158: invalid image references offer explicit redelivery rather than reloading the placeholder' },
    'invalid-image-narrow': { about: 'Invalid image recovery wraps at 320px', viewport: { width: 320, height: 520 } },
    'invalid-image-readonly': { about: 'Read-only invalid images cannot submit recovery messages' },
    'side-by-side-options': { about: 'Long option button labels in a 3-column grid and action row wrap inside their pills without overflowing neighbors', viewport: { width: 780, height: 540 } },
    'side-by-side-options-narrow': { about: 'Long option and link button labels wrap inside 320px without horizontal overflow', viewport: { width: 320, height: 760 } },
  },
  async check(page, ui) {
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
        assert.ok(gridButtons[0].right <= gridButtons[1].left + 1, `Column 1 overlaps column 2: ${gridButtons[0].right} > ${gridButtons[1].left}`);
        assert.ok(gridButtons[1].right <= gridButtons[2].left + 1, `Column 2 overlaps column 3: ${gridButtons[1].right} > ${gridButtons[2].left}`);
        assert.ok(Math.abs(gridButtons[0].bottom - gridButtons[1].bottom) <= 2 && Math.abs(gridButtons[1].bottom - gridButtons[2].bottom) <= 2, 'Side-by-side send buttons should stay bottom-aligned');
        assert.ok(gridButtons.every((btn) => btn.height > 36), `Expected wrapped multi-line option buttons, got heights ${gridButtons.map((b) => b.height).join(', ')}`);
      }
      const third = page.getByRole('button', { name: /前半段清晰留白/ });
      await third.click();
      await page.getByRole('button', { name: await ui.t('richAnswer.sent'), exact: true }).waitFor();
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

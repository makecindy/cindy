import assert from 'node:assert/strict';
export default {
  name: 'composer-add-menu', entry: './fixture.tsx', viewport: { width: 720, height: 1000 },
  real: 'ExtraDirsButton, MorphPopover, AtMentionPanel, SketchDialog',
  notCovered: 'Live plugin discovery and file selection; entries are scenario data',
  cases: {
    default: { about: '#9573 regression: omitted height cap with a long list on a tall window' },
    'new-task': { about: '240px cap with task directory and project settings at the bottom' },
    short: { about: 'Viewport still limits the default cap', viewport: { width: 720, height: 360 } },
    actions: { about: 'Screenshot entry right after adding files at the top of the menu' },
    shapes: { about: 'Create a rectangle, diamond and circle and attach the annotated diagram', viewport: { width: 1040, height: 800 } },
    sketch: { about: 'Draw, erase, undo, add text and attach the PNG', viewport: { width: 1040, height: 800 } },
    plugins: { about: 'Filtered and ordered plugins, bots retained with unified 36px rows', viewport: { width: 520, height: 560 } },
  },
  async check(page, ui) {
    const panel = page.getByRole('group', { name: await ui.t('extraDirs.menuAria') });
    await panel.waitFor();
    const height = (await panel.boundingBox()).height;
    assert.ok(height <= (ui.case === 'new-task' ? 240 : 400) + 1, `Menu height: ${height}`);
    const scroller = page.locator('[data-composer-suggestion-panel] > div');
    if (ui.case === 'plugins') {
      assert.equal(await scroller.getByText('Antigravity').count(), 0);
      assert.equal(await scroller.getByText('剪映与 CapCut').count(), 0);
      assert.ok(await scroller.getByText('小文助手').isVisible());
      const actionHeight = (await scroller.getByRole('button').nth(0).boundingBox()).height;
      const botHeight = (await scroller.getByRole('button', { name: /小文助手/ }).boundingBox()).height;
      assert.equal(actionHeight, 36);
      assert.equal(botHeight, 36);
      await ui.capture('top');
      await scroller.hover();
      await page.mouse.wheel(0, 1200);
      await page.waitForFunction(() => document.querySelector('[data-composer-suggestion-panel] > div').scrollTop > 0);
      const pluginHeight = (await scroller.getByRole('button', { name: /GitHub/ }).boundingBox()).height;
      assert.equal(pluginHeight, 36);
      await ui.capture('plugins');
      return;
    }
    if (ui.case === 'sketch' || ui.case === 'shapes') {
      await scroller.getByRole('button', { name: await ui.t('sketch.title') }).click();
      const dialog = page.getByRole('dialog');
      const button = async key => dialog.getByRole('button', { name: await ui.t(key), exact: true });
      const attach = await button('regionScreenshot.ai.attach');
      assert.ok(await attach.isDisabled());
      const canvas = dialog.locator('canvas');
      const box = await canvas.boundingBox();
      const move = (x, y) => page.mouse.move(box.x + box.width * x, box.y + box.height * y, { steps: 5 });
      async function stroke(points) {
        await move(...points[0]);
        await page.mouse.down();
        for (const point of points.slice(1)) await move(...point);
        await page.mouse.up();
      }
      if (ui.case === 'shapes') {
        const select = async key => (await button(key)).click();
        const png = () => canvas.evaluate(el => el.toDataURL());
        const hasInk = (x, y) => canvas.evaluate((el, [px, py]) => {
          const data = el.getContext('2d').getImageData(px - 3, py - 3, 7, 7).data;
          return data.some(value => value < 220);
        }, [x, y]);
        await select('regionScreenshot.tools.rect');
        await select('regionScreenshot.colors.blue');
        await dialog.getByRole('slider').press('ArrowRight');
        assert.ok(!await hasInk(112, 500), 'Canvas starts opaque white');
        const blank = await png();
        await stroke([[0.12, 0.45]]);
        assert.ok(await attach.isDisabled());
        await move(0.07, 0.4);
        await page.mouse.down();
        await move(0.25, 0.6);
        assert.ok(await hasInk(112, 500), 'Live preview');
        await page.keyboard.press('Escape');
        await page.mouse.up();
        assert.ok(await png() === blank);
        assert.ok(await attach.isDisabled());
        await stroke([[0.07, 0.4], [0.25, 0.6]]);
        assert.ok(await hasInk(256, 400));
        assert.ok(!await hasInk(256, 500));
        await select('sketch.diamond');
        assert.equal(await dialog.getByRole('slider').getAttribute('aria-valuenow'), '7');
        await dialog.getByLabel(await ui.t('settings.streamFade.colorPicker.hex')).fill('#7042C1');
        await stroke([[0.625, 0.7], [0.375, 0.3]]);
        assert.ok(await hasInk(800, 300));
        assert.ok(await hasInk(700, 400));
        assert.ok(!await hasInk(600, 300));
        const two = await png();
        await select('sketch.circle');
        await select('regionScreenshot.colors.green');
        await stroke([[0.75, 0.36], [0.925, 0.55]]);
        assert.ok(await hasInk(1340, 360));
        assert.ok(await hasInk(1340, 640));
        assert.ok(await hasInk(1200, 500));
        assert.ok(!await hasInk(1200, 360));
        const three = await png();
        await select('regionScreenshot.undo');
        assert.ok(await png() === two);
        await select('regionScreenshot.redo');
        assert.ok(await png() === three);
        await select('regionScreenshot.tools.pen');
        await select('regionScreenshot.colors.black');
        for (const [start, end] of [[0.27, 0.35], [0.65, 0.73]]) {
          await stroke([[start, 0.5], [end, 0.5]]);
          await stroke([[end - 0.018, 0.475], [end, 0.5], [end - 0.018, 0.525]]);
        }
        await select('regionScreenshot.tools.text');
        for (const [x, text] of [[0.135, '输入'], [0.475, '判断'], [0.8125, '完成']]) {
          await page.mouse.click(box.x + box.width * x, box.y + box.height * 0.5);
          const input = dialog.getByRole('textbox', { name: await ui.t('regionScreenshot.tools.text'), exact: true });
          await input.fill(text);
          await input.press('Enter');
        }
        await select('sketch.diamond');
        await move(0.5, 0.8);
        await ui.capture('shapes');
        const diagram = await png();
        await attach.click();
        await dialog.waitFor({ state: 'hidden' });
        const image = page.getByRole('img', { name: await ui.t('sketch.title') });
        assert.ok(await image.getAttribute('src') === diagram);
        return;
      }
      const pixel = () => canvas.evaluate(el => [...el.getContext('2d').getImageData(800, 500, 1, 1).data]);
      await (await button('regionScreenshot.colors.blue')).click();
      await dialog.getByRole('slider').press('ArrowRight');
      assert.equal(await dialog.getByRole('slider').getAttribute('aria-valuenow'), '7');
      await stroke([[0.38, 0.5], [0.62, 0.5]]);
      const blue = await pixel();
      assert.ok(blue[2] > blue[0]);
      await (await button('sketch.eraser')).click();
      await stroke([[0.5, 0.4], [0.5, 0.6]]);
      assert.deepEqual(await pixel(), [255, 255, 255, 255]);
      await (await button('regionScreenshot.undo')).click();
      assert.deepEqual(await pixel(), blue);
      await (await button('regionScreenshot.redo')).click();
      assert.deepEqual(await pixel(), [255, 255, 255, 255]);
      await (await button('regionScreenshot.undo')).click();
      await (await button('regionScreenshot.tools.pen')).click();
      await stroke([[0.57, 0.45], [0.62, 0.5], [0.57, 0.55]]);
      const hex = dialog.getByLabel(await ui.t('settings.streamFade.colorPicker.hex'));
      await hex.fill('#7042C1');
      await hex.press('Enter');
      assert.equal(await dialog.locator('input[type=color]').inputValue(), '#7042c1');
      for (const x of [0.12, 0.66]) {
        await stroke([[x, 0.38], [x + 0.22, 0.38], [x + 0.22, 0.62], [x, 0.62], [x, 0.38]]);
      }
      await (await button('regionScreenshot.tools.text')).click();
      for (const [x, text] of [[0.2, '想法'], [0.74, '草图']]) {
        await move(x, 0.5);
        await page.mouse.click(box.x + box.width * x, box.y + box.height * 0.5);
        const input = dialog.getByRole('textbox', { name: await ui.t('regionScreenshot.tools.text'), exact: true });
        await input.fill(text);
        await input.press('Enter');
      }
      assert.ok(await canvas.evaluate(el => {
        const pixels = el.getContext('2d').getImageData(300, 465, 120, 70).data;
        return pixels.some((value, i) => i % 4 === 0 && value < 200);
      }), 'The first text label must appear inside the box');
      const beforeEdit = await canvas.evaluate(el => el.toDataURL());
      const textBox = dialog.getByRole('textbox', { name: await ui.t('regionScreenshot.tools.text'), exact: true });
      const clickLabel = async () => page.mouse.click(box.x + box.width * 0.21, box.y + box.height * 0.5);
      await clickLabel();
      assert.equal(await textBox.inputValue(), '想法');
      const frame = dialog.getByRole('group', { name: await ui.t('sketch.move') });
      assert.equal(await frame.locator('[data-handle]').count(), 8);
      async function drag(target, dx, dy) {
        const rect = await target.boundingBox();
        const x = rect.x + rect.width / 2;
        const y = rect.y + rect.height / 2;
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x + dx, y + dy, { steps: 3 });
        await page.mouse.up();
      }
      const original = await textBox.boundingBox();
      await drag(textBox, 24, -30);
      const moved = await textBox.boundingBox();
      assert.ok(Math.abs(moved.x - original.x - 24) < 2 && Math.abs(moved.y - original.y + 30) < 2);
      for (const direction of ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']) {
        const x = direction.includes('e') ? 1 : direction.includes('w') ? -1 : 0;
        const y = direction.includes('s') ? 1 : direction.includes('n') ? -1 : 0;
        const handle = frame.locator(`[data-handle="${direction}"]`);
        const start = await textBox.boundingBox();
        await drag(handle, x * 7, y * 5);
        const end = await textBox.boundingBox();
        assert.ok(x ? end.width > start.width : Math.abs(end.width - start.width) < 1, direction + ' width');
        assert.ok(y ? end.height > start.height : Math.abs(end.height - start.height) < 1, direction + ' height');
        assert.ok(Math.abs(end.x - start.x + (x < 0 ? end.width - start.width : 0)) < 1, direction + ' x anchor');
        assert.ok(Math.abs(end.y - start.y + (y < 0 ? end.height - start.height : 0)) < 1, direction + ' y anchor');
        if (x && y) assert.ok(Math.abs(end.width / start.width - end.height / start.height) < 0.03);
        await drag(handle, -x * 7, -y * 5);
      }
      await drag(frame.locator('[data-handle="se"]'), 8, 8);
      const resized = await textBox.boundingBox();
      assert.ok(resized.height > moved.height);
      await dialog.getByRole('slider').press('ArrowRight');
      assert.ok((await textBox.boundingBox()).height > resized.height);
      await textBox.dblclick();
      assert.ok(await textBox.evaluate(el => el.selectionStart === 0 && el.selectionEnd === el.value.length));
      await page.keyboard.insertText('构想');
      assert.equal(await textBox.inputValue(), '构想');
      await textBox.press('Enter');
      const afterEdit = await canvas.evaluate(el => el.toDataURL());
      assert.ok(afterEdit !== beforeEdit);
      await (await button('regionScreenshot.undo')).click();
      assert.ok(await canvas.evaluate(el => el.toDataURL()) === beforeEdit);
      await (await button('regionScreenshot.redo')).click();
      assert.ok(await canvas.evaluate(el => el.toDataURL()) === afterEdit);
      await (await button('regionScreenshot.undo')).click();
      await page.keyboard.press('Escape');
      const discard = page.getByRole('alertdialog');
      await discard.waitFor();
      await discard.getByRole('button', { name: await ui.t('commonUi.confirmDialog.cancel') }).click();
      await discard.waitFor({ state: 'hidden' });
      assert.deepEqual(await pixel(), blue);
      await ui.capture('sketch');
      const png = await canvas.evaluate(el => el.toDataURL());
      await clickLabel();
      assert.equal(await textBox.inputValue(), '想法');
      await page.mouse.move(box.x + 80, box.y + 50);
      await ui.capture('edit-text');
      await attach.click();
      await dialog.waitFor({ state: 'hidden' });
      const image = page.getByRole('img', { name: await ui.t('sketch.title') });
      const attached = await image.getAttribute('src');
      assert.ok(attached.startsWith('data:image/png;base64,'));
      assert.ok(attached === png, 'Attachment must match the sketch pixel for pixel');
      await ui.capture('attachment');
      return;
    }
    if (ui.case === 'actions') {
      const rows = scroller.getByRole('button');
      assert.equal(await rows.nth(0).textContent(), await ui.t('extraDirs.addFiles'));
      assert.equal(await rows.nth(1).textContent(), await ui.t('regionScreenshot.composerEntry'));
      assert.ok(await rows.nth(1).locator('svg').isVisible(), 'Screenshot row has an icon');
      assert.equal(await rows.nth(2).textContent(), await ui.t('sketch.title'));
      assert.ok(await rows.nth(2).locator('svg').isVisible());
      await ui.capture('actions');
      return;
    }
    const dimensions = await scroller.evaluate(el => ({ client: el.clientHeight, scroll: el.scrollHeight }));
    assert.ok(dimensions.scroll > dimensions.client, 'Long list must overflow internally');
    await scroller.hover();
    await page.mouse.wheel(0, 2000);
    await page.waitForFunction(() => document.querySelector('[data-composer-suggestion-panel] > div').scrollTop > 0);
    if (ui.case === 'new-task') {
      const rows = scroller.getByRole('button');
      assert.equal(await rows.last().textContent(), await ui.t('projectSettings.title'));
      assert.equal(await rows.nth(-2).textContent(), await ui.t('extraDirs.add'));
    }
    await ui.capture('scrolled');
    await page.locator('[data-composer-suggestion-search]').fill('notes-23');
    await page.waitForFunction(() => document.querySelector('[data-composer-suggestion-panel]').getBoundingClientRect().height < 200);
    assert.ok(await page.getByText('notes-23.md', { exact: true }).isVisible());
  },
};

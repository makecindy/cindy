import assert from 'node:assert/strict';

const imageBox = (page) => page.locator('[data-lightbox-layer] img').first().boundingBox();

async function pointer(page) {
  const box = await imageBox(page);
  const at = (x, y) => [box.x + box.width * x, box.y + box.height * y];
  return {
    async drag(from, to, { shift = false } = {}) {
      await page.mouse.move(...at(...from));
      await page.mouse.down();
      const [fx, fy] = at(...from);
      const [tx, ty] = at(...to);
      await page.mouse.move((fx + tx) / 2, (fy + ty) / 2, { steps: 4 });
      if (shift) await page.keyboard.down('Shift');
      await page.mouse.move(tx, ty, { steps: 4 });
      await page.mouse.up();
      if (shift) await page.keyboard.up('Shift');
    },
    async click(x, y) {
      await page.mouse.click(...at(x, y));
    },
    async double(x, y) {
      await page.mouse.dblclick(...at(x, y));
    },
    async move(x, y) {
      await page.mouse.move(...at(x, y), { steps: 3 });
    },
  };
}

async function openAnnotator(page, ui) {
  await page.locator('[data-composer] img').first().click();
  await page.locator('[data-lightbox-layer]').waitFor();
  await page.getByRole('button', { name: await ui.t('chat.media.annotate'), exact: true }).click();
  await page.getByRole('group', { name: await ui.t('chat.media.annotateTools') }).waitFor();
  await page.waitForTimeout(300);
}

const strokeCount = (page) =>
  page.locator('[data-lightbox-layer] [data-annotation-layer=stroke] > *').count();
const button = async (page, ui, key) =>
  page.getByRole('button', { name: await ui.t(key), exact: true });
const save = async (page, ui) => {
  await (await button(page, ui, 'chat.media.annotateSave')).click();
  await page.locator('[data-lightbox-layer]').waitFor({ state: 'detached' });
  await page.waitForFunction(() => document.querySelector('[data-sent-image]')?.naturalWidth > 0);
  const image = page.locator('[data-sent-image]');
  return {
    note: JSON.parse(await image.getAttribute('data-sent-note')),
    size: await image.evaluate((el) => ({ width: el.naturalWidth, height: el.naturalHeight })),
    marks: JSON.parse(await page.locator('[data-marks]').textContent()),
  };
};

async function drawEverything(page) {
  const mouse = await pointer(page);
  await page.keyboard.press('r');
  await mouse.drag([0.22, 0.155], [0.468, 0.31]);
  await page.keyboard.press('e');
  await page.keyboard.press('4');
  await page.keyboard.press('f');
  await mouse.drag([0.78, 0.55], [0.87, 0.62]);
  await page.keyboard.press('g');
  await page.keyboard.press('3');
  await mouse.click(0.02, 0.1);
  await mouse.click(0.17, 0.1);
  await mouse.click(0.17, 0.2);
  await mouse.click(0.1, 0.24);
  await mouse.click(0.02, 0.2);
  await page.keyboard.press('Enter');
  await page.keyboard.press('l');
  await page.keyboard.press('1');
  await mouse.drag([0.24, 0.47], [0.4, 0.475], { shift: true });
  await page.keyboard.press('a');
  await mouse.drag([0.66, 0.4], [0.81, 0.11]);
  await page.keyboard.press('n');
  await mouse.click(0.22, 0.155);
  await mouse.click(0.78, 0.545);
  await mouse.click(0.02, 0.1);
  await page.keyboard.press('t');
  await page.keyboard.press('2');
  await mouse.click(0.52, 0.42);
  await page.keyboard.type('这里要能一键导出，按钮再大一点');
  await page.keyboard.press('Control+Enter');
  await page.keyboard.press('p');
  await page.keyboard.press('1');
  await mouse.drag([0.61, 0.72], [0.7, 0.72]);
}

export default {
  name: 'image-annotation',
  entry: './preview.tsx',
  viewport: { width: 1280, height: 800 },
  real: 'ThumbnailStrip, ImageLightbox, AnnotationTools, AnnotationStyleBar, AnnotationLayer, AnnotationEditor, ConfirmDialog and the burned image produced by burnInAnnotations; shapes are drawn with real pointer and keyboard input',
  notCovered:
    'Native clipboard and save dialogs, sending to a real session, touch and pen input, Windows window controls; the screenshots being annotated are synthetic canvases',
  cases: {
    default: { about: 'The annotator as it opens from a composer thumbnail' },
    shapes: {
      about: 'Every tool drawn once, then saved to the composer and burned at full size',
      timeout: 60000,
    },
    edit: {
      about: 'Selecting, recoloring, resizing, moving, deleting, undo and redo of a single mark',
      timeout: 60000,
    },
    text: { about: 'Typing, wrapping and reopening a text label', timeout: 60000 },
    crop: { about: 'Sending only the annotated area, with an adjusted crop', timeout: 60000 },
    guard: { about: 'Closing with unsaved annotations asks first' },
    history: { about: 'Reviewing an annotated image and hiding its annotations' },
    'dark-image': { about: 'Every tool on a dark screenshot', timeout: 60000 },
    phone: { about: 'A tall phone screenshot with numbered steps and a crop', timeout: 60000 },
    narrow: {
      about: 'The annotator in the smallest supported window',
      viewport: { width: 640, height: 600 },
      timeout: 60000,
    },
  },
  async ready(page) {
    await page.waitForFunction(
      () => document.querySelector('[data-composer] img')?.naturalWidth > 0,
    );
    await page.waitForTimeout(300);
  },
  async check(page, ui) {
    if (ui.case === 'history')
      await page
        .locator('[data-lightbox-layer] [data-annotation-layer=stroke]')
        .first()
        .waitFor({ state: 'attached' });
    else await openAnnotator(page, ui);
    const mouse = await pointer(page);
    if (ui.case === 'default') {
      const box = await imageBox(page);
      assert(box.width > 700, `image keeps a useful size, got ${box.width}`);
      assert.equal(await (await button(page, ui, 'chat.media.annotateUndo')).isDisabled(), true);
      await page
        .getByRole('button', { name: await ui.t('regionScreenshot.tools.rect'), exact: true })
        .hover();
      await page.waitForTimeout(500);
      await ui.capture('tooltip');
      return;
    }
    if (ui.case === 'shapes' || ui.case === 'dark-image') {
      await drawEverything(page);
      await ui.capture('drawn');
      const sent = await save(page, ui);
      assert.deepEqual(sent.size, { width: 1920, height: 1200 });
      assert.deepEqual(
        sent.marks.map((mark) => mark.kind ?? 'pen'),
        ['rect', 'ellipse', 'polygon', 'line', 'arrow', 'step', 'step', 'step', 'text', 'pen'],
      );
      assert.deepEqual(
        sent.marks.filter((mark) => mark.step).map((mark) => mark.step),
        [1, 2, 3],
      );
      assert.equal(sent.marks[3].points[0].y, sent.marks[3].points[1].y);
      assert.equal(sent.note.crop, null);
      await ui.capture('burned', { locator: page.locator('[data-sent-image]') });
      await ui.capture('composer', { locator: page.locator('[data-composer]') });
      return;
    }
    if (ui.case === 'edit') {
      await page.keyboard.press('r');
      await mouse.drag([0.22, 0.155], [0.468, 0.31]);
      await page.keyboard.press('a');
      await mouse.drag([0.66, 0.4], [0.81, 0.11]);
      await page.keyboard.press('v');
      await mouse.click(0.22, 0.25);
      await page.locator('[data-annotation-selection=rect]').waitFor();
      await ui.capture('selected');
      await page.keyboard.press('4');
      await page.keyboard.press(']');
      await mouse.drag([0.468, 0.31], [0.6, 0.45]);
      await mouse.drag([0.22, 0.25], [0.3, 0.3]);
      await ui.capture('restyled');
      const before = await strokeCount(page);
      await page.keyboard.press('Delete');
      assert((await strokeCount(page)) < before);
      await page.keyboard.press('Control+z');
      assert.equal(await strokeCount(page), before);
      await page.keyboard.press('Control+y');
      assert((await strokeCount(page)) < before);
      await page.keyboard.press('Control+z');
      await (await button(page, ui, 'chat.media.annotateHide')).click();
      assert.equal(await strokeCount(page), 0);
      await ui.capture('hidden');
      await (await button(page, ui, 'chat.media.annotateShow')).click();
      assert.equal(await strokeCount(page), before);
      await page.keyboard.press('Control+c');
      await page.waitForFunction(() => Number(document.body.dataset.copiedBytes) > 0);
      await (await button(page, ui, 'chat.media.annotateClear')).click();
      assert.equal(await strokeCount(page), 0);
      await page.keyboard.press('Control+z');
      assert.equal(await strokeCount(page), before);
      return;
    }
    if (ui.case === 'text') {
      await page.keyboard.press('t');
      await mouse.click(0.3, 0.45);
      await ui.capture('empty');
      await page.keyboard.type('金额合计要和右上角一致');
      await ui.capture('typing');
      await page.keyboard.press('Control+Enter');
      await mouse.click(0.86, 0.7);
      await page.keyboard.type('这一段说明很长，到图片边缘会自动换行，不会被裁掉');
      await ui.capture('wrapped');
      await page.keyboard.press('Control+Enter');
      await page.keyboard.press('v');
      await mouse.click(0.32, 0.465);
      await page.locator('[data-annotation-selection=text]').waitFor();
      await ui.capture('selected');
      await mouse.double(0.32, 0.465);
      await page.getByRole('textbox').waitFor();
      await page.keyboard.type('！');
      await ui.capture('reopened');
      const sent = await save(page, ui);
      assert.equal(sent.marks[0].text, '金额合计要和右上角一致！');
      assert.equal(sent.marks.length, 2);
      await ui.capture('burned', { locator: page.locator('[data-sent-image]') });
      return;
    }
    if (ui.case === 'crop') {
      await page.keyboard.press('r');
      await mouse.drag([0.78, 0.55], [0.87, 0.62]);
      await page.keyboard.press('n');
      await mouse.click(0.78, 0.55);
      await (await button(page, ui, 'chat.media.annotateCrop')).click();
      await page.locator('[data-annotation-selection=crop]').waitFor();
      await ui.capture('fitted');
      const handle = async (id) => {
        const box = await page
          .locator(`[data-annotation-selection=crop] [data-annotation-handle=${id}]`)
          .boundingBox();
        return [box.x + box.width / 2, box.y + box.height / 2];
      };
      const [x, y] = await handle('nw');
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x - 180, y - 60, { steps: 6 });
      await page.mouse.up();
      await ui.capture('adjusted');
      const sent = await save(page, ui);
      assert(sent.size.width < 1920 && sent.size.height < 1200);
      assert(sent.note.crop);
      assert.deepEqual(
        sent.note.regions.map((region) => region.labels),
        [['1']],
      );
      await ui.capture('burned', { locator: page.locator('[data-sent-image]') });
      await ui.capture('composer', { locator: page.locator('[data-composer]') });
      return;
    }
    if (ui.case === 'guard') {
      await mouse.drag([0.3, 0.3], [0.5, 0.5]);
      await page
        .getByRole('button', { name: await ui.t('chat.lightbox.close'), exact: true })
        .click();
      await page.getByText(await ui.t('chat.media.annotateDiscardConfirmTitle')).waitFor();
      await ui.capture('asked');
      await page
        .getByRole('button', {
          name: await ui.t('chat.media.annotateDiscardConfirmCancel'),
          exact: true,
        })
        .click();
      await page
        .getByText(await ui.t('chat.media.annotateDiscardConfirmTitle'))
        .waitFor({ state: 'detached' });
      assert((await strokeCount(page)) > 0);
      return;
    }
    if (ui.case === 'history') {
      const shown = await strokeCount(page);
      assert(shown > 0);
      await (await button(page, ui, 'chat.media.annotateHide')).click();
      assert.equal(await strokeCount(page), 0);
      await ui.capture('original');
      await (await button(page, ui, 'chat.media.annotateShow')).click();
      assert.equal(await strokeCount(page), shown);
      return;
    }
    if (ui.case === 'phone' || ui.case === 'narrow') {
      const [left, right] = ui.case === 'phone' ? [0.06, 0.94] : [0.22, 0.6];
      await page.keyboard.press('r');
      await mouse.drag([left, 0.32], [right, 0.4]);
      await page.keyboard.press('n');
      await mouse.click(left, 0.32);
      await mouse.click(left, 0.49);
      await page.keyboard.press('t');
      await mouse.click(left + 0.1, 0.45);
      await page.keyboard.type('先核对这一项');
      await page.keyboard.press('Control+Enter');
      await ui.capture('drawn');
      await (await button(page, ui, 'chat.media.annotateCrop')).click();
      await ui.capture('crop');
      const rows = await page.evaluate(
        () =>
          new Set(
            [...document.querySelectorAll('footer button')].map((button) => {
              const { top, height } = button.getBoundingClientRect();
              return Math.round((top + height / 2) / 8);
            }),
          ).size,
      );
      assert.equal(rows, ui.case === 'narrow' ? 3 : 2, 'the toolbar must not break into stray rows');
      const viewport =
        page.viewportSize() ??
        (await page.evaluate(() => ({ width: innerWidth, height: innerHeight })));
      const cta = await (await button(page, ui, 'chat.media.annotateSave')).boundingBox();
      assert(cta.x + cta.width <= viewport.width && cta.y + cta.height <= viewport.height);
      await save(page, ui);
      await ui.capture('burned', { locator: page.locator('[data-sent-image]') });
    }
  },
};

export default {
  name: 'theme-decorations',
  entry: './fixture.tsx',
  viewport: { width: 740, height: 720 },
  real: 'ThemeService, device row, tabs, native inputs, message bubble, send button, Ink status and usage history',
  notCovered: 'Live IPC, package installation and remote device routing',
  cases: {
    default: { about: 'Decorations follow host geometry, input and usage data', data: {} },
    composer: { about: 'Explicit toolbar choices, effort stops and current plan steps', data: {} },
  },
  async check(page, ui) {
    const check = (ok, message) => { if (!ok) throw new Error(message); };
    if (ui.case === 'composer') {
      const trigger = page.locator('[data-composer-mark="circle"]');
      await trigger.click();
      check(!await trigger.evaluate(el => el.hasAttribute('data-composer-choice')), 'Opening the panel must not confirm a choice');
      await page.getByRole('button', { name: 'Use this folder' }).click();
      check(await trigger.evaluate(el => getComputedStyle(el, '::before').maskImage.includes('data:image/svg+xml')), 'Missing confirmation circle');
      const step = page.locator('[data-theme-plan-state="in_progress"]');
      check(await step.evaluate(el => getComputedStyle(el).borderImageSource.includes('data:image/svg+xml')), 'Active step needs a frame');
      check(await page.locator('[data-theme-plan-state="completed"]').evaluate(el => getComputedStyle(el).borderImageSource === 'none'), 'Completed step has an active frame');
      check(await page.locator('[data-effort-stop]').first().evaluate(el => getComputedStyle(el).maskImage !== 'none'), 'Missing effort tick');
      await page.emulateMedia({ reducedMotion: 'no-preference' });
      check(await page.locator('.composer-send-ring').evaluate(el => getComputedStyle(el).animationDuration === '0.96s'), 'Missing running send ring');
      await ui.capture('composer-and-plan');
      return;
    }
    const row = page.getByTestId('cindy-device-row');
    const device = row.locator('button[aria-current]');
    const box = await row.boundingBox();
    const hit = await device.boundingBox();
    check(box && hit && Math.abs(box.width - hit.width) < 3, 'Selected frame must cover the whole device row');
    const frame = () => row.evaluate(el => getComputedStyle(el, '::after').webkitMaskBoxImageSource);
    check((await frame()).includes('data:image/svg+xml'), 'Selected device needs a pencil frame');
    await device.click({ position: { x: 4, y: 4 } });
    check(await frame() === 'none', 'Deselected device still has a frame');
    await row.locator('button').first().click({ position: { x: 4, y: 4 } });
    const ink = page.locator('[data-underline-tabs-ink]');
    const previous = await ink.getAttribute('style');
    await page.getByRole('tab', { name: 'Appearance' }).click();
    await page.waitForFunction(style => document.querySelector('[data-underline-tabs-ink]')?.getAttribute('style') !== style, previous);
    const slider = page.getByRole('slider');
    await slider.press('ArrowRight');
    check(Number(await slider.getAttribute('aria-valuenow')) > 40, 'The keyboard must move the slider');
    const checkbox = page.getByRole('checkbox');
    await checkbox.uncheck();
    check(!await checkbox.isChecked(), 'Checkbox failed to toggle');
    await checkbox.check();
    const paint = page.locator('.composer-send-face');
    check((await paint.evaluate(el => getComputedStyle(el).maskImage)).includes('data:image/svg+xml'), 'Missing send paint');
    check(await page.locator('.ink-status-glyph path').count() >= 7, 'Missing handwriting strokes');
    check(await page.locator('[data-theme-progress] path[stroke-dashoffset]').count() > 0, 'Missing plan progress arc');
    const bar = page.locator('[data-usage-mark="usage-token-bar"]:not(:empty)').first();
    check((await bar.evaluate(el => getComputedStyle(el).maskImage)) !== 'none', 'Usage pigment is missing');
    const heat = page.locator('[data-usage-mark="usage-heatmap-day"]').last();
    check((await heat.evaluate(el => getComputedStyle(el).maskImage)) !== 'none', 'Missing heatmap pigment');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const thumb = await slider.boundingBox();
    await page.mouse.move(thumb.x + thumb.width / 2, thumb.y + thumb.height / 2);
    await page.mouse.down();
    const fill = page.locator('.cindy-slider-fill');
    const animation = () => fill.evaluate(el => getComputedStyle(el, '::before').animationName);
    check((await animation()).includes('theme-redraw-sliderFill'), 'Held slider must redraw its filled track');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    check(await animation() === 'none', 'Reduced motion must suppress track redraw');
    await page.mouse.up();
    await page.emulateMedia({ reducedMotion: 'no-preference', forcedColors: 'active' });
    check(await paint.evaluate(el => getComputedStyle(el).maskImage === 'none'), 'Forced colors must restore native marks');
    await page.emulateMedia({ forcedColors: 'none' });
    await page.mouse.move(2, 2);
    await ui.capture('theme-controls');
  },
};

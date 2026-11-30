import assert from 'node:assert/strict';

// UI regression for group/private production headers (DESIGN §4, §14.2/14.6).
// Existing click tests do not resolve CSS or keyboard/press paint. One ordinary
// action row is the minimum input; screenshots keep its complete header in view.
export function readHeaderIconStyle(button) {
  return button.evaluate(element => {
    const style = getComputedStyle(element);
    const face = getComputedStyle(element, '::before');
    return { color: style.color, background: face.backgroundColor, focus: style.boxShadow,
      width: element.getBoundingClientRect().width, height: element.getBoundingClientRect().height,
      opacity: Number(style.opacity), disabled: element.disabled };
  });
}

export async function checkHeaderIconStates(page, ui, { controls, header, widths }) {
  const titlebarColor = await header.evaluate(element => {
    const probe = document.createElement('span');
    probe.style.color = 'hsl(var(--titlebar-icon))';
    element.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  const measured = {};
  await page.mouse.move(0, 0);
  measured.default = await Promise.all(controls.map(readHeaderIconStyle));
  await ui.capture('header-default', { locator: header });
  for (const state of ['hover', 'pressed', 'focus']) {
    measured[state] = [];
    for (const [index, button] of controls.entries()) {
      await page.mouse.move(0, 0);
      if (state === 'focus') {
        await button.focus();
        await page.keyboard.press('Shift+Tab');
        await page.keyboard.press('Tab');
        assert.equal(await button.evaluate(element => element === document.activeElement), true);
      } else {
        await button.hover();
        if (state === 'pressed') await page.mouse.down();
      }
      measured[state].push(await readHeaderIconStyle(button));
      await ui.capture(`header-${state}-${index}`, { locator: header });
      if (state === 'pressed') {
        // Menus open on pointer-down; release outside and close that real menu
        // before measuring the next action. Click-only actions stay closed.
        await page.mouse.move(0, 0);
        await page.mouse.up();
        await page.keyboard.press('Escape');
      }
    }
  }
  console.log('HEADER_ICON_STATES', ui.case, ui.role, ui.theme, JSON.stringify(measured));
  for (const [state, values] of Object.entries(measured)) {
    for (const [index, value] of values.entries()) {
      assert.equal(value.color, values[0].color, `${state}: same ordinary-action foreground`);
      assert.equal(value.background, values[0].background, `${state}: same button face`);
      assert.equal(value.width, widths[index]);
      assert.equal(value.height, widths[index]);
      if (state === 'focus') assert.equal(value.focus, values[0].focus, 'same keyboard focus ring');
    }
  }
  assert.equal(measured.default[0].color, titlebarColor, 'ordinary actions use the existing titlebar token');
  assert.notEqual(measured.focus[0].focus, 'none', 'keyboard focus remains visible');
  return measured;
}

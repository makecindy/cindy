import assert from 'node:assert/strict';

/** Running work-group preview: three rows, the slow-call pin and the beam on the current step. */
export default {
  name: 'work-timeline', entry: './work-timeline-fixture.tsx', viewport: { width: 640, height: 300 },
  real: 'WorkGroupBlock, AgentActionRow, ToolActivityRow, ThinkingText, the shared live-preview projection, globals.css, theme and i18n',
  notCovered: 'MessageStream grouping, Host-projected lines over Device Link, mobile rendering',
  cases: {
    default: { about: 'Between calls the newest step, a thought, carries the beam', data: { kind: 'serial-thinking' } },
    'serial-tool': { about: 'An executing call after settled reads carries the beam', data: { kind: 'serial-tool' } },
    'parallel-slow': { about: 'The slow test run keeps the first row while later reads settle', data: { kind: 'parallel-slow' } },
    'accent-theme': { about: 'A colored theme emphasis tints the beam', data: { kind: 'parallel-slow', accent: '#4078F2' } },
  },
  // Checks render with reduced motion (the static, brighter current step). The beam is then
  // captured with motion allowed and every animation paused at fixed times, so frames are stable.
  async check(page, ui) {
    const steps = page.locator('.work-step');
    const current = steps.locator('.work-step-sheen');
    assert.equal(await steps.count(), 3);
    assert.equal(await current.count(), 1);
    assert.equal(await current.isVisible(), false);
    const position = ui.data.kind === 'parallel-slow' ? 0 : 2;
    assert.equal(await steps.nth(position).getAttribute('aria-current'), 'step');
    await page.emulateMedia({ colorScheme: ui.theme, reducedMotion: 'no-preference' });
    assert.ok(await current.isVisible());
    const label = steps.nth(position).locator('.work-step-text > .work-step-label').first();
    const color = () => label.evaluate(element => getComputedStyle(element).color);
    const contrast = await label.evaluate(element => {
      const context = document.createElement('canvas').getContext('2d');
      function luminance(color) {
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
        const channels = Array.from(context.getImageData(0, 0, 1, 1).data.slice(0, 3), byte => {
          const value = byte / 255;
          return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
        });
        return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
      }
      const subject = element.closest('[data-ui-page-subject]');
      const surface = luminance(getComputedStyle(subject).backgroundColor);
      const beam = element.parentElement.querySelector('[data-sheen-text]');
      return [element, beam].map(node => {
        const text = luminance(getComputedStyle(node).color);
        return (Math.max(text, surface) + 0.05) / (Math.min(text, surface) + 0.05);
      });
    });
    assert.ok(contrast.every(ratio => ratio >= 4.5), 'Step text contrast: ' + contrast.join(', '));
    const unlit = await color();
    await label.hover();
    assert.equal(await color(), unlit);
    await page.mouse.move(600, 200);
    for (const [name, time] of [['beam-entering', 240], ['beam-middle', 720], ['beam-leaving', 1200]]) {
      await page.evaluate((at) => {
        for (const animation of document.getAnimations()) { animation.pause(); animation.currentTime = at; }
      }, time);
      await ui.capture(name);
    }
  },
};

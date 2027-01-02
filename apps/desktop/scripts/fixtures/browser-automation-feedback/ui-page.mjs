import assert from 'node:assert/strict';

export default {
  name: 'browser-automation-feedback',
  entry: './fixture.tsx',
  viewport: { width: 720, height: 520 },
  real: 'TabStrip browser tab pill glow, BrowserChrome, BrowserAutomationOverlay inner glow and enlarged Agent cursor with pointer-events passthrough',
  notCovered: 'Electron guest WebView IPC transport and main-process CDP coordinate extraction (covered by unit tests)',
  cases: {
    default: {
      about: 'Active browser tab shows inner glow on tab pill and viewport plus enlarged Agent cursor without blocking pointer events',
    },
  },
  async check(page, ui) {
    const activePill = page.locator('[data-tab-pill="tab-demo-active"]');
    const glow = page.locator('[data-testid="browser-agent-control-glow"]');
    const cursor = page.locator('[data-testid="browser-agent-cursor"]');
    const targetButton = page.locator('[data-testid="demo-target-button"]');

    await activePill.waitFor();
    await glow.waitFor();
    await cursor.waitFor();
    await targetButton.waitFor();

    const styles = await page.evaluate(() => {
      const glowEl = document.querySelector('[data-testid="browser-agent-control-glow"]');
      const cursorLayer = document.querySelector('[data-testid="browser-agent-cursor-layer"]');
      const cursorEl = document.querySelector('[data-testid="browser-agent-cursor"]');
      const pillEl = document.querySelector('[data-tab-pill="tab-demo-active"]');
      return {
        glowPointerEvents: glowEl ? getComputedStyle(glowEl).pointerEvents : null,
        cursorLayerPointerEvents: cursorLayer ? getComputedStyle(cursorLayer).pointerEvents : null,
        cursorPointerEvents: cursorEl ? getComputedStyle(cursorEl).pointerEvents : null,
        pillControlling: pillEl?.getAttribute('data-agent-controlling') ?? null,
        pillBoxShadow: pillEl ? getComputedStyle(pillEl).boxShadow : null,
        glowBoxShadow: glowEl ? getComputedStyle(glowEl).boxShadow : null,
      };
    });

    assert.equal(styles.glowPointerEvents, 'none', 'inner glow must not block pointer events');
    assert.equal(styles.cursorLayerPointerEvents, 'none', 'cursor layer must not block pointer events');
    assert.equal(styles.cursorPointerEvents, 'none', 'cursor element must not block pointer events');
    assert.equal(styles.pillControlling, 'true', 'controlled browser tab pill must carry active attribute');
    assert.notEqual(styles.pillBoxShadow, 'none', 'controlled tab pill must show inner glow');
    assert.notEqual(styles.glowBoxShadow, 'none', 'controlled viewport must show inner glow');

    await ui.capture('controlling');

    await targetButton.click();
    const buttonText = await targetButton.textContent();
    assert.ok(buttonText?.includes('(1)'), `underlying button click must pass through overlay (got ${buttonText})`);

    await page.evaluate(() => {
      window.__browserFeedbackFixture?.clear();
    });
    await glow.waitFor({ state: 'detached' });
    await cursor.waitFor({ state: 'detached' });
    const clearedAttr = await activePill.getAttribute('data-agent-controlling');
    assert.equal(clearedAttr, null, 'clearing control must remove tab pill controlling state');
  },
};

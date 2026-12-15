import assert from 'node:assert/strict';

const STATES = ['idle', 'thinking', 'coding', 'done', 'oops'];
const PARTNERS = 26;

export default {
  name: 'companion-animated-avatars',
  entry: './companion-animated-avatars-fixture.tsx',
  viewport: { width: 960, height: 900 },
  real: 'AnimatedCompanionPortrait, the vendored cindy-avatars SDK hub, client portrait index mapping and all five companion states for the 26 built-in portraits',
  notCovered:
    'Checks render with reduced motion, where BotAvatar keeps the static portrait; live activity wiring, the sidebar, chat header, message stream and migration of stored avatars are covered by unit tests and manual runs',
  cases: {
    default: { about: 'Every built-in companion portrait in idle, thinking, coding, done and oops' },
  },
  async check(page, ui) {
    await page.waitForFunction((expected) => {
      const hosts = [...globalThis.document.querySelectorAll('[data-companion-portrait-state]')];
      return hosts.length === expected && hosts.every((host) => host.shadowRoot?.querySelector('svg')?.getBoundingClientRect().width > 0);
    }, PARTNERS * STATES.length);
    assert.equal(await page.locator('[data-partner]').count(), PARTNERS);
    const states = await page
      .locator('[data-companion-portrait-state]')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-companion-portrait-state')));
    for (const state of STATES) assert.equal(states.filter((value) => value === state).length, PARTNERS);
    await ui.capture('states');
  },
};

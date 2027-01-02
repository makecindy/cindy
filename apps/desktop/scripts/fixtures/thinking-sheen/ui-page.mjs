import assert from 'node:assert/strict';

async function checkSheenAlignment(row, time) {
  const differences = await row.evaluate(async (element, time) => {
    const sheen = element.querySelector('.work-step-sheen');
    const animations = sheen.getAnimations({ subtree: true });
    for (const animation of animations) {
      animation.pause();
      animation.currentTime = time;
    }
    await Promise.all(animations.map(animation => animation.ready));
    const base = element.querySelector('.work-step-text > .work-step-label').getBoundingClientRect();
    const highlight = sheen.querySelector('.work-step-label').getBoundingClientRect();
    return {
      sweepX: sheen.getBoundingClientRect().x,
      offsets: [highlight.x - base.x, highlight.y - base.y, highlight.width - base.width, highlight.height - base.height],
    };
  }, time);
  assert.ok(differences.offsets.every(offset => Math.abs(offset) < 0.05),
    `At ${time}ms the highlighted letters must fit exactly over the visible letters: ${differences.offsets.join(', ')}`);
  return differences.sweepX;
}

export default {
  name: 'thinking-sheen', entry: './thinking-sheen-fixture.tsx', viewport: { width: 436, height: 620 },
  stubs: {
    'src/renderer/components/chat/GhostToolCard': 'export const GhostToolCard = () => null; export const MailCardEditor = () => null; export const CARD_EXPAND_TOGGLE_EVENT = "xdt-card-expand-toggle";',
    'src/renderer/voice-input/workletUrl': 'export const getVoiceInputWorkletUrl = () => "";',
    'src/renderer/contexts/AuthContext': { partial: 'export const useAuth = () => ({ dataOwnerId: "fixture", isAuthenticated: false });' },
  },
  real: 'MessageStream, expanded WorkGroupBlock rows, work-step highlight, theme and i18n',
  notCovered: 'Live Codex transport, remote Host lines, the full task shell, and native Windows compositing on non-Windows hosts',
  cases: {
    default: { about: 'Expanded live thinking stays aligned as thoughts and commands take turns' },
  },
  async check(page, ui) {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.locator('.work-group > div > button').click();
    const current = page.locator('[aria-current="step"]');
    const thought = current.locator('[data-message-client-id="replay-warmup"]');
    await thought.click();
    assert.equal(await thought.getAttribute('aria-expanded'), 'true');
    await page.mouse.move(0, 0);
    const firstSweepX = await checkSheenAlignment(current, 625);
    await ui.capture('expanded-thinking-625');
    const laterSweepX = await checkSheenAlignment(current, 900);
    assert.ok(laterSweepX > firstSweepX, 'The highlight moves while the letters stay put');
    await ui.capture('expanded-thinking-900');

    const advance = page.getByRole('button', { name: 'Advance work' });
    await advance.click();
    await thought.getByText('the previous run', { exact: true }).waitFor();
    await checkSheenAlignment(current, 625);
    await ui.capture('streamed-thinking');

    await advance.click();
    await current.getByText('echo Capturing the report', { exact: true }).waitFor();
    await checkSheenAlignment(current, 625);
    await ui.capture('running-command');

    await advance.click();
    await current.getByText('Inspecting diagnostic report', { exact: true }).waitFor();
    await checkSheenAlignment(current, 625);
    await ui.capture('next-thinking');
  },
};

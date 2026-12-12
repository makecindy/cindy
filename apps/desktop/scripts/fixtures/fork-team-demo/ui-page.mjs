import assert from 'node:assert/strict';
export default {
  name: 'fork-team-demo', entry: './chat-fork-fixture.tsx', viewport: { width: 800, height: 480 },
  real: 'UserMessage, AssistantMessage, MessageActionBar, useForkAtMessage and ConfirmDialog',
  notCovered: 'Host capabilities and fork writes are simulated',
  stubs: {
    'src/renderer/features/cc-agent/hooks/useOrcaWorkerSelection': 'export const useOrcaWorkerSelection = () => ({ workers: [], activeWorkerCount: 0, softLimit: 3, hardLimit: 8 });',
    'src/renderer/features/cc-agent/CCAgentSessionView': 'export const CCAgentSessionView = () => null;',
    'src/renderer/features/cc-agent/RemoteWorkerSessionPane': 'export const RemoteWorkerSessionPane = () => null;',
    'src/renderer/features/cc-agent/CreateWorkerPopover': 'export const CreateWorkerPopover = () => null;',
    'src/renderer/features/cc-agent/EditWorkerPopover': 'export const EditWorkerPopover = () => null;',
    'src/renderer/components/chat/GhostToolCard': 'export const CARD_EXPAND_TOGGLE_EVENT = "xdt-card-expand-toggle"; export const GhostToolCard = () => null; export const MailCardEditor = () => null;',
  },
  cases: {
    default: { about: 'Confirm the team action with Enter' },
    empty: { about: 'No members need readable history; create an ordinary conversation' },
    narrow: { about: 'Long worker names wrap at 320px; Escape cancels', viewport: { width: 320, height: 520 } },
  },
  async check(page, ui) {
    const action = key => ui.t('chat.messageActionBar.' + key);
    const forks = page.getByRole('button', { name: await action('fork'), exact: true });
    await page.getByText('审阅和设计已完成。', { exact: true }).hover();
    await forks.last().click();
    const dialog = page.getByRole('alertdialog');
    await dialog.waitFor();
    const primary = dialog.getByRole('button', { name: await action('forkTeam'), exact: true });
    assert.ok(await primary.evaluate(el => el === document.activeElement));
    const ordinary = dialog.getByRole('button', { name: await action('forkOrdinary'), exact: true });
    const cancel = dialog.getByRole('button', { name: await action('forkCancel'), exact: true });
    assert.equal(await cancel.count(), 1);
    const description = await dialog.getAttribute('aria-describedby');
    assert.ok(description);
    const copy = await page.locator('[id="' + description + '"]').innerText();
    assert.equal(copy.includes('审阅员'), ui.case !== 'empty');
    assert.equal(copy.includes('AccessibilityReview'.repeat(6)), ui.case === 'narrow');
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth));
    await ui.capture('fork-confirm');
    if (ui.case === 'empty') {
      await page.keyboard.press('Shift+Tab');
      assert.ok(await ordinary.evaluate(el => el === document.activeElement));
      await page.keyboard.press('Enter');
    }
    else await page.keyboard.press(ui.case === 'narrow' ? 'Escape' : 'Enter');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await page.locator('html').getAttribute('data-fork-choice'), ui.case === 'empty' ? 'ordinary' : ui.case === 'narrow' ? null : 'team');
  },
};

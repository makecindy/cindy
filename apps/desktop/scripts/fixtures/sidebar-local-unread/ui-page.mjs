import assert from 'node:assert/strict';

export default {
  name: 'sidebar-local-unread',
  entry: './fixture.tsx',
  viewport: { width: 360, height: 420 },
  real: 'ClearLocalUnread, local unread registry, AttentionDot and ToastContainer',
  notCovered: 'Isolated sidebar rows and simulated incoming data. No host, account or live messages.',
  cases: { default: { about: 'Clear, read a conversation, receive a replacement and undo' } },
  async ready(page) { await page.locator('[data-mark="mate"]').waitFor(); },
  async check(page, ui) {
    const marks = () => page.locator('[data-mark]').evaluateAll(nodes => nodes.map(node => node.dataset.mark));
    await ui.capture('before');
    await page.getByRole('button', { name: await ui.t('localUnread.clear') }).click();
    const undo = page.getByRole('button', { name: await ui.t('shortcuts.toast.undo') });
    await undo.waitFor();
    assert.deepEqual(await marks(), ['pending']);
    await ui.capture('cleared');
    await page.locator('[data-arrival]').dispatchEvent('click');
    await page.locator('[data-mark="group2"]').waitFor();
    await undo.click();
    assert.deepEqual(await marks(), ['group2', 'task', 'pending']);
    await page.locator('[data-toast-id]').waitFor({ state: 'detached' });
    await ui.capture('undo');
  },
};

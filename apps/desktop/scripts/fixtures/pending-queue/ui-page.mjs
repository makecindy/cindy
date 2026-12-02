import assert from 'node:assert/strict';
import companion from '../companion-message-actions/ui-page.mjs';
export default {
  name: 'pending-queue',
  entry: './fixture.tsx',
  viewport: { width: 880, height: 560 },
  real: 'appendPendingQueueItems, PendingQueueBubble, UserMessage, shared queue action rules and dropdown menu',
  notCovered: 'Live host dispatch, remote reconnection, full MessageStream scrolling',
  stubs: companion.stubs,
  cases: {
    default: { about: 'Queue bubbles: reorder, edit lock and cancel from the status menu' },
    unsent: { about: 'The earlier message stays visible as Not sent, with Retry and Delete' },
  },
  async check(page, ui) {
    const row = (id) => page.locator(`[data-pending-queue-message="${id}"]`);
    if (ui.case === 'unsent') {
      const retained = row('unsent-first');
      await retained.getByText(await ui.t('newChat.remoteOutbox.notSent'), { exact: true }).waitFor();
      await retained.getByRole('button', { name: await ui.t('newChat.remoteOutbox.retry'), exact: true }).waitFor();
      await retained.getByRole('button', { name: await ui.t('newChat.remoteOutbox.delete'), exact: true }).waitFor();
      return;
    }
    assert.equal(await row('question-reply:answered:fixture').count(), 0);
    assert.equal(await row('remote-exec-bg:fixture-job').count(), 0);
    assert.equal(
      await page.getByText(await ui.t('newChat.pendingQueue.syntheticTriggerLabel'), { exact: true }).count(),
      0,
    );
    const visibleOrder = () => page.locator('[data-pending-queue-message]')
      .evaluateAll((rows) => rows.map((item) => item.getAttribute('data-pending-queue-message')));
    const menu = () => page.getByRole('menu');
    const action = async (key) =>
      page.getByRole('menuitem', { name: await ui.t(`newChat.pendingQueue.${key}`), exact: true });
    // Worker messages must expose steering and reorder directions, without editing
    // or a bogus moveUp across the hidden leading item.
    await row('worker')
      .getByRole('button', { name: await ui.t('newChat.pendingQueue.queued'), exact: true })
      .click();
    await menu().waitFor();
    assert.equal(await (await action('editAction')).count(), 0);
    assert.equal(await (await action('moveUp')).count(), 0);
    await ui.capture('worker-menu');
    await (await action('moveDown')).click();
    assert.deepEqual(await visibleOrder(), ['first', 'worker', 'second']);
    await row('worker')
      .getByRole('button', { name: await ui.t('newChat.pendingQueue.queued'), exact: true })
      .click();
    await (await action('moveUp')).click();
    assert.deepEqual(await visibleOrder(), ['worker', 'first', 'second']);
    await row('worker')
      .getByRole('button', { name: await ui.t('newChat.pendingQueue.queued'), exact: true })
      .click();
    await (await action('steerAction')).click();
    assert.equal(await row('worker').count(), 0);
    await row('second')
      .getByRole('button', { name: await ui.t('newChat.pendingQueue.queued'), exact: true })
      .click();
    await menu().waitFor();
    await ui.capture('menu');
    await (await action('moveUp')).click();
    assert.equal(
      await page
        .locator('[data-pending-queue-message]')
        .first()
        .getAttribute('data-pending-queue-message'),
      'second',
    );
    await row('second')
      .getByRole('button', { name: await ui.t('newChat.pendingQueue.queued'), exact: true })
      .click();
    await (await action('editAction')).click();
    await row('second')
      .getByText(await ui.t('newChat.pendingQueue.editingInComposer'))
      .waitFor();
    await ui.capture('editing');
    await row('first')
      .getByRole('button', { name: await ui.t('newChat.pendingQueue.queued'), exact: true })
      .click();
    await (await action('cancelSend')).click();
    assert.equal(await row('first').count(), 0);
  },
};

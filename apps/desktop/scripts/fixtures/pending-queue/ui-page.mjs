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
    letters: { about: 'Three task reports arrive during a companion turn, alongside a user message' },
    'hold-none': { about: 'Queue with nothing paused: no standing marker, no dimmed rows', viewport: { width: 880, height: 620 } },
    'hold-menu': { about: 'Same queue without pausing: the status menu carries 暂停发送 and no standing row mark', viewport: { width: 880, height: 620 } },
    hold: { about: 'Pausing single messages: only the paused rows dim and read 已暂停, the rest stay movable and 继续发送 resumes just that row', viewport: { width: 880, height: 620 } },
    unconfirmed: { about: 'Retry checks an unconfirmed delivery and resends if needed in one action' },
    unsent: { about: 'The earlier message stays visible as Not sent, with Retry and Delete' },
    'attachment-missing': { about: 'One attached file is gone: Not sent, with the file name', viewport: { width: 720, height: 220 } },
    'attachments-missing': { about: 'Several attached files are gone: every name is listed', viewport: { width: 720, height: 220 } },
    'attachment-missing-narrow': { about: 'A long file name wraps inside a narrow window', viewport: { width: 360, height: 300 } },
    'attachments-missing-narrow': { about: 'Several long file names wrap inside a narrow window', viewport: { width: 360, height: 400 } },
    'unconfirmed-attachment-missing': { about: 'Delivery is unknown and the file is gone: says it may have arrived and names the file', viewport: { width: 720, height: 240 } },
    'unconfirmed-attachments-missing': { about: 'Delivery is unknown and several files are gone', viewport: { width: 720, height: 240 } },
    'unconfirmed-attachment-missing-narrow': { about: 'Both sentences and a long file name wrap inside a narrow window', viewport: { width: 360, height: 360 } },
  },
  async check(page, ui) {
    const row = (id) => page.locator(`[data-pending-queue-message="${id}"]`);
    if (ui.case === 'unsent' || ui.case === 'unconfirmed') {
      const retained = row('unsent-first');
      const status = ui.case === 'unsent' ? 'newChat.remoteOutbox.notSent' : 'newChat.remoteOutbox.deliveryUnconfirmed';
      await retained.getByText(await ui.t(status), { exact: true }).waitFor();
      await retained.getByRole('button', { name: await ui.t('newChat.remoteOutbox.retry'), exact: true }).waitFor();
      await retained.getByRole('button', { name: await ui.t('newChat.remoteOutbox.delete'), exact: true }).waitFor();
      return;
    }
    if (ui.case.includes('-missing')) {
      const message = row('missing');
      const unconfirmed = ui.case.startsWith('unconfirmed-');
      await message.getByText(await ui.t(`newChat.remoteOutbox.${unconfirmed ? 'deliveryUnconfirmed' : 'notSent'}`), { exact: true }).waitFor();
      if (ui.role === 'before') return;
      assert.equal(await message.getByText(await ui.t('newChat.remoteOutbox.attachmentMissingMayHaveArrived'), { exact: true }).count(), unconfirmed ? 1 : 0);
      const overflow = await message.locator('[data-remote-delivery]').evaluate((status) => {
        const frame = status.closest('[data-pending-queue-message]').getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(status);
        return [...range.getClientRects()].filter((box) => box.left < frame.left - 1 || box.right > frame.right + 1).length;
      });
      assert.equal(overflow, 0, 'the missing-file notice stays inside the message column');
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
    const trigger = async (id) =>
      row(id)
        .getByRole('button', { name: await ui.t('newChat.pendingQueue.queued'), exact: true });
    const openMenu = async (id) => {
      await (await trigger(id)).click();
      await menu().waitFor();
    };
    const holdAttr = (id) => row(id).getAttribute('data-queue-hold');
    if (ui.case === 'letters') {
      await ui.capture('queued');
      if (ui.role === 'before') return;
      const pill = (id) => row(id).getByRole('button', { name: /已完成/ });
      for (const id of ['letter-0', 'letter-1', 'letter-2']) {
        assert.equal(await pill(id).getAttribute('aria-expanded'), 'false');
        assert.equal(await row(id).getByText(/明细/).count(), 0);
        const status = await trigger(id);
        assert.ok(await status.isVisible());
        const a = await pill(id).boundingBox();
        const b = await status.boundingBox();
        assert.ok(Math.abs(a.y + a.height / 2 - b.y - b.height / 2) < 2);
      }
      assert.ok(await row('mine').getByText('请把三项结果汇总给我。').isVisible());
      const middle = row('letter-1').getByRole('button', { name: /接口回归/ });
      await middle.click();
      assert.equal(await page.getByText(/明细/).count(), 1);
      assert.ok(await row('letter-1').getByText(/接口回归明细 8/).isVisible());
      assert.ok(await (await trigger('letter-1')).isVisible());
      await ui.capture('expanded');
      await middle.click();
      assert.equal(await page.getByText(/明细/).count(), 0);
      await openMenu('letter-1');
      assert.equal(await (await action('editAction')).count(), 0);
      await (await action('moveUp')).click();
      assert.deepEqual(await visibleOrder(), ['letter-1', 'letter-0', 'letter-2', 'mine']);
      await openMenu('letter-0');
      await (await action('steerAction')).click();
      await openMenu('letter-2');
      await (await action('cancelSend')).click();
      assert.deepEqual(await visibleOrder(), ['letter-1', 'mine']);
      return;
    }
    if (ui.case === 'hold-none') {
      assert.equal(await holdAttr('before-a'), null);
      assert.equal(await holdAttr('stop'), null);
      assert.equal(await holdAttr('after-a'), null);
      await ui.capture('none');
      return;
    }
    if (ui.case === 'hold-menu') {
      assert.equal(await holdAttr('stop'), null);
      await ui.capture('hover');
      await openMenu('stop');
      assert.equal(await (await action('holdAction')).count(), 1);
      assert.equal(await (await action('steerAction')).count(), 1);
      assert.equal(await (await action('releaseHoldAction')).count(), 0);
      assert.deepEqual(
        (await menu().getByRole('menuitem').allTextContents())
          .slice(0, 3)
          .map((text) => text.trim()),
        [
          await ui.t('newChat.pendingQueue.steerAction'),
          await ui.t('newChat.pendingQueue.holdAction'),
          await ui.t('newChat.pendingQueue.editAction'),
        ],
      );
      await ui.capture('menu');
      return;
    }
    if (ui.case === 'hold') {
      const heldTrigger = async (id) =>
        row(id).getByRole('button', { name: await ui.t('newChat.pendingQueue.heldStatus'), exact: true });
      assert.equal(await holdAttr('stop'), null);
      await openMenu('stop');
      await (await action('holdAction')).click();
      assert.equal(await holdAttr('before-a'), null);
      assert.equal(await holdAttr('stop'), 'held');
      assert.equal(await holdAttr('after-a'), null);
      const status = await heldTrigger('stop');
      await status.waitFor();
      const bounds = await status.evaluate((el) => {
        const b = el.getBoundingClientRect();
        return { left: b.left, right: b.right, documentWidth: document.documentElement.clientWidth };
      });
      assert.ok(bounds.left >= 0, 'paused status starts inside the column');
      assert.ok(
        bounds.right <= bounds.documentWidth,
        `paused status ends inside the column (${bounds.right} > ${bounds.documentWidth})`,
      );
      assert.equal(await status.getAttribute('title'), await ui.t('newChat.pendingQueue.heldMessageHint'));
      await ui.capture('hold-held');
      await openMenu('after-a');
      await (await action('holdAction')).click();
      assert.equal(await holdAttr('after-a'), 'held');
      assert.equal(await holdAttr('before-b'), null);
      await ui.capture('hold-two');
      await status.click();
      await menu().waitFor();
      assert.equal(await (await action('releaseHoldAction')).count(), 1);
      assert.equal(await (await action('holdAction')).count(), 0);
      assert.equal(await (await action('steerAction')).count(), 0);
      assert.equal(await (await action('moveUp')).count(), 1);
      await ui.capture('hold-resume-menu');
      await (await action('releaseHoldAction')).click();
      assert.equal(await holdAttr('stop'), null);
      assert.equal(await holdAttr('after-a'), 'held');
      await openMenu('stop');
      assert.equal(await (await action('steerAction')).count(), 1);
      assert.equal(await (await action('releaseHoldAction')).count(), 0);
      await page.keyboard.press('Escape');
      await ui.capture('hold-final');
      return;
    }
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

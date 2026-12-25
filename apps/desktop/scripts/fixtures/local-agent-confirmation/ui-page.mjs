export default {
  name: 'local-agent-confirmation', entry: './fixture.tsx', viewport: { width: 900, height: 650 },
  real: 'LocalAgentConfirmationHost, ConfirmDialogProvider and themed ConfirmDialog',
  notCovered: 'Main IPC sender validation and actual API grants are verified separately in service and isolated Desktop checks.',
  cases: {
    default: { about: 'Always allow with three-button authorization dialog', data: { action: 'always' } },
    once: { about: 'Allow once returns a once decision', data: { action: 'once' } },
    cancel: { about: 'Deny button returns a deny decision', data: { action: 'cancel' } },
    escape: { about: 'Escape dismisses without granting', data: { action: 'escape' } },
    revoke: { about: 'Confirm revocation with the existing two-button localized copy', data: { action: 'revoke' } },
    abort: { about: 'Main dismissal cannot yield a late approval', data: { action: 'abort' } },
    queued: { about: 'Cancelling the first request preserves the second', data: { action: 'queued' } },
    narrow: { about: 'Long unverified identity and three actions wrap at 320px', viewport: { width: 320, height: 640 }, data: { action: 'always', long: true } },
  },
  async check(page, ui) {
    const app = ui.data.long ? 'ApplicationWithAnUnbrokenLongName独立客户端'.repeat(3) : 'Notes';
    const revoke = ui.data.action === 'revoke';
    const request = revoke
      ? {
          requestId: 'first',
          title: await ui.t('localAgent.title'),
          message: await ui.t('localAgent.revokeOneMessage', { app }),
          detail: await ui.t('localAgent.revokeOneDetail'),
          confirmText: await ui.t('localAgent.revoke'),
          cancelText: await ui.t('localAgent.cancel'),
        }
      : {
          requestId: 'first',
          title: await ui.t('localAgent.connectTitle'),
          message: await ui.t('localAgent.connectMessage', { app }),
          detail: `${await ui.t('localAgent.connectDetail')}\n\n${await ui.t('localAgent.clientIdentity', { id: 'org.example.notes', version: '1.2' })}`,
          confirmText: await ui.t('localAgent.allowAlways'),
          tertiaryText: await ui.t('localAgent.allowOnce'),
          cancelText: await ui.t('localAgent.deny'),
        };
    const emit = (name, payload) => page.evaluate(({ name, payload }) => window.__uiPage.emit(name, payload), { name, payload });
    await emit('confirmation', request);
    const dialog = page.getByRole('alertdialog');
    await dialog.waitFor();
    const cancel = dialog.getByRole('button', { name: request.cancelText, exact: true });
    await cancel.waitFor();
    if (!(await cancel.evaluate(el => el === document.activeElement))) throw new Error('Cancel must receive initial focus');
    if (!revoke && !ui.data.long) {
      const tertiary = dialog.getByRole('button', { name: request.tertiaryText, exact: true });
      const [cancelBox, tertiaryBox] = await Promise.all([cancel.boundingBox(), tertiary.boundingBox()]);
      if (!cancelBox || !tertiaryBox || cancelBox.x + cancelBox.width + 16 >= tertiaryBox.x)
        throw new Error('Deny button must be left-aligned separately from allow actions');
    }
    for (let i = 0; i < 4; i++) {
      await page.keyboard.press('Tab');
      if (!(await dialog.evaluate(el => el.contains(document.activeElement)))) throw new Error('Focus escaped modal');
    }
    if (!(await dialog.evaluate(el => {
      const b = el.getBoundingClientRect();
      return b.left >= 0 && b.right <= innerWidth && b.top >= 0 && b.bottom <= innerHeight && el.scrollWidth <= el.clientWidth;
    }))) throw new Error('Dialog overflows viewport');
    if (ui.data.action === 'queued') {
      await emit('confirmation', { ...request, requestId: 'second' });
      await emit('dismiss', 'first');
      await page.waitForFunction(() => document.querySelector('[role=alertdialog]')?.getAttribute('data-state') === 'open');
      // real-wait: shared production modal exit animation finishes before the next queue item.
      await page.waitForTimeout(250);
      await dialog.getByRole('button', { name: request.confirmText, exact: true }).click();
    } else if (ui.data.action === 'abort') await emit('dismiss', 'first');
    else if (ui.data.action === 'escape') await page.keyboard.press('Escape');
    else if (ui.data.action === 'cancel') await cancel.click();
    else if (ui.data.action === 'once') await dialog.getByRole('button', { name: request.tertiaryText, exact: true }).click();
    else await dialog.getByRole('button', { name: request.confirmText, exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    const answers = await page.evaluate(() => window.answers ?? []);
    const expectedAnswer = revoke
      ? true
      : ['cancel', 'escape'].includes(ui.data.action)
        ? { decision: 'deny' }
        : ui.data.action === 'once'
          ? { decision: 'once' }
          : { decision: 'always' };
    const expected = ui.data.action === 'abort' ? [] : [{
      requestId: ui.data.action === 'queued' ? 'second' : 'first',
      answer: expectedAnswer,
    }];
    if (JSON.stringify(answers) !== JSON.stringify(expected)) throw new Error('Wrong/late confirmation reply');
    await emit('confirmation', { ...request, requestId: 'screenshot' });
    await dialog.waitFor();
  },
};

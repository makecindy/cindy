import assert from 'node:assert/strict';

export default {
  name: 'restored-questions',
  entry: './restored-questions-fixture.tsx',
  viewport: { width: 760, height: 720 },
  real: 'RestoredQuestionsBar, AskUserQuestionBubble in restored mode, restoredQuestionCards loading and themes',
  notCovered: 'Main-process handoff, card verification, follow-up delivery and remote phones',
  cases: {
    default: { about: 'Opens on the first of three questions from before restart, with paging and a waiting dot, as wide as the composer', data: { cards: 3 } },
    collapsed: { about: 'The user collapsed the bar; it stays a single line above the composer', data: { cards: 3, collapse: true } },
    'answered-one': { about: 'After one card is answered the next one shows and the count drops to two', data: { cards: 2 } },
    closed: { about: 'After stopping the reminder the bar disappears and the composer stays', data: { cards: 0 } },
    live: { about: 'A live question takes priority; the restored bar starts collapsed', data: { cards: 3, live: true } },
    'live-open': { about: 'The user can still open the restored bar while a live question shows', data: { cards: 3, live: true, open: true } },
    narrow: { about: 'Readable at 320 px and capped near half the window with inner scrolling', viewport: { width: 320, height: 640 }, data: { cards: 3 } },
  },
  async ready(page) {
    await page.locator('main').waitFor();
  },
  async check(page, ui) {
    const bar = page.getByTestId('restored-questions-bar');
    const card = page.getByTestId('restored-question-card');
    if (ui.case === 'closed') {
      await page.getByTestId('fixture-composer').waitFor();
      assert.equal(await bar.count(), 0);
      return;
    }
    await bar.waitFor();
    const barBox = await bar.boundingBox();
    const composerBox = await page.getByTestId('fixture-composer').boundingBox();
    assert.ok(Math.abs(barBox.x - composerBox.x) <= 1 && Math.abs(barBox.width - composerBox.width) <= 1,
      `bar ${barBox.x}+${barBox.width} lines up with composer ${composerBox.x}+${composerBox.width}`);
    const count = ui.case === 'answered-one' ? 2 : 3;
    await page.getByText(await ui.t('chat.askUserQuestion.restoredTitle', { count }), { exact: true }).waitFor();
    await page.getByTestId('restored-questions-dot').waitFor();
    assert.equal(await page.getByTestId('restored-questions-close').textContent(), await ui.t('chat.askUserQuestion.restoredDismiss'));
    if (ui.case === 'live') {
      assert.equal(await card.count(), 0);
      assert.equal(await page.getByTestId('restored-questions-toggle').isDisabled(), false);
      return;
    }
    if (ui.case === 'collapsed' || ui.case === 'live-open') await page.getByTestId('restored-questions-toggle').click();
    if (ui.case === 'collapsed') {
      assert.equal(await card.count(), 0);
      return;
    }
    await card.waitFor();
    assert.equal(await card.count(), 1);
    assert.equal(await page.getByTestId('ask-user-followup-toggle').count(), 0);
    assert.equal(await page.getByText(await ui.t('chat.askUserQuestion.unanswered'), { exact: true }).count(), 0);
    assert.equal(await page.getByText(await ui.t('chat.askUserQuestion.cancelFollowUp'), { exact: true }).count(), 0);
    await page.getByText(await ui.t('chat.askUserQuestion.restoredFollowUpDisclaimer'), { exact: true }).waitFor();
    assert.ok((await page.getByTestId('restored-questions-pager').textContent()).includes(`1/${count}`));
    if (ui.case === 'narrow') {
      const box = await bar.boundingBox();
      const composer = await page.getByTestId('fixture-composer').boundingBox();
      assert.ok(box.height <= 640 * 0.5 + 60, `bar height ${box.height}`);
      assert.ok(composer.y + composer.height <= 640, 'composer stays on screen');
    }
  },
};

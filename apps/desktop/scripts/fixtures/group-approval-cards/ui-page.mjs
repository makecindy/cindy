import assert from 'node:assert/strict';

const store = `
  const empty = { pendingPermission: null, pendingAskUser: null, pendingPlanReview: null, pendingPluginSetup: null,
    pendingIssueConfirm: null, pendingRenameSessionsConfirm: null, pendingGhostGrantConfirm: null,
    pendingRemoteDesktopConfirmation: null, askUserViewerState: 'expanded', askUserDraft: null };
  const cache = new Map(), listeners = new Set();
  const read = id => {
    const head = window.__groupLanes[id]?.[0];
    if (cache.get(id)?.head !== head) cache.set(id, { head, light: { ...empty, ...head } });
    return cache.get(id)?.light ?? empty;
  };
  const settle = (id, response) => {
    window.__groupResponses.push(response);
    window.__groupLanes[id].shift();
    listeners.forEach(notify => notify());
  };
  export const makerChatStore = {
    subscribeLight: (_id, notify) => { listeners.add(notify); return () => listeners.delete(notify); },
    getLightSnapshot: read,
    ensureInitialMessages() {}, setAskUserDraft() {}, setAskUserViewerState() {}, selectAskUserQuestion() {},
    respondToPermission: (id, result, target) => settle(id, [target.requestId, result.behavior]),
    answerUserQuestion: (id, requestId, answers) => settle(id, [requestId, ...Object.values(answers)]),
  };
`;

export default {
  name: 'group-approval-cards',
  entry: './fixture.tsx',
  viewport: { width: 820, height: 620 },
  real: 'BotGroupSpeakerInteraction, BotGroupPendingInteraction, PermissionPrompt, AskUserQuestionPrompt, Chromium keyboard activation, themes and translations',
  notCovered: 'Full group timeline and thread panel layout, permission delivery and plugin input; thread panel wiring is covered by BotGroupInteractionKeyboard unit tests',
  stubs: {
    'src/renderer/lib/makerChatStore': { partial: store },
    'src/renderer/lib/sessionService': { partial: 'export const get = async () => ({ workingDir: "", remoteHostId: null });' },
  },
  cases: {
    default: { about: 'Two teammates wait for approval; only the focused card button responds' },
    question: { about: 'Two teammates ask a question; only the controls on each card respond', viewport: { width: 820, height: 760 } },
    narrow: { about: 'Approval buttons wrap in a narrow group pane', viewport: { width: 410, height: 720 } },
  },
  async ready(page) { await page.locator('[data-lane="juno"] button').first().waitFor(); },
  async check(page, ui) {
    const responses = () => page.evaluate(() => window.__groupResponses);
    const lane = (id) => page.locator(`[data-lane="${id}"]`);
    await page.locator('[data-earlier-message]').focus();
    for (const key of ['Enter', 'Control+Enter', 'Meta+Enter', 'Escape', '1', '2', '3']) await page.keyboard.press(key);
    assert.deepEqual(await responses(), []);
    assert.equal(await page.locator('kbd').count(), 0);

    if (ui.case === 'question') {
      const option = lane('juno').getByRole('button', { name: '邮箱', exact: true });
      for (let i = 0; i < 30 && !(await option.evaluate((el) => el === document.activeElement)); i += 1) await page.keyboard.press('Tab');
      await page.keyboard.press('Enter');
      assert.deepEqual(await responses(), [['juno-1', '邮箱']]);
      await lane('aster').getByText(await ui.t('chat.askUserQuestion.customAnswer')).click();
      await lane('aster').locator('textarea').fill('先整理更新记录');
      await page.keyboard.press('Enter');
      assert.deepEqual(await responses(), [['juno-1', '邮箱'], ['aster-1', '先整理更新记录']]);
      return;
    }

    const allow = lane('aster').getByRole('button', { name: await ui.t('agentIsland.native.allowOnce'), exact: true });
    for (let i = 0; i < 30 && !(await allow.evaluate((el) => el === document.activeElement)); i += 1) await page.keyboard.press('Tab');
    await ui.capture('focused');
    await page.keyboard.down('Enter');
    await lane('aster').getByText('pnpm test', { exact: true }).waitFor();
    await page.keyboard.down('Enter');
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    assert.deepEqual(await responses(), [['aster-1', 'allow']]);
    await page.keyboard.press('Enter');
    assert.deepEqual(await responses(), [['aster-1', 'allow'], ['aster-2', 'allow']]);
    await lane('juno').getByRole('button', { name: await ui.t('agentIsland.native.deny'), exact: true }).click();
    assert.deepEqual((await responses()).at(-1), ['juno-1', 'deny']);
  },
};

import assert from 'node:assert/strict';

async function submitTrace(row, anchor, scroller, press) {
  await anchor.evaluate((node, scroller) => {
    scroller.scrollTop += node.getBoundingClientRect().top - scroller.getBoundingClientRect().top - scroller.clientHeight * 0.72;
  }, scroller);
  await row.evaluate((node, { anchor, scroller }) => {
    const panel = node.closest('form');
    const sample = (t) => ({ t, height: panel?.isConnected ? panel.getBoundingClientRect().height : 0,
      scroll: scroller.scrollTop, anchor: anchor.getBoundingClientRect().top });
    window.__ratingSubmitTrace = new Promise(resolve => {
      const frames = [sample(0)];
      let start;
      const tick = time => setTimeout(() => {
        start ??= time;
        frames.push(sample(time - start));
        if (time - start < 330) requestAnimationFrame(tick);
        else resolve(frames);
      }, 0);
      requestAnimationFrame(tick);
    });
  }, { anchor: await anchor.elementHandle(), scroller });
  await press();
  return row.page().evaluate(() => window.__ratingSubmitTrace);
}

function checkSubmitTrace(frames, surface) {
  console.log('rating-submit ' + surface + ' ' + JSON.stringify(frames));
  const first = frames[0];
  const last = frames.at(-1);
  assert.ok(first.height - last.height > 5, surface + ' height must shrink');
  assert.equal(last.height, 0, surface + ' must close the editor after submission');
  assert.ok(frames.every(frame => Math.abs(frame.anchor - first.anchor) <= 1.5), surface + ' must preserve the anchor');
}

export default {
  name: 'plugin-rating', entry: './fixture.tsx', viewport: { width: 800, height: 1000 },
  real: 'PluginReviewEditorForm, PluginReviewsSection, MarketPluginCard, both plugin detail views and shared usage metadata.',
  notCovered: '验收样本：评价与安装均为中性 fixture；不验证真实账号、Main IPC、服务端数据库或真实插件调用。',
  stubs: {
    'src/renderer/contexts/AuthContext': `export const useAuth = () => ({ mode: 'cloud', dataOwnerId: 'fixture-owner', dataOwnerGeneration: 1, isAuthenticated: true, user: { id: 'fixture-owner', membershipKind: 'personal' } }); export const useOptionalAuthUser = () => null; export const useOptionalAuthDeviceId = () => 'fixture'; export const useOptionalDataOwnerGeneration = () => 1;`,
  },
  cases: {
    default: { about: 'Installed detail, previous review, explicit editing.' },
    ...Object.fromEntries(['list', 'market', 'installed', 'empty'].map(mode => [`${mode}-narrow`, { about: '320px minimum column: ' + mode, viewport: { width: 320, height: 1000 } }])),
    list: { about: 'Two-line cards without per-row review requests.' },
    market: { about: 'Uninstalled marketplace detail reads public reviews without allowing submission.' },
    installed: { about: 'Installed detail, previous review, explicit editing.' },
    ...Object.fromEntries(['market', 'installed'].flatMap(mode => [
      [`${mode}-detail`, { about: `${mode}: real detail hero and review tab round trip.` }],
      [`${mode}-detail-narrow`, { about: `${mode}: same detail round trip at 320px.`, viewport: { width: 320, height: 1000 } }],
    ])),
    'installed-paged': { about: 'Two-column detail with independent, automatic loading by cursor.' },
    'installed-paged-narrow': { about: 'Stacked detail and automatic loading at 320px.', viewport: { width: 320, height: 1000 } },
    'account-free': { about: 'An installed plugin shows public reviews and a sign-in hint without a write form.' },
    'account-free-narrow': { about: 'The same account-free review panel at 320px.', viewport: { width: 320, height: 860 } },
    empty: { about: 'No ratings: hide the top score and allow the installed plugin’s first review.' },
    shortcut: { about: 'Open an installed plugin and write a short review from its reviews tab.' },
    'shortcut-narrow': { about: 'Open the reviews tab through plugin details at 320px.', viewport: { width: 320, height: 860 } },
    'shortcut-update-narrow': { about: 'Management, chat and update actions fit in a 320px row.', viewport: { width: 320, height: 860 } },
    ...Object.fromEntries(['pending-review', 'rejected-review'].flatMap(mode => [
      [mode, { about: 'Visible only to the author with its moderation status and a prefilled editor.' }],
      [`${mode}-narrow`, { about: 'The same private review at 320px.', viewport: { width: 320, height: 860 } }],
    ])),
  },
  async check(page, ui) {
    const mode = ui.case === 'default' ? 'installed' : ui.case.replace(/-narrow$/, '').replace(/-detail$/, '');
    const count = ['empty', 'rejected-review'].includes(mode) ? 0
      : ['shortcut', 'account-free', 'pending-review'].includes(mode) ? 1 : 5;
    const tab = count ? await ui.t('settings.ghosts.reviews.tabWithCount', { count }) : await ui.t('settings.ghosts.reviews.tab');
    if (mode === 'installed' && !ui.case.endsWith('-detail') && !ui.case.endsWith('-narrow')) await page.emulateMedia({ reducedMotion: 'no-preference' });
    const counters = () => page.evaluate(() => window.__ratingFixture);
    if (mode === 'shortcut' || mode === 'shortcut-update') {
      const row = page.locator('.plugin-installed-row');
      await row.hover();
      const shortcut = row.getByRole('button', { name: await ui.t('settings.ghosts.reviews.reviewPlugin', { name: 'Search' }), exact: true });
      assert.equal(await shortcut.count(), 0);
      await row.focus();
      assert.ok(await row.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
      assert.deepEqual(await counters(), { target: 0, mine: 0, writes: 0, public: 0 });
      await ui.capture('shortcut');
      if (mode === 'shortcut-update') return;
      await row.press('Enter');
      const reviews = page.getByRole('tab', { name: tab, exact: true });
      await reviews.waitFor();
      assert.equal(await reviews.getAttribute('aria-selected'), 'false');
      await reviews.click();
      const panel = page.getByRole('tabpanel', { name: tab, exact: true });
      const stars = panel.getByRole('radio');
      await stars.last().waitFor();
      assert.equal(await stars.count(), 5);
      const input = panel.getByRole('textbox');
      assert.equal(await input.getAttribute('placeholder'), await ui.t('settings.ghosts.reviews.howWasIt'));
      assert.equal(await panel.getByRole('switch').count(), 0);
      await ui.capture('first-rating');
      await stars.nth(2).click();
      await input.waitFor();
      assert.equal(await input.inputValue(), '');
      assert.equal(await stars.nth(2).getAttribute('aria-checked'), 'true');
      assert.equal(await panel.getByRole('switch').getAttribute('aria-checked'), 'true');
      const privacy = panel.getByText(await ui.t('settings.ghosts.reviews.anonymousToggle'), { exact: true });
      assert.ok(await privacy.evaluate(node => node.getBoundingClientRect().width > 1), 'Show the anonymous label next to the switch');
      assert.ok(await input.evaluate(node => node.scrollHeight <= node.clientHeight + 1), 'Show the complete writing prompt');
      assert.ok(await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
      assert.deepEqual(await counters(), { target: 1, mine: 1, writes: 0, public: 1 });
      await ui.capture('first-comment');
      await input.fill('搜索时可以保留筛选条件。');
      await panel.getByRole('button', { name: await ui.t('settings.ghosts.reviews.submit'), exact: true }).click();
      const saved = panel.getByRole('article', { name: await ui.t('settings.ghosts.reviews.mine'), exact: true });
      await saved.getByText('搜索时可以保留筛选条件。', { exact: true }).waitFor();
      await saved.getByText(await ui.t('settings.ghosts.reviews.moderationPending'), { exact: true }).waitFor();
      const published = panel.getByRole('region', { name: await ui.t('settings.ghosts.reviews.all'), exact: true });
      await published.getByRole('article').waitFor();
      assert.equal(await published.getByText('搜索时可以保留筛选条件。', { exact: true }).count(), 0);
      assert.equal((await counters()).writes, 1);
      await ui.capture('saved-review');
      return;
    }
    if (mode === 'account-free') {
      await page.getByRole('tab', { name: tab, exact: true }).click();
      const panel = page.getByRole('tabpanel', { name: tab, exact: true });
      await panel.getByRole('article').waitFor();
      await panel.getByText(await ui.t('settings.ghosts.reviews.signIn'), { exact: true }).waitFor();
      assert.equal(await panel.getByRole('alert').count(), 0);
      assert.equal(await panel.getByRole('button', { name: await ui.t('settings.ghosts.reviews.action'), exact: true }).count(), 0);
      assert.equal((await counters()).mine, 0);
      assert.ok(await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
      await ui.capture('public-reviews');
      return;
    }
    if (mode === 'pending-review' || mode === 'rejected-review') {
      const pending = mode === 'pending-review';
      await page.getByRole('tab', { name: tab, exact: true }).click();
      const panel = page.getByRole('tabpanel', { name: tab, exact: true });
      const mine = panel.getByRole('article', { name: await ui.t('settings.ghosts.reviews.mine'), exact: true });
      const status = await ui.t(pending ? 'settings.ghosts.reviews.moderationPending' : 'settings.ghosts.reviews.moderationRejected');
      await mine.getByText(status, { exact: true }).waitFor();
      const text = await mine.locator('p[dir="auto"]').textContent();
      assert.ok(text);
      const publicList = panel.getByRole('region', { name: await ui.t('settings.ghosts.reviews.all') });
      if (pending) {
        await publicList.getByRole('article').waitFor();
        assert.equal(await publicList.getByText(text, { exact: true }).count(), 0);
        assert.equal(await publicList.getByRole('article').count(), 1);
      } else {
        await panel.getByText(await ui.t('settings.ghosts.reviews.noPublicReviews'), { exact: true }).waitFor();
        assert.equal(await publicList.count(), 0);
      }
      assert.ok(await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
      await ui.capture('my-review');
      await panel.getByRole('button', { name: await ui.t('settings.ghosts.reviews.edit'), exact: true }).click();
      const input = panel.getByRole('textbox');
      await input.waitFor();
      await panel.getByText(status, { exact: true }).waitFor();
      assert.equal(await input.inputValue(), text);
      assert.equal(await mine.count(), 0);
      assert.ok(await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
      assert.equal((await counters()).writes, 0);
      await ui.capture('editor');
      return;
    }
    if (ui.case.includes('-detail')) {
      const installed = mode === 'installed';
      const hero = page.locator('.plugin-detail-hero-container');
      const reviewPage = page.getByRole('tabpanel', { name: tab, exact: true });
      const entry = page.getByRole('tab', { name: tab, exact: true });
      const details = page.getByRole('tab', { name: await ui.t('settings.ghosts.market.details'), exact: true });
      const record = page.getByRole('heading', { name: await ui.t('settings.ghosts.detail.recordTitle'), exact: true });
      const edit = page.getByRole('button', { name: await ui.t('settings.ghosts.reviews.edit'), exact: true });
      const action = installed ? hero.getByRole('switch')
        : hero.getByRole('button', { name: await ui.t('settings.ghosts.market.install'), exact: true });
      const score = hero.getByRole('button', { name: await ui.t('settings.ghosts.reviews.score', { value: '3.0', count: 5 }) });
      const permissions = page.locator('summary').filter({ hasText: await ui.t('settings.ghosts.detail.permissionsTitle') });
      const verifyFrame = async () => {
        await page.getByRole('button', { name: await ui.t('settings.ghosts.detail.backToList'), exact: true }).waitFor();
        await hero.getByRole('heading', { name: 'Search', exact: true }).waitFor();
        assert.ok(await action.isEnabled());
        assert.equal(await page.getByRole('main').evaluate(node => node.scrollWidth <= node.clientWidth + 1), true);
        const facts = await hero.locator('dt').allTextContents();
        const expected = await Promise.all(['heroDownloads', 'heroWeeklyUsage', 'infoVersion', 'heroLatestUpdate']
          .map(key => ui.t('settings.ghosts.detail.' + key)));
        expected.splice(1, 0, await ui.t('settings.ghosts.reviews.rating'));
        assert.ok(await score.isEnabled());
        assert.deepEqual(facts, expected);
      };
      await record.waitFor();
      await verifyFrame();
      const identity = await hero.locator('.plugin-detail-identity').elementHandle();
      assert.equal(await page.getByRole('tablist').count(), 1);
      assert.deepEqual(await counters(), { target: 0, mine: 0, writes: 0, public: 0 });
      await ui.capture('about');
      const permissionsOpen = () => permissions.evaluate(node => node.parentElement.open);
      const previousChoice = await permissionsOpen();
      await permissions.click();
      assert.equal(await permissionsOpen(), !previousChoice);
      const opener = installed ? entry : score;
      const source = await page.getByRole('main').elementHandle();
      const scrollTop = await opener.evaluate(node => {
        const root = node.closest('main');
        root.scrollTop = 24;
        return root.scrollTop;
      });
      await opener.evaluate(node => node.click());
      await reviewPage.waitFor();
      await page.getByText(await ui.t('settings.ghosts.reviews.anonymousAuthor'), { exact: true }).waitFor();
      assert.ok(await identity.evaluate(node => node.isConnected && node.getClientRects().length > 0));
      assert.ok(await action.isEnabled());
      const distribution = await reviewPage.getByRole('group', { name: await ui.t('settings.ghosts.reviews.distribution') }).boundingBox();
      const reviews = await reviewPage.getByRole('region', { name: await ui.t('settings.ghosts.reviews.all') }).boundingBox();
      if (ui.case.includes('narrow')) assert.ok(reviews.y >= distribution.y + distribution.height);
      else assert.ok(reviews.x >= distribution.x + distribution.width);
      assert.equal(await record.count(), 0);
      assert.equal(await reviewPage.evaluate(node => node.scrollWidth <= node.clientWidth + 1), true);
      assert.equal((await counters()).mine > 0, installed);
      assert.equal((await counters()).public, 1);
      assert.equal(await edit.count(), installed ? 1 : 0);
      await ui.capture('reviews');
      if (installed) {
        await edit.click();
        const form = page.getByRole('radiogroup');
        await form.getByRole('radio', { checked: true }).waitFor();
        await page.getByRole('button', { name: await ui.t('settings.ghosts.reviews.cancel'), exact: true }).click();
      }
      await details.click();
      await record.waitFor();
      await verifyFrame();
      assert.ok(await details.evaluate(node => document.activeElement === node));
      assert.equal(await source.evaluate(node => node.scrollTop), scrollTop);
      assert.equal(await permissionsOpen(), !previousChoice);
      await entry.focus();
      await entry.press('Enter');
      await reviewPage.waitFor();
      await entry.press('ArrowLeft');
      await record.waitFor();
      assert.ok(await details.evaluate(node => document.activeElement === node));
      assert.equal((await counters()).writes, 0);
      return;
    }
    if (mode === 'list') {
      assert.deepEqual(await counters(), { target: 0, mine: 0, writes: 0, public: 0 });
      return;
    }
    await page.getByRole('tab', { name: tab, exact: true }).click();
    if (mode !== 'empty') await page.getByRole('region', { name: await ui.t('settings.ghosts.reviews.all'), exact: true }).waitFor();
    if (ui.case.startsWith('installed-paged')) {
      const list = page.getByRole('region', { name: await ui.t('settings.ghosts.reviews.all'), exact: true });
      await list.locator('article').nth(19).waitFor({ state: 'attached' });
      assert.equal(await list.locator('article').count(), 20);
      assert.equal((await counters()).public, 1);
      await ui.capture('rating-list');
      const first = await list.locator('article').first().elementHandle();
      const before = await list.boundingBox();
      const offset = await list.evaluate(node => { node.scrollTop = node.scrollHeight; return node.scrollTop; });
      await list.locator('article').nth(24).waitFor({ state: 'attached' });
      assert.equal(await list.locator('article').count(), 25);
      assert.equal((await counters()).public, 2);
      assert.equal((await list.boundingBox()).height, before.height);
      assert.ok(Math.abs(await list.evaluate(node => node.scrollTop) - offset) < 1);
      assert.ok(await first.evaluate(node => node.isConnected));
      await ui.capture('rating-list-next-page');
      return;
    }
    if (mode === 'installed') await page.getByRole('article', { name: await ui.t('settings.ghosts.reviews.mine'), exact: true }).waitFor();
    assert.equal(await page.getByRole('heading', { name: await ui.t('settings.ghosts.reviews.mine'), exact: true }).count(), mode === 'installed' ? 1 : 0);
    await ui.capture('reviews');
    if (mode === 'installed') {
      await page.getByRole('button', { name: await ui.t('settings.ghosts.reviews.edit'), exact: true }).click();
      await page.locator('textarea').waitFor();
      await ui.capture('edit-mine');
      const row = page.getByRole('radiogroup');
      await row.getByRole('radio').nth(3).click();
      await row.getByRole('radio').last().click();
      await row.locator('.plugin-review-sparks').waitFor({ state: 'detached' });
      assert.equal(await row.locator('.plugin-review-star-icon').evaluateAll(stars =>
        new Set(stars.map(star => getComputedStyle(star).fill)).size), 1);
      await page.getByText(await ui.t('settings.ghosts.reviews.mood5'), { exact: true }).waitFor();
      assert.equal((await counters()).writes, 0);
      await ui.capture('edit-mine-five-stars');
      await page.getByRole('switch', { name: await ui.t('settings.ghosts.reviews.anonymousToggle'), exact: true }).click();
      await page.locator('textarea').hover();
      await page.getByRole('switch', { name: await ui.t('settings.ghosts.reviews.anonymousToggle'), exact: true }).hover();
      await page.getByRole('tooltip').filter({ hasText: await ui.t('settings.ghosts.reviews.publicName', { name: 'Example User' }) }).waitFor();
      await ui.capture('named-preview');
      if (ui.case === 'installed') {
        const anchor = page.getByRole('region', { name: await ui.t('settings.ghosts.reviews.all'), exact: true });
        const detailScroller = await anchor.evaluateHandle(node => {
          const scroller = node.closest('.plugin-motion-root');
          scroller.style.maxHeight = '380px';
          const tail = document.createElement('div');
          tail.style.height = '420px';
          node.closest('section').append(tail);
          return scroller;
        });
        const frames = await submitTrace(row, anchor, detailScroller, () => page.locator('textarea').press('Enter'));
        checkSubmitTrace(frames, 'detail');
        await page.getByText(await ui.t('settings.ghosts.reviews.sent'), { exact: true }).waitFor();
        assert.equal((await counters()).writes, 1);
      }
    } else if (mode === 'empty') {
      await page.getByRole('radio').first().waitFor();
      assert.equal(await page.getByRole('radio').count(), 5);
      await page.getByRole('button', { name: await ui.t('settings.ghosts.reviews.action'), exact: true }).click();
      await page.locator('textarea').waitFor();
      assert.ok(await page.locator('textarea').evaluate(node => document.activeElement === node));
      assert.equal((await counters()).writes, 0);
      assert.equal(await page.getByRole('button', { name: await ui.t('settings.ghosts.reviews.submit'), exact: true }).isDisabled(), true);
      await ui.capture('first-review');
    }
  },
};

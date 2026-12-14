import assert from 'node:assert/strict';

async function submitTrace(row, anchor, scroller, press) {
  await anchor.evaluate((node, scroller) => {
    scroller.scrollTop += node.getBoundingClientRect().top - scroller.getBoundingClientRect().top - scroller.clientHeight * 0.72;
  }, scroller);
  await row.evaluate((node, { anchor, scroller }) => {
    const collapse = node.closest('.plugin-review-collapse');
    const panel = collapse?.parentElement.matches('[data-review-closing], .plugin-review-motion') ? collapse.parentElement : collapse;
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
  assert.ok(frames.filter(frame => frame.height < first.height - 1 && frame.height > last.height + 1).length > 2,
    surface + ' must show intermediate panel heights');
  assert.ok(frames.every(frame => Math.abs(frame.anchor - first.anchor) <= 1.5), surface + ' must preserve the anchor');
}

export default {
  name: 'plugin-rating', entry: './fixture.tsx', viewport: { width: 800, height: 1000 },
  real: 'GhostSummonCard, PluginReviewEditor, PluginReviewsSection, MarketPluginCard, both plugin detail views and shared usage metadata.',
  notCovered: '验收样本：评价与安装均为中性 fixture；不验证真实账号、Main IPC、服务端数据库或真实插件调用。',
  stubs: {
    'src/renderer/contexts/AuthContext': `export const useAuth = () => ({ mode: 'cloud', dataOwnerId: 'fixture-owner', dataOwnerGeneration: 1, isAuthenticated: true, user: { id: 'fixture-owner', membershipKind: 'personal' } }); export const useOptionalAuthUser = () => null; export const useOptionalAuthDeviceId = () => 'fixture'; export const useOptionalDataOwnerGeneration = () => 1;`,
  },
  cases: {
    default: { about: 'Running installed plugin with an on-demand review editor.' },
    ...Object.fromEntries(['card', 'multi', 'list', 'market', 'installed', 'empty'].map(mode => [`${mode}-narrow`, { about: '320px minimum column: ' + mode, viewport: { width: 320, height: 1000 } }])),
    card: { about: 'Running installed plugin, hollow entry and on-demand review editor.' },
    'card-motion': { about: 'Scatter, selection wave and acknowledged return.' },
    'card-submit': { about: 'Stars-only keyboard submission preserves the followed content in a scrollable conversation.' },
    'card-reduced': { about: 'Opacity-only review motion under reduced motion.' },
    'card-loading': { about: 'A delayed review read keeps editor geometry stable and never shows an empty draft.' },
    'card-loading-narrow': { about: '320px delayed editor read.', viewport: { width: 320, height: 1000 } },
    multi: { about: 'Multiple installed plugins keep their version and draft separate.' },
    list: { about: 'Scores next to download counts; no per-row review request.' },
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
    shortcut: { about: 'Jump from the installed row to a first rating and write a short review.' },
    'shortcut-narrow': { about: 'Installed review shortcut and editor at 320px.', viewport: { width: 320, height: 860 } },
    'shortcut-update-narrow': { about: 'Review, management, chat and update actions fit in a 320px row.', viewport: { width: 320, height: 860 } },
    ...Object.fromEntries(['pending-review', 'rejected-review'].flatMap(mode => [
      [mode, { about: 'Visible only to the author with its moderation status and a prefilled editor.' }],
      [`${mode}-narrow`, { about: 'The same private review at 320px.', viewport: { width: 320, height: 860 } }],
    ])),
  },
  async check(page, ui) {
    const mode = ui.case === 'default' || ui.case === 'card-submit' ? 'card' : ui.case.replace(/-narrow$/, '').replace(/-(loading|motion|reduced|detail)$/, '');
    if (ui.case === 'card-submit' || ui.case === 'installed') await page.emulateMedia({ reducedMotion: 'no-preference' });
    const counters = () => page.evaluate(() => window.__ratingFixture);
    if (mode === 'shortcut' || mode === 'shortcut-update') {
      const row = page.locator('.plugin-installed-row');
      await row.hover();
      const shortcut = row.getByRole('button', { name: await ui.t('settings.ghosts.reviews.reviewPlugin', { name: 'Search' }), exact: true });
      await shortcut.focus();
      assert.ok(await row.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
      assert.deepEqual(await counters(), { target: 0, mine: 0, writes: 0, public: 0 });
      await ui.capture('shortcut');
      if (mode === 'shortcut-update') return;
      await shortcut.press('Enter');
      const panel = page.getByRole('tabpanel', { name: await ui.t('settings.ghosts.reviews.tab'), exact: true });
      const stars = panel.getByRole('radio');
      await stars.last().waitFor();
      assert.equal(await stars.count(), 5);
      assert.equal(await panel.getByRole('textbox').count(), 0);
      await ui.capture('first-rating');
      await stars.nth(2).click();
      const input = panel.getByRole('textbox');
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
      await panel.getByText('搜索时可以保留筛选条件。', { exact: true }).waitFor();
      assert.equal((await counters()).writes, 1);
      await ui.capture('saved-review');
      return;
    }
    if (mode === 'account-free') {
      const tab = await ui.t('settings.ghosts.reviews.tab');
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
      const tab = await ui.t('settings.ghosts.reviews.tab');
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
      const reviewTitle = await ui.t('settings.ghosts.reviews.title');
      const reviewLabel = await ui.t('settings.ghosts.reviews.tab');
      const reviewPage = page.getByRole('tabpanel', { name: reviewLabel, exact: true });
      const entry = page.getByRole('tab', { name: reviewLabel, exact: true });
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
        await edit.click();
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
    if (['card', 'multi'].includes(mode)) {
      assert.equal((await counters()).mine, 0);
      const entrance = page.getByRole('button', { name: await ui.t('settings.ghosts.reviews.open'), exact: true });
      if (ui.case === 'card-submit') {
        await entrance.click();
        const row = page.getByRole('radiogroup');
        const update = page.getByRole('button', { name: await ui.t('settings.ghosts.reviews.update'), exact: true });
        await row.getByRole('radio', { checked: true }).waitFor();
        await page.locator('.plugin-review-flight').waitFor({ state: 'detached' });
        assert.ok(await update.isDisabled());
        const muted = await update.evaluate(node => getComputedStyle(node, '::before').backgroundColor);
        await ui.capture('submit-disabled');
        const fourth = row.getByRole('radio').nth(3);
        await fourth.click();
        assert.ok(await update.isEnabled());
        await page.waitForFunction(({ node, muted }) => getComputedStyle(node, '::before').backgroundColor !== muted,
          { node: await update.elementHandle(), muted });
        await row.evaluate(node => Promise.allSettled(node.getAnimations({ subtree: true }).map(animation => animation.finished)));
        await ui.capture('submit-enabled');
        const cardScroller = await page.locator('button:has(.plugin-review-trigger-glyph)').evaluateHandle(node => {
          const card = node.closest('.plugin-review-trigger-row').parentElement;
          const scroller = card.parentElement;
          scroller.style.cssText += ';max-height:245px;overflow-y:auto';
          const head = document.createElement('div');
          head.style.height = '330px';
          card.before(head);
          const tail = document.createElement('div');
          tail.style.height = '300px';
          card.after(tail);
          return scroller;
        });
        const disclosure = page.locator('button:has(.plugin-review-trigger-glyph)');
        const frames = await submitTrace(row, disclosure, cardScroller, () => update.evaluate(button => button.click()));
        checkSubmitTrace(frames, 'card');
        assert.equal((await counters()).writes, 1);
        await disclosure.evaluate((node, scroller) => {
          scroller.scrollTop += node.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 35;
        }, cardScroller);
        const snapshots = await disclosure.evaluate(async (button, scroller) => {
          const read = () => ({ scroll: scroller.scrollTop, header: button.getBoundingClientRect().top });
          const samples = [];
          for (let cycle = 0; cycle < 2; cycle++) {
            for (const expanded of ['true', 'false']) {
              const before = read();
              button.click();
              const frames = await new Promise(resolve => {
                const frames = [];
                const end = performance.now() + 340;
                const tick = time => {
                  frames.push(read());
                  if (time < end) requestAnimationFrame(tick);
                  else resolve(frames);
                };
                requestAnimationFrame(tick);
              });
              samples.push({ expanded, actual: button.getAttribute('aria-expanded'), before, frames });
            }
          }
          return samples;
        }, cardScroller);
        for (const { expanded, actual, before, frames } of snapshots) {
          assert.equal(actual, expanded);
          const drift = Math.max(...frames.map(frame => Math.abs(frame.header - before.header)));
          assert.ok(drift <= 1.5, `review toggle expanded=${expanded} moved the entrance by ${drift}px`);
        }
        assert.equal((await counters()).writes, 1);
        return;
      }
      if (ui.case === 'card-motion' || ui.case === 'card-reduced') {
        const reduced = ui.case === 'card-reduced';
        await page.emulateMedia({ reducedMotion: reduced ? 'reduce' : 'no-preference' });
        const button = page.locator('button:has(.plugin-review-trigger-glyph)');
        const flight = button.locator('.plugin-review-flight');
        const satellites = flight.locator('.plugin-review-satellite');
        const seek = async (selector, time) => page.evaluate(({ selector, time }) => {
          const animations = [...document.querySelectorAll(selector)]
            .flatMap(element => element.getAnimations({ subtree: true }));
          for (const animation of new Set(animations)) {
            animation.pause();
            animation.currentTime = time;
          }
          return [...new Set(animations)].length;
        }, { selector, time });
        await entrance.click();
        await flight.waitFor();
        assert.equal(await satellites.count(), reduced ? 0 : 5);
        const dialog = page.getByRole('form').filter({ has: page.getByRole('radiogroup') });
        const row = dialog.getByRole('radiogroup');
        const flightSample = () => satellites.evaluateAll(nodes => nodes.map(node => {
          const style = getComputedStyle(node);
          const box = node.getBoundingClientRect();
          const anchor = node.parentElement.getBoundingClientRect();
          return {
            x: box.x - anchor.x, y: box.y - anchor.y,
            alpha: Number(style.opacity), direction: style.animationDirection.split(',')[0],
            delay: Math.round(parseFloat(style.animationDelay) * 1000),
          };
        }));
        let outbound;
        if (!reduced) {
          assert.equal(await seek('.plugin-review-flight', 112), 10);
          outbound = await flightSample();
          assert.deepEqual(outbound.map(star => star.delay), [0, 22, 44, 66, 88]);
          assert.ok(outbound.every(star => star.direction === 'normal'));
          await ui.capture('stars-outbound');
        }
        await flight.waitFor({ state: 'detached' });
        assert.equal(await row.getAttribute('data-five-entered'), null);
        const echo = row.locator('.plugin-review-five-echo');
        assert.equal(await echo.count(), 0);
        const colors = () => row.locator('.plugin-review-star-icon').evaluateAll(nodes => nodes.map(node => {
          const style = getComputedStyle(node);
          return { fill: style.fill, glow: style.filter };
        }));
        const prefilled = await colors();
        assert.ok(prefilled.every(star => !star.fill.startsWith('url(')));
        assert.equal(new Set(prefilled.map(star => star.fill)).size, 5);
        assert.ok(prefilled.every(star => star.glow !== 'none'));
        const stars = dialog.getByRole('radio');
        await stars.nth(3).click();
        assert.ok((await colors()).every(star => star.glow === 'none'));
        await stars.last().click();
        assert.equal(await stars.last().getAttribute('aria-checked'), 'true');
        assert.equal(await row.getAttribute('data-five-entered'), reduced ? null : 'true');
        assert.equal(await echo.count(), reduced ? 0 : 1);
        if (!reduced) {
          assert.equal(await seek('.plugin-review-five-echo', 135), 1);
          assert.equal(await seek('.plugin-review-color', 135), 5);
          assert.ok(Number(await echo.locator('circle').evaluate(node => getComputedStyle(node).opacity)) > 0);
          assert.notDeepEqual(await colors(), prefilled);
          await ui.capture('five-star-echo');
          await row.evaluate(node => {
            for (const animation of node.getAnimations({ subtree: true })) {
              if (animation.playState === 'paused') animation.play();
            }
          });
          await echo.waitFor({ state: 'detached' });
          await stars.last().click();
          assert.equal(await echo.count(), 0);
        }
        assert.deepEqual(await colors(), prefilled);
        assert.equal((await counters()).writes, 0);
        await ui.capture('five-stars');
        await dialog.getByRole('textbox').fill('Keyboard submission');
        await dialog.getByRole('textbox').press('Shift+Enter');
        assert.equal(await dialog.getByRole('textbox').inputValue(), 'Keyboard submission\n');
        await dialog.getByRole('textbox').press('Enter');
        const saved = button.locator('[data-review-flight="saved"].plugin-review-flight');
        await saved.waitFor();
        assert.equal((await counters()).writes, 1);
        assert.equal(await saved.locator('.plugin-review-saved-arc').count(), reduced ? 0 : 1);
        if (!reduced) {
          assert.equal(await seek('.plugin-review-flight', 148), 12);
          const inbound = await flightSample();
          assert.deepEqual(inbound.map(star => star.delay), [88, 66, 44, 22, 0]);
          assert.ok(inbound.every(star => star.direction === 'reverse'));
          assert.ok(inbound.every((star, index) =>
            Math.hypot(star.x - outbound[index].x, star.y - outbound[index].y) < 1
            && Math.abs(star.alpha - outbound[index].alpha) < 0.01), JSON.stringify({ outbound, inbound }));
          await ui.capture('stars-inbound');
          assert.equal(await seek('.plugin-review-flight', 310), 12);
          await ui.capture('saved-seal');
        }
        await flight.waitFor({ state: 'detached' });
        assert.equal(await button.getAttribute('aria-expanded'), 'false');
        assert.equal(await button.locator('svg').getAttribute('fill'), 'none');
        return;
      }
      if (mode === 'card') {
        await page.emulateMedia({ reducedMotion: 'no-preference' });
        await entrance.evaluate(button => {
          window.__ratingExpansion = new Promise(resolve => button.addEventListener('click', () => {
            const start = performance.now(), heights = [];
            const sample = now => {
              heights.push(button.parentElement.nextElementSibling?.getBoundingClientRect().height ?? 0);
              if (now - start < 320) requestAnimationFrame(sample);
              else resolve(heights);
            };
            requestAnimationFrame(sample);
          }, { once: true }));
        });
      }
      await entrance.click();
      if (mode === 'card') {
        const heights = await page.evaluate(() => window.__ratingExpansion);
        const fullHeight = Math.max(...heights);
        assert.ok(heights.filter(height => height > 1 && height < fullHeight - 1).length >= 2,
          `Expected intermediate expansion frames, got ${heights.join(',')}`);
      }
      let loadingHeight;
      if (ui.case.includes('-loading')) {
        const form = page.locator('form[aria-label]').last();
        await form.getByRole('status').waitFor();
        assert.equal(await page.getByRole('textbox').count(), 0);
        loadingHeight = (await form.boundingBox()).height;
        await ui.capture('loading');
        await page.evaluate(() => window.__ratingFinishMine());
      }
      await page.locator('textarea').waitFor();
      await page.getByRole('button', { name: await ui.t('settings.ghosts.reviews.update'), exact: true }).waitFor();
      if (loadingHeight !== undefined) {
        const loadedHeight = (await page.locator('form[aria-label]').last().boundingBox()).height;
        assert.ok(Math.abs(loadedHeight - loadingHeight) < 1, `loading ${loadingHeight}px -> loaded ${loadedHeight}px`);
      }
      assert.equal(await page.getByText(await ui.t('chat.ghostSummon.semanticNote'), { exact: true }).count(), 0);
      const initialStars = await page.getByRole('radiogroup').evaluate(group => {
        const radios = [...group.querySelectorAll('[role="radio"]')];
        return { selected: radios.findIndex(radio => radio.getAttribute('aria-checked') === 'true') + 1,
          filled: radios.filter(radio => { const style = getComputedStyle(radio.querySelector('.plugin-review-star-icon')); return style.fill === style.color || style.filter !== 'none'; }).length };
      });
      assert.equal(initialStars.filled, initialStars.selected, 'Loaded rating must appear filled immediately');
      await page.waitForFunction(() => {
        const toggle = document.querySelector('form [role="switch"]');
        return toggle?.dataset.state === 'checked' && getComputedStyle(toggle).backgroundColor !== 'rgba(0, 0, 0, 0)';
      });
      await ui.capture('editor');
      const fifthStar = page.getByRole('radio', { name: await ui.t('settings.ghosts.reviews.stars', { count: 5 }), exact: true });
      const checkedBefore = await page.getByRole('radio', { checked: true }).getAttribute('aria-label');
      await fifthStar.hover();
      await page.waitForFunction(() => [...document.querySelectorAll('[role="radio"] .plugin-review-star-icon')].every(star => { const style = getComputedStyle(star); return style.fill === style.color || style.filter !== 'none'; }));
      assert.equal(await page.getByRole('radio', { checked: true }).getAttribute('aria-label'), checkedBefore);
      assert.equal((await counters()).writes, 0);
      await ui.capture('star-preview');
      await page.locator('textarea').hover();
      assert.equal(await page.getByRole('radio', { checked: true }).getAttribute('aria-label'), checkedBefore);
      const anonymous = page.getByRole('switch', { name: await ui.t('settings.ghosts.reviews.anonymousToggle'), exact: true });
      await anonymous.click();
      await page.locator('textarea').hover();
      await page.getByRole('switch', { name: await ui.t('settings.ghosts.reviews.anonymousToggle'), exact: true }).hover();
      await page.getByRole('tooltip').filter({ hasText: await ui.t('settings.ghosts.reviews.publicName', { name: 'Example User' }) }).waitFor();
      assert.equal(await anonymous.getAttribute('data-state'), 'unchecked');
      assert.notEqual(await anonymous.evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)');
      await ui.capture('named-preview');
      if (mode === 'multi') {
        await page.getByRole('button', { name: 'Repository', exact: true }).click();
        await page.getByText('v2.0.0', { exact: true }).waitFor();
        await ui.capture('second-plugin');
      }
      return;
    }
    await page.getByRole('tab', { name: await ui.t('settings.ghosts.reviews.tab'), exact: true }).click();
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
    assert.equal(await page.getByRole('heading', { name: await ui.t('settings.ghosts.reviews.mine'), exact: true }).count(), 0);
    if (mode === 'installed') await page.getByRole('article').first().waitFor();
    await ui.capture('reviews');
    if (mode === 'installed') {
      await page.getByRole('button', { name: await ui.t('settings.ghosts.reviews.edit'), exact: true }).click();
      await page.locator('textarea').waitFor();
      await ui.capture('edit-mine');
      const row = page.getByRole('radiogroup');
      await row.getByRole('radio').nth(3).click();
      await row.getByRole('radio').last().click();
      await row.locator('.plugin-review-five-echo').waitFor({ state: 'detached' });
      assert.equal(await row.locator('.plugin-review-star-icon').evaluateAll(stars =>
        new Set(stars.map(star => getComputedStyle(star).fill)).size), 5);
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

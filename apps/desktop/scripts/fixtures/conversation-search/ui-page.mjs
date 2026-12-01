import assert from 'node:assert/strict';

export default {
  name: 'conversation-search',
  entry: './fixture.tsx',
  viewport: { width: 360, height: 340 },
  real: 'SearchResultsBody, SearchResultRow, SearchResultTaskMenu, SessionTaskMenu, TaskTagDots and theme tokens',
  notCovered: 'Live database search, device-link transport and the mobile native screen',
  stubs: {
    'src/renderer/contexts/AuthContext': {
      partial: 'export const useAuth = () => ({ dataOwnerId: "fixture-owner", isAuthenticated: true }); export const useOptionalAuthDeviceId = () => null; export const useOptionalAuthUser = () => null; export const useOptionalDataOwnerGeneration = () => 0;',
    },
  },
  cases: {
    'pinned-filter': { about: 'Switch between pinned, all projects and a multi-project selection', viewport: { width: 640, height: 480 } },
    'path-highlights': { about: 'Repeated path matches render bounded highlights and keep all path text' },
    default: { about: 'Labels beside short/long search titles; untagged and old-host results' },
    'many-tags': { about: '32 tags must not collapse the title or overflow a narrow result', viewport: { width: 260, height: 440 } },
    narrow: { about: 'Labels stay visible in the narrow sidebar', viewport: { width: 260, height: 340 } },
    'context-menu': { about: 'Right-clicking a searched task opens SessionTaskMenu; companion chats stay excluded', viewport: { width: 420, height: 520 } },
  },
  async check(page, ui) {
    if (ui.case === 'path-highlights') {
      // Browser UI regression on SearchResultsBody: the ordinary preview has one path match.
      // Adjacent hits used to create a mark per letter, and a ninth separated hit exceeded the budget.
      for (const [id, path, expected] of [
        ['adjacent', '/😀/AaAa/İ/AbCd', ['AaAa', 'İ', 'AbC']],
        ['scattered', '/A-a-A-a-A-a-A-a-A/keep-end', ['A', 'a', 'A', 'a', 'A', 'a', 'A', 'a']],
      ]) {
        const row = page.locator(`[data-session-id="${id}"]`);
        const subtitle = row.getByText(path, { exact: true });
        assert.equal(await subtitle.textContent(), path);
        assert.deepEqual(await subtitle.locator('mark').allTextContents(), expected);
        assert.equal(await row.locator('mark').count(), 2 * expected.length);
      }
      return;
    }
    if (ui.case === 'pinned-filter') {
      // Returning to the rail must work even when the search popover is the open dialog.
      const input = page.getByRole('textbox');
      const openSearch = page.getByRole('button', { name: await ui.t('ccAgent.search.open'), exact: true });
      await input.press('Escape');
      await input.waitFor({ state: 'hidden', timeout: 3000 });
      await openSearch.click();
      // Browser UI regression: selecting a project after enabling pins used to keep both checked.
      await page.locator('button[aria-haspopup="menu"]').click();
      const projects = page.locator('[role="menuitem"][aria-haspopup="menu"]')
        .filter({ hasText: await ui.t('ccAgent.sidebar.filterProjectsHeading') });
      const row = page.getByRole('menuitemcheckbox', { name: await ui.t('ccAgent.search.filter.pinnedOnly') });
      assert.equal(await row.count(), 0);
      await projects.hover();
      const all = page.getByRole('menuitemcheckbox', { name: await ui.t('ccAgent.search.filter.allProjects'), exact: true });
      const project = page.getByRole('menuitemcheckbox', { name: /cindy-demo/ });
      const secondProject = page.getByRole('menuitemcheckbox', { name: /design-system/ });
      await row.click({ trial: true });
      const submenu = row.locator('xpath=ancestor::*[@role="menu"][1]');
      assert.equal(await submenu.getByRole('menuitemcheckbox').first().textContent(), await row.textContent());
      const top = (await row.boundingBox()).y;
      await submenu.getByRole('menuitemcheckbox').last().scrollIntoViewIfNeeded();
      assert(await project.evaluate(el => el.parentElement.scrollTop > 0), 'the project list actually scrolled');
      assert.equal((await row.boundingBox()).y, top, 'pinned filter stays at the top while projects scroll');
      await row.click();
      assert.equal(await row.getAttribute('aria-checked'), 'true');
      assert.equal(await all.getAttribute('aria-checked'), 'false');
      assert((await projects.textContent()).includes(await ui.t('ccAgent.sidebar.pinned')));
      await project.click();
      assert.equal(await project.getAttribute('aria-checked'), 'true');
      assert.equal(await all.getAttribute('aria-checked'), 'false');
      assert.equal(await row.getAttribute('aria-checked'), 'false');
      assert(!(await projects.textContent()).includes(await ui.t('ccAgent.sidebar.pinned')));
      await secondProject.click();
      assert.equal(await project.getAttribute('aria-checked'), 'true');
      assert.equal(await secondProject.getAttribute('aria-checked'), 'true');
      await row.click();
      assert.equal(await row.getAttribute('aria-checked'), 'true');
      assert.equal(await project.getAttribute('aria-checked'), 'false');
      assert.equal(await secondProject.getAttribute('aria-checked'), 'false');
      await all.click();
      assert.equal(await all.getAttribute('aria-checked'), 'true');
      assert.equal(await row.getAttribute('aria-checked'), 'false');
      assert.equal(await project.getAttribute('aria-checked'), 'false');
      await row.click();
      await row.press('ArrowLeft');
      await projects.press('Escape');
      const chip = page.getByRole('button', { name: await ui.t('ccAgent.search.filter.removePinned') });
      await input.focus();
      const restingShadow = await chip.evaluate(el => getComputedStyle(el).boxShadow);
      await input.press('Shift+Tab');
      assert(await chip.evaluate(el => el === document.activeElement));
      assert.notEqual(await chip.evaluate(el => getComputedStyle(el).boxShadow), restingShadow,
        'keyboard focus draws a visible ring on the pinned filter');
      await chip.press('Enter');
      assert.equal(await chip.count(), 0);
      assert(await page.getByRole('textbox').evaluate(el => el === document.activeElement));
      await page.locator('button[aria-haspopup="menu"]').click();
      await projects.press('ArrowRight');
      await row.press('Space');
      assert.equal(await row.getAttribute('aria-checked'), 'true');
      await row.press('Space');
      assert.equal(await all.getAttribute('aria-checked'), 'true');
      await row.click();
      assert.equal(await all.getAttribute('aria-checked'), 'false');
      assert.equal(await row.getAttribute('aria-checked'), 'true');
      return;
    }
    if (ui.case === 'context-menu') {
      const companionRow = page.locator('[data-session-id="fixture-companion"]');
      await companionRow.click({ button: 'right', position: { x: 60, y: 16 } });
      assert.equal(await page.getByRole('menu').count(), 0, 'companion canonical chat does not open task menu');

      const taskRow = page.locator('[data-session-id="fixture-0"]');
      await taskRow.click({ button: 'right', position: { x: 80, y: 16 } });
      const menu = page.getByRole('menu');
      await menu.waitFor();
      for (const key of [
        'ccAgent.sidebar.sessionMenu.pin',
        'ccAgent.sidebar.sessionMenu.rename',
        'ccAgent.sidebar.sessionMenu.copySessionLink',
        'ccAgent.sidebar.sessionMenu.openInNewWindow',
        'ccAgent.sidebar.sessionMenu.archived',
        'ccAgent.sidebar.sessionMenu.delete',
      ]) {
        const item = menu.getByRole('menuitem', { name: await ui.t(key), exact: true });
        assert.equal(await item.count(), 1, `task menu shows ${key}`);
      }
      assert.equal(
        await page.locator('body').getAttribute('data-selected-session'),
        null,
        'right-clicking a search result must not trigger navigation',
      );
      return;
    }
    const row = page.locator('[data-session-id="fixture-1"]');
    if (ui.case === 'default') {
      const marks = page.locator('[data-session-id="fixture-0"] mark');
      const highlighted = await marks.evaluateAll(nodes => nodes
        .filter(node => getComputedStyle(node).backgroundColor !== 'rgba(0, 0, 0, 0)')
        .map(node => node.textContent));
      assert(highlighted.includes('Search'), 'the matching title prefix has a visible background');
      assert(highlighted.includes('search'), 'the matching part of the project path is highlighted');
    }
    if (ui.case === 'many-tags') {
      const title = row.locator('span.truncate');
      const box = await title.boundingBox();
      assert(box && box.width >= 96, 'title keeps readable width with 32 tags');
      assert.equal(await row.locator('[aria-label="Tag 31"]').count(), 1);
      const bounds = await row.boundingBox();
      assert(bounds && await row.evaluate(el => el.scrollWidth <= el.clientWidth), 'row does not overflow');
      return;
    }
    for (const name of ['Important', 'Later']) {
      const dot = row.getByLabel(name, { exact: true });
      assert(await dot.isVisible(), `${name} label remains visible`);
      const dotBox = await dot.boundingBox();
      const rowBox = await row.boundingBox();
      assert(dotBox && rowBox && dotBox.x + dotBox.width <= rowBox.x + rowBox.width,
        'labels remain inside the row');
    }
    await row.getByRole('button').click();
    assert.equal(await page.locator('body').getAttribute('data-selected-session'), 'fixture-1');
  },
};

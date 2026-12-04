import assert from 'node:assert/strict';
export default {
  name: 'orca-worker-project',
  entry: './worker-project-fixture.tsx',
  viewport: { width: 560, height: 640 },
  real: 'WorkerProjectField, selection hook, FolderPickerPopover, BranchWorktreeChip, RolePillDropdown, themes, fonts and five locales',
  notCovered:
    'Full Worker creation popover, model/device selection, native folder dialog, filesystem discovery, IPC and actual worktree creation',
  cases: {
    'worker-palette': { about: 'Selected Worker spectrum and uploaded SVG follow the actual pill surface; idle and plain artwork remain unchanged' },
    'worker-model-identity': { about: '360px: source logo, managed route star, remote signal, legacy fallback, plugin identity, status' },
    'worker-model-identity-narrow': { about: '203px: source logo, identity, clipped model without hyphen splitting and four states' },

    'worker-information': {
      about: 'Worker identity, activity, unread, copy, and both list layouts at standard width',
    },
    'worker-information-offline': {
      about: 'An unreachable device replaces list metadata and stale running status',
    },
    'worker-information-narrow': {
      about: 'Bounded rows, uncut identifiers, and scrolling controls inside a 203px sidebar',
      viewport: { width: 300, height: 272 },
    },
    'attention-error': {
      about: 'Idle Worker with unhandled task error in tabs, both menus and collapsed trigger',
    },
    'attention-awaiting': {
      about: 'Waiting confirmation shown as blue trailing dots including collapsed trigger',
    },
    'attention-done': {
      about:
        'Completion unread stays green for unselected Worker and does not aggregate on trigger',
    },
    'attention-narrow-error': { about: 'Error dot in both 203px Worker menus and the tab detail' },
    'attention-narrow-awaiting': { about: 'Needs-action dot in both 203px Worker menus and the tab detail' },
    'attention-narrow-done': { about: 'Unread dot in both 203px Worker menus and the tab detail' },
    default: {
      about:
        'Inherited Lead worktree, new-worktree branch chooser, project search and dirty other project',
    },
    'same-repo': {
      about:
        'Browsing the main checkout preserves that selection; current-project row restores inherited worktree',
    },
    'browse-error': { about: 'Native folder dialog failure leaves the current project usable' },
    missing: { about: 'Missing directory explains why creation cannot continue' },
    empty: { about: 'Empty repository explains why worktree creation is unavailable' },
    detached: {
      about: 'Detached HEAD is displayed as a short SHA and allows choosing a real branch',
    },
    workers: { about: 'Worker project badge appears only for the other project' },
    dialogue: { about: 'Dialogue Lead hides checkbox until a Git project is selected' },
  },
  async ready(page) {
    await page.getByRole('button').first().waitFor();
  },
  async check(page, ui) {
    if (ui.case === 'worker-palette') {
      await checkWorkerPalette(page, ui);
      return;
    }
    if (ui.case.startsWith('worker-model-identity')) {
      await checkModelIdentity(page, ui);
      return;
    }
    if (ui.case === 'worker-information-offline') {
      await checkUnavailableWorker(page, ui);
      return;
    }
    if (ui.case.startsWith('worker-information')) {
      await checkWorkerInformation(page, ui);
      return;
    }
    if (ui.case.startsWith('attention-')) {
      await checkAttention(page, ui);
      return;
    }
    if (ui.case === 'workers') {
      await page.getByRole('button', { name: /frontend/ }).click();
      await page.getByText('design-system', { exact: true }).first().waitFor();
      await ui.capture('worker-project-badge');
      return;
    }
    const current = await ui.t('orca.workerProject.current');
    const checkbox = page.getByRole('checkbox');
    if (ui.case === 'same-repo') {
      await page.getByRole('button', { name: current, exact: true }).click();
      await page
        .getByRole('button', { name: await ui.t('newChat.folderPicker.browseProjectFolder') })
        .click();
      await page
        .getByText(await ui.t('orca.workerProject.direct', { project: 'cindy', branch: 'main' }))
        .waitFor();
      await ui.capture('explicit-main-checkout');
      await page.getByText(await ui.t('orca.workerProject.newWorktree'), { exact: true }).click();
      const sourceBranch = page.getByRole('button', {
        name: await ui.t('newChat.branchChip.label'),
        exact: true,
      });
      assert.equal(await sourceBranch.textContent(), 'main');
      await ui.capture('same-repo-source-branch');
      await page.getByRole('button', { name: 'cindy', exact: true }).click();
      await page.getByRole('button', { name: 'cindy /projects/cindy', exact: true }).click();
      await page.getByRole('button', { name: current, exact: true }).waitFor();
      await ui.capture('restored-inherited-worktree');
      return;
    }
    if (ui.case === 'browse-error') {
      await page.getByRole('button', { name: current, exact: true }).click();
      await page
        .getByRole('button', { name: await ui.t('newChat.folderPicker.browseProjectFolder') })
        .click();
      await page
        .getByRole('alert')
        .getByText(await ui.t('newChat.folderPicker.browseFailed'))
        .waitFor();
      await ui.capture('native-folder-error');
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: current, exact: true }).waitFor();
      assert.equal(
        await page.getByText(await ui.t('ccAgent.common.loading'), { exact: true }).count(),
        0,
      );
      await ui.capture('native-folder-error-dismissed');
      return;
    }
    if (ui.case === 'missing') {
      assert.equal(await checkbox.count(), 0);
      await page
        .getByRole('status')
        .getByText(await ui.t('orca.workerProject.missingDirectory'))
        .waitFor();
      assert.equal(
        await page
          .getByText(
            await ui.t('orca.workerProject.notGit', { directory: '/projects/missing-project' }),
            { exact: true },
          )
          .count(),
        0,
      );
      await ui.capture('missing-directory');
      return;
    }
    if (ui.case === 'empty') {
      assert.equal(await checkbox.count(), 0);
      await page
        .getByText(await ui.t('orca.workerProject.emptyRepo', { directory: '/projects/cindy' }))
        .waitFor();
      await ui.capture('empty-repository');
      return;
    }
    const detachedLabel = await ui.t('orca.workerProject.detachedHead', { sha: 'abcdef01' });
    const sourceLabel = ui.case === 'detached' ? detachedLabel : 'feat/worker-project-picker';
    if (ui.case === 'dialogue') assert.equal(await checkbox.count(), 0);
    else {
      await page.getByText(await ui.t('orca.workerProject.newWorktree'), { exact: true }).click();
      await page
        .getByText(await ui.t('orca.workerProject.splitWarning', { branch: sourceLabel }))
        .waitFor();
      await ui.capture('new-worktree');
      await page
        .getByRole('button', { name: await ui.t('newChat.branchChip.label'), exact: true })
        .click();
      await page.getByRole('option', { name: 'main', exact: true }).waitFor();
      await ui.capture('branches');
      if (ui.case === 'detached') {
        await page.getByRole('option', { name: 'main', exact: true }).click();
        const branchButton = page.getByRole('button', {
          name: await ui.t('newChat.branchChip.label'),
          exact: true,
        });
        assert.equal(await branchButton.textContent(), 'main');
        await ui.capture('detached-pick-branch');
      } else await page.keyboard.press('Escape');
    }
    await page.getByRole('button', { name: current, exact: true }).click();
    await page.getByRole('textbox').waitFor();
    assert.equal(
      await page.getByText(await ui.t('newChat.folderPicker.dialogue'), { exact: true }).count(),
      0,
    );
    assert.equal(
      await page
        .getByRole('button', { name: await ui.t('newChat.folderPicker.removeFromList') })
        .count(),
      0,
    );
    await ui.capture('projects');
    await page.getByRole('textbox').fill('design-system');
    await page.getByText('design-system', { exact: true }).click();
    await page.getByText(await ui.t('orca.workerProject.dirty')).waitFor();
    assert.equal(await checkbox.isChecked(), false, 'project changes reset worktree selection');
    if (ui.case === 'detached') {
      await page
        .getByText(
          await ui.t('orca.workerProject.directDetached', {
            project: 'design-system',
            branch: detachedLabel,
          }),
        )
        .waitFor();
    }
    await ui.capture('other-project');
    await page.getByText(await ui.t('orca.workerProject.newWorktree'), { exact: true }).click();
    const rememberedBranch = page.getByRole('button', {
      name: await ui.t('newChat.branchChip.label'),
      exact: true,
    });
    assert.equal(await rememberedBranch.textContent(), 'release/v2');
    await ui.capture('remembered-source-branch');
  },
};

// Real Worker toolbar/list/detail: source logo from the catalog must take precedence
// over the provider's (different) brand, route and remote marks never stack, and a
// missing source must keep the engine identity. Both menu entries use the same rows.
async function checkModelIdentity(page, ui) {
  const panel = page.getByTestId('identity-panel');
  const t = key => ui.t(`orca.rolePill.${key}`);
  const scroller = panel.getByTestId('worker-tabs-scroller');
  const managed = scroller.getByRole('button', { name: /^researcher/ }).first();
  await managed.locator('[data-route-source-mark]').waitFor();
  assert.equal(await managed.locator('[data-remote-source-mark]').count(), 0);
  // DESIGN §15.14 (2026-12-03): the short pills, not the menus or detail,
  // use the dense artwork, proportional badges and marked-only extra gap.
  // Measure actual browser geometry because jsdom cannot expose CSS gaps.
  const pillChecks = [];
  const measurePill = async (pill, badge) => {
    const dimensions = await pill.locator('[data-worker-source-mark]').evaluate(el => {
      const logo = el.querySelector('svg').getBoundingClientRect();
      const avatar = el.getBoundingClientRect();
      const text = el.nextElementSibling.getBoundingClientRect();
      const star = el.querySelector('[data-route-source-mark] > svg:last-child')?.getBoundingClientRect();
      const remote = el.querySelector('[data-remote-source-mark] > svg:last-child')?.getBoundingClientRect();
      return { width: logo.width, height: el.parentElement.getBoundingClientRect().height,
        gap: text.left - avatar.right, star: star?.width, remote: remote?.width,
        starTop: star && star.top - el.parentElement.getBoundingClientRect().top };
    });
    // Defer assertions until after capture so --compare retains the matching
    // before screenshots even when the baseline fails the new contract.
    pillChecks.push(() => {
      assert.ok(Math.abs(dimensions.width - 12.3) < 0.05 && dimensions.height === 24, JSON.stringify(dimensions));
      assert.equal(dimensions.gap, badge ? 8 : 6);
      if (badge === 'route') {
        assert.equal(dimensions.star, 7);
        assert.ok(closeTo(dimensions.starTop, 3.5), JSON.stringify(dimensions));
      } else if (badge === 'remote') {
        assert.ok(Math.abs(dimensions.remote - 15.744) < 0.05);
      }
    });
  };
  await measurePill(managed, 'route');
  await measurePill(scroller.getByRole('button', { name: /^researcher/ }).nth(1), 'remote');
  await measurePill(scroller.getByRole('button', { name: /^普通来源/ }), null);
  await measurePill(scroller.getByRole('button', { name: /^Unknown source/ }), null);
  await ui.capture('source-pills');
  await managed.hover();
  const card = page.getByRole('dialog', { name: 'researcher', exact: true });
  await card.getByText(await t('status.running')).waitFor();
  await card.getByText('Codex', { exact: true }).waitFor();
  assert.equal(await card.locator('[data-route-source-mark]').count(), 1);
  assert.equal((await card.locator('[data-route-source-mark] > svg').first().boundingBox()).width, 13);
  assert.equal((await card.locator('[data-route-source-mark] > svg').last().boundingBox()).width, 8);
  await ui.capture('source-detail');
  await page.keyboard.press('Escape');
  await page.mouse.move(0, 0);
  const layout = panel.getByRole('button', { name: await t('layoutMenuLabel') });
  await layout.click();
  const menuHeader = panel.getByText(await t('workersHeader'), { exact: true });
  const menu = menuHeader.locator('../..');
  const check = async () => {
    const route = menu.getByRole('button', { name: /^researcher #researcher / });
    const remote = menu.getByRole('button', { name: /^researcher #researcher-2 / });
    const legacy = menu.getByRole('button', { name: /^Unknown source/ });
    const normal = menu.getByRole('button', { name: /^普通来源/ });
    const plugin = menu.getByRole('button', { name: /^Plugin worker/ });
    await route.locator('[data-route-source-mark]').waitFor();
    await remote.locator('[data-remote-source-mark]').waitFor();
    assert.equal(await route.locator('[data-remote-source-mark]').count(), 0);
    assert.equal(await remote.locator('[data-route-source-mark]').count(), 0);
    const geometry = el => {
      const logo = el.children[0].getBoundingClientRect();
      const signal = el.children[1].getBoundingClientRect();
      return { logo: [logo.width, logo.height], signal: [signal.width, signal.height],
        right: signal.right - logo.right, top: signal.top - logo.top };
    };
    const reference = page.getByTestId('identity-remote-composer').locator('[data-remote-source-mark]');
    await reference.waitFor();
    const remoteGeometry = await remote.locator('[data-remote-source-mark]').evaluate(geometry);
    const composerGeometry = await reference.evaluate(geometry);
    for (const key of ['right', 'top']) assert.ok(closeTo(remoteGeometry[key], composerGeometry[key]));
    assert.deepEqual(remoteGeometry.logo, composerGeometry.logo);
    assert.deepEqual(remoteGeometry.signal, composerGeometry.signal);
    assert.equal(await normal.locator('[data-route-source-mark],[data-remote-source-mark]').count(), 0);
    assert.equal(await legacy.locator('[data-route-source-mark],[data-remote-source-mark]').count(), 0);
    await plugin.getByRole('img', { name: 'Antigravity' }).waitFor();
    await route.getByRole('img', { name: 'Codex' }).waitFor();
    await normal.getByRole('img', { name: await t('errorBadgeAria') }).waitFor();
    await legacy.getByRole('img', { name: await t('awaitingBadgeAria') }).waitFor();
    await remote.getByRole('img', { name: await t('unread') }).waitFor();
    const mark = route.locator('[data-route-source-mark] > svg').first();
    const bounds = await mark.boundingBox();
    assert.equal(bounds.width, 13);
    assert.equal(bounds.height, 13);
    assert.equal((await route.locator('[data-route-source-mark] > svg').last().boundingBox()).width, 8);
    assert.equal(await legacy.locator('[data-worker-model-name]').evaluate(el => getComputedStyle(el).whiteSpace), 'nowrap');
  };
  await check();
  await ui.capture('source-tabs-menu');
  await menu.getByRole('button', { name: await t('layoutDropdown') }).click();
  const trigger = panel.getByRole('button', { name: /^researcher/ }).first();
  await trigger.locator('[data-route-source-mark]').waitFor();
  await measurePill(trigger, 'route');
  await ui.capture('source-collapsed-trigger');
  await trigger.click();
  await check();
  await ui.capture('source-dropdown-menu');
  pillChecks.forEach(checkPill => checkPill());
}

// UI regression. The previous error badge and blue dot occupied a different vertical slot
// from unread. Exercise the actual row, tab and card, plus the trigger's urgent-only aggregation.
async function checkAttention(page, ui) {
  const tone = ui.case.split('-').at(-1);
  const compact = ui.case.includes('-narrow-');
  const label = await ui.t(`orca.rolePill.${{ error: 'errorBadgeAria', awaiting: 'awaitingBadgeAria', done: 'unread' }[tone]}`);
  const archiveName = await ui.t('orca.rolePill.archiveWorkerAria', { name: 'reviewer' });
  const layoutName = await ui.t('orca.rolePill.layoutMenuLabel');
  const tabs = page.getByTestId('attention-tabs');
  const dropdown = page.getByTestId('attention-dropdown');
  const tab = tabs.getByRole('button', { name: /^reviewer/ });
  const trigger = dropdown.getByRole('button', { name: /^frontend/ });
  const signal = (owner) => owner.getByRole('img', { name: label, exact: true });
  const dot = (owner) => signal(owner).locator('[aria-hidden=true]');
  await tab.scrollIntoViewIfNeeded();
  await signal(tab).waitFor();
  if (tone === 'done') {
    assert.equal(await signal(trigger).count(), 0, 'completed unread is visible on the Worker, never on the collapsed trigger');
  } else {
    await assertDot(trigger, label, tone);
  }
  const pillBounds = await tab.boundingBox();
  const pillDot = await dot(tab).boundingBox();
  await assertDot(tab, label, tone);
  const readChrome = el => {
    const style = getComputedStyle(el);
    return [style.backgroundColor, style.borderLeftColor, style.borderLeftWidth, style.paddingLeft];
  };
  if (tone === 'error') {
    await assertColors(tab, {
      backgroundColor: '--surface-chip', borderLeftColor: '--border-default', color: '--text-primary',
    });
    await assertColors(trigger, { backgroundColor: '--surface-elevated', borderLeftColor: '--border-default' });
  }
  await ui.capture('tabs-and-collapsed');
  await tab.hover();
  const card = page.getByRole('dialog', { name: 'reviewer' });
  await signal(card).waitFor();
  assert.equal(await signal(card).textContent(), '');
  const cardDot = await dot(card).boundingBox();
  const status = await card.locator('h2').locator('xpath=preceding-sibling::*[1]').boundingBox();
  assert.ok(closeTo(cardDot.y + cardDot.height / 2, status.y + status.height / 2));
  const statusName = { error: 'status.error', awaiting: 'statusAwaiting', done: 'status.idle' }[tone];
  const cardStatus = card.getByText(await ui.t(`orca.rolePill.${statusName}`), { exact: true });
  await cardStatus.waitFor();
  if (tone === 'error') await assertColors(cardStatus, { color: '--error-fg-strong' });
  const hoveredPill = await tab.boundingBox();
  assert.equal(hoveredPill.width, pillBounds.width);
  assert.equal(hoveredPill.height, pillBounds.height);
  const archive = tab.locator('..').getByRole('button', { name: archiveName, exact: true });
  const archiveBox = await archive.boundingBox();
  assert.ok(closeTo(pillDot.x + pillDot.width / 2 - pillBounds.x, archiveBox.x + archiveBox.width / 2 - hoveredPill.x));
  assert.equal(await signal(tab).evaluate(el => getComputedStyle(el).opacity), '0');
  await ui.capture('tab-detail');
  await page.mouse.move(0, 0);
  await page.keyboard.press('Escape');
  await card.waitFor({ state: 'hidden' });

  async function checkRows(panel) {
    const reviewer = panel.getByRole('button', { name: /^reviewer.*gpt-6/ });
    await assertDot(reviewer, label, tone);
    await reviewer.scrollIntoViewIfNeeded();
    const box = await reviewer.boundingBox();
    const actualDot = await dot(reviewer).boundingBox();
    const antenna = reviewer.locator('svg[viewBox="0 0 16 16"] path');
    const antennaBox = await antenna.boundingBox();
    assert.ok(antennaBox && antennaBox.x + antennaBox.width < actualDot.x);
    if (tone === 'error') {
      const ordinary = panel.getByRole('button', { name: /^frontend.*gpt-5/ });
      assert.deepEqual(await reviewer.evaluate(readChrome), await ordinary.evaluate(readChrome));
      const ordinaryRole = await ordinary.getByText('frontend', { exact: true }).boundingBox();
      const errorRole = await reviewer.getByText('reviewer', { exact: true }).boundingBox();
      assert.ok(closeTo(errorRole.x, ordinaryRole.x));
      assert.equal(await antenna.evaluate((path) => {
        const sample = document.createElement('span');
        sample.style.color = 'var(--error-flat)';
        path.closest('button').append(sample);
        const expected = getComputedStyle(sample).color;
        sample.remove();
        return getComputedStyle(path).color === expected;
      }), true);
    }
    const button = reviewer.locator('..').getByRole('button', { name: archiveName, exact: true });
    const edit = reviewer.locator('..').getByRole('button', {
      name: await ui.t('orca.rolePill.editWorkerAria', { name: 'reviewer' }), exact: true,
    });
    const metadata = reviewer.locator('.line-clamp-2');
    const beforeMetadata = await metadata.boundingBox();
    const check = reviewer.locator('svg.lucide-check');
    const selected = await check.count() > 0;
    if (compact && !selected) {
      // At 195px, a real project + model + effort must fit two lines with a reminder.
      const size = await metadata.evaluate(el => ({
        width: el.clientWidth, shown: el.clientHeight, content: el.scrollHeight, text: el.textContent,
      }));
      assert.ok(size.content <= size.shown + 1, JSON.stringify(size));
    }
    await reviewer.hover();
    await button.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
    const actionBox = await button.boundingBox();
    const hovered = await reviewer.boundingBox();
    if (tone === 'error') await assertColors(reviewer, { backgroundColor: '--surface-hover' });
    assert.equal(hovered.height, box.height);
    assert.equal(hovered.width, box.width);
    if (compact) {
      const title = await reviewer.getByText('reviewer', { exact: true }).boundingBox();
      const editBox = await edit.boundingBox();
      const centerY = actionBox.y + actionBox.height / 2;
      assert.ok(title.x + title.width <= editBox.x
        && centerY >= title.y && centerY <= title.y + title.height);
      if (selected) assert.ok(actionBox.x + actionBox.width <= (await check.boundingBox()).x);
      const afterMetadata = await metadata.boundingBox();
      assert.equal(afterMetadata.width, beforeMetadata.width);
      assert.equal(afterMetadata.height, beforeMetadata.height);
    } else {
      assert.ok(closeTo(actualDot.x + actualDot.width / 2 - box.x, actionBox.x + actionBox.width / 2 - hovered.x)
        && closeTo(actualDot.y + actualDot.height / 2 - box.y, actionBox.y + actionBox.height / 2 - hovered.y));
    }
    assert.equal(await signal(reviewer).evaluate((el) => getComputedStyle(el).opacity), '0');
    await page.mouse.move(0, 0);
    await reviewer.focus();
    await page.keyboard.press('Tab');
    assert.ok(await edit.evaluate(el => el === document.activeElement));
    await page.keyboard.press('Tab');
    assert.ok(await button.evaluate(el => el === document.activeElement));
    assert.equal(await signal(reviewer).evaluate((el) => getComputedStyle(el).opacity), '0');
    const focused = await reviewer.boundingBox();
    assert.equal(focused.width, box.width);
    assert.equal(focused.height, box.height);
    await button.blur();
    return reviewer;
  }

  await trigger.click();
  await checkRows(dropdown);
  await ui.capture('dropdown-list');
  if (tone !== 'done') {
    await dropdown.getByRole('button', { name: /^reviewer.*gpt-6/ }).click();
    const selectedTrigger = dropdown.getByRole('button', { name: /^reviewer/ });
    if (tone === 'error') {
      await page.mouse.move(0, 0);
      await assertColors(selectedTrigger, { backgroundColor: '--surface-elevated', borderLeftColor: '--border-default' });
    }
    await selectedTrigger.click();
    const selected = dropdown.getByRole('button', { name: /^reviewer.*gpt-6/ });
    assert.equal(await selected.getAttribute('aria-current'), 'true');
    assert.ok((await dot(selected).boundingBox()).x < (await selected.locator('svg.lucide-check').boundingBox()).x);
    if (compact) await checkRows(dropdown);
  }
  await page.keyboard.press('Escape');
  await tabs.getByRole('button', { name: layoutName }).click();
  await checkRows(tabs);
  await ui.capture('layout-menu-list');
}

// Compare actual computed colors with this theme's tokens, including classic and dark palettes.
async function assertColors(locator, tokens) {
  await locator.evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)));
  const { actual, expected } = await locator.evaluate((el, tokens) => {
    const sample = document.createElement('span');
    for (const [property, token] of Object.entries(tokens)) sample.style[property] = `var(${token})`;
    el.append(sample);
    const values = (element) => Object.keys(tokens).map(property => getComputedStyle(element)[property]);
    const result = { actual: values(el), expected: values(sample) };
    sample.remove();
    return result;
  }, tokens);
  assert.deepEqual(actual, expected);
}

async function assertDot(owner, label, tone) {
  const badge = owner.getByRole('img', { name: label, exact: true });
  await badge.waitFor();
  assert.equal(await badge.textContent(), '');
  const geometry = await badge.evaluate((el, tone) => {
    const root = el.closest('button');
    const dot = el.firstElementChild;
    const b = root.getBoundingClientRect();
    const d = dot.getBoundingClientRect();
    const expected = document.createElement('span');
    expected.style.backgroundColor = `var(--card-status-${tone})`;
    el.append(expected);
    const dotColor = getComputedStyle(dot).backgroundColor;
    const expectedColor = getComputedStyle(expected).backgroundColor;
    expected.remove();
    return { shift: (d.y + d.height / 2) - (b.y + b.height / 2), size: [d.width, d.height], correctTone: dotColor === expectedColor };
  }, tone);
  assert.ok(closeTo(geometry.shift, 0) && geometry.size.every(size => size === 7) && geometry.correctTone,
    JSON.stringify(geometry));
}

async function checkWorkerInformation(page, ui) {
  const t = (key) => ui.t(`orca.rolePill.${key}`);
  const panel = page.getByTestId('worker-information');
  const layout = panel.getByRole('button', { name: await t('layoutMenuLabel') });
  const scroller = panel.getByTestId('worker-tabs-scroller');
  const tabs = scroller.getByRole('button', { name: /^researcher(?:\s|$)/ });
  const narrow = ui.case.endsWith('narrow');
  const unread = await t('unread');
  const researcher2 = tabs.nth(1);

  if (!narrow) {
    const pill = await researcher2.boundingBox();
    const dot = await researcher2.getByRole('img', { name: unread }).locator('[aria-hidden=true]').first().boundingBox();
    assert.ok(pill && dot && closeTo(dot.y + dot.height / 2 - pill.y - pill.height / 2, 0));
    await researcher2.hover();
    const card = page.getByRole('dialog', { name: 'researcher', exact: true });
    await card.getByText('#researcher-2').waitFor();
    await card.getByText('xd-litellm', { exact: true }).waitFor();
    const done = await t('status.done');
    assert.equal((await card.getByText(done, { exact: true }).locator('..').textContent()).trim(), done);
    assert.equal(await card.getByRole('img', { name: unread }).textContent(), '');
    await assertDetailAlignment(card);
    await card.hover();
    await ui.capture('hover-details');
    await page.keyboard.press('Escape');
    await card.waitFor({ state: 'hidden' });
    await page.mouse.move(0, 0);
    await researcher2.focus();
    await card.waitFor();
    await page.keyboard.press('Tab');
    const copy = card.getByRole('button', { name: await t('copyIdentifier') });
    assert.equal(await copy.evaluate((element) => element === document.activeElement), true);
    // The isolated test origin has no native clipboard permission. Capture the content
    // that the production button passes to the clipboard on an actual keyboard activation.
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async (text) => { window.__copiedWorkerIdentifier = text; } },
      });
    });
    await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => window.__copiedWorkerIdentifier), 'researcher-2');
    await page.keyboard.press('Escape');
    await card.waitFor({ state: 'hidden' });
    assert.equal(await researcher2.evaluate((element) => element === document.activeElement), true);
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
      await ui.t('orca.rolePill.archiveWorkerAria', { name: 'researcher #researcher-2' }));
    const running = scroller.getByRole('button', { name: /^model-routing-regression-review/ });
    await running.hover();
    const remote = page.getByRole('dialog', { name: 'model-routing-regression-review', exact: true });
    await remote.getByText('Mac mini', { exact: true }).waitFor();
    await remote.getByText(await t('status.running'), { exact: true }).waitFor();
    assert.equal(await remote.locator('.session-status-breathing').count(), 1);
    await assertDetailAlignment(remote);
    await ui.capture('hover-remote-running');
    await page.keyboard.press('Escape');
  }

  if (narrow) {
    const running = scroller.getByRole('button', { name: /^model-routing-regression-review/ });
    await running.hover();
    const card = page.getByRole('dialog', { name: 'model-routing-regression-review', exact: true });
    await card.getByText('Mac mini', { exact: true }).waitFor();
    const bounds = await card.boundingBox();
    assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= ui.viewport.width
      && bounds.width <= ui.viewport.width - 16);
    await assertDetailAlignment(card);
    await ui.capture('hover-narrow');
    await page.keyboard.press('Escape');
  }

  const menuHeader = panel.getByText(await t('workersHeader'), { exact: true });
  async function checkList() {
    await menuHeader.waitFor();
    const menu = menuHeader.locator('../..');
    const panelBounds = await panel.boundingBox();
    const bounds = await menu.boundingBox();
    const heading = await menuHeader.boundingBox();
    const count = await menuHeader.locator('xpath=following-sibling::*').boundingBox();
    // Measure against the scrollport. A classic scrollbar can occupy part of the menu frame.
    const scrollportRight = await menu.evaluate((el) =>
      el.getBoundingClientRect().x + el.clientLeft + el.clientWidth);
    const headerPadding = narrow ? 10 : 14;
    assert.ok(bounds && heading && count && closeTo(heading.x - bounds.x, headerPadding + 1)
      && closeTo(scrollportRight - count.x - count.width, headerPadding));
    if (narrow) {
      // Regression: the 203px pane should be used on both sides of the trigger. The one-sided
      // menu broke a short name across lines and hid most project/model text (UI tier).
      assert.ok(panelBounds && bounds.width >= panelBounds.width - 10);
    }
    assert.ok(panelBounds && bounds && bounds.x >= panelBounds.x - 1
      && bounds.x + bounds.width <= panelBounds.x + panelBounds.width + 1
      && bounds.y + bounds.height <= panelBounds.y + panelBounds.height + 1);
    for (const label of ['#researcher', '#researcher-2']) {
      const row = menu.getByRole('button', { name: new RegExp(`^researcher ${label}(?: |$)`) });
      await row.getByText('xd-litellm', { exact: true }).waitFor();
      await assertColors(row.getByText('gpt-6.2-astra', { exact: true }), { color: '--text-secondary' });
      const information = await row.evaluate((el) => {
        const role = el.querySelector('span.font-medium');
        const [identifier, metadata] = Array.from(role.parentElement.children).slice(1);
        const roleBox = role.getBoundingClientRect();
        const identifierBox = identifier.getBoundingClientRect();
        const metadataBox = metadata.getBoundingClientRect();
        const avatarBox = el.firstElementChild.getBoundingClientRect();
        return {
          offsets: [identifierBox.x - roleBox.x, metadataBox.x - roleBox.x],
          gaps: [identifierBox.top - roleBox.bottom, metadataBox.top - identifierBox.bottom],
          avatarCenter: (avatarBox.top + avatarBox.bottom - roleBox.top - roleBox.bottom) / 2,
          roleReadable: role.scrollWidth === role.clientWidth && roleBox.height < 20,
          identifierFits: identifier.firstElementChild.scrollWidth === identifier.firstElementChild.clientWidth,
          identifierOnOneLine: identifierBox.height < 20,
          suffixVisible: identifier.children[1]?.textContent === '-2'
            && identifier.children[1].getBoundingClientRect().right <= identifierBox.right,
          metadataHeight: metadataBox.height,
          overflow: el.scrollWidth > el.clientWidth,
        };
      });
      assert.ok(information.offsets.every((offset) => closeTo(offset, 0))
        && information.gaps.every((gap) => closeTo(gap, 2))
        && closeTo(information.avatarCenter, 0)
        && information.roleReadable && information.identifierOnOneLine
        && (narrow ? label !== '#researcher-2' || information.suffixVisible : information.identifierFits)
        && information.metadataHeight < (narrow ? 36 : 20) && !information.overflow, JSON.stringify(information));
    }
    const running = menu.getByRole('button', { name: /^model-routing-regression-review/ });
    await running.getByText('Mac mini', { exact: true }).waitFor();
    assert.equal(await running.getByText('#regression', { exact: true }).count(), 0);
    assert.equal(await running.locator('.session-status-breathing').count(), 1);
    const runningLine = running.getByText('Mac mini', { exact: true }).locator('..');
    assert.match(await runningLine.textContent(), /Mac mini\s· gpt-6\.2-astra\s/);
    if (!narrow) assert.ok((await runningLine.boundingBox()).height < 20);
    const unreadRow = menu.getByRole('button', { name: /^researcher #researcher-2 / });
    await assertUnreadCentered(unreadRow, unread);
    if (narrow) {
      await assertUnreadCentered(menu.getByRole('button', { name: /^cross-platform-accessibility-researcher/ }), unread);

      const longModel = menu.getByText('gpt-enterprise-multimodal-evaluation-preview-2026-11-28', { exact: false }).last();
      await longModel.waitFor();
      const metadata = await longModel.locator('xpath=ancestor::*[contains(@class, "line-clamp-2")][1]').boundingBox();
      assert.ok(metadata && metadata.height >= 20 && metadata.height < 36);
      assert.ok(await menu.evaluate((element) =>
        element.scrollHeight > element.clientHeight && element.scrollWidth <= element.clientWidth));
    }
    return unreadRow;
  }

  async function checkListActionTips(row, capture) {
    const menu = menuHeader.locator('../..');
    const name = narrow ? 'cross-platform-accessibility-researcher-with-a-long-role-name' : 'researcher #researcher-2';
    const editLabel = await ui.t('orca.rolePill.editWorkerAria', { name });
    const archiveLabel = await ui.t('orca.rolePill.archiveWorkerAria', { name });
    const edit = menu.getByRole('button', { name: editLabel, exact: true });
    const archive = menu.getByRole('button', { name: archiveLabel, exact: true });
    const actionRow = narrow ? menu.getByRole('button', { name: new RegExp(`^${name} `) }) : row;
    await actionRow.scrollIntoViewIfNeeded();
    await actionRow.hover();
    if (narrow) {
      // Hover the action while the clipped row still has keyboard focus.
      await actionRow.focus();
      await page.getByRole('tooltip').getByText(name, { exact: true }).waitFor();
    }
    await edit.hover();
    await assertWorkerActionTip(page, edit, editLabel);
    await ui.capture(capture);
    await archive.hover();
    await assertWorkerActionTip(page, archive, archiveLabel);
    await page.mouse.move(0, 0);
    await actionRow.focus();
    await page.keyboard.press('Tab');
    await assertWorkerActionTip(page, edit, editLabel);
    await page.keyboard.press('Tab');
    await assertWorkerActionTip(page, archive, archiveLabel);
    await page.mouse.move(0, 0);
  }

  await layout.click();
  const tabsRow = await checkList();
  await ui.capture('tabs-list');
  await checkListActionTips(tabsRow, 'tabs-list-edit-tip');
  const dropdownOption = panel.getByRole('button', { name: await t('layoutDropdown'), exact: true });
  await dropdownOption.scrollIntoViewIfNeeded();
  await dropdownOption.click();
  const dropdown = panel.getByRole('button', { name: /^model-routing-regression-review/ });
  await dropdown.click();
  const row = await checkList();
  await ui.capture('dropdown-list');
  await checkListActionTips(row, 'dropdown-list-edit-tip');
  if (narrow) {
    const longProject = panel.getByText('cindy-xd-platform-cross-device-integration-tooling', { exact: true });
    await longProject.scrollIntoViewIfNeeded();
    await ui.capture('dropdown-long-text');
    const longRow = longProject.locator('xpath=ancestor::button');
    await longRow.hover();
    const full = page.getByRole('tooltip');
    await full.getByText('cross-platform-accessibility-researcher-with-a-long-role-name', { exact: true }).waitFor();
    assert.match(await full.textContent(), /cindy-xd-platform-cross-device-integration-tooling/);
    assert.match(await full.textContent(), /gpt-enterprise-multimodal-evaluation-preview-2026-11-28/);
    await page.keyboard.press('Escape');
    await checkTabActionTips();
    return;
  }

  const archive = menuHeader.locator('../..').getByRole('button', {
    name: await ui.t('orca.rolePill.archiveWorkerAria', { name: 'researcher #researcher-2' }),
  });
  const badge = row.getByRole('img', { name: unread });
  const beforeHover = await row.boundingBox();
  await row.hover();
  const whileHovered = await row.boundingBox();
  const archiveBox = await archive.boundingBox();
  assert.deepEqual(whileHovered, beforeHover, 'showing row actions preserves the row geometry');
  assert.ok(whileHovered && archiveBox && closeTo(
    archiveBox.y + archiveBox.height / 2 - whileHovered.y - whileHovered.height / 2, 0,
  ));
  assert.equal(await badge.evaluate((el) => getComputedStyle(el).opacity), '0');
  assert.equal(await archive.evaluate((el) => getComputedStyle(el).opacity), '1');
  await page.mouse.move(0, 0);
  await archive.focus();
  assert.equal(await badge.evaluate((el) => getComputedStyle(el).opacity), '0');
  await row.click();
  await menuHeader.waitFor({ state: 'hidden' });
  assert.equal(await panel.getByRole('button', { name: /^researcher(?:\s|$)/ }).getAttribute('aria-expanded'), 'false');
  await checkTabActionTips();

  async function checkTabActionTips() {
    await layout.click();
    await panel.getByRole('button', { name: await t('layoutTabs'), exact: true }).click();
    // UI regression (DESIGN.md §14.6): these checks distinguish a visible Tip from
    // the existing accessible name or native title on the real toolbar's buttons.
    const copyLabel = await t('copyIdentifier');
    const tabArchiveLabel = await ui.t('orca.rolePill.archiveWorkerAria', { name: 'researcher #researcher-2' });
    const tabArchive = scroller.getByRole('button', { name: tabArchiveLabel, exact: true });
    const details = page.getByRole('dialog', { name: 'researcher', exact: true });
    const identifier = details.getByText('#researcher-2', { exact: true });
    const copy = details.getByRole('button', { name: copyLabel, exact: true });

    await researcher2.hover();
    await identifier.waitFor();
    await copy.hover();
    await assertWorkerActionTip(page, copy, copyLabel, identifier);
    await ui.capture('copy-tip');
    await page.keyboard.press('Escape');
    await details.waitFor({ state: 'hidden' });
    await page.mouse.move(0, 0);
    await researcher2.focus();
    await details.waitFor();
    await page.keyboard.press('Tab');
    await assertWorkerActionTip(page, copy, copyLabel, identifier);
    await page.keyboard.press('Escape');
    await details.waitFor({ state: 'hidden' });
    assert.equal(await researcher2.evaluate((el) => el === document.activeElement), true);
    await page.keyboard.press('Tab');
    await assertWorkerActionTip(page, tabArchive, tabArchiveLabel);
    await page.keyboard.press('Tab');
    await researcher2.hover();
    await tabArchive.hover();
    await assertWorkerActionTip(page, tabArchive, tabArchiveLabel);
    await ui.capture('tab-archive-tip');
  }
}

async function assertWorkerActionTip(page, button, label, identifier) {
  const tips = page.locator('[data-state$="-open"]:has(> [role="tooltip"])');
  const tip = tips.filter({ has: page.getByRole('tooltip', { name: label, exact: true }) });
  await tip.waitFor();
  assert.equal(await tips.count(), 1, 'only the action Tip is open');
  const tipBox = await tip.boundingBox();
  const buttonBox = await button.boundingBox();
  const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  assert.ok(tipBox && buttonBox && tipBox.x >= 0 && tipBox.y >= 0
    && tipBox.x + tipBox.width <= viewport.width && tipBox.y + tipBox.height <= viewport.height,
  'the action Tip stays inside the window');
  const avoid = identifier ? [buttonBox, await identifier.boundingBox()] : [buttonBox];
  for (const box of avoid) {
    assert.ok(box && (tipBox.x + tipBox.width <= box.x || box.x + box.width <= tipBox.x
      || tipBox.y + tipBox.height <= box.y || box.y + box.height <= tipBox.y),
    'the action Tip does not cover the button or the identifier');
  }
}

async function checkUnavailableWorker(page, ui) {
  const t = (key) => ui.t(`orca.rolePill.${key}`);
  const panel = page.getByTestId('worker-information');
  const role = 'model-routing-regression-review';
  const unavailable = await t('deviceUnreachable');
  const running = await t('status.running');
  const layout = panel.getByRole('button', { name: await t('layoutMenuLabel') });
  await panel.getByRole('button', { name: role, exact: true }).hover();
  const details = page.getByRole('dialog', { name: role, exact: true });
  const status = details.getByText(unavailable, { exact: true });
  await status.waitFor();
  assert.equal((await status.locator('..').textContent()).trim(), unavailable);
  assert.equal(await details.getByText(running, { exact: true }).count(), 0);
  await details.getByText('Mac mini', { exact: true }).waitFor();
  assert.equal(await details.getByText(await t('modelLabel'), { exact: true }).count(), 0);
  assert.equal(await details.getByText('gpt-6.2-astra', { exact: true }).count(), 0);
  assert.equal(await details.locator('.session-status-breathing').count(), 0);
  await ui.capture('hover-offline');
  await page.keyboard.press('Escape');
  await details.waitFor({ state: 'hidden' });

  async function assertOfflineRow() {
    const message = panel.getByText(unavailable, { exact: true });
    await message.waitFor();
    const row = message.locator('xpath=ancestor::button');
    assert.equal((await message.locator('..').textContent()).replaceAll('\u00a0', ' ').trim(), `Mac mini · ${unavailable}`);
    assert.equal(await panel.getByText(await ui.t('orca.rolePill.workerCountSummary', {
      count: 3, totalCount: 3, activeCount: 0,
    }), { exact: true }).count(), 1);
    assert.ok((await message.locator('..').boundingBox()).height < 20);
    assert.equal(await row.getByText(/gpt-6\.2-astra/).count(), 0);
    assert.equal(await row.locator('.session-status-breathing').count(), 0);
  }

  await layout.click();
  await assertOfflineRow();
  await ui.capture('tabs-offline');
  await panel.getByRole('button', { name: await t('layoutDropdown'), exact: true }).click();
  await panel.getByRole('button', { name: new RegExp(`^${role}(?: |$)`) }).click();
  await assertOfflineRow();
  await ui.capture('dropdown-offline');
}

function closeTo(value, expected) {
  return Math.abs(value - expected) < 0.75;
}

async function assertDetailAlignment(card) {
  const layout = await card.locator('dl').evaluate((dl) => {
    const rows = Array.from(dl.children);
    const box = dl.getBoundingClientRect();
    const first = rows[0].getBoundingClientRect();
    const title = dl.previousElementSibling.getBoundingClientRect();
    const identifier = rows.at(-1).querySelector('dd span span');
    const starts = rows.map((row) =>
      [...row.children].map((cell) => {
        const range = document.createRange();
        range.selectNodeContents(cell);
        return range.getBoundingClientRect().left - box.left;
      }));
    return {
      starts,
      titleGap: box.top - title.bottom,
      firstRowGap: first.top - box.top - 1,
      gap: rows[1].getBoundingClientRect().top - first.bottom,
      copyHeight: rows.at(-1).getBoundingClientRect().height,
      lineHeight: parseFloat(getComputedStyle(dl).lineHeight),
      identifierWraps: Math.max(
        rows.at(-1).querySelector('dt').getBoundingClientRect().height,
        identifier.getBoundingClientRect().height,
      ) > parseFloat(getComputedStyle(dl).lineHeight) + 1,
    };
  });
  assert.ok(layout.starts.every(([label, value]) => closeTo(label, 0) && closeTo(value, 84)));
  assert.ok(closeTo(layout.titleGap, 13) && closeTo(layout.firstRowGap, 12) && closeTo(layout.gap, 8));
  if (!layout.identifierWraps) assert.ok(closeTo(layout.copyHeight, layout.lineHeight), JSON.stringify(layout));
}

// Use the button's full rendered height for both the regular and wrapped cells.
async function assertUnreadCentered(row, unread) {
  const badge = row.getByRole('img', { name: unread });
  await badge.waitFor();
  const [cell, signal, content] = await Promise.all([
    row.boundingBox(),
    badge.boundingBox(),
    row.locator('span.font-medium').first().locator('..').boundingBox(),
  ]);
  assert.ok(cell && signal && content && signal.x > content.x + content.width
    && closeTo(signal.y + signal.height / 2 - cell.y - cell.height / 2, 0));
}

// Browser tier: CSS color-scheme affects the pixels of an embedded SVG, and
// a selected translucent surface can have the same palette as the root.
async function checkWorkerPalette(page, ui) {
  const { default: sharp } = await import('sharp');
  const panel = page.getByTestId('palette-panel');
  const pill = (name) => panel.getByRole('button', { name, exact: true });
  const mark = (name) => pill(name).locator('[data-worker-source-mark]');
  const opposite = ui.theme === 'dark' ? 'light' : 'dark';
  const checks = [];
  async function spectrum(name, scheme) {
    const painted = await mark(name).evaluate(el => {
      const svg = el.querySelector('svg:has(linearGradient)');
      return [getComputedStyle(svg.querySelector('stop')).stopColor,
        ...[...svg.querySelectorAll(':scope > path')].map(path => getComputedStyle(path).opacity)];
    });
    checks.push(() => assert.deepEqual(painted, scheme === 'dark' ? ['rgb(251, 113, 133)', '0.3', '0.78'] : ['rgb(225, 29, 72)', '0.35', '0.72']));
  }
  async function upload(scheme) {
    const image = sharp(await mark('upload').locator('img').screenshot()).removeAlpha();
    const { width, height } = await image.metadata();
    const pixel = await image.extract({ left: Math.floor(width / 2), top: Math.floor(height / 2), width: 1, height: 1 }).raw().toBuffer();
    const expected = Buffer.from(scheme === 'dark' ? 'ffcc44' : 'a02040', 'hex');
    checks.push(() => assert.ok(pixel.every((channel, i) => Math.abs(channel - expected[i]) <= 1),
      `Expected ${scheme} SVG pixel #${expected.toString('hex')}, got #${pixel.toString('hex')}`));
  }
  await pill('tester').waitFor();
  await spectrum('tester', opposite);
  await spectrum('developer', ui.theme);
  await upload(ui.theme);
  await ui.capture('selected-spectrum');
  await pill('upload').click();
  await page.mouse.move(0, 0);
  await upload(opposite);
  await spectrum('tester', ui.theme);
  await ui.capture('selected-upload');
  await pill('plain').click();
  await page.mouse.move(0, 0);
  await upload(ui.theme);
  const fill = await mark('plain').locator('svg > path').first().getAttribute('fill');
  checks.push(() => assert.equal(fill, 'currentColor'));
  await ui.capture('selected-plain');
  await pill('tester').click();
  await page.getByRole('button', { name: 'Translucent selection' }).click();
  await page.mouse.move(0, 0);
  await spectrum('tester', ui.theme);
  await ui.capture('selected-translucent');
  // Defer failures so --compare also captures the old broken palette.
  checks.forEach(check => check());
}

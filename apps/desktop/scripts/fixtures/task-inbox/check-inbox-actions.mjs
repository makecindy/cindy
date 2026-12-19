import assert from 'node:assert/strict';
export async function checkInboxActions(page, ui) {
  await page.mouse.move(1, 639);
  const ready = page.locator('[data-session-id="ready"]');
  const sectionHeader = page.getByRole('tablist');
  const rowBox = await ready.boundingBox();
  const headerBox = await sectionHeader.boundingBox();
  assert.ok(rowBox && headerBox);
  assert.ok(
    Math.abs(rowBox.width - headerBox.width) <= 2,
    `Task row must use section width: ${rowBox.width} / ${headerBox.width}`,
  );
  await page.locator('[data-session-id="ready"]').click();
  assert.equal(await page.locator('[data-session-id="ready"]').count(), 1);
  await page.getByTestId('inbox-tab-archived').click();
    await page.locator('[data-session-id="done"]').waitFor();
    await page.getByTestId('inbox-tab-working').click();
    const workingSection = page.locator('[data-task-inbox-section="working"]');
  await workingSection.locator('[data-session-id="following"]').waitFor();
  assert.equal(await workingSection.locator('[data-session-id="running"]').count(), 1);
  assert.equal(await workingSection.locator('[data-session-id="waiting"]').count(), 0);
  for (const key of ['ccAgent.sidebar.scheduleBinding.viewTask', 'ccAgent.sidebar.scheduleBinding.label']) {
    assert.equal(await page.locator(`[aria-label="${await ui.t(key)}"]`).count(), 0, 'No automation mark in inbox rows');
  }
  await page.getByTestId('inbox-tab-inbox').click();
    await ui.capture('all-sections');
  await ready.hover();
  const archiveLabel = await ui.t('ccAgent.sidebar.inbox.complete');
  const snoozeLabel = await ui.t('ccAgent.sidebar.inbox.snooze');
  const pinned = page.locator('[data-session-id="waiting"]');
  assert.equal(await pinned.getByRole('button', { name: archiveLabel, exact: true }).count(), 1);
  assert.equal(await pinned.getByRole('button', { name: snoozeLabel, exact: true }).count(), 1);
  const moreLabel = await ui.t('ccAgent.sidebar.sessionMenu.moreActions');
  assert.equal(await ready.getByRole('button', { name: archiveLabel, exact: true }).count(), 1);
  assert.equal(await page.getByRole('button', { name: moreLabel, exact: true }).count(), 0);
  const hoverBox = await ready.boundingBox();
  assert.ok(Math.abs(hoverBox.width - headerBox.width) <= 2);
  await ui.capture('row-actions');
  await ready.click({ button: 'right' });
  await page.getByRole('menu').waitFor();
  await page.getByRole('menuitem', { name: snoozeLabel, exact: true }).waitFor();
  await ui.capture('context-menu');
  await page.keyboard.press('Escape');
  await ready.hover();
  await ready.getByRole('button', { name: archiveLabel, exact: true }).click();
  await page.getByTestId('inbox-tab-archived').click();
    const archivedSection = page.locator('[data-task-inbox-section="archived"]');
  await archivedSection.locator('[data-session-id="ready"]').waitFor();
  assert.equal(await ready.getByRole('button', {
    name: await ui.t('ccAgent.sidebar.sessionMenu.archived'), exact: true,
  }).count(), 0);
  await ready.click({ button: 'right' });
  await page.getByRole('menuitem', { name: await ui.t('ccAgent.sidebar.sessionMenu.unarchive'), exact: true }).waitFor();
  assert.equal(await page.getByRole('menuitem', { name: snoozeLabel, exact: true }).count(), 0);
  await page.keyboard.press('Escape');
  await ready.hover();
  await ready
    .getByRole('button', {
      name: await ui.t('ccAgent.sidebar.sessionMenu.unarchive'),
      exact: true,
    })
    .click();
  await page.getByTestId('inbox-tab-inbox').click();
    await ready.getByRole('button', { name: archiveLabel, exact: true }).waitFor();
    await page.getByTestId('inbox-tab-snoozed').click();
  await page.locator('[data-session-id="later"]').hover();
  await page
    .locator('[data-session-id="later"]')
    .getByRole('button', { name: await ui.t('ccAgent.sidebar.inbox.snooze'), exact: true })
    .click();
  await page
    .getByRole('menuitem', { name: await ui.t('ccAgent.sidebar.inbox.wake'), exact: true })
    .waitFor();
  await ui.capture('snooze-menu');
  const tomorrow = page
    .getByRole('menuitem')
    .filter({ hasText: await ui.t('ccAgent.sidebar.inbox.tomorrow') });
  assert.equal(await tomorrow.locator('time').count(), 1);
  const previewedUntil = await tomorrow.locator('time').getAttribute('datetime');
  await tomorrow.click();
  await page.waitForFunction(
    (expected) => document.documentElement.dataset.snoozedUntil === expected,
    previewedUntil,
  );
  const later = page.locator('[data-session-id="later"]');
  await later.getByRole('button', { name: snoozeLabel, exact: true }).click();
  const indefinite = page.getByRole('menuitem', { name: await ui.t('ccAgent.sidebar.inbox.indefinite'), exact: true });
  assert.equal(await indefinite.locator('time').count(), 0);
  await indefinite.click();
  await page.waitForFunction(() => document.documentElement.dataset.snoozedUntil === '9999-12-31T23:59:59.999Z');
  await later.click({ button: 'right' });
  await page.getByRole('menuitem', { name: snoozeLabel, exact: true }).click();
  await page
    .getByRole('menuitem', { name: await ui.t('ccAgent.sidebar.inbox.custom'), exact: true })
    .click();
  const dialog = page.getByRole('alertdialog');
  const input = dialog.locator('input[type="datetime-local"]');
  await input.fill('2000-01-01T09:00');
  const confirm = dialog.getByRole('button', {
    name: await ui.t('ccAgent.sidebar.inbox.snooze'),
    exact: true,
  });
  assert.equal(await confirm.isDisabled(), true);
  const customValue = await page.evaluate(() => {
    const date = new Date();
    date.setDate(date.getDate() + 2);
    date.setHours(10, 30, 0, 0);
    const pad = (value) => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T10:30`;
  });
  await input.fill(customValue);
  await ui.capture('custom-time');
  const expectedCustom = await page.evaluate(
    (value) => new Date(value).toISOString(),
    customValue,
  );
  await confirm.click();
  await page.waitForFunction(
    (expected) => document.documentElement.dataset.snoozedUntil === expected,
    expectedCustom,
  );
  assert.equal(await dialog.count(), 0);
  await page.getByTestId('inbox-tab-inbox').click();
    const pinnedTask = page.locator('[data-session-id="waiting"]');
  await pinnedTask.hover();
  await pinnedTask.getByRole('button', { name: snoozeLabel, exact: true }).click();
  await page.getByRole('menuitem', { name: await ui.t('ccAgent.sidebar.inbox.indefinite'), exact: true }).click();
  await page.waitForFunction(() => document.documentElement.dataset.snoozedSession === 'waiting'
    && document.documentElement.dataset.snoozedUntil === '9999-12-31T23:59:59.999Z'
    && document.documentElement.dataset.patchKeys === 'snoozedUntil');
}

export async function checkInboxScroll(page, ui, scroller) {
  await scroller.evaluate((node) => {
    const menu = document.createElement('div');
    menu.style.height = '80px';
    node.prepend(menu);
    const spacer = document.createElement('div');
    spacer.style.height = '400px';
    node.append(spacer);
    node.scrollTop = 0;
  });
  for (const section of ['working', 'snoozed', 'archived', 'inbox', 'working', 'inbox']) {
    await page.getByTestId('inbox-tab-' + section).click();
    assert.equal(await scroller.evaluate((node) => node.scrollTop), 0, 'Switching inbox tabs keeps the upper menu visible');
  }
  const tabs = scroller.locator('.sidebar-tabs');
  const background = await tabs.evaluate((node) => {
    const html = document.documentElement;
    const original = html.dataset.desktopBackground;
    html.dataset.desktopBackground = 'true';
    const fill = getComputedStyle(node).backgroundColor;
    if (original === undefined) delete html.dataset.desktopBackground;
    else html.dataset.desktopBackground = original;
    return fill;
  });
  assert.equal(background, 'rgba(0, 0, 0, 0)', 'The tab bar lets the desktop sidebar show through');
  const initialTop = await tabs.evaluate((node) => node.getBoundingClientRect().top);
  const viewportTop = await scroller.evaluate((node) => {
    node.scrollTop = node.clientHeight + 100;
    return node.getBoundingClientRect().top;
  });
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.sidebar-tabs'), '::before').backdropFilter !== 'none', null, { timeout: 2000 });
  assert.ok(await scroller.evaluate(node => node.scrollTop > node.clientHeight));
  assert.ok(Math.abs((await tabs.boundingBox()).y - viewportTop) <= 1);
  await ui.capture('long-pending-scrolled');
  await page.getByTestId('inbox-tab-archived').click();
  await page.locator('[data-task-inbox-section="archived"]').waitFor();
  await ui.capture('archived-from-long-list');
  const scrollTop = await scroller.evaluate((node) => node.scrollTop);
  assert.ok(Math.abs(initialTop - viewportTop - scrollTop) <= 1, 'Switching a scrolled list reveals the first row');
  await page.keyboard.press('Home');
  await page.locator('[data-task-inbox-section="inbox"]').waitFor();
  assert.equal(await page.getByTestId('inbox-tab-inbox').getAttribute('aria-selected'), 'true');
  await scroller.evaluate((node) => {
    node.firstElementChild.remove();
    node.lastElementChild.remove();
    node.scrollTop = 0;
  });
}

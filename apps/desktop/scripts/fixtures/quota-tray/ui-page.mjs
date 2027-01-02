export default {
  name: 'quota-tray',
  entry: './fixture.tsx',
  viewport: { width: 332, height: 700 },
  real: 'QuotaTray, its settings/detail/usage pages, shared presentation contract and buildMenubarView',
  notCovered: 'OS tray hover, native window positioning, persisted user settings and Swift rendering',
  cases: {
    'usage-money': { about: 'Token-first usage totals and full currency precision on paid spend and fee-only task rows', viewport: { width: 320, height: 700 } },
    default: { about: 'Eight unread tasks, default clipping, settings, provider details and usage navigation' },
    crowded: { about: 'Nine sources at the widest panel: every value on one line inside its column, tubes level', viewport: { width: 368, height: 700 } },
    'detail-fit': { about: 'A four-window plugin engine detail settles at one height when the window follows the card' },
    'capacity-plans': { about: 'Local subscription capacity FactCard provenance expansion and Usage page Plans ranking tab', viewport: { width: 332, height: 700 } },
    devices: { about: 'Header device button (others online, controlled dot) and the devices page with offline folded away' },
    'usage-lens': { about: 'Usage chart opens on the model tab; the engine tab names each plugin engine', viewport: { width: 332, height: 760 } },
    routing: { about: 'Aggregated provider tubes with glass stack echoes, ×N badges, drill-down breadcrumbs, and All models tab', viewport: { width: 368, height: 700 } },
    'window-pairs': { about: 'All models rows show the 5-hour and weekly percentages together; a weekly-only account keeps its single line', viewport: { width: 368, height: 700 } },
  },
  async check(page, ui) {
    await page.locator('html[data-quota-painted=true]').waitFor();
    if (ui.case === 'usage-money') return checkUsageMoney(page, ui);
    if (ui.case === 'crowded') return checkCrowdedRow(page, ui);
    if (ui.case === 'detail-fit') return checkDetailFit(page, ui);
    if (ui.case === 'capacity-plans') return checkCapacityPlans(page, ui);
    if (ui.case === 'devices') return checkDevices(page, ui);
    if (ui.case === 'window-pairs') return checkWindowPairs(page, ui);
    if (ui.case === 'usage-lens') return checkUsageLens(page, ui);
    if (ui.case === 'routing') return checkRouting(page, ui);
    const natural = Number(await page.locator('html').getAttribute('data-quota-natural-height'));
    await page.setViewportSize({ width: 332, height: Math.ceil(natural) });
    const count = await page.locator('.task-row').count();
    if (count < 2 || count > 3) throw new Error('Default task limit was lost');
    if (!await page.locator('main').evaluate(element => element.scrollHeight <= element.clientHeight + 1)) {
      throw new Error('Default overview needs scrolling');
    }
    if (!await page.locator('.open-app svg').isVisible()) throw new Error('Missing footer brand mark');
    await ui.capture('overview');
    await page.locator('.more').click();
    if (await page.locator('.task-row').count() !== 8) throw new Error('All tasks did not expand');
    await page.locator('.more').click();
    await page.getByRole('button', { name: await ui.t('menubar.ui.settings'), exact: true }).click();
    await page.getByRole('switch', { name: await ui.t('menubar.ui.privacy'), exact: true }).check();
    const currency = page.getByLabel(await ui.t('menubar.ui.usageCurrency'));
    await currency.selectOption('USD');
    await page.getByLabel(await ui.t('menubar.ui.usageScope')).selectOption('local');
    if (await currency.inputValue() !== 'USD') throw new Error('Changing scope reset the selected usage currency');
    const sourceSwitches = page.locator('.manage-source input[type=checkbox]');
    const sourceCount = await sourceSwitches.count();
    for (let i = 0; i < sourceCount - 1; i++) await sourceSwitches.nth(i).uncheck();
    await sourceSwitches.nth(sourceCount - 1).click();
    if (!await sourceSwitches.nth(sourceCount - 1).isChecked()) throw new Error('The last visible source was hidden');
    if (await page.locator('.manage-source input[data-shake=true]').count() !== 1) throw new Error('The last source did not refuse with a shake');
    for (let i = 0; i < sourceCount - 1; i++) await sourceSwitches.nth(i).check();
    await ui.capture('manage');
    await page.getByRole('button', { name: await ui.t('menubar.ui.done'), exact: true }).click();
    await page.locator('.source').first().click();
    await page.locator('.rings').waitFor();
    await ui.capture('detail');
    if (await page.locator('.detail h2[data-spare]').count() !== 0) throw new Error('A nearly empty account was invited to be used freely');
    await page.getByRole('button', { name: await ui.t('menubar.ui.back'), exact: true }).click();
    await page.locator('.source').nth(1).click();
    const invitation = page.locator('.detail h2[data-spare]');
    await invitation.waitFor();
    const spare = await invitation.evaluate(element => {
      const probe = document.createElement('i');
      probe.style.color = 'var(--spare)';
      element.append(probe);
      const expected = getComputedStyle(probe).color;
      probe.remove();
      const wedge = element.querySelector('.spare-pie circle:last-child');
      return { color: getComputedStyle(element).color, expected, pie: wedge ? getComputedStyle(wedge).stroke : null };
    });
    if (spare.color !== spare.expected) throw new Error('The use-freely sentence is not in its teal: ' + spare.color);
    if (spare.pie !== spare.expected) throw new Error('The use-freely sentence lost its pie: ' + spare.pie);
    await ui.capture('detail-use-freely');
    await page.getByRole('button', { name: await ui.t('menubar.ui.back'), exact: true }).click();
    await page.getByTitle(await ui.t('menubar.ui.expandUsage'), { exact: true }).click();
    await page.getByRole('button', { name: await ui.t('menubar.ui.range7'), exact: true }).click();
    await ui.capture('usage');
    await page.locator('.usage-page .task-row').click();
    if (await page.locator('html').getAttribute('data-opened-session') !== 'usage-task') {
      throw new Error('Usage task did not open its session');
    }
    await page.evaluate(() => {
      delete document.documentElement.dataset.quotaPainted;
      window.dispatchEvent(new Event('fixture-tray-hide'));
    });
    await page.locator('html[data-quota-painted=true]').waitFor();
    if (!await page.locator('.open-app').isVisible() || await page.locator('progress').count()) {
      throw new Error('Hidden tray did not prewarm its overview');
    }
    await page.evaluate(() => {
      window.__decode = HTMLImageElement.prototype.decode;
      HTMLImageElement.prototype.decode = () => new Promise(() => {});
      delete document.documentElement.dataset.quotaPainted;
      window.dispatchEvent(new Event('fixture-tray-show'));
      window.dispatchEvent(new Event('fixture-tray-hide'));
    });
    await page.locator('html[data-quota-painted=true]').waitFor({ timeout: 3000 })
      .catch(() => { throw new Error('Card never became ready while images could not decode'); });
    await page.evaluate(() => { HTMLImageElement.prototype.decode = window.__decode; });
    const selected = page.locator('.tabs button[aria-pressed=true]');
    await page.evaluate(() => window.dispatchEvent(new Event('fixture-toggle-unread')));
    await page.locator('.tabs button:nth-child(2)[aria-pressed=true]').waitFor();
    await page.evaluate(() => window.dispatchEvent(new Event('fixture-toggle-unread')));
    await page.locator('.tabs button:first-child[aria-pressed=true]').waitFor();
    await page.evaluate(() => window.dispatchEvent(new Event('fixture-tray-show')));
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const liquid = page.locator('.tube i').first();
    const animation = () => liquid.evaluate(el => getComputedStyle(el).animationName);
    const surfaceIs = (flat, same, failure) => page.waitForFunction(
      ([flat, same]) => (document.querySelector('.tube path')?.getAttribute('d') === flat) === same,
      [flat, same], { timeout: 3000 }).catch(() => { throw new Error(failure); });
    let flat = '';
    for (let opening = 0; opening < 2; opening++) {
      await page.evaluate(() => window.dispatchEvent(new Event('fixture-tray-hide')));
      await page.locator('.panel[data-visible=false]').waitFor();
      if (await animation() !== 'none') throw new Error('Hidden liquid started animating');
      flat = await page.locator('.tube path').first().getAttribute('d');
      if (!flat) throw new Error('Hidden liquid has no surface');
      await page.evaluate(() => window.dispatchEvent(new Event('fixture-tray-show')));
      await page.locator('.panel[data-visible=true]').waitFor();
      if (await animation() !== 'quota-rise') throw new Error('Liquid entrance missing');
      await surfaceIs(flat, false, 'Liquid surface stayed flat while opening');
    }
    await page.locator('.source').first().click();
    await page.locator('.page[data-leaving][data-kind=main]').waitFor().catch(() => { throw new Error('Overview did not slide out'); });
    const lingering = await page.locator('.page[data-leaving]').evaluate(el => {
      const [slide] = el.getAnimations();
      slide.pause();
      slide.currentTime = 100;
      const opacity = Number(getComputedStyle(el).opacity);
      slide.play();
      return opacity;
    });
    if (!(lingering < 0.5)) throw new Error('Overview lingers over the detail page: opacity ' + lingering);
    await page.locator('.page[data-leaving]').waitFor({ state: 'detached' });
    if (!await page.locator('.rings').isVisible()) throw new Error('Detail did not replace the overview');
    await page.getByRole('button', { name: await ui.t('menubar.ui.back'), exact: true }).click();
    await page.locator('.page[data-leaving][data-kind=sub]').waitFor().catch(() => { throw new Error('Detail did not slide out'); });
    await page.locator('.page[data-leaving]').waitFor({ state: 'detached' });
    if (await page.locator('.page').count() !== 1 || !await liquid.isVisible()) throw new Error('Overview did not return');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    if (await animation() !== 'none') throw new Error('Reduced motion still animates liquid');
    await surfaceIs(flat, true, 'Reduced motion still waves the liquid');
    await page.locator('.tabs button:nth-child(3)').click();
    await page.evaluate(() => window.dispatchEvent(new Event('fixture-toggle-unread')));
    await page.locator('.tabs button:first-child small').waitFor({ state: 'detached' });
    if (await selected.textContent() !== await ui.t('menubar.ui.tabUsage')) throw new Error('Visible tray changed tabs');
  },
};

async function checkUsageMoney(page, ui) {
  const amount = (value, currency = 'CNY') => new Intl.NumberFormat(ui.locale, { style: 'currency', currency }).format(value);
  await page.getByTitle(await ui.t('menubar.ui.expandUsage'), { exact: true }).click();
  await page.getByRole('button', { name: await ui.t('menubar.ui.range7'), exact: true }).click();
  const usage = page.locator('.usage-page');
  const total = usage.locator('.usage-total');
  if (!(await total.innerText()).startsWith('75.6M')) throw new Error('Range total lost token-first summary: ' + await total.innerText());
  for (const label of ['48.6M', '12.4M', '933K', '11.7M']) await usage.locator('.tile b', { hasText: label }).first().waitFor();
  const auxiliary = await ui.t('usageHistory.auxiliary.label');
  const auxiliaryRow = usage.locator('.tile .setting').filter({ has: page.getByText(auxiliary, { exact: true }) });
  await auxiliaryRow.getByText('2.0M', { exact: true }).waitFor();
  await usage.locator('small').filter({ hasText: '10.8M' }).first().waitFor();
  await usage.locator('small').filter({ hasText: amount(10001) }).first().waitFor();
  await ui.capture('usage-range');
  const chart = await usage.locator('.chart').boundingBox();
  await page.mouse.move(chart.x + 1, chart.y + chart.height / 2);
  await auxiliaryRow.waitFor({ state: 'hidden' });
  await page.mouse.move(chart.x + chart.width - 1, chart.y + chart.height / 2);
  await auxiliaryRow.getByText('2.0M', { exact: true }).waitFor();
  await usage.locator('small').filter({ hasText: amount(10001) }).first().waitFor();
  if (!(await total.innerText()).startsWith('75.6M')) throw new Error('Selected day lost token-first summary: ' + await total.innerText());
  await ui.capture('usage-day');
  await usage.getByText('12.4M', { exact: true }).first().waitFor();
  await usage.getByText(amount(26221.17, 'USD'), { exact: true }).waitFor();
  await ui.capture('usage-task');
}

async function checkCrowdedRow(page, ui) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForFunction(crowdedRowIssues, true, { timeout: 2000 }).catch(() => {});
  const issues = await page.evaluate(crowdedRowIssues, false);
  if (issues.length) throw new Error('Crowded source row is uneven: ' + issues.join('; '));
  await ui.capture('crowded', { locator: page.locator('.sources') });
}

async function checkDetailFit(page, ui) {
  await page.addStyleTag({ content: 'main { scrollbar-width: auto; scrollbar-color: auto; } main::-webkit-scrollbar { width: 10px; } main::-webkit-scrollbar-thumb { background: gray; }' });
  await page.evaluate(() => document.fonts.ready);
  await page.locator('.source').first().click();
  await page.locator('.rings').waitFor();
  await page.locator('.page[data-leaving]').waitFor({ state: 'detached' });
  const frames = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  const requested = async () => Number(await page.locator('html').getAttribute('data-quota-natural-height'));
  const failures = [];
  for (let width = 320; width <= 380; width += 2) {
    const heights = [];
    let settled = false;
    for (let round = 0; round < 6 && !settled; round++) {
      const height = await requested();
      heights.push(height);
      await page.setViewportSize({ width, height: Math.ceil(height) });
      await frames();
      settled = await requested() === height;
    }
    const overflow = await page.locator('main').evaluate(element => element.scrollHeight - element.clientHeight);
    if (!settled || overflow > 0) failures.push(`${width}px: asked for ${heights.join(' → ')}, overflow ${overflow}px`);
  }
  if (failures.length) throw new Error('Detail page never settled:\n' + failures.join('\n'));
  await ui.capture('detail-fit');
}

function crowdedRowIssues(settled) {
  const issues = [];
  const columns = [...document.querySelectorAll('.source')];
  if (columns.length !== 9) issues.push(`${columns.length} columns instead of 9`);
  const tops = columns.map(column => column.querySelector('.tube').getBoundingClientRect().top);
  if (Math.max(...tops) - Math.min(...tops) > 0.5) issues.push('tubes start at different heights: ' + tops.join(', '));
  for (const column of columns) {
    const box = column.getBoundingClientRect();
    const name = column.querySelector('.source > span:not(.logo)').textContent;
    const text = document.createRange();
    text.selectNodeContents(column.firstElementChild);
    const parts = { value: text.getBoundingClientRect(), tube: column.querySelector('.tube').getBoundingClientRect() };
    for (const [part, rect] of Object.entries(parts)) {
      if (rect.left < box.left - 0.5 || rect.right > box.right + 0.5) issues.push(`${name}: ${part} leaves its column`);
    }
  }
  return settled ? issues.length === 0 : issues;
}

async function checkUsageLens(page, ui) {
  await page.getByTitle(await ui.t('menubar.ui.expandUsage'), { exact: true }).click();
  const usage = page.locator('.usage-page');
  const modelsTab = usage.getByRole('button', { name: await ui.t('menubar.ui.lensModels'), exact: true });
  const enginesTab = usage.getByRole('button', { name: await ui.t('menubar.ui.lensEngines'), exact: true });
  if (await modelsTab.getAttribute('aria-pressed') !== 'true') throw new Error('Usage chart did not open on models');
  const split = usage.locator('.tile').first();
  for (const name of ['Opus 5.5', 'GPT-6.2 Astra', await ui.t('menubar.ui.other')]) {
    await split.locator('.setting').filter({ hasText: name }).first().waitFor();
  }
  await usage.locator('.list-title').filter({ hasText: await ui.t('menubar.ui.listTasks') }).waitFor();
  if (await usage.locator('.setting').count() !== await split.locator('.setting').count()) throw new Error('Model list still under the chart');
  const headline = usage.locator('.usage-total');
  const rangeTotal = await headline.innerText();
  await ui.capture('usage-models');
  const chart = usage.locator('.chart');
  const box = await chart.boundingBox();
  const rangeHeight = await page.locator('html').getAttribute('data-quota-natural-height');
  const pointerY = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width * 28 / 29, pointerY);
  await split.getByText(await ui.t('menubar.ui.noUsage'), { exact: true }).waitFor();
  if (!/^0\s/.test(await headline.innerText())) throw new Error('Empty day did not show zero tokens');
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  if (await page.locator('html').getAttribute('data-quota-natural-height') !== rangeHeight ||
      (await chart.boundingBox()).y !== box.y) throw new Error('Empty day moved the bottom-anchored chart');
  await page.mouse.move(box.x + box.width - 1, pointerY);
  await split.getByText('Opus 5.5', { exact: true }).waitFor();
  if (!(await headline.innerText()).startsWith('54.0M')) throw new Error('Adjacent day did not show its own usage');
  await page.mouse.move(box.x, box.y - 2);
  if (await headline.innerText() !== rangeTotal) throw new Error('Leaving the chart did not restore the range');
  await enginesTab.click();
  for (const name of ['Codex', 'Claude Code', 'Antigravity', 'DSH']) {
    await split.locator('.setting').filter({ hasText: name }).first().waitFor();
  }
  if (await split.locator('.setting').filter({ hasText: await ui.t('menubar.harness.acp') }).count()) {
    throw new Error('Engine tab fell back to the generic plugin engine');
  }
  if (await headline.innerText() !== rangeTotal) throw new Error('Engine tab changed the range total');
  await ui.capture('usage-engines');

  const today = async () => {
    const chart = await usage.locator('.chart').boundingBox();
    await page.mouse.move(chart.x + chart.width - 1, chart.y + chart.height / 2);
    const total = Number((await headline.innerText()).trim().split(/\s+/)[0].replace(/M$/, ''));
    const parts = (await split.locator('.setting b').allTextContents()).map(value => Number(value.replace(/M$/, '')));
    if (total !== parts.reduce((sum, value) => sum + value, 0)) throw new Error('Today’s legend does not add up to the headline');
    return total;
  };
  const engineToday = await today();
  if (engineToday !== 54) throw new Error('Today’s total does not match the fixture');
  await modelsTab.click();
  if (await today() !== engineToday) throw new Error('Switching usage tabs changed today’s total');
  await usage.getByRole('button', { name: await ui.t('menubar.ui.range7'), exact: true }).click();
  if (await today() !== engineToday) throw new Error('Switching the range changed today’s total');
  await usage.getByRole('button', { name: await ui.t('menubar.ui.range30'), exact: true }).click();
  await enginesTab.click();
}

async function checkCapacityPlans(page, ui) {
  await page.locator('.source').first().click();
  await page.locator('.rings').waitFor();
  const capacityFact = page.locator('.fact-card').first();
  await capacityFact.waitFor();
  await capacityFact.click();
  await page.locator('.fact-detail').first().waitFor();
  await ui.capture('detail-capacity');
  await page.getByRole('button', { name: await ui.t('menubar.ui.back'), exact: true }).click();
  await page.getByTitle(await ui.t('menubar.ui.expandUsage'), { exact: true }).click();
  const plansTab = page.getByRole('button', { name: await ui.t('menubar.ui.listPlans'), exact: true });
  await plansTab.click();
  const rows = page.locator('.plan-row');
  if (await rows.count() !== 4) throw new Error(`Expected 4 plan capacity rows, got ${await rows.count()}`);
  await ui.capture('usage-plans');
  await rows.first().click();
  await page.locator('.rings').waitFor();
  await page.getByRole('button', { name: await ui.t('menubar.ui.back'), exact: true }).click();
  await page.locator('.source').nth(1).click();
  await page.locator('.detail-segments').waitFor();
  await ui.capture('detail-antigravity');
}

async function checkDevices(page, ui) {
  const button = page.getByRole('button', { name: await ui.t('menubar.ui.devicesTitle'), exact: true });
  if ((await button.innerText()).trim() !== '3') throw new Error('Device button does not count the 3 other online devices');
  if (await button.getAttribute('data-controlled') !== 'true') throw new Error('Device button lost the remote-control dot');
  await ui.capture('devices-header', { locator: page.locator('header') });
  await button.click();
  await page.locator('.page[data-leaving]').waitFor({ state: 'detached' });
  const rows = page.locator('.device-row');
  if (await rows.count() !== 4) throw new Error(`Expected 4 online devices before opening Offline, got ${await rows.count()}`);
  await rows.first().getByText(await ui.t('menubar.ui.deviceThisComputer'), { exact: true }).waitFor();
  await rows.nth(1).getByText(await ui.t('menubar.ui.deviceControlling'), { exact: true }).waitFor();
  const offline = page.locator('.devices-toggle');
  await offline.click();
  if (await offline.getAttribute('aria-expanded') !== 'true' || await rows.count() !== 6) throw new Error('Offline devices did not unfold');
  await ui.capture('devices');
  await page.getByRole('button', { name: await ui.t('menubar.ui.devicesManage') }).click();
  if (await page.locator('html').getAttribute('data-opened-device-management') !== 'true') throw new Error('Device management did not open');
  await page.getByRole('button', { name: await ui.t('menubar.ui.back'), exact: true }).click();
  await page.locator('.page[data-leaving]').waitFor({ state: 'detached' });
  if (!await button.isVisible()) throw new Error('Overview did not return from the devices page');
  await button.click();
  await page.locator('.devices').waitFor();
  await page.evaluate(() => window.dispatchEvent(new Event('fixture-toggle-devices')));
  await button.waitFor({ state: 'detached' });
  await page.evaluate(() => window.dispatchEvent(new Event('fixture-toggle-devices')));
  await button.waitFor();
  await page.locator('.page[data-leaving]').waitFor({ state: 'detached' });
  if (await page.locator('.devices').count()) throw new Error('The devices page reopened when the list came back');
}

async function checkWindowPairs(page, ui) {
  await page.locator('.all-models').waitFor();
  const row = name => page.locator('.all-row').filter({ has: page.locator('.all-row-name', { hasText: name }) });
  const expected = { alex: ['72', '58'], mira: ['0', '65'], kai: ['70', '0'], nova: ['55', '0'], leo: ['40'], vick: ['88', '29'] };
  for (const [name, values] of Object.entries(expected)) {
    await page.waitForFunction(({ name, values }) => {
      const row = [...document.querySelectorAll('.all-row')].find(item => item.querySelector('.all-row-name')?.textContent === name);
      return JSON.stringify([...row.querySelectorAll('.all-row-value .count > :first-child')].map(item => item.textContent)) === JSON.stringify(values);
    }, { name, values });
  }
  if (!await row('kai').locator('.all-pair-credits').isVisible()) throw new Error('An account kept working by credits lost its credit balance');
  if (await row('vick').locator('.all-row-when').count() !== 1) throw new Error('An offline reading should state its age once');
  const overflow = await page.locator('.all-row[data-pair]').evaluateAll(rows => rows.flatMap(row =>
    [row, ...row.querySelectorAll('.all-pair-label, .all-pair-line, .all-row-when, .all-row-value')]
      .filter(item => item.scrollWidth > item.clientWidth + 1 || item.scrollHeight > item.clientHeight + 1)
      .map(item => `${item.className}: ${item.textContent}`)));
  if (overflow.length) throw new Error('Two-window rows overflow: ' + overflow.join(' | '));
  const edges = await page.locator('.all-row .quota-bar').evaluateAll(bars => new Set(bars.map(bar => Math.round(bar.getBoundingClientRect().right))).size);
  if (edges !== 1) throw new Error('Quota bars no longer share one right edge');
  await ui.capture('window-pairs');
}

async function checkRouting(page, ui) {
  const natural = Number(await page.locator('html').getAttribute('data-quota-natural-height'));
  await page.setViewportSize({ width: 368, height: Math.max(520, Math.ceil(natural)) });
  await page.locator('.quota-scope-tabs').waitFor();
  if (await page.locator('.source').count() !== 4) {
    throw new Error(`Expected 4 aggregated top-level provider tubes, got ${await page.locator('.source').count()}`);
  }
  if (await page.locator('.tube-stage[data-stack="2"]').count() < 2) {
    throw new Error('Expected 2-layer glass stack echoes for 3+ account providers');
  }
  if (await page.locator('.tube-stage[data-stack="1"]').count() !== 1) {
    throw new Error('Expected 1-layer glass stack echo for 2-account provider');
  }
  await ui.capture('routing-providers');

  await page.locator('.source').filter({ hasText: 'Anthropic' }).click();
  await page.locator('.branch-rail').waitFor();
  await page.locator('.quota-breadcrumb').waitFor();
  await ui.capture('routing-drill');

  await page.locator('.quota-crumb-btn').first().click();
  await page.locator('.quota-scope-tabs button').last().click();
  await page.locator('.all-models').waitFor();
  await ui.capture('routing-all-models');
}

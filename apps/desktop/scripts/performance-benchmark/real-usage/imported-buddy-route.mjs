import assert from 'node:assert/strict';

// The buddy drawer displays the saved route. Only the buddy-specific row in
// Settings > Model groups is editable. Keep the default and other buddies out
// of the selector even if their trigger has the same display text.
export async function configureImportedBuddyRoute(page, { bot, sid, name }, chooseRoute) {
  const session = '#/bots/' + encodeURIComponent(bot) + '/session/' + encodeURIComponent(sid);
  const drawer = session + '?settings=1&settingsPage=model';
  const modelSection = page.getByTestId('bot-model-controls');
  await page.evaluate(hash => { location.hash = hash; }, drawer);
  await modelSection.getByRole('button',{name:/^(去设置|前往設定|Open settings)$/}).click();
  const panel = page.getByTestId('model-settings-buddies');
  await panel.waitFor({state:'visible'});
  const ownRow = panel.getByTestId('bot-model-chain-editor').filter({has:page.getByText(name,{exact:true})});
  if (!(await ownRow.count())) {
    await panel.locator('button[data-settings-search-action="Gives a buddy that follows the default its own model"]').click();
    await page.getByRole('option',{name,exact:true}).click();
  }
  await ownRow.waitFor({state:'visible'});
  assert.equal(await ownRow.count(),1,'Expected one editable row for the imported buddy');
  const trigger = ownRow.locator('button[data-model-field]');
  const route = await chooseRoute(page,'pi',trigger);
  assert(route.offered && route.engine === 'pi' && route.provider === 'xd' && route.model,
    'Dedicated Pi account route not offered for imported buddy');

  // Read the selected anchor back from the buddy row after the save. A
  // visible offered option alone only proves that the catalog listed it.
  await trigger.click();
  const all = page.getByRole('button',{name:'全部',exact:true});
  if (await all.isVisible()) await all.click();
  const anchor = JSON.stringify('model::xd::'+route.model);
  await page.locator('[role="option"][data-unified-anchor='+anchor+'][aria-selected="true"]:visible')
    .locator('[data-unified-triple][title^="Pi"]').waitFor({state:'visible'});
  const savedTitle = await trigger.getAttribute('title');
  assert(savedTitle,'Saved buddy model has no displayed title');
  await page.keyboard.press('Escape');

  await page.evaluate(hash => { location.hash = hash; },drawer);
  const savedRoute = page.getByTestId('bot-primary-model-controls')
    .locator('button[data-model-field][title='+JSON.stringify(savedTitle)+']');
  await savedRoute.waitFor({state:'visible'});
  await page.getByRole('dialog').getByRole('button',{name:/^(关闭|關閉|Close)$/}).first().click();
  await page.waitForFunction(hash=>location.hash === hash,session,{timeout:20000});
  await page.locator('[data-chat-input-root] [contenteditable=true]:visible').waitFor({timeout:15000});
  return {...route,buddyId:bot,sessionId:sid,setting:'buddy-specific',savedTitle};
}

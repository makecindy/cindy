import assert from 'node:assert/strict';

const data = 'window.__uiPage.ctx.data';
const minutes = (count) => Date.now() - count * 60_000;
const roster = [
  ['日程助手', 'cindy', '今天的安排已同步'],
  ['写作伙伴', 'dash', '周报已整理好，请查看'],
  ['研究伙伴', 'lizi', '请选择接下来要研究的方向'],
  ['设计伙伴', 'dash', '新版图标已导出'],
  ['翻译伙伴', 'lizi', '英文版说明已完成'],
  ['评审伙伴', 'cindy', '这份方案可以继续推进'],
  ['测试伙伴', 'dash', '回归测试全部通过'],
  ['运营伙伴', 'lizi', '活动文案已排好'],
  ['资料伙伴', 'cindy', '参考资料已归档'],
  ['发布伙伴', 'dash', '发布说明等你确认'],
];
const profiles = roster.map(([name, preset, lastMessagePreview], index) => ({
  id: `mate-${index + 1}`, name, avatar: `cindy://avatar/preset/${preset}`, avatarColor: 'violet', channel: 'local',
  status: 'active', enabled: true, skills: [], capabilities: {}, createdAt: 0,
  lastMessageAt: minutes(index * 7 + 2), lastMessagePreview,
  sessions: [{ id: `chat-${index + 1}`, kind: 'chat', role: 'canonical' }],
}));

export default {
  name: 'collapsed-buddies-panel',
  entry: './fixture.tsx',
  viewport: { width: 760, height: 620 },
  real: 'Full CCAgentSidebarUpper in the collapsed rail, buddies button, rail panel store and shell, TeammatesSection rows, routing',
  notCovered: 'Real roster reads, remote and cloud buddies, conversation content and message delivery',
  stubs: {
    'src/renderer/contexts/AuthContext': 'export const useAuth = () => ({ user: { id: "ui-fixture" }, dataOwnerId: "ui-fixture", dataOwnerGeneration: 1, deviceId: "fixture-local" }); export const useOptionalAuthUser = () => ({ id: "ui-fixture" }); export const useOptionalAuthDeviceId = () => "fixture-local"; export const useOptionalDataOwnerGeneration = () => 1;',
    'src/renderer/features/bots/botStore': { partial: `const unread = { 'mate-3': 1 }; export const useBotProfiles = () => ${data}.profiles; export const useBotUnreadCounts = () => unread; export const useBotProfilesLoadState = () => 'ready'; export const hasLoadedBotProfiles = () => true;` },
    'src/renderer/features/bots/companionCloudStore': { partial: 'const snapshot = { enabled: false, actors: [], demotedBotIds: [] }; export const useCompanionCloud = () => snapshot;' },
  },
  cases: {
    default: {
      about: 'Hovering the buddies icon lists every buddy; choosing one switches to it and closes the panel',
      data: { profiles },
    },
  },
  async check(page, ui) {
    const button = page.locator('[data-rail-panel-trigger="teammates"]');
    const panel = page.locator('[data-rail-panel-level="1"]');
    const rows = panel.locator('button[draggable="true"]');
    const route = () => page.locator('[data-current-route]').getAttribute('data-current-route');
    await button.waitFor();
    assert.equal(await panel.count(), 0);

    await button.hover();
    await panel.waitFor();
    assert.equal(await rows.count(), profiles.length);
    assert.equal(await panel.locator('[aria-current="page"]').innerText().then((text) => text.includes('写作伙伴')), true);
    const [panelBox, buttonBox] = [await panel.boundingBox(), await button.boundingBox()];
    assert.ok(panelBox.x >= buttonBox.x + buttonBox.width, 'the panel opens to the right of the icon');
    assert.ok(panelBox.y >= 8 && panelBox.y + panelBox.height <= ui.viewport.height - 8, 'the panel stays inside the window');
    await page.waitForTimeout(700);
    assert.equal(await page.getByRole('tooltip').count(), 0, 'the icon tooltip does not cover the panel');

    await rows.nth(3).hover();
    await page.waitForTimeout(300);
    assert.equal(await panel.count(), 1, 'moving from the icon into the panel keeps it open');
    await rows.last().scrollIntoViewIfNeeded();
    await rows.last().click();
    await panel.waitFor({ state: 'detached' });
    assert.equal(await route(), '/bots/mate-10');

    await page.mouse.move(600, 500);
    await button.hover();
    await panel.waitFor();
    await rows.first().click({ button: 'right' });
    const pin = page.getByRole('menuitem', { name: await ui.t('bots.list.pin'), exact: true });
    await pin.waitFor();
    assert.equal(await panel.count(), 1, 'the buddy menu keeps the panel open');
    await page.keyboard.press('Escape');
    await pin.waitFor({ state: 'detached' });
    await page.mouse.move(600, 500);
    await panel.waitFor({ state: 'detached' });

    await button.focus();
    await page.keyboard.press('ArrowRight');
    await panel.waitFor();
    await page.waitForFunction(() => document.activeElement?.closest('[data-rail-panel]'));
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'detached' });
    assert.equal(await button.evaluate((node) => node === document.activeElement), true, 'Escape returns focus to the icon');

    await page.mouse.move(600, 500);
    await button.hover();
    await panel.waitFor();
  },
};

import assert from 'node:assert/strict';

const data = 'window.__uiPage.ctx.data';
const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();
const task = (id, title, minutes) => ({
  id, title, userId: 'ui-fixture', workingDir: '/fixture/project', projectDir: '/fixture/project', workspaceKind: 'project',
  model: 'fixture', effort: 'high', permissionMode: 'ask', status: 'active', sdkSessionId: null, totalTokenUsage: 0,
  totalCostUsd: 0, contextTokens: 0, contextWindow: 0, fastMode: false, clearedAt: null, pinnedAt: null,
  userSendAt: ago(minutes), lastActivityAt: ago(minutes), createdAt: ago(minutes + 60), updatedAt: ago(minutes),
  agentKind: 'codex', source: 'desktop', orcaRole: null, parentSessionId: null, forkedAtMessageId: null, worktreePath: null,
  usedProjectContext: false, extraDirs: [], _count: { messages: 4 },
});
const share = (sharedTaskId, sessionId, title, local) => ({
  sharedTaskId, sessionId, title, local, ownerAccountId: 'ui-fixture', hostDeviceId: local ? 'fixture-local' : 'fixture-office',
});
const sessions = [task('hosted-1', '发布前检查清单', 4), task('hosted-2', '新版图标评审', 38), task('ordinary-1', '普通任务', 2)];
const joined = [
  { ...task('joined-1', '活动页面联调', 1), share: 'share-joined-1' },
  { ...task('joined-2', '翻译稿校对', 95), share: 'share-joined-2' },
];
const owned = [
  share('share-hosted-1', 'hosted-1', '发布前检查清单', true),
  share('share-hosted-2', 'hosted-2', '新版图标评审', true),
  share('share-hosted-3', 'elsewhere-1', '办公室电脑上的周报', false),
];

export default {
  name: 'collapsed-shared-tasks-panel',
  entry: './fixture.tsx',
  viewport: { width: 760, height: 620 },
  real: 'Full CCAgentSidebarUpper in the collapsed rail, shared tasks icon, rail panel store and shell, SharedTasksSection rows and menus, routing',
  notCovered: 'Sharing service reads, invitations, connecting to a host computer and message delivery',
  stubs: {
    'src/renderer/contexts/AuthContext': 'export const useAuth = () => ({ user: { id: "ui-fixture" }, isAuthenticated: true, dataOwnerId: "ui-fixture", dataOwnerGeneration: 1, deviceId: "fixture-local" }); export const useOptionalAuthUser = () => ({ id: "ui-fixture" }); export const useOptionalAuthDeviceId = () => "fixture-local"; export const useOptionalDataOwnerGeneration = () => 1;',
    'src/renderer/features/device-link/remoteProjectsStore': {
      partial: `import { sharedTaskHostPeer as __peer } from '@cindy/device-link';
let __joined;
export const useRemoteProjectSessions = () => __joined ??= ${data}.joined.map(({ share, ...session }) => ({ ...session, deviceLinkDeviceId: __peer(share, 'fixture-friend') }));`,
    },
  },
  cases: {
    default: {
      about: 'Hovering the shared tasks icon lists hosted and joined tasks; choosing one opens it and closes the panel',
      data: { sessions, joined, owned },
    },
  },
  async check(page, ui) {
    const button = page.locator('[data-rail-panel-trigger="sharedTasks"]');
    const buddies = page.locator('[data-rail-panel-trigger="teammates"]');
    const projects = page.locator('[data-rail-panel-trigger="projects"]');
    const panel = page.locator('[data-rail-panel-level="1"]');
    const title = (text) => panel.getByText(text, { exact: true }).first();
    const arrived = (route) => page.locator(`[data-current-route="${route}"]`).waitFor({ state: 'attached' });
    const away = () => page.mouse.move(600, 560);
    await button.waitFor();
    assert.equal(await button.getAttribute('aria-label'), await ui.t('sharedTask.title'));
    const [buttonBox, buddiesBox, projectsBox] = [await button.boundingBox(), await buddies.boundingBox(), await projects.boundingBox()];
    assert.ok(buttonBox.y >= buddiesBox.y + buddiesBox.height, 'the shared tasks icon sits under buddies');
    assert.ok(buttonBox.y + buttonBox.height <= projectsBox.y, 'the shared tasks icon sits above projects');
    assert.equal(Math.round(buttonBox.x), Math.round(buddiesBox.x), 'the icons share one column');

    await button.hover();
    await panel.waitFor();
    for (const { title: text } of [...joined, ...owned]) assert.equal(await title(text).isVisible(), true, `${text} is listed`);
    assert.equal(await title('普通任务').count(), 0, 'ordinary tasks stay out of the panel');
    assert.equal(await panel.getByLabel(await ui.t('sharedTask.roleHost'), { exact: true }).count(), owned.length);
    const order = await Promise.all(['活动页面联调', '发布前检查清单', '新版图标评审', '翻译稿校对', '办公室电脑上的周报']
      .map(async (text) => (await title(text).boundingBox()).y));
    assert.deepEqual(order, [...order].sort((a, b) => a - b), 'the most recent shared task comes first');
    const panelBox = await panel.boundingBox();
    assert.ok(panelBox.x >= buttonBox.x + buttonBox.width, 'the panel opens to the right of the icon');
    assert.ok(panelBox.y >= 8 && panelBox.y + panelBox.height <= ui.viewport.height - 8, 'the panel stays inside the window');
    await page.waitForTimeout(700);
    assert.equal(await page.getByRole('tooltip').count(), 0, 'the icon tooltip does not cover the panel');

    await title('发布前检查清单').click({ button: 'right' });
    const taskMenu = page.locator('[data-radix-popper-content-wrapper] [role="menu"]');
    await taskMenu.waitFor();
    assert.equal(await panel.count(), 1, 'the task menu keeps the panel open');
    await page.keyboard.press('Escape');
    await taskMenu.waitFor({ state: 'detached' });
    await away();
    await panel.waitFor({ state: 'detached' });

    await button.hover();
    await title('活动页面联调').click();
    await panel.waitFor({ state: 'detached' });
    await arrived('/cc-agent/joined-1');

    await away();
    await button.hover();
    await title('发布前检查清单').click();
    await panel.waitFor({ state: 'detached' });
    await arrived('/cc-agent/hosted-1');

    await buddies.hover();
    await panel.waitFor();
    assert.equal(await title('翻译稿校对').count(), 0);
    await button.hover();
    await title('翻译稿校对').waitFor();
    assert.equal(await panel.count(), 1, 'only one panel is open at a time');
    await away();
    await panel.waitFor({ state: 'detached' });

    await button.focus();
    await page.keyboard.press('Enter');
    await panel.waitFor();
    await page.waitForFunction(() => document.activeElement?.closest('[data-rail-panel]'));
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'detached' });
    assert.equal(await button.evaluate((node) => node === document.activeElement), true, 'Escape returns focus to the icon');

    await button.hover();
    await panel.getByRole('button', { name: await ui.t('sharedTask.join'), exact: true }).click();
    const dialog = page.getByRole('dialog');
    await dialog.waitFor();
    assert.equal(await panel.count(), 0, 'joining closes the panel');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });

    await away();
    await button.hover();
    await panel.waitFor();
    await page.waitForTimeout(300);
  },
};

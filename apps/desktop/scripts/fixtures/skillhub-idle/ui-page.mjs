import assert from 'node:assert/strict';
import projects from '../skillhub-projects/ui-page.mjs';

const idle = [
  { name: 'photo-notes', description: '整理旅行照片并写成图文笔记。', lastUsedAt: Date.UTC(2026, 8, 3, 12) },
  { name: 'recipe-helper', description: '按冰箱里的食材推荐菜谱。', lastUsedAt: null },
  { name: 'meeting-poster', description: '把会议主题做成一张海报。', lastUsedAt: Date.UTC(2026, 8, 18, 12) },
];
const used = [
  { name: 'weekly-report', description: '汇总一周进展，生成周报草稿。' },
  { name: 'data-cleaner', description: '检查表格里的重复和缺失数据。' },
];

export default {
  name: 'skillhub-idle',
  entry: './skillhub-idle-fixture.tsx',
  viewport: { width: 960, height: 760 },
  real: 'Skill home, idle Skill reminder, review dialog, batch switch, undo toast and SkillHub store',
  notCovered: 'Real usage statistics, filesystem discovery and activation preferences; idle detection has separate unit coverage',
  stubs: projects.stubs,
  cases: {
    default: { about: 'Idle Skills are listed, turned off only after selection, and can be restored', data: { sessions: [], skills: [...idle, ...used] } },
    dismiss: { about: 'Dismissing the reminder hides it without changing any Skill', data: { dismiss: true, sessions: [], skills: [...idle, ...used] } },
    none: { about: 'No reminder without idle Skills', data: { none: true, sessions: [], skills: used } },
    many: { about: 'A long list scrolls inside a narrow window', viewport: { width: 420, height: 640 }, data: {
      many: true, sessions: [], skills: Array.from({ length: 18 }, (_, index) => ({
        name: `sample-skill-with-a-long-name-${index + 1}`, description: '用于检查长列表和窄窗口布局的示例技能说明。', lastUsedAt: null,
      })),
    } },
  },
  async ready(page) {
    await page.getByText(/weekly-report|sample-skill-with-a-long-name-1$/).first().waitFor();
  },
  async check(page, ui) {
    const reminder = page.locator('main, body').getByRole('status').filter({ has: page.getByRole('button') });
    const calls = () => page.evaluate(() => window.__idleCalls);
    if (ui.data.none) {
      await page.waitForTimeout(200);
      assert.equal(await reminder.count(), 0);
      return;
    }
    await reminder.first().waitFor();
    if (ui.data.dismiss) {
      await reminder.getByRole('button').last().click();
      await reminder.waitFor({ state: 'detached' });
      assert.deepEqual(await calls(), []);
      return;
    }
    await ui.capture('reminder');
    await reminder.getByRole('button').first().click();
    const dialog = page.getByRole('dialog');
    await dialog.waitFor();
    if (ui.data.many) {
      const box = await dialog.boundingBox();
      assert(box.x >= 0 && box.x + box.width <= 420 && box.y >= 0 && box.y + box.height <= 640);
      await ui.capture('many-dialog');
      return;
    }
    assert.equal(await dialog.locator('input[type=checkbox]:checked').count(), 0);
    await ui.capture('dialog');
    await dialog.getByText('photo-notes', { exact: true }).click();
    await dialog.getByText('recipe-helper', { exact: true }).click();
    await ui.capture('selected');
    assert.deepEqual(await calls(), []);
    await dialog.getByRole('button').last().click();
    await dialog.waitFor({ state: 'detached' });
    assert.deepEqual((await calls()).map(({ enabled }) => enabled), [false, false]);
    await ui.capture('disabled');
  },
};

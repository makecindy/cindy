import sharp from 'sharp';
const avatarData = 'data:image/png;base64,' + (await sharp(Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><path fill="white" d="M0 0h64v64H0z"/><rect width="64" height="64" rx="16" fill="#101015"/></svg>',
)).png().toBuffer()).toString('base64');
import assert from 'node:assert/strict';

export default {
  name: 'project-picker-aliases', entry: './picker-fixture.tsx', viewport: { width: 620, height: 440 },
  real: 'useProjectPickerOptions, useProjectAliases, FolderPickerPopover, SessionProjectMoveSubmenu, DefaultNewTaskWorkingDirSection and hidden project workspace reconciliation',
  notCovered: 'Real database persistence, full new-task submission and task relocation; fixture host supplies saved aliases and paths.',
  stubs: {'src/renderer/contexts/AuthContext': {partial: 'export const useAuth = () => ({dataOwnerId: "fixture", isAuthenticated: false});'}},
  cases: {
    automatic: {data: {avatarData}, about: 'Auto image and theme-based initials in the real project picker'},
    default: { about: 'New-task project picker displays the saved alias and selects the original directory' },
    move: { about: 'Move-task menu displays the same saved alias and selects the original directory' },
    'removed-local': { about: 'New Chat recovers Dialogue from a stored local project removed from the picker list' },
    'removed-local-default': { about: 'Switching from another computer to local skips a removed default directory' },
    'reselected-local-default': { about: 'Reselecting a hidden local default in Settings enables it for a fresh task' },
    'move-explicit-project': { about: 'Explicit membership is disabled even when execution uses a checkout' },
  },
  async ready(page) {
    await page.getByTestId('open-picker').or(page.getByTestId('local-default-selection')).waitFor();
  },
  async check(page, ui) {
    if (ui.case === 'reselected-local-default') {
      const selection = page.getByTestId('local-default-selection');
      assert.equal(await selection.textContent(), await ui.t('newChat.folderPicker.dialogue'));
      await ui.capture('removed-default-suppressed');
      const choose = page.getByRole('button', { name: await ui.t('settings.defaultNewTaskWorkingDir.choose'), exact: true });
      await choose.click();
      await choose.evaluate(button => new Promise(resolve => {
        if (!button.disabled) return resolve();
        const observer = new MutationObserver(() => {
          if (button.disabled) return;
          observer.disconnect();
          resolve();
        });
        observer.observe(button, { attributes: true, attributeFilter: ['disabled'] });
      }));
      await page.getByTestId('reopen-new-chat').click();
      assert.equal(await selection.textContent(), 'cindy');
      await ui.capture('reselected-default-restored');
      return;
    }
    const picker = page.getByTestId('open-picker');
    if (ui.case === 'removed-local' || ui.case === 'removed-local-default') {
      assert.equal(await picker.textContent(), ui.case === 'removed-local' ? 'cindy' : 'Remote Project');
      await ui.capture('remembered-project');
      await page.getByTestId('reopen-new-chat').click();
      await page.getByRole('button', { name: await ui.t('newChat.folderPicker.dialogue'), exact: true }).waitFor();
      await ui.capture('dialogue-after-removal');
      await picker.click();
      await page.getByText('D:/archive/cindy', { exact: true }).waitFor();
      assert.equal(await page.getByText('D:/work/cindy', { exact: true }).count(), 0);
      return;
    }
    await picker.click();
    await page.getByText('D:/work/cindy', { exact: true }).waitFor();
    if (!ui.case.startsWith('move')) {
      const project = page.getByRole('button').filter({ hasText: '项目新名称 · Cindy' });
      if (ui.case === 'automatic') {
        const image = project.locator('img');
        await image.waitFor();
        await image.evaluate(img => img.decode());
        await ui.capture('project-menu');
        const box = await image.boundingBox();
        assert.ok(box);
        const { data, info } = await sharp(await page.screenshot()).removeAlpha().raw().toBuffer({ resolveWithObject: true });
        const scale = info.width / await page.evaluate(() => innerWidth);
        const pixel = (x, y) => {
          const offset = (Math.floor(y * scale) * info.width + Math.floor(x * scale)) * info.channels;
          return [...data.subarray(offset, offset + 3)];
        };
        const background = pixel(box.x - 2, box.y + 1);
        for (const [x, y] of [
          [box.x + 0.5, box.y + 0.5],
          [box.x + box.width - 0.5, box.y + 0.5],
          [box.x + 0.5, box.y + box.height - 0.5],
          [box.x + box.width - 0.5, box.y + box.height - 0.5],
        ]) {
          assert.ok(pixel(x, y).every((channel, i) => Math.abs(channel - background[i]) <= 3),
            'Image corners must reveal the surrounding menu instead of opaque image pixels');
        }
      }
      else await project.locator('[data-project-monogram]').getByText('CY', {exact: true}).waitFor();
      await page.getByRole('button').filter({ hasText: 'D:/archive/cindy' }).locator('[data-project-monogram]').getByText('AC', {exact: true}).waitFor();
    }
    if (ui.case !== 'automatic') await ui.capture('project-menu');
    const renamed = page.getByText('项目新名称 · Cindy', { exact: true });
    assert.equal(await renamed.count(), 1, 'Saved alias must appear in the actual project menu');
    if (ui.case === 'move-explicit-project') {
      assert.equal(await page.getByRole('menuitem', { name: /项目新名称/ }).getAttribute('aria-disabled'), 'true');
      assert.equal(await page.getByTestId('selected-path').textContent(), '');
      await page.getByText('D:/archive/cindy', { exact: true }).click();
      assert.equal(await page.getByTestId('selected-path').textContent(), 'D:/archive/cindy');
      return;
    }
    await renamed.click();
    assert.equal(await page.getByTestId('selected-path').textContent(), 'D:/work/cindy');
  },
};

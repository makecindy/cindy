import assert from 'node:assert/strict';

export default {
  name: 'group-thread-tab-title',
  entry: './fixture.tsx',
  viewport: { width: 1080, height: 210 },
  real: 'RightSidebar TabStrip (pillVariant=chip), group-thread TabPillTitle/TabPillIcon, formatGroupThreadTabTitle and production themes/translations',
  notCovered: 'Server sync, live thread body loading, window detach/drag',
  cases: {
    default: { about: 'Before vs after group thread tab titles in the shared TabStrip' },
  },
  async check(page, ui) {
    const after = page.getByTestId('after-strip');
    await after.getByText('林溪：Cindy 侧边栏布局优化').waitFor();
    await after.getByText('Kai：伙伴列表状态显示不对').waitFor();
    await after.getByText('Ask Cindy：已完成 PR 排查，可以复测').waitFor();
    await after.getByText('林溪：[图片]').waitFor();
    await after.getByText('Christoph…：检查发布脚本').waitFor();
    assert.equal(await after.locator('[data-tab-pill]').count(), 5);
    await ui.capture('comparison');
  },
};

import assert from 'node:assert/strict';
import base from '../plugin-global-route/ui-page.mjs';

/**
 * Windows 固定侧栏入口的可点性(issue #14300)。
 *
 * 新建对话页顶部有一条页面自带的透明窗口拖拽条,覆盖内容区顶部 50px;MainLayout 的
 * 固定侧栏入口正好落在这条带子里。Electron 的拖拽区按**布局树先序**上报、重叠处
 * 靠后者胜(windowDrag.tsx),所以入口能不能点取决于两者的注册顺序,而不是几何。
 *
 * 本场景用真实 MainLayout + 真实 InvisibleWindowDragStrip 摆出这个局面,断言:
 *   ① 页面拖拽条在几何上确实与入口相交(否则场景不成立);
 *   ② 入口**之后**不得再有与它相交的拖拽区 —— 也就是入口的 no-drag 能挖掉它。
 */
export default {
  ...base,
  name: 'windows-fixed-sidebar-entry',
  entry: './fixture.tsx',
  viewport: { width: 960, height: 640 },
  cases: {
    default: {
      about: 'The Windows fixed sidebar entry stays clickable above a page-owned window drag strip',
    },
  },
  real: 'MainLayout（固定侧栏入口、ContentHeader、LayoutRoot、RightSidebar）与页面自带的 InvisibleWindowDragStrip',
  notCovered: '真实会话数据、插件安装与 Electron 原生窗口生命周期；Electron 的 app-region 命中要真机窗口复现，这里只核对 DOM 顺序与几何。',
  stubs: {
    ...base.stubs,
    // base 的这份 stub 落后于 MainLayout 的当前 import(少了 requestPublicGroup),
    // 单独补齐,免得本场景继承到过期签名。
    'src/renderer/features/bots/ChatInviteHost':
      'export const ChatInviteHost = () => null; export const reportMalformedChatInvite = () => {}; export const requestChatInvite = () => {}; export const requestPublicGroup = () => {};',
  },
  async ready(page) {
    await page.getByTestId('right-sidebar-fixed-trigger').waitFor();
  },
  async check(page, ui) {
    const report = await page.evaluate(() => {
      const entry = document.querySelector('[data-testid="right-sidebar-fixed-trigger"]');
      if (!entry) return { missing: true };
      const entryRect = entry.getBoundingClientRect();
      const dragRegions = Array.from(document.querySelectorAll('*')).flatMap((el) => {
        const region = getComputedStyle(el).getPropertyValue('-webkit-app-region');
        if (region.trim() !== 'drag') return [];
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return [];
        // DOCUMENT_POSITION_PRECEDING:入口排在该元素之前 —— 即该拖拽区注册得更晚。
        const registeredAfterEntry = Boolean(
          el.compareDocumentPosition(entry) & Node.DOCUMENT_POSITION_PRECEDING,
        );
        const intersects = !(
          rect.right <= entryRect.left ||
          rect.left >= entryRect.right ||
          rect.bottom <= entryRect.top ||
          rect.top >= entryRect.bottom
        );
        return [{
          registeredAfterEntry,
          intersects,
          rect: { top: rect.top, left: rect.left, width: rect.width, height: rect.height },
        }];
      });
      return {
        missing: false,
        entryRect: {
          top: entryRect.top,
          left: entryRect.left,
          width: entryRect.width,
          height: entryRect.height,
        },
        dragRegions,
      };
    });

    assert.equal(report.missing, false, '固定侧栏入口必须在场');
    if (report.missing) return;
    assert.ok(
      report.dragRegions.some((region) => region.intersects),
      `场景必须真的让页面拖拽条压住入口: ${JSON.stringify(report)}`,
    );
    assert.deepEqual(
      report.dragRegions
        .filter((region) => region.registeredAfterEntry && region.intersects)
        .map((region) => region.rect),
      [],
      `入口之后不得再有与它相交的拖拽区(后者会盖掉入口的 no-drag,点击被当成拖窗): ${JSON.stringify(report)}`,
    );
    await ui.capture('fixed-sidebar-entry');
  },
};

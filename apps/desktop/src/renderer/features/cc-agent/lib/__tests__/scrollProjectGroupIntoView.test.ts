// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { SIDEBAR_TOP_FADE_PX, scrollProjectGroupIntoView } from '../scrollIntoNearestView';

// 测试价值
// - 生产入口与可观察结果：CCAgentSidebarUpper 定位项目(命令面板回车、cindy://project)时调用
//   scrollProjectGroupIntoView(侧栏滚动容器, 项目组);断言侧栏最终的 scrollTop,即项目标题落点。
// - Bug／规则依据：项目组比侧栏可视区高时,block:'nearest' 从下往上定位只对齐组的底边,项目名停在
//   可视区上方;落到最顶端时又被 24px 顶部渐隐盖住发灰(2026-12 用户反馈,开源首版起就有)。
// - 现有覆盖缺口：此前没有任何用例覆盖定位滚动的落点。CCAgentSidebarUpper 里的调用只是把滚动容器
//   和项目组节点传进来,未单独覆盖。
// - 最小失败输入：可视区 400px、项目组 900px、标题在可视区上方 600px。
// - tier：unit(jsdom 无布局,几何用 getBoundingClientRect 桩给出)。
const VIEW_TOP = 100;
const VIEW_HEIGHT = 400;

function setup(groupTop: number, groupHeight: number, scrollTop = 1000) {
  const container = document.createElement('div');
  const group = document.createElement('div');
  const header = document.createElement('div');
  header.setAttribute('data-project-header', 'true');
  group.append(header);
  container.append(group);
  const rect = (top: number, height: number) => ({ top, bottom: top + height, height }) as DOMRect;
  container.getBoundingClientRect = () => rect(VIEW_TOP, VIEW_HEIGHT);
  group.getBoundingClientRect = () => rect(groupTop, groupHeight);
  header.getBoundingClientRect = () => rect(groupTop, 28);
  container.scrollTop = scrollTop;
  const scrollTo = vi.fn();
  container.scrollTo = scrollTo as unknown as HTMLElement['scrollTo'];
  scrollProjectGroupIntoView(container, group);
  const call = scrollTo.mock.calls[0]?.[0] as ScrollToOptions | undefined;
  return call?.top;
}

describe('scrollProjectGroupIntoView', () => {
  it('puts the title of a group taller than the view just below the top fade', () => {
    // 从下往上:标题在可视区上方 600px。
    expect(setup(VIEW_TOP - 600, 900)).toBe(1000 - 600 - SIDEBAR_TOP_FADE_PX);
    // 从上往下:标题在可视区下方,同样对齐顶部,而不是只露出组的底边。
    expect(setup(VIEW_TOP + 700, 900)).toBe(1000 + 700 - SIDEBAR_TOP_FADE_PX);
    // 标题已经完整可见:不动。
    expect(setup(VIEW_TOP + 40, 900)).toBeUndefined();
  });

  it('keeps nearest behaviour for a group that fits, leaving room for the top fade', () => {
    expect(setup(VIEW_TOP - 200, 120)).toBe(1000 - 200 - SIDEBAR_TOP_FADE_PX);
    expect(setup(VIEW_TOP + 500, 120)).toBe(1000 + 500 + 120 - VIEW_HEIGHT);
    expect(setup(VIEW_TOP + 100, 120)).toBeUndefined();
  });
});

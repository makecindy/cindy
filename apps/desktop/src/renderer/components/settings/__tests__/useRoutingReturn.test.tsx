// @vitest-environment jsdom
/**
 * 测试价值
 * - 生产入口与可观察结果：`useRoutingReturn`(供应商页 ProvidersSection 用它决定右栏上方该不该显示「返回智能路由」)，
 *   看从智能路由点进一个供应商、换页签的过渡、用户改选别的、回到智能路由这几步之后 `shown` 的值。
 * - Bug／规则依据：2026-11-28 用户裁决「从智能路由点到模型供应商时保留一个返回按钮」(docs/product-rules/model-groups.md §3.5)。
 *   实测过的 bug：设置页换页签用 startTransition，选中项先变、`routing` 晚一拍才变假；原来一看到 `routing` 还是真就把
 *   这一趟清掉，返回入口永远出不来。
 * - 现有覆盖缺口：供应商页与智能路由之间的来回此前没有测试。
 * - 最小失败输入：点进供应商后先以 `routing = true` 再渲染一次，然后才变假。
 * - tier：unit(jsdom，纯状态，不读文件、不发请求)。
 */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';

import { useRoutingReturn } from '../useRoutingReturn';

afterEach(() => cleanup());

const mount = () => renderHook(({ routing, selection }: { routing: boolean; selection: string }) => useRoutingReturn(routing, selection),
  { initialProps: { routing: true, selection: 'openai' } });

it('offers the way back once the provider page shows, even though routing turns off one render late', () => {
  const hook = mount();
  act(() => hook.result.current.begin('anthropic'));
  // 选中项已经变了，页签的过渡还没完成。
  hook.rerender({ routing: true, selection: 'anthropic' });
  expect(hook.result.current.shown).toBe(false);
  hook.rerender({ routing: false, selection: 'anthropic' });
  expect(hook.result.current.shown).toBe(true);
});

it('ends when the user picks another provider, returns to Smart routing or presses back', () => {
  const picked = mount();
  act(() => picked.result.current.begin('anthropic'));
  picked.rerender({ routing: false, selection: 'anthropic' });
  picked.rerender({ routing: false, selection: 'xai' });
  // 换回原来那个也不再是「从智能路由进来的那一页」。
  picked.rerender({ routing: false, selection: 'anthropic' });
  expect(picked.result.current.shown).toBe(false);

  const returned = mount();
  act(() => returned.result.current.begin('anthropic'));
  returned.rerender({ routing: false, selection: 'anthropic' });
  returned.rerender({ routing: true, selection: 'anthropic' });
  returned.rerender({ routing: false, selection: 'anthropic' });
  expect(returned.result.current.shown).toBe(false);

  const back = mount();
  act(() => back.result.current.begin('anthropic'));
  back.rerender({ routing: false, selection: 'anthropic' });
  act(() => back.result.current.end());
  expect(back.result.current.shown).toBe(false);
});

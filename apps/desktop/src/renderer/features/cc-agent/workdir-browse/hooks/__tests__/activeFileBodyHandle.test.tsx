// @vitest-environment jsdom

import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const confirmThree = vi.hoisted(() => vi.fn(async () => 'cancel'));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirmThree }),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { setActiveFileBodyHandle, getActiveFileBodyHandle } from '../../lib/activeFileBodyHandle';
import { useConfirmSwitchAwayIfDirty } from '../useConfirmSwitchAwayIfDirty';

function handle(name: string, hasPreview: boolean) {
  return {
    isDirty: () => true,
    save: async () => true,
    hasUnsavedAnnotationPreview: () => hasPreview,
    name,
  } as never;
}

describe('active file body handles', () => {
  // 测试价值
  // - 生产入口与可观察结果：两个挂载的 FileBodyView 分别注册 A/B，B 后注册且干净时，
  //   A 的切文件守卫仍必须读到 A 的未保存预览并阻止切换。
  // - Bug／规则依据：#11952 round 75 review PRRT_kwDOTgdRUs7ANjMj。
  // - 现有覆盖缺口：旧实现用 renderer-global singleton，隐藏页签最后注册会顶掉 active handle。
  // - 最小失败输入：A unsaved=true，B clean=false，调用 host=A 的 guard；修复前读到 B 并放行。
  // - tier：unit；hook + registry，单独运行低于 5s。
  it('resolves annotation ownership by file-body host', async () => {
    setActiveFileBodyHandle('host-a', handle('a', true));
    setActiveFileBodyHandle('host-b', handle('b', false));
    expect(getActiveFileBodyHandle('host-a')?.hasUnsavedAnnotationPreview()).toBe(true);

    const { result } = renderHook(() => useConfirmSwitchAwayIfDirty('host-a'));
    await expect(result.current('a.png', 'b.png')).resolves.toBe(false);

    setActiveFileBodyHandle('host-a', null);
    setActiveFileBodyHandle('host-b', null);
  });
});

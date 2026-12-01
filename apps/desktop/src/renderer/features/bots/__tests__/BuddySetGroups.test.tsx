// @vitest-environment jsdom
/**
 * 测试价值(本轮新增伙伴集成员菜单语义用例)
 * - 生产入口与可观察结果:桌面 BuddySetGroups 的「添加伙伴」子菜单用共享 DropdownMenuCheckboxItem 暴露
 *   已入集/未入集状态;读屏得到 role=menuitemcheckbox 与 aria-checked,姓名 textValue 保留,点击仍走原 assign/remove。
 * - Bug／规则依据:PR #11701 的 P2 review thread r4756082641;DESIGN.md §4「Menu checkmarks」。
 * - 现有覆盖缺口:teammatesSection.test.tsx 依赖真实 Radix 菜单且没有直接渲染 BuddySetGroups;本文件用最小
 *   子菜单替身隔离成员行语义,不能并入那个大文件而不替换它依赖的 Radix 行为。
 * - 最小失败输入:一个集、一个已入集伙伴、一个未入集伙伴;渲染成员菜单并分别点击两行。
 * - tier:unit(jsdom,真实组件 + UI 替身),纯同步、无真实等待。
 * - 实测耗时:单独运行本文件,不另开重复文件。
 */
import type { ReactNode } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import {
  assignBuddyToSet,
  createBuddySet,
  emptyBuddySets,
  type BuddySetsState,
} from '@cindy/maker-shared/buddy-sets';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { resolvedLanguage: 'en' } }) }));
vi.mock('lucide-react', () => ({
  ChevronDown: () => null, ChevronRight: () => null, Pencil: () => null,
  Plus: () => null, Trash2: () => null, Users: () => null,
}));
vi.mock('@/components/ui/tooltip', () => ({ Tip: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock('@/features/cc-agent/sidebar/SectionCollapse', () => ({ SectionCollapse: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuSub: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuSubTrigger: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuSubContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuCheckboxItem: ({ checked, onCheckedChange, textValue, children }: any) => (
    <button type="button" role="menuitemcheckbox" aria-checked={checked} data-text-value={textValue}
      onClick={() => onCheckedChange(!checked)}>{children}</button>
  ),
  DropdownMenuItem: ({ children, onSelect, disabled }: any) => (
    <button type="button" role="menuitem" disabled={disabled} onClick={onSelect}>{children}</button>
  ),
  DropdownMenuSeparator: () => <hr />,
}));

import { BuddySetGroups, toBuddySetRosterItem } from '../BuddySetGroups';

it('exposes buddy-set membership through controlled checkbox menu items', () => {
  let state: BuddySetsState = createBuddySet(emptyBuddySets(), 'set-1', 'Trio');
  state = assignBuddyToSet(state, 'buddy-a', 'set-1');
  const buddyA = toBuddySetRosterItem({ kind: 'bot', bot: { id: 'buddy-a', name: 'Mimi' } });
  const buddyB = toBuddySetRosterItem({ kind: 'bot', bot: { id: 'buddy-b', name: 'Nori' } });
  const onChange = vi.fn();

  render(<BuddySetGroups
    groups={[{ set: state.sets[0]!, rows: [buddyA] }] as any}
    candidates={[buddyA, buddyB] as any}
    buddySets={state}
    renderEntry={() => null}
    onChange={onChange}
    onNewSet={() => {}}
    onRename={() => {}}
  />);

  const rows = screen.getAllByRole('menuitemcheckbox');
  expect(rows).toHaveLength(2);
  expect(rows[0]!.getAttribute('aria-checked')).toBe('true');
  expect(rows[0]!.getAttribute('data-text-value')).toBe('Mimi');
  expect(rows[1]!.getAttribute('aria-checked')).toBe('false');
  expect(rows[1]!.getAttribute('data-text-value')).toBe('Nori');
  expect(screen.queryByText('✓')).toBeNull();

  fireEvent.click(rows[0]!);
  const removeChange = onChange.mock.calls[0]![0] as (current: BuddySetsState) => BuddySetsState;
  expect(removeChange(state).sets[0]?.buddyIds).toEqual([]);

  fireEvent.click(rows[1]!);
  const addChange = onChange.mock.calls[1]![0] as (current: BuddySetsState) => BuddySetsState;
  expect(addChange(state).sets[0]?.buddyIds).toEqual(['buddy-a', 'buddy-b']);
});

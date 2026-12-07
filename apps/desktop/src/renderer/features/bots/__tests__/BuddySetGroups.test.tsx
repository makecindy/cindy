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
import { useRef, useState, type ReactNode } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
  DropdownMenuCheckboxItem: ({ checked, onCheckedChange, textValue, children, ...props }: any) => (
    <button type="button" role="menuitemcheckbox" aria-checked={checked} aria-label={props['aria-label']} data-text-value={textValue}
      onClick={() => onCheckedChange(!checked)}>{children}</button>
  ),
  DropdownMenuItem: ({ children, onSelect, disabled }: any) => (
    <button type="button" role="menuitem" disabled={disabled} onClick={onSelect}>{children}</button>
  ),
  DropdownMenuSeparator: () => <hr />,
}));

import { BuddySetGroups, BuddySetNameDialog, labelAmbiguousBuddySetCandidates, toBuddySetRosterItem } from '../BuddySetGroups';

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

/**
 * 测试价值
 * - 生产入口与可观察结果:BuddySetGroups 的「添加伙伴」菜单对同名设备级伙伴同时展示电脑名,
 *   菜单项的 typeahead / 无障碍名称保留姓名与来源;唯一名字不附带来源副行。
 * - Bug／规则依据:PR #11701 的 P2 review thread r4764251966;DESIGN.md §4「Menu text」与
 *   task-sidebar.md「同名伙伴显示电脑名」。
 * - 现有覆盖缺口:既有 checkbox 语义用例只有不同名字,不检查同名成员的可辨识性。
 * - 最小失败输入:两位同名 Mimi 分别带 Mac / Studio 来源,外加一位唯一名字 Nori。
 * - tier:unit(jsdom,真实组件 + 菜单替身),纯同步、无真实等待。
 * - 实测耗时:沿用本文件既有定向单测,不另开文件。
 */
it('keeps same-name device buddies distinguishable in the member picker', () => {
  const state = createBuddySet(emptyBuddySets(), 'set-1', 'Trio');
  const buddyA = { ...toBuddySetRosterItem({ kind: 'bot', bot: { id: 'buddy-a', name: 'Mimi', deviceId: 'mac-a', deviceName: 'Mac' } }), device: 'Mac' } as any;
  const buddyB = { ...toBuddySetRosterItem({ kind: 'bot', bot: { id: 'buddy-b', name: 'Mimi', deviceId: 'mac-b', deviceName: 'Studio' } }), device: 'Studio' } as any;
  const buddyC = toBuddySetRosterItem({ kind: 'bot', bot: { id: 'buddy-c', name: 'Nori', deviceId: 'mac-b', deviceName: 'Studio' } }) as any;

  render(<BuddySetGroups
    groups={[{ set: state.sets[0]!, rows: [buddyA] }] as any}
    candidates={[buddyA, buddyB, buddyC] as any}
    buddySets={state}
    renderEntry={() => null}
    onChange={() => {}}
    onNewSet={() => {}}
    onRename={() => {}}
  />);

  const rows = screen.getAllByRole('menuitemcheckbox');
  expect(rows[0]!.getAttribute('aria-label')).toBe('Mimi · Mac');
  expect(rows[0]!.getAttribute('data-text-value')).toBe('Mimi · Mac');
  expect(rows[1]!.getAttribute('aria-label')).toBe('Mimi · Studio');
  expect(rows[1]!.getAttribute('data-text-value')).toBe('Mimi · Studio');
  expect(screen.getByText('Mac')).not.toBeNull();
  expect(screen.getByText('Studio')).not.toBeNull();
  expect(rows[2]!.getAttribute('aria-label')).toBe('Nori');
  expect(rows[2]!.getAttribute('data-text-value')).toBe('Nori');
  expect(rows[2]!.textContent).not.toContain('Studio');
});

/**
 * 测试价值
 * - 生产入口与可观察结果:labelAmbiguousBuddySetCandidates 只为同名且设备级伙伴补充电脑名,
 *   本地同名伙伴与唯一名字仍保持单行;电脑名由调用方既有的名册消歧函数生成。
 * - Bug／规则依据:PR #11701 的 P2 review thread r4764251966;task-sidebar.md「同名伙伴显示电脑名」。
 * - 现有覆盖缺口:菜单渲染用例只验证传入的来源如何展示,未验证候选列表何时附带来源。
 * - 最小失败输入:两位同名远程 Mimi、一个同名本地 Mimi,以及一个唯一名字 Nori。
 * - tier:unit(jsdom,纯函数 + 内存替身),无需 DOM 交互,沿用同文件环境避免新增文件开销。
 * - 实测耗时:沿用本文件既有定向单测,不另开文件。
 */
it('labels only ambiguous device-level buddy candidates', () => {
  const baseA = toBuddySetRosterItem({ kind: 'bot', bot: { id: 'buddy-a', name: 'Mimi', deviceId: 'mac-a', deviceName: 'Mac' } });
  const baseB = toBuddySetRosterItem({ kind: 'bot', bot: { id: 'buddy-b', name: 'Mimi', deviceId: 'mac-b', deviceName: 'Studio' } });
  const baseLocal = toBuddySetRosterItem({ kind: 'bot', bot: { id: 'buddy-local', name: 'Mimi' } });
  const baseUnique = toBuddySetRosterItem({ kind: 'bot', bot: { id: 'buddy-c', name: 'Nori', deviceId: 'mac-b', deviceName: 'Studio' } });
  const deviceLabel = vi.fn((device: { deviceId: string; name: string }) => device.name);

  const candidates = labelAmbiguousBuddySetCandidates([baseA, baseB, baseLocal, baseUnique], deviceLabel);
  expect(candidates.map((item) => item.device)).toEqual(['Mac', 'Studio', undefined, undefined]);
  expect(deviceLabel).toHaveBeenCalledTimes(2);
  expect(deviceLabel).toHaveBeenCalledWith({ deviceId: 'mac-a', name: 'Mac' });
  expect(deviceLabel).toHaveBeenCalledWith({ deviceId: 'mac-b', name: 'Studio' });
});

/**
 * 测试价值(本轮新增命名弹窗关闭生命周期用例)
 * - 生产入口与可观察结果:BuddySetNameDialog 在 CJK 输入法用 Escape 取消候选时保留弹窗与草稿,
 *   普通 Escape 仍关闭;每次关闭都把焦点还给打开弹窗的侧栏控件。
 * - Bug／规则依据:PR #11701 的两条 P2 review thread r4822327943 / r4822327958;
 *   DESIGN.md §6 的标准控件与键盘可达性,BotGroupCreateDialog / BotRosterView 既有同类做法。
 * - 现有覆盖缺口:已有命名用例只验证保存、取消与失败反馈,没有输入法 Escape 或焦点回收。
 * - 最小失败输入:聚焦 opener 后打开新建/重命名弹窗,分别以 isComposing / keyCode 229 / 普通 Escape
 *   触发键盘关闭,再用 Cancel、Escape、Submit 三条关闭路径检查 document.activeElement。
 * - tier:unit(jsdom,真实 Radix Dialog + 标准控件),纯同步、无真实等待,沿用本文件避免新增文件。
 * - 实测耗时:沿用本文件既有定向单测,不另开文件。
 */
function NameDialogHarness({ initialName = '' }: { initialName?: string }) {
  const [open, setOpen] = useState(false);
  const openerRef = useRef<HTMLButtonElement | null>(null);
  return <>
    <button ref={openerRef} type="button" onClick={() => setOpen(true)}>opener</button>
    <BuddySetNameDialog
      open={open}
      initialName={initialName}
      onOpenChange={setOpen}
      onSubmit={() => setOpen(false)}
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        openerRef.current?.focus({ preventScroll: true });
      }}
    />
  </>;
}

it.each([
  { label: 'isComposing', isComposing: true },
  { label: 'keyCode 229', keyCode: 229 },
])('keeps the naming draft while Escape only cancels IME composition ($label)', async (flags) => {
  const { label: _, ...keyFlags } = flags;
  const view = render(<NameDialogHarness />);
  const opener = screen.getByRole('button', { name: 'opener' });
  opener.focus();
  fireEvent.click(opener);
  const dialog = await screen.findByRole('dialog');
  const input = screen.getByRole('textbox', { name: /bots\.buddySets\.nameLabel/ }) as HTMLInputElement;
  fireEvent.change(input, { target: { value: 'Writers' } });

  fireEvent.keyDown(dialog, { key: 'Escape', ...keyFlags });
  expect(screen.getByRole('dialog')).toBeTruthy();
  expect(input.value).toBe('Writers');

  fireEvent.keyDown(dialog, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  view.unmount();
});

it.each(['create', 'rename'] as const)('restores focus to the opener after every %s close path', async (kind) => {
  for (const mode of ['cancel', 'escape', 'submit'] as const) {
    const view = render(<NameDialogHarness initialName={kind === 'rename' ? 'Trio' : ''} />);
    const opener = screen.getByRole('button', { name: 'opener' });
    opener.focus();
    fireEvent.click(opener);
    await screen.findByRole('dialog');
    const input = screen.getByRole('textbox', { name: /bots\.buddySets\.nameLabel/ });
    fireEvent.change(input, { target: { value: 'Writers' } });

    if (mode === 'cancel') {
      fireEvent.click(screen.getByRole('button', { name: /bots\.buddySets\.cancel/ }));
    } else if (mode === 'escape') {
      await act(async () => { fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' }); });
    } else {
      fireEvent.click(screen.getByRole('button', {
        name: kind === 'rename' ? /bots\.buddySets\.saveAction/ : /bots\.buddySets\.createAction/,
      }));
    }
    await waitFor(() => expect(document.activeElement).toBe(opener));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    view.unmount();
  }
});

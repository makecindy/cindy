// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { sidebarOwnerStorageKey } from '@/lib/sidebarOwnerStorage';
import { taskCreatorFilterKey } from '../cindyDeviceRoster';
import { changeFolders, partitionTeammates, useTeammateFolders } from '../teammateFolders';

const local = taskCreatorFilterKey({ id: 'writer' });
const remote = taskCreatorFilterKey({ id: 'writer', deviceId: 'other' });
const folders = [
  { id: 'a', name: '设计', members: [local], collapsed: false },
  { id: 'b', name: '研发', members: [remote], collapsed: true },
];

describe('伙伴编组', () => {
  beforeEach(() => {
    localStorage.clear();
    setDataOwnerGeneration('first', 1);
  });

  it('按设备区分相同 ID，换组时移出原组并展开目标组', () => {
    const moved = changeFolders(folders, { type: 'move', member: local, id: 'b' })!;
    expect(moved[0]?.members).toEqual([]);
    expect(moved[1]).toMatchObject({ members: [remote, local], collapsed: false });
    const entries = [local, 'other', 'chat', 'a', 'b', 'c', remote];
    const { sections, ungrouped } = partitionTeammates(entries, moved, key => key === 'chat' ? null : key);
    expect(sections[1]?.entries).toEqual([local, remote]);
    expect(ungrouped).toEqual(['other', 'chat', 'a', 'b', 'c']);
    expect(changeFolders(moved, { type: 'move', member: local, id: null })?.[1]?.members).toEqual([remote]);
  });

  it('拒绝空白、重名及已失效的编组，解散后成员回到未编组', () => {
    expect(changeFolders(folders, { type: 'create', member: local, name: ' ' })).toBeNull();
    expect(changeFolders(folders, { type: 'rename', id: 'a', name: ' 研发 ' })).toBeNull();
    expect(changeFolders(folders, { type: 'move', member: local, id: 'missing' })).toBeNull();
    const next = changeFolders(folders, { type: 'remove', id: 'a' })!;
    expect(partitionTeammates([local, remote], next, key => key).ungrouped).toEqual([local]);
  });

  it('在同账号视图间同步，重新挂载后保留折叠状态，切换账号不泄漏编组', () => {
    const first = renderHook(() => useTeammateFolders('first'));
    const second = renderHook((id: string) => useTeammateFolders(id), { initialProps: 'first' });
    act(() => { expect(first.result.current.save({ type: 'create', member: local, name: ' 设计 ' })).toBe(true); });
    const id = second.result.current.folders[0]!.id;
    act(() => { second.result.current.save({ type: 'rename', id, name: '绘画' }); });
    act(() => { first.result.current.save({ type: 'toggle', id }); });
    first.unmount();
    const restored = renderHook(() => useTeammateFolders('first'));
    expect(restored.result.current.folders).toEqual([{ id, name: '绘画', members: [local], collapsed: true }]);
    act(() => { setDataOwnerGeneration('second', 2); });
    second.rerender('second');
    expect(second.result.current.folders).toEqual([]);
    second.unmount();
    restored.unmount();
  });

  it('忽略无效存储，未登录时拒绝保存', () => {
    localStorage.setItem(sidebarOwnerStorageKey('sidebar.teammateFolders.v1', 'first'), '{');
    const { result, unmount } = renderHook(() => useTeammateFolders('first'));
    expect(result.current.folders).toEqual([]);
    unmount();
    const guest = renderHook(() => useTeammateFolders(null));
    expect(guest.result.current.save({ type: 'create', name: '设计', member: remote })).toBe(false);
    guest.unmount();
  });
});

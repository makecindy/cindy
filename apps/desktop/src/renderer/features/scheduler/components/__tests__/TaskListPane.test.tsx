// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { scheduleItemKey, type ScopedSchedule } from '../../lib/schedulerTransport';
import { __resetStoreForTest, handleSchedulerEvent, schedulesStore } from '../../lib/schedulesStore';
import { flattenVisualScheduleKeys, TaskListPane, type TaskListDeviceSection } from '../TaskListPane';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/features/remote-device/DeviceIcon', () => ({ DeviceIcon: () => null }));
vi.mock('../../hooks/useProjectLabel', () => ({ useProjectLabel: () => (dir: string) => dir }));
vi.mock('../TaskListCell', () => ({
  TaskListCell: ({ schedule, selected }: { schedule: ScopedSchedule['schedule']; selected: boolean }) => (
    <span aria-current={selected}>{schedule.id}</span>
  ),
}));

const collapseKey = 'xdt:scheduler.collapsedProjects';

afterEach(() => {
  cleanup();
  localStorage.removeItem(collapseKey);
  vi.unstubAllGlobals();
});

function schedules(deviceId: string | null, devicePlatform: string | null): ScopedSchedule[] {
  return ['C:\\Demo', 'c:/demo/'].map((workingDir, index) => {
    const id = index ? 'second' : 'first';
    return {
      key: scheduleItemKey(deviceId, id),
      deviceId,
      deviceName: deviceId,
      devicePlatform,
      deviceOnline: true,
      schedule: {
        id, name: id, prompt: '', kind: 'cron', cronExpr: '0 9 * * *', timezone: 'UTC',
        recurring: true, manual: false, agentKind: 'codex', workspaceKind: 'project',
        workingDir, useWorktree: false, notify: { desktop: true, feishu: false },
        status: 'active', createdAt: 1, updatedAt: index + 1,
      },
    };
  });
}

describe('scheduler project groups', () => {
  it('moves a paused local schedule on manual start without waiting for completion or reloading', async () => {
    const items = schedules(null, 'win32');
    const rows = items.map(({ schedule }, i) => ({
      ...schedule, status: 'paused' as const, lastFiredAt: i + 1, nextFireAt: 60,
    }));
    const list = vi.fn().mockResolvedValue(rows);
    vi.stubGlobal('electronAPI', { platform: 'win32', maker: { schedule: { list } } });
    const order = () => flattenVisualScheduleKeys(
      (schedulesStore.getSnapshot() ?? []).map((schedule, i) => ({ ...items[i], schedule })), false,
    );
    __resetStoreForTest();
    try {
      await schedulesStore.ensure();
      expect(order()).toEqual(['local:second', 'local:first']);
      handleSchedulerEvent({ type: 'fired', scheduleId: 'first', runId: 'r1', lastFiredAt: 3 });
      expect(order()).toEqual(['local:first', 'local:second']);
      expect(schedulesStore.getSnapshot()?.[0]).toEqual({ ...rows[0], lastFiredAt: 3 });
      expect(list).toHaveBeenCalledTimes(1);
    } finally {
      __resetStoreForTest();
    }
  });

  it.each([
    ['darwin', 'pc', 'win32', true],
    ['win32', 'mac', 'darwin', false],
    ['win32', 'unknown', null, false],
    ['win32', null, null, true],
    ['darwin', null, null, false],
  ] as const)('uses the target platform from %s to %s (%s)', (platform, device, target, grouped) => {
    vi.stubGlobal('electronAPI', { platform });
    const items = schedules(device, target);
    const keys = items.map((item) => item.key);
    expect(flattenVisualScheduleKeys(items, false)).toEqual(grouped ? keys.reverse() : keys);
  });

  function windowsDeviceProps() {
    vi.stubGlobal('electronAPI', { platform: 'darwin' });
    const deviceSections: TaskListDeviceSection[] = ['pc', 'other'].map((deviceId) => ({
      sectionKey: deviceId, deviceId, name: deviceId, platform: 'win32', online: true,
      loading: false, loadedOnce: true, error: null, items: schedules(deviceId, 'win32'),
    }));
    const items = deviceSections.flatMap((section) => section.items);
    return {
      items, deviceSections, showDeviceHeaders: true, unreadRunCounts: new Map(),
      onSelect: vi.fn(), statusFilter: 'all' as const, onStatusFilterChange: vi.fn(),
      searchQuery: '', onSearchQueryChange: vi.fn(), onTogglePause: vi.fn(), onDelete: vi.fn(),
      runtimeSnapshotsByDevice: new Map(), onOpenProjectConfig: vi.fn(), onReloadProject: vi.fn(),
      onCreateProjectSchedule: vi.fn(), width: 320, onResizeStart: vi.fn(), onResizeReset: vi.fn(),
    };
  }

  it.each([false, true])('keeps expired dialogue schedules last in the list and keyboard order with run history: %s', (hasRuns) => {
    const sample = schedules(null, null)[0];
    const items = (['active', 'paused', 'expired'] as const).map((status, index) => ({
      ...sample,
      key: scheduleItemKey(null, status),
      schedule: {
        ...sample.schedule, id: status, status, workspaceKind: 'dialogue' as const, workingDir: undefined,
        lastFiredAt: hasRuns ? 10 + index : undefined, updatedAt: hasRuns ? 3 - index : index + 1,
      },
    }));
    const expected = [items[1].key, items[0].key, items[2].key];
    const props = windowsDeviceProps();
    render(<TaskListPane {...props} items={items} showDeviceHeaders={false} deviceSections={undefined} selectedKey={null} />);
    expect(screen.getAllByRole('listitem').map((el) => el.dataset.scheduleKey)).toEqual(expected);
    expect(flattenVisualScheduleKeys(items, false)).toEqual(expected);
  });

  it('prioritizes project schedules only within the same expiration group', () => {
    const sample = schedules('pc', 'win32')[0];
    const items = (['active', 'expired'] as const).flatMap(status =>
      (['user', 'project'] as const).map(source => {
        const id = `${status}-${source}`;
        return {
          ...sample, key: scheduleItemKey('pc', id),
          schedule: { ...sample.schedule, id, status, source, lastFiredAt: source === 'user' ? 10 : 1 },
        };
      }),
    );
    expect(flattenVisualScheduleKeys(items, false)).toEqual([
      'pc:active-project', 'pc:active-user', 'pc:expired-project', 'pc:expired-user',
    ]);
  });

  it('keeps the original project path for actions and collapses both Windows spellings', () => {
    const props = windowsDeviceProps();
    render(<TaskListPane {...props} selectedKey={null} />);
    fireEvent.click(screen.getAllByLabelText('scheduler.list.section.createProjectAria')[0]);
    expect(props.onCreateProjectSchedule).toHaveBeenCalledWith('C:\\Demo', 'pc');
    for (const label of screen.getAllByText('C:\\Demo')) fireEvent.click(label);
    expect(screen.queryAllByRole('listitem')).toHaveLength(0);
    expect(JSON.parse(localStorage.getItem(collapseKey)!)).toEqual(['pc::c:/demo', 'other::c:/demo']);
  });

  it('expands the selected project only on its device after restoring collapsed groups', () => {
    localStorage.setItem(collapseKey, JSON.stringify(['pc::c:/demo', 'other::c:/demo']));
    render(<TaskListPane {...windowsDeviceProps()} selectedKey="pc:first" />);
    expect(JSON.parse(localStorage.getItem(collapseKey)!)).toEqual(['other::c:/demo']);
    expect(screen.getByText('first').getAttribute('aria-current')).toBe('true');
    expect(screen.getAllByRole('listitem').map((el) => el.dataset.scheduleKey)).toEqual([
      'pc:second', 'pc:first',
    ]);
  });
});

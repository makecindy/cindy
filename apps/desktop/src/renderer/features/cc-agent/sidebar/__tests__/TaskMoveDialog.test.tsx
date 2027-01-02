// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  __resetDeviceIconStoreForTests,
  recordKnownCloudDeviceIds,
  setDeviceCustomIcon,
} from '@/features/remote-device/deviceIconStore';
import { TaskMoveDialog } from '../TaskMoveDialog';
import { openMovedTask } from '../taskMoveClient';

const h = vi.hoisted(() => ({ request: vi.fn(), list: vi.fn(), dismiss: vi.fn() }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options && 'label' in options
        ? `${String(options.label)} (${String(options.reason)})`
        : options && 'source' in options
          ? `${key}:${String(options.name)}:${String(options.source)}`
          : options && 'name' in options
            ? `${key}:${String(options.name)}`
            : key,
  }),
}));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({ remoteProjectsStore: {} }));
vi.mock('@/components/ui/select', () => ({
  Select: (props: {
    label: string;
    value: string;
    disabled: boolean;
    options: Array<{ value: string; label: string }>;
    onValueChange(value: string): void;
  }) => (
    <select
      aria-label={props.label}
      value={props.value}
      disabled={props.disabled}
      onChange={(e) => props.onValueChange(e.target.value)}
    >
      {props.options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  ),
}));

const session = {
  id: 'task',
  title: 'Task',
  status: 'active',
  agentKind: 'cc',
  workspaceKind: 'project',
  deviceLinkDeviceId: 'A',
} as Session;

type Caps = Record<string, unknown> | Error;
let caps: Record<string, Caps>;
let moveInfo: Record<string, unknown>;

const device = (deviceId: string, extra: Record<string, unknown> = {}) => ({
  deviceId,
  name: deviceId,
  online: true,
  isSelf: false,
  controlEnabled: true,
  remoteControlEnabled: true,
  platform: 'darwin',
  ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  setDataOwnerGeneration('owner');
  caps = {
    A: { taskMove: true, teamMigration: true, agents: ['cc'] },
    B: { taskMove: true, teamMigration: true, agents: ['cc'], projects: ['/b/project'] },
    old: { agents: ['cc'] },
    codexOnly: { taskMove: true, agents: ['codex'] },
    broken: new Error('MIGRATION_FAILED'),
    local: { taskMove: true, agents: ['cc'] },
  };
  moveInfo = { running: false, bindings: [] };
  h.list.mockResolvedValue({
    devices: [
      device('A'),
      device('B'),
      device('offline', { online: false }),
      device('noControl', { remoteControlEnabled: false }),
      device('old'),
      device('codexOnly'),
      device('broken'),
      device('phone', { platform: 'ios' }),
      device('harmony', { platform: 'harmonyos', remoteControlEnabled: false }),
      device('browser', { platform: 'web' }),
      device('local', { isSelf: true }),
    ],
  });
  h.request.mockImplementation(async (deviceId: string | null, command: { action: string }) => {
    const id = deviceId ?? 'local';
    if (command.action === 'caps') {
      const value = caps[id];
      if (value instanceof Error) throw value;
      return { supported: true, deviceId: id, ...value };
    }
    if (command.action === 'move-info') return { supported: true, deviceId: id, moveInfo };
    if (command.action === 'estimate')
      return { supported: true, deviceId: id, estimate: { fileCount: 3, bytes: 2048 } };
    return { supported: true, deviceId: id };
  });
  Object.assign(window, {
    electronAPI: { deviceLink: { taskMigration: h.request, listDevices: h.list } },
  });
});
afterEach(() => {
  cleanup();
  __resetDeviceIconStoreForTests();
});

const mount = (task: Session = session, initialDeviceId?: string) =>
  render(<TaskMoveDialog session={task} initialDeviceId={initialDeviceId} onDismiss={h.dismiss} />);
const radio = (name: string) => screen.getByRole('radio', { name: new RegExp(`^${name}`) });
const startButton = () =>
  screen.getByRole('button', { name: /^taskMove\.dialog\.(start|choose)/ }) as HTMLButtonElement;
const offlineRow = () => screen.queryByRole('button', { name: 'taskMove.dialog.offlineCount' });

it('lists the other computers with the reason each one cannot take the task', async () => {
  mount();
  await waitFor(() => expect(radio('B').getAttribute('aria-checked')).toBe('true'));
  expect(screen.queryByRole('radio', { name: /^A/ })).toBeNull();
  expect(screen.queryByRole('radio', { name: /^phone/ })).toBeNull();
  expect(screen.queryByRole('radio', { name: /^harmony/ })).toBeNull();
  expect(screen.queryByRole('radio', { name: /^browser/ })).toBeNull();
  await waitFor(() => expect(radio('broken').textContent).toContain('unavailable.unreachable'));
  expect(screen.queryByRole('radio', { name: /^offline/ })).toBeNull();
  expect(offlineRow()!.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(offlineRow()!);
  expect(offlineRow()!.getAttribute('aria-expanded')).toBe('true');
  await waitFor(() =>
    expect(radio('offline').textContent).toContain('taskMove.dialog.unavailable.offline'),
  );
  expect(radio('noControl').textContent).toContain('taskMove.dialog.unavailable.remoteControl');
  expect(radio('old').textContent).toContain('taskMove.dialog.unavailable.upgrade');
  expect(radio('codexOnly').textContent).toContain('taskMove.dialog.unavailable.upgrade');
  for (const name of ['offline', 'noControl', 'old', 'codexOnly', 'broken'])
    expect((radio(name) as HTMLButtonElement).disabled).toBe(true);
  expect(radio('local').textContent).toContain('settings.devices.thisDevice');
  expect(h.request).toHaveBeenCalledWith(null, { action: 'caps' });
  expect(startButton().textContent).toBe('taskMove.dialog.start:B');
});

it('starts a move on the source computer with the arrival choice, remembers it, and closes', async () => {
  window.localStorage.setItem('cindy.taskMove.autoContinue', 'false');
  mount();
  await waitFor(() => expect((startButton() as HTMLButtonElement).disabled).toBe(false));
  const autoContinue = screen.getByRole('switch', { name: 'taskMove.dialog.autoContinue' });
  expect(autoContinue.getAttribute('aria-checked')).toBe('false');
  expect(screen.getByText('taskMove.dialog.autoContinueOff')).toBeTruthy();
  fireEvent.click(autoContinue);
  expect(screen.getByText('taskMove.dialog.autoContinueOn')).toBeTruthy();
  fireEvent.change(screen.getByRole('combobox', { name: 'taskMigration.project' }), {
    target: { value: '/b/project' },
  });
  fireEvent.click(startButton());
  await waitFor(() => expect(h.dismiss).toHaveBeenCalledOnce());
  expect(h.request).toHaveBeenCalledWith('A', {
    action: 'start',
    sessionId: 'task',
    targetDeviceId: 'B',
    targetProject: '/b/project',
    move: { autoContinue: true },
  });
  expect(window.localStorage.getItem('cindy.taskMove.autoContinue')).toBe('true');
});

it('asks how a running task moves, with what goes along and what stays behind', async () => {
  moveInfo = {
    running: true,
    bindings: [
      { kind: 'schedule', name: 'Nightly', moves: true },
      { kind: 'goal', moves: true },
      { kind: 'schedule', name: 'Hook', reason: 'webhook' },
      { kind: 'schedule', name: 'Group report' },
      { kind: 'im' },
    ],
  };
  mount();
  const stop = await screen.findByRole('radio', { name: 'taskMove.dialog.whenRunning.stop' });
  expect(
    screen
      .getByRole('radio', { name: 'taskMove.dialog.whenRunning.wait' })
      .getAttribute('aria-checked'),
  ).toBe('true');
  const list = (heading: string) =>
    [...screen.getByText(heading).nextElementSibling!.querySelectorAll('li')].map(
      (item) => item.textContent,
    );
  expect(list('taskMove.dialog.bindingsMove')).toEqual([
    'taskMove.bindings.scheduleNamed:Nightly',
    'taskMove.bindings.goal',
  ]);
  expect(list('taskMove.dialog.bindings')).toEqual([
    'taskMove.bindings.scheduleNamed:Hook (taskMove.bindingReasons.webhook)',
    'taskMove.bindings.scheduleNamed:Group report',
    'taskMove.bindings.im',
  ]);
  fireEvent.click(stop);
  await waitFor(() => expect((startButton() as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(startButton());
  await waitFor(() =>
    expect(h.request).toHaveBeenCalledWith(
      'A',
      expect.objectContaining({
        action: 'start',
        move: { autoContinue: true, whenRunning: 'stop' },
      }),
    ),
  );
});

it('follows the task while the dialog is open: the running choice shows only while it runs', async () => {
  vi.useFakeTimers();
  try {
    const flush = async (ms = 0) => {
      for (let i = 0; i < 5; i++) await act(() => vi.advanceTimersByTimeAsync(i ? 0 : ms));
    };
    const stop = () => screen.queryByRole('radio', { name: 'taskMove.dialog.whenRunning.stop' });
    mount();
    await flush();
    expect((startButton() as HTMLButtonElement).disabled).toBe(false);
    expect(stop()).toBeNull();
    moveInfo = { running: true, bindings: [] };
    await flush(2000);
    fireEvent.click(stop()!);
    moveInfo = { running: false, bindings: [] };
    await flush(2000);
    expect(stop()).toBeNull();
    fireEvent.click(startButton());
    await flush();
    expect(h.request).toHaveBeenCalledWith(
      'A',
      expect.objectContaining({ action: 'start', move: { autoContinue: true } }),
    );
  } finally {
    vi.useRealTimers();
  }
});

it('stops asking while the window is hidden and asks again as soon as it shows', async () => {
  vi.useFakeTimers();
  let onHidden: (hidden: boolean) => void = () => {};
  Object.assign(window.electronAPI, {
    onWindowHiddenChange: (callback: (hidden: boolean) => void) => {
      onHidden = callback;
      return () => {};
    },
  });
  try {
    const flush = async (ms = 0) => {
      for (let i = 0; i < 5; i++) await act(() => vi.advanceTimersByTimeAsync(i ? 0 : ms));
    };
    const asked = () =>
      h.request.mock.calls.filter(([, command]) => command.action === 'move-info').length;
    mount();
    await flush();
    const opened = asked();
    act(() => onHidden(true));
    await flush(10_000);
    expect(asked()).toBe(opened);
    moveInfo = { running: true, bindings: [] };
    act(() => onHidden(false));
    await flush();
    expect(asked()).toBe(opened + 1);
    expect(screen.getByRole('radio', { name: 'taskMove.dialog.whenRunning.stop' })).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it('counts only the code changes for a computer that rebuilds the rest from the repository', async () => {
  caps.B = { ...(caps.B as Record<string, unknown>), gitMove: true };
  const answer = h.request.getMockImplementation()!;
  h.request.mockImplementation(async (deviceId: string | null, command: Record<string, unknown>) =>
    command.action === 'estimate' && command.changesOnly
      ? {
          supported: true,
          deviceId,
          estimate: { fileCount: 12, bytes: 4096, changesOnly: { commits: 2 } },
        }
      : answer(deviceId, command),
  );
  mount();
  const location = () =>
    screen
      .getByRole('combobox', { name: 'taskMigration.project' })
      .querySelector('option[value="__default__"]')?.textContent;
  await waitFor(() => expect(screen.getByText(/taskMigration\.changesSummary/)).toBeTruthy());
  expect(h.request).toHaveBeenCalledWith('A', {
    action: 'estimate',
    sessionId: 'task',
    changesOnly: true,
  });
  await waitFor(() => expect(location()).toBe('taskMigration.sameRepository'));
  expect(screen.getByText('taskMigration.sameRepositoryHint')).toBeTruthy();
  fireEvent.click(radio('local'));
  await waitFor(() => expect(screen.getByText(/taskMigration\.fileSummary/)).toBeTruthy());
  expect(location()).toBe('taskMigration.newProject');
  expect(screen.getByText('taskMigration.newFolder')).toBeTruthy();
  fireEvent.click(radio('B'));
  fireEvent.click(radio('local'));
  await waitFor(() => expect(screen.getByText(/taskMigration\.fileSummary/)).toBeTruthy());
  expect(
    h.request.mock.calls.filter(([, command]) => command.action === 'estimate'),
  ).toEqual([
    ['A', { action: 'estimate', sessionId: 'task', changesOnly: true }],
    ['A', { action: 'estimate', sessionId: 'task' }],
  ]);
});

it('shows a capability refusal separately from offline and outdated destinations', async () => {
  caps.broken = new Error('[PRECONDITION_FAILED] MIGRATION_PEER_REJECTED');
  mount();
  await waitFor(() =>
    expect(radio('broken').textContent).toContain('taskMigration.errors.MIGRATION_PEER_REJECTED'),
  );
  expect((radio('broken') as HTMLButtonElement).disabled).toBe(true);
});

it.each([
  'MIGRATION_TASK_QUEUED',
  'MIGRATION_PEER_REJECTED',
  'MIGRATION_RELAY_BLOCKED',
  'MIGRATION_NO_SPACE',
  'MIGRATION_UNSUPPORTED',
  'MIGRATION_TARGET_UNREACHABLE',
  'MIGRATION_OUTCOME_UNKNOWN',
])('keeps the dialog open with the move failure %s', async (code) => {
  h.request.mockImplementation(async (deviceId: string | null, command: { action: string }) => {
    if (command.action === 'start') throw new Error('[PRECONDITION_FAILED] ' + code);
    const id = deviceId ?? 'local';
    return command.action === 'move-info'
      ? { supported: true, deviceId: id, moveInfo }
      : { supported: true, deviceId: id, ...(caps[id] as object) };
  });
  mount();
  await waitFor(() => expect((startButton() as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(startButton());
  expect((await screen.findByRole('alert')).textContent).toBe('taskMigration.errors.' + code);
  expect(h.dismiss).not.toHaveBeenCalled();
});

it.each([
  ['an old source computer', { A: { agents: ['cc'] } }, {}, 'taskMove.dialog.sourceUpgrade'],
  [
    'a task that cannot move',
    {},
    { running: false, bindings: [], blocked: 'MIGRATION_FEISHU_TASK' },
    'taskMigration.errors.MIGRATION_FEISHU_TASK',
  ],
] as const)('explains %s instead of offering to start', async (_label, capsPatch, info, text) => {
  Object.assign(caps, capsPatch);
  if ('blocked' in info) moveInfo = info;
  mount();
  expect((await screen.findByRole('alert')).textContent).toBe(text);
  expect(screen.queryByRole('button', { name: /^taskMove\.dialog\.start/ })).toBeNull();
});

it('only offers computers that take whole teams for an Orca lead', async () => {
  caps.B = { taskMove: true, agents: ['cc'] };
  caps.local = { taskMove: true, teamMigration: true, agents: ['cc'] };
  mount({ ...session, orcaRole: 'lead' });
  await waitFor(() => expect(radio('local').getAttribute('aria-checked')).toBe('true'));
  expect(radio('B').textContent).toContain('taskMove.dialog.unavailable.upgrade');
});

it('keeps the computer chosen for a retry when it can still take the task', async () => {
  mount(session, 'local');
  await waitFor(() => expect(radio('local').getAttribute('aria-checked')).toBe('true'));
  expect(radio('B').getAttribute('aria-checked')).toBe('false');
});

it('keeps a computer picked in the Move menu chosen when it cannot take the task, showing why', async () => {
  mount(session, 'old');
  await waitFor(() => expect(radio('old').textContent).toContain('taskMove.dialog.unavailable.upgrade'));
  expect(radio('B').getAttribute('aria-checked')).toBe('false');
  expect((startButton() as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(radio('B'));
  await waitFor(() => expect(radio('B').getAttribute('aria-checked')).toBe('true'));
  expect(startButton().textContent).toBe('taskMove.dialog.start:B');
});

it('lets a computer without the model take the task, and says which computer keeps providing it', async () => {
  moveInfo = { running: false, bindings: [], anyModel: true };
  caps.codexOnly = { taskMove: true, anyModel: true, partialMove: true, agents: ['codex'] };
  mount(session, 'codexOnly');
  await waitFor(() => expect(radio('codexOnly').getAttribute('aria-checked')).toBe('true'));
  expect(screen.getByText('taskMove.dialog.borrowsModel:codexOnly:A')).toBeTruthy();
  fireEvent.click(startButton());
  await waitFor(() =>
    expect(h.request).toHaveBeenCalledWith('A', expect.objectContaining({ targetDeviceId: 'codexOnly' })),
  );
  fireEvent.click(radio('B'));
  expect(screen.queryByText(/borrowsModel/)).toBeNull();
});

it('treats a plugin-engine task the same way, by the plugin it needs', async () => {
  moveInfo = { running: false, bindings: [], anyModel: true };
  const plugin = 'acp-plugin:agy:agy';
  caps.B = { taskMove: true, anyModel: true, partialMove: true, agents: ['cc', 'acp'], acpProviders: ['acp-plugin:other:engine'] };
  caps.local = { taskMove: true, anyModel: true, partialMove: true, agents: ['cc', 'acp'], acpProviders: [plugin] };
  mount({ ...session, agentKind: 'acp', providerId: plugin } as unknown as Session, 'B');
  await waitFor(() => expect(radio('B').getAttribute('aria-checked')).toBe('true'));
  expect(screen.getByText('taskMove.dialog.borrowsModel:B:A')).toBeTruthy();
  fireEvent.click(radio('local'));
  await waitFor(() => expect(radio('local').getAttribute('aria-checked')).toBe('true'));
  expect(screen.queryByText(/borrowsModel/)).toBeNull();
});

it('names the source computer as the one to update when only the destination is new enough', async () => {
  caps.codexOnly = { taskMove: true, anyModel: true, partialMove: true, agents: ['codex'] };
  mount();
  await waitFor(() =>
    expect(radio('codexOnly').textContent).toContain('taskMove.dialog.unavailable.sourceUpgrade'),
  );
  expect((radio('codexOnly') as HTMLButtonElement).disabled).toBe(true);
  cleanup();
  h.list.mockResolvedValue({ devices: [device('A', { app: 'cindy-host' }), device('codexOnly')] });
  mount();
  await waitFor(() =>
    expect(radio('codexOnly').textContent).toContain('taskMove.dialog.unavailable.model'),
  );
});

it('moves a task that already uses another computer’s model only to computers that understand it', async () => {
  moveInfo = { running: false, bindings: [], anyModel: true };
  caps.local = { taskMove: true, anyModel: true, partialMove: true, agents: ['cc'] };
  mount({ ...session, agentDeviceId: 'noControl' } as Session);
  await waitFor(() => expect(radio('local').getAttribute('aria-checked')).toBe('true'));
  expect(radio('B').textContent).toContain('taskMove.dialog.unavailable.upgrade');
});

it('shows offline computers at once when nothing else is there or one was picked', async () => {
  const first = mount(session, 'offline');
  await waitFor(() => expect(radio('offline')).toBeTruthy());
  fireEvent.click(offlineRow()!);
  expect(offlineRow()!.getAttribute('aria-expanded')).toBe('false');
  first.unmount();
  h.list.mockResolvedValue({ devices: [device('A'), device('offline', { online: false })] });
  mount();
  await waitFor(() => expect(radio('offline')).toBeTruthy());
  expect(offlineRow()).toBeNull();
  expect(startButton().textContent).toBe('taskMove.dialog.choose');
  expect(startButton().disabled).toBe(true);
});

it.each([
  ['rebuildable', 'taskMove.dialog.leavesRebuildable', true],
  ['files', 'taskMove.dialog.leavesFiles', false],
] as const)('moves a project that cannot go whole (%s) and says what stays', async (leaves, note, summary) => {
  moveInfo = { running: false, bindings: [], anyModel: true };
  caps.local = { taskMove: true, anyModel: true, partialMove: true, agents: ['cc'] };
  const answer = h.request.getMockImplementation()!;
  h.request.mockImplementation(async (deviceId: string | null, command: { action: string }) =>
    command.action === 'estimate'
      ? { supported: true, deviceId, estimate: { fileCount: 3, bytes: 2048, leaves } }
      : answer(deviceId, command),
  );
  mount();
  await screen.findByText(note);
  await waitFor(() => expect(radio('local').getAttribute('aria-checked')).toBe('true'));
  expect(!!screen.queryByText(/taskMigration\.fileSummary/)).toBe(summary);
  expect(radio('B').textContent).toContain('taskMove.dialog.unavailable.upgrade');
  expect(startButton().disabled).toBe(false);
});

it('takes waiting messages along when nothing is running, to computers that understand it', async () => {
  moveInfo = { running: false, bindings: [], anyModel: true, queued: true };
  caps.local = { taskMove: true, anyModel: true, partialMove: true, agents: ['cc'] };
  mount();
  await screen.findByText('taskMove.dialog.queuedAlong');
  await waitFor(() => expect(radio('local').getAttribute('aria-checked')).toBe('true'));
  expect(screen.queryByText('taskMove.dialog.queued')).toBeNull();
  expect(radio('B').textContent).toContain('taskMove.dialog.unavailable.upgrade');
  expect(startButton().disabled).toBe(false);
});

it('does not offer waiting messages to a computer that takes any model but cannot pass them on', async () => {
  moveInfo = { running: false, bindings: [], anyModel: true, queued: true };
  caps.local = { taskMove: true, anyModel: true, agents: ['cc'] };
  mount();
  await screen.findByText('taskMove.dialog.queuedAlong');
  await waitFor(() => expect(radio('local').textContent).toContain('taskMove.dialog.unavailable.upgrade'));
});

it('stops a project over the file limit before an older source computer starts the move', async () => {
  const answer = h.request.getMockImplementation()!;
  h.request.mockImplementation(async (deviceId: string | null, command: { action: string }) => {
    if (command.action === 'estimate') throw new Error('[PRECONDITION_FAILED] MIGRATION_TOO_MANY_FILES');
    return answer(deviceId, command);
  });
  mount();
  expect((await screen.findByRole('alert')).textContent).toBe('taskMigration.estimateTooManyFiles');
  expect(startButton().disabled).toBe(true);
});

it('renders each computer with its own device icon', async () => {
  h.list.mockResolvedValue({
    devices: [
      device('studio', { name: 'Dash的Mac Studio', deviceInfo: { modelLabel: 'Mac Studio (M2 Ultra)' } }),
      device('cloud-host', { name: '硅谷 Host', platform: 'linux', app: 'cindy-host' }),
      device('custom-mac', { name: 'MacBook 16' }),
    ],
  });
  recordKnownCloudDeviceIds(['cloud-host']);
  setDeviceCustomIcon('custom-mac', 'rocket');
  mount();
  const icon = (name: string) =>
    screen
      .getByRole('radio', { name: new RegExp(`^${name}`) })
      .querySelector('[data-task-move-device-icon="true"]');
  await screen.findByRole('radio', { name: /^MacBook 16/ });
  expect(icon('Dash的Mac Studio')?.querySelector('.lucide-monitor')).toBeNull();
  expect(icon('Dash的Mac Studio')?.querySelector('svg')).not.toBeNull();
  expect(icon('硅谷 Host')?.querySelectorAll('svg path').length).toBeGreaterThanOrEqual(2);
  expect(icon('MacBook 16')?.querySelector('.lucide-rocket')).not.toBeNull();
});

it('skips listDevices when Device Link is stopped and keeps source capability errors visible', async () => {
  const getState = vi.fn().mockResolvedValue({ linkStatus: 'stopped' });
  Object.assign(window, {
    electronAPI: { deviceLink: { getState, taskMigration: h.request, listDevices: h.list } },
  });
  const first = mount();
  await screen.findByText('taskMigration.noDevices');
  expect(h.list).not.toHaveBeenCalled();
  first.unmount();

  const navigate = vi.fn();
  await expect(openMovedTask(navigate, 'B', 'task')).rejects.toThrow('MIGRATION_TARGET_NOT_READY');
  expect(h.list).not.toHaveBeenCalled();

  getState.mockResolvedValue({ linkStatus: 'online' });
  h.list.mockRejectedValueOnce(new Error('[PERMISSION_DENIED] Device Link requires a Cindy account.'));
  const second = mount();
  await screen.findByText('taskMigration.noDevices');
  expect(screen.queryByRole('alert')).toBeNull();
  second.unmount();

  h.list.mockResolvedValueOnce({ devices: [device('B')] });
  caps.A = new Error('[PERMISSION_DENIED] source denied');
  mount();
  await screen.findByRole('alert');
});

describe('a computer that is asleep', () => {
  let presence: (snapshot: { deviceId: string; online: boolean }) => void;
  const wakeDevice = vi.fn();
  const stopListening = vi.fn();

  beforeEach(() => {
    wakeDevice.mockReset().mockResolvedValue({ ok: true });
    stopListening.mockReset();
    caps.offline = { taskMove: true, teamMigration: true, agents: ['cc'], projects: ['/o/project'] };
    Object.assign(window.electronAPI.deviceLink, {
      getWolStatus: async () => ({ offlineTargets: { offline: { deviceId: 'offline', canWake: true } } }),
      wakeDevice,
      onPresenceChanged: (cb: typeof presence) => {
        presence = cb;
        return stopListening;
      },
    });
  });
  const startAsleep = async () => {
    mount(session, 'offline');
    await waitFor(() => expect(radio('offline').getAttribute('aria-checked')).toBe('true'));
    expect(radio('offline').textContent).toContain('taskMove.wakes');
    await waitFor(() => expect(startButton().disabled).toBe(false));
    fireEvent.click(startButton());
    await waitFor(() => expect(wakeDevice).toHaveBeenCalledWith('offline'));
  };
  const starts = () => h.request.mock.calls.filter(([, command]) => command.action === 'start');

  it('is woken up first and then receives the task', async () => {
    await startAsleep();
    expect(screen.getByRole('button', { name: 'taskMove.dialog.waking:offline' })).toBeTruthy();
    expect(starts()).toHaveLength(0);
    presence({ deviceId: 'B', online: true });
    presence({ deviceId: 'offline', online: true });
    await waitFor(() => expect(h.dismiss).toHaveBeenCalledOnce());
    expect(starts()).toEqual([['A', expect.objectContaining({ targetDeviceId: 'offline' })]]);
    expect(stopListening).toHaveBeenCalledOnce();
  });

  it('keeps the task here when it turns out unable to take it', async () => {
    caps.offline = { agents: ['cc'] };
    await startAsleep();
    presence({ deviceId: 'offline', online: true });
    await waitFor(() => expect(radio('offline').textContent).toContain('taskMove.dialog.unavailable.upgrade'));
    expect(starts()).toHaveLength(0);
    expect(h.dismiss).not.toHaveBeenCalled();
  });

  it('says why it could not be woken and lets the user try again', async () => {
    wakeDevice.mockResolvedValue({ ok: false, errorCode: 'WOL_LAN_MISMATCH' });
    await startAsleep();
    expect((await screen.findByRole('alert')).textContent).toBe('settings.devices.wol.noLanProxy');
    expect(starts()).toHaveLength(0);
    expect(startButton().disabled).toBe(false);
  });

  it('does not move the task after the dialog was closed while waking', async () => {
    await startAsleep();
    const cancel = screen.getByRole('button', { name: 'taskMigration.cancel' }) as HTMLButtonElement;
    expect(cancel.disabled).toBe(false);
    fireEvent.click(cancel);
    expect(h.dismiss).toHaveBeenCalledOnce();
    cleanup();
    await waitFor(() => expect(stopListening).toHaveBeenCalledOnce());
    presence({ deviceId: 'offline', online: true });
    await Promise.resolve();
    expect(starts()).toHaveLength(0);
  });
});

it('waits for queued messages instead of asking when to move', async () => {
  moveInfo = { running: true, bindings: [], queued: true };
  mount();
  await waitFor(() => expect(startButton().disabled).toBe(false));
  await screen.findByText('taskMove.dialog.queued');
  expect(screen.queryByRole('radiogroup', { name: 'taskMove.dialog.running' })).toBeNull();
  fireEvent.click(startButton());
  await waitFor(() => expect(h.dismiss).toHaveBeenCalledOnce());
  expect(h.request).toHaveBeenCalledWith('A', expect.objectContaining({
    action: 'start', move: expect.objectContaining({ whenRunning: 'wait' }),
  }));
});

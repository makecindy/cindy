// @vitest-environment jsdom
import { act, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import {
  OrcaTeamPanelView,
  OrcaWorkerDispatchView,
  OrcaWorkerEditView,
  OrcaWorkerFormView,
  OrcaWorkerManageView,
} from '@/session/ContextSheetCollabView';
import type { OrcaTeamWorker, OrcaWorkerFormValue } from '@/session/orcaTeam';

vi.mock('react-i18next', async importOriginal => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  Pressable: ({ children, onPress, testID, disabled }: { children?: ReactNode | ((state: { pressed: boolean }) => ReactNode); onPress?: (event: { stopPropagation?: () => void }) => void; testID?: string; disabled?: boolean }) => (
    <button data-testid={testID} disabled={disabled} onClick={() => onPress?.({ stopPropagation: () => {} })}>
      {typeof children === 'function' ? children({ pressed: false }) : children}
    </button>
  ),
  View: 'div',
}));
vi.mock('lucide-react-native', () => ({
  Archive: () => null,
  ChevronDown: () => null,
  ChevronUp: () => null,
  CirclePause: () => null,
  CircleStop: () => null,
  Ellipsis: () => null,
  MessageSquare: () => null,
  Monitor: () => null,
  Pencil: () => null,
  Send: () => null,
  UserPlus: () => null,
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock('@/session/permissionPresentation', () => ({
  permissionAccentColor: () => '',
  permissionPresentation: (mode: string) => ({ Icon: () => null, label: mode, accent: 'neutral' }),
}));
vi.mock('@/session/orcaWorkerRoles', () => ({ orcaRoleDisplayName: (role: string) => role }));
vi.mock('@/theme', () => ({
  fontWeight: {}, iconSize: {}, iconStroke: {}, lineHeight: {}, radius: {}, spacing: {}, typeScale: {},
  useTheme: () => ({ colors: {} }),
  useThemedStyles: (make: (colors: Record<string, string>) => Record<string, unknown>) => make({}),
}));
vi.mock('@/session/ContextSheet', () => {
  const SelectRow = (props: {
    testID?: string; value: string; disabled?: boolean;
    options: Array<{ id: string; label: string; disabled?: boolean }>;
    onChange(value: string): void;
  }) => <select data-testid={props.testID} value={props.value} disabled={props.disabled}
    onChange={event => props.onChange(event.target.value)}>
    {props.options.map(option => <option key={option.id} value={option.id} disabled={option.disabled}>{option.label}</option>)}
  </select>;
  return {
    ContextSheetGroup: ({ children, footer }: { children: ReactNode; footer?: string | null }) => <div>{children}{footer ? <span data-testid="group-footer">{footer}</span> : null}</div>,
    ContextSheetInfoCard: ({ title, badge, subtitle, path, testID }: { title: string; badge?: string; subtitle?: string | null; path?: string | null; testID?: string }) => (
      <div data-testid={testID}>{title}{badge ? ` ${badge}` : ''}{subtitle ? ` ${subtitle}` : ''}{path ? ` ${path}` : ''}</div>
    ),
    ContextSheetChoiceRow: SelectRow, ContextSheetSelectRow: SelectRow,
    ContextSheetChipRow: ({ chips, onChange, testID }: { chips: Array<{ id: string; label: string }>; onChange(id: string): void; testID?: string }) => (
      <div data-testid={testID}>
        {chips.map((chip) => <button key={chip.id} data-testid={`${testID}.${chip.id}`} onClick={() => onChange(chip.id)}>{chip.label}</button>)}
      </div>
    ),
    ContextSheetRow: ({
      testID,
      onPress,
      disabled,
      trailing,
      trailingAction,
      value,
      valueTestID,
      label,
    }: {
      testID?: string;
      onPress?(): void;
      disabled?: boolean;
      trailing?: ReactNode;
      trailingAction?: { testID?: string; onPress(): void; disabled?: boolean; accessibilityLabel?: string };
      value?: string;
      valueTestID?: string;
      label?: string;
    }) => (
      <div>
        <button data-testid={testID} disabled={disabled} onClick={onPress}>{label}</button>
        {value ? <span data-testid={valueTestID}>{value}</span> : null}
        {trailingAction ? (
          <button
            aria-label={trailingAction.accessibilityLabel}
            data-testid={trailingAction.testID}
            disabled={disabled || trailingAction.disabled}
            onClick={trailingAction.onPress}
          />
        ) : null}
        {typeof trailing !== 'string' ? trailing : null}
      </div>
    ),
    // 模型入口现在是任务框里工具行右侧的按钮。
    ContextSheetTextField: ({ testID, value, onChange, toolbar }: { testID?: string; value: string; onChange(v: string): void; toolbar?: { action: { testID?: string; onPress(): void } } }) => (
      <div>
        <input data-testid={testID} value={value} onChange={event => onChange(event.target.value)} />
        {toolbar ? <button data-testid={toolbar.action.testID} onClick={toolbar.action.onPress} /> : null}
      </div>
    ),
    ContextSheetError: ({ text, testID }: { text: string; testID?: string }) => <div data-testid={testID}>{text}</div>,
    ContextSheetNote: ({ text, testID }: { text: string; testID?: string }) => <div data-testid={testID}>{text}</div>,
  };
});

// PR #6787, unit: render the production form through its controls. The existing
// hook tests mock this component, so they cannot detect its mutual-exclusion gate.
// This DOM fixture needs a separate file from the hook's module/native mocks.
it.each([false, true])('keeps the work computer editable after choosing a model computer (work chosen first=%s)', async workFirst => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const changed = vi.fn();
  function Form() {
    const [form, setForm] = useState<OrcaWorkerFormValue>({
      role: 'developer', agent: 'codex', permissionMode: 'auto', model: null, initialTask: '',
      ...(workFirst ? { executionDeviceId: 'work-b' } : {}),
    });
    return <OrcaWorkerFormView form={form} customRoleMode={false} roles={['developer']} rolesEditable
      onSelectRole={() => {}} onRemoveRole={() => {}}
      onChange={patch => { changed(patch); setForm(current => ({ ...current, ...patch })); }}
      onAgentChange={() => {}} onPermissionChange={() => {}} agents={['codex']} busy={false}
      onPickDirectory={() => {}} onPickModel={() => setForm(current => ({ ...current, agentDeviceId: 'model-c' }))}
      executionDevices={[
        { deviceId: 'work-b', name: 'B', platform: 'win32', supported: true },
        { deviceId: 'work-d', name: 'D', platform: 'darwin', supported: true },
      ]} />;
  }
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Form />));
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="collab.modelRow"]')!.click());
    // 运行设备收在「更多设置」里：没选运行设备时要先展开，已选(workFirst)时摘要行点开同样展开。
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="collab.moreSettings"]')!.click());
    const selector = container.querySelector<HTMLSelectElement>('[data-testid="collab.executionDevice"]');
    expect(selector).not.toBeNull();
    expect(selector!.disabled).toBe(false);
    await act(async () => { selector!.value = 'work-d'; selector!.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(changed).toHaveBeenLastCalledWith({ executionDeviceId: 'work-d' });
    await act(async () => { selector!.value = '__lead__'; selector!.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(changed).toHaveBeenLastCalledWith({ executionDeviceId: undefined });
    expect(container.querySelector<HTMLSelectElement>('[data-testid="collab.executionDevice"]')?.value).toBe('__lead__');
  } finally { await act(async () => root.unmount()); }
});

// 依据：手机端 Orca 团队编排新增显式管理入口、跨机不可达保护、身份编辑门控与派单表单；
// 缺口：此前无组件级测试覆盖 OrcaTeamPanelView 管理按钮与 OrcaWorkerManageView 条件显隐；
// 最小失败输入：1 个跨机不可达 Worker 与 1 个本机运行中 Worker；tier: unit。
it('exposes explicit Worker management controls and enforces capability/reachability gates', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const managed: string[] = [];
  const dispatched = vi.fn();
  const edited = vi.fn();
  const idled = vi.fn();
  const runningWorker: OrcaTeamWorker = {
    workerId: 'w-1',
    sessionId: 's-1',
    role: 'developer',
    label: 'frontend',
    agentKind: 'codex',
    model: 'gpt-5.5',
    status: 'running',
    focused: false,
    effort: null,
    title: null,
  };
  const unreachableRemote: OrcaTeamWorker = {
    workerId: 'w-2',
    sessionId: 's-2',
    role: 'tester',
    label: 'win-e2e',
    agentKind: 'claude-code',
    model: 'claude-sonnet-4-6',
    status: 'idle',
    focused: false,
    effort: null,
    title: null,
    executionDevice: {
      deviceId: 'dev-win',
      deviceName: 'Windows PC',
      remoteSessionId: 'rs-2',
      reachable: false,
    },
  };
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(
      <OrcaTeamPanelView
        busy={false}
        loading={false}
        onCreateWorker={() => {}}
        onEndTeam={() => {}}
        onWorkerLongPress={(worker) => managed.push(worker.workerId)}
        onWorkerPress={() => {}}
        settings={{ workerSoftLimit: 3, workerHardLimit: 6, workerIdleReleaseMinutes: 10 }}
        workers={[runningWorker, unreachableRemote]}
      />,
    ));
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="collab.workerManage.w-1"]')!.click());
    expect(managed).toEqual(['w-1']);
    // 不可达跨机 Worker：隐藏右侧状态词（不显示「空闲」），但仍保留「…」管理入口方便归档。
    expect(container.querySelector('[data-testid="collab.workerStatus.w-2"]')).toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="collab.workerManage.w-2"]')!.click());
    expect(managed).toEqual(['w-1', 'w-2']);

    // 可达运行中 Worker 且支持编辑：派发、编辑、置闲、归档均可用。
    await act(async () => root.render(
      <OrcaWorkerManageView
        busy={false}
        canUpdateWorker
        onArchive={() => {}}
        onDispatch={dispatched}
        onEdit={edited}
        onIdle={idled}
        onOpen={() => {}}
        worker={runningWorker}
      />,
    ));
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="collab.workerAction.dispatch"]')!.click());
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="collab.workerAction.edit"]')!.click());
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="collab.workerAction.idle"]')!.click());
    expect(dispatched).toHaveBeenCalledTimes(1);
    expect(edited).toHaveBeenCalledTimes(1);
    expect(idled).toHaveBeenCalledTimes(1);

    // 跨机不可达且不支持编辑的旧端：隐藏编辑与置闲(已 idle)，派发按钮禁用。
    await act(async () => root.render(
      <OrcaWorkerManageView
        busy={false}
        canUpdateWorker={false}
        onArchive={() => {}}
        onDispatch={() => {}}
        onEdit={() => {}}
        onIdle={() => {}}
        onOpen={() => {}}
        worker={unreachableRemote}
      />,
    ));
    expect(container.querySelector('[data-testid="collab.workerAction.edit"]')).toBeNull();
    expect(container.querySelector('[data-testid="collab.workerAction.idle"]')).toBeNull();
    expect(container.querySelector<HTMLButtonElement>('[data-testid="collab.workerAction.dispatch"]')!.disabled).toBe(true);

    // 派发视图与编辑视图正确绑定输入。
    const onTask = vi.fn();
    await act(async () => root.render(
      <OrcaWorkerDispatchView busy={false} onChangeTask={onTask} task="" worker={runningWorker} />,
    ));
    expect(container.querySelector('[data-testid="collab.dispatchTaskInput"]')).not.toBeNull();

    const onEditChange = vi.fn();
    await act(async () => root.render(
      <OrcaWorkerEditView
        busy={false}
        draft={{ role: 'developer', customRoleMode: false, label: 'frontend', baseline: { role: 'developer', label: 'frontend' } }}
        labelError={null}
        onChange={onEditChange}
        roleError={null}
        roles={['reviewer', 'developer', 'tester']}
      />,
    ));
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="collab.editRoleOptions.tester"]')!.click());
    expect(onEditChange).toHaveBeenCalledWith({ role: 'tester', customRoleMode: false });
  } finally {
    await act(async () => root.unmount());
  }
});

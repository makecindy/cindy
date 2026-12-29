// @vitest-environment jsdom
import { act, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { parseOrcaTeamWorkers } from '@cindy/maker-shared/orca-team';
import { normalizePluginEngines, setCachedPluginEngines } from '@/session/pluginEngines';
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
  ChevronDown: () => <span data-testid="chevron-down" />,
  ChevronUp: () => <span data-testid="chevron-up" />,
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
      detail,
    }: {
      testID?: string;
      onPress?(): void;
      disabled?: boolean;
      trailing?: ReactNode;
      trailingAction?: { testID?: string; onPress(): void; disabled?: boolean; accessibilityLabel?: string };
      value?: string;
      valueTestID?: string;
      label?: string;
      detail?: string;
    }) => (
      <div>
        <button data-testid={testID} disabled={disabled} onClick={onPress}>{label}{detail}</button>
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

const moreSettingsForm = (props: { busy?: boolean; executionDevicesError?: string } = {}) => (
  <OrcaWorkerFormView
    agents={['codex']}
    busy={false}
    customRoleMode={false}
    form={{ role: 'developer', agent: 'codex', permissionMode: 'auto', model: null, initialTask: '' }}
    onAgentChange={() => {}}
    onChange={() => {}}
    onPermissionChange={() => {}}
    onPickDirectory={() => {}}
    onPickModel={() => {}}
    onRemoveRole={() => {}}
    onSelectRole={() => {}}
    roles={['developer']}
    rolesEditable
    {...props}
  />
);

const mountMoreSettings = () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  return {
    container,
    render: (props: { busy?: boolean; executionDevicesError?: string } = {}) => act(async () => root.render(moreSettingsForm(props))),
    row: () => container.querySelector<HTMLButtonElement>('[data-testid="collab.moreSettings"]')!,
    chevron: () => container.querySelector<HTMLElement>('[data-testid="chevron-up"], [data-testid="chevron-down"]')?.dataset.testid,
    open: () => container.querySelector('[data-testid="collab.agentOptions"]') !== null,
    unmount: () => act(async () => root.unmount()),
  };
};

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

it.each([false, true])('shows the effective Worker model in the team list and management card (remote=%s)', async remote => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const providerId = 'acp-plugin:example:engine';
  const lead = 'summary-lead';
  const execution = 'summary-worker';
  for (const device of [lead, execution]) {
    setCachedPluginEngines(device, normalizePluginEngines([{
      providerId, name: 'Engine', models: [{ id: 'active', displayName: device + ' model' }],
    }]), true);
  }
  const [worker] = parseOrcaTeamWorkers([{
    id: 'w', sessionId: 's', session: { agentKind: 'codex', model: 'old' },
    modelIdentity: { agentKind: 'acp', providerId, model: 'active', effort: null },
    ...(remote && { executionDevice: { deviceId: execution, remoteSessionId: 'remote-s', reachable: true } }),
  }]);
  const expected = 'Engine · ' + (remote ? execution : lead) + ' model';
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(
      <OrcaTeamPanelView deviceId={lead} busy={false} loading={false} workers={[worker!]}
        settings={{ workerSoftLimit: 3, workerHardLimit: 6, workerIdleReleaseMinutes: 10 }}
        onCreateWorker={vi.fn()} onEndTeam={vi.fn()} onWorkerPress={vi.fn()} onWorkerLongPress={vi.fn()} />,
    ));
    expect(container.querySelector('[data-testid="collab.worker.w"]')?.textContent).toContain(expected);
    await act(async () => root.render(
      <OrcaWorkerManageView deviceId={lead} worker={worker!} busy={false} canUpdateWorker
        onOpen={vi.fn()} onArchive={vi.fn()} onDispatch={vi.fn()} onEdit={vi.fn()} onIdle={vi.fn()} />,
    ));
    expect(container.querySelector('[data-testid="collab.workerInfoCard"]')?.textContent).toContain(expected);
  } finally {
    await act(async () => root.unmount());
    for (const device of [lead, execution]) setCachedPluginEngines(device, [], false);
  }
});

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
    expect(container.querySelector('[data-testid="collab.workerStatus.w-2"]')).toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="collab.workerManage.w-2"]')!.click());
    expect(managed).toEqual(['w-1', 'w-2']);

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

it('disables More settings without a chevron while an execution-device error keeps the section open', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const view = mountMoreSettings();
  try {
    await view.render({ executionDevicesError: 'boom' });
    expect(view.container.textContent).toContain('boom');
    expect(view.open()).toBe(true);
    expect.soft(view.row().disabled).toBe(true);
    expect.soft(view.chevron()).toBeUndefined();
    await act(async () => view.row().click());
    expect(view.open()).toBe(true);
    await view.render();
    expect(view.row().disabled).toBe(false);
    expect(view.chevron()).toBe('chevron-down');
    expect(view.open()).toBe(false);
    await act(async () => view.row().click());
    expect(view.open()).toBe(true);
    expect(view.chevron()).toBe('chevron-up');
  } finally { await view.unmount(); }
});

it('lets one click collapse a section an execution-device error held open once the error clears', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const view = mountMoreSettings();
  try {
    await view.render();
    await act(async () => view.row().click());
    expect(view.open()).toBe(true);
    await view.render({ executionDevicesError: 'boom' });
    expect(view.row().disabled).toBe(true);
    expect(view.chevron()).toBeUndefined();
    await act(async () => view.row().click());
    expect(view.open()).toBe(true);
    await view.render();
    expect(view.row().disabled).toBe(false);
    expect(view.open()).toBe(true);
    await act(async () => view.row().click());
    expect(view.open()).toBe(false);
    expect(view.chevron()).toBe('chevron-down');
  } finally { await view.unmount(); }
});

it('disables More settings while the form is busy like the other rows', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const view = mountMoreSettings();
  try {
    await view.render({ busy: true });
    expect(view.row().disabled).toBe(true);
  } finally { await view.unmount(); }
});

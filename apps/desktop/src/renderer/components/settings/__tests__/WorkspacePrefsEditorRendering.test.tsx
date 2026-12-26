// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WorkspacePrefsEditor, type HookWorkspacePrefsState } from '../HookWorkspacePrefsEditor';

vi.mock('@/hooks/useModelRouteDevices', () => ({
  useModelRouteDevices: () => ({ leadAgentDeviceId: null, devices: [] }),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

let capsUnavailable = false;
vi.mock('@/hooks/useAgentCapabilities', () => ({
  useAgentCapabilities: (agent: 'codex' | 'claude-code') =>
    capsUnavailable
      ? { capabilities: null, loading: true, error: null }
      : {
          capabilities: {
            availableModels: [
              { id: agent === 'codex' ? 'gpt-5.5' : 'claude-opus-4-8', efforts: ['high'], defaultEffort: 'high' },
            ],
            permissionModes: [{ id: 'bypassPermissions', displayName: 'Bypass permissions' }],
          },
          loading: false,
          error: null,
        },
}));

vi.mock('@/hooks/useAvailableAgents', () => ({ useModelPickerAgents: () => ['claude-code', 'codex', 'pi'] }));

vi.mock('@/components/new-chat/ModelSelector', () => ({
  ModelSelector: (props: {
    modelId: string;
    fastModeConfigurable?: boolean;
    onUnifiedSelect?: (selection: { engine: 'cc' | 'codex' | 'pi'; modelId: string; providerId: string; effort: string; fast: boolean; favoriteUid: null; agentDevice?: { deviceId: string; name: string } }) => void;
    remoteAgent?: { selectedDeviceId: string | null };
    effort: string;
    vendorKey: string;
    triggerVariant?: string;
    disabled?: boolean;
    onProviderChange?: (providerId: string | null, modelId?: string, effort?: string) => void;
    onModelChange: (modelId: string) => void;
    reselectEmitsChange?: boolean;
    unknownModelLabel?: (modelId: string) => string;
    ariaContext?: string;
  }) => (
    <div
      data-testid="model-selector"
      data-model={props.modelId}
      data-effort={props.effort}
      data-vendor={props.vendorKey}
      data-trigger-variant={props.triggerVariant}
      data-disabled={String(props.disabled)}
      data-aria-context={props.ariaContext ?? ''}
      data-sources-enabled={String(props.onProviderChange !== undefined)}
      data-reselect-emits={String(props.reselectEmitsChange === true)}
      data-unknown-label={props.unknownModelLabel?.('ghost-model-1') ?? ''}
      data-fast-configurable={String(props.fastModeConfigurable)}
      data-agent-device={props.remoteAgent?.selectedDeviceId ?? ''}
      onClick={() => props.onModelChange('gpt-5.5')}
      onKeyDown={() => props.onProviderChange?.('anthropic', 'claude-opus-5')}
    >
      <button data-testid="shared-model" onClick={(event) => {
        event.stopPropagation();
        props.onUnifiedSelect?.({ engine: 'codex', modelId: 'shared-model', providerId: 'owner-provider',
          effort: 'high', fast: false, favoriteUid: null,
          agentDevice: { deviceId: 'share:owner', name: 'Owner' } });
      }} />
      {(['cc', 'codex', 'pi'] as const).map((engine) => (
        <button key={engine} data-testid={`model-harness-${engine}`} disabled={props.disabled}
          onClick={(event) => { event.stopPropagation(); props.onUnifiedSelect?.({ engine,
            modelId: engine === 'cc' ? 'claude-opus-4-8' : 'gpt-5.5', providerId: 'xd', effort: 'high', fast: false, favoriteUid: null }); }} />
      ))}
    </div>
  ),
}));

vi.mock('@/components/new-chat/PermissionSelector', () => ({
  PermissionSelector: (props: {
    permissionMode: string;
    vendorKey: string;
    triggerVariant?: string;
    disabled?: boolean;
    ariaContext?: string;
  }) => (
    <div
      data-testid="permission-selector"
      data-mode={props.permissionMode}
      data-vendor={props.vendorKey}
      data-trigger-variant={props.triggerVariant}
      data-disabled={String(props.disabled)}
      data-aria-context={props.ariaContext ?? ''}
    />
  ),
}));

vi.mock('@/components/ui/select', () => ({
  Select: (props: {
    label: string;
    value: string;
    disabled?: boolean;
    options?: ReadonlyArray<{ value: string; label: string }>;
    onValueChange: (value: string) => void;
  }) => (
    <select
      data-testid="worktree-mode-select"
      aria-label={props.label}
      value={props.value}
      disabled={props.disabled}
      onChange={(event) => props.onValueChange(event.target.value)}
    >
      {(props.options ?? []).map((opt) => (
        <option key={opt.value} value={opt.value}>{opt.label}</option>
      ))}
    </select>
  ),
}));

const applyPatch = vi.fn();

function stateWith(overrides: Partial<HookWorkspacePrefsState> = {}): HookWorkspacePrefsState {
  return {
    prefsFor: () => ({
      workspace: 'cindy',
      model: 'claude-opus-4-8',
      effort: 'high',
      agentKind: 'claude-code',
      permissionMode: 'bypassPermissions',
    }),
    providerSourceFor: () => null,
    agentDeviceFor: () => null,
    applyProviderSource: vi.fn(),
    editable: true,
    pendingWs: null,
    hint: null,
    retry: null,
    imDefaults: { agentKind: 'claude-code', agents: {} },
    reloadImDefaults: async () => {},
    applyPatch,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  applyPatch.mockReset();
  capsUnavailable = false;
});

describe('WorkspacePrefsEditor 复用标准选择器', () => {
  it.each(['model', 'permission'] as const)('targets only the requested project %s field', (field) => {
    render(<>
      <WorkspacePrefsEditor alias="other" state={stateWith()} target={{ alias: 'cindy', field }} />
      <WorkspacePrefsEditor alias="cindy" state={stateWith()} target={{ alias: 'cindy', field }} />
    </>);
    const fields = document.querySelectorAll('#im-project-linked-field');
    expect(fields).toHaveLength(1);
    expect(fields[0].contains(screen.getAllByTestId(`${field}-selector`)[1])).toBe(true);
  });

  it('模型与权限使用标准 field,模型内切 Harness', () => {
    render(<WorkspacePrefsEditor alias="cindy" state={stateWith()} />);

    expect(screen.queryByTestId('agent-select')).toBeNull();
    const model = screen.getByTestId('model-selector');
    expect(model.getAttribute('data-fast-configurable')).toBe('false');
    expect(model.getAttribute('data-model')).toBe('claude-opus-4-8');
    expect(model.getAttribute('data-vendor')).toBe('cc');
    expect(model.getAttribute('data-trigger-variant')).toBe('field');

    const permission = screen.getByTestId('permission-selector');
    expect(permission.getAttribute('data-mode')).toBe('bypassPermissions');
    expect(permission.getAttribute('data-vendor')).toBe('cc');
    expect(permission.getAttribute('data-trigger-variant')).toBe('field');
  });

  it('模型选择器开供应商分段(composer 同款全功能形态)', () => {
    render(<WorkspacePrefsEditor alias="cindy" state={stateWith()} />);
    expect(screen.getByTestId('model-selector').getAttribute('data-sources-enabled')).toBe('true');
  });

  it('saves shared execution location with the workspace model and displays it after reload', () => {
    render(<WorkspacePrefsEditor alias="cindy" state={stateWith({ agentDeviceFor: () => 'share:owner' })} />);
    expect(screen.getByTestId('model-selector').getAttribute('data-agent-device')).toBe('share:owner');
    fireEvent.click(screen.getByTestId('shared-model'));
    expect(applyPatch).toHaveBeenCalledWith('cindy', {
      agentKind: 'codex', model: 'shared-model', effort: 'high',
    }, 'owner-provider', 'share:owner');
  });

  it('分段行选择:(模型, 来源)经 applyPatch 串联落库,不直接调 applyProviderSource', () => {
    const applyProviderSource = vi.fn();
    render(
      <WorkspacePrefsEditor alias="cindy" state={stateWith({ applyProviderSource })} />,
    );
    fireEvent.keyDown(screen.getByTestId('model-selector'));
    expect(applyPatch).toHaveBeenCalledWith(
      'cindy',
      expect.objectContaining({ model: 'claude-opus-5', agentKind: 'claude-code' }),
      'anthropic',
      null,
    );
    expect(applyProviderSource).not.toHaveBeenCalled();
  });

  it('选中模型落 model id,并随手写入 agent 配对', () => {
    render(<WorkspacePrefsEditor alias="cindy" state={stateWith()} />);

    screen.getByTestId('model-selector').click();

    expect(applyPatch).toHaveBeenCalledWith('cindy', {
      model: 'gpt-5.5',
      agentKind: 'claude-code',
      effort: null,
    });
  });

  it('允许把继承来的模型钉成显式偏好(reselectEmitsChange)', () => {
    render(<WorkspacePrefsEditor alias="cindy" state={stateWith()} />);
    expect(screen.getByTestId('model-selector').getAttribute('data-reselect-emits')).toBe('true');
  });

  it('继承态(prefs.model=null)下点当前模型仍写入显式偏好', () => {
    render(
      <WorkspacePrefsEditor
        alias="cindy"
        state={stateWith({
          prefsFor: () => ({
            workspace: 'cindy',
            model: null,
            effort: null,
            agentKind: null,
            permissionMode: null,
          }),
        })}
      />,
    );

    screen.getByTestId('model-selector').click();

    expect(applyPatch).toHaveBeenCalledWith('cindy', expect.objectContaining({ model: 'gpt-5.5' }));
  });

  it('已存模型不在可见清单时显示裸 id 而非占位符', () => {
    render(<WorkspacePrefsEditor alias="cindy" state={stateWith()} />);
    expect(screen.getByTestId('model-selector').getAttribute('data-unknown-label')).toBe(
      'ghost-model-1',
    );
  });

  it('effort 并进模型选择器,不再有独立控件', () => {
    render(<WorkspacePrefsEditor alias="cindy" state={stateWith()} />);

    expect(screen.getByTestId('model-selector').getAttribute('data-effort')).toBe('high');
    expect(screen.queryByText('settings.tina.prefs.effortLabel')).toBeNull();
    expect(screen.queryByText('settings.tina.prefs.agentLabel')).toBeNull();
    expect(screen.getByText('settings.tina.prefs.modelLabel')).toBeTruthy();
    expect(screen.getByText('settings.tina.prefs.permissionLabel')).toBeTruthy();
  });

  it('codex 偏好映射到 codex 分段与 vendorKey', () => {
    render(
      <WorkspacePrefsEditor
        alias="cindy"
        state={stateWith({
          prefsFor: () => ({
            workspace: 'cindy',
            model: 'gpt-5.5',
            effort: 'high',
            agentKind: 'codex',
            permissionMode: 'bypassPermissions',
          }),
        })}
      />,
    );

    expect(screen.getByTestId('model-selector').getAttribute('data-vendor')).toBe('codex');
    expect(screen.getByTestId('permission-selector').getAttribute('data-vendor')).toBe('codex');
  });

  it('不可编辑时模型与权限同步禁用', () => {
    render(<WorkspacePrefsEditor alias="cindy" state={stateWith({ editable: false })} />);

    expect(screen.getByTestId('model-selector').getAttribute('data-disabled')).toBe('true');
    expect(screen.getByTestId('model-selector').getAttribute('data-disabled')).toBe('true');
    expect(screen.getByTestId('permission-selector').getAttribute('data-disabled')).toBe('true');
  });

  it('禁用态的 agent 分段在按钮级禁用,键盘也进不去', () => {
    render(<WorkspacePrefsEditor alias="cindy" state={stateWith({ editable: false })} />);

    expect(screen.getByTestId('model-selector').getAttribute('data-disabled')).toBe('true');
    const options = ['cc', 'codex', 'pi'].map((v) => screen.getByTestId(`model-harness-${v}`));
    for (const opt of options) expect((opt as HTMLButtonElement).disabled).toBe(true);

    options[1]?.click();
    expect(applyPatch).not.toHaveBeenCalled();
  });

  it('写入在途时同样按钮级禁用', () => {
    render(<WorkspacePrefsEditor alias="cindy" state={stateWith({ pendingWs: 'cindy' })} />);
    expect(screen.getByTestId('model-selector').getAttribute('data-disabled')).toBe('true');
    for (const vendor of ['cc', 'codex', 'pi']) {
      expect((screen.getByTestId(`model-harness-${vendor}`) as HTMLButtonElement).disabled).toBe(
        true,
      );
    }
  });

  it('写入在途的目录同样整行禁用', () => {
    render(<WorkspacePrefsEditor alias="cindy" state={stateWith({ pendingWs: 'cindy' })} />);

    expect(screen.getByTestId('model-selector').getAttribute('data-disabled')).toBe('true');
    expect(screen.getByTestId('permission-selector').getAttribute('data-disabled')).toBe('true');
  });

  it('继承态(agentKind=null)下点当前 agent 段也写入显式偏好(reselectEmitsChange)', () => {
    render(
      <WorkspacePrefsEditor
        alias="cindy"
        state={stateWith({
          prefsFor: () => ({
            workspace: 'cindy',
            model: null,
            effort: null,
            agentKind: null,
            permissionMode: null,
          }),
        })}
      />,
    );

    expect(screen.getByTestId('model-selector').getAttribute('data-reselect-emits')).toBe('true');
    screen.getByTestId('model-harness-cc').click();
    expect(applyPatch).toHaveBeenCalledWith('cindy', {
      agentKind: 'claude-code',
      model: 'claude-opus-4-8',
      effort: 'high',
    }, 'xd', null);
  });

  it('未知/过期 agentKind 归一到默认 agent,分段控件不禁死', () => {
    render(
      <WorkspacePrefsEditor
        alias="cindy"
        state={stateWith({
          prefsFor: () => ({
            workspace: 'cindy',
            model: null,
            effort: null,
            agentKind: 'future-agent',
            permissionMode: null,
          }),
        })}
      />,
    );

    expect(screen.getByTestId('model-selector').getAttribute('data-vendor')).toBe('cc');
    expect(screen.getByTestId('model-selector').getAttribute('data-disabled')).toBe('false');
    screen.getByTestId('model-harness-codex').click();
    expect(applyPatch).toHaveBeenCalledWith('cindy', {
      agentKind: 'codex',
      model: 'gpt-5.5',
      effort: 'high',
    }, 'xd', null);
  });

  it('切换 Harness 原子写入选中的模型与档位,保留权限', () => {
    render(<WorkspacePrefsEditor alias="cindy" state={stateWith()} />);

    screen.getByTestId('model-harness-codex').click();

    expect(applyPatch).toHaveBeenCalledWith('cindy', {
      agentKind: 'codex',
      model: 'gpt-5.5',
      effort: 'high',
    }, 'xd', null);
  });

  it('当前 Harness caps 未就绪仍能选其他 Harness,权限字段保持禁用', () => {
    capsUnavailable = true;
    render(<WorkspacePrefsEditor alias="cindy" state={stateWith()} />);

    expect(screen.getByTestId('model-selector').getAttribute('data-disabled')).toBe('false');
    screen.getByTestId('model-harness-codex').click();
    expect(applyPatch).toHaveBeenCalledWith('cindy', {
      agentKind: 'codex',
      model: 'gpt-5.5',
      effort: 'high',
    }, 'xd', null);
    expect(screen.getByTestId('model-selector').getAttribute('data-disabled')).toBe('false');
    expect(screen.getByTestId('permission-selector').getAttribute('data-disabled')).toBe('true');
  });

  it('两个字段都带 alias 化 ariaContext', () => {
    render(<WorkspacePrefsEditor alias="cindy" state={stateWith()} />);

    expect(screen.getByTestId('model-selector').getAttribute('data-aria-context')).toBe(
      'settings.tina.prefs.modelLabel · cindy',
    );
    expect(screen.getByTestId('permission-selector').getAttribute('data-aria-context')).toBe(
      'settings.tina.prefs.permissionLabel · cindy',
    );
  });

  it('renders worktreeMode selector for project aliases, hides it for chat and modelOnly, and dispatches patches', () => {
    const { rerender } = render(<WorkspacePrefsEditor alias="cindy" state={stateWith()} />);
    const select = screen.getByTestId('worktree-mode-select') as HTMLSelectElement;
    expect(select.getAttribute('aria-label')).toBe('settings.tina.prefs.worktreeModeLabel · cindy');
    expect(select.value).toBe('on-demand');

    fireEvent.change(select, { target: { value: 'direct' } });
    expect(applyPatch).toHaveBeenCalledWith('cindy', { worktreeMode: 'direct' });

    applyPatch.mockReset();
    rerender(
      <WorkspacePrefsEditor
        alias="cindy"
        state={stateWith({
          prefsFor: () => ({
            workspace: 'cindy',
            model: 'claude-opus-4-8',
            effort: 'high',
            agentKind: 'claude-code',
            permissionMode: 'bypassPermissions',
            worktreeMode: 'direct',
          }),
        })}
      />,
    );
    expect((screen.getByTestId('worktree-mode-select') as HTMLSelectElement).value).toBe('direct');
    fireEvent.change(screen.getByTestId('worktree-mode-select'), { target: { value: 'on-demand' } });
    expect(applyPatch).toHaveBeenCalledWith('cindy', { worktreeMode: null });

    rerender(<WorkspacePrefsEditor alias="chat" state={stateWith()} />);
    expect(screen.queryByTestId('worktree-mode-select')).toBeNull();

    rerender(<WorkspacePrefsEditor alias="cindy" state={stateWith()} modelOnly />);
    expect(screen.queryByTestId('worktree-mode-select')).toBeNull();
  });
});

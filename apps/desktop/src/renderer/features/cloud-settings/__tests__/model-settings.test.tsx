// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CloudSettingsState } from '../../../../shared/cloudSettings';

const views = vi.hoisted(() => ({ subagent: vi.fn(), auxiliary: vi.fn(), catalog: vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/settings/SubagentModelSection', () => ({
  SubagentModelSectionView: (props: Record<string, unknown>) => {
    views.subagent(props);
    return <div data-testid="subagent" />;
  },
}));
vi.mock('@/components/settings/AuxiliaryModelSection', () => ({
  AuxiliaryModelSectionView: (props: Record<string, unknown>) => {
    views.auxiliary(props);
    return null;
  },
}));
vi.mock('@/hooks/useDeviceProviders', () => ({
  useDeviceProviders: (deviceId: string) => {
    views.catalog(deviceId);
    return { providers: [{ id: 'target-provider' }], loading: false, error: null, unsupported: false };
  },
}));
import {
  CloudAuxiliarySettings,
  CloudSubagentSettings,
} from '../CloudModelSettings';
import { act } from '@testing-library/react';

const state = (domain: string, value: Record<string, unknown>, extra = {}) =>
  ({ domain, status: 'ready', revision: '1', value, defaults: {}, customizedKeys: [], ...extra }) as unknown as CloudSettingsState;
const last = (fn: ReturnType<typeof vi.fn>) => fn.mock.calls.at(-1)![0];

describe('cloud model settings', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(cleanup);

  it('reads only the target selection and never displays a missing route reference', () => {
    const route = { modelId: 'route:chosen', providerId: null };
    const model = { modelId: 'model-a', providerId: 'provider-a' };
    const panel = (claudeCode: typeof route | typeof model | null, label?: string) => (
      <CloudSubagentSettings
        state={state('subagentModel', { claudeCode }, { choices: { claudeCode: [
          { value: { ...route, providerId: 'other' }, label: 'Wrong provider' },
          { value: { ...route, modelId: 'route:other' }, label: 'Other route' },
          { value: model, label: 'Model · Provider' },
          ...(label ? [{ value: route, label }] : []),
        ] } })}
        deviceId="target" disabled={false} attempt={undefined}
      />
    );
    const { rerender } = render(panel(route, 'Target route'));
    expect(screen.getByText('Target route')).toBeTruthy();
    expect(screen.getByRole('switch').matches(':disabled')).toBe(true);
    rerender(panel(route, 'Renamed route'));
    expect(screen.getByText('Renamed route')).toBeTruthy();
    rerender(panel(route));
    expect(screen.getByText('settings.remoteControl.v2.popover.routeUnavailable')).toBeTruthy();
    expect(screen.queryByText(/route:/)).toBeNull();
    rerender(<CloudSubagentSettings
      state={state('subagentModel', { claudeCode: route }, { choices: { claudeCode: [] } })}
      deviceId="target" disabled={false} attempt={undefined}
    />);
    expect(screen.getByText('settings.remoteControl.v2.popover.routeUnavailable')).toBeTruthy();
    rerender(panel(model));
    expect(screen.getByText('Model · Provider')).toBeTruthy();
    rerender(panel({ ...model, providerId: 'gone' }));
    expect(screen.getByText('model-a · gone')).toBeTruthy();
    rerender(panel(null));
    expect(screen.getByText('settings.subagentModels.unspecified')).toBeTruthy();
    expect(views.subagent).not.toHaveBeenCalled();
  });

  it('does not report a route as deleted when an older desktop only supplies provider choices', () => {
    render(
      <CloudSubagentSettings
        state={state('subagentModel', { claudeCode: { providerId: null, modelId: 'route:old' } }, {
          choices: { claudeCode: [{ value: { providerId: 'provider', modelId: 'model' }, label: 'Model' }] },
        })}
        deviceId="peer" disabled attempt={undefined}
      />,
    );
    expect(screen.getByText('modelGroups.title')).toBeTruthy();
    expect(screen.queryByText('settings.remoteControl.v2.popover.routeUnavailable')).toBeNull();
    expect(screen.queryByText(/route:/)).toBeNull();
  });

  it('saves the Claude Subagent route and restores each field independently', async () => {
    const attempt = vi.fn(async () => true);
    render(
      <CloudSubagentSettings
        state={state(
          'subagentModel',
          { claudeCode: { providerId: 'gone', modelId: 'model-a' }, codexSmartSubagentRouting: true },
          {
            customizedKeys: ['claudeCode'],
            choices: { claudeCode: [{ value: { providerId: 'provider-a', modelId: 'model-a' }, label: 'A' }] },
          },
        )}
        deviceId="cloud-device-a"
        disabled={false}
        attempt={attempt}
      />,
    );
    const props = last(views.subagent);
    expect(props).toMatchObject({
      claudeCode: 'model-a',
      claudeCodeProviderId: 'gone',
      codexSmartSubagentRouting: true,
      claudeCustomized: true,
      smartRoutingCustomized: false,
      claudeSourceDisconnected: true,
      deviceId: 'cloud-device-a',
    });
    await props.setClaudeModel('model-b', 'provider-a');
    expect(attempt).toHaveBeenLastCalledWith('subagentModel', {
      claudeCode: { providerId: 'provider-a', modelId: 'model-b' },
    });
    await props.setClaudeModel(null, null);
    expect(attempt).toHaveBeenLastCalledWith('subagentModel', { claudeCode: null });
    props.resetClaude();
    expect(attempt).toHaveBeenLastCalledWith('subagentModel', {}, ['claudeCode']);
    props.setSmartRouting(false);
    expect(attempt).toHaveBeenLastCalledWith('subagentModel', { codexSmartSubagentRouting: false });
    props.resetSmartRouting();
    expect(attempt).toHaveBeenLastCalledWith('subagentModel', {}, ['codexSmartSubagentRouting']);
    expect(screen.getByTestId('subagent')).toBeTruthy();
  });

  it.each([
    ['route:gone', 'route:kept', 'cat:provider-a:codex:model-a'],
    ['route:kept', 'cat:provider-a:codex:model-a', 'route:gone'],
  ])('keeps read-only auxiliary slots in order with %s first', (...models) => {
    const labels = new Map([
      ['route:kept', 'Kept route'],
      ['cat:provider-a:codex:model-a', 'Model A'],
    ]);
    const choices = { models: Array.from(labels, ([value, label]) => ({ value, label })) };
    const { container } = render(
      <CloudAuxiliarySettings state={state('auxiliaryModel', { models }, { choices })} disabled={false} attempt={undefined} />,
    );
    expect(screen.getByText('projectSettings.readAccess')).toBeTruthy();
    expect(container.textContent).not.toContain('route:');
    const slots = ['preferred', 'fallback1', 'fallback2'];
    models.forEach((id, index) => {
      const value = labels.get(id) ?? 'modelGroups.title · settings.auxiliaryModels.unavailable';
      expect(container.textContent).toContain(`settings.auxiliaryModels.${slots[index]}.label${value}`);
    });
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows the automatic chain when no auxiliary slots are saved', () => {
    render(<CloudAuxiliarySettings state={state('auxiliaryModel', { models: [] })} disabled={false} attempt={undefined} />);
    expect(screen.getByText('settings.auxiliaryModels.automatic')).toBeTruthy();
    expect(screen.getByText(/settings.auxiliaryModels.chain.cindyDeepseekV4Flash/)).toBeTruthy();
    expect(screen.queryByText('settings.auxiliaryModels.preferred.label')).toBeNull();
  });

  it('offers target auxiliary pins, keeps missing saved pins visible and clears to automatic', async () => {
    const attempt = vi.fn(async () => true);
    const offered = 'cat:provider-a:codex:model-a';
    render(
      <CloudAuxiliarySettings
        state={state(
          'auxiliaryModel',
          { models: [offered, 'cat:gone:pi:model-b', 'route:gone'] },
          { choices: { models: [
            { value: offered, label: 'Codex · Model A · Provider A' },
            { value: 'route:kept', label: 'Kept · route' },
          ] } },
        )}
        disabled={false}
        attempt={attempt}
      />,
    );
    let props = last(views.auxiliary);
    expect(props.signInHint).toBe(false);
    expect(props.options).toMatchObject([
      { id: offered, group: 'Provider A', modelName: 'Model A', agentKind: 'codex', providerId: 'provider-a', available: true },
      { id: 'route:kept', modelName: 'Kept · route', available: true },
      { id: 'cat:gone:pi:model-b', providerId: 'gone', available: false },
      { id: 'route:gone', modelName: 'modelGroups.title · settings.auxiliaryModels.unavailable', available: false },
    ]);
    await act(async () => props.setDrafting(true));
    props = last(views.auxiliary);
    expect(props.drafting).toBe(true);
    await expect(props.persistModels([offered])).resolves.toBe(true);
    expect(attempt).toHaveBeenLastCalledWith('auxiliaryModel', { models: [offered] }, undefined);
    await act(async () => {
      await props.persistModels([]);
    });
    expect(attempt).toHaveBeenLastCalledWith('auxiliaryModel', {}, ['models']);
  });
});

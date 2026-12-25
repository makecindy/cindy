// @vitest-environment jsdom

import { act, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('@/components/ui/popover', () => {
  const PopoverState = React.createContext<{
    open: boolean;
    onOpenChange?: (open: boolean) => void;
  }>({ open: false });
  return {
    Popover: ({
      children,
      open = false,
      onOpenChange,
    }: {
      children: React.ReactNode;
      open?: boolean;
      onOpenChange?: (open: boolean) => void;
    }) => (
      <PopoverState.Provider value={{ open, onOpenChange }}>
        {children}
      </PopoverState.Provider>
    ),
    PopoverTrigger: ({ children }: { children: React.ReactNode }) => {
      const state = React.useContext(PopoverState);
      const child = children as React.ReactElement<{ onClick?: React.MouseEventHandler }>;
      return React.cloneElement(child, {
        onClick: (event) => {
          child.props.onClick?.(event);
          state.onOpenChange?.(!state.open);
        },
      });
    },
    PopoverContent: ({
      children,
      className,
      onWheel,
    }: {
      children: React.ReactNode;
      className?: string;
      onWheel?: React.WheelEventHandler<HTMLDivElement>;
    }) => (
      <div data-testid="model-popover" className={className} onWheel={onWheel}>
        {children}
      </div>
    ),
  };
});

vi.mock('@/components/new-chat/ModelSelector', () => ({
  ModelSelectorContent: ({
    overlayContentClassName,
    purpose,
    allowHostScheduledDevice,
    reselectEmitsChange,
    onProviderChange,
  }: {
    overlayContentClassName?: string;
    purpose?: string;
    allowHostScheduledDevice?: boolean;
    reselectEmitsChange?: boolean;
    onProviderChange?: (providerId: string | null) => void;
  }) => (
    <div
      data-testid="model-selector-content"
      data-overlay-class={overlayContentClassName}
      data-purpose={purpose}
      data-allow-host-scheduled-device={String(allowHostScheduledDevice === true)}
      data-reselect-emits-change={String(reselectEmitsChange === true)}
      data-provider-change={String(onProviderChange !== undefined)}
      onClick={() => onProviderChange?.('openai')}
    />
  ),
  ModelIconMark: () => null,
}));

vi.mock('@/hooks/useAvailableAgents', () => ({ useModelPickerAgents: () => ['claude-code', 'codex', 'pi'] }));
vi.mock('@/hooks/useModelRouteDevices', () => ({ useModelRouteDevices: () => ({ devices: undefined }) }));

vi.mock('@/hooks/useModelRouteDevices', () => ({
  useModelRouteDevices: () => ({ leadAgentDeviceId: null, devices: [] }),
}));

vi.mock('@/hooks/useAgentCapabilities', () => ({
  getCachedCapabilities: () => null,
  useAgentCapabilities: () => ({
    capabilities: {
      availableModels: [
        {
          id: 'claude-opus-4-8',
          displayName: 'Opus 4.8',
          efforts: ['high'],
          defaultEffort: 'high',
        },
      ],
    },
  }),
}));

vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({ providers: [{
    id: 'openai', name: 'OpenAI', connected: true, agents: ['codex'],
    auth: { method: 'oauth' }, source: 'builtin', routing: { codex: {} },
    models: { codex: [{ id: 'gpt-5.5', name: 'GPT', contextWindow: 272000, efforts: [] }] },
  }] }),
}));

import { ModelEffortChip } from '@/features/scheduler/components/ScheduleChips';

const requestProviderModelsAutoRefresh = vi.fn(async () => ({ ok: true as const }));

beforeEach(() => {
  requestProviderModelsAutoRefresh.mockClear();
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    maker: { requestProviderModelsAutoRefresh },
  };
});

describe('scheduler model popover overlay behavior', () => {
  it('pins an explicitly selected native default instead of storing automatic selection', () => {
    const onChangeProviderId = vi.fn();
    render(<ModelEffortChip onSelect={vi.fn()} onFollowSession={vi.fn()}
      agentKind="codex" modelValue="gpt-5.5"
      onChangeModel={vi.fn()} effortValue="" onChangeEffort={vi.fn()}
      providerId="" onChangeProviderId={onChangeProviderId} />);
    fireEvent.click(screen.getByTestId('model-selector-content'));
    expect(onChangeProviderId).toHaveBeenCalledWith('openai');
  });
  it('keeps wheel events inside the model popover and raises nested model options above it', () => {
    const onOuterWheel = vi.fn();

    render(
      <div onWheel={onOuterWheel}>
        <ModelEffortChip
          onSelect={vi.fn()}
          onFollowSession={vi.fn()}
          agentKind="claude-code"
          modelValue="claude-opus-4-8"
          onChangeModel={vi.fn()}
          effortValue="high"
          onChangeEffort={vi.fn()}
          providerId=""
          onChangeProviderId={vi.fn()}
        />
      </div>,
    );

    fireEvent.wheel(screen.getByTestId('model-selector-content'), { deltaY: 120 });

    expect(onOuterWheel).not.toHaveBeenCalled();
    expect(screen.getByTestId('model-selector-content').getAttribute('data-overlay-class')).toBe(
      'z-modal-popover-nested',
    );
    expect(screen.getByTestId('model-selector-content').getAttribute('data-purpose')).toBe('task-config');
    expect(screen.getByTestId('model-selector-content').getAttribute('data-allow-host-scheduled-device')).toBe('true');
    expect(screen.getByTestId('model-selector-content').getAttribute('data-reselect-emits-change')).toBe(
      'true',
    );
    expect(screen.getByTestId('model-selector-content').getAttribute('data-provider-change')).toBe(
      'true',
    );
  });

  it('requests a silent refresh when the scheduler model selector opens', async () => {
    render(
      <ModelEffortChip
          onSelect={vi.fn()}
          onFollowSession={vi.fn()}
        agentKind="claude-code"
        modelValue="claude-opus-4-8"
        onChangeModel={vi.fn()}
        effortValue="high"
        onChangeEffort={vi.fn()}
        providerId=""
        onChangeProviderId={vi.fn()}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Opus 4\.8/ }));
    });
    expect(requestProviderModelsAutoRefresh).toHaveBeenCalledWith('model-selector-open');
  });

  it('keeps an effort-only bound override labeled as following the session model', () => {
    render(
      <ModelEffortChip
          onSelect={vi.fn()}
          onFollowSession={vi.fn()}
        agentKind="claude-code"
        modelValue=""
        onChangeModel={vi.fn()}
        effortValue="high"
        onChangeEffort={vi.fn()}
        followSession
        providerId=""
        onChangeProviderId={vi.fn()}
      />,
    );
    expect(
      screen.getByRole('button', {
        name: 'scheduler.chips.model.followSession · effortLevels.high',
      }),
    ).toBeTruthy();
  });
});

it('shows an empty selection without independently resolving a model or effort', () => {
  render(<ModelEffortChip onSelect={vi.fn()} onFollowSession={vi.fn()}
    agentKind="codex" modelValue="" providerId="" effortValue="high"
    onChangeModel={vi.fn()} onChangeProviderId={vi.fn()} onChangeEffort={vi.fn()} />);
  const chip = screen.getByRole('button', {name:'newChat.modelSelector.trigger.agent.codex \u00b7 scheduler.chips.model.default'});
  expect(chip.textContent).not.toContain('newChat.modelSelector.trigger.agent.codex');
  expect(chip.getAttribute('title')).toBe('newChat.modelSelector.trigger.agent.codex \u00b7 scheduler.chips.model.default');
});

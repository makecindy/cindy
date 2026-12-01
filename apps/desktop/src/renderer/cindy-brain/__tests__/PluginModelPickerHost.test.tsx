// @vitest-environment jsdom
/** Test value: mounts the real Host and shared confirmation dialog. Existing picker tests do not
 * cover the plugin IPC round trip. Minimal inputs: choose/confirm, cancel, rejected source,
 * Host dismissal and a remote view. Protects plugin-security §3 and DESIGN §4; tier: unit.
 * Standalone wall time: 2.18s (2026-10-28). */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import { PluginModelPickerHost } from '../PluginModelPickerHost';
import type { PluginModelPickerPresentation } from '../../../shared/pluginModelPicker';
import zh from '../../i18n/locales/zh-CN/common.json';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, options?: { name?: string }) => {
      const value = key
        .split('.')
        .reduce<unknown>((v, part) => (v as Record<string, unknown>)?.[part], zh);
      return typeof value === 'string' ? value.replace('{{name}}', options?.name ?? '') : key;
    },
  }),
}));
vi.mock('@/hooks/useAvailableAgents', () => ({ useModelPickerAgents: () => ['codex'] }));
const { resolveGroup } = vi.hoisted(() => ({ resolveGroup: vi.fn() }));
vi.mock('@/features/model-groups/modelGroupsClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/model-groups/modelGroupsClient')>()),
  resolveModelGroup: (...args: unknown[]) => resolveGroup(...args),
}));
vi.mock('@/components/new-chat/ModelRouteSelector', () => ({
  ModelRouteSelectorContent: (
    props: ComponentProps<
      typeof import('@/components/new-chat/ModelSelector').ModelSelectorContent
    >,
  ) => (
    <>
      <button
        onClick={() =>
          props.onUnifiedSelect?.({
            agentDevice: selectedLocation ? { deviceId: selectedLocation, name: 'Shared' } : null,
            providerId: 'chosen-provider',
            modelId: 'chosen-model',
            engine: 'codex',
            effort: 'high',
            fast: 'ultrafast',
            favoriteUid: null,
          })
        }
      >
        Choose model
      </button>
      <button
        onClick={() =>
          props.pluginEngines?.onSelect({
            providerId: 'acp-plugin:antigravity:agy',
            modelId: 'gemini-4-neon',
            effort: 'high',
            ...(selectedLocation ? { deviceId: selectedLocation } : {}),
          })
        }
      >
        Choose plugin engine
      </button>
      <button
        onClick={() =>
          props.pluginEngines?.onSelectEffort?.({
            providerId: 'acp-plugin:antigravity:agy',
            modelId: 'gemini-4-neon',
            effort: 'max',
            ...(selectedLocation ? { deviceId: selectedLocation } : {}),
          })
        }
      >
        Adjust plugin engine effort
      </button>
      <button onClick={() => props.onDismiss?.()}>Dismiss popover</button>
      {/* A smart route row: selects, then asks the selector to dismiss in the same click. */}
      <button
        onClick={() => {
          props.modelGroups?.onSelect({ type: 'route', id: 'r-fast' });
          props.onDismiss?.();
        }}
      >
        Choose smart route
      </button>
      {/* A model row under a merged provider route; the selector dismisses only after success. */}
      <button
        onClick={async () => {
          const picked = await props.modelGroups?.onPickMerged?.({ type: 'route', id: 'src:opus' }, { effort: 'max' });
          if (picked !== false) props.onDismiss?.();
        }}
      >
        Choose merged route model
      </button>
    </>
  ),
}));
let selectedLocation: string | undefined;
let push: (request: PluginModelPickerPresentation) => void;
let dismiss: (request: { requestId: string }) => void;
const resolve = vi.fn(),
  remote = vi.fn();
const request = {
  requestId: 'request',
  ghostId: 'example',
  ghostName: '示例插件',
  expiresAt: Date.now() + 90_000,
};
let guest: HTMLElement;
beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  guest = document.createElement('webview');
  Object.assign(guest, {
    getWebContentsId: () => 42,
    getBoundingClientRect: () => new DOMRect(100, 50, 800, 600),
  });
  document.body.appendChild(guest);
  selectedLocation = undefined;
  resolveGroup.mockReset().mockResolvedValue(null);
  resolve.mockReset().mockResolvedValue({ handled: true, accepted: true });
  remote.mockReset().mockResolvedValue({ handled: true, accepted: true });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      ghosts: {
        onModelPickerRequest: (cb: typeof push) => {
          push = cb;
          return () => {};
        },
        onModelPickerDismissed: (cb: typeof dismiss) => {
          dismiss = cb;
          return () => {};
        },
        resolveModelPicker: resolve,
        answerRemoteModelPicker: remote,
      },
    },
  });
});
afterEach(() => { cleanup(); guest.remove(); vi.unstubAllGlobals(); });

it('keeps the full configuration as a draft until the user confirms, then returns it to Host', async () => {
  render(<PluginModelPickerHost />);
  act(() => push(request));
  expect(screen.getByText('为插件「示例插件」选择模型')).toBeTruthy();
  fireEvent.click(screen.getByText('Choose model'));
  expect(resolve).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: zh.settings.ghosts.modelPicker.useConfiguration }));
  await waitFor(() =>
    expect(resolve).toHaveBeenCalledExactlyOnceWith('request', {
      providerId: 'chosen-provider',
      model: 'chosen-model',
      agentKind: 'codex',
      effort: 'high',
      fastMode: 'ultrafast',
    }),
  );
});

it('returns cancellation without a model and removes the dialog on Host dismissal', async () => {
  render(<PluginModelPickerHost />);
  act(() => push(request));
  fireEvent.click(screen.getByRole('button', { name: zh.commonUi.confirmDialog.cancel }));
  await waitFor(() => expect(resolve).toHaveBeenCalledExactlyOnceWith('request', null));
  act(() => dismiss({ requestId: 'request' }));
  await waitFor(() => expect(screen.queryByText('为插件「示例插件」选择模型')).toBeNull());
  // A late remote poll must not reopen a picker the Host has already settled.
  act(() => push(request));
  expect(screen.queryByText('为插件「示例插件」选择模型')).toBeNull();
});

it('keeps the choice editable and reports an unavailable source after Host rejects it', async () => {
  resolve.mockResolvedValue({ handled: true, accepted: false });
  render(<PluginModelPickerHost />);
  act(() => push(request));
  fireEvent.click(screen.getByText('Choose model'));
  fireEvent.click(screen.getByRole('button', { name: zh.settings.ghosts.modelPicker.useConfiguration }));
  await screen.findByText(zh.settings.ghosts.modelPicker.unavailable);
  expect(screen.getByText('Choose model')).toBeTruthy();
});

it('returns remote selections through the original view without calling local plugin IPC', async () => {
  render(<PluginModelPickerHost />);
  act(() => push({ ...request, deviceId: 'other-computer', remoteViewId: 'remote-view' }));
  fireEvent.click(screen.getByText('Choose model'));
  fireEvent.click(screen.getByRole('button', { name: zh.settings.ghosts.modelPicker.useConfiguration }));
  await waitFor(() =>
    expect(remote).toHaveBeenCalledWith(
      'remote-view',
      'request',
      expect.objectContaining({ model: 'chosen-model' }),
    ),
  );
  expect(resolve).not.toHaveBeenCalled();
});

it('keeps the active picker when another execution computer asks for a selection', async () => {
  render(<PluginModelPickerHost />);
  act(() => push(request));
  act(() =>
    push({
      ...request,
      requestId: 'second',
      ghostName: 'Other plugin',
      remoteViewId: 'remote-view',
    }),
  );
  await waitFor(() =>
    expect(remote).toHaveBeenCalledExactlyOnceWith('remote-view', 'second', null),
  );
  expect(screen.getByText('为插件「示例插件」选择模型')).toBeTruthy();
  expect(screen.queryByText('Other plugin')).toBeNull();
});

// Bug: plugin picker dropped the remote source even when the unified picker selected it.
// Existing local-only case cannot distinguish a local provider with the same ID. Tier: unit.
it('returns the selected share location with the confirmed model', async () => {
  selectedLocation = 'share:fixture';
  render(<PluginModelPickerHost />);
  act(() => push({ ...request, allowRemote: true }));
  fireEvent.click(screen.getByText('Choose model'));
  fireEvent.click(screen.getByRole('button', { name: zh.settings.ghosts.modelPicker.useConfiguration }));
  await waitFor(() => expect(resolve).toHaveBeenCalledWith('request', expect.objectContaining({
    agentDeviceId: 'share:fixture', providerId: 'chosen-provider', model: 'chosen-model',
  })));
});

// Test value: page-local button requests must reuse the Host popover and return a route
// immediately without a second confirmation. Minimal input: one guest and anchor; an absent
// guest must cancel. Dialog tests do not cover this branch. User request: panel parity; tier: unit.
it('opens the shared selector at the plugin button and returns the full choice without a dialog', async () => {
  selectedLocation = 'share:fixture';
  render(<PluginModelPickerHost />);
  act(() => push({ ...request, allowRemote: true, pageAnchor: {
    guestId: 42, rect: { x: 20, y: 30, width: 160, height: 32 },
  } }));
  expect(screen.queryByRole('button', { name: zh.settings.ghosts.modelPicker.useConfiguration })).toBeNull();
  fireEvent.click(screen.getByText('Choose model'));
  await waitFor(() => expect(resolve).toHaveBeenCalledWith('request', {
    agentDeviceId: 'share:fixture', providerId: 'chosen-provider', model: 'chosen-model',
    agentKind: 'codex', effort: 'high', fastMode: 'ultrafast',
  }));
});

it('retains the popover when the Host rejects the selected route', async () => {
  resolve.mockResolvedValue({ handled: true, accepted: false });
  render(<PluginModelPickerHost />);
  act(() => push({ ...request, pageAnchor: { guestId: 42, rect: { x: 20, y: 30, width: 160, height: 32 } } }));
  fireEvent.click(screen.getByText('Choose model'));
  await screen.findByText(zh.settings.ghosts.modelPicker.unavailable);
  expect(screen.getByText('Choose model')).toBeTruthy();
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
  await waitFor(() => expect(resolve).toHaveBeenLastCalledWith('request', null));
});

// Greptile #8964: Escape was swallowed by the selection lock during remote validation.
// Existing rejection coverage only presses Escape after validation completes. Minimal input:
// one unresolved route response followed by Escape; late responses must stay ignored. Tier: unit.
it('cancels during remote validation and ignores the superseded response', async () => {
  let finishValidation!: (value: { handled: boolean; accepted: boolean }) => void;
  resolve.mockImplementationOnce(() => new Promise((done) => { finishValidation = done; }));
  selectedLocation = 'share:fixture';
  render(<PluginModelPickerHost />);
  act(() => push({ ...request, allowRemote: true, pageAnchor: {
    guestId: 42, rect: { x: 20, y: 30, width: 160, height: 32 },
  } }));
  fireEvent.click(screen.getByText('Choose model'));
  expect(resolve).toHaveBeenCalledWith('request', expect.objectContaining({ agentDeviceId: 'share:fixture' }));
  await act(async () => { fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' }); });
  expect(resolve).toHaveBeenLastCalledWith('request', null);
  await act(async () => { finishValidation({ handled: false, accepted: false }); });
  expect(screen.queryByText(zh.settings.ghosts.modelPicker.unavailable)).toBeNull();
});

it('cancels when the originating plugin page is gone instead of opening on a different page', async () => {
  render(<PluginModelPickerHost />);
  act(() => push({ ...request, pageAnchor: { guestId: 99, rect: { x: 20, y: 30, width: 160, height: 32 } } }));
  await waitFor(() => expect(resolve).toHaveBeenCalledWith('request', null));
  expect(screen.queryByText('Choose model')).toBeNull();
});

it('returns a confirmed plugin engine (acp) selection with effort and run location', async () => {
  selectedLocation = 'mac-mini';
  render(<PluginModelPickerHost />);
  act(() => push({
    ...request,
    allowRemote: true,
    initial: {
      agentKind: 'acp',
      providerId: 'acp-plugin:antigravity:agy',
      model: 'gemini-4-neon',
      effort: 'low',
      fastMode: false,
    },
    pageAnchor: {
      guestId: 42, rect: { x: 20, y: 30, width: 160, height: 32 },
    },
  }));
  fireEvent.click(screen.getByText('Choose plugin engine'));
  await waitFor(() => expect(resolve).toHaveBeenCalledWith('request', {
    agentDeviceId: 'mac-mini',
    providerId: 'acp-plugin:antigravity:agy',
    model: 'gemini-4-neon',
    agentKind: 'acp',
    effort: 'high',
    fastMode: false,
  }));
});

it('keeps ACP effort adjustments in popover draft until dismiss and cancels on Escape', async () => {
  render(<PluginModelPickerHost />);
  act(() => push({
    ...request,
    initial: {
      agentKind: 'acp',
      providerId: 'acp-plugin:antigravity:agy',
      model: 'gemini-4-neon',
      effort: 'low',
      fastMode: false,
    },
    pageAnchor: {
      guestId: 42, rect: { x: 20, y: 30, width: 160, height: 32 },
    },
  }));
  fireEvent.click(screen.getByText('Adjust plugin engine effort'));
  expect(resolve).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('Dismiss popover'));
  await waitFor(() => expect(resolve).toHaveBeenCalledExactlyOnceWith('request', {
    providerId: 'acp-plugin:antigravity:agy',
    model: 'gemini-4-neon',
    agentKind: 'acp',
    effort: 'max',
    fastMode: false,
  }));
});

// Bug 2026-12-01 (WeChat plugin): smart routes could not be chosen from a plugin's picker. A smart
// route row dismissed the popover before its source was picked, cancelling the choice; a merged
// provider row answered its representative model before the route was attached, dropping it.
// Existing tests only choose concrete models. Minimal inputs: one routed resolution per row kind,
// then an unroutable one. Tier: unit.
const routed = (route: Record<string, unknown>) => ({
  outcome: 'routed', groupName: 'Fast', route, modelName: 'm', sourceName: 's', why: {}, quota: null, trace: [],
});
const popover = { ...request, allowRemote: true, pageAnchor: { guestId: 42, rect: { x: 20, y: 30, width: 160, height: 32 } } };

it('returns a smart route chosen in the popover with its picked source instead of cancelling', async () => {
  let finishRoute!: (value: unknown) => void;
  resolveGroup.mockImplementationOnce(() => new Promise((done) => { finishRoute = done; }));
  render(<PluginModelPickerHost />);
  act(() => push(popover));
  fireEvent.click(screen.getByText('Choose smart route'));
  // The dismissal in the same click waits for the route instead of returning cancellation.
  expect(resolve).not.toHaveBeenCalled();
  await act(async () => {
    finishRoute(routed({ agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', model: '', effort: 'high', agentDeviceId: 'mac-mini' }));
  });
  await waitFor(() => expect(resolve).toHaveBeenCalledExactlyOnceWith('request', {
    agentDeviceId: 'mac-mini', providerId: 'acp-plugin:antigravity:agy', model: 'default',
    agentKind: 'acp', effort: 'high', fastMode: false, modelGroup: 'r-fast',
  }));
  expect(resolveGroup).toHaveBeenCalledWith({ type: 'route', id: 'r-fast' }, undefined, undefined);
});

it('lets a merged provider route pick the source with the row effort and keeps the route', async () => {
  resolveGroup.mockResolvedValueOnce(routed({ agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5-5', effort: 'max', fastMode: false, agentDeviceId: 'share:team' }));
  render(<PluginModelPickerHost />);
  act(() => push(popover));
  fireEvent.click(screen.getByText('Choose merged route model'));
  await waitFor(() => expect(resolve).toHaveBeenCalledExactlyOnceWith('request', {
    agentDeviceId: 'share:team', providerId: 'anthropic', model: 'claude-opus-5-5',
    agentKind: 'cc', effort: 'max', fastMode: false, modelGroup: 'src:opus',
  }));
  expect(resolveGroup).toHaveBeenCalledWith({ type: 'route', id: 'src:opus' }, { effort: 'max' }, undefined);
});

it('keeps the popover open and reports it when a smart route has no usable source', async () => {
  resolveGroup.mockResolvedValueOnce({ outcome: 'unavailable', groupName: 'Fast', trace: [] });
  render(<PluginModelPickerHost />);
  act(() => push({ ...popover, allowRemote: false }));
  fireEvent.click(screen.getByText('Choose smart route'));
  await screen.findByText(zh.settings.ghosts.modelPicker.unavailable);
  expect(resolve).not.toHaveBeenCalled();
  // A plugin that cannot run remotely only gets local sources from the route.
  expect(resolveGroup).toHaveBeenCalledWith({ type: 'route', id: 'r-fast' }, undefined, { agentDeviceId: null });
  fireEvent.click(screen.getByText('Dismiss popover'));
  await waitFor(() => expect(resolve).toHaveBeenCalledExactlyOnceWith('request', null));
});

it('keeps a merged provider route on the dialog draft until the user confirms', async () => {
  resolveGroup.mockResolvedValueOnce(routed({ agentKind: 'codex', providerId: 'openai', model: 'gpt-6', effort: 'high' }));
  render(<PluginModelPickerHost />);
  act(() => push({ ...request, allowRemote: true }));
  fireEvent.click(screen.getByText('Choose merged route model'));
  await waitFor(() => expect(resolveGroup).toHaveBeenCalled());
  expect(resolve).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: zh.settings.ghosts.modelPicker.useConfiguration }));
  await waitFor(() => expect(resolve).toHaveBeenCalledExactlyOnceWith('request', {
    providerId: 'openai', model: 'gpt-6', agentKind: 'codex', effort: 'high', fastMode: false, modelGroup: 'src:opus',
  }));
});

// Greptile review on #14392 (P1): while the dialog waited for a merged provider route to pick its
// source, confirmation still sent the previous draft, and a late pick replaced a model chosen in
// the meantime. Minimal input: one unresolved route pick, a concrete choice, then the late pick.
it('waits for a route pick before confirming and ignores a pick overtaken by a newer choice', async () => {
  let finishRoute!: (value: unknown) => void;
  resolveGroup.mockImplementationOnce(() => new Promise((done) => { finishRoute = done; }));
  render(<PluginModelPickerHost />);
  act(() => push({
    ...request,
    allowRemote: true,
    initial: { agentKind: 'codex', providerId: 'old-provider', model: 'old-model', effort: 'low', fastMode: false },
  }));
  const confirm = () => screen.getByRole('button', { name: zh.settings.ghosts.modelPicker.useConfiguration }) as HTMLButtonElement;
  fireEvent.click(screen.getByText('Choose merged route model'));
  await waitFor(() => expect(confirm().disabled).toBe(true));
  fireEvent.click(screen.getByText('Choose model'));
  await act(async () => {
    finishRoute(routed({ agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5-5', effort: 'max' }));
  });
  await waitFor(() => expect(confirm().disabled).toBe(false));
  fireEvent.click(confirm());
  await waitFor(() => expect(resolve).toHaveBeenCalledExactlyOnceWith('request', {
    providerId: 'chosen-provider', model: 'chosen-model', agentKind: 'codex', effort: 'high', fastMode: 'ultrafast',
  }));
});

it('does not answer with a popover route pick overtaken by a newer choice', async () => {
  let finishRoute!: (value: unknown) => void;
  resolveGroup.mockImplementationOnce(() => new Promise((done) => { finishRoute = done; }));
  // The newer concrete choice is rejected, so the popover stays open when the old pick returns.
  resolve.mockResolvedValue({ handled: true, accepted: false });
  render(<PluginModelPickerHost />);
  act(() => push(popover));
  fireEvent.click(screen.getByText('Choose smart route'));
  fireEvent.click(screen.getByText('Choose model'));
  await waitFor(() => expect(resolve).toHaveBeenCalledTimes(1));
  await act(async () => {
    finishRoute(routed({ agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5-5', effort: 'max' }));
  });
  expect(resolve).toHaveBeenCalledExactlyOnceWith('request', expect.objectContaining({ model: 'chosen-model' }));
});

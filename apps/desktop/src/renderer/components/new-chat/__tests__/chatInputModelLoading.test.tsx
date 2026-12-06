// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useState, type ComponentProps, type ReactNode } from 'react';
import type { Editor } from '@tiptap/react';
import { type InstalledGhost } from '../../../../shared/ghost';
import { PluginUiProvider } from '@/cindy-brain/PluginUiContributions';
import { pluginUiInterestKey, type PluginUiInterest } from '../../../../shared/pluginUi';
import type { ComposerSuggestionEntry } from '@/lib/composerSuggestion';
import type { UnifiedCommand } from '@/lib/slashCommands';
import { BUNDLED_CATALOG, buildUserProvider, type ProviderView } from '@cindy/model-providers';
import { getProviderModelThinking, setProviderModelThinking } from '@/state/providerModelMemory';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { sshNativeCodexProvider, sshModel } from '@/features/cc-agent/__tests__/sshModelFixtures';
import { useSshCodexDraftSelection } from '@/features/cc-agent/useSshCodexDraftSelection';
import { ChatInput } from '../ChatInput';
import { SessionSubscriptionAccountProvider } from '../SessionSubscriptionAccount';
import * as providerMemory from '@/state/providerModelMemory';
import * as draftMemory from '@/state/newMakerDraft';
import { getEffortChangeCoordinator } from '../effortChangeQueue';
import { clearDraft } from '@/lib/composerDraftStore';
import { peekComposerSubmitRequest, requestComposerSubmit, takeComposerSubmitRequest } from '@/lib/composerActionsBus';
import { buildCreateOptsForCurrentSession, makerChatStore } from '@/lib/makerChatStore';
import { toast } from '@/lib/toast';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  COMPOSER_FOLLOW_UP_STORAGE_KEY,
  _resetComposerFollowUpPreferenceForTests,
} from '@/hooks/useComposerFollowUpPreference';
import {
  COMPOSER_SEND_SHORTCUT_STORAGE_KEY,
  _resetComposerSendShortcutPreferenceForTests,
} from '@/hooks/useComposerSendShortcutPreference';
import {
  __testing as promptRecommendations,
  beginPromptRecommendationPrediction,
  clearPromptRecommendationSession,
  resolvePromptRecommendationPrediction,
} from '@/lib/promptRecommendationStore';

type ModelSelectorProps = ComponentProps<typeof import('../ModelSelector').ModelSelector>;

const h = vi.hoisted(() => ({ t: (key: string, _options?: { shortcut?: string }) => key, confirm: vi.fn(), editor: null as Editor | null, listening: false, voiceDraftText: '', stop: vi.fn().mockResolvedValue(undefined),
  cancel: vi.fn().mockResolvedValue(undefined),
  setModel: vi.fn(), selectModel: undefined as ModelSelectorProps['onModelChange'] | undefined, selectProvider: undefined as ModelSelectorProps['onProviderChange'] | undefined, selectEffort: undefined as string | null | undefined, selectEffortChange: undefined as ModelSelectorProps['onEffortChange'] | undefined, selectPermissionMode: undefined as undefined | ((mode: string) => Promise<void> | void), remoteProviders: [] as ProviderView[],
  capabilities: null as { hasFastMode?: boolean; supportsSessionAgentSwitch?: boolean } | null,
  setThinkingEnabled: vi.fn(), selectThinking: undefined as undefined | ((enabled: boolean) => void | boolean | Promise<void | boolean>), thinkingValue: undefined as boolean | undefined,
  switchSessionAgent: vi.fn(),
  localProviders: [] as ProviderView[],
  renderRealModelSelector: false,
  remoteStatus: 'ready' as 'ready' | 'loading' | 'error',
  sshCatalogHosts: [] as (string | null)[],
  sshCodex: undefined as undefined | { status: string; refresh: () => void },
  platform: 'darwin',
  processing: null as 'submitting' | 'refining' | null,
  ghosts: [] as InstalledGhost[],
  showPluginChoices: false,
  providerCall: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ updates: [] })),
  subscriptionAccounts: undefined as undefined | { sessionAccount: ReturnType<typeof vi.fn>; onChanged: () => () => void },
}));
vi.mock('@/cindy-brain/useInstalledGhosts', () => ({ useInstalledGhosts: () => h.ghosts, readInstalledGhostsSnapshot: () => h.ghosts }));
// A loaded roster lets the real send path tell Desktop commands from paths and Skills.
const roster = vi.hoisted(() => ({
  commands: null as null | readonly unknown[],
  onLoad: null as null | ((...args: unknown[]) => void),
}));
vi.mock('@/lib/slashCommands', async (original) => {
  const actual = await original<typeof import('@/lib/slashCommands')>();
  return { ...actual, loadAllCommands: (...args: Parameters<typeof actual.loadAllCommands>) => {
    roster.onLoad?.(...args);
    return roster.commands ? Promise.resolve([...roster.commands] as Awaited<ReturnType<typeof actual.loadAllCommands>>) : actual.loadAllCommands(...args);
  } };
});
vi.mock('react-i18next', async (original) => ({ ...await original<typeof import('react-i18next')>(), useTranslation: () => ({ t: h.t, i18n: { language: 'en', resolvedLanguage: 'en' } }) }));
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: h.confirm }) }));
vi.mock('@/components/sidebar/SortableList', () => ({
  SortableList: ({
    items,
    renderItem,
    role,
    ariaLabel,
    className,
  }: {
    items: readonly unknown[];
    renderItem: (item: unknown, index: number) => ReactNode;
    role?: string;
    ariaLabel?: string;
    className?: string;
  }) => (
    <div role={role} aria-label={ariaLabel} className={className}>
      {items.map((item, index) => (
        <div key={index}>{renderItem(item, index)}</div>
      ))}
    </div>
  ),
}));
vi.mock('../ModelSelector', async (original) => {
  const actual = await original<typeof import('../ModelSelector')>();
  return { ...actual, ModelSelector: (props: ModelSelectorProps) => {
    if (h.renderRealModelSelector) return <actual.ModelSelector {...props} />;
    const { modelId, onModelChange, onProviderChange, onEffortChange, disabled, effort, sshCodex, onThinkingChange, thinkingEnabled } = props;
    h.sshCodex = sshCodex;
    h.selectModel = onModelChange;
    h.selectProvider = onProviderChange;
    h.selectEffort = effort;
    h.selectEffortChange = onEffortChange;
    h.selectThinking = onThinkingChange;
    h.thinkingValue = thinkingEnabled;
    return <button data-testid="model-selector" disabled={disabled}>{modelId}</button>;
  } };
});
vi.mock('@/hooks/useSshCodexProviders', () => ({ useSshCodexProviders: (hostId?: string | null) => {
  h.sshCatalogHosts.push(hostId ?? null);
  return { providers: hostId ? h.remoteProviders : [], status: hostId ? h.remoteStatus : 'loading', refresh: () => {} };
} }));
vi.mock('../ExtraDirsButton', () => ({ ExtraDirsButton: () => null }));
vi.mock('../PermissionSelector', () => ({
  PermissionSelector: ({
    disabled,
    shortcut,
    onPermissionModeChange,
  }: {
    disabled?: boolean;
    shortcut?: string;
    onPermissionModeChange?: typeof h.selectPermissionMode;
  }) => {
    h.selectPermissionMode = onPermissionModeChange;
    return <button type="button" data-testid="permission-selector" disabled={disabled} data-shortcut={shortcut ?? ''} />;
  },
}));
vi.mock('../NewGoalDialog', () => ({ NewGoalDialog: () => null }));
vi.mock('../FolderPickerPopover', () => ({ FolderPickerPopover: () => null, addRecentFolder: vi.fn() }));
vi.mock('../AtMentionPanel', () => ({ AtMentionPanel: ({ entries, onSelect }: { entries: ComposerSuggestionEntry[]; onSelect(entry: ComposerSuggestionEntry): void }) => h.showPluginChoices
  ? <>{entries.filter(entry => entry.kind === 'action' && entry.action.id.startsWith('plugin-completion:')).map(entry =>
    <button key={entry.kind === 'action' ? entry.action.id : ''} onClick={() => onSelect(entry)}>Reference</button>)}</> : null }));
vi.mock('../SlashCommandPalette', () => ({ SlashCommandPalette: ({ additionalCommands, onSelect }: { additionalCommands?: UnifiedCommand[]; onSelect(command: UnifiedCommand): void }) => h.showPluginChoices
  ? <>{additionalCommands?.map(command => <button key={command.name} onClick={() => onSelect(command)}>Reference</button>)}</> : null }));
vi.mock('@/voice-input/VoiceInputPointerHintLayer', () => ({ VoiceInputPointerHintLayer: ({ children }: { children: import('react').ReactNode }) => <>{children}</> }));
vi.mock('@/voice-input/VoiceInputStatusNotice', () => ({ VoiceInputStatusNotice: () => null }));
vi.mock('@/voice-input/useVoiceInput', () => ({ useVoiceInput: (editor: Editor | null) => {
  h.editor = editor;
  return { state: h.processing ?? (h.listening ? 'listening' : 'idle'), isListening: h.listening, isBusy: h.listening || h.processing !== null, draftText: h.voiceDraftText, start: vi.fn(), stop: h.stop, cancel: h.cancel };
} }));
vi.mock('@/hooks/useProviders', () => ({ useProviders: () => ({ providers: h.localProviders, loading: false }) }));
vi.mock('@/hooks/useDeviceProviders', () => ({ useDeviceProviders: () => ({ providers: [], loading: false, unsupported: false }) }));
vi.mock('@/hooks/useModelAccessStatus', () => ({ useModelAccessStatus: () => ({ accountTier: null }) }));
vi.mock('@/hooks/useConnectedSource', () => ({ useConnectedSource: () => ({ hasConnectedSource: true, loading: false }) }));
vi.mock('@/hooks/useAvailableAgents', () => ({ useAvailableAgents: () => ({ agents: [], loading: false }) }));
vi.mock('@/hooks/useAgentCapabilities', async (original) => ({ ...await original<typeof import('@/hooks/useAgentCapabilities')>(), useAgentCapabilities: () => ({ capabilities: h.capabilities, loading: false }) }));

vi.mock('@/state/newMakerDraft', async (original) => {
  const actual = await original<typeof import('@/state/newMakerDraft')>();
  return { ...actual, getDraft: () => {
    const draft = actual.getDraft();
    return { ...draft, lastByVendor: { ...draft.lastByVendor, codex: { ...draft.lastByVendor.codex, model: 'claude-fable-5-1' } } };
  } };
});

const noOp = () => {};
// External host services are inert; the editor, composer state, and send dispatch run unchanged.
const api: typeof window.electronAPI = new Proxy({} as typeof window.electronAPI, { get: (_obj, key) => {
  if (key === 'setModel') return h.setModel;
  if (key === 'setThinkingEnabled') return h.setThinkingEnabled;
  if (key === 'switchSessionAgent') return h.switchSessionAgent;
  if (key === 'subscriptionAccounts' && h.subscriptionAccounts) return h.subscriptionAccounts;
  if (key === 'mcpApps') return h.providerCall;
  if (key === 'listSync') return () => ({ ghosts: [] });
  if (key === 'getDataSnapshot') return () => { throw new Error('test bridge unavailable'); };
  if (key === 'setGlobalShortcut') return () => Promise.resolve({ ok: true });
  if (key === 'platform') return h.platform;
  if (key === 'then') return undefined;
  if (String(key).startsWith('on')) return () => noOp;
  return new Proxy(() => Promise.resolve(undefined), { get: (_fn, nested) => Reflect.get(api, nested) });
} });
const attachments: ComponentProps<typeof ChatInput>['attachmentState'] = {
  attachments: [], hasAttachments: false, addFiles: vi.fn(), addClipboardImage: vi.fn(),
  rejections: [], dismissRejection: noOp, clearRejections: noOp, addFolderPath: noOp,
  pendingFoldersVersion: 0, consumePendingFolders: () => [], addFileMention: noOp,
  pendingFileMentionsVersion: 0, consumePendingFileMentions: () => [],
  removeFile: noOp, updateFile: noOp, discardFiles: noOp, clearFiles: noOp, restoreFiles: (files) => [...files],
};
beforeEach(() => { h.platform = 'darwin'; h.listening = false; h.voiceDraftText = ''; h.processing = null; h.capabilities = null; h.stop.mockClear(); h.cancel.mockClear(); h.selectProvider = undefined; h.selectEffort = undefined; h.selectEffortChange = undefined; h.selectPermissionMode = undefined; window.electronAPI = api; vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }); });
afterEach(() => { cleanup(); clearDraft('queue-shortcut'); clearPromptRecommendationSession('queue-shortcut'); h.remoteProviders = []; h.localProviders = []; h.remoteStatus = 'ready'; h.sshCatalogHosts = []; h.sshCodex = undefined; h.setModel.mockReset(); h.confirm.mockReset(); h.ghosts = []; h.showPluginChoices = false; h.providerCall.mockReset(); h.subscriptionAccounts = undefined; h.t = (key) => key; vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const props = {
  sessionId: 'loading-test', initialWorkingDir: '/workspace', runtimeAgentKind: 'codex' as const,
  vendorKey: 'codex' as const, deviceLinkDeviceId: 'test-host', attachmentState: attachments,
  hideRuntimeControls: true, showFolderPicker: false, disableAutofocus: true,
};

afterEach(() => {
  h.setThinkingEnabled.mockReset();
  h.switchSessionAgent.mockReset();
  h.selectThinking = undefined;
  makerChatStore.clearAgentSwitchIntent('thinking-write-test');
});

// #10434, unit: the picker-only failure fixture used a successful-write-first
// callback. Exercise the real composer's callback with a rejected Pi host write.
it('confirms a thinking preference only after the real session write succeeds', async () => {
  h.localProviders = [{ ...buildUserProvider({ id: 'mimo-thinking-test', name: 'MiMo', runtimes: { pi: {
    baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1', wireProtocol: 'openai-chat',
    models: [{ id: 'mimo-v2.6-pro', name: 'MiMo V2.6 Pro' }],
  } } }, { modelRegistry: BUNDLED_CATALOG.modelRegistry }), connected: true }];
  setProviderModelThinking('pi', 'mimo-thinking-test', 'mimo-v2.6-pro', true);
  let reject!: (error: Error) => void;
  h.setThinkingEnabled.mockImplementationOnce(() => new Promise<void>((_resolve, fail) => { reject = fail; }));
  const view = render(<ChatInput {...props} sessionId="thinking-write-test" deviceLinkDeviceId={null}
    runtimeAgentKind="pi" vendorKey="pi" hideRuntimeControls={false}
    initialModel="mimo-v2.6-pro" initialProviderId="mimo-thinking-test" onSend={vi.fn()} />);
  await waitFor(() => expect(h.selectThinking).toBeTypeOf('function'));
  let failed!: Promise<void | boolean>;
  await act(async () => { failed = Promise.resolve(h.selectThinking!(false)); });
  expect(h.setThinkingEnabled).toHaveBeenCalledWith('thinking-write-test', false);
  expect(getProviderModelThinking('pi', 'mimo-thinking-test', 'mimo-v2.6-pro')).toBe(true);
  await act(async () => {
    const checked = expect(failed).rejects.toThrow('host rejected thinking');
    reject(new Error('host rejected thinking'));
    await checked;
  });
  expect(h.thinkingValue).toBe(true);
  expect(getProviderModelThinking('pi', 'mimo-thinking-test', 'mimo-v2.6-pro')).toBe(true);
  h.setThinkingEnabled.mockResolvedValueOnce(undefined);
  await act(async () => { await h.selectThinking!(false); });
  expect(h.thinkingValue).toBe(false);
  expect(getProviderModelThinking('pi', 'mimo-thinking-test', 'mimo-v2.6-pro')).toBe(false);
  // A staged route changes only that intent; rejection must not fall through
  // to the old runtime or confirm a new global preference.
  await act(async () => {
    makerChatStore.noteAgentSwitchIntent('thinking-write-test', 'pi', {
      model: 'mimo-v2.6-pro', providerId: 'mimo-thinking-test',
    });
  });
  h.switchSessionAgent.mockRejectedValueOnce(new Error('intent rejected thinking'));
  // #10445 review, unit: a rejected staged write must report failure to the
  // real picker's reset transaction, not just leave memory unchanged locally.
  await act(async () => { expect(await h.selectThinking!(true)).toBe(false); });
  expect(h.switchSessionAgent).toHaveBeenCalled();
  expect(h.setThinkingEnabled).toHaveBeenCalledTimes(2);
  expect(h.thinkingValue).toBe(false);
  expect(getProviderModelThinking('pi', 'mimo-thinking-test', 'mimo-v2.6-pro')).toBe(false);
  view.rerender(<ChatInput {...props} sessionId="thinking-write-test" deviceLinkDeviceId={null}
    runtimeAgentKind="pi" vendorKey="pi" hideRuntimeControls={false} settingsLocked
    initialModel="mimo-v2.6-pro" initialProviderId="mimo-thinking-test" onSend={vi.fn()} />);
  h.switchSessionAgent.mockClear();
  await act(async () => { expect(await h.selectThinking!(true)).toBe(false); });
  expect(h.switchSessionAgent).not.toHaveBeenCalled();
  expect(h.thinkingValue).toBe(false);
  expect(getProviderModelThinking('pi', 'mimo-thinking-test', 'mimo-v2.6-pro')).toBe(false);
  await act(async () => { setProviderModelThinking('pi', 'mimo-thinking-test', 'mimo-v2.6-pro', true); });
});

// Greptile #15838, unit/jsdom: the draft selector covers the model label but
// not the existing composer's host projection. Mirror one pending switch with
// an @provider suffix and the same engine on another computer; render both
// production components and check the pending button's model and engine name.
it('shows the chosen host model while an existing task is waiting to switch to a plugin engine', async () => {
  const sessionId = 'pending-host-model';
  const key = 'grok-plugin:grok';
  const engine = {
    key, providerId: `acp-plugin:${key}`, ghostId: 'grok-plugin', harnessId: 'grok', name: 'Grok',
    availability: { state: 'available' as const }, models: [], permissionModes: [],
    defaultPermissionMode: 'ask' as const,
    hostModelRouting: { protocols: ['openai-responses' as const] },
  };
  h.localProviders = [sshNativeCodexProvider([sshModel('old')]), {
    id: 'xai', name: 'xAI', source: 'builtin', agents: ['codex'], auth: { method: 'oauth' }, connected: true,
    routing: { codex: { wireProtocol: 'openai-responses', upstream: 'https://fixture.invalid', authStrategy: 'oauth-passthrough' } },
    models: { codex: [{ ...sshModel('grok-4.7'), name: 'Grok 4.7' }] },
  }];
  h.renderRealModelSelector = true;
  h.t = (label, options?: { shortcut?: string; agent?: string; model?: string }) =>
    label === 'newChat.modelSelector.trigger.pendingAria'
      ? `Next message: ${options?.agent} · ${options?.model}`
      : label;
  try {
    render(<ChatInput {...props} sessionId={sessionId} initialModel="old" initialProviderId="openai"
      deviceLinkDeviceId={null} hideRuntimeControls={false} onSend={vi.fn()}
      pluginEngines={{
        engines: [{ ...engine, deviceId: 'other-computer', name: 'Other Grok' }, engine],
        active: null, onSelect: vi.fn(),
      }} />);
    await act(async () => {
      makerChatStore.mirrorAgentSwitchIntent(sessionId, {
        targetAgentKind: 'acp', providerId: `acp-plugin:${key}@xai`, model: 'grok-4.7', agentDeviceId: null,
      });
    });
    const button = screen.getByRole('button', { name: 'Next message: Grok · Grok 4.7' });
    expect(button.textContent).toContain('Grok 4.7');
  } finally {
    cleanup();
    h.renderRealModelSelector = false;
    makerChatStore.clearAgentSwitchIntent(sessionId);
  }
});

// Unit: exercise eligibility at the actual ChatInput entry. The contribution
// lifecycle tests alone cannot detect a new/remote task leaving a toolbar lane.
it('shows opt-in composer actions only for established local drafts', async () => {
  h.ghosts = [{ enabled: true, dir: '/fixture', approval: { state: 'approved', revision: 'one' },
    manifest: { schemaVersion: 3, id: 'polish', name: 'Polish', kind: 'chip', entry: 'main.js', version: '1',
      tools: [{ name: 'apply', description: 'Apply' }], mcpApps: {
      ui: { resources: [{ uri: 'ui://polish', file: 'polish.html' }], tools: { apply: { visibility: ['app'] } } },
      host: { views: [{ id: 'polish', title: 'Polish', resourceUri: 'ui://polish', scope: 'task' }],
        contributions: [{ id: 'polish', title: 'AI Polish', position: 'composer.toolbar',
          view: 'polish', presentation: 'popover', composerAction: 'inline', visible: true },
        { id: 'actions', title: 'Never show template', position: 'composer.header', tool: 'apply', dynamicItems: true }] },
    } } }];
  h.providerCall.mockImplementation(async (...args) => {
    const input = args[1] as { op: string; entries?: PluginUiInterest[] };
    return { updates: input.op === 'native-interest' ? (input.entries ?? []).map(interest => ({
      key: pluginUiInterestKey(interest), revision: 1, state: { visible: true, items: [{ id: 'one', title: 'Quick action' }] },
    })) : [] };
  });
  const onSend = vi.fn();
  const scene = (extra: Partial<ComponentProps<typeof ChatInput>>) => <PluginUiProvider>
    <ChatInput {...props} sessionId="known-local-task" deviceLinkDeviceId={null} onSend={onSend} {...extra} />
  </PluginUiProvider>;
  const view = render(scene({}));
  expect(screen.getByRole('button', { name: 'AI Polish' }).closest('[data-composer-left-controls]')).not.toBeNull();
  await screen.findByRole('button', { name: 'Quick action' });
  // A local task whose Agent executes on a remote computer still owns its local draft editor.
  await act(async () => { view.rerender(scene({ agentDeviceId: 'another-agent-computer' })); });
  expect(screen.getByRole('button', { name: 'AI Polish' }).closest('[data-composer-left-controls]')).not.toBeNull();
  await screen.findByRole('button', { name: 'Quick action' });
  for (const excluded of [
    { sessionId: undefined, draftKey: 'transient-draft' },
    { draftKey: 'queued-edit' },
    { deviceLinkDeviceId: undefined },
    { deviceLinkDeviceId: 'another-computer' },
    { deviceLinkDeviceId: sharedTaskHostPeer('shared', 'host') },
    { remoteHostId: 'ssh' },
  ]) {
    await act(async () => { view.rerender(scene(excluded)); });
    expect(screen.queryByRole('button', { name: 'AI Polish' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Quick action' })).toBeNull();
    expect(view.container.querySelector('[data-plugin-composer-header]')).toBeNull();
    expect(view.container.querySelector('[data-plugin-composer-toolbar]')).toBeNull();
    const last = h.providerCall.mock.calls.filter(args => (args[1] as { op: string }).op === 'native-interest').at(-1);
    expect(last?.[1]).toEqual(expect.objectContaining({ entries: [] }));
  }
  expect(onSend).not.toHaveBeenCalled();
  expect(h.providerCall).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ op: 'open-resource' }));
});

// New completion contract through the real editor/selection entry. The panel is
// replaced only to select a returned candidate. Existing parser/bridge tests do
// not prove text insertion or that receiving a result leaves the draft untouched.
// #9987, unit: a caret inside @ab|suffix must preserve suffix after completion;
// the end-of-query cases did not exercise the built-in whole-word deletion path.
it.each([['@', ''], ['/', ''], ['@', 'suffix'], ['/', 'suffix']] as const)('inserts %s provider text only after choosing it, preserving suffix "%s"', async (trigger, suffix) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  h.showPluginChoices = true;
  const ghost: InstalledGhost = { enabled: true, uiCapabilityApproved: true, dir: '/fixture',
    approval: { state: 'approved', revision: 'one' }, manifest: { schemaVersion: 3, id: 'complete', name: 'Complete', kind: 'chip',
      version: '1', entry: 'main.js', tools: [{ name: 'lookup', description: 'Lookup' }], mcpApps: {
        ui: { resources: [], tools: { lookup: { visibility: ['app'] } } },
        host: { contributions: [{ id: 'lookup', title: 'Reference', position: 'composer.completion', tool: 'lookup', trigger }] },
      } } };
  h.ghosts = [ghost];
  h.providerCall.mockResolvedValue({ structuredContent: { items: [{ id: 'one', label: 'Reference', insertText: '<b>plain</b>' }] } });
  render(<PluginUiProvider><ChatInput {...props} sessionId={`completion-${trigger}`} deviceLinkDeviceId={null} onSend={vi.fn()} /></PluginUiProvider>);
  await act(async () => { h.editor!.commands.setContent(`<p>${trigger}ab${suffix}</p>`); h.editor!.commands.setTextSelection(4); });
  await act(() => vi.advanceTimersByTimeAsync(201));
  expect(h.providerCall).toHaveBeenCalledWith(`completion-${trigger}`, expect.objectContaining({ op: 'plugin-action', input: { trigger, query: 'ab' } }));
  expect(h.editor!.getText()).toBe(`${trigger}ab${suffix}`);
  fireEvent.click(screen.getByRole('button', { name: 'Reference' }));
  expect(h.editor!.getText()).toBe(`<b>plain</b>${suffix}`);
  expect(h.editor!.getHTML()).not.toContain('<b>plain</b>');
});

// #8232, unit: the real composer Escape listener must not cancel a covered
// voice draft. Existing voice cases cover sending, not foreground previews.
// #9056: keep the card mounted when switching from rendered Markdown to source;
// both modes must preserve the voice draft even without a Markdown search host.
it.each(['listening', 'submitting', 'refining'] as const)('preserves %s voice input while a Markdown preview owns Escape', async state => {
  h.listening = state === 'listening';
  h.processing = state === 'listening' ? null : state;
  render(<ChatInput {...props} onSend={vi.fn()} />);
  const preview = document.createElement('section');
  preview.dataset.textLightboxCard = '';
  preview.dataset.textLightboxSearchHost = '';
  const paragraph = document.createElement('p');
  paragraph.textContent = 'Foreground document';
  preview.append(paragraph);
  document.body.append(preview);
  try {
    fireEvent.keyDown(paragraph, { key: 'Escape' });
    expect(h.cancel).not.toHaveBeenCalled();
    delete preview.dataset.textLightboxSearchHost;
    fireEvent.keyDown(paragraph, { key: 'Escape' });
    expect(h.cancel).not.toHaveBeenCalled();
    preview.remove();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(h.cancel).toHaveBeenCalledTimes(1);
  } finally {
    preview.remove();
  }
});

it.each(['removed-source', 'removed-model'])('sends the first message through host baseline recovery (%s)', async (reason) => {
  h.localProviders = reason === 'removed-model'
    ? [sshNativeCodexProvider([sshModel('different-model')])] : [];
  const onSend = vi.fn().mockResolvedValue(true);
  const route = { agentKind: 'codex' as const, model: 'retired-model', providerId: 'removed', effort: null, fastMode: false };
  render(<ChatInput {...props} sessionId={'recovery-' + reason} deviceLinkDeviceId={null}
    initialModel={route.model} initialProviderId={route.providerId} runtimeEffective={route}
    allowBaselineRecovery onSend={onSend} />);
  await waitFor(() => expect(h.editor).not.toBeNull());
  await act(async () => { h.editor!.commands.setContent('<p>Retry companion</p>'); });
  const send = screen.getByRole('button', { name: 'newChat.sendButton.send' });
  expect((send as HTMLButtonElement).disabled).toBe(false);
  await act(async () => { fireEvent.click(send); });
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  expect(onSend.mock.calls[0][0]).toBe('Retry companion');
  expect(onSend.mock.calls[0][6]).toMatchObject({ baselineRecovery: true, providerId: route.providerId });
  expect(h.confirm).not.toHaveBeenCalled();
});

// #14540, unit: the ordinary disconnected-session cases do not exercise managed
// pre-send routing. Losing the previous source must allow the automatic turn to reach the host.
it('hands a disconnected automatic route to the host and gates a subsequent manual selection', async () => {
  const onSend = vi.fn().mockResolvedValue(true);
  const route = { agentKind: 'codex' as const, model: 'retired-model', providerId: 'removed', effort: null, fastMode: false };
  const sessionProps = { ...props, deviceLinkDeviceId: null, initialModel: route.model,
    initialProviderId: route.providerId, runtimeEffective: route, allowManagedSourceSwitch: true, onSend };
  const view = render(<ChatInput {...sessionProps} />);
  await act(async () => { h.editor!.commands.setContent('<p>Continue with my route</p>'); });
  const send = () => screen.getByRole('button', { name: 'newChat.sendButton.send' }) as HTMLButtonElement;
  expect(send().disabled).toBe(false);
  await act(async () => { fireEvent.click(send()); });
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  expect(onSend.mock.calls[0][6]).toMatchObject({ providerId: route.providerId, managedSourceRecovery: true });
  expect(h.confirm).not.toHaveBeenCalled();

  view.rerender(<ChatInput {...sessionProps} runtimePending={{ generation: 1, source: 'agent',
    profile: { ...route, providerId: 'manual-choice' } }} />);
  await act(async () => { h.editor!.commands.setContent('<p>Use my choice</p>'); });
  expect(send().disabled).toBe(true);

  // Staged deferred smart route (pendingSwitch: true) supersedes the dead source and any stale
  // runtimePending left from an earlier failed route so the user can send immediately.
  onSend.mockClear();
  view.rerender(<ChatInput {...sessionProps}
    runtimePending={{ generation: 1, source: 'fallback', profile: { ...route, providerId: 'stale-fallback' } }}
    modelGroups={{
      config: { routes: [{ id: 'healthy', name: 'Healthy', strategy: 'order', autoSwitch: false, candidates: [] }] },
      active: { type: 'route', id: 'healthy' },
      managedMeta: { selection: { type: 'route', id: 'healthy' }, routeName: 'Healthy', autoSwitch: false, pendingSwitch: true },
      onSelect: vi.fn(),
    }}
  />);
  await act(async () => { h.editor!.commands.setContent('<p>Send via healthy route</p>'); });
  expect(send().disabled).toBe(false);
  await act(async () => { fireEvent.click(send()); });
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  expect(onSend.mock.calls[0][6]).toMatchObject({ providerId: 'stale-fallback', managedSourceRecovery: true });
  expect(h.confirm).not.toHaveBeenCalled();
});

// 测试价值
// - 生产入口与可观察结果：真实 <ChatInput> 发送按钮；受智能路由自动换源托管的本地任务落在另一台电脑
//   （agentDevice / catalogDeviceId 非空）时，queue 发送必须携带 managedSourceRecovery: true，
//   以跳过过期的远程鉴权探测直达宿主发前换源；非托管任务和 steer 不得携带该标记。
// - Bug／规则依据：2026-12-06 任务「个人版」线上复现——有 catalogDeviceId 时本地断连标记恒为 false，
//   导致 canRecoverManagedSource 为 false，点发送撞「模型读取失败」弹窗。
// - 现有覆盖缺口：现有 allowManagedSourceSwitch 用例仅测了本机断连（无 agentDevice），未覆盖远程电脑落点。
// - 最小失败输入：sessionId 非空、agentDevice={deviceId:'offline-mac'}、allowManagedSourceSwitch=true。
// - tier：unit。
it('passes managedSourceRecovery for remote smart-routed tasks on queue send, but not for unmanaged or steer sends', async () => {
  const onSend = vi.fn().mockResolvedValue(true);
  const route = {
    agentKind: 'claude-code' as const,
    agentDeviceId: 'offline-mac',
    model: 'claude-opus-5-5',
    providerId: 'anthropic',
    effort: 'high' as const,
    fastMode: false,
  };
  const remoteProps = {
    ...props,
    deviceLinkDeviceId: null,
    agentKind: 'claude-code' as const,
    agentDeviceId: 'offline-mac',
    initialModel: route.model,
    initialProviderId: route.providerId,
    runtimeEffective: route,
    onSend,
  };
  const view = render(<ChatInput {...remoteProps} allowManagedSourceSwitch />);
  await act(async () => { h.editor!.commands.setContent('<p>Fail over from offline Mac mini</p>'); });
  const sendBtn = () => screen.getByRole('button', { name: 'newChat.sendButton.send' }) as HTMLButtonElement;
  expect(sendBtn().disabled).toBe(false);
  await act(async () => { fireEvent.click(sendBtn()); });
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  expect(onSend.mock.calls[0][6]).toMatchObject({ providerId: route.providerId, managedSourceRecovery: true });

  // Unmanaged task pinned to an offline remote device must NOT bypass vendorAuthGate.
  onSend.mockClear();
  view.rerender(<ChatInput {...remoteProps} allowManagedSourceSwitch={false} />);
  await act(async () => { h.editor!.commands.setContent('<p>Pinned remote task</p>'); });
  await act(async () => { fireEvent.click(sendBtn()); });
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  expect(onSend.mock.calls[0][6]?.managedSourceRecovery).toBeUndefined();

  // Steer joins the currently running remote turn and must NOT carry managedSourceRecovery.
  onSend.mockClear();
  view.unmount();
  localStorage.setItem(COMPOSER_FOLLOW_UP_STORAGE_KEY, 'steer');
  _resetComposerFollowUpPreferenceForTests();
  try {
    render(<ChatInput {...remoteProps} allowManagedSourceSwitch isStreaming onQueueSteer={vi.fn()} />);
    await act(async () => { h.editor!.commands.setContent('<p>Steer running turn</p>'); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.steer' })); });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0][6]?.managedSourceRecovery).toBeUndefined();
  } finally {
    localStorage.removeItem(COMPOSER_FOLLOW_UP_STORAGE_KEY);
    _resetComposerFollowUpPreferenceForTests();
  }
});

// #14546 review, unit: the default steer action cannot recover a disconnected
// source, but both mouse paths to queue must still work without changing that default.
it('queues a disconnected managed turn from the mouse menu and modifier click when steer is default', async () => {
  localStorage.setItem(COMPOSER_FOLLOW_UP_STORAGE_KEY, 'steer');
  _resetComposerFollowUpPreferenceForTests();
  const onSend = vi.fn().mockResolvedValue(true);
  const route = { agentKind: 'codex' as const, model: 'retired', providerId: 'removed', effort: null, fastMode: false };
  try {
    render(<ChatInput {...props} deviceLinkDeviceId={null} runtimeEffective={route} initialModel={route.model}
      initialProviderId={route.providerId} allowManagedSourceSwitch isStreaming onQueueSteer={vi.fn()} onSend={onSend} />);
    await act(async () => { h.editor!.commands.setContent('<p>Queue this</p>'); });
    const trigger = () => screen.getByRole('button', { name: 'newChat.sendButton.steer' });
    await act(async () => { fireEvent.click(trigger()); });
    expect(onSend).not.toHaveBeenCalled();
    await act(async () => { fireEvent.contextMenu(trigger()); });
    expect((screen.getByRole('menuitem', { name: /followUp.options.steer/ }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: /followUp.options.queue/ })); });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    await act(async () => { h.editor!.commands.setContent('<p>Another queued turn</p>'); });
    await act(async () => { fireEvent.click(trigger(), { ctrlKey: true }); });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    for (const call of onSend.mock.calls) {
      expect(call[6]).toMatchObject({ deliveryMode: 'queue', managedSourceRecovery: true });
    }
  } finally {
    localStorage.removeItem(COMPOSER_FOLLOW_UP_STORAGE_KEY);
    _resetComposerFollowUpPreferenceForTests();
  }
});

it.each([false, undefined])('keeps disconnected ordinary sessions blocked without a host recovery offer (%s)', async (allowBaselineRecovery) => {
  const onSend = vi.fn();
  const route = { agentKind: 'codex' as const, model: 'retired-model', providerId: 'removed', effort: null, fastMode: false };
  render(<ChatInput {...props} deviceLinkDeviceId={null} initialModel={route.model}
    initialProviderId={route.providerId} runtimeEffective={route}
    allowBaselineRecovery={allowBaselineRecovery} onSend={onSend} />);
  await act(async () => { h.editor!.commands.setContent('<p>Must stay blocked</p>'); });
  const send = screen.getByRole('button', { name: 'newChat.sendButton.send' });
  expect((send as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(send);
  expect(onSend).not.toHaveBeenCalled();
});

// 2026-11-14 regression (subscription-account-pools.md 旧版直接加入账号池的账号也拆开 / 任务跟着账号走), unit:
// splitting the old pool left the built-in OpenAI with only a signed-out default login, so the real
// composer disabled Send for old tasks bound to a split-out account. Goes through the task-account
// read and its reply parser; the helper table in sourceSwitch.test.ts covers every other guard.
// Minimal input: built-in source disconnected with no models, task account ready in its own provider.
it.each([
  ['ready', false],
  ['signed-out', true],
] as const)('lets an old built-in task follow its split-out %s account', async (status, blocked) => {
  const model = 'gpt-6';
  h.localProviders = [
    { ...sshNativeCodexProvider([]), connected: false },
    { ...sshNativeCodexProvider([sshModel(model)]), id: 'openai-sub-1a2b3c4d' },
  ];
  const sessionAccount = vi.fn(async () => ({ providerId: 'openai', state: 'bound', account: {
    isDefault: false, number: 1, paused: false, status, ownerProviderId: 'openai-sub-1a2b3c4d',
  } }));
  h.subscriptionAccounts = { sessionAccount, onChanged: () => noOp };
  const onSend = vi.fn().mockResolvedValue(true);
  const route = { agentKind: 'codex' as const, model, providerId: 'openai', effort: null, fastMode: false };
  render(
    <SessionSubscriptionAccountProvider providerId="openai" deviceId={null} sessionId={`split-${status}`} nativeSessionId="native-old">
      <ChatInput {...props} sessionId={`split-${status}`} deviceLinkDeviceId={null} initialModel={model}
        initialProviderId="openai" runtimeEffective={route} onSend={onSend} />
    </SessionSubscriptionAccountProvider>,
  );
  await act(async () => { h.editor!.commands.setContent('<p>Continue on my account</p>'); });
  await waitFor(() => expect(sessionAccount).toHaveBeenCalled());
  const send = screen.getByRole('button', { name: 'newChat.sendButton.send' }) as HTMLButtonElement;
  await waitFor(() => expect(send.disabled).toBe(blocked));
  await act(async () => { fireEvent.click(send); });
  if (blocked) {
    expect(onSend).not.toHaveBeenCalled();
    return;
  }
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  // Sending keeps the task's own source; main resumes it on the bound account.
  expect(onSend.mock.calls[0][6]).toMatchObject({ providerId: 'openai' });
  expect(h.confirm).not.toHaveBeenCalled();
});

it('does not use baseline recovery to bypass a pending selection source check', async () => {
  const onSend = vi.fn();
  const route = { agentKind: 'codex' as const, model: 'retired-model', providerId: 'removed', effort: null, fastMode: false };
  render(<ChatInput {...props} deviceLinkDeviceId={null} initialModel={route.model}
    initialProviderId={route.providerId} runtimeEffective={route} allowBaselineRecovery
    runtimePending={{ generation: 1, source: 'agent', profile: { ...route, providerId: 'new-disconnected-choice' } }}
    onSend={onSend} />);
  await act(async () => { h.editor!.commands.setContent('<p>Do not bypass the new choice</p>'); });
  expect((screen.getByRole('button', { name: 'newChat.sendButton.send' }) as HTMLButtonElement).disabled).toBe(true);
  expect(onSend).not.toHaveBeenCalled();
});

it.each([null, 'test-host'])('preserves no-effort after creation when sending the second message (%s)', async (deviceLinkDeviceId) => {
  h.localProviders = [sshNativeCodexProvider([sshModel('qwen3:14b', { efforts: [], defaultEffort: null })])];
  const onSend = vi.fn().mockResolvedValue(true);
  const view = render(<ChatInput {...props} sessionId={undefined} deviceLinkDeviceId={null}
    initialModel="qwen3:14b" initialEffort={null} onSend={onSend} />);
  await waitFor(() => expect(view.container.querySelector('[contenteditable]')).not.toBeNull());
  await act(async () => { h.editor!.commands.setContent('<p>First message</p>'); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.send' })); });
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  expect(onSend.mock.calls[0][2]).toBe('');

  view.rerender(<ChatInput {...props} sessionId={`no-effort-created-${deviceLinkDeviceId}`} deviceLinkDeviceId={deviceLinkDeviceId}
    initialModel="qwen3:14b" initialEffort={onSend.mock.calls[0][2]} onSend={onSend} />);
  await waitFor(() => expect(view.container.querySelector('[contenteditable]')).not.toBeNull());
  await act(async () => { h.editor!.commands.setContent('<p>Second message</p>'); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.send' })); });
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
  expect(onSend.mock.calls[1][0]).toBe('Second message');
  expect(onSend.mock.calls[1][2]).toBe('');
});

it.each([null, ''])('adopts an explicit no-effort session snapshot without reusing a stale committed tier (%j)', async (initialEffort) => {
  h.localProviders = [sshNativeCodexProvider([sshModel('qwen3:14b', { efforts: [], defaultEffort: null })])];
  const sessionId = `no-effort-existing-${initialEffort === null ? 'null' : 'empty'}`;
  getEffortChangeCoordinator().setCommittedEffort(sessionId, 'high');
  const onSend = vi.fn().mockResolvedValue(true);
  const view = render(<ChatInput {...props} sessionId={sessionId} deviceLinkDeviceId={null}
    initialModel="qwen3:14b" initialEffort={initialEffort} onSend={onSend} />);
  await waitFor(() => expect(view.container.querySelector('[contenteditable]')).not.toBeNull());
  await act(async () => { h.editor!.commands.setContent('<p>Continue without effort</p>'); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.send' })); });
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  expect(onSend.mock.calls[0][2]).toBe('');
});

it('keeps the shared guest model visible but locks selection without locking message input', async () => {
  const onSend = vi.fn().mockResolvedValue(undefined);
  const inputProps = { ...props, hideRuntimeControls: false, initialModel: 'gpt-6-sol', onSend };
  const view = render(<ChatInput {...inputProps} deviceLinkDeviceId={sharedTaskHostPeer('shared', 'host')} />);
  const selector = () => screen.getByTestId('model-selector') as HTMLButtonElement;
  expect(selector().textContent).toBe('gpt-6-sol');
  expect(selector().disabled).toBe(true);
  await act(async () => { expect(await h.selectModel?.('other-model')).toBe(false); });
  expect(h.setModel).not.toHaveBeenCalled();
  expect(h.editor?.isEditable).toBe(true);

  await act(async () => { view.rerender(<ChatInput {...inputProps} deviceLinkDeviceId="host" />); });
  expect(selector().disabled).toBe(false);
});

const queuedMessage = {
  clientId: 'queue-edit-test',
  text: 'Queued message',
  persistedContent: 'Queued message',
  model: 'gpt-6-astra',
  effort: 'medium',
  permissionMode: 'default',
  workingDir: '/workspace',
  chatMessage: { clientId: 'queue-edit-test', role: 'user' as const, content: 'Queued message' },
  createOpts: {
    agentKind: 'codex' as const,
    model: 'gpt-6-astra',
    effort: 'medium',
    permissionMode: 'default',
    workingDir: '/workspace',
  },
} as NonNullable<ComponentProps<typeof ChatInput>['pendingQueue']>[number];

// PR #6422: helper-only coverage cannot detect a disconnected window capture
// handler or a visible recommendation being bypassed. Exercise the real editor
// keydown and its outgoing queue/send callbacks. Minimal unit inputs: one/two
// queued rows, a typed draft, or an empty document with a ready recommendation.
// Reuse this jsdom harness; no additional module loads or real timer waits.
// Single-file run: 10.10s (7.68s existing ChatInput import collection, 1.57s tests).
const queueShortcutProps = {
  ...props,
  sessionId: 'queue-shortcut', draftKey: 'queue-shortcut', deviceLinkDeviceId: null,
  initialModel: 'gpt-6-astra', initialProviderId: 'openai', initialEffort: 'medium',
  pendingQueue: [queuedMessage],
};
const queueShortcuts = [
  { platform: 'darwin', metaKey: true, ctrlKey: false },
  { platform: 'win32', metaKey: false, ctrlKey: true },
];

// The composer's send keys never reach into the queue: an empty document sends
// nothing and steers nothing, whatever the follow-up default. Only the row's own
// steer button / focused-row shortcut steers a queued message.
it.each(queueShortcuts.flatMap(shortcut => (['queue', 'steer'] as const).flatMap(followUp =>
  [{ ...shortcut, followUp, chord: 'modifier+Enter' }, { platform: shortcut.platform, metaKey: false, ctrlKey: false, followUp, chord: 'Enter' }],
)))('does not implicitly steer the sole queued message from the empty composer ($chord, $followUp default, $platform)', async shortcut => {
  h.platform = shortcut.platform;
  localStorage.clear();
  _resetComposerFollowUpPreferenceForTests();
  if (shortcut.followUp === 'steer') localStorage.setItem(COMPOSER_FOLLOW_UP_STORAGE_KEY, 'steer');
  h.localProviders = [sshNativeCodexProvider([sshModel('gpt-6-astra')])];
  const onQueueSteer = vi.fn().mockResolvedValue(true);
  const onSend = vi.fn().mockResolvedValue(true);
  render(<ChatInput {...queueShortcutProps} isStreaming onQueueSteer={onQueueSteer} onSend={onSend} />);
  await waitFor(() => expect(h.editor).not.toBeNull());
  const editor = h.editor!.view.dom;
  editor.focus();
  expect(document.activeElement).toBe(editor);
  expect(h.editor!.getText()).toBe('');

  await act(async () => { fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter', metaKey: shortcut.metaKey, ctrlKey: shortcut.ctrlKey }); });

  expect(onQueueSteer).not.toHaveBeenCalled();
  expect(onSend).not.toHaveBeenCalled();
});

it.each(['two queued messages', 'typed draft'] as const)('preserves composer dispatch with %s', async scenario => {
  h.localProviders = [sshNativeCodexProvider([sshModel('gpt-6-astra')])];
  const onQueueSteer = vi.fn().mockResolvedValue(true);
  const onSend = vi.fn().mockResolvedValue(true);
  const pendingQueue = scenario === 'typed draft' ? [queuedMessage] : [queuedMessage, { ...queuedMessage, clientId: 'queue-2' }];
  render(<ChatInput {...queueShortcutProps} pendingQueue={pendingQueue} onQueueSteer={onQueueSteer} onSend={onSend} />);
  await waitFor(() => expect(h.editor).not.toBeNull());
  if (scenario === 'typed draft') {
    await act(async () => { h.editor!.commands.setContent('<p>Send this draft</p>'); });
  }
  const editor = h.editor!.view.dom;
  editor.focus();
  await act(async () => { fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter', metaKey: true }); });

  expect(onQueueSteer).not.toHaveBeenCalled();
  if (scenario === 'typed draft') {
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0][0]).toBe('Send this draft');
  } else {
    expect(onSend).not.toHaveBeenCalled();
  }
});

it.each(queueShortcuts)('sends the visible recommendation ahead of a queued message on $platform', async shortcut => {
  h.platform = shortcut.platform;
  h.localProviders = [sshNativeCodexProvider([sshModel('gpt-6-astra')])];
  const onQueueSteer = vi.fn().mockResolvedValue(true);
  const onSend = vi.fn().mockResolvedValue(true);
  render(<ChatInput {...queueShortcutProps} onQueueSteer={onQueueSteer} onSend={onSend} />);
  await waitFor(() => expect(h.editor).not.toBeNull());
  vi.spyOn(makerChatStore, 'getPromptRecommendationCompletionStatus').mockReturnValue({
    turnStoppedByUser: false, hasTerminalError: false, sideTask: false,
    hasBackgroundAgentWork: false, hasAutoDrainingQueue: false,
  });
  await act(async () => {
    promptRecommendations.applyRunningSnapshot(new Map([['queue-shortcut', { isRunning: true }]]));
    promptRecommendations.noteTurnEnded('queue-shortcut', 200);
    promptRecommendations.applyRunningSnapshot(new Map());
    promptRecommendations.settleCompletion('queue-shortcut');
    const seq = beginPromptRecommendationPrediction('queue-shortcut', 200)!;
    resolvePromptRecommendationPrediction('queue-shortcut', 200, seq, 'Continue with the recommendation');
  });
  expect(screen.getByText('Continue with the recommendation')).toBeTruthy();
  expect(h.editor!.getText()).toBe('');
  const editor = h.editor!.view.dom;
  editor.focus();
  await act(async () => { fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter', ...shortcut }); });

  expect(onQueueSteer).not.toHaveBeenCalled();
  expect(onSend).toHaveBeenCalledTimes(1);
  expect(onSend.mock.calls[0][0]).toBe('Continue with the recommendation');
  expect(promptRecommendations.getSessionSnapshot('queue-shortcut')).toBeUndefined();
});

function QueueEditHarness({
  onCancel,
  onSubmit = async () => true,
  onStartVoiceConversation,
}: {
  onCancel: () => void;
  onRemove: () => void;
  onSubmit?: NonNullable<ComponentProps<typeof ChatInput>['onQueueEditSubmit']>;
  onStartVoiceConversation?: () => void;
}) {
  const [editingClientId, setEditingClientId] = useState<string | null>(queuedMessage.clientId);

  return (
    <ChatInput
      {...props}
      onSend={() => undefined}
      onStartVoiceConversation={onStartVoiceConversation}
      pendingQueue={[queuedMessage]}
      queueEditingClientId={editingClientId}
      onQueueEditSubmit={onSubmit}
      onQueueEditCancel={() => {
        onCancel();
        setEditingClientId(null);
      }}
    />
  );
}

it('lets a new SSH task with no window report reach main on model selection and retry', async () => {
  const remember = vi.spyOn(providerMemory, 'setProviderModelChoice');
  const draft = vi.spyOn(draftMemory, 'patchVendorPrefs');
  const effortPrefs = vi.spyOn(draftMemory, 'setEffortForModel');
  h.remoteProviders = [sshNativeCodexProvider([sshModel('old'), sshModel('remote-new')])];
  h.setModel.mockRejectedValueOnce(new Error('test host rejected selection')).mockResolvedValue({ deferred: false });
  render(<ChatInput {...props} sessionId="ssh-empty" deviceLinkDeviceId={null} remoteHostId="builder"
    initialModel="old" initialProviderId="openai" initialEffort="low" hideRuntimeControls={false} onSend={vi.fn()} />);
  await waitFor(() => expect(h.selectModel).toBeTypeOf('function'));
  await act(async () => { await h.selectModel!('remote-new'); });
  // Failed optimistic selection restores the previous model through the same IPC.
  expect(h.setModel).toHaveBeenCalledTimes(2);
  expect(h.setModel.mock.calls[0].slice(0, 2)).toEqual(['ssh-empty', 'remote-new']);
  expect(h.setModel.mock.calls[1].slice(0, 2)).toEqual(['ssh-empty', 'old']);
  await act(async () => { await h.selectModel!('remote-new'); });
  expect(h.setModel).toHaveBeenCalledTimes(3);
  expect(h.setModel.mock.calls[2].slice(0, 2)).toEqual(['ssh-empty', 'remote-new']);
  expect(remember).not.toHaveBeenCalled();
  expect(draft).not.toHaveBeenCalled();
  expect(effortPrefs).not.toHaveBeenCalled();
});

// Preserve the parent callbacks when SET_MODEL reports a generic deferred response.
it('refreshes the local picker callbacks while waiting for the committed task patch', async () => {
  h.remoteProviders = [sshNativeCodexProvider([sshModel('old'), sshModel('next')])];
  h.setModel.mockResolvedValueOnce({ deferred: true, superseded: false });
  const onModelDidChange = vi.fn();
  const onEffortDidChange = vi.fn();
  render(<ChatInput {...props} sessionId="deferred-codex" deviceLinkDeviceId={null} remoteHostId="builder"
    runtimeAgentKind="codex" initialModel="old" initialProviderId="openai" initialEffort="low"
    hideRuntimeControls={false} onModelDidChange={onModelDidChange} onEffortDidChange={onEffortDidChange} onSend={vi.fn()} />);
  await act(async () => { await h.selectModel!('next'); });
  expect(h.setModel).toHaveBeenCalledTimes(1);
  expect(onModelDidChange).toHaveBeenCalledExactlyOnceWith('next');
  expect(onEffortDidChange).toHaveBeenCalledOnce();
  expect(screen.getByTestId('model-selector').textContent).toBe('old');
});

it('keeps the next remote picker choice when an earlier task patch arrives before its deferred reply', async () => {
  const reply = Promise.withResolvers<{ deferred: boolean }>();
  const invoke = vi.fn(async (_deviceId: string, channel: string) => {
    if (channel === 'maker:set-model') return reply.promise;
  });
  const testLink = new Proxy(api.deviceLink, {
    get: (link, key) => key === 'invoke' ? invoke : Reflect.get(link, key),
  });
  window.electronAPI = new Proxy(api, { get: (target, key) => key === 'deviceLink' ? testLink : Reflect.get(target, key) });
  const onModelDidChange = vi.fn();
  const controller = (previousModel: string, previousProvider = 'openai') => <ChatInput {...props}
    sessionId="deferred-controller" initialProviderId={previousProvider} initialModel={previousModel} initialEffort="low"
    hideRuntimeControls={false} onModelDidChange={onModelDidChange} onSend={vi.fn()} />;
  const view = render(controller('old'));
  let choice: Promise<void | boolean> | undefined;
  act(() => { choice = Promise.resolve(h.selectModel!('next')); });
  await waitFor(() => expect(invoke.mock.calls.some(([, channel]) => channel === 'maker:set-model')).toBe(true));
  expect(screen.getByTestId('model-selector').textContent).toBe('next');
  // The mirror receives an authoritative patch for the previous selection
  // while capabilities and the current invoke receipt are still outstanding.
  act(() => {
    makerChatStore.mirrorSessionFields('deferred-controller', {
      providerId: 'prior-provider', fastMode: false, agentSwitchIntent: null,
    });
    view.rerender(controller('prior-model', 'prior-provider'));
  });
  expect(screen.getByTestId('model-selector').textContent).toBe('next');
  await act(async () => { reply.resolve({ deferred: true }); await choice; });
  expect(invoke.mock.calls.map(([, channel]) => channel).filter(channel => channel === 'maker:set-model')).toHaveLength(1);
  expect(onModelDidChange).toHaveBeenCalledExactlyOnceWith('next');
  expect(screen.getByTestId('model-selector').textContent).toBe('next');
});

// Unit/jsdom. Use the real local/remote listeners and composer toast, with only the IPC edge supplied.
describe.each(['local', 'device-link'])('deferred credential notices (%s)', transport => {
  it.each([
    ['codex', 'apply-failed', true, 'credentialSwitchKeptSettings'],
    ['codex', 'apply-failed', undefined, 'credentialSwitchFailed'],
    ['codex', 'apply-failed', false, 'credentialSwitchFailed'],
    ['codex', 'apply-failed', 'true', 'credentialSwitchFailed'],
    ['codex', 'rollback-failed', true, 'credentialSwitchFailed'],
    ['pi', 'apply-failed', undefined, 'credentialSwitchFailed'],
  ] as const)('shows %s %s with retained=%s', (runtimeAgentKind, reason, retained, key) => {
    const originalOwner = getDataOwnerGeneration();
    setDataOwnerGeneration('current-owner', 1);
    const error = vi.spyOn(toast, 'error').mockImplementation(() => undefined as never);
    let local!: Parameters<typeof api.maker.onSessionCredentialSwitchFailed>[0];
    type RemoteListener = Parameters<typeof api.deviceLink.onRemotePush>[0];
    const remoteListeners = new Set<RemoteListener>();
    const remote: RemoteListener = (...args) => { for (const listener of remoteListeners) listener(...args); };
    const testMaker = new Proxy(api.maker, {
      get: (maker, name) => name === 'onSessionCredentialSwitchFailed'
        ? (callback: typeof local) => { local = callback; return noOp; }
        : Reflect.get(maker, name),
    });
    const testLink = new Proxy(api.deviceLink, {
      get: (link, name) => name === 'onRemotePush'
        ? (callback: RemoteListener) => {
          remoteListeners.add(callback);
          return () => { remoteListeners.delete(callback); };
        }
        : Reflect.get(link, name),
    });
    window.electronAPI = new Proxy(api, {
      get: (target, name) => name === 'maker' ? testMaker : name === 'deviceLink' ? testLink : Reflect.get(target, name),
    });
    render(<ChatInput {...props} sessionId="credential-toast" deviceLinkDeviceId={transport === 'local' ? null : 'test-host'}
      runtimeAgentKind={runtimeAgentKind} onSend={vi.fn()} />);
    const stamp = { dataOwnerId: 'current-owner', ownerGeneration: 1 };
    const payload = { sessionId: 'credential-toast', reason, ...(retained === undefined ? {} : { previousSettingsRetained: retained }) };
    const push = { deviceId: 'test-host', channel: 'maker:session-credential-switch-failed', payload };
    const localPayload = payload as Parameters<typeof local>[0];
    try {
      act(() => {
        local({ ...localPayload, sessionId: 'other-task' });
        remote({ ...push, deviceId: 'other-device' }, stamp);
        remote({ ...push, payload: { ...payload, sessionId: 'other-task' } }, stamp);
        remote(push, { ...stamp, ownerGeneration: 0 });
      });
      expect(error).not.toHaveBeenCalled();
      act(() => {
        // Same event on the other transport must not duplicate the active subscription.
        local(localPayload);
        remote(push, stamp);
      });
      expect(error).toHaveBeenCalledExactlyOnceWith('newChat.chatInput.' + key, { duration: 6000 });
    } finally {
      setDataOwnerGeneration(originalOwner.dataOwnerId, originalOwner.generation);
    }
  });
});

// Unit/jsdom. An existing owner-published intent remains visible in the picker.
// The real dispatch uses the effective profile until the host projects the commit.
it.each([null, 'test-host'])('displays a deferred choice while sending the committed profile (%s)', async (deviceLinkDeviceId) => {
  const old = { agentKind: 'codex' as const, model: 'old', providerId: 'openai', effort: 'low' as const, fastMode: false };
  const next = { ...old, model: 'next', providerId: 'next-provider', effort: 'high' as const, fastMode: true };
  h.localProviders = [
    sshNativeCodexProvider([sshModel(old.model)]),
    { ...sshNativeCodexProvider([sshModel(next.model)]), id: next.providerId },
  ];
  const sessionId = 'credential-picker-' + deviceLinkDeviceId;
  const onSend = vi.fn().mockResolvedValue(true);
  const chat = (route: typeof old | typeof next) => <ChatInput {...props} sessionId={sessionId} deviceLinkDeviceId={deviceLinkDeviceId}
    isStreaming={route === old} runtimeAgentKind="codex" runtimeEffective={route} initialModel={route.model}
    initialProviderId={route.providerId} initialEffort={route.effort} hideRuntimeControls={false} onSend={onSend} />;
  const view = render(chat(old));
  try {
    await act(async () => { makerChatStore.mirrorSessionFields(sessionId, {
      agentKind: 'codex', providerId: old.providerId, fastMode: old.fastMode,
      agentSwitchIntent: { targetAgentKind: 'codex', model: next.model, providerId: next.providerId, effort: next.effort, fastMode: next.fastMode },
    }); });
    view.rerender(chat(old));
    expect(screen.getByTestId('model-selector').textContent).toBe(next.model);
    const send = async (text: string, button: 'queue' | 'send') => {
      await act(async () => { h.editor!.commands.setContent('<p>' + text + '</p>'); });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.' + button })); });
    };
    await send('while pending', 'queue');
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0].slice(0, 3)).toEqual(['while pending', old.model, old.effort]);
    expect(onSend.mock.calls[0][6]).toMatchObject({ providerId: old.providerId });
    expect(buildCreateOptsForCurrentSession(sessionId, old.model, old.effort, 'default', '/tmp'))
      .toMatchObject({ model: old.model, effort: old.effort, providerId: old.providerId, fastMode: old.fastMode });
    await act(async () => { makerChatStore.mirrorSessionFields(sessionId, {
      agentKind: 'codex', providerId: next.providerId, fastMode: next.fastMode, runtimeEffective: next, agentSwitchIntent: null,
    }); });
    view.rerender(chat(next));
    await send('after commit', 'send');
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    expect(onSend.mock.calls[1].slice(0, 3)).toEqual(['after commit', next.model, next.effort]);
    expect(onSend.mock.calls[1][6]).toMatchObject({ providerId: next.providerId });
    expect(buildCreateOptsForCurrentSession(sessionId, next.model, next.effort, 'default', '/tmp'))
      .toMatchObject({ model: next.model, effort: next.effort, providerId: next.providerId, fastMode: next.fastMode });
  } finally {
    makerChatStore.clearAgentSwitchIntent(sessionId);
  }
});

it('renders an SSH task’s existing same-engine intent without querying for a new one', async () => {
  const sessionId = 'ssh-credential-preview';
  h.remoteProviders = [sshNativeCodexProvider([sshModel('old'), sshModel('next')])];
  makerChatStore.mirrorSessionFields(sessionId, {
    agentKind: 'codex', agentSwitchIntent: { targetAgentKind: 'codex', model: 'next', providerId: 'openai' },
  });
  try {
    render(<ChatInput {...props} sessionId={sessionId} deviceLinkDeviceId={null} remoteHostId="builder"
      runtimeAgentKind="codex" initialModel="old" initialProviderId="openai" hideRuntimeControls={false} onSend={vi.fn()} />);
    expect(screen.getByTestId('model-selector').textContent).toBe('next');
    expect(h.setModel).not.toHaveBeenCalled();
  } finally {
    makerChatStore.clearAgentSwitchIntent(sessionId);
  }
});

it('sends a remote-only Codex model when the controller has no connected providers', async () => {
  h.remoteProviders = [sshNativeCodexProvider([sshModel('remote-only')])];
  const onSend = vi.fn().mockResolvedValue(true);
  const view = render(<ChatInput {...props} sessionId="ssh-send" deviceLinkDeviceId={null} remoteHostId="builder"
    initialModel="remote-only" initialProviderId="openai" initialEffort="low" placeholder="Message" onSend={onSend} />);
  // Unit, Windows real-device regression: the composer was a nameless Group,
  // so UIA could not write it. Use the real editable's accessible role/name in
  // this existing send test; native ValuePattern is verified on the device.
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toBeTruthy());
  await act(async () => { h.editor!.commands.setContent('<p>Hello remote</p>'); });
  const send = screen.getByRole('button', { name: 'newChat.sendButton.send' }) as HTMLButtonElement;
  expect(send.disabled).toBe(false);
  await act(async () => { fireEvent.click(send); });
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  expect(onSend.mock.calls[0][1]).toBe('remote-only');
  expect(onSend.mock.calls[0][6]).toEqual(expect.objectContaining({ providerId: 'openai' }));
});

// #10084, unit through real ChatInput: a new task routed by a model group or plugin picks its own
// model at send time, so the draft model having no connected source must not grey out Send or
// stop Enter. Without a router the same draft stays blocked. The send callback rechecks the kept model.
it.each([
  ['model group', true, { modelGroups: { config: { routes: [] }, active: { type: 'route', id: 'r1' }, onSelect: noOp, onManage: noOp } }],
  ['plugin model', true, { pluginModels: { models: [], active: { pluginId: 'router', pluginName: 'Router', id: 'auto', name: 'Auto' }, onSelect: noOp } }],
  ['no router', false, {}],
] as const)('new task with %s and a draft model without a connected source can send: %s', async (_name, sends, router) => {
  const onSend = vi.fn().mockResolvedValue(true);
  const view = render(<ChatInput {...props} sessionId={undefined} deviceLinkDeviceId={null}
    initialModel="draft-only" initialEffort="low" onSend={onSend}
    {...(router as Partial<ComponentProps<typeof ChatInput>>)} />);
  await waitFor(() => expect(view.container.querySelector('[contenteditable]')).not.toBeNull());
  await act(async () => { h.editor!.commands.setContent('<p>Route me</p>'); });
  expect((screen.getByRole('button', { name: 'newChat.sendButton.send' }) as HTMLButtonElement).disabled).toBe(!sends);
  await act(async () => {
    fireEvent.keyDown(view.container.querySelector('[contenteditable]')!, { key: 'Enter', code: 'Enter' });
  });
  if (!sends) return expect(onSend).not.toHaveBeenCalled();
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  expect(h.confirm).not.toHaveBeenCalled();
});

// 回归：投影 effort 为 null（目录误判/不可调档）时选择器回落会话已持久化档位，
// 不能兜底成字面量 'low'；投影有值时仍优先投影值。
it.each([
  ['null projection with the persisted session effort instead of a literal low', null, 'high', 'high'],
  ['the projected effort wins over the initial prop when present', 'medium', 'high', 'medium'],
] as const)('renders %s', async (_name, projectedEffort, initialEffort, expected) => {
  h.remoteProviders = [sshNativeCodexProvider([sshModel('remote-only')])];
  render(<ChatInput {...props} hideRuntimeControls={false} sessionId="ssh-effort-fallback" deviceLinkDeviceId={null} remoteHostId="builder"
    initialModel="remote-only" initialProviderId="openai" initialEffort={initialEffort}
    runtimeEffective={{ agentKind: 'codex', model: 'remote-only', providerId: 'openai', effort: projectedEffort, fastMode: false }}
    onSend={vi.fn()} />);
  await waitFor(() => expect(h.selectEffort).toBe(expected));
});

it.each([
  ['button', 'openai'], ['Enter', 'openai'], ['button', null], ['Enter', null],
] as const)('sends a hidden existing SSH model through %s with provider %s', async (entry, providerId) => {
  h.remoteProviders = [sshNativeCodexProvider([sshModel('remote-new')])];
  const onSend = vi.fn().mockResolvedValue(true);
  const view = render(<ChatInput {...props} sessionId="ssh-hidden" deviceLinkDeviceId={null} remoteHostId="builder"
    initialModel="remote-old" initialProviderId={providerId} initialEffort="low" onSend={onSend} />);
  await waitFor(() => expect(view.container.querySelector('[contenteditable]')).not.toBeNull());
  await act(async () => { h.editor!.commands.setContent('<p>Continue old task</p>'); });
  const send = screen.getByRole('button', { name: 'newChat.sendButton.send' }) as HTMLButtonElement;
  expect(send.disabled).toBe(false);
  await act(async () => {
    if (entry === 'button') fireEvent.click(send);
    else fireEvent.keyDown(view.container.querySelector('[contenteditable]')!, { key: 'Enter', code: 'Enter' });
  });
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  expect(onSend.mock.calls[0][1]).toBe('remote-old');
  expect(onSend.mock.calls[0][6]).toEqual(expect.objectContaining({ providerId }));
  expect(h.confirm).not.toHaveBeenCalled();
});

it.each(['loading', 'error'] as const)('keeps SSH catalog %s blocked for an existing hidden model', async (status) => {
  h.remoteStatus = status;
  const onSend = vi.fn();
  const view = render(<ChatInput {...props} sessionId="ssh-hidden" deviceLinkDeviceId={null} remoteHostId="builder"
    initialModel="remote-old" initialProviderId="openai" initialEffort="low" onSend={onSend} />);
  await waitFor(() => expect(view.container.querySelector('[contenteditable]')).not.toBeNull());
  await act(async () => { h.editor!.commands.setContent('<p>Continue old task</p>'); });
  expect((screen.getByRole('button', { name: 'newChat.sendButton.send' }) as HTMLButtonElement).disabled).toBe(true);
  await act(async () => {
    fireEvent.keyDown(view.container.querySelector('[contenteditable]')!, { key: 'Enter', code: 'Enter' });
  });
  expect(onSend).not.toHaveBeenCalled();
});

it.each(['draft', 'other-provider'] as const)('does not exempt a hidden SSH model for %s', async (kind) => {
  h.remoteProviders = [sshNativeCodexProvider([sshModel('remote-new')])];
  const onSend = vi.fn();
  const view = render(<ChatInput {...props} sessionId={kind === 'draft' ? undefined : 'ssh-hidden'}
    deviceLinkDeviceId={null} remoteHostId="builder" initialModel="remote-old"
    initialProviderId={kind === 'draft' ? 'openai' : 'custom'} initialEffort="low" onSend={onSend} />);
  await waitFor(() => expect(view.container.querySelector('[contenteditable]')).not.toBeNull());
  await act(async () => { h.editor!.commands.setContent('<p>New route</p>'); });
  expect((screen.getByRole('button', { name: 'newChat.sendButton.send' }) as HTMLButtonElement).disabled).toBe(true);
  await act(async () => {
    fireEvent.keyDown(view.container.querySelector('[contenteditable]')!, { key: 'Enter', code: 'Enter' });
  });
  expect(onSend).not.toHaveBeenCalled();
});

// #8413: main rejects any non-native SSH Codex source with LAZY_CREATE_FAILED, even
// when the host lists the same model id as a controller gateway does.
it.each([
  ['xd', false], ['openai', true],
] as const)('SSH Codex draft with source %s can send: %s', async (providerId, sends) => {
  h.remoteProviders = [sshNativeCodexProvider([sshModel('shared')])];
  const onSend = vi.fn().mockResolvedValue(true);
  const view = render(<ChatInput {...props} sessionId={undefined} deviceLinkDeviceId={null} remoteHostId="builder"
    initialModel="shared" initialProviderId={providerId} initialEffort="low" onSend={onSend} />);
  await waitFor(() => expect(view.container.querySelector('[contenteditable]')).not.toBeNull());
  await act(async () => { h.editor!.commands.setContent('<p>Start remote work</p>'); });
  const send = screen.getByRole('button', { name: 'newChat.sendButton.send' }) as HTMLButtonElement;
  expect(send.disabled).toBe(!sends);
  await act(async () => {
    fireEvent.keyDown(view.container.querySelector('[contenteditable]')!, { key: 'Enter', code: 'Enter' });
  });
  if (!sends) return expect(onSend).not.toHaveBeenCalled();
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  expect(onSend.mock.calls[0][6]).toEqual(expect.objectContaining({ providerId: 'openai' }));
});

// Reading the host Codex catalog installs Codex there first, so a Claude Code / Pi draft
// must not trigger it until the picker asks; once read it stays for engine switches.
it('reads the SSH Codex catalog only after the picker asks when another engine is current', async () => {
  h.remoteProviders = [sshNativeCodexProvider([sshModel('remote-codex')])];
  const view = render(<ChatInput {...props} sessionId={undefined} runtimeAgentKind="claude-code" vendorKey="cc"
    deviceLinkDeviceId={null} remoteHostId="builder" hideRuntimeControls={false}
    initialModel="claude-opus-5" initialEffort="low" onSend={vi.fn()} />);
  await waitFor(() => expect(h.sshCodex?.status).toBe('idle'));
  expect(h.sshCatalogHosts.every((host) => host === null)).toBe(true);
  await act(async () => { h.sshCodex!.refresh(); });
  await waitFor(() => expect(h.sshCodex?.status).toBe('ready'));
  expect(h.sshCatalogHosts.at(-1)).toBe('builder');
  await act(async () => {
    view.rerender(<ChatInput {...props} sessionId={undefined} runtimeAgentKind="pi" vendorKey="pi"
      deviceLinkDeviceId={null} remoteHostId="builder" hideRuntimeControls={false}
      initialModel="deepseek-v4" initialEffort="low" onSend={vi.fn()} />);
  });
  expect(h.sshCodex?.status).toBe('ready');
});

// #8413 review regression, unit: the picker used to retry only the composer's
// independent catalog, leaving the parent draft unable to resolve the selected model.
it('shares picker retry with the draft selection and sends the recovered host model', async () => {
  h.remoteStatus = 'error'; // An independent composer read must not participate.
  const onSend = vi.fn().mockResolvedValue(true);
  const remote = [sshNativeCodexProvider([sshModel('recovered-model')])];
  function Draft() {
    const [ready, setReady] = useState(false);
    const catalog = ready ? remote : [];
    const { selection } = useSshCodexDraftSelection('builder', catalog);
    return <ChatInput {...props} sessionId={undefined} deviceLinkDeviceId={null} remoteHostId="builder"
      hideRuntimeControls={false} initialModel={selection?.model ?? ''}
      initialProviderId="openai" initialEffort={selection?.effort ?? null} onSend={onSend}
      sshCodexCatalogOverride={{ providers: catalog, status: ready ? 'ready' : 'error', refresh: () => setReady(true) }} />;
  }
  const view = render(<Draft />);
  await waitFor(() => expect(h.sshCodex?.status).toBe('error'));
  await act(async () => { h.editor!.commands.setContent('<p>Retry remote work</p>'); });
  expect((screen.getByRole('button', { name: 'newChat.sendButton.send' }) as HTMLButtonElement).disabled).toBe(true);
  await act(async () => { h.sshCodex!.refresh(); });
  await waitFor(() => expect(h.sshCodex?.status).toBe('ready'));
  expect(h.sshCatalogHosts.every((host) => host === null)).toBe(true);
  await act(async () => {
    fireEvent.keyDown(view.container.querySelector('[contenteditable]')!, { key: 'Enter', code: 'Enter' });
  });
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  expect(onSend.mock.calls[0][1]).toBe('recovered-model');
  expect(onSend.mock.calls[0][6]).toEqual(expect.objectContaining({ providerId: 'openai' }));
});

it.each(['button', 'Enter', 'voice'] as const)(
  'blocks %s while metadata is absent, retains input, and sends Astra when metadata arrives', async (entry) => {
    const onSend = vi.fn().mockResolvedValue(true);
    const view = render(<ChatInput {...props} onSend={onSend} />);
    await waitFor(() => expect(view.container.querySelector('[contenteditable]')).not.toBeNull());
    await act(async () => { h.editor!.commands.setContent('<p>Continue the task</p>'); });
    const editor = view.container.querySelector('[contenteditable]') as HTMLElement;
    const send = () => screen.getByRole('button', { name: 'newChat.sendButton.send' }) as HTMLButtonElement;
    if (entry === 'voice') {
      h.listening = true;
      view.rerender(<ChatInput {...props} onSend={onSend} />);
    }
    const trigger = async () => {
      await act(async () => {
        if (entry === 'button') fireEvent.click(send());
        else fireEvent.keyDown(editor, { key: 'Enter', code: 'Enter' });
      });
    };
    expect(screen.getByTestId('permission-selector')).toBeTruthy();
    expect(screen.queryByTestId('model-selector')).toBeNull();
    expect(send().disabled).toBe(true);
    await trigger();
    expect(onSend).not.toHaveBeenCalled();
    expect(h.editor!.getText()).toBe('Continue the task');
    view.rerender(<ChatInput {...props} onSend={onSend}
      initialModel="gpt-6-astra" initialProviderId="openai" initialEffort="medium" />);
    await waitFor(() => expect(send().disabled).toBe(false));
    await trigger();
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    if (entry === 'voice') expect(h.stop).toHaveBeenCalled();
    expect(onSend.mock.calls[0][0]).toBe('Continue the task');
    expect(onSend.mock.calls[0][1]).toBe('gpt-6-astra');
    expect(onSend.mock.calls[0][2]).toBe('medium');
    expect(onSend.mock.calls[0][6]).toEqual(expect.objectContaining({ providerId: 'openai' }));
  },
);

// PR #7300: manual-send coverage missed automatic actions consuming a request
// while metadata/Send is disabled. Unit through real ChatInput: one screenshot,
// one blocked request, then enable Send; retain it and dispatch exactly once.
it.each(['metadata', 'disabled'] as const)('retains screenshot submission until %s is ready', async gate => {
  const key = `screenshot-wait-${gate}`;
  const onSend = vi.fn().mockResolvedValue(true);
  const inputProps = { ...props, sessionId: key, draftKey: key, onSend,
    attachmentState: { ...attachments, hasAttachments: true, attachments: [{
      id: 'shot', name: 'shot.png', path: 'clipboard://shot', ext: '.png',
      size: 16, category: 'image' as const, url: 'image:shot', mimeType: 'image/png',
    }] },
  };
  const loaded = { initialModel: 'gpt-6-astra', initialProviderId: 'openai', initialEffort: 'medium' as const };
  const view = render(<ChatInput {...inputProps} {...(gate === 'disabled' ? loaded : {})} disabled={gate === 'disabled'} />);
  await waitFor(() => expect(h.editor).not.toBeNull());
  await act(async () => { h.editor!.commands.setContent('<p>Explain screenshot</p>'); });
  vi.useFakeTimers();
  try {
    await act(async () => {
      requestComposerSubmit({ storageKey: key, attachmentUrl: 'image:shot' });
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(onSend).not.toHaveBeenCalled();
    expect(peekComposerSubmitRequest(key)).not.toBeNull();
    view.rerender(<ChatInput {...inputProps} {...loaded} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0][0]).toBe('Explain screenshot');
    expect(peekComposerSubmitRequest(key)).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(onSend).toHaveBeenCalledTimes(1);
  } finally {
    view.unmount();
    takeComposerSubmitRequest(key);
    clearDraft(key);
    vi.useRealTimers();
  }
});

it('hides a missing existing model, recovers from the effective runtime, and preserves new-draft defaults', async () => {
  const onSend = vi.fn();
  const view = render(<ChatInput {...props} hideRuntimeControls={false} onSend={onSend} />);
  expect(screen.queryByTestId('model-selector')).toBeNull();
  view.rerender(<ChatInput {...props} hideRuntimeControls={false} onSend={onSend}
    runtimeEffective={{ agentKind: 'codex', model: 'gpt-6-astra', providerId: 'openai', effort: 'medium', fastMode: false }} />);
  expect(screen.getByTestId('model-selector').textContent).toBe('gpt-6-astra');
  view.rerender(<ChatInput {...props} hideRuntimeControls={false} onSend={onSend} />);
  expect(screen.queryByTestId('model-selector')).toBeNull();
  expect((screen.getByRole('button', { name: 'newChat.sendButton.send' }) as HTMLButtonElement).disabled).toBe(true);
  view.rerender(<ChatInput {...props} sessionId={undefined} hideRuntimeControls={false} onSend={onSend} />);
  expect(screen.getByTestId('model-selector').textContent).toBe('claude-fable-5-1');
  await act(async () => {});
  expect(onSend).not.toHaveBeenCalled();
});

it('keeps the queue out of the composer and exits editing from its cancel button', async () => {
  const onCancel = vi.fn();
  const onRemove = vi.fn();
  render(<QueueEditHarness onCancel={onCancel} onRemove={onRemove} />);

  const cancel = await screen.findByRole('button', {
    name: 'newChat.pendingQueue.editCancelAria',
  });
  expect(screen.queryByRole('listitem')).toBeNull();
  expect(
    screen.queryByRole('button', { name: 'newChat.pendingQueue.removeAria' }),
  ).toBeNull();

  fireEvent.click(cancel);

  await waitFor(() => {
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByRole('button', { name: 'newChat.pendingQueue.editCancelAria' }),
    ).toBeNull();
  });
  expect(screen.queryByRole('listitem')).toBeNull();
  expect(onRemove).not.toHaveBeenCalled();
});

it('blocks queue edit saves while voice capture is active', async () => {
  h.listening = true;
  const onSubmit = vi.fn().mockResolvedValue(true);
  render(<QueueEditHarness onCancel={vi.fn()} onRemove={vi.fn()} onSubmit={onSubmit} />);

  const save = (await screen.findByRole('button', {
    name: 'newChat.pendingQueue.editSaveAria',
  })) as HTMLButtonElement;
  expect(save.disabled).toBe(true);

  fireEvent.click(save);
  expect(onSubmit).not.toHaveBeenCalled();
});

// The slot survives missing metadata; only the model control is withheld.
it.each([320, 480, 800])('preserves the model slot across hydration (width=%s)', async (width) => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(width);
  const narrowToolbar = width < 600;
  const onSend = vi.fn();
  const inputProps = { ...props, hideRuntimeControls: false, narrowToolbar, onSend };
  const view = render(<ChatInput {...inputProps} />);
  const slot = view.container.querySelector('[data-session-model-slot]') as HTMLElement;
  expect(slot).not.toBeNull();
  const sendButton = screen.getByRole('button', { name: 'newChat.sendButton.send' });
  expect(slot.textContent).toBe('');
  expect(slot.querySelector('button, [tabindex]')).toBeNull();
  expect(screen.queryByTestId('model-selector')).toBeNull();
  view.rerender(<ChatInput {...inputProps} initialModel="gpt-6-astra" />);
  expect(view.container.querySelector('[data-session-model-slot]')).toBe(slot);
  expect(screen.getByRole('button', { name: 'newChat.sendButton.send' })).toBe(sendButton);
  expect(slot.contains(screen.getByTestId('model-selector'))).toBe(true);
  view.rerender(<ChatInput {...inputProps} />);
  expect(view.container.querySelector('[data-session-model-slot]')).toBe(slot);
  expect(screen.getByRole('button', { name: 'newChat.sendButton.send' })).toBe(sendButton);
  expect(slot.textContent).toBe('');
  view.rerender(<ChatInput {...inputProps} hideRuntimeControls />);
  expect(view.container.querySelector('[data-session-model-slot]')).toBeNull();
  expect(screen.getByTestId('permission-selector')).toBeTruthy();
  await act(async () => {});
  expect(onSend).not.toHaveBeenCalled();
});

// Real editor/send regression: companion mode replaces the idle action, not the
// dispatch pipeline. The previous three-button behavior did not exercise these transitions.
function companionProps() {
  h.localProviders = [sshNativeCodexProvider([sshModel('fixture-chat')])];
  return { ...props, deviceLinkDeviceId: null, initialModel: 'fixture-chat', initialProviderId: 'openai' };
}

// Unit regression for the 2026-10-29 coexistence rule: an empty companion
// editor with a ready recommendation must still offer a call. Existing tests
// cover drafts and recommendations separately, not this combined state.
it.each(['click', 'Tab', 'Enter'] as const)('keeps a recommendation alongside the call action and accepts it with %s', async (accept) => {
  const onSend = vi.fn().mockResolvedValue(true);
  const onStartVoiceConversation = vi.fn();
  const inputProps = { ...companionProps(), sessionId: 'queue-shortcut', onSend, onStartVoiceConversation };
  const view = render(<ChatInput {...inputProps} />);
  await act(async () => { h.editor!.commands.clearContent(); });
  // jsdom has no Range geometry; real selection scrolling is covered by the Electron fixture.
  h.editor!.view.setProps({ handleScrollToSelection: () => true });
  vi.spyOn(makerChatStore, 'getPromptRecommendationCompletionStatus').mockReturnValue({
    turnStoppedByUser: false, hasTerminalError: false, sideTask: false,
    hasBackgroundAgentWork: false, hasAutoDrainingQueue: false,
  });
  const prompt = 'Continue with the recommendation';
  await act(async () => {
    promptRecommendations.applyRunningSnapshot(new Map([['queue-shortcut', { isRunning: true }]]));
    promptRecommendations.noteTurnEnded('queue-shortcut', 200);
    promptRecommendations.applyRunningSnapshot(new Map());
    promptRecommendations.settleCompletion('queue-shortcut');
    const seq = beginPromptRecommendationPrediction('queue-shortcut', 200)!;
    resolvePromptRecommendationPrediction('queue-shortcut', 200, seq, prompt);
  });
  expect(screen.getByText(prompt)).toBeTruthy();
  const call = screen.getByRole('button', { name: 'bots.voiceMode.startConversation' });
  fireEvent.click(call);
  expect(onStartVoiceConversation).toHaveBeenCalledOnce();
  expect(onSend).not.toHaveBeenCalled();
  expect(h.editor!.getText()).toBe('');

  view.rerender(<ChatInput {...inputProps} voiceConversationActive />);
  // Voice calls keep the composer unlocked, so prompt recommendations remain visible and usable.
  expect(screen.getByText(prompt)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'bots.voiceMode.startConversation' })).toBeNull();
  view.rerender(<ChatInput {...inputProps} />);
  expect(screen.getByText(prompt)).toBeTruthy();
  await act(async () => {
    if (accept === 'click') {
      fireEvent.click(screen.getByRole('button', { name: `newChat.chatInput.recommendationShortcut: ${prompt}` }));
    } else {
      h.editor!.view.dom.focus();
      fireEvent.keyDown(h.editor!.view.dom, { key: accept, code: accept });
    }
  });
  if (accept !== 'Enter') {
    expect(h.editor!.getText()).toBe(prompt);
    expect(screen.queryByRole('button', { name: 'bots.voiceMode.startConversation' })).toBeNull();
    expect(onSend).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.send' })); });
  }
  expect(onSend).toHaveBeenCalledOnce();
  expect(onSend.mock.calls[0][0]).toBe(prompt);
  expect(onStartVoiceConversation).toHaveBeenCalledOnce();
  expect(screen.getByRole('button', { name: 'bots.voiceMode.startConversation' })).toBeTruthy();
});

it('switches one companion action between call and send, retaining focus and dispatching the draft once', async () => {
  const onSend = vi.fn().mockResolvedValue(true);
  const onStartVoiceConversation = vi.fn();
  const inputProps = { ...companionProps(), onSend, onStartVoiceConversation };
  const view = render(<ChatInput {...inputProps} />);
  await act(async () => { h.editor?.commands.clearContent(); });
  const call = screen.getByRole('button', { name: 'bots.voiceMode.startConversation' }) as HTMLButtonElement;
  const dictation = screen.getByRole('button', { name: 'newChat.chatInput.voiceInput.start' });
  expect(dictation.compareDocumentPosition(call) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'newChat.sendButton.send' })).toBeNull();
  expect(call.disabled).toBe(false);
  fireEvent.click(call);
  expect(onStartVoiceConversation).toHaveBeenCalledOnce();
  expect(onSend).not.toHaveBeenCalled();
  await act(async () => { h.editor?.commands.setContent('<p>   </p>'); });
  expect(screen.getByRole('button', { name: 'bots.voiceMode.startConversation' })).toBe(call);
  act(() => { call.focus(); });
  await act(async () => { h.editor?.commands.setContent('<p>Keep this draft</p>'); });
  const send = screen.getByRole('button', { name: 'newChat.sendButton.send' });
  expect(send).toBe(call);
  expect(document.activeElement).toBe(send);
  expect(screen.queryByRole('button', { name: 'bots.voiceMode.startConversation' })).toBeNull();
  view.rerender(<ChatInput {...inputProps} disabled />);
  expect(screen.getByRole('button', { name: 'newChat.sendButton.send' })).toBe(call);
  expect(call.disabled).toBe(true);

  view.rerender(<ChatInput {...inputProps} voiceConversationDisabled />);
  // Voice availability cannot disable a valid text send.
  expect(call.disabled).toBe(false);
  view.rerender(<ChatInput {...inputProps} voiceConversationActive />);
  // Active voice calls leave the composer fully editable so the user can type and send normally.
  expect(h.editor?.isEditable).toBe(true);
  expect((send as HTMLButtonElement).disabled).toBe(false);
  await act(async () => { fireEvent.click(send); });
  await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
  expect(onSend.mock.calls[0][0]).toBe('Keep this draft');
  // Once sent (empty composer during an active call), keep the disabled Send slot instead of a duplicate Start Call icon.
  expect(screen.queryByRole('button', { name: 'bots.voiceMode.startConversation' })).toBeNull();
  expect((screen.getByRole('button', { name: 'newChat.sendButton.send' }) as HTMLButtonElement).disabled).toBe(true);

  // Ending the voice call while not editing restores the Start Call slot and focuses it.
  view.rerender(<ChatInput {...inputProps} voiceConversationActive={false} />);
  expect(h.editor?.isEditable).toBe(true);
  expect(screen.getByRole('button', { name: 'bots.voiceMode.startConversation' })).toBe(call);
  expect(document.activeElement).toBe(call);
  expect(fireEvent.keyDown(call, { key: 'Enter', repeat: true })).toBe(false);
  expect(onStartVoiceConversation).toHaveBeenCalledOnce();
  view.rerender(<ChatInput {...inputProps} voiceConversationDisabled />);
  expect(call.disabled).toBe(true);

  view.rerender(<ChatInput {...props} onSend={onSend} />);
  expect(screen.queryByRole('button', { name: 'bots.voiceMode.startConversation' })).toBeNull();
  expect(screen.getByRole('button', { name: 'newChat.sendButton.send' })).toBeTruthy();
  await act(async () => {});
});

it('keeps typing, sending, dictation, stop task, model/effort and permission controls interactive during a voice call', async () => {
  const onSend = vi.fn().mockResolvedValue(true);
  const onStop = vi.fn();
  const onStartVoiceConversation = vi.fn();
  const onPermissionModeDidChange = vi.fn();
  const inputProps = {
    ...companionProps(),
    hideRuntimeControls: false,
    initialEffort: 'medium' as const,
    initialPermissionMode: 'default' as const,
    onSend,
    onStop,
    onStartVoiceConversation,
    onPermissionModeDidChange,
  };
  const view = render(<ChatInput {...inputProps} voiceConversationActive isStreaming />);
  await waitFor(() => expect(h.editor).not.toBeNull());

  // Text editing and dictation stay unlocked so the user can type or send normally during a voice call.
  expect(h.editor?.isEditable).toBe(true);
  const dictation = screen.getByRole('button', { name: 'newChat.chatInput.voiceInput.start' }) as HTMLButtonElement;
  expect(dictation.disabled).toBe(false);

  // Model / effort and permission selectors remain interactive for the next turn.
  const modelSelector = screen.getByTestId('model-selector') as HTMLButtonElement;
  const permissionSelector = screen.getByTestId('permission-selector') as HTMLButtonElement;
  expect(modelSelector.disabled).toBe(false);
  expect(permissionSelector.disabled).toBe(false);
  await act(async () => { await h.selectPermissionMode?.('acceptEdits'); });
  expect(onPermissionModeDidChange).toHaveBeenCalledWith('acceptEdits');

  // When empty and streaming, Stop stays in the primary slot.
  const stopButtons = screen.getAllByRole('button', { name: 'newChat.sendButton.stop' }) as HTMLButtonElement[];
  expect(stopButtons).toHaveLength(1);
  expect(stopButtons[0]!.disabled).toBe(false);
  fireEvent.click(stopButtons[0]!);
  expect(onStop).toHaveBeenCalledTimes(1);

  // Typing a draft while streaming switches the primary slot to Send/Queue and moves Stop to the secondary slot.
  await act(async () => { h.editor?.commands.setContent('<p>Typed during voice call</p>'); });
  const stopWithDraft = screen.getAllByRole('button', { name: 'newChat.sendButton.stop' }) as HTMLButtonElement[];
  expect(stopWithDraft).toHaveLength(1);
  const sendWithDraft = screen.getByRole('button', { name: /newChat\.sendButton\.(send|queue|steer)/ }) as HTMLButtonElement;
  expect(sendWithDraft.disabled).toBe(false);
  await act(async () => { fireEvent.click(sendWithDraft); });
  await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
  expect(onSend.mock.calls[0][0]).toBe('Typed during voice call');

  // Explicit read-only / disabled prop still locks editor, model and permission selectors.
  view.rerender(<ChatInput {...inputProps} voiceConversationActive disabled />);
  expect(h.editor?.isEditable).toBe(false);
  expect((screen.getByTestId('model-selector') as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByTestId('permission-selector') as HTMLButtonElement).disabled).toBe(true);
});

it.each(['pointer', 'Space'] as const)('does not activate a changed companion action after a %s press', async (input) => {
  const onStartVoiceConversation = vi.fn();
  const onSend = vi.fn();
  render(<ChatInput {...companionProps()} onSend={onSend} onStartVoiceConversation={onStartVoiceConversation} />);
  await act(async () => { h.editor?.commands.clearContent(); });
  const action = screen.getByRole('button', { name: 'bots.voiceMode.startConversation' });
  const press = () => input === 'pointer'
    ? fireEvent.pointerDown(action)
    : fireEvent.keyDown(action, { key: ' ' });
  press();
  await act(async () => { h.editor?.commands.setContent('<p>Arrived during press</p>'); });
  fireEvent.click(action);
  expect(onSend).not.toHaveBeenCalled();
  press();
  await act(async () => { h.editor?.commands.clearContent(); });
  fireEvent.click(action);
  expect(onStartVoiceConversation).not.toHaveBeenCalled();
  // A fresh activation of the currently displayed action still works.
  fireEvent.click(action);
  expect(onStartVoiceConversation).toHaveBeenCalledOnce();
});

it('keeps attachment-only sends and the running stop/queue actions available for companions', async () => {
  const onStop = vi.fn();
  const inputProps = { ...companionProps(), onSend: vi.fn(), onStop, onStartVoiceConversation: vi.fn() };
  const view = render(<ChatInput {...inputProps} />);
  await act(async () => { h.editor?.commands.clearContent(); });
  const call = screen.getByRole('button', { name: 'bots.voiceMode.startConversation' });
  const attached = { ...attachments, hasAttachments: true, attachments: [{
    id: 'voice-switch-file', name: 'notes.txt', path: '/fixture/notes.txt', ext: '.txt',
    size: 12, category: 'text' as const, mimeType: 'text/plain',
  }] };
  view.rerender(<ChatInput {...inputProps} attachmentState={attached} />);
  expect(screen.getByRole('button', { name: 'newChat.sendButton.send' })).toBe(call);
  view.rerender(<ChatInput {...inputProps} />);
  expect(screen.getByRole('button', { name: 'bots.voiceMode.startConversation' })).toBe(call);
  view.rerender(<ChatInput {...inputProps} isStreaming />);
  expect(screen.queryByRole('button', { name: 'bots.voiceMode.startConversation' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.stop' }));
  expect(onStop).toHaveBeenCalledOnce();
  await act(async () => { h.editor?.commands.setContent('<p>Next message</p>'); });
  expect(screen.getByRole('button', { name: 'newChat.sendButton.queue' })).toBeTruthy();
  expect(screen.getAllByRole('button', { name: 'newChat.sendButton.stop' })).toHaveLength(1);
});

it.each(['listening', 'submitting', 'refining'] as const)('retains the send target during companion dictation %s', async (state) => {
  const inputProps = { ...companionProps(), onSend: vi.fn(), onStartVoiceConversation: vi.fn() };
  const view = render(<ChatInput {...inputProps} />);
  await act(async () => { h.editor?.commands.clearContent(); });
  h.listening = state === 'listening';
  h.processing = state === 'listening' ? null : state;
  view.rerender(<ChatInput {...inputProps} />);
  expect(screen.queryByRole('button', { name: 'bots.voiceMode.startConversation' })).toBeNull();
  const send = screen.getByRole('button', { name: 'newChat.sendButton.send' }) as HTMLButtonElement;
  expect(send.disabled).toBe(state !== 'listening');
});

it('keeps save/cancel when editing a queued companion message', async () => {
  const onStartVoiceConversation = vi.fn();
  const onSubmit = vi.fn().mockResolvedValue(true);
  render(<QueueEditHarness onCancel={vi.fn()} onRemove={vi.fn()}
    onSubmit={onSubmit} onStartVoiceConversation={onStartVoiceConversation} />);
  await act(async () => { h.editor?.commands.setContent('<p>Edited queued message</p>'); });
  expect(screen.queryByRole('button', { name: 'bots.voiceMode.startConversation' })).toBeNull();
  expect(screen.getByRole('button', { name: 'newChat.pendingQueue.editCancelAria' })).toBeTruthy();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'newChat.pendingQueue.editSaveAria' })); });
  expect(onSubmit).toHaveBeenCalledOnce();
  expect(onStartVoiceConversation).not.toHaveBeenCalled();
});

// Running-turn delivery: the follow-up preference picks queue/steer for the
// button and the send key; the send shortcut only picks which key sends. Where
// the task can be steered and Enter sends, modifier+Enter sends the other way.
describe.each([
  { followUp: 'queue', sendShortcut: 'enter', plain: 'queue', modifier: 'steer' },
  { followUp: 'steer', sendShortcut: 'enter', plain: 'steer', modifier: 'queue' },
  { followUp: 'queue', sendShortcut: 'smart', plain: 'queue', modifier: 'queue' },
  { followUp: 'steer', sendShortcut: 'smart', plain: 'steer', modifier: 'steer' },
  { followUp: 'queue', sendShortcut: 'modifier-enter', plain: null, modifier: 'queue' },
  { followUp: 'steer', sendShortcut: 'modifier-enter', plain: null, modifier: 'steer' },
] as const)('running follow-up delivery: $followUp default, $sendShortcut send key', ({ followUp, sendShortcut, plain, modifier }) => {
  async function mountRunning() {
    localStorage.clear();
    _resetComposerFollowUpPreferenceForTests();
    _resetComposerSendShortcutPreferenceForTests();
    if (followUp === 'steer') localStorage.setItem(COMPOSER_FOLLOW_UP_STORAGE_KEY, 'steer');
    if (sendShortcut !== 'enter') localStorage.setItem(COMPOSER_SEND_SHORTCUT_STORAGE_KEY, sendShortcut);
    const onSend = vi.fn().mockResolvedValue(true);
    render(<ChatInput {...companionProps()} sessionId="follow-up-delivery" isStreaming onSend={onSend} onQueueSteer={vi.fn()} />);
    await act(async () => { h.editor!.commands.setContent('<p>Next step</p>'); });
    return onSend;
  }
  const press = async (init: KeyboardEventInit) => {
    await act(async () => { fireEvent.keyDown(h.editor!.view.dom, { key: 'Enter', ...init }); });
  };
  const modeOf = (onSend: ReturnType<typeof vi.fn>) => onSend.mock.calls.at(-1)?.[6]?.deliveryMode;

  it('mouse send uses the selected mode', async () => {
    const onSend = await mountRunning();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.' + followUp })); });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(modeOf(onSend)).toBe(followUp);
  });

  it('the send key uses the selected mode, modifier+Enter reverses it only with Enter as the send key, and the others keep their newline', async () => {
    const onSend = await mountRunning();
    const sendWith = async (init: KeyboardEventInit) => {
      const before = onSend.mock.calls.length;
      await act(async () => { h.editor!.commands.setContent('<p>Next step</p>'); });
      await press(init);
      return before;
    };
    let before = await sendWith({});
    if (plain) {
      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(before + 1));
      expect(modeOf(onSend)).toBe(plain);
    } else {
      expect(onSend).toHaveBeenCalledTimes(before);
    }
    before = await sendWith({ metaKey: true });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(before + 1));
    expect(modeOf(onSend)).toBe(modifier);
    // Shift never sends: Cmd+Shift+Enter and Shift+Enter send nothing.
    before = await sendWith({ metaKey: true, shiftKey: true });
    await press({ shiftKey: true });
    expect(onSend).toHaveBeenCalledTimes(before);
  });

  it('does not send during IME composition', async () => {
    const onSend = await mountRunning();
    await press({ isComposing: true, metaKey: true });
    await press({ isComposing: true });
    expect(onSend).not.toHaveBeenCalled();
  });
});

it.each([
  ['/help me', 'steer'],
  ['/Users/me/project has a typo in this directory name', 'steer'],
  ['/compact now', 'steer'],
].flatMap(([text]) => [false, true].map((rosterReady) => ({ text, rosterReady }))))('forwards $text to the send-time resolver regardless of palette readiness=$rosterReady', async ({ text, rosterReady }) => {
  localStorage.clear();
  _resetComposerFollowUpPreferenceForTests();
  localStorage.setItem(COMPOSER_FOLLOW_UP_STORAGE_KEY, 'steer');
  roster.commands = rosterReady ? [
    { kind: 'desktop', name: 'help', description: '' },
    { kind: 'agent-builtin', name: 'compact', description: '' },
  ] : null;
  try {
    const onSend = vi.fn().mockResolvedValue(true);
    render(<ChatInput {...companionProps()} sessionId="follow-up-slash" isStreaming onSend={onSend} onQueueSteer={vi.fn()} />);
    await act(async () => { h.editor!.commands.setContent(`<p>${text}</p>`); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.steer' })); });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0][6].deliveryMode).toBe('steer');
  } finally {
    roster.commands = null;
  }
});

// 测试价值
// - 生产入口与可观察结果：真实 ChatInput 的发送按钮 tooltip 显示当前发送键和换行键。
// - Bug／规则依据：issue #14105；DESIGN.md §11.4 要求快捷键提示准确说明实际行为。
// - 现有覆盖缺口：设置页测试只验证设置说明，ChatInput 测试此前没有检查主发送按钮提示。
// - 最小失败输入：Windows idle composer 有可发送草稿，分别使用三种发送键偏好并悬停发送按钮。
// - tier：unit/jsdom。
it.each([
  { preference: 'enter', hint: 'settings.composer.sendShortcut.hint' },
  { preference: 'smart', hint: 'settings.composer.sendShortcut.hintSmart Ctrl+Enter' },
  { preference: 'modifier-enter', hint: 'settings.composer.sendShortcut.hintModifierEnter Ctrl+Enter' },
] as const)('shows the current send and newline shortcuts for $preference mode', async ({ preference, hint }) => {
  localStorage.clear();
  _resetComposerSendShortcutPreferenceForTests();
  h.platform = 'win32';
  h.t = (key, options) => options?.shortcut ? `${key} ${options.shortcut}` : key;
  if (preference !== 'enter') localStorage.setItem(COMPOSER_SEND_SHORTCUT_STORAGE_KEY, preference);
  vi.useFakeTimers();
  render(<ChatInput {...companionProps()} sessionId={`send-shortcut-hint-${preference}`} onSend={vi.fn()} />);
  await act(async () => { h.editor!.commands.setContent('<p>Draft</p>'); });
  const send = screen.getByRole('button', { name: 'newChat.sendButton.send' });
  await act(async () => {
    fireEvent.pointerMove(send, { pointerType: 'mouse' });
    await vi.advanceTimersByTimeAsync(600);
  });
  expect(screen.getByRole('tooltip').textContent).toContain(hint);
});

// 测试价值
// - 生产入口与可观察结果：真实 ChatInput 在 smart 模式下单行 Enter 直接发送，多行草稿 Enter 不发送而 Cmd+Enter 发送。
// - Bug／规则依据：智能发送模式必须在真实编辑器文档与键盘事件路径上按单行/多行切换发送键。
// - 现有覆盖缺口：单测仅覆盖纯函数 resolver，此前未通过真实 ChatInput 验证多行草稿在 smart 模式下阻止 plain Enter 发送。
// - 最小失败输入：smart 模式下分别置入单段与双段内容后派发 Enter / Cmd+Enter。
// - tier：unit/jsdom。
it('smart send mode sends single-line drafts on Enter and requires modifier+Enter for multiline drafts', async () => {
  localStorage.clear();
  _resetComposerSendShortcutPreferenceForTests();
  localStorage.setItem(COMPOSER_SEND_SHORTCUT_STORAGE_KEY, 'smart');
  const onSend = vi.fn().mockResolvedValue(true);
  render(<ChatInput {...companionProps()} sessionId="smart-send-multiline" onSend={onSend} />);

  await act(async () => { h.editor!.commands.setContent('<p>Single line</p>'); });
  await act(async () => { fireEvent.keyDown(h.editor!.view.dom, { key: 'Enter' }); });
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));

  await act(async () => { h.editor!.commands.setContent('<p>Line 1</p><p>Line 2</p>'); });
  await act(async () => { fireEvent.keyDown(h.editor!.view.dom, { key: 'Enter' }); });
  expect(onSend).toHaveBeenCalledTimes(1);

  await act(async () => { fireEvent.keyDown(h.editor!.view.dom, { key: 'Enter', metaKey: true }); });
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
});

// 测试价值
// - 生产入口与可观察结果：真实 ChatInput 在任务运行中且为 smart 模式时，单行草稿悬停提示显示 Enter，切为多行后只显示平台组合键（Ctrl+Enter / ⌘+Enter）。
// - Bug／规则依据：PR #15190 review（zqchris）指出此前运行中发送提示未按草稿多行状态切换，多行时仍显示 `Enter / 组合键` 与实际按键不一致。
// - 现有覆盖缺口：此前仅测试 idle tooltip 与键盘发送，未覆盖运行中单行→多行切换时发送按钮提示的实时更新。
// - 最小失败输入：smart 模式下分别在 win32 / darwin 渲染运行中 ChatInput，依次置入单段与双段草稿并悬停发送按钮。
// - tier：unit/jsdom。
it.each([
  { platform: 'win32', modifierLabel: 'Ctrl+Enter' },
  { platform: 'darwin', modifierLabel: '⌘+Enter' },
] as const)(
  'updates the running send tooltip from Enter to $modifierLabel when switching from single-line to multiline in smart mode ($platform)',
  async ({ platform, modifierLabel }) => {
    localStorage.clear();
    _resetComposerFollowUpPreferenceForTests();
    _resetComposerSendShortcutPreferenceForTests();
    h.platform = platform;
    localStorage.setItem(COMPOSER_SEND_SHORTCUT_STORAGE_KEY, 'smart');
    vi.useFakeTimers();
    render(
      <ChatInput
        {...companionProps()}
        sessionId={`smart-running-tip-${platform}`}
        isStreaming
        onSend={vi.fn()}
      />,
    );

    await act(async () => { h.editor!.commands.setContent('<p>Single line</p>'); });
    const send = screen.getByRole('button', { name: 'newChat.sendButton.queue' });
    await act(async () => {
      fireEvent.pointerMove(send, { pointerType: 'mouse' });
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(screen.getByRole('tooltip').textContent).toBe('newChat.sendButton.queue · Enter');

    await act(async () => { h.editor!.commands.setContent('<p>Line 1</p><p>Line 2</p>'); });
    expect(screen.getByRole('tooltip').textContent).toBe(
      `newChat.sendButton.queue · ${modifierLabel}`,
    );
  },
);

// 测试价值
// - 生产入口与可观察结果：真实 ChatInput 在 smart 模式 + 语音 listening + 多行 partial 语音草稿下，
//   编辑器内普通 Enter 不应结束录音并发送，平台组合键（⌘+Enter / Ctrl+Enter）才触发结束并发送，且发送按钮悬停提示与按键一致。
// - Bug／规则依据：PR #15190 review（MagicLizi P1）指出编辑器 handleKeyDown 漏计语音草稿导致普通 Enter 直接发送多行语音，
//   与窗口捕获监听和悬停提示口径分裂（DESIGN.md §11.4 / issue #14105）。
// - 现有覆盖缺口：此前仅测试纯编辑器文档多行，未覆盖语音 partial 多行草稿场景。
// - 最小失败输入：smart 模式 + listening + `voiceDraftText = 'Line 1\nLine 2'` + 空编辑器文档，分别在编辑器派发 Enter 与 ⌘/Ctrl+Enter。
// - tier：unit/jsdom。
it.each([
  { platform: 'darwin', modifierKey: { metaKey: true }, modifierLabel: '⌘+Enter' },
  { platform: 'win32', modifierKey: { ctrlKey: true }, modifierLabel: 'Ctrl+Enter' },
] as const)(
  'keeps plain Enter from sending multiline voice drafts in smart mode and requires $modifierLabel ($platform)',
  async ({ platform, modifierKey, modifierLabel }) => {
    localStorage.clear();
    _resetComposerFollowUpPreferenceForTests();
    _resetComposerSendShortcutPreferenceForTests();
    h.platform = platform;
    h.listening = true;
    h.voiceDraftText = 'Voice line 1\nVoice line 2';
    localStorage.setItem(COMPOSER_SEND_SHORTCUT_STORAGE_KEY, 'smart');
    vi.useFakeTimers();
    const onSend = vi.fn().mockResolvedValue(true);
    const view = render(
      <ChatInput
        {...companionProps()}
        sessionId={`smart-voice-multiline-${platform}`}
        onSend={onSend}
      />,
    );

    const editable = view.container.querySelector('[contenteditable]') as HTMLElement;
    expect(editable).toBeTruthy();

    const send = screen.getByRole('button', { name: 'newChat.sendButton.send' });
    await act(async () => {
      fireEvent.pointerMove(send, { pointerType: 'mouse' });
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(screen.getByRole('tooltip').textContent).toBe(
      `newChat.chatInput.voiceInput.finishAndSend · ${modifierLabel}`,
    );

    await act(async () => {
      fireEvent.keyDown(editable, { key: 'Enter', code: 'Enter' });
      // 同时覆盖 Tiptap 编辑器 handleKeyDown 路径（例如语音锁定切换瞬间或编辑器仍接收按键时）
      const editorPlainEnter = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true });
      Object.defineProperty(editorPlainEnter, 'target', { value: editable });
      h.editor!.view.props.handleKeyDown?.(h.editor!.view, editorPlainEnter);
    });
    expect(h.stop).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.keyDown(editable, { key: 'Enter', code: 'Enter', ...modifierKey });
    });
    expect(h.stop).toHaveBeenCalledTimes(1);
  },
);

it('sends idle messages normally under the steer default', async () => {
  localStorage.clear();
  _resetComposerFollowUpPreferenceForTests();
  localStorage.setItem(COMPOSER_FOLLOW_UP_STORAGE_KEY, 'steer');
  const onSend = vi.fn().mockResolvedValue(true);
  render(<ChatInput {...companionProps()} sessionId="follow-up-idle" onSend={onSend} onQueueSteer={vi.fn()} />);
  await act(async () => { h.editor!.commands.setContent('<p>Plain idle message</p>'); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.send' })); });
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  expect(onSend.mock.calls[0][6].deliveryMode).toBe('queue');
});

// 测试价值
// - 生产入口与可观察结果：真实 ChatInput 的发送键提示（SendDeliveryTip）——打字时不出现；打开后点「对调」
//   只改默认不发送；点另一行、修饰键+点击都只把这一条按另一种方式发出，默认不变。
// - 规则依据：DESIGN.md §14.6「Send button delivery tip」；替换原先常驻提示条的开关用例。
// - 现有覆盖缺口：上面的矩阵只覆盖发送键与默认点击，没有「这一条换一种发法」和「在提示里改默认」。
// - 最小失败输入：running + 可插话 + 有草稿，右键打开提示后点对调 / 另一行；不可插话的界面右键不出提示。
// - tier：unit/jsdom（悬停延迟与定位由 ui:check 的 companion-composer 页面覆盖）。
it('offers both delivery modes for one message from the Send button tip, and changes the default without sending', async () => {
  localStorage.clear();
  _resetComposerFollowUpPreferenceForTests();
  _resetComposerSendShortcutPreferenceForTests();
  const onSend = vi.fn().mockResolvedValue(true);
  const running = { ...companionProps(), sessionId: 'send-delivery-tip', isStreaming: true, onSend, onQueueSteer: vi.fn() };
  const tip = () => screen.queryByRole('menu', { name: 'newChat.sendDelivery.menuAria' });
  const draft = async (text: string) => { await act(async () => { h.editor!.commands.setContent(`<p>${text}</p>`); }); };
  const modeOf = () => onSend.mock.calls.at(-1)?.[6]?.deliveryMode;
  render(<ChatInput {...running} />);
  await draft('Typing while it runs');
  expect(tip()).toBeNull();

  await act(async () => { fireEvent.contextMenu(screen.getByRole('button', { name: 'newChat.sendButton.queue' })); });
  await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: 'newChat.sendDelivery.switchToSteer' })); });
  expect(localStorage.getItem(COMPOSER_FOLLOW_UP_STORAGE_KEY)).toBe('steer');
  expect(onSend).not.toHaveBeenCalled();
  expect(tip()).toBeTruthy();
  expect(screen.getByRole('button', { name: 'newChat.sendButton.steer' })).toBeTruthy();

  await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: /followUp\.options\.queue/ })); });
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  expect(modeOf()).toBe('queue');
  expect(localStorage.getItem(COMPOSER_FOLLOW_UP_STORAGE_KEY)).toBe('steer');
  expect(tip()).toBeNull();

  await draft('Second message');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.steer' }), { ctrlKey: true }); });
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
  expect(modeOf()).toBe('queue');

  cleanup();
  render(<ChatInput {...running} onQueueSteer={undefined} />);
  await draft('No steer surface');
  await act(async () => { fireEvent.contextMenu(screen.getByRole('button', { name: 'newChat.sendButton.queue' })); });
  expect(tip()).toBeNull();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.queue' }), { ctrlKey: true }); });
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(3));
  expect(modeOf()).toBe('queue');
});

// 2026-11-27 regression: before the remote plugin engine catalogue arrives (pluginEngineSession.engine
// is null), ChatInput treated a task with agentDeviceId as local and queried maker:list-agent-skills('acp')
// on a computer without the plugin installed. Coverage gap: no ChatInput test covered a remote
// pluginEngineSession with engine === null. Minimal failing input: pluginEngineSession with
// agentDeviceId 'studio' and engine null. Tier: unit/jsdom.
it('skips local plugin-engine skill scanning when a remote plugin engine catalogue is not loaded yet', async () => {
  const calls: Array<Record<string, unknown> | undefined> = [];
  roster.commands = [];
  roster.onLoad = (_agentKind, _wd, opts) => {
    calls.push(opts as Record<string, unknown> | undefined);
  };
  try {
    render(
      <ChatInput
        {...companionProps()}
        onSend={vi.fn().mockResolvedValue(true)}
        sessionId="remote-acp-session"
        runtimeAgentKind={null}
        pluginEngineSession={{
          providerId: 'acp-plugin:antigravity:agy',
          agentDeviceId: 'studio',
          engine: null,
          engineName: 'Plugin engine',
          modelId: 'gemini-4-neon',
          onSelectModel: vi.fn(),
        }}
      />,
    );
    await waitFor(() => expect(calls.length).toBeGreaterThan(0));
    expect(calls.every((opts) => opts?.skipAgentSkills === true)).toBe(true);
  } finally {
    roster.onLoad = null;
    roster.commands = null;
  }
});

// 测试价值
// - 生产入口与可观察结果：真实 ChatInput 在任务空闲且队列暂停（Stop 暂停或队首停点 held）时，按 Cmd+Enter 以 deliveryMode='steer' 发出插队消息，普通 Enter 仍以 'queue' 排队。
// - Bug／规则依据：此前 ChatInput 仅在 showStopButton(任务运行中) 时启用 steer 快捷键与发送模式提示，空闲暂停队列下按 Mac ⌘+Enter 只会排进暂停队列而不发出。
// - 现有覆盖缺口：相邻测试仅覆盖 isStreaming=true 时的跟进快捷键，未覆盖 isStreaming=false + queuePaused/held 队列。
// - 最小失败输入：isStreaming=false + queuePaused=true（或队首 held=true）+ 待发队列非空，在输入框按 Cmd+Enter。
// - tier：unit/jsdom。
it('routes Cmd+Enter through steer when idle with a paused or held queue while keeping Enter queued', async () => {
  localStorage.clear();
  _resetComposerFollowUpPreferenceForTests();
  _resetComposerSendShortcutPreferenceForTests();
  h.platform = 'darwin';
  const makeQueued = (clientId: string, held?: true) => ({
    clientId,
    text: 'Queued item',
    persistedContent: 'Queued item',
    model: 'claude-sonnet-4-6',
    effort: 'medium',
    permissionMode: 'default',
    workingDir: '/tmp/project',
    createOpts: { agentKind: 'claude-code' as const, workingDir: '/tmp/project', model: 'claude-sonnet-4-6', effort: 'medium', permissionMode: 'default' },
    chatMessage: { clientId, role: 'user' as const, content: 'Queued item', createdAt: '2026-12-05T00:00:00.000Z' },
    ...(held ? { held } : {}),
  });
  const modeOf = (onSend: ReturnType<typeof vi.fn>) => onSend.mock.calls.at(-1)?.[6]?.deliveryMode;

  // 1) Whole-queue pause (e.g. after Stop), even on engines without same-turn steer (`onQueueSteer={undefined}`).
  const onSendPaused = vi.fn().mockResolvedValue(true);
  render(
    <ChatInput
      {...companionProps()}
      sessionId="paused-queue-steer"
      isStreaming={false}
      queuePaused
      pendingQueue={[makeQueued('q-1')]}
      onQueueSteer={undefined}
      onSend={onSendPaused}
    />,
  );
  await act(async () => { h.editor!.commands.setContent('<p>Stay queued</p>'); });
  await act(async () => { fireEvent.keyDown(h.editor!.view.dom, { key: 'Enter', code: 'Enter' }); });
  await waitFor(() => expect(onSendPaused).toHaveBeenCalledTimes(1));
  expect(modeOf(onSendPaused)).toBe('queue');

  await act(async () => { h.editor!.commands.setContent('<p>Jump paused queue</p>'); });
  await act(async () => { fireEvent.keyDown(h.editor!.view.dom, { key: 'Enter', code: 'Enter', metaKey: true }); });
  await waitFor(() => expect(onSendPaused).toHaveBeenCalledTimes(2));
  expect(modeOf(onSendPaused)).toBe('steer');

  // 2) Stop-point pause (queuePaused=false, queue head has held=true).
  cleanup();
  const onSendHeld = vi.fn().mockResolvedValue(true);
  render(
    <ChatInput
      {...companionProps()}
      sessionId="held-queue-steer"
      isStreaming={false}
      queuePaused={false}
      pendingQueue={[makeQueued('remote-exec-bg:wakeup'), makeQueued('q-held', true)]}
      onQueueSteer={vi.fn()}
      onSend={onSendHeld}
    />,
  );
  await act(async () => { h.editor!.commands.setContent('<p>Jump held queue</p>'); });
  await act(async () => { fireEvent.keyDown(h.editor!.view.dom, { key: 'Enter', code: 'Enter', metaKey: true }); });
  await waitFor(() => expect(onSendHeld).toHaveBeenCalledTimes(1));
  expect(modeOf(onSendHeld)).toBe('steer');

  // 3) Empty queue stays ordinary send even if queuePaused is stale-true.
  cleanup();
  const onSendEmpty = vi.fn().mockResolvedValue(true);
  render(
    <ChatInput
      {...companionProps()}
      sessionId="empty-paused-queue"
      isStreaming={false}
      queuePaused
      pendingQueue={[]}
      onQueueSteer={vi.fn()}
      onSend={onSendEmpty}
    />,
  );
  await act(async () => { h.editor!.commands.setContent('<p>Ordinary send</p>'); });
  await act(async () => { fireEvent.keyDown(h.editor!.view.dom, { key: 'Enter', code: 'Enter', metaKey: true }); });
  await waitFor(() => expect(onSendEmpty).toHaveBeenCalledTimes(1));
  expect(modeOf(onSendEmpty)).toBe('queue');
});

// The ACP session itself can send. Once it selects a built-in target with an
// explicit missing provider, the real composer must disable the send button.
it('blocks a disconnected target source when switching from a plugin to a built-in engine', async () => {
  const sessionId = 'plugin-switch-to-disconnected-source';
  const sessionProps = {
    ...props,
    sessionId,
    deviceLinkDeviceId: null,
    runtimeAgentKind: null,
    initialModel: 'gemini-4-neon',
    onSend: vi.fn().mockResolvedValue(true),
    pluginEngineSession: {
      providerId: 'acp-plugin:antigravity:agy',
      agentDeviceId: null,
      engine: null,
      engineName: 'Antigravity',
      modelId: 'gemini-4-neon',
      onSelectModel: vi.fn(),
    },
  };
  const view = render(<ChatInput {...sessionProps} />);
  try {
    const send = screen.getByRole<HTMLButtonElement>('button', { name: 'newChat.sendButton.send' });
    await act(async () => { h.editor!.commands.setContent('<p>Continue on Codex</p>'); });
    expect(send.disabled).toBe(false);
    await act(async () => {
      makerChatStore.mirrorAgentSwitchIntent(sessionId, {
        targetAgentKind: 'codex',
        model: 'gpt-6',
        providerId: 'removed',
        agentDeviceId: null,
      });
    });
    view.rerender(<ChatInput {...sessionProps} />);
    expect(send.disabled).toBe(true);
  } finally {
    makerChatStore.clearAgentSwitchIntent(sessionId);
  }
});

// Unit/jsdom: the real composer must apply each delivery mode's source rules
// when the running turn's provider has disappeared and a plugin switch is pending.
// Without a pending switch both keyboard actions would use the same source gate.
it.each([false, true])('keeps the running-turn source rules during a plugin switch (baseline recovery: %s)', async (allowBaselineRecovery) => {
  const sessionId = 'plugin-switch-running-turn-' + allowBaselineRecovery;
  const onSend = vi.fn().mockResolvedValue(true);
  const route = { agentKind: 'codex' as const, model: 'gpt-6', providerId: 'removed', effort: null, fastMode: false };
  const sessionProps = {
    ...props,
    sessionId,
    deviceLinkDeviceId: null,
    initialModel: route.model,
    initialProviderId: route.providerId,
    runtimeEffective: route,
    allowBaselineRecovery,
    isStreaming: true,
    onQueueSteer: vi.fn(),
    onSend,
  };
  const view = render(<ChatInput {...sessionProps} />);
  try {
    await act(async () => {
      h.editor!.commands.setContent('<p>Continue on Gemini</p>');
      makerChatStore.mirrorAgentSwitchIntent(sessionId, {
        targetAgentKind: 'acp',
        model: 'gemini-4-neon',
        providerId: 'acp-plugin:antigravity:agy',
        agentDeviceId: null,
      });
    });
    view.rerender(<ChatInput {...sessionProps} />);
    await act(async () => {
      fireEvent.keyDown(h.editor!.view.dom, { key: 'Enter', code: 'Enter', metaKey: true });
    });
    if (allowBaselineRecovery) {
      expect(onSend).toHaveBeenCalledTimes(1);
      expect(onSend.mock.calls[0]?.[6]).toMatchObject({ deliveryMode: 'steer', baselineRecovery: true, providerId: route.providerId });
      expect(h.confirm).not.toHaveBeenCalled();
      onSend.mockClear();
      await act(async () => { h.editor!.commands.setContent('<p>Continue on Gemini</p>'); });
    } else {
      expect(h.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'newChat.sourceDisconnected.title' }));
      expect(onSend).not.toHaveBeenCalled();
    }

    await act(async () => {
      fireEvent.keyDown(h.editor!.view.dom, { key: 'Enter', code: 'Enter' });
    });
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0]?.[6]).toMatchObject({ deliveryMode: 'queue' });
    expect(onSend.mock.calls[0]?.[6]).not.toHaveProperty('baselineRecovery');
  } finally {
    makerChatStore.clearAgentSwitchIntent(sessionId);
  }
});

// Unit/jsdom: exercise real ChatInput sends from local and remote built-in
// sessions, clearing the pending switch, and reselecting the current Fast model.
// Before the fix a missing old source disables the next send even after an ACP
// selection. The test also guards the built-in configuration during reselection.
it('skips built-in disconnected source gating while a plugin-engine switch intent is pending', async () => {
  const sendLabel = () => screen.getByRole('button', { name: 'newChat.sendButton.send' }) as HTMLButtonElement;

  // 1) Local built-in task whose old source disconnected, then switches to a plugin engine.
  const deadSessionId = 'plugin-switch-from-dead-source';
  const deadRoute = { agentKind: 'codex' as const, model: 'retired-model', providerId: 'removed', effort: null, fastMode: false };
  const onSendDead = vi.fn().mockResolvedValue(true);
  const deadProps = {
    ...props,
    sessionId: deadSessionId,
    deviceLinkDeviceId: null,
    initialModel: deadRoute.model,
    initialProviderId: deadRoute.providerId,
    runtimeEffective: deadRoute,
    onSend: onSendDead,
  };
  try {
    const view = render(<ChatInput {...deadProps} />);
    await act(async () => { h.editor!.commands.setContent('<p>Continue on Gemini</p>'); });
    expect(sendLabel().disabled).toBe(true);

    await act(async () => {
      makerChatStore.mirrorAgentSwitchIntent(deadSessionId, {
        targetAgentKind: 'acp',
        model: 'gemini-4-neon',
        providerId: 'acp-plugin:antigravity:agy',
        effort: 'high',
        fastMode: false,
        agentDeviceId: null,
      });
    });
    view.rerender(<ChatInput {...deadProps} />);
    expect(sendLabel().disabled).toBe(false);
    await act(async () => { fireEvent.click(sendLabel()); });
    await waitFor(() => expect(onSendDead).toHaveBeenCalledTimes(1));
    expect(h.confirm).not.toHaveBeenCalled();

    // Clearing the plugin-engine switch intent restores the built-in disconnected-source gate.
    await act(async () => { makerChatStore.clearAgentSwitchIntent(deadSessionId); });
    view.rerender(<ChatInput {...deadProps} />);
    await act(async () => { h.editor!.commands.setContent('<p>Back on dead source</p>'); });
    expect(sendLabel().disabled).toBe(true);
  } finally {
    makerChatStore.clearAgentSwitchIntent(deadSessionId);
  }

  // 2) Built-in task running on another computer switches back to a local plugin engine (agentDeviceId: null):
  // catalogDeviceId flips to local while activeProviderId still holds the remote computer's providerId.
  cleanup();
  h.confirm.mockClear();
  const remoteSessionId = 'plugin-switch-from-remote-agent';
  const remoteRoute = { agentKind: 'codex' as const, model: 'gpt-6', providerId: 'remote-only-account', effort: null, fastMode: false };
  const onSendRemote = vi.fn().mockResolvedValue(true);
  const remoteProps = {
    ...props,
    sessionId: remoteSessionId,
    deviceLinkDeviceId: null,
    agentDeviceId: 'other-mac',
    initialModel: remoteRoute.model,
    initialProviderId: remoteRoute.providerId,
    runtimeEffective: remoteRoute,
    onSend: onSendRemote,
  };
  try {
    const remoteView = render(<ChatInput {...remoteProps} />);
    await act(async () => {
      makerChatStore.mirrorAgentSwitchIntent(remoteSessionId, {
        targetAgentKind: 'acp',
        model: 'gemini-4-neon',
        providerId: 'acp-plugin:antigravity:agy',
        effort: 'high',
        fastMode: false,
        agentDeviceId: null,
      });
    });
    remoteView.rerender(<ChatInput {...remoteProps} />);
    await act(async () => { h.editor!.commands.setContent('<p>Switch from remote codex to local Gemini</p>'); });
    expect(sendLabel().disabled).toBe(false);
    // Also exercise the keyboard Enter dispatch path that triggers the sourceDisconnected confirmDialog guard.
    await act(async () => { fireEvent.keyDown(h.editor!.view.dom, { key: 'Enter', code: 'Enter' }); });
    await waitFor(() => expect(onSendRemote).toHaveBeenCalledTimes(1));
    expect(h.confirm).not.toHaveBeenCalled();
  } finally {
    makerChatStore.clearAgentSwitchIntent(remoteSessionId);
  }

  // 3) Canceling a pending plugin-engine switch back to the current built-in engine via same-engine-reselect
  // must preserve currentModelAgentKind so Fast mode is not wiped to false during performProviderChange.
  cleanup();
  const reselectSessionId = 'plugin-switch-same-engine-reselect';
  const fastModel = { ...sshModel('gpt-6'), supportsFastMode: true };
  h.localProviders = [sshNativeCodexProvider([fastModel])];
  h.capabilities = { hasFastMode: true, supportsSessionAgentSwitch: true };
  h.switchSessionAgent.mockResolvedValueOnce({ switched: false, sameEngineRevision: 7 });
  h.setModel.mockResolvedValueOnce({ deferred: false });
  const reselectRoute = { agentKind: 'codex' as const, model: 'gpt-6', providerId: 'openai', effort: null, fastMode: false };
  const reselectProps = {
    ...props,
    sessionId: reselectSessionId,
    deviceLinkDeviceId: null,
    hideRuntimeControls: false,
    sessionOrcaRole: null,
    initialModel: reselectRoute.model,
    initialProviderId: reselectRoute.providerId,
    runtimeEffective: reselectRoute,
    onSend: vi.fn().mockResolvedValue(true),
  };
  try {
    const reselectView = render(<ChatInput {...reselectProps} />);
    await act(async () => {
      makerChatStore.mirrorAgentSwitchIntent(reselectSessionId, {
        targetAgentKind: 'acp',
        model: 'gemini-4-neon',
        providerId: 'acp-plugin:antigravity:agy',
        effort: 'high',
        fastMode: false,
        agentDeviceId: null,
      });
    });
    reselectView.rerender(<ChatInput {...reselectProps} />);
    await waitFor(() => expect(h.selectProvider).toBeTypeOf('function'));
    await act(async () => {
      await h.selectProvider!('openai', 'gpt-6', undefined, true);
    });
    await waitFor(() => expect(h.setModel).toHaveBeenCalledTimes(1));
    expect(h.setModel.mock.calls[0][3]).toBe(7);
    expect(h.setModel.mock.calls[0][4]).toMatchObject({ fastMode: true });
  } finally {
    makerChatStore.clearAgentSwitchIntent(reselectSessionId);
  }
});

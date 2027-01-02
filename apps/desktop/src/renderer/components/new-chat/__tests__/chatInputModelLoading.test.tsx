// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useState, useSyncExternalStore, type ComponentProps, type ReactNode } from 'react';
import type { Editor } from '@tiptap/react';
import { type InstalledGhost } from '../../../../shared/ghost';
import { __resetGhostRecentUsageStoreForTest } from '@/cindy-brain/useGhostRecentUsage';
import { PluginUiProvider } from '@/cindy-brain/PluginUiContributions';
import * as palette from '../SlashCommandPalette';
import { MENU_CURRENT_ROW_ATTR } from '@/components/ui/dropdown-menu-highlight';
import { pluginUiInterestKey, type PluginUiInterest } from '../../../../shared/pluginUi';
import type { ComposerSuggestionEntry } from '@/lib/composerSuggestion';
import type { UnifiedCommand } from '@/lib/slashCommands';
import { BUNDLED_CATALOG, buildUserProvider, type ProviderView } from '@cindy/model-providers';
import { getProviderModelThinking, setProviderModelThinking } from '@/state/providerModelMemory';
import { COMPOSER_DRAFT_CHANGED_CHANNEL, COMPOSER_DRAFT_NEW_SESSION_KEY, sharedTaskHostPeer } from '@cindy/device-link';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { __resetStickySessionOriginForTest } from '@/features/device-link/stickySessionOrigin';
import type { Session } from '@/lib/ccAgent.types';
import { sshNativeCodexProvider, sshModel, sshProvider } from '@/features/cc-agent/__tests__/sshModelFixtures';
import { useSshCodexDraftSelection } from '@/features/cc-agent/useSshCodexDraftSelection';
import type { AgentCapabilities } from '@/hooks/useAgentCapabilities';
import { useAttachments } from '@/hooks/useAttachments';
import { ChatInput } from '../ChatInput';
import { SessionSubscriptionAccountProvider } from '../SessionSubscriptionAccount';
import * as providerMemory from '@/state/providerModelMemory';
import * as draftMemory from '@/state/newMakerDraft';
import { getEffortChangeCoordinator } from '../effortChangeQueue';
import {
  appendBrowserCommentToDraft, clearDraft, clearDraftAndNotify, flushComposerDraftPersistence, getDraft as getComposerDraft,
  plainTextToTiptapDoc, resetComposerDraftSyncForTest, saveDraft as saveComposerDraft, setComposerDraftOwner,
  trackPendingDraftAttachment,
} from '@/lib/composerDraftStore';
import { captureNewTaskDraftSubmission } from '@/features/cc-agent/newTaskDraftSubmission';
import { NEW_MAKER_DRAFT_KEY, remoteNewMakerDraftKey } from '@/features/cc-agent/newMakerDraftKeys';
import { stripDraftProjectMentions } from '@/features/cc-agent/lib/draftProjectMentions';
import { peekComposerSubmitRequest, requestComposerSubmit, takeComposerSubmitRequest } from '@/lib/composerActionsBus';
import { hasPendingAgentSwitchOperation } from '@/lib/agentSwitchCoordinator';
import { buildCreateOptsForCurrentSession, makerChatStore } from '@/lib/makerChatStore';
import { getToastSnapshot, toast } from '@/lib/toast';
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
type DesktopCommandListener = Parameters<typeof window.electronAPI.maker.onDesktopCommandTriggered>[0];

const h = vi.hoisted(() => ({ t: (key: string, _options?: Record<string, unknown>) => key, confirm: vi.fn(), editor: null as Editor | null, listening: false, voiceDraftText: '', stop: vi.fn().mockResolvedValue(undefined),
  cancel: vi.fn().mockResolvedValue(undefined),
  setModel: vi.fn(), selectModel: undefined as ModelSelectorProps['onModelChange'] | undefined, selectEffort: undefined as string | null | undefined, selectEffortChange: undefined as ModelSelectorProps['onEffortChange'] | undefined, selectPermissionMode: undefined as undefined | ((mode: string) => Promise<void> | void), remoteProviders: [] as ProviderView[],
  setThinkingEnabled: vi.fn(), selectThinking: undefined as undefined | ((enabled: boolean) => void | boolean | Promise<void | boolean>), thinkingValue: undefined as boolean | undefined,
  selectProvider: undefined as ModelSelectorProps['onProviderChange'],
  selectModelConfigure: undefined as ModelSelectorProps['onModelConfigure'],
  selectProviderConfigure: undefined as ModelSelectorProps['onProviderConfigure'],
  selectSessionEngineFilter: undefined as ModelSelectorProps['sessionEngineFilter'],
  selectAgentSwitch: undefined as ModelSelectorProps['agentSwitch'],
  selectPluginEngines: undefined as ModelSelectorProps['pluginEngines'],
  selectPluginEngineSession: undefined as ModelSelectorProps['pluginEngineSession'],
  selectPickerIdleClose: undefined as ModelSelectorProps['onPickerIdleClose'],
  selectFast: undefined as ModelSelectorProps['onFastModeChange'],
  switchSessionAgent: vi.fn(),
  localProviders: [] as ProviderView[],
  deviceProviders: [] as ProviderView[],
  deviceProvidersUnsupported: false,
  deviceCapabilities: null as AgentCapabilities | null,
  deviceProvidersError: null as string | null,
  renderRealModelSelector: false,
  renderRealGoalDialog: false,
  desktopCommands: new Set<DesktopCommandListener>(),
  setGoal: vi.fn(),
  cleanupCachedImages: vi.fn().mockResolvedValue(undefined),
  setPlanMode: vi.fn<(sessionId: string, enabled: boolean) => Promise<void>>(),
  remoteStatus: 'ready' as 'ready' | 'loading' | 'error',
  sshCatalogHosts: [] as (string | null)[],
  sshCodex: undefined as undefined | { status: string; refresh: () => void },
  platform: 'darwin',
  processing: null as 'submitting' | 'refining' | null,
  ghosts: [] as InstalledGhost[],
  showPluginChoices: false,
  hostClientMode: false,
  atEntries: [] as ComposerSuggestionEntry[],
  providerCall: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ updates: [] })),
  subscriptionAccounts: undefined as undefined | { sessionAccount: ReturnType<typeof vi.fn>; onChanged: () => () => void },
}));
vi.mock('@/cindy-brain/useInstalledGhosts', () => ({ useInstalledGhosts: () => h.ghosts, readInstalledGhostsSnapshot: () => h.ghosts }));
const roster = vi.hoisted(() => ({
  commands: null as null | readonly unknown[],
  onLoad: null as null | ((...args: unknown[]) => void),
  loader: null as null | ((...args: unknown[]) => Promise<unknown[]>),
  paletteCommands: [] as UnifiedCommand[],
  paletteHistory: [] as string[][],
}));
vi.mock('@/lib/slashCommands', async (original) => {
  const actual = await original<typeof import('@/lib/slashCommands')>();
  return { ...actual, loadAllCommands: (...args: Parameters<typeof actual.loadAllCommands>) => {
    roster.onLoad?.(...args);
    if (roster.loader) return roster.loader(...args) as ReturnType<typeof actual.loadAllCommands>;
    return roster.commands ? Promise.resolve([...roster.commands] as Awaited<ReturnType<typeof actual.loadAllCommands>>) : actual.loadAllCommands(...args);
  } };
});
vi.mock('react-i18next', async (original) => ({ ...await original<typeof import('react-i18next')>(), useTranslation: () => ({ t: h.t, i18n: { language: 'en', resolvedLanguage: 'en' } }) }));
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: h.confirm }),
  useOptionalConfirmDialog: () => ({ confirm: h.confirm }),
}));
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
    const { modelId, onModelChange, onEffortChange, disabled, effort, sshCodex, onThinkingChange, thinkingEnabled } = props;
    h.sshCodex = sshCodex;
    h.selectModel = onModelChange;
    h.selectProvider = props.onProviderChange;
    h.selectModelConfigure = props.onModelConfigure;
    h.selectProviderConfigure = props.onProviderConfigure;
    h.selectSessionEngineFilter = props.sessionEngineFilter;
    h.selectAgentSwitch = props.agentSwitch;
    h.selectPluginEngines = props.pluginEngines;
    h.selectPluginEngineSession = props.pluginEngineSession;
    h.selectPickerIdleClose = props.onPickerIdleClose;
    h.selectEffort = effort;
    h.selectEffortChange = onEffortChange;
    h.selectThinking = onThinkingChange;
    h.selectFast = props.onFastModeChange;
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
    highlightSignal,
    onPermissionModeChange,
  }: {
    disabled?: boolean;
    shortcut?: string;
    highlightSignal?: number;
    onPermissionModeChange?: typeof h.selectPermissionMode;
  }) => {
    h.selectPermissionMode = onPermissionModeChange;
    return (
      <button
        type="button"
        data-testid="permission-selector"
        disabled={disabled}
        data-shortcut={shortcut ?? ''}
        data-highlight-signal={String(highlightSignal ?? 0)}
      />
    );
  },
}));
vi.mock('../NewGoalDialog', async (original) => {
  const actual = await original<typeof import('../NewGoalDialog')>();
  return {
    NewGoalDialog: (props: ComponentProps<typeof actual.NewGoalDialog>) =>
      h.renderRealGoalDialog ? <actual.NewGoalDialog {...props} /> : null,
  };
});
vi.mock('@/voice-input/useFieldVoiceInput', () => ({
  useFieldVoiceInput: ({ value }: { value: string }) => ({
    displayText: value, isBusy: false,
    buttonProps: { samplesRef: { current: [] }, state: 'idle', onStart: noOp, onStop: noOp },
    noticeProps: { error: null },
  }),
}));
vi.mock('../FolderPickerPopover', () => ({ FolderPickerPopover: () => null, addRecentFolder: vi.fn() }));
vi.mock('../AtMentionPanel', () => ({ AtMentionPanel: ({ entries, onSelect }: { entries: ComposerSuggestionEntry[]; onSelect(entry: ComposerSuggestionEntry): void }) => {
  h.atEntries = entries;
  return h.showPluginChoices
    ? <>{entries.filter(entry => entry.kind === 'action' && entry.action.id.startsWith('plugin-completion:')).map(entry =>
      <button key={entry.kind === 'action' ? entry.action.id : ''} onClick={() => onSelect(entry)}>Reference</button>)}</> : null;
} }));
vi.mock('../SlashCommandPalette', () => ({ SlashCommandPalette: ({ commands = [], additionalCommands, onSelect }: { commands?: UnifiedCommand[]; additionalCommands?: UnifiedCommand[]; onSelect(command: UnifiedCommand): void }) => {
  roster.paletteCommands = commands;
  roster.paletteHistory.push(commands.map((command) => command.name));
  return h.showPluginChoices
    ? <>{additionalCommands?.map(command => <button key={command.name} onClick={() => onSelect(command)}>Reference</button>)}</> : null;
} }));
vi.mock('@/voice-input/VoiceInputPointerHintLayer', () => ({ VoiceInputPointerHintLayer: ({ children }: { children: import('react').ReactNode }) => <>{children}</> }));
vi.mock('@/voice-input/VoiceInputStatusNotice', () => ({ VoiceInputStatusNotice: () => null }));
vi.mock('@/voice-input/useVoiceInput', () => ({ useVoiceInput: (editor: Editor | null) => {
  h.editor = editor;
  return { state: h.processing ?? (h.listening ? 'listening' : 'idle'), isListening: h.listening, isBusy: h.listening || h.processing !== null, draftText: h.voiceDraftText, start: vi.fn(), stop: h.stop, cancel: h.cancel };
} }));
vi.mock('@/hooks/useProviders', () => ({ useProviders: () => ({ providers: h.localProviders, providerOrder: [], loading: false }) }));
vi.mock('@/hooks/useDeviceProviders', () => ({
  useDeviceProviders: () => ({ providers: h.deviceProviders, loading: false, unsupported: h.deviceProvidersUnsupported, error: h.deviceProvidersError }),
  prefetchDeviceProviders: vi.fn(),
}));
vi.mock('@/hooks/useModelAccessStatus', () => ({ useModelAccessStatus: () => ({ accountTier: null }) }));
vi.mock('@/hooks/useConnectedSource', () => ({ useConnectedSource: () => ({ hasConnectedSource: true, loading: false }) }));
vi.mock('@/hooks/useAvailableAgents', () => ({ useAvailableAgents: () => ({ agents: [], loading: false }) }));
vi.mock('@/hooks/useAgentCapabilities', async (original) => ({
  ...await original<typeof import('@/hooks/useAgentCapabilities')>(),
  useAgentCapabilities: () => ({ capabilities: h.deviceCapabilities, loading: false }),
  prefetchDeviceCapabilities: vi.fn(),
}));

vi.mock('@/state/newMakerDraft', async (original) => {
  const actual = await original<typeof import('@/state/newMakerDraft')>();
  return { ...actual, getDraft: () => {
    const draft = actual.getDraft();
    return { ...draft, lastByVendor: { ...draft.lastByVendor, codex: { ...draft.lastByVendor.codex, model: 'claude-fable-5-1' } } };
  } };
});

const noOp = () => {};
const api: typeof window.electronAPI = new Proxy({} as typeof window.electronAPI, { get: (_obj, key) => {
  if (key === 'setModel') return h.setModel;
  if (key === 'setGoal') return h.setGoal;
  if (key === 'cleanupCachedImages') return h.cleanupCachedImages;
  if (key === 'setPlanMode') return h.setPlanMode;
  if (key === 'onDesktopCommandTriggered') return (listener: DesktopCommandListener) => {
    h.desktopCommands.add(listener);
    return () => { h.desktopCommands.delete(listener); };
  };
  if (key === 'setThinkingEnabled') return h.setThinkingEnabled;
  if (key === 'switchSessionAgent') return h.switchSessionAgent;
  if (key === 'subscriptionAccounts' && h.subscriptionAccounts) return h.subscriptionAccounts;
  if (key === 'mcpApps') return h.providerCall;
  if (key === 'listSync') return () => ({ ghosts: [] });
  if (key === 'getDataSnapshot') return () => { throw new Error('test bridge unavailable'); };
  if (key === 'setGlobalShortcut') return () => Promise.resolve({ ok: true });
  if (key === 'platform') return h.platform;
  if (key === 'hostClientMode') return h.hostClientMode;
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
function resetToasts() {
  toast.dismissAll();
  getToastSnapshot().splice(0).forEach((item) => item.onClose?.());
  expect(getToastSnapshot()).toEqual([]);
}

beforeEach(() => { resetToasts(); h.platform = 'darwin'; h.listening = false; h.voiceDraftText = ''; h.processing = null; h.stop.mockClear(); h.cancel.mockClear(); h.selectEffort = undefined; h.selectEffortChange = undefined; h.selectPermissionMode = undefined; window.electronAPI = api; vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }); });
afterEach(() => { cleanup(); __resetGhostRecentUsageStoreForTest(); clearDraft('queue-shortcut'); clearPromptRecommendationSession('queue-shortcut'); h.remoteProviders = []; h.localProviders = []; h.deviceProviders = []; h.deviceProvidersUnsupported = false; h.deviceCapabilities = null; h.remoteStatus = 'ready'; h.sshCatalogHosts = []; h.sshCodex = undefined; h.setModel.mockReset(); h.confirm.mockReset(); h.ghosts = []; h.showPluginChoices = false; h.atEntries = []; h.providerCall.mockReset(); h.subscriptionAccounts = undefined; h.selectModelConfigure = undefined; h.selectProviderConfigure = undefined; h.selectSessionEngineFilter = undefined; h.selectAgentSwitch = undefined; h.selectPluginEngines = undefined; h.selectPluginEngineSession = undefined; h.selectPickerIdleClose = undefined; h.t = (key) => key; vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const props = {
  sessionId: 'loading-test', initialWorkingDir: '/workspace', runtimeAgentKind: 'codex' as const,
  vendorKey: 'codex' as const, deviceLinkDeviceId: 'test-host', attachmentState: attachments,
  hideRuntimeControls: true, showFolderPicker: false, disableAutofocus: true,
};

describe('goal dialog task ownership', () => {
  const firstTask = 'goal-dialog-task-a';
  const secondTask = 'goal-dialog-task-b';
  const goalProps = { ...props, deviceLinkDeviceId: null, hideRuntimeControls: false, onSend: vi.fn() };

  const requestGoal = (sessionId: string) => act(() => {
    for (const listener of h.desktopCommands) {
      listener({ command: 'goal', goalAction: 'open-dialog', sessionId });
    }
  });

  beforeEach(() => { h.renderRealGoalDialog = true; });
  afterEach(() => {
    h.renderRealGoalDialog = false;
    h.setGoal.mockReset();
    h.cleanupCachedImages.mockClear();
    h.desktopCommands.clear();
    clearDraft(firstTask);
    clearDraft(secondTask);
  });

  it('closes an unsubmitted dialog rather than reusing its objective in another task', async () => {
    const view = render(<ChatInput {...goalProps} sessionId={firstTask} />);
    requestGoal(firstTask);
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'Objective for task A' } });
    view.rerender(<ChatInput {...goalProps} sessionId={secondTask} />);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(h.setGoal).not.toHaveBeenCalled();
    requestGoal(secondTask);
    expect((within(await screen.findByRole('alertdialog')).getByRole('textbox') as HTMLTextAreaElement).value).toBe('');
  });

  it('does not clear task B draft when the normal goal reply for task A arrives late', async () => {
    let complete!: () => void;
    const pending = new Promise<void>(resolve => { complete = resolve; });
    h.setGoal.mockReturnValueOnce(pending);
    const view = render(<ChatInput {...goalProps} sessionId={firstTask} />);
    await waitFor(() => expect(h.editor).not.toBeNull());
    requestGoal(firstTask);
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'Objective for task A' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'goal.newGoalDialog.start' }));
    expect(h.setGoal).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: firstTask, objective: 'Objective for task A' }));
    view.rerender(<ChatInput {...goalProps} sessionId={secondTask} />);
    act(() => { h.editor!.commands.setContent('Unsubmitted draft belonging to task B'); });
    await act(async () => { complete(); await pending; });
    expect(h.editor!.getText()).toBe('Unsubmitted draft belonging to task B');
    expect(h.setGoal).toHaveBeenCalledOnce();
  });

  it('preserves a new dialog and draft after leaving and returning to the earlier task', async () => {
    let complete!: () => void;
    const pending = new Promise<void>(resolve => { complete = resolve; });
    h.setGoal.mockReturnValueOnce(pending);
    const view = render(<ChatInput {...goalProps} sessionId={firstTask} />);
    await waitFor(() => expect(h.editor).not.toBeNull());
    requestGoal(firstTask);
    const previous = await screen.findByRole('alertdialog');
    fireEvent.change(within(previous).getByRole('textbox'), { target: { value: 'Earlier goal' } });
    fireEvent.click(within(previous).getByRole('button', { name: 'goal.newGoalDialog.start' }));
    view.rerender(<ChatInput {...goalProps} sessionId={secondTask} />);
    view.rerender(<ChatInput {...goalProps} sessionId={firstTask} />);
    act(() => { h.editor!.commands.setContent('New draft after returning'); });
    requestGoal(firstTask);
    const current = within(await screen.findByRole('alertdialog')).getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(current, { target: { value: 'New goal after returning' } });
    await act(async () => { complete(); await pending; });
    expect(screen.queryByRole('alertdialog')).not.toBeNull();
    expect(current.value).toBe('New goal after returning');
    expect(h.editor!.getText()).toBe('New draft after returning');
    expect(h.setGoal).toHaveBeenCalledOnce();
  });

  it('still consumes the source draft when the same task goal succeeds', async () => {
    h.setGoal.mockResolvedValueOnce(undefined);
    render(<ChatInput {...goalProps} sessionId={firstTask} />);
    await waitFor(() => expect(h.editor).not.toBeNull());
    act(() => { h.editor!.commands.setContent('Persist until the goal succeeds'); });
    requestGoal(firstTask);
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).queryByText('goal.newGoalDialog.attachmentsNotIncluded')).toBeNull();
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'Objective for task A' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'goal.newGoalDialog.start' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(h.editor!.getText()).toBe('');
    expect(getComposerDraft(firstTask)).toBeUndefined();
    expect(h.setGoal).toHaveBeenCalledOnce();
  });

  it('preserves attachments, cached images, and browser comments when creating a goal from the composer', async () => {
    h.setGoal.mockResolvedValueOnce(undefined);
    const imageUrl = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    const commentShotUrl = `cindy-media://blobs/${'b'.repeat(64)}.png`;
    const imageAttachment = {
      id: 'att-img',
      name: 'design.png',
      path: 'clipboard://design.png',
      url: imageUrl,
      ext: '.png',
      size: 128,
      category: 'image' as const,
      mimeType: 'image/png',
    };
    const pdfAttachment = {
      id: 'att-pdf',
      name: 'spec.pdf',
      path: '/workspace/spec.pdf',
      ext: '.pdf',
      size: 256,
      category: 'pdf' as const,
      mimeType: 'application/pdf',
    };
    const comment = {
      id: 'comment-1',
      markerNumber: 1,
      pageUrl: 'https://example.com/page',
      comment: 'Fix the header spacing',
      target: {
        kind: 'region' as const,
        point: { x: 10, y: 20 },
        viewport: { width: 1200, height: 800 },
        region: null,
        selectedText: null,
        immediate: false,
        targetTag: '',
        targetLabel: '',
        targetRole: '',
        targetSelector: '',
        targetPath: '',
        nearbyText: '',
        themeVariant: 'light' as const,
        designBaseline: null,
        markerNumber: 1,
      },
      screenshot: {
        id: 'comment-shot-1',
        name: 'comment-shot.png',
        path: 'clipboard://comment-shot.png',
        url: commentShotUrl,
        ext: '.png',
        size: 64,
        category: 'image' as const,
        mimeType: 'image/png',
      },
    };
    saveComposerDraft(firstTask, {
      text: plainTextToTiptapDoc('Follow the attached design'),
      attachments: [imageAttachment, pdfAttachment],
      browserComments: [comment],
    });
    function Harness() {
      const attachmentState = useAttachments(firstTask, firstTask);
      return <ChatInput {...goalProps} sessionId={firstTask} attachmentState={attachmentState} />;
    }
    render(<Harness />);
    await waitFor(() => expect(h.editor).not.toBeNull());
    await waitFor(() => expect(screen.getByText('spec.pdf')).toBeTruthy());
    expect(screen.getByText('Fix the header spacing')).toBeTruthy();

    requestGoal(firstTask);
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('goal.newGoalDialog.attachmentsNotIncluded')).toBeTruthy();
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'Follow the attached design' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'goal.newGoalDialog.start' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(h.setGoal).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ sessionId: firstTask, objective: 'Follow the attached design' }),
    );
    expect(h.editor!.getText()).toBe('');
    expect(h.cleanupCachedImages).not.toHaveBeenCalled();
    expect(screen.getByText('spec.pdf')).toBeTruthy();
    expect(screen.getByText('Fix the header spacing')).toBeTruthy();
    const persisted = getComposerDraft(firstTask);
    expect(persisted?.text).toBeNull();
    expect(persisted?.attachments.map((file) => file.id)).toEqual(['att-img', 'att-pdf']);
    expect(persisted?.browserComments?.map((item) => item.id)).toEqual(['comment-1']);
  });
});

it('opens the IM takeover recovery picker without exposing a composer or sending a message', async () => {
  const onSend = vi.fn();
  const closed = vi.fn();
  const sessionId = 'takeover-model-recovery';
  h.localProviders = [sshNativeCodexProvider([sshModel('gpt-6-astra')])];
  h.renderRealModelSelector = true;
  try {
    const view = render(<ChatInput {...props} sessionId={sessionId} initialModel="gpt-6-astra"
      initialProviderId="openai" deviceLinkDeviceId={null} hideRuntimeControls={false}
      modelPickerOnly modelPickerRequest={1} onModelPickerIdleClose={closed} onSend={onSend} />);
    const trigger = view.container.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!;
    await waitFor(() => expect(trigger?.getAttribute('aria-expanded')).toBe('true'));
    expect(view.container.querySelector('[data-chat-input-root], [contenteditable="true"]')).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(closed).toHaveBeenCalledTimes(1));
    expect(onSend).not.toHaveBeenCalled();
  } finally {
    cleanup();
    h.renderRealModelSelector = false;
  }
});

it('notifies recovery after a model-only picker applies a replacement model', async () => {
  const onModelPickerSelectionApplied = vi.fn();
  const sessionId = 'takeover-model-recovery-selection';
  h.localProviders = [sshNativeCodexProvider([sshModel('old-model'), sshModel('safe-model')])];
  h.setModel.mockResolvedValue({ deferred: false, superseded: false });
  render(<ChatInput {...props} sessionId={sessionId} initialModel="old-model"
    initialProviderId="openai" deviceLinkDeviceId={null} hideRuntimeControls={false}
    modelPickerOnly modelPickerRequest={1} onModelPickerSelectionApplied={onModelPickerSelectionApplied}
    onSend={vi.fn()} />);
  await waitFor(() => expect(h.selectModel).toBeTypeOf('function'));
  await act(async () => {
    expect(await h.selectModel!('safe-model')).not.toBe(false);
  });
  expect(onModelPickerSelectionApplied).toHaveBeenCalledExactlyOnceWith({
    requestNonce: 1,
    directSelectionApplied: true,
  });
});

describe('ordinary composer model picker recovery selection forwarding', () => {
  const anthropicProvider = (): ProviderView => ({
    ...buildUserProvider({
      id: 'anthropic-recovery-test',
      name: 'Anthropic Recovery',
      runtimes: {
        'claude-code': {
          baseUrl: 'https://api.anthropic.com',
          models: [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
        },
      },
    }, { modelRegistry: BUNDLED_CATALOG.modelRegistry }),
    connected: true,
  });

  it('forwards requestNonce and staged revision across all picker switch paths after openRequest is consumed', async () => {
    const onModelPickerSelectionApplied = vi.fn();
    const sessionId = 'ordinary-recovery-paths';
    const openai = sshNativeCodexProvider([sshModel('gpt-5.4'), sshModel('gpt-5.5')]);
    const anthropic = anthropicProvider();
    h.localProviders = [openai, anthropic];
    const pluginSelect = vi.fn(async (_sel: unknown, opts?: { onSwitchStaged?: (revision: number) => void }) => {
      opts?.onSwitchStaged?.(45);
      return true;
    });
    const view = render(
      <ChatInput
        {...props}
        sessionId={sessionId}
        sessionOrcaRole={null}
        initialModel="gpt-5.4"
        initialProviderId="openai"
        deviceLinkDeviceId={null}
        hideRuntimeControls={false}
        modelPickerRequest={1}
        onModelPickerSelectionApplied={onModelPickerSelectionApplied}
        pluginEngines={{ engines: [], active: null, onSelect: pluginSelect }}
        onSend={vi.fn()}
      />,
    );
    try {
      await waitFor(() => expect(h.selectSessionEngineFilter).toBeDefined());
      view.rerender(
        <ChatInput
          {...props}
          sessionId={sessionId}
          sessionOrcaRole={null}
          initialModel="gpt-5.4"
          initialProviderId="openai"
          deviceLinkDeviceId={null}
          hideRuntimeControls={false}
          modelPickerRequest={0}
          onModelPickerSelectionApplied={onModelPickerSelectionApplied}
          pluginEngines={{ engines: [], active: null, onSelect: pluginSelect }}
          onSend={vi.fn()}
        />,
      );

      h.switchSessionAgent.mockResolvedValueOnce({
        switched: false, agentKind: 'claude-code', model: 'claude-sonnet-4-6', engineReady: true,
        deferred: true, pendingSwitchRevision: 11,
      });
      await act(async () => {
        expect(await h.selectSessionEngineFilter!.onCrossEngineSelect({
          targetAgent: 'claude-code',
          providerId: anthropic.id,
          modelId: 'claude-sonnet-4-6',
          effort: '',
        })).toBe(true);
      });
      expect(onModelPickerSelectionApplied).toHaveBeenLastCalledWith({
        requestNonce: 1,
        expectedSwitchRevision: 11,
      });

      view.rerender(
        <ChatInput
          {...props}
          sessionId={sessionId}
          sessionOrcaRole={null}
          initialModel="gpt-5.4"
          initialProviderId="openai"
          deviceLinkDeviceId={null}
          hideRuntimeControls={false}
          modelPickerRequest={3}
          onModelPickerSelectionApplied={onModelPickerSelectionApplied}
          pluginEngines={{ engines: [], active: null, onSelect: pluginSelect }}
          onSend={vi.fn()}
        />,
      );
      await act(async () => {
        expect(await h.selectPluginEngines!.onSelect({
          providerId: 'acp-plugin:demo@xai',
          modelId: 'grok-4',
        })).toBe(true);
      });
      expect(onModelPickerSelectionApplied).toHaveBeenLastCalledWith({
        requestNonce: 3,
        expectedSwitchRevision: 45,
      });

      act(() => {
        makerChatStore.clearAgentSwitchIntent(sessionId);
      });
      view.rerender(
        <ChatInput
          {...props}
          sessionId={sessionId}
          sessionOrcaRole={null}
          initialModel="gpt-5.4"
          initialProviderId="openai"
          deviceLinkDeviceId={null}
          hideRuntimeControls={false}
          modelPickerRequest={4}
          onModelPickerSelectionApplied={onModelPickerSelectionApplied}
          pluginEngines={{ engines: [], active: null, onSelect: pluginSelect }}
          onSend={vi.fn()}
        />,
      );
      h.switchSessionAgent.mockResolvedValueOnce({
        switched: false, agentKind: 'codex', model: 'gpt-5.5', engineReady: true,
        deferred: true, pendingSwitchRevision: 44,
      });
      await act(async () => {
        expect(await h.selectModel!('gpt-5.5')).not.toBe(false);
      });
      expect(onModelPickerSelectionApplied).toHaveBeenLastCalledWith({
        requestNonce: 4,
        expectedSwitchRevision: 44,
      });

      view.rerender(
        <ChatInput
          {...props}
          sessionId={sessionId}
          sessionOrcaRole={null}
          initialModel="gpt-5.4"
          initialProviderId="openai"
          deviceLinkDeviceId={null}
          hideRuntimeControls={false}
          modelPickerRequest={5}
          onModelPickerSelectionApplied={onModelPickerSelectionApplied}
          pluginEngines={{ engines: [], active: null, onSelect: pluginSelect }}
          onSend={vi.fn()}
        />,
      );
      h.switchSessionAgent.mockResolvedValueOnce({
        switched: false, agentKind: 'codex', model: 'gpt-5.5', engineReady: true,
        deferred: true, pendingSwitchRevision: 55,
      });
      await act(async () => {
        expect(await h.selectProvider!('openai', 'gpt-5.5')).not.toBe(false);
      });
      expect(onModelPickerSelectionApplied).toHaveBeenLastCalledWith({
        requestNonce: 5,
        expectedSwitchRevision: 55,
      });

      const prevElectronApi = window.electronAPI;
      window.electronAPI = new Proxy(api, {
        get: (target, key) =>
          key === 'deviceLink'
            ? new Proxy(api.deviceLink, {
                get: (dlTarget, dlKey) =>
                  dlKey === 'invoke'
                    ? (_deviceId: string, channel: string, args: unknown[]) =>
                        channel === 'maker:switch-session-agent'
                          ? h.switchSessionAgent(...args)
                          : Promise.resolve(undefined)
                    : Reflect.get(dlTarget, dlKey),
              })
            : Reflect.get(target, key),
      });
      try {
        h.deviceProvidersUnsupported = true;
        h.deviceCapabilities = {
          supportsSessionAgentSwitch: true,
          supportsSessionAgentSwitchCas: true,
        } as AgentCapabilities;
        view.rerender(
          <ChatInput
            {...props}
            sessionId={sessionId}
            sessionOrcaRole={null}
            initialModel="gpt-5.4"
            initialProviderId="openai"
            deviceLinkDeviceId="peer-host"
            hideRuntimeControls={false}
            modelPickerRequest={6}
            onModelPickerSelectionApplied={onModelPickerSelectionApplied}
            onSend={vi.fn()}
          />,
        );
        await waitFor(() => expect(h.selectAgentSwitch).toBeDefined());
        view.rerender(
          <ChatInput
            {...props}
            sessionId={sessionId}
            sessionOrcaRole={null}
            initialModel="gpt-5.4"
            initialProviderId="openai"
            deviceLinkDeviceId="peer-host"
            hideRuntimeControls={false}
            modelPickerRequest={0}
            onModelPickerSelectionApplied={onModelPickerSelectionApplied}
            onSend={vi.fn()}
          />,
        );
        h.switchSessionAgent.mockResolvedValueOnce({
          switched: false, agentKind: 'claude-code', model: 'claude-sonnet-4-6', engineReady: true,
          deferred: true, pendingSwitchRevision: 22,
        });
        await act(async () => {
          expect(await h.selectAgentSwitch!.onSwitch('claude-code', 'claude-sonnet-4-6', anthropic.id)).toBe(true);
        });
        expect(onModelPickerSelectionApplied).toHaveBeenLastCalledWith({
          requestNonce: 6,
          expectedSwitchRevision: 22,
        });
      } finally {
        window.electronAPI = prevElectronApi;
      }
    } finally {
      makerChatStore.clearAgentSwitchIntent(sessionId);
    }
  });

  it('forwards directSelectionApplied when an ordinary task switches immediately without a staged revision', async () => {
    const onModelPickerSelectionApplied = vi.fn();
    const sessionId = 'ordinary-immediate-switch';
    const openai = sshNativeCodexProvider([sshModel('gpt-5.4'), sshModel('gpt-5.5')]);
    const anthropic = anthropicProvider();
    h.localProviders = [openai, anthropic];
    const renderWith = (modelPickerRequest: number) => (
      <ChatInput
        {...props}
        sessionId={sessionId}
        sessionOrcaRole={null}
        initialModel="gpt-5.4"
        initialProviderId="openai"
        deviceLinkDeviceId={null}
        hideRuntimeControls={false}
        modelPickerRequest={modelPickerRequest}
        onModelPickerSelectionApplied={onModelPickerSelectionApplied}
        onSend={vi.fn()}
      />
    );
    const view = render(renderWith(1));
    try {
      await waitFor(() => expect(h.selectSessionEngineFilter).toBeDefined());
      view.rerender(renderWith(0));

      h.switchSessionAgent.mockResolvedValueOnce({
        switched: true, agentKind: 'claude-code', model: 'claude-sonnet-4-6', engineReady: true,
      });
      view.rerender(renderWith(2));
      await act(async () => {
        expect(await h.selectSessionEngineFilter!.onCrossEngineSelect({
          targetAgent: 'claude-code',
          providerId: anthropic.id,
          modelId: 'claude-sonnet-4-6',
          effort: '',
        })).toBe(true);
      });
      expect(onModelPickerSelectionApplied).toHaveBeenLastCalledWith({
        requestNonce: 2,
        directSelectionApplied: true,
      });

      act(() => {
        makerChatStore.clearAgentSwitchIntent(sessionId);
      });
      h.switchSessionAgent.mockResolvedValueOnce({
        switched: true, agentKind: 'codex', model: 'gpt-5.5', engineReady: true,
      });
      view.rerender(renderWith(3));
      await act(async () => {
        expect(await h.selectModel!('gpt-5.5')).not.toBe(false);
      });
      expect(onModelPickerSelectionApplied).toHaveBeenLastCalledWith({
        requestNonce: 3,
        directSelectionApplied: true,
      });

      act(() => {
        makerChatStore.clearAgentSwitchIntent(sessionId);
      });
      h.switchSessionAgent.mockResolvedValueOnce({
        switched: true, agentKind: 'codex', model: 'gpt-5.5', engineReady: true,
      });
      view.rerender(renderWith(4));
      await act(async () => {
        expect(await h.selectProvider!('openai', 'gpt-5.5')).not.toBe(false);
      });
      expect(onModelPickerSelectionApplied).toHaveBeenLastCalledWith({
        requestNonce: 4,
        directSelectionApplied: true,
      });
    } finally {
      makerChatStore.clearAgentSwitchIntent(sessionId);
    }
  });

  it('reports a same-engine reselect as applied only when setModel is not deferred', async () => {
    const onModelPickerSelectionApplied = vi.fn();
    const sessionId = 'ordinary-same-engine-reselect';
    h.localProviders = [sshNativeCodexProvider([sshModel('gpt-5.4'), sshModel('gpt-5.5')])];
    const renderWith = (modelPickerRequest: number) => (
      <ChatInput
        {...props}
        sessionId={sessionId}
        sessionOrcaRole={null}
        initialModel="gpt-5.4"
        initialProviderId="openai"
        deviceLinkDeviceId={null}
        hideRuntimeControls={false}
        modelPickerRequest={modelPickerRequest}
        onModelPickerSelectionApplied={onModelPickerSelectionApplied}
        onSend={vi.fn()}
      />
    );
    const view = render(renderWith(1));
    try {
      await waitFor(() => expect(h.selectModel).toBeTypeOf('function'));
      view.rerender(renderWith(2));
      h.switchSessionAgent.mockResolvedValueOnce({
        switched: false, agentKind: 'codex', model: 'gpt-5.5', engineReady: true, sameEngineRevision: 7,
      });
      h.setModel.mockResolvedValueOnce({ deferred: true, superseded: false });
      await act(async () => {
        expect(await h.selectModel!('gpt-5.5')).not.toBe(false);
      });
      expect(onModelPickerSelectionApplied).toHaveBeenLastCalledWith({ requestNonce: 2 });

      view.rerender(renderWith(3));
      h.switchSessionAgent.mockResolvedValueOnce({
        switched: false, agentKind: 'codex', model: 'gpt-5.5', engineReady: true, sameEngineRevision: 8,
      });
      h.setModel.mockResolvedValueOnce({ deferred: false, superseded: false });
      await act(async () => {
        expect(await h.selectModel!('gpt-5.5')).not.toBe(false);
      });
      expect(onModelPickerSelectionApplied).toHaveBeenLastCalledWith({
        requestNonce: 3,
        directSelectionApplied: true,
      });
    } finally {
      makerChatStore.clearAgentSwitchIntent(sessionId);
    }
  });

  it('does not trigger recovery on configure actions, manual switches, idle close, or session change', async () => {
    const onModelPickerSelectionApplied = vi.fn();
    const onModelPickerIdleClose = vi.fn();
    const sessionA = 'ordinary-recovery-guards-a';
    const sessionB = 'ordinary-recovery-guards-b';
    const openai = sshNativeCodexProvider([sshModel('gpt-5.4'), sshModel('gpt-5.5')]);
    const anthropic = anthropicProvider();
    h.localProviders = [openai, anthropic];
    h.setModel.mockResolvedValue({ deferred: false, superseded: false });
    const pluginSelect = vi.fn(async (_sel: unknown, opts?: { onSwitchStaged?: (revision: number) => void }) => {
      opts?.onSwitchStaged?.(88);
      return true;
    });
    const view = render(
      <ChatInput
        {...props}
        sessionId={sessionA}
        sessionOrcaRole={null}
        initialModel="gpt-5.4"
        initialProviderId="openai"
        deviceLinkDeviceId={null}
        hideRuntimeControls={false}
        modelPickerRequest={0}
        onModelPickerSelectionApplied={onModelPickerSelectionApplied}
        onModelPickerIdleClose={onModelPickerIdleClose}
        pluginEngines={{ engines: [], active: null, onSelect: pluginSelect }}
        onSend={vi.fn()}
      />,
    );
    try {
      await waitFor(() => expect(h.selectSessionEngineFilter).toBeDefined());
      await act(async () => {
        await h.selectModel!('gpt-5.5');
      });
      expect(onModelPickerSelectionApplied).not.toHaveBeenCalled();

      view.rerender(
        <ChatInput
          {...props}
          sessionId={sessionA}
          sessionOrcaRole={null}
          initialModel="gpt-5.4"
          initialProviderId="openai"
          deviceLinkDeviceId={null}
          hideRuntimeControls={false}
          modelPickerRequest={1}
          onModelPickerSelectionApplied={onModelPickerSelectionApplied}
          onModelPickerIdleClose={onModelPickerIdleClose}
          pluginEngines={{ engines: [], active: null, onSelect: pluginSelect }}
          onSend={vi.fn()}
        />,
      );
      view.rerender(
        <ChatInput
          {...props}
          sessionId={sessionA}
          sessionOrcaRole={null}
          initialModel="gpt-5.4"
          initialProviderId="openai"
          deviceLinkDeviceId={null}
          hideRuntimeControls={false}
          modelPickerRequest={0}
          onModelPickerSelectionApplied={onModelPickerSelectionApplied}
          onModelPickerIdleClose={onModelPickerIdleClose}
          pluginEngines={{ engines: [], active: null, onSelect: pluginSelect }}
          onSend={vi.fn()}
        />,
      );
      h.switchSessionAgent.mockResolvedValueOnce({
        switched: false, agentKind: 'claude-code', model: 'claude-sonnet-4-6', engineReady: true,
        deferred: true, pendingSwitchRevision: 7,
      });
      await act(async () => {
        await h.selectSessionEngineFilter!.onCrossEngineConfigure?.({
          targetAgent: 'claude-code',
          providerId: anthropic.id,
          modelId: 'claude-sonnet-4-6',
          effort: '',
        });
        await h.selectModelConfigure?.('gpt-5.5');
        await h.selectProviderConfigure?.('openai', 'gpt-5.5');
        await h.selectPluginEngines?.onSelectConfigure?.({
          providerId: 'acp-plugin:demo@xai',
          modelId: 'grok-4',
          effort: 'high',
        });
      });
      expect(pluginSelect).toHaveBeenCalledExactlyOnceWith({
        providerId: 'acp-plugin:demo@xai',
        modelId: 'grok-4',
        effort: 'high',
      });
      expect(onModelPickerSelectionApplied).not.toHaveBeenCalled();

      act(() => {
        h.selectPickerIdleClose?.();
      });
      expect(onModelPickerIdleClose).toHaveBeenLastCalledWith({
        hasPendingSelection: false,
        requestNonce: 1,
      });
      await act(async () => {
        await h.selectModel!('gpt-5.5');
      });
      expect(onModelPickerSelectionApplied).not.toHaveBeenCalled();

      view.rerender(
        <ChatInput
          {...props}
          sessionId={sessionA}
          sessionOrcaRole={null}
          initialModel="gpt-5.4"
          initialProviderId="openai"
          deviceLinkDeviceId={null}
          hideRuntimeControls={false}
          modelPickerRequest={2}
          onModelPickerSelectionApplied={onModelPickerSelectionApplied}
          onModelPickerIdleClose={onModelPickerIdleClose}
          onSend={vi.fn()}
        />,
      );
      view.rerender(
        <ChatInput
          {...props}
          sessionId={sessionB}
          sessionOrcaRole={null}
          initialModel="gpt-5.4"
          initialProviderId="openai"
          deviceLinkDeviceId={null}
          hideRuntimeControls={false}
          modelPickerRequest={0}
          onModelPickerSelectionApplied={onModelPickerSelectionApplied}
          onModelPickerIdleClose={onModelPickerIdleClose}
          onSend={vi.fn()}
        />,
      );
      await act(async () => {
        await h.selectModel!('gpt-5.5');
      });
      expect(onModelPickerSelectionApplied).not.toHaveBeenCalled();
    } finally {
      makerChatStore.clearAgentSwitchIntent(sessionA);
      makerChatStore.clearAgentSwitchIntent(sessionB);
    }
  });

  it('preserves pending recovery on failed switch and reports hasPendingSelection on sync close', async () => {
    const onModelPickerSelectionApplied = vi.fn();
    const onModelPickerIdleClose = vi.fn();
    const sessionId = 'ordinary-recovery-inflight';
    const openai = sshNativeCodexProvider([sshModel('gpt-5.4'), sshModel('gpt-5.5')]);
    const anthropic = anthropicProvider();
    h.localProviders = [openai, anthropic];
    render(
      <ChatInput
        {...props}
        sessionId={sessionId}
        sessionOrcaRole={null}
        initialModel="gpt-5.4"
        initialProviderId="openai"
        deviceLinkDeviceId={null}
        hideRuntimeControls={false}
        modelPickerRequest={9}
        onModelPickerSelectionApplied={onModelPickerSelectionApplied}
        onModelPickerIdleClose={onModelPickerIdleClose}
        onSend={vi.fn()}
      />,
    );
    try {
      await waitFor(() => expect(h.selectSessionEngineFilter).toBeDefined());
      h.switchSessionAgent.mockRejectedValueOnce(new Error('temporary failure'));
      await act(async () => {
        expect(await h.selectSessionEngineFilter!.onCrossEngineSelect({
          targetAgent: 'claude-code',
          providerId: anthropic.id,
          modelId: 'claude-sonnet-4-6',
          effort: '',
        })).toBe(false);
      });
      expect(onModelPickerSelectionApplied).not.toHaveBeenCalled();

      let resolveSwitch: ((value: unknown) => void) | undefined;
      h.switchSessionAgent.mockImplementationOnce(
        () => new Promise((resolve) => { resolveSwitch = resolve; }),
      );
      let selectionPromise!: Promise<void | boolean>;
      act(() => {
        selectionPromise = Promise.resolve(
          h.selectSessionEngineFilter!.onCrossEngineSelect({
            targetAgent: 'claude-code',
            providerId: anthropic.id,
            modelId: 'claude-sonnet-4-6',
            effort: '',
          }),
        );
        h.selectPickerIdleClose?.();
      });
      expect(onModelPickerIdleClose).toHaveBeenCalledExactlyOnceWith({
        hasPendingSelection: true,
        requestNonce: 9,
      });
      await waitFor(() => expect(resolveSwitch).toBeTypeOf('function'));
      await act(async () => {
        resolveSwitch!({
          switched: false, agentKind: 'claude-code', model: 'claude-sonnet-4-6', engineReady: true,
          deferred: true, pendingSwitchRevision: 77,
        });
        expect(await selectionPromise).toBe(true);
      });
      expect(onModelPickerSelectionApplied).toHaveBeenCalledExactlyOnceWith({
        requestNonce: 9,
        expectedSwitchRevision: 77,
      });
    } finally {
      makerChatStore.clearAgentSwitchIntent(sessionId);
    }
  });

  it('forwards directSelectionApplied for pluginEngineSession.onSelectModel and skips configure actions', async () => {
    const onModelPickerSelectionApplied = vi.fn();
    const sessionId = 'ordinary-recovery-plugin-session';
    const onSelectModel = vi.fn(
      async (_modelId: string, _effort?: string, _fastMode?: boolean | 'ultrafast', opts?: { onSelectionApplied?: () => void }) => {
        opts?.onSelectionApplied?.();
        return true;
      },
    );
    const pluginEngineSession = {
      providerId: 'acp-plugin:demo@xai',
      engine: null,
      engineName: 'Grok',
      modelId: 'grok-3',
      onSelectModel,
    };
    const view = render(
      <ChatInput
        {...props}
        sessionId={sessionId}
        sessionOrcaRole={null}
        initialModel="grok-3"
        initialProviderId="acp-plugin:demo@xai"
        deviceLinkDeviceId={null}
        hideRuntimeControls={false}
        modelPickerRequest={12}
        onModelPickerSelectionApplied={onModelPickerSelectionApplied}
        pluginEngineSession={pluginEngineSession}
        onSend={vi.fn()}
      />,
    );
    await waitFor(() => expect(h.selectPluginEngineSession).toBeDefined());
    view.rerender(
      <ChatInput
        {...props}
        sessionId={sessionId}
        sessionOrcaRole={null}
        initialModel="grok-3"
        initialProviderId="acp-plugin:demo@xai"
        deviceLinkDeviceId={null}
        hideRuntimeControls={false}
        modelPickerRequest={0}
        onModelPickerSelectionApplied={onModelPickerSelectionApplied}
        pluginEngineSession={pluginEngineSession}
        onSend={vi.fn()}
      />,
    );

    await act(async () => {
      await h.selectPluginEngineSession!.onSelectModelConfigure?.('grok-4', 'high');
    });
    expect(onModelPickerSelectionApplied).not.toHaveBeenCalled();

    await act(async () => {
      expect(await h.selectPluginEngineSession!.onSelectModel('grok-4', 'high')).toBe(true);
    });
    expect(onModelPickerSelectionApplied).toHaveBeenCalledExactlyOnceWith({
      requestNonce: 12,
      directSelectionApplied: true,
    });
  });
});

it.each(['reopen', 'browser comment', 'confirmed edit', 'rejected edit', 'remote push'] as const)(
  'keeps the staged copy out of the mounted editor and ordinary saves: %s', async action => {
    const key = 'staging-only-' + action.replaceAll(' ', '-');
    const owner = 'staging-only-owner';
    const storageKey = 'cindy.localComposerDraftReplay.v1:owner:' + owner + ':' + key;
    const previousOwner = getDataOwnerGeneration();
    const hostRecord = { sessionKey: key, text: 'A', attachments: [], revision: 5, updatedAt: 100 };
    const list = vi.fn(async () => ({ drafts: [hostRecord], revision: 5 }));
    const mutate = vi.fn(async (mutation: { op?: string; text?: string; richDoc?: object }) => action === 'confirmed edit'
      ? { applied: true, revision: 6, draft: { ...hostRecord, text: mutation.text ?? '', richDocText: mutation.text ?? '', richDoc: mutation.richDoc, revision: 6 } }
      : { applied: false, revision: 5, draft: hostRecord });
    let changed: ((event: unknown) => void) | undefined;
    const composerDraft = { list, mutate, onChanged(listener: (event: unknown) => void) { changed = listener; return noOp; } };
    window.electronAPI = new Proxy(api, { get: (target, name) =>
      name === 'composerDraft' ? composerDraft : Reflect.get(target, name) });
    localStorage.setItem(storageKey, JSON.stringify({ v: 1, text: plainTextToTiptapDoc('B'), updatedAt: Date.now() }));
    vi.useFakeTimers();
    setDataOwnerGeneration(owner);
    try {
      await act(async () => { setComposerDraftOwner(owner); });
      render(<ChatInput {...props} sessionId={key} draftKey={key} deviceLinkDeviceId={undefined} onSend={vi.fn()} />);
      h.editor!.view.setProps({ handleScrollToSelection: () => true });
      expect(h.editor!.getText()).toBe('A');
      if (action === 'browser comment') {
        act(() => appendBrowserCommentToDraft(key, {
          id: 'test-comment', markerNumber: 1, pageUrl: 'https://example.com', comment: 'Only an annotation',
          target: { kind: 'region', point: { x: 1, y: 1 }, viewport: { width: 100, height: 100 }, region: null,
            selectedText: null, immediate: false, targetTag: '', targetLabel: '', targetRole: '', targetSelector: '',
            targetPath: '', nearbyText: '', themeVariant: 'light', designBaseline: null, markerNumber: 1 },
          screenshot: { id: 'test-shot', name: 'test.png', path: 'clipboard://test-shot', mimeType: 'image/png', ext: '.png', size: 1, category: 'image' },
        }));
        expect(getComposerDraft(key)?.browserComments?.[0]?.id).toBe('test-comment');
      } else if (action === 'confirmed edit' || action === 'rejected edit') {
        act(() => { h.editor!.commands.setContent('C'); });
      } else if (action === 'remote push') {
        const draft = { ...hostRecord, text: 'D', revision: 6, updatedAt: Date.now() };
        act(() => changed?.({ ...draft, op: 'setText', sourceDeviceId: 'other-device', draft }));
      }
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      if (action === 'confirmed edit' || action === 'rejected edit') {
        expect(mutate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ op: 'setText', text: 'C', baseRevision: 5 }),
          { dataOwnerId: owner, ownerGeneration: getDataOwnerGeneration().generation });
      } else if (action === 'browser comment') {
        expect(mutate).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ op: 'setBrowserComments', sessionKey: key }),
          { dataOwnerId: owner, ownerGeneration: getDataOwnerGeneration().generation },
        );
        expect(mutate.mock.calls.some(([call]) => call.op === 'setText')).toBe(false);
      } else {
        expect(mutate).not.toHaveBeenCalled();
      }
      const staged = localStorage.getItem(storageKey);
      if (action === 'confirmed edit') expect(staged).toBeNull();
      else expect(JSON.parse(staged!).text).toEqual(plainTextToTiptapDoc(action === 'rejected edit' ? 'C' : 'B'));
      if (action === 'remote push') expect(h.editor!.getText()).toBe('D');
    } finally {
      cleanup();
      resetComposerDraftSyncForTest();
      localStorage.removeItem(storageKey);
      setComposerDraftOwner(previousOwner.dataOwnerId);
      setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
    }
  },
);

it.each(['before compositionend', 'after compositionend'] as const)(
  'retains the final IME text locally when the host write fails: %s', async timing => {
    const key = 'staging-ime-' + timing.replaceAll(' ', '-');
    const owner = 'staging-ime-owner';
    const storageKey = 'cindy.localComposerDraftReplay.v1:owner:' + owner + ':' + key;
    const previousOwner = getDataOwnerGeneration();
    const hostRecord = { sessionKey: key, text: 'A', attachments: [], revision: 5, updatedAt: 100 };
    const mutate = vi.fn(async () => ({ applied: false, revision: 5, draft: hostRecord }));
    const composerDraft = { list: async () => ({ drafts: [hostRecord], revision: 5 }), mutate, onChanged: () => noOp };
    window.electronAPI = new Proxy(api, { get: (target, name) =>
      name === 'composerDraft' ? composerDraft : Reflect.get(target, name) });
    vi.useFakeTimers();
    setDataOwnerGeneration(owner);
    try {
      await act(async () => { setComposerDraftOwner(owner); });
      render(<ChatInput {...props} sessionId={key} draftKey={key} deviceLinkDeviceId={undefined} onSend={vi.fn()} />);
      h.editor!.view.setProps({ handleScrollToSelection: () => true });
      const dom = h.editor!.view.dom;
      act(() => { dom.dispatchEvent(new Event('compositionstart', { bubbles: true })); });
      act(() => { h.editor!.commands.setContent(plainTextToTiptapDoc('你好')); });
      if (timing === 'after compositionend') act(() => { dom.dispatchEvent(new Event('compositionend', { bubbles: true })); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      if (timing === 'before compositionend') act(() => { dom.dispatchEvent(new Event('compositionend', { bubbles: true })); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      expect(mutate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ op: 'setText', text: '你好', baseRevision: 5 }),
        { dataOwnerId: owner, ownerGeneration: getDataOwnerGeneration().generation });
      const staged = localStorage.getItem(storageKey);
      expect(staged && JSON.parse(staged).text).toEqual(plainTextToTiptapDoc('你好'));
    } finally {
      cleanup();
      resetComposerDraftSyncForTest();
      localStorage.removeItem(storageKey);
      setComposerDraftOwner(previousOwner.dataOwnerId);
      setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
    }
  },
);

it('does not stage or write when an IME composition ends without a text change', async () => {
  const key = 'staging-ime-cancel';
  const owner = 'staging-ime-owner';
  const storageKey = 'cindy.localComposerDraftReplay.v1:owner:' + owner + ':' + key;
  const previousOwner = getDataOwnerGeneration();
  const hostRecord = { sessionKey: key, text: 'A', attachments: [], revision: 5, updatedAt: 100 };
  const mutate = vi.fn(async () => ({ applied: false, revision: 5, draft: hostRecord }));
  const composerDraft = { list: async () => ({ drafts: [hostRecord], revision: 5 }), mutate, onChanged: () => noOp };
  window.electronAPI = new Proxy(api, { get: (target, name) =>
    name === 'composerDraft' ? composerDraft : Reflect.get(target, name) });
  vi.useFakeTimers();
  setDataOwnerGeneration(owner);
  try {
    await act(async () => { setComposerDraftOwner(owner); });
    render(<ChatInput {...props} sessionId={key} draftKey={key} deviceLinkDeviceId={undefined} onSend={vi.fn()} />);
    h.editor!.view.setProps({ handleScrollToSelection: () => true });
    const dom = h.editor!.view.dom;
    act(() => { dom.dispatchEvent(new Event('compositionstart', { bubbles: true })); });
    act(() => { dom.dispatchEvent(new Event('compositionend', { bubbles: true })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(mutate).not.toHaveBeenCalled();
    expect(localStorage.getItem(storageKey)).toBeNull();
  } finally {
    cleanup();
    resetComposerDraftSyncForTest();
    setComposerDraftOwner(previousOwner.dataOwnerId);
    setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
  }
});

const imeStagingKey = (owner: string, key: string) =>
  'cindy.localComposerDraftReplay.v1:owner:' + owner + ':' + key;

function trackStagingWrites(storageKey: string, writes: string[]) {
  const setItem = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, name: string, value: string) {
    if (name === storageKey) writes.push(value);
    return setItem.call(this, name, value);
  });
}

it('opens an empty new task when its editor unmounted before the first send was handed off', () => {
  const key = remoteNewMakerDraftKey('draft-handoff');
  const input = <ChatInput {...props} sessionId={undefined} draftKey={key} deviceLinkDeviceId="draft-handoff" onSend={vi.fn()} />;
  const view = render(input);
  act(() => { h.editor!.commands.setContent('First message'); });
  const submission = captureNewTaskDraftSubmission(key, () => true, () => clearDraftAndNotify(key, { reason: 'sent' }));
  try {
    expect(submission.draft?.text).toEqual(h.editor!.getJSON());
    view.unmount();
    expect(getComposerDraft(key)).not.toBe(submission.draft);
    expect(getComposerDraft(key)?.text).toEqual(submission.draft?.text);
    submission.clearIfUnchanged();
    render(input);
    expect(h.editor!.isEmpty).toBe(true);
  } finally {
    submission.dispose();
    cleanup();
    clearDraft(key);
  }
});

it('clears an inline image new-task draft even if its editor unmounts while submission is in flight', async () => {
  const key = remoteNewMakerDraftKey('draft-inline-spill');
  const url = 'cindy-media://blobs/' + 'a'.repeat(64) + '.png';
  const payload = 'YWFh'.repeat(3 * 1024 * 1024);
  const inlineImage = {
    id: 'inline-shot',
    name: 'shot.png',
    ext: '.png',
    path: 'clipboard://paste',
    mimeType: 'image/png',
    size: payload.length * 0.75,
    category: 'image' as const,
    base64: payload,
  };
  const cacheImageFromBuffer = vi.fn(async () => ({ url }));
  window.electronAPI = new Proxy(api, {
    get: (target, name) => (name === 'cacheImageFromBuffer' ? cacheImageFromBuffer : Reflect.get(target, name)),
  });
  const input = <ChatInput {...props} sessionId={undefined} draftKey={key} deviceLinkDeviceId="draft-inline-spill" onSend={vi.fn()} />;
  const view = render(input);
  saveComposerDraft(key, { text: plainTextToTiptapDoc('First message'), attachments: [inlineImage] });
  const submission = captureNewTaskDraftSubmission(key, () => true, () => clearDraftAndNotify(key, { reason: 'sent' }));
  try {
    view.unmount();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    submission.clearIfUnchanged();
    expect(getComposerDraft(key)).toBeUndefined();
  } finally {
    submission.dispose();
    cleanup();
    clearDraft(key);
  }
});

it('keeps the unconfirmed staging of the composing draft when its own input unmounts', async () => {
  const key = 'staging-ime-unmount-self';
  const owner = 'staging-ime-owner';
  const storageKey = imeStagingKey(owner, key);
  const previousOwner = getDataOwnerGeneration();
  const hostRecord = { sessionKey: key, text: 'A', attachments: [], revision: 5, updatedAt: 100 };
  const mutate = vi.fn(async (mutation: { sessionKey: string }) => ({ applied: false, revision: 5, draft: { ...hostRecord, sessionKey: mutation.sessionKey } }));
  window.electronAPI = new Proxy(api, { get: (target, name) =>
    name === 'composerDraft' ? { list: async () => ({ drafts: [hostRecord], revision: 5 }), mutate, onChanged: () => noOp } : Reflect.get(target, name) });
  localStorage.setItem(storageKey, JSON.stringify({ v: 1, text: plainTextToTiptapDoc('C'), updatedAt: 1 }));
  const stagedWrites: string[] = [];
  trackStagingWrites(storageKey, stagedWrites);
  vi.useFakeTimers();
  setDataOwnerGeneration(owner);
  try {
    await act(async () => { setComposerDraftOwner(owner); });
    const view = render(<ChatInput {...props} sessionId={key} draftKey={key} deviceLinkDeviceId={undefined} onSend={vi.fn()} />);
    h.editor!.view.setProps({ handleScrollToSelection: () => true });
    act(() => { h.editor!.view.dom.dispatchEvent(new Event('compositionstart', { bubbles: true })); });
    act(() => { h.editor!.commands.setContent('ni'); });
    view.unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(JSON.parse(localStorage.getItem(storageKey)!).text).toEqual(plainTextToTiptapDoc('C'));
    expect(stagedWrites.some(raw => JSON.stringify(JSON.parse(raw).text) === JSON.stringify(plainTextToTiptapDoc('ni')))).toBe(false);
  } finally {
    cleanup();
    resetComposerDraftSyncForTest();
    localStorage.removeItem(storageKey);
    setComposerDraftOwner(previousOwner.dataOwnerId);
    setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
  }
});

it('keeps both staged drafts when another task input unmounts during composition', async () => {
  const composingKey = 'staging-ime-sibling-composing';
  const otherKey = 'staging-ime-sibling-other';
  const owner = 'staging-ime-owner';
  const composingStorageKey = imeStagingKey(owner, composingKey);
  const otherStorageKey = imeStagingKey(owner, otherKey);
  const previousOwner = getDataOwnerGeneration();
  const hostRecord = (sessionKey: string) => ({ sessionKey, text: 'A', attachments: [], revision: 5, updatedAt: 100 });
  const mutate = vi.fn(async (mutation: { sessionKey: string; op?: string }) => ({ applied: false, revision: 5, draft: hostRecord(mutation.sessionKey) }));
  window.electronAPI = new Proxy(api, { get: (target, name) =>
    name === 'composerDraft' ? {
      list: async () => ({ drafts: [hostRecord(composingKey), hostRecord(otherKey)], revision: 5 }),
      mutate,
      onChanged: () => noOp,
    } : Reflect.get(target, name) });
  localStorage.setItem(otherStorageKey, JSON.stringify({ v: 1, text: plainTextToTiptapDoc('B'), updatedAt: 1 }));
  vi.useFakeTimers();
  setDataOwnerGeneration(owner);
  try {
    await act(async () => { setComposerDraftOwner(owner); });
    const otherView = render(<ChatInput {...props} sessionId={otherKey} draftKey={otherKey} deviceLinkDeviceId={undefined} onSend={vi.fn()} />);
    const composingView = render(<ChatInput {...props} sessionId={composingKey} draftKey={composingKey} deviceLinkDeviceId={undefined} onSend={vi.fn()} />);
    h.editor!.view.setProps({ handleScrollToSelection: () => true });
    act(() => { h.editor!.view.dom.dispatchEvent(new Event('compositionstart', { bubbles: true })); });
    act(() => { h.editor!.commands.setContent('ni'); });
    otherView.unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(JSON.parse(localStorage.getItem(otherStorageKey)!).text).toEqual(plainTextToTiptapDoc('B'));
    expect(localStorage.getItem(composingStorageKey)).toBeNull();
    act(() => { h.editor!.commands.setContent('你好'); });
    act(() => { h.editor!.view.dom.dispatchEvent(new Event('compositionend', { bubbles: true })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(JSON.parse(localStorage.getItem(composingStorageKey)!).text).toEqual(plainTextToTiptapDoc('你好'));
    composingView.unmount();
  } finally {
    cleanup();
    resetComposerDraftSyncForTest();
    localStorage.removeItem(composingStorageKey);
    localStorage.removeItem(otherStorageKey);
    setComposerDraftOwner(previousOwner.dataOwnerId);
    setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
  }
});

it('stages only the final IME text when compositionend precedes the final DOM update', async () => {
  const key = 'staging-ime-late-dom';
  const owner = 'staging-ime-owner';
  const storageKey = imeStagingKey(owner, key);
  const previousOwner = getDataOwnerGeneration();
  const hostRecord = { sessionKey: key, text: 'A', attachments: [], revision: 5, updatedAt: 100 };
  const mutate = vi.fn(async () => ({ applied: false, revision: 5, draft: hostRecord }));
  window.electronAPI = new Proxy(api, { get: (target, name) =>
    name === 'composerDraft' ? { list: async () => ({ drafts: [hostRecord], revision: 5 }), mutate, onChanged: () => noOp } : Reflect.get(target, name) });
  const stagedWrites: string[] = [];
  trackStagingWrites(storageKey, stagedWrites);
  vi.useFakeTimers();
  setDataOwnerGeneration(owner);
  try {
    await act(async () => { setComposerDraftOwner(owner); });
    render(<ChatInput {...props} sessionId={key} draftKey={key} deviceLinkDeviceId={undefined} onSend={vi.fn()} />);
    h.editor!.view.setProps({ handleScrollToSelection: () => true });
    act(() => { h.editor!.view.dom.dispatchEvent(new Event('compositionstart', { bubbles: true })); });
    act(() => { h.editor!.commands.setContent('ni'); });
    act(() => { h.editor!.view.dom.dispatchEvent(new Event('compositionend', { bubbles: true })); });
    act(() => { h.editor!.commands.setContent('你好'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    const stagedTexts = stagedWrites.map(raw => JSON.stringify(JSON.parse(raw).text));
    expect(stagedTexts).toContain(JSON.stringify(plainTextToTiptapDoc('你好')));
    expect(stagedTexts).not.toContain(JSON.stringify(plainTextToTiptapDoc('ni')));
  } finally {
    cleanup();
    resetComposerDraftSyncForTest();
    localStorage.removeItem(storageKey);
    setComposerDraftOwner(previousOwner.dataOwnerId);
    setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
  }
});

it('keeps another draft staging when the composing draft ends and only adds a browser comment', async () => {
  const composingKey = 'staging-ime-comment-composing';
  const otherKey = 'staging-ime-comment-other';
  const owner = 'staging-ime-owner';
  const otherStorageKey = imeStagingKey(owner, otherKey);
  const previousOwner = getDataOwnerGeneration();
  const hostRecord = (sessionKey: string) => ({ sessionKey, text: 'A', attachments: [], revision: 5, updatedAt: 100 });
  const mutate = vi.fn(async (mutation: { sessionKey: string; op?: string }) => ({ applied: false, revision: 5, draft: hostRecord(mutation.sessionKey) }));
  window.electronAPI = new Proxy(api, { get: (target, name) =>
    name === 'composerDraft' ? {
      list: async () => ({ drafts: [hostRecord(composingKey), hostRecord(otherKey)], revision: 5 }),
      mutate,
      onChanged: () => noOp,
    } : Reflect.get(target, name) });
  const otherStaged = JSON.stringify({ v: 1, text: plainTextToTiptapDoc('B'), updatedAt: 1 });
  localStorage.setItem(otherStorageKey, otherStaged);
  vi.useFakeTimers();
  setDataOwnerGeneration(owner);
  try {
    await act(async () => { setComposerDraftOwner(owner); });
    render(<ChatInput {...props} sessionId={composingKey} draftKey={composingKey} deviceLinkDeviceId={undefined} onSend={vi.fn()} />);
    h.editor!.view.setProps({ handleScrollToSelection: () => true });
    act(() => { h.editor!.view.dom.dispatchEvent(new Event('compositionstart', { bubbles: true })); });
    act(() => { h.editor!.commands.setContent('ni'); });
    act(() => appendBrowserCommentToDraft(otherKey, {
      id: 'test-comment', markerNumber: 1, pageUrl: 'https://example.com', comment: 'Only an annotation',
      target: { kind: 'region', point: { x: 1, y: 1 }, viewport: { width: 100, height: 100 }, region: null,
        selectedText: null, immediate: false, targetTag: '', targetLabel: '', targetRole: '', targetSelector: '',
        targetPath: '', nearbyText: '', themeVariant: 'light', designBaseline: null, markerNumber: 1 },
      screenshot: { id: 'test-shot', name: 'test.png', path: 'clipboard://test-shot', mimeType: 'image/png', ext: '.png', size: 1, category: 'image' },
    }));
    await act(async () => { await vi.advanceTimersByTimeAsync(450); });
    act(() => { h.editor!.view.dom.dispatchEvent(new Event('compositionend', { bubbles: true })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(localStorage.getItem(otherStorageKey)).toBe(otherStaged);
    const otherBodyWrites = mutate.mock.calls.filter(([mutation]) => mutation.op === 'setText' && mutation.sessionKey === otherKey);
    expect(otherBodyWrites).toHaveLength(0);
  } finally {
    cleanup();
    resetComposerDraftSyncForTest();
    localStorage.removeItem(otherStorageKey);
    setComposerDraftOwner(previousOwner.dataOwnerId);
    setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
  }
});

function offlineComposerDraft(keys: string[]) {
  const record = (sessionKey: string) => ({ sessionKey, text: 'A', attachments: [], revision: 5, updatedAt: 100 });
  const mutate = vi.fn(async (_mutation: { sessionKey: string; op?: string; text?: string }) => { throw new Error('host offline'); });
  window.electronAPI = new Proxy(api, { get: (target, name) =>
    name === 'composerDraft' ? { list: async () => ({ drafts: keys.map(record), revision: 5 }), mutate, onChanged: () => noOp } : Reflect.get(target, name) });
  return mutate;
}

it.each(['own', 'another'] as const)('stages plain typing when %s input unmounts shortly after it', async (which) => {
  const key = `staging-plain-unmount-${which}`;
  const otherKey = `staging-plain-unmount-${which}-other`;
  const owner = 'staging-ime-owner';
  const storageKey = imeStagingKey(owner, key);
  const previousOwner = getDataOwnerGeneration();
  offlineComposerDraft([key, otherKey]);
  localStorage.setItem(storageKey, JSON.stringify({ v: 1, text: plainTextToTiptapDoc('C'), updatedAt: 1 }));
  vi.useFakeTimers();
  setDataOwnerGeneration(owner);
  try {
    await act(async () => { setComposerDraftOwner(owner); });
    const otherView = render(<ChatInput {...props} sessionId={otherKey} draftKey={otherKey} deviceLinkDeviceId={undefined} onSend={vi.fn()} />);
    const view = render(<ChatInput {...props} sessionId={key} draftKey={key} deviceLinkDeviceId={undefined} onSend={vi.fn()} />);
    h.editor!.view.setProps({ handleScrollToSelection: () => true });
    act(() => { h.editor!.commands.setContent('D'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(95); });
    (which === 'own' ? view : otherView).unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(JSON.parse(localStorage.getItem(storageKey)!).text).toEqual(plainTextToTiptapDoc('D'));
  } finally {
    cleanup();
    resetComposerDraftSyncForTest();
    localStorage.removeItem(storageKey);
    localStorage.removeItem(imeStagingKey(owner, otherKey));
    setComposerDraftOwner(previousOwner.dataOwnerId);
    setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
  }
});

it('stages plain typing of another draft that saves while a confirmed composition settles', async () => {
  const composingKey = 'staging-settle-composing';
  const plainKey = 'staging-settle-plain';
  const owner = 'staging-ime-owner';
  const plainStorageKey = imeStagingKey(owner, plainKey);
  const previousOwner = getDataOwnerGeneration();
  offlineComposerDraft([composingKey, plainKey]);
  localStorage.setItem(plainStorageKey, JSON.stringify({ v: 1, text: plainTextToTiptapDoc('C'), updatedAt: 1 }));
  vi.useFakeTimers();
  setDataOwnerGeneration(owner);
  try {
    await act(async () => { setComposerDraftOwner(owner); });
    render(<ChatInput {...props} sessionId={composingKey} draftKey={composingKey} deviceLinkDeviceId={undefined} onSend={vi.fn()} />);
    const composingEditor = h.editor!;
    render(<ChatInput {...props} sessionId={plainKey} draftKey={plainKey} deviceLinkDeviceId={undefined} onSend={vi.fn()} />);
    const plainEditor = h.editor!;
    for (const editor of [composingEditor, plainEditor]) editor.view.setProps({ handleScrollToSelection: () => true });
    act(() => { plainEditor.commands.setContent('D'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    act(() => {
      composingEditor.view.dom.dispatchEvent(new Event('compositionstart', { bubbles: true }));
      composingEditor.commands.setContent('你好');
      composingEditor.view.dom.dispatchEvent(new Event('compositionend', { bubbles: true }));
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(JSON.parse(localStorage.getItem(plainStorageKey)!).text).toEqual(plainTextToTiptapDoc('D'));
    expect(JSON.parse(localStorage.getItem(imeStagingKey(owner, composingKey))!).text).toEqual(plainTextToTiptapDoc('你好'));
  } finally {
    cleanup();
    resetComposerDraftSyncForTest();
    localStorage.removeItem(plainStorageKey);
    localStorage.removeItem(imeStagingKey(owner, composingKey));
    setComposerDraftOwner(previousOwner.dataOwnerId);
    setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
  }
});

it.each([0, 95, 150])('stages confirmed IME text for the original account when the account switches %i ms after the final text', async (gap) => {
  const key = `staging-ime-owner-switch-${gap}`;
  const owner = 'staging-ime-owner';
  const nextOwner = 'staging-ime-next-owner';
  const storageKey = imeStagingKey(owner, key);
  const nextStorageKey = imeStagingKey(nextOwner, key);
  const previousOwner = getDataOwnerGeneration();
  const mutate = offlineComposerDraft([key]);
  localStorage.setItem(storageKey, JSON.stringify({ v: 1, text: plainTextToTiptapDoc('C'), updatedAt: 1 }));
  vi.useFakeTimers();
  setDataOwnerGeneration(owner);
  try {
    await act(async () => { setComposerDraftOwner(owner); });
    render(<ChatInput {...props} sessionId={key} draftKey={key} deviceLinkDeviceId={undefined} onSend={vi.fn()} />);
    h.editor!.view.setProps({ handleScrollToSelection: () => true });
    act(() => { h.editor!.view.dom.dispatchEvent(new Event('compositionstart', { bubbles: true })); });
    act(() => { h.editor!.commands.setContent('ni'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(510); });
    act(() => { h.editor!.commands.setContent('你好'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(gap); });
    const bodyWritesBefore = mutate.mock.calls.filter(([mutation]) => mutation.op === 'setText').length;
    act(() => {
      h.editor!.view.dom.dispatchEvent(new Event('compositionend', { bubbles: true }));
      setDataOwnerGeneration(nextOwner);
      setComposerDraftOwner(nextOwner);
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(JSON.parse(localStorage.getItem(storageKey)!).text).toEqual(plainTextToTiptapDoc('你好'));
    expect(localStorage.getItem(nextStorageKey)).toBeNull();
    expect(mutate.mock.calls.filter(([mutation]) => mutation.op === 'setText')).toHaveLength(bodyWritesBefore);
  } finally {
    cleanup();
    resetComposerDraftSyncForTest();
    localStorage.removeItem(storageKey);
    localStorage.removeItem(nextStorageKey);
    setComposerDraftOwner(previousOwner.dataOwnerId);
    setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
  }
});

it.each([
  ['late DOM text', 'ni', '你好'],
  ['an explicit edit', '你好', 'D'],
] as const)('keeps the newer flushed text when the account switches after %s', async (_label, confirmedText, finalText) => {
  const key = `staging-ime-owner-switch-flushed-${finalText}`;
  const owner = 'staging-ime-owner';
  const nextOwner = 'staging-ime-next-owner';
  const storageKey = imeStagingKey(owner, key);
  const nextStorageKey = imeStagingKey(nextOwner, key);
  const previousOwner = getDataOwnerGeneration();
  const mutate = offlineComposerDraft([key]);
  localStorage.setItem(storageKey, JSON.stringify({ v: 1, text: plainTextToTiptapDoc('C'), updatedAt: 1 }));
  vi.useFakeTimers();
  setDataOwnerGeneration(owner);
  try {
    await act(async () => { setComposerDraftOwner(owner); });
    render(<ChatInput {...props} sessionId={key} draftKey={key} deviceLinkDeviceId={undefined} onSend={vi.fn()} />);
    h.editor!.view.setProps({ handleScrollToSelection: () => true });
    act(() => { h.editor!.view.dom.dispatchEvent(new Event('compositionstart', { bubbles: true })); });
    act(() => { h.editor!.commands.setContent('ni'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(510); });
    if (confirmedText !== 'ni') act(() => { h.editor!.commands.setContent(confirmedText); });
    const bodyWritesBefore = mutate.mock.calls.filter(([mutation]) => mutation.op === 'setText').length;
    act(() => { h.editor!.view.dom.dispatchEvent(new Event('compositionend', { bubbles: true })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    act(() => { h.editor!.commands.setContent(finalText); });
    act(() => { h.editor!.view.dom.dispatchEvent(new FocusEvent('blur')); });
    expect(getComposerDraft(key)?.text).toEqual(plainTextToTiptapDoc(finalText));
    act(() => {
      setDataOwnerGeneration(nextOwner);
      setComposerDraftOwner(nextOwner);
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(JSON.parse(localStorage.getItem(storageKey)!).text).toEqual(plainTextToTiptapDoc(finalText));
    expect(localStorage.getItem(nextStorageKey)).toBeNull();
    expect(mutate.mock.calls.filter(([mutation]) => mutation.op === 'setText')).toHaveLength(bodyWritesBefore);
  } finally {
    cleanup();
    resetComposerDraftSyncForTest();
    localStorage.removeItem(storageKey);
    localStorage.removeItem(nextStorageKey);
    setComposerDraftOwner(previousOwner.dataOwnerId);
    setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
  }
});

it.each(['local', 'remote'] as const)('keeps another unconfirmed draft when an unchanged composition is followed by a %s clear and an account switch', async (source) => {
  const key = `staging-ime-clear-switch-${source}`;
  const owner = 'staging-ime-owner';
  const nextOwner = 'staging-ime-next-owner';
  const storageKey = imeStagingKey(owner, key);
  const nextStorageKey = imeStagingKey(nextOwner, key);
  const previousOwner = getDataOwnerGeneration();
  const hostRecord = { sessionKey: key, text: 'A', attachments: [], revision: 5, updatedAt: 100 };
  const mutate = vi.fn(async (mutation: { op?: string }) => mutation.op === 'clear'
    ? { applied: true, revision: 6 }
    : { applied: false, revision: 5, draft: hostRecord });
  let changed: ((event: unknown) => void) | undefined;
  window.electronAPI = new Proxy(api, { get: (target, name) =>
    name === 'composerDraft' ? {
      list: async () => ({ drafts: [hostRecord], revision: 5 }),
      mutate,
      onChanged(listener: (event: unknown) => void) { changed = listener; return noOp; },
    } : Reflect.get(target, name) });
  const stagedB = JSON.stringify({ v: 1, text: plainTextToTiptapDoc('B'), updatedAt: 1 });
  localStorage.setItem(storageKey, stagedB);
  vi.useFakeTimers();
  setDataOwnerGeneration(owner);
  try {
    await act(async () => { setComposerDraftOwner(owner); });
    render(<ChatInput {...props} sessionId={key} draftKey={key} deviceLinkDeviceId={undefined} onSend={vi.fn()} />);
    h.editor!.view.setProps({ handleScrollToSelection: () => true });
    expect(h.editor!.getText()).toBe('A');
    act(() => { h.editor!.view.dom.dispatchEvent(new Event('compositionstart', { bubbles: true })); });
    act(() => { h.editor!.view.dom.dispatchEvent(new Event('compositionend', { bubbles: true })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    if (source === 'local') {
      await act(async () => { clearDraft(key); await vi.advanceTimersByTimeAsync(0); });
      expect(mutate).toHaveBeenCalledWith(expect.objectContaining({ op: 'clear' }),
        { dataOwnerId: owner, ownerGeneration: getDataOwnerGeneration().generation });
    } else {
      act(() => changed?.({ sessionKey: key, op: 'clear', revision: 6, updatedAt: 200, sourceDeviceId: 'other-device' }));
    }
    act(() => {
      setDataOwnerGeneration(nextOwner);
      setComposerDraftOwner(nextOwner);
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(localStorage.getItem(storageKey)).toBe(stagedB);
    expect(localStorage.getItem(nextStorageKey)).toBeNull();
    expect(mutate.mock.calls.filter(([mutation]) => mutation.op === 'setText')).toHaveLength(0);
  } finally {
    cleanup();
    resetComposerDraftSyncForTest();
    localStorage.removeItem(storageKey);
    localStorage.removeItem(nextStorageKey);
    setComposerDraftOwner(previousOwner.dataOwnerId);
    setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
  }
});

it('stages another draft edited while a composition is active', async () => {
  const key = 'staging-ime-active-other';
  const otherKey = 'staging-ime-active-other-target';
  const owner = 'staging-ime-owner';
  const storageKey = imeStagingKey(owner, key);
  const otherStorageKey = imeStagingKey(owner, otherKey);
  const previousOwner = getDataOwnerGeneration();
  offlineComposerDraft([key, otherKey]);
  vi.useFakeTimers();
  setDataOwnerGeneration(owner);
  try {
    await act(async () => { setComposerDraftOwner(owner); });
    render(<ChatInput {...props} sessionId={key} draftKey={key} deviceLinkDeviceId={undefined} onSend={vi.fn()} />);
    h.editor!.view.setProps({ handleScrollToSelection: () => true });
    act(() => { h.editor!.view.dom.dispatchEvent(new Event('compositionstart', { bubbles: true })); });
    act(() => { h.editor!.commands.setContent('ni'); });
    act(() => { saveComposerDraft(otherKey, { text: plainTextToTiptapDoc('D'), attachments: [], quotes: [], browserComments: [] }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(JSON.parse(localStorage.getItem(otherStorageKey)!).text).toEqual(plainTextToTiptapDoc('D'));
    expect(localStorage.getItem(storageKey)).toBeNull();
  } finally {
    cleanup();
    resetComposerDraftSyncForTest();
    localStorage.removeItem(storageKey);
    localStorage.removeItem(otherStorageKey);
    setComposerDraftOwner(previousOwner.dataOwnerId);
    setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
  }
});

it('stages edits in the next account after switching in the middle of a composition', async () => {
  const key = 'staging-ime-switch-mid-composition';
  const otherKey = 'staging-ime-switch-mid-composition-next';
  const owner = 'staging-ime-owner';
  const nextOwner = 'staging-ime-next-owner';
  const storageKey = imeStagingKey(owner, key);
  const nextStorageKey = imeStagingKey(nextOwner, key);
  const nextOtherStorageKey = imeStagingKey(nextOwner, otherKey);
  const previousOwner = getDataOwnerGeneration();
  offlineComposerDraft([key, otherKey]);
  localStorage.setItem(storageKey, JSON.stringify({ v: 1, text: plainTextToTiptapDoc('C'), updatedAt: 1 }));
  vi.useFakeTimers();
  setDataOwnerGeneration(owner);
  try {
    await act(async () => { setComposerDraftOwner(owner); });
    render(<ChatInput {...props} sessionId={key} draftKey={key} deviceLinkDeviceId={undefined} onSend={vi.fn()} />);
    h.editor!.view.setProps({ handleScrollToSelection: () => true });
    act(() => { h.editor!.view.dom.dispatchEvent(new Event('compositionstart', { bubbles: true })); });
    act(() => { h.editor!.commands.setContent('ni'); });
    act(() => {
      setDataOwnerGeneration(nextOwner);
      setComposerDraftOwner(nextOwner);
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    act(() => { saveComposerDraft(otherKey, { text: plainTextToTiptapDoc('E'), attachments: [], quotes: [], browserComments: [] }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(JSON.parse(localStorage.getItem(nextOtherStorageKey)!).text).toEqual(plainTextToTiptapDoc('E'));
    expect(JSON.parse(localStorage.getItem(storageKey)!).text).toEqual(plainTextToTiptapDoc('C'));
    expect(localStorage.getItem(nextStorageKey)).toBeNull();
  } finally {
    cleanup();
    resetComposerDraftSyncForTest();
    localStorage.removeItem(storageKey);
    localStorage.removeItem(nextStorageKey);
    localStorage.removeItem(nextOtherStorageKey);
    setComposerDraftOwner(previousOwner.dataOwnerId);
    setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
  }
});

it('keeps the confirmed draft while another input composes at the same time', async () => {
  const firstKey = NEW_MAKER_DRAFT_KEY;
  const secondKey = 'staging-ime-overlap-second';
  const owner = 'staging-ime-owner';
  const firstStorageKey = imeStagingKey(owner, firstKey);
  const secondStorageKey = imeStagingKey(owner, secondKey);
  const previousOwner = getDataOwnerGeneration();
  const mutate = offlineComposerDraft([firstKey, secondKey]);
  const stagedC = JSON.stringify({ v: 1, text: plainTextToTiptapDoc('C'), updatedAt: 1 });
  localStorage.setItem(firstStorageKey, stagedC);
  vi.useFakeTimers();
  setDataOwnerGeneration(owner);
  try {
    await act(async () => { setComposerDraftOwner(owner); });
    render(<ChatInput {...props} sessionId={undefined} draftKey={firstKey} deviceLinkDeviceId={undefined} onSend={vi.fn()} />);
    const first = h.editor!;
    first.view.setProps({ handleScrollToSelection: () => true });
    render(<ChatInput {...props} sessionId={secondKey} draftKey={secondKey} deviceLinkDeviceId={undefined} onSend={vi.fn()} />);
    const second = h.editor!;
    second.view.setProps({ handleScrollToSelection: () => true });
    act(() => { first.view.dom.dispatchEvent(new Event('compositionstart', { bubbles: true })); });
    act(() => { first.commands.setContent('ni'); });
    act(() => { second.view.dom.dispatchEvent(new Event('compositionstart', { bubbles: true })); });
    act(() => { first.commands.setContent('nihao'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(650); });
    expect(localStorage.getItem(firstStorageKey)).toBe(stagedC);
    expect(localStorage.getItem(secondStorageKey)).toBeNull();
    act(() => { second.commands.setContent('好'); });
    act(() => { second.view.dom.dispatchEvent(new Event('compositionend', { bubbles: true })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(650); });
    expect(localStorage.getItem(firstStorageKey)).toBe(stagedC);
    expect(JSON.parse(localStorage.getItem(secondStorageKey)!).text).toEqual(plainTextToTiptapDoc('好'));
    expect(mutate.mock.calls.filter(([mutation]) => mutation.sessionKey !== secondKey && mutation.text === 'nihao')).toHaveLength(0);
    act(() => { first.commands.setContent('你好'); });
    act(() => { first.view.dom.dispatchEvent(new Event('compositionend', { bubbles: true })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(650); });
    expect(JSON.parse(localStorage.getItem(firstStorageKey)!).text).toEqual(plainTextToTiptapDoc('你好'));
  } finally {
    cleanup();
    resetComposerDraftSyncForTest();
    localStorage.removeItem(firstStorageKey);
    localStorage.removeItem(secondStorageKey);
    setComposerDraftOwner(previousOwner.dataOwnerId);
    setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
  }
});

it('ignores a late compositionend from an unmounted editor of the previous account', async () => {
  const key = NEW_MAKER_DRAFT_KEY;
  const owner = 'staging-ime-owner';
  const nextOwner = 'staging-ime-next-owner';
  const storageKey = imeStagingKey(owner, key);
  const nextStorageKey = imeStagingKey(nextOwner, key);
  const previousOwner = getDataOwnerGeneration();
  offlineComposerDraft([key]);
  const stagedC = JSON.stringify({ v: 1, text: plainTextToTiptapDoc('C'), updatedAt: 1 });
  const stagedE = JSON.stringify({ v: 1, text: plainTextToTiptapDoc('E'), updatedAt: 1 });
  localStorage.setItem(storageKey, stagedC);
  localStorage.setItem(nextStorageKey, stagedE);
  vi.useFakeTimers();
  setDataOwnerGeneration(owner);
  try {
    await act(async () => { setComposerDraftOwner(owner); });
    const oldView = render(<ChatInput {...props} sessionId={undefined} draftKey={key} deviceLinkDeviceId={undefined} onSend={vi.fn()} />);
    const oldEditor = h.editor!;
    oldEditor.view.setProps({ handleScrollToSelection: () => true });
    act(() => { oldEditor.view.dom.dispatchEvent(new Event('compositionstart', { bubbles: true })); });
    act(() => { oldEditor.commands.setContent('olda'); });
    act(() => {
      setDataOwnerGeneration(nextOwner);
      setComposerDraftOwner(nextOwner);
    });
    oldView.unmount();
    render(<ChatInput {...props} sessionId={undefined} draftKey={key} deviceLinkDeviceId={undefined} onSend={vi.fn()} />);
    const newEditor = h.editor!;
    newEditor.view.setProps({ handleScrollToSelection: () => true });
    act(() => { newEditor.view.dom.dispatchEvent(new Event('compositionstart', { bubbles: true })); });
    expect(oldEditor.isDestroyed).toBe(false);
    act(() => { oldEditor.view.dom.dispatchEvent(new Event('compositionend', { bubbles: true })); });
    act(() => {
      setDataOwnerGeneration(owner);
      setComposerDraftOwner(owner);
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(localStorage.getItem(storageKey)).toBe(stagedC);
    expect(localStorage.getItem(nextStorageKey)).toBe(stagedE);
  } finally {
    cleanup();
    resetComposerDraftSyncForTest();
    localStorage.removeItem(storageKey);
    localStorage.removeItem(nextStorageKey);
    setComposerDraftOwner(previousOwner.dataOwnerId);
    setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
  }
});

it.each([NEW_MAKER_DRAFT_KEY, 'staging-ime-rekey-task'])('stages ordinary edits in %s after its input switches drafts mid-composition and unmounts', async (key) => {
  const nextKey = 'staging-ime-rekey-next';
  const owner = 'staging-ime-owner';
  const storageKey = imeStagingKey(owner, key);
  const nextStorageKey = imeStagingKey(owner, nextKey);
  const previousOwner = getDataOwnerGeneration();
  offlineComposerDraft([key, nextKey]);
  const stagedC = JSON.stringify({ v: 1, text: plainTextToTiptapDoc('C'), updatedAt: 1 });
  const stagedD = JSON.stringify({ v: 1, text: plainTextToTiptapDoc('D'), updatedAt: 1 });
  localStorage.setItem(storageKey, stagedC);
  localStorage.setItem(nextStorageKey, stagedD);
  const sessionOf = (draftKey: string) => draftKey === NEW_MAKER_DRAFT_KEY ? undefined : draftKey;
  vi.useFakeTimers();
  setDataOwnerGeneration(owner);
  try {
    await act(async () => { setComposerDraftOwner(owner); });
    const view = render(<ChatInput {...props} sessionId={sessionOf(key)} draftKey={key} deviceLinkDeviceId={undefined} onSend={vi.fn()} />);
    h.editor!.view.setProps({ handleScrollToSelection: () => true });
    act(() => { h.editor!.view.dom.dispatchEvent(new Event('compositionstart', { bubbles: true })); });
    act(() => { h.editor!.commands.setContent('ni'); });
    view.rerender(<ChatInput {...props} sessionId={nextKey} draftKey={nextKey} deviceLinkDeviceId={undefined} onSend={vi.fn()} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    view.unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(800); });
    expect(localStorage.getItem(storageKey)).toBe(stagedC);
    expect(localStorage.getItem(nextStorageKey)).toBe(stagedD);
    render(<ChatInput {...props} sessionId={sessionOf(key)} draftKey={key} deviceLinkDeviceId={undefined} onSend={vi.fn()} />);
    h.editor!.view.setProps({ handleScrollToSelection: () => true });
    act(() => { h.editor!.commands.setContent('fresh ordinary edit'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(800); });
    expect(JSON.parse(localStorage.getItem(storageKey)!).text).toEqual(plainTextToTiptapDoc('fresh ordinary edit'));
    expect(localStorage.getItem(nextStorageKey)).toBe(stagedD);
  } finally {
    cleanup();
    resetComposerDraftSyncForTest();
    localStorage.removeItem(storageKey);
    localStorage.removeItem(nextStorageKey);
    setComposerDraftOwner(previousOwner.dataOwnerId);
    setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
  }
});

it('releases the previous draft when the same input starts composing in another draft', async () => {
  const key = 'staging-ime-restart-task';
  const nextKey = 'staging-ime-restart-next';
  const owner = 'staging-ime-owner';
  const storageKey = imeStagingKey(owner, key);
  const nextStorageKey = imeStagingKey(owner, nextKey);
  const previousOwner = getDataOwnerGeneration();
  offlineComposerDraft([key, nextKey]);
  const stagedC = JSON.stringify({ v: 1, text: plainTextToTiptapDoc('C'), updatedAt: 1 });
  localStorage.setItem(storageKey, stagedC);
  vi.useFakeTimers();
  setDataOwnerGeneration(owner);
  try {
    await act(async () => { setComposerDraftOwner(owner); });
    const view = render(<ChatInput {...props} sessionId={key} draftKey={key} deviceLinkDeviceId={undefined} onSend={vi.fn()} />);
    h.editor!.view.setProps({ handleScrollToSelection: () => true });
    act(() => { h.editor!.view.dom.dispatchEvent(new Event('compositionstart', { bubbles: true })); });
    act(() => { h.editor!.commands.setContent('ni'); });
    view.rerender(<ChatInput {...props} sessionId={nextKey} draftKey={nextKey} deviceLinkDeviceId={undefined} onSend={vi.fn()} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    act(() => { h.editor!.view.dom.dispatchEvent(new Event('compositionstart', { bubbles: true })); });
    act(() => { h.editor!.commands.setContent('好'); });
    act(() => { h.editor!.view.dom.dispatchEvent(new Event('compositionend', { bubbles: true })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(800); });
    expect(localStorage.getItem(storageKey)).toBe(stagedC);
    act(() => { saveComposerDraft(key, { text: plainTextToTiptapDoc('fresh ordinary edit'), attachments: [], quotes: [], browserComments: [] }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(800); });
    expect(JSON.parse(localStorage.getItem(storageKey)!).text).toEqual(plainTextToTiptapDoc('fresh ordinary edit'));
  } finally {
    cleanup();
    resetComposerDraftSyncForTest();
    localStorage.removeItem(storageKey);
    localStorage.removeItem(nextStorageKey);
    setComposerDraftOwner(previousOwner.dataOwnerId);
    setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
  }
});

it('does not replay the composition start text to the Host after a page hide', async () => {
  const key = 'staging-ime-pagehide-host';
  const owner = 'staging-ime-owner';
  const storageKey = imeStagingKey(owner, key);
  const previousOwner = getDataOwnerGeneration();
  const host = { text: 'A', revision: 5, online: false, hold: false };
  const requests: string[] = [];
  const held: Array<(error: Error) => void> = [];
  const mutate = vi.fn(async (mutation: { sessionKey: string; op?: string; text?: string; baseRevision?: number }) => {
    if (mutation.op === 'setText') requests.push(`${mutation.text}@${mutation.baseRevision}`);
    if (host.hold) return new Promise<never>((_resolve, reject) => { held.push(reject); });
    if (!host.online) throw new Error('host offline');
    if (mutation.op === 'setText' && mutation.baseRevision === host.revision) {
      host.text = mutation.text ?? '';
      host.revision += 1;
      return { applied: true, revision: host.revision, draft: { sessionKey: key, text: host.text, attachments: [], revision: host.revision, updatedAt: 200 } };
    }
    return { applied: false, revision: host.revision, draft: { sessionKey: key, text: host.text, attachments: [], revision: host.revision, updatedAt: 200 } };
  });
  window.electronAPI = new Proxy(api, { get: (target, name) =>
    name === 'composerDraft' ? {
      list: async () => ({ drafts: [{ sessionKey: key, text: host.text, attachments: [], revision: host.revision, updatedAt: 100 }], revision: host.revision }),
      mutate,
      onChanged: () => noOp,
    } : Reflect.get(target, name) });
  const stagedWrites: string[] = [];
  trackStagingWrites(storageKey, stagedWrites);
  vi.useFakeTimers();
  setDataOwnerGeneration(owner);
  try {
    await act(async () => { setComposerDraftOwner(owner); });
    render(<ChatInput {...props} sessionId={key} draftKey={key} deviceLinkDeviceId={undefined} onSend={vi.fn()} />);
    h.editor!.view.setProps({ handleScrollToSelection: () => true });
    act(() => { h.editor!.commands.setContent('C'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(JSON.parse(localStorage.getItem(storageKey)!).text).toEqual(plainTextToTiptapDoc('C'));
    act(() => { h.editor!.view.dom.dispatchEvent(new Event('compositionstart', { bubbles: true })); });
    act(() => { h.editor!.commands.setContent('ni'); });
    const sincePageHide = requests.length;
    host.hold = true;
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(held).toHaveLength(1);
    host.hold = false;
    host.online = true;
    await act(async () => { held[0](new Error('host offline')); await vi.advanceTimersByTimeAsync(300); });
    host.online = false;
    act(() => { h.editor!.commands.setContent('你好'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    act(() => { h.editor!.view.dom.dispatchEvent(new Event('compositionend', { bubbles: true })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(requests.slice(sincePageHide)).not.toContain('C@5');
    expect(requests.slice(sincePageHide)).toContain('ni@5');
    expect(host).toMatchObject({ text: 'A', revision: 5 });
    expect(JSON.parse(localStorage.getItem(storageKey)!).text).toEqual(plainTextToTiptapDoc('你好'));
    expect(stagedWrites.map(raw => JSON.stringify(JSON.parse(raw).text))).not.toContain(JSON.stringify(plainTextToTiptapDoc('ni')));
  } finally {
    cleanup();
    resetComposerDraftSyncForTest();
    localStorage.removeItem(storageKey);
    setComposerDraftOwner(previousOwner.dataOwnerId);
    setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
  }
});

it('stages confirmed IME text when the page flushes drafts in the middle of the composition', async () => {
  const key = 'staging-ime-pagehide';
  const owner = 'staging-ime-owner';
  const storageKey = imeStagingKey(owner, key);
  const previousOwner = getDataOwnerGeneration();
  offlineComposerDraft([key]);
  localStorage.setItem(storageKey, JSON.stringify({ v: 1, text: plainTextToTiptapDoc('C'), updatedAt: 1 }));
  const stagedWrites: string[] = [];
  trackStagingWrites(storageKey, stagedWrites);
  vi.useFakeTimers();
  setDataOwnerGeneration(owner);
  try {
    await act(async () => { setComposerDraftOwner(owner); });
    render(<ChatInput {...props} sessionId={key} draftKey={key} deviceLinkDeviceId={undefined} onSend={vi.fn()} />);
    h.editor!.view.setProps({ handleScrollToSelection: () => true });
    act(() => { h.editor!.view.dom.dispatchEvent(new Event('compositionstart', { bubbles: true })); });
    act(() => { h.editor!.commands.setContent('ni'); });
    act(() => { flushComposerDraftPersistence(); });
    act(() => { h.editor!.commands.setContent('你好'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    act(() => { h.editor!.view.dom.dispatchEvent(new Event('compositionend', { bubbles: true })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(JSON.parse(localStorage.getItem(storageKey)!).text).toEqual(plainTextToTiptapDoc('你好'));
    expect(stagedWrites.map(raw => JSON.stringify(JSON.parse(raw).text))).not.toContain(JSON.stringify(plainTextToTiptapDoc('ni')));
  } finally {
    cleanup();
    resetComposerDraftSyncForTest();
    localStorage.removeItem(storageKey);
    setComposerDraftOwner(previousOwner.dataOwnerId);
    setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
  }
});

it.each(['new', 'existing'] as const)('keeps the model picker open when the %s remote draft syncs', task => {
  const deviceId = 'draft-focus-mac';
  const sessionId = task === 'existing' ? 'draft-focus-session' : undefined;
  const sessionKey = sessionId ?? COMPOSER_DRAFT_NEW_SESSION_KEY;
  const draftKey = sessionId ?? remoteNewMakerDraftKey(deviceId);
  const originalOwner = getDataOwnerGeneration();
  type RemoteListener = Parameters<typeof api.deviceLink.onRemotePush>[0];
  const listeners = new Set<RemoteListener>();
  const testLink = new Proxy(api.deviceLink, {
    get: (link, name) => name === 'onRemotePush'
      ? (callback: RemoteListener) => {
        listeners.add(callback);
        return () => { listeners.delete(callback); };
      }
      : Reflect.get(link, name),
  });
  const composerDraft = {
    list: async () => ({ drafts: [], revision: 0, clearedBySessionKey: {} }),
    onChanged: () => noOp,
  };
  window.electronAPI = new Proxy(api, {
    get: (target, name) => name === 'deviceLink' ? testLink
      : name === 'composerDraft' ? composerDraft : Reflect.get(target, name),
  });
  const pushDraft = (text: string, revision: number) => {
    const record = { sessionKey, text, attachments: [], revision, updatedAt: revision };
    act(() => {
      for (const listener of listeners) {
        listener({
          deviceId, channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
          payload: { ...record, op: 'setText', draft: record },
        });
      }
    });
  };
  const advanceFocusFrame = () => act(() => vi.advanceTimersToNextFrame());
  vi.useFakeTimers();
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000);
  h.renderRealModelSelector = true;
  const model = sshModel('gpt-6-astra');
  h.deviceProviders = [sshNativeCodexProvider([model])];
  h.deviceCapabilities = {
    availableModels: [{ id: model.id, displayName: model.name, contextWindow: model.contextWindow,
      efforts: ['low', 'high'], defaultEffort: 'high' }],
    hasFastMode: false, effortLevels: [], permissionModes: [],
  };
  setDataOwnerGeneration('draft-focus-owner');
  setComposerDraftOwner('draft-focus-owner');
  try {
    const view = render(<ChatInput {...props} sessionId={sessionId} draftKey={draftKey}
      deviceLinkDeviceId={deviceId} initialModel="gpt-6-astra" initialProviderId="openai"
      initialEffort="high" hideRuntimeControls={false} onSend={vi.fn()} />);
    h.editor!.view.setProps({ handleScrollToSelection: () => true });
    pushDraft('Unsent text', 1);
    advanceFocusFrame();
    expect(h.editor?.getText()).toBe('Unsent text');

    const trigger = view.container.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!;
    expect(trigger).not.toBeNull();
    fireEvent.click(trigger);
    advanceFocusFrame();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const menuFocus = document.querySelector<HTMLInputElement>('[data-morph-side] input')!;
    expect(menuFocus).not.toBeNull();
    act(() => menuFocus.focus());
    expect(document.activeElement).toBe(menuFocus);

    pushDraft('Unsent text', 2);
    advanceFocusFrame();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(menuFocus);

    pushDraft('Updated on Mac', 3);
    advanceFocusFrame();
    expect(h.editor?.getText()).toBe('Updated on Mac');
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(menuFocus);

    fireEvent.keyDown(menuFocus, { key: 'Escape' });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    const effortTrigger = view.container.querySelector<HTMLButtonElement>('[data-composer-effort-trigger]')!;
    expect(effortTrigger, trigger.textContent ?? '').not.toBeNull();
    fireEvent.click(effortTrigger);
    const effortMenu = screen.getByRole('dialog', { name: 'newChat.modelSelector.effortLabel' });
    const effortFocus = within(effortMenu).getByRole('slider');
    act(() => effortFocus.focus());
    expect(document.activeElement).toBe(effortFocus);
    pushDraft('Updated on Mac', 4);
    advanceFocusFrame();
    expect(effortTrigger.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(effortFocus);
    fireEvent.click(effortTrigger);
    expect(effortTrigger.getAttribute('aria-expanded')).toBe('false');

    act(() => saveComposerDraft(draftKey, { text: plainTextToTiptapDoc('Explicit replacement'), attachments: [] }));
    advanceFocusFrame();
    expect(h.editor?.getText()).toBe('Explicit replacement');
    expect(document.activeElement).toBe(h.editor!.view.dom);
  } finally {
    cleanup();
    resetComposerDraftSyncForTest();
    setComposerDraftOwner(originalOwner.dataOwnerId);
    setDataOwnerGeneration(originalOwner.dataOwnerId, originalOwner.generation);
    h.renderRealModelSelector = false;
    h.deviceProviders = [];
    h.deviceCapabilities = null;
  }
});

it('does not steal focus from outside content on clearDraftAndNotify or cross-window storage sync', () => {
  const sessionId = 'clear-focus-session';
  const owner = 'clear-focus-owner';
  const storageKey = `cindy.composerDraft.v1:owner:${owner}:${sessionId}`;
  const originalOwner = getDataOwnerGeneration();
  const advanceFocusFrame = () => act(() => vi.advanceTimersToNextFrame());
  const outside = document.createElement('button');
  outside.textContent = 'outside';
  document.body.appendChild(outside);
  vi.useFakeTimers();
  window.electronAPI = new Proxy(api, {
    get: (target, name) => (name === 'composerDraft' ? undefined : Reflect.get(target, name)),
  });
  setDataOwnerGeneration(owner);
  setComposerDraftOwner(owner);
  try {
    render(<ChatInput {...props} sessionId={sessionId} draftKey={sessionId} deviceLinkDeviceId={null} onSend={vi.fn()} />);
    h.editor!.view.setProps({ handleScrollToSelection: () => true });
    act(() => outside.focus());
    expect(document.activeElement).toBe(outside);

    act(() => clearDraftAndNotify(sessionId));
    advanceFocusFrame();
    expect(document.activeElement).toBe(outside);

    const syncedPayload = JSON.stringify({
      v: 1,
      text: plainTextToTiptapDoc('Synced from other window'),
      updatedAt: Date.now(),
    });
    localStorage.setItem(storageKey, syncedPayload);
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: storageKey, newValue: syncedPayload, oldValue: null }));
    });
    advanceFocusFrame();
    expect(h.editor?.getText()).toBe('Synced from other window');
    expect(document.activeElement).toBe(outside);

    act(() => clearDraftAndNotify(sessionId));
    advanceFocusFrame();
    expect(h.editor?.getText()).toBe('');
    expect(document.activeElement).toBe(outside);

    act(() => saveComposerDraft(sessionId, { text: plainTextToTiptapDoc('Quoted locally'), attachments: [] }));
    advanceFocusFrame();
    expect(h.editor?.getText()).toBe('Quoted locally');
    expect(document.activeElement).toBe(h.editor!.view.dom);
  } finally {
    outside.remove();
    localStorage.removeItem(storageKey);
    cleanup();
    clearDraft(sessionId);
    resetComposerDraftSyncForTest();
    setComposerDraftOwner(originalOwner.dataOwnerId);
    setDataOwnerGeneration(originalOwner.dataOwnerId, originalOwner.generation);
  }
});

afterEach(() => {
  h.setThinkingEnabled.mockReset();
  h.switchSessionAgent.mockReset();
  h.selectThinking = undefined;
  makerChatStore.clearAgentSwitchIntent('thinking-write-test');
});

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
  await act(async () => {
    makerChatStore.noteAgentSwitchIntent('thinking-write-test', 'pi', {
      model: 'mimo-v2.6-pro', providerId: 'mimo-thinking-test',
    });
  });
  h.switchSessionAgent.mockRejectedValueOnce(new Error('intent rejected thinking'));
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

it.each(['web', 'desktop'])('uses the appropriate model preference writer for an existing %s session', async platform => {
  if (platform === 'web') vi.stubGlobal('__CINDY_HOST_WEB__', true);
  const nativeWrite = platform === 'web' ? vi.fn().mockRejectedValue(new Error('native-only')) : vi.fn().mockResolvedValue(undefined);
  window.electronAPI = new Proxy(api, { get: (target, key) => key === 'setSessionModelPref' ? nativeWrite : Reflect.get(target, key) });
  const model = 'fixture-fast-preference-' + platform;
  h.localProviders = [sshNativeCodexProvider([sshModel(model)])];
  const onFastModeChange = vi.fn();
  const error = vi.spyOn(toast, 'error');
  try {
    render(<ChatInput {...props} sessionId={model} deviceLinkDeviceId={null} hideRuntimeControls={false}
      initialModel={model} initialProviderId="openai" onFastModeChange={onFastModeChange} onSend={vi.fn()} />);
    await act(async () => { expect(await h.selectFast!(true)).toBe(true); });
    expect(onFastModeChange).toHaveBeenCalledExactlyOnceWith(true, undefined);
    if (platform === 'web') {
      expect(nativeWrite).not.toHaveBeenCalled();
      expect(providerMemory.getProviderModelFast('codex', 'openai', model)).toBe(true);
    } else {
      expect(nativeWrite).toHaveBeenCalledExactlyOnceWith({ sessionId: model, agent: 'codex', providerId: 'openai', model, fast: true });
    }
    expect(error).not.toHaveBeenCalled();
  } finally {
    providerMemory.clearProviderModelFast('codex', 'openai', model);
  }
});

it('keeps a fast mode reply from another account out of the current browser preferences', async () => {
  vi.stubGlobal('__CINDY_HOST_WEB__', true);
  const previousOwner = getDataOwnerGeneration();
  const model = 'fixture-fast-preference-account-switch';
  h.localProviders = [sshNativeCodexProvider([sshModel(model)])];
  let finishChange!: () => void;
  const onFastModeChange = vi.fn(() => new Promise<void>(resolve => { finishChange = resolve; }));
  setDataOwnerGeneration('account-a', 12);
  try {
    render(<ChatInput {...props} sessionId={model} deviceLinkDeviceId={null} hideRuntimeControls={false}
      initialModel={model} initialProviderId="openai" onFastModeChange={onFastModeChange} onSend={vi.fn()} />);
    let result: Promise<void | boolean> | undefined;
    act(() => { result = Promise.resolve(h.selectFast!(true)); });
    expect(onFastModeChange).toHaveBeenCalledExactlyOnceWith(true, undefined);
    setDataOwnerGeneration('account-b', 13);
    const before = JSON.stringify({ ...localStorage });
    await act(async () => { finishChange(); expect(await result).toBe(true); });
    expect(JSON.stringify({ ...localStorage })).toBe(before);
    expect(providerMemory.getProviderModelFast('codex', 'openai', model)).toBeUndefined();
  } finally {
    providerMemory.clearProviderModelFast('codex', 'openai', model);
    setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
  }
});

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

it('restores the current and next local models from separate records when the composer mounts', async () => {
  const sessionId = 'local-manual-choice-after-reload';
  const sourceA = { ...sshNativeCodexProvider([sshModel('gpt-5.4', { name: 'GPT-5.4' })]), id: 'source-a', name: 'Simulated A' };
  const sourceB = { ...sshNativeCodexProvider([sshModel('gpt-5.5', { name: 'GPT-5.5' })]), id: 'source-b', name: 'Simulated B' };
  const current = { agentKind: 'codex' as const, model: 'gpt-5.4', providerId: sourceA.id, effort: null, fastMode: false };
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof api.maker.getSessionAgentSwitchIntent>>>();
  const getSessionAgentSwitchIntent = vi.fn(() => pending.promise);
  const maker = new Proxy(api.maker, { get: (target, key) => key === 'getSessionAgentSwitchIntent'
    ? getSessionAgentSwitchIntent : Reflect.get(target, key) });
  window.electronAPI = new Proxy(api, { get: (target, key) => key === 'maker' ? maker : Reflect.get(target, key) });
  h.localProviders = [sourceA, sourceB];
  h.renderRealModelSelector = true;
  h.t = (key, options) => {
    if (key === 'newChat.modelSelector.trigger.currentAndNext') return `Current: ${options?.current} · Next message: ${options?.next}`;
    if (key === 'newChat.modelSelector.trigger.aria' || key === 'newChat.modelSelector.trigger.ariaWithEffort') {
      return `Choose model. Current: ${options?.model}`;
    }
    return key;
  };
  try {
    render(<ChatInput {...props} sessionId={sessionId} deviceLinkDeviceId={null} hideRuntimeControls={false}
      initialModel={current.model} initialProviderId={current.providerId} runtimeEffective={current} onSend={vi.fn()} />);
    await screen.findByText(/GPT-5.4/i);
    expect(getSessionAgentSwitchIntent).toHaveBeenCalledExactlyOnceWith(sessionId);
    await act(async () => pending.resolve({ targetAgentKind: 'codex', providerId: sourceB.id, model: 'gpt-5.5' }));
    const trigger = await screen.findByRole('button', { name: /Current: .*GPT-5.4.*Simulated A.*Next message: .*GPT-5.5.*Simulated B/i });
    expect(trigger.textContent).toContain('GPT-5.5');
  } finally {
    cleanup();
    h.renderRealModelSelector = false;
    makerChatStore.clearAgentSwitchIntent(sessionId);
  }
});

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

it('renders global-view composer.header entries on same-account remote and SSH sessions while hiding local-only entries and shared guest entries', async () => {
  h.ghosts = [{
    enabled: true,
    dir: '/fixture',
    approval: { state: 'approved', revision: 'one' },
    manifest: {
      schemaVersion: 3,
      id: 'memo',
      name: 'Memo',
      kind: 'chip',
      entry: 'main.js',
      version: '1',
      tools: [{ name: 'apply', description: 'Apply' }],
      mcpApps: {
        ui: {
          resources: [{ uri: 'ui://memo', file: 'memo.html' }],
          tools: { apply: { visibility: ['app'] } },
        },
        host: {
          views: [{ id: 'memo-global', title: 'Memo', resourceUri: 'ui://memo', scope: 'global' }],
          contributions: [
            { id: 'composer-memo', title: 'Watch Points', position: 'composer.header', view: 'memo-global', presentation: 'popover', visible: true },
            { id: 'local-tool', title: 'Local Tool', position: 'composer.header', tool: 'apply' },
          ],
        },
      },
    },
  }];
  h.providerCall.mockImplementation(async (...args) => {
    const input = args[1] as { op: string; entries?: PluginUiInterest[] };
    return { updates: input.op === 'native-interest' ? (input.entries ?? []).flatMap(interest =>
      interest.id === 'composer-memo' ? [{
        key: pluginUiInterestKey(interest),
        revision: 1,
        state: { title: interest.sessionId === 'remote-task' ? 'Watch 2' : 'Watch Points' },
      }] : []) : [] };
  });
  remoteProjectsStore.setDeviceSessions('another-computer', 'Peer', [{
    id: 'remote-task',
    title: 'Remote',
    status: 'active',
    workingDir: '/repo',
    workspaceKind: 'project',
  } as Session]);
  const portalHost = document.createElement('div');
  portalHost.dataset.composerStatusRow = '';
  document.body.appendChild(portalHost);
  const scene = (extra: Partial<ComponentProps<typeof ChatInput>>) => <PluginUiProvider>
    <ChatInput {...props} sessionId="known-local-task" deviceLinkDeviceId={null} onSend={vi.fn()} {...extra} />
  </PluginUiProvider>;
  const view = render(scene({ sessionId: 'remote-task', deviceLinkDeviceId: 'another-computer', composerHeaderTarget: portalHost }));
  try {
    await screen.findByRole('button', { name: 'Watch 2' });
    expect(within(portalHost).getByRole('button', { name: 'Watch 2' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Local Tool' })).toBeNull();

    await act(async () => {
      view.rerender(scene({ sessionId: 'ssh-task', remoteHostId: 'ssh-host', deviceLinkDeviceId: null, composerHeaderTarget: portalHost }));
    });
    expect(within(portalHost).getByRole('button', { name: 'Watch Points' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Local Tool' })).toBeNull();

    await act(async () => {
      view.rerender(scene({ sessionId: 'shared-task', deviceLinkDeviceId: sharedTaskHostPeer('shared', 'host'), composerHeaderTarget: portalHost }));
    });
    expect(screen.queryByRole('button', { name: 'Watch Points' })).toBeNull();
    expect(portalHost.querySelector('[data-plugin-composer-header]')).toBeNull();

    await act(async () => {
      view.rerender(scene({ sessionId: 'known-local-task', remoteHostId: null, deviceLinkDeviceId: null, composerHeaderTarget: portalHost }));
    });
    expect(within(portalHost).getByRole('button', { name: 'Watch Points' })).toBeTruthy();
    expect(within(portalHost).getByRole('button', { name: 'Local Tool' })).toBeTruthy();
  } finally {
    view.unmount();
    portalHost.remove();
    remoteProjectsStore.clear();
    remoteProjectsStore.__resetPinnedOriginsForTest();
    __resetStickySessionOriginForTest();
  }
});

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

  onSend.mockClear();
  view.rerender(<ChatInput {...remoteProps} allowManagedSourceSwitch={false} />);
  await act(async () => { h.editor!.commands.setContent('<p>Pinned remote task</p>'); });
  await act(async () => { fireEvent.click(sendBtn()); });
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  expect(onSend.mock.calls[0][6]?.managedSourceRecovery).toBeUndefined();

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
        local(localPayload);
        remote(push, stamp);
      });
      expect(error).toHaveBeenCalledExactlyOnceWith('newChat.chatInput.' + key, { duration: 6000 });
    } finally {
      setDataOwnerGeneration(originalOwner.dataOwnerId, originalOwner.generation);
    }
  });
});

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
  await waitFor(() => expect(screen.getByRole('textbox', { name: 'Message' })).toBeTruthy());
  await act(async () => { h.editor!.commands.setContent('<p>Hello remote</p>'); });
  const send = screen.getByRole('button', { name: 'newChat.sendButton.send' }) as HTMLButtonElement;
  expect(send.disabled).toBe(false);
  await act(async () => { fireEvent.click(send); });
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  expect(onSend.mock.calls[0][1]).toBe('remote-only');
  expect(onSend.mock.calls[0][6]).toEqual(expect.objectContaining({ providerId: 'openai' }));
});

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

function codeagentClaudeProvider(): ProviderView {
  return {
    ...sshProvider(
      'codeagent',
      [
        sshModel('codeagent/maas-qwen4-max-aliyun-codeagent', { name: 'Qwen4 Max' }),
        sshModel('codeagent/claude-sonnet-4-6', { name: 'Claude Sonnet 4.6' }),
      ],
      'claude-code',
    ),
    name: 'Remote Codeagent',
    source: 'user',
  };
}

it('commits local provider Claude Code model switches in an SSH session even when remote Codex fails and no live window is reported yet', async () => {
  h.remoteStatus = 'error';
  h.localProviders = [codeagentClaudeProvider()];
  h.setModel.mockResolvedValueOnce({ deferred: false });
  render(<ChatInput {...props} sessionId="ssh-cc-cold-switch" runtimeAgentKind="claude-code" vendorKey="cc"
    deviceLinkDeviceId={null} remoteHostId="builder" hideRuntimeControls={false}
    initialModel="codeagent/maas-qwen4-max-aliyun-codeagent" initialProviderId="codeagent"
    initialEffort="high" onSend={vi.fn()} />);
  await waitFor(() => expect(h.selectProvider).toBeTypeOf('function'));
  let applied: void | boolean = false;
  await act(async () => {
    applied = await h.selectProvider!('codeagent', 'codeagent/claude-sonnet-4-6', 'high', false);
  });
  expect(applied).toBe(true);
  expect(h.setModel).toHaveBeenCalledTimes(1);
  expect(h.setModel.mock.calls[0].slice(0, 3)).toEqual([
    'ssh-cc-cold-switch',
    'codeagent/claude-sonnet-4-6',
    'codeagent',
  ]);
});

describe('Stop while a sent message is starting', () => {
  afterEach(cleanup);

  it('offers Stop from the button and Escape before the turn runs, and hides it once the start settles', () => {
    const onStop = vi.fn();
    const composer = (isSendStarting: boolean) => <ChatInput {...props} sessionId="send-starting"
      isStreaming={false} isAgentBusy={false} isSendStarting={isSendStarting} onStop={onStop} onSend={vi.fn()} />;
    const view = render(composer(true));
    fireEvent.click(screen.getByRole('button', { name: /stop/i }));
    expect(onStop).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(view.container.querySelector('.ProseMirror')!, { key: 'Escape' });
    expect(onStop).toHaveBeenCalledTimes(2);
    view.rerender(composer(false));
    expect(screen.queryByRole('button', { name: /stop/i })).toBeNull();
  });
});

describe('Claude Code model picker during a running turn', () => {
  const sessionId = 'cc-running-switch';
  const target = 'codeagent/claude-sonnet-4-6';

  afterEach(() => {
    cleanup();
    h.renderRealModelSelector = false;
    h.switchSessionAgent.mockReset();
    makerChatStore.purgeSession(sessionId);
  });

  async function openPicker(
    remoteHostId: string | null,
    contextWindow: number,
    provider: ProviderView = codeagentClaudeProvider(),
    running = true,
  ) {
    h.renderRealModelSelector = true;
    h.remoteStatus = 'error';
    h.localProviders = [provider];
    makerChatStore.__applyStatusUpdateForTest(sessionId, {
      sessionId, status: running ? 'Working' : 'Done', isRunning: running, tokenUsage: 0, contextTokens: 5_000, contextWindow,
    });
    const view = render(<ChatInput {...props} sessionId={sessionId} runtimeAgentKind="claude-code" vendorKey="cc"
      deviceLinkDeviceId={null} remoteHostId={remoteHostId} sessionOrcaRole={null}
      hideRuntimeControls={false} isStreaming={running} isAgentBusy={running} onStop={vi.fn()}
      messages={[{ role: 'assistant', content: running ? 'Working' : 'Done' }]}
      initialModel="codeagent/maas-qwen4-max-aliyun-codeagent" initialProviderId="codeagent"
      initialEffort="high" onSend={vi.fn()} />);
    const trigger = view.container.querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!;
    fireEvent.click(trigger);
    const option = await screen.findByRole('option', { name: /Claude Sonnet 4\.6/ });
    return { trigger, option };
  }

  it('offers local models over SSH without requesting the failing Codex catalog or showing its error', async () => {
    const { option } = await openPicker('builder', 0);
    expect(option.getAttribute('aria-disabled')).not.toBe('true');
    expect(h.sshCatalogHosts.every(host => host === null)).toBe(true);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  async function checkDeferredChoice(remoteHostId: string | null, contextWindow: number) {
    const { trigger, option } = await openPicker(remoteHostId, contextWindow);
    await act(async () => { fireEvent.click(option); });
    expect.soft(getToastSnapshot()).toContainEqual(expect.objectContaining({
      variant: 'success', message: expect.stringMatching(/deferred/i),
    }));
    expect.soft(trigger.getAttribute('aria-expanded')).toBe('false');
  }

  it('confirms the deferred choice in a local session', async () => {
    h.switchSessionAgent.mockResolvedValueOnce({
      switched: false, deferred: true, agentKind: 'claude-code', model: target, engineReady: true,
    });
    await checkDeferredChoice(null, 200_000);
    expect(h.switchSessionAgent.mock.calls.map(call => call.slice(0, 4))).toEqual([
      [sessionId, 'claude-code', target, 'codeagent'],
    ]);
  });

  it.each([0, 200_000])('explains why the switch is blocked over SSH while the turn is running with a reported window of %i', async contextWindow => {
    const { trigger, option } = await openPicker('builder', contextWindow);
    await act(async () => { fireEvent.click(option); });
    expect(h.setModel).not.toHaveBeenCalled();
    expect(getToastSnapshot()).toContainEqual(expect.objectContaining({
      variant: 'error', message: 'ipcError.MODEL_SWITCH_TASK_RUNNING',
    }));
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
  });

  it('commits the local choice over SSH once the turn is idle', async () => {
    h.setModel.mockResolvedValueOnce({ deferred: false });
    const { trigger, option } = await openPicker('builder', 200_000, codeagentClaudeProvider(), false);
    await act(async () => { fireEvent.click(option); });
    expect(h.setModel.mock.calls.map(call => call.slice(0, 3))).toEqual([[sessionId, target, 'codeagent']]);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  function codeagentProviderWith(models: ReturnType<typeof sshModel>[]): ProviderView {
    return {
      ...sshProvider('codeagent', models, 'claude-code'),
      name: 'Remote Codeagent',
      source: 'user',
    };
  }

  it('explains the blocked switch over SSH when the session\'s current window is unknown', async () => {
    const provider = codeagentProviderWith([sshModel(target, { name: 'Claude Sonnet 4.6', contextWindow: 200_000 })]);
    const { trigger, option } = await openPicker('builder', 0, provider, false);
    expect(option.getAttribute('aria-disabled')).not.toBe('true');
    await act(async () => { fireEvent.click(option); });
    expect(h.setModel).not.toHaveBeenCalled();
    expect(getToastSnapshot()).toContainEqual(expect.objectContaining({
      variant: 'error', message: 'ipcError.MODEL_WINDOW_CURRENT_CONTEXT_UNKNOWN',
    }));
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
  });

  it('explains the blocked switch over SSH when the session\'s target window is unknown', async () => {
    const provider = codeagentProviderWith([
      sshModel('codeagent/maas-qwen4-max-aliyun-codeagent', { name: 'Qwen4 Max', contextWindow: 200_000 }),
      sshModel(target, { name: 'Claude Sonnet 4.6', contextWindow: 0 }),
    ]);
    const { trigger, option } = await openPicker('builder', 200_000, provider, false);
    expect(option.getAttribute('aria-disabled')).not.toBe('true');
    await act(async () => { fireEvent.click(option); });
    expect(h.setModel).not.toHaveBeenCalled();
    expect(getToastSnapshot()).toContainEqual(expect.objectContaining({
      variant: 'error', message: 'ipcError.MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN',
    }));
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
  });
});

it('shares picker retry with the draft selection and sends the recovered host model', async () => {
  h.remoteStatus = 'error';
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

describe('new remote task while the other computer is busy', () => {
  const model = sshModel('gpt-6-astra');
  const ready = () => {
    h.deviceProvidersError = null;
    h.deviceProviders = [sshNativeCodexProvider([model])];
  };
  const draftProps = {
    ...props, sessionId: undefined, hideRuntimeControls: false, initialModel: model.id,
    initialProviderId: 'openai', initialEffort: 'high' as const,
  };
  beforeEach(() => {
    h.deviceProviders = [];
    h.deviceProvidersError = '[DEVICE_LINK_BUSY] busy';
    h.deviceCapabilities = {
      availableModels: [{ id: model.id, displayName: model.name, contextWindow: model.contextWindow,
        efforts: ['low', 'high'], defaultEffort: 'high' }],
      hasFastMode: false, effortLevels: [], permissionModes: [],
    };
  });
  afterEach(() => {
    h.deviceProviders = [];
    h.deviceProvidersError = null;
    h.deviceCapabilities = null;
  });
  const sendButton = () => screen.getByRole('button', { name: 'newChat.sendButton.send' }) as HTMLButtonElement;
  const compose = async (view: ReturnType<typeof render>) => {
    await waitFor(() => expect(view.container.querySelector('[contenteditable]')).not.toBeNull());
    await act(async () => { h.editor!.commands.setContent('<p>Start remotely</p>'); });
  };

  it('waits after one click and sends the original text once the models and defaults arrive', async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    const reload = vi.fn();
    const element = (status: 'loading' | 'ready' | 'error', error?: string) => <ChatInput {...draftProps}
      onSend={onSend} remoteDraftDefaults={{ status, error, reload }} />;
    const view = render(element('error', '[DEVICE_LINK_BUSY] busy'));
    await compose(view);
    expect(sendButton().disabled).toBe(false);
    await act(async () => { fireEvent.click(sendButton()); });
    expect(await screen.findByText('newChat.modelSelector.remoteSendWaiting')).toBeTruthy();
    expect(sendButton().disabled).toBe(true);
    expect(h.editor!.isEditable).toBe(false);
    expect(reload).toHaveBeenCalled();
    expect(getToastSnapshot()).toEqual([]);

    vi.useFakeTimers();
    ready();
    await act(async () => { view.rerender(element('loading')); });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(onSend).not.toHaveBeenCalled();
    vi.useRealTimers();
    await act(async () => { view.rerender(element('ready')); });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0][0]).toBe('Start remotely');
    expect(onSend.mock.calls[0][1]).toBe(model.id);
    await waitFor(() => expect(screen.queryByText('newChat.modelSelector.remoteSendWaiting')).toBeNull());
    expect(getToastSnapshot()).toEqual([]);
  });

  it('keeps the text and does not send after cancelling', async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    const view = render(<ChatInput {...draftProps} onSend={onSend} />);
    await compose(view);
    await act(async () => { fireEvent.click(sendButton()); });
    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'newChat.modelSelector.remoteSendWaitingCancel' }));
    });
    vi.useFakeTimers();
    ready();
    await act(async () => { view.rerender(<ChatInput {...draftProps} onSend={onSend} />); });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(onSend).not.toHaveBeenCalled();
    expect(h.editor!.getText()).toBe('Start remotely');
    expect(h.editor!.isEditable).toBe(true);
  });

  it('still blocks sending when access was revoked', async () => {
    h.deviceProvidersError = '[ACCESS_REVOKED] denied';
    const onSend = vi.fn().mockResolvedValue(true);
    const view = render(<ChatInput {...draftProps} onSend={onSend} />);
    await compose(view);
    expect(sendButton().disabled).toBe(true);
    await act(async () => {
      fireEvent.keyDown(view.container.querySelector('[contenteditable]')!, { key: 'Enter', code: 'Enter' });
    });
    await waitFor(() => expect(getToastSnapshot()).toHaveLength(1));
    expect(screen.queryByText('newChat.modelSelector.remoteSendWaiting')).toBeNull();
    expect(onSend).not.toHaveBeenCalled();
  });

  it('hands a permanent defaults failure to the draft route instead of waiting', async () => {
    ready();
    const onSend = vi.fn().mockResolvedValue(false);
    const view = render(<ChatInput {...draftProps} onSend={onSend}
      remoteDraftDefaults={{ status: 'error', error: '[ACCESS_REVOKED] denied', reload: vi.fn() }} />);
    await compose(view);
    await act(async () => { fireEvent.click(sendButton()); });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('newChat.modelSelector.remoteSendWaiting')).toBeNull();
  });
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

it('preserves pending editor input when the removed project references are cleared', async () => {
  const key = 'removed-project-editor';
  saveComposerDraft(key, { attachments: [], text: { type: 'doc', content: [{
    type: 'paragraph', content: [
      { type: 'mentionChip', attrs: { kind: 'file', path: 'old.ts' } },
      { type: 'text', text: 'before' },
    ],
  }] } });
  const view = render(<ChatInput {...props} draftKey={key} onSend={vi.fn()} />);
  try {
    await waitFor(() => expect(h.editor?.getText()).toContain('before'));
    act(() => {
      h.editor!.chain().setTextSelection(h.editor!.state.doc.content.size - 1).insertContent(' after').run();
      stripDraftProjectMentions(key);
    });
    const content = [{ type: 'text', text: 'before after' }];
    expect(h.editor!.getJSON().content?.[0].content).toEqual(content);
    expect(getComposerDraft(key)?.text?.content?.[0].content).toEqual(content);
  } finally {
    view.unmount();
    clearDraft(key);
  }
});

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

function companionProps() {
  h.localProviders = [sshNativeCodexProvider([sshModel('fixture-chat')])];
  return { ...props, deviceLinkDeviceId: null, initialModel: 'fixture-chat', initialProviderId: 'openai' };
}

it.each([
  { scenario: 'new text and image in place', switchTask: false, newText: 'Send only this new draft' },
  { scenario: 'new text and image after switching', switchTask: true, newText: 'Send only this new draft' },
  { scenario: 'new image only after switching', switchTask: true, newText: '' },
  { scenario: 'new image still loading', switchTask: false, newText: '', pendingImage: true },
  { scenario: 'no new draft', switchTask: false, newText: null },
])('keeps the correct next send after a refused /clear ($scenario)', async ({ scenario, switchTask, newText, pendingImage }) => {
  const source = `clear-recheck-source-${scenario}`;
  const next = `clear-recheck-next-${scenario}`;
  const command = '/CLEAR ignored argument';
  const image = {
    id: 'old-image', name: 'screenshot.png', path: 'clipboard://old-image',
    mimeType: 'image/png', ext: '.png', size: 1, category: 'image' as const, base64: 'AA==',
  };
  const replacement = { ...image, id: 'new-image', path: 'clipboard://new-image', base64: 'AQ==' };
  const onSend = vi.fn<NonNullable<ComponentProps<typeof ChatInput>['onSend']>>().mockResolvedValue(true);
  const inputProps = { ...companionProps(), onSend };

  function Composer({ task }: { task: string }) {
    const attachmentState = useAttachments(task, task);
    return <ChatInput {...inputProps} sessionId={task} draftKey={task} attachmentState={attachmentState} />;
  }

  roster.commands = [{ kind: 'desktop', name: 'clear' }];
  saveComposerDraft(source, { text: plainTextToTiptapDoc(command), attachments: [image] });
  const view = render(<Composer task={source} />);
  await act(async () => {});
  const persistEffort = Promise.withResolvers<void>();
  const pending = getEffortChangeCoordinator().enqueue(source, () => persistEffort.promise);
  const send = () => fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.send' }));
  let pendingAttachment: ReturnType<typeof trackPendingDraftAttachment> | undefined;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    h.editor!.view.setProps({ handleScrollToSelection: () => true });
    expect(h.editor!.getText()).toBe(command);
    await act(async () => { send(); });
    expect(getComposerDraft(source)).toBeUndefined();
    expect(onSend).not.toHaveBeenCalled();

    if (pendingImage) {
      pendingAttachment = trackPendingDraftAttachment(source);
    } else if (newText !== null) {
      await act(async () => {
        h.editor!.commands.setContent(newText);
        saveComposerDraft(source, { text: newText ? plainTextToTiptapDoc(newText) : null, attachments: [replacement] });
      });
    }
    if (switchTask) {
      view.rerender(<Composer task={next} />);
      await act(async () => { h.editor!.commands.setContent('Other task draft'); });
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(onSend).not.toHaveBeenCalled();
    if (pendingAttachment) {
      await act(async () => {
        const draft = getComposerDraft(source);
        saveComposerDraft(source, { text: draft?.text ?? null, attachments: [...(draft?.attachments ?? []), replacement] });
        pendingAttachment?.release();
      });
    }
    if (switchTask) {
      expect(h.editor!.getText()).toBe('Other task draft');
      view.rerender(<Composer task={source} />);
    }

    await act(async () => { persistEffort.resolve(); await pending; });
    await act(async () => { send(); });
    expect(onSend).toHaveBeenCalledOnce();
    expect.soft(onSend.mock.calls[0][0]).toBe(newText ?? command);
    expect.soft(onSend.mock.calls[0][4]?.map(({ id }) => id)).toEqual([newText === null ? image.id : replacement.id]);
  } finally {
    pendingAttachment?.release();
    await act(async () => { persistEffort.resolve(); await pending; });
    view.unmount();
    vi.useRealTimers();
    roster.commands = null;
    clearDraft(source);
    clearDraft(next);
  }
});

it('restores a local /clear and its attachment when effort preflight rejects before React commits clearFiles', async () => {
  const source = 'clear-dirty-effort-source';
  const command = '/clear with image';
  const image = {
    id: 'sent-image', name: 'screenshot.png', path: 'clipboard://sent-image',
    mimeType: 'image/png', ext: '.png', size: 1, category: 'image' as const, base64: 'AA==',
  };
  const onSend = vi.fn<NonNullable<ComponentProps<typeof ChatInput>['onSend']>>().mockResolvedValue(true);
  const inputProps = { ...companionProps(), onSend };

  const clearFilesSpy = vi.fn();
  const restoreFilesSpy = vi.fn();
  let deferredClear: (() => void) | undefined;
  const flushClear = () => {
    const run = deferredClear;
    deferredClear = undefined;
    run?.();
  };
  function Composer() {
    const [files, setFiles] = useState<ComponentProps<typeof ChatInput>['attachmentState']['attachments']>([image]);
    const attachmentState: ComponentProps<typeof ChatInput>['attachmentState'] = {
      ...attachments,
      attachments: files,
      hasAttachments: files.length > 0,
      clearFiles: () => {
        clearFilesSpy(files.map(({ id }) => id));
        deferredClear = () => setFiles([]);
      },
      restoreFiles: (next) => {
        restoreFilesSpy(next.map(({ id }) => id));
        flushClear();
        setFiles([...next]);
        return [...next];
      },
    };
    return <ChatInput {...inputProps} sessionId={source} draftKey={source} attachmentState={attachmentState} />;
  }

  roster.commands = [{ kind: 'desktop', name: 'clear' }];
  h.listening = true;
  const stopVoice = Promise.withResolvers<void>();
  h.stop.mockImplementationOnce(() => stopVoice.promise);
  saveComposerDraft(source, { text: plainTextToTiptapDoc(command), attachments: [image] });
  const coordinator = getEffortChangeCoordinator();
  coordinator.publishRuntimeEffort(source, 'high', async () => {
    throw new Error('effort failed');
  });
  await coordinator.awaitRuntimeSettled(source);
  expect(coordinator.isRuntimeDirty(source)).toBe(true);

  const view = render(<Composer />);
  await act(async () => {});
  try {
    h.editor!.view.setProps({ handleScrollToSelection: () => true });
    expect(h.editor!.getText()).toBe(command);
    await act(async () => {
      fireEvent.keyDown(view.container.querySelector('[contenteditable]') as HTMLElement, { key: 'Enter', code: 'Enter' });
      stopVoice.resolve();
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
    });
    await act(async () => {
      flushClear();
    });
    expect(h.stop).toHaveBeenCalledOnce();
    expect(onSend).not.toHaveBeenCalled();
    expect(clearFilesSpy).toHaveBeenCalledOnce();
    expect(clearFilesSpy.mock.calls[0]).toEqual([[image.id]]);
    expect(restoreFilesSpy).toHaveBeenCalledOnce();
    expect(restoreFilesSpy.mock.calls[0]).toEqual([[image.id]]);
    expect(h.editor!.getText({ blockSeparator: '\n' }).split('\n').filter(Boolean)).toEqual([command]);
    expect(getComposerDraft(source)?.attachments.map(({ id }) => id)).toEqual([image.id]);
  } finally {
    coordinator.suppressRuntimeEffort(source);
    view.unmount();
    roster.commands = null;
    clearDraft(source);
  }
});

it.each([
  { scenario: 'runtime skills pending', stage: 'effort', status: 'pending', switchTask: false },
  { scenario: 'command roster still loading', stage: 'effort', status: null, switchTask: false },
  { scenario: 'runtime skills pending after switching', stage: 'effort', status: 'pending', switchTask: true },
  { scenario: 'dispatch failed before resolving', stage: 'unresolved', status: 'loaded', switchTask: false },
  { scenario: 'resolved as a skill', stage: 'send', status: 'pending', switchTask: false },
  { scenario: 'resolved as a skill after the palette settled', stage: 'send', status: 'loaded', switchTask: false },
  { scenario: 'resolved as a skill after switching', stage: 'send', status: 'pending', switchTask: true },
])('keeps a refused skill prompt named clear and the newer draft ($scenario)', async ({ scenario, stage, status, switchTask }) => {
  const source = `clear-skill-source-${scenario}`;
  const next = `clear-skill-next-${scenario}`;
  const command = '/clear summarize the skill input';
  const image = {
    id: 'skill-image', name: 'skill.png', path: 'clipboard://skill-image',
    mimeType: 'image/png', ext: '.png', size: 1, category: 'image' as const, base64: 'AA==',
  };
  const replacement = { ...image, id: 'new-image', path: 'clipboard://new-image', base64: 'AQ==' };
  const reply = Promise.withResolvers<boolean>();
  const onSend = vi.fn<NonNullable<ComponentProps<typeof ChatInput>['onSend']>>(
    (_text, _model, _effort, _permission, _files, _mentions, options) => {
      if (stage === 'send') options?.onLocalClearResolved?.(false);
      return reply.promise;
    },
  );
  const inputProps = { ...companionProps(), runtimeAgentKind: 'pi' as const, onSend };
  function Composer({ task }: { task: string }) {
    const attachmentState = useAttachments(task, task);
    return <ChatInput {...inputProps} sessionId={task} draftKey={task} attachmentState={attachmentState} />;
  }
  if (status) {
    roster.commands = [{ kind: 'desktop', name: 'clear' }];
    roster.onLoad = (_agentKind, _workingDir, options) => {
      (options as { onPiRuntimeStatus?: (value: string) => void }).onPiRuntimeStatus?.(status);
    };
  }
  saveComposerDraft(source, { text: plainTextToTiptapDoc(command), attachments: [image] });
  const view = render(<Composer task={source} />);
  await act(async () => {});
  const persistEffort = Promise.withResolvers<void>();
  const pending = stage === 'effort'
    ? getEffortChangeCoordinator().enqueue(source, () => persistEffort.promise)
    : undefined;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    h.editor!.view.setProps({ handleScrollToSelection: () => true });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.send' })); });
    expect(getComposerDraft(source)).toBeUndefined();
    await act(async () => {
      h.editor!.commands.setContent('Newer draft');
      saveComposerDraft(source, { text: plainTextToTiptapDoc('Newer draft'), attachments: [replacement] });
    });
    if (switchTask) {
      view.rerender(<Composer task={next} />);
      await act(async () => { h.editor!.commands.setContent('Other task draft'); });
    }
    await act(async () => {
      reply.resolve(false);
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(onSend).toHaveBeenCalledTimes(stage === 'effort' ? 0 : 1);
    if (switchTask) {
      expect(h.editor!.getText()).toBe('Other task draft');
      view.rerender(<Composer task={source} />);
      await act(async () => {});
    }
    const lines = h.editor!.getText({ blockSeparator: '\n' }).split('\n').filter(Boolean);
    expect.soft(lines).toEqual(stage === 'send' ? [command, 'Newer draft'] : ['Newer draft', command]);
    expect(getComposerDraft(source)?.attachments.map(({ id }) => id)).toEqual([image.id, replacement.id]);

    await act(async () => { persistEffort.resolve(); await pending; });
    onSend.mockClear();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.send' })); });
    expect(onSend).toHaveBeenCalledOnce();
    const [resent, , , , files] = onSend.mock.calls[0];
    expect.soft(resent.startsWith('/')).toBe(stage === 'send');
    expect(resent).toContain(command);
    expect(resent).toContain('Newer draft');
    expect(files?.map(({ id }) => id)).toEqual([image.id, replacement.id]);
  } finally {
    await act(async () => { reply.resolve(false); persistEffort.resolve(); await pending; });
    view.unmount();
    vi.useRealTimers();
    roster.commands = null;
    roster.onLoad = null;
    clearDraft(source);
    clearDraft(next);
  }
});

it.each([
  { skills: 'unreadable', switchTask: false, keeps: true },
  { skills: 'unreadable', switchTask: true, keeps: true },
  { skills: 'refreshing', switchTask: false, keeps: true },
  { skills: 'unreadable after a refresh', switchTask: false, keeps: true },
  { skills: 'read again', switchTask: false, keeps: false },
])('keeps a refused /clear while project skills could still own it (skills $skills, switch=$switchTask)', async ({ skills, switchTask, keeps }) => {
  const source = `clear-roster-source-${skills}`;
  const next = `clear-roster-next-${skills}`;
  const command = '/clear summarize the skill input';
  const image = {
    id: 'skill-image', name: 'skill.png', path: 'clipboard://skill-image',
    mimeType: 'image/png', ext: '.png', size: 1, category: 'image' as const, base64: 'AA==',
  };
  const replacement = { ...image, id: 'new-image', path: 'clipboard://new-image', base64: 'AQ==' };
  const refresh = new Set<() => void>();
  const listAgentSkills = vi.fn(async (): Promise<{ success: boolean; skills?: UnifiedCommand[] }> => (
    skills === 'unreadable' || skills === 'read again' ? { success: false } : {
      success: true, skills: [],
    }
  ));
  const maker = new Proxy(api.maker, { get: (target, name) => {
    if (name === 'listDesktopCommands') return async () => ({ success: true, commands: [{ kind: 'desktop', name: 'clear' }] });
    if (name === 'listAgentCommands') return async () => ({ success: true, commands: [] });
    if (name === 'listAgentSkills') return listAgentSkills;
    if (name === 'onPiPackagesChanged') return (listener: () => void) => {
      refresh.add(listener);
      return () => refresh.delete(listener);
    };
    return Reflect.get(target, name);
  } });
  window.electronAPI = new Proxy(api, { get: (target, name) => name === 'maker' ? maker : Reflect.get(target, name) });
  const onSend = vi.fn<NonNullable<ComponentProps<typeof ChatInput>['onSend']>>().mockResolvedValue(false);
  const inputProps = { ...companionProps(), onSend };
  function Composer({ task }: { task: string }) {
    const attachmentState = useAttachments(task, task);
    return <ChatInput {...inputProps} sessionId={task} draftKey={task} attachmentState={attachmentState} />;
  }
  saveComposerDraft(source, { text: plainTextToTiptapDoc(command), attachments: [image] });
  const view = render(<Composer task={source} />);
  await waitFor(() => expect(listAgentSkills).toHaveBeenCalled());
  await act(async () => {});
  if (skills === 'refreshing' || skills === 'unreadable after a refresh' || skills === 'read again') {
    const reads = listAgentSkills.mock.calls.length;
    if (skills === 'refreshing') listAgentSkills.mockReturnValue(new Promise(() => {}));
    else listAgentSkills.mockResolvedValue(skills === 'read again' ? { success: true, skills: [] } : { success: false });
    await act(async () => { for (const listener of refresh) listener(); });
    expect(listAgentSkills.mock.calls.length).toBeGreaterThan(reads);
  }
  const persistEffort = Promise.withResolvers<void>();
  const pending = getEffortChangeCoordinator().enqueue(source, () => persistEffort.promise);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    h.editor!.view.setProps({ handleScrollToSelection: () => true });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.send' })); });
    expect(getComposerDraft(source)).toBeUndefined();
    await act(async () => {
      h.editor!.commands.setContent('Newer draft');
      saveComposerDraft(source, { text: plainTextToTiptapDoc('Newer draft'), attachments: [replacement] });
    });
    if (switchTask) {
      view.rerender(<Composer task={next} />);
      await act(async () => { h.editor!.commands.setContent('Other task draft'); });
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    if (switchTask) {
      expect(h.editor!.getText()).toBe('Other task draft');
      view.rerender(<Composer task={source} />);
      await act(async () => {});
    }
    expect(onSend).not.toHaveBeenCalled();
    const lines = h.editor!.getText({ blockSeparator: '\n' }).split('\n').filter(Boolean);
    expect.soft(lines).toEqual(keeps ? ['Newer draft', command] : ['Newer draft']);
    expect(getComposerDraft(source)?.attachments.map(({ id }) => id))
      .toEqual(keeps ? [image.id, replacement.id] : [replacement.id]);
  } finally {
    await act(async () => { persistEffort.resolve(); await pending; });
    view.unmount();
    vi.useRealTimers();
    clearDraft(source);
    clearDraft(next);
  }
});

it.each([
  { message: 'Plain message', switchTask: false, newer: true },
  { message: 'Plain message', switchTask: true, newer: true },
  { message: 'Plain message', switchTask: false, newer: false },
  { message: '/clear skill input', switchTask: false, newer: true },
  { message: '/clear skill input', switchTask: true, newer: true },
])('removes a restored send once after its working directory is accepted ($message, switch=$switchTask, newer=$newer)', async ({ message, switchTask, newer }) => {
  const source = 'deferred-directory-source';
  const next = 'deferred-directory-next';
  const image = {
    id: 'sent-image', name: 'sent.png', path: 'clipboard://sent-image',
    mimeType: 'image/png', ext: '.png', size: 1, category: 'image' as const, base64: 'AA==',
  };
  const replacement = { ...image, id: 'new-image', path: 'clipboard://new-image', base64: 'AQ==' };
  let accept: (() => void) | undefined;
  const reply = Promise.withResolvers<boolean>();
  const onSend = vi.fn<NonNullable<ComponentProps<typeof ChatInput>['onSend']>>(
    (_text, _model, _effort, _permission, _files, _mentions, options) => {
      if (message.startsWith('/clear')) options?.onLocalClearResolved?.(false);
      accept = options?.onDeferredAccepted;
      return reply.promise;
    },
  );
  const inputProps = { ...companionProps(), onSend };
  function Composer({ task }: { task: string }) {
    const attachmentState = useAttachments(task, task);
    return <ChatInput {...inputProps} sessionId={task} draftKey={task} attachmentState={attachmentState} />;
  }
  const lines = () => h.editor!.getText({ blockSeparator: '\n' }).split('\n').filter(Boolean);
  const attachmentIds = () => (getComposerDraft(source)?.attachments ?? []).map(({ id }) => id);
  saveComposerDraft(source, { text: plainTextToTiptapDoc(message), attachments: [image] });
  const view = render(<Composer task={source} />);
  try {
    h.editor!.view.setProps({ handleScrollToSelection: () => true });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.send' })); });
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    if (newer) {
      await act(async () => {
        h.editor!.commands.setContent('Newer draft');
        saveComposerDraft(source, { text: plainTextToTiptapDoc('Newer draft'), attachments: [replacement] });
      });
    }
    await act(async () => { reply.resolve(false); });
    expect(lines()).toEqual(newer ? [message, 'Newer draft'] : [message]);
    expect(attachmentIds()).toEqual(newer ? [image.id, replacement.id] : [image.id]);

    if (switchTask) {
      view.rerender(<Composer task={next} />);
      await act(async () => { h.editor!.commands.setContent('Other task draft'); });
    }
    await act(async () => { accept!(); });
    if (switchTask) {
      expect(h.editor!.getText()).toBe('Other task draft');
      view.rerender(<Composer task={source} />);
      await act(async () => {});
    }
    expect(lines()).toEqual(newer ? ['Newer draft'] : []);
    expect(attachmentIds()).toEqual(newer ? [replacement.id] : []);

    await act(async () => { h.editor!.commands.setContent(plainTextToTiptapDoc(message)); });
    await act(async () => { accept!(); });
    expect(lines()).toEqual([message]);
    expect(onSend).toHaveBeenCalledOnce();
  } finally {
    await act(async () => { reply.resolve(false); });
    view.unmount();
    clearDraft(source);
    clearDraft(next);
  }
});

it.each([
  { switchBack: false, newer: true },
  { switchBack: false, newer: false },
  { switchBack: true, newer: true },
])('removes a spilled inline image after a restored send is accepted (switchBack=$switchBack, newer=$newer)', async ({ switchBack, newer }) => {
  const source = 'deferred-directory-inline-source';
  const next = 'deferred-directory-inline-next';
  const url = 'cindy-media://blobs/' + 'b'.repeat(64) + '.png';
  const payload = 'YWFh'.repeat(3 * 1024 * 1024);
  const image = {
    id: 'sent-image', name: 'sent.png', path: 'clipboard://sent-image',
    mimeType: 'image/png', ext: '.png', size: payload.length * 0.75, category: 'image' as const, base64: payload,
  };
  const replacement = { ...image, id: 'new-image', path: 'clipboard://new-image', size: 1, base64: 'AQ==' };
  const cacheImageFromBuffer = vi.fn(async () => ({ url }));
  window.electronAPI = new Proxy(api, {
    get: (target, name) => (name === 'cacheImageFromBuffer' ? cacheImageFromBuffer : Reflect.get(target, name)),
  });
  let accept: (() => void) | undefined;
  const reply = Promise.withResolvers<boolean>();
  const onSend = vi.fn<NonNullable<ComponentProps<typeof ChatInput>['onSend']>>(
    (_text, _model, _effort, _permission, _files, _mentions, options) => {
      accept = options?.onDeferredAccepted;
      return reply.promise;
    },
  );
  const inputProps = { ...companionProps(), onSend };
  function Composer({ task }: { task: string }) {
    const attachmentState = useAttachments(task, task);
    return <ChatInput {...inputProps} sessionId={task} draftKey={task} attachmentState={attachmentState} />;
  }
  const lines = () => h.editor!.getText({ blockSeparator: '\n' }).split('\n').filter(Boolean);
  const attachmentIds = () => (getComposerDraft(source)?.attachments ?? []).map(({ id }) => id);
  saveComposerDraft(source, { text: plainTextToTiptapDoc('Plain message'), attachments: [image] });
  const view = render(<Composer task={source} />);
  try {
    h.editor!.view.setProps({ handleScrollToSelection: () => true });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.send' })); });
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    if (newer) {
      await act(async () => {
        h.editor!.commands.setContent('Newer draft');
        saveComposerDraft(source, { text: plainTextToTiptapDoc('Newer draft'), attachments: [replacement] });
      });
    }
    await act(async () => { reply.resolve(false); });
    expect(lines()).toEqual(newer ? ['Plain message', 'Newer draft'] : ['Plain message']);
    expect(attachmentIds()).toEqual(newer ? [image.id, replacement.id] : [image.id]);

    view.rerender(<Composer task={next} />);
    await act(async () => { h.editor!.commands.setContent('Other task draft'); });
    await waitFor(() => {
      expect(cacheImageFromBuffer).toHaveBeenCalledOnce();
      expect(getComposerDraft(source)?.attachments.find((file) => file.id === image.id)?.url).toBe(url);
    });
    if (switchBack) {
      view.rerender(<Composer task={source} />);
      await act(async () => {});
    }
    await act(async () => { accept!(); });
    if (!switchBack) {
      expect(h.editor!.getText()).toBe('Other task draft');
      view.rerender(<Composer task={source} />);
      await act(async () => {});
    }
    expect(lines()).toEqual(newer ? ['Newer draft'] : []);
    expect(attachmentIds()).toEqual(newer ? [replacement.id] : []);
  } finally {
    await act(async () => { reply.resolve(false); });
    view.unmount();
    window.electronAPI = api;
    clearDraft(source);
    clearDraft(next);
  }
});

it('keeps text entered immediately after a plain send in the next draft', async () => {
  const onSend = vi.fn().mockResolvedValue(true);
  render(<ChatInput {...companionProps()} sessionId="queue-shortcut" onSend={onSend} />);
  await act(async () => { h.editor!.commands.setContent('<p>First message</p>'); });
  const send = screen.getByRole('button', { name: 'newChat.sendButton.send' });
  await act(async () => {
    fireEvent.click(send);
    h.editor!.commands.insertContent('Next draft');
  });
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  expect(onSend.mock.calls[0][0]).toBe('First message');
  expect(h.editor!.getText()).toBe('Next draft');
});

it.each([
  { scenario: 'text and image after switching', text: 'New draft after clear', image: true, switchTask: true, accepted: true },
  { scenario: 'attachment only after switching', text: '', image: true, switchTask: true, accepted: true },
  { scenario: 'retyped command in the same task', text: '/clear', image: false, switchTask: false, accepted: true },
  { scenario: 'no new draft', text: '', image: false, switchTask: false, accepted: true },
  { scenario: 'unaccepted after switching', text: 'New draft after clear', image: true, switchTask: true, accepted: false },
  { scenario: 'unaccepted with retyped command', text: '/clear', image: false, switchTask: false, accepted: false },
])('preserves draft ownership on a delayed /clear result ($scenario)', async ({ text, image, switchTask, accepted }) => {
  const source = 'clear-origin-task';
  const next = 'clear-next-task';
  const reply = Promise.withResolvers<boolean>();
  const onSend = vi.fn<NonNullable<ComponentProps<typeof ChatInput>['onSend']>>(
    async (_text, _model, _effort, _permission, _files, _mentions, options) => {
      options?.onLocalClearResolved?.(true);
      const sent = await reply.promise;
      if (sent) options?.onDeferredAccepted?.();
      return sent;
    },
  );
  const inputProps = { ...companionProps(), onSend };
  const view = render(<ChatInput {...inputProps} sessionId={source} draftKey={source} />);
  try {
    h.editor!.view.setProps({ handleScrollToSelection: () => true });
    await act(async () => { h.editor!.commands.setContent('<p>/clear</p>'); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.send' })); });
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    expect(onSend.mock.calls[0][0]).toBe('/clear');
    expect(h.editor!.getText()).toBe('');
    expect(getComposerDraft(source)).toBeUndefined();

    await act(async () => { h.editor!.commands.setContent(text); });
    if (text) await waitFor(() => expect(getComposerDraft(source)?.text).toEqual(plainTextToTiptapDoc(text)));
    const replacementImage = {
      id: 'replacement', name: 'replacement.png', path: 'clipboard://replacement', mimeType: 'image/png',
      ext: '.png', size: 1, category: 'image' as const,
    };
    if (image) {
      act(() => {
        saveComposerDraft(source, {
          text: text ? plainTextToTiptapDoc(text) : null,
          attachments: [replacementImage],
        });
      });
    }

    if (switchTask) {
      view.rerender(<ChatInput {...inputProps} sessionId={next} draftKey={next} />);
      await act(async () => { h.editor!.commands.setContent('<p>Another task draft</p>'); });
      await waitFor(() => expect(getComposerDraft(next)?.text).toEqual(plainTextToTiptapDoc('Another task draft')));
    }
    await act(async () => { reply.resolve(accepted); });

    if (switchTask) {
      expect(getComposerDraft(next)?.text).toEqual(plainTextToTiptapDoc('Another task draft'));
      view.rerender(<ChatInput {...inputProps} sessionId={source} draftKey={source} />);
    }
    if (image) expect(getComposerDraft(source)?.attachments).toEqual([replacementImage]);
    if (text) expect(getComposerDraft(source)?.text).toEqual(plainTextToTiptapDoc(text));
    await waitFor(() => expect(h.editor!.getText({ blockSeparator: '|' })).toBe(text));
    expect(onSend).toHaveBeenCalledOnce();
  } finally {
    await act(async () => { reply.resolve(false); });
    view.unmount();
    clearDraft(source);
    clearDraft(next);
  }
});

describe('a refused local /clear racing the delayed draft save', () => {
  const source = 'clear-delayed-save-source';
  const command = '/clear old';
  const sentImage = {
    id: 'sent-image', name: 'sent.png', path: 'clipboard://sent-image',
    mimeType: 'image/png', ext: '.png', size: 1, category: 'image' as const, base64: 'AA==',
  };
  const newImage = { ...sentImage, id: 'new-image', path: 'clipboard://new-image', base64: 'AQ==' };
  const lines = () => h.editor!.getText({ blockSeparator: '\n' }).split('\n').filter(Boolean);
  const attachmentIds = () => (getComposerDraft(source)?.attachments ?? []).map(({ id }) => id);

  async function start() {
    const reply = Promise.withResolvers<boolean>();
    const onSend = vi.fn<NonNullable<ComponentProps<typeof ChatInput>['onSend']>>(
      (_text, _model, _effort, _permission, _files, _mentions, options) => {
        options?.onLocalClearResolved?.(true);
        return reply.promise;
      },
    );
    const inputProps = { ...companionProps(), onSend };
    function Composer() {
      const attachmentState = useAttachments(source, source);
      return <ChatInput {...inputProps} sessionId={source} draftKey={source} attachmentState={attachmentState} />;
    }
    const open = async () => {
      const view = render(<Composer />);
      await act(async () => {});
      h.editor!.view.setProps({ handleScrollToSelection: () => true });
      return view;
    };
    const send = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.send' })); });
    saveComposerDraft(source, { text: plainTextToTiptapDoc(command), attachments: [sentImage] });
    const view = await open();
    await send();
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    expect(onSend.mock.calls[0][0]).toBe(command);
    expect(onSend.mock.calls[0][4]?.map(({ id }) => id)).toEqual([sentImage.id]);
    expect(lines()).toEqual([]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await act(async () => { h.editor!.commands.setContent('Temporary'); await vi.advanceTimersByTimeAsync(120); });
    expect(getComposerDraft(source)?.text).toEqual(plainTextToTiptapDoc('Temporary'));
    return { reply, onSend, open, send, view };
  }

  afterEach(() => {
    cleanup();
    clearDraft(source);
    vi.useRealTimers();
  });

  it.each([
    { scenario: 'just deleted', newer: '', wait: 0, image: false, close: false, text: [command], files: ['sent-image'] },
    { scenario: 'deleted just before the save', newer: '', wait: 119, image: false, close: false, text: [command], files: ['sent-image'] },
    { scenario: 'deleted and saved', newer: '', wait: 120, image: false, close: false, text: [command], files: ['sent-image'] },
    { scenario: 'replaced just now', newer: 'Newer draft', wait: 0, image: false, close: false, text: ['Newer draft'], files: [] },
    { scenario: 'replaced just before the save', newer: 'Newer draft', wait: 119, image: false, close: false, text: ['Newer draft'], files: [] },
    { scenario: 'text deleted but a new image kept', newer: '', wait: 0, image: true, close: false, text: [], files: ['new-image'] },
    { scenario: 'deleted and closed', newer: '', wait: 0, image: false, close: true, text: [command], files: ['sent-image'] },
    { scenario: 'replaced and closed', newer: 'Newer draft', wait: 0, image: false, close: true, text: ['Newer draft'], files: [] },
  ])('restores the text and image only when no newer draft is left ($scenario)', async ({ newer, wait, image, close, text, files }) => {
    const f = await start();
    if (image) await act(async () => { saveComposerDraft(source, { text: plainTextToTiptapDoc('Temporary'), attachments: [newImage] }); });
    await act(async () => { h.editor!.commands.setContent(newer, { emitUpdate: true }); await vi.advanceTimersByTimeAsync(wait); });
    if (wait < 120) expect(getComposerDraft(source)?.text).toEqual(plainTextToTiptapDoc('Temporary'));
    if (close) f.view.unmount();
    await act(async () => { f.reply.resolve(false); });
    if (close) await f.open();
    expect(lines()).toEqual(text);
    await act(async () => { await vi.runOnlyPendingTimersAsync(); });
    expect(lines()).toEqual(text);
    expect(attachmentIds()).toEqual(files);

    f.onSend.mockClear();
    f.onSend.mockResolvedValue(true);
    await f.send();
    expect(f.onSend).toHaveBeenCalledOnce();
    expect(f.onSend.mock.calls[0][0].trim()).toBe(text.join('\n'));
    expect((f.onSend.mock.calls[0][4] ?? []).map(({ id }) => id)).toEqual(files);
  });

  it.each([
    { scenario: 'deleted', newer: '' },
    { scenario: 'replaced', newer: 'Newer draft' },
  ])('leaves the same task of the next account alone ($scenario)', async ({ newer }) => {
    const previousOwner = getDataOwnerGeneration();
    const nextOwner = 'clear-delayed-save-next-owner';
    const f = await start();
    try {
      await act(async () => {
        h.editor!.commands.setContent(newer, { emitUpdate: true });
        setDataOwnerGeneration(nextOwner);
        setComposerDraftOwner(nextOwner);
        saveComposerDraft(source, { text: plainTextToTiptapDoc('Next account draft'), attachments: [newImage] });
      });
      await act(async () => { f.reply.resolve(false); });
      await act(async () => { await vi.runOnlyPendingTimersAsync(); });
      expect(getComposerDraft(source)?.text).toEqual(plainTextToTiptapDoc('Next account draft'));
      expect(attachmentIds()).toEqual([newImage.id]);
      f.view.unmount();
      await f.open();
      expect(lines()).toEqual(['Next account draft']);
      expect(attachmentIds()).toEqual([newImage.id]);
    } finally {
      cleanup();
      clearDraft(source);
      setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
      setComposerDraftOwner(previousOwner.dataOwnerId);
    }
  });
});

describe('a refused local /clear after its composer was rebuilt', () => {
  const source = 'clear-rebuilt-source';
  const other = 'clear-rebuilt-other';
  const command = '/clear old';
  const sentImage = {
    id: 'rebuilt-sent-image', name: 'sent.png', path: 'clipboard://rebuilt-sent-image',
    mimeType: 'image/png', ext: '.png', size: 1, category: 'image' as const, base64: 'AA==',
  };
  const newImage = { ...sentImage, id: 'rebuilt-new-image', path: 'clipboard://rebuilt-new-image', base64: 'AQ==' };
  const linesOf = (editor: Editor) => editor.getText({ blockSeparator: '\n' }).split('\n').filter(Boolean);
  const attachmentIds = (task = source) => (getComposerDraft(task)?.attachments ?? []).map(({ id }) => id);
  const storedText = (task = source) => getComposerDraft(task)?.text ?? null;
  const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const write = (editor: Editor, text: string) => act(async () => { editor.commands.setContent(text, { emitUpdate: true }); });

  async function start(keepOriginalOn?: string, owner: 'desktop' | 'skill' | 'unresolved' = 'desktop') {
    const reply = Promise.withResolvers<boolean>();
    const onSend = vi.fn<NonNullable<ComponentProps<typeof ChatInput>['onSend']>>(
      (_text, _model, _effort, _permission, _files, _mentions, options) => {
        if (owner !== 'unresolved') options?.onLocalClearResolved?.(owner === 'desktop');
        return reply.promise;
      },
    );
    const inputProps = { ...companionProps(), onSend, ...(owner === 'desktop' ? {} : { runtimeAgentKind: 'pi' as const }) };
    function Composer({ task }: { task: string }) {
      const attachmentState = useAttachments(task, task);
      return <ChatInput {...inputProps} sessionId={task} draftKey={task} attachmentState={attachmentState} />;
    }
    const open = async (task = source) => {
      const previous = h.editor;
      const view = render(<Composer task={task} />);
      await act(async () => {});
      const editor = h.editor!;
      expect(editor).not.toBe(previous);
      editor.view.setProps({ handleScrollToSelection: () => true });
      return { editor, view };
    };
    saveComposerDraft(source, { text: plainTextToTiptapDoc(command), attachments: [sentImage] });
    const original = await open();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.send' })); });
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    expect(onSend.mock.calls[0][0]).toBe(command);
    expect(onSend.mock.calls[0][4]?.map(({ id }) => id)).toEqual([sentImage.id]);
    expect(storedText()).toBeNull();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    if (keepOriginalOn) await act(async () => { original.view.rerender(<Composer task={keepOriginalOn} />); });
    else {
      original.view.unmount();
      await wait(1);
      expect(original.editor.isDestroyed).toBe(true);
    }
    const refuse = () => act(async () => {
      if (owner === 'unresolved') reply.reject(new Error('Skill preparation failed'));
      else reply.resolve(false);
    });
    return { onSend, open, original, refuse };
  }

  afterEach(() => {
    cleanup();
    clearDraft(source);
    clearDraft(other);
    vi.useRealTimers();
  });

  it.each([
    { scenario: 'just deleted', newer: '', waited: 0, image: false, text: [command], files: [sentImage.id] },
    { scenario: 'deleted just before the save', newer: '', waited: 119, image: false, text: [command], files: [sentImage.id] },
    { scenario: 'deleted and saved', newer: '', waited: 120, image: false, text: [command], files: [sentImage.id] },
    { scenario: 'replaced just now', newer: 'Newer draft', waited: 0, image: false, text: ['Newer draft'], files: [] },
    { scenario: 'replaced just before the save', newer: 'Newer draft', waited: 119, image: false, text: ['Newer draft'], files: [] },
    { scenario: 'text deleted but a new image kept', newer: '', waited: 0, image: true, text: [], files: [newImage.id] },
  ])('restores the text and image only when no newer draft is left ($scenario)', async ({ newer, waited, image, text, files }) => {
    const f = await start();
    const { editor } = await f.open();
    await write(editor, 'Temporary');
    await wait(120);
    if (image) await act(async () => { saveComposerDraft(source, { text: plainTextToTiptapDoc('Temporary'), attachments: [newImage] }); });
    await write(editor, newer);
    await wait(waited);
    if (waited < 120) expect(storedText()).toEqual(plainTextToTiptapDoc('Temporary'));
    await f.refuse();
    expect(linesOf(editor)).toEqual(text);
    await wait(240);
    expect(linesOf(editor)).toEqual(text);
    expect(attachmentIds()).toEqual(files);

    f.onSend.mockClear();
    f.onSend.mockResolvedValue(true);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.send' })); });
    expect(f.onSend).toHaveBeenCalledOnce();
    expect(f.onSend.mock.calls[0][0].trim()).toBe(text.join('\n'));
    expect((f.onSend.mock.calls[0][4] ?? []).map(({ id }) => id)).toEqual(files);
  });

  it.each([
    { owner: 'unresolved', waited: 0, prior: '', expected: `First words\n\n${command}` },
    { owner: 'unresolved', waited: 119, prior: '', expected: `First words\n\n${command}` },
    { owner: 'unresolved', waited: 119, prior: 'Temporary', expected: `First words\n\n${command}` },
    { owner: 'desktop', waited: 119, prior: '', expected: 'First words' },
    { owner: 'skill', waited: 120, prior: '', expected: `${command}\n\nFirst words` },
  ] as const)('keeps the rebuilt draft in the right order on refusal (owner=$owner waited=$waited prior=$prior)', async ({ owner, waited, prior, expected }) => {
    const f = await start(undefined, owner);
    const { editor } = await f.open();
    expect(editor.isEditable).toBe(true);
    if (prior) {
      await write(editor, prior);
      await wait(120);
    }
    await write(editor, 'First words');
    await wait(waited);
    expect(storedText()).toEqual(waited === 120 ? plainTextToTiptapDoc('First words') : prior ? plainTextToTiptapDoc(prior) : null);
    await f.refuse();
    const files = owner === 'desktop' ? [] : [sentImage.id];
    const checkDraft = () => {
      expect(editor.getText({ blockSeparator: '\n' })).toBe(expected);
      expect(storedText()).toEqual(plainTextToTiptapDoc(expected));
      expect(attachmentIds()).toEqual(files);
    };
    checkDraft();
    await wait(240);
    checkDraft();

    f.onSend.mockResolvedValue(true);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.send' })); });
    expect(f.onSend).toHaveBeenCalledTimes(2);
    expect(f.onSend.mock.calls[1][0]).toBe(expected);
    expect((f.onSend.mock.calls[1][4] ?? []).map(({ id }) => id)).toEqual(files);
  });

  it('keeps the first words typed into the rebuilt composer before they are saved', async () => {
    const f = await start();
    const { editor } = await f.open();
    await write(editor, 'First words');
    expect(storedText()).toBeNull();
    await f.refuse();
    await wait(240);
    expect(linesOf(editor)).toEqual(['First words']);
    expect(storedText()).toEqual(plainTextToTiptapDoc('First words'));
    expect(attachmentIds()).toEqual([]);
  });

  it.each([
    { edited: 0, waited: 0 }, { edited: 0, waited: 119 },
    { edited: 1, waited: 0 }, { edited: 1, waited: 119 },
  ])('restores beside another empty composer (edited=$edited waited=$waited)', async ({ edited, waited }) => {
    const f = await start();
    const editors = [(await f.open()).editor, (await f.open()).editor];
    await write(editors[edited], 'Temporary');
    await wait(120);
    await write(editors[edited], '');
    await wait(waited);
    await f.refuse();
    await wait(240);
    expect(linesOf(editors[edited])).toEqual([command]);
    expect(storedText()?.content?.[0]).toEqual(plainTextToTiptapDoc(command).content![0]);
    expect(attachmentIds()).toEqual([sentImage.id]);
  });

  it.each([
    { deleted: 0, saved: true }, { deleted: 1, saved: true },
    { deleted: 0, saved: false }, { deleted: 1, saved: false },
  ])('keeps the draft of another composer (deleted=$deleted saved=$saved)', async ({ deleted, saved }) => {
    const f = await start();
    const editors = [(await f.open()).editor, (await f.open()).editor];
    const kept = editors[1 - deleted];
    await write(editors[deleted], 'Temporary');
    await wait(120);
    await write(kept, 'Other draft');
    if (saved) await wait(120);
    await write(editors[deleted], '');
    await f.refuse();
    expect(linesOf(kept)).toEqual(['Other draft']);
    await wait(240);
    expect(linesOf(kept)).toEqual(['Other draft']);
    expect(linesOf(editors[deleted])).toEqual([]);
    expect(attachmentIds()).toEqual([]);
  });

  it.each([0, 1])('keeps unsaved first words in either open composer (edited=%s)', async (edited) => {
    const f = await start();
    const editors = [(await f.open()).editor, (await f.open()).editor];
    await write(editors[edited], 'First words');
    await f.refuse();
    await wait(240);
    expect(linesOf(editors[edited])).toEqual(['First words']);
    expect(storedText()).toEqual(plainTextToTiptapDoc('First words'));
    expect(attachmentIds()).toEqual([]);
  });

  it('leaves another task alone while its original composer shows that task', async () => {
    saveComposerDraft(other, { text: plainTextToTiptapDoc('Other task'), attachments: [newImage] });
    const f = await start(other);
    const { editor } = await f.open();
    await write(editor, 'Temporary');
    await wait(120);
    await write(f.original.editor, 'Other task edited');
    await write(editor, '');
    await f.refuse();
    expect(storedText(other)).toEqual(plainTextToTiptapDoc('Other task'));
    expect(linesOf(editor)).toEqual([command]);
    expect(attachmentIds()).toEqual([sentImage.id]);
    await wait(240);
    expect(linesOf(f.original.editor)).toEqual(['Other task edited']);
    expect(storedText(other)).toEqual(plainTextToTiptapDoc('Other task edited'));
    expect(attachmentIds(other)).toEqual([newImage.id]);
  });

  it.each([
    { newer: '', returned: false }, { newer: 'Newer draft', returned: false },
    { newer: '', returned: true }, { newer: 'Newer draft', returned: true },
  ])('ignores a result from before an account switch (newer=$newer returned=$returned)', async ({ newer, returned }) => {
    const previousOwner = getDataOwnerGeneration();
    const nextOwner = 'clear-rebuilt-next-owner';
    const f = await start();
    const { editor, view } = await f.open();
    await write(editor, 'Temporary');
    await wait(120);
    await write(editor, newer);
    try {
      await act(async () => {
        setDataOwnerGeneration(nextOwner);
        setComposerDraftOwner(nextOwner);
        saveComposerDraft(source, { text: plainTextToTiptapDoc('Next account draft'), attachments: [newImage] });
      });
      if (returned) {
        await act(async () => {
          setDataOwnerGeneration(previousOwner.dataOwnerId);
          setComposerDraftOwner(previousOwner.dataOwnerId);
        });
      }
      await f.refuse();
      await wait(240);
      if (returned) {
        expect(linesOf(editor)).toEqual(newer ? [newer] : []);
        expect(attachmentIds()).toEqual([]);
        await act(async () => {
          setDataOwnerGeneration(nextOwner);
          setComposerDraftOwner(nextOwner);
        });
      }
      view.unmount();
      expect(storedText()).toEqual(plainTextToTiptapDoc('Next account draft'));
      expect(attachmentIds()).toEqual([newImage.id]);
      const reopened = await f.open();
      expect(linesOf(reopened.editor)).toEqual(['Next account draft']);
    } finally {
      cleanup();
      clearDraft(source);
      setDataOwnerGeneration(previousOwner.dataOwnerId, previousOwner.generation);
      setComposerDraftOwner(previousOwner.dataOwnerId);
      clearDraft(source);
    }
  });
});

it.each(['click', 'Tab', 'Enter'] as const)('keeps a recommendation alongside the call action and accepts it with %s', async (accept) => {
  const onSend = vi.fn().mockResolvedValue(true);
  const onStartVoiceConversation = vi.fn();
  const inputProps = { ...companionProps(), sessionId: 'queue-shortcut', onSend, onStartVoiceConversation };
  const view = render(<ChatInput {...inputProps} />);
  await act(async () => { h.editor!.commands.clearContent(); });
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
  expect(call.disabled).toBe(false);
  view.rerender(<ChatInput {...inputProps} voiceConversationActive />);
  expect(h.editor?.isEditable).toBe(true);
  expect((send as HTMLButtonElement).disabled).toBe(false);
  await act(async () => { fireEvent.click(send); });
  await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
  expect(onSend.mock.calls[0][0]).toBe('Keep this draft');
  expect(screen.queryByRole('button', { name: 'bots.voiceMode.startConversation' })).toBeNull();
  expect((screen.getByRole('button', { name: 'newChat.sendButton.send' }) as HTMLButtonElement).disabled).toBe(true);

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

  expect(h.editor?.isEditable).toBe(true);
  const dictation = screen.getByRole('button', { name: 'newChat.chatInput.voiceInput.start' }) as HTMLButtonElement;
  expect(dictation.disabled).toBe(false);

  const modelSelector = screen.getByTestId('model-selector') as HTMLButtonElement;
  const permissionSelector = screen.getByTestId('permission-selector') as HTMLButtonElement;
  expect(modelSelector.disabled).toBe(false);
  expect(permissionSelector.disabled).toBe(false);
  await act(async () => { await h.selectPermissionMode?.('acceptEdits'); });
  expect(onPermissionModeDidChange).toHaveBeenCalledWith('acceptEdits');

  const stopButtons = screen.getAllByRole('button', { name: 'newChat.sendButton.stop' }) as HTMLButtonElement[];
  expect(stopButtons).toHaveLength(1);
  expect(stopButtons[0]!.disabled).toBe(false);
  fireEvent.click(stopButtons[0]!);
  expect(onStop).toHaveBeenCalledTimes(1);

  await act(async () => { h.editor?.commands.setContent('<p>Typed during voice call</p>'); });
  const stopWithDraft = screen.getAllByRole('button', { name: 'newChat.sendButton.stop' }) as HTMLButtonElement[];
  expect(stopWithDraft).toHaveLength(1);
  const sendWithDraft = screen.getByRole('button', { name: /newChat\.sendButton\.(send|queue|steer)/ }) as HTMLButtonElement;
  expect(sendWithDraft.disabled).toBe(false);
  await act(async () => { fireEvent.click(sendWithDraft); });
  await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
  expect(onSend.mock.calls[0][0]).toBe('Typed during voice call');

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
  fireEvent.click(action);
  expect(onStartVoiceConversation).toHaveBeenCalledOnce();
});

it('stops immediately on one Escape and tells it apart from the stop button', async () => {
  const onStop = vi.fn();
  render(<ChatInput {...companionProps()} onSend={vi.fn()} onStop={onStop} isStreaming />);
  await waitFor(() => expect(h.editor).not.toBeNull());
  await act(async () => { h.editor?.commands.clearContent(); });
  fireEvent.keyDown(h.editor!.view.dom, { key: 'Escape', code: 'Escape' });
  expect(onStop.mock.calls).toEqual([['escape-key']]);
  fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.stop' }));
  expect(onStop.mock.calls).toEqual([['escape-key'], ['stop-button']]);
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

describe('ChatInput inline Skill selection', () => {
  const skills = [
    { kind: 'agent-skill', name: 'demo', source: 'skill', scope: 'repo', path: '/workspace/.agents/skills/demo/SKILL.md', runtimeStatus: 'loaded' },
    { kind: 'agent-skill', name: 'lib', source: 'skill', scope: 'repo', path: '/workspace/.agents/skills/lib/SKILL.md', runtimeStatus: 'loaded' },
  ] as const;

  beforeEach(async () => {
    const actual = await vi.importActual<typeof palette>('../SlashCommandPalette');
    vi.spyOn(palette, 'SlashCommandPalette').mockImplementation(actual.SlashCommandPalette);
    Element.prototype.scrollIntoView ??= () => {};
  });

  afterEach(() => {
    window.electronAPI = api;
    clearDraft('inline-skill-draft-restore');
    roster.commands = null;
    roster.onLoad = null;
  });

  async function mount(onSend: ReturnType<typeof vi.fn>, sessionId = 'inline-skill-selection', commands: readonly UnifiedCommand[] = skills) {
    roster.commands = commands;
    roster.onLoad = vi.fn();
    render(<ChatInput {...companionProps()} sessionId={sessionId} onSend={onSend} />);
    await waitFor(() => expect(h.editor).not.toBeNull());
    await waitFor(() => expect(roster.onLoad).toHaveBeenCalled());
    h.editor!.view.setProps({ handleScrollToSelection: () => true });
    await act(async () => { await Promise.resolve(); });
  }

  async function typeSlashQuery(editor: Editor, query: string) {
    await act(async () => {
      const from = editor.state.selection.from;
      const insert = () => editor.state.tr.insertText('/', from, from);
      expect(editor.view.props.handleTextInput?.(editor.view, from, from, '/', insert)).toBe(false);
      editor.chain().insertContent('/').run();
      editor.chain().insertContent(query).run();
    });
  }

  it('reuses loaded Skills inline and reloads commands for the next leading slash', async () => {
    await mount(vi.fn().mockResolvedValue(true));
    const editor = h.editor!;
    const reads = vi.fn();
    roster.onLoad = reads;
    await act(async () => {
      editor.commands.setContent('<p>text</p>');
      editor.commands.setTextSelection(5);
    });
    await typeSlashQuery(editor, 'demo');
    expect(document.body.contains(await screen.findByRole('button', { name: 'demo' }))).toBe(true);
    expect(reads).not.toHaveBeenCalled();
    await act(async () => {
      editor.commands.setContent('<p>/</p>');
      editor.commands.setTextSelection(2);
    });
    await waitFor(() => expect(reads).toHaveBeenCalled());
  });

  it('retries a pending Pi catalog when an inline query has no matching Skill yet', async () => {
    vi.useFakeTimers();
    roster.commands = [skills[1]];
    let status: 'pending' | 'loaded' = 'pending';
    roster.onLoad = (_agentKind, _workingDir, options) => {
      (options as { onPiRuntimeStatus?: (value: string) => void }).onPiRuntimeStatus?.(status);
    };
    render(<ChatInput {...props} sessionId="pi-inline-retry" deviceLinkDeviceId={null}
      runtimeAgentKind="pi" vendorKey="pi" onSend={vi.fn()} />);
    const editor = h.editor!;
    editor.view.setProps({ handleScrollToSelection: () => true });
    await act(async () => {
      editor.commands.setContent('<p>正文</p>');
      editor.commands.setTextSelection(3);
    });
    await typeSlashQuery(editor, 'demo');
    expect(screen.queryByRole('button', { name: 'demo' })).toBeNull();

    status = 'loaded';
    roster.commands = [...roster.commands, { ...skills[0], scope: 'user', origin: 'package' }];
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(screen.queryByRole('button', { name: 'demo' })).toBeTruthy();
  });

  it.each(['正文', 'abc'])('inserts a selected Skill after %s and preserves text after the caret', async prefix => {
    const onSend = vi.fn().mockResolvedValue(true);
    await mount(onSend);
    const editor = h.editor!;
    await act(async () => {
      editor.commands.setContent(`<p>${prefix}后文</p>`);
      editor.commands.setTextSelection(1 + prefix.length);
    });
    await typeSlashQuery(editor, 'demo');
    await act(async () => { fireEvent.keyDown(editor.view.dom, { key: 'Tab', code: 'Tab' }); });

    expect(editor.getText()).toBe(`${prefix} /demo 后文`);
    expect(editor.state.selection.from).toBe(1 + `${prefix} /demo `.length);
    expect(onSend).not.toHaveBeenCalled();
  });

  it.each(['moved', 'removed', 'empty'])('resolves the keyboard-selected Skill after the roster is refreshed (%s)', async change => {
    localStorage.clear();
    _resetComposerSendShortcutPreferenceForTests();
    const onSend = vi.fn().mockResolvedValue(true);
    let refreshRoster: (() => void) | undefined;
    window.electronAPI = new Proxy(api, {
      get: (target, name) => name === 'skillhub'
        ? { onLocalStateChanged: (callback: () => void) => { refreshRoster = callback; return noOp; } }
        : Reflect.get(target, name),
    });
    await mount(onSend);
    const editor = h.editor!;
    await act(async () => {
      editor.commands.setContent('<p>说明</p>');
      editor.commands.setTextSelection(1 + '说明'.length);
    });
    await typeSlashQuery(editor, 'de');
    fireEvent.keyDown(editor.view.dom, { key: 'ArrowDown', code: 'ArrowDown' });
    const selected = () => screen.getByRole('button', { name: 'demo' }).hasAttribute(MENU_CURRENT_ROW_ATTR);
    expect(selected()).toBe(true);
    const delta = { ...skills[0], name: 'delta' };
    roster.commands = change === 'moved' ? [delta, { ...skills[0] }] : change === 'removed' ? [delta] : [];
    act(() => refreshRoster?.());
    if (change !== 'empty') await screen.findByRole('button', { name: 'delta' });
    if (change === 'moved') expect(selected()).toBe(true);
    else await waitFor(() => expect(screen.queryByRole('button', { name: 'demo' })).toBeNull());
    await act(async () => { fireEvent.keyDown(editor.view.dom, { key: 'Enter', code: 'Enter' }); });

    expect(onSend).not.toHaveBeenCalled();
    expect(editor.getText()).toBe(change === 'moved' ? '说明 /demo ' : '说明/de');
    if (change !== 'moved') {
      await act(async () => { fireEvent.keyDown(editor.view.dom, { key: 'Enter', code: 'Enter' }); });
      await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
      expect(onSend.mock.calls[0][0]).toBe('说明/de');
    }
  });

  it('keeps inline Skills available after a same-owner generation change but isolates another owner', async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    const previous = getDataOwnerGeneration();
    try {
      setDataOwnerGeneration('inline-owner');
      await mount(onSend, 'inline-skill-owner');
      const editor = h.editor!;
      act(() => setDataOwnerGeneration('inline-owner'));
      act(() => { editor.commands.insertContent('abc'); });
      await typeSlashQuery(editor, 'demo');
      expect(screen.getByRole('button', { name: 'demo' })).toBeTruthy();
      fireEvent.keyDown(editor.view.dom, { key: 'Tab', code: 'Tab' });
      expect(editor.getText()).toBe('abc /demo ');

      act(() => setDataOwnerGeneration('another-owner'));
      act(() => { editor.commands.insertContent('src'); });
      await typeSlashQuery(editor, 'lib');
      expect(screen.queryByRole('button', { name: 'lib' })).toBeNull();
      fireEvent.keyDown(editor.view.dom, { key: 'Tab', code: 'Tab' });
      expect(editor.getText()).toBe('abc /demo src/lib');
      expect(onSend).not.toHaveBeenCalled();
    } finally {
      cleanup();
      setDataOwnerGeneration(previous.dataOwnerId, previous.generation);
    }
  });

  it('does not treat a restored same-position path slash as the previously typed inline Skill trigger', async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    const sessionId = 'inline-skill-draft-restore';
    await mount(onSend, sessionId);
    const editor = h.editor!;
    await act(async () => {
      editor.commands.setContent('<p>abc</p>');
      editor.commands.setTextSelection(1 + 'abc'.length);
    });
    await typeSlashQuery(editor, 'demo');
    expect(editor.getText()).toBe('abc/demo');

    act(() => saveComposerDraft(sessionId, { text: plainTextToTiptapDoc('src/lib'), attachments: [] }));
    await waitFor(() => expect(editor.getText()).toBe('src/lib'));
    await act(async () => { fireEvent.keyDown(editor.view.dom, { key: 'Tab', code: 'Tab' }); });

    expect(editor.getText()).toBe('src/lib');
    expect(onSend).not.toHaveBeenCalled();
  });

  it('moves Tab from a hovered unavailable Skill to an available Skill before inserting', async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    await mount(onSend, 'inline-skill-unavailable-hover', [
      { ...skills[0], name: 'demo-unavailable', runtimeStatus: 'discovered' },
      skills[0],
    ]);
    const editor = h.editor!;
    await act(async () => {
      editor.commands.setContent('<p>说明</p>');
      editor.commands.setTextSelection(1 + '说明'.length);
    });
    await typeSlashQuery(editor, 'demo');
    const unavailable = screen.getByRole('button', { name: /demo-unavailable/ });
    fireEvent.mouseEnter(unavailable);
    expect(unavailable.hasAttribute(MENU_CURRENT_ROW_ATTR)).toBe(true);
    await act(async () => { fireEvent.keyDown(editor.view.dom, { key: 'Tab', code: 'Tab' }); });

    expect(screen.getByRole('button', { name: 'demo' }).hasAttribute(MENU_CURRENT_ROW_ATTR)).toBe(true);
    expect(editor.getText()).toBe('说明/demo');
    expect(onSend).not.toHaveBeenCalled();
    await act(async () => { fireEvent.keyDown(editor.view.dom, { key: 'Tab', code: 'Tab' }); });

    expect(editor.getText()).toBe('说明 /demo ');
    expect(onSend).not.toHaveBeenCalled();
  });

  it('cycles permissions on Shift+Tab without accepting an inline Skill', async () => {
    roster.commands = skills;
    h.deviceCapabilities = {
      availableModels: [], hasFastMode: false, effortLevels: [],
      permissionModes: [{ id: 'ask', displayName: 'Ask' }, { id: 'auto', displayName: 'Auto' }],
    };
    const onModeChange = vi.fn();
    try {
      render(<ChatInput {...props} sessionId={undefined} draftKey="inline-permission"
        deviceLinkDeviceId={null} hideRuntimeControls={false} vendorKey="cc" runtimeAgentKind="claude-code"
        initialPermissionMode="ask" onPermissionModeDidChange={onModeChange} onSend={vi.fn()} />);
      const editor = h.editor!;
      editor.view.setProps({ handleScrollToSelection: () => true });
      act(() => { editor.commands.insertContent('src'); });
      await typeSlashQuery(editor, 'lib');
      await screen.findByRole('button', { name: 'lib' });
      await act(async () => { fireEvent.keyDown(editor.view.dom, { key: 'Tab', code: 'Tab', shiftKey: true }); });
      expect(editor.getText()).toBe('src/lib');
      expect(onModeChange).toHaveBeenCalledWith('auto');
    } finally {
      h.deviceCapabilities = null;
    }
  });

  it('excludes an inline Skill replaced by a project plugin setup action', async () => {
    roster.commands = [{ ...skills[0], name: 'pr' }];
    const input = { ...companionProps(), sessionId: 'inline-plugin-setup', onSend: vi.fn() };
    const view = render(<ChatInput {...input} />);
    const editor = h.editor!;
    editor.view.setProps({ handleScrollToSelection: () => true });
    act(() => { editor.commands.insertContent('正文'); });
    await typeSlashQuery(editor, 'pr');
    await screen.findByRole('button', { name: 'pr' });

    const onSelect = vi.fn();
    view.rerender(<ChatInput {...input} pluginSkillSetup={{
      entries: [{ skillName: 'pr', description: 'needs GitHub', replacesInstalled: true }], onSelect,
    }} />);
    expect(screen.queryByRole('button', { name: 'pr' })).toBeNull();
    fireEvent.keyDown(editor.view.dom, { key: 'Tab', code: 'Tab' });
    expect(editor.getText()).toBe('正文/pr');
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('sends an unselected skill-like English path unchanged when Enter is pressed', async () => {
    localStorage.clear();
    _resetComposerSendShortcutPreferenceForTests();
    const onSend = vi.fn().mockResolvedValue(true);
    await mount(onSend);
    const editor = h.editor!;
    await act(async () => {
      editor.commands.setContent('<p>src</p>');
      editor.commands.setTextSelection(1 + 'src'.length);
    });
    await typeSlashQuery(editor, 'lib');
    await act(async () => { fireEvent.keyDown(editor.view.dom, { key: 'Enter', code: 'Enter' }); });

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0][0]).toBe('src/lib');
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

it('loads plugin-engine skills for a remote plugin engine session even before its catalogue arrives', async () => {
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
    expect(calls.every((opts) => opts?.skipAgentSkills === false)).toBe(true);
    expect(calls.every((opts) => opts?.pluginEngineSkills === true)).toBe(true);
    expect(calls.every((opts) => opts?.skipAgentCommands === true)).toBe(true);
  } finally {
    roster.onLoad = null;
    roster.commands = null;
  }
});

it('forces palette reads on open when discovery reuse is not bounded locally, while local Pi keeps reusing the roster', async () => {
  const calls: Array<{ opts?: Record<string, unknown>; deviceId?: string }> = [];
  roster.commands = [];
  roster.onLoad = (...args: unknown[]) => {
    calls.push({
      opts: args[2] as Record<string, unknown> | undefined,
      deviceId: args[3] as string | undefined,
    });
  };
  const typeSlash = async () => {
    await act(async () => {
      h.editor!.commands.setContent('<p>/</p>');
      h.editor!.commands.setTextSelection(2);
    });
    await waitFor(() => expect(calls.length).toBeGreaterThan(0));
  };
  try {
    render(<ChatInput {...props} sessionId="device-link-palette" onSend={vi.fn().mockResolvedValue(true)} />);
    await waitFor(() => expect(calls.length).toBeGreaterThan(0));
    expect(calls.every(({ opts }) => opts?.forceReload !== true)).toBe(true);
    calls.length = 0;
    await typeSlash();
    expect(calls.some(({ opts }) => opts?.forceReload === true)).toBe(true);
    expect(calls.every(({ deviceId }) => deviceId === 'test-host')).toBe(true);

    cleanup();
    calls.length = 0;
    render(<ChatInput {...props} sessionId="local-codex-palette" runtimeAgentKind="codex" deviceLinkDeviceId={null} onSend={vi.fn().mockResolvedValue(true)} />);
    await waitFor(() => expect(calls.length).toBeGreaterThan(0));
    calls.length = 0;
    await typeSlash();
    expect(calls.some(({ opts }) => opts?.forceReload === true)).toBe(true);

    cleanup();
    calls.length = 0;
    render(<ChatInput {...props} sessionId="local-pi-palette" runtimeAgentKind="pi" deviceLinkDeviceId={null} onSend={vi.fn().mockResolvedValue(true)} />);
    await waitFor(() => expect(calls.length).toBeGreaterThan(0));
    calls.length = 0;
    await typeSlash();
    expect(calls.every(({ opts }) => opts?.forceReload !== true)).toBe(true);
  } finally {
    roster.onLoad = null;
    roster.commands = null;
  }
});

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

it('closes toasts that lost their removal timers and frees their slots', () => {
  const onClose = vi.fn();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const stuck = ['first', 'second', 'third'].map((message) => toast.info(message, { onClose }));
  stuck.forEach((id) => toast.dismiss(id));
  vi.useRealTimers();
  toast.info('queued');
  expect(getToastSnapshot().map(({ message, exiting }) => [message, exiting])).toEqual([['third', true], ['second', true], ['first', true]]);
  expect(onClose).not.toHaveBeenCalled();

  resetToasts();
  expect(onClose).toHaveBeenCalledTimes(3);
  toast.info('visible');
  expect(getToastSnapshot().map(({ message, exiting }) => [message, exiting])).toEqual([['visible', false]]);
});

describe('permission mode shortcut feedback', () => {
  const permissionCaps: AgentCapabilities = {
    availableModels: [],
    hasFastMode: false,
    effortLevels: [],
    permissionModes: [
      { id: 'ask', displayName: 'Ask' },
      { id: 'auto', displayName: 'Auto' },
      { id: 'bypassPermissions', displayName: 'Full access' },
    ],
  };

  function setupPermissionFeedbackHarness() {
    h.deviceCapabilities = permissionCaps;
    h.t = (key: string, options?: Record<string, unknown>) => {
      if (key === 'newChat.chatInput.permissionSwitched') {
        return `Permission: ${String(options?.mode ?? '')}`;
      }
      if (key === 'newChat.permissionSelector.modes.codex.auto.label') {
        return 'Codex Auto';
      }
      if (typeof options?.defaultValue === 'string') return options.defaultValue;
      return key;
    };
  }

  it('shows an in-place updating toast and increments pill highlight on Shift+Tab, but not on dropdown click', async () => {
    setupPermissionFeedbackHarness();
    const infoSpy = vi.spyOn(toast, 'info');
    const updateSpy = vi.spyOn(toast, 'update');
    const onModeChange = vi.fn();

    function ControlledDraftComposer() {
      const [mode, setMode] = useState<'ask' | 'auto' | 'bypassPermissions'>('ask');
      return (
        <ChatInput
          {...props}
          sessionId={undefined}
          draftKey="permission-shortcut-draft"
          deviceLinkDeviceId={null}
          hideRuntimeControls={false}
          vendorKey="cc"
          runtimeAgentKind="claude-code"
          initialPermissionMode={mode}
          onPermissionModeDidChange={(next) => {
            onModeChange(next);
            setMode(next as 'ask' | 'auto' | 'bypassPermissions');
          }}
          onSend={vi.fn()}
        />
      );
    }

    try {
      render(<ControlledDraftComposer />);
      await waitFor(() => expect(h.editor).not.toBeNull());
      const pill = () => screen.getByTestId('permission-selector');
      expect(pill().getAttribute('data-highlight-signal')).toBe('0');

      await act(async () => {
        await h.selectPermissionMode?.('auto');
      });
      expect(onModeChange).toHaveBeenLastCalledWith('auto');
      expect(infoSpy).not.toHaveBeenCalled();
      expect(updateSpy).not.toHaveBeenCalled();
      expect(pill().getAttribute('data-highlight-signal')).toBe('0');

      h.confirm.mockResolvedValueOnce(true);
      await act(async () => {
        fireEvent.keyDown(h.editor!.view.dom, { key: 'Tab', code: 'Tab', shiftKey: true });
      });
      await waitFor(() => expect(onModeChange).toHaveBeenLastCalledWith('bypassPermissions'));
      expect(infoSpy).toHaveBeenCalledTimes(1);
      expect(infoSpy).toHaveBeenCalledWith(
        'Permission: Full access',
        expect.objectContaining({ duration: 2000 }),
      );
      const toastId = infoSpy.mock.results[0]?.value as string;
      expect(getToastSnapshot().some((item) => item.id === toastId && !item.exiting)).toBe(true);
      expect(pill().getAttribute('data-highlight-signal')).toBe('1');

      await act(async () => {
        fireEvent.keyDown(h.editor!.view.dom, { key: 'Tab', code: 'Tab', shiftKey: true });
      });
      await waitFor(() => expect(onModeChange).toHaveBeenLastCalledWith('ask'));
      expect(infoSpy).toHaveBeenCalledTimes(1);
      expect(updateSpy).toHaveBeenCalledTimes(1);
      expect(updateSpy).toHaveBeenCalledWith(toastId, 'Permission: Ask', { duration: 2000 });
      expect(pill().getAttribute('data-highlight-signal')).toBe('2');

      toast.dismiss(toastId);
      await act(async () => {
        fireEvent.keyDown(h.editor!.view.dom, { key: 'Tab', code: 'Tab', shiftKey: true });
      });
      await waitFor(() => expect(onModeChange).toHaveBeenLastCalledWith('auto'));
      expect(infoSpy).toHaveBeenCalledTimes(2);
      expect(infoSpy).toHaveBeenLastCalledWith(
        'Permission: Auto',
        expect.objectContaining({ duration: 2000 }),
      );
      expect(pill().getAttribute('data-highlight-signal')).toBe('3');
    } finally {
      h.deviceCapabilities = null;
    }
  });

  it('suppresses stale shortcut feedback when manual selection supersedes an in-flight IPC and resolves vendor label namespaces', async () => {
    setupPermissionFeedbackHarness();
    const infoSpy = vi.spyOn(toast, 'info');
    const onModeChange = vi.fn();
    let resolveFirst!: () => void;
    const setPermissionMode = vi
      .fn()
      .mockImplementationOnce(() => new Promise<void>((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined);
    window.electronAPI = new Proxy(api, {
      get: (target, key) =>
        key === 'maker'
          ? new Proxy(api.maker, {
              get: (makerTarget, makerKey) =>
                makerKey === 'setPermissionMode'
                  ? setPermissionMode
                  : Reflect.get(makerTarget, makerKey),
            })
          : Reflect.get(target, key),
    });

    try {
      render(
        <ChatInput
          {...props}
          sessionId="permission-race-session"
          deviceLinkDeviceId={null}
          hideRuntimeControls={false}
          vendorKey="codex"
          runtimeAgentKind="codex"
          initialPermissionMode="ask"
          onPermissionModeDidChange={onModeChange}
          onSend={vi.fn()}
        />,
      );
      await waitFor(() => expect(h.editor).not.toBeNull());

      await act(async () => {
        fireEvent.keyDown(h.editor!.view.dom, { key: 'Tab', code: 'Tab', shiftKey: true });
      });
      expect(setPermissionMode).toHaveBeenCalledWith('permission-race-session', 'auto');

      await act(async () => {
        await h.selectPermissionMode?.('ask');
      });
      await act(async () => {
        resolveFirst();
        await Promise.resolve();
      });
      expect(infoSpy).not.toHaveBeenCalled();
      expect(screen.getByTestId('permission-selector').getAttribute('data-highlight-signal')).toBe('0');

      await act(async () => {
        fireEvent.keyDown(h.editor!.view.dom, { key: 'Tab', code: 'Tab', shiftKey: true });
      });
      await waitFor(() => expect(infoSpy).toHaveBeenCalledTimes(1));
      expect(infoSpy).toHaveBeenCalledWith(
        'Permission: Codex Auto',
        expect.objectContaining({ duration: 2000 }),
      );
      expect(screen.getByTestId('permission-selector').getAttribute('data-highlight-signal')).toBe('1');
    } finally {
      h.deviceCapabilities = null;
    }
  });

  it('omits shortcut feedback when full-access confirmation is cancelled or IPC fails', async () => {
    setupPermissionFeedbackHarness();
    const infoSpy = vi.spyOn(toast, 'info');
    const errorSpy = vi.spyOn(toast, 'error');
    const onModeChange = vi.fn();

    try {
      const view = render(
        <ChatInput
          {...props}
          sessionId={undefined}
          draftKey="permission-shortcut-cancel"
          deviceLinkDeviceId={null}
          hideRuntimeControls={false}
          vendorKey="cc"
          runtimeAgentKind="claude-code"
          initialPermissionMode="auto"
          onPermissionModeDidChange={onModeChange}
          onSend={vi.fn()}
        />,
      );
      await waitFor(() => expect(h.editor).not.toBeNull());
      h.confirm.mockResolvedValueOnce(false);
      await act(async () => {
        fireEvent.keyDown(h.editor!.view.dom, { key: 'Tab', code: 'Tab', shiftKey: true });
      });
      expect(h.confirm).toHaveBeenCalledTimes(1);
      expect(onModeChange).not.toHaveBeenCalled();
      expect(infoSpy).not.toHaveBeenCalled();
      expect(screen.getByTestId('permission-selector').getAttribute('data-highlight-signal')).toBe('0');

      view.unmount();
      const failingSetPermissionMode = vi.fn().mockRejectedValueOnce(new Error('ipc denied'));
      window.electronAPI = new Proxy(api, {
        get: (target, key) =>
          key === 'maker'
            ? new Proxy(api.maker, {
                get: (makerTarget, makerKey) =>
                  makerKey === 'setPermissionMode'
                    ? failingSetPermissionMode
                    : Reflect.get(makerTarget, makerKey),
              })
            : Reflect.get(target, key),
      });
      render(
        <ChatInput
          {...props}
          sessionId="permission-ipc-fail"
          deviceLinkDeviceId={null}
          hideRuntimeControls={false}
          vendorKey="cc"
          runtimeAgentKind="claude-code"
          initialPermissionMode="ask"
          onPermissionModeDidChange={onModeChange}
          onSend={vi.fn()}
        />,
      );
      await waitFor(() => expect(h.editor).not.toBeNull());
      await act(async () => {
        fireEvent.keyDown(h.editor!.view.dom, { key: 'Tab', code: 'Tab', shiftKey: true });
      });
      await waitFor(() => expect(failingSetPermissionMode).toHaveBeenCalledWith('permission-ipc-fail', 'auto'));
      expect(errorSpy).toHaveBeenCalledWith('newChat.chatInput.permissionSwitchFailed');
      expect(infoSpy).not.toHaveBeenCalled();
      expect(onModeChange).not.toHaveBeenCalled();
      expect(screen.getByTestId('permission-selector').getAttribute('data-highlight-signal')).toBe('0');
    } finally {
      h.deviceCapabilities = null;
    }
  });
});

function mockSwitchTransport(invoke: (device: string, channel: string) => Promise<unknown>) {
  const link = new Proxy(api.deviceLink, {
    get: (target, key) => key === 'invoke' ? invoke : Reflect.get(target, key),
  });
  window.electronAPI = new Proxy(api, {
    get: (target, key) => key === 'deviceLink' ? link : Reflect.get(target, key),
  });
}

it.each(['current', 'legacy', 'baseline', 'current-source', 'legacy-source'])(
  'does not send an unconfirmed model while switching via %s',
  async (mode) => {
    const reply = Promise.withResolvers<unknown>();
    const started = vi.fn();
    mockSwitchTransport(async (_, channel) => {
      if (channel === 'maker:set-model' || channel === 'maker:switch-session-agent') {
        started(channel);
        return reply.promise;
      }
      return null;
    });
    h.remoteProviders = [sshNativeCodexProvider([sshModel('old'), sshModel('next')])];
    h.deviceCapabilities = {
      supportsSessionAgentSwitch: !mode.startsWith('legacy'), supportsSessionAgentSwitchCas: true,
    } as AgentCapabilities;
    const onSend = vi.fn().mockResolvedValue(true);
    const id = 'immediate-send-' + mode;
    let change: Promise<unknown> | undefined;
    try {
      render(<ChatInput {...props} sessionId={id} sessionOrcaRole={null} initialModel="old"
        initialProviderId="openai" initialEffort="low" hideRuntimeControls={false} onSend={onSend} />);
      await waitFor(() => expect(h.editor).not.toBeNull());
      await act(async () => { h.editor!.commands.setContent('<p>send</p>'); });
      if (mode !== 'baseline') {
        act(() => {
          change = Promise.resolve(mode.endsWith('-source')
            ? h.selectProvider!('openai', 'next', 'low', false) : h.selectModel!('next'));
        });
        await waitFor(() => expect(started).toHaveBeenCalledWith(
          mode.startsWith('legacy') ? 'maker:set-model' : 'maker:switch-session-agent',
        ));
      }
      const send = screen.getByRole('button', { name: 'newChat.sendButton.send' });
      await act(async () => { fireEvent.click(send); });
      expect(onSend.mock.calls.map(call => call[1])).toEqual(mode === 'baseline' ? ['old'] : []);
    } finally {
      h.deviceCapabilities = null;
      await act(async () => {
        reply.resolve({ switched: false, deferred: false, sameEngineSuperseded: true, superseded: true });
        await change;
      });
    }
    expect(hasPendingAgentSwitchOperation(id)).toBe(false);
  },
);

it.each(['equal', 'clear', 'cancel', 'other-session', 'unrelated', 'fresh'])(
  'respects newer intent pushes during session restoration (%s)',
  async (event) => {
    const sessionId = 'restore-intent-' + event;
    const intent = { targetAgentKind: 'codex', model: 'current', providerId: 'openai' };
    const read = Promise.withResolvers<unknown>();
    const pending = vi.fn(() => read.promise);
    mockSwitchTransport(async (_, channel) => channel === 'maker:get-session-agent-switch-intent' ? pending() : null);
    if (event === 'equal') makerChatStore.mirrorSessionFields(sessionId, { agentSwitchIntent: intent });
    render(<ChatInput {...props} sessionId={sessionId} sessionOrcaRole={null} initialModel="old" initialProviderId="openai" onSend={vi.fn()} />);
    await waitFor(() => expect(pending).toHaveBeenCalled());
    await act(async () => {
      if (event === 'equal') makerChatStore.mirrorSessionFields(sessionId, { agentSwitchIntent: intent });
      if (event === 'clear') makerChatStore.mirrorSessionFields(sessionId, { agentSwitchIntent: null });
      if (event === 'cancel') makerChatStore.mirrorSessionFields(sessionId, { agentSwitchIntentCanceled: true });
      if (event === 'unrelated') makerChatStore.mirrorSessionFields(sessionId, { fastMode: false });
      if (event === 'other-session') makerChatStore.mirrorSessionFields('other', { agentSwitchIntentCanceled: true });
      read.resolve({ ...intent, model: 'remote' });
      await read.promise;
    });
    const expected = event === 'equal' ? 'current' : event === 'cancel' || event === 'clear' ? null : 'remote';
    expect(makerChatStore.getAgentSwitchIntent(sessionId)?.model ?? null).toBe(expected);
  },
);

it('filters unusable plugins from composer list and sorts by last used then latest updated or added', async () => {
  let recentListener: ((payload: { ids: string[] }) => void) | undefined;
  const makeGhost = (id: string, name: string, extra?: Partial<InstalledGhost['manifest']>, enabled = true): InstalledGhost => ({
    enabled,
    dir: `/ghosts/${id}`,
    approval: { state: 'approved', revision: 'rev-1' },
    manifest: {
      schemaVersion: 3,
      id,
      name,
      kind: 'chip',
      version: '1.0.0',
      entry: 'main.js',
      ...extra,
    },
  });
  h.ghosts = [
    makeGhost('alpha', 'Alpha', { command: 'alpha' }),
    makeGhost('antigravity', 'Antigravity'),
    makeGhost('beta', 'Beta', { command: 'beta' }),
    makeGhost('capcut', 'CapCut', { skill: { items: [{ name: 'capcut', description: 'Edit', dir: 'skills/capcut' }] } }),
    makeGhost('disabled-cmd', 'Disabled', { command: 'disabled' }, false),
    makeGhost('workdir-off', 'WorkdirOff', { command: 'workdir-off' }),
    makeGhost('gamma', 'Gamma', { command: 'gamma' }),
    makeGhost('delta', 'Delta', { command: 'delta' }),
  ];
  const ghostsOverride = new Proxy(api.ghosts, {
    get(target, key) {
      if (key === 'workdirPrefs') return () => Promise.resolve({ workdirKey: '/workspace', disabled: ['workdir-off'] });
      if (key === 'recentUsageSync') return () => ({ ids: ['gamma'] });
      if (key === 'onRecentUsageChanged') {
        return (cb: (payload: { ids: string[] }) => void) => {
          recentListener = cb;
          return () => { recentListener = undefined; };
        };
      }
      if (key === 'recommendationsSync') {
        return () => ({
          ownerId: 'owner-a',
          recentIds: ['gamma'],
          newlyInstalledId: null,
          sources: [
            { ghostId: 'beta', name: 'Beta', enabled: true, updatedAt: 1000 },
            { ghostId: 'delta', name: 'Delta', enabled: true, updatedAt: 5000 },
          ],
        });
      }
      return Reflect.get(target, key);
    },
  });
  window.electronAPI = new Proxy(api, {
    get(target, key) {
      if (key === 'ghosts') return ghostsOverride;
      return Reflect.get(target, key);
    },
  });
  const pluginIds = () =>
    h.atEntries
      .filter((entry): entry is Extract<ComposerSuggestionEntry, { kind: 'resource' }> =>
        entry.kind === 'resource' && entry.item.type === 'plugin-command')
      .map((entry) => entry.item.pluginId);

  render(<ChatInput {...props} sessionId="plugin-order-filter" deviceLinkDeviceId={null} onSend={vi.fn()} />);
  await act(async () => {
    h.editor!.commands.setContent('<p>@</p>');
    h.editor!.commands.setTextSelection(2);
  });
  await waitFor(() => expect(pluginIds()).toEqual(['gamma', 'delta', 'beta', 'alpha']));
  expect(h.atEntries.some((entry) => entry.kind === 'resource' && entry.disabled)).toBe(false);

  await act(async () => {
    recentListener?.({ ids: ['alpha', 'gamma'] });
  });
  expect(pluginIds()).toEqual(['alpha', 'gamma', 'delta', 'beta']);
});

describe('plan mode composer entries', () => {
  const offline = () => new Error("Error invoking remote method 'maker:set-plan-mode': Error: [REMOTE_AGENT_OFFLINE] [DEVICE_OFFLINE]");
  const unhandled: unknown[] = [];
  const recordUnhandled = (reason: unknown) => { unhandled.push(reason); };
  const settleRejections = () => act(() => new Promise<void>(resolve => { setImmediate(resolve); }));
  const errorToasts = () => getToastSnapshot().filter(item => item.variant === 'error' && !item.exiting).map(item => item.message);

  function StoreBackedComposer({ sessionId }: { sessionId: string }) {
    const planModeEnabled = useSyncExternalStore(
      listener => makerChatStore.subscribeLight(sessionId, listener),
      () => makerChatStore.getLightSnapshot(sessionId).planModeEnabled,
    );
    return (
      <ChatInput {...props} sessionId={sessionId} deviceLinkDeviceId={null} onSend={vi.fn()}
        planModeEnabled={planModeEnabled}
        onPlanModeChange={async (enabled) => { await makerChatStore.setPlanMode(sessionId, enabled); }} />
    );
  }

  async function togglePlanFromSuggestions() {
    await act(async () => {
      h.editor!.commands.setContent('<p>@</p>');
      h.editor!.commands.setTextSelection(2);
    });
    const plan = await waitFor(() => {
      const entry = h.atEntries.find(item => item.kind === 'action' && item.action.id === 'plan-mode');
      expect(entry).toBeDefined();
      return entry as Extract<ComposerSuggestionEntry, { kind: 'action' }>;
    });
    act(() => { plan.action.run(); });
  }

  beforeEach(() => {
    unhandled.length = 0;
    process.on('unhandledRejection', recordUnhandled);
    h.deviceCapabilities = { availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [], planMode: { supported: true } };
  });
  afterEach(() => {
    process.off('unhandledRejection', recordUnhandled);
    h.deviceCapabilities = null;
    h.setPlanMode.mockReset();
  });

  it('rolls the toggle back without an unhandled rejection when the agent device is offline', async () => {
    h.setPlanMode.mockRejectedValueOnce(offline());
    render(<StoreBackedComposer sessionId="plan-toggle-offline" />);
    await togglePlanFromSuggestions();
    await settleRejections();
    expect(h.setPlanMode).toHaveBeenCalledExactlyOnceWith('plan-toggle-offline', true);
    expect(makerChatStore.getLightSnapshot('plan-toggle-offline').planModeEnabled).toBe(false);
    expect(screen.queryByRole('button', { name: 'planMode.exit' })).toBeNull();
    expect(errorToasts()).toEqual(['chat.remoteError.REMOTE_AGENT_OFFLINE']);
    expect(unhandled).toEqual([]);
  });

  it('keeps plan mode on without an unhandled rejection when exiting from the indicator fails offline', async () => {
    h.setPlanMode.mockResolvedValueOnce(undefined).mockRejectedValueOnce(offline());
    render(<StoreBackedComposer sessionId="plan-exit-offline" />);
    await togglePlanFromSuggestions();
    fireEvent.click(await screen.findByRole('button', { name: 'planMode.exit' }));
    await settleRejections();
    expect(h.setPlanMode.mock.calls).toEqual([['plan-exit-offline', true], ['plan-exit-offline', false]]);
    expect(makerChatStore.getLightSnapshot('plan-exit-offline').planModeEnabled).toBe(true);
    expect(screen.getByRole('button', { name: 'planMode.exit' })).toBeTruthy();
    expect(errorToasts()).toEqual(['chat.remoteError.REMOTE_AGENT_OFFLINE']);
    expect(unhandled).toEqual([]);
  });

  it('shows the neutral failure message when a local plan mode change fails', async () => {
    h.setPlanMode.mockRejectedValueOnce(new Error("Error invoking remote method 'maker:set-plan-mode': Error: pi setPlanMode(/plan) rejected: busy"));
    render(<StoreBackedComposer sessionId="plan-toggle-local" />);
    await togglePlanFromSuggestions();
    await settleRejections();
    expect(h.setPlanMode).toHaveBeenCalledExactlyOnceWith('plan-toggle-local', true);
    expect(makerChatStore.getLightSnapshot('plan-toggle-local').planModeEnabled).toBe(false);
    expect(errorToasts()).toEqual(['ipcError.INTERNAL']);
    expect(unhandled).toEqual([]);
  });

  it('commits opening and exiting once each when the agent accepts', async () => {
    h.setPlanMode.mockResolvedValue(undefined);
    render(<StoreBackedComposer sessionId="plan-online" />);
    await togglePlanFromSuggestions();
    fireEvent.click(await screen.findByRole('button', { name: 'planMode.exit' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'planMode.exit' })).toBeNull());
    expect(h.setPlanMode.mock.calls).toEqual([['plan-online', true], ['plan-online', false]]);
    expect(makerChatStore.getLightSnapshot('plan-online').planModeEnabled).toBe(false);
    expect(errorToasts()).toEqual([]);
    expect(unhandled).toEqual([]);
  });

  it('passes synchronous draft toggles straight through', async () => {
    function DraftComposer() {
      const [enabled, setEnabled] = useState(false);
      return <ChatInput {...props} sessionId="plan-draft" deviceLinkDeviceId={null} onSend={vi.fn()}
        planModeEnabled={enabled} onPlanModeChange={setEnabled} />;
    }
    render(<DraftComposer />);
    await togglePlanFromSuggestions();
    fireEvent.click(await screen.findByRole('button', { name: 'planMode.exit' }));
    expect(screen.queryByRole('button', { name: 'planMode.exit' })).toBeNull();
    expect(h.setPlanMode).not.toHaveBeenCalled();
    expect(errorToasts()).toEqual([]);
    expect(unhandled).toEqual([]);
  });
});

describe('ChatInput real component slash command switch reuse and isolation', () => {
  const makeSkill = (name: string): Extract<UnifiedCommand, { kind: 'agent-skill' }> => ({
    kind: 'agent-skill',
    name,
    description: `${name} desc`,
    source: 'skill',
    scope: 'project',
    enabled: true,
  });

  const openSlashPalette = async () => {
    await act(async () => {
      h.editor!.commands.setContent('<p>/</p>');
      h.editor!.commands.setTextSelection(2);
    });
  };

  afterEach(() => {
    roster.loader = null;
    roster.onLoad = null;
    roster.commands = null;
    roster.paletteCommands = [];
    roster.paletteHistory = [];
    setDataOwnerGeneration(null);
    h.hostClientMode = false;
  });

  it('reuses roster without clearing on same-dir same-engine switch, updates when active session differs, and clears on cross-dir, cross-engine, owner switch, or hostClientMode', async () => {
    setDataOwnerGeneration('owner-alpha', 1);
    const pending: Array<{ sessionId?: string; resolve: (cmds: UnifiedCommand[]) => void }> = [];
    roster.loader = (...args: unknown[]) => new Promise((resolve) => {
      const opts = args[2] as { sessionId?: string } | undefined;
      pending.push({ sessionId: opts?.sessionId, resolve });
    });

    const base = {
      ...props,
      deviceLinkDeviceId: null,
      initialWorkingDir: '/project-a',
      runtimeAgentKind: 'claude-code' as const,
      vendorKey: 'cc' as const,
      onSend: vi.fn().mockResolvedValue(true),
    };

    const view = render(<ChatInput {...base} sessionId="same-dir-s1" />);
    await waitFor(() => expect(pending.length).toBeGreaterThanOrEqual(1));
    await act(async () => {
      pending.splice(0).forEach((p) => p.resolve([makeSkill('project-a-deploy')]));
    });
    await openSlashPalette();
    await waitFor(() => expect(roster.paletteCommands.map((c) => c.name)).toContain('project-a-deploy'));

    roster.paletteHistory = [];
    view.rerender(<ChatInput {...base} sessionId="same-dir-s2" />);
    await openSlashPalette();
    expect(roster.paletteCommands.map((c) => c.name)).toContain('project-a-deploy');
    expect(roster.paletteHistory.every((snapshot) => snapshot.includes('project-a-deploy'))).toBe(true);
    await waitFor(() => expect(pending.length).toBeGreaterThanOrEqual(1));
    await act(async () => {
      pending.splice(0).forEach((p) => p.resolve([makeSkill('active-frozen-only')]));
    });
    await waitFor(() => expect(roster.paletteCommands.map((c) => c.name)).toEqual(['active-frozen-only']));

    roster.paletteCommands = [];
    view.rerender(<ChatInput {...base} sessionId="cross-dir-s3" initialWorkingDir="/project-b" />);
    await openSlashPalette();
    expect(roster.paletteCommands).toEqual([]);
    await waitFor(() => expect(pending.length).toBeGreaterThanOrEqual(1));
    await act(async () => {
      pending.splice(0).forEach((p) => p.resolve([makeSkill('project-b-lint')]));
    });
    await waitFor(() => expect(roster.paletteCommands.map((c) => c.name)).toEqual(['project-b-lint']));

    roster.paletteCommands = [];
    view.rerender(<ChatInput {...base} sessionId="cross-engine-s4" initialWorkingDir="/project-b" runtimeAgentKind="codex" vendorKey="codex" />);
    await openSlashPalette();
    expect(roster.paletteCommands).toEqual([]);
    await waitFor(() => expect(pending.length).toBeGreaterThanOrEqual(1));
    await act(async () => {
      pending.splice(0).forEach((p) => p.resolve([makeSkill('codex-skill')]));
    });
    await waitFor(() => expect(roster.paletteCommands.map((c) => c.name)).toEqual(['codex-skill']));

    roster.paletteCommands = [];
    await act(async () => {
      setDataOwnerGeneration('owner-beta', 2);
    });
    await openSlashPalette();
    expect(roster.paletteCommands).toEqual([]);
    await waitFor(() => expect(pending.length).toBeGreaterThanOrEqual(1));
    await act(async () => {
      pending.splice(0).forEach((p) => p.resolve([makeSkill('owner-beta-skill')]));
    });
    await waitFor(() => expect(roster.paletteCommands.map((c) => c.name)).toEqual(['owner-beta-skill']));

    roster.paletteCommands = [];
    h.hostClientMode = true;
    view.rerender(<ChatInput {...base} sessionId="host-client-s5" initialWorkingDir="/project-b" runtimeAgentKind="codex" vendorKey="codex" />);
    await openSlashPalette();
    expect(roster.paletteCommands).toEqual([]);
    await waitFor(() => expect(pending.length).toBeGreaterThanOrEqual(1));
    await act(async () => {
      pending.splice(0).forEach((p) => p.resolve([makeSkill('host-fresh-skill')]));
    });
    await waitFor(() => expect(roster.paletteCommands.map((c) => c.name)).toEqual(['host-fresh-skill']));
  });

  it('continues Pi runtime retries when pending refreshes reuse the same command list', async () => {
    vi.useFakeTimers();
    setDataOwnerGeneration('owner-pi-retry', 1);
    const pendingSkill: UnifiedCommand = {
      ...makeSkill('pi-runtime-skill'),
      scope: 'repo',
      runtimeStatus: 'discovered',
    };
    const readySkill: UnifiedCommand = {
      ...pendingSkill,
      runtimeStatus: 'loaded',
    };
    const calls: Array<{
      opts: { onPiRuntimeStatus?: (status: 'pending' | 'loaded' | 'failed') => void };
      resolve: (commands: UnifiedCommand[]) => void;
    }> = [];
    roster.loader = (...args: unknown[]) => new Promise((resolve) => {
      calls.push({
        opts: args[2] as typeof calls[number]['opts'],
        resolve: resolve as (commands: UnifiedCommand[]) => void,
      });
    });
    const flush = async () => {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
    };
    const settle = async (index: number, status: 'pending' | 'loaded', commands: UnifiedCommand[]) => {
      await act(async () => {
        calls[index]!.opts.onPiRuntimeStatus?.(status);
        calls[index]!.resolve(commands);
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    render(<ChatInput {...props} sessionId="pi-retry" deviceLinkDeviceId={null}
      runtimeAgentKind="pi" vendorKey="pi" onSend={vi.fn().mockResolvedValue(true)} />);
    expect(calls).toHaveLength(1);
    await settle(0, 'pending', [pendingSkill]);
    await act(async () => {
      h.editor!.commands.setContent('<p>/</p>');
      h.editor!.commands.setTextSelection(2);
    });
    await flush();
    expect(calls).toHaveLength(2);

    await settle(1, 'pending', [pendingSkill]);
    await act(async () => { await vi.advanceTimersByTimeAsync(249); });
    expect(calls).toHaveLength(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(calls).toHaveLength(3);

    await settle(2, 'pending', [pendingSkill]);
    await act(async () => { await vi.advanceTimersByTimeAsync(499); });
    expect(calls).toHaveLength(3);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(calls).toHaveLength(4);

    await settle(3, 'loaded', [readySkill]);
    const finalCommand = roster.paletteCommands[0];
    expect(finalCommand?.kind).toBe('agent-skill');
    expect(finalCommand?.kind === 'agent-skill' ? finalCommand.runtimeStatus : undefined).toBe('loaded');
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(calls).toHaveLength(4);
  });
});

describe('prediction IPC', () => {
  afterEach(() => localStorage.removeItem('prompt-recommendation-enabled'));

  it.each(['bot', 'desktop'].flatMap(source =>
    ['fresh', 'reopen', 'drain', 'dispatch'].map(stage => ({ source, stage }))
  ))('$source $stage accepts the predicted follow-up with Tab', async ({ source, stage }) => {
    const { bridge, setup } = await import('./predictionBridge');
    const sessionId = source + stage;
    const messages = Array.from({ length: 100 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user', content: 'message ' + i,
    }));
    const initialWorkingDir = 'C:\\work';
    await setup({ source, stage, messages, workingDir: initialWorkingDir });
    h.platform = 'win32';
    localStorage.setItem('prompt-recommendation-enabled', 'true');
    const maker = new Proxy(api.maker, { get: (target, key) =>
      key === 'predictNextPrompt' ? bridge.invoke : Reflect.get(target, key) });
    window.electronAPI = new Proxy(api, { get: (target, key) => key === 'maker' ? maker : Reflect.get(target, key) });
    vi.spyOn(makerChatStore, 'getPromptRecommendationCompletionStatus').mockReturnValue({
      turnStoppedByUser: false, hasTerminalError: false, sideTask: false,
      hasBackgroundAgentWork: false, hasAutoDrainingQueue: false,
    });
    const input = { ...companionProps(), sessionId, initialWorkingDir, messages, onSend: vi.fn(),
      buddy: source === 'bot' ? { id: 'buddy', name: 'Buddy' } : undefined, showBuddyNewHint: source === 'bot' };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const reopened = stage === 'reopen';
    const view = render(<ChatInput {...input} isStreaming={!reopened} completedReplyRevision={reopened ? 200 : null} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    if (!reopened) view.rerender(<ChatInput {...input} isStreaming={false} completedReplyRevision={200} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(bridge.invoke).toHaveBeenCalledTimes(stage === 'dispatch' || stage === 'drain' ? 2 : 1);
    expect(bridge.routes).toContain('auto');
    expect(screen.queryByText(bridge.text)).toBeTruthy();
    h.editor!.view.setProps({ handleScrollToSelection: () => true });
    await act(async () => {
      h.editor!.view.dom.focus();
      fireEvent.keyDown(h.editor!.view.dom, { key: 'Tab', code: 'Tab' });
    });
    expect(h.editor!.getText()).toBe(bridge.text);
    expect(input.onSend).not.toHaveBeenCalled();
    clearDraft(sessionId);
    clearPromptRecommendationSession(sessionId);
  });
});

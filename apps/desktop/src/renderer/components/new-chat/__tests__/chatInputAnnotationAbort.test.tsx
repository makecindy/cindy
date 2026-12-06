// @vitest-environment jsdom
/**
 * ChatInput × 标注烧录中止:已有任务的发送会请求 annotationBurnFailure: 'abort';
 * 发送被中止(onSend 返回 false,makerChatStore 烧录失败时即如此)后,点击时的正文、
 * 附件与矢量笔迹原样回到输入框,用户可直接重试。脚手架与 chatInputModelLoading
 * 相同:外部宿主服务全部惰性,编辑器、输入框状态与发送派发真实运行。
 */
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GlobalDropImportListener } from '@/components/layout/GlobalDropImportListener';
import * as cindyImport from '@/cindy-brain/importCindyFile';
import { toast } from '@/lib/toast';
import type { ComponentProps, ReactNode } from 'react';
import type { Editor } from '@tiptap/react';
import { DOMSerializer, Slice } from '@tiptap/pm/model';
import { TextSelection } from '@tiptap/pm/state';
import { serializeEditorSlice } from '../composerContentSerialization';
import type { ProviderView } from '@cindy/model-providers';
import { sshNativeCodexProvider, sshModel, sshProvider } from '@/features/cc-agent/__tests__/sshModelFixtures';
import type { AttachedFile } from '@/lib/fileTypes';
import { ChatInput } from '../ChatInput';
import { ImageLightbox } from '@/components/chat/ImageLightbox';
import type { SlashCommandPalette } from '../SlashCommandPalette';
import { resolveBotChatIdentity } from '@/features/bots/botChatPresentation';
import { useTaskBotMentions } from '@/features/cc-agent/hooks/useTaskBotMentions';
import type { CompanionCloudSnapshot } from '../../../../shared/companionCloud';
import { clearDraft, getDraft, plainTextToTiptapDoc, saveDraft } from '@/lib/composerDraftStore';
import type { AtMentionPanel } from '../AtMentionPanel';
import type { scanAtResources } from '@/lib/atResourceService';
import type { ExtraDirsButton } from '../ExtraDirsButton';
import type { PermissionSelector } from '../PermissionSelector';
import type { ModelSelector } from '../ModelSelector';
import type { UseVoiceInputOptions, UseVoiceInputResult } from '@/voice-input/useVoiceInput';
import { useAttachments } from '@/hooks/useAttachments';
import { appendMcpAppComposerAttachment } from '@/lib/mcpAppComposerAttachment';
import { dispatchInputDeviceAction } from '@/lib/inputDeviceActions';
import { makerChatStore } from '@/lib/makerChatStore';
import type { AgentInputProjection, AgentInputQueuedMessage } from '../../../../shared/agentInputQueue';
import {
  __testing as promptRecommendations,
  beginPromptRecommendationPrediction,
  clearPromptRecommendationSession,
  resolvePromptRecommendationPrediction,
} from '@/lib/promptRecommendationStore';
import type { InputDeviceRendererAction } from '../../../../shared/inputDevices';

const h = vi.hoisted(() => ({ t: (key: string) => key, confirm: vi.fn(), editor: null as Editor | null, listening: false, stop: vi.fn().mockResolvedValue(undefined),
  setModel: vi.fn(), selectModel: undefined as ComponentProps<typeof ModelSelector>['onModelChange'] | undefined, remoteProviders: [] as ProviderView[],
  remoteStatus: 'ready' as 'ready' | 'loading' | 'error',
  scan: vi.fn<typeof scanAtResources>(),
  atPanel: null as ComponentProps<typeof AtMentionPanel> | null,
  documentChanged: vi.fn(),
  voiceState: null as UseVoiceInputResult['state'] | null,
  onSamples: undefined as UseVoiceInputOptions['onSamples'],
  draftText: '',
  draftSource: null as UseVoiceInputResult['draftSource'],
  draftRange: null as UseVoiceInputResult['draftRange'],
  cancel: vi.fn().mockResolvedValue(undefined),
  prepare: vi.fn(),
  micGranted: true,
  realModelSelector: false,
  listAgentSkills: vi.fn(),
  localProviders: [] as ProviderView[],
  uploadChatFolder: vi.fn(),
  cacheImageFromBuffer: vi.fn(),
  atPanelStandin: false,
  realSlashPalette: false,
  desktopCommands: [] as ComponentProps<typeof SlashCommandPalette>['commands'],
  botProfiles: [] as Array<{ id: string; name: string; status: string; enabled?: boolean; hiddenAt?: number; description?: string }>,
  cloud: { enabled: false, selfDeviceId: 'local', humanActorId: null, actors: [], demotedBotIds: [] } as CompanionCloudSnapshot,
}));

vi.mock('@/features/bots/botStore', async original => ({
  ...await original<typeof import('@/features/bots/botStore')>(), useBotProfiles: () => h.botProfiles,
}));
vi.mock('@/features/bots/companionCloudStore', async original => ({
  ...await original<typeof import('@/features/bots/companionCloudStore')>(), useCompanionCloud: () => h.cloud,
}));
vi.mock('react-i18next', async (original) => ({ ...await original<typeof import('react-i18next')>(), useTranslation: () => ({ t: h.t }) }));
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }));
vi.mock('@/components/ui/confirm-dialog-provider', async (original) => ({ ...await original<typeof import('@/components/ui/confirm-dialog-provider')>(), useConfirmDialog: () => ({ confirm: h.confirm }) }));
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
  const real = await original<typeof import('../ModelSelector')>();
  return { ...real, ModelSelector: (props: ComponentProps<typeof ModelSelector>) => {
    h.selectModel = props.onModelChange;
    return h.realModelSelector ? <real.ModelSelector {...props} /> : <span data-testid="model-selector">{props.modelId}</span>;
  } };
});
vi.mock('@/hooks/useSshCodexProviders', () => ({ useSshCodexProviders: () => ({ providers: h.remoteProviders, status: h.remoteStatus, refresh: () => {} }) }));
vi.mock('../ExtraDirsButton', () => ({ ExtraDirsButton: ({ open, onOpenChange, panel, disabled }: ComponentProps<typeof ExtraDirsButton>) => <><button aria-label="test-suggestions" disabled={disabled} onClick={() => onOpenChange?.(!open)} />{open && panel}</> }));
vi.mock('../PermissionSelector', () => ({ PermissionSelector: ({ disabled }: ComponentProps<typeof PermissionSelector>) => <button data-testid="permission-selector" disabled={disabled} /> }));
vi.mock('../NewGoalDialog', () => ({ NewGoalDialog: () => null }));
vi.mock('../FolderPickerPopover', () => ({ FolderPickerPopover: () => null, addRecentFolder: vi.fn() }));
vi.mock('../AtMentionPanel', () => ({ AtMentionPanel: (props: ComponentProps<typeof AtMentionPanel>) => {
  h.atPanel = props;
  // 焦点归还需要真实 DOM:焦点测试用与真实面板同契约的最小替身(面板根标记 + 搜索框)。
  return h.atPanelStandin ? (
    <div data-composer-suggestion-panel="">
      <input data-composer-suggestion-search="" aria-label="newChat.atMention.typeToSearchFiles" />
    </div>
  ) : null;
} }));
vi.mock('@/lib/atResourceService', async (original) => ({ ...await original<typeof import('@/lib/atResourceService')>(), scanAtResources: h.scan }));
vi.mock('../SlashCommandPalette', async (original) => {
  const real = await original<typeof import('../SlashCommandPalette')>();
  return { SlashCommandPalette: (props: ComponentProps<typeof SlashCommandPalette>) =>
    h.realSlashPalette ? <real.SlashCommandPalette {...props} /> :
      <div data-testid="test-slash-palette" data-query={props.query}
        data-commands={props.commands.map(command => command.name).join(',')} /> };
});
vi.mock('@/voice-input/VoiceInputPointerHintLayer', () => ({ VoiceInputPointerHintLayer: ({ children }: { children: import('react').ReactNode }) => <>{children}</> }));
vi.mock('@/voice-input/VoiceInputStatusNotice', () => ({ VoiceInputStatusNotice: () => null }));
vi.mock('@/voice-input/useVoiceInput', () => ({ useVoiceInput: (editor: Editor | null, _disabled: boolean, _messages: unknown, options: UseVoiceInputOptions) => {
  h.onSamples = options?.onSamples;
  // Attach before ChatInput's first hydration effect so an empty-document
  // replacement on initial mount cannot hide from the regression assertion.
  if (editor && editor !== h.editor) editor.on('transaction', ({ transaction }) => { if (transaction.docChanged) h.documentChanged(); });
  h.editor = editor;
  const state = h.voiceState ?? (h.listening ? 'listening' : 'idle');
  return {
    state, prepare: h.prepare, stop: h.stop, cancel: h.cancel,
    getState: () => h.voiceState ?? (h.listening ? 'listening' : 'idle'),
    getLastSubmittedText: () => '',
    getLastRefinement: () => null,
    isListening: state === 'listening',
    isBusy: state === 'listening' || state === 'submitting' || state === 'refining',
    draftText: h.draftText, draftSource: h.draftSource, draftRange: h.draftRange,
    start: () => { h.listening = true; return true; },
  };
} }));
vi.mock('@/hooks/useProviders', () => ({ useProviders: () => ({ providers: h.localProviders, providerOrder: [], loading: false }) }));
vi.mock('@/hooks/useDeviceProviders', () => ({ useDeviceProviders: () => ({ providers: [], loading: false, unsupported: false }) }));
vi.mock('@/hooks/useConnectedSource', () => ({ useConnectedSource: () => ({ hasConnectedSource: true, loading: false }) }));
vi.mock('@/hooks/useAvailableAgents', () => ({ useAvailableAgents: () => ({ agents: [], loading: false }) }));
vi.mock('@/hooks/useAgentCapabilities', async (original) => ({ ...await original<typeof import('@/hooks/useAgentCapabilities')>(), useAgentCapabilities: () => ({ capabilities: null, loading: false }) }));

const redeemDrag = vi.fn();
const localEnqueue = vi.fn();
const noOp = () => {};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const api: any = new Proxy({}, { get: (_obj, key) => {
  if (key === 'takePendingInstall') return async () => ({ filePath: null });
  if (key === 'enqueue') return localEnqueue;
  if (key === 'redeemComposerAttachmentDrag') return redeemDrag;
  if (key === 'setModel') return h.setModel;
  if (key === 'uploadChatFolder') return h.uploadChatFolder;
  if (key === 'cacheImageFromBuffer') return h.cacheImageFromBuffer;
  if (key === 'getFilePath') return (file: File) => file.name === 'pack.cindy' ? '/test/pack.cindy' : '/controller/docs';
  if (key === 'listAgentSkills') return h.listAgentSkills;
  if (key === 'listDesktopCommands') return async () => ({ success: true, commands: h.desktopCommands });
  if (key === 'listAgentCommands') return async () => ({ success: true, commands: [] });
  if (key === 'listSync') return () => ({ ghosts: [] });
  if (key === 'getDataSnapshot') return () => { throw new Error('test bridge unavailable'); };
  if (key === 'setGlobalShortcut') return () => Promise.resolve({ ok: true });
  if (key === 'getMicrophonePermissionCached') return () => ({ ok: h.micGranted, status: h.micGranted ? 'granted' : 'not-determined' });
  if (key === 'platform') return 'darwin';
  if (key === 'modelAccess') return undefined;
  if (key === 'then') return undefined;
  if (String(key).startsWith('on')) return () => noOp;
  return new Proxy(() => Promise.resolve(undefined), { get: (_fn, nested) => api[nested] });
} });

const strokes = [{ points: [{ x: 0.1, y: 0.2 }, { x: 0.3, y: 0.4 }] }];
const annotatedImage: AttachedFile = {
  id: 'tray-annotated',
  name: 'shot.png',
  path: '/Users/sam/shot.png',
  ext: '.png',
  size: 10,
  category: 'image',
  mimeType: 'image/png',
  url: 'cindy-media://blobs/tray.png',
  annotationStrokes: strokes,
};

beforeEach(() => {
  h.uploadChatFolder.mockReset();
  h.cacheImageFromBuffer.mockReset().mockResolvedValue(undefined);
  h.listAgentSkills.mockReset().mockResolvedValue({ success: true, skills: [] });
  h.localProviders = [];
  h.realSlashPalette = false;
  h.desktopCommands = [];
  h.botProfiles = [{ id: 'rosa', name: 'SyntheticRosa', status: 'active', description: 'Writing buddy' }];
  h.cloud = { enabled: false, selfDeviceId: 'local', humanActorId: null, actors: [], demotedBotIds: [] };
  h.editor = null;
  h.documentChanged.mockClear();
  h.listening = false;
  h.voiceState = null;
  h.draftText = '';
  h.draftSource = null;
  h.draftRange = null;
  h.stop.mockClear();
  h.prepare.mockClear();
  h.micGranted = true;
  h.realModelSelector = false;
  h.cancel.mockReset().mockResolvedValue(undefined);
  h.atPanel = null;
  h.scan.mockReset().mockResolvedValue({ success: true, items: [], truncated: false });
  window.electronAPI = api;
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  clearDraft('composer-regression');
  clearDraft('dictation-destination');
  h.remoteProviders = [];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function TaskComposer(props: ComponentProps<typeof ChatInput>) {
  const botMentions = useTaskBotMentions(props.deviceLinkDeviceId, props.remoteHostId, props.botMentions);
  return <ChatInput {...props} botMentions={botMentions} />;
}

function renderComposer(extra: Partial<ComponentProps<typeof ChatInput>> = {}, taskRoster = false) {
  const attachmentState: ComponentProps<typeof ChatInput>['attachmentState'] = {
    attachments: [], hasAttachments: false, addFiles: vi.fn(), addClipboardImage: vi.fn(),
    rejections: [], dismissRejection: noOp, clearRejections: noOp, addFolderPath: noOp,
    pendingFoldersVersion: 0, consumePendingFolders: () => [], addFileMention: noOp,
    pendingFileMentionsVersion: 0, consumePendingFileMentions: () => [],
    removeFile: noOp, updateFile: noOp, discardFiles: noOp, clearFiles: noOp, restoreFiles: files => [...files],
  };
  const props = { draftKey: 'composer-regression', deviceLinkDeviceId: null,
    attachmentState,
    hideRuntimeControls: true, showFolderPicker: false, disableAutofocus: true,
    onSend: vi.fn().mockResolvedValue(true), ...extra };
  const view = render(taskRoster ? <TaskComposer {...props} /> : <ChatInput {...props} />);
  return { ...view, props };
}

it('reports a leading slash when pasted over selected draft text', async () => {
  supplyRangeGeometry();
  const onComposerTyping = vi.fn();
  renderComposer({ onComposerTyping });
  await waitFor(() => expect(h.editor).not.toBeNull());
  await act(async () => {
    h.editor!.commands.setContent('<p>draft</p>');
    h.editor!.commands.selectAll();
  });
  onComposerTyping.mockClear();
  fireEvent.paste(h.editor!.view.dom, { clipboardData: {
    items: [], getData: (format: string) => format === 'text/plain' ? '/help' : '',
  } });
  expect(onComposerTyping).toHaveBeenCalledWith(true);
  expect(h.editor!.getText()).toBe('/help');
});

// Unit: exercise the real editor, send dispatch and queue serialization.
// Users can send arbitrarily many task links without hitting a send-time cap:
// plain session links keep only their URL/session ID (no eager history dump),
// while raw un-inlined `?message=` links cap side-channel anchor hydration at 8
// so older wire limits never reject the send.
it('sends arbitrarily many task links without warning and caps raw message-anchor hydration at 8', async () => {
  const sessionId = 'synthetic-reference-composer';
  const sessionLinks = Array.from({ length: 10 }, (_, index) => `cindy://session/synthetic-${index}`);
  const anchorLinks = Array.from(
    { length: 10 },
    (_, index) => `cindy://session/synthetic-${index}?message=anchor-${index}`,
  );
  h.localProviders = [sshProvider('openai', [sshModel('gpt-6.2-sol')], 'codex')];
  const error = vi.spyOn(toast, 'error').mockImplementation(() => '');
  localEnqueue.mockReset().mockImplementation(async (id: string, item: AgentInputQueuedMessage): Promise<AgentInputProjection> => {
    if ((item.sessionRefs?.length ?? 0) > 8) {
      throw new Error('[INVALID_PARAMS] sessionRefs must contain at most 8 items');
    }
    return {
      sessionId: id,
      pendingQueue: [item],
      steeringQueueClientIds: [],
      queuePaused: false,
      queueExpanded: false,
      queueInteractionLocks: [],
      queueEditLocks: [],
      queueAbortPending: false,
      error: null,
      recovery: null,
      errorRetryText: null,
      credentialSwitchWait: null,
    };
  });
  makerChatStore.setSessionRuntime(sessionId, { agentKind: 'codex', sessionProviderId: 'openai', autoTitleDisabled: true });
  renderComposer({
    sessionId,
    runtimeAgentKind: 'codex',
    vendorKey: 'codex',
    initialWorkingDir: '/synthetic-workspace',
    initialModel: 'gpt-6.2-sol',
    initialProviderId: 'openai',
    onSend: (text, model, effort, permission, files, mentions) =>
      makerChatStore.sendMessage(sessionId, text, model, effort, permission, '/synthetic-workspace', files, mentions),
  });
  await waitFor(() => expect(h.editor).not.toBeNull());
  const enter = async (text: string) => {
    await act(async () => { h.editor!.commands.setContent(`<p>${text}</p>`); });
  };
  const send = async () => {
    const button = screen.getByRole('button', { name: 'newChat.sendButton.send' }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    await act(async () => { fireEvent.click(button); });
  };

  // Plain session links (>8): accepted without error and do not trigger eager history injection.
  const manySessionLinks = sessionLinks.join(' ');
  await enter(manySessionLinks);
  await send();
  expect(localEnqueue).toHaveBeenCalledTimes(1);
  const queuedSessions = localEnqueue.mock.calls[0][1] as AgentInputQueuedMessage;
  expect(queuedSessions.text).toBe(manySessionLinks);
  expect(queuedSessions.sessionRefs).toBeUndefined();
  expect(h.editor!.getText()).toBe('');

  // Raw message-anchor links (>8): accepted without error, text preserved intact, side channel capped at 8.
  const manyAnchorLinks = anchorLinks.join(' ');
  await enter(manyAnchorLinks);
  await send();
  expect(localEnqueue).toHaveBeenCalledTimes(2);
  const queuedAnchors = localEnqueue.mock.calls[1][1] as AgentInputQueuedMessage;
  expect(queuedAnchors.text).toBe(manyAnchorLinks);
  expect(queuedAnchors.sessionRefs).toEqual(
    Array.from({ length: 8 }, (_, index) => ({
      sessionId: `synthetic-${index}`,
      messageClientId: `anchor-${index}`,
    })),
  );
  expect(h.editor!.getText()).toBe('');

  await enter('Ordinary message');
  await send();
  expect(localEnqueue).toHaveBeenCalledTimes(3);
  expect(localEnqueue.mock.calls[2][1]).toMatchObject({ text: 'Ordinary message' });
  expect(localEnqueue.mock.calls[2][1].sessionRefs).toBeUndefined();
  expect(error).not.toHaveBeenCalled();
  makerChatStore.purgeSession(sessionId);
});

it.each(['new task', 'queue edit'])('allows more than 8 task links in %s without blocking submission', async (entry) => {
  const editing = entry === 'queue edit';
  const submit = vi.fn().mockResolvedValue(true);
  const error = vi.spyOn(toast, 'error').mockImplementation(() => '');
  h.localProviders = [sshProvider('openai', [sshModel('gpt-6.2-sol')], 'codex')];
  renderComposer({
    runtimeAgentKind: 'codex',
    vendorKey: 'codex',
    initialWorkingDir: '/synthetic-workspace',
    initialModel: 'gpt-6.2-sol',
    initialProviderId: 'openai',
    ...(editing ? { sessionId: 'synthetic-queue-editor', queueEditingClientId: 'queued-message', onQueueEditSubmit: submit } : { onSend: submit }),
  });
  await waitFor(() => expect(h.editor).not.toBeNull());
  const links = Array.from({ length: 10 }, (_, index) => `cindy://session/synthetic-${index}`);
  const buttonName = editing ? 'newChat.pendingQueue.editSaveAria' : 'newChat.sendButton.send';
  await act(async () => { h.editor!.commands.setContent(`<p>${links.join(' ')}</p>`); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: buttonName })); });
  expect(error).not.toHaveBeenCalled();
  expect(submit).toHaveBeenCalledOnce();
});

// Unit: the editor and outer file handlers share the same drop event. A reserved
// MIME mixed with plain text must never insert text or fall through to addFiles.
it('consumes a composer drag ticket before the editor and reports a rejected ticket', async () => {
  const error = vi.spyOn(toast, 'error').mockImplementation(() => '');
  redeemDrag.mockRejectedValueOnce(new Error('MCP_APP_COMPOSER_DRAG_INVALID'));
  const view = renderComposer({ sessionId: 'composer-regression' });
  await waitFor(() => expect(h.editor).not.toBeNull());
  const mime = 'application/x-cindy-composer-attachment-v1';
  const ticket = 'ab'.repeat(24);
  fireEvent.drop(h.editor!.view.dom, { dataTransfer: {
    types: [mime, 'text/plain'], items: [], files: [],
    getData: (type: string) => type === mime ? ticket : 'fallback',
  } });
  expect(redeemDrag).toHaveBeenCalledWith({ sessionId: 'composer-regression', ticket });
  await waitFor(() => expect(error).toHaveBeenCalledWith('mcpApps.composerDragFailed'));
  expect(h.editor!.getText()).not.toContain('fallback');
  expect(view.props.attachmentState.addFiles).not.toHaveBeenCalled();
});

// Integration of the window capture listener with the local composer. Its package
// handler runs before ChatInput, so a mixed drag used to select the wrong action.
it('keeps package, file, mention and task-link drops separate from card resources', async () => {
  supplyRangeGeometry();
  const open = vi.spyOn(cindyImport, 'importCindyFile').mockResolvedValue(undefined);
  redeemDrag.mockReset().mockResolvedValue(undefined);
  render(<GlobalDropImportListener onOpenShareImport={vi.fn()} />);
  const view = renderComposer({ sessionId: 'composer-regression' });
  await waitFor(() => expect(h.editor).not.toBeNull());
  const target = h.editor!.view.dom.closest('[data-split-group-composer-drop-target]')!;
  const file = new File(['test'], 'pack.cindy');
  const drop = (values: Record<string, string>, files: File[] = []) => fireEvent.drop(target, { dataTransfer: {
    types: [...Object.keys(values), ...(files.length ? ['Files'] : [])],
    items: files.map(() => ({ kind: 'file' })), files, getData: (type: string) => values[type] ?? '',
  } });
  drop({ 'application/x-cindy-composer-attachment-v1': 'ab'.repeat(24) }, [file]);
  expect(redeemDrag).toHaveBeenCalledOnce();
  expect(open).not.toHaveBeenCalled();
  drop({}, [file]);
  expect(open).toHaveBeenCalledOnce();
  const local = new File(['x'], 'note.txt');
  drop({}, [local]);
  expect(view.props.attachmentState.addFiles).toHaveBeenCalledWith([local]);
  drop({ 'application/x-xdmaker-composer-mention': JSON.stringify({ type: 'file', relPath: 'a.md', name: 'a.md' }) });
  await waitFor(() => expect(target.querySelector('[data-kind="file"]')?.getAttribute('data-path')).toBe('a.md'));
  drop({ 'application/x-cindy-session-link': 'xdt-maker://session/ee59672a-5591-48a7-a44d-aa97e3808c64' });
  await waitFor(() => expect(target.querySelector('[data-kind="session"]')).not.toBeNull());
  expect(redeemDrag).toHaveBeenCalledTimes(1);
});

// Unit, project-settings.md: the panel-only tests cannot catch the project
// shortcut replacing the task picker when a local task supports both.
it('offers the task directory picker just before project settings in the + menu', async () => {
  const openSettings = vi.fn();
  renderComposer({ writableGrantScope: 'composer-regression', onWritableDirsChange: vi.fn(),
    onOpenProjectSettings: openSettings });
  fireEvent.click(screen.getByRole('button', { name: 'test-suggestions' }));
  await waitFor(() => expect(h.atPanel?.embedded).toBe(true));
  expect(h.atPanel!.entries.slice(-2)).toMatchObject([
    { kind: 'action', action: { label: 'extraDirs.add', opensPanelPage: true } },
    { kind: 'action', action: { label: 'projectSettings.title' } },
  ]);
  await act(async () => h.atPanel!.onSelect(h.atPanel!.entries.at(-1)!));
  expect(openSettings).toHaveBeenCalledOnce();
});

// #8941 / #10257 mentions subscope. Unit: the shared production roster hook and
// real ChatInput/Tiptap must offer a buddy beside its same-name task through both
// @ and +, then serialize the selected stable bot ID. Existing serializer tests
// do not exercise roster assembly. Minimal input: one active local buddy and one
// scanned task with the same name; host APIs/panel DOM remain test substitutes.
it.each([
  { entry: '@', sessionId: 'ordinary-task' }, { entry: '+', sessionId: 'ordinary-task' },
  { entry: '@', sessionId: undefined }, { entry: '+', sessionId: undefined },
])('offers distinct buddy/task choices in $entry with session $sessionId', async ({ entry, sessionId }) => {
  h.localProviders = [sshProvider('roster-provider', [sshModel('roster-model')], 'claude-code')];
  h.scan.mockResolvedValue({ success: true, items: [{ type: 'session', name: 'SyntheticRosa',
    relPath: 'cindy://sessions/rosa-task', _nameLower: 'syntheticrosa', _relPathLower: 'cindy://sessions/rosa-task' }], truncated: false });
  supplyRangeGeometry();
  const onSend = vi.fn<ComponentProps<typeof ChatInput>['onSend']>().mockResolvedValue(true);
  renderComposer({ sessionId, runtimeAgentKind: 'claude-code', vendorKey: 'cc',
    initialWorkingDir: '/synthetic-workspace', initialModel: 'roster-model',
    initialProviderId: 'roster-provider', onSend }, true);
  await waitFor(() => expect(h.editor).not.toBeNull());
  if (entry === '@') {
    await act(async () => {
      h.editor!.commands.setContent('<p>@</p>');
      h.editor!.commands.setTextSelection(2);
      h.editor!.commands.insertContent('SyntheticRosa');
    });
  } else {
    fireEvent.click(screen.getByRole('button', { name: 'test-suggestions' }));
    await waitFor(() => expect(h.atPanel?.embedded).toBe(true));
    await act(async () => h.atPanel!.onSearchChange?.('SyntheticRosa'));
  }
  await waitFor(() => expect(h.atPanel?.entries.some(e => e.kind === 'resource' && e.item.type === 'session')).toBe(true));
  const buddy = h.atPanel!.entries.find(e => e.kind === 'resource' && e.item.type === 'bot');
  expect(buddy).toMatchObject({ kind: 'resource', item: { type: 'bot', name: 'SyntheticRosa' } });
  await act(async () => h.atPanel!.onSelect(buddy!));
  expect(h.editor!.getJSON().content?.[0]?.content).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'mentionChip', attrs: expect.objectContaining({ kind: 'bot', path: 'rosa' }) }),
  ]));
  const send = screen.getByRole('button', { name: 'newChat.sendButton.send' });
  await waitFor(() => expect((send as HTMLButtonElement).disabled).toBe(false));
  await act(async () => fireEvent.click(send));
  await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
  expect(onSend.mock.calls[0]?.[6]?.agentReferences).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'bot', botId: 'rosa', href: 'cindy://bot/rosa' }),
  ]));
});

it('keeps task roster ownership, explicit empty lists and live cloud/profile changes', () => {
  type Options = Parameters<typeof useTaskBotMentions>;
  const view = renderHook((args: Options) => useTaskBotMentions(...args), { initialProps: [null, null] as Options });
  expect(view.result.current).toEqual([{ id: 'rosa', name: 'SyntheticRosa', description: 'Writing buddy' }]);
  for (const args of [[undefined, null], ['remote-device', null], [null, 'ssh-host']] as Options[]) {
    view.rerender(args);
    expect(view.result.current).toBeUndefined();
  }
  const explicit = [{ id: 'remote-buddy', name: 'Explicit buddy' }];
  for (const deviceId of [null, undefined, 'remote-device']) {
    view.rerender([deviceId, null, explicit]);
    expect(view.result.current).toBe(explicit);
    const empty: typeof explicit = [];
    view.rerender([deviceId, null, empty]);
    expect(view.result.current).toBe(empty);
  }
  h.botProfiles = [
    { id: 'rosa', name: 'RenamedRosa', status: 'active', hiddenAt: 1 },
    { id: 'paused', name: 'Paused', status: 'paused' },
    { id: 'disabled', name: 'Disabled', status: 'active', enabled: false },
    { id: 'demoted', name: 'Old copy', status: 'active' },
    { id: 'elsewhere', name: 'Remote home', status: 'active' },
  ];
  h.cloud = { ...h.cloud, enabled: true, demotedBotIds: ['demoted'], actors: [
    { id: 'actor', externalId: 'elsewhere', name: 'Remote home', avatar: null, homeDeviceId: 'other', homeDevice: null },
  ] };
  view.rerender([null, null]);
  expect(view.result.current).toEqual([{ id: 'rosa', name: 'RenamedRosa' }]);
  h.cloud = { ...h.cloud, enabled: false };
  view.rerender([null, null]);
  expect(view.result.current?.map(bot => bot.id)).toEqual(['rosa', 'elsewhere']);
  h.botProfiles = []; // The owner-scoped store clears before a new account loads.
  view.rerender([null, null]);
  expect(view.result.current).toEqual([]);
});

// Unit regression: existing-task hydration used to scan default Claude/global
// before the real Codex project arrived. Exercise the actual mounted composer,
// not just the command loader, and preserve the new-dialogue global roster.
it('waits for task identity and loads its authoritative project only once', async () => {
  const view = renderComposer({ sessionId: 'skill-hydration', runtimeAgentKind: null,
    vendorKey: 'cc', initialWorkingDir: undefined });
  await act(async () => {});
  expect(h.listAgentSkills).not.toHaveBeenCalled();
  view.rerender(<ChatInput {...view.props} runtimeAgentKind="codex" vendorKey="codex"
    initialWorkingDir="/fixture/real-project" />);
  await waitFor(() => expect(h.listAgentSkills).toHaveBeenCalledTimes(1));
  expect(h.listAgentSkills).toHaveBeenLastCalledWith('codex', {
    sessionId: 'skill-hydration', workingDir: '/fixture/real-project',
  });
  view.unmount();
  h.listAgentSkills.mockClear();
  renderComposer();
  await waitFor(() => expect(h.listAgentSkills).toHaveBeenCalledTimes(1));
});

function supplyRangeGeometry() {
  // jsdom has no layout. Keep real ranges/selections while ProseMirror focuses.
  const createRange = document.createRange.bind(document);
  vi.spyOn(document, 'createRange').mockImplementation(() => {
    const range = createRange();
    const rect = new DOMRect();
    range.getClientRects = () => Object.assign([rect], { item: (index: number) => index === 0 ? rect : null });
    range.getBoundingClientRect = () => rect;
    return range;
  });
}

// Replaces the source-only guards with real editor transactions at the two
// external-draft boundaries. Empty paragraph JSON is the minimal #720 input;
// a document replacement would remap the live voice insertion anchor.
it('does not replace the empty editor after an external empty-draft notification', async () => {
  renderComposer();
  await waitFor(() => expect(h.editor).not.toBeNull());
  const changed = vi.fn();
  h.editor!.on('transaction', ({ transaction }) => { if (transaction.docChanged) changed(); });
  await act(async () => saveDraft('composer-regression', {
    text: { type: 'doc', content: [{ type: 'paragraph' }] }, attachments: [],
  }));
  expect(changed).not.toHaveBeenCalled();
  expect(h.editor!.state.selection.from).toBe(1);
});

// Unit: the MCP receipt can reach the real editor before its debounced keystroke
// save. A stored-text assertion alone missed the visible rollback.
it('keeps freshly typed text when a card immediately adds a composer attachment', async () => {
  const sessionId = 'composer-regression';
  saveDraft(sessionId, { text: plainTextToTiptapDoc('old'), attachments: [] });
  renderComposer();
  await waitFor(() => expect(h.editor?.getText()).toBe('old'));
  vi.useFakeTimers();
  try {
    act(() => { h.editor!.commands.setContent('<p>fresh input</p>'); });
    expect(getDraft(sessionId)?.text).toEqual(plainTextToTiptapDoc('old'));
    act(() => appendMcpAppComposerAttachment(sessionId, {
      id: 'receipt', name: 'sample.txt', ext: '.txt', path: '/cache/sample.txt',
      size: 1, category: 'text', mimeType: 'text/plain',
    }));
    expect(h.editor!.getText()).toBe('fresh input');
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(getDraft(sessionId)?.text).toEqual(plainTextToTiptapDoc('fresh input'));
    expect(getDraft(sessionId)?.attachments.map(file => file.id)).toEqual(['receipt']);
  } finally {
    vi.useRealTimers();
  }
});

// #8084 / r4428883080: thread textarea coverage missed ChatInput's debounced text save.
// Unit: real ChatInput/Tiptap + attachment hook, one pending image across a remount;
// its late result must appear in the tray without replacing unsaved editor text.
it('keeps unsaved editor text when an unmounted composer finishes caching an image', async () => {
  let finishCache!: (value: { url: string }) => void;
  const cached = new Promise<{ url: string }>(resolve => { finishCache = resolve; });
  h.cacheImageFromBuffer.mockReturnValue(cached);
  let addImage!: ReturnType<typeof useAttachments>['addClipboardImage'];
  function Composer() {
    const attachmentState = useAttachments('composer-regression');
    addImage = attachmentState.addClipboardImage;
    return <ChatInput sessionId="composer-regression" deviceLinkDeviceId={null}
      attachmentState={attachmentState} hideRuntimeControls showFolderPicker={false}
      disableAutofocus onSend={async () => true} />;
  }
  const first = render(<Composer />);
  await waitFor(() => expect(h.editor).not.toBeNull());
  let pending!: Promise<void>;
  act(() => {
    pending = addImage({ type: 'image/png', size: 4,
      arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer } as Blob);
  });
  await waitFor(() => expect(h.cacheImageFromBuffer).toHaveBeenCalledOnce());
  first.unmount();
  const reopened = render(<Composer />);
  await waitFor(() => expect(h.editor?.isDestroyed).toBe(false));
  vi.useFakeTimers();
  try {
    act(() => { h.editor!.commands.insertContent('Newest draft'); });
    expect(JSON.stringify(getDraft('composer-regression')?.text)).not.toContain('Newest draft');
    const url = 'cindy-media://blobs/late-composer.png';
    await act(async () => { finishCache({ url }); await pending; });
    expect(h.editor!.getText()).toBe('Newest draft');
    expect(reopened.container.querySelector(`img[src="${url}"]`)).not.toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(120); });
    expect(getDraft('composer-regression')?.text).toEqual(plainTextToTiptapDoc('Newest draft'));
    expect(getDraft('composer-regression')?.attachments).toEqual([expect.objectContaining({ url })]);
  } finally {
    vi.useRealTimers();
  }
});

// #15768, unit. A shortcut arriving while the destination is read-only must
// survive until that editor can accept input, even with another composer mounted.
it('types one character only in the newly writable shortcut destination without sending', async () => {
  supplyRangeGeometry();
  const previous = renderComposer({ draftKey: 'shortcut-a', shortcutFocusKey: 'entry-a' });
  const first = await waitFor(() => {
    expect(previous.container.querySelector('.ProseMirror')).toBe(document.activeElement);
    return document.activeElement!;
  });
  const next = renderComposer({ draftKey: 'shortcut-b', shortcutFocusKey: 'entry-b', disabled: true });
  expect(first).toBe(document.activeElement);
  next.rerender(<ChatInput {...next.props} disabled={false} />);
  const destination = next.container.querySelector('.ProseMirror');
  await waitFor(() => expect(document.activeElement).toBe(destination));
  await userEvent.keyboard('x');
  expect(destination?.textContent).toBe('x');
  expect(first.textContent).toBe('');
  expect(next.props.onSend).not.toHaveBeenCalled();
  expect(previous.props.onSend).not.toHaveBeenCalled();
});

// Companion chat 「回复」 bug: the quote appeared above the composer but focus stayed on the
// message's button. Each new quote (also a second one on the same message) is a new request.
it('focuses the editor for each new focus request, not on mount or a repeated value', async () => {
  supplyRangeGeometry();
  const quote = { clientId: 'm1' };
  const view = renderComposer({ focusRequest: quote });
  await waitFor(() => expect(h.editor).not.toBeNull());
  expect(h.editor!.isFocused).toBe(false);
  const outside = document.body.appendChild(document.createElement('button'));
  view.rerender(<ChatInput {...view.props} focusRequest={quote} />);
  expect(h.editor!.isFocused).toBe(false);
  view.rerender(<ChatInput {...view.props} focusRequest={null} />);
  expect(h.editor!.isFocused).toBe(false);
  view.rerender(<ChatInput {...view.props} focusRequest={{ clientId: 'm1' }} />);
  await waitFor(() => expect(h.editor!.isFocused).toBe(true));
  outside.focus();
  expect(h.editor!.isFocused).toBe(false);
  view.rerender(<ChatInput {...view.props} focusRequest={{ clientId: 'm1' }} />);
  await waitFor(() => expect(h.editor!.isFocused).toBe(true));
  outside.remove();
});

it('does not rehydrate an empty stored document when voice busy state changes', async () => {
  saveDraft('composer-regression', { text: { type: 'doc', content: [{ type: 'paragraph' }] }, attachments: [] });
  const view = renderComposer();
  await waitFor(() => expect(h.editor).not.toBeNull());
  expect(h.documentChanged).not.toHaveBeenCalled();
  const changed = vi.fn();
  h.editor!.on('transaction', ({ transaction }) => { if (transaction.docChanged) changed(); });
  h.listening = true;
  view.rerender(<ChatInput {...view.props} />);
  h.listening = false;
  view.rerender(<ChatInput {...view.props} />);
  expect(changed).not.toHaveBeenCalled();
  expect(h.editor!.state.selection.from).toBe(1);
});

function focusDictationHost(editor: Editor) {
  // jsdom lacks Chromium's native editing session.
  supplyRangeGeometry();
  vi.stubGlobal('EditContext', EventTarget);
  const host = Object.assign(editor.view.dom, { editContext: null as EventTarget | null });
  act(() => editor.view.focus());
  return host;
}

// Replaces voiceInputEditorEditability's source guard (PR #6196, section 3.2).
// The voice hook is an external boundary; the editor and ChatInput lock effects
// are real. Existing hydration tests never observe editability, attachment
// controls, permission availability or Escape ownership; #1663 also requires
// the real stop button to stay usable under the recording's own lock. Minimal unit inputs:
// one idle -> listening -> submitting -> refining -> idle run and Escape on
// two top-level surfaces followed by the same editor. Reuse this jsdom harness.
it('locks editor and attachments for the whole voice run, but keeps permissions available', async () => {
  const view = renderComposer();
  await waitFor(() => expect(h.editor).not.toBeNull());
  const host = focusDictationHost(h.editor!);
  let recordingContext: EventTarget | null = null;
  for (const state of ['idle', 'listening', 'submitting', 'refining', 'idle'] as const) {
    h.voiceState = state;
    view.rerender(<ChatInput {...view.props} />);
    const busy = state !== 'idle';
    expect(h.editor!.isEditable, state).toBe(!busy);
    if (state === 'listening') {
      expect(host.editContext).toBeInstanceOf(EventTarget);
      recordingContext = host.editContext;
    }
    expect(host.editContext, state).toBe(busy ? recordingContext : null);
    expect(host.getAttribute('aria-readonly'), state).toBe(busy ? 'true' : null);
    expect((screen.getByRole('button', { name: 'test-suggestions' }) as HTMLButtonElement).disabled, state).toBe(busy);
    expect((screen.getByTestId('permission-selector') as HTMLButtonElement).disabled, state).toBe(false);
    if (state === 'listening') {
      // #1663: the recording's own lock must still leave its stop control usable.
      const stop = screen.getByRole('button', { name: 'newChat.chatInput.voiceInput.stop' }) as HTMLButtonElement;
      expect(stop.disabled).toBe(false);
      await act(async () => { fireEvent.click(stop); });
      expect(h.stop).toHaveBeenCalledExactlyOnceWith({ waitForRefinement: true, onReadyForEndCue: expect.any(Function) });
    }
  }
});

// A second lock can take over while the same composer is still read-only.
// Calling setEditable again emits an update and schedules an unnecessary draft save.
it('releases the native input session on a second lock and on switching drafts', async () => {
  const view = renderComposer();
  await waitFor(() => expect(h.editor).not.toBeNull());
  const editor = h.editor!;
  const host = focusDictationHost(editor);
  h.voiceState = 'listening';
  view.rerender(<ChatInput {...view.props} />);
  expect(host.editContext).toBeInstanceOf(EventTarget);

  const update = vi.fn();
  editor.on('update', update);
  view.rerender(<ChatInput {...view.props} disabled />);
  expect(editor.isEditable).toBe(false);
  expect(host.editContext).toBeNull();
  expect(update).not.toHaveBeenCalled();

  view.rerender(<ChatInput {...view.props} />);
  expect(host.editContext).toBeInstanceOf(EventTarget);
  h.voiceState = 'refining';
  h.draftText = 'Source dictation';
  view.rerender(<ChatInput {...view.props} draftKey="dictation-destination" />);
  expect(host.editContext).toBeNull();
  expect(host.getAttribute('aria-readonly')).toBeNull();
  expect(editor.isEditable).toBe(true);
  expect(editor.getText()).toBe('');
  expect(getDraft('composer-regression')?.text).toEqual(plainTextToTiptapDoc('Source dictation'));
});

it('uses the normal Windows editor lock even when EditContext is available', async () => {
  window.electronAPI = Object.create(window.electronAPI, { platform: { value: 'win32' } });
  const view = renderComposer();
  await waitFor(() => expect(h.editor).not.toBeNull());
  const host = focusDictationHost(h.editor!);
  h.voiceState = 'listening';
  view.rerender(<ChatInput {...view.props} />);
  expect(h.editor!.isEditable).toBe(false);
  expect(host.editContext).toBeNull();
});

// User request 2026-10-24: empty composer hints must follow hover/hold/click,
// and native selection must not take over a recording. Existing voice tests
// only cover editability; minimal inputs below drive real DOM handlers (unit/jsdom).
// 2026-10-26 Bluetooth regression: preparation must also wait for the hold
// threshold; even a microphone opened without recording changes headset audio.
it('shows voice guidance only in an empty composer and distinguishes holding from clicking', async () => {
  const view = renderComposer();
  await waitFor(() => expect(h.editor).not.toBeNull());
  const area = view.container.querySelector('[data-recommendation-active]')
    ?? h.editor!.view.dom.parentElement!.parentElement!;
  vi.useFakeTimers();
  try {
    fireEvent.pointerEnter(area);
    await act(async () => { await vi.advanceTimersByTimeAsync(499); });
    expect(screen.queryByTestId('composer-voice-hint')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(screen.getByTestId('composer-voice-hint').textContent).toBe('newChat.chatInput.voiceInput.holdComposer');
    fireEvent.pointerLeave(area);
    expect(screen.queryByTestId('composer-voice-hint')).toBeNull();
    fireEvent.pointerEnter(area);
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    fireEvent.pointerLeave(area);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(screen.queryByTestId('composer-voice-hint')).toBeNull();
    // jsdom has no hit-testing; returning null leaves ProseMirror's ordinary
    // mousedown path inert while the real composer handler still receives it.
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => null });
    fireEvent.mouseDown(h.editor!.view.dom, { button: 0, detail: 1, clientX: 10, clientY: 10 });
    expect(h.prepare).not.toHaveBeenCalled();
    expect(h.listening).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(599); });
    expect(h.prepare).not.toHaveBeenCalled();
    expect(h.listening).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(h.prepare).toHaveBeenCalledOnce();
    view.rerender(<ChatInput {...view.props} />);
    expect(screen.getByTestId('composer-voice-hint').textContent).toBe('newChat.chatInput.voiceInput.speakRelease');
    for (const type of ['selectstart', 'dragstart', 'mousemove']) {
      const event = new Event(type, { bubbles: true, cancelable: true });
      h.editor!.view.dom.dispatchEvent(event);
      expect(event.defaultPrevented, type).toBe(true);
    }
    await act(async () => { fireEvent.mouseUp(window, { button: 0 }); });
    expect(h.stop).toHaveBeenCalledOnce();
    const selection = new Event('selectstart', { bubbles: true, cancelable: true });
    h.editor!.view.dom.dispatchEvent(selection);
    expect(selection.defaultPrevented).toBe(true);
    const releaseClick = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 });
    h.editor!.view.dom.dispatchEvent(releaseClick);
    expect(releaseClick.defaultPrevented).toBe(true);
    fireEvent.pointerDown(document.body, { button: 0 });
    const nextSelection = new Event('selectstart', { bubbles: true, cancelable: true });
    h.editor!.view.dom.dispatchEvent(nextSelection);
    expect(nextSelection.defaultPrevented).toBe(false);
  } finally {
    Reflect.deleteProperty(document, 'elementFromPoint');
    vi.useRealTimers();
  }

  h.listening = false;
  view.rerender(<ChatInput {...view.props} />);
  fireEvent.click(screen.getByRole('button', { name: 'newChat.chatInput.voiceInput.start' }));
  view.rerender(<ChatInput {...view.props} />);
  expect(screen.getByTestId('composer-voice-hint').textContent).toBe('newChat.chatInput.voiceInput.speakPressAgain');
  h.draftText = 'hello';
  view.rerender(<ChatInput {...view.props} />);
  expect(screen.queryByTestId('composer-voice-hint')).toBeNull();
  h.draftText = '';
  h.listening = false;
  await act(async () => { h.editor!.commands.setContent('<p>Existing text</p>'); });
  view.rerender(<ChatInput {...view.props} />);
  fireEvent.pointerEnter(area);
  expect(screen.queryByTestId('composer-voice-hint')).toBeNull();
});

// 2026-10-30 Slack report: an accidental hold before voice input was ever
// enabled popped the microphone permission dialog. The hint test above runs
// granted; here the cached permission is missing (unit/jsdom).
it('leaves hold-to-talk and its hint off until the microphone is authorized', async () => {
  h.micGranted = false;
  const view = renderComposer();
  await waitFor(() => expect(h.editor).not.toBeNull());
  const area = view.container.querySelector('[data-recommendation-active]')
    ?? h.editor!.view.dom.parentElement!.parentElement!;
  vi.useFakeTimers();
  try {
    fireEvent.pointerEnter(area);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(screen.queryByTestId('composer-voice-hint')).toBeNull();
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => null });
    fireEvent.mouseDown(h.editor!.view.dom, { button: 0, detail: 1, clientX: 10, clientY: 10 });
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(h.prepare).not.toHaveBeenCalled();
    expect(h.listening).toBe(false);
    fireEvent.mouseUp(window, { button: 0 });
  } finally {
    Reflect.deleteProperty(document, 'elementFromPoint');
    vi.useRealTimers();
  }
});

// 2026-10-26 regression (unit/jsdom): existing guidance must survive the 500ms
// voice hover delay. The empty-composer test above has no recommendation/preview.
it.each(['recommendation', 'preview'] as const)('keeps %s visible while hovering the empty composer', async kind => {
  const sessionId = 'voice-hint-priority';
  const prompt = 'Continue with this plan';
  const view = renderComposer({ sessionId, previewPrompt: kind === 'preview' ? prompt : undefined });
  await waitFor(() => expect(h.editor).not.toBeNull());
  vi.spyOn(makerChatStore, 'getPromptRecommendationCompletionStatus').mockReturnValue({
    turnStoppedByUser: false, hasTerminalError: false, sideTask: false,
    hasBackgroundAgentWork: false, hasAutoDrainingQueue: false,
  });
  if (kind === 'recommendation') {
    await act(async () => {
      promptRecommendations.applyRunningSnapshot(new Map([[sessionId, { isRunning: true }]]));
      promptRecommendations.noteTurnEnded(sessionId, 200);
      promptRecommendations.applyRunningSnapshot(new Map());
      promptRecommendations.settleCompletion(sessionId);
      const seq = beginPromptRecommendationPrediction(sessionId, 200)!;
      resolvePromptRecommendationPrediction(sessionId, 200, seq, prompt);
    });
  }
  expect(screen.getByText(prompt)).toBeTruthy();
  vi.useFakeTimers();
  try {
    fireEvent.pointerEnter(h.editor!.view.dom.parentElement!.parentElement!);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(screen.queryByTestId('composer-voice-hint')).toBeNull();
    expect(screen.getByText(prompt)).toBeTruthy();
    if (kind === 'recommendation') {
      supplyRangeGeometry();
      await act(async () => { fireEvent.keyDown(h.editor!.view.dom, { key: 'Tab' }); });
      expect(h.editor!.getText()).toBe(prompt);
    }
  } finally {
    vi.useRealTimers();
    clearPromptRecommendationSession(sessionId);
  }
});

// Remote recommendation regression (unit/jsdom): a late busy prop used to consume
// an already received result. The store tests do not mount ChatInput's layout effect.
it('shows the received recommendation again after a delayed busy projection clears', async () => {
  const sessionId = 'remote-recommendation-delayed-busy';
  const prompt = 'Continue with the remote result';
  const view = renderComposer({ sessionId });
  await waitFor(() => expect(h.editor).not.toBeNull());
  vi.spyOn(makerChatStore, 'getPromptRecommendationCompletionStatus').mockReturnValue({
    turnStoppedByUser: false, hasTerminalError: false, sideTask: false,
    hasBackgroundAgentWork: false, hasAutoDrainingQueue: false,
  });
  try {
    await act(async () => {
      promptRecommendations.applyRunningSnapshot(new Map([[sessionId, { isRunning: true }]]));
      promptRecommendations.noteTurnEnded(sessionId, 200);
      promptRecommendations.applyRunningSnapshot(new Map());
      promptRecommendations.settleCompletion(sessionId);
      const seq = beginPromptRecommendationPrediction(sessionId, 200)!;
      resolvePromptRecommendationPrediction(sessionId, 200, seq, prompt);
    });
    expect(screen.getByText(prompt)).toBeTruthy();
    view.rerender(<ChatInput {...view.props} isAgentBusy />);
    expect(screen.queryByText(prompt)).toBeNull();
    view.rerender(<ChatInput {...view.props} isAgentBusy={false} />);
    expect(screen.getByText(prompt)).toBeTruthy();
    supplyRangeGeometry();
    await act(async () => { fireEvent.keyDown(h.editor!.view.dom, { key: 'Tab' }); });
    expect(h.editor!.getText()).toBe(prompt);
    expect(promptRecommendations.getSessionSnapshot(sessionId)).toBeUndefined();
  } finally {
    clearPromptRecommendationSession(sessionId);
  }
});

// #374 / voiceInputButtonAnchor: the real toolbar must keep the voice control
// immediately beside the main action while listening, submitting, refining,
// and returning to idle. A source-text guard could miss a misplaced rendered
// control or a state branch that reintroduces the button jump.
it('keeps the voice button anchored beside the main action through its lifecycle', async () => {
  const view = renderComposer({ isAgentBusy: true });
  await waitFor(() => expect(h.editor).not.toBeNull());

  for (const state of ['listening', 'submitting', 'refining', 'idle'] as const) {
    h.voiceState = state;
    await act(async () => { view.rerender(<ChatInput {...view.props} isAgentBusy />); });
    const root = document.querySelector<HTMLElement>('[data-chat-input-root]')!;
    expect(root).not.toBeNull();
    const voice = root.querySelector<HTMLButtonElement>('button[aria-pressed]')!;
    expect(voice).not.toBeNull();
    const actions = [...root.querySelectorAll('button')]
      .filter((button) => {
        const label = button.getAttribute('aria-label') ?? '';
        return button === voice || label.startsWith('newChat.sendButton.');
      });
    const voiceIndex = actions.indexOf(voice);
    expect(voiceIndex, state).toBeGreaterThanOrEqual(0);
    expect(actions.slice(voiceIndex + 1), state).toHaveLength(1);
    expect(actions[voiceIndex + 1]?.getAttribute('aria-label'), state)
      .toMatch(/^newChat\.sendButton\.(queue|send|stop)$/);
    if (state !== 'idle') {
      expect(actions[voiceIndex - 1]?.getAttribute('aria-label'), state)
        .toBe('newChat.sendButton.stop');
    }
  }
});

// Unit: the position test cannot detect a decorative recording loop. One loud
// PCM window should advance through the button and disappear after silence.
it('shows recent microphone levels on the recording button and clears them on stop', async () => {
  h.voiceState = 'listening';
  const view = renderComposer();
  const levels = () => [...view.container.querySelectorAll<HTMLElement>('.composer-recording-bar')]
    .map((bar) => bar.style.transform);
  const startingBars = () => view.container.querySelectorAll('.composer-recording-bar[data-starting]');
  expect(startingBars()).toHaveLength(3);
  const quiet = levels();
  expect(quiet).toHaveLength(3);
  const loud = new Int16Array(640).fill(24000).buffer;
  const silent = new Int16Array(640).buffer;
  await act(() => h.onSamples!(loud));
  expect(startingBars()).toHaveLength(0);
  const raised = levels()[2];
  expect(raised).not.toBe(quiet[2]);
  await act(() => h.onSamples!(silent));
  expect(levels()).toEqual([quiet[0], raised, quiet[2]]);
  h.voiceState = 'submitting';
  await act(() => view.rerender(<ChatInput {...view.props} />));
  expect(levels()).toEqual(quiet);
  await act(() => h.onSamples!(loud));
  expect(levels()).toEqual(quiet);
});

// 9bc20cf894 / composerMorphScope: choosing a model used to drop focus to body.
// Generic MorphPopover tests supply their own target and miss ChatInput's wiring.
// Minimal unit input: one real selector choice, then focus returns to the live editor.
it('returns focus to the editor after choosing a model from the real selector', async () => {
  h.realModelSelector = true;
  h.remoteProviders = [sshNativeCodexProvider([sshModel('remote-old'), sshModel('remote-new')])];
  const onModelDidChange = vi.fn();
  vi.stubGlobal('matchMedia', () => ({ matches: true, addListener: noOp, removeListener: noOp, addEventListener: noOp, removeEventListener: noOp }));
  renderComposer({ hideRuntimeControls: false, sessionId: 'model-focus', remoteHostId: 'builder',
    runtimeAgentKind: 'codex', vendorKey: 'codex', initialModel: 'remote-old',
    initialProviderId: 'openai', initialEffort: 'low', onModelDidChange });
  await waitFor(() => expect(h.editor).not.toBeNull());
  fireEvent.click(screen.getByRole('button', { name: 'newChat.modelSelector.trigger.ariaWithEffort' }));
  const nextModel = await screen.findByRole('option', { name: /remote-new/ });
  await act(async () => {
    fireEvent.pointerDown(nextModel);
    nextModel.focus();
    fireEvent.click(nextModel, { detail: 1 });
  });
  // 单击选中并收起:只写一次,焦点回到编辑器。
  await waitFor(() => expect(onModelDidChange).toHaveBeenCalledExactlyOnceWith('remote-new'));
  await waitFor(() => expect(screen.queryByRole('listbox', { name: 'newChat.modelSelector.modelListAria' })).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(h.editor!.view.dom));
});

it('defers Escape on top-level surfaces and cancels voice once from the editor', async () => {
  h.listening = true;
  renderComposer();
  await waitFor(() => expect(h.editor).not.toBeNull());
  const surfaces = render(<>
    <div role="alertdialog"><button>Dialog action</button></div>
    <div data-morph-side="bottom"><button>Permission action</button></div>
  </>);
  for (const name of ['Dialog action', 'Permission action']) {
    expect(fireEvent.keyDown(screen.getByRole('button', { name }), { key: 'Escape', code: 'Escape' })).toBe(true);
    expect(h.cancel).not.toHaveBeenCalled();
  }
  surfaces.unmount();
  let allowed = true;
  await act(async () => {
    allowed = fireEvent.keyDown(h.editor!.view.dom, { key: 'Escape', code: 'Escape' });
  });
  expect(allowed).toBe(false);
  expect(h.cancel).toHaveBeenCalledExactlyOnceWith();
});

// 测试价值
// - 生产入口与可观察结果:真实 ChatInput + 真实 ImageLightbox 同屏挂载；录音期间打开图片后，
//   首次 Escape 关闭图片且保持语音输入运行，图片卸载后再次 Escape 才取消语音输入；即使焦点停在
//   编辑器上也不会误取消语音或中断运行中的任务。
// - Bug / 规则依据:用户反馈打开语音输入后再打开图片，按 Esc 误取消了语音输入而不是关闭图片。
// - 现有覆盖缺口:上方用例只覆盖 alertdialog 与 data-morph-side，未覆盖真实 ImageLightbox 的 Esc 归属。
// - 最小失败输入:listening 态 ChatInput + 打开 ImageLightbox → 按两次 Escape。
// - tier:unit (jsdom)。
it('closes an open ImageLightbox on Escape without cancelling active composer voice input', async () => {
  h.listening = true;
  const onStop = vi.fn();
  renderComposer({ isStreaming: true, onStop });
  await waitFor(() => expect(h.editor).not.toBeNull());

  vi.useFakeTimers();
  try {
    const onClose = vi.fn();
    const lightbox = render(<ImageLightbox src="data:image/png;base64,AA==" onClose={onClose} />);
    act(() => {
      vi.advanceTimersByTime(200);
    });

    // 即使焦点或派发目标落在编辑器上，首次 Escape 也只关闭图片、不取消语音、不中止运行中任务。
    let firstAllowed = true;
    await act(async () => {
      firstAllowed = fireEvent.keyDown(h.editor!.view.dom, { key: 'Escape', code: 'Escape' });
      vi.advanceTimersByTime(250);
    });
    expect(firstAllowed).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(h.cancel).not.toHaveBeenCalled();
    expect(onStop).not.toHaveBeenCalled();

    lightbox.unmount();

    // 图片关闭后再次按 Escape，此时归还给语音输入取消。
    let secondAllowed = true;
    await act(async () => {
      secondAllowed = fireEvent.keyDown(h.editor!.view.dom, { key: 'Escape', code: 'Escape' });
    });
    expect(secondAllowed).toBe(false);
    expect(h.cancel).toHaveBeenCalledExactlyOnceWith();
  } finally {
    vi.useRealTimers();
  }
});

// A prompt preview hides the old draft. Its first key must only dismiss the
// preview; dispatch tests without a preview cannot catch this accidental send.
it('dismisses a preview on Enter without sending or changing the hidden draft', async () => {
  const view = renderComposer();
  await waitFor(() => expect(h.editor).not.toBeNull());
  await act(async () => { h.editor!.commands.setContent('<p>unsent draft</p>'); });
  view.rerender(<ChatInput {...view.props} previewPrompt="preview suggestion" />);
  expect(screen.getByText('preview suggestion')).toBeTruthy();
  fireEvent.keyDown(h.editor!.view.dom, { key: 'Enter', code: 'Enter' });
  expect(view.props.onSend).not.toHaveBeenCalled();
  expect(h.editor!.getText()).toBe('unsent draft');
  expect(screen.queryByText('preview suggestion')).toBeNull();
});

// Hardware enters through its own subscription, independently of keydown.
// A second action proves the real subscriber is active after preview dismissal.
it.each([
  { type: 'command', commandId: 'composer.submit' },
  { type: 'skill', skillId: 'example', name: 'example' },
  { type: 'composer-text', text: 'hardware text' },
] satisfies InputDeviceRendererAction[])('dismisses a preview before applying hardware $type actions', async action => {
  supplyRangeGeometry();
  h.remoteProviders = [sshNativeCodexProvider([sshModel('remote-only')])];
  const view = renderComposer({ sessionId: 'hardware-preview', remoteHostId: 'builder',
    runtimeAgentKind: 'codex', vendorKey: 'codex', initialModel: 'remote-only',
    initialProviderId: 'openai', initialEffort: 'low' });
  await waitFor(() => expect(h.editor).not.toBeNull());
  await act(async () => { h.editor!.commands.setContent('<p>unsent draft</p>'); });
  expect((screen.getByRole('button', { name: 'newChat.sendButton.send' }) as HTMLButtonElement).disabled).toBe(false);
  view.rerender(<ChatInput {...view.props} previewPrompt="preview suggestion" />);
  expect(screen.getByText('preview suggestion')).toBeTruthy();
  await act(async () => { dispatchInputDeviceAction(action); });
  expect(view.props.onSend).not.toHaveBeenCalled();
  expect(h.editor!.getText()).toBe('unsent draft');
  expect(screen.queryByText('preview suggestion')).toBeNull();
  await act(async () => { dispatchInputDeviceAction(action); });
  if (action.type === 'command') {
    await waitFor(() => expect(view.props.onSend).toHaveBeenCalledTimes(1));
  } else {
    expect(h.editor!.getText()).toContain(action.type === 'skill' ? '$example' : 'hardware text');
    expect(view.props.onSend).not.toHaveBeenCalled();
  }
});

// Observe ChatInput's real voice effect, decoration and scroller together.
// The selection stays elsewhere; only a changed saved range must move the
// ghost caret and scroll it into view, without scrolling to the document end.
it('scrolls to the saved voice draft range and reacts to range-only changes', async () => {
  supplyRangeGeometry();
  const view = renderComposer();
  await waitFor(() => expect(h.editor).not.toBeNull());
  const editor = h.editor!;
  await act(async () => {
    editor.commands.setContent('<p>first</p><p>middle</p><p>last</p>');
    editor.commands.setTextSelection(18);
  });
  await act(async () => { await new Promise<void>(resolve => requestAnimationFrame(() => resolve())); });
  const scroller = editor.view.dom;
  const paragraphs = scroller.querySelectorAll('p');
  Object.defineProperties(scroller, {
    scrollHeight: { configurable: true, value: 1000 },
    clientHeight: { configurable: true, value: 100 },
  });
  scroller.scrollTop = 200;
  const originalRect = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this === scroller) return new DOMRect(0, 0, 200, 100);
    if (this.matches('[data-voice-caret], [data-voice-draft-inline]')) {
      const bottom = this.closest('p') === paragraphs[1] ? 160 : 140;
      return new DOMRect(0, bottom - 10 - (scroller.scrollTop - 200), 10, 10);
    }
    return originalRect.call(this);
  });
  h.voiceState = 'listening';
  h.draftText = 'spoken words';
  h.draftSource = 'partial';
  h.draftRange = { from: 10, to: 10 };
  view.rerender(<ChatInput {...view.props} />);
  await waitFor(() => expect(scroller.scrollTop).toBe(264));
  expect(scroller.querySelector('[data-voice-caret]')?.closest('p')).toBe(paragraphs[1]);
  expect(editor.state.selection.from).toBe(18);

  scroller.scrollTop = 200;
  h.draftRange = { from: 3, to: 3 };
  view.rerender(<ChatInput {...view.props} />);
  await waitFor(() => expect(scroller.scrollTop).toBe(244));
  expect(scroller.querySelector('[data-voice-caret]')?.closest('p')).toBe(paragraphs[0]);
  await act(async () => { editor.commands.setTextSelection(18); });
  expect(scroller.querySelector('[data-voice-caret]')?.closest('p')).toBe(paragraphs[0]);
});

// The removed source guard did not prove the editor consumed the key. Mount the
// real composer with send enabled: an unmatched slash must close its palette
// without submitting or changing the draft. Reuse this editor/host harness.
it.each(['Enter', 'Tab'])('consumes %s for an empty slash result without sending or editing', async key => {
  h.remoteProviders = [sshNativeCodexProvider([sshModel('remote-only')])];
  const view = renderComposer({ sessionId: 'slash-empty', remoteHostId: 'builder',
    runtimeAgentKind: 'codex', vendorKey: 'codex', initialModel: 'remote-only',
    initialProviderId: 'openai', initialEffort: 'low' });
  await waitFor(() => expect(h.editor).not.toBeNull());
  const text = '/zzzz-no-such-command';
  await act(async () => {
    h.editor!.commands.setContent('<p>' + text + '</p>');
    h.editor!.commands.setTextSelection(text.length + 1);
  });
  await waitFor(() => expect(screen.getByTestId('test-slash-palette').getAttribute('data-query')).toBe(text.slice(1)));
  expect((screen.getByRole('button', { name: 'newChat.sendButton.send' }) as HTMLButtonElement).disabled).toBe(false);
  let allowed = true;
  await act(async () => { allowed = fireEvent.keyDown(h.editor!.view.dom, { key, code: key }); });
  expect(allowed).toBe(false);
  expect(view.props.onSend).not.toHaveBeenCalled();
  expect(h.editor!.getText()).toBe(text);
  expect(screen.queryByTestId('test-slash-palette')).toBeNull();
});

// #14907 / unit: feed the real composer roster through its IPC boundary and
// submit both rows. The displayed buddy alias must also work as a query, even
// when the caret splits it and selection is handled by the composer keyboard.
it('shows the buddy Skill name and submits the selected invocation for each same-named Skill', async () => {
  supplyRangeGeometry();
  h.realSlashPalette = true;
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  const buddy = { id: 'bot_1234_123e4567-e89b-12d3-a456-426614174000', name: 'Jiavis' };
  const buddyCommand = 'cindy-bot-bot_1234_123e4567-e89b-12d3-a456-426614174000:demo';
  const pluginCommand = 'cindy-bot-external:demo';
  h.localProviders = [sshProvider('buddy-provider', [sshModel('buddy-model')], 'claude-code')];
  h.listAgentSkills.mockResolvedValue({ success: true, skills: [buddyCommand, 'demo', pluginCommand].map(name => ({
    kind: 'agent-skill', name, source: 'skill', runtimeStatus: 'loaded',
  })) });
  const onSend = vi.fn().mockResolvedValue(true);
  const view = renderComposer({ sessionId: 'buddy-skill', runtimeAgentKind: 'claude-code', vendorKey: 'cc',
    initialProviderId: 'buddy-provider', initialModel: 'buddy-model', buddy, onSend });
  await waitFor(() => expect(h.editor).not.toBeNull());

  for (const [query, caret, label, invocation, key, buddyName] of [
    ['/demo', 6, 'Jiavis:demo', buddyCommand, null, 'Jiavis'],
    ['/demo', 6, 'demo', 'demo', null, 'Jiavis'],
    ['/jiavis:demo', 8, 'Jiavis:demo', buddyCommand, 'Enter', 'Jiavis'],
    ['/Jiavis:demo', 13, 'Jiavis:demo', buddyCommand, 'Tab', 'Jiavis'],
    ['/Jill Doe:demo', 15, 'Jill Doe:demo', buddyCommand, 'Enter', 'Jill Doe'],
    ['/R/D:demo', 10, 'R/D:demo', buddyCommand, 'Tab', 'R/D'],
  ] as const) {
    view.rerender(<ChatInput {...view.props} buddy={{ ...buddy, name: buddyName }} />);
    await act(async () => {
      h.editor!.commands.setContent(`<p>${query}</p>`);
      h.editor!.commands.setTextSelection(caret);
    });
    const row = await screen.findByRole('button', { name: label });
    expect(row.textContent).toContain(label);
    expect(screen.queryByText(buddyCommand)).toBeNull();
    if (query === '/demo') expect(screen.getByRole('button', { name: pluginCommand })).toBeTruthy();
    else expect(screen.queryByRole('button', { name: pluginCommand })).toBeNull();
    await act(async () => {
      if (key) fireEvent.keyDown(h.editor!.view.dom, { key, code: key });
      else fireEvent.mouseDown(row);
    });
    await waitFor(() => expect(h.editor!.getText().trim()).toBe(`/${invocation}`));
    // #15749 / unit: the real editor previously rendered the entire internal
    // invocation after selection even though the menu displayed the buddy name.
    if (invocation === buddyCommand) {
      expect(h.editor!.view.dom.querySelector('.slash-cmd-buddy-label')?.textContent).toBe(`${buddyName}:`);
    } else {
      expect(h.editor!.view.dom.querySelector('.slash-cmd-buddy-label')).toBeNull();
    }
    const send = screen.getByRole<HTMLButtonElement>('button', { name: 'newChat.sendButton.send' });
    await waitFor(() => expect(send.disabled).toBe(false));
    await act(async () => { fireEvent.click(send); });
    await waitFor(() => expect(onSend.mock.lastCall?.[0]).toBe(`/${invocation}`));
  }
});

// #10456 unit: the real composer and palette used to show only the generic empty
// state for /new. The scope and key checks catch a leaked hint or command row.
it.each([
  ['canonical', '/new', false, 'Enter'],
  ['canonical', '/new', false, 'Escape'],
  ['task', '/new', false, 'Enter'],
  ['thread', '/new', false, 'Escape'],
  ['canonical', '/ne', true, 'Enter'],
  ['canonical', '/newer', false, 'Enter'],
] as const)('shows the right slash feedback for %s %s (registered: %s, key: %s)', async (scope, text, registered, key) => {
  supplyRangeGeometry();
  h.realSlashPalette = true;
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  if (registered) h.desktopCommands = [{ kind: 'desktop', name: 'new', description: 'Registered command' }];
  const sessionId = scope;
  const binding = scope === 'task' ? undefined : { id: 'rosa', name: 'SyntheticRosa', sessionId, canonicalChat: scope === 'canonical' };
  const showBuddyNewHint = resolveBotChatIdentity(binding, sessionId)?.canonicalChat === true;
  const view = renderComposer({ sessionId, runtimeAgentKind: 'codex', showBuddyNewHint });
  await waitFor(() => expect(h.editor).not.toBeNull());
  await act(async () => {
    h.editor!.commands.setContent('<p>' + text + '</p>');
    h.editor!.commands.setTextSelection(text.length + 1);
  });

  if (registered) {
    await screen.findByRole('button', { name: 'new' });
  } else if (showBuddyNewHint && text === '/new') {
    await screen.findByText('commandPalette.buddyNewHint');
    expect(screen.queryByRole('button', { name: 'new' })).toBeNull();
  } else {
    await screen.findByText('No matching commands');
  }
  expect(fireEvent.keyDown(h.editor!.view.dom, { key, code: key })).toBe(false);
  expect(view.props.onSend).not.toHaveBeenCalled();
  if (registered) {
    expect(h.editor!.view.dom.querySelector('[data-slash-command="new"]')).not.toBeNull();
    await act(async () => {
      h.editor!.commands.setContent('<p>/new</p>');
      h.editor!.commands.setTextSelection(5);
    });
    await waitFor(() => expect(h.editor!.view.dom.querySelector('[data-slash-command="new"]')).not.toBeNull());
  } else {
    expect(h.editor!.getText()).toBe(text);
  }
  expect(screen.queryByText('commandPalette.buddyNewHint')).toBeNull();
  expect(screen.queryByText('No matching commands')).toBeNull();
});

// A plugin Skill whose plugin is missing is offered in `/`, but choosing it hands
// off to the install flow: it must not insert `/pr`, send, or keep the typed query.
it('hands a plugin Skill setup row to its owner instead of inserting it', async () => {
  const onSelect = vi.fn();
  const view = renderComposer({ sessionId: 'slash-plugin-setup', runtimeAgentKind: 'codex', vendorKey: 'codex', pluginSkillSetup: {
    entries: [{ skillName: 'pr', description: 'needs GitHub', meta: 'not installed' }], onSelect } });
  await waitFor(() => expect(h.editor).not.toBeNull());
  await act(async () => {
    h.editor!.commands.setContent('<p>/p</p>');
    h.editor!.commands.setTextSelection(3);
  });
  await waitFor(() => expect(screen.getByTestId('test-slash-palette').getAttribute('data-commands')).toBe('pr'));
  expect(screen.getByTestId('test-slash-palette').getAttribute('data-query')).toBe('p');
  await act(async () => { fireEvent.keyDown(h.editor!.view.dom, { key: 'Enter', code: 'Enter' }); });
  expect(onSelect).toHaveBeenCalledTimes(1);
  expect(onSelect).toHaveBeenCalledWith('pr');
  expect(view.props.onSend).not.toHaveBeenCalled();
  expect(h.editor!.getText()).toBe('');
});

// PR #6196 / pendingFolderMention: the hook-only drag test proves enqueueing,
// but not that an already-mounted editor wakes and consumes the queue. Reuse
// this unit harness with the real hook; choosing another folder must append
// once without reinserting the first. Paths are serialized mention targets.
it('inserts queued folders into the mounted editor when the real attachment hook changes', async () => {
  supplyRangeGeometry();
  function AttachmentComposer() {
    const attachmentState = useAttachments(undefined, 'composer-regression');
    return <>
      <button onClick={() => attachmentState.addFolderPath('/workspace/docs')}>Choose docs</button>
      <button onClick={() => attachmentState.addFolderPath('/workspace/src')}>Choose src</button>
      <ChatInput draftKey="composer-regression" deviceLinkDeviceId={null}
        attachmentState={attachmentState} hideRuntimeControls showFolderPicker={false}
        disableAutofocus onSend={vi.fn().mockResolvedValue(true)} />
    </>;
  }
  const view = render(<AttachmentComposer />);
  await waitFor(() => expect(h.editor).not.toBeNull());
  fireEvent.click(screen.getByRole('button', { name: 'Choose docs' }));
  await waitFor(() => expect(screen.getByText('docs/')).toBeTruthy());
  fireEvent.click(screen.getByRole('button', { name: 'Choose src' }));
  await waitFor(() => expect(screen.getByText('src/')).toBeTruthy());
  const chips = view.container.querySelectorAll('[data-mention-chip][data-kind="dir"]');
  expect(Array.from(chips, chip => chip.getAttribute('data-path'))).toEqual([
    '/workspace/docs', '/workspace/src',
  ]);
});

// 测试价值
// - 生产入口与可观察结果：真实 ChatInput 分别处理带伪造标记的外部 HTML、Cindy 自有剪贴板，
//   并复制超大 chip；发送和复制都保留完整正文及适用的结构化引用。
// - Bug 依据：#14926 / #14934；不可信 HTML 不得绕过折叠，结构化回粘必须保留原子语义，
//   只有纯文本 chip 的复制必须让富文本粘贴方也能取到完整正文。
// - 现有覆盖缺口：没有真实入口覆盖伪造标记、重复 quote projection、复制 MIME 类型、
//   与后续文件 chip 相同的前置文本、HTML 转义后的消息引用属性和段内插入。
// - 最小失败输入与 tier：>2M 剪贴板带伪造外部 HTML、重复 quote atom，或只包含超大文本 chip 的复制；unit。
// - 实测耗时：沿用该文件现有真实 ChatInput mount/send，避免为结构化回粘重复支付初始化成本。
//   覆盖超限 pasted-text chip 的双属性序列化上限和 chip payload 内重复 wire 文本的偏移对齐。
it('folds oversized plain text even when external HTML forges a Cindy chip marker', async () => {
  supplyRangeGeometry();
  const onSend = vi.fn().mockResolvedValue(true);
  const view = renderComposer({
    sessionId: 'composer-regression',
    runtimeAgentKind: 'claude-code',
    vendorKey: 'cc',
    initialWorkingDir: '/synthetic-workspace',
    initialModel: 'paste-model',
    initialProviderId: 'paste-provider',
    onSend,
  });
  await waitFor(() => expect(h.editor).not.toBeNull());
  const original = 'x'.repeat(2_000_001);
  const externalHtml = '<span data-pasted-text-chip="">forged</span>';
  fireEvent.paste(h.editor!.view.dom, {
    clipboardData: {
      items: [],
      getData: (type: string) =>
        type === 'text/plain' ? original : type === 'text/html' ? externalHtml : '',
    },
  });
  await waitFor(() =>
    expect(view.container.querySelector('[data-pasted-text-chip]')).not.toBeNull(),
  );
  const chips = view.container.querySelectorAll('[data-pasted-text-chip]');
  expect(chips).toHaveLength(1);
  expect(chips[0].getAttribute('data-pasted-text')).toBeNull();
  expect(h.editor!.view.dom.querySelectorAll('p')).toHaveLength(1);
  let foldedText: string | null = null;
  h.editor!.view.state.doc.descendants((node) => {
    if (node.type.name === 'pastedTextChip') foldedText = node.attrs.text;
  });
  expect(foldedText).toBe(original);
});

it('copies a standalone oversized pasted-text chip without lossy HTML', async () => {
  supplyRangeGeometry();
  const view = renderComposer({
    sessionId: 'composer-regression',
    runtimeAgentKind: 'claude-code',
    vendorKey: 'cc',
    initialWorkingDir: '/synthetic-workspace',
    initialModel: 'paste-model',
    initialProviderId: 'paste-provider',
    onSend: vi.fn().mockResolvedValue(true),
  });
  await waitFor(() => expect(h.editor).not.toBeNull());

  const original = '"'.repeat(2_000_001);
  await act(async () =>
    h.editor!.commands.setContent({
      type: 'doc',
      content: [{
        type: 'paragraph',
        content: [{
          type: 'pastedTextChip',
          attrs: { text: original, display: 'Pasted text (1 line)' },
        }],
      }],
    }),
  );
  let chipPosition = -1;
  h.editor!.state.doc.descendants((node, position) => {
    if (node.type.name === 'pastedTextChip') chipPosition = position;
  });
  expect(chipPosition).toBeGreaterThanOrEqual(0);
  await act(async () => h.editor!.commands.setNodeSelection(chipPosition));

  const clipboardData = { clearData: vi.fn(), setData: vi.fn() };
  const copyEvent = new Event('copy', { bubbles: true, cancelable: true });
  Object.defineProperty(copyEvent, 'clipboardData', { value: clipboardData });
  await act(async () => h.editor!.view.dom.dispatchEvent(copyEvent));

  expect(copyEvent.defaultPrevented).toBe(true);
  expect(clipboardData.clearData).toHaveBeenCalledWith('text/html');
  expect(clipboardData.setData).toHaveBeenCalledTimes(2);
  expect(clipboardData.setData).toHaveBeenCalledWith(
    'application/x-cindy-composer-clipboard-v1',
    expect.stringContaining('data-pasted-text-length'),
  );
  expect(clipboardData.setData).not.toHaveBeenCalledWith('text/html', expect.anything());
  expect(clipboardData.setData).toHaveBeenCalledWith('text/plain', original);

  const cutClipboardData = { clearData: vi.fn(), setData: vi.fn() };
  const cutEvent = new Event('cut', { bubbles: true, cancelable: true });
  Object.defineProperty(cutEvent, 'clipboardData', { value: cutClipboardData });
  await act(async () => h.editor!.view.dom.dispatchEvent(cutEvent));

  expect(cutEvent.defaultPrevented).toBe(true);
  expect(cutClipboardData.clearData).toHaveBeenCalledWith('text/html');
  expect(cutClipboardData.setData).toHaveBeenCalledTimes(2);
  expect(cutClipboardData.setData).toHaveBeenCalledWith(
    'application/x-cindy-composer-clipboard-v1',
    expect.stringContaining('data-pasted-text-length'),
  );
  expect(cutClipboardData.setData).not.toHaveBeenCalledWith('text/html', expect.anything());
  expect(cutClipboardData.setData).toHaveBeenCalledWith('text/plain', original);
  let chipRemains = false;
  h.editor!.state.doc.descendants((node) => {
    if (node.type.name === 'pastedTextChip') chipRemains = true;
  });
  expect(chipRemains).toBe(false);
});

// 测试价值
// - 生产入口与可观察结果：真实 ChatInput 接收 Cindy schema 序列化的超大剪贴板，发送后保留
//   完整正文、文件引用、消息引用和引用块，并在有序列表项中保留这些原子。
// - Bug 依据：#14926 / #14934；超大 chip 复制 HTML 必须有界，纯文本往返、源列表缩进和
//   结构化引用偏移仍完整，投影还不能继承粘贴目标的列表编号。
// - 现有覆盖缺口：没有一次真实入口同时覆盖 >32M 双属性 HTML 的输入、紧凑 HTML 元数据、CRLF 行缩进和重复投影。
// - 最小失败输入与 tier：>2M 含 CRLF/NUL 与双引号的 pasted-text chip、后续文件/消息/quote 原子；unit。
// - 性能预算：该文件单独运行实测墙钟 16.19s（collect 8.71s、75 项执行 6.59s）；高耗时来自
//   ChatInput 真实组件图的收集与既有整文件场景。此大输入场景执行 1.547s，使用生产 DOMSerializer
//   只生成一次剪贴板 HTML；不重复把同一正文装入编辑器并调用 serializeForClipboard。
it('copies and cuts ranges that contain oversized pasted-text chips as full plain text', async () => {
  supplyRangeGeometry();
  renderComposer({
    sessionId: 'composer-regression',
    runtimeAgentKind: 'claude-code',
    vendorKey: 'cc',
    initialWorkingDir: '/synthetic-workspace',
    initialModel: 'paste-model',
    initialProviderId: 'paste-provider',
    onSend: vi.fn().mockResolvedValue(true),
  });
  await waitFor(() => expect(h.editor).not.toBeNull());

  const original = '"'.repeat(2_000_001);
  await act(async () =>
    h.editor!.commands.setContent({
      type: 'doc',
      content: [{
        type: 'paragraph',
        content: [
          { type: 'text', text: 'before ' },
          {
            type: 'pastedTextChip',
            attrs: { text: original, display: 'Pasted text (1 line)' },
          },
          { type: 'text', text: ' after' },
        ],
      }],
    }),
  );
  await act(async () => h.editor!.commands.selectAll());

  const clipboardData = { clearData: vi.fn(), setData: vi.fn() };
  const copyEvent = new Event('copy', { bubbles: true, cancelable: true });
  Object.defineProperty(copyEvent, 'clipboardData', { value: clipboardData });
  await act(async () => h.editor!.view.dom.dispatchEvent(copyEvent));

  expect(copyEvent.defaultPrevented).toBe(true);
  expect(clipboardData.clearData).toHaveBeenCalledWith('text/html');
  expect(clipboardData.setData).toHaveBeenCalledTimes(2);
  expect(clipboardData.setData).toHaveBeenCalledWith(
    'application/x-cindy-composer-clipboard-v1',
    expect.stringContaining('data-pasted-text-length'),
  );
  expect(clipboardData.setData).not.toHaveBeenCalledWith('text/html', expect.anything());
  expect(clipboardData.setData).toHaveBeenCalledWith('text/plain', `before ${original} after`);

  const cutClipboardData = { clearData: vi.fn(), setData: vi.fn() };
  const cutEvent = new Event('cut', { bubbles: true, cancelable: true });
  Object.defineProperty(cutEvent, 'clipboardData', { value: cutClipboardData });
  await act(async () => h.editor!.view.dom.dispatchEvent(cutEvent));

  expect(cutEvent.defaultPrevented).toBe(true);
  expect(cutClipboardData.clearData).toHaveBeenCalledWith('text/html');
  expect(cutClipboardData.setData).toHaveBeenCalledTimes(2);
  expect(cutClipboardData.setData).toHaveBeenCalledWith(
    'application/x-cindy-composer-clipboard-v1',
    expect.stringContaining('data-pasted-text-length'),
  );
  expect(cutClipboardData.setData).not.toHaveBeenCalledWith('text/html', expect.anything());
  expect(cutClipboardData.setData).toHaveBeenCalledWith('text/plain', `before ${original} after`);
  expect(h.editor!.state.doc.textContent).toBe('');
});

// 测试价值
// - 生产入口与可观察结果：真实 ChatInput 在不可编辑状态派发 cut，剪贴板仍收到全文且文档不变。
// - Bug 依据：PR #14934 review P2；DOM cut hook 可在 Tiptap 非编辑时运行并误删锁定草稿。
// - 覆盖缺口：现有 copy/cut 用例只覆盖普通可编辑状态。
// - 最小失败输入与 tier：单个 >2M pasted-text chip 的 NodeSelection；unit。
// - 性能预算：复用现有组件测试，不额外挂载 editor 或复制第二份大正文。
it('copies oversized text but refuses to delete it when the composer is locked', async () => {
  supplyRangeGeometry();
  renderComposer({
    sessionId: 'composer-regression',
    runtimeAgentKind: 'claude-code',
    vendorKey: 'cc',
    initialWorkingDir: '/synthetic-workspace',
    initialModel: 'paste-model',
    initialProviderId: 'paste-provider',
    onSend: vi.fn().mockResolvedValue(true),
  });
  await waitFor(() => expect(h.editor).not.toBeNull());

  const original = 'locked draft '.repeat(200_001);
  await act(async () => h.editor!.commands.setContent({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{
      type: 'pastedTextChip', attrs: { text: original, display: 'Pasted text (1 line)' },
    }] }],
  }));
  let chipPosition = -1;
  h.editor!.state.doc.descendants((node, position) => {
    if (node.type.name === 'pastedTextChip') chipPosition = position;
  });
  await act(async () => h.editor!.commands.setNodeSelection(chipPosition));
  await act(async () => h.editor!.setEditable(false));

  const clipboardData = { clearData: vi.fn(), setData: vi.fn() };
  const cutEvent = new Event('cut', { bubbles: true, cancelable: true });
  Object.defineProperty(cutEvent, 'clipboardData', { value: clipboardData });
  await act(async () => h.editor!.view.dom.dispatchEvent(cutEvent));

  expect(cutEvent.defaultPrevented).toBe(true);
  expect(clipboardData.setData).toHaveBeenCalledWith('text/plain', original);
  let chipRemains = false;
  h.editor!.state.doc.descendants((node) => {
    if (node.type.name === 'pastedTextChip') chipRemains = node.attrs.text === original;
  });
  expect(chipRemains).toBe(true);
});

// 测试价值
// - 生产入口与可观察结果：真实 ChatInput 将内部 copy 的有界 Cindy MIME 重新 paste 并发送，保留文件、
//   session 和 quote 结构；从超大 chip 开始拖动时，富文本目标拿到完整 text/plain，内部 slice 保留全文。
// - Bug 依据：PR #14934 当前 P2 线程 4808008293、4808008302；此前的 parser 回归覆盖不了 copy override
//   删除结构化 HTML，也未经过真实 NodeView 的拖动起始链路。
// - 最小失败输入与 tier：一个 >2M chip 与 file/session/quote 原子组成全选范围，另对 chip 发起拖动；unit。
// - 性能预算：该用例单独执行 349ms；复用同一 ChatInput 测试文件的组件图，不另付一次模块收集成本。
it('preserves structured references in an oversized Cindy copy and keeps drags lossless', async () => {
  supplyRangeGeometry();
  h.localProviders = [sshProvider('paste-provider', [sshModel('paste-model')], 'claude-code')];
  const onSend = vi.fn().mockResolvedValue(true);
  const view = renderComposer({
    sessionId: 'composer-regression',
    runtimeAgentKind: 'claude-code',
    vendorKey: 'cc',
    initialWorkingDir: '/synthetic-workspace',
    initialModel: 'paste-model',
    initialProviderId: 'paste-provider',
    onSend,
  });
  await waitFor(() => expect(h.editor).not.toBeNull());

  const original = '"'.repeat(2_000_001);
  const messageWire = 'cindy://session/rosa-task?message=rosa-message';
  const agentText = 'quoted message context';
  const quoteAttrs = {
    text: 'quoted source context',
    sourcePath: '/synthetic-workspace/target.ts',
    startLine: 4,
    endLine: 5,
  };
  const editorView = h.editor!.view;
  const schema = editorView.state.schema;
  const sourceDoc = schema.nodeFromJSON({
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'before ' },
          { type: 'pastedTextChip', attrs: { text: original, display: 'Pasted text (1 line)' } },
          { type: 'text', text: ' ' },
          {
            type: 'mentionChip',
            attrs: { kind: 'file', label: 'target.ts', path: '/synthetic-workspace/target.ts' },
          },
          { type: 'text', text: ' ' },
          {
            type: 'mentionChip',
            attrs: { kind: 'session', label: 'Rosa', path: messageWire, agentText },
          },
          { type: 'text', text: ' after' },
        ],
      },
      { type: 'paragraph', content: [{ type: 'composerQuote', attrs: quoteAttrs }] },
    ],
  });
  await act(async () => h.editor!.commands.setContent(sourceDoc.toJSON()));
  await act(async () => h.editor!.commands.selectAll());

  const copyData = new Map<string, string>();
  const copyClipboardData = {
    clearData: vi.fn((type?: string) => {
      if (type) copyData.delete(type);
      else copyData.clear();
    }),
    setData: vi.fn((type: string, value: string) => copyData.set(type, value)),
  };
  const copyEvent = new Event('copy', { bubbles: true, cancelable: true });
  Object.defineProperty(copyEvent, 'clipboardData', { value: copyClipboardData });
  await act(async () => editorView.dom.dispatchEvent(copyEvent));

  expect(copyEvent.defaultPrevented).toBe(true);
  expect(copyData.get('text/html')).toBeUndefined();
  expect(copyData.get('application/x-cindy-composer-clipboard-v1')).toContain('data-mention-chip');
  expect(copyData.get('application/x-cindy-composer-clipboard-v1')).toContain('data-composer-quote');
  expect(copyData.get('text/plain')).toContain(original);

  await act(async () =>
    h.editor!.commands.setContent({ type: 'doc', content: [{ type: 'paragraph' }] }),
  );
  const pasteWasCanceled = fireEvent.paste(editorView.dom, {
    clipboardData: {
      items: [],
      getData: (type: string) => copyData.get(type) ?? '',
    },
  });
  expect(pasteWasCanceled).toBe(false);
  await waitFor(() => {
    expect(view.container.querySelector('[data-pasted-text-chip]')).not.toBeNull();
    expect(view.container.querySelectorAll('[data-mention-chip]')).toHaveLength(2);
    expect(view.container.querySelector('[data-composer-quote]')).not.toBeNull();
  });

  const send = screen.getByRole<HTMLButtonElement>('button', { name: 'newChat.sendButton.send' });
  await waitFor(() => expect(send.disabled).toBe(false));
  await act(async () => fireEvent.click(send));
  await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
  const [sentText, , , , , mentions, options] = onSend.mock.calls[0];
  expect(sentText).toBe(copyData.get('text/plain'));
  expect(sentText).toContain(original);
  expect(mentions).toEqual([
    { type: 'file', name: 'target.ts', path: '/synthetic-workspace/target.ts' },
  ]);
  expect(options.agentReferences).toEqual([
    expect.objectContaining({
      kind: 'message',
      sessionId: 'rosa-task',
      messageClientId: 'rosa-message',
      text: agentText,
    }),
  ]);
  expect(options.quotesEncoded).toBe(true);

  // Internal editor drops use the structured ProseMirror slice; external rich
  // targets receive the complete text/plain flavor without lossy chip HTML.
  await act(async () => h.editor!.commands.setContent(sourceDoc.toJSON()));
  let chipPosition = -1;
  editorView.state.doc.descendants((node, position) => {
    if (node.type.name === 'pastedTextChip') chipPosition = position;
  });
  expect(chipPosition).toBeGreaterThanOrEqual(0);
  await act(async () => h.editor!.commands.setNodeSelection(chipPosition));
  const chipDOM = editorView.dom.querySelector<HTMLElement>('[data-pasted-text-chip]');
  expect(chipDOM).not.toBeNull();
  const dragData = new Map<string, string>();
  const dataTransfer = {
    clearData: vi.fn(() => dragData.clear()),
    setData: vi.fn((type: string, value: string) => dragData.set(type, value)),
    setDragImage: vi.fn(),
    effectAllowed: 'uninitialized',
  };
  const dragEvent = new Event('dragstart', { bubbles: true, cancelable: true });
  Object.defineProperty(dragEvent, 'dataTransfer', { value: dataTransfer });
  const originalElementFromPoint = document.elementFromPoint;
  Object.defineProperty(document, 'elementFromPoint', {
    configurable: true,
    value: () => chipDOM,
  });
  try {
    await act(async () => chipDOM!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
  } finally {
    if (originalElementFromPoint) {
      Object.defineProperty(document, 'elementFromPoint', {
        configurable: true,
        value: originalElementFromPoint,
      });
    } else {
      Reflect.deleteProperty(document, 'elementFromPoint');
    }
  }
  await act(async () => chipDOM!.dispatchEvent(dragEvent));

  expect(dragEvent.defaultPrevented).toBe(false);
  expect(dataTransfer.clearData).toHaveBeenCalledOnce();
  expect(dataTransfer.effectAllowed).toBe('copyMove');
  expect(dragData.get('text/html')).toBeUndefined();
  expect(dragData.get('text/plain')).toBe(original);
  expect(editorView.dragging?.slice.content.firstChild?.attrs.text).toBe(original);
});

// 测试价值
// - 生产入口与可观察结果：真实 ChatInput 粘贴后发送，保留紧邻的 session 与 `.env` 文件引用。
// - Bug 依据：PR #14934 review P2；文件 chip 可见标签的句点不属于前一 mention projection。
// - 覆盖缺口：既有标点测试只覆盖 atom 后面的真实文本标点。
// - 最小失败输入与 tier：超大 chip、紧邻 session atom 与 `.env` file atom；unit。
// - 性能预算：2M 正文与当前大输入场景同量级，并复用同一测试文件。
it('keeps punctuation that belongs to the next atom out of the preceding projection', async () => {
  supplyRangeGeometry();
  h.localProviders = [sshProvider('paste-provider', [sshModel('paste-model')], 'claude-code')];
  const onSend = vi.fn().mockResolvedValue(true);
  const view = renderComposer({
    sessionId: 'composer-regression',
    runtimeAgentKind: 'claude-code',
    vendorKey: 'cc',
    initialWorkingDir: '/synthetic-workspace',
    initialModel: 'paste-model',
    initialProviderId: 'paste-provider',
    onSend,
  });
  await waitFor(() => expect(h.editor).not.toBeNull());

  const messageWire = 'cindy://session/rosa-task?message=rosa-message';
  const agentText = 'referenced message';
  const schema = h.editor!.view.state.schema;
  const sourceDoc = schema.nodeFromJSON({
    type: 'doc',
    content: [{
      type: 'paragraph',
      content: [
        { type: 'pastedTextChip', attrs: { text: 'x'.repeat(2_000_001), display: 'Pasted text (1 line)' } },
        { type: 'mentionChip', attrs: { kind: 'session', label: 'Rosa', path: messageWire, agentText } },
        { type: 'mentionChip', attrs: { kind: 'file', label: '.env', path: '/synthetic-workspace/.env' } },
      ],
    }],
  });
  const editorView = h.editor!.view;
  await act(async () => h.editor!.commands.setContent(sourceDoc.toJSON()));
  await act(async () => h.editor!.commands.selectAll());
  const sourceSlice = editorView.state.selection.content();
  const serialized = editorView.serializeForClipboard(sourceSlice);
  const clipboardHtml = serialized.dom.innerHTML;
  const clipboardText = serializeEditorSlice(h.editor!, sourceSlice);
  expect(serialized.dom.textContent).toContain('.env');

  await act(async () => h.editor!.commands.setContent({ type: 'doc', content: [{ type: 'paragraph' }] }));
  fireEvent.paste(editorView.dom, {
    clipboardData: {
      items: [],
      getData: (type: string) => type === 'text/html' ? clipboardHtml : type === 'text/plain' ? clipboardText : '',
    },
  });
  await waitFor(() => expect(view.container.querySelectorAll('[data-mention-chip]')).toHaveLength(2));

  const send = screen.getByRole<HTMLButtonElement>('button', { name: 'newChat.sendButton.send' });
  await waitFor(() => expect(send.disabled).toBe(false));
  await act(async () => fireEvent.click(send));
  await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
  const [sentText, , , , , mentions, options] = onSend.mock.calls[0];
  expect(sentText).toBe(clipboardText);
  expect(mentions).toEqual([{ type: 'file', name: '.env', path: '/synthetic-workspace/.env' }]);
  expect(options.agentReferences).toEqual([
    expect.objectContaining({ kind: 'message', sessionId: 'rosa-task', messageClientId: 'rosa-message' }),
  ]);
});

it('preserves a punctuation-followed file reference after an oversized copied chip', async () => {
  supplyRangeGeometry();
  h.localProviders = [sshProvider('paste-provider', [sshModel('paste-model')], 'claude-code')];
  const onSend = vi.fn().mockResolvedValue(true);
  const view = renderComposer({
    sessionId: 'composer-regression',
    runtimeAgentKind: 'claude-code',
    vendorKey: 'cc',
    initialWorkingDir: '/synthetic-workspace',
    initialModel: 'paste-model',
    initialProviderId: 'paste-provider',
    onSend,
  });
  await waitFor(() => expect(h.editor).not.toBeNull());

  const largeBody = 'x'.repeat(2_000_001);
  const secondWire = '@"/synthetic-workspace/second.ts"';
  const schema = h.editor!.view.state.schema;
  const sourceDoc = schema.nodeFromJSON({
    type: 'doc',
    content: [{
      type: 'paragraph',
      content: [
        { type: 'pastedTextChip', attrs: { text: largeBody, display: 'Pasted text (1 line)' } },
        { type: 'text', text: ' ' },
        {
          type: 'mentionChip',
          attrs: { kind: 'file', label: 'target.ts', path: '/synthetic-workspace/target.ts' },
        },
        { type: 'text', text: ',' },
        { type: 'text', text: ` ${secondWire} ` },
        {
          type: 'mentionChip',
          attrs: { kind: 'file', label: 'second.ts', path: '/synthetic-workspace/second.ts' },
        },
        { type: 'text', text: ' tail' },
      ],
    }],
  });
  const clipboardRoot = document.createElement('div');
  clipboardRoot.appendChild(DOMSerializer.fromSchema(schema).serializeFragment(sourceDoc.content));
  const clipboardHtml = clipboardRoot.innerHTML;
  const clipboardText = serializeEditorSlice(h.editor!, new Slice(sourceDoc.content, 0, 0));
  expect(clipboardText).toContain('@"/synthetic-workspace/target.ts",');

  const editorView = h.editor!.view;
  await act(async () =>
    h.editor!.commands.setContent({ type: 'doc', content: [{ type: 'paragraph' }] }),
  );
  const pasteWasNotCanceled = fireEvent.paste(editorView.dom, {
    clipboardData: {
      items: [],
      getData: (type: string) =>
        type === 'text/html' ? clipboardHtml : type === 'text/plain' ? clipboardText : '',
    },
  });
  expect(pasteWasNotCanceled).toBe(false);
  await waitFor(() => expect(view.container.querySelectorAll('[data-mention-chip]')).toHaveLength(2));

  const send = screen.getByRole<HTMLButtonElement>('button', { name: 'newChat.sendButton.send' });
  await waitFor(() => expect(send.disabled).toBe(false));
  await act(async () => fireEvent.click(send));
  await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
  const [sentText, , , , , mentions] = onSend.mock.calls[0];
  expect(sentText).toBe(clipboardText);
  expect(mentions).toEqual([
    { type: 'file', name: 'target.ts', path: '/synthetic-workspace/target.ts' },
    { type: 'file', name: 'second.ts', path: '/synthetic-workspace/second.ts' },
  ]);
});

// 测试价值
// - 生产入口与可观察结果：真实 ChatInput 接收 Cindy schema 序列化的超大剪贴板，发送后保留完整正文、
//   文件引用、消息引用、引用块和标点邻接引用；全选复制/剪切把全文写入 text/plain 并清除 HTML。
// - Bug 依据：#14926 / #14934；超大 chip 复制 HTML 必须有界，纯文本往返、源列表缩进、标点投影和
//   结构化引用偏移仍完整，投影不能继承粘贴目标的列表编号。
// - 现有覆盖缺口：未覆盖非 Cindy rich-text 目标实际消费系统剪贴板的跨应用行为。
// - 最小失败输入与 tier：>2M pasted-text chip 混入全选范围后剪切，或后接逗号与文件 atom 后回贴；unit。
// - 性能预算：全文件 75 项实测总墙钟 16.19s（collect 8.71s、测试执行 6.59s）；开销主要来自 ChatInput
//   真实组件图收集。大输入测试每个场景只生成一次剪贴板 HTML，不重复序列化同一正文。
it('preserves structured references when oversized Cindy text is pasted into an ordered list item', async () => {
  supplyRangeGeometry();
  h.localProviders = [sshProvider('paste-provider', [sshModel('paste-model')], 'claude-code')];
  const onSend = vi.fn().mockResolvedValue(true);
  const view = renderComposer({
    sessionId: 'composer-regression',
    runtimeAgentKind: 'claude-code',
    vendorKey: 'cc',
    initialWorkingDir: '/synthetic-workspace',
    initialModel: 'paste-model',
    initialProviderId: 'paste-provider',
    onSend,
  });
  await waitFor(() => expect(h.editor).not.toBeNull());

  const fileWire = '@/synthetic-workspace/target.ts';
  const messageWire = 'cindy://session/rosa-task?message=rosa-message';
  const secondMessageWire = 'cindy://session/rosa-task?message=rosa-message-2';
  // The source list serializer prefixes this large chip with its list marker.
  // A duplicate wire projection before the actual atom must not steal its offset.
  const referenceBody = `${fileWire} ${messageWire} ${'"'.repeat(2_500_000)}\r\n\0`;
  const agentText = '"'.repeat(12_000);
  const quoteText = 'q'.repeat(10_000);
  const editorView = h.editor!.view;
  const schema = editorView.state.schema;
  const sourceDoc = schema.nodeFromJSON({
    type: 'doc',
    content: [
      {
        type: 'orderedList',
        attrs: { start: 3, marker: ')', separator: '  ' },
        content: [
          {
            type: 'listItem',
            content: [
              {
                type: 'paragraph',
                content: [
                  {
                    type: 'pastedTextChip',
                    attrs: { text: referenceBody, display: 'Pasted text (2 lines)' },
                  },
                  { type: 'text', text: ' ' },
                  {
                    type: 'mentionChip',
                    attrs: {
                      kind: 'file',
                      label: 'target.ts',
                      path: '/synthetic-workspace/target.ts',
                    },
                  },
                  { type: 'text', text: ' ' },
                  {
                    type: 'mentionChip',
                    attrs: { kind: 'session', label: 'Rosa', path: messageWire, agentText },
                  },
                  { type: 'text', text: ' ' },
                  {
                    type: 'mentionChip',
                    attrs: {
                      kind: 'session',
                      label: 'Rosa 2',
                      path: secondMessageWire,
                      agentText,
                    },
                  },
                ],
              },
              {
                type: 'bulletList',
                attrs: { marker: '*', separator: '\t' },
                content: [
                  {
                    type: 'listItem',
                    content: [{ type: 'paragraph', content: [{ type: 'text', text: 'nested list' }] }],
                  },
                ],
              },
            ],
          },
        ],
      },
      {
        type: 'paragraph',
        content: [
          {
            type: 'composerQuote',
            attrs: {
              text: quoteText,
              sourcePath: '/synthetic-workspace/target.ts',
              startLine: 1,
              endLine: 1,
            },
          },
        ],
      },
    ],
  });
  const clipboardRoot = document.createElement('div');
  clipboardRoot.appendChild(DOMSerializer.fromSchema(schema).serializeFragment(sourceDoc.content));
  const clipboardHtml = clipboardRoot.innerHTML;
  const clipboardText = serializeEditorSlice(h.editor!, new Slice(sourceDoc.content, 0, 0));
  const pastedTextHtml = clipboardRoot.querySelector('[data-pasted-text-chip]');
  expect(referenceBody.length).toBeGreaterThan(2_500_000);
  expect(clipboardHtml.length).toBeLessThan(1_000_000);
  expect(pastedTextHtml?.getAttribute('data-pasted-text')).toBeNull();
  expect(pastedTextHtml?.getAttribute('data-pasted-text-json')).toBeNull();
  expect(pastedTextHtml?.getAttribute('data-pasted-text-length')).toBe(String(referenceBody.length));
  expect(pastedTextHtml?.getAttribute('data-pasted-text-line-breaks')).toBe('1');
  expect(clipboardText.startsWith('3)  ')).toBe(true);
  expect(clipboardText).toContain('\n    *\t');

  await act(async () =>
    h.editor!.commands.setContent({
      type: 'doc',
      content: [
        {
          type: 'orderedList',
          attrs: { start: 3 },
          content: [
            {
              type: 'listItem',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: 'beforeafter' }] }],
            },
          ],
        },
      ],
    }),
  );
  let beforeAfterTextPos = -1;
  editorView.state.doc.descendants((node, pos) => {
    if (node.isText && node.text === 'beforeafter') beforeAfterTextPos = pos;
  });
  expect(beforeAfterTextPos).toBeGreaterThanOrEqual(0);
  await act(async () => h.editor!.commands.setTextSelection(beforeAfterTextPos + 'before'.length));

  fireEvent.paste(editorView.dom, {
    clipboardData: {
      items: [],
      getData: (type: string) =>
        type === 'text/html' ? clipboardHtml : type === 'text/plain' ? clipboardText : '',
    },
  });
  await waitFor(() =>
    expect(view.container.querySelector('[data-pasted-text-chip]')).not.toBeNull(),
  );
  expect(editorView.state.doc.childCount).toBe(1);
  const listItem = editorView.state.doc.firstChild!.firstChild!;
  expect(listItem.type.name).toBe('listItem');
  expect(listItem.childCount).toBe(1);
  const insertedParagraph = listItem.firstChild!;
  expect(insertedParagraph.firstChild?.textContent).toBe('before');
  expect(insertedParagraph.lastChild?.textContent).toBe('after');
  const pastedTextNode = insertedParagraph.content.content.find(
    (node) => node.type.name === 'pastedTextChip',
  );
  const mentionIndex = insertedParagraph.content.content.findIndex(
    (node) => node.type.name === 'mentionChip',
  );
  expect(
    pastedTextNode?.attrs.text.startsWith(`3)  ${referenceBody.replace(/\n/g, '\n    ')}`),
  ).toBe(true);
  expect(mentionIndex).toBeGreaterThan(
    insertedParagraph.content.content.findIndex((node) => node.type.name === 'pastedTextChip'),
  );

  const send = screen.getByRole<HTMLButtonElement>('button', { name: 'newChat.sendButton.send' });
  await waitFor(() => expect(send.disabled).toBe(false));
  await act(async () => fireEvent.click(send));
  await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
  const [sentText, , , , , mentions, options] = onSend.mock.calls[0];
  expect(sentText).toContain(referenceBody.replace(/\n/g, '\n       '));
  expect(sentText.endsWith('after')).toBe(true);
  expect(mentions).toEqual([
    { type: 'file', name: 'target.ts', path: '/synthetic-workspace/target.ts' },
  ]);
  expect(options.agentReferences).toEqual([
    expect.objectContaining({
      kind: 'message',
      sessionId: 'rosa-task',
      messageClientId: 'rosa-message',
      text: agentText,
    }),
    expect.objectContaining({
      kind: 'message',
      sessionId: 'rosa-task',
      messageClientId: 'rosa-message-2',
      text: agentText,
    }),
  ]);
  const firstMessageWire = sentText.indexOf(messageWire);
  expect(options.agentReferences[0].start).toBe(
    sentText.indexOf(messageWire, firstMessageWire + messageWire.length),
  );
  expect(options.agentReferences[0].end).toBe(
    options.agentReferences[0].start + messageWire.length,
  );
  expect(options.agentReferences[1].start).toBe(sentText.indexOf(secondMessageWire));
  expect(options.agentReferences[1].end).toBe(
    options.agentReferences[1].start + secondMessageWire.length,
  );
  expect(options.quotesEncoded).toBe(true);
});

// 测试价值
// - 生产入口与可观察结果：真实 ChatInput 接收来自无序列表的超大 Cindy 剪贴板，发送时保留后续文件引用。
// - Bug 依据：#14934 review P2；源列表的编号/缩进必须计入 HTML 与纯文本对齐，重复 wire projection 才能定位到 atom。
// - 现有覆盖缺口：现有组合回归的 HTML 超过 32M，不能单独锁定小于旧固定上限时的源列表偏移问题。
// - 最小失败输入与 tier：有序列表中 2M 字符正文先出现文件路径，后有同路径文件 atom；unit。
// - 性能预算：同文件单独运行实测墙钟 16.19s（collect 8.71s、75 项执行 6.59s）；该回归自身
//   单独执行 447ms。与相邻真实 ChatInput 用例共用测试文件，避免再付一份组件图收集成本。
it('keeps a repeated file reference aligned after an oversized source list marker', async () => {
  supplyRangeGeometry();
  h.localProviders = [sshProvider('paste-provider', [sshModel('paste-model')], 'claude-code')];
  const onSend = vi.fn().mockResolvedValue(true);
  const view = renderComposer({
    sessionId: 'composer-regression',
    runtimeAgentKind: 'claude-code',
    vendorKey: 'cc',
    initialWorkingDir: '/synthetic-workspace',
    initialModel: 'paste-model',
    initialProviderId: 'paste-provider',
    onSend,
  });
  await waitFor(() => expect(h.editor).not.toBeNull());

  const fileWire = '@/synthetic-workspace/target.ts';
  const sourceText = `${fileWire} ${'x'.repeat(2_000_001)}`;
  const editorView = h.editor!.view;
  const schema = editorView.state.schema;
  const sourceDoc = schema.nodeFromJSON({
    type: 'doc',
    content: [
      {
        type: 'bulletList',
        attrs: { marker: '*', separator: '\t' },
        content: [
          {
            type: 'listItem',
            content: [
              {
                type: 'paragraph',
                content: [
                  {
                    type: 'pastedTextChip',
                    attrs: { text: sourceText, display: 'Pasted text (1 line)' },
                  },
                  { type: 'text', text: ' ' },
                  {
                    type: 'mentionChip',
                    attrs: {
                      kind: 'file',
                      label: 'target.ts',
                      path: '/synthetic-workspace/target.ts',
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  });
  const clipboardRoot = document.createElement('div');
  clipboardRoot.appendChild(DOMSerializer.fromSchema(schema).serializeFragment(sourceDoc.content));
  const clipboardHtml = clipboardRoot.innerHTML;
  const clipboardText = serializeEditorSlice(h.editor!, new Slice(sourceDoc.content, 0, 0));
  expect(clipboardText.startsWith('*\t')).toBe(true);
  expect(clipboardHtml.length).toBeLessThan(32_000_000);

  await act(async () =>
    h.editor!.commands.setContent({ type: 'doc', content: [{ type: 'paragraph' }] }),
  );
  fireEvent.paste(editorView.dom, {
    clipboardData: {
      items: [],
      getData: (type: string) =>
        type === 'text/html' ? clipboardHtml : type === 'text/plain' ? clipboardText : '',
    },
  });
  await waitFor(() => expect(view.container.querySelector('[data-pasted-text-chip]')).not.toBeNull());
  const send = screen.getByRole<HTMLButtonElement>('button', { name: 'newChat.sendButton.send' });
  await waitFor(() => expect(send.disabled).toBe(false));
  await act(async () => fireEvent.click(send));
  await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
  const [sentText, , , , , mentions] = onSend.mock.calls[0];
  expect(sentText.startsWith(`*\t${sourceText}`)).toBe(true);
  expect(mentions).toEqual([
    { type: 'file', name: 'target.ts', path: '/synthetic-workspace/target.ts' },
  ]);
});

// 测试价值
// - 生产入口与可观察结果：真实 selection.content() 生成开放列表剪贴板，回贴后发送仍携带文件引用。
// - Bug 依据：PR #14934 review P2；data-pm-slice 保存 list 上下文，但 HTML 不含 ol/li 标签。
// - 覆盖缺口：现有源列表回归序列化完整列表，没有测试部分列表选区的 slice context。
// - 最小失败输入与 tier：有序列表项内含重复路径的大 chip 与同路径 file atom；unit。
// - 性能预算：复用单个 ChatInput，且只创建一份 2M 正文。
it.each([
  { marker: ')', separator: '  ', plainMarker: '3)  ' },
  { marker: '、', separator: '', plainMarker: '3、' },
])('preserves references from an open ordered-list clipboard slice ($marker)', async ({ marker, separator, plainMarker }) => {
  supplyRangeGeometry();
  h.localProviders = [sshProvider('paste-provider', [sshModel('paste-model')], 'claude-code')];
  const onSend = vi.fn().mockResolvedValue(true);
  const view = renderComposer({
    sessionId: 'composer-regression',
    runtimeAgentKind: 'claude-code',
    vendorKey: 'cc',
    initialWorkingDir: '/synthetic-workspace',
    initialModel: 'paste-model',
    initialProviderId: 'paste-provider',
    onSend,
  });
  await waitFor(() => expect(h.editor).not.toBeNull());

  const fileWire = '@/synthetic-workspace/target.ts';
  const referenceBody = `${fileWire} ${'x'.repeat(2_000_001)}`;
  const schema = h.editor!.view.state.schema;
  const sourceDoc = schema.nodeFromJSON({
    type: 'doc',
    content: [{
      type: 'orderedList',
      attrs: { start: 3, marker, separator },
      content: [{
        type: 'listItem',
        content: [{
          type: 'paragraph',
          content: [
            { type: 'pastedTextChip', attrs: { text: referenceBody, display: 'Pasted text (1 line)' } },
            { type: 'text', text: ' ' },
            { type: 'mentionChip', attrs: { kind: 'file', label: 'target.ts', path: '/synthetic-workspace/target.ts' } },
          ],
        }],
      }],
    }],
  });
  await act(async () => h.editor!.commands.setContent(sourceDoc.toJSON()));
  let selectionFrom = -1;
  let selectionTo = -1;
  h.editor!.state.doc.descendants((node, position) => {
    if (node.type.name === 'pastedTextChip') selectionFrom = position;
    if (node.type.name === 'mentionChip') selectionTo = position + node.nodeSize;
  });
  expect(selectionFrom).toBeGreaterThanOrEqual(0);
  expect(selectionTo).toBeGreaterThan(selectionFrom);
  await act(async () => h.editor!.view.dispatch(
    h.editor!.state.tr.setSelection(TextSelection.create(h.editor!.state.doc, selectionFrom, selectionTo)),
  ));
  const slice = h.editor!.state.selection.content();
  const serialized = h.editor!.view.serializeForClipboard(slice);
  const clipboardHtml = serialized.dom.innerHTML;
  const clipboardText = serializeEditorSlice(h.editor!, slice);
  expect(clipboardText.startsWith(plainMarker)).toBe(true);
  expect(clipboardHtml).not.toMatch(/<\/?ol\b/i);
  expect(clipboardHtml).toContain('data-pm-slice=');

  await act(async () => h.editor!.commands.setContent({ type: 'doc', content: [{ type: 'paragraph' }] }));
  fireEvent.paste(h.editor!.view.dom, {
    clipboardData: {
      items: [],
      getData: (type: string) => type === 'text/html' ? clipboardHtml : type === 'text/plain' ? clipboardText : '',
    },
  });
  await waitFor(() => expect(view.container.querySelector('[data-mention-chip]')).not.toBeNull());
  const send = screen.getByRole<HTMLButtonElement>('button', { name: 'newChat.sendButton.send' });
  await waitFor(() => expect(send.disabled).toBe(false));
  await act(async () => fireEvent.click(send));
  await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
  const [sentText, , , , , mentions] = onSend.mock.calls[0];
  expect(sentText).toBe(clipboardText);
  expect(sentText).toContain(referenceBody);
  expect(mentions).toEqual([{ type: 'file', name: 'target.ts', path: '/synthetic-workspace/target.ts' }]);
});

// 测试价值
// - 生产入口与可观察结果：真实 ChatInput 往返包含同段超大正文及内联引用的剪贴板，发送保留全文和 quote 元数据。
// - Bug 依据：#14934 review P2；ComposerQuoteNode 是 inline atom，序列化仍需在 quote 两侧建立块分隔。
// - 现有覆盖缺口：既有回归将 quote 放在独立段落，未覆盖同一段落内超大 chip 后的 quote 边界。
// - 最小失败输入与 tier：一个 >2M pasted-text chip、紧随其后的 quote atom 和尾部文本；unit。
// - 性能预算：复用该文件的 ChatInput 组件图；大正文只构造和序列化一次。
it('preserves an inline quote after an oversized pasted-text chip', async () => {
  supplyRangeGeometry();
  h.localProviders = [sshProvider('paste-provider', [sshModel('paste-model')], 'claude-code')];
  const onSend = vi.fn().mockResolvedValue(true);
  const view = renderComposer({
    sessionId: 'composer-regression',
    runtimeAgentKind: 'claude-code',
    vendorKey: 'cc',
    initialWorkingDir: '/synthetic-workspace',
    initialModel: 'paste-model',
    initialProviderId: 'paste-provider',
    onSend,
  });
  await waitFor(() => expect(h.editor).not.toBeNull());

  const largeBody = 'x'.repeat(2_000_001);
  const quoteAttrs = {
    text: 'quoted source context',
    sourcePath: '/synthetic-workspace/target.ts',
    startLine: 4,
    endLine: 5,
  };
  const editorView = h.editor!.view;
  const schema = editorView.state.schema;
  const sourceDoc = schema.nodeFromJSON({
    type: 'doc',
    content: [{ type: 'paragraph', content: [
      { type: 'pastedTextChip', attrs: { text: largeBody, display: 'Pasted text (1 line)' } },
      { type: 'composerQuote', attrs: quoteAttrs },
      { type: 'text', text: ' after' },
    ] }],
  });
  await act(async () => h.editor!.commands.setContent(sourceDoc.toJSON()));
  await act(async () => h.editor!.commands.selectAll());
  const serialized = editorView.serializeForClipboard(editorView.state.selection.content());
  const clipboardHtml = serialized.dom.innerHTML;
  const clipboardText = serializeEditorSlice(h.editor!, editorView.state.selection.content());
  expect(clipboardText).toContain(`${largeBody}\n\n`);
  expect(clipboardHtml).toContain('data-composer-quote');

  await act(async () => h.editor!.commands.setContent({ type: 'doc', content: [{ type: 'paragraph' }] }));
  fireEvent.paste(editorView.dom, {
    clipboardData: {
      items: [],
      getData: (type: string) => type === 'text/html' ? clipboardHtml : type === 'text/plain' ? clipboardText : '',
    },
  });
  await waitFor(() => expect(view.container.querySelector('[data-composer-quote]')).not.toBeNull());
  const pastedChipTexts: string[] = [];
  h.editor!.state.doc.descendants((node) => {
    if (node.type.name === 'pastedTextChip') pastedChipTexts.push(node.attrs.text);
  });
  expect(pastedChipTexts).toContain(largeBody);

  const send = screen.getByRole<HTMLButtonElement>('button', { name: 'newChat.sendButton.send' });
  await waitFor(() => expect(send.disabled).toBe(false));
  await act(async () => fireEvent.click(send));
  await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
  expect(onSend.mock.calls[0][0]).toBe(clipboardText);
  expect(onSend.mock.calls[0][6].quotesEncoded).toBe(true);
});

// 测试价值
// - 生产入口与可观察结果：真实 ChatInput 接受 256 个 reference atom 和 >2M chip，并全部保留。
// - Bug 依据：PR #14934 review P2；旧逻辑对每个 atom 再扫描整段大正文验证唯一性。
// - 覆盖缺口：既有多引用回归仅有少量 atom，不能覆盖 256 × 大正文扫描。
// - 最小失败输入与 tier：256 个唯一 file atom，后接 2,000,001 字符正文；unit。
// - 性能预算：共享现有组件测试收集成本；实现只做一次完整对齐比较，不为每个 atom 重扫正文。
it('preserves the maximum number of references beside a multi-megabyte chip', async () => {
  supplyRangeGeometry();
  const view = renderComposer({
    sessionId: 'composer-regression',
    runtimeAgentKind: 'claude-code',
    vendorKey: 'cc',
    initialWorkingDir: '/synthetic-workspace',
    initialModel: 'paste-model',
    initialProviderId: 'paste-provider',
  });
  await waitFor(() => expect(h.editor).not.toBeNull());

  const atomCount = 256;
  const content: Array<Record<string, unknown>> = Array.from({ length: atomCount }, (_, index) => [
    { type: 'mentionChip', attrs: {
      kind: 'file', label: `file-${index}.ts`, path: `/synthetic-workspace/file-${index}.ts`,
    } },
    { type: 'text', text: ' ' },
  ]).flat();
  content.push({
    type: 'pastedTextChip',
    attrs: { text: 'x'.repeat(2_000_001), display: 'Pasted text (1 line)' },
  });
  const schema = h.editor!.view.state.schema;
  const sourceDoc = schema.nodeFromJSON({ type: 'doc', content: [{ type: 'paragraph', content }] });
  const clipboardRoot = document.createElement('div');
  clipboardRoot.appendChild(DOMSerializer.fromSchema(schema).serializeFragment(sourceDoc.content));
  const clipboardHtml = clipboardRoot.innerHTML;
  const clipboardText = serializeEditorSlice(h.editor!, new Slice(sourceDoc.content, 0, 0));

  await act(async () => h.editor!.commands.setContent({ type: 'doc', content: [{ type: 'paragraph' }] }));
  fireEvent.paste(h.editor!.view.dom, {
    clipboardData: {
      items: [],
      getData: (type: string) => type === 'text/html' ? clipboardHtml : type === 'text/plain' ? clipboardText : '',
    },
  });
  await waitFor(() => expect(view.container.querySelectorAll('[data-mention-chip]')).toHaveLength(atomCount));
});

it('keeps repeated quote references aligned after a large pasted-text chip', async () => {
  supplyRangeGeometry();
  h.localProviders = [sshProvider('paste-provider', [sshModel('paste-model')], 'claude-code')];
  const onSend = vi.fn().mockResolvedValue(true);
  const view = renderComposer({
    sessionId: 'composer-regression',
    runtimeAgentKind: 'claude-code',
    vendorKey: 'cc',
    initialWorkingDir: '/synthetic-workspace',
    initialModel: 'paste-model',
    initialProviderId: 'paste-provider',
    onSend,
  });
  await waitFor(() => expect(h.editor).not.toBeNull());

  const quoteAttrs = {
    text: 'same selected quote',
    sourcePath: '/synthetic-workspace/target.ts',
    startLine: 1,
    endLine: 1,
  };
  const schema = h.editor!.view.state.schema;
  const quoteDoc = schema.nodeFromJSON({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'composerQuote', attrs: quoteAttrs }] }],
  });
  const quoteProjection = serializeEditorSlice(h.editor!, new Slice(quoteDoc.content, 0, 0));
  const pastedBody = `${quoteProjection} ${'x'.repeat(2_000_001)}`;
  const sourceDoc = schema.nodeFromJSON({
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [{
          type: 'pastedTextChip',
          attrs: { text: pastedBody, display: 'Pasted text (1 line)' },
        }],
      },
      { type: 'paragraph', content: [{ type: 'composerQuote', attrs: quoteAttrs }] },
      { type: 'paragraph', content: [{ type: 'composerQuote', attrs: quoteAttrs }] },
    ],
  });
  const clipboardRoot = document.createElement('div');
  clipboardRoot.appendChild(DOMSerializer.fromSchema(schema).serializeFragment(sourceDoc.content));
  const clipboardHtml = clipboardRoot.innerHTML;
  const clipboardText = serializeEditorSlice(h.editor!, new Slice(sourceDoc.content, 0, 0));
  expect(clipboardText.match(new RegExp(quoteProjection.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'))).toHaveLength(3);

  await act(async () => h.editor!.commands.setContent({ type: 'doc', content: [{ type: 'paragraph' }] }));
  fireEvent.paste(h.editor!.view.dom, {
    clipboardData: {
      items: [],
      getData: (type: string) =>
        type === 'text/html' ? clipboardHtml : type === 'text/plain' ? clipboardText : '',
    },
  });
  await waitFor(() => expect(view.container.querySelectorAll('[data-composer-quote]')).toHaveLength(2));
  let pastedChipText: string | null = null;
  h.editor!.state.doc.descendants((node) => {
    if (node.type.name === 'pastedTextChip') pastedChipText = node.attrs.text;
  });
  expect(pastedChipText).toBe(pastedBody);

  const send = screen.getByRole<HTMLButtonElement>('button', { name: 'newChat.sendButton.send' });
  await waitFor(() => expect(send.disabled).toBe(false));
  await act(async () => fireEvent.click(send));
  await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
  expect(onSend.mock.calls[0][6].quotesEncoded).toBe(true);
});

// Remote-folder regression: the real editor and send pipeline must never
// send the source folder as a path reference. The ordinary file payload must
// carry the prepared archive, and failed preparation must preserve the draft.
it.each([
  { success: true, pasteOnly: false },
  { success: false, pasteOnly: false },
  { success: true, pasteOnly: true },
])('waits for a remote folder copy before sending ($success, pasteOnly=$pasteOnly)', async ({ success, pasteOnly }) => {
  supplyRangeGeometry();
  let finish!: (result: { ok: true; path: string; size: number } | { ok: false; code: string }) => void;
  h.uploadChatFolder.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const onSend = vi.fn().mockResolvedValue(true);
  function RemoteComposer() {
    const attachmentState = useAttachments(undefined, 'composer-regression');
    return <>
      <button onClick={() => attachmentState.addFolderPath('/controller/docs', new File([], 'docs'))}>Drop folder</button>
      <ChatInput draftKey="composer-regression" deviceLinkDeviceId="target"
        sessionId="remote-folder-session" initialModel="gpt-6-sol"
        attachmentState={attachmentState} hideRuntimeControls showFolderPicker={false}
        disableAutofocus onSend={onSend} />
    </>;
  }
  const view = render(<RemoteComposer />);
  await waitFor(() => expect(h.editor).not.toBeNull());
  if (pasteOnly) {
    fireEvent.paste(h.editor!.view.dom, { clipboardData: {
      items: [{ kind: 'file', getAsFile: () => new File([], 'docs'),
        webkitGetAsEntry: () => ({ isDirectory: true }) }],
      getData: () => '',
    } });
  } else {
    await act(async () => h.editor!.commands.setContent('<p>Read this folder</p>'));
    fireEvent.click(screen.getByRole('button', { name: 'Drop folder' }));
  }
  await waitFor(() => expect(h.uploadChatFolder).toHaveBeenCalledOnce());
  expect(view.container.querySelector('[data-kind="dir"]')).toBeNull();
  expect(h.editor!.isEditable).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.send' }));
  await waitFor(() => expect(h.editor!.isEditable).toBe(false));
  expect(onSend).not.toHaveBeenCalled();
  await act(async () => finish(success
    ? { ok: true, path: '/cache/docs.bin', size: 100 }
    : { ok: false, code: 'TRANSFER_FAILED' }));
  if (success) {
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    const sent = JSON.stringify(onSend.mock.calls[0]);
    expect(sent).toContain('/cache/docs.bin');
    expect(sent).not.toContain('/controller/docs');
  } else {
    expect(onSend).not.toHaveBeenCalled();
    expect(h.editor!.getText()).toContain('Read this folder');
    expect(screen.getByText('chat.remoteFile.folderFailed')).toBeTruthy();
    h.uploadChatFolder.mockResolvedValue({ ok: true, path: '/cache/docs.bin', size: 100 });
    fireEvent.click(screen.getByRole('button', { name: 'Drop folder' }));
    await waitFor(() => expect(screen.queryByText('chat.remoteFile.folderFailed')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.send' }));
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
  }
});

it.each(['cancel', 'switch', 'queue-switch'] as const)('does not submit a late folder after %s', async action => {
  supplyRangeGeometry();
  let finish!: (result: { ok: true; path: string; size: number }) => void;
  h.uploadChatFolder.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const onSubmit = vi.fn();
  function RemoteComposer({ device = 'target', queueId = 'queue-a' }: { device?: string; queueId?: string }) {
    const attachmentState = useAttachments(undefined, 'composer-regression');
    return <>
      <button onClick={() => attachmentState.addFolderPath('/controller/docs', new File([], 'docs'))}>Drop folder</button>
      <ChatInput draftKey="composer-regression" deviceLinkDeviceId={device}
        sessionId="remote-folder-session" initialModel="gpt-6-sol"
        attachmentState={attachmentState} hideRuntimeControls showFolderPicker={false}
        queueEditingClientId={action === 'queue-switch' ? queueId : null}
        onQueueEditSubmit={onSubmit}
        disableAutofocus onSend={onSubmit} />
    </>;
  }
  const view = render(<RemoteComposer />);
  await waitFor(() => expect(h.editor).not.toBeNull());
  fireEvent.click(screen.getByRole('button', { name: 'Drop folder' }));
  await waitFor(() => expect(h.uploadChatFolder).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole('button', {
    name: action === 'queue-switch' ? 'newChat.pendingQueue.editSaveAria' : 'newChat.sendButton.send',
  }));
  await waitFor(() => expect(h.editor!.isEditable).toBe(false));
  if (action === 'cancel') {
    fireEvent.click(screen.getByRole('button', { name: 'chat.remoteFile.cancelFolderPreparation' }));
  } else if (action === 'queue-switch') {
    view.rerender(<RemoteComposer queueId="queue-b" />);
  } else {
    view.rerender(<RemoteComposer device="another-computer" />);
  }
  await act(async () => finish({ ok: true, path: '/cache/docs.bin', size: 100 }));
  expect(onSubmit).not.toHaveBeenCalled();
  expect(view.container.querySelector('[title="docs"]')).toBeNull();
  expect(view.container.querySelector('[data-kind="dir"]')).toBeNull();
});

it('keeps a folder dragged from the remote task browser as a reference without uploading', async () => {
  supplyRangeGeometry();
  function RemoteComposer() {
    const attachmentState = useAttachments(undefined, 'composer-regression');
    return <>
      <button onClick={() => attachmentState.addFolderPath('docs', 'task')}>Reference folder</button>
      <ChatInput draftKey="composer-regression" deviceLinkDeviceId="target"
        attachmentState={attachmentState} hideRuntimeControls showFolderPicker={false}
        disableAutofocus onSend={vi.fn()} />
    </>;
  }
  const view = render(<RemoteComposer />);
  await waitFor(() => expect(h.editor).not.toBeNull());
  fireEvent.click(screen.getByRole('button', { name: 'Reference folder' }));
  await waitFor(() => expect(view.container.querySelector('[data-kind="dir"]')?.getAttribute('data-path')).toBe('docs'));
  expect(h.uploadChatFolder).not.toHaveBeenCalled();
});

// PR #6551: the outer drop zone remains usable while Send waits. A second folder
// must join the same message, and its failure must preserve the original draft.
// Unit regression for #6551: the previous Send-only coverage missed queue edits.
// Submit while A is packing, then drop B: both entry points must use the completed
// attachment snapshot (including an otherwise empty edit) or preserve the draft.
// #8084: a 120ms text autosave during A's completion must not restore an older
// attachment list before React commits it. Fake time makes the CI ordering deterministic.
it.each([
  { queueEdit: false, success: true, text: 'Read both folders' },
  { queueEdit: false, success: false, text: 'Read both folders' },
  { queueEdit: true, success: true, text: 'Read both folders' },
  { queueEdit: true, success: true, text: '' },
  { queueEdit: true, success: false, text: 'Read both folders' },
])('waits for folders added during submission ($queueEdit, $success, $text)', async ({ queueEdit, success, text }) => {
  supplyRangeGeometry();
  const completions: Array<(value: unknown) => void> = [];
  h.uploadChatFolder.mockImplementation(() => new Promise(resolve => completions.push(resolve)));
  const onSend = vi.fn().mockResolvedValue(true);
  function RemoteComposer() {
    const attachmentState = useAttachments(undefined, 'composer-regression');
    return <>
      <button onClick={() => attachmentState.addFolderPath('/controller/a', new File([], 'a'))}>Drop A</button>
      <button onClick={() => attachmentState.addFolderPath('/controller/b', new File([], 'b'))}>Drop B</button>
      <ChatInput draftKey="composer-regression" deviceLinkDeviceId="target"
        sessionId="remote-folder-session" initialModel="gpt-6-sol"
        attachmentState={attachmentState} hideRuntimeControls showFolderPicker={false}
        queueEditingClientId={queueEdit ? 'queued-message' : null}
        onQueueEditSubmit={queueEdit ? onSend : undefined}
        disableAutofocus onSend={onSend} />
    </>;
  }
  render(<RemoteComposer />);
  await waitFor(() => expect(h.editor).not.toBeNull());
  vi.useFakeTimers();
  try {
    await act(async () => h.editor!.commands.setContent(`<p>${text}</p>`));
    fireEvent.click(screen.getByRole('button', { name: 'Drop A' }));
    expect(completions).toHaveLength(1);
    const submit = screen.getByRole('button', {
      name: queueEdit ? 'newChat.pendingQueue.editSaveAria' : 'newChat.sendButton.send',
    });
    expect((submit as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(submit);
    expect(h.editor!.isEditable).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Drop B' }));
    expect(completions).toHaveLength(2);
    await act(async () => {
      completions[0]({ ok: true, path: '/cache/a.bin', size: 100 });
      // Text autosave can run before React mirrors the newly prepared attachment.
      await vi.advanceTimersByTimeAsync(120);
    });
    expect(onSend).not.toHaveBeenCalled();
    await act(async () => completions[1](success
      ? { ok: true, path: '/cache/b.bin', size: 100 }
      : { ok: false, code: 'TRANSFER_FAILED' }));
    if (success) {
      expect(onSend).toHaveBeenCalledOnce();
      const sent = JSON.stringify(onSend.mock.calls[0]);
      expect(sent).toContain('/cache/a.bin');
      expect(sent).toContain('/cache/b.bin');
      expect(sent).not.toContain('/controller/');
    } else {
      expect(onSend).not.toHaveBeenCalled();
      expect(h.editor!.getText()).toContain(text);
    }
  } finally {
    vi.useRealTimers();
  }
});

it('does not let a pending local resource scan repopulate an SSH composer', async () => {
  let finish!: (value: Awaited<ReturnType<typeof scanAtResources>>) => void;
  h.scan.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const view = renderComposer({ initialWorkingDir: '/workspace' });
  await waitFor(() => expect(h.editor).not.toBeNull());
  fireEvent.click(screen.getByRole('button', { name: 'test-suggestions' }));
  await waitFor(() => expect(h.scan).toHaveBeenCalled());
  h.atPanel = null;
  view.rerender(<ChatInput {...view.props} remoteHostId="ssh-host" />);
  // Synthetic + remains mounted for SSH, unlike the typed-@ panel. Require
  // fresh ready props so a stale captured value cannot make this test pass.
  const currentPanelState = () => h.atPanel?.state;
  await waitFor(() => expect(currentPanelState()).toEqual({ kind: 'ready', items: [], truncated: false }));
  await act(async () => finish({ success: true, items: [{ type: 'file', relPath: 'stale.txt', name: 'stale.txt' }], truncated: false }));
  expect(currentPanelState()).toEqual({ kind: 'ready', items: [], truncated: false });
});

// 合成「+」面板的关闭焦点(面板搜索框退格收起走 onClose,不经过 MorphPopover 的
// onOpenChange):面板内关闭必须把焦点交还编辑器,否则收合快照判「键盘关闭」、
// 焦点掉回「+」按钮,接着打的字被按钮吃掉;焦点已在面板外则不得抢回。
it('restores editor focus when the suggestion panel closes while focus is inside it', async () => {
  h.atPanelStandin = true;
  supplyRangeGeometry();
  const view = renderComposer();
  await waitFor(() => expect(h.editor).not.toBeNull());
  fireEvent.click(screen.getByRole('button', { name: 'test-suggestions' }));
  const box = await screen.findByRole('textbox', { name: 'newChat.atMention.typeToSearchFiles' });
  await act(async () => { box.focus(); });
  expect(document.activeElement).toBe(box);
  await act(async () => { h.atPanel!.onClose(); });
  const editorDom = view.container.querySelector('[contenteditable]');
  expect(editorDom).not.toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(editorDom));
});

it('does not steal focus back when the suggestion panel closes after focus moved elsewhere', async () => {
  h.atPanelStandin = true;
  supplyRangeGeometry();
  renderComposer();
  await waitFor(() => expect(h.editor).not.toBeNull());
  fireEvent.click(screen.getByRole('button', { name: 'test-suggestions' }));
  await screen.findByRole('textbox', { name: 'newChat.atMention.typeToSearchFiles' });
  // 用户已把焦点挪到面板外(如 Tab 到其他控件):关闭不得把焦点抢回编辑器。
  const chip = screen.getByRole('button', { name: 'test-suggestions' });
  await act(async () => { chip.focus(); });
  await act(async () => { h.atPanel!.onClose(); });
  expect(document.activeElement).toBe(chip);
});

it('keeps a remote draft with no directory local-scan-free, but searches nonempty queries remotely', async () => {
  renderComposer({ deviceLinkDeviceId: 'remote-device' });
  await waitFor(() => expect(h.editor).not.toBeNull());
  await act(async () => { h.editor!.commands.setContent('<p>@</p>'); h.editor!.commands.setTextSelection(2); });
  await waitFor(() => expect(h.atPanel).not.toBeNull());
  expect(h.scan).not.toHaveBeenCalled();
  await act(async () => { h.editor!.commands.insertContent('needle'); });
  await waitFor(() => expect(h.scan).toHaveBeenCalled());
  expect(h.scan).toHaveBeenLastCalledWith('', expect.any(String), 2000, 'needle', 'remote-device', expect.objectContaining({ includeLocalContext: false, includeTaskHistory: true }));
});

// Unit, L342: the mounted composer sends the admitted route while a model
// choice is a preview. A missing catalog row leaves the explicit provider in
// the payload, and the default route stays null. The onSend port is the fixture.
it.each([
  ['active provider absent from the catalog', 'missing-connection', false],
  ['current provider absent from the catalog during a preview', 'missing-connection', true],
  ['default provider during a preview', null, true],
] as const)('preserves the %s in the send payload', async (_label, providerId, preview) => {
  const sessionId = 'composer-provider-route';
  h.remoteProviders = [sshNativeCodexProvider([sshModel('remote-only'), sshModel('preview-only')])];
  if (preview) {
    makerChatStore.noteAgentSwitchIntent(sessionId, 'codex', { model: 'preview-only', providerId: 'openai' });
  }
  const onSend = vi.fn<ComponentProps<typeof ChatInput>['onSend']>().mockResolvedValue(true);
  try {
    renderComposer({ sessionId, ...(preview ? { remoteHostId: 'builder' } : { deviceLinkDeviceId: 'target' }),
      runtimeAgentKind: 'codex', vendorKey: 'codex', initialModel: 'remote-only',
      initialProviderId: providerId, initialEffort: 'low', onSend });
    await waitFor(() => expect(h.editor).not.toBeNull());
    await act(async () => { h.editor!.commands.setContent('<p>Continue the task</p>'); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.send' })); });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0][1]).toBe('remote-only');
    expect(onSend.mock.calls[0][6]).toMatchObject({ providerId });
  } finally {
    makerChatStore.clearAgentSwitchIntent(sessionId);
  }
});

it('restores text, attachments and strokes after an aborted annotated send', async () => {
  h.remoteProviders = [sshNativeCodexProvider([sshModel('remote-only')])];
  const restoreFiles = vi.fn((files: readonly AttachedFile[]) => [...files]);
  const clearFiles = vi.fn();
  const attachmentState: ComponentProps<typeof ChatInput>['attachmentState'] = {
    attachments: [annotatedImage], hasAttachments: true, addFiles: vi.fn(), addClipboardImage: vi.fn(),
    rejections: [], dismissRejection: noOp, clearRejections: noOp, addFolderPath: noOp,
    pendingFoldersVersion: 0, consumePendingFolders: () => [], addFileMention: noOp,
    pendingFileMentionsVersion: 0, consumePendingFileMentions: () => [],
    removeFile: noOp, updateFile: noOp, discardFiles: noOp, clearFiles, restoreFiles,
  };
  // makerChatStore 在烧录失败时返回 false(见 pendingQueueDefer 的中止用例)。
  const onSend = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  const view = render(
    <ChatInput sessionId="ssh-annotated" initialWorkingDir="/workspace" runtimeAgentKind="codex"
      vendorKey="codex" deviceLinkDeviceId={null} remoteHostId="builder" attachmentState={attachmentState}
      hideRuntimeControls showFolderPicker={false} disableAutofocus
      initialModel="remote-only" initialProviderId="openai" initialEffort="low" onSend={onSend} />,
  );
  await waitFor(() => expect(view.container.querySelector('[contenteditable]')).not.toBeNull());
  await act(async () => { h.editor!.commands.setContent('<p>Look at the circled button</p>'); });

  const send = screen.getByRole('button', { name: 'newChat.sendButton.send' }) as HTMLButtonElement;
  await act(async () => { fireEvent.click(send); });
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));

  const [, , , , sentFiles, , sendOpts] = onSend.mock.calls[0];
  expect(sendOpts).toEqual(expect.objectContaining({ annotationBurnFailure: 'abort' }));
  expect(sentFiles).toEqual([expect.objectContaining({ id: 'tray-annotated', annotationStrokes: strokes })]);

  // 恢复链路与其它发送失败共用(restoreRemoteOptimisticDraft),正文原样回来、不重复。
  await waitFor(() => expect(h.editor!.getText().trim()).toBe('Look at the circled button'));
  expect(clearFiles).toHaveBeenCalled();
  const restored = restoreFiles.mock.calls.at(-1)?.[0] ?? [];
  expect(restored).toEqual([expect.objectContaining({ id: 'tray-annotated', annotationStrokes: strokes })]);
  expect(h.editor!.isEditable).toBe(true);
  await act(async () => { h.editor!.commands.setContent('<p>Edited before retry</p>'); });
  await act(async () => { fireEvent.click(send); });
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
  expect(onSend.mock.calls[1][0]).toBe('Edited before retry');
  expect(onSend.mock.calls[1][4]).toEqual([expect.objectContaining({ id: 'tray-annotated' })]);
});

// PR #6433 / unit: retry a recovered creator draft through the real existing-task
// composer. A same-name project skill must never receive it; rejection must retain
// identity for another retry. Prior annotation tests only recovered plain text.
it('rechecks the built-in creator on every restored-task retry', async () => {
  const intent = { name: 'cindy-plugin-creator', commandName: 'cindy-plugin-creator' };
  const text = '/cindy-plugin-creator Make a plugin';
  h.localProviders = [sshProvider('creator-provider', [sshModel('creator-model')], 'claude-code')];
  const userSkill = { kind: 'agent-skill', source: 'skill', name: 'cindy-plugin-creator' };
  h.listAgentSkills.mockResolvedValue({ success: true, skills: [userSkill] });
  saveDraft('composer-regression', { text: plainTextToTiptapDoc(text), attachments: [], builtInSkillIntent: intent });
  const onSend = vi.fn().mockResolvedValue(false);
  renderComposer({ sessionId: 'creator-session', runtimeAgentKind: 'claude-code', vendorKey: 'cc',
    initialWorkingDir: '/fixture/worktree', initialModel: 'creator-model', initialProviderId: 'creator-provider', onSend });
  await waitFor(() => expect(h.editor?.getText().trim()).toBe(text));
  const send = screen.getByRole('button', { name: 'newChat.sendButton.send' }) as HTMLButtonElement;
  await waitFor(() => expect(send.disabled).toBe(false));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.send' })); });
  expect(onSend).not.toHaveBeenCalled();
  expect(h.listAgentSkills.mock.calls).toContainEqual(['claude-code', { workingDir: '/fixture/worktree', forceReload: true }]);
  expect(getDraft('composer-regression')?.builtInSkillIntent).toEqual(intent);
  h.listAgentSkills.mockResolvedValue({ success: true, skills: [userSkill,
    { ...userSkill, name: 'cindy:cindy-plugin-creator', builtIn: true },
  ] });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.send' })); });
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  expect(onSend.mock.calls[0][0]).toBe('/cindy:cindy-plugin-creator Make a plugin');
  expect(onSend.mock.calls[0][6].builtInSkillIntent).toEqual({ ...intent, commandName: 'cindy:cindy-plugin-creator' });
  expect(h.listAgentSkills).toHaveBeenCalledWith('claude-code', { workingDir: '/fixture/worktree', forceReload: true });
  await waitFor(() => expect(h.editor?.getText().trim()).toBe(text));
  expect(getDraft('composer-regression')?.builtInSkillIntent).toEqual(intent);
  h.listAgentSkills.mockResolvedValue({ success: true, skills: [userSkill] });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.send' })); });
  expect(onSend).toHaveBeenCalledTimes(1);
  expect(getDraft('composer-regression')?.builtInSkillIntent).toEqual(intent);
});

// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { SystemCard } from '@/components/chat/SystemCard';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { GlobalDropImportListener } from '@/components/layout/GlobalDropImportListener';
import * as cindyImport from '@/cindy-brain/importCindyFile';
import { toast } from '@/lib/toast';
import { startTransition, Suspense, useEffect, useLayoutEffect, useState, type ComponentProps, type ReactNode } from 'react';
import type { Editor } from '@tiptap/react';
import type { ProviderView } from '@cindy/model-providers';
import { sshNativeCodexProvider, sshModel, sshProvider } from '@/features/cc-agent/__tests__/sshModelFixtures';
import type { AttachedFile } from '@/lib/fileTypes';
import { ChatInput } from '../ChatInput';
import { invalidateSlashCommandCache } from '@/lib/slashCommands';
import { getComposerVimSnapshot, setComposerVimEnabled } from '../composerVim';
import { shouldBrowserCommentHandleHostEscape } from '@/features/right-sidebar/plugins/web-browser/lib/browserCommentEscape';
import { ImageLightbox } from '@/components/chat/ImageLightbox';
import type { SlashCommandPalette } from '../SlashCommandPalette';
import { resolveBotChatIdentity } from '@/features/bots/botChatPresentation';
import { useTaskBotMentions } from '@/features/cc-agent/hooks/useTaskBotMentions';
import type { CompanionCloudSnapshot } from '../../../../shared/companionCloud';
import { rewriteToRemoteMedia } from '../../../../shared/remoteMediaUrl';
import { clearDraft, discardDraft, getDraft, getDraftPresence, plainTextToTiptapDoc, saveDraft, setComposerDraftOwner } from '@/lib/composerDraftStore';
import {
  applyLocalBuiltinDraftRoute,
  applyPluginEngineDraftRoute,
  clearDraft as clearNewMakerDraft,
  getDraft as getNewMakerDraft,
  patchDraft,
  useNewMakerDraft,
} from '@/state/newMakerDraft';
import { NEW_MAKER_DRAFT_KEY, remoteNewMakerDraftKey } from '@/features/cc-agent/newMakerDraftKeys';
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
import { encodeComposerMentionPayload } from '@/lib/composerMentionDrag';
import { createTestComposerClipboard, TestDataTransfer } from './composerClipboardTestBridge';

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
vi.mock('react-router-dom', async original => ({ ...await original<typeof import('react-router-dom')>(), useNavigate: () => vi.fn() }));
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
let composerClipboard = createTestComposerClipboard();
const localEnqueue = vi.fn();
const noOp = () => {};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const api: any = new Proxy({}, { get: (_obj, key) => {
  if (key === 'peekPendingInstall') return async () => null;
  if (key === 'enqueue') return localEnqueue;
  if (key === 'redeemComposerAttachmentDrag') return redeemDrag;
  if (key === 'composerClipboard') return composerClipboard;
  if (key === 'setModel') return h.setModel;
  if (key === 'uploadChatFolder') return h.uploadChatFolder;
  if (key === 'cacheImageFromBuffer') return h.cacheImageFromBuffer;
  if (key === 'getFilePath') return (file: File) => file.name === 'shot.png' ? '' : file.name === 'pack.cindy' ? '/test/pack.cindy' : '/controller/docs';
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
  composerClipboard = createTestComposerClipboard();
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
  invalidateSlashCommandCache();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  clearDraft('composer-regression');
  clearDraft('dictation-destination');
  clearDraft('clipboard-destination');
  clearDraft(remoteNewMakerDraftKey('device-a'));
  clearNewMakerDraft();
  h.remoteProviders = [];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function TaskComposer(props: ComponentProps<typeof ChatInput>) {
  const botMentions = useTaskBotMentions(props.deviceLinkDeviceId, props.remoteHostId, props.botMentions);
  return <ChatInput {...props} botMentions={botMentions} />;
}

function renderComposer(
  extra: Partial<ComponentProps<typeof ChatInput>> = {},
  taskRoster = false,
  wrapper?: (props: { children: ReactNode }) => ReactNode,
) {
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
  const view = render(taskRoster ? <TaskComposer {...props} /> : <ChatInput {...props} />, { wrapper });
  return { ...view, props };
}

function DraftRouteComposer(props: ComponentProps<typeof ChatInput>) {
  const draft = useNewMakerDraft();
  const draftKey = draft.deviceLinkDeviceId
    ? remoteNewMakerDraftKey(draft.deviceLinkDeviceId)
    : NEW_MAKER_DRAFT_KEY;
  return <ChatInput {...props} draftKey={draftKey} moveDraftOnStorageKeyChange />;
}

function renderDraftRouteComposer() {
  const attachmentState: ComponentProps<typeof ChatInput>['attachmentState'] = {
    attachments: [], hasAttachments: false, addFiles: vi.fn(), addClipboardImage: vi.fn(),
    rejections: [], dismissRejection: noOp, clearRejections: noOp, addFolderPath: noOp,
    pendingFoldersVersion: 0, consumePendingFolders: () => [], addFileMention: noOp,
    pendingFileMentionsVersion: 0, consumePendingFileMentions: () => [],
    removeFile: noOp, updateFile: noOp, discardFiles: noOp, clearFiles: noOp, restoreFiles: files => [...files],
  };
  return render(
    <DraftRouteComposer
      attachmentState={attachmentState}
      deviceLinkDeviceId={null}
      hideRuntimeControls
      showFolderPicker={false}
      disableAutofocus
      onSend={vi.fn().mockResolvedValue(true)}
    />,
  );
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

it('preserves text with a null image item and routes only actual clipboard files to attachments', async () => {
  supplyRangeGeometry();
  const { props } = renderComposer();
  await waitFor(() => expect(h.editor).not.toBeNull());
  const paste = (file: File | null, text: string) => fireEvent.paste(h.editor!.view.dom, { clipboardData: {
    items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }],
    getData: (format: string) => format === 'text/plain' ? text : '',
  } });
  paste(null, 'keep me');
  expect(h.editor!.getText()).toBe('keep me');
  expect(props.attachmentState.addClipboardImage).not.toHaveBeenCalled();
  const shot = new File([], 'shot.png', { type: 'image/png' });
  paste(shot, '');
  expect(props.attachmentState.addClipboardImage).toHaveBeenCalledWith(shot);
});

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

  const manySessionLinks = sessionLinks.join(' ');
  await enter(manySessionLinks);
  await send();
  expect(localEnqueue).toHaveBeenCalledTimes(1);
  const queuedSessions = localEnqueue.mock.calls[0][1] as AgentInputQueuedMessage;
  expect(queuedSessions.text).toBe(manySessionLinks);
  expect(queuedSessions.sessionRefs).toBeUndefined();
  expect(h.editor!.getText()).toBe('');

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
  drop({ 'application/x-xdmaker-composer-mention': encodeComposerMentionPayload({ type: 'file', relPath: 'a.md', name: 'a.md' }) });
  await waitFor(() => expect(target.querySelector('[data-kind="file"]')?.getAttribute('data-path')).toBe('a.md'));
  drop({ 'application/x-cindy-session-link': 'xdt-maker://session/ee59672a-5591-48a7-a44d-aa97e3808c64' });
  await waitFor(() => expect(target.querySelector('[data-kind="session"]')).not.toBeNull());
  expect(redeemDrag).toHaveBeenCalledTimes(1);
});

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
  h.botProfiles = [];
  view.rerender([null, null]);
  expect(view.result.current).toEqual([]);
});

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
  const createRange = document.createRange.bind(document);
  vi.spyOn(document, 'createRange').mockImplementation(() => {
    const range = createRange();
    const rect = new DOMRect();
    range.getClientRects = () => Object.assign([rect], { item: (index: number) => index === 0 ? rect : null });
    range.getBoundingClientRect = () => rect;
    return range;
  });
}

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

function expireFirstEditor(expired: Editor[]) {
  return function LateMountEffects({ children }: { children: ReactNode }) {
    useLayoutEffect(() => {
      const first = h.editor!;
      expect(first.isDestroyed).toBe(false);
      vi.advanceTimersByTime(1);
      expect(first.isDestroyed).toBe(true);
      expired.push(first);
    }, []);
    return children;
  };
}

it('restores the saved draft when the first editor expires before mount effects run', async () => {
  const sessionId = 'composer-regression';
  const saved = plainTextToTiptapDoc('unsent draft');
  saveDraft(sessionId, { text: saved, attachments: [] });
  const expired: Editor[] = [];
  vi.useFakeTimers();
  try {
    const view = renderComposer({}, false, expireFirstEditor(expired));
    expect(expired).toHaveLength(1);
    expect(h.editor).not.toBe(expired[0]);
    expect(h.editor!.isDestroyed).toBe(false);
    expect(h.editor!.getText()).toBe('unsent draft');
    expect(getDraft(sessionId)?.text).toEqual(saved);

    act(() => { h.editor!.commands.setContent('<p>continued draft</p>'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(getDraft(sessionId)?.text).toEqual(plainTextToTiptapDoc('continued draft'));
    view.unmount();
    expect(getDraft(sessionId)?.text).toEqual(plainTextToTiptapDoc('continued draft'));
  } finally {
    vi.useRealTimers();
  }
});

function draftFile(id: string, extra: Partial<AttachedFile> = {}): AttachedFile {
  return { id, name: `${id}.txt`, path: `/local/${id}.txt`, ext: 'txt', size: 4, category: 'file', mimeType: 'text/plain', ...extra };
}

function DeviceDraftComposer({ onSend, switchTo, shown }: {
  onSend: ComponentProps<typeof ChatInput>['onSend'];
  switchTo?: string;
  shown: (files: AttachedFile[]) => void;
}) {
  const draftKey = remoteNewMakerDraftKey(useNewMakerDraft().deviceLinkDeviceId!);
  const attachmentState = useAttachments(undefined, draftKey);
  shown(attachmentState.attachments);
  useEffect(() => {
    if (switchTo) patchDraft({ deviceLinkDeviceId: switchTo, deviceLinkDeviceName: switchTo });
  }, [switchTo]);
  return <ChatInput draftKey={draftKey} deviceLinkDeviceId={null} attachmentState={attachmentState}
    moveDraftOnStorageKeyChange hideRuntimeControls showFolderPicker={false} disableAutofocus onSend={onSend} />;
}

it('moves an attachment-only draft when the device changes as the first editor expires', async () => {
  const source = remoteNewMakerDraftKey('device-a');
  const target = remoteNewMakerDraftKey('device-b');
  const local = draftFile('local-shot', { name: 'shot.png', path: 'clipboard://shot.png', ext: '.png',
    category: 'image', mimeType: 'image/png', url: 'cindy-media://blobs/shot.png' });
  const remoteOnly = draftFile('from-phone', { name: 'phone.png', path: '/remote/phone.png', ext: '.png',
    category: 'image', mimeType: 'image/png', url: rewriteToRemoteMedia('cindy-media://blobs/phone.png', 'device-a'),
    remoteTargetDeviceId: 'device-a', remoteStagedPath: '/remote/phone.png' });
  patchDraft({ deviceLinkDeviceId: 'device-a', deviceLinkDeviceName: 'device-a' });
  saveDraft(source, { text: null, attachments: [local, remoteOnly] });
  saveDraft(target, { text: plainTextToTiptapDoc('Earlier note'), attachments: [draftFile('target-file')] });
  const expired: Editor[] = [];
  const shown = vi.fn<(files: AttachedFile[]) => void>();
  const onSend = vi.fn<ComponentProps<typeof ChatInput>['onSend']>().mockResolvedValue(true);
  vi.useFakeTimers();
  try {
    const view = render(<DeviceDraftComposer onSend={onSend} switchTo="device-b" shown={shown} />, { wrapper: expireFirstEditor(expired) });
    expect(expired).toHaveLength(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(h.editor!.isInitialized).toBe(true);
    const moved = ['target-file', 'local-shot'];
    expect(h.editor!.getText()).toBe('Earlier note');
    expect(shown.mock.lastCall![0].map(file => file.id)).toEqual(moved);
    expect(getDraft(target)?.attachments.map(file => file.id)).toEqual(moved);
    expect(getDraft(source)?.attachments.map(file => file.id)).toEqual(['from-phone']);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.send' }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(onSend).toHaveBeenCalledOnce();
    const sent = onSend.mock.calls[0]!;
    expect(sent[0]).toBe('Earlier note');
    expect(sent[4]?.map(file => file.id)).toEqual(moved);
    view.unmount();
  } finally {
    vi.useRealTimers();
    clearDraft(target);
  }
});

it('keeps both device drafts intact when the device changes as the first editor expires', () => {
  const source = remoteNewMakerDraftKey('device-a');
  const target = remoteNewMakerDraftKey('device-b');
  const sourceDraft = { text: plainTextToTiptapDoc('unsent on A'), attachments: [draftFile('source-file')] };
  const targetDraft = { text: plainTextToTiptapDoc('unsent on B'), attachments: [draftFile('target-file')] };
  patchDraft({ deviceLinkDeviceId: 'device-a', deviceLinkDeviceName: 'device-a' });
  saveDraft(source, sourceDraft);
  saveDraft(target, targetDraft);
  const expired: Editor[] = [];
  const shown = vi.fn<(files: AttachedFile[]) => void>();
  const onSend = vi.fn<ComponentProps<typeof ChatInput>['onSend']>().mockResolvedValue(true);
  const expectBothIntact = () => {
    expect(getDraft(source)).toMatchObject(sourceDraft);
    expect(getDraft(target)).toMatchObject(targetDraft);
  };
  vi.useFakeTimers();
  try {
    const view = render(<DeviceDraftComposer onSend={onSend} switchTo="device-b" shown={shown} />, { wrapper: expireFirstEditor(expired) });
    expect(expired).toHaveLength(1);
    expect(h.editor!.isDestroyed).toBe(false);
    expect(h.editor!.getText()).toBe('unsent on B');
    expect(shown.mock.lastCall![0].map(file => file.id)).toEqual(['target-file']);
    expectBothIntact();
    view.unmount();
    expectBothIntact();

    patchDraft({ deviceLinkDeviceId: 'device-a', deviceLinkDeviceName: 'device-a' });
    const reopened = render(<DeviceDraftComposer onSend={onSend} shown={shown} />);
    expect(h.editor!.getText()).toBe('unsent on A');
    expect(shown.mock.lastCall![0].map(file => file.id)).toEqual(['source-file']);
    expectBothIntact();
    reopened.unmount();
  } finally {
    vi.useRealTimers();
    clearDraft(target);
  }
});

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
    expect(getDraft('composer-regression')?.text ?? null).toBeNull();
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

it('focuses at the end once when focusOnOpen becomes active without stealing focus later', async () => {
  supplyRangeGeometry();
  saveDraft('composer-regression', { text: plainTextToTiptapDoc('follow-up question'), attachments: [] });
  const outside = document.body.appendChild(document.createElement('button'));
  outside.focus();
  expect(document.activeElement).toBe(outside);

  const view = renderComposer({ disableAutofocus: true, focusOnOpen: false });
  await waitFor(() => expect(h.editor).not.toBeNull());
  expect(h.editor!.isFocused).toBe(false);
  expect(document.activeElement).toBe(outside);

  view.rerender(<ChatInput {...view.props} disableAutofocus={false} focusOnOpen />);
  await waitFor(() => expect(h.editor!.isFocused).toBe(true));
  expect(document.activeElement).toBe(h.editor!.view.dom);
  expect(h.editor!.state.selection.from).toBe(h.editor!.state.doc.content.size - 1);

  outside.focus();
  expect(document.activeElement).toBe(outside);
  expect(h.editor!.isFocused).toBe(false);

  view.rerender(<ChatInput {...view.props} disableAutofocus={false} focusOnOpen={false} />);
  view.rerender(<ChatInput {...view.props} disableAutofocus={false} focusOnOpen />);
  expect(h.editor!.isFocused).toBe(false);
  expect(document.activeElement).toBe(outside);
  outside.remove();
});

it('moves focus synchronously on initial mount when focusOnOpen is enabled', () => {
  supplyRangeGeometry();
  saveDraft('composer-regression', { text: plainTextToTiptapDoc('follow-up question'), attachments: [] });
  const outside = document.body.appendChild(document.createElement('button'));
  outside.focus();
  expect(document.activeElement).toBe(outside);

  renderComposer({ disableAutofocus: false, focusOnOpen: true });
  expect(h.editor).not.toBeNull();
  expect(h.editor!.isFocused).toBe(true);
  expect(document.activeElement).toBe(h.editor!.view.dom);
  expect(h.editor!.state.selection.from).toBe(h.editor!.state.doc.content.size - 1);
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
  supplyRangeGeometry();
  vi.stubGlobal('EditContext', EventTarget);
  const host = Object.assign(editor.view.dom, { editContext: null as EventTarget | null });
  act(() => editor.view.focus());
  return host;
}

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
      const stop = screen.getByRole('button', { name: 'newChat.chatInput.voiceInput.stop' }) as HTMLButtonElement;
      expect(stop.disabled).toBe(false);
      await act(async () => { fireEvent.click(stop); });
      expect(h.stop).toHaveBeenCalledExactlyOnceWith({ waitForRefinement: true, onReadyForEndCue: expect.any(Function) });
    }
  }
});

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

it('moves typed text and local attachments into the next device draft when the new-task target changes', async () => {
  const local: AttachedFile = {
    id: 'local-shot', name: 'shot.png', path: 'clipboard://shot.png', ext: '.png', size: 4,
    category: 'image', mimeType: 'image/png', url: 'cindy-media://blobs/shot.png',
    remoteTargetDeviceId: 'mac-a', remoteStagedPath: '/remote/shot.png', remoteMediaUrl: 'cindy-media://blobs/remote-shot.png',
  };
  const onlyOnA: AttachedFile = {
    id: 'from-phone', name: 'phone.png', path: '/remote/phone.png', ext: '.png', size: 4,
    category: 'image', mimeType: 'image/png', url: rewriteToRemoteMedia('cindy-media://blobs/phone.png', 'mac-a'),
    remoteTargetDeviceId: 'mac-a', remoteStagedPath: '/remote/phone.png',
  };
  saveDraft('composer-regression', { text: null, attachments: [local, onlyOnA] });
  saveDraft('dictation-destination', { text: plainTextToTiptapDoc('Earlier note'), attachments: [] });
  const view = renderComposer({ moveDraftOnStorageKeyChange: true });
  await waitFor(() => expect(h.editor).not.toBeNull());
  act(() => { h.editor!.commands.setContent('<p>Typed before switching</p>'); });

  view.rerender(<ChatInput {...view.props} draftKey="dictation-destination" />);

  expect(h.editor!.getText({ blockSeparator: '\n' })).toBe('Earlier note\nTyped before switching');
  const moved = getDraft('dictation-destination');
  expect(moved?.attachments.map(file => file.id)).toEqual(['local-shot']);
  expect(moved?.attachments[0]).not.toHaveProperty('remoteTargetDeviceId');
  expect(moved?.attachments[0]).not.toHaveProperty('remoteStagedPath');
  const left = getDraft('composer-regression');
  expect(left?.text).toBeNull();
  expect(left?.attachments.map(file => file.id)).toEqual(['from-phone']);
});

const quotaRouteCases = [
  {
    source: 'built-in',
    applyRoute: () => applyLocalBuiltinDraftRoute('codex', { model: 'gpt-6.2-sol', providerId: 'openai' }),
    expectRoute: (draft: ReturnType<typeof getNewMakerDraft>) => {
      expect(draft.vendor).toBe('codex');
      expect(draft.lastByVendor.codex).toMatchObject({ model: 'gpt-6.2-sol', providerId: 'openai' });
      expect(draft.pluginEngine).toBeNull();
    },
  },
  {
    source: 'plugin engine',
    applyRoute: () => {
      expect(applyPluginEngineDraftRoute({ providerId: 'acp-plugin:demo:engine', modelId: 'default' })).toBe(true);
    },
    expectRoute: (draft: ReturnType<typeof getNewMakerDraft>) => {
      expect(draft.pluginEngine).toMatchObject({ providerId: 'acp-plugin:demo:engine', modelId: 'default' });
      expect(draft.modelGroup).toBeNull();
    },
  },
] as const;

const localDraftCases = [
  { localKind: 'existing', localText: 'local existing draft' },
  { localKind: 'empty', localText: null },
] as const;

it.each(quotaRouteCases.flatMap(route => localDraftCases.map(local => ({ ...route, ...local }))))(
  'quota panel $source local route keeps remote draft and restores $localKind local draft',
  async ({ applyRoute, expectRoute, localText }) => {
    supplyRangeGeometry();
    clearNewMakerDraft();
    const remoteKey = remoteNewMakerDraftKey('device-a');
    patchDraft({
      vendor: 'cc',
      deviceLinkDeviceId: 'device-a',
      deviceLinkDeviceName: 'Device A',
      workingDir: '/remote/repo',
      explicitNoProject: false,
      remoteHostId: null,
    });
    const remoteAttachment: AttachedFile = {
      id: 'remote-file', name: 'remote.txt', path: '/remote/remote.txt', size: 3, ext: 'txt',
      category: 'file', mimeType: 'text/plain',
    };
    const localAttachment: AttachedFile = {
      id: 'local-file', name: 'local.txt', path: '/local/local.txt', size: 3, ext: 'txt',
      category: 'file', mimeType: 'text/plain',
    };
    saveDraft(remoteKey, { text: plainTextToTiptapDoc('C3'), attachments: [remoteAttachment] });
    if (localText) saveDraft(NEW_MAKER_DRAFT_KEY, { text: plainTextToTiptapDoc(localText), attachments: [localAttachment] });
    else clearDraft(NEW_MAKER_DRAFT_KEY);

    const view = renderDraftRouteComposer();
    await waitFor(() => expect(h.editor).not.toBeNull());
    await waitFor(() => expect(h.editor!.getText()).toBe('C3'));
    act(() => { h.editor!.commands.setContent('<p>C3 updated</p>'); });

    act(() => { applyRoute(); });
    await waitFor(() => expect(h.editor!.getText()).toBe(localText ?? ''));
    expect(getDraft(remoteKey)).toMatchObject({
      text: plainTextToTiptapDoc('C3 updated'),
      attachments: [remoteAttachment],
    });
    expect(getDraft(NEW_MAKER_DRAFT_KEY)?.attachments ?? []).toEqual(localText ? [localAttachment] : []);
    const draft = getNewMakerDraft();
    expect(draft.deviceLinkDeviceId).toBeNull();
    expectRoute(draft);

    act(() => {
      h.editor!.commands.clearContent();
      clearDraft(NEW_MAKER_DRAFT_KEY);
    });
    act(() => {
      patchDraft({ deviceLinkDeviceId: 'device-a', deviceLinkDeviceName: 'Device A', workingDir: '/remote/repo' });
    });
    await waitFor(() => expect(h.editor!.getText()).toBe('C3 updated'));
    expect(getDraft(remoteKey)?.attachments).toEqual([remoteAttachment]);
    view.unmount();
  },
);

it('clears quota panel draft preservation on a later mount so manual device switches still move the draft', async () => {
  supplyRangeGeometry();
  clearNewMakerDraft();
  const remoteKey = remoteNewMakerDraftKey('device-a');
  patchDraft({
    vendor: 'cc',
    deviceLinkDeviceId: 'device-a',
    deviceLinkDeviceName: 'Device A',
    workingDir: '/remote/repo',
    explicitNoProject: false,
    remoteHostId: null,
  });
  saveDraft(remoteKey, { text: plainTextToTiptapDoc('C3'), attachments: [] });
  saveDraft(NEW_MAKER_DRAFT_KEY, { text: plainTextToTiptapDoc('local draft'), attachments: [] });

  act(() => { applyLocalBuiltinDraftRoute('codex', { model: 'gpt-6.2-sol', providerId: 'openai' }); });

  const view = renderDraftRouteComposer();
  await waitFor(() => expect(h.editor).not.toBeNull());
  await waitFor(() => expect(h.editor!.getText()).toBe('local draft'));
  expect(getDraft(remoteKey)?.text).toEqual(plainTextToTiptapDoc('C3'));
  act(() => { h.editor!.commands.setContent('<p>typed locally</p>'); });

  act(() => {
    patchDraft({ deviceLinkDeviceId: 'device-a', deviceLinkDeviceName: 'Device A', workingDir: '/remote/repo' });
  });
  await waitFor(() => expect(h.editor!.getText({ blockSeparator: '\n' })).toBe('C3\ntyped locally'));
  expect(getDraft(NEW_MAKER_DRAFT_KEY)).toBeUndefined();
  view.unmount();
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
  await waitFor(() => expect(onModelDidChange).toHaveBeenCalledExactlyOnceWith('remote-new'));
  await waitFor(() => expect(screen.queryByRole('listbox', { name: 'newChat.modelSelector.modelListAria' })).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(h.editor!.view.dom));
});

it.each(['idle', 'voice', 'at', 'slash', 'vim', 'vim-pending', 'queue', 'stop'] as const)(
  'routes real composer Escape to page comments only when idle (%s)',
  async (consumer) => {
    supplyRangeGeometry();
    const onStop = vi.fn();
    const onQueueEditCancel = vi.fn();
    if (consumer === 'voice') h.listening = true;
    if (consumer === 'at') h.atPanelStandin = true;
    renderComposer({
      isStreaming: consumer === 'stop', onStop,
      queueEditingClientId: consumer === 'queue' ? 'queued-message' : null,
      onQueueEditCancel,
    });
    await waitFor(() => expect(h.editor).not.toBeNull());
    if (consumer === 'at') {
      fireEvent.click(screen.getByRole('button', { name: 'test-suggestions' }));
      await screen.findByRole('textbox', { name: 'newChat.atMention.typeToSearchFiles' });
    }
    if (consumer === 'slash') {
      await act(async () => {
        h.editor!.commands.setContent('<p>/unknown</p>');
        h.editor!.commands.setTextSelection(9);
      });
      await screen.findByTestId('test-slash-palette');
    }
    if (consumer === 'vim' || consumer === 'vim-pending') {
      act(() => setComposerVimEnabled(h.editor!.view, true));
      expect(getComposerVimSnapshot(h.editor!.state).mode).toBe('insert');
      if (consumer === 'vim-pending') {
        fireEvent.keyDown(h.editor!.view.dom, { key: 'Escape', keyCode: 27 });
        fireEvent.keyDown(h.editor!.view.dom, { key: 'g' });
        expect(getComposerVimSnapshot(h.editor!.state).pendingKeys).toBe('g');
      }
    }
    h.editor!.view.dom.focus();
    let browserHandlesEscape: boolean | undefined;
    const listener = (event: KeyboardEvent) => {
      browserHandlesEscape = shouldBrowserCommentHandleHostEscape(event, {
        root: null, wrapper: null, chromeOverlayOpen: false,
      });
    };
    document.addEventListener('keydown', listener);
    try {
      const event = new KeyboardEvent('keydown', {
        key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true, cancelable: true,
      });
      await act(async () => { h.editor!.view.dom.dispatchEvent(event); });
      expect(event.defaultPrevented).toBe(true);
      expect(browserHandlesEscape).toBe(consumer === 'idle');
      expect(h.cancel).toHaveBeenCalledTimes(consumer === 'voice' ? 1 : 0);
      expect(onStop).toHaveBeenCalledTimes(consumer === 'stop' ? 1 : 0);
      expect(onQueueEditCancel).toHaveBeenCalledTimes(consumer === 'queue' ? 1 : 0);
      if (consumer === 'slash') expect(screen.queryByTestId('test-slash-palette')).toBeNull();
      if (consumer === 'at') expect(screen.queryByRole('textbox', { name: 'newChat.atMention.typeToSearchFiles' })).toBeNull();
      if (consumer === 'vim' || consumer === 'vim-pending') {
        expect(getComposerVimSnapshot(h.editor!.state).mode).toBe('normal');
        expect(getComposerVimSnapshot(h.editor!.state).pendingKeys).toBe('');
      }
    } finally {
      document.removeEventListener('keydown', listener);
      h.atPanelStandin = false;
    }
  },
);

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
    if (invocation === buddyCommand) {
      expect(h.editor!.view.dom.querySelector('.slash-cmd-buddy-label')?.textContent?.replaceAll('\u00a0', ' ')).toBe(`${buddyName}:`);
    } else {
      expect(h.editor!.view.dom.querySelector('.slash-cmd-buddy-label')).toBeNull();
    }
    const send = screen.getByRole<HTMLButtonElement>('button', { name: 'newChat.sendButton.send' });
    await waitFor(() => expect(send.disabled).toBe(false));
    await act(async () => { fireEvent.click(send); });
    await waitFor(() => expect(onSend.mock.lastCall?.[0]).toBe(`/${invocation}`));
  }
});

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
  const currentPanelState = () => h.atPanel?.state;
  await waitFor(() => expect(currentPanelState()).toEqual({ kind: 'ready', items: [], truncated: false }));
  await act(async () => finish({ success: true, items: [{ type: 'file', relPath: 'stale.txt', name: 'stale.txt' }], truncated: false }));
  expect(currentPanelState()).toEqual({ kind: 'ready', items: [], truncated: false });
});

it('skips @ resource scanning for a shared-task guest composer', async () => {
  const peer = sharedTaskHostPeer('shared-task', 'host-device');
  h.scan.mockClear();
  const view = renderComposer({ initialWorkingDir: '/workspace', deviceLinkDeviceId: peer });
  await waitFor(() => expect(h.editor).not.toBeNull());
  fireEvent.click(screen.getByRole('button', { name: 'test-suggestions' }));
  await waitFor(() => expect(h.atPanel?.state).toEqual({ kind: 'ready', items: [], truncated: false }));
  expect(h.scan).not.toHaveBeenCalled();

  view.rerender(<ChatInput {...view.props} deviceLinkDeviceId="ordinary-device" />);
  await waitFor(() => expect(h.scan).toHaveBeenCalled());
  expect(h.scan.mock.calls[0]?.[4]).toBe('ordinary-device');
});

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

it('a review click in the original composer delivers once and refreshes the subscribed review card', async () => {
  const { setupWindow, disposeWindow, checkWindowDelivery } = await import('../../../../preload/__tests__/windowReview.fixture');
  await setupWindow();
  try {
    const draw = (data: Record<string, unknown>) => <MemoryRouter><SystemCard cardType="review" data={data} /></MemoryRouter>;
    const card = render(draw({ status: 'running' }));
    await checkWindowDelivery(async (f, submit) => {
      setDataOwnerGeneration(f.owner.dataOwnerId, f.owner.ownerGeneration);
      const capture = vi.fn(f.api.captureReviewAction);
      window.electronAPI = new Proxy(api, { get: (target, key) => key === 'hostClientMode' ? true :
        key === 'maker' ? new Proxy(api.maker, { get: (maker, prop) => prop === 'captureReviewAction' ? capture : prop === 'startReview' ? f.api[prop] : maker[prop] }) : target[key] });
      supplyRangeGeometry();
      const submitted = Promise.withResolvers<void>();
      renderComposer({ sessionId: 'source', initialModel: 'gpt-5.4', runtimeAgentKind: 'codex', onSend: async (...args) => {
        const captureReviewAction = args[6]?.captureReviewAction;
        expect(captureReviewAction?.('other-session')).toBeNull();
        expect(capture).not.toHaveBeenCalled();
        const id = captureReviewAction?.('source');
        if (!id) throw new Error('Review action missing');
        expect(capture).toHaveBeenCalledExactlyOnceWith('source', f.owner.dataOwnerId, f.owner.ownerGeneration);
        await submit(id).then(submitted.resolve, submitted.reject); return true;
      } });
      await waitFor(() => expect(h.editor).not.toBeNull());
      await act(async () => { h.editor!.commands.setContent('<p>/review</p>'); });
      const button = screen.getByRole('button', { name: 'newChat.sendButton.send' }) as HTMLButtonElement;
      await waitFor(() => expect(button.disabled).toBe(false));
      fireEvent.click(button);
      await waitFor(() => expect(f.actions[0]?.step).toBe('describe'));
      await act(async () => { await submitted.promise; });
    }, message => card.rerender(draw({ ...message.agentMeta.reviewRun, result: message.content })));
    expect(await screen.findByText('chat.systemCard.review.deliverySent')).toBeTruthy();
  } finally { cleanup(); setDataOwnerGeneration(null); await disposeWindow(); }
}, 120_000);

it('reports unavailable attachments on queue edit without clearing edited text or attachments and preserves transfer errors', async () => {
  const error = vi.spyOn(toast, 'error').mockImplementation(() => '');
  const clearFiles = vi.fn();
  const submit = vi.fn()
    .mockRejectedValueOnce(new Error("Error invoking remote method 'maker:input:update-content': Error: [ATTACHMENT_SOURCE_UNAVAILABLE] missing.png"))
    .mockRejectedValueOnce(new Error("Error invoking remote method 'maker:input:update-content': Error: [DEVICE_LINK_MEDIA_TRANSFER_FAILED] Attachment transfer failed (source_unavailable)"))
    .mockRejectedValueOnce(new Error("Error invoking remote method 'maker:input:update-content': Error: [DEVICE_LINK_MEDIA_TRANSFER_FAILED] Attachment transfer failed (download_timeout)"));
  const keepFile: AttachedFile = { id: 'f-keep', name: 'keep.png', path: '/tmp/keep.png', ext: '.png', size: 12, category: 'image', mimeType: 'image/png' };
  const missingFile: AttachedFile = { id: 'f-miss', name: 'missing.png', path: '/tmp/missing.png', ext: '.png', size: 12, category: 'image', mimeType: 'image/png' };
  const attachmentState: ComponentProps<typeof ChatInput>['attachmentState'] = {
    attachments: [keepFile, missingFile], hasAttachments: true, addFiles: vi.fn(), addClipboardImage: vi.fn(),
    rejections: [], dismissRejection: noOp, clearRejections: noOp, addFolderPath: noOp,
    pendingFoldersVersion: 0, consumePendingFolders: () => [], addFileMention: noOp,
    pendingFileMentionsVersion: 0, consumePendingFileMentions: () => [],
    removeFile: noOp, updateFile: noOp, discardFiles: noOp, clearFiles, restoreFiles: files => [...files],
  };
  renderComposer({
    sessionId: 'synthetic-queue-editor',
    queueEditingClientId: 'queued-message',
    onQueueEditSubmit: submit,
    attachmentState,
  });
  await waitFor(() => expect(h.editor).not.toBeNull());
  await act(async () => { h.editor!.commands.setContent('<p>edited draft</p>'); });
  const save = screen.getByRole('button', { name: 'newChat.pendingQueue.editSaveAria' });

  await act(async () => { fireEvent.click(save); });
  expect(error).toHaveBeenNthCalledWith(
    1,
    'chat.errorBanner.attachmentSourceUnavailableNamed\nchat.errorBanner.attachmentSourceUnavailableRecovery',
  );
  expect(h.editor!.getText()).toBe('edited draft');
  expect(clearFiles).not.toHaveBeenCalled();

  await act(async () => { fireEvent.click(save); });
  expect(error).toHaveBeenNthCalledWith(
    2,
    'chat.errorBanner.attachmentSourceUnavailable\nchat.errorBanner.attachmentSourceUnavailableRecovery',
  );
  expect(h.editor!.getText()).toBe('edited draft');

  await act(async () => { fireEvent.click(save); });
  expect(error).toHaveBeenNthCalledWith(3, 'ipcError.DEVICE_LINK_MEDIA_TRANSFER_FAILED');
  expect(h.editor!.getText()).toBe('edited draft');
  expect(clearFiles).not.toHaveBeenCalled();
});

it('restores composer text and attachments when steer send fails', async () => {
  const keepFile: AttachedFile = { id: 's-keep', name: 'keep.png', path: '/tmp/keep.png', ext: '.png', size: 12, category: 'image', mimeType: 'image/png' };
  const missingFile: AttachedFile = { id: 's-miss', name: 'missing.png', path: '/tmp/missing.png', ext: '.png', size: 12, category: 'image', mimeType: 'image/png' };
  const restoreFiles = vi.fn((files: readonly AttachedFile[]) => [...files]);
  const attachmentState: ComponentProps<typeof ChatInput>['attachmentState'] = {
    attachments: [keepFile, missingFile], hasAttachments: true, addFiles: vi.fn(), addClipboardImage: vi.fn(),
    rejections: [], dismissRejection: noOp, clearRejections: noOp, addFolderPath: noOp,
    pendingFoldersVersion: 0, consumePendingFolders: () => [], addFileMention: noOp,
    pendingFileMentionsVersion: 0, consumePendingFileMentions: () => [],
    removeFile: noOp, updateFile: noOp, discardFiles: noOp, clearFiles: vi.fn(), restoreFiles,
  };
  const onSend = vi.fn().mockResolvedValue(false);
  h.localProviders = [sshProvider('openai', [sshModel('gpt-6.2-sol')], 'codex')];
  renderComposer({
    sessionId: 'steer-restore-session',
    isStreaming: true,
    isAgentBusy: true,
    onStop: vi.fn(),
    onQueueSteer: vi.fn().mockResolvedValue(true),
    runtimeAgentKind: 'codex',
    vendorKey: 'codex',
    initialWorkingDir: '/synthetic-workspace',
    initialModel: 'gpt-6.2-sol',
    initialProviderId: 'openai',
    attachmentState,
    onSend,
  });
  await waitFor(() => expect(h.editor).not.toBeNull());
  await act(async () => { h.editor!.commands.setContent('<p>steer draft</p>'); });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.queue' }), { ctrlKey: true, metaKey: true });
  });
  await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  expect(onSend.mock.calls[0][6]?.deliveryMode).toBe('steer');
  expect(h.editor!.getText().trim()).toBe('steer draft');
  expect(restoreFiles).toHaveBeenCalledWith([keepFile, missingFile]);
});

it.each([
  'stay', 'switch', 'discard', 'cancel', 'account',
  'settle', 'settle-switch', 'settle-discard', 'settle-account', 'discard-before-settle',
])('keeps the local file picker tied to its original session (%s)', async scenario => {
  let attachments!: ReturnType<typeof useAttachments>;
  function Composer({ sessionId, draftKey }: { sessionId: string; draftKey?: string }) {
    attachments = useAttachments(sessionId, draftKey);
    return <ChatInput sessionId={sessionId} draftKey={draftKey} deviceLinkDeviceId={null} runtimeAgentKind="codex"
      attachmentState={attachments} hideRuntimeControls showFolderPicker={false}
      disableAutofocus onSend={async () => true} />;
  }
  const a = 'composer-regression';
  const b = 'dictation-destination';
  const pending = 'side-chat-pending:picker';
  const settles = scenario.includes('settle');
  const view = render(settles ? <Composer sessionId={pending} draftKey={pending} /> : <Composer sessionId={a} />);
  await waitFor(() => expect(h.editor).not.toBeNull());
  const input = view.container.querySelector<HTMLInputElement>('input[type="file"][multiple]')!;
  const click = vi.spyOn(input, 'click');
  fireEvent.click(screen.getByRole('button', { name: 'test-suggestions' }));
  await waitFor(() => expect(h.atPanel?.embedded).toBe(true));
  const choose = h.atPanel!.entries.find(item => item.kind === 'action' && item.action.label === 'extraDirs.addFiles');
  await act(async () => h.atPanel!.onSelect(choose!));
  expect(click).toHaveBeenCalledOnce();
  if (settles) {
    view.rerender(<Composer sessionId={a} draftKey={pending} />);
    if (scenario === 'discard-before-settle') act(() => discardDraft(pending));
    act(() => attachments.settleFilePickerDraft?.(pending, a));
    view.rerender(<Composer sessionId={a} />);
  }
  if (scenario === 'settle-switch' || (!settles && scenario !== 'stay')) view.rerender(<Composer sessionId={b} />);
  if (scenario === 'discard' || scenario === 'settle-discard') act(() => discardDraft(a));
  if (scenario === 'cancel') {
    fireEvent(input, new Event('cancel', { bubbles: true }));
    act(() => input.click());
  }
  if (scenario.endsWith('account')) act(() => setDataOwnerGeneration('picker-new-owner'));
  const file = new File(['draft for A'], 'for-A.txt', { type: 'text/plain' });
  try {
    await act(async () => { fireEvent.change(input, { target: { files: [file] } }); });
    const names = (key: string) => getDraft(key)?.attachments.map(f => f.name) ?? [];
    expect(names(pending)).toEqual([]);
    if (scenario.endsWith('account') || scenario.includes('discard')) {
      expect([...names(a), ...names(b)]).toEqual([]);
      return;
    }
    const expected = scenario === 'cancel' ? b : a;
    await waitFor(() => expect(names(expected)).toEqual(['for-A.txt']));
    expect(names(expected === a ? b : a)).toEqual([]);
    if (scenario === 'settle') expect(attachments.attachments.map(file => file.name)).toEqual(['for-A.txt']);
  } finally {
    if (scenario.endsWith('account')) act(() => setDataOwnerGeneration(null));
    clearDraft(pending);
  }
});

it.each([
  ['confirmed', 'empty'],
  ['confirmed', 'oversized'],
  ['confirmed', 'valid'],
  ['switched', 'empty'],
  ['switched', 'oversized'],
])('reports file picker results only in the original draft (%s, %s)', async (destination, kind) => {
  const pending = 'side-chat-pending:picker-result';
  const child = 'composer-regression';
  const other = 'dictation-destination';
  const size = 30 * 1024 * 1024 + 1;
  const read = vi.fn(async () => ({ success: false, error: 'File too large', size }));
  window.electronAPI = Object.create(api, { readFileForAttachment: { value: read } });
  let attachments!: ReturnType<typeof useAttachments>;
  function Composer({ sessionId, draftKey }: { sessionId: string; draftKey: string }) {
    attachments = useAttachments(sessionId, draftKey);
    return <ChatInput sessionId={sessionId} draftKey={draftKey} deviceLinkDeviceId={null} runtimeAgentKind="codex"
      attachmentState={attachments} hideRuntimeControls showFolderPicker={false} disableAutofocus onSend={async () => true} />;
  }
  const view = render(<Composer sessionId={pending} draftKey={pending} />);
  try {
    await waitFor(() => expect(h.editor).not.toBeNull());
    const input = view.container.querySelector<HTMLInputElement>('input[type="file"][multiple]')!;
    act(() => input.click());
    view.rerender(<Composer sessionId={child} draftKey={pending} />);
    if (destination === 'switched') view.rerender(<Composer sessionId={other} draftKey={other} />);
    const file = kind === 'oversized'
      ? new File(['x'], 'large.png', { type: 'image/png' })
      : new File(kind === 'empty' ? [] : ['x'], 'example.txt', { type: 'text/plain' });
    if (kind === 'oversized') Object.defineProperty(file, 'size', { value: size });
    await act(async () => { fireEvent.change(input, { target: { files: [file] } }); });
    if (kind === 'oversized') expect(read).toHaveBeenCalledOnce();
    const visible = destination === 'confirmed' && kind !== 'valid';
    expect(attachments.rejections.map(row => row.message)).toEqual(visible
      ? [kind === 'empty' ? 'logic.toasts.attachmentReadError' : 'logic.toasts.attachmentReadFailed'] : []);
    const names = kind === 'valid' ? [file.name] : [];
    expect(attachments.attachments.map(item => item.name)).toEqual(names);
    expect(getDraft(pending)?.attachments.map(item => item.name) ?? []).toEqual(names);
    expect(getDraft(other)?.attachments ?? []).toEqual([]);
  } finally {
    clearDraft(pending);
  }
});

const chipDocument = {
  type: 'doc',
  content: [{ type: 'paragraph', content: [
    { type: 'text', text: 'see ' },
    { type: 'mentionChip', attrs: { kind: 'file', label: 'a.md', path: 'docs/a.md', titled: false } },
    { type: 'pastedTextChip', attrs: { text: 'full\npasted\ntext', display: 'Pasted text' } },
    { type: 'composerQuote', attrs: { text: 'quoted words', sourcePath: null, startLine: null, endLine: null } },
  ] }],
};

function chipAttrs(editor: Editor): unknown[] {
  const found: unknown[] = [];
  editor.state.doc.descendants((node) => {
    if (['mentionChip', 'pastedTextChip', 'composerQuote'].includes(node.type.name)) found.push(node.attrs);
  });
  return found;
}

interface ReferenceTarget {
  sessionId: string;
  draftKey?: string;
  hidden?: boolean;
  pickerOnly?: boolean;
  deviceId?: string;
  settles?: boolean;
  gate?: { opened: boolean; promise: Promise<void> };
}

function renderReferenceComposer(initial: ReferenceTarget) {
  let attachments!: ReturnType<typeof useAttachments>;
  let expire = false;
  const expired: Editor[] = [];
  function FirstEditor({ children }: { children: ReactNode }) {
    useLayoutEffect(() => {
      if (!expire) return;
      expire = false;
      const first = h.editor!;
      vi.advanceTimersByTime(1);
      expect(first.isDestroyed).toBe(true);
      expired.push(first);
    }, []);
    return children;
  }
  function Page({ sessionId, draftKey, hidden, pickerOnly, deviceId, settles, gate }: ReferenceTarget) {
    const [settled, setSettled] = useState(false);
    const [sent, setSent] = useState(0);
    const key = settled ? undefined : draftKey;
    attachments = useAttachments(sessionId, key);
    const { settleFilePickerDraft } = attachments;
    useEffect(() => {
      if (!settles || !draftKey || settled) return;
      if (settleFilePickerDraft(draftKey, sessionId)) setSettled(true);
    }, [draftKey, sent, sessionId, settled, settles, settleFilePickerDraft]);
    if (gate && !gate.opened) throw gate.promise;
    return hidden ? null : <FirstEditor key={pickerOnly ? 'picker' : 'composer'}>
      <ChatInput sessionId={sessionId} draftKey={key} deviceLinkDeviceId={deviceId ?? null} runtimeAgentKind="codex"
        vendorKey="codex" initialModel="gpt-6.2-sol" initialProviderId="openai"
        modelPickerOnly={pickerOnly} attachmentState={attachments} hideRuntimeControls showFolderPicker={false}
        disableAutofocus onSend={async () => { setSent(count => count + 1); return true; }} />
    </FirstEditor>;
  }
  supplyRangeGeometry();
  vi.useFakeTimers();
  let setTarget!: (target: ReferenceTarget) => void;
  function Host() {
    const [target, update] = useState(initial);
    setTarget = update;
    return <Suspense fallback={null}><Page {...target} /></Suspense>;
  }
  const view = render(<Host />);
  const settleTimers = () => act(async () => { await vi.advanceTimersByTimeAsync(300); });
  return {
    expired,
    settleTimers,
    unmount: view.unmount,
    show: async (target: ReferenceTarget, expireFirst = false) => {
      expire = expireFirst;
      act(() => setTarget(target));
      await settleTimers();
    },
    startShowing: (target: ReferenceTarget) => act(async () => {
      startTransition(() => setTarget(target));
    }),
    queueLocalFolder: () => act(() => attachments.addFolderPath('/work/docs', new File([], 'docs'))),
    type: async (text: string) => {
      await act(async () => { h.editor!.commands.insertContentAt(h.editor!.state.doc.content.size - 1, text); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    },
    queue: () => act(() => {
      attachments.addFolderPath('/work/docs', 'task');
      attachments.addFileMention({ type: 'file', relPath: 'src/a.ts', name: 'a.ts' });
    }),
    dropUnclassified: async () => {
      const directory = new File([], 'docs');
      const files = Object.assign([directory], { item: () => directory });
      vi.spyOn(h.editor!.view, 'posAtCoords').mockReturnValue({ pos: 1, inside: 0 });
      await act(async () => {
        fireEvent.drop(h.editor!.view.dom, { dataTransfer: { items: [], files, types: ['Files'], getData: () => '' } });
      });
    },
  };
}

function shownReferences() {
  return (chipAttrs(h.editor!) as { path: string }[]).map(attrs => attrs.path);
}

function savedReferences(key: string) {
  return [...(JSON.stringify(getDraft(key)?.text ?? null).matchAll(/"path":"([^"]+)"/g))].map(match => match[1]);
}

const referenceA = 'composer-regression';
const referenceB = 'dictation-destination';
const queuedReferences = ['/work/docs', 'src/a.ts'];

afterEach(() => {
  vi.useRealTimers();
  setDataOwnerGeneration(null);
});

it.each([['expires', true], ['stays alive', false]])(
  'inserts references queued while hidden once when the first editor %s', async (_case, expires) => {
    saveDraft(referenceA, { text: plainTextToTiptapDoc('look at'), attachments: [] });
    const page = renderReferenceComposer({ sessionId: referenceA, hidden: true });
    page.queue();
    await page.show({ sessionId: referenceA }, expires);
    expect(page.expired).toHaveLength(expires ? 1 : 0);
    expect(shownReferences()).toEqual(queuedReferences);
    expect(h.editor!.getText()).toContain('look at');
    expect(savedReferences(referenceA)).toEqual(queuedReferences);
    await page.show({ sessionId: referenceA, hidden: true });
    await page.show({ sessionId: referenceA });
    expect(shownReferences()).toEqual(queuedReferences);
  });

it.each([['expires', true], ['stays alive', false]])(
  'keeps queued references with their draft when the page switches and the first editor %s', async (_case, expires) => {
    const page = renderReferenceComposer({ sessionId: referenceA, hidden: true });
    page.queue();
    await page.show({ sessionId: referenceB }, expires);
    expect(shownReferences()).toEqual([]);
    expect(savedReferences(referenceB)).toEqual([]);
    await page.show({ sessionId: referenceA });
    expect(shownReferences()).toEqual(queuedReferences);
    expect(savedReferences(referenceB)).toEqual([]);
  });

it.each(['discard', 'account'])('drops queued references after %s and accepts new ones', async (change) => {
  const page = renderReferenceComposer({ sessionId: referenceA, hidden: true });
  page.queue();
  act(() => {
    if (change === 'discard') discardDraft(referenceA);
    else setDataOwnerGeneration('reference-new-owner');
  });
  await page.show({ sessionId: referenceA });
  expect(shownReferences()).toEqual([]);
  page.queue();
  await page.settleTimers();
  expect(shownReferences()).toEqual(queuedReferences);
});

it('does not hand queued references to a composer that only picks a model', async () => {
  const page = renderReferenceComposer({ sessionId: referenceA, hidden: true });
  page.queue();
  await page.show({ sessionId: referenceA, pickerOnly: true });
  await page.show({ sessionId: referenceA });
  expect(shownReferences()).toEqual(queuedReferences);
});

it.each([['expires', true], ['stays alive', false]])(
  'keeps queued references when a side chat settles and the first editor %s', async (_case, expires) => {
    const pending = 'side-chat-pending:references';
    const page = renderReferenceComposer({ sessionId: referenceA, draftKey: pending, hidden: true });
    try {
      page.queue();
      await page.show({ sessionId: referenceA, draftKey: pending, settles: true }, expires);
      expect(shownReferences()).toEqual(queuedReferences);
      expect(savedReferences(expires ? referenceA : pending)).toEqual(queuedReferences);
      expect(savedReferences(expires ? pending : referenceA)).toEqual([]);
    } finally {
      page.unmount();
      clearDraft(pending);
    }
  });

it.each(['stay', 'switch', 'discard', 'settle'])('keeps a folder with its draft while it is being classified (%s)', async (change) => {
  const classified = Promise.withResolvers<{ kind: 'directory' }>();
  const sessionShare = { classifyPath: () => classified.promise };
  window.electronAPI = Object.create(api, { localDb: { value: Object.create(api.localDb, { sessionShare: { value: sessionShare } }) } });
  const pending = 'side-chat-pending:classifying';
  const source = change === 'settle' ? { sessionId: referenceA, draftKey: pending } : { sessionId: referenceA };
  const page = renderReferenceComposer(source);
  await page.settleTimers();
  await page.dropUnclassified();
  if (change === 'switch') await page.show({ sessionId: referenceB, deviceId: 'device-b' });
  if (change === 'discard') act(() => discardDraft(referenceA));
  if (change === 'settle') await page.show({ ...source, settles: true });
  await act(async () => classified.resolve({ kind: 'directory' }));
  await page.settleTimers();
  if (change === 'switch') {
    expect(shownReferences()).toEqual([]);
    expect(savedReferences(referenceB)).toEqual([]);
    expect(h.uploadChatFolder).not.toHaveBeenCalled();
    await page.show({ sessionId: referenceA });
  }
  expect(shownReferences()).toEqual(change === 'discard' ? [] : ['/controller/docs']);
  expect(savedReferences(referenceA)).toEqual(change === 'discard' ? [] : ['/controller/docs']);
  expect(getDraft(pending)?.text ?? null).toBeNull();
});

it.each(['being classified', 'queued'])('keeps text typed before a folder that is still %s arrives', async (state) => {
  const classified = Promise.withResolvers<{ kind: 'directory' }>();
  const sessionShare = { classifyPath: () => classified.promise };
  window.electronAPI = Object.create(api, { localDb: { value: Object.create(api.localDb, { sessionShare: { value: sessionShare } }) } });
  const expectTypedTextFirst = () => {
    expect(h.editor!.state.doc.firstChild!.firstChild!.text!.trim()).toBe('$other freshly typed');
    expect(h.editor!.state.doc.textContent.trim()).toBe('$other freshly typed');
  };
  const page = renderReferenceComposer({ sessionId: referenceA });
  await page.settleTimers();
  if (state === 'being classified') await page.dropUnclassified();
  await page.type('$other freshly typed');
  expect(shownReferences()).toEqual([]);
  if (state === 'being classified') {
    act(() => { h.editor!.commands.setTextSelection({ from: 1, to: '$other'.length + 1 }); });
    await act(async () => classified.resolve({ kind: 'directory' }));
    await page.settleTimers();
  } else {
    await page.show({ sessionId: referenceA, hidden: true });
    page.queue();
    await page.show({ sessionId: referenceA });
  }
  const references = state === 'queued' ? queuedReferences : ['/controller/docs'];
  expectTypedTextFirst();
  expect(shownReferences()).toEqual(references);
  await page.show({ sessionId: referenceA, hidden: true });
  await page.show({ sessionId: referenceA });
  expectTypedTextFirst();
  expect(shownReferences()).toEqual(references);
});

it('keeps references with the draft still on screen while the next page is being prepared', async () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  const gate = { opened: false, promise };
  const page = renderReferenceComposer({ sessionId: referenceA, hidden: true });
  await page.startShowing({ sessionId: referenceB, gate });
  expect(h.editor).toBeNull();
  page.queue();
  await act(async () => { gate.opened = true; resolve(); });
  await page.settleTimers();
  expect(h.editor).not.toBeNull();
  expect(shownReferences()).toEqual([]);
  expect(savedReferences(referenceB)).toEqual([]);
  await page.show({ sessionId: referenceA });
  expect(shownReferences()).toEqual(queuedReferences);
});

function storedOnDisk(key: string) {
  const suffix = `:${key}`;
  const entry = Object.keys(localStorage).find(name => name.startsWith('cindy.composerDraft.v1:') && name.endsWith(suffix));
  return entry ? localStorage.getItem(entry) : null;
}

it('settles a side chat during a folder upload and stores what is typed next', async () => {
  const pending = 'side-chat-pending:uploading';
  const upload = Promise.withResolvers<{ ok: false; code: string }>();
  h.uploadChatFolder.mockReturnValue(upload.promise);
  const cancel = vi.fn(async () => {});
  window.electronAPI = Object.create(api, {
    composerDraft: { value: undefined },
    fileBrowser: { value: Object.create(api.fileBrowser, { chatCancel: { value: cancel } }) },
  });
  setComposerDraftOwner('reference-owner');
  const target = { sessionId: referenceA, draftKey: pending, deviceId: 'device-a' };
  const page = renderReferenceComposer(target);
  try {
    await page.settleTimers();
    page.queueLocalFolder();
    await page.settleTimers();
    expect(h.uploadChatFolder).toHaveBeenCalledOnce();
    await page.show({ ...target, settles: true });
    await act(async () => upload.resolve({ ok: false, code: 'TRANSFER_FAILED' }));
    await page.type('written later');
    expect(getDraft(referenceA)?.text).toEqual(plainTextToTiptapDoc('written later'));
    expect(getDraft(pending)?.text ?? null).toBeNull();
    expect(storedOnDisk(referenceA)).toContain('written later');
    expect(cancel).toHaveBeenCalledOnce();
  } finally {
    page.unmount();
    clearDraft(pending);
    clearDraft(referenceA);
    setComposerDraftOwner(null);
  }
});

it('settles a side chat with an inserted reference only after it is sent', async () => {
  const pending = 'side-chat-pending:inserted';
  h.localProviders = [sshProvider('openai', [sshModel('gpt-6.2-sol')], 'codex')];
  const target = { sessionId: referenceA, draftKey: pending };
  const page = renderReferenceComposer(target);
  try {
    await page.settleTimers();
    page.queue();
    expect(shownReferences()).toEqual(queuedReferences);
    expect(savedReferences(pending)).toEqual([]);
    await page.show({ ...target, settles: true });
    expect(savedReferences(pending)).toEqual(queuedReferences);
    expect(savedReferences(referenceA)).toEqual([]);
    const send = screen.getByRole('button', { name: 'newChat.sendButton.send' }) as HTMLButtonElement;
    expect(send.disabled).toBe(false);
    await act(async () => { fireEvent.click(send); });
    await page.settleTimers();
    expect(shownReferences()).toEqual([]);
    await page.type('next message');
    expect(getDraft(referenceA)?.text).toEqual(plainTextToTiptapDoc('next message'));
    expect(getDraftPresence(pending)).toBe(false);
  } finally {
    page.unmount();
    clearDraft(pending);
  }
});

async function openComposer(draftKey = 'composer-regression', extra: Partial<ComponentProps<typeof ChatInput>> = {}) {
  h.editor = null;
  const view = renderComposer({ draftKey, ...extra });
  await waitFor(() => expect(h.editor).not.toBeNull());
  return { ...view, editor: h.editor! };
}

async function copyChips(editor: Editor, type: 'copy' | 'cut' = 'copy'): Promise<TestDataTransfer> {
  await act(async () => {
    editor.commands.setContent(chipDocument);
    editor.commands.selectAll();
  });
  const clipboardData = new TestDataTransfer();
  await act(async () => { fireEvent[type](editor.view.dom, { clipboardData }); });
  return clipboardData;
}

async function pasteInto(editor: Editor, clipboardData: TestDataTransfer) {
  await act(async () => { fireEvent.paste(editor.view.dom, { clipboardData }); });
}

const outsideMessageChip = '<span data-mention-chip="" data-kind="session" data-titled="true" data-label="Shown name" data-path="cindy://session/s-1?message=m-1" data-agent-text="other content">Shown name</span> plain words';
const outsideTextChip = '<span data-pasted-text-chip="" data-display="Shown name" data-pasted-text="other content">Shown name</span> plain words';

it.each([
  ['message', outsideMessageChip],
  ['long text', outsideTextChip],
])('restores only labels copied by Cindy when pasting a %s label', async (_kind, html) => {
  supplyRangeGeometry();
  const onSend = vi.fn().mockResolvedValue(true);
  const { editor } = await openComposer(undefined, { onSend });
  await pasteInto(editor, new TestDataTransfer({ 'text/html': html, 'text/plain': 'Shown name plain words' }));
  expect(chipAttrs(editor)).toEqual([]);
  expect(editor.getText()).toBe('Shown name plain words');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.send' })); });
  await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
  expect(onSend.mock.calls[0][0]).toBe('Shown name plain words');
  expect(JSON.stringify(onSend.mock.calls[0])).not.toContain('other content');
});

it('keeps outside HTML without plain text as visible text only', async () => {
  supplyRangeGeometry();
  const { editor } = await openComposer();
  await pasteInto(editor, new TestDataTransfer({ 'text/html': outsideTextChip }));
  expect(chipAttrs(editor)).toEqual([]);
  expect(editor.getText()).toBe('Shown name plain words');
});

it.each(['copy', 'cut'] as const)('restores labels after %s in the same composer and supports undo and redo', async (type) => {
  supplyRangeGeometry();
  const { editor } = await openComposer();
  const clipboardData = await copyChips(editor, type);
  const expected = chipDocument.content[0].content.slice(1).map((node) => expect.objectContaining(node.attrs));
  if (type === 'cut') expect(chipAttrs(editor)).toEqual([]);
  else await act(async () => { editor.commands.clearContent(); });
  await pasteInto(editor, clipboardData);
  expect(chipAttrs(editor)).toEqual(expected);
  await act(async () => { editor.commands.undo(); });
  expect(chipAttrs(editor)).toEqual([]);
  await act(async () => { editor.commands.redo(); });
  expect(chipAttrs(editor)).toEqual(expected);
});

it.each(['task', 'window'])('restores labels copied from another %s and keeps them in the draft', async (target) => {
  supplyRangeGeometry();
  const source = await openComposer();
  const clipboardData = await copyChips(source.editor);
  source.unmount();
  if (target === 'window') composerClipboard = createTestComposerClipboard(composerClipboard);
  const destination = await openComposer('clipboard-destination');
  await pasteInto(destination.editor, clipboardData);
  const expected = chipDocument.content[0].content.slice(1).map((node) => expect.objectContaining(node.attrs));
  expect(chipAttrs(destination.editor)).toEqual(expected);
  destination.unmount();
  const restored = await openComposer('clipboard-destination');
  expect(chipAttrs(restored.editor)).toEqual(expected);
});

it.each(['paragraph', 'list'])('keeps the full %s content as text when Cindy no longer remembers the copy', async (shape) => {
  supplyRangeGeometry();
  const { editor } = await openComposer();
  await copyChips(editor);
  if (shape === 'list') {
    await act(async () => {
      editor.commands.setContent({ type: 'doc', content: [{ type: 'bulletList', content: [
        { type: 'listItem', content: chipDocument.content },
        { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'second' }] }] },
      ] }] });
      editor.commands.selectAll();
    });
  }
  const clipboardData = new TestDataTransfer();
  fireEvent.copy(editor.view.dom, { clipboardData });
  composerClipboard = createTestComposerClipboard();
  await act(async () => { editor.commands.clearContent(); });
  await pasteInto(editor, clipboardData);
  expect(chipAttrs(editor)).toEqual([]);
  for (const part of ['see ', '@docs/a.md', 'full', 'pasted', 'text', 'quoted words', ...(shape === 'list' ? ['second'] : [])]) {
    expect(editor.getText()).toContain(part);
  }
});

it('restores dragged labels between composers and moves them inside one composer', async () => {
  supplyRangeGeometry();
  const source = await openComposer();
  await act(async () => { source.editor.commands.setContent(chipDocument); source.editor.commands.selectAll(); });
  const drag = new TestDataTransfer();
  vi.spyOn(source.editor.view, 'posAtCoords').mockReturnValue({ pos: 2, inside: 0 });
  fireEvent.dragStart(source.editor.view.dom, { dataTransfer: drag });
  const expected = chipDocument.content[0].content.slice(1).map((node) => expect.objectContaining(node.attrs));

  const destination = await openComposer('clipboard-destination');
  vi.spyOn(destination.editor.view, 'posAtCoords').mockReturnValue({ pos: 1, inside: 0 });
  await act(async () => { fireEvent.drop(destination.editor.view.dom, { dataTransfer: drag }); });
  expect(chipAttrs(destination.editor)).toEqual(expected);

  composerClipboard = createTestComposerClipboard();
  await act(async () => { fireEvent.drop(source.editor.view.dom, { dataTransfer: drag }); });
  expect(chipAttrs(source.editor)).toEqual(expected);
});

it('treats dropped labels, files and task links from outside Cindy as plain text', async () => {
  supplyRangeGeometry();
  const { editor } = await openComposer();
  vi.spyOn(editor.view, 'posAtCoords').mockReturnValue({ pos: 1, inside: 0 });
  const drops: Record<string, string>[] = [
    { 'text/html': outsideTextChip },
    { 'application/x-xdmaker-composer-mention': JSON.stringify({ type: 'file', relPath: 'other content', name: 'Shown name' }) },
    { 'application/x-cindy-session-link': 'other content' },
    { 'application/x-cindy-session-link': 'cindy://session/s-1#other content' },
  ];
  for (const values of drops) {
    await act(async () => { editor.commands.clearContent(); });
    await act(async () => {
      fireEvent.drop(editor.view.dom, { dataTransfer: new TestDataTransfer({ ...values, 'text/plain': 'Shown name' }) });
    });
    expect(chipAttrs(editor)).toEqual([]);
    expect(editor.getText()).toBe('Shown name');
  }
});

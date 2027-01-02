// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { StrictMode, type ComponentProps, type ReactNode } from 'react';
import type { Editor } from '@tiptap/react';
import type { ProviderView } from '@cindy/model-providers';
import { sshModel, sshProvider } from '@/features/cc-agent/__tests__/sshModelFixtures';
import { ChatInput } from '../ChatInput';
import { clearDraft, getDraft, hasComposerVoiceDictation, markComposerVoiceDictation, plainTextToTiptapDoc, saveDraft, tiptapDocHasContent } from '@/lib/composerDraftStore';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { ReviewTabBody } from '@/features/right-sidebar/plugins/review/ReviewTabBody';
import type { ReviewState } from '@/features/right-sidebar/plugins/review';
import { NEW_MAKER_DRAFT_KEY } from '@/features/cc-agent/newMakerDraftKeys';
import { leadingSlashInvocation } from '@/lib/slashCommands';
import { mapEditorTextRange, type EditorTextRange } from '@/voice-input/editorRangeMapping';
import { useAttachments } from '@/hooks/useAttachments';
import type { ModelSelector } from '../ModelSelector';
import type { ExtraDirsButton } from '../ExtraDirsButton';
import type { PermissionSelector } from '../PermissionSelector';
import type { SlashCommandPalette } from '../SlashCommandPalette';
import type { UseVoiceInputResult } from '@/voice-input/useVoiceInput';

const h = vi.hoisted(() => ({
  t: (key: string) => key,
  realConfirm: false,
  confirm: vi.fn(),
  gitReview: undefined as Partial<Window['electronAPI']['gitReview']> | undefined,
  editor: null as Editor | null,
  localProviders: [] as ProviderView[],
  stageChatAttachment: vi.fn(),
  cleanupStagedChatAttachments: vi.fn(),
  peekFileHeader: vi.fn(),
  cacheImageFromPath: vi.fn(),
  readFileForAttachment: vi.fn(),
  cleanupCachedImages: vi.fn(),
  listAgentSkills: vi.fn(),
}));

vi.mock('@/features/bots/botStore', async (original) => ({
  ...(await original<typeof import('@/features/bots/botStore')>()),
  useBotProfiles: () => [],
}));
vi.mock('@/features/bots/companionCloudStore', async (original) => ({
  ...(await original<typeof import('@/features/bots/companionCloudStore')>()),
  useCompanionCloud: () => ({ enabled: false, selfDeviceId: 'local', humanActorId: null, actors: [], demotedBotIds: [] }),
}));
vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: h.t }),
}));
vi.mock('react-router-dom', async (original) => ({
  ...(await original<typeof import('react-router-dom')>()),
  useNavigate: () => vi.fn(),
}));
vi.mock('@/components/ui/confirm-dialog-provider', async (original) => {
  const real = await original<typeof import('@/components/ui/confirm-dialog-provider')>();
  return { ...real, useConfirmDialog: () => h.realConfirm ? real.useConfirmDialog() : { confirm: h.confirm } };
});
vi.mock('@/components/sidebar/SortableList', () => ({
  SortableList: ({ items, renderItem }: { items: readonly unknown[]; renderItem: (item: unknown, index: number) => ReactNode }) => (
    <div>{items.map((item, index) => <div key={index}>{renderItem(item, index)}</div>)}</div>
  ),
}));
vi.mock('../ModelSelector', async (original) => {
  const real = await original<typeof import('../ModelSelector')>();
  return {
    ...real,
    ModelSelector: (props: ComponentProps<typeof ModelSelector>) => (
      <span data-testid="model-selector">{props.modelId}</span>
    ),
  };
});
vi.mock('@/hooks/useSshCodexProviders', () => ({
  useSshCodexProviders: () => ({ providers: [], status: 'ready', refresh: () => {} }),
}));
vi.mock('../ExtraDirsButton', () => ({
  ExtraDirsButton: ({ disabled }: ComponentProps<typeof ExtraDirsButton>) => <button aria-label="extra-dirs" disabled={disabled} />,
}));
vi.mock('../PermissionSelector', () => ({
  PermissionSelector: ({ disabled }: ComponentProps<typeof PermissionSelector>) => <button data-testid="permission-selector" disabled={disabled} />,
}));
vi.mock('../NewGoalDialog', () => ({ NewGoalDialog: () => null }));
vi.mock('../FolderPickerPopover', () => ({ FolderPickerPopover: () => null, addRecentFolder: vi.fn() }));
vi.mock('../AtMentionPanel', () => ({ AtMentionPanel: () => null }));
vi.mock('@/lib/atResourceService', async (original) => ({
  ...(await original<typeof import('@/lib/atResourceService')>()),
  scanAtResources: vi.fn().mockResolvedValue({ success: true, items: [], truncated: false }),
}));
vi.mock('../SlashCommandPalette', () => ({
  SlashCommandPalette: (props: ComponentProps<typeof SlashCommandPalette>) => (
    <div data-testid="test-slash-palette" data-query={props.query} />
  ),
}));
vi.mock('@/voice-input/VoiceInputPointerHintLayer', () => ({
  VoiceInputPointerHintLayer: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('@/voice-input/VoiceInputStatusNotice', () => ({ VoiceInputStatusNotice: () => null }));
vi.mock('@/voice-input/useVoiceInput', () => ({
  useVoiceInput: (editor: Editor | null): UseVoiceInputResult => {
    h.editor = editor;
    return {
      state: 'idle',
      prepare: vi.fn(),
      stop: vi.fn().mockResolvedValue(undefined),
      cancel: vi.fn().mockResolvedValue(undefined),
      getState: () => 'idle',
      getLastSubmittedText: () => '',
      getLastRefinement: () => null,
      isListening: false,
      isBusy: false,
      draftText: '',
      draftSource: null,
      draftRange: null,
      start: () => false,
    } as unknown as UseVoiceInputResult;
  },
}));
vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({ providers: h.localProviders, providerOrder: [], loading: false }),
}));
vi.mock('@/hooks/useDeviceProviders', () => ({
  useDeviceProviders: () => ({ providers: [], loading: false, unsupported: false }),
}));
vi.mock('@/hooks/useConnectedSource', () => ({
  useConnectedSource: () => ({ hasConnectedSource: true, loading: false }),
}));
vi.mock('@/hooks/useAvailableAgents', () => ({
  useAvailableAgents: () => ({ agents: [], loading: false }),
}));
vi.mock('@/hooks/useAgentCapabilities', async (original) => ({
  ...(await original<typeof import('@/hooks/useAgentCapabilities')>()),
  useAgentCapabilities: () => ({ capabilities: null, loading: false }),
}));

const noOp = () => {};
const api = new Proxy(
  {},
  {
    get: (_obj, key) => {
      if (key === 'peekPendingInstall') return async () => null;
      if (key === 'stageChatAttachment') return h.stageChatAttachment;
      if (key === 'cleanupStagedChatAttachments') return h.cleanupStagedChatAttachments;
      if (key === 'peekFileHeader') return h.peekFileHeader;
      if (key === 'cacheImageFromPath') return h.cacheImageFromPath;
      if (key === 'readFileForAttachment') return h.readFileForAttachment;
      if (key === 'cleanupCachedImages') return h.cleanupCachedImages;
      if (key === 'getFilePath') return (f: File & { path?: string }) => f.path ?? '';
      if (key === 'listAgentSkills') return h.listAgentSkills;
      if (key === 'listDesktopCommands') return async () => ({ success: true, commands: [] });
      if (key === 'listAgentCommands') return async () => ({ success: true, commands: [] });
      if (key === 'listSync') return () => ({ ghosts: [] });
      if (key === 'getDataSnapshot') return () => { throw new Error('test bridge unavailable'); };
      if (key === 'setGlobalShortcut') return () => Promise.resolve({ ok: true });
      if (key === 'getMicrophonePermissionCached') return () => ({ ok: true, status: 'granted' });
      if (key === 'platform') return 'darwin';
      if (key === 'modelAccess') return undefined;
      if (key === 'gitReview') return h.gitReview;
      if (key === 'then') return undefined;
      if (String(key).startsWith('on')) return () => noOp;
      return new Proxy(() => Promise.resolve(undefined), { get: (_fn, nested) => (api as Record<PropertyKey, unknown>)[nested] });
    },
  },
);

function supplyRangeGeometry() {
  const createRange = document.createRange.bind(document);
  vi.spyOn(document, 'createRange').mockImplementation(() => {
    const range = createRange();
    const rect = new DOMRect();
    range.getClientRects = () => Object.assign([rect], { item: (index: number) => (index === 0 ? rect : null) });
    range.getBoundingClientRect = () => rect;
    return range;
  });
}

function makeLocalFile(name: string, filePath: string, type = 'application/octet-stream'): File {
  const file = new File(['sample-bytes'], name, { type });
  Object.defineProperty(file, 'path', { value: filePath });
  return file;
}

function TestComposer({
  sessionId,
  onSend,
  onAttachmentState,
}: {
  sessionId: string;
  onSend: ComponentProps<typeof ChatInput>['onSend'];
  onAttachmentState?: (state: ReturnType<typeof useAttachments>) => void;
}) {
  const attachmentState = useAttachments(sessionId);
  onAttachmentState?.(attachmentState);
  return (
    <ChatInput
      sessionId={sessionId}
      deviceLinkDeviceId={null}
      runtimeAgentKind="codex"
      vendorKey="codex"
      initialWorkingDir="/synthetic-workspace"
      initialModel="gpt-6.2-sol"
      initialProviderId="openai"
      attachmentState={attachmentState}
      hideRuntimeControls
      showFolderPicker={false}
      disableAutofocus
      onSend={onSend}
    />
  );
}

beforeEach(() => {
  h.editor = null;
  h.realConfirm = false;
  h.gitReview = undefined;
  h.localProviders = [sshProvider('openai', [sshModel('gpt-6.2-sol')], 'codex')];
  h.stageChatAttachment.mockReset();
  h.cleanupStagedChatAttachments.mockReset().mockResolvedValue(undefined);
  h.peekFileHeader.mockReset();
  h.cacheImageFromPath.mockReset();
  h.readFileForAttachment.mockReset();
  h.cleanupCachedImages.mockReset().mockResolvedValue(undefined);
  h.listAgentSkills.mockReset().mockResolvedValue({ success: true, skills: [] });
  window.electronAPI = api as unknown as typeof window.electronAPI;
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  supplyRangeGeometry();
});

afterEach(() => {
  cleanup();
  clearDraft('task-non-img-stage');
  clearDraft('task-non-img-peek');
  clearDraft(reviewSession);
  clearDraft(otherReviewSession);
  clearDraft(NEW_MAKER_DRAFT_KEY);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('blocks sending while a staged non-image file is preparing and allows cancelling or finishing', async () => {
  let resolveStage!: (value: { success: true; path: string }) => void;
  h.stageChatAttachment.mockReturnValue(
    new Promise<{ success: true; path: string }>((resolve) => { resolveStage = resolve; }),
  );
  const onSend = vi.fn().mockResolvedValue(true);
  let state!: ReturnType<typeof useAttachments>;

  render(<TestComposer sessionId="task-non-img-stage" onSend={onSend} onAttachmentState={(s) => { state = s; }} />);
  await waitFor(() => expect(h.editor).not.toBeNull());
  await act(async () => { h.editor!.commands.setContent('<p>Please check this script</p>'); });

  let addPromise!: Promise<void>;
  await act(async () => {
    addPromise = state.addFiles([makeLocalFile('deploy.sh', '/tmp/deploy.sh', 'application/x-sh')]);
  });
  await waitFor(() => expect(h.stageChatAttachment).toHaveBeenCalledOnce());

  const sendButton = screen.getByRole('button', { name: 'newChat.sendButton.send' }) as HTMLButtonElement;
  expect(sendButton.disabled).toBe(true);
  fireEvent.click(sendButton);
  expect(onSend).not.toHaveBeenCalled();

  const cancelButton = screen.getByRole('button', { name: 'Remove deploy.sh' });
  fireEvent.click(cancelButton);
  await waitFor(() => expect(sendButton.disabled).toBe(false));
  expect(h.editor!.getText()).toContain('Please check this script');

  await act(async () => {
    resolveStage({ success: true, path: '/tmp/staged-deploy.bin' });
    await addPromise;
  });
  expect(state.attachments).toHaveLength(0);
  expect(h.cleanupStagedChatAttachments).toHaveBeenCalledWith(['/tmp/staged-deploy.bin']);
});

it('blocks sending while an unknown-extension document is peeking headers, then re-enables on completion or failure', async () => {
  let resolvePeek!: (value: { success: boolean; actualBytes?: number; data?: string }) => void;
  h.peekFileHeader
    .mockReturnValueOnce(new Promise((resolve) => { resolvePeek = resolve; }))
    .mockResolvedValueOnce({ success: false });
  const onSend = vi.fn().mockResolvedValue(true);
  let state!: ReturnType<typeof useAttachments>;

  render(<TestComposer sessionId="task-non-img-peek" onSend={onSend} onAttachmentState={(s) => { state = s; }} />);
  await waitFor(() => expect(h.editor).not.toBeNull());
  await act(async () => { h.editor!.commands.setContent('<p>Review this attachment</p>'); });

  let addPromise!: Promise<void>;
  await act(async () => {
    addPromise = state.addFiles([makeLocalFile('quarterly-report', '/tmp/quarterly-report', '')]);
  });
  await waitFor(() => expect(h.peekFileHeader).toHaveBeenCalledTimes(1));

  const sendButton = screen.getByRole('button', { name: 'newChat.sendButton.send' }) as HTMLButtonElement;
  expect(sendButton.disabled).toBe(true);
  fireEvent.click(sendButton);
  expect(onSend).not.toHaveBeenCalled();

  await act(async () => {
    resolvePeek({ success: true, actualBytes: 19, data: btoa('plain notes content') });
    await addPromise;
  });
  await waitFor(() => expect(sendButton.disabled).toBe(false));
  expect(state.attachments).toHaveLength(1);
  expect(state.attachments[0]?.name).toBe('quarterly-report');
  expect(state.attachments[0]?.category).toBe('text');

  let failPromise!: Promise<void>;
  await act(async () => {
    failPromise = state.addFiles([makeLocalFile('broken-doc', '/tmp/broken-doc', '')]);
    await failPromise;
  });
  await waitFor(() => expect(sendButton.disabled).toBe(false));
  expect(h.editor!.getText()).toContain('Review this attachment');
});

it('cancelling a peeking unknown-extension file immediately re-enables send and drops it cleanly', async () => {
  let resolvePeek!: (value: { success: boolean; actualBytes?: number; data?: string }) => void;
  h.peekFileHeader.mockReturnValueOnce(new Promise((resolve) => { resolvePeek = resolve; }));
  const onSend = vi.fn().mockResolvedValue(true);
  let state!: ReturnType<typeof useAttachments>;

  render(<TestComposer sessionId="task-non-img-peek" onSend={onSend} onAttachmentState={(s) => { state = s; }} />);
  await waitFor(() => expect(h.editor).not.toBeNull());
  await act(async () => { h.editor!.commands.setContent('<p>Keep my text</p>'); });

  let addPromise!: Promise<void>;
  await act(async () => {
    addPromise = state.addFiles([makeLocalFile('mystery-doc', '/tmp/mystery-doc', '')]);
  });
  await waitFor(() => expect(h.peekFileHeader).toHaveBeenCalledOnce());

  const sendButton = screen.getByRole('button', { name: 'newChat.sendButton.send' }) as HTMLButtonElement;
  expect(sendButton.disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Remove mystery-doc' }));
  await waitFor(() => expect(sendButton.disabled).toBe(false));
  expect(h.editor!.getText()).toContain('Keep my text');

  await act(async () => {
    resolvePeek({ success: true, actualBytes: 5, data: btoa('hello') });
    await addPromise;
  });
  expect(state.attachments).toHaveLength(0);
});

it('assigns distinct pending and attachment ids when duplicate unknown-extension files are added together', async () => {
  h.peekFileHeader.mockResolvedValue({ success: true, actualBytes: 5, data: btoa('hello') });
  const onSend = vi.fn().mockResolvedValue(true);
  let state!: ReturnType<typeof useAttachments>;

  render(<TestComposer sessionId="task-non-img-peek" onSend={onSend} onAttachmentState={(s) => { state = s; }} />);
  await waitFor(() => expect(h.editor).not.toBeNull());

  await act(async () => {
    await state.addFiles([
      makeLocalFile('dup-doc', '/tmp/dup-doc', ''),
      makeLocalFile('dup-doc', '/tmp/dup-doc', ''),
    ]);
  });

  expect(state.attachments).toHaveLength(2);
  expect(state.attachments[0]!.id).not.toBe(state.attachments[1]!.id);
});

it('cleans up staged dangerous image file when cancelled during readFileForAttachment fallback', async () => {
  let resolveRead!: (value: { success: true; data: string }) => void;
  h.stageChatAttachment.mockResolvedValueOnce({ success: true, path: '/tmp/staged-evil.bin' });
  h.cacheImageFromPath.mockRejectedValueOnce(new Error('cache unavailable'));
  h.readFileForAttachment.mockReturnValueOnce(
    new Promise<{ success: true; data: string }>((resolve) => { resolveRead = resolve; }),
  );
  const onSend = vi.fn().mockResolvedValue(true);
  let state!: ReturnType<typeof useAttachments>;

  render(<TestComposer sessionId="task-non-img-stage" onSend={onSend} onAttachmentState={(s) => { state = s; }} />);
  await waitFor(() => expect(h.editor).not.toBeNull());

  let addPromise!: Promise<void>;
  await act(async () => {
    addPromise = state.addFiles([makeLocalFile('photo.png', '/tmp/payload.sh', 'image/png')]);
  });
  await waitFor(() => expect(h.readFileForAttachment).toHaveBeenCalledOnce());

  fireEvent.click(screen.getByRole('button', { name: 'Remove photo.png' }));
  await act(async () => {
    resolveRead({ success: true, data: btoa('png-bytes') });
    await addPromise;
  });

  expect(state.attachments).toHaveLength(0);
  expect(h.cleanupStagedChatAttachments).toHaveBeenCalledWith(['/tmp/staged-evil.bin']);
});

const reviewSession = 'task-review-conflict';
const otherReviewSession = 'task-review-other';
const conflictPrompt = 'newChat.branchSync.agentPromptSyncAndPush';

function setupConflictReview() {
  h.realConfirm = true;
  const data = {
    scope: { vcs: 'git', repoRoot: '/synthetic-workspace', workdir: '/synthetic-workspace', branch: 'feature', aheadBehind: { ahead: 1, behind: 2, upstream: 'origin/feature' } },
    status: { files: [], writeDisabledReasons: [], unstagedCount: 0, stagedCount: 0 },
    diffs: { unstaged: [], staged: [] },
    summary: { dirty: false },
  };
  const push = vi.fn().mockResolvedValue({
    kind: 'needs-force', canSyncCleanly: false, branch: 'feature', upstream: 'origin/feature',
    remote: 'origin', remoteRef: 'refs/heads/feature', remoteOid: 'ab'.repeat(20),
    ahead: 1, behind: 2, dirty: false, conflictFiles: ['notes.md'], data,
  });
  h.gitReview = {
    get: vi.fn().mockResolvedValue(data),
    commits: vi.fn().mockResolvedValue({ commits: [], branchBaseCandidates: [] }),
    push,
  };
  return push;
}

function ConflictReview({ sessionId = reviewSession }: { sessionId?: string }) {
  const state: ReviewState = {
    descriptor: { kind: 'unstaged' }, messageSnapshot: null, jumpTarget: null,
    diffsExpanded: false, diffViewMode: 'unified', fileTreeVisible: false, wordWrap: false,
    wordDiff: false, hideWhitespace: false, richMarkdownPreview: false, branchBaseRef: null,
  };
  return <ReviewTabBody state={state} ctx={{
    tabId: 'review', sessionId, workdir: '/synthetic-workspace', remoteHostId: null,
    patchState: vi.fn(), onVisibilityChange: vi.fn(), setCloseInterceptor: () => vi.fn(),
  }} />;
}

async function openConflictConfirm() {
  fireEvent.click(await screen.findByRole('button', { name: 'rightSidebar.review.topAction.label' }));
  fireEvent.click(await screen.findByRole('menuitem', { name: /rightSidebar.review.push.submit/ }));
  return screen.findByRole('button', { name: 'rightSidebar.review.push.askAgentSyncConfirm' });
}

it.each(['/clear', '/compact', '/cindy:example'])(
  'prepends the conflict instructions to unsaved editor text starting with %s under StrictMode',
  async (command) => {
    const push = setupConflictReview();
    render(<StrictMode><ConfirmDialogProvider>
      <TestComposer sessionId={reviewSession} onSend={vi.fn()} />
      <ConflictReview />
    </ConfirmDialogProvider></StrictMode>);
    const ask = await openConflictConfirm();
    await waitFor(() => expect(h.editor).not.toBeNull());
    vi.useFakeTimers();
    const text = `${command} keep these notes`;
    act(() => { h.editor!.commands.insertContent(text); });
    expect(leadingSlashInvocation(h.editor!.getText())?.name).toBe(command.slice(1));
    expect(tiptapDocHasContent(getDraft(reviewSession)?.text)).toBe(false);
    markComposerVoiceDictation(reviewSession);
    await act(async () => { fireEvent.click(ask); });
    expect(h.editor!.getText()).toBe(`${conflictPrompt}\n\n${text}`);
    expect(leadingSlashInvocation(h.editor!.getText())).toBeUndefined();
    expect(hasComposerVoiceDictation(reviewSession)).toBe(true);
    expect(push).toHaveBeenCalledExactlyOnceWith({ sessionId: reviewSession });
  },
);

it('preserves the original task, quoted content and attachments when switching tasks during confirmation', async () => {
  const push = setupConflictReview();
  const neighbor = { text: plainTextToTiptapDoc('Other task'), attachments: [] };
  saveDraft(otherReviewSession, neighbor);
  saveDraft(NEW_MAKER_DRAFT_KEY, neighbor);
  const file = { id: 'audit', name: 'audit.txt', path: '/synthetic-workspace/audit.txt', ext: '.txt', size: 3, category: 'text' as const, mimeType: 'text/plain' };
  const browserComments = [{
    id: 'comment', markerNumber: 1, pageUrl: 'https://example.test', comment: 'Keep this comment',
    target: {
      kind: 'text' as const, point: { x: 1, y: 1 }, viewport: { width: 10, height: 10 },
      region: null, selectedText: 'Selected text', immediate: false, targetTag: null, targetLabel: null,
      targetRole: null, targetSelector: null, targetPath: null, nearbyText: null, themeVariant: null,
      designBaseline: null, markerNumber: 1,
    },
    screenshot: file,
  }];
  saveDraft(reviewSession, { text: null, attachments: [file], quotes: [{ text: 'Keep this quote' }], browserComments });
  const previous = getDraft(reviewSession)!.text!.content!;
  const view = render(<ConfirmDialogProvider><ConflictReview /></ConfirmDialogProvider>);
  const ask = await openConflictConfirm();
  view.rerender(<ConfirmDialogProvider><ConflictReview sessionId={otherReviewSession} /></ConfirmDialogProvider>);
  await act(async () => { fireEvent.click(ask); });
  const draft = getDraft(reviewSession);
  expect(draft?.text?.content).toEqual([...plainTextToTiptapDoc(conflictPrompt).content!, ...previous]);
  expect(draft?.attachments).toEqual([file]);
  expect(draft?.browserComments).toEqual(browserComments);
  expect(getDraft(otherReviewSession)).toEqual(neighbor);
  expect(getDraft(NEW_MAKER_DRAFT_KEY)).toEqual(neighbor);
  expect(push).toHaveBeenCalledExactlyOnceWith({ sessionId: reviewSession });
});

it('keeps a staging attachment when prefilling an empty editor', async () => {
  setupConflictReview();
  const staged = Promise.withResolvers<{ success: true; path: string }>();
  h.stageChatAttachment.mockReturnValue(staged.promise);
  let attachments!: ReturnType<typeof useAttachments>;
  render(<ConfirmDialogProvider>
    <TestComposer sessionId={reviewSession} onSend={vi.fn()} onAttachmentState={(state) => { attachments = state; }} />
    <ConflictReview />
  </ConfirmDialogProvider>);
  let adding!: Promise<void>;
  await act(async () => { adding = attachments.addFiles([makeLocalFile('audit.sh', '/synthetic-workspace/audit.sh', 'application/x-sh')]); });
  await waitFor(() => expect(h.stageChatAttachment).toHaveBeenCalledOnce());
  const ask = await openConflictConfirm();
  await act(async () => { fireEvent.click(ask); });
  expect(getDraft(reviewSession)?.text).toEqual(plainTextToTiptapDoc(conflictPrompt));
  await act(async () => { staged.resolve({ success: true, path: '/synthetic-workspace/staged.sh' }); await adding; });
  expect(getDraft(reviewSession)?.attachments.map((file) => file.name)).toEqual(['audit.sh']);
  expect(getDraft(reviewSession)?.text).toEqual(plainTextToTiptapDoc(conflictPrompt));
});

it('keeps both the original text and the simulated transcript when prefilling during dictation', async () => {
  setupConflictReview();
  const original = 'abc DEF ghi';
  saveDraft(reviewSession, { text: plainTextToTiptapDoc(original), attachments: [] });
  render(<ConfirmDialogProvider>
    <TestComposer sessionId={reviewSession} onSend={vi.fn()} />
    <ConflictReview />
  </ConfirmDialogProvider>);
  const ask = await openConflictConfirm();
  const editor = h.editor!;
  let range: EditorTextRange | null = { from: 5, to: 8 };
  editor.on('transaction', ({ transaction }) => {
    if (transaction.docChanged) range = mapEditorTextRange(range, transaction);
  });
  expect(editor.state.doc.textBetween(range.from, range.to)).toBe('DEF');
  await act(async () => { fireEvent.click(ask); });
  expect(range).toEqual({ from: editor.state.doc.content.size - 1, to: editor.state.doc.content.size - 1 });
  await act(async () => { editor.view.dispatch(editor.state.tr.insertText('VOICE', range!.from, range!.to)); });
  expect(editor.getText()).toBe(`${conflictPrompt}\n\n${original}VOICE`);
});

it('does not add the same conflict instructions again while they still lead the draft', async () => {
  const push = setupConflictReview();
  saveDraft(reviewSession, { text: plainTextToTiptapDoc('Keep my notes'), attachments: [] });
  render(<ConfirmDialogProvider><ConflictReview /></ConfirmDialogProvider>);
  for (let attempt = 0; attempt < 2; attempt++) {
    const ask = await openConflictConfirm();
    await act(async () => { fireEvent.click(ask); });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'rightSidebar.review.push.askAgentSyncConfirm' })).toBeNull());
  }
  expect(getDraft(reviewSession)?.text).toEqual(plainTextToTiptapDoc(`${conflictPrompt}\nKeep my notes`));
  expect(push).toHaveBeenCalledTimes(2);
});

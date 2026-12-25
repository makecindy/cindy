// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ComponentProps, ReactNode } from 'react';
import type { Editor } from '@tiptap/react';
import type { ProviderView } from '@cindy/model-providers';
import { sshModel, sshProvider } from '@/features/cc-agent/__tests__/sshModelFixtures';
import { ChatInput } from '../ChatInput';
import { clearDraft, getDraft, saveDraft } from '@/lib/composerDraftStore';
import { useAttachments } from '@/hooks/useAttachments';
import { desktopCommandSupportsAttachments, dispatchCommand } from '@/lib/slashCommands';
import type { BrowserCommentDraftItem } from '@/lib/browserComments';
import type { AttachedFile } from '@/lib/fileTypes';
import type { ModelSelector } from '../ModelSelector';
import type { ExtraDirsButton } from '../ExtraDirsButton';
import type { PermissionSelector } from '../PermissionSelector';
import type { SlashCommandPalette } from '../SlashCommandPalette';
import type { UseVoiceInputResult } from '@/voice-input/useVoiceInput';

const h = vi.hoisted(() => ({
  t: (key: string) => key,
  confirm: vi.fn(),
  editor: null as Editor | null,
  localProviders: [] as ProviderView[],
  executeDesktopCommand: vi.fn(),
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
vi.mock('@/components/ui/confirm-dialog-provider', async (original) => ({
  ...(await original<typeof import('@/components/ui/confirm-dialog-provider')>()),
  useConfirmDialog: () => ({ confirm: h.confirm }),
}));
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
      if (key === 'cleanupCachedImages') return async () => undefined;
      if (key === 'readImageFromClipboard') return async () => null;
      if (key === 'getFilePath') return () => '';
      if (key === 'executeDesktopCommand') return h.executeDesktopCommand;
      if (key === 'listAgentSkills') return async () => ({ success: true, skills: [] });
      if (key === 'listDesktopCommands') return async () => ({ success: true, commands: [] });
      if (key === 'listAgentCommands') return async () => ({ success: true, commands: [] });
      if (key === 'listSync') return () => ({ ghosts: [] });
      if (key === 'getDataSnapshot') return () => { throw new Error('test bridge unavailable'); };
      if (key === 'setGlobalShortcut') return () => Promise.resolve({ ok: true });
      if (key === 'getMicrophonePermissionCached') return () => ({ ok: true, status: 'granted' });
      if (key === 'platform') return 'darwin';
      if (key === 'modelAccess') return undefined;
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

async function dispatchDesktopSlashForTest(
  sessionId: string,
  message: string,
  files?: AttachedFile[],
): Promise<boolean> {
  const match = message.match(/^\/(\S+)(?:\s+(.*))?$/s);
  if (!match) return true;
  const name = match[1].toLowerCase();
  if (files && files.length > 0 && !desktopCommandSupportsAttachments(name)) {
    return false;
  }
  const result = await dispatchCommand(
    { kind: 'desktop', name, description: '' },
    { sessionId, args: match[2] },
  );
  return result.outcome === 'handled-locally' ? result.accepted : true;
}

const sampleFile: AttachedFile = {
  id: 'file-1',
  name: 'spec.png',
  path: '/tmp/spec.png',
  ext: '.png',
  size: 16,
  category: 'image',
  mimeType: 'image/png',
  url: 'xdt-image://task-a/spec.png',
};

const sampleBrowserComment: BrowserCommentDraftItem = {
  id: 'comment-1',
  markerNumber: 1,
  pageUrl: 'https://example.com/docs',
  target: {
    kind: 'text',
    point: { x: 10, y: 20 },
    viewport: { width: 1280, height: 720 },
    region: null,
    selectedText: 'important note',
    immediate: false,
    targetTag: 'p',
    targetLabel: null,
    targetRole: null,
    targetSelector: 'p',
    targetPath: 'body > p',
    nearbyText: null,
    themeVariant: 'light',
    designBaseline: null,
    markerNumber: 1,
  },
  comment: 'Check this paragraph',
  screenshot: {
    id: 'comment-shot-1',
    name: 'comment-1.png',
    path: '/tmp/comment-1.png',
    ext: '.png',
    size: 24,
    category: 'image',
    mimeType: 'image/png',
    url: 'xdt-image://task-a/comment-1.png',
  },
};

beforeEach(() => {
  h.editor = null;
  h.localProviders = [sshProvider('openai', [sshModel('gpt-6.2-sol')], 'codex')];
  h.executeDesktopCommand.mockReset();
  window.electronAPI = api as unknown as typeof window.electronAPI;
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  supplyRangeGeometry();
});

afterEach(() => {
  cleanup();
  clearDraft('task-a');
  clearDraft('task-b');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('restores command text, attachments, and browser comments when an unsupported desktop command is blocked', async () => {
  let attachmentApi!: ReturnType<typeof useAttachments>;
  const onSend = vi.fn((message: string, _m, _e, _p, files?: AttachedFile[]) =>
    dispatchDesktopSlashForTest('task-a', message, files),
  );

  saveDraft('task-a', {
    text: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '/help' }] }] },
    attachments: [sampleFile],
    quotes: [],
    browserComments: [sampleBrowserComment],
  });

  render(
    <TestComposer
      sessionId="task-a"
      onSend={onSend}
      onAttachmentState={(state) => { attachmentApi = state; }}
    />,
  );
  await waitFor(() => expect(h.editor?.getText().trim()).toBe('/help'));
  expect(attachmentApi.attachments).toHaveLength(1);

  fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.send' }));
  await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
  expect(h.executeDesktopCommand).not.toHaveBeenCalled();
  expect(onSend.mock.calls[0][4]).toEqual([
    expect.objectContaining({ id: 'file-1' }),
    expect.objectContaining({ id: 'comment-shot-1' }),
  ]);

  await waitFor(() => expect(h.editor!.getText().trim()).toBe('/help'));
  expect(attachmentApi.attachments).toEqual([expect.objectContaining({ id: 'file-1' })]);
  expect(getDraft('task-a')?.browserComments).toEqual([
    expect.objectContaining({ id: 'comment-1' }),
  ]);
});

it('restores failed async /goal input without overwriting text typed while waiting', async () => {
  let resolveCommand!: (value: { accepted: boolean }) => void;
  h.executeDesktopCommand.mockReturnValue(
    new Promise<{ accepted: boolean }>((resolve) => { resolveCommand = resolve; }),
  );
  const onSend = vi.fn((message: string, _m, _e, _p, files?: AttachedFile[]) =>
    dispatchDesktopSlashForTest('task-a', message, files),
  );

  render(<TestComposer sessionId="task-a" onSend={onSend} />);
  await waitFor(() => expect(h.editor).not.toBeNull());
  await act(async () => { h.editor!.commands.setContent('<p>/goal ship the fix</p>'); });

  fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.send' }));
  await waitFor(() => expect(h.executeDesktopCommand).toHaveBeenCalledOnce());
  await waitFor(() => expect(h.editor!.getText()).toBe(''));

  await act(async () => { h.editor!.commands.setContent('<p>Follow-up draft</p>'); });
  await act(async () => { resolveCommand({ accepted: false }); });

  await waitFor(() => expect(h.editor!.getText()).toContain('/goal ship the fix'));
  expect(h.editor!.getText()).toContain('Follow-up draft');
});

it('restores a failed async /learn into the original task draft without touching a switched task', async () => {
  let rejectCommand!: (err: Error) => void;
  h.executeDesktopCommand.mockReturnValue(
    new Promise((_resolve, reject) => { rejectCommand = reject; }),
  );
  const onSend = vi.fn((message: string, _m, _e, _p, files?: AttachedFile[]) =>
    dispatchDesktopSlashForTest('task-a', message, files),
  );

  const view = render(<TestComposer sessionId="task-a" onSend={onSend} />);
  await waitFor(() => expect(h.editor).not.toBeNull());
  await act(async () => { h.editor!.commands.setContent('<p>/learn release steps</p>'); });

  fireEvent.click(screen.getByRole('button', { name: 'newChat.sendButton.send' }));
  await waitFor(() => expect(h.executeDesktopCommand).toHaveBeenCalledOnce());

  view.rerender(<TestComposer sessionId="task-b" onSend={vi.fn().mockResolvedValue(true)} />);
  await act(async () => { h.editor!.commands.setContent('<p>Draft for task B</p>'); });

  await act(async () => { rejectCommand(new Error('[INTERNAL] failed')); });

  expect(h.editor!.getText()).toBe('Draft for task B');
  const taskADraft = getDraft('task-a');
  expect(JSON.stringify(taskADraft?.text)).toContain('/learn release steps');
});

// @vitest-environment jsdom
import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Editor, JSONContent } from '@tiptap/core';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { WorktreeProvider } from '@/contexts/WorktreeContext';
import { PrRefsProvider } from '@/contexts/PrRefsContext';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import i18n from '@/i18n';
import { ChatLayoutSettings } from '@/components/settings/ChatLayoutSettings';
import {
  clearDraft,
  getDraft as getComposerDraft,
  hasComposerVoiceDictation,
  markComposerVoiceDictation,
  plainTextToTiptapDoc,
  resetComposerDraftSyncForTest,
  saveDraft as saveComposerDraft,
  setComposerDraftOwner,
} from '@/lib/composerDraftStore';
import type { BrowserCommentDraftItem } from '@/lib/browserComments';
import type { AttachedFile } from '@/lib/fileTypes';
import {
  applyLocalBuiltinDraftRoute,
  patchDraft,
  setNewMakerDraftOwner,
  setWorktreePreference,
} from '@/state/newMakerDraft';
import { FeatureSidebarSlotProvider } from '../../feature-context';
import { homeSuggestionPromptKey, type HomeSuggestionId } from '../homeSuggestions';
import { NewMakerDraftRoute } from '../NewMakerDraftRoute';
import { NEW_MAKER_DRAFT_KEY, remoteNewMakerDraftKey } from '../newMakerDraftKeys';
import {
  cancelPendingPluginSuggestion,
  readyPendingPluginSuggestion,
  startPendingPluginSuggestion,
} from '../pendingPluginSuggestion';

const owner = 'draft-position';
let onboarding = false;
let fixtureGhosts: unknown[] = [];
let fixtureRecommendations: unknown = {
  ownerId: null,
  sources: [],
  recentIds: [],
  newlyInstalledId: null,
};
const fixtureWorktreeDetectCwd = vi.fn();
const fixtureWorktreeListBranches = vi.fn();
const fixtureWorktreeBranchSyncStatus = vi.fn();
const fixtureWorktreeClutterSummary = vi.fn();
const fixtureMarkUsed = vi.fn(async () => ({ ids: ['repro-mail'] }));

vi.mock('@/contexts/AuthContext', async original => ({
  ...await original<typeof import('@/contexts/AuthContext')>(),
  useAuth: () => ({ dataOwnerId: owner, dataOwnerGeneration: 1 }),
}));
vi.mock('@/hooks/useProviderOnboarding', () => ({
  useProviderOnboarding: () => ({ visible: onboarding, authMode: 'cloud' }),
}));

beforeEach(async () => {
  const subscribe = () => () => {};
  fixtureGhosts = [];
  fixtureRecommendations = { ownerId: null, sources: [], recentIds: [], newlyInstalledId: null };
  fixtureWorktreeDetectCwd.mockResolvedValue({
    isGitRepo: true,
    isInsideWorktree: false,
    gitInstalled: true,
    repoRoot: '/repo',
    currentBranch: 'main',
    supportsOnDemand: true,
    supportsCheckout: true,
  });
  fixtureWorktreeListBranches.mockResolvedValue({
    current: 'main',
    branches: ['main', 'origin/main'],
    remoteDefaultBranch: 'refs/remotes/origin/main',
  });
  fixtureWorktreeBranchSyncStatus.mockResolvedValue({
    branch: 'main',
    remote: 'origin',
    remoteBranch: 'main',
    remoteOnly: false,
    ahead: 2,
    behind: 1,
    dirtyFiles: 0,
    checkoutPath: '/repo',
    blocked: 'diverged',
    divergedConflict: true,
    divergedConflictFiles: ['src/auth.ts', 'src/sync.ts'],
  });
  fixtureWorktreeClutterSummary.mockResolvedValue({
    localBranchCount: 24,
    cindyBranchCount: 16,
    worktreeCount: 7,
    idleWorktreeCount: 6,
    activeWorktreeCount: 1,
    failedCleanupCount: 1,
    protectedWorktreePaths: ['/repo/.cindy-worktrees/live'],
    tier: 'urgent',
  });
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('electronAPI', {
    platform: 'linux',
    deviceLink: {
      getState: async () => ({ linkStatus: 'online' }),
      listDevices: async () => ({
        devices: [
          {
            deviceId: 'remote-dev',
            name: 'Office',
            platform: 'darwin',
            appVersion: '1',
            online: true,
            busy: false,
            remoteControlEnabled: true,
            controlEnabled: true,
            isSelf: false,
            lastSeenAt: null,
          },
        ],
      }),
      onPresenceChanged: subscribe, onStatusChanged: subscribe, onRemotePush: subscribe,
      invoke: async (_id: string, channel: string) =>
        channel === 'maker:plugins:get-state' ? { effectiveEnabled: true, collabWorkspaceKind: 'dialogue' } : null,
      subscribe, unsubscribe: subscribe,
    },
    maker: {
      listProviders: async () => ({ providers: [] }), onProvidersChanged: subscribe,
      listAvailableAgents: async () => ['codex'], getCapabilities: async () => null,
      plugins: { getState: async () => ({ effectiveEnabled: true }) },
      crossAgent: { onStep: subscribe, detect: async () => ({ items: [] }) },
      onDesktopCommandTriggered: subscribe, onPiPackagesChanged: subscribe,
    },
    ghosts: {
      listSync: () => ({ ghosts: fixtureGhosts }),
      recommendationsSync: () => fixtureRecommendations,
      onRecentUsageChanged: subscribe,
      markUsed: fixtureMarkUsed,
      listPickerModels: async () => [],
      uiPrompts: async () => [],
      onChanged: subscribe,
    },
    localDb: {
      sessions: { list: async () => [] },
      projectAliases: {
        list: async () => [], onChanged: subscribe,
        snapshot: async () => ({
          aliases: [], icons: {}, directories: {}, settingsSupported: true, settingsVersion: 12, platform: 'linux',
          ownerStamp: { dataOwnerId: owner, ownerGeneration: 1 },
        }),
      },
      recentWorkdirs: { list: async () => [], onChanged: subscribe },
    },
    onNewMakerWorktreeBranchChanged: subscribe,
    getNewMakerWorktreeBranchPreference: async () => null,
    worktreeListAll: async () => [],
    worktreeDetectCwd: fixtureWorktreeDetectCwd,
    worktreeListBranches: fixtureWorktreeListBranches,
    worktreeSuggestName: async () => ({ name: 'wt-1' }),
    worktreeBranchSyncStatus: fixtureWorktreeBranchSyncStatus,
    worktreeWorkspaceClutterSummaryV3: fixtureWorktreeClutterSummary,
    worktreeListSparseProfiles: async () => ({ profiles: [] }),
    getFileThumbnail: async () => null,
    gitContext: { listAllPrRefs: async () => [], onPrRefsChanged: subscribe },
    remoteSsh: { list: async () => ({ hosts: [] }), onStatusChanged: subscribe },
    modelGroups: { get: async () => ({ routes: [] }) },
  });
  setDataOwnerGeneration(owner, 1);
  setNewMakerDraftOwner(owner);
  setComposerDraftOwner(owner);
  resetComposerDraftSyncForTest();
  cancelPendingPluginSuggestion();
  onboarding = false;
  await i18n.changeLanguage('en');
});

afterEach(() => {
  cleanup();
  cancelPendingPluginSuggestion();
  resetComposerDraftSyncForTest();
  clearDraft(NEW_MAKER_DRAFT_KEY);
  clearDraft(remoteNewMakerDraftKey('remote-dev'));
  setComposerDraftOwner(null);
  setNewMakerDraftOwner(null);
  setDataOwnerGeneration(null);
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function openDraft() {
  const router = createMemoryRouter([{ path: '/', element: <NewMakerDraftRoute /> }]);
  render(<ConfirmDialogProvider><WorktreeProvider><PrRefsProvider><Tooltip.Provider>
    <FeatureSidebarSlotProvider isCollapsed={false}><RouterProvider router={router} /><ChatLayoutSettings /></FeatureSidebarSlotProvider>
  </Tooltip.Provider></PrRefsProvider></WorktreeProvider></ConfirmDialogProvider>);
  await screen.findByTestId('create-agent-mode-pill');
  await act(async () => {});
}

const positionKey = 'chat.draftInputPosition';

function composer() {
  return screen.getByTestId('create-agent-main').querySelector<HTMLElement>('[data-split-group-composer-drop-target]')!;
}

it('changes the open draft from centered to bottom and back without replacing its editor', async () => {
  await openDraft();
  const input = composer();
  const suggestions = await screen.findByTestId('home-suggestions');
  expect(input.classList.contains('min-h-[140px]')).toBe(true);
  const options = within(screen.getByRole('radiogroup', { name: 'New chat input position' }));
  const center = options.getByRole('radio', { name: 'Center' });
  expect(center.getAttribute('aria-checked')).toBe('true');
  fireEvent.click(options.getByRole('radio', { name: 'Bottom' }));
  expect(localStorage.getItem(positionKey)).toBe('bottom');
  expect(composer()).toBe(input);
  expect(screen.getByTestId('home-suggestions')).toBe(suggestions);
  expect(input.classList.contains('min-h-[86px]')).toBe(true);
  fireEvent.click(center);
  expect(localStorage.getItem(positionKey)).toBeNull();
  expect(composer()).toBe(input);
  expect(screen.getByTestId('home-suggestions')).toBe(suggestions);
  expect(input.classList.contains('min-h-[140px]')).toBe(true);
});

it.each(['home-suggestions', 'home-zero-model'])('keeps %s scrollable above a session-sized bottom input', async (id) => {
  onboarding = id === 'home-zero-model';
  localStorage.setItem(positionKey, 'bottom');
  await openDraft();
  const content = await screen.findByTestId(id);
  const input = composer();
  const scroll = content.closest('.overflow-y-auto');
  expect(scroll).toBeTruthy();
  expect(scroll!.contains(input)).toBe(false);
  expect(content.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(input.closest('.pb-5')).toBeTruthy();
  expect(input.closest('.shrink-0')?.nextElementSibling?.classList).toContain('h-6');
  expect(input.classList.contains('min-h-[86px]')).toBe(true);
  act(() => {
    localStorage.setItem(positionKey, 'unknown');
    window.dispatchEvent(new StorageEvent('storage', { key: positionKey }));
  });
  expect(composer().classList.contains('min-h-[140px]')).toBe(true);
  expect(composer().compareDocumentPosition(screen.getByTestId(id)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it('anchors the centered input to the wrapping header below the viewport-dependent padding', async () => {
  await openDraft();
  const row = screen.getByTestId('create-agent-brand-lockup').parentElement!;
  expect(row.classList).toContain('relative');
  expect(row.classList).toContain('flex-wrap');
  expect(row.contains(composer())).toBe(true);
  expect(row).not.toBe(screen.getByTestId('create-agent-main'));
});

it('lets the header scroll with suggestions when the bottom editor grows in a short window', async () => {
  localStorage.setItem(positionKey, 'bottom');
  await openDraft();
  const scroll = (await screen.findByTestId('home-suggestions')).closest('.overflow-y-auto')!;
  expect(scroll.contains(screen.getByTestId('create-agent-brand-lockup'))).toBe(true);
  expect(scroll.contains(composer())).toBe(false);
  const shell = screen.getByTestId('create-agent-shell');
  expect(composer().closest('.overflow-y-auto')).toBe(shell);
  expect(shell.classList).toContain('flex-col-reverse');
  expect(screen.getByTestId('create-agent-main').classList).toContain('justify-end');
});

it('keeps an open project dialog and its edits when the position changes from another window', async () => {
  localStorage.setItem('featureIntro.project.seen', '1');
  await openDraft();
  fireEvent.click(screen.getByTestId('create-agent-mode-pill'));
  fireEvent.click(await screen.findByRole('button', { name: 'New project' }));
  const dialog = await screen.findByRole('dialog');
  const name = within(dialog).getByRole<HTMLInputElement>('textbox', { name: 'Display name' });
  fireEvent.change(name, { target: { value: 'Unsaved project' } });
  act(() => {
    localStorage.setItem(positionKey, 'bottom');
    window.dispatchEvent(new StorageEvent('storage', { key: positionKey }));
  });
  expect(composer().classList.contains('min-h-[86px]')).toBe(true);
  expect(screen.getByRole('dialog')).toBe(dialog);
  expect(within(dialog).getByRole('textbox', { name: 'Display name' })).toBe(name);
  expect(name.value).toBe('Unsaved project');
});

describe('suggestion entries preserve existing composer draft', () => {
  const sampleAttachment: AttachedFile = {
    id: 'att-keep-1',
    name: 'spec.txt',
    path: '/repo/spec.txt',
    ext: '.txt',
    size: 128,
    category: 'text',
    mimeType: 'text/plain',
  };
  const sampleBrowserComment: BrowserCommentDraftItem = {
    id: 'bc-1',
    markerNumber: 1,
    pageUrl: 'https://example.com',
    target: {
      kind: 'text',
      point: { x: 10, y: 20 },
      viewport: { width: 1280, height: 720 },
      region: null,
      selectedText: 'Highlighted text',
      immediate: false,
      targetTag: 'p',
      targetLabel: null,
      targetRole: null,
      targetSelector: 'main p',
      targetPath: null,
      nearbyText: null,
      themeVariant: 'light',
      designBaseline: null,
      markerNumber: 1,
    },
    comment: 'Please check layout',
    screenshot: {
      id: 'bc-shot-1',
      name: 'shot.png',
      path: '/repo/shot.png',
      ext: '.png',
      size: 64,
      category: 'image',
      mimeType: 'image/png',
      url: 'data:image/png;base64,AA==',
    },
  };
  const pluginGhost = {
    manifest: { id: 'repro-mail', name: 'Repro Mail', command: 'repromail' },
    dir: '/ghosts/repro-mail',
    namespace: null,
    enabled: true,
  };
  const pluginRecs = {
    ownerId: owner,
    sources: [
      {
        ghostId: 'repro-mail',
        name: 'Repro Mail',
        enabled: true,
        items: [
          {
            id: 'inbox',
            label: 'Summarize today mail',
            prompt: 'Summarize my unread emails from today',
          },
        ],
      },
    ],
    recentIds: ['repro-mail'],
    newlyInstalledId: 'repro-mail',
  };

  async function mountWithEditor(options?: {
    workingDir?: string;
    strictMode?: boolean;
    routeState?: Record<string, unknown>;
    withPlugin?: boolean;
  }) {
    if (options?.withPlugin) {
      fixtureGhosts = [pluginGhost];
      fixtureRecommendations = pluginRecs;
    }
    if (options?.workingDir) {
      patchDraft({ workingDir: options.workingDir, explicitNoProject: false });
    }
    const router = createMemoryRouter([{ path: '/', element: <NewMakerDraftRoute /> }], {
      initialEntries: [{ pathname: '/', state: options?.routeState }],
    });
    const tree = (
      <ConfirmDialogProvider>
        <WorktreeProvider>
          <PrRefsProvider>
            <Tooltip.Provider>
              <FeatureSidebarSlotProvider isCollapsed={false}>
                <RouterProvider router={router} />
              </FeatureSidebarSlotProvider>
            </Tooltip.Provider>
          </PrRefsProvider>
        </WorktreeProvider>
      </ConfirmDialogProvider>
    );
    const view = render(options?.strictMode ? <StrictMode>{tree}</StrictMode> : tree);
    await screen.findByTestId('create-agent-mode-pill');
    const editorDom = await waitFor(() => {
      const dom = view.container.querySelector<HTMLElement>('.ProseMirror');
      expect(dom).not.toBeNull();
      expect((dom as unknown as { editor?: Editor }).editor).toBeDefined();
      return dom!;
    });
    return { view, editor: (editorDom as unknown as { editor: Editor }).editor };
  }

  async function waitForEditorFocusFrames() {
    await act(async () => {
      for (let i = 0; i < 3; i += 1) {
        await new Promise<void>((resolve) => {
          window.requestAnimationFrame(() => resolve());
        });
      }
    });
    expect(document.activeElement?.closest('.ProseMirror')).not.toBeNull();
  }

  async function openBranchPopoverAndFind(needClutterDot: boolean, findTarget: () => HTMLElement | null) {
    await waitFor(() => {
      if (needClutterDot) expect(screen.getByTestId('workspace-clutter-red-dot')).toBeTruthy();
      else expect(fixtureWorktreeBranchSyncStatus).toHaveBeenCalled();
      const btn = screen.getByTestId('create-agent-branch-name').closest('button')!;
      expect(btn.disabled).toBe(false);
      expect(btn.getAttribute('aria-disabled')).toBe('false');
    });
    await waitForEditorFocusFrames();
    const branchBtn = screen.getByTestId('create-agent-branch-name').closest('button')!;
    expect(branchBtn.isConnected).toBe(true);
    await act(async () => {
      fireEvent.click(branchBtn);
    });
    return waitFor(() => {
      const target = findTarget();
      expect(target).not.toBeNull();
      expect(target!.isConnected).toBe(true);
      return target!;
    });
  }

  function builtinSuggestionButtons(): { button: HTMLButtonElement; prompt: string }[] {
    const list = screen.getByTestId('home-suggestions');
    return Array.from(
      list.querySelectorAll<HTMLButtonElement>('button[data-testid^="home-suggestion-"]'),
    )
      .filter((btn) => !btn.dataset.testid?.startsWith('home-suggestion-plugin:'))
      .map((button) => {
        const id = button.dataset.testid!.replace('home-suggestion-', '') as HomeSuggestionId;
        return { button, prompt: i18n.t(homeSuggestionPromptKey(id)) };
      });
  }

  it('preserves just-typed (<120ms unflushed) text and attachments across all four real entries', async () => {
    const first = await mountWithEditor();
    await act(async () => {
      saveComposerDraft(NEW_MAKER_DRAFT_KEY, {
        text: null,
        attachments: [sampleAttachment],
        browserComments: [sampleBrowserComment],
      });
    });
    await act(async () => {
      first.editor.view.dispatch(first.editor.state.tr.insertText('Typed <120ms ago'));
      const [suggestion] = builtinSuggestionButtons();
      fireEvent.click(suggestion.button);
    });
    await waitFor(() => {
      expect(first.editor.getText()).toContain('Typed <120ms ago');
      const saved = getComposerDraft(NEW_MAKER_DRAFT_KEY);
      expect(saved?.text?.content?.length).toBeGreaterThanOrEqual(2);
      expect(saved?.attachments.map((a) => a.id)).toEqual(['att-keep-1']);
      expect(saved?.browserComments?.map((c) => c.id)).toEqual(['bc-1']);
    });
    first.view.unmount();
    clearDraft(NEW_MAKER_DRAFT_KEY);

    const second = await mountWithEditor({ withPlugin: true });
    await act(async () => {
      saveComposerDraft(NEW_MAKER_DRAFT_KEY, {
        text: plainTextToTiptapDoc('Draft before plugin suggestion'),
        attachments: [sampleAttachment],
      });
    });
    const pluginBtn = await screen.findByTestId('home-suggestion-plugin:repro-mail:inbox');
    await act(async () => {
      fireEvent.click(pluginBtn);
    });
    await waitFor(() => {
      const text = second.editor.getText();
      expect(text).toContain('$repromail Summarize my unread emails from today');
      expect(text).toContain('Draft before plugin suggestion');
      expect(text.indexOf('$repromail')).toBeLessThan(text.indexOf('Draft before plugin suggestion'));
      expect(getComposerDraft(NEW_MAKER_DRAFT_KEY)?.attachments.map((a) => a.id)).toEqual(['att-keep-1']);
    });
    second.view.unmount();
    clearDraft(NEW_MAKER_DRAFT_KEY);

    const third = await mountWithEditor({ workingDir: '/repo' });
    await act(async () => {
      saveComposerDraft(NEW_MAKER_DRAFT_KEY, {
        text: plainTextToTiptapDoc('Draft before branch conflict'),
        attachments: [sampleAttachment],
      });
    });
    const resolveBtn = await openBranchPopoverAndFind(false, () =>
      screen.queryByRole('button', { name: /Resolve with Agent/i }),
    );
    expect(resolveBtn.isConnected).toBe(true);
    fireEvent.click(resolveBtn);
    await waitFor(() => {
      const text = third.editor.getText();
      expect(text).toContain('src/auth.ts');
      expect(text).toContain('Draft before branch conflict');
      expect(text.indexOf('src/auth.ts')).toBeLessThan(text.indexOf('Draft before branch conflict'));
      expect(getComposerDraft(NEW_MAKER_DRAFT_KEY)?.attachments.map((a) => a.id)).toEqual(['att-keep-1']);
    });
    third.view.unmount();
    clearDraft(NEW_MAKER_DRAFT_KEY);

    setWorktreePreference(true, 'immediate');
    const fourth = await mountWithEditor({ workingDir: '/repo' });
    await act(async () => {
      saveComposerDraft(NEW_MAKER_DRAFT_KEY, {
        text: plainTextToTiptapDoc('Draft before workspace cleanup'),
        attachments: [sampleAttachment],
      });
    });
    const cleanupEntry = await openBranchPopoverAndFind(true, () =>
      screen.queryByTestId('workspace-cleanup-entry'),
    );
    expect(cleanupEntry.isConnected).toBe(true);
    fireEvent.click(cleanupEntry);
    const startCleanupBtn = await screen.findByTestId('start-ai-cleanup-btn');
    expect(startCleanupBtn.isConnected).toBe(true);
    fireEvent.click(startCleanupBtn);
    await waitFor(() => {
      const text = fourth.editor.getText();
      expect(text).toContain('STRICTLY READ-ONLY');
      expect(text).toContain('Draft before workspace cleanup');
      expect(text.indexOf('STRICTLY READ-ONLY')).toBeLessThan(text.indexOf('Draft before workspace cleanup'));
      expect(getComposerDraft(NEW_MAKER_DRAFT_KEY)?.attachments.map((a) => a.id)).toEqual(['att-keep-1']);
    });
  });

  it('keeps quote, mention, and pastedTextChip nodes verbatim and avoids blank paragraphs for empty/attachment-only drafts', async () => {
    const { editor } = await mountWithEditor();
    const [suggestion] = builtinSuggestionButtons();
    const promptBlocks = plainTextToTiptapDoc(suggestion.prompt).content ?? [];

    const quoteNode: JSONContent = {
      type: 'composerQuote',
      attrs: { text: 'quoted snippet', sourcePath: 'src/app.ts', startLine: 10, endLine: 14 },
    };
    const mentionNode: JSONContent = {
      type: 'mentionChip',
      attrs: { kind: 'file', label: 'main.ts', path: 'src/main.ts' },
    };
    const pastedNode: JSONContent = {
      type: 'pastedTextChip',
      attrs: { text: 'line1\nline2', display: 'Pasted text (2 lines)' },
    };

    const richCases: { name: string; doc: JSONContent; expectedTail: JSONContent[] }[] = [
      {
        name: 'quote-only',
        doc: { type: 'doc', content: [{ type: 'paragraph', content: [quoteNode] }] },
        expectedTail: [{ type: 'paragraph', content: [quoteNode] }],
      },
      {
        name: 'quote-plus-text',
        doc: {
          type: 'doc',
          content: [
            { type: 'paragraph', content: [quoteNode] },
            { type: 'paragraph', content: [{ type: 'text', text: 'Follow-up note' }] },
          ],
        },
        expectedTail: [
          { type: 'paragraph', content: [quoteNode] },
          { type: 'paragraph', content: [{ type: 'text', text: 'Follow-up note' }] },
        ],
      },
      {
        name: 'mention',
        doc: {
          type: 'doc',
          content: [{ type: 'paragraph', content: [mentionNode, { type: 'text', text: ' review this' }] }],
        },
        expectedTail: [{ type: 'paragraph', content: [mentionNode, { type: 'text', text: ' review this' }] }],
      },
      {
        name: 'pasted-block',
        doc: { type: 'doc', content: [{ type: 'paragraph', content: [pastedNode] }] },
        expectedTail: [{ type: 'paragraph', content: [pastedNode] }],
      },
    ];

    for (const tc of richCases) {
      await act(async () => {
        saveComposerDraft(NEW_MAKER_DRAFT_KEY, { text: tc.doc, attachments: [] });
      });
      await act(async () => {
        fireEvent.click(suggestion.button);
      });
      const saved = getComposerDraft(NEW_MAKER_DRAFT_KEY);
      expect(saved?.text?.content, tc.name).toEqual([...promptBlocks, ...tc.expectedTail]);
    }

    await act(async () => {
      saveComposerDraft(NEW_MAKER_DRAFT_KEY, {
        text: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '   \t  ' }] }] },
        attachments: [],
      });
    });
    await act(async () => {
      fireEvent.click(suggestion.button);
    });
    expect(getComposerDraft(NEW_MAKER_DRAFT_KEY)?.text?.content).toEqual(promptBlocks);

    await act(async () => {
      saveComposerDraft(NEW_MAKER_DRAFT_KEY, {
        text: null,
        attachments: [sampleAttachment],
        browserComments: [sampleBrowserComment],
      });
    });
    await act(async () => {
      fireEvent.click(suggestion.button);
    });
    const attOnlySaved = getComposerDraft(NEW_MAKER_DRAFT_KEY);
    expect(attOnlySaved?.text?.content).toEqual(promptBlocks);
    expect(attOnlySaved?.attachments.map((a) => a.id)).toEqual(['att-keep-1']);
    expect(attOnlySaved?.browserComments?.map((c) => c.id)).toEqual(['bc-1']);
    expect(editor.getText()).toBe(suggestion.prompt);
  });

  it('preserves leading /skill, /clear, and $plugin text as body while clearing builtInSkillIntent', async () => {
    await mountWithEditor();
    const [suggestion] = builtinSuggestionButtons();

    await act(async () => {
      saveComposerDraft(NEW_MAKER_DRAFT_KEY, {
        text: plainTextToTiptapDoc('/my-skill run diagnostics'),
        attachments: [],
        builtInSkillIntent: { name: 'my-skill', commandName: 'my-skill' },
      });
    });
    expect(getComposerDraft(NEW_MAKER_DRAFT_KEY)?.builtInSkillIntent).toEqual({
      name: 'my-skill',
      commandName: 'my-skill',
    });
    await act(async () => {
      fireEvent.click(suggestion.button);
    });
    const afterSkill = getComposerDraft(NEW_MAKER_DRAFT_KEY);
    expect(afterSkill?.builtInSkillIntent).toBeUndefined();
    expect(afterSkill?.text?.content?.[0]?.content?.[0]?.text).toBe(suggestion.prompt);
    expect(afterSkill?.text?.content?.at(-1)?.content?.[0]?.text).toBe('/my-skill run diagnostics');

    for (const cmdText of ['/clear', '$repromail check inbox']) {
      await act(async () => {
        saveComposerDraft(NEW_MAKER_DRAFT_KEY, {
          text: plainTextToTiptapDoc(cmdText),
          attachments: [],
        });
      });
      await act(async () => {
        fireEvent.click(suggestion.button);
      });
      const after = getComposerDraft(NEW_MAKER_DRAFT_KEY);
      expect(after?.builtInSkillIntent).toBeUndefined();
      expect(after?.text?.content?.[0]?.content?.[0]?.text).toBe(suggestion.prompt);
      expect(after?.text?.content?.at(-1)?.content?.[0]?.text).toBe(cmdText);
    }
  });

  it('replaces unedited consecutive suggestions, preserves edited ones, deduplicates repeat clicks, and handles ordered-list prompts after editor flush', async () => {
    setWorktreePreference(true, 'immediate');
    const { editor } = await mountWithEditor({ workingDir: '/repo' });
    const [sugA, sugB] = builtinSuggestionButtons();
    expect(sugA && sugB).toBeTruthy();

    await act(async () => {
      saveComposerDraft(NEW_MAKER_DRAFT_KEY, {
        text: plainTextToTiptapDoc('Original user note'),
        attachments: [],
      });
    });

    await act(async () => { fireEvent.click(sugA.button); });
    expect(getComposerDraft(NEW_MAKER_DRAFT_KEY)?.text?.content?.map((n) => n.content?.[0]?.text)).toEqual([
      sugA.prompt,
      'Original user note',
    ]);

    await act(async () => { fireEvent.click(sugB.button); });
    expect(getComposerDraft(NEW_MAKER_DRAFT_KEY)?.text?.content?.map((n) => n.content?.[0]?.text)).toEqual([
      sugB.prompt,
      'Original user note',
    ]);

    await act(async () => { fireEvent.click(sugB.button); });
    expect(getComposerDraft(NEW_MAKER_DRAFT_KEY)?.text?.content?.map((n) => n.content?.[0]?.text)).toEqual([
      sugB.prompt,
      'Original user note',
    ]);

    await act(async () => {
      editor.view.dispatch(editor.state.tr.insertText('edited ', 1));
    });
    await act(async () => { fireEvent.click(sugA.button); });
    expect(getComposerDraft(NEW_MAKER_DRAFT_KEY)?.text?.content?.map((n) => n.content?.[0]?.text)).toEqual([
      sugA.prompt,
      `edited ${sugB.prompt}`,
      'Original user note',
    ]);

    const cleanupEntry = await openBranchPopoverAndFind(true, () =>
      screen.queryByTestId('workspace-cleanup-entry'),
    );
    expect(cleanupEntry.isConnected).toBe(true);
    fireEvent.click(cleanupEntry);
    const startCleanupBtn = await screen.findByTestId('start-ai-cleanup-btn');
    expect(startCleanupBtn.isConnected).toBe(true);
    fireEvent.click(startCleanupBtn);
    await waitFor(() => expect(editor.getText()).toContain('STRICTLY READ-ONLY'));
    await act(async () => {
      const endPos = editor.state.doc.content.size - 1;
      editor.view.dispatch(editor.state.tr.insertText(' +tail', endPos));
    });
    await act(async () => { fireEvent.click(sugB.button); });
    const afterReplaceList = getComposerDraft(NEW_MAKER_DRAFT_KEY)?.text?.content ?? [];
    expect(afterReplaceList[0]?.content?.[0]?.text).toBe(sugB.prompt);
    expect(JSON.stringify(afterReplaceList)).not.toContain('STRICTLY READ-ONLY');
    expect(JSON.stringify(afterReplaceList)).toContain('Original user note +tail');
  });

  it.each([false, true])('keeps manually retyped suggestion text before the draft flush (with a second paragraph: %s)', async (withSecondParagraph) => {
    const { editor } = await mountWithEditor();
    const [first, next] = builtinSuggestionButtons();
    expect(first && next).toBeTruthy();

    await act(async () => { fireEvent.click(first.button); });
    expect(editor.getText()).toBe(first.prompt);

    await act(async () => {
      editor.commands.clearContent();
      expect(editor.getText()).toBe('');
      editor.commands.insertContent(first.prompt);
      if (withSecondParagraph) {
        editor.commands.splitBlock();
        editor.commands.insertContent('My additional note');
      }
      fireEvent.click(next.button);
    });

    expect(getComposerDraft(NEW_MAKER_DRAFT_KEY)?.text?.content?.map((block) => block.content?.[0]?.text)).toEqual([
      next.prompt,
      first.prompt,
      ...(withSecondParagraph ? ['My additional note'] : []),
    ]);
  });

  it('scopes suggestion drafts per device key across local -> remote -> local and replaces moved prior suggestions without stacking', async () => {
    const first = await mountWithEditor();
    const remoteKey = remoteNewMakerDraftKey('remote-dev');
    const [sugA, sugB] = builtinSuggestionButtons();
    expect(sugA && sugB).toBeTruthy();

    await act(async () => {
      saveComposerDraft(NEW_MAKER_DRAFT_KEY, {
        text: plainTextToTiptapDoc('Local draft note'),
        attachments: [],
      });
    });
    await act(async () => { fireEvent.click(sugA.button); });
    const localAfterA = getComposerDraft(NEW_MAKER_DRAFT_KEY)?.text;
    expect(localAfterA?.content?.map((n) => n.content?.[0]?.text)).toEqual([sugA.prompt, 'Local draft note']);

    await act(async () => {
      patchDraft({ deviceLinkDeviceId: 'remote-dev', deviceLinkDeviceName: 'Office' });
    });
    await screen.findByText(/New session on Office/);
    await act(async () => {
      saveComposerDraft(NEW_MAKER_DRAFT_KEY, {
        text: localAfterA ?? null,
        attachments: [],
      });
      saveComposerDraft(remoteKey, {
        text: plainTextToTiptapDoc('Remote draft note'),
        attachments: [],
      });
    });
    const [remoteSugB] = builtinSuggestionButtons();
    await act(async () => { fireEvent.click(remoteSugB.button); });

    expect(getComposerDraft(remoteKey)?.text?.content?.map((n) => n.content?.[0]?.text)).toEqual([
      remoteSugB.prompt,
      'Remote draft note',
    ]);
    expect(getComposerDraft(NEW_MAKER_DRAFT_KEY)?.text).toEqual(localAfterA);

    await act(async () => {
      applyLocalBuiltinDraftRoute('codex', { model: 'gpt-5.4', providerId: null });
    });
    await waitFor(() => expect(screen.queryByText(/New session on Office/)).toBeNull());
    const [localSugC] = builtinSuggestionButtons();
    await act(async () => { fireEvent.click(localSugC.button); });
    expect(getComposerDraft(NEW_MAKER_DRAFT_KEY)?.text?.content?.map((n) => n.content?.[0]?.text)).toEqual([
      localSugC.prompt,
      'Local draft note',
    ]);
    first.view.unmount();
    clearDraft(NEW_MAKER_DRAFT_KEY);
    clearDraft(remoteKey);

    await mountWithEditor();
    const [movedSugA] = builtinSuggestionButtons();
    await act(async () => {
      saveComposerDraft(NEW_MAKER_DRAFT_KEY, {
        text: plainTextToTiptapDoc('Local moved note'),
        attachments: [],
      });
    });
    await act(async () => { fireEvent.click(movedSugA.button); });
    expect(getComposerDraft(NEW_MAKER_DRAFT_KEY)?.text?.content?.map((n) => n.content?.[0]?.text)).toEqual([
      movedSugA.prompt,
      'Local moved note',
    ]);
    await act(async () => {
      patchDraft({ deviceLinkDeviceId: 'remote-dev', deviceLinkDeviceName: 'Office' });
    });
    await screen.findByText(/New session on Office/);
    expect(getComposerDraft(NEW_MAKER_DRAFT_KEY)).toBeUndefined();
    const [movedSugB] = builtinSuggestionButtons();
    await act(async () => { fireEvent.click(movedSugB.button); });
    expect(getComposerDraft(remoteKey)?.text?.content?.map((n) => n.content?.[0]?.text)).toEqual([
      movedSugB.prompt,
      'Local moved note',
    ]);
  });

  it('replaces unedited prior suggestions after leaving and returning to the new-task route', async () => {
    const first = await mountWithEditor();
    const [sugA] = builtinSuggestionButtons();
    await act(async () => {
      saveComposerDraft(NEW_MAKER_DRAFT_KEY, {
        text: plainTextToTiptapDoc('Note kept across leave'),
        attachments: [],
      });
    });
    await act(async () => { fireEvent.click(sugA.button); });
    expect(getComposerDraft(NEW_MAKER_DRAFT_KEY)?.text?.content?.map((n) => n.content?.[0]?.text)).toEqual([
      sugA.prompt,
      'Note kept across leave',
    ]);
    first.view.unmount();

    const second = await mountWithEditor();
    const [sugB] = builtinSuggestionButtons();
    await act(async () => { fireEvent.click(sugB.button); });
    expect(getComposerDraft(NEW_MAKER_DRAFT_KEY)?.text?.content?.map((n) => n.content?.[0]?.text)).toEqual([
      sugB.prompt,
      'Note kept across leave',
    ]);
    second.view.unmount();
    clearDraft(NEW_MAKER_DRAFT_KEY);

    const third = await mountWithEditor();
    const [emptySugA] = builtinSuggestionButtons();
    await act(async () => { fireEvent.click(emptySugA.button); });
    third.view.unmount();

    await mountWithEditor();
    const [emptySugB] = builtinSuggestionButtons();
    await act(async () => { fireEvent.click(emptySugB.button); });
    expect(getComposerDraft(NEW_MAKER_DRAFT_KEY)?.text?.content?.map((n) => n.content?.[0]?.text)).toEqual([
      emptySugB.prompt,
    ]);
  });


  it('replaces unedited bullet-list plugin suggestions after leaving and returning or appending text', async () => {
    const bulletPrompt = 'Digest my day:\n- unread mail\n- today meetings';
    fixtureGhosts = [pluginGhost];
    fixtureRecommendations = {
      ...pluginRecs,
      sources: [
        {
          ...pluginRecs.sources[0],
          items: [{ id: 'digest', label: 'Digest my day', prompt: bulletPrompt }],
        },
      ],
    };

    const first = await mountWithEditor();
    await act(async () => {
      saveComposerDraft(NEW_MAKER_DRAFT_KEY, {
        text: plainTextToTiptapDoc('Note kept across leave'),
        attachments: [],
      });
    });
    const pluginBtn = await screen.findByTestId('home-suggestion-plugin:repro-mail:digest');
    await act(async () => { fireEvent.click(pluginBtn); });
    await waitFor(() => {
      expect(first.editor.getText()).toContain('$repromail Digest my day:');
      expect(first.editor.getText()).toContain('Note kept across leave');
    });
    first.view.unmount();

    const second = await mountWithEditor();
    const [sugAfterLeave] = builtinSuggestionButtons();
    await act(async () => { fireEvent.click(sugAfterLeave.button); });
    await waitFor(() => {
      const text = second.editor.getText();
      expect(text).toContain(sugAfterLeave.prompt);
      expect(text).toContain('Note kept across leave');
      expect(text).not.toContain('Digest my day');
      expect(text).not.toContain('unread mail');
    });
    second.view.unmount();
    clearDraft(NEW_MAKER_DRAFT_KEY);

    const third = await mountWithEditor();
    const pluginBtnAgain = await screen.findByTestId('home-suggestion-plugin:repro-mail:digest');
    await act(async () => { fireEvent.click(pluginBtnAgain); });
    await waitFor(() => expect(third.editor.getText()).toContain('$repromail Digest my day:'));
    await act(async () => {
      third.editor.commands.insertContentAt(third.editor.state.doc.content.size, {
        type: 'paragraph',
        content: [{ type: 'text', text: 'my note' }],
      });
    });
    const [sugAfterAppend] = builtinSuggestionButtons();
    await act(async () => { fireEvent.click(sugAfterAppend.button); });
    await waitFor(() => {
      const text = third.editor.getText();
      expect(text).toContain(sugAfterAppend.prompt);
      expect(text).toContain('my note');
      expect(text).not.toContain('Digest my day');
      expect(text).not.toContain('unread mail');
    });
  });

  it('preserves voice dictation marker while dictated text remains and clears it when no user text remains under StrictMode', async () => {
    await mountWithEditor({ strictMode: true });
    const [sugA, sugB] = builtinSuggestionButtons();

    await act(async () => {
      saveComposerDraft(NEW_MAKER_DRAFT_KEY, {
        text: plainTextToTiptapDoc('Dictated voice text'),
        attachments: [],
      });
      markComposerVoiceDictation(NEW_MAKER_DRAFT_KEY);
    });
    await act(async () => { fireEvent.click(sugA.button); });
    expect(getComposerDraft(NEW_MAKER_DRAFT_KEY)?.text?.content?.map((n) => n.content?.[0]?.text)).toEqual([
      sugA.prompt,
      'Dictated voice text',
    ]);
    expect(hasComposerVoiceDictation(NEW_MAKER_DRAFT_KEY)).toBe(true);

    await act(async () => { fireEvent.click(sugB.button); });
    expect(getComposerDraft(NEW_MAKER_DRAFT_KEY)?.text?.content?.map((n) => n.content?.[0]?.text)).toEqual([
      sugB.prompt,
      'Dictated voice text',
    ]);
    expect(hasComposerVoiceDictation(NEW_MAKER_DRAFT_KEY)).toBe(true);

    await act(async () => {
      clearDraft(NEW_MAKER_DRAFT_KEY);
      markComposerVoiceDictation(NEW_MAKER_DRAFT_KEY);
    });
    await act(async () => { fireEvent.click(sugA.button); });
    expect(getComposerDraft(NEW_MAKER_DRAFT_KEY)?.text?.content?.map((n) => n.content?.[0]?.text)).toEqual([
      sugA.prompt,
    ]);
    expect(hasComposerVoiceDictation(NEW_MAKER_DRAFT_KEY)).toBe(false);

    await act(async () => {
      markComposerVoiceDictation(NEW_MAKER_DRAFT_KEY);
    });
    await act(async () => { fireEvent.click(sugB.button); });
    expect(getComposerDraft(NEW_MAKER_DRAFT_KEY)?.text?.content?.map((n) => n.content?.[0]?.text)).toEqual([
      sugB.prompt,
    ]);
    expect(hasComposerVoiceDictation(NEW_MAKER_DRAFT_KEY)).toBe(false);
  });

  it('fills once on plugin install return and works cleanly under React StrictMode', async () => {
    await act(async () => {
      saveComposerDraft(NEW_MAKER_DRAFT_KEY, {
        text: plainTextToTiptapDoc('Draft written before plugin setup'),
        attachments: [sampleAttachment],
      });
    });
    const targetKey = JSON.stringify([null, null, false]);
    const nonce = startPendingPluginSuggestion({
      suggestion: {
        id: 'plugin:repro-mail:inbox',
        category: 'email',
        label: 'Summarize today mail',
        prompt: 'Summarize my unread emails from today',
        pluginId: 'repro-mail',
        taskId: 'inbox',
        ownerId: owner,
      },
      ownerId: owner,
      targetKey,
      workingDir: null,
    });
    readyPendingPluginSuggestion(nonce, owner, 'repro-mail');

    const { editor } = await mountWithEditor({
      strictMode: true,
      withPlugin: true,
      routeState: { pluginSuggestionNonce: nonce },
    });
    await waitFor(() => {
      expect(editor.getText()).toContain('$repromail Summarize my unread emails from today');
    });
    const saved = getComposerDraft(NEW_MAKER_DRAFT_KEY);
    expect(saved?.text?.content?.map((n) => n.content?.[0]?.text)).toEqual([
      '$repromail Summarize my unread emails from today',
      'Draft written before plugin setup',
    ]);
    expect(saved?.attachments.map((a) => a.id)).toEqual(['att-keep-1']);

    const [sugA, sugB] = builtinSuggestionButtons();
    await act(async () => { fireEvent.click(sugA.button); });
    expect(getComposerDraft(NEW_MAKER_DRAFT_KEY)?.text?.content?.map((n) => n.content?.[0]?.text)).toEqual([
      sugA.prompt,
      'Draft written before plugin setup',
    ]);
    await act(async () => { fireEvent.click(sugB.button); });
    expect(getComposerDraft(NEW_MAKER_DRAFT_KEY)?.text?.content?.map((n) => n.content?.[0]?.text)).toEqual([
      sugB.prompt,
      'Draft written before plugin setup',
    ]);
  });
});

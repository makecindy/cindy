/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { Link, MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { __resetInstalledGhostsStoreForTest } from '@/cindy-brain/useInstalledGhosts';
import { ChatInput } from '@/components/new-chat/ChatInput';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { NEW_MAKER_DRAFT_KEY } from '@/features/cc-agent/newMakerDraftKeys';
import { useAttachments } from '@/hooks/useAttachments';
import { clearDraft, getDraft, plainTextToTiptapDoc, saveDraft } from '@/lib/composerDraftStore';
import type { BrowserCommentDraftItem } from '@/lib/browserComments';
import type { AttachedFile } from '@/lib/fileTypes';
import { invalidateSlashCommandCache } from '@/lib/slashCommands';
import { patchDraft, resetDraftWorkspaceTargets } from '@/state/newMakerDraft';
import { resetPluginCatalogMemoryForTest } from '../lib/pluginCatalogMemory';
import { GhostPluginPage } from '../GhostPluginPage';

const { auth, translation } = vi.hoisted(() => ({
  auth: {
    user: { membershipKind: 'personal' },
    isAuthenticated: false,
    mode: 'local',
    dataOwnerId: 'create-draft-owner',
    dataOwnerGeneration: 0,
  },
  translation: {
    t: (key: string) => key,
    i18n: { language: 'en', resolvedLanguage: 'en' },
  },
}));

vi.mock('@/contexts/AuthContext', async (original) => ({
  ...(await original<typeof import('@/contexts/AuthContext')>()),
  useAuth: () => auth,
  useOptionalAuthUser: () => null,
  useOptionalDataOwnerGeneration: () => 0,
}));
vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => translation,
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn() }),
  useOptionalConfirmDialog: () => ({ confirm: vi.fn() }),
}));
vi.mock('../useCatalogDevice', async (original) => ({
  ...(await original<typeof import('../useCatalogDevice')>()),
  CatalogDeviceScope: ({ children }: { children: (...args: unknown[]) => ReactNode }) =>
    children(null, false, 1, {
      selected: null,
      onSelect: vi.fn(),
      directory: { candidates: [], target: undefined, online: false, relayOnline: false },
    }),
}));
vi.mock('@/components/new-chat/ModelSelector', async (original) => ({
  ...(await original<typeof import('@/components/new-chat/ModelSelector')>()),
  ModelSelector: () => null,
}));
vi.mock('@/components/new-chat/ExtraDirsButton', () => ({ ExtraDirsButton: () => null }));
vi.mock('@/components/new-chat/PermissionSelector', () => ({ PermissionSelector: () => null }));
vi.mock('@/components/new-chat/SlashCommandPalette', () => ({ SlashCommandPalette: () => null }));
vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({ providers: [], providerOrder: [], loading: false }),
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
vi.mock('@/hooks/useSshCodexProviders', () => ({
  useSshCodexProviders: () => ({ providers: [], status: 'ready', refresh: () => {} }),
}));

const unsentText = 'Summarize the attached quarterly report';
const attachment: AttachedFile = {
  id: 'quarterly-report',
  name: 'quarterly-report.pdf',
  path: '/fixture/quarterly-report.pdf',
  ext: '.pdf',
  size: 2048,
  category: 'pdf',
  mimeType: 'application/pdf',
};
const creator = {
  kind: 'agent-skill',
  source: 'skill',
  name: 'cindy-plugin-creator',
  runtimeCommandName: 'cindy:cindy-plugin-creator',
  builtIn: true,
};

function createElectronApi(overrides: Record<string, unknown> = {}): typeof window.electronAPI {
  const values: Record<string, unknown> = {
    platform: 'darwin',
    hostClientMode: false,
    modelAccess: undefined,
    then: undefined,
    listDesktopCommands: async () => ({ success: true, commands: [] }),
    listAgentCommands: async () => ({ success: true, commands: [] }),
    listAgentSkills: async () => ({ success: true, skills: [creator] }),
    listSync: () => ({ ghosts: [] }),
    recentUsageSync: () => ({ ids: [] }),
    legacyRecoveryStatus: async () => ({ state: 'none' }),
    loadSnapshot: () => ({ hiddenMainViewGhostIds: [], dataOwnerId: null, ownerGeneration: 0 }),
    getDataSnapshot: () => { throw new Error('test bridge unavailable'); },
    getMicrophonePermissionCached: () => ({ ok: true, status: 'granted' }),
    recommendations: async () => [],
    snapshot: async () => ({
      items: [], unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [],
    }),
    query: async () => ({
      items: [], unavailableReason: null, customSourceNames: [], unavailableCustomSourceNames: [],
      nextCursor: null, counts: { all: 0, public: 0, organization: 0, personal: 0, custom: 0 },
    }),
    ...overrides,
  };
  const api: Record<string, unknown> = new Proxy({}, {
    get: (_target, key) => {
      const name = String(key);
      if (name in values) return values[name];
      if (name.startsWith('on')) return () => () => {};
      return new Proxy(() => Promise.resolve(undefined), { get: (_fn, nested) => api[String(nested)] });
    },
  });
  return api as unknown as typeof window.electronAPI;
}

function NewTaskComposer() {
  const attachmentState = useAttachments(undefined, NEW_MAKER_DRAFT_KEY);
  const navigate = useNavigate();
  return (
    <>
      <button type="button" onClick={() => navigate('/plugins')}>Open plugins</button>
      <ChatInput
        sessionId={undefined}
        draftKey={NEW_MAKER_DRAFT_KEY}
        attachmentState={attachmentState}
        runtimeAgentKind="claude-code"
        vendorKey="cc"
        showFolderPicker={false}
        hideRuntimeControls
        disableAutofocus
        onSend={vi.fn()}
      />
    </>
  );
}

function visibleDraft() {
  return {
    hasUnsentText: document.querySelector('.ProseMirror')?.textContent?.includes(unsentText) ?? false,
    hasAttachment: screen.queryAllByText(/quarterly-report/).length > 0,
  };
}

async function triggerCreateWithCindy() {
  fireEvent.keyDown(
    await screen.findByRole('button', { name: 'settings.ghosts.page.addPluginAria' }),
    { key: 'ArrowDown' },
  );
  fireEvent.click(await screen.findByRole('menuitem', { name: 'settings.ghosts.page.createWithCindy' }));
}

function renderPluginPage() {
  render(
    <MemoryRouter initialEntries={['/plugins']}>
      <Routes>
        <Route path="/cc-agent/new" element={<Link to="/plugins">Back to plugins</Link>} />
        <Route path="/plugins" element={<GhostPluginPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

const findNewTask = () => screen.findByRole('link', { name: 'Back to plugins' });
const commandBlock = plainTextToTiptapDoc('/cindy-plugin-creator settings.ghosts.page.createPrompt').content![0];

let rangeRectDescriptor: PropertyDescriptor | undefined;

beforeEach(() => {
  rangeRectDescriptor = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects');
  Object.defineProperty(Range.prototype, 'getClientRects', {
    configurable: true,
    value() {
      return [{ top: 0, bottom: 1, left: 0, right: 1 }];
    },
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollIntoView = vi.fn();
  setDataOwnerGeneration('create-draft-owner', 0);
  vi.stubGlobal('electronAPI', createElectronApi());
  resetPluginCatalogMemoryForTest();
  __resetInstalledGhostsStoreForTest();
  invalidateSlashCommandCache();
  patchDraft({ vendor: 'cc' });
});

afterEach(() => {
  cleanup();
  if (rangeRectDescriptor) {
    Object.defineProperty(Range.prototype, 'getClientRects', rangeRectDescriptor);
  } else {
    delete (Range.prototype as { getClientRects?: unknown }).getClientRects;
  }
  rangeRectDescriptor = undefined;
  clearDraft(NEW_MAKER_DRAFT_KEY);
  setDataOwnerGeneration(null, 0);
  resetDraftWorkspaceTargets();
  __resetInstalledGhostsStoreForTest();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('keeps the unsent new-task text and attachment when creating a plugin with Cindy', async () => {
  saveDraft(NEW_MAKER_DRAFT_KEY, { text: plainTextToTiptapDoc(unsentText), attachments: [attachment] });
  render(
    <MemoryRouter initialEntries={['/cc-agent/new']}>
      <Routes>
        <Route path="/cc-agent/new" element={<NewTaskComposer />} />
        <Route path="/plugins" element={<GhostPluginPage />} />
      </Routes>
    </MemoryRouter>,
  );
  await waitFor(() => expect(visibleDraft()).toEqual({ hasUnsentText: true, hasAttachment: true }));

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Open plugins' })); });
  await triggerCreateWithCindy();

  await waitFor(() => expect(document.querySelector('.ProseMirror')?.textContent)
    .toContain('/cindy-plugin-creator settings.ghosts.page.createPrompt'));
  expect(visibleDraft()).toEqual({ hasUnsentText: true, hasAttachment: true });
});

it('keeps mentions, quotes, lists and page comments in place below the command', async () => {
  const text = {
    type: 'doc',
    content: [
      { type: 'composerQuote', attrs: { id: 'quote-1', text: 'Quoted reply' } },
      { type: 'paragraph', content: [
        { type: 'text', text: 'Compare ' },
        { type: 'mentionChip', attrs: { id: 'src/report.ts', label: 'report.ts' } },
      ] },
      { type: 'bulletList', content: [
        { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'First' }] }] },
      ] },
    ],
  };
  const browserComments = [{ id: 'comment-1' }] as unknown as BrowserCommentDraftItem[];
  saveDraft(NEW_MAKER_DRAFT_KEY, { text, attachments: [attachment], browserComments });
  renderPluginPage();

  await triggerCreateWithCindy();
  await findNewTask();

  const draft = getDraft(NEW_MAKER_DRAFT_KEY)!;
  expect(draft.text?.content).toEqual([commandBlock, ...text.content]);
  expect(draft.attachments).toEqual([attachment]);
  expect(draft.browserComments).toEqual(browserComments);
});

it('adds no blank line when the draft only has attachments', async () => {
  saveDraft(NEW_MAKER_DRAFT_KEY, {
    text: { type: 'doc', content: [{ type: 'paragraph' }] },
    attachments: [attachment],
  });
  renderPluginPage();

  await triggerCreateWithCindy();
  await findNewTask();

  const draft = getDraft(NEW_MAKER_DRAFT_KEY)!;
  expect(draft.text?.content).toEqual([commandBlock]);
  expect(draft.attachments).toEqual([attachment]);
});

it('keeps the edited command when Create with Cindy is clicked again', async () => {
  saveDraft(NEW_MAKER_DRAFT_KEY, { text: plainTextToTiptapDoc(unsentText), attachments: [attachment] });
  renderPluginPage();
  await triggerCreateWithCindy();
  const link = await findNewTask();

  const edited = plainTextToTiptapDoc(`/cindy-plugin-creator Build a timer\n${unsentText}`);
  saveDraft(NEW_MAKER_DRAFT_KEY, { ...getDraft(NEW_MAKER_DRAFT_KEY)!, text: edited, focusAtEnd: false });
  fireEvent.click(link);
  await triggerCreateWithCindy();
  await findNewTask();

  expect(getDraft(NEW_MAKER_DRAFT_KEY)).toMatchObject({
    text: edited,
    attachments: [attachment],
    builtInSkillIntent: { name: 'cindy-plugin-creator', commandName: 'cindy-plugin-creator' },
    focusAtEnd: true,
  });
});

it.each(['cindy-plugin-creator', 'cindy:cindy-plugin-creator'])('does not add a second command when a restored draft starts with /%s', async (name) => {
  const restored = plainTextToTiptapDoc(`/${name} Build a timer\n${unsentText}`);
  saveDraft(NEW_MAKER_DRAFT_KEY, { text: restored, attachments: [] });
  renderPluginPage();

  await triggerCreateWithCindy();
  await findNewTask();

  expect(getDraft(NEW_MAKER_DRAFT_KEY)).toMatchObject({
    text: restored,
    builtInSkillIntent: { name: 'cindy-plugin-creator', commandName: name },
  });
});

it('reads the latest draft after commands finish loading', async () => {
  const skills = Promise.withResolvers<{ success: true; skills: typeof creator[] }>();
  vi.stubGlobal('electronAPI', createElectronApi({ listAgentSkills: () => skills.promise }));
  renderPluginPage();

  await triggerCreateWithCindy();
  const latest = plainTextToTiptapDoc(unsentText);
  saveDraft(NEW_MAKER_DRAFT_KEY, { text: latest, attachments: [attachment] });
  await act(async () => { skills.resolve({ success: true, skills: [creator] }); });
  await findNewTask();

  const draft = getDraft(NEW_MAKER_DRAFT_KEY)!;
  expect(draft.text?.content).toEqual([commandBlock, ...latest.content!]);
  expect(draft.attachments).toEqual([attachment]);
});

it('does not write the draft or navigate if the account switches while commands are loading', async () => {
  const skills = Promise.withResolvers<{ success: true; skills: typeof creator[] }>();
  vi.stubGlobal('electronAPI', createElectronApi({ listAgentSkills: () => skills.promise }));
  renderPluginPage();

  await triggerCreateWithCindy();
  setDataOwnerGeneration('other-account', 1);
  await act(async () => { skills.resolve({ success: true, skills: [creator] }); });

  expect(getDraft(NEW_MAKER_DRAFT_KEY)).toBeUndefined();
  expect(screen.queryByRole('link', { name: 'Back to plugins' })).toBeNull();
});

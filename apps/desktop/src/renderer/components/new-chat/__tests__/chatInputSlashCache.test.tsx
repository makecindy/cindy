// @vitest-environment jsdom
import { Profiler } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import type { Editor } from '@tiptap/react';
import type { ProviderView } from '@cindy/model-providers';
import { sshNativeCodexProvider, sshModel } from '@/features/cc-agent/__tests__/sshModelFixtures';
import type { CompanionCloudSnapshot } from '../../../../shared/companionCloud';
import type { PiPackageCommandRuntimeStatus } from '../../../../shared/piPackages';
import type { UnifiedCommand } from '@/lib/slashCommands';
import { invalidateSlashCommandCache } from '@/lib/slashCommands';
import * as makeCommands from '@/lib/cindyMakeCommand';
import { getSlashCommandRoster } from '../SlashCommandDecoration';
import { ChatInput } from '../ChatInput';
import type { SlashCommandPalette } from '../SlashCommandPalette';
import { useAttachments } from '@/hooks/useAttachments';
import { clearDraft, getDraft, plainTextToTiptapDoc, saveDraft, setComposerDraftOwner } from '@/lib/composerDraftStore';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

vi.mock('@cindy/maker-shared/cindy-make-feature', async (original) => ({
  ...await original<typeof import('@cindy/maker-shared/cindy-make-feature')>(),
  CINDY_MAKE_ENABLED: true,
}));
vi.mock('@/components/cindy-make/CindyMakePreflightDialog', () => ({
  CindyMakePreflightDialog: ({ onOpenChange }: { onOpenChange: (open: boolean, result?: 'created') => void }) => (
    <div>
      <button onClick={() => onOpenChange(false)}>cancel make</button>
      <button onClick={() => onOpenChange(false, 'created')}>create make</button>
    </div>
  ),
}));

const h = vi.hoisted(() => ({
  t: (key: string) => key,
  editor: null as Editor | null,
  platform: 'darwin' as 'darwin' | 'win32',
  listDesktopCommands: vi.fn(),
  listAgentCommands: vi.fn(),
  listAgentSkills: vi.fn(),
  skillhubListeners: new Set<() => void>(),
  piPackagesListeners: new Set<() => void>(),
  ghostsListeners: new Set<(payload: { rosterChanged?: boolean }) => void>(),
  paletteRenders: [] as Array<{ query: string; commands: string[] }>,
  localProviders: [] as ProviderView[],
  cloud: { enabled: false, selfDeviceId: 'local', humanActorId: null, actors: [], demotedBotIds: [] } as CompanionCloudSnapshot,
}));

vi.mock('@/features/bots/botStore', async (original) => ({
  ...await original<typeof import('@/features/bots/botStore')>(),
  useBotProfiles: () => [],
}));
vi.mock('@/features/bots/companionCloudStore', async (original) => ({
  ...await original<typeof import('@/features/bots/companionCloudStore')>(),
  useCompanionCloud: () => h.cloud,
}));
vi.mock('react-i18next', async (original) => ({
  ...await original<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: h.t, i18n: { language: 'en', resolvedLanguage: 'en' } }),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn() }),
  useOptionalConfirmDialog: () => ({ confirm: vi.fn() }),
}));
vi.mock('../ModelSelector', async (original) => ({
  ...await original<typeof import('../ModelSelector')>(),
  ModelSelector: () => <button data-testid="model-selector" />,
}));
vi.mock('../ExtraDirsButton', () => ({ ExtraDirsButton: () => null }));
vi.mock('../PermissionSelector', () => ({ PermissionSelector: () => null }));
vi.mock('../NewGoalDialog', () => ({ NewGoalDialog: () => null }));
vi.mock('../FolderPickerPopover', () => ({ FolderPickerPopover: () => null, addRecentFolder: vi.fn() }));
vi.mock('../AtMentionPanel', () => ({ AtMentionPanel: () => null }));
vi.mock('../SlashCommandPalette', () => ({
  SlashCommandPalette: (props: ComponentProps<typeof SlashCommandPalette>) => {
    h.paletteRenders.push({
      query: props.query,
      commands: props.commands.map((c) => c.name),
    });
    return (
      <div
        data-testid="slash-palette"
        data-query={props.query}
        data-commands={props.commands.map((c) => c.name).join(',')}
      >
        {props.commands.map((cmd) => (
          <button key={cmd.name} type="button" onClick={() => props.onSelect(cmd)}>
            {cmd.name}
          </button>
        ))}
      </div>
    );
  },
}));
vi.mock('@/voice-input/VoiceInputPointerHintLayer', () => ({
  VoiceInputPointerHintLayer: ({ children }: { children: import('react').ReactNode }) => <>{children}</>,
}));
vi.mock('@/voice-input/VoiceInputStatusNotice', () => ({ VoiceInputStatusNotice: () => null }));
vi.mock('@/voice-input/useVoiceInput', () => ({
  useVoiceInput: (editor: Editor | null) => {
    if (editor) h.editor = editor;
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
    };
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
  ...await original<typeof import('@/hooks/useAgentCapabilities')>(),
  useAgentCapabilities: () => ({
    capabilities: { planMode: { supported: true } },
    loading: false,
  }),
}));
vi.mock('@/hooks/useSshCodexProviders', () => ({
  useSshCodexProviders: () => ({ providers: [], status: 'ready', refresh: () => {} }),
}));

function makeSkill(name: string): UnifiedCommand {
  return { kind: 'agent-skill', name, source: 'skill', scope: 'repo', description: `Skill ${name}` };
}

function makeElectronApi() {
  const noOp = () => {};
  const proxy: Record<string, unknown> = new Proxy({}, {
    get: (_obj, key) => {
      if (key === 'platform') return h.platform;
      if (key === 'hostClientMode') return false;
      if (key === 'modelAccess') return undefined;
      if (key === 'then') return undefined;
      if (key === 'listDesktopCommands') return h.listDesktopCommands;
      if (key === 'listAgentCommands') return h.listAgentCommands;
      if (key === 'listAgentSkills') return h.listAgentSkills;
      if (key === 'onLocalStateChanged') {
        return (cb: () => void) => {
          h.skillhubListeners.add(cb);
          return () => h.skillhubListeners.delete(cb);
        };
      }
      if (key === 'onPiPackagesChanged') {
        return (cb: () => void) => {
          h.piPackagesListeners.add(cb);
          return () => h.piPackagesListeners.delete(cb);
        };
      }
      if (key === 'onChanged') {
        return (cb: (payload: { rosterChanged?: boolean }) => void) => {
          h.ghostsListeners.add(cb);
          return () => h.ghostsListeners.delete(cb);
        };
      }
      if (key === 'listSync') return () => ({ ghosts: [] });
      if (key === 'getDataSnapshot') return () => { throw new Error('test bridge unavailable'); };
      if (key === 'getMicrophonePermissionCached') return () => ({ ok: true, status: 'granted' });
      if (String(key).startsWith('on')) return () => noOp;
      return new Proxy(() => Promise.resolve(undefined), { get: (_fn, nested) => proxy[String(nested)] });
    },
  });
  return proxy;
}

describe('ChatInput local slash command cache, SWR disk refresh, and IME safety', () => {
  beforeEach(() => {
    h.editor = null;
    h.platform = 'darwin';
    h.paletteRenders = [];
    h.skillhubListeners.clear();
    h.piPackagesListeners.clear();
    h.ghostsListeners.clear();
    h.listDesktopCommands.mockReset().mockResolvedValue({
      success: true,
      commands: [{ kind: 'desktop', name: 'clear', description: 'Clear' }],
    });
    h.listAgentCommands.mockReset().mockResolvedValue({
      success: true,
      commands: [{ kind: 'agent-builtin', name: 'compact', description: 'Compact' }],
    });
    h.listAgentSkills.mockReset().mockImplementation(async (_kind: string, params?: { workingDir?: string; sessionId?: string }) => {
      if (params?.sessionId === 'sess-a2') {
        return { success: true, skills: [makeSkill('alpha-a2-only')] };
      }
      if (params?.workingDir === '/proj/alpha') {
        return { success: true, skills: [makeSkill('alpha-deploy')] };
      }
      if (params?.workingDir === '/proj/beta') {
        return { success: true, skills: [makeSkill('beta-lint')] };
      }
      return { success: true, skills: [] };
    });
    setDataOwnerGeneration('cache-suite-user');
    setComposerDraftOwner('cache-suite-user');
    window.electronAPI = makeElectronApi() as unknown as typeof window.electronAPI;
    invalidateSlashCommandCache();
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  });

  afterEach(() => {
    cleanup();
    clearDraft('sess-a1');
    clearDraft('sess-a2');
    clearDraft('sess-b1');
    clearDraft('sess-c1');
    setDataOwnerGeneration(null);
    setComposerDraftOwner(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function ComposerHost({
    props,
    onCommit,
  }: {
    props: Partial<ComponentProps<typeof ChatInput>>;
    onCommit?: (phase: string) => void;
  }) {
    const sid = props.sessionId ?? 'sess-a1';
    const dkey = props.draftKey ?? sid;
    const attachmentState = useAttachments(sid, dkey);
    const baseProps: ComponentProps<typeof ChatInput> = {
      onSend: vi.fn().mockResolvedValue(true),
      sessionId: 'sess-a1',
      draftKey: props.sessionId ?? 'sess-a1',
      initialWorkingDir: '/proj/alpha',
      runtimeAgentKind: 'claude-code',
      vendorKey: 'cc',
      attachmentState,
      ...props,
    };
    return (
      <MemoryRouter>
        <Profiler id="chat-input-cache" onRender={(_id, phase) => onCommit?.(phase)}>
          <ChatInput {...baseProps} />
        </Profiler>
      </MemoryRouter>
    );
  }

  function renderComposer(
    props: Partial<ComponentProps<typeof ChatInput>>,
    onCommit?: (phase: string) => void,
  ) {
    return { element: <ComposerHost props={props} onCommit={onCommit} /> };
  }

  it.each(['cancel', 'create', 'edit'] as const)('keeps the Make command until creation: %s', async (action) => {
    h.listDesktopCommands.mockResolvedValue({ success: true, commands: [
      { kind: 'desktop', name: 'cindy-make', description: 'Make' },
    ] });
    const onSend = vi.fn();
    const start = vi.spyOn(makeCommands, 'tryStartCindyMakeCommand');
    render(renderComposer({ deviceLinkDeviceId: null, initialModel: 'test-model', onSend }).element);
    await waitFor(() => expect(getSlashCommandRoster(h.editor!.state).some(c => c.name === 'cindy-make')).toBe(true));
    const raw = '/cindy-make  Keep this request';
    act(() => { h.editor!.view.dispatch(h.editor!.state.tr.insertText(raw)); });
    const original = h.editor!.getJSON();
    const send = await screen.findByRole('button', { name: 'newChat.sendButton.send' });
    await waitFor(() => expect((send as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(send);
    await screen.findByText('cancel make');
    await act(async () => { fireEvent.click(send); });
    expect(start).toHaveBeenCalledTimes(1);
    expect(h.editor!.getJSON()).toEqual(original);
    expect(getDraft('sess-a1')?.text).toEqual(original);
    if (action === 'edit') act(() => { h.editor!.commands.setContent('<p>new draft</p>'); });
    fireEvent.click(screen.getByText(action === 'cancel' ? 'cancel make' : 'create make'));
    expect(h.editor!.getText()).toBe(action === 'create' ? '' : action === 'edit' ? 'new draft' : raw);
    if (action === 'create') expect(getDraft('sess-a1')).toBeUndefined();
    if (action === 'cancel') expect(getDraft('sess-a1')?.text).toEqual(original);
    expect(onSend).not.toHaveBeenCalled();
  });

  it('hydrates warm session revisits synchronously with zero IPC calls, zero empty roster flash, and strict sessionId/dir isolation', async () => {
    const commits: string[] = [];
    const first = renderComposer({ sessionId: 'sess-a1', initialWorkingDir: '/proj/alpha' }, (p) => commits.push(p));
    const view = render(first.element);
    await waitFor(() => {
      expect(getSlashCommandRoster(h.editor!.state).some((c) => c.name === 'alpha-deploy')).toBe(true);
    });
    expect(h.listAgentSkills).toHaveBeenCalledTimes(1);

    const sameDirOther = renderComposer({ sessionId: 'sess-a2', initialWorkingDir: '/proj/alpha' }, (p) => commits.push(p));
    view.rerender(sameDirOther.element);
    await waitFor(() => {
      expect(getSlashCommandRoster(h.editor!.state).some((c) => c.name === 'alpha-a2-only')).toBe(true);
    });
    expect(getSlashCommandRoster(h.editor!.state).some((c) => c.name === 'alpha-deploy')).toBe(false);
    expect(h.listAgentSkills).toHaveBeenCalledTimes(2);

    const otherDir = renderComposer({ sessionId: 'sess-b1', initialWorkingDir: '/proj/beta' }, (p) => commits.push(p));
    view.rerender(otherDir.element);
    await waitFor(() => {
      expect(getSlashCommandRoster(h.editor!.state).some((c) => c.name === 'beta-lint')).toBe(true);
    });
    expect(getSlashCommandRoster(h.editor!.state).some((c) => c.name === 'alpha-deploy')).toBe(false);
    expect(h.listAgentSkills).toHaveBeenCalledTimes(3);

    h.listDesktopCommands.mockClear();
    h.listAgentCommands.mockClear();
    h.listAgentSkills.mockClear();
    commits.length = 0;

    const backToA1 = renderComposer({ sessionId: 'sess-a1', initialWorkingDir: '/proj/alpha' }, (p) => commits.push(p));
    view.rerender(backToA1.element);
    await act(async () => {});

    expect(h.listDesktopCommands).not.toHaveBeenCalled();
    expect(h.listAgentCommands).not.toHaveBeenCalled();
    expect(h.listAgentSkills).not.toHaveBeenCalled();
    const rosterNames = getSlashCommandRoster(h.editor!.state).map((c) => c.name);
    expect(rosterNames).toContain('alpha-deploy');
    expect(rosterNames).toContain('clear');
    expect(rosterNames).not.toContain('beta-lint');
    expect(rosterNames).not.toContain('alpha-a2-only');
  });

  it('reloads a warm revisit after its cache TTL instead of reusing the prior roster state', async () => {
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const view = render(renderComposer({ sessionId: 'sess-a1', initialWorkingDir: '/proj/alpha' }).element);
    await waitFor(() => expect(getSlashCommandRoster(h.editor!.state).some((c) => c.name === 'alpha-deploy')).toBe(true));

    view.rerender(renderComposer({ sessionId: 'sess-b1', initialWorkingDir: '/proj/beta' }).element);
    await waitFor(() => expect(getSlashCommandRoster(h.editor!.state).some((c) => c.name === 'beta-lint')).toBe(true));

    h.listDesktopCommands.mockClear();
    h.listAgentCommands.mockClear();
    h.listAgentSkills.mockClear();
    view.rerender(renderComposer({ sessionId: 'sess-a1', initialWorkingDir: '/proj/alpha' }).element);
    await act(async () => {});
    expect(h.listDesktopCommands).not.toHaveBeenCalled();
    expect(h.listAgentCommands).not.toHaveBeenCalled();
    expect(h.listAgentSkills).not.toHaveBeenCalled();

    now += 30_000;
    view.rerender(renderComposer({ sessionId: 'sess-b1', initialWorkingDir: '/proj/beta' }).element);
    await waitFor(() => expect(h.listAgentSkills).toHaveBeenCalledTimes(1));
    expect(h.listAgentSkills).toHaveBeenCalledWith('claude-code', {
      workingDir: '/proj/beta',
      sessionId: 'sess-b1',
    });
  });

  it('keeps cached commands visible and performs live SWR disk refresh when typing slash after an external disk edit', async () => {
    let diskSkills: UnifiedCommand[] = [makeSkill('alpha-deploy')];
    h.listAgentSkills.mockImplementation(async () => ({ success: true, skills: diskSkills }));

    const view = render(renderComposer({ sessionId: 'sess-a1', initialWorkingDir: '/proj/alpha' }).element);
    await waitFor(() => {
      expect(getSlashCommandRoster(h.editor!.state).some((c) => c.name === 'alpha-deploy')).toBe(true);
    });

    view.rerender(renderComposer({ sessionId: 'sess-b1', initialWorkingDir: '/proj/beta' }).element);
    await waitFor(() => expect(h.listAgentSkills).toHaveBeenCalledTimes(2));

    diskSkills = [makeSkill('alpha-deploy'), makeSkill('alpha-hot-disk')];
    h.listAgentSkills.mockClear();
    h.paletteRenders = [];

    view.rerender(renderComposer({ sessionId: 'sess-a1', initialWorkingDir: '/proj/alpha' }).element);
    await act(async () => {});
    expect(h.listAgentSkills).not.toHaveBeenCalled();

    await act(async () => {
      h.editor!.commands.setContent('<p>/</p>');
      h.editor!.commands.setTextSelection(2);
    });

    await waitFor(() => {
      const palette = screen.getByTestId('slash-palette');
      expect(palette.getAttribute('data-commands')).toContain('alpha-hot-disk');
    });
    expect(h.listAgentSkills).toHaveBeenCalledWith('claude-code', {
      workingDir: '/proj/alpha',
      sessionId: 'sess-a1',
      forceReload: true,
    });
    expect(h.paletteRenders[0]?.commands).toContain('alpha-deploy');
  });

  it('keeps warm-hydrated session commands while SWR refresh is pending across same-dir and cross-dir revisits', async () => {
    const view = render(renderComposer({ sessionId: 'sess-a1', initialWorkingDir: '/proj/alpha' }).element);
    await waitFor(() => {
      expect(getSlashCommandRoster(h.editor!.state).some((c) => c.name === 'alpha-deploy')).toBe(true);
    });

    view.rerender(renderComposer({ sessionId: 'sess-a2', initialWorkingDir: '/proj/alpha' }).element);
    await waitFor(() => {
      expect(getSlashCommandRoster(h.editor!.state).some((c) => c.name === 'alpha-a2-only')).toBe(true);
    });

    h.listAgentSkills.mockClear();
    h.paletteRenders = [];
    view.rerender(renderComposer({ sessionId: 'sess-a1', initialWorkingDir: '/proj/alpha' }).element);
    await act(async () => {});
    expect(h.listAgentSkills).not.toHaveBeenCalled();

    let resolveSameDirRefresh!: (value: { success: boolean; skills: UnifiedCommand[] }) => void;
    h.listAgentSkills.mockImplementationOnce(
      () => new Promise((resolve) => { resolveSameDirRefresh = resolve; }),
    );

    await act(async () => {
      h.editor!.commands.setContent('<p>/</p>');
      h.editor!.commands.setTextSelection(2);
    });
    await act(async () => {});

    expect(h.listAgentSkills).toHaveBeenCalledTimes(1);
    expect(h.listAgentSkills).toHaveBeenCalledWith('claude-code', {
      workingDir: '/proj/alpha',
      sessionId: 'sess-a1',
      forceReload: true,
    });
    const sameDirPendingPalette = screen.getByTestId('slash-palette').getAttribute('data-commands') ?? '';
    expect(sameDirPendingPalette).toContain('alpha-deploy');
    expect(sameDirPendingPalette).not.toContain('alpha-a2-only');
    expect(h.paletteRenders.length).toBeGreaterThan(0);
    for (const renderEntry of h.paletteRenders) {
      expect(renderEntry.commands).toContain('alpha-deploy');
      expect(renderEntry.commands).not.toContain('alpha-a2-only');
    }
    const sameDirPendingRoster = getSlashCommandRoster(h.editor!.state).map((c) => c.name);
    expect(sameDirPendingRoster).toContain('alpha-deploy');
    expect(sameDirPendingRoster).not.toContain('alpha-a2-only');

    await act(async () => {
      resolveSameDirRefresh({ success: true, skills: [makeSkill('alpha-deploy'), makeSkill('alpha-refreshed')] });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByTestId('slash-palette').getAttribute('data-commands')).toContain('alpha-refreshed');
    });

    await act(async () => {
      h.editor!.commands.setContent('<p></p>');
    });
    view.rerender(renderComposer({ sessionId: 'sess-b1', initialWorkingDir: '/proj/beta' }).element);
    await waitFor(() => {
      expect(getSlashCommandRoster(h.editor!.state).some((c) => c.name === 'beta-lint')).toBe(true);
    });

    h.listAgentSkills.mockClear();
    h.paletteRenders = [];
    view.rerender(renderComposer({ sessionId: 'sess-a1', initialWorkingDir: '/proj/alpha' }).element);
    await act(async () => {});
    expect(h.listAgentSkills).not.toHaveBeenCalled();

    let resolveCrossDirRefresh!: (value: { success: boolean; skills: UnifiedCommand[] }) => void;
    h.listAgentSkills.mockImplementationOnce(
      () => new Promise((resolve) => { resolveCrossDirRefresh = resolve; }),
    );

    await act(async () => {
      h.editor!.commands.setContent('<p>/</p>');
      h.editor!.commands.setTextSelection(2);
    });
    await act(async () => {});

    expect(h.listAgentSkills).toHaveBeenCalledTimes(1);
    const crossDirPendingPalette = screen.getByTestId('slash-palette').getAttribute('data-commands') ?? '';
    expect(crossDirPendingPalette).toContain('alpha-refreshed');
    expect(crossDirPendingPalette).not.toContain('beta-lint');
    expect(h.paletteRenders.length).toBeGreaterThan(0);
    for (const renderEntry of h.paletteRenders) {
      expect(renderEntry.commands).toContain('alpha-refreshed');
      expect(renderEntry.commands).not.toContain('beta-lint');
    }

    await act(async () => {
      resolveCrossDirRefresh({ success: true, skills: [makeSkill('alpha-cross-refreshed')] });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByTestId('slash-palette').getAttribute('data-commands')).toContain('alpha-cross-refreshed');
    });
  });

  it('retains warm-hydrated session roster and Pi runtime status across ordinary rerenders after cache TTL expiry', async () => {
    let now = 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    h.listAgentCommands.mockImplementation(async (agentKind: string) => (
      agentKind === 'pi'
        ? {
            success: true,
            commands: [{ kind: 'agent-builtin', name: 'pi-ready-cmd', description: 'Pi ready' }],
            runtimeStatus: 'loaded' as PiPackageCommandRuntimeStatus,
          }
        : { success: true, commands: [] }
    ));

    const view = render(
      renderComposer({
        sessionId: 'sess-a1',
        initialWorkingDir: '/proj/alpha',
        runtimeAgentKind: 'pi',
        vendorKey: 'pi',
      }).element,
    );
    await waitFor(() => {
      const names = getSlashCommandRoster(h.editor!.state).map((c) => c.name);
      expect(names).toContain('alpha-deploy');
      expect(names).toContain('pi-ready-cmd');
    });

    view.rerender(
      renderComposer({
        sessionId: 'sess-b1',
        initialWorkingDir: '/proj/beta',
        runtimeAgentKind: 'claude-code',
        vendorKey: 'cc',
      }).element,
    );
    await waitFor(() => {
      expect(getSlashCommandRoster(h.editor!.state).some((c) => c.name === 'beta-lint')).toBe(true);
    });

    h.listDesktopCommands.mockClear();
    h.listAgentCommands.mockClear();
    h.listAgentSkills.mockClear();
    view.rerender(
      renderComposer({
        sessionId: 'sess-a1',
        initialWorkingDir: '/proj/alpha',
        runtimeAgentKind: 'pi',
        vendorKey: 'pi',
      }).element,
    );
    await act(async () => {});
    expect(h.listDesktopCommands).not.toHaveBeenCalled();
    expect(h.listAgentCommands).not.toHaveBeenCalled();
    expect(h.listAgentSkills).not.toHaveBeenCalled();

    now += 30_000;
    view.rerender(
      renderComposer({
        sessionId: 'sess-a1',
        initialWorkingDir: '/proj/alpha',
        runtimeAgentKind: 'pi',
        vendorKey: 'pi',
        disabled: true,
      }).element,
    );
    await act(async () => {});

    expect(h.listDesktopCommands).not.toHaveBeenCalled();
    expect(h.listAgentCommands).not.toHaveBeenCalled();
    expect(h.listAgentSkills).not.toHaveBeenCalled();
    const expiredRerenderRoster = getSlashCommandRoster(h.editor!.state).map((c) => c.name);
    expect(expiredRerenderRoster).toContain('alpha-deploy');
    expect(expiredRerenderRoster).toContain('pi-ready-cmd');
    expect(expiredRerenderRoster).not.toContain('beta-lint');

    let resolveLateRefresh!: (value: { success: boolean; skills: UnifiedCommand[] }) => void;
    h.listAgentSkills.mockImplementationOnce(
      () => new Promise((resolve) => { resolveLateRefresh = resolve; }),
    );
    view.rerender(
      renderComposer({
        sessionId: 'sess-a1',
        initialWorkingDir: '/proj/alpha',
        runtimeAgentKind: 'pi',
        vendorKey: 'pi',
        disabled: false,
      }).element,
    );
    await act(async () => {
      h.editor!.commands.setContent('<p>/</p>');
      h.editor!.commands.setTextSelection(2);
    });
    await act(async () => {});

    const pendingAfterExpiry = screen.getByTestId('slash-palette').getAttribute('data-commands') ?? '';
    expect(pendingAfterExpiry).toContain('alpha-deploy');
    expect(pendingAfterExpiry).toContain('pi-ready-cmd');
    expect(pendingAfterExpiry).not.toContain('beta-lint');

    await act(async () => {
      resolveLateRefresh({ success: true, skills: [makeSkill('alpha-post-expiry')] });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByTestId('slash-palette').getAttribute('data-commands')).toContain('alpha-post-expiry');
    });
  });

  it('invalidates all local cached sessions when skillhub, pi packages, or ghosts change', async () => {
    const view = render(renderComposer({ sessionId: 'sess-a1', initialWorkingDir: '/proj/alpha' }).element);
    await waitFor(() => expect(h.listAgentSkills).toHaveBeenCalledTimes(1));

    view.rerender(renderComposer({ sessionId: 'sess-b1', initialWorkingDir: '/proj/beta' }).element);
    await waitFor(() => expect(h.listAgentSkills).toHaveBeenCalledTimes(2));

    h.listAgentSkills.mockClear();
    await act(async () => {
      for (const listener of h.skillhubListeners) listener();
    });
    await waitFor(() => expect(h.listAgentSkills).toHaveBeenCalledTimes(1));

    h.listAgentSkills.mockClear();
    view.rerender(renderComposer({ sessionId: 'sess-a1', initialWorkingDir: '/proj/alpha' }).element);
    await waitFor(() => expect(h.listAgentSkills).toHaveBeenCalledTimes(1));

    h.listAgentSkills.mockClear();
    await act(async () => {
      for (const listener of h.piPackagesListeners) listener();
    });
    await waitFor(() => expect(h.listAgentSkills).toHaveBeenCalledTimes(1));

    h.listAgentSkills.mockClear();
    await act(async () => {
      for (const listener of h.ghostsListeners) listener({ rosterChanged: true });
    });
    await waitFor(() => expect(h.listAgentSkills).toHaveBeenCalledTimes(1));
  });

  it('supports immediate /plan toggle on Frame 0 of a warm cached revisit without waiting for IPC', async () => {
    const createRange = document.createRange.bind(document);
    vi.spyOn(document, 'createRange').mockImplementation(() => {
      const range = createRange();
      const rect = new DOMRect();
      range.getClientRects = () => Object.assign([rect], { item: (index: number) => (index === 0 ? rect : null) });
      range.getBoundingClientRect = () => rect;
      return range;
    });
    h.localProviders = [sshNativeCodexProvider([sshModel('fixture-chat')])];
    const onTogglePlan = vi.fn();
    const sharedProps: Partial<ComponentProps<typeof ChatInput>> = {
      runtimeAgentKind: 'codex',
      vendorKey: 'codex',
      initialModel: 'fixture-chat',
      initialProviderId: 'openai',
      planModeEnabled: false,
      onPlanModeChange: onTogglePlan,
    };
    const view = render(
      renderComposer({
        ...sharedProps,
        sessionId: 'sess-a1',
        initialWorkingDir: '/proj/alpha',
      }).element,
    );
    await waitFor(() => expect(h.listAgentSkills).toHaveBeenCalledTimes(1));

    view.rerender(
      renderComposer({
        ...sharedProps,
        sessionId: 'sess-b1',
        initialWorkingDir: '/proj/beta',
      }).element,
    );
    await waitFor(() => expect(h.listAgentSkills).toHaveBeenCalledTimes(2));

    saveDraft('sess-a1', { text: plainTextToTiptapDoc('/plan '), attachments: [] });
    h.listAgentSkills.mockReset().mockImplementation(() => new Promise(() => {}));

    view.rerender(
      renderComposer({
        ...sharedProps,
        sessionId: 'sess-a1',
        initialWorkingDir: '/proj/alpha',
      }).element,
    );
    await act(async () => {});
    expect(h.listAgentSkills).not.toHaveBeenCalled();

    const sendButton = screen.getByRole('button', { name: 'newChat.sendButton.send' });
    await act(async () => {
      fireEvent.click(sendButton);
    });
    await waitFor(() => expect(onTogglePlan).toHaveBeenCalledWith(true));
    h.localProviders = [];
  });

  it('drops a late cold-session response when the user has already switched back to a warm cached session', async () => {
    let resolveSlow!: (value: { success: boolean; skills: UnifiedCommand[] }) => void;
    let resolvePiCmds!: (value: { success: boolean; commands: UnifiedCommand[]; runtimeStatus?: PiPackageCommandRuntimeStatus }) => void;

    const view = render(renderComposer({ sessionId: 'sess-a1', initialWorkingDir: '/proj/alpha' }).element);
    await waitFor(() => {
      expect(getSlashCommandRoster(h.editor!.state).some((c) => c.name === 'alpha-deploy')).toBe(true);
    });

    h.listAgentSkills.mockImplementationOnce(() => new Promise((r) => { resolveSlow = r; }));
    h.listAgentCommands.mockImplementationOnce(() => new Promise((r) => { resolvePiCmds = r; }));

    view.rerender(
      renderComposer({
        sessionId: 'sess-c1',
        initialWorkingDir: '/proj/gamma',
        runtimeAgentKind: 'pi',
        vendorKey: 'pi',
      }).element,
    );
    await act(async () => {});

    view.rerender(renderComposer({ sessionId: 'sess-a1', initialWorkingDir: '/proj/alpha' }).element);
    await act(async () => {});

    await act(async () => {
      resolvePiCmds({ success: true, commands: [{ kind: 'agent-builtin', name: 'pi-only', description: 'Pi only' }], runtimeStatus: 'loaded' });
      resolveSlow({ success: true, skills: [makeSkill('gamma-late')] });
      await Promise.resolve();
    });

    const names = getSlashCommandRoster(h.editor!.state).map((c) => c.name);
    expect(names).toContain('alpha-deploy');
    expect(names).not.toContain('gamma-late');
    expect(names).not.toContain('pi-only');
  });

  it.each(['darwin', 'win32'] as const)('ignores IME composing Enter over slash text on %s without premature send', async (platform) => {
    h.platform = platform;
    const onSend = vi.fn().mockResolvedValue(true);
    render(renderComposer({ sessionId: 'sess-a1', initialWorkingDir: '/proj/alpha', onSend }).element);
    await waitFor(() => {
      expect(getSlashCommandRoster(h.editor!.state).some((c) => c.name === 'alpha-deploy')).toBe(true);
    });

    const textbox = screen.getByRole('textbox');
    await act(async () => {
      fireEvent(textbox, new Event('compositionstart', { bubbles: true }));
      h.editor!.commands.setContent('<p>/alpha</p>');
      h.editor!.commands.setTextSelection(7);
      fireEvent.keyDown(textbox, { key: 'Enter', isComposing: true, keyCode: 229 });
    });
    expect(onSend).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent(textbox, new Event('compositionend', { bubbles: true }));
    });
    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByTestId('slash-palette').getAttribute('data-commands')).toContain('alpha-deploy');
  });
});

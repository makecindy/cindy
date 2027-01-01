// @vitest-environment jsdom
import { i18n } from '@/i18n';
import { act, createElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_NEW_SESSION_DRAFT,
  buildNewSessionProjectOptions,
  buildRecentWorkspaceOptions,
  pickNewSessionDefaultDevice,
  resolveNewSessionDeviceSelection,
  resolveWorkspaceForDeviceSwitch,
  type NewSessionDraft,
  type NewSessionStoredPreferences,
  type NewSessionWorkspaceKind,
} from '@/session/newSession';

import { createInitialNewSessionDraft, patchNewSessionDraft, restoreNewSessionDraft } from '@/session/newSessionForm';
import { INITIAL_WORKSPACE_WAIT_MS, useNewSessionStashedDraft, useStableNewSessionDefaultDeviceOptions, useNewSessionWorkspacePreferences, useNewSessionWorkspaceActions, useNewSessionInitialWorkspace, useRefreshProjectsWhenPickerOpens, useRegisteredProjects, type RegisteredProjectsCatalog } from '@/session/useNewSessionWorkspace';
import { setStructuredDiagnosticSink } from '@/debug/structuredDiagnosticEvents';
import { readNewSessionPreferences, saveNewSessionPreferences } from '@/session/newSessionPreferenceStore';
import { unresponsiveDevicesStore } from '@/device-link/unresponsiveDevicesStore';
import { createMobileMakerTransport, type RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { loadSlashPalette } from '@/session/loadSlashPalette';
import { createDeviceLinkStateStore, DeviceLinkStateStoreContext, useDeviceLinkNewSessionState } from '@/device-link/deviceLinkStateStore';
import type { RemoteSerializedAttachment, RemoteSession } from '@/session/types';
import type { OrcaWorkerFormValue } from '@/session/orcaTeam';

vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => { throw new Error('Unexpected fallback without a device state store'); },
}));

vi.mock('@/session/newSessionPreferenceStore', () => ({
  readNewSessionPreferences: vi.fn(),
  saveNewSessionPreferences: vi.fn(async () => {}),
}));

interface WorkspaceState {
  draft: NewSessionDraft;
  firstMessageSelection: { start: number; end: number };
  selectedDeviceId: string;
  newSessionPreferencesLoaded: boolean;
  newSessionPreferences: NewSessionStoredPreferences | null;
  selectDialogueWorkspace(): void;
  selectRecentProject(path: string): void;
  chooseWorkingDir(path: string): void;
  openProjectBrowse(): void;
  switchDevice(deviceId: string): void;
}
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
afterEach(() => { act(() => root?.unmount()); root = undefined; });

function mountWorkspace(options: { routeDeviceId?: string; initialWorkingDir?: string; restoredKind?: NewSessionWorkspaceKind; collabDraft?: OrcaWorkerFormValue; suggestion?: string; routeDraft?: string | string[]; deviceExplicit?: boolean; cachedPreferences?: NewSessionStoredPreferences; pickedPermission?: string } = {}) {
  let resolveRead!: (value: NewSessionStoredPreferences) => void;
  const pendingRead = new Promise<NewSessionStoredPreferences>((resolve) => { resolveRead = resolve; });
  const deviceOptions = [{ deviceId: 'a', name: 'A' }, { deviceId: 'b', name: 'B' }];
  const routeDeviceId = options.routeDeviceId ?? 'a';
  const initialWorkingDir = options.initialWorkingDir ?? null;
  const bindings = {
    editRecoveredDraft: vi.fn(), creatingRef: { current: false }, voiceDictionaryLearningTrackerRef: { current: null },
    params: { suggestion: options.suggestion, draft: options.routeDraft, editSessionId: options.restoredKind ? 'failed-task' : undefined }, t: i18n.getFixedT('zh-CN'),
    routeDeviceId, routeDeviceName: 'A', routeDeviceFallback: routeDeviceId ? { deviceId: routeDeviceId, name: 'A' } : null,
    routeDeviceExplicit: options.deviceExplicit ?? !!initialWorkingDir, deviceOptions, initialWorkingDir, visualInitialDraft: null,
    sessions: deviceOptions.map(({ deviceId }) => ({
      deviceLinkDeviceId: deviceId, workingDir: `/projects/${deviceId}`, workspaceKind: 'project',
      status: 'active', updatedAt: '2026-09-01T00:00:00Z',
    } as RemoteSession)),
    readNewSessionPreferences, saveNewSessionPreferences,
    drainStashedNewSessionDraft: vi.fn((sessionId?: string, deviceId?: string) => options.restoredKind && sessionId === 'failed-task' && deviceId === routeDeviceId ? {
      draft: { ...DEFAULT_NEW_SESSION_DRAFT, workspaceKind: options.restoredKind,
        workingDir: options.restoredKind === 'project' ? '/restored/project' : '',
        firstMessage: 'restored draft' },
      attachments: [], deviceId: routeDeviceId, deviceName: 'A', notice: null, collabDraft: options.collabDraft ?? null,
    } : null),
    onRestoreCollab: vi.fn(),
    loadBrowsePath: vi.fn(async () => {}), devicePickerOpen: false,
    setAttachments: vi.fn(), setAttachmentError: vi.fn(), setBrowseOpen: vi.fn(),
    setBrowseError: vi.fn(), setShowHiddenDirectories: vi.fn(), setWorkspacePickerOpen: vi.fn(),
    onUserWorkspaceChange: vi.fn(),
  };
  vi.mocked(readNewSessionPreferences).mockImplementation(() => pendingRead);
  vi.mocked(saveNewSessionPreferences).mockClear();
  let current!: WorkspaceState;
  const commits: Array<{ device: string; kind: NewSessionWorkspaceKind; path: string }> = [];
  function Harness() {
    const [requestedDeviceId, setSelectedDeviceId] = useState(bindings.routeDeviceId);
    const { selectedDeviceId } = resolveNewSessionDeviceSelection(requestedDeviceId, [], null, new Set(), false);
    const [, setSelectedDeviceName] = useState(bindings.routeDeviceName);
    const [newSessionPreferences, setNewSessionPreferences] = useState<NewSessionStoredPreferences | null>(options.cachedPreferences ?? null);
    const [newSessionPreferencesLoaded, setNewSessionPreferencesLoaded] = useState(false);
    const [draft, setDraft] = useState(() => createInitialNewSessionDraft({
      initialWorkingDir, visualInitialDraft: null, routeDraft: options.routeDraft,
      suggestion: options.suggestion, t: bindings.t,
    }));
    const workingDirPreferenceOverridesRef = useRef<Record<string, string>>({});
    const workspaceKindPreferenceOverridesRef = useRef<Record<string, NewSessionWorkspaceKind>>({});
    const permissionPreferenceOverrideRef = useRef(options.pickedPermission ?? null);
    const newSessionPreferencesRef = useRef(newSessionPreferences);
    newSessionPreferencesRef.current = newSessionPreferences;
    const initialWorkspaceKeyRef = useRef<string | null>(null);
    const appliedDefaultDeviceKeyRef = useRef<string | null>(null);
    const userTouchedDeviceRef = useRef(false);
    const userTouchedWorkspaceRef = useRef(false);
    const userTouchedRuntimeRef = useRef(false);
    const appliedPermissionMemoryRef = useRef(false);
    const runtimeActionSeqRef = useRef(0);
    const firstMessageRef = useRef(draft.firstMessage);
    const firstMessageSelectionRef = useRef({ start: draft.firstMessage.length, end: draft.firstMessage.length });
    const [firstMessageSelection, setFirstMessageSelection] = useState(firstMessageSelectionRef.current);
    const attachmentsRef = useRef<RemoteSerializedAttachment[]>([]);
    const prePlanPermissionModeRef = useRef<string | null>(null);
    const restoreCreationDraft = useCallback((...args: Parameters<typeof restoreNewSessionDraft> extends [unknown, ...infer Rest] ? Rest : never) => {
      restoreNewSessionDraft({ userTouchedWorkspaceRef, userTouchedRuntimeRef, appliedPermissionMemoryRef,
        runtimeActionSeqRef, firstMessageRef, firstMessageSelectionRef, setFirstMessageSelection,
        attachmentsRef, prePlanPermissionModeRef, setAttachments: bindings.setAttachments,
        setPlanModeDraftOn: () => {}, setRemoteAgentChoice: () => {}, setPluginEngineChoice: () => {}, setDraft }, ...args);
    }, []);
    const preferredDefaultDevice = useMemo(() => pickNewSessionDefaultDevice({
      deviceOptions, preferredDeviceId: newSessionPreferences?.device?.deviceId,
      routeDevice: bindings.routeDeviceFallback, routeDeviceExplicit: bindings.routeDeviceExplicit,
    }), [newSessionPreferences]);
    const recentWorkspaces = useMemo(() => buildRecentWorkspaceOptions(
      bindings.sessions.filter(session => session.deviceLinkDeviceId === selectedDeviceId), selectedDeviceId,
    ), [selectedDeviceId]);
    const common = { ...bindings, selectedDeviceId, setSelectedDeviceId, setSelectedDeviceName,
      newSessionPreferences, setNewSessionPreferences, newSessionPreferencesLoaded, setNewSessionPreferencesLoaded,
      workingDirPreferenceOverridesRef, workspaceKindPreferenceOverridesRef, permissionPreferenceOverrideRef, initialWorkspaceKeyRef, appliedDefaultDeviceKeyRef,
      userTouchedDeviceRef, userTouchedWorkspaceRef, draft, setDraft, preferredDefaultDevice };
    useNewSessionStashedDraft({ ...common, sessionId: bindings.params.editSessionId, deviceId: routeDeviceId,
      restoreCreationDraft });
    useNewSessionWorkspacePreferences(common);
    const patchDraft = useCallback((patch: Partial<NewSessionDraft>) => patchNewSessionDraft({
      ...bindings, firstMessageRef, setDraft,
    }, patch), []);
    const actions = useNewSessionWorkspaceActions({ ...common, patchDraft });
    useNewSessionInitialWorkspace({ ...common, recentWorkspaces, registeredProjectsSettled: true,
      selectWorkingDir: actions.selectWorkingDir });
    current = { draft, selectedDeviceId, newSessionPreferencesLoaded, newSessionPreferences, firstMessageSelection, ...actions,
      switchDevice: deviceId => {
        userTouchedDeviceRef.current = true;
        if (deviceId === selectedDeviceId) return;
        initialWorkspaceKeyRef.current = null;
        setSelectedDeviceId(deviceId);
        setDraft(value => ({
          ...value,
          ...resolveWorkspaceForDeviceSwitch({
            currentWorkspaceKind: value.workspaceKind,
            targetDeviceId: deviceId,
            preferences: newSessionPreferencesRef.current,
            workingDirOverrides: workingDirPreferenceOverridesRef.current,
            workspaceKindOverrides: workspaceKindPreferenceOverridesRef.current,
          }),
        }));
      },
    };
    useEffect(() => {
      commits.push({ device: current.selectedDeviceId, kind: current.draft.workspaceKind,
        path: current.draft.workingDir });
    });
    return null;
  }
  root = createRoot(document.createElement('div'));
  act(() => root!.render(createElement(Harness)));
  return {
    bindings, commits, get current() { return current; },
    async resolvePreferences(
      kind: NewSessionWorkspaceKind | null,
      deviceId = 'a',
      workingDirByDevice: Record<string, string> = {},
      workspaceKindByDevice: Record<string, NewSessionWorkspaceKind> = {},
      permission: Pick<NewSessionStoredPreferences, 'defaultPermissionMode' | 'lastPermissionMode'> = {},
    ) {
      await act(async () => {
        resolveRead({ workspaceKind: kind, device: { deviceId, name: deviceId },
          agentKind: null, permissionModeByAgent: {}, workingDirByDevice, workspaceKindByDevice, remoteAgentByDevice: {}, ...permission });
        await pendingRead;
      });
    },
  };
}

describe('new session workspace page effects', () => {
  it('loads plugin skill suggestions from the restored project computer after preferences arrive', async () => {
    const page = mountWorkspace({ routeDeviceId: 'a', deviceExplicit: true, restoredKind: 'project' });
    await page.resolvePreferences('project', 'b');
    const { selectedDeviceId, draft } = page.current;
    const skill = { kind: 'agent-skill', name: 'review', source: 'skill' };
    const calls: Parameters<RemoteInvoke>[] = [];
    const invoke: RemoteInvoke = async <T,>(...args: Parameters<RemoteInvoke>) => {
      calls.push(args);
      return { success: true, skills: [skill] } as T;
    };
    const maker = createMobileMakerTransport({ deviceId: selectedDeviceId, invoke });
    const result = await loadSlashPalette({
      skills: () => maker.listAgentSkills('acp', { workingDir: draft.workingDir, forceReload: false }),
    });
    expect(calls).toEqual([['a', 'maker:list-agent-skills', ['acp', { workingDir: '/restored/project', forceReload: false }]]]);
    expect(result).toEqual({ items: [skill], incomplete: false });
  });

  it.each([[' a', true], [' a', false], ['share:original', true]] as const)('keeps text without transferring an invalid route %s to another computer (restored=%s)', async (routeDeviceId, restored) => {
    const page = mountWorkspace({ routeDeviceId, deviceExplicit: true,
      ...(restored ? { restoredKind: 'dialogue' } : { routeDraft: 'route text' }) });
    await page.resolvePreferences('dialogue', 'b');
    expect(page.current.draft.firstMessage).toBe(restored ? 'restored draft' : 'route text');
    expect(page.current.selectedDeviceId).toBe('');
    expect(page.commits.every(commit => commit.device === '')).toBe(true);
  });

  it('allows an unbound new task to use a remembered computer', async () => {
    const page = mountWorkspace({ routeDeviceId: '' });
    await page.resolvePreferences('dialogue', 'b');
    expect(page.current.selectedDeviceId).toBe('b');
  });

  it('distinguishes an offline projection from a confirmed control shutdown on the same offline snapshot', () => {
    const offline = { deviceId: 'a', deviceName: 'A', online: false, remoteControlEnabled: false,
      platform: 'darwin', appVersion: '1', lastSeenAt: 0, busy: false };
    const snapshot = {
      status: 'online' as const, connectionEpoch: 1, getPresenceSnapshots: () => [offline],
      getConnectionState: () => ({ status: 'online' as const, connectionEpoch: 1, connectionIssue: null }),
      getPresenceAvailability: () => false,
    };
    const store = createDeviceLinkStateStore(snapshot);
    const observed: string[] = [];
    function Observer() {
      const state = useDeviceLinkNewSessionState('a');
      observed.push(resolveNewSessionDeviceSelection('a', state.presenceSnapshots, null, new Set(), state.deviceControlDisabled).selectedDeviceId);
      return null;
    }
    root = createRoot(document.createElement('div'));
    act(() => root!.render(createElement(DeviceLinkStateStoreContext.Provider, { value: store }, createElement(Observer))));
    expect(observed.at(-1)).toBe('a');
    act(() => store.publish({ ...snapshot, isRemoteControlDisabled: id => id === 'a' }));
    expect(observed.at(-1)).toBe('');
    act(() => store.publish({ ...snapshot, getPresenceSnapshots: () => [{ ...offline, online: true, remoteControlEnabled: true }] }));
    expect(observed.at(-1)).toBe('a');
  });

  it.each([undefined, 'findFile'])('keeps the checked recommendation device over a late remembered device (%s)', async (suggestion) => {
    const page = mountWorkspace({ suggestion, deviceExplicit: true });
    await page.resolvePreferences('project', 'b');
    expect(page.current.selectedDeviceId).toBe('a');
  });

  it('prefills a recommendation and preserves it when device/workspace defaults arrive', async () => {
    const page = mountWorkspace({ suggestion: 'findFile' });
    const prompt = i18n.t('devices.list.taskSuggestions.items.findFile.prompt', { lng: 'zh-CN' });
    expect(page.current.draft.firstMessage).toBe(prompt);
    expect(page.current.firstMessageSelection).toEqual({ start: prompt.length, end: prompt.length });
    await page.resolvePreferences('project', 'b');
    expect(page.current.draft.firstMessage).toBe(prompt);
  });

  it('preserves the plugin route draft over recommendations and late preferences', async () => {
    const page = mountWorkspace({ suggestion: 'findFile', routeDraft: '使用练习场学习 DJ' });
    expect(page.current.draft.firstMessage).toBe('使用练习场学习 DJ');
    await page.resolvePreferences('project', 'b');
    expect(page.current.draft.firstMessage).toBe('使用练习场学习 DJ');
  });

  it('leaves an unknown recommendation empty and keeps recovery drafts authoritative', async () => {
    const page = mountWorkspace({ suggestion: 'unknown' });
    expect(page.bindings.drainStashedNewSessionDraft).toHaveBeenCalledExactlyOnceWith(undefined, 'a');
    expect(page.current.draft.firstMessage).toBe(DEFAULT_NEW_SESSION_DRAFT.firstMessage);
    await page.resolvePreferences('dialogue');
    expect(page.current.draft.firstMessage).toBe(DEFAULT_NEW_SESSION_DRAFT.firstMessage);
  });

  it.each([
    ['the fixed default permission instead of the last selection', undefined, 'bypassPermissions'],
    ['a permission chosen before preferences arrive', 'ask', 'ask'],
  ])('opens with %s', async (_label, pickedPermission, expected) => {
    const page = mountWorkspace({ pickedPermission });
    await page.resolvePreferences('project', 'a', {}, {}, { defaultPermissionMode: 'bypassPermissions', lastPermissionMode: 'auto' });
    expect(page.current.newSessionPreferences?.lastPermissionMode).toBe(expected);
  });

  it('keeps choices for both devices made before the stored preferences arrive', async () => {
    const page = mountWorkspace();
    act(() => page.current.selectRecentProject(' /manual/a '));
    act(() => page.current.switchDevice('b'));
    act(() => page.current.selectRecentProject('/manual/b'));
    await page.resolvePreferences('project', 'a', { a: '/old/a', b: '/old/b' });
    act(() => page.current.switchDevice('a'));
    expect(page.current.draft.workingDir).toBe(' /manual/a ');
    act(() => page.current.switchDevice('b'));
    expect(page.current.draft.workingDir).toBe('/manual/b');
    expect(page.bindings.saveNewSessionPreferences).toHaveBeenCalledTimes(2);
  });

  it('keeps an explicit project entry when a different preference arrives late', async () => {
    const page = mountWorkspace({ initialWorkingDir: '/explicit/project' });
    await page.resolvePreferences('dialogue', 'b');
    expect(page.current.draft).toMatchObject({ workspaceKind: 'project', workingDir: '/explicit/project' });
    expect(page.current.selectedDeviceId).toBe('a');
    expect(page.bindings.loadBrowsePath).not.toHaveBeenCalled();
  });

  it.each(['project', 'dialogue'] as const)('preserves a restored %s draft over a late default', async (kind) => {
    const collabDraft: OrcaWorkerFormValue = {
      role: 'Worker', agent: 'pi', model: null, permissionMode: 'auto', initialTask: 'review changes',
    };
    const page = mountWorkspace({ restoredKind: kind, suggestion: 'findFile', collabDraft });
    expect(page.bindings.drainStashedNewSessionDraft).toHaveBeenCalledExactlyOnceWith('failed-task', 'a');
    await page.resolvePreferences(kind === 'project' ? 'dialogue' : 'project', 'b');
    expect(page.current.draft).toMatchObject({ workspaceKind: kind,
      workingDir: kind === 'project' ? '/restored/project' : '' });
    expect(page.current.selectedDeviceId).toBe('a');
    expect(page.current.firstMessageSelection).toEqual({ start: 'restored draft'.length, end: 'restored draft'.length });
    expect(page.bindings.onRestoreCollab).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      deviceId: 'a', collabDraft, draft: expect.objectContaining({ firstMessage: 'restored draft' }),
    }));
  });

  it.each(['project', 'dialogue'] as const)('preserves a manual %s choice made during the read', async (kind) => {
    const page = mountWorkspace();
    act(() => kind === 'project'
      ? page.current.selectRecentProject('/manual/project')
      : page.current.selectDialogueWorkspace());
    await page.resolvePreferences(kind === 'project' ? 'dialogue' : 'project');
    expect(page.current.draft).toMatchObject({ workspaceKind: kind,
      workingDir: kind === 'project' ? '/manual/project' : '' });
    expect(page.bindings.saveNewSessionPreferences).toHaveBeenCalledWith(kind === 'project'
      ? { workspaceKind: 'project', workingDirForDevice: { deviceId: 'a', workingDir: '/manual/project' } }
      : { workspaceKind: 'dialogue', workspaceKindForDevice: { deviceId: 'a', workspaceKind: 'dialogue' } });
  });

  it('keeps an explicitly opened project browser open after a late dialogue preference', async () => {
    const page = mountWorkspace();
    act(() => page.current.openProjectBrowse());
    await page.resolvePreferences('dialogue');
    expect(page.current.draft).toMatchObject({ workspaceKind: 'project', workingDir: '' });
    expect(page.bindings.setBrowseOpen).toHaveBeenLastCalledWith(true);
    expect(page.bindings.loadBrowsePath).toHaveBeenCalledExactlyOnceWith('~');
  });

  it('waits for the remembered device before choosing a project, including intermediate commits', async () => {
    const page = mountWorkspace();
    expect(page.current.newSessionPreferencesLoaded).toBe(false);
    await page.resolvePreferences('project', 'b');
    expect(page.current.selectedDeviceId).toBe('b');
    expect(page.current.draft.workingDir).toBe('/projects/b');
    expect(page.commits.filter(({ path }) => path)).toEqual([
      { device: 'b', kind: 'project', path: '/projects/b' },
    ]);
    expect(page.bindings.loadBrowsePath).not.toHaveBeenCalled();
  });

  it('restores the directory last explicitly chosen on the remembered device instead of the most recent one (#4103)', async () => {
    const page = mountWorkspace();
    await page.resolvePreferences('project', 'b', { b: '/projects/third', a: '/projects/other' });
    expect(page.current.selectedDeviceId).toBe('b');
    expect(page.current.draft).toMatchObject({ workspaceKind: 'project', workingDir: '/projects/third' });
    expect(page.bindings.saveNewSessionPreferences).not.toHaveBeenCalledWith(
      expect.objectContaining({ workingDirForDevice: expect.anything() }),
    );
    expect(page.bindings.loadBrowsePath).not.toHaveBeenCalled();
  });

  it('waits for fresh preferences before applying a cached workspace directory', async () => {
    const page = mountWorkspace({
      cachedPreferences: {
        workspaceKind: 'project',
        device: { deviceId: 'a', name: 'A' },
        agentKind: null,
        permissionModeByAgent: {},
        workingDirByDevice: { a: '/projects/old-a' },
        workspaceKindByDevice: { a: 'project' },
        remoteAgentByDevice: {},
      },
    });
    expect(page.current.newSessionPreferencesLoaded).toBe(false);
    expect(page.current.draft.workingDir).toBe('');

    await page.resolvePreferences('project', 'a', { a: '/projects/new-a' }, { a: 'project' });

    expect(page.current.draft).toMatchObject({ workspaceKind: 'project', workingDir: '/projects/new-a' });
  });

  it('uses the directory chosen in this session after switching devices and back, not the stale stored one (#4103 Codex P2)', async () => {
    const page = mountWorkspace();
    await page.resolvePreferences('project', 'a', { a: '/projects/old-a' });
    expect(page.current.draft.workingDir).toBe('/projects/old-a');
    act(() => page.current.selectRecentProject('/projects/new-a'));
    expect(page.current.draft.workingDir).toBe('/projects/new-a');
    act(() => page.current.switchDevice('b'));
    expect(page.current.draft.workingDir).toBe('/projects/b');
    act(() => page.current.switchDevice('a'));
    expect(page.current.draft.workingDir).toBe('/projects/new-a');
  });

  it('falls back to the most recent workspace when only another device has a remembered directory', async () => {
    const page = mountWorkspace();
    await page.resolvePreferences('project', 'b', { a: '/projects/other' });
    expect(page.current.draft).toMatchObject({ workspaceKind: 'project', workingDir: '/projects/b' });
  });

  it('keeps the existing default when storage has no remembered mode', async () => {
    const page = mountWorkspace();
    await page.resolvePreferences(null);
    expect(page.current.draft).toMatchObject({ workspaceKind: 'dialogue', workingDir: '' });
  });

  it('restores a device’s remembered project even after choosing dialogue on another device', async () => {
    const page = mountWorkspace();
    await page.resolvePreferences('project', 'a', { a: '/projects/alpha' }, { a: 'project' });
    expect(page.current.draft).toMatchObject({ workspaceKind: 'project', workingDir: '/projects/alpha' });

    act(() => page.current.switchDevice('b'));
    act(() => page.current.selectDialogueWorkspace());
    expect(page.current.draft).toMatchObject({ workspaceKind: 'dialogue', workingDir: '' });

    act(() => page.current.switchDevice('a'));
    expect(page.current.draft).toMatchObject({ workspaceKind: 'project', workingDir: '/projects/alpha' });

    act(() => page.current.switchDevice('b'));
    expect(page.current.draft).toMatchObject({ workspaceKind: 'dialogue', workingDir: '' });
  });

  it('restores a legacy remembered project when switching from dialogue to another device', async () => {
    const page = mountWorkspace();
    await page.resolvePreferences('dialogue', 'a', { b: '/projects/legacy-b' }, {});
    expect(page.current.draft).toMatchObject({ workspaceKind: 'dialogue', workingDir: '' });

    act(() => page.current.switchDevice('b'));
    expect(page.current.draft).toMatchObject({ workspaceKind: 'project', workingDir: '/projects/legacy-b' });
  });

  it('restores the target device’s own project mode when reopening after another device chose dialogue', async () => {
    const page = mountWorkspace();
    await page.resolvePreferences('dialogue', 'a', { a: '/projects/alpha' }, { a: 'project', b: 'dialogue' });
    expect(page.current.selectedDeviceId).toBe('a');
    expect(page.current.draft).toMatchObject({ workspaceKind: 'project', workingDir: '/projects/alpha' });
  });

  it('restores the explicit route device’s own dialogue mode on reopen even when global mode is project', async () => {
    const page = mountWorkspace({ deviceExplicit: true });
    await page.resolvePreferences('project', 'b', { a: '/projects/old-a', b: '/projects/b' }, { a: 'dialogue', b: 'project' });
    expect(page.current.selectedDeviceId).toBe('a');
    expect(page.current.draft).toMatchObject({ workspaceKind: 'dialogue', workingDir: '' });
  });
});

describe('new task page reads the host project catalog', () => {
  async function mountRegisteredProjects(
    invoke: (deviceId: string, channel: string, args?: unknown[]) => Promise<unknown>,
    initial: { availability?: boolean | null; deviceId?: string } = {},
  ) {
    let catalog!: RegisteredProjectsCatalog;
    let availability = initial.availability ?? null;
    let deviceId = initial.deviceId ?? 'a';
    function Harness() {
      catalog = useRegisteredProjects(deviceId, invoke, availability, 0);
      return null;
    }
    root = createRoot(document.createElement('div'));
    await act(async () => { root!.render(createElement(Harness)); });
    return {
      get rows() { return catalog.rows; },
      get allRows() { return catalog.allRows; },
      get authoritative() { return catalog.authoritative; },
      get settled() { return catalog.settled; },
      get incomplete() { return catalog.incomplete; },
      get refreshing() { return catalog.refreshing; },
      async refresh() {
        await act(async () => { catalog.refresh(); });
      },
      async refreshOnOpen() {
        await act(async () => { catalog.refreshOnOpen(); });
      },
      async retry() {
        await act(async () => { catalog.retry(); });
      },
      async setAvailability(next: boolean | null) {
        availability = next;
        await act(async () => { root!.render(createElement(Harness)); });
      },
      async setDevice(next: string) {
        deviceId = next;
        await act(async () => { root!.render(createElement(Harness)); });
      },
    };
  }

  it('surfaces the projects the archived tasks left behind', async () => {
    const invoke = vi.fn(async () => [
      { path: '/projects/archived', lastUsedAt: '2026-09-01T00:00:00Z', exists: true },
    ]);
    const page = await mountRegisteredProjects(invoke);

    expect(invoke).toHaveBeenCalledExactlyOnceWith('a', 'local-db:recent-workdirs:list', []);
    expect(page.rows).toEqual([{ path: '/projects/archived', lastUsedAt: '2026-09-01T00:00:00Z' }]);
    expect(page.settled).toBe(true);
  });

  it('drops the registered projects whose directory is gone on the computer', async () => {
    const invoke = vi.fn(async () => [
      { path: '/projects/gone', lastUsedAt: '2026-09-01T00:00:00Z', exists: false },
      { path: '/projects/here', lastUsedAt: '2026-09-01T00:00:00Z', exists: true },
    ]);
    const page = await mountRegisteredProjects(invoke);

    expect(page.rows).toEqual([{ path: '/projects/here', lastUsedAt: '2026-09-01T00:00:00Z' }]);
  });

  it('marks malformed catalog replies non-authoritative instead of retaining stale host rows', async () => {
    const invoke = vi.fn<(...args: unknown[]) => Promise<unknown>>()
      .mockResolvedValueOnce([
        { path: '/projects/old', lastUsedAt: '2026-09-01T00:00:00Z', exists: true },
      ])
      .mockResolvedValueOnce([
        { path: '/projects/next', lastUsedAt: '2026-09-02T00:00:00Z', exists: true },
        { path: '', lastUsedAt: '2026-09-02T00:00:00Z' },
      ]);
    const page = await mountRegisteredProjects(invoke);

    expect(page.authoritative).toBe(true);
    expect(page.allRows).toEqual([{ path: '/projects/old', lastUsedAt: '2026-09-01T00:00:00Z', exists: true }]);

    await page.refresh();

    expect(page.settled).toBe(true);
    expect(page.authoritative).toBe(false);
    expect(page.allRows).toEqual([]);
    expect(page.rows).toEqual([{ path: '/projects/next', lastUsedAt: '2026-09-02T00:00:00Z' }]);
  });

  it('leaves the session-derived projects in place when the host cannot answer', async () => {
    const invoke = vi.fn(async () => { throw Object.assign(new Error('Old host'), { code: 'CHANNEL_NOT_ALLOWED' }); });
    const page = await mountRegisteredProjects(invoke);

    expect(page.rows).toEqual([]);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(page.settled).toBe(true);
  });

  it('retries a temporary failure instead of dropping the project list', async () => {
    vi.useFakeTimers();
    try {
      const invoke = vi.fn()
        .mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'DEVICE_LINK_BUSY' }))
        .mockResolvedValue([{ path: '/projects/archived', lastUsedAt: '2026-09-01T00:00:00Z' }]);
      const page = await mountRegisteredProjects(invoke);

      expect(invoke).toHaveBeenCalledTimes(1);
      await act(async () => { await vi.runAllTimersAsync(); });
      expect(invoke).toHaveBeenCalledTimes(2);
      expect(page.rows).toEqual([{ path: '/projects/archived', lastUsedAt: '2026-09-01T00:00:00Z' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads the catalog again after the computer comes back', async () => {
    vi.useFakeTimers();
    try {
      const invoke = vi.fn(async (): Promise<unknown> => {
        throw Object.assign(new Error('offline'), { code: 'DEVICE_OFFLINE' });
      });
      const page = await mountRegisteredProjects(invoke, { availability: null });
      await act(async () => { await vi.runAllTimersAsync(); });

      expect(page.rows).toEqual([]);
      expect(page.settled).toBe(true);

      const callsBeforeRecovery = invoke.mock.calls.length;
      invoke.mockResolvedValue([{ path: '/projects/archived', lastUsedAt: '2026-09-01T00:00:00Z' }]);
      await page.setAvailability(true);

      expect(invoke.mock.calls.length).toBeGreaterThan(callsBeforeRecovery);
      expect(page.rows).toEqual([{ path: '/projects/archived', lastUsedAt: '2026-09-01T00:00:00Z' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads the catalog again after the computer reconnects', async () => {
    const invoke = vi.fn(async () => [
      { path: '/projects/archived', lastUsedAt: '2026-09-01T00:00:00Z' },
    ]);
    const page = await mountRegisteredProjects(invoke, { availability: true });

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(page.rows).toEqual([{ path: '/projects/archived', lastUsedAt: '2026-09-01T00:00:00Z' }]);

    await page.setAvailability(false);
    invoke.mockResolvedValue([{ path: '/projects/fresh', lastUsedAt: '2026-09-02T00:00:00Z' }]);
    await page.setAvailability(true);

    expect(invoke).toHaveBeenCalledTimes(2);
    expect(page.rows).toEqual([{ path: '/projects/fresh', lastUsedAt: '2026-09-02T00:00:00Z' }]);
  });

  it('reads the catalog again after the unresponsive breaker recovers', async () => {
    unresponsiveDevicesStore.markUnresponsive('a');
    try {
      const invoke = vi.fn(async (): Promise<unknown> => {
        throw Object.assign(new Error('circuit open'), { code: 'DEVICE_UNRESPONSIVE' });
      });
      const page = await mountRegisteredProjects(invoke, { availability: true });
      expect(invoke).not.toHaveBeenCalled();
      expect(page.rows).toEqual([]);
      expect(page.settled).toBe(true);

      invoke.mockResolvedValue([{ path: '/projects/archived', lastUsedAt: '2026-09-01T00:00:00Z' }]);
      await act(async () => { unresponsiveDevicesStore.clearUnresponsive('a'); });

      expect(invoke).toHaveBeenCalledTimes(1);
      expect(page.rows).toEqual([{ path: '/projects/archived', lastUsedAt: '2026-09-01T00:00:00Z' }]);
    } finally {
      unresponsiveDevicesStore.clearUnresponsive('a');
    }
  });

  it('stops the abandoned read chain after a presence flap', async () => {
    vi.useFakeTimers();
    try {
      const invoke = vi.fn()
        .mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'DEVICE_LINK_BUSY' }))
        .mockResolvedValue([{ path: '/projects/archived', lastUsedAt: '2026-09-01T00:00:00Z' }]);
      const page = await mountRegisteredProjects(invoke, { availability: true });
      expect(invoke).toHaveBeenCalledTimes(1);

      await page.setAvailability(false);
      await page.setAvailability(true);
      expect(invoke).toHaveBeenCalledTimes(2);

      await act(async () => { await vi.runAllTimersAsync(); });
      expect(invoke).toHaveBeenCalledTimes(2);
      expect(page.rows).toEqual([{ path: '/projects/archived', lastUsedAt: '2026-09-01T00:00:00Z' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not wait for a catalog the computer cannot deliver', async () => {
    const invoke = vi.fn(async () => [
      { path: '/projects/archived', lastUsedAt: '2026-09-01T00:00:00Z' },
    ]);
    const page = await mountRegisteredProjects(invoke, { availability: false });

    expect(invoke).not.toHaveBeenCalled();
    expect(page.settled).toBe(true);
  });

  it('joins the read already in flight instead of asking the host twice', async () => {
    let resolveCatalog!: (rows: unknown) => void;
    const invoke = vi.fn(
      () => new Promise((resolve) => { resolveCatalog = resolve; }),
    );
    const page = await mountRegisteredProjects(invoke, { availability: null });

    await page.setAvailability(true);

    expect(invoke).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveCatalog([{ path: '/projects/archived', lastUsedAt: '2026-09-01T00:00:00Z' }]);
    });
    expect(page.rows).toEqual([{ path: '/projects/archived', lastUsedAt: '2026-09-01T00:00:00Z' }]);
    expect(page.settled).toBe(true);
  });

  it('stops the retry chain once the page is gone', async () => {
    vi.useFakeTimers();
    try {
      const invoke = vi.fn(async () => {
        throw Object.assign(new Error('busy'), { code: 'DEVICE_LINK_BUSY' });
      });
      await mountRegisteredProjects(invoke);
      expect(invoke).toHaveBeenCalledTimes(1);

      await act(async () => { root!.unmount(); root = undefined; });
      await act(async () => { await vi.runAllTimersAsync(); });

      expect(invoke).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('picker refresh pacing', () => {
    const startedAt = Date.UTC(2026, 11, 10, 0, 0, 0);
    const catalogOf = (...paths: string[]) => paths.map((path) => ({ path, lastUsedAt: '2026-09-01T00:00:00Z', exists: true }));
    const hardFailure = () => Object.assign(new Error('host failed'), { code: 'IPC_ERROR' });
    const advance = async (ms: number) => {
      await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    };
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(startedAt);
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('re-reads in the background when the picker opens, at most once per 30 seconds', async () => {
      let resolveRead!: (rows: unknown) => void;
      const invoke = vi.fn<(...args: unknown[]) => Promise<unknown>>()
        .mockResolvedValueOnce(catalogOf('/projects/old'));
      const page = await mountRegisteredProjects(invoke, { availability: true });
      expect(invoke).toHaveBeenCalledTimes(1);

      await page.refreshOnOpen();
      await advance(29_999);
      await page.refreshOnOpen();
      expect(invoke).toHaveBeenCalledTimes(1);

      await advance(1);
      invoke.mockImplementationOnce(() => new Promise((resolve) => { resolveRead = resolve; }));
      await page.refreshOnOpen();
      expect(invoke).toHaveBeenCalledTimes(2);
      expect(page.refreshing).toBe(true);
      expect(page.allRows.map((row) => row.path)).toEqual(['/projects/old']);

      await act(async () => { resolveRead(catalogOf('/projects/old', '/projects/new')); });
      expect(page.allRows.map((row) => row.path)).toEqual(['/projects/old', '/projects/new']);
      await page.refreshOnOpen();
      expect(invoke).toHaveBeenCalledTimes(2);
    });

    it('never runs two catalog reads for the same computer at once', async () => {
      let resolveRead!: (rows: unknown) => void;
      const invoke = vi.fn(() => new Promise<unknown>((resolve) => { resolveRead = resolve; }));
      const page = await mountRegisteredProjects(invoke, { availability: true });
      await advance(10 * 60_000);

      for (let i = 0; i < 5; i += 1) {
        await page.refreshOnOpen();
        await page.retry();
      }
      expect(invoke).toHaveBeenCalledTimes(1);

      await page.refresh();
      await page.refresh();
      await act(async () => { resolveRead(catalogOf('/projects/a')); });
      expect(invoke).toHaveBeenCalledTimes(2);
      await act(async () => { resolveRead(catalogOf('/projects/a')); });
      expect(invoke).toHaveBeenCalledTimes(2);
    });

    it('backs automatic re-reads off after consecutive failures and resets after a success', async () => {
      const invoke = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => { throw hardFailure(); });
      const page = await mountRegisteredProjects(invoke, { availability: true });
      expect(invoke).toHaveBeenCalledTimes(1);

      const gaps = [60_000, 120_000, 240_000, 300_000, 300_000];
      for (const [index, gap] of gaps.entries()) {
        await advance(gap - 1);
        await page.refreshOnOpen();
        expect(invoke).toHaveBeenCalledTimes(index + 1);
        await advance(1);
        await page.refreshOnOpen();
        expect(invoke).toHaveBeenCalledTimes(index + 2);
      }

      invoke.mockResolvedValue(catalogOf('/projects/back'));
      await advance(300_000);
      await page.refreshOnOpen();
      expect(invoke).toHaveBeenCalledTimes(7);
      expect(page.incomplete).toBe(false);

      await advance(30_000);
      await page.refreshOnOpen();
      expect(invoke).toHaveBeenCalledTimes(8);
    });

    it('lets the retry button skip the backoff but not overlap or be spammed', async () => {
      const invoke = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => { throw hardFailure(); });
      const page = await mountRegisteredProjects(invoke, { availability: true });
      expect(page.incomplete).toBe(true);

      await page.retry();
      expect(invoke).toHaveBeenCalledTimes(2);
      for (let i = 0; i < 10; i += 1) await page.retry();
      expect(invoke).toHaveBeenCalledTimes(2);

      await advance(3_000);
      let resolveRead!: (rows: unknown) => void;
      invoke.mockImplementationOnce(() => new Promise((resolve) => { resolveRead = resolve; }));
      await page.retry();
      expect(invoke).toHaveBeenCalledTimes(3);
      expect(page.refreshing).toBe(true);
      expect(page.incomplete).toBe(true);
      await advance(3_000);
      await page.retry();
      expect(invoke).toHaveBeenCalledTimes(3);

      await act(async () => { resolveRead(catalogOf('/projects/back')); });
      expect(page.incomplete).toBe(false);
    });

    it('caps one opening at the existing three transient attempts and never polls', async () => {
      const invoke = vi.fn(async () => { throw Object.assign(new Error('busy'), { code: 'DEVICE_LINK_BUSY' }); });
      const page = await mountRegisteredProjects(invoke, { availability: true });
      await advance(10_000);
      expect(invoke).toHaveBeenCalledTimes(3);

      await advance(50_000);
      await page.refreshOnOpen();
      await page.refreshOnOpen();
      await advance(10_000);
      expect(invoke).toHaveBeenCalledTimes(6);

      await advance(60 * 60_000);
      expect(invoke).toHaveBeenCalledTimes(6);
    });

    it('sends nothing while the computer is offline or its breaker is open', async () => {
      const invoke = vi.fn(async () => catalogOf('/projects/a'));
      const page = await mountRegisteredProjects(invoke, { availability: false });
      await advance(10 * 60_000);
      await page.refreshOnOpen();
      await page.retry();
      expect(invoke).not.toHaveBeenCalled();
      expect(page.incomplete).toBe(false);

      await act(async () => { unresponsiveDevicesStore.markUnresponsive('a'); });
      try {
        await page.setAvailability(true);
        await page.refreshOnOpen();
        await page.retry();
        expect(invoke).not.toHaveBeenCalled();
        expect(page.incomplete).toBe(false);

        await act(async () => { unresponsiveDevicesStore.clearUnresponsive('a'); });
        expect(invoke).toHaveBeenCalledTimes(1);
      } finally {
        unresponsiveDevicesStore.clearUnresponsive('a');
      }
    });

    it('keeps the last complete list when a re-read fails and records only coarse facts', async () => {
      const sink = vi.fn();
      setStructuredDiagnosticSink(sink);
      try {
        const invoke = vi.fn<(...args: unknown[]) => Promise<unknown>>()
          .mockResolvedValueOnce(catalogOf('/projects/kept'));
        const page = await mountRegisteredProjects(invoke, { availability: true });
        expect(page.incomplete).toBe(false);

        invoke.mockImplementation(async () => {
          await new Promise((resolve) => setTimeout(resolve, 1_500));
          throw Object.assign(new Error('could not read /projects/kept'), { code: 'IPC_ERROR' });
        });
        await advance(30_000);
        await page.refreshOnOpen();
        await advance(1_500);

        expect(invoke).toHaveBeenCalledTimes(2);
        expect(page.allRows.map((row) => row.path)).toEqual(['/projects/kept']);
        expect(page.rows.map((row) => row.path)).toEqual(['/projects/kept']);
        expect(page.authoritative).toBe(true);
        expect(page.incomplete).toBe(true);
        expect(sink).toHaveBeenCalledTimes(1);
        const event = sink.mock.calls[0]?.[0];
        expect(event).toMatchObject({
          category: 'sync-error',
          code: 'SYNC_FAILED',
          message: 'project catalog read failed',
          meta: { source: 'new-session', phase: 'project-catalog', durationMs: 1_500, retryCount: 1 },
        });
        expect(JSON.stringify(event)).not.toContain('/projects/kept');
      } finally {
        setStructuredDiagnosticSink(null);
      }
    });

    it('reports the last refusal and the total wait when Cindy on the computer stops answering', async () => {
      const sink = vi.fn();
      setStructuredDiagnosticSink(sink);
      try {
        const invoke = vi.fn<(...args: unknown[]) => Promise<unknown>>()
          .mockImplementationOnce(async () => {
            await new Promise((resolve) => setTimeout(resolve, 30_000));
            throw new Error('UPSTREAM_INVOKE_TIMEOUT');
          })
          .mockRejectedValue(new Error('CINDY_UPSTREAM_DISCONNECTED'));
        const page = await mountRegisteredProjects(invoke, { availability: true });
        await advance(31_999);
        expect(invoke).toHaveBeenCalledTimes(2);
        await advance(1);

        expect(invoke).toHaveBeenCalledTimes(3);
        expect(page.incomplete).toBe(true);
        expect(sink).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          code: 'SYNC_FAILED',
          meta: {
            source: 'new-session', phase: 'project-catalog', reason: 'SYNC_PEER_APP_DISCONNECTED',
            durationMs: 32_000, retryCount: 1,
          },
        }));
      } finally {
        setStructuredDiagnosticSink(null);
      }
    });

    it('offers no retry to a computer that cannot list projects', async () => {
      const invoke = vi.fn(async () => { throw Object.assign(new Error('Old host'), { code: 'CHANNEL_NOT_ALLOWED' }); });
      const page = await mountRegisteredProjects(invoke, { availability: true });
      expect(page.settled).toBe(true);
      expect(page.incomplete).toBe(false);
    });

    it('flags a malformed reply as incomplete', async () => {
      const invoke = vi.fn(async () => [{ path: '', lastUsedAt: '2026-09-01T00:00:00Z' }]);
      const page = await mountRegisteredProjects(invoke, { availability: true });
      expect(page.authoritative).toBe(false);
      expect(page.incomplete).toBe(true);
    });

    it('re-reads once per picker opening, not on re-renders or catalog updates', async () => {
      const invoke = vi.fn(async () => catalogOf('/projects/a'));
      let open = false;
      function Harness() {
        const catalog = useRegisteredProjects('a', invoke, true, 0);
        useRefreshProjectsWhenPickerOpens(open, catalog.refreshOnOpen);
        return null;
      }
      const render = async () => { await act(async () => { root!.render(createElement(Harness)); }); };
      root = createRoot(document.createElement('div'));
      await render();
      expect(invoke).toHaveBeenCalledTimes(1);

      await advance(30_000);
      open = true;
      await render();
      expect(invoke).toHaveBeenCalledTimes(2);
      for (let i = 0; i < 5; i += 1) await render();
      await advance(10 * 60_000);
      expect(invoke).toHaveBeenCalledTimes(2);

      open = false;
      await render();
      open = true;
      await render();
      expect(invoke).toHaveBeenCalledTimes(3);

      open = false;
      await render();
      open = true;
      await render();
      expect(invoke).toHaveBeenCalledTimes(3);
    });

    it('fires the picker refresh only on the closed-to-open transition', async () => {
      const refreshOnOpen = vi.fn();
      let open = false;
      function Harness() {
        useRefreshProjectsWhenPickerOpens(open, () => refreshOnOpen());
        return null;
      }
      const render = async () => { await act(async () => { root!.render(createElement(Harness)); }); };
      root = createRoot(document.createElement('div'));
      await render();
      expect(refreshOnOpen).not.toHaveBeenCalled();
      open = true;
      await render();
      await render();
      await render();
      expect(refreshOnOpen).toHaveBeenCalledTimes(1);
      open = false;
      await render();
      open = true;
      await render();
      expect(refreshOnOpen).toHaveBeenCalledTimes(2);
    });
  });

  it('does not read the same computer again after switching back to it', async () => {
    const invoke = vi.fn((deviceId: string) => deviceId === 'a'
      ? new Promise<unknown>(() => {})
      : Promise.resolve([]));
    const page = await mountRegisteredProjects(invoke, { deviceId: 'a' });
    expect(invoke).toHaveBeenCalledTimes(1);

    await page.setDevice('b');
    expect(invoke).toHaveBeenCalledTimes(2);

    await page.setDevice('a');
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('waits for the catalog before choosing the initial workspace (#13362)', async () => {
    let resolveCatalog!: (rows: unknown) => void;
    const invoke = vi.fn(() => new Promise((resolve) => { resolveCatalog = resolve; }));
    const selectWorkingDir = vi.fn();
    const setBrowseOpen = vi.fn();
    const loadBrowsePath = vi.fn(async () => {});
    function Harness() {
      const catalog = useRegisteredProjects('a', invoke, true, 0);
      const recentWorkspaces = buildNewSessionProjectOptions({
        sessions: [], deviceId: 'a', registered: catalog.rows,
      });
      useNewSessionInitialWorkspace({
        selectedDeviceId: 'a',
        draft: { ...DEFAULT_NEW_SESSION_DRAFT, workspaceKind: 'project' },
        newSessionPreferencesLoaded: true,
        userTouchedDeviceRef: { current: false },
        preferredDefaultDevice: { deviceId: 'a', name: 'A' },
        initialWorkingDir: null,
        initialWorkspaceKeyRef: { current: null },
        recentWorkspaces,
        registeredProjectsSettled: catalog.settled,
        newSessionPreferences: null,
        selectWorkingDir,
        setBrowseOpen,
        loadBrowsePath,
      });
      return null;
    }
    root = createRoot(document.createElement('div'));
    await act(async () => { root!.render(createElement(Harness)); });

    expect(selectWorkingDir).not.toHaveBeenCalled();
    expect(setBrowseOpen).not.toHaveBeenCalled();

    await act(async () => {
      resolveCatalog([{ path: '/projects/archived', lastUsedAt: '2026-09-01T00:00:00Z' }]);
    });

    expect(selectWorkingDir).toHaveBeenCalledWith('/projects/archived');
    expect(setBrowseOpen).not.toHaveBeenCalled();
  });

  it('stops waiting for a catalog that never arrives (#13362)', async () => {
    vi.useFakeTimers();
    try {
      const invoke = vi.fn(() => new Promise<unknown>(() => {}));
      const selectWorkingDir = vi.fn();
      const setBrowseOpen = vi.fn();
      const loadBrowsePath = vi.fn(async () => {});
      const initialWorkspaceKeyRef = { current: null as string | null };
      function Harness() {
        const catalog = useRegisteredProjects('a', invoke, true, 0);
        const recentWorkspaces = buildNewSessionProjectOptions({
          sessions: [], deviceId: 'a', registered: catalog.rows,
        });
        useNewSessionInitialWorkspace({
          selectedDeviceId: 'a',
          draft: { ...DEFAULT_NEW_SESSION_DRAFT, workspaceKind: 'project' },
          newSessionPreferencesLoaded: true,
          userTouchedDeviceRef: { current: false },
          preferredDefaultDevice: { deviceId: 'a', name: 'A' },
          initialWorkingDir: null,
          initialWorkspaceKeyRef,
          recentWorkspaces,
          registeredProjectsSettled: catalog.settled,
          newSessionPreferences: null,
          selectWorkingDir,
          setBrowseOpen,
          loadBrowsePath,
        });
        return null;
      }
      root = createRoot(document.createElement('div'));
      await act(async () => { root!.render(createElement(Harness)); });

      expect(selectWorkingDir).not.toHaveBeenCalled();
      expect(setBrowseOpen).not.toHaveBeenCalled();

      await act(async () => { await vi.advanceTimersByTimeAsync(INITIAL_WORKSPACE_WAIT_MS); });

      expect(setBrowseOpen).toHaveBeenCalledWith(true);
      expect(selectWorkingDir).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('re-reads the catalog after a project is created on the computer', async () => {
    const invoke = vi.fn(async () => [
      { path: '/projects/archived', lastUsedAt: '2026-09-01T00:00:00Z' },
    ]);
    const page = await mountRegisteredProjects(invoke);

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(page.rows).toEqual([{ path: '/projects/archived', lastUsedAt: '2026-09-01T00:00:00Z' }]);

    invoke.mockResolvedValue([
      { path: '/projects/archived', lastUsedAt: '2026-09-01T00:00:00Z' },
      { path: '/projects/fresh', lastUsedAt: '2026-09-02T00:00:00Z' },
    ]);
    await page.refresh();

    expect(invoke).toHaveBeenCalledTimes(2);
    expect(page.rows).toEqual([
      { path: '/projects/archived', lastUsedAt: '2026-09-01T00:00:00Z' },
      { path: '/projects/fresh', lastUsedAt: '2026-09-02T00:00:00Z' },
    ]);
  });

  it('does not replace an open picker with the directory browser', async () => {
    vi.useFakeTimers();
    try {
      const invoke = vi.fn(() => new Promise<unknown>(() => {}));
      const selectWorkingDir = vi.fn();
      const setBrowseOpen = vi.fn();
      const loadBrowsePath = vi.fn(async () => {});
      let explicitSelectionOpen = true;
      function Harness() {
        const catalog = useRegisteredProjects('a', invoke, true, 0);
        useNewSessionInitialWorkspace({
          selectedDeviceId: 'a',
          draft: { ...DEFAULT_NEW_SESSION_DRAFT, workspaceKind: 'project' },
          newSessionPreferencesLoaded: true,
          userTouchedDeviceRef: { current: false },
          preferredDefaultDevice: { deviceId: 'a', name: 'A' },
          initialWorkingDir: null,
          initialWorkspaceKeyRef: { current: null },
          recentWorkspaces: buildNewSessionProjectOptions({
            sessions: [], deviceId: 'a', registered: catalog.rows,
          }),
          registeredProjectsSettled: catalog.settled,
          explicitSelectionOpen,
          newSessionPreferences: null,
          selectWorkingDir,
          setBrowseOpen,
          loadBrowsePath,
        });
        return null;
      }
      root = createRoot(document.createElement('div'));
      await act(async () => { root!.render(createElement(Harness)); });

      await act(async () => { await vi.advanceTimersByTimeAsync(INITIAL_WORKSPACE_WAIT_MS); });
      expect(setBrowseOpen).not.toHaveBeenCalled();
      expect(loadBrowsePath).not.toHaveBeenCalled();

      explicitSelectionOpen = false;
      await act(async () => { root!.render(createElement(Harness)); });
      await act(async () => { await vi.advanceTimersByTimeAsync(INITIAL_WORKSPACE_WAIT_MS); });
      expect(setBrowseOpen).toHaveBeenCalledWith(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits for the running catalog read before refreshing', async () => {
    let resolveCatalog!: (rows: unknown) => void;
    const invoke = vi.fn(() => new Promise<unknown>((resolve) => { resolveCatalog = resolve; }));
    const page = await mountRegisteredProjects(invoke);

    expect(invoke).toHaveBeenCalledTimes(1);

    await page.refresh();
    expect(invoke).toHaveBeenCalledTimes(1);

    await act(async () => { resolveCatalog([{ path: '/projects/archived', lastUsedAt: '2026-09-01T00:00:00Z' }]); });

    expect(invoke).toHaveBeenCalledTimes(2);
    expect(page.rows).toEqual([{ path: '/projects/archived', lastUsedAt: '2026-09-01T00:00:00Z' }]);
  });

  it('does not fall back into the browser after the user leaves project mode', async () => {
    vi.useFakeTimers();
    try {
      const invoke = vi.fn(() => new Promise<unknown>(() => {}));
      const selectWorkingDir = vi.fn();
      const setBrowseOpen = vi.fn();
      const loadBrowsePath = vi.fn(async () => {});
      let kind: NewSessionWorkspaceKind = 'project';
      function Harness() {
        const catalog = useRegisteredProjects('a', invoke, true, 0);
        useNewSessionInitialWorkspace({
          selectedDeviceId: 'a',
          draft: { ...DEFAULT_NEW_SESSION_DRAFT, workspaceKind: kind },
          newSessionPreferencesLoaded: true,
          userTouchedDeviceRef: { current: false },
          preferredDefaultDevice: { deviceId: 'a', name: 'A' },
          initialWorkingDir: null,
          initialWorkspaceKeyRef: { current: null },
          recentWorkspaces: buildNewSessionProjectOptions({
            sessions: [], deviceId: 'a', registered: catalog.rows,
          }),
          registeredProjectsSettled: catalog.settled,
          newSessionPreferences: null,
          selectWorkingDir,
          setBrowseOpen,
          loadBrowsePath,
        });
        return null;
      }
      root = createRoot(document.createElement('div'));
      await act(async () => { root!.render(createElement(Harness)); });

      kind = 'dialogue';
      await act(async () => { root!.render(createElement(Harness)); });
      await act(async () => { await vi.advanceTimersByTimeAsync(INITIAL_WORKSPACE_WAIT_MS); });

      expect(setBrowseOpen).not.toHaveBeenCalled();
      expect(loadBrowsePath).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { entry: 'with route options', hasRoute: true, choosesDevice: false, expectedAfterClose: 'mbp' },
    { entry: 'without route options', hasRoute: false, choosesDevice: false, expectedAfterClose: 'mbp' },
    { entry: 'without route options and with a manual choice', hasRoute: false, choosesDevice: true, expectedAfterClose: 'other' },
  ])('keeps the device picker and selection stable as devices appear $entry', async ({ hasRoute, choosesDevice, expectedAfterClose }) => {
    vi.mocked(readNewSessionPreferences).mockResolvedValue({
      workspaceKind: 'project',
      device: { deviceId: 'studio', name: 'Mac Studio' },
      agentKind: null,
      permissionModeByAgent: {},
      workingDirByDevice: {},
      workspaceKindByDevice: {},
      remoteAgentByDevice: {},
    });
    const initialOptions = [{ deviceId: 'mbp', name: 'MBP' }, { deviceId: 'other', name: 'Other' }];
    const routeOptions = hasRoute ? initialOptions : [];
    const routeDevice = routeOptions[0];
    let current!: { selectedDeviceId: string; devicePickerOpen: boolean; openPicker(): void; closePicker(deviceId?: string): void };

    function Harness({ options }: { options: Array<{ deviceId: string; name: string }> }) {
      const [selectedDeviceId, setSelectedDeviceId] = useState(routeDevice?.deviceId ?? '');
      const [, setSelectedDeviceName] = useState(routeDevice?.name ?? '');
      const [devicePickerOpen, setDevicePickerOpen] = useState(false);
      const [newSessionPreferences, setNewSessionPreferences] = useState<NewSessionStoredPreferences | null>(null);
      const [newSessionPreferencesLoaded, setNewSessionPreferencesLoaded] = useState(false);
      const [, setDraft] = useState(DEFAULT_NEW_SESSION_DRAFT);
      const appliedDefaultDeviceKeyRef = useRef<string | null>(null);
      const userTouchedDeviceRef = useRef(false);
      const userTouchedWorkspaceRef = useRef(false);
      const workingDirPreferenceOverridesRef = useRef<Record<string, string>>({});
      const workspaceKindPreferenceOverridesRef = useRef<Record<string, NewSessionWorkspaceKind>>({});
      const defaultDeviceOptions = useStableNewSessionDefaultDeviceOptions({
        routeDeviceOptions: routeOptions,
        deviceOptions: options,
        newSessionPreferencesLoaded,
        scopeKey: `self|${routeDevice?.deviceId ?? ''}`,
      });
      const preferredDefaultDevice = useMemo(() => pickNewSessionDefaultDevice({
        deviceOptions: defaultDeviceOptions,
        preferredDeviceId: newSessionPreferences?.device?.deviceId,
        routeDevice,
        routeDeviceExplicit: false,
      }), [defaultDeviceOptions, newSessionPreferences?.device?.deviceId]);
      useNewSessionWorkspacePreferences({
        selectedDeviceId,
        newSessionPreferences,
        setNewSessionPreferences,
        newSessionPreferencesLoaded,
        setNewSessionPreferencesLoaded,
        workingDirPreferenceOverridesRef,
        workspaceKindPreferenceOverridesRef,
        initialWorkingDir: null,
        userTouchedWorkspaceRef,
        setDraft,
        userTouchedDeviceRef,
        routeDeviceId: routeDevice?.deviceId ?? '',
        routeDeviceName: routeDevice?.name ?? '',
        routeDeviceExplicit: false,
        appliedDefaultDeviceKeyRef,
        preferredDefaultDevice,
        setSelectedDeviceId,
        setSelectedDeviceName,
        devicePickerOpen,
      });
      current = {
        selectedDeviceId,
        devicePickerOpen,
        openPicker: () => setDevicePickerOpen(true),
        closePicker: (deviceId) => {
          if (deviceId) {
            userTouchedDeviceRef.current = true;
            setSelectedDeviceId(deviceId);
          }
          setDevicePickerOpen(false);
        },
      };
      return null;
    }

    root = createRoot(document.createElement('div'));
    await act(async () => { root!.render(createElement(Harness, { options: initialOptions })); });
    expect(current.selectedDeviceId).toBe('mbp');
    act(() => current.openPicker());
    expect(current.devicePickerOpen).toBe(true);

    const liveOptions = [...initialOptions, { deviceId: 'studio', name: 'Mac Studio' }];
    await act(async () => { root!.render(createElement(Harness, { options: liveOptions })); });
    expect(current.devicePickerOpen).toBe(true);
    expect(current.selectedDeviceId).toBe('mbp');

    act(() => current.closePicker(choosesDevice ? 'other' : undefined));
    expect(current.devicePickerOpen).toBe(false);
    expect(current.selectedDeviceId).toBe(expectedAfterClose);
  });

  it('defers first live default while picker is open from an empty list and freezes after first non-empty arrival', async () => {
    vi.mocked(readNewSessionPreferences).mockResolvedValue({
      workspaceKind: 'project',
      device: { deviceId: 'studio', name: 'Mac Studio' },
      agentKind: null,
      permissionModeByAgent: {},
      workingDirByDevice: {},
      workspaceKindByDevice: {},
      remoteAgentByDevice: {},
    });
    let current!: { selectedDeviceId: string; devicePickerOpen: boolean; openPicker(): void; closePicker(): void };

    function Harness({ options }: { options: Array<{ deviceId: string; name: string }> }) {
      const [selectedDeviceId, setSelectedDeviceId] = useState('');
      const [, setSelectedDeviceName] = useState('');
      const [devicePickerOpen, setDevicePickerOpen] = useState(false);
      const [newSessionPreferences, setNewSessionPreferences] = useState<NewSessionStoredPreferences | null>(null);
      const [newSessionPreferencesLoaded, setNewSessionPreferencesLoaded] = useState(false);
      const [, setDraft] = useState(DEFAULT_NEW_SESSION_DRAFT);
      const appliedDefaultDeviceKeyRef = useRef<string | null>(null);
      const userTouchedDeviceRef = useRef(false);
      const userTouchedWorkspaceRef = useRef(false);
      const workingDirPreferenceOverridesRef = useRef<Record<string, string>>({});
      const workspaceKindPreferenceOverridesRef = useRef<Record<string, NewSessionWorkspaceKind>>({});
      const defaultDeviceOptions = useStableNewSessionDefaultDeviceOptions({
        routeDeviceOptions: [],
        deviceOptions: options,
        newSessionPreferencesLoaded,
        scopeKey: 'self|',
      });
      const preferredDefaultDevice = useMemo(() => pickNewSessionDefaultDevice({
        deviceOptions: defaultDeviceOptions,
        preferredDeviceId: newSessionPreferences?.device?.deviceId,
        routeDevice: null,
        routeDeviceExplicit: false,
      }), [defaultDeviceOptions, newSessionPreferences?.device?.deviceId]);
      useNewSessionWorkspacePreferences({
        selectedDeviceId,
        newSessionPreferences,
        setNewSessionPreferences,
        newSessionPreferencesLoaded,
        setNewSessionPreferencesLoaded,
        workingDirPreferenceOverridesRef,
        workspaceKindPreferenceOverridesRef,
        initialWorkingDir: null,
        userTouchedWorkspaceRef,
        setDraft,
        userTouchedDeviceRef,
        routeDeviceId: '',
        routeDeviceName: '',
        routeDeviceExplicit: false,
        appliedDefaultDeviceKeyRef,
        preferredDefaultDevice,
        setSelectedDeviceId,
        setSelectedDeviceName,
        devicePickerOpen,
      });
      current = {
        selectedDeviceId,
        devicePickerOpen,
        openPicker: () => setDevicePickerOpen(true),
        closePicker: () => setDevicePickerOpen(false),
      };
      return null;
    }

    root = createRoot(document.createElement('div'));
    await act(async () => { root!.render(createElement(Harness, { options: [] })); });
    expect(current.selectedDeviceId).toBe('');
    act(() => current.openPicker());
    expect(current.devicePickerOpen).toBe(true);

    await act(async () => { root!.render(createElement(Harness, { options: [{ deviceId: 'mbp', name: 'MBP' }] })); });
    expect(current.devicePickerOpen).toBe(true);
    expect(current.selectedDeviceId).toBe('');

    act(() => current.closePicker());
    expect(current.devicePickerOpen).toBe(false);
    expect(current.selectedDeviceId).toBe('mbp');

    await act(async () => {
      root!.render(createElement(Harness, {
        options: [{ deviceId: 'mbp', name: 'MBP' }, { deviceId: 'studio', name: 'Mac Studio' }],
      }));
    });
    expect(current.selectedDeviceId).toBe('mbp');
  });

  it('notifies onUserWorkspaceChange on manual workspace selections without firing for internal initial selection', async () => {
    const page = mountWorkspace();
    await page.resolvePreferences('project', 'a', { a: '/init/a' });
    expect(page.bindings.onUserWorkspaceChange).not.toHaveBeenCalled();

    act(() => page.current.selectRecentProject('/manual/other'));
    expect(page.bindings.onUserWorkspaceChange).toHaveBeenCalledTimes(1);

    act(() => page.current.selectDialogueWorkspace());
    expect(page.bindings.onUserWorkspaceChange).toHaveBeenCalledTimes(2);

    act(() => page.current.chooseWorkingDir('/manual/browsed'));
    expect(page.bindings.onUserWorkspaceChange).toHaveBeenCalledTimes(3);

    act(() => page.current.openProjectBrowse());
    expect(page.bindings.onUserWorkspaceChange).toHaveBeenCalledTimes(4);
  });
});

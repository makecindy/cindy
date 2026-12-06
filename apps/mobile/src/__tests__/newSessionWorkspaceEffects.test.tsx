// @vitest-environment jsdom
import { i18n } from '@/i18n';
import { act, createElement, useCallback, useEffect, useMemo, useRef, useState, type SetStateAction } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_NEW_SESSION_DRAFT,
  buildNewSessionProjectOptions,
  buildRecentWorkspaceOptions,
  pickNewSessionDefaultDevice,
  resolveWorkspaceForDeviceSwitch,
  type NewSessionDraft,
  type NewSessionStoredPreferences,
  type NewSessionWorkspaceKind,
} from '@/session/newSession';
import {
  DEFAULT_NEW_SESSION_DEFAULTS,
  resolveNewSessionDefaultDevice,
  type NewSessionDefaults,
} from '@/session/newSessionDefaults';
import { readNewSessionDefaults } from '@/session/newSessionDefaultsStore';

import { createInitialNewSessionDraft, patchNewSessionDraft, restoreNewSessionDraft } from '@/session/newSessionForm';
import { INITIAL_WORKSPACE_WAIT_MS, useNewSessionStashedDraft, useNewSessionWorkspacePreferences, useNewSessionWorkspaceActions, useNewSessionInitialWorkspace, useRegisteredProjects } from '@/session/useNewSessionWorkspace';
import { readNewSessionPreferences, saveNewSessionPreferences } from '@/session/newSessionPreferenceStore';
import { unresponsiveDevicesStore } from '@/device-link/unresponsiveDevicesStore';
import type { RemoteSerializedAttachment, RemoteSession } from '@/session/types';
import type { OrcaWorkerFormValue } from '@/session/orcaTeam';
import type { RegisteredProjectRow } from '@/session/newSession';

vi.mock('@/session/newSessionPreferenceStore', () => ({
  readNewSessionPreferences: vi.fn(),
  saveNewSessionPreferences: vi.fn(async () => {}),
}));
vi.mock('@/session/newSessionDefaultsStore', () => ({
  readNewSessionDefaults: vi.fn(async () => ({
    app: { device: { kind: 'follow-last' }, workspace: { kind: 'follow-last' } },
    widget: { device: { kind: 'follow-app' }, workspace: { kind: 'follow-app' } },
  })),
  saveNewSessionDefaults: vi.fn(async () => {}),
}));

// Unit: mount production hooks against pending preferences and a visible form.
// #4103 and mobile-development creation recovery: late defaults must not replace
// explicit/restored input or borrow another computer's project directory.
interface WorkspaceState {
  draft: NewSessionDraft;
  firstMessageSelection: { start: number; end: number };
  selectedDeviceId: string;
  newSessionPreferencesLoaded: boolean;
  selectDialogueWorkspace(): void;
  selectRecentProject(path: string): void;
  openProjectBrowse(): void;
  /** 模拟页面 selectDevice 里与工作区相关的部分:标记用户动过设备、重置初始工作区决策、清空项目目录。 */
  switchDevice(deviceId: string): void;
  /** 模拟在「新建任务默认」弹窗里保存一份新默认。 */
  replaceDefaults(next: NewSessionDefaults): void;
}
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
afterEach(() => { act(() => root?.unmount()); root = undefined; });

function mountWorkspace(options: { initialWorkingDir?: string; restoredKind?: NewSessionWorkspaceKind; collabDraft?: OrcaWorkerFormValue; suggestion?: string; routeDraft?: string | string[]; deviceExplicit?: boolean; originProfile?: 'app' | 'widget'; defaults?: NewSessionDefaults } = {}) {
  vi.mocked(readNewSessionDefaults).mockResolvedValue(options.defaults ?? DEFAULT_NEW_SESSION_DEFAULTS);
  let resolveRead!: (value: NewSessionStoredPreferences) => void;
  const pendingRead = new Promise<NewSessionStoredPreferences>((resolve) => { resolveRead = resolve; });
  const deviceOptions = [{ deviceId: 'a', name: 'A' }, { deviceId: 'b', name: 'B' }];
  const initialWorkingDir = options.initialWorkingDir ?? null;
  const bindings = {
    editRecoveredDraft: vi.fn(), creatingRef: { current: false }, voiceDictionaryLearningTrackerRef: { current: null },
    params: { suggestion: options.suggestion, draft: options.routeDraft, editSessionId: options.restoredKind ? 'failed-task' : undefined }, t: i18n.getFixedT('zh-CN'),
    routeDeviceId: 'a', routeDeviceName: 'A', routeDeviceFallback: deviceOptions[0],
    routeDeviceExplicit: options.deviceExplicit ?? !!initialWorkingDir, deviceOptions, initialWorkingDir, visualInitialDraft: null,
    sessions: deviceOptions.map(({ deviceId }) => ({
      deviceLinkDeviceId: deviceId, workingDir: `/projects/${deviceId}`, workspaceKind: 'project',
      status: 'active', updatedAt: '2026-09-01T00:00:00Z',
    } as RemoteSession)),
    readNewSessionPreferences, saveNewSessionPreferences,
    drainStashedNewSessionDraft: vi.fn((sessionId?: string, deviceId?: string) => options.restoredKind && sessionId === 'failed-task' && deviceId === 'a' ? {
      draft: { ...DEFAULT_NEW_SESSION_DRAFT, workspaceKind: options.restoredKind,
        workingDir: options.restoredKind === 'project' ? '/restored/project' : '',
        firstMessage: 'restored draft' },
      attachments: [], deviceId: 'a', deviceName: 'A', notice: null, collabDraft: options.collabDraft ?? null,
    } : null),
    onRestoreCollab: vi.fn(),
    loadBrowsePath: vi.fn(async () => {}), setDevicePickerOpen: vi.fn(),
    setAttachments: vi.fn(), setAttachmentError: vi.fn(), setBrowseOpen: vi.fn(),
    setBrowseError: vi.fn(), setShowHiddenDirectories: vi.fn(), setWorkspacePickerOpen: vi.fn(),
  };
  vi.mocked(readNewSessionPreferences).mockImplementation(() => pendingRead);
  vi.mocked(saveNewSessionPreferences).mockClear();
  let current!: WorkspaceState;
  const commits: Array<{ device: string; kind: NewSessionWorkspaceKind; path: string }> = [];
  function Harness() {
    const [selectedDeviceId, setSelectedDeviceId] = useState(bindings.routeDeviceId);
    const [, setSelectedDeviceName] = useState(bindings.routeDeviceName);
    const [newSessionPreferences, setNewSessionPreferences] = useState<NewSessionStoredPreferences | null>(null);
    const [newSessionDefaults, setNewSessionDefaults] = useState<NewSessionDefaults | null>(null);
    const [newSessionPreferencesLoaded, setNewSessionPreferencesLoaded] = useState(false);
    const [browseOpen, setBrowseOpenState] = useState(false);
    const setBrowseOpenTracked = useCallback((next: SetStateAction<boolean>) => {
      bindings.setBrowseOpen(next);
      setBrowseOpenState(next);
    }, []);
    const [draft, setDraft] = useState(() => createInitialNewSessionDraft({
      initialWorkingDir, visualInitialDraft: null, routeDraft: options.routeDraft,
      suggestion: options.suggestion, t: bindings.t,
    }));
    const workingDirPreferenceOverridesRef = useRef<Record<string, string>>({});
    const workspaceKindPreferenceOverridesRef = useRef<Record<string, NewSessionWorkspaceKind>>({});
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
    const preferredDefaultDevice = useMemo(() => resolveNewSessionDefaultDevice({
      defaults: newSessionDefaults ?? DEFAULT_NEW_SESSION_DEFAULTS,
      profile: options.originProfile ?? 'app',
      deviceOptions,
      rememberedDeviceId: newSessionPreferences?.device?.deviceId ?? null,
      routeDevice: bindings.routeDeviceFallback,
      routeDeviceExplicit: bindings.routeDeviceExplicit,
    }).device, [newSessionDefaults, newSessionPreferences, options.originProfile]);
    const recentWorkspaces = useMemo(() => buildRecentWorkspaceOptions(
      bindings.sessions.filter(session => session.deviceLinkDeviceId === selectedDeviceId), selectedDeviceId,
    ), [selectedDeviceId]);
    const common = { ...bindings, selectedDeviceId, setSelectedDeviceId, setSelectedDeviceName,
      newSessionPreferences, setNewSessionPreferences, newSessionPreferencesLoaded, setNewSessionPreferencesLoaded,
      newSessionDefaults, setNewSessionDefaults, originProfile: options.originProfile ?? 'app',
      workingDirPreferenceOverridesRef, workspaceKindPreferenceOverridesRef, initialWorkspaceKeyRef, appliedDefaultDeviceKeyRef,
      userTouchedDeviceRef, userTouchedWorkspaceRef, draft, setDraft, preferredDefaultDevice,
      setBrowseOpen: setBrowseOpenTracked };
    useNewSessionStashedDraft({ ...common, sessionId: bindings.params.editSessionId, deviceId: 'a',
      restoreCreationDraft });
    useNewSessionWorkspacePreferences(common);
    const patchDraft = useCallback((patch: Partial<NewSessionDraft>) => patchNewSessionDraft({
      ...bindings, firstMessageRef, setDraft,
    }, patch), []);
    const actions = useNewSessionWorkspaceActions({ ...common, patchDraft });
    useNewSessionInitialWorkspace({
      ...common,
      browseOpen,
      recentWorkspaces,
      registeredProjectsSettled: true,
      originProfile: options.originProfile ?? 'app',
      patchDraft,
      selectWorkingDir: actions.selectWorkingDir,
    });
    current = { draft, selectedDeviceId, newSessionPreferencesLoaded, firstMessageSelection, ...actions,
      switchDevice: deviceId => {
        userTouchedDeviceRef.current = true;
        if (deviceId === selectedDeviceId) return;
        initialWorkspaceKeyRef.current = null;
        setBrowseOpenTracked(false);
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
      replaceDefaults: next => { act(() => setNewSessionDefaults(next)); },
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
    ) {
      await act(async () => {
        resolveRead({ workspaceKind: kind, device: { deviceId, name: deviceId },
          agentKind: null, permissionModeByAgent: {}, workingDirByDevice, workspaceKindByDevice, remoteAgentByDevice: {} });
        await pendingRead;
      });
    },
  };
}

describe('new session workspace page effects', () => {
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
    // Creation recovery must restore the associated Worker plan along with the
    // Lead's input; the former page-literal guard could miss a disconnected hook.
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
      // 显式点选最近项目同时按设备记住目录(#4103)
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
    // 用户上次在设备 b 显式选了第三个目录(它甚至不在最近列表里);重进后应恢复它而不是最近首项 /projects/b
    await page.resolvePreferences('project', 'b', { b: '/projects/third', a: '/projects/other' });
    expect(page.current.selectedDeviceId).toBe('b');
    expect(page.current.draft).toMatchObject({ workspaceKind: 'project', workingDir: '/projects/third' });
    // 自动恢复不算显式选择:不得把它再写回目录记忆
    expect(page.bindings.saveNewSessionPreferences).not.toHaveBeenCalledWith(
      expect.objectContaining({ workingDirForDevice: expect.anything() }),
    );
    expect(page.bindings.loadBrowsePath).not.toHaveBeenCalled();
  });

  it('uses the directory chosen in this session after switching devices and back, not the stale stored one (#4103 Codex P2)', async () => {
    const page = mountWorkspace();
    await page.resolvePreferences('project', 'a', { a: '/projects/old-a' });
    expect(page.current.draft.workingDir).toBe('/projects/old-a');
    // 本页内显式换成新目录 → 内存里的设备记忆同步更新(落盘不回写 state)
    act(() => page.current.selectRecentProject('/projects/new-a'));
    expect(page.current.draft.workingDir).toBe('/projects/new-a');
    // 切到 b(无记忆 → 最近首项),再切回 a:应恢复本页刚选的 new-a,而不是读取时的 old-a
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

    // Switching back to device a restores its remembered project instead of staying in dialogue.
    act(() => page.current.switchDevice('a'));
    expect(page.current.draft).toMatchObject({ workspaceKind: 'project', workingDir: '/projects/alpha' });

    // Switching back to device b restores its explicit dialogue choice.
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
    // Global workspaceKind is still 'dialogue' (written on device b), while remembered device a
    // has workspaceKindByDevice.a = 'project' and workingDirByDevice.a = '/projects/alpha'.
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

  // 「新建任务默认」：应用内 / 桌面小组件两份档案、保存后立即生效、手动选择不被覆盖。
  it('opens on the in-app default computer and project even when the remembered choice differs', async () => {
    const page = mountWorkspace({
      defaults: {
        app: {
          device: { kind: 'device', deviceId: 'b', name: 'B' },
          workspace: { kind: 'project', deviceId: 'b', workingDir: '/default/b' },
        },
        widget: { device: { kind: 'follow-app' }, workspace: { kind: 'follow-app' } },
      },
    });
    await page.resolvePreferences('project', 'a', { a: '/old/a' });
    expect(page.current.selectedDeviceId).toBe('b');
    expect(page.current.draft).toMatchObject({ workspaceKind: 'project', workingDir: '/default/b' });
  });

  it('uses the widget profile only for a widget origin and ignores the in-app default', async () => {
    const page = mountWorkspace({
      originProfile: 'widget',
      defaults: {
        app: {
          device: { kind: 'device', deviceId: 'a', name: 'A' },
          workspace: { kind: 'project', deviceId: 'a', workingDir: '/app/a' },
        },
        widget: {
          device: { kind: 'device', deviceId: 'b', name: 'B' },
          workspace: { kind: 'dialogue' },
        },
      },
    });
    await page.resolvePreferences('project', 'a', { a: '/old/a' });
    expect(page.current.selectedDeviceId).toBe('b');
    expect(page.current.draft).toMatchObject({ workspaceKind: 'dialogue', workingDir: '' });
  });

  it('applies a saved default to the current untouched task, but never after a manual choice', async () => {
    const page = mountWorkspace();
    await page.resolvePreferences('project', 'a', { a: '/old/a' });
    expect(page.current.draft.workingDir).toBe('/old/a');

    page.current.replaceDefaults({
      app: { device: { kind: 'follow-last' }, workspace: { kind: 'dialogue' } },
      widget: { device: { kind: 'follow-app' }, workspace: { kind: 'follow-app' } },
    });
    expect(page.current.draft).toMatchObject({ workspaceKind: 'dialogue', workingDir: '' });

    act(() => page.current.selectRecentProject('/manual'));
    page.current.replaceDefaults({
      app: {
        device: { kind: 'follow-last' },
        workspace: { kind: 'project', deviceId: 'a', workingDir: '/default/new' },
      },
      widget: { device: { kind: 'follow-app' }, workspace: { kind: 'follow-app' } },
    });
    expect(page.current.draft).toMatchObject({ workspaceKind: 'project', workingDir: '/manual' });
  });

  it('does not push a new default workspace after the user manually switched computers', async () => {
    const page = mountWorkspace();
    await page.resolvePreferences('project', 'a', { a: '/old/a' });
    act(() => page.current.switchDevice('b'));
    expect(page.current.draft.workingDir).toBe('/projects/b');

    page.current.replaceDefaults({
      app: { device: { kind: 'follow-last' }, workspace: { kind: 'dialogue' } },
      widget: { device: { kind: 'follow-app' }, workspace: { kind: 'follow-app' } },
    });
    expect(page.current.draft).toMatchObject({ workspaceKind: 'project', workingDir: '/projects/b' });
  });
});

// #13362, unit: 归档任务会把它移出手机本地会话,项目下的任务全部归档后,只从会话
// 推导的新建页项目清单就没有这个项目了。被控端登记的项目目录(local-db:recent-workdirs:list)
// 与任务归档无关,新建页靠它补齐项目候选。
describe('new task page reads the host project catalog', () => {
  async function mountRegisteredProjects(
    invoke: (deviceId: string, channel: string, args?: unknown[]) => Promise<unknown>,
    initial: { availability?: boolean | null; deviceId?: string } = {},
  ) {
    let catalog = {
      rows: [] as RegisteredProjectRow[],
      allRows: [] as Array<{ path: string; lastUsedAt: string; exists?: boolean }>,
      authoritative: false,
      settled: false,
      refresh: () => {},
    };
    let refreshCatalog = () => {};
    let availability = initial.availability ?? null;
    let deviceId = initial.deviceId ?? 'a';
    function Harness() {
      catalog = useRegisteredProjects(deviceId, invoke, availability, 0);
      refreshCatalog = catalog.refresh;
      return null;
    }
    root = createRoot(document.createElement('div'));
    await act(async () => { root!.render(createElement(Harness)); });
    return {
      get rows() { return catalog.rows; },
      get allRows() { return catalog.allRows; },
      get authoritative() { return catalog.authoritative; },
      get settled() { return catalog.settled; },
      async refresh() {
        await act(async () => { refreshCatalog(); });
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
    // 登记目录只有显式移除才退出,删掉的目录还留着(exists: false)。
    // 选它就是给 Agent 一个不存在的 cwd,创建时必失败 —— 别让它进项目清单。
    const invoke = vi.fn(async () => [
      { path: '/projects/gone', lastUsedAt: '2026-09-01T00:00:00Z', exists: false },
      { path: '/projects/here', lastUsedAt: '2026-09-01T00:00:00Z', exists: true },
    ]);
    const page = await mountRegisteredProjects(invoke);

    expect(page.rows).toEqual([{ path: '/projects/here', lastUsedAt: '2026-09-01T00:00:00Z' }]);
  });

  it('marks malformed catalog replies non-authoritative instead of retaining stale host rows', async () => {
    // 先成功读到权威目录,后续刷新收到含非法行的响应时,不能保留旧的 allRows/authoritative
    // 与新解析的 rows 混拼(Codex inline 4782208419)。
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
    // 老被控端没有这个 channel:读失败不能把新建页的项目清单清空,也不能反复重试。
    const invoke = vi.fn(async () => { throw Object.assign(new Error('Old host'), { code: 'CHANNEL_NOT_ALLOWED' }); });
    const page = await mountRegisteredProjects(invoke);

    expect(page.rows).toEqual([]);
    expect(invoke).toHaveBeenCalledTimes(1);
    // 没有这个 channel = 已读到空清单,别让调用方一直等。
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
    // 离线打开新建页时读不到登记项目;电脑恢复后必须补读,否则归档掉的项目一直不出现。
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
    // 读成功之后电脑掉线又恢复:链路代次是全局的,单机重连不改它,
    // 清单必须重新读一遍——不然恢复后还是掉线前那份,期间电脑上加的项目不出现。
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
    // 熔断打开时 invoke 会本地直拒 DEVICE_UNRESPONSIVE(永久失败,不重试);
    // 熔断恢复后既没有 presence 变化也没有链路代次变化,不订阅这个信号就一直补不上读,
    // 熔断期间打开的新建页会一直是空的登记清单(Codex inline 4778798162)。
    unresponsiveDevicesStore.markUnresponsive('a');
    try {
      const invoke = vi.fn(async (): Promise<unknown> => {
        throw Object.assign(new Error('circuit open'), { code: 'DEVICE_UNRESPONSIVE' });
      });
      const page = await mountRegisteredProjects(invoke, { availability: true });
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(page.rows).toEqual([]);

      invoke.mockResolvedValue([{ path: '/projects/archived', lastUsedAt: '2026-09-01T00:00:00Z' }]);
      await act(async () => { unresponsiveDevicesStore.clearUnresponsive('a'); });

      expect(invoke).toHaveBeenCalledTimes(2);
      expect(page.rows).toEqual([{ path: '/projects/archived', lastUsedAt: '2026-09-01T00:00:00Z' }]);
    } finally {
      unresponsiveDevicesStore.clearUnresponsive('a');
    }
  });

  it('stops the abandoned read chain after a presence flap', async () => {
    // 读在途(第一次失败、退避中)时电脑掉线又恢复:掉线时把这次读作废,恢复后只发
    // 一条新的读。旧的那条链不该再重试——否则两条链并行打被控端,而那份读要扫会话表、
    // 还 stat 每条登记路径(Codex inline 4778652256)。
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
      // 旧的那条链没有第 3 次 invoke,清单来自新读。
      expect(invoke).toHaveBeenCalledTimes(2);
      expect(page.rows).toEqual([{ path: '/projects/archived', lastUsedAt: '2026-09-01T00:00:00Z' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not wait for a catalog the computer cannot deliver', async () => {
    // 电脑已知不可达:这次读不会发生,不能让它一直「未落定」,否则初始工作区
    // 既不选目录也不开浏览器。
    const invoke = vi.fn(async () => [
      { path: '/projects/archived', lastUsedAt: '2026-09-01T00:00:00Z' },
    ]);
    const page = await mountRegisteredProjects(invoke, { availability: false });

    expect(invoke).not.toHaveBeenCalled();
    expect(page.settled).toBe(true);
  });

  it('joins the read already in flight instead of asking the host twice', async () => {
    // 可用性由「还没定论」翻成「可达」时 effect 重跑,但上一次读已经发出去了:
    // 接上它,别让被控端把整份登记目录再扫一遍。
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
    // 页面离开后没人要这份清单了:重试链不能继续打被控端(那份读要扫会话表、
    // 还 stat 每条登记路径)。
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

  it('does not read the same computer again after switching back to it', async () => {
    // A→B→A:切回 A 时接上 A 那次在途读,别让被控端把整份登记目录再扫一遍。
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
    // 项目下的任务全归档 → 会话推导的清单是空的。登记行到达前不能定初始工作区,
    // 否则用户被推进目录浏览器,登记行到了也不会再选。
    let resolveCatalog!: (rows: unknown) => void;
    const invoke = vi.fn(() => new Promise((resolve) => { resolveCatalog = resolve; }));
    const selectWorkingDir = vi.fn();
    const patchDraft = vi.fn();
    const setBrowseOpen = vi.fn();
    const loadBrowsePath = vi.fn(async () => {});
    function Harness() {
      const catalog = useRegisteredProjects('a', invoke, true, 0);
      const recentWorkspaces = buildNewSessionProjectOptions({
        sessions: [], deviceId: 'a', registered: catalog.rows,
      });
      useNewSessionInitialWorkspace({
        userTouchedWorkspaceRef: { current: false },
        workingDirPreferenceOverridesRef: { current: {} },
        workspaceKindPreferenceOverridesRef: { current: {} },
        newSessionDefaults: null,
        browseOpen: false,
        originProfile: 'app',
        patchDraft,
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

    // 登记行还没到:既不选目录,也不把用户推进目录浏览器。
    expect(selectWorkingDir).not.toHaveBeenCalled();
    expect(setBrowseOpen).not.toHaveBeenCalled();

    await act(async () => {
      resolveCatalog([{ path: '/projects/archived', lastUsedAt: '2026-09-01T00:00:00Z' }]);
    });

    expect(selectWorkingDir).toHaveBeenCalledWith('/projects/archived');
    expect(setBrowseOpen).not.toHaveBeenCalled();
  });

  it('stops waiting for a catalog that never arrives (#13362)', async () => {
    // 被控端接了请求却一直不回:这次读要等十几秒(默认 15s 超时 × 3 次重试)。
    // 初始工作区不能一直空等,到点按老路径回落:打开目录浏览器。
    vi.useFakeTimers();
    try {
      const invoke = vi.fn(() => new Promise<unknown>(() => {}));
      const selectWorkingDir = vi.fn();
      const patchDraft = vi.fn();
      const setBrowseOpen = vi.fn();
      const loadBrowsePath = vi.fn(async () => {});
      const initialWorkspaceKeyRef = { current: null as string | null };
      function Harness() {
        const catalog = useRegisteredProjects('a', invoke, true, 0);
        const recentWorkspaces = buildNewSessionProjectOptions({
          sessions: [], deviceId: 'a', registered: catalog.rows,
        });
        useNewSessionInitialWorkspace({
          userTouchedWorkspaceRef: { current: false },
          workingDirPreferenceOverridesRef: { current: {} },
          workspaceKindPreferenceOverridesRef: { current: {} },
          newSessionDefaults: null,
          browseOpen: false,
          originProfile: 'app',
          patchDraft,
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

      // 登记行还没到:先不选目录,也不把用户推进目录浏览器。
      expect(selectWorkingDir).not.toHaveBeenCalled();
      expect(setBrowseOpen).not.toHaveBeenCalled();

      await act(async () => { await vi.advanceTimersByTimeAsync(INITIAL_WORKSPACE_WAIT_MS); });

      // 空等有上限:到点按老路径回落。
      expect(setBrowseOpen).toHaveBeenCalledWith(true);
      expect(selectWorkingDir).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('re-reads the catalog after a project is created on the computer', async () => {
    // 电脑上新建项目后,那个目录进了被控端的登记目录(建项目时 upsertRecentWorkdir)。
    // 手机这份缓存不会自己变:不重读的话新建的项目在清单里看不到,重开页面才出现。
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
    // 用户正在选设备(面板开着),登记行还没到:3s 到点也不能把面板换成目录浏览器
    // (原生选择页里 browseOpen 优先,会把用户正在用的那一页顶掉)。
    vi.useFakeTimers();
    try {
      const invoke = vi.fn(() => new Promise<unknown>(() => {}));
      const selectWorkingDir = vi.fn();
      const patchDraft = vi.fn();
      const setBrowseOpen = vi.fn();
      const loadBrowsePath = vi.fn(async () => {});
      let explicitSelectionOpen = true;
      function Harness() {
        const catalog = useRegisteredProjects('a', invoke, true, 0);
        useNewSessionInitialWorkspace({
          userTouchedWorkspaceRef: { current: false },
          workingDirPreferenceOverridesRef: { current: {} },
          workspaceKindPreferenceOverridesRef: { current: {} },
          newSessionDefaults: null,
          browseOpen: false,
          originProfile: 'app',
          patchDraft,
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

      // 用户选完了:这时才轮到兜底(清单还是空的 → 到点打开目录浏览器)。
      explicitSelectionOpen = false;
      await act(async () => { root!.render(createElement(Harness)); });
      await act(async () => { await vi.advanceTimersByTimeAsync(INITIAL_WORKSPACE_WAIT_MS); });
      expect(setBrowseOpen).toHaveBeenCalledWith(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits for the running catalog read before refreshing', async () => {
    // 建项目时重读:如果这次读还在路上(被控端在扫会话表、还 stat 每条登记路径),
    // 就别再发一份——两条同时打被控端,那些活儿要跑两遍。
    let resolveCatalog!: (rows: unknown) => void;
    const invoke = vi.fn(() => new Promise<unknown>((resolve) => { resolveCatalog = resolve; }));
    const page = await mountRegisteredProjects(invoke);

    expect(invoke).toHaveBeenCalledTimes(1);

    // 读还在路上就要刷新:先记下,等这次读完再补一次。
    await page.refresh();
    expect(invoke).toHaveBeenCalledTimes(1);

    await act(async () => { resolveCatalog([{ path: '/projects/archived', lastUsedAt: '2026-09-01T00:00:00Z' }]); });

    expect(invoke).toHaveBeenCalledTimes(2);
    expect(page.rows).toEqual([{ path: '/projects/archived', lastUsedAt: '2026-09-01T00:00:00Z' }]);
  });

  it('does not fall back into the browser after the user leaves project mode', async () => {
    // 等待期间切到对话模式:那次兜底已经没有意义,不能在几百毫秒后把用户推进
    // 目录浏览器。
    vi.useFakeTimers();
    try {
      const invoke = vi.fn(() => new Promise<unknown>(() => {}));
      const selectWorkingDir = vi.fn();
      const patchDraft = vi.fn();
      const setBrowseOpen = vi.fn();
      const loadBrowsePath = vi.fn(async () => {});
      let kind: NewSessionWorkspaceKind = 'project';
      function Harness() {
        const catalog = useRegisteredProjects('a', invoke, true, 0);
        useNewSessionInitialWorkspace({
          userTouchedWorkspaceRef: { current: false },
          workingDirPreferenceOverridesRef: { current: {} },
          workspaceKindPreferenceOverridesRef: { current: {} },
          newSessionDefaults: null,
          browseOpen: false,
          originProfile: 'app',
          patchDraft,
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
});

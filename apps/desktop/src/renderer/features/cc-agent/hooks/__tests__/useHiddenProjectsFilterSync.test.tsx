// @vitest-environment jsdom

import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useTaskListMode } from '@/hooks/useTaskListMode';
import { sidebarModeKey } from '@/hooks/sidebarModeKey';
import { PROJECTS_KEY, useSidebarFilter } from '../useSidebarFilter';
import { useHiddenProjects } from '../useHiddenProjects';
import { useNewMakerWorkspaceVisibility } from '../useNewMakerWorkspaceVisibility';
import { getDraft, patchDraft, setNewMakerDraftOwner } from '@/state/newMakerDraft';
import { getLastCreatedTaskWorkspace, rememberCreatedTaskWorkspace, resolveDeviceSwitchWorkspace } from '@/state/lastCreatedTaskWorkspace';
import { getDraft as getComposerDraft, saveDraft as saveComposerDraft } from '@/lib/composerDraftStore';
import { NEW_MAKER_DRAFT_KEY } from '../../newMakerDraftKeys';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { sidebarOwnerStorageKey } from '@/lib/sidebarOwnerStorage';
import { restoreSelectedHiddenProject } from '../../lib/sidebarProjectRestore';
import type { DataOwnerPushStamp } from '../../../../../shared/dataOwnerPush';

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ dataOwnerGeneration: getDataOwnerGeneration().generation }),
}));

type HiddenProjectsListener = (projectKeys: string[], ownerStamp: DataOwnerPushStamp) => void;

const PROJECT_A = 'local:/workspace/a';
const PROJECT_B = 'local:/workspace/b';
const OWNER_STAMP: DataOwnerPushStamp = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
const OWNER_PROJECTS_KEY = sidebarOwnerStorageKey(PROJECTS_KEY, 'owner-a');

let hiddenProjectsListeners: HiddenProjectsListener[] = [];
let initialHiddenProjectKeys: string[] = [];
let hiddenProjectKeysBeforeListenerRegistration: string[] | null = null;
let setProjectHidden: ReturnType<typeof vi.fn>;

function useSyncedSidebarFilter() {
  const { hiddenProjectKeys, initialSnapshot } = useHiddenProjects();
  return useSidebarFilter(hiddenProjectKeys, initialSnapshot);
}

beforeEach(() => {
  hiddenProjectsListeners = [];
  initialHiddenProjectKeys = [];
  hiddenProjectKeysBeforeListenerRegistration = null;
  setProjectHidden = vi.fn().mockResolvedValue(true);
  window.localStorage.clear();
  setDataOwnerGeneration('owner-a', 1);
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    platform: 'linux',
    sidebarSettings: {
      claimLegacyRendererOwner: () => ({
        ...OWNER_STAMP,
        claimed: true,
        canInitialize: true,
        pinnedLegacyConsumed: false,
      }),
      loadSnapshot: () => ({
        ...OWNER_STAMP,
        pinnedOrderIsAuthoritative: false,
        pinnedOrder: [],
        hiddenProjectKeys: initialHiddenProjectKeys,
        hiddenMainViewGhostIds: [],
      }),
      onHiddenProjectKeysChanged: (listener: HiddenProjectsListener) => {
        if (hiddenProjectKeysBeforeListenerRegistration !== null) {
          initialHiddenProjectKeys = hiddenProjectKeysBeforeListenerRegistration;
        }
        hiddenProjectsListeners.push(listener);
        return () => {
          hiddenProjectsListeners = hiddenProjectsListeners.filter((entry) => entry !== listener);
        };
      },
      setProjectHidden,
      onPinnedOrderChanged: () => () => {},
      mutatePinnedOrder: vi.fn().mockResolvedValue([]),
    },
  };
});

describe('hidden-project filter synchronization', () => {
  it('resumes remote selection after Web storage becomes available', async () => {
    const settings = window.electronAPI.sidebarSettings;
    const claim = settings.claimLegacyRendererOwner;
    Object.assign(settings, { claimLegacyRendererOwner: () => ({ claimed: false }) });
    const view = renderHook(() => useSyncedSidebarFilter());
    act(() => view.result.current.toggleProject(PROJECT_A));
    expect(view.result.current.projects).toEqual([PROJECT_A]);
    const undo = view.result.current.captureProjectFilter(PROJECT_A);
    act(() => hiddenProjectsListeners[0]?.([PROJECT_A], OWNER_STAMP));
    act(() => hiddenProjectsListeners[0]?.([], OWNER_STAMP));
    Object.assign(settings, { claimLegacyRendererOwner: claim });
    await act(async () => { await Promise.resolve(); });
    const other = renderHook(() => useSyncedSidebarFilter());
    act(() => other.result.current.toggleProject(PROJECT_B));
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: OWNER_PROJECTS_KEY })); });
    expect(view.result.current.projects).toEqual([PROJECT_B]);
    await act(async () => { await undo?.(); });
    expect(view.result.current.projects).toEqual([PROJECT_B]);
  });

  it.each(['tasks', 'inbox'] as const)('keeps %s selection and undo in memory when Web denies storage', async (mode) => {
    Object.assign(window.electronAPI.sidebarSettings, { claimLegacyRendererOwner: () => ({ claimed: false }) });
    const list = renderHook(useTaskListMode);
    act(() => list.result.current.setMode(mode));
    const view = renderHook(() => useSyncedSidebarFilter());
    act(() => {
      view.result.current.toggleProject(PROJECT_A);
      view.result.current.toggleProject(PROJECT_B);
    });
    expect(view.result.current.projects).toEqual([PROJECT_A, PROJECT_B]);
    act(() => view.result.current.toggleProject(PROJECT_B));
    expect(view.result.current.projects).toEqual([PROJECT_A]);
    const hide = () => {
      const undo = view.result.current.captureProjectFilter(PROJECT_A);
      act(() => hiddenProjectsListeners[0]?.([PROJECT_A], OWNER_STAMP));
      expect(view.result.current.projects).toBe('all');
      act(() => hiddenProjectsListeners[0]?.([], OWNER_STAMP));
      return undo;
    };
    const restore = hide();
    await act(async () => { await restore?.(); });
    expect(view.result.current.projects).toEqual([PROJECT_A]);
    const stale = hide();
    act(() => view.result.current.setProjectsAll());
    await act(async () => { await stale?.(); });
    expect(view.result.current.projects).toBe('all');
    expect(localStorage.getItem(sidebarOwnerStorageKey(sidebarModeKey(PROJECTS_KEY, mode), 'owner-a'))).toBeNull();
    act(() => list.result.current.setMode('tasks'));
  });

  it('drops only the removed local workspace on first render, reopen and device fallback', () => {
    Object.assign(window.electronAPI, { platform: 'win32' });
    const path = 'C:\\Work\\Game';
    initialHiddenProjectKeys = ['local:c:/work/GAME/'];
    setNewMakerDraftOwner('owner-a');
    patchDraft({ workingDir: path, extraDirs: ['C:/extra'] });
    rememberCreatedTaskWorkspace('owner-a', { workingDir: path, deviceId: null, deviceName: null, remoteHostId: null });
    localStorage.removeItem('cindy:lastDeviceTaskWorkspace:v1:owner-a');
    const text = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Unsent message' }] }] };
    const bot = { type: 'mentionChip', attrs: { kind: 'bot', path: 'buddy' } };
    const survivingContent = [...text.content[0].content, bot];
    saveComposerDraft(NEW_MAKER_DRAFT_KEY, {
      text: { ...text, content: [{ type: 'paragraph', content: [
        ...survivingContent, { type: 'mentionChip', attrs: { kind: 'file', path: 'src/index.ts' } },
      ] }] }, attachments: [],
    });

    for (let open = 0; open < 2; open++) {
      const view = renderHook(() => useNewMakerWorkspaceVisibility(NEW_MAKER_DRAFT_KEY));
      const { savedDraft, visibleWorkingDir } = view.result.current;
      expect(savedDraft).toMatchObject({ workingDir: null, explicitNoProject: true, extraDirs: [] });
      expect(getDraft().workingDir).toBeNull();
      expect(getComposerDraft(NEW_MAKER_DRAFT_KEY)?.text?.content?.[0]?.content).toEqual(survivingContent);
      const last = getLastCreatedTaskWorkspace('owner-a')!;
      expect(visibleWorkingDir(last.workingDir, last.deviceId, last.remoteHostId)).toBeNull();
      const local = resolveDeviceSwitchWorkspace('owner-a', null);
      expect(visibleWorkingDir(local.workingDir, null, local.remoteHostId)).toBeNull();
      expect(visibleWorkingDir(path, 'studio')).toBe(path);
      expect(visibleWorkingDir(path, null, 'ssh')).toBe(path);
      expect(visibleWorkingDir('C:/Work/Other', null)).toBe('C:/Work/Other');
      view.unmount();
    }
  });

  it('reacts to removal and explicit restoration only within the active owner', () => {
    setNewMakerDraftOwner('owner-a');
    patchDraft({ workingDir: '/workspace/a' });
    const view = renderHook(() => useNewMakerWorkspaceVisibility(NEW_MAKER_DRAFT_KEY));
    const publish = (keys: string[], stamp = OWNER_STAMP) => act(() => {
      for (const listener of hiddenProjectsListeners) listener(keys, stamp);
    });
    publish([PROJECT_A], { dataOwnerId: 'owner-b', ownerGeneration: 2 });
    expect(getDraft().workingDir).toBe('/workspace/a');
    publish([PROJECT_A]);
    expect(view.result.current.savedDraft.workingDir).toBeNull();
    publish([]);
    act(() => patchDraft({ workingDir: '/workspace/a' }));
    expect(view.result.current.savedDraft.workingDir).toBe('/workspace/a');
    view.unmount();
  });

  it('prunes the hidden project in every mounted renderer without toggling it back', () => {
    window.localStorage.setItem(PROJECTS_KEY, JSON.stringify([PROJECT_A, PROJECT_B]));
    const firstWindow = renderHook(() => useSyncedSidebarFilter());
    const secondWindow = renderHook(() => useSyncedSidebarFilter());

    expect(hiddenProjectsListeners).toHaveLength(2);
    act(() => {
      for (const listener of hiddenProjectsListeners) listener([PROJECT_A], OWNER_STAMP);
    });

    expect(firstWindow.result.current.projects).toEqual([PROJECT_B]);
    expect(secondWindow.result.current.projects).toEqual([PROJECT_B]);
    expect(JSON.parse(window.localStorage.getItem(OWNER_PROJECTS_KEY) ?? 'null')).toEqual([
      PROJECT_B,
    ]);

    act(() => {
      for (const listener of hiddenProjectsListeners) listener([PROJECT_A], OWNER_STAMP);
    });
    expect(firstWindow.result.current.projects).toEqual([PROJECT_B]);
    expect(secondWindow.result.current.projects).toEqual([PROJECT_B]);
  });

  it.each([
    { before: [PROJECT_A, PROJECT_B], after: [PROJECT_B, PROJECT_A] },
    { before: [PROJECT_A], after: [PROJECT_A] },
    { before: [PROJECT_B], after: [PROJECT_B] },
  ])('restores only prior membership on undo from $before', ({ before, after }) => {
    window.localStorage.setItem(OWNER_PROJECTS_KEY, JSON.stringify(before));
    const view = renderHook(() => useSyncedSidebarFilter());
    const undo = view.result.current.captureProjectFilter(PROJECT_A);
    act(() => hiddenProjectsListeners[0]?.([PROJECT_A], OWNER_STAMP));
    act(() => hiddenProjectsListeners[0]?.([], OWNER_STAMP));
    act(() => { undo?.(); });
    expect(view.result.current.projects).toEqual(after);
    expect(JSON.parse(window.localStorage.getItem(OWNER_PROJECTS_KEY) ?? 'null')).toEqual(after);
  });

  it.each(['all', 'local:/workspace/c'])('preserves a newer project filter from another window: %s', (selection) => {
    window.localStorage.setItem(OWNER_PROJECTS_KEY, JSON.stringify([PROJECT_A, PROJECT_B]));
    const view = renderHook(useSyncedSidebarFilter);
    const undo = view.result.current.captureProjectFilter(PROJECT_A);
    act(() => hiddenProjectsListeners[0]?.([PROJECT_A], OWNER_STAMP));
    const next = selection === 'all' ? selection : [selection];
    window.localStorage.setItem(OWNER_PROJECTS_KEY, JSON.stringify(next));
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: OWNER_PROJECTS_KEY })); });
    act(() => hiddenProjectsListeners[0]?.([], OWNER_STAMP));
    act(() => { undo?.(); });
    expect(view.result.current.projects).toEqual(next);
    expect(window.localStorage.getItem(OWNER_PROJECTS_KEY)).toBe(JSON.stringify(next));
  });

  it.each([
    { tasks: 'all', editInbox: false },
    { tasks: [PROJECT_A, PROJECT_B], editInbox: false },
    { tasks: [PROJECT_A, PROJECT_B], editInbox: true },
  ])('restores each mode independently from $tasks with inbox edit $editInbox', ({ tasks, editInbox }) => {
    const inboxKey = sidebarOwnerStorageKey(sidebarModeKey(PROJECTS_KEY, 'inbox'), 'owner-a');
    const other = 'local:/workspace/c';
    window.localStorage.setItem(OWNER_PROJECTS_KEY, JSON.stringify(tasks));
    window.localStorage.setItem(inboxKey, JSON.stringify([PROJECT_A, other]));
    const mode = renderHook(useTaskListMode);
    act(() => mode.result.current.setMode('tasks'));
    const view = renderHook(useSyncedSidebarFilter);
    const undo = view.result.current.captureProjectFilter(PROJECT_A);
    act(() => hiddenProjectsListeners[0]?.([PROJECT_A], OWNER_STAMP));
    act(() => mode.result.current.setMode('inbox'));
    expect(view.result.current.projects).toEqual([other]);
    if (editInbox) act(() => view.result.current.setProjectsAll());
    act(() => hiddenProjectsListeners[0]?.([], OWNER_STAMP));
    act(() => { undo?.(); });
    const inbox = view.result.current.projects;
    act(() => mode.result.current.setMode('tasks'));
    expect(inbox).toEqual(editInbox ? 'all' : [other, PROJECT_A]);
    expect(window.localStorage.getItem(inboxKey)).toBe(JSON.stringify(inbox));
    expect(view.result.current.projects).toEqual(tasks === 'all' ? 'all' : [PROJECT_B, PROJECT_A]);
  });

  it('restores Tasks after hiding from unfiltered Inbox and receiving the same pruned filter', () => {
    window.localStorage.setItem(OWNER_PROJECTS_KEY, JSON.stringify([PROJECT_A, PROJECT_B]));
    const mode = renderHook(useTaskListMode);
    act(() => mode.result.current.setMode('inbox'));
    const view = renderHook(useSyncedSidebarFilter);
    const undo = view.result.current.captureProjectFilter(PROJECT_A);
    act(() => hiddenProjectsListeners[0]?.([PROJECT_A], OWNER_STAMP));
    act(() => mode.result.current.setMode('tasks'));
    expect(view.result.current.projects).toEqual([PROJECT_B]);
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: OWNER_PROJECTS_KEY })); });
    act(() => hiddenProjectsListeners[0]?.([], OWNER_STAMP));
    act(() => { undo?.(); });
    expect(view.result.current.projects).toEqual([PROJECT_B, PROJECT_A]);
    expect(view.result.current.inbox.projects).toBe('all');
  });

  it.each(['tasks', 'inbox'] as const)('syncs %s undo across sidebar remounts without a storage event', async (mode) => {
    const key = sidebarOwnerStorageKey(sidebarModeKey(PROJECTS_KEY, mode), 'owner-a');
    localStorage.setItem(key, JSON.stringify([PROJECT_A, PROJECT_B]));
    const list = renderHook(useTaskListMode);
    act(() => list.result.current.setMode(mode));
    const hide = () => {
      const view = renderHook(useSyncedSidebarFilter);
      const restore = view.result.current.captureProjectFilter(PROJECT_A);
      act(() => hiddenProjectsListeners[0]?.([PROJECT_A], OWNER_STAMP));
      expect(view.result.current.projects).toEqual([PROJECT_B]);
      view.unmount();
      return restore;
    };
    const collapsed = hide();
    await act(async () => { await collapsed?.(); });
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([PROJECT_B, PROJECT_A]);
    const reopened = hide();
    initialHiddenProjectKeys = [PROJECT_A];
    const current = renderHook(useSyncedSidebarFilter);
    act(() => hiddenProjectsListeners[0]?.([], OWNER_STAMP));
    await act(async () => { await reopened?.(); });
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([PROJECT_B, PROJECT_A]);
    expect(current.result.current.projects).toEqual([PROJECT_B, PROJECT_A]);
    current.unmount();
    initialHiddenProjectKeys = [];
    const stale = hide();
    const edited = renderHook(useSyncedSidebarFilter);
    act(() => edited.result.current.setProjectsAll());
    await act(async () => { await stale?.(); });
    expect(edited.result.current.projects).toBe('all');
    expect(JSON.parse(localStorage.getItem(key)!)).toBe('all');
    act(() => list.result.current.setMode('tasks'));
  });

  function twoWindows(initial: string[] | 'all' = [PROJECT_A, PROJECT_B], mode: 'tasks' | 'inbox' = 'tasks') {
    const key = sidebarOwnerStorageKey(sidebarModeKey(PROJECTS_KEY, mode), 'owner-a');
    window.localStorage.setItem(key, JSON.stringify(initial));
    const list = renderHook(useTaskListMode);
    act(() => list.result.current.setMode(mode));
    const one = renderHook(useSyncedSidebarFilter);
    const two = renderHook(useSyncedSidebarFilter);
    const publish = (keys: string[]) => act(() => {
      for (const listener of hiddenProjectsListeners) listener(keys, OWNER_STAMP);
    });
    const sync = () => act(() => { window.dispatchEvent(new StorageEvent('storage', { key })); });
    const a = one.result.current.captureProjectFilter(PROJECT_A);
    publish([PROJECT_A]);
    const b = two.result.current.captureProjectFilter(PROJECT_B);
    publish([PROJECT_A, PROJECT_B]);
    const stored = () => JSON.parse(window.localStorage.getItem(key) ?? 'null');
    return { one, two, list, a, b, publish, sync, stored };
  }

  it.each([
    { mode: 'tasks', reverse: false, delayed: false },
    { mode: 'tasks', reverse: true, delayed: true },
    { mode: 'inbox', reverse: true, delayed: false },
    { mode: 'inbox', reverse: false, delayed: true },
  ] as const)('merges independent undos across windows: %o', ({ mode, reverse, delayed }) => {
    const { one, two, list, a, b, publish, sync, stored } = twoWindows([PROJECT_A, PROJECT_B], mode);
    const first = reverse ? b : a;
    const last = reverse ? a : b;
    const expected = reverse ? [PROJECT_B, PROJECT_A] : [PROJECT_A, PROJECT_B];
    publish([expected[1]]);
    act(() => { first?.(); });
    if (!delayed) { sync(); sync(); }
    publish([]);
    act(() => { last?.(); });
    sync();
    sync();
    const selections = [one.result.current.projects, two.result.current.projects];
    act(() => list.result.current.setMode('tasks'));
    expect(stored()).toEqual(expected);
    expect(selections).toEqual([expected, expected]);
  });

  it.each(['setProjectsAll', 'resetContentFilters'] as const)('honors a remote %s even at the automatic all fallback', (reset) => {
    const { one, a, b, publish, sync, stored } = twoWindows();
    act(() => one.result.current[reset]());
    publish([]);
    act(() => { a?.(); b?.(); });
    sync();
    expect(stored()).toBe('all');
  });

  it('leaves a remote explicit selection intact before the storage event arrives', () => {
    const { one, b, publish, sync, stored } = twoWindows();
    const other = 'local:/workspace/c';
    act(() => one.result.current.toggleProject(other));
    publish([]);
    act(() => { b?.(); });
    sync();
    expect(stored()).toEqual([other]);
  });

  it('does not apply a stale undo after the owner generation changes', () => {
    const { a, publish, stored } = twoWindows([PROJECT_A]);
    publish([]);
    act(() => setDataOwnerGeneration('owner-a', 2));
    act(() => { a?.(); });
    expect(stored()).toBe('all');
  });

  it('does not narrow an unfiltered window when undoing', () => {
    const { a, b, stored } = twoWindows('all');
    expect(a).toBeUndefined();
    expect(b).toBeUndefined();
    expect(stored()).toBe('all');
  });

  it('serializes simultaneous restores against the latest selection and ignores duplicate delivery', async () => {
    const { a, b, publish, stored, sync, one, two } = twoWindows();
    publish([]);
    let queue = Promise.resolve();
    const request = vi.fn((_key: string, run: () => void) => {
      queue = queue.then(run);
      return queue;
    });
    vi.stubGlobal('navigator', { locks: { request } });
    try {
      await act(async () => { await Promise.all([a?.(), b?.(), a?.()]); });
      expect(request).toHaveBeenCalledTimes(3);
      expect(new Set(request.mock.calls.map(([key]) => key)).size).toBe(1);
      sync();
      expect(stored()).toEqual([PROJECT_A, PROJECT_B]);
      expect(one.result.current.projects).toEqual(stored());
      expect(two.result.current.projects).toEqual(stored());
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('rechecks the owner after waiting for another window', async () => {
    const { a, publish, stored } = twoWindows([PROJECT_A]);
    publish([]);
    const request = vi.fn(async (_key: string, run: () => void) => {
      setDataOwnerGeneration('owner-b', 2);
      run();
    });
    vi.stubGlobal('navigator', { locks: { request } });
    try {
      await act(async () => { await a?.(); });
      expect(request).toHaveBeenCalledOnce();
      expect(stored()).toBe('all');
      expect(window.localStorage.getItem(sidebarOwnerStorageKey(PROJECTS_KEY, 'owner-b'))).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('preserves a manual re-selection of the same member that an earlier undo restored', () => {
    const { one, a, b, publish, stored } = twoWindows();
    publish([PROJECT_B]);
    act(() => { a?.(); });
    act(() => one.result.current.setProjectsAll());
    act(() => one.result.current.toggleProject(PROJECT_A));
    publish([]);
    act(() => { b?.(); });
    expect(stored()).toEqual([PROJECT_A]);
  });

  it('keeps a restored project when storage arrives before the visibility notification', () => {
    const { a, b, sync, stored } = twoWindows();
    act(() => hiddenProjectsListeners[0]?.([PROJECT_B], OWNER_STAMP));
    act(() => { a?.(); });
    sync();
    act(() => hiddenProjectsListeners[1]?.([], OWNER_STAMP));
    act(() => { b?.(); });
    expect(stored()).toEqual([PROJECT_A, PROJECT_B]);
  });

  function hideBothProjects() {
    window.localStorage.setItem(OWNER_PROJECTS_KEY, JSON.stringify([PROJECT_A, PROJECT_B]));
    const view = renderHook(() => useSyncedSidebarFilter());
    const hidden = new Set<string>();
    const publish = () => act(() => hiddenProjectsListeners[0]?.([...hidden], OWNER_STAMP));
    const hide = (key: string) => {
      const restore = view.result.current.captureProjectFilter(key);
      hidden.add(key);
      publish();
      return () => {
        hidden.delete(key);
        publish();
        act(() => { restore?.(); });
      };
    };
    const undoA = hide(PROJECT_A);
    const undoB = hide(PROJECT_B);
    expect(view.result.current.projects).toBe('all');
    return { view, undoA, undoB };
  }

  it.each([true, false])('preserves both selections across consecutive hides (undo A first: %s)', (aFirst) => {
    const { view, undoA, undoB } = hideBothProjects();
    const expected = aFirst ? [PROJECT_A, PROJECT_B] : [PROJECT_B, PROJECT_A];
    const [first, second] = aFirst ? [undoA, undoB] : [undoB, undoA];
    first();
    expect(view.result.current.projects).toEqual(expected.slice(0, 1));
    second();
    expect(view.result.current.projects).toEqual(expected);
    expect(JSON.parse(window.localStorage.getItem(OWNER_PROJECTS_KEY) ?? 'null')).toEqual(expected);
  });

  it('keeps an explicit selection made while both projects are hidden', () => {
    const { view, undoA, undoB } = hideBothProjects();
    const other = 'local:/workspace/c';
    act(() => view.result.current.toggleProject(other));
    undoA();
    undoB();
    expect(view.result.current.projects).toEqual([other]);
    expect(JSON.parse(window.localStorage.getItem(OWNER_PROJECTS_KEY) ?? 'null')).toEqual([other]);
  });

  it.each(['setProjectsAll', 'resetContentFilters'] as const)('respects %s between undos', (reset) => {
    const { view, undoA, undoB } = hideBothProjects();
    undoA();
    act(() => view.result.current[reset]());
    undoB();
    expect(view.result.current.projects).toBe('all');
    expect(JSON.parse(window.localStorage.getItem(OWNER_PROJECTS_KEY) ?? 'null')).toBe('all');
  });

  it('keeps project restore scoped to the renderer that requested it', () => {
    window.localStorage.setItem(PROJECTS_KEY, JSON.stringify([PROJECT_B]));
    const restoringWindow = renderHook(() => useSyncedSidebarFilter());
    const otherWindow = renderHook(() => useSyncedSidebarFilter());

    act(() => {
      restoringWindow.result.current.ensureProjectIncluded(PROJECT_A);
    });

    expect(restoringWindow.result.current.projects).toEqual([PROJECT_B, PROJECT_A]);
    expect(otherWindow.result.current.projects).toEqual([PROJECT_B]);
    expect(JSON.parse(window.localStorage.getItem(OWNER_PROJECTS_KEY) ?? 'null')).toEqual([
      PROJECT_B,
      PROJECT_A,
    ]);
  });

  it("falls back to 'all' when the only selected project becomes hidden", () => {
    window.localStorage.setItem(PROJECTS_KEY, JSON.stringify([PROJECT_A]));
    const view = renderHook(() => useSyncedSidebarFilter());

    act(() => {
      hiddenProjectsListeners[0]?.([PROJECT_A], OWNER_STAMP);
    });

    expect(view.result.current.projects).toBe('all');
    expect(JSON.parse(window.localStorage.getItem(OWNER_PROJECTS_KEY) ?? 'null')).toBe('all');
  });
  it('reconciles the synchronous hidden snapshot on a newly mounted window', () => {
    initialHiddenProjectKeys = [PROJECT_A];
    window.localStorage.setItem(PROJECTS_KEY, JSON.stringify([PROJECT_A]));

    const view = renderHook(() => useSyncedSidebarFilter());

    expect(view.result.current.projects).toBe('all');
    expect(JSON.parse(window.localStorage.getItem(OWNER_PROJECTS_KEY) ?? 'null')).toBe('all');
  });

  it('recovers a snapshot change that happened before listener registration', async () => {
    hiddenProjectKeysBeforeListenerRegistration = [PROJECT_A];

    const view = renderHook(() => useHiddenProjects());

    await waitFor(() => {
      expect([...view.result.current.hiddenProjectKeys]).toEqual([PROJECT_A]);
    });
    expect(hiddenProjectsListeners).toHaveLength(1);

    view.unmount();
    expect(hiddenProjectsListeners).toHaveLength(0);
  });

  it('drops a hidden-project broadcast from a stale owner generation', () => {
    const view = renderHook(() => useHiddenProjects());

    act(() => {
      hiddenProjectsListeners[0]?.([PROJECT_A], {
        dataOwnerId: 'owner-b',
        ownerGeneration: 2,
      });
    });

    expect([...view.result.current.hiddenProjectKeys]).toEqual([]);
  });

  it('keeps a mounted hidden-project hook bound to its initial owner', async () => {
    const view = renderHook(() => useHiddenProjects());

    act(() => {
      setDataOwnerGeneration('owner-b', 2);
      hiddenProjectsListeners[0]?.([PROJECT_A], {
        dataOwnerId: 'owner-b',
        ownerGeneration: 2,
      });
    });
    const originalLoad = window.electronAPI.sidebarSettings.loadSnapshot;
    window.electronAPI.sidebarSettings.loadSnapshot = () => ({
      ...originalLoad(), dataOwnerId: 'owner-b', ownerGeneration: 2,
      hiddenProjectKeys: [PROJECT_A],
    });
    view.rerender();
    expect([...view.result.current.hiddenProjectKeys]).toEqual([]);

    await act(async () => {
      await view.result.current.setProjectHidden(PROJECT_A, true);
    });
    expect(setProjectHidden).toHaveBeenCalledWith(PROJECT_A, true, OWNER_STAMP);
  });

  it('restores a selected folder after a same-account refresh without remounting', async () => {
    initialHiddenProjectKeys = [PROJECT_A];
    window.localStorage.setItem(OWNER_PROJECTS_KEY, JSON.stringify([PROJECT_B]));
    const view = renderHook(() => {
      const hidden = useHiddenProjects();
      const filter = useSidebarFilter(hidden.hiddenProjectKeys, hidden.initialSnapshot);
      return { ...hidden, filter };
    });
    const staleWrite = view.result.current.setProjectHidden;
    const refreshed = { ...OWNER_STAMP, ownerGeneration: 2 };
    const originalLoad = window.electronAPI.sidebarSettings.loadSnapshot;
    window.electronAPI.sidebarSettings.loadSnapshot = () => ({ ...originalLoad(), ...refreshed });
    setProjectHidden.mockImplementation(async (_key, _hidden, stamp) => {
      if (stamp.ownerGeneration !== refreshed.ownerGeneration) {
        throw new Error('[PRECONDITION_FAILED] active account changed during sidebar mutation');
      }
      for (const listener of hiddenProjectsListeners) listener([], refreshed);
      return true;
    });
    act(() => setDataOwnerGeneration('owner-a', 2));
    view.rerender();
    await expect(staleWrite(PROJECT_A, false)).rejects.toThrow('PRECONDITION_FAILED');

    await act(async () => {
      await restoreSelectedHiddenProject({
        projectKey: PROJECT_A,
        hiddenProjectKeys: view.result.current.hiddenProjectKeys,
        setProjectHidden: view.result.current.setProjectHidden,
        getCurrentProjectKeys: () => new Set([PROJECT_A, PROJECT_B]),
        ensureProjectIncluded: view.result.current.filter.ensureProjectIncluded,
        localPlatform: 'linux',
      });
    });
    expect(setProjectHidden).toHaveBeenCalledWith(PROJECT_A, false, refreshed);
    expect([...view.result.current.hiddenProjectKeys]).toEqual([]);
    expect(view.result.current.filter.projects).toEqual([PROJECT_B, PROJECT_A]);
    await act(async () => {
      await view.result.current.filter.promotePin(PROJECT_A);
    });
    expect(window.electronAPI.sidebarSettings.mutatePinnedOrder).toHaveBeenLastCalledWith(
      { kind: 'promote', entryId: PROJECT_A },
      refreshed,
    );
  });

  it.each(['rejected', 'resolved'] as const)(
    'reconciles refreshed pins when an old write is %s after the refresh',
    async (outcome) => {
      let resolveWrite!: (order: string[]) => void;
      let rejectWrite!: (error: Error) => void;
      const pending = new Promise<string[]>((resolve, reject) => {
        resolveWrite = resolve;
        rejectWrite = reject;
      });
      vi.mocked(window.electronAPI.sidebarSettings.mutatePinnedOrder).mockReturnValueOnce(pending);
      const view = renderHook(useSyncedSidebarFilter);
      let write!: Promise<void>;
      act(() => { write = view.result.current.promotePin('old-pin'); });
      await waitFor(() => expect(window.electronAPI.sidebarSettings.mutatePinnedOrder).toHaveBeenCalled());
      expect(view.result.current.manualPinnedOrder).toEqual(['old-pin']);

      const originalLoad = window.electronAPI.sidebarSettings.loadSnapshot;
      window.electronAPI.sidebarSettings.loadSnapshot = () => ({
        ...originalLoad(), ownerGeneration: 2,
        pinnedOrderIsAuthoritative: true, pinnedOrder: ['saved-pin'],
      });
      act(() => setDataOwnerGeneration('owner-a', 2));
      view.rerender();
      await act(async () => {
        if (outcome === 'rejected') {
          rejectWrite(new Error('PRECONDITION_FAILED'));
          await expect(write).rejects.toThrow('PRECONDITION_FAILED');
        } else {
          resolveWrite(['old-pin']);
          await write;
        }
      });
      expect(view.result.current.manualPinnedOrder).toEqual(['saved-pin']);
    },
  );

  it('does not overwrite a newer optimistic pin while the refreshed write is pending', async () => {
    let rejectOld!: (error: Error) => void;
    let resolveNew!: (order: string[]) => void;
    const oldPending = new Promise<string[]>((_resolve, reject) => { rejectOld = reject; });
    const newPending = new Promise<string[]>((resolve) => { resolveNew = resolve; });
    const mutate = vi.mocked(window.electronAPI.sidebarSettings.mutatePinnedOrder);
    mutate.mockReturnValueOnce(oldPending).mockReturnValueOnce(newPending);
    const view = renderHook(useSyncedSidebarFilter);
    let oldWrite!: Promise<void>;
    act(() => { oldWrite = view.result.current.promotePin('old-pin'); });
    await waitFor(() => expect(mutate).toHaveBeenCalledTimes(1));
    const originalLoad = window.electronAPI.sidebarSettings.loadSnapshot;
    window.electronAPI.sidebarSettings.loadSnapshot = () => ({
      ...originalLoad(), ownerGeneration: 2,
      pinnedOrderIsAuthoritative: true, pinnedOrder: ['saved-pin'],
    });
    act(() => setDataOwnerGeneration('owner-a', 2));
    view.rerender();
    let newWrite!: Promise<void>;
    act(() => { newWrite = view.result.current.promotePin('new-pin'); });
    await act(async () => {
      rejectOld(new Error('PRECONDITION_FAILED'));
      await expect(oldWrite).rejects.toThrow('PRECONDITION_FAILED');
    });
    expect(mutate).toHaveBeenCalledTimes(2);
    expect(view.result.current.manualPinnedOrder[0]).toBe('new-pin');
    await act(async () => {
      resolveNew(['new-pin', 'saved-pin']);
      await newWrite;
    });
    expect(view.result.current.manualPinnedOrder).toEqual(['new-pin', 'saved-pin']);
  });

  it('rehydrates current hidden projects after refresh and ignores late old-generation pushes', () => {
    const view = renderHook(() => useHiddenProjects());
    const refreshed = { ...OWNER_STAMP, ownerGeneration: 2 };
    const originalLoad = window.electronAPI.sidebarSettings.loadSnapshot;
    window.electronAPI.sidebarSettings.loadSnapshot = () => ({
      ...originalLoad(), ...refreshed, hiddenProjectKeys: [PROJECT_B],
    });
    act(() => setDataOwnerGeneration('owner-a', 2));
    view.rerender();
    expect([...view.result.current.hiddenProjectKeys]).toEqual([PROJECT_B]);
    act(() => {
      for (const listener of hiddenProjectsListeners) listener([PROJECT_A], OWNER_STAMP);
    });
    expect([...view.result.current.hiddenProjectKeys]).toEqual([PROJECT_B]);
    act(() => {
      for (const listener of hiddenProjectsListeners) listener([PROJECT_A], refreshed);
    });
    expect([...view.result.current.hiddenProjectKeys]).toEqual([PROJECT_A]);
    expect(hiddenProjectsListeners).toHaveLength(1);
    view.unmount();
    expect(hiddenProjectsListeners).toHaveLength(0);
  });

  it('fails closed when the synchronous snapshot belongs to another owner', () => {
    window.electronAPI.sidebarSettings.loadSnapshot = () => ({
      dataOwnerId: 'owner-b',
      ownerGeneration: 2,
      pinnedOrderIsAuthoritative: true,
      pinnedOrder: ['owner-b-session'],
      hiddenProjectKeys: [PROJECT_A],
      hiddenMainViewGhostIds: [],
    });

    const view = renderHook(() => useHiddenProjects());

    expect([...view.result.current.hiddenProjectKeys]).toEqual([]);
    expect(view.result.current.initialSnapshot).toEqual({
      ...OWNER_STAMP,
      pinnedOrderIsAuthoritative: false,
      pinnedOrder: [],
      hiddenProjectKeys: [],
      hiddenMainViewGhostIds: [],
    });
  });
});

describe('sidebar content filter reset', () => {
  it('preserves archived status and display preferences while clearing project, Pi and activity filters', () => {
    const view = renderHook(() => useSyncedSidebarFilter());
    act(() => {
      view.result.current.setStatus('archived');
      view.result.current.toggleProject(PROJECT_A);
      view.result.current.setVendor(['pi']);
      view.result.current.setLastActivity('7d');
      view.result.current.setSortBy('priority');
      view.result.current.setGroupBy('flat');
    });
    act(() => view.result.current.resetContentFilters());
    expect(view.result.current).toMatchObject({
      status: 'archived',
      projects: 'all',
      vendor: 'all',
      lastActivity: 'all',
      sortBy: 'priority',
      groupBy: 'flat',
      isSessionContentFiltered: true,
    });
    view.unmount();
    const restored = renderHook(() => useSyncedSidebarFilter());
    expect(restored.result.current).toMatchObject({
      status: 'archived',
      projects: 'all',
      vendor: 'all',
      lastActivity: 'all',
      sortBy: 'priority',
      groupBy: 'flat',
    });
    restored.unmount();
  });
});

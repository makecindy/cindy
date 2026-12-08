import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  resolveInitialNewSessionWorkspaceKind,
  type NewSessionDeviceOption,
  type NewSessionDraft,
  type NewSessionStoredPreferences,
  type NewSessionWorkspaceKind,
  type RegisteredProjectRow,
  type buildRecentWorkspaceOptions,
} from "./newSession";
import {
  readNewSessionPreferences,
  saveNewSessionPreferences,
} from "./newSessionPreferenceStore";
import type { DeviceLinkInvokeOptions } from "../device-link/DeviceLinkContext";
import { withTransientRemoteRetry } from "../device-link/remoteRetry";
import { unresponsiveDevicesStore } from "../device-link/unresponsiveDevicesStore";
import { isHostProjectOrderChannelMissing } from "@cindy/maker-shared/project-order-sync";
import { isWorktreeChannelNotAllowedError } from "./newSessionWorktree";
import { isRemoteRecentWorkdirRow, type RemoteRecentWorkdirRow } from "./remoteRecentWorkdirs";
import { workspacePathsEqual } from "./workspaceSelection";
import { readNewSessionDefaults } from "./newSessionDefaultsStore";
import {
  DEFAULT_NEW_SESSION_DEFAULTS,
  resolveNewSessionDefaultWorkspace,
  type NewSessionDefaultProfileKey,
  type NewSessionDefaults,
} from "./newSessionDefaults";
import type { drainStashedNewSessionDraft as drainStashedDraft } from "./newSessionCreation";
import type { restoreNewSessionDraft } from "./newSessionForm";

type RestoredDraftArgs =
  Parameters<typeof restoreNewSessionDraft> extends [unknown, ...infer Rest]
    ? Rest
    : never;

export function useNewSessionStashedDraft(input: {
  sessionId?: string;
  deviceId: string;
  drainStashedNewSessionDraft: typeof drainStashedDraft;
  restoreCreationDraft: (...args: RestoredDraftArgs) => void;
  setAttachmentError: (notice: string) => void;
  onRestoreCollab: (
    stash: NonNullable<ReturnType<typeof drainStashedDraft>>,
  ) => void;
  userTouchedDeviceRef: RefObject<boolean>;
  setSelectedDeviceId: (id: string) => void;
  setSelectedDeviceName: (name: string) => void;
}): void {
  const {
    sessionId,
    deviceId,
    drainStashedNewSessionDraft,
    restoreCreationDraft,
    setAttachmentError,
    onRestoreCollab,
    userTouchedDeviceRef,
    setSelectedDeviceId,
    setSelectedDeviceName,
  } = input;
  useEffect(() => {
    const stashed = drainStashedNewSessionDraft(sessionId, deviceId);
    if (!stashed) return;
    restoreCreationDraft(
      stashed.draft,
      [...stashed.attachments],
      undefined,
      stashed.deviceId || undefined,
    );
    if (stashed.notice) setAttachmentError(stashed.notice);
    if (stashed.collabDraft && stashed.deviceId) onRestoreCollab(stashed);
    if (stashed.deviceId) {
      userTouchedDeviceRef.current = true;
      setSelectedDeviceId(stashed.deviceId);
      setSelectedDeviceName(stashed.deviceName || stashed.deviceId);
    }
  }, [sessionId, deviceId, restoreCreationDraft]);
}

type Setter<T> = Dispatch<SetStateAction<T>>;
interface WorkspaceIdentity {
  selectedDeviceId: string;
  initialWorkingDir: string | null;
  draft: NewSessionDraft;
  userTouchedWorkspaceRef: RefObject<boolean>;
  userTouchedDeviceRef: RefObject<boolean>;
  initialWorkspaceKeyRef: RefObject<string | null>;
  workingDirPreferenceOverridesRef: RefObject<Record<string, string>>;
  workspaceKindPreferenceOverridesRef?: RefObject<
    Record<string, NewSessionWorkspaceKind>
  >;
  newSessionPreferences: NewSessionStoredPreferences | null;
  newSessionPreferencesLoaded: boolean;
  newSessionDefaults: NewSessionDefaults | null;
  preferredDefaultDevice: NewSessionDeviceOption | null;
  setNewSessionPreferences: Setter<NewSessionStoredPreferences | null>;
  setNewSessionDefaults: Setter<NewSessionDefaults | null>;
  setBrowseOpen: Setter<boolean>;
  loadBrowsePath: (path: string) => Promise<void>;
}

export interface NewSessionWorkspacePreferencesInput extends Pick<
  WorkspaceIdentity,
  | "selectedDeviceId"
  | "initialWorkingDir"
  | "newSessionPreferences"
  | "newSessionPreferencesLoaded"
  | "newSessionDefaults"
  | "workingDirPreferenceOverridesRef"
  | "workspaceKindPreferenceOverridesRef"
  | "userTouchedWorkspaceRef"
  | "userTouchedDeviceRef"
  | "preferredDefaultDevice"
  | "setNewSessionPreferences"
  | "setNewSessionDefaults"
> {
  setNewSessionPreferencesLoaded: Setter<boolean>;
  deferDefaultDevice?: boolean;
  setDraft: Setter<NewSessionDraft>;
  routeDeviceId: string;
  routeDeviceName: string;
  routeDeviceExplicit: boolean;
  deviceOptions: NewSessionDeviceOption[];
  appliedDefaultDeviceKeyRef: RefObject<string | null>;
  setSelectedDeviceId: Setter<string>;
  setSelectedDeviceName: Setter<string>;
  setDevicePickerOpen: Setter<boolean>;
  defaultsEditedRef?: RefObject<boolean>;
  originProfile?: NewSessionDefaultProfileKey;
}

export function useNewSessionWorkspacePreferences(
  input: NewSessionWorkspacePreferencesInput,
): void {
  const {
    selectedDeviceId,
    newSessionPreferences,
    setNewSessionPreferences,
    newSessionPreferencesLoaded,
    deferDefaultDevice,
    setNewSessionPreferencesLoaded,
    workingDirPreferenceOverridesRef,
    workspaceKindPreferenceOverridesRef,
    initialWorkingDir,
    newSessionDefaults,
    setNewSessionDefaults,
    setDraft,
    userTouchedWorkspaceRef,
    userTouchedDeviceRef,
    routeDeviceId,
    routeDeviceName,
    routeDeviceExplicit,
    deviceOptions,
    appliedDefaultDeviceKeyRef,
    preferredDefaultDevice,
    setSelectedDeviceId,
    setSelectedDeviceName,
    setDevicePickerOpen,
    originProfile,
  } = input;
  const appliedInitialWorkspaceKindRef = useRef(false);
  useEffect(() => {
    let cancelled = false;
    setNewSessionPreferencesLoaded(false);
    void Promise.all([readNewSessionPreferences(), readNewSessionDefaults()])
      .then(([preferences, defaults]) => {
        if (cancelled) return;
        setNewSessionPreferences({
          ...preferences,
          workingDirByDevice: {
            ...preferences.workingDirByDevice,
            ...workingDirPreferenceOverridesRef.current,
          },
          workspaceKindByDevice: {
            ...preferences.workspaceKindByDevice,
            ...(workspaceKindPreferenceOverridesRef?.current ?? {}),
          },
        });
        if (!input.defaultsEditedRef?.current) setNewSessionDefaults(defaults);
      })
      .finally(() => {
        if (!cancelled) setNewSessionPreferencesLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);
  const appliedDeviceDefaultsRef = useRef<string | null>(null);
  useEffect(() => {
    if (!newSessionPreferencesLoaded || deferDefaultDevice) return;
    if (userTouchedDeviceRef.current) return;
    const defaultsKey = JSON.stringify(newSessionDefaults ?? DEFAULT_NEW_SESSION_DEFAULTS);
    const previousDefaults = appliedDeviceDefaultsRef.current;
    if (
      previousDefaults !== null
      && previousDefaults !== defaultsKey
      && userTouchedWorkspaceRef.current
    ) {
      appliedDeviceDefaultsRef.current = defaultsKey;
      return;
    }
    appliedDeviceDefaultsRef.current = defaultsKey;
    const key = [
      routeDeviceId,
      routeDeviceName,
      initialWorkingDir ?? "",
      routeDeviceExplicit ? "explicit" : "default",
      newSessionPreferences?.device?.deviceId ?? "",
      deviceOptions.map((option) => option.deviceId).join(","),
    ].join("|");
    if (appliedDefaultDeviceKeyRef.current === key) return;
    appliedDefaultDeviceKeyRef.current = key;
    setSelectedDeviceId(preferredDefaultDevice?.deviceId ?? "");
    setSelectedDeviceName(
      preferredDefaultDevice?.name ?? preferredDefaultDevice?.deviceId ?? "",
    );
    setDevicePickerOpen(false);
  }, [
    deferDefaultDevice,
    deviceOptions,
    initialWorkingDir,
    newSessionPreferences?.device?.deviceId,
    newSessionDefaults,
    newSessionPreferencesLoaded,
    preferredDefaultDevice?.deviceId,
    preferredDefaultDevice?.name,
    routeDeviceExplicit,
    routeDeviceId,
    routeDeviceName,
  ]);
  useEffect(() => {
    if (!newSessionPreferencesLoaded || appliedInitialWorkspaceKindRef.current) {
      return;
    }
    const targetDeviceId = userTouchedDeviceRef.current
      ? selectedDeviceId
      : (preferredDefaultDevice?.deviceId ?? "");
    if (!userTouchedDeviceRef.current && selectedDeviceId !== targetDeviceId) {
      return;
    }
    const profileWorkspaceKind = newSessionDefaults?.[originProfile ?? 'app']?.workspace.kind;
    const effectiveDefaultKind = profileWorkspaceKind === 'follow-app'
      ? newSessionDefaults?.app.workspace.kind
      : profileWorkspaceKind;
    if (effectiveDefaultKind === 'dialogue' || effectiveDefaultKind === 'project') return;
    appliedInitialWorkspaceKindRef.current = true;
    if (initialWorkingDir || userTouchedWorkspaceRef.current) return;
    const workspaceKind = resolveInitialNewSessionWorkspaceKind({
      deviceId: targetDeviceId,
      preferences: newSessionPreferences,
      workspaceKindOverrides: workspaceKindPreferenceOverridesRef?.current,
    });
    if (!workspaceKind) return;
    setDraft((current) =>
      userTouchedWorkspaceRef.current
        ? current
        : { ...current, workspaceKind },
    );
  }, [
    initialWorkingDir,
    newSessionPreferences,
    newSessionPreferencesLoaded,
    preferredDefaultDevice?.deviceId,
    selectedDeviceId,
    newSessionDefaults,
    originProfile,
  ]);
}

export interface NewSessionWorkspaceActionsInput extends Pick<
  WorkspaceIdentity,
  | "draft"
  | "selectedDeviceId"
  | "initialWorkingDir"
  | "setBrowseOpen"
  | "workingDirPreferenceOverridesRef"
  | "workspaceKindPreferenceOverridesRef"
  | "setNewSessionPreferences"
  | "userTouchedWorkspaceRef"
  | "initialWorkspaceKeyRef"
  | "loadBrowsePath"
> {
  patchDraft: (patch: Partial<NewSessionDraft>) => void;
  setBrowseError: Setter<string | null>;
  setShowHiddenDirectories: Setter<boolean>;
  setWorkspacePickerOpen: Setter<boolean>;
}

export function useNewSessionWorkspaceActions(
  input: NewSessionWorkspaceActionsInput,
) {
  const {
    draft,
    selectedDeviceId,
    initialWorkingDir,
    patchDraft,
    setBrowseOpen,
    setBrowseError,
    setShowHiddenDirectories,
    workingDirPreferenceOverridesRef,
    workspaceKindPreferenceOverridesRef,
    setNewSessionPreferences,
    userTouchedWorkspaceRef,
    setWorkspacePickerOpen,
    initialWorkspaceKeyRef,
    loadBrowsePath,
  } = input;
  const selectWorkingDir = useCallback(
    (workingDir: string) => {
      patchDraft({ workingDir });
      setBrowseOpen(false);
      setBrowseError(null);
      setShowHiddenDirectories(false);
    },
    [patchDraft],
  );
  const rememberWorkingDirForDevice = useCallback(
    (workingDir: string) => {
      if (!selectedDeviceId || !workingDir.trim()) return undefined;
      workingDirPreferenceOverridesRef.current[selectedDeviceId] = workingDir;
      if (workspaceKindPreferenceOverridesRef) {
        workspaceKindPreferenceOverridesRef.current[selectedDeviceId] =
          "project";
      }
      setNewSessionPreferences((prev) =>
        prev
          ? {
              ...prev,
              workingDirByDevice: {
                ...prev.workingDirByDevice,
                [selectedDeviceId]: workingDir,
              },
              workspaceKindByDevice: {
                ...prev.workspaceKindByDevice,
                [selectedDeviceId]: "project",
              },
            }
          : prev,
      );
      return { deviceId: selectedDeviceId, workingDir };
    },
    [selectedDeviceId],
  );
  const chooseWorkingDir = useCallback(
    (workingDir: string) => {
      const remembered = rememberWorkingDirForDevice(workingDir);
      if (remembered)
        void saveNewSessionPreferences({ workingDirForDevice: remembered });
      selectWorkingDir(workingDir);
    },
    [rememberWorkingDirForDevice, selectWorkingDir],
  );
  const selectDialogueWorkspace = useCallback(() => {
    userTouchedWorkspaceRef.current = true;
    if (selectedDeviceId) {
      if (workspaceKindPreferenceOverridesRef) {
        workspaceKindPreferenceOverridesRef.current[selectedDeviceId] =
          "dialogue";
      }
      setNewSessionPreferences((prev) =>
        prev
          ? {
              ...prev,
              workspaceKindByDevice: {
                ...prev.workspaceKindByDevice,
                [selectedDeviceId]: "dialogue",
              },
            }
          : prev,
      );
    }
    void saveNewSessionPreferences({
      workspaceKind: "dialogue",
      ...(selectedDeviceId
        ? {
            workspaceKindForDevice: {
              deviceId: selectedDeviceId,
              workspaceKind: "dialogue",
            },
          }
        : {}),
    });
    patchDraft({ workspaceKind: "dialogue", workingDir: "" });
    setWorkspacePickerOpen(false);
    setBrowseOpen(false);
    setShowHiddenDirectories(false);
  }, [patchDraft, selectedDeviceId]);
  const selectRecentProject = useCallback(
    (workingDir: string) => {
      userTouchedWorkspaceRef.current = true;
      const remembered = rememberWorkingDirForDevice(workingDir);
      void saveNewSessionPreferences({
        workspaceKind: "project",
        ...(remembered ? { workingDirForDevice: remembered } : {}),
      });
      patchDraft({ workspaceKind: "project", workingDir });
      setWorkspacePickerOpen(false);
      setBrowseOpen(false);
      setShowHiddenDirectories(false);
    },
    [patchDraft, rememberWorkingDirForDevice],
  );
  const openProjectBrowse = useCallback(() => {
    userTouchedWorkspaceRef.current = true;
    void saveNewSessionPreferences({ workspaceKind: "project" });
    patchDraft({ workspaceKind: "project" });
    setWorkspacePickerOpen(false);
    setBrowseOpen(true);
    initialWorkspaceKeyRef.current = `${selectedDeviceId}:${initialWorkingDir ?? ""}`;
    void loadBrowsePath(draft.workingDir.trim() || "~");
  }, [
    draft.workingDir,
    loadBrowsePath,
    patchDraft,
    selectedDeviceId,
    initialWorkingDir,
  ]);
  return {
    selectWorkingDir,
    rememberWorkingDirForDevice,
    chooseWorkingDir,
    selectDialogueWorkspace,
    selectRecentProject,
    openProjectBrowse,
  };
}

export interface NewSessionInitialWorkspaceInput extends Pick<
  WorkspaceIdentity,
  | "selectedDeviceId"
  | "draft"
  | "newSessionPreferencesLoaded"
  | "userTouchedWorkspaceRef"
  | "userTouchedDeviceRef"
  | "preferredDefaultDevice"
  | "initialWorkingDir"
  | "initialWorkspaceKeyRef"
  | "newSessionPreferences"
  | "newSessionDefaults"
  | "workingDirPreferenceOverridesRef"
  | "workspaceKindPreferenceOverridesRef"
  | "setBrowseOpen"
  | "loadBrowsePath"
> {
  browseOpen: boolean;
  recentWorkspaces: ReturnType<typeof buildRecentWorkspaceOptions>;
  registeredProjectsSettled: boolean;
  explicitSelectionOpen?: boolean;
  selectWorkingDir: (path: string) => void;
  originProfile: NewSessionDefaultProfileKey;
  patchDraft: (patch: Partial<NewSessionDraft>) => void;
}

const REGISTERED_PROJECTS_CHANNEL = "local-db:recent-workdirs:list";

const NO_REGISTERED_PROJECTS: RegisteredProjectRow[] = [];
const NO_HOST_RECENT_WORKDIRS: RemoteRecentWorkdirRow[] = [];

const REGISTERED_PROJECTS_MAX_ATTEMPTS = 3;

export const INITIAL_WORKSPACE_WAIT_MS = 3000;

interface RegisteredProjectsRead {
  promise: Promise<unknown>;
  done: boolean;
  failed: boolean;
  epoch: number;
  cancelled: boolean;
  dirty?: boolean;
}

export type RegisteredProjectsInvoke = (
  deviceId: string,
  channel: string,
  args?: unknown[],
  opts?: DeviceLinkInvokeOptions,
) => Promise<unknown>;

export interface RegisteredProjectsCatalog {
  rows: RegisteredProjectRow[];
  allRows: RemoteRecentWorkdirRow[];
  authoritative: boolean;
  settled: boolean;
  refresh: () => void;
  removeLocalRow: (path: string) => void;
}

function parseStrictHostRecentWorkdirs(value: unknown): { ok: true; rows: RemoteRecentWorkdirRow[] } | { ok: false } {
  if (!Array.isArray(value) || !value.every(isRemoteRecentWorkdirRow)) {
    return { ok: false };
  }
  return { ok: true, rows: value };
}

function parseRegisteredProjects(value: unknown): RegisteredProjectRow[] {
  if (!Array.isArray(value)) return [];
  const rows: RegisteredProjectRow[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const { path, lastUsedAt, exists } = item as { path?: unknown; lastUsedAt?: unknown; exists?: unknown };
    if (typeof path !== "string" || !path.trim()) continue;
    if (typeof lastUsedAt !== "string") continue;
    if (exists === false) continue;
    rows.push({ path, lastUsedAt });
  }
  return rows;
}

export function useRegisteredProjects(
  deviceId: string | undefined,
  invoke: RegisteredProjectsInvoke,
  availability?: boolean | null,
  connectionEpoch?: number,
): RegisteredProjectsCatalog {
  const [state, setState] = useState<{
    deviceId: string;
    rows: RegisteredProjectRow[];
    allRows: RemoteRecentWorkdirRow[];
    authoritative: boolean;
    settled: boolean;
  } | null>(null);
  const unresponsiveDevices = useSyncExternalStore(
    unresponsiveDevicesStore.subscribe,
    unresponsiveDevicesStore.getSnapshot,
  );
  const breakerOpen = deviceId ? unresponsiveDevices.has(deviceId) : false;
  const readsRef = useRef(new Map<string, RegisteredProjectsRead>());
  const [refreshToken, setRefreshToken] = useState(0);
  const refresh = useCallback(() => {
    if (!deviceId) return;
    const current = readsRef.current.get(deviceId);
    if (current && !current.done) {
      current.dirty = true;
      return;
    }
    readsRef.current.delete(deviceId);
    setRefreshToken((token) => token + 1);
  }, [deviceId]);
  const removeLocalRow = useCallback((path: string) => {
    if (!deviceId) return;
    setState((previous) => (
      previous?.deviceId === deviceId
        ? {
            ...previous,
            rows: previous.rows.filter((row) => !workspacePathsEqual(row.path, path)),
            allRows: previous.allRows.filter((row) => !workspacePathsEqual(row.path, path)),
          }
        : previous
    ));
  }, [deviceId]);
  const unmountedRef = useRef(false);
  useEffect(() => {
    unmountedRef.current = false;
    return () => { unmountedRef.current = true; };
  }, []);
  useEffect(() => {
    if (!deviceId) return;
    if (availability === false) {
      const stale = readsRef.current.get(deviceId);
      if (stale) {
        stale.cancelled = true;
        readsRef.current.delete(deviceId);
      }
      setState((previous) => previous?.deviceId === deviceId
        ? { ...previous, settled: true }
        : { deviceId, rows: [], allRows: [], authoritative: false, settled: true });
      return;
    }
    let disposed = false;
    const cached = readsRef.current.get(deviceId);
    const reusable = cached
      && !cached.failed
      && (!cached.done || cached.epoch === (connectionEpoch ?? 0))
      ? cached
      : null;
    let read = reusable;
    if (!read) {
      setState((previous) => (
        previous?.deviceId === deviceId && previous.settled
          ? { ...previous, settled: false }
          : previous
      ));
      const created: RegisteredProjectsRead = {
        promise: Promise.resolve(),
        done: false,
        failed: false,
        epoch: connectionEpoch ?? 0,
        cancelled: false,
      };
      created.promise = withTransientRemoteRetry(
        async () => {
          if (unmountedRef.current || created.cancelled) throw new Error("registered projects read abandoned");
          return invoke(deviceId, REGISTERED_PROJECTS_CHANNEL, []);
        },
        { maxAttempts: REGISTERED_PROJECTS_MAX_ATTEMPTS },
      );
      created.promise.then(
        () => { created.done = true; },
        () => { created.done = true; created.failed = true; },
      );
      readsRef.current.set(deviceId, created);
      read = created;
    }
    const followUpIfDirty = () => {
      if (disposed) return;
      const current = readsRef.current.get(deviceId);
      if (!current?.dirty) return;
      current.dirty = false;
      readsRef.current.delete(deviceId);
      setRefreshToken((token) => token + 1);
    };
    read.promise.then(
      (result) => {
        if (!disposed) {
          const strict = parseStrictHostRecentWorkdirs(result);
          setState(
            strict.ok
              ? {
                  deviceId,
                  rows: parseRegisteredProjects(strict.rows),
                  allRows: strict.rows,
                  authoritative: true,
                  settled: true,
                }
              : {
                  deviceId,
                  rows: parseRegisteredProjects(result),
                  allRows: [],
                  authoritative: false,
                  settled: true,
                },
          );
        }
        followUpIfDirty();
      },
      (error) => {
        if (disposed) return;
        if (isHostProjectOrderChannelMissing(error) || isWorktreeChannelNotAllowedError(error)) {
          setState({ deviceId, rows: [], allRows: [], authoritative: false, settled: true });
          followUpIfDirty();
          return;
        }
        setState((previous) => previous?.deviceId === deviceId
          ? { ...previous, settled: true }
          : { deviceId, rows: [], allRows: [], authoritative: false, settled: true });
        followUpIfDirty();
      },
    );
    return () => {
      disposed = true;
    };
  }, [deviceId, invoke, availability, connectionEpoch, breakerOpen, refreshToken]);
  if (!state || state.deviceId !== deviceId) {
    return {
      rows: NO_REGISTERED_PROJECTS,
      allRows: NO_HOST_RECENT_WORKDIRS,
      authoritative: false,
      settled: !deviceId || availability === false,
      refresh,
      removeLocalRow,
    };
  }
  return {
    rows: state.rows,
    allRows: state.allRows,
    authoritative: state.authoritative,
    settled: state.settled,
    refresh,
    removeLocalRow,
  };
}

export function useNewSessionInitialWorkspace(
  input: NewSessionInitialWorkspaceInput,
): void {
  const {
    selectedDeviceId,
    draft,
    newSessionPreferencesLoaded,
    userTouchedDeviceRef,
    preferredDefaultDevice,
    initialWorkingDir,
    initialWorkspaceKeyRef,
    recentWorkspaces,
    registeredProjectsSettled,
    explicitSelectionOpen = false,
    newSessionPreferences,
    newSessionDefaults,
    workingDirPreferenceOverridesRef,
    workspaceKindPreferenceOverridesRef,
    originProfile,
    patchDraft,
    selectWorkingDir,
    browseOpen,
    setBrowseOpen,
    loadBrowsePath,
  } = input;
  const waitTimerRef = useRef<{
    key: string;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);
  const clearWaitTimer = useCallback(() => {
    const pending = waitTimerRef.current;
    if (!pending) return;
    clearTimeout(pending.timer);
    waitTimerRef.current = null;
  }, []);
  useEffect(() => () => {
    clearWaitTimer();
  }, [clearWaitTimer]);
  const workspaceTriggerRef = useRef<{ deviceId: string; defaultsKey: string } | null>(null);
  useEffect(() => {
    if (!selectedDeviceId || !newSessionPreferencesLoaded) {
      clearWaitTimer();
      return;
    }
    if (
      input.userTouchedWorkspaceRef.current
      && (browseOpen || draft.workspaceKind === 'dialogue' || draft.workingDir.trim())
    ) {
      clearWaitTimer();
      return;
    }
    if (
      !userTouchedDeviceRef.current &&
      selectedDeviceId !== preferredDefaultDevice?.deviceId
    ) {
      clearWaitTimer();
      return;
    }

    const defaults = newSessionDefaults ?? DEFAULT_NEW_SESSION_DEFAULTS;
    const defaultsKey = JSON.stringify(defaults);
    const previousTrigger = workspaceTriggerRef.current;
    const deviceChanged = !previousTrigger || previousTrigger.deviceId !== selectedDeviceId;
    const defaultsChanged = !previousTrigger || previousTrigger.defaultsKey !== defaultsKey;
    if (!deviceChanged && defaultsChanged && userTouchedDeviceRef.current) {
      workspaceTriggerRef.current = { deviceId: selectedDeviceId, defaultsKey };
      clearWaitTimer();
      return;
    }
    workspaceTriggerRef.current = { deviceId: selectedDeviceId, defaultsKey };
    const decision = resolveNewSessionDefaultWorkspace({
      defaults,
      profile: originProfile,
      deviceId: selectedDeviceId,
      initialWorkingDir,
      followLastKind: newSessionPreferences?.workspaceKind ?? null,
      rememberedKind: workspaceKindPreferenceOverridesRef?.current?.[selectedDeviceId]
        ?? newSessionPreferences?.workspaceKindByDevice?.[selectedDeviceId]
        ?? null,
      initialKind: draft.workspaceKind,
      rememberedWorkingDir: workingDirPreferenceOverridesRef?.current?.[selectedDeviceId]
        ?? newSessionPreferences?.workingDirByDevice?.[selectedDeviceId]
        ?? null,
      recentWorkspaces,
    });
    const key = [
      selectedDeviceId,
      initialWorkingDir ?? "",
      originProfile,
      defaultsKey,
      draft.workspaceKind,
    ].join("\u0000");
    if (initialWorkspaceKeyRef.current === key) {
      clearWaitTimer();
      return;
    }
    if (waitTimerRef.current?.key !== key) clearWaitTimer();

    if (!decision.needsBrowse) {
      clearWaitTimer();
      initialWorkspaceKeyRef.current = key;
      if (decision.kind === "project" && decision.workingDir) {
        if (draft.workspaceKind !== "project") patchDraft({ workspaceKind: "project" });
        if (draft.workingDir !== decision.workingDir) selectWorkingDir(decision.workingDir);
      } else if (
        draft.workspaceKind !== decision.kind ||
        draft.workingDir !== decision.workingDir
      ) {
        patchDraft({ workspaceKind: decision.kind, workingDir: decision.workingDir });
      }
      return;
    }

    if (explicitSelectionOpen) {
      clearWaitTimer();
      return;
    }

    if (!registeredProjectsSettled) {
      if (waitTimerRef.current?.key !== key) {
        const timer = setTimeout(() => {
          waitTimerRef.current = null;
          if (initialWorkspaceKeyRef.current === key) return;
          initialWorkspaceKeyRef.current = key;
          setBrowseOpen(true);
          void loadBrowsePath("~");
        }, INITIAL_WORKSPACE_WAIT_MS);
        waitTimerRef.current = { key, timer };
      }
      return;
    }
    clearWaitTimer();
    initialWorkspaceKeyRef.current = key;
    setBrowseOpen(true);
    void loadBrowsePath("~");
  }, [
    selectedDeviceId,
    draft.workspaceKind,
    draft.workingDir,
    browseOpen,
    initialWorkingDir,
    loadBrowsePath,
    recentWorkspaces,
    registeredProjectsSettled,
    explicitSelectionOpen,
    patchDraft,
    selectWorkingDir,
    setBrowseOpen,
    newSessionPreferencesLoaded,
    newSessionPreferences?.workingDirByDevice,
    newSessionPreferences?.workspaceKind,
    newSessionPreferences?.workspaceKindByDevice,
    newSessionDefaults,
    originProfile,
    preferredDefaultDevice?.deviceId,
    clearWaitTimer,
    input.userTouchedWorkspaceRef,
  ]);
}

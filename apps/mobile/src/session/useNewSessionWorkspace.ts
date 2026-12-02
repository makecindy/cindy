import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  pickInitialNewSessionWorkspace,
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
import { isHostProjectOrderChannelMissing } from "@cindy/maker-shared/project-order-sync";
import type { drainStashedNewSessionDraft as drainStashedDraft } from "./newSessionCreation";
import type { restoreNewSessionDraft } from "./newSessionForm";

type RestoredDraftArgs =
  Parameters<typeof restoreNewSessionDraft> extends [unknown, ...infer Rest]
    ? Rest
    : never;

/** Consume only the failed task addressed by this form, then protect it from late defaults. */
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
  preferredDefaultDevice: NewSessionDeviceOption | null;
  setNewSessionPreferences: Setter<NewSessionStoredPreferences | null>;
  setBrowseOpen: Setter<boolean>;
  loadBrowsePath: (path: string) => Promise<void>;
}

export interface NewSessionWorkspacePreferencesInput extends Pick<
  WorkspaceIdentity,
  | "selectedDeviceId"
  | "initialWorkingDir"
  | "newSessionPreferences"
  | "newSessionPreferencesLoaded"
  | "workingDirPreferenceOverridesRef"
  | "workspaceKindPreferenceOverridesRef"
  | "userTouchedWorkspaceRef"
  | "userTouchedDeviceRef"
  | "preferredDefaultDevice"
  | "setNewSessionPreferences"
> {
  setNewSessionPreferencesLoaded: Setter<boolean>;
  setDraft: Setter<NewSessionDraft>;
  routeDeviceId: string;
  routeDeviceName: string;
  routeDeviceExplicit: boolean;
  deviceOptions: NewSessionDeviceOption[];
  appliedDefaultDeviceKeyRef: RefObject<string | null>;
  setSelectedDeviceId: Setter<string>;
  setSelectedDeviceName: Setter<string>;
  setDevicePickerOpen: Setter<boolean>;
}

/** The initial async preference read never replaces a choice made in this form. */
export function useNewSessionWorkspacePreferences(
  input: NewSessionWorkspacePreferencesInput,
): void {
  const {
    selectedDeviceId,
    newSessionPreferences,
    setNewSessionPreferences,
    newSessionPreferencesLoaded,
    setNewSessionPreferencesLoaded,
    workingDirPreferenceOverridesRef,
    workspaceKindPreferenceOverridesRef,
    initialWorkingDir,
    userTouchedWorkspaceRef,
    setDraft,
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
  } = input;
  const appliedInitialWorkspaceKindRef = useRef(false);
  useEffect(() => {
    let cancelled = false;
    setNewSessionPreferencesLoaded(false);
    void readNewSessionPreferences()
      .then((preferences) => {
        if (cancelled) return;
        // A late initial read must not replace directories explicitly chosen while it was pending.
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
      })
      .finally(() => {
        if (!cancelled) setNewSessionPreferencesLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);
  useEffect(() => {
    if (!newSessionPreferencesLoaded) return;
    if (userTouchedDeviceRef.current) return;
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
    deviceOptions,
    initialWorkingDir,
    newSessionPreferences?.device?.deviceId,
    newSessionPreferencesLoaded,
    preferredDefaultDevice?.deviceId,
    preferredDefaultDevice?.name,
    routeDeviceExplicit,
    routeDeviceId,
    routeDeviceName,
  ]);
  // Apply the settled device's own remembered workspace mode once preferences load,
  // preserving explicit entry (initialWorkingDir) and restored/manual workspace choices.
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

/** All explicit workspace choices update the same per-device preference. */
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
      // 显式点选最近项目 = 该设备的目录记忆(#4103);设备未定时只记模式。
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
    // 用户显式选择浏览时,消费初始工作区决策,避免 auto-select effect 关掉浏览改选最近项目。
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
  | "userTouchedDeviceRef"
  | "preferredDefaultDevice"
  | "initialWorkingDir"
  | "initialWorkspaceKeyRef"
  | "newSessionPreferences"
  | "setBrowseOpen"
  | "loadBrowsePath"
> {
  recentWorkspaces: ReturnType<typeof buildRecentWorkspaceOptions>;
  /** 被控端登记项目目录这次读是否已落定;没落定时先别用清单定初始工作区。 */
  registeredProjectsSettled: boolean;
  selectWorkingDir: (path: string) => void;
}

/** 被控端「最近项目」登记表:与桌面 folder picker 同源,任务归档不会让它消失。 */
const REGISTERED_PROJECTS_CHANNEL = "local-db:recent-workdirs:list";

/** 读不到时的稳定空列表:避免每次渲染都换引用,拖动调用方的 memo。 */
const NO_REGISTERED_PROJECTS: RegisteredProjectRow[] = [];

/**
 * 登记项目只是展示数据:瞬时失败最多重试 3 次,其余交给恢复后的补读,
 * 免得一条列表读在坏链路上反复打满被控端。
 */
const REGISTERED_PROJECTS_MAX_ATTEMPTS = 3;

/** 设备链路读取(与 DeviceLinkContextValue.invoke 同签名)。 */
export type RegisteredProjectsInvoke = (
  deviceId: string,
  channel: string,
  args?: unknown[],
  opts?: DeviceLinkInvokeOptions,
) => Promise<unknown>;

/** 被控端登记的项目目录 + 这次读是否已经落定。 */
export interface RegisteredProjectsCatalog {
  /** 登记的项目目录(还没读到时是空的)。 */
  rows: RegisteredProjectRow[];
  /**
   * 这次读是否已经落定:读到结果、老被控端没这个 channel、或电脑已知不可达
   * (这次读不会发生)都算落定。落定前 rows 可能还是空的,别据此认定
   * 「这台电脑没有项目」。
   */
  settled: boolean;
}

function parseRegisteredProjects(value: unknown): RegisteredProjectRow[] {
  if (!Array.isArray(value)) return [];
  const rows: RegisteredProjectRow[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const { path, lastUsedAt } = item as { path?: unknown; lastUsedAt?: unknown };
    if (typeof path !== "string" || !path.trim()) continue;
    if (typeof lastUsedAt !== "string") continue;
    rows.push({ path, lastUsedAt });
  }
  return rows;
}

/**
 * 读取被控端登记的项目目录。
 *
 * 手机上归档任务会把任务从本地会话里移走,项目下的任务全部归档后,只从会话推导的
 * 项目清单就少了这个项目,新建页选不到它(#13362)。被控端登记的项目目录与任务归档
 * 无关,新建页用它补齐项目候选。
 *
 * 电脑不可达时读不到东西,这次读失败不写成「这个项目不存在」:可用性或链路代次变化
 * (电脑恢复)会补读一次,恢复后这个项目重新出现在清单里。老被控端没有这个 channel
 * 时保持空列表兜底,页面照旧只显示会话推导出的项目。
 */
export function useRegisteredProjects(
  deviceId: string | undefined,
  invoke: RegisteredProjectsInvoke,
  /** 该电脑当前是否可达(null = 还没定论);不可达时不读,等它恢复。 */
  availability?: boolean | null,
  /** 链路重连代次;重连后补读一次。 */
  connectionEpoch?: number,
): RegisteredProjectsCatalog {
  const [state, setState] = useState<{
    deviceId: string;
    rows: RegisteredProjectRow[];
    settled: boolean;
  } | null>(null);
  // 可用性由「还没定论」翻转成「可达」时 effect 会重跑,但已经发出去的那次读取消不了。
  // 同一台电脑的重跑接上在途读,不再向被控端发第二份(那份读要 stat 每条登记路径、
  // 还会扫会话行)。
  const inFlightRef = useRef<{ deviceId: string; promise: Promise<unknown> } | null>(
    null,
  );
  useEffect(() => {
    if (!deviceId) return;
    // 电脑不可达时这次读不会发生:标成已落定,别让调用方一直等(否则既不选目录
    // 也不开浏览器,页面什么都不发生)。
    if (availability === false) {
      setState((previous) => previous?.deviceId === deviceId
        ? { ...previous, settled: true }
        : { deviceId, rows: [], settled: true });
      return;
    }
    let disposed = false;
    const readRegisteredProjects = (): Promise<unknown> => {
      const existing = inFlightRef.current;
      if (existing?.deviceId === deviceId) return existing.promise;
      const entry: { deviceId: string; promise: Promise<unknown> } = {
        deviceId,
        promise: Promise.resolve(),
      };
      inFlightRef.current = entry;
      entry.promise = withTransientRemoteRetry(
        async () => {
          // 换电脑时旧电脑的读要停下,别再打这条读通道。
          if (inFlightRef.current !== entry) {
            throw new Error("registered projects read superseded");
          }
          return invoke(deviceId, REGISTERED_PROJECTS_CHANNEL, []);
        },
        { maxAttempts: REGISTERED_PROJECTS_MAX_ATTEMPTS },
      ).finally(() => {
        if (inFlightRef.current === entry) inFlightRef.current = null;
      });
      return entry.promise;
    };
    readRegisteredProjects().then(
      (result) => {
        if (!disposed) {
          setState({ deviceId, rows: parseRegisteredProjects(result), settled: true });
        }
      },
      (error) => {
        if (disposed) return;
        // 老被控端没有这个 channel:空列表兜底(会话推导出的项目仍在清单里)。
        // 其它失败是临时故障:保留上一次读到的行,等恢复后补读。
        if (isHostProjectOrderChannelMissing(error)) {
          setState({ deviceId, rows: [], settled: true });
          return;
        }
        setState((previous) => previous?.deviceId === deviceId
          ? { ...previous, settled: true }
          : { deviceId, rows: [], settled: true });
      },
    );
    return () => {
      disposed = true;
    };
  }, [deviceId, invoke, availability, connectionEpoch]);
  // 换电脑时旧电脑的行不能留在清单里;这台电脑还没读到时也别当成「没有项目」。
  if (!state || state.deviceId !== deviceId) {
    return {
      rows: NO_REGISTERED_PROJECTS,
      settled: !deviceId || availability === false,
    };
  }
  return { rows: state.rows, settled: state.settled };
}

/** Apply the initial directory only after the default computer has settled. */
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
    newSessionPreferences,
    selectWorkingDir,
    setBrowseOpen,
    loadBrowsePath,
  } = input;
  useEffect(() => {
    if (
      !selectedDeviceId ||
      draft.workspaceKind !== "project" ||
      draft.workingDir.trim()
    )
      return;
    // 恢复项目模式后，等默认设备同步完成再选目录，避免借用上一台电脑的路径。
    if (!newSessionPreferencesLoaded) return;
    if (
      !userTouchedDeviceRef.current &&
      selectedDeviceId !== preferredDefaultDevice?.deviceId
    )
      return;

    const key = `${selectedDeviceId}:${initialWorkingDir ?? ""}`;
    if (initialWorkspaceKeyRef.current === key) return;

    // 先用该设备记住的上次显式选择(#4103),没有再取最近项目首项。
    const rememberedWorkingDir =
      newSessionPreferences?.workingDirByDevice?.[selectedDeviceId] ?? null;
    // 选项目要看清单:等被控端登记目录这次读落定。项目下的任务全归档时,会话推导的
    // 清单是空的,此刻定案只会把用户推进目录浏览器,登记行到了也不会再选(#13362)。
    // 记住目录不依赖清单,不用等。
    if (!rememberedWorkingDir?.trim() && !registeredProjectsSettled) return;
    initialWorkspaceKeyRef.current = key;

    const initialWorkspace = pickInitialNewSessionWorkspace(
      draft.workingDir,
      recentWorkspaces,
      rememberedWorkingDir,
    );
    if (initialWorkspace) {
      selectWorkingDir(initialWorkspace);
      return;
    }

    setBrowseOpen(true);
    void loadBrowsePath("~");
  }, [
    selectedDeviceId,
    draft.workspaceKind,
    draft.workingDir,
    initialWorkingDir,
    loadBrowsePath,
    recentWorkspaces,
    registeredProjectsSettled,
    selectWorkingDir,
    newSessionPreferencesLoaded,
    newSessionPreferences?.workingDirByDevice,
    preferredDefaultDevice?.deviceId,
  ]);
}

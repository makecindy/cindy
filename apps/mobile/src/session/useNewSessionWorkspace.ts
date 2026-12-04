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
import { readNewSessionDefaults } from "./newSessionDefaultsStore";
import {
  DEFAULT_NEW_SESSION_DEFAULTS,
  resolveNewSessionDefaultWorkspace,
  type NewSessionDefaultProfileKey,
  type NewSessionDefaults,
} from "./newSessionDefaults";
import type { DeviceLinkInvokeOptions } from "../device-link/DeviceLinkContext";
import { withTransientRemoteRetry } from "../device-link/remoteRetry";
import { unresponsiveDevicesStore } from "../device-link/unresponsiveDevicesStore";
import { isHostProjectOrderChannelMissing } from "@cindy/maker-shared/project-order-sync";
import { isWorktreeChannelNotAllowedError } from "./newSessionWorktree";
import { isRemoteRecentWorkdirRow, type RemoteRecentWorkdirRow } from "./remoteRecentWorkdirs";
import { workspacePathsEqual } from "./workspaceSelection";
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
  /** 读取期间用户已保存过默认：不要用迟到的读取结果覆盖。 */
  defaultsEditedRef?: RefObject<boolean>;
  /** 档案若显式指定了工作区，由 useNewSessionInitialWorkspace 落定记忆模式不再插手。 */
  originProfile?: NewSessionDefaultProfileKey;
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
    deferDefaultDevice,
    setNewSessionPreferencesLoaded,
    workingDirPreferenceOverridesRef,
    workspaceKindPreferenceOverridesRef,
    initialWorkingDir,
    newSessionDefaults,
    setNewSessionDefaults,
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
    originProfile,
  } = input;
  const appliedInitialWorkspaceKindRef = useRef(false);
  useEffect(() => {
    let cancelled = false;
    setNewSessionPreferencesLoaded(false);
    // 默认设置与上次选择一起读完再落设备 / 工作区，避免先按旧记忆画一次再跳。
    void Promise.all([readNewSessionPreferences(), readNewSessionDefaults()])
      .then(([preferences, defaults]) => {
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
        if (!input.defaultsEditedRef?.current) setNewSessionDefaults(defaults);
        // 工作区模式统一由 useNewSessionInitialWorkspace 按默认设置 / 上次选择决定，
        // 这里不再先写一次，避免弹窗改默认后无法重新生效。
      })
      .finally(() => {
        if (!cancelled) setNewSessionPreferencesLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);
  // 设置弹窗保存后默认会变；用户已经手动动过电脑或工作区时，不把新默认套到
  // 当前这次新建上（Q10）。首次读取（previous 为 null）仍按默认落设备。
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
  /** 当前页来源：应用内 / 桌面小组件。决定读哪一份默认档案。 */
  originProfile: NewSessionDefaultProfileKey;
  patchDraft: (patch: Partial<NewSessionDraft>) => void;
  /** 调用方带副作用的落目录动作(关面板、清错误);不传就只改草稿。 */
  selectWorkingDir?: (path: string) => void;
  /** 被控端登记项目目录这次读是否已落定;没落定时先别用清单定初始工作区。 */
  registeredProjectsSettled: boolean;
  /**
   * 用户正在显式选设备/工作区/目录(或在建项目)。这时兜底先别动:
   * 到点把用户正在用的面板换成目录浏览器,是打断而不是帮忙。
   */
  explicitSelectionOpen?: boolean;
}

/** 被控端「最近项目」登记表:与桌面 folder picker 同源,任务归档不会让它消失。 */
const REGISTERED_PROJECTS_CHANNEL = "local-db:recent-workdirs:list";

/** 读不到时的稳定空列表:避免每次渲染都换引用,拖动调用方的 memo。 */
const NO_REGISTERED_PROJECTS: RegisteredProjectRow[] = [];
const NO_HOST_RECENT_WORKDIRS: RemoteRecentWorkdirRow[] = [];

/**
 * 登记项目只是展示数据:瞬时失败最多重试 3 次,其余交给恢复后的补读,
 * 免得一条列表读在坏链路上反复打满被控端。
 */
const REGISTERED_PROJECTS_MAX_ATTEMPTS = 3;

/**
 * 初始工作区最多空等这么久:清单空着时先等登记行,到点按老路径回落
 * (打开目录浏览器)。被控端接了请求却一直不回时,这次读要等十几秒
 * (默认 15s 超时 × 3 次重试),不能让它一直空等。
 */
export const INITIAL_WORKSPACE_WAIT_MS = 3000;

/** 一台电脑上那次登记目录读的状态(在途/已落定/失败)。 */
interface RegisteredProjectsRead {
  promise: Promise<unknown>;
  /** 这次读是否已经结束(成功或失败)。 */
  done: boolean;
  /** 这次读是否失败:失败后恢复补读要重新发一份。 */
  failed: boolean;
  /** 发这次读时的链路重连代次:重连过就补读一次拿新数据。 */
  epoch: number;
  /** 这次读已作废(电脑掉线):重试链在下一次退避前停下,结果也不再进缓存。 */
  cancelled: boolean;
  /** 这次读还在路上时有人要刷新:等它结束后再补发一次,别两条同时打被控端。 */
  dirty?: boolean;
}

/** 设备链路读取(与 DeviceLinkContextValue.invoke 同签名)。 */
export type RegisteredProjectsInvoke = (
  deviceId: string,
  channel: string,
  args?: unknown[],
  opts?: DeviceLinkInvokeOptions,
) => Promise<unknown>;

/** 被控端登记的项目目录 + 这次读是否已经落定。 */
export interface RegisteredProjectsCatalog {
  /** 登记的项目目录(仅保留存在的目录,还没读到时是空的)。 */
  rows: RegisteredProjectRow[];
  /** 完整合法的宿主登记目录(含 `exists: false`,供工作区选择器展示缺失清理入口与可移除标记)。 */
  allRows: RemoteRecentWorkdirRow[];
  /** 本次登记目录响应是否完整合法并已成功加载(用于避免移除后被会话历史复活)。 */
  authoritative: boolean;
  /**
   * 这次读是否已经落定:读到结果、老被控端没这个 channel、或电脑已知不可达
   * (这次读不会发生)都算落定。落定前 rows 可能还是空的,别据此认定
   * 「这台电脑没有项目」。
   */
  settled: boolean;
  /**
   * 作废这份缓存并重读一次:电脑上刚建了项目(登记目录变了),清单要跟上,
   * 否则新建的项目在清单里看不到,重开页面才会出现。
   */
  refresh: () => void;
  /** 在远端移除最近目录成功后同步本地状态,无需立刻重发全量目录探测。 */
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
    // 电脑上目录已经没了(登记目录只有显式移除才退出,删掉的目录还留着):
    // 选它就是给 Agent 一个不存在的 cwd,创建时必失败。桌面那边同样只留 exists !== false 的行。
    if (exists === false) continue;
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
    allRows: RemoteRecentWorkdirRow[];
    authoritative: boolean;
    settled: boolean;
  } | null>(null);
  // 熔断打开时 invoke 会本地直拒 DEVICE_UNRESPONSIVE(永久失败,不重试);熔断恢复
  // 后既没有 presence 变化也没有链路代次变化,不订阅这个信号就永远补不上这次读,
  // 熔断期间打开的新建页会一直是空的登记清单。
  const unresponsiveDevices = useSyncExternalStore(
    unresponsiveDevicesStore.subscribe,
    unresponsiveDevicesStore.getSnapshot,
  );
  const breakerOpen = deviceId ? unresponsiveDevices.has(deviceId) : false;
  // 同一台电脑的重跑接上在途读,不向被控端发第二份(那份读要 stat 每条登记路径、
  // 还会扫会话行)。按电脑记:切走再切回同一台电脑时复用原来那次。
  const readsRef = useRef(new Map<string, RegisteredProjectsRead>());
  // 手动刷新用:作废这台电脑的缓存读,重读一次(电脑上刚建了项目时用)。
  const [refreshToken, setRefreshToken] = useState(0);
  const refresh = useCallback(() => {
    if (!deviceId) return;
    const current = readsRef.current.get(deviceId);
    if (current && !current.done) {
      // 这次读还在路上(被控端在扫会话表、还 stat 每条登记路径):记一个「要重来」,
      // 等它结束后再补发一次。两条同时打被控端,那些活儿要跑两遍。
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
  // 页面真的卸载了才停读:依赖变化引起的重跑不算(重跑要接上在途读)。
  const unmountedRef = useRef(false);
  useEffect(() => {
    unmountedRef.current = false;
    return () => { unmountedRef.current = true; };
  }, []);
  useEffect(() => {
    if (!deviceId) return;
    // 电脑不可达时这次读不会发生:标成已落定,别让调用方一直等(否则既不选目录
    // 也不开浏览器,页面什么都不发生)。
    if (availability === false) {
      // 顺手作废这台电脑上次读到的结果:那是掉线前读的,恢复后清单可能已经变了
      // (掉线期间电脑上加了或改了项目目录)。链路代次是全局的,单机掉线重连不改它,
      // 不丢这份缓存的话恢复后会复用旧结果,清单一直停在掉线前。
      // 还在途的那次一起作废:它是唯一的合并把手,留着的话恢复后会另发一条读,
      // 两条链并行打被控端(那份读要扫会话表、还 stat 每条登记路径)。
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
    // 在途的读接着用(可用性刚定论、链路重连都不能再发一份);上次失败的补读一次;
    // 读到过的在链路没重连时直接复用,切回同一台电脑不重复读。
    const reusable = cached
      && !cached.failed
      && (!cached.done || cached.epoch === (connectionEpoch ?? 0))
      ? cached
      : null;
    let read = reusable;
    if (!read) {
      // 这次读刚发出去:还没落定,别让调用方把「这台电脑没有项目」当成结论。
      // 只在真的要翻回去时改状态,否则这次 setState 是空转。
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
          // 页面卸载后不再发新的 invoke:这条重试链到此为止(被控端那边这份读
          // 要扫会话表、还 stat 每条登记路径,没人要了就不该再打)。
          // 电脑掉线时那次读同样作废:恢复后会另发一条,不该两条链并行。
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
    // 这次读结束了:期间有人要刷新(电脑上刚建了项目),这时再补发一次,
    // 不与刚才那次并行(被控端那份读要扫会话表、还 stat 每条登记路径)。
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
                  // 响应结构异常时不能拿部分解析结果与旧的权威缓存混拼:
                  // 降级为非权威(清空 allRows / authoritative),避免旧权威列表
                  // 把有效项目藏掉或残留已被主机删掉的目录。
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
        // 老被控端没有这个 channel:清空权威缓存并空列表兜底(会话推导出的项目仍在清单里)。
        // 其它失败是临时故障:保留上一次读到的行,等恢复后补读。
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
  // 换电脑时旧电脑的行不能留在清单里;这台电脑还没读到时也别当成「没有项目」。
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

/**
 * 定下新建页的初始目录:有候选(记住的目录、会话推导或登记行里的项目)就直接用;
 * 只有清单空着时等登记行一小会儿,最多等 INITIAL_WORKSPACE_WAIT_MS,到点回落成
 * 打开目录浏览器——不能因为一次远端读一直空等。
 * 先按来源档案（应用内 / 桌面小组件）的默认工作区落定；档案是「跟随上次」时再走
 * 原来的记忆链。只在默认电脑已落定、用户没手动选过工作区时执行；默认或设备变化会
 * 重新应用。
 */
export function useNewSessionInitialWorkspace(
  input: NewSessionInitialWorkspaceInput,
): void {
  const {
    selectedDeviceId,
    draft,
    newSessionPreferencesLoaded,
    userTouchedDeviceRef,
    userTouchedWorkspaceRef,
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
  // 等登记行的上限计时器:同一个决定只起一次表,不因为 effect 重跑而顺延。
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
    // 页面离开了就别再兜底:这个决定已经没有意义了。
    clearWaitTimer();
  }, [clearWaitTimer]);
  // 设置弹窗保存后默认会变；换电脑仍要恢复那台电脑的记忆，但用户已经手动换过
  // 电脑时，不把新默认套用到当前这次新建上（Q10「未手动动过才立即生效」）。
  const workspaceTriggerRef = useRef<{ deviceId: string; defaultsKey: string } | null>(null);
  useEffect(() => {
    // 不需要/不能定初始工作区时(没有电脑、等默认设备同步),之前起的计时器也要撤掉,
    // 别让它在几百毫秒后把用户推进目录浏览器。
    if (!selectedDeviceId) {
      clearWaitTimer();
      return;
    }
    // 用户已手动选过本次工作区时不再覆盖默认；但换电脑会清空目录，这时仍要
    // 恢复那台电脑的记忆（原逻辑同样在空目录时继续）。手动选的「对话」跨换电脑
    // 保留，不被另一台电脑的模式默认顶掉。
    if (
      userTouchedWorkspaceRef.current
      && (browseOpen || draft.workspaceKind === 'dialogue' || draft.workingDir.trim())
    ) {
      clearWaitTimer();
      return;
    }
    // 等默认设备同步完成再选工作区，避免借用上一台电脑的路径。
    if (!newSessionPreferencesLoaded) {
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
      // 草稿当前的模式是兜底：没存过模式时，不把用户手上选好的模式改掉。
      initialKind: draft.workspaceKind,
      rememberedWorkingDir: workingDirPreferenceOverridesRef?.current?.[selectedDeviceId]
        ?? newSessionPreferences?.workingDirByDevice?.[selectedDeviceId]
        ?? null,
      recentWorkspaces,
    });
    // 键包含默认本身：弹窗改默认后能重新应用；最近项目后来重排不会反复改草稿。
    const key = [
      selectedDeviceId,
      initialWorkingDir ?? "",
      originProfile,
      JSON.stringify(defaults),
    ].join("\u0000");
    if (initialWorkspaceKeyRef.current === key) {
      clearWaitTimer();
      return;
    }
    // 换了决定(切电脑等)就别让上一台电脑的计时器到点改写这个决定。
    if (waitTimerRef.current?.key !== key) clearWaitTimer();

    // 有目录就直接落定(记住的目录、会话推导或登记行里的项目都算):不等清单落定,
    // 这跟本次改动之前的行为一致,不会因为一次远端读把新建页卡住。
    if (decision.kind === "project" && decision.workingDir) {
      clearWaitTimer();
      initialWorkspaceKeyRef.current = key;
      if (draft.workspaceKind !== "project" || draft.workingDir !== decision.workingDir) {
        patchDraft({ workspaceKind: "project", workingDir: decision.workingDir });
      }
      selectWorkingDir?.(decision.workingDir);
      if (browseOpen) setBrowseOpen(false);
      return;
    }

    // 默认 / 记忆是「对话」:直接落到对话,不进目录浏览器。
    if (decision.kind === "dialogue") {
      clearWaitTimer();
      initialWorkspaceKeyRef.current = key;
      if (draft.workspaceKind !== "dialogue" || draft.workingDir.trim()) {
        patchDraft({ workspaceKind: "dialogue", workingDir: "" });
      }
      if (browseOpen) setBrowseOpen(false);
      return;
    }

    // 草稿里已经有目录(恢复的任务草稿):不覆盖用户手上的目录,也不开浏览器。
    if (draft.workingDir.trim()) {
      clearWaitTimer();
      return;
    }

    // 用户正在显式选设备/工作区/目录(或在建项目):这次兜底先别动。
    // 到点把用户正在用的面板换成目录浏览器,是打断而不是帮忙;
    // 等他选完(这个标记变 false)再由下面的分支接手。
    if (explicitSelectionOpen) {
      clearWaitTimer();
      return;
    }

    // 清单空着:登记目录可能还在路上,等它一小会儿,但有上限——被控端不回时这次读
    // 要等十几秒,不能一直空等(否则既不选目录也不开浏览器,页面什么都不发生)。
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
    if (draft.workspaceKind !== "project") {
      patchDraft({ workspaceKind: "project", workingDir: "" });
    }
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
    selectWorkingDir,
    patchDraft,
    setBrowseOpen,
    newSessionPreferencesLoaded,
    newSessionPreferences?.workingDirByDevice,
    newSessionPreferences?.workspaceKind,
    newSessionPreferences?.workspaceKindByDevice,
    newSessionDefaults,
    originProfile,
    preferredDefaultDevice?.deviceId,
    userTouchedWorkspaceRef,
    clearWaitTimer,
  ]);
}

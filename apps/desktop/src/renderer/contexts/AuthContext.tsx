import { closeFirstRunGuide } from '@/features/first-run-guide/firstRunGuideStore';
import {
  clearSetupMigrationOfferBanner,
  closeSetupMigration,
  stopSetupMigrationWalkthrough,
} from '@/features/setup-migration/setupMigrationStore';
import { resetTaskTagCatalogCache } from '@/features/task-tags/taskTagEvents';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import { soleLoginMethod } from '@cindy/auth-client';

import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { clearWorkersCache } from '@/features/cc-agent/hooks/useWorkers';
import { setSelectedMachineOwner } from '@/features/device-link/selectedMachineStore';
import { setCurrentAuthDeviceId, useCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import { createLogger } from '@/lib/logger';
import { getLoginEmailCaptchaGate } from '@/lib/loginCaptchaGate';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import {
  createAuthService,
  type AuthService,
  type AuthState,
  type DesktopLoginAction,
  type DesktopLoginActionResult,
  type DesktopAccountSwitcherSnapshot,
  type User,
} from '@/lib/authService';
import type { HostStartFailureReason } from '../../shared/hostStartFailure';
import {
  cancelRemoteOptimisticSendsForDataOwnerBoundary,
  reconcileSessionsAfterDataOwnerRollback,
  setCurrentUserName,
} from '@/lib/makerChatStore';
import { isSecondaryWindow } from '@/lib/secondaryWindow';
import { setUserPromptOwner } from '@/lib/userPromptStore';
import { bootstrapMemorySettingsFromMain, setMemorySettingsOwner } from '@/lib/memorySettingsStore';
import {
  refreshChatEmbeddingFromMain,
  setChatEmbeddingSettingsOwner,
} from '@/lib/chatEmbeddingStore';
import { sessionsStore } from '@/lib/sessionsStore';
import { recentWorkdirsStore } from '@/lib/recentWorkdirsStore';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { setModelEnginePrefsOwner } from '@/state/modelEnginePrefs';
import { setModelFavoritesOwner } from '@/state/modelFavorites';
import { setRecentModelsOwner } from '@/state/recentModels';
import { setProviderModelMemoryOwner } from '@/state/providerModelMemory';
import { setModelDisplayNameCacheOwner } from '@/state/modelDisplayNameCache';
import { setAgentDeviceModelMemoryOwner } from '@/state/agentDeviceModelMemory';
import { setFavoriteAnchorMemoryOwner } from '@/state/favoriteAnchorMemory';
import { setWorkdirModelMemoryOwner } from '@/state/workdirModelMemory';
import { setNewMakerDraftOwner } from '@/state/newMakerDraft';
import { setModelVisibilityOwner } from '@/state/modelVisibilityPrefs';
import { setComposerDraftOwner } from '@/lib/composerDraftStore';
import { hydrateSessionAttentionForOwner } from '@/lib/sessionAttentionStore';
import { setBotReadStateOwner } from '@/features/bots/botReadState';
import { setPendingHandoffOwner } from '@/state/pendingFirstMessage';
import { rememberSsoOrgIdentifier } from '@/state/ssoOrgHistory';
import { setDeferredUiAssignmentOwner } from '@/features/cc-agent/deferredUiAssignment';
import { invalidateProvidersSnapshot } from '@/lib/providersSnapshotStore';
import { preloadLocalCatalogSnapshot } from '@/lib/localCatalogSnapshot';
import { invalidateRemoteCatalogSnapshots } from '@/lib/remoteCatalogSnapshot';
import { awaitDesktopLoginStateLoad, type DesktopLoginState } from '../../shared/authIpc';
import { getDataOwnerGeneration, setDataOwnerGeneration } from './dataOwnerGeneration';

/** Keep response metadata attached to the exact screen it describes. */
function presentLoginResult(result: DesktopLoginActionResult): DesktopLoginState | null {
  if (!result.state) return null;
  return {
    ...result.state,
    retryAt: result.success
      ? result.state.retryAt
      : result.code === 'RATE_LIMITED'
        ? (result.retryAt ?? result.state.retryAt)
        : undefined,
  };
}

/**
 * 登录态上下文：user / isAuthenticated / isCanary / deviceId 全部来自 main 的
 * authManager 推送（auth:state-change）与 initialize() 返回值。
 *
 * 注意：本项目的 `AuthProvider` 在 `App.tsx` 中位于 `RouterProvider` **之外**，
 * 因此此处不能用 `useNavigate()`——需要路由分发的逻辑（localDb 就绪门）下沉到
 * 路由层的 `<LocalDbGate />` 包装组件。
 */
export interface AuthContextValue {
  user: User | null;
  mode: 'signed-out' | 'local' | 'cloud';
  dataOwnerId: string | null;
  /** Failed auth boundaries remount owner-scoped routes so stale generations can rehydrate. */
  dataOwnerRecoveryEpoch: number;
  /**
   * Main-owned owner generation as last pushed. It advances on every owner commit,
   * including same-owner repairs that keep `dataOwnerId` and never touch
   * `dataOwnerRecoveryEpoch`; owner-stamped mirrors in main are fenced on it, so a
   * consumer that pushes such a mirror must re-push when this changes (#4469).
   */
  dataOwnerGeneration: number;
  canEnterApp: boolean;
  isAuthenticated: boolean;
  /** 当前账号是否加入 Canary 发布通道。 */
  isCanary: boolean;
  isInitializing: boolean;
  /** A temporary Main-owned account boundary, distinct from the first startup decision. */
  ownerBoundaryPending: boolean;
  /** SkillHub 跨设备识别：本机 deviceId（machineIdSync），登录前后都有值；初始化前为 null */
  deviceId: string | null;
  /** Renderer-safe login screen state; auth tickets remain in main. */
  loginState: DesktopLoginState | null;
  loadLoginState: () => Promise<DesktopLoginActionResult>;
  dispatchLoginAction: (action: DesktopLoginAction) => Promise<DesktopLoginActionResult>;
  logout: () => Promise<void>;
  listAccounts: () => Promise<DesktopAccountSwitcherSnapshot>;
  syncAccounts: () => Promise<DesktopAccountSwitcherSnapshot>;
  switchAccount: (accountKey: string, options?: { interruptConfirmed?: boolean }) => Promise<void>;
  beginAddAccount: () => Promise<DesktopLoginActionResult>;
  cancelAddAccount: () => Promise<void>;
  /** null explicitly marks clients that cannot create a local identity. */
  enterLocalMode: (() => Promise<void>) | null;
  exitLocalMode: () => Promise<void>;
  hasAccountDeletionReceipt: boolean;
  accountDeletionRestored: boolean;
  /** 持久凭证库(safeStorage)连续多个刷新周期不可用(#1687);全局警示条据此显隐。 */
  credentialStoreUnavailable: boolean;
  /** Client mode only: why the Host serving this window did not start; null otherwise. */
  hostUnavailableReason: HostStartFailureReason | null;
  getAccountDeletionAvailability: ReturnType<
    typeof createAuthService
  >['getAccountDeletionAvailability'];
  requestAccountDeletionChallenge: ReturnType<
    typeof createAuthService
  >['requestAccountDeletionChallenge'];
  confirmAccountDeletion: ReturnType<typeof createAuthService>['confirmAccountDeletion'];
  getAccountDeletionStatus: ReturnType<typeof createAuthService>['getAccountDeletionStatus'];
  clearAccountDeletionReceipt: ReturnType<typeof createAuthService>['clearAccountDeletionReceipt'];
  consumeAccountDeletionRestoredNotice: ReturnType<
    typeof createAuthService
  >['consumeAccountDeletionRestoredNotice'];
}

const AuthContext = createContext<AuthContextValue | null>(null);

const log = createLogger('AuthContext');

function publishDataOwnerGeneration(
  dataOwnerId: string | null,
  ownerGeneration?: number,
  options?: { finalizeSessions?: boolean },
): void {
  const previousOwnerId = getDataOwnerGeneration().dataOwnerId;
  const ownerChanged = previousOwnerId !== dataOwnerId;
  if (ownerChanged) {
    closeFirstRunGuide();
    closeSetupMigration();
    stopSetupMigrationWalkthrough();
    clearSetupMigrationOfferBanner();
    resetTaskTagCatalogCache();
    invalidateRemoteCatalogSnapshots();
  }
  // The pre-commit fence may already publish null. A committed owner change
  // must still close sessions even when that published owner stays null.
  if (ownerChanged || options?.finalizeSessions === true) {
    if (options) cancelRemoteOptimisticSendsForDataOwnerBoundary(options);
    else cancelRemoteOptimisticSendsForDataOwnerBoundary();
  }
  setDataOwnerGeneration(dataOwnerId, ownerGeneration);
  recentWorkdirsStore.setDataOwner(getDataOwnerGeneration());
  setSelectedMachineOwner(dataOwnerId);
  if (previousOwnerId !== dataOwnerId) invalidateProvidersSnapshot();
}

export function AuthProvider({
  children,
  enableSessionExpiredPrompt = true,
}: {
  children: ReactNode;
  /** Secondary renderers keep auth state for owner scoping but do not own global prompts. */
  enableSessionExpiredPrompt?: boolean;
}) {
  const [user, setUser] = useState<User | null>(null);
  const [mode, setMode] = useState<'signed-out' | 'local' | 'cloud'>('signed-out');
  const [dataOwnerId, setDataOwnerId] = useState<string | null>(null);
  const [dataOwnerRecoveryEpoch, setDataOwnerRecoveryEpoch] = useState(0);
  const [dataOwnerGeneration, setDataOwnerGenerationState] = useState(0);
  const [canEnterApp, setCanEnterApp] = useState(false);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [isCanary, setIsCanary] = useState(false);
  const [isInitializing, setIsInitializing] = useState(true);
  const [ownerBoundaryPending, setOwnerBoundaryPending] = useState(false);
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [hasAccountDeletionReceipt, setHasAccountDeletionReceipt] = useState(false);
  const [accountDeletionRestored, setAccountDeletionRestored] = useState(false);
  const [credentialStoreUnavailable, setCredentialStoreUnavailable] = useState(false);
  const [hostUnavailableReason, setHostUnavailableReason] = useState<HostStartFailureReason | null>(null);
  const [loginState, setLoginState] = useState<DesktopLoginState | null>(null);
  // Main rejects superseded credentials; this also prevents late IPC responses
  // from repainting a login page the user has already left.
  const loginOperationRef = useRef(0);
  const { confirm } = useConfirmDialog();
  const { t } = useTranslation();

  const authServiceRef = useRef<AuthService | null>(null);
  if (authServiceRef.current === null) {
    authServiceRef.current = createAuthService();
  }

  const activeUserIdRef = useRef<string | null>(null);
  const activeDataOwnerIdRef = useRef<string | null>(null);
  const activeDataOwnerGenerationRef = useRef(0);
  const authStateVersionRef = useRef(0);
  const hasAppliedAuthStateRef = useRef(false);
  // Main broadcasts pending projections to every renderer. Keep this marker
  // tied to the authoritative owner snapshots rather than local IPC promises:
  // another window may have started a second boundary before this renderer's
  // first operation settles.
  const pendingOwnerProjectionRef = useRef(false);

  // Auth mutations invalidate owner-bound in-flight reads before crossing IPC. If Main rejects
  // the transition, restore the single authoritative owner ref (which successful siblings and
  // newer pushes both update), then rebuild the cache because React state may never have changed.
  const runDataOwnerBoundary = useCallback(async <T,>(operation: () => Promise<T>): Promise<T> => {
    // Invalidate old-owner ingress before crossing IPC, but defer stopping the
    // cached turn until the new owner has committed. On failure, reconcile
    // against Main: an early rejection keeps the runtime, a late one may not.
    publishDataOwnerGeneration(null, undefined, { finalizeSessions: false });
    try {
      const result = await operation();
      return result;
    } catch (error) {
      // Restore the exact main-owned generation. Recomputing it locally would
      // make every stamped push from the still-active owner look stale after a
      // rejected auth transition.
      publishDataOwnerGeneration(
        activeDataOwnerIdRef.current,
        activeDataOwnerGenerationRef.current,
        { finalizeSessions: false },
      );
      const rollbackNeedsReconcile = pendingOwnerProjectionRef.current;
      if (rollbackNeedsReconcile) {
        void reconcileSessionsAfterDataOwnerRollback();
      }
      setDataOwnerGenerationState(activeDataOwnerGenerationRef.current);
      setDataOwnerRecoveryEpoch((epoch) => epoch + 1);
      void preloadLocalCatalogSnapshot();
      throw error;
    }
  }, []);

  /**
   * 身份即 auth-server membership(产品 role 水合已随 /api/me 退役,2026-07)。
   * 这里只负责账号切换时清 renderer 会话快照,防旧账号的在途响应/挂载态泄漏。
   */
  const applyIncomingUser = useCallback((incoming: User) => {
    if (activeUserIdRef.current !== incoming.id) {
      sessionsStore.reset();
    }
    activeUserIdRef.current = incoming.id;
    setUser(incoming);
  }, []);

  const applyIncomingState = useCallback(
    (state: AuthState) => {
      // Main briefly projects signed-out while an owner transition is pending.
      // It keeps the old owner generation, so retain the authoritative owner
      // refs until the commit or rollback arrives; otherwise the rollback is
      // mistaken for a new owner and finalizes the task that should resume.
      const rendererOwnerGeneration = getDataOwnerGeneration();
      const signedOutProjection =
        state.dataOwnerId === null
        && state.mode === 'signed-out'
        && !state.canEnterApp;
      const initialBoundaryPendingProjection =
        !hasAppliedAuthStateRef.current
        && activeDataOwnerIdRef.current === null
        && signedOutProjection
        && (
          state.ownerBoundaryPending === true
          ||
          (rendererOwnerGeneration.dataOwnerId !== null
            && state.ownerGeneration === rendererOwnerGeneration.generation)
          // A newly opened renderer has no synchronous owner stamp. Main's
          // pending projection keeps the outgoing owner's generation, so a
          // positive generation above the fresh renderer's zero baseline is
          // the only boundary evidence available before the rollback push.
          || (rendererOwnerGeneration.dataOwnerId === null
            && rendererOwnerGeneration.generation === 0
            && state.ownerGeneration > rendererOwnerGeneration.generation)
        );
      const pendingSignedOutProjection =
        signedOutProjection
        && (
          (activeDataOwnerIdRef.current !== null
            && state.ownerGeneration === activeDataOwnerGenerationRef.current)
          || initialBoundaryPendingProjection
        );
      if (initialBoundaryPendingProjection && pendingSignedOutProjection) {
        // A newly mounted renderer may receive the transient signed-out
        // projection before it has hydrated its refs. Seed the known owner
        // and generation (or just the generation for a fresh renderer) so the
        // following rollback cannot finalize the running task.
        if (rendererOwnerGeneration.dataOwnerId !== null) {
          activeDataOwnerIdRef.current = rendererOwnerGeneration.dataOwnerId;
        }
        activeDataOwnerGenerationRef.current = state.ownerGeneration;
      }
      const initialOwnerHydration =
        !hasAppliedAuthStateRef.current
        && !pendingSignedOutProjection
        && !pendingOwnerProjectionRef.current;
      const unknownOwnerRollbackProjection =
        pendingOwnerProjectionRef.current
        && !pendingSignedOutProjection
        && activeDataOwnerIdRef.current === null
        && state.dataOwnerId !== null
        && state.ownerGeneration === activeDataOwnerGenerationRef.current;
      const ownerChanged =
        !pendingSignedOutProjection
        && !unknownOwnerRollbackProjection
        && activeDataOwnerIdRef.current !== state.dataOwnerId;
      const ownerRollbackProjection =
        pendingOwnerProjectionRef.current
        && !pendingSignedOutProjection
        && (
          unknownOwnerRollbackProjection
          || (activeDataOwnerIdRef.current !== null && !ownerChanged)
        );
      // A fresh renderer starts with a null owner. When it observes the
      // transient signed-out projection first, the successful null-owner
      // commit keeps the same owner id but advances the generation. Treat
      // that generation advance as the boundary commit so the renderer still
      // finalizes the outgoing session cache and rehydrates owner-scoped data.
      const committedNullOwnerProjection =
        pendingOwnerProjectionRef.current
        && !pendingSignedOutProjection
        && state.dataOwnerId === null
        && state.ownerGeneration !== activeDataOwnerGenerationRef.current;
      const ownerBoundaryCommitted = ownerChanged || committedNullOwnerProjection;
      const memoryOwnerRecommitted = !pendingSignedOutProjection && state.dataOwnerId !== null
        && state.ownerGeneration !== activeDataOwnerGenerationRef.current;
      if (pendingSignedOutProjection) pendingOwnerProjectionRef.current = true;
      // A same-owner push can arrive while an auth boundary is still waiting
      // for IPC. The pre-commit fence temporarily publishes null, so letting
      // that push use the default finalizer would stop the current owner's
      // task even when the boundary later rejects. Only a committed owner
      // change may finalize the previous owner's sessions.
      publishDataOwnerGeneration(
        state.dataOwnerId,
        state.ownerGeneration,
        { finalizeSessions: ownerBoundaryCommitted && !initialOwnerHydration },
      );
      if (ownerBoundaryCommitted) {
        pendingOwnerProjectionRef.current = false;
        sessionsStore.reset();
        clearWorkersCache();
      }
      // Any renderer may receive the rollback projection before the initiating
      // IPC promise rejects. Reconcile without consuming the operation marker;
      // listActive keeps a still-running old-owner turn resumable.
      if (ownerRollbackProjection) void reconcileSessionsAfterDataOwnerRollback();
      if (!pendingSignedOutProjection) {
        activeDataOwnerIdRef.current = state.dataOwnerId;
        activeDataOwnerGenerationRef.current = state.ownerGeneration;
        hasAppliedAuthStateRef.current = true;
      }
      setDataOwnerGenerationState(state.ownerGeneration);
      setNewMakerDraftOwner(state.dataOwnerId);
      setProviderModelMemoryOwner(state.dataOwnerId);
      // trigger 展示名缓存同分区;换账号/登出时上一账号的名字随即清掉。
      setModelDisplayNameCacheOwner(state.dataOwnerId);
      setAgentDeviceModelMemoryOwner(state.dataOwnerId);
      // 模型选择器的持久记忆与 newMakerDraft 同待遇:同一处、同一个 dataOwnerId、
      // 登出时同样传 null(state.dataOwnerId 在 signed-out 快照里就是 null,分区键退回
      // 无后缀的默认槽)。漏接 = 多账号串号(providerModelMemory 的旧教训)。
      setModelEnginePrefsOwner(state.dataOwnerId);
      setModelFavoritesOwner(state.dataOwnerId);
      // 「最近使用」与收藏同分区:多账号不串流水。
      setRecentModelsOwner(state.dataOwnerId);
      // 收藏**锚点**记忆(面板上哪一行打勾)与收藏本体同分区:漏接同样是多账号串号。
      setFavoriteAnchorMemoryOwner(state.dataOwnerId);
      // 按本机工作目录记忆的模型配置与 newMakerDraft 同分区:多账号不串目录偏好。
      setWorkdirModelMemoryOwner(state.dataOwnerId);
      setComposerDraftOwner(state.dataOwnerId);
      hydrateSessionAttentionForOwner(state.dataOwnerId);
      setBotReadStateOwner(state.dataOwnerId);
      setPendingHandoffOwner(state.dataOwnerId);
      setDeferredUiAssignmentOwner(state.dataOwnerId);
      setUserPromptOwner(state.dataOwnerId);
      void setModelVisibilityOwner(state.dataOwnerId, state.ownerGeneration, state.mode);
      const chatEmbeddingOwnerChanged = setChatEmbeddingSettingsOwner(
        state.dataOwnerId,
        state.ownerGeneration,
        state.mode === 'cloud'
          && state.isAuthenticated
          && state.user?.membershipKind === 'org',
      );
      if (chatEmbeddingOwnerChanged) void refreshChatEmbeddingFromMain();
      if (ownerBoundaryCommitted || ownerRollbackProjection || memoryOwnerRecommitted) {
        setMemorySettingsOwner(state.dataOwnerId);
        void bootstrapMemorySettingsFromMain();
      }
      setMode(state.mode);
      setDataOwnerId(state.dataOwnerId);
      setCanEnterApp(state.canEnterApp);
      setIsAuthenticated(state.isAuthenticated);
      setIsCanary(state.isCanary);
      setDeviceId(state.deviceId);
      setCurrentAuthDeviceId(state.deviceId);
      setHasAccountDeletionReceipt(state.hasAccountDeletionReceipt);
      setAccountDeletionRestored(state.accountDeletionRestored);
      setCredentialStoreUnavailable(state.credentialStoreUnavailable);
      setHostUnavailableReason(state.hostUnavailable?.reason ?? null);
      setOwnerBoundaryPending(state.ownerBoundaryPending === true);
      // An IPC completion is not a stable auth decision while Main is changing owners.
      // Once resolved, runtime boundaries keep their own flag without replaying startup.
      if (!state.ownerBoundaryPending) setIsInitializing(false);
      if (state.user) {
        setLoginState(null);
        if (ownerChanged) {
          activeUserIdRef.current = state.user.id;
          setUser(state.user);
        } else {
          applyIncomingUser(state.user);
        }
      } else {
        if (!pendingSignedOutProjection) activeUserIdRef.current = null;
        setUser(null);
        // Both signed-out and local sessions have no Cindy user. Clear any
        // in-progress SSO/OTP step so returning to /login always starts fresh.
        setLoginState(null);
      }
    },
    [applyIncomingUser],
  );
  useEffect(() => {
    const service = authServiceRef.current!;
    const initializeVersion = authStateVersionRef.current;
    let disposed = false;

    const unsubscribe = service.onAuthStateChange((state: AuthState) => {
      authStateVersionRef.current += 1;
      applyIncomingState(state);
      setHasAccountDeletionReceipt(state.hasAccountDeletionReceipt);
      setAccountDeletionRestored(state.accountDeletionRestored);
    });

    void service
      .initialize()
      .then(async (state) => {
        // A pushed auth event is newer than this initialize response.
        if (disposed || authStateVersionRef.current !== initializeVersion) return;
        applyIncomingState(state);
        setHasAccountDeletionReceipt(state.hasAccountDeletionReceipt);
        setAccountDeletionRestored(state.accountDeletionRestored);
      })
      .catch((error: unknown) => {
        // 初始化异常归一未登录(implementation-plan Step 3b v6.3):此前该链仅
        // then/finally,真实 reject 会产生 unhandled rejection 且 auth 快照悬空。
        // 统一 logger 记录 + 清为 unauthenticated snapshot,不新增视觉分支
        // (handoff 走正常 unauthenticated 冷启动)。
        // 推送事件比本次 initialize 响应新时不覆盖(与 then 分支同守卫)。
        if (disposed || authStateVersionRef.current !== initializeVersion) return;
        log.error('auth initialize failed, fall back to unauthenticated', error);
        setIsAuthenticated(false);
        setIsCanary(false);
        setCanEnterApp(false);
        setMode('signed-out');
        setDataOwnerId(null);
        publishDataOwnerGeneration(null);
        activeDataOwnerIdRef.current = null;
        activeUserIdRef.current = null;
        setLoginState(null);
        clearWorkersCache();
        setUser(null);
        setCredentialStoreUnavailable(false);
        setOwnerBoundaryPending(false);
        setIsInitializing(false);
      });

    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [applyIncomingState]);

  useEffect(() => {
    if (!isAuthenticated || !accountDeletionRestored) return;
    setAccountDeletionRestored(false);
    if (isSecondaryWindow() || isSidebarWindow()) return;
    let disposed = false;
    void authServiceRef
      .current!.consumeAccountDeletionRestoredNotice()
      .then((shouldShow) => {
        if (!disposed && shouldShow) {
          toast.success(t('accountDeletion.restoredNotice'), { duration: 5000 });
        }
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
    };
  }, [accountDeletionRestored, isAuthenticated, t]);

  useEffect(() => {
    if (!enableSessionExpiredPrompt) return;
    let handling = false;
    return window.electronAPI.onAuthSessionExpired((payload) => {
      if (handling) return;
      handling = true;
      // Invalidate in-flight remote sends before the confirmation dialog resolves.
      publishDataOwnerGeneration(null);
      // main 只给客户端内部分类(不透传服务端原文),按 reason 选本地化文案,
      // 让用户区分「被顶下线 / 凭证被外部实例清除 / 自然过期 / 账号不可用」。
      const descriptionKey =
        payload.reason && payload.reason !== 'unknown' && payload.reason !== 'expired'
          ? `logic.confirm.sessionExpiredReason.${payload.reason}`
          : 'logic.confirm.sessionExpiredDescription';
      void confirm({
        title: t('logic.confirm.sessionExpiredTitle'),
        description: payload.message || t(descriptionKey),
        confirmText: t('logic.confirm.sessionExpiredConfirm'),
        showCancel: false,
        // 不处理就无法继续使用:盖过任何已打开的弹窗,也不排在普通确认后面。
        blocking: true,
      }).then(() => {
        activeUserIdRef.current = null;
        sessionsStore.reset();
        clearWorkersCache();
        setUser(null);
        setMode('signed-out');
        setDataOwnerId(null);
        activeDataOwnerIdRef.current = null;
        setCanEnterApp(false);
        setIsAuthenticated(false);
        setIsCanary(false);
        setLoginState(null);
        setCredentialStoreUnavailable(false);
        handling = false;
      });
    });
  }, [confirm, enableSessionExpiredPrompt, t]);

  const loadLoginState = useCallback(async (): Promise<DesktopLoginActionResult> => {
    const operation = ++loginOperationRef.current;
    // preparing 只允许在 load 进行中出现。settle / throw / 30s 超时都必须落到
    // identifier 或既有 error 步,避免 AUTH_FLOW_SUPERSEDED + state=null 或 IPC
    // 挂起把「正在连接登录服务」变成永不结束。
    const result = await awaitDesktopLoginStateLoad(() => authServiceRef.current!.getLoginState());
    if (operation !== loginOperationRef.current) {
      return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null };
    }
    setLoginState(presentLoginResult(result));
    return result;
  }, []);

  const dispatchLoginAction = useCallback(
    async (action: DesktopLoginAction): Promise<DesktopLoginActionResult> => {
      const operation = ++loginOperationRef.current;
      // Main keeps the browser request open until its loopback callback arrives,
      // so project the waiting screen immediately to expose the cancel action.
      if (action.type === 'start-browser') {
        setLoginState({ step: 'browser-redirect', label: action.label });
      }
      const result = await authServiceRef.current!.dispatchLoginAction(action);
      if (operation !== loginOperationRef.current) {
        return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null };
      }
      // Org discovery can auto-start a sole SSO browser flow below. Persist at
      // the successful discovery boundary so a later browser cancel/timeout
      // does not erase a valid organization from local history.
      if (action.type === 'discover-sso-org' && result.success) {
        rememberSsoOrgIdentifier(action.org);
      }
      // 没有真正选择时不停留 method-choice：唯一 SSO 改派 start-browser
      //（确认窗立刻消失、露出等待态）；唯一邮箱验证码直接发码进输码页。
      if (result.success && result.state.step === 'method-choice') {
        const sole = soleLoginMethod(result.state.methods);
        if (sole?.type === 'sso') {
          return dispatchLoginAction({
            type: 'start-browser',
            kind: 'sso',
            providerOrConnectionId: sole.connectionId,
            label: sole.connectionName || sole.orgName,
          });
        }
        if (sole?.type === 'email_code' && result.state.email) {
          // 自动发码同样要先过人机验证闸（LoginPage 注册的挑战 overlay）：
          // 这条快捷链不经过 LoginPage 的 dispatchRequestCode，不过闸会在
          // global 开启 captcha 后不带 token 发码直接吃 400。
          const captchaGate = getLoginEmailCaptchaGate();
          const captchaToken = captchaGate ? await captchaGate() : undefined;
          if (operation !== loginOperationRef.current) {
            return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null };
          }
          if (captchaToken === null) {
            // 用户取消挑战：停在 method-choice，个人行可再次发起（会重新过闸）
            setLoginState(presentLoginResult(result));
            return result;
          }
          return dispatchLoginAction({
            type: 'request-code',
            kind: 'email',
            identifier: result.state.email,
            captchaToken,
          });
        }
      }
      setLoginState(presentLoginResult(result));
      return result;
    },
    [],
  );

  const logout = useCallback(async () => {
    await runDataOwnerBoundary(() => authServiceRef.current!.logout());
    sessionsStore.reset();
    clearWorkersCache();
  }, [runDataOwnerBoundary]);

  const listAccounts = useCallback(() => authServiceRef.current!.listAccounts(), []);

  const syncAccounts = useCallback(() => authServiceRef.current!.syncAccounts(), []);

  const switchAccount = useCallback(
    (accountKey: string, options?: { interruptConfirmed?: boolean }) =>
      runDataOwnerBoundary(() =>
        options === undefined
          ? authServiceRef.current!.switchAccount(accountKey)
          : authServiceRef.current!.switchAccount(accountKey, options),
      ),
    [runDataOwnerBoundary],
  );

  const beginAddAccount = useCallback(async () => {
    const operation = ++loginOperationRef.current;
    const result = await authServiceRef.current!.beginAddAccount();
    if (operation !== loginOperationRef.current) {
      return { success: false as const, code: 'AUTH_FLOW_SUPERSEDED', state: null };
    }
    setLoginState(presentLoginResult(result));
    return result;
  }, []);

  const cancelAddAccount = useCallback(async () => {
    const operation = ++loginOperationRef.current;
    await authServiceRef.current!.cancelAddAccount();
    if (operation === loginOperationRef.current) setLoginState(null);
  }, []);

  const enterLocalMode = useCallback(async () => {
    const operation = ++loginOperationRef.current;
    // 本地模式也是一次 dataOwnerId 切换。必须走 applyIncomingState,不能自己拼半套
    // setter:漏接草稿 / prompt / 模型可见性 / 记忆分区会让跳过登录进主界面后仍读写
    // signed-out 槽(2026-08-21 #3201 Codex P1)。
    try {
      const state = await runDataOwnerBoundary(() => authServiceRef.current!.enterLocalMode());
      applyIncomingState(state);
    } catch (error) {
      // The abandoned provider load can no longer settle preparing. Preserve any
      // usable form or newer operation, otherwise expose the existing retry screen.
      // A blocked subagent boundary must always surface visibly so "Skip sign-in"
      // never fails silently with no recovery path.
      if (operation === loginOperationRef.current) {
        const ipcCode = extractIpcError(error)?.code;
        if (ipcCode === 'SUBAGENT_BOUNDARY_BLOCKED') {
          setLoginState({
            step: 'error',
            code: 'SUBAGENT_BOUNDARY_BLOCKED',
            recoverTo: 'identifier',
          });
        } else {
          setLoginState((current) => current ?? {
            step: 'error', code: 'AUTH_REQUEST_FAILED', recoverTo: 'identifier',
          });
        }
      }
      throw error;
    }
  }, [applyIncomingState, runDataOwnerBoundary]);

  const exitLocalMode = useCallback(async () => {
    const state = await runDataOwnerBoundary(() => authServiceRef.current!.exitLocalMode());
    applyIncomingState(state);
  }, [applyIncomingState, runDataOwnerBoundary]);

  const getAccountDeletionAvailability = useCallback(
    () => authServiceRef.current!.getAccountDeletionAvailability(),
    [],
  );

  const requestAccountDeletionChallenge = useCallback(async () => {
    const result = await authServiceRef.current!.requestAccountDeletionChallenge();
    if (result.success) setHasAccountDeletionReceipt(true);
    return result;
  }, []);

  const confirmAccountDeletion = useCallback(
    (input: { challengeId: string; code: string }) =>
      authServiceRef.current!.confirmAccountDeletion(input),
    [],
  );

  const getAccountDeletionStatus = useCallback(
    () => authServiceRef.current!.getAccountDeletionStatus(),
    [],
  );

  const clearAccountDeletionReceipt = useCallback(async () => {
    await authServiceRef.current!.clearAccountDeletionReceipt();
    setHasAccountDeletionReceipt(false);
  }, []);

  const consumeAccountDeletionRestoredNotice = useCallback(
    () => authServiceRef.current!.consumeAccountDeletionRestoredNotice(),
    [],
  );

  // 同步用户名到 makerChatStore 模块级 cache — dispatchToSdk 把它透传给 maker.send
  // 让 turn-start status 文案带 "<userName> Just Wait ..." (登出 / 切账号自动清空)。
  useEffect(() => {
    setCurrentUserName(user?.name);
  }, [user?.name]);

  const value = useMemo(
    () => ({
      user,
      mode,
      dataOwnerId,
      dataOwnerRecoveryEpoch,
      dataOwnerGeneration,
      canEnterApp,
      isAuthenticated,
      isCanary,
      isInitializing,
      ownerBoundaryPending,
      deviceId,
      loginState,
      loadLoginState,
      dispatchLoginAction,
      logout,
      listAccounts,
      syncAccounts,
      switchAccount,
      beginAddAccount,
      cancelAddAccount,
      // The web shim synthesizes methods, so method presence is not a capability.
      enterLocalMode: window.electronAPI?.hostConnection?.client === 'browser' ? null : enterLocalMode,
      exitLocalMode,
      hasAccountDeletionReceipt,
      accountDeletionRestored,
      credentialStoreUnavailable,
      hostUnavailableReason,
      getAccountDeletionAvailability,
      requestAccountDeletionChallenge,
      confirmAccountDeletion,
      getAccountDeletionStatus,
      clearAccountDeletionReceipt,
      consumeAccountDeletionRestoredNotice,
    }),
    [
      user,
      mode,
      dataOwnerId,
      dataOwnerRecoveryEpoch,
      dataOwnerGeneration,
      canEnterApp,
      isAuthenticated,
      isCanary,
      isInitializing,
      ownerBoundaryPending,
      deviceId,
      loginState,
      loadLoginState,
      dispatchLoginAction,
      logout,
      listAccounts,
      syncAccounts,
      switchAccount,
      beginAddAccount,
      cancelAddAccount,
      enterLocalMode,
      exitLocalMode,
      hasAccountDeletionReceipt,
      accountDeletionRestored,
      credentialStoreUnavailable,
      hostUnavailableReason,
      getAccountDeletionAvailability,
      requestAccountDeletionChallenge,
      confirmAccountDeletion,
      getAccountDeletionStatus,
      clearAccountDeletionReceipt,
      consumeAccountDeletionRestoredNotice,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

/**
 * 本机设备 id（与 device-link 的本机 deviceId 同源）。复用 AuthProvider 写入的只读快照，
 * 全局确认框等 Provider 外的视图也保持相同设备身份；尚无快照的独立预览／单测为 null。
 * 仅供展示与本机读取归一化，不替代 Main 的授权判断。
 */
export function useOptionalAuthDeviceId(): string | null {
  return useCurrentAuthDeviceId() ?? null;
}

/** Data owner generation; 0 outside AuthProvider. Lets account-scoped views reload on a switch. */
export function useOptionalDataOwnerGeneration(): number {
  return useContext(AuthContext)?.dataOwnerGeneration ?? 0;
}

/** 当前登录的账号(昵称、头像)；不在 AuthProvider 内或未登录时为 null。只读展示用途，不抛错。 */
export function useOptionalAuthUser(): User | null {
  return useContext(AuthContext)?.user ?? null;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within AuthProvider');
  }
  return context;
}

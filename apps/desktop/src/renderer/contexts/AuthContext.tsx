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
import { registerAccountActions } from './accountActions';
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
import { setLastWorkingDir } from '@/state/lastWorkingDir';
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
import { runAccountLeave } from '@/lib/accountLeaveNotice';
import { awaitDesktopLoginStateLoad, type DesktopLoginState, type SharedExecutionConfirmation } from '../../shared/authIpc';
import { getDataOwnerGeneration, setDataOwnerGeneration } from './dataOwnerGeneration';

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

export interface AuthContextValue {
  user: User | null;
  mode: 'signed-out' | 'local' | 'cloud';
  dataOwnerId: string | null;
  dataOwnerRecoveryEpoch: number;
  dataOwnerGeneration: number;
  canEnterApp: boolean;
  isAuthenticated: boolean;
  isCanary: boolean;
  isInitializing: boolean;
  ownerBoundaryPending: boolean;
  deviceId: string | null;
  loginState: DesktopLoginState | null;
  loadLoginState: () => Promise<DesktopLoginActionResult>;
  dispatchLoginAction: (action: DesktopLoginAction) => Promise<DesktopLoginActionResult>;
  logout: (options?: SharedExecutionConfirmation) => Promise<void>;
  listAccounts: () => Promise<DesktopAccountSwitcherSnapshot>;
  syncAccounts: () => Promise<DesktopAccountSwitcherSnapshot>;
  switchAccount: (accountKey: string, options?: SharedExecutionConfirmation & { interruptConfirmed?: boolean }) => Promise<void>;
  prepareAddAccount: (options: SharedExecutionConfirmation) => Promise<void>;
  beginAddAccount: () => Promise<DesktopLoginActionResult>;
  cancelAddAccount: () => Promise<void>;
  enterLocalMode: (() => Promise<void>) | null;
  exitLocalMode: () => Promise<void>;
  hasAccountDeletionReceipt: boolean;
  accountDeletionRestored: boolean;
  credentialStoreUnavailable: boolean;
  recoveringSession: boolean;
  localSessionBlock?: AuthState['localSessionBlock'];
  hostUnavailableReason: HostStartFailureReason | null;
  hostUnavailableHasMultipleAccounts: boolean;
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

type RestoredNoticeSession = {
  userId: string;
  dataOwnerId: string;
  ownerGeneration: number;
  passportId: string | null;
};

type RestoredNoticeFlight = {
  boundary: number;
  session: RestoredNoticeSession;
};

function sameRestoredNoticeSession(
  a: RestoredNoticeSession | null,
  b: RestoredNoticeSession | null,
): boolean {
  return (
    a !== null
    && b !== null
    && a.userId === b.userId
    && a.dataOwnerId === b.dataOwnerId
    && a.ownerGeneration === b.ownerGeneration
    && a.passportId === b.passportId
  );
}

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
  const [localSessionBlock, setLocalSessionBlock] = useState<AuthState['localSessionBlock']>();
  const [recoveringSession, setRecoveringSession] = useState(false);
  const [hostUnavailableReason, setHostUnavailableReason] = useState<HostStartFailureReason | null>(null);
  const [hostUnavailableHasMultipleAccounts, setHostUnavailableHasMultipleAccounts] = useState(false);
  const [loginState, setLoginState] = useState<DesktopLoginState | null>(null);
  const loginOperationRef = useRef(0);
  const preparedAdd = useRef<{ operation: number; owner: ReturnType<typeof getDataOwnerGeneration>; result: DesktopLoginActionResult } | null>(null);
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
  const pendingOwnerProjectionRef = useRef(false);
  const sessionExpiredRef = useRef(false);
  const mountedRef = useRef(true);
  const tRef = useRef(t);
  tRef.current = t;
  const restoredNoticeSessionRef = useRef<RestoredNoticeSession | null>(null);
  const restoredNoticeBoundaryRef = useRef(0);
  const restoredNoticeInFlightRef = useRef<RestoredNoticeFlight | null>(null);

  const invalidateRestoredNotice = useCallback((clearSession = true) => {
    if (clearSession) restoredNoticeSessionRef.current = null;
    restoredNoticeBoundaryRef.current += 1;
    restoredNoticeInFlightRef.current = null;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      invalidateRestoredNotice(false);
    };
  }, [invalidateRestoredNotice]);

  const runDataOwnerBoundary = useCallback(async <T,>(operation: () => Promise<T>): Promise<T> => {
    preparedAdd.current = null;
    publishDataOwnerGeneration(null, undefined, { finalizeSessions: false });
    invalidateRestoredNotice();
    try {
      const result = await operation();
      return result;
    } catch (error) {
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
  }, [invalidateRestoredNotice]);

  const applyIncomingUser = useCallback((incoming: User) => {
    if (activeUserIdRef.current !== incoming.id) {
      sessionsStore.reset();
    }
    activeUserIdRef.current = incoming.id;
    setUser(incoming);
  }, []);

  const applyIncomingState = useCallback(
    (state: AuthState) => {
      if (state.isAuthenticated || state.mode === 'local') sessionExpiredRef.current = false;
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
      const committedNullOwnerProjection =
        pendingOwnerProjectionRef.current
        && !pendingSignedOutProjection
        && state.dataOwnerId === null
        && state.ownerGeneration !== activeDataOwnerGenerationRef.current;
      const ownerBoundaryCommitted = ownerChanged || committedNullOwnerProjection;
      const memoryOwnerRecommitted = !pendingSignedOutProjection && state.dataOwnerId !== null
        && state.ownerGeneration !== activeDataOwnerGenerationRef.current;
      if (pendingSignedOutProjection) pendingOwnerProjectionRef.current = true;
      publishDataOwnerGeneration(
        state.dataOwnerId,
        state.ownerGeneration,
        { finalizeSessions: ownerBoundaryCommitted && !initialOwnerHydration },
      );
      if (ownerBoundaryCommitted) {
        preparedAdd.current = null;
        pendingOwnerProjectionRef.current = false;
        sessionsStore.reset();
        clearWorkersCache();
        setLastWorkingDir(null);
      }
      if (ownerRollbackProjection) {
        preparedAdd.current = null;
        void reconcileSessionsAfterDataOwnerRollback();
      }
      if (!pendingSignedOutProjection) {
        activeDataOwnerIdRef.current = state.dataOwnerId;
        activeDataOwnerGenerationRef.current = state.ownerGeneration;
        hasAppliedAuthStateRef.current = true;
      }
      const nextRestoredSession: RestoredNoticeSession | null =
        state.isAuthenticated
        && state.mode === 'cloud'
        && state.user?.id
        && state.dataOwnerId
        && !state.ownerBoundaryPending
        && !pendingSignedOutProjection
          ? {
            userId: state.user.id,
            dataOwnerId: state.dataOwnerId,
            ownerGeneration: state.ownerGeneration,
            passportId: state.user.passportId ?? null,
          }
          : null;
      if (
        ownerBoundaryCommitted
        || ownerRollbackProjection
        || !sameRestoredNoticeSession(restoredNoticeSessionRef.current, nextRestoredSession)
      ) {
        restoredNoticeSessionRef.current = nextRestoredSession;
        restoredNoticeBoundaryRef.current += 1;
        restoredNoticeInFlightRef.current = null;
      }
      setDataOwnerGenerationState(state.ownerGeneration);
      setNewMakerDraftOwner(state.dataOwnerId);
      setProviderModelMemoryOwner(state.dataOwnerId);
      setModelDisplayNameCacheOwner(state.dataOwnerId);
      setAgentDeviceModelMemoryOwner(state.dataOwnerId);
      setModelEnginePrefsOwner(state.dataOwnerId);
      setModelFavoritesOwner(state.dataOwnerId);
      setRecentModelsOwner(state.dataOwnerId);
      setFavoriteAnchorMemoryOwner(state.dataOwnerId);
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
      setLocalSessionBlock(state.localSessionBlock);
      setRecoveringSession(state.recoveringSession === true);
      setHostUnavailableReason(state.hostUnavailable?.reason ?? null);
      setHostUnavailableHasMultipleAccounts(state.hostUnavailable?.hasMultipleAccounts === true);
      setOwnerBoundaryPending(state.ownerBoundaryPending === true);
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
        if (disposed || authStateVersionRef.current !== initializeVersion) return;
        applyIncomingState(state);
        setHasAccountDeletionReceipt(state.hasAccountDeletionReceipt);
        setAccountDeletionRestored(state.accountDeletionRestored);
      })
      .catch((error: unknown) => {
        if (disposed || authStateVersionRef.current !== initializeVersion) return;
        log.error('auth initialize failed, fall back to unauthenticated', error);
        invalidateRestoredNotice();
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
        const blocked = error instanceof Error &&
          error.message.endsWith('Ghost skill projection boundary lock is busy or unavailable');
        setLocalSessionBlock(blocked ? 'unavailable' : undefined);
        setRecoveringSession(blocked);
        setOwnerBoundaryPending(false);
        setIsInitializing(false);
      });

    return () => {
      disposed = true;
      loginOperationRef.current++;
      unsubscribe();
    };
  }, [applyIncomingState, invalidateRestoredNotice]);

  useEffect(() => {
    if (!isAuthenticated || mode !== 'cloud' || ownerBoundaryPending || !accountDeletionRestored) return;
    setAccountDeletionRestored(false);
    if (isSecondaryWindow() || isSidebarWindow()) return;
    const session = restoredNoticeSessionRef.current;
    if (
      !mountedRef.current
      || !session
      || !user?.id
      || !dataOwnerId
      || session.userId !== user.id
      || session.dataOwnerId !== dataOwnerId
      || session.ownerGeneration !== dataOwnerGeneration
      || session.passportId !== (user.passportId ?? null)
    ) {
      return;
    }
    const liveOwner = getDataOwnerGeneration();
    if (liveOwner.dataOwnerId !== session.dataOwnerId || liveOwner.generation !== session.ownerGeneration) {
      return;
    }
    if (restoredNoticeInFlightRef.current !== null) return;
    const flight: RestoredNoticeFlight = {
      boundary: restoredNoticeBoundaryRef.current,
      session,
    };
    restoredNoticeInFlightRef.current = flight;
    void authServiceRef
      .current!.consumeAccountDeletionRestoredNotice()
      .then((shouldShow) => {
        const currentFlight = restoredNoticeInFlightRef.current === flight;
        if (currentFlight) restoredNoticeInFlightRef.current = null;
        if (!currentFlight || !shouldShow || !mountedRef.current || isSecondaryWindow() || isSidebarWindow()) {
          return;
        }
        if (
          restoredNoticeBoundaryRef.current !== flight.boundary
          || !sameRestoredNoticeSession(restoredNoticeSessionRef.current, flight.session)
        ) {
          return;
        }
        const currentOwner = getDataOwnerGeneration();
        if (
          currentOwner.dataOwnerId !== flight.session.dataOwnerId
          || currentOwner.generation !== flight.session.ownerGeneration
        ) {
          return;
        }
        toast.success(tRef.current('accountDeletion.restoredNotice'), { duration: 5000 });
      })
      .catch(() => {
        if (restoredNoticeInFlightRef.current === flight) {
          restoredNoticeInFlightRef.current = null;
        }
      });
  }, [accountDeletionRestored, dataOwnerGeneration, dataOwnerId, isAuthenticated, mode, ownerBoundaryPending, user]);

  useEffect(() => {
    if (!enableSessionExpiredPrompt) return;
    let handling = false;
    return window.electronAPI.onAuthSessionExpired((payload) => {
      sessionExpiredRef.current = true;
      publishDataOwnerGeneration(null);
      invalidateRestoredNotice();
      if (handling) return;
      handling = true;
      const descriptionKey =
        payload.reason && payload.reason !== 'unknown' && payload.reason !== 'expired'
          ? `logic.confirm.sessionExpiredReason.${payload.reason}`
          : 'logic.confirm.sessionExpiredDescription';
      void confirm({
        title: t('logic.confirm.sessionExpiredTitle'),
        description: payload.message || t(descriptionKey),
        confirmText: t('logic.confirm.sessionExpiredConfirm'),
        showCancel: false,
        blocking: true,
      }).then(() => {
        handling = false;
        if (!sessionExpiredRef.current) return;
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
      });
    });
  }, [confirm, enableSessionExpiredPrompt, invalidateRestoredNotice, t]);

  const loadLoginState = useCallback(async (): Promise<DesktopLoginActionResult> => {
    const operation = ++loginOperationRef.current;
    const result = await awaitDesktopLoginStateLoad(() => authServiceRef.current!.getLoginState());
    if (operation !== loginOperationRef.current) {
      return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null };
    }
    setLoginState(presentLoginResult(result));
    return result;
  }, []);

  const retryAddAccount = useCallback(async (operation: number, previous: DesktopLoginState | null = null): Promise<DesktopLoginActionResult> => {
    let result: DesktopLoginActionResult = { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: previous };
    const current = () => operation === loginOperationRef.current;
    await runAccountLeave({
      action: { leaveAction: 'add-account' }, confirm, t, current, onlyIfShared: true,
      commit: async options => {
        if (!options || !current()) return;
        result = await authServiceRef.current!.beginAddAccount(options);
      },
    });
    if (current()) setLoginState(presentLoginResult(result));
    return result;
  }, [confirm, t]);

  const dispatchLoginAction = useCallback(
    async (action: DesktopLoginAction): Promise<DesktopLoginActionResult> => {
      const operation = ++loginOperationRef.current;
      if (action.type === 'start-browser') {
        setLoginState({ step: 'browser-redirect', label: action.label });
      }
      const stateVersion = authStateVersionRef.current;
      const result = await authServiceRef.current!.dispatchLoginAction(action);
      if (operation !== loginOperationRef.current) {
        return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null };
      }
      if (!result.success && result.code === 'RUNNING_TURNS_CONFIRMATION_REQUIRED') return retryAddAccount(operation, result.state);
      if (
        (action.type === 'back' || action.type === 'reset') &&
        result.success &&
        localSessionBlock &&
        authStateVersionRef.current === stateVersion
      ) {
        setLocalSessionBlock(undefined);
        setRecoveringSession(false);
      }
      if (action.type === 'discover-sso-org' && result.success) {
        rememberSsoOrgIdentifier(action.org);
      }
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
          const captchaGate = getLoginEmailCaptchaGate();
          const captchaToken = captchaGate ? await captchaGate() : undefined;
          if (operation !== loginOperationRef.current) {
            return { success: false, code: 'AUTH_FLOW_SUPERSEDED', state: null };
          }
          if (captchaToken === null) {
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
    [localSessionBlock, retryAddAccount],
  );

  const logout = useCallback(async (options?: SharedExecutionConfirmation) => {
    await runDataOwnerBoundary(() => options ? authServiceRef.current!.logout(options) : authServiceRef.current!.logout());
    sessionsStore.reset();
    clearWorkersCache();
  }, [runDataOwnerBoundary]);

  const listAccounts = useCallback(() => authServiceRef.current!.listAccounts(), []);

  const syncAccounts = useCallback(() => authServiceRef.current!.syncAccounts(), []);

  const switchAccount = useCallback(
    (accountKey: string, options?: SharedExecutionConfirmation & { interruptConfirmed?: boolean }) =>
      runDataOwnerBoundary(() =>
        options === undefined
          ? authServiceRef.current!.switchAccount(accountKey)
          : authServiceRef.current!.switchAccount(accountKey, options),
      ),
    [runDataOwnerBoundary],
  );

  useEffect(
    () => registerAccountActions({ mode, user, listAccounts, logout, switchAccount }),
    [mode, user, listAccounts, logout, switchAccount],
  );

  const prepareAddAccount = useCallback(async (options: SharedExecutionConfirmation) => {
    const operation = ++loginOperationRef.current;
    const owner = getDataOwnerGeneration();
    const result = await authServiceRef.current!.beginAddAccount(options);
    if (operation !== loginOperationRef.current || owner !== getDataOwnerGeneration() || !result.success) throw new Error('AUTH_FLOW_SUPERSEDED');
    preparedAdd.current = { operation, owner, result };
  }, []);

  const beginAddAccount = useCallback(async () => {
    const prepared = preparedAdd.current;
    preparedAdd.current = null;
    const operation = ++loginOperationRef.current;
    const owner = getDataOwnerGeneration();
    let result: DesktopLoginActionResult;
    try {
      result = prepared?.operation === operation - 1 && prepared.owner === owner
        ? prepared.result
        : await authServiceRef.current!.beginAddAccount();
    } catch (error) {
      if (extractIpcError(error)?.code !== 'RUNNING_TURNS_CONFIRMATION_REQUIRED') throw error;
      return retryAddAccount(operation);
    }
    if (operation !== loginOperationRef.current) {
      return { success: false as const, code: 'AUTH_FLOW_SUPERSEDED', state: null };
    }
    setLoginState(presentLoginResult(result));
    return result;
  }, [retryAddAccount]);

  const cancelAddAccount = useCallback(async () => {
    preparedAdd.current = null;
    const operation = ++loginOperationRef.current;
    await authServiceRef.current!.cancelAddAccount();
    if (operation === loginOperationRef.current) setLoginState(null);
  }, []);

  const nativeLocalMode = !!window.electronAPI && (window.electronAPI.hostConnection?.client === undefined ||
    window.electronAPI.hostConnection.client === 'desktop');

  const enterLocalMode = useCallback(async () => {
    const operation = ++loginOperationRef.current;
    try {
      const state = await runDataOwnerBoundary(() => authServiceRef.current!.enterLocalMode());
      applyIncomingState(state);
    } catch (error) {
      if (operation === loginOperationRef.current) {
        const ipcCode = extractIpcError(error)?.code;
        if (ipcCode === 'UNSUPPORTED_CAPABILITY') {
          toast.error(t('logic.errors.remoteCapabilityUnavailable'));
        } else if (ipcCode === 'SUBAGENT_BOUNDARY_BLOCKED') {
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
  }, [applyIncomingState, runDataOwnerBoundary, t]);

  const exitLocalMode = useCallback(async () => {
    const delegated = window.electronAPI?.hostClientMode === true;
    const operation = delegated ? ++loginOperationRef.current : undefined;
    const generation = activeDataOwnerGenerationRef.current;
    const service = authServiceRef.current;
    if (!service || !nativeLocalMode) throw new Error('Native window required');
    const state = await runDataOwnerBoundary(async () => {
      const reply = await service.exitLocalMode();
      if (service !== authServiceRef.current ||
          (delegated && (operation !== loginOperationRef.current || reply.mode !== 'signed-out' || reply.dataOwnerId !== null || reply.ownerBoundaryPending ||
          reply.ownerGeneration <= generation || reply.ownerGeneration < activeDataOwnerGenerationRef.current)))
        throw new Error('Local mode exit was not confirmed');
      return reply;
    });
    applyIncomingState(state);
  }, [applyIncomingState, runDataOwnerBoundary, nativeLocalMode]);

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
      prepareAddAccount,
      beginAddAccount,
      cancelAddAccount,
      enterLocalMode: nativeLocalMode ? enterLocalMode : null,
      exitLocalMode,
      hasAccountDeletionReceipt,
      accountDeletionRestored,
      credentialStoreUnavailable,
      recoveringSession,
      localSessionBlock,
      hostUnavailableReason,
      hostUnavailableHasMultipleAccounts,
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
      prepareAddAccount,
      beginAddAccount,
      cancelAddAccount,
      enterLocalMode,
      nativeLocalMode,
      exitLocalMode,
      hasAccountDeletionReceipt,
      accountDeletionRestored,
      credentialStoreUnavailable,
      recoveringSession,
      localSessionBlock,
      hostUnavailableReason,
      hostUnavailableHasMultipleAccounts,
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

export function useOptionalAuthDeviceId(): string | null {
  return useCurrentAuthDeviceId() ?? null;
}

export function useOptionalDataOwnerGeneration(): number {
  return useContext(AuthContext)?.dataOwnerGeneration ?? 0;
}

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

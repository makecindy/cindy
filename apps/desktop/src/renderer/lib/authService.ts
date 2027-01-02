import type { AuthFlowState } from '@cindy/auth-client';
import {
  readHostUnavailable,
  type HostUnavailable,
} from '../../shared/hostStartFailure';
import type {
  DesktopAccountDeletionAvailabilityResult,
  DesktopAccountDeletionChallenge,
  DesktopAccountDeletionChallengeResult,
  DesktopAccountDeletionConfirmInput,
  DesktopAccountDeletionConfirmResult,
  DesktopAccountDeletionStatusResult,
  SharedExecutionConfirmation,
  DesktopAccountSwitcherSnapshot,
  DesktopLoginAction,
  DesktopLoginActionResult,
} from '../../shared/authIpc';
export type { DesktopSavedAccount } from '../../shared/authIpc';
import type { Effort } from '@/lib/userPreferences.types';
import { createLogger } from '@/lib/logger';

export interface User {
  id: string;
  name: string;
  avatar: string | null;
  email: string | null;
  defaultModel: string;
  defaultEffort: Effort;
  membershipKind: 'personal' | 'org';
  membershipRole: 'owner' | 'admin' | 'member';
  orgId: string | null;
  orgName: string | null;
  orgSlug: string | null;
  orgLogoUrl: string | null;
  tapdbChargeAlias?: string;
  tapdbUsageAlias?: string;
  passportId: string;
}

export interface AuthState {
  user: User | null;
  mode: 'signed-out' | 'local' | 'cloud';
  dataOwnerId: string | null;
  ownerGeneration: number;
  ownerBoundaryPending?: boolean;
  canEnterApp: boolean;
  isAuthenticated: boolean;
  isCanary: boolean;
  deviceId: string;
  hasAccountDeletionReceipt: boolean;
  accountDeletionRestored: boolean;
  credentialStoreUnavailable: boolean;
  recoveringSession?: boolean;
  localSessionBlock?: 'other-instance' | 'unavailable';
  hostUnavailable?: HostUnavailable;
}

export type AuthStateSource = 'initialize' | 'push' | 'snapshot';

export interface AuthStateObserver {
  getSnapshot(): AuthState | null;
  onAuthStateChange(callback: (state: AuthState, source: AuthStateSource) => void): () => void;
}

export interface AuthService extends AuthStateObserver {
  initialize(): Promise<AuthState>;
  getLoginState(): Promise<DesktopLoginActionResult>;
  dispatchLoginAction(action: DesktopLoginAction): Promise<DesktopLoginActionResult>;
  logout(options?: SharedExecutionConfirmation): Promise<void>;
  listAccounts(): Promise<DesktopAccountSwitcherSnapshot>;
  syncAccounts(): Promise<DesktopAccountSwitcherSnapshot>;
  switchAccount(accountKey: string, options?: SharedExecutionConfirmation & { interruptConfirmed?: boolean }): Promise<void>;
  beginAddAccount(options?: SharedExecutionConfirmation): Promise<DesktopLoginActionResult>;
  cancelAddAccount(): Promise<void>;
  enterLocalMode(): Promise<AuthState>;
  exitLocalMode(): Promise<AuthState>;
  getAccountDeletionAvailability(): Promise<DesktopAccountDeletionAvailabilityResult>;
  requestAccountDeletionChallenge(): Promise<DesktopAccountDeletionChallengeResult>;
  confirmAccountDeletion(input: DesktopAccountDeletionConfirmInput): Promise<DesktopAccountDeletionConfirmResult>;
  getAccountDeletionStatus(): Promise<DesktopAccountDeletionStatusResult>;
  clearAccountDeletionReceipt(): Promise<void>;
  consumeAccountDeletionRestoredNotice(): Promise<boolean>;
  dispose(): void;
}

const log = createLogger('auth-service');
let rendererService: AuthService | null = null;

export function getDataOwnerAuthMode(owner: { dataOwnerId: string | null; generation: number }) {
  const state = rendererService?.getSnapshot();
  if (!state || state.ownerBoundaryPending || state.dataOwnerId !== owner.dataOwnerId || state.ownerGeneration !== owner.generation) return;
  return state.mode;
}

function normalizeAuthState(raw: Awaited<ReturnType<typeof window.electronAPI.authInitialize>>): AuthState {
  return {
    user: raw.user as User | null,
    mode: raw.mode,
    dataOwnerId: raw.dataOwnerId,
    ownerGeneration: raw.ownerGeneration,
    ownerBoundaryPending: raw.ownerBoundaryPending === true,
    canEnterApp: raw.canEnterApp,
    isAuthenticated: raw.isAuthenticated,
    isCanary: raw.isCanary === true,
    deviceId: raw.deviceId,
    hasAccountDeletionReceipt: raw.hasAccountDeletionReceipt === true,
    accountDeletionRestored: raw.accountDeletionRestored === true,
    credentialStoreUnavailable: raw.credentialStoreUnavailable === true,
    recoveringSession: raw.recoveringSession === true,
    ...(raw.recoveringSession && (raw.localSessionBlock === 'other-instance' || raw.localSessionBlock === 'unavailable')
      ? { localSessionBlock: raw.localSessionBlock } : {}),
    ...hostUnavailableField(raw),
  };
}

function hostUnavailableField(raw: { hostUnavailable?: unknown }): { hostUnavailable?: HostUnavailable } {
  const unavailable = readHostUnavailable(raw);
  return unavailable ? { hostUnavailable: unavailable } : {};
}

export function createAuthService(): AuthService {
  if (rendererService) return rendererService;
  const listeners = new Set<(state: AuthState, source: AuthStateSource) => void>();
  let snapshot: AuthState | null = null;
  let initializeTask: Promise<AuthState> | null = null;
  let version = 0;
  let disposed = false;
  const accept = (raw: Parameters<typeof normalizeAuthState>[0], source: 'push' | 'initialize') => {
    const state = normalizeAuthState(raw);
    if (disposed) return state;
    snapshot = state;
    version += 1;
    log.info('accepted auth state', {
      source,
      mode: state.mode,
      pending: state.ownerBoundaryPending,
      generation: state.ownerGeneration,
    });
    listeners.forEach((listener) => listener(state, source));
    return state;
  };
  const unsubscribeIpc = window.electronAPI.onAuthStateChange((rawState) => {
    accept(rawState, 'push');
  });

  rendererService = {
    initialize(): Promise<AuthState> {
      if (!initializeTask) {
        const startVersion = version;
        const startedAt = performance.now();
        log.info('initialize requested');
        initializeTask = (async () => {
          const raw = await window.electronAPI.authInitialize();
          if (version !== startVersion && snapshot
            && !(raw.ownerGeneration > snapshot.ownerGeneration)) {
            log.info('discarded stale initialize response');
            return snapshot;
          }
          log.info('initialize returned', { elapsedMs: Math.round(performance.now() - startedAt) });
          return accept(raw, 'initialize');
        })();
      }
      return initializeTask.then(
        (state) => snapshot ?? state,
        (error: unknown) => {
          if (snapshot) return snapshot;
          throw error;
        },
      );
    },

    getSnapshot() {
      return snapshot;
    },

    getLoginState(): Promise<DesktopLoginActionResult> {
      return window.electronAPI.authGetLoginState();
    },

    dispatchLoginAction(action: DesktopLoginAction): Promise<DesktopLoginActionResult> {
      return window.electronAPI.authDispatchLoginAction(action);
    },

    async logout(options): Promise<void> {
      if (options) await window.electronAPI.authLogout(options);
      else await window.electronAPI.authLogout();
    },

    listAccounts() {
      return window.electronAPI.authListAccounts();
    },

    syncAccounts() {
      return window.electronAPI.authSyncAccounts();
    },

    switchAccount(accountKey, options) {
      return options === undefined
        ? window.electronAPI.authSwitchAccount(accountKey)
        : window.electronAPI.authSwitchAccount(accountKey, options);
    },

    beginAddAccount(options) {
      return options ? window.electronAPI.authBeginAddAccount(options) : window.electronAPI.authBeginAddAccount();
    },

    cancelAddAccount() {
      return window.electronAPI.authCancelAddAccount();
    },

    async enterLocalMode(): Promise<AuthState> {
      return window.electronAPI.authEnterLocal() as Promise<AuthState>;
    },

    async exitLocalMode(): Promise<AuthState> {
      return window.electronAPI.authExitLocal() as Promise<AuthState>;
    },

    getAccountDeletionAvailability() {
      return window.electronAPI.authGetAccountDeletionAvailability();
    },
    requestAccountDeletionChallenge() {
      return window.electronAPI.authRequestAccountDeletionChallenge();
    },
    confirmAccountDeletion(input) {
      return window.electronAPI.authConfirmAccountDeletion(input);
    },
    getAccountDeletionStatus() {
      return window.electronAPI.authGetAccountDeletionStatus();
    },
    clearAccountDeletionReceipt() {
      return window.electronAPI.authClearAccountDeletionReceipt();
    },
    consumeAccountDeletionRestoredNotice() {
      return window.electronAPI.authConsumeAccountDeletionRestoredNotice();
    },

    onAuthStateChange(callback: (state: AuthState, source: AuthStateSource) => void): () => void {
      listeners.add(callback);
      if (snapshot) callback(snapshot, 'snapshot');
      return () => listeners.delete(callback);
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      unsubscribeIpc();
      listeners.clear();
      rendererService = null;
    },
  };
  return rendererService;
}

export type {
  AuthFlowState,
  DesktopAccountDeletionChallenge,
  DesktopAccountSwitcherSnapshot,
  DesktopLoginAction,
  DesktopLoginActionResult,
};

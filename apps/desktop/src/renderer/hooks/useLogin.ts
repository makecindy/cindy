import { useCallback, useEffect, useRef, useState } from 'react';

import { useAuth } from '@/contexts/AuthContext';
import type { DesktopLoginAction } from '@/lib/authService';

export interface UseLoginReturn {
  isLoading: boolean;
  errorCode: string | null;
  retryAt: number | undefined;
  loginState: ReturnType<typeof useAuth>['loginState'];
  dataOwnerGeneration: ReturnType<typeof useAuth>['dataOwnerGeneration'];
  credentialStoreUnavailable: ReturnType<typeof useAuth>['credentialStoreUnavailable'];
  localSessionBlock?: ReturnType<typeof useAuth>['localSessionBlock'];
  recoveringSession: ReturnType<typeof useAuth>['recoveringSession'];
  hostUnavailableReason: ReturnType<typeof useAuth>['hostUnavailableReason'];
  hostUnavailableHasMultipleAccounts?: ReturnType<typeof useAuth>['hostUnavailableHasMultipleAccounts'];
  hasAccountDeletionReceipt: boolean;
  getAccountDeletionStatus: ReturnType<typeof useAuth>['getAccountDeletionStatus'];
  clearAccountDeletionReceipt: ReturnType<typeof useAuth>['clearAccountDeletionReceipt'];
  listAccounts: ReturnType<typeof useAuth>['listAccounts'];
  dispatch: (action: DesktopLoginAction) => Promise<boolean>;
  dispatchWithResult: (
    action: DesktopLoginAction,
  ) => Promise<{ success: boolean; code: string | null }>;
  openManualLogin: () => Promise<void>;
  clearError: () => void;
  enterLocalMode: ReturnType<typeof useAuth>['enterLocalMode'];
}

export function useLogin({ autoLoad = true }: { autoLoad?: boolean } = {}): UseLoginReturn {
  const {
    loginState,
    dataOwnerGeneration,
    credentialStoreUnavailable,
    recoveringSession,
    localSessionBlock,
    hostUnavailableReason,
    hostUnavailableHasMultipleAccounts,
    loadLoginState,
    dispatchLoginAction,
    hasAccountDeletionReceipt,
    getAccountDeletionStatus,
    clearAccountDeletionReceipt,
    listAccounts,
    enterLocalMode: enterLocalModeFromAuth,
  } = useAuth();
  const [isLoading, setIsLoading] = useState(false);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const loadingRef = useRef(false);
  const operationRef = useRef(0);
  const manualLoginOpRef = useRef<number | null>(null);

  useEffect(() => {
    if (!autoLoad || recoveringSession || loginState || loadingRef.current) return;
    const operation = ++operationRef.current;
    loadingRef.current = true;
    setIsLoading(true);
    void loadLoginState()
      .then((result) => {
        if (operation !== operationRef.current) return;
        if (!result.success) {
          setErrorCode(result.code);
        }
      })
      .catch(() => {
        if (operation === operationRef.current) setErrorCode('AUTH_SERVICE_UNAVAILABLE');
      })
      .finally(() => {
        if (operation !== operationRef.current) return;
        loadingRef.current = false;
        setIsLoading(false);
      });
  }, [autoLoad, loadLoginState, loginState, recoveringSession]);

  const openManualLogin = useCallback(async () => {
    if (loadingRef.current && manualLoginOpRef.current === operationRef.current) return;
    const operation = ++operationRef.current;
    manualLoginOpRef.current = operation;
    loadingRef.current = true;
    setIsLoading(true);
    setErrorCode(null);
    try {
      const backResult = await dispatchLoginAction({ type: 'back' });
      if (operation !== operationRef.current) return;
      if (!backResult.success) {
        setErrorCode(backResult.code);
        return;
      }
      if (backResult.state?.step === 'entry') {
        const loadResult = await loadLoginState();
        if (operation !== operationRef.current) return;
        if (!loadResult.success) setErrorCode(loadResult.code);
      }
    } catch {
      if (operation === operationRef.current) setErrorCode('AUTH_REQUEST_FAILED');
    } finally {
      if (manualLoginOpRef.current === operation) manualLoginOpRef.current = null;
      if (operation === operationRef.current) {
        loadingRef.current = false;
        setIsLoading(false);
      }
    }
  }, [dispatchLoginAction, loadLoginState]);

  const dispatchWithResult = useCallback(
    async (action: DesktopLoginAction): Promise<{ success: boolean; code: string | null }> => {
      if (loadingRef.current && action.type !== 'cancel-browser' && action.type !== 'back') {
        return { success: false, code: null };
      }
      const operation = ++operationRef.current;
      loadingRef.current = true;
      setIsLoading(true);
      setErrorCode(null);
      try {
        const result = await dispatchLoginAction(action);
        if (operation !== operationRef.current) return { success: false, code: null };
        if (!result.success) {
          setErrorCode(result.code === 'USER_CANCELLED' ? null : result.code);
          return { success: false, code: result.code };
        }
        return { success: true, code: null };
      } catch {
        if (operation !== operationRef.current) return { success: false, code: null };
        setErrorCode('AUTH_REQUEST_FAILED');
        return { success: false, code: 'AUTH_REQUEST_FAILED' };
      } finally {
        if (operation === operationRef.current) {
          loadingRef.current = false;
          setIsLoading(false);
        }
      }
    },
    [dispatchLoginAction],
  );

  const dispatch = useCallback(
    async (action: DesktopLoginAction): Promise<boolean> =>
      (await dispatchWithResult(action)).success,
    [dispatchWithResult],
  );

  const enterLocalMode = useCallback(async () => {
    if (!enterLocalModeFromAuth) return;
    const operation = ++operationRef.current;
    loadingRef.current = true;
    setIsLoading(true);
    setErrorCode(null);
    try {
      await enterLocalModeFromAuth();
    } finally {
      if (operation === operationRef.current) {
        loadingRef.current = false;
        setIsLoading(false);
      }
    }
  }, [enterLocalModeFromAuth]);

  return {
    isLoading,
    errorCode,
    retryAt:
      (errorCode ?? (loginState?.step === 'error' ? loginState.code : null)) === 'RATE_LIMITED'
        ? loginState?.retryAt
        : undefined,
    loginState,
    dataOwnerGeneration,
    credentialStoreUnavailable,
    recoveringSession,
    localSessionBlock,
    hostUnavailableReason,
    hostUnavailableHasMultipleAccounts,
    hasAccountDeletionReceipt,
    getAccountDeletionStatus,
    clearAccountDeletionReceipt,
    listAccounts,
    dispatch,
    dispatchWithResult,
    openManualLogin,
    clearError: () => {
      setErrorCode(null);
    },
    enterLocalMode: enterLocalModeFromAuth === null ? null : enterLocalMode,
  };
}

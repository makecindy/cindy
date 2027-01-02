import { useCallback, useEffect, useRef, useState } from 'react';

import { createLogger } from '@/lib/logger';
import { providerSecretStorageKey } from '../../shared/providerSecrets';

const log = createLogger('UseApiKey');

const XD_STORAGE_KEY = providerSecretStorageKey('xd');

const TAG = '[apikey-trace]';

function keyTail(k: string | null | undefined): string {
  if (!k) return '<empty>';
  if (k.length <= 4) return '<short>';
  return k.slice(-4);
}

type ReconcileResult = { savedKey: string | null };
let initialReconcileInFlight: Promise<ReconcileResult> | null = null;

async function performReconcile(): Promise<ReconcileResult> {
  if (typeof window.electronAPI?.safeStorageRead !== 'function') return { savedKey: null };
  let localKey: string | null = null;
  try {
    localKey = await window.electronAPI.safeStorageRead(XD_STORAGE_KEY);
  } catch (err) {
    log.error(TAG, 'reconcile.local.read.failed', 'err=' + String(err));
  }
  log.info(
    TAG,
    'reconcile.local',
    'localKey=' + (localKey ? 'present' : 'absent'),
    'tail=' + keyTail(localKey),
  );
  return { savedKey: localKey };
}

function reconcileSavedKeyOnce(): Promise<ReconcileResult> {
  if (initialReconcileInFlight) return initialReconcileInFlight;
  initialReconcileInFlight = performReconcile();
  return initialReconcileInFlight;
}

function invalidateReconcileCache(): void {
  initialReconcileInFlight = null;
}

type ApiKeyChangeListener = (newKey: string | null) => void;
const apiKeyChangeListeners = new Set<ApiKeyChangeListener>();
function broadcastApiKeyChange(newKey: string | null): void {
  apiKeyChangeListeners.forEach((fn) => {
    try {
      fn(newKey);
    } catch (err) {
      log.error(TAG, 'broadcast.listener.threw', 'err=' + String(err));
    }
  });
}

function handleAuthStateChangeForApiKey(state: AuthStateChangePayload): void {
  invalidateReconcileCache();
  if (!state.isAuthenticated) {
    broadcastApiKeyChange(null);
    return;
  }
  void reconcileSavedKeyOnce().then(({ savedKey }) => {
    broadcastApiKeyChange(savedKey);
  });
}

if (typeof window !== 'undefined' && window.electronAPI?.onAuthStateChange) {
  window.electronAPI.onAuthStateChange(handleAuthStateChangeForApiKey);
}

function handleModelAccessStatusForApiKey(status: { state: string }): void {
  if (status.state !== 'ok') return;
  invalidateReconcileCache();
  void reconcileSavedKeyOnce().then(({ savedKey }) => {
    broadcastApiKeyChange(savedKey);
  });
}

if (typeof window !== 'undefined' && window.electronAPI?.modelAccess) {
  window.electronAPI.modelAccess.onStatusChange(handleModelAccessStatusForApiKey);
}

export async function clearSavedApiKey(): Promise<boolean> {
  const result = await window.electronAPI.safeStorageRemove(XD_STORAGE_KEY);
  if (!result.success) return false;
  invalidateReconcileCache();
  log.info(TAG, 'clearKey.local.remove.ok');
  broadcastApiKeyChange(null);
  return true;
}

export interface UseApiKeyReturn {
  key: string;
  hasSavedKey: boolean;
  canReadKey: boolean;
  isReconciling: boolean;
  clearKey: () => Promise<boolean>;
}

export function useApiKey(): UseApiKeyReturn {
  const [key, setKeyState] = useState('');
  const [hasSavedKey, setHasSavedKey] = useState(false);
  const [isReconciling, setIsReconciling] = useState(true);
  const isClearingRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    void reconcileSavedKeyOnce().then(({ savedKey }) => {
      if (cancelled) return;
      setKeyState(savedKey ?? '');
      setHasSavedKey(savedKey != null);
      setIsReconciling(false);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const listener: ApiKeyChangeListener = (newKey) => {
      setKeyState(newKey ?? '');
      setHasSavedKey(newKey != null);
    };
    apiKeyChangeListeners.add(listener);
    return () => {
      apiKeyChangeListeners.delete(listener);
    };
  }, []);

  const clearKey = useCallback(async (): Promise<boolean> => {
    if (isClearingRef.current) return false;
    isClearingRef.current = true;
    try {
      if (!await clearSavedApiKey()) return false;
      setKeyState('');
      setHasSavedKey(false);
      return true;
    } catch (err) {
      log.error('clearKey failed', err);
      return false;
    } finally {
      isClearingRef.current = false;
    }
  }, []);

  return {
    key,
    hasSavedKey,
    canReadKey: typeof window.electronAPI?.safeStorageRead === 'function',
    isReconciling,
    clearKey,
  };
}

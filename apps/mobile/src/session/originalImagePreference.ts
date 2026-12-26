import AsyncStorage from '@react-native-async-storage/async-storage';
import { useCallback, useEffect, useSyncExternalStore } from 'react';

const STORAGE_KEY = 'cindy.mobile.send-original-images.v1';
const DEFAULT_ENABLED = false;
const DIAGNOSTIC_CODE_PATTERN = /^[A-Z0-9_:-]{1,48}$/i;

export interface SendOriginalImagesPreference {
  ready: boolean;
  enabled: boolean;
}

const initial: SendOriginalImagesPreference = { ready: false, enabled: DEFAULT_ENABLED };
let state: SendOriginalImagesPreference = initial;
let persistedEnabled = DEFAULT_ENABLED;
let persistedKnown = false;
let hasPersistedWrite = false;
let readFailureLogged = false;
let initialLoad: Promise<void> | undefined;
let loaded: Promise<boolean> | undefined;
let revision = 0;
let writes = Promise.resolve();
const listeners = new Set<() => void>();

function notify(): void {
  listeners.forEach((listener) => listener());
}

function classifyStorageDiagnosticCode(error: unknown): string {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && DIAGNOSTIC_CODE_PATTERN.test(code)) {
      return code;
    }
    const name = (error as { name?: unknown }).name;
    if (typeof name === 'string' && DIAGNOSTIC_CODE_PATTERN.test(name)) {
      return name;
    }
  }
  return 'STORAGE_ERROR';
}

function reportStorageDiagnostic(phase: 'read' | 'write', error: unknown): void {
  if (phase === 'read') {
    if (readFailureLogged) return;
    readFailureLogged = true;
  }
  console.warn('[original-image-preference]', {
    operation: 'originalImagePreference',
    phase,
    code: classifyStorageDiagnosticCode(error),
  });
}

function ensurePersistedKnown(): Promise<void> {
  if (persistedKnown) return Promise.resolve();
  if (!initialLoad) {
    initialLoad = AsyncStorage.getItem(STORAGE_KEY)
      .then((raw) => {
        readFailureLogged = false;
        if (!hasPersistedWrite) {
          persistedEnabled = raw === '1';
          persistedKnown = true;
        }
      })
      .catch((error) => {
        reportStorageDiagnostic('read', error);
      })
      .finally(() => {
        initialLoad = undefined;
      });
  }
  return initialLoad;
}

export function subscribeSendOriginalImagesPreference(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getSendOriginalImagesPreference(): boolean {
  return state.enabled;
}

export function isSendOriginalImagesPreferenceReady(): boolean {
  return state.ready;
}

export function getSendOriginalImagesPreferenceSnapshot(): SendOriginalImagesPreference {
  return state;
}

export function loadSendOriginalImagesPreference(): Promise<boolean> {
  if (!loaded) {
    const startedAt = revision;
    loaded = ensurePersistedKnown().then(() => {
      if (startedAt !== revision) return loaded ?? state.enabled;
      if (persistedKnown) {
        state = { ready: true, enabled: persistedEnabled };
        notify();
        return state.enabled;
      }
      loaded = undefined;
      if (!state.ready) {
        state = { ready: true, enabled: state.enabled };
        notify();
      }
      return state.enabled;
    });
  }
  return loaded;
}

export function saveSendOriginalImagesPreference(enabled: boolean): Promise<void> {
  revision += 1;
  const writeRevision = revision;
  state = { ready: true, enabled };
  loaded = Promise.resolve(enabled);
  notify();
  const write = writes
    .catch(() => undefined)
    .then(async () => {
      await AsyncStorage.setItem(STORAGE_KEY, enabled ? '1' : '0');
      readFailureLogged = false;
      persistedEnabled = enabled;
      persistedKnown = true;
      hasPersistedWrite = true;
    })
    .catch(async (error) => {
      if (writeRevision === revision) {
        if (!persistedKnown) {
          const recovery = ensurePersistedKnown().then(() => {
            if (writeRevision === revision) {
              state = { ready: true, enabled: persistedEnabled };
              loaded = persistedKnown ? Promise.resolve(persistedEnabled) : undefined;
              notify();
            }
            return state.enabled;
          });
          loaded = recovery;
          await recovery;
        } else {
          state = { ready: true, enabled: persistedEnabled };
          loaded = Promise.resolve(persistedEnabled);
          notify();
        }
      }
      throw error;
    });
  writes = write.catch(() => undefined);
  return write;
}

export function useSendOriginalImagesPreference(): {
  ready: boolean;
  enabled: boolean;
  setEnabled: (enabled: boolean) => void;
} {
  useEffect(() => {
    void loadSendOriginalImagesPreference();
  }, []);
  const { ready, enabled } = useSyncExternalStore(
    subscribeSendOriginalImagesPreference,
    getSendOriginalImagesPreferenceSnapshot,
    getSendOriginalImagesPreferenceSnapshot,
  );
  const setEnabled = useCallback((next: boolean) => {
    void saveSendOriginalImagesPreference(next).catch((error) => {
      reportStorageDiagnostic('write', error);
    });
  }, []);
  return { ready, enabled, setEnabled };
}

export function resetSendOriginalImagesPreferenceForTests(): void {
  state = initial;
  persistedEnabled = DEFAULT_ENABLED;
  persistedKnown = false;
  hasPersistedWrite = false;
  readFailureLogged = false;
  initialLoad = undefined;
  loaded = undefined;
  revision = 0;
  writes = Promise.resolve();
  listeners.clear();
}

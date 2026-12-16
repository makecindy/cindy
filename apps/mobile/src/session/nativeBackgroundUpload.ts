export interface NativeBackgroundUploadStartOptions {
  transferId: string;
  url: string;
  fileUri: string;
  method?: string;
  headers?: Record<string, string>;
  disableRedirects?: boolean;
  notificationTitle?: string;
  notificationText?: string;
}

export interface NativeBackgroundUploadOutcome {
  transferId: string;
  status: number;
  body?: string;
  errorCode?: string;
  errorMessage?: string;
  completedAtMs?: number;
}

export interface NativeBackgroundUploadQueryResult extends Partial<NativeBackgroundUploadOutcome> {
  state: 'active' | 'completed' | 'unknown';
}

export interface NativeBackgroundUploadProgressEvent {
  transferId: string;
  totalBytesSent: number;
  totalBytesExpectedToSend: number;
}

export interface NativeBackgroundUploadModule {
  startUpload?(options: NativeBackgroundUploadStartOptions): Promise<NativeBackgroundUploadOutcome>;
  getUploadResult?(transferId: string): Promise<NativeBackgroundUploadQueryResult>;
  attachUpload?(transferId: string): Promise<NativeBackgroundUploadOutcome | null>;
  cancelUpload?(transferId: string): Promise<void>;
  acknowledgeUpload?(transferId: string): Promise<void>;
  listActiveUploadIds?(): Promise<string[]>;
  finishBackgroundEvents?(): Promise<void>;
  addListener?(
    eventName: 'onUploadProgress',
    listener: (event: NativeBackgroundUploadProgressEvent) => void,
  ): { remove(): void };
  addListener?(
    eventName: 'onUploadComplete',
    listener: (event: NativeBackgroundUploadOutcome) => void,
  ): { remove(): void };
}

export interface BackgroundUploadFileOptions {
  transferId?: string;
  method?: string;
  disableRedirects?: boolean;
  signal?: AbortSignal;
  onProgress?: (bytesSent: number, totalBytes?: number) => void;
  persistResult?: boolean;
  notificationTitle?: string;
  notificationText?: string;
}

export interface BackgroundUploadBytesOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  disableRedirects?: boolean;
  method?: string;
}

export interface NativeBackgroundUploadDeps {
  platform: string;
  native: NativeBackgroundUploadModule | null;
  getAppState?: () => string;
  getNotificationText?: () => string;
  addAppStateListener?: (listener: (state: string) => void) => { remove(): void };
  writeTempBytes?: (bytes: Uint8Array) => Promise<{ uri: string; cleanup(): Promise<void> }>;
  generateId?: () => string;
}

const MIN_FOREGROUND_RESUME_TIMEOUT_MS = 10_000;

function defaultGenerateId(): string {
  return `bg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

async function defaultWriteTempBytes(bytes: Uint8Array): Promise<{ uri: string; cleanup(): Promise<void> }> {
  const { File, Paths } = await import('expo-file-system');
  const file = new File(Paths.cache, `cindy-bg-chunk-${defaultGenerateId()}.bin`);
  file.create({ overwrite: true });
  file.write(bytes);
  return {
    uri: file.uri,
    cleanup: async () => {
      try {
        if (file.exists) file.delete();
      } catch {
      }
    },
  };
}

function outcomeToHttpResult(outcome: NativeBackgroundUploadOutcome): { status: number; body?: string } {
  if (outcome.errorCode || (outcome.status === 0 && outcome.errorMessage)) {
    const code = outcome.errorCode ?? 'UPLOAD_ERROR';
    const message = outcome.errorMessage || code;
    const error = new Error(message) as Error & { code?: string };
    error.code = code;
    throw error;
  }
  return {
    status: outcome.status,
    ...(outcome.body !== undefined ? { body: outcome.body } : {}),
  };
}

export function createNativeBackgroundUploadAdapter(deps: NativeBackgroundUploadDeps) {
  const native = (deps.platform === 'ios' || deps.platform === 'android')
    && typeof deps.native?.startUpload === 'function'
    ? deps.native
    : null;
  const generateId = deps.generateId ?? defaultGenerateId;
  const writeTempBytes = deps.writeTempBytes ?? defaultWriteTempBytes;
  const getAppState = deps.getAppState ?? (() => 'active');
  const addAppStateListener = deps.addAppStateListener ?? (() => ({ remove() {} }));

  const progressListeners = new Map<string, Set<(bytesSent: number, totalBytes?: number) => void>>();
  const completeListeners = new Set<(event: NativeBackgroundUploadOutcome) => void>();
  let progressSub: { remove(): void } | null = null;
  let completeSub: { remove(): void } | null = null;

  const ensureProgressSubscription = () => {
    if (!native?.addListener || progressSub) return;
    progressSub = native.addListener('onUploadProgress', (event) => {
      const listeners = progressListeners.get(event.transferId);
      if (!listeners) return;
      for (const listener of listeners) {
        try {
          listener(event.totalBytesSent, event.totalBytesExpectedToSend);
        } catch {
        }
      }
    });
  };

  const maybeReleaseProgressSubscription = () => {
    if (progressListeners.size === 0 && progressSub) {
      progressSub.remove();
      progressSub = null;
    }
  };

  const ensureCompleteSubscription = () => {
    if (!native?.addListener || completeSub) return;
    completeSub = native.addListener('onUploadComplete', (event) => {
      for (const listener of completeListeners) {
        try {
          listener(event);
        } catch {
        }
      }
    });
  };

  const maybeReleaseCompleteSubscription = () => {
    if (completeListeners.size === 0 && completeSub) {
      completeSub.remove();
      completeSub = null;
    }
  };

  function isSupported(): boolean {
    return native !== null;
  }

  function subscribeComplete(listener: (event: NativeBackgroundUploadOutcome) => void): () => void {
    if (!native) return () => {};
    completeListeners.add(listener);
    ensureCompleteSubscription();
    return () => {
      completeListeners.delete(listener);
      maybeReleaseCompleteSubscription();
    };
  }

  async function uploadFile(
    url: string,
    fileUri: string,
    headers: Record<string, string>,
    opts: BackgroundUploadFileOptions = {},
  ): Promise<{ status: number; body?: string }> {
    if (!native?.startUpload) {
      throw new Error('NATIVE_BACKGROUND_UPLOAD_UNAVAILABLE');
    }
    if (opts.signal?.aborted) {
      throw new Error('UPLOAD_CANCELLED');
    }
    const transferId = opts.transferId ?? generateId();
    const shouldAcknowledge = !opts.persistResult;
    let progressHandler: ((bytesSent: number, totalBytes?: number) => void) | undefined;
    if (opts.onProgress) {
      progressHandler = opts.onProgress;
      const set = progressListeners.get(transferId) ?? new Set();
      set.add(progressHandler);
      progressListeners.set(transferId, set);
      ensureProgressSubscription();
    }
    const onAbort = () => {
      void native.cancelUpload?.(transferId).catch(() => undefined);
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const notificationText = opts.notificationText ?? deps.getNotificationText?.();
      const outcome = await native.startUpload({
        transferId,
        url,
        fileUri,
        method: opts.method ?? 'PUT',
        headers,
        disableRedirects: opts.disableRedirects === true,
        ...(opts.notificationTitle ? { notificationTitle: opts.notificationTitle } : {}),
        ...(notificationText ? { notificationText } : {}),
      });
      if (shouldAcknowledge) {
        void native.acknowledgeUpload?.(transferId).catch(() => undefined);
      }
      if (opts.signal?.aborted) {
        throw new Error('UPLOAD_CANCELLED');
      }
      return outcomeToHttpResult(outcome);
    } finally {
      opts.signal?.removeEventListener('abort', onAbort);
      if (progressHandler) {
        const set = progressListeners.get(transferId);
        if (set) {
          set.delete(progressHandler);
          if (set.size === 0) progressListeners.delete(transferId);
        }
        maybeReleaseProgressSubscription();
      }
    }
  }

  async function uploadBytes(
    url: string,
    bytes: Uint8Array,
    headers: Record<string, string>,
    opts: BackgroundUploadBytesOptions = {},
  ): Promise<{ status: number; body?: string }> {
    if (!native?.startUpload) {
      throw new Error('NATIVE_BACKGROUND_UPLOAD_UNAVAILABLE');
    }
    if (opts.signal?.aborted) {
      throw new Error('UPLOAD_CANCELLED');
    }
    const temp = await writeTempBytes(bytes);
    const controller = new AbortController();
    const onOuterAbort = () => controller.abort();
    if (opts.signal?.aborted) controller.abort();
    else opts.signal?.addEventListener('abort', onOuterAbort, { once: true });

    let timer: ReturnType<typeof setTimeout> | null = null;
    let remainingMs = opts.timeoutMs ?? 0;
    let armedAt = 0;
    const clearTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const armTimer = () => {
      if (remainingMs <= 0 || controller.signal.aborted) return;
      if (getAppState() !== 'active') return;
      clearTimer();
      armedAt = Date.now();
      timer = setTimeout(() => {
        timer = null;
        controller.abort();
      }, remainingMs);
    };
    const appSub = opts.timeoutMs
      ? addAppStateListener((state) => {
          if (controller.signal.aborted) return;
          if (state === 'active') {
            remainingMs = Math.max(remainingMs, MIN_FOREGROUND_RESUME_TIMEOUT_MS);
            armTimer();
          } else if (timer !== null) {
            const elapsed = Math.max(0, Date.now() - armedAt);
            remainingMs = Math.max(MIN_FOREGROUND_RESUME_TIMEOUT_MS, remainingMs - elapsed);
            clearTimer();
          }
        })
      : null;
    if (opts.timeoutMs) armTimer();

    try {
      return await uploadFile(url, temp.uri, headers, {
        method: opts.method ?? 'PUT',
        disableRedirects: opts.disableRedirects === true,
        signal: controller.signal,
        persistResult: false,
      });
    } finally {
      clearTimer();
      appSub?.remove();
      opts.signal?.removeEventListener('abort', onOuterAbort);
      await temp.cleanup().catch(() => undefined);
    }
  }

  async function getUploadResult(transferId: string): Promise<NativeBackgroundUploadQueryResult> {
    if (!native?.getUploadResult) return { state: 'unknown', transferId };
    try {
      return await native.getUploadResult(transferId);
    } catch {
      return { state: 'unknown', transferId };
    }
  }

  async function attachUpload(
    transferId: string,
    opts: { signal?: AbortSignal; onProgress?: (bytesSent: number, totalBytes?: number) => void } = {},
  ): Promise<{ status: number; body?: string } | null> {
    if (!native?.attachUpload) return null;
    if (opts.signal?.aborted) throw new Error('UPLOAD_CANCELLED');
    let progressHandler: ((bytesSent: number, totalBytes?: number) => void) | undefined;
    if (opts.onProgress) {
      progressHandler = opts.onProgress;
      const set = progressListeners.get(transferId) ?? new Set();
      set.add(progressHandler);
      progressListeners.set(transferId, set);
      ensureProgressSubscription();
    }
    const onAbort = () => {
      void native.cancelUpload?.(transferId).catch(() => undefined);
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const outcome = await native.attachUpload(transferId);
      if (opts.signal?.aborted) throw new Error('UPLOAD_CANCELLED');
      if (!outcome) return null;
      return outcomeToHttpResult(outcome);
    } finally {
      opts.signal?.removeEventListener('abort', onAbort);
      if (progressHandler) {
        const set = progressListeners.get(transferId);
        if (set) {
          set.delete(progressHandler);
          if (set.size === 0) progressListeners.delete(transferId);
        }
        maybeReleaseProgressSubscription();
      }
    }
  }

  async function cancelUpload(transferId: string): Promise<void> {
    if (!native?.cancelUpload) return;
    await native.cancelUpload(transferId).catch(() => undefined);
  }

  async function acknowledgeUpload(transferId: string): Promise<void> {
    if (!native?.acknowledgeUpload) return;
    await native.acknowledgeUpload(transferId).catch(() => undefined);
  }

  async function listActiveUploadIds(): Promise<string[]> {
    if (!native?.listActiveUploadIds) return [];
    return await native.listActiveUploadIds().catch(() => []);
  }

  async function finishBackgroundEvents(): Promise<void> {
    if (!native?.finishBackgroundEvents) return;
    await native.finishBackgroundEvents().catch(() => undefined);
  }

  return {
    isSupported,
    subscribeComplete,
    uploadFile,
    uploadBytes,
    getUploadResult,
    attachUpload,
    cancelUpload,
    acknowledgeUpload,
    listActiveUploadIds,
    finishBackgroundEvents,
    isAppInForeground: () => getAppState() === 'active',
    subscribeAppStateChange: (listener: (state: string) => void) => addAppStateListener(listener),
  };
}

type NativeBackgroundUploadAdapter = ReturnType<typeof createNativeBackgroundUploadAdapter>;

let activeAdapter: NativeBackgroundUploadAdapter = createNativeBackgroundUploadAdapter({
  platform: 'unknown',
  native: null,
});

const delegatedCompleteListeners = new Set<(event: NativeBackgroundUploadOutcome) => void>();
let delegatedCompleteUnsub: (() => void) | null = null;

function rebindDelegatedCompleteListeners(): void {
  delegatedCompleteUnsub?.();
  delegatedCompleteUnsub = null;
  if (delegatedCompleteListeners.size === 0) return;
  delegatedCompleteUnsub = activeAdapter.subscribeComplete((event) => {
    for (const listener of delegatedCompleteListeners) {
      try {
        listener(event);
      } catch {
      }
    }
  });
}

export function configureNativeBackgroundUploadRuntime(deps: NativeBackgroundUploadDeps): void {
  activeAdapter = createNativeBackgroundUploadAdapter(deps);
  rebindDelegatedCompleteListeners();
}

export const isNativeBackgroundUploadSupported = () => activeAdapter.isSupported();
export const subscribeNativeBackgroundUploadComplete = (
  listener: (event: NativeBackgroundUploadOutcome) => void,
): (() => void) => {
  delegatedCompleteListeners.add(listener);
  if (!delegatedCompleteUnsub) rebindDelegatedCompleteListeners();
  return () => {
    delegatedCompleteListeners.delete(listener);
    if (delegatedCompleteListeners.size === 0) {
      delegatedCompleteUnsub?.();
      delegatedCompleteUnsub = null;
    }
  };
};
export const uploadFileInBackground: NativeBackgroundUploadAdapter['uploadFile'] = (...args) =>
  activeAdapter.uploadFile(...args);
export const uploadBytesInBackground: NativeBackgroundUploadAdapter['uploadBytes'] = (...args) =>
  activeAdapter.uploadBytes(...args);
export const getNativeBackgroundUploadResult: NativeBackgroundUploadAdapter['getUploadResult'] = (...args) =>
  activeAdapter.getUploadResult(...args);
export const attachNativeBackgroundUpload: NativeBackgroundUploadAdapter['attachUpload'] = (...args) =>
  activeAdapter.attachUpload(...args);
export const cancelNativeBackgroundUpload: NativeBackgroundUploadAdapter['cancelUpload'] = (...args) =>
  activeAdapter.cancelUpload(...args);
export const acknowledgeNativeBackgroundUpload: NativeBackgroundUploadAdapter['acknowledgeUpload'] = (...args) =>
  activeAdapter.acknowledgeUpload(...args);
export const listActiveNativeBackgroundUploadIds: NativeBackgroundUploadAdapter['listActiveUploadIds'] = () =>
  activeAdapter.listActiveUploadIds();
export const finishNativeBackgroundUploadEvents: NativeBackgroundUploadAdapter['finishBackgroundEvents'] = () =>
  activeAdapter.finishBackgroundEvents();
export const isAppInForeground = () => activeAdapter.isAppInForeground();
export const subscribeAppStateChange = (listener: (state: string) => void) =>
  activeAdapter.subscribeAppStateChange(listener);
export const createBackgroundUploadTransferId = defaultGenerateId;

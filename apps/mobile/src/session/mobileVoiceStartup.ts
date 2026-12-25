export type MobileVoiceRecordingPermission = {
  granted: boolean;
};

export type MobileVoicePermissionResult = 'granted' | 'denied' | 'cancelled';

type ResolveMobileVoiceRecordingPermissionOptions = {
  getPermission: () => Promise<MobileVoiceRecordingPermission>;
  requestPermission: () => Promise<MobileVoiceRecordingPermission>;
  isRequestCurrent: () => boolean;
  isAppActive: () => boolean;
  subscribeToAppState: (listener: (state: string) => void) => () => void;
  signal: AbortSignal;
  waitForAppActive: () => Promise<boolean>;
};

type MobileVoiceBackgroundState = {
  startupInFlight: boolean;
  recordingActive: boolean;
  hasController: boolean;
};

type WaitForMobileVoiceAppActiveOptions = {
  isAppActive: () => boolean;
  subscribe: (listener: (state: string) => void) => () => void;
  signal: AbortSignal;
};

export function waitForMobileVoiceAppActive(
  options: WaitForMobileVoiceAppActiveOptions,
): Promise<boolean> {
  if (options.isAppActive()) return Promise.resolve(true);
  if (options.signal.aborted) return Promise.resolve(false);

  return new Promise<boolean>((resolve) => {
    let unsubscribe: (() => void) | null = null;
    let settled = false;
    const finish = (active: boolean): void => {
      if (settled) return;
      settled = true;
      unsubscribe?.();
      options.signal.removeEventListener('abort', onAbort);
      resolve(active);
    };
    const onAbort = (): void => finish(false);

    options.signal.addEventListener('abort', onAbort, { once: true });
    const removeSubscription = options.subscribe((state) => {
      if (state === 'active') finish(true);
    });
    if (settled) {
      removeSubscription();
      return;
    }
    unsubscribe = removeSubscription;
    if (options.isAppActive()) finish(true);
    else if (options.signal.aborted) finish(false);
  });
}

export async function resolveMobileVoiceRecordingPermission(
  options: ResolveMobileVoiceRecordingPermissionOptions,
): Promise<MobileVoicePermissionResult> {
  if (
    options.signal.aborted
    || !options.isRequestCurrent()
    || !options.isAppActive()
  ) return 'cancelled';

  let backgroundedDuringPreflight = false;
  let removePreflightSubscription: (() => void) | null = options.subscribeToAppState((state) => {
    if (state === 'background') backgroundedDuringPreflight = true;
  });
  const stopObservingPreflight = (): void => {
    removePreflightSubscription?.();
    removePreflightSubscription = null;
  };
  const onAbort = (): void => stopObservingPreflight();
  options.signal.addEventListener('abort', onAbort, { once: true });
  let permission: MobileVoiceRecordingPermission;
  try {
    permission = await options.getPermission();
  } finally {
    stopObservingPreflight();
    options.signal.removeEventListener('abort', onAbort);
  }
  if (
    options.signal.aborted
    || !options.isRequestCurrent()
    || backgroundedDuringPreflight
    || !options.isAppActive()
  ) return 'cancelled';

  let openedSystemPrompt = false;
  if (!permission.granted) {
    openedSystemPrompt = true;
    permission = await options.requestPermission();
    if (options.signal.aborted || !options.isRequestCurrent()) return 'cancelled';
  }

  if (!permission.granted) return 'denied';
  if (!options.isAppActive()) {
    if (!openedSystemPrompt) return 'cancelled';
    const becameActive = await options.waitForAppActive();
    if (
      !becameActive
      || !options.isRequestCurrent()
      || !options.isAppActive()
    ) return 'cancelled';
  }
  return 'granted';
}

export function shouldCancelMobileVoiceForBackground(
  state: MobileVoiceBackgroundState,
): boolean {
  return state.startupInFlight || state.recordingActive || state.hasController;
}

export type PendingVoiceInputStartResult =
  | { ok: true; runId: string }
  | { ok: false; error: string };

export interface PendingVoiceInputRun {
  cancel: () => Promise<void>;
  claim: () => void;
}

export function trackPendingVoiceInputRun(
  startPromise: Promise<PendingVoiceInputStartResult>,
  cancelRun: (runId: string) => Promise<unknown> | void,
): PendingVoiceInputRun {
  let settledRunId: string | null = null;
  let cancelled = false;
  let claimed = false;
  let cancelPromise: Promise<void> | null = null;

  const dispatchCancel = (runId: string): Promise<void> => {
    if (cancelPromise) return cancelPromise;
    try {
      cancelPromise = Promise.resolve(cancelRun(runId)).then(() => undefined);
    } catch (error) {
      cancelPromise = Promise.reject(error);
    }
    return cancelPromise;
  };

  void startPromise.then(
    (result) => {
      if (!result.ok || claimed) return;
      settledRunId = result.runId;
      if (cancelled) {
        void dispatchCancel(result.runId).catch(() => undefined);
      }
    },
    () => undefined,
  );

  return {
    cancel: () => {
      if (claimed) return Promise.resolve();
      cancelled = true;
      if (!settledRunId) return Promise.resolve();
      return dispatchCancel(settledRunId);
    },
    claim: () => {
      claimed = true;
    },
  };
}

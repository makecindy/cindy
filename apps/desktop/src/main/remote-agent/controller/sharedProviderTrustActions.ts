type PersistTrustAction = () => Promise<void>;

export interface RegisteredSharedProviderTrustAction {
  run(): Promise<void>;
  dispose(): void;
}

const activeTrustActions = new Map<string, () => Promise<void>>();

export function registerSharedProviderTrustAction(
  requestId: string,
  persistTrust: PersistTrustAction,
): RegisteredSharedProviderTrustAction {
  let inFlight: Promise<void> | null = null;
  let succeeded = false;
  const run = (): Promise<void> => {
    if (succeeded) return Promise.resolve();
    if (inFlight) return inFlight;
    const attempt = Promise.resolve()
      .then(() => persistTrust())
      .then(
        () => {
          succeeded = true;
        },
        (error) => {
          if (inFlight === attempt) inFlight = null;
          throw error;
        },
      );
    inFlight = attempt;
    return attempt;
  };
  activeTrustActions.set(requestId, run);
  return {
    run,
    dispose() {
      if (activeTrustActions.get(requestId) === run) {
        activeTrustActions.delete(requestId);
      }
    },
  };
}

export function runRegisteredSharedProviderTrustAction(requestId: string): Promise<void> | null {
  const run = activeTrustActions.get(requestId);
  return run ? run() : null;
}

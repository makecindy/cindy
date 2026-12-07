import { withTransientRemoteRetry } from '@/device-link/remoteRetry';

type RetryOperation = <T>(operation: () => Promise<T>) => Promise<T>;

export interface TransientTopicSubscriptionRequest {
  identity: string;
  isStale(): boolean;
  reopenLink(): Promise<void>;
  subscribe(): Promise<void>;
}

export interface TransientTopicSubscriptionCoordinator {
  start(request: TransientTopicSubscriptionRequest): Promise<void>;
}

export function createTransientTopicSubscriptionCoordinator(
  retry: RetryOperation = withTransientRemoteRetry,
): TransientTopicSubscriptionCoordinator {
  const inFlight = new Map<string, {
    isStale(): boolean;
    task: Promise<void>;
  }>();

  return {
    start(request): Promise<void> {
      const current = inFlight.get(request.identity);
      if (current && !current.isStale()) return current.task;

      let subscribeAttempted = false;
      const task = retry(async () => {
        if (request.isStale()) return;
        if (subscribeAttempted) {
          await request.reopenLink();
          if (request.isStale()) return;
        }
        subscribeAttempted = true;
        await request.subscribe();
      }).catch(() => undefined);

      const entry = { isStale: request.isStale, task };
      inFlight.set(request.identity, entry);
      void task.finally(() => {
        if (inFlight.get(request.identity) === entry) {
          inFlight.delete(request.identity);
        }
      });
      return task;
    },
  };
}

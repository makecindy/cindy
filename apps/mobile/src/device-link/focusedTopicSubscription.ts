interface FocusedTopicSubscriptionParams {
  deviceId: string;
  owner: string;
  subscribe(owner: string, deviceId: string, topics: string[]): Promise<void>;
  topic: string;
  unsubscribe(owner: string, deviceId: string, topics: string[]): Promise<void>;
}

let nextFocusedTopicSubscriptionId = 0;

export function startFocusedTopicSubscription({
  deviceId,
  owner,
  subscribe,
  topic,
  unsubscribe,
}: FocusedTopicSubscriptionParams): () => void {
  const focusOwner = `${owner}:focus:${(nextFocusedTopicSubscriptionId += 1).toString(36)}`;
  const topics = [topic];
  let cleanupRequested = false;
  let subscribed = false;
  let postSubscribeCleanupSent = false;

  const sendCleanup = (afterSubscribe: boolean): void => {
    if (afterSubscribe) postSubscribeCleanupSent = true;
    void unsubscribe(focusOwner, deviceId, topics).catch(() => undefined);
  };

  void subscribe(focusOwner, deviceId, topics)
    .then(() => {
      subscribed = true;
      if (cleanupRequested && !postSubscribeCleanupSent) sendCleanup(true);
    })
    .catch(() => {
      if (cleanupRequested && !postSubscribeCleanupSent) sendCleanup(true);
    });

  return () => {
    if (cleanupRequested) return;
    cleanupRequested = true;
    sendCleanup(subscribed);
  };
}

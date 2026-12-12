export interface ConversationShareAssetGate {
  markReady(asset: string): void;
  markFailed(asset: string): void;
  waitUntilSettled(): Promise<void>;
  finish(): ReadonlySet<string>;
}

export function createConversationShareAssetGate(
  keys: readonly string[],
): ConversationShareAssetGate {
  const pending = new Set(keys);
  const ready = new Set<string>();
  let finished = false;
  let resolveSettled = () => {};
  const settled = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });
  const mark = (asset: string, success: boolean) => {
    if (finished || !pending.delete(asset)) return;
    if (success) ready.add(asset);
    if (pending.size === 0) resolveSettled();
  };
  if (pending.size === 0) resolveSettled();

  return {
    markReady: (asset) => mark(asset, true),
    markFailed: (asset) => mark(asset, false),
    waitUntilSettled: () => settled,
    finish() {
      finished = true;
      resolveSettled();
      return ready;
    },
  };
}

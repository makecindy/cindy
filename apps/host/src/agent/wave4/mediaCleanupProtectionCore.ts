type Check = () => void;

export interface QueueProtection {
  revision: number;
  pending: number;
  failed: boolean;
  texts: readonly string[];
}

export interface CleanupProtectionPorts {
  current: Check;
  queued(): Promise<readonly string[]>;
  drafts(): readonly string[];
  deliveries(): readonly string[];
  queue(): QueueProtection;
  hashes(texts: readonly string[]): Iterable<string>;
}

function changed(): never {
  throw new Error('[PRECONDITION_FAILED] Media protection changed during cleanup');
}

export function createCleanupProtection(ports: CleanupProtectionPorts) {
  return async (urls: readonly string[]) => {
    ports.current();
    const before = ports.queue();
    const pending = [...ports.deliveries()];
    const deliveries = JSON.stringify(pending);
    const queued = await ports.queued();
    ports.current();
    const drafts = ports.drafts();
    const draftKey = JSON.stringify(drafts);
    const live = new Set(ports.hashes([...urls, ...queued, ...drafts, ...pending, ...before.texts]));
    const settled = () => {
      const now = ports.queue();
      return now.pending === 0 && !now.failed && now.revision === before.revision &&
        [...ports.hashes(now.texts)].every(hash => live.has(hash)) && JSON.stringify(ports.deliveries()) === deliveries &&
        JSON.stringify(ports.drafts()) === draftKey;
    };
    const complete = before.pending === 0 && !before.failed && settled();
    return {
      live, complete,
      assertCurrent() {
        ports.current();
        if (!settled()) changed();
      },
    };
  };
}

import type { FileDownloadActivity } from './fileDownloadStore';

export interface ContinuedWork {
  update(title: string, subtitle: string, completed: number, total: number): void;
  end(success: boolean): void;
}

export interface FileDownloadBackgroundDeps {
  isBackground(): boolean;
  hold(): () => void;
  beginContinued?(title: string, subtitle: string, onExpired: () => void): Promise<ContinuedWork | null>;
  beginShort(onExpiring: () => void): Promise<{ granted: boolean; end(): void }>;
  describe(activity: FileDownloadActivity): { title: string; subtitle: string };
}

export const CONTINUED_WORK_DELAY_MS = 1_500;

export function createFileDownloadBackground(deps: FileDownloadBackgroundDeps) {
  let activity: FileDownloadActivity | null = null;
  let generation = { success: true };
  let continued: ContinuedWork | null = null;
  let requested = false;
  let delay: ReturnType<typeof setTimeout> | null = null;
  let short: { end(): void } | null = null;
  let shortPending: typeof generation | null = null;
  let releaseHold: (() => void) | null = null;

  const drop = () => {
    releaseHold?.();
    releaseHold = null;
    short?.end();
    short = null;
  };
  const keepRunning = () => {
    if (!activity || !deps.isBackground() || releaseHold) return;
    if (continued) {
      releaseHold = deps.hold();
      return;
    }
    if (shortPending === generation) return;
    const captured = generation;
    shortPending = captured;
    let expired = false;
    void deps.beginShort(() => {
      expired = true;
      if (captured === generation) drop();
    }).catch(() => null).then(lease => {
      if (shortPending === captured) shortPending = null;
      if (!lease?.granted) return;
      if (expired || captured !== generation || !activity || !deps.isBackground() || releaseHold) {
        lease.end();
        return;
      }
      short = lease;
      releaseHold = deps.hold();
    });
  };
  const requestContinued = (fromBackground = false) => {
    delay = null;
    if (!activity || !deps.beginContinued || requested || continued || (!fromBackground && deps.isBackground())) return;
    requested = true;
    const captured = generation;
    const { title, subtitle } = deps.describe(activity);
    let work: ContinuedWork | null = null;
    void deps.beginContinued(title, subtitle, () => {
      if (!work || continued !== work) return;
      continued = null;
      drop();
    }).catch(() => null).then(granted => {
      if (captured === generation) requested = false;
      if (!granted) return;
      if (captured !== generation || !activity) {
        granted.end(captured.success);
        return;
      }
      work = continued = granted;
      report();
      if (short) {
        short.end();
        short = null;
      }
      keepRunning();
    });
  };
  const report = () => {
    if (!activity || !continued) return;
    const { title, subtitle } = deps.describe(activity);
    continued.update(title, subtitle, activity.loaded, activity.total);
  };

  function prepareForBackground() {
    if (!delay) return;
    clearTimeout(delay);
    requestContinued(true);
  }

  return {
    prepareForBackground,
    setActivity(next: FileDownloadActivity | null, success = true) {
      const started = !activity && !!next;
      activity = next;
      if (!next) {
        generation.success = success;
        generation = { success: true };
        requested = false;
        if (delay) clearTimeout(delay);
        delay = null;
        continued?.end(success);
        continued = null;
        drop();
        return;
      }
      if (started) delay = setTimeout(() => requestContinued(), CONTINUED_WORK_DELAY_MS);
      report();
      if (started) keepRunning();
    },
    setBackground(background: boolean) {
      if (background) {
        prepareForBackground();
        keepRunning();
      } else {
        drop();
        if (activity && !continued && !delay) delay = setTimeout(() => requestContinued(), CONTINUED_WORK_DELAY_MS);
      }
    },
  };
}

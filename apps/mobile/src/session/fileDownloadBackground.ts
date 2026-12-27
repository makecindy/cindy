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
  let generation = 0;
  let continued: ContinuedWork | null = null;
  let requested = false;
  let delay: ReturnType<typeof setTimeout> | null = null;
  let short: { end(): void } | null = null;
  let shortPending = false;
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
    if (shortPending) return;
    shortPending = true;
    const captured = generation;
    void deps.beginShort(drop).catch(() => null).then(lease => {
      shortPending = false;
      if (!lease?.granted) return;
      if (captured !== generation || !activity || !deps.isBackground() || releaseHold) {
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
        granted.end(true);
        return;
      }
      work = continued = granted;
      report();
      // A short lease taken while this request was pending is replaced: its expiry must not drop the transfer holds.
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

  return {
    setActivity(next: FileDownloadActivity | null) {
      const started = !activity && !!next;
      activity = next;
      if (!next) {
        generation += 1;
        requested = false;
        if (delay) clearTimeout(delay);
        delay = null;
        continued?.end(true);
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
        // Leaving the app inside the start delay still asks for continued work right away instead of losing it.
        if (delay) {
          clearTimeout(delay);
          requestContinued(true);
        }
        keepRunning();
      } else {
        drop();
        if (activity && !continued && !delay) delay = setTimeout(() => requestContinued(), CONTINUED_WORK_DELAY_MS);
      }
    },
  };
}

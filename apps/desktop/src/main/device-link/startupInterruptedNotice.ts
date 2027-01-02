import { randomUUID } from 'node:crypto';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { createLogger } from '../logger.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { retireMobileNotification } from './notificationDismissalHost.js';
import type { StartupInterruptedActivity, StartupInterruptedTask } from './taskActivity.js';

const NOTICE_WINDOW_MS = 180_000;
const NOTICE_READ_TIMEOUT_MS = 2_000;
const RETENTION_MS = 30 * 86_400_000;
const MAX_NOTICES = 256;

interface Notice {
  id: string;
  interruptions: string[];
  retiredAt?: number;
}

const storage = createOverrideSettingsFile<{ notices: Notice[] }>({
  filePath: () => ownerScopedUserDataPath('startup-interrupted-notices.json'),
  scopeKey: activeOwnerScopeKey,
  defaults: () => ({ notices: [] }),
  normalize: value => ({ notices: Array.isArray((value as { notices?: unknown } | null)?.notices)
    ? (value as { notices: Notice[] }).notices.filter(item => item && typeof item.id === 'string'
      && (item.retiredAt === undefined || Number.isFinite(item.retiredAt)) && Array.isArray(item.interruptions)) : [] }),
  preserveUnreadableFile: true,
  maxBytes: 2 * 1024 * 1024,
  log: createLogger('startup-interrupted-notice'),
  label: 'startup interrupted notices',
  logLoadedValue: false,
  logReadErrorDetails: false,
});

type FinishNotice = (activity: StartupInterruptedActivity, eligible: (task: StartupInterruptedTask) => boolean) => void;

function readStoredNotices(): Notice[] | null {
  try {
    return storage.readStrict({ logFailure: true }).notices;
  } catch {
    return null;
  }
}

export function createStartupInterruptedNotice(
  send: (id: string, tasks: readonly StartupInterruptedTask[]) => boolean | void,
  refresh: (account: string, finish: FinishNotice) => void | Promise<void>,
  read: () => Notice[] | null = readStoredNotices,
  save = (notices: Notice[]) => storage.writePatch({ notices }),
  retire = retireMobileNotification,
) {
  const boots = new Map<string, { deadline: number; closed: boolean; timer?: ReturnType<typeof setTimeout> }>();
  const pendingNotices = new Map<string, Notice[]>();
  function reconcile(
    account: string,
    activity: StartupInterruptedActivity,
    eligible?: Parameters<FinishNotice>[1],
    onSent?: () => void,
  ): boolean {
    const now = Date.now();
    const unresolved = activity.unresolved && new Set(activity.unresolved);
    const stored = read();
    if (stored === null) {
      return Boolean(eligible && !activity.tasks.some(task => eligible(task) && task.interruptions.length > 0));
    }
    const storedIds = new Set(stored.map(item => item.id));
    const pending = (pendingNotices.get(account) ?? []).filter(item => !storedIds.has(item.id));
    const pendingIds = new Set(pending.map(item => item.id));
    if (pending.length === 0) pendingNotices.delete(account);
    const merged = pending.length ? [...stored, ...pending] : stored;
    let dirty = pending.length > 0;
    const notices = merged
      .filter(notice => notice.retiredAt === undefined || now - notice.retiredAt < RETENTION_MS)
      .map(notice => {
        if (!unresolved || notice.retiredAt !== undefined || notice.interruptions.some(key => unresolved.has(key))) {
          return notice;
        }
        retire(notice.id);
        dirty = true;
        return { ...notice, retiredAt: now };
      });
    if (pendingIds.size > 0) {
      const updatedPending = notices.filter(notice => pendingIds.has(notice.id));
      if (updatedPending.length > 0) pendingNotices.set(account, updatedPending);
      else pendingNotices.delete(account);
    }
    if (dirty || notices.length !== stored.length) {
      save(notices);
      pendingNotices.delete(account);
    }
    if (!eligible || notices.length >= MAX_NOTICES) return true;
    const seen = new Set(notices.flatMap(notice => notice.interruptions));
    const unseen = (task: StartupInterruptedTask) => task.interruptions.map(key => JSON.stringify(key)).filter(key => !seen.has(key));
    const tasks = activity.tasks.filter(task => eligible(task) && unseen(task).length);
    if (!tasks.length) return true;
    const id = randomUUID();
    const keys = tasks.flatMap(unseen);
    if (send(id, tasks) === false) return false;
    const created: Notice = { id, interruptions: keys };
    pendingNotices.set(account, [...(pendingNotices.get(account) ?? []), created]);
    onSent?.();
    save([...notices, created]);
    pendingNotices.delete(account);
    return true;
  }
  return {
    online(account: string | null = '') {
      if (account === null || boots.has(account)) return;
      const boot = { deadline: Date.now() + NOTICE_WINDOW_MS, closed: false };
      const timer = setTimeout(() => {
        boot.closed = true;
        void Promise.resolve().then(() => refresh(account, (activity, eligible) => {
          if (activity.unresolved !== null && Date.now() < boot.deadline + NOTICE_READ_TIMEOUT_MS) reconcile(account, activity, eligible);
        })).catch(() => undefined);
      }, NOTICE_WINDOW_MS);
      timer.unref?.();
      boots.set(account, Object.assign(boot, { timer }));
    },
    dispose() { for (const boot of boots.values()) clearTimeout(boot.timer); },
    update(activity: StartupInterruptedActivity, eligible: Parameters<FinishNotice>[1], account = '') {
      const boot = boots.get(account);
      if (!boot) return;
      const ready = !boot.closed && Date.now() < boot.deadline && !activity.waiting;
      const closeBoot = () => {
        if (ready) {
          boot.closed = true;
          clearTimeout(boot.timer);
        }
      };
      const settled = reconcile(account, activity, ready ? eligible : undefined, closeBoot);
      if (ready && settled) closeBoot();
    },
  };
}

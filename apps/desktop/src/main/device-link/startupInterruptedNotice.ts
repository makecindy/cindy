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

export function createStartupInterruptedNotice(
  send: (id: string, tasks: readonly StartupInterruptedTask[]) => boolean | void,
  refresh: (account: string, finish: FinishNotice) => void | Promise<void>,
  read = () => storage.read().notices,
  save = (notices: Notice[]) => storage.writePatch({ notices }),
  retire = retireMobileNotification,
) {
  const boots = new Map<string, { deadline: number; closed: boolean; timer?: ReturnType<typeof setTimeout> }>();
  const sentInProcess = new Map<string, Set<string>>();
  function reconcile(
    account: string,
    activity: StartupInterruptedActivity,
    eligible?: Parameters<FinishNotice>[1],
    onSent?: () => void,
  ): boolean {
    const now = Date.now();
    const unresolved = activity.unresolved && new Set(activity.unresolved);
    const stored = read();
    let dirty = false;
    const notices = stored.filter(notice => notice.retiredAt === undefined || now - notice.retiredAt < RETENTION_MS).map(notice => {
      if (!unresolved || notice.retiredAt !== undefined || notice.interruptions.some(key => unresolved.has(key))) return notice;
      retire(notice.id);
      dirty = true;
      return { ...notice, retiredAt: now };
    });
    if (dirty || notices.length !== stored.length) save(notices);
    if (!eligible || notices.length >= MAX_NOTICES) return true;
    const seen = new Set(notices.flatMap(notice => notice.interruptions));
    for (const key of sentInProcess.get(account) ?? []) seen.add(key);
    const unseen = (task: StartupInterruptedTask) => task.interruptions.map(key => JSON.stringify(key)).filter(key => !seen.has(key));
    const tasks = activity.tasks.filter(task => eligible(task) && unseen(task).length);
    if (!tasks.length) return true;
    const id = randomUUID();
    const keys = tasks.flatMap(unseen);
    if (send(id, tasks) === false) return false;
    let accountSent = sentInProcess.get(account);
    if (!accountSent) {
      accountSent = new Set();
      sentInProcess.set(account, accountSent);
    }
    for (const key of keys) accountSent.add(key);
    onSent?.();
    save([...notices, { id, interruptions: keys }]);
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

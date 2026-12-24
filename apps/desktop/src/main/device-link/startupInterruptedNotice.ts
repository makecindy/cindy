import { randomUUID } from 'node:crypto';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { createLogger } from '../logger.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { retireMobileNotification } from './notificationDismissalHost.js';
import type { StartupInterruptedActivity, StartupInterruptedTask } from './taskActivity.js';

const NOTICE_WINDOW_MS = 180_000;
const NOTICE_READ_TIMEOUT_MS = 2_000;
const RETENTION_MS = 30 * 86_400_000;

interface Notice {
  id: string;
  interruptions: string[];
  createdAt: number;
  retired?: boolean;
}

const storage = createOverrideSettingsFile<{ notices: Notice[] }>({
  filePath: () => ownerScopedUserDataPath('startup-interrupted-notices.json'),
  scopeKey: activeOwnerScopeKey,
  defaults: () => ({ notices: [] }),
  normalize: value => ({ notices: Array.isArray((value as { notices?: unknown } | null)?.notices)
    ? (value as { notices: Notice[] }).notices.filter(item => item && typeof item.id === 'string'
      && Number.isFinite(item.createdAt) && Array.isArray(item.interruptions)) : [] }),
  preserveUnreadableFile: true,
  maxBytes: 2 * 1024 * 1024,
  log: createLogger('startup-interrupted-notice'),
  label: 'startup interrupted notices',
  logLoadedValue: false,
  logReadErrorDetails: false,
});

export function createStartupInterruptedNotice(
  send: (id: string, tasks: readonly StartupInterruptedTask[]) => void,
  refresh: (account: string) => void | Promise<void>,
  read = () => storage.read().notices,
  save = (notices: Notice[]) => storage.writePatch({ notices }),
  retire = retireMobileNotification,
) {
  const boots = new Map<string, { deadline: number; closed: boolean; timer?: ReturnType<typeof setTimeout> }>();
  return {
    online(account: string | null = '') {
      if (account === null || boots.has(account)) return;
      const boot = { deadline: Date.now() + NOTICE_WINDOW_MS, closed: false };
      const timer = setTimeout(() => {
        let timeout: ReturnType<typeof setTimeout> | undefined;
        const limit = new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error('Startup notice read timed out')), NOTICE_READ_TIMEOUT_MS);
          timeout.unref?.();
        });
        void Promise.race([Promise.resolve().then(() => refresh(account)), limit])
          .catch(() => { boot.closed = true; })
          .finally(() => clearTimeout(timeout));
      }, NOTICE_WINDOW_MS);
      timer.unref?.();
      boots.set(account, Object.assign(boot, { timer }));
    },
    dispose() { for (const boot of boots.values()) clearTimeout(boot.timer); },
    update(activity: StartupInterruptedActivity, eligible: (task: StartupInterruptedTask) => boolean, account = '') {
      const boot = boots.get(account);
      if (!boot) return;
      const now = Date.now();
      const unresolved = activity.unresolved && new Set(activity.unresolved);
      let dirty = false;
      const stored = read();
      const notices = stored.filter(notice => now - notice.createdAt < RETENTION_MS).map(notice => {
        if (!unresolved || notice.retired || notice.interruptions.some(key => unresolved.has(key))) return notice;
        retire(notice.id);
        dirty = true;
        return { ...notice, retired: true };
      });
      if (dirty || notices.length !== stored.length) save(notices);
      if (boot.closed || (activity.waiting && now < boot.deadline)) return;
      boot.closed = true;
      clearTimeout(boot.timer);
      const seen = new Set(notices.flatMap(notice => notice.interruptions));
      const tasks = activity.tasks.filter(task => eligible(task) && task.interruptions.some(key => !seen.has(key)));
      if (!tasks.length) return;
      const id = randomUUID();
      const interruptions = tasks.flatMap(task => task.interruptions).filter(key => !seen.has(key));
      save([...notices, { id, interruptions, createdAt: now }]);
      send(id, tasks);
    },
  };
}

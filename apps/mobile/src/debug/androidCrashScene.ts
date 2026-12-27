import { crashObservationTime } from './androidCrashWork';

const actions = new Map([
  ['/', 'home'], ['/(auth)/login', 'auth'], ['/settings', 'settings'], ['/plugins', 'plugins'],
  ['/sessions/new', 'session'], ['/sessions/[sessionId]', 'session'],
  ['/devices/desktop/[deviceId]', 'desktop'], ['/resources/[collectionId]', 'resource'],
  ['/resources/[collectionId]/[resourceId]', 'resource'], ['/companions/groups/[groupId]', 'companion'],
  ['/companions/direct/[threadId]', 'companion'], ['/companions/cloud/[actorId]', 'companion'],
]);

function append(history: string[], value: string, limit: number) {
  if (history[history.length - 1] === value) return;
  history.push(value);
  if (history.length > limit) history.shift();
}

export function createCrashSceneSampler(write: (states: string, actions: string, backgroundMs?: number) => void) {
  const states: string[] = [];
  const recent: string[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let last = -Infinity;
  let backgroundAt: number | undefined;
  let workDue = false;
  let changeDue = false;

  function sample() {
    clearTimeout(timer);
    timer = undefined;
    changeDue = workDue = false;
    last = Date.now();
    const now = backgroundAt === undefined ? undefined : crashObservationTime();
    if (backgroundAt === undefined || now === undefined || now < backgroundAt) write(states.join('>'), recent.join('>'));
    else write(states.join('>'), recent.join('>'), Math.floor(now - backgroundAt));
    if (states[states.length - 1] === 'active') timer = setTimeout(sample, 30_000);
  }

  function reset() {
    clearTimeout(timer);
    timer = undefined;
    changeDue = workDue = false;
    backgroundAt = undefined;
    states.length = 0;
    recent.length = 0;
    last = -Infinity;
    write('', '');
  }

  return {
    work(linkStopped = false) {
      if (!states.length) return;
      const elapsed = Date.now() - last;
      const active = states[states.length - 1] === 'active';
      if (!active && (linkStopped || elapsed >= 10_000 || elapsed < 0)) return sample();
      if (workDue || changeDue) return;
      const delay = Math.max(0, 10_000 - elapsed);
      if (timer && !active) return;
      workDue = true;
      clearTimeout(timer);
      timer = setTimeout(sample, delay);
    },
    observe(state: string, route: string | null) {
      const next = ['active', 'inactive', 'background'].includes(state) ? state : 'unknown';
      const action = actions.get(route ?? '') ?? 'other';
      const changed = states[states.length - 1] !== next;
      if (!changed && recent[recent.length - 1] === action) return;
      if (changed) backgroundAt = next === 'background' ? crashObservationTime() : undefined;
      append(states, next, 3);
      append(recent, action, 4);
      const elapsed = Date.now() - last;
      const delay = (changed ? 1000 : 5000) - elapsed;
      if (delay <= 0 || elapsed < 0 || (changed && next !== 'active')) sample();
      else {
        clearTimeout(timer);
        changeDue = true;
        timer = setTimeout(sample, delay);
      }
    },
    reset,
  };
}

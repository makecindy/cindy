const STORAGE_KEY = 'cc-agent.workdirBrowse.openTabs.v1';
const MAX_WORKDIRS = 100;
const MAX_TABS_PER_WORKDIR = 200;

type Bag = Record<string, string[]>;
type Listener = (workdir: string) => void;

const cache = new Map<string, string[]>();
const listeners = new Set<Listener>();
let bagLoaded = false;
let bagInMem: Bag = {};

function loadBag(): Bag {
  if (bagLoaded) return bagInMem;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const out: Bag = {};
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (Array.isArray(v) && v.every((x) => typeof x === 'string')) {
            out[k] = v as string[];
          }
        }
        bagInMem = out;
      }
    }
  } catch {
    bagInMem = {};
  }
  bagLoaded = true;
  return bagInMem;
}

function saveBag(): void {
  try {
    const keys = Object.keys(bagInMem);
    if (keys.length > MAX_WORKDIRS) {
      const evict = keys.sort().slice(0, keys.length - MAX_WORKDIRS);
      for (const k of evict) delete bagInMem[k];
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(bagInMem));
  } catch {
  }
}

function notify(workdir: string): void {
  for (const l of listeners) l(workdir);
}

function commit(workdir: string, tabs: string[]): void {
  const capped = tabs.slice(0, MAX_TABS_PER_WORKDIR);
  cache.set(workdir, capped);
  loadBag();
  bagInMem[workdir] = capped;
  saveBag();
  notify(workdir);
}

export function getTabs(workdir: string): string[] {
  if (!workdir) return [];
  const cached = cache.get(workdir);
  if (cached) return cached;
  const bag = loadBag();
  const tabs = bag[workdir] ?? [];
  cache.set(workdir, tabs);
  return tabs;
}

export function addTab(workdir: string, relPath: string): boolean {
  if (!workdir || !relPath) return false;
  const tabs = getTabs(workdir);
  if (tabs.includes(relPath)) return false;
  commit(workdir, [...tabs, relPath]);
  return true;
}

export function removeTab(workdir: string, relPath: string): boolean {
  if (!workdir || !relPath) return false;
  const tabs = getTabs(workdir);
  const idx = tabs.indexOf(relPath);
  if (idx === -1) return false;
  const next = [...tabs];
  next.splice(idx, 1);
  commit(workdir, next);
  return true;
}

export function closeTabs(workdir: string, paths: readonly string[]): string[] {
  if (!workdir || paths.length === 0) return [];
  const tabs = getTabs(workdir);
  if (tabs.length === 0) return [];
  const toClose = new Set(paths);
  const next = tabs.filter((p) => !toClose.has(p));
  if (next.length === tabs.length) return [];
  commit(workdir, next);
  return tabs.filter((p) => toClose.has(p));
}

export function reorderTabs(workdir: string, fromIdx: number, toIdx: number): void {
  if (!workdir) return;
  const tabs = getTabs(workdir);
  if (fromIdx < 0 || fromIdx >= tabs.length) return;
  const clamped = Math.max(0, Math.min(toIdx, tabs.length - 1));
  if (fromIdx === clamped) return;
  const next = [...tabs];
  const [moved] = next.splice(fromIdx, 1);
  next.splice(clamped, 0, moved);
  commit(workdir, next);
}

export function renameTabPrefix(workdir: string, fromRel: string, toRel: string): boolean {
  if (!workdir || !fromRel || !toRel || fromRel === toRel) return false;
  const tabs = getTabs(workdir);
  let changed = false;
  const next = tabs.map((t) => {
    if (t === fromRel) {
      changed = true;
      return toRel;
    }
    const prefix = `${fromRel}/`;
    if (t.startsWith(prefix)) {
      changed = true;
      return `${toRel}/${t.slice(prefix.length)}`;
    }
    return t;
  });
  if (!changed) return false;
  commit(workdir, next);
  return true;
}

export function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

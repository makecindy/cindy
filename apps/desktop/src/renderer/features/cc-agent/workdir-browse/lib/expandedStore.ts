const STORAGE_KEY = 'cc-agent.workdirBrowse.expandedFolders.v1';
const MAX_PATHS_PER_WORKDIR = 200;
const MAX_WORKDIRS = 100;

type Bag = Record<string, string[]>;

function loadBag(): Bag {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Bag;
    }
    return {};
  } catch {
    return {};
  }
}

function saveBag(bag: Bag): void {
  try {
    const keys = Object.keys(bag);
    if (keys.length > MAX_WORKDIRS) {
      const evict = keys.sort().slice(0, keys.length - MAX_WORKDIRS);
      for (const k of evict) delete bag[k];
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(bag));
  } catch {
  }
}

export interface ExpandedScopeOptions {
  showIgnoredDirs?: boolean;
}

const REVEAL_SCOPE_SUFFIX = '\u0000reveal';

function expandedScopeKey(workdir: string, opts: ExpandedScopeOptions): string {
  return opts.showIgnoredDirs ? `${workdir}${REVEAL_SCOPE_SUFFIX}` : workdir;
}

export function loadExpandedSet(
  workdir: string,
  opts: ExpandedScopeOptions = {},
): Set<string> {
  const bag = loadBag();
  const list = bag[expandedScopeKey(workdir, opts)];
  if (!Array.isArray(list)) return new Set();
  return new Set(list.filter((s): s is string => typeof s === 'string'));
}

export function saveExpandedSet(
  workdir: string,
  expanded: Set<string>,
  opts: ExpandedScopeOptions = {},
): void {
  const bag = loadBag();
  const key = expandedScopeKey(workdir, opts);
  const list = [...expanded];
  const filtered = list.filter((p) => p !== '');
  if (filtered.length === 0) {
    delete bag[key];
  } else {
    bag[key] = filtered.slice(0, MAX_PATHS_PER_WORKDIR);
  }
  saveBag(bag);
}

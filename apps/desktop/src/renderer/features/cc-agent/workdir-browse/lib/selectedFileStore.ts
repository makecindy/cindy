const STORAGE_KEY = 'cc-agent.workdirBrowse.selectedFile.v1';
const MAX_WORKDIRS = 100;

type Bag = Record<string, string>;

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

export function loadSelectedFile(workdir: string): string | null {
  const bag = loadBag();
  const v = bag[workdir];
  return typeof v === 'string' && v.length > 0 ? v : null;
}

export function saveSelectedFile(workdir: string, relPath: string | null): void {
  const bag = loadBag();
  if (!relPath) {
    delete bag[workdir];
  } else {
    bag[workdir] = relPath;
  }
  saveBag(bag);
}

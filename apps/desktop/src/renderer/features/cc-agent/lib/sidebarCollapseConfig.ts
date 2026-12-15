const PROJECT_SESSION_LIMIT_KEY = 'sidebar.collapse.projectSessionLimit';
const DIALOGUE_LIMIT_KEY = 'sidebar.collapse.dialogueLimit';
const PROJECT_LIMIT_KEY = 'sidebar.collapse.projectLimit';

export const DEFAULT_PROJECT_SESSION_COLLAPSE_LIMIT = 5;
export const DEFAULT_DIALOGUE_COLLAPSE_LIMIT = 10;
export const DEFAULT_PROJECT_COLLAPSE_LIMIT = 20;

function readLimit(key: string, fallback: number): number {
  try {
    const raw = localStorage.getItem(key);
    if (raw == null) return fallback;
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  } catch {
    return fallback;
  }
}

export function getProjectSessionCollapseLimit(): number {
  return readLimit(PROJECT_SESSION_LIMIT_KEY, DEFAULT_PROJECT_SESSION_COLLAPSE_LIMIT);
}

export function getDialogueCollapseLimit(): number {
  return readLimit(DIALOGUE_LIMIT_KEY, DEFAULT_DIALOGUE_COLLAPSE_LIMIT);
}

export function getProjectCollapseLimit(): number {
  return readLimit(PROJECT_LIMIT_KEY, DEFAULT_PROJECT_COLLAPSE_LIMIT);
}

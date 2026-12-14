export type ChangeSource = 'staged' | 'unstaged';

export interface ChangeSelection {
  source: ChangeSource;
  path: string;
}

export const CHANGES_VIEW_PARAM = 'view';
export const CHANGES_VIEW_VALUE = 'changes';
const CHANGE_PARAM = 'change';

function isChangeSource(value: string): value is ChangeSource {
  return value === 'staged' || value === 'unstaged';
}

export function isChangesView(params: URLSearchParams): boolean {
  return params.get(CHANGES_VIEW_PARAM) === CHANGES_VIEW_VALUE;
}

export function parseChangeSelection(raw: string | null): ChangeSelection | null {
  if (!raw) return null;
  const separator = raw.indexOf(':');
  if (separator <= 0) return null;
  const source = raw.slice(0, separator);
  if (!isChangeSource(source)) return null;
  let path: string;
  try {
    path = decodeURIComponent(raw.slice(separator + 1));
  } catch {
    return null;
  }
  return path ? { source, path } : null;
}

export function readChangeSelection(params: URLSearchParams): ChangeSelection | null {
  return isChangesView(params) ? parseChangeSelection(params.get(CHANGE_PARAM)) : null;
}

export function changeSelectionKey(selection: ChangeSelection): string {
  return `${selection.source}:${selection.path}`;
}

function withChangesView(params: URLSearchParams): URLSearchParams {
  const next = new URLSearchParams(params);
  next.set(CHANGES_VIEW_PARAM, CHANGES_VIEW_VALUE);
  return next;
}

export function enterChangesView(params: URLSearchParams): URLSearchParams {
  const next = withChangesView(params);
  next.delete(CHANGE_PARAM);
  return next;
}

export function selectChange(params: URLSearchParams, selection: ChangeSelection): URLSearchParams {
  const next = withChangesView(params);
  next.set(CHANGE_PARAM, `${selection.source}:${encodeURIComponent(selection.path)}`);
  return next;
}

export function clearChangeSelection(params: URLSearchParams): URLSearchParams {
  const next = new URLSearchParams(params);
  next.delete(CHANGE_PARAM);
  return next;
}

export function exitChangesView(params: URLSearchParams): URLSearchParams {
  const next = new URLSearchParams(params);
  next.delete(CHANGES_VIEW_PARAM);
  next.delete(CHANGE_PARAM);
  return next;
}

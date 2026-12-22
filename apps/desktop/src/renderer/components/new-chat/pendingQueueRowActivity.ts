export interface PendingQueueRowActivityState {
  hoveredClientId: string | null;
  focusedClientId: string | null;
}

export const emptyPendingQueueRowActivityState: PendingQueueRowActivityState = {
  hoveredClientId: null,
  focusedClientId: null,
};

export function activatePendingQueueRowHover(
  state: PendingQueueRowActivityState,
  clientId: string,
  editingClientId: string | null,
): PendingQueueRowActivityState {
  if (editingClientId !== null || state.hoveredClientId === clientId) return state;
  return { ...state, hoveredClientId: clientId };
}

export function deactivatePendingQueueRowHover(
  state: PendingQueueRowActivityState,
  clientId: string,
): PendingQueueRowActivityState {
  if (state.hoveredClientId !== clientId) return state;
  return { ...state, hoveredClientId: null };
}

export function activatePendingQueueRowFocus(
  state: PendingQueueRowActivityState,
  clientId: string,
): PendingQueueRowActivityState {
  if (state.focusedClientId === clientId) return state;
  return { ...state, focusedClientId: clientId };
}

export function deactivatePendingQueueRowFocus(
  state: PendingQueueRowActivityState,
  clientId: string,
): PendingQueueRowActivityState {
  if (state.focusedClientId !== clientId) return state;
  return { ...state, focusedClientId: null };
}

export function isPendingQueueRowActive(
  state: PendingQueueRowActivityState,
  clientId: string,
): boolean {
  return state.hoveredClientId === clientId || state.focusedClientId === clientId;
}

export type PendingQueueBodyTipTarget = string | null;

export interface PendingQueueBodyTipRow {
  clientId: string;
  syntheticTrigger: boolean;
  editing: boolean;
  dragActive: boolean;
}

export function isPendingQueueBodyTipOpen(
  target: PendingQueueBodyTipTarget,
  revealed: PendingQueueBodyTipTarget,
  row: PendingQueueBodyTipRow,
): boolean {
  if (target === null || target !== revealed || target !== row.clientId) return false;
  return !row.syntheticTrigger && !row.editing && !row.dragActive;
}

export function prunePendingQueueRowActivity(
  state: PendingQueueRowActivityState,
  validClientIds: readonly string[],
): PendingQueueRowActivityState {
  const hasHovered =
    state.hoveredClientId === null || validClientIds.includes(state.hoveredClientId);
  const hasFocused =
    state.focusedClientId === null || validClientIds.includes(state.focusedClientId);
  if (hasHovered && hasFocused) return state;
  return {
    hoveredClientId: hasHovered ? state.hoveredClientId : null,
    focusedClientId: hasFocused ? state.focusedClientId : null,
  };
}

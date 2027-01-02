export type RailPanelSection = 'projects' | 'dialogues' | 'teammates' | 'sharedTasks';

export interface RailPanelAnchor {
  right: number;
  top: number;
}

export interface RailPanelState {
  openSection: RailPanelSection | null;
  anchor: RailPanelAnchor | null;
  anchorEl: HTMLElement | null;
  openedViaKeyboard: boolean;
  openProjectKey: string | null;
  projectOpenedViaKeyboard: boolean;
  projectAnchor: RailPanelAnchor | null;
  lampScope: RailLampScope | null;
}

export interface RailLampSession {
  id: string;
  deviceLinkDeviceId?: string | null;
}

export interface RailLampScope {
  projectSessions: readonly RailLampSession[];
  dialogueSessions: readonly RailLampSession[];
}

export const RAIL_PANEL_CLOSE_GRACE_MS = 120;

const CLOSED_FIELDS = {
  openSection: null,
  anchor: null,
  anchorEl: null,
  openedViaKeyboard: false,
  openProjectKey: null,
  projectOpenedViaKeyboard: false,
  projectAnchor: null,
} as const;

const INITIAL: RailPanelState = { ...CLOSED_FIELDS, lampScope: null };

let state: RailPanelState = INITIAL;
const listeners = new Set<() => void>();
let closeTimer: ReturnType<typeof setTimeout> | null = null;
let projectCloseTimer: ReturnType<typeof setTimeout> | null = null;

function emit(next: RailPanelState): void {
  state = next;
  for (const listener of listeners) listener();
}

function clearCloseTimer(): void {
  if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
}
function clearProjectCloseTimer(): void {
  if (projectCloseTimer) { clearTimeout(projectCloseTimer); projectCloseTimer = null; }
}

export function panelHasEditingFocus(): boolean {
  const ae = typeof document !== 'undefined' ? document.activeElement : null;
  if (!(ae instanceof HTMLElement) || !ae.closest('[data-rail-panel]')) return false;
  return ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.isContentEditable;
}

export function panelHasBlockingOverlay(): boolean {
  const body = typeof document !== 'undefined' ? document.body : null;
  return body != null && body.style.pointerEvents === 'none';
}

export function panelHasInteractivePopper(): boolean {
  if (typeof document === 'undefined') return false;
  return Array.from(document.querySelectorAll('[data-radix-popper-content-wrapper]')).some(
    (popper) => !popper.querySelector('[role="tooltip"]'),
  );
}

function suppressAutoClose(): boolean {
  return panelHasEditingFocus() || panelHasBlockingOverlay();
}

export const railPanelStore = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  getSnapshot(): RailPanelState {
    return state;
  },

  openSection(
    section: RailPanelSection,
    anchor: RailPanelAnchor,
    anchorEl: HTMLElement,
    viaKeyboard = false,
  ): void {
    clearCloseTimer();
    clearProjectCloseTimer();
    emit({
      ...state,
      openSection: section,
      anchor,
      anchorEl,
      openedViaKeyboard: viaKeyboard,
      openProjectKey: null,
      projectAnchor: null,
      projectOpenedViaKeyboard: false,
    });
  },

  setLampScope(scope: RailLampScope | null): void {
    const prev = state.lampScope;
    const same =
      (prev == null && scope == null) ||
      (prev != null &&
        scope != null &&
        prev.projectSessions.length === scope.projectSessions.length &&
        prev.dialogueSessions.length === scope.dialogueSessions.length &&
        prev.projectSessions.every((session, i) => session.id === scope.projectSessions[i].id && session.deviceLinkDeviceId === scope.projectSessions[i].deviceLinkDeviceId) &&
        prev.dialogueSessions.every((session, i) => session.id === scope.dialogueSessions[i].id && session.deviceLinkDeviceId === scope.dialogueSessions[i].deviceLinkDeviceId));
    if (same) return;
    emit({ ...state, lampScope: scope });
  },
  openProject(projectKey: string, anchor: RailPanelAnchor, viaKeyboard = false): void {
    clearCloseTimer();
    clearProjectCloseTimer();
    if (state.openSection !== 'projects') return;
    emit({
      ...state,
      openProjectKey: projectKey,
      projectAnchor: anchor,
      projectOpenedViaKeyboard: viaKeyboard,
    });
  },

  cancelClose(): void {
    clearCloseTimer();
  },
  scheduleClose(): void {
    if (state.openedViaKeyboard) return;
    if (suppressAutoClose()) return;
    clearCloseTimer();
    closeTimer = setTimeout(() => {
      closeTimer = null;
      if (suppressAutoClose()) return;
      railPanelStore.closeAll();
    }, RAIL_PANEL_CLOSE_GRACE_MS);
  },
  cancelProjectClose(): void {
    clearProjectCloseTimer();
  },
  scheduleProjectClose(): void {
    if (state.openedViaKeyboard || state.projectOpenedViaKeyboard) return;
    if (suppressAutoClose()) return;
    clearProjectCloseTimer();
    projectCloseTimer = setTimeout(() => {
      projectCloseTimer = null;
      if (suppressAutoClose()) return;
      if (state.openProjectKey)
        emit({ ...state, openProjectKey: null, projectAnchor: null, projectOpenedViaKeyboard: false });
    }, RAIL_PANEL_CLOSE_GRACE_MS);
  },

  closeAll(): void {
    clearCloseTimer();
    clearProjectCloseTimer();
    if (state.openSection !== null || state.anchorEl !== null) {
      emit({ ...state, ...CLOSED_FIELDS });
    }
  },
};

const RESIZING_PANE_CLASS = 'resizing-pane';

interface SurfaceSnapshot {
  pointerEvents: string;
  userSelect: string;
  cursor: string;
  hadResizingPane: boolean;
}

let owners = 0;
let snapshot: SurfaceSnapshot | null = null;

export interface DragSurfaceLease {
  release(): void;
}

function applyDragSurface(): void {
  const body = document.body;
  const root = document.documentElement;
  snapshot = {
    pointerEvents: body.style.pointerEvents,
    userSelect: body.style.userSelect,
    cursor: root.style.cursor,
    hadResizingPane: body.classList.contains(RESIZING_PANE_CLASS),
  };
  body.classList.add(RESIZING_PANE_CLASS);
  body.style.userSelect = 'none';
  body.style.pointerEvents = 'none';
  root.style.cursor = 'grabbing';
}

function restoreDragSurface(): void {
  const body = document.body;
  const root = document.documentElement;
  const saved = snapshot;
  snapshot = null;
  if (!saved) return;
  if (!saved.hadResizingPane) body.classList.remove(RESIZING_PANE_CLASS);
  body.style.userSelect = saved.userSelect;
  body.style.pointerEvents = saved.pointerEvents;
  root.style.cursor = saved.cursor;
}

export function acquireDragSurface(): DragSurfaceLease {
  if (owners === 0) applyDragSurface();
  owners += 1;
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      owners -= 1;
      if (owners <= 0) {
        owners = 0;
        restoreDragSurface();
      }
    },
  };
}

export function getDragSurfaceOwnerCount(): number {
  return owners;
}

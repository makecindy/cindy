interface WindowRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WorkspacePickerFrame {
  left: number;
  width: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
}

export const WORKSPACE_PICKER_MAX_HEIGHT = 336;

export function resolveWorkspacePickerFrame(
  anchor: WindowRect,
  host: WindowRect,
  gap: number,
): WorkspacePickerFrame {
  const viewportHeight = Math.max(0, host.height - gap * 2);
  const maxHeight = Math.min(WORKSPACE_PICKER_MAX_HEIGHT, viewportHeight);
  const anchorTop = Math.max(0, Math.min(anchor.y - host.y, host.height));
  const anchorBottom = Math.max(0, Math.min(anchor.y - host.y + anchor.height, host.height));
  const above = anchorTop - gap * 2;
  const below = host.height - anchorBottom - gap * 2;
  const horizontal = { left: anchor.x - host.x, width: anchor.width, maxHeight };

  if (above >= maxHeight) {
    return { ...horizontal, bottom: host.height - anchorTop + gap };
  }
  if (below >= maxHeight) {
    return { ...horizontal, top: anchorBottom + gap };
  }
  return {
    ...horizontal,
    top: Math.max(gap, Math.min(anchorTop - gap - maxHeight, host.height - gap - maxHeight)),
  };
}

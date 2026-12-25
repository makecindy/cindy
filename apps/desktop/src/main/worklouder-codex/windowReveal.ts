export interface WorkLouderCodexWindowRevealGate {
  wasHidden: boolean;
}

export function createWorkLouderCodexWindowRevealGate(): WorkLouderCodexWindowRevealGate {
  return { wasHidden: true };
}

export function noteWorkLouderCodexWindowVisibility(
  gate: WorkLouderCodexWindowRevealGate,
  nowVisible: boolean,
): boolean {
  if (!nowVisible) {
    gate.wasHidden = true;
    return false;
  }
  const play = gate.wasHidden;
  gate.wasHidden = false;
  return play;
}

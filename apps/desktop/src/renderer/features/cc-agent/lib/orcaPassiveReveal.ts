export interface OrcaPassiveRevealDecisionInput {
  collabEnabled: boolean;
  suppressPassiveReveal: boolean;
  ownsRoute: boolean;
  isCompactRail: boolean;
  hasExplicitReveal: boolean;
  collapsedRecord: boolean | null;
}

export interface OrcaFirstFrameRevealDecisionInput extends OrcaPassiveRevealDecisionInput {
  hasSynchronousSessionIdentity: boolean;
}

function canPassivelyRevealOrcaWorkers(
  input: OrcaPassiveRevealDecisionInput,
): boolean {
  return (
    input.collabEnabled &&
    !input.suppressPassiveReveal &&
    input.ownsRoute &&
    !input.isCompactRail &&
    !input.hasExplicitReveal &&
    input.collapsedRecord === null
  );
}

export function shouldRevealOrcaWorkersBeforeFirstPaint(
  input: OrcaFirstFrameRevealDecisionInput,
): boolean {
  return input.hasSynchronousSessionIdentity && canPassivelyRevealOrcaWorkers(input);
}

export function shouldRevealOrcaWorkersAfterPaint(
  input: OrcaPassiveRevealDecisionInput,
): boolean {
  return canPassivelyRevealOrcaWorkers(input);
}

export function shouldRequestPassiveWorkersOpen(input: {
  detached: boolean;
  firstFrame: boolean;
  collapsedRecord: boolean | null;
}): boolean {
  return input.collapsedRecord === null && (input.detached || !input.firstFrame);
}

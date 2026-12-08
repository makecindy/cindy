export type AuxiliaryChainOutcome = 'success' | 'no_candidate' | 'failed';

let listener: ((outcome: AuxiliaryChainOutcome) => void) | null = null;

export function setAuxiliaryChainOutcomeListener(next: ((outcome: AuxiliaryChainOutcome) => void) | null): void {
  listener = next;
}

export function reportAuxiliaryChainOutcome(outcome: AuxiliaryChainOutcome): void {
  listener?.(outcome);
}

let gitAvailableEpoch = 0;

export function getGitAvailableEpoch(): number {
  return gitAvailableEpoch;
}

export function recordGitProcessObserved(): void {
  gitAvailableEpoch++;
}

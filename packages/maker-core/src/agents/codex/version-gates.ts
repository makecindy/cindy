function parseCodexUserAgentVersion(
  userAgent: string | undefined,
): readonly [number, number, number] | null {
  const match = /\/(\d+)\.(\d+)\.(\d+)(?:[-+ )]|$)/.exec(userAgent ?? '');
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])] as const;
}

export function codexUserAgentAtLeast(
  userAgent: string | undefined,
  minimum: readonly [number, number, number],
): boolean {
  const version = parseCodexUserAgentVersion(userAgent);
  if (!version) return false;
  for (let i = 0; i < minimum.length; i += 1) {
    if (version[i]! > minimum[i]!) return true;
    if (version[i]! < minimum[i]!) return false;
  }
  return true;
}

export function codexUserAgentKnownBelow(
  userAgent: string | undefined,
  minimum: readonly [number, number, number],
): boolean {
  const version = parseCodexUserAgentVersion(userAgent);
  if (!version) return false;
  for (let i = 0; i < minimum.length; i += 1) {
    if (version[i]! < minimum[i]!) return true;
    if (version[i]! > minimum[i]!) return false;
  }
  return false;
}

export function supportsCodexThreadRollback(userAgent: string | undefined): boolean {
  return !codexUserAgentAtLeast(userAgent, [0, 156, 0]);
}

export function supportsCodexApprovalsReviewerProtocol(userAgent: string | undefined): boolean {
  return codexUserAgentAtLeast(userAgent, [0, 144, 6]);
}

export function supportsCodexReadonlyReferenceDirs(userAgent: string | undefined): boolean {
  return supportsCodexApprovalsReviewerProtocol(userAgent);
}

export function supportsCodexCapabilityRoutingProtocol(userAgent: string | undefined): boolean {
  return codexUserAgentAtLeast(userAgent, [0, 145, 0]);
}

export function supportsCodexResumeExcludeTurns(userAgent: string | undefined): boolean {
  return codexUserAgentAtLeast(userAgent, [0, 125, 0]);
}

export function supportsCodexForkExcludeTurns(userAgent: string | undefined): boolean {
  return codexUserAgentAtLeast(userAgent, [0, 145, 0]);
}

export function supportsCodexNativeTurnFork(userAgent: string | undefined): boolean {
  return supportsCodexForkExcludeTurns(userAgent);
}

export function supportsCodexLocalAudioInput(userAgent: string | undefined): boolean {
  return codexUserAgentAtLeast(userAgent, [0, 177, 0]);
}

export function supportsCodexPersistentEffort(userAgent: string | undefined): boolean {
  return codexUserAgentAtLeast(userAgent, [0, 177, 0]);
}

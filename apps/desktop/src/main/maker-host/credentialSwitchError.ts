export class CredentialModeSwitchBusyError extends Error {
  readonly sessionIds: string[];

  constructor(
    sessionIds: string[],
    message = `Cannot switch credential mode while local session(s) are busy: ${sessionIds.join(', ')}`,
  ) {
    super(message);
    this.name = 'CredentialModeSwitchBusyError';
    this.sessionIds = sessionIds;
  }
}

export class CodexCredentialModeSwitchBusyError extends CredentialModeSwitchBusyError {
  constructor(
    sessionIds: string[],
    modes?: { fromMode?: string; fromModeEffective?: string; toMode?: string },
  ) {
    const fromRaw = modes?.fromMode ?? 'fallback';
    const fromDisplay =
      modes?.fromModeEffective && modes.fromModeEffective !== modes?.fromMode
        ? `${modes.fromModeEffective}(registered: ${fromRaw})`
        : fromRaw;
    const direction = modes?.fromMode || modes?.fromModeEffective || modes?.toMode
      ? ` (${fromDisplay} -> ${modes?.toMode ?? 'fallback'})`
      : '';
    super(
      sessionIds,
      `Cannot switch Codex credential mode${direction} while local Codex session(s) are busy: ${sessionIds.join(', ')}`,
    );
    this.name = 'CodexCredentialModeSwitchBusyError';
  }
}

export function isCredentialModeSwitchBusyError(
  err: unknown,
): err is CredentialModeSwitchBusyError {
  return err instanceof CredentialModeSwitchBusyError;
}


export const CODEX_MICRO_GUARD_GET_STATE_CHANNEL = 'codex-micro-guard:get-state';
export const CODEX_MICRO_GUARD_SET_ENABLED_CHANNEL = 'codex-micro-guard:set-enabled';
export const CODEX_MICRO_GUARD_RECOVER_CHANNEL = 'codex-micro-guard:recover';
export const CODEX_MICRO_GUARD_STATE_CHANGED_CHANNEL = 'codex-micro-guard:state-changed';

export type CodexMicroGuardStatus =
  | 'unsupported'
  | 'paused'
  | 'disabled'
  | 'protecting'
  | 'intercepted'
  | 'recovery-required'
  | 'error';

export interface CodexMicroGuardState {
  supported: boolean;
  enabled: boolean;
  status: CodexMicroGuardStatus;
  restartRequired?: boolean;
}

export const CODEX_SHARED_AUTH_LINK_UNAVAILABLE = 'codex_shared_auth_link_unavailable';

export function codexSharedAuthLinkUnavailableReason(input: {
  linkUnavailable: boolean;
  systemAuthPresent: boolean;
}): string | undefined {
  if (!input.linkUnavailable) return undefined;
  if (!input.systemAuthPresent) return undefined;
  return CODEX_SHARED_AUTH_LINK_UNAVAILABLE;
}

export function isCodexSharedAuthLinkUnavailableError(message: string): boolean {
  return message.includes(CODEX_SHARED_AUTH_LINK_UNAVAILABLE);
}

const SAFE_ERROR_CODE = /^[A-Z][A-Z0-9_]{0,39}$/;
const SAFE_ERROR_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

export function codexSharedAuthLinkProbeErrorCode(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && SAFE_ERROR_CODE.test(code)) return code;
  return SAFE_ERROR_NAME.test(error.name) ? error.name : 'Error';
}

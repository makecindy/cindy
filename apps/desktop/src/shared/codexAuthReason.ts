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

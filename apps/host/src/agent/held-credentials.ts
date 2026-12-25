import type { ReadClaudeCliStatusOptions } from '@cindy/maker-core/claude-cli-login-status';

import { HOST_PROFILE_IN_USE_BY_DESKTOP } from './profile-coexistence.js';

export function heldCredentialMessage(what: string): string {
  return `${HOST_PROFILE_IN_USE_BY_DESKTOP}: ${what} while a Cindy desktop app running on its own uses this data `
    + '(both would renew the same sign-in). Quit that app, then try again.';
}

export function heldCredentialError(what: string): Error {
  return new Error(heldCredentialMessage(what));
}

export function heldCredentialResponse(what: string): Response {
  return new Response(JSON.stringify({ error: HOST_PROFILE_IN_USE_BY_DESKTOP, error_description: heldCredentialMessage(what) }),
    { status: 503, headers: { 'content-type': 'application/json' } });
}

export function holdCredentialFetch<F extends (input: any, init?: any) => Promise<Response>>(fetchImpl: F, isProfileHeld: () => boolean, what: string): F {
  return (async (input: unknown, init?: unknown) => {
    if (!isProfileHeld()) return fetchImpl(input, init);
    return heldCredentialResponse(what);
  }) as F;
}

export const RECIPE_SECRETS_UNREADABLE_WHILE_HELD: readonly string[] = Object.freeze(['browser-recipe-xiaoyuzhou']);

export function holdRecipeSecrets<T extends { read(id: string): string | null; readStrict(id: string): string | null }>(
  io: T, isProfileHeld: () => boolean): T {
  const refuse = (id: string) => {
    if (isProfileHeld() && RECIPE_SECRETS_UNREADABLE_WHILE_HELD.includes(id))
      throw heldCredentialError('this browser recipe sign-in, whose renewal replaces its refresh token, is not used');
  };
  return { ...io, read: (id: string) => { refuse(id); return io.read(id); }, readStrict: (id: string) => { refuse(id); return io.readStrict(id); } };
}

export function holdClaudeStatusProbe<R>(
  probe: (options: ReadClaudeCliStatusOptions) => Promise<R>,
  isProfileHeld: () => boolean,
): (options: ReadClaudeCliStatusOptions) => Promise<R> {
  const refuse = () => {
    if (isProfileHeld()) throw heldCredentialError('the Claude sign-in status is not refreshed');
  };
  return async options => probe({ ...options, beforeLaunch: () => { options.beforeLaunch?.(); refuse(); } });
}

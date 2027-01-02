import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { HOOK_AUTHORIZATION_OPEN_MAX_AGE_MS, type HookAuthorizationOpenRequest } from '../../shared/hookControlIpc.js';
import { validateXExternalUrl } from '../hook-control/xDeepLink.js';

const MAX_URL_LENGTH = 8192;

function validateSlackAuthorizationUrl(input: string): string {
  const url = new URL(input);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Slack authorization link was rejected');
  return url.href;
}

const VALIDATORS: Record<HookAuthorizationOpenRequest['provider'], (url: string) => string> = {
  slack: validateSlackAuthorizationUrl,
  x: validateXExternalUrl,
};

export async function openHostOfficialAuthorization(input: {
  payload: unknown;
  ownerStamp: unknown;
  activeOwner: HostIpcOwnerStamp | null;
  now?: () => number;
  openExternal(url: string): Promise<void>;
}): Promise<boolean> {
  const { activeOwner } = input;
  if (!activeOwner?.dataOwnerId || !matchesHostIpcOwnerStamp(input.ownerStamp, activeOwner)) return false;
  const request = input.payload as Partial<HookAuthorizationOpenRequest> | null;
  if (typeof request?.provider !== 'string' || !Object.hasOwn(VALIDATORS, request.provider)
    || typeof request.url !== 'string' || request.url.length > MAX_URL_LENGTH || typeof request.issuedAt !== 'number') return false;
  const age = (input.now ?? Date.now)() - request.issuedAt;
  if (!(Math.abs(age) <= HOOK_AUTHORIZATION_OPEN_MAX_AGE_MS)) return false;
  let url: string;
  try { url = VALIDATORS[request.provider](request.url); } catch { return false; }
  await input.openExternal(url);
  return true;
}

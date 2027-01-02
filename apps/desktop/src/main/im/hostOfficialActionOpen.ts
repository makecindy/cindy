import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { ProviderOpenAction } from '../../shared/hookControlIpc.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { validateDiscordExternalUrl } from '../hook-control/discordDeepLink.js';
import { validateFeishuExternalUrl } from '../hook-control/feishuDeepLink.js';
import { validateTelegramExternalUrl } from '../hook-control/telegramDeepLink.js';
import { validateXExternalUrl } from '../hook-control/xDeepLink.js';

export const OFFICIAL_ACTION_OPEN_PROVIDERS = ['telegram', 'x', 'feishu', 'discord'] as const;
export type OfficialActionOpenProvider = (typeof OFFICIAL_ACTION_OPEN_PROVIDERS)[number];

const OFFICIAL_ACTION_KINDS: ReadonlySet<ProviderOpenAction> = new Set(['connect', 'provider', 'add-to-group']);

const URL_VALIDATORS: Record<OfficialActionOpenProvider, (url: string) => string> = {
  telegram: validateTelegramExternalUrl,
  x: validateXExternalUrl,
  feishu: validateFeishuExternalUrl,
  discord: validateDiscordExternalUrl,
};

export interface OfficialActionSenderFrame {
  readonly detached?: boolean;
  isDestroyed(): boolean;
}

export interface OfficialActionSenderContents {
  readonly mainFrame?: OfficialActionSenderFrame | null;
  isDestroyed(): boolean;
}

export interface OfficialActionInvokeEvent {
  readonly sender: OfficialActionSenderContents;
  readonly senderFrame: OfficialActionSenderFrame | null;
}

export function isOfficialActionOpenProvider(value: unknown): value is OfficialActionOpenProvider {
  return typeof value === 'string' && (OFFICIAL_ACTION_OPEN_PROVIDERS as readonly string[]).includes(value);
}

export function isOfficialActionKind(value: unknown): value is ProviderOpenAction {
  return typeof value === 'string' && OFFICIAL_ACTION_KINDS.has(value as ProviderOpenAction);
}

export function validateOfficialProviderActionUrl(provider: OfficialActionOpenProvider, url: unknown): string {
  if (typeof url !== 'string' || !url.trim()) {
    throwIpcError('INVALID_PARAMS', 'Official provider action link is missing');
  }
  try {
    return URL_VALIDATORS[provider](url);
  } catch {
    throwIpcError('INVALID_PARAMS', 'Official provider action link was rejected');
  }
}

export function assertTrustedOfficialActionSender(
  event: OfficialActionInvokeEvent,
  isTrustedWindow: (contents: OfficialActionSenderContents) => boolean,
): void {
  const sender = event.sender;
  const frame = event.senderFrame;
  if (
    !sender
    || !frame
    || sender.isDestroyed()
    || frame.isDestroyed()
    || frame.detached === true
    || (sender.mainFrame !== undefined && frame !== sender.mainFrame)
    || !isTrustedWindow(sender)
  ) {
    throwIpcError('PERMISSION_DENIED', 'Official IM action requires a trusted app window');
  }
}

export async function openHostOfficialProviderAction(input: {
  request: () => Promise<unknown>;
  readOwner: () => HostIpcOwnerStamp | null;
  admit: () => void;
  signal: AbortSignal;
  openExternal: (url: string) => Promise<void>;
}): Promise<{ ok: true }> {
  input.admit();
  const owner = input.readOwner();
  if (!owner?.dataOwnerId) throwIpcError('OWNER_CHANGED', 'Official IM account changed');
  input.signal.throwIfAborted();
  const reply = await input.request();
  input.signal.throwIfAborted();
  input.admit();
  const active = input.readOwner();
  if (!active || !matchesHostIpcOwnerStamp(owner, active)) {
    throwIpcError('OWNER_CHANGED', 'Official IM account changed');
  }
  const value = reply as { ok?: unknown; provider?: unknown; action?: unknown; url?: unknown } | null;
  if (
    !value
    || value.ok !== true
    || !isOfficialActionOpenProvider(value.provider)
    || !isOfficialActionKind(value.action)
  ) {
    throwIpcError('INVALID_PARAMS', 'Official IM provider action response was invalid');
  }
  const validatedUrl = validateOfficialProviderActionUrl(value.provider, value.url);
  await input.openExternal(validatedUrl);
  return { ok: true };
}

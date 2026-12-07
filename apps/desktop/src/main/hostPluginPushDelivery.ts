/**
 * Delivers a Host plugin push to the windows that may take it.
 *
 * Plugin and companion invalidations may only land while
 * the owner generation it was produced for is still the one the window shows and no
 * account switch is pending. A push from a previous owner or generation would settle
 * in the next account's stores. Confirmation requests carry no stamp and are addressed
 * to one authenticated window, so they never come through here.
 */
import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { SKILLHUB_LOCAL_STATE_CHANGED } from '@cindy/maker-shared/host-channel-contract';

/** Structural view of a window: only the send the delegated Host bridge needs. */
export interface HostPluginPushWindow {
  webContents: { send(channel: string, ...args: unknown[]): void };
}

export function deliverHostSkillhubRefresh<W extends HostPluginPushWindow>(input: {
  channel: typeof SKILLHUB_LOCAL_STATE_CHANGED | 'skillhub:usage-analytics-refreshed';
  ownerStamp: unknown;
  windows: readonly W[];
  isTrusted: (window: W) => boolean;
  activeOwner: HostIpcOwnerStamp;
  boundaryPending: boolean;
}): void {
  if (input.boundaryPending || !input.activeOwner.dataOwnerId
    || !matchesHostIpcOwnerStamp(input.ownerStamp, input.activeOwner)) return;
  for (const window of input.windows) {
    if (!input.isTrusted(window)) continue;
    try {
      if (input.channel === SKILLHUB_LOCAL_STATE_CHANGED) window.webContents.send(input.channel);
      else window.webContents.send(input.channel, {});
    } catch { continue; }
  }
}

export function deliverHostPluginPush<W extends HostPluginPushWindow>(input: {
  channel: string;
  payload: unknown;
  ownerStamp?: unknown;
  windows: readonly W[];
  isTrusted: (window: W) => boolean;
  activeOwner: HostIpcOwnerStamp;
  boundaryPending: boolean;
  applyMirrorPush?: (channel: string, payload: unknown, ownerStamp: unknown) => true | void;
}): number {
  if ((input.channel.startsWith('ghosts:') || input.channel === 'maker:bot-group:changed'
    || input.channel === 'maker:bot-group:outbox-changed'
    || input.channel === 'maker:bot-profile:changed')
    && (input.boundaryPending || !matchesHostIpcOwnerStamp(input.ownerStamp, input.activeOwner))) return 0;
  if (input.applyMirrorPush?.(input.channel, input.payload, input.ownerStamp)) return 0;
  let payload = input.payload;
  if (input.channel === 'ghosts:errand-prefs-changed') {
    const ghostId = (payload as { ghostId?: unknown } | null)?.ghostId;
    payload = { ghostId: typeof ghostId === 'string' ? ghostId : null };
  } else if (input.channel === 'ghosts:recommendations-changed') {
    payload = {};
  }
  let delivered = 0;
  for (const window of input.windows) {
    if (!input.isTrusted(window)) continue;
    if (input.ownerStamp !== undefined) window.webContents.send(input.channel, payload, input.ownerStamp);
    else window.webContents.send(input.channel, payload);
    delivered += 1;
  }
  return delivered;
}

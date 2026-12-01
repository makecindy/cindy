/**
 * A non-IM turn (a cross-task callback or a harness wake-up) is normally
 * transponded only when the IM channel owns the session output (its own task
 * or a companion channel lane). An iMessage owner DM is a companion's
 * canonical task: it deliberately does not own desktop turns, but a callback
 * to a task this DM dispatched must still reach the original chat.
 *
 * Keep the decision in one pure place so the `owner-dm` carve-out cannot
 * accidentally widen to normal desktop input.
 */
/** Only iMessage owner DMs use a companion canonical task; `/ctr` attachments and other channels do not. */
export function isOwnerDmCanonical(args: {
  channel: string;
  botLane: 'canonical' | 'channel' | null;
  laneKind: 'owner-dm' | 'guest-dm' | 'group' | null;
}): boolean {
  return args.channel === 'imessage' && args.botLane === 'canonical' && args.laneKind === 'owner-dm';
}

export function shouldTranspondStrayTurn(args: {
  scheduled: boolean;
  relayedTurn: boolean;
  channelOwned: boolean;
  attached: boolean;
  ownerDm: boolean;
  scheduler: boolean;
}): boolean {
  if (args.scheduled) return true;
  if (args.scheduler && (args.channelOwned || args.attached)) return true;
  return args.relayedTurn && (args.channelOwned || args.ownerDm);
}

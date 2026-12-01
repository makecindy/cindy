import { randomUUID } from 'node:crypto';
import { type RemoteActionInvokeRequest, type RemoteActionInvokeResponse } from '@cindy/device-link';
import { captureRemoteVoiceLink } from '../device-link/index.js';
import { CompanionCallDialogue } from './dialogue.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { isCompanionShadowed } from '../companion-cloud/homes.js';
import { readDeviceLinkSettings } from '../device-link/settings-store.desktop.js';
import { readDeviceLinkModelSelectionOrigin } from '../device-link/invoke-context.js';
import type { RemoteVoiceEvent } from '../../shared/remoteCompanionVoice.js';

type Lease = {
  token: string;
  peer: string;
  bot: string;
  session: string;
  owner: string;
  db: ReturnType<typeof getCurrentDbClientSnapshot>;
  linkCurrent: () => boolean;
  dialogue: CompanionCallDialogue;
  seq: number;
  expires: number;
};
const leases = new Map<string, Lease>();
async function close(lease: Lease) {
  if (!leases.delete(lease.token)) return;
  if (!leases.size) { clearInterval(timer); timer = undefined; }
  await lease.dialogue.end();
}

function authorized(peer: string) {
  const settings = readDeviceLinkSettings();
  return (
    !isAppSessionBoundaryPending() &&
    settings.remoteControlEnabled &&
    !settings.revokedControllers.includes(peer)
  );
}

function reap() {
  for (const lease of leases.values()) {
    if (
      !lease.linkCurrent() ||
      !authorized(lease.peer) ||
      lease.owner !== activeOwnerScopeKey() ||
      lease.db !== getCurrentDbClientSnapshot() ||
      lease.expires <= Date.now()
    )
      void close(lease).catch(() => {});
  }
}
let timer: ReturnType<typeof setInterval> | undefined;

function isEvent(value: unknown): value is RemoteVoiceEvent {
  if (!value || typeof value !== 'object') return false;
  const e = value as Record<string, unknown>;
  return (
    typeof e.id === 'string' &&
    e.id.length > 0 &&
    e.id.length <= 256 &&
    (e.kind === 'begin' ||
      e.kind === 'interrupt' ||
      (e.kind === 'turn' &&
        (e.role === 'user' || e.role === 'assistant') &&
        typeof e.text === 'string' &&
        e.text.length <= 32000 &&
        typeof e.complete === 'boolean'))
  );
}

/** Remote callers can only append dialogue events to the card for this lease. */
export async function remoteVoiceAction(
  peer: string,
  request: RemoteActionInvokeRequest,
): Promise<RemoteActionInvokeResponse> {
  const bot = request.resourceRef?.id;
  const input = request.input as Record<string, unknown> | undefined;
  const session = input?.sessionId;
  const owner = activeOwnerScopeKey(),
    db = getCurrentDbClientSnapshot();
  const check = () => {
    if (
      readDeviceLinkModelSelectionOrigin() !== 'owner' ||
      !authorized(peer) ||
      owner !== activeOwnerScopeKey() ||
      !db ||
      db !== getCurrentDbClientSnapshot() ||
      !bot ||
      isCompanionShadowed(bot)
    )
      throw Error('remote_voice_unavailable');
  };
  check();
  if (
    !bot ||
    request.resourceRef?.kind !== 'bot' ||
    !input ||
    typeof session !== 'string' ||
    !session ||
    session.length > 256 ||
    !(await db?.client.queryOne(
      `SELECT 1 FROM bot_profiles p JOIN sessions s ON s.id = p.canonical_session_id
       JOIN bot_session_links l ON l.session_id = s.id AND l.bot_id = p.id
       WHERE p.id = ? AND s.id = ? AND COALESCE(p.hidden_at, 0) = 0 AND p.status IN ('active','paused')
         AND s.status = 'active' AND COALESCE(s.hidden_at, 0) = 0 AND s.source = 'bot' AND s.remote_host_id IS NULL
         AND l.role = 'canonical' AND l.archived_at IS NULL`,
      [bot, session],
    ))
  )
    throw Error('remote_voice_unavailable');
  check();
  reap();
  if (input.op === 'open') {
    if (leases.size >= 8 || [...leases.values()].some((l) => l.bot === bot || l.peer === peer))
      throw Error('remote_voice_busy');
    const linkCurrent = captureRemoteVoiceLink(peer, 'inbound');
    if (!linkCurrent) throw Error('remote_voice_unavailable');
    const token = randomUUID();
    const dialogue = new CompanionCallDialogue({
      callId: randomUUID(),
      sessionId: session,
      botId: bot,
      remoteRealtime: true,
      emit: () => {},
    });
    const lease = {
      token,
      linkCurrent,
      dialogue,
      bot,
      session,
      peer,
      owner,
      db,
      seq: 0,
      expires: Date.now() + 15000,
    };
    leases.set(token, lease);
    timer ??= setInterval(reap, 1000).unref();
    try {
      await dialogue.start();
      check();
      if (!linkCurrent() || !leases.has(token)) throw Error('remote_voice_expired');
      const { companionName, identity } = dialogue.nativeContext();
      const reference = JSON.stringify({ name: companionName.slice(0, 128), identity: (identity ?? '').slice(0, 3000) });
      return { effects: [], result: { token, reference } };
    } catch (error) {
      await close(lease);
      throw error;
    }
  }
  const lease = typeof input.token === 'string' && leases.get(input.token);
  if (
    !lease ||
    lease.peer !== peer ||
    lease.bot !== bot ||
    lease.session !== session ||
    lease.owner !== owner ||
    lease.db !== db ||
    input.seq !== lease.seq + 1
  )
    throw Error('remote_voice_expired');
  if (input.op === 'close') await close(lease);
  else {
    if (
      input.op !== 'sync' ||
      !Array.isArray(input.events) ||
      input.events.length > 128 ||
      !input.events.every(isEvent)
    )
      throw Error('invalid_remote_voice_events');
    lease.seq++;
    lease.expires = Date.now() + 15000;
    for (const e of input.events) {
      if (e.kind === 'begin') lease.dialogue.beginNativeTurn(e.id);
      if (e.kind === 'interrupt') lease.dialogue.nativeInterrupt(e.id);
      if (e.kind === 'turn') lease.dialogue.nativeTurn(e.id, e.role, e.text, e.complete);
    }
  }
  return { effects: [] };
}

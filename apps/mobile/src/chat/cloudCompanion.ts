import { deviceDisplayName } from '@/device-link/deviceName';
import { isMobilePlatform } from '@cindy/maker-shared/device-list';
import type { RemoteResourceAvatar } from '@cindy/device-link';
import type { HostedRemoteCollectionItem } from '@/device-link/remoteResources';
import { botGroupPictureAvatar, type BotGroupAttachment } from '@cindy/maker-shared/botGroupChat';
import { chatCursor, chatMessageAttachments, chatMessageText, type ChatActor, type ChatMessage, type ChatSetHomeResult } from './chatServerClient';

export const CLOUD_SWITCH_TIMEOUT_MS = 90_000;
export const CLOUD_SWITCH_POLL_MS = 5_000;

export function cloudActorForRow(actors: readonly ChatActor[], row: HostedRemoteCollectionItem): ChatActor | null {
  if (row.item.ref.kind !== 'bot' || !row.host.deviceId) return null;
  return actors.find(actor => actor.kind === 'bot' && actor.externalId === row.item.ref.id
    && actor.homeDeviceId === row.host.deviceId) ?? null;
}

const TEAMMATES = 'teammates';
export const CLOUD_ROW_REVISION = 'cloud';

function cloudAvatar(actor: ChatActor): RemoteResourceAvatar {
  const fallbackText = Array.from(actor.name.trim())[0] ?? 'C';
  const value = actor.avatar ?? '';
  const picture = botGroupPictureAvatar(actor.name, value);
  if (picture) return picture;
  const kind = value.startsWith('cindy://avatar/') ? 'asset' : value && !/^https?:/.test(value) ? 'emoji' : 'text';
  return { kind, value: kind === 'text' ? fallbackText : value, fallbackText };
}

export function cloudCompanionRows(items: readonly HostedRemoteCollectionItem[], actors: readonly ChatActor[],
  deviceNames: ReadonlyMap<string, string> = new Map(), retiredBotIds?: ReadonlySet<string>): HostedRemoteCollectionItem[] {
  const homes = new Map<string, ChatActor>();
  for (const actor of actors) if (actor.kind === 'bot' && actor.externalId && actor.homeDeviceId) homes.set(actor.externalId, actor);
  const listedHomes = new Set<string>();
  const listed = items.filter(row => {
    if (row.item.ref.kind !== 'bot') return true;
    const home = homes.get(row.item.ref.id)?.homeDeviceId;
    if (!home && retiredBotIds?.has(row.item.ref.id)) return false;
    if (home && home !== row.host.deviceId) return false;
    if (home) listedHomes.add(row.item.ref.id);
    return true;
  });
  const added = [...homes.values()].flatMap((actor): HostedRemoteCollectionItem[] => {
    const deviceId = actor.homeDeviceId!;
    if (listedHomes.has(actor.externalId)) return [];
    const ref = { collectionId: TEAMMATES, kind: 'bot', id: actor.externalId };
    return [{ key: JSON.stringify([deviceId, ref.collectionId, ref.kind, ref.id]), host: { deviceId, deviceName: deviceDisplayName(deviceId, deviceNames.get(deviceId)) },
      item: { ref, display: { title: actor.name, avatar: cloudAvatar(actor) }, links: [], revision: CLOUD_ROW_REVISION } }];
  });
  return [...listed, ...added];
}

export interface CloudSwitchCandidate { deviceId: string; name: string }

export function cloudSwitchCandidates(
  devices: readonly { canOpen: boolean; device: { deviceId: string; name: string; platform: string | null } }[],
  currentHome: string | null,
): CloudSwitchCandidate[] {
  return devices.filter(row => row.canOpen && !isMobilePlatform(row.device.platform) && row.device.deviceId !== currentHome)
    .map(row => ({ deviceId: row.device.deviceId, name: row.device.name }));
}

export function cloudHomeTargets<T extends { deviceId: string; online: boolean }>(targets: readonly T[], home: string, self: string | null): T[] {
  return targets.filter(target => target.online && target.deviceId !== home && target.deviceId !== self);
}

export interface CloudMessage { id: string; fromCompanion: boolean; text: string; attachments: BotGroupAttachment[]; createdAt: number }

const PRIVATE_IMAGE = /!\[[^\]\n]*\]\((?:cindy-media|xdt-image|xdt-video|file):\/\/[^)\s]*\)/gi;

export function stripPrivateImageLinks(text: string): string {
  if (!text.includes('![')) return text;
  const parts = text.split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/);
  const cleaned = parts.map((part, index) => (index % 2 ? part : part.replace(PRIVATE_IMAGE, ''))).join('');
  return cleaned === text ? text : cleaned.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');
}

export function cloudCompanionMessages(messages: readonly ChatMessage[], actorId: string): CloudMessage[] {
  const byId = new Map<string, ChatMessage>();
  for (const message of messages) byId.set(message.id, message);
  const unique: { message: ChatMessage; createdAt: number; sequence?: bigint }[] = [];
  for (const message of byId.values()) {
    if (message.deleted || message.threadRootId || message.origin === 'system') continue;
    unique.push({ message, createdAt: Date.parse(message.createdAt) });
  }
  unique.sort((a, b) => {
    const time = a.createdAt - b.createdAt;
    if (Number.isFinite(time) && time !== 0) return time;
    const left = a.sequence ??= BigInt(chatCursor(a.message.seq));
    const right = b.sequence ??= BigInt(chatCursor(b.message.seq));
    return left < right ? -1 : left > right ? 1 : 0;
  });
  return unique.flatMap(({ message, createdAt }) => {
    const fromCompanion = message.authorId === actorId;
    const raw = chatMessageText(message);
    const text = (fromCompanion ? stripPrivateImageLinks(raw) : raw).trim();
    const attachments = chatMessageAttachments(message);
    return text || attachments.length
      ? [{ id: message.id, fromCompanion, text, attachments, createdAt }] : [];
  });
}

export type CloudSwitchState =
  | { phase: 'idle' }
  | { phase: 'requesting'; target: CloudSwitchCandidate }
  | { phase: 'waiting'; target: CloudSwitchCandidate; since: number }
  | { phase: 'timeout'; target: CloudSwitchCandidate }
  | { phase: 'conflict'; homeDeviceId: string | null }
  | { phase: 'failed'; target: CloudSwitchCandidate };

export function cloudSwitchAfterSetHome(target: CloudSwitchCandidate, result: ChatSetHomeResult, now: number): CloudSwitchState {
  if (result.ok) return { phase: 'waiting', target, since: now };
  if (result.homeDeviceId === target.deviceId) return { phase: 'waiting', target, since: now };
  return { phase: 'conflict', homeDeviceId: result.homeDeviceId };
}

export function cloudSwitchArrival<T extends HostedRemoteCollectionItem>(items: readonly T[], deviceId: string, botId: string,
  answered: (row: T) => boolean): T | null {
  return items.find(row => row.item.ref.kind === 'bot' && row.host.deviceId === deviceId && row.item.ref.id === botId && answered(row)) ?? null;
}

export function cloudSwitchTick<T extends HostedRemoteCollectionItem>(state: CloudSwitchState, items: readonly T[], botId: string, now: number,
  answered: (row: T) => boolean, timeoutMs = CLOUD_SWITCH_TIMEOUT_MS): { state: CloudSwitchState; arrived: T | null } {
  if (state.phase !== 'waiting') return { state, arrived: null };
  const arrived = cloudSwitchArrival(items, state.target.deviceId, botId, answered);
  if (arrived) return { state: { phase: 'idle' }, arrived };
  if (now - state.since >= timeoutMs) return { state: { phase: 'timeout', target: state.target }, arrived: null };
  return { state, arrived: null };
}

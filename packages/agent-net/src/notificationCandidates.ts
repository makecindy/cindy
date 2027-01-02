import { MAX_SIGNED_NOTIFICATION_BYTES, notificationPayload } from '@cindy/agent-net-protocol';
import type { NotifyPayload, NotifySender } from '@cindy/device-link-protocol';
import { utf8 } from './portableBytes.js';

interface NotificationEnvelope {
  networkId: string;
  from: string;
  to: string;
  id?: string;
}

const SIGNATURE_BYTES = 64;
const UUID_SIZE_SAMPLE = '00000000-0000-4000-8000-000000000000';

function fitAvatarPreview(
  payload: NotifyPayload, body: string[], { networkId, from, to, id = UUID_SIZE_SAMPLE }: NotificationEnvelope,
  minimum = 1,
): NotifyPayload | undefined {
  const empty = notificationPayload(networkId, from, to, id, Date.now(), { ...payload, body: '' });
  const available = MAX_SIGNED_NOTIFICATION_BYTES - SIGNATURE_BYTES - utf8(empty).length;
  if (available < 0) return undefined;
  let low = 0, high = Math.min(body.length, 640);
  while (low < high) {
    const count = Math.ceil((low + high) / 2);
    const encoded = JSON.stringify(body.slice(0, count).join(''));
    if (utf8(encoded).length - 2 <= available) low = count;
    else high = count - 1;
  }
  if (low < Math.min(minimum, body.length)) return undefined;
  return { ...payload, body: body.slice(0, low).join('') };
}

export function* notificationCandidates(input: NotifyPayload, envelope: NotificationEnvelope): Generator<NotifyPayload> {
  const title = Array.from(input.title).slice(0, 128).join('');
  const body = Array.from(input.body ?? '');
  const sender = input.sender;
  function* variants(identity: NotifySender | undefined, limits: number[]) {
    let previous = -1;
    for (const limit of limits) {
      const length = Math.min(limit, body.length);
      if (length === previous) continue;
      previous = length;
      yield { ...input, title, sender: identity, body: body.slice(0, length).join('') };
    }
  }
  if (sender?.avatar) {
    const imageOnly = { id: sender.id, avatar: sender.avatar };
    if (input.action?.kind === 'question' || input.action?.kind === 'permission') {
      yield* variants(sender, [640, 240, 140, 80]);
      if (sender.avatarKey) yield* variants(imageOnly, [80]);
    } else {
      const preview = fitAvatarPreview({ ...input, title }, body, envelope, sender.avatarKey ? 80 : 1);
      if (preview) yield preview;
      if (sender.avatarKey) {
        const withoutKey = fitAvatarPreview({ ...input, title, sender: imageOnly }, body, envelope);
        if (withoutKey) yield withoutKey;
      }
    }
  }
  if (sender?.avatarKey) yield* variants({ id: sender.id, avatarKey: sender.avatarKey }, [640, 320, 160]);
  yield* variants(sender ? { id: sender.id } : undefined, [640, 320, 160, 0]);
}

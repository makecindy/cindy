import type { NotifyPayload, NotifySender } from '@cindy/device-link-protocol';

export function* notificationCandidates(input: NotifyPayload): Generator<NotifyPayload> {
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
    yield* variants(sender, [640, 240, 140, 80]);
    if (sender.avatarKey) yield* variants({ id: sender.id, avatar: sender.avatar }, [80]);
  }
  if (sender?.avatarKey) yield* variants({ id: sender.id, avatarKey: sender.avatarKey }, [640, 320, 160]);
  yield* variants(sender ? { id: sender.id } : undefined, [640, 320, 160, 0]);
}

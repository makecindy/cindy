import { describe, expect, it } from 'vitest';
import type { NotifyPayload } from '@cindy/device-link';
import { notifyOutsideAgentNet, withRelayAvatar } from '../notifyFallback';

const push = { category: 'session-done', title: 'Task', deepLink: 'cindy://x', collapseId: 'c' } as NotifyPayload;

describe('notifyOutsideAgentNet', () => {
  it('keeps the cache key on the encrypted original only, including when all phones fall back', () => {
    const sender = { id: 'bot', avatar: { kind: 'jpeg' as const, value: 'jpeg' } };
    const keyed = { ...push, sender: { ...sender, avatarKey: 'a'.repeat(32) } };
    const relay = { ...push, sender };
    const phones = ['phone-a', 'phone-b', 'self'];
    const covered = new Set(['phone-a']);
    expect(notifyOutsideAgentNet(keyed, false, covered, phones, 'self')).toStrictEqual([relay]);
    expect(notifyOutsideAgentNet(keyed, true, new Set(), phones, 'self')).toStrictEqual([relay]);
    const targeted = { ...relay, targetDeviceId: 'phone-b' };
    expect(notifyOutsideAgentNet(keyed, true, covered, phones, 'self')).toStrictEqual([targeted]);
    expect(notifyOutsideAgentNet({ ...keyed, targetDeviceId: 'phone-b' }, true, covered, phones, 'self')).toStrictEqual([targeted]);
    expect(keyed.sender.avatarKey).toBe('a'.repeat(32));
  });

  it('sends each phone the push once: Agent-Net covers some, Device Link the rest, as before when Agent-Net covers none', () => {
    const covered = new Set(['phone-a']);
    const phones = ['phone-a', 'phone-b', 'self'];
    expect(notifyOutsideAgentNet(push, false, covered, phones, 'self')).toEqual([push]);
    expect(notifyOutsideAgentNet({ ...push, targetDeviceId: 'phone-a' }, true, covered, phones, 'self')).toEqual([]);
    expect(notifyOutsideAgentNet({ ...push, targetDeviceId: 'phone-b' }, true, covered, phones, 'self'))
      .toEqual([{ ...push, targetDeviceId: 'phone-b' }]);
    expect(notifyOutsideAgentNet(push, true, covered, phones, 'self')).toEqual([{ ...push, targetDeviceId: 'phone-b' }]);
    expect(notifyOutsideAgentNet(push, true, new Set(), phones, 'self')).toEqual([push]);
    expect(notifyOutsideAgentNet(push, true, new Set(['phone-a', 'phone-b']), phones, 'self')).toEqual([]);
  });
});

describe('withRelayAvatar', () => {
  const sender = { id: 'f'.repeat(64), avatar: { kind: 'jpeg' as const, value: 'a'.repeat(960) } };
  const relayValue = 'b'.repeat(2048);
  const reply: NotifyPayload = { ...push, body: '字'.repeat(240), deepLink: `cindy://${'x'.repeat(250)}`, sender };

  it('sends the clearer image with a full-length Chinese reply', () => {
    expect(withRelayAvatar(reply, relayValue)).toStrictEqual({ ...reply, sender: { ...sender, avatar: { kind: 'jpeg', value: relayValue } } });
  });

  it('keeps the small image when question details would push the notification past the APNs limit', () => {
    const question: NotifyPayload = { ...reply, action: { kind: 'question', requestId: 'r', question: '问'.repeat(300) } };
    expect(withRelayAvatar(question, relayValue)).toBe(question);
  });

  it('leaves notifications without a clearer image unchanged', () => {
    const preset: NotifyPayload = { ...push, sender: { id: 'bot', avatar: { kind: 'preset', value: 'cindy' } } };
    expect(withRelayAvatar(preset, undefined)).toBe(preset);
    expect(withRelayAvatar(push, relayValue)).toBe(push);
  });
});

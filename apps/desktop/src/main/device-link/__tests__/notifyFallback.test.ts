import { describe, expect, it } from 'vitest';
import type { NotifyPayload } from '@cindy/device-link';
import { notifyOutsideAgentNet, notifyPayloadForRoute, type NotifyRoute } from '../notifyFallback';

const push = { category: 'session-done', title: 'Task', deepLink: 'cindy://x', collapseId: 'c' } as NotifyPayload;

describe('notifyOutsideAgentNet', () => {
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

  it('sends each route the avatar it can carry and never the local-only image field', () => {
    const encoded = { kind: 'jpeg' as const, value: 'compact', relayValue: 'sharp', builtin: 'portrait-7' };
    const payload: NotifyPayload = { ...push, sender: { id: 'bot', avatar: encoded } };
    const avatarFor = (route: NotifyRoute) => notifyPayloadForRoute(payload, route).sender?.avatar;
    expect(avatarFor('agent-net')).toEqual({ kind: 'jpeg', value: 'compact', builtin: 'portrait-7' });
    expect(avatarFor('device-link')).toEqual({ kind: 'jpeg', value: 'sharp' });
    expect(avatarFor('undetermined')).toEqual({ kind: 'jpeg', value: 'compact' });
    expect(payload.sender?.avatar).toBe(encoded);
  });

  it('uses the larger Device Link image for a full-length Chinese reply but not when question details fill the push', () => {
    const encoded = { kind: 'jpeg' as const, value: 'a'.repeat(960), relayValue: 'b'.repeat(2048) };
    const reply: NotifyPayload = {
      ...push, body: '字'.repeat(240), deepLink: `cindy://${'x'.repeat(250)}`, sender: { id: 'f'.repeat(64), avatar: encoded },
    };
    expect(notifyPayloadForRoute(reply, 'device-link').sender?.avatar?.value).toBe(encoded.relayValue);
    const question: NotifyPayload = { ...reply, action: { kind: 'question', requestId: 'r', question: '问'.repeat(300) } };
    expect(notifyPayloadForRoute(question, 'device-link').sender?.avatar?.value).toBe(encoded.value);
  });

  it('keeps presets and avatarless pushes unchanged on every route', () => {
    const preset: NotifyPayload = { ...push, sender: { id: 'bot', avatar: { kind: 'preset', value: 'cindy' } } };
    for (const route of ['agent-net', 'device-link', 'undetermined'] as const) {
      expect(notifyPayloadForRoute(preset, route)).toEqual(preset);
      expect(notifyPayloadForRoute(push, route)).toEqual(push);
    }
  });
});

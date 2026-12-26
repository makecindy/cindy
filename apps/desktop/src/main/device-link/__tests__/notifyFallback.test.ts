import { describe, expect, it } from 'vitest';
import type { NotifyPayload } from '@cindy/device-link';
import { notifyOutsideAgentNet } from '../notifyFallback';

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

  it('leaves the built-in avatar name out of Device Link copies and keeps the image', () => {
    const avatar = { kind: 'jpeg' as const, value: 'image' };
    const named = { ...push, sender: { id: 'bot', avatar: { ...avatar, builtin: 'portrait-7' } } };
    const plain = { ...push, sender: { id: 'bot', avatar } };
    expect(notifyOutsideAgentNet(named, false, new Set(), [], 'self')).toEqual([plain]);
    expect(notifyOutsideAgentNet(named, true, new Set(['phone-a']), ['phone-a', 'phone-b'], 'self'))
      .toEqual([{ ...plain, targetDeviceId: 'phone-b' }]);
    expect(named.sender.avatar.builtin).toBe('portrait-7');
  });
});

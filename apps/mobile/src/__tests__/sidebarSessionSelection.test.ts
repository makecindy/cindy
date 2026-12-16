import { describe, expect, it, vi } from 'vitest';

vi.mock('@/session/remoteSessionStore', () => ({ remoteSessionStore: {} }));

import { resolveSidebarSessionId } from '@/session/sidebarSessionSelection';

type SidebarSession = Parameters<typeof resolveSidebarSessionId>[2][number];
const task = (id: string, patch: Partial<SidebarSession> = {}): SidebarSession => ({
  id, userId: 'fixture-user', source: 'desktop', status: 'active', deviceLinkDeviceId: 'mac',
  ...patch,
});
const parent = task('parent');
const child = task('child', { source: 'side-chat', parentSessionId: parent.id });

describe('iPad sidebar session ancestry', () => {
  it('selects the existing parent of a detail-only side chat, including a failed optimistic child', () => {
    expect(resolveSidebarSessionId(child.id, 'mac', [parent, child], [parent])).toBe(parent.id);
    const pending = { ...child, pendingLocalCreation: true as const };
    expect(resolveSidebarSessionId(pending.id, 'mac', [parent, pending], [parent])).toBe(parent.id);
  });

  it('keeps an independently listed child selected before considering its parent', () => {
    expect(resolveSidebarSessionId(child.id, 'mac', [parent, child], [parent, child])).toBe(child.id);
    const fork = { ...child, source: 'desktop' };
    expect(resolveSidebarSessionId(fork.id, 'mac', [parent, fork], [parent, fork])).toBe(fork.id);
  });

  it('resolves the nearest listed ancestor through existing side-chat metadata', () => {
    const nested = task('nested', { source: 'side-chat', parentSessionId: child.id });
    expect(resolveSidebarSessionId(nested.id, 'mac', [parent, child, nested], [parent])).toBe(parent.id);
    expect(resolveSidebarSessionId(nested.id, 'mac', [parent, child, nested], [parent, child])).toBe(child.id);
  });

  it('retains the route when ancestry is missing, deleted, cyclic or belongs to another account', () => {
    const cases: SidebarSession[][] = [
      [child], [child, { ...parent, status: 'deleted' }], [child, { ...parent, userId: 'other-user' }],
    ];
    for (const rows of cases) expect(resolveSidebarSessionId(child.id, 'mac', rows, [parent])).toBe(child.id);
    const cycle = [child, { ...parent, source: 'side-chat', parentSessionId: child.id }];
    expect(resolveSidebarSessionId(child.id, 'mac', cycle, [])).toBe(child.id);
    expect(resolveSidebarSessionId(child.id, 'mac', [child, { ...parent, userId: 'other-user' }], [parent])).toBe(child.id);
  });

  it('does not take an identically named parent from another device or a plugin-page alias', () => {
    const other = { ...parent, deviceLinkDeviceId: 'other-mac' };
    expect(resolveSidebarSessionId(child.id, 'mac', [child, other], [other])).toBe(child.id);
    const plugin = { ...other, source: 'plugin-page', canonicalDeviceId: 'mac' };
    expect(resolveSidebarSessionId(child.id, 'mac', [child, plugin], [plugin])).toBe(child.id);
    const canonical = { ...other, canonicalDeviceId: 'mac' };
    expect(resolveSidebarSessionId(child.id, 'mac', [child, canonical], [canonical])).toBe(parent.id);
  });

  it('does not infer ancestry for ordinary, companion or group task sources', () => {
    for (const source of ['desktop', 'bot', 'review', 'plugin-page']) {
      const ordinary = { ...child, source };
      expect(resolveSidebarSessionId(child.id, 'mac', [parent, ordinary], [parent])).toBe(child.id);
    }
    expect(resolveSidebarSessionId(parent.id, 'mac', [parent, child], [parent])).toBe(parent.id);
    expect(resolveSidebarSessionId(child.id, '', [parent, child], [parent])).toBe(child.id);
  });
});

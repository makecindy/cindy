import { describe, expect, it, vi } from 'vitest';
import type { PermissionMode, Session } from '@cindy/maker-core';

import {
  beginTemporaryImPermission,
  temporaryImPermissionForDispatch,
  withImPermissionAttempt,
} from '../temporaryTurnPermission';
import {
  readCompanionImChatModel,
  withCompanionImDmRouteOverride,
} from '../chatOverrides';
import {
  resolveImBotTurnEffectivePermissionMode,
  shouldBlockImBotGuestMemoryWithoutTurnPolicy,
} from '../../../policy/executionPolicyBridgeCore';

function fakeSession(initialMode: PermissionMode) {
  let mode: PermissionMode = initialMode;
  let generation = 0;
  let leased = false;
  const changes: PermissionMode[] = [];
  const session = {
    agentKind: 'codex',
    get stablePermissionModeState() {
      return { mode, generation };
    },
    capabilities: {
      setPermissionModeMidSession: { supported: true },
      permissionModes: [
        { id: 'ask' },
        { id: 'acceptEdits' },
        { id: 'auto' },
        { id: 'bypassPermissions' },
      ],
      turnPermissionPolicy: {
        supported: { supported: true },
        unsupportedPermissionModes: ['bypassPermissions'],
      },
    },
    acquireTurnLease: () => {
      leased = true;
      return () => {
        leased = false;
      };
    },
    setPermissionModeIfUnchanged: vi.fn(
      async (expected: { mode: PermissionMode; generation: number }, next: PermissionMode) => {
        if (expected.mode !== mode || expected.generation !== generation) return false;
        mode = next;
        generation += 1;
        changes.push(next);
        return true;
      },
    ),
  };
  return {
    session: session as unknown as Session,
    currentMode: () => mode,
    isLeased: () => leased,
    changes,
  };
}

describe('unified IM per-chat permissions and DM overrides', () => {
  it('widens and tightens permission mode on the next message and restores after cleanup', async () => {
    const fake = fakeSession('ask');
    let cleanup: (() => void) | undefined;

    await withImPermissionAttempt(fake.session, async () => {
      await beginTemporaryImPermission(
        fake.session,
        (fn) => {
          cleanup = fn;
        },
        vi.fn(),
        {
          mode: 'bypassPermissions',
          allowWiden: true,
          enforceTurnPolicy: false,
          isCurrent: () => true,
        },
      );
      expect(fake.currentMode()).toBe('bypassPermissions');
      expect(temporaryImPermissionForDispatch(fake.session)).toMatchObject({
        previous: 'ask',
        mode: 'bypassPermissions',
      });
    });

    expect(fake.isLeased()).toBe(true);
    cleanup?.();
    await vi.waitFor(() => expect(fake.currentMode()).toBe('ask'));
    expect(fake.isLeased()).toBe(false);
    expect(fake.changes).toEqual(['bypassPermissions', 'ask']);
  });

  it('refuses widening when allowWiden is false', async () => {
    const fake = fakeSession('ask');
    let cleanupCalled = false;

    await withImPermissionAttempt(fake.session, async () => {
      await beginTemporaryImPermission(
        fake.session,
        () => {
          cleanupCalled = true;
        },
        vi.fn(),
        {
          mode: 'bypassPermissions',
          allowWiden: false,
          enforceTurnPolicy: false,
          isCurrent: () => true,
        },
      );
      expect(fake.currentMode()).toBe('ask');
    });

    expect(cleanupCalled).toBe(false);
    expect(fake.changes).toEqual([]);
  });

  it('resolves memberPermission all vs default through ExecutionPolicyController bridge', () => {
    const base = {
      channel: 'feishu' as const,
      requesterIsOwner: false,
      chatKind: 'group' as const,
      companion: true,
      guestCapped: true,
      configuredPermissionMode: 'bypassPermissions' as const,
      basePermissionMode: 'bypassPermissions' as const,
    };

    expect(resolveImBotTurnEffectivePermissionMode({ ...base, memberPermission: 'default' })).toBe('auto');
    expect(shouldBlockImBotGuestMemoryWithoutTurnPolicy({ ...base, memberPermission: 'default', taskPermissionMode: 'auto' })).toBe(false);

    expect(resolveImBotTurnEffectivePermissionMode({ ...base, memberPermission: 'all' })).toBe('bypassPermissions');
    expect(shouldBlockImBotGuestMemoryWithoutTurnPolicy({ ...base, memberPermission: 'all', taskPermissionMode: 'bypassPermissions' })).toBe(true);
  });

  it('scopes companion IM DM route override strictly to the async turn context', async () => {
    const route = {
      agentKind: 'codex' as const,
      model: 'gpt-6.2-sol',
      providerId: 'openai',
      agentDeviceId: null,
      effort: 'medium' as const,
    };
    const read = () => readCompanionImChatModel('c', 'canonical', null);
    expect(read().route).toBeNull();
    const seen = await withCompanionImDmRouteOverride({ route }, async () => {
      await Promise.resolve();
      const nested = await withCompanionImDmRouteOverride({ route: null, inheritedEffort: 'high' }, async () => read());
      expect(nested).toEqual({ route: null, inheritedEffort: 'high' });
      return read().route;
    });
    const { agentKind, ...rest } = route;
    expect(seen).toEqual({ ...rest, harness: agentKind, fastMode: false });
    expect(read().route).toBeNull();
  });
});

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_GROUP_BOT_RUNTIME_STATE,
  DEFAULT_GROUP_BOT_SETTINGS,
  deriveGroupBotEffectivePermissions,
  type GroupBotSettings,
} from '../groupBotSettings';

function settings(overrides: Partial<GroupBotSettings> = {}): GroupBotSettings {
  return { ...DEFAULT_GROUP_BOT_SETTINGS, trustedMemberIds: [], ...overrides };
}

describe('deriveGroupBotEffectivePermissions', () => {
  it('marks guest access disabled when server access is none', () => {
    const result = deriveGroupBotEffectivePermissions({
      serverAccess: 'none',
      settings: settings({ guestPermission: 'auto', allowGuestMemory: true }),
      runtime: { ...DEFAULT_GROUP_BOT_RUNTIME_STATE },
      effectiveProjectDir: '/repos/cindy',
    });

    expect(result.owner).toEqual({ level: 'owner-full', crossSession: true });
    expect(result.ownCompanions).toEqual({ level: 'owner-full', crossSession: true });
    expect(result.trustedMembers.level).toBe('disabled');
    expect(result.trustedMembers.memoryRead).toBe(false);
    expect(result.trustedMembers.crossSession).toBe(false);
    expect(result.otherMembers.level).toBe('disabled');
    expect(result.otherMembers.memoryRead).toBe(false);
    expect(result.otherBotsAndAssistant).toEqual({
      otherBotsLevel: 'disabled',
      assistantHandoffRestricted: true,
      crossSession: false,
    });
    expect(result.degradedReason).toBeNull();
  });

  it('keeps chat-only when server access is chat even if local setting asks for auto', () => {
    const result = deriveGroupBotEffectivePermissions({
      serverAccess: 'chat',
      settings: settings({ guestPermission: 'auto', allowGuestMemory: true }),
      runtime: { ...DEFAULT_GROUP_BOT_RUNTIME_STATE },
      effectiveProjectDir: '/repos/cindy',
    });

    expect(result.trustedMembers.level).toBe('chat-only');
    expect(result.trustedMembers.memoryRead).toBe(true);
    expect(result.otherMembers.level).toBe('chat-only');
    expect(result.otherMembers.memoryRead).toBe(true);
    expect(result.degradedReason).toBeNull();
  });

  it('reports server-tools-local-chat degradation when server allows tools but local setting is chat', () => {
    const result = deriveGroupBotEffectivePermissions({
      serverAccess: 'tools',
      settings: settings({ guestPermission: 'chat', allowGuestMemory: false }),
      runtime: { ...DEFAULT_GROUP_BOT_RUNTIME_STATE },
      effectiveProjectDir: '/repos/cindy',
    });

    expect(result.trustedMembers.level).toBe('server-tools-local-chat');
    expect(result.otherMembers.level).toBe('server-tools-local-chat');
    expect(result.degradedReason).toBe('server-tools-local-chat');
  });

  it('falls back to chat when read-only-project has no bound project directory', () => {
    const withoutProject = deriveGroupBotEffectivePermissions({
      serverAccess: 'tools',
      settings: settings({ guestPermission: 'read-only-project' }),
      runtime: { ...DEFAULT_GROUP_BOT_RUNTIME_STATE },
      effectiveProjectDir: null,
    });
    expect(withoutProject.trustedMembers.level).toBe('read-only-fallback-chat');
    expect(withoutProject.degradedReason).toBe('read-only-no-project');

    const withProject = deriveGroupBotEffectivePermissions({
      serverAccess: 'tools',
      settings: settings({ guestPermission: 'read-only-project' }),
      runtime: { ...DEFAULT_GROUP_BOT_RUNTIME_STATE },
      effectiveProjectDir: '/repos/cindy',
    });
    expect(withProject.trustedMembers.level).toBe('read-only-project');
    expect(withProject.degradedReason).toBeNull();
  });

  it('separates trusted members from ignored others and keeps crossSession disabled', () => {
    const autoResult = deriveGroupBotEffectivePermissions({
      serverAccess: 'tools',
      settings: settings({
        whoCanAsk: 'trusted',
        trustedMemberIds: ['u1', 'u2'],
        guestPermission: 'auto',
        allowGuestMemory: true,
      }),
      runtime: { ...DEFAULT_GROUP_BOT_RUNTIME_STATE },
      effectiveProjectDir: '/repos/cindy',
    });

    expect(autoResult.trustedMembers).toEqual({
      mode: 'trusted',
      count: 2,
      level: 'auto',
      crossSession: false,
      memoryRead: true,
    });
    expect(autoResult.otherMembers).toEqual({
      level: 'ignored',
      crossSession: false,
      memoryRead: false,
    });
    expect(autoResult.otherBotsAndAssistant).toEqual({
      otherBotsLevel: 'ignored',
      assistantHandoffRestricted: true,
      crossSession: false,
    });
    expect(autoResult.degradedReason).toBeNull();

    const sameAsOwner = deriveGroupBotEffectivePermissions({
      serverAccess: 'tools',
      settings: settings({
        whoCanAsk: 'all',
        guestPermission: 'same-as-owner',
      }),
      runtime: { ...DEFAULT_GROUP_BOT_RUNTIME_STATE },
      effectiveProjectDir: '/repos/cindy',
    });
    expect(sameAsOwner.trustedMembers.level).toBe('same-as-owner');
    expect(sameAsOwner.trustedMembers.crossSession).toBe(false);
    expect(sameAsOwner.otherMembers.level).toBe('same-as-owner');
    expect(sameAsOwner.otherMembers.crossSession).toBe(false);
  });

  it('prioritizes idle reply limit pause over other degradation reasons', () => {
    const result = deriveGroupBotEffectivePermissions({
      serverAccess: 'tools',
      settings: settings({
        guestPermission: 'chat',
        allowGuestMemory: true,
        idleGuestLimitEnabled: true,
        idleGuestLimitMax: 3,
      }),
      runtime: { consecutiveGuestReplies: 3, guestPaused: false, lastOwnerSeq: null },
      effectiveProjectDir: null,
    });

    expect(result.trustedMembers.level).toBe('paused');
    expect(result.trustedMembers.memoryRead).toBe(false);
    expect(result.otherMembers.level).toBe('paused');
    expect(result.otherMembers.memoryRead).toBe(false);
    expect(result.degradedReason).toBe('guests-paused');
  });
});

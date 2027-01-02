import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ ownerRoot: '' }));
vi.mock('../../appSessionState.js', () => ({
  ownerScopedUserDataPath: (...segments: string[]) => path.join(state.ownerRoot, ...segments),
}));
vi.mock('../../mcp-integrations/projectManagementCore.js', () => ({
  validateGroupProjectDir: vi.fn(async (dir: string) => ({ ok: true, dir })),
}));
vi.mock('../botLinkedProjectStoreCore.js', () => ({
  readBotLinkedProjects: vi.fn(async () => []),
}));

import {
  createGroupBotSettingsService,
  noteGroupBotOwnerActivity,
  readAllGroupBotSettings,
  readGroupBotSettingsEntry,
  recordGroupBotGuestReply,
  resumeGroupBotGuests,
  saveGroupBotSettingsPatch,
} from '../groupBotSettingsStore';
import {
  DEFAULT_GROUP_BOT_SETTINGS,
  GROUP_BOT_IDLE_LIMIT_MAX,
  GROUP_BOT_IDLE_LIMIT_MIN,
  GROUP_BOT_SYSTEM_PROMPT_MAX_CHARS,
  extractGroupBotProfileFallback,
  groupBotGuestPolicyCode,
  groupBotNeedsServerToolsGrant,
  normalizeGroupBotSettings,
} from '../../../shared/groupBotSettings';

const GROUP_ID = '11111111-1111-4111-8111-111111111111';
const BOT_ID = 'bot_test_1';

describe('groupBotSettingsStore', () => {
  beforeEach(() => {
    state.ownerRoot = mkdtempSync(path.join(os.tmpdir(), 'cindy-group-bot-settings-'));
  });

  afterEach(() => {
    if (state.ownerRoot) rmSync(state.ownerRoot, { recursive: true, force: true });
    state.ownerRoot = '';
  });

  it('returns defaults when no settings file exists yet', () => {
    const entry = readGroupBotSettingsEntry(GROUP_ID, BOT_ID);
    expect(entry.settings).toEqual(DEFAULT_GROUP_BOT_SETTINGS);
    expect(entry.runtime).toEqual({
      consecutiveGuestReplies: 0,
      guestPaused: false,
      lastOwnerSeq: null,
    });
  });

  it('persists patches atomically and normalizes bounds', () => {
    const saved = saveGroupBotSettingsPatch(GROUP_ID, BOT_ID, {
      projectMode: 'project',
      projectDir: '/repos/cindy',
      systemPrompt: 'Only answer Cindy questions.\nBe brief.',
      allowGuestMemory: true,
      whoCanAsk: 'trusted',
      trustedMemberIds: ['u1', 'u1', ' u2 ', ''],
      guestPermission: 'read-only-project',
      idleGuestLimitEnabled: true,
      idleGuestLimitMax: 5,
    });
    expect(saved.settings).toMatchObject({
      projectMode: 'project',
      projectDir: '/repos/cindy',
      systemPrompt: 'Only answer Cindy questions.\nBe brief.',
      allowGuestMemory: true,
      whoCanAsk: 'trusted',
      trustedMemberIds: ['u1', 'u2'],
      guestPermission: 'read-only-project',
      idleGuestLimitEnabled: true,
      idleGuestLimitMax: 5,
    });

    const reloaded = readAllGroupBotSettings(GROUP_ID);
    expect(reloaded[BOT_ID]?.settings).toEqual(saved.settings);
  });

  it('tracks consecutive guest replies, pauses at limit, resets on owner speech, and resumes manually', () => {
    saveGroupBotSettingsPatch(GROUP_ID, BOT_ID, {
      idleGuestLimitEnabled: true,
      idleGuestLimitMax: 2,
    });

    const afterFirst = recordGroupBotGuestReply(GROUP_ID, BOT_ID);
    expect(afterFirst.runtime.consecutiveGuestReplies).toBe(1);
    expect(afterFirst.runtime.guestPaused).toBe(false);

    const afterSecond = recordGroupBotGuestReply(GROUP_ID, BOT_ID);
    expect(afterSecond.runtime.consecutiveGuestReplies).toBe(2);
    expect(afterSecond.runtime.guestPaused).toBe(true);

    const afterOwner = noteGroupBotOwnerActivity(GROUP_ID, BOT_ID, '42');
    expect(afterOwner.runtime.consecutiveGuestReplies).toBe(0);
    expect(afterOwner.runtime.guestPaused).toBe(false);
    expect(afterOwner.runtime.lastOwnerSeq).toBe('42');

    recordGroupBotGuestReply(GROUP_ID, BOT_ID);
    const staleOwner = noteGroupBotOwnerActivity(GROUP_ID, BOT_ID, '42');
    expect(staleOwner.runtime.consecutiveGuestReplies).toBe(1);

    recordGroupBotGuestReply(GROUP_ID, BOT_ID);
    expect(readGroupBotSettingsEntry(GROUP_ID, BOT_ID).runtime.guestPaused).toBe(true);
    const resumed = resumeGroupBotGuests(GROUP_ID, BOT_ID);
    expect(resumed.runtime.consecutiveGuestReplies).toBe(0);
    expect(resumed.runtime.guestPaused).toBe(false);
  });

  it('normalizes invalid fields and maps guest permission tiers accurately', () => {
    const normalized = normalizeGroupBotSettings({
      projectMode: 'project',
      projectDir: '   ',
      idleGuestLimitMax: 999,
      systemPrompt: 'x'.repeat(GROUP_BOT_SYSTEM_PROMPT_MAX_CHARS + 50),
    });
    expect(normalized.projectMode).toBe('follow');
    expect(normalized.projectDir).toBeNull();
    expect(normalized.idleGuestLimitMax).toBe(GROUP_BOT_IDLE_LIMIT_MAX);
    expect(normalized.systemPrompt.length).toBe(GROUP_BOT_SYSTEM_PROMPT_MAX_CHARS);

    const lowClamp = normalizeGroupBotSettings({ idleGuestLimitMax: 0 });
    expect(lowClamp.idleGuestLimitMax).toBe(GROUP_BOT_IDLE_LIMIT_MIN);

    expect(groupBotGuestPolicyCode('chat')).toBeUndefined();
    expect(groupBotGuestPolicyCode('read-only-project')).toBe('ro');
    expect(groupBotGuestPolicyCode('auto')).toBe('auto');
    expect(groupBotGuestPolicyCode('same-as-owner')).toBe('full');

    expect(groupBotNeedsServerToolsGrant('chat')).toBe(false);
    expect(groupBotNeedsServerToolsGrant('read-only-project')).toBe(true);
    expect(groupBotNeedsServerToolsGrant('auto')).toBe(true);
    expect(groupBotNeedsServerToolsGrant('same-as-owner')).toBe(true);
  });

  it('prefers the resolved primary modelChain route over stale flat capability fields', () => {
    expect(extractGroupBotProfileFallback({
      harness: 'claude',
      model: 'stale-sonnet',
      providerId: 'stale-provider',
      agentDeviceId: 'stale-device',
      effort: 'low',
      modelChain: [{ harness: 'codex', model: 'gpt-5.4', providerId: 'openai', effort: 'high' }],
    })).toEqual({
      agentKind: 'codex',
      model: 'gpt-5.4',
      providerId: 'openai',
      agentDeviceId: null,
      effort: 'high',
    });

    expect(extractGroupBotProfileFallback({
      harness: 'pi',
      model: 'fallback-model',
      providerId: null,
      agentDeviceId: 'remote-box',
      effort: 'medium',
    })).toEqual({
      agentKind: 'pi',
      model: 'fallback-model',
      providerId: null,
      agentDeviceId: 'remote-box',
      effort: 'medium',
    });
  });

  it('validates projectDir on partial patches while already in project mode', async () => {
    const validateProjectDir = vi.fn(async (dir: string) => (
      dir === '/repos/registered' ? { ok: true as const, dir } : { ok: false as const }
    ));
    const service = createGroupBotSettingsService({
      ownerRoot: () => state.ownerRoot,
      getGroupProjectDir: async () => null,
      listVisibleProjectPaths: async () => ['/repos/registered'],
      validateProjectDir,
    });

    await service.set(GROUP_ID, BOT_ID, { projectMode: 'project', projectDir: '/repos/registered' });
    await expect(service.set(GROUP_ID, BOT_ID, { projectDir: '/repos/unregistered' })).rejects.toThrow();
    expect(readGroupBotSettingsEntry(GROUP_ID, BOT_ID).settings).toMatchObject({
      projectMode: 'project',
      projectDir: '/repos/registered',
    });
    expect(validateProjectDir).toHaveBeenCalledWith('/repos/unregistered');
  });

  it('preserves modelGroup and fastMode in profile fallback and fills modelGroup routes in service', async () => {
    expect(extractGroupBotProfileFallback({
      modelChain: [{
        harness: 'acp',
        model: 'gemini-4-neon',
        providerId: 'acp-plugin:antigravity:agy',
        agentDeviceId: 'share:agy',
        effort: 'high',
        fastMode: true,
        modelGroup: 'smart-auto',
      }],
    })).toEqual({
      agentKind: 'acp',
      model: 'gemini-4-neon',
      providerId: 'acp-plugin:antigravity:agy',
      agentDeviceId: 'share:agy',
      effort: 'high',
      fastMode: true,
      modelGroup: 'smart-auto',
    });

    const fillModelGroupRoute = vi.fn(async (route) => ({
      ...route,
      agentKind: 'codex' as const,
      model: 'gpt-5.4',
      providerId: 'openai',
    }));
    const service = createGroupBotSettingsService({
      ownerRoot: () => state.ownerRoot,
      getGroupProjectDir: async () => null,
      listVisibleProjectPaths: async () => [],
      readModelGroups: () => ({
        routes: [{ id: 'smart-auto', name: 'Smart Auto', strategy: 'order', candidates: [] }],
      }),
      fillModelGroupRoute,
    });

    const initial = await service.get(GROUP_ID, BOT_ID);
    expect(initial.modelGroups?.routes.map((route) => route.id)).toEqual(['smart-auto']);

    const saved = await service.set(GROUP_ID, BOT_ID, {
      modelRoute: {
        agentKind: 'claude-code',
        model: 'placeholder',
        providerId: null,
        modelGroup: 'smart-auto',
      },
    });
    expect(fillModelGroupRoute).toHaveBeenCalledOnce();
    expect(saved.settings.modelRoute).toMatchObject({
      agentKind: 'codex',
      model: 'gpt-5.4',
      providerId: 'openai',
      modelGroup: 'smart-auto',
    });
  });
});

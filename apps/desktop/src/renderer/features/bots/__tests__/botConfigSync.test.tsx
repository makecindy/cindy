// @vitest-environment jsdom
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { listBotSkills, readBotSkill } from '../../../../main/maker-ipc/botSkillStore';
import { botSkillSettingsList } from '../../../../main/maker-ipc/botSkillSettingsCore';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { buildCompanionProfileConfigSnapshot } from '../../../../main/companion-cloud/profileConfigSnapshot';
import {
  COMPANION_CAPABILITIES_KEY,
  COMPANION_PROFILE_KEY,
  COMPANION_SKILL_PREFIX,
} from '../../../../main/companion-cloud/uploader';
import { readBotSettingsPatch } from '../../../../main/localDb/ipc/botRemoteSettingsOps';
import { missingBotModelError } from '../../../../shared/ipc-errors';
import { rewriteToRemoteMediaOrigin } from '../../../../shared/remoteMediaUrl';
import type { BotProfile } from '../botStore';
import { setRemoteBotsSnapshot } from '../remoteBotsSnapshot';

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  addBotProfileAndWait: vi.fn(),
  setCanonicalBotSession: vi.fn(),
  updateBotProfile: vi.fn(),
  chooseBotAvatar: vi.fn(),
  localProfiles: [] as BotProfile[],
  devices: [] as Array<{
    deviceId: string;
    name: string;
    platform: string;
    app: string;
    online: boolean;
    remoteControlEnabled: boolean;
    controlEnabled: boolean;
    isSelf: boolean;
  }>,
  hostDeclaresBotSettings: vi.fn(),
  readBotSettingsCaps: vi.fn(),
  invokeBotSettings: vi.fn(),
  createRemoteBuddy: vi.fn(),
  loadLocalCapabilities: vi.fn(),
  retryRoster: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) => (values ? `${key}:${JSON.stringify(values)}` : key),
    i18n: { language: 'en' },
  }),
}));
vi.mock('../../../../main/maker-ipc/teammateGuide', () => ({}));
vi.mock('react-router-dom', () => ({ useNavigate: () => mocks.navigate }));
vi.mock('@/lib/toast', () => ({ toast: { success: mocks.toastSuccess, error: vi.fn() } }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => mocks.devices,
}));
vi.mock('../botStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../botStore')>()),
  useBotProfiles: () => mocks.localProfiles,
  addBotProfileAndWait: mocks.addBotProfileAndWait,
  setCanonicalBotSession: mocks.setCanonicalBotSession,
  updateBotProfile: mocks.updateBotProfile,
  chooseBotAvatar: mocks.chooseBotAvatar,
  getEffectiveBotModelChain: () => [],
}));
vi.mock('../remoteBotSettingsClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../remoteBotSettingsClient')>()),
  hostDeclaresBotSettings: mocks.hostDeclaresBotSettings,
  readBotSettingsCaps: mocks.readBotSettingsCaps,
  invokeBotSettings: mocks.invokeBotSettings,
}));
vi.mock('../createRemoteBuddy', () => ({
  createRemoteBuddy: mocks.createRemoteBuddy,
}));
vi.mock('../localBotSettingsTarget', () => ({
  localBotSettingsTarget: {
    capabilities: { load: mocks.loadLocalCapabilities },
  },
}));
vi.mock('../BotPortraitPicker', () => ({
  galleryPortrait: vi.fn(async () => 'data:image/png;base64,ZmFsbGJhY2s='),
}));
vi.mock('../useRemoteBots', () => ({
  retryRemoteBotRoster: mocks.retryRoster,
}));

const {
  BotConfigSyncError,
  partitionCapabilitiesForTarget,
  pickUniqueCopyName,
  sanitizePortableCapabilities,
  syncBotConfigAcrossDevices,
} = await import('../botConfigSync');
const { BotConfigSyncDialog } = await import('../BotConfigSyncDialog');

function makeLocalBot(overrides: Partial<BotProfile> = {}): BotProfile {
  return {
    id: 'bot_local_1',
    name: 'Analyst',
    description: 'Breaks down product metrics',
    identitySource: 'Think in cohorts.',
    userContextSource: 'Focus on weekly retention.',
    avatar: 'cindy-media://blobs/abc.png',
    avatarColor: 'teal',
    skills: ['sql-helper', 'missing-skill'],
    capabilities: {
      skillMode: 'allowlist',
      skillsExcluded: ['ignored'],
      toolsets: ['charts', 'rare-toolset'],
      toolsetMode: 'allowlist',
      mcpServers: ['mcp-1', 'mcp-2'],
      mcpMode: 'allowlist',
      memory: true,
      inputHandoff: false,
      allowSchedulerFollow: true,
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
      agentDeviceId: 'desk-a',
      modelChainOverride: [{ harness: 'claude', model: 'claude-sonnet-4-6', providerId: 'anthropic' }],
    } as BotProfile['capabilities'],
    status: 'active',
    enabled: true,
    createdAt: 1,
    canonicalSessionId: 'sess_local_1',
    sessions: [],
    ...overrides,
  };
}

let localSkillsSave: ReturnType<typeof vi.fn>;
let localSkillsSetEnabled: ReturnType<typeof vi.fn>;
let localSkillsDelete: ReturnType<typeof vi.fn>;
let localSkillsList: ReturnType<typeof vi.fn>;
let localSkillsRead: ReturnType<typeof vi.fn>;
let localCreateCanonicalSession: ReturnType<typeof vi.fn>;
let getCompanionProfileSnapshot: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  setDataOwnerGeneration('owner-a');
  setRemoteBotsSnapshot([], 'owner-a');
  mocks.localProfiles = [makeLocalBot()];
  mocks.devices = [
    {
      deviceId: 'desk-b',
      name: 'Studio Mac',
      platform: 'darwin',
      app: 'cindy',
      online: true,
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    },
  ];
  localSkillsSave = vi.fn(async () => undefined);
  localSkillsSetEnabled = vi.fn(async () => undefined);
  localSkillsDelete = vi.fn(async () => undefined);
  localSkillsList = vi.fn(async () => [{ slug: 'kpi-check', name: 'KPI Check', description: 'Checks KPIs', enabled: false }]);
  localSkillsRead = vi.fn(async () => ({
    slug: 'kpi-check',
    name: 'KPI Check',
    description: 'Checks KPIs',
    body: 'Verify numerator and denominator.',
    enabled: false,
  }));
  localCreateCanonicalSession = vi.fn(async ({ botId }: { botId: string }) => ({
    canonicalSessionId: `sess_${botId}`,
    session: { id: `sess_${botId}`, title: 'Analyst' },
  }));
  getCompanionProfileSnapshot = vi.fn();
  mocks.loadLocalCapabilities.mockResolvedValue({
    skill: [{ id: 'sql-helper', name: 'SQL Helper', available: true }],
    mcp: [{ id: 'mcp-1', name: 'Warehouse', available: true }],
    toolset: [{ id: 'charts', name: 'Charts', available: true }],
  });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      readCachedImageAsBase64: vi.fn(async () => ({ base64: 'YXZhdGFy', mimeType: 'image/png' })),
      deviceLink: {
        openLink: vi.fn(async () => ({})),
      },
      localDb: {
        bots: {
          createCanonicalSession: localCreateCanonicalSession,
          listSkills: localSkillsList,
          skills: {
            read: localSkillsRead,
            save: localSkillsSave,
            setEnabled: localSkillsSetEnabled,
            delete: localSkillsDelete,
          },
        },
      },
      maker: {
        getCompanionCloudState: vi.fn(async () => ({ enabled: true, selfDeviceId: 'desk-a', humanActorId: 'h1', actors: [], demotedBotIds: [] })),
        getCompanionProfileSnapshot,
      },
    },
  });
});

afterEach(cleanup);

describe('remote source skill completeness', () => {
  it.each([
    { label: 'legacy omitted entry', personalComplete: undefined, blocked: false, prune: false },
    { label: 'strict unreadable entry', personalComplete: false, blocked: true, prune: false },
    { label: 'complete healthy source', personalComplete: true, blocked: false, prune: true },
    { label: 'complete empty source', personalComplete: true, blocked: false, prune: true, empty: true },
    { label: 'legacy empty source', personalComplete: undefined, blocked: false, prune: false, empty: true },
  ])('preserves target skills for $label unless the source is complete', async ({ personalComplete, blocked, prune, empty }) => {
    mocks.hostDeclaresBotSettings.mockResolvedValue(true);
    mocks.readBotSettingsCaps.mockResolvedValue({ version: 1, ops: ['profile.get', 'capabilities.catalog', 'skills.read'] });
    mocks.invokeBotSettings.mockImplementation(async (_device, op) => {
      if (op === 'profile.get') return { profile: makeLocalBot({ id: 'remote-source' }) };
      if (op === 'capabilities.catalog') return {
        personalComplete,
        personal: empty ? [] : [
          { slug: 'hand-off', name: 'Hand Off', enabled: false },
          ...(blocked ? [{ slug: 'kpi-check', name: 'KPI Check', unreadable: true }] : []),
        ],
      };
      if (op === 'skills.read') return { slug: 'hand-off', name: 'Hand Off', description: '', body: 'Pass work along.' };
      return {};
    });
    mocks.updateBotProfile.mockResolvedValue(makeLocalBot());
    localSkillsList.mockResolvedValue([
      { slug: 'hand-off', name: 'Hand Off' }, { slug: 'kpi-check', name: 'KPI Check' }, { slug: 'old-report', name: 'Old Report' },
    ]);
    const result = await syncBotConfigAcrossDevices({
      source: { kind: 'remote', bot: { id: 'remote-source', name: 'Source', deviceId: 'desk-b', deviceName: 'Mac', online: true }, cloudSynced: false },
      target: { kind: 'local', mode: 'update', botId: 'bot_local_1', botName: 'Analyst' },
      locale: 'en', localProfiles: mocks.localProfiles,
    });
    if (empty) {
      expect(localSkillsSave).not.toHaveBeenCalled();
    } else {
      expect(localSkillsSave).toHaveBeenCalledWith('bot_local_1', expect.objectContaining({ slug: 'hand-off', body: 'Pass work along.' }));
      expect(localSkillsSetEnabled).toHaveBeenCalledWith('bot_local_1', 'hand-off', false);
    }
    expect(localSkillsDelete.mock.calls).toEqual(prune
      ? [...(empty ? [['bot_local_1', 'hand-off']] : []), ['bot_local_1', 'kpi-check'], ['bot_local_1', 'old-report']]
      : []);
    expect(result.failedPersonalSkills).toEqual(blocked ? ['KPI Check'] : []);
    expect(mocks.invokeBotSettings).toHaveBeenCalledWith('desk-b', 'capabilities.catalog', 'remote-source', { forConfigSync: true });
    expect(mocks.invokeBotSettings.mock.calls.filter(([, op]) => op === 'skills.read')).toHaveLength(empty ? 0 : 1);
  });
});

describe('botConfigSync pure helpers', () => {
  it('strips model routes and keeps only portable capability preferences', () => {
    const portable = sanitizePortableCapabilities(
      {
        skillMode: 'allowlist',
        skillsExcluded: ['ignored-skill'],
        mcpServers: ['mcp-a'],
        mcpMode: 'allowlist',
        mcpServerNames: { 'mcp-a': 'Linear', 'mcp-unused': 'Ignored' },
        toolsets: ['git'],
        memory: true,
        inputHandoff: false,
        model: 'claude-sonnet-4-6',
        providerId: 'anthropic',
        agentDeviceId: 'desk-a',
        modelOverride: { model: 'x' },
        modelChain: [{ harness: 'claude', model: 'x' }],
        modelChainOverride: [{ harness: 'claude', model: 'x' }],
        taskModelOverride: { harness: 'codex', model: 'y' },
        permissionMode: 'bypassPermissions',
      },
      ['s1'],
    );
    expect(portable).toEqual({
      skills: ['s1'],
      skillMode: 'allowlist',
      toolsets: ['git'],
      mcpServers: ['mcp-a'],
      mcpMode: 'allowlist',
      mcpServerNames: { 'mcp-a': 'Linear' },
      memory: true,
      inputHandoff: false,
    });
    expect(JSON.stringify(portable)).not.toContain('claude');
    expect(JSON.stringify(portable)).not.toContain('bypassPermissions');
    expect(JSON.stringify(portable)).not.toContain('skillsExcluded');
  });

  it('picks base name when free on target and appends numeric suffix on collision', () => {
    expect(pickUniqueCopyName('Analyst', ['Writer', 'Coder'])).toBe('Analyst');
    expect(pickUniqueCopyName('Analyst', ['analyst', 'Analyst-2'])).toBe('Analyst-3');
  });

  it('filters unavailable additions on update while reporting missing skills and MCPs by readable name', () => {
    const result = partitionCapabilitiesForTarget(
      {
        skills: ['sql-helper', 'missing-skill'],
        mcpServers: ['mcp-1', 'mcp-2'],
        mcpServerNames: { 'mcp-2': 'Secret DB' },
        toolsets: ['charts', 'rare-toolset'],
      },
      {
        skill: [{ id: 'sql-helper', name: 'SQL', available: true }],
        mcp: [{ id: 'mcp-1', name: 'MCP 1', available: true }],
        toolset: [{ id: 'charts', name: 'Charts', available: true }],
      },
      { filterUnavailableForUpdate: true },
    );
    expect(result.applicableSkills).toEqual(['sql-helper']);
    expect(result.applicableCapabilities.mcpServers).toEqual(['mcp-1']);
    expect(result.applicableCapabilities.toolsets).toEqual(['charts']);
    expect(result.missingSkills).toEqual(['missing-skill']);
    expect(result.missingMcpServers).toEqual(['Secret DB']);
    expect(result.missingToolsets).toEqual(['rare-toolset']);
  });

  it('treats unconfirmed catalog kinds as unknown when partitioning capabilities', () => {
    const result = partitionCapabilitiesForTarget(
      {
        skills: ['sql-helper', 'new-skill'],
        mcpServers: ['mcp-1', 'mcp-2'],
        toolsets: ['charts', 'rare-toolset'],
      },
      {
        skill: [{ id: 'personal:weekly', name: 'Weekly', available: true, personal: true }],
        mcp: [{ id: 'mcp-1', name: 'MCP 1', available: true }],
        toolset: [{ id: 'charts', name: 'Charts', available: true }],
        unconfirmed: { skill: true, mcp: true, toolset: true },
      },
      { filterUnavailableForUpdate: true, existing: { skills: ['sql-helper'], mcpServers: [], toolsets: [] } },
    );
    expect(result.applicableSkills).toEqual(['sql-helper', 'new-skill']);
    expect(result.applicableCapabilities.mcpServers).toEqual(['mcp-1', 'mcp-2']);
    expect(result.applicableCapabilities.toolsets).toEqual(['charts', 'rare-toolset']);
    expect(result.missingSkills).toEqual([]);
    expect(result.missingMcpServers).toEqual([]);
    expect(result.missingToolsets).toEqual([]);
  });
});

describe('syncBotConfigAcrossDevices', () => {
  it('copies an offline cloud companion snapshot to a new local buddy with personal skills and reports missing refs', async () => {
    getCompanionProfileSnapshot.mockResolvedValueOnce({
      ok: true,
      snapshot: {
        name: 'Cloud Writer',
        description: 'Writes docs',
        identitySource: 'Keep prose clear.',
        userContextSource: 'Use Chinese headings.',
        avatarImageBase64: 'Y2xvdWQ=',
        skills: [
          { slug: 'tone', name: 'Tone', description: 'Voice guide', body: 'Stay warm.', enabled: false },
        ],
        capabilities: {
          skills: ['sql-helper', 'cloud-only-skill'],
          skillMode: 'allowlist',
          mcpServers: ['mcp-1', 'mcp-2'],
          mcpMode: 'allowlist',
          mcpServerNames: { 'mcp-2': 'Cloud Notion' },
          memory: true,
        },
      },
    });
    mocks.addBotProfileAndWait.mockResolvedValueOnce({
      ...makeLocalBot({ id: 'bot_new_local', name: 'Cloud Writer', canonicalSessionId: 'sess_new' }),
    });

    const result = await syncBotConfigAcrossDevices({
      source: {
        kind: 'remote',
        bot: { id: 'bot_cloud', name: 'Cloud Writer', deviceId: 'desk-off', deviceName: 'Home Mac', online: false },
        cloudSynced: true,
      },
      target: { kind: 'local', mode: 'create', name: 'Cloud Writer' },
      locale: 'zh-CN',
      localProfiles: mocks.localProfiles,
    });

    expect(mocks.addBotProfileAndWait).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Cloud Writer',
      description: 'Writes docs',
      identitySource: 'Keep prose clear.',
      userContextSource: 'Use Chinese headings.',
      avatarImageBase64: 'Y2xvdWQ=',
      skills: ['sql-helper', 'cloud-only-skill'],
    }));
    const createCall = mocks.addBotProfileAndWait.mock.calls[0]![0];
    expect(createCall.templateId).toBeUndefined();
    expect(createCall.capabilities.modelChainOverride).toBeUndefined();
    expect(localSkillsSave).toHaveBeenCalledWith('bot_new_local', {
      slug: 'tone',
      name: 'Tone',
      description: 'Voice guide',
      body: 'Stay warm.',
    });
    expect(localSkillsSetEnabled).toHaveBeenCalledWith('bot_new_local', 'tone', false);
    expect(result.missingSkills).toEqual(['cloud-only-skill']);
    expect(result.missingMcpServers).toEqual(['Cloud Notion']);
  });

  it('copies a local buddy to an online remote computer without leaking model overrides or credentials', async () => {
    mocks.hostDeclaresBotSettings.mockResolvedValueOnce(true);
    mocks.readBotSettingsCaps.mockResolvedValueOnce({
      version: 1,
      ops: ['profile.update', 'capabilities.catalog', 'skills.save', 'skills.setEnabled'],
    });
    mocks.createRemoteBuddy.mockResolvedValueOnce('bot_remote_copy');
    mocks.invokeBotSettings.mockImplementation(async (_device, op) => {
      if (op === 'capabilities.catalog') {
        return {
          entries: {
            skill: [{ id: 'sql-helper', name: 'SQL', available: true }],
            mcp: [{ id: 'mcp-1', name: 'Warehouse', available: true }],
            toolset: [{ id: 'charts', name: 'Charts', available: true }],
          },
        };
      }
      return {};
    });

    const result = await syncBotConfigAcrossDevices({
      source: { kind: 'local', bot: makeLocalBot() },
      target: { kind: 'remote', deviceId: 'desk-b', deviceName: 'Studio Mac', mode: 'create', name: 'Analyst' },
      locale: 'en',
      localProfiles: mocks.localProfiles,
    });

    expect(mocks.createRemoteBuddy).toHaveBeenCalledTimes(1);
    const updateCalls = mocks.invokeBotSettings.mock.calls.filter(([, op]) => op === 'profile.update');
    expect(updateCalls).toHaveLength(1);
    const patch = updateCalls[0]![3].patch;
    expect(patch.description).toBe('Breaks down product metrics');
    expect(patch.identitySource).toBe('Think in cohorts.');
    expect(patch.skills).toEqual(['sql-helper']);
    expect(patch.capabilities.model).toBeUndefined();
    expect(patch.capabilities.modelChainOverride).toBeUndefined();
    expect(patch.capabilities.agentDeviceId).toBeUndefined();
    expect(patch.capabilities.skillsExcluded).toBeUndefined();
    expect(() => readBotSettingsPatch(patch)).not.toThrow();
    expect(mocks.invokeBotSettings).toHaveBeenCalledWith('desk-b', 'skills.save', 'bot_remote_copy', {
      slug: 'kpi-check',
      name: 'KPI Check',
      description: 'Checks KPIs',
      body: 'Verify numerator and denominator.',
    });
    expect(mocks.invokeBotSettings).toHaveBeenCalledWith('desk-b', 'skills.setEnabled', 'bot_remote_copy', {
      slug: 'kpi-check',
      enabled: false,
    });
    expect(result).toEqual({
      botId: 'bot_remote_copy',
      deviceId: 'desk-b',
      mode: 'create',
      missingSkills: ['missing-skill'],
      missingMcpServers: ['mcp-2'],
      missingToolsets: ['rare-toolset'],
      failedPersonalSkills: [],
    });
  });

  it('preserves requested capability IDs when target catalog is unreadable instead of silently clearing them', async () => {
    const partitioned = partitionCapabilitiesForTarget(
      {
        skills: ['sql-helper', 'missing-skill'],
        mcpServers: ['mcp-1', 'mcp-2'],
        toolsets: ['charts', 'rare-toolset'],
      },
      null,
      { filterUnavailableForUpdate: true },
    );
    expect(partitioned.applicableSkills).toEqual(['sql-helper', 'missing-skill']);
    expect(partitioned.applicableCapabilities.mcpServers).toEqual(['mcp-1', 'mcp-2']);
    expect(partitioned.applicableCapabilities.toolsets).toEqual(['charts', 'rare-toolset']);

    mocks.hostDeclaresBotSettings.mockResolvedValueOnce(true);
    mocks.readBotSettingsCaps.mockResolvedValueOnce({
      version: 1,
      ops: ['profile.update', 'skills.save', 'skills.setEnabled'],
    });
    mocks.createRemoteBuddy.mockResolvedValueOnce('bot_remote_no_catalog');
    mocks.invokeBotSettings.mockResolvedValue({});

    await syncBotConfigAcrossDevices({
      source: { kind: 'local', bot: makeLocalBot() },
      target: { kind: 'remote', deviceId: 'desk-b', deviceName: 'Studio Mac', mode: 'create', name: 'Analyst' },
      locale: 'en',
      localProfiles: mocks.localProfiles,
    });

    const updateCall = mocks.invokeBotSettings.mock.calls.find(([, op]) => op === 'profile.update');
    expect(updateCall?.[3].patch.skills).toEqual(['sql-helper', 'missing-skill']);
    expect(updateCall?.[3].patch.capabilities.mcpServers).toEqual(['mcp-1', 'mcp-2']);
    expect(updateCall?.[3].patch.capabilities.toolsets).toEqual(['charts', 'rare-toolset']);
  });

  it('fails explicitly when remote catalog fails and remote profile.update rejects unavailable additions', async () => {
    mocks.hostDeclaresBotSettings.mockResolvedValueOnce(true);
    mocks.readBotSettingsCaps.mockResolvedValueOnce({
      version: 1,
      ops: ['profile.update', 'capabilities.catalog'],
    });
    mocks.createRemoteBuddy.mockResolvedValueOnce('bot_remote_reject');
    mocks.invokeBotSettings.mockImplementation(async (_device, op) => {
      if (op === 'capabilities.catalog') throw new Error('Catalog timeout');
      if (op === 'profile.update') {
        const error = new Error('PRECONDITION_FAILED: capability unavailable');
        throw error;
      }
      return {};
    });

    await expect(
      syncBotConfigAcrossDevices({
        source: { kind: 'local', bot: makeLocalBot() },
        target: { kind: 'remote', deviceId: 'desk-b', deviceName: 'Studio Mac', mode: 'create', name: 'Analyst' },
        locale: 'en',
        localProfiles: mocks.localProfiles,
      }),
    ).rejects.toMatchObject({
      code: 'FAILED',
      createdTarget: { botId: 'bot_remote_reject', deviceId: 'desk-b', name: 'Analyst' },
    });
  });

  it('preserves portable non-image avatar when creating a remote buddy', async () => {
    mocks.hostDeclaresBotSettings.mockResolvedValueOnce(true);
    mocks.readBotSettingsCaps.mockResolvedValueOnce({
      version: 1,
      ops: ['profile.update', 'capabilities.catalog', 'skills.save', 'skills.setEnabled'],
    });
    mocks.createRemoteBuddy.mockResolvedValueOnce('bot_remote_emoji');
    mocks.invokeBotSettings.mockResolvedValue({});

    await syncBotConfigAcrossDevices({
      source: { kind: 'local', bot: makeLocalBot({ avatar: '🦊' }) },
      target: { kind: 'remote', deviceId: 'desk-b', deviceName: 'Studio Mac', mode: 'create', name: 'Fox' },
      locale: 'en',
      localProfiles: mocks.localProfiles,
    });

    const updateCall = mocks.invokeBotSettings.mock.calls.find(([, op]) => op === 'profile.update');
    expect(updateCall?.[3].patch.avatar).toBe('🦊');
  });

  it('applies enabled=true state and removes destination-only personal skills during overwrite updates', async () => {
    localSkillsList.mockResolvedValueOnce([
      { slug: 'kpi-check', name: 'KPI Check', description: 'Checks KPIs', enabled: true },
    ]);
    (window.electronAPI.localDb.bots.skills.read as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      slug: 'kpi-check',
      name: 'KPI Check',
      description: 'Checks KPIs',
      body: 'Verify numerator and denominator.',
      enabled: true,
    });
    mocks.hostDeclaresBotSettings.mockResolvedValueOnce(true);
    mocks.readBotSettingsCaps.mockResolvedValueOnce({
      version: 1,
      ops: ['profile.get', 'profile.update', 'capabilities.catalog', 'skills.save', 'skills.setEnabled', 'skills.delete'],
    });
    mocks.invokeBotSettings.mockImplementation(async (_device, op) => {
      if (op === 'profile.get') return { profile: makeLocalBot({ id: 'bot_remote_existing' }) };
      if (op === 'capabilities.catalog') {
        return {
          entries: {
            skill: [{ id: 'sql-helper', name: 'SQL', available: true }],
            mcp: [{ id: 'mcp-1', name: 'Warehouse', available: true }],
            toolset: [{ id: 'charts', name: 'Charts', available: true }],
          },
          personal: [
            { slug: 'kpi-check', name: 'KPI Check', enabled: false },
            { slug: 'stale-skill', name: 'Stale Skill', enabled: true },
          ],
        };
      }
      return {};
    });

    await syncBotConfigAcrossDevices({
      source: { kind: 'local', bot: makeLocalBot() },
      target: { kind: 'remote', deviceId: 'desk-b', deviceName: 'Studio Mac', mode: 'update', botId: 'bot_remote_existing', botName: 'Existing' },
      locale: 'en',
      localProfiles: mocks.localProfiles,
    });

    expect(mocks.invokeBotSettings).toHaveBeenCalledWith('desk-b', 'skills.setEnabled', 'bot_remote_existing', {
      slug: 'kpi-check',
      enabled: true,
    });
    expect(mocks.invokeBotSettings).toHaveBeenCalledWith('desk-b', 'skills.delete', 'bot_remote_existing', {
      slug: 'stale-skill',
    });

    mocks.updateBotProfile.mockResolvedValueOnce(makeLocalBot({ id: 'bot_local_target' }));
    localSkillsList.mockResolvedValueOnce([
      { slug: 'old-local-only', name: 'Old Local Only', description: '', enabled: true },
    ]);
    getCompanionProfileSnapshot.mockResolvedValueOnce({
      ok: true,
      snapshot: {
        name: 'Clean Source',
        description: 'No personal skills',
        identitySource: 'Be concise.',
        userContextSource: '',
        skills: [],
        capabilities: { memory: true },
      },
    });

    await syncBotConfigAcrossDevices({
      source: {
        kind: 'remote',
        bot: { id: 'bot_clean', name: 'Clean Source', deviceId: 'desk-off', deviceName: 'Home Mac', online: false },
        cloudSynced: true,
      },
      target: { kind: 'local', mode: 'update', botId: 'bot_local_1', botName: 'Analyst' },
      locale: 'en',
      localProfiles: mocks.localProfiles,
    });

    expect(localSkillsDelete).toHaveBeenCalledWith('bot_local_target', 'old-local-only');
  });

  it('falls back to cloud snapshot when an online cloud-synced source fails to load its skill catalog', async () => {
    mocks.hostDeclaresBotSettings.mockResolvedValueOnce(true);
    mocks.readBotSettingsCaps.mockResolvedValueOnce({
      version: 1,
      ops: ['profile.get', 'capabilities.catalog', 'skills.read'],
    });
    mocks.invokeBotSettings.mockImplementation(async (_device, op) => {
      if (op === 'profile.get') return { profile: makeLocalBot({ id: 'bot_online_cloud', name: 'Online Cloud' }) };
      if (op === 'capabilities.catalog') throw new Error('Catalog RPC failed');
      return {};
    });
    getCompanionProfileSnapshot.mockResolvedValueOnce({
      ok: true,
      snapshot: {
        name: 'Online Cloud',
        description: 'Fallback description',
        identitySource: 'Fallback persona.',
        userContextSource: '',
        skills: [{ slug: 'cloud-skill', name: 'Cloud Skill', description: 'From snapshot', body: 'Use snapshot.', enabled: true }],
        capabilities: { memory: true },
      },
    });
    mocks.addBotProfileAndWait.mockResolvedValueOnce(makeLocalBot({ id: 'bot_fallback_new', name: 'Online Cloud' }));

    await syncBotConfigAcrossDevices({
      source: {
        kind: 'remote',
        bot: { id: 'bot_online_cloud', name: 'Online Cloud', deviceId: 'desk-b', deviceName: 'Studio Mac', online: true },
        cloudSynced: true,
      },
      target: { kind: 'local', mode: 'create', name: 'Online Cloud' },
      locale: 'en',
      localProfiles: mocks.localProfiles,
    });

    expect(getCompanionProfileSnapshot).toHaveBeenCalledWith('bot_online_cloud');
    expect(localSkillsSave).toHaveBeenCalledWith('bot_fallback_new', {
      slug: 'cloud-skill',
      name: 'Cloud Skill',
      description: 'From snapshot',
      body: 'Use snapshot.',
    });
  });

  it('refuses to copy default Cindy identity', async () => {
    await expect(
      syncBotConfigAcrossDevices({
        source: { kind: 'local', bot: makeLocalBot({ id: 'cindy-default', templateId: 'cindy', name: 'Cindy' }) },
        target: { kind: 'local', mode: 'create', name: 'Cindy-2' },
        locale: 'en',
        localProfiles: mocks.localProfiles,
      }),
    ).rejects.toMatchObject({ code: 'CINDY_IDENTITY_BLOCKED' });
  });

  it('fails clearly with PROFILE_SNAPSHOT_MISSING when cloud snapshot is missing', async () => {
    getCompanionProfileSnapshot.mockResolvedValueOnce({ ok: false, code: 'PROFILE_SNAPSHOT_MISSING' });
    await expect(
      syncBotConfigAcrossDevices({
        source: {
          kind: 'remote',
          bot: { id: 'bot_missing', name: 'Ghost', deviceId: 'desk-off', deviceName: 'Home Mac', online: false },
          cloudSynced: true,
        },
        target: { kind: 'local', mode: 'create', name: 'Ghost' },
        locale: 'en',
        localProfiles: mocks.localProfiles,
      }),
    ).rejects.toBeInstanceOf(BotConfigSyncError);
  });

  it('emits remote profile.update patches accepted by readBotSettingsPatch, gates systemSkillsOff on skills.core, and normalizes avatarColor', async () => {
    const sourceWithExtras = makeLocalBot({
      avatarColor: '  teal  ',
      capabilities: {
        ...makeLocalBot().capabilities,
        skillsExcluded: ['legacy-excluded'],
        systemSkillsOff: ['core-weather'],
      } as BotProfile['capabilities'],
    });
    mocks.hostDeclaresBotSettings.mockResolvedValueOnce(true);
    mocks.readBotSettingsCaps.mockResolvedValueOnce({
      version: 1,
      ops: ['profile.update', 'capabilities.catalog'],
    });
    mocks.createRemoteBuddy.mockResolvedValueOnce('bot_remote_old_peer');
    mocks.invokeBotSettings.mockResolvedValue({});

    await syncBotConfigAcrossDevices({
      source: { kind: 'local', bot: sourceWithExtras },
      target: { kind: 'remote', deviceId: 'desk-b', deviceName: 'Studio Mac', mode: 'create', name: 'Analyst' },
      locale: 'en',
      localProfiles: mocks.localProfiles,
    });

    const oldPeerUpdate = mocks.invokeBotSettings.mock.calls.find(([, op]) => op === 'profile.update');
    expect(oldPeerUpdate).toBeTruthy();
    const oldPeerPatch = oldPeerUpdate![3].patch;
    expect(() => readBotSettingsPatch(oldPeerPatch)).not.toThrow();
    expect(oldPeerPatch.avatarColor).toBe('teal');
    expect(oldPeerPatch.capabilities.skillsExcluded).toBeUndefined();
    expect(oldPeerPatch.capabilities.systemSkillsOff).toBeUndefined();

    mocks.invokeBotSettings.mockClear();
    mocks.updateBotProfile.mockClear();
    mocks.hostDeclaresBotSettings.mockResolvedValueOnce(true);
    mocks.readBotSettingsCaps.mockResolvedValueOnce({
      version: 1,
      ops: ['profile.update', 'capabilities.catalog', 'skills.core'],
    });
    mocks.createRemoteBuddy.mockResolvedValueOnce('bot_remote_new_peer');

    await syncBotConfigAcrossDevices({
      source: {
        kind: 'local',
        bot: makeLocalBot({
          avatarColor: 'x'.repeat(40),
          capabilities: {
            ...makeLocalBot().capabilities,
            skillsExcluded: ['legacy-excluded'],
            systemSkillsOff: ['core-weather'],
          } as BotProfile['capabilities'],
        }),
      },
      target: { kind: 'remote', deviceId: 'desk-b', deviceName: 'Studio Mac', mode: 'create', name: 'Analyst-2' },
      locale: 'en',
      localProfiles: mocks.localProfiles,
    });

    const newPeerUpdate = mocks.invokeBotSettings.mock.calls.find(([, op]) => op === 'profile.update');
    expect(newPeerUpdate).toBeTruthy();
    const newPeerPatch = newPeerUpdate![3].patch;
    expect(() => readBotSettingsPatch(newPeerPatch)).not.toThrow();
    expect(newPeerPatch.avatarColor).toBeUndefined();
    expect(newPeerPatch.capabilities.skillsExcluded).toBeUndefined();
    expect(newPeerPatch.capabilities.systemSkillsOff).toEqual(['core-weather']);
  });

  it('keeps target skills on incomplete local scans and prunes again after a complete empty scan', async () => {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bot-config-sync-'));
    const bot = makeLocalBot();
    const home = path.join(userDataDir, 'bots', bot.id);
    const active = path.join(home, 'workspace', '.agents', 'skills');
    const disabled = path.join(home, 'disabled-skills');
    const access = { projectMode: true };
    localSkillsList.mockImplementation(async (id: string, purpose?: string) => {
      const unreadable = purpose === 'config-sync' ? new Set<string>() : undefined;
      return botSkillSettingsList(await listBotSkills(userDataDir, id, true, true, access, unreadable), unreadable);
    });
    localSkillsRead.mockImplementation((id: string, slug: string) => readBotSkill(userDataDir, id, slug, access));
    mocks.hostDeclaresBotSettings.mockResolvedValue(true);
    mocks.readBotSettingsCaps.mockResolvedValue({
      version: 1,
      ops: ['profile.get', 'profile.update', 'capabilities.catalog', 'skills.save', 'skills.setEnabled', 'skills.delete'],
    });
    mocks.invokeBotSettings.mockImplementation(async (_device, op) => {
      if (op === 'profile.get') return { profile: makeLocalBot({ id: 'existing' }) };
      if (op === 'capabilities.catalog') return {
        entries: { skill: [], mcp: [], toolset: [] },
        personal: [{ slug: 'kpi', name: 'KPI' }, { slug: 'stale', name: 'Stale' }],
      };
      return {};
    });
    const sync = () => syncBotConfigAcrossDevices({
      source: { kind: 'local', bot },
      target: { kind: 'remote', deviceId: 'desk-b', deviceName: 'Studio Mac', mode: 'update', botId: 'existing', botName: 'Existing' },
      locale: 'en',
      localProfiles: mocks.localProfiles,
    });
    try {
      await fs.mkdir(path.join(active, 'kpi'), { recursive: true });
      await fs.mkdir(path.join(disabled, 'good'), { recursive: true });
      await fs.writeFile(path.join(active, 'kpi', 'SKILL.md'), 'Check KPIs.');
      await fs.writeFile(path.join(disabled, 'good', 'skill.md'), 'Good skill.');
      const read = fs.readFile;
      const denied = vi.spyOn(fs, 'readFile').mockImplementation(async (file, options) => {
        if (file === path.join(active, 'kpi', 'SKILL.md')) throw Object.assign(new Error('denied'), { code: 'EACCES' });
        return read(file, options);
      });
      try {
        expect((await listBotSkills(userDataDir, bot.id, true, true, access)).map(skill => skill.slug)).toEqual(['good']);
        expect((await sync()).failedPersonalSkills).toEqual(['kpi']);
        expect(localSkillsRead).toHaveBeenCalledTimes(1);
        expect(mocks.invokeBotSettings).toHaveBeenCalledWith('desk-b', 'skills.setEnabled', 'existing', { slug: 'good', enabled: false });
        expect(mocks.invokeBotSettings.mock.calls.map(call => call[1])).not.toContain('skills.delete');
      } finally { denied.mockRestore(); }

      mocks.invokeBotSettings.mockClear();
      for (const directory of [active, disabled]) {
        const readdir = fs.readdir;
        const fault = vi.spyOn(fs, 'readdir').mockImplementation(async (dir, options) => {
          if (dir === directory) throw Object.assign(new Error('I/O failure'), { code: 'EIO' });
          return readdir(dir, options);
        });
        try {
          await expect(sync()).rejects.toMatchObject({ code: 'FAILED' });
          expect(mocks.invokeBotSettings).not.toHaveBeenCalled();
        } finally { fault.mockRestore(); }
      }
      await fs.rm(active, { recursive: true });
      await fs.rm(path.join(disabled, 'good'), { recursive: true });
      expect((await sync()).failedPersonalSkills).toEqual([]);
      expect(mocks.invokeBotSettings.mock.calls.filter(call => call[1] === 'skills.delete').map(call => call[3].slug))
        .toEqual(['kpi', 'stale']);
    } finally {
      await fs.rm(userDataDir, { recursive: true, force: true });
    }
  });

  it('aborts before mutating target when local listSkills fails', async () => {
    localSkillsList.mockRejectedValueOnce(new Error('SQLite busy'));
    mocks.hostDeclaresBotSettings.mockResolvedValueOnce(true);
    mocks.readBotSettingsCaps.mockResolvedValueOnce({
      version: 1,
      ops: ['profile.get', 'profile.update', 'capabilities.catalog', 'skills.save', 'skills.delete'],
    });

    await expect(
      syncBotConfigAcrossDevices({
        source: { kind: 'local', bot: makeLocalBot() },
        target: { kind: 'remote', deviceId: 'desk-b', deviceName: 'Studio Mac', mode: 'update', botId: 'bot_remote_1', botName: 'Existing' },
        locale: 'en',
        localProfiles: mocks.localProfiles,
      }),
    ).rejects.toMatchObject({ code: 'FAILED' });

    expect(mocks.createRemoteBuddy).not.toHaveBeenCalled();
    expect(mocks.invokeBotSettings).not.toHaveBeenCalled();
    expect(mocks.updateBotProfile).not.toHaveBeenCalled();
    expect(localSkillsDelete).not.toHaveBeenCalled();
  });

  it('skips destination skills.delete and reports failedPersonalSkills when any source skill read fails or is empty', async () => {
    localSkillsList.mockResolvedValueOnce([
      { slug: 'good-skill', name: 'Good Skill', description: 'OK', enabled: true },
      { slug: 'broken-skill', name: 'Broken Skill', description: 'Unreadable', enabled: true },
    ]);
    localSkillsRead.mockImplementation(async (_botId: string, slug: string) => {
      if (slug === 'good-skill') {
        return { slug: 'good-skill', name: 'Good Skill', description: 'OK', body: 'Run checks.', enabled: true };
      }
      throw new Error('EACCES');
    });
    mocks.hostDeclaresBotSettings.mockResolvedValueOnce(true);
    mocks.readBotSettingsCaps.mockResolvedValueOnce({
      version: 1,
      ops: ['profile.get', 'profile.update', 'capabilities.catalog', 'skills.save', 'skills.setEnabled', 'skills.delete'],
    });
    mocks.invokeBotSettings.mockImplementation(async (_device, op) => {
      if (op === 'profile.get') return { profile: makeLocalBot({ id: 'bot_remote_existing' }) };
      if (op === 'capabilities.catalog') {
        return {
          entries: { skill: [], mcp: [], toolset: [] },
          personal: [{ slug: 'stale-skill', name: 'Stale Skill', enabled: true }],
        };
      }
      return {};
    });

    const remoteResult = await syncBotConfigAcrossDevices({
      source: { kind: 'local', bot: makeLocalBot() },
      target: { kind: 'remote', deviceId: 'desk-b', deviceName: 'Studio Mac', mode: 'update', botId: 'bot_remote_existing', botName: 'Existing' },
      locale: 'en',
      localProfiles: mocks.localProfiles,
    });

    expect(remoteResult.failedPersonalSkills).toContain('Broken Skill');
    expect(mocks.invokeBotSettings).toHaveBeenCalledWith('desk-b', 'skills.save', 'bot_remote_existing', expect.objectContaining({ slug: 'good-skill' }));
    expect(mocks.invokeBotSettings).not.toHaveBeenCalledWith('desk-b', 'skills.delete', expect.anything(), expect.anything());

    localSkillsList.mockResolvedValueOnce([{ slug: 'empty-skill', name: 'Empty Skill', description: '', enabled: true }]);
    localSkillsRead.mockResolvedValueOnce({ slug: 'empty-skill', name: 'Empty Skill', description: '', body: '   ', enabled: true });
    mocks.updateBotProfile.mockResolvedValueOnce(makeLocalBot({ id: 'bot_local_target' }));
    localSkillsList.mockResolvedValueOnce([{ slug: 'keep-local-skill', name: 'Keep Local', description: '', enabled: true }]);

    const localResult = await syncBotConfigAcrossDevices({
      source: { kind: 'local', bot: makeLocalBot() },
      target: { kind: 'local', mode: 'update', botId: 'bot_local_1', botName: 'Analyst' },
      locale: 'en',
      localProfiles: mocks.localProfiles,
    });

    expect(localResult.failedPersonalSkills).toContain('Empty Skill');
    expect(localSkillsDelete).not.toHaveBeenCalled();
  });

  it('skips destination skills.delete when an online non-cloud remote source lacks skills.read or catalog.personal, and falls back to cloud snapshot when cloudSynced', async () => {
    mocks.hostDeclaresBotSettings.mockResolvedValueOnce(true);
    mocks.readBotSettingsCaps.mockResolvedValueOnce({ version: 1, ops: ['profile.get'] });
    mocks.invokeBotSettings.mockImplementationOnce(async (_device, op) => {
      if (op === 'profile.get') return { profile: makeLocalBot({ id: 'bot_remote_legacy' }) };
      return {};
    });
    mocks.updateBotProfile.mockResolvedValueOnce(makeLocalBot({ id: 'bot_local_1' }));
    localSkillsList.mockResolvedValueOnce([{ slug: 'keep-me', name: 'Keep Me', description: '', enabled: true }]);

    await syncBotConfigAcrossDevices({
      source: {
        kind: 'remote',
        bot: { id: 'bot_remote_legacy', name: 'Legacy Remote', deviceId: 'desk-b', deviceName: 'Studio Mac', online: true },
        cloudSynced: false,
      },
      target: { kind: 'local', mode: 'update', botId: 'bot_local_1', botName: 'Analyst' },
      locale: 'en',
      localProfiles: mocks.localProfiles,
    });
    expect(localSkillsDelete).not.toHaveBeenCalled();

    mocks.hostDeclaresBotSettings.mockResolvedValueOnce(true);
    mocks.readBotSettingsCaps.mockResolvedValueOnce({ version: 1, ops: ['profile.get', 'capabilities.catalog', 'skills.read'] });
    mocks.invokeBotSettings.mockImplementation(async (_device, op) => {
      if (op === 'profile.get') return { profile: makeLocalBot({ id: 'bot_remote_partial' }) };
      if (op === 'capabilities.catalog') return { entries: { skill: [], mcp: [], toolset: [] } };
      return {};
    });
    mocks.updateBotProfile.mockResolvedValueOnce(makeLocalBot({ id: 'bot_local_1' }));
    localSkillsList.mockResolvedValueOnce([{ slug: 'keep-me', name: 'Keep Me', description: '', enabled: true }]);

    await syncBotConfigAcrossDevices({
      source: {
        kind: 'remote',
        bot: { id: 'bot_remote_partial', name: 'Partial Remote', deviceId: 'desk-b', deviceName: 'Studio Mac', online: true },
        cloudSynced: false,
      },
      target: { kind: 'local', mode: 'update', botId: 'bot_local_1', botName: 'Analyst' },
      locale: 'en',
      localProfiles: mocks.localProfiles,
    });
    expect(localSkillsDelete).not.toHaveBeenCalled();

    mocks.hostDeclaresBotSettings.mockResolvedValueOnce(true);
    mocks.readBotSettingsCaps.mockResolvedValueOnce({ version: 1, ops: ['profile.get'] });
    mocks.invokeBotSettings.mockImplementationOnce(async (_device, op) => {
      if (op === 'profile.get') return { profile: makeLocalBot({ id: 'bot_cloud_fallback' }) };
      return {};
    });
    const builtCloudFallback = await buildCompanionProfileConfigSnapshot({
      actor: { id: 'actor_cloud_fallback', externalId: 'bot_cloud_fallback', name: 'Cloud Synced' },
      restoreAvatar: async () => ({ portable: '' }),
      rows: [
        {
          key: COMPANION_PROFILE_KEY,
          value: {
            name: 'Cloud Synced',
            description: 'Has frontmatter-only skill',
            soul: 'Keep steady.',
            user: '',
            systemPrompt: '',
          },
        },
        {
          key: COMPANION_CAPABILITIES_KEY,
          value: { memory: true },
        },
        {
          key: `${COMPANION_SKILL_PREFIX}valid-cloud`,
          value: {
            slug: 'valid-cloud',
            content: '---\nname: "Valid Cloud"\ndescription: "Keeps work steady"\n---\n\nKeep working.\n',
          },
        },
        {
          key: `${COMPANION_SKILL_PREFIX}blank-cloud`,
          value: {
            slug: 'blank-cloud',
            content: '---\nname: "Blank Cloud"\n---\n   \n',
          },
        },
        {
          key: `${COMPANION_SKILL_PREFIX}deleted-cloud`,
          value: null,
        },
      ],
    });
    getCompanionProfileSnapshot.mockResolvedValueOnce(builtCloudFallback);
    mocks.updateBotProfile.mockResolvedValueOnce(makeLocalBot({ id: 'bot_local_1' }));

    const cloudResult = await syncBotConfigAcrossDevices({
      source: {
        kind: 'remote',
        bot: { id: 'bot_cloud_fallback', name: 'Cloud Synced', deviceId: 'desk-b', deviceName: 'Studio Mac', online: true },
        cloudSynced: true,
      },
      target: { kind: 'local', mode: 'update', botId: 'bot_local_1', botName: 'Analyst' },
      locale: 'en',
      localProfiles: mocks.localProfiles,
    });
    expect(getCompanionProfileSnapshot).toHaveBeenCalledWith('bot_cloud_fallback');
    expect(localSkillsSave).toHaveBeenCalledWith('bot_local_1', {
      slug: 'valid-cloud',
      name: 'Valid Cloud',
      description: 'Keeps work steady',
      body: 'Keep working.',
    });
    expect(cloudResult.failedPersonalSkills).toEqual(['Blank Cloud']);
    expect(localSkillsDelete).not.toHaveBeenCalled();

    const builtCloudEmptySlug = await buildCompanionProfileConfigSnapshot({
      actor: { id: 'actor_cloud_empty_slug', externalId: 'bot_cloud_empty_slug', name: 'Cloud Empty Slug' },
      restoreAvatar: async () => ({ portable: '' }),
      rows: [
        {
          key: COMPANION_PROFILE_KEY,
          value: {
            name: 'Cloud Empty Slug',
            description: 'Corrupt empty-slug skill row',
            soul: 'Keep steady.',
            user: '',
            systemPrompt: '',
          },
        },
        {
          key: COMPANION_SKILL_PREFIX,
          value: { content: 'orphan' },
        },
      ],
    });
    getCompanionProfileSnapshot.mockResolvedValueOnce(builtCloudEmptySlug);
    mocks.updateBotProfile.mockResolvedValueOnce(makeLocalBot({ id: 'bot_local_1' }));

    const emptySlugCloudResult = await syncBotConfigAcrossDevices({
      source: {
        kind: 'remote',
        bot: { id: 'bot_cloud_empty_slug', name: 'Cloud Empty Slug', deviceId: 'desk-off', deviceName: 'Home Mac', online: false },
        cloudSynced: true,
      },
      target: { kind: 'local', mode: 'update', botId: 'bot_local_1', botName: 'Analyst' },
      locale: 'en',
      localProfiles: mocks.localProfiles,
    });
    expect(emptySlugCloudResult.failedPersonalSkills).toEqual([]);
    expect(localSkillsDelete).not.toHaveBeenCalled();

    const builtCloudTombstoneOnly = await buildCompanionProfileConfigSnapshot({
      actor: { id: 'actor_cloud_clean', externalId: 'bot_cloud_clean', name: 'Cloud Clean' },
      restoreAvatar: async () => ({ portable: '' }),
      rows: [
        {
          key: COMPANION_PROFILE_KEY,
          value: {
            name: 'Cloud Clean',
            description: 'Tombstone only',
            soul: 'Keep steady.',
            user: '',
            systemPrompt: '',
          },
        },
        {
          key: `${COMPANION_SKILL_PREFIX}deleted-skill`,
          value: null,
        },
      ],
    });
    getCompanionProfileSnapshot.mockResolvedValueOnce(builtCloudTombstoneOnly);
    mocks.updateBotProfile.mockResolvedValueOnce(makeLocalBot({ id: 'bot_local_1' }));
    localSkillsList.mockReset();
    localSkillsList.mockResolvedValueOnce([
      { slug: 'stale-local', name: 'Stale Local', description: '', enabled: true },
    ]);

    const cleanCloudResult = await syncBotConfigAcrossDevices({
      source: {
        kind: 'remote',
        bot: { id: 'bot_cloud_clean', name: 'Cloud Clean', deviceId: 'desk-off', deviceName: 'Home Mac', online: false },
        cloudSynced: true,
      },
      target: { kind: 'local', mode: 'update', botId: 'bot_local_1', botName: 'Analyst' },
      locale: 'en',
      localProfiles: mocks.localProfiles,
    });
    expect(cleanCloudResult.failedPersonalSkills).toEqual([]);
    expect(localSkillsDelete).toHaveBeenCalledWith('bot_local_1', 'stale-local');
    localSkillsDelete.mockClear();

    mocks.hostDeclaresBotSettings.mockResolvedValueOnce(true);
    mocks.readBotSettingsCaps.mockResolvedValueOnce({ version: 1, ops: ['profile.get', 'capabilities.catalog', 'skills.read'] });
    mocks.invokeBotSettings.mockImplementation(async (_device, op) => {
      if (op === 'profile.get') return { profile: makeLocalBot({ id: 'bot_cloud_disconnect' }) };
      if (op === 'capabilities.catalog') return { entries: {}, personal: [{ slug: 's1', name: 'S1', enabled: true }] };
      if (op === 'skills.read') throw new Error('[DEVICE_LINK_NOT_CONNECTED] disconnected mid-read');
      return {};
    });
    getCompanionProfileSnapshot.mockResolvedValueOnce({
      ok: true,
      snapshot: {
        name: 'Cloud Disconnect Fallback',
        description: 'Recovered from snapshot',
        identitySource: 'Steady.',
        userContextSource: '',
        skills: [{ slug: 'from-cloud', name: 'From Cloud', description: '', body: 'Recovered body.', enabled: true }],
        capabilities: { memory: true },
      },
    });
    mocks.addBotProfileAndWait.mockResolvedValueOnce(makeLocalBot({ id: 'bot_local_from_cloud_disconnect' }));

    await syncBotConfigAcrossDevices({
      source: {
        kind: 'remote',
        bot: { id: 'bot_cloud_disconnect', name: 'Cloud Disconnect', deviceId: 'desk-b', deviceName: 'Studio Mac', online: true },
        cloudSynced: true,
      },
      target: { kind: 'local', mode: 'create', name: 'Cloud Disconnect' },
      locale: 'en',
      localProfiles: mocks.localProfiles,
    });
    expect(getCompanionProfileSnapshot).toHaveBeenCalledWith('bot_cloud_disconnect');
    expect(localSkillsSave).toHaveBeenCalledWith('bot_local_from_cloud_disconnect', expect.objectContaining({ slug: 'from-cloud' }));

    mocks.invokeBotSettings.mockClear();
    mocks.updateBotProfile.mockClear();
    mocks.hostDeclaresBotSettings.mockResolvedValueOnce(true);
    mocks.readBotSettingsCaps.mockResolvedValueOnce({ version: 1, ops: ['profile.get', 'capabilities.catalog', 'skills.read'] });
    mocks.invokeBotSettings.mockImplementation(async (_device, op) => {
      if (op === 'profile.get') return { profile: makeLocalBot({ id: 'bot_timeout_noncloud' }) };
      if (op === 'capabilities.catalog') {
        return {
          entries: {},
          personal: [
            { slug: 's1', name: 'S1', enabled: true },
            { slug: 's2', name: 'S2', enabled: true },
          ],
        };
      }
      if (op === 'skills.read') throw new Error('[DEVICE_LINK_TIMEOUT] request timed out');
      return {};
    });

    await expect(
      syncBotConfigAcrossDevices({
        source: {
          kind: 'remote',
          bot: { id: 'bot_timeout_noncloud', name: 'Timeout Remote', deviceId: 'desk-b', deviceName: 'Studio Mac', online: true },
          cloudSynced: false,
        },
        target: { kind: 'local', mode: 'update', botId: 'bot_local_1', botName: 'Analyst' },
        locale: 'en',
        localProfiles: mocks.localProfiles,
      }),
    ).rejects.toMatchObject({ code: 'FAILED' });
    expect(mocks.invokeBotSettings.mock.calls.filter(([, op]) => op === 'skills.read')).toHaveLength(1);
    expect(mocks.updateBotProfile).not.toHaveBeenCalled();
  });

  it('ensures local canonical session on create and update when missing, and maps BOT_MODEL_REQUIRED to MODEL_REQUIRED', async () => {
    getCompanionProfileSnapshot.mockResolvedValueOnce({
      ok: true,
      snapshot: {
        name: 'Fresh Local',
        description: 'Needs canonical session',
        identitySource: 'Be thorough.',
        userContextSource: '',
        skills: [{ slug: 'checklist', name: 'Checklist', description: '', body: 'Verify steps.', enabled: true }],
        capabilities: {
          skills: ['sql-helper', 'missing-skill'],
          mcpServers: ['mcp-1', 'mcp-2'],
          mcpServerNames: { 'mcp-2': 'Remote DB' },
          memory: true,
        },
      },
    });
    mocks.addBotProfileAndWait.mockResolvedValueOnce(
      makeLocalBot({ id: 'bot_no_sess', name: 'Fresh Local', canonicalSessionId: undefined, currentVersion: 2 }),
    );
    localCreateCanonicalSession.mockResolvedValueOnce({
      canonicalSessionId: 'sess_ensured_1',
      session: { id: 'sess_ensured_1', title: 'Fresh Local' },
    });

    const createResult = await syncBotConfigAcrossDevices({
      source: {
        kind: 'remote',
        bot: { id: 'bot_cloud_src', name: 'Fresh Local', deviceId: 'desk-off', deviceName: 'Home Mac', online: false },
        cloudSynced: true,
      },
      target: { kind: 'local', mode: 'create', name: 'Fresh Local' },
      locale: 'en',
      localProfiles: mocks.localProfiles,
    });

    expect(localCreateCanonicalSession).toHaveBeenCalledWith({
      botId: 'bot_no_sess',
      expectedCanonicalSessionId: null,
      expectedProfileVersion: 2,
      recoverMissingOnly: false,
    });
    expect(mocks.setCanonicalBotSession).toHaveBeenCalledWith(
      'bot_no_sess',
      expect.objectContaining({ id: 'sess_ensured_1', title: 'Fresh Local' }),
    );
    expect(mocks.loadLocalCapabilities).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'bot_no_sess', canonicalSessionId: 'sess_ensured_1' }),
      expect.any(Array),
      expect.any(Function),
    );
    expect(createResult.missingSkills).toEqual(['missing-skill']);
    expect(createResult.missingMcpServers).toEqual(['Remote DB']);
    expect(localSkillsSave).toHaveBeenCalledWith('bot_no_sess', expect.objectContaining({ slug: 'checklist' }));

    const targetWithoutSession = makeLocalBot({
      id: 'bot_update_no_sess',
      name: 'Existing No Session',
      canonicalSessionId: undefined,
      status: 'active',
    });
    mocks.updateBotProfile.mockResolvedValueOnce({ ...targetWithoutSession, canonicalSessionId: 'sess_update_1' });
    localCreateCanonicalSession.mockResolvedValueOnce({
      canonicalSessionId: 'sess_update_1',
      session: { id: 'sess_update_1', title: 'Existing No Session' },
    });

    await syncBotConfigAcrossDevices({
      source: { kind: 'local', bot: makeLocalBot() },
      target: { kind: 'local', mode: 'update', botId: 'bot_update_no_sess', botName: 'Existing No Session' },
      locale: 'en',
      localProfiles: [makeLocalBot(), targetWithoutSession],
    });
    expect(localCreateCanonicalSession).toHaveBeenCalledWith(expect.objectContaining({ botId: 'bot_update_no_sess' }));
    expect(mocks.setCanonicalBotSession).toHaveBeenCalledWith(
      'bot_update_no_sess',
      expect.objectContaining({ id: 'sess_update_1' }),
    );

    mocks.addBotProfileAndWait.mockResolvedValueOnce(
      makeLocalBot({ id: 'bot_missing_model', name: 'Needs Model', canonicalSessionId: undefined }),
    );
    localCreateCanonicalSession.mockRejectedValueOnce(missingBotModelError());
    await expect(
      syncBotConfigAcrossDevices({
        source: { kind: 'local', bot: makeLocalBot() },
        target: { kind: 'local', mode: 'create', name: 'Needs Model' },
        locale: 'en',
        localProfiles: mocks.localProfiles,
      }),
    ).rejects.toMatchObject({ code: 'MODEL_REQUIRED' });

    mocks.addBotProfileAndWait.mockResolvedValueOnce(
      makeLocalBot({ id: 'bot_missing_model_ipc', name: 'Needs Model IPC', canonicalSessionId: undefined }),
    );
    localCreateCanonicalSession.mockRejectedValueOnce(
      new Error("Error invoking remote method 'local-db:bots:create-canonical-session': Error: [PRECONDITION_FAILED] 请先连接模型供应商或选择伙伴模型"),
    );
    await expect(
      syncBotConfigAcrossDevices({
        source: { kind: 'local', bot: makeLocalBot() },
        target: { kind: 'local', mode: 'create', name: 'Needs Model IPC' },
        locale: 'en',
        localProfiles: mocks.localProfiles,
      }),
    ).rejects.toMatchObject({ code: 'MODEL_REQUIRED' });
  });

  it('keeps synced skills and reports none missing when the local shared skill catalog is unconfirmed', async () => {
    const unconfirmedCatalog = {
      skill: [{ id: 'personal:weekly', name: 'Weekly', available: true, personal: true }],
      mcp: [{ id: 'mcp-1', name: 'Warehouse', available: true }],
      toolset: [{ id: 'charts', name: 'Charts', available: true }],
      unconfirmed: { skill: true },
    };
    mocks.loadLocalCapabilities.mockResolvedValueOnce(unconfirmedCatalog);
    mocks.updateBotProfile.mockResolvedValueOnce(makeLocalBot({ id: 'bot_local_target' }));
    localSkillsList.mockResolvedValue([]);
    const existing = makeLocalBot({ id: 'bot_local_target', name: 'Target', skills: ['sql-helper'] });

    const updateResult = await syncBotConfigAcrossDevices({
      source: { kind: 'local', bot: makeLocalBot({ skills: ['sql-helper', 'new-skill'] }) },
      target: { kind: 'local', mode: 'update', botId: 'bot_local_target', botName: 'Target' },
      locale: 'en',
      localProfiles: [existing],
    });

    expect(mocks.updateBotProfile).toHaveBeenCalledWith(
      'bot_local_target',
      expect.objectContaining({ skills: ['sql-helper', 'new-skill'] }),
    );
    expect(updateResult.missingSkills).toEqual([]);

    mocks.loadLocalCapabilities.mockResolvedValueOnce(unconfirmedCatalog);
    mocks.addBotProfileAndWait.mockResolvedValueOnce(
      makeLocalBot({ id: 'bot_new_local', name: 'New Local', canonicalSessionId: 'sess_new_local' }),
    );
    const createResult = await syncBotConfigAcrossDevices({
      source: { kind: 'local', bot: makeLocalBot({ skills: ['sql-helper', 'new-skill'] }) },
      target: { kind: 'local', mode: 'create', name: 'New Local' },
      locale: 'en',
      localProfiles: [existing],
    });
    expect(createResult.missingSkills).toEqual([]);
  });

  it('waits for remote buddy preparation to reach ready with canonicalSessionId before catalog and profile.update', async () => {
    vi.useFakeTimers();
    try {
      mocks.hostDeclaresBotSettings.mockResolvedValueOnce(true);
      mocks.readBotSettingsCaps.mockResolvedValueOnce({
        version: 1,
        ops: ['profile.get', 'profile.update', 'capabilities.catalog', 'skills.save', 'skills.setEnabled'],
      });
      mocks.createRemoteBuddy.mockResolvedValueOnce('bot_remote_preparing');

      const opOrder: string[] = [];
      let profileGetCalls = 0;
      mocks.invokeBotSettings.mockImplementation(async (_device, op) => {
        opOrder.push(op);
        if (op === 'profile.get') {
          profileGetCalls += 1;
          if (profileGetCalls === 1) {
            return { profile: makeLocalBot({ id: 'bot_remote_preparing', canonicalSessionId: undefined, invitation: { stage: 'skills' } }) };
          }
          if (profileGetCalls === 2) {
            return { profile: makeLocalBot({ id: 'bot_remote_preparing', canonicalSessionId: undefined, invitation: { stage: 'avatar' } }) };
          }
          return { profile: makeLocalBot({ id: 'bot_remote_preparing', canonicalSessionId: 'sess_remote_ready', invitation: { stage: 'ready' } }) };
        }
        if (op === 'capabilities.catalog') {
          return {
            entries: {
              skill: [{ id: 'sql-helper', name: 'SQL', available: true }],
              mcp: [{ id: 'mcp-1', name: 'Warehouse', available: true }],
              toolset: [{ id: 'charts', name: 'Charts', available: true }],
            },
          };
        }
        return {};
      });

      const pending = syncBotConfigAcrossDevices({
        source: { kind: 'local', bot: makeLocalBot() },
        target: { kind: 'remote', deviceId: 'desk-b', deviceName: 'Studio Mac', mode: 'create', name: 'Analyst' },
        locale: 'en',
        localProfiles: mocks.localProfiles,
      });

      await vi.advanceTimersByTimeAsync(1_000);
      const result = await pending;

      expect(result.botId).toBe('bot_remote_preparing');
      expect(opOrder.slice(0, 5)).toEqual(['profile.get', 'profile.get', 'profile.get', 'capabilities.catalog', 'profile.update']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries failed remote invitation once and reports createdTarget if preparation fails again or times out', async () => {
    vi.useFakeTimers();
    try {
      mocks.hostDeclaresBotSettings.mockResolvedValueOnce(true);
      mocks.readBotSettingsCaps.mockResolvedValueOnce({
        version: 1,
        ops: ['profile.get', 'profile.retryInvitation', 'profile.update', 'capabilities.catalog'],
      });
      mocks.createRemoteBuddy.mockResolvedValueOnce('bot_remote_retry_ok');

      let retryFlowCalls = 0;
      mocks.invokeBotSettings.mockImplementation(async (_device, op) => {
        if (op === 'profile.get') {
          retryFlowCalls += 1;
          if (retryFlowCalls <= 2) {
            return { profile: makeLocalBot({ id: 'bot_remote_retry_ok', canonicalSessionId: undefined, invitation: { stage: 'failed' } }) };
          }
          if (retryFlowCalls === 3) {
            return { profile: makeLocalBot({ id: 'bot_remote_retry_ok', canonicalSessionId: undefined, invitation: { stage: 'skills' } }) };
          }
          return { profile: makeLocalBot({ id: 'bot_remote_retry_ok', canonicalSessionId: 'sess_retry_ok', invitation: { stage: 'ready' } }) };
        }
        return {};
      });

      const okPending = syncBotConfigAcrossDevices({
        source: { kind: 'local', bot: makeLocalBot() },
        target: { kind: 'remote', deviceId: 'desk-b', deviceName: 'Studio Mac', mode: 'create', name: 'Retry OK' },
        locale: 'en',
        localProfiles: mocks.localProfiles,
      });
      await vi.advanceTimersByTimeAsync(1_500);
      await expect(okPending).resolves.toMatchObject({ botId: 'bot_remote_retry_ok' });
      expect(mocks.invokeBotSettings).toHaveBeenCalledWith('desk-b', 'profile.retryInvitation', 'bot_remote_retry_ok');

      mocks.invokeBotSettings.mockClear();
      mocks.hostDeclaresBotSettings.mockResolvedValueOnce(true);
      mocks.readBotSettingsCaps.mockResolvedValueOnce({
        version: 1,
        ops: ['profile.get', 'profile.retryInvitation', 'profile.update'],
      });
      mocks.createRemoteBuddy.mockResolvedValueOnce('bot_remote_retry_fail');
      let failFlowCalls = 0;
      mocks.invokeBotSettings.mockImplementation(async (_device, op) => {
        if (op === 'profile.get') {
          failFlowCalls += 1;
          if (failFlowCalls === 2) {
            return { profile: makeLocalBot({ id: 'bot_remote_retry_fail', canonicalSessionId: undefined, invitation: { stage: 'skills' } }) };
          }
          return { profile: makeLocalBot({ id: 'bot_remote_retry_fail', canonicalSessionId: undefined, invitation: { stage: 'failed' } }) };
        }
        return {};
      });

      const failPending = syncBotConfigAcrossDevices({
        source: { kind: 'local', bot: makeLocalBot() },
        target: { kind: 'remote', deviceId: 'desk-b', deviceName: 'Studio Mac', mode: 'create', name: 'Retry Fail' },
        locale: 'en',
        localProfiles: mocks.localProfiles,
      });
      const failExpectation = expect(failPending).rejects.toMatchObject({
        code: 'FAILED',
        createdTarget: { botId: 'bot_remote_retry_fail', deviceId: 'desk-b', name: 'Retry Fail' },
      });
      await vi.advanceTimersByTimeAsync(1_000);
      await failExpectation;
      expect(mocks.invokeBotSettings).not.toHaveBeenCalledWith('desk-b', 'profile.update', expect.anything(), expect.anything());

      mocks.invokeBotSettings.mockClear();
      mocks.hostDeclaresBotSettings.mockResolvedValueOnce(true);
      mocks.readBotSettingsCaps.mockResolvedValueOnce({
        version: 1,
        ops: ['profile.get', 'profile.update'],
      });
      mocks.createRemoteBuddy.mockResolvedValueOnce('bot_remote_timeout');
      mocks.invokeBotSettings.mockImplementation(async (_device, op) => {
        if (op === 'profile.get') {
          return { profile: makeLocalBot({ id: 'bot_remote_timeout', canonicalSessionId: undefined, invitation: { stage: 'skills' } }) };
        }
        return {};
      });

      const timeoutPending = syncBotConfigAcrossDevices({
        source: { kind: 'local', bot: makeLocalBot() },
        target: { kind: 'remote', deviceId: 'desk-b', deviceName: 'Studio Mac', mode: 'create', name: 'Stalled Buddy' },
        locale: 'en',
        localProfiles: mocks.localProfiles,
      });
      const timeoutExpectation = expect(timeoutPending).rejects.toMatchObject({
        code: 'FAILED',
        createdTarget: { botId: 'bot_remote_timeout', deviceId: 'desk-b', name: 'Stalled Buddy' },
      });
      await vi.advanceTimersByTimeAsync(21_000);
      await timeoutExpectation;
      expect(mocks.invokeBotSettings).not.toHaveBeenCalledWith('desk-b', 'profile.update', expect.anything(), expect.anything());
    } finally {
      vi.useRealTimers();
    }
  });

  describe('remote updates while a ready buddy has no main task', () => {
    const sync = () => syncBotConfigAcrossDevices({
      source: { kind: 'local', bot: makeLocalBot() },
      target: { kind: 'remote', deviceId: 'desk-b', deviceName: 'Studio Mac', mode: 'update', botId: 'peer', botName: 'Editor' },
      locale: 'en',
      localProfiles: mocks.localProfiles,
    });
    const operations = () => mocks.invokeBotSettings.mock.calls.map(([, op]) => op);
    const missing = makeLocalBot({ id: 'peer', invitation: { stage: 'ready' }, canonicalSessionId: undefined });

    beforeEach(() => {
      vi.useFakeTimers();
      mocks.hostDeclaresBotSettings.mockResolvedValueOnce(true);
      mocks.readBotSettingsCaps.mockResolvedValueOnce({
        version: 1,
        ops: ['profile.get', 'profile.update', 'profile.retryInvitation', 'capabilities.catalog', 'skills.save', 'skills.delete'],
      });
      mocks.invokeBotSettings.mockResolvedValue({ profile: missing });
    });

    afterEach(() => { vi.useRealTimers(); });

    it('stops before overwriting when the initial remote profile read times out', async () => {
      mocks.invokeBotSettings.mockRejectedValueOnce(new Error('[DEVICE_LINK_TIMEOUT] request timed out'))
        .mockResolvedValue({ profile: makeLocalBot({ id: 'peer' }) });
      const result = sync();
      await result.catch(() => undefined);
      expect(operations()).toEqual(['profile.get']);
      await expect(result).rejects.toMatchObject({ code: 'FAILED' });
    });

    it('checks readiness again on a user retry after a failed read', async () => {
      mocks.invokeBotSettings.mockRejectedValueOnce(new Error('[DEVICE_LINK_TIMEOUT] request timed out'));
      await expect(sync()).rejects.toMatchObject({ code: 'FAILED' });
      mocks.invokeBotSettings.mockClear();
      mocks.readBotSettingsCaps.mockResolvedValueOnce({ version: 1, ops: ['profile.get', 'profile.update'] });
      mocks.invokeBotSettings.mockResolvedValueOnce({ profile: missing })
        .mockResolvedValueOnce({ profile: { ...missing, canonicalSessionId: 'restored' } });
      const retry = sync();
      await vi.advanceTimersByTimeAsync(250);
      await expect(retry).resolves.toMatchObject({ botId: 'peer' });
      expect(operations().slice(0, 3)).toEqual(['profile.get', 'profile.get', 'profile.update']);
    });

    it('updates a legacy target with a profile but no invitation', async () => {
      mocks.invokeBotSettings.mockResolvedValueOnce({ profile: makeLocalBot({ id: 'peer', invitation: undefined }) });
      await expect(sync()).resolves.toMatchObject({ botId: 'peer' });
      expect(operations().slice(0, 3)).toEqual(['profile.get', 'capabilities.catalog', 'profile.update']);
    });

    it('stops after two rechecks, before catalog, invitation retry or any writes', async () => {
      const result = expect(sync()).rejects.toMatchObject({ code: 'REMOTE_MAIN_TASK_UNAVAILABLE' });
      await vi.advanceTimersByTimeAsync(499);
      expect(operations()).toEqual(['profile.get', 'profile.get']);
      await vi.advanceTimersByTimeAsync(1);
      await result;
      expect(operations()).toEqual(['profile.get', 'profile.get', 'profile.get']);
    });

    it('allows a transient gap and resets the recheck count while preparation is still running', async () => {
      mocks.invokeBotSettings
        .mockResolvedValueOnce({ profile: missing })
        .mockResolvedValueOnce({ profile: missing })
        .mockResolvedValueOnce({ profile: { ...missing, invitation: { stage: 'welcome' } } })
        .mockResolvedValueOnce({ profile: missing })
        .mockResolvedValueOnce({ profile: { ...missing, canonicalSessionId: 'restored' } });
      const result = sync();
      await vi.advanceTimersByTimeAsync(1000);
      await expect(result).resolves.toMatchObject({ botId: 'peer' });
      expect(operations().slice(0, 7)).toEqual([
        'profile.get', 'profile.get', 'profile.get', 'profile.get', 'profile.get', 'capabilities.catalog', 'profile.update',
      ]);
    });

    it('does not fall through to writes if a recheck returns no profile', async () => {
      mocks.invokeBotSettings.mockResolvedValueOnce({ profile: missing }).mockResolvedValueOnce({});
      const result = expect(sync()).rejects.toMatchObject({ code: 'REMOTE_MAIN_TASK_UNAVAILABLE' });
      await vi.advanceTimersByTimeAsync(250);
      await result;
      expect(operations()).toEqual(['profile.get', 'profile.get']);
    });

    it('aborts before the next read when the account changes', async () => {
      const result = expect(sync()).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
      await vi.advanceTimersByTimeAsync(1);
      setDataOwnerGeneration('owner-b');
      await vi.advanceTimersByTimeAsync(250);
      await result;
      expect(operations()).toEqual(['profile.get']);
    });

    it('keeps waiting for a newly created buddy to get its main task', async () => {
      mocks.createRemoteBuddy.mockResolvedValueOnce('peer');
      let reads = 0;
      mocks.invokeBotSettings.mockImplementation(async (_device, op) => {
        if (op !== 'profile.get') return {};
        return { profile: ++reads <= 3 ? missing : { ...missing, canonicalSessionId: 'created' } };
      });
      const result = syncBotConfigAcrossDevices({
        source: { kind: 'local', bot: makeLocalBot() },
        target: { kind: 'remote', deviceId: 'desk-b', deviceName: 'Studio Mac', mode: 'create', name: 'Editor' },
        locale: 'en',
        localProfiles: mocks.localProfiles,
      });
      await vi.advanceTimersByTimeAsync(750);
      await expect(result).resolves.toMatchObject({ botId: 'peer' });
      expect(reads).toBe(4);
    });
  });

  it('waits during remote update if preparing, aborts on OWNER_CHANGED, and proceeds for legacy peers without invitation', async () => {
    vi.useFakeTimers();
    try {
      mocks.hostDeclaresBotSettings.mockResolvedValueOnce(true);
      mocks.readBotSettingsCaps.mockResolvedValueOnce({
        version: 1,
        ops: ['profile.get', 'profile.update', 'capabilities.catalog'],
      });
      let updateGetCalls = 0;
      mocks.invokeBotSettings.mockImplementation(async (_device, op) => {
        if (op === 'profile.get') {
          updateGetCalls += 1;
          if (updateGetCalls === 1) {
            return { profile: makeLocalBot({ id: 'bot_remote_updating', canonicalSessionId: undefined, invitation: { stage: 'welcome' } }) };
          }
          return { profile: makeLocalBot({ id: 'bot_remote_updating', canonicalSessionId: 'sess_ready', invitation: { stage: 'ready' } }) };
        }
        return {};
      });

      const updatePending = syncBotConfigAcrossDevices({
        source: { kind: 'local', bot: makeLocalBot() },
        target: { kind: 'remote', deviceId: 'desk-b', deviceName: 'Studio Mac', mode: 'update', botId: 'bot_remote_updating', botName: 'Existing' },
        locale: 'en',
        localProfiles: mocks.localProfiles,
      });
      await vi.advanceTimersByTimeAsync(500);
      await expect(updatePending).resolves.toMatchObject({ botId: 'bot_remote_updating' });
      expect(updateGetCalls).toBe(2);

      mocks.invokeBotSettings.mockClear();
      mocks.hostDeclaresBotSettings.mockResolvedValueOnce(true);
      mocks.readBotSettingsCaps.mockResolvedValueOnce({
        version: 1,
        ops: ['profile.get', 'profile.update'],
      });
      mocks.createRemoteBuddy.mockResolvedValueOnce('bot_remote_owner_swap');
      mocks.invokeBotSettings.mockImplementation(async (_device, op) => {
        if (op === 'profile.get') {
          return { profile: makeLocalBot({ id: 'bot_remote_owner_swap', canonicalSessionId: undefined, invitation: { stage: 'skills' } }) };
        }
        return {};
      });

      const ownerSwapPending = syncBotConfigAcrossDevices({
        source: { kind: 'local', bot: makeLocalBot() },
        target: { kind: 'remote', deviceId: 'desk-b', deviceName: 'Studio Mac', mode: 'create', name: 'Owner Swap' },
        locale: 'en',
        localProfiles: mocks.localProfiles,
      });
      const ownerSwapExpectation = expect(ownerSwapPending).rejects.toMatchObject({
        code: 'OWNER_CHANGED',
        createdTarget: undefined,
      });
      await vi.advanceTimersByTimeAsync(100);
      setDataOwnerGeneration('owner-b');
      await vi.advanceTimersByTimeAsync(300);
      await ownerSwapExpectation;

      setDataOwnerGeneration('owner-a');
      mocks.invokeBotSettings.mockClear();
      mocks.hostDeclaresBotSettings.mockResolvedValueOnce(true);
      mocks.readBotSettingsCaps.mockResolvedValueOnce({
        version: 1,
        ops: ['profile.get', 'profile.update'],
      });
      mocks.createRemoteBuddy.mockResolvedValueOnce('bot_remote_legacy_peer');
      let legacyGetCalls = 0;
      mocks.invokeBotSettings.mockImplementation(async (_device, op) => {
        if (op === 'profile.get') {
          legacyGetCalls += 1;
          return { profile: makeLocalBot({ id: 'bot_remote_legacy_peer', canonicalSessionId: undefined, invitation: undefined }) };
        }
        return {};
      });

      const legacyPending = syncBotConfigAcrossDevices({
        source: { kind: 'local', bot: makeLocalBot() },
        target: { kind: 'remote', deviceId: 'desk-b', deviceName: 'Studio Mac', mode: 'create', name: 'Legacy Peer' },
        locale: 'en',
        localProfiles: mocks.localProfiles,
      });
      await vi.advanceTimersByTimeAsync(500);
      await expect(legacyPending).resolves.toMatchObject({ botId: 'bot_remote_legacy_peer' });
      expect(legacyGetCalls).toBe(2);

      mocks.invokeBotSettings.mockClear();
      mocks.hostDeclaresBotSettings.mockResolvedValueOnce(true);
      mocks.readBotSettingsCaps.mockResolvedValueOnce({
        version: 1,
        ops: ['profile.get', 'profile.update', 'capabilities.catalog'],
      });
      let portraitRetryGetCalls = 0;
      mocks.invokeBotSettings.mockImplementation(async (_device, op) => {
        if (op === 'profile.get') {
          portraitRetryGetCalls += 1;
          return {
            profile: makeLocalBot({
              id: 'bot_remote_portrait_retry',
              canonicalSessionId: 'sess_portrait_ready',
              invitation: { stage: 'avatar' },
            }),
          };
        }
        return {};
      });

      const portraitRetryResult = await syncBotConfigAcrossDevices({
        source: { kind: 'local', bot: makeLocalBot() },
        target: { kind: 'remote', deviceId: 'desk-b', deviceName: 'Studio Mac', mode: 'update', botId: 'bot_remote_portrait_retry', botName: 'Portrait Retry' },
        locale: 'en',
        localProfiles: mocks.localProfiles,
      });
      expect(portraitRetryResult.botId).toBe('bot_remote_portrait_retry');
      expect(portraitRetryGetCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads a remote custom avatar via readImageBytes instead of local-only readCachedImageAsBase64', async () => {
    const avatarUrl = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    const expectedRemoteUrl = rewriteToRemoteMediaOrigin(avatarUrl, { kind: 'device', deviceId: 'desk-b' });
    const readCachedImageAsBase64 = vi.fn(async ({ url }: { url: string }) => {
      if (url.startsWith('cindy-remote-media://')) {
        throw new Error('NOT_FOUND: Image is unavailable for this account');
      }
      return { base64: 'bG9jYWw=', mimeType: 'image/png' };
    });
    const readImageBytes = vi.fn(async ({ url }: { url: string }) => {
      if (url === expectedRemoteUrl) {
        return { base64: 'cmVtb3RlLWF2YXRhcg==', mimeType: 'image/png' };
      }
      throw new Error('INVALID_PARAMS: unsupported source');
    });
    Object.assign(window.electronAPI, { readCachedImageAsBase64, readImageBytes });

    mocks.hostDeclaresBotSettings.mockResolvedValueOnce(true);
    mocks.readBotSettingsCaps.mockResolvedValueOnce({
      version: 1,
      ops: ['profile.get'],
    });
    mocks.invokeBotSettings.mockImplementation(async (_device, op) => {
      if (op === 'profile.get') {
        return {
          profile: makeLocalBot({
            id: 'bot_remote_avatar',
            name: 'Remote Avatar',
            avatar: avatarUrl,
          }),
        };
      }
      return {};
    });
    mocks.addBotProfileAndWait.mockResolvedValueOnce(makeLocalBot({ id: 'bot_local_copy', name: 'Remote Avatar' }));

    await syncBotConfigAcrossDevices({
      source: {
        kind: 'remote',
        bot: {
          id: 'bot_remote_avatar',
          name: 'Remote Avatar',
          avatar: avatarUrl,
          deviceId: 'desk-b',
          deviceName: 'Studio Mac',
          online: true,
        },
        cloudSynced: false,
      },
      target: { kind: 'local', mode: 'create', name: 'Remote Avatar' },
      locale: 'en',
      localProfiles: mocks.localProfiles,
    });

    expect(readImageBytes).toHaveBeenCalledExactlyOnceWith({ url: expectedRemoteUrl });
    expect(readCachedImageAsBase64).not.toHaveBeenCalled();
    expect(mocks.addBotProfileAndWait).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Remote Avatar',
      avatarImageBase64: 'cmVtb3RlLWF2YXRhcg==',
    }));
    expect(mocks.addBotProfileAndWait.mock.calls[0]?.[0]).not.toHaveProperty('avatar');
  });
});

describe('BotConfigSyncDialog', () => {
  it('guides the user to the destination buddy model settings and lets them retry the copy', async () => {
    const { BotModelSelectionRequiredError } = await import('../botStore');
    mocks.localProfiles = [];
    getCompanionProfileSnapshot.mockResolvedValue({
      ok: true,
      snapshot: {
        name: 'Remote Writer',
        description: '',
        identitySource: '',
        userContextSource: '',
        skills: [],
        capabilities: {},
      },
    });
    mocks.addBotProfileAndWait
      .mockRejectedValueOnce(new BotModelSelectionRequiredError())
      .mockResolvedValueOnce(makeLocalBot({ id: 'copied-buddy', name: 'Remote Writer' }));
    const onOpenChange = vi.fn();
    render(
      <BotConfigSyncDialog
        open
        onOpenChange={onOpenChange}
        source={{
          kind: 'remote',
          bot: { id: 'bot_remote', name: 'Remote Writer', deviceId: 'desk-b', deviceName: 'Studio Mac', online: false },
          cloudSynced: true,
        }}
      />,
    );

    const submit = screen.getByRole('button', { name: 'bots.configSync.submitCreate' });
    fireEvent.click(submit);
    const message = (await screen.findByRole('alert')).textContent;
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(mocks.toastSuccess).not.toHaveBeenCalled();

    fireEvent.click(submit);
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(mocks.addBotProfileAndWait).toHaveBeenCalledTimes(2);
    expect(mocks.toastSuccess).toHaveBeenCalledOnce();
    expect(message).toBe('bots.configSync.errors.remoteModelUnavailable:{"name":"Remote Writer","device":"bots.cloud.thisComputer"}');
  });

  it('identifies the destination for main task recovery and lets the user retry', async () => {
    setRemoteBotsSnapshot([{
      id: 'peer', deviceId: 'desk-b', deviceName: 'Studio Mac', name: 'Editor', avatar: '', avatarColor: '',
      description: '', preview: '', activityAt: 0, sessionId: null, online: true,
    }]);
    mocks.hostDeclaresBotSettings.mockResolvedValue(true);
    mocks.readBotSettingsCaps.mockResolvedValue({ version: 1, ops: ['profile.get', 'profile.update'] });
    const profile = makeLocalBot({ id: 'peer', invitation: { stage: 'ready' }, canonicalSessionId: undefined });
    mocks.invokeBotSettings.mockResolvedValue({ profile });
    const onOpenChange = vi.fn();
    render(<BotConfigSyncDialog open onOpenChange={onOpenChange} source={{ kind: 'local', bot: makeLocalBot() }} />);
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'bots.configSync.modeLabel' }), { key: 'ArrowDown' });
    fireEvent.click(screen.getByRole('option', { name: 'bots.configSync.modeUpdate' }));
    fireEvent.click(screen.getByRole('checkbox'));
    const submit = screen.getByRole('button', { name: 'bots.configSync.submitUpdate' });
    vi.useFakeTimers();
    try {
      await act(async () => {
        fireEvent.click(submit);
        await vi.advanceTimersByTimeAsync(500);
      });
    } finally {
      vi.useRealTimers();
    }
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('bots.configSync.errors.remoteMainTaskUnavailable');
    expect(alert.textContent).toContain('Studio Mac');
    expect(alert.textContent).toContain('Editor');
    expect(onOpenChange).not.toHaveBeenCalled();
    mocks.invokeBotSettings.mockResolvedValue({ profile: { ...profile, canonicalSessionId: 'restored' } });
    fireEvent.click(submit);
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(mocks.toastSuccess).toHaveBeenCalledOnce();
  });

  it('requires explicit overwrite confirmation before updating an existing target buddy', async () => {
    mocks.localProfiles = [makeLocalBot({ id: 'bot_existing', name: 'Existing Local' })];
    render(
      <BotConfigSyncDialog
        open
        onOpenChange={() => {}}
        source={{
          kind: 'remote',
          bot: { id: 'bot_remote', name: 'Remote Writer', deviceId: 'desk-b', deviceName: 'Studio Mac', online: false },
          cloudSynced: true,
        }}
      />,
    );

    const modeSelect = screen.getByRole('combobox', { name: 'bots.configSync.modeLabel' });
    fireEvent.keyDown(modeSelect, { key: 'ArrowDown' });
    fireEvent.click(screen.getByRole('option', { name: 'bots.configSync.modeUpdate' }));

    const submit = screen.getByRole('button', { name: 'bots.configSync.submitUpdate' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);

    const checkbox = screen.getByRole('checkbox');
    fireEvent.click(checkbox);
    expect(submit.disabled).toBe(false);

    getCompanionProfileSnapshot.mockResolvedValueOnce({ ok: false, code: 'PROFILE_SNAPSHOT_MISSING' });
    await act(async () => {
      fireEvent.click(submit);
    });
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('bots.configSync.errors.snapshotMissing');
    });
  });

  it('switches to update mode for the created remote buddy when profile.update fails after remote create', async () => {
    mocks.hostDeclaresBotSettings.mockResolvedValueOnce(true);
    mocks.readBotSettingsCaps.mockResolvedValueOnce({
      version: 1,
      ops: ['profile.update', 'capabilities.catalog'],
    });
    mocks.createRemoteBuddy.mockResolvedValueOnce('bot_partial_1');
    mocks.invokeBotSettings.mockImplementation(async (_device, op) => {
      if (op === 'profile.update') throw new Error('PRECONDITION_FAILED');
      return {};
    });

    render(
      <BotConfigSyncDialog
        open
        onOpenChange={() => {}}
        source={{ kind: 'local', bot: makeLocalBot({ name: 'Analyst' }) }}
      />,
    );

    const submit = screen.getByRole('button', { name: 'bots.configSync.submitCreate' });
    await act(async () => {
      fireEvent.click(submit);
    });

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('bots.configSync.errors.partialRemoteCreate');
    });
    expect(mocks.retryRoster).toHaveBeenCalledWith('desk-b');
    expect(screen.getByRole('button', { name: 'bots.configSync.submitUpdate' })).toBeTruthy();
  });

  it('switches to update mode for the created local buddy when canonicalSession fails after local create and resumes cleanly before localProfiles refreshes', async () => {
    const remoteSnapshot = {
      ok: true as const,
      snapshot: {
        name: 'Remote Writer',
        description: 'Writes docs',
        identitySource: 'Keep prose clear.',
        userContextSource: '',
        skills: [],
        capabilities: {},
      },
    };
    getCompanionProfileSnapshot.mockResolvedValueOnce(remoteSnapshot);
    const partialLocalBot = makeLocalBot({
      id: 'bot_local_partial',
      name: 'Remote Writer',
      canonicalSessionId: undefined,
    });
    mocks.addBotProfileAndWait.mockResolvedValueOnce(partialLocalBot);
    localCreateCanonicalSession.mockRejectedValue(new Error('SESSION_CREATE_FAILED'));
    const onOpenChange = vi.fn();

    render(
      <BotConfigSyncDialog
        open
        onOpenChange={onOpenChange}
        source={{
          kind: 'remote',
          bot: { id: 'bot_remote', name: 'Remote Writer', deviceId: 'desk-b', deviceName: 'Studio Mac', online: false },
          cloudSynced: true,
        }}
      />,
    );

    const submit = screen.getByRole('button', { name: 'bots.configSync.submitCreate' });
    await act(async () => {
      fireEvent.click(submit);
    });

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('bots.configSync.errors.partialRemoteCreate');
    });
    expect(mocks.retryRoster).not.toHaveBeenCalled();
    expect(mocks.addBotProfileAndWait).toHaveBeenCalledTimes(1);

    getCompanionProfileSnapshot.mockResolvedValueOnce(remoteSnapshot);
    localCreateCanonicalSession.mockReset();
    localCreateCanonicalSession.mockResolvedValueOnce({
      canonicalSessionId: 'session_recovered_local',
      session: { id: 'session_recovered_local', title: 'Remote Writer' },
    });
    mocks.setCanonicalBotSession.mockResolvedValueOnce({
      ...partialLocalBot,
      canonicalSessionId: 'session_recovered_local',
    });
    mocks.updateBotProfile.mockResolvedValueOnce({
      ...partialLocalBot,
      canonicalSessionId: 'session_recovered_local',
    });

    const overwriteCheckbox = screen.getByRole('checkbox');
    await act(async () => {
      fireEvent.click(overwriteCheckbox);
    });
    const retrySubmit = screen.getByRole('button', { name: 'bots.configSync.submitUpdate' });
    await act(async () => {
      fireEvent.click(retrySubmit);
    });

    await waitFor(() => {
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
    expect(mocks.addBotProfileAndWait).toHaveBeenCalledTimes(1);
    expect(mocks.setCanonicalBotSession).toHaveBeenCalledWith(
      'bot_local_partial',
      expect.objectContaining({ id: 'session_recovered_local' }),
    );
    expect(mocks.updateBotProfile).toHaveBeenCalledWith(
      'bot_local_partial',
      expect.objectContaining({ description: 'Writes docs', identitySource: 'Keep prose clear.' }),
    );
  });
});

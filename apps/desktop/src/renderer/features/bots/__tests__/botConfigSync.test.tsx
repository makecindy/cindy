// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { BotProfile } from '../botStore';
import { setRemoteBotsSnapshot } from '../remoteBotsSnapshot';

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  addBotProfileAndWait: vi.fn(),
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
vi.mock('react-router-dom', () => ({ useNavigate: () => mocks.navigate }));
vi.mock('@/lib/toast', () => ({ toast: { success: mocks.toastSuccess, error: vi.fn() } }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => mocks.devices,
}));
vi.mock('../botStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../botStore')>()),
  useBotProfiles: () => mocks.localProfiles,
  addBotProfileAndWait: mocks.addBotProfileAndWait,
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
          listSkills: localSkillsList,
          skills: {
            read: vi.fn(async () => ({
              slug: 'kpi-check',
              name: 'KPI Check',
              description: 'Checks KPIs',
              body: 'Verify numerator and denominator.',
              enabled: false,
            })),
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

describe('botConfigSync pure helpers', () => {
  it('strips model routes and keeps only portable capability preferences', () => {
    const portable = sanitizePortableCapabilities(
      {
        skillMode: 'allowlist',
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
});

describe('BotConfigSyncDialog', () => {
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
});

// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { resetCompanionCloudStoreForTests } from '../companionCloudStore';
import {
  BotConfigCopyError,
  chooseCopiedBotName,
  copyBotConfiguration,
  isCopyableBotIdentity,
  reconcileTargetCapabilities,
  sanitizeBotConfigCapabilities,
} from '../botConfigCopy';

const mocks = vi.hoisted(() => ({
  localProfiles: [] as import('../botStore').BotProfile[],
  remoteBots: [] as import('../remoteBotRoster').RemoteBot[],
  devices: [] as Array<{
    deviceId: string;
    name: string;
    online: boolean;
    remoteControlEnabled: boolean;
    controlEnabled: boolean;
    isSelf: boolean;
    platform: string | null;
    app?: string;
  }>,
  navigate: vi.fn(),
  addBotProfileAndWait: vi.fn(),
  updateBotProfile: vi.fn(),
  chooseBotAvatar: vi.fn(),
  ensureBotProfilesLoaded: vi.fn(async () => []),
  loadLocalCatalog: vi.fn(),
  createRemoteBuddy: vi.fn(),
  hostDeclaresBotSettings: vi.fn(),
  readBotSettingsCaps: vi.fn(),
  invokeBotSettings: vi.fn(),
  retryRemoteBotRoster: vi.fn(),
  toastSuccess: vi.fn(),
  toastWarning: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) => (values ? `${key}:${JSON.stringify(values)}` : key),
    i18n: { language: 'en' },
  }),
}));
vi.mock('react-router-dom', () => ({
  useNavigate: () => mocks.navigate,
}));
vi.mock('@/lib/toast', () => ({
  toast: {
    success: mocks.toastSuccess,
    warning: mocks.toastWarning,
    error: mocks.toastError,
  },
}));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => mocks.devices,
}));
vi.mock('../botStore', () => ({
  BotModelSelectionRequiredError: class extends Error {},
  useBotProfiles: () => mocks.localProfiles,
  getBotProfiles: () => mocks.localProfiles,
  ensureBotProfilesLoaded: mocks.ensureBotProfilesLoaded,
  addBotProfileAndWait: mocks.addBotProfileAndWait,
  updateBotProfile: mocks.updateBotProfile,
  chooseBotAvatar: mocks.chooseBotAvatar,
  getEffectiveBotModelChain: () => [],
}));
vi.mock('../useRemoteBots', () => ({
  useRemoteBots: () => mocks.remoteBots,
  readRemoteBots: () => mocks.remoteBots,
  retryRemoteBotRoster: mocks.retryRemoteBotRoster,
}));
vi.mock('../localBotSettingsTarget', () => ({
  localBotSettingsTarget: {
    capabilities: { load: mocks.loadLocalCatalog },
  },
}));
vi.mock('../createRemoteBuddy', () => ({
  createRemoteBuddy: mocks.createRemoteBuddy,
}));
vi.mock('../remoteBotSettingsClient', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../remoteBotSettingsClient')>()),
  hostDeclaresBotSettings: mocks.hostDeclaresBotSettings,
  readBotSettingsCaps: mocks.readBotSettingsCaps,
  invokeBotSettings: mocks.invokeBotSettings,
}));
vi.mock('../BotPortraitPicker', () => ({
  galleryPortrait: vi.fn(async () => 'data:image/png;base64,ZmFsbGJhY2s='),
}));

const { BotConfigCopyDialog } = await import('../BotConfigCopyDialog');

function makeLocalProfile(overrides: Partial<import('../botStore').BotProfile> = {}): import('../botStore').BotProfile {
  return {
    id: 'bot_local',
    name: 'Reviewer',
    description: 'Reviews diffs',
    identitySource: 'Strict code reviewer',
    userContextSource: 'Focus on correctness',
    avatar: '🦉',
    avatarColor: 'indigo',
    skills: ['git-review', 'missing-skill'],
    capabilities: {
      model: 'gpt-5',
      modelOverride: { model: 'gpt-5', providerId: 'openai', effort: 'high', fastMode: false },
      providerId: 'openai',
      effort: 'high',
      fastMode: false,
      harness: 'codex',
      modelChain: [{ harness: 'codex', providerId: 'openai', model: 'gpt-5', effort: 'high', fastMode: false }],
      modelChainOverride: [{ harness: 'codex', providerId: 'openai', model: 'gpt-5', effort: 'high', fastMode: false }],
      skillMode: 'allowlist',
      skillsExcluded: ['noise'],
      toolsetMode: 'allowlist',
      toolsets: ['git'],
      mcpMode: 'allowlist',
      mcpServers: ['mcp-gh', 'mcp-secret'],
      mcpServerNames: { 'mcp-gh': 'GitHub', 'mcp-secret': 'InternalVault' },
      memory: true,
      permissions: 'trusted',
      inputHandoff: false,
      allowSchedulerFollow: true,
    },
    status: 'active',
    enabled: true,
    createdAt: 1,
    canonicalSessionId: 'sess-local',
    sessions: [],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  setDataOwnerGeneration('owner-1');
  resetCompanionCloudStoreForTests({ enabled: false, selfDeviceId: 'desk-a', humanActorId: null, actors: [], demotedBotIds: [] });
  mocks.localProfiles = [makeLocalProfile()];
  mocks.remoteBots = [];
  mocks.devices = [
    {
      deviceId: 'desk-b',
      name: 'Desk B',
      online: true,
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
      platform: 'darwin',
      app: 'cindy',
    },
  ];
  mocks.addBotProfileAndWait.mockImplementation(async (input: { name: string }) =>
    makeLocalProfile({ id: 'bot_copied', name: input.name, canonicalSessionId: 'sess-copied' }),
  );
  mocks.updateBotProfile.mockResolvedValue(makeLocalProfile({ id: 'bot_copied' }));
  mocks.chooseBotAvatar.mockResolvedValue(null);
  mocks.loadLocalCatalog.mockResolvedValue({
    skill: [{ id: 'git-review', available: true }],
    mcp: [{ id: 'mcp-gh', available: true }],
    toolset: [{ id: 'git', available: true }],
  });
  mocks.hostDeclaresBotSettings.mockResolvedValue(true);
  mocks.readBotSettingsCaps.mockResolvedValue({
    version: 1,
    ops: ['profile.get', 'profile.update', 'profile.chooseAvatar', 'capabilities.catalog', 'skills.read', 'skills.save', 'skills.setEnabled'],
  });
  mocks.createRemoteBuddy.mockResolvedValue('bot_remote_new');
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      deviceLink: {
        openLink: vi.fn(async () => ({})),
      },
      localDb: {
        bots: {
          listSkills: vi.fn(async () => [{ slug: 'pr-checklist', name: 'PR Checklist', description: 'Checks PRs', enabled: true, updatedAt: '1' }]),
          skills: {
            read: vi.fn(async () => ({ slug: 'pr-checklist', name: 'PR Checklist', description: 'Checks PRs', body: 'Check tests.', enabled: true, updatedAt: '1' })),
            save: vi.fn(async () => undefined),
            setEnabled: vi.fn(async () => undefined),
          },
        },
      },
      maker: {
        getCompanionCloudState: vi.fn(async () => ({ enabled: false, selfDeviceId: 'desk-a', humanActorId: null, actors: [], demotedBotIds: [] })),
        readCompanionConfigSnapshot: vi.fn(),
        resolveCompanionAvatar: vi.fn(async () => null),
      },
      readCachedImageAsBase64: vi.fn(async () => ({ base64: 'YWJj', mimeType: 'image/png' })),
    },
  });
});

afterEach(() => {
  cleanup();
});

describe('botConfigCopy pure boundaries', () => {
  it('blocks default Cindy identity and strips model overrides and permissions', () => {
    expect(isCopyableBotIdentity({ id: 'cindy-default', templateId: 'cindy' })).toBe(false);
    expect(isCopyableBotIdentity({ id: 'cindy-default-2' })).toBe(false);
    expect(isCopyableBotIdentity({ id: 'bot_custom', templateId: 'custom' })).toBe(true);

    const profile = makeLocalProfile();
    const sanitized = sanitizeBotConfigCapabilities(profile.skills, profile.capabilities, 'female');
    expect(sanitized.mcpServers).toEqual(['mcp-gh', 'mcp-secret']);
    expect('permissions' in sanitized).toBe(false);
    expect('modelOverride' in sanitized).toBe(false);
    expect('modelChainOverride' in sanitized).toBe(false);
    expect('modelChain' in sanitized).toBe(false);
  });

  it('keeps allowlist mode when target lacks referenced skills or MCP servers and reports missing labels', () => {
    const reconciled = reconcileTargetCapabilities(
      {
        skills: ['git-review', 'missing-skill'],
        skillMode: 'allowlist',
        mcpServers: ['mcp-secret'],
        mcpMode: 'allowlist',
        mcpServerNames: { 'mcp-secret': 'InternalVault' },
        toolsets: ['git', 'missing-toolset'],
        toolsetMode: 'allowlist',
      },
      {
        skill: [{ id: 'git-review', available: true }],
        mcp: [{ id: 'mcp-gh', available: true }],
        toolset: [{ id: 'git', available: true }],
      },
    );
    expect(reconciled.skills).toEqual(['git-review']);
    expect(reconciled.capabilities.mcpMode).toBe('allowlist');
    expect(reconciled.capabilities.mcpServers).toEqual([]);
    expect(reconciled.missing).toEqual({
      skills: ['missing-skill'],
      mcpServers: ['InternalVault'],
      toolsets: ['missing-toolset'],
    });
  });

  it('keeps source name when free and appends numeric suffix on collision', () => {
    expect(chooseCopiedBotName('Reviewer', ['Designer'])).toBe('Reviewer');
    expect(chooseCopiedBotName('Reviewer', ['Reviewer', 'Reviewer-2'])).toBe('Reviewer-3');
  });
});

describe('copyBotConfiguration flows', () => {
  it('copies a local buddy to an online remote computer without permissions, model override, or skillsExcluded', async () => {
    mocks.invokeBotSettings.mockImplementation(async (_deviceId: string, op: string) => {
      if (op === 'capabilities.catalog') {
        return {
          entries: {
            skill: [{ id: 'git-review', available: true }],
            mcp: [{ id: 'mcp-gh', available: true }],
            toolset: [{ id: 'git', available: true }],
          },
        };
      }
      return {};
    });

    const result = await copyBotConfiguration({
      source: { kind: 'local', botId: 'bot_local', name: 'Reviewer' },
      target: { kind: 'remote', deviceId: 'desk-b', deviceName: 'Desk B' },
      locale: 'en',
    });

    expect(result.botId).toBe('bot_remote_new');
    expect(result.mode).toBe('create');
    expect(result.missing.skills).toEqual(['missing-skill']);
    expect(result.missing.mcpServers).toEqual(['InternalVault']);

    const updateCall = mocks.invokeBotSettings.mock.calls.find((call) => call[1] === 'profile.update');
    expect(updateCall).toBeTruthy();
    const patch = (updateCall![3] as { patch: Record<string, unknown> }).patch;
    const caps = patch.capabilities as Record<string, unknown>;
    expect(caps.mcpServers).toEqual(['mcp-gh']);
    expect(caps.mcpMode).toBe('allowlist');
    expect('permissions' in caps).toBe(false);
    expect('modelChainOverride' in caps).toBe(false);
    expect('skillsExcluded' in caps).toBe(false);

    const skillSaveCall = mocks.invokeBotSettings.mock.calls.find((call) => call[1] === 'skills.save');
    expect(skillSaveCall?.[3]).toMatchObject({ slug: 'pr-checklist', body: 'Check tests.' });
  });

  it('copies an offline cloud buddy snapshot to this computer and surfaces missing snapshots clearly', async () => {
    const readSnapshot = window.electronAPI.maker.readCompanionConfigSnapshot as ReturnType<typeof vi.fn>;
    readSnapshot.mockResolvedValueOnce({ ok: false, code: 'PROFILE_SNAPSHOT_MISSING' });

    await expect(
      copyBotConfiguration({
        source: { kind: 'remote', deviceId: 'desk-b', deviceName: 'Desk B', botId: 'bot_off', name: 'Coach', online: false },
        target: { kind: 'local' },
        locale: 'en',
      }),
    ).rejects.toEqual(expect.objectContaining<Partial<BotConfigCopyError>>({ code: 'PROFILE_SNAPSHOT_MISSING' }));

    readSnapshot.mockResolvedValueOnce({
      ok: true,
      snapshot: {
        name: 'Coach',
        description: 'Product guide',
        identitySource: 'Be sharp',
        userContextSource: 'Likes checklists',
        avatar: '🧭',
        avatarColor: 'amber',
        capabilities: {
          skills: ['git-review'],
          skillMode: 'allowlist',
          mcpServers: ['mcp-missing'],
          mcpMode: 'allowlist',
          mcpServerNames: { 'mcp-missing': 'Notion' },
          memory: true,
        },
        personalSkills: [
          { slug: 'prd-lint', name: 'PRD Lint', description: 'Checks PRDs', body: 'Verify scope.', enabled: false },
        ],
      },
    });

    const copied = await copyBotConfiguration({
      source: { kind: 'remote', deviceId: 'desk-b', deviceName: 'Desk B', botId: 'bot_off', name: 'Coach', online: false },
      target: { kind: 'local' },
      locale: 'en',
    });

    expect(copied.sourceKind).toBe('cloud');
    expect(copied.missing.mcpServers).toEqual(['Notion']);
    expect(mocks.addBotProfileAndWait).toHaveBeenCalledWith(expect.objectContaining({
      name: 'Coach',
      identitySource: 'Be sharp',
    }));
    expect(window.electronAPI.localDb.bots.skills.save).toHaveBeenCalledWith('bot_copied', {
      slug: 'prd-lint',
      name: 'PRD Lint',
      description: 'Checks PRDs',
      body: 'Verify scope.',
    });
    expect(window.electronAPI.localDb.bots.skills.setEnabled).toHaveBeenCalledWith('bot_copied', 'prd-lint', false);
  });
});

describe('BotConfigCopyDialog overwrite confirmation', () => {
  it('requires secondary confirmation before overwriting an existing buddy configuration', async () => {
    mocks.remoteBots = [
      {
        id: 'bot_target',
        deviceId: 'desk-b',
        deviceName: 'Desk B',
        name: 'Target Mate',
        avatar: '🤖',
        avatarColor: 'violet',
        description: '',
        preview: '',
        activityAt: 1,
        sessionId: 'sess-t',
        online: true,
        status: 'active',
      },
    ];
    mocks.invokeBotSettings.mockResolvedValue({ entries: { skill: [], mcp: [], toolset: [] } });
    const onOpenChange = vi.fn();

    render(
      <BotConfigCopyDialog
        source={{ kind: 'local', botId: 'bot_local', name: 'Reviewer' }}
        open
        onOpenChange={onOpenChange}
      />,
    );

    const modeSelect = screen.getByRole('combobox', { name: 'bots.copyConfig.modeLabel' });
    fireEvent.keyDown(modeSelect, { key: 'ArrowDown' });
    fireEvent.click(screen.getByRole('option', { name: 'bots.copyConfig.modeUpdate' }));

    fireEvent.click(screen.getByRole('button', { name: 'bots.copyConfig.submitUpdate' }));
    expect(mocks.invokeBotSettings).not.toHaveBeenCalled();

    const confirmBtn = await screen.findByRole('button', { name: 'bots.copyConfig.confirmOverwriteAction' });
    await act(async () => {
      fireEvent.click(confirmBtn);
    });

    await waitFor(() => expect(mocks.invokeBotSettings).toHaveBeenCalledWith(
      'desk-b',
      'profile.update',
      'bot_target',
      expect.objectContaining({ patch: expect.any(Object) }),
    ));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

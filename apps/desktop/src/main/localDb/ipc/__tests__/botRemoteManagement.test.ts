import { expect, it, vi } from 'vitest';

vi.mock('../../../appSessionState.js', () => ({ activeOwnerScopeKey: () => 'owner', isAppSessionBoundaryPending: () => false }));
vi.mock('../../../device-link/settings-store.desktop.js', () => ({ readDeviceLinkSettings: () => ({ remoteControlEnabled: true, revokedControllers: [] }) }));
vi.mock('../botRemoteSessionAccess.js', () => ({ readRemoteBotSessionAccess: async () => 'visible' }));
vi.mock('../../../maker-host/bot-model-chain-settings-store.js', () => ({ readEffectiveBotModelChain: vi.fn(), listBotModelGroupsForRemote: vi.fn(() => ({ routes: [] })), fillBotModelGroupRoutes: vi.fn(async (chain: unknown[]) => chain) }));
vi.mock('../../../maker-ipc/appDefaultModelControl.js', () => ({ resolveAvailableTaskModels: vi.fn() }));
vi.mock('../bots.js', () => ({ botProjectRepository: vi.fn(), createBotProfile: vi.fn(), createBotCanonicalSession: vi.fn(), getBotMemoryService: vi.fn(), getBotRemoteResourceSource: vi.fn(), getBotRemoteSettingsSource: vi.fn(), readBotSettingsProfile: vi.fn(), searchBotHistory: vi.fn(), setBotProfileAvatar: vi.fn(), updateBotProfile: vi.fn() }));
vi.mock('../../../maker-ipc/botSkillService.js', () => ({ listBotSkillsForBot: vi.fn(), readBotSkillForBot: vi.fn(), saveBotSkillForSession: vi.fn(), deleteBotSkillForBot: vi.fn(),
  readBotSkillSourceForBot: vi.fn(async () => '---\nname: report\n---\nSteps'), saveBotSkillSourceForBot: vi.fn(), setBotSkillEnabledForBot: vi.fn() }));
vi.mock('../../../maker-ipc/teammateGuide.js', () => ({ buildTeammateGuide: vi.fn() }));
vi.mock('../../../maker-ipc/botRuntimeEpochRefreshSignal.js', () => ({ requestBotRuntimeEpochRefresh: vi.fn() }));
vi.mock('../../../maker-ipc/botLifecycleService.js', () => ({ runRegisteredBotLifecycleAction: vi.fn() }));
vi.mock('../../../maker-host/index.js', () => ({ listBotSettingsCapabilities: vi.fn(), validateBotCapabilityAdditions: vi.fn() }));
vi.mock('../../../maker-ipc/botLinkedProjects.js', () => ({ botLinkedProjectAccess: vi.fn() }));
vi.mock('../botRemoteResourceProjection.js', () => ({ botRemoteResourceFromSource: vi.fn() }));
vi.mock('../botAvatarSelection.js', () => ({ decodeBotAvatarImage: vi.fn() }));
vi.mock('../botRemoteSettingsResource.js', () => ({ createBotRemoteSettingsResource: () => ({ bindResource: vi.fn() }) }));
vi.mock('../botRemoteEditors.js', () => ({ createBotRemoteEditors: vi.fn() }));

import type { RemoteActionInvokeRequest } from '@cindy/device-link';
import type { BotModelRoute } from '../../../../shared/botModelChain.js';
import { BOT_SETTINGS_ACTION_ID } from '../../../../shared/botRemoteSettings.js';
import { fillBotModelGroupRoutes } from '../../../maker-host/bot-model-chain-settings-store.js';
import { botRemoteManagement } from '../botRemoteManagement.js';
import { createBotRemoteEditors } from '../botRemoteEditors.js';
import { getBotRemoteSettingsSource, readBotSettingsProfile, updateBotProfile } from '../bots.js';
import { listBotSkillsForBot, setBotSkillEnabledForBot } from '../../../maker-ipc/botSkillService.js';
import { requestBotRuntimeEpochRefresh } from '../../../maker-ipc/botRuntimeEpochRefreshSignal.js';

function callProfile(op: string, args?: Record<string, unknown>) {
  const request: RemoteActionInvokeRequest = {
    client: { protocolVersion: 1, primitives: [] },
    collectionId: 'teammates',
    actionId: BOT_SETTINGS_ACTION_ID,
    resourceRef: { collectionId: 'teammates', kind: 'bot', id: 'bot-1' },
    input: { v: 1, op, args },
  };
  return botRemoteManagement.settingsHost.invoke({ controllerDeviceId: 'desktop-a' }, request);
}

it.each(['profile.update', 'profile.acceptModelSelection'])('stores and returns the buddy host’s concrete model and group through %s', async (op) => {
  const original: BotModelRoute = { harness: 'codex', providerId: 'openai', model: 'original', effort: 'medium', fastMode: false };
  const selected: BotModelRoute = { ...original, modelGroup: 'host-b-group' };
  const picked: BotModelRoute = { ...selected, model: 'from-host-b', effort: 'high' };
  const mirror = ({ model, providerId, effort, fastMode }: BotModelRoute) => ({ model, providerId, effort, fastMode });
  const modelCapabilities = (route: BotModelRoute) => ({ modelChain: [route], modelChainOverride: [route], modelOverride: mirror(route) });
  let capabilities = { ...modelCapabilities(original), memory: true };
  vi.mocked(fillBotModelGroupRoutes).mockResolvedValueOnce([picked]);
  vi.mocked(readBotSettingsProfile).mockImplementation(async () => ({ id: 'bot-1', capabilities }) as never);
  vi.mocked(updateBotProfile).mockImplementation(async (input) => {
    const patch = input as { capabilities: typeof capabilities };
    capabilities = { ...capabilities, ...patch.capabilities };
    return { id: 'bot-1', capabilities } as never;
  });
  const update = (patch: { capabilities: object }) => callProfile(op, { patch, expectedVersion: 1 });

  expect((await update({ capabilities: modelCapabilities(selected) })).result).toMatchObject({ ok: true, value: { profile: { capabilities: modelCapabilities(picked) } } });
  expect((await callProfile('profile.get')).result).toMatchObject({ ok: true, value: { profile: { capabilities: modelCapabilities(picked) } } });
  expect((await callProfile('profile.update', { patch: { capabilities: { memory: false } } })).result).toMatchObject({ ok: true, value: { profile: { capabilities: { ...modelCapabilities(picked), memory: false } } } });
  expect((await update({ capabilities: modelCapabilities(original) })).result).toMatchObject({ ok: true, value: { profile: { capabilities: modelCapabilities(original) } } });
  expect((await callProfile('profile.get')).result).toMatchObject({ ok: true, value: { profile: { capabilities: modelCapabilities(original) } } });
  expect(vi.mocked(fillBotModelGroupRoutes).mock.calls).toEqual([[[selected]]]);
  vi.mocked(fillBotModelGroupRoutes).mockClear();
});

it('forwards strict catalog enumeration to the skill service while keeping display reads unchanged', async () => {
  vi.mocked(getBotRemoteSettingsSource).mockResolvedValue({ source: { canonicalSessionId: 'main-1' } } as never);
  vi.mocked(listBotSkillsForBot).mockResolvedValueOnce([{ slug: 'blocked', name: 'Blocked', description: '', updatedAt: '', unreadable: true }]);
  expect((await callProfile('capabilities.catalog', { forConfigSync: true })).result).toMatchObject({ ok: true, value: { personalComplete: false } });
  expect(listBotSkillsForBot).toHaveBeenLastCalledWith('bot-1', { forConfigSync: true });
  vi.mocked(listBotSkillsForBot).mockResolvedValueOnce([]);
  expect((await callProfile('capabilities.catalog')).result).toMatchObject({ ok: true, value: { personal: [] } });
  expect(listBotSkillsForBot).toHaveBeenLastCalledWith('bot-1');
});

it('moves a learned skill to the disabled store and refreshes the teammate through the phone composition', async () => {
  vi.mocked(getBotRemoteSettingsSource).mockResolvedValue({ source: { canonicalSessionId: 'main-1' } } as never);
  const editorDeps = vi.mocked(createBotRemoteEditors).mock.calls[0][0];
  await editorDeps.setSkillEnabled('bot-1', 'report', false);
  expect(setBotSkillEnabledForBot).toHaveBeenCalledExactlyOnceWith('bot-1', 'report', false);
  expect(requestBotRuntimeEpochRefresh).toHaveBeenCalledExactlyOnceWith('main-1', 'resource');
});

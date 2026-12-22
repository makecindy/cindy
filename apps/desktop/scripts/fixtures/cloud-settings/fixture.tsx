import { useTranslation } from 'react-i18next';
import { useMemo } from 'react';
import { mountPage, forbid } from '../../ui-page/harness';
import { CloudSettingsPanel } from '../../../src/renderer/features/cloud-settings/CloudSettingsView';
import { createTrialCloudSettingsClient } from '../../../src/renderer/features/cloud-settings/trialClient';
import {
  CLOUD_SETTINGS_VISIBILITY,
} from '../../../src/renderer/features/cloud-settings/cloudSettingsVisibility';
import { REMOTE_PROVIDERS_PAGE_READS } from '../../../src/renderer/features/cloud-settings/remoteProvidersPageSource';
import { CLOUD_PROVIDER_SETTINGS_CHANNEL } from '../../../src/shared/cloudProviderSettings';
import { BUNDLED_CATALOG } from '@cindy/model-providers';

const targetModel = {
  id: 'fixture-model',
  name: 'Cloud model',
  contextWindow: 200000,
  efforts: ['low', 'high'],
  defaultEffort: 'high',
};
const targetProvider = {
  ...BUNDLED_CATALOG.providers.find((p) => p.id === 'anthropic')!,
  id: 'fixture-provider',
  name: 'Cloud provider',
  connected: true,
  agents: ['claude-code'],
  models: { 'claude-code': [targetModel] },
};

const catalogProviders = [
  targetProvider,
  ...BUNDLED_CATALOG.providers
    .filter((p) => p.id === 'openai' || p.id === 'anthropic')
    .map((p) => ({ ...p, connected: false })),
];
const older = () => window.__uiPage?.ctx?.data?.olderInstance === true;
const holdList = () => window.__uiPage?.ctx?.data?.currentInstance === true;
let releaseList = () => {};
const listHeld = new Promise<void>((resolve) => {
  releaseList = resolve;
});
Object.assign(window, { __uiReleaseProviderList: () => releaseList() });
const receipt = (value: unknown) => ({ ok: true, ownerGeneration: 1, catalogChanged: false, value });
const providerSettings = async (request: { op: string; action?: string; command?: { action: string } }) => {
  if (request.op === 'list' && window.__uiPage?.ctx?.data?.providersUnreadable)
    throw Error('[DEVICE_LINK_TIMEOUT] timeout');
  if (request.op === 'list') {
    if (holdList()) await listHeld;
    return {
      version: 1,
      ownerGeneration: 1,
      providers: catalogProviders,
      providerOrder: [],
      visibility: { status: 'ready', revision: 'r1', overrides: {} },
      supportedOps: older() ? ['list', 'share', 'cli-scan'] : ['list', 'cli-scan', ...REMOTE_PROVIDERS_PAGE_READS],
      ...(older() ? {} : { shareActions: ['received', 'get-credential-consent', 'insights'] }),
      efforts: {},
    };
  }
  if (!older() && request.op === 'xd' && request.action === 'status')
    return receipt({ state: 'ok', source: 'server', endpoint: null, accountTier: null });
  if (!older() && request.op === 'byok' && request.action === 'status')
    return receipt({ state: 'ok', providers: [] });
  if (request.op === 'share' && request.command?.action === 'received')
    return {
      ok: true,
      ownerGeneration: 1,
      catalogChanged: false,
      value: [
        {
          shareId: 'share-1',
          memberId: 'member-1',
          providerId: 'anthropic',
          providerLabel: 'Shared Claude',
          hostDeviceId: 'host',
          deviceName: 'Host',
          status: 'active',
          hostOnline: true,
          hostCapable: true,
          owner: { displayName: 'Ada', avatarUrl: null, region: 'global' },
        },
      ],
    };
  if (request.op === 'cli-scan')
    return {
      ok: true,
      ownerGeneration: 1,
      catalogChanged: false,
      value: {
        detections: [
          { cli: 'claude-cli', providerId: 'anthropic', installed: true, loggedIn: true, sharedWithCindy: false },
        ],
      },
    };
  return forbid(`cloudProviderSettings.${request.op}`)();
};

if (!crypto.randomUUID) {
  let sequence = 0;
  crypto.randomUUID = () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`;
}

function Fixture({
  unavailable,
  bots,
  imReadFailure,
  shown,
  offline,
  defaultName,
  readBroken,
  live,
}: {
  unavailable: boolean;
  bots: boolean;
  imReadFailure: boolean;
  shown: boolean;
  offline: boolean;
  defaultName: boolean;
  readBroken: boolean;
  live: boolean;
}) {
  const { t } = useTranslation();
  const client = useMemo(() => {
    const client = createTrialCloudSettingsClient();
    const connect = client.connect;
    client.connect = async () => ({
      ...(await connect()),
      providerAuthorization: shown ? 1 : undefined,
      botAuthorization: bots || shown ? 1 : undefined,
      mcpAuthorization: undefined,
    });
    if (window.__uiPage?.ctx?.data?.domainUnreadable) {
      const read = client.read;
      client.read = async (domains) =>
        (await read(domains)).map((state) =>
          state.domain === 'agentResource'
            ? { domain: state.domain, status: 'unreadable', revision: null, readErrorCode: 'SETTINGS_REQUEST_FAILED' }
            : state,
        );
    }
    if (readBroken)
      client.read = async () => {
        throw Error('CLOUD_SETTINGS_SCOPE_CHANGED');
      };
    if (imReadFailure) {
      let failures = 0;
      const read = client.read;
      client.read = async (domains) => {
        const states = await read(domains);
        if (failures >= 4 || !domains.some((domain) => domain.startsWith('im'))) return states;
        failures++;
        return states.map((state) =>
          state.domain.startsWith('im')
            ? {
                domain: state.domain,
                status: 'unreadable',
                revision: null,
                readErrorCode: 'SETTINGS_REQUEST_FAILED',
              }
            : state,
        );
      };
    }
    if (unavailable) {
      const read = client.read;
      client.read = async (domains) =>
        (await read(domains)).map((state) =>
          state.domain === 'chatEmbedding'
            ? { domain: state.domain, status: 'unavailable', revision: null }
            : state.domain === 'terminal'
              ? {
                  ...state,
                  value: { defaultShellPref: 'fish' },
                  customizedKeys: ['defaultShellPref'],
                  isCustomized: true,
                }
              : state,
        );
    }
    return client;
  }, [unavailable, bots, imReadFailure, shown, readBroken]);
  return (
    <CloudSettingsPanel
      name={defaultName ? t('cloudSettings.onboarding.defaultNameSole') : 'Cloud example'}
      client={client}
      online={!offline}
      trial={!shown && !live}
      onBack={() => {}}
      visibility={CLOUD_SETTINGS_VISIBILITY}
      onOpenDeviceCard={offline ? () => {} : undefined}
    />
  );
}

mountPage({
  route: '/cloud-settings',
  host: {
    maker: new Proxy({}, { get: (_, name) => forbid(`maker.${String(name)}`) }),
    hostSettings: { update: forbid('hostSettings.update'), get: forbid('hostSettings.get') },
    deviceLink: {
      getState: async () => ({ status: 'disconnected' }),
      listDevices: async () => [],
      onPresenceChanged: () => () => undefined,
      onStatusChanged: () => () => undefined,
      onControlTargetChanged: () => () => undefined,
      invoke: async (deviceId: string, channel: string, args: unknown[] = []) => {
        const [request] = args as [never];
        if (deviceId !== 'cloud-settings-trial') throw Error('Wrong fixture target');
        if (channel === 'maker:model-catalog:read' && (args[0] as { op?: string })?.op === 'locations')
          return { status: 'ready', locations: [] };
        if (channel === CLOUD_PROVIDER_SETTINGS_CHANNEL) return providerSettings(request);
        if (channel.startsWith('cloud:') || channel === 'maker:model-catalog:read')
          throw Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] not allowed');
        if (channel === 'maker:provider:list') return { providers: [targetProvider] };
        if (channel === 'maker:get-capabilities')
          return {
            availableModels: [{ ...targetModel, displayName: targetModel.name }],
            effortLevels: [
              { id: 'low', displayName: 'Low' },
              { id: 'high', displayName: 'High' },
            ],
            permissionModes: [{ id: 'auto', displayName: 'Auto' }],
            hasFastMode: false,
          };
        return forbid(`deviceLink.${channel}`)();
      },
    },
  },
  render: (ctx) => {
    const content = (
      <Fixture
        unavailable={ctx.data.unavailable === true}
        bots={ctx.data.bots === true}
        imReadFailure={ctx.data.imReadFailure === true}
        shown={ctx.data.shown === true}
        offline={ctx.data.offline === true}
        defaultName={ctx.data.defaultName === true}
        readBroken={ctx.data.readBroken === true}
        live={ctx.data.live === true}
      />
    );
    return content;
  },
});

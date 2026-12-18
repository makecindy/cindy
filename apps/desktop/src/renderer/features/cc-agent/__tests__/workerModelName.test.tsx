// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { evictAllRemoteCapabilities } from '@/hooks/useAgentCapabilities';
import { evictAllDeviceProviders } from '@/hooks/useDeviceProviders';
import { resetPluginEnginesStoreForTests } from '@/hooks/usePluginEngines';
import '@/i18n';
import { PLUGIN_ENGINES_INVOKE } from '../../../../shared/pluginEngines';
import { useWorkerModelName } from '../workerModelName';

const modelId = 'official-model';
const capabilities = {
  availableModels: [{ id: modelId, displayName: 'Official catalog name', contextWindow: 8192, efforts: [], defaultEffort: null }],
  permissionModes: [], effortLevels: [], hasFastMode: false,
};
const pluginEngines = [{
  key: 'fixture:engine', providerId: 'acp-plugin:fixture:engine', name: 'Fixture engine',
  models: [{ id: modelId, displayName: 'Plugin model name' }],
}];

function MemberModels({ deviceId }: { deviceId?: string }) {
  const model = useWorkerModelName({ agent: 'codex', modelId }, deviceId);
  const pluginModel = useWorkerModelName({
    agent: 'acp', modelId, providerId: pluginEngines[0].providerId,
  }, deviceId);
  return <div>{model} · {pluginModel}</div>;
}

function Team({ count, deviceId }: { count: number; deviceId?: string }) {
  return Array.from({ length: count }, (_, index) => <MemberModels key={index} deviceId={deviceId} />);
}

afterEach(() => {
  cleanup();
  setDataOwnerGeneration(null);
  evictAllRemoteCapabilities();
  evictAllDeviceProviders();
  resetPluginEnginesStoreForTests();
  vi.unstubAllGlobals();
});

it.each([undefined, 'remote-device'])('shares model directory reads across eight sidebar members on %s', async deviceId => {
  setDataOwnerGeneration('worker-model-directory');
  const getCapabilities = vi.fn(async () => capabilities);
  const listPluginEngines = vi.fn(async () => pluginEngines);
  const listProviders = vi.fn();
  const invoke = vi.fn(async (_device: string, channel: string) => {
    switch (channel) {
      case 'maker:get-capabilities': return capabilities;
      case 'maker:provider:list': return { providers: [], order: [] };
      case PLUGIN_ENGINES_INVOKE.LIST: return pluginEngines;
      default: throw new Error(`Unexpected channel: ${channel}`);
    }
  });
  const getState = vi.fn(async () => ({ linkStatus: 'online' }));
  vi.stubGlobal('electronAPI', {
    maker: { getCapabilities, listPluginEngines, listProviders, onPluginEnginesChanged: () => () => {} },
    deviceLink: { invoke, getState },
  });
  const display = 'Official catalog name · Plugin model name';
  const panel = render(<Team count={8} deviceId={deviceId} />);
  expect(await screen.findAllByText(display)).toHaveLength(8);
  panel.rerender(<Team count={9} deviceId={deviceId} />);
  expect(await screen.findAllByText(display)).toHaveLength(9);

  expect(getState).toHaveBeenCalledTimes(deviceId ? 1 : 0);
  expect(listProviders).not.toHaveBeenCalled();
  expect(getCapabilities).toHaveBeenCalledTimes(deviceId ? 0 : 1);
  expect(listPluginEngines).toHaveBeenCalledTimes(deviceId ? 0 : 1);
  expect(invoke.mock.calls.map(([, channel]) => channel).sort()).toEqual(deviceId
    ? ['maker:get-capabilities', PLUGIN_ENGINES_INVOKE.LIST, 'maker:provider:list'].sort() : []);
});

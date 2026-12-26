// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { WorkerModelSourceMark } from '../WorkerModelSourceMark';

const mocks = vi.hoisted(() => ({
  deviceProviders: vi.fn(),
  localProviders: [] as { id: string; name: string; customIcon?: string }[],
  remoteProviders: [] as { id: string; name: string; customIcon?: string }[],
  plugin: { name: 'Studio Engine', providerName: 'Studio', providerIconDataUrl: 'data:image/png;base64,c3R1ZGlv' },
}));

vi.mock('@/components/new-chat/ModelIconMark', () => ({
  ModelIconMark: ({ providerId, name }: { providerId: string; name?: string }) =>
    <span data-model-icon={providerId} data-provider-name={name} />,
}));
vi.mock('@/hooks/useProviders', () => ({ useProviders: () => ({ providers: mocks.localProviders }) }));
vi.mock('@/hooks/useDeviceProviders', () => ({
  useDeviceProviders: (deviceId?: string) => { mocks.deviceProviders(deviceId); return { providers: mocks.remoteProviders }; },
}));
vi.mock('@/hooks/usePluginEngines', () => ({ usePluginEngineIdentity: () => mocks.plugin }));
vi.mock('@/lib/authDeviceIdStore', () => ({ useCurrentAuthDeviceId: () => 'self' }));

afterEach(() => {
  cleanup();
  mocks.deviceProviders.mockClear();
  mocks.localProviders = [];
  mocks.remoteProviders = [];
});

const mark = (label: string) => screen.getByRole('img', { name: label });

it('shows the provider logo with a remote badge for a model on another computer', () => {
  render(<WorkerModelSourceMark label="Codex" agent="codex" providerId="openai" modelId="gpt-5.5" taskDeviceId="office" remote />);
  expect(mark('Codex').getAttribute('title')).toBe('Codex');
  expect(mark('Codex').querySelector('[data-remote-source-mark] [data-model-icon="openai"]')).toBeTruthy();
  expect(mark('Codex').querySelector('[data-route-source-mark]')).toBeNull();
  expect(mocks.deviceProviders).toHaveBeenLastCalledWith('office');
});

it('wraps a routed provider in the route badge instead of the remote badge', () => {
  render(<WorkerModelSourceMark label="Claude Code" agent="claude-code" providerId="anthropic" routed remote />);
  expect(mark('Claude Code').querySelector('[data-route-source-mark] [data-model-icon="anthropic"]')).toBeTruthy();
  expect(mark('Claude Code').querySelector('[data-remote-source-mark]')).toBeNull();
});

it('reads a custom provider from the composite catalog of the agent computer behind the task computer', () => {
  mocks.remoteProviders = [{ id: 'studio-proxy', name: 'Studio Proxy' }];
  render(<WorkerModelSourceMark label="Codex" agent="codex" providerId="studio-proxy" agentDeviceId="share:studio" taskDeviceId="office" remote />);
  expect(mark('Codex').querySelector('[data-model-icon="studio-proxy"]')?.getAttribute('data-provider-name')).toBe('Studio Proxy');
  expect(mocks.deviceProviders.mock.lastCall?.[0]).toContain('office');
  expect(mocks.deviceProviders.mock.lastCall?.[0]).toContain('share:studio');
});

it('reads the local catalog when the task runs on this computer', () => {
  mocks.localProviders = [{ id: 'local-proxy', name: 'Local Proxy' }];
  render(<WorkerModelSourceMark label="Codex" agent="codex" providerId="local-proxy" taskDeviceId="self" />);
  expect(mark('Codex').querySelector('[data-model-icon="local-proxy"]')?.getAttribute('data-provider-name')).toBe('Local Proxy');
  expect(mocks.deviceProviders).toHaveBeenLastCalledWith(undefined);
});

it('falls back to the engine icon when the provider has no logo', () => {
  render(<WorkerModelSourceMark label="Codex" agent="codex" providerId="unknown-proxy" />);
  expect(mark('Codex').querySelector('[data-model-icon]')).toBeNull();
  expect(mark('Codex').querySelector('svg')).toBeTruthy();
});

it('skips remote catalog reads while the task computer is unreachable', () => {
  render(<WorkerModelSourceMark label="Codex" agent="codex" providerId="openai" taskDeviceId="office" readRemote={false} remote />);
  expect(mocks.deviceProviders).toHaveBeenLastCalledWith(undefined);
  expect(mark('Codex').querySelector('[data-model-icon="openai"]')).toBeTruthy();
});

it('shows the plugin provider icon for a plugin engine', () => {
  render(<WorkerModelSourceMark label="Studio Engine" agent="acp" providerId="acp-plugin:studio" />);
  expect(mark('Studio Engine').querySelector('img')?.getAttribute('src')).toBe(mocks.plugin.providerIconDataUrl);
  expect(mocks.deviceProviders).toHaveBeenLastCalledWith(undefined);
});

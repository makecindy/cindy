import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';

const source = ts.createSourceFile('index.ts', readFileSync(resolve(process.cwd(), 'src/main/device-link/index.ts'), 'utf8'), ts.ScriptTarget.Latest, true);
const names = new Set(['syncWithAuthState', 'restartDeviceLinkForAuthRealmChange', 'restartDeviceLinkForRelayChange', 'updateRemoteDaemonEdgeState']);
const code = ts.transpileModule(source.statements
  .filter((node) => ts.isFunctionDeclaration(node) && node.name && names.has(node.name.text))
  .map((node) => node.getText(source).replace(/^export /, '')).join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

function desktop(overrides: Record<string, unknown> = {}) {
  const account = { owner: 'owner-a', signedIn: true };
  let release = () => {};
  const released = new Promise<void>((done) => { release = done; });
  const ports = {
    isHostClientMode: () => false, isAppSessionBoundaryPending: () => false, mayConnect: () => true,
    client: {}, arbiter: {}, delegatedToDaemon: false, log: { warn: vi.fn() },
    authManager: { getAuthState: () => ({ isAuthenticated: account.signedIn }), getActiveAuthRealm: () => 'global' },
    activeOwnerScopeKey: () => account.owner, activateRemoteControlAccount: async () => undefined,
    revokeRemoteDaemonEdge: vi.fn(() => released), stopArbitrationAndTeardown: vi.fn(() => released),
    sshAccessTarget: null, sharedWiring: { start: vi.fn() }, syncDesktopEdgeConfigToDaemon: vi.fn(async () => undefined),
    pollExternalSettingsChange: vi.fn(), syncSettingsToRemoteDaemon: vi.fn(),
    forgetDeviceSigningKeys: vi.fn(), ...overrides,
  };
  const api = new Function(...Object.keys(ports), `let authSettingsGeneration = 0, appliedAuthOwner = null, authRealmReconnectGeneration = 0, daemonEdgeState = null;
${code}
return { syncWithAuthState, restartDeviceLinkForRelayChange, updateRemoteDaemonEdgeState };`)(...Object.values(ports)) as {
    syncWithAuthState: (signedIn: boolean) => void; restartDeviceLinkForRelayChange: () => void;
    updateRemoteDaemonEdgeState: (edge: { connected: boolean; issue: string | null }) => void };
  return { ...api, ports, account, release };
}

it.each([['this process', {}], ['another process', { mayConnect: () => false }], ['the Host', { isHostClientMode: () => true }]])(
  'forgets the signing keys on sign-out while the connection belongs to %s', (_owner, overrides) => {
    const { syncWithAuthState, ports } = desktop(overrides);
    syncWithAuthState(false);
    expect(ports.forgetDeviceSigningKeys).toHaveBeenCalledOnce();
  });

it.each([false, true])('forgets them when the account changes, after the previous connection is released (delegated=%s)', async (delegatedToDaemon) => {
  const { syncWithAuthState, ports, account, release } = desktop({ delegatedToDaemon });
  syncWithAuthState(true);
  await vi.waitFor(() => expect(ports.syncSettingsToRemoteDaemon).toHaveBeenCalledOnce());
  syncWithAuthState(true);
  await vi.waitFor(() => expect(ports.syncSettingsToRemoteDaemon).toHaveBeenCalledTimes(2));
  expect(ports.forgetDeviceSigningKeys).not.toHaveBeenCalled();
  account.owner = 'owner-b';
  syncWithAuthState(true);
  await new Promise<void>((done) => { setImmediate(done); });
  expect(ports.forgetDeviceSigningKeys).not.toHaveBeenCalled();
  release();
  await vi.waitFor(() => expect(ports.syncSettingsToRemoteDaemon).toHaveBeenCalledTimes(3));
  expect(ports.forgetDeviceSigningKeys).toHaveBeenCalledOnce();
});

it.each([['connected', {}], ['not connected', { client: null, arbiter: null }], ['delegated', { delegatedToDaemon: true }], ['not allowed to connect', { mayConnect: () => false }]])(
  'forgets the signing keys when the relay changes while %s', (_state, overrides) => {
    const { restartDeviceLinkForRelayChange, ports } = desktop(overrides);
    restartDeviceLinkForRelayChange();
    expect(ports.forgetDeviceSigningKeys).toHaveBeenCalledOnce();
  });

it('forgets the signing keys once when the background process reports that this device was removed', () => {
  const { updateRemoteDaemonEdgeState, ports } = desktop({ delegatedToDaemon: true, refreshRemoteStatus: vi.fn(),
    broadcast: vi.fn(), DEVICE_LINK_PUSH: {}, getDeviceLinkStatus: () => 'stopped', getDirectDataDeviceIds: () => [] });
  updateRemoteDaemonEdgeState({ connected: false, issue: null });
  expect(ports.forgetDeviceSigningKeys).not.toHaveBeenCalled();
  updateRemoteDaemonEdgeState({ connected: false, issue: 'device-removed' });
  updateRemoteDaemonEdgeState({ connected: false, issue: 'device-removed' });
  expect(ports.forgetDeviceSigningKeys).toHaveBeenCalledOnce();
});

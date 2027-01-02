import fs from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import ts from 'typescript';
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import {
  cloudManagementProviderRegistry,
  registerCloudDomainCall,
  runCloudManagementExecution,
} from '../host-settings/managementCalls.js';
import type { ManagementExecution } from '../host-settings/management.js';
import { listProviderManagement } from '../host-settings/managementProviders.js';
import { MAKER_INVOKE } from '../maker-ipc/channels.js';

const source = fs.readFileSync(new URL('../bootstrap-electron.ts', import.meta.url), 'utf8');
const start = source.indexOf('if (hostClientMode) nativeOAuthWindow = createNativeOAuthWindow(nativeOAuth);');
const end = source.indexOf('setSubscriptionAccountInvalidatedHandler((providerId) => {', start);
if (start < 0 || end <= start) throw new Error('native OAuth IPC registration block not found');
const compiled = ts.transpileModule(source.slice(start, end), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

const nativeChannels = new Set<string>([
  MAKER_INVOKE.CLAUDE_OAUTH_LOGIN,
  MAKER_INVOKE.CLAUDE_OAUTH_LOGOUT,
  MAKER_INVOKE.CLAUDE_OAUTH_CANCEL,
  MAKER_INVOKE.XAI_OAUTH_LOGIN,
  MAKER_INVOKE.XAI_OAUTH_LOGOUT,
  MAKER_INVOKE.XAI_OAUTH_CANCEL,
]);
const routedChannels = new Set(HOST_IPC_ENTRIES.map(entry => entry.channel));

function loadNativeOAuthRegistration(hostClientMode: boolean) {
  const nativeOAuth = {
    login: vi.fn(async (_provider: string, _lease: unknown, _key?: string, _method?: string) =>
      ({ ok: true, authorized: true })),
    logout: vi.fn(async (_provider: string, _lease: unknown) => ({ authorized: false })),
    captureCancel: vi.fn(() => () => ({ authorized: false })),
  };
  const loginNativeProvider = vi.fn((event: unknown, provider: string, key?: string, method?: string) =>
    nativeOAuth.login(provider, { senderEvent: event }, key, method));
  const captureWindowAction = vi.fn(() => ({
    caller: 'management' as const,
    signal: new AbortController().signal,
    assertCurrent() {},
    ownerScope: { dataOwnerId: 'owner', ownerGeneration: 1 },
    document: {},
  }));
  const registeredIpc = new Map<string, unknown>();
  const ipcMain = {
    handle: (channel: string, handler: unknown) => {
      if (routedChannels.has(channel)) return;
      registeredIpc.set(channel, handler);
    },
  };
  const deps = {
    hostClientMode,
    createNativeOAuthWindow: vi.fn(() => vi.fn()),
    nativeOAuth,
    cloudManagementProviderRegistry,
    ipcMain,
    MAKER_IPC_INVOKE: MAKER_INVOKE,
    loginNativeProvider,
    captureWindowAction,
    throwIpcError: (code: string, message: string) => {
      throw Object.assign(new Error(message), { code });
    },
  };
  const run = new Function(
    'deps',
    `const {${Object.keys(deps).join(',')}} = deps; let nativeOAuthWindow; ${compiled}; return { nativeOAuthWindow };`,
  ) as (input: typeof deps) => { nativeOAuthWindow: unknown };
  const loaded = run(deps);
  return { ...loaded, ...deps, registeredIpc };
}

describe('native OAuth management actions in attached mode', () => {
  it.each([true, false])('keeps cloud provider authorization and disconnect working (hostClientMode=%s)', async hostClientMode => {
    const f = loadNativeOAuthRegistration(hostClientMode);
    for (const channel of nativeChannels) expect(routedChannels.has(channel)).toBe(true);
    expect(Boolean(f.nativeOAuthWindow)).toBe(hostClientMode);
    expect(f.registeredIpc.size).toBe(0);
    let xaiConnected = true;
    registerCloudDomainCall('maker:provider:list', () => ({
      providers: [
        { id: 'anthropic', name: 'Claude', source: 'builtin', connected: false, auth: { method: 'oauth' } },
        { id: 'xai', name: 'xAI', source: 'builtin', connected: xaiConnected, auth: { method: 'oauth' } },
      ],
    }));
    registerCloudDomainCall('maker:provider:presets', () => ({ presets: [] }));
    f.nativeOAuth.logout.mockImplementation(async (_provider: string, _lease: unknown) => {
      xaiConnected = false;
      return { authorized: false };
    });
    const entries = await listProviderManagement({ key: 'fixture', assertCurrent() {} });
    const execution: ManagementExecution = {
      signal: new AbortController().signal,
      assertCurrent() {},
      onCancel() {},
      prompt() {},
    };
    const authorize = entries.find(entry => entry.id === 'provider:anthropic')!.actions
      .find(action => action.intent === 'authorize')!;
    await runCloudManagementExecution(execution, () => authorize.run({}, execution));
    expect(f.nativeOAuth.login).toHaveBeenCalledWith('claude', expect.anything(), undefined, undefined);
    const disconnect = entries.find(entry => entry.id === 'provider:xai')!.actions
      .find(action => action.intent === 'disconnect')!;
    await runCloudManagementExecution(execution, () => disconnect.run({}, execution));
    expect(f.nativeOAuth.logout).toHaveBeenCalledWith('xai', expect.anything());
  });
});

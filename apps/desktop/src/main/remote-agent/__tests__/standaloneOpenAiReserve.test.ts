import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { providerShareGuestPeer } from '@cindy/device-link';
import type { AgentEvent, AgentSessionHandle, BaseAgent } from '@cindy/maker-core';
import { BUNDLED_CATALOG, buildRegistry, buildUserProvider, type Catalog } from '@cindy/model-providers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => ({
  root: '',
  owner: 'owner-0',
  catalog: { providers: [] } as unknown as Catalog,
  readUsage: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { getPath: () => env.root, getAppPath: () => env.root, isPackaged: false, on: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn(), on: vi.fn() },
  net: { fetch: vi.fn() },
  powerMonitor: { on: vi.fn(), off: vi.fn(), getSystemIdleState: () => 'active' },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock(import('../../appSessionState.js'), async original => ({
  ...await original(),
  activeOwnerScopeKey: () => env.owner,
  getActiveAppSession: () => ({ dataOwnerId: env.owner, generation: 1 }) as never,
  isAppSessionBoundaryPending: () => false,
  ownerScopedUserDataPath: (...parts: string[]) => path.join(env.root, 'owners', env.owner, ...parts),
}));
vi.mock(import('../../maker-host/active-catalog.js'), async original => ({
  ...await original(), getActiveCatalog: () => env.catalog,
}));
vi.mock(import('../../subscription-accounts/nativeCli.js'), async original => ({
  ...await original(), readNativeAccountUsage: env.readUsage,
}));
vi.mock('../../device-link/index.js', () => ({ getSelfDeviceId: () => 'self', remoteBackgroundInvoke: vi.fn() }));
vi.mock('../../device-link/dispatch.desktop.js', () => ({}));
vi.mock('../../maker-host/index.js', () => ({ getMakerIfReady: vi.fn() }));
vi.mock('../../cindy-evaluate/remoteDecisionHost.js', () => ({}));
vi.mock('../../device-link/providerShareUsageStore.js', () => ({ installProviderShareUsageStore: () => ({}) }));
vi.mock('../../utility-model/oneShotCandidates.js', () => ({ requestExplicitUtilityText: vi.fn(), requestUtilityText: vi.fn() }));

import { legacyCodexAccountHome } from '../../maker-host/codex-account-path.js';
import { parseCodexAccountIdentity } from '../../maker-host/codex-auth-identity.js';
import { readModelGroupsConfig, setModelGroupSourceCatalog, writeModelGroupsConfig } from '../../model-groups/store.js';
import { withSubscriptionAccounts } from '../../subscription-accounts/agent.js';
import { RemoteAgentPoller, RemoteAgentRunClient } from '../controller/runClient.js';
import { hostedStartOptions } from '../host/hostedStartOptions';
import * as runHost from '../host/runHost';
import { installRemoteAgentHost } from '../host/service';

const MODEL = 'gpt-5.5';
const EXTRA = 'openai-extra';
const RESERVE = 20;
const RESERVED = 'the shared provider has reached its owner quota reserve';
const MINUTE = 60_000;
const hosts: ReturnType<typeof runHost.createRemoteAgentHost>[] = [];
const clients: RemoteAgentRunClient[] = [];
let sequence = 0;

const home = () => legacyCodexAccountHome(env.root, env.owner, EXTRA);
const jwt = (payload: object) => ['{"alg":"none"}', JSON.stringify(payload), 'sig']
  .map(part => Buffer.from(part).toString('base64url')).join('.');

function signIn(login: string) {
  fs.mkdirSync(home(), { recursive: true });
  const auth = JSON.stringify({ tokens: {
    access_token: `token-${login}-${sequence += 1}`,
    id_token: jwt({ sub: login, email: `${login}@example.com`,
      'https://api.openai.com/auth': { chatgpt_account_id: `workspace-${login}` } }),
  } });
  fs.writeFileSync(path.join(home(), 'auth.json'), auth);
  fs.writeFileSync(path.join(home(), 'account.json'), JSON.stringify(parseCodexAccountIdentity(auth)));
}
const signOut = () => fs.rmSync(path.join(home(), 'auth.json'));
const signedInAs = () => parseCodexAccountIdentity(fs.readFileSync(path.join(home(), 'auth.json'), 'utf8'))!.label.split('@')[0];

const quota = (usedPercent: number) => ({ codexUsage: { webSnapshot: null, appServerBuckets: { codex: {
  limitId: 'codex', limitName: null, updatedAt: Date.now(), secondary: null,
  primary: { usedPercent, windowMinutes: 10_080, resetsAt: Math.floor(Date.now() / 1000) + 86_400 },
} } } });
const unreadable = async () => { throw new Error('usage endpoint unavailable'); };

function desktopReserveCheck() {
  const capture = vi.spyOn(runHost, 'createRemoteAgentHost').mockImplementationOnce(() => { throw new Error('captured'); });
  try {
    expect(() => installRemoteAgentHost({ userDataDir: env.root, settleContextWindowBudget: () => null,
      getMaker: () => { throw new Error('unexpected'); } })).toThrow('captured');
    return capture.mock.calls[0][0].checkHostedReserve;
  } finally { capture.mockRestore(); }
}

async function chat({ kind = 'codex', guest = true, reserve = RESERVE }: {
  kind?: 'codex' | 'claude-code' | 'pi'; guest?: boolean; reserve?: number;
} = {}) {
  const reached: string[] = [];
  let finish!: () => void;
  const closed = new Promise<void>(resolve => { finish = resolve; });
  const handle = {
    id: 'native', agentKind: kind, model: MODEL, setInteractionResolver() {},
    send: async () => { reached.push('send'); },
    steer: async () => { reached.push('steer'); },
    compactSession: async () => { reached.push('compactSession'); },
    abort: async () => {}, close: async () => finish(),
    events: () => ({ async *[Symbol.asyncIterator](): AsyncIterator<AgentEvent> { await closed; } }),
    getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
  } as unknown as AgentSessionHandle;
  const agent = withSubscriptionAccounts({ kind, startSession: async () => handle } as unknown as BaseAgent);
  const host = runHost.createRemoteAgentHost({
    checkHostedReserve: desktopReserveCheck(), isAgentAvailable: () => true,
    startHosted: input => agent.startSession(hostedStartOptions(input)),
    runsRoot: path.join(env.root, 'runs'), captureOwner: () => env.owner, isOwnerCurrent: () => true,
    isControllerAuthorized: () => true, controllerTrust: () => guest ? 'guest' : 'owner',
    providerAccess: { resolve: async () => EXTRA, isAllowed: () => true },
    bindGuestProviderRoute: async () => ({ routeToken: 'route', modelIds: [MODEL], release() {} }),
  });
  hosts.push(host);
  const peer = guest ? providerShareGuestPeer('share', 'member', 'guest-device') : 'my-other-computer';
  const poller = new RemoteAgentPoller(async args =>
    JSON.parse(JSON.stringify(await host.handle(peer, JSON.parse(JSON.stringify(args[0]))) ?? null)));
  const client = new RemoteAgentRunClient(randomUUID(), poller, {
    onEvent() {}, onState() {}, onRequest: async () => ({ type: 'callback', value: undefined }), onWs() {}, onClosed() {},
  }, randomUUID);
  clients.push(client);
  await client.open(kind, { sessionId: 'task', virtualWorkspace: true,
    options: { model: MODEL, providerId: EXTRA, ...(guest ? {} : { subscriptionReservePercent: reserve }) },
    workspace: { workingDir: '/controller/work', platform: 'darwin', shell: 'bash' },
    projectFiles: [], ancestorFiles: [], personal: { files: [] }, mcpServers: [] });
  const call = (method: 'send' | 'steer' | 'compactSession', message: unknown = { content: 'hello', attachments: [] }) =>
    client.call(method, method === 'compactSession' ? [] : [message]);
  return { reached, call };
}

const withImage = { content: [{ type: 'image', attachment: 0 }], attachments: [{ data: 'AAAA', ext: 'png' }] };
function whileSavingAttachment(change: () => void) {
  const write = fs.promises.writeFile;
  return vi.spyOn(fs.promises, 'writeFile').mockImplementationOnce(async (...args) => {
    change();
    return write(...args);
  });
}
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

beforeEach(() => {
  env.root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-standalone-reserve-'));
  env.owner = `owner-${sequence += 1}`;
  env.catalog = { providers: [buildUserProvider({ id: EXTRA, name: 'Extra', auth: { method: 'oauth', native: 'codex' },
    runtimes: { codex: { baseUrl: 'https://chatgpt.com/backend-api/codex', wireProtocol: 'openai-responses', models: [{ id: MODEL, name: MODEL }] } },
  } as never, { modelRegistry: BUNDLED_CATALOG.modelRegistry })] } as unknown as Catalog;
  fs.mkdirSync(path.join(env.root, 'owners', env.owner), { recursive: true });
  setModelGroupSourceCatalog({ views: buildRegistry(env.catalog, {} as never), agents: ['codex'], available: () => true });
  writeModelGroupsConfig({ ...readModelGroupsConfig(), autoReservePercent: { 'auto:openai': RESERVE } });
  env.readUsage.mockReset();
  signIn('first');
});

afterEach(async () => {
  for (const client of clients.splice(0)) client.abandon('test-finished');
  await Promise.all(hosts.splice(0).map(host => host.dispose()));
  vi.restoreAllMocks();
  vi.useRealTimers();
  fs.rmSync(env.root, { recursive: true, force: true });
});

describe('remote chats on an OpenAI connection outside the account pool', () => {
  it.each(['send', 'steer', 'compactSession'] as const)('stops a guest %s at the reserve', async method => {
    env.readUsage.mockImplementation(async () => quota(85));
    const task = await chat();

    await expect(task.call(method)).rejects.toThrow(RESERVED);

    expect(task.reached).toEqual([]);
    expect(env.readUsage).toHaveBeenCalledWith('openai', home());
  });

  it.each(['codex', 'claude-code', 'pi'] as const)('stops the owner\'s other computer at the reserve on %s', async kind => {
    env.readUsage.mockImplementation(async () => quota(85));
    const task = await chat({ kind, guest: false });

    await expect(task.call('send')).rejects.toThrow(/belowReserve/);

    expect(task.reached).toEqual([]);
  });

  it('keeps sending above the reserve and notices when the balance drops to it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    env.readUsage.mockImplementation(async () => quota(50));
    const task = await chat();
    await task.call('send');
    await task.call('steer');
    expect(env.readUsage).toHaveBeenCalledTimes(1);

    env.readUsage.mockImplementation(async () => quota(85));
    later(MINUTE / 2);

    await expect(task.call('send')).rejects.toThrow(RESERVED);
    expect(task.reached).toEqual(['send', 'steer']);
  });

  it('reads an unreadable quota once more and holds the message if that fails too', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    env.readUsage.mockImplementation(unreadable);
    const task = await chat({ guest: false });
    await expect(task.call('send')).rejects.toThrow(/quotaUnreadable/);
    expect(env.readUsage).toHaveBeenCalledTimes(2);

    later(MINUTE);
    env.readUsage.mockImplementationOnce(unreadable).mockImplementation(async () => quota(50));
    await task.call('send');

    expect(env.readUsage).toHaveBeenCalledTimes(4);
    expect(task.reached).toEqual(['send']);
  });

  it('uses the last reading for ten minutes while new readings fail, then holds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    env.readUsage.mockImplementation(async () => quota(50));
    const task = await chat({ guest: false });
    await task.call('send');
    env.readUsage.mockImplementation(unreadable);

    later(9 * MINUTE);
    await task.call('send');
    later(2 * MINUTE);

    await expect(task.call('send')).rejects.toThrow(/quotaUnreadable/);
    expect(task.reached).toEqual(['send', 'send']);
  });

  it('keeps sending for an account that reports no quota', async () => {
    env.readUsage.mockImplementation(async () => ({ codexUsage: null }));
    const task = await chat();

    await task.call('send');

    expect(task.reached).toEqual(['send']);
  });

  it('does not read the quota when no reserve is set', async () => {
    writeModelGroupsConfig({ ...readModelGroupsConfig(), autoReservePercent: {} });
    const task = await chat({ guest: false, reserve: 0 });

    await task.call('send');

    expect(task.reached).toEqual(['send']);
    expect(env.readUsage).not.toHaveBeenCalled();
  });

  describe('when the signed-in account changes', () => {
    beforeEach(() => {
      env.readUsage.mockImplementation(async () => quota(signedInAs() === 'first' ? 10 : 85));
    });

    it.each(['send', 'steer', 'compactSession'] as const)('checks the new account if it changes while %s is being checked', async method => {
      env.readUsage.mockImplementationOnce(async () => {
        const reading = quota(10);
        signIn('second');
        return reading;
      });
      const task = await chat();

      await expect(task.call(method)).rejects.toThrow(RESERVED);

      expect(task.reached).toEqual([]);
    });

    it.each(['send', 'steer'] as const)('checks the new account if it changes while a %s attachment is saved', async method => {
      const task = await chat();
      await task.call('send');
      const saving = whileSavingAttachment(() => signIn('second'));

      await expect(task.call(method, withImage)).rejects.toThrow(RESERVED);

      expect(saving).toHaveBeenCalled();
      expect(task.reached).toEqual(['send']);
    });

    it('does not reuse the previous account\'s reading for the next message', async () => {
      const task = await chat();
      await task.call('send');
      signIn('second');

      await expect(task.call('send')).rejects.toThrow(RESERVED);

      expect(task.reached).toEqual(['send']);
    });

    it('keeps the reading when only the token is renewed', async () => {
      const task = await chat();
      await task.call('send');
      signIn('first');
      await task.call('send');

      expect(task.reached).toEqual(['send', 'send']);
      expect(env.readUsage).toHaveBeenCalledTimes(1);
    });

    it('holds the message while the account keeps changing', async () => {
      env.readUsage.mockImplementation(async () => { signIn(`login-${sequence}`); return quota(10); });
      const task = await chat({ guest: false });

      await expect(task.call('send')).rejects.toThrow(/quotaUnreadable/);

      expect(task.reached).toEqual([]);
    });

    it('leaves a signed-out connection to the engine', async () => {
      signOut();
      const task = await chat();

      await task.call('send');

      expect(task.reached).toEqual(['send']);
      expect(env.readUsage).not.toHaveBeenCalled();
    });

    it.each(['send', 'steer'] as const)('checks the account that signs in while a %s attachment is saved', async method => {
      signOut();
      const task = await chat();
      await task.call('send');
      whileSavingAttachment(() => signIn('second'));

      await expect(task.call(method, withImage)).rejects.toThrow(RESERVED);

      expect(task.reached).toEqual(['send']);
    });
  });
});

import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { PluginInstallAttribution, PluginUsageOperationInput, PluginUsageOperationsAck } from '@cindy/plugin-protocol';
import { expect, it, vi } from 'vitest';
import type { PluginUsageIdentity } from '../../../shared/pluginUsage';
import { applyPermissionChange } from '../../analyticsSettingsService';
import { acknowledgeConsent, acceptPrivacyConsent, refreshAnalyticsSettingsFromDisk, setAnalyticsEnabled } from '../../analytics-settings-store';
import { commitActiveAppSession } from '../../appSessionState';
import { RemotePluginManagement } from '../../cindy-brain/remotePluginManagement';
import { acceptCurrentLegalTerms, __testing as termsTesting } from '../../legal-terms-store';
import { createRemotePluginAgent } from '../../mcp-integrations/remotePluginAgent';
import { createPluginMarketAgentTools } from '../../plugin-market/agentTools';
import { createDesktopPluginMarketApi } from '../../plugin-market/api.desktop';
import { capturePluginInstallationReporter, flushPluginUsageLifecycle, initializePluginUsageForegroundAdmission } from '../current';

const profile = vi.hoisted(() => ({
  dir: '', endpoint: '', subject: '', token: '', net: vi.fn<typeof fetch>(),
  orgId: null as string | null, realm: 'global', authListeners: new Set<() => void>(),
}));
vi.mock('electron', () => ({
  app: { isPackaged: true, getVersion: () => '1.0.0', getPath: () => profile.dir },
  BrowserWindow: { getAllWindows: () => [] },
  net: { fetch: profile.net },
}));
vi.mock('../../authManager.js', () => ({
  getAccessToken: () => profile.token,
  getCurrentUserId: () => profile.subject,
  getActiveAuthRealm: () => profile.realm,
  isLocalMode: () => false,
  getCurrentOrganizationId: () => profile.orgId,
  onAuthStateChange: (listener: () => void) => {
    profile.authListeners.add(listener);
    return () => profile.authListeners.delete(listener);
  },
}));
vi.mock('../../clientEndpointsService', () => ({ getClientEndpoint: () => profile.endpoint }));
vi.mock('../../localDb/client/current.js', () => ({ getCurrentDbClientSnapshot: () => null, onCurrentDbClientInstalled: () => () => {} }));
vi.mock('../../i18n.desktop.js', () => ({ getResolvedMainLocale: () => 'en' }));
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) },
}));

interface LoopbackFixture {
  endpoint: string;
  legacyEndpoint?: string;
  legacy?: Omit<LoopbackFixture, 'legacy' | 'legacyEndpoint'>;
  clientToken: string;
  platformToken: string;
  subject: string;
  pluginId: string;
  releaseId: string;
}

const fixturePath = process.env.CINDY_INSTALL_FIXTURE;
const fixture = fixturePath ? JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as LoopbackFixture : undefined;

async function withoutSettingsFileReads(run: () => Promise<void>): Promise<void> {
  const spies = [vi.spyOn(fs, 'openSync'), vi.spyOn(fs, 'readFileSync'), vi.spyOn(fs, 'statSync'),
    vi.spyOn(fs, 'lstatSync'), vi.spyOn(fs, 'existsSync'), vi.spyOn(fs, 'accessSync'),
    vi.spyOn(fs.promises, 'open'), vi.spyOn(fs.promises, 'readFile'), vi.spyOn(fs.promises, 'stat')];
  try {
    await run();
    const paths = spies.flatMap(spy => spy.mock.calls.map(([file]) => basename(String(file))));
    expect(paths.filter(path => path === 'analytics-settings.json' || path === 'legal-terms-consent.json')).toEqual([]);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

it.runIf(Boolean(fixture))('sends from the default Desktop queue using in-memory authorization and scope', async () => {
  const { endpoint, clientToken, platformToken, subject, pluginId, releaseId } = fixture!;
  expect(endpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  Object.assign(profile, { dir: fs.mkdtempSync(join(tmpdir(), 'cindy-install-stats-')), endpoint, subject, token: clientToken });
  commitActiveAppSession('cloud', subject);
  initializePluginUsageForegroundAdmission();

  const requests: string[] = [];
  const receipts: PluginUsageOperationsAck[] = [];
  const bodies: PluginUsageOperationInput[][] = [];
  let loseResponse = false;
  let holdSend = false;
  let inFlight: AbortSignal | undefined;
  const operations = '/api/plugins/usage/batch';
  profile.net.mockReset().mockImplementation(async (url, init) => {
    const target = new URL(String(url));
    expect(target.origin).toBe(endpoint);
    if (holdSend && target.pathname === operations) {
      const signal = init?.signal;
      if (!signal) throw new Error('Missing cancellation signal');
      inFlight = signal;
      await new Promise<void>(resolve => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', () => resolve(), { once: true });
      });
      signal.throwIfAborted();
    }
    requests.push(target.pathname);
    const response = await fetch(url, init);
    if (target.pathname === operations) {
      bodies.push(JSON.parse(String(init?.body)).items);
      receipts.push(await response.clone().json());
      if (loseResponse) {
        loseResponse = false;
        throw new Error('Synthetic lost response after the server committed the receipt');
      }
    }
    return response;
  });
  const read = async () => {
    const response = await fetch(`${endpoint}/admin-platform/plugins/${pluginId}/operations-statistics`, {
      headers: { Authorization: `Bearer ${platformToken}` },
    });
    expect(response.status).toBe(200);
    return (await response.json()).windows[0].growth;
  };
  const api = createDesktopPluginMarketApi();
  const unexpected = async (): Promise<never> => { throw new Error('Search must not install or call a plugin'); };
  const market = {
    query: async (input: { query?: string; limit?: number; counts?: boolean }) => {
      const page = await api.catalog(input);
      expect(page.plugins).toEqual([]);
      return { items: [], nextCursor: page.nextCursor, counts: null, unavailableReason: null,
        customSourceNames: [], unavailableCustomSourceNames: [] };
    },
    snapshot: unexpected, detail: unexpected, install: unexpected,
  };
  const local = createPluginMarketAgentTools({
    market, installedState: () => ({ exists: false, errorCode: null }), captureRead: () => () => {},
    captureInstall: () => { throw new Error('Search must not capture installation permission'); },
  });
  const executor = new RemotePluginManagement({
    list: () => [], market, capture: () => () => true, captureReceipt: () => () => true,
    setEnabled: unexpected, uninstall: unexpected,
  });
  const remote = createRemotePluginAgent({
    device: 'fixture-executor', assertCurrent() {},
    invoke: async (_device, _channel, args) => ({
      ok: true, result: await executor.invoke('fixture-controller', args[0] as Parameters<typeof executor.invoke>[1]),
    }),
  });
  const identity: PluginUsageIdentity = {
    pluginId, releaseId, ghostId: 'fixture', displayName: 'Fixture', version: '1.0.0', revision: 'fixture', stableKey: 'fixture',
    sourceKind: 'server', organizationId: null, sourceKey: null, serverRoot: endpoint, verifiedServerRoot: endpoint, reportingScope: 'public',
  };
  const dimensions = [
    { channel: 'agent_recommendation', behavior: 'new_install', initiator: 'unknown', agentSource: 'agent_proactive' },
    { channel: 'market_search', behavior: 'new_install', initiator: 'mobile' },
    { channel: 'agent_recommendation', behavior: 'new_install', initiator: 'unknown', agentSource: 'user_specified' },
    { channel: 'agent_recommendation', behavior: 'reinstall', initiator: 'unknown', agentSource: 'agent_proactive' },
    { channel: 'system_update', behavior: 'update', initiator: 'system' },
  ] as const satisfies readonly PluginInstallAttribution[];

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'performance'] });
  const install = { kind: 'install', installAttribution: dimensions[0] } as const;
  const changeSwitch = (enabled: boolean) => {
    setAnalyticsEnabled(enabled);
    applyPermissionChange(enabled);
  };
  const waitForReceipts = async (count: number, delay = 1_001) => {
    await vi.advanceTimersByTimeAsync(delay);
    await vi.waitFor(() => expect(receipts).toHaveLength(count));
  };
  const noTraffic = async (expected: number) => {
    await vi.advanceTimersByTimeAsync(70_000);
    expect(requests).toHaveLength(expected);
  };
  try {
    capturePluginInstallationReporter()!.report(identity, install);
    await noTraffic(0);
    acceptPrivacyConsent();
    acceptCurrentLegalTerms();
    termsTesting.resetSession();
    applyPermissionChange();

    await expect(local.search('fixture-term-with-no-results')).resolves.toMatchObject({ ok: true, items: [] });
    await expect(remote.search('fixture-remote-no-results')).resolves.toMatchObject({ ok: true, items: [] });
    await vi.advanceTimersByTimeAsync(31_000);
    expect(requests).toEqual(['/api/plugins/catalog', '/api/plugins/catalog']);
    expect((await read()).installs.value ?? '0').toBe('0');

    await withoutSettingsFileReads(async () => {
      const reporter = capturePluginInstallationReporter()!;
      for (const installAttribution of dimensions) reporter.report(identity, { kind: 'install', installAttribution });
      reporter.report(identity, { kind: 'install', installSource: 'market_list' });
      expect(requests).toHaveLength(2);
      await waitForReceipts(1);
    });
    expect(receipts[0]?.rejected).toEqual([]);
    expect(receipts[0]?.accepted).toHaveLength(6);
    expect(requests.slice(2)).toEqual(['/api/plugins/usage/capabilities', operations]);
    const growth = await read();
    expect(growth.installs).toEqual({ state: 'exact', value: '6' });
    expect(growth.installAttribution.agent.proactiveNewInstalls).toEqual({ state: 'exact', value: '1' });
    expect(growth.installAttribution.counts).toEqual(expect.arrayContaining(
      dimensions.map(installAttribution => ({ ...installAttribution, count: '1' })),
    ));

    changeSwitch(false);
    capturePluginInstallationReporter()!.report(identity, install);
    await noTraffic(4);
    capturePluginInstallationReporter()!.report(identity, install);
    changeSwitch(true);
    expect(receipts).toHaveLength(1);
    await waitForReceipts(2);
    expect((await read()).installs).toEqual({ state: 'exact', value: '7' });

    const requestCount = requests.length;
    capturePluginInstallationReporter()!.report(identity, install);
    changeSwitch(false);
    changeSwitch(true);
    await noTraffic(requestCount);

    holdSend = true;
    capturePluginInstallationReporter()!.report(identity, install);
    await vi.advanceTimersByTimeAsync(1_001);
    await vi.waitFor(() => expect(inFlight).toBeDefined());
    changeSwitch(false);
    expect(inFlight?.aborted).toBe(true);
    holdSend = false;
    changeSwitch(true);
    await noTraffic(requestCount);

    for (const change of [{ orgId: 'other-org' }, { realm: 'cn' }, { subject: 'other-user' }]) {
      const before = { orgId: profile.orgId, realm: profile.realm, subject: profile.subject };
      const captured = capturePluginInstallationReporter()!;
      captured.report(identity, install);
      Object.assign(profile, change);
      if ('subject' in change) commitActiveAppSession('cloud', profile.subject);
      for (const listener of profile.authListeners) listener();
      Object.assign(profile, before);
      if ('subject' in change) commitActiveAppSession('cloud', profile.subject);
      for (const listener of profile.authListeners) listener();
      captured.report(identity, install);
      await noTraffic(requestCount);
    }

    const settingPath = join(profile.dir, 'analytics-settings.json');
    const savedConsent = fs.readFileSync(settingPath, 'utf-8');
    fs.writeFileSync(settingPath, '{invalid');
    refreshAnalyticsSettingsFromDisk();
    applyPermissionChange();
    capturePluginInstallationReporter()!.report(identity, install);
    await withoutSettingsFileReads(() => noTraffic(requestCount));
    fs.writeFileSync(settingPath, savedConsent);
    acknowledgeConsent();
    applyPermissionChange();
    await noTraffic(requestCount);

    loseResponse = true;
    await withoutSettingsFileReads(async () => {
      capturePluginInstallationReporter()!.report(identity, { kind: 'install', installAttribution: dimensions[1] });
      await waitForReceipts(3);
      await waitForReceipts(4, 33_001);
    });
    expect(receipts[2]?.accepted).toHaveLength(1);
    expect(receipts[3]?.duplicate).toEqual(receipts[2]?.accepted);
    expect(bodies[3]).toEqual(bodies[2]);
    const finalGrowth = await read();
    expect(finalGrowth.installs).toEqual({ state: 'exact', value: '8' });
    expect(finalGrowth.installAttribution.agent.proactiveNewInstalls).toEqual({ state: 'exact', value: '2' });
  } finally {
    await flushPluginUsageLifecycle();
    vi.useRealTimers();
  }
}, 15_000);

it.runIf(Boolean(fixture?.legacyEndpoint || fixture?.legacy))('uses the original receipt with verified legacy consent and an old server', async () => {
  const legacy = fixture!.legacy ?? { ...fixture!, endpoint: fixture!.legacyEndpoint };
  const { endpoint: legacyEndpoint, clientToken, platformToken, subject, pluginId, releaseId } = legacy;
  if (!legacyEndpoint) throw new Error('Missing legacy loopback endpoint');
  expect(legacyEndpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  Object.assign(profile, { dir: fs.mkdtempSync(join(tmpdir(), 'cindy-install-legacy-')), endpoint: legacyEndpoint, subject, token: clientToken });
  commitActiveAppSession('cloud', subject);
  acceptPrivacyConsent();
  applyPermissionChange();
  const identity: PluginUsageIdentity = {
    pluginId, releaseId, ghostId: 'fixture', displayName: 'Fixture', version: '1.0.0', revision: 'fixture', stableKey: 'fixture',
    sourceKind: 'server', organizationId: null, sourceKey: null, serverRoot: legacyEndpoint, verifiedServerRoot: legacyEndpoint, reportingScope: 'public',
  };
  const receipts: PluginUsageOperationsAck[] = [];
  const requests: string[] = [];
  profile.net.mockReset().mockImplementation(async (url, init) => {
    const target = new URL(String(url));
    expect(target.origin).toBe(legacyEndpoint);
    requests.push(target.pathname);
    const response = await fetch(url, init);
    if (target.pathname === '/api/plugins/usage/operations') {
      expect(JSON.parse(String(init?.body)).events).toEqual([expect.objectContaining({ installSource: 'remote_management' })]);
      expect(JSON.parse(String(init?.body)).events[0]).not.toHaveProperty('installAttribution');
      receipts.push(await response.clone().json());
    }
    return response;
  });

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'performance'] });
  try {
    await withoutSettingsFileReads(async () => {
      capturePluginInstallationReporter()!.report(identity, { kind: 'install', installAttribution: {
        channel: 'unknown', behavior: 'new_install', initiator: 'mobile',
      } }, 'remote_management');
      expect(requests).toEqual([]);
      await vi.advanceTimersByTimeAsync(1_001);
      await vi.waitFor(() => expect(receipts).toHaveLength(1));
    });
    expect(requests).toEqual(['/api/plugins/usage/capabilities', '/api/plugins/usage/operations']);
    expect(receipts[0]?.accepted).toHaveLength(1);
    const response = await fetch(`${legacyEndpoint}/admin-platform/plugins/${pluginId}/operations-statistics`, {
      headers: { Authorization: `Bearer ${platformToken}` },
    });
    expect(response.status).toBe(200);
    expect((await response.json()).windows[0].growth.installs).toEqual({ state: 'exact', value: '1' });
  } finally {
    await flushPluginUsageLifecycle();
    vi.useRealTimers();
  }
}, 15_000);

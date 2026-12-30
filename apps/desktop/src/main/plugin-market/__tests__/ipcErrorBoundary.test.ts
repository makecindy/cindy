import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { createIpcError, isIpcError } from '../../../shared/ipc-errors.js';
import { pluginMarketIpcError } from '../ipcError.js';

describe('Plugin Market IPC error boundary', () => {
  const registerSource = readFileSync(
    resolve(process.cwd(), 'src/main/plugin-market/registerIpc.ts'),
    'utf8',
  ).replace(/\r\n/g, '\n');
  const serviceSource = readFileSync(
    resolve(process.cwd(), 'src/main/plugin-market/service.ts'),
    'utf8',
  ).replace(/\r\n/g, '\n');
  const lifecycleSource = readFileSync(new URL('../marketLifecycleCore.ts', import.meta.url), 'utf8');
  const bootstrapSource = readFileSync(
    resolve(process.cwd(), 'src/main/bootstrap-electron.ts'),
    'utf8',
  ).replace(/\r\n/g, '\n');
  const authManagerSource = readFileSync(
    resolve(process.cwd(), 'src/main/authManager.ts'),
    'utf8',
  ).replace(/\r\n/g, '\n');
  const ghostPluginPageSource = readFileSync(
    resolve(process.cwd(), 'src/renderer/features/plugin/GhostPluginPage.tsx'),
    'utf8',
  ).replace(/\r\n/g, '\n');

  it('preserves structured errors and normalizes unexpected failures through the shared boundary', () => {
    const passthrough = pluginMarketIpcError(Object.assign(new Error('secret upstream detail'), {
      code: 'PLUGIN_ORGANIZATION_CONTEXT_UNAVAILABLE', statusCode: 403,
    }));
    expect(isIpcError(passthrough)).toBe(true);
    expect(passthrough).toMatchObject({
      code: 'PLUGIN_ORGANIZATION_CONTEXT_UNAVAILABLE',
      message: '[PLUGIN_ORGANIZATION_CONTEXT_UNAVAILABLE] Plugin market operation failed',
    });

    const typed = createIpcError('PRECONDITION_FAILED', 'Plugin market is busy');
    expect(pluginMarketIpcError(typed)).toBe(typed);

    expect(pluginMarketIpcError(Object.assign(new Error('secret'), { code: 'PLUGIN_MARKET_ENDPOINT_UNSUPPORTED', statusCode: 404 }))).toBeNull();
    expect(pluginMarketIpcError(new Error('secret'))).toBeNull();

    expect(registerSource.match(/return invokePluginMarket\(/g)?.length).toBe(27);
    const invokeStart = registerSource.indexOf('async function invokePluginMarket');
    const invokeEnd = registerSource.indexOf('\n}\n\n/** 注册 renderer', invokeStart);
    expect(registerSource.slice(invokeStart, invokeEnd)).toContain('pluginMarketIpcError(error)');

  });

  it('refuses the local review handlers only when attached to a Host', () => {
    expect(bootstrapSource).toContain('registerPluginMarketIpc({ hostAttached: hostClientMode });');
    for (const channel of [
      'plugin-market:author-installations',
      'plugin-market:review-target',
      'plugin-market:reviews',
      'plugin-market:reviews:v2',
      'plugin-market:reviews:v3',
      'plugin-market:reviews:v4',
      'plugin-market:feedback',
      'plugin-market:feedback-write',
      'plugin-market:my-review',
    ]) {
      const start = registerSource.indexOf(`ipcMain.handle('${channel}'`);
      expect(start, channel).toBeGreaterThan(-1);
      const end = registerSource.indexOf('\n  });', start);
      const body = registerSource.slice(start, end);
      const trusted = body.indexOf('assertTrustedAppRendererEvent(event);');
      const guard = body.indexOf(`if (hostAttached) return unsupportedOnAttachedHost('${channel}')`);
      expect(trusted, channel).toBeGreaterThanOrEqual(0);
      expect(guard, channel).toBeGreaterThan(trusted);
      expect(body.match(/service\(\)/g)?.length ?? 0, channel).toBe(1);
    }
  });

  it('validates local icon keys with the same reserved-prefix contract as the service', () => {
    const start = registerSource.indexOf("ipcMain.handle('plugin-market:local-icons'");
    const end = registerSource.indexOf("ipcMain.handle(\n    'plugin-market:install'", start);
    const body = registerSource.slice(start, end);

    expect(body).toContain('isPluginMarketCustomIconKey(expectedIconKey)');
    expect(registerSource).toContain('isPluginMarketCustomIconKey,');
    expect(registerSource).toContain("from '../../shared/pluginMarket.js';");
    expect(body).toContain('localIconRequestGate.tryRun');
    expect(body).toContain(
      "throwIpcError('PRECONDITION_FAILED', 'Too many local Plugin icon requests');",
    );
  });

  it('forwards the validated selected-manifest facts without a compatibility override', () => {
    const start = registerSource.indexOf("ipcMain.handle(\n    'plugin-market:install'");
    const end = registerSource.indexOf("ipcMain.handle('plugin-market:uninstall'", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const body = registerSource.slice(start, end);

    expect(body).not.toContain('allowHostIncompatible');
    const trusted = body.indexOf('assertTrustedAppRendererEvent(event);');
    const validate = body.indexOf('const selection = marketInstallSelection(options);');
    const install = body.indexOf('await service().install(');
    expect(trusted).toBeGreaterThanOrEqual(0);
    expect(validate).toBeGreaterThan(trusted);
    expect(install).toBeGreaterThan(validate);
    expect(body.slice(install)).toMatch(/service\(\)\.install\(\s*requireString\(pluginId, 'pluginId'\),\s*selection,/);

    const parserStart = lifecycleSource.indexOf('export function marketInstallSelection(');
    const parserEnd = lifecycleSource.indexOf('\n}', parserStart);
    expect(parserStart).toBeGreaterThanOrEqual(0);
    expect(parserEnd).toBeGreaterThan(parserStart);
    const parser = lifecycleSource.slice(parserStart, parserEnd);
    expect(parser).not.toContain('allowHostIncompatible');
    expect(parser).toContain('requireObject(obj.expectedManifest)');
    expect(parser).toContain('...(expectedManifest !== undefined ? { expectedManifest } : {})');
    expect(parser).toContain('...(isPluginMarketInstallEntry(obj?.installSource) ? { installSource: obj.installSource } : {})');
  });

  it('guards removal notice consumption and signals trusted app windows only', () => {
    const consumeStart = registerSource.indexOf(
      "ipcMain.handle('plugin-market:consume-removal-notice'",
    );
    const consumeEnd = registerSource.indexOf("ipcMain.handle('plugin-market:detail'", consumeStart);
    const consumeBody = registerSource.slice(consumeStart, consumeEnd);
    expect(consumeBody).toContain('assertTrustedAppRendererEvent(event);');
    expect(consumeBody).toContain('service().consumeRemovalNotice()');

    const signalStart = registerSource.indexOf('function signalRemovalNoticeAvailable()');
    const signalEnd = registerSource.indexOf('\n}\n', signalStart);
    const signalBody = registerSource.slice(signalStart, signalEnd);
    expect(signalBody).toContain('sendToTrustedAppWindows(REMOVAL_NOTICE_AVAILABLE_CHANNEL');
    expect(signalBody).not.toContain('getAllWindows');
  });

  it('refuses renderer-supplied local paths and only grants them via the picker', () => {
    const add = registerSource.indexOf("ipcMain.handle('plugin-market:add-source'");
    const pick = registerSource.indexOf("ipcMain.handle('plugin-market:pick-local-source'");
    expect(add).toBeGreaterThanOrEqual(0);
    expect(pick).toBeGreaterThan(add);
    const addBody = registerSource.slice(add, pick);
    const validate = addBody.indexOf('const source = marketSourceSelection(payload);');
    expect(validate).toBeGreaterThanOrEqual(0);
    expect(addBody.indexOf('service().addSource(source)')).toBeGreaterThan(validate);
    const parserStart = lifecycleSource.indexOf('export function marketSourceSelection(');
    const parserEnd = lifecycleSource.indexOf('\n}', parserStart);
    expect(parserStart).toBeGreaterThanOrEqual(0);
    expect(parserEnd).toBeGreaterThan(parserStart);
    expect(lifecycleSource.slice(parserStart, parserEnd)).toMatch(
      /if \(parsed\.ok && parsed\.source\.type === 'local'\) \{\s*throwIpcError\('INVALID_PARAMS', 'Local folders must be added via the directory picker'\);/,
    );
    expect(registerSource.slice(pick, registerSource.indexOf('\n  });', pick)))
      .toContain('service().addLocalSourceFromPicker(hint)');
    expect(serviceSource).toContain('addLocalSourceFromPicker');
    expect(serviceSource).toContain("properties: ['openDirectory']");
  });

  it('does not throw user-visible plain errors from the market service', () => {
    expect(serviceSource).not.toContain('throw new Error(');
    expect(serviceSource).toContain("throwIpcError('PRECONDITION_FAILED'");
    expect(serviceSource).toContain("throwIpcError('PERMISSION_DENIED'");
  });

  it('runs plugin reconciliation on cold start, foreground, resume and stable owner changes', () => {
    const syncStart = registerSource.indexOf(
      'export async function syncDefaultMarketPlugins(',
    );
    const syncEnd = registerSource.indexOf('\n}\n\n/**\n * Preserve stable IPC errors', syncStart);
    const syncBody = registerSource.slice(syncStart, syncEnd);
    expect(syncBody).toContain('const snapshot = await snapshotAndSignalRemovalNotice({');
    expect(syncBody).toContain('void service().refreshCustomGitSourcesForBackground({');
    expect(syncBody.indexOf('await snapshotAndSignalRemovalNotice({')).toBeLessThan(
      syncBody.indexOf('void service().refreshCustomGitSourcesForBackground({'),
    );
    expect(syncBody).toContain('onDefaultReconciliationOutcome: (outcome) => {');
    expect(syncBody).toContain("reconciliationOutcome ?? 'completed'");
    expect(syncBody).toContain('defaultMarketPluginSyncOutcome(');
    expect(syncBody).toContain("log.warn('default plugin startup sync incomplete'");
    expect(syncBody).toContain("return 'failed';");

    const outcomeStart = registerSource.indexOf(
      'export function defaultMarketPluginSyncOutcome(',
    );
    const outcomeEnd = registerSource.indexOf('\n}\n\nexport async function syncDefaultMarketPlugins', outcomeStart);
    const outcomeBody = registerSource.slice(outcomeStart, outcomeEnd);
    expect(outcomeBody).toContain("snapshot.unavailableReason === 'not-configured'");
    expect(outcomeBody).toContain("snapshot.unavailableReason === 'session-switching'");
    expect(outcomeBody).toContain("snapshot.unavailableReason === 'authentication-required'");
    expect(outcomeBody).toContain("return 'deferred';");
    expect(outcomeBody).toContain("return 'failed';");

    const snapshotStart = registerSource.indexOf(
      'async function snapshotAndSignalRemovalNotice(options?: PluginMarketSnapshotOptions)',
    );
    const snapshotEnd = registerSource.indexOf('\n}\n\n/**', snapshotStart);
    const snapshotBody = registerSource.slice(snapshotStart, snapshotEnd);
    expect(snapshotBody).toContain('finally {');
    expect(snapshotBody).toContain('signalRemovalNoticeAvailable();');

    expect(serviceSource).toContain("onDefaultReconciliationOutcome?: (outcome: 'completed' | 'failed') => void;");
    expect(serviceSource).toContain("const outcome = completed ? 'completed' : 'failed';");
    expect(serviceSource).toContain('options.onDefaultReconciliationOutcome?.(outcome);');
    expect(serviceSource).toContain(
      'await this.applyDefaultInstalls(plugins, currentOrganization, owner, ledger, refresh, upgradeTrigger)',
    );
    expect(serviceSource).toContain(
      'await this.applyAutomaticUpgrades(plugins, customDiscovery.entries, owner, ledger, refresh, upgradeTrigger)',
    );
    expect(serviceSource).toContain('if (error instanceof SilentUpgradeBusyError) {');

    expect(registerSource).toContain('discoveryOnly: true');
    expect(registerSource).toContain('plugin-market:update-consent-holds-changed');
    expect(registerSource).toContain('onConsentHoldsChanged:');
    expect(ghostPluginPageSource).toContain('const installedGhostMarketKey = useMemo(');
    expect(ghostPluginPageSource).toContain('void refreshMarket(true).catch(() => undefined);');
    expect(ghostPluginPageSource).toContain('onUpdateConsentHoldsChanged');

    const ownerTaskStart = bootstrapSource.indexOf(
      'authManager.setStableOwnerPostCommitTask(async ({ reason, scopeKey, dataOwnerId }) => {',
    );
    const ownerTaskEnd = bootstrapSource.indexOf('\n});', ownerTaskStart);
    const ownerTaskBody = bootstrapSource.slice(ownerTaskStart, ownerTaskEnd);
    expect(ownerTaskStart).toBeGreaterThan(-1);
    expect(ownerTaskBody).toContain(
      'await runStableOwnerPostCommitTask(reason, { scopeKey, dataOwnerId })',
    );
    expect(ownerTaskBody).toContain("if (builtinOutcome === 'deferred') return builtinOutcome;");
    expect(ownerTaskBody).toContain(
      "if (dataOwnerId === null) return needsRetry ? 'failed' : 'completed';",
    );
    expect(ownerTaskBody.indexOf('dataOwnerId === null')).toBeLessThan(
      ownerTaskBody.indexOf("syncDefaultMarketPlugins('owner-ready'"),
    );
    expect(ownerTaskBody).not.toContain("builtinOutcome === 'failed') return builtinOutcome");
    expect(ownerTaskBody).toContain("outcome === 'retry-pending' ? 'failed' : outcome");
    expect(ownerTaskBody).toContain("builtinOutcome === 'failed'");
    expect(ownerTaskBody).toContain('const marketOutcome = await marketPostCommitStep.run(');
    expect(ownerTaskBody).toContain("return syncDefaultMarketPlugins('owner-ready'");
    expect(ownerTaskBody).toContain("marketOutcome === 'failed'");
    expect(ownerTaskBody).toContain("marketOutcome === 'deferred'");
    expect(ownerTaskBody).toContain('await reconcileGhostOauthAccountsForActiveOwner()');
    expect(ownerTaskBody).toContain(
      "return needsRetry ? 'failed' : deferred ? 'deferred' : 'completed';",
    );
    expect(bootstrapSource).toContain(
      "authManager.requestStableOwnerPostCommit('auth-initialize');",
    );
    expect(authManagerSource).toContain("requestStableOwnerPostCommit('owner-commit');");
    expect(authManagerSource).not.toContain("await ensureStableOwnerPostCommit('owner-commit');");
    expect(bootstrapSource).not.toContain('disposePluginMarketAuthListener');
    expect(bootstrapSource).not.toContain('syncDefaultPluginsForActiveOwner');

    const ownerSyncStart = bootstrapSource.indexOf(
      'function syncPluginMarketForActiveOwner(',
    );
    const ownerSyncEnd = bootstrapSource.indexOf('\n}\n\nfunction parseOptionalDeviceLinkDeviceId', ownerSyncStart);
    const ownerSyncBody = bootstrapSource.slice(ownerSyncStart, ownerSyncEnd);
    expect(ownerSyncBody).toContain(
      'if (!session.dataOwnerId || isAppSessionBoundaryPending()) return;',
    );
    expect(ownerSyncBody).toContain('if (scope === pluginMarketSyncInFlightScope) return;');
    expect(ownerSyncBody).toContain('void marketPostCommitStep.run(scope,');
    expect(ownerSyncBody).toContain('pluginMarketSyncInFlightScope = null;');
    expect(bootstrapSource).toContain('pluginMarketSyncScheduler.startPeriodic();');
    expect(bootstrapSource).toContain("syncPluginMarketForActiveOwner(30_000, 'resume');");
  });
});

describe('缓存删除收口(结构门禁)', () => {
  const sourcesDir = resolve(
    __dirname,
    '..',
    'sources',
  );
  const countRawDeletions = (file: string): number =>
    [
      ...readFileSync(resolve(sourcesDir, file), 'utf8')
        .matchAll(/fs\s*\.\s*(?:promises\s*\.\s*)?rm(?:Sync|dir)?\s*\(/g),
    ].length;

  it.each(['index.ts', 'store.ts', 'discover.ts', 'parse.ts', 'preflight.ts'])(
    'sources/%s never deletes filesystem paths directly',
    (file) => {
      expect(countRawDeletions(file)).toBe(0);
    },
  );

  it('git.ts only deletes its own private clone staging, nothing else', () => {
    const git = readFileSync(resolve(sourcesDir, 'git.ts'), 'utf8');
    const deletions = [...git.matchAll(/\.\s*rm(?:Sync|dir)?\s*\(\s*([A-Za-z]+)/g)].map((m) => m[1]);
    expect(deletions).toEqual(['stagingPath']);
  });
});

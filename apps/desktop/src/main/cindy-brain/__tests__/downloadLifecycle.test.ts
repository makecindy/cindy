import { it, expect, onTestFinished } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { createGhostUninstallDataCleanup } from '../ghostUninstallDataCore.js';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';

const source = fs.readFileSync(path.join(__dirname, '..', 'index.ts'), 'utf8');

it('uninstall waits for actual Node exit before removing plugin files and cache', () => {
  const start = source.indexOf('async function uninstallGhostAndCleanupLocked(');
  const body = source.slice(start, source.indexOf('\n}', start));
  const wait = body.indexOf('await getGhostNodeRuntimeBroker().stopAndWait(storagePart)');
  expect(wait).toBeGreaterThan(0);
  expect(body.indexOf('runtime.stop(storagePart)')).toBeGreaterThan(0);
  expect(body.indexOf('runtime.stop(storagePart)')).toBeLessThan(wait);
  expect(body.indexOf('await mutation.uninstall(')).toBeGreaterThan(wait);
  expect(body.indexOf('cleanupPrivateState: true')).toBeGreaterThan(wait);
});

it('Node receipt handoff rechecks the original logic page identity after acquiring files', () => {
  const start = source.indexOf('const executionPipe = createGhostExecutionPipe(');
  expect(start).toBeGreaterThan(0);
  const assembly = source.slice(start, source.indexOf('\n});', start));
  expect(assembly).toContain('pluginDownloads.withNodeDownloads(');
  expect(assembly).toContain('node: (id, payload, current)');
  expect(assembly).toContain('current)');
  const handlerStart = source.indexOf("ipcMain.handle('ghost-pipe:send'");
  const body = source.slice(handlerStart, source.indexOf('if (coreResult !== undefined)', handlerStart));
  expect(body).toContain('executionPipe(id, payload,');
  expect(body).toContain(
    '!event.sender.isDestroyed() && ghostIdForLogicWebContents(event.sender.id) === id',
  );
});

it('quit awaits download drain and Node exit before removing captured anonymous roots', async () => {
  const start = source.indexOf("onQuit('plugin-downloads'");
  const end = source.indexOf("'async');", start) + "'async');".length;
  const js = ts.transpile(source.slice(start, end), { target: ts.ScriptTarget.ES2022 });
  const events: string[] = [];
  let quit!: () => Promise<void>;
  let finish!: () => void;
  const exited = new Promise<void>((resolve) => {
    finish = resolve;
  });
  new Function(
    'onQuit',
    'pluginDownloads',
    'anonymousDownloadRoots',
    'getGhostNodeRuntimeBroker',
    'stopPluginAppInstance',
    js,
  )(
    (_name: string, fn: () => Promise<void>, phase: string) => {
      expect(phase).toBe('async');
      quit = fn;
    },
    {
      stopAndWait: async () => {
        events.push('drained');
      },
      removePlugin: async (...args: string[]) => {
        expect(args).toEqual(['p', '/captured-anonymous/p', 'old-scope']);
        events.push('removed');
      },
    },
    new Map([['p', { root: '/captured-anonymous/p', scope: 'old-scope' }]]),
    () => ({
      stopAndWait: async () => {
        events.push('stopping');
        await exited;
      },
    }),
    async () => { events.push('mcp-stopped'); },
  );
  const work = quit();
  for (let i = 0; i < 8; i++) await Promise.resolve();
  expect(events).toEqual(['drained', 'mcp-stopped', 'stopping']);
  finish();
  await work;
  expect(events).toEqual(['drained', 'mcp-stopped', 'stopping', 'removed']);
});

const createUninstall = createGhostProductionCallbacks<{
  uninstallGhostAndCleanupLocked(id: string, options: { skipMarketLedger: boolean }): Promise<void>;
}>({ functions: ['uninstallGhostAndCleanupLocked'] });
// MCP can write fs data directly. Uninstall must wait for exit before removing
// either the package or root:data. Existing Node-only ordering missed this owner.
// Chat file handoff copies are plugin-private too and go with the same uninstall.
it.each([false, true])('uninstall cannot delete private data before MCP exits (failed=%s)', async (failed) => {
  let finish!: () => void;
  const exit = new Promise<void>(resolve => { finish = resolve; });
  const events: string[] = [];
  const noop = () => {};
  const clear = { clearGhost: noop, dropGhost: noop };
  const privateDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-uninstall-private-'));
  onTestFinished(() => fs.promises.rm(privateDir, { recursive: true, force: true }));
  const cleanup = createGhostUninstallDataCleanup({
    withCredentialMutation: async (_id, remove) => remove(), removeSecrets: noop, stores: () => [],
    removeDownloads: async () => { events.push('downloads-removed'); },
    privateFiles: () => privateDir,
    removeHandoff: async () => { events.push('handoff-removed'); },
    removeEngineAccounts: async () => { events.push('engine-accounts-removed'); },
  });
  const ghost = { manifest: { id: 'fixture', name: 'Fixture' }, dir: '/plugins/fixture' };
  const manager = { list: () => [], runExclusiveMutation: async (run: (m: unknown) => Promise<void>) =>
    run({ uninstall: async (_id: string, options: { cleanupPrivateState?: boolean }) => {
      expect(options.cleanupPrivateState).toBe(true);
      await cleanup('fixture', noop);
      events.push('package-removed');
      return { ok: true };
    } }) };
  const { uninstallGhostAndCleanupLocked } = createUninstall({
    beginGhostMutation: () => noop, requireGhostAvailableForActiveSession: noop,
    withActiveOwnerGhostOauthMutationLock: async (_id: string, task: () => unknown) => task(),
    findGhostForInstanceId: () => ghost, getBotAuthorizationService: () => null,
    getGhostManager: () => manager, getGhostRuntime: () => ({ stop: noop }),
    pluginDeviceSync: { beginMutation: () => noop },
    stopPluginAppInstance: async () => { await exit; if (failed) throw new Error('stop failed'); events.push('ui-revoked'); },
    getGhostNodeRuntimeBroker: () => ({ stopAndWait: async () => {} }),
    getGhostAgentSlot: () => clear, harnessSlotSingleton: null,
    getGhostErrandSlot: () => clear, getGhostSubscriptionGateway: () => clear,
    ownerScopedUserDataPath: (...parts: string[]) => '/owner/' + parts.join('/'), activeOwnerScopeKey: () => 'owner',
    pluginTaskUninstaller: async (_id: string, run: () => Promise<void>) => run(), currentPluginUsageService: () => null,
    log: { warn: noop, info: noop },
    getGhostLibrarySlot: () => { throw new Error('no library'); },
    ledger: { removeRefs: async () => 0 }, forgetGhostRecentUsage: () => null,
    forgetGhostRecommendations: noop, extinguishGhostUnread: noop, badgeSlotSingleton: null,
    broadcastGhostsChanged: noop,
  });
  const work = uninstallGhostAndCleanupLocked('fixture', { skipMarketLedger: true });
  const result = failed ? expect(work).rejects.toThrow('stop failed') : expect(work).resolves.toBeUndefined();
  await Promise.resolve(); expect(events).toEqual([]);
  expect(fs.existsSync(privateDir)).toBe(true);
  finish(); await result;
  expect(fs.existsSync(privateDir)).toBe(failed);
  expect(events).toEqual(failed ? [] : ['ui-revoked', 'downloads-removed', 'handoff-removed', 'engine-accounts-removed', 'package-removed']);
});

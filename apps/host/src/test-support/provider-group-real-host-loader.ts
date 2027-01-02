import * as nodeModule from 'node:module';
import { isMainThread } from 'node:worker_threads';
import { useSynchronousHooks } from '../loaders/hook-mode.mjs';

if (isMainThread) {
  if (useSynchronousHooks) nodeModule.registerHooks({ resolve, load });
  else nodeModule.register(import.meta.url);
}

const groupModule = new URL('../assembly/provider-group/provider-group-cutover.ts', import.meta.url).href;
const sessionModule = new URL('../../../desktop/src/main/appSessionState.ts', import.meta.url).href;
const catalogModule = new URL('../../../desktop/src/main/maker-host/active-catalog.ts', import.meta.url).href;
const engineModule = new URL('../agent/harness-binary.ts', import.meta.url).href;
const linkModule = new URL('../device-link.ts', import.meta.url).href;
const configModule = new URL('../../../desktop/src/main/maker-host/runtimeConfigsCore.ts', import.meta.url).href;
const shareModule = new URL('../assembly/provider-group-share-read.ts', import.meta.url).href;
const computerModule = new URL('./stand-in-computer.ts', import.meta.url).href;
const signedInModules = new Set(['../credentials/store.mjs', '../auth-fetch.mjs'].map(file => new URL(file, import.meta.url).href));
const signedInAccount = new URL('./signed-in-account.ts', import.meta.url).href;
const groupWrapper = 'cindy:observed-provider-group';
const engineWrapper = 'cindy:stand-in-engine';
const linkWrapper = 'cindy:stand-in-link';
const shareWrapper = 'cindy:nothing-shared';
const configWrapper = 'cindy:stand-in-search';
const wrappers = new Map([[groupModule, groupWrapper], [engineModule, engineWrapper], [linkModule, linkWrapper], [shareModule, shareWrapper], [configModule, configWrapper]]
  .map(([module, wrapper]) => [module.replace(/\.ts$/, ''), wrapper]));

export function resolve(
  specifier: string,
  context: nodeModule.ResolveHookContext,
  next: Parameters<nodeModule.ResolveHookSync>[2],
): ReturnType<nodeModule.ResolveHookSync> {
  const wanted = context.parentURL && specifier.startsWith('.') ? new URL(specifier, context.parentURL).href.replace(/\.(?:js|mjs|ts)$/, '') : null;
  if (process.env.CINDY_TEST_SIGNED_IN_OWNER && wanted !== null && signedInModules.has(wanted + '.mjs')) return { url: signedInAccount, shortCircuit: true };
  const wrapper = wanted === null ? undefined : wrappers.get(wanted);
  return wrapper ? { url: wrapper, shortCircuit: true } : next(specifier, context);
}

export function load(
  url: string,
  context: nodeModule.LoadHookContext,
  next: Parameters<nodeModule.LoadHookSync>[2],
): ReturnType<nodeModule.LoadHookSync> {
  if (url === engineWrapper) return { format: 'module', shortCircuit: true, source: `
    import * as real from ${JSON.stringify(engineModule + '?original')};
    import { setAnthropicDiscoveredModels } from ${JSON.stringify(catalogModule)};
    export * from ${JSON.stringify(engineModule + '?original')};
    export function createHostHarnessBinaries(ports) {
      const claude = process.env.CINDY_TEST_CLAUDE_BINARY;
      const binaries = real.createHostHarnessBinaries(ports);
      if (!claude) return binaries;
      const ready = { 'claude-code': true, codex: false, pi: false };
      return {
        ...binaries, status: () => ready, readStatus: async () => ready, selectedPath: () => null,
        launchPath: kind => kind === 'claude-code' ? claude : binaries.launchPath(kind),
        async resolve() {
          setAnthropicDiscoveredModels([{ id: process.env.CINDY_TEST_CLAUDE_MODEL, name: 'Stand-in', contextWindow: 200_000, supportsFastMode: false, efforts: [], defaultEffort: null }]);
          return { 'claude-code': true, codex: false, pi: null };
        },
      };
    }
  ` };
  if (url === configWrapper) return { format: 'module', shortCircuit: true, source: `
    import * as real from ${JSON.stringify(configModule + '?original')};
    export * from ${JSON.stringify(configModule + '?original')};
    export const createAgentRuntimeConfigs = ports => real.createAgentRuntimeConfigs(process.env.CINDY_TEST_SEARCH_DIR
      ? { ...ports, ripgrepCandidates: () => [process.env.CINDY_TEST_SEARCH_DIR] } : ports);
  ` };
  if (url === linkWrapper) return { format: 'module', shortCircuit: true, source: `
    import * as real from ${JSON.stringify(linkModule + '?original')};
    import { withStandInComputer } from ${JSON.stringify(computerModule)};
    export * from ${JSON.stringify(linkModule + '?original')};
    export function createHostDeviceLink(ports) {
      const link = real.createHostDeviceLink(ports);
      const log = process.env.CINDY_TEST_COMPUTER_LOG;
      if (log) {
        process.on('message', async message => {
          if (message?.type !== 'cindy-test-fast-policy') return;
          const reply = await ports.remoteAgentBuiltinHosting.fastPolicy('desk', message.command).catch(error => ({ error: error.message }));
          process.send({ type: 'cindy-test-fast-policy', reply });
        });
        process.channel.unref();
      }
      return log ? withStandInComputer(link, { log, model: process.env.CINDY_TEST_CLAUDE_MODEL, runsRoot: ports.profileDir }) : link;
    }
  ` };
  if (url === shareWrapper) return { format: 'module', shortCircuit: true, source: `
    import * as real from ${JSON.stringify(shareModule + '?original')};
    export function createHostGroupShareRead(sources) {
      const read = real.createHostGroupShareRead(sources);
      if (!process.env.CINDY_TEST_COMPUTER_LOG) return read;
      const received = { list: () => [], accessEpoch: () => 0, state: () => 'confirmed', removed: () => false, requests: () => ({ refresh: async () => {} }) };
      const directory = { captureShareGuestAccess() { throw new Error('nothing is shared'); }, async readCatalog() { throw new Error('nothing is shared'); } };
      return { ...read, directory: () => directory, ports: { ...read.ports, receivedShares: () => received, shareDirectory: () => directory } };
    }
  ` };
  if (url !== groupWrapper) return next(url, context);
  return { format: 'module', shortCircuit: true, source: `
    import fs from 'node:fs';
    import * as real from ${JSON.stringify(groupModule + '?original')};
    import { getActiveAppSession } from ${JSON.stringify(sessionModule)};
    const note = step => fs.appendFileSync(process.env.CINDY_TEST_GROUP_STEPS, JSON.stringify({ step, mode: getActiveAppSession().mode }) + '\\n');
    export function createHostProviderGroupCutover(recoverySources) {
      const cutover = real.createHostProviderGroupCutover(recoverySources);
      if (!process.env.CINDY_TEST_GROUP_STEPS) return cutover;
      const report = message => {
        if (message?.type !== 'cindy-test-group-ready') return;
        process.off('message', report);
        note(cutover.owner()?.providerGroupCommand() ? 'group ready' : 'group missing');
      };
      process.on('message', report);
      return {
        ...cutover,
        async retire() { await cutover.retire(); note('group retired'); },
        async close() { await cutover.close(); note('group closed'); },
      };
    }
  ` };
}

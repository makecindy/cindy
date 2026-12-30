import * as nodeModule from 'node:module';
import { isMainThread } from 'node:worker_threads';
import { useSynchronousHooks } from '../loaders/hook-mode.mjs';

if (isMainThread) {
  if (useSynchronousHooks) nodeModule.registerHooks({ resolve, load });
  else nodeModule.register(import.meta.url);
}

const groupModule = new URL('../assembly/provider-group/provider-group-cutover.ts', import.meta.url).href;
const sessionModule = new URL('../../../desktop/src/main/appSessionState.ts', import.meta.url).href;
const bindingsModule = new URL('../ipc-bindings/provider-group.ts', import.meta.url).href;
const gateModule = new URL('./providerGroupExecutionGate.ts', import.meta.url).href;
const target = groupModule.replace(/\.ts$/, '');
const wrapper = 'cindy:switched-on-provider-group';

export function resolve(
  specifier: string,
  context: nodeModule.ResolveHookContext,
  next: Parameters<nodeModule.ResolveHookSync>[2],
): ReturnType<nodeModule.ResolveHookSync> {
  const wanted = context.parentURL && specifier.startsWith('.') ? new URL(specifier, context.parentURL).href.replace(/\.(?:js|mjs|ts)$/, '') : null;
  return wanted === target ? { url: wrapper, shortCircuit: true } : next(specifier, context);
}

export function load(
  url: string,
  context: nodeModule.LoadHookContext,
  next: Parameters<nodeModule.LoadHookSync>[2],
): ReturnType<nodeModule.LoadHookSync> {
  if (url !== wrapper) return next(url, context);
  return { format: 'module', shortCircuit: true, source: `
    import fs from 'node:fs';
    import * as real from ${JSON.stringify(groupModule + '?switched-on-original')};
    import { getActiveAppSession } from ${JSON.stringify(sessionModule)};
    import { PROVIDER_GROUP_COMMAND_IPC } from ${JSON.stringify(bindingsModule)};
    import { OPEN_EXECUTION_GATE } from ${JSON.stringify(gateModule)};
    const note = step => fs.appendFileSync(process.env.CINDY_TEST_GROUP_STEPS, JSON.stringify({ step, mode: getActiveAppSession().mode }) + '\\n');
    export function createHostProviderGroupCutover() {
      const cutover = real.createHostProviderGroupCutover({ entries: [PROVIDER_GROUP_COMMAND_IPC], executionGate: OPEN_EXECUTION_GATE });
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

import * as nodeModule from 'node:module';
import { isMainThread } from 'node:worker_threads';
import { useSynchronousHooks } from '../loaders/hook-mode.mjs';

if (isMainThread) {
  if (useSynchronousHooks) nodeModule.registerHooks({ resolve, load });
  else nodeModule.register(import.meta.url);
}

const probe = new URL('./real-host-im-outbound-probe.ts', import.meta.url).href;
const wrapped = [
  {
    target: new URL('../plugins/gateway.ts', import.meta.url).href,
    url: 'cindy:real-host-im-outbound-gateway',
    source: (target: string) => `
      export * from ${JSON.stringify(target)};
      import { createHostPluginGateway as create } from ${JSON.stringify(target)};
      import { recordProviders } from ${JSON.stringify(probe)};
      export function createHostPluginGateway(options) {
        const gateway = create(options);
        const prepare = gateway.prepareMcpProviders.bind(gateway);
        gateway.prepareMcpProviders = async providers => {
          const prepared = await prepare(providers);
          recordProviders(prepared);
          return prepared;
        };
        return gateway;
      }
    `,
  },
  {
    target: new URL('../agent/runtime.ts', import.meta.url).href,
    url: 'cindy:real-host-im-outbound-runtime',
    source: (target: string) => `
      export * from ${JSON.stringify(target)};
      import { createHostAgentGraph as create } from ${JSON.stringify(target)};
      import { recordAgentGraph } from ${JSON.stringify(probe)};
      export function createHostAgentGraph(options) {
        const graph = create(options);
        recordAgentGraph(graph);
        return graph;
      }
    `,
  },
];
const stem = (url: string): string => url.replace(/\.(?:js|mjs|ts)$/, '');

export function resolve(
  specifier: string,
  context: nodeModule.ResolveHookContext,
  next: Parameters<nodeModule.ResolveHookSync>[2],
): ReturnType<nodeModule.ResolveHookSync> {
  if (context.parentURL?.startsWith('file:') && specifier.startsWith('.')) {
    const requested = stem(new URL(specifier, context.parentURL).href);
    const match = wrapped.find(entry => stem(entry.target) === requested);
    if (match) return { url: match.url, shortCircuit: true };
  }
  return next(specifier, context);
}

export function load(
  url: string,
  context: nodeModule.LoadHookContext,
  next: Parameters<nodeModule.LoadHookSync>[2],
): ReturnType<nodeModule.LoadHookSync> {
  const match = wrapped.find(entry => entry.url === url);
  return match ? { format: 'module', shortCircuit: true, source: match.source(match.target) } : next(url, context);
}

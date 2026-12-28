import * as nodeModule from 'node:module';
import { isMainThread } from 'node:worker_threads';
import { useSynchronousHooks } from '../loaders/hook-mode.mjs';

if (isMainThread) {
  if (useSynchronousHooks) nodeModule.registerHooks({ resolve, load });
  else nodeModule.register(import.meta.url);
}

const gatewayModule = new URL('../plugins/gateway.ts', import.meta.url).href;
const runtimeModule = new URL('../agent/runtime.ts', import.meta.url).href;
const probeRunnerModule = new URL('./real-host-im-mcp-probe-runner.ts', import.meta.url).href;
const virtualGateway = 'cindy:real-host-im-mcp-probe-gateway';
const virtualRuntime = 'cindy:real-host-im-mcp-probe-runtime';

export function resolve(
  specifier: string,
  context: nodeModule.ResolveHookContext,
  next: Parameters<nodeModule.ResolveHookSync>[2],
): ReturnType<nodeModule.ResolveHookSync> {
  if (
    context.parentURL
    && specifier.startsWith('.')
    && (specifier.includes('gateway') || specifier.includes('runtime'))
    && !context.parentURL.startsWith('cindy:real-host-im-mcp-probe-')
  ) {
    const requested = new URL(specifier, context.parentURL).href;
    const withoutExt = requested.replace(/\.(?:js|mjs|ts)$/, '');
    if (withoutExt === gatewayModule.replace(/\.ts$/, '')) {
      return { url: virtualGateway, shortCircuit: true };
    }
    if (withoutExt === runtimeModule.replace(/\.ts$/, '')) {
      return { url: virtualRuntime, shortCircuit: true };
    }
  }
  return next(specifier, context);
}

export function load(
  url: string,
  context: nodeModule.LoadHookContext,
  next: Parameters<nodeModule.LoadHookSync>[2],
): ReturnType<nodeModule.LoadHookSync> {
  if (url === virtualGateway) {
    return {
      format: 'module',
      shortCircuit: true,
      source: `
        export * from ${JSON.stringify(gatewayModule)};
        import { createHostPluginGateway as realCreateHostPluginGateway } from ${JSON.stringify(gatewayModule)};
        import { recordRealHostProviders } from ${JSON.stringify(probeRunnerModule)};
        export function createHostPluginGateway(options) {
          const gw = realCreateHostPluginGateway(options);
          const originalPrepare = gw.prepareMcpProviders.bind(gw);
          gw.prepareMcpProviders = async (providers) => {
            const prepared = await originalPrepare(providers);
            recordRealHostProviders(prepared);
            return prepared;
          };
          return gw;
        }
      `,
    };
  }
  if (url === virtualRuntime) {
    return {
      format: 'module',
      shortCircuit: true,
      source: `
        export * from ${JSON.stringify(runtimeModule)};
        import { createHostAgentGraph as realCreateHostAgentGraph } from ${JSON.stringify(runtimeModule)};
        import { recordRealHostAgentGraph } from ${JSON.stringify(probeRunnerModule)};
        export function createHostAgentGraph(options) {
          const graph = realCreateHostAgentGraph(options);
          recordRealHostAgentGraph(graph);
          return graph;
        }
      `,
    };
  }
  return next(url, context);
}

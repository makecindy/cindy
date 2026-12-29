import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { CINDY_BRIDGE_EXTENSION_SOURCE } from '../cindy-bridge-source.js';

let compiledBridgeModuleCode: string | undefined;
function compiledBridgeModule(): string {
  compiledBridgeModuleCode ??= ts.transpileModule(CINDY_BRIDGE_EXTENSION_SOURCE, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  return compiledBridgeModuleCode;
}

export type ContinuationProbe = {
  enabled: boolean;
  guard?: (context: unknown, options: unknown) => { onPayload: (payload: unknown) => Promise<unknown> };
};

export async function loadRejectedRequestHooks(env: Record<string, string> = {}, probe?: ContinuationProbe): Promise<{
  tools: Map<string, { description: string; parameters: unknown }>;
  hooks: Map<string, Array<(event: any, ctx: any) => unknown>>;
  fire: (name: string, event: any, ctx: any) => Promise<any>;
  commands: Map<string, (args: string, ctx: any) => unknown>;
}> {
  const hooks = new Map<string, Array<(event: any, ctx: any) => unknown>>();
  const commands = new Map<string, (args: string, ctx: any) => unknown>();
  const module = { exports: {} as { default?: (pi: unknown) => Promise<unknown> } };
  const nodeRequire = createRequire(import.meta.url);
  const code = probe ? compiledBridgeModule() + `
    const register = registerCindyNativeProviderAdapters;
    registerCindyNativeProviderAdapters = (pi, cache, guard) => {
      probe.guard = guard;
      return register(pi, cache, guard);
    };
  ` : compiledBridgeModule();
  runInNewContext(code, {
    probe,
    module,
    exports: module.exports,
    require: (id: string) => {
      if (id === '@earendil-works/pi-coding-agent') {
        return {
          VERSION: 'test',
          createBashTool: () => ({ parameters: {} }),
          createFindTool: () => ({ parameters: {} }),
          createGrepTool: () => ({ parameters: {} }),
          createLsTool: () => ({ parameters: {} }),
        };
      }
      return nodeRequire(id);
    },
    process: {
      env: { PI_CODING_AGENT_DIR: '/cindy-bridge-test-no-such-home', ...env },
      cwd: () => '/work', platform: process.platform, version: process.version,
    },
    performance,
  });
  const tools = new Map<string, { description: string; parameters: unknown }>();
  const pi = {
    on: (name: string, handler: (event: any, ctx: any) => unknown) => {
      const list = hooks.get(name) ?? [];
      list.push(handler);
      hooks.set(name, list);
    },
    registerCommand: (name: string, definition: { handler: (args: string, ctx: any) => unknown }) => {
      commands.set(name, definition.handler);
    },
    registerTool: (tool: { name: string; description: string; parameters: unknown }) => tools.set(tool.name, tool),
    appendEntry: () => undefined,
    getSettings: () => probe && { compaction: { enabled: probe.enabled } },
  };
  await module.exports.default?.(pi);
  const fire = async (name: string, event: any, ctx: any) => {
    let result: unknown;
    for (const handler of hooks.get(name) ?? []) result = (await handler(event, ctx)) ?? result;
    return result;
  };
  return { hooks, fire, commands, tools };
}

import * as nodeModule from 'node:module';
import { isMainThread } from 'node:worker_threads';
import { useSynchronousHooks } from '../loaders/hook-mode.mjs';

if (isMainThread) {
  if (useSynchronousHooks) nodeModule.registerHooks({ resolve, load });
  else nodeModule.register(import.meta.url);
}

const shareModule = new URL('../assembly/provider-share-cutover.ts', import.meta.url).href;
const evidenceModule = new URL('./provider-share-activation-fixture.ts', import.meta.url).href;
const target = shareModule.replace(/\.ts$/, '');
const wrapper = 'cindy:switched-on-provider-share';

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
    import * as real from ${JSON.stringify(shareModule + '?switched-on-original')};
    import { SWITCHED_ON } from ${JSON.stringify(evidenceModule)};
    export const createHostProviderShareCutover = deps => real.createHostProviderShareCutover({ ...deps, evidence: SWITCHED_ON });
  ` };
}

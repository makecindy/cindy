import * as nodeModule from 'node:module';
import { isMainThread } from 'node:worker_threads';
import { useSynchronousHooks } from '../loaders/hook-mode.mjs';

if (isMainThread) {
  if (useSynchronousHooks) nodeModule.registerHooks({ resolve, load });
  else nodeModule.register(import.meta.url);
}

const credentialsModule = new URL('../credentials/store.mjs', import.meta.url).href;
const cutoverModule = new URL('../agent/production-cutover.ts', import.meta.url).href;
const handoverAdmissionModule = new URL('../agent/handover-admission.ts', import.meta.url).href;
const virtualCredentials = 'cindy:real-host-maint-credentials';
const virtualCutover = 'cindy:real-host-maint-cutover';

export function resolve(
  specifier: string,
  context: nodeModule.ResolveHookContext,
  next: Parameters<nodeModule.ResolveHookSync>[2],
): ReturnType<nodeModule.ResolveHookSync> {
  if (context.parentURL && specifier.startsWith('.')) {
    const requested = new URL(specifier, context.parentURL).href;
    const withoutExt = requested.replace(/\.(?:js|mjs|ts)$/, '');
    if (requested === credentialsModule || withoutExt === credentialsModule.replace(/\.mjs$/, '')) {
      return { url: virtualCredentials, shortCircuit: true };
    }
    if (withoutExt === cutoverModule.replace(/\.ts$/, '')) {
      return { url: virtualCutover, shortCircuit: true };
    }
  }
  return next(specifier, context);
}

export function load(
  url: string,
  context: nodeModule.LoadHookContext,
  next: Parameters<nodeModule.LoadHookSync>[2],
): ReturnType<nodeModule.LoadHookSync> {
  if (url === virtualCredentials) {
    return {
      format: 'module',
      shortCircuit: true,
      source: `
        const records = new Map();
        export class SafeStorageUnavailableError extends Error {}
        export async function createCredentialStore() {
          return {
            read: (key) => records.get(key) ?? null,
            write: (key, value) => { records.set(key, value); },
            remove: (key) => { records.delete(key); },
            encrypt: (value) => value,
            decrypt: (value) => value,
          };
        }
      `,
    };
  }
  if (url === virtualCutover) {
    return {
      format: 'module',
      shortCircuit: true,
      source: `
        import fs from 'node:fs';
        import { admitHostProfile } from ${JSON.stringify(handoverAdmissionModule)};
        export async function captureCutoverStartup() {
          return undefined;
        }
        export async function startHostProfileCutover(profile, _startup, drizzle, held, releaseServiceLease) {
          const canonical = fs.realpathSync(profile);
          const cutover = {
            target: canonical,
            importSource: process.env.CINDY_TEST_MAINT_IMPORT_SOURCE || undefined,
            assertCurrent() {},
            async verifyRetirement(root) {
              return {
                profile: root,
                inventory: 'complete',
                writerPids: [],
                telegram: 'unused',
                discord: 'unused',
                feishu: 'unused',
              };
            },
          };
          const occupancy = await admitHostProfile(canonical, drizzle, cutover, held).catch((error) => {
            releaseServiceLease();
            throw error;
          });
          const runtimeAdmission = occupancy.admission ?? occupancy.attachedAdmission;
          return {
            admission: occupancy.admission,
            runtimeAdmission,
            signal: undefined,
            clientRegistry(directory) { return directory; },
            async listen() { return () => {}; },
            async drainClients(stopProxy) { await stopProxy(); },
            async finishCleanShutdown(removeEndpoint) {
              removeEndpoint?.();
              try { occupancy.release(); } finally { releaseServiceLease(); }
            },
            async closeAfterShutdown(release) { release(); },
            release() { occupancy.release(); },
          };
        }
      `,
    };
  }
  return next(url, context);
}

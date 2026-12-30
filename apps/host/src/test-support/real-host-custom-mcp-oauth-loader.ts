import * as nodeModule from 'node:module';
import { isMainThread } from 'node:worker_threads';
import { useSynchronousHooks } from '../loaders/hook-mode.mjs';

if (isMainThread) {
  if (useSynchronousHooks) nodeModule.registerHooks({ resolve, load });
  else nodeModule.register(import.meta.url);
}

const nativeCodecModule = new URL('../credentials/native-codec.mjs', import.meta.url).href;
const credentialStoreModule = new URL('../credentials/store.mjs', import.meta.url).href;
const browserOpenModule = new URL('../browser-open.mjs', import.meta.url).href;
const cutoverModule = new URL('../agent/production-cutover.ts', import.meta.url).href;
const handoverAdmissionModule = new URL('../agent/handover-admission.ts', import.meta.url).href;
const gatewayModule = new URL('../plugins/gateway.ts', import.meta.url).href;
const probeModule = new URL('./real-host-custom-mcp-oauth-probe.ts', import.meta.url).href;

const virtualNativeCodec = 'cindy:real-host-custom-mcp-oauth-native-codec';
const virtualCredentialStore = 'cindy:real-host-custom-mcp-oauth-credential-store';
const realCredentialStoreToken = 'cindy:real-host-custom-mcp-oauth-credential-store-real';
const virtualBrowserOpen = 'cindy:real-host-custom-mcp-oauth-browser-open';
const virtualCutover = 'cindy:real-host-custom-mcp-oauth-cutover';
const virtualGateway = 'cindy:real-host-custom-mcp-oauth-gateway';
const realGatewayToken = 'cindy:real-host-custom-mcp-oauth-gateway-real';

function stripExt(url: string): string {
  return url.replace(/\.(?:js|mjs|ts)$/, '');
}

export function resolve(
  specifier: string,
  context: nodeModule.ResolveHookContext,
  next: Parameters<nodeModule.ResolveHookSync>[2],
): ReturnType<nodeModule.ResolveHookSync> {
  if (specifier === realGatewayToken) {
    return next(gatewayModule, { ...context, parentURL: import.meta.url });
  }
  if (specifier === realCredentialStoreToken) {
    return next(credentialStoreModule, { ...context, parentURL: import.meta.url });
  }
  if (context.parentURL && specifier.startsWith('.')) {
    const requested = new URL(specifier, context.parentURL).href;
    const bare = stripExt(requested);
    if (requested === nativeCodecModule || bare === stripExt(nativeCodecModule)) {
      return { url: virtualNativeCodec, shortCircuit: true };
    }
    if (requested === credentialStoreModule || bare === stripExt(credentialStoreModule)) {
      return { url: virtualCredentialStore, shortCircuit: true };
    }
    if (requested === browserOpenModule || bare === stripExt(browserOpenModule)) {
      return { url: virtualBrowserOpen, shortCircuit: true };
    }
    if (bare === stripExt(cutoverModule)) {
      return { url: virtualCutover, shortCircuit: true };
    }
    if (bare === stripExt(gatewayModule)) {
      return { url: virtualGateway, shortCircuit: true };
    }
  }
  return next(specifier, context);
}

export function load(
  url: string,
  context: nodeModule.LoadHookContext,
  next: Parameters<nodeModule.LoadHookSync>[2],
): ReturnType<nodeModule.LoadHookSync> {
  if (url === virtualNativeCodec) {
    return {
      format: 'module',
      shortCircuit: true,
      source: `
        export function createNativeCredentialCodec() {
          return {
            encrypt: (plaintext) => Buffer.from(String(plaintext), 'utf8').toString('base64'),
            decrypt: (ciphertext) => Buffer.from(String(ciphertext), 'base64').toString('utf8'),
            decryptSnapshot: async (ciphertext) => Buffer.from(String(ciphertext), 'base64').toString('utf8'),
          };
        }
      `,
    };
  }
  if (url === virtualCredentialStore) {
    return {
      format: 'module',
      shortCircuit: true,
      source: `
        import * as realStore from ${JSON.stringify(realCredentialStoreToken)};
        export * from ${JSON.stringify(realCredentialStoreToken)};
        export function createCredentialStore(options) {
          return realStore.createCredentialStore({
            ...options,
            codec: options?.codec ?? {
              encrypt: (plaintext) => Buffer.from(String(plaintext), 'utf8').toString('base64'),
              decrypt: (ciphertext) => Buffer.from(String(ciphertext), 'base64').toString('utf8'),
              decryptSnapshot: async (ciphertext) => Buffer.from(String(ciphertext), 'base64').toString('utf8'),
            },
          });
        }
      `,
    };
  }
  if (url === virtualBrowserOpen) {
    return {
      format: 'module',
      shortCircuit: true,
      source: `
        export async function openSystemBrowser(target) {
          const webhook = process.env.CINDY_TEST_OAUTH_BROWSER_WEBHOOK;
          if (!webhook) throw new Error('Missing CINDY_TEST_OAUTH_BROWSER_WEBHOOK');
          const response = await fetch(webhook, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ url: String(target) }),
          });
          if (!response.ok) throw new Error('Browser webhook failed: ' + response.status);
        }
        export async function openHostBrowser() {}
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
            finishFailedShutdown(removeEndpoint) {
              removeEndpoint?.();
              try { occupancy.release(); } finally { releaseServiceLease(); }
            },
          };
        }
      `,
    };
  }
  if (url === virtualGateway) {
    return {
      format: 'module',
      shortCircuit: true,
      source: `
        import * as realGateway from ${JSON.stringify(realGatewayToken)};
        import { wrapGatewayForOAuthProbe } from ${JSON.stringify(probeModule)};
        export * from ${JSON.stringify(realGatewayToken)};
        export function createHostPluginGateway(options) {
          return wrapGatewayForOAuthProbe(realGateway.createHostPluginGateway(options));
        }
      `,
    };
  }
  return next(url, context);
}

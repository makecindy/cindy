import * as nodeModule from 'node:module';
import { isMainThread } from 'node:worker_threads';
import { useSynchronousHooks } from '../loaders/hook-mode.mjs';

const nativeCodecModule = new URL('../credentials/native-codec.mjs', import.meta.url).href;
const credentialStoreModule = new URL('../credentials/store.mjs', import.meta.url).href;
const desktopKeyModule = new URL('../credentials/desktop-key.ts', import.meta.url).href;
const cutoverModule = new URL('../agent/production-cutover.ts', import.meta.url).href;
const handoverAdmissionModule = new URL('../agent/handover-admission.ts', import.meta.url).href;
const virtualNativeCodec = 'cindy:real-host-unreadable-login-codec';
const virtualCredentialStore = 'cindy:real-host-unreadable-login-store';
const realCredentialStoreToken = 'cindy:real-host-unreadable-login-store-real';
const virtualCutover = 'cindy:real-host-unreadable-login-cutover';
const unattendedModules = new Map([
  [new URL('../unattended/cli', import.meta.url).href, 'cindy:real-host-unattended-cli'],
  [new URL('../unattended/desktop', import.meta.url).href, 'cindy:real-host-unattended-desktop'],
]);

export function resolve(
  specifier: string,
  context: nodeModule.ResolveHookContext,
  next: Parameters<nodeModule.ResolveHookSync>[2],
): ReturnType<nodeModule.ResolveHookSync> {
  if (specifier === realCredentialStoreToken) {
    return next(credentialStoreModule, { ...context, parentURL: import.meta.url });
  }
  if (context.parentURL && specifier.startsWith('.')) {
    const requested = new URL(specifier, context.parentURL).href;
    const withoutExt = requested.replace(/\.(?:js|mjs|ts)$/, '');
    if (requested === nativeCodecModule || withoutExt === nativeCodecModule.replace(/\.mjs$/, '')) {
      return { url: virtualNativeCodec, shortCircuit: true };
    }
    if (requested === credentialStoreModule || withoutExt === credentialStoreModule.replace(/\.mjs$/, '')) {
      return { url: virtualCredentialStore, shortCircuit: true };
    }
    if (withoutExt === cutoverModule.replace(/\.ts$/, '')) {
      return { url: virtualCutover, shortCircuit: true };
    }
    const unattended = process.env.CINDY_TEST_UNATTENDED ? unattendedModules.get(withoutExt) : undefined;
    if (unattended) return { url: unattended, shortCircuit: true };
  }
  return next(specifier, context);
}

export function load(
  url: string,
  context: nodeModule.LoadHookContext,
  next: Parameters<nodeModule.LoadHookSync>[2],
): ReturnType<nodeModule.LoadHookSync> {
  if (url === 'cindy:real-host-unattended-cli') {
    return {
      format: 'module',
      shortCircuit: true,
      source: `
        export const currentUnattended = () => ({ region: 'global', profile: process.env.CINDY_HOST_DATA_DIR });
        export const configureUnattended = () => { throw new Error('not available in this fixture'); };
        export const serviceStatus = configureUnattended;
      `,
    };
  }
  if (url === 'cindy:real-host-unattended-desktop') {
    return { format: 'module', shortCircuit: true, source: 'export const assertUnattendedDesktopIdle = async () => {};' };
  }
  if (url === virtualNativeCodec) {
    return {
      format: 'module',
      shortCircuit: true,
      source: `
        import { macCodec } from ${JSON.stringify(desktopKeyModule)};
        export function createNativeCredentialCodec() {
          const hex = process.env.CINDY_TEST_DESKTOP_KEY_HEX || '';
          return macCodec(Buffer.from(hex, 'hex'));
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
        import { macCodec } from ${JSON.stringify(desktopKeyModule)};
        export * from ${JSON.stringify(realCredentialStoreToken)};
        export function createCredentialStore(options) {
          const hex = process.env.CINDY_TEST_DESKTOP_KEY_HEX || '';
          return realStore.createCredentialStore({
            ...options,
            codec: options?.codec ?? macCodec(Buffer.from(hex, 'hex')),
          });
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

if (isMainThread) {
  if (useSynchronousHooks) nodeModule.registerHooks({ resolve, load });
  else nodeModule.register(import.meta.url);
}

const CLOUD_OWNER_ID = process.env.CINDY_TEST_CLOUD_OWNER_ID?.trim() || 'owner-real-b';
const CLOUD_EMAIL = process.env.CINDY_TEST_CLOUD_EMAIL?.trim() || 'owner-real-b@example.test';
const CLOUD_REGION = (process.env.CINDY_HOST_REGION?.trim() || 'global') as 'cn' | 'global';

const membership = {
  id: CLOUD_OWNER_ID,
  passportId: `passport-${CLOUD_OWNER_ID}`,
  kind: 'personal',
  role: 'owner',
  displayName: 'Recovered Cloud User',
  avatarUrl: null,
  email: CLOUD_EMAIL,
  orgId: null,
  orgName: null,
  orgLogoUrl: null,
};

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const originalFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (url.startsWith('https://fixture.invalid/')) {
    const pathname = new URL(url).pathname;
    if (process.env.CINDY_TEST_SIGN_IN_SERVICE) return originalFetch(new URL(pathname, process.env.CINDY_TEST_SIGN_IN_SERVICE), init);
    if (pathname === '/api/auth/providers') {
      return jsonResponse({
        region: CLOUD_REGION,
        attribution: 'email',
        email: true,
        phone: false,
        social: [],
      });
    }
    if (pathname === '/api/auth/email/request-code') {
      return jsonResponse({ status: 'sent' });
    }
    if (pathname === '/api/auth/sso/discover' || pathname.startsWith('/api/auth/sso/')) {
      return jsonResponse({ error: { code: 'ORG_SSO_NOT_FOUND', message: 'not found' } }, 404);
    }
    if (pathname === '/api/auth/email/verify-code') {
      return jsonResponse({
        status: 'ok',
        accessToken: 'fixture-recovered-access-1',
        refreshToken: 'fixture-recovered-refresh-1',
        membership,
      });
    }
    if (pathname === '/api/auth/refresh') {
      return jsonResponse({
        accessToken: 'fixture-recovered-access-2',
        refreshToken: 'fixture-recovered-refresh-2',
        membership,
      });
    }
    if (pathname === '/api/auth/logout') {
      return jsonResponse({ ok: true });
    }
    if (pathname === '/api/me') {
      return jsonResponse({
        membership,
        passportId: membership.passportId,
        identities: [membership],
      });
    }
    return jsonResponse({ error: { code: 'NOT_FOUND', message: pathname } }, 404);
  }
  return originalFetch(input, init);
}) as typeof globalThis.fetch;

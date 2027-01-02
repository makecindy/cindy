import * as nodeModule from 'node:module';
import { isMainThread } from 'node:worker_threads';
import { useSynchronousHooks } from '../loaders/hook-mode.mjs';

if (isMainThread) {
  if (useSynchronousHooks) nodeModule.registerHooks({ resolve, load });
  else nodeModule.register(import.meta.url);
}

const nativeCodecModule = new URL('../credentials/native-codec.mjs', import.meta.url).href;
const linuxKeyringModule = new URL('../credentials/linux-keyring.mjs', import.meta.url).href;
const oscryptModule = new URL('../credentials/oscrypt.mjs', import.meta.url).href;
const authFetchModule = new URL('../auth-fetch.mjs', import.meta.url).href;
const deviceLinkModule = new URL('../device-link.ts', import.meta.url).href;
const cutoverModule = new URL('../agent/production-cutover.ts', import.meta.url).href;
const handoverAdmissionModule = new URL('../agent/handover-admission.ts', import.meta.url).href;

const virtualCodec = 'cindy:adopted-identity-codec';
const virtualKeyring = 'cindy:adopted-identity-keyring';
const virtualOscrypt = 'cindy:adopted-identity-oscrypt';
const virtualAuthFetch = 'cindy:adopted-identity-auth-fetch';
const virtualWs = 'cindy:adopted-identity-ws';
const virtualCutover = 'cindy:adopted-identity-cutover';

export function resolve(
  specifier: string,
  context: nodeModule.ResolveHookContext,
  next: Parameters<nodeModule.ResolveHookSync>[2],
): ReturnType<nodeModule.ResolveHookSync> {
  if (specifier === 'ws' && context.parentURL && context.parentURL.replace(/\.(?:js|mjs|ts)$/, '') === deviceLinkModule.replace(/\.ts$/, '')) {
    return { url: virtualWs, shortCircuit: true };
  }
  if (context.parentURL && specifier.startsWith('.')) {
    const requested = new URL(specifier, context.parentURL).href;
    const withoutExt = requested.replace(/\.(?:js|mjs|ts)$/, '');
    if (requested === nativeCodecModule || withoutExt === nativeCodecModule.replace(/\.mjs$/, '')) {
      return { url: virtualCodec, shortCircuit: true };
    }
    if (requested === linuxKeyringModule || withoutExt === linuxKeyringModule.replace(/\.mjs$/, '')) {
      return { url: virtualKeyring, shortCircuit: true };
    }
    if (requested === oscryptModule || withoutExt === oscryptModule.replace(/\.mjs$/, '')) {
      return { url: virtualOscrypt, shortCircuit: true };
    }
    if (requested === authFetchModule || withoutExt === authFetchModule.replace(/\.mjs$/, '')) {
      return { url: virtualAuthFetch, shortCircuit: true };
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
  if (url === virtualCodec) {
    return {
      format: 'module',
      shortCircuit: true,
      source: `
        export function createNativeCredentialCodec() {
          const encrypt = (value) => Buffer.from('fixture-enc:' + String(value), 'utf8').toString('base64');
          const decrypt = (encoded) => {
            const raw = Buffer.from(String(encoded), 'base64').toString('utf8');
            if (!raw.startsWith('fixture-enc:')) throw new Error('Invalid fixture ciphertext');
            return raw.slice('fixture-enc:'.length);
          };
          return {
            encrypt,
            decrypt,
            decryptSnapshot: async (encoded) => decrypt(encoded),
          };
        }
      `,
    };
  }
  if (url === virtualKeyring) {
    return {
      format: 'module',
      shortCircuit: true,
      source: `export async function readLinuxKeyringSecret() { return 'fixture-linux-secret'; }`,
    };
  }
  if (url === virtualOscrypt) {
    return {
      format: 'module',
      shortCircuit: true,
      source: `
        export function deriveLinuxOsCryptKey() { return Buffer.alloc(16, 7); }
        export function encryptOsCryptPayload(value) {
          return Buffer.from('fixture-enc:' + String(value), 'utf8').toString('base64');
        }
        export function decryptOsCryptPayload(encoded) {
          const raw = Buffer.from(String(encoded), 'base64').toString('utf8');
          if (!raw.startsWith('fixture-enc:')) throw new Error('Invalid fixture ciphertext');
          return raw.slice('fixture-enc:'.length);
        }
        export const MAC_OS_CRYPT_PREFIX = 'v10';
        export function decryptOsCryptBytes() { throw new Error('Unexpected desktop credential key'); }
      `,
    };
  }
  if (url === virtualAuthFetch) {
    return {
      format: 'module',
      shortCircuit: true,
      source: `
        export async function hostAuthFetch(input, init, beforeDispatch) {
          const rawUrl = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
          const targetBase = process.env.CINDY_TEST_FAKE_SERVER_URL;
          const rewritten = targetBase && rawUrl.startsWith('https://fixture.invalid')
            ? targetBase + rawUrl.slice('https://fixture.invalid'.length)
            : rawUrl;
          beforeDispatch?.();
          return fetch(rewritten, init);
        }
      `,
    };
  }
  if (url === virtualWs) {
    return {
      format: 'module',
      shortCircuit: true,
      source: `
        import { createRequire } from 'node:module';
        const RealWebSocket = createRequire(${JSON.stringify(deviceLinkModule)})('ws');
        export default class FixtureWebSocket extends RealWebSocket {
          constructor(address, protocols, options) {
            const raw = String(address);
            const targetBase = process.env.CINDY_TEST_FAKE_SERVER_URL;
            const rewritten = targetBase && raw.startsWith('wss://fixture.invalid')
              ? targetBase.replace(/^http:/, 'ws:') + raw.slice('wss://fixture.invalid'.length)
              : address;
            if (typeof protocols === 'object' && protocols !== null && !Array.isArray(protocols) && options === undefined) {
              const cleaned = { ...protocols };
              if (rewritten !== address) {
                delete cleaned.agent;
                delete cleaned.lookup;
              }
              super(rewritten, cleaned);
            } else {
              const cleaned = options && typeof options === 'object' ? { ...options } : options;
              if (rewritten !== address && cleaned && typeof cleaned === 'object') {
                delete cleaned.agent;
                delete cleaned.lookup;
              }
              super(rewritten, protocols, cleaned);
            }
          }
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
          const mode = process.env.CINDY_TEST_ADOPTED_MODE;
          const cutover = mode === 'adopted' ? {
            target: canonical,
            importSource: process.env.CINDY_TEST_ADOPTED_IMPORT_SOURCE || undefined,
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
          } : undefined;
          const occupancy = await admitHostProfile(canonical, drizzle, cutover, held).catch((error) => {
            releaseServiceLease();
            throw error;
          });
          return {
            admission: occupancy.admission,
            runtimeAdmission: occupancy.admission ?? occupancy.attachedAdmission,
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

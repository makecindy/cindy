import { app, net } from 'electron';
import * as canaryFlagStore from './canaryFlagStore';

import { resolveUpdateChannel, type UpdateChannel } from '@cindy/maker-shared/update-channel';

import { supportsBetaUpdateChannel } from '../shared/updateChannelCapability';
import { createLogger } from './logger';
import { getClientEndpoint } from './clientEndpointsService';
import { isBetaChannelEnabled } from './updateChannelStore';
import { compareAppUpdateVersions, parseAppUpdateVersion } from './updateVersionPolicy';
import { isRunningUnderArm64Translation } from './arm64Translation';

const log = createLogger('manifestService');

export interface PlatformAsset {
  file: string;
  sha256: string;
  size: number;
  managedHost?: true;
  parts?: { file: string; sha256: string; size: number };
}

export interface AppManifest {
  version: string;
  releaseNotes?: string;
  hotfix?: PlatformAsset;
  installer?: PlatformAsset;
  requireRelogin?: boolean;
}

export interface ClaudeCodeManifest {
  version: string;
  file: string;
  sha256: string;
  size: number;
  binarySha256?: string;
}

export interface CodexManifest {
  version: string;
  file: string;
  sha256: string;
  size: number;
  binarySha256?: string;
}

export interface RipgrepManifest {
  version: string;
  file: string;
  sha256: string;
  size: number;
  binarySha256?: string;
}

export interface PiManifest {
  version: string;
  file: string;
  sha256: string;
  size: number;
}

export interface Manifest {
  app: AppManifest;
  claudeCode?: ClaudeCodeManifest;
  codex?: CodexManifest;
  codexPackage?: CodexManifest;
  ripgrep?: RipgrepManifest;
  pi?: PiManifest;
}

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

let cached: Manifest | null = null;
let cachedChannel: UpdateChannel | null = null;
let manifestEpoch = 0;
const manifestListeners = new Set<(manifest: Manifest) => void>();

export function onManifestFetched(listener: (manifest: Manifest) => void): () => void {
  manifestListeners.add(listener);
  return () => { manifestListeners.delete(listener); };
}

function currentUpdateChannel(): UpdateChannel {
  return resolveUpdateChannel(canaryFlagStore.read(), isBetaChannelEnabled());
}

export function getBaseUrl(): string {
  if (process.env.XDT_CDN_BASE_URL) return process.env.XDT_CDN_BASE_URL;
  return getClientEndpoint('cdnBaseUrl');
}

export async function ensureBaseUrl(): Promise<string> {
  return getBaseUrl();
}

export function getPlatformKey(): string {
  return `${process.platform}-${process.arch}`;
}

export function isDev(): boolean {
  return !app.isPackaged;
}

export async function fetchManifest(
  timeoutMs?: number,
  signal?: AbortSignal,
): Promise<Manifest | null> {
  return requestManifest(getPlatformKey(), true, timeoutMs, signal);
}

const nativeAppUpdateTargetArch = new WeakMap<Manifest, 'arm64'>();

export async function fetchAppUpdateManifest(
  timeoutMs?: number,
  signal?: AbortSignal,
): Promise<Manifest | null> {
  const channel = currentUpdateChannel();
  const epochAtStart = manifestEpoch;
  const manifest = await fetchManifest(timeoutMs, signal);
  if (process.platform !== 'darwin' || process.arch !== 'x64' || !isRunningUnderArm64Translation()) {
    return manifest;
  }
  const native = await requestManifest('darwin-arm64', false, timeoutMs, signal);
  if (epochAtStart !== manifestEpoch || currentUpdateChannel() !== channel) {
    log.info('manifest channel changed during app update lookup — discarding both responses');
    return null;
  }
  const hotfix = native?.app?.hotfix;
  if (!native || !parseAppUpdateVersion(native.app?.version) || !hotfix?.file || !hotfix.sha256) {
    return manifest;
  }
  if (manifest && compareAppUpdateVersions(native.app.version, manifest.app?.version) === 'older') {
    log.info('arm64 manifest %s is behind x64 %s — keeping x64 update', native.app?.version, manifest.app?.version);
    return manifest;
  }
  nativeAppUpdateTargetArch.set(native, 'arm64');
  return native;
}

export function getAppUpdateTargetArch(manifest: Manifest): 'arm64' | undefined {
  return nativeAppUpdateTargetArch.get(manifest);
}

async function requestManifest(
  platformKey: string,
  publish: boolean,
  timeoutMs?: number,
  signal?: AbortSignal,
): Promise<Manifest | null> {
  if (isDev()) return null;
  if (signal?.aborted) return null;

  const channel = currentUpdateChannel();
  const channelSuffix = channel === 'release' ? '' : `-${channel}`;
  const url = `${getBaseUrl()}/manifest-${platformKey}${channelSuffix}.json?t=${Date.now()}`;
  const epochAtStart = manifestEpoch;
  log.info('Fetching (%s channel): %s', channel, url);

  return new Promise<Manifest | null>((resolve) => {
    try {
      const request = net.request(url);
      let body = '';
      let bodyBytes = 0;
      let settled = false;
      let aborted = false;

      const finish = (value: Manifest | null, abortRequest = false): void => {
        if (!settled) {
          settled = true;
          if (timeout) clearTimeout(timeout);
          signal?.removeEventListener('abort', onAbort);
          resolve(value);
        }
        if (abortRequest && !aborted) {
          aborted = true;
          request.abort();
        }
      };
      const onAbort = (): void => finish(null, true);
      const timeout = setTimeout(() => finish(null, true), timeoutMs ?? REQUEST_TIMEOUT_MS);
      signal?.addEventListener('abort', onAbort, { once: true });

      request.on('response', (response) => {
        response.on('error', () => finish(null, true));
        response.on('aborted', () => finish(null, true));
        if (settled) {
          finish(null, true);
          return;
        }
        if (response.statusCode !== 200) {
          log.info('HTTP %d for %s', response.statusCode, url);
          finish(null, true);
          return;
        }

        response.on('data', (chunk) => {
          if (settled) return;
          bodyBytes += Buffer.byteLength(chunk);
          if (bodyBytes > MAX_RESPONSE_BYTES) {
            body = '';
            finish(null, true);
            return;
          }
          body += chunk.toString();
        });
        response.on('end', () => {
          if (settled) return;
          try {
            const json = JSON.parse(body) as Manifest;
            if (epochAtStart !== manifestEpoch || currentUpdateChannel() !== channel) {
              log.info('manifest channel changed during fetch — discarding stale response');
              finish(null);
              return;
            }
            log.info('Fetched OK: app.version=%s, hotfix=%s', json.app?.version, json.app?.hotfix?.file ?? 'none');
            if (!publish) {
              finish(json);
              return;
            }
            cached = json;
            cachedChannel = channel;
            finish(json);
            for (const listener of manifestListeners) {
              try { listener(json); } catch { }
            }
          } catch (err) {
            log.error('JSON parse failed:', err);
            finish(null);
          }
        });
      });

      request.on('error', () => finish(null, true));

      try {
        if (signal?.aborted) {
          onAbort();
          return;
        }
        request.end();
      } catch {
        finish(null, true);
      }
    } catch {
      resolve(null);
    }
  });
}

export function getCachedManifest(): Manifest | null {
  if (!cached) return null;
  if (cachedChannel !== currentUpdateChannel()) {
    log.info('cached manifest channel is stale — discarding');
    clearCachedManifest();
    return null;
  }
  return cached;
}

export function clearCachedManifest(): void {
  cached = null;
  cachedChannel = null;
  manifestEpoch += 1;
}

function isUsableBetaManifest(manifest: Manifest): boolean {
  if (!parseAppUpdateVersion(manifest.app?.version)) return false;
  if (process.platform !== 'linux') return true;

  const installer = manifest.app.installer;
  return Boolean(
    installer &&
      typeof installer.file === 'string' &&
      installer.file.endsWith('.deb') &&
      typeof installer.sha256 === 'string' &&
      /^[a-f0-9]{64}$/i.test(installer.sha256) &&
      typeof installer.size === 'number' &&
      Number.isFinite(installer.size) &&
      installer.size > 0,
  );
}

export function probeBetaManifest(timeoutMs = 8_000): Promise<boolean> {
  if (!supportsBetaUpdateChannel(process.platform, process.arch)) return Promise.resolve(false);
  if (isDev()) return Promise.resolve(true);
  const url = `${getBaseUrl()}/manifest-${getPlatformKey()}-beta.json?t=${Date.now()}`;
  return new Promise<boolean>((resolve) => {
    try {
      const request = net.request(url);
      let body = '';
      let settled = false;
      const finish = (value: boolean, abortRequest = false): void => {
        if (settled) return;
        settled = true;
        if (timeout) clearTimeout(timeout);
        if (abortRequest) request.abort();
        resolve(value);
      };
      const timeout = setTimeout(() => finish(false, true), timeoutMs);
      request.on('response', (response) => {
        if (response.statusCode !== 200) {
          response.on('data', () => {});
          response.on('end', () => finish(false));
          response.on('error', () => finish(false));
          return;
        }
        response.on('data', (chunk) => {
          body += chunk.toString();
        });
        response.on('end', () => {
          try {
            const json = JSON.parse(body) as Manifest;
            finish(isUsableBetaManifest(json));
          } catch {
            finish(false);
          }
        });
        response.on('error', () => finish(false));
      });
      request.on('error', () => finish(false));
      try {
        request.end();
      } catch {
        finish(false, true);
      }
    } catch {
      resolve(false);
    }
  });
}

import path from 'node:path';
import { resolveUpdateChannel } from '@cindy/maker-shared/update-channel';
import type { AgentBinaryKind } from '../../../desktop/src/main/agent-binaries/binaryStatus.js';
import { readBinaryVersionOutput } from '../../../desktop/src/main/agent-binaries/binary-version-probe.js';
import { isNewerBinaryVersion, latestVersionFor, type AgentBinaryVersionResult } from '../../../desktop/src/main/agent-binaries/binaryVersionCore.js';
import type { Manifest } from '../../../desktop/src/main/manifestService.js';
import { readBoundedFileNoFollowSync } from '../../../desktop/src/main/utils/readBoundedFile.js';
import { supportsBetaUpdateChannel } from '../../../desktop/src/shared/updateChannelCapability.js';
import { hostOutbound } from '../outbound.mjs';
import type { HostHarnessBinaries } from './harness-binary.js';

const MANIFEST_MAX_BYTES = 8 * 1024 * 1024;

function readBetaPreference(profileDir: string): boolean {
  if (!supportsBetaUpdateChannel(process.platform, process.arch)) return false;
  try {
    const bytes = readBoundedFileNoFollowSync(path.join(profileDir, 'update-channel-settings.json'), 64 * 1024);
    if (!bytes) return false;
    const settings = JSON.parse(bytes.toString('utf8'));
    return typeof settings?.enableBeta === 'boolean' ? settings.enableBeta : settings?.orgDefaultEnableBeta === true;
  } catch {
    return false;
  }
}

async function fetchManifest(url: string): Promise<Manifest | null> {
  try {
    const signal = AbortSignal.timeout(8_000);
    const response = await hostOutbound.outboundFetch(url, { signal, redirect: 'error', cache: 'no-store' });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      return null;
    }
    const reader = response.body.getReader();
    try {
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MANIFEST_MAX_BYTES) return null;
        chunks.push(value);
      }
      const manifest: unknown = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
      return manifest && typeof manifest === 'object' && !Array.isArray(manifest) ? manifest as Manifest : null;
    } finally {
      void reader.cancel().catch(() => undefined);
    }
  } catch {
    return null;
  }
}

export function createHostHarnessVersionReader(ports: {
  binaries: Pick<HostHarnessBinaries, 'selectedPath' | 'launchPath' | 'isDisabled'>;
  isRuntimeReady: () => boolean;
  profileDir: string;
  manifestBaseUrl: () => string | undefined;
}) {
  const platformKey = `${process.platform}-${process.arch}`;
  const pending = new Map<string, Promise<Manifest | null>>();
  const currentManifestUrl = () => {
    try {
      const base = ports.manifestBaseUrl();
      if (!base) return null;
      const channel = resolveUpdateChannel(false, readBetaPreference(ports.profileDir));
      const suffix = channel === 'release' ? '' : `-${channel}`;
      return `${base.replace(/\/+$/, '')}/manifest-${platformKey}${suffix}.json`;
    } catch {
      return null;
    }
  };
  const readManifest = (url: string): Promise<Manifest | null> => {
    const existing = pending.get(url);
    if (existing) return existing;
    const request = fetchManifest(url).finally(() => pending.delete(url));
    pending.set(url, request);
    return request;
  };

  return async (kind: AgentBinaryKind, checkLatest: boolean, signal: AbortSignal): Promise<AgentBinaryVersionResult> => {
    if (ports.binaries.isDisabled(kind)) {
      return {
        kind, binaryPath: null, version: null, latestVersion: null,
        updateAvailable: false, latestCheckFailed: false, error: 'engine_disabled',
      };
    }
    let binaryPath: string | null = null;
    if (ports.isRuntimeReady()) {
      if (kind === 'pi') {
        binaryPath = ports.binaries.selectedPath('pi');
      } else {
        try {
          binaryPath = ports.binaries.launchPath(kind);
        } catch {
          binaryPath = null;
        }
      }
    }
    const url = checkLatest ? currentManifestUrl() : null;
    const online = url ? readManifest(url) : null;
    let version: string | null = null;
    let error: string | undefined;
    if (binaryPath) {
      try {
        version = await readBinaryVersionOutput(binaryPath, signal);
      } catch {
        signal.throwIfAborted();
        error = 'version_probe_failed';
      }
    } else {
      error = 'binary_not_ready';
    }
    const fetched = await online;
    const manifest = url && currentManifestUrl() === url ? fetched : null;
    const latestVersion = latestVersionFor(kind, manifest, platformKey);
    return {
      kind, binaryPath, version, latestVersion,
      updateAvailable: isNewerBinaryVersion(version, latestVersion),
      latestCheckFailed: checkLatest && manifest === null,
      ...(error ? { error } : {}),
    };
  };
}

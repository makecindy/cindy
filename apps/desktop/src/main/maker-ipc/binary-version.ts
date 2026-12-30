import { localEngine } from '../agent-binaries/windows-local.js';
import { registerPiKernelIpc } from './pi-kernel.js';
import { ipcMain } from 'electron';

import { createLogger } from '../logger.js';
import {
  getReadyBinaryPath,
  getCachedBinaryStatus,
  isManagedCliDisabled,
  isVettedAgentBinaryPath,
  type AgentBinaryKind,
} from '../agent-binaries/index.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { isDeviceLinkInvoke } from '../device-link/invoke-context.js';
import { readBinaryVersionOutput } from '../agent-binaries/binary-version-probe.js';
import { isNewerBinaryVersion, latestVersionFor, type AgentBinaryVersionResult } from '../agent-binaries/binaryVersionCore.js';
import { fetchManifest, getPlatformKey, type Manifest } from '../manifestService.js';

import { MAKER_INVOKE } from './channels.js';

const log = createLogger('maker-ipc:binary-version');

interface AgentBinaryVersionOptions {
  checkLatest?: boolean;
}

const versionCache = new Map<string, string>();
const inflightProbes = new Map<string, Promise<string>>();

export function clearBinaryVersionCache(): void {
  versionCache.clear();
}

function readBinaryVersionCoalesced(binaryPath: string): Promise<string> {
  const existing = inflightProbes.get(binaryPath);
  if (existing) return existing;
  const probe = readBinaryVersionOutput(binaryPath).finally(() => {
    if (inflightProbes.get(binaryPath) === probe) {
      inflightProbes.delete(binaryPath);
    }
  });
  inflightProbes.set(binaryPath, probe);
  return probe;
}

let latestManifestPromise: Promise<Manifest | null> | null = null;

function getLatestManifest(): Promise<Manifest | null> {
  if (latestManifestPromise) return latestManifestPromise;
  const request = fetchManifest(8_000).catch(() => null);
  latestManifestPromise = request;
  void request.then(
    () => {
      if (latestManifestPromise === request) latestManifestPromise = null;
    },
    () => {
      if (latestManifestPromise === request) latestManifestPromise = null;
    },
  );
  return latestManifestPromise;
}

function parseOptions(value: unknown): AgentBinaryVersionOptions {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object') {
    throwIpcError('INVALID_PARAMS', 'options must be an object');
  }
  const { checkLatest } = value as { checkLatest?: unknown };
  if (checkLatest !== undefined && typeof checkLatest !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'checkLatest must be a boolean');
  }
  return { checkLatest };
}

async function probeLocalVersion(
  agentKind: AgentBinaryKind,
  options?: { bypassCache?: boolean },
  localOverride: ReturnType<typeof localEngine> = localEngine(agentKind),
): Promise<Omit<AgentBinaryVersionResult, 'latestVersion' | 'updateAvailable' | 'latestCheckFailed'>> {
  if (localOverride) return { kind: agentKind, binaryPath: localOverride.binary, version: localOverride.version };
  if (localOverride === null) {
    return { kind: agentKind, binaryPath: null, version: null, error: 'binary_not_ready' };
  }
  const binaryPath = resolveBinaryPath(agentKind);
  if (!binaryPath || !isVettedAgentBinaryPath(agentKind, binaryPath)) {
    return { kind: agentKind, binaryPath: null, version: null, error: 'binary_not_ready' };
  }

  const cached = agentKind === 'pi' || options?.bypassCache ? undefined : versionCache.get(binaryPath);
  if (cached) {
    return { kind: agentKind, binaryPath, version: cached };
  }

  try {
    const version = await readBinaryVersionCoalesced(binaryPath);
    if (agentKind !== 'pi') versionCache.set(binaryPath, version);
    return { kind: agentKind, binaryPath, version };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.warn(`${agentKind} --version failed: ${message}`);
    return { kind: agentKind, binaryPath, version: null, error: message };
  }
}

function isAgentBinaryKind(value: unknown): value is AgentBinaryKind {
  return value === 'claude-code' || value === 'codex' || value === 'pi';
}

function resolveBinaryPath(kind: AgentBinaryKind): string | null {
  const ready = getReadyBinaryPath(kind);
  if (ready) return ready;
  if (kind === 'pi') return null;
  const cached = getCachedBinaryStatus(kind);
  return cached.binaryReady && cached.binaryPath ? cached.binaryPath : null;
}

export function registerMakerBinaryVersionIpc(): void {
  registerPiKernelIpc();
  log.info('registering maker:agent:binary-version IPC handler');

  ipcMain.handle(
    MAKER_INVOKE.AGENT_BINARY_VERSION,
    async (event, agentKind: unknown, rawOptions: unknown): Promise<AgentBinaryVersionResult> => {
      if (!isDeviceLinkInvoke()) assertTrustedAppRendererEvent(event);
      if (!isAgentBinaryKind(agentKind)) {
        throwIpcError('INVALID_PARAMS', 'agentKind required (claude-code | codex | pi)');
      }
      const { checkLatest } = parseOptions(rawOptions);
      if (isManagedCliDisabled(agentKind)) {
        return {
          kind: agentKind,
          binaryPath: null,
          version: null,
          latestVersion: null,
          updateAvailable: false,
          latestCheckFailed: false,
          error: 'engine_disabled',
        };
      }

      const localSelection = localEngine(agentKind);
      if (!checkLatest || localSelection !== undefined) {
        return {
          ...(await probeLocalVersion(agentKind, undefined, localSelection)),
          latestVersion: null,
          updateAvailable: false,
          latestCheckFailed: false,
        };
      }
      const onlineManifest = getLatestManifest();
      const local = await probeLocalVersion(agentKind, { bypassCache: true }, localSelection);
      const manifest = await onlineManifest;
      const latestVersion = latestVersionFor(agentKind, manifest, getPlatformKey());
      return {
        ...local,
        latestVersion,
        updateAvailable: agentKind !== 'pi' && isNewerBinaryVersion(local.version, latestVersion),
        latestCheckFailed: manifest === null,
      };
    },
  );

  log.info('maker:agent:binary-version registered');
}

import fs from 'node:fs/promises';
import {
  pidIsManagedChromeForProfile,
  readManagedProfileOwnerPid,
} from '@cindy/browser-control-runtime';
import type {
  AiVirtualDisplayInfo,
  AiVirtualDisplayRouteResult,
} from '@cindy/device-link';
import { readBrowserBackendSettings } from '../browser-backend-settings-store.desktop';
import { findPortOwnerPids } from '../cindy-brain/portReclaim';
import {
  MANAGED_CDP_PORT,
  managedBrowserGuardIdentity,
} from '../mcp-integrations/browser-managed-config';
import { readCopiedLoginsCdpPort } from '../mcp-integrations/browser-real-profile/snapshot';
import {
  AiVirtualDisplayError,
  type AiVirtualDisplayBackend,
  type AiVirtualDisplayLaunchEnv,
} from './types';
import {
  hasViewableX11WindowForPid,
  type X11WindowProbeParams,
} from './x11WindowProbe';

export interface ManagedBrowserIdentity {
  cdpPort: number;
  cdpHttpUrl: string;
  managedUserDataDir?: string;
  useRealProfile: boolean;
}

export interface BrowserRoutingDeps {
  platform?: NodeJS.Platform;
  getManagedBrowserIdentity?: () => ManagedBrowserIdentity;
  readProfileOwnerPid?: (userDataDir: string) => number | null;
  findPortOwners?: (port: number) => Promise<number[]>;
  verifyManagedChromePid?: (params: {
    pid: number;
    userDataDir: string;
    cdpPort: number;
  }) => boolean;
  readProcessEnv?: (pid: number) => Promise<Record<string, string> | null>;
  verifyX11WindowOnDisplay?: (params: X11WindowProbeParams) => Promise<boolean>;
}

export function resolveDefaultManagedBrowserIdentity(): ManagedBrowserIdentity {
  const useRealProfile = readBrowserBackendSettings().useRealProfile === true;
  const runtimeDir = process.env.XDT_BROWSER_RUNTIME_DIR?.trim() ?? '';
  const rememberedPort =
    useRealProfile && runtimeDir ? readCopiedLoginsCdpPort(runtimeDir) : null;
  const cdpPort = rememberedPort ?? MANAGED_CDP_PORT;
  if (!runtimeDir) {
    return {
      cdpPort,
      cdpHttpUrl: `http://127.0.0.1:${cdpPort}`,
      useRealProfile,
    };
  }
  const guard = managedBrowserGuardIdentity({
    runtimeDir,
    useRealProfile,
    cdpPort,
  });
  return {
    cdpPort,
    cdpHttpUrl: guard.cdpHttpUrl,
    managedUserDataDir: guard.managedUserDataDir,
    useRealProfile,
  };
}

export function parseProcEnviron(raw: Buffer | string): Record<string, string> {
  const text = typeof raw === 'string' ? raw : raw.toString('utf8');
  const env: Record<string, string> = {};
  for (const entry of text.split('\0')) {
    const eq = entry.indexOf('=');
    if (eq <= 0) continue;
    env[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return env;
}

async function defaultReadProcessEnv(pid: number): Promise<Record<string, string> | null> {
  if (process.platform !== 'linux') return null;
  try {
    const raw = await fs.readFile(`/proc/${pid}/environ`);
    return parseProcEnviron(raw);
  } catch {
    return null;
  }
}

export async function resolveManagedBrowserPid(
  identity: ManagedBrowserIdentity,
  deps: Pick<
    BrowserRoutingDeps,
    'readProfileOwnerPid' | 'findPortOwners' | 'verifyManagedChromePid'
  > = {},
): Promise<number | null> {
  const userDataDir = identity.managedUserDataDir?.trim();
  if (!userDataDir) {
    return null;
  }

  const readOwner = deps.readProfileOwnerPid ?? readManagedProfileOwnerPid;
  const findOwners = deps.findPortOwners ?? findPortOwnerPids;
  const verifyPid = deps.verifyManagedChromePid ?? pidIsManagedChromeForProfile;

  const isVerified = (pid: number): boolean => {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    try {
      return verifyPid({
        pid,
        userDataDir,
        cdpPort: identity.cdpPort,
      });
    } catch {
      return false;
    }
  };

  const ownerPid = readOwner(userDataDir);
  if (typeof ownerPid === 'number' && isVerified(ownerPid)) {
    return ownerPid;
  }

  const portPids = await findOwners(identity.cdpPort).catch(() => []);
  for (const candidate of portPids) {
    if (isVerified(candidate)) return candidate;
  }
  return null;
}

export async function routeManagedBrowserToVirtualDisplay(
  display: AiVirtualDisplayInfo,
  launchEnv: AiVirtualDisplayLaunchEnv | null,
  backend: Pick<AiVirtualDisplayBackend, 'routeWindow'>,
  deps: BrowserRoutingDeps = {},
  assertAuthorized?: () => void,
): Promise<AiVirtualDisplayRouteResult> {
  assertAuthorized?.();
  const identity = (deps.getManagedBrowserIdentity ?? resolveDefaultManagedBrowserIdentity)();
  const pid = await resolveManagedBrowserPid(identity, deps);
  assertAuthorized?.();

  if (display.x11Display) {
    if (!pid) {
      return {
        moved: false,
        target: 'browser',
        displayId: display.displayId,
        focusPreserved: true,
        x11Display: display.x11Display,
        detail: `No managed browser is currently running. Future Browser Use launches on this host will automatically receive DISPLAY=${display.x11Display} and the matching XAUTHORITY while this AI virtual display is active.`,
      };
    }

    if (!launchEnv?.XAUTHORITY) {
      return {
        moved: false,
        target: 'browser',
        displayId: display.displayId,
        focusPreserved: true,
        x11Display: display.x11Display,
        detail: `Managed Xvfb display ${display.x11Display} is missing its isolated Xauthority cookie; refusing to verify browser window ownership.`,
      };
    }

    const readEnv = deps.readProcessEnv ?? defaultReadProcessEnv;
    const procEnv = await readEnv(pid);
    assertAuthorized?.();

    const hasExplicitDisplayMismatch =
      Boolean(procEnv?.DISPLAY) && procEnv!.DISPLAY !== display.x11Display;
    const hasExplicitXauthMismatch =
      Boolean(procEnv?.XAUTHORITY) && procEnv!.XAUTHORITY !== launchEnv.XAUTHORITY;

    if (hasExplicitDisplayMismatch || hasExplicitXauthMismatch) {
      return {
        moved: false,
        target: 'browser',
        displayId: display.displayId,
        focusPreserved: true,
        x11Display: display.x11Display,
        detail: `Managed browser (pid ${pid}) is running on another display and cannot be live-migrated to Xvfb ${display.x11Display}. Stop and restart Browser Use so Cindy launches it onto this AI virtual display with DISPLAY and XAUTHORITY automatically configured.`,
      };
    }

    const verifyWindow = deps.verifyX11WindowOnDisplay ?? hasViewableX11WindowForPid;
    const hasWindow = await verifyWindow({
      display: display.x11Display,
      xauthority: launchEnv.XAUTHORITY,
      pid,
      ...(launchEnv.serverPid !== undefined ? { expectedServerPid: launchEnv.serverPid } : {}),
      ...(launchEnv.peerCredPythonPath ? { pythonPath: launchEnv.peerCredPythonPath } : {}),
    });
    assertAuthorized?.();

    if (hasWindow) {
      return {
        moved: true,
        target: 'browser',
        displayId: display.displayId,
        focusPreserved: true,
        x11Display: display.x11Display,
        detail: `Verified managed browser (pid ${pid}) has an active window on AI virtual display ${display.x11Display}.`,
      };
    }

    const envMatches =
      procEnv?.DISPLAY === display.x11Display && procEnv?.XAUTHORITY === launchEnv.XAUTHORITY;
    return {
      moved: false,
      target: 'browser',
      displayId: display.displayId,
      focusPreserved: true,
      x11Display: display.x11Display,
      detail: envMatches
        ? `Managed browser (pid ${pid}) is configured for ${display.x11Display}, but no viewable X11 window for this browser was found on the virtual display yet.`
        : `No viewable X11 window for managed browser (pid ${pid}) was found on Xvfb ${display.x11Display}. Open a page or restart Browser Use if it is running on another display.`,
    };
  }

  if (!backend.routeWindow) {
    throw new AiVirtualDisplayError(
      'VIRTUAL_DISPLAY_ROUTE_FAILED',
      'Current AI virtual display backend does not support moving the browser window.',
    );
  }

  if (!pid) {
    throw new AiVirtualDisplayError(
      'VIRTUAL_DISPLAY_WINDOW_NOT_FOUND',
      'No verified running Cindy managed browser window was found. Start Browser Use first, then move it to the AI virtual display.',
    );
  }

  assertAuthorized?.();
  const moved = await backend.routeWindow({ pid }, assertAuthorized);
  return {
    ...moved,
    target: 'browser',
  };
}

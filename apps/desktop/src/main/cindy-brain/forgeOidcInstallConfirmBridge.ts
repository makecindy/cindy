import { randomUUID } from 'node:crypto';

import type { GhostManifest } from '../../shared/ghost.js';
import { GHOST_CONFIRM_TIMEOUT_MS } from '../../shared/ghost.js';
import { declaredOidcTokenHosts } from './connectionAudienceResolver.js';

export interface ForgeOidcInstallConfirmPush {
  requestId: string;
  ghostId: string;
  ghostName: string;
  hosts: string[];
  purpose?: 'debug';
}

export interface ForgeOidcInstallConfirmFacts {
  ghostId: string;
  ghostName: string;
  hosts: string[];
  purpose?: 'debug';
}

export function forgeInstallOriginForMembership(membershipKind: 'personal' | 'org'): 'agent-forge' {
  void membershipKind;
  return 'agent-forge';
}

export function forgeOidcInstallConfirmFacts(
  manifest: GhostManifest,
  membershipKind: 'personal' | 'org',
  installTarget: 'local' | 'other' = 'other',
): ForgeOidcInstallConfirmFacts | null {
  const hosts = declaredOidcTokenHosts(manifest);
  if (hosts.length === 0) return null;
  if (installTarget === 'local') {
    return membershipKind === 'personal'
      ? { ghostId: manifest.id, ghostName: manifest.name, hosts, purpose: 'debug' }
      : null;
  }
  if (membershipKind !== 'org') return null;
  return { ghostId: manifest.id, ghostName: manifest.name, hosts };
}

export type ForgeOidcInstallConfirmOutcome =
  | 'not-needed'
  | 'confirmed'
  | 'cancelled'
  | 'unavailable'
  | 'debug-confirmed'
  | 'debug-declined';

export async function confirmForgeOidcInstall(
  facts: ForgeOidcInstallConfirmFacts | null,
  request: (facts: ForgeOidcInstallConfirmFacts) => Promise<boolean>,
): Promise<ForgeOidcInstallConfirmOutcome> {
  if (!facts) return 'not-needed';
  const debug = facts.purpose === 'debug';
  let confirmed: boolean;
  try {
    confirmed = await request(facts);
  } catch {
    return debug ? 'debug-declined' : 'unavailable';
  }
  if (debug) return confirmed === true ? 'debug-confirmed' : 'debug-declined';
  return confirmed === true ? 'confirmed' : 'cancelled';
}

export interface ForgeOidcInstallConfirmBridgeDeps {
  sendToWindow(payload: ForgeOidcInstallConfirmPush): boolean;
  timeoutMs?: number;
  log?: { warn: (message: string, meta?: Record<string, unknown>) => void };
}

export interface ForgeOidcInstallMainWindowSenderDeps<TWindow> {
  getMainWindow(): TWindow | null;
  isTrustedMainWindow(window: TWindow): boolean;
  send(window: TWindow, payload: ForgeOidcInstallConfirmPush): void;
}

export function createForgeOidcInstallMainWindowSender<TWindow>(
  deps: ForgeOidcInstallMainWindowSenderDeps<TWindow>,
): (payload: ForgeOidcInstallConfirmPush) => boolean {
  return (payload) => {
    const mainWindow = deps.getMainWindow();
    if (!mainWindow || !deps.isTrustedMainWindow(mainWindow)) return false;
    deps.send(mainWindow, payload);
    return true;
  };
}

interface PendingConfirm {
  resolve: (confirmed: boolean) => void;
  timeoutId: ReturnType<typeof setTimeout>;
}

export class ForgeOidcInstallConfirmBridge {
  private readonly pending = new Map<string, PendingConfirm>();

  constructor(private readonly deps: ForgeOidcInstallConfirmBridgeDeps) {}

  request(facts: ForgeOidcInstallConfirmFacts): Promise<boolean> {
    const requestId = randomUUID();
    return new Promise<boolean>((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        this.deps.log?.warn('forge OIDC install confirm timed out', {
          ghostId: facts.ghostId,
          requestId,
        });
        this.settle(requestId, false);
      }, this.deps.timeoutMs ?? GHOST_CONFIRM_TIMEOUT_MS);
      this.pending.set(requestId, { resolve, timeoutId });
      if (!this.deps.sendToWindow({ requestId, ...facts })) {
        this.pending.delete(requestId);
        clearTimeout(timeoutId);
        reject(new Error('没有可挂靠的宿主窗口'));
      }
    });
  }

  resolve(requestId: string, confirmed: unknown): boolean {
    if (!this.pending.has(requestId)) return false;
    this.settle(requestId, confirmed === true);
    return true;
  }

  cancelAll(): void {
    for (const requestId of Array.from(this.pending.keys())) this.settle(requestId, false);
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  private settle(requestId: string, confirmed: boolean): void {
    const entry = this.pending.get(requestId);
    if (!entry) return;
    this.pending.delete(requestId);
    clearTimeout(entry.timeoutId);
    entry.resolve(confirmed);
  }
}

let bridgeSingleton: ForgeOidcInstallConfirmBridge | null = null;

export function initForgeOidcInstallConfirmBridge(
  deps: ForgeOidcInstallConfirmBridgeDeps,
): ForgeOidcInstallConfirmBridge {
  bridgeSingleton = new ForgeOidcInstallConfirmBridge(deps);
  return bridgeSingleton;
}

export function getForgeOidcInstallConfirmBridge(): ForgeOidcInstallConfirmBridge | null {
  return bridgeSingleton;
}

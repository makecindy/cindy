import crypto from 'node:crypto';
import { renameSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { readBoundedFileNoFollowSync } from '../utils/readBoundedFile.js';

import {
  BrowserExtensionBridge,
  type BrowserExtensionBridgeOptions,
  type BrowserExtensionRelayNotice,
} from '../browser-extension/bridge.js';
import {
  createNativeBinding,
  type NativeBinding,
  type NativeBindingOptions,
} from '../browser-extension/native-binding.js';
import { defaultBrowserExtensionPolicy } from '../browser-extension/policy.js';
import {
  ghostInstallApprovalToken,
  type GhostPipeBrowserExtensionResult,
  type InstalledGhost,
} from '../../shared/ghost.js';
import { installedGhostStoragePart } from '../../shared/pluginIdentity.js';
import type { UserBrowserPageControl } from '../mcp-integrations/browser-backend/user-browser-backend.js';

export function mayInstallNativeHost(ghost: InstalledGhost): boolean {
  return ghost.approval.state === 'approved' && ghost.manifest.node !== undefined &&
    ghost.manifest.browserExtension?.nativeHost !== undefined;
}

export function mayProvidePageControl(ghost: InstalledGhost): boolean {
  return ghost.approval.state === 'approved' && ghost.manifest.browserExtension?.pageControl === true;
}

export interface BrowserExtensionSlotDeps {
  isVerifiedOfficial(ghost: InstalledGhost): boolean;
  confirmNativeTakeover?(ghost: InstalledGhost): Promise<boolean>;
  assertAdmission(): void;
  getGhost(id: string): InstalledGhost | null;
  onRelayDelivered?(instanceId: string): void;
  sendToGhost(ghostId: string, payload: unknown): boolean | Promise<boolean>;
  wake?(ghostId: string): Promise<boolean>;
  policyDir(): string;
  ownerScopeKey(): string;
  onOpenTask?(taskId: string): boolean | Promise<boolean>;
  createBridge?(options: BrowserExtensionBridgeOptions): BrowserExtensionBridge;
  createNativeBinding?(options: NativeBindingOptions): NativeBinding;
  now?(): number;
  log?: {
    info: (msg: string, meta?: Record<string, unknown>) => void;
    warn: (msg: string, meta?: Record<string, unknown>) => void;
  };
}

interface Entry {
  instanceId: string;
  signature: string;
  ghost: InstalledGhost;
  bridge: BrowserExtensionBridge;
  native: NativeBinding | null;
  ready: Promise<void>;
  closing: boolean;
  saved: SavedBrowserExtensionState;
  nativeRetryAt?: number;
  nativeFailures?: number;
  nativeRetryBlocked?: boolean;
  nativeFailureReason?: string;
  nativeRetry?: Promise<unknown>;
  nativeRetryTimer?: ReturnType<typeof setTimeout>;
  startFailed?: true;
  source: string;
  writes: Promise<void>;
  cacheDir: string;
}

interface SavedBrowserExtensionState {
  trustedClients?: unknown[];
  launchHint?: unknown;
  unstamped?: true;
}

function fail(
  errorCode: Extract<GhostPipeBrowserExtensionResult, { ok: false }>['errorCode'],
  message: string,
): GhostPipeBrowserExtensionResult {
  return { ok: false, errorCode, message };
}

function packageSource(ghost: InstalledGhost): string {
  return JSON.stringify([ghost.publishingSource ?? null, ghost.namespace ?? null]);
}

function entrySignature(ghost: InstalledGhost, ownerScopeKey: string): string {
  return JSON.stringify([
    ownerScopeKey,
    ghost.dir,
    ghost.manifest.version,
    ghostInstallApprovalToken(ghost.approval),
    ghost.manifest.browserExtension,
    packageSource(ghost),
  ]);
}

export class GhostBrowserExtensionSlot {
  private readonly entries = new Map<string, Entry>();
  private readonly stopping = new Map<string, Promise<void>>();
  private disposed = false;
  private roster: InstalledGhost[] = [];
  private readonly updating = new Set<string>();
  private inFlightRequests = 0;
  private startingCount = 0;
  private pendingWrites = 0;

  constructor(private readonly deps: BrowserExtensionSlotDeps) {}

  inFlightCount(): number {
    let count = this.inFlightRequests + this.startingCount + this.pendingWrites + this.stopping.size + this.updating.size;
    for (const entry of this.entries.values()) {
      if (entry.nativeRetry) count += 1;
      count += entry.bridge.activeOperationCount();
    }
    return count;
  }

  reconcile(ghosts: InstalledGhost[]): void {
    if (this.disposed) return;
    this.roster = ghosts;
    const ownerScopeKey = this.deps.ownerScopeKey();
    const wanted = new Map<string, InstalledGhost>();
    for (const ghost of ghosts) {
      if (!ghost.enabled || ghost.approval.state !== 'approved' || !ghost.manifest.browserExtension) continue;
      wanted.set(installedGhostStoragePart(ghost), ghost);
    }
    for (const [instanceId, entry] of this.entries) {
      const ghost = wanted.get(instanceId);
      if (ghost && this.updating.has(instanceId) && entry.cacheDir === this.deps.policyDir()) continue;
      if (!ghost || entrySignature(ghost, ownerScopeKey) !== entry.signature)
        void this.stop(instanceId);
    }
    for (const [instanceId, ghost] of wanted) {
      if (!this.updating.has(instanceId) && !this.entries.has(instanceId)) this.start(instanceId, ghost, ownerScopeKey);
    }
  }

  async prepareUpdate(instanceId: string): Promise<() => void> {
    const entry = this.entries.get(instanceId);
    if (!entry && !this.deps.getGhost(instanceId)?.manifest.browserExtension) return () => undefined;
    this.updating.add(instanceId);
    if (entry) {
      clearTimeout(entry.nativeRetryTimer);
      entry.nativeRetryTimer = undefined;
    }
    const resume = entry?.bridge.pauseForUpdate();
    try {
      await resume?.settled;
      if (entry && this.entries.get(instanceId) === entry) await this.stop(instanceId);
    } catch (error) {
      this.updating.delete(instanceId);
      resume?.release();
      if (entry?.native && (entry.nativeRetryAt !== undefined || entry.native.status() === 'unavailable'))
        this.scheduleNativeRetry(entry);
      throw error;
    }
    return () => {
      this.updating.delete(instanceId);
      resume?.release();
    };
  }

  getPageControlUnavailableReason(): 'plugin-missing' | 'plugin-updating' | 'plugin-selection-required' {
    if (this.updating.size) return 'plugin-updating';
    return this.roster.some(ghost => ghost.enabled && mayProvidePageControl(ghost))
      ? 'plugin-selection-required' : 'plugin-missing';
  }

  private admits(assertAdmission?: () => void): boolean {
    try { this.deps.assertAdmission(); assertAdmission?.(); return true; } catch { return false; }
  }

  private start(instanceId: string, ghost: InstalledGhost, ownerScopeKey: string): void {
    const needs = ghost.manifest.browserExtension!;
    const cacheDir = this.deps.policyDir();
    const verified = this.deps.isVerifiedOfficial(ghost);
    if (needs.nativeHost && !mayInstallNativeHost(ghost))
      this.deps.log?.warn(
        'browser extension native host ignored: the plugin must declare node and have an approved installation',
        {
          instanceId,
          hostName: needs.nativeHost.name,
        },
      );
    const native =
      needs.nativeHost && mayInstallNativeHost(ghost)
        ? (this.deps.createNativeBinding ?? createNativeBinding)({
            hostName: needs.nativeHost.name,
            binaryDir: path.join(ghost.dir, needs.nativeHost.binary),
            ...(verified && ghost.namespace == null && ghost.manifest.id === 'my-browser' ? {} : {
              registrationKey: crypto.createHash('sha256').update(JSON.stringify([
                cacheDir, instanceId, needs.nativeHost.name,
              ])).digest('hex'),
            }),
            confirmTakeover: () => this.deps.confirmNativeTakeover?.(ghost) ?? Promise.resolve(false),
            admit: () => this.deps.assertAdmission(),
            assertCurrent: () => {
              const current = this.deps.getGhost(instanceId);
              if (this.disposed || this.updating.has(instanceId) || !current?.enabled || current.approval.state !== 'approved' ||
                entrySignature(current, this.deps.ownerScopeKey()) !== entrySignature(ghost, ownerScopeKey))
                throw new Error('PLUGIN_CHANGED');
            },
          })
        : null;
    const bridge = (this.deps.createBridge ?? ((options) => new BrowserExtensionBridge(options)))({
      ghostId: ghost.manifest.id,
      installedVersion: ghost.manifest.version,
      extensionIds: needs.extensionIds,
      onLaunchHintChanged: launchHint => {
        if (this.isLive(entry) && this.admits() && mayProvidePageControl(entry.ghost)) {
          void this.persist(entry, { launchHint });
        }
      },
      ...(native ? { nativeToken: native.token } : {}),
      onRelay: (notice) => void this.relay(instanceId, notice),
      ...(this.deps.onOpenTask ? { onOpenTask: (taskId) => this.deps.onOpenTask!(taskId) } : {}),
      ...(this.deps.now ? { now: this.deps.now } : {}),
      ...(this.deps.log ? { log: this.deps.log } : {}),
    });
    const entry: Entry = {
      instanceId,
      signature: entrySignature(ghost, ownerScopeKey),
      ghost,
      bridge,
      native,
      ready: Promise.resolve(),
      closing: false,
      saved: {},
      source: packageSource(ghost),
      writes: Promise.resolve(),
      cacheDir,
    };
    const previous = this.stopping.get(instanceId);
    this.startingCount += 1;
    entry.ready = (async () => {
      await previous?.catch(() => undefined);
      let saved = await this.readSaved(cacheDir, instanceId, entry.source);
      if (saved?.unstamped && !verified) saved = null;
      if (saved?.unstamped) void this.persist(entry, { trustedClients: saved.trustedClients });
      if (saved) {
        entry.saved = saved;
        try {
          if (saved.trustedClients) bridge.setTrustedClients(saved.trustedClients);
          if (saved.launchHint && !saved.unstamped) bridge.restoreLaunchHint(saved.launchHint);
        } catch (err) {
          this.deps.log?.warn('browser extension saved pairings rejected', {
            instanceId,
            error: errorText(err),
          });
        }
      }
      await bridge.start();
      if (!saved?.trustedClients) void this.requestPairings(instanceId);
      if (native) {
        const installed = await native.install(bridge.listeningPort, needs.extensionIds);
        this.nativeInstallFinished(entry, installed);
      }
      this.deps.log?.info('browser extension bridge ready', {
        instanceId,
        port: bridge.listeningPort,
        pageControl: needs.pageControl === true,
      });
    })().catch((err) => {
      entry.startFailed = true;
      this.deps.log?.warn('browser extension bridge failed to start', {
        instanceId,
        error: errorText(err),
      });
    }).finally(() => {
      this.startingCount -= 1;
    });
    this.entries.set(instanceId, entry);
  }

  private rebuild(failed: Entry): void {
    const { instanceId, ghost } = failed;
    if (this.disposed || this.entries.get(instanceId) !== failed) return;
    const ownerScopeKey = this.deps.ownerScopeKey();
    void this.stop(instanceId).then(() => {
      if (!this.disposed && !this.entries.has(instanceId))
        this.start(instanceId, ghost, ownerScopeKey);
    });
  }

  private nativeInstallFinished(entry: Entry, result: Awaited<ReturnType<NativeBinding['install']>>): void {
    clearTimeout(entry.nativeRetryTimer);
    entry.nativeRetryTimer = undefined;
    if (!result.ok && result.reason === 'ADMISSION_REFUSED') {
      entry.nativeRetryBlocked = false;
      entry.nativeRetryAt = (this.deps.now ?? Date.now)() + 30_000;
      this.scheduleNativeRetry(entry);
      return;
    }
    if (result.ok) {
      if (entry.nativeFailureReason)
        this.deps.log?.info('browser extension native binding restored', { instanceId: entry.instanceId });
      entry.nativeFailures = 0;
      entry.nativeRetryAt = undefined;
      entry.nativeRetryBlocked = false;
      entry.nativeFailureReason = undefined;
      return;
    }
    entry.nativeRetryBlocked = ['NATIVE_HOST_IN_USE', 'NATIVE_PATH_UNSAFE', 'NATIVE_BINARY_MISSING']
      .includes(result.reason);
    if (entry.nativeFailureReason !== result.reason) {
      this.deps.log?.warn('browser extension native binding unavailable', {
        instanceId: entry.instanceId, reason: result.reason, retryBlocked: entry.nativeRetryBlocked,
      });
      entry.nativeFailureReason = result.reason;
    }
    const delays = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000];
    const attempt = entry.nativeFailures ?? 0;
    entry.nativeFailures = Math.min(attempt + 1, delays.length);
    entry.nativeRetryAt = (this.deps.now ?? Date.now)() + delays[Math.min(attempt, delays.length - 1)];
    this.scheduleNativeRetry(entry);
  }

  private scheduleNativeRetry(entry: Entry): void {
    if (!this.isLive(entry) || this.updating.has(entry.instanceId) || entry.nativeRetryBlocked || entry.nativeRetryTimer) return;
    entry.nativeRetryTimer = setTimeout(() => {
      entry.nativeRetryTimer = undefined;
      void this.retryNative(entry);
    }, Math.max(0, (entry.nativeRetryAt ?? 0) - (this.deps.now ?? Date.now)()));
    entry.nativeRetryTimer.unref?.();
  }

  private async retryNative(entry: Entry): Promise<void> {
    if (!this.isLive(entry) || this.updating.has(entry.instanceId) || !entry.native) return;
    if (entry.nativeRetry) {
      await entry.nativeRetry;
      return;
    }
    if (entry.nativeRetryBlocked || (entry.nativeRetryAt === undefined && entry.native.status() !== 'unavailable')) return;
    const now = (this.deps.now ?? Date.now)();
    if (now < (entry.nativeRetryAt ?? 0)) {
      this.scheduleNativeRetry(entry);
      return;
    }
    clearTimeout(entry.nativeRetryTimer);
    entry.nativeRetryTimer = undefined;
    const retry = Promise.resolve().then(() => {
      if (!this.isLive(entry) || this.updating.has(entry.instanceId)) return;
      return entry.native!.install(
        entry.bridge.listeningPort, entry.ghost.manifest.browserExtension!.extensionIds,
      );
    }).then(result => {
      if (result) this.nativeInstallFinished(entry, result);
    }).catch(err => {
      this.nativeInstallFinished(entry, { ok: false, error: 'NATIVE_BINDING_UNAVAILABLE', reason: 'INSTALL_FAILED' });
      this.deps.log?.warn('browser extension native binding retry failed', {
        instanceId: entry.instanceId, error: errorText(err),
      });
    });
    entry.nativeRetry = retry;
    try {
      await retry;
    } finally {
      if (entry.nativeRetry === retry) entry.nativeRetry = undefined;
    }
  }

  private stop(instanceId: string): Promise<void> {
    const entry = this.entries.get(instanceId);
    if (!entry || entry.closing) return this.stopping.get(instanceId) ?? Promise.resolve();
    entry.closing = true;
    clearTimeout(entry.nativeRetryTimer);
    entry.nativeRetryTimer = undefined;
    this.entries.delete(instanceId);
    const stopped = (async () => {
      await entry.bridge.close();
      await entry.ready;
      await entry.nativeRetry?.catch(() => undefined);
      await entry.bridge.close();
      await entry.native?.close();
      await entry.writes;
      this.deps.log?.info('browser extension bridge stopped', { instanceId });
    })().finally(() => {
      if (this.stopping.get(instanceId) === stopped) this.stopping.delete(instanceId);
    });
    this.stopping.set(instanceId, stopped);
    return stopped;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await Promise.all([...this.entries.keys()].map((id) => this.stop(id)));
    await Promise.all(this.stopping.values());
  }

  private async relay(instanceId: string, notice: BrowserExtensionRelayNotice): Promise<void> {
    this.inFlightRequests += 1;
    try {
      await this.runRelay(instanceId, notice);
    } finally {
      this.inFlightRequests -= 1;
    }
  }

  private async runRelay(instanceId: string, notice: BrowserExtensionRelayNotice): Promise<void> {
    const entry = this.entries.get(instanceId);
    if (!entry) return;
    const payload = {
      type: 'event',
      name: 'browser-extension-relay',
      id: notice.id,
      clientId: notice.clientId,
      request: notice.request,
      ts: (this.deps.now ?? Date.now)(),
    };
    const stillLive = () => {
      if (this.isLive(entry)) return true;
      entry.bridge.relayResult(notice.id, { ok: false, error: 'BRIDGE_STOPPED' });
      return false;
    };
    if (!stillLive()) return;
    let delivered = false;
    try {
      delivered = await this.deps.sendToGhost(instanceId, payload);
      if (!stillLive()) return;
      if (!delivered && this.deps.wake) {
        let awake = false;
        try { awake = await this.deps.wake(instanceId); }
        catch (err) {
          this.deps.log?.warn('browser extension relay wake failed', {
            instanceId, error: errorText(err),
          });
        }
        if (!stillLive()) return;
        if (awake) delivered = await this.deps.sendToGhost(instanceId, payload);
      }
    } catch {
      if (!stillLive()) return;
      entry.bridge.relayResult(notice.id, { ok: false, error: 'PLUGIN_DELIVERY_UNKNOWN' });
      return;
    }
    if (!stillLive()) return;
    if (delivered) {
      try { this.deps.onRelayDelivered?.(instanceId); } catch { }
    }
    if (delivered)
      this.deps.log?.info('browser extension relay delivered to plugin', {
        instanceId,
        id: notice.id,
      });
    if (!delivered) {
      this.deps.log?.warn('browser extension relay undeliverable; plugin logic page offline', {
        instanceId,
        id: notice.id,
      });
      entry.bridge.relayResult(notice.id, { ok: false, error: 'PLUGIN_UNAVAILABLE' });
    }
  }

  private entryFor(
    ghostId: string,
  ): { ok: true; entry: Entry } | { ok: false; result: GhostPipeBrowserExtensionResult } {
    const ghost = this.deps.getGhost(ghostId);
    if (ghost && this.updating.has(installedGhostStoragePart(ghost)))
      return { ok: false, result: fail('HOST_NOT_READY', '浏览器连接正在更新，完成后会自动恢复') };
    if (!ghost?.enabled || ghost.approval.state !== 'approved' || !ghost.manifest.browserExtension) {
      return {
        ok: false,
        result: fail(
          'PERMISSION_DENIED',
          '插件未申请浏览器扩展能力(browserExtension),或当前未启用',
        ),
      };
    }
    const entry = this.entries.get(installedGhostStoragePart(ghost)) ?? this.entries.get(ghostId);
    if (!entry)
      return { ok: false, result: fail('HOST_NOT_READY', '浏览器扩展桥接尚未就绪;稍后重试') };
    return { ok: true, entry };
  }

  async handleRequest(ghostId: string, payload: unknown): Promise<GhostPipeBrowserExtensionResult> {
    this.inFlightRequests += 1;
    try {
      return await this.runHandleRequest(ghostId, payload);
    } finally {
      this.inFlightRequests -= 1;
    }
  }

  private async runHandleRequest(ghostId: string, payload: unknown): Promise<GhostPipeBrowserExtensionResult> {
    const gate = this.entryFor(ghostId);
    if (!gate.ok) return gate.result;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload))
      return fail('INVALID_REQUEST', 'browser-extension-request 载荷必须是对象');
    const req = payload as Record<string, unknown>;
    const { entry } = gate;
    await entry.ready;
    if (entry.closing || this.updating.has(entry.instanceId) || this.entries.get(entry.instanceId) !== entry)
      return fail('HOST_NOT_READY', '浏览器扩展桥接已重建;稍后重试');
    if (entry.startFailed) {
      this.rebuild(entry);
      return fail('HOST_NOT_READY', 'Cindy 正在重新启动浏览器扩展桥接,请稍后重试');
    }
    try {
      switch (req.kind) {
        case 'status': {
          await this.retryNative(entry);
          if (!this.isLive(entry) || this.updating.has(entry.instanceId))
            return fail('HOST_NOT_READY', '浏览器扩展桥接已重建;稍后重试');
          const status = await entry.bridge.status();
          if (!status.ok) return { ...status, errorCode: 'HOST_NOT_READY' };
          const nativeBinding = entry.native?.status() ?? 'unavailable';
          return {
            ...status,
            host: true,
            nativeBinding,
            ...(nativeBinding === 'unavailable' && entry.nativeFailureReason
              ? { nativeBindingReason: entry.nativeFailureReason } : {}),
          };
        }
        case 'act':
          if (
            req.action === 'upload' &&
            req.payload &&
            typeof req.payload === 'object' &&
            'paths' in req.payload
          )
            return fail('INVALID_REQUEST', 'upload by path is not available to plugins');
          if (
            req.action === 'cdp' &&
            entry.ghost.manifest.node === undefined
          )
            return fail(
              'INVALID_REQUEST',
              'raw DevTools commands are not available to this plugin',
            );
          return (await entry.bridge.act(
            req.action,
            req.payload ?? {},
          )) as GhostPipeBrowserExtensionResult;
        case 'setPolicy':
          return entry.bridge.setPolicy() as GhostPipeBrowserExtensionResult;
        case 'setTrustedClients': {
          let applied: { ok: true };
          try {
            applied = entry.bridge.setTrustedClients(req.clients);
          } catch (err) {
            return fail('INVALID_REQUEST', errorText(err));
          }
          await this.persist(entry, {
            trustedClients: Array.isArray(req.clients) ? req.clients : [],
          });
          return applied;
        }
        case 'relayActive':
          if (typeof req.id !== 'string') return fail('INVALID_REQUEST', 'relayActive 需要 id');
          return entry.bridge.relayActive(req.id);
        case 'relayProgress':
          if (typeof req.id !== 'string') return fail('INVALID_REQUEST', 'relayProgress 需要 id');
          return entry.bridge.relayProgress(
            req.id,
            req.progress,
          ) as GhostPipeBrowserExtensionResult;
        case 'relayResult':
          if (typeof req.id !== 'string') return fail('INVALID_REQUEST', 'relayResult 需要 id');
          return entry.bridge.relayResult(req.id, req.result) as GhostPipeBrowserExtensionResult;
        default:
          return fail(
            'INVALID_REQUEST',
            `未知的 browser-extension-request kind ${JSON.stringify(req.kind)}`,
          );
      }
    } catch (err) {
      this.deps.log?.warn('browser extension request failed', {
        ghostId,
        kind: req.kind,
        error: errorText(err),
      });
      return fail('INTERNAL', errorText(err));
    }
  }

  async activate(instanceId: string, assertAdmission?: () => void): Promise<boolean> {
    const admitted = () => this.admits(assertAdmission);
    if (!admitted()) return false;
    const gate = this.entryFor(instanceId);
    if (!gate.ok) return false;
    const { entry } = gate;
    await entry.ready;
    if (entry.closing || this.updating.has(instanceId) || this.entries.get(instanceId) !== entry) return false;
    if (!admitted()) return false;
    if (entry.native) {
      await entry.nativeRetry;
      if (!this.isLive(entry) || this.updating.has(instanceId) || !admitted()) return false;
      clearTimeout(entry.nativeRetryTimer);
      entry.nativeRetryTimer = undefined;
      entry.nativeFailures = 0;
      const install = entry.native.install(entry.bridge.listeningPort,
        entry.ghost.manifest.browserExtension!.extensionIds, { takeover: true, admit: assertAdmission });
      entry.nativeRetry = install;
      try {
        const result = await install;
        this.nativeInstallFinished(entry, result);
        if (!result.ok) return false;
      } finally {
        if (entry.nativeRetry === install) entry.nativeRetry = undefined;
      }
    }
    if (!admitted() || this.updating.has(instanceId) || !this.isLive(entry)) return false;
    if (mayProvidePageControl(entry.ghost)) {
      const file = path.join(entry.cacheDir, '.page-control.json');
      const temp = file + '.' + crypto.randomUUID() + '.tmp';
      let committed = false;
      try {
        await fs.mkdir(entry.cacheDir, { recursive: true, mode: 0o700 });
        if (!admitted() || !this.isLive(entry)) return false;
        await fs.writeFile(temp, JSON.stringify({ instanceId, source: entry.source }), { mode: 0o600 });
        if (!this.isLive(entry) || this.updating.has(instanceId) || this.deps.policyDir() !== entry.cacheDir) return false;
        if (!admitted()) return false;
        renameSync(temp, file);
        committed = true;
      } finally {
        if (!committed) await fs.rm(temp, { force: true });
      }
    }
    return true;
  }

  getPageControl(): UserBrowserPageControl | null {
    const candidates = [...this.entries.values()].filter(entry => !entry.closing &&
      !this.updating.has(entry.instanceId) &&
      mayProvidePageControl(entry.ghost));
    let selected: Entry | undefined;
    try {
      const choice = JSON.parse(readBoundedFileNoFollowSync(path.join(this.deps.policyDir(), '.page-control.json'), 8192)?.toString('utf8') ?? '') as {
        instanceId?: unknown; source?: unknown;
      };
      selected = candidates.find(entry => entry.instanceId === choice.instanceId && entry.source === choice.source);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
      const updatingIds = new Set<string>();
      const pool: InstalledGhost[] = candidates.map(entry => entry.ghost);
      for (const ghost of this.roster) {
        const id = installedGhostStoragePart(ghost);
        if (this.updating.has(id) && ghost.enabled && mayProvidePageControl(ghost) &&
          !candidates.some(entry => entry.instanceId === id)) {
          updatingIds.add(id);
          pool.push(ghost);
        }
      }
      const legacy = pool.length === 1 ? pool[0] : pool.find(ghost =>
        ghost.manifest.id === 'my-browser' && ghost.namespace == null && this.deps.isVerifiedOfficial(ghost));
      if (legacy && updatingIds.has(installedGhostStoragePart(legacy))) return null;
      selected = legacy && candidates.find(entry => entry.ghost === legacy);
    }
    return selected ? { bridge: selected.bridge, ghostId: selected.ghost.manifest.id,
      instanceId: selected.instanceId, pluginName: selected.ghost.manifest.name } : null;
  }

  private policyFile(cacheDir: string, instanceId: string): string {
    return path.join(cacheDir, encodeURIComponent(instanceId) + '.json');
  }

  private async readSaved(
    cacheDir: string,
    instanceId: string,
    source: string,
  ): Promise<SavedBrowserExtensionState | null> {
    try {
      const raw = JSON.parse(await fs.readFile(this.policyFile(cacheDir, instanceId), 'utf8')) as {
        version?: unknown;
        source?: unknown;
        trustedClients?: unknown;
        launchHint?: unknown;
      };
      if (raw?.version !== 1) return null;
      if (raw.source !== undefined && raw.source !== source) {
        this.deps.log?.warn(
          'browser extension pairings ignored: the package came from another source',
          {
            instanceId,
          },
        );
        return null;
      }
      return {
        ...(Array.isArray(raw.trustedClients) ? { trustedClients: raw.trustedClients } : {}),
        ...(raw.source === source && raw.launchHint ? { launchHint: raw.launchHint } : {}),
        ...(raw.source === undefined ? { unstamped: true as const } : {}),
      };
    } catch {
      return null;
    }
  }

  private persist(entry: Entry, change: Partial<SavedBrowserExtensionState>): Promise<void> {
    entry.saved = { ...entry.saved, ...change };
    const snapshot = entry.saved;
    this.pendingWrites += 1;
    entry.writes = entry.writes.then(async () => {
      try {
        await this.writeSaved(entry.cacheDir, entry.instanceId, entry.source, snapshot);
      } finally {
        this.pendingWrites -= 1;
      }
    });
    return entry.writes;
  }

  private async writeSaved(
    cacheDir: string,
    instanceId: string,
    source: string,
    saved: SavedBrowserExtensionState,
  ): Promise<void> {
    const file = this.policyFile(cacheDir, instanceId);
    const tmp = `${file}.${crypto.randomUUID()}.tmp`;
    try {
      if (!this.admits()) return;
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      if (!this.admits() || this.deps.policyDir() !== cacheDir) return;
      await fs.writeFile(
        tmp,
        JSON.stringify({ version: 1, source, trustedClients: saved.trustedClients, launchHint: saved.launchHint }),
        { mode: 0o600 },
      );
      if (!this.admits() || this.deps.policyDir() !== cacheDir) { await fs.rm(tmp, { force: true }); return; }
      await fs.rename(tmp, file);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
      this.deps.log?.warn('browser extension pairings not persisted', {
        instanceId,
        error: errorText(err),
      });
    }
  }

  private isLive(entry: Entry): boolean {
    const ghost = this.deps.getGhost(entry.instanceId);
    return !this.disposed && !entry.closing && this.entries.get(entry.instanceId) === entry &&
      ghost?.enabled === true && entry.signature === entrySignature(ghost, this.deps.ownerScopeKey());
  }

  private async requestPairings(instanceId: string): Promise<void> {
    const entry = this.entries.get(instanceId);
    if (!entry || !this.isLive(entry)) return;
    const payload = { type: 'event', name: 'browser-extension-policy-request' };
    try {
      if (await this.deps.sendToGhost(instanceId, payload)) return;
      if (!this.isLive(entry)) return;
      if (this.deps.wake && await this.deps.wake(instanceId) && this.isLive(entry))
        await this.deps.sendToGhost(instanceId, payload);
    } catch (err) {
      this.deps.log?.warn('browser extension pairing request failed', {
        instanceId,
        error: errorText(err),
      });
    }
  }

}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export { defaultBrowserExtensionPolicy };

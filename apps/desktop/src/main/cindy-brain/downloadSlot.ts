import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { GHOST_CONFIRM_BODY_MAX_CHARS, GHOST_CONFIRM_BUTTON_MAX_CHARS, ghostNetworkHostMatches, type GhostDownloadConfirmText, type InstalledGhost } from '../../shared/ghost.js';
import type { GhostRuntimeState } from './runtime/GhostRuntime.js';
import type { DownloadOptions, DownloadRequest, DownloadResult } from '../downloader/index.js';
import { DownloadError } from '../downloader/types.js';
import type { createOutboundTransport } from '../maker-host/outbound-fetch.js';
import { PluginDownloadCache } from './downloadCache.js';

const MAX_DOWNLOAD_BYTES = 8 * 1024 ** 3;
const CONFIRMATION_TTL_MS = 5 * 60_000;
const MAX_DOWNLOAD_CONFIRMATIONS = 64;

function declaredArtifactSize(response: Response): { total: number; start: number } | null {
  const encoding = response.headers.get('content-encoding')?.trim().toLowerCase();
  if (encoding && encoding !== 'identity') return null;
  if (response.status === 206) {
    const range = /^bytes (\d+)-\d+\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
    return range ? { total: Number(range[2]), start: Number(range[1]) } : null;
  }
  const length = response.headers.get('content-length')?.trim() ?? '';
  return /^\d+$/.test(length) ? { total: Number(length), start: 0 } : null;
}

function capResponseBody(response: Response, limit: number): Response {
  if (!response.body) return response;
  let seen = 0;
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        seen += chunk.byteLength;
        if (seen > limit)
          controller.error(new DownloadError('SIZE', 'Download exceeds the size the response declared'));
        else controller.enqueue(chunk);
      },
    }),
  );
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export interface PluginDownloadConfirmation {
  ghost: InstalledGhost;
  hostname: string;
  filename: string | null;
  bytes: number | undefined;
  text?: GhostDownloadConfirmText;
}

function downloadConfirmText(body: unknown, confirmText: unknown): GhostDownloadConfirmText {
  const plainText = (value: unknown, max: number, multiline: boolean): value is string =>
    typeof value === 'string' && !!value.trim() && value.length <= max
      && !(multiline ? /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/ : /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u).test(value);
  if (!plainText(body, GHOST_CONFIRM_BODY_MAX_CHARS, true)
      || (confirmText !== undefined && !plainText(confirmText, GHOST_CONFIRM_BUTTON_MAX_CHARS, false))) {
    throw Error('Invalid download confirmation');
  }
  return { body: body.trim(), ...(typeof confirmText === 'string' ? { confirmText: confirmText.trim() } : {}) };
}

function downloadFilename(url: URL): string | null {
  const leaf = url.pathname.split('/').pop();
  if (!leaf) return null;
  let name: string;
  try { name = decodeURIComponent(leaf); } catch { name = leaf; }
  const chars = Array.from(name.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069/\\]/gu, '�'));
  return chars.length > 160 ? chars.slice(0, 135).join('') + '…' + chars.slice(-24).join('') : chars.join('');
}

function downloadIdentity(ghost: InstalledGhost): string {
  return JSON.stringify([ghost.dir, ghost.instanceKey, ghost.manifest.version, ghost.installedPackageSha256,
    ghost.approval, ghost.manifest.network?.hosts, ghost.deferredDownloadHosts]);
}

export interface PluginDownloadDeps {
  guardedFetch: ReturnType<typeof createOutboundTransport>['guardedOutboundFetch'];
  getGhost(id: string): InstalledGhost | null;
  isSharedGuestCall?(id: string, callId?: string): boolean;
  root(id: string): string;
  scope(): string;
  send(id: string, event: unknown): boolean | Promise<boolean> | void;
  download(options: DownloadOptions): Promise<DownloadResult>;
  confirmationUnavailableMessage?(): string;
  confirm?(request: PluginDownloadConfirmation, signal: AbortSignal):
    Promise<import('./ghostConfirmDialogBridge.js').GhostConfirmOutcome>;
}
export class PluginDownloadSlot {
  private stopped = false;
  private inFlightNodeDownloads = 0;
  private cache = new PluginDownloadCache();
  private confirmations = new Map<string, {
    key: string; fingerprint: string; expiresAt: number; current: () => boolean;
  }>();
  private active = new Map<
    string,
    { controller: AbortController; promise: Promise<unknown>; fingerprint: string; kind: 'confirm' | 'start'; confirmationKey: string; current: () => boolean; sharedGuest?: boolean }
  >();
  private logicRuntimeStates = new Map<string, GhostRuntimeState>();
  private logicRuntimeGenerations = new Map<string, number>();
  private unacknowledgedGuestEvents = new Map<string, Map<symbol, { scope: string; runtimeGen: number }>>();
  constructor(private deps: PluginDownloadDeps) {}
  onRuntimeState(id: string, state: GhostRuntimeState): void {
    const prev = this.logicRuntimeStates.get(id);
    this.logicRuntimeStates.set(id, state);
    if (state === 'off' || state === 'crashed' || state === 'fused') {
      this.unacknowledgedGuestEvents.delete(id);
      if (prev !== state) {
        this.logicRuntimeGenerations.set(id, (this.logicRuntimeGenerations.get(id) ?? 0) + 1);
      }
    } else if (state === 'starting' && (prev === undefined || prev === 'off' || prev === 'crashed' || prev === 'fused')) {
      this.unacknowledgedGuestEvents.delete(id);
      this.logicRuntimeGenerations.set(id, (this.logicRuntimeGenerations.get(id) ?? 0) + 1);
    }
  }
  hasPendingSharedGuestWorkFor(id: string): boolean {
    const scope = this.deps.scope();
    const unacked = this.unacknowledgedGuestEvents.get(id);
    if (unacked) {
      const currentGen = this.logicRuntimeGenerations.get(id) ?? 0;
      for (const [token, info] of [...unacked]) {
        if (info.runtimeGen === currentGen && info.scope === scope) return true;
        unacked.delete(token);
      }
      if (unacked.size === 0) this.unacknowledgedGuestEvents.delete(id);
    }
    for (const [key, item] of this.active) {
      if (item.sharedGuest !== true) continue;
      const parts = JSON.parse(key) as [string, string, string];
      if (parts[0] === scope && parts[1] === id && item.current()) return true;
    }
    return false;
  }
  abortAll() {
    this.cache.revokeAll();
    this.confirmations.clear();
    for (const item of this.active.values()) item.controller.abort();
  }
  async stopAndWait() {
    this.stopped = true;
    this.abortAll();
    await Promise.allSettled([...this.active.values()].map((item) => item.promise));
    this.unacknowledgedGuestEvents.clear();
  }
  revokeConfirmations(id: string, scope = this.deps.scope()) {
    for (const [grant, { key }] of this.confirmations) {
      const parts = JSON.parse(key);
      if (parts[0] === scope && parts[1] === id) this.confirmations.delete(grant);
    }
  }
  async removePlugin(id: string, root = this.deps.root(id), scope = this.deps.scope(), assertCurrent?: () => void) {
    this.revokeConfirmations(id, scope);
    const work = [...this.active].filter(([key]) => {
      const parts = JSON.parse(key);
      return parts[0] === scope && parts[1] === id;
    });
    for (const [, item] of work) item.controller.abort();
    await Promise.allSettled(work.map(([, item]) => item.promise));
    this.unacknowledgedGuestEvents.delete(id);
    try {
      const parent = await fs.realpath(path.dirname(root));
      assertCurrent?.();
      await this.cache.removePlugin(path.join(parent, path.basename(root)), assertCurrent);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  activeCount(): number {
    return this.active.size + this.inFlightNodeDownloads;
  }

  async withNodeDownloads(
    id: string,
    payload: Record<string, unknown>,
    run: (payload: unknown) => Promise<unknown>,
    callerActive: () => boolean = () => true,
  ) {
    if (this.stopped || !callerActive())
      return { ok: false, errorCode: 'INVALID_REQUEST', message: '下载服务已停止' };
    if (payload.downloadTokens === undefined) return run(payload);
    this.inFlightNodeDownloads += 1;
    try {
      return await this.runWithNodeDownloads(id, payload, run, callerActive);
    } finally {
      this.inFlightNodeDownloads -= 1;
    }
  }

  private async runWithNodeDownloads(
    id: string,
    payload: Record<string, unknown>,
    run: (payload: unknown) => Promise<unknown>,
    callerActive: () => boolean = () => true,
  ) {
    const releases: Array<() => void> = [];
    try {
      const tokens = payload.downloadTokens;
      if (
        !tokens ||
        typeof tokens !== 'object' ||
        Array.isArray(tokens) ||
        Object.keys(tokens).length > 32
      )
        throw Error('Invalid download receipts');
      if (
        payload.params !== undefined &&
        (!payload.params ||
          typeof payload.params !== 'object' ||
          Array.isArray(payload.params) ||
          Object.hasOwn(payload.params, 'downloads'))
      )
        throw Error('Invalid download params');
      const scope = this.deps.scope(),
        ghost = this.deps.getGhost(id);
      if (!ghost?.enabled || !ghost.manifest.node) throw Error('Plugin unavailable');
      const approval = JSON.stringify(ghost.approval);
      const downloads: Record<string, string> = {};
      for (const [name, token] of Object.entries(tokens)) {
        if (
          !/^[a-zA-Z][a-zA-Z0-9_]{0,127}$/.test(name) ||
          ['constructor', 'prototype', '__proto__'].includes(name) ||
          typeof token !== 'string'
        )
          throw Error('Invalid download receipt');
        const lease = await this.cache.acquire(token, scope, id, approval);
        releases.push(lease.release);
        downloads[name] = lease.path;
      }
      if (
        this.stopped ||
        !callerActive() ||
        this.deps.scope() !== scope ||
        !this.deps.getGhost(id)?.enabled ||
        JSON.stringify(this.deps.getGhost(id)?.approval) !== approval
      )
        throw Error('Plugin changed');
      const { downloadTokens: _tokens, ...request } = payload;
      return await run({
        ...request,
        params: { ...((payload.params as object) ?? {}), downloads },
      });
    } catch {
      return {
        ok: false,
        errorCode: 'INVALID_REQUEST',
        message: '下载凭据已失效，请重新获取文件后重试',
      };
    } finally {
      for (const release of releases) release();
    }
  }
  async handle(
    id: string,
    value: unknown,
    callerActive: () => boolean = () => true,
    inheritedSharedGuest?: boolean,
  ): Promise<unknown> {
    try {
      if (this.stopped) throw Error('Download service stopped');
      if (!value || typeof value !== 'object') throw Error('Invalid download request');
      const p = value as Record<string, unknown>;
      if (typeof p.id !== 'string' || !/^[\w-]{1,100}$/.test(p.id))
        throw Error('Invalid download id');
      const scope = this.deps.scope(),
        key = JSON.stringify([scope, id, p.id]);
      if (p.kind === 'cancel') {
        for (const [grant, entry] of this.confirmations) if (entry.key === key) this.confirmations.delete(grant);
        const item = this.active.get(key);
        item?.controller.abort();
        await item?.promise;
        return { ok: true };
      }
      const artifactFields = ['type', 'kind', 'id', 'url', 'sha256', 'bytes'];
      const kind = p.kind;
      if (kind !== 'start' && kind !== 'confirm' && kind !== 'confirmed-start')
        throw Error('Invalid download request');
      const extraFields = kind === 'confirm' ? ['body', 'confirmText'] : kind === 'confirmed-start' ? ['grant'] : [];
      if (Object.keys(p).some(k => !artifactFields.includes(k) && !extraFields.includes(k)))
        throw Error('Invalid download request');
      if (
        typeof p.url !== 'string' ||
        p.url.length > 8192 ||
        typeof p.sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(p.sha256) ||
        ((kind === 'confirm' || kind === 'confirmed-start' || p.bytes !== undefined) &&
          (!Number.isSafeInteger(p.bytes) ||
            (p.bytes as number) < 1 ||
            (p.bytes as number) > MAX_DOWNLOAD_BYTES))
      )
        throw Error('URL and SHA-256 are required; a given size must be exact (up to 8 GiB)');
      const declaredBytes = p.bytes as number | undefined;
      const ghost = this.deps.getGhost(id);
      const approvedHosts = ghost?.manifest.network?.hosts ?? [];
      const deferredHosts = ghost?.deferredDownloadHosts ?? [];
      if (!ghost?.enabled || !ghost.manifest.node || !(approvedHosts.length || deferredHosts.length))
        throw Error('Download requires node and network.hosts declarations');
      const text = kind === 'confirm' ? downloadConfirmText(p.body, p.confirmText) : undefined;
      const target = new URL(p.url);
      const confirmOnStart = kind === 'start'
        && !approvedHosts.some(host => ghostNetworkHostMatches(host, target.hostname))
        && deferredHosts.includes(target.hostname);
      const requiresDialog = kind === 'confirm' || confirmOnStart;
      const restricted = requiresDialog || kind === 'confirmed-start';
      const approval = JSON.stringify(ghost.approval);
      const identity = downloadIdentity(ghost);
      const current = () => {
        if (this.stopped || !callerActive() || this.deps.scope() !== scope) return false;
        const installed = this.deps.getGhost(id);
        return installed?.enabled === true && downloadIdentity(installed) === identity;
      };
      const validateUrl = (raw: string) => {
        if (!current()) throw Error('Download owner or plugin changed');
        const u = new URL(raw);
        if (
          raw.length > 8192 ||
          /[\u0000-\u0020\u007f]/.test(raw) ||
          u.protocol !== 'https:' ||
          u.port ||
          u.username ||
          u.password ||
          (restricted && u.hostname !== target.hostname) ||
          !(approvedHosts.some(h => ghostNetworkHostMatches(h, u.hostname)) ||
            (restricted && deferredHosts.includes(u.hostname)))
        )
          throw Error('Download URL is outside declared HTTPS hosts');
      };
      validateUrl(p.url);
      const isUrlAllowed = (raw: string) => {
        try {
          validateUrl(raw);
          return true;
        } catch {
          return false;
        }
      };
      const fingerprint = JSON.stringify([p.url, p.sha256, p.bytes]);
      const confirmKey = JSON.stringify(text ?? null);
      const activeKind = kind === 'confirm' ? 'confirm' : 'start';
      if (kind === 'confirmed-start') {
        const token = typeof p.grant === 'string' ? p.grant : '';
        const grant = this.confirmations.get(token);
        if (!grant || grant.key !== key || grant.fingerprint !== fingerprint ||
            grant.expiresAt <= Date.now() || !grant.current()) {
          throw Error('下载确认已失效，请重新确认');
        }
        this.confirmations.delete(token);
      }
      const sharedGuest = inheritedSharedGuest === true || this.deps.isSharedGuestCall?.(id) === true;
      const existing = this.active.get(key);
      if (existing) {
        if (kind === 'confirmed-start') throw Error('Download id already in use');
        if (!existing.current()) {
          existing.controller.abort();
          await existing.promise;
          return this.handle(id, value, callerActive, sharedGuest);
        }
        if (existing.kind !== activeKind || existing.fingerprint !== fingerprint || existing.confirmationKey !== confirmKey)
          throw Error('Download id already in use');
        if (sharedGuest) existing.sharedGuest = true;
        return existing.promise;
      }
      if (this.active.size >= 8) throw Error('Too many active downloads');
      const controller = new AbortController();
      let displayedLoaded = 0;
      let size = declaredBytes;
      const emit = (data: Record<string, unknown>) => {
        if (current()) {
          const isGuest = sharedGuest || this.active.get(key)?.sharedGuest === true;
          const state = this.logicRuntimeStates.get(id);
          const runtimeStopped = state === 'off' || state === 'crashed' || state === 'fused';
          const runtimeGen = this.logicRuntimeGenerations.get(id) ?? 0;
          let token: symbol | null = null;
          if (isGuest && !runtimeStopped) {
            token = Symbol('download-guest-event');
            const events = this.unacknowledgedGuestEvents.get(id) ?? new Map<symbol, { scope: string; runtimeGen: number }>();
            events.set(token, { scope, runtimeGen });
            this.unacknowledgedGuestEvents.set(id, events);
          }
          const dropToken = () => {
            if (!token) return;
            const events = this.unacknowledgedGuestEvents.get(id);
            if (events?.delete(token) && events.size === 0) {
              this.unacknowledgedGuestEvents.delete(id);
            }
          };
          let delivery: boolean | Promise<boolean> | void;
          try {
            delivery = this.deps.send(id, {
              type: 'event',
              name: 'download-progress',
              data: { id: p.id, ...data },
            });
          } catch (error) {
            dropToken();
            throw error;
          }
          if (delivery === false) {
            dropToken();
          } else if (delivery && typeof (delivery as Promise<boolean>).then === 'function') {
            void (delivery as Promise<boolean>).then(
              (accepted) => {
                if (accepted === false) dropToken();
              },
              () => {
                dropToken();
              },
            );
          }
        }
      };
      const promise = (async () => {
        if (requiresDialog) {
          const watch = setInterval(() => {
            if (!current()) controller.abort();
          }, 250);
          let outcome: import('./ghostConfirmDialogBridge.js').GhostConfirmOutcome;
          try {
            const confirm = this.deps.confirm;
            if (!confirm) throw Error('Download confirmation is unavailable');
            outcome = await confirm({
              ghost, hostname: target.hostname, filename: downloadFilename(target), bytes: declaredBytes, text,
            }, controller.signal);
          } catch {
            if (!callerActive() || controller.signal.aborted) {
              if (confirmOnStart) emit({ phase: 'cancelled' });
              return { ok: false, cancelled: true, message: '下载已取消' };
            }
            if (confirmOnStart) emit({ phase: 'failed' });
            return { ok: false, message: this.deps.confirmationUnavailableMessage?.() ?? 'Download confirmation is unavailable' };
          } finally {
            clearInterval(watch);
          }
          if (!callerActive()) return { ok: false, cancelled: true, message: '下载已取消' };
          if (outcome === 'timed-out') {
            if (confirmOnStart) emit({ phase: 'failed' });
            return { ok: false, message: '下载确认超时' };
          }
          if (kind === 'confirm' && (outcome === 'interrupted' || controller.signal.aborted || !current())) {
            return { ok: false, message: '下载确认已失效，请重新确认' };
          }
          if (outcome !== 'confirmed' || controller.signal.aborted) {
            if (confirmOnStart) emit({ phase: 'cancelled' });
            return { ok: false, cancelled: true, message: '下载已取消' };
          }
          if (!current()) throw Error('Download owner or plugin changed');
          if (kind === 'confirm') {
            const now = Date.now();
            for (const [grant, entry] of this.confirmations) {
              if (entry.expiresAt <= now || !entry.current()) this.confirmations.delete(grant);
            }
            if (this.confirmations.size >= MAX_DOWNLOAD_CONFIRMATIONS) throw Error('Too many download confirmations');
            const grant = randomUUID();
            this.confirmations.set(grant, { key, fingerprint, expiresAt: now + CONFIRMATION_TTL_MS, current });
            return { ok: true, grant };
          }
        }
        const suppliedRoot = this.deps.root(id);
        await fs.mkdir(path.dirname(suppliedRoot), { recursive: true });
        const root = path.join(
            await fs.realpath(path.dirname(suppliedRoot)),
            path.basename(suppliedRoot),
          ),
          dir = path.join(
            root,
            createHash('sha256')
              .update(JSON.stringify([scope, p.id, fingerprint]))
              .digest('hex'),
          );
        await this.cache.reserve(path.dirname(root), dir, declaredBytes ?? 0);
        try {
          if ((await fs.realpath(dir)) !== path.resolve(dir))
            throw Error('Download cache must not contain symbolic links');
          const targetPath = path.join(dir, 'artifact');
          for (const file of [targetPath, targetPath + '.part', targetPath + '.meta.json']) {
            try {
              if (!(await fs.lstat(file)).isFile()) throw Error('Unsafe download cache entry');
            } catch (e) {
              if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
            }
          }
          if (!current() || controller.signal.aborted) throw Error('Download cancelled');
          emit({
            phase: 'queued',
            loaded: 0,
            ...(declaredBytes === undefined ? {} : { total: declaredBytes }),
            speedBps: 0,
          });
          const watch = setInterval(() => {
            if (!current()) controller.abort();
          }, 250);
          const reserveReplacement = async (bytes: number) => {
            try {
              await this.cache.reserve(path.dirname(root), dir, bytes, true);
            } catch {
              throw new DownloadError('SIZE', 'Download cache cannot reserve replacement space');
            }
          };
          const request: DownloadRequest = async (url, init) => {
            controller.signal.throwIfAborted();
            if (size !== undefined) await reserveReplacement(size);
            const sent = await this.deps.guardedFetch(url, { ...init, credentials: 'omit' }, () => {
              controller.signal.throwIfAborted();
              if (!isUrlAllowed(url))
                throw new DownloadError('URL_POLICY', 'Download URL is not allowed');
            });
            const status = sent.response.status;
            if (declaredBytes !== undefined || (status !== 200 && status !== 206)) return sent;
            try {
              const declared = declaredArtifactSize(sent.response);
              if (
                declared === null ||
                declared.total < 1 ||
                declared.total > MAX_DOWNLOAD_BYTES ||
                declared.start >= declared.total ||
                (size !== undefined && declared.total !== size)
              )
                throw new DownloadError('SIZE', 'Download response does not declare a usable size');
              if (size === undefined) {
                await reserveReplacement(declared.total);
                size = declared.total;
              }
              return {
                ...sent,
                response: capResponseBody(sent.response, declared.total - declared.start),
              };
            } catch (error) {
              await sent.response.body?.cancel().catch(() => {});
              await sent.release?.();
              throw error;
            }
          };
          try {
            const result = await this.deps.download({
              url: p.url as string,
              targetPath,
              sha256: p.sha256 as string,
              expectedSize: declaredBytes,
              maxBytes: declaredBytes ?? MAX_DOWNLOAD_BYTES,
              timeout: { totalMs: 2 * 60 * 60 * 1000 },
              isUrlAllowed,
              request,
              signal: controller.signal,
              logger: { debug() {}, info() {}, warn() {}, error() {} },
              onProgress: (e) => {
                const total = size ?? e.total;
                displayedLoaded = Math.max(displayedLoaded, Math.min(e.loaded, total ?? e.loaded));
                emit({
                  phase: 'downloading',
                  ...e,
                  loaded: displayedLoaded,
                  total,
                  percent: total ? (displayedLoaded / total) * 100 : null,
                });
              },
              onVerifying: () =>
                emit({
                  phase: 'verifying',
                  ...(size === undefined ? {} : { loaded: size, total: size }),
                  speedBps: 0,
                }),
              onRetry: (e) => emit({ phase: 'retrying', attempt: e.attempt, delayMs: e.delayMs }),
            });
            if (!current() || controller.signal.aborted) throw Error('Download cancelled');
            const expectedSize = declaredBytes ?? (result.fromCache ? undefined : size);
            if (expectedSize !== undefined && result.size !== expectedSize)
              throw Error('Downloaded size mismatch');
            const token = await this.cache.issue(dir, scope, id, approval);
            if (!current() || controller.signal.aborted) throw Error('Plugin changed');
            emit({
              phase: 'completed',
              loaded: result.size,
              total: result.size,
              speedBps: 0,
              fromCache: result.fromCache,
            });
            return {
              ok: true,
              token,
              bytes: result.size,
              sha256: result.sha256,
              fromCache: result.fromCache,
            };
          } finally {
            clearInterval(watch);
          }
        } finally {
          this.cache.release(dir);
        }
      })()
        .catch(() => {
          if (kind !== 'confirm') emit({ phase: controller.signal.aborted ? 'cancelled' : 'failed' });
          return {
            ok: false,
            ...(controller.signal.aborted ? { cancelled: true } : {}),
            message: controller.signal.aborted
              ? '下载已取消'
              : '下载失败，请重试（网络、权限或文件校验未通过）',
          };
        })
        .finally(() => this.active.delete(key));
      this.active.set(key, { controller, promise, fingerprint, kind: activeKind, confirmationKey: confirmKey, current, ...(sharedGuest ? { sharedGuest: true } : {}) });
      return promise;
    } catch (e) {
      return { ok: false, message: (e as Error).message };
    }
  }
}

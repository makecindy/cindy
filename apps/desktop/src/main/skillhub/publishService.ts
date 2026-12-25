import { isMissingSkillAudienceRoute, parseSkillAudience, skillAudienceRequest, type SkillAudience } from '../../shared/skillhubAudience.js';
import fs from 'node:fs';
import path from 'node:path';
import matter from 'gray-matter';
import { ServerApiError } from '../serverApiClient';
import { isIpcError } from '../../shared/ipc-errors';
import { publishErrorDetail, serverPublishErrorCode, type SkillhubPublishErrorCode } from '../../shared/skillhubPublishErrors';
import type { SkillhubMarketFetcher } from './marketService';
import { computeFolderHash } from './folderHash';
import { writeSnapshot } from './snapshot';
import { pack } from './zipPacker';
import type { PackResult } from './zipPacker';
import { registryService } from './registry';
import type { SkillhubCatalogScope } from '../../shared/skillhubCatalog';
import type { deriveSkillhubIdentityPolicy } from '../../shared/skillhubIdentityPolicy';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState';

import { createLogger } from '../logger';

const log = createLogger('skillhub:publishService');
export const PACK_TIMEOUT_MS = 45_000;

const publishCommitPaths = {
  legacy: '/api/skills-hub/skills/publish/commit',
  v2: '/api/skills-hub/v2/skills/publish/commit',
  v3: '/api/skills-hub/v3/skills/publish/commit',
};

export function isSkillPublishCommitPath(route: string): boolean {
  return Object.values(publishCommitPaths).includes(route);
}

export interface PublishParams {
  absolutePath: string;
  name: string;
  isFirstPublish: boolean;
  version?: string;
  displayName?: string;
  summary?: string;
  description?: string;
  visibility?: 'PUBLIC' | 'DEPARTMENT_SCOPED' | 'PRIVATE';
  visibleSlugs?: string[];
  audience?: SkillAudience;
  deptTeamSlug?: string;
  teamSlug?: string;
  tags?: string[];
  changelog?: string;
}

export type PublishErrorCode = SkillhubPublishErrorCode;

export type PublishProgressEvent =
  | { phase: 'packing' }
  | { phase: 'init' }
  | { phase: 'uploading' }
  | { phase: 'commit' }
  | { phase: 'done'; name: string; version: string }
  | { phase: 'scan-status'; name: string; version: string; status: string; gates?: ScanGate[] }
  | { phase: 'scan-result'; name: string; version: string; status: string; rejectionReason?: string; gates?: ScanGate[] }
  | { phase: 'failed'; name?: string; errorCode: PublishErrorCode; message: string };

type ProgressCb = (e: PublishProgressEvent) => void;

interface InternalState {
  abortController: AbortController;
  packCache?: PackResult;
  initCache?: { nextVersion: string; ossKey: string; uploadUrl: string };
}

export interface ScanGate {
  name: string;
  label?: Record<string, string>;
  status: string;
  issues?: unknown[];
}

interface ScanStatusResponse {
  status: string;
  rejectionReason?: string;
  gates?: ScanGate[];
  scorecard?: unknown;
}

export interface SkillPublishServiceOptions {
  onProgress?: ProgressCb;
  scanPollIntervalMs?: number;
  packTimeoutMs?: number;
}

export interface SkillPublishPorts {
  fetch: SkillhubMarketFetcher;
  upload(url: string, init: RequestInit, check?: () => void): Promise<Response>;
  owner(): { id: string | null; authorId: string };
  canPublish(): boolean;
  policy(): ReturnType<typeof deriveSkillhubIdentityPolicy>;
}

export interface PublishReceipt {
  name: string;
  version: string;
  folderHash: string;
  authorId: string;
  catalogScope?: SkillhubCatalogScope | null;
}

export interface PublishExecution {
  isCurrent?: () => boolean;
  signal?: AbortSignal;
  fetch?: SkillhubMarketFetcher;
  pollFetch?: SkillhubMarketFetcher;
  writeVersion?: (file: string, version: string) => Promise<void>;
  restoreVersion?: (file: string, content: string) => Promise<void>;
  checkWrite?: () => void;
  beforeCommit?: (receipt: PublishReceipt) => void;
  onCommitRejected?: () => void;
  afterCommit?: (receipt: PublishReceipt) => Promise<void>;
  onCommitUnknown?: () => never;
}

interface InitResponse {
  nextVersion: string;
  ossKey: string;
  uploadUrl: string;
}

async function updateSkillMdVersion(absolutePath: string, version: string): Promise<void> {
  const skillMdPath = path.join(absolutePath, 'SKILL.md');
  const content = await fs.promises.readFile(skillMdPath, 'utf-8');
  const parsed = matter(content);
  if (parsed.data.version === version) return;
  parsed.data.version = version;
  const updated = matter.stringify(parsed.content, parsed.data);
  await fs.promises.writeFile(skillMdPath, updated, 'utf-8');
}

function serverErrorToCode(err: unknown): PublishErrorCode {
  return err instanceof ServerApiError
    ? serverPublishErrorCode(err.code, err.message, err.statusCode)
    : 'INTERNAL';
}

function publicServerErrorMessage(err: unknown, code: PublishErrorCode): string {
  if (!(err instanceof ServerApiError) || /^HTTP_\d+$/.test(err.code)) return '';
  return publishErrorDetail(code, err.message);
}

function unhandledPublishErrorToCode(err: unknown): PublishErrorCode {
  if (err instanceof ServerApiError) return serverErrorToCode(err);
  return 'INTERNAL';
}

function normalizePublishTags(tags?: string[]): string[] {
  return [...new Set((tags ?? []).map((tag) => tag.trim()).filter(Boolean))];
}

const PASSING_SCAN_STATUSES = new Set(['pass', 'passed', 'approved', 'published']);
const FAILING_SCAN_STATUSES = new Set(['fail', 'failed', 'quarantine', 'rejected', 'blocked']);

function normalizeScanStatus(status: string): string {
  return status.trim().toLowerCase();
}

function isTerminalScanStatus(status: string): boolean {
  const normalized = normalizeScanStatus(status);
  return PASSING_SCAN_STATUSES.has(normalized) || FAILING_SCAN_STATUSES.has(normalized);
}

function isPendingManualReviewStatus(status: string): boolean {
  return normalizeScanStatus(status) === 'pending';
}

async function syncPublishedRegistry(
  slug: string,
  absolutePath: string,
  version: string,
  folderHash: string,
  authorId: string,
  catalogScope?: SkillhubCatalogScope | null,
): Promise<void> {
  const nowSec = Math.floor(Date.now() / 1000);
  const existing = await registryService.getInstall(slug, absolutePath);
  if (existing) {
    await registryService.updateInstall(slug, absolutePath, {
      version,
      folderHash,
      updatedAt: nowSec,
      authorId,
      origin: 'published',
      ...(catalogScope !== undefined ? { catalogScope: catalogScope ?? undefined } : {}),
    });
  } else {
    await registryService.addInstall(slug, absolutePath, {
      version,
      authorId,
      folderHash,
      installedAt: nowSec,
      updatedAt: nowSec,
      origin: 'published',
      ...(catalogScope ? { catalogScope } : {}),
    });
  }
}

export class SkillPublishServiceCore {
  private current: InternalState | null = null;
  private readonly onProgress?: ProgressCb;
  private readonly scanPollIntervalMs: number;
  private readonly packTimeoutMs: number;
  private activeScanPoll: {
    slug: string;
    version: string;
    timer: ReturnType<typeof setTimeout>;
    controller: AbortController;
  } | null = null;
  private scanPollGeneration = 0;

  constructor(private readonly ports: SkillPublishPorts, options: SkillPublishServiceOptions = {}) {
    this.onProgress = options.onProgress;
    this.scanPollIntervalMs = options.scanPollIntervalMs ?? 5_000;
    this.packTimeoutMs = options.packTimeoutMs ?? PACK_TIMEOUT_MS;
  }

  cancel(): void {
    this.current?.abortController.abort();
  }

  async publish(
    params: PublishParams,
    onProgress: ProgressCb = () => {},
    execution: PublishExecution = {},
  ): Promise<{
    success: boolean;
    result?: { name: string; version: string };
    errorCode?: string;
    error?: string;
  }> {
    const publishOwnerScope = activeOwnerScopeKey();
    const { id: publishOwnerId, authorId: publishAuthorId } = this.ports.owner();
    const fetch = execution.fetch ?? this.ports.fetch;
    const isPublishOwnerCurrent = () => !isAppSessionBoundaryPending()
      && activeOwnerScopeKey() === publishOwnerScope;
    const emitProgress = (event: PublishProgressEvent) => this.emitProgress(event, onProgress, publishOwnerScope);
    if (!this.ports.canPublish() || execution.isCurrent?.() === false) {
      emitProgress(
        {
          phase: 'failed',
          name: params.name,
          errorCode: 'CANCELLED',
          message: 'SkillHub publish is unavailable in local mode',
        },
      );
      return { success: false, errorCode: 'CANCELLED' };
    }
    const identityPolicy = await this.ports.policy();
    if (!isPublishOwnerCurrent() || execution.isCurrent?.() === false) return { success: false, errorCode: 'CANCELLED' };
    if (!identityPolicy.canWrite) {
      emitProgress(
        {
          phase: 'failed',
          name: params.name,
          errorCode: 'AUTH_REQUIRED',
          message: '请登录后再发布 Skill',
        },
      );
      return { success: false, errorCode: 'AUTH_REQUIRED' };
    }
    if (
      params.isFirstPublish
      && params.visibility
      && !identityPolicy.allowedVisibilities.includes(params.visibility)
    ) {
      emitProgress(
        {
          phase: 'failed',
          name: params.name,
          errorCode: 'INVALID_VISIBILITY',
          message: '',
        },
      );
      return { success: false, errorCode: 'INVALID_VISIBILITY' };
    }
    const audience = params.audience === undefined ? undefined : parseSkillAudience(params.audience);
    if (audience === null || (audience && (!params.isFirstPublish || params.visibility !== 'DEPARTMENT_SCOPED'))
      || params.visibleSlugs?.length) {
      emitProgress({ phase: 'failed', name: params.name, errorCode: 'INVALID_VISIBILITY', message: '' });
      return { success: false, errorCode: 'INVALID_VISIBILITY' };
    }
    const audienceWrite = audience ? skillAudienceRequest(audience) : null;
    if (!publishOwnerId) {
      emitProgress(
        {
          phase: 'failed',
          name: params.name,
          errorCode: 'CANCELLED',
          message: 'SkillHub publish requires an active data owner',
        },
      );
      return { success: false, errorCode: 'CANCELLED' };
    }
    const tags = params.isFirstPublish ? normalizePublishTags(params.tags) : undefined;
    if (this.current) {
      emitProgress(
        {
          phase: 'failed',
          name: params.name,
          errorCode: 'PUBLISH_BUSY',
          message: '已有发布任务进行中，请等待当前发布结束后重试',
        },
      );
      return { success: false, errorCode: 'PUBLISH_BUSY' };
    }

    const abortController = new AbortController();
    const state: InternalState = { abortController };
    this.current = state;

    const signal = execution.signal ? AbortSignal.any([abortController.signal, execution.signal]) : abortController.signal;
    const isCancelled = (): boolean =>
      signal.aborted ||
      !this.ports.canPublish() ||
      execution.isCurrent?.() === false ||
      !isPublishOwnerCurrent();

    let originalSkillMd: string | null = null;
    let publishSucceeded = false;
    try {
      if (params.version) {
        const skillMdPath = path.join(params.absolutePath, 'SKILL.md');
        try {
          originalSkillMd = await fs.promises.readFile(skillMdPath, 'utf-8');
        } catch {
        }
        await (execution.writeVersion ?? updateSkillMdVersion)(params.absolutePath, params.version);
      }

      const folderHash = await computeFolderHash(params.absolutePath, { strict: true });

      if (!state.packCache) {
        emitProgress({ phase: 'packing' });
        if (isCancelled()) {
          emitProgress(
            { phase: 'failed', name: params.name, errorCode: 'CANCELLED', message: '已取消' },
          );
          return { success: false, errorCode: 'CANCELLED' };
        }
        try {
          state.packCache = await pack(params.absolutePath, {
            timeoutMs: this.packTimeoutMs,
            signal,
          });
        } catch (err) {
          if (isCancelled()) throw err;
          const message = err instanceof Error ? err.message : String(err);
          log.error(`[publish:pack] failed | name=${params.name}:`, err);
          emitProgress(
            {
              phase: 'failed',
              name: params.name,
              errorCode: 'PACK_FAILED',
              message,
            },
          );
          return { success: false, errorCode: 'PACK_FAILED', error: message };
        }
      }

      if (isCancelled()) {
        emitProgress(
          { phase: 'failed', name: params.name, errorCode: 'CANCELLED', message: '已取消' },
        );
        return { success: false, errorCode: 'CANCELLED' };
      }

      let versionRaceRetries = 0;

      for (;;) {
        if (!state.initCache) {
          emitProgress({ phase: 'init' });
          if (isCancelled()) {
            emitProgress(
              { phase: 'failed', name: params.name, errorCode: 'CANCELLED', message: '已取消' },
            );
            return { success: false, errorCode: 'CANCELLED' };
          }

          try {
            const initResp = await fetch<InitResponse>(
              '/api/skills-hub/skills/publish/init',
              {
                method: 'POST',
                body: { slug: params.name, ...(params.version && { version: params.version }) },
                ...(execution.fetch && { signal }),
              },
            );
            state.initCache = initResp;
            const urlPreview = (() => {
              try {
                const u = new URL(initResp.uploadUrl);
                const queryKeys = Array.from(u.searchParams.keys());
                const hasSignature = queryKeys.includes('Signature');
                const expiresRaw = u.searchParams.get('Expires');
                const expiresAt = expiresRaw
                  ? new Date(Number(expiresRaw) * 1000).toISOString()
                  : 'none';
                return `${u.origin}${u.pathname} | queryKeys=[${queryKeys.join(',')}] hasSignature=${hasSignature} expiresAt=${expiresAt}`;
              } catch {
                return '<invalid>';
              }
            })();
            log.debug(
              `[publish:init] ok | name=${params.name} ossKey=${initResp.ossKey} uploadUrl=${urlPreview}`,
            );
          } catch (err) {
            log.error(`[publish:init] failed | name=${params.name} err=`, err);
            if (isCancelled()) {
              emitProgress(
                { phase: 'failed', name: params.name, errorCode: 'CANCELLED', message: '已取消' },
              );
              return { success: false, errorCode: 'CANCELLED' };
            }
            const code = serverErrorToCode(err);
            const message = publicServerErrorMessage(err, code);
            emitProgress(
              {
                phase: 'failed',
                name: params.name,
                errorCode: code,
                message,
              },
            );
            return { success: false, errorCode: code, error: message };
          }
        }

        emitProgress({ phase: 'uploading' });
        if (isCancelled()) {
          emitProgress(
            { phase: 'failed', name: params.name, errorCode: 'CANCELLED', message: '已取消' },
          );
          return { success: false, errorCode: 'CANCELLED' };
        }

        let ossOk = false;
        let ossExpired = false;
        let ossFailDetail = '';

        const urlForLog = (() => {
          try {
            const u = new URL(state.initCache.uploadUrl);
            return `${u.origin}${u.pathname}`;
          } catch {
            return '<invalid url>';
          }
        })();
        log.debug(
          `[publish:oss] PUT start | url=${urlForLog} bytes=${state.packCache.size} ` +
            `name=${params.name}`,
        );
        const ossStartedAt = Date.now();

        try {
          const ossResp = await this.ports.upload(state.initCache.uploadUrl, {
            method: 'PUT',
            ...(execution.signal && { signal }),
            body: new Uint8Array(state.packCache.buffer),
            headers: {
              'Content-Type': 'application/zip',
            },
          }, execution.checkWrite);
          const elapsedMs = Date.now() - ossStartedAt;
          if (ossResp.ok) {
            ossOk = true;
            log.debug(`[publish:oss] PUT ok | status=${ossResp.status} elapsedMs=${elapsedMs}`);
          } else if (ossResp.status === 403) {
            ossExpired = true;
            const body = await ossResp.text().catch(() => '<read body failed>');
            log.warn(
              `[publish:oss] PUT 403 expired | elapsedMs=${elapsedMs} body=${body.slice(0, 500)}`,
            );
          } else {
            const body = await ossResp.text().catch(() => '<read body failed>');
            const headersObj: Record<string, string> = {};
            ossResp.headers.forEach((v, k) => (headersObj[k] = v));
            ossFailDetail =
              `OSS PUT ${ossResp.status} ${ossResp.statusText}\n` +
              `url: ${urlForLog}\n` +
              `headers: ${JSON.stringify(headersObj)}\n` +
              `body: ${body.slice(0, 800)}`;
            log.error(
              `[publish:oss] PUT failed | status=${ossResp.status} statusText=${ossResp.statusText} ` +
                `elapsedMs=${elapsedMs}\nheaders=${JSON.stringify(headersObj)}\nbody=${body.slice(0, 1500)}`,
            );
          }
        } catch (err) {
          if (execution.checkWrite && isIpcError(err)) throw err;
          const elapsedMs = Date.now() - ossStartedAt;
          const errMsg = err instanceof Error ? err.message : String(err);
          const errStack = err instanceof Error ? err.stack : undefined;
          ossFailDetail = `OSS PUT network error\n` + `url: ${urlForLog}\n` + `error: ${errMsg}`;
          log.error(
            `[publish:oss] PUT exception | elapsedMs=${elapsedMs} err=${errMsg}\nstack=${errStack ?? '(no stack)'}`,
          );
        }

        if (isCancelled()) {
          emitProgress(
            { phase: 'failed', name: params.name, errorCode: 'CANCELLED', message: '已取消' },
          );
          return { success: false, errorCode: 'CANCELLED' };
        }

        if (ossExpired) {
          state.initCache = undefined;
          state.packCache = undefined;
          emitProgress(
            {
              phase: 'failed',
              name: params.name,
              errorCode: 'OSS_PUT_EXPIRED',
              message: '上传链接已过期,请重新发布',
            },
          );
          return { success: false, errorCode: 'OSS_PUT_EXPIRED' };
        }

        if (!ossOk) {
          emitProgress(
            {
              phase: 'failed',
              name: params.name,
              errorCode: 'OSS_PUT_FAILED',
              message: ossFailDetail || '上传失败,请重试',
            },
          );
          return { success: false, errorCode: 'OSS_PUT_FAILED' };
        }

        emitProgress({ phase: 'commit' });
        if (isCancelled()) {
          emitProgress(
            { phase: 'failed', name: params.name, errorCode: 'CANCELLED', message: '已取消' },
          );
          return { success: false, errorCode: 'CANCELLED' };
        }

        try {
          const commitBody: Record<string, unknown> = {
            ossKey: state.initCache.ossKey,
            slug: params.name,
            version: state.initCache.nextVersion,
            ...(params.changelog ? { changelog: params.changelog } : {}),
          };
          if (params.displayName) commitBody.displayName = params.displayName;
          if (params.summary) commitBody.summary = params.summary;
          if (params.description) commitBody.description = params.description;
          if (params.isFirstPublish) {
            commitBody.tags = tags;
            commitBody.visibility =
              params.visibility === 'PUBLIC'
                ? 'public'
                : params.visibility === 'PRIVATE'
                  ? 'private'
                  : 'shared';
            if (params.deptTeamSlug) commitBody.deptTeamSlug = params.deptTeamSlug;
            if (params.teamSlug) commitBody.teamSlug = params.teamSlug;
            if (audienceWrite) Object.assign(commitBody, audienceWrite.body);
            else if (params.visibleSlugs !== undefined) commitBody.visibleSlugs = params.visibleSlugs;
          }

          log.debug(
            `[publish:commit] sending | slug=${params.name} version=${state.initCache.nextVersion} ` +
              `firstPublish=${params.isFirstPublish}`,
          );

          const receipt = {
            name: params.name, version: state.initCache.nextVersion, folderHash, authorId: publishAuthorId,
            catalogScope: params.isFirstPublish
              ? params.visibility === 'DEPARTMENT_SCOPED' ? 'team' as const : null
              : undefined,
          };
          execution.beforeCommit?.(receipt);
          try {
            const route = publishCommitPaths[audienceWrite?.version ?? 'legacy'];
            await fetch(route, { method: 'POST', body: commitBody });
          } catch (err) {
            const rejected = err instanceof ServerApiError && err.statusCode >= 400 && err.statusCode < 500 && err.statusCode !== 408;
            const refused = err instanceof Error && 'code' in err
              && ['OWNER_CHANGED', 'ABORTED', 'PRECONDITION_FAILED', 'PERMISSION_DENIED', 'REQUEST_NOT_SENT'].includes(String(err.code));
            if (!rejected && !refused) execution.onCommitUnknown?.();
            execution.onCommitRejected?.();
            throw err;
          }

          const publishedVersion = receipt.version;
          publishSucceeded = true;
          if (execution.afterCommit) {
            await execution.afterCommit(receipt).catch(err => log.warn('[publish] deferred local reconciliation:', err));
          } else {
            await writeSnapshot(params.absolutePath, params.name, publishOwnerId).catch(err => log.warn('[publish] snapshot failed:', err));
            await syncPublishedRegistry(params.name, params.absolutePath, publishedVersion, folderHash,
              publishAuthorId, receipt.catalogScope).catch(err => log.warn('[publish] registry sync failed:', err));
          }

          emitProgress(
            { phase: 'done', name: params.name, version: publishedVersion },
          );
          if (execution.pollFetch) this.startScanPoll(params.name, publishedVersion, publishOwnerScope, execution.pollFetch);
          else this.startScanPoll(params.name, publishedVersion, publishOwnerScope);
          return { success: true, result: { name: params.name, version: publishedVersion } };
        } catch (err) {
          if (err instanceof Error && 'code' in err && err.code === 'REMOTE_RESULT_UNKNOWN') throw err;
          if (isCancelled()) {
            emitProgress(
              { phase: 'failed', name: params.name, errorCode: 'CANCELLED', message: '已取消' },
            );
            return { success: false, errorCode: 'CANCELLED' };
          }
          if (err instanceof ServerApiError && err.code === 'VERSION_RACE') {
            if (versionRaceRetries < 2) {
              versionRaceRetries++;
              state.initCache = undefined;
              continue;
            }
          }
          const code: PublishErrorCode = audienceWrite && err instanceof ServerApiError && isMissingSkillAudienceRoute(err)
            ? (audienceWrite.version === 'v2' ? 'SERVICE_UNAVAILABLE' : 'AUDIENCE_UNSUPPORTED')
            : serverErrorToCode(err);
          const message = publicServerErrorMessage(err, code);
          emitProgress(
            {
              phase: 'failed',
              name: params.name,
              errorCode: code,
              message,
            },
          );
          return { success: false, errorCode: code, error: message };
        }
      }
    } catch (err) {
      if (err instanceof Error && 'code' in err && err.code === 'REMOTE_RESULT_UNKNOWN') throw err;
      if (execution.checkWrite && isIpcError(err)) throw err;
      const code = isCancelled() ? 'CANCELLED' : unhandledPublishErrorToCode(err);
      const message = isCancelled() ? '已取消' : err instanceof Error ? err.message : String(err);
      if (isCancelled()) {
        log.debug(`[publish] cancelled | name=${params.name}`);
      } else {
        log.error(`[publish] unexpected failure | name=${params.name} code=${code}:`, err);
      }
      emitProgress(
        {
          phase: 'failed',
          name: params.name,
          errorCode: code,
          message,
        },
      );
      return { success: false, errorCode: code, error: message };
    } finally {
      if (this.current === state) {
        this.current = null;
      }
      if (!publishSucceeded && originalSkillMd !== null) {
        const skillMdPath = path.join(params.absolutePath, 'SKILL.md');
        const restore = execution.restoreVersion ?? ((file: string, content: string) => fs.promises.writeFile(file, content, 'utf-8'));
        await restore(skillMdPath, originalSkillMd).catch((err) => {
          log.warn(`[publish] SKILL.md restore on failure failed: ${err}`);
        });
      }
    }
  }

  stopScanPoll(): void {
    this.scanPollGeneration++;
    if (this.activeScanPoll) {
      clearTimeout(this.activeScanPoll.timer);
      this.activeScanPoll.controller.abort();
      this.activeScanPoll = null;
    }
  }

  startScanPoll(
    slug: string, version: string, ownerScope = activeOwnerScopeKey(), fetch?: SkillhubMarketFetcher,
  ): void {
    if (!this.ports.owner().id || isAppSessionBoundaryPending() || activeOwnerScopeKey() !== ownerScope) return;
    this.stopScanPoll();
    const generation = this.scanPollGeneration;
    const controller = new AbortController();
    let retryDelay = this.scanPollIntervalMs;
    const isCurrentPoll = () => {
      if (
        this.scanPollGeneration !== generation ||
        this.activeScanPoll?.slug !== slug ||
        this.activeScanPoll?.version !== version
      ) return false;
      if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== ownerScope) {
        this.stopScanPoll();
        return false;
      }
      return true;
    };
    const poll = async (): Promise<void> => {
      if (!isCurrentPoll()) return;
      try {
        const result = await this.getScanStatus(slug, version, fetch, controller.signal);
        retryDelay = this.scanPollIntervalMs;
        if (!isCurrentPoll()) return;
        this.emitProgress({
          phase: 'scan-status',
          name: slug,
          version,
          status: result.status,
          gates: result.gates,
        });

        if (isTerminalScanStatus(result.status) || isPendingManualReviewStatus(result.status)) {
          if (!isCurrentPoll()) return;
          this.activeScanPoll = null;
          this.emitProgress({
            phase: 'scan-result',
            name: slug,
            version,
            status: result.status,
            gates: result.gates,
            rejectionReason: result.rejectionReason,
          });
          return;
        }
      } catch (err) {
        if (!isCurrentPoll()) return;
        if (fetch) retryDelay = Math.min(60_000, retryDelay * 2);
        log.warn(`[scan-poll] status lookup failed for ${slug}@${version}:`, err);
      }
      if (isCurrentPoll()) {
        const pollState = this.activeScanPoll;
        if (pollState) {
          pollState.timer = setTimeout(() => void poll(), retryDelay);
          if (fetch) pollState.timer.unref?.();
        }
      }
    };
    const timer = setTimeout(() => void poll(), this.scanPollIntervalMs);
    if (fetch) timer.unref?.();
    this.activeScanPoll = { slug, version, timer, controller };
  }

  private async getScanStatus(slug: string, version: string, fetch?: SkillhubMarketFetcher, signal?: AbortSignal): Promise<ScanStatusResponse> {
    return (fetch ?? this.ports.fetch)<ScanStatusResponse>(
      `/api/skills-hub/skills/${encodeURIComponent(slug)}/scan?version=${encodeURIComponent(version)}`,
      { cache: 'no-store', headers: { 'Cache-Control': 'no-store', Pragma: 'no-cache' }, ...(fetch && { signal }) },
    );
  }

  private emitProgress(event: PublishProgressEvent, localProgress?: ProgressCb, ownerScope = activeOwnerScopeKey()): void {
    const isCurrent = () => !isAppSessionBoundaryPending() && activeOwnerScopeKey() === ownerScope;
    if (!isCurrent()) return;
    localProgress?.(event);
    if (isCurrent()) this.onProgress?.(event);
  }
}

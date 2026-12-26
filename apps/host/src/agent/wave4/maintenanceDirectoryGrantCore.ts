import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeviceLinkInvoke } from '../../../../desktop/src/main/device-link/invoke-context.js';
import type {
  MaintenanceDirectoryPickerPurpose,
  MaintenanceWindowRole,
} from '../../../../desktop/src/main/localDb/maintenanceDirectoryPickerCore.js';
import { openMaintenanceDirectory } from '../../../../desktop/src/main/utils/maintenanceDirectory.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { workspaceEntryIdentity } from '../../../../desktop/src/main/workspace-migration/tree.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { getHostDocumentLifetime } from '../../ipc/document-lifetime.js';

export const MAINTENANCE_DIRECTORY_GRANT_TTL_MS = 15 * 60 * 1000;
const MAX_ACTIVE_GRANTS = 256;

export interface PhysicalDirectoryIdentity {
  readonly canonicalPath: string;
  readonly maintenanceIdentity: string;
  readonly entryIdentity: string;
}

export interface MaintenanceDirectoryGrantRecord {
  readonly grantId: string;
  readonly purpose: MaintenanceDirectoryPickerPurpose;
  readonly registration: DocumentRegistration;
  readonly documentId: string;
  readonly life: AbortSignal;
  readonly ownerId: string;
  readonly ownerGeneration: number;
  readonly scopeKey: string;
  readonly windowId: string;
  readonly windowRole: MaintenanceWindowRole;
  readonly platformPeerId: string | null;
  readonly profileRealpath: string;
  readonly profileIdentity: PhysicalDirectoryIdentity;
  readonly directory: PhysicalDirectoryIdentity;
  readonly botId?: string;
  readonly targetPath?: string;
  readonly useDefault: boolean;
  readonly expiresAt: number;
}

export interface VerifiedMaintenanceDirectoryGrant extends MaintenanceDirectoryGrantRecord {
  verifyPhysicalDirectory(): void;
}

export interface PlatformDirectoryPickResult {
  readonly cancelled: false;
  readonly directory: PhysicalDirectoryIdentity;
  readonly windowId: string;
  readonly windowRole: MaintenanceWindowRole;
  readonly platformPeerId: string;
  readonly assertBridgeCurrent: () => void;
}

export interface ActiveMaintenancePickerContext {
  readonly ctx: HostIpcHandlerContext;
  readonly windowRole?: MaintenanceWindowRole;
  onPicked?(pick: PlatformDirectoryPickResult): void;
}

const activePickerContext = new AsyncLocalStorage<ActiveMaintenancePickerContext>();

export function withMaintenancePickerContext<T>(
  context: ActiveMaintenancePickerContext,
  run: () => T,
): T {
  return activePickerContext.run(context, run);
}

export function currentMaintenancePickerContext(): ActiveMaintenancePickerContext | undefined {
  return activePickerContext.getStore();
}

export function assertAllowedInputKeys(
  raw: unknown,
  allowedKeys: readonly string[],
  label: string,
): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throwIpcError('INVALID_PARAMS', `Invalid ${label} input`);
  }
  const record = raw as Record<string, unknown>;
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throwIpcError('INVALID_PARAMS', `Unexpected field ${key} in ${label} input`);
    }
  }
  return record;
}

function unavailable(message: string): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

export function capturePhysicalDirectoryIdentity(
  directory: string,
  expected?: Pick<PhysicalDirectoryIdentity, 'maintenanceIdentity' | 'entryIdentity'>,
): PhysicalDirectoryIdentity {
  if (
    typeof directory !== 'string' ||
    !directory ||
    directory.length > 4096 ||
    directory.includes('\0') ||
    !path.isAbsolute(directory)
  ) {
    throwIpcError('INVALID_PARAMS', 'An absolute maintenance directory is required');
  }
  let opened: ReturnType<typeof openMaintenanceDirectory>;
  try {
    opened = openMaintenanceDirectory(
      directory,
      expected ? { expectedIdentity: expected.maintenanceIdentity } : {},
    );
  } catch {
    unavailable('Maintenance directory is unavailable or redirected');
  }
  const maintenanceIdentity = opened.identity;
  opened.close();
  if (expected && maintenanceIdentity !== expected.maintenanceIdentity) {
    unavailable('Maintenance directory identity changed');
  }
  let canonicalPath: string;
  let stat: fs.BigIntStats;
  try {
    canonicalPath = fs.realpathSync.native(directory);
    stat = fs.lstatSync(canonicalPath, { bigint: true });
  } catch {
    unavailable('Maintenance directory is unavailable');
  }
  if (!stat.isDirectory() || !stat.ino || fs.realpathSync.native(canonicalPath) !== canonicalPath) {
    unavailable('Maintenance directory is redirected');
  }
  const entryIdentity = workspaceEntryIdentity(stat);
  if (expected && entryIdentity !== expected.entryIdentity) {
    unavailable('Maintenance directory was replaced after selection');
  }
  return { canonicalPath, maintenanceIdentity, entryIdentity };
}

export interface MaintenanceDirectoryGrantStoreOptions {
  readonly profileDir: string;
  readonly ownerId: string;
  readonly ownerGeneration: number;
  readonly scopeKey: string;
  readonly now?: () => number;
  readonly ttlMs?: number;
}

export function createMaintenanceDirectoryGrantStore(
  options: MaintenanceDirectoryGrantStoreOptions,
) {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? MAINTENANCE_DIRECTORY_GRANT_TTL_MS;
  const profileIdentity = capturePhysicalDirectoryIdentity(options.profileDir);
  const grants = new Map<string, MaintenanceDirectoryGrantRecord>();

  function assertProfileCurrent(): void {
    const live = capturePhysicalDirectoryIdentity(options.profileDir, profileIdentity);
    if (live.canonicalPath !== profileIdentity.canonicalPath) {
      unavailable('Maintenance profile directory changed');
    }
  }

  function prune(): void {
    const current = now();
    for (const [id, grant] of grants) {
      if (
        grant.expiresAt <= current ||
        grant.life.aborted ||
        grant.registration.signal.aborted
      ) {
        grants.delete(id);
      }
    }
  }

  function resolveLifetime(ctx: HostIpcHandlerContext): AbortSignal {
    return getHostDocumentLifetime(ctx);
  }

  return {
    get profileRealpath() {
      return profileIdentity.canonicalPath;
    },
    get activeGrantCount() {
      prune();
      return grants.size;
    },
    async chooseViaPlatformBridge(input: {
      purpose: MaintenanceDirectoryPickerPurpose;
      ctx: HostIpcHandlerContext;
      document: RequestDocumentScope;
      expectedWindowRole?: MaintenanceWindowRole;
      botId?: string;
      assertCurrent: () => void;
    }): Promise<{ readonly cancelled: true } | PlatformDirectoryPickResult> {
      const { ctx, document, purpose, expectedWindowRole, botId, assertCurrent } = input;
      if (ctx.caller !== 'local' || isDeviceLinkInvoke()) {
        throwIpcError('PERMISSION_DENIED', 'Local original window required');
      }
      assertProfileCurrent();
      assertCurrent();
      const life = resolveLifetime(ctx);
      if (life.aborted || document.signal.aborted || document.registration.signal.aborted) {
        unavailable('Original maintenance document retired');
      }
      const bridge = ctx.platformClient?.requestMaintenanceDirectory;
      if (typeof bridge !== 'function') {
        unavailable('Trusted native maintenance directory picker unavailable');
      }
      const signal = AbortSignal.any([life, document.signal, document.registration.signal, ctx.signal]);
      let reply: Awaited<ReturnType<NonNullable<typeof bridge>>>;
      try {
        reply = await bridge(
          {
            purpose,
            documentId: document.registration.document,
            ownerGeneration: options.ownerGeneration,
            ...(botId !== undefined ? { botId } : {}),
          },
          signal,
        );
      } catch {
        unavailable('Trusted native maintenance directory picker rejected request');
      }
      assertProfileCurrent();
      assertCurrent();
      try {
        reply.assertCurrent();
      } catch {
        unavailable('Original maintenance window disconnected during directory selection');
      }
      if (expectedWindowRole && reply.windowRole !== expectedWindowRole) {
        unavailable('Maintenance directory picker window role changed');
      }
      if (reply.cancelled || reply.directory === null) {
        return { cancelled: true };
      }
      const directory = capturePhysicalDirectoryIdentity(reply.directory);
      return {
        cancelled: false,
        directory,
        windowId: reply.windowId,
        windowRole: reply.windowRole,
        platformPeerId: reply.peerId,
        assertBridgeCurrent: reply.assertCurrent,
      };
    },
    issueGrant(input: {
      grantId?: string;
      purpose: MaintenanceDirectoryPickerPurpose;
      ctx: HostIpcHandlerContext;
      registration: DocumentRegistration;
      windowId: string;
      windowRole: MaintenanceWindowRole;
      platformPeerId: string | null;
      directory: PhysicalDirectoryIdentity;
      botId?: string;
      targetPath?: string;
      useDefault: boolean;
    }): MaintenanceDirectoryGrantRecord {
      assertProfileCurrent();
      prune();
      const life = resolveLifetime(input.ctx);
      if (life.aborted || input.registration.signal.aborted) {
        unavailable('Original maintenance document retired');
      }
      if (grants.size >= MAX_ACTIVE_GRANTS) {
        unavailable('Too many pending maintenance directory grants');
      }
      const grantId = input.grantId ?? randomUUID();
      if (grants.has(grantId)) {
        unavailable('Duplicate maintenance directory grant');
      }
      const record: MaintenanceDirectoryGrantRecord = Object.freeze({
        grantId,
        purpose: input.purpose,
        registration: input.registration,
        documentId: input.registration.document,
        life,
        ownerId: options.ownerId,
        ownerGeneration: options.ownerGeneration,
        scopeKey: options.scopeKey,
        windowId: input.windowId,
        windowRole: input.windowRole,
        platformPeerId: input.platformPeerId,
        profileRealpath: profileIdentity.canonicalPath,
        profileIdentity,
        directory: input.directory,
        ...(input.botId !== undefined ? { botId: input.botId } : {}),
        ...(input.targetPath !== undefined ? { targetPath: input.targetPath } : {}),
        useDefault: input.useDefault,
        expiresAt: now() + ttlMs,
      });
      grants.set(grantId, record);
      const release = () => {
        if (grants.get(grantId) === record) grants.delete(grantId);
      };
      life.addEventListener('abort', release, { once: true });
      input.registration.signal.addEventListener('abort', release, { once: true });
      return record;
    },
    consumeGrant(input: {
      grantId: unknown;
      expectedPurpose: MaintenanceDirectoryPickerPurpose;
      ctx: HostIpcHandlerContext;
      registration: DocumentRegistration;
      expectedWindowRole?: MaintenanceWindowRole;
      expectedBotId?: string;
      assertCurrent: () => void;
    }): VerifiedMaintenanceDirectoryGrant {
      if (typeof input.grantId !== 'string' || !input.grantId.trim()) {
        throwIpcError('INVALID_PARAMS', 'Maintenance directory grant is required');
      }
      assertProfileCurrent();
      input.assertCurrent();
      prune();
      const life = resolveLifetime(input.ctx);
      const grant = grants.get(input.grantId);
      if (!grant) {
        unavailable('Maintenance directory grant is missing, expired, or already used');
      }
      if (
        grant.purpose !== input.expectedPurpose ||
        grant.registration !== input.registration ||
        grant.documentId !== input.registration.document ||
        grant.life !== life ||
        grant.ownerId !== options.ownerId ||
        grant.ownerGeneration !== options.ownerGeneration ||
        grant.scopeKey !== options.scopeKey ||
        grant.profileRealpath !== profileIdentity.canonicalPath ||
        (input.expectedWindowRole !== undefined && grant.windowRole !== input.expectedWindowRole) ||
        (input.expectedBotId !== undefined && grant.botId !== input.expectedBotId)
      ) {
        unavailable('Maintenance directory grant does not match original window or operation');
      }
      if (now() >= grant.expiresAt || grant.life.aborted || grant.registration.signal.aborted) {
        grants.delete(input.grantId);
        unavailable('Maintenance directory grant expired');
      }
      grants.delete(input.grantId);
      const verifyPhysicalDirectory = () => {
        assertProfileCurrent();
        if (now() >= grant.expiresAt || grant.life.aborted || grant.registration.signal.aborted) {
          unavailable('Maintenance directory grant expired');
        }
        const live = capturePhysicalDirectoryIdentity(grant.directory.canonicalPath, grant.directory);
        if (live.canonicalPath !== grant.directory.canonicalPath) {
          unavailable('Maintenance directory path changed after selection');
        }
      };
      verifyPhysicalDirectory();
      return { ...grant, verifyPhysicalDirectory };
    },
    clear() {
      grants.clear();
    },
  };
}

export type MaintenanceDirectoryGrantStore = ReturnType<typeof createMaintenanceDirectoryGrantStore>;

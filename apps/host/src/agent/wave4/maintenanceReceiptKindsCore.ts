import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { openMaintenanceDirectory } from '../../../../desktop/src/main/utils/maintenanceDirectory.js';
import { readBoundedFileNoFollow } from '../../../../desktop/src/main/utils/readBoundedFile.js';
import { withWorkspaceMaintenanceReceipt } from '../../../../desktop/src/main/workspace-migration/service.js';
import type { MaintenanceTarget } from '../../maintenance-restart.js';

export type ReceiptDiskState =
  | { readonly state: 'pending' }
  | {
      readonly state: 'terminal';
      readonly terminal: 'completed' | 'cancelled' | 'failed';
      readonly backupRemaining: boolean;
    }
  | { readonly state: 'unknown'; readonly reason: string };

export interface MaintenanceReceiptKind {
  readonly kind: string;
  claims(botId: string): boolean;
  isPendingLive(input: { readonly profileDir: string; readonly target: MaintenanceTarget }): Promise<boolean>;
  classifyOnDisk(input: {
    readonly profileDir: string;
    readonly target: MaintenanceTarget;
    readonly registrarToken: string | undefined;
  }): Promise<ReceiptDiskState> | ReceiptDiskState;
  isAbsentSync(input: {
    readonly profileDir: string;
    readonly ownerId: string;
    readonly receiptId: string;
    readonly botId: string;
  }): boolean;
}

export const MANAGED_MAINTENANCE_TOKEN_PREFIX = 'maintenance-v1:';
const WORKSPACE_ACTIVE_PHASES = new Set(['pending', 'copying', 'prepared', 'switching', 'linked']);

export function workspaceJournalFileName(botId: string): string {
  return `${createHash('sha256').update(botId).digest('hex')}.json`;
}

function fileProvablyAbsentSync(filePath: string): boolean {
  try {
    fs.lstatSync(filePath, { bigint: true });
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

async function classifyWorkspaceReceiptOnDisk(
  ownerRoot: string,
  target: MaintenanceTarget,
  registrarToken: string | undefined,
): Promise<ReceiptDiskState> {
  const migrationsDir = path.join(ownerRoot, 'workspace-migrations');
  const fileName = workspaceJournalFileName(target.receipt.botId);
  let raw: Buffer | null;
  try {
    const dir = openMaintenanceDirectory(migrationsDir);
    try {
      raw = await readBoundedFileNoFollow(path.join(dir.path, fileName), 16 * 1024);
    } finally {
      dir.close();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { state: 'unknown', reason: `Workspace migration journal unreadable: ${message}` };
  }
  if (!raw) {
    return { state: 'unknown', reason: 'Workspace migration journal missing or unreadable' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { state: 'unknown', reason: `Workspace migration journal corrupt: ${message}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { state: 'unknown', reason: 'Workspace migration journal invalid structure' };
  }
  const receipt = parsed as {
    version?: unknown;
    id?: unknown;
    botId?: unknown;
    pid?: unknown;
    processToken?: unknown;
    processIdentity?: { startedAtMs?: unknown; executablePath?: unknown } | null;
    phase?: unknown;
    backupRemaining?: unknown;
  };
  if (
    receipt.version !== 1 ||
    receipt.id !== target.receipt.receiptId ||
    receipt.botId !== target.receipt.botId ||
    receipt.pid !== target.receipt.registrar.pid ||
    typeof receipt.processToken !== 'string' ||
    !receipt.processToken.startsWith(MANAGED_MAINTENANCE_TOKEN_PREFIX) ||
    !receipt.processIdentity ||
    receipt.processIdentity.startedAtMs !== target.receipt.registrar.startedAtMs ||
    receipt.processIdentity.executablePath !== target.receipt.registrar.executablePath
  ) {
    return { state: 'unknown', reason: 'Workspace migration journal identity mismatch' };
  }
  if (registrarToken !== undefined && receipt.processToken !== registrarToken) {
    return { state: 'unknown', reason: 'Workspace migration journal registrar token mismatch' };
  }
  if (typeof receipt.phase !== 'string') {
    return { state: 'unknown', reason: 'Workspace migration journal phase missing' };
  }
  if (WORKSPACE_ACTIVE_PHASES.has(receipt.phase)) {
    return { state: 'pending' };
  }
  const backupRemaining = receipt.backupRemaining === true;
  if (receipt.phase === 'completed') {
    if (backupRemaining) return { state: 'pending' };
    return { state: 'terminal', terminal: 'completed', backupRemaining: false };
  }
  if (receipt.phase === 'cancelled' || receipt.phase === 'failed') {
    return { state: 'terminal', terminal: receipt.phase, backupRemaining };
  }
  return { state: 'unknown', reason: `Workspace migration journal unknown phase: ${receipt.phase}` };
}

export const workspaceMaintenanceReceiptKind: MaintenanceReceiptKind = {
  kind: 'workspace',
  claims: () => true,
  async isPendingLive({ profileDir, target }) {
    try {
      const ownerRoot = ownerScopedPath(profileDir, target.receipt.ownerId);
      const { botId, receiptId, registrar } = target.receipt;
      return await withWorkspaceMaintenanceReceipt(ownerRoot, botId, receiptId, async (receipt, phase) =>
        phase === 'pending' && receipt.pid === registrar.pid,
      );
    } catch {
      return false;
    }
  },
  classifyOnDisk({ profileDir, target, registrarToken }) {
    return classifyWorkspaceReceiptOnDisk(
      ownerScopedPath(profileDir, target.receipt.ownerId),
      target,
      registrarToken,
    );
  },
  isAbsentSync({ profileDir, ownerId, receiptId, botId }) {
    const filePath = path.join(
      ownerScopedPath(profileDir, ownerId),
      'workspace-migrations',
      workspaceJournalFileName(botId),
    );
    if (fileProvablyAbsentSync(filePath)) return true;
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as { id?: unknown; botId?: unknown };
      return parsed.id !== receiptId || parsed.botId !== botId;
    } catch {
      return false;
    }
  },
};

export function resolveMaintenanceReceiptKind(
  kinds: readonly MaintenanceReceiptKind[],
  botId: string,
): MaintenanceReceiptKind | undefined {
  return kinds.find((kind) => kind.claims(botId));
}

export const DEFAULT_MAINTENANCE_RECEIPT_KINDS: readonly MaintenanceReceiptKind[] = [workspaceMaintenanceReceiptKind];

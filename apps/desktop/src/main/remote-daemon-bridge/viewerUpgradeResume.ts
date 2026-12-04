import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Non-secret recovery hint persisted by a Desktop Viewer right before local
 * Cindy restarts for an upgrade. Contains zero passwords, credentials, or SDP.
 * Strictly scoped to one owner and expires after 5 minutes.
 */
export const VIEWER_UPGRADE_RESUME_TTL_MS = 5 * 60_000;

export interface ViewerUpgradeResumeHint {
  version: 1;
  ownerKey: string;
  deviceId: string;
  deviceName?: string;
  displayId?: string;
  savedAt: number;
}

interface ViewerResumeContext {
  ownerKey: string;
  scopeKey: string;
  open: (hint: ViewerUpgradeResumeHint) => void;
}

export function createViewerUpgradeResumeAttempt(
  getContext: () => ViewerResumeContext | null,
  consume: (ownerKey: string) => Promise<ViewerUpgradeResumeHint | null>,
): () => Promise<void> {
  let attempted = false;
  return async () => {
    if (attempted) return;
    const context = getContext();
    if (!context) return;
    attempted = true;
    const hint = await consume(context.ownerKey);
    if (!hint || hint.ownerKey !== context.ownerKey) return;
    const current = getContext();
    if (current?.scopeKey === context.scopeKey && current.ownerKey === context.ownerKey) {
      current.open(hint);
    }
  };
}

const VALID_ID = /^[A-Za-z0-9._:-]{1,128}$/;

function buildValidatedHintPayload(
  hint: Omit<ViewerUpgradeResumeHint, 'version'>,
): ViewerUpgradeResumeHint {
  if (!hint.ownerKey || !VALID_ID.test(hint.deviceId)) {
    throw new Error('INVALID_VIEWER_RESUME_HINT');
  }
  return {
    version: 1,
    ownerKey: hint.ownerKey,
    deviceId: hint.deviceId,
    ...(typeof hint.deviceName === 'string' && hint.deviceName.length <= 120
      ? { deviceName: hint.deviceName }
      : {}),
    ...(typeof hint.displayId === 'string' && VALID_ID.test(hint.displayId)
      ? { displayId: hint.displayId }
      : {}),
    savedAt: hint.savedAt,
  };
}

export async function saveViewerUpgradeResumeHint(
  filePath: string,
  hint: Omit<ViewerUpgradeResumeHint, 'version'>,
): Promise<void> {
  const payload = buildValidatedHintPayload(hint);
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  await fs.rename(tmp, filePath);
}

/**
 * Synchronous atomic persist used immediately before Electron quits for an app upgrade
 * so `app.exit(0)` can never race and lose the one-shot resume hint.
 */
export function saveViewerUpgradeResumeHintSync(
  filePath: string,
  hint: Omit<ViewerUpgradeResumeHint, 'version'>,
): void {
  const payload = buildValidatedHintPayload(hint);
  fsSync.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fsSync.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  fsSync.renameSync(tmp, filePath);
}

/**
 * Consume the one-shot recovery hint on startup after an upgrade.
 * Always deletes the file so stale or cross-account hints are never replayed.
 */
export async function consumeViewerUpgradeResumeHint(
  filePath: string,
  options: { ownerKey: string; nowMs?: number; ttlMs?: number },
): Promise<ViewerUpgradeResumeHint | null> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch {
    return null;
  }
  await fs.rm(filePath, { force: true }).catch(() => {});

  try {
    const parsed = JSON.parse(raw) as Partial<ViewerUpgradeResumeHint>;
    if (
      parsed.version !== 1 ||
      parsed.ownerKey !== options.ownerKey ||
      typeof parsed.deviceId !== 'string' ||
      !VALID_ID.test(parsed.deviceId) ||
      typeof parsed.savedAt !== 'number' ||
      !Number.isFinite(parsed.savedAt)
    ) {
      return null;
    }
    const nowMs = options.nowMs ?? Date.now();
    const ttlMs = options.ttlMs ?? VIEWER_UPGRADE_RESUME_TTL_MS;
    if (nowMs < parsed.savedAt || nowMs - parsed.savedAt > ttlMs) {
      return null;
    }
    return {
      version: 1,
      ownerKey: parsed.ownerKey,
      deviceId: parsed.deviceId,
      ...(typeof parsed.deviceName === 'string' ? { deviceName: parsed.deviceName } : {}),
      ...(typeof parsed.displayId === 'string' ? { displayId: parsed.displayId } : {}),
      savedAt: parsed.savedAt,
    };
  } catch {
    return null;
  }
}

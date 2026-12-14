import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import type { IMAttachment, IMHostFileStaging } from '@cindy/im';

import { loadAllQueueSnapshotPayloads } from '../../localDb/agentInputQueueSnapshots.js';
import { isDbClientNotReadyError } from '../../localDb/client/current.js';
import { createLogger } from '../../logger';
import { ownerScopedUserDataPath as ownerScopedImUserDataPath } from '../../appSessionState.js';

const log = createLogger('im/inbound-file-staging');

const ROOT_DIR = 'im-attachments';
const STAGING_DIR = 'staging';
const SESSIONS_DIR = 'sessions';
export const STAGING_MAX_AGE_MS = 24 * 60 * 60 * 1_000;
const SWEEP_INTERVAL_MS = 60 * 60 * 1_000;

type Integration = Parameters<IMHostFileStaging['stage']>[0]['integration'] | 'plugin' | 'handoff';

const lastSweepAt = new Map<string, number>();
const UUID_PREFIX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-/i;

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

const MAX_NAME_BYTES = 200;

function truncateUtf8(value: string, maxBytes: number): string {
  let out = '';
  let bytes = 0;
  for (const ch of value) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (bytes + size > maxBytes) break;
    out += ch;
    bytes += size;
  }
  return out;
}

export function sanitizeInboundFileName(name: string, maxBytes = MAX_NAME_BYTES): string {
  const base = path.basename(name.replace(/\\/g, '/'));
  // eslint-disable-next-line no-control-regex
  const cleaned = base.replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').replace(/^\.+/, '').trim();
  if (!cleaned) return 'attachment';
  if (Buffer.byteLength(cleaned, 'utf8') <= maxBytes) return cleaned;
  const rawExt = path.extname(cleaned);
  const ext = Buffer.byteLength(rawExt, 'utf8') <= 16 ? rawExt : '';
  const stem = cleaned.slice(0, cleaned.length - rawExt.length);
  return `${truncateUtf8(stem, maxBytes - Buffer.byteLength(ext, 'utf8'))}${ext}` || 'attachment';
}

function stagingDir(integration: Integration): string {
  return path.resolve(ownerScopedImUserDataPath(ROOT_DIR, integration, STAGING_DIR));
}

async function sweepStaleStaging(dir: string, now: number, assertWritable?: () => void): Promise<void> {
  const last = lastSweepAt.get(dir) ?? 0;
  if (now - last < SWEEP_INTERVAL_MS) return;
  lastSweepAt.set(dir, now);
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return;
  }
  let retained: Set<string> | undefined;
  async function inboxFiles(): Promise<Set<string>> {
    const paths = new Set<string>();
    for (const payload of await loadAllQueueSnapshotPayloads(true)) {
      for (const entry of JSON.parse(payload)) {
        if (entry?.type !== 'task-inbox-ingress') continue;
        const body = JSON.parse(entry.value);
        for (const attachment of body.event?.attachments ?? []) {
          if (typeof attachment.absPath === 'string') paths.add(path.resolve(attachment.absPath));
        }
      }
    }
    return paths;
  }
  let retainedRead: Promise<Set<string>> | undefined;
  await Promise.all(
    names.map(async (name) => {
      const candidate = path.join(dir, name);
      try {
        const stat = await fs.lstat(candidate);
        if (stat.isFile() && now - stat.mtimeMs > STAGING_MAX_AGE_MS) {
          if (!retained) {
            try {
              retained = await (retainedRead ??= inboxFiles());
            } catch (error) {
              if (!isDbClientNotReadyError(error)) return;
              retained = new Set();
            }
          }
          if (isWithin(imAttachmentsRoot(), dir) && !retained.has(candidate)) {
            assertWritable?.();
            await fs.rm(candidate, { force: true });
          }
        }
      } catch {
      }
    }),
  );
}

export async function stageInboundFile(params: {
  integration: Integration;
  buffer: Uint8Array;
  fileName: string;
}, assertWritable?: () => void): Promise<{ absPath: string; discard: () => Promise<void> }> {
  const dir = stagingDir(params.integration);
  assertWritable?.();
  await fs.mkdir(dir, { recursive: true });
  void sweepStaleStaging(dir, Date.now(), assertWritable).catch(() => undefined);
  const absPath = path.join(dir, `${randomUUID()}-${sanitizeInboundFileName(params.fileName)}`);
  if (!isWithin(dir, absPath)) throw new Error('IM_INBOUND_FILE_PATH_OUT_OF_BOUNDS');
  assertWritable?.();
  const discard = () => fs.rm(absPath, { force: true });
  if (!assertWritable) {
    await fs.writeFile(absPath, params.buffer, { flag: 'wx' });
    return { absPath, discard };
  }
  const file = await fs.open(absPath, 'wx');
  try {
    try {
      assertWritable();
      await file.writeFile(params.buffer);
    } finally {
      await file.close();
    }
  } catch (error) {
    await discard();
    throw error;
  }
  return { absPath, discard };
}

export const inboundFileStaging: IMHostFileStaging = { stage: stageInboundFile };

export async function adoptStagedInboundFiles(
  sessionId: string,
  attachments: readonly IMAttachment[],
  retainStaging = false,
): Promise<void> {
  if (attachments.length === 0) return;
  const root = path.resolve(ownerScopedImUserDataPath(ROOT_DIR));
  for (const attachment of attachments) {
    const source = path.resolve(attachment.absPath);
    if (!isWithin(root, source)) continue;
    const parts = path.relative(root, source).split(path.sep);
    const [integration, bucket] = parts;
    const fileName = parts[parts.length - 1];
    const fromStaging = bucket === STAGING_DIR && parts.length === 3;
    const fromOtherSession =
      bucket === SESSIONS_DIR && parts.length === 4 && parts[2] !== sessionId;
    if (!integration || !fileName || (!fromStaging && !fromOtherSession)) continue;
    const sessionsRoot = path.resolve(root, integration, SESSIONS_DIR);
    const targetDir = path.resolve(sessionsRoot, sessionId);
    if (!isWithin(sessionsRoot, targetDir)) continue;
    const target = path.join(
      targetDir,
      fromStaging ? fileName : `${randomUUID()}-${fileName.replace(UUID_PREFIX, '')}`,
    );
    try {
      await fs.mkdir(targetDir, { recursive: true });
      if (fromStaging && !retainStaging) {
        try {
          await fs.rename(source, target);
        } catch {
          await fs.copyFile(source, target);
          await fs.rm(source, { force: true }).catch(() => undefined);
        }
      } else {
        await fs.copyFile(source, target);
      }
      attachment.absPath = target;
    } catch (err) {
      log.warn('adopt IM inbound file failed (kept original path)', {
        sessionId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

export function imAttachmentsRoot(): string {
  return path.resolve(ownerScopedImUserDataPath(ROOT_DIR));
}

export async function removeImSessionAttachmentDirs(
  sessionId: string,
  root: string = imAttachmentsRoot(),
): Promise<void> {
  let integrations: string[];
  try {
    integrations = await fs.readdir(root);
  } catch {
    return;
  }
  await Promise.all(
    integrations.map(async (integration) => {
      const sessionsRoot = path.resolve(root, integration, SESSIONS_DIR);
      const target = path.resolve(sessionsRoot, sessionId);
      if (!isWithin(sessionsRoot, target)) return;
      await fs.rm(target, { recursive: true, force: true });
    }),
  );
}

export function resetInboundFileStagingForTests(): void {
  lastSweepAt.clear();
}

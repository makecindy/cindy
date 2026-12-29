import fs from 'node:fs/promises';
import { recordBlob, type LedgerDb } from '../../../../desktop/src/main/cindy-media/ledger.js';
import { getSharp } from '../../../../desktop/src/main/utils/lazySharp.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { hostBlobStore } from '../../media-store.js';
import {
  defaultHostBotCreationDraftStore,
  type HostBotCreationDraftScope,
  type HostBotCreationDraftStore,
} from './botCreationDraftCore.js';

const MAX_AVATAR_SOURCE_BYTES = 32 * 1024 * 1024;
const AVATAR_DIMENSION_PX = 256;

export interface HostMediaInvocationResult {
  ok: boolean;
  models?: unknown;
  invocation_id?: unknown;
  input_schema?: unknown;
  status?: unknown;
  errorCode?: unknown;
  xdt_image_urls?: unknown;
}

export interface HostBotCreationAvatarPorts {
  callCindyMedia: ((args: Record<string, unknown>) => Promise<HostMediaInvocationResult>) | null;
  blobStore?: Pick<typeof hostBlobStore, 'resolveSafe' | 'writeBlob'>;
  recordBlobEntry?: typeof recordBlob;
  pollIntervalMs?: number;
  maxWaitMs?: number;
  now?: () => number;
  store?: HostBotCreationDraftStore;
}

async function renderSquareAvatarPng(sourceBytes: Buffer): Promise<Buffer> {
  const sharp = getSharp();
  const metadata = await sharp(sourceBytes).metadata();
  const width = metadata.width ?? 0;
  const height = metadata.height ?? 0;
  if (width < 1 || height < 1) {
    throw new Error('INVITATION_AVATAR_INVALID');
  }
  const side = Math.min(width, height);
  return sharp(sourceBytes)
    .extract({
      left: Math.floor((width - side) / 2),
      top: Math.floor((height - side) / 2),
      width: side,
      height: side,
    })
    .resize(AVATAR_DIMENSION_PX, AVATAR_DIMENSION_PX, { fit: 'fill' })
    .png()
    .toBuffer();
}

export function createHostBotCreationAvatarGenerator(ports: HostBotCreationAvatarPorts) {
  const store = ports.store ?? defaultHostBotCreationDraftStore;
  const blobStore = ports.blobStore ?? hostBlobStore;
  const recordEntry = ports.recordBlobEntry ?? recordBlob;
  const pollIntervalMs = ports.pollIntervalMs ?? 2_000;
  const maxWaitMs = ports.maxWaitMs ?? 120_000;
  const now = ports.now ?? Date.now;
  const inFlight = new Map<string, Promise<{ avatarImageBase64: string }>>();

  return async function generateAvatar(
    token: unknown,
    scope: HostBotCreationDraftScope,
  ): Promise<{ avatarImageBase64: string }> {
    const assertWritable = () => {
      scope.signal.throwIfAborted();
      scope.assertWritable();
    };
    assertWritable();
    if (typeof token !== 'string' || !token) {
      throwIpcError('INVALID_PARAMS', 'Invalid draft');
    }
    if (!ports.callCindyMedia) {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Cindy media image generation runtime is unavailable in Host');
    }
    const callMedia = ports.callCindyMedia;
    const readDraft = () =>
      store.read(token, {
        client: scope.client,
        owner: scope.owner,
        ownerGeneration: scope.ownerGeneration,
        clientEpoch: scope.clientEpoch,
        documentId: scope.documentId,
        documentSignal: scope.documentSignal,
        nativeHostInstance: scope.nativeHostInstance,
        assertCurrent: assertWritable,
        now,
      });
    const entry = readDraft();
    const flightKey = `${scope.owner}:${scope.ownerGeneration}:${scope.clientEpoch}:${token}`;
    const existing = inFlight.get(flightKey);
    if (existing) return existing;

    const run = (async () => {
      let invocationId = entry.avatarInvocationId;
      if (!invocationId) {
        const catalog = await callMedia({ action: 'list_models', capability: 'image.generate' });
        readDraft();
        if (!catalog.ok || !Array.isArray(catalog.models)) {
          throwIpcError('PRECONDITION_FAILED', '当前没有可用的图像模型');
        }
        const models = catalog.models as Array<{ id: string; provider_id: string }>;
        const chosen = models.find((candidate) => candidate.provider_id === 'xd') ?? models[0];
        if (!chosen) {
          throwIpcError('PRECONDITION_FAILED', '当前没有可用的图像模型');
        }
        const prepared = await callMedia({
          action: 'prepare',
          capability: 'image.generate',
          modelId: chosen.id,
          providerId: chosen.provider_id,
        });
        readDraft();
        const schema = prepared.input_schema as
          | { properties?: Record<string, unknown>; required?: string[] }
          | undefined;
        if (
          !prepared.ok ||
          typeof prepared.invocation_id !== 'string' ||
          !schema?.properties?.prompt ||
          schema.required?.some((key) => key !== 'prompt')
        ) {
          throwIpcError('PRECONDITION_FAILED', '当前没有可用的图像模型');
        }
        invocationId = prepared.invocation_id;
        entry.avatarInvocationId = invocationId;
      }

      readDraft();
      let result = await callMedia({
        action: 'request',
        invocationId,
        body: { prompt: entry.draft.avatarPrompt },
      });
      readDraft();
      if (!result.ok && result.errorCode === 'INVOCATION_ALREADY_USED') {
        result = await callMedia({ action: 'poll', invocationId });
        readDraft();
      }
      const deadline = now() + maxWaitMs;
      while (result.ok && result.status !== 'complete' && now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
        readDraft();
        result = await callMedia({ action: 'poll', invocationId });
        readDraft();
      }
      const urls = result.xdt_image_urls;
      if (!result.ok || result.status !== 'complete' || !Array.isArray(urls) || typeof urls[0] !== 'string') {
        throw new Error('INVITATION_AVATAR_UNAVAILABLE');
      }
      const source = blobStore.resolveSafe(urls[0]);
      const stat = await fs.stat(source.absPath);
      readDraft();
      if (stat.size > MAX_AVATAR_SOURCE_BYTES) {
        throw new Error('INVITATION_AVATAR_TOO_LARGE');
      }
      const rawBytes = await fs.readFile(source.absPath);
      readDraft();
      const pngBuffer = await renderSquareAvatarPng(rawBytes);
      readDraft();
      const written = await blobStore.writeBlob({ buffer: pngBuffer, mimeType: 'image/png' });
      readDraft();
      await recordEntry(
        {
          hash: written.hash,
          ext: written.ext,
          mimeType: written.mimeType,
          bytes: written.bytes,
          isCache: false,
        },
        scope.client.drizzle as LedgerDb,
      );
      delete entry.avatarInvocationId;
      scope.assertDelivery();
      const persisted = await fs.readFile(blobStore.resolveSafe(written.url).absPath);
      scope.assertDelivery();
      return { avatarImageBase64: persisted.toString('base64') };
    })();

    inFlight.set(flightKey, run);
    try {
      return await run;
    } finally {
      if (inFlight.get(flightKey) === run) inFlight.delete(flightKey);
    }
  };
}

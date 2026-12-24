import { createHash } from 'node:crypto';

import {
  remoteResourceRegistry,
  RemoteResourceRegistryError,
  type RemoteResourceProvider,
} from '../device-link/remoteResourceRegistry.js';
import { cancelImport, importJob, latestImportJob, beginImportRecovery, recoverInterruptedImports, startImport } from './executor.js';
import { resolveTerminalCopy, terminalResource } from './terminalRelay.js';
import { scanImportSources } from './scan.js';
import { captureImportRequest } from './sessionImportOwnership.js';
import { SESSION_IMPORT_KEY_RE, type ImportJobView, type ImportSourceId } from './types.js';

export const SESSION_IMPORT_COLLECTION = 'session-import';
export const SESSION_IMPORT_PRIMITIVE = 'session-import';
export const SESSION_IMPORT_EXTENDED_SOURCES_PRIMITIVE = 'session-import-sources-v2';
const LEGACY_MOBILE_SOURCES = new Set<ImportSourceId>([
  'claude', 'codex', 'pi', 'opencode', 'gemini', 'cursor',
  'qwen', 'kimi', 'factory', 'workbuddy', 'deepseek',
]);
const TERMINAL_RELAY = 'terminal-relay-v1';
const KIND = 'import';
const MAX_CANDIDATES = 1000;
const MAX_KEYS = 400;

const groupToken = (key: string) => createHash('sha256').update(key).digest('hex').slice(0, 16);

function jobData(job: ImportJobView, supportsExtended: boolean) {
  const items = supportsExtended
    ? job.items
    : job.items.filter((it) => LEGACY_MOBILE_SOURCES.has(it.source));
  return {
    kind: 'job' as const,
    requestId: job.requestId,
    status: job.status,
    items: items.map((it) => ({
      key: it.key,
      source: it.source,
      title: it.title,
      status: it.status,
      step: it.step,
      messagesWritten: it.messagesWritten,
      mode: it.mode,
      harness: !supportsExtended && it.harness === 'acp' ? 'cc' : it.harness,
      ...(supportsExtended && it.harnessLabel ? { harnessLabel: it.harnessLabel } : {}),
      issue: it.issue,
      sessionId: it.status === 'ready' || it.status === 'action' ? it.sessionId : null,
    })),
  };
}

function resource(id: string, data: unknown) {
  return {
    ref: { collectionId: SESSION_IMPORT_COLLECTION, kind: KIND, id },
    revision: '1',
    display: { title: 'Import' },
    links: [],
    blocks: [{ id: 'import', primitive: SESSION_IMPORT_PRIMITIVE, fallbackMarkdown: 'Session import', data }],
  };
}

export function createSessionImportRemoteProvider(): RemoteResourceProvider {
  return {
    collection: {
      id: SESSION_IMPORT_COLLECTION,
      resourceKind: KIND,
      title: 'Import',
      placement: 'hidden',
      icon: { name: 'import', fallbackText: '↓' },
    },
    async list() {
      return { collectionId: SESSION_IMPORT_COLLECTION, revision: '1', items: [] };
    },
    async get(_context, request) {
      if (!request.client.primitives.includes(SESSION_IMPORT_PRIMITIVE)) {
        throw new RemoteResourceRegistryError('UNSUPPORTED_CAPABILITY', 'client does not render session import');
      }
      const supportsExtended = request.client.primitives.includes(SESSION_IMPORT_EXTENDED_SOURCES_PRIMITIVE);
      const id = request.ref.id;
      const relay = request.client.primitives.includes(TERMINAL_RELAY);
      if (relay && id.startsWith('terminal:')) return resource(id, await terminalResource(id));
      if (id === 'scan' || id === 'scan:force') {
        beginImportRecovery();
        const scan = await scanImportSources(id === 'scan:force');
        const visible = scan.candidates
          .filter((c) => !c.hidden && (supportsExtended || LEGACY_MOBILE_SOURCES.has(c.source)))
          .sort((a, b) => b.updatedAt - a.updatedAt);
        return resource(id, {
          kind: 'scan',
          ...(relay ? { terminalRelay: true } : {}),
          total: visible.length,
          candidates: visible.slice(0, MAX_CANDIDATES).map((c) => ({
            key: c.key,
            source: c.source,
            title: c.title,
            group: c.dialogue ? 'dialogue' : groupToken(c.groupKey),
            groupName: c.dialogue ? '' : c.groupName,
            dialogue: c.dialogue,
            updatedAt: c.updatedAt,
            archived: c.archived,
            sizeBytes: c.sizeBytes,
            missingDir: c.missingDir === true,
            unsupported: !!c.unsupportedVersion,
          })),
          hiddenTotal: scan.hiddenCounts.cindy + scan.hiddenCounts.temp + scan.hiddenCounts.internal + scan.hiddenCounts.imported,
        });
      }
      if (id.startsWith('job:')) {
        const captured = captureImportRequest();
        await recoverInterruptedImports();
        captured.preSend();
        const requestId = id.slice('job:'.length);
        const job = requestId === 'latest' ? latestImportJob() : importJob(requestId);
        const visibleJob = job && (supportsExtended || job.items.some((it) => LEGACY_MOBILE_SOURCES.has(it.source)))
          ? job
          : null;
        return resource(id, visibleJob ? jobData(visibleJob, supportsExtended) : { kind: 'job', requestId, status: 'missing', items: [] });
      }
      throw new RemoteResourceRegistryError('NOT_FOUND', 'unknown session import resource');
    },
    async invoke(_context, request) {
      const supportsExtended = request.client.primitives.includes(SESSION_IMPORT_EXTENDED_SOURCES_PRIMITIVE);
      if (request.actionId === 'continue-terminal' && request.client.primitives.includes(TERMINAL_RELAY)
        && request.client.primitives.includes(SESSION_IMPORT_PRIMITIVE)) {
        const { id, revision, confirmed } = request.input ?? {};
        if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id) ||
          typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision) || confirmed !== true) {
          throw new RemoteResourceRegistryError('INVALID_PARAMS', 'terminal preview required');
        }
        const captured = captureImportRequest();
        const { key, copy } = await resolveTerminalCopy(id, revision);
        captured.preSend();
        _context.assertWrite?.();
        const job = await startImport([key], copy);
        return { result: jobData(job, supportsExtended), effects: [] };
      }
      if (request.actionId === 'import') {
        const raw = request.input?.keys;
        const keys = Array.isArray(raw) ? raw.filter((k): k is string => typeof k === 'string' && SESSION_IMPORT_KEY_RE.test(k)) : [];
        if (keys.length === 0 || keys.length > MAX_KEYS) throw new RemoteResourceRegistryError('INVALID_PARAMS', 'keys');
        const job = await startImport(keys);
        return {
          result: jobData(job, supportsExtended),
          effects: [{ kind: 'navigate', target: { kind: 'resource', ref: { collectionId: SESSION_IMPORT_COLLECTION, kind: KIND, id: `job:${job.requestId}` } } }],
        };
      }
      if (request.actionId === 'cancel') {
        const requestId = typeof request.input?.requestId === 'string' ? request.input.requestId : '';
        if (!requestId) throw new RemoteResourceRegistryError('INVALID_PARAMS', 'requestId');
        return { result: { cancelled: cancelImport(requestId) }, effects: [] };
      }
      throw new RemoteResourceRegistryError('INVALID_PARAMS', 'unknown action');
    },
  };
}

export function registerSessionImportRemoteResource(): void {
  remoteResourceRegistry.register(createSessionImportRemoteProvider());
}

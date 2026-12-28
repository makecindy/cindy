import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import path from 'node:path';
import type { HostIpcHandlerContext as Caller } from '@cindy/maker-shared/host-ipc-registry';
import { activeOwnerScopeKey } from '../../../../desktop/src/main/appSessionState.js';
import { createBlobStore } from '../../../../desktop/src/main/cindy-media/blobStore.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { createImageCacheStore } from '../../../../desktop/src/main/imageCacheStore.js';
import { getActiveTeamByLead } from '../../../../desktop/src/main/localDb/orcaTeamStore.js';
import { collectClaudeSdkSessionIds } from '../../../../desktop/src/main/maker-host/claude-transcript-relocation.js';
import { legacyCodexAccountHome } from '../../../../desktop/src/main/maker-host/codex-account-path.js';
import { createCodexLocalSessions } from '../../../../desktop/src/main/maker-host/codexLocalSessionsCore.js';
import { defaultClaudeConfigDirCandidates } from '../../../../desktop/src/main/maker-orchestration/claudeTranscriptAnchors.js';
import { createReservedMediaResolver, RESERVED_MODEL_MIME_BY_EXT, RESERVED_VIDEO_MIME_BY_EXT, reservedModelHosts,
  reservedVideoHosts } from '../../../../desktop/src/main/reservedMediaUrlCore.js';
import { createSessionShareExporter, type SessionShareExportPorts } from '../../../../desktop/src/main/session-share/sessionShareExportCore.js';
import { sessionShareFileName } from '../../../../desktop/src/main/session-share/sessionShareFileName.pure.js';
import type { ShareSaveSelection } from '../../../../desktop/src/main/session-share/sessionShareWindowCore.js';
import { readBoundClaudeConfigDir } from '../../../../desktop/src/main/subscription-accounts/store.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { isIpcErrorCode } from '../../../../desktop/src/shared/ipc-errors.js';
import type { RecordOwner } from '../../assembly/account-record-operations-stage5.js';
import type { DocumentRegistration } from '../../assembly/request-document.js';
import { createAccountRecordSources } from '../account-record-sources.js';
import { createHostCodexThreadStorage } from '../codex-thread-storage.js';
import type { SharedWiringServices } from '../../assembly/wiring/services.js';
import type { SessionShareImportServices } from './sessionShareImportCore.js';

export interface SessionShareExportSources {
  appVersion(): string;
}

type Ticket = { registration: DocumentRegistration; owner: RecordOwner; sessionId: string; expires: number };
export type SessionShareExportInput = { start: true; sessionId: string } |
  { ticket: string; target: ShareSaveSelection; password?: string | null; excludeMedia?: boolean };

const TICKET_MS = 15 * 60_000;
const MAX_TICKETS = 64;

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Task export unavailable');
}

function sameOwner(a: RecordOwner, b: RecordOwner | null) {
  return !!b && a.ownerId === b.ownerId && a.generation === b.generation && a.clientEpoch === b.clientEpoch &&
    a.profile === b.profile && a.db === b.db && a.lease === b.lease && a.holdGeneration === b.holdGeneration;
}

function exportPorts(owner: RecordOwner, sources: SessionShareExportSources, check: () => void): SessionShareExportPorts {
  const profile = () => owner.profile;
  const images = createImageCacheStore(profile);
  const blobs = createBlobStore({ getUserDataDir: profile });
  const codex = createCodexLocalSessions({ getUserDataDir: profile, assertCurrent: check });
  const history = createHostCodexThreadStorage({ profileDir: owner.profile, check,
    accounts: { codexAccountHome: id => legacyCodexAccountHome(owner.profile, owner.ownerId, id) } });
  const videos = createReservedMediaResolver('xdt-video', reservedVideoHosts(profile), RESERVED_VIDEO_MIME_BY_EXT);
  const models = createReservedMediaResolver('xdt-model', reservedModelHosts(profile), RESERVED_MODEL_MIME_BY_EXT);
  return {
    activeOwnerScopeKey,
    getDbClient: () => { check(); return owner.db; },
    getActiveTeamByLead: id => getActiveTeamByLead(id),
    collectClaudeSdkSessionIds,
    dumpCodexThreadStateRows: (id, storage) => codex.dumpCodexThreadStateRows(id, storage),
    readCodexThreadStorageReadOnly: history.readCodexThreadStorageReadOnly,
    defaultClaudeConfigDirCandidates,
    readBoundClaudeConfigDir,
    resolveImageUrl: images.resolveSafe,
    resolveVideoUrl: videos,
    resolveModelUrl: models,
    resolveCindyMediaUrl: url => blobs.resolveSafe(url),
    cindyMediaBlobsRoot: () => blobs.getBlobsRoot(),
    legacyMediaRoot: () => path.join(owner.profile, 'cc-agent'),
    appVersion: sources.appVersion,
  };
}

export function createSessionShareExportService(services: SessionShareImportServices & Pick<SharedWiringServices, 'hostLog'>, sources: SessionShareExportSources) {
  const authority = services.taskWriteAdmission;
  const owners = createAccountRecordSources({
    profileDir: services.profileDir,
    lease: () => services.sessionControlAdmission?.current() ?? services.admission,
    profileHoldGeneration: () => authority.profileHoldGeneration(),
    assertWritable: () => authority.assertWritable(),
    publish: () => {},
  });
  const tickets = new Map<string, Ticket>();
  let closed = false;

  function capture(ctx: Caller) {
    if (getDeviceLinkInvokeContext() || ctx.caller !== 'local' || !ctx.callerDocument || !ctx.registerReplyCheck)
      throwIpcError('PERMISSION_DENIED', 'Original export window required');
    if (closed) unavailable();
    const owner = owners.current() ?? unavailable();
    const scope = services.captureDocument(ctx) ?? unavailable();
    const check = () => {
      scope.assertCurrent();
      if (closed || !sameOwner(owner, owners.current())) unavailable();
      authority.assertWritable();
    };
    check();
    return { owner, registration: scope.registration, check };
  }

  async function begin(ctx: Caller, sessionId: string) {
    const { owner, registration, check } = capture(ctx);
    const row = await owner.db.queryOne<{ title: string | null }>('SELECT title FROM sessions WHERE id = ? LIMIT 1', [sessionId]);
    check();
    if (!row) throwIpcError('NOT_FOUND', 'Task unavailable');
    const now = Date.now();
    for (const [key, ticket] of tickets) if (ticket.expires <= now || ticket.registration.signal.aborted) tickets.delete(key);
    if (tickets.size >= MAX_TICKETS) tickets.delete(tickets.keys().next().value!);
    const ticket = randomUUID();
    tickets.set(ticket, { registration, owner, sessionId, expires: now + TICKET_MS });
    return { ticket, fileName: sessionShareFileName(row.title) };
  }

  return {
    async export(ctx: Caller, input: SessionShareExportInput) {
      if ('start' in input) return begin(ctx, input.sessionId);
      const { owner, registration, check } = capture(ctx);
      const grant = tickets.get(input.ticket) ?? unavailable();
      tickets.delete(input.ticket);
      const { target } = input;
      if (Date.now() >= grant.expires || grant.registration !== registration || target.document !== registration.document ||
          !sameOwner(grant.owner, owner)) throwIpcError('PERMISSION_DENIED', 'Original export window required');
      const directory = path.dirname(target.file);
      const current = () => {
        check();
        const stat = statSync(directory, { bigint: true, throwIfNoEntry: false });
        if (!stat?.isDirectory() || String(stat.dev) !== target.dev || String(stat.ino) !== target.ino)
          throwIpcError('PRECONDITION_FAILED', 'Export directory changed');
      };
      try {
        return await createSessionShareExporter(exportPorts(owner, sources, check)).exportSessionShare({
          sessionId: grant.sessionId, targetPath: target.file, password: input.password || null, excludeMedia: input.excludeMedia === true, pinTarget: false,
        }, current);
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        services.hostLog.warn('session share export failed', { sessionId: grant.sessionId, code });
        throwIpcError(isIpcErrorCode(code) ? code : 'SHARE_EXPORT_FAILED', error instanceof Error ? error.message : String(error));
      }
    },
    close() {
      closed = true;
      tickets.clear();
    },
  };
}

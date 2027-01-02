import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { constants, lstatSync, realpathSync, statSync, type BigIntStats } from 'node:fs';
import { open } from 'node:fs/promises';
import { assertProjectRootSync } from '@cindy/maker-core/project-root-identity';
import type { HostIpcHandlerContext as Caller } from '@cindy/maker-shared/host-ipc-registry';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { SHARE_FILE_READ_LIMIT_BYTES } from '../../../../desktop/src/main/session-share/sessionShareImportCore.js';
import type { ShareDirectorySelection, ShareFileSelection } from '../../../../desktop/src/main/session-share/sessionShareWindowCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { RecordOwner } from '../../assembly/account-record-operations-stage5.js';
import type { DocumentRegistration } from '../../assembly/request-document.js';
import type { SharedWiringServices } from '../../assembly/wiring/services.js';
import { createAccountRecordSources } from '../account-record-sources.js';
import { createShareImportDrafts } from './shareImportDrafts.js';
import type { SessionShareImportPlatform } from './sessionShareImportPlatform.js';

export type SessionShareImportServices = Pick<SharedWiringServices,
  'profileDir' | 'admission' | 'sessionControlAdmission' | 'taskWriteAdmission' | 'captureDocument' | 'eventHub'>;

type Drafts = ReturnType<typeof createShareImportDrafts>;
type Check = () => void;
type CommitInput = Parameters<Drafts['commit']>[1] & { directory?: ShareDirectorySelection };
type Ticket = { registration: DocumentRegistration; expires: number };
type Pending = { registration: DocumentRegistration; selected: ShareFileSelection };

const TICKET_MS = 120_000;
const MAX_TICKETS = 64;

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Original share import unavailable');
}

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'The selected share file changed; choose it again');
}

function denied(): never {
  throwIpcError('PERMISSION_DENIED', 'Original import window required');
}

function verifySelection(selected: ShareFileSelection) {
  const verify = (stat: BigIntStats) => {
    if (!stat.isFile() || !stat.ino || String(stat.dev) !== selected.dev || String(stat.ino) !== selected.ino ||
        String(stat.ctimeNs) !== selected.ctime || String(stat.size) !== selected.size) changed();
  };
  const name = () => {
    if (realpathSync.native(selected.file) !== selected.file) changed();
    verify(lstatSync(selected.file, { bigint: true }));
  };
  return { verify, name };
}

async function readSelection(selected: ShareFileSelection, check: Check) {
  const { verify, name } = verifySelection(selected);
  const size = Number(selected.size);
  if (!Number.isSafeInteger(size) || size < 0) changed();
  if (size > SHARE_FILE_READ_LIMIT_BYTES) throwIpcError('SHARE_FILE_INVALID', 'file too large');
  check();
  name();
  const handle = await open(selected.file, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    verify(await handle.stat({ bigint: true }));
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < bytes.length) {
      check();
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) changed();
      offset += bytesRead;
    }
    verify(await handle.stat({ bigint: true }));
    check();
    name();
    return bytes;
  } finally { await handle.close(); }
}

function local(ctx: Caller) {
  if (getDeviceLinkInvokeContext() || ctx.caller !== 'local' || !ctx.callerDocument || !ctx.registerReplyCheck) denied();
}

export function createSessionShareImportService(services: SessionShareImportServices, platform: SessionShareImportPlatform) {
  const authority = services.taskWriteAdmission;
  const lease = () => services.sessionControlAdmission?.current() ?? services.admission;
  const owners = createAccountRecordSources({
    profileDir: services.profileDir,
    lease,
    profileHoldGeneration: () => authority.profileHoldGeneration(),
    assertWritable: () => authority.assertWritable(),
    publish: event => services.eventHub.publish({ ...event, ownerStamp: authority.readOwnerStamp() }),
  });
  const tickets = new Map<string, Ticket>();
  const selection = new AsyncLocalStorage<Pending>();
  const directories = new AsyncLocalStorage<ShareDirectorySelection | undefined>();
  let active: { owner: RecordOwner; drafts: Drafts; life: AbortController } | undefined;
  let closed = false;

  function same(a: RecordOwner, b: RecordOwner) {
    return a.ownerId === b.ownerId && a.generation === b.generation && a.clientEpoch === b.clientEpoch &&
      a.profile === b.profile && a.accountDirectory === b.accountDirectory && a.db === b.db && a.lease === b.lease;
  }

  function drafts(): Drafts {
    if (closed) unavailable();
    const owner = owners.current() ?? unavailable();
    if (active && same(active.owner, owner)) return active.drafts;
    active?.life.abort();
    active = undefined;
    tickets.clear();
    const life = new AbortController();
    const profile = owner.profile;
    const instance = createShareImportDrafts({
      current: owners.current,
      lifetime: life.signal,
      captureDocument(ctx, _stamp, current) {
        const scope = services.captureDocument(ctx);
        return scope && { ...scope, assertCurrent() { scope.assertCurrent(); current.assertCurrent(); } };
      },
      async pick(scope) {
        const pending = selection.getStore() ?? unavailable();
        if (pending.registration !== scope.registration || pending.selected.document !== scope.registration.document) denied();
        const bytes = await readSelection(pending.selected, scope.assertCurrent);
        const { name } = verifySelection(pending.selected);
        return { registration: pending.registration, bytes, file: pending.selected.file, check: name };
      },
      authorizeDirectory(doc, directory) {
        const proof = directories.getStore();
        if (!proof || proof.document !== doc.document || proof.path !== directory)
          throwIpcError('WRITABLE_DIRECTORY_AUTHORIZATION_REQUIRED', 'Choose the working directory again');
        const moved = (): never => throwIpcError('WRITABLE_DIRECTORY_TARGET_CHANGED', 'Working directory changed after it was selected');
        const verify = () => {
          let canonical = '';
          try {
            canonical = realpathSync.native(directory);
            assertProjectRootSync({ path: proof.canonical, canonical: proof.canonical, ancestors: proof.ancestors });
          } catch { moved(); }
          const stat = statSync(proof.canonical, { bigint: true, throwIfNoEntry: false });
          if (canonical !== proof.canonical || !stat?.isDirectory() || String(stat.dev) !== proof.dev || String(stat.ino) !== proof.ino)
            moved();
        };
        verify();
        return verify;
      },
      ports: platform.ports(profile),
      mediaFiles: id => platform.mediaFiles(profile, id),
      recycle: () => unavailable(),
      async finalized(submission, check) {
        check();
        if (submission.receipt.replacedSessions.length) unavailable();
        const created = { sessionId: submission.receipt.sessionId,
          ownerStamp: { dataOwnerId: owner.ownerId, ownerGeneration: owner.generation } };
        services.eventHub.publish({ type: 'session_changed', action: 'create', ...created });
        services.eventHub.publish({ type: 'session_created', ...created });
      },
    });
    active = { owner, drafts: instance, life };
    return instance;
  }

  function begin(ctx: Caller) {
    local(ctx);
    drafts();
    const scope = services.captureDocument(ctx) ?? unavailable();
    scope.assertCurrent();
    authority.assertWritable();
    const now = Date.now();
    for (const [key, ticket] of tickets) if (ticket.expires <= now || ticket.registration.signal.aborted) tickets.delete(key);
    if (tickets.size >= MAX_TICKETS) unavailable();
    const ticket = randomUUID();
    tickets.set(ticket, { registration: scope.registration, expires: now + TICKET_MS });
    return { ticket };
  }

  async function inspect(ctx: Caller, input: { start: true } | { ticket: string; selected: ShareFileSelection }) {
    if ('start' in input) return begin(ctx);
    local(ctx);
    const grant = tickets.get(input.ticket) ?? unavailable();
    tickets.delete(input.ticket);
    if (Date.now() >= grant.expires || grant.registration.signal.aborted || grant.registration.document !== ctx.callerDocument ||
        input.selected.document !== grant.registration.document) denied();
    const service = drafts();
    return selection.run({ registration: grant.registration, selected: input.selected }, () => service.inspect(ctx));
  }

  return {
    inspect,
    unlock(ctx: Caller, input: { draftId: string; password: string }) {
      local(ctx);
      return drafts().unlock(ctx, input);
    },
    cancel(ctx: Caller, input: { draftId: string }) {
      local(ctx);
      return drafts().cancel(ctx, input);
    },
    commit(ctx: Caller, input: CommitInput) {
      local(ctx);
      const { directory, ...choices } = input;
      if (choices.overwrite === true)
        throwIpcError('PRECONDITION_FAILED', 'Replacing an imported task is unavailable until shared-task closure moves to Host');
      const service = drafts();
      return directories.run(directory, () => service.commit(ctx, choices));
    },
    close() {
      closed = true;
      tickets.clear();
      active?.life.abort();
      active = undefined;
    },
  };
}

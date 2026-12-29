import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveAppSession, isAppSessionBoundaryPending, LOCAL_DATA_OWNER_ID } from '../../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { captureDomainAdmission, type DomainAdmissionLease } from '../../assembly/domain-admission.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';

type Lease = DomainAdmissionLease & { assertDeliveryCurrent?(): void };
type Scope = RequestDocumentScope & { assertBeforeCommit(): void; readonly document?: { assertCurrent(): void } };

export interface BotGroupReadGrantPorts {
  profile: string;
  realm(): string;
  admission(): Lease | null;
  groupEntry(): object | null;
}

export interface BotGroupReadAuthority {
  readonly mode: 'cloud' | 'local';
  assertReadable(room?: string): void;
  assertWritable(room?: string): void;
  retainWriter(room?: string): () => boolean;
}

function deny(): never { throwIpcError('PERMISSION_DENIED', 'Original document authorization required'); }

export function createBotGroupReadGrant(ports: BotGroupReadGrantPorts, original: DocumentRegistration) {
  return function capture(ctx: HostIpcHandlerContext, scope: Scope): BotGroupReadAuthority {
    const { registration } = scope;
    const { document, owner: { dataOwnerId: owner, ownerGeneration } } = registration;
    const { assertCallerAuthorized, registerReplyCheck } = ctx;
    const session = getActiveAppSession();
    const mode = session.mode === 'local' && owner === LOCAL_DATA_OWNER_ID ? 'local' : session.mode === 'cloud' ? 'cloud' : null;
    const lease = ports.admission();
    const entry = mode === 'cloud' ? ports.groupEntry() : null, realm = mode === 'cloud' ? ports.realm() : null;
    const db = getCurrentDbClientSnapshot();
    if (registration !== original || !mode || (mode === 'cloud' && (!entry || !realm)) || !lease || !owner || db?.userId !== owner ||
      session.dataOwnerId !== owner || ctx.caller !== 'local' || !document || !assertCallerAuthorized || !registerReplyCheck) deny();
    const sameSource = () => mode === 'local' || (ports.groupEntry() === entry && ports.realm() === realm);
    const signal = AbortSignal.any([scope.signal, ctx.signal, registration.signal]);
    let admitted: (() => void) | undefined;
    const delivery = () => {
      signal.throwIfAborted();
      const now = getActiveAppSession();
      if (now.mode !== session.mode || now.dataOwnerId !== owner || now.generation !== ownerGeneration ||
        scope.registration !== registration || ctx.callerDocument !== document || ctx.owner.dataOwnerId !== owner ||
        ctx.owner.ownerGeneration !== ownerGeneration || ports.admission() !== lease || !sameSource() ||
        db !== getCurrentDbClientSnapshot() || isAppSessionBoundaryPending()) deny();
      assertCallerAuthorized();
      scope.assertCurrent();
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    };
    delivery();
    registerReplyCheck(() => { try { delivery(); return true; } catch { return false; } });
    const assertWritable = () => {
      if (mode === 'local') deny();
      delivery();
      scope.assertBeforeCommit();
      admitted ??= captureDomainAdmission(ports.profile, lease);
      admitted();
    };
    const lasting = (document: { assertCurrent(): void }, admit: () => void) => {
      registration.signal.throwIfAborted();
      const now = getActiveAppSession();
      if (now.mode !== 'cloud' || now.dataOwnerId !== owner || now.generation !== ownerGeneration || ports.admission() !== lease ||
        !sameSource() || db !== getCurrentDbClientSnapshot()) deny();
      document.assertCurrent();
      lease.assertCurrent();
      admit();
    };
    return Object.freeze({
      mode,
      assertReadable: () => delivery(),
      assertWritable,
      retainWriter() {
        assertWritable();
        const { document } = scope;
        const admit = admitted;
        if (!document || !admit) deny();
        return () => { try { lasting(document, admit); return true; } catch { return false; } };
      },
    });
  };
}

import { AuthApiError } from '@cindy/auth-client';
import {
  captureLifecycleDocument, createAccountContactChangeHandlers, createLifecycleDeletionHandlers,
  assertLifecycleWriteCurrent, withLifecycleWriteCheck, withLifecycleRead, type AccountContactChangeDeps, type AccountDeletionIpcDeps, type AccountLifecycleDocument,
} from '../../../desktop/src/main/accountLifecycleMutationCore.js';
import {
  parseDesktopQrHandoffId, type DesktopQrHandoffDecisionResult, type DesktopQrHandoffResult, type DesktopQrHandoffStateResult,
} from '../../../desktop/src/shared/authIpc.js';
import { captureDomainAdmission, type DomainAdmissionLease } from './domain-admission.js';

interface AccountLifecyclePorts {
  profileDir: string;
  currentLease(): DomainAdmissionLease | null;
  assertDelivery?(signedOut: boolean): void;
  owner(): { id: string | null; epoch: number; realm: string };
  document(): AccountLifecycleDocument;
  deletion: Omit<AccountDeletionIpcDeps, 'scopeKey'>;
  contact: AccountContactChangeDeps;
  qr: {
    create(): Promise<DesktopQrHandoffResult>;
    state(id: string): Promise<DesktopQrHandoffStateResult>;
    decide(id: string, approve: boolean): Promise<DesktopQrHandoffDecisionResult>;
  };
}

export function bindAccountLifecycleDocument(ports: AccountLifecyclePorts) {
  const document = ports.document();
  const checkDocument = captureLifecycleDocument(document);
  const owner = { ...ports.owner() };
  const check = (localSessionCleared = false) => {
    checkDocument();
    const now = ports.owner();
    const confirmedSignOut = localSessionCleared && owner.id !== null && now.id === null && now.epoch === owner.epoch + 1;
    if (now.realm !== owner.realm || (!confirmedSignOut && (now.id !== owner.id || now.epoch !== owner.epoch))) {
      throw new AuthApiError('AUTH_FLOW_SUPERSEDED', 409, 'Account changed');
    }
  };
  const deletion = createLifecycleDeletionHandlers({ ...ports.deletion, scopeKey: () => String(owner.epoch), logWarn: message => ports.deletion.logWarn(message) });
  const contact = createAccountContactChangeHandlers(ports.contact,
    ports.assertDelivery ? () => { check(); ports.assertDelivery!(false); } : undefined);
  const handoffs = new Set<string>();
  const slot = document.generation;
  const teardown = () => { contact.cancel(slot); handoffs.clear(); };
  document.signal.addEventListener('abort', teardown, { once: true });
  function action<T>(write: boolean, operation: () => T, localSessionCleared?: (value: Awaited<T>) => boolean) {
    return async (): Promise<Awaited<T>> => {
      check();
      const lease = write ? captureDomainAdmission(ports.profileDir, ports.currentLease()) : undefined;
      const assertCurrent = () => { check(); lease?.(); };
      const value = await (write ? withLifecycleWriteCheck(assertCurrent, operation) : withLifecycleRead(operation));
      const signedOut = localSessionCleared?.(value) === true;
      check(signedOut);
      if (ports.assertDelivery) ports.assertDelivery(signedOut);
      else lease?.();
      return value;
    };
  }
  function requireHandoff(input: unknown): string {
    const id = parseDesktopQrHandoffId(input);
    if (!id || !handoffs.has(id)) throw new AuthApiError('AUTH_FLOW_SUPERSEDED', 409, 'Handoff unavailable');
    return id;
  }
  return {
    'auth:account-deletion:get-availability': action(true, deletion.getAvailability),
    'auth:account-deletion:request-challenge': action(true, deletion.requestChallenge),
    'auth:account-deletion:confirm': async (input: unknown) => {
      const { result } = await action(true, () => deletion.confirmWithCleanup(input), value => value.localSessionCleared)();
      return result;
    },
    'auth:account-deletion:get-status': action(false, deletion.getStatus),
    'auth:account-deletion:clear-receipt': action(true, deletion.clearReceipt),
    'auth:account-deletion:consume-restored-notice': action(true, deletion.consumeRestoredNotice),
    'auth:contact-change:get-availability': action(false, contact.getAvailability),
    'auth:contact-change:request-current-code': action(true, () => contact.requestCurrentCode(slot)),
    'auth:contact-change:verify-current-code': (code: unknown) => action(true, () => contact.verifyCurrentCode(slot, code))(),
    'auth:contact-change:request-new-code': (value: unknown) => action(true, () => contact.requestNewCode(slot, value))(),
    'auth:contact-change:confirm': (input: unknown) => action(true, () => contact.confirm(slot, input))(),
    'auth:contact-change:cancel': action(true, () => contact.cancel(slot)),
    'auth:qr-handoff:create': action(true, async () => {
      const result = await ports.qr.create();
      assertLifecycleWriteCurrent();
      if (result.success) handoffs.add(result.handoffId);
      return result;
    }),
    'auth:qr-handoff:state': (value: unknown) => action(true, () => ports.qr.state(requireHandoff(value)))(),
    'auth:qr-handoff:decide': (value: unknown, approve: unknown) => action(true, () => {
      if (typeof approve !== 'boolean') throw new AuthApiError('INVALID_PARAMS', 400, 'Invalid decision');
      return ports.qr.decide(requireHandoff(value), approve);
    })(),
  };
}

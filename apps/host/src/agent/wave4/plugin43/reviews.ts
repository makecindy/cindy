import { delistRequest } from '../../../../../desktop/src/shared/pluginContributionContract.js';
import { z } from 'zod';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { getCurrentDbClientSnapshot } from '../../../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import { ORGANIZATION_REVIEW_ID_PREFIX } from '../../../../../desktop/src/shared/pluginAuthor.js';
import { captureDomainAdmission, type DomainAdmissionLease } from '../../../assembly/domain-admission.js';
import type { RequestDocumentScope } from '../../../assembly/request-document.js';
import { authorReviewMembershipKey } from '../authorReviewIdentityCore.js';
import type { AuthorReviewScope, HostPluginContribPorts, HostPluginContribRuntime } from '../pluginContribRuntime.js';

type Grant = RequestDocumentScope & { assertBeforeCommit(): void };
type Lease = DomainAdmissionLease & { assertDeliveryCurrent(): void };
export interface PluginReviewPorts extends Pick<HostPluginContribPorts,
  'session' | 'ownerDataDir' | 'pluginEndpoint' | 'authEndpoint' | 'boundaryPending'> {
  profileDir: string;
  runtime(): HostPluginContribRuntime | null;
  auth: Pick<HostPluginContribPorts['auth'], 'state' | 'realm'>;
  admission(): Lease | null;
  profileHoldGeneration(): number;
  isHeldForDesktop(): boolean;
}

const id = z.string().min(1).max(256).refine(value => value !== '.' && value !== '..');
const mark = z.object({ pluginId: id, key: z.string().min(1).max(1024) }).strict();
const cancel = z.object({
  pluginId: id,
  release: z.object({ releaseId: id, sha256: z.string().regex(/^[a-f0-9]{64}$/), revision: z.string().datetime() }).strict(),
}).strict();

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'Original plugin review authority required');
}

function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success) throwIpcError('INVALID_PARAMS', 'Invalid review request');
  return result.data;
}

function membership(ports: PluginReviewPorts, owner: string) {
  const { user, isAuthenticated } = ports.auth.state();
  if (!isAuthenticated || user?.id !== owner || ports.boundaryPending() ||
      (user.membershipKind === 'org' ? !user.orgId : user.membershipKind !== 'personal' || !!user.orgId)) changed();
  return authorReviewMembershipKey(ports.auth.realm(), user);
}

export function createPluginReviewSource(ports: PluginReviewPorts) {
  return function capture(name: string, request: HostIpcHandlerContext, grant: Grant) {
    if (name !== 'plugin-contributions:review-updates' && name !== 'plugin-author:review-updates' &&
        name !== 'plugin-contributions:delist' && name !== 'plugin-contributions:mark-review-read' && name !== 'plugin-contributions:cancel-review') return null;
    const { registration, signal } = grant;
    const { document, owner, connection } = registration;
    const stamp = { ...owner };
    const { registerReplyCheck, assertCallerAuthorized } = request;
    if (!document || !stamp.dataOwnerId || !registerReplyCheck || !assertCallerAuthorized ||
        request.caller !== 'local' || !request.onReplyFinished) changed();
    grant.assertCurrent();
    const lease = ports.admission() ?? changed();
    const admitted = captureDomainAdmission(ports.profileDir, lease);
    const db = getCurrentDbClientSnapshot();
    if (!db || db.userId !== stamp.dataOwnerId) changed();
    const runtime = ports.runtime() ?? changed();
    const account = runtime.prepared.contributionOwnerKey();
    const member = stamp.dataOwnerId;
    const original = membership(ports, member);
    const root = ports.ownerDataDir(), endpoint = ports.pluginEndpoint(), auth = ports.authEndpoint();
    const generation = ports.profileHoldGeneration();

    const deliver = () => {
      signal.throwIfAborted();
      request.signal.throwIfAborted();
      registration.signal.throwIfAborted();
      grant.assertCurrent();
      assertCallerAuthorized();
      const session = ports.session();
      if (grant.signal !== signal || grant.registration !== registration || registration.connection !== connection ||
          registration.document !== document || request.callerDocument !== document ||
          !matchesHostIpcOwnerStamp(stamp, request.owner) || !matchesHostIpcOwnerStamp(stamp, registration.owner) ||
          session.mode !== 'cloud' || session.dataOwnerId !== stamp.dataOwnerId || session.generation !== stamp.ownerGeneration ||
          ports.admission() !== lease || ports.runtime() !== runtime || getCurrentDbClientSnapshot() !== db ||
          ports.ownerDataDir() !== root || ports.pluginEndpoint() !== endpoint || ports.authEndpoint() !== auth ||
          membership(ports, member) !== original) changed();
      runtime.prepared.assertContributionOwner(account);
      lease.assertDeliveryCurrent();
    };
    function write() {
      deliver();
      grant.assertBeforeCommit();
      if (ports.isHeldForDesktop() || generation !== ports.profileHoldGeneration()) changed();
      admitted();
    }
    const scope: AuthorReviewScope = {
      signal, assertCurrent: write, assertDeliveryCurrent: deliver,
      profileHoldGeneration: () => ports.profileHoldGeneration(),
      isHeldForDesktop: () => ports.isHeldForDesktop(),
    };
    write();
    registerReplyCheck(() => { try { deliver(); return true; } catch { return false; } });

    async function execute(raw: unknown) {
      write();
      switch (name) {
        case 'plugin-contributions:delist':
          return runtime.contributions.delistPlugin(parse(delistRequest, raw), undefined, scope);
        case 'plugin-contributions:cancel-review': {
          const { pluginId, release } = parse(cancel, raw);
          return runtime.contributions.cancelPluginReview(pluginId, release, undefined, scope);
        }
        case 'plugin-contributions:mark-review-read': {
          const { pluginId, key } = parse(mark, raw);
          if (pluginId.startsWith(ORGANIZATION_REVIEW_ID_PREFIX) && !ports.auth.state().user?.orgId) changed();
          return runtime.reviews.markReviewRead(pluginId, key, scope);
        }
        case 'plugin-contributions:review-updates':
          parse(z.undefined(), raw);
          return runtime.reviews.reviewUpdates(scope);
        case 'plugin-author:review-updates':
          parse(z.undefined(), raw);
          return runtime.authorReviewUpdates(scope);
        default: return changed();
      }
    }
    return async (raw: unknown) => {
      try { return await execute(raw); }
      finally { deliver(); }
    };
  };
}

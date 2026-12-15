import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { getCurrentDbClientSnapshot } from '../../../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import { isReservedConnectionPluginSlug } from '../../../../../desktop/src/main/cindy-brain/connectionAudienceResolver.js';
import { ghostBrokerRedirectPortInstallError } from '../../../../../desktop/src/main/cindy-brain/ghostBrokerRedirectPort.js';
import { ghostTokenBrokerInstallError } from '../../../../../desktop/src/main/cindy-brain/ghostTokenBrokerInstallError.js';
import { obtainGhostInstallConsent, type GhostInstallConsentPrompt } from '../../../../../desktop/src/main/cindy-brain/ghostInstallConsent.js';
import { ghostInstallTargetContext } from '../../../../../desktop/src/main/cindy-brain/ghostInstallTarget.js';
import { installApprovedGhostPackage } from '../../../../../desktop/src/main/cindy-brain/ghostPackageInstallCore.js';
import { inspectLocalPluginInstall, inspectLocalPluginUpdate, selectedUpdateTarget } from '../../../../../desktop/src/main/cindy-brain/localPluginPackageCore.js';
import type { GhostManifest, InstalledGhost } from '../../../../../desktop/src/shared/ghost.js';
import { findInstalledGhostForDeliveryTarget, findInstalledGhostForLocalUpdate,
  installedGhostStoragePart, isGhostInstanceId, LOCAL_PLUGIN_NAMESPACE } from '../../../../../desktop/src/shared/pluginIdentity.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../../assembly/request-document.js';
import type { createHostPluginRuntime } from '../../../plugins/runtime.js';
import { throwHostPluginInstallError } from '../../../plugins/remote-mutation-errors.js';

type Runtime = Awaited<ReturnType<typeof createHostPluginRuntime>>;
type Caller = HostIpcHandlerContext;
type Selected = { file: string; assertCurrent(): void };
type Lease = { profile: string; assertCurrent(): void; assertDeliveryCurrent?(): void };
type Target = ReturnType<typeof selectedUpdateTarget>;
interface Ports {
  runtime: Runtime;
  admission(): Lease | null;
  capture(ctx: Caller): RequestDocumentScope & {
    assertBeforeCommit(): void;
    assertDeliveryCurrent(): void;
    install: GhostInstallConsentPrompt;
  };
  selection(document: DocumentRegistration, reference: string): Selected | null;
}

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'Select and review the original plugin package again');
}

function identity(file: string, directory = false) {
  const stat = lstatSync(file, { bigint: true });
  if (!path.isAbsolute(file) || realpathSync.native(file) !== file || !stat.ino ||
      (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n)) changed();
  const parts = [stat.dev, stat.ino, stat.birthtimeNs];
  return (directory ? parts : [...parts, stat.ctimeNs, stat.mtimeNs, stat.size]).join('/');
}

function validateManifest(manifest: GhostManifest) {
  if (isReservedConnectionPluginSlug(manifest.id)) throwIpcError('GHOST_ID_RESERVED', 'This plugin ID is reserved');
  const error = ghostBrokerRedirectPortInstallError(manifest);
  if (error) throwIpcError(error.code, error.reason);
}

export function createPluginPackages(ports: Ports) {
  const { runtime } = ports;
  const { manager } = runtime;
  const lease = ports.admission() ?? changed();
  const db = getCurrentDbClientSnapshot();
  if (!db || db.userId !== runtime.ownerId || lease.profile !== realpathSync.native(runtime.profileDir)) changed();
  type Proof = ReturnType<typeof evidence> & { target?: Target; previous: string; source: string; id: string; sha: string };
  const tickets = new WeakMap<DocumentRegistration, Map<string, Proof>>();

  function capture(ctx: Caller) {
    const scope = ports.capture(ctx);
    const { registration } = scope;
    const management = runtime.captureManagementMutation();
    function deliver() {
      scope.assertDeliveryCurrent();
      runtime.assertCurrent();
      if (ctx.caller !== 'local' || ports.runtime !== runtime || ports.admission() !== lease || getCurrentDbClientSnapshot() !== db ||
          registration.owner.dataOwnerId !== runtime.ownerId || ctx.callerDocument !== registration.document) changed();
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    }
    function write() {
      deliver();
      scope.assertBeforeCommit();
      lease.assertCurrent();
      management();
    }
    write();
    if (!ctx.registerReplyCheck) changed();
    ctx.registerReplyCheck(() => { try { deliver(); return true; } catch { return false; } });
    return { scope, registration, write, deliver };
  }

  function evidence(document: DocumentRegistration, reference: string) {
    if (typeof reference !== 'string' || !reference || path.isAbsolute(reference)) changed();
    const selection = ports.selection(document, reference) ?? changed();
    selection.assertCurrent();
    const { file } = selection;
    const parent = identity(path.dirname(file), true);
    const revision = identity(file);
    const deadline = performance.now() + 300_000;
    function check() {
      selection.assertCurrent();
      if (performance.now() >= deadline || selection.file !== file || identity(path.dirname(file), true) !== parent ||
          identity(file) !== revision) changed();
    }
    return { file, check };
  }

  function installation(id: string, target?: Target) {
    const roster = manager.listReadOnly();
    if (!target) {
      if (findInstalledGhostForDeliveryTarget(roster, { ghostId: id, namespace: LOCAL_PLUGIN_NAMESPACE })) changed();
      return undefined;
    }
    return findInstalledGhostForLocalUpdate(roster, id, target.expectedInstalledInstanceId,
      target.expectedInstalledApproval) ?? changed();
  }

  function version(ghost: InstalledGhost | undefined) {
    if (!ghost) return '';
    const receipt = ghost.approval.state === 'approved'
      ? manager.readApprovedInstallReceipt(installedGhostStoragePart(ghost), ghost.approval.revision) ?? changed() : null;
    return JSON.stringify([identity(ghost.dir, true), ghost.dir, ghost.namespace, ghost.approval, receipt]);
  }

  async function inspect(ctx: Caller, reference: string, options?: unknown) {
    const { registration, write, deliver } = capture(ctx);
    const selected = evidence(registration, reference);
    if (options !== undefined && (!options || typeof options !== 'object' || !('expectedInstalledInstanceId' in options))) changed();
    const target = options === undefined ? undefined : selectedUpdateTarget(options);
    if (target && !isGhostInstanceId(target.expectedInstalledInstanceId)) changed();
    const probe = await manager.inspect(selected.file);
    write();
    selected.check();
    if ('rejection' in probe) return throwHostPluginInstallError(probe.rejection);
    validateManifest(probe.manifest);
    const previous = installation(probe.manifest.id, target);
    if (!previous && probe.canonicalManifest.network?.secrets?.some(s => s.oauth?.tokenBroker !== undefined)) {
      const error = ghostTokenBrokerInstallError();
      throwIpcError(error.code, error.reason);
    }
    const source = previous ? JSON.stringify(runtime.localUpdateSource(previous, probe)) : '';
    const proof = { ...selected, target, previous: version(previous), source, id: probe.manifest.id, sha: probe.packageSha256 };
    const ticketsForWindow = tickets.get(registration) ?? new Map<string, Proof>();
    const ticket = randomUUID();
    write();
    if (ticketsForWindow.size >= 16) ticketsForWindow.delete(ticketsForWindow.keys().next().value!);
    ticketsForWindow.set(ticket, proof);
    tickets.set(registration, ticketsForWindow);
    deliver();
    return { ticket, manifest: probe.manifest, trust: probe.trust, packageSha256: probe.packageSha256,
      unsupportedSlots: probe.unsupportedLegacySlots, ...(probe.iconDataUrl !== undefined && { iconDataUrl: probe.iconDataUrl }) };
  }

  async function commit(ctx: Caller, ticket: string, update: boolean, enable: boolean) {
    const { scope, registration, write, deliver } = capture(ctx);
    const window = tickets.get(registration) ?? changed();
    const proof = window.get(ticket) ?? changed();
    const { file, sha, target, id } = proof;
    if (Boolean(target) !== update) changed();
    window.delete(ticket);
    const check = () => { proof.check(); write(); };
    check();
    const inspection = { manager: { list: () => manager.listReadOnly(), inspect: manager.inspect.bind(manager) },
      assertOwner: check, reject: throwHostPluginInstallError, validateManifest };
    const probe = target ? (await inspectLocalPluginUpdate(inspection, file, sha,
      target.expectedInstalledApproval, target.expectedInstalledInstanceId)).inspected
      : await inspectLocalPluginInstall(inspection, file, sha);
    check();
    validateManifest(probe.manifest);
    const existing = installation(id, target);
    const reviewed = existing ? runtime.localUpdateSource(existing, probe) : undefined;
    function original() {
      check();
      const current = installation(id, target);
      if (version(current) !== proof.previous ||
          (current && JSON.stringify(runtime.localUpdateSource(current, probe)) !== proof.source)) changed();
    }
    original();
    const namespace = existing ? existing.namespace ?? null : LOCAL_PLUGIN_NAMESPACE;
    const decision = await obtainGhostInstallConsent({ mode: 'prompt', initiator: 'user', origin: 'local-file',
      prompt: scope.install, trust: probe.trust.level, force: true,
      target: ghostInstallTargetContext(manager.listReadOnly(), id, namespace, existing, reviewed?.sourceChanged === true),
    }, existing, probe.manifest, sha);
    original();
    function committed(ghost: InstalledGhost) {
      deliver();
      if (ghost.approval.state !== 'approved' || ghost.manifest.id !== id ||
          manager.readApprovedInstallReceipt(installedGhostStoragePart(ghost), ghost.approval.revision)?.packageSha256 !== sha) changed();
      identity(ghost.dir, true);
    }
    let ghost: InstalledGhost;
    if (existing) {
      let placing = false;
      ghost = await runtime.updateLocalPackage(file, existing, probe, decision, () => placing ? check() : original(), {
        reviewed, assertMutationCurrent() {
          if (!placing) original();
          placing = true;
          check();
        },
      });
    } else {
      const release = runtime.acquireMutationLease(runtime.captureMutationOwner());
      try {
        ghost = await installApprovedGhostPackage(manager, file, {
          ghostId: id, namespace, enable, expectedPackageSha256: sha, consent: { decision, manifest: probe.manifest },
          beforePackagePlacement: check, assertMutationCurrent: check,
        }, { reject: throwHostPluginInstallError, committed });
      } finally { release(); }
    }
    committed(ghost);
    return { ghost };
  }

  return { inspect, install: (ctx: Caller, ticket: string, enable = false) => commit(ctx, ticket, false, enable === true),
    update: (ctx: Caller, ticket: string) => commit(ctx, ticket, true, false) };
}

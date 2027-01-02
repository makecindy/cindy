import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseGhostCardFormValues, readMailCard } from '@cindy/maker-shared/ghost-card-form';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { activeOwnerScopeKey } from '../../../../desktop/src/main/appSessionState.js';
import { getGhostCard } from '../../../../desktop/src/main/cindy-brain/cardStoreDb.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import type { CardMailFileSelection } from '../../../../desktop/src/main/host-window-adapters/cardMailAttachmentPickerCore.js';
import { readInstalledGhostManifestSnapshot } from '../../../../desktop/src/main/installedGhostManifest.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { tx } from '../../../../desktop/src/main/localDb/worker/opHandlers/tx.js';
import { installedMarketManifestIdentity } from '../../../../desktop/src/main/plugin-market/installedManifestIdentity.js';
import { pluginUsageIdentity } from '../../../../desktop/src/main/plugin-usage/identity.js';
import type { InvocationSource, PluginInvocationKind } from '../../../../desktop/src/main/plugin-usage/invocations.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { GHOST_CARD_ACTION_ID_RE, GHOST_INSTALL_MANIFEST_MAX_BYTES } from '../../../../desktop/src/shared/ghost.js';
import { installedGhostMutationTargetToken, installedGhostStoragePart } from '../../../../desktop/src/shared/pluginIdentity.js';
import type { PluginUsageHandle, PluginUsageTransaction } from '../../../../desktop/src/shared/pluginUsage.js';
import type { DomainAdmissionLease } from '../../assembly/domain-admission.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import { getHostDocumentLifetime, requireHostWindowBinding } from '../../ipc/document-lifetime.js';
import type { createHostPluginRuntime } from '../../plugins/runtime.js';
import { assertHostTaskOwner, captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../provisional-session-commit.js';
import type { CardMailPickTarget, PluginCardPorts } from './plugin43/cards.js';

const INLINE_IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp']);
const MAX_ATTACHMENT_BYTES = 16 * 1024 * 1024;
const TICKET_TTL_MS = 30 * 60_000;
const MAX_ACTIVE_TICKETS = 64;

type HostPluginRuntime = Awaited<ReturnType<typeof createHostPluginRuntime>>;
type Lease = DomainAdmissionLease & { assertDeliveryCurrent?(): void };

export interface CardActionGrant extends RequestDocumentScope {
  assertBeforeCommit(): void;
  assertDeliveryCurrent?(): void;
}

export type CardActionDispatchResult =
  | { readonly ok: boolean }
  | { readonly ticket: string; readonly inline: boolean };

interface MailPickTicket {
  readonly ticket: string;
  readonly registration: DocumentRegistration;
  readonly document: string;
  readonly owner: HostIpcOwnerStamp;
  readonly ownerScope: string;
  readonly callId: string;
  readonly actionId: string;
  readonly inline: boolean;
  readonly ghostId: string;
  readonly sessionId: string;
  readonly approvalToken: string;
  readonly holdGeneration: number;
  readonly lease: Lease;
  readonly runtime: HostPluginRuntime;
  readonly expiresAt: number;
  readonly check: () => void;
  readonly dispose: () => void;
}

export interface PluginCardMailPickerPorts {
  readonly admission: HostTaskWriteAdmissionDeps;
  lease(): Lease | null;
  plugins(): HostPluginRuntime | null;
  pluginBaseUrl(): string;
  tempDir?(): string;
  pendingAttachmentPaths?(runtime: HostPluginRuntime): ReadonlySet<string> | null;
  now?(): number;
  onCardActionAccepted?(event: {
    pluginId: string;
    kind: PluginInvocationKind;
    clickId: string;
    sessionId: string | null;
    subjectId: string;
  }): void;
}

function deny(message = 'Original mail attachment authorization required'): never {
  throwIpcError('PERMISSION_DENIED', message);
}

function expired(message = 'Mail attachment picker authorization expired'): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

function assertSafeTempSessionId(sessionId: string): void {
  if (!sessionId || sessionId === '.' || sessionId === '..' || /[\\/\0]/.test(sessionId)) {
    throwIpcError('INVALID_PARAMS', 'Unsafe session id for temporary mail attachment');
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function parseSelection(raw: unknown): CardMailFileSelection | null {
  if (!isPlainRecord(raw)) return null;
  const { document, file, dev, ino, ctime, size } = raw;
  const keys = Object.keys(raw);
  if (keys.length !== 6) return null;
  if (
    typeof document !== 'string' || !document.trim() || document.length > 256
    || typeof file !== 'string' || !file.trim() || file.length > 32768 || file.includes('\0')
    || typeof dev !== 'string' || !/^-?\d{1,40}$/.test(dev)
    || typeof ino !== 'string' || !/^\d{1,40}$/.test(ino)
    || typeof ctime !== 'string' || !/^-?\d{1,40}$/.test(ctime)
    || typeof size !== 'string' || !/^\d{1,40}$/.test(size)
  ) {
    return null;
  }
  return { document, file, dev, ino, ctime, size };
}

function pinSelection(selection: CardMailFileSelection, inline: boolean): () => void {
  if (!path.isAbsolute(selection.file)) expired('Mail attachment path must be absolute');
  const readPinnedMtime = () => {
    let original: ReturnType<typeof lstatSync>;
    let real: string;
    let stat: ReturnType<typeof lstatSync>;
    try {
      original = lstatSync(selection.file, { bigint: true });
      real = realpathSync.native(selection.file);
      stat = lstatSync(real, { bigint: true });
    } catch {
      expired('Selected mail attachment is no longer available');
    }
    if (
      original.isSymbolicLink()
      || real !== selection.file
      || !original.isFile()
      || !stat.isFile()
      || !stat.ino
      || original.dev !== stat.dev
      || original.ino !== stat.ino
      || String(stat.dev) !== selection.dev
      || String(stat.ino) !== selection.ino
      || String(stat.ctimeNs) !== selection.ctime
      || String(stat.size) !== selection.size
      || stat.size > BigInt(MAX_ATTACHMENT_BYTES)
    ) {
      expired('Selected mail attachment changed after authorization');
    }
    if (inline) {
      const ext = path.extname(real).slice(1).toLowerCase();
      if (!INLINE_IMAGE_EXTENSIONS.has(ext)) {
        expired('Selected inline mail attachment must be an image');
      }
    }
    return stat.mtimeNs;
  };
  const mtime = readPinnedMtime();
  return () => {
    if (readPinnedMtime() !== mtime) {
      expired('Selected mail attachment was modified after authorization');
    }
  };
}

export function createPluginCardMailPickerCore(ports: PluginCardMailPickerPorts) {
  const now = ports.now ?? Date.now;
  const tempNonce = randomUUID();
  const tickets = new Map<string, MailPickTicket>();
  const createdTempDirs = new Set<string>();
  const stagedFiles = new Map<string, HostPluginRuntime | undefined>();

  function tempLayout(runtime?: HostPluginRuntime & { mailAttachmentOwnerKey?: string; mailAttachmentProfileKey?: string }) {
    const base = ports.tempDir?.() ?? os.tmpdir();
    const uid = typeof process.getuid === 'function' ? process.getuid() : null;
    const uidBucket = path.join(base, uid === null ? 'cindy-card-mail-attachments' : `cindy-card-mail-attachments-${uid}`);
    const ownerBucket = path.join(uidBucket, runtime?.mailAttachmentOwnerKey ?? 'none');
    const bucket = path.join(ownerBucket, runtime?.mailAttachmentProfileKey ?? 'none');
    return { base, uidBucket, ownerBucket, bucket, root: path.join(bucket, `v1-${process.pid}-${tempNonce}`), uid };
  }

  async function ensurePrivateDir(dir: string, uid: number | null): Promise<void> {
    try {
      await fs.mkdir(dir, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const stat = await fs.lstat(dir, { bigint: true });
    if (
      stat.isSymbolicLink()
      || !stat.isDirectory()
      || (uid !== null && (stat.uid !== BigInt(uid) || (stat.mode & 0o077n) !== 0n))
    ) {
      expired('Temporary mail attachment directory must be a private real directory');
    }
  }

  async function ensureSessionDir(sessionId: string, runtime?: HostPluginRuntime): Promise<{ root: string; sessionDir: string }> {
    const { base, uidBucket, ownerBucket, bucket, root, uid } = tempLayout(runtime as HostPluginRuntime & { mailAttachmentOwnerKey?: string; mailAttachmentProfileKey?: string });
    const realBase = await fs.realpath(base);
    await ensurePrivateDir(uidBucket, uid);
    await ensurePrivateDir(ownerBucket, uid);
    await ensurePrivateDir(bucket, uid);
    await ensurePrivateDir(root, uid);
    const sessionDir = path.join(root, sessionId);
    await ensurePrivateDir(sessionDir, uid);
    if (await fs.realpath(sessionDir) !== path.join(realBase, path.relative(base, sessionDir))) {
      expired('Temporary mail attachment directory moved');
    }
    return { root, sessionDir };
  }

  function purgeExpiredTickets(): void {
    const currentTime = now();
    for (const [id, entry] of tickets) {
      if (entry.expiresAt <= currentTime || entry.registration.signal.aborted) {
        entry.dispose();
      }
    }
  }

  function requireNativeOrigin(caller: HostIpcHandlerContext, grant: CardActionGrant): void {
    if (
      caller.caller !== 'local'
      || !caller.callerDocument
      || !caller.registerReplyCheck
      || !caller.assertCallerAuthorized
      || getDeviceLinkInvokeContext()
      || caller.callerDocument !== grant.registration.document
      || !matchesHostIpcOwnerStamp(caller.owner, grant.registration.owner)
    ) {
      deny('Original local window required');
    }
    requireHostWindowBinding(caller);
    grant.assertCurrent();
    caller.signal.throwIfAborted();
    caller.assertCallerAuthorized();
    assertHostTaskOwner(ports.admission, caller.owner);
  }

  async function beginMailPick(
    caller: HostIpcHandlerContext,
    grant: CardActionGrant,
    runtime: HostPluginRuntime,
    isPendingLocked: (callId: string) => boolean,
    input: { callId: string; actionId: string; formValues?: unknown },
  ): Promise<CardActionDispatchResult> {
    requireNativeOrigin(caller, grant);
    purgeExpiredTickets();
    const lease = ports.lease() ?? expired('Plugin profile admission unavailable');
    const ticketLifetime = AbortSignal.any([
      grant.registration.signal,
      getHostDocumentLifetime(caller),
    ]);
    const requestLifetime = AbortSignal.any([
      ticketLifetime,
      grant.signal,
      caller.signal,
    ]);
    const writeAdmission = captureHostTaskWriteAdmission(ports.admission, { owner: caller.owner, signal: ticketLifetime });
    const holdGeneration = ports.admission.profileHoldGeneration();
    const db = getCurrentDbClientSnapshot() ?? expired('Owner database unavailable');
    const scope = activeOwnerScopeKey();
    const owner = { ...caller.owner };
    const documentCheck = () => {
      ticketLifetime.throwIfAborted();
      assertHostTaskOwner(ports.admission, owner);
      writeAdmission();
      lease.assertCurrent();
      if (ports.lease() !== lease || ports.plugins() !== runtime || !runtime.current()) {
        expired('Plugin card runtime changed');
      }
      if (ports.admission.profileHoldGeneration() !== holdGeneration) {
        expired('Host profile hold changed');
      }
      if (getCurrentDbClientSnapshot() !== db || activeOwnerScopeKey() !== scope) {
        expired('Plugin owner scope changed');
      }
    };
    const check = () => {
      requestLifetime.throwIfAborted();
      requireNativeOrigin(caller, grant);
      grant.assertBeforeCommit();
      documentCheck();
    };
    check();

    const { callId, actionId, formValues } = input;
    if (
      !callId || callId.length > 128 || callId === '__proto__'
      || !GHOST_CARD_ACTION_ID_RE.test(actionId)
      || (!actionId.startsWith('mail:attach:') && !actionId.startsWith('mail:image:'))
    ) {
      return { ok: false };
    }
    if (isPendingLocked(callId)) return { ok: false };

    const persisted = await getGhostCard(callId, db.client.drizzle);
    check();
    const liveInfo = runtime.cards.callInfoOf(callId);
    const ghostId = liveInfo?.ghostId ?? persisted?.ghostId;
    const sessionId = liveInfo?.sessionId ?? persisted?.sessionId ?? null;
    if (!ghostId || !sessionId || !persisted?.html || persisted.ghostId !== ghostId) {
      return { ok: false };
    }
    const ghost = runtime.getGhostReadOnly(ghostId);
    if (!ghost?.enabled || installedGhostStoragePart(ghost) !== ghostId || ghost.manifest.mail !== true) {
      return { ok: false };
    }
    if (ghost.approval.state !== 'approved' || !ghost.approval.revision) {
      return { ok: false };
    }
    const approvalToken = installedGhostMutationTargetToken(ghost, scope);
    if (!approvalToken) return { ok: false };

    const mail = readMailCard(persisted.html);
    if (!mail || mail.supersededBy || !['draft', 'syncing', 'error'].includes(mail.state)) {
      return { ok: false };
    }
    const expectedAttach = `mail:attach:${mail.key}`;
    const expectedImage = `mail:image:${mail.key}`;
    if (
      !mail.fields.some(f => f.kind === 'mail-attachments')
      || (actionId !== expectedAttach && actionId !== expectedImage)
    ) {
      return { ok: false };
    }
    const fields = formValues === undefined ? undefined : parseGhostCardFormValues(formValues);
    if (
      !fields
      || Object.keys(fields).length !== mail.fields.length
      || mail.fields.some(f => !(f.name in fields))
    ) {
      return { ok: false };
    }
    if (isPendingLocked(callId)) return { ok: false };

    for (const [, existing] of tickets) {
      if (existing.registration === grant.registration && existing.callId === callId) {
        existing.dispose();
      }
    }
    if (tickets.size >= MAX_ACTIVE_TICKETS) {
      expired('Too many active mail attachment pickers');
    }

    const ticket = randomUUID();
    const inline = actionId === expectedImage;
    const dispose = () => {
      ticketLifetime.removeEventListener('abort', dispose);
      tickets.delete(ticket);
    };
    ticketLifetime.addEventListener('abort', dispose, { once: true });
    tickets.set(ticket, {
      ticket,
      registration: grant.registration,
      document: grant.registration.document,
      owner,
      ownerScope: scope,
      callId,
      actionId,
      inline,
      ghostId,
      sessionId,
      approvalToken,
      holdGeneration,
      lease,
      runtime,
      expiresAt: now() + TICKET_TTL_MS,
      check: documentCheck,
      dispose,
    });
    if (ticketLifetime.aborted) {
      dispose();
      expired('Original mail attachment window closed');
    }
    return { ticket, inline };
  }

  function cancelMailPick(
    caller: HostIpcHandlerContext,
    grant: CardActionGrant,
    ticket: string,
  ): { ok: true } {
    requireNativeOrigin(caller, grant);
    purgeExpiredTickets();
    const entry = tickets.get(ticket);
    if (!entry) expired('Mail attachment picker ticket expired');
    if (
      entry.registration !== grant.registration
      || entry.document !== caller.callerDocument
      || !matchesHostIpcOwnerStamp(entry.owner, caller.owner)
    ) {
      deny('Cross-window mail attachment cancel denied');
    }
    entry.dispose();
    return { ok: true };
  }

  async function commitMailPick(
    caller: HostIpcHandlerContext,
    grant: CardActionGrant,
    runtime: HostPluginRuntime,
    input: {
      ticket: string;
      selection: unknown;
      callId: string;
      actionId: string;
      prompt?: unknown;
      formValues?: unknown;
      modelSelection?: unknown;
    },
    runAction: (args: readonly unknown[], pick: PluginCardPorts['pick']) => Promise<{ ok: boolean }>,
  ): Promise<{ ok: boolean }> {
    requireNativeOrigin(caller, grant);
    purgeExpiredTickets();
    const entry = tickets.get(input.ticket);
    if (!entry) expired('Mail attachment picker ticket expired');
    if (
      entry.registration !== grant.registration
      || entry.document !== caller.callerDocument
      || !matchesHostIpcOwnerStamp(entry.owner, caller.owner)
    ) {
      deny('Cross-window mail attachment ticket denied');
    }
    entry.dispose();

    const selection = parseSelection(input.selection);
    if (!selection || selection.document !== grant.registration.document) {
      deny('Invalid controlled mail attachment selection');
    }
    if (
      now() >= entry.expiresAt
      || entry.callId !== input.callId
      || entry.actionId !== input.actionId
      || entry.runtime !== runtime
      || entry.lease !== ports.lease()
      || entry.holdGeneration !== ports.admission.profileHoldGeneration()
    ) {
      expired('Mail attachment picker context changed');
    }
    entry.check();
    const assertApprovedGhost = () => {
      const activeGhost = runtime.getGhostReadOnly(entry.ghostId);
      const currentScope = activeOwnerScopeKey();
      if (
        !activeGhost?.enabled
        || installedGhostStoragePart(activeGhost) !== entry.ghostId
        || activeGhost.approval.state !== 'approved'
        || !activeGhost.approval.revision
        || currentScope !== entry.ownerScope
        || installedGhostMutationTargetToken(activeGhost, currentScope) !== entry.approvalToken
      ) {
        expired('Plugin approval changed before mail attachment commit');
      }
    };
    assertApprovedGhost();

    const verifyFile = pinSelection(selection, entry.inline);
    const verifyAll = () => {
      requireNativeOrigin(caller, grant);
      grant.assertBeforeCommit();
      entry.check();
      assertApprovedGhost();
      verifyFile();
    };
    verifyAll();

    let consumed = false;
    let released = false;
    const assertTargetMatches = (
      registration: DocumentRegistration,
      inline: boolean,
      session: string,
      target?: CardMailPickTarget,
    ) => {
      if (
        !target
        || registration !== entry.registration
        || registration !== grant.registration
        || registration.document !== entry.document
        || !matchesHostIpcOwnerStamp(registration.owner, entry.owner)
        || inline !== entry.inline
        || session !== entry.sessionId
        || target.callId !== entry.callId
        || target.actionId !== entry.actionId
        || target.ghostId !== entry.ghostId
        || target.approvalToken !== entry.approvalToken
      ) {
        deny('Mail attachment authorization does not match card action');
      }
    };
    const pickForAction: PluginCardPorts['pick'] = async (registration, inline, session, signal, target) => {
      signal.throwIfAborted();
      if (consumed || released) {
        deny('Mail attachment authorization is no longer available');
      }
      assertTargetMatches(registration, inline, session, target);
      verifyAll();
      consumed = true;
      return {
        registration,
        path: selection.file,
        check: () => {
          signal.throwIfAborted();
          if (released) deny('Mail attachment authorization released');
          assertTargetMatches(registration, inline, session, target);
          verifyAll();
        },
      };
    };

    try {
      return await runAction([
        input.callId,
        input.actionId,
        input.prompt,
        input.formValues,
        false,
        input.modelSelection,
      ], pickForAction);
    } finally {
      released = true;
    }
  }

  async function refuseUnboundPick(): Promise<never> {
    deny('Controlled mail attachment picker authorization required');
  }

  async function stage(sessionId: string, bytes: Buffer, ext?: string, runtime?: HostPluginRuntime): Promise<string> {
    assertSafeTempSessionId(sessionId);
    const safeExt = typeof ext === 'string' && /^\.[a-z0-9]{1,12}$/i.test(ext) ? ext : '';
    const { root, sessionDir } = await ensureSessionDir(sessionId, runtime);
    createdTempDirs.add(root);
    const filePath = path.join(sessionDir, `${randomUUID()}${safeExt}`);
    await fs.writeFile(filePath, bytes, { flag: 'wx', mode: 0o600 });
    stagedFiles.set(filePath, runtime);
    return filePath;
  }

  function recordAccepted(pluginId: string, kind: PluginInvocationKind, source: InvocationSource): void {
    const clickId = source.id;
    if (!clickId) return;
    const runtime = ports.plugins();
    const db = getCurrentDbClientSnapshot();
    if (!runtime || !runtime.current() || !db?.client.withMemberDatabase) return;
    const ghost = runtime.getGhostReadOnly(pluginId);
    if (!ghost?.enabled || installedGhostStoragePart(ghost) !== pluginId) return;
    const snapshot = readInstalledGhostManifestSnapshot(ghost.dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
    if (!snapshot.ok) return;
    const manifest = installedMarketManifestIdentity(snapshot.snapshot);
    const realm = ports.pluginBaseUrl().replace(/\/+$/, '');
    const identity = pluginUsageIdentity(ghost, runtime.identity.marketInstallation(ghost), manifest, realm);
    if (!identity) return;
    const recordedSubject = db.client.withMemberDatabase(handle => handle.transaction(() => {
      const execute = (args: PluginUsageTransaction) =>
        tx(handle, { name: 'pluginUsage.execute', args }) as PluginUsageHandle | null;
      if (handle.prepare('SELECT 1 FROM plugin_usage_events WHERE call_id=?').get(clickId)) {
        return null;
      }
      if (
        identity.stableKey
        && handle.prepare('SELECT 1 FROM plugin_usage_subjects WHERE stable_key=? AND ghost_id<>?')
          .get(identity.stableKey, pluginId)
      ) {
        return null;
      }
      const occurredAt = now();
      const binding = execute({ action: 'bind', identity, newId: randomUUID(), now: occurredAt });
      if (!binding) return null;
      const saved = execute({
        action: 'accept',
        handle: binding,
        callId: clickId,
        toolName: kind,
        sessionId: source.sessionId ?? null,
        occurredAt,
        entryKind: kind,
      });
      return saved?.recorded ? saved.subjectId : null;
    }).immediate());
    if (recordedSubject) {
      ports.onCardActionAccepted?.({
        pluginId,
        kind,
        clickId,
        sessionId: source.sessionId ?? null,
        subjectId: recordedSubject,
      });
    }
  }

  function stagedFileKey(file: string): string {
    return path.normalize(file).toLowerCase();
  }

  function reapStagedFiles(fallback?: HostPluginRuntime): void {
    const pendingByRuntime = new Map<HostPluginRuntime, ReadonlySet<string> | null>();
    for (const [file, fileRuntime] of [...stagedFiles]) {
      const runtime = fileRuntime ?? fallback ?? ports.plugins() ?? undefined;
      if (!runtime) continue;
      if (!pendingByRuntime.has(runtime)) {
        try {
          if (!ports.pendingAttachmentPaths) {
            pendingByRuntime.set(runtime, new Set());
          } else {
            const paths = ports.pendingAttachmentPaths(runtime);
            pendingByRuntime.set(runtime, paths === null ? null : new Set([...paths].map(stagedFileKey)));
          }
        } catch {
          pendingByRuntime.set(runtime, null);
        }
      }
      const pending = pendingByRuntime.get(runtime);
      if (pending === null || pending?.has(stagedFileKey(file))) continue;
      stagedFiles.delete(file);
      void fs.rm(file, { force: true }).catch(() => undefined);
    }
    for (const dir of [...createdTempDirs]) {
      if ([...stagedFiles.keys()].some(file => file.startsWith(dir + path.sep))) continue;
      createdTempDirs.delete(dir);
      void fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  function disposeForRuntime(runtime: HostPluginRuntime): void {
    for (const entry of [...tickets.values()]) {
      if (entry.runtime === runtime) entry.dispose();
    }
    if (ports.plugins() === runtime || !ports.plugins()?.current()) {
      reapStagedFiles(runtime);
    }
  }

  function dispose(): void {
    for (const entry of [...tickets.values()]) {
      entry.dispose();
    }
    tickets.clear();
    reapStagedFiles();
  }

  return {
    beginMailPick,
    cancelMailPick,
    commitMailPick,
    pick: refuseUnboundPick,
    stage,
    recordAccepted,
    disposeForRuntime,
    dispose,
    activeTicketCount: () => tickets.size,
  };
}

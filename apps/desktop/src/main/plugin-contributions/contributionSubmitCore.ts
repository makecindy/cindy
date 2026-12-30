import path from 'node:path';
import { z } from 'zod';
import crypto from 'node:crypto';
import { guardedUploadRequest } from '../plugin-publisher/startInstalledPublishCore.js';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import * as wire from '../../shared/pluginContributionContract.js';
import { isIpcErrorCode } from '../../shared/ipc-errors.js';
import type { ContributionTransferView } from '../../shared/pluginContributions.js';
import type { ContributionApi } from './api.js';
import type { PreparedEntry } from './prepared.js';
import type { ContributionRequestScope } from './contributionPrepareCore.js';
import type { putLocalFile } from '../plugin-publisher/putObject.js';
import { PluginPublisherPutError } from '../plugin-publisher/putObjectCore.js';
import { throwIpcError } from '../utils/ipcValidate.js';

const pendingCommitSchema = z.object({
  operationId: z.string(),
  request: wire.contributionRequest,
  instanceId: z.string(),
  installationDir: z.string(),
  approvalToken: z.string(),
  contentSha256: z.string(),
});
export type PendingCommit = z.infer<typeof pendingCommitSchema>;
export interface Submission {
  entry: PreparedEntry;
  request: wire.ContributionRequest;
  prepared: PreparedEntry['summary'];
  stage: ContributionTransferView['stage'];
  operation: wire.ContributionOperation | null;
  errorCode: string | null;
  controller: AbortController;
}

interface SubmitPorts {
  api: Pick<ContributionApi, 'detail' | 'operation'>;
  writer(check: () => Promise<void>): Pick<ContributionApi, 'prepare' | 'commit'>;
  scope?: ContributionRequestScope;
  assertCaller?: () => Promise<void>;
  assertContributionOwner(owner: string): void;
  assertPreparedInstallation(entry: PreparedEntry): void;
  assertClientPublishingTarget(plugin: Pick<wire.MyPluginSummary, 'publisherKind'>): void;
  assertWritableInstance(): void;
  pendingCommits(owner: string): PendingCommit[];
  writePendingCommits(owner: string, rows: PendingCommit[]): void;
  clearPendingCommit(owner: string, id: string): void;
  endpoint(): string;
  development: boolean;
  putLocalFile: typeof putLocalFile;
}

function terminal(operation: wire.ContributionOperation): boolean {
  return ['succeeded', 'failed', 'expired'].includes(operation.status);
}
function verifyOperation(operation: wire.ContributionOperation, request: wire.ContributionRequest, operationId?: string): void {
  const receipt = operation.receipt;
  if ((operationId && operation.operationId !== operationId) || (receipt && (
    receipt.uploadedPackage.sha256 !== request.sha256 || receipt.uploadedPackage.sizeBytes !== request.sizeBytes ||
    receipt.ghostId !== request.target.ghostId || receipt.version !== request.target.version ||
    (request.target.pluginId !== null && receipt.pluginId !== request.target.pluginId)
  ))) throwIpcError('PRECONDITION_FAILED', 'Submission receipt does not match the package');
}


export async function executeContributionSubmit(value: Submission, ports: SubmitPorts): Promise<void> {
  const { entry, controller } = value;
  const { api, scope, assertCaller, assertContributionOwner, assertWritableInstance, assertPreparedInstallation, assertClientPublishingTarget, clearPendingCommit, pendingCommits, writePendingCommits, putLocalFile } = ports;
  const assertCurrent = () => {
    scope?.assertCurrent();
    assertContributionOwner(entry.owner);
    if (controller.signal.aborted) throwIpcError('MUTATION_CANCELLED', 'Submission stopped');
    assertWritableInstance();
    assertPreparedInstallation(entry);
  };
  const assertWrite = async () => {
    assertCurrent();
    if (value.request.target.pluginId) {
      const target = await api.detail(value.request.target.pluginId);
      assertClientPublishingTarget(target.plugin);
      if (!target.plugin.actions.canSubmit || target.plugin.pluginId !== value.request.target.pluginId)
        throwIpcError('PERMISSION_DENIED', 'Publishing permission or target changed');
    }
    await assertCaller?.();
    assertCurrent();
  };
  const writer = ports.writer(assertWrite);
  const accept = (operation: wire.ContributionOperation, operationId?: string) => {
    assertContributionOwner(entry.owner);
    scope?.assertCurrent();
    verifyOperation(operation, value.request, operationId);
    value.operation = operation;
    value.errorCode = operation.failure?.code ?? null;
    if (terminal(operation)) clearPendingCommit(entry.owner, operation.operationId);
  };
  assertCurrent();
  const previous = pendingCommits(entry.owner).find(item => item.request.target.ghostId === value.request.target.ghostId);
  if (previous) {
    value.stage = 'processing';
    const operation = await api.operation(previous.operationId);
    assertCurrent();
    verifyOperation(operation, previous.request, previous.operationId);
    const samePackage = previous.instanceId === entry.summary.instanceId &&
      previous.installationDir === entry.installationDir && previous.approvalToken === entry.approvalToken &&
      previous.contentSha256 === entry.contentSha256 &&
      (previous.request.target.pluginId === value.request.target.pluginId ||
        previous.request.target.pluginId === null && operation.receipt?.pluginId === value.request.target.pluginId) &&
      previous.request.target.version === entry.summary.version;
    if (!samePackage) {
      if (terminal(operation)) {
        clearPendingCommit(entry.owner, previous.operationId);
        throwIpcError(
          operation.status === 'succeeded' ? 'CONTRIBUTION_REVISION_STALE' : 'CONTRIBUTION_IDEMPOTENCY_CONFLICT',
          'Previous submission for another package finished; refresh before submitting again',
        );
      }
      throwIpcError('CONTRIBUTION_PENDING_OTHER_PACKAGE', 'Previous submission belongs to another package');
    }
    value.request = previous.request;
    value.prepared = { ...entry.summary, sha256: previous.request.sha256, sizeBytes: previous.request.sizeBytes };
    accept(operation, previous.operationId);
    if (terminal(operation)) return;
  }
  if (!value.operation) {
    const response = await writer.prepare(value.request, entry.idempotencyKey);
    assertCurrent();
    const { upload, ...operation } = response;
    accept(wire.contributionOperation.parse(operation));
    if (terminal(operation)) return;
    if (response.status === 'awaiting_upload') {
      if (!upload || new Date(upload.expiresAt).getTime() <= Date.now())
        throwIpcError('PRECONDITION_FAILED', 'Upload ticket expired');
      const url = new URL(upload.putUrl);
      const endpoint = new URL(ports.endpoint());
      const localUpload = ports.development && endpoint.protocol === 'http:' &&
        ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname) && !endpoint.username && !endpoint.password &&
        url.protocol === 'http:' && url.origin === endpoint.origin && url.pathname === '/dev-local/member-upload' && !url.hash;
      if ((url.protocol !== 'https:' && !localUpload) || url.username || url.password ||
        Object.keys(upload.headers).some(key => /^(authorization|proxy-authorization|cookie)$/i.test(key)))
        throwIpcError('PRECONDITION_FAILED', 'Unsafe upload ticket');
      const handle = await fsp.open(entry.filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const stat = await handle.stat({ bigint: true });
        if (!stat.isFile() || stat.size !== BigInt(value.request.sizeBytes) ||
          crypto.createHash('sha256').update(await handle.readFile()).digest('hex') !== value.request.sha256)
          throwIpcError('PRECONDITION_FAILED', 'Prepared package changed');
        await assertWrite();
        value.stage = 'uploading';
        await putLocalFile(handle, { putUrl: upload.putUrl, headers: upload.headers, sizeBytes: value.request.sizeBytes,
          signal: controller.signal, ...(scope && { requestImpl: guardedUploadRequest(assertCurrent) }),
          onBytes: () => { try { assertCurrent(); } catch { controller.abort(); } },
        });
      } finally {
        await handle.close();
      }
    }
  }
  assertCurrent();
  const operationId = value.operation!.operationId;
  if (previous) {
    await assertWrite();
  } else {
    const values = pendingCommits(entry.owner).filter(item => item.operationId !== operationId);
    values.push({ operationId, request: value.request, instanceId: entry.summary.instanceId,
      installationDir: entry.installationDir, approvalToken: entry.approvalToken, contentSha256: entry.contentSha256 });
    writePendingCommits(entry.owner, values);
    value.stage = 'processing';
    await writer.commit(operationId);
  }
  for (let attempt = 0; attempt < 8; attempt++) {
    assertCurrent();
    accept(await api.operation(operationId), operationId);
    if (terminal(value.operation!)) return;
    await delay(Math.min(1000 * (attempt + 1), 5000), undefined, { signal: controller.signal });
  }
  throwIpcError('CONTRIBUTION_RESULT_UNCONFIRMED', 'Submission result is not confirmed');
}

export function submissionView(value: Submission): ContributionTransferView {
  return { localId: value.entry.summary.preparedId, prepared: value.prepared,
    stage: value.stage, operation: value.operation, errorCode: value.errorCode };
}

export interface SubmitAdmissionPorts {
  submissions: Map<string, Submission>;
  assertWritableInstance(): void;
  getPreparedContribution(id: string): PreparedEntry;
  assertPreparedInstallation(entry: PreparedEntry): void;
  assertPreparedContent(entry: PreparedEntry): Promise<void>;
  releasePreparedContribution(id: string): Promise<void>;
  track(): void;
  execute(value: Submission): Promise<void>;
  safeCode(error: unknown): string;
  reportUploadFailure(error: PluginPublisherPutError, operationId: string | undefined): void;
}
export async function admitContributionSubmit(preparedId: string, ports: SubmitAdmissionPorts,
  scope?: ContributionRequestScope, assertCaller?: () => Promise<void>): Promise<ContributionTransferView> {
  const { submissions, assertWritableInstance, getPreparedContribution, assertPreparedInstallation,
    assertPreparedContent, releasePreparedContribution } = ports;
  assertWritableInstance();
  scope?.assertCurrent();
  const entry = getPreparedContribution(preparedId);
  assertPreparedInstallation(entry);
  if (!entry.summary.preflight?.actions.canSubmit) {
    const blocker = entry.summary.preflight?.blockers[0];
    throwIpcError(blocker?.code && isIpcErrorCode(blocker.code) ? blocker.code : 'PRECONDITION_FAILED',
      blocker?.message ?? 'Refresh the publishing summary before submitting');
  }
  const request = entry.request;
  if (!request)
    throwIpcError('PRECONDITION_FAILED', 'Prepare this submission before submitting');
  if (entry.pinned) {
    await assertCaller?.();
    scope?.assertCurrent();
    assertPreparedInstallation(entry);
    const active = submissions.get(preparedId);
    if (active) return submissionView(active);
    throwIpcError('PRECONDITION_FAILED', 'This submission is already starting');
  }
  entry.pinned = true;
  let active: Submission | undefined;
  try {
    await assertPreparedContent(entry);
    await assertCaller?.();
    scope?.assertCurrent();
    assertPreparedInstallation(entry);
    active = [...submissions.values()].find(item => item.entry.owner === entry.owner &&
      item.request.target.ghostId === request.target.ghostId && item.stage !== 'complete');
    if (active && (active.entry.contentSha256 !== entry.contentSha256 || active.request.target.version !== entry.summary.version ||
      active.entry.installationDir !== entry.installationDir || active.entry.approvalToken !== entry.approvalToken ||
      active.entry.publishingSourceKey !== entry.publishingSourceKey))
      throwIpcError('PRECONDITION_FAILED', 'A submission for this plugin is already running');
  } catch (error) {
    await releasePreparedContribution(preparedId);
    throw error;
  }
  if (active) {
    if (active.entry !== entry) await releasePreparedContribution(preparedId);
    scope?.assertCurrent();
    return submissionView(active);
  }
  const value: Submission = { entry, prepared: entry.summary, request,
    stage: 'prepared', operation: null, errorCode: null, controller: new AbortController() };
  submissions.set(preparedId, value);
  ports.track();
  void ports.execute(value).catch(error => {
    if (value.controller.signal.aborted) {
      value.errorCode = 'MUTATION_CANCELLED';
      return;
    }
    if (value.stage === 'uploading' && error instanceof PluginPublisherPutError) {
      value.errorCode = 'CONTRIBUTION_UPLOAD_UNCONFIRMED';
      ports.reportUploadFailure(error, value.operation?.operationId);
    } else {
      const code = ports.safeCode(error);
      value.errorCode = value.stage === 'processing' && code === 'INTERNAL' ? 'CONTRIBUTION_RESULT_UNCONFIRMED' : code;
    }
  }).finally(() => {
    value.stage = 'complete';
    void releasePreparedContribution(preparedId);
    const timer = setTimeout(() => {
      if (submissions.get(preparedId) === value) submissions.delete(preparedId);
    }, 30 * 60_000);
    timer.unref();
  });
  return submissionView(value);
}

export function createContributionJournal(ports: { file(owner: string): string; writable(): void }) {
  function pendingCommitFile(owner: string): string {
    const file = ports.file(owner);
    const directory = path.dirname(file), ownerRoot = path.dirname(directory);
    for (const part of [path.dirname(ownerRoot), ownerRoot, directory]) {
      const stat = fs.lstatSync(part, { bigint: true, throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) throwIpcError('PRECONDITION_FAILED', 'Invalid contribution journal directory');
    }
    return file;
  }
  function pendingCommits(owner: string): PendingCommit[] {
    try {
      const file = pendingCommitFile(owner);
      const named = fs.lstatSync(file, { bigint: true });
      if (!named.isFile()) throw Error('Invalid journal');
      const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try {
        const opened = fs.fstatSync(fd, { bigint: true });
        if (!opened.isFile() || opened.dev !== named.dev || opened.ino !== named.ino) throw Error('Journal changed');
        return z.array(pendingCommitSchema).parse(JSON.parse(fs.readFileSync(fd, 'utf8')));
      } finally { fs.closeSync(fd); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throwIpcError('PRECONDITION_FAILED', 'Unable to read the unconfirmed submission');
    }
  }
  function writePendingCommits(owner: string, values: PendingCommit[], assertCurrent?: () => void): void {
    ports.writable();
    const file = pendingCommitFile(owner);
    assertCurrent?.();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${crypto.randomUUID()}.tmp`;
    assertCurrent?.();
    fs.writeFileSync(temporary, JSON.stringify(values), { flag: 'wx', mode: 0o600 });
    try {
      assertCurrent?.();
      fs.renameSync(temporary, file);
    } catch (error) {
      fs.rmSync(temporary, { force: true });
      throw error;
    }
  }
  function clearPendingCommit(owner: string, operationId: string, assertCurrent?: () => void): void {
    const values = pendingCommits(owner);
    if (values.some(item => item.operationId === operationId))
      writePendingCommits(owner, values.filter(item => item.operationId !== operationId), assertCurrent);
  }
  return { pendingCommits, writePendingCommits, clearPendingCommit };
}

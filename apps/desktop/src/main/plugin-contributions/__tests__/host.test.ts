import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InstalledGhost } from '../../../shared/ghost';
import { ghostInstallApprovalToken } from '../../../shared/ghost';
import { createIpcError } from '../../../shared/ipc-errors';
import type {
  ContributionOperation,
  SubmissionView,
} from '../../../shared/pluginContributionContract';
import { releasePreparedContribution, type PreparedEntry } from '../prepared';
import { installedGhostStoragePart } from '../../../shared/pluginIdentity';
import { PluginMarketLedger } from '../../plugin-market/ledger';

const harness = vi.hoisted(() => ({
  owner: 'A:1',
  root: '',
  entry: null as PreparedEntry | null,
  ghosts: [] as InstalledGhost[],
  passive: false,
  packaged: false,
  evidence: vi.fn(),
  readAvailable: vi.fn(),
  pluginEndpoint: 'https://plugin.test',
  preflight: vi.fn(),
  verifyContent: vi.fn(),
  readInstallation: vi.fn(),
  snapshot: vi.fn(),
  prepare: vi.fn(),
  operation: vi.fn(),
  commit: vi.fn(),
  changes: vi.fn(),
  reviewReads: vi.fn(),
  markReviewReads: vi.fn(),
  list: vi.fn(),
  detail: vi.fn(),
  releases: vi.fn(),
  history: vi.fn(),
  put: vi.fn(),
  orgOwner: null as string | null,
  orgChanges: vi.fn(),
  orgList: vi.fn(),
  orgReviewReads: vi.fn(),
  orgMarkReviewReads: vi.fn(),
}));
vi.mock('electron', () => ({ app: { getPath: () => harness.root, get isPackaged() { return harness.packaged; } } }));
vi.mock('../../clientEndpointsService', () => ({ getClientEndpoint: () => harness.pluginEndpoint }));
vi.mock('../../appSessionState', () => ({
  ownerScopedUserDataPath: (...parts: string[]) => path.join(harness.root, ...parts),
}));
vi.mock('../../authManager', () => ({
  onAuthStateChange: vi.fn(),
  isPassiveSharedUserDataInstance: () => harness.passive,
}));
vi.mock('../../serverApiClient.desktop', () => ({
  ServerApiError: class extends Error {
    statusCode = 500;
    code = 'INTERNAL';
  },
}));
vi.mock('../../lifecycle', () => ({ onQuit: vi.fn() }));
vi.mock('../../plugin-author/host', () => ({
  pluginAuthorOwnerKey: () => harness.orgOwner,
  createPluginAuthorApi: () => ({
    changes: harness.orgChanges,
    listPages: harness.orgList,
    reviewReads: harness.orgReviewReads,
    markReviewReads: harness.orgMarkReviewReads,
  }),
}));
vi.mock('../../logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
vi.mock('../../cindy-brain/index', () => ({
  getGhostManager: () => ({
    list: () => harness.ghosts,
    approvedInstallEvidence: harness.evidence,
    assertContributionReadAvailable: harness.readAvailable,
  }),
}));
vi.mock('../../plugin-publisher/putObject', () => ({
  putLocalFile: (...args: unknown[]) => harness.put(...args),
}));
vi.mock('../prepared', () => ({
  contributionOwnerKey: () => harness.owner,
  contributionAccountKey: () => harness.owner.split(':')[0],
  assertContributionOwner: (owner: string) => {
    if (owner !== harness.owner) throw new Error('[OWNER_CHANGED] changed');
  },
  assertPreparedInstallation: (entry: PreparedEntry) => {
    const { source } = harness.readInstallation(entry.summary.instanceId, {
      directory: entry.installationDir, approvalToken: entry.approvalToken,
    });
    if (JSON.stringify(source) !== entry.publishingSourceKey)
      throw createIpcError('PRECONDITION_FAILED', 'Publishing source changed');
  },
  assertPreparedContent: harness.verifyContent,
  readContributionInstallation: harness.readInstallation,
  prepareInstalledContribution: harness.snapshot,
  getPreparedContribution: () => harness.entry!,
  releasePreparedContribution: vi.fn(async () => undefined),
}));
vi.mock('../api', () => ({
  ContributionApi: class {
    constructor(private readonly guard?: () => Promise<void>) {}
    readonly owner = harness.owner;
    preflight = harness.preflight;
    prepare = async (...args: unknown[]) => { await this.guard?.(); return harness.prepare(...args); };
    operation = harness.operation;
    commit = async (...args: unknown[]) => { await this.guard?.(); return harness.commit(...args); };
    changes = harness.changes;
    reviewReads = harness.reviewReads;
    markReviewReads = harness.markReviewReads;
    list = harness.list;
    detail = harness.detail;
    releases = harness.releases;
    history = harness.history;
  },
}));

const at = '2026-10-15T00:00:00.000Z';
const subject = { authority: 'https://issuer.test', membershipId: 'member-A' };
const bytes = Buffer.from('the exact package uploaded before a lost response');
const sha = crypto.createHash('sha256').update(bytes).digest('hex');
const revision = { releaseId: 'release-1', sha256: 'b'.repeat(64), displayUpdatedAt: at };
function submission(): SubmissionView {
  return {
    submissionId: 'submission-1',
    releaseId: 'release-1',
    version: '1.0.0',
    submittedAt: at,
    publishSource: 'community_upload',
    source: 'manual',
    revision,
    revisionState: 'current',
    reviewStatus: 'pending',
    decidedAt: null,
    reason: null,
  };
}
function operation(status: ContributionOperation['status']): ContributionOperation {
  return {
    subject,
    operationId: 'operation-1',
    status,
    createdAt: at,
    updatedAt: at,
    expiresAt: '2099-10-15T00:00:00.000Z',
    failure: null,
    receipt:
      status === 'succeeded'
        ? {
            operationId: 'operation-1',
            submissionId: 'submission-1',
            pluginId: 'canonical-plugin',
            releaseId: 'release-1',
            ghostId: 'hello',
            version: '1.0.0',
            source: 'manual',
            submittedAt: at,
            uploadedPackage: { sha256: sha, sizeBytes: bytes.length },
            releaseRevision: revision,
            outcome: 'metadata_updated',
          }
        : null,
    submission: status === 'succeeded' ? submission() : null,
  };
}
function uploadResponse() {
  return {
    ...operation('awaiting_upload'),
    upload: {
      putUrl: 'https://storage.test/upload',
      headers: {},
      expiresAt: '2099-10-15T00:00:00.000Z',
    },
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function ownPlugin() {
  return { pluginId: 'canonical-plugin', ghostId: 'hello', namespace: null, name: 'Hello', icon: null,
    updatedAt: at, market: { available: false, unavailableReason: 'not_listed', currentRelease: null },
    latestSubmission: null, actions: { canSubmit: true, canViewMarket: false } };
}
function ownDetail() {
  return { plugin: ownPlugin(), latestSubmissionContent: null, queriedAt: at,
    history: { events: [], nextCursor: null } };
}
import * as host from '../host';
let testGeneration = 0;
let testRoot: string;
beforeEach(async () => {
  vi.resetAllMocks();
  testGeneration++;
  harness.owner = `A:${testGeneration}:1`;
  harness.passive = false;
  harness.packaged = false;
  harness.pluginEndpoint = 'https://plugin.test';
  harness.evidence.mockReturnValue(null);
  testRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-contribution-test-'));
  harness.root = testRoot;
  const directory = await fsp.mkdtemp(path.join(harness.root, 'cindy-contribution-'));
  await fsp.writeFile(path.join(directory, 'plugin.cindy'), bytes);
  const ghost: InstalledGhost = {
    manifest: {
      schemaVersion: 2,
      id: 'hello',
      name: 'Hello',
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
    },
    dir: path.join(harness.root, 'installed'),
    enabled: true,
    namespace: null,
    publishingSource: { kind: 'local', source: 'manual' },
    namespaceState: 'confirmed',
    approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
  };
  harness.ghosts = [ghost];
  harness.readInstallation.mockImplementation((instanceId: string, expected?: { directory: string; approvalToken: string }) => {
    const installed = harness.ghosts.find(item => installedGhostStoragePart(item) === instanceId);
    if (!installed) throw createIpcError('NOT_FOUND', 'Installed plugin not found');
    if (expected && (installed.dir !== expected.directory ||
      ghostInstallApprovalToken(installed.approval) !== expected.approvalToken))
      throw createIpcError('PRECONDITION_FAILED', 'Installed plugin changed');
    return { ghost: installed, source: installed.publishingSource };
  });
  harness.entry = {
    owner: harness.owner,
    directory,
    filePath: path.join(directory, 'plugin.cindy'),
    approvalToken: ghostInstallApprovalToken(ghost.approval),
    installationDir: ghost.dir,
    publishingSourceKey: JSON.stringify(ghost.publishingSource),
    pinned: false,
    contentSha256: sha,
    idempotencyKey: '00000000-0000-4000-8000-000000000002',
    expiresAt: Date.now() + 60_000,
    summary: {
      preparedId: 'prepared-1',
      instanceId: 'hello',
      pluginId: null,
      ghostId: 'hello',
      name: 'Hello',
      description: '',
      releaseNotes: 'Initial local test functionality',
      version: '1.0.0',
      sha256: sha,
      sizeBytes: bytes.length,
      expiresAt: '2099-10-15T00:00:00.000Z',
    },
  };
  harness.snapshot.mockImplementation(async () => harness.entry!.summary);
  harness.detail.mockResolvedValue(ownDetail());
  harness.preflight.mockResolvedValue({ subject, queriedAt: at, policyVersion: 2, target: { pluginId: null, ghostId: 'hello', version: '1.0.0', expectedRelease: null }, pendingRelease: null, blockers: [], actions: { canSubmit: true } });
  harness.changes.mockResolvedValue({ subject, queriedAt: at, changedAt: at, eventCount: 1 });
  harness.list.mockResolvedValue({ plugins: [], nextCursor: null });
  harness.prepare.mockResolvedValue(uploadResponse());
  harness.commit.mockResolvedValue({ subject, operationId: 'operation-1', status: 'validating' });
  harness.operation.mockResolvedValue(operation('succeeded'));
  harness.put.mockImplementation(async (handle: fsp.FileHandle) => {
    const result = Buffer.alloc(bytes.length);
    await handle.read(result, 0, result.length, 0);
    expect(result).toEqual(bytes);
  });
});
afterEach(async () => {
  await fsp.rm(testRoot, { recursive: true, force: true });
});

describe('community submission', () => {
  it('rejects an official market target despite a current submission grant, before reading bytes', async () => {
    harness.ghosts[0].publishingSource = { kind: 'public-market', pluginId: 'canonical-plugin' };
    harness.detail.mockResolvedValue({ ...ownDetail(), plugin: { ...ownPlugin(), publisherKind: 'official' } });
    await expect(host.prepareContribution('hello', 'manual')).rejects.toThrow('OFFICIAL_PLUGIN_GITHUB_REQUIRED');
    expect(harness.snapshot).not.toHaveBeenCalled();
    expect(harness.preflight).not.toHaveBeenCalled();
    expect(harness.prepare).not.toHaveBeenCalled();
  });
  it('rejects a local copy resolved to an official target by preflight', async () => {
    harness.preflight.mockResolvedValueOnce({ ...(await harness.preflight()), target: {
      pluginId: 'canonical-plugin', ghostId: 'hello', version: '1.0.0', expectedRelease: null } });
    harness.detail.mockResolvedValue({ ...ownDetail(), plugin: { ...ownPlugin(), publisherKind: 'official' } });
    await expect(host.prepareContribution('hello', 'ai')).rejects.toThrow('OFFICIAL_PLUGIN_GITHUB_REQUIRED');
    expect(harness.prepare).not.toHaveBeenCalled();
    expect(harness.put).not.toHaveBeenCalled();
  });
  it('keeps third-party public targets with a current grant available for preparation', async () => {
    harness.ghosts[0].publishingSource = { kind: 'public-market', pluginId: 'canonical-plugin' };
    harness.entry!.publishingSourceKey = JSON.stringify(harness.ghosts[0].publishingSource);
    harness.preflight.mockResolvedValueOnce({ ...(await harness.preflight()), target: {
      pluginId: 'canonical-plugin', ghostId: 'hello', version: '1.0.0', expectedRelease: null } });
    harness.detail.mockResolvedValue({ ...ownDetail(), plugin: { ...ownPlugin(), publisherKind: 'personal' } });
    expect(await host.prepareContribution('hello', 'manual')).toMatchObject({ preflight: { actions: { canSubmit: true } } });
    expect(harness.snapshot).toHaveBeenCalled();
    expect(harness.prepare).not.toHaveBeenCalled();
  });
  it('does not read downloaded package bytes when detail visibility lacks publishing ACL', async () => {
    harness.ghosts[0].publishingSource = { kind: 'public-market', pluginId: 'canonical-plugin' };
    harness.detail.mockResolvedValue({ plugin: { pluginId: 'canonical-plugin', actions: { canSubmit: false } } });
    await expect(host.prepareContribution('hello', 'ai')).rejects.toThrow('Publishing permission required');
    expect(harness.snapshot).not.toHaveBeenCalled();
    expect(harness.prepare).not.toHaveBeenCalled();
  });
  it.each(['127.0.0.1', 'localhost', '[::1]'])('allows the configured %s dev-local adapter on its exact origin', async (hostname) => {
    harness.pluginEndpoint = `http://${hostname}:43340`;
    const response = uploadResponse();
    response.upload.putUrl = `${harness.pluginEndpoint}/dev-local/member-upload?key=test&storageId=memory`;
    harness.prepare.mockResolvedValueOnce(response);
    await host.prepareContribution('hello', 'manual');
    await host.submitContribution('prepared-1');
    await vi.waitFor(() => expect(host.contributionTransferStatus('prepared-1').stage).toBe('complete'));
    expect(harness.put).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ putUrl: response.upload.putUrl }));
  });

  it.each([
    { label: 'remote HTTP endpoint', endpoint: 'http://plugin.example.test:43340', url: 'http://plugin.example.test:43340/dev-local/member-upload' },
    { label: 'HTTPS configuration', endpoint: 'https://plugin.test', url: 'http://127.0.0.1:43340/dev-local/member-upload' },
    { label: 'another local port', endpoint: 'http://127.0.0.1:43340', url: 'http://127.0.0.1:43341/dev-local/member-upload' },
    { label: 'another local path', endpoint: 'http://127.0.0.1:43340', url: 'http://127.0.0.1:43340/other-upload' },
    { label: 'userinfo', endpoint: 'http://127.0.0.1:43340', url: 'http://user:secret@127.0.0.1:43340/dev-local/member-upload' },
    { label: 'packaged application', endpoint: 'http://127.0.0.1:43340', url: 'http://127.0.0.1:43340/dev-local/member-upload', packaged: true },
    { label: 'a loopback-looking DNS name', endpoint: 'http://127.evil.test:43340', url: 'http://127.evil.test:43340/dev-local/member-upload' },
  ])('refuses $label before sending any package bytes', async ({ endpoint, url, packaged }) => {
    harness.pluginEndpoint = endpoint;
    harness.packaged = packaged ?? false;
    const response = uploadResponse();
    response.upload.putUrl = url;
    harness.prepare.mockResolvedValueOnce(response);
    await host.prepareContribution('hello', 'manual');
    await host.submitContribution('prepared-1');
    await vi.waitFor(() => expect(host.contributionTransferStatus('prepared-1')).toMatchObject({ stage: 'complete', errorCode: 'PRECONDITION_FAILED' }));
    expect(harness.put).not.toHaveBeenCalled();
    expect(harness.commit).not.toHaveBeenCalled();
  });

  it.each(['Authorization', 'Proxy-Authorization', 'Cookie'])('refuses the sensitive %s header even on the exact dev-local origin', async (header) => {
    harness.pluginEndpoint = 'http://127.0.0.1:43340';
    const response = uploadResponse();
    response.upload.putUrl = `${harness.pluginEndpoint}/dev-local/member-upload`;
    response.upload.headers = { [header]: 'not-a-real-credential' };
    harness.prepare.mockResolvedValueOnce(response);
    await host.prepareContribution('hello', 'manual');
    await host.submitContribution('prepared-1');
    await vi.waitFor(() => expect(host.contributionTransferStatus('prepared-1')).toMatchObject({ stage: 'complete', errorCode: 'PRECONDITION_FAILED' }));
    expect(harness.put).not.toHaveBeenCalled();
  });

  it('keeps 202 as processing without inventing a pending submission', async () => {
    const query = deferred<ContributionOperation>();
    harness.operation.mockImplementationOnce(() => query.promise);
    await host.prepareContribution('hello', 'manual');
    await host.submitContribution('prepared-1');
    await vi.waitFor(() => expect(harness.operation).toHaveBeenCalledTimes(1));
    const result = host.contributionTransferStatus('prepared-1');
    expect(result.stage).toBe('processing');
    expect(result.operation?.receipt).toBeNull();
    expect(result.operation?.submission).toBeNull();
    expect(harness.ghosts[0].publishingSource).toEqual({ kind: 'local', source: 'manual' });
    query.resolve(operation('succeeded'));
    await vi.waitFor(() => expect(host.contributionTransferStatus('prepared-1').stage).toBe('complete'));
    expect(host.contributionTransferStatus('prepared-1').stage).toBe('complete');
  });

  // Unit regressions through prepare/submit/status: removing upload recovery must
  // preserve owner/ACL guards and prevent a lost commit from submitting twice.
  function pendingRows(): unknown[] {
    const dir = path.join(harness.root, 'plugin-contributions');
    const file = fs.existsSync(dir) && fs.readdirSync(dir).find(name => name.startsWith('pending-'));
    return file ? JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')) : [];
  }
  async function prepareAgain(id = 'prepared-2') {
    harness.entry = { ...harness.entry!, owner: harness.owner, pinned: false,
      summary: { ...harness.entry!.summary, preparedId: id },
      idempotencyKey: '00000000-0000-4000-8000-000000000003' };
    return host.prepareContribution('hello', 'manual');
  }
  async function finished(id = 'prepared-1') {
    await vi.waitFor(() => expect(host.contributionTransferStatus(id).stage).toBe('complete'));
    return host.contributionTransferStatus(id);
  }
  it('releases a failed pre-commit snapshot without creating persistent upload history', async () => {
    harness.prepare.mockRejectedValueOnce(new Error('prepare response lost'));
    await host.prepareContribution('hello', 'manual');
    await host.submitContribution('prepared-1');
    expect((await finished()).errorCode).toBe('INTERNAL');
    expect(pendingRows()).toEqual([]);
    expect(harness.put).not.toHaveBeenCalled();
    expect(harness.commit).not.toHaveBeenCalled();
    expect(releasePreparedContribution).toHaveBeenCalledWith('prepared-1');
  });
  // 上传器已区分“可能写入”和“尚未写入”；原成功用例没有覆盖这个错误协议。
  // 最小输入：一次 PUT 抛出带 disposition 的错误；unit，结果仍沿同一个 operation。
  it.each(['commit_same_upload', 'retry_same_url'] as const)('handles PUT disposition %s without another upload', async disposition => {
    harness.put.mockRejectedValueOnce(Object.assign(new Error('upload response lost'), { disposition }));
    await host.prepareContribution('hello', 'manual');
    await host.submitContribution('prepared-1');
    const result = await finished();
    expect(harness.prepare).toHaveBeenCalledTimes(1);
    expect(harness.put).toHaveBeenCalledTimes(1);
    if (disposition === 'commit_same_upload') {
      expect(result.operation?.status).toBe('succeeded');
      expect(result.errorCode).toBeNull();
      expect(harness.commit).toHaveBeenCalledTimes(1);
    } else {
      expect(result.errorCode).toBe('INTERNAL');
      expect(harness.commit).not.toHaveBeenCalled();
    }
    expect(pendingRows()).toEqual([]);
  });
  it('resolves a lost commit through the normal submit action without re-uploading or saving terminal history', async () => {
    harness.commit.mockRejectedValueOnce(new Error('commit response lost'));
    await host.prepareContribution('hello', 'manual');
    await host.submitContribution('prepared-1');
    await finished();
    expect(pendingRows()).toEqual([expect.objectContaining({ operationId: 'operation-1', contentSha256: sha })]);
    expect(JSON.stringify(pendingRows())).not.toContain('plugin.cindy');
    expect(JSON.stringify(pendingRows())).not.toContain('receipt');
    await prepareAgain();
    await host.submitContribution('prepared-2');
    const result = await finished('prepared-2');
    expect(result.operation?.receipt?.uploadedPackage.sha256).toBe(sha);
    expect(result.operation?.receipt?.releaseRevision.sha256).toBe(revision.sha256);
    expect(harness.prepare).toHaveBeenCalledTimes(1);
    expect(harness.put).toHaveBeenCalledTimes(1);
    expect(harness.commit).toHaveBeenCalledTimes(1);
    expect(pendingRows()).toEqual([]);
  });
  it.each(['validating', 'publishing'] as const)('confirms the same %s commit without a separate resume capability', async status => {
    harness.commit.mockRejectedValueOnce(new Error('commit response lost'));
    await host.prepareContribution('hello', 'manual');
    await host.submitContribution('prepared-1');
    await finished();
    const calls: string[] = [];
    harness.operation.mockImplementationOnce(async () => { calls.push('get'); return operation(status); });
    harness.commit.mockImplementationOnce(async () => { calls.push('commit'); });
    await prepareAgain();
    await host.submitContribution('prepared-2');
    expect((await finished('prepared-2')).operation?.status).toBe('succeeded');
    expect(calls).toEqual(['get', 'commit']);
    expect(harness.prepare).toHaveBeenCalledTimes(1);
    expect(harness.put).toHaveBeenCalledTimes(1);
    expect(harness.commit).toHaveBeenCalledTimes(2);
  });
  it.each(['revoked', 'official'] as const)('refuses another write when the pending target becomes %s', async condition => {
    harness.preflight.mockResolvedValue({ ...(await harness.preflight()), target: {
      pluginId: 'canonical-plugin', ghostId: 'hello', version: '1.0.0', expectedRelease: null } });
    harness.commit.mockRejectedValueOnce(new Error('commit response lost'));
    await host.prepareContribution('hello', 'manual');
    await host.submitContribution('prepared-1');
    await finished();
    await prepareAgain();
    harness.operation.mockResolvedValueOnce(operation('publishing'));
    harness.detail.mockResolvedValue({ ...ownDetail(), plugin: { ...ownPlugin(),
      publisherKind: condition === 'official' ? 'official' : 'personal',
      actions: { canSubmit: condition !== 'revoked', canViewMarket: true } } });
    await host.submitContribution('prepared-2');
    expect((await finished('prepared-2')).errorCode).toBe(condition === 'official' ? 'OFFICIAL_PLUGIN_GITHUB_REQUIRED' : 'PERMISSION_DENIED');
    expect(harness.operation).toHaveBeenCalledWith('operation-1');
    expect(harness.commit).toHaveBeenCalledTimes(1);
    expect(harness.put).toHaveBeenCalledTimes(1);
  });
  it('does not start another version while an earlier commit remains unconfirmed', async () => {
    harness.commit.mockRejectedValueOnce(new Error('commit response lost'));
    await host.prepareContribution('hello', 'manual');
    await host.submitContribution('prepared-1');
    await finished();
    await prepareAgain();
    harness.entry!.contentSha256 = 'c'.repeat(64);
    harness.operation.mockResolvedValueOnce(operation('publishing'));
    await host.submitContribution('prepared-2');
    expect((await finished('prepared-2')).errorCode).toBe('INTERNAL');
    expect(harness.commit).toHaveBeenCalledTimes(1);
    expect(harness.prepare).toHaveBeenCalledTimes(1);
    expect(pendingRows()).toHaveLength(1);
  });
  it('keeps duplicate clicks on the same active submission instead of starting another upload', async () => {
    const gate = deferred<ReturnType<typeof uploadResponse>>();
    harness.prepare.mockReturnValueOnce(gate.promise);
    await host.prepareContribution('hello', 'manual');
    await host.submitContribution('prepared-1');
    await prepareAgain();
    const duplicate = await host.submitContribution('prepared-2');
    expect(duplicate.localId).toBe('prepared-1');
    gate.resolve(uploadResponse());
    await finished();
    expect(harness.prepare).toHaveBeenCalledTimes(1);
    expect(harness.put).toHaveBeenCalledTimes(1);
    expect(harness.commit).toHaveBeenCalledTimes(1);
  });
  it('aborts a changed installation from the byte callback without throwing or committing', async () => {
    let callbackReturned = false;
    let uploadAborted = false;
    harness.put.mockImplementation(async (_handle, options) => {
      harness.readInstallation.mockImplementation(() => { throw createIpcError('PRECONDITION_FAILED', 'installation changed'); });
      options.onBytes(1);
      callbackReturned = true;
      uploadAborted = options.signal.aborted;
      throw createIpcError('MUTATION_CANCELLED', 'upload aborted');
    });
    await host.prepareContribution('hello', 'manual');
    await host.submitContribution('prepared-1');
    expect((await finished()).errorCode).toBe('MUTATION_CANCELLED');
    expect(callbackReturned && uploadAborted).toBe(true);
    expect(harness.commit).not.toHaveBeenCalled();
  });
  it('rechecks the accepted AI permission before commit after an asynchronous upload', async () => {
    const caller = vi.fn(async () => undefined);
    harness.put.mockImplementationOnce(async () => {
      caller.mockRejectedValue(createIpcError('PERMISSION_DENIED', 'task permissions changed'));
    });
    await host.prepareContribution('hello', 'ai');
    await host.submitContribution('prepared-1', caller);
    expect((await finished()).errorCode).toBe('PERMISSION_DENIED');
    expect(harness.put).toHaveBeenCalledTimes(1);
    expect(harness.commit).not.toHaveBeenCalled();
  });
  it('does not let an old account generation overwrite a newly confirmed result', async () => {
    const gate = deferred<void>();
    harness.commit.mockReturnValueOnce(gate.promise);
    await host.prepareContribution('hello', 'manual');
    await host.submitContribution('prepared-1');
    await vi.waitFor(() => expect(harness.commit).toHaveBeenCalledTimes(1));
    harness.owner = `A:${testGeneration}:2`;
    await prepareAgain();
    await host.submitContribution('prepared-2');
    await finished('prepared-2');
    expect(pendingRows()).toEqual([]);
    gate.reject(new Error('late failure from the old owner'));
    await vi.waitFor(() => expect(releasePreparedContribution).toHaveBeenCalledWith('prepared-1'));
    expect(pendingRows()).toEqual([]);
    expect(host.contributionTransferStatus('prepared-2').operation?.status).toBe('succeeded');
  });
});

describe('submission preview ownership', () => {
  it('never starts an operation when the displayed package has changed', async () => {
    await host.prepareContribution('hello', 'manual');
    harness.verifyContent.mockRejectedValueOnce(new Error('[CONTRIBUTION_PACKAGE_CHANGED] changed'));
    await expect(host.submitContribution('prepared-1')).rejects.toThrow('CONTRIBUTION_PACKAGE_CHANGED');
    expect(harness.prepare).not.toHaveBeenCalled();
    expect(harness.put).not.toHaveBeenCalled();
    expect(releasePreparedContribution).toHaveBeenCalledWith('prepared-1');
  });
  // 原用例在 submit 返回后才关闭页面，漏掉校验 await 尚未结束时的快照释放竞态。
  // unit 最小输入：校验挂起时关闭页面；真实临时包必须保留到同一提交完成。
  it('keeps transfer bytes when a detail cleanup runs during submission validation', async () => {
    const gate = deferred<void>();
    harness.verifyContent.mockReturnValueOnce(gate.promise);
    const { directory, filePath } = harness.entry!;
    vi.mocked(releasePreparedContribution).mockImplementation(async () => {
      await fsp.rm(directory, { recursive: true, force: true });
    });
    await host.prepareContribution('hello', 'manual');
    const starting = host.submitContribution('prepared-1');
    await host.discardContribution('prepared-1');
    const retained = fs.existsSync(filePath);
    gate.resolve();
    await starting;
    await vi.waitFor(() => expect(host.contributionTransferStatus('prepared-1').stage).toBe('complete'));
    const result = host.contributionTransferStatus('prepared-1');
    expect(retained).toBe(true);
    expect(result.operation?.status).toBe('succeeded');
    expect(harness.put).toHaveBeenCalledTimes(1);
    expect(harness.commit).toHaveBeenCalledTimes(1);
  });
  it('keeps a first submission without release notes eligible when the server allows it', async () => {
    delete harness.entry!.summary.releaseNotes;
    const prepared = await host.prepareContribution('hello', 'manual');
    expect(harness.preflight).toHaveBeenCalledWith({ pluginId: null, ghostId: 'hello', version: '1.0.0', hasReleaseNotes: false });
    expect(prepared.preflight?.actions.canSubmit).toBe(true);
    expect(prepared.preflight?.blockers).toEqual([]);
    expect(harness.prepare).not.toHaveBeenCalled();
  });
  it('blocks an unavailable preflight without remote mutation', async () => {
    harness.preflight.mockResolvedValueOnce({ subject, queriedAt: at, policyVersion: 2, target: { pluginId: null, ghostId: 'hello', version: '1.0.0', expectedRelease: null }, pendingRelease: { releaseId: 'pending', version: '0.9.0' }, blockers: [{ code: 'PLUGIN_PENDING_RELEASE_EXISTS', message: 'Review already pending' }], actions: { canSubmit: false } });
    await host.prepareContribution('hello', 'manual');
    await expect(host.submitContribution('prepared-1')).rejects.toThrow('PLUGIN_PENDING_RELEASE_EXISTS');
    expect(harness.prepare).not.toHaveBeenCalled();
  });
});

describe('review result reading state', () => {
  function approved() { return { ...submission(), reviewStatus: 'approved' as const, decidedAt: at }; }
  function plugin(latestSubmission: SubmissionView = approved()) {
    return { pluginId: 'plugin-1', updatedAt: at, latestSubmission };
  }
  // The real poll entry must skip full reads for equal owner/token, reread local
  // markers, and detect equal-timestamp new events. Existing review tests lack changes.
  it('skips list/detail for an unchanged token but detects a new event count at the same timestamp', async () => {
    harness.list.mockResolvedValue({ plugins: [plugin()], nextCursor: null });
    const service = await import('../reviewUpdates');
    const [first] = await service.reviewUpdates();
    await service.markReviewRead('plugin-1', first.key);
    expect((await service.reviewUpdates())[0].unread).toBe(false);
    expect(harness.list).toHaveBeenCalledTimes(1); expect(harness.detail).toHaveBeenCalledTimes(1);
    harness.changes.mockResolvedValue({ subject, queriedAt: at, changedAt: at, eventCount: 2 });
    harness.detail.mockResolvedValue({ history: { events: [{ eventId: 'disabled', type: 'disabled', at,
      releaseId: null, version: null, revision: null }], nextCursor: null } });
    expect(await service.reviewUpdates()).toEqual([expect.objectContaining({ status: 'disabled', unread: true })]);
    expect(harness.list).toHaveBeenCalledTimes(2); expect(harness.detail).toHaveBeenCalledTimes(2);
    harness.changes.mockRejectedValueOnce(new Error('changes offline'));
    await expect(service.reviewUpdates()).rejects.toThrow('changes offline');
    expect(harness.list).toHaveBeenCalledTimes(2);
  });
  // #1541 review: public and team (organization) results are separate entry points, so a pending
  // or failing side neither delays nor fails the other. Minimal failing input: public never settles.
  it('reads team results while the public read is pending and keeps either side independent of the other failing', async () => {
    harness.orgOwner = 'org-owner';
    harness.orgChanges.mockResolvedValue({ changedAt: at, eventCount: 1 });
    harness.orgList.mockResolvedValue({ nextCursor: null, plugins: [{ id: 't1', ghostId: 'g', name: 'G', myRole: 'creator',
      status: 'active', latestRelease: { id: 'r1', version: '1', reviewStatus: 'rejected' },
      latestReviewEvent: { id: 'e-t1', kind: 'rejected', at, releaseId: 'r1', actorType: 'organization' } }] });
    try {
      let release!: () => void;
      harness.changes.mockImplementationOnce(() => new Promise((_, reject) => { release = () => reject(new Error('public offline')); }));
      const service = await import('../reviewUpdates');
      const publicRead = service.reviewUpdates();
      expect((await service.organizationReviewUpdates()).updates).toEqual([expect.objectContaining({ pluginId: 'org:t1', status: 'rejected', unread: true })]);
      release();
      await expect(publicRead).rejects.toThrow('public offline');
      harness.list.mockResolvedValue({ plugins: [plugin()], nextCursor: null });
      harness.orgChanges.mockRejectedValueOnce(new Error('team offline'));
      await expect(service.organizationReviewUpdates()).rejects.toThrow('team offline');
      expect((await service.reviewUpdates()).map(item => item.pluginId)).toEqual(['plugin-1']);
    } finally {
      harness.orgOwner = null;
    }
  });
  // Greptile review on #12208: a first submission (pending) or becoming a maintainer is not a
  // review result, so the team list must follow the change signal itself. Minimal failing input:
  // eventCount moves while the only plugin is pending — no review update, but a new token.
  it('reports the team change signal even when the change is not a review result', async () => {
    harness.orgOwner = 'org-owner';
    harness.orgChanges.mockResolvedValueOnce({ changedAt: at, eventCount: 10 }).mockResolvedValueOnce({ changedAt: at, eventCount: 11 });
    harness.orgList.mockResolvedValue({ nextCursor: null, plugins: [{ id: 't2', ghostId: 'g2', name: 'G2', myRole: 'creator',
      status: 'active', latestRelease: { id: 'r1', version: '1', reviewStatus: 'pending' }, latestReviewEvent: null }] });
    try {
      const service = await import('../reviewUpdates');
      const first = await service.organizationReviewUpdates();
      const second = await service.organizationReviewUpdates();
      expect(first.updates).toEqual([]);
      expect(second.updates).toEqual([]);
      expect(first.changeToken).not.toBeNull();
      expect(second.changeToken).not.toBe(first.changeToken);
    } finally {
      harness.orgOwner = null;
    }
  });
  it('retains the token read before a full refresh so an event arriving during it is fetched next time', async () => {
    harness.list.mockResolvedValue({ plugins: [plugin()], nextCursor: null });
    harness.detail.mockImplementationOnce(async () => {
      harness.changes.mockResolvedValue({ subject, queriedAt: at, changedAt: at, eventCount: 2 });
      return { history: { events: [], nextCursor: null } };
    });
    const service = await import('../reviewUpdates');
    await service.reviewUpdates(); await service.reviewUpdates();
    expect(harness.list).toHaveBeenCalledTimes(2);
  });
  it.each([
    ['disabled', undefined, 'disabled'], ['disabled', 'archived', 'archived'],
    ['revoked', undefined, 'revoked'], ['enabled', undefined, 'enabled'],
  ])('lets a newer %s/%s market event replace an approval and a later review replace that event', async (type, pluginStatus, status) => {
    harness.list.mockResolvedValue({ plugins: [plugin()], nextCursor: null });
    harness.detail.mockResolvedValue({ history: { events: [{ eventId: 'market-event', type, pluginStatus,
      at: '2026-10-16T00:00:00.000Z', releaseId: null, version: null, revision: null }], nextCursor: null } });
    const service = await import('../reviewUpdates');
    expect(await service.reviewUpdates()).toEqual([expect.objectContaining({ status, unread: true })]);
    harness.changes.mockResolvedValue({ subject, queriedAt: at, changedAt: at, eventCount: 2 });
    harness.list.mockResolvedValue({ plugins: [plugin({ ...approved(), decidedAt: '2026-10-17T00:00:00.000Z' })], nextCursor: null });
    expect(await service.reviewUpdates()).toEqual([expect.objectContaining({ status: 'approved', decidedAt: '2026-10-17T00:00:00.000Z' })]);
  });
  it('does not light a result dot for a current-version change alone', async () => {
    harness.list.mockResolvedValue({ plugins: [plugin(submission())], nextCursor: null });
    harness.detail.mockResolvedValue({ history: { events: [{ eventId: 'current', type: 'current_changed', at,
      releaseId: revision.releaseId, version: '1.0.0', revision, reason: 'Switch version' }], nextCursor: null } });
    const service = await import('../reviewUpdates');
    expect(await service.reviewUpdates()).toEqual([]);
  });
  it('keeps an older proven approval discoverable beneath a newer pending version and caches its history', async () => {
    harness.list.mockResolvedValue({ plugins: [plugin({ ...submission(), reviewStatus: 'pending', decidedAt: null })], nextCursor: null });
    harness.detail.mockResolvedValue({ history: { events: [], nextCursor: 'older' } });
    harness.history.mockResolvedValue({ events: [{ type: 'approved', at, revision, version: '1.0.0' }], nextCursor: null });
    const service = await import('../reviewUpdates');
    const result = await service.reviewUpdates();
    expect(result).toEqual([expect.objectContaining({ pluginId: 'plugin-1', status: 'approved', unread: true, decidedAt: at })]);
    expect(harness.history).toHaveBeenCalledWith('plugin-1', 'older');
    await service.reviewUpdates();
    expect(harness.detail).toHaveBeenCalledTimes(1);
  });
  it('persists the exact decision per account across a new login generation and never acknowledges a later decision', async () => {
    harness.list.mockResolvedValue({ plugins: [plugin()], nextCursor: null });
    let service = await import('../reviewUpdates');
    const [first] = await service.reviewUpdates();
    await service.markReviewRead('plugin-1', first.key);
    expect((await service.reviewUpdates())[0].unread).toBe(false);
    // reset-modules: Simulate process restart to prove markers survive an empty in-memory review cache.
    vi.resetModules();
    harness.owner = `A:${testGeneration}:2`;
    service = await import('../reviewUpdates');
    expect((await service.reviewUpdates())[0].unread).toBe(false);
    harness.changes.mockResolvedValue({ subject, queriedAt: at, changedAt: at, eventCount: 2 });
    harness.list.mockResolvedValue({ plugins: [plugin({ ...approved(), decidedAt: '2026-10-16T00:00:00.000Z' })], nextCursor: null });
    expect((await service.reviewUpdates())[0].unread).toBe(true);
    await expect(service.markReviewRead('plugin-1', first.key)).rejects.toThrow('PRECONDITION_FAILED');
    harness.owner = `B:${testGeneration}:1`;
    expect((await service.reviewUpdates())[0].unread).toBe(true);
    harness.passive = true;
    await expect(service.markReviewRead('plugin-1', first.key)).rejects.toThrow('PRECONDITION_FAILED');
  });
  it('reads every plugin page, ignores unproven legacy decisions, and rejects late responses from a previous account', async () => {
    harness.list.mockResolvedValueOnce({ plugins: [], nextCursor: 'page-2' })
      .mockResolvedValueOnce({ plugins: [plugin({ ...approved(), decidedAt: null })], nextCursor: null });
    harness.detail.mockResolvedValue({ history: { events: [{ type: 'approved', at, revision: null, version: '1.0.0' }], nextCursor: null } });
    const service = await import('../reviewUpdates');
    expect(await service.reviewUpdates()).toEqual([]);
    expect(harness.list).toHaveBeenLastCalledWith({ query: '', filter: 'all', cursor: 'page-2' });
    let finish!: (value: unknown) => void;
    harness.list.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    harness.changes.mockResolvedValue({ subject, queriedAt: at, changedAt: at, eventCount: 2 });
    const late = service.reviewUpdates();
    await Promise.resolve();
    harness.owner = `B:${testGeneration}:1`;
    finish({ plugins: [plugin()], nextCursor: null });
    await expect(late).rejects.toThrow('OWNER_CHANGED');
    harness.list.mockRejectedValueOnce(new Error('offline'));
    await expect(service.reviewUpdates()).rejects.toThrow('offline');
  });
  // reviewUpdates 的真实分页入口；已有用例只覆盖向前翻页，漏掉重复游标占住 inFlight。
  // unit 最小输入：连续两页返回同一游标；失败后下一次正常读取仍须能得到未读审核结果。
  it.each(['list', 'history'] as const)('rejects a repeated %s cursor and permits the next review refresh', async source => {
    if (source === 'list') {
      harness.list.mockResolvedValueOnce({ plugins: [], nextCursor: 'repeat' })
        .mockResolvedValueOnce({ plugins: [], nextCursor: 'repeat' })
        .mockRejectedValue(new Error('unexpected repeated list request'));
    } else {
      harness.list.mockResolvedValue({ plugins: [plugin({ ...submission(), reviewStatus: 'pending', decidedAt: null })], nextCursor: null });
      harness.detail.mockResolvedValue({ history: { events: [], nextCursor: 'repeat' } });
      harness.history.mockResolvedValueOnce({ events: [], nextCursor: 'repeat' })
        .mockRejectedValue(new Error('unexpected repeated history request'));
    }
    const service = await import('../reviewUpdates');
    await expect(service.reviewUpdates()).rejects.toThrow('PRECONDITION_FAILED');
    expect(source === 'list' ? harness.list : harness.history).toHaveBeenCalledTimes(source === 'list' ? 2 : 1);
    harness.list.mockResolvedValue({ plugins: [plugin()], nextCursor: null });
    harness.detail.mockResolvedValue({ history: { events: [], nextCursor: null } });
    expect(await service.reviewUpdates()).toEqual([expect.objectContaining({ pluginId: 'plugin-1', unread: true })]);
  });

  it('syncs public review read markers across fresh clients and refreshes without re-fetching plugin details', async () => {
    const readAt = '2026-10-16T00:00:00.000Z';
    const expectedKey = JSON.stringify([revision.releaseId, revision.sha256, revision.displayUpdatedAt, 'approved', at]);
    harness.list.mockResolvedValue({ plugins: [plugin()], nextCursor: null });
    harness.changes.mockResolvedValue({ subject, queriedAt: at, changedAt: at, eventCount: 1, readUpdatedAt: null });
    harness.markReviewReads.mockResolvedValue({ subject, queriedAt: readAt, readUpdatedAt: readAt, reads: { 'plugin-1': expectedKey } });

    const service = await import('../reviewUpdates');
    const [unread] = await service.reviewUpdates();
    expect(unread.unread).toBe(true);
    expect(harness.reviewReads).not.toHaveBeenCalled();

    await service.markReviewRead('plugin-1', unread.key);
    expect(harness.markReviewReads).toHaveBeenCalledWith([{ pluginId: 'plugin-1', key: unread.key, decidedAt: at }]);

    // Simulate a brand-new client with an empty userData directory logging into the same account.
    harness.root = path.join(testRoot, 'fresh-client');
    harness.owner = `A:${testGeneration}:2`;
    harness.changes.mockResolvedValue({ subject, queriedAt: readAt, changedAt: at, eventCount: 1, readUpdatedAt: readAt });
    harness.reviewReads.mockResolvedValue({ subject, queriedAt: readAt, readUpdatedAt: readAt, reads: { 'plugin-1': expectedKey } });
    const [freshClientUpdate] = await service.reviewUpdates();
    expect(freshClientUpdate.unread).toBe(false);
    expect(harness.reviewReads).toHaveBeenCalledTimes(1);

    // Subsequent poll with unchanged readUpdatedAt must not re-fetch /review-reads or /plugins.
    const listCalls = harness.list.mock.calls.length;
    expect((await service.reviewUpdates())[0].unread).toBe(false);
    expect(harness.reviewReads).toHaveBeenCalledTimes(1);
    expect(harness.list).toHaveBeenCalledTimes(listCalls);
  });

  it('clears an already-open client when another device marks a review read and backfills pre-upgrade local markers', async () => {
    const readAt = '2026-10-16T01:00:00.000Z';
    const expectedKey = JSON.stringify([revision.releaseId, revision.sha256, revision.displayUpdatedAt, 'approved', at]);
    harness.list.mockResolvedValue({ plugins: [plugin()], nextCursor: null });
    harness.changes.mockResolvedValueOnce({ subject, queriedAt: at, changedAt: at, eventCount: 1, readUpdatedAt: null });

    const service = await import('../reviewUpdates');
    expect((await service.reviewUpdates())[0].unread).toBe(true);
    expect(harness.list).toHaveBeenCalledTimes(1);

    // Another device marks the same review read: readUpdatedAt advances while changedAt/eventCount stay put.
    harness.changes.mockResolvedValueOnce({ subject, queriedAt: readAt, changedAt: at, eventCount: 1, readUpdatedAt: readAt });
    harness.reviewReads.mockResolvedValueOnce({ subject, queriedAt: readAt, readUpdatedAt: readAt, reads: { 'plugin-1': expectedKey } });
    expect((await service.reviewUpdates())[0].unread).toBe(false);
    expect(harness.list).toHaveBeenCalledTimes(1);
    expect(harness.reviewReads).toHaveBeenCalledTimes(1);

    // Pre-upgrade local read marker on a client when server still has readUpdatedAt: null gets backfilled once.
    harness.changes.mockResolvedValue({ subject, queriedAt: at, changedAt: at, eventCount: 1, readUpdatedAt: null });
    harness.markReviewReads.mockResolvedValueOnce({ subject, queriedAt: readAt, readUpdatedAt: readAt, reads: { 'plugin-1': expectedKey } });
    expect((await service.reviewUpdates())[0].unread).toBe(false);
    expect(harness.markReviewReads).toHaveBeenCalledWith([{ pluginId: 'plugin-1', key: expectedKey, decidedAt: at }]);
  });

  it('syncs organization team review read markers with the org prefix stripped on the wire', async () => {
    const readAt = '2026-10-16T02:00:00.000Z';
    harness.orgOwner = 'org-owner';
    harness.orgList.mockResolvedValue({
      nextCursor: null,
      plugins: [{
        id: 't1', ghostId: 'g', name: 'G', myRole: 'creator',
        status: 'active', latestRelease: { id: 'r1', version: '1', reviewStatus: 'approved' },
        latestReviewEvent: { id: 'e-t1', kind: 'approved', at, releaseId: 'r1', actorType: 'organization' },
      }],
    });
    harness.orgChanges.mockResolvedValue({ changedAt: at, eventCount: 1, readUpdatedAt: null });
    const remote = deferred<unknown>();
    harness.orgMarkReviewReads.mockReturnValueOnce(remote.promise);
    try {
      const service = await import('../reviewUpdates');
      const first = await service.organizationReviewUpdates();
      expect(first.updates).toEqual([expect.objectContaining({ pluginId: 'org:t1', key: 'e-t1', unread: true })]);

      await service.markReviewRead('org:t1', 'e-t1');
      expect(harness.orgMarkReviewReads).toHaveBeenCalledWith([{ pluginId: 't1', key: 'e-t1', decidedAt: at }]);
      remote.resolve({ readUpdatedAt: readAt, reads: { t1: 'e-t1' } });

      // Fresh client with empty local markers reads synced org read markers from server.
      harness.root = path.join(testRoot, 'fresh-client');
      harness.owner = `A:${testGeneration}:2`;
      harness.orgOwner = 'org-owner-fresh-client';
      harness.orgChanges.mockResolvedValue({ changedAt: at, eventCount: 1, readUpdatedAt: readAt });
      harness.orgReviewReads.mockResolvedValue({ readUpdatedAt: readAt, reads: { t1: 'e-t1' } });
      const second = await service.organizationReviewUpdates();
      expect(second.updates).toEqual([expect.objectContaining({ pluginId: 'org:t1', key: 'e-t1', unread: false })]);
    } finally {
      harness.orgOwner = null;
    }
  });

  it('persists local reads before remote writes settle and backfills after a network failure', async () => {
    harness.list.mockResolvedValue({ plugins: [plugin()], nextCursor: null });
    harness.changes.mockResolvedValue({ subject, queriedAt: at, changedAt: at, eventCount: 1, readUpdatedAt: null });
    const remote = deferred<unknown>();
    harness.markReviewReads.mockReturnValueOnce(remote.promise);
    const service = await import('../reviewUpdates');
    const [first] = await service.reviewUpdates();
    await service.markReviewRead('plugin-1', first.key);
    expect(harness.markReviewReads).toHaveBeenCalledTimes(1);
    const accountFile = (account: string) => path.join(testRoot, 'plugin-contributions',
      `review-read-${crypto.createHash('sha256').update(account).digest('hex')}.v1.json`);
    expect(JSON.parse(await fsp.readFile(accountFile('A'), 'utf8')).read).toEqual({ 'plugin-1': first.key });

    const originalOwner = harness.owner;
    harness.owner = `B:${testGeneration}:1`;
    remote.reject(new Error('offline'));
    expect((await service.reviewUpdates())[0].unread).toBe(true);
    expect(fs.existsSync(accountFile('B'))).toBe(false);

    harness.owner = originalOwner;
    harness.markReviewReads.mockResolvedValueOnce({ subject, queriedAt: at, readUpdatedAt: at, reads: { 'plugin-1': first.key } });
    expect((await service.reviewUpdates())[0].unread).toBe(false);
    expect(harness.markReviewReads).toHaveBeenCalledTimes(2);
    expect(harness.markReviewReads).toHaveBeenLastCalledWith([{ pluginId: 'plugin-1', key: first.key, decidedAt: at }]);
  });
});


// 测试价值：列表/详情直接读取现有身份与来源，不增加发布关联或安装写入。
// 依据：namespace + id 是已安装插件身份；提审/上架不能改变安装来源。
// 缺口：原用例依赖已撤除的关联记录，无法覆盖无回执和正常本地迭代。
// 最小输入：本人 API 的一个目标和一个同 ID 安装；tier: unit。
describe('author installation projection', () => {
  // #11918, unit: reading an existing submission must still show its page access
  // when the only stale field is the resource's former, untyped height hint.
  it('shows page permissions in a stored submission with a historical height hint', async () => {
    harness.detail.mockResolvedValue({
      ...ownDetail(), plugin: { ...ownPlugin(), latestSubmission: submission() },
      latestSubmissionContent: { manifest: { schemaVersion: 3, minCindyVersion: '0.1.122-beta',
        id: 'hello', name: 'Hello', version: '1.0.0', entry: 'main.js',
        tools: [{ name: 'open', description: 'Open' }],
        mcpApps: { ui: { resources: [{ uri: 'ui://form', file: 'form.html', initialHeight: '240' }],
          tools: { open: { resourceUri: 'ui://form' } } } },
      } },
    });
    const { plugin } = await host.myPluginDetail('canonical-plugin');
    expect(plugin.latestSubmission?.content?.permissions).toContainEqual(
      expect.objectContaining({ key: 'ui:pages', detailArgs: expect.objectContaining({ pages: 'ui://form' }) }),
    );
  });
  // Unit: the list projection must retain description and moderation reason from
  // one server summary, while older projections without description stay readable.
  it('preserves the server description and market reason in the list', async () => {
    harness.list.mockResolvedValue({ plugins: [{
      ...ownPlugin(), description: 'Catalog description', market: { ...ownPlugin().market, reason: '停止维护' },
    }], nextCursor: null, queriedAt: at });
    expect((await host.listMyPlugins({ query: '', filter: 'all' })).plugins[0]).toMatchObject({
      description: 'Catalog description', market: { reason: '停止维护' },
    });
    harness.list.mockResolvedValue({ plugins: [ownPlugin()], nextCursor: null, queriedAt: at });
    const [legacy] = (await host.listMyPlugins({ query: '', filter: 'all' })).plugins;
    expect(legacy.market.reason).toBeNull();
    expect(legacy.description).toBeUndefined();
  });
  async function localView() {
    harness.list.mockResolvedValue({ plugins: [ownPlugin()], nextCursor: null, queriedAt: at });
    return (await host.listMyPlugins({ query: '', filter: 'all' })).plugins[0];
  }
  it('keeps official plugin facts readable while projecting client submission as unavailable', async () => {
    harness.list.mockResolvedValue({ plugins: [{ ...ownPlugin(), publisherKind: 'official' }], nextCursor: null, queriedAt: at });
    const result = (await host.listMyPlugins({ query: '', filter: 'all' })).plugins[0];
    expect(result).toMatchObject({ publisherKind: 'official', actions: { submitUpdate: false },
      localInstallation: { state: 'installed', version: '1.0.0', origin: 'local' } });
    expect(harness.prepare).not.toHaveBeenCalled();
    expect(harness.snapshot).not.toHaveBeenCalled();
  });
  it('shows the installed local version without a submission or a separate association', async () => {
    expect(await localView()).toMatchObject({ localInstallation: {
      state: 'installed', instanceId: 'hello', origin: 'local', version: '1.0.0', enabled: true,
    }, localInstanceId: 'hello' });
    expect((await host.myPluginDetail('canonical-plugin')).plugin.localVersion).toBe('1.0.0');
    harness.ghosts[0] = { ...harness.ghosts[0], enabled: false,
      manifest: { ...harness.ghosts[0].manifest, name: 'Renamed plugin', version: '1.2.0' },
      approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000099' } };
    expect(await localView()).toMatchObject({ localInstallation: {
      state: 'installed', version: '1.2.0', enabled: false, origin: 'local',
    } });
    expect(harness.snapshot).not.toHaveBeenCalled();
    expect(harness.prepare).not.toHaveBeenCalled();
    expect(harness.commit).not.toHaveBeenCalled();
  });
  it('does not match another ID or organization namespace, even with the same display name', async () => {
    const original = harness.ghosts[0];
    harness.ghosts = [{ ...original, manifest: { ...original.manifest, id: 'different' } }];
    expect((await localView()).localInstallation).toEqual({ state: 'missing' });
    harness.ghosts = [{ ...original, namespace: 'org' }];
    expect((await localView()).localInstallation).toEqual({ state: 'missing' });
  });
  it('reports unavailable instead of missing when the installation cannot be read', async () => {
    harness.ghosts = [];
    harness.readAvailable.mockImplementation(() => { throw new Error('unreadable registry'); });
    expect(await localView()).toMatchObject({ localInstallation: { state: 'unavailable' }, localInstanceId: null });
    expect(harness.readAvailable).toHaveBeenCalledWith('hello');
  });
  it('does not change the local source after a submission succeeds', async () => {
    await host.prepareContribution('hello', 'manual');
    await host.submitContribution('prepared-1');
    await vi.waitFor(() => expect(host.contributionTransferStatus('prepared-1').stage).toBe('complete'));
    expect(host.contributionTransferStatus('prepared-1').operation?.status).toBe('succeeded');
    expect((await localView()).localInstallation).toMatchObject({ state: 'installed', origin: 'local' });
    expect(harness.ghosts).toHaveLength(1);
  });
  it('never substitutes a private, custom, or unverified installation for this public target', async () => {
    harness.ghosts[0].publishingSource = { kind: 'unavailable' };
    expect(await localView()).toMatchObject({ localInstallation: { state: 'unavailable' }, localInstanceId: null });
  });
  // Local authoring + the published instance is a normal state; Main must expose exact choices.
  it('offers both approved instances without choosing one when local and market copies coexist', async () => {
    const original = harness.ghosts[0];
    const market = { ...original, publishingSource: { kind: 'public-market' as const, pluginId: 'canonical-plugin' } };
    const local = { ...original, instanceKey: '_ns__local__hello', namespace: 'local',
      dir: path.join(harness.root, 'local'), manifest: { ...original.manifest, version: '1.1.0' } };
    harness.ghosts = [market, local];
    const ledger = new PluginMarketLedger(path.join(harness.root, 'plugin-market', 'ledger.v1.json'));
    ledger.upsertInstallation({ pluginId: 'canonical-plugin', ghostId: 'hello', namespace: null,
      releaseId: 'release-1', version: '1.0.0', sha256: sha, scope: 'public', organizationId: null,
      source: 'market', installed: true, updatedAt: at });
    harness.evidence.mockReturnValue({ packageSha256: sha });
    expect(await localView()).toMatchObject({ localInstanceId: null, localInstallation: {
      state: 'unavailable', candidates: [
        { instanceId: 'hello', version: '1.0.0', origin: 'public' },
        { instanceId: '_ns__local__hello', version: '1.1.0', origin: 'local' },
      ],
    } });
    expect(harness.snapshot).not.toHaveBeenCalled();
  });

  it('matches public installations using their existing source ledger and approved package', async () => {
    harness.ghosts[0].publishingSource = { kind: 'public-market', pluginId: 'canonical-plugin' };
    const ledger = new PluginMarketLedger(path.join(harness.root, 'plugin-market', 'ledger.v1.json'));
    const record = { pluginId: 'canonical-plugin', ghostId: 'hello', namespace: null,
      releaseId: 'release-1', version: '1.0.0', sha256: sha, scope: 'public' as const, organizationId: null,
      source: 'market' as const, installed: true, updatedAt: at };
    ledger.upsertInstallation(record);
    harness.evidence.mockReturnValue({ packageSha256: sha });
    expect(await localView()).toMatchObject({ localInstallation: {
      state: 'installed', instanceId: 'hello', version: '1.0.0', origin: 'public',
    } });
    harness.ghosts[0].publishingSource = { kind: 'public-market', pluginId: 'different-plugin' };
    expect((await localView()).localInstallation).toEqual({ state: 'unavailable' });
    harness.ghosts[0].publishingSource = { kind: 'public-market', pluginId: 'canonical-plugin' };
    ledger.upsertInstallation({ ...record, pluginId: 'different-plugin' });
    expect((await localView()).localInstanceId).toBeNull();
    expect(harness.snapshot).not.toHaveBeenCalled();
  });
  it('resolves a local update through server preflight and checks the returned publishing permission', async () => {
    harness.preflight.mockResolvedValue({ ...(await harness.preflight()), target: {
      pluginId: 'canonical-plugin', ghostId: 'hello', version: '1.0.0', expectedRelease: null } });
    await host.prepareContribution('hello', 'manual');
    expect(harness.preflight).toHaveBeenCalledWith({ pluginId: null, ghostId: 'hello', version: '1.0.0', hasReleaseNotes: true });
    expect(harness.detail).toHaveBeenCalledWith('canonical-plugin');
    harness.detail.mockResolvedValue({ ...ownDetail(), plugin: {
      ...ownPlugin(), actions: { canSubmit: false, canViewMarket: false },
    } });
    await expect(host.prepareContribution('hello', 'manual')).rejects.toThrow('PERMISSION_DENIED');
  });
});

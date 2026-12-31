import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { executeContributionSubmit, type Submission, type PendingCommit } from '../contributionSubmitCore';
import type { ContributionOperation, SubmissionView } from '../../../shared/pluginContributionContract';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ServerApiError } from '../../serverApiClient.desktop';

const harness = vi.hoisted(() => ({
  owner: 'A:1',
  token: '',
  membershipKind: 'personal' as 'personal' | 'org',
  fetch: vi.fn(),
  discover: vi.fn(),
  refresh: vi.fn(),
  delay: vi.fn(async (_ms?: number) => undefined),
}));
vi.mock('node:timers/promises', () => ({
  setTimeout: harness.delay,
}));
vi.mock('electron', () => ({
  app: { getVersion: () => '1.0.0' },
  net: { fetch: harness.discover },
}));
vi.mock('../../authManager', () => ({
  getAccessToken: () => harness.token,
  getActiveAuthRealm: () => 'cn',
  getAuthState: () => ({ user: { id: 'member-A', membershipKind: harness.membershipKind } }),
  refresh: harness.refresh,
}));
vi.mock('../../clientEndpointsService', () => ({
  getClientEndpoint: () => 'https://plugin.test',
  getClientEndpointForRealm: () => 'https://auth.test',
}));
vi.mock('../../serverApiClient.desktop', () => ({
  serverApiFetch: harness.fetch,
  ServerApiError: class extends Error {
    constructor(
      readonly code: string,
      readonly statusCode: number,
      message: string,
    ) {
      super(message);
    }
  },
}));
vi.mock('../prepared', () => ({
  contributionOwnerKey: () => harness.owner,
  assertContributionOwner: (owner: string) => {
    if (owner !== harness.owner) throw new Error('[OWNER_CHANGED] changed');
  },
}));

const issuer = 'https://trusted-issuer.test';
const subject = { authority: issuer, membershipId: 'member-A' };
const page = () => ({
  subject,
  queriedAt: '2026-10-15T00:00:00.000Z',
  plugins: [],
  nextCursor: null,
});
const listInput = { query: '', filter: 'all' };
import { ContributionApi as Api } from '../api';
let testClock = 0;
beforeEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 9, 21) + ++testClock * 360_000);
  harness.owner = 'A:1';
  harness.membershipKind = 'personal';
  harness.token = `unused.${Buffer.from(JSON.stringify({ iss: issuer, sub: 'member-A', ctx: 'personal' })).toString('base64url')}.unused`;
  harness.discover.mockResolvedValue({ ok: true, json: async () => ({ issuer }) });
  harness.fetch.mockResolvedValue(page());
});
afterEach(() => vi.restoreAllMocks());

it('keeps a document-scoped 401 out of the global credential vault', async () => {
  let vaultWrites = 0;
  harness.refresh.mockImplementation(async () => { vaultWrites++; });
  harness.fetch.mockRejectedValueOnce(new ServerApiError('TOKEN_EXPIRED', 401, 'expired'));
  const scope = { assertCurrent: vi.fn() };
  await expect(new Api(undefined, scope).list(listInput)).rejects.toThrow('ACCOUNT_REAUTH_REQUIRED');
  expect(vaultWrites).toBe(0);
  expect(harness.fetch).toHaveBeenCalledTimes(1);
});

it('retries once using the refresh authority of the original request', async () => {
  harness.fetch.mockRejectedValueOnce(new ServerApiError('TOKEN_EXPIRED', 401, 'expired'));
  const scope = { assertCurrent: vi.fn(), refresh: vi.fn(async () => true) };
  await expect(new Api(undefined, scope).list(listInput)).resolves.toEqual(page());
  expect(scope.refresh).toHaveBeenCalledTimes(1);
  expect(harness.refresh).not.toHaveBeenCalled();
  expect(harness.fetch).toHaveBeenCalledTimes(2);
});

const at = '2026-10-15T00:00:00.000Z';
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

it.each(['lose lease', 'lose reply'])('keeps the original submission identity after %s', async scenario => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'submission-intent-'));
  try {
    const filePath = path.join(directory, 'plugin.cindy');
    await fs.writeFile(filePath, bytes);
    const summary = { preparedId: 'p1', instanceId: 'hello', pluginId: null, ghostId: 'hello',
      name: 'Hello', description: '', version: '1.0.0', sha256: sha, sizeBytes: bytes.length, expiresAt: at };
    const fresh = (): Submission => ({
      prepared: summary, request: { sizeBytes: bytes.length, sha256: sha, source: 'manual',
        target: { ghostId: 'hello', pluginId: null, version: '1.0.0', expectedRelease: null } },
      stage: 'prepared', operation: null, errorCode: null, controller: new AbortController(),
      entry: { summary, owner: 'A', directory, filePath, approvalToken: 'approved', installationDir: 'original',
        contentSha256: sha, publishingSourceKey: 'local', pinned: true, idempotencyKey: 'key', expiresAt: 0 },
    });
    let allowed = true;
    let rows: PendingCommit[] = [];
    const prepare = vi.fn(async () => uploadResponse());
    const commit = vi.fn(async () => { throw Error('lost reply'); });
    const read = vi.fn(async () => operation('succeeded'));
    const ports: Parameters<typeof executeContributionSubmit>[1] = {
      api: { detail: vi.fn(), operation: read }, scope: { assertCurrent() { if (!allowed) throw Error('lost lease'); } },
      writer: () => ({ prepare, commit }), assertContributionOwner() {}, assertPreparedInstallation() {},
      assertClientPublishingTarget() {}, assertWritableInstance() {}, pendingCommits: () => rows,
      writePendingCommits: (_owner, values) => { rows = values; }, clearPendingCommit: () => { rows = []; },
      endpoint: () => 'https://plugin.test', development: false,
      putLocalFile: vi.fn(async () => { if (scenario === 'lose lease') allowed = false; return { bytesSent: bytes.length }; }),
    };
    await expect(executeContributionSubmit(fresh(), ports)).rejects.toThrow(scenario === 'lose lease' ? 'lost lease' : 'lost reply');
    if (scenario === 'lose lease') {
      expect(rows).toEqual([]);
      expect(commit).not.toHaveBeenCalled();
    } else {
      expect(rows.map(row => row.operationId)).toEqual(['operation-1']);
      await executeContributionSubmit(fresh(), ports);
      expect(read).toHaveBeenCalledExactlyOnceWith('operation-1');
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(commit).toHaveBeenCalledExactlyOnceWith('operation-1');
      expect(rows).toEqual([]);
    }
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

it('reports distinct error codes for other-package pending commits and unconfirmed results while replaying non-terminal same-package commit', async () => {
  const summary = { preparedId: 'p1', instanceId: 'hello', pluginId: null, ghostId: 'hello',
    name: 'Hello', description: '', version: '1.0.0', sha256: sha, sizeBytes: bytes.length, expiresAt: at };
  const previousRequest = { sizeBytes: bytes.length, sha256: sha, source: 'manual' as const,
    target: { ghostId: 'hello', pluginId: null, version: '1.0.0', expectedRelease: null } };
  const makePending = (): PendingCommit => ({
    operationId: 'operation-1',
    request: previousRequest,
    instanceId: 'hello',
    installationDir: 'original',
    approvalToken: 'approved',
    contentSha256: sha,
  });
  const makeSubmission = (version = '1.0.0', contentSha256 = sha): Submission => ({
    prepared: { ...summary, version },
    request: { ...previousRequest, target: { ...previousRequest.target, version } },
    stage: 'prepared',
    operation: null,
    errorCode: null,
    controller: new AbortController(),
    entry: {
      summary: { ...summary, version },
      owner: 'A',
      directory: 'unused',
      filePath: 'unused',
      approvalToken: 'approved',
      installationDir: 'original',
      contentSha256,
      publishingSourceKey: 'local',
      pinned: true,
      idempotencyKey: 'key',
      expiresAt: 0,
    },
  });

  const commit = vi.fn();
  const prepare = vi.fn();
  const clearPendingCommit = vi.fn();
  const readOther = vi.fn(async () => operation('awaiting_upload'));
  await expect(executeContributionSubmit(makeSubmission('1.0.1', 'c'.repeat(64)), {
    api: { detail: vi.fn(), operation: readOther },
    writer: () => ({ prepare, commit }),
    assertContributionOwner() {},
    assertPreparedInstallation() {},
    assertClientPublishingTarget() {},
    assertWritableInstance() {},
    pendingCommits: () => [makePending()],
    writePendingCommits: vi.fn(),
    clearPendingCommit,
    endpoint: () => 'https://plugin.test',
    development: false,
    putLocalFile: vi.fn(),
  })).rejects.toMatchObject({ code: 'CONTRIBUTION_PENDING_OTHER_PACKAGE' });
  expect(clearPendingCommit).not.toHaveBeenCalled();
  expect(commit).not.toHaveBeenCalled();
  expect(prepare).not.toHaveBeenCalled();

  const readUnconfirmed = vi.fn(async () => operation('awaiting_upload'));
  harness.delay.mockClear();
  await expect(executeContributionSubmit(makeSubmission(), {
    api: { detail: vi.fn(), operation: readUnconfirmed },
    writer: () => ({ prepare, commit }),
    assertContributionOwner() {},
    assertPreparedInstallation() {},
    assertClientPublishingTarget() {},
    assertWritableInstance() {},
    pendingCommits: () => [makePending()],
    writePendingCommits: vi.fn(),
    clearPendingCommit,
    endpoint: () => 'https://plugin.test',
    development: false,
    putLocalFile: vi.fn(),
  })).rejects.toMatchObject({ code: 'CONTRIBUTION_RESULT_UNCONFIRMED' });
  expect(readUnconfirmed).toHaveBeenCalledTimes(9);
  expect(harness.delay.mock.calls.map(([ms]) => ms)).toEqual([1000, 2000, 3000, 4000, 5000, 5000, 5000, 5000]);
  expect(commit).toHaveBeenCalledExactlyOnceWith('operation-1');
  expect(prepare).not.toHaveBeenCalled();
  expect(clearPendingCommit).not.toHaveBeenCalled();

  for (const [status, expectedCode] of [
    ['failed', 'CONTRIBUTION_IDEMPOTENCY_CONFLICT'],
    ['expired', 'CONTRIBUTION_IDEMPOTENCY_CONFLICT'],
    ['succeeded', 'CONTRIBUTION_REVISION_STALE'],
  ] as const) {
    clearPendingCommit.mockClear();
    commit.mockClear();
    prepare.mockClear();
    const readTerminalOther = vi.fn(async () => operation(status));
    await expect(executeContributionSubmit(makeSubmission('1.0.1', 'c'.repeat(64)), {
      api: { detail: vi.fn(), operation: readTerminalOther },
      writer: () => ({ prepare, commit }),
      assertContributionOwner() {},
      assertPreparedInstallation() {},
      assertClientPublishingTarget() {},
      assertWritableInstance() {},
      pendingCommits: () => [makePending()],
      writePendingCommits: vi.fn(),
      clearPendingCommit,
      endpoint: () => 'https://plugin.test',
      development: false,
      putLocalFile: vi.fn(),
    })).rejects.toMatchObject({ code: expectedCode });
    expect(clearPendingCommit).toHaveBeenCalledExactlyOnceWith('A', 'operation-1');
    expect(commit).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
  }
});

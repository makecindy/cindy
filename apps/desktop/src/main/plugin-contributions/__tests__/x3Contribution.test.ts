import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { registerPluginContributionsIpc } from '../registerIpc.js';
import { executeContributionSubmit, type Submission } from '../contributionSubmitCore.js';
import { createReviewReadStateCore } from '../reviewReadStateCore.js';
import type { PreparedEntry } from '../prepared.js';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, raw: unknown) => Promise<unknown>>(),
  entry: null as unknown as PreparedEntry,
  upload: vi.fn(), prepare: vi.fn(), verify: vi.fn(),
}));
vi.mock('electron', () => ({ app: { getPath: () => '/nonexistent/cindy-x3-profile' }, ipcMain: { handle: (key: string, fn: never) => h.handlers.set(key, fn) } }));
vi.mock('../../security/trustedAppRenderer', () => ({ assertTrustedAppRendererEvent() {} }));
vi.mock('../../i18n.desktop', () => ({ getResolvedMainLocale: () => 'en' }));
vi.mock('../../appSessionState', () => ({ activeOwnerScopeKey: () => 'A', isAppSessionBoundaryPending: () => false }));
vi.mock('../../authManager', () => ({ isPassiveSharedUserDataInstance: () => false }));
vi.mock('../../lifecycle', () => ({ onQuit() {} }));
vi.mock('../../serverApiClient.desktop', () => ({ ServerApiError: Error }));
vi.mock('../../clientEndpointsService', () => ({}));
vi.mock('../../cindy-brain/index', () => ({}));
vi.mock('../../plugin-publisher/putObject', () => ({ putLocalFile: h.upload }));
vi.mock('../prepared', () => ({
  contributionOwnerKey: () => 'A',
  readContributionInstallation: () => ({ ghost: { dir: 'dir', approval: { state: 'approved', revision: '1' } }, source: { kind: 'local' } }),
  getPreparedContribution: () => h.entry, prepareInstalledContribution: () => h.entry.summary,
  assertPreparedContent: h.verify, assertPreparedInstallation() {}, assertContributionOwner() {}, releasePreparedContribution() {},
}));
vi.mock('../api', () => ({
  ContributionApi: class {
    owner = 'A';
    prepare = h.prepare;
    async preflight() { return { actions: { canSubmit: true }, target: { ghostId: 'hello', pluginId: null, version: '1', expectedRelease: null } }; }
  },
}));
const summary = { preparedId: 'prepared', instanceId: 'hello', pluginId: null, ghostId: 'hello', name: 'Hello',
  description: '', version: '1', sha256: 'a'.repeat(64), sizeBytes: 12, expiresAt: '2099-01-01T00:00:00.000Z' };
function entry(): PreparedEntry {
  return { summary: { ...summary }, owner: 'A', directory: 'dir', filePath: 'unused', installationDir: 'dir', approvalToken: '1',
    contentSha256: summary.sha256, publishingSourceKey: 'local', pinned: false, idempotencyKey: 'key', expiresAt: Date.now() + 60000 };
}
it('rejects the next document submitting the previous prepared package before upload', async () => {
  registerPluginContributionsIpc();
  const sender = Object.assign(new EventEmitter(), { mainFrame: {}, isDestroyed: () => false });
  const event = { sender, senderFrame: sender.mainFrame };
  h.entry = entry();
  await expect(h.handlers.get('plugin-contributions:prepare')!(event, { instanceId: 'hello' })).resolves.toMatchObject({ preparedId: 'prepared' });
  sender.emit('did-navigate');
  await expect(h.handlers.get('plugin-contributions:submit')!(event, 'prepared')).rejects.toThrow('CONNECTION_CANCELLED');
  expect(h.verify).not.toHaveBeenCalled();
  expect(h.prepare).not.toHaveBeenCalled();
  expect(h.upload).not.toHaveBeenCalled();
});

it.each(['failed', 'expired', 'awaiting_upload', 'validating'] as const)('reconciles the original operation after a lost reply (%s)', async status => {
  const request = { sizeBytes: 12, sha256: summary.sha256, source: 'manual' as const,
    target: { ghostId: 'hello', pluginId: null, version: '1', expectedRelease: null } };
  const value: Submission = { entry: entry(), request, prepared: summary, controller: new AbortController(),
    stage: 'prepared', operation: null, errorCode: null };
  const nonTerminal = status === 'awaiting_upload' || status === 'validating';
  const operation = vi.fn().mockResolvedValueOnce({ operationId: 'old', status, receipt: null })
    .mockResolvedValue({ operationId: 'old', status: 'expired', receipt: null });
  const prepare = vi.fn(), commit = vi.fn(), write = vi.fn(), upload = vi.fn(), clear = vi.fn();
  await executeContributionSubmit(value, {
    api: { operation, detail: vi.fn() }, writer: () => ({ prepare, commit }), putLocalFile: upload,
    pendingCommits: () => [{ operationId: 'old', request, installationDir: 'dir', approvalToken: '1', instanceId: 'hello', contentSha256: summary.sha256 }],
    writePendingCommits: write, clearPendingCommit: clear, assertContributionOwner() {}, assertWritableInstance() {},
    assertPreparedInstallation() {}, assertClientPublishingTarget() {}, endpoint: () => '', development: false,
  });
  expect(operation.mock.calls).toEqual(nonTerminal ? [['old'], ['old']] : [['old']]);
  expect(value.operation?.status).toBe(status === 'failed' ? 'failed' : 'expired');
  expect(clear).toHaveBeenCalledExactlyOnceWith('A', 'old');
  if (nonTerminal) expect(commit).toHaveBeenCalledExactlyOnceWith('old');
  else expect(commit).not.toHaveBeenCalled();
  for (const fn of [prepare, write, upload]) expect(fn).not.toHaveBeenCalled();
});

it('rechecks the document after waiting for the marker lock', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'x3-review-'));
  const file = path.join(root, 'reviews.json');
  const markReviewReads = vi.fn(async () => ({}));
  const core = createReviewReadStateCore({
    ownerKey: () => 'A', assertOwner() {}, passive: () => false, organizationScope: () => null,
    file: () => file, serverStatus: () => undefined, teamApi: vi.fn(),
    publicApi: () => ({ owner: 'A', markReviewReads, changes: async () => ({ changedAt: 'now', eventCount: 1, readUpdatedAt: null }),
      list: async () => ({ plugins: [{ pluginId: 'one' }] }),
      detail: async () => ({ history: { events: [{ type: 'disabled', at: 'now', eventId: 'event' }] } }) } as never),
  });
  try {
    const [update] = await core.reviewUpdates();
    let live = true;
    const result = core.markReviewRead('one', update!.key, { assertCurrent() { if (!live) throw Error('old document'); } });
    live = false;
    await expect(result).rejects.toThrow('old document');
    expect(fs.existsSync(file)).toBe(false);
    expect(markReviewReads).not.toHaveBeenCalled();
    await core.markReviewRead('one', update!.key);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).read.one).toBe(update!.key);
    expect(markReviewReads).toHaveBeenCalledOnce();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it('isolates caller scopes across coalesced reviewUpdates requests', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'x3-review-coalesce-'));
  const file = path.join(root, 'reviews.json');
  const gate1 = Promise.withResolvers<void>();
  const gate2 = Promise.withResolvers<void>();
  const gate3 = Promise.withResolvers<void>();
  let phase = 0;
  const changes = vi.fn(async () => {
    phase++;
    if (phase === 1) await gate1.promise;
    else if (phase === 2) await gate2.promise;
    else await gate3.promise;
    return { changedAt: `t-${phase}`, eventCount: phase, readUpdatedAt: null };
  });
  const list = vi.fn(async () => ({ plugins: [{ pluginId: 'one' }], nextCursor: null }));
  const detail = vi.fn(async () => ({ history: { events: [{ type: 'disabled', at: 'now', eventId: 'event' }] } }));
  const core = createReviewReadStateCore({
    ownerKey: () => 'A', assertOwner() {}, passive: () => false, organizationScope: () => null,
    file: () => file, serverStatus: () => undefined, teamApi: vi.fn(),
    publicApi: scope => ({
      owner: 'A',
      async changes() { scope?.assertCurrent(); const r = await changes(); scope?.assertCurrent(); return r; },
      async list() { scope?.assertCurrent(); return list(); },
      async detail() { scope?.assertCurrent(); return detail(); },
    } as never),
  });
  try {
    let firstAlive = true, secondAlive = true;
    const scopeA = { assertCurrent() { if (!firstAlive) throw new Error('[CONNECTION_CANCELLED] A'); } };
    const scopeB = { assertCurrent() { if (!secondAlive) throw new Error('[CONNECTION_CANCELLED] B'); } };
    const first = core.reviewUpdates(scopeA);
    const second = core.reviewUpdates(scopeB);
    firstAlive = false;
    gate1.resolve();
    const [resA, resB] = await Promise.allSettled([first, second]);
    expect(resA.status).toBe('rejected');
    expect(resB.status).toBe('fulfilled');
    expect(changes).toHaveBeenCalledTimes(1);

    firstAlive = true;
    secondAlive = true;
    const third = core.reviewUpdates(scopeA);
    const fourth = core.reviewUpdates(scopeB);
    secondAlive = false;
    gate2.resolve();
    const [resC, resD] = await Promise.allSettled([third, fourth]);
    expect(resC.status).toBe('fulfilled');
    expect(resD.status).toBe('rejected');
    expect(changes).toHaveBeenCalledTimes(2);

    const listCallsBefore = list.mock.calls.length;
    firstAlive = true;
    secondAlive = true;
    const fifth = core.reviewUpdates(scopeA);
    const sixth = core.reviewUpdates(scopeB);
    firstAlive = false;
    secondAlive = false;
    gate3.resolve();
    const [resE, resF] = await Promise.allSettled([fifth, sixth]);
    expect(resE.status).toBe('rejected');
    expect(resF.status).toBe('rejected');
    expect(list.mock.calls.length).toBe(listCallsBefore);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

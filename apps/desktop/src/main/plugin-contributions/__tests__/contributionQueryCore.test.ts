import { mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createContributionQueryCore } from '../contributionQueryCore.js';

import { createOutboundTransport } from '../../maker-host/outbound-fetch.js';

function transport(fetcher: typeof fetch) {
  return {
    outboundFetch: (url: Parameters<typeof fetch>[0], init: RequestInit | undefined, guard: () => void) => { guard(); return fetcher(url, init); }, locale: () => 'en', auth: { getAccessToken: () => null, refresh: async () => false, invalidateSession: async () => { } },
    log: { debug() { }, warn() { }, error() { } }
  };
}

it('checks the writer after credential preparation and reconciles an uncertain cancellation across restart', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cancel-review-'));
  const now = '2026-01-01T00:00:00.000Z';
  const release = { releaseId: 'release', sha256: 'a'.repeat(64), revision: now };
  const subject = { authority: 'https://fixture.invalid', membershipId: 'test' };
  let posts = 0, generation = 0, held = false, loseReply = false, cancelled = false;
  let beforeSend = () => { };
  const server = createServer((request, response) => {
    if (request.method === 'POST') {
      posts++;
      if (loseReply) { response.destroy(); return; }
      cancelled = true;
    }
    const submission = {
      submissionId: 's', releaseId: 'release', version: '1', submittedAt: now,
      publishSource: 'community_upload', source: null, revision: { releaseId: 'release', sha256: release.sha256, displayUpdatedAt: now },
      revisionState: 'current', reviewStatus: cancelled ? 'cancelled' : 'pending', decidedAt: null, reason: null, actions: { canCancelReview: true }
    };
    response.end(JSON.stringify({ subject, queriedAt: now, pluginId: 'plugin', submission, releases: [submission], nextCursor: null }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const nativeFetch = globalThis.fetch;
  let simulateProxy = false;
  const proxy = createOutboundTransport(async () => { await Promise.resolve(); generation++; return null; }, { warn() {}, debug() {} });
  const create = () => {
    const original = generation;
    return createContributionQueryCore({
      assertCurrent() { if (generation !== original) throw Error('changed'); },
      assertWritableInstance() { if (held) throw Error('passive'); },
      installation: () => ({ state: 'missing' }), intentDirectory: () => root,
      authorize: async () => ({ subject, token: 'fixture', baseUrl: origin }),
      transport: { ...transport(fetch), outboundFetch(url, init, guard) {
        if (simulateProxy && init?.method === 'POST') return proxy.outboundFetch('https://proxy-test.invalid/cancel', init, guard);
        guard();
        return nativeFetch(url, init);
      }, locale() { beforeSend(); return 'en'; } }, clientVersion: 'fixture',
    });
  };
  try {
    for (const reason of ['generation', 'passive']) {
      let auths = 0;
      beforeSend = () => { if (++auths === 2) { if (reason === 'passive') held = true; else generation++; } };
      await expect(create().cancelPluginReview('plugin', release)).rejects.toThrow();
      expect(posts).toBe(0);
      held = false;
    }
    beforeSend = () => { };
    simulateProxy = true;
    const dispatch = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => nativeFetch(origin + '/cancel', init));
    try {
      await expect(create().cancelPluginReview('plugin', release)).rejects.toThrow('changed');
      expect(posts).toBe(0);
      expect(await readdir(root)).toEqual([]);
    } finally { dispatch.mockRestore(); simulateProxy = false; }
    loseReply = true;
    await expect(create().cancelPluginReview('plugin', release)).rejects.toThrow();
    expect(posts).toBe(1);
    await expect(create().cancelPluginReview('plugin', release)).rejects.toThrow();
    expect(posts).toBe(1);
    cancelled = true;
    expect((await create().cancelPluginReview('plugin', release)).reviewStatus).toBe('cancelled');
    expect(posts).toBe(1);
    cancelled = false;
    loseReply = false;
    expect((await create().cancelPluginReview('plugin', release)).reviewStatus).toBe('cancelled');
    expect(posts).toBe(2);
  } finally {
    const closed = once(server, 'close');
    server.closeAllConnections();
    server.close();
    await closed;
    await rm(root, { recursive: true, force: true });
  }
});

it.each([
  { status: 400, retired: true, superseded: false, canRetry: true },
  { status: 401, retired: true, superseded: false, canRetry: true },
  { status: 403, retired: true, superseded: false, canRetry: true },
  { status: 422, retired: true, superseded: false, canRetry: true },
  { status: 422, retired: false, superseded: false, canRetry: true },
  { status: 422, retired: true, superseded: true, canRetry: false },
  { status: 500, retired: true, superseded: false, canRetry: false },
])('settles a cancellation (HTTP $status, retired: $retired, superseded: $superseded) with retry allowed: $canRetry', async ({ status, retired, superseded, canRetry }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cancel-settlement-'));
  const now = '2026-01-01T00:00:00.000Z';
  const release = { releaseId: 'release', sha256: 'a'.repeat(64), revision: now };
  const subject = { authority: 'https://fixture.invalid', membershipId: 'actor' };
  const submission = {
    submissionId: 's', releaseId: release.releaseId, version: '1', submittedAt: now,
    publishSource: 'community_upload', source: null,
    revision: { releaseId: release.releaseId, sha256: release.sha256, displayUpdatedAt: now },
    revisionState: 'current', reviewStatus: 'pending', decidedAt: null, reason: null, actions: { canCancelReview: true },
  };
  let generation = 0, posts = 0, reads = 0;
  let markersAtDispatch: string[] = [];
  let replacedMarker = false;
  const create = () => {
    const original = generation;
    return createContributionQueryCore({
      assertCurrent() { if (generation !== original) throw Error('retired'); },
      assertWritableInstance() {},
      installation: () => ({ state: 'missing' }), intentDirectory: () => root,
      authorize: async () => ({ subject, token: 'fixture', baseUrl: subject.authority }),
      clientVersion: 'fixture', transport: transport(async (_url, init) => {
        const envelope = { subject, queriedAt: now, pluginId: 'plugin' };
        if (init?.method !== 'POST') {
          reads++;
          return Response.json({ ...envelope, releases: [submission], nextCursor: null });
        }
        if (++posts === 1) {
          if (retired) generation++;
          markersAtDispatch = await readdir(root);
          if (superseded) {
            const marker = path.join(root, markersAtDispatch[0]);
            const replacement = path.join(root, 'new-cancellation');
            await writeFile(replacement, '', { flag: 'wx' });
            await rm(marker);
            await rename(replacement, marker);
            replacedMarker = true;
          }
          return Response.json({}, { status });
        }
        return Response.json({ ...envelope, submission: { ...submission, reviewStatus: 'cancelled' } });
      }),
    });
  };
  try {
    const cancel = create().cancelPluginReview('plugin', release);
    if (retired) await expect(cancel).rejects.toThrow('retired');
    else await expect(cancel).rejects.toMatchObject({ name: 'ServerApiError', statusCode: status });
    expect(posts).toBe(1);
    expect(reads).toBe(1);
    expect(markersAtDispatch).toHaveLength(1);
    expect(replacedMarker).toBe(superseded);
    expect(await readdir(root)).toEqual(canRetry ? [] : markersAtDispatch);
    if (canRetry) {
      expect((await create().cancelPluginReview('plugin', release)).reviewStatus).toBe('cancelled');
      expect(posts).toBe(2);
    } else {
      await expect(create().cancelPluginReview('plugin', release)).rejects.toThrow('RESULT_UNKNOWN');
      expect(posts).toBe(1);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('looks up a missing delisting receipt without repeating the write', async () => {
  const subject = { authority: 'https://fixture.invalid', membershipId: 'actor' };
  const request = { pluginId: 'p', expectedListingRevision: 'a'.repeat(64),
    reason: '停止维护', idempotencyKey: crypto.randomUUID() };
  const calls: string[] = [];
  const core = createContributionQueryCore({
    authorize: async () => ({ subject, token: 'test', baseUrl: 'https://fixture.invalid' }),
    assertCurrent() {}, assertWritableInstance() {}, intentDirectory() { throw Error('unexpected file'); },
    installation: () => ({ state: 'missing' }), clientVersion: 'fixture', transport: transport(async (url, init) => {
      calls.push(init?.method ?? 'GET');
      if (init?.method === 'POST') throw new TypeError('reply lost');
      expect(String(url)).toContain('/plugins/p/delist/' + request.idempotencyKey);
      return Response.json({ subject, pluginId: 'p', version: '1.0.0', eventId: '1', status: 'pending', submittedAt: new Date().toISOString() });
    }),
  });
  await expect(core.delistPlugin(request)).resolves.toMatchObject({ status: 'pending', version: '1.0.0' });
  expect(calls).toEqual(['POST', 'GET']);
});

it('binds delisting to the owner, exact listing and original operation without a force option', async () => {
  const subject = { authority: 'https://fixture.invalid', membershipId: 'actor' };
  const request = { pluginId: 'p', expectedListingRevision: 'a'.repeat(64),
    reason: '发现安全隐患', idempotencyKey: crypto.randomUUID() };
  let calls = 0;
  const core = createContributionQueryCore({
    authorize: async () => ({ subject, token: 'test', baseUrl: 'https://fixture.invalid' }),
    assertCurrent() {}, assertWritableInstance() {}, intentDirectory() { throw Error('unexpected file'); },
    installation: () => ({ state: 'missing' }), clientVersion: 'fixture', transport: transport(async (url, init) => {
      calls++;
      expect(String(url)).toBe('https://fixture.invalid/api/plugin-contributions/plugins/p/delist');
      expect(init?.method).toBe('POST');
      expect(JSON.parse(String(init?.body))).toEqual({ reason: request.reason,
        expectedListingRevision: request.expectedListingRevision, idempotencyKey: request.idempotencyKey });
      return Response.json({ subject, pluginId: 'p', version: '1.0.0', eventId: '1', status: 'pending', submittedAt: new Date().toISOString() });
    }),
  });
  await expect(core.delistPlugin(request)).resolves.toMatchObject({ status: 'pending' });
  await expect(core.delistPlugin(Object.assign({}, request, { force: true }))).rejects.toThrow();
  expect(calls).toBe(1);
});

it('projects list, detail, releases and uploaded bytes only for the authenticated subject', async () => {
  const now = '2026-01-01T00:00:00.000Z';
  const revision = { releaseId: 'r1', sha256: 'a'.repeat(64), displayUpdatedAt: now };
  const subject = { authority: 'https://fixture.invalid', membershipId: 'actor' };
  const submission = {
    submissionId: 's', releaseId: 'r1', version: '1', submittedAt: now, publishSource: 'community_upload',
    source: null, revision, revisionState: 'current', reviewStatus: 'approved', decidedAt: now, reason: null
  };
  const plugin = {
    pluginId: 'p', ghostId: 'g', scope: 'public', namespace: null, name: 'Example', description: 'fixture', icon: null,
    market: { pluginStatus: 'active', currentRelease: {
      releaseId: 'r0', name: 'Listed name', version: '0.9', sha256: revision.sha256, reviewStatus: 'approved', revokedAt: null,
    }, available: true, unavailableReason: null }, latestSubmission: submission,
    updatedAt: now, publisherKind: 'personal', actions: { canSubmit: true, canViewMarket: false, canDelist: true },
    listingRevision: 'b'.repeat(64)
  };
  const receipt = {
    submissionId: 's', operationId: 'op', pluginId: 'p', releaseId: 'r1', ghostId: 'g', version: '1', source: 'manual', submittedAt: now,
    uploadedPackage: { sha256: revision.sha256, sizeBytes: 100 }, releaseRevision: revision, outcome: 'submitted_for_review'
  };
  let member = 'actor', current = true, retire = false;
  const routes: string[] = [];
  const core = createContributionQueryCore({
    authorize: async () => ({ subject, token: 'test', baseUrl: 'https://fixture.invalid' }), assertCurrent() { if (!current) throw Error('retired'); },
    assertWritableInstance() { throw Error('unexpected write'); }, intentDirectory() { throw Error('unexpected file access'); },
    installation: () => ({ state: 'missing' }), clientVersion: 'fixture', transport: transport(async (url, init) => {
      expect(init?.method).toBe('GET'); routes.push(String(url).slice('https://fixture.invalid/api/plugin-contributions'.length));
      const envelope = { subject: { ...subject, membershipId: member }, queriedAt: now };
      if (retire) current = false;
      return Response.json({
        ...envelope, plugins: [plugin], plugin, latestSubmissionContent: null, history: { events: [], nextCursor: 'next' },
        events: [], nextCursor: null, submission, content: null, receipt, releases: [submission]
      });
    }),
  });
  expect((await core.listMyPlugins({ query: ' abc ', filter: 'published' })).plugins[0]).toMatchObject({
    localInstallation: { state: 'missing' }, name: 'Example', listingRevision: plugin.listingRevision,
  });
  expect(routes[0]).toBe('/plugins?query=abc&filter=listed&limit=20');
  const detail = await core.myPluginDetail('p', 'next');
  expect(detail.nextCursor).toBe(null);
  expect(detail.plugin.listingRevision).toBe(plugin.listingRevision);
  expect(detail.plugin.market).toMatchObject({ name: 'Listed name', version: '0.9' });
  expect((await core.myPluginReleases('p')).releases[0]?.sha256).toBe(revision.sha256);
  expect((await core.myPluginSubmission('p', 's')).uploadedSizeBytes).toBe(100);
  member = 'foreign';
  await expect(core.myPluginDetail('p')).rejects.toThrow('OWNER_CHANGED');
  member = 'actor'; retire = true;
  await expect(core.myPluginSubmission('p', 's')).rejects.toThrow('retired');
});

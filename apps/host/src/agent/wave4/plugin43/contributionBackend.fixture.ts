import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';

export const OPERATION = 'op-1';
export const PLUGIN = 'plugin-1';
export const T0 = '2026-12-01T00:00:00.000Z';
const FUTURE = '2099-01-01T00:00:00.000Z';

interface Hit { method: string; path: string }

export async function httpDouble(t: TestContext) {
  const hits: Hit[] = [];
  const uploads: Buffer[] = [];
  const replies = new Map<string, unknown>();
  const statuses = new Map<string, number>();
  const hooks = new Map<string, () => void>();
  let origin = '';
  let user = 'member-1';
  let statusCalls = 0;
  const subject = () => ({ authority: origin, membershipId: user });
  const send = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const operation = (status: string, request?: { sha256: string; sizeBytes: number; ghostId: string; version: string }) => ({
    subject: subject(), operationId: OPERATION, status, createdAt: T0, updatedAt: T0, expiresAt: FUTURE, failure: null,
    receipt: status === 'succeeded' && request ? {
      submissionId: 'submission-1', operationId: OPERATION, pluginId: PLUGIN, releaseId: 'release-1',
      ghostId: request.ghostId, version: request.version, source: 'manual', submittedAt: T0,
      uploadedPackage: { sha256: request.sha256, sizeBytes: request.sizeBytes },
      releaseRevision: { releaseId: 'release-1', sha256: request.sha256, displayUpdatedAt: T0 },
      outcome: 'submitted_for_review',
    } : null,
    submission: status === 'succeeded' && request ? {
      submissionId: 'submission-1', releaseId: 'release-1', version: request.version, submittedAt: T0,
      publishSource: 'member_upload', source: 'manual',
      revision: { releaseId: 'release-1', sha256: request.sha256, displayUpdatedAt: T0 },
      revisionState: 'current', reviewStatus: 'pending', decidedAt: null, reason: null,
    } : null,
  });
  let lastRequest: { sha256: string; sizeBytes: number; ghostId: string; version: string } | undefined;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', origin);
      const key = `${req.method} ${url.pathname}`;
      hits.push({ method: req.method ?? '', path: url.pathname });
      hooks.get(key)?.();
      const body = Buffer.concat(chunks);
      if (replies.has(key)) {
        const reply = replies.get(key);
        const status = statuses.get(key) ?? 200;
        return void Promise.resolve(typeof reply === 'function' ? reply(url, body) : reply).then(value => send(res, status, value));
      }
      if (key === 'GET /.well-known/openid-configuration') return send(res, 200, { issuer: origin });
      if (key === 'GET /api/plugin-contributions/preflight') {
        return send(res, 200, {
          subject: subject(), queriedAt: T0, policyVersion: 2,
          target: { pluginId: null, ghostId: url.searchParams.get('ghostId'), version: url.searchParams.get('version'), expectedRelease: null },
          pendingRelease: null, blockers: [], actions: { canSubmit: true },
        });
      }
      if (key === 'POST /api/plugin-contributions/prepare') {
        const parsed = JSON.parse(body.toString('utf8'));
        lastRequest = { sha256: parsed.sha256, sizeBytes: parsed.sizeBytes, ghostId: parsed.target.ghostId, version: parsed.target.version };
        return send(res, 200, { ...operation('awaiting_upload'), upload: {
          putUrl: `${origin}/dev-local/member-upload`, headers: { 'content-type': 'application/octet-stream' }, expiresAt: FUTURE,
        } });
      }
      if (key === 'PUT /dev-local/member-upload') {
        uploads.push(body);
        res.writeHead(200);
        return res.end();
      }
      if (key === `POST /api/plugin-contributions/operations/${OPERATION}/commit`)
        return send(res, 200, { subject: subject(), operationId: OPERATION, status: 'validating' });
      if (key === `GET /api/plugin-contributions/operations/${OPERATION}`) {
        statusCalls++;
        return send(res, 200, operation('succeeded', lastRequest));
      }
      send(res, 404, { code: 'NOT_FOUND', message: 'not found' });
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  return {
    hits, uploads, hooks, replies, statuses,
    get origin() { return origin; },
    get statusCalls() { return statusCalls; },
    switchUser(id: string) { user = id; },
  };
}

import { describe, expect, expectTypeOf, it } from 'vitest';

import {
  PluginProtocolError,
  PLUGIN_MEMBER_RELEASE_REVIEW_STATUSES,
  PLUGIN_MEMBER_UPLOAD_FAILURE_CODES,
  PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES,
  PLUGIN_MEMBER_UPLOAD_MAX_UNCOMPRESSED_BYTES,
  PLUGIN_MEMBER_UPLOAD_MAX_ZIP_ENTRIES,
  PLUGIN_MEMBER_UPLOAD_PUBLISH_SOURCE,
  PLUGIN_MEMBER_UPLOAD_STATUSES,
  parseCommitPluginMemberUploadRequest,
  parseListMyPluginMemberReleasesResponse,
  parsePluginMemberUploadStatusResponse,
  parsePreparePluginMemberUploadRequest,
  parsePreparePluginMemberUploadResponse,
  type CommitPluginMemberUploadRequest,
  type PreparePluginMemberUploadRequest,
} from '../memberUpload.js';
import { parseVisibilityAudience, sameVisibilityAudience, type VisibilityAudience } from '../visibilityAudience.js';

const SHA256 = 'a'.repeat(64);
const NOW = '2026-08-09T03:00:00.000Z';
const PLUGIN_ID = `c${'p'.repeat(24)}`;

function succeededStatus() {
  return {
    uploadId: 'upload-1',
    status: 'succeeded',
    pluginId: PLUGIN_ID,
    releaseId: 'release-1',
    ghostId: 'release-helper',
    version: '1.0.0',
    reviewStatus: 'pending',
    failure: null,
  };
}

describe('member upload contract', () => {
  it('preserves the audience conflict on a failed publication', () => {
    const status = parsePluginMemberUploadStatusResponse({
      ...succeededStatus(), status: 'failed', pluginId: null, releaseId: null,
      ghostId: null, version: null, reviewStatus: null,
      failure: { code: 'PUBLISH_VERSION_EXISTS', message: 'change version', audienceChanged: true },
    });
    expect(status.failure).toMatchObject({ code: 'PUBLISH_VERSION_EXISTS', audienceChanged: true });
  });

  it('exports the Forge package limits as the protocol authority', () => {
    expect(PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES).toBe(128 * 1024 * 1024);
    expect(PLUGIN_MEMBER_UPLOAD_MAX_UNCOMPRESSED_BYTES).toBe(256 * 1024 * 1024);
    expect(PLUGIN_MEMBER_UPLOAD_MAX_ZIP_ENTRIES).toBe(2_048);
  });

  it('keeps source, task states, review states and asynchronous failures unique', () => {
    expect(PLUGIN_MEMBER_UPLOAD_PUBLISH_SOURCE).toBe('member_upload');
    expect(PLUGIN_MEMBER_UPLOAD_STATUSES).toEqual([
      'awaiting_upload',
      'validating',
      'publishing',
      'succeeded',
      'failed',
      'expired',
    ]);
    expect(PLUGIN_MEMBER_RELEASE_REVIEW_STATUSES).toEqual(['pending', 'approved', 'rejected', 'cancelled']);
    expect(new Set(PLUGIN_MEMBER_UPLOAD_FAILURE_CODES).size).toBe(
      PLUGIN_MEMBER_UPLOAD_FAILURE_CODES.length,
    );
  });

  it('validates prepare size/hash and rejects identity or package metadata overrides', () => {
    expect(
      parsePreparePluginMemberUploadRequest({
        sizeBytes: PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES,
        sha256: SHA256,
      }),
    ).toEqual({ sizeBytes: PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES, sha256: SHA256 });
    expect(() =>
      parsePreparePluginMemberUploadRequest({
        sizeBytes: PLUGIN_MEMBER_UPLOAD_MAX_ARCHIVE_BYTES + 1,
        sha256: SHA256,
      }),
    ).toThrow(/sizeBytes/);
    expect(() =>
      parsePreparePluginMemberUploadRequest({
        sizeBytes: 1,
        sha256: SHA256.toUpperCase(),
      }),
    ).toThrow(/sha256/);
    expect(() =>
      parsePreparePluginMemberUploadRequest({
        sizeBytes: 1,
        sha256: SHA256,
        organizationId: 'forged-org',
      }),
    ).toThrow(/organizationId/);
    const visibilityAudience = { type: 'matchAny' as const, departmentIds: ['dept-1'], membershipIds: ['member-1'] };
    expect(parsePreparePluginMemberUploadRequest({ sizeBytes: 1, sha256: SHA256, visibilityAudience }))
      .toEqual({ sizeBytes: 1, sha256: SHA256, visibilityAudience });
    for (const value of [null, [], 'all']) {
      expect(() => parsePreparePluginMemberUploadRequest({ sizeBytes: 1, sha256: SHA256, visibilityAudience: value }))
        .toThrow(/visibilityAudience/);
    }
    expect(parseCommitPluginMemberUploadRequest(undefined)).toEqual({});
    expect(parseCommitPluginMemberUploadRequest({})).toEqual({});
    expect(() => parseCommitPluginMemberUploadRequest({ ghostId: 'forged' })).toThrow(/ghostId/);
  });

  it('validates the private PUT ticket without weakening HTTPS or header safety', () => {
    const response = {
      uploadId: 'upload-1',
      putUrl: 'https://uploads.example.test/private?signature=test',
      headers: { 'content-type': 'application/octet-stream', 'x-oss-forbid-overwrite': 'true' },
      expiresAt: NOW,
      status: 'awaiting_upload',
    };
    expect(parsePreparePluginMemberUploadResponse(response)).toEqual(response);
    expect(() =>
      parsePreparePluginMemberUploadResponse({
        ...response,
        putUrl: 'http://uploads.example.test/private',
      }),
    ).toThrow(/HTTPS/);
    expect(() =>
      parsePreparePluginMemberUploadResponse({
        ...response,
        headers: { 'x-test': 'ok\r\nAuthorization: forged' },
      }),
    ).toThrow(/换行/);
  });

  it('keeps upload task status separate from Release review status', () => {
    expect(parsePluginMemberUploadStatusResponse(succeededStatus())).toEqual(succeededStatus());
    expect(
      parsePluginMemberUploadStatusResponse({
        uploadId: 'upload-2',
        status: 'failed',
        pluginId: null,
        releaseId: null,
        ghostId: null,
        version: null,
        reviewStatus: null,
        failure: { code: 'PLUGIN_PACKAGE_INVALID', message: 'ghost.json 不合法' },
      }).failure,
    ).toEqual({
      code: 'PLUGIN_PACKAGE_INVALID',
      knownCode: 'PLUGIN_PACKAGE_INVALID',
      message: 'ghost.json 不合法',
    });
    expect(() =>
      parsePluginMemberUploadStatusResponse({
        ...succeededStatus(),
        reviewStatus: null,
      }),
    ).toThrow(/审核状态/);
    expect(() =>
      parsePluginMemberUploadStatusResponse({
        ...succeededStatus(),
        status: 'failed',
        failure: null,
        reviewStatus: null,
      }),
    ).toThrow(/failure/);
  });

  it.each([
    'PUBLISH_PREFIX_UNREGISTERED',
    'PUBLISH_GHOST_ID_PREFIX_MISMATCH',
    'PUBLISH_GHOST_ID_INVALID',
    'PLUGIN_GHOST_ID_RESERVED',
    'PLUGIN_NAMESPACE_CONFIG_REQUIRED',
    'PLUGIN_NAMESPACE_CLIENT_REQUIRED',
    'PUBLISH_VERSION_EXISTS',
  ] as const)('parses %s failure codes without throwing', (code) => {
    const response = parsePluginMemberUploadStatusResponse({
      uploadId: 'upload-failure-code',
      status: 'failed',
      pluginId: null,
      releaseId: null,
      ghostId: null,
      version: null,
      reviewStatus: null,
      failure: { code, message: 'failure message' },
    });

    expect(response.failure).toEqual({ code, knownCode: code, message: 'failure message' });
  });

  it('preserves an unknown bounded failure code while marking it unknown', () => {
    const response = parsePluginMemberUploadStatusResponse({
      uploadId: 'upload-unknown-failure-code',
      status: 'failed',
      pluginId: null,
      releaseId: null,
      ghostId: null,
      version: null,
      reviewStatus: null,
      failure: { code: 'PUBLISH_NEW_SERVER_RULE', message: 'server explanation' },
    });

    expect(response.failure).toEqual({
      code: 'PUBLISH_NEW_SERVER_RULE',
      knownCode: null,
      message: 'server explanation',
    });
  });

  it.each(['A', 'A'.repeat(64)])(
    'accepts bounded UPPER_SNAKE failure code boundary %s',
    (code) => {
      const response = parsePluginMemberUploadStatusResponse({
        uploadId: 'upload-bounded-failure-code',
        status: 'failed',
        pluginId: null,
        releaseId: null,
        ghostId: null,
        version: null,
        reviewStatus: null,
        failure: { code, message: 'server explanation' },
      });

      expect(response.failure).toEqual({ code, knownCode: null, message: 'server explanation' });
    },
  );

  it.each([
    ['', 'empty'],
    ['A'.repeat(65), 'overlong'],
    ['publish-new-code', 'illegal characters'],
  ])('rejects %s member upload failure codes (%s)', (code) => {
    expect(() =>
      parsePluginMemberUploadStatusResponse({
        uploadId: 'upload-malformed-failure-code',
        status: 'failed',
        pluginId: null,
        releaseId: null,
        ghostId: null,
        version: null,
        reviewStatus: null,
        failure: { code, message: 'server explanation' },
      }),
    ).toThrow(PluginProtocolError);
  });

  it('rejects invalid ghost IDs in status and my-publishes responses', () => {
    expect(() =>
      parsePluginMemberUploadStatusResponse({
        ...succeededStatus(),
        ghostId: 'Bad Ghost Id',
      }),
    ).toThrow('response.ghostId 不合法');

    expect(() =>
      parseListMyPluginMemberReleasesResponse({
        releases: [
          {
            ...succeededStatus(),
            ghostId: 'con',
            createdAt: NOW,
            updatedAt: NOW,
          },
        ],
        nextCursor: null,
      }),
    ).toThrow('response.releases[0].ghostId 不合法');
  });

  it('rejects invalid Plugin resource IDs in status and my-publishes responses', () => {
    expect(() =>
      parsePluginMemberUploadStatusResponse({
        ...succeededStatus(),
        pluginId: 'plugin-1',
      }),
    ).toThrow('response.pluginId 不合法');

    expect(() =>
      parseListMyPluginMemberReleasesResponse({
        releases: [
          {
            ...succeededStatus(),
            pluginId: 'plugin-1',
            createdAt: NOW,
            updatedAt: NOW,
          },
        ],
        nextCursor: null,
      }),
    ).toThrow('response.releases[0].pluginId 不合法');
  });

  it('preserves top-level paths and reports nested my-publishes paths', () => {
    expect(() =>
      parsePluginMemberUploadStatusResponse({
        ...succeededStatus(),
        status: 'unknown',
      }),
    ).toThrow('response.status 不在成员上传状态集合中');

    expect(() =>
      parseListMyPluginMemberReleasesResponse({
        releases: [
          { ...succeededStatus(), createdAt: NOW, updatedAt: NOW },
          { ...succeededStatus(), status: 'unknown', createdAt: NOW, updatedAt: NOW },
        ],
        nextCursor: null,
      }),
    ).toThrow('response.releases[1].status 不在成员上传状态集合中');
  });

  it('round-trips my-publishes timestamps and opaque cursor', () => {
    const cursor = Buffer.from(JSON.stringify({ createdAt: NOW, uploadId: 'upload-1' })).toString(
      'base64url',
    );
    const response = {
      releases: [{ ...succeededStatus(), createdAt: NOW, updatedAt: NOW }],
      nextCursor: cursor,
    };
    expect(parseListMyPluginMemberReleasesResponse(response)).toEqual(response);
    expect(() =>
      parseListMyPluginMemberReleasesResponse({
        ...response,
        releases: [{ ...response.releases[0], updatedAt: 'tomorrow' }],
      }),
    ).toThrow(/updatedAt/);
  });

  it('round-trips only valid publish audience revisions', () => {
    for (const expectedAudienceRevision of ['new', 'a'.repeat(64)]) {
      const input = { sizeBytes: 1, sha256: SHA256, expectedAudienceRevision };
      expect(parsePreparePluginMemberUploadRequest(input)).toEqual(input);
    }
    for (const expectedAudienceRevision of [null, true, '', 'a'.repeat(63), 'A'.repeat(64)]) {
      expect(() => parsePreparePluginMemberUploadRequest({ sizeBytes: 1, sha256: SHA256, expectedAudienceRevision }))
        .toThrow(/expectedAudienceRevision/);
    }
  });

  it('exports request types that cannot carry actor identity', () => {
    expectTypeOf<PreparePluginMemberUploadRequest>().toEqualTypeOf<{
      sizeBytes: number;
      sha256: string;
      visibilityAudience?: VisibilityAudience;
      expectedAudienceRevision?: string;
    }>();
    expectTypeOf<CommitPluginMemberUploadRequest>().toEqualTypeOf<Record<string, never>>();
  });
});

describe('visibility audience rules', () => {
  it('normalizes like plugin-server and rejects what it rejects', () => {
    expect(parseVisibilityAudience({ type: 'all', membershipIds: ['ignored'] })).toEqual({ type: 'all' });
    expect(parseVisibilityAudience({
      type: 'matchAny',
      membershipIds: ['m2', 'm1', 'm2'],
      departmentIds: [],
      emails: ['B@Example.com', 'b@example.com'],
      roles: ['member'],
    })).toEqual({ type: 'matchAny', membershipIds: ['m1', 'm2'], emails: ['b@example.com'], roles: ['member'] });
    for (const [value, message] of [
      [{ type: 'matchAny' }, /至少包含一个匹配项/],
      [{ type: 'matchAny', departmentIds: [] }, /至少包含一个匹配项/],
      [{ type: 'everyone' }, /type/],
      [{ type: 'matchAny', departmentUnitIds: ['u1'] }, /departmentUnitIds/],
      [{ type: 'matchAny', roles: ['model_admin'] }, /roles\[0\]/],
      [{ type: 'matchAny', membershipIds: ['x'.repeat(129)] }, /membershipIds\[0\]/],
      [{ type: 'matchAny', emails: Array.from({ length: 501 }, (_, i) => `u${i}@e.com`) }, /500/],
    ] as const) {
      expect(() => parseVisibilityAudience(value)).toThrow(message);
    }
  });

  it('keeps existing legacy roles and refuses new ones when existing roles are given', () => {
    expect(parseVisibilityAudience({ type: 'matchAny', roles: ['model_admin'], emails: ['a@e.com'] },
      'visibilityAudience', { existingRoles: ['model_admin'] }))
      .toEqual({ type: 'matchAny', emails: ['a@e.com'], roles: ['model_admin'] });
    expect(() => parseVisibilityAudience({ type: 'matchAny', roles: ['admin'] }, 'visibilityAudience', { existingRoles: ['model_admin'] }))
      .toThrow(/不能新增/);
    expect(() => parseVisibilityAudience({ type: 'matchAny', roles: ['model_admin'] })).toThrow(/roles\[0\]/);
  });

  it('treats audiences as equal only after normalization', () => {
    expect(sameVisibilityAudience(
      { type: 'matchAny', emails: ['A@e.com'], departmentIds: ['d2', 'd1'] },
      { type: 'matchAny', departmentIds: ['d1', 'd2'], emails: ['a@e.com'] },
    )).toBe(true);
    expect(sameVisibilityAudience({ type: 'all' }, { type: 'matchAny', departmentIds: ['d1'] })).toBe(false);
    expect(sameVisibilityAudience({ type: 'matchAny' }, { type: 'matchAny' })).toBe(false);
  });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-publish-service-test-'));
afterAll(() => fs.rmSync(TEST_ROOT, { recursive: true, force: true }));
const authState = vi.hoisted(() => ({
  ownerId: 'user-1' as string | null,
  membershipKind: 'personal' as 'personal' | 'org',
  orgSlug: null as string | null,
  generation: 1,
  boundaryPending: false,
}));
const serverPolicy = vi.hoisted(() => ({
  canWrite: true,
  ownerType: 'personal' as 'personal' | 'organization' | null,
  allowedVisibilities: ['PUBLIC', 'PRIVATE'] as Array<'PUBLIC' | 'DEPARTMENT_SCOPED' | 'PRIVATE'>,
  readOnlyReason: null as 'signed-out' | null,
}));

vi.mock('electron', () => ({
  app: {
    getPath: () => TEST_ROOT,
  },
  net: {
    fetch: vi.fn(),
  },
  safeStorage: {
    isEncryptionAvailable: () => true,
    decryptString: () => 'test-api-key',
  },
}));

vi.mock('../../logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

vi.mock('../../clientEndpointsService', () => ({
  getClientEndpoint: vi.fn(() => 'https://skillhub.test.invalid'),
}));

vi.mock('../../serverApiClient.desktop', () => ({
  serverApiFetch: vi.fn(),
}));

vi.mock('../folderHash', () => ({
  computeFolderHash: vi.fn(),
}));

vi.mock('../snapshot', () => ({
  writeSnapshot: vi.fn(),
}));

vi.mock('../zipPacker', () => ({
  pack: vi.fn(),
}));

vi.mock('../registry', () => ({
  registryService: {
    addInstall: vi.fn(),
    updateInstall: vi.fn(),
    getInstall: vi.fn(),
    removeInstall: vi.fn(),
  },
}));

vi.mock('../../authManager', () => ({
  getCurrentUserId: vi.fn(),
  getCurrentDataOwnerId: vi.fn(() => authState.ownerId),
  getAuthState: vi.fn(() => ({
    user: authState.ownerId
      ? {
          membershipKind: authState.membershipKind,
          orgSlug: authState.orgSlug,
          orgName: null,
        }
      : null,
  })),
}));

vi.mock('../../appSessionState', () => ({
  activeOwnerScopeKey: () => `signed-in:${authState.ownerId}:${authState.generation}`,
  isAppSessionBoundaryPending: () => authState.boundaryPending,
}));

vi.mock('../../appCapabilities.js', () => ({
  getAppCapabilities: () => ({ canUseSkillHubCloud: true }),
  requireAppCapability: vi.fn(),
}));

vi.mock('../identityPolicy', () => ({
  currentSkillhubIdentityPolicy: vi.fn(async () => ({ ...serverPolicy })),
}));

function writeApiKeyFile() {
  const safeStorageDir = `${TEST_ROOT}/safe-storage`;
  fs.mkdirSync(safeStorageDir, { recursive: true });
  fs.writeFileSync(
    `${safeStorageDir}/api_key.enc`,
    Buffer.from('encrypted-api-key').toString('base64'),
  );
}

function createTestPublishService(
  Service: typeof import('../publishService.desktop').SkillPublishService,
  options?: ConstructorParameters<typeof Service>[0],
) {
  const service = new Service(options);
  onTestFinished(() => service.stopScanPoll());
  return service;
}

describe('SkillPublishService', () => {
  beforeEach(() => {
    authState.ownerId = 'user-1';
    authState.membershipKind = 'personal';
    authState.orgSlug = null;
    authState.generation = 1;
    authState.boundaryPending = false;
    serverPolicy.canWrite = true;
    serverPolicy.ownerType = 'personal';
    serverPolicy.allowedVisibilities = ['PUBLIC', 'PRIVATE'];
    serverPolicy.readOnlyReason = null;
    vi.resetModules();
    vi.clearAllMocks();
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
    fs.mkdirSync(TEST_ROOT, { recursive: true });
  });

  it('rejects signed-out publishing before packing', async () => {
    authState.ownerId = null;
    serverPolicy.canWrite = false;
    serverPolicy.ownerType = null;
    serverPolicy.allowedVisibilities = [];
    serverPolicy.readOnlyReason = 'signed-out';
    const { SkillPublishService } = await import('../publishService.desktop');
    const service = createTestPublishService(SkillPublishService);

    await expect(service.publish({
      absolutePath: '/tmp/skill',
      name: 'read-only',
      isFirstPublish: true,
      visibility: 'PUBLIC',
    })).resolves.toEqual({ success: false, errorCode: 'AUTH_REQUIRED' });
  });

  it('rejects private organization publishing before packing or network access', async () => {
    authState.membershipKind = 'org';
    authState.orgSlug = 'acme';
    serverPolicy.ownerType = 'organization';
    serverPolicy.allowedVisibilities = ['PUBLIC', 'DEPARTMENT_SCOPED'];
    const { SkillPublishService } = await import('../publishService.desktop');
    const service = createTestPublishService(SkillPublishService);
    const onProgress = vi.fn();

    await expect(service.publish({
      absolutePath: '/tmp/skill',
      name: 'org-private',
      isFirstPublish: true,
      visibility: 'PRIVATE',
    }, onProgress)).resolves.toEqual({ success: false, errorCode: 'INVALID_VISIBILITY' });
    expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({
      phase: 'failed', errorCode: 'INVALID_VISIBILITY', message: '',
    }));
  });

  it('allows version publishes without category metadata and omits category fields from commit', async () => {
    writeApiKeyFile();
    const skillPath = path.join(TEST_ROOT, 'skill');
    fs.mkdirSync(skillPath, { recursive: true });
    fs.writeFileSync(
      `${skillPath}/SKILL.md`,
      [
        '---',
        'name: lark-task',
        'version: 1.0.0',
        'description: Frontmatter description',
        '---',
        '',
        '# Lark task',
        '',
      ].join('\n'),
    );

    const { serverApiFetch } = await import('../../serverApiClient.desktop');
    const { computeFolderHash } = await import('../folderHash');
    const { writeSnapshot } = await import('../snapshot');
    const { pack } = await import('../zipPacker');
    const { registryService } = await import('../registry');
    const { getCurrentUserId } = await import('../../authManager');
    const { net } = await import('electron');
    const { SkillPublishService } = await import('../publishService.desktop');

    vi.mocked(computeFolderHash).mockResolvedValue('folder-hash');
    vi.mocked(writeSnapshot).mockResolvedValue(undefined);
    vi.mocked(pack).mockResolvedValue({
      buffer: Buffer.from('zip'),
      size: 3,
      sha256: 'zip-sha',
      manifest: { files: [] },
    });
    vi.mocked(getCurrentUserId).mockReturnValue('user-1');
    vi.mocked(registryService.getInstall).mockResolvedValue(null);
    vi.mocked(net.fetch).mockResolvedValue({ ok: true, status: 200 } as Response);
    vi.mocked(serverApiFetch).mockImplementation(
      async (apiPath: string, opts?: { body?: unknown }) => {
        if (apiPath === '/api/skills-hub/skills/publish/init') {
          return {
            nextVersion: '1.1.0',
            ossKey: 'skills/lark-task/v1.1.0.zip',
            uploadUrl: 'https://oss.example.com/skills/lark-task.zip',
          };
        }
        if (apiPath === '/api/skills-hub/skills/publish/commit') {
          return {
            slug: 'lark-task',
            version: (opts?.body as { version: string }).version,
            status: 'scanning',
          };
        }
        throw new Error(`unexpected api path ${apiPath}`);
      },
    );

    const service = createTestPublishService(SkillPublishService);
    const scanPollSpy = vi.spyOn(service, 'startScanPoll').mockImplementation(() => {});
    const result = await service.publish(
      {
        absolutePath: skillPath,
        name: 'lark-task',
        isFirstPublish: false,
        version: '1.1.0',
        changelog: 'Update flow.',
      },
      () => {},
    );

    expect(result.success).toBe(true);
    const commitCall = vi
      .mocked(serverApiFetch)
      .mock.calls.find(([path]) => path === '/api/skills-hub/skills/publish/commit');
    expect(commitCall?.[1]?.body).toMatchObject({
      ossKey: 'skills/lark-task/v1.1.0.zip',
      slug: 'lark-task',
      version: '1.1.0',
      changelog: 'Update flow.',
    });
    expect(commitCall?.[1]?.body).not.toHaveProperty('tags');
    expect(commitCall?.[1]?.body).not.toHaveProperty('visibility');
    expect(scanPollSpy).toHaveBeenCalledWith('lark-task', '1.1.0', 'signed-in:user-1:1');
  });

  it('publishes through Hub without requiring a local LLM API key file', async () => {
    const skillPath = path.join(TEST_ROOT, 'skill');
    fs.mkdirSync(skillPath, { recursive: true });
    fs.writeFileSync(
      `${skillPath}/SKILL.md`,
      [
        '---',
        'name: lark-task',
        'version: 1.0.0',
        'description: Frontmatter description',
        '---',
        '',
        '# Lark task',
        '',
      ].join('\n'),
    );

    const { serverApiFetch } = await import('../../serverApiClient.desktop');
    const { computeFolderHash } = await import('../folderHash');
    const { writeSnapshot } = await import('../snapshot');
    const { pack } = await import('../zipPacker');
    const { registryService } = await import('../registry');
    const { getCurrentUserId } = await import('../../authManager');
    const { net } = await import('electron');
    const { SkillPublishService } = await import('../publishService.desktop');

    vi.mocked(computeFolderHash).mockResolvedValue('folder-hash');
    vi.mocked(writeSnapshot).mockResolvedValue(undefined);
    vi.mocked(pack).mockResolvedValue({
      buffer: Buffer.from('zip'),
      size: 3,
      sha256: 'zip-sha',
      manifest: { files: [] },
    });
    vi.mocked(getCurrentUserId).mockReturnValue('user-1');
    vi.mocked(registryService.getInstall).mockResolvedValue(null);
    vi.mocked(net.fetch).mockResolvedValue({ ok: true, status: 200 } as Response);
    vi.mocked(serverApiFetch).mockImplementation(
      async (apiPath: string, opts?: { body?: unknown }) => {
        if (apiPath === '/api/skills-hub/skills/publish/init') {
          return {
            nextVersion: '1.1.0',
            ossKey: 'skills/lark-task/v1.1.0.zip',
            uploadUrl: 'https://oss.example.com/skills/lark-task.zip',
          };
        }
        if (apiPath === '/api/skills-hub/skills/publish/commit') {
          return {
            slug: 'lark-task',
            version: (opts?.body as { version: string }).version,
            status: 'scanning',
          };
        }
        throw new Error(`unexpected api path ${apiPath}`);
      },
    );

    const service = createTestPublishService(SkillPublishService);
    const result = await service.publish(
      {
        absolutePath: skillPath,
        name: 'lark-task',
        isFirstPublish: false,
        version: '1.1.0',
      },
      () => {},
    );

    expect(result.success).toBe(true);
    expect(serverApiFetch).toHaveBeenCalledWith('/api/skills-hub/skills/publish/init', {
      method: 'POST',
      body: { slug: 'lark-task', version: '1.1.0' },
      baseUrl: expect.any(Function),
      logLabel: '/api/skills-hub',
    });
    const initCall = vi
      .mocked(serverApiFetch)
      .mock.calls.find(([path]) => path === '/api/skills-hub/skills/publish/init');
    const initBaseUrl = initCall?.[1]?.baseUrl;
    expect(typeof initBaseUrl === 'function' ? initBaseUrl() : initBaseUrl).toBe(
      'https://skillhub.test.invalid',
    );
  });

  it('sends the hand-filled description to Hub commit as summary', async () => {
    writeApiKeyFile();
    fs.mkdirSync(path.join(TEST_ROOT, 'skill'), { recursive: true });
    fs.writeFileSync(
      path.join(TEST_ROOT, 'skill', 'SKILL.md'),
      [
        '---',
        'name: lark-task',
        'description: Frontmatter description',
        '---',
        '',
        '# Lark task',
        '',
      ].join('\n'),
    );

    const { serverApiFetch } = await import('../../serverApiClient.desktop');
    const { computeFolderHash } = await import('../folderHash');
    const { writeSnapshot } = await import('../snapshot');
    const { pack } = await import('../zipPacker');
    const { registryService } = await import('../registry');
    const { getCurrentUserId } = await import('../../authManager');
    const { net } = await import('electron');
    const { SkillPublishService } = await import('../publishService.desktop');

    vi.mocked(computeFolderHash).mockResolvedValue('folder-hash');
    vi.mocked(writeSnapshot).mockResolvedValue(undefined);
    vi.mocked(pack).mockResolvedValue({
      buffer: Buffer.from('zip'),
      size: 3,
      sha256: 'zip-sha',
      manifest: { files: [] },
    });
    vi.mocked(getCurrentUserId).mockReturnValue('user-1');
    vi.mocked(registryService.getInstall).mockResolvedValue(null);
    vi.mocked(net.fetch).mockResolvedValue({ ok: true, status: 200 } as Response);
    vi.mocked(serverApiFetch).mockImplementation(
      async (apiPath: string, opts?: { body?: unknown }) => {
        if (apiPath === '/api/skills-hub/skills/publish/init') {
          return {
            nextVersion: '1.0.0',
            ossKey: 'skills/lark-task/v1.0.0.zip',
            uploadUrl: 'https://oss.example.com/skills/lark-task.zip',
          };
        }
        if (apiPath === '/api/skills-hub/skills/publish/commit') {
          return {
            slug: 'lark-task',
            version: (opts?.body as { version: string }).version,
            status: 'scanning',
          };
        }
        throw new Error(`unexpected api path ${apiPath}`);
      },
    );

    const service = createTestPublishService(SkillPublishService);
    const result = await service.publish(
      {
        absolutePath: path.join(TEST_ROOT, 'skill'),
        name: 'lark-task',
        isFirstPublish: true,
        version: '1.0.0',
        displayName: 'Lark Task',
        summary: 'Publish summary',
        visibility: 'PUBLIC',
        tags: ['productivity'],
      },
      () => {},
    );

    expect(result.success).toBe(true);
    expect(serverApiFetch).toHaveBeenCalledWith('/api/skills-hub/skills/publish/commit', {
      method: 'POST',
      baseUrl: expect.any(Function),
      logLabel: '/api/skills-hub',
      body: expect.objectContaining({
        displayName: 'Lark Task',
        summary: 'Publish summary',
        tags: ['productivity'],
      }),
    });
    const commitCall = vi
      .mocked(serverApiFetch)
      .mock.calls.find(([path]) => path === '/api/skills-hub/skills/publish/commit');
    expect(commitCall?.[1]?.body).not.toHaveProperty('description');
  });

  it('allows a first publish without Platform tags', async () => {
    writeApiKeyFile();
    fs.mkdirSync(path.join(TEST_ROOT, 'skill'), { recursive: true });
    fs.writeFileSync(
      path.join(TEST_ROOT, 'skill', 'SKILL.md'),
      [
        '---',
        'name: lark-task',
        'description: Frontmatter description',
        '---',
        '',
        '# Lark task',
        '',
      ].join('\n'),
    );

    const { serverApiFetch } = await import('../../serverApiClient.desktop');
    const { computeFolderHash } = await import('../folderHash');
    const { writeSnapshot } = await import('../snapshot');
    const { pack } = await import('../zipPacker');
    const { registryService } = await import('../registry');
    const { getCurrentUserId } = await import('../../authManager');
    const { net } = await import('electron');
    const { SkillPublishService } = await import('../publishService.desktop');

    vi.mocked(computeFolderHash).mockResolvedValue('folder-hash');
    vi.mocked(writeSnapshot).mockResolvedValue(undefined);
    vi.mocked(pack).mockResolvedValue({
      buffer: Buffer.from('zip'),
      size: 3,
      sha256: 'zip-sha',
      manifest: { files: [] },
    });
    vi.mocked(getCurrentUserId).mockReturnValue('user-1');
    vi.mocked(registryService.getInstall).mockResolvedValue(null);
    vi.mocked(net.fetch).mockResolvedValue({ ok: true, status: 200 } as Response);
    vi.mocked(serverApiFetch).mockImplementation(
      async (apiPath: string, opts?: { body?: unknown }) => {
        if (apiPath === '/api/skills-hub/skills/publish/init') {
          return {
            nextVersion: '1.0.0',
            ossKey: 'skills/lark-task/v1.0.0.zip',
            uploadUrl: 'https://oss.example.com/skills/lark-task.zip',
          };
        }
        if (apiPath === '/api/skills-hub/skills/publish/commit') {
          return {
            slug: 'lark-task',
            version: (opts?.body as { version: string }).version,
            status: 'scanning',
          };
        }
        throw new Error(`unexpected api path ${apiPath}`);
      },
    );

    const service = createTestPublishService(SkillPublishService);
    const result = await service.publish(
      {
        absolutePath: path.join(TEST_ROOT, 'skill'),
        name: 'lark-task',
        isFirstPublish: true,
        version: '1.0.0',
        displayName: 'Lark Task',
        summary: 'Publish summary',
        visibility: 'PUBLIC',
        tags: [],
      },
      () => {},
    );

    expect(result.success).toBe(true);
    expect(serverApiFetch).toHaveBeenCalledWith('/api/skills-hub/skills/publish/commit', {
      method: 'POST',
      baseUrl: expect.any(Function),
      logLabel: '/api/skills-hub',
      body: expect.objectContaining({
        tags: [],
      }),
    });
  });

  it('keeps an explicit empty visibleSlugs list in first-publish commit', async () => {
    writeApiKeyFile();
    fs.mkdirSync(path.join(TEST_ROOT, 'skill'), { recursive: true });
    fs.writeFileSync(
      path.join(TEST_ROOT, 'skill', 'SKILL.md'),
      [
        '---',
        'name: lark-task',
        'description: Frontmatter description',
        '---',
        '',
        '# Lark task',
        '',
      ].join('\n'),
    );

    const { serverApiFetch } = await import('../../serverApiClient.desktop');
    const { computeFolderHash } = await import('../folderHash');
    const { writeSnapshot } = await import('../snapshot');
    const { pack } = await import('../zipPacker');
    const { registryService } = await import('../registry');
    const { getCurrentUserId } = await import('../../authManager');
    const { net } = await import('electron');
    const { SkillPublishService } = await import('../publishService.desktop');

    vi.mocked(computeFolderHash).mockResolvedValue('folder-hash');
    vi.mocked(writeSnapshot).mockResolvedValue(undefined);
    vi.mocked(pack).mockResolvedValue({
      buffer: Buffer.from('zip'),
      size: 3,
      sha256: 'zip-sha',
      manifest: { files: [] },
    });
    vi.mocked(getCurrentUserId).mockReturnValue('user-1');
    vi.mocked(registryService.getInstall).mockResolvedValue(null);
    vi.mocked(net.fetch).mockResolvedValue({ ok: true, status: 200 } as Response);
    vi.mocked(serverApiFetch).mockImplementation(
      async (apiPath: string, opts?: { body?: unknown }) => {
        if (apiPath === '/api/skills-hub/skills/publish/init') {
          return {
            nextVersion: '1.0.0',
            ossKey: 'skills/lark-task/v1.0.0.zip',
            uploadUrl: 'https://oss.example.com/skills/lark-task.zip',
          };
        }
        if (apiPath === '/api/skills-hub/skills/publish/commit') {
          return {
            slug: 'lark-task',
            version: (opts?.body as { version: string }).version,
            status: 'scanning',
          };
        }
        throw new Error(`unexpected api path ${apiPath}`);
      },
    );

    const service = createTestPublishService(SkillPublishService);
    const result = await service.publish(
      {
        absolutePath: path.join(TEST_ROOT, 'skill'),
        name: 'lark-task',
        isFirstPublish: true,
        version: '1.0.0',
        displayName: 'Lark Task',
        summary: 'Publish summary',
        visibility: 'PUBLIC',
        visibleSlugs: [],
        tags: ['productivity'],
      },
      () => {},
    );

    expect(result.success).toBe(true);
    expect(serverApiFetch).toHaveBeenCalledWith('/api/skills-hub/skills/publish/commit', {
      method: 'POST',
      baseUrl: expect.any(Function),
      logLabel: '/api/skills-hub',
      body: expect.objectContaining({
        visibility: 'public',
        visibleSlugs: [],
      }),
    });
  });

  it.each([
    ['all', 'HTTP_404', 'SERVICE_UNAVAILABLE'],
    ['departments', 'NOT_FOUND', 'SERVICE_UNAVAILABLE'],
    ['departments', 'SKILL_NOT_FOUND', 'REQUEST_REJECTED'],
    ['emails', undefined, undefined],
    ['emails', 'HTTP_404', 'AUDIENCE_UNSUPPORTED'],
    ['emails', 'NOT_FOUND', 'AUDIENCE_UNSUPPORTED'],
    ['emails', 'SKILL_NOT_FOUND', 'REQUEST_REJECTED'],
    ['emails', 'SKILL_DELETED', 'SKILL_DELETED'],
  ] as const)('sends one team publication for %s and handles %s', async (kind, failure, expectedCode) => {
    const { ServerApiError } = await import('../../serverApiClient');
    serverPolicy.ownerType = 'organization';
    serverPolicy.allowedVisibilities = ['PUBLIC', 'DEPARTMENT_SCOPED'];
    const audience = kind === 'all' ? { type: 'all' as const }
      : kind === 'departments' ? { type: 'matchAny' as const, departmentIds: ['dept'] }
      : { type: 'matchAny' as const, emails: ['future@example.com'] };
    const endpoint = kind === 'emails' ? '/api/skills-hub/v3/skills/publish/commit' : '/api/skills-hub/v2/skills/publish/commit';
    writeApiKeyFile();
    fs.mkdirSync(path.join(TEST_ROOT, 'skill'), { recursive: true });
    fs.writeFileSync(
      path.join(TEST_ROOT, 'skill', 'SKILL.md'),
      [
        '---',
        'name: lark-task',
        'description: Frontmatter description',
        '---',
        '',
        '# Lark task',
        '',
      ].join('\n'),
    );

    const { serverApiFetch } = await import('../../serverApiClient.desktop');
    const { computeFolderHash } = await import('../folderHash');
    const { writeSnapshot } = await import('../snapshot');
    const { pack } = await import('../zipPacker');
    const { registryService } = await import('../registry');
    const { getCurrentUserId } = await import('../../authManager');
    const { net } = await import('electron');
    const { SkillPublishService } = await import('../publishService.desktop');

    vi.mocked(computeFolderHash).mockResolvedValue('folder-hash');
    vi.mocked(writeSnapshot).mockResolvedValue(undefined);
    vi.mocked(pack).mockResolvedValue({
      buffer: Buffer.from('zip'),
      size: 3,
      sha256: 'zip-sha',
      manifest: { files: [] },
    });
    vi.mocked(getCurrentUserId).mockReturnValue('user-1');
    vi.mocked(registryService.getInstall).mockResolvedValue(null);
    vi.mocked(net.fetch).mockResolvedValue({ ok: true, status: 200 } as Response);
    vi.mocked(serverApiFetch).mockImplementation(
      async (apiPath: string, opts?: { body?: unknown }) => {
        if (apiPath === '/api/skills-hub/skills/publish/init') {
          return {
            nextVersion: '1.0.0',
            ossKey: 'skills/lark-task/v1.0.0.zip',
            uploadUrl: 'https://oss.example.com/skills/lark-task.zip',
          };
        }
        if (apiPath === endpoint) {
          if (failure) throw new ServerApiError(failure, 404, failure === 'NOT_FOUND' ? '资源不存在' : 'Skill not found');
          return {
            slug: 'lark-task',
            version: (opts?.body as { version: string }).version,
            status: 'scanning',
          };
        }
        throw new Error(`unexpected api path ${apiPath}`);
      },
    );

    const service = createTestPublishService(SkillPublishService);
    const result = await service.publish(
      {
        absolutePath: path.join(TEST_ROOT, 'skill'),
        name: 'lark-task',
        isFirstPublish: true,
        version: '1.0.0',
        displayName: 'Lark Task',
        summary: 'Publish summary',
        visibility: 'DEPARTMENT_SCOPED',
        audience,
        tags: ['productivity'],
      },
      () => {},
    );

    expect(result.success).toBe(!failure);
    if (failure) expect(result).toMatchObject({ errorCode: expectedCode });
    if (failure === 'SKILL_NOT_FOUND') expect(result.error).toBe('Skill not found');
    expect(vi.mocked(serverApiFetch).mock.calls.filter(([url]) => url.endsWith('/publish/commit'))).toHaveLength(1);
    expect(serverApiFetch).toHaveBeenCalledWith(endpoint, {
      method: 'POST',
      baseUrl: expect.any(Function),
      logLabel: '/api/skills-hub',
      body: expect.objectContaining({
        visibility: 'shared',
        ...(kind === 'emails' ? { visibilityAudience: audience }
          : { audienceMode: kind, visibilityDepartmentIds: kind === 'departments' ? ['dept'] : [] }),
      }),
    });
  });

  it('calls writeSnapshot and syncPublishedRegistry immediately after commit succeeds', async () => {
    writeApiKeyFile();
    const skillPath = path.join(TEST_ROOT, 'skill');
    fs.mkdirSync(skillPath, { recursive: true });
    fs.writeFileSync(
      `${skillPath}/SKILL.md`,
      [
        '---',
        'name: lark-task',
        'version: 0.9.0',
        'description: Frontmatter description',
        '---',
        '',
        '# Lark task',
        '',
      ].join('\n'),
    );

    const { serverApiFetch } = await import('../../serverApiClient.desktop');
    const { computeFolderHash } = await import('../folderHash');
    const { writeSnapshot } = await import('../snapshot');
    const { pack } = await import('../zipPacker');
    const { registryService } = await import('../registry');
    const { getCurrentUserId } = await import('../../authManager');
    const { net } = await import('electron');
    const { SkillPublishService } = await import('../publishService.desktop');

    vi.mocked(computeFolderHash).mockResolvedValue('folder-hash');
    vi.mocked(writeSnapshot).mockResolvedValue(undefined);
    vi.mocked(pack).mockResolvedValue({
      buffer: Buffer.from('zip'),
      size: 3,
      sha256: 'zip-sha',
      manifest: { files: [] },
    });
    vi.mocked(getCurrentUserId).mockReturnValue('user-1');
    vi.mocked(registryService.getInstall).mockResolvedValue(null);
    vi.mocked(net.fetch).mockResolvedValue({ ok: true, status: 200 } as Response);
    vi.mocked(serverApiFetch).mockImplementation(
      async (apiPath: string, opts?: { body?: unknown }) => {
        if (apiPath === '/api/skills-hub/skills/publish/init') {
          return {
            nextVersion: '1.0.0',
            ossKey: 'skills/lark-task/v1.0.0.zip',
            uploadUrl: 'https://oss.example.com/skills/lark-task.zip',
          };
        }
        if (apiPath === '/api/skills-hub/skills/publish/commit') {
          return {
            slug: 'lark-task',
            version: (opts?.body as { version: string }).version,
            status: 'scanning',
          };
        }
        throw new Error(`unexpected api path ${apiPath}`);
      },
    );

    const service = createTestPublishService(SkillPublishService);
    const result = await service.publish(
      {
        absolutePath: skillPath,
        name: 'lark-task',
        isFirstPublish: true,
        version: '1.0.0',
        displayName: 'Lark Task',
        summary: 'Publish summary',
        visibility: 'PUBLIC',
        tags: ['productivity'],
      },
      () => {},
    );

    expect(result.success).toBe(true);
    expect(writeSnapshot).toHaveBeenCalledWith(skillPath, 'lark-task', authState.ownerId);
    expect(registryService.addInstall).toHaveBeenCalledWith(
      'lark-task',
      skillPath,
      expect.objectContaining({
        version: '1.0.0',
        authorId: 'user-1',
        folderHash: 'folder-hash',
        origin: 'published',
      }),
    );
  });

  it('finishes local reconciliation when cancellation happens after commit is accepted', async () => {
    writeApiKeyFile();
    const skillPath = path.join(TEST_ROOT, 'skill');
    fs.mkdirSync(skillPath, { recursive: true });
    fs.writeFileSync(
      `${skillPath}/SKILL.md`,
      [
        '---',
        'name: lark-task',
        'version: 0.9.0',
        'description: Frontmatter description',
        '---',
        '',
        '# Lark task',
        '',
      ].join('\n'),
    );

    const { serverApiFetch } = await import('../../serverApiClient.desktop');
    const { computeFolderHash } = await import('../folderHash');
    const { writeSnapshot } = await import('../snapshot');
    const { pack } = await import('../zipPacker');
    const { registryService } = await import('../registry');
    const { getCurrentUserId } = await import('../../authManager');
    const { net } = await import('electron');
    const { SkillPublishService } = await import('../publishService.desktop');

    vi.mocked(computeFolderHash).mockResolvedValue('folder-hash');
    vi.mocked(writeSnapshot).mockResolvedValue(undefined);
    vi.mocked(pack).mockResolvedValue({
      buffer: Buffer.from('zip'),
      size: 3,
      sha256: 'zip-sha',
      manifest: { files: [] },
    });
    vi.mocked(getCurrentUserId).mockReturnValue('user-1');
    vi.mocked(registryService.getInstall).mockResolvedValue(null);
    vi.mocked(net.fetch).mockResolvedValue({ ok: true, status: 200 } as Response);

    let notifyCommitStarted!: () => void;
    let releaseCommit!: () => void;
    const commitStarted = new Promise<void>((resolve) => {
      notifyCommitStarted = resolve;
    });
    const commitGate = new Promise<void>((resolve) => {
      releaseCommit = resolve;
    });
    vi.mocked(serverApiFetch).mockImplementation(async (apiPath: string) => {
      if (apiPath === '/api/skills-hub/skills/publish/init') {
        return {
          nextVersion: '1.0.0',
          ossKey: 'skills/lark-task/v1.0.0.zip',
          uploadUrl: 'https://oss.example.com/skills/lark-task.zip',
        };
      }
      if (apiPath === '/api/skills-hub/skills/publish/commit') {
        notifyCommitStarted();
        await commitGate;
        return { slug: 'lark-task', version: '1.0.0', status: 'scanning' };
      }
      throw new Error(`unexpected api path ${apiPath}`);
    });

    const events: Array<{ phase: string; errorCode?: string }> = [];
    const service = createTestPublishService(SkillPublishService);
    const publishing = service.publish(
      {
        absolutePath: skillPath,
        name: 'lark-task',
        isFirstPublish: true,
        version: '1.0.0',
        displayName: 'Lark Task',
        summary: 'Publish summary',
        visibility: 'PUBLIC',
        tags: ['productivity'],
      },
      (event) => events.push(event),
    );

    await commitStarted;
    service.cancel();
    releaseCommit();

    await expect(publishing).resolves.toEqual({
      success: true,
      result: { name: 'lark-task', version: '1.0.0' },
    });
    expect(writeSnapshot).toHaveBeenCalledWith(skillPath, 'lark-task', authState.ownerId);
    expect(events.at(-1)).toMatchObject({ phase: 'done' });
    expect(events).not.toContainEqual(expect.objectContaining({ phase: 'failed' }));
  });

  it.each([
    ['NAME_TAKEN', 409, '名字已被占用', 'NAME_TAKEN'],
    ['SKILL_DELETED', 409, '同名 Skill 已删除，但名称仍被占用', 'SKILL_DELETED'],
    ['FORBIDDEN', 403, '已删除的 Skill 不能继续发布', 'SKILL_DELETED'],
    ['FORBIDDEN', 403, '当前账号无权发布', 'PERMISSION_DENIED', ''],
    ['HTTP_403', 403, 'private diagnostic', 'PERMISSION_DENIED', ''],
    ['HTTP_400', 400, 'private diagnostic', 'REQUEST_REJECTED', ''],
    ['NOT_AUTHOR', 403, 'private diagnostic', 'NOT_AUTHOR', ''],
    ['UNAUTHORIZED', 401, 'private diagnostic', 'AUTH_REQUIRED', ''],
    ['STORAGE_UNAVAILABLE', 503, 'private diagnostic', 'SERVICE_UNAVAILABLE', ''],
    ['RATE_LIMITED', 429, 'private diagnostic', 'RATE_LIMITED', ''],
    ['MANIFEST_INVALID', 400, '缺少 description', 'MANIFEST_INVALID'],
    ['INVALID_PARAMS', 400, '包含不存在的平台标签', 'INVALID_PARAMS'],
    ['SKILL_FILE_TOO_LARGE', 413, 'SKILL.md 超过 2 MiB', 'SKILL_FILE_TOO_LARGE'],
    ['SKILL_HUB_READ_ONLY', 403, '当前组织仅支持读取', 'SKILL_HUB_READ_ONLY', ''],
    ['INVALID_VISIBILITY', 400, '当前组织暂不支持组织或私有可见性，请选择公开发布', 'INVALID_VISIBILITY'],
    ['FUTURE_BUSINESS_ERROR', 422, '需要修改某个字段', 'REQUEST_REJECTED'],
  ].flatMap(([wireCode, statusCode, message, expectedCode, expectedMessage]) => ['init', 'commit'].map((stage) => ({
    wireCode: String(wireCode), statusCode: Number(statusCode), message: String(message), expectedCode: String(expectedCode), stage,
    expectedMessage: expectedMessage === undefined ? String(message) : String(expectedMessage),
  }))))('preserves $wireCode and only its public reason during $stage', async ({ wireCode, statusCode, message, expectedCode, expectedMessage, stage }) => {
    writeApiKeyFile();
    fs.mkdirSync(path.join(TEST_ROOT, 'skill'), { recursive: true });
    fs.writeFileSync(
      path.join(TEST_ROOT, 'skill', 'SKILL.md'),
      [
        '---',
        'name: lark-task',
        'description: Frontmatter description',
        '---',
        '',
        '# Lark task',
        '',
      ].join('\n'),
    );

    const { ServerApiError } = await import('../../serverApiClient');
    const { serverApiFetch } = await import('../../serverApiClient.desktop');
    const { computeFolderHash } = await import('../folderHash');
    const { pack } = await import('../zipPacker');
    const { net } = await import('electron');
    const { SkillPublishService } = await import('../publishService.desktop');

    vi.mocked(computeFolderHash).mockResolvedValue('folder-hash-2');
    vi.mocked(pack).mockResolvedValue({
      buffer: Buffer.from('zip'),
      size: 3,
      sha256: 'zip-sha',
      manifest: { files: [] },
    });
    vi.mocked(net.fetch).mockResolvedValue({ ok: true, status: 200 } as Response);
    vi.mocked(serverApiFetch).mockImplementation(async (apiPath: string) => {
      if (apiPath === `/api/skills-hub/skills/publish/${stage}`) {
        throw new ServerApiError(wireCode, statusCode, message);
      }
      if (apiPath === '/api/skills-hub/skills/publish/init') {
        return {
          nextVersion: '1.0.0',
          ossKey: 'skills/lark-task/v1.0.0.zip',
          uploadUrl: 'https://oss.example.com/skills/lark-task.zip',
        };
      }

      throw new Error(`unexpected api path ${apiPath}`);
    });

    const events: Array<{ phase: string; errorCode?: string }> = [];
    const service = createTestPublishService(SkillPublishService);
    const result = await service.publish(
      {
        absolutePath: path.join(TEST_ROOT, 'skill'),
        name: 'lark-task',
        isFirstPublish: true,
        version: '1.0.0',
        displayName: 'Lark Task',
        summary: 'Publish summary',
        visibility: 'PUBLIC',
        tags: ['productivity'],
      },
      (event) => events.push(event),
    );

    expect(result).toEqual({ success: false, errorCode: expectedCode, error: expectedMessage });
    expect(events.at(-1)).toMatchObject({ phase: 'failed', errorCode: expectedCode, message: expectedMessage });
  });

  it('emits a failed progress event when packing throws unexpectedly', async () => {
    fs.mkdirSync(path.join(TEST_ROOT, 'skill'), { recursive: true });
    const originalSkillMd = [
      '---',
      'name: lark-task',
      'version: 0.9.0',
      'description: Frontmatter description',
      '---',
      '',
      '# Lark task',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(TEST_ROOT, 'skill', 'SKILL.md'), originalSkillMd);

    const { computeFolderHash } = await import('../folderHash');
    const { pack } = await import('../zipPacker');
    const { SkillPublishService } = await import('../publishService.desktop');

    vi.mocked(computeFolderHash).mockResolvedValue('folder-hash');
    vi.mocked(pack).mockRejectedValue(new Error('zip failed'));

    const events: Array<{ phase: string; errorCode?: string; message?: string }> = [];
    const service = createTestPublishService(SkillPublishService);
    const result = await service.publish(
      {
        absolutePath: path.join(TEST_ROOT, 'skill'),
        name: 'lark-task',
        isFirstPublish: false,
        version: '1.0.0',
        changelog: 'Update flow.',
      },
      (event) => events.push(event),
    );

    expect(result).toEqual({ success: false, errorCode: 'PACK_FAILED', error: 'zip failed' });
    expect(events).toEqual([
      { phase: 'packing' },
      { phase: 'failed', name: 'lark-task', errorCode: 'PACK_FAILED', message: 'zip failed' },
    ]);
    expect(fs.readFileSync(path.join(TEST_ROOT, 'skill', 'SKILL.md'), 'utf8')).toBe(
      originalSkillMd,
    );
  });

  it('maps pack timeout failures to PACK_FAILED without relying on IPC rejection', async () => {
    fs.mkdirSync(path.join(TEST_ROOT, 'skill'), { recursive: true });
    fs.writeFileSync(
      path.join(TEST_ROOT, 'skill', 'SKILL.md'),
      [
        '---',
        'name: lark-task',
        'version: 0.9.0',
        'description: Frontmatter description',
        '---',
        '',
        '# Lark task',
        '',
      ].join('\n'),
    );

    const { computeFolderHash } = await import('../folderHash');
    const { pack } = await import('../zipPacker');
    const { SkillPublishService } = await import('../publishService.desktop');

    vi.mocked(computeFolderHash).mockResolvedValue('folder-hash');
    vi.mocked(pack).mockRejectedValue(new Error('打包超过 45 秒未完成，请重试'));

    const events: Array<{ phase: string; errorCode?: string; message?: string }> = [];
    const service = createTestPublishService(SkillPublishService);
    const result = await service.publish(
      {
        absolutePath: path.join(TEST_ROOT, 'skill'),
        name: 'lark-task',
        isFirstPublish: false,
        changelog: 'Update flow.',
      },
      (event) => events.push(event),
    );

    expect(result.success).toBe(false);
    expect(result.errorCode).toBe('PACK_FAILED');
    expect(events).toEqual([
      { phase: 'packing' },
      {
        phase: 'failed',
        name: 'lark-task',
        errorCode: 'PACK_FAILED',
        message: '打包超过 45 秒未完成，请重试',
      },
    ]);
  });

  it('treats cancellation during packing as CANCELLED', async () => {
    fs.mkdirSync(path.join(TEST_ROOT, 'skill'), { recursive: true });
    fs.writeFileSync(
      path.join(TEST_ROOT, 'skill', 'SKILL.md'),
      [
        '---',
        'name: lark-task',
        'version: 0.9.0',
        'description: Frontmatter description',
        '---',
        '',
        '# Lark task',
        '',
      ].join('\n'),
    );

    const { computeFolderHash } = await import('../folderHash');
    const { pack } = await import('../zipPacker');
    const { SkillPublishService } = await import('../publishService.desktop');

    vi.mocked(computeFolderHash).mockResolvedValue('folder-hash');
    vi.mocked(pack).mockImplementation(
      (_absolutePath, options) =>
        new Promise((_, reject) => {
          options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        }),
    );

    const events: Array<{ phase: string; errorCode?: string; message?: string }> = [];
    const service = createTestPublishService(SkillPublishService);
    const publishPromise = service.publish(
      {
        absolutePath: path.join(TEST_ROOT, 'skill'),
        name: 'lark-task',
        isFirstPublish: false,
        changelog: 'Update flow.',
      },
      (event) => events.push(event),
    );

    await vi.waitFor(() => {
      expect(events).toEqual([{ phase: 'packing' }]);
    });
    service.cancel();
    const result = await publishPromise;

    expect(result).toEqual({ success: false, errorCode: 'CANCELLED', error: '已取消' });
    expect(events).toEqual([
      { phase: 'packing' },
      { phase: 'failed', name: 'lark-task', errorCode: 'CANCELLED', message: '已取消' },
    ]);
  });

  it('cancels an in-flight publish when the data owner changes', async () => {
    fs.mkdirSync(path.join(TEST_ROOT, 'skill'), { recursive: true });
    const { computeFolderHash } = await import('../folderHash');
    const { pack } = await import('../zipPacker');
    const { SkillPublishService } = await import('../publishService.desktop');

    vi.mocked(computeFolderHash).mockResolvedValue('folder-hash');
    vi.mocked(pack).mockImplementation(async () => {
      authState.ownerId = 'user-2';
      return {
        buffer: Buffer.from('zip'),
        size: 3,
        sha256: 'zip-sha',
        manifest: { files: [] },
      };
    });

    const service = createTestPublishService(SkillPublishService);
    const result = await service.publish({
      absolutePath: path.join(TEST_ROOT, 'skill'),
      name: 'lark-task',
      isFirstPublish: false,
    });

    expect(result).toEqual({ success: false, errorCode: 'CANCELLED' });
  });

  it('treats blocked scan status as terminal when polling publish scan results', async () => {
    vi.useFakeTimers();
    try {
      const { serverApiFetch } = await import('../../serverApiClient.desktop');
      const { SkillPublishService } = await import('../publishService.desktop');

      vi.mocked(serverApiFetch).mockResolvedValue({
        status: 'blocked',
        gates: [{ name: 'policy', status: 'blocked' }],
      });

      const events: Array<{ phase: string; status?: string; gates?: unknown[] }> = [];
      const service = createTestPublishService(SkillPublishService, {
        scanPollIntervalMs: 10,
        onProgress: (event) => events.push(event),
      });

      service.startScanPoll('lark-task', '1.0.0');
      await vi.advanceTimersByTimeAsync(10);

      expect(events).toEqual([
        {
          phase: 'scan-status',
          name: 'lark-task',
          version: '1.0.0',
          status: 'blocked',
          gates: [{ name: 'policy', status: 'blocked' }],
        },
        {
          phase: 'scan-result',
          name: 'lark-task',
          version: '1.0.0',
          status: 'blocked',
          gates: [{ name: 'policy', status: 'blocked' }],
        },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('delivers manual rejection feedback when review finishes during the publish poll', async () => {
    vi.useFakeTimers();
    try {
      const { serverApiFetch } = await import('../../serverApiClient.desktop');
      const { SkillPublishService } = await import('../publishService.desktop');
      vi.mocked(serverApiFetch).mockResolvedValue({
        status: 'rejected', rejectionReason: 'Remove private notes',
        gates: [{ name: 'security-scan', status: 'passed' }],
      });
      const onProgress = vi.fn();
      const service = createTestPublishService(SkillPublishService, { scanPollIntervalMs: 10, onProgress });
      service.startScanPoll('review-helper', '1.0.1');
      await vi.advanceTimersByTimeAsync(30);
      expect(onProgress).toHaveBeenCalledWith({
        phase: 'scan-result', name: 'review-helper', version: '1.0.1',
        status: 'rejected', rejectionReason: 'Remove private notes',
        gates: [{ name: 'security-scan', status: 'passed' }],
      });
      expect(serverApiFetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('finishes the publish-scoped poll when machine review hands off to manual review', async () => {
    vi.useFakeTimers();
    try {
      const { serverApiFetch } = await import('../../serverApiClient.desktop');
      const { SkillPublishService } = await import('../publishService.desktop');

      vi.mocked(serverApiFetch).mockResolvedValue({
        status: 'pending',
        gates: [{ name: 'security-scan', status: 'pass' }],
      });

      const events: Array<{ phase: string; status?: string; gates?: unknown[] }> = [];
      const service = createTestPublishService(SkillPublishService, {
        scanPollIntervalMs: 10,
        onProgress: (event) => events.push(event),
      });

      service.startScanPoll('lark-task', '1.0.0');
      await vi.advanceTimersByTimeAsync(10);

      expect(events).toEqual([
        {
          phase: 'scan-status',
          name: 'lark-task',
          version: '1.0.0',
          status: 'pending',
          gates: [{ name: 'security-scan', status: 'pass' }],
        },
        {
          phase: 'scan-result',
          name: 'lark-task',
          version: '1.0.0',
          status: 'pending',
          gates: [{ name: 'security-scan', status: 'pass' }],
        },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops polling when the release is waiting for Platform review', async () => {
    vi.useFakeTimers();
    try {
      const { serverApiFetch } = await import('../../serverApiClient.desktop');
      const { SkillPublishService } = await import('../publishService.desktop');

      vi.mocked(serverApiFetch).mockResolvedValue({ status: 'pending', gates: [] });

      const events: Array<{ phase: string; status?: string }> = [];
      const service = createTestPublishService(SkillPublishService, {
        scanPollIntervalMs: 10,
        onProgress: (event) => events.push(event),
      });

      service.startScanPoll('lark-task', '1.0.0');
      await vi.advanceTimersByTimeAsync(20);

      expect(events.map((event) => [event.phase, event.status])).toEqual([
        ['scan-status', 'pending'],
        ['scan-result', 'pending'],
      ]);
      expect(serverApiFetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['different-owner', 'same-owner-new-generation', 'boundary-pending'] as const)(
    'drops private feedback and stops polling across %s', async (transition) => {
      vi.useFakeTimers();
      try {
        const { serverApiFetch } = await import('../../serverApiClient.desktop');
        const { SkillPublishService } = await import('../publishService.desktop');
        let resolvePoll!: (value: unknown) => void;
        vi.mocked(serverApiFetch).mockImplementationOnce(() => new Promise((resolve) => { resolvePoll = resolve; }));
        const onProgress = vi.fn();
        const service = createTestPublishService(SkillPublishService, { scanPollIntervalMs: 10, onProgress });
        service.startScanPoll('review-helper', '1.0.1');
        await vi.advanceTimersByTimeAsync(10);
        expect(serverApiFetch).toHaveBeenCalledTimes(1);

        if (transition === 'different-owner') authState.ownerId = 'user-2';
        if (transition === 'same-owner-new-generation') authState.generation += 1;
        if (transition === 'boundary-pending') authState.boundaryPending = true;
        resolvePoll({ status: 'rejected', gates: [], rejectionReason: 'Private owner feedback' });
        await vi.advanceTimersByTimeAsync(100);

        expect(onProgress).not.toHaveBeenCalled();
        expect(serverApiFetch).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('does not send a scheduled scan request with the next account credentials', async () => {
    vi.useFakeTimers();
    try {
      const { serverApiFetch } = await import('../../serverApiClient.desktop');
      const { SkillPublishService } = await import('../publishService.desktop');
      const service = createTestPublishService(SkillPublishService, { scanPollIntervalMs: 10 });
      service.startScanPoll('review-helper', '1.0.1');
      authState.ownerId = 'user-2';
      await vi.advanceTimersByTimeAsync(100);
      expect(serverApiFetch).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['signed-out', 'boundary-pending'] as const)('does not start a poll while %s', async (state) => {
    vi.useFakeTimers();
    try {
      const { serverApiFetch } = await import('../../serverApiClient.desktop');
      const { SkillPublishService } = await import('../publishService.desktop');
      if (state === 'signed-out') authState.ownerId = null;
      if (state === 'boundary-pending') authState.boundaryPending = true;
      const service = createTestPublishService(SkillPublishService, { scanPollIntervalMs: 10 });
      service.startScanPoll('review-helper', '1.0.1');
      expect(vi.getTimerCount()).toBe(0);
      expect(serverApiFetch).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores stale scan poll responses after a newer poll starts', async () => {
    vi.useFakeTimers();
    try {
      const { serverApiFetch } = await import('../../serverApiClient.desktop');
      const { SkillPublishService } = await import('../publishService.desktop');

      let resolveOldPoll!: (value: {
        status: string;
        gates: Array<{ name: string; status: string }>;
      }) => void;
      const oldPollResult = new Promise<{
        status: string;
        gates: Array<{ name: string; status: string }>;
      }>((resolve) => {
        resolveOldPoll = resolve;
      });
      vi.mocked(serverApiFetch)
        .mockImplementationOnce(() => oldPollResult)
        .mockResolvedValueOnce({
          status: 'pass',
          gates: [{ name: 'policy', status: 'pass' }],
        });

      const events: Array<{
        phase: string;
        name?: string;
        version?: string;
        status?: string;
        gates?: unknown[];
      }> = [];
      const service = createTestPublishService(SkillPublishService, {
        scanPollIntervalMs: 10,
        onProgress: (event) => events.push(event),
      });

      service.startScanPoll('lark-task', '1.0.0');
      await vi.advanceTimersByTimeAsync(10);
      expect(serverApiFetch).toHaveBeenCalledTimes(1);

      service.startScanPoll('lark-task', '1.0.1');
      resolveOldPoll({ status: 'blocked', gates: [{ name: 'policy', status: 'blocked' }] });
      await Promise.resolve();
      await Promise.resolve();

      expect(events).toEqual([]);

      await vi.advanceTimersByTimeAsync(10);

      expect(events).toEqual([
        {
          phase: 'scan-status',
          name: 'lark-task',
          version: '1.0.1',
          status: 'pass',
          gates: [{ name: 'policy', status: 'pass' }],
        },
        {
          phase: 'scan-result',
          name: 'lark-task',
          version: '1.0.1',
          status: 'pass',
          gates: [{ name: 'policy', status: 'pass' }],
        },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});

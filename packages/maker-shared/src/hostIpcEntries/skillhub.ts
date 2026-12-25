import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

export const HOST_SKILLHUB_INSTALL_DOWNLOAD_BUDGET_MS = 210_000;

const text = { type: 'string' } as const;
const number = { type: 'number' } as const;
const boolean = { type: 'boolean' } as const;
const json = { type: 'json' } as const;
const bounded = (maxLength: number) => ({ type: 'string', maxLength, nonBlank: true }) as const;
const choice = (...values: string[]) => ({ type: 'string', enum: values }) as const;
const object = (properties: Record<string, HostIpcSchema>) => ({ type: 'object', properties }) as const;
const array = (items: HostIpcSchema, maxItems?: number) => ({ type: 'array', items, maxItems }) as const;
const optional = <T extends HostIpcSchema>(schema: T) => ({ ...schema, optional: true }) as const;
const nullable = <T extends HostIpcSchema>(schema: T) => ({ ...schema, nullable: true }) as const;
const result = (fields: Record<string, HostIpcSchema>) => object({ success: boolean, error: optional(text), ...fields });
const marketResult = (fields: Record<string, HostIpcSchema>) => result({ errorCode: optional(text), ...fields });
const absolutePath = bounded(32768);
const name = bounded(200);
const catalogScope = choice('market', 'team');
const published = { name: bounded(128), version: optional({ type: 'string', maxLength: 128 }), catalogScope: optional(catalogScope) } as const;
const browsePublished = { name: text, version: optional(text), catalogScope: optional(json) } as const;
const entity = { absolutePath, skillId: optional(bounded(512)) } as const;
const fileEntry = object({ name: text, kind: choice('file', 'dir') });
const packageFile = { path: text, size: number, language: text, truncated: boolean } as const;
const fileChange = object({ path: text, kind: choice('added', 'removed', 'modified'), isBinary: boolean,
  oldContent: text, newContent: text, oldSize: number, newSize: number });
const install = object({ version: text, authorId: text, folderHash: text, installedAt: number, updatedAt: number,
  origin: optional(choice('installed', 'published', 'learned', 'imported')), autoSynced: optional(boolean),
  catalogScope: optional(catalogScope), catalogScopeMigrated: optional(boolean), provenance: optional(json) });
const kind = choice('skill', 'command', 'agent');
const engine = choice('claude-code', 'codex', 'pi');
const scope = choice('global', 'project');
const skill = object({
  id: text, urlKey: text, sourceKey: optional(text), requiresSourceKey: optional(boolean), engine, kind, scope,
  name: text, description: optional(text), absolutePath: text, discoveredPath: text, mdPath: text,
  linkedEngines: array(object({ engine, label: text, runtimeStatus: optional(json) })), files: array(fileEntry),
  cindyEnabled: optional(boolean), canUninstall: optional(boolean), managedByPlugin: optional(boolean),
  builtIn: optional(boolean), uninstallLinkOnly: optional(boolean), discoveryPaths: optional(array(text)),
  frontmatter: optional({ type: 'record', values: json }), parseError: optional(text), projectRoot: optional(text),
  projectHash: optional(text), registryEntry: nullable(install), registrySkillName: optional(text),
});
const source = object({ kind, scope, projectRoot: optional(text), path: text, status: object({
  state: choice('ok', 'missing', 'error'), count: optional(number), message: optional(text),
}) });
const taggedName = { slug: text, name: text, source: optional(text) } as const;
const marketSkill = object({
  name: text, icon: optional(nullable(text)), displayName: text, description: text, authorId: text, authorName: text,
  publisherName: text, authorAvatarUrl: nullable(text), isMine: boolean, canManage: boolean, isCreator: optional(boolean),
  latestVersion: text, folderHash: optional(text), visibility: choice('PUBLIC', 'DEPARTMENT_SCOPED'),
  publishedVisibility: optional(choice('private', 'shared', 'public')), ownerType: optional(text), moderationStatus: optional(text),
  marketVersion: optional(text), pendingVersion: optional(object({ version: text, status: optional(text) })),
  visibilityReview: optional(object({ requestedVisibility: choice('public'), status: choice('pending', 'rejected'), reason: optional(text) })),
  visibleDeptIds: array(text), categories: array(text), tags: array(object(taggedName)), githubUrl: optional(nullable(text)),
  publishedAt: text, downloads: number, latestPublishedFromDeviceId: nullable(text), catalogScope: optional(catalogScope),
});
const contents = result({ content: optional(text) });
const installResult = result({ name: optional(text), version: optional(text), absolutePath: optional(text),
  replacedBackupPath: optional(text), errorCode: optional(text), message: optional(text), description: optional(text) });
const installDestination = { installPath: optional(absolutePath), force: optional(boolean), destinationGrantToken: optional(bounded(64)) };
const usage = object({ name, mdPath: optional(absolutePath) });
const syncRef = { type: 'oneOf', variants: [
  object({ slug: bounded(128), catalogScope: optional(catalogScope) }),
  bounded(128),
] } as const;
const read = { contractVersion: 1, audience: ['local'], access: 'read', sender: 'trusted-app-renderer' } as const;

const write = { ...read, access: 'write' } as const;
const hubSlug = bounded(128);
const visibility = choice('private', 'shared', 'public');
const publishedWrite = { name: hubSlug } as const;
const cloudWriteResult = marketResult({ result: optional(json) });
const shortText = { type: 'string', maxLength: 4096 } as const;
const slugs = array(bounded(128), 100);
const skillAudience = object({
  type: choice('all', 'matchAny'),
  departmentIds: optional(array(bounded(191), 500)),
  membershipIds: optional(array(bounded(128), 500)),
  emails: optional(array(bounded(254), 500)),
});
const publishFields = {
  ...publishedWrite, absolutePath, isFirstPublish: boolean, version: optional(bounded(128)),
  displayName: optional(shortText), summary: optional(shortText), description: optional(shortText),
  visibility: optional(choice('PUBLIC', 'DEPARTMENT_SCOPED', 'PRIVATE')),
  visibleSlugs: optional(slugs), deptTeamSlug: optional(bounded(128)), teamSlug: optional(bounded(128)),
  tags: optional(slugs), changelog: optional(shortText),
};

export const SKILLHUB_IPC: readonly HostIpcEntry[] = [
  { ...read, channel: 'skillhub:cancel-install', access: 'write', params: [object({ name })], result: result({}) },
  { ...write, channel: 'skillhub:cancel-publish', params: [], result: result({}) },
  { ...read, channel: 'skillhub:compare-published', params: [object({ ...entity, includeDiff: optional(boolean) })],
    result: object({ status: choice('same', 'different', 'not-owner', 'unavailable'), reason: optional(choice('service')),
      version: optional(text), pending: optional(boolean), localChanges: optional(text), changes: optional(array(fileChange)) }) },
  { ...write, channel: 'skillhub:delete-published', awaitsAcceptedWork: true,
    params: [object(publishedWrite)], result: cloudWriteResult },
  { ...read, channel: 'skillhub:get-folder-hash', params: [object({ absolutePath })],
    result: result({ folderHash: optional(text), manifest: optional(array(object({ path: text, sha256: text }))) }) },
  { ...read, channel: 'skillhub:get-my-depts', params: [], result: result({ ids: array(text), names: array(text) }) },
  { ...read, channel: 'skillhub:get-published-files', params: [object(browsePublished)], result: marketResult({
    slug: optional(text), version: optional(text), files: optional(array(object({ ...packageFile, sha256: optional(text) }))),
  }) },
  { ...read, channel: 'skillhub:get-published-visibility', params: [object({ name: text, catalogScope: browsePublished.catalogScope })], result: marketResult({
    sharedTeams: optional(array(object({ id: number, slug: text, name: text }))), visibleDepts: optional(array(text)),
  }) },
  { ...read, channel: 'skillhub:get-published-visibility:v2', params: [object({ name: text, catalogScope: browsePublished.catalogScope })], result: marketResult({
    sharedTeams: optional(array(object({ id: number, slug: text, name: text }))), visibleDepts: optional(array(text)),
    visibility: optional(choice('private', 'shared', 'public')),
    audience: optional(skillAudience), updatedAt: optional(bounded(64)),
  }) },
  { ...read, channel: 'skillhub:get-scan-status', params: [object({ slug: published.name, version: published.version, catalogScope: published.catalogScope })],
    result: result({ status: text, rejectionReason: optional(nullable(text)), gates: optional(array(json)), scorecard: optional(json) }) },
  { ...read, channel: 'skillhub:get-snapshot-diff', params: [object({ absolutePath, name })],
    result: result({ hasSnapshot: optional(boolean), changes: optional(array(fileChange)) }) },
  { ...read, channel: 'skillhub:get-usage-diagnosis-context', params: [usage], result: result({ context: optional(json) }) },
  { ...read, channel: 'skillhub:get-usage-summary', params: [usage], result: result({ summary: optional(json), refreshing: optional(boolean) }) },
  { ...read, channel: 'skillhub:has-snapshot', params: [object({ name })], result: result({ exists: optional(boolean) }) },
  { ...read, channel: 'skillhub:import-local', access: 'write', awaitsAcceptedWork: true, params: [object({
    ...installDestination, grantToken: bounded(64),
  })], result: installResult },
  { ...read, channel: 'skillhub:info', params: [object({ name: text, catalogScope: browsePublished.catalogScope })],
    result: marketResult({ info: optional(marketSkill), deleted: optional(boolean) }) },
  { ...read, channel: 'skillhub:install', access: 'write',
    timeoutMs: HOST_SKILLHUB_INSTALL_DOWNLOAD_BUDGET_MS + 60_000, awaitsAcceptedWork: true, params: [object({
    ...installDestination, ...browsePublished, name, skipBackup: optional(boolean),
  })], result: installResult },
  { ...read, channel: 'skillhub:list-categories', params: [optional(object({ scope: optional(catalogScope), includeEmpty: optional(boolean) }))],
    result: result({ categories: array(object({ ...taggedName, count: number, myCount: number })), totalCount: number, myTotalCount: number }) },
  { ...read, channel: 'skillhub:list-children', params: [object({ dirPath: absolutePath })], result: result({ entries: optional(array(fileEntry)) }) },
  { ...read, channel: 'skillhub:list-market', params: [optional(object({ cursor: optional(bounded(32)), limit: optional({ type: 'number', integer: true }),
    sort: optional(choice('trending', 'downloads', 'updated_at', 'created_at')), q: optional({ type: 'string', maxLength: 2048 }),
    scope: optional(choice('all', 'market', 'team')), mine: optional(boolean), available: optional(boolean), category: optional(bounded(200)),
    installedSkills: optional(array(object({ slug: bounded(128), version: { type: 'string', maxLength: 128 } }), 2500)),
  }))], result: result({ items: optional(array(marketSkill)), nextCursor: optional(nullable(text)) }) },
  { ...read, channel: 'skillhub:list-published-versions', params: [object(published)], result: marketResult({ versions: optional(array(json)) }) },
  { ...read, channel: 'skillhub:list-user-teams', params: [], result: result({ teams: array(object({ slug: text, name: text, type: text,
    source: optional(nullable(text)), isPersonal: optional(boolean), myRole: optional(choice('admin', 'publisher', 'viewer')) })) }) },
  { ...read, channel: 'skillhub:pick-destination', params: [object({ directory: absolutePath, root: absolutePath, identity: bounded(256), name })],
    result: result({ installPath: absolutePath, destinationGrantToken: bounded(64) }) },
  { ...read, channel: 'skillhub:pick-local', params: [object({ filePath: absolutePath })],
    result: result({ canceled: optional(boolean), grantToken: optional(text), name: optional(text),
      description: optional(text), version: optional(text), errorCode: optional(text), message: optional(text) }) },
  { ...write, channel: 'skillhub:publish', timeoutMs: 300_000, params: [object(publishFields)],
    result: marketResult({ result: optional(object({ name: text, version: text })) }) },
  { ...write, channel: 'skillhub:publish:v2', timeoutMs: 300_000, params: [object({ ...publishFields, audience: skillAudience })],
    result: marketResult({ result: optional(object({ name: text, version: text })) }) },
  { ...read, channel: 'skillhub:read-published-file', params: [object({ ...browsePublished, path: absolutePath })],
    result: marketResult({ file: optional(object({ ...packageFile, content: text })) }) },
  { ...read, channel: 'skillhub:read-raw', params: [object({ filePath: absolutePath })], result: contents },
  { ...read, channel: 'skillhub:read-sibling-file', params: [object({ filePath: absolutePath })], result: contents },
  { ...read, channel: 'skillhub:read-skill', params: [object({ mdPath: absolutePath })], result: contents },
  { ...read, channel: 'skillhub:reconcile-mine-registry', access: 'write', params: [object({ items: array(object({
    name, absolutePath, version: { type: 'string', maxLength: 128 }, authorId: bounded(512), folderHash: optional(bounded(256)),
  }), 2500) })], result: object({ success: boolean, added: number, flipped: number,
    failures: array(object({ name: text, error: text })) }) },
  { ...read, channel: 'skillhub:registry:get-by-name', params: [object({ name })], result: result({
    manifest: optional(nullable(object({ schemaVersion: number, skillName: text, installs: { type: 'record', values: install } }))),
  }) },
  { ...read, channel: 'skillhub:rename-local', access: 'write', params: [object({ absolutePath, newName: name })],
    result: result({ newAbsolutePath: optional(absolutePath) }) },
  { ...read, channel: 'skillhub:retry-uninstall-cleanup', access: 'write', params: [bounded(64)],
    result: object({ complete: boolean, source: optional(text) }) },
  { ...read, channel: 'skillhub:scan', params: [optional(object({ projects: optional(array(object({ projectRoot: absolutePath, hash: bounded(512) }), 500)) }))],
    result: result({ skills: optional(array(skill)), sources: optional(array(source)),
      pendingCleanups: optional(array(object({ token: text, name: text }))), learnSkillEnabled: optional(boolean) }) },
  { ...read, channel: 'skillhub:set-enabled', access: 'write', params: [object({ ...entity, enabled: boolean })], result: object({ cindyEnabled: boolean }) },
  { ...write, channel: 'skillhub:set-published-visibility', awaitsAcceptedWork: true,
    params: [object({ ...publishedWrite, visibility,
      previousCatalogScope: optional(json), teamSlug: optional(bounded(128)), visibleSlugs: optional(slugs),
    })], result: cloudWriteResult },
  { ...write, channel: 'skillhub:set-published-visibility:v2', awaitsAcceptedWork: true,
    params: [object({ ...publishedWrite, visibility,
      audience: skillAudience, expectedUpdatedAt: bounded(64), replaceIdentityAudience: optional(boolean),
      previousCatalogScope: optional(json), teamSlug: optional(bounded(128)), visibleSlugs: optional(slugs),
    })], result: cloudWriteResult },
  { ...write, channel: 'skillhub:start-scan-poll', params: [object({ slug: hubSlug, version: bounded(128) })], result: result({}) },
  { ...write, channel: 'skillhub:stop-scan-poll', params: [], result: result({}) },
  { ...read, channel: 'skillhub:sync', params: [optional(object({
    skills: optional({ type: 'array', items: syncRef }),
    slugs: optional({ type: 'array', items: bounded(128) }),
  }))], result: result({ results: optional(array(json)), availableUninstalledCount: optional(number) }) },
  { ...read, channel: 'skillhub:uninstall', access: 'write', params: [{ type: 'oneOf', variants: [
    object({ phase: choice('prepare'), ...entity, identity: bounded(512) }),
    object({ phase: choice('claim', 'begin'), token: bounded(64), identity: bounded(512), nonce: bounded(64) }),
    object({ phase: choice('settle'), token: bounded(64) }),
  ] }], result: result({ token: optional(text), path: optional(text), identity: optional(text),
    parentIdentity: optional(text), stageIdentity: optional(text), expiresAt: optional(number), cleanupToken: optional(text) }) },
  { ...write, channel: 'skillhub:unpublish-published', params: [object(publishedWrite)], result: cloudWriteResult },
  { ...write, channel: 'skillhub:update-published', params: [object({ ...publishedWrite, fields: object({
    displayName: optional(shortText), summary: optional(shortText), description: optional(shortText),
    tags: optional(slugs), contentLocale: optional(choice('zh-CN', 'zh-TW', 'en', 'ja', 'ko')),
    visibility: optional(visibility), teamSlug: optional(nullable(bounded(128))),
  }) })], result: cloudWriteResult },
  { ...read, channel: 'skillhub:validate-frontmatter', params: [object({ content: { type: 'string', maxLength: 1_048_576 }, kind: choice('skill', 'command', 'agent', 'sibling') })],
    result: result({ issues: optional(array(object({ field: text, message: text }))) }) },
  { ...read, channel: 'skillhub:write-file', access: 'write', params: [object({ filePath: absolutePath, content: { type: 'string', maxLength: 1_048_576 } })],
    result: result({}) },
];

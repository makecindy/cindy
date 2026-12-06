import type { HostIpcBinding, HostIpcHandlerContext } from './index.js';
import { createSkillhubIpcService, type NativeUninstallInput } from '../skills/skillhub-ipc-service.js';
import { ServerApiError } from '../../../desktop/src/main/serverApiClient.js';
import { computeFolderHashDetailed } from '../../../desktop/src/main/skillhub/folderHash.js';
import { parseAndValidateFrontmatter, type MdKind } from '../../../desktop/src/main/skillhub/frontmatterValidation.js';
import { SkillhubMarketService, skillhubIpcError, type SkillhubMarketFetcher, type ListMarketParams } from '../../../desktop/src/main/skillhub/marketService.js';
import { comparePublishedSkill } from '../../../desktop/src/main/skillhub/publishedComparison.js';
import { registryService } from '../../../desktop/src/main/skillhub/registry/index.js';
import { listSkillFolderChildren, readSkillContent, readSkillRawFile, readSkillSiblingFile } from '../../../desktop/src/main/skillhub/scanner.js';
import { computeSnapshotDiff, snapshotExists } from '../../../desktop/src/main/skillhub/snapshot.js';
import { reviewReadParams } from '../../../desktop/src/main/skillhub/reviewReadParams.js';
import { isSkillhubCatalogScope, type SkillhubCatalogScope } from '../../../desktop/src/shared/skillhubCatalog.js';
import type { SkillhubPublishComparisonParams } from '../../../desktop/src/shared/skillhubPublishComparison.js';

export interface SkillhubIpcDeps {
  skillhub: Parameters<typeof createSkillhubIpcService>[0] & {
    fetch(ctx: HostIpcHandlerContext): SkillhubMarketFetcher;
  };
}

type Published = { name: string; version?: string; catalogScope?: SkillhubCatalogScope };
type Usage = { name: string; mdPath?: string };

export function skillhubIpcBindings({ skillhub }: SkillhubIpcDeps): Record<string, HostIpcBinding> {
  const service = createSkillhubIpcService(skillhub);
  const market = (ctx: HostIpcHandlerContext) => new SkillhubMarketService({ fetch: skillhub.fetch(ctx) });
  const fail = (err: unknown) => ({ success: false, error: err instanceof Error ? err.message : String(err) });
  const isReadGuardError = (err: unknown) => err instanceof Error && 'code' in err
    && (err.code === 'PERMISSION_DENIED' || err.code === 'PRECONDITION_FAILED');
  function read<T>(fn: (input: T, ctx: HostIpcHandlerContext) => unknown, onError: (err: unknown) => unknown = fail): HostIpcBinding {
    return async ([input], ctx) => {
      service.assertCurrent(ctx);
      try { return await fn(input as T, ctx); }
      catch (err) {
        service.assertCurrent(ctx);
        if (isReadGuardError(err)) throw err;
        return onError(err);
      }
    };
  }
  function published<T>(fn: (input: Published & T, ctx: HostIpcHandlerContext) => unknown,
    onError: (err: unknown) => unknown = skillhubIpcError): HostIpcBinding {
    const delegate = read(fn, onError);
    return ([input], ctx) => {
      const { name, version, catalogScope, ...fields } = input as T & { name: string; version?: string; catalogScope?: unknown };
      return delegate([{ ...fields, name, ...(version !== undefined ? { version } : {}),
        ...(isSkillhubCatalogScope(catalogScope) ? { catalogScope } : {}) }], ctx);
    };
  }
  async function attested(ctx: HostIpcHandlerContext, source: string) {
    const { access } = await service.readGrant(ctx, source);
    service.assertCurrent(ctx);
    return access;
  }
  return {
    'skillhub:cancel-install': ([input], ctx) => service.installation.cancel(ctx, (input as { name: string }).name),
    'skillhub:import-local': ([input], ctx) => service.installation.importLocal(ctx, input as Parameters<typeof service.installation.importLocal>[1]),
    'skillhub:install': ([input], ctx) => {
      const { catalogScope, ...params } = input as Parameters<typeof service.installation.market>[1];
      return service.installation.market(ctx, { ...params, ...(isSkillhubCatalogScope(catalogScope) ? { catalogScope } : {}) }, skillhub.fetch(ctx));
    },
    'skillhub:pick-destination': ([input], ctx) => service.installation.pickDestination(ctx, input as Parameters<typeof service.installation.pickDestination>[1]),
    'skillhub:pick-local': ([input], ctx) => service.installation.pick(ctx, (input as { filePath: string }).filePath),
    'skillhub:uninstall': ([input], ctx) => service.uninstall(ctx, input as NativeUninstallInput),
    'skillhub:retry-uninstall-cleanup': ([token], ctx) => service.retryUninstall(ctx, token as string),
    'skillhub:rename-local': ([input], ctx) => service.renameSkill(ctx, input as Parameters<typeof service.renameSkill>[1]),
    'skillhub:write-file': ([input], ctx) => service.writeFile(ctx, input as Parameters<typeof service.writeFile>[1]),
    'skillhub:sync': read((input: Parameters<SkillhubMarketService['sync']>[0], ctx) =>
      service.syncMarket(ctx, () => market(ctx).sync(input, { signal: ctx.signal }))),
    'skillhub:reconcile-mine-registry': ([input], ctx) => service.reconcileRegistry(ctx, (input as {
      items: Parameters<typeof service.reconcileRegistry>[1];
    }).items),
    'skillhub:compare-published': async ([input], ctx) => {
      const { absolutePath, skillId, includeDiff } = input as SkillhubPublishComparisonParams;
      const before = await service.requireSkill(ctx, absolutePath, skillId);
      const { record } = before;
      if (record.skill.kind !== 'skill' || record.skill.builtIn) return { status: 'not-owner' };
      const verify = () => service.requireSameSkill(ctx, before);
      try {
        const result = await comparePublishedSkill(record.skill, market(ctx), includeDiff, verify);
        await verify();
        return result;
      } catch (err) {
        service.assertCurrent(ctx);
        if (isReadGuardError(err)) throw err;
        const transient = err instanceof ServerApiError
          && (err.statusCode === 0 || err.statusCode === 408 || err.statusCode === 429 || err.statusCode >= 500);
        return { status: 'unavailable', ...(transient ? { reason: 'service' } : {}) };
      }
    },
    'skillhub:get-folder-hash': read(async ({ absolutePath }: { absolutePath: string }, ctx) => {
      const before = await service.requireSkill(ctx, absolutePath);
      const { record } = before;
      if (record.skill.kind !== 'skill') throw new Error('Expected a Skill folder');
      const { hash, manifest } = await computeFolderHashDetailed(record.skill.absolutePath);
      await service.requireSameSkill(ctx, before);
      return { success: true, folderHash: hash, manifest };
    }),
    'skillhub:get-my-depts': read((_, ctx) => market(ctx).getMyDepts(), err => ({ ...fail(err), ids: [], names: [] })),
    'skillhub:get-published-files': published((input, ctx) => market(ctx).getPublishedFiles(input)),
    'skillhub:get-published-visibility': published(({ name }, ctx) => market(ctx).getPublishedVisibility(name)),
    'skillhub:get-scan-status': ([input], ctx) => {
      const parsed = reviewReadParams(input, 'slug');
      return read((_: unknown, scope) => market(scope).getScanStatus(parsed),
        err => ({ ...fail(err), status: 'unknown' }))([], ctx);
    },
    'skillhub:get-snapshot-diff': read(async ({ absolutePath, name }: { absolutePath: string; name: string }, ctx) => {
      const before = await service.requireSkill(ctx, absolutePath);
      const { record } = before;
      if (record.skill.kind !== 'skill' || (record.skill.registrySkillName ?? record.skill.name) !== name) {
        throw new Error('Snapshot does not belong to this Skill');
      }
      const result = await computeSnapshotDiff(record.skill.absolutePath, name);
      await service.requireSameSkill(ctx, before);
      return { success: true, ...result };
    }),
    'skillhub:get-usage-diagnosis-context': read((input: Usage, ctx) => service.usage(ctx, input, true)),
    'skillhub:get-usage-summary': read((input: Usage, ctx) => service.usage(ctx, input, false)),
    'skillhub:has-snapshot': read(({ name }: { name: string }) => ({ success: true, exists: snapshotExists(name) })),
    'skillhub:info': published(({ name, catalogScope }, ctx) => market(ctx).info(name, catalogScope),
      err => err instanceof ServerApiError && err.statusCode === 404 ? { success: true, deleted: true } : skillhubIpcError(err)),
    'skillhub:list-categories': read((input: { scope?: SkillhubCatalogScope; includeEmpty?: boolean } | undefined, ctx) =>
      market(ctx).listCategories(input?.scope, input?.includeEmpty), () => ({ success: true, categories: [], totalCount: 0, myTotalCount: 0 })),
    'skillhub:list-children': read(async ({ dirPath }: { dirPath: string }, ctx) =>
      listSkillFolderChildren({ dirPath, ...await attested(ctx, dirPath) })),
    'skillhub:list-market': read((input: ListMarketParams | undefined, ctx) => market(ctx).listMarket(input)),
    'skillhub:list-published-versions': ([input], ctx) => {
      const { slug, catalogScope } = reviewReadParams(input, 'name');
      return read((_: unknown, scope) => market(scope).listPublishedVersions(slug, catalogScope), skillhubIpcError)([], ctx);
    },
    'skillhub:list-user-teams': read((_, ctx) => market(ctx).listUserTeams(), err => ({ ...fail(err), teams: [] })),
    'skillhub:read-published-file': published<{ path: string }>((input, ctx) => market(ctx).readPublishedFile(input)),
    'skillhub:read-raw': read(async ({ filePath }: { filePath: string }, ctx) => readSkillRawFile({ filePath, ...await attested(ctx, filePath) })),
    'skillhub:read-sibling-file': read(async ({ filePath }: { filePath: string }, ctx) => readSkillSiblingFile({ filePath, ...await attested(ctx, filePath) })),
    'skillhub:read-skill': read(async ({ mdPath }: { mdPath: string }, ctx) => readSkillContent({ mdPath, ...await attested(ctx, mdPath) })),
    'skillhub:registry:get-by-name': read(async ({ name }: { name: string }) => ({ success: true, manifest: await registryService.readManifest(name, { readOnly: true }) })),
    'skillhub:scan': read((input: Parameters<typeof service.scan>[1], ctx) => service.scan(ctx, input)),
    'skillhub:set-enabled': ([input], ctx) => service.setEnabled(ctx, input as Parameters<typeof service.setEnabled>[1]),
    'skillhub:validate-frontmatter': read(({ content, kind }: { content: string; kind: MdKind }) => ({
      success: true, ...parseAndValidateFrontmatter(content, kind),
    })),
  };
}

export const SKILLHUB_RESULT_FIELDS: import('./index.js').HostIpcResultFields = {
  'skillhub:compare-published': {
    'result': {'status': 'required', 'reason': 'optional', 'version': 'optional', 'pending': 'optional', 'localChanges': 'optional', 'changes': 'optional'},
    'result.changes[]': {'path': 'required', 'kind': 'required', 'isBinary': 'required', 'oldContent': 'required', 'newContent': 'required', 'oldSize': 'required', 'newSize': 'required'},
  },
  'skillhub:get-folder-hash': {
    'result': {'success': 'required', 'error': 'optional', 'folderHash': 'optional', 'manifest': 'optional'},
    'result.manifest[]': {'path': 'required', 'sha256': 'required'},
  },
  'skillhub:get-my-depts': {
    'result': {'success': 'required', 'error': 'optional', 'ids': 'required', 'names': 'required'},
  },
  'skillhub:get-published-files': {
    'result': {'success': 'required', 'error': 'optional', 'errorCode': 'optional', 'slug': 'optional', 'version': 'optional', 'files': 'optional'},
    'result.files[]': {'path': 'required', 'size': 'required', 'language': 'required', 'truncated': 'required', 'sha256': 'optional'},
  },
  'skillhub:get-published-visibility': {
    'result': {'success': 'required', 'error': 'optional', 'errorCode': 'optional', 'sharedTeams': 'optional', 'visibleDepts': 'optional'},
    'result.sharedTeams[]': {'id': 'required', 'slug': 'required', 'name': 'required'},
  },
  'skillhub:get-scan-status': {
    'result': {'success': 'required', 'error': 'optional', 'status': 'required', 'rejectionReason': 'optional', 'gates': 'optional', 'scorecard': 'optional'},
  },
  'skillhub:get-snapshot-diff': {
    'result': {'success': 'required', 'error': 'optional', 'hasSnapshot': 'optional', 'changes': 'optional'},
    'result.changes[]': {'path': 'required', 'kind': 'required', 'isBinary': 'required', 'oldContent': 'required', 'newContent': 'required', 'oldSize': 'required', 'newSize': 'required'},
  },
  'skillhub:get-usage-diagnosis-context': {
    'result': {'success': 'required', 'error': 'optional', 'context': 'optional'},
  },
  'skillhub:get-usage-summary': {
    'result': {'success': 'required', 'error': 'optional', 'summary': 'optional', 'refreshing': 'optional'},
  },
  'skillhub:has-snapshot': {
    'result': {'success': 'required', 'error': 'optional', 'exists': 'optional'},
  },
  'skillhub:info': {
    'result': {'success': 'required', 'error': 'optional', 'errorCode': 'optional', 'info': 'optional', 'deleted': 'optional'},
    'result.info': {'name': 'required', 'icon': 'optional', 'displayName': 'required', 'description': 'required', 'authorId': 'required', 'authorName': 'required', 'publisherName': 'required', 'authorAvatarUrl': 'required', 'isMine': 'required', 'canManage': 'required', 'isCreator': 'optional', 'latestVersion': 'required', 'folderHash': 'optional', 'visibility': 'required', 'publishedVisibility': 'optional', 'ownerType': 'optional', 'moderationStatus': 'optional', 'marketVersion': 'optional', 'pendingVersion': 'optional', 'visibilityReview': 'optional', 'visibleDeptIds': 'required', 'categories': 'required', 'tags': 'required', 'githubUrl': 'optional', 'publishedAt': 'required', 'downloads': 'required', 'latestPublishedFromDeviceId': 'required', 'catalogScope': 'optional'},
    'result.info.pendingVersion': {'version': 'required', 'status': 'optional'},
    'result.info.visibilityReview': {'requestedVisibility': 'required', 'status': 'required', 'reason': 'optional'},
    'result.info.tags[]': {'slug': 'required', 'name': 'required', 'source': 'optional'},
  },
  'skillhub:list-categories': {
    'result': {'success': 'required', 'error': 'optional', 'categories': 'required', 'totalCount': 'required', 'myTotalCount': 'required'},
    'result.categories[]': {'slug': 'required', 'name': 'required', 'source': 'optional', 'count': 'required', 'myCount': 'required'},
  },
  'skillhub:list-children': {
    'result': {'success': 'required', 'error': 'optional', 'entries': 'optional'},
    'result.entries[]': {'name': 'required', 'kind': 'required'},
  },
  'skillhub:list-market': {
    'result': {'success': 'required', 'error': 'optional', 'items': 'optional', 'nextCursor': 'optional'},
    'result.items[]': {'name': 'required', 'icon': 'optional', 'displayName': 'required', 'description': 'required', 'authorId': 'required', 'authorName': 'required', 'publisherName': 'required', 'authorAvatarUrl': 'required', 'isMine': 'required', 'canManage': 'required', 'isCreator': 'optional', 'latestVersion': 'required', 'folderHash': 'optional', 'visibility': 'required', 'publishedVisibility': 'optional', 'ownerType': 'optional', 'moderationStatus': 'optional', 'marketVersion': 'optional', 'pendingVersion': 'optional', 'visibilityReview': 'optional', 'visibleDeptIds': 'required', 'categories': 'required', 'tags': 'required', 'githubUrl': 'optional', 'publishedAt': 'required', 'downloads': 'required', 'latestPublishedFromDeviceId': 'required', 'catalogScope': 'optional'},
    'result.items[].pendingVersion': {'version': 'required', 'status': 'optional'},
    'result.items[].visibilityReview': {'requestedVisibility': 'required', 'status': 'required', 'reason': 'optional'},
    'result.items[].tags[]': {'slug': 'required', 'name': 'required', 'source': 'optional'},
  },
  'skillhub:list-published-versions': {
    'result': {'success': 'required', 'error': 'optional', 'errorCode': 'optional', 'versions': 'optional'},
  },
  'skillhub:list-user-teams': {
    'result': {'success': 'required', 'error': 'optional', 'teams': 'required'},
    'result.teams[]': {'slug': 'required', 'name': 'required', 'type': 'required', 'source': 'optional', 'isPersonal': 'optional', 'myRole': 'optional'},
  },
  'skillhub:read-published-file': {
    'result': {'success': 'required', 'error': 'optional', 'errorCode': 'optional', 'file': 'optional'},
    'result.file': {'path': 'required', 'size': 'required', 'language': 'required', 'truncated': 'required', 'content': 'required'},
  },
  'skillhub:read-raw': {
    'result': {'success': 'required', 'error': 'optional', 'content': 'optional'},
  },
  'skillhub:read-sibling-file': {
    'result': {'success': 'required', 'error': 'optional', 'content': 'optional'},
  },
  'skillhub:read-skill': {
    'result': {'success': 'required', 'error': 'optional', 'content': 'optional'},
  },
  'skillhub:registry:get-by-name': {
    'result': {'success': 'required', 'error': 'optional', 'manifest': 'optional'},
    'result.manifest': {'schemaVersion': 'required', 'skillName': 'required', 'installs': 'required'},
    'result.manifest.installs[*]': {'version': 'required', 'authorId': 'required', 'folderHash': 'required', 'installedAt': 'required', 'updatedAt': 'required', 'origin': 'optional', 'autoSynced': 'optional', 'catalogScope': 'optional', 'catalogScopeMigrated': 'optional', 'provenance': 'optional'},
  },
  'skillhub:scan': {
    'result': {'success': 'required', 'error': 'optional', 'skills': 'optional', 'sources': 'optional', 'pendingCleanups': 'optional', 'learnSkillEnabled': 'optional'},
    'result.skills[]': {'id': 'required', 'urlKey': 'required', 'sourceKey': 'optional', 'requiresSourceKey': 'optional', 'engine': 'required', 'kind': 'required', 'scope': 'required', 'name': 'required', 'description': 'optional', 'absolutePath': 'required', 'discoveredPath': 'required', 'mdPath': 'required', 'linkedEngines': 'required', 'files': 'required', 'cindyEnabled': 'optional', 'canUninstall': 'optional', 'managedByPlugin': 'optional', 'builtIn': 'optional', 'uninstallLinkOnly': 'optional', 'discoveryPaths': 'optional', 'frontmatter': 'optional', 'parseError': 'optional', 'projectRoot': 'optional', 'projectHash': 'optional', 'registryEntry': 'required', 'registrySkillName': 'optional'},
    'result.skills[].linkedEngines[]': {'engine': 'required', 'label': 'required', 'runtimeStatus': 'optional'},
    'result.skills[].files[]': {'name': 'required', 'kind': 'required'},
    'result.skills[].registryEntry': {'version': 'required', 'authorId': 'required', 'folderHash': 'required', 'installedAt': 'required', 'updatedAt': 'required', 'origin': 'optional', 'autoSynced': 'optional', 'catalogScope': 'optional', 'catalogScopeMigrated': 'optional', 'provenance': 'optional'},
    'result.sources[]': {'kind': 'required', 'scope': 'required', 'projectRoot': 'optional', 'path': 'required', 'status': 'required'},
    'result.sources[].status': {'state': 'required', 'count': 'optional', 'message': 'optional'},
    'result.pendingCleanups[]': {'token': 'required', 'name': 'required'},
  },
  'skillhub:reconcile-mine-registry': {
    'result': {'success': 'required', 'added': 'required', 'flipped': 'required', 'failures': 'required'},
    'result.failures[]': {'name': 'required', 'error': 'required'},
  },
  'skillhub:rename-local': {
    'result': {'success': 'required', 'error': 'optional', 'newAbsolutePath': 'optional'},
  },
  'skillhub:sync': {
    'result': {'success': 'required', 'error': 'optional', 'results': 'optional', 'availableUninstalledCount': 'optional'},
  },
  'skillhub:write-file': {
    'result': {'success': 'required', 'error': 'optional'},
  },
  'skillhub:set-enabled': {
    'result': {'cindyEnabled': 'required'},
  },
  'skillhub:cancel-install': { result: { success: 'required', error: 'optional' } },
  'skillhub:install': { result: { success: 'required', error: 'optional', name: 'optional', version: 'optional',
    absolutePath: 'optional', replacedBackupPath: 'optional', errorCode: 'optional', message: 'optional', description: 'optional' } },
  'skillhub:import-local': { result: { success: 'required', error: 'optional', name: 'optional', version: 'optional',
    absolutePath: 'optional', replacedBackupPath: 'optional', errorCode: 'optional', message: 'optional', description: 'optional' } },
  'skillhub:pick-destination': { result: { success: 'required', error: 'optional', installPath: 'required', destinationGrantToken: 'required' } },
  'skillhub:pick-local': { result: { success: 'required', error: 'optional', canceled: 'optional', grantToken: 'optional',
    name: 'optional', description: 'optional', version: 'optional', errorCode: 'optional', message: 'optional' } },
  'skillhub:uninstall': { result: { success: 'required', error: 'optional', token: 'optional', path: 'optional',
    identity: 'optional', parentIdentity: 'optional', stageIdentity: 'optional', expiresAt: 'optional', cleanupToken: 'optional' } },
  'skillhub:retry-uninstall-cleanup': { result: { complete: 'required', source: 'optional' } },
  'skillhub:validate-frontmatter': {
    'result': {'success': 'required', 'error': 'optional', 'issues': 'optional'},
    'result.issues[]': {'field': 'required', 'message': 'required'},
  },
};

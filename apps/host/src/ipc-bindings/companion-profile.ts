import path from 'node:path';
import { and, eq, inArray, isNull, notInArray, sql } from 'drizzle-orm';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { readBotProfileProjection } from '../../../desktop/src/main/localDb/ipc/botDirectoryCore.js';
import { createMainI18n } from '../../../desktop/src/main/i18n.js';
import { SUPPORTED_LOCALES } from '../../../desktop/src/shared/locale.js';
import type { BotModelRoute } from '../../../desktop/src/shared/botModelChain.js';
import { isMissingBotModelError } from '../../../desktop/src/shared/ipc-errors.js';
import {
  isBotInvitationPersistencePaused,
  queueBotInvitation,
  setBotInvitationRuntimeReady,
} from '../../../desktop/src/main/maker-ipc/botInvitationCore.js';
import { SessionModelUnavailableError } from '../../../desktop/src/main/maker-ipc/sessionExecutionSelection.js';
import { createBotCanonicalSessionCore, reconcileBotCanonicalLink } from '../../../desktop/src/main/localDb/ipc/botCanonicalSessionCore.js';
import { reconcileBotProfileFolderCore } from '../../../desktop/src/main/localDb/ipc/botProfileFromFolderCore.js';
import { readText } from '../../../desktop/src/main/localDb/ipc/botProfileWriterCore.js';
import { readCompanionHistory, searchCompanionHistory } from '../../../desktop/src/main/localDb/ipc/botHistoryCore.js';
import { botProfiles, botProfileVersions } from '../../../desktop/src/main/localDb/schema.js';
import { botProfileDir, seedMissingBotProfileFiles } from '../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { ensureWorkspaceRepository, prepareBotProjectWorkspace, readWorkspaceRepositoryStatus } from '../../../desktop/src/main/maker-ipc/botProjectMode.js';
import { ownTeammateProjectState } from '../../../desktop/src/main/scheduler-host/ownTeammateProject.js';
import { requireObject, requireString, throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { captureReplyIdentity } from '../assembly/reply-scope.js';
import { HostIpcOwnerScopeChangedError } from '../typed-error.mjs';
import { captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../agent/provisional-session-commit.js';
import { createHostCompanionProfileWriter, createHostCompanionProjectNamer, type HostCompanionProfilePorts } from '../agent/companion-local.js';
import {
  hasCreationDraftToken,
  readHostBotCreationDraft,
  verifyHostBotCreationDraft,
} from '../agent/wave4/botCreationDraftCore.js';
import type { HostIpcBinding } from './index.js';
import type { createHostMessageStore } from '../message-store.js';

export interface CompanionProfileIpcPorts extends HostTaskWriteAdmissionDeps {
  resolveTaskModel(route: BotModelRoute): Promise<BotModelRoute | null>;
  ensureExecutionAuthority(botId: string, displayName: string, assertCurrent: () => void): Promise<void>;
  readonly onProjectAliasesChanged: HostCompanionProfilePorts['onProjectAliasesChanged'];
  readonly readEffectiveBotModelChain: HostCompanionProfilePorts['readEffectiveBotModelChain'];
  readonly closeSession: HostCompanionProfilePorts['closeSession'];
  readonly insertMessage: ReturnType<typeof createHostMessageStore>;
  onChanged(botId: string, change?: 'created' | 'updated'): void;
  readonly log: HostCompanionProfilePorts['log'];
}

export function captureCompanionProfileReplyScope(ports: CompanionProfileIpcPorts) {
  const stamp = ports.readOwnerStamp();
  const databaseIsCurrent = captureReplyIdentity(getCurrentDbClientSnapshot);
  return () => !ports.isOwnerBoundaryPending() && matchesHostIpcOwnerStamp(stamp, ports.readOwnerStamp())
    && databaseIsCurrent();
}

export function acquireOwner(ports: CompanionProfileIpcPorts, ctx: HostIpcHandlerContext) {
  const snapshot = getCurrentDbClientSnapshot();
  const isCurrent = captureCompanionProfileReplyScope(ports);
  if (!snapshot || snapshot.userId !== ctx.owner.dataOwnerId) {
    throwIpcError('PRECONDITION_FAILED', 'Companion database is not ready');
  }
  const assertCurrent = () => {
    ctx.signal.throwIfAborted();
    if (!isCurrent() || !matchesHostIpcOwnerStamp(ctx.owner, ports.readOwnerStamp())) {
      throw new HostIpcOwnerScopeChangedError();
    }
    ctx.assertCallerAuthorized?.();
  };
  assertCurrent();
  ctx.registerReplyCheck?.(isCurrent);
  return { snapshot, client: snapshot.client, userDataDir: ownerScopedUserDataPath(), assertCurrent };
}

export function captureInvitationAdmission(ports: CompanionProfileIpcPorts, owner: HostIpcHandlerContext['owner'],
  snapshot: NonNullable<ReturnType<typeof getCurrentDbClientSnapshot>>) {
  const admit = captureHostTaskWriteAdmission(ports, { owner });
  return () => {
    admit();
    if (getCurrentDbClientSnapshot() !== snapshot) throw new HostIpcOwnerScopeChangedError();
  };
}

async function resolveCompanionRoute(ports: CompanionProfileIpcPorts, config: Record<string, unknown>,
  assertCurrent: () => void) {
  assertCurrent();
  const [route] = await ports.readEffectiveBotModelChain(config);
  assertCurrent();
  if (!route) return null;
  const resolved = await ports.resolveTaskModel(route);
  assertCurrent();
  return resolved;
}

export function enqueueCompanionInvitation(profileDir: string, ports: CompanionProfileIpcPorts, botId: string,
  owner: Pick<ReturnType<typeof acquireOwner>, 'client' | 'userDataDir'>, assertWritable: () => void, retry = false) {
  const { t } = createMainI18n(() => []);
  assertWritable();
  const scope = { ...owner, assertCurrent: assertWritable, assertWritable };
  const createCanonicalSession = createBotCanonicalSessionCore({
    captureOwner: () => scope,
    readPrimaryRoute: config => resolveCompanionRoute(ports, config, assertWritable),
    reconcileProfileFolder: () => reconcileBotProfileFolderCore(botId, scope, profileDir, ports.log.warn),
    closeSession: ports.closeSession, onChanged: ports.onChanged, warn: ports.log.warn,
  });
  queueBotInvitation(botId, { assertWritable,
    async prepareProfile({ displayName, identitySource, config: { userContextSource, ...config } }, assertCurrent) {
      await seedMissingBotProfileFiles(owner.userDataDir, botId, { identitySource,
        userContextSource: typeof userContextSource === 'string' ? userContextSource : '', config }, assertCurrent);
      await prepareBotProjectWorkspace({ botId, displayName, ownerRoot: owner.userDataDir, assertWritable: assertCurrent },
        createHostCompanionProjectNamer({ client: owner.client, assertCurrent }, ports.onProjectAliasesChanged));
      assertCurrent();
      await ports.ensureExecutionAuthority(botId, displayName, assertCurrent);
      assertCurrent();
    },
    async createCanonicalSession({ config, ...input }) {
      try {
        if (input.expectedCanonicalSessionId) {
          assertWritable();
          const current = await reconcileBotCanonicalLink(botId, owner.client, ports.log.warn, assertWritable);
          assertWritable();
          if (current.canonicalSessionId === input.expectedCanonicalSessionId && current.status !== 'missing-session') {
            const route = await resolveCompanionRoute(ports, config, assertWritable);
            return route ? { canonicalSessionId: current.canonicalSessionId } : null;
          }
          return await createCanonicalSession({ ...input, recoverMissingOnly: true });
        }
        return await createCanonicalSession(input);
      } catch (error) {
        assertWritable();
        if (isMissingBotModelError(error) || error instanceof SessionModelUnavailableError) return null;
        throw error;
      }
    },
    broadcastProfileChanged: ({ botId: id }) => ports.onChanged(id),
  }, retry, { translate: t, insertOpening: (_client, sessionId, message, assertCommit) => {
    assertCommit();
    return ports.insertMessage(sessionId, { ...message }, { requireNoUserMessage: true, assertCommit });
  },
  });
}

function readOrdinaryInvitations(
  client: ReturnType<typeof acquireOwner>['client'],
  stages: readonly string[],
  botId?: string,
  activeOnly = false,
) {
  const capabilities = sql`CASE WHEN json_valid(${botProfileVersions.capabilitiesJson}) THEN ${botProfileVersions.capabilitiesJson} ELSE '{}' END`;
  return client.drizzle.select({ id: botProfiles.id }).from(botProfiles)
    .innerJoin(botProfileVersions, and(eq(botProfileVersions.botId, botProfiles.id), eq(botProfileVersions.version, botProfiles.currentVersion)))
    .where(and(
      botId === undefined ? undefined : eq(botProfiles.id, botId),
      activeOnly ? eq(botProfiles.status, 'active') : notInArray(botProfiles.status, ['archived', 'deleting']),
      activeOnly ? isNull(botProfiles.hiddenAt) : undefined,
      inArray(sql`json_extract(${capabilities}, '$.invitation.stage')`, stages),
      sql`COALESCE(json_extract(${capabilities}, '$.invitation.avatarRequested'), 0) = 0`,
      sql`json_extract(${capabilities}, '$.invitation.welcomeClientId') IS NULL`,
    ));
}

export async function recoverHostCompanionInvitations(
  profileDir: string,
  ports: CompanionProfileIpcPorts,
  botId?: string,
): Promise<void> {
  const snapshot = getCurrentDbClientSnapshot();
  const stamp = ports.readOwnerStamp();
  if (!snapshot || snapshot.userId !== stamp.dataOwnerId || ports.isOwnerBoundaryPending()) return;
  const assertWritable = captureInvitationAdmission(ports, stamp, snapshot);
  assertWritable();
  const owner = { client: snapshot.client, userDataDir: ownerScopedUserDataPath() };
  const profiles = await readOrdinaryInvitations(owner.client, ['profile', 'skills', 'avatar', 'welcome'], botId, botId !== undefined);
  assertWritable();
  for (const { id } of profiles) enqueueCompanionInvitation(profileDir, ports, id, owner, assertWritable);
}

export interface HostDraftCreateAuthority {
  readonly documentId: string;
  readonly documentSignal: AbortSignal;
  readonly nativeHostInstance: string;
  assertDelivery(): void;
  assertWritable(): void;
}

export async function createCompanionProfileOnHost(
  profileDir: string,
  ports: CompanionProfileIpcPorts,
  raw: unknown,
  ctx: HostIpcHandlerContext,
  draftAuthority?: HostDraftCreateAuthority,
) {
  const body = requireObject(raw);
  if (body.generateAvatar === true) {
    throwIpcError('UNSUPPORTED_CAPABILITY', 'AI companion portraits are not available in Host client mode');
  }
  const carriesDraft = hasCreationDraftToken(body);
  if (!draftAuthority && carriesDraft) {
    throwIpcError('PERMISSION_DENIED', 'Companion draft creation requires an authenticated native window');
  }
  if (draftAuthority && !carriesDraft) {
    throwIpcError('INVALID_PARAMS', 'creationDraftToken is required');
  }
  const owner = acquireOwner(ports, ctx);
  const admit = captureHostTaskWriteAdmission(ports, ctx);
  const assertBackground = captureInvitationAdmission(ports, ctx.owner, owner.snapshot);
  let verifyBoundDraft: (() => void) | undefined;
  const assertDelivery = () => {
    owner.assertCurrent();
    draftAuthority?.assertDelivery();
  };
  const assertWritable = () => {
    assertDelivery();
    admit();
    draftAuthority?.assertWritable();
    verifyBoundDraft?.();
  };
  assertWritable();
  const readDraft = draftAuthority
    ? (token: unknown) => {
        const scope = {
          client: owner.client,
          ownerGeneration: ctx.owner.ownerGeneration,
          clientEpoch: owner.snapshot.clientEpoch,
          documentId: draftAuthority.documentId,
          documentSignal: draftAuthority.documentSignal,
          nativeHostInstance: draftAuthority.nativeHostInstance,
          assertCurrent: () => {
            assertDelivery();
            admit();
            draftAuthority.assertWritable();
          },
        };
        const entry = readHostBotCreationDraft(token, scope);
        verifyBoundDraft = () => verifyHostBotCreationDraft(token, entry, scope);
        return entry;
      }
    : undefined;
  if (readDraft) {
    readDraft(body.creationDraftToken);
  }
  if (body.prepareInvitation === true || body.welcomeMessage) {
    const config = body.capabilities && typeof body.capabilities === 'object' && !Array.isArray(body.capabilities)
      ? body.capabilities as Record<string, unknown> : {};
    const valid = await resolveCompanionRoute(ports, config, assertWritable);
    assertWritable();
    if (!valid) throwIpcError('INVALID_PARAMS', 'Model route unavailable');
  }
  const writer = createHostCompanionProfileWriter({
    ...ports,
    profileDir,
    captureOwner: () => ({ ...owner, assertCurrent: assertWritable }),
    ...(readDraft ? { readBotCreationDraft: readDraft } : {}),
    async validateTaskModel(route) {
      assertWritable();
      const resolved = await ports.resolveTaskModel(route);
      assertWritable();
      return !!resolved;
    },
    assertCommittedInvitationWritable: assertBackground,
    async readProfile(client, botId) {
      const [row] = await client.drizzle.select().from(botProfiles).where(eq(botProfiles.id, botId)).limit(1);
      assertDelivery();
      if (!row) throwIpcError('NOT_FOUND', 'Bot does not exist');
      return readBotProfileProjection(owner, row, row.canonicalSessionId, null, {
        isTurnRunning: () => false, readTopicActivity: async () => new Map(), readModelChain: ports.readEffectiveBotModelChain,
      });
    },
    readBotInvitationLocale(rawLocale) {
      return SUPPORTED_LOCALES.find(locale => locale === rawLocale) ?? 'zh-CN';
    },
    queueBotInvitation(botId) {
      enqueueCompanionInvitation(profileDir, ports, botId, owner, assertBackground);
    },
  });
  const capabilities = body.capabilities && typeof body.capabilities === 'object' && !Array.isArray(body.capabilities)
    ? body.capabilities : {};
  const payload = draftAuthority ? body : { ...body, creationDraftToken: undefined };
  return writer.createBotProfile({ ...payload, capabilities: { projectMode: true, ...capabilities } });
}

export function companionProfileIpcBindings(profileDir: string, ports: CompanionProfileIpcPorts): Record<string, HostIpcBinding> {
  setBotInvitationRuntimeReady({});
  return {
    async 'local-db:bots:create'([raw], ctx) {
      return createCompanionProfileOnHost(profileDir, ports, raw, ctx);
    },
    async 'local-db:bots:retry-invitation'([raw], ctx) {
      const botId = readText(raw, 'botId', 128, true);
      const owner = acquireOwner(ports, ctx);
      const assertBackground = captureInvitationAdmission(ports, ctx.owner, owner.snapshot);
      assertBackground();
      const retryStages = isBotInvitationPersistencePaused(botId, owner.client)
        ? ['failed', 'profile', 'skills', 'avatar', 'welcome']
        : ['failed'];
      const [invitation] = await readOrdinaryInvitations(owner.client, retryStages, botId, true);
      owner.assertCurrent();
      assertBackground();
      if (!invitation) throwIpcError('PRECONDITION_FAILED', 'No failed ordinary invitation to retry');
      enqueueCompanionInvitation(profileDir, ports, botId, owner, assertBackground, true);
    },
    async 'local-db:bots:create-canonical-session'([raw], ctx) {
      const body = requireObject(raw);
      const botId = readText(body.botId, 'botId', 128, true);
      const expectedCanonicalSessionId = body.expectedCanonicalSessionId === null
        ? null : readText(body.expectedCanonicalSessionId, 'expectedCanonicalSessionId', 128, true);
      const expectedProfileVersion = Number(body.expectedProfileVersion);
      if (!Number.isInteger(expectedProfileVersion) || expectedProfileVersion < 1) {
        throwIpcError('INVALID_PARAMS', 'expectedProfileVersion 必须是正整数');
      }
      const owner = acquireOwner(ports, ctx);
      const admit = captureHostTaskWriteAdmission(ports, ctx);
      const assertWritable = () => { owner.assertCurrent(); admit(); };
      assertWritable();
      const create = createBotCanonicalSessionCore({
        captureOwner: () => ({ ...owner, assertWritable }),
        async readPrimaryRoute(config) { return (await ports.readEffectiveBotModelChain(config))[0] ?? null; },
        reconcileProfileFolder: () => reconcileBotProfileFolderCore(botId, { ...owner, assertWritable }, profileDir, ports.log.warn),
        closeSession: ports.closeSession, onChanged: ports.onChanged, warn: ports.log.warn,
      });
      return create({ botId, expectedCanonicalSessionId, expectedProfileVersion, recoverMissingOnly: body.recoverMissingOnly === true });
    },
    async 'local-db:bots:history'([raw], ctx) {
      const owner = acquireOwner(ports, ctx);
      const botId = readText(raw, 'botId', 128, true);
      return readCompanionHistory(owner, botId);
    },
    async 'local-db:bots:search-history'([raw], ctx) {
      const owner = acquireOwner(ports, ctx);
      const body = requireObject(raw);
      const botId = readText(body.botId, 'botId', 128, true);
      const query = readText(body.query, 'query', 500, true);
      const limit = typeof body.limit === 'number' && Number.isFinite(body.limit)
        ? Math.max(1, Math.min(50, Math.floor(body.limit))) : 20;
      const result = await searchCompanionHistory(owner, botId, query, limit);
      owner.assertCurrent();
      return result;
    },
    async 'local-db:bots:owns-project'([raw], ctx) {
      const owner = acquireOwner(ports, ctx);
      const state = await ownTeammateProjectState(requireString(raw, 'workingDir'));
      owner.assertCurrent();
      return state === 'active' || state === 'stopped';
    },
    async 'local-db:bots:project-repository'([raw, retry], ctx) {
      const owner = acquireOwner(ports, ctx);
      const botId = requireString(raw, 'botId');
      const assertWritable = retry ? captureHostTaskWriteAdmission(ports, ctx) : undefined;
      const [profile] = await owner.client.drizzle.select({ id: botProfiles.id })
        .from(botProfiles).where(eq(botProfiles.id, botId)).limit(1);
      owner.assertCurrent();
      if (!profile) throwIpcError('NOT_FOUND', 'Bot does not exist');
      const workspace = path.join(botProfileDir(owner.userDataDir, botId), 'workspace');
      if (assertWritable) {
        const beforeWrite = () => { owner.assertCurrent(); assertWritable(); };
        beforeWrite();
        await ensureWorkspaceRepository(workspace, beforeWrite).catch(error => {
          beforeWrite();
          ports.log.warn('buddy project repository retry failed', { botId, error: error instanceof Error ? error.name : typeof error });
        });
      }
      const status = await readWorkspaceRepositoryStatus(workspace);
      owner.assertCurrent();
      return status;
    },
  };
}

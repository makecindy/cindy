import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { buildMemoryScopeKey, type Effort, type Maker } from '@cindy/maker-core';
import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import type { LearnControllerDeps } from '../../../desktop/src/main/learn-host/controllerCore.js';
import {
  CONVERSATION_MESSAGE_LIMIT, formatConversationBlock, isBareLearnInvocationText,
} from '../../../desktop/src/main/learn-host/evidence.pure.js';
import { computeExcludedOldSideRemovals } from '../../../desktop/src/main/learn-host/diff.js';
import { collectLearnProfile } from '../../../desktop/src/main/learn-host/profile.js';
import { redactSensitive } from '../../../desktop/src/main/learn-host/redaction.js';
import { formatSkillsIndexBlock, listInstalledSkills } from '../../../desktop/src/main/learn-host/skillsIndex.js';
import { createPluginEngineLearnSession, type LearnPluginEngineAdmission } from '../../../desktop/src/main/learn-host/pluginEngineLearnSession.js';
import { fetchHubSkillReference } from '../../../desktop/src/main/learn-host/hubReference.js';
import { messages } from '../../../desktop/src/main/localDb/schema.js';
import { searchChatHistoryHybrid } from '../../../desktop/src/main/localDb/chatHistorySearch.js';
import { visibleMessageTextForConversationSearch } from '../../../desktop/src/main/localDb/conversationSearch.pure.js';
import { getActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { readHostMemorySettings } from './memory-settings.js';
import { resolveLenientSessionRouteWithProviders } from '../../../desktop/src/main/maker-host/model-route-guard-catalog.js';
import { getSessionProvider, setSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.js';
import { computeTwoDirDiff } from '../../../desktop/src/main/skillhub/snapshot.js';
import { SkillhubMarketService, type SkillhubMarketFetcher } from '../../../desktop/src/main/skillhub/marketService.js';
import { inspectLearnTargetIdentity } from '../../../desktop/src/main/skillhub/learnLegacyInstall.js';
import { registryService } from '../../../desktop/src/main/skillhub/registry/index.js';
import { installIdentity } from '../../../desktop/src/main/skillhub/installStage.js';
import { isValidImportSkillName } from '../../../desktop/src/main/skillhub/importLocalSkill.pure.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { resolveNewTaskDefaultRoute } from '../../../desktop/src/shared/draftModelCalibration.js';
import type { createHostMessageStore } from '../message-store.js';
import type { captureHostLearnStorage } from './learn-storage.js';

type Scope = NonNullable<ReturnType<typeof captureHostLearnStorage>>;
export interface LearnPorts {
  listProviders: Parameters<typeof resolveLenientSessionRouteWithProviders>[0];
  draft: (agent: Parameters<typeof resolveNewTaskDefaultRoute>[0]['agent']) => Parameters<typeof resolveNewTaskDefaultRoute>[0]['draft'];
  admitPluginEngine: LearnPluginEngineAdmission;
  market: (scope: { owner: Scope['owner']; signal: AbortSignal }) => SkillhubMarketFetcher;
  pendingHandoff: { peek(id: string): Promise<string | null>; consume(id: string): void };
  insertMessage: ReturnType<typeof createHostMessageStore>;
  sessionCreated(id: string, workDir: string): void;
  getAppLocale(): string;
  recoverInstalls(owner: Scope['owner']): Promise<unknown> | undefined;
}

export function createLearnPorts(
  deps: LearnPorts, maker: Maker, scope: Scope, signal: AbortSignal, logger: LearnControllerDeps['logger'],
) {
  const db = scope.database.client;
  const staging = scope.staging;
  const home = fs.realpathSync.native(os.homedir());
  const market = deps.market({ owner: scope.owner, signal });
  const skillDirectories = (name: string) => {
    if (!isValidImportSkillName(name)) throwIpcError('INVALID_PARAMS', 'Invalid Learn skill name');
    const roots = ['.agents', '.claude', '.codex'].map(root => {
      const parent = path.join(home, root);
      installIdentity(parent, true);
      installIdentity(path.join(parent, 'skills'), true);
      return path.join(parent, 'skills', name);
    });
    inspectLearnTargetIdentity(roots[0]!, name);
    return roots;
  };
  const createSession: LearnControllerDeps['createSession'] = async opts => {
    scope.verifyStagingPath(opts.workingDir);
    const origin = opts.originSessionId ? await maker.getSessionMeta(opts.originSessionId) : null;
    scope.assertWrite();
    if (opts.originSessionId && !origin) throwIpcError('NOT_FOUND', 'Learn source task was not found');
    const providerId = origin ? getSessionProvider(origin.id) ?? origin.providerId ?? null : null;
    if (origin?.agentKind === 'acp') {
      if (!providerId) throwIpcError('PRECONDITION_FAILED', 'Learn plugin engine is unavailable');
      return createPluginEngineLearnSession({
        maker: { createSession: options => { scope.assertWrite(); return maker.createSession(options, signal); } },
        admitPluginEngine: deps.admitPluginEngine, setSessionProvider,
        assertCurrent() {
          signal.throwIfAborted();
          scope.assertWrite();
        },
      }, opts, origin, providerId);
    }
    const agentKind = origin?.agentKind ?? 'claude-code';
    const fallback = await deps.listProviders(getActiveCatalog()).then(providers =>
      resolveNewTaskDefaultRoute({ providers, agent: agentKind, draft: deps.draft(agentKind) })).catch(() => null);
    const desiredModel = origin?.model || fallback?.model;
    const route = await resolveLenientSessionRouteWithProviders(deps.listProviders, agentKind, desiredModel,
      origin?.model ? providerId : fallback?.providerId ?? null, {
        fallbackModel: fallback?.model, desiredEffort: origin?.effort, desiredFastMode: origin?.fastMode,
      });
    if (!route.model) throwIpcError('PRECONDITION_FAILED', 'Learn has no enabled model');
    scope.assertWrite();
    return maker.createSession({
      ...opts, agentKind, model: route.model, providerId: route.providerId,
      effort: route.model === desiredModel ? origin?.effort : route.effort as Effort | undefined,
      fastMode: route.fastMode ?? origin?.fastMode,
      permissionMode: 'acceptEdits',
      consumesStartupUserPrompt: false,
    }, signal);
  };

  return {
    createSession, logger,
    staging: {
      create: staging.createStagingDir, scan: staging.scanStaging, cleanup: staging.cleanupStaging,
      renameProposalDir: staging.renameProposalDir, freezeProposal: staging.freezeProposal,
      collectProposal: staging.collectProposalFiles, unfreezeProposal: staging.unfreezeProposal,
      dirForRun: staging.stagingDirForRun, writeReferenceFiles: staging.writeReferenceFiles,
    },
    resolveInstalledSkillDir: name => skillDirectories(name)[0]!,
    resolveInstalledSkillDirs: skillDirectories,
    computeTargetFingerprint: staging.computeTargetDirFingerprint,
    computeDiff: computeTwoDirDiff,
    computeExcludedOldSideRemovals,
    async dirExists(dir) {
      scope.assertRead();
      if (dir.startsWith(staging.stagingRoot() + path.sep)) scope.verifyStagingPath(dir);
      const stat = await fs.promises.lstat(dir).catch(() => undefined);
      return stat?.isDirectory() === true || (stat?.isSymbolicLink() === true
        && dir === skillDirectories(path.basename(dir))[0]);
    },
    async readFileText(file) {
      scope.assertRead();
      return fs.promises.readFile(file, 'utf8').catch(() => null);
    },
    async persistUserMessage(sessionId, content, check = scope.assertWrite) {
      check();
      await deps.insertMessage(sessionId, { clientId: randomUUID(), role: 'user', content }, { assertCommit: check });
    },
    async backfillSessionMeta(id) {
      const session = maker.getSession(id);
      const provider = getSessionProvider(id);
      await db.exec(
        'UPDATE sessions SET source = ?, workspace_kind = ?, provider_id = COALESCE(?, provider_id), updated_at = ? WHERE id = ?',
        ['learn', 'dialogue', provider, Date.now(), id], scope.assertWrite,
      );
      scope.assertWrite();
      if (session) deps.sessionCreated(id, session.workDir);
    },
    peekPendingHandoff: deps.pendingHandoff.peek,
    consumePendingHandoff: id => { scope.assertWrite(); deps.pendingHandoff.consume(id); },
    getAppLocale: deps.getAppLocale,
    async wasProposalInstalled(run) {
      if (!run.skillName || !isValidImportSkillName(run.skillName)) return false;
      scope.assertWrite();
      const target = path.join(home, '.agents', 'skills', run.skillName);
      const installed = await registryService.getInstall(run.skillName, target, { check: scope.assertWrite });
      scope.assertWrite();
      return installed?.origin === 'learned' && installed.provenance?.runId === run.runId;
    },
    collectProfile: workDir => collectLearnProfile(workDir, () => {
      scope.assertRead();
      const ownerDir = path.dirname(scope.root);
      const settings = readHostMemorySettings(ownerDir, scope.ownerId);
      return settings?.maker ? ownerDir : null;
    }),
    async getSessionWorkdir(id) {
      scope.assertRead();
      const meta = await maker.getSessionMeta(id);
      return meta?.workDir ? buildMemoryScopeKey(meta.workDir, meta.remoteHostId) : null;
    },
    async getConversationBlock(id) {
      scope.assertRead();
      const rows = await db.drizzle.select({ role: messages.role, content: messages.content })
        .from(messages).where(and(eq(messages.sessionId, id), isNull(messages.rewindAt), inArray(messages.role, ['user', 'assistant'])))
        .orderBy(desc(messages.createdAt)).limit(CONVERSATION_MESSAGE_LIMIT);
      scope.assertRead();
      return formatConversationBlock(rows.reverse().flatMap(({ role, content }) => {
        const text = visibleMessageTextForConversationSearch(role, content);
        return text && !(role === 'user' && isBareLearnInvocationText(text))
          ? [{ role, text: redactSensitive(text).text }] : [];
      }));
    },
    async getInstalledSkillsIndex() {
      const { entries, truncatedCount } = await listInstalledSkills();
      return formatSkillsIndexBlock(entries, truncatedCount);
    },
    search: async args => {
      scope.assertRead();
      const result = await searchChatHistoryHybrid({ ...args, skipVector: true });
      scope.assertRead();
      return result;
    },
    fetchHubSkill: (slug, catalogScope) => fetchHubSkillReference(new SkillhubMarketService({
      fetch: (route, options) => market(route, { ...options, beforeDispatch: scope.assertWrite }),
    }), slug, catalogScope),
  } satisfies Omit<LearnControllerDeps, 'store' | 'applyProposal' | 'isTerminalErrorEvent' | 'getCurrentDataOwnerId' | 'broadcast'>;
}
